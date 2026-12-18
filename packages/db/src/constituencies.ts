import { coerceBooleans, type Session } from "./types";
import { attachNeeds, mapFoodbankRow, type FoodbankRow, type FoodbankWithLatestNeed } from "./foodbank";
import { mapNeedRowsById } from "./needs";
import type { NeedTranslationRow } from "./needTranslations";
import { LOCATION_BOOLEAN_COLUMNS, type FoodbankLocationRowNarrow } from "./locations";

export interface ConstituencyRow {
  id: number;
  name: string | null;
  slug: string;
  country: string | null;
  mp: string | null;
  mp_party: string | null;
  mp_parl_id: number;
  mp_display_name: string | null;
  email: string | null;
  centroid: string; // "lat,lng" -- the ACTUAL source of latt()/long(), not the latitude/longitude columns below
  latitude: number | null; // vestigial, 646/650 NULL in production -- do not use for anything read-time
  longitude: number | null; // same
  boundary_geojson: string | null;
}

function mapConstituencyRow(raw: Record<string, unknown>): ConstituencyRow {
  return raw as unknown as ConstituencyRow;
}

// gfapi2 `constituencies` -- deliberately unfiltered and unordered, matching
// `ParliamentaryConstituency.objects.all()` with no `.order_by()` (this view
// bypasses the cached `get_all_constituencies()` helper other call sites
// use; see PLAN.md §7.2). Row order is whatever D1 returns, not guaranteed.
export async function getAllConstituencies(session: Session): Promise<ConstituencyRow[]> {
  const result = await session.prepare("SELECT * FROM parliamentaryconstituency").all();
  return result.results.map((r) => mapConstituencyRow(r as Record<string, unknown>));
}

// sitemap.xml only ever needs the slug -- PLAN.md's hard rule ("nothing in
// the codebase issues SELECT * on parliamentaryconstituency or
// foodbanklocation") exists specifically because boundary_geojson can run
// to ~1.6 MB for the largest constituencies; getAllConstituencies() above
// would pull all 650 of those blobs just to read .slug off each row.
export async function getAllConstituencySlugs(session: Session): Promise<string[]> {
  const result = await session.prepare("SELECT slug FROM parliamentaryconstituency").all();
  return result.results.map((r) => (r as { slug: string }).slug);
}

// sitemap.md's variant of the above -- same narrow-column reasoning, plus
// `name` for the link text (the XML sitemap has no link text, only <loc>).
//
// `ORDER BY id` spells out the table order this has always returned. Without
// it, 0033's parlcon_name_idx (name, slug, country, centroid) covers this
// SELECT and is smaller than the table, so the planner walks it instead and
// the sitemap quietly comes out in name order.
export async function getAllConstituencySlugsWithNames(session: Session): Promise<Array<{ slug: string; name: string }>> {
  const result = await session.prepare("SELECT slug, name FROM parliamentaryconstituency ORDER BY id").all();
  return result.results as unknown as Array<{ slug: string; name: string }>;
}

// `get_all_constituencies()` (givefood/utils/cache.py:138-146) --
// `.defer("boundary_geojson").order_by("name")`. Narrow (see the hard-rule
// comment on getAllConstituencySlugs above): the index page's country
// grouping and the nearby-constituency haversine search (constituency.ts)
// both need every row's name/slug/country/centroid, never boundary_geojson.
export interface ConstituencyListRow {
  name: string | null;
  slug: string;
  country: string | null;
  centroid: string;
}
const ALL_CONSTITUENCIES_BY_NAME_SQL = "SELECT name, slug, country, centroid FROM parliamentaryconstituency ORDER BY name";
export async function getAllConstituenciesOrderedByName(session: Session): Promise<ConstituencyListRow[]> {
  const result = await session.prepare(ALL_CONSTITUENCIES_BY_NAME_SQL).all();
  return result.results as unknown as ConstituencyListRow[];
}

// PLAN.md §6.9 R7: "Do not reimplement slugify." wfbn.js's map ported
// Django's derive-a-slug-from-the-clicked-name-then-redirect pattern
// client-side, which is exactly the risk R7 warns about -- a JS slugify
// with different Unicode handling silently 404s a constituency with
// accents (confirmed concretely for "Montgomeryshire and Glyndŵr": the
// map's own hardcoded transliteration table has no ŵ entry). Looking up
// by the ONS PCON24CD code instead (0011_constituency_pcon24cd.sql)
// removes the class of bug entirely rather than porting a second,
// independent Unicode-normalising slugify implementation into the browser.
export async function getConstituencySlugByPcon24cd(session: Session, pcon24cd: string): Promise<string | null> {
  const row = await session.prepare("SELECT slug FROM parliamentaryconstituency WHERE pcon24cd = ?").bind(pcon24cd).first<{ slug: string }>();
  return row?.slug ?? null;
}

