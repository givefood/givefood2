import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { updateFoodbankFields } from "./foodbankAdmin";
import { MIGRATIONS_SQL } from "./schema.testkit";
import { insertFoodbank, sqliteD1 } from "./sqliteD1.testkit";
import type { Session } from "./types";

// plus_code_global is derived from lat_lng in the food bank's own write, like
// latitude/longitude, so a moved pin can't keep the old square's code. Against
// the real schema, so the statement runs as it would on D1.
let db: DatabaseSync;
let session: Session;

const codes = () =>
  db.prepare("SELECT plus_code_global, plus_code_compound FROM foodbank WHERE id = 1").get() as {
    plus_code_global: string | null;
    plus_code_compound: string | null;
  };

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATIONS_SQL);
  session = sqliteD1(db).binding.withSession() as unknown as Session;
  insertFoodbank(db, { id: 1, name: "Waterlooville", slug: "waterlooville" });
  db.prepare("UPDATE foodbank SET plus_code_global = '9C3XGVRC+MW', plus_code_compound = 'GVRC+MW London, UK' WHERE id = 1").run();
});

describe("updateFoodbankFields and the plus codes", () => {
  it("recomputes the global code when the form carries the map pin", async () => {
    await updateFoodbankFields(session, 1, { lat_lng: "50.908362,-1.003419", plus_code_compound: "WX5W+8J Waterlooville, UK" }, true);
    expect(codes()).toEqual({ plus_code_global: "9C2WWX5W+8J", plus_code_compound: "WX5W+8J Waterlooville, UK" });
  });

  it("leaves both alone on a partial form without the map pin", async () => {
    await updateFoodbankFields(session, 1, { phone_number: "02079462222" }, true);
    expect(codes()).toEqual({ plus_code_global: "9C3XGVRC+MW", plus_code_compound: "GVRC+MW London, UK" });
  });
});
