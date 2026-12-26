import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_SQL as SCHEMA } from "@givefood/db/src/schema.testkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../index";
import { csvRecords, expectedColumns, parseCsv } from "../../lib/apiCsv.testkit";
import type { AppEnv } from "../../types";

// routes/api2/locations.ts's list endpoint -- GET /api/2/locations/, ported
// from gfapi2/views.py's `locations`. The sibling search endpoint on the same
// router is untouched by this work and is not covered here.
//
// WHY THIS FILE EXISTS. This is the largest payload the site serves (572.8
// MB/day) and it was reading every column of every location to emit a
// fixed list of fields -- including `boundary_geojson`, a TEXT blob that one
// production food bank alone accounts for 2.3 MB of and that NEITHER branch
// of this handler mentions. The query is now projected
// (getAllOpenLocationsFlagged): measured against production D1, 6,504,107 ->
// 3,037,895 bytes of result payload and a median 161 -> 99 ms, with rows_read
// unchanged at 3,924 so nothing about D1 billing moves.
//
// The claim that has to be defended is "no response byte moved", and the only
// honest way to defend it is to assert the WHOLE BODY of both formats. Every
// field below is read off a column that a hand-written 38-name projection
// could silently omit; a missing one does not throw, it publishes `null`.
// Two of them are the ones to watch, because they are the two that fall back
// through the LEFT JOIN to the parent food bank rather than being read
// straight off the row -- phone (phone_number -> foodbank_phone_number) and
// email (email -> foodbank_email).
//
// REAL EVERYTHING (real app, real router, real migrations), same harness as
// routes/public/sitemaps.test.ts and routes/admin/map.test.ts.

const ORIGIN = "https://www.givefood.org.uk";

type Bindable = null | number | bigint | string | Uint8Array;

function d1Session(db: DatabaseSync, prepared: string[]): D1DatabaseSession {
  const statement = (sql: string, params: Bindable[]) => ({
    bind: (...next: unknown[]) => statement(sql, next as Bindable[]),
    first: async <T>() => (db.prepare(sql).get(...params) as T | undefined) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...params), success: true, meta: {} }),
    run: async () => {
      db.prepare(sql).run(...params);
      return { success: true, meta: {} };
    },
  });
  return {
    prepare: (sql: string) => {
      prepared.push(sql);
      // A seam for simulating a row that vanishes MID-REQUEST -- see the
      // github #48 block at the bottom. Null except there; reset in
      // beforeEach.
      onPrepare?.(sql);
      return statement(sql, []);
    },
    getBookmark: () => null,
  } as unknown as D1DatabaseSession;
}

const execCtx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as unknown as ExecutionContext;

let db: DatabaseSync;
let prepared: string[];
let onPrepare: ((sql: string) => void) | null = null;

function env(): AppEnv["Bindings"] {
  return {
    DB: { withSession: () => d1Session(db, prepared) },
    SESSIONS: { get: async () => null, put: async () => {}, delete: async () => {} },
    DATA: { get: async () => null, put: async () => {}, delete: async () => {} },
    CSRF_SECRET: "test-csrf-secret-not-a-real-one",
    SITE_DOMAIN: ORIGIN,
  } as unknown as AppEnv["Bindings"];
}

// A real stored boundary, big enough that its absence from the response is
// unambiguous and its presence would be obvious. This is the column the whole
// change is about.
const BOUNDARY = '{"type":"Feature","properties":{},"geometry":{"type":"Polygon","coordinates":[[[-1.9,51.0],[-1.8,51.0],[-1.8,51.1],[-1.9,51.0]]]}}';

function seedFoodbank(id: number, slug: string, name: string, phone: string | null, email: string): void {
  db.prepare(
    `INSERT INTO foodbank (id, uuid, name, slug, address, postcode, country, lat_lng,
       network, charity_just_foodbank, contact_email, phone_number, url, shopping_list_url,
       address_is_administrative, days_between_needs, created, modified)
     VALUES (?, ?, ?, ?, '1 High Street', 'SP1 1AA', 'England', '51.07,-1.79',
       'Trussell Trust', 0, ?, ?, ?, ?, 0, 14, '2020-01-01 00:00:00.000000', '2020-01-01 00:00:00.000000')`,
  ).run(id, String(id).padStart(32, "a"), name, slug, email, phone, `https://${slug}.invalid/`, `https://${slug}.invalid/list/`);
}

