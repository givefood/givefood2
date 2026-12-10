// A D1 binding over node:sqlite, for tests that want real SQL behind the D1
// surface packages/db uses: withSession() -> prepare/bind/first/all/run/batch.
// Every statement runs for real, so NOT NULL, CHECK and unique constraints
// fire as they would on D1. `undefined` is refused, as D1 refuses it.
import type { DatabaseSync } from "node:sqlite";
import { withConstituency } from "./constituency.testkit";

type Bindable = null | number | bigint | string | Uint8Array;

export interface SqliteD1 {
  binding: D1Database;
  statements: string[];
}

export function sqliteD1(db: DatabaseSync): SqliteD1 {
  const statements: string[] = [];

  function check(params: unknown[]): Bindable[] {
    for (const p of params) if (p === undefined) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported");
    return params as Bindable[];
  }

  function statement(sql: string, params: Bindable[]) {
    const run = () => {
      statements.push(sql);
      const stmt = db.prepare(sql);
      if (/^\s*(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql)) {
        const rows = stmt.all(...params) as Record<string, unknown>[];
        return { results: rows, success: true, meta: { changes: /^\s*(SELECT|WITH)\b/i.test(sql) ? 0 : rows.length } };
      }
      const info = stmt.run(...params);
      return { results: [] as Record<string, unknown>[], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
    };
    return {
      bind: (...values: unknown[]) => statement(sql, check(values)),
      first: async <T>(column?: string) => {
        const row = run().results[0] ?? null;
        if (row && column) return (row as Record<string, unknown>)[column] as T;
        return row as T | null;
      },
      all: async <T>() => run() as unknown as D1Result<T>,
      run: async () => run(),
      raw: async () => run().results.map((r) => Object.values(r)),
      _run: run,
    };
  }

  const session = {
    prepare: (sql: string) => statement(sql, []),
    batch: async (stmts: Array<{ _run: () => unknown }>) => {
      db.exec("BEGIN");
      try {
        const out = stmts.map((s) => s._run());
        db.exec("COMMIT");
        return out;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
    getBookmark: () => null,
  };

  const binding = { ...session, withSession: () => session } as unknown as D1Database;
  return { binding, statements };
}

// The NOT NULL columns of `foodbank`, filled with plausible values, so a test
// can insert a food bank by naming only what it cares about.
export function insertFoodbank(db: DatabaseSync, fields: Record<string, string | number | null> & { id: number; name: string; slug: string }): void {
  const row: Record<string, string | number | null> = {
    uuid: `00000000-0000-0000-0000-${String(fields.id).padStart(12, "0")}`,
    address: "1 High Street\r\nTown",
    postcode: "AB1 2CD",
    country: "England",
    lat_lng: "51.5,-0.1",
    latitude: 51.5,
    longitude: -0.1,
    charity_just_foodbank: 0,
    contact_email: "hello@example.org",
    url: "https://example.org/",
    shopping_list_url: "https://example.org/give-help/donate-food/",
    address_is_administrative: 0,
    is_closed: 0,
    no_locations: 0,
    days_between_needs: 0,
    created: "2020-01-01 00:00:00.000000",
    modified: "2020-01-01 00:00:00.000000",
    edited: "2020-01-01 00:00:00.000000",
    ...fields,
  };
  const stored = withConstituency(db, "foodbank", row);
  const cols = Object.keys(stored);
  db.prepare(`INSERT INTO foodbank (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...(Object.values(stored) as Bindable[]));
}
