import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_SQL as SCHEMA } from "@givefood/db/src/schema.testkit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../../index";
import { csvRecords, expectedColumns, parseCsv } from "../../lib/apiCsv.testkit";
import type { AppEnv } from "../../types";

// routes/api2/donationpoints.ts's list endpoint -- GET /api/2/donationpoints/,
// ported from gfapi2/views.py's `donationpoints`. The sibling search endpoint
// on the same router was uncovered until github #48; it now has the block at
// the bottom of this file, which covers the one behaviour #48 changed and
// nothing else.
//
// WHY THIS FILE EXISTS. getAllOpenDonationPoints was `SELECT *` over
// foodbankdonationpoint_full, a ~41-column view, for 5,727 open rows -- and
// this handler names eleven fields off each row and ignores the rest.
// Measured against production D1: 10.6 MB of result payload -> 3.3 MB and a
// server-reported ~300 ms -> ~79 ms, with rows_read unchanged at 11,454, so
// nothing about D1 billing moves. The query is now projected.
//
// The claim that has to be defended is "no response byte moved", and the only
// honest way to defend it is to assert the WHOLE BODY. Every field below is
// read off a column that a hand-written thirteen-name projection could silently
// omit; a missing one does not throw, it publishes `null`. Three are worth
// watching in particular, because they do not come off the donation-point row
// at all -- foodbank_name, foodbank_slug and foodbank_network reach it
// through the view's LEFT JOIN onto the parent food bank (0019 dropped the
// denormalised copies), so a projection that named the dropped columns would
// fail to prepare and one that dropped the joined ones publishes nulls.
//
// THIS FILE WAS WRITTEN BEFORE THE PROJECTION AND RUN GREEN AGAINST THE
// `SELECT *` VERSION FIRST, then re-run against the projected one. That
// order is the whole evidence: an expectation written after a change can
// only say what the code now does, not that it still does what it did.
//
// REAL EVERYTHING (real app, real router, real migrations), same harness as
// routes/api2/locations.test.ts and routes/public/sitemaps.test.ts.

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

interface FoodbankSeed {
  id: number;
  slug: string;
  name: string;
  network?: string;
  deliveryAddress?: string | null;
  deliveryLatLng?: string | null;
}

function seedFoodbank(s: FoodbankSeed): void {
  db.prepare(
    `INSERT OR IGNORE INTO parliamentaryconstituency (id, name, slug, country, mp, mp_party, mp_parl_id, centroid)
     VALUES (4001, 'Salisbury', 'salisbury', 'England', 'John Glen', 'Conservative', 4051, '51.07,-1.79')`,
  ).run();
  db.prepare(
    `INSERT INTO foodbank (id, uuid, name, slug, address, postcode, country, lat_lng,
       delivery_address, delivery_lat_lng, network, charity_just_foodbank, contact_email,
       phone_number, url, shopping_list_url, address_is_administrative, days_between_needs, parliamentary_constituency_id, created, modified)
     VALUES (?, ?, ?, ?, '1 High Street', 'SP1 1AA', 'England', '51.07,-1.79',
       ?, ?, ?, 0, ?, '01722 411900', ?, ?, 0, 14, 4001,
       '2020-01-01 00:00:00.000000', '2020-01-01 00:00:00.000000')`,
  ).run(
    s.id,
    String(s.id).padStart(32, "a"),
    s.name,
    s.slug,
    s.deliveryAddress ?? null,
    s.deliveryLatLng ?? null,
    s.network ?? "Trussell Trust",
    `info@${s.slug}.invalid`,
    `https://${s.slug}.invalid/`,
    `https://${s.slug}.invalid/list/`,
  );
}

interface DonationPointSeed {
  id: number;
  foodbankId: number;
  slug: string;
  name: string;
  latitude: number;
  phone?: string | null;
  url?: string | null;
  company?: string | null;
  companySlug?: string | null;
}