interface LocationSeed {
  id: number;
  foodbankId: number;
  slug: string;
  name: string;
  phone?: string | null;
  email?: string | null;
  boundary?: string | null;
  address?: string | null;
  postcode?: string | null;
}

function seedLocation(s: LocationSeed): void {
  db.prepare(
    `INSERT OR IGNORE INTO parliamentaryconstituency (id, name, slug, country, mp, mp_party, mp_parl_id, centroid)
     VALUES (4001, 'Salisbury', 'salisbury', 'England', 'John Glen', 'Conservative', 4051, '51.07,-1.79')`,
  ).run();
  db.prepare(
    `INSERT INTO foodbanklocation (id, uuid, foodbank_id, name, slug, address, postcode, country,
       lat_lng, latitude, longitude, ward, district,
       parliamentary_constituency_id, boundary_geojson, phone_number, email, modified)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'England', '51.08,-1.80', 51.08, -1.80, 'Bemerton', 'Salisbury',
       4001, ?, ?, ?,
       '2020-01-01 00:00:00.000000')`,
  ).run(
    s.id,
    `${String(s.id).padStart(32, "e")}`,
    s.foodbankId,
    s.name,
    s.slug,
    s.address === undefined ? "2 Low Street" : s.address,
    s.postcode === undefined ? "SP2 2BB" : s.postcode,
    s.boundary ?? null,
    s.phone === undefined ? null : s.phone,
    s.email === undefined ? null : s.email,
  );
}

// Two locations under one parent. Location 11 carries a 2-line boundary and
// NO phone/email of its own, so it exercises both fallbacks AND the blob; location 13 carries its
// own phone and email and no boundary, so the fallbacks are proved to be
// fallbacks rather than unconditional.
function seed(): void {
  // The stored name is the bare "Salisbury": fullNameFoodbank() appends
  // " Foodbank" on the geojson branch, so a fixture already carrying the
  // suffix would have hidden that helper behind "Salisbury Foodbank Foodbank".
  seedFoodbank(1, "salisbury", "Salisbury", "01722 411900", "info@salisbury.invalid");
  seedLocation({ id: 11, foodbankId: 1, slug: "amesbury", name: "Amesbury Centre", boundary: BOUNDARY });
  seedLocation({
    id: 13,
    foodbankId: 1,
    slug: "st-johns",
    name: "St John's Hall",
    phone: "01722 000111",
    email: "hall@salisbury.invalid",
    boundary: null,
  });
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  seed();
  prepared = [];
  onPrepare = null;
});

afterEach(() => {
  db.close();
});

// `async`, not a bare arrow: app.fetch is typed Response | Promise<Response>.
const get = async (path: string): Promise<Response> => app.fetch(new Request(`${ORIGIN}${path}`), env(), execCtx);

