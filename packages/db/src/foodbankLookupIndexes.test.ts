import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getArticlesByFoodbankId } from "./homepage";
import { getArticlesForFoodbankTab } from "./foodbankTabs";
import { getArticlesForNeedEmail } from "./needAdminExtras";
import { getRecentPublishedNeedsForRss } from "./needs";
import { getLastPublishedNeed } from "./needcheck";
import { getCrawlSetForNeed, getPrevPublishedNeed, getTranslationCountForNeed, recomputeFoodbankNeedFields } from "./needAdmin";
import type { Session } from "./types";

// December 2026: the per-food-bank reads that were scanning. Live D1 query
// insights for the week to 16 Dec showed one food bank's RSS feed reading
// 34,616 rows a call (90 ms) and its article list 11,941, together about
// half of every row the database read that week. Two fixes, tested here:
//
//   * 0031_foodbank_lookup_indexes.sql: article_foodbank_published_idx, and
//     need_id indexes on crawlitem and foodbankchangetranslation.
//   * `+published = 1` in the four queries that read one food bank's
//     published needs newest first, so the planner uses
//     change_foodbank_created_idx rather than the partial
//     change_pub_created_idx (live D1 has no sqlite_stat1). See
//     PUBLISHED_FOR_ONE_FOODBANK in needs.ts.
//
// Each half proves the plan changed AND that the rows did not: an index or a
// rewritten predicate can change tie order silently, so the fixtures carry
// tied dates with scrambled ids.

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations/", import.meta.url).href);
const MIGRATION = "0031_foodbank_lookup_indexes.sql";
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
    first: async <T>() => {
      recorder.push({ sql, params });
      return (db.prepare(sql).get(...params) as T | undefined) ?? null;
    },
    all: async () => {
      recorder.push({ sql, params });
      return { results: db.prepare(sql).all(...params), success: true, meta: {} };
    },
    run: async () => {
      recorder.push({ sql, params });
      const r = db.prepare(sql).run(...params);
      return { success: true, meta: { changes: Number(r.changes) } };
    },
  });
  return { prepare: (sql: string) => statement(sql, []), getBookmark: () => null } as unknown as Session;
}

const planOf = (db: DatabaseSync, { sql, params }: Recorded): string =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail).join(" | ");

const A = 1;
const B = 2;
const D = (day: string) => `2026-12-${day} 10:00:00.000000`;

// Ids scrambled against dates, with ties on the 05th and 03rd, so a plan
// that broke ties differently shows up as a different answer.
const ARTICLES: [id: number, foodbankId: number, date: string][] = [
  [50, A, D("07")],
  [12, B, D("06")],
  [41, A, D("05")],
  [7, A, D("05")],
  [33, B, D("05")],
  [25, A, D("04")],
  [60, A, D("03")],
  [3, A, D("03")],
  [18, B, D("03")],
  [9, A, D("01")],
];

// [id, foodbank, created, published, change_text]
const NEEDS: [number, number, string, 0 | 1, string][] = [
  [40, A, D("09"), 0, "Rice"],
  [11, B, D("08"), 1, "Tea"],
  [31, A, D("07"), 1, "Pasta"],
  [6, A, D("07"), 1, "Beans"],
  [22, A, D("06"), 1, "Nothing"],
  [27, B, D("05"), 1, "Coffee"],
  [2, A, D("04"), 1, "Soup"],
  [45, A, D("02"), 0, "Jam"],
  [15, A, D("01"), 1, "Milk"],
];