// Every column the ETL writes, including the ones the geojson feed must NOT
// publish: opening_hours (which the search does publish, givefood/apps#19), notes, plus_code_*, place_id, county/ward/district,
// store_id and the three flag columns are all filled with recognisable
// values, so a projection that widened back to `SELECT *` and a handler that
// started spreading the row would both show up in the body assertions below.
function seedDonationPoint(s: DonationPointSeed): void {
  db.prepare(
    `INSERT INTO foodbankdonationpoint (id, uuid, foodbank_id, name, slug, address, postcode,
       country, lat_lng, latitude, longitude, place_id, plus_code_compound, plus_code_global,
       place_has_photo, county, district, ward, lsoa, msoa,
       parliamentary_constituency_id, in_store_only, phone_number, url, opening_hours,
       wheelchair_accessible, company, company_slug, store_id, notes, modified)
     VALUES (?, ?, ?, ?, ?, '12 Castle Street', 'SP1 3TA', 'England', ?, ?, -1.79,
       'ChIJdd4hrwug2EcRmSrV3Vo6llI', 'PLUSCODECOMPOUND', 'PLUSCODEGLOBAL', 1,
       'Wiltshire', 'Salisbury District', 'Bemerton Ward', 'E01032015', 'E02006697',
       4001, 1, ?, ?, 'Mon-Sat 08:00-20:00', 1, ?, ?, 'STORE-4471',
       'Internal note, never published', '2026-08-14 11:02:03.918000')`,
  ).run(
    s.id,
    String(s.id).padStart(32, "d"),
    s.foodbankId,
    s.name,
    s.slug,
    `${s.latitude},-1.79`,
    s.latitude,
    s.phone === undefined ? "01722 000000" : s.phone,
    s.url === undefined ? "https://tesco.invalid/store/?utm_source=spam" : s.url,
    s.company === undefined ? "Tesco" : s.company,
    s.companySlug === undefined ? "tesco" : s.companySlug,
  );
}

