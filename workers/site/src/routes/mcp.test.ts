import { withConstituency } from "@givefood/db/src/constituency.testkit";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_SQL as SCHEMA } from "@givefood/db/src/schema.testkit";
import { charityRegisterUrl } from "@givefood/models";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../index";
import type { AppEnv } from "../types";
import { findDonationpoints } from "../lib/findDonationpoints";
import { findLocations } from "../lib/findLocations";
import { findLocationsByCategory } from "../lib/findLocationsByCategory";
import { ITEM_CATEGORIES } from "../lib/itemCategories";
import { NOT_ALLOWED_TEXT, TOOL_FAILURE_TEXT } from "../lib/mcp";
import { countMostRequestedItems } from "./dashboards/mostRequestedItems";
import { INSTRUCTIONS, MCP_TOOLS } from "./mcp";

// routes/mcp.ts -- Give Food's public, read-only MCP server -- driven through
// the REAL app (index.ts's router, every middleware, the real migrations) with
// a seeded node:sqlite D1 fake. lib/mcp.ts's protocol corner has its own
// stub-server tests; this file is about the four tools and what they publish.
//
// WHAT THIS FILE HAS TO DEFEND, in the order it matters:
//
//   1. NOTHING PRIVATE LEAVES. The search helpers' *WithRows variants hand
//      routes/mcp.ts whole hydrated rows -- notification_email,
//      delivery_phone_number, foodbank notes, change_text_original -- and a
//      newer unpublished need sits beside every published one. Every such
//      column is seeded with a "PRIVATE" canary and every response body this
//      file sees is checked for it (the CANARY block, and afterAll).
//   2. SAME ANSWER AS THE WEBSITE. The parity blocks run findLocations /
//      findLocationsByCategory / findDonationpoints / countMostRequestedItems
//      against the same database and compare -- run, not reasoned
//      (TESTING.md).
//   3. NO THIRD-PARTY CALLS. globalThis.fetch is stubbed to record and throw
//      for the whole file; afterEach asserts it was never reached, so a
//      geocoder call swallowed by some try/catch still fails the test.
//
// Tests pin current behaviour. Where current behaviour looked questionable it
// is asserted as it is and the comment says so. The defects an earlier
// version of this file pinned or asserted against -- an outward code or a
// sector fallback landing in a longer district (SE1 -> SE10/SE17), the county
// filter seeing only the 10 largest places, "SE1 7PB, London" failing, JE/GY/IM
// postcodes refused, more than ten name matches reported as "not found", and
// get_most_requested_items publishing two "Pasta" rows -- are fixed in
// routes/mcp.ts, and the tests that found them now pin the fix.
//
// MUTATION-TESTED (TESTING.md's convention). routes/mcp.ts was copied to the
// scratchpad, never edited in place, and this file was run against it through
// a vitest alias, one break at a time. All 48 mutants of the first version
// were caught. They include: spreading a food bank,
// location or need row into a result; swapping two sentinels; `found` from
// last_need; sorting or not trimming `needed`; publishing not_needed beside a
// sentinel; letting a full postcode fall back to places; dropping the sector
// fallback, the UK check or the 40-character cap; not skipping NULL lat_lng;
// ignoring the county; dropping other_matches or approximate; a different
// limit clamp; unrounded distances; a location linking to its
// food bank's page; losing administrative_address; an unnormalised company
// match; raw blank notes; open_now off the real clock; England's bank holidays
// for every country; no parent-phone fallback; a charity link outside the four
// countries; a 60-item cap or a capped total; get_food_bank's exact name not
// preferred; blank items kept; the
// Trussell filter ignored; days unchecked; the place or name lookups run one
// after another instead of together; and a session that bypasses dbSession.
// The second version's behaviour was mutated the same way: 49 mutants of
// routes/mcp.ts and aac.ts, 48 caught. They include dropping or shifting the pcn-length pin on an outward code, a
// sector or the sector fallback, or the lettered sub-district (or admitting
// any character there); the island postcode or island name shortcuts, island
// postcodes not approximate, plain "Douglas" as the island, or a town and the
// wrong island accepted; reading only the first comma-separated part as a
// postcode; plain-prefix or no hyphen place ranges, the 300-row cap cut to 10;
// the word-prefix population floor dropped or made strict, the 10x exact
// weighting dropped or made absolute; peeling no country word, or only one;
// other_matches not de-duplicated, including the chosen place, or capped at 5;
// the county error naming 6; the direct slug applied before the redirects,
// four hops or one instead of five, an unbounded hop loop (it hangs the
// cycle test), a location target used whole, redirected_from set to the
// target; the old >10 message, or >= 10; get_food_bank's donation point phone
// dropped; shopping_list_url compared case- or slash-sensitively, raw in one
// tool, or "" kept; the reverse company match dropped or without its
// 3-character floor, no "&" -> "and", a NULL company matching; website
// missing from find_donation_points' food_banks; get_most_requested_items not
// merging, keeping blanks or sorting before merging; and the redirect map read
// in a wave of its own. One survivor, judged equivalent: a sector lookup
// admitting lettered sub-districts, which no real inward code can produce
// (an inward code is a digit then two letters).

const ORIGIN = "https://www.givefood.org.uk";

type Bindable = null | number | bigint | string | Uint8Array;

// The d1Session harness from routes/api2/foodbanks.test.ts, plus WAVES.
//
// `prepared` counts statements; `roundTrips` counts D1 calls (a batch is one
// call however many statements it carries). Neither can see concurrency: a
// tool that awaits three independent reads one after another and one that
// sends them in a Promise.all log the same three calls. `waves` can: every
// call resolves on a later macrotask, so calls issued together are all in
// flight at once, and a call that starts while nothing is in flight is a new
// sequential wait -- the thing a D1 round trip actually costs.
let db: DatabaseSync;
let prepared: string[];
let roundTrips: string[][];
let waves = 0;
let inFlight = 0;

function d1Session(database: DatabaseSync, statementsLog: string[], tripsLog: string[][], countWaves = true): D1DatabaseSession {
  async function io<T>(sqls: string[], work: () => T): Promise<T> {
    if (countWaves) {
      if (inFlight === 0) waves += 1;
      inFlight += 1;
    }
    tripsLog.push(sqls);
    try {
      const value = work();
      await new Promise((resolve) => setTimeout(resolve, 0));
      return value;
    } finally {
      if (countWaves) inFlight -= 1;
    }
  }
  const statement = (sql: string, params: Bindable[]) => ({
    sql,
    params,
    bind: (...next: unknown[]) => statement(sql, next as Bindable[]),
    first: <T>() => io([sql], () => (database.prepare(sql).get(...params) as T | undefined) ?? null),
    all: () => io([sql], () => ({ results: database.prepare(sql).all(...params), success: true, meta: {} })),
    run: () =>
      io([sql], () => {
        database.prepare(sql).run(...params);
        return { success: true, meta: {} };
      }),
  });
  return {
    prepare: (sql: string) => {
      statementsLog.push(sql);
      return statement(sql, []);
    },
    batch: (statements: Array<{ sql: string; params: Bindable[] }>) =>
      io(
        statements.map((s) => s.sql),
        () => statements.map((s) => ({ results: database.prepare(s.sql).all(...s.params), success: true, meta: {} })),
      ),
    getBookmark: () => null,
  } as unknown as D1DatabaseSession;
}

// A session for calling the website's own helpers directly (the parity
// blocks). Its own logs, and it never touches the wave counter, so a parity
// read can never be mistaken for the tool's.
const directSession = () => d1Session(db, [], [], false);

const execCtx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as unknown as ExecutionContext;

function env(): AppEnv["Bindings"] {
  return {
    DB: { withSession: () => d1Session(db, prepared, roundTrips) },
    SESSIONS: { get: async () => null, put: async () => {}, delete: async () => {} },
    DATA: { get: async () => null, put: async () => {}, delete: async () => {} },
    CSRF_SECRET: "test-csrf-secret-not-a-real-one",
    SITE_DOMAIN: ORIGIN,
  } as unknown as AppEnv["Bindings"];
}

// Every body any request in this file returned. afterAll checks the canary
// over all of them, so a leak on a path no CANARY test thought of still fails.
const bodies: string[] = [];

// globalThis.fetch, stubbed for the whole file: recorded AND thrown, so that
// neither a caller that lets the throw through nor one that swallows it can
// make an external request unnoticed.
const fetchAttempts: string[] = [];

