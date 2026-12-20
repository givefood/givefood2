import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_SQL } from "@givefood/db/src/schema.testkit";
import { insertFoodbank, sqliteD1 } from "@givefood/db/src/sqliteD1.testkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../index";
import type { AppEnv } from "../../types";

// /<uuid>/ -> the food bank, location or donation point page, as the old
// site's uuid_redir did. Every food bank page publishes this URL in its
// JSON-LD sameAs, so a 404 here is a broken link on every one of them.

const ORIGIN = "https://www.givefood.org.uk";
const execCtx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as unknown as ExecutionContext;

const FB = "a7ba51f5-2d3b-4ddf-959c-b17992696521";
const LOC = "b0b0b0b0-c1c1-4d1d-8e1e-0f0f0f0f0f0f";
const DP = "c0c0c0c0-d1d1-4d1d-8e1e-0f0f0f0f0f0f";
const dashless = (u: string) => u.replace(/-/g, "");

let db: DatabaseSync;

function env(): AppEnv["Bindings"] {
  return {
    DB: sqliteD1(db).binding,
    SESSIONS: { get: async () => null, put: async () => {}, delete: async () => {} },
    DATA: { get: async () => null, put: async () => {}, delete: async () => {} },
    CSRF_SECRET: "test-csrf-secret-not-a-real-one",
    SITE_DOMAIN: ORIGIN,
  } as unknown as AppEnv["Bindings"];
}

const get = (path: string) => app.fetch(new Request(`${ORIGIN}${path}`), env(), execCtx);

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATIONS_SQL);
  insertFoodbank(db, { id: 1, name: "Hackney", slug: "hackney", uuid: dashless(FB) });
  db.prepare(
    `INSERT INTO foodbanklocation (id, uuid, foodbank_id, name, slug, country, lat_lng, modified)
     VALUES (10, ?, 1, 'Mare Street', 'mare-street', 'England', '51.5,-0.1', '2026-01-01 00:00:00.000000')`,
  ).run(dashless(LOC));
  db.prepare(
    `INSERT INTO foodbankdonationpoint (id, uuid, foodbank_id, name, slug, address, postcode, lat_lng, in_store_only, modified)
     VALUES (20, ?, 1, 'Tesco Morning Lane', 'tesco-morning-lane', '1 Morning Lane', 'E9 6NA', '51.5,-0.1', 0, '2026-01-01 00:00:00.000000')`,
  ).run(dashless(DP));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /<uuid>/", () => {
  it.each([
    [`/${FB}/`, "/needs/at/hackney/"],
    [`/${LOC}/`, "/needs/at/hackney/mare-street/"],
    [`/${DP}/`, "/needs/at/hackney/donationpoint/tesco-morning-lane/"],
    [`/${FB.toUpperCase()}/`, "/needs/at/hackney/"],
    [`/cy/${FB}/`, "/cy/needs/at/hackney/"],
    [`/gd/${DP}/`, "/gd/needs/at/hackney/donationpoint/tesco-morning-lane/"],
  ])("302s %s to %s", async (path, target) => {
    const res = await get(path);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(target);
  });

  it("301s the unslashed form to the slashed one first", async () => {
    const res = await get(`/${FB}`);
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`${ORIGIN}/${FB}/`);
  });

  it("404s an unknown uuid", async () => {
    const res = await get("/00000000-0000-0000-0000-000000000000/");
    expect(res.status).toBe(404);
  });
});