// Latitudes DESCEND while ids ascend, so rowid order and a (latitude,
// longitude) index's order are two different sequences here. The endpoint
// has no ORDER BY -- Django's queryset has none either -- so whichever the
// engine picks is what ~5,700 features come back in, and the whole-body
// assertions below pin it. A projection narrow enough to change the query
// plan would reorder the live feed silently; this is what would catch that.
function seed(): void {
  seedFoodbank({ id: 1, slug: "salisbury", name: "Salisbury" });
  // A second food bank with a delivery address, for the endpoint's second
  // loop. Untouched by the projection, but it shares the feature array, so
  // leaving it out would let a whole-body assertion pass over half the body.
  seedFoodbank({
    id: 2,
    slug: "westbury",
    name: "Westbury",
    network: "IFAN",
    deliveryAddress: "Depot Road\r\nBA13 3AA",
    deliveryLatLng: "51.26,-2.19",
  });
  seedDonationPoint({ id: 11, foodbankId: 1, slug: "tesco-extra", name: "Tesco Extra", latitude: 51.03 });
  // No url, no phone and no company: `web` falls to Python's literal `False`
  // (not null) through urlWithRefDonationPoint, `telephone` to null, and
  // company/company_slug (github #89) to null.
  seedDonationPoint({
    id: 13,
    foodbankId: 2,
    slug: "aldi",
    name: "Aldi Westbury",
    latitude: 51.01,
    phone: null,
    url: null,
    company: null,
    companySlug: null,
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

describe("api2 donationpoints -- GET /api/2/donationpoints/", () => {
  // THE WHOLE BODY. Every key and every value the endpoint publishes, in
  // emission order, over a fixture of two donation points followed by a
  // delivery-address food bank.
  it("publishes every field, for every donation point, then the delivery addresses", async () => {
    const res = await get("/api/2/donationpoints/");

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(await res.text())).toEqual({
      type: "FeatureCollection",
      features: [
        // Tesco (id 11) before Aldi (id 13), in rowid order: the scan has
        // no WHERE and no ORDER BY -- Django's queryset has none either -- so
        // the engine returns the table as stored. Pinned, not tidied -- this
        // is the order ~5,700 live features come back in.
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [-1.79, 51.03] },
          properties: {
            name: "Tesco Extra",
            slug: "tesco-extra",
            company: "Tesco",
            company_slug: "tesco",
            address: "12 Castle Street\r\nSP1 3TA",
            url: `${ORIGIN}/needs/at/salisbury/donationpoint/tesco-extra/`,
            network: "Trussell Trust",
            telephone: "01722 000000",
            // urlWithRefDonationPoint: utm_* stripped, ref= appended.
            web: "https://tesco.invalid/store/?ref=givefood.org.uk",
            foodbank: "Salisbury",
            foodbank_full_name: "Salisbury Foodbank", // github #96
            foodbank_slug: "salisbury",
            foodbank_url: `${ORIGIN}/needs/at/salisbury/`,
            parliamentary_constituency: "Salisbury",
          },
        },
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [-1.79, 51.01] },
          properties: {
            name: "Aldi Westbury",
            slug: "aldi",
            company: null,
            company_slug: null,
            address: "12 Castle Street\r\nSP1 3TA", // fullAddressUnconditional joins with CRLF, verbatim from Django
            url: `${ORIGIN}/needs/at/westbury/donationpoint/aldi/`,
            // Off the parent food bank, through the view's LEFT JOIN --
            // foodbank_network, one of the three columns 0019 dropped from
            // the base table.
            network: "IFAN",
            telephone: null,
            web: false, // Python's `return False`, not null -- see urlWithRefDonationPoint
            foodbank: "Westbury",
            foodbank_full_name: "Westbury Foodbank", // github #96
            foodbank_slug: "westbury",
            foodbank_url: `${ORIGIN}/needs/at/westbury/`,
            parliamentary_constituency: "Salisbury",
          },
        },
        {
          type: "Feature",
          geometry: { type: "Point", coordinates: [-2.19, 51.26] },
          properties: {
            name: "Westbury delivery address",
            slug: "westbury",
            company: null,
            company_slug: null,
            address: "Depot Road\r\nBA13 3AA", // the delivery address, not the food bank's own
            url: `${ORIGIN}/needs/at/westbury/`,
            network: "IFAN",
            telephone: "01722 411900",
            web: "https://westbury.invalid/?ref=givefood.org.uk",
            foodbank: "Westbury",
            foodbank_full_name: "Westbury Foodbank", // github #96
            foodbank_slug: "westbury",
            foodbank_url: `${ORIGIN}/needs/at/westbury/`,
            parliamentary_constituency: null, // not the main address's
          },
        },
      ],
    });
  });

  // THE POINT OF THE CHANGE, stated as a negative that cannot be satisfied
  // vacuously: none of the ~30 unread columns reach the body, AND the rows
  // that carry them still do. `not.toContain` alone would also pass if the
  // endpoint returned an empty FeatureCollection.
  it("never emits any of the columns the projection drops", async () => {
    const body = await (await get("/api/2/donationpoints/")).text();

    expect(body).toContain('"slug": "tesco-extra"');
    for (const unread of [
      "Mon-Sat 08:00-20:00", // opening_hours
      "Internal note, never published", // notes
      "ChIJdd4hrwug2EcRmSrV3Vo6llI", // place_id
      "PLUSCODECOMPOUND",
      "PLUSCODEGLOBAL",
      "Wiltshire", // county
      "Salisbury District",
      "Bemerton Ward",
      "E01032015", // lsoa
      "E02006697", // msoa
      "STORE-4471", // store_id
      "wheelchair_accessible",
      "in_store_only",
      "2026-08-14", // modified
    ]) {
      expect(body).not.toContain(unread);
    }
  });

  // github #89. company_slug is derived from company with Django's slugify,
  // the way the public donation points page builds the icon path, rather
  // than read from the company_slug column: in production one open
  // Sainsbury's has company set and company_slug NULL, and the apostrophe and
  // ampersand are where a looser slugify would miss the icon file.
  it("derives company_slug from company, matching the icon filenames", async () => {
    seedDonationPoint({ id: 15, foodbankId: 1, slug: "local", name: "Sainsbury's Local", latitude: 51.004, company: "Sainsbury's", companySlug: null });
    seedDonationPoint({ id: 16, foodbankId: 1, slug: "ms", name: "M&S Simply Food", latitude: 51.003, company: "Marks & Spencer", companySlug: "marks-spencer" });
    seedDonationPoint({ id: 17, foodbankId: 1, slug: "blank", name: "Blank Company", latitude: 51.002, company: "", companySlug: "" });

    const body = JSON.parse(await (await get("/api/2/donationpoints/")).text()) as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    const props = (slug: string) => body.features.find((f) => f.properties.slug === slug)!.properties;

    expect(props("local")).toMatchObject({ company: "Sainsbury's", company_slug: "sainsburys" });
    expect(props("ms")).toMatchObject({ company: "Marks & Spencer", company_slug: "marks-spencer" });
    expect(props("blank")).toMatchObject({ company: null, company_slug: null });
  });

  // A donation point whose parent row is gone keeps its place in the feed
  // with null parent fields rather than vanishing -- the view's JOIN is LEFT,
  // and the projection names the joined columns, so both halves of that have
  // to survive. Seeded here rather than in seed() because it is the only case
  // that needs an orphan.
  it("keeps an orphaned donation point, with null parent fields", async () => {
    seedDonationPoint({ id: 14, foodbankId: 999, slug: "orphan", name: "Orphaned Co-op", latitude: 51.005 });

    const body = JSON.parse(await (await get("/api/2/donationpoints/")).text()) as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    const orphan = body.features.find((f) => f.properties.slug === "orphan");

    expect(orphan).toBeDefined();
    expect(orphan!.properties.foodbank).toBeNull();
    // github #96: null like `foodbank`, not "null Foodbank".
    expect(orphan!.properties.foodbank_full_name).toBeNull();
    expect(orphan!.properties.network).toBeNull();
    // Current behaviour, pinned rather than wished away: the URL interpolates
    // the null slug, exactly as getAllOpenDonationPointSlugs' own orphan case
    // does for the sitemap.
    expect(orphan!.properties.foodbank_url).toBe(`${ORIGIN}/needs/at/null/`);
  });

  // Widnes, 2 Dec 2026: an admin save wrote a delivery address with no
  // point, and parseLatLng(null) 500'd the whole endpoint. One food bank's
  // bad row now costs only its own delivery feature.
  it("skips a delivery address that has no lat_lng instead of 500ing", async () => {
    seedFoodbank({ id: 3, slug: "widnes", name: "Widnes", deliveryAddress: "St Bede's Club\r\nWA8 6EL", deliveryLatLng: null });
    const res = await get("/api/2/donationpoints/");

    expect(res.status).toBe(200);
    const names = (JSON.parse(await res.text()) as { features: { properties: { name: string } }[] }).features.map((f) => f.properties.name);
    expect(names).toContain("Westbury delivery address");
    expect(names).not.toContain("Widnes delivery address");
  });

  it("sets the week-long public cache headers and the CORS header", async () => {
    const res = await get("/api/2/donationpoints/");

    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300, s-maxage=604800");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  // THE PROJECTION ITSELF. Everything above is equally true of the `SELECT *`
  // this replaced -- that is exactly why this file was run green against it
  // first -- so a revert would be invisible without looking at the statement
  // that reached the engine.
  it("issues one projected query against the view, not SELECT *", async () => {
    await get("/api/2/donationpoints/");

    const queries = prepared.filter((sql) => sql.includes("foodbankdonationpoint"));
    expect(queries).toHaveLength(1);
    expect(queries[0]).not.toContain("SELECT *");
    expect(queries[0]).toMatch(/FROM foodbankdonationpoint_full$/);
  });
});