describe("api2 locations -- GET /api/2/locations/", () => {
  // THE WHOLE BODY, json. Every key and every value the endpoint publishes,
  // over a fixture where a location with a boundary sits next to one without.
  it("publishes every field, for every location, with the parent fallbacks intact", async () => {
    const res = await get("/api/2/locations/");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(await res.text())).toEqual([
      {
        id: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeee11",
        name: "Amesbury Centre",
        slug: "amesbury",
        // No phone/email of its own -> the parent food bank's, through the
        // view's LEFT JOIN. foodbank_phone_number and foodbank_email are two
        // of the 38 projected columns; lose either and this goes null.
        phone: "01722 411900",
        email: "info@salisbury.invalid",
        address: "2 Low Street\r\nSP2 2BB", // fullAddressNullable joins with CRLF, verbatim from Django
        postcode: "SP2 2BB",
        lat_lng: "51.08,-1.80",
        urls: { html: `${ORIGIN}/needs/at/salisbury/amesbury/` },
        foodbank: {
          name: "Salisbury",
          full_name: "Salisbury Foodbank", // github #96
          slug: "salisbury",
          network: "Trussell Trust",
          urls: {
            self: `${ORIGIN}/api/2/foodbank/salisbury/`,
            html: `${ORIGIN}/needs/at/salisbury/`,
          },
        },
        politics: {
          parliamentary_constituency: "Salisbury",
          mp: "John Glen",
          mp_party: "Conservative",
          mp_parl_id: 4051,
          ward: "Bemerton",
          district: "Salisbury",
          urls: {
            self: `${ORIGIN}/api/2/constituency/salisbury/`,
            html: `${ORIGIN}/needs/in/constituency/salisbury/`,
          },
        },
      },
      {
        id: "eeeeeeee-eeee-eeee-eeee-eeeeeeeeee13",
        name: "St John's Hall",
        slug: "st-johns",
        // Its own, NOT the parent's -- so the two fields above are a genuine
        // fallback rather than an unconditional read of the parent.
        phone: "01722 000111",
        email: "hall@salisbury.invalid",
        address: "2 Low Street\r\nSP2 2BB", // fullAddressNullable joins with CRLF, verbatim from Django
        postcode: "SP2 2BB",
        lat_lng: "51.08,-1.80",
        urls: { html: `${ORIGIN}/needs/at/salisbury/st-johns/` },
        foodbank: {
          name: "Salisbury",
          full_name: "Salisbury Foodbank", // github #96
          slug: "salisbury",
          network: "Trussell Trust",
          urls: {
            self: `${ORIGIN}/api/2/foodbank/salisbury/`,
            html: `${ORIGIN}/needs/at/salisbury/`,
          },
        },
        politics: {
          parliamentary_constituency: "Salisbury",
          mp: "John Glen",
          mp_party: "Conservative",
          mp_parl_id: 4051,
          ward: "Bemerton",
          district: "Salisbury",
          urls: {
            self: `${ORIGIN}/api/2/constituency/salisbury/`,
            html: `${ORIGIN}/needs/in/constituency/salisbury/`,
          },
        },
      },
    ]);
  });

  // THE POINT OF THE CHANGE, stated as a negative that cannot be satisfied
  // vacuously: the boundary is not in the body, AND the location that owns it
  // still is. `not.toContain` on its own would also pass if the endpoint
  // returned nothing at all.
  it("never emits the boundary blob, while still emitting the location that has one", async () => {
    const body = await (await get("/api/2/locations/")).text();

    expect(body).toContain('"slug": "amesbury"');
    expect(body).not.toContain("boundary_geojson");
    expect(body).not.toContain("Polygon");
    expect(body).not.toContain("has_boundary");
  });

  // The geojson branch names its own, different field list off the same row,
  // so it needs its own whole-body assertion rather than sharing the one
  // above. Note `name` here is the COMBINED "Location, Foodbank" form.
  it("publishes the geojson branch's own field list, unchanged", async () => {
    const res = await get("/api/2/locations/?format=geojson");

    expect(res.status).toBe(200);
    expect(JSON.parse(await res.text())).toEqual({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [-1.8, 51.08] },
          properties: {
            name: "Amesbury Centre, Salisbury Foodbank", // fullNameLocation: the location, then fullNameFoodbank(parent)
            slug: "amesbury",
            address: "2 Low Street\r\nSP2 2BB", // fullAddressNullable joins with CRLF, verbatim from Django
            url: `${ORIGIN}/needs/at/salisbury/amesbury/`,
            network: "Trussell Trust",
            email: "info@salisbury.invalid",
            telephone: "01722 411900",
            foodbank: "Salisbury",
            foodbank_full_name: "Salisbury Foodbank", // github #96
            foodbank_slug: "salisbury",
            foodbank_url: `${ORIGIN}/needs/at/salisbury/`,
            parliamentary_constituency: "Salisbury",
          },
        },
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [-1.8, 51.08] },
          properties: {
            name: "St John's Hall, Salisbury Foodbank",
            slug: "st-johns",
            address: "2 Low Street\r\nSP2 2BB", // fullAddressNullable joins with CRLF, verbatim from Django
            url: `${ORIGIN}/needs/at/salisbury/st-johns/`,
            network: "Trussell Trust",
            email: "hall@salisbury.invalid",
            telephone: "01722 000111",
            foodbank: "Salisbury",
            foodbank_full_name: "Salisbury Foodbank", // github #96
            foodbank_slug: "salisbury",
            foodbank_url: `${ORIGIN}/needs/at/salisbury/`,
            parliamentary_constituency: "Salisbury",
          },
        },
      ],
    });
  });

  // THE PROJECTION. Everything above is equally true of the `SELECT *` this
  // replaced, so a revert would be invisible without looking at the statement
  // that reached the engine.
  it("issues one projected query, not SELECT *", async () => {
    await get("/api/2/locations/");

    const queries = prepared.filter((sql) => sql.includes("foodbanklocation"));
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain("SELECT *");
    expect(queries[0]).toContain("(boundary_geojson IS NOT NULL AND boundary_geojson != '') AS has_boundary");
  });
});

