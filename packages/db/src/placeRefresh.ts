import type { Session } from "./types";
import type { PlaceOwnerTable } from "./placePhotos";

// The place refresh (workers/jobs/src/placeRefresh): a daily cron picks the
// rows whose Google place_id was asked about longest ago, and a queue
// consumer asks Google Places again for each one's photo, opening hours and
// business status. The placerefresh table (migration 0035) is the clock.

export interface PlaceRefreshTarget {
  table: PlaceOwnerTable;
  id: number;
}

// The `limit` rows due soonest across all three tables: never refreshed
// first (no placerefresh row, and SQLite sorts NULL first), then oldest.
// Food banks whose address is administrative are left out: every template
// hides their photo and they have no hours, so a call for them buys
// nothing anyone sees.
export async function getPlacesDueForRefresh(session: Session, limit: number): Promise<PlaceRefreshTarget[]> {
  const sql = `
    SELECT 'foodbank' AS tbl, f.id, r.refreshed FROM foodbank f
      LEFT JOIN placerefresh r ON r.owner_table = 'foodbank' AND r.owner_id = f.id
     WHERE f.place_id IS NOT NULL AND f.place_id <> '' AND f.address_is_administrative = 0
    UNION ALL
    SELECT 'foodbanklocation', l.id, r.refreshed FROM foodbanklocation l
      LEFT JOIN placerefresh r ON r.owner_table = 'foodbanklocation' AND r.owner_id = l.id
     WHERE l.place_id IS NOT NULL AND l.place_id <> ''
    UNION ALL
    SELECT 'foodbankdonationpoint', d.id, r.refreshed FROM foodbankdonationpoint d
      LEFT JOIN placerefresh r ON r.owner_table = 'foodbankdonationpoint' AND r.owner_id = d.id
     WHERE d.place_id IS NOT NULL AND d.place_id <> ''
    ORDER BY refreshed, tbl, id
    LIMIT ?1
  `;
  const { results } = await session.prepare(sql).bind(limit).all<{ tbl: PlaceOwnerTable; id: number }>();
  return results.map((r) => ({ table: r.tbl, id: r.id }));
}

export interface PlaceForRefresh {
  table: PlaceOwnerTable;
  id: number;
  name: string;
  placeId: string | null;
  hasPhoto: boolean | null;
  foodbankId: number;
  foodbankSlug: string;
  // The row's own slug for a location or donation point, null for a food bank.
  ownSlug: string | null;
  // Donation points only; null on the other two tables.
  openingHours: string | null;
  company: string | null;
  // A location's address can be null; the others' can't.
  address: string | null;
  postcode: string | null;
  latLng: string | null;
  // When the need shown on the food bank's page was made. Food banks only.
  latestNeedCreated: string | null;
}

interface PlaceRow {
  id: number;
  name: string;
  place_id: string | null;
  place_has_photo: number | null;
  foodbank_id: number;
  foodbank_slug: string;
  own_slug: string | null;
  opening_hours: string | null;
  company: string | null;
  address: string | null;
  postcode: string | null;
  lat_lng: string | null;
  latest_need_created: string | null;
}

const PLACE_SQL: Record<PlaceOwnerTable, string> = {
  foodbank: `
    SELECT id, name, place_id, place_has_photo, id AS foodbank_id, slug AS foodbank_slug,
           NULL AS own_slug, NULL AS opening_hours, NULL AS company, address, postcode, lat_lng,
           (SELECT c.created FROM foodbankchange c WHERE c.id = foodbank.latest_need_id AND c.published = 1) AS latest_need_created
      FROM foodbank WHERE id = ?1`,
  foodbanklocation: `
    SELECT l.id, l.name, l.place_id, l.place_has_photo, l.foodbank_id, f.slug AS foodbank_slug,
           l.slug AS own_slug, NULL AS opening_hours, NULL AS company, l.address, l.postcode, l.lat_lng,
           NULL AS latest_need_created
      FROM foodbanklocation l JOIN foodbank f ON f.id = l.foodbank_id WHERE l.id = ?1`,
  foodbankdonationpoint: `
    SELECT d.id, d.name, d.place_id, d.place_has_photo, d.foodbank_id, f.slug AS foodbank_slug,
           d.slug AS own_slug, d.opening_hours, d.company, d.address, d.postcode, d.lat_lng,
           NULL AS latest_need_created
      FROM foodbankdonationpoint d JOIN foodbank f ON f.id = d.foodbank_id WHERE d.id = ?1`,
};

