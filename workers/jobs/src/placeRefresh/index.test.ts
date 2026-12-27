import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MIGRATIONS_SQL } from "@givefood/db/src/schema.testkit";
import { enqueuePlaceRefresh, fieldMask, handlePlaceRefresh, openingHoursText, refreshBatchSize } from "./index";
import type { Env } from "../../worker-configuration";
// @ts-ignore -- node:sqlite has no declarations under this Worker's tsconfig;
// same suppression as mediaBackfill/placePhoto.test.ts.
import { DatabaseSync } from "node:sqlite";

// placeRefresh/index.ts against the real migrations in node:sqlite, with only
// fetch (Google, which is billed) and the R2 bucket faked. What matters most
// here is what each place BUYS: the field mask sets the SKU, the admin's
// photo delete must never be undone, and Google saying nothing must never
// wipe what we hold.

type Row = Record<string, unknown>;

let db: { exec(sql: string): void; prepare(sql: string): { all(...p: unknown[]): Row[]; get(...p: unknown[]): Row | undefined; run(...p: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint } } };

function d1Session(): unknown {
  function statement(sql: string, params: unknown[]): unknown {
    return {
      bind: (...values: unknown[]) => statement(sql, values),
      first: async () => db.prepare(sql).get(...params) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...params), success: true, meta: {} }),
      run: async () => {
        const r = db.prepare(sql).run(...params);
        return { success: true, meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
    };
  }
  return { prepare: (sql: string) => statement(sql, []), getBookmark: () => null };
}

let media: Map<string, { etag: string; body: Uint8Array }>;
let etagFor: (body: Uint8Array) => string;
let purged: unknown[];
let sent: unknown[];
let fetches: { url: string; mask: string | null }[];
let details: Map<string, { status: number; body: unknown }>;
let searches: Record<string, unknown>[];
let found: { status: number; places: unknown[]; venue: unknown[] };
let photoBytes: Uint8Array;
let env: Env;

function seed(): void {
  const fb = (id: number, slug: string, placeId: string | null, hasPhoto: number | null, admin = 0) =>
    db.prepare(
      `INSERT INTO foodbank (id, uuid, name, slug, address, postcode, country, lat_lng, charity_just_foodbank,
         contact_email, url, shopping_list_url, place_id, place_has_photo, address_is_administrative,
         days_between_needs, created, modified)
       VALUES (?, ?, ?, ?, '1 High St', 'SP1 1AA', 'England', '51,-1', 0, 'a@b.example', 'https://x.example/',
         'https://x.example/list/', ?, ?, ?, 14, '2020-01-01 00:00:00.000000', '2026-08-01 00:00:00.000000')`,
    ).run(id, `uuid-${slug}`, `${slug} Foodbank`, slug, placeId, hasPhoto, admin);
  const dp = (id: number, foodbankId: number, slug: string, placeId: string | null, hasPhoto: number | null, hours: string | null) =>
    db.prepare(
      `INSERT INTO foodbankdonationpoint (id, uuid, foodbank_id, name, slug, address, postcode, country, lat_lng,
         place_id, place_has_photo, in_store_only, opening_hours, modified)
       VALUES (?, ?, ?, ?, ?, '2 Market Pl', 'SP1 1BB', 'England', '51,-1', ?, ?, 0, ?, '2026-08-01 00:00:00.000000')`,
    ).run(id, `uuid-dp-${id}`, foodbankId, `Tesco ${slug}`, slug, placeId, hasPhoto, hours);
  const loc = (id: number, foodbankId: number, slug: string, placeId: string | null) =>
    db.prepare(
      `INSERT INTO foodbanklocation (id, uuid, foodbank_id, name, slug, country, lat_lng, place_id, place_has_photo, modified)
       VALUES (?, ?, ?, ?, ?, 'England', '51,-1', ?, 1, '2026-08-01 00:00:00.000000')`,
    ).run(id, `uuid-loc-${id}`, foodbankId, `Hall ${slug}`, slug, placeId);

  fb(1, "salisbury", "P-fb", 1);
  fb(2, "office", "P-office", 1, 1); // administrative address: never refreshed
  fb(3, "noplace", null, null);
  loc(1, 1, "central", "P-loc");
  dp(1, 1, "tesco", "P-dp", 1, "Monday: 9:00\u202fAM \u2013 5:00\u202fPM\r\nTuesday: x\r\nWednesday: x\r\nThursday: x\r\nFriday: x\r\nSaturday: x\r\nSunday: x");
  dp(2, 1, "asda", "P-dp-deleted", 0, null);
  dp(3, 1, "lidl", "P-dp-new", null, null);
}

