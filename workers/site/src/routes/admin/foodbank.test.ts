import type { Context } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@givefood/db";
import type { AppEnv } from "../../types";

// github #12: a duplicate name used to reach D1, throw
// SQLITE_CONSTRAINT_UNIQUE, and land the admin on the 500 page with all 30
// typed fields gone -- including whatever the Lookup buttons had just pulled
// out of Google Places. Django's ModelForm ran validate_unique() inside
// is_valid() and re-rendered the BOUND form instead (gfadmin/views.py:817-858
// has no else branch, so an invalid POST falls through to the same render()).
// This file asserts the user-visible half of that contract: WHICH response
// comes back, at WHAT status, carrying WHICH values, and whether anything was
// written.
//
// The uniqueness check itself is NOT mocked. foodbankNameTaken,
// foodbankSlugTaken and foodbankSlugForName run for real against a tiny
// in-memory table (below), so these tests exercise handler -> real check ->
// real SQL semantics: replacing `IS NOT` with `!=` in
// packages/db/src/foodbankAdmin.ts fails two of the tests here as well as
// one in that module's own suite. Only the three row-level writers are
// stubbed, because storage is not what this file is about -- and a stub
// makes "nothing was written" a direct assertion rather than an inference.

interface SeedRow {
  id: number;
  name: string;
  slug: string;
  place_id?: string | null;
  delivery_address?: string | null;
  delivery_lat_lng?: string | null;
  postcode?: string | null;
  lat_lng?: string | null;
  parliamentary_constituency_id?: number | null;
}

// The rows the check queries see. Kept module-level because vi.mock factories
// are hoisted above everything else in the file.
const rows: SeedRow[] = [];
const renderCalls: { template: string; context: Record<string, unknown> }[] = [];
const insertCalls: Record<string, unknown>[] = [];
const updateCalls: { id: number; fields: Record<string, unknown> }[] = [];
const queries: { sql: string; params: unknown[] }[] = [];
// Statements the handler ran through the session rather than through a
// mocked writer -- setDiscrepancyStatus is the only one, and a rejected save
// must not have run it.
const runCalls: { sql: string; params: unknown[] }[] = [];

// The "no photo" marker deletes (github #102) and the purge messages a save sent.
const mediaDeletes: string[] = [];
const purged: unknown[] = [];

// Set by the two backstop tests to make the row write fail the way D1 does
// when a second admin took the name between the check and the write.
let writeError: Error | null = null;

// SQLite's three-valued logic, applied to whichever operator the module
// under test actually wrote. See packages/db/src/foodbankAdmin.test.ts for
// the real-SQLite transcript these rules were taken from -- the short
// version is that `id != NULL` is UNKNOWN, so a WHERE built on it matches no
// rows and the check silently always passes.
const SELECT_CHECK = /^SELECT id FROM foodbank WHERE (name|slug) = \? AND id (IS NOT|IS|!=|<>|=) \?$/;

function selectCheck(sql: string, params: unknown[]): { id: number } | null {
  const match = SELECT_CHECK.exec(sql);
  if (!match) throw new Error(`fake session: unrecognised SQL: ${sql}`);
  const [, column, operator] = match;
  const [wanted, exceptId] = params;
  for (const row of rows) {
    if (row[column as "name" | "slug"] !== wanted) continue;
    const notExcluded =
      operator === "IS NOT"
        ? row.id !== exceptId // null-safe: NULL is only equal to NULL
        : exceptId === null || exceptId === undefined
          ? false // `id != NULL` is UNKNOWN, and UNKNOWN drops the row
          : row.id !== exceptId;
    if (notExcluded) return { id: row.id };
  }
  return null;
}

const session = {
  prepare(sql: string) {
    let bound: unknown[] = [];
    const statement = {
      bind(...values: unknown[]) {
        bound = values;
        return statement;
      },
      async first<T>(): Promise<T | null> {
        queries.push({ sql, params: bound });
        return selectCheck(sql, bound) as T | null;
      },
      async run() {
        runCalls.push({ sql, params: bound });
        return { success: true };
      },
    };
    return statement;
  },
} as unknown as Session;

