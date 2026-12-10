// Test fixtures for food banks, locations and donation points that sit in a
// parliamentary constituency.
//
// NOT a test file and not shipped, like schema.testkit.ts beside it.
//
// WHY THIS EXISTS. Until migration 0027 those three tables carried their own
// copy of the constituency's name and slug and its MP's name, party and
// member id, and the fixtures set them on the row. They now live only on
// parliamentaryconstituency, and the rows hold just
// `parliamentary_constituency_id`. A fixture that still wants "a food bank in
// Salisbury, whose MP is John Glen" therefore needs the constituency row to
// exist and the food bank to point at it. `withConstituency` does exactly
// that, so a seed can keep describing the place the way it reads naturally
// while the database gets the normalised shape.
//
// The same constituency named twice (two food banks in one seat) is one row,
// found by id, then slug, then name. Values given later fill in or replace
// the earlier ones, so two fixtures that disagree about the MP of one seat
// end with the second one's: that disagreement is exactly what the copies
// used to allow and the join no longer can.

export const CONSTITUENCY_COPY_COLUMNS = [
  "parliamentary_constituency_name",
  "parliamentary_constituency_slug",
  "mp",
  "mp_party",
  "mp_parl_id",
] as const;

const TABLES_WITH_CONSTITUENCY = new Set(["foodbank", "foodbanklocation", "foodbankdonationpoint"]);

interface SqliteLike {
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): unknown;
  };
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/[-\s]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
}

function given(value: unknown): boolean {
  return value !== undefined && value !== null;
}

// Strips the old copy columns from a fixture row for `table`, makes sure the
// constituency they describe exists, and points the row at it. Rows for any
// other table, and rows with none of those columns, come back unchanged.
export type WithConstituency<T> = T & { parliamentary_constituency_id?: number | null };

export function withConstituency<T extends Record<string, unknown>>(
  db: SqliteLike,
  table: string,
  row: T,
): WithConstituency<T> {
  if (!TABLES_WITH_CONSTITUENCY.has(table)) return row;
  if (!CONSTITUENCY_COPY_COLUMNS.some((column) => column in row)) return row;

  const out: Record<string, unknown> = { ...row };
  const name = out.parliamentary_constituency_name;
  const slug = out.parliamentary_constituency_slug;
  const mp = out.mp;
  const mpParty = out.mp_party;
  const mpParlId = out.mp_parl_id;
  for (const column of CONSTITUENCY_COPY_COLUMNS) delete out[column];

  if (![name, slug, mp, mpParty, mpParlId].some(given)) return out as WithConstituency<T>;

  let id = out.parliamentary_constituency_id as number | null | undefined;
  if (!given(id) && given(slug)) {
    id = (db.prepare("SELECT id FROM parliamentaryconstituency WHERE slug = ?").get(slug) as { id: number } | undefined)?.id;
  }
  if (!given(id) && given(name)) {
    id = (db.prepare("SELECT id FROM parliamentaryconstituency WHERE name = ?").get(name) as { id: number } | undefined)?.id;
  }
  if (!given(id)) {
    const max = db.prepare("SELECT MAX(id) AS id FROM parliamentaryconstituency").get() as { id: number | null } | undefined;
    id = Math.max(9000, (max?.id ?? 0) + 1);
  }

  const existing = db.prepare("SELECT id FROM parliamentaryconstituency WHERE id = ?").get(id);
  if (existing) {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [column, value] of [["name", name], ["slug", slug], ["mp", mp], ["mp_party", mpParty], ["mp_parl_id", mpParlId]] as const) {
      if (given(value)) {
        sets.push(`${column} = ?`);
        params.push(value);
      }
    }
    if (sets.length > 0) db.prepare(`UPDATE parliamentaryconstituency SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
  } else {
    db.prepare(
      "INSERT INTO parliamentaryconstituency (id, name, slug, mp, mp_party, mp_parl_id, centroid) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      given(name) ? name : null,
      given(slug) ? slug : given(name) ? slugify(String(name)) : `constituency-${id}`,
      given(mp) ? mp : null,
      given(mpParty) ? mpParty : null,
      given(mpParlId) ? mpParlId : 0,
      "0,0",
    );
  }

  out.parliamentary_constituency_id = id;
  return out as WithConstituency<T>;
}