function seed(schema: string): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  for (const [id, name] of [
    [A, "Alpha"],
    [B, "Beta"],
  ] as const) {
    db.prepare(
      `INSERT INTO foodbank (id, uuid, name, slug, address, postcode, country, lat_lng,
         charity_just_foodbank, contact_email, url, shopping_list_url,
         address_is_administrative, days_between_needs, created, modified)
       VALUES (?, ?, ?, ?, 'Address', 'SP2 9DY', 'England', '51.06,-1.79', 0, 'info@example.org',
         'https://example.org/', 'https://example.org/list/', 0, 7, '2020-01-01 00:00:00.000000', '2020-01-01 00:00:00.000000')`,
    ).run(id, `uuid-${id}`, name, name.toLowerCase());
  }
  const article = db.prepare("INSERT INTO foodbankarticle (id, foodbank_id, published_date, title, url, featured) VALUES (?, ?, ?, ?, ?, 0)");
  for (const [id, fb, date] of ARTICLES) article.run(id, fb, date, `Article ${id}`, `https://example.org/news/${id}/`);
  const need = db.prepare(
    "INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, created, modified, published) VALUES (?, ?, ?, ?, 'typed', ?, ?, ?)",
  );
  for (const [id, fb, created, published, text] of NEEDS) need.run(id, `need-${id}`, fb, text, created, created, published);
  db.prepare("INSERT INTO crawlset (id, crawl_type, start) VALUES (1, 'need', ?)").run(D("02"));
  db.prepare("INSERT INTO crawlitem (id, crawl_set_id, crawl_type, start, foodbank_id, need_id) VALUES (1, 1, 'need', ?, ?, 31)").run(D("02"), A);
  const translation = db.prepare("INSERT INTO foodbankchangetranslation (need_id, language, change_text) VALUES (?, ?, ?)");
  for (const language of ["cy", "ga", "gd"]) translation.run(31, language, "x");
  return db;
}

async function recordOne(db: DatabaseSync, run: (s: Session) => Promise<unknown>): Promise<{ rows: unknown; recorded: Recorded[] }> {
  const recorded: Recorded[] = [];
  const rows = await run(d1Session(db, recorded));
  return { rows, recorded };
}

describe("0031_foodbank_lookup_indexes: the migration itself", () => {
  it("only creates indexes", () => {
    const statements = read(MIGRATION)
      .split("\n")
      .filter((line) => !line.trimStart().startsWith("--"))
      .join("\n")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements).toEqual([
      "CREATE INDEX article_foodbank_published_idx ON foodbankarticle(foodbank_id, published_date DESC)",
      "CREATE INDEX crawlitem_need_idx ON crawlitem(need_id)",
      "CREATE INDEX fct_need_idx ON foodbankchangetranslation(need_id)",
    ]);
  });
});

