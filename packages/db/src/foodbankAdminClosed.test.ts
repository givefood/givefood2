import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { updateFoodbankFields } from "./foodbankAdmin";
import { MIGRATIONS_SQL } from "./schema.testkit";
import { insertFoodbank, sqliteD1 } from "./sqliteD1.testkit";
import type { Session } from "./types";

// Locations and donation points keep their own is_closed (for the partial
// indexes the map and finder queries use) but have no edit field for it, so
// the food bank's edit copies it down. Against the real schema, so the
// statements run as they would on D1.
let db: DatabaseSync;
let session: Session;

function seedChildren(foodbankId: number, n: number): void {
  for (let i = 1; i <= n; i++) {
    const id = foodbankId * 10 + i;
    db.prepare(
      `INSERT INTO foodbanklocation (id, uuid, foodbank_id, name, slug, country, lat_lng, is_closed, modified)
       VALUES (?, ?, ?, ?, ?, 'England', '51.5,-0.1', 0, '2020-01-01 00:00:00.000000')`,
    ).run(id, `loc-${id}`, foodbankId, `Location ${id}`, `location-${id}`);
    db.prepare(
      `INSERT INTO foodbankdonationpoint (id, uuid, foodbank_id, name, slug, address, postcode, lat_lng, is_closed, in_store_only, modified)
       VALUES (?, ?, ?, ?, ?, '1 High Street', 'AB1 2CD', '51.5,-0.1', 0, 0, '2020-01-01 00:00:00.000000')`,
    ).run(id, `dp-${id}`, foodbankId, `Shop ${id}`, `shop-${id}`);
  }
}

const closedFlags = (table: string, foodbankId: number): number[] =>
  (db.prepare(`SELECT is_closed FROM ${table} WHERE foodbank_id = ? ORDER BY id`).all(foodbankId) as { is_closed: number }[]).map((r) => r.is_closed);

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATIONS_SQL);
  session = sqliteD1(db).binding.withSession() as unknown as Session;
  insertFoodbank(db, { id: 1, name: "Salisbury", slug: "salisbury" });
  insertFoodbank(db, { id: 2, name: "Brixton", slug: "brixton" });
  seedChildren(1, 2);
  seedChildren(2, 1);
});

describe("updateFoodbankFields: is_closed", () => {
  it("closes the food bank's locations and donation points with it", async () => {
    await updateFoodbankFields(session, 1, { is_closed: 1 }, true);

    expect(db.prepare("SELECT is_closed FROM foodbank WHERE id = 1").get()).toEqual({ is_closed: 1 });
    expect(closedFlags("foodbanklocation", 1)).toEqual([1, 1]);
    expect(closedFlags("foodbankdonationpoint", 1)).toEqual([1, 1]);
  });

  it("reopens them when the food bank reopens", async () => {
    await updateFoodbankFields(session, 1, { is_closed: 1 }, true);
    await updateFoodbankFields(session, 1, { is_closed: 0 }, true);

    expect(closedFlags("foodbanklocation", 1)).toEqual([0, 0]);
    expect(closedFlags("foodbankdonationpoint", 1)).toEqual([0, 0]);
  });

  it("leaves other food banks' locations and donation points alone", async () => {
    await updateFoodbankFields(session, 1, { is_closed: 1 }, true);

    expect(closedFlags("foodbanklocation", 2)).toEqual([0]);
    expect(closedFlags("foodbankdonationpoint", 2)).toEqual([0]);
  });

  // A partial form (phone, email, ...) posts no is_closed, and must not touch
  // the children: a child closed by hand in the database stays closed.
  it("does not touch the children when the form carries no is_closed", async () => {
    db.prepare("UPDATE foodbanklocation SET is_closed = 1 WHERE id = 11").run();

    await updateFoodbankFields(session, 1, { phone_number: "01234 567890" }, true);

    expect(closedFlags("foodbanklocation", 1)).toEqual([1, 0]);
  });
});
