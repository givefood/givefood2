import { describe, expect, it, beforeEach } from "vitest";
// @ts-ignore -- no node:sqlite types under this package's tsconfig
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_SQL } from "./schema.testkit";
import { insertFoodbank, sqliteD1 } from "./sqliteD1.testkit";
import { getUuidRedirectTarget } from "./uuidRedirect";
import type { Session } from "./types";

// The old site's /<uuid>/ route: food bank, then location, then donation
// point. Real SQLite over the real migrations, so the UNION and the joins run
// as D1 runs them.

const FB = "a7ba51f52d3b4ddf959cb17992696521";
const FB2 = "11111111222233334444555555555555";
const LOC = "b0b0b0b0c1c14d1d8e1e0f0f0f0f0f0f";
const DP = "c0c0c0c0d1d14d1d8e1e0f0f0f0f0f0f";

let db: DatabaseSync;
let session: Session;

function seedLocation(id: number, uuid: string, foodbankId: number, slug: string): void {
  db.prepare(
    `INSERT INTO foodbanklocation (id, uuid, foodbank_id, name, slug, country, lat_lng, modified)
     VALUES (?, ?, ?, ?, ?, 'England', '51.5,-0.1', '2026-01-01 00:00:00.000000')`,
  ).run(id, uuid, foodbankId, `Location ${id}`, slug);
}

function seedDonationPoint(id: number, uuid: string, foodbankId: number, slug: string): void {
  db.prepare(
    `INSERT INTO foodbankdonationpoint (id, uuid, foodbank_id, name, slug, address, postcode, lat_lng, in_store_only, modified)
     VALUES (?, ?, ?, ?, ?, '1 Retail Park', 'SP1 1AA', '51.5,-0.1', 0, '2026-01-01 00:00:00.000000')`,
  ).run(id, uuid, foodbankId, `Shop ${id}`, slug);
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATIONS_SQL);
  session = sqliteD1(db).binding.withSession() as unknown as Session;
  insertFoodbank(db, { id: 1, name: "Hackney", slug: "hackney", uuid: FB });
  insertFoodbank(db, { id: 2, name: "Salisbury", slug: "salisbury", uuid: FB2 });
  seedLocation(10, LOC, 2, "pembroke-road");
  seedDonationPoint(20, DP, 2, "tesco-southampton-road");
});

describe("getUuidRedirectTarget", () => {
  it("finds a food bank from the dashed form the site publishes", async () => {
    expect(await getUuidRedirectTarget(session, "a7ba51f5-2d3b-4ddf-959c-b17992696521")).toEqual({ kind: "foodbank", foodbankSlug: "hackney" });
  });

  it("finds a location with its own food bank's slug", async () => {
    expect(await getUuidRedirectTarget(session, LOC)).toEqual({ kind: "location", foodbankSlug: "salisbury", slug: "pembroke-road" });
  });

  it("finds a donation point with its own food bank's slug", async () => {
    expect(await getUuidRedirectTarget(session, DP.toUpperCase())).toEqual({
      kind: "donationpoint",
      foodbankSlug: "salisbury",
      slug: "tesco-southampton-road",
    });
  });

  it("prefers the food bank, then the location, when a uuid is in more than one table", async () => {
    seedLocation(11, FB, 2, "clash");
    seedDonationPoint(21, LOC, 1, "clash");
    expect(await getUuidRedirectTarget(session, FB)).toEqual({ kind: "foodbank", foodbankSlug: "hackney" });
    expect(await getUuidRedirectTarget(session, LOC)).toEqual({ kind: "location", foodbankSlug: "salisbury", slug: "pembroke-road" });
  });

  it("returns null for an unknown uuid", async () => {
    expect(await getUuidRedirectTarget(session, "0".repeat(32))).toBeNull();
  });
});