describe("0031: one food bank's articles", () => {
  const readers = [
    { label: "getArticlesByFoodbankId", run: (s: Session) => getArticlesByFoodbankId(s, A, 100) },
    { label: "getArticlesByFoodbankId, LIMIT through a tie", run: (s: Session) => getArticlesByFoodbankId(s, A, 3) },
    { label: "getArticlesForFoodbankTab", run: (s: Session) => getArticlesForFoodbankTab(s, A, 100) },
    { label: "getArticlesForNeedEmail", run: (s: Session) => getArticlesForNeedEmail(s, A, "2026-12-02") },
  ];

  it.each(readers)("returns identical rows before and after: $label", async ({ run }) => {
    const before = await recordOne(seed(SCHEMA_BEFORE), run);
    const after = await recordOne(seed(SCHEMA_AFTER), run);
    expect(after.rows).toEqual(before.rows);
    expect((before.rows as unknown[]).length).toBeGreaterThan(0);
  });

  it.each(readers)("looks the food bank up in the new index, with no sort: $label", async ({ run }) => {
    const db = seed(SCHEMA_AFTER);
    const { recorded } = await recordOne(db, run);
    expect(recorded).toHaveLength(1);
    const plan = planOf(db, recorded[0]!);
    expect(plan).toContain("article_foodbank_published_idx (foodbank_id=?)");
    expect(plan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
  });

  it("pins the order: date DESC, ties by id", async () => {
    const rows = (await getArticlesByFoodbankId(d1Session(seed(SCHEMA_AFTER)), A, 100)) as { id: number }[];
    expect(rows.map((r) => r.id)).toEqual([50, 7, 41, 25, 3, 60, 9]);
  });
});

describe("0031: need_id lookups", () => {
  it("finds a need's crawl set through crawlitem_need_idx", async () => {
    const db = seed(SCHEMA_AFTER);
    const { rows, recorded } = await recordOne(db, (s) => getCrawlSetForNeed(s, 31));
    expect(rows).toMatchObject({ crawl_set_id: 1 });
    expect(planOf(db, recorded[0]!)).toContain("crawlitem_need_idx (need_id=?)");
  });

  it("counts a need's translations through fct_need_idx", async () => {
    const db = seed(SCHEMA_AFTER);
    const { rows, recorded } = await recordOne(db, (s) => getTranslationCountForNeed(s, 31));
    expect(rows).toBe(3);
    expect(planOf(db, recorded[0]!)).toContain("fct_need_idx (need_id=?)");
  });
});

describe("+published: one food bank's published needs", () => {
  // The same statement with the unary + taken out is what ran before.
  const withoutPlus = (sql: string) => sql.replace(/\+(fc\.)?published = 1/, "$1published = 1");

  const readers = [
    { label: "getRecentPublishedNeedsForRss(one food bank)", run: (s: Session) => getRecentPublishedNeedsForRss(s, 100, A) },
    { label: "getRecentPublishedNeedsForRss, LIMIT through a tie", run: (s: Session) => getRecentPublishedNeedsForRss(s, 2, A) },
    { label: "getLastPublishedNeed", run: (s: Session) => getLastPublishedNeed(s, A) },
    { label: "getPrevPublishedNeed", run: (s: Session) => getPrevPublishedNeed(s, A, D("07")) },
  ];

  it.each(readers)("uses change_foodbank_created_idx and returns what the old spelling did: $label", async ({ run }) => {
    const db = seed(SCHEMA_AFTER);
    const { recorded } = await recordOne(db, run);
    expect(recorded).toHaveLength(1);
    const { sql, params } = recorded[0]!;
    expect(sql).toContain("+");
    expect(planOf(db, recorded[0]!)).toContain("change_foodbank_created_idx (foodbank_id=?");
    expect(planOf(db, { sql: withoutPlus(sql), params })).toContain("change_pub_created_idx");
    const now = db.prepare(sql).all(...params);
    expect(now.length).toBeGreaterThan(0);
    expect(now).toEqual(db.prepare(withoutPlus(sql)).all(...params));
  });

  it("pins the RSS order: created DESC, ties by id, unpublished and 'Nothing' left out", async () => {
    const rows = await getRecentPublishedNeedsForRss(d1Session(seed(SCHEMA_AFTER)), 100, A);
    expect(rows.map((r) => r.id)).toEqual([6, 31, 2, 15]);
  });

  it("leaves the all-food-banks feed on the partial index", async () => {
    const db = seed(SCHEMA_AFTER);
    const { recorded } = await recordOne(db, (s) => getRecentPublishedNeedsForRss(s, 10));
    expect(recorded[0]!.sql).not.toContain("+");
    expect(planOf(db, recorded[0]!)).toContain("change_pub_created_idx");
  });

  it("recomputeFoodbankNeedFields finds the latest published need by the food bank's index", async () => {
    const db = seed(SCHEMA_AFTER);
    const { recorded } = await recordOne(db, (s) => recomputeFoodbankNeedFields(s, A));
    const published = recorded.find((r) => r.sql.includes("+published = 1"));
    expect(published).toBeDefined();
    expect(planOf(db, published!)).toContain("change_foodbank_created_idx (foodbank_id=?)");
    expect(db.prepare("SELECT latest_need_id FROM foodbank WHERE id = ?").get(A)).toEqual({ latest_need_id: 6 });
  });
});
