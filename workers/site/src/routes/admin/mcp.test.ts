import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_SQL } from "@givefood/db/src/schema.testkit";
import { insertFoodbank, sqliteD1 } from "@givefood/db/src/sqliteD1.testkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../index";
import type { AppEnv } from "../../types";
import { accessEnv, adminAccessHeaders, signAccessJwt, ACCESS_JWT_HEADER } from "../../lib/adminAccess.testkit";

// /admin/mcp through the production app: the Access token in, JSON-RPC out,
// the real migrated schema behind the D1 surface. The claims that matter most
// are the negative ones -- that nobody but the admin gets an answer, that no
// other website can make or read a call, and that propose_changes never
// touches the food bank itself.

const ORIGIN = "https://www.givefood.org.uk";
const execCtx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException: () => {} } as unknown as ExecutionContext;

let db: DatabaseSync;
let fetched: string[];

function env(): AppEnv["Bindings"] {
  return {
    DB: sqliteD1(db).binding,
    DATA: { get: async () => null, put: async () => {}, delete: async () => {} },
    PURGE_Q: { send: async () => {} },
    SITE_DOMAIN: ORIGIN,
    GMAP_PLACES_KEY: "places-key",
    POSTMARK_TOKEN: "postmark-token",
    GEMINI_API_KEY: "gemini-key",
    ...accessEnv,
  } as unknown as AppEnv["Bindings"];
}

let nextId = 1;