beforeAll(() => {
  vi.stubGlobal("fetch", (input: unknown) => {
    fetchAttempts.push(String(input instanceof Request ? input.url : input));
    throw new Error("routes/mcp.test.ts: no external fetch allowed");
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
  // The file-wide canary sweep -- see the header's point 1.
  const leaks = bodies.filter((b) => b.includes("PRIVATE"));
  expect(leaks).toEqual([]);
});

const request = async (path: string, init: RequestInit = {}, e = env()): Promise<Response> => {
  const res = await app.fetch(new Request(`${ORIGIN}${path}`, init), e, execCtx);
  bodies.push(await res.clone().text());
  return res;
};

const jsonHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

const postRpc = (path: string, body: unknown, headers: Record<string, string> = {}, e = env()) =>
  request(path, { method: "POST", headers: { ...jsonHeaders, ...headers }, body: JSON.stringify(body) }, e);

let rpcId = 1;

interface ToolCall {
  res: Response;
  text: string;
  isError: boolean;
  // structuredContent; undefined on an isError result.
  data: Record<string, any>;
  // content[0].text: the error message on an isError result.
  message: string;
  statements: string[];
  trips: number;
  waits: number;
}

// One legacy-era tools/call. The logs are reset first, so `statements`,
// `trips` and `waits` are this call's alone.
async function call(name: string, args: Record<string, unknown>, e = env()): Promise<ToolCall> {
  prepared = [];
  roundTrips = [];
  waves = 0;
  const res = await postRpc(
    "/mcp",
    { jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } },
    { "MCP-Protocol-Version": "2025-11-25" },
    e,
  );
  const text = await res.text();
  const body = JSON.parse(text);
  const result = body.result;
  expect(result, text).toBeDefined();
  return {
    res,
    text,
    isError: result.isError === true,
    data: result.structuredContent,
    message: result.content[0].text,
    statements: [...prepared],
    trips: roundTrips.length,
    waits: waves,
  };
}

// A call that must succeed; fails with the tool's own message if it didn't.
async function ok(name: string, args: Record<string, unknown>): Promise<ToolCall> {
  const r = await call(name, args);
  expect(r.isError, r.message).toBe(false);
  return r;
}

const round1 = (miles: number) => Math.round(miles * 10) / 10;

// ===========================================================================
// SEEDS
// ===========================================================================

// The fixed clock every test runs at unless it says otherwise: Wednesday 23
// December 2026, 10:00 UTC (= 10:00 London; GMT in December). Two days before
// Christmas Day, so England's bank-holiday window is non-empty.
const NOW = new Date("2026-12-23T10:00:00Z");

// Django's stored timestamp format (0022_normalise_timestamps.sql).
const CREATED = "2020-01-24 16:30:23.173268";
const NEED_CREATED = "2026-12-01 09:00:00.000000";
// foodbank.last_need for lambeth: the UNPUBLISHED need's date, deliberately
// not the published need's -- `found` must come from the need itself.
const LAMBETH_LAST_NEED = "2026-12-20 08:00:00.000000";

const uuidFor = (prefix: string, id: number): string => (prefix + String(id).padStart(31, "0")).slice(0, 32);

function insert(table: string, given: Record<string, Bindable>): void {
  const row = withConstituency(db, table, given);
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(
    ...cols.map((c) => row[c]!),
  );
}

// CANARIES ON EVERY ROW, not just one: notification_email,
// delivery_phone_number and notes are admin-only, and a search that spread a
// row would leak whichever food bank it happened to return.
function seedFoodbank(id: number, slug: string, name: string, lat: number, lng: number, extra: Record<string, Bindable> = {}): void {
  insert("foodbank", {
    id,
    uuid: uuidFor("f", id),
    name,
    alt_name: null,
    slug,
    address: `${id} High Street\r\nTown`,
    postcode: "SE1 1AA",
    country: "England",
    lat_lng: `${lat},${lng}`,
    latitude: lat,
    longitude: lng,
    delivery_address: null,
    network: "Trussell",
    notes: "PRIVATE-notes",
    charity_number: null,
    charity_name: null,
    charity_just_foodbank: 0,
    facebook_page: null,
    contact_email: `info@${slug}.example`,
    notification_email: `PRIVATE-${id}@x`,
    phone_number: `020 7000 ${String(id).padStart(4, "0")}`,
    secondary_phone_number: null,
    delivery_phone_number: "PRIVATE-0",
    url: `https://${slug}.example/`,
    shopping_list_url: `https://${slug}.example/list/`,
    address_is_administrative: 0,
    days_between_needs: 14,
    latest_need_id: null,
    last_need: null,
    created: CREATED,
    modified: CREATED,
    ...extra,
  });
}

function seedNeed(id: number, foodbankId: number, changeText: string, extra: Record<string, Bindable> = {}): void {
  insert("foodbankchange", {
    id,
    need_id: uuidFor("n", id),
    foodbank_id: foodbankId,
    change_text: changeText,
    change_text_original: "PRIVATE-orig",
    excess_change_text: null,
    excess_change_text_original: "PRIVATE-orig-excess",
    published: 1,
    input_method: "scrape",
    created: NEED_CREATED,
    modified: NEED_CREATED,
    ...extra,
  });
}

// A food bank with a published latest need, last_need = the need's date.
function seedFoodbankWithNeed(
  id: number,
  slug: string,
  name: string,
  lat: number,
  lng: number,
  changeText: string,
  extra: Record<string, Bindable> = {},
  needExtra: Record<string, Bindable> = {},
): void {
  const needId = 100 + id;
  seedFoodbank(id, slug, name, lat, lng, {
    latest_need_id: needId,
    last_need: (needExtra.created as string | undefined) ?? NEED_CREATED,
    ...extra,
  });
  seedNeed(needId, id, changeText, needExtra);
}

function seedChangeLine(needId: number, item: string, category: string): void {
  insert("foodbankchangeline", {
    need_id: needId,
    item,
    type: "need",
    category,
    group_name: "Food",
    created: NEED_CREATED,
  });
}

function seedLocation(id: number, foodbankId: number, slug: string, name: string, lat: number, lng: number, extra: Record<string, Bindable> = {}): void {
  insert("foodbanklocation", {
    id,
    uuid: uuidFor("l", id),
    foodbank_id: foodbankId,
    name,
    slug,
    address: `${name}\r\nTown`,
    postcode: "SE1 2BB",
    country: "England",
    lat_lng: `${lat},${lng}`,
    latitude: lat,
    longitude: lng,
    is_donation_point: 0,
    phone_number: null,
    email: null,
    boundary_geojson: null,
    modified: CREATED,
    ...extra,
  });
}

// What Google Places' weekdayDescriptions look like, Monday first, with the
// en dash it uses.
const HOURS = [
  "Monday: 9:00 AM – 5:00 PM",
  "Tuesday: 9:00 AM – 5:00 PM",
  "Wednesday: 9:00 AM – 5:00 PM",
  "Thursday: 9:00 AM – 5:00 PM",
  "Friday: 9:00 AM – 5:00 PM",
  "Saturday: 9:00 AM – 1:00 PM",
  "Sunday: Closed",
];

function seedDonationPoint(id: number, foodbankId: number, slug: string, name: string, lat: number, lng: number, extra: Record<string, Bindable> = {}): void {
  insert("foodbankdonationpoint", {
    id,
    uuid: uuidFor("d", id),
    foodbank_id: foodbankId,
    name,
    slug,
    address: `${name}\r\nTown`,
    postcode: "SE1 3CC",
    country: "England",
    lat_lng: `${lat},${lng}`,
    latitude: lat,
    longitude: lng,
    in_store_only: 0,
    phone_number: null,
    url: null,
    opening_hours: null,
    wheelchair_accessible: null,
    company: null,
    company_slug: null,
    notes: null,
    modified: CREATED,
    ...extra,
  });
}

function seedPlace(id: number, name: string, county: string, population: number, latLng: string | null): void {
  insert("place", {
    id,
    gbpnid: 50000 + id,
    name,
    name_upper: name.toUpperCase(),
    lat_lng: latLng,
    county,
    county_slug: county.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    name_slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    population,
  });
}

function seedPostcode(id: number, pcn: string, latLng: string, county: string): void {
  insert("postcode", { id, pcn, lat_lng: latLng, county });
}

// SE1 7PB, the point most searches here are made from.
const SE17PB = { lat: 51.4986, lng: -0.1123 };

const LAMBETH_NEED = "Tinned Tomatoes\n\nUHT Milk\n   Pasta  \n\n\nTea Bags";

function seed(): void {
  // --- London, around SE1 7PB ------------------------------------------------
  seedFoodbankWithNeed(
    1,
    "lambeth",
    "Lambeth",
    51.499,
    -0.115,
    LAMBETH_NEED,
    {
      last_need: LAMBETH_LAST_NEED,
      charity_number: "1100001",
      charity_name: "Lambeth Foodbank Trust",
      facebook_page: "LambethFB",
      secondary_phone_number: "020 7999 0001",
      delivery_address: "Unit 4, Depot Lane\r\nSE1 9ZZ",
      alt_name: "Banc Bwyd Lambeth",
      parliamentary_constituency_id: 7,
      parliamentary_constituency_name: "Vauxhall and Camberwell Green",
      parliamentary_constituency_slug: "vauxhall-and-camberwell-green",
      mp: "Florence Eshalomi",
      mp_party: "Labour",
      mp_parl_id: 4777,
    },
    { excess_change_text: "Baked Beans\n\nCereal\n" },
  );
  // A NEWER, UNPUBLISHED need. latest_need_id still points at 101, as the
  // admin's publish flow leaves it; last_need moved (needAdmin.ts counts every
  // need). Its text must never be published.
  seedNeed(102, 1, "PRIVATE-unpub", { published: 0, created: LAMBETH_LAST_NEED, excess_change_text: "PRIVATE-unpub-excess" });
  seedChangeLine(101, "Tinned Tomatoes", "Tinned Tomatoes");
  seedChangeLine(101, "UHT Milk", "Milk");
  seedChangeLine(101, "Pasta", "Pasta");
  seedChangeLine(101, "Tea Bags", "Tea");
  // Open, a donation point, no phone or email of its own: both fall back to
  // the parent's.
  seedLocation(11, 1, "lambeth-centre", "Lambeth Centre", 51.496, -0.11, { is_donation_point: 1 });
  seedDonationPoint(21, 1, "sainsburys-kennington", "Sainsbury's Kennington", 51.489, -0.105, {
    company: "Sainsbury's",
    company_slug: "sainsburys",
    opening_hours: HOURS.join("\n"),
    in_store_only: 1,
    wheelchair_accessible: 1,
    phone_number: "020 7111 2222",
    // Whitespace-only: must publish as null (API 2's github #85 rule).
    notes: "   \n  ",
  });
  seedDonationPoint(23, 2, "tesco-vauxhall", "Tesco Vauxhall", 51.486, -0.123, {
    company: "Tesco",
    company_slug: "tesco",
    notes: "Collection trolley by the tills",
  });

  // No published need at all, and an office address.
  seedFoodbank(2, "southwark", "Southwark", 51.503, -0.095, { address_is_administrative: 1, network: "IFAN" });
  // The three sentinels, each with an excess list that must NOT be published
  // (the food bank page shows "Items not needed" only beside a real list).
  seedFoodbankWithNeed(3, "nothingfb", "Nothing Town", 51.49, -0.13, "Nothing", {}, { excess_change_text: "Rice" });
  seedFoodbankWithNeed(4, "unknownfb", "Unknown Town", 51.51, -0.12, "Unknown", {}, { excess_change_text: "Rice" });
  seedFoodbankWithNeed(5, "facebookfb", "Facebook Town", 51.485, -0.1, "Facebook", { facebook_page: "FacebookTownFB" }, { excess_change_text: "Rice" });

  // Two names that share a word, for the ambiguous-name path, ~10 km out.
  seedFoodbankWithNeed(7, "newham-north", "Newham North", 51.545, 0.03, "Chopped tomatoes\nRice", { network: "IFAN" });
  seedChangeLine(107, "Chopped tomatoes", "Tinned Tomatoes");
  seedChangeLine(107, "Rice", "Rice");
  seedFoodbank(8, "newham-south", "Newham South", 51.52, 0.03);

  // ~33 km from SE1 7PB and needs Tinned Tomatoes: inside the nearest-N but
  // outside findLocationsByCategory's 20 km cut. Its last_need is older than
  // 30 days, so get_most_requested_items' days filter has something to drop.
  seedFoodbankWithNeed(9, "stalbans", "St Albans", 51.752, -0.336, "Tinned Tomatoes\nSugar", {}, { created: "2026-11-01 09:00:00.000000" });
  seedChangeLine(109, "Tinned Tomatoes", "Tinned Tomatoes");

  // "Bath Foodbank" must pick Bath, not Bathgate (exact name over prefix).
  seedFoodbank(10, "bath", "Bath", 51.3811, -2.359);
  seedFoodbank(14, "bathgate", "Bathgate", 55.9024, -3.643, { country: "Scotland" });

  // --- The three charity registers ------------------------------------------
  seedFoodbankWithNeed(15, "glasgow-ne", "Glasgow North East", 55.8642, -4.2518, "Soup", {
    country: "Scotland",
    charity_number: "SC012345",
    charity_name: "Glasgow NE Foodbank",
    network: "Independent",
  });
  seedDonationPoint(25, 15, "tesco-springburn", "Tesco Springburn", 55.8801, -4.2301, {
    country: "Scotland",
    company: "Tesco",
    opening_hours: HOURS.join("\n"),
  });
  seedFoodbank(16, "belfast", "Belfast Central", 54.5973, -5.9301, {
    country: "Northern Ireland",
    charity_number: "NIC100123",
    charity_name: "Belfast Central Foodbank",
  });
  seedFoodbank(17, "jersey", "Jersey", 49.186, -2.11, {
    country: "Jersey",
    charity_number: "JY0123",
    charity_name: "Jersey Food Bank",
  });

  // --- Truro: one food bank with more places than any cap -------------------
  // 60 donation points (production's max is 75) and 25 locations.
  seedFoodbankWithNeed(18, "truro", "Truro", 50.2632, -5.051, "Pasta");
  for (let i = 0; i < 60; i++) {
    seedDonationPoint(1000 + i, 18, `truro-dp-${i}`, `Truro Donation Point ${String(i).padStart(2, "0")}`, 50.2632 + 0.001 * (i + 1), -5.051);
  }
  for (let i = 0; i < 25; i++) {
    seedLocation(2000 + i, 18, `truro-loc-${i}`, `Truro Centre ${String(i).padStart(2, "0")}`, 50.2632 - 0.001 * (i + 1), -5.051);
  }

  // A renamed food bank's old slug.
  insert("slugredirect", { id: 1, old_slug: "lambeth-old", new_slug: "lambeth", created: CREATED, modified: CREATED });

  // --- Postcodes: one sector with several, and an outlier -------------------
  seedPostcode(1, "SE17AA", "51.497,-0.11", "Greater London");
  seedPostcode(2, "SE17PB", `${SE17PB.lat},${SE17PB.lng}`, "Greater London");
  seedPostcode(3, "SE17QQ", "51.499,-0.113", "Greater London");
  seedPostcode(4, "SW1A1AA", "51.501,-0.1416", "Greater London");

  // --- Places ----------------------------------------------------------------
  seedPlace(1, "Newport", "Gwent", 151000, "51.5842,-2.9977");
  seedPlace(2, "Newport", "Isle of Wight", 25000, "50.701,-1.2883");
  seedPlace(3, "Newport", "Shropshire", 11000, "52.7691,-2.3787");
  seedPlace(4, "Ash", "Surrey", 6000, "51.2496,-0.7282");
  seedPlace(5, "Ashford", "Kent", 75000, "51.1465,0.875");
  seedPlace(6, "Wells", "Somerset", 12000, "51.2094,-2.645");
  seedPlace(7, "Wellingborough", "Northamptonshire", 50000, "52.3021,-0.6939");
  // The larger Nullbury has no coordinates: it must be skipped, not chosen.
  seedPlace(8, "Nullbury", "Nowhere", 99999, null);
  seedPlace(9, "Nullbury", "Somewhere", 10, "51.4,-1");
  seedPlace(10, "Hebden Bridge", "West Yorkshire", 4500, "53.742,-2.013");
  // A place whose name a postcode-shaped query would prefix-match, so "an
  // unknown sector never falls back to a place" is observable.
  seedPlace(11, "ZZ9 9ZZ Junction", "Nowhere", 100, "52,-1");
  db.exec("INSERT INTO place_fts(place_fts) VALUES('rebuild')");
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  prepared = [];
  roundTrips = [];
  waves = 0;
  inFlight = 0;
  seed();
  // Date only: promises, setTimeout (the fake's waves) and queueMicrotask
  // stay real.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(fetchAttempts).toEqual([]);
});

const placeKeys = (data: Record<string, any>) => (data.places as Array<Record<string, any>>).map((p) => `${p.type}:${p.food_bank}:${p.url}`);

// ===========================================================================
// ROUTING AND HEADERS
// ===========================================================================