// ===========================================================================
// GET /api/2/locations/search/ -- github #48
// ===========================================================================
// The search endpoint on this router had no test of its own; this covers the
// one behaviour #48 changed. Ranking and hydration are separate D1 reads, so
// a row deleted between them is ranked and then not found. The handler used
// to assert `!` on those lookups, which turned the miss into a TypeError and
// a 500 for the WHOLE search. It now drops the entry, which is the result
// Django reaches by construction -- it ranks and hydrates in one queryset, so
// a row deleted a moment earlier simply is not a candidate.
describe("api2 locations -- GET /api/2/locations/search/ when a row vanishes mid-request", () => {
  // The list fixture carries no coordinates and no needs, because the list
  // endpoint needs neither. Both are added here rather than in seed() so the
  // other suites keep the narrow fixture they were written against.
  //
  // The need is a leftover from frozen bug B12 (fixed in github #103), when a
  // ranked row without one 500ed the whole search -- which would have masked
  // exactly the distinction this test is drawing. The last test below is the
  // B12 fix itself.
  const prepareForSearch = (): void => {
    db.exec(`
      INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
        VALUES (700, '00000000000000000000000000000700', 1, 'Pasta', 'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
      UPDATE foodbank SET latitude = 51.07, longitude = -1.79, latest_need_id = 700 WHERE id = 1;
      UPDATE foodbanklocation SET latitude = 51.08, longitude = -1.80 WHERE id = 11;
      UPDATE foodbanklocation SET latitude = 51.09, longitude = -1.81 WHERE id = 13;
    `);
  };

  const search = async (): Promise<Array<{ slug: string; type: string; distance_m: number }>> => {
    const res = await get("/api/2/locations/search/?lat_lng=51.07,-1.79");
    expect(res.status).toBe(200);
    return (await res.json()) as Array<{ slug: string; type: string; distance_m: number }>;
  };

  it("ranks the food bank and both locations", async () => {
    prepareForSearch();

    const body = await search();

    expect(body.map((r) => r.slug).sort()).toEqual(["amesbury", "salisbury", "st-johns"]);
    expect(body.map((r) => r.distance_m)).toEqual([...body.map((r) => r.distance_m)].sort((a, b) => a - b));
  });

  it("drops the vanished location and leaves the others with their own distances", async () => {
    prepareForSearch();
    const whole = await search();

    onPrepare = (sql) => {
      if (sql.includes("FROM foodbanklocation_full WHERE id IN")) db.exec("DELETE FROM foodbanklocation WHERE id = 11");
    };
    const afterDelete = await search();

    // A 200 with two entries, not a 500 with none.
    expect(afterDelete.map((r) => r.slug)).toEqual(whole.map((r) => r.slug).filter((slug) => slug !== "amesbury"));
    for (const row of afterDelete) {
      expect(row.distance_m, row.slug).toBe(whole.find((r) => r.slug === row.slug)!.distance_m);
    }
  });

  // FORMERLY FROZEN BUG B12 (github #103). Django dereferences latest_need
  // unguarded, for the organisation entry and for each location's parent, so
  // a food bank with no published need 500ed every search near it. Now the
  // food bank and both its locations answer, with the "Unknown" need, and
  // with the same keys as when it has one.
  it("answers when the food bank has no latest need, with \"Unknown\" for it and its locations -- B12 fixed", async () => {
    prepareForSearch();
    const withNeed = (await search()) as unknown as Array<Record<string, unknown> & { slug: string }>;
    db.exec("UPDATE foodbank SET latest_need_id = NULL WHERE id = 1");

    const body = (await search()) as unknown as Array<Record<string, unknown> & { slug: string; type: string }>;

    expect(body.map((r) => r.slug)).toEqual(withNeed.map((r) => r.slug));
    for (const row of body) {
      const before = withNeed.find((r) => r.slug === row.slug)!;
      expect(Object.keys(row), row.slug).toEqual(Object.keys(before));
      expect(row.needs, row.slug).toEqual({ id: null, needs: "Unknown", excess: null, number: 0, found: null });
    }
    expect(body.map((r) => r.type).sort()).toEqual(["location", "location", "organisation"]);
  });
});

