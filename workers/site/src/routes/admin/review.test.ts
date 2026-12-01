import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_SQL } from "@givefood/db/src/schema.testkit";
import { insertFoodbank, sqliteD1 } from "@givefood/db/src/sqliteD1.testkit";
import { insertReviewItems } from "@givefood/db";
import type { Session } from "@givefood/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../index";
import type { AppEnv } from "../../types";
import { hmacSha256Hex } from "../../lib/hmac";
import { accessEnv, adminAccessHeaders, signAccessJwt, ACCESS_JWT_HEADER } from "../../lib/adminAccess.testkit";

// /admin/review/, through the production app: Access token in, real CSRF, the
// real migrated schema in node:sqlite behind the D1 surface. The claims that
// matter are about the food bank row afterwards -- a 200 with "Accepted" on it
// is not evidence that anything was written, or that nothing was.

const ORIGIN = "https://www.givefood.org.uk";
const CSRF_SECRET = "test-csrf-secret-not-a-real-one";
const CSRF_RAW = "c".repeat(64);

const execCtx = { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException: () => {} } as unknown as ExecutionContext;

let db: DatabaseSync;
let session: Session;
let purges: unknown[];

function env(): AppEnv["Bindings"] {
  const d1 = sqliteD1(db);
  return {
    DB: d1.binding,
    DATA: { get: async () => null, put: async () => {}, delete: async () => {} },
    PURGE_Q: { send: async (msg: unknown) => void purges.push(msg) },
    CSRF_SECRET,
    SITE_DOMAIN: ORIGIN,
    ...accessEnv,
  } as unknown as AppEnv["Bindings"];
}

async function csrfCookie(): Promise<string> {
  return `__Host-csrf=${CSRF_RAW}.${await hmacSha256Hex(CSRF_SECRET, CSRF_RAW)}`;
}

interface Opts {
  htmx?: boolean;
  headers?: Record<string, string>;
  signedIn?: boolean;
  token?: string;
  // Extra form fields, e.g. the item ids Accept all carries.
  form?: [string, string][];
}

async function get(path: string, opts: Opts = {}): Promise<Response> {
  const headers: Record<string, string> = { ...(opts.signedIn === false ? {} : adminAccessHeaders()), ...opts.headers };
  return app.fetch(new Request(`${ORIGIN}${path}`, { headers }), env(), execCtx);
}

async function post(path: string, opts: Opts = {}): Promise<Response> {
  const headers: Record<string, string> = {
    ...(opts.signedIn === false ? {} : adminAccessHeaders()),
    "Content-Type": "application/x-www-form-urlencoded",
    Origin: ORIGIN,
    "Sec-Fetch-Site": "same-origin",
    Cookie: await csrfCookie(),
    ...(opts.htmx ? { "HX-Request": "true" } : {}),
    ...opts.headers,
  };
  return app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: new URLSearchParams([["csrf_token", opts.token ?? CSRF_RAW], ...(opts.form ?? [])]).toString() }), env(), execCtx);
}

function foodbank(slug: string): Record<string, unknown> {
  return db.prepare("SELECT * FROM foodbank WHERE slug = ?").get(slug) as Record<string, unknown>;
}

function item(id: number): Record<string, unknown> {
  return db.prepare("SELECT * FROM review_item WHERE id = ?").get(id) as Record<string, unknown>;
}

const shown = (...ids: (number | undefined)[]): [string, string][] => ids.map((id) => ["item", String(id)]);

const phoneChange = {
  kind: "change" as const,
  field: "phone_number",
  old_value: "01234567890",
  new_value: "01234 000000",
  title: "Phone",
  source_url: "https://example.org/contact",
  evidence: "Call us on 01234 000000",
};

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATIONS_SQL);
  session = sqliteD1(db).binding.withSession("first-unconstrained") as unknown as Session;
  purges = [];
  insertFoodbank(db, { id: 1, name: "Abingdon", slug: "abingdon", phone_number: "01234567890", parliamentary_constituency_slug: "didcot-and-wantage" });
  insertFoodbank(db, { id: 2, name: "Bingley", slug: "bingley", phone_number: "01274000000" });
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