// ===========================================================================
// GET /api/2/donationpoints/search/ -- github #48
// ===========================================================================
// Ranking and hydration are separate D1 reads, so a row deleted between them
// is ranked and then not found. The handler used to assert `!` on those
// lookups, so the miss became a TypeError and a 500 for the whole search. It
// now drops the entry -- the result Django reaches by construction, since it
// ranks and hydrates in one queryset.
describe("api2 donationpoints -- GET /api/2/donationpoints/search/ when a row vanishes mid-request", () => {
  // The list fixture carries no needs, because the list endpoint does not
  // read them. The search endpoint does, through the PARENT food bank. Until
  // github #103 fixed frozen bug B12, a parent with no need 500ed every search
  // below for a reason that has nothing to do with #48. The last test below is
  // that fix.
  const prepareForSearch = (): void => {
    db.exec(`
      INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
        VALUES (700, '00000000000000000000000000000700', 1, 'Pasta', 'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000'),
               (701, '00000000000000000000000000000701', 2, 'Rice',  'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
      UPDATE foodbank SET latest_need_id = 700 WHERE id = 1;
      UPDATE foodbank SET latest_need_id = 701 WHERE id = 2;
    `);
  };

  const search = async (): Promise<Array<{ slug: string; type: string; distance_m: number }>> => {
    const res = await get("/api/2/donationpoints/search/?lat_lng=51.03,-1.79");
    expect(res.status).toBe(200);
    return (await res.json()) as Array<{ slug: string; type: string; distance_m: number }>;
  };

  it("ranks both donation points", async () => {
    prepareForSearch();

    const body = await search();

    expect(body.map((r) => r.slug).sort()).toEqual(["aldi", "tesco-extra"]);
  });

  it("drops the vanished donation point and leaves the other with its own distance", async () => {
    prepareForSearch();
    const whole = await search();

    onPrepare = (sql) => {
      if (sql.includes("FROM foodbankdonationpoint_full WHERE id IN")) db.exec("DELETE FROM foodbankdonationpoint WHERE id = 11");
    };
    const afterDelete = await search();

    // A 200 with the survivor in it, not a 500 with nothing.
    expect(afterDelete.map((r) => r.slug)).toEqual(whole.map((r) => r.slug).filter((slug) => slug !== "tesco-extra"));
    for (const row of afterDelete) {
      expect(row.distance_m, row.slug).toBe(whole.find((r) => r.slug === row.slug)!.distance_m);
    }
  });

  // FORMERLY FROZEN BUG B12 (github #103). Django dereferences the parent
  // food bank's latest_need unguarded, so one food bank with no published
  // need 500ed every donation point search near it. Its donation points now
  // answer with the "Unknown" need, with the same keys, and the other food
  // bank's are untouched.
  it("answers when a parent food bank has no latest need, with \"Unknown\" for its points -- B12 fixed", async () => {
    prepareForSearch();
    type Row = Record<string, unknown> & { slug: string; needs: { needs: string } };
    const withNeed = (await search()) as unknown as Row[];
    db.exec("UPDATE foodbank SET latest_need_id = NULL WHERE id = 2");

    const body = (await search()) as unknown as Row[];

    expect(body.map((r) => r.slug)).toEqual(withNeed.map((r) => r.slug));
    let unknown = 0;
    for (const row of body) {
      const before = withNeed.find((r) => r.slug === row.slug)!;
      expect(Object.keys(row), row.slug).toEqual(Object.keys(before));
      if (before.needs.needs === "Rice") {
        unknown++;
        expect(row.needs, row.slug).toEqual({ id: null, needs: "Unknown", excess: null, number: 0, found: null });
      } else {
        expect(row.needs, row.slug).toEqual(before.needs);
      }
    }
    expect(unknown).toBeGreaterThan(0);
    expect(unknown).toBeLessThan(body.length);
  });
});