describe("routing", () => {
  // Both spellings are registered because a POST cannot be APPEND_SLASH-
  // redirected (lib/appendSlash.ts redirects GET/HEAD only): drop either and
  // every client configured with that spelling gets the HTML 404.
  it.each(["/mcp", "/mcp/"])("POST %s answers JSON-RPC with 200 application/json", async (path) => {
    const res = await postRpc(path, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    const body = (await res.json()) as any;
    expect(body.result.tools.map((t: { name: string }) => t.name)).toEqual([
      "find_food_banks",
      "find_donation_points",
      "get_food_bank",
      "get_most_requested_items",
      "get_need_changes",
    ]);
  });

  // Untranslated, like /llms.txt: there is no /cy/mcp, and it must not be
  // routed to the tools by resolveLanguage stripping the prefix.
  it.each(["/cy/mcp", "/cy/mcp/", "/MCP"])("POST %s is the site's 404, not the MCP server", async (path) => {
    const res = await postRpc(path, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toContain("text/html");
  });

  // A browser visiting the address reads this; a GET must never be
  // APPEND_SLASH-redirected or rendered as the HTML 404.
  it.each(["/mcp", "/mcp/"])("GET %s is the protocol's plain-text 405", async (path) => {
    const res = await request(path);
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST, OPTIONS");
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe(NOT_ALLOWED_TEXT);
  });

  // OAuth discovery. A public, credential-less server must answer these with
  // a plain 404: a 401 or a 200 here makes Claude, ChatGPT and the SDKs start
  // an OAuth flow that can never finish, and a 3xx (APPEND_SLASH probing a
  // slashed twin) is followed into the same place.
  it.each([
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server",
    "/.well-known/openid-configuration",
  ])("GET %s is exactly 404", async (path) => {
    const res = await request(path, { redirect: "manual" });
    expect(res.status).toBe(404);
  });

  // Nothing from this endpoint may be cached: a POST never is by Workers
  // Caching, but the 405/204 could be by something downstream, and a
  // Cache-Tag would mean pageCacheControl/cacheTag had treated it as a page.
  it("no /mcp response carries a Cache-Tag or a public Cache-Control", async () => {
    const responses = [
      await postRpc("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
      await postRpc("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }),
      await postRpc("/mcp/", { jsonrpc: "2.0", id: 2, method: "tools/list" }),
      (await call("get_food_bank", { food_bank: "lambeth" })).res,
      (await call("get_food_bank", { food_bank: "no-such-food-bank" })).res,
      await request("/mcp"),
      await request("/mcp", { method: "OPTIONS" }),
    ];
    for (const res of responses) {
      expect(res.headers.get("Cache-Tag")).toBeNull();
      expect(res.headers.get("CDN-Cache-Control")).toBeNull();
      expect(res.headers.get("Cache-Control")).toBe("no-store");
    }
  });

  // dbSession() is what puts D1 time into Server-Timing; a tool that opened
  // its own session would lose the metric the site's latency work relies on.
  it("a tools/call that reads D1 reports db in Server-Timing; tools/list opens no session", async () => {
    const called = await call("get_food_bank", { food_bank: "lambeth" });
    expect(called.res.headers.get("Server-Timing")).toMatch(/(^|, )db;dur=/);
    prepared = [];
    const listed = await postRpc("/mcp", { jsonrpc: "2.0", id: 3, method: "tools/list" });
    expect(listed.headers.get("Server-Timing")).not.toMatch(/(^|, )db;/);
    expect(prepared).toEqual([]);
  });
});

// ===========================================================================
// A FULL LEGACY SESSION
// ===========================================================================

describe("a legacy (2025-06-18) client session, end to end", () => {
  // What every client in late 2026 actually does by default.
  it("initialize -> notifications/initialized -> tools/list -> each tool", async () => {
    const init = await postRpc("/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(init.status).toBe(200);
    expect(init.headers.get("Mcp-Session-Id")).toBeNull();
    const initBody = (await init.json()) as any;
    expect(initBody.result.protocolVersion).toBe("2025-06-18");
    expect(initBody.result.capabilities).toEqual({ tools: {} });
    expect(initBody.result.serverInfo.name).toBe("givefood");
    expect(initBody.result.instructions).toContain("Give Food");

    const h = { "MCP-Protocol-Version": "2025-06-18" };
    const notified = await postRpc("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }, h);
    expect(notified.status).toBe(202);
    expect(await notified.text()).toBe("");

    const list = await postRpc("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" }, h);
    const tools = ((await list.json()) as any).result.tools as Array<Record<string, any>>;
    expect(tools).toHaveLength(5);
    expect(tools.map((t) => t.name)).toEqual(MCP_TOOLS.map((t) => t.name));
    // The item enum IS the website's dropdown; a hand-copied list drifts.
    expect(tools[0]!.inputSchema.properties.item.enum).toEqual([...ITEM_CATEGORIES]);
    for (const t of tools) {
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t).not.toHaveProperty("run");
    }

    const near = await ok("find_food_banks", { near: "SE1 7PB" });
    expect(near.data.places.length).toBeGreaterThan(0);
    const dps = await ok("find_donation_points", { near: "SE1 7PB" });
    expect(dps.data.places.length).toBeGreaterThan(0);
    const fb = await ok("get_food_bank", { food_bank: "lambeth" });
    expect(fb.data.slug).toBe("lambeth");
    const most = await ok("get_most_requested_items", {});
    expect(most.data.items.length).toBeGreaterThan(0);
    const changes = await ok("get_need_changes", { since: "2026-11-30" });
    expect(changes.data.changes.length).toBeGreaterThan(0);
    // The text block is the same JSON as structuredContent (lib/mcp.ts).
    expect(JSON.parse(fb.message)).toEqual(fb.data);
  });
});

// ===========================================================================
// WHAT THE MODEL IS TOLD
// ===========================================================================

describe("instructions and descriptions", () => {
  // The referral sentence is what stops an assistant telling someone in need
  // to just turn up at a food bank; find_food_banks is the tool such a
  // conversation reaches, so the advice has to be in its own description and
  // not only in the instructions (which some clients drop).
  it("find_food_banks' description explains referrals and administrative addresses", async () => {
    const res = await postRpc("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const tools = ((await res.json()) as any).result.tools as Array<Record<string, any>>;
    const find = tools.find((t) => t.name === "find_food_banks")!;
    expect(find.description).toContain("referral");
    expect(find.description).toContain("administrative_address");
    expect(INSTRUCTIONS).toContain("referred by an agency");
    expect(tools.find((t) => t.name === "find_donation_points")!.description).toContain("in_store_only");
  });

  // The examples were moved from brixton to hackney everywhere at once; a
  // stale example left in one string would contradict the others. Every
  // string a model reads -- instructions, descriptions, argument
  // descriptions -- is checked, as served.
  it('no instruction or description mentions "brixton"; the examples use hackney', async () => {
    const init = await postRpc("/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } });
    const list = await postRpc("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    const served = JSON.stringify([((await init.json()) as any).result.instructions, ((await list.json()) as any).result.tools]);
    expect(served.toLowerCase()).not.toContain("brixton");
    expect(INSTRUCTIONS.toLowerCase()).not.toContain("brixton");
    expect(INSTRUCTIONS).toContain("givefood.org.uk/needs/at/hackney/ is hackney");
    const getFb = MCP_TOOLS.find((t) => t.name === "get_food_bank")!;
    expect(getFb.description).toContain('"Hackney Foodbank"');
  });
});

// ===========================================================================
// resolveNear
// ===========================================================================

describe("near", () => {
  const near = async (q: string) => call("find_food_banks", { near: q, limit: 1 });

  // A model types postcodes every way a person does.
  it.each(["se17pb", " SE1 7PB ", "SE1  7PB", "SE1 7PB"])("postcode %j resolves to SE1 7PB exactly", async (q) => {
    const r = await near(q);
    expect(r.isError, r.message).toBe(false);
    expect(r.data.near).toEqual({ query: q.trim(), matched: "SE1 7PB", kind: "postcode", lat_lng: "51.4986,-0.1123" });
  });

  // A postcode newer than Give Food's snapshot: the first postcode of its
  // sector, flagged approximate -- not an error, and not a place.
  it("an unknown postcode in a known sector is approximate, from the sector's first postcode", async () => {
    const r = await near("SE1 7ZZ");
    expect(r.isError, r.message).toBe(false);
    expect(r.data.near).toEqual({ query: "SE1 7ZZ", matched: "SE1 7AA", kind: "postcode", lat_lng: "51.497,-0.11", approximate: true });
  });

  // "ZZ9 9ZZ Junction" exists as a place and prefix-matches; a postcode that
  // fell back to places would land there.
  it("an unknown sector is an error, never a place match", async () => {
    const r = await near("ZZ9 9ZZ");
    expect(r.isError).toBe(true);
    expect(r.message).toBe(
      "Give Food doesn't recognise the postcode ZZ9 9ZZ. It may be mistyped, or newer than Give Food's postcode list. Try a nearby postcode or the town name.",
    );
    expect(r.text).not.toContain("Junction");
  });

  // Production D1 has 0 postcodes for JE/GY/IM and no place rows for the
  // islands (checked 2026-11-28), but Give Food lists a food bank on each. So
  // an island postcode, full or partial, searches from the island's main
  // town, flagged approximate -- never "you mistyped it", and never a D1
  // postcode lookup that can only miss.
  it.each([
    ["JE2 3AB", "St Helier, Jersey", "49.1858,-2.1103"],
    ["je23ab", "St Helier, Jersey", "49.1858,-2.1103"],
    ["JE2", "St Helier, Jersey", "49.1858,-2.1103"],
    ["gy1 1aa", "St Peter Port, Guernsey", "49.4557,-2.5364"],
    ["GY9 3", "St Peter Port, Guernsey", "49.4557,-2.5364"],
    ["IM1 1AA", "Douglas, Isle of Man", "54.1523,-4.4861"],
  ])("island postcode %j searches from %s, approximate", async (q, matched, latLng) => {
    const r = await near(q);
    expect(r.isError, r.message).toBe(false);
    expect(r.data.near).toEqual({ query: q, matched, kind: "place", lat_lng: latLng, approximate: true });
    expect(r.statements.some((s) => s.includes("FROM postcode"))).toBe(false);
  });

  it("a Jersey postcode finds the Jersey food bank", async () => {
    const r = await near("JE2 3AB");
    expect(r.data.places[0].food_bank).toBe("jersey");
  });

  // The island by name. "Jersey Marine" (Neath Port Talbot, over 2,000
  // people) is seeded so a name that reached the place table would land
  // there -- which is what production did before the islands were fixed.
  it.each([
    ["Jersey", "St Helier, Jersey"],
    ["St Helier", "St Helier, Jersey"],
    ["saint helier", "St Helier, Jersey"],
    ["St Helier, Jersey", "St Helier, Jersey"],
    ["Guernsey", "St Peter Port, Guernsey"],
    ["Alderney", "St Peter Port, Guernsey"],
    ["Sark", "St Peter Port, Guernsey"],
    ["Guernsey, Channel Islands", "St Peter Port, Guernsey"],
    ["Isle of Man", "Douglas, Isle of Man"],
    ["Isle of Man, UK", "Douglas, Isle of Man"],
    ["Douglas, Isle of Man", "Douglas, Isle of Man"],
  ])("the name %j is the island town %s, not approximate", async (q, matched) => {
    seedPlace(140, "Jersey Marine", "Neath Port Talbot", 2500, "51.63,-3.86");
    const r = await near(q);
    expect(r.isError, r.message).toBe(false);
    expect(r.data.near).toEqual({ query: q, matched, kind: "place", lat_lng: expect.any(String) });
    expect(r.statements.some((s) => s.includes("FROM place"))).toBe(false);
  });

  // Plain "Douglas" is ambiguous with Douglas, South Lanarkshire (and the
  // Isle of Man's town is only one Douglas of several), so it is the place
  // table's, and a town and an island that don't belong together is not an
  // island either.
  it('"Douglas" alone is the place table\'s Douglas, not the Isle of Man', async () => {
    seedPlace(141, "Douglas", "South Lanarkshire", 1700, "55.55,-3.85");
    expect((await near("Douglas")).data.near).toEqual({ query: "Douglas", matched: "Douglas, South Lanarkshire", kind: "place", lat_lng: "55.55,-3.85" });
    const mixed = await near("St Helier, Guernsey");
    expect(mixed.isError).toBe(true);
  });

  it("lat,lng is a point, and the Jersey food bank is reachable that way", async () => {
    const r = await near("51.5,-0.1");
    expect(r.data.near).toEqual({ query: "51.5,-0.1", matched: "51.5,-0.1", kind: "point", lat_lng: "51.5,-0.1" });
    const jersey = await near("49.19, -2.11");
    expect(jersey.data.places[0].food_bank).toBe("jersey");
  });

  it("a point outside the UK is an error", async () => {
    const r = await near("48.8566,2.3522");
    expect(r.isError).toBe(true);
    expect(r.message).toBe("That point is outside the UK. Give Food only lists UK food banks.");
  });

  // Half a point is not a crash: it falls through to the place search and
  // finds nothing, as a tool result the model can read.
  it.each(["51.5,", ",", "51.5,-"])("%j is an isError result, not a throw", async (q) => {
    const r = await near(q);
    expect(r.res.status).toBe(200);
    expect(r.isError).toBe(true);
    expect(r.message).not.toBe(TOOL_FAILURE_TEXT);
  });

  // The largest place of that name, and the others so the model can ask.
  it('"Newport" is the most populous, with the others (and their counties) in other_matches', async () => {
    const r = await near("Newport");
    expect(r.data.near).toEqual({
      query: "Newport",
      matched: "Newport, Gwent",
      kind: "place",
      lat_lng: "51.5842,-2.9977",
      other_matches: ["Newport, Isle of Wight", "Newport, Shropshire"],
    });
  });

  it('"Newport, Isle of Wight" picks by county, case-insensitively', async () => {
    const r = await near("newport, isle of wight");
    expect(r.data.near.matched).toBe("Newport, Isle of Wight");
    expect(r.data.near.lat_lng).toBe("50.701,-1.2883");
    expect(r.data.near).not.toHaveProperty("other_matches");
  });

  // The model is told counties are council areas, and shown what does exist,
  // so it can ask the user or retry. (The county is echoed as typed.)
  it("a county with no such place is an error naming the places that exist", async () => {
    const r = await near("Newport, Kent");
    expect(r.isError).toBe(true);
    expect(r.message).toBe(
      'Give Food has no "Newport" in Kent. Places it has called that: Newport, Gwent; Newport, Isle of Wight; Newport, Shropshire. Counties here are council areas, such as Calderdale or Cornwall.',
    );
  });

  // Five at most, largest first: a name with dozens of places must not turn
  // the error into a gazetteer dump.
  it("the county error names at most five places, largest first", async () => {
    for (let i = 0; i < 8; i++) seedPlace(100 + i, "Upton", `County ${i}`, 10000 - i * 100, `52.${i},-1.${i}`);
    const r = await near("Upton, Kent");
    expect(r.isError).toBe(true);
    expect(r.message).toBe(
      'Give Food has no "Upton" in Kent. Places it has called that: Upton, County 0; Upton, County 1; Upton, County 2; Upton, County 3; Upton, County 4. Counties here are council areas, such as Calderdale or Cornwall.',
    );
  });

  it("a county for a name that matches nothing anywhere is the plain couldn't-find", async () => {
    const r = await near("Atlantis, Kent");
    expect(r.isError).toBe(true);
    expect(r.message).toBe('Give Food couldn\'t find "Atlantis". Try a full UK postcode, or a town or village name.');
  });

  // The place table's county is the council area, never a country, so a
  // trailing ", UK" or ", England" would filter everything out. Leeds, Kent
  // (a village) is seeded so "Leeds, UK" visibly keeps other_matches and
  // "Leeds, Kent, England" visibly narrows by the county before the country.
  it.each([
    ["Leeds, UK", "Leeds, West Yorkshire", ["Leeds, Kent"]],
    ["Leeds, England", "Leeds, West Yorkshire", ["Leeds, Kent"]],
    ["Leeds, Great Britain", "Leeds, West Yorkshire", ["Leeds, Kent"]],
    ["Leeds, West Yorkshire, UK", "Leeds, West Yorkshire", undefined],
    ["Leeds, Kent, England", "Leeds, Kent", undefined],
  ])("trailing country words are ignored: %j is %s", async (q, matched, others) => {
    seedPlace(150, "Leeds", "West Yorkshire", 455000, "53.7965,-1.5478");
    seedPlace(151, "Leeds", "Kent", 900, "51.2465,0.6164");
    const r = await near(q);
    expect(r.isError, r.message).toBe(false);
    expect(r.data.near.matched).toBe(matched);
    expect(r.data.near.other_matches).toEqual(others);
  });

  // Words, not prefixes: the autocomplete ranks by population, so "Ash"
  // there would be Ashford. searchPlacesByWord never matches a name the
  // query is merely the start of.
  it('"Ash" is Ash, not the larger Ashford; "Wells" is Wells, not Wellingborough', async () => {
    expect((await near("Ash")).data.near.matched).toBe("Ash, Surrey");
    expect((await near("ASH")).data.near.matched).toBe("Ash, Surrey");
    expect((await near("Wells")).data.near.matched).toBe("Wells, Somerset");
    expect((await near("Ash")).data.near.other_matches).toBeUndefined();
  });

  // Exact names count ten times their population. Ash (6,000 -> 60,000)
  // beats Ash Vale (10,000); Newcastle, Shropshire (1,900 -> 19,000) loses to
  // Newcastle upon Tyne (286,445); Stoke (500) loses to Stoke-on-Trent, which
  // the hyphen range finds.
  it("an exact name counts 10x its population against a name it only starts", async () => {
    seedPlace(160, "Ash Vale", "Surrey", 10000, "51.27,-0.72");
    seedPlace(161, "Newcastle", "Shropshire", 1900, "52.43,-3.11");
    seedPlace(162, "Newcastle upon Tyne", "Tyne and Wear", 286445, "54.978,-1.6178");
    seedPlace(163, "Stoke", "Devon", 500, "51.0,-4.5");
    seedPlace(164, "Stoke-on-Trent", "Stoke-on-Trent", 250000, "53.0027,-2.1794");
    const ash = await near("Ash");
    expect(ash.data.near.matched).toBe("Ash, Surrey");
    expect(ash.data.near.other_matches).toEqual(["Ash Vale, Surrey"]);
    const newcastle = await near("Newcastle");
    expect(newcastle.data.near.matched).toBe("Newcastle upon Tyne, Tyne and Wear");
    expect(newcastle.data.near.other_matches).toEqual(["Newcastle, Shropshire"]);
    expect((await near("Stoke")).data.near.matched).toBe("Stoke-on-Trent, Stoke-on-Trent");
  });

  // A name the query only starts counts if it is a town (2,000+).
  it('"Hebden" is Hebden Bridge (4,500), by whole word', async () => {
    const r = await near("Hebden");
    expect(r.data.near.matched).toBe("Hebden Bridge, West Yorkshire");
    expect(r.data.near.kind).toBe("place");
  });

  // The floor's edge: exactly 2,000 people is a town.
  it("a word-prefix match of exactly 2,000 people counts", async () => {
    db.prepare("DELETE FROM place WHERE name = 'Hebden Bridge'").run();
    seedPlace(171, "Hebden Royd", "West Yorkshire", 2000, "53.74,-2.01");
    expect((await near("Hebden")).data.near.matched).toBe("Hebden Royd, West Yorkshire");
  });

  // A name missing from the gazetteer must not fall to the closest spelling:
  // before tools/places-extra added Northern Ireland's towns, "Newry" was a
  // confident wrong answer (Newry Beach, Anglesey). A word-prefix match under
  // 2,000 people does not count, so these are errors the model can act on
  // (ask for a postcode).
  it.each([
    ["Newry", "Newry Beach", "Isle of Anglesey", 0],
    ["Derry", "Derry Hill", "Wiltshire", 1500],
    ["Hebden", "Hebden Green", "Cheshire", 1999],
  ])("%j does not land on the village %s", async (q, place, county, population) => {
    db.prepare("DELETE FROM place WHERE name = 'Hebden Bridge'").run();
    seedPlace(170, place, county, population, "52.9,-4.3");
    const r = await near(q);
    expect(r.isError).toBe(true);
    expect(r.message).toBe(
      `Give Food couldn't find a place called "${q}". Try a full UK postcode or "lat,lng".`,
    );
  });

  // No substring matching: "Bridge" is in Hebden Bridge, "port" in Newport.
  it.each(["Bridge", "port", "Hebden B"])("%j is not a substring or plain-prefix match", async (q) => {
    const r = await near(q);
    expect(r.isError).toBe(true);
    expect(r.message).toContain("couldn't find a place called");
  });

  // other_matches is for the model to ask "which one?": the same label twice
  // (two rows for one place) or the chosen place again would read as a
  // choice that isn't one, and more than four is a list nobody reads out.
  it("other_matches are de-duplicated, never the chosen label, at most four", async () => {
    seedPlace(180, "Newport", "Gwent", 20000, "51.59,-2.99");
    seedPlace(181, "Newport", "Shropshire", 10500, "52.77,-2.38");
    seedPlace(182, "Newport", "Essex", 5000, "51.98,0.21");
    seedPlace(183, "Newport", "Devon", 3000, "51.08,-4.06");
    seedPlace(184, "Newport", "Pembrokeshire", 1000, "52.02,-4.83");
    const r = await near("Newport");
    expect(r.data.near.matched).toBe("Newport, Gwent");
    expect(r.data.near.other_matches).toEqual(["Newport, Isle of Wight", "Newport, Shropshire", "Newport, Essex", "Newport, Devon"]);
  });

  // pcn has no space, so a bare prefix range for "SE1" also covers SE10..SE19
  // -- and "SE100AA" (Greenwich) sorts before every SE1 postcode. The pcn
  // length pins the district. Central outward codes are exactly the ones that
  // prefix others: E1 -> E10, N1 -> N10, W1 -> W10, B1 -> B10, BS1 -> BS10.
  it("an outward code alone is the first postcode of that district, never a longer one, approximate", async () => {
    seedPostcode(11, "SE100AA", "51.4826,-0.0077", "Greater London");
    seedPostcode(12, "SE171AA", "51.488,-0.093", "Greater London");
    const r = await near("SE1");
    expect(r.data.near).toEqual({ query: "SE1", matched: "SE1 7AA", kind: "postcode", lat_lng: "51.497,-0.11", approximate: true });
    // ...and "SE17", with no space, IS district SE17.
    expect((await near("se17")).data.near).toEqual({ query: "se17", matched: "SE17 1AA", kind: "postcode", lat_lng: "51.488,-0.093", approximate: true });
  });

  // A sector needs its space ("SE1 7" vs district "SE17"), and must stay in
  // that sector rather than district SE17, whose "SE171AA" sorts first.
  it('a sector ("SE1 7") is the first postcode of that sector, approximate', async () => {
    seedPostcode(12, "SE171AA", "51.488,-0.093", "Greater London");
    const r = await near("se1 7");
    expect(r.data.near).toEqual({ query: "se1 7", matched: "SE1 7AA", kind: "postcode", lat_lng: "51.497,-0.11", approximate: true });
  });

  // Central London's lettered sub-districts: "SW1" has no plain SW1 xxx
  // postcodes at all, only SW1A..SW1Y, so it must reach SW1A 1AA -- but a
  // digit after the outward code is a different district (W10, not W1).
  it('"SW1" and "W1" reach their lettered sub-districts, never W10', async () => {
    expect((await near("SW1")).data.near).toEqual({ query: "SW1", matched: "SW1A 1AA", kind: "postcode", lat_lng: "51.501,-0.1416", approximate: true });
    seedPostcode(13, "W100AA", "51.52,-0.21", "Greater London");
    seedPostcode(14, "W1A1AA", "51.5185,-0.1438", "Greater London");
    expect((await near("W1")).data.near.matched).toBe("W1A 1AA");
    // A sector has no sub-districts: "W1 0" must not reach W10 0AA.
    const sector = await near("W1 0");
    expect(sector.isError).toBe(true);
  });

  // "ZZ9 9ZZ Junction" is a place that prefix-matches; an unknown outward
  // code is an error that says so, never a place match.
  it.each(["ZZ9", "zz9 9"])("an unknown postcode area %j is an error, never a place", async (q) => {
    const r = await near(q);
    expect(r.isError).toBe(true);
    expect(r.message).toBe(`Give Food doesn't recognise the postcode area ${q.toUpperCase()}. Try a full postcode or the town name.`);
  });

  // The sector of "SE1 7ZZ" is "SE1 7", whose space-less prefix "SE17" is
  // also district SE17 -- and "SE171AA" sorts before "SE17AA". The length
  // pin keeps the fallback "a few streets away", not in Walworth. (Same for
  // B1/B11, BS1/BS11, E1/E16, N1/N16, G1/G11, M1/M11, L1/L11...)
  it("an unknown postcode's sector fallback stays in its own sector, not a longer district", async () => {
    seedPostcode(10, "SE171AA", "51.488,-0.093", "Greater London");
    const r = await near("SE1 7ZZ");
    expect(r.isError, r.message).toBe(false);
    expect(r.data.near.matched).toBe("SE1 7AA");
    expect(r.data.near.approximate).toBe(true);
  });

  // The county filter needs every place of a name, not the largest few:
  // production's most repeated name has 292 rows, and the lookup holds 300.
  // Powys's Upton here is the 300th largest.
  it("a county picks its place even when 299 larger places share the name", async () => {
    for (let i = 0; i < 299; i++) seedPlace(1000 + i, "Upton", `County ${i}`, 100000 - i * 100, `52.${i},-1.5`);
    seedPlace(1400, "Upton", "Powys", 50, "52.5,-3.3");
    const r = await near("Upton, Powys");
    expect(r.isError, r.message).toBe(false);
    expect(r.data.near.matched).toBe("Upton, Powys");
  });

  // A model may well pass an address: the full postcode anywhere in it is
  // the most precise thing there, whichever part it is.
  it.each(["SE1 7PB, London", "10 High Street, SE1 7PB", "Flat 2, 10 High Street, London, se17pb, UK"])(
    "a full postcode inside %j is used",
    async (q) => {
      const r = await near(q);
      expect(r.isError, r.message).toBe(false);
      expect(r.data.near).toEqual({ query: q, matched: "SE1 7PB", kind: "postcode", lat_lng: "51.4986,-0.1123" });
    },
  );

  // A place with NULL lat_lng (production has them) must be skipped, not
  // chosen because it is larger, and not crash pointOf().
  it("a place with no coordinates is skipped", async () => {
    const r = await near("Nullbury");
    expect(r.data.near).toEqual({ query: "Nullbury", matched: "Nullbury, Somewhere", kind: "place", lat_lng: "51.4,-1" });
  });

  // aac.ts's own 40-character cap: a longer name could only ever miss, which
  // would read as "no such place" rather than "too long".
  it("a 41-character name is an error saying why; 40 is searched", async () => {
    const long = await near("A".repeat(41));
    expect(long.isError).toBe(true);
    expect(long.message).toBe("Use a postcode or a town name (40 characters at most).");
    const forty = await near("A".repeat(40));
    expect(forty.isError).toBe(true);
    expect(forty.message).toBe(
      `Give Food couldn't find a place called "${"A".repeat(40)}". Try a full UK postcode or "lat,lng".`,
    );
    expect(forty.statements.some((s) => s.includes("FROM place"))).toBe(true);
  });

  it("missing, empty and non-string near are errors", async () => {
    expect((await call("find_food_banks", {})).message).toBe("near is required.");
    expect((await call("find_food_banks", { near: "" })).isError).toBe(true);
    expect((await call("find_food_banks", { near: 51 })).message).toBe("near must be a string.");
  });
});

// ===========================================================================
// PARITY WITH THE WEBSITE'S OWN SEARCHES -- run, not reasoned
// ===========================================================================

// The website's answer, asked for the same limit: the tools publish the
// website's own searches, with no filtering of their own.
describe("parity: find_food_banks vs findLocations (the /needs/ page)", () => {
  it.each([
    ["SE1 7PB", SE17PB, 10],
    ["SE1 7PB", SE17PB, 3],
    ["51.545,0.03", { lat: 51.545, lng: 0.03 }, 20],
    ["50.2632,-5.051", { lat: 50.2632, lng: -5.051 }, 20],
  ])("near %s, limit %d: same places, same order, distance = round1(distance_mi)", async (q, point, limit) => {
    const r = await ok("find_food_banks", { near: q, limit });
    const site = await findLocations(directSession(), point.lat, point.lng, limit);
    expect(r.data.places.length).toBe(site.length);
    expect(
      r.data.places.map((p: any) => [p.type, p.food_bank, p.name, p.distance_miles, p.phone, p.email]),
    ).toEqual(
      site.map((s) => [
        s.type === "organisation" ? "food_bank" : "location",
        s.foodbank_slug,
        s.type === "organisation" ? `${s.foodbank_name} Foodbank` : s.name,
        round1(s.distance_mi),
        s.phone_number,
        s.contact_email,
      ]),
    );
    expect(r.data.places.map((p: any) => p.url)).toEqual(
      site.map((s) => (s.type === "organisation" ? `${ORIGIN}/needs/at/${s.foodbank_slug}/` : `${ORIGIN}/needs/at/${s.foodbank_slug}/${s.slug}/`)),
    );
  });
});

describe("search_url", () => {
  // The link the instructions tell the model to cite must open the website's
  // own search for the same point, not a geocoding round trip or a 404.
  it("opens the /needs/ page for the same point, listing the same places", async () => {
    const r = await ok("find_food_banks", { near: "SE1 7PB", limit: 3 });
    const res = await request(r.data.search_url.slice(ORIGIN.length));
    expect(res.status).toBe(200);
    const html = await res.text();
    for (const p of r.data.places) expect(html).toContain(p.url.slice(ORIGIN.length));
  });
});

describe("parity: find_food_banks with item vs findLocationsByCategory", () => {
  it("same places and order, including the 20 km cut", async () => {
    const r = await ok("find_food_banks", { near: "SE1 7PB", item: "tinned tomatoes", limit: 20 });
    expect(r.data.item).toBe("Tinned Tomatoes");
    const site = await findLocationsByCategory(directSession(), SE17PB.lat, SE17PB.lng, "Tinned Tomatoes", 20);
    expect(r.data.places.map((p: any) => [p.food_bank, p.name, p.distance_miles])).toEqual(
      site.map((s) => [s.foodbank_slug, s.type === "organisation" ? `${s.foodbank_name} Foodbank` : s.name, round1(s.distance_mi)]),
    );
    // What that list is: lambeth (and its centre) and newham-north. St
    // Albans needs Tinned Tomatoes too but is ~33 km away; southwark has no
    // need at all.
    expect(new Set(r.data.places.map((p: any) => p.food_bank))).toEqual(new Set(["lambeth", "newham-north"]));
    expect(r.data.search_url).toBe(`${ORIGIN}/needs/?lat_lng=51.4986,-0.1123&item=Tinned%20Tomatoes`);
  });

  // The cut is distance, not St Albans being invisible to the category scan.
  it("St Albans is found from St Albans", async () => {
    const r = await ok("find_food_banks", { near: "51.75,-0.33", item: "Tinned Tomatoes" });
    expect(r.data.places.map((p: any) => p.food_bank)).toEqual(["stalbans"]);
  });

  it("nothing within 20 km is an empty list with a note, not an error", async () => {
    const r = await ok("find_food_banks", { near: "49.19,-2.11", item: "Tinned Tomatoes" });
    expect(r.data.places).toEqual([]);
    expect(r.data.note).toContain("No food bank within 20 km has Tinned Tomatoes on its latest list.");
  });

  it("an unknown item is an error listing the categories", async () => {
    const r = await call("find_food_banks", { near: "SE1 7PB", item: "Caviar" });
    expect(r.isError).toBe(true);
    expect(r.message).toBe(`Unknown item "Caviar". Use one of: ${ITEM_CATEGORIES.join(", ")}.`);
  });
});

describe("parity: find_donation_points vs findDonationpoints (the /needs/ donation points tab)", () => {
  it.each([
    ["SE1 7PB", SE17PB, 10],
    ["50.2632,-5.051", { lat: 50.2632, lng: -5.051 }, 20],
  ])("near %s, limit %d: same places, same order, same distances", async (q, point, limit) => {
    const r = await ok("find_donation_points", { near: q, limit });
    const site = await findDonationpoints(directSession(), point.lat, point.lng, limit);
    expect(r.data.places.map((p: any) => [p.type, p.food_bank, p.name, p.distance_miles])).toEqual(
      site.map((s) => [s.type === "donationpoint" ? "donation_point" : "location", s.foodbank_slug, s.name, round1(s.distance_mi)]),
    );
  });
});

// ===========================================================================
// NEEDS
// ===========================================================================

describe("needs", () => {
  const needsOf = async (slug: string) => (await ok("get_food_bank", { food_bank: slug })).data.needs;

  // needed: trimmed non-empty lines, in the food bank's own order (the
  // instructions tell the model to keep it). found: the NEED's date -- lambeth's
  // last_need is the 20th (the unpublished need), the published need the 1st.
  it("a listed need: trimmed non-empty lines in order, the excess list, found from the need", async () => {
    expect(await needsOf("lambeth")).toEqual({
      status: "listed",
      needed: ["Tinned Tomatoes", "UHT Milk", "Pasta", "Tea Bags"],
      not_needed: ["Baked Beans", "Cereal"],
      found: "2026-12-01",
    });
  });

  // The three keyword sentinels are contract (0001_core.sql). Each has an
  // excess list seeded, which must not appear beside a non-list.
  it.each([
    ["nothingfb", "nothing"],
    ["unknownfb", "unknown"],
    ["facebookfb", "see_facebook"],
  ])("%s's sentinel maps to %s, with no lists", async (slug, status) => {
    expect(await needsOf(slug)).toEqual({ status, needed: [], not_needed: [], found: "2026-12-01" });
  });

  // A food bank with no published need is ordinary admin state (github
  // #13), and must not throw.
  it("no published need is unknown with found null", async () => {
    expect(await needsOf("southwark")).toEqual({ status: "unknown", needed: [], not_needed: [], found: null });
  });

  it("the search's food_banks map carries the same needs as get_food_bank", async () => {
    const r = await ok("find_food_banks", { near: "SE1 7PB", limit: 20 });
    for (const slug of ["lambeth", "southwark", "nothingfb", "unknownfb", "facebookfb"]) {
      expect(r.data.food_banks[slug].needs, slug).toEqual(await needsOf(slug));
    }
    const d = await ok("find_donation_points", { near: "SE1 7PB" });
    expect(d.data.food_banks.lambeth.needs).toEqual(await needsOf("lambeth"));
  });
});

// ===========================================================================
// get_food_bank: RESOLUTION
// ===========================================================================

describe("get_food_bank resolution", () => {
  it.each([
    "lambeth",
    "LAMBETH",
    "https://www.givefood.org.uk/needs/at/lambeth/",
    "https://www.givefood.org.uk/cy/needs/at/lambeth/locations/?x=1",
    "givefood.org.uk/md/needs/at/lambeth/",
  ])("%j resolves directly", async (input) => {
    const r = await ok("get_food_bank", { food_bank: input });
    expect(r.data.slug).toBe("lambeth");
    expect(r.data).not.toHaveProperty("redirected_from");
    expect(r.data).not.toHaveProperty("matched_by_name");
  });

  // The website 301s an old slug (middleware/slugRedirect.ts); the tool must
  // follow it too, and say so.
  it("an old slug resolves to the renamed food bank with redirected_from", async () => {
    const r = await ok("get_food_bank", { food_bank: "lambeth-old" });
    expect(r.data.slug).toBe("lambeth");
    expect(r.data.redirected_from).toBe("lambeth-old");
    const link = await ok("get_food_bank", { food_bank: "https://www.givefood.org.uk/needs/at/lambeth-old/" });
    expect(link.data.redirected_from).toBe("lambeth-old");
  });

  it.each([
    ["Lambeth Foodbank", "lambeth"],
    ["lambeth food bank", "lambeth"],
    ["Bath Foodbank", "bath"],
    ["Glasgow North East Foodbank", "glasgow-ne"],
    ["Newham North", "newham-north"],
  ])("the name %j resolves to %s with matched_by_name", async (input, slug) => {
    const r = await ok("get_food_bank", { food_bank: input });
    expect(r.data.slug).toBe(slug);
    expect(r.data.matched_by_name).toBe(true);
  });

  it("an ambiguous name is an error listing every candidate with its slug", async () => {
    const r = await call("get_food_bank", { food_bank: "Newham" });
    expect(r.isError).toBe(true);
    expect(r.message).toBe(
      'More than one food bank matches "Newham": Newham North Foodbank (newham-north), Newham South Foodbank (newham-south). Call get_food_bank with one slug.',
    );
  });

  // More than ten matches is too many to list, but it is not "not found":
  // the model is told how many matched and to give more of the name.
  it("more than ten name matches is an error saying how many, and to give more of the name", async () => {
    for (let i = 0; i < 11; i++) seedFoodbank(300 + i, `northfield-${i}`, `Northfield ${String.fromCharCode(65 + i)}`, 52 + i / 100, -1.9);
    const r = await call("get_food_bank", { food_bank: "Northfield" });
    expect(r.isError).toBe(true);
    expect(r.message).toBe('11 food banks match "Northfield". Give more of the name, or use find_food_banks with a postcode or town.');
  });

  // ...and exactly ten is still listed in full (the boundary).
  it("exactly ten name matches are all listed with their slugs", async () => {
    for (let i = 0; i < 10; i++) seedFoodbank(300 + i, `northfield-${i}`, `Northfield ${String.fromCharCode(65 + i)}`, 52 + i / 100, -1.9);
    const r = await call("get_food_bank", { food_bank: "Northfield" });
    expect(r.isError).toBe(true);
    expect(r.message).toMatch(/^More than one food bank matches "Northfield": Northfield A Foodbank \(northfield-0\), .*Northfield J Foodbank \(northfield-9\)\. Call get_food_bank with one slug\.$/);
  });

  it("an unknown food bank is an error saying why it may be missing and pointing at find_food_banks", async () => {
    const r = await call("get_food_bank", { food_bank: "Atlantis" });
    expect(r.isError).toBe(true);
    expect(r.message).toBe(
      'No food bank found for "Atlantis". It may be spelled differently, have been renamed or have closed. Use find_food_banks with a postcode or town to find the food banks there.',
    );
  });

  // The website applies slug redirects BEFORE the slug itself
  // (middleware/slugRedirect.ts), so a renamed food bank whose old row is
  // still there leads to its successor. Looking the slug up first would hand
  // the model the predecessor instead.
  it("a redirect wins over a food bank still holding the old slug", async () => {
    seedFoodbank(40, "lambeth-was", "Lambeth Was", 51.5, -0.11);
    insert("slugredirect", { id: 2, old_slug: "lambeth-was", new_slug: "lambeth", created: CREATED, modified: CREATED });
    const r = await ok("get_food_bank", { food_bank: "lambeth-was" });
    expect(r.data.slug).toBe("lambeth");
    expect(r.data.redirected_from).toBe("lambeth-was");
  });

  // Chains exist in production (vauxhall -> lambeth-south-croydon ->
  // lambeth-croydon on 2026-11-28; the site walks them as successive 301s).
  // redirected_from is the slug the model asked for, not a middle hop.
  // Five hops (hop-a, -b, -c, -d, lambeth-old, lambeth) is the most followed.
  it("a chain of redirects is followed to its end; redirected_from is the original slug", async () => {
    insert("slugredirect", { id: 2, old_slug: "hop-a", new_slug: "hop-b", created: CREATED, modified: CREATED });
    insert("slugredirect", { id: 3, old_slug: "hop-b", new_slug: "hop-c", created: CREATED, modified: CREATED });
    insert("slugredirect", { id: 4, old_slug: "hop-c", new_slug: "hop-d", created: CREATED, modified: CREATED });
    insert("slugredirect", { id: 5, old_slug: "hop-d", new_slug: "lambeth-old", created: CREATED, modified: CREATED });
    const r = await ok("get_food_bank", { food_bank: "hop-a" });
    expect(r.data.slug).toBe("lambeth");
    expect(r.data.redirected_from).toBe("hop-a");
  });

  // A redirect can point at a location path; its food bank is the first
  // segment, not a slug with a "/" in it that matches nothing.
  it('a redirect to a location path ("lambeth/lambeth-centre") resolves to its food bank', async () => {
    insert("slugredirect", { id: 2, old_slug: "kennington-centre", new_slug: "lambeth/lambeth-centre", created: CREATED, modified: CREATED });
    const r = await ok("get_food_bank", { food_bank: "kennington-centre" });
    expect(r.data.slug).toBe("lambeth");
    expect(r.data.redirected_from).toBe("kennington-centre");
  });

  // A cycle in the admin's redirects must end (five hops), as an error the
  // model can read -- not a hung request.
  it("a redirect cycle stops after a few hops and is an ordinary not-found", async () => {
    insert("slugredirect", { id: 2, old_slug: "loop-x", new_slug: "loop-y", created: CREATED, modified: CREATED });
    insert("slugredirect", { id: 3, old_slug: "loop-y", new_slug: "loop-x", created: CREATED, modified: CREATED });
    const r = await call("get_food_bank", { food_bank: "loop-x" });
    expect(r.isError).toBe(true);
    expect(r.message).toMatch(/^No food bank found for "loop-x"\./);
  });

  // A redirect whose target has no food bank (deleted since) falls back to
  // the slug itself.
  it("a redirect to a missing food bank falls back to the slug's own food bank", async () => {
    insert("slugredirect", { id: 2, old_slug: "southwark", new_slug: "gone-away", created: CREATED, modified: CREATED });
    const r = await ok("get_food_bank", { food_bank: "southwark" });
    expect(r.data.slug).toBe("southwark");
    expect(r.data).not.toHaveProperty("redirected_from");
  });
});

// ===========================================================================
// SHAPING
// ===========================================================================

describe("shaping", () => {
  it("find_food_banks: a location's URL, phone fallback, administrative_address, food_banks once each", async () => {
    const r = await ok("find_food_banks", { near: "SE1 7PB", limit: 20 });
    const places = r.data.places as Array<Record<string, any>>;
    const centre = places.find((p) => p.type === "location" && p.food_bank === "lambeth")!;
    expect(centre).toEqual({
      type: "location",
      name: "Lambeth Centre",
      food_bank: "lambeth",
      address: "Lambeth Centre\r\nTown",
      postcode: "SE1 2BB",
      administrative_address: false,
      distance_miles: centre.distance_miles,
      // No phone or email of its own: the parent's.
      phone: "020 7000 0001",
      email: "info@lambeth.example",
      url: `${ORIGIN}/needs/at/lambeth/lambeth-centre/`,
    });
    expect(places.find((p) => p.food_bank === "southwark")!.administrative_address).toBe(true);
    expect(places.find((p) => p.type === "food_bank" && p.food_bank === "lambeth")!.administrative_address).toBe(false);

    // Each food bank once, and exactly the ones the places name.
    const named = new Set(places.map((p) => p.food_bank));
    expect(Object.keys(r.data.food_banks).sort()).toEqual([...named].sort());
    expect(places.filter((p) => p.food_bank === "lambeth").length).toBe(2);
    expect(r.data.food_banks.lambeth).toEqual({
      name: "Lambeth Foodbank",
      network: "Trussell",
      phone: "020 7000 0001",
      email: "info@lambeth.example",
      website: "https://lambeth.example/?ref=givefood.org.uk",
      shopping_list_url: "https://lambeth.example/list/",
      facebook_url: "https://www.facebook.com/LambethFB",
      needs: r.data.food_banks.lambeth.needs,
      url: `${ORIGIN}/needs/at/lambeth/`,
    });
    expect(r.data.search_url).toBe(`${ORIGIN}/needs/?lat_lng=51.4986,-0.1123`);
    expect(r.data.attribution).toBe("Give Food (https://www.givefood.org.uk), a UK charity");
    expect(r.data.item).toBeNull();
  });

  // Note on the comparison: the stored apostrophe is U+0027, and so is the
  // one in the argument; "sainsburys" without one must match too.
  it.each(["sainsburys", "Sainsbury's", "SAINSBURY"])("company %j matches Sainsbury's and nothing else", async (company) => {
    const r = await ok("find_donation_points", { near: "SE1 7PB", company });
    expect(r.data.places.map((p: any) => p.name)).toEqual(["Sainsbury's Kennington"]);
    expect(r.data.company).toBe(company);
  });

  // A model names a chain the way people do, which is often not how Give
  // Food stores it: "Co-operative" for "Co-op" (811 open donation points on
  // 2026-11-28), "Sainsbury's Local" for "Sainsbury's", "and" for "&". So the
  // match goes either way round -- but a stored company under three
  // characters ("Co") is too short to be a prefix of anything meaningful, and
  // a place with no company (Lambeth Centre, a location, is in every scan
  // here) never matches.
  it.each([
    ["Co-operative", ["Co-op Walworth"]],
    ["co-op", ["Co-op Walworth"]],
    ["Marks and Spencer", ["M&S Waterloo"]],
    ["marks & spencer", ["M&S Waterloo"]],
    ["Sainsbury's Local", ["Sainsbury's Kennington"]],
  ])("company %j matches %j, either way round", async (company, names) => {
    seedDonationPoint(30, 1, "coop-walworth", "Co-op Walworth", 51.495, -0.1, { company: "Co-op" });
    seedDonationPoint(31, 1, "ms-waterloo", "M&S Waterloo", 51.503, -0.113, { company: "Marks & Spencer" });
    seedDonationPoint(32, 1, "co-stall", "Co Stall", 51.497, -0.111, { company: "Co" });
    const r = await ok("find_donation_points", { near: "SE1 7PB", company });
    expect(r.data.places.map((p: any) => p.name)).toEqual(names);
  });

  // shopping_list_url is required in the admin form, so 436 open food banks
  // typed their homepage into it. "Here is their shopping list" linking to a
  // homepage misleads, so it is null when it is the website, compared without
  // case or trailing slashes -- in every tool that publishes it.
  it("shopping_list_url is null in all three tools when it is just the website, ignoring case and trailing slashes", async () => {
    db.prepare("UPDATE foodbank SET url = 'https://southwark.example/', shopping_list_url = ' HTTPS://Southwark.Example// ' WHERE slug = 'southwark'").run();
    const found = await ok("find_food_banks", { near: "SE1 7PB", limit: 20 });
    expect(found.data.food_banks.southwark.shopping_list_url).toBeNull();
    expect(found.data.food_banks.southwark.website).toBe("https://southwark.example/?ref=givefood.org.uk");
    const donate = await ok("find_donation_points", { near: "SE1 7PB", company: "Tesco" });
    expect(donate.data.food_banks.southwark.shopping_list_url).toBeNull();
    expect((await ok("get_food_bank", { food_bank: "southwark" })).data.shopping_list_url).toBeNull();
    // A real list page on the same site is kept, as lambeth's is.
    expect(found.data.food_banks.lambeth.shopping_list_url).toBe("https://lambeth.example/list/");
    // And an empty one is null, not "".
    db.prepare("UPDATE foodbank SET shopping_list_url = '' WHERE slug = 'lambeth'").run();
    expect((await ok("get_food_bank", { food_bank: "lambeth" })).data.shopping_list_url).toBeNull();
  });

  it("a company with no donation point near is an empty list with a note", async () => {
    const r = await ok("find_donation_points", { near: "SE1 7PB", company: "Waitrose" });
    expect(r.data.places).toEqual([]);
    expect(r.data.note).toBe("None of the 50 donation points nearest SE1 7PB is a Waitrose.");
    expect((await call("find_donation_points", { near: "SE1 7PB", company: "'!" })).isError).toBe(true);
  });

  it("a donation point at the fixed clock: hours as lines, open_now, England's bank holidays, notes blank -> null", async () => {
    const r = await ok("find_donation_points", { near: "SE1 7PB", company: "Sainsbury's" });
    expect(r.data.places[0]).toEqual({
      type: "donation_point",
      name: "Sainsbury's Kennington",
      company: "Sainsbury's",
      food_bank: "lambeth",
      address: "Sainsbury's Kennington\r\nTown",
      postcode: "SE1 3CC",
      distance_miles: r.data.places[0].distance_miles,
      opening_hours: HOURS,
      // Wednesday 10:00 London, open 9-5.
      open_now: true,
      bank_holidays: [
        { date: "2026-12-25", title: "Christmas Day" },
        { date: "2026-12-28", title: "Boxing Day" },
      ],
      in_store_only: true,
      wheelchair_accessible: true,
      phone: "020 7111 2222",
      notes: null,
      url: `${ORIGIN}/needs/at/lambeth/donationpoint/sainsburys-kennington/`,
    });
    expect(r.data.checked_at).toBe("2026-12-23T10:00:00.000Z");
    expect(r.data.food_banks).toEqual({
      lambeth: {
        name: "Lambeth Foodbank",
        needs: r.data.food_banks.lambeth.needs,
        // A donor deciding what to bring may need the food bank's own site.
        website: "https://lambeth.example/?ref=givefood.org.uk",
        shopping_list_url: "https://lambeth.example/list/",
        facebook_url: "https://www.facebook.com/LambethFB",
        url: `${ORIGIN}/needs/at/lambeth/`,
      },
    });
  });

  it("open_now follows the clock: Sunday (Closed) is false; no hours is null", async () => {
    vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));
    const sunday = await ok("find_donation_points", { near: "SE1 7PB", company: "sainsburys" });
    expect(sunday.data.places[0].open_now).toBe(false);
    const all = await ok("find_donation_points", { near: "SE1 7PB" });
    const vauxhall = all.data.places.find((p: any) => p.name === "Tesco Vauxhall");
    expect(vauxhall.opening_hours).toBeNull();
    expect(vauxhall.open_now).toBeNull();
    expect(vauxhall.notes).toBe("Collection trolley by the tills");
  });

  // bank_holidays reads the donation point's own country: on Saturday 28
  // November, St Andrew's Day (Monday 30th) is a Scottish holiday only.
  it("bank_holidays are the donation point's country's", async () => {
    vi.setSystemTime(new Date("2026-11-28T12:00:00Z"));
    const glasgow = await ok("find_donation_points", { near: "55.88,-4.23", limit: 1 });
    expect(glasgow.data.places[0].name).toBe("Tesco Springburn");
    expect(glasgow.data.places[0].bank_holidays).toEqual([{ date: "2026-11-30", title: "St Andrew’s Day" }]);
    const london = await ok("find_donation_points", { near: "SE1 7PB", company: "sainsburys" });
    expect(london.data.places[0].bank_holidays).toEqual([]);
  });

  it("find_donation_points: a location that takes donations, phone falling back to the parent's", async () => {
    const r = await ok("find_donation_points", { near: "SE1 7PB" });
    expect(r.data.places.find((p: any) => p.type === "location")).toEqual({
      type: "location",
      name: "Lambeth Centre",
      company: null,
      food_bank: "lambeth",
      address: "Lambeth Centre\r\nTown",
      postcode: "SE1 2BB",
      distance_miles: expect.any(Number),
      opening_hours: null,
      open_now: null,
      bank_holidays: [],
      in_store_only: null,
      wheelchair_accessible: null,
      phone: "020 7000 0001",
      notes: null,
      url: `${ORIGIN}/needs/at/lambeth/lambeth-centre/`,
    });
  });

  // The whole body, so a field that quietly starts reading another column, or
  // a row spread into the result, shows up here by name.
  it("get_food_bank: the whole body for an English food bank", async () => {
    const r = await ok("get_food_bank", { food_bank: "lambeth" });
    expect(r.data).toEqual({
      slug: "lambeth",
      name: "Lambeth Foodbank",
      alt_name: "Banc Bwyd Lambeth",
      url: `${ORIGIN}/needs/at/lambeth/`,
      website: "https://lambeth.example/?ref=givefood.org.uk",
      shopping_list_url: "https://lambeth.example/list/",
      facebook_url: "https://www.facebook.com/LambethFB",
      phone: "020 7000 0001",
      secondary_phone: "020 7999 0001",
      email: "info@lambeth.example",
      address: "1 High Street\r\nTown",
      postcode: "SE1 1AA",
      country: "England",
      lat_lng: "51.499,-0.115",
      administrative_address: false,
      delivery_address: "Unit 4, Depot Lane\r\nSE1 9ZZ",
      network: "Trussell",
      charity: {
        number: "1100001",
        name: "Lambeth Foodbank Trust",
        register_url: "https://register-of-charities.charitycommission.gov.uk/charity-details/?regid=1100001&subid=0",
        url: `${ORIGIN}/needs/at/lambeth/charity/`,
      },
      constituency: {
        name: "Vauxhall and Camberwell Green",
        mp: "Florence Eshalomi",
        mp_party: "Labour",
        url: `${ORIGIN}/needs/in/constituency/vauxhall-and-camberwell-green/`,
      },
      needs: {
        status: "listed",
        needed: ["Tinned Tomatoes", "UHT Milk", "Pasta", "Tea Bags"],
        not_needed: ["Baked Beans", "Cereal"],
        found: "2026-12-01",
      },
      locations: [
        {
          name: "Lambeth Centre",
          address: "Lambeth Centre\r\nTown",
          postcode: "SE1 2BB",
          phone: "020 7000 0001",
          email: "info@lambeth.example",
          accepts_donations: true,
          url: `${ORIGIN}/needs/at/lambeth/lambeth-centre/`,
        },
      ],
      locations_total: 1,
      donation_points: [
        {
          name: "Sainsbury's Kennington",
          company: "Sainsbury's",
          address: "Sainsbury's Kennington\r\nTown",
          postcode: "SE1 3CC",
          opening_hours: HOURS,
          open_now: true,
          in_store_only: true,
          wheelchair_accessible: true,
          phone: "020 7111 2222",
          notes: null,
          url: `${ORIGIN}/needs/at/lambeth/donationpoint/sainsburys-kennington/`,
        },
      ],
      donation_points_total: 1,
      links: {
        locations: `${ORIGIN}/needs/at/lambeth/locations/`,
        donation_points: `${ORIGIN}/needs/at/lambeth/donationpoints/`,
        nearby: `${ORIGIN}/needs/at/lambeth/nearby/`,
      },
      attribution: "Give Food (https://www.givefood.org.uk), a UK charity",
    });
  });

  it("charity links: Scotland and Northern Ireland from charityRegisterUrl; Jersey has neither", async () => {
    const glasgow = (await ok("get_food_bank", { food_bank: "glasgow-ne" })).data;
    expect(glasgow.charity).toEqual({
      number: "SC012345",
      name: "Glasgow NE Foodbank",
      register_url: charityRegisterUrl("SC012345", "Scotland"),
      url: `${ORIGIN}/needs/at/glasgow-ne/charity/`,
    });
    expect(glasgow.charity.register_url).toBe("https://www.oscr.org.uk/about-charities/search-the-register/charity-details?number=SC012345");
    const belfast = (await ok("get_food_bank", { food_bank: "belfast" })).data;
    expect(belfast.charity.register_url).toBe(charityRegisterUrl("NIC100123", "Northern Ireland"));
    expect(belfast.charity.register_url).toBe("https://www.charitycommissionni.org.uk/charity-search/charity-details-page/?regId=100123");
    // The site's charity page 404s outside the four UK countries (github #83).
    const jersey = (await ok("get_food_bank", { food_bank: "jersey" })).data;
    expect(jersey.charity).toEqual({ number: "JY0123", name: "Jersey Food Bank", register_url: null, url: null });
    expect(jersey.constituency).toBeNull();
    // No charity number at all is null, not an object of nulls.
    expect((await ok("get_food_bank", { food_bank: "southwark" })).data.charity).toBeNull();
  });
});

// ===========================================================================
// get_most_requested_items
// ===========================================================================

// The dashboard page's own numbers, read off its HTML.
function dashboardNumbers(html: string): { items: number; foodbanks: number; rows: Array<[string, number]> } {
  const found = /Found (\d+) items from (\d+) (?:Trussell )?food bank organisations/.exec(html)!;
  const rows = [...html.matchAll(/<tr>\s*<td>([^<]*)<\/td>\s*<td>(\d+)<\/td>\s*<\/tr>/g)].map(
    (m): [string, number] => [m[1]!.replace(/&#39;/g, "'").replace(/&amp;/g, "&"), Number(m[2])],
  );
  return { items: Number(found[1]), foodbanks: Number(found[2]), rows };
}

// What the tool publishes, computed from countMostRequestedItems' raw rows
// the way the tool is meant to: lines that differ only in surrounding spaces
// are one item (counts summed), blank lines are not items, and the order is
// by merged count, ties in first-seen order. Written out here rather than
// imported, so a change to the tool's merge has to agree with this one.
function mergedItems(rows: Array<{ item: string; count: number }>): Array<{ item: string; food_banks: number }> {
  const merged = new Map<string, number>();
  for (const { item, count } of rows) {
    const name = item.trim();
    if (name !== "") merged.set(name, (merged.get(name) ?? 0) + count);
  }
  return [...merged].map(([item, food_banks]) => ({ item, food_banks })).sort((a, b) => b.food_banks - a.food_banks);
}

describe("get_most_requested_items", () => {
  it.each([
    [30, "all", "/dashboard/most-requested-items/"],
    [60, "all", "/dashboard/most-requested-items/"],
    [30, "Trussell", "/dashboard/trusselltrust/most-requested-items/"],
  ] as const)("days %d, network %s: the same count as countMostRequestedItems and the dashboard page, merged", async (days, network, page) => {
    const r = await ok("get_most_requested_items", { days, network });
    const counted = await countMostRequestedItems(directSession(), days, network === "Trussell", NOW);
    expect(r.data.food_banks_counted).toBe(counted.numberFoodbanks);
    // The page counts each raw line; the tool merges whitespace variants and
    // drops the blank "item" a list's blank lines produce. Equal after that
    // merge, not row for row.
    expect(r.data.items).toEqual(mergedItems(counted.itemsSorted));

    const html = await (await request(`${page}?days=${days}`)).text();
    const shown = dashboardNumbers(html);
    expect(shown.foodbanks).toBe(r.data.food_banks_counted);
    // The page prints each raw item (HTML collapses the spaces), so its rows
    // merge to the tool's list too.
    expect(mergedItems(shown.rows.map(([item, count]) => ({ item, count })))).toEqual(r.data.items);
    expect(r.data.url).toBe(`${ORIGIN}${page}?days=${days}`);
  });

  // Pinned so the comparisons above are known to be comparing something --
  // and that the seed really has a whitespace variant and a blank line for
  // the merge to act on.
  it("what the seed counts to at 30 days", async () => {
    const r = await ok("get_most_requested_items", {});
    expect(r.data.days).toBe(30);
    expect(r.data.network).toBe("all");
    // lambeth, the three sentinels, newham-north, glasgow-ne, truro. Not
    // stalbans (1 November) and not the food banks with no need.
    expect(r.data.food_banks_counted).toBe(7);
    // Lambeth's list says "   Pasta  " and Truro's "Pasta": two raw rows of
    // 1 on the page, ONE item of 2 here -- not two rows that both read
    // "Pasta", which a model would read as a duplicate or add up wrongly.
    const counted = await countMostRequestedItems(directSession(), 30, false, NOW);
    expect(counted.itemsSorted.filter((i) => i.item.trim() === "Pasta")).toHaveLength(2);
    expect(counted.itemsSorted.some((i) => i.item.trim() === "")).toBe(true);
    expect(r.data.items.filter((i: { item: string }) => i.item === "Pasta")).toEqual([{ item: "Pasta", food_banks: 2 }]);
    // Pasta is the only item on two lists; everything else is on one.
    expect(r.data.items[0]).toEqual({ item: "Pasta", food_banks: 2 });
    expect(r.data.items.slice(1).every((i: { food_banks: number }) => i.food_banks === 1)).toBe(true);
    expect(r.data.items.some((i: { item: string }) => i.item.trim() === "" || i.item !== i.item.trim())).toBe(false);
    expect(r.text).not.toContain("Sugar");
    const sixty = await ok("get_most_requested_items", { days: 60 });
    expect(sixty.data.items).toContainEqual({ item: "Sugar", food_banks: 1 });
    // St Albans' Tinned Tomatoes joins Lambeth's at 60 days, level with Pasta
    // and ahead of it on the tie (first seen).
    expect(sixty.data.items[0]).toEqual({ item: "Tinned Tomatoes", food_banks: 2 });
    const limited = await ok("get_most_requested_items", { limit: 2 });
    expect(limited.data.items).toHaveLength(2);
  });

  // The sort comes AFTER the merge: three whitespace variants of "Rice" are
  // three rows of 1 on the page, level with every other row and seen last,
  // but one item of 3 -- the most requested -- here. Sorting before merging would leave it
  // wherever its first variant happened to fall.
  it("merged items are sorted by their merged count", async () => {
    seedFoodbankWithNeed(60, "rice-a", "Rice A", 53, -2, "  Rice");
    seedFoodbankWithNeed(61, "rice-b", "Rice B", 53.1, -2, "Rice  \n\n");
    const r = await ok("get_most_requested_items", {});
    expect(r.data.items[0]).toEqual({ item: "Rice", food_banks: 3 });
    const counted = await countMostRequestedItems(directSession(), 30, false, NOW);
    expect(Math.max(...counted.itemsSorted.filter((i) => i.item.trim() !== "").map((i) => i.count))).toBe(1);
    expect(counted.itemsSorted.filter((i) => i.item.trim() === "Rice").map((i) => i.count)).toEqual([1, 1, 1]);
  });

  it.each([8, 0, -30, "abc", 3650])("days %j is an error", async (days) => {
    const r = await call("get_most_requested_items", { days });
    expect(r.isError).toBe(true);
    expect(r.message).toBe("days must be one of 7, 30, 60, 90, 120, 365.");
  });

  it("an unknown network is an error", async () => {
    const r = await call("get_most_requested_items", { network: "IFAN" });
    expect(r.isError).toBe(true);
    expect(r.message).toBe('network must be "all" or "Trussell".');
  });
});

// ===========================================================================
// CANARY
// ===========================================================================

describe("canary", () => {
  // Every tool, by every resolution path, against the food bank whose rows
  // carry an unpublished need and every admin-only column. afterAll sweeps
  // every other body in the file as well.
  it("no response contains PRIVATE", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [
      ["find_food_banks", { near: "SE1 7PB", limit: 20 }],
      ["find_food_banks", { near: "SE1 7ZZ" }],
      ["find_food_banks", { near: "51.4986,-0.1123", item: "Tinned Tomatoes", limit: 20 }],
      ["find_donation_points", { near: "SE1 7PB", limit: 20 }],
      ["find_donation_points", { near: "SE1 7PB", company: "Sainsbury's" }],
      ["get_food_bank", { food_bank: "lambeth" }],
      ["get_food_bank", { food_bank: "lambeth-old" }],
      ["get_food_bank", { food_bank: "Lambeth Foodbank" }],
      ["get_food_bank", { food_bank: "https://www.givefood.org.uk/needs/at/lambeth/" }],
      ["get_food_bank", { food_bank: "southwark" }],
      ["get_most_requested_items", { days: 365 }],
      ["get_most_requested_items", { network: "Trussell" }],
    ];
    for (const [name, args] of calls) {
      const r = await call(name, args);
      expect(r.isError, `${name} ${JSON.stringify(args)}: ${r.message}`).toBe(false);
      expect(r.text, `${name} ${JSON.stringify(args)}`).not.toContain("PRIVATE");
    }
    // And the canaries really are in the rows those calls read -- otherwise
    // this test proves nothing.
    expect(db.prepare("SELECT notification_email, delivery_phone_number, notes FROM foodbank WHERE slug = 'lambeth'").get()).toEqual({
      notification_email: "PRIVATE-1@x",
      delivery_phone_number: "PRIVATE-0",
      notes: "PRIVATE-notes",
    });
    expect((db.prepare("SELECT COUNT(*) AS n FROM foodbankchange WHERE change_text = 'PRIVATE-unpub'").get() as { n: number }).n).toBe(1);
  });
});

// ===========================================================================
// BOUNDS AND COST
// ===========================================================================

describe("bounds", () => {
  // Clamped, never rejected (routes/mcp.ts's intArg).
  it("limit 99 is 20 places; limit 0 is 1; a numeric string is read; junk is the default", async () => {
    expect((await ok("find_food_banks", { near: "50.2632,-5.051", limit: 99 })).data.places).toHaveLength(20);
    expect((await ok("find_donation_points", { near: "50.2632,-5.051", limit: 99 })).data.places).toHaveLength(20);
    expect((await ok("find_food_banks", { near: "50.2632,-5.051", limit: 0 })).data.places).toHaveLength(1);
    expect((await ok("find_food_banks", { near: "50.2632,-5.051", limit: "3" })).data.places).toHaveLength(3);
    expect((await ok("find_food_banks", { near: "50.2632,-5.051", limit: "lots" })).data.places).toHaveLength(10);
  });

  it("60 donation points: 50 listed, donation_points_total 60; 25 locations all listed", async () => {
    const r = await ok("get_food_bank", { food_bank: "truro" });
    expect(r.data.donation_points).toHaveLength(50);
    expect(r.data.donation_points_total).toBe(60);
    // Name-sorted (getLocationsAndDonationPointsByFoodbankId), so the 50 are
    // the first 50 by name.
    expect(r.data.donation_points[49].name).toBe("Truro Donation Point 49");
    expect(r.data.locations).toHaveLength(25);
    expect(r.data.locations_total).toBe(25);
    expect(r.text.length).toBeLessThan(60_000);
  });

  // D1 round trips are the whole cost of these tools. Ceilings from the
  // prepared-statement log, the call log and the wave count, as measured
  // (re-measured 2026-11-28 after the redirect and place-lookup changes):
  // a change that adds a read or serialises two independent ones fails here.
  it.each([
    ["find_food_banks by postcode", "find_food_banks", { near: "SE1 7PB" }, 8, 8, 4],
    ["find_food_banks by approximate postcode", "find_food_banks", { near: "SE1 7ZZ" }, 9, 9, 5],
    ["find_food_banks by point", "find_food_banks", { near: "51.5,-0.1" }, 7, 7, 3],
    ["find_food_banks by place", "find_food_banks", { near: "Newport" }, 8, 8, 4],
    ["find_food_banks with item", "find_food_banks", { near: "SE1 7PB", item: "Tinned Tomatoes" }, 7, 7, 3],
    ["find_donation_points", "find_donation_points", { near: "SE1 7PB" }, 7, 7, 4],
    // get_food_bank reads the redirect map on every call (redirects come
    // before the slug, as on the website), in the SAME wave as the direct
    // slug lookup: one more statement and D1 call than a slug-only lookup,
    // but no extra wait. By name, the names list is a wave of its own
    // after that one.
    ["get_food_bank by slug", "get_food_bank", { food_bank: "lambeth" }, 5, 3, 2],
    ["get_food_bank by old slug", "get_food_bank", { food_bank: "lambeth-old" }, 7, 4, 3],
    ["get_food_bank by name", "get_food_bank", { food_bank: "Lambeth Foodbank" }, 6, 4, 4],
    ["get_most_requested_items", "get_most_requested_items", {}, 1, 1, 1],
  ] as const)("%s (%s %j): at most %d statements, %d D1 calls, %d sequential waits", async (_label, name, args, statements, trips, waits) => {
    const r = await ok(name, args as Record<string, unknown>);
    expect(r.statements.length, r.statements.join("\n")).toBeLessThanOrEqual(statements);
    expect(r.trips).toBeLessThanOrEqual(trips);
    expect(r.waits).toBeLessThanOrEqual(waits);
  });

  // The hydration IN (...) lists stay far under D1's 100 bound parameters.
  it("no statement binds more than 25 ids", async () => {
    await ok("find_food_banks", { near: "50.2632,-5.051", limit: 20 });
    for (const sql of prepared) expect((sql.match(/\?/g) ?? []).length).toBeLessThanOrEqual(25);
    await ok("find_donation_points", { near: "50.2632,-5.051", company: "nothing-here" });
    for (const sql of prepared) expect((sql.match(/\?/g) ?? []).length).toBeLessThanOrEqual(50);
  });
});

// ===========================================================================
// FAILURE
// ===========================================================================

describe("failure", () => {
  // A D1 outage must reach the model as a tool result it can relay and retry,
  // at HTTP 200 JSON -- never the site's HTML 500 page, which no client reads.
  it("an env whose DB.withSession throws gives an isError result at 200 application/json", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = {
      ...env(),
      DB: {
        withSession: () => {
          throw new Error("D1_ERROR: PRIVATE-internal-detail");
        },
      },
    } as unknown as AppEnv["Bindings"];
    for (const [name, args] of [
      ["find_food_banks", { near: "SE1 7PB" }],
      ["find_donation_points", { near: "SE1 7PB" }],
      ["get_food_bank", { food_bank: "lambeth" }],
      ["get_most_requested_items", {}],
    ] as const) {
      const r = await call(name, args, broken);
      expect(r.res.status).toBe(200);
      expect(r.res.headers.get("Content-Type")).toBe("application/json");
      expect(r.isError).toBe(true);
      expect(r.message).toBe(TOOL_FAILURE_TEXT);
      expect(r.text).not.toContain("D1_ERROR");
    }
    expect(errors).toHaveBeenCalled();
  });

  // A query that throws mid-tool (not at session creation) is the same.
  it("a statement that throws mid-tool is the same isError result", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const flaky = {
      ...env(),
      DB: {
        withSession: () => {
          const session = d1Session(db, prepared, roundTrips);
          return {
            ...session,
            batch: async () => {
              throw new Error("D1_ERROR: network connection lost");
            },
            prepare: session.prepare,
            getBookmark: session.getBookmark,
          };
        },
      },
    } as unknown as AppEnv["Bindings"];
    const r = await call("get_food_bank", { food_bank: "lambeth" }, flaky);
    expect(r.res.status).toBe(200);
    expect(r.isError).toBe(true);
    expect(r.message).toBe(TOOL_FAILURE_TEXT);
  });
});

// ===========================================================================
// FIVEBAR -- each tool call as a server event (lib/fivebar.ts)
// ===========================================================================

describe("counting tool calls on fivebar", () => {
  interface Sent {
    url: string;
    headers: Record<string, string>;
    body: Record<string, any>;
  }

  // One tools/call through the real router, with fetch swapped for a recorder
  // just for it (the file's canary goes back afterwards, so every other test
  // still proves no tool fetches anything), and waitUntil's promises awaited
  // so a send that would have happened has.
  async function callCounted(
    name: string,
    args: Record<string, unknown>,
    opts: { token?: string | null; headers?: Record<string, string>; modernClient?: string } = {},
  ): Promise<{ sent: Sent[]; waited: number; body: any }> {
    const sent: Sent[] = [];
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    const e = { ...env(), ...(opts.token === null ? {} : { FIVEBAR_TOKEN: opts.token ?? "not-a-real-fivebar-token" }) } as AppEnv["Bindings"];
    const id = rpcId++;
    let init: RequestInit;
    if (opts.modernClient !== undefined) {
      const meta = {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: opts.modernClient, version: "1" },
      };
      init = {
        method: "POST",
        headers: { ...jsonHeaders, "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": name, ...opts.headers },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, _meta: meta } }),
      };
    } else {
      init = {
        method: "POST",
        headers: { ...jsonHeaders, "MCP-Protocol-Version": "2025-11-25", ...opts.headers },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
      };
    }
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, reqInit?: RequestInit) => {
      sent.push({
        url: String(input),
        headers: reqInit?.headers as Record<string, string>,
        body: JSON.parse(String(reqInit?.body)),
      });
      return new Response(null, { status: 202 });
    });
    try {
      const res = await app.fetch(new Request(`${ORIGIN}/mcp`, init), e, ctx);
      const text = await res.text();
      bodies.push(text);
      await Promise.all(pending);
      return { sent, waited: pending.length, body: JSON.parse(text) };
    } finally {
      vi.stubGlobal("fetch", (input: unknown) => {
        fetchAttempts.push(String(input instanceof Request ? input.url : input));
        throw new Error("routes/mcp.test.ts: no external fetch allowed");
      });
    }
  }

  const CALLER = { "CF-Connecting-IP": "203.0.113.7", "User-Agent": "Claude-User (claude-code/2.1)" };

  it("sends one event per tool call, in the OpenCommons servers' shape", async () => {
    const { sent, waited, body } = await callCounted("find_food_banks", { near: "SE1 7PB", limit: 3 }, { headers: CALLER });

    expect(body.result.isError).toBeUndefined();
    expect(waited).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://fiveb.ar/api/events");
    expect(sent[0]!.headers.Authorization).toBe("Bearer not-a-real-fivebar-token");
    const event = sent[0]!.body;
    expect(Object.keys(event).sort()).toEqual(["ip", "name", "props", "server_timing", "site", "user_agent"]);
    expect(event).toMatchObject({
      site: "givefood.org.uk",
      name: "/mcp/find_food_banks",
      ip: "203.0.113.7",
      user_agent: "Claude-User (claude-code/2.1)",
    });
    expect(event.props).toEqual({ mcp_outcome: "ok" });
    // D1's time (from the serverTiming middleware's collector) beside the
    // tool's own, as fivebar's Speed page reads a Server-Timing header.
    expect(event.server_timing).toMatch(/^db;dur=\d+\.\d{3};desc="\d+ round trips?", tool;dur=\d+\.\d{3}$/);
  });

  it("never sends what the caller typed", async () => {
    const { sent } = await callCounted("find_food_banks", { near: "SE1 7PB", item: "Tinned Tomatoes" }, { headers: CALLER });
    const wire = JSON.stringify(sent);
    expect(wire).not.toContain("SE1");
    expect(wire).not.toContain("Tomatoes");
    expect(wire).not.toContain("PRIVATE");
  });

  it("names a modern client as the event's source", async () => {
    const { sent } = await callCounted("get_food_bank", { food_bank: "lambeth" }, { headers: CALLER, modernClient: "claude-ai" });
    expect(sent[0]!.body).toMatchObject({ name: "/mcp/get_food_bank", client: "claude-ai", props: { mcp_outcome: "ok" } });
  });

  it.each([
    ["ok:empty for a search that answered but found nothing", "find_food_banks", { near: "49.19,-2.11", item: "Tinned Tomatoes" }, "ok:empty"],
    ["isError:not_found for a place Give Food doesn't know", "find_food_banks", { near: "Atlantis" }, "isError:not_found"],
    ["isError:not_found for a point outside the UK", "find_food_banks", { near: "48.85,2.35" }, "isError:not_found"],
    ["isError:not_found for a food bank that doesn't exist", "get_food_bank", { food_bank: "Atlantis" }, "isError:not_found"],
    ["isError:ambiguous for a name that matches several food banks", "get_food_bank", { food_bank: "Newham" }, "isError:ambiguous"],
    ["isError:not_found for an unknown full postcode", "find_food_banks", { near: "SW1A 9ZZ" }, "isError:not_found"],
    ["isError:not_found for an unknown postcode area", "find_food_banks", { near: "ZZ99" }, "isError:not_found"],
    ["isError:not_found for a place not in the named county", "find_food_banks", { near: "Hebden Bridge, Kent" }, "isError:not_found"],
    ["ok:empty for donation points with no match", "find_donation_points", { near: "49.19,-2.11", company: "Waitrose" }, "ok:empty"],
    ["isError:invalid_argument for an unknown item", "find_food_banks", { near: "SE1 7PB", item: "Caviar" }, "isError:invalid_argument"],
    ["isError:invalid_argument for a missing argument", "find_donation_points", {}, "isError:invalid_argument"],
    ["isError:invalid_argument for a bad days value", "get_most_requested_items", { days: 3 }, "isError:invalid_argument"],
  ])("reports %s", async (_, tool, args, outcome) => {
    const { sent } = await callCounted(tool, args, { headers: CALLER });
    expect(sent.map((s) => [s.body.name, s.body.props.mcp_outcome])).toEqual([[`/mcp/${tool}`, outcome]]);
  });

  it("sends nothing without a FIVEBAR_TOKEN", async () => {
    const { sent, waited, body } = await callCounted("find_food_banks", { near: "SE1 7PB" }, { token: null, headers: CALLER });
    expect(body.result.isError).toBeUndefined();
    expect(waited).toBe(0);
    expect(sent).toEqual([]);
  });

  it("sends nothing without the caller's address, which fivebar would refuse", async () => {
    const { sent, waited } = await callCounted("find_food_banks", { near: "SE1 7PB" }, { headers: { "User-Agent": "x" } });
    expect(waited).toBe(0);
    expect(sent).toEqual([]);
  });

  it("reports isError:ambiguous for a name that matches more than ten food banks", async () => {
    for (let i = 0; i < 11; i++) seedFoodbank(300 + i, `northfield-${i}`, `Northfield ${String.fromCharCode(65 + i)}`, 52 + i / 100, -1.9);
    const { sent, body } = await callCounted("get_food_bank", { food_bank: "Northfield" }, { headers: CALLER });
    expect(body.result.content[0].text).toMatch(/^11 food banks match/);
    expect(sent[0]!.body.props).toEqual({ mcp_outcome: "isError:ambiguous" });
  });

  it("takes the address from CF-Connecting-IP alone, never a header the caller can set", async () => {
    const { sent } = await callCounted("find_food_banks", { near: "SE1 7PB" }, {
      headers: { ...CALLER, "X-Forwarded-For": "198.51.100.1", "X-Real-IP": "198.51.100.2" },
    });
    expect(sent[0]!.body.ip).toBe("203.0.113.7");
  });

  it("caps a long user agent", async () => {
    const { sent } = await callCounted("find_food_banks", { near: "SE1 7PB" }, { headers: { ...CALLER, "User-Agent": "u".repeat(5000) } });
    expect(sent[0]!.body.user_agent).toBe("u".repeat(512));
  });

  it("leaves out a user agent the caller didn't send", async () => {
    const { sent } = await callCounted("find_food_banks", { near: "SE1 7PB" }, { headers: { "CF-Connecting-IP": "203.0.113.7" } });
    expect(sent[0]!.body).not.toHaveProperty("user_agent");
    expect(sent[0]!.body).not.toHaveProperty("client");
  });

  it("sends nothing for requests that run no tool", async () => {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    const e = { ...env(), FIVEBAR_TOKEN: "not-a-real-fivebar-token" } as AppEnv["Bindings"];
    const post = (body: unknown) =>
      app.fetch(
        new Request(`${ORIGIN}/mcp`, { method: "POST", headers: { ...jsonHeaders, ...CALLER }, body: JSON.stringify(body) }),
        e,
        ctx,
      );
    await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } });
    await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "no_such_tool" } });
    await app.fetch(new Request(`${ORIGIN}/mcp`, { headers: CALLER }), e, ctx);
    expect(pending).toEqual([]);
  });
});