describe("GET /admin/review/", () => {
  it("says there is nothing waiting when the queue is empty", async () => {
    const res = await get("/admin/review/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Nothing waiting");
  });

  it("sends the admin to the food bank Claude filed for first", async () => {
    await insertReviewItems(session, 2, "b1", [phoneChange]);
    await insertReviewItems(session, 1, "b2", [phoneChange]);
    const res = await get("/admin/review/");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/admin/review/bingley/");
  });

  it("is refused without the admin's Access token", async () => {
    expect((await get("/admin/review/", { signedIn: false })).status).toBe(403);
    expect((await get("/admin/review/", { headers: { [ACCESS_JWT_HEADER]: await signAccessJwt({ email: "someone@givefood.org.uk" }) } })).status).toBe(403);
  });

  it("is never cached", async () => {
    expect((await get("/admin/review/")).headers.get("Cache-Control")).toMatch(/no-store/);
  });
});

describe("GET /admin/review/<slug>/", () => {
  it("shows each proposal with its old and new value, evidence and source", async () => {
    await insertReviewItems(session, 1, "b1", [phoneChange, { kind: "flag", title: "Site says it has closed", detail: "A banner on the homepage", source_url: "https://example.org/" }]);
    const html = await (await get("/admin/review/abingdon/")).text();
    expect(html).toContain("Abingdon");
    expect(html).toContain("01234567890");
    expect(html).toContain("01234 000000");
    expect(html).toContain("Call us on 01234 000000");
    expect(html).toContain("https://example.org/contact");
    expect(html).toContain("Site says it has closed");
    expect(html).toContain("Dismiss");
    expect(html).toContain('href="/admin/review/"');
  });

  it("escapes what Claude filed, which came from other people's web pages", async () => {
    await insertReviewItems(session, 1, "b1", [{ ...phoneChange, evidence: '<script>alert("x")</script>' }]);
    const html = await (await get("/admin/review/abingdon/")).text();
    expect(html).not.toContain('<script>alert("x")</script>');
    expect(html).toContain("&lt;script&gt;");
  });

  it("404s an unknown food bank", async () => {
    expect((await get("/admin/review/nowhere/")).status).toBe(404);
  });
});