// postcodes.io is never reached from these tests: the lookup is stubbed, null
// (no constituency found) unless a test says otherwise. lib/constituencyLookup
// .test.ts covers the lookup itself.
const constituencyLookup = vi.hoisted(() => ({ resolveConstituencyId: vi.fn(async (..._args: unknown[]): Promise<number | null> => null) }));
vi.mock("../../lib/constituencyLookup", () => constituencyLookup);

vi.mock("@givefood/templates", () => ({
  render: async (template: string, context: Record<string, unknown>) => {
    renderCalls.push({ template, context });
    return `<html data-template="${template}"></html>`;
  },
}));

vi.mock("../../lib/session", () => ({ dbSession: () => session }));
vi.mock("../../lib/csrf", () => ({ verifyCsrf: async () => true }));
vi.mock("./pageContext", () => ({ adminPageContext: async () => ({ csrf_token: "test-token" }) }));

vi.mock("@givefood/db", async (importOriginal) => {
  // The checks and the slug derivation stay REAL -- they are what is on
  // trial. Only the three functions that would touch actual storage are
  // replaced, and updateFoodbankFields keeps its real return contract (the
  // post-save slug, or null when the form posted no name) by deriving it
  // through the real slugifier.
  const actual = await importOriginal<typeof import("@givefood/db")>();
  return {
    ...actual,
    getFoodbankBySlug: async (_session: Session, slug: string) => {
      const row = rows.find((r) => r.slug === slug);
      return row ? { ...row, parliamentary_constituency_slug: null } : null;
    },
    insertFoodbank: async (_session: Session, values: Record<string, unknown>) => {
      insertCalls.push(values);
      if (writeError) throw writeError;
      const slug = actual.foodbankSlugForName(String(values.name));
      const created = { id: rows.length + 1, name: String(values.name), slug };
      rows.push(created);
      return { id: created.id, slug };
    },
    updateFoodbankFields: async (_session: Session, id: number, values: Record<string, unknown>) => {
      updateCalls.push({ id, fields: values });
      if (writeError) throw writeError;
      if (typeof values.name !== "string" || !values.name) return null;
      const slug = actual.foodbankSlugForName(values.name);
      const row = rows.find((r) => r.id === id);
      if (row) Object.assign(row, { name: values.name, slug });
      return slug;
    },
  };
});

const { adminFoodbankEdit, adminFoodbankNew, adminFoodbankPartialEdit } = await import("./foodbank");

// A complete, valid FOODBANK_FIELDS POST: every required field present and
// passing parseAdminFields' own format checks (postcode regex, email), plus
// a few optional ones that exist purely so the tests can prove they survive
// a rejected save. `place_id` in particular is what the Google Places
// "Lookup" button writes into the form -- the most expensive single thing to
// lose to a 500.
function body(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    csrf_token: "test-token",
    name: "Camden Food Bank",
    address: "1 Test Street\r\nTestville",
    postcode: "SW1A 1AA",
    country: "England",
    lat_lng: "51.5,-0.1",
    place_id: "ChIJ-lookup-result",
    network: "Independent",
    phone_number: "020 7946 0000",
    notes: "Typed by hand, and expensive to retype",
    contact_email: "test@example.org",
    url: "https://example.org/",
    shopping_list_url: "https://example.org/list/",
    ...overrides,
  };
}

interface ContextOptions {
  method: "GET" | "POST";
  form?: Record<string, string>;
  params?: Record<string, string>;
  query?: Record<string, string>;
}

function makeContext(opts: ContextOptions): Context<AppEnv> {
  return {
    req: {
      method: opts.method,
      path: "/admin/foodbank/",
      parseBody: async () => opts.form ?? {},
      param: (name: string) => opts.params?.[name],
      query: (name: string) => opts.query?.[name],
    },
    env: {
      CSRF_SECRET: "secret",
      PURGE_Q: { send: async (message: unknown) => void purged.push(message) },
      MEDIA: { delete: async (key: string) => void mediaDeletes.push(key) },
    },
    executionCtx: { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}) },
    html: (content: string, status = 200) => new Response(content, { status, headers: { "content-type": "text/html" } }),
    redirect: (location: string, status = 302) => new Response(null, { status, headers: { location } }),
    text: (content: string, status = 200) => new Response(content, { status }),
    notFound: () => new Response("Not Found", { status: 404 }),
    get: () => undefined,
  } as unknown as Context<AppEnv>;
}