// The row id for an ONS PCON24CD code, for writing parliamentary_constituency_id
// on a food bank, location or donation point when it is saved.
export async function getConstituencyIdByCode(session: Session, pcon24cd: string): Promise<number | null> {
  const row = await session.prepare("SELECT id FROM parliamentaryconstituency WHERE pcon24cd = ?").bind(pcon24cd).first<{ id: number }>();
  return row?.id ?? null;
}

export async function getConstituencyBySlug(session: Session, slug: string): Promise<ConstituencyRow | null> {
  const row = await session.prepare("SELECT * FROM parliamentaryconstituency WHERE slug = ?").bind(slug).first();
  return row ? mapConstituencyRow(row as Record<string, unknown>) : null;
}

// The constituency detail page and the MP-photo redirect (wfbn/constituencies.ts)
// use everything on ConstituencyRow EXCEPT boundary_geojson (that page's own
// geojson feed is served by a separate route) -- PLAN.md's hard rule again,
// same reasoning as getAllConstituencySlugs above. Narrower than
// getConstituencyBySlug, which stays as-is for the one caller that
// genuinely needs the blob (the geojson feed).
export type ConstituencyRowNarrow = Omit<ConstituencyRow, "boundary_geojson">;
const CONSTITUENCY_COLUMNS_NARROW = "id, name, slug, country, mp, mp_party, mp_parl_id, mp_display_name, email, centroid, latitude, longitude";
export async function getConstituencyBySlugNarrow(session: Session, slug: string): Promise<ConstituencyRowNarrow | null> {
  const row = await session
    .prepare(`SELECT ${CONSTITUENCY_COLUMNS_NARROW} FROM parliamentaryconstituency WHERE slug = ?`)
    .bind(slug)
    .first();
  return row ? (row as unknown as ConstituencyRowNarrow) : null;
}

// `foodbanklocation` columns except boundary_geojson (PLAN.md's hard rule:
// "nothing in the codebase issues SELECT * on parliamentaryconstituency or
// foodbanklocation", same reasoning as ConstituencyRowNarrow above --
// boundary_geojson can run to ~1.6 MB/row). Neither of getFoodbanksForConstituency's
// two callers (wfbnConstituency's schema.org output, writeEmail's food-bank
// name list) ever reads it.
//
// FoodbankLocationRowNarrow itself now lives in locations.ts, beside the row
// it narrows, because foodbankDetail.ts describes the same shape (github #49).
// This second copy of the COLUMN LIST stays here, guarded by its own drift
// test below -- see locations.ts's note on why it is not imported from there.
const LOCATION_COLUMNS_NARROW =
  "id, uuid, foodbank_id, foodbank_name, foodbank_slug, foodbank_network, foodbank_phone_number, foodbank_email, " +
  "name, slug, address, postcode, country, lat_lng, latitude, longitude, place_id, plus_code_compound, plus_code_global, " +
  "place_has_photo, county, district, ward, lsoa, msoa, parliamentary_constituency_id, parliamentary_constituency_name, " +
  "parliamentary_constituency_slug, mp, mp_party, mp_parl_id, is_donation_point, is_mobile, phone_number, " +
  "email, url, modified, edited";

// `ParliamentaryConstituency.foodbanks()` -- concatenates the food-bank
// list and the location list, in that order, with neither sub-list sorted.
// This is deliberate (frozen bug B3, PLAN.md §7.3): a location entry's
// `slug` gets used to build a `/api/2/foodbank/<slug>/` URL by the handler
// layer without checking it's actually a food bank slug, which 404s. This
// function only returns the two raw lists; reproducing B3 is the caller's
// job, done by not validating which list an entry came from.
//
// The two SELECTs are independent (different tables, same constituencyId),
// so session.batch() sends them in one D1 round trip instead of two
// sequential ones -- same pattern, and the same measured-slowdown
// rationale, as foodbankDetail.ts's getLocationsDonationPointsAndNearbyFoodbanks.
export async function getFoodbanksForConstituency(
  session: Session,
  constituencyId: number,
): Promise<{ foodbanks: FoodbankRow[]; locations: FoodbankLocationRowNarrow[] }> {
  const results = await session.batch([
    session.prepare("SELECT * FROM foodbank_full WHERE parliamentary_constituency_id = ?").bind(constituencyId),
    session
      .prepare(`SELECT ${LOCATION_COLUMNS_NARROW} FROM foodbanklocation_full WHERE parliamentary_constituency_id = ?`)
      .bind(constituencyId),
  ]);
  // batch() always returns one result per input statement, in the same
  // order -- exactly 2 here, so these indexes are never actually out of
  // range despite noUncheckedIndexedAccess flagging them as possibly so.
  const foodbanksResult = results[0]!;
  const locationsResult = results[1]!;
  return {
    foodbanks: foodbanksResult.results.map((r) => mapFoodbankRow(r as Record<string, unknown>)),
    locations: locationsResult.results.map((r) => coerceBooleans<FoodbankLocationRowNarrow>(r as Record<string, unknown>, LOCATION_BOOLEAN_COLUMNS)),
  };
}