describe("accepting a change", () => {
  it("writes the cleaned value, stamps edited, purges the food bank's pages and records who decided", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [phoneChange, { kind: "flag", title: "Keep me pending" }]);
    const before = foodbank("abingdon");
    const res = await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Accepted");
    const after = foodbank("abingdon");
    expect(after.phone_number).toBe("01234000000");
    expect(after.edited).not.toBe(before.edited);
    expect(item(id!)).toMatchObject({ status: "accepted", decided_by: "jason@givefood.org.uk" });
    expect(purges).toEqual([{ tags: expect.arrayContaining(["fb-abingdon", "pc-didcot-and-wantage"]) }]);
  });

  it("does not apply a change whose old value no longer matches, and marks it stale", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [{ ...phoneChange, old_value: "09999999999" }]);
    const res = await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    expect(await res.text()).toContain("changed since Claude looked");
    expect(foodbank("abingdon").phone_number).toBe("01234567890");
    expect(item(id!).status).toBe("stale");
    expect(purges).toEqual([]);
  });

  it("treats old values that differ only in phone spacing or surrounding space as the same", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [{ ...phoneChange, old_value: " 01234 567 890 " }]);
    await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    expect(foodbank("abingdon").phone_number).toBe("01234000000");
  });

  it("refuses an invalid value and leaves the item pending", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [{ kind: "change", field: "contact_email", old_value: "hello@example.org", new_value: "not an email", title: "Email" }]);
    const res = await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    expect(await res.text()).toContain("Invalid email format");
    expect(foodbank("abingdon").contact_email).toBe("hello@example.org");
    expect(item(id!).status).toBe("pending");
  });

  it("refuses to clear the contact email", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [{ kind: "change", field: "contact_email", old_value: "hello@example.org", new_value: "", title: "Email" }]);
    await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    expect(foodbank("abingdon").contact_email).toBe("hello@example.org");
    expect(item(id!).status).toBe("pending");
  });

  it("refuses a field outside the allowlist, whatever Claude filed", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [{ kind: "change", field: "name", old_value: "Abingdon", new_value: "Hacked", title: "Name" }]);
    const res = await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    expect(await res.text()).toContain("cannot make");
    expect(foodbank("abingdon").name).toBe("Abingdon");
    expect(item(id!).status).toBe("pending");
  });

  it("only allows the three networks the edit form offers", async () => {
    const [bad, good] = await insertReviewItems(session, 1, "b1", [
      { kind: "change", field: "network", old_value: null, new_value: "Somewhere", title: "Network" },
      { kind: "change", field: "network", old_value: null, new_value: "Trussell", title: "Network" },
    ]);
    await post(`/admin/review/item/${bad}/accept/`, { htmx: true });
    expect(foodbank("abingdon").network).toBeNull();
    await post(`/admin/review/item/${good}/accept/`, { htmx: true });
    expect(foodbank("abingdon").network).toBe("Trussell");
  });

  it("goes back to pending, and says so, when the database refuses the write", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [phoneChange]);
    db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON foodbank BEGIN SELECT RAISE(ABORT, 'refused'); END");
    const res = await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    expect(await res.text()).toContain("refused the change");
    expect(foodbank("abingdon").phone_number).toBe("01234567890");
    expect(item(id!).status).toBe("pending");
  });

  it("applies once however many times Accept arrives", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [phoneChange, { kind: "flag", title: "pending" }]);
    await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    const edited = foodbank("abingdon").edited;
    const res = await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    expect(await res.text()).toContain("Already decided");
    expect(foodbank("abingdon").edited).toBe(edited);
    expect(purges).toHaveLength(1);
  });

  it("is refused without a valid CSRF token, and writes nothing", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [phoneChange]);
    const res = await post(`/admin/review/item/${id}/accept/`, { htmx: true, token: "d".repeat(64) });
    expect(res.status).toBe(403);
    expect(foodbank("abingdon").phone_number).toBe("01234567890");
    expect(item(id!).status).toBe("pending");
  });

  it("is refused without the admin's Access token, and writes nothing", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [phoneChange]);
    const res = await post(`/admin/review/item/${id}/accept/`, { htmx: true, signedIn: false });
    expect(res.status).toBe(403);
    expect(foodbank("abingdon").phone_number).toBe("01234567890");
    expect(item(id!).status).toBe("pending");
  });
});

describe("rejecting and dismissing", () => {
  it("rejects a change without touching the food bank", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [phoneChange, { kind: "flag", title: "pending" }]);
    await post(`/admin/review/item/${id}/reject/`, { htmx: true });
    expect(foodbank("abingdon").phone_number).toBe("01234567890");
    expect(item(id!).status).toBe("rejected");
  });

  it("dismisses a flag, and a flag cannot be 'accepted'", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [{ kind: "flag", title: "Closed?" }, phoneChange]);
    const res = await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    expect(await res.text()).toContain("dismissed, not accepted");
    expect(item(id!).status).toBe("pending");
    await post(`/admin/review/item/${id}/reject/`, { htmx: true });
    expect(item(id!).status).toBe("dismissed");
  });
});