// The context the handler handed the template, i.e. what the admin's browser
// is about to be sent.
function lastRender(): { error: string | null; foodbank: Record<string, unknown> } {
  const call = renderCalls.at(-1);
  if (!call) throw new Error("the handler rendered nothing");
  return call.context as unknown as { error: string | null; foodbank: Record<string, unknown> };
}

function seed(...names: string[]): void {
  for (const name of names) rows.push({ id: rows.length + 1, name, slug: name.toLowerCase().replace(/[^\w\s-]/g, "").replace(/[-\s]+/g, "-") });
}

beforeEach(() => {
  rows.length = 0;
  renderCalls.length = 0;
  insertCalls.length = 0;
  updateCalls.length = 0;
  queries.length = 0;
  runCalls.length = 0;
  mediaDeletes.length = 0;
  purged.length = 0;
  writeError = null;
});

describe("adminFoodbankNew", () => {
  it("blocks a duplicate name and re-renders the bound form", async () => {
    seed("Brixton Food Bank");

    const res = await adminFoodbankNew(makeContext({ method: "POST", form: body({ name: "Brixton Food Bank" }) }));

    // Not the 500 the issue reports, and not a redirect either -- a 302 here
    // would look like a successful save that silently created nothing, which
    // is worse than the crash because it lies.
    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();

    // ModelForm's single-field branch, "%(model_name)s with this
    // %(field_label)s already exists." resolved against capfirst(verbose_name)
    // "Foodbank" and capfirst(name.verbose_name) "Name"
    // (givefood/models/foodbank.py:61 `unique=True`), plus the offending
    // value the way routes/admin/items.ts:133 appends it.
    expect(lastRender().error).toBe('Foodbank with this Name already exists: "Brixton Food Bank"');

    // The whole point of re-rendering instead of 500ing: every typed value is
    // still on the page, including the Places lookup result.
    expect(lastRender().foodbank).toMatchObject({
      name: "Brixton Food Bank",
      place_id: "ChIJ-lookup-result",
      notes: "Typed by hand, and expensive to retype",
      phone_number: "02079460000",
    });

    // And nothing was written.
    expect(insertCalls).toHaveLength(0);
  });

  it("blocks a distinct name whose SLUG collides, and says so", async () => {
    // A name check alone passes this: "St Marys Foodbank" duplicates no
    // name, but slugify() eats the full stop and the apostrophe so both rows
    // want /needs/at/st-marys-foodbank/. Django had no such constraint and
    // wrote the row; the port constrains it (0001_core.sql:48) and so has to
    // validate it -- with wording that points at the real problem rather than
    // claiming a name duplicate the admin can see is not there.
    seed("St. Mary's Foodbank");

    const res = await adminFoodbankNew(makeContext({ method: "POST", form: body({ name: "St Marys Foodbank" }) }));

    expect(res.status).toBe(400);
    expect(lastRender().error).toBe(
      'Another food bank already uses the web address /needs/at/st-marys-foodbank/ -- choose a name more distinct than "St Marys Foodbank"',
    );
    expect(insertCalls).toHaveLength(0);
  });

  it("creates and redirects when the name is free", async () => {
    seed("Brixton Food Bank");

    const res = await adminFoodbankNew(makeContext({ method: "POST", form: body({ name: "Camden Food Bank" }) }));

    // gfadmin/views.py:817-858 redirects to the detail page on success, at
    // the post-save slug.
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/foodbank/camden-food-bank/");
    expect(insertCalls).toHaveLength(1);
    expect(insertCalls[0]).toMatchObject({ name: "Camden Food Bank" });
  });

  it("re-renders rather than 500ing when the INSERT fails anyway", async () => {
    // The check is the guard; this is the backstop behind it. Two admins can
    // still take the same name between the SELECT and the INSERT, and D1 has
    // its own ways to refuse a write -- neither may reach app.onError, or the
    // admin loses all 30 fields to the 500 page, which is what github #12 is
    // actually about. Deliberately NOT worded as a duplicate: this catch no
    // longer knows what went wrong, and telling someone to hunt for a
    // duplicate that a NOT NULL violation caused wastes their afternoon.
    writeError = new Error("D1_ERROR: UNIQUE constraint failed: foodbank.name");

    const res = await adminFoodbankNew(makeContext({ method: "POST", form: body({ name: "Camden Food Bank" }) }));

    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(lastRender().error).toBe(
      "Could not create food bank -- the database refused the save, so nothing was created. Check the name is not already in use and try again.",
    );
    expect(lastRender().foodbank).toMatchObject({ name: "Camden Food Bank", place_id: "ChIJ-lookup-result" });
    // The raw SQLite text is logged, never rendered.
    expect(String(lastRender().error)).not.toContain("D1_ERROR");
  });

  it("still reports the ordinary required-field error", async () => {
    // The uniqueness lookups run after the cheap local validation, so an
    // incomplete form is answered without touching D1 -- and, more to the
    // point, the new check did not displace the old error.
    const res = await adminFoodbankNew(makeContext({ method: "POST", form: body({ name: "" }) }));

    expect(res.status).toBe(400);
    expect(lastRender().error).toBe("Name is required");
    expect(queries).toHaveLength(0);
  });
});