const WEEK = ["Sunday: Closed", "Monday: 7:00\u202fAM \u2013 10:00\u202fPM", "Tuesday: 7:00\u202fAM \u2013 10:00\u202fPM", "Wednesday: 7:00\u202fAM \u2013 10:00\u202fPM", "Thursday: 7:00\u202fAM \u2013 10:00\u202fPM", "Friday: 7:00\u202fAM \u2013 10:00\u202fPM", "Saturday: 8:00\u202fAM \u2013 9:00\u202fPM"];

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(MIGRATIONS_SQL);
  seed();
  media = new Map();
  etagFor = (body) => `etag-${Array.from(body).join(".")}`;
  purged = [];
  sent = [];
  fetches = [];
  details = new Map();
  searches = [];
  found = { status: 200, places: [], venue: [] };
  photoBytes = new Uint8Array([0xff, 0xd8, 0xff, 1]);

  vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    fetches.push({ url, mask: headers.get("X-Goog-FieldMask") });
    if (url.includes("/media?")) return new Response(photoBytes, { status: 200 });
    if (url.endsWith("/places:searchText")) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      searches.push(body);
      const isVenue = String(body.textQuery).startsWith("St Mark's Church");
      return new Response(JSON.stringify({ places: isVenue ? found.venue : found.places }), { status: found.status });
    }
    const id = decodeURIComponent(new URL(url).pathname.replace("/v1/places/", ""));
    const reply = details.get(id);
    if (!reply) throw new Error(`unmodelled fetch ${url}`);
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), { status: reply.status });
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  env = {
    DB: { withSession: () => d1Session() },
    GMAP_PLACES_KEY: "test-key",
    MEDIA: {
      head: async (key: string) => media.get(key) ?? null,
      put: async (key: string, value: ArrayBuffer) => {
        const body = new Uint8Array(value);
        const obj = { etag: etagFor(body), body };
        media.set(key, obj);
        return obj;
      },
    },
    PURGE_Q: { send: async (m: unknown) => void purged.push(m) },
    JOBS_Q: { sendBatch: async (msgs: { body: unknown }[]) => void sent.push(...msgs.map((m) => m.body)) },
  } as unknown as Env;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const row = (table: string, id: number) => db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)!;
const refreshed = (table: string, id: number) =>
  (db.prepare("SELECT refreshed FROM placerefresh WHERE owner_table = ? AND owner_id = ?").get(table, id)?.refreshed as string | undefined) ?? null;
const discrepancies = () => db.prepare("SELECT foodbank_id, discrepancy_type, discrepancy_text FROM foodbankdiscrepancy").all();

describe("refreshBatchSize", () => {
  it("defaults to 100 and never turns junk into 'everything'", () => {
    expect(refreshBatchSize(undefined)).toBe(100);
    expect(refreshBatchSize("")).toBe(100);
    expect(refreshBatchSize("250")).toBe(250);
    expect(refreshBatchSize("0")).toBe(0);
    expect(refreshBatchSize("-5")).toBe(100);
    expect(refreshBatchSize("1e9x")).toBe(100);
    expect(refreshBatchSize("2.5")).toBe(100);
  });
});

describe("fieldMask", () => {
  it("asks for hours (the Enterprise SKU) only for donation points", () => {
    expect(fieldMask("foodbankdonationpoint")).toContain("regularOpeningHours");
    expect(fieldMask("foodbank")).not.toContain("regularOpeningHours");
    expect(fieldMask("foodbanklocation")).not.toContain("regularOpeningHours");
  });
});

