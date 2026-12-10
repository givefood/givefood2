import { describe, expect, it, beforeEach } from "vitest";
// @ts-ignore -- no node:sqlite types under this package's tsconfig
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_SQL } from "./schema.testkit";
import { insertFoodbank, sqliteD1 } from "./sqliteD1.testkit";
import { dumpFoodbanks, footprintSqm } from "./dumps";
import type { Session } from "./types";

// The foodbanks dump's bounds_* and footprintsqm columns. They were stored on
// `foodbank` until 0028 and are now worked out from the pins as the dump runs.

let db: DatabaseSync;
let session: Session;

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATIONS_SQL);
  session = sqliteD1(db).binding.withSession() as unknown as Session;
});

function seedChild(table: "foodbanklocation" | "foodbankdonationpoint", id: number, foodbankId: number, lat: number, lng: number, isClosed = 0): void {
  if (table === "foodbanklocation") {
    db.prepare(
      `INSERT INTO foodbanklocation (id, uuid, foodbank_id, name, slug, country, lat_lng, latitude, longitude, is_closed, modified)
       VALUES (?, ?, ?, ?, ?, 'England', ?, ?, ?, ?, '2026-01-01 00:00:00.000000')`,
    ).run(id, `loc-${id}`, foodbankId, `Location ${id}`, `location-${id}`, `${lat},${lng}`, lat, lng, isClosed);
  } else {
    db.prepare(
      `INSERT INTO foodbankdonationpoint (id, uuid, foodbank_id, name, slug, address, postcode, lat_lng, latitude, longitude,
         is_closed, in_store_only, modified)
       VALUES (?, ?, ?, ?, ?, '1 Retail Park', 'SP1 1AA', ?, ?, ?, ?, 0, '2026-01-01 00:00:00.000000')`,
    ).run(id, `dp-${id}`, foodbankId, `Shop ${id}`, `shop-${id}`, `${lat},${lng}`, lat, lng, isClosed);
  }
}

async function allDumpedFoodbanks() {
  const out = [];
  for await (const page of dumpFoodbanks(session)) out.push(...page);
  return out;
}

describe("footprintSqm", () => {
  // Real pre-0028 production values: the formula reproduces Django's stored
  // footprint to within 0.001%.
  it("matches Django's stored footprint for a real food bank", () => {
    // auchterarder-blue-door: stored footprint 130124.
    expect(footprintSqm(56.2982482, 56.2958902, -3.6993834, -3.7074088)).toBeCloseTo(130124, -1);
    // bildeston: stored 738.
    expect(footprintSqm(52.1077999, 52.1076899, 0.9085241999999999, 0.9076426)).toBe(738);
  });

  it("is 0 for a single pin and null without bounds", () => {
    expect(footprintSqm(51.07, 51.07, -1.79, -1.79)).toBe(0);
    expect(footprintSqm(null, null, null, null)).toBeNull();
  });
});

describe("dumpFoodbanks bounds", () => {
  it("boxes each food bank's pin and open children, and derives the footprint from the box", async () => {
    insertFoodbank(db, { id: 1, name: "Salisbury", slug: "salisbury", lat_lng: "51.07,-1.79", latitude: 51.07, longitude: -1.79 });
    insertFoodbank(db, { id: 2, name: "Andover", slug: "andover", lat_lng: "51.21,-1.48", latitude: 51.21, longitude: -1.48 });
    seedChild("foodbanklocation", 1, 1, 51.17, -1.78);
    seedChild("foodbankdonationpoint", 1, 1, 50.99, -1.86);
    seedChild("foodbankdonationpoint", 2, 1, 49.0, 1.0, 1); // closed: not in the box

    const rows = await allDumpedFoodbanks();
    const salisbury = rows.find((r) => r.slug === "salisbury")!;
    const andover = rows.find((r) => r.slug === "andover")!;

    expect([salisbury.bounds_north, salisbury.bounds_south, salisbury.bounds_east, salisbury.bounds_west]).toEqual([51.17, 50.99, -1.78, -1.86]);
    expect(salisbury.footprint).toBe(footprintSqm(51.17, 50.99, -1.78, -1.86));
    expect(salisbury.footprint).toBeGreaterThan(0);
    expect([andover.bounds_north, andover.bounds_south, andover.footprint]).toEqual([51.21, 51.21, 0]);
  });
});