describe("adminFoodbankEdit", () => {
  it("allows a save that keeps the row's own name", async () => {
    // THE regression exceptId exists for. The full form posts all 30 fields
    // including the unchanged name, so a check that did not exclude the row
    // being edited would reject every ordinary save -- fixing a 500-on-rename
    // by breaking every other edit instead.
    seed("Brixton Food Bank");

    const res = await adminFoodbankEdit(
      makeContext({
        method: "POST",
        params: { slug: "brixton-food-bank" },
        form: body({ name: "Brixton Food Bank", phone_number: "020 7946 1111" }),
      }),
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/foodbank/brixton-food-bank/");
    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toMatchObject({ id: 1, fields: { phone_number: "02079461111" } });

    // The row being edited was passed as the exclusion, on both lookups.
    expect(queries.map((q) => q.params[1])).toEqual([1, 1]);
  });

  it("allows a genuine rename", async () => {
    seed("Brixton Food Bank");

    const res = await adminFoodbankEdit(
      makeContext({ method: "POST", params: { slug: "brixton-food-bank" }, form: body({ name: "Brixton & Herne Hill Food Bank" }) }),
    );

    // Foodbank.save() re-slugifies the name, so the redirect must use the
    // POST-SAVE slug (gfadmin/views.py:836) -- the slug read before the write
    // is already stale.
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/admin/foodbank/brixton-herne-hill-food-bank/");
  });

  it("blocks a rename onto another row's name and keeps the typed values", async () => {
    seed("Brixton Food Bank", "Camden Food Bank");

    const res = await adminFoodbankEdit(
      makeContext({
        method: "POST",
        params: { slug: "camden-food-bank" },
        form: body({ name: "Brixton Food Bank", notes: "Merged with Brixton" }),
      }),
    );

    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(lastRender().error).toBe('Foodbank with this Name already exists: "Brixton Food Bank"');
    expect(lastRender().foodbank).toMatchObject({ name: "Brixton Food Bank", notes: "Merged with Brixton" });

    // Rejected means rejected: Camden is untouched, not half-saved.
    expect(updateCalls).toHaveLength(0);
    expect(rows.map((r) => r.name)).toEqual(["Brixton Food Bank", "Camden Food Bank"]);
  });

  it("re-renders rather than 500ing when the UPDATE fails anyway", async () => {
    // The create path has had a backstop around its write since before the
    // uniqueness checks existed; the edit path had none, so the race the
    // check cannot close -- another admin taking the name between the SELECT
    // and the UPDATE -- still threw the admin at the 500 page with 30 typed
    // fields on it. Same outcome as the create path now: the bound form back,
    // at the same 400 every other validation failure uses.
    seed("Brixton Food Bank");
    writeError = new Error("D1_ERROR: UNIQUE constraint failed: foodbank.name");

    const res = await adminFoodbankEdit(
      makeContext({
        method: "POST",
        params: { slug: "brixton-food-bank" },
        form: body({ name: "Brixton Food Bank", notes: "Typed by hand, and expensive to retype" }),
      }),
    );

    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(lastRender().error).toBe(
      "Could not save this food bank -- the database refused the change, so nothing was saved. Check the name is not already in use and try again.",
    );
    expect(lastRender().foodbank).toMatchObject({ name: "Brixton Food Bank", notes: "Typed by hand, and expensive to retype" });
    expect(String(lastRender().error)).not.toContain("D1_ERROR");
  });

  it("does not resolve the discrepancy that sent the admin here when the save is rejected", async () => {
    // The second entry point into this handler: the dashboard's discrepancy
    // list posts the same form back with ?discrepancy=<id> attached, and a
    // successful save both writes the row and marks the discrepancy Done
    // (gfadmin/views.py:830-834). A REJECTED save must do neither -- marking
    // it Done would retire the flag while the data it complained about is
    // still wrong, and 302 to /admin/ would look like the save worked.
    seed("Brixton Food Bank", "Camden Food Bank");

    const res = await adminFoodbankEdit(
      makeContext({
        method: "POST",
        params: { slug: "camden-food-bank" },
        query: { discrepancy: "7" },
        form: body({ name: "Brixton Food Bank" }),
      }),
    );

    expect(res.status).toBe(400);
    expect(res.headers.get("location")).toBeNull();
    expect(updateCalls).toHaveLength(0);
    expect(runCalls).toHaveLength(0);
  });

  it("blocks a rename whose slug collides with another row's", async () => {
    seed("St. Mary's Foodbank", "Camden Food Bank");

    const res = await adminFoodbankEdit(
      makeContext({ method: "POST", params: { slug: "camden-food-bank" }, form: body({ name: "St Marys Foodbank" }) }),
    );

    expect(res.status).toBe(400);
    expect(lastRender().error).toContain("/needs/at/st-marys-foodbank/");
    expect(updateCalls).toHaveLength(0);
  });
});

describe("adminFoodbankPartialEdit", () => {
  it("saves a partial form that posts no name at all", async () => {
    // The 4 collapsed partial forms (address/phone/email/fsa-id) can touch
    // neither index, because parseAdminFields only ever reads the spec list's
    // own field names -- a hand-crafted POST carrying someone else's `name`
    // is dropped before it reaches the SET clause. The check must not fire
    // for them: a version keyed off the food bank's STORED name rather than
    // the posted one would reject every phone-number edit ever made.
    seed("Brixton Food Bank");

    const res = await adminFoodbankPartialEdit(
      makeContext({
        method: "POST",
        params: { slug: "brixton-food-bank", form: "phone" },
        form: { csrf_token: "test-token", phone_number: "020 7946 2222", secondary_phone_number: "020 7946 3333" },
      }),
    );

    expect(res.status).toBe(302);
    expect(updateCalls).toHaveLength(1);
    expect(queries).toHaveLength(0);
  });
});

// Widnes, 2 Dec 2026: the form saved a delivery address with no
// delivery_lat_lng, because this port's write dropped Foodbank.save()'s
// geocode, and every reader that plots delivery points 500'd on it.
describe("the delivery address's lat_lng", () => {
  const geocoded: string[] = [];
  let googleAnswer: { lat: number; lng: number } | null = { lat: 53.3716, lng: -2.7304 };

  beforeEach(() => {
    geocoded.length = 0;
    googleAnswer = { lat: 53.3716, lng: -2.7304 };
    vi.stubGlobal("fetch", async (url: string) => {
      geocoded.push(new URL(url).searchParams.get("address") ?? "");
      return Response.json({ results: googleAnswer ? [{ geometry: { location: googleAnswer } }] : [] });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("geocodes a newly entered delivery address and saves the point with it", async () => {
    seed("Widnes");
    const res = await adminFoodbankEdit(
      makeContext({ method: "POST", params: { slug: "widnes" }, form: body({ name: "Widnes", delivery_address: "St Bede's Club\r\nWA8 6EL" }) }),
    );

    expect(res.status).toBe(302);
    expect(geocoded).toEqual(["St Bede's Club\r\nWA8 6EL,UK"]);
    expect(updateCalls[0]!.fields).toMatchObject({ delivery_address: "St Bede's Club\r\nWA8 6EL", delivery_lat_lng: "53.3716,-2.7304" });
  });

  it("fills in a missing point even when the address itself is unchanged", async () => {
    // The state Widnes is in now: resaving the form is enough to repair it.
    seed("Widnes");
    Object.assign(rows[0]!, { delivery_address: "St Bede's Club\nWA8 6EL", delivery_lat_lng: null });
    await adminFoodbankEdit(makeContext({ method: "POST", params: { slug: "widnes" }, form: body({ name: "Widnes", delivery_address: "St Bede's Club\r\nWA8 6EL" }) }));

    expect(geocoded).toHaveLength(1);
    expect(updateCalls[0]!.fields.delivery_lat_lng).toBe("53.3716,-2.7304");
  });

  it("doesn't call Google when the address and its point are unchanged", async () => {
    seed("Widnes");
    Object.assign(rows[0]!, { delivery_address: "St Bede's Club\nWA8 6EL", delivery_lat_lng: "53.1,-2.1" });
    await adminFoodbankEdit(makeContext({ method: "POST", params: { slug: "widnes" }, form: body({ name: "Widnes", delivery_address: "St Bede's Club\r\nWA8 6EL" }) }));

    expect(geocoded).toHaveLength(0);
    expect(updateCalls[0]!.fields).not.toHaveProperty("delivery_lat_lng");
  });

  it("clears the point when the delivery address is removed", async () => {
    seed("Widnes");
    Object.assign(rows[0]!, { delivery_address: "St Bede's Club\nWA8 6EL", delivery_lat_lng: "53.1,-2.1" });
    await adminFoodbankEdit(makeContext({ method: "POST", params: { slug: "widnes" }, form: body({ name: "Widnes" }) }));

    expect(geocoded).toHaveLength(0);
    expect(updateCalls[0]!.fields).toMatchObject({ delivery_address: null, delivery_lat_lng: null });
  });

  it("refuses the save, keeping the typed values, when Google can't place the address", async () => {
    googleAnswer = null; // geocode() falls back to "0,0", which isUk() rejects
    seed("Widnes");
    const res = await adminFoodbankEdit(
      makeContext({ method: "POST", params: { slug: "widnes" }, form: body({ name: "Widnes", delivery_address: "Nowhere at all" }) }),
    );

    expect(res.status).toBe(400);
    expect(updateCalls).toHaveLength(0);
    expect(lastRender().error).toContain("Couldn't find the delivery address on the map");
    expect(lastRender().foodbank.delivery_address).toBe("Nowhere at all");
  });

  it("geocodes the delivery address on a new food bank too", async () => {
    const res = await adminFoodbankNew(makeContext({ method: "POST", form: body({ name: "Widnes", delivery_address: "St Bede's Club" }) }));

    expect(res.status).toBe(302);
    expect(insertCalls[0]).toMatchObject({ delivery_lat_lng: "53.3716,-2.7304" });
  });

  it("leaves the point alone on a partial form, which has no delivery address", async () => {
    seed("Widnes");
    await adminFoodbankPartialEdit(
      makeContext({ method: "POST", params: { slug: "widnes", form: "phone" }, form: { csrf_token: "test-token", phone_number: "0151 000 0000" } }),
    );

    expect(geocoded).toHaveLength(0);
    expect(updateCalls[0]!.fields).not.toHaveProperty("delivery_lat_lng");
  });
});

// github #102. The media-backfill job writes nophoto/needs/at/<slug>/photo.jpg
// when it finds a food bank has no photo, and the photo route then 404s for a
// day without asking again. A new place_id makes that answer stale, so the
// save deletes the marker and adds the media tag to its purge.
describe("the food bank photo's 'no photo' marker", () => {
  function seedWithPlaceId(placeId: string | null): void {
    seed("Brixton Food Bank");
    rows[0]!.place_id = placeId;
  }

  it("deletes the marker and purges the media tag when the full form changes the place_id", async () => {
    seedWithPlaceId("ChIJ-the-old-one");

    await adminFoodbankEdit(makeContext({ method: "POST", params: { slug: "brixton-food-bank" }, form: body({ name: "Brixton Food Bank" }) }));

    expect(mediaDeletes).toEqual(["nophoto/needs/at/brixton-food-bank/photo.jpg"]);
    expect(purged).toEqual([{ tags: ["fb-brixton-food-bank", "fb-all", "media-brixton-food-bank"] }]);
  });

  it("leaves the marker alone when the place_id and name are unchanged", async () => {
    seedWithPlaceId("ChIJ-lookup-result");

    await adminFoodbankEdit(makeContext({ method: "POST", params: { slug: "brixton-food-bank" }, form: body({ name: "Brixton Food Bank" }) }));

    expect(mediaDeletes).toEqual([]);
    expect(purged).toEqual([{ tags: ["fb-brixton-food-bank", "fb-all"] }]);
  });

  it("deletes the marker at the new slug, and purges that slug's media tag, on a rename", async () => {
    seedWithPlaceId("ChIJ-lookup-result");

    await adminFoodbankEdit(
      makeContext({ method: "POST", params: { slug: "brixton-food-bank" }, form: body({ name: "Brixton & Herne Hill Food Bank" }) }),
    );

    expect(mediaDeletes).toEqual(["nophoto/needs/at/brixton-herne-hill-food-bank/photo.jpg"]);
    expect((purged[0] as { tags: string[] }).tags).toContain("media-brixton-herne-hill-food-bank");
  });

  // The address partial carries place_id (FOODBANK_PARTIAL_FORMS), so a new
  // Lookup result saved from there counts.
  it("deletes the marker when the address partial changes the place_id", async () => {
    seedWithPlaceId("ChIJ-the-old-one");

    await adminFoodbankPartialEdit(
      makeContext({
        method: "POST",
        params: { slug: "brixton-food-bank", form: "address" },
        form: { csrf_token: "test-token", address: "1 Test Street", postcode: "SW1A 1AA", lat_lng: "51.5,-0.1", place_id: "ChIJ-new" },
      }),
    );

    expect(mediaDeletes).toEqual(["nophoto/needs/at/brixton-food-bank/photo.jpg"]);
  });

  // The phone partial never posts place_id. Treating the absent field as "now
  // NULL" would delete the marker, and purge every photo and map, on every
  // phone-number edit.
  it("leaves the marker alone on a partial form that has no place_id", async () => {
    seedWithPlaceId("ChIJ-the-old-one");

    await adminFoodbankPartialEdit(
      makeContext({
        method: "POST",
        params: { slug: "brixton-food-bank", form: "phone" },
        form: { csrf_token: "test-token", phone_number: "020 7946 2222" },
      }),
    );

    expect(mediaDeletes).toEqual([]);
  });

  it("does nothing to the marker when the save is blocked", async () => {
    seedWithPlaceId("ChIJ-the-old-one");
    seed("Camden Food Bank");

    await adminFoodbankEdit(makeContext({ method: "POST", params: { slug: "brixton-food-bank" }, form: body({ name: "Camden Food Bank" }) }));

    expect(mediaDeletes).toEqual([]);
  });
});

// Foodbank.save() set the constituency from the geocoder; the port didn't, so
// food banks added since the move had none. Now looked up from the postcode or
// map pin whenever either changes, or when the row has none yet.
describe("the constituency", () => {
  beforeEach(() => {
    constituencyLookup.resolveConstituencyId.mockClear();
    constituencyLookup.resolveConstituencyId.mockResolvedValue(412);
  });
  afterEach(() => {
    constituencyLookup.resolveConstituencyId.mockResolvedValue(null);
  });

  const edit = (form: Record<string, string>) =>
    adminFoodbankEdit(makeContext({ method: "POST", params: { slug: "camden-food-bank" }, form: body(form) }));

  it("looks it up and saves it when the postcode changes", async () => {
    seed("Camden Food Bank");
    Object.assign(rows[0]!, { postcode: "NW1 1AA", lat_lng: "51.5,-0.1", parliamentary_constituency_id: 7 });
    await edit({ postcode: "SW1A 1AA" });

    expect(constituencyLookup.resolveConstituencyId).toHaveBeenCalledWith(session, "SW1A 1AA", "51.5,-0.1");
    expect(updateCalls[0]!.fields.parliamentary_constituency_id).toBe(412);
  });

  it("looks it up when the map pin moves", async () => {
    seed("Camden Food Bank");
    Object.assign(rows[0]!, { postcode: "SW1A1AA", lat_lng: "51.4,-0.2", parliamentary_constituency_id: 7 });
    await edit({});

    expect(constituencyLookup.resolveConstituencyId).toHaveBeenCalledTimes(1);
    expect(updateCalls[0]!.fields.parliamentary_constituency_id).toBe(412);
  });

  it("fills it in when the row has none, even with nothing changed", async () => {
    seed("Camden Food Bank");
    Object.assign(rows[0]!, { postcode: "SW1A1AA", lat_lng: "51.5,-0.1", parliamentary_constituency_id: null });
    await edit({});

    expect(updateCalls[0]!.fields.parliamentary_constituency_id).toBe(412);
  });

  it("doesn't call postcodes.io when the place is unchanged and already has one", async () => {
    seed("Camden Food Bank");
    Object.assign(rows[0]!, { postcode: "SW1A1AA", lat_lng: "51.5,-0.1", parliamentary_constituency_id: 7 });
    await edit({});

    expect(constituencyLookup.resolveConstituencyId).not.toHaveBeenCalled();
    expect(updateCalls[0]!.fields).not.toHaveProperty("parliamentary_constituency_id");
  });

  it("leaves the stored one alone when the lookup finds nothing", async () => {
    constituencyLookup.resolveConstituencyId.mockResolvedValue(null);
    seed("Camden Food Bank");
    Object.assign(rows[0]!, { postcode: "NW1 1AA", lat_lng: "51.5,-0.1", parliamentary_constituency_id: 7 });
    const res = await edit({});

    expect(res.status).toBe(302);
    expect(updateCalls[0]!.fields).not.toHaveProperty("parliamentary_constituency_id");
  });

  it("isn't looked up by a partial form that carries neither postcode nor map pin", async () => {
    seed("Brixton Food Bank");
    await adminFoodbankPartialEdit(
      makeContext({ method: "POST", params: { slug: "brixton-food-bank", form: "phone" }, form: { csrf_token: "test-token", phone_number: "020 7946 2222" } }),
    );

    expect(constituencyLookup.resolveConstituencyId).not.toHaveBeenCalled();
  });

  it("is set on a new food bank", async () => {
    await adminFoodbankNew(makeContext({ method: "POST", form: body({ name: "Brand New Food Bank" }) }));

    expect(insertCalls[0]).toMatchObject({ parliamentary_constituency_id: 412 });
  });
});

// plus_code_global is derived in the write (packages/db foodbankAdmin.ts); the
// compound code's locality comes from Google, looked up here only when the
// form carries the map pin and it moved or the row has none.
describe("the plus codes", () => {
  const asked: string[] = [];
  beforeEach(() => {
    asked.length = 0;
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(new URL(url).searchParams.get("latlng") ?? "");
      return Response.json({ plus_code: { compound_code: "GW22+22 London, UK" } });
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const withKey = (c: Context<AppEnv>) => {
    (c.env as unknown as Record<string, unknown>).GMAP_GEOCODE_KEY = "test-key";
    return c;
  };

  it("looks up the compound code for a moved pin and saves it", async () => {
    seed("Camden Food Bank");
    Object.assign(rows[0]!, { lat_lng: "51.4,-0.2", plus_code_global: "9C3XCQ2X+2X", plus_code_compound: "CQ2X+2X London, UK" });
    await adminFoodbankEdit(withKey(makeContext({ method: "POST", params: { slug: "camden-food-bank" }, form: body() })));

    expect(asked).toEqual(["51.5,-0.1"]);
    expect(updateCalls[0]!.fields.plus_code_compound).toBe("GW22+22 London, UK");
  });

  it("keeps the stored compound code without asking Google when the pin hasn't moved", async () => {
    seed("Camden Food Bank");
    Object.assign(rows[0]!, { lat_lng: "51.5,-0.1", plus_code_global: "9C3XGW22+22", plus_code_compound: "GW22+22 Westminster, UK" });
    await adminFoodbankEdit(withKey(makeContext({ method: "POST", params: { slug: "camden-food-bank" }, form: body() })));

    expect(asked).toEqual([]);
    expect(updateCalls[0]!.fields.plus_code_compound).toBe("GW22+22 Westminster, UK");
  });

  it("isn't touched by a partial form without the map pin", async () => {
    seed("Brixton Food Bank");
    await adminFoodbankPartialEdit(
      withKey(
        makeContext({ method: "POST", params: { slug: "brixton-food-bank", form: "phone" }, form: { csrf_token: "test-token", phone_number: "020 7946 2222" } }),
      ),
    );

    expect(asked).toEqual([]);
    expect(updateCalls[0]!.fields).not.toHaveProperty("plus_code_compound");
  });

  it("is looked up for a new food bank", async () => {
    await adminFoodbankNew(withKey(makeContext({ method: "POST", form: body({ name: "Brand New Food Bank" }) })));

    expect(insertCalls[0]).toMatchObject({ plus_code_compound: "GW22+22 London, UK" });
  });
});