describe("openingHoursText", () => {
  it("puts Google's days in Monday-first order with CRLF, as the admin stores them", () => {
    const text = openingHoursText(WEEK)!;
    expect(text.split("\r\n")[0]).toBe(WEEK[1]);
    expect(text.split("\r\n")[6]).toBe("Sunday: Closed");
  });
  it("refuses anything but exactly seven named days", () => {
    expect(openingHoursText(undefined)).toBeNull();
    expect(openingHoursText(WEEK.slice(1))).toBeNull();
    expect(openingHoursText([...WEEK.slice(1), "Monday: Closed"])).toBeNull();
    expect(openingHoursText(WEEK.map((l) => l.replace("Sunday", "Dimanche")))).toBeNull();
  });
});

describe("enqueuePlaceRefresh", () => {
  it("queues never-refreshed places first, skips administrative food banks and places with no place_id", async () => {
    db.prepare("INSERT INTO placerefresh VALUES ('foodbankdonationpoint', 1, '2026-01-01 00:00:00.000000')").run();
    env.PLACE_REFRESH_BATCH = "10";
    await enqueuePlaceRefresh(env);
    expect(sent).toEqual([
      { type: "place-refresh", table: "foodbank", id: 1 },
      { type: "place-refresh", table: "foodbankdonationpoint", id: 2 },
      { type: "place-refresh", table: "foodbankdonationpoint", id: 3 },
      { type: "place-refresh", table: "foodbanklocation", id: 1 },
      { type: "place-refresh", table: "foodbankdonationpoint", id: 1 },
    ]);
  });
  it("respects the batch size and 0 turns it off", async () => {
    env.PLACE_REFRESH_BATCH = "2";
    await enqueuePlaceRefresh(env);
    expect(sent).toHaveLength(2);
    sent = [];
    env.PLACE_REFRESH_BATCH = "0";
    await enqueuePlaceRefresh(env);
    expect(sent).toHaveLength(0);
  });
});