// ===========================================================================
// GET /api/2/donationpoints/search/ -- github #89, company and company_slug
// ===========================================================================
describe("api2 donationpoints -- GET /api/2/donationpoints/search/ company fields", () => {
  it("gives donation points their company, and locations null for both", async () => {
    db.exec(`
      INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
        VALUES (700, '00000000000000000000000000000700', 1, 'Pasta', 'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000'),
               (701, '00000000000000000000000000000701', 2, 'Rice',  'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
      UPDATE foodbank SET latest_need_id = 700 WHERE id = 1;
      UPDATE foodbank SET latest_need_id = 701 WHERE id = 2;
      INSERT INTO foodbanklocation (id, uuid, foodbank_id, name, slug, address, postcode, country, lat_lng,
          latitude, longitude, is_donation_point, parliamentary_constituency_id, modified, edited)
        VALUES (40, '${"4".repeat(32)}', 1, 'Church Hall', 'church-hall', '10 Church Lane', 'SP2 7RB', 'England',
          '51.025,-1.79', 51.025, -1.79, 1, 4001, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
    `);
    seedDonationPoint({ id: 15, foodbankId: 1, slug: "local", name: "Sainsbury's Local", latitude: 51.02, company: "Sainsbury's", companySlug: null });

    const res = await get("/api/2/donationpoints/search/?lat_lng=51.03,-1.79");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<Record<string, unknown>>;
    const bySlug = Object.fromEntries(body.map((r) => [r.slug, r]));

    expect(Object.keys(bySlug).sort()).toEqual(["aldi", "church-hall", "local", "tesco-extra"]);
    expect(bySlug["tesco-extra"]).toMatchObject({ type: "donationpoint", company: "Tesco", company_slug: "tesco" });
    expect(bySlug["local"]).toMatchObject({ type: "donationpoint", company: "Sainsbury's", company_slug: "sainsburys" });
    expect(bySlug["aldi"]).toMatchObject({ type: "donationpoint", company: null, company_slug: null });
    expect(bySlug["church-hall"]).toMatchObject({ type: "location", company: null, company_slug: null });
    // Right after name, on both kinds, so every result has the same keys in
    // the same order.
    for (const row of body) {
      const keys = Object.keys(row);
      expect(keys.slice(keys.indexOf("name") + 1, keys.indexOf("name") + 3), String(row.slug)).toEqual(["company", "company_slug"]);
    }
  });
});