// ===========================================================================
// full_name -- github #96
// ===========================================================================
// The parent food bank's display name, beside the unchanged short one: as
// `foodbank.full_name` where the food bank is an object, and as
// `foodbank_full_name` beside the bare `foodbank` string in the geojson. The
// shared fixture's "Salisbury" is the ordinary case; "Salvation Army" is on
// fullNameFoodbank()'s DONT_APPEND_FOOD_BANK list and must not gain
// " Foodbank".
describe("api2 locations -- full_name (github #96)", () => {
  const seedSalvationArmy = (): void => {
    seedFoodbank(3, "salvation-army", "Salvation Army", "0131 000000", "info@salvation-army.invalid");
    seedLocation({ id: 31, foodbankId: 3, slug: "citadel", name: "Citadel" });
    db.exec(`
      INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
        VALUES (703, '00000000000000000000000000000703', 3, 'Tea', 'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
      UPDATE foodbank SET latitude = 55.9, longitude = -3.2, lat_lng = '55.9,-3.2', latest_need_id = 703 WHERE id = 3;
      UPDATE foodbanklocation SET latitude = 55.91, longitude = -3.21, lat_lng = '55.91,-3.21' WHERE id = 31;
    `);
  };

  it("adds foodbank.full_name to /api/2/locations/", async () => {
    seedSalvationArmy();
    const list = (await (await get("/api/2/locations/")).json()) as Array<{ slug: string; foodbank: Record<string, unknown> }>;
    const bySlug = new Map(list.map((l) => [l.slug, l.foodbank]));
    expect(bySlug.get("citadel")).toMatchObject({ name: "Salvation Army", full_name: "Salvation Army" });
    expect(bySlug.get("amesbury")).toMatchObject({ name: "Salisbury", full_name: "Salisbury Foodbank" });
  });

  it("adds foodbank_full_name beside the bare foodbank string in the geojson", async () => {
    seedSalvationArmy();
    const geo = (await (await get("/api/2/locations/?format=geojson")).json()) as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    const bySlug = new Map(geo.features.map((f) => [f.properties.slug, f.properties]));
    expect(bySlug.get("citadel")).toMatchObject({ foodbank: "Salvation Army", foodbank_full_name: "Salvation Army" });
    expect(bySlug.get("amesbury")).toMatchObject({ foodbank: "Salisbury", foodbank_full_name: "Salisbury Foodbank" });
  });

  it("adds foodbank.full_name to both kinds of /api/2/locations/search/ result", async () => {
    seedSalvationArmy();
    // Salisbury is far away but still among the 20 nearest. It borrows a need,
    // a leftover from frozen bug B12 (fixed in github #103).
    db.exec("UPDATE foodbank SET latest_need_id = 703 WHERE id = 1");
    const res = await get("/api/2/locations/search/?lat_lng=55.9,-3.2");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ slug: string; type: string; name: string; foodbank: Record<string, unknown> }>;
    const bySlug = new Map(body.map((r) => [r.slug, r]));
    // An organisation result's "foodbank" is itself; its top-level name stays short.
    expect(bySlug.get("salvation-army")).toMatchObject({
      type: "organisation",
      name: "Salvation Army",
      foodbank: { name: "Salvation Army", full_name: "Salvation Army" },
    });
    expect(bySlug.get("citadel")).toMatchObject({
      type: "location",
      foodbank: { name: "Salvation Army", full_name: "Salvation Army" },
    });
  });

  it("appends Foodbank to an ordinary name in a search result", async () => {
    db.exec(`
      INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
        VALUES (700, '00000000000000000000000000000700', 1, 'Pasta', 'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
      UPDATE foodbank SET latitude = 51.07, longitude = -1.79, latest_need_id = 700 WHERE id = 1;
      UPDATE foodbanklocation SET latitude = 51.08, longitude = -1.80 WHERE id = 11;
      UPDATE foodbanklocation SET latitude = 51.09, longitude = -1.81 WHERE id = 13;
    `);
    const body = (await (await get("/api/2/locations/search/?lat_lng=51.07,-1.79")).json()) as Array<{
      slug: string;
      foodbank: Record<string, unknown>;
    }>;
    expect(body).toHaveLength(3);
    for (const row of body) expect(row.foodbank, row.slug).toMatchObject({ name: "Salisbury", full_name: "Salisbury Foodbank" });
  });
});

