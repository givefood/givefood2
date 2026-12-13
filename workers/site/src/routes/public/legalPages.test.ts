import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_SQL as SCHEMA } from "@givefood/db/src/schema.testkit";
import { ROUTES } from "@givefood/urls";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../index";
import type { AppEnv } from "../../types";

// routes/public/legalPages.ts -- /privacy/delete/ (the page Google Play's Data
// safety form links to) and /terms/ (the terms of use Google's Connected
// Console asks for). Both are static, English-only pages that work like
// /privacy/, so this file pins the same things privacy.test.ts does that
// matter for a page anyone links to from outside: what it says, that it has
// no locale forms, the week at the edge, and no database or subrequest.
// The harness is privacy.test.ts's: the real app, real templates, an
// in-memory database that records every statement, and a fetch that refuses.

const ORIGIN = "https://www.givefood.org.uk";

// middleware/runtimeIdentity.ts turns CF_VERSION_METADATA.id into `version`
// (first 8 characters), which page.njk cache-busts every stylesheet with.
// Fixed here so `?v=` is an assertable value rather than the "unknown"
// fallback. It is minted ONCE PER ISOLATE by that middleware, so a second
// value in this file would silently be ignored -- hence one constant.
const VERSION_ID = "abcd1234-0000-4000-8000-000000000000";
const VERSION = "abcd1234";

type Bindable = null | number | bigint | string | Uint8Array;

// The slice of the D1 Sessions API packages/db uses, over node:sqlite, with
// every prepared statement recorded. `prepared` is the point: "the page still
// renders" is equally true with and without a database read, so the only way
// to pin "this handler touches no database at all" is to look at the
// statements that reached the engine.
function d1Session(db: DatabaseSync, prepared: string[]): D1DatabaseSession {
  const statement = (sql: string, params: Bindable[]) => ({
    bind: (...next: unknown[]) => statement(sql, next as Bindable[]),
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params), success: true, meta: {} }),
    run: async () => {
      db.prepare(sql).run(...params);
      return { success: true, meta: {} };
    },
  });
  return {
    prepare: (sql: string) => {
      prepared.push(sql);
      return statement(sql, []);
    },
    getBookmark: () => null,
  } as unknown as D1DatabaseSession;
}

const execCtx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as unknown as ExecutionContext;

let db: DatabaseSync;
let prepared: string[];
let outbound: string[];

function env(): AppEnv["Bindings"] {
  return {
    DB: { withSession: () => d1Session(db, prepared) },
    SESSIONS: { get: async () => null, put: async () => {}, delete: async () => {} },
    DATA: { get: async () => null, put: async () => {}, delete: async () => {} },
    CSRF_SECRET: "test-csrf-secret-not-a-real-one",
    SITE_DOMAIN: ORIGIN,
    CF_VERSION_METADATA: { id: VERSION_ID },
  } as unknown as AppEnv["Bindings"];
}

// One database for the whole file: nothing here writes to it, and applying
// every migration is the expensive part. `prepared` is what has to be
// per-test, and that is reset below.
beforeAll(() => {
  db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
});

afterAll(() => {
  db.close();
});