// ===========================================================================
// GET /api/2/donationpoints/search/ -- url, the place's own website
// ===========================================================================
describe("api2 donationpoints -- GET /api/2/donationpoints/search/ url", () => {
  it("gives donation points their website as stored, and null when they have none or are a location", async () => {
    db.exec(`
      INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
        VALUES (700, '00000000000000000000000000000700', 1, 'Pasta', 'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000'),
               (701, '00000000000000000000000000000701', 2, 'Rice',  'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
      UPDATE foodbank SET latest_need_id = 700 WHERE id = 1;
      UPDATE foodbank SET latest_need_id = 701 WHERE id = 2;
      INSERT INTO foodbanklocation (id, uuid, foodbank_id, name, slug, address, postcode, country, lat_lng,
          latitude, longitude, is_donation_point, parliamentary_constituency_id, modified, edited)
        VALUES (40, '${"4".repeat(32)}', 1, 'Church Hall', 'church-hall', '10 Church Lane', 'SP2 7RB', 'England',
          '51.025,-1.79', 51.025, -1.79, 1, 4001, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
    `);
    seedDonationPoint({ id: 15, foodbankId: 1, slug: "blank", name: "Blank Website", latitude: 51.02, url: "" });

    const res = await get("/api/2/donationpoints/search/?lat_lng=51.03,-1.79");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<Record<string, unknown>>;
    const bySlug = Object.fromEntries(body.map((r) => [r.slug, r]));

    expect(Object.keys(bySlug).sort()).toEqual(["aldi", "blank", "church-hall", "tesco-extra"]);
    // As stored: no ref parameter added and the utm_ one not stripped, the
    // same value as `urls.homepage` (kept as it was).
    expect(bySlug["tesco-extra"]!.url).toBe("https://tesco.invalid/store/?utm_source=spam");
    expect(bySlug["tesco-extra"]!.urls).toEqual({
      html: `${ORIGIN}/needs/at/salisbury/donationpoint/tesco-extra/`,
      homepage: "https://tesco.invalid/store/?utm_source=spam",
    });
    expect(bySlug["aldi"]!.url).toBeNull();
    expect(bySlug["blank"]!.url).toBeNull();
    expect(bySlug["church-hall"]!.url).toBeNull();
    // Every result has the key, right before `urls`.
    for (const row of body) {
      const keys = Object.keys(row);
      expect(keys.slice(-2), String(row.slug)).toEqual(["url", "urls"]);
    }
  });

  it("gives donation points their opening hours, and null when they have none or are a location (givefood/apps#19)", async () => {
    db.exec(`
      INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
        VALUES (700, '00000000000000000000000000000700', 1, 'Pasta', 'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000'),
               (701, '00000000000000000000000000000701', 2, 'Rice',  'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
      UPDATE foodbank SET latest_need_id = 700 WHERE id = 1;
      UPDATE foodbank SET latest_need_id = 701 WHERE id = 2;
      INSERT INTO foodbanklocation (id, uuid, foodbank_id, name, slug, address, postcode, country, lat_lng,
          latitude, longitude, is_donation_point, parliamentary_constituency_id, modified, edited)
        VALUES (40, '${"4".repeat(32)}', 1, 'Church Hall', 'church-hall', '10 Church Lane', 'SP2 7RB', 'England',
          '51.025,-1.79', 51.025, -1.79, 1, 4001, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
    `);
    seedDonationPoint({ id: 15, foodbankId: 1, slug: "blank", name: "No Hours", latitude: 51.02 });
    db.exec(`UPDATE foodbankdonationpoint SET opening_hours = '' WHERE id = 15`);

    const res = await get("/api/2/donationpoints/search/?lat_lng=51.03,-1.79");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<Record<string, unknown>>;
    const bySlug = Object.fromEntries(body.map((r) => [r.slug, r]));

    expect(bySlug["tesco-extra"]!.opening_hours).toBe("Mon-Sat 08:00-20:00");
    expect(bySlug["blank"]!.opening_hours).toBeNull();
    expect(bySlug["church-hall"]!.opening_hours).toBeNull();
    // Every result has the key, between `phone` (or a location's `email`)
    // and `url`.
    for (const row of body) {
      const keys = Object.keys(row);
      expect(keys.slice(-4), String(row.slug)).toEqual(["opening_hours", "bank_holidays", "url", "urls"]);
    }
  });

  // The same list as on /api/2/foodbank/{slug}/'s donation points, so the
  // apps' cards don't say "Open until 11pm" on Christmas Day.
  it("publishes the bank holidays of each donation point's own country, and none for a location", async () => {
    db.exec(`
      INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
        VALUES (700, '00000000000000000000000000000700', 1, 'Pasta', 'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
      UPDATE foodbank SET latest_need_id = 700 WHERE id = 1;
      INSERT INTO foodbanklocation (id, uuid, foodbank_id, name, slug, address, postcode, country, lat_lng,
          latitude, longitude, is_donation_point, parliamentary_constituency_id, modified, edited)
        VALUES (40, '${"4".repeat(32)}', 1, 'Church Hall', 'church-hall', '10 Church Lane', 'SP2 7RB', 'England',
          '51.025,-1.79', 51.025, -1.79, 1, 4001, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
    `);
    seedDonationPoint({ id: 15, foodbankId: 1, slug: "scottish", name: "Scottish", latitude: 51.02 });
    seedDonationPoint({ id: 16, foodbankId: 1, slug: "manx", name: "Manx", latitude: 51.021 });
    db.exec(`UPDATE foodbankdonationpoint SET country = 'Scotland' WHERE id = 15`);
    db.exec(`UPDATE foodbankdonationpoint SET country = 'Isle of Man' WHERE id = 16`);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2027-01-01T12:00:00Z"));
      const res = await get("/api/2/donationpoints/search/?lat_lng=51.03,-1.79");
      expect(res.status).toBe(200);
      const body = (await res.json()) as Array<Record<string, unknown>>;
      const bySlug = Object.fromEntries(body.map((r) => [r.slug, r.bank_holidays]));
      expect(bySlug["tesco-extra"]).toEqual([{ date: "2027-01-01", title: "New Year’s Day" }]);
      expect(bySlug["scottish"]).toEqual([
        { date: "2027-01-01", title: "New Year’s Day" },
        { date: "2027-01-04", title: "2nd January" },
      ]);
      expect(bySlug["manx"]).toEqual([]);
      expect(bySlug["church-hall"]).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("publishes a null url in XML and YAML too", async () => {
    db.exec(`
      INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
        VALUES (700, '00000000000000000000000000000700', 1, 'Pasta', 'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000'),
               (701, '00000000000000000000000000000701', 2, 'Rice',  'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
      UPDATE foodbank SET latest_need_id = 700 WHERE id = 1;
      UPDATE foodbank SET latest_need_id = 701 WHERE id = 2;
    `);
    const xml = await (await get("/api/2/donationpoints/search/?lat_lng=51.03,-1.79&format=xml")).text();
    expect(xml).toContain("<url>https://tesco.invalid/store/?utm_source=spam</url>");
    const yaml = await (await get("/api/2/donationpoints/search/?lat_lng=51.03,-1.79&format=yaml")).text();
    expect(yaml).toMatch(/^ {2}url: null$/m);
  });
});

// ===========================================================================
// full_name -- github #96
// ===========================================================================
// The parent food bank's display name: `foodbank_full_name` beside the bare
// `foodbank` string in the geojson feed (covered whole-body above for the
// ordinary names), `foodbank.full_name` in the search. "Salvation Army" is on
// fullNameFoodbank()'s DONT_APPEND_FOOD_BANK list and must not gain
// " Foodbank".
describe("api2 donationpoints -- full_name (github #96)", () => {
  const seedSalvationArmy = (): void => {
    seedFoodbank({ id: 3, slug: "salvation-army", name: "Salvation Army", deliveryAddress: "Citadel Yard", deliveryLatLng: "51.30,-1.79" });
    seedDonationPoint({ id: 16, foodbankId: 3, slug: "citadel-spar", name: "Citadel Spar", latitude: 51.031 });
    db.exec(`
      INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
        VALUES (700, '00000000000000000000000000000700', 1, 'Pasta', 'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000'),
               (701, '00000000000000000000000000000701', 2, 'Rice',  'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000'),
               (703, '00000000000000000000000000000703', 3, 'Tea',   'manual', 1, '2026-01-01 00:00:00.000000', '2026-01-01 00:00:00.000000');
      UPDATE foodbank SET latest_need_id = 700 WHERE id = 1;
      UPDATE foodbank SET latest_need_id = 701 WHERE id = 2;
      UPDATE foodbank SET latest_need_id = 703 WHERE id = 3;
    `);
  };

  it("leaves a name on the exception list alone in the geojson feed, delivery addresses included", async () => {
    seedSalvationArmy();
    const geo = JSON.parse(await (await get("/api/2/donationpoints/")).text()) as {
      features: Array<{ properties: Record<string, unknown> }>;
    };
    const salvation = geo.features.filter((f) => f.properties.foodbank_slug === "salvation-army").map((f) => f.properties);
    expect(salvation.map((p) => p.name).sort()).toEqual(["Citadel Spar", "Salvation Army delivery address"]);
    for (const p of salvation) expect(p).toMatchObject({ foodbank: "Salvation Army", foodbank_full_name: "Salvation Army" });
  });

  it("adds foodbank.full_name to /api/2/donationpoints/search/", async () => {
    seedSalvationArmy();
    const res = await get("/api/2/donationpoints/search/?lat_lng=51.03,-1.79");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Array<{ slug: string; foodbank: Record<string, unknown> }>;
    const bySlug = new Map(body.map((r) => [r.slug, r.foodbank]));
    expect(bySlug.get("citadel-spar")).toMatchObject({ name: "Salvation Army", full_name: "Salvation Army" });
    expect(bySlug.get("tesco-extra")).toMatchObject({ name: "Salisbury", full_name: "Salisbury Foodbank" });
    expect(bySlug.get("aldi")).toMatchObject({ name: "Westbury", full_name: "Westbury Foodbank" });
  });
});

// GET /api/2/donationpoints/?format=csv -- lib/apiCsv.ts. The header is pinned in full because
// its ORDER is the contract: a column may only ever be added at the end.
describe("api2 donationpoints -- GET /api/2/donationpoints/?format=csv", () => {
  it("pins the columns and their order", async () => {
    expect(parseCsv(await (await get("/api/2/donationpoints/?format=csv")).text())[0]).toEqual([
      "name",
      "slug",
      "company",
      "company_slug",
      "address",
      "latitude",
      "longitude",
      "url",
      "network",
      "telephone",
      "web",
      "foodbank",
      "foodbank_full_name",
      "foodbank_slug",
      "foodbank_url",
      "parliamentary_constituency",
    ]);
  });

  it("has a column for every GeoJSON property, plus the point", async () => {
    const geo = (await (await get("/api/2/donationpoints/")).json()) as { features: { properties: Record<string, unknown> }[] };
    const header = parseCsv(await (await get("/api/2/donationpoints/?format=csv")).text())[0]!;

    expect([...header].sort()).toEqual(expectedColumns({ ...geo.features[0]!.properties, lat_lng: "" }));
  });

  it("has the GeoJSON's features in its order, with an empty cell for no website", async () => {
    const res = await get("/api/2/donationpoints/?format=csv");
    const records = csvRecords(await res.text());

    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="donationpoints.csv"');
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300, s-maxage=604800");
    expect(records.map((r) => r.name)).toEqual(["Tesco Extra", "Aldi Westbury", "Westbury delivery address"]);
    expect(records[0]).toMatchObject({ latitude: "51.03", longitude: "-1.79", company_slug: "tesco", foodbank_slug: "salisbury" });
    expect(records[1]).toMatchObject({ company: "", telephone: "", web: "", foodbank_slug: "westbury" });
    expect(records[2]).toMatchObject({ address: "Depot Road\r\nBA13 3AA", latitude: "51.26", longitude: "-2.19", parliamentary_constituency: "" });
  });

  it("still 400s unknown formats, and csv on the search", async () => {
    for (const format of ["JSON", "rss", "CSV", ""]) {
      expect((await get(`/api/2/donationpoints/?format=${format}`)).status, format).toBe(400);
    }
    expect((await get("/api/2/donationpoints/search/?lat_lng=51.07,-1.79&format=csv")).status).toBe(400);
  });
});

// ?format=json, xml and yaml, added for the data repository. The same entries
// and fields as the GeoJSON, flat, so all five formats can be used alike.
describe("api2 donationpoints -- GET /api/2/donationpoints/?format=json, xml and yaml", () => {
  type Geo = { features: { geometry: { coordinates: [number, number] }; properties: Record<string, unknown> }[] };

  it("lists the GeoJSON's entries, in its order, with lat_lng, and null for no website", async () => {
    const res = await get("/api/2/donationpoints/?format=json");
    const items = (await res.json()) as Record<string, unknown>[];
    const geo = (await (await get("/api/2/donationpoints/")).json()) as Geo;

    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300, s-maxage=604800");
    expect(items.map((item) => item.name)).toEqual(["Tesco Extra", "Aldi Westbury", "Westbury delivery address"]);
    expect(items).toEqual(
      geo.features.map(({ geometry, properties }) => ({
        ...properties,
        web: properties.web === false ? null : properties.web,
        lat_lng: [...geometry.coordinates].reverse().join(","),
      })),
    );
    expect(items[1]!.web).toBeNull();
  });

  // GeoJSON was this endpoint's only format for years, so a request that names
  // none must go on getting it.
  it("still answers a request with no format in GeoJSON", async () => {
    const bare = await (await get("/api/2/donationpoints/")).text();

    expect(JSON.parse(bare).type).toBe("FeatureCollection");
    expect(bare).toBe(await (await get("/api/2/donationpoints/?format=geojson")).text());
  });

  it("names each XML item <donationpoint>, not <None>", async () => {
    const res = await get("/api/2/donationpoints/?format=xml");
    const xml = await res.text();

    expect(res.headers.get("Content-Type")).toBe("text/xml");
    expect(xml).toContain("<donationpoints>\n    <donationpoint>\n        <name>Tesco Extra</name>");
    expect(xml.match(/<donationpoint>/g)).toHaveLength(3);
    expect(xml).toContain("<web/>");
    expect(xml).not.toContain("<None>");
  });

  it("lists the same entries as YAML", async () => {
    const res = await get("/api/2/donationpoints/?format=yaml");
    const yaml = await res.text();

    expect(res.headers.get("Content-Type")).toBe("text/yaml");
    expect(yaml.match(/^- address:/gm)).toHaveLength(3);
    expect(yaml).toContain("name: Westbury delivery address");
    expect(yaml).toContain("web: null");
  });

  // The search's XML items keep Django's <None> (frozen bug B1).
  it("leaves the search's XML element name alone", async () => {
    expect(await (await get("/api/2/donationpoints/search/?lat_lng=51.07,-1.79&format=xml")).text()).toContain("<None>");
  });
});