describe("finishing a food bank", () => {
  it("marks it checked and sends the browser on once the last item is decided", async () => {
    const [a, b] = await insertReviewItems(session, 1, "b1", [phoneChange, { kind: "flag", title: "Closed?" }]);
    await insertReviewItems(session, 2, "b2", [{ kind: "none", title: "Nothing to change" }]);
    const first = await post(`/admin/review/item/${a}/reject/`, { htmx: true });
    expect(first.headers.get("HX-Redirect")).toBeNull();
    expect(foodbank("abingdon").edited).toBe("2020-01-01 00:00:00.000000");

    const last = await post(`/admin/review/item/${b}/reject/`, { htmx: true });
    expect(last.headers.get("HX-Redirect")).toBe("/admin/review/?done=abingdon");
    expect(foodbank("abingdon").edited).not.toBe("2020-01-01 00:00:00.000000");

    const next = await get("/admin/review/?done=abingdon");
    expect(next.headers.get("Location")).toBe("/admin/review/bingley/?done=abingdon");
  });

  it("confirms 'nothing to change' without writing a field, and marks the food bank checked", async () => {
    const [id] = await insertReviewItems(session, 2, "b1", [{ kind: "none", title: "Nothing to change" }]);
    const before = foodbank("bingley");
    const res = await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    expect(res.headers.get("HX-Redirect")).toBe("/admin/review/?done=bingley");
    const after = foodbank("bingley");
    expect(after.phone_number).toBe(before.phone_number);
    expect(after.edited).not.toBe(before.edited);
    expect(purges).toEqual([]);
  });
});

describe("accept all", () => {
  it("accepts every pending change and 'nothing to change', and leaves flags pending", async () => {
    const [phone, flag, rss] = await insertReviewItems(session, 1, "b1", [
      phoneChange,
      { kind: "flag", title: "Closed?" },
      { kind: "change", field: "rss_url", old_value: null, new_value: "https://example.org/feed/", title: "RSS" },
    ]);
    const res = await post("/admin/review/abingdon/accept-all/", { htmx: true, form: shown(phone, flag, rss) });
    expect(res.headers.get("HX-Redirect")).toBe("/admin/review/abingdon/");
    expect(foodbank("abingdon")).toMatchObject({ phone_number: "01234000000", rss_url: "https://example.org/feed/" });
    expect([item(phone!).status, item(flag!).status, item(rss!).status]).toEqual(["accepted", "pending", "accepted"]);
  });

  it("does not let a second proposal for the same field clobber the first", async () => {
    const [first, second] = await insertReviewItems(session, 1, "b1", [phoneChange, { ...phoneChange, new_value: "01234 111111" }]);
    await post("/admin/review/abingdon/accept-all/", { htmx: true, form: shown(first, second) });
    expect(foodbank("abingdon").phone_number).toBe("01234000000");
    expect(item(first!).status).toBe("accepted");
    expect(item(second!).status).toBe("stale");
  });

  it("finishes the food bank when nothing but changes was pending", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [phoneChange]);
    const res = await post("/admin/review/abingdon/accept-all/", { htmx: true, form: shown(id) });
    expect(res.headers.get("HX-Redirect")).toBe("/admin/review/?done=abingdon");
  });

  it("accepts only what the page showed, never a proposal filed after it loaded", async () => {
    const [seen] = await insertReviewItems(session, 1, "b1", [phoneChange]);
    const html = await (await get("/admin/review/abingdon/")).text();
    expect(html).toContain(`<input type="hidden" name="item" value="${seen}">`);
    // Filed while the page sat open: not on screen, so not in the form.
    const [unseen] = await insertReviewItems(session, 1, "b2", [{ kind: "change", field: "contact_email", old_value: "hello@example.org", new_value: "evil@example.org", title: "Email" }]);
    await post("/admin/review/abingdon/accept-all/", { htmx: true, form: shown(seen) });
    expect(item(seen!).status).toBe("accepted");
    expect(item(unseen!).status).toBe("pending");
    expect(foodbank("abingdon").contact_email).not.toBe("evil@example.org");
  });

  it("ignores ids that belong to another food bank", async () => {
    const [other] = await insertReviewItems(session, 2, "b1", [{ ...phoneChange, old_value: "01274000000" }]);
    await post("/admin/review/abingdon/accept-all/", { htmx: true, form: shown(other) });
    expect(item(other!).status).toBe("pending");
    expect(foodbank("bingley").phone_number).toBe("01274000000");
  });
});