// Everything the constituency page (wfbn/constituencies.ts wfbnConstituency)
// reads, keyed on the SLUG, in ONE session.batch() -- one D1 round trip.
//
// December 2026. The page used to wait on D1 three times in a row (four in
// Welsh, Irish and Gaelic): the constituency and the full list; then its
// food banks and locations, which needed the constituency's id; then every
// one of those food banks AND every location's parent, with their latest
// needs, which needed the ids from the step before; then the needs'
// translations. Each of those is a round trip, and round trips, not query
// work, are what an uncached page spends its time on. Every step's input is
// a function of the slug, so each one is written as a subquery on it and
// they all go out together.
//
// The statements are the page's old ones with the dependent ids replaced
// by subqueries, so the rows are the same rows:
//   * the food banks and locations keep their old WHERE and their old,
//     deliberately unsorted order (frozen bug B3);
//   * `withNeeds` is getFoodbanksByIds over the same id set -- the
//     constituency's food banks UNION the locations' parents, which can sit
//     in other constituencies -- with their latest needs attached the same
//     way (attachNeeds). It is keyed by id by the caller, never read in
//     order, so it is returned in whatever order D1 gives;
//   * the translations are getNeedTranslationsByIds for those food banks'
//     latest needs, sent only when `language` is not English, as before.
// An unknown slug makes every subquery NULL, so every list comes back empty
// and `constituency` null; the caller 404s on that, as it did.
const CONSTITUENCY_ID_BY_SLUG = "(SELECT id FROM parliamentaryconstituency WHERE slug = ?1)";
const PAGE_FOODBANK_IDS =
  `SELECT id FROM foodbank WHERE parliamentary_constituency_id = ${CONSTITUENCY_ID_BY_SLUG} ` +
  `UNION SELECT foodbank_id FROM foodbanklocation WHERE parliamentary_constituency_id = ${CONSTITUENCY_ID_BY_SLUG}`;

export interface ConstituencyPageRows {
  constituency: ConstituencyRowNarrow | null;
  allConstituencies: ConstituencyListRow[];
  foodbanks: FoodbankRow[];
  locations: FoodbankLocationRowNarrow[];
  withNeeds: FoodbankWithLatestNeed[];
  translations: Map<number, NeedTranslationRow> | null;
}

export async function getConstituencyPageRows(
  session: Session,
  slug: string,
  language: "en" | "cy" | "ga" | "gd",
): Promise<ConstituencyPageRows> {
  const statements = [
    session.prepare(`SELECT ${CONSTITUENCY_COLUMNS_NARROW} FROM parliamentaryconstituency WHERE slug = ?`).bind(slug),
    session.prepare(ALL_CONSTITUENCIES_BY_NAME_SQL),
    session.prepare(`SELECT * FROM foodbank_full WHERE parliamentary_constituency_id = ${CONSTITUENCY_ID_BY_SLUG}`).bind(slug),
    session
      .prepare(`SELECT ${LOCATION_COLUMNS_NARROW} FROM foodbanklocation_full WHERE parliamentary_constituency_id = ${CONSTITUENCY_ID_BY_SLUG}`)
      .bind(slug),
    session.prepare(`SELECT * FROM foodbank_full WHERE id IN (${PAGE_FOODBANK_IDS})`).bind(slug),
    session
      .prepare(`SELECT * FROM foodbankchange_full WHERE id IN (SELECT latest_need_id FROM foodbank WHERE id IN (${PAGE_FOODBANK_IDS}))`)
      .bind(slug),
  ];
  if (language !== "en") {
    statements.push(
      session
        .prepare(
          "SELECT need_id, change_text, excess_change_text FROM foodbankchangetranslation " +
            `WHERE language = ?2 AND need_id IN (SELECT latest_need_id FROM foodbank WHERE id IN (${PAGE_FOODBANK_IDS}))`,
        )
        .bind(slug, language),
    );
  }
  const results = await session.batch(statements);
  const rowsOf = (i: number) => results[i]!.results as Record<string, unknown>[];
  const parents = rowsOf(4).map((r) => mapFoodbankRow(r));
  return {
    constituency: (rowsOf(0)[0] as unknown as ConstituencyRowNarrow | undefined) ?? null,
    allConstituencies: rowsOf(1) as unknown as ConstituencyListRow[],
    foodbanks: rowsOf(2).map((r) => mapFoodbankRow(r)),
    locations: rowsOf(3).map((r) => coerceBooleans<FoodbankLocationRowNarrow>(r, LOCATION_BOOLEAN_COLUMNS)),
    withNeeds: attachNeeds(parents, mapNeedRowsById(rowsOf(5))),
    translations:
      language === "en"
        ? null
        : new Map(
            (rowsOf(6) as unknown as Array<{ need_id: number } & NeedTranslationRow>).map((row) => [
              row.need_id,
              { change_text: row.change_text, excess_change_text: row.excess_change_text },
            ]),
          ),
  };
}
