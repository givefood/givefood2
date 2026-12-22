import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS_SQL } from "@givefood/db/src/schema.testkit";
import type { Env } from "../../worker-configuration";
import { handleCategoriseNeed } from "./categoriseNeed";
import { handleJobsQueue } from "./jobs";
// @ts-ignore -- node:sqlite has no declarations under this tsconfig; see translateNeed.test.ts.
import { DatabaseSync } from "node:sqlite";

// The real migrations and the real @givefood/db queries on node:sqlite. Only
// OpenRouter (fetch) and the queue's MessageBatch are stood in for.

type Bindable = null | number | string;
type Row = Record<string, unknown>;
interface Db {
  exec(sql: string): void;
  prepare(sql: string): { all(...p: Bindable[]): Row[]; get(...p: Bindable[]): Row | undefined; run(...p: Bindable[]): unknown };
  close(): void;
}

let db: Db;
let env: Env;
let asked: string[];
/** What the model answers for an item. A number is an HTTP error status. */
let model: (item: string) => string | number;

function session(): unknown {
  const statement = (sql: string, params: Bindable[]): unknown => ({
    bind: (...values: Bindable[]) => statement(sql, values),
    first: async () => db.prepare(sql).get(...params) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    run: async () => db.prepare(sql).run(...params),
  });
  return {
    prepare: (sql: string) => statement(sql, []),
    batch: async (statements: { all: () => Promise<unknown> }[]) => {
      const out: unknown[] = [];
      for (const each of statements) out.push(await each.all());
      return out;
    },
  };
}

const NEED = 501;
const CREATED = "2026-12-20 15:03:42.711000";

function seedNeed(id: number, changeText: string, excess: string | null = null, categorised = 0): void {
  db.prepare(
    `INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, excess_change_text, published, nonpertinent, is_categorised, input_method, created, modified)
     VALUES (?, ?, NULL, ?, ?, 1, 0, ?, 'scrape', ?, ?)`,
  ).run(id, `need${String(id).padStart(28, "0")}`, changeText, excess, categorised, CREATED, CREATED);
}

function seedLine(needId: number, item: string, category: string): void {
  db.prepare("INSERT INTO foodbankchangeline (need_id, item, type, category, group_name, created) VALUES (?, ?, 'need', ?, 'x', '2026-01-01 00:00:00.000000')").run(needId, item, category);
}

const linesOf = (needId = NEED) =>
  db.prepare("SELECT item, type, category, group_name, created FROM foodbankchangeline WHERE need_id = ? ORDER BY id").all(needId).map((row) => ({ ...row }));
const categoriesOf = (needId = NEED) => Object.fromEntries(linesOf(needId).map((l) => [(l as Row).item, (l as Row).category]));
const flagOf = (needId = NEED) => db.prepare("SELECT is_categorised FROM foodbankchange WHERE id = ?").get(needId)!.is_categorised;
const run = () => handleCategoriseNeed({ type: "categorise-need", needId: NEED }, env);

beforeEach(() => {
  db = new DatabaseSync(":memory:") as Db;
  db.exec(MIGRATIONS_SQL);
  asked = [];
  model = () => "Other";
  env = { DB: { withSession: () => session() }, OPENROUTER_KEY: "key" } as unknown as Env;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const item = (JSON.parse(String(init.body)) as { messages: { content: string }[] }).messages[1]!.content.slice(7, -1);
    asked.push(item);
    const answer = model(item);
    if (typeof answer === "number") return new Response("refused", { status: answer });
    return Response.json({ choices: [{ message: { content: JSON.stringify({ category: answer }) } }] });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.close();
});