export async function getPlaceForRefresh(session: Session, table: PlaceOwnerTable, id: number): Promise<PlaceForRefresh | null> {
  const sql = PLACE_SQL[table];
  if (!sql) return null;
  const row = await session.prepare(sql).bind(id).first<PlaceRow>();
  if (!row) return null;
  return {
    table,
    id: row.id,
    name: row.name,
    placeId: row.place_id || null,
    hasPhoto: row.place_has_photo === null ? null : row.place_has_photo === 1,
    foodbankId: row.foodbank_id,
    foodbankSlug: row.foodbank_slug,
    ownSlug: row.own_slug,
    openingHours: row.opening_hours,
    company: row.company,
    address: row.address,
    postcode: row.postcode,
    latLng: row.lat_lng,
    latestNeedCreated: row.latest_need_created,
  };
}

const TABLES: ReadonlySet<string> = new Set<PlaceOwnerTable>(["foodbank", "foodbanklocation", "foodbankdonationpoint"]);

export function isPlaceOwnerTable(value: unknown): value is PlaceOwnerTable {
  return typeof value === "string" && TABLES.has(value);
}

export async function markPlaceRefreshed(session: Session, table: PlaceOwnerTable, id: number, timestamp: string): Promise<void> {
  await session
    .prepare(
      `INSERT INTO placerefresh (owner_table, owner_id, refreshed) VALUES (?1, ?2, ?3)
       ON CONFLICT(owner_table, owner_id) DO UPDATE SET refreshed = excluded.refreshed`,
    )
    .bind(table, id, timestamp)
    .run();
}

// Only the hours and `modified`: nothing else on the row came from Google.
export async function setDonationPointOpeningHours(session: Session, id: number, openingHours: string, timestamp: string): Promise<void> {
  await session
    .prepare("UPDATE foodbankdonationpoint SET opening_hours = ?1, modified = ?2 WHERE id = ?3")
    .bind(openingHours, timestamp, id)
    .run();
}

// Only from the listing the caller looked at: an admin who changed place_id
// in the meantime has the last word. False means they did.
export async function replacePlaceId(session: Session, table: PlaceOwnerTable, id: number, from: string, to: string, timestamp: string): Promise<boolean> {
  if (!isPlaceOwnerTable(table)) throw new Error(`replacePlaceId: bad table ${table}`);
  const result = await session
    .prepare(`UPDATE ${table} SET place_id = ?1, modified = ?2 WHERE id = ?3 AND place_id = ?4`)
    .bind(to, timestamp, id, from)
    .run();
  return (result.meta.changes ?? 0) > 0;
}

// Has this place already been reported for this listing, whatever became of
// the report? Google goes on saying "closed" every time round, and an admin
// who marked the warning Invalid has answered it. The name is part of it
// because a food bank and its own location can share a listing.
// foodbankdiscrepancy has no index for this, so it scans; it runs only for a
// place about to be reported, a few times a day.
export async function hasPlaceDiscrepancy(session: Session, foodbankId: number, url: string, name: string): Promise<boolean> {
  const row = await session
    .prepare(
      `SELECT 1 AS found FROM foodbankdiscrepancy
        WHERE discrepancy_type = 'place' AND foodbank_id = ?1 AND url = ?2 AND instr(discrepancy_text, ?3) > 0
        LIMIT 1`,
    )
    .bind(foodbankId, url, name)
    .first();
  return row !== null;
}