// ===========================================================================
// GET /api/2/locations/search/?item= -- github #81
// ===========================================================================
// The apps' "By item" search. The selection is rankLocationsByCategory(),
// shared with the website's /needs/?item= tab and covered in depth by
// lib/findLocationsByCategory.test.ts; what this block pins is the API's own
// part: the filter reaches both the lat_lng and the address branch, the
// response shape is the unfiltered endpoint's, an unknown item is a 400
// rather than unfiltered results, and the 20 km ceiling applies.
describe("api2 locations -- GET /api/2/locations/search/?item=", () => {
  // Two food banks, both with a published need. Salisbury (and its two open
  // locations) needs Pasta; Andover, a few miles away, needs only Tea. Each
  // need's line items are what getFoodbankIdsByCategory joins on.
  const prepareForItemSearch = (): void => {
    seedFoodbank(2, "andover", "Andover", "01264 000000", "info@andover.invalid");
    db.exec(`
      INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
        VALUES (700, '00000000000000000000000000000700', 1, 'Pasta', 'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000'),
               (701, '00000000000000000000000000000701', 2, 'Tea', 'manual', 1, '2026-01-02 00:00:00.000000', '2026-01-02 00:00:00.000000');
      INSERT INTO foodbankchangeline (id, need_id, item, type, category, group_name, created)
        VALUES (1, 700, 'Pasta', 'need', 'Pasta', 'Food', '2026-01-01 00:00:00.000000'),
               (2, 701, 'Tea', 'need', 'Tea', 'Food', '2026-01-02 00:00:00.000000');
      UPDATE foodbank SET latitude = 51.07, longitude = -1.79, latest_need_id = 700 WHERE id = 1;
      UPDATE foodbank SET latitude = 51.21, longitude = -1.48, lat_lng = '51.21,-1.48', latest_need_id = 701 WHERE id = 2;
      UPDATE foodbanklocation SET latitude = 51.08, longitude = -1.80 WHERE id = 11;
      UPDATE foodbanklocation SET latitude = 51.09, longitude = -1.81 WHERE id = 13;
    `);
  };

  type Row = { slug: string; type: string; distance_m: number; needs: { needs: string }; foodbank: { slug: string } };
  const searchJson = async (query: string): Promise<Row[]> => {
    const res = await get(`/api/2/locations/search/?${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as Row[];
  };

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("without item, finds both food banks (the baseline the filter narrows)", async () => {
    prepareForItemSearch();
    const body = await searchJson("lat_lng=51.07,-1.79");
    expect(body.map((r) => r.slug).sort()).toEqual(["amesbury", "andover", "salisbury", "st-johns"]);
  });

  it("with item, keeps only the food bank that needs it, and its locations, nearest first", async () => {
    prepareForItemSearch();
    const body = await searchJson("lat_lng=51.07,-1.79&item=Pasta");
    expect(body.map((r) => r.slug)).toEqual(["salisbury", "amesbury", "st-johns"]);
    expect(body.map((r) => r.distance_m)).toEqual([...body.map((r) => r.distance_m)].sort((a, b) => a - b));
    expect(body.every((r) => r.foodbank.slug === "salisbury" && r.needs.needs === "Pasta")).toBe(true);
  });

  it("returns exactly the same row as the unfiltered search for a place both include", async () => {
    prepareForItemSearch();
    const unfiltered = await searchJson("lat_lng=51.07,-1.79");
    const filtered = await searchJson("lat_lng=51.07,-1.79&item=Pasta");
    for (const row of filtered) {
      expect(row, row.slug).toEqual(unfiltered.find((r) => r.slug === row.slug));
    }
  });

  it("filters the address branch too", async () => {
    prepareForItemSearch();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ results: [{ geometry: { location: { lat: 51.21, lng: -1.48 } } }] })),
    );
    const body = await searchJson("address=Andover&item=Tea");
    expect(body.map((r) => r.slug)).toEqual(["andover"]);
  });

  it("returns an empty list when no food bank nearby needs the item", async () => {
    prepareForItemSearch();
    expect(await searchJson("lat_lng=51.07,-1.79&item=Nappies")).toEqual([]);
  });

  it("drops a food bank that needs the item but is over 20 km away", async () => {
    prepareForItemSearch();
    // Andover is about 28 km from Salisbury: in the unfiltered search, out of
    // the item one.
    expect(await searchJson("lat_lng=51.07,-1.79&item=Tea")).toEqual([]);
  });

  it("treats an empty item as no item", async () => {
    prepareForItemSearch();
    const res = await get("/api/2/locations/search/?lat_lng=51.07,-1.79&item=");
    const baseline = await get("/api/2/locations/search/?lat_lng=51.07,-1.79");
    expect(await res.text()).toBe(await baseline.text());
  });

  it("refuses an unknown item with a 400 and a readable message, before geocoding", async () => {
    prepareForItemSearch();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    for (const item of ["pasta", "Other", "Spaghetti"]) {
      const res = await get(`/api/2/locations/search/?address=Salisbury&item=${encodeURIComponent(item)}`);
      expect(res.status, item).toBe(400);
      expect(res.headers.get("Content-Type")).toBe("application/json");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
      expect(await res.json()).toEqual({ error: `Unknown item "${item}". See /api/2/items/ for the list.` });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("still needs a point: item alone is the same empty 400 as before", async () => {
    const res = await get("/api/2/locations/search/?item=Pasta");
    expect(res.status).toBe(400);
    expect(await res.text()).toBe("");
  });
});

// GET /api/2/locations/?format=csv -- lib/apiCsv.ts. The header is pinned in full because
// its ORDER is the contract: a column may only ever be added at the end.
describe("api2 locations -- GET /api/2/locations/?format=csv", () => {
  it("pins the columns and their order", async () => {
    expect(parseCsv(await (await get("/api/2/locations/?format=csv")).text())[0]).toEqual([
      "id",
      "name",
      "slug",
      "phone",
      "email",
      "address",
      "postcode",
      "latitude",
      "longitude",
      "urls_html",
      "foodbank_name",
      "foodbank_full_name",
      "foodbank_slug",
      "foodbank_network",
      "foodbank_urls_self",
      "foodbank_urls_html",
      "politics_parliamentary_constituency",
      "politics_mp",
      "politics_mp_party",
      "politics_mp_parl_id",
      "politics_ward",
      "politics_district",
      "politics_urls_self",
      "politics_urls_html",
    ]);
  });

  it("has a column for every JSON field", async () => {
    const [item] = (await (await get("/api/2/locations/")).json()) as Record<string, unknown>[];
    const header = parseCsv(await (await get("/api/2/locations/?format=csv")).text())[0]!;

    expect([...header].sort()).toEqual(expectedColumns(item!));
  });

  it("has one row per location, joined to its food bank by foodbank_slug", async () => {
    const res = await get("/api/2/locations/?format=csv");
    const records = csvRecords(await res.text());

    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="locations.csv"');
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300, s-maxage=2419200");
    expect(records.map((r) => r.slug)).toEqual(["amesbury", "st-johns"]);
    expect(records[0]).toMatchObject({
      phone: "01722 411900",
      address: "2 Low Street\r\nSP2 2BB",
      latitude: "51.08",
      longitude: "-1.80",
      foodbank_slug: "salisbury",
      politics_mp: "John Glen",
      politics_mp_parl_id: "4051",
    });
  });

  it("400s csv on the search", async () => {
    expect((await get("/api/2/locations/search/?lat_lng=51.07,-1.79&format=csv")).status).toBe(400);
  });
});