describe("handlePlaceRefresh", () => {
  it("replaces a donation point's photo and hours, stores attribution, purges, stamps placerefresh", async () => {
    media.set("media/needs/at/salisbury/donationpoint/tesco/photo.jpg", { etag: "old", body: new Uint8Array([1]) });
    details.set("P-dp", {
      status: 200,
      body: {
        id: "P-dp",
        businessStatus: "OPERATIONAL",
        photos: [{ name: "places/P-dp/photos/abc", authorAttributions: [{ displayName: "A <Person>", uri: "https://maps.google.com/u/1" }] }],
        regularOpeningHours: { weekdayDescriptions: WEEK },
      },
    });
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbankdonationpoint", id: 1 }, env);

    expect(fetches[0]!.mask).toBe("id,displayName,photos,businessStatus,regularOpeningHours");
    expect(fetches[0]!.url).not.toContain("test-key");
    expect(fetches[1]!.url).toContain("places/P-dp/photos/abc/media?maxWidthPx=1080");
    expect(media.get("media/needs/at/salisbury/donationpoint/tesco/photo.jpg")!.body).toEqual(photoBytes);
    const dp = row("foodbankdonationpoint", 1);
    expect(dp.opening_hours).toBe(openingHoursText(WEEK));
    expect(refreshed("foodbankdonationpoint", 1)).toMatch(/^\d{4}-\d{2}-\d{2} /);
    const photo = db.prepare("SELECT * FROM placephoto WHERE place_id = 'P-dp'").get()!;
    expect(photo.photo_ref).toBe("places/P-dp/photos/abc");
    expect(photo.html_attributions).toBe('<a href="https://maps.google.com/u/1">A &lt;Person&gt;</a>');
    expect(purged).toEqual([{ tags: ["media-salisbury", "fb-salisbury"] }]);
    expect(discrepancies()).toEqual([]);
  });

  it("leaves hours and photo alone when Google has neither, and purges nothing when nothing changed", async () => {
    const before = row("foodbankdonationpoint", 1).opening_hours;
    details.set("P-dp", { status: 200, body: { id: "P-dp", businessStatus: "OPERATIONAL" } });
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbankdonationpoint", id: 1 }, env);
    expect(row("foodbankdonationpoint", 1).opening_hours).toBe(before);
    expect(fetches).toHaveLength(1);
    expect(purged).toEqual([]);
    expect(refreshed("foodbankdonationpoint", 1)).not.toBeNull();
  });

  it("does not purge for an identical photo", async () => {
    media.set("media/needs/at/salisbury/photo.jpg", { etag: etagFor(photoBytes), body: photoBytes });
    details.set("P-fb", { status: 200, body: { id: "P-fb", photos: [{ name: "places/P-fb/photos/1" }] } });
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 1 }, env);
    expect(fetches[0]!.mask).toBe("id,displayName,photos,businessStatus");
    expect(purged).toEqual([]);
  });

  it("never overwrites a photo with a body that is not an image", async () => {
    const old = { etag: "old", body: new Uint8Array([0xff, 0xd8, 0xff, 9]) };
    media.set("media/needs/at/salisbury/photo.jpg", old);
    photoBytes = new TextEncoder().encode("<!DOCTYPE html><title>Error 400 (Bad Request)!!1</title>");
    details.set("P-fb", { status: 200, body: { id: "P-fb", photos: [{ name: "places/P-fb/photos/1" }] } });
    await expect(handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 1 }, env)).rejects.toThrow("not an image");
    expect(media.get("media/needs/at/salisbury/photo.jpg")).toBe(old);
    expect(purged).toEqual([]);
  });

  it("never brings back a photo the admin deleted (place_has_photo = 0)", async () => {
    details.set("P-dp-deleted", { status: 200, body: { id: "P-dp-deleted", photos: [{ name: "places/x/photos/1" }] } });
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbankdonationpoint", id: 2 }, env);
    expect(fetches.some((f) => f.url.includes("/media?"))).toBe(false);
    expect(media.size).toBe(0);
    expect(row("foodbankdonationpoint", 2).place_has_photo).toBe(0);
  });

  it("turns place_has_photo NULL into 1 when it finds a first photo, and purges the food bank's pages", async () => {
    details.set("P-dp-new", { status: 200, body: { id: "P-dp-new", photos: [{ name: "places/n/photos/1" }] } });
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbankdonationpoint", id: 3 }, env);
    expect(row("foodbankdonationpoint", 3).place_has_photo).toBe(1);
    expect(media.has("media/needs/at/salisbury/donationpoint/lidl/photo.jpg")).toBe(true);
    expect(purged).toEqual([{ tags: ["media-salisbury", "fb-salisbury"] }]);
  });

  it("uses the location photo path", async () => {
    details.set("P-loc", { status: 200, body: { id: "P-loc", photos: [{ name: "places/l/photos/1" }] } });
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbanklocation", id: 1 }, env);
    expect(media.has("media/needs/at/salisbury/central/photo.jpg")).toBe(true);
  });

  it("files a discrepancy for a permanently closed place", async () => {
    details.set("P-dp", { status: 200, body: { id: "P-dp", businessStatus: "CLOSED_PERMANENTLY" } });
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbankdonationpoint", id: 1 }, env);
    expect(discrepancies()).toEqual([
      { foodbank_id: 1, discrepancy_type: "place", discrepancy_text: "Google Maps says Tesco tesco has closed permanently." },
    ]);
  });

  it("files a discrepancy and moves on when Google no longer knows the place_id", async () => {
    details.set("P-loc", { status: 404, body: { error: { status: "NOT_FOUND" } } });
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbanklocation", id: 1 }, env);
    expect(discrepancies()).toHaveLength(1);
    expect(refreshed("foodbanklocation", 1)).not.toBeNull();
  });

  it("names the listing that closed when it is not the place itself, and takes nothing from it", async () => {
    details.set("P-fb", {
      status: 200,
      body: { id: "P-fb", displayName: { text: "Henderson Skatepark" }, businessStatus: "CLOSED_PERMANENTLY", photos: [{ name: "places/P-fb/photos/1" }] },
    });
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 1 }, env);
    expect(discrepancies().map((d) => d.discrepancy_text)).toEqual([
      'Google Maps says "Henderson Skatepark" has closed permanently. That is the listing salisbury Foodbank is linked to, so either its venue has closed or it is linked to the wrong place.',
    ]);
    expect(media.size).toBe(0);
    expect(row("foodbank", 1).place_id).toBe("P-fb");
    expect(refreshed("foodbank", 1)).not.toBeNull();
  });

  it.each([
    ["closed", { status: 200, body: { id: "P-fb", displayName: { text: "Henderson Skatepark" }, businessStatus: "CLOSED_PERMANENTLY" } }],
    ["unknown to Google", { status: 404, body: { error: { status: "NOT_FOUND" } } }],
  ])("switches to the food bank's own open listing instead of warning when the linked one is %s", async (_, linked) => {
    details.set("P-fb", linked);
    details.set("P-right", {
      status: 200,
      body: { id: "P-right", displayName: { text: "Salisbury Foodbank" }, businessStatus: "OPERATIONAL", photos: [{ name: "places/P-right/photos/1" }] },
    });
    found.places = [{ id: "P-right", displayName: { text: "Salisbury Foodbank" }, businessStatus: "OPERATIONAL", location: { latitude: 51.0005, longitude: -1 } }];
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 1 }, env);
    expect(searches).toEqual([
      {
        textQuery: "salisbury Foodbank, SP1 1AA",
        languageCode: "en",
        regionCode: "GB",
        pageSize: 10,
        locationBias: { circle: { center: { latitude: 51, longitude: -1 }, radius: 200 } },
      },
    ]);
    expect(discrepancies()).toEqual([]);
    const after = row("foodbank", 1);
    expect(after.place_id).toBe("P-right");
    expect(after.lat_lng).toBe("51,-1");
    expect(media.has("media/needs/at/salisbury/photo.jpg")).toBe(true);
    expect(db.prepare("SELECT place_id FROM placephoto").all()).toEqual([{ place_id: "P-right" }]);
    expect(purged).toEqual([{ tags: ["fb-salisbury", "media-salisbury"] }]);
  });

  it("warns when the listing the search found turns out not to be open", async () => {
    details.set("P-fb", { status: 404, body: "{}" });
    details.set("P-right", { status: 200, body: { id: "P-right", businessStatus: "CLOSED_TEMPORARILY" } });
    found.places = [{ id: "P-right", displayName: { text: "Salisbury Foodbank" }, businessStatus: "OPERATIONAL", location: { latitude: 51, longitude: -1 } }];
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 1 }, env);
    expect(row("foodbank", 1).place_id).toBe("P-fb");
    expect(discrepancies()).toHaveLength(1);
  });

  it("does not repeat a warning that was already raised for the same listing, even one marked Invalid", async () => {
    details.set("P-dp", { status: 200, body: { id: "P-dp", businessStatus: "CLOSED_PERMANENTLY" } });
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbankdonationpoint", id: 1 }, env);
    db.prepare("UPDATE foodbankdiscrepancy SET status = 'Invalid'").run();
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbankdonationpoint", id: 1 }, env);
    expect(discrepancies()).toHaveLength(1);
    // A different place on the same listing still gets its own.
    db.prepare("UPDATE foodbankdonationpoint SET place_id = 'P-dp' WHERE id = 3").run();
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbankdonationpoint", id: 3 }, env);
    expect(discrepancies()).toHaveLength(2);
  });

  it("throws rather than warns when the search fails", async () => {
    details.set("P-fb", { status: 404, body: "{}" });
    found.status = 503;
    await expect(handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 1 }, env)).rejects.toThrow(/search HTTP 503/);
    expect(discrepancies()).toEqual([]);
    expect(refreshed("foodbank", 1)).toBeNull();
  });

  describe("when only the venue has an open listing", () => {
    const at = { latitude: 51, longitude: -1 };
    const venue = { id: "P-church", displayName: { text: "St Mark's Church" }, businessStatus: "OPERATIONAL", location: at };
    const needMade = (daysAgo: number, published = 1) => {
      const created = new Date(Date.now() - daysAgo * 86_400_000).toISOString().replace("T", " ").replace("Z", "000");
      db.prepare(
        `INSERT INTO foodbankchange (id, need_id, foodbank_id, change_text, input_method, published, created, modified)
         VALUES (1, 'n1', 1, 'Beans', 'typed', ?, ?, ?)`,
      ).run(published, created, created);
      db.prepare("UPDATE foodbank SET latest_need_id = 1 WHERE id = 1").run();
    };
    const refresh = () => handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 1 }, env);

    beforeEach(() => {
      db.prepare("UPDATE foodbank SET address = 'St Mark''s Church' || char(13, 10) || '1 High St' WHERE id = 1").run();
      details.set("P-fb", { status: 404, body: "{}" });
      details.set("P-church", { status: 200, body: venue });
      found.venue = [venue];
    });

    it("links to the venue and stays quiet if the food bank published a need in the last year", async () => {
      needMade(300);
      await refresh();
      expect(searches.map((q) => q.textQuery)).toEqual(["salisbury Foodbank, SP1 1AA", "St Mark's Church, SP1 1AA"]);
      expect(row("foodbank", 1).place_id).toBe("P-church");
      expect(discrepancies()).toEqual([]);
    });

    it.each([
      ["has no need", () => {}],
      ["last published a need over a year ago", () => needMade(400)],
      ["has only an unpublished need", () => needMade(10, 0)],
      [
        "has its own listing, closed",
        () => {
          needMade(10);
          found.places = [{ id: "P-own", displayName: { text: "Salisbury Foodbank" }, businessStatus: "CLOSED_PERMANENTLY", location: at }];
        },
      ],
      [
        "was linked to its own listing, now closed",
        () => {
          needMade(10);
          details.set("P-fb", { status: 200, body: { id: "P-fb", displayName: { text: "Salisbury Foodbank" }, businessStatus: "CLOSED_PERMANENTLY" } });
        },
      ],
    ])("still warns, without looking for the venue, if the food bank %s", async (_, arrange) => {
      arrange();
      await refresh();
      expect(searches).toHaveLength(1);
      expect(row("foodbank", 1).place_id).toBe("P-fb");
      expect(discrepancies()).toHaveLength(1);
    });

    it("never uses the venue for a location", async () => {
      needMade(10);
      db.prepare("UPDATE foodbanklocation SET address = 'St Mark''s Church', postcode = 'SP1 1AA' WHERE id = 1").run();
      details.set("P-loc", { status: 404, body: "{}" });
      await handlePlaceRefresh({ type: "place-refresh", table: "foodbanklocation", id: 1 }, env);
      expect(searches).toHaveLength(1);
      expect(discrepancies()).toHaveLength(1);
    });
  });

  it("does not search for a place whose listing is fine", async () => {
    details.set("P-fb", { status: 200, body: { id: "P-fb", businessStatus: "OPERATIONAL" } });
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 1 }, env);
    expect(searches).toEqual([]);
  });

  it("throws (so the queue retries) on an outage or a rejected key, and stamps nothing", async () => {
    details.set("P-fb", { status: 500, body: "oops" });
    await expect(handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 1 }, env)).rejects.toThrow(/HTTP 500/);
    details.set("P-fb", { status: 403, body: { error: { status: "PERMISSION_DENIED" } } });
    await expect(handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 1 }, env)).rejects.toThrow(/HTTP 403/);
    details.set("P-fb", { status: 400, body: { error: { message: "API key not valid. Please pass a valid API key." } } });
    await expect(handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 1 }, env)).rejects.toThrow(/HTTP 400/);
    expect(refreshed("foodbank", 1)).toBeNull();
  });

  it("acks messages for rows that are gone or malformed without calling Google", async () => {
    await handlePlaceRefresh({ type: "place-refresh", table: "foodbank", id: 999 }, env);
    await handlePlaceRefresh({ type: "place-refresh", table: "orders" as never, id: 1 }, env);
    expect(fetches).toEqual([]);
  });
});