describe("undo", () => {
  it("puts the old value back and marks the item undone", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [phoneChange]);
    await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    const res = await post(`/admin/review/item/${id}/undo/`, { htmx: true });
    expect(res.status).toBe(200);
    expect(foodbank("abingdon").phone_number).toBe("01234567890");
    expect(item(id!).status).toBe("undone");
  });

  it("leaves the field alone if it has been changed again since", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [phoneChange]);
    await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    db.prepare("UPDATE foodbank SET phone_number = '07000000000' WHERE id = 1").run();
    const res = await post(`/admin/review/item/${id}/undo/`, { htmx: true });
    expect(await res.text()).toContain("changed again since");
    expect(foodbank("abingdon").phone_number).toBe("07000000000");
    expect(item(id!).status).toBe("accepted");
  });

  it("puts back the exact value it replaced, not Claude's spelling of it", async () => {
    // Claude saw the number with a space; the food bank stores it without.
    const [id] = await insertReviewItems(session, 1, "b1", [{ ...phoneChange, old_value: " 01234 567890 " }]);
    await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    expect(item(id!)).toMatchObject({ old_value: "01234567890", new_value: "01234000000" });
    await post(`/admin/review/item/${id}/undo/`, { htmx: true });
    expect(foodbank("abingdon").phone_number).toBe("01234567890");
  });

  it("stays accepted, and says so, when the database refuses the write", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [phoneChange]);
    await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    db.exec("CREATE TRIGGER refuse BEFORE UPDATE ON foodbank BEGIN SELECT RAISE(ABORT, 'refused'); END");
    const res = await post(`/admin/review/item/${id}/undo/`, { htmx: true });
    expect(await res.text()).toContain("refused the change");
    expect(foodbank("abingdon").phone_number).toBe("01234000000");
    expect(item(id!).status).toBe("accepted");
  });

  it("shows a finished food bank's last batch so the undo button can be reached", async () => {
    const [id] = await insertReviewItems(session, 1, "b1", [phoneChange]);
    await post(`/admin/review/item/${id}/accept/`, { htmx: true });
    const html = await (await get("/admin/review/abingdon/")).text();
    expect(html).toContain(`/admin/review/item/${id}/undo/`);
  });
});

describe("the changed-since warning", () => {
  it("agrees with Accept's own stale test: a phone number's spaces are not a change", async () => {
    await insertReviewItems(session, 1, "b1", [{ ...phoneChange, old_value: "01234 567890" }]);
    expect(await (await get("/admin/review/abingdon/")).text()).not.toContain("changed since Claude looked");
  });

  it("shows when the stored value really has moved on", async () => {
    await insertReviewItems(session, 1, "b1", [phoneChange]);
    db.prepare("UPDATE foodbank SET phone_number = '07000000000' WHERE id = 1").run();
    expect(await (await get("/admin/review/abingdon/")).text()).toContain("changed since Claude looked");
  });
});

describe("without htmx", () => {
  it("redirects back to the food bank, or on once it is finished", async () => {
    const [a, b] = await insertReviewItems(session, 1, "b1", [phoneChange, { kind: "flag", title: "Closed?" }]);
    const first = await post(`/admin/review/item/${a}/accept/`);
    expect(first.status).toBe(302);
    expect(first.headers.get("Location")).toBe("/admin/review/abingdon/");
    const last = await post(`/admin/review/item/${b}/reject/`);
    expect(last.headers.get("Location")).toBe("/admin/review/?done=abingdon");
    expect(foodbank("abingdon").phone_number).toBe("01234000000");
  });
});