beforeEach(() => {
  prepared = [];
  outbound = [];
  // Records any subrequest and refuses it loudly. A page whose entire value is
  // that it renders from nothing must not grow a fetch to a consent vendor, a
  // policy generator or an analytics endpoint -- and if one appears the
  // failure should name the URL rather than show up as a slow test.
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    outbound.push(url);
    throw new Error(`unexpected outbound fetch to ${url}`);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// `async`, not a bare arrow: app.fetch is typed Response | Promise<Response>.
// The ExecutionContext is not optional -- lib/appendSlash.ts reads
// c.executionCtx to re-enter the app for its trailing-slash probe, and a
// context built without one throws there, turning a 301 into a 500.
const get = async (path: string, headers: Record<string, string> = {}): Promise<Response> =>
  app.fetch(new Request(`${ORIGIN}${path}`, { headers }), env(), execCtx);

const body = async (path: string, headers: Record<string, string> = {}): Promise<string> => (await get(path, headers)).text();


const PAGES = [
  { path: "/privacy/delete/", name: "privacy_delete", title: "Delete your data from the Give Food app", h1: "Delete your data from the Give Food app" },
  { path: "/terms/", name: "terms", title: "Give Food terms of use", h1: "Terms of use" },
] as const;

describe("/privacy/delete/ -- what Google Play's Data safety form links to", () => {
  // Play asks that the page names the app and its developer as the store
  // shows them, gives the steps to ask for deletion, and says what's deleted,
  // what's kept and for how long. Each of those is a sentence below.
  it("names the app and the charity, gives the steps and says what's kept", async () => {
    const html = await body("/privacy/delete/");
    const headings = [...html.matchAll(/<h2>([^<]*)<\/h2>/g)].map((m) => m[1]);

    expect(headings).toEqual(["Delete it in the app", "If you've already deleted the app", "What we can't delete, and why"]);
    expect(html).toContain("made by Give Food, a registered charity in England and Wales (1188192)");
    expect(html).toContain("<li>Tap each food bank, then tap Following at the top of its page to stop following it.</li>");
    expect(html).toContain("<li>Tap each reminder, then tap Reminder on at the top of its page to turn it off.</li>");
    expect(html).toContain("deleting the app on its own doesn't remove them");
    expect(html).toContain('<a href="mailto:mail@givefood.org.uk?subject=Delete%20my%20app%20data">mail@givefood.org.uk</a>');
    expect(html).toContain("reply within one month");
    expect(html).toContain("We keep counts of needs viewed for 3 months.");
    expect(html).toContain("<strong>Crash reports</strong> hold nothing that identifies you or your phone either");
    expect(html).toContain("<strong>Request logs</strong> are deleted after 7 days.");
    expect(html).toContain('<a href="/privacy/">privacy policy</a>');
  });

  it("is linked from the privacy policy's Your rights", async () => {
    expect(await body("/privacy/")).toContain('<a href="/privacy/delete/">Delete your data from the Give Food app</a>');
  });
});

describe("/terms/ -- what Google's Connected Console asks for", () => {
  it("carries every section, in order, with the charity, the law and the contact address", async () => {
    const html = await body("/terms/");
    const headings = [...html.matchAll(/<h2>([^<]*)<\/h2>/g)].map((m) => m[1]);

    expect(headings).toEqual([
      "Using Give Food",
      "The information we show",
      "Notifications and reminders",
      "Siri, Gemini and other assistants",
      "Using our data",
      "Our responsibility",
      "Your information",
      "Changes to these terms",
    ]);
    expect(html).toContain("Give Food is a registered charity in England and Wales (1188192).");
    expect(html).toContain("These terms are under the law of England and Wales. If you live in Scotland or Northern Ireland, you can also take a claim to the courts there.");
    // Gemini's connected app runs under these terms, so they say whose
    // assistant it is and that it can get things wrong.
    expect(html).toContain("Apple and Google run their assistants under their own terms and privacy policies, not ours.");
    expect(html).toContain("the assistant can get things wrong or leave things out");
    expect(html).toContain("Nothing in these terms takes away rights you have by law.");
    expect(html).toContain('<a href="/flag/">tell us</a>');
    expect(html).toContain('<a href="/api/2/">API page</a>');
    expect(html).toContain('<a href="/privacy/">privacy policy</a>');
    expect(html).toContain('<a href="mailto:mail@givefood.org.uk">mail@givefood.org.uk</a>');
    // The address the charity register holds, as the Electronic Commerce
    // Regulations ask, and as the emails' footer already gives it.
    expect(html).toContain("or write to Give Food, 61 Bridge Street, Kington, HR5 3DJ.");
  });
});

for (const page of PAGES) {
  describe(`${page.path} -- an English-only static page, like /privacy/`, () => {
    it("renders its own template, title and heading, canonical at its own URL", async () => {
      const res = await get(page.path);

      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe("text/html; charset=UTF-8");
      const html = await res.text();
      expect(html).toContain(`<title>${page.title}</title>`);
      expect(html).toContain(`<h1>${page.h1}</h1>`);
      expect(html).toContain(`<link rel="canonical" href="${ORIGIN}${page.path}">`);
      expect(html).toContain(`<link rel="stylesheet" href="/static/css/gf.css?v=${VERSION}">`);
    });

    it("answers at the URL the ROUTES table gives it", () => {
      expect(ROUTES[page.name]).toBe(page.path);
    });

    it("has no other language forms, and 404s under every locale prefix", async () => {
      const html = await body(page.path, { "Accept-Language": "cy,gd;q=0.9,en;q=0.5" });
      expect(html).not.toContain('<link rel="alternate"');
      expect(html).toContain('<html lang="en">');

      for (const prefix of ["cy", "ga", "gd", "en"]) {
        expect((await get(`/${prefix}${page.path}`)).status, `/${prefix}${page.path}`).toBe(404);
      }
    });

    it("is held at the edge for a week, with no cookie, tag, query or subrequest", async () => {
      const res = await get(page.path);

      expect(res.headers.get("Cache-Control")).toBe("public, max-age=300, s-maxage=604800");
      expect(res.headers.get("CDN-Cache-Control")).toBe("public, max-age=604800, stale-while-revalidate=604800");
      expect(res.headers.get("Set-Cookie")).toBeNull();
      expect(res.headers.get("Cache-Tag")).toBeNull();
      expect(await res.text()).not.toContain("csrfmiddlewaretoken");
      expect(prepared).toEqual([]);
      expect(outbound).toEqual([]);
    });

    it("301s a missing trailing slash", async () => {
      const res = await get(page.path.slice(0, -1));

      expect(res.status).toBe(301);
      expect(res.headers.get("Location")).toBe(`${ORIGIN}${page.path}`);
    });
  });
}