describe("handleCategoriseNeed", () => {
  it("uses the last category an item was given, and asks the model only about new ones", async () => {
    seedNeed(1, "old", null, 1);
    seedLine(1, "Lentils", "Other");
    seedLine(1, "Lentils", "Tinned Vegetarian");
    seedLine(1, "UHT Milk", "Milk");
    seedNeed(NEED, "UHT Milk\nPot Rice\nLentils", "Baked Beans With Sausage");
    model = (item) => (item === "Pot Rice" ? "Rice" : "Baked Beans");

    await run();

    expect(asked).toEqual(["Pot Rice", "Baked Beans With Sausage"]);
    expect(linesOf()).toEqual([
      { item: "UHT Milk", type: "need", category: "Milk", group_name: "Drink", created: CREATED },
      { item: "Pot Rice", type: "need", category: "Rice", group_name: "Meal Food", created: CREATED },
      { item: "Lentils", type: "need", category: "Tinned Vegetarian", group_name: "Meal Food", created: CREATED },
      { item: "Baked Beans With Sausage", type: "excess", category: "Baked Beans", group_name: "Meal Food", created: CREATED },
    ]);
    expect(flagOf()).toBe(1);
  });

  it("leaves a need that is already categorised alone", async () => {
    seedNeed(NEED, "Tinned Tomatos", null, 1);
    seedLine(NEED, "Tinned Tomatoes", "Tinned Tomatoes"); // the reviewer fixed the spelling
    await run();
    expect(categoriesOf()).toEqual({ "Tinned Tomatoes": "Tinned Tomatoes" });
    expect(asked).toEqual([]);
  });

  it("after an edit, keeps this need's own choices, adds what is new and drops what is gone", async () => {
    seedNeed(NEED, "Chutney\nWalnuts");
    seedLine(NEED, "Chutney", "Sauce");
    seedLine(NEED, "Tea", "Tea");
    seedNeed(2, "later", null, 1);
    seedLine(2, "Chutney", "Other");
    await run();
    expect(categoriesOf()).toEqual({ Chutney: "Sauce", Walnuts: "Other" });
  });

  it.each(["Nothing", "Unknown", "Facebook"])("writes no lines for %s, which is not a shopping list", async (text) => {
    seedNeed(NEED, text);
    await run();
    expect(linesOf()).toEqual([]);
    expect(flagOf()).toBe(0);
    expect(asked).toEqual([]);
  });

  it("still categorises the excess list of a need that asks for nothing", async () => {
    seedNeed(NEED, "Nothing", "Pasta Shapes");
    model = () => "Pasta";
    await run();
    expect(linesOf()).toMatchObject([{ item: "Pasta Shapes", type: "excess", category: "Pasta" }]);
  });

  it("ignores an old category that is no longer on the list", async () => {
    seedNeed(1, "old", null, 1);
    seedLine(1, "Candles", "Retired Category");
    seedNeed(NEED, "Candles");
    await run();
    expect(asked).toEqual(["Candles"]);
    expect(categoriesOf()).toEqual({ Candles: "Other" });
  });

  it("lets a person win who categorised the need while the model was thinking", async () => {
    seedNeed(NEED, "Walnuts");
    model = () => {
      seedLine(NEED, "Walnuts", "Confectionery");
      db.prepare("UPDATE foodbankchange SET is_categorised = 1 WHERE id = ?").run(NEED);
      return "Other";
    };
    await run();
    expect(categoriesOf()).toEqual({ Walnuts: "Confectionery" });
  });

  it("writes nothing for a list edited while the model was thinking", async () => {
    seedNeed(NEED, "Walnuts");
    model = () => {
      db.prepare("UPDATE foodbankchange SET change_text = 'Rice' WHERE id = ?").run(NEED);
      return "Other";
    };
    await run();
    expect(linesOf()).toEqual([]);
    expect(flagOf()).toBe(0);
  });

  it("does nothing for a need deleted since", async () => {
    await expect(run()).resolves.toBeUndefined();
  });

  it("writes nothing and retries the message when the model fails", async () => {
    vi.useFakeTimers();
    seedNeed(1, "old", null, 1);
    seedLine(1, "UHT Milk", "Milk");
    seedNeed(NEED, "UHT Milk\nWalnuts");
    model = () => 402;
    const message = { body: { type: "categorise-need", needId: NEED }, ack: vi.fn(), retry: vi.fn() };

    const done = handleJobsQueue({ queue: "jobs", messages: [message] } as never, env);
    await vi.runAllTimersAsync();
    await done;

    expect(message.retry).toHaveBeenCalledTimes(1);
    expect(message.ack).not.toHaveBeenCalled();
    expect(linesOf()).toEqual([]);
    expect(flagOf()).toBe(0);
  });
});