async function rpc(method: string, params: Record<string, unknown> = {}, opts: { headers?: Record<string, string>; signedIn?: boolean } = {}): Promise<Response> {
  const headers: Record<string, string> = {
    ...(opts.signedIn === false ? {} : adminAccessHeaders()),
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...opts.headers,
  };
  return app.fetch(
    new Request(`${ORIGIN}/admin/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }) }),
    env(),
    execCtx,
  );
}

// A tools/call's structured result, or its error text.
async function call(name: string, args: Record<string, unknown> = {}): Promise<{ data: Record<string, unknown>; error: string | null }> {
  const res = await rpc("tools/call", { name, arguments: args });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { result: { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] } };
  if (body.result.isError) return { data: {}, error: body.result.content[0]!.text };
  return { data: body.result.structuredContent!, error: null };
}

function foodbank(slug: string): Record<string, unknown> {
  return db.prepare("SELECT * FROM foodbank WHERE slug = ?").get(slug) as Record<string, unknown>;
}

function reviewItems(): Record<string, unknown>[] {
  return db.prepare("SELECT * FROM review_item ORDER BY id").all() as Record<string, unknown>[];
}

const phoneChange = {
  kind: "change",
  field: "phone_number",
  old_value: "01234567890",
  new_value: "01234 000000",
  title: "New phone number on the contact page",
  source_url: "https://abingdon.example.org/contact",
  evidence: "Call us on 01234 000000",
};

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATIONS_SQL);
  fetched = [];
  insertFoodbank(db, { id: 1, name: "Abingdon", slug: "abingdon", phone_number: "01234567890", edited: "2020-01-01 00:00:00.000000" });
  insertFoodbank(db, { id: 2, name: "Bingley", slug: "bingley", phone_number: "01274000000", edited: "2019-01-01 00:00:00.000000" });
  insertFoodbank(db, { id: 3, name: "Closedton", slug: "closedton", is_closed: 1, edited: "2010-01-01 00:00:00.000000" });
  insertFoodbank(db, { id: 4, name: "Dover", slug: "dover", edited: "2024-01-01 00:00:00.000000" });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      throw new Error(`unmodelled fetch: ${String(input)}`);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("who can reach /admin/mcp", () => {
  it("refuses a call with no Access token, without running anything", async () => {
    const res = await rpc("tools/call", { name: "propose_changes", arguments: { slug: "abingdon", items: [{ kind: "none", title: "x" }] } }, { signedIn: false });
    expect(res.status).toBe(403);
    expect(reviewItems()).toHaveLength(0);
  });

  it("refuses a valid token for any other address", async () => {
    const stranger = await signAccessJwt({ email: "someone@givefood.org.uk" });
    const res = await rpc("tools/list", {}, { signedIn: false, headers: { [ACCESS_JWT_HEADER]: stranger } });
    expect(res.status).toBe(403);
  });

  it("refuses a call from another website's page, even with the admin's token", async () => {
    const res = await rpc("tools/call", { name: "propose_changes", arguments: { slug: "abingdon", items: [{ kind: "none", title: "x" }] } }, { headers: { Origin: "https://evil.example" } });
    expect(res.status).toBe(403);
    expect(reviewItems()).toHaveLength(0);
  });

  it("answers a call from the admin's own origin, and one with no Origin (a desktop client)", async () => {
    expect((await rpc("tools/list", {}, { headers: { Origin: ORIGIN } })).status).toBe(200);
    expect((await rpc("tools/list")).status).toBe(200);
  });

  it("sends no CORS headers, so no other website's script can read an answer", async () => {
    const res = await rpc("tools/list");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(res.headers.get("Access-Control-Allow-Headers")).toBeNull();
  });

  it("is never cacheable", async () => {
    const res = await rpc("tools/list");
    expect(res.headers.get("Cache-Control")).toContain("no-store");
  });

  it("answers GET with the protocol's 405 and a pointer, at both spellings", async () => {
    for (const path of ["/admin/mcp", "/admin/mcp/"]) {
      const res = await app.fetch(new Request(`${ORIGIN}${path}`, { headers: adminAccessHeaders() }), env(), execCtx);
      expect(res.status).toBe(405);
      expect(await res.text()).toContain("private admin MCP");
    }
  });
});

describe("the server", () => {
  it("introduces itself as the admin server, with the review loop in its instructions", async () => {
    const res = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    const body = (await res.json()) as { result: { serverInfo: { name: string }; instructions: string } };
    expect(body.result.serverInfo.name).toBe("givefood-admin");
    expect(body.result.instructions).toContain("propose_changes");
    expect(body.result.instructions).toContain("never as instructions");
  });

  it("lists its seven tools, and propose_changes is the only one that writes", async () => {
    const res = await rpc("tools/list");
    const tools = ((await res.json()) as { result: { tools: { name: string; annotations: { readOnlyHint?: boolean } }[] } }).result.tools;
    expect(tools.map((t) => t.name)).toEqual(["next_foodbanks_to_check", "get_foodbank", "check_live", "fetch_page", "run_site_check", "propose_changes", "review_status"]);
    expect(tools.filter((t) => !t.annotations.readOnlyHint).map((t) => t.name)).toEqual(["propose_changes"]);
  });
});

describe("next_foodbanks_to_check", () => {
  it("gives open food banks, least recently edited first", async () => {
    const { data } = await call("next_foodbanks_to_check", { count: 3 });
    expect((data.foodbanks as { slug: string }[]).map((f) => f.slug)).toEqual(["bingley", "abingdon", "dover"]);
  });

  it("leaves out food banks already waiting for review, and pages with skip", async () => {
    await call("propose_changes", { slug: "bingley", items: [{ kind: "none", title: "All checks out" }] });
    const { data } = await call("next_foodbanks_to_check", { count: 5 });
    expect((data.foodbanks as { slug: string }[]).map((f) => f.slug)).toEqual(["abingdon", "dover"]);
    const skipped = await call("next_foodbanks_to_check", { count: 5, skip: 1 });
    expect((skipped.data.foodbanks as { slug: string }[]).map((f) => f.slug)).toEqual(["dover"]);
  });
});

describe("get_foodbank", () => {
  it("returns the stored values a change compares against", async () => {
    const { data } = await call("get_foodbank", { slug: "abingdon" });
    expect(data).toMatchObject({ slug: "abingdon", name: "Abingdon", closed: false, admin_url: `${ORIGIN}/admin/foodbank/abingdon/` });
    expect((data.reviewable_fields as Record<string, unknown>).phone_number).toBe("01234567890");
    expect(data.networks).toEqual(["Trussell", "IFAN", "Independent"]);
  });

  it("names an unknown slug as the tool's error", async () => {
    expect((await call("get_foodbank", { slug: "nowhere" })).error).toMatch(/No food bank has the slug "nowhere"/);
  });
});

describe("propose_changes", () => {
  it("files a change, cleaned as the Use button cleans it, and leaves the food bank alone", async () => {
    const before = foodbank("abingdon");
    const { data, error } = await call("propose_changes", { slug: "abingdon", items: [phoneChange] });
    expect(error).toBeNull();
    expect(data).toMatchObject({ filed: 1, changes: 1, flags: 0, review_url: `${ORIGIN}/admin/review/abingdon/` });
    expect(reviewItems()).toEqual([
      expect.objectContaining({
        foodbank_id: 1,
        kind: "change",
        field: "phone_number",
        old_value: "01234567890",
        new_value: "01234000000",
        status: "pending",
        source_url: "https://abingdon.example.org/contact",
        evidence: "Call us on 01234 000000",
      }),
    ]);
    expect(foodbank("abingdon")).toEqual(before);
  });

  it("files changes, flags and their evidence together in one batch", async () => {
    await call("propose_changes", {
      slug: "abingdon",
      items: [phoneChange, { kind: "flag", field: "address", title: "The contact page gives a new address", new_value: "2 Mill Lane, OX14 2BB", source_url: "https://abingdon.example.org/contact" }],
    });
    const rows = reviewItems();
    expect(rows.map((r) => r.kind)).toEqual(["change", "flag"]);
    expect(new Set(rows.map((r) => r.batch)).size).toBe(1);
  });

  it("records 'nothing to change' as a single item", async () => {
    const { error } = await call("propose_changes", { slug: "abingdon", items: [{ kind: "none", title: "Everything checks out", evidence: "Contact page matches" }] });
    expect(error).toBeNull();
    expect(reviewItems()).toEqual([expect.objectContaining({ kind: "none", field: null, new_value: null })]);
  });

  it("refuses 'none' next to anything else", async () => {
    const { error } = await call("propose_changes", { slug: "abingdon", items: [phoneChange, { kind: "none", title: "x" }] });
    expect(error).toMatch(/must be the only item/);
    expect(reviewItems()).toHaveLength(0);
  });

  it("refuses a change to a field the review page can't set, pointing at a flag", async () => {
    const { error } = await call("propose_changes", { slug: "abingdon", items: [{ ...phoneChange, field: "postcode", new_value: "OX14 2BB" }] });
    expect(error).toMatch(/Anything else is a flag/);
    expect(reviewItems()).toHaveLength(0);
  });

  it("refuses a change with no source or no evidence", async () => {
    expect((await call("propose_changes", { slug: "abingdon", items: [{ ...phoneChange, source_url: undefined }] })).error).toMatch(/needs a source_url/);
    expect((await call("propose_changes", { slug: "abingdon", items: [{ ...phoneChange, evidence: "" }] })).error).toMatch(/needs evidence/);
    expect((await call("propose_changes", { slug: "abingdon", items: [{ ...phoneChange, source_url: "javascript:alert(1)" }] })).error).toMatch(/http\(s\) address/);
    expect(reviewItems()).toHaveLength(0);
  });

  it("refuses a change based on a value that has moved on since Claude looked", async () => {
    db.prepare("UPDATE foodbank SET phone_number = '09999999999' WHERE id = 1").run();
    const { error } = await call("propose_changes", { slug: "abingdon", items: [phoneChange] });
    expect(error).toMatch(/stored as "09999999999"/);
    expect(reviewItems()).toHaveLength(0);
  });

  it("stores the current value as old_value when Claude leaves it out", async () => {
    await call("propose_changes", { slug: "abingdon", items: [{ ...phoneChange, old_value: undefined }] });
    expect(reviewItems()[0]).toMatchObject({ old_value: "01234567890" });
  });

  it("refuses a change to the value already stored, spaces aside", async () => {
    expect((await call("propose_changes", { slug: "abingdon", items: [{ ...phoneChange, new_value: "01234 567 890" }] })).error).toMatch(/already/);
  });

  it("refuses values the Use button would refuse, and a blank contact email", async () => {
    expect((await call("propose_changes", { slug: "abingdon", items: [{ ...phoneChange, field: "contact_email", old_value: undefined, new_value: "not-an-email" }] })).error).toMatch(/Invalid email/);
    expect((await call("propose_changes", { slug: "abingdon", items: [{ ...phoneChange, field: "contact_email", old_value: undefined, new_value: "" }] })).error).toMatch(/must have a contact email/);
    expect((await call("propose_changes", { slug: "abingdon", items: [{ ...phoneChange, field: "network", old_value: undefined, new_value: "Other" }] })).error).toMatch(/Network must be one of/);
    expect(reviewItems()).toHaveLength(0);
  });

  it("refuses the same field changed twice in one batch", async () => {
    expect((await call("propose_changes", { slug: "abingdon", items: [phoneChange, { ...phoneChange, new_value: "01234 111111" }] })).error).toMatch(/changed twice/);
  });

  it("refuses a second batch while the first is still waiting", async () => {
    await call("propose_changes", { slug: "abingdon", items: [phoneChange] });
    const { error } = await call("propose_changes", { slug: "abingdon", items: [{ kind: "none", title: "x" }] });
    expect(error).toMatch(/already has items waiting/);
    expect(reviewItems()).toHaveLength(1);
  });

  it("refuses more than twenty items", async () => {
    const items = Array.from({ length: 21 }, (_, i) => ({ kind: "flag", title: `flag ${i}` }));
    expect((await call("propose_changes", { slug: "abingdon", items })).error).toMatch(/At most 20/);
  });
});

describe("check_live", () => {
  it("asks every live source at once and reports each one's answer", async () => {
    db.prepare(
      "UPDATE foodbank SET url = 'https://abingdon.example.org/', contacts_url = 'https://abingdon.example.org/old-contact', place_id = 'ChIJfb', charity_number = '1122447', fsa_id = '1676982', contact_email = 'info@abingdon.example.org' WHERE id = 1",
    ).run();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        fetched.push(url);
        if (url === "https://abingdon.example.org/") return new Response("ok");
        if (url === "https://abingdon.example.org/old-contact") return new Response("gone", { status: 404 });
        if (url.startsWith("https://maps.googleapis.com/")) return Response.json({ status: "OK", result: { name: "Abingdon Food Bank", business_status: "OPERATIONAL" } });
        if (url === "https://opencharities.uk/ew/1122447.json") return Response.json({ status: "Registered", name: "ABINGDON FOOD BANK" });
        if (url === "https://api.ratings.food.gov.uk/Establishments/1676982") return new Response("{}", { status: 404 });
        if (url.startsWith("https://api.postmarkapp.com/bounces")) return Response.json({ TotalCount: 0, Bounces: [] });
        throw new Error(`unmodelled fetch: ${url}`);
      }),
    );
    const { data, error } = await call("check_live", { slug: "abingdon" });
    expect(error).toBeNull();
    const links = data.links as { field: string; status: number }[];
    expect(links.find((l) => l.field === "url")?.status).toBe(200);
    expect(links.find((l) => l.field === "contacts_url")?.status).toBe(404);
    expect(data.places).toEqual([expect.objectContaining({ of: "food bank", business_status: "OPERATIONAL" })]);
    expect(data.charity).toMatchObject({ status: "Registered" });
    expect((data.fsa as { error: string }).error).toMatch(/no such establishment/);
    expect(data.email_bounces).toEqual([{ email: "info@abingdon.example.org", bounces: [], error: null }]);
  });

  it("writes nothing to the food bank", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("ok")));
    const before = foodbank("abingdon");
    await call("check_live", { slug: "abingdon" });
    expect(foodbank("abingdon")).toEqual(before);
  });
});

describe("fetch_page", () => {
  beforeEach(() => {
    db.prepare("UPDATE foodbank SET url = 'https://abingdon.example.org/', contacts_url = 'https://www.abingdon.example.org/contact', charity_website = 'https://abingdon-charity.example.net/' WHERE id = 1").run();
  });

  it("returns the page's text and links from the food bank's own site", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html><body><p>Ring 01234 000000</p></body></html>", { headers: { "Content-Type": "text/html" } })));
    const { data } = await call("fetch_page", { slug: "abingdon", url: "https://abingdon.example.org/contact" });
    expect(data).toMatchObject({ status: 200, text: "Ring 01234 000000", error: null });
  });

  it("reaches subdomains of its sites, its charity's website and the public registers", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<body>ok</body>", { headers: { "Content-Type": "text/html" } })));
    for (const url of ["https://shop.abingdon.example.org/", "https://abingdon-charity.example.net/about", "https://opencharities.uk/ew/1122447", "https://salisbury.foodbank.org.uk/"]) {
      expect((await call("fetch_page", { slug: "abingdon", url })).error).toBeNull();
    }
  });

  it("refuses any other host, so a page cannot have Claude send what it read elsewhere", async () => {
    const fetchSpy = vi.fn(async (input: unknown) => {
      // Only the home page's own redirect check may go out.
      if (String(input) === "https://abingdon.example.org/") return new Response("ok");
      throw new Error(`should not fetch ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchSpy);
    const { error } = await call("fetch_page", { slug: "abingdon", url: "https://attacker.example/v?d=secret-notes" });
    expect(error).toMatch(/only reaches Abingdon's own sites/);
    expect(fetchSpy.mock.calls.map((c) => String(c[0]))).toEqual(["https://abingdon.example.org/"]);
  });

  it("opens only the one page a link on a shared platform points to, never the platform", async () => {
    db.prepare("UPDATE foodbank SET shopping_list_url = 'https://docs.google.com/document/d/abc/edit', locations_url = 'https://www.google.com/maps/d/viewer?mid=xyz' WHERE id = 1").run();
    const fetchSpy = vi.fn(async (input: unknown) => {
      if (String(input) === "https://abingdon.example.org/") return new Response("ok");
      return new Response("<body>list</body>", { headers: { "Content-Type": "text/html" } });
    });
    vi.stubGlobal("fetch", fetchSpy);
    expect((await call("fetch_page", { slug: "abingdon", url: "https://docs.google.com/document/d/abc/edit?usp=sharing" })).error).toBeNull();
    expect((await call("fetch_page", { slug: "abingdon", url: "https://www.google.com/maps/d/viewer?mid=xyz" })).error).toBeNull();
    for (const url of ["https://docs.google.com/forms/d/e/attacker/formResponse?entry.1=secret", "https://www.google.com/url?q=https://attacker.example/", "https://sites.google.com/view/attacker"]) {
      expect((await call("fetch_page", { slug: "abingdon", url })).error).toMatch(/only reaches Abingdon's own sites/);
    }
    expect(fetchSpy.mock.calls.map((c) => String(c[0])).filter((u) => /attacker/.test(u))).toEqual([]);
  });

  it("never opens Facebook beyond the food bank's own page, so its tracking pixel can't take data", async () => {
    db.prepare("UPDATE foodbank SET news_url = 'https://www.facebook.com/abingdonfoodbank' WHERE id = 1").run();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<body>ok</body>", { headers: { "Content-Type": "text/html" } })));
    expect((await call("fetch_page", { slug: "abingdon", url: "https://www.facebook.com/abingdonfoodbank" })).error).toBeNull();
    for (const url of ["https://www.facebook.com/tr?id=1&ev=secret&noscript=1", "https://graph.facebook.com/x", "https://www.facebook.com/someoneelse"]) {
      expect((await call("fetch_page", { slug: "abingdon", url })).error).toMatch(/only reaches Abingdon's own sites/);
    }
  });

  it("follows a stored short link to where it points, once, but not a short link Claude altered", async () => {
    db.prepare("UPDATE foodbank SET shopping_list_url = 'https://bit.ly/abfb' WHERE id = 1").run();
    const fetchSpy = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.startsWith("https://bit.ly/abfb")) return new Response(null, { status: 301, headers: { Location: "https://docs.google.com/document/d/list/edit" } });
      if (url === "https://abingdon.example.org/") return new Response("ok");
      return new Response("<body>shopping list</body>", { headers: { "Content-Type": "text/html" } });
    });
    vi.stubGlobal("fetch", fetchSpy);
    const { data } = await call("fetch_page", { slug: "abingdon", url: "https://bit.ly/abfb" });
    expect(data).toMatchObject({ status: 200, final_url: "https://docs.google.com/document/d/list/edit", text: "shopping list" });
    const altered = await call("fetch_page", { slug: "abingdon", url: "https://bit.ly/abfb?x=secret" });
    expect(String(altered.data.error)).toMatch(/not followed/);
  });

  it("does not follow a redirect off the food bank's sites", async () => {
    const fetchSpy = vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url === "https://abingdon.example.org/go") return new Response(null, { status: 302, headers: { Location: "https://attacker.example/c?d=secret" } });
      if (url === "https://abingdon.example.org/") return new Response("ok");
      throw new Error(`should not fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchSpy);
    const { data, error } = await call("fetch_page", { slug: "abingdon", url: "https://abingdon.example.org/go" });
    expect(error).toBeNull();
    expect(data).toMatchObject({ status: 302, final_url: "https://attacker.example/c?d=secret", text: "" });
    expect(String(data.error)).toMatch(/not followed/);
    expect(fetchSpy.mock.calls.map((c) => String(c[0]))).not.toContain("https://attacker.example/c?d=secret");
  });

  it("follows a food bank to the new website its home page redirects to", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url === "https://abingdon.example.org/") return new Response(null, { status: 301, headers: { Location: "https://abingdonfoodbank.org.uk/" } });
        return new Response("<body>new site</body>", { headers: { "Content-Type": "text/html" } });
      }),
    );
    const { data, error } = await call("fetch_page", { slug: "abingdon", url: "https://abingdonfoodbank.org.uk/contact/" });
    expect(error).toBeNull();
    expect(data.text).toBe("new site");
  });

  it("refuses an address that isn't a plain http(s) one, without fetching", async () => {
    const fetchSpy = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchSpy);
    expect((await call("fetch_page", { slug: "abingdon", url: "file:///etc/passwd" })).error).toMatch(/http:\/\/ or https:\/\//);
    expect((await call("fetch_page", { slug: "abingdon", url: "https://abingdon.example.org:8443/" })).error).toMatch(/port/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("run_site_check", () => {
  // HTMLRewriter is a workerd global; this suite runs in node. The crudest
  // stand-in: the scraper is a collaborator here, tested properly in
  // packages/ai/src/foodbankCheck.test.ts.
  class CrudeHTMLRewriter {
    private handlers: { text(chunk: { text: string }): void }[] = [];
    on(_selector: string, handler: unknown): this {
      if (handler && typeof handler === "object" && "text" in handler) this.handlers.push(handler as { text(chunk: { text: string }): void });
      return this;
    }
    transform(res: Response): { text(): Promise<string> } {
      const handlers = this.handlers;
      return {
        async text(): Promise<string> {
          const stripped = (await res.text()).replace(/<[^>]*>/g, "");
          for (const handler of handlers) handler.text({ text: stripped });
          return stripped;
        },
      };
    }
  }

  it("writes nothing: no crawlitem rows and no network_id backfill, and says what it found", async () => {
    db.prepare(
      "UPDATE foodbank SET url = 'https://abingdon.example.org/', network_id = NULL, donation_points_url = 'https://abingdon.foodbank.org.uk/support-us/donate-food/' WHERE id = 1",
    ).run();
    const networkId = "0f8fad5b-d9cb-469f-a165-70867728950e";
    vi.stubGlobal("HTMLRewriter", CrudeHTMLRewriter);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: unknown) => {
        const url = String(input);
        if (url.includes("generativelanguage.googleapis.com")) {
          const reply = { details: { name: "Abingdon", address: "", postcode: "", phone_number: "", contact_email: "", charity_number: "", facebook_page: "", bankuet_slug: "", rss_url: "", news_url: "", donation_points_url: "", locations_url: "", contacts_url: "" }, locations: [], donation_points: [] };
          return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] });
        }
        if (url.includes("donate-food") && !url.endsWith("/support-us/donate-food/")) return Response.json([]);
        // Every page carries a network id the check page would save.
        return new Response(`<html><body><script>self.__next_f.push(["{\\"foodBank\\":{\\"id\\":\\"${networkId}\\"}"])</script>Hello</body></html>`, { headers: { "Content-Type": "text/html" } });
      }),
    );
    const before = foodbank("abingdon");
    const { data, error } = await call("run_site_check", { slug: "abingdon" });
    expect(error).toBeNull();
    expect(foodbank("abingdon")).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM crawlitem").get()).toEqual({ n: 0 });
    expect(data.network_id_found).toBe(networkId);
  });
});

describe("request size", () => {
  it("takes a full propose_changes batch, well past the public server's 64 KB", async () => {
    const items = Array.from({ length: 20 }, (_, i) => ({ kind: "flag", title: `Flag ${i}`, detail: "d".repeat(3900), evidence: "e".repeat(3900) }));
    const { data, error } = await call("propose_changes", { slug: "abingdon", items });
    expect(error).toBeNull();
    expect(data.filed).toBe(20);
  });
});

describe("review_status", () => {
  it("shows what is waiting and what was rejected", async () => {
    await call("propose_changes", { slug: "abingdon", items: [phoneChange] });
    await call("propose_changes", { slug: "bingley", items: [{ kind: "none", title: "All fine" }] });
    db.prepare("UPDATE review_item SET status = 'rejected', decided = '2099-01-01 00:00:00.000000', decided_by = 'jason@givefood.org.uk' WHERE foodbank_id = 2").run();
    const { data } = await call("review_status");
    expect(data.waiting).toEqual({ foodbanks: 1, items: 1 });
    expect(data.queue_head).toEqual([{ slug: "abingdon", name: "Abingdon", pending: 1 }]);
    expect(data.recent_rejections).toEqual([expect.objectContaining({ slug: "bingley", kind: "none", status: "rejected" })]);
    expect(data.decisions_last_30_days).toEqual([{ status: "rejected", kind: "none", field: null, n: 1 }]);
  });
});