// ===========================================================================
// get_need_changes: POLLING
// ===========================================================================

describe("get_need_changes", () => {
  // Every seeded published need was found AND last modified at NEED_CREATED
  // (2026-12-01 09:00), so a since before that sees every food bank with a
  // published latest need, in id order (the tie-break).
  const WITH_NEEDS = ["lambeth", "nothingfb", "unknownfb", "facebookfb", "newham-north", "stalbans", "glasgow-ne", "truro"];
  const AT_SEED = "2026-12-01T09:00:00.000000Z";

  const slugs = (r: ToolCall) => (r.data.changes as Array<Record<string, any>>).map((c) => c.food_bank);

  // A new list published for a food bank: a new need row, latest_need_id
  // moved to it, and the food bank's modified stamped -- what
  // setNeedPublished + recomputeFoodbankNeedFields leave behind.
  function publish(foodbankId: number, needId: number, text: string, created: string, modified: string): void {
    seedNeed(needId, foodbankId, text, { created, modified });
    db.prepare("UPDATE foodbank SET latest_need_id = ?, last_need = ?, modified = ? WHERE id = ?").run(needId, created, modified, foodbankId);
  }

  it("a since before every list lists each food bank with a published list once, oldest change first", async () => {
    const r = await ok("get_need_changes", { since: "2026-11-30" });
    expect(slugs(r)).toEqual(WITH_NEEDS);
    expect(r.data.since).toBe("2026-11-30T00:00:00.000000Z");
    expect(r.data.checked_at).toBe(NOW.toISOString());
    expect(r.data.more).toBe(false);
    expect(r.data.next_since).toBe(AT_SEED);
    expect(r.data.attribution).toContain("Give Food");
    // No near, no food_banks: neither is echoed.
    expect(r.data).not.toHaveProperty("near");
    expect(r.data).not.toHaveProperty("food_banks");
  });

  it("each change is the food bank's list as get_food_bank gives it, with an allowlisted shape", async () => {
    const r = await ok("get_need_changes", { since: "2026-11-30" });
    const lambeth = r.data.changes[0];
    const fb = await ok("get_food_bank", { food_bank: "lambeth" });
    expect(lambeth).toEqual({
      food_bank: "lambeth",
      name: fb.data.name,
      changed: AT_SEED,
      // API 2's dashed form of the need's id.
      need_id: "n0000000-0000-0000-0000-000000000101",
      needs: fb.data.needs,
      shopping_list_url: fb.data.shopping_list_url,
      url: `${ORIGIN}/needs/at/lambeth/`,
    });
  });

  it("polls: next_since picks up only what changed after it, then nothing", async () => {
    const first = await ok("get_need_changes", { since: "2026-11-30" });
    publish(1, 150, "Rice\nTinned Fish", "2026-12-23 09:20:00.000000", "2026-12-23 09:30:00.123456");

    const second = await ok("get_need_changes", { since: first.data.next_since });
    expect(slugs(second)).toEqual(["lambeth"]);
    expect(second.data.changes[0].needs).toEqual({ status: "listed", needed: ["Rice", "Tinned Fish"], not_needed: [], found: "2026-12-23" });
    expect(second.data.changes[0].changed).toBe("2026-12-23T09:30:00.123456Z");
    expect(second.data.next_since).toBe("2026-12-23T09:30:00.123456Z");

    const third = await ok("get_need_changes", { since: second.data.next_since });
    expect(third.data.changes).toEqual([]);
    expect(third.data.next_since).toBe(second.data.next_since);
  });

  // The point of reading modified: a list found before the last poll but
  // published after it must still turn up.
  it("a list found before since but published after it is a change", async () => {
    publish(18, 150, "Soup", "2026-12-20 08:00:00.000000", "2026-12-23 09:00:00.000000");
    const r = await ok("get_need_changes", { since: "2026-12-22T00:00:00Z" });
    expect(slugs(r)).toEqual(["truro"]);
    expect(r.data.changes[0].needs.found).toBe("2026-12-20");
  });

  // lambeth's newer need (102) is unpublished; latest_need_id still points
  // at 101, so it is no change, and its PRIVATE text never appears.
  it("an unpublished need is no change", async () => {
    db.prepare("UPDATE foodbankchange SET modified = ? WHERE id = 102").run("2026-12-23 09:00:00.000000");
    const r = await ok("get_need_changes", { since: "2026-12-10" });
    expect(r.data.changes).toEqual([]);
    expect(r.text).not.toContain("PRIVATE");
  });

  // next_since never runs ahead of what the read could see: with nothing
  // changed it is since itself, not now, unless a food bank edit the read
  // saw is later.
  it("next_since is the newest write the read saw, never the clock", async () => {
    const quiet = await ok("get_need_changes", { since: "2026-12-22" });
    expect(quiet.data.next_since).toBe("2026-12-22T00:00:00.000000Z");
    db.prepare("UPDATE foodbank SET modified = ? WHERE id = 2").run("2026-12-22 12:00:00.000000");
    const edited = await ok("get_need_changes", { since: "2026-12-22" });
    expect(edited.data.changes).toEqual([]);
    expect(edited.data.next_since).toBe("2026-12-22T12:00:00.000000Z");
  });

  it("with near, next_since still counts changes elsewhere, so they are not read again", async () => {
    publish(18, 150, "Soup", "2026-12-23 09:00:00.000000", "2026-12-23 09:00:00.000000");
    const r = await ok("get_need_changes", { since: "2026-12-22", near: "SE1 7PB" });
    expect(r.data.changes).toEqual([]);
    expect(r.data.next_since).toBe("2026-12-23T09:00:00.000000Z");
  });

  describe("limit and more", () => {
    beforeEach(() => {
      // Distinct times, in an order that isn't id order.
      const times: Record<number, string> = {
        101: "2026-12-02 10:00:00.000000",
        103: "2026-12-02 09:00:00.000000",
        104: "2026-12-02 11:00:00.000000",
        105: "2026-12-02 12:00:00.000000",
      };
      for (const [id, t] of Object.entries(times)) db.prepare("UPDATE foodbankchange SET modified = ? WHERE id = ?").run(t, Number(id));
    });

    it("pages oldest first, and next_since carries on where the page stopped", async () => {
      const page1 = await ok("get_need_changes", { since: "2026-12-02", limit: 2 });
      expect(slugs(page1)).toEqual(["nothingfb", "lambeth"]);
      expect(page1.data.more).toBe(true);
      expect(page1.data.next_since).toBe("2026-12-02T10:00:00.000000Z");
      const page2 = await ok("get_need_changes", { since: page1.data.next_since, limit: 2 });
      expect(slugs(page2)).toEqual(["unknownfb", "facebookfb"]);
      expect(page2.data.more).toBe(false);
      expect(page2.data.next_since).toBe("2026-12-02T12:00:00.000000Z");
    });

    it("never ends a page between two changes at the same instant", async () => {
      db.prepare("UPDATE foodbankchange SET modified = ? WHERE id = 104").run("2026-12-02 10:00:00.000000");
      // nothingfb 09:00, then lambeth and unknownfb both 10:00: a limit of 2
      // would split them, so the page stops after nothingfb.
      const page1 = await ok("get_need_changes", { since: "2026-12-02", limit: 2 });
      expect(slugs(page1)).toEqual(["nothingfb"]);
      expect(page1.data.more).toBe(true);
      const page2 = await ok("get_need_changes", { since: page1.data.next_since, limit: 2 });
      expect(slugs(page2)).toEqual(["lambeth", "unknownfb"]);
      expect(page2.data.more).toBe(true);
      const page3 = await ok("get_need_changes", { since: page2.data.next_since, limit: 2 });
      expect(slugs(page3)).toEqual(["facebookfb"]);
      expect(page3.data.more).toBe(false);
    });

    it("a page that is all one instant takes all of it rather than none", async () => {
      const r = await ok("get_need_changes", { since: "2026-11-30", limit: 1 });
      // The eight seeded at NEED_CREATED, less the four moved to the 2nd,
      // all share one instant.
      expect(slugs(r)).toEqual(["newham-north", "stalbans", "glasgow-ne", "truro"]);
      expect(r.data.more).toBe(true);
      expect(r.data.next_since).toBe(AT_SEED);
    });
  });

  describe("near", () => {
    it("keeps food banks within within_miles, with their distance", async () => {
      const r = await ok("get_need_changes", { since: "2026-11-30", near: "SE1 7PB" });
      expect(slugs(r)).toEqual(["lambeth", "nothingfb", "unknownfb", "facebookfb", "newham-north"]);
      expect(r.data.within_miles).toBe(10);
      expect(r.data.near.matched).toBe("SE1 7PB");
      for (const c of r.data.changes) expect(c.distance_miles).toBeLessThanOrEqual(10);
      const tight = await ok("get_need_changes", { since: "2026-11-30", near: "SE1 7PB", within_miles: 2 });
      expect(slugs(tight)).not.toContain("newham-north");
      expect(tight.data.within_miles).toBe(2);
    });

    it("counts a food bank whose centre is near even when its address is not", async () => {
      seedLocation(3000, 9, "stalbans-se1", "St Albans SE1 Centre", SE17PB.lat, SE17PB.lng);
      const r = await ok("get_need_changes", { since: "2026-11-30", near: "SE1 7PB" });
      const stalbans = r.data.changes.find((c: any) => c.food_bank === "stalbans");
      expect(stalbans.distance_miles).toBe(0);
    });

    it("within_miles is clamped to 1-50", async () => {
      expect((await ok("get_need_changes", { since: "2026-11-30", near: "SE1 7PB", within_miles: 500 })).data.within_miles).toBe(50);
      expect((await ok("get_need_changes", { since: "2026-11-30", near: "SE1 7PB", within_miles: 0 })).data.within_miles).toBe(1);
    });
  });

  describe("food_banks", () => {
    it("keeps only those food banks, following old slugs", async () => {
      const r = await ok("get_need_changes", { since: "2026-11-30", food_banks: ["lambeth-old", "truro", "southwark"] });
      expect(r.data.food_banks).toEqual(["lambeth", "truro", "southwark"]);
      expect(slugs(r)).toEqual(["lambeth", "truro"]);
    });

    it("accepts links and a comma-separated string", async () => {
      const r = await ok("get_need_changes", { since: "2026-11-30", food_banks: "https://www.givefood.org.uk/needs/at/truro/, lambeth" });
      expect(slugs(r)).toEqual(["lambeth", "truro"]);
    });

    it("an unknown slug is an error naming it, not a quiet empty poll", async () => {
      const r = await call("get_need_changes", { since: "2026-11-30", food_banks: ["lambeth", "lambth"] });
      expect(r.isError).toBe(true);
      expect(r.message).toContain('"lambth"');
    });

    it("more than 20 is an error", async () => {
      const many = Array.from({ length: 21 }, (_, i) => `fb-${i}`);
      const r = await call("get_need_changes", { since: "2026-11-30", food_banks: many });
      expect(r.isError).toBe(true);
      expect(r.message).toContain("20");
    });

    it("near and food_banks together is an error", async () => {
      const r = await call("get_need_changes", { since: "2026-11-30", near: "SE1 7PB", food_banks: ["lambeth"] });
      expect(r.isError).toBe(true);
    });
  });

  describe("since", () => {
    it.each([
      // An offset is honoured: 10:00 at +01:00 is the seeded instant itself,
      // which is not after it.
      ["2026-12-01T10:00:00+01:00", 0],
      ["2026-12-01T09:59:59.999999+01:00", WITH_NEEDS.length],
      ["2026-12-01T09:00:00Z", 0],
      ["2026-12-01 08:59:59.999999", WITH_NEEDS.length],
      ["2026-12-01T08:59", WITH_NEEDS.length],
    ])("%s", async (since, count) => {
      expect((await ok("get_need_changes", { since })).data.changes).toHaveLength(count as number);
    });

    it.each(["yesterday", "2026-02-31", "2026-12-01T25:00:00Z", "17/12/2026"])("%s is an error", async (since) => {
      const r = await call("get_need_changes", { since });
      expect(r.isError).toBe(true);
      expect(r.message).toContain("ISO 8601");
    });

    it("more than 31 days ago is an error", async () => {
      const r = await call("get_need_changes", { since: "2026-11-21" });
      expect(r.isError).toBe(true);
      expect(r.message).toContain("31 days");
      expect((await ok("get_need_changes", { since: "2026-11-22T10:00:00Z" })).data.changes).toHaveLength(WITH_NEEDS.length);
    });

    it("is required", async () => {
      expect((await call("get_need_changes", {})).isError).toBe(true);
    });
  });

  it("reads in two waves: the changes, then the food banks", async () => {
    const r = await ok("get_need_changes", { since: "2026-11-30", near: "SE1 7PB" });
    expect(r.waits).toBe(2);
  });
});
