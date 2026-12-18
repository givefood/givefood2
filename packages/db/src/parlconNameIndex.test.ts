import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getAllConstituenciesOrderedByName } from "./constituencies";
import { getNeedItemCategoryCounts } from "./dashboards";
import type { Session } from "./types";

// December 2026, the follow-up to 0031: two reads that were doing more work
// than their answer needs.
//
//   * 0033_parlcon_name_index.sql: a covering index for the constituency
//     list, read in name order on every constituency page. It was a table
//     scan and a sort over rows carrying 28 MB of boundary GeoJSON.
//   * getNeedItemCategoryCounts names fcl_cat_need_idx with INDEXED BY,
//     because live D1 has no statistics and picked fcl_type_idx plus a row
//     lookup per line (648 ms against 205 ms).
//
// As in foodbankLookupIndexes.test.ts, each proves the plan changed AND that
// the rows did not.

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url).href);
const MIGRATION = "0033_parlcon_name_index.sql";
const files = readdirSync(MIGRATIONS_DIR)
  .filter((f) => f.endsWith(".sql"))
  .sort();
const read = (f: string) => readFileSync(join(MIGRATIONS_DIR, f), "utf8");
const SCHEMA_AFTER = files.map(read).join("\n");
const SCHEMA_BEFORE = files
  .filter((f) => f !== MIGRATION)
  .map(read)
  .join("\n");

type Bindable = null | number | bigint | string | Uint8Array;
interface Recorded {
  sql: string;
  params: Bindable[];
}

function d1Session(db: DatabaseSync, recorder: Recorded[] = []): Session {
  const statement = (sql: string, params: Bindable[]) => ({
    bind: (...next: unknown[]) => statement(sql, next as Bindable[]),
    all: async () => {
      recorder.push({ sql, params });
      return { results: db.prepare(sql).all(...params), success: true, meta: {} };
    },
  });
  return { prepare: (sql: string) => statement(sql, []), getBookmark: () => null } as unknown as Session;
}

const planOf = (db: DatabaseSync, { sql, params }: Recorded): string =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail).join(" | ");

// Inserted out of name order, with a NULL name (sorts first) and accented and
// mixed-case names (byte order, not linguistic), each with a boundary blob.
const CONSTITUENCIES: [id: number, name: string | null, slug: string, country: string | null][] = [
  [5, "Ynys Môn", "ynys-mon", "Wales"],
  [1, "Salisbury", "salisbury", "England"],
  [9, null, "unnamed", null],
  [3, "aberdeen North", "aberdeen-north", "Scotland"],
  [7, "Belfast East", "belfast-east", "Northern Ireland"],
  [2, "Andover", "andover", "England"],
];

function seed(schema: string): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const insert = db.prepare(
    `INSERT INTO parliamentaryconstituency (id, name, slug, country, mp_parl_id, centroid, boundary_geojson)
     VALUES (?, ?, ?, ?, 0, ?, ?)`,
  );
  for (const [id, name, slug, country] of CONSTITUENCIES) {
    insert.run(id, name, slug, country, `51.${id},-1.${id}`, JSON.stringify({ type: "Polygon", coordinates: [[[id, id]]] }));
  }
  return db;
}

describe("0033_parlcon_name_index: the migration itself", () => {
  it("only creates the one index", () => {
    const statements = read(MIGRATION)
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements).toEqual(["CREATE INDEX parlcon_name_idx ON parliamentaryconstituency(name, slug, country, centroid)"]);
  });
});

describe("0033: the constituency list in name order", () => {
  it("returns identical rows before and after", async () => {
    const before = await getAllConstituenciesOrderedByName(d1Session(seed(SCHEMA_BEFORE)));
    const after = await getAllConstituenciesOrderedByName(d1Session(seed(SCHEMA_AFTER)));
    expect(after).toEqual(before);
    expect(after.map((r) => r.slug)).toEqual(["unnamed", "andover", "belfast-east", "salisbury", "ynys-mon", "aberdeen-north"]);
  });

  it("walks the covering index, with no sort and no table rows", async () => {
    const db = seed(SCHEMA_AFTER);
    const recorded: Recorded[] = [];
    await getAllConstituenciesOrderedByName(d1Session(db, recorded));
    const plan = planOf(db, recorded[0]!);
    expect(plan).toBe("SCAN parliamentaryconstituency USING COVERING INDEX parlcon_name_idx");
  });

  it("scanned the table and sorted before", async () => {
    const db = seed(SCHEMA_BEFORE);
    const recorded: Recorded[] = [];
    await getAllConstituenciesOrderedByName(d1Session(db, recorded));
    expect(planOf(db, recorded[0]!)).toBe("SCAN parliamentaryconstituency | USE TEMP B-TREE FOR ORDER BY");
  });
});

describe("getNeedItemCategoryCounts: INDEXED BY fcl_cat_need_idx", () => {
  // [need_id, category, type], with tied counts (Pasta and Tea, 2 each), so a
  // plan that formed groups in another order would show up as a different
  // list, and excess lines that must not be counted.
  const LINES: [number, string, "need" | "excess"][] = [
    [1, "Tea", "need"],
    [1, "Pasta", "need"],
    [2, "Tea", "need"],
    [2, "Pasta", "need"],
    [2, "Beans", "need"],
    [3, "Beans", "need"],
    [3, "Beans", "need"],
    [3, "Rice", "need"],
    [1, "Beans", "excess"],
    [2, "Tea", "excess"],
  ];

  function seedLines(): DatabaseSync {
    const db = new DatabaseSync(":memory:");
    db.exec(SCHEMA_AFTER);
    const insert = db.prepare(
      "INSERT INTO foodbankchangeline (item, type, created, need_id, category, group_name) VALUES (?, ?, '2026-12-01 00:00:00.000000', ?, ?, '')",
    );
    LINES.forEach(([need, category, type], i) => insert.run(`item ${i}`, type, need, category));
    return db;
  }

  it("returns the counts the unhinted query returns, equal counts in category order", async () => {
    // The same counts; only the order among EQUAL counts can differ, and
    // there the hinted plan is the predictable one: groups come off the
    // index in category order and the sort keeps them so. The unhinted plan
    // put Tea before Pasta here. Production has no two categories with the
    // same count (50 categories, checked 18 Dec 2026, identical output).
    const db = seedLines();
    const hinted = await getNeedItemCategoryCounts(d1Session(db));
    const unhinted = db
      .prepare("SELECT category, COUNT(*) AS count FROM foodbankchangeline WHERE type = 'need' GROUP BY category ORDER BY count DESC")
      .all() as { category: string; count: number }[];
    const byCategory = (rows: { category: string; count: number }[]) => [...rows].sort((a, b) => a.category.localeCompare(b.category));
    expect(byCategory(hinted)).toEqual(byCategory(unhinted));
    expect(hinted).toEqual([
      { category: "Beans", count: 3 },
      { category: "Pasta", count: 2 },
      { category: "Tea", count: 2 },
      { category: "Rice", count: 1 },
    ]);
  });

  it("reads only the partial covering index", async () => {
    const db = seedLines();
    const recorded: Recorded[] = [];
    await getNeedItemCategoryCounts(d1Session(db, recorded));
    const plan = planOf(db, recorded[0]!);
    expect(plan).toContain("SCAN foodbankchangeline USING COVERING INDEX fcl_cat_need_idx");
    expect(plan).not.toContain("fcl_type_idx");
    expect(plan).not.toContain("USE TEMP B-TREE FOR GROUP BY");
  });
});
