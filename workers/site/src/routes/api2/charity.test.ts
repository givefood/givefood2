import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS_SQL as SCHEMA } from "@givefood/db/src/schema.testkit";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import app from "../../index";
import type { AppEnv } from "../../types";
import { charityTypeLabel, sentenceCase } from "./charity";

// routes/api2/charity.ts -- GET /api/2/foodbank/<slug>/charity/, the
// website's charity page as data for the apps' charity screen. Real app,
// real router, real migrations, as routes/api2/locations.test.ts.

const ORIGIN = "https://www.givefood.org.uk";

type Bindable = null | number | bigint | string | Uint8Array;

function d1Session(db: DatabaseSync): D1DatabaseSession {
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
    prepare: (sql: string) => statement(sql, []),
    batch: async (stmts: Array<{ all: () => Promise<unknown> }>) => Promise.all(stmts.map((s) => s.all())),
    getBookmark: () => null,
  } as unknown as D1DatabaseSession;
}

const execCtx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as unknown as ExecutionContext;

let db: DatabaseSync;

function env(): AppEnv["Bindings"] {
  return {
    DB: { withSession: () => d1Session(db) },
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
  country?: string;
  charityNumber?: string | null;
  charityName?: string | null;
  justFoodbank?: 0 | 1;
  charityType?: string | null;
  regDate?: string | null;
  objectives?: string | null;
  purpose?: string | null;
}

function seedFoodbank(s: FoodbankSeed): void {
  db.prepare(
    `INSERT INTO foodbank (id, uuid, name, slug, address, postcode, country, lat_lng,
       network, charity_just_foodbank, contact_email, phone_number, url, shopping_list_url,
       address_is_administrative, is_closed, no_locations, days_between_needs, created, modified,
       charity_number, charity_name, charity_type, charity_reg_date, charity_objectives, charity_purpose)
     VALUES (?, ?, ?, ?, '1 High Street', 'SP1 1AA', ?, '51.07,-1.79',
       'Trussell', ?, 'info@example.invalid', '01722 411900', 'https://example.invalid/', 'https://example.invalid/list/',
       0, 0, 0, 14, '2020-01-01 00:00:00.000000', '2020-01-01 00:00:00.000000',
       ?, ?, ?, ?, ?, ?)`,
  ).run(
    s.id,
    String(s.id).padStart(32, "a"),
    s.name,
    s.slug,
    s.country ?? "England",
    s.justFoodbank ?? 1,
    s.charityNumber === undefined ? "1084806" : s.charityNumber,
    s.charityName === undefined ? "SALISBURY FOODBANK" : s.charityName,
    s.charityType === undefined ? "CIO" : s.charityType,
    s.regDate === undefined ? "2001-01-12 00:00:00.000000" : s.regDate,
    s.objectives === undefined ? "Relieving poverty in Salisbury.\nGiving food to people in need. " : s.objectives,
    s.purpose === undefined ? "The Prevention Or Relief Of Poverty\nGeneral Charitable Purposes\n" : s.purpose,
  );
}

function seedYear(foodbankId: number, date: string, income: number, expenditure: number): void {
  db.prepare("INSERT INTO charityyear (foodbank_id, date, income, expenditure, created) VALUES (?, ?, ?, ?, '2026-01-01')").run(
    foodbankId,
    date,
    income,
    expenditure,
  );
}

beforeEach(() => {
  db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
});

afterEach(() => {
  db.close();
});

const get = async (path: string): Promise<Response> => app.fetch(new Request(`${ORIGIN}${path}`), env(), execCtx);

describe("api2 charity -- GET /api/2/foodbank/<slug>/charity/", () => {
  it("publishes the charity page's details, tidied for reading", async () => {
    seedFoodbank({ id: 1, slug: "salisbury", name: "Salisbury" });
    seedYear(1, "2024-03-31 00:00:00.000000", 120000, 110500);
    seedYear(1, "2025-03-31", 150250, 149000);

    const res = await get("/api/2/foodbank/salisbury/charity/");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(JSON.parse(await res.text())).toEqual({
      name: "Salisbury Foodbank",
      registration_id: "1084806",
      just_foodbank: true,
      regulator: "Charity Commission for England and Wales",
      type: "Charitable incorporated organisation",
      registered: "2001-01-12",
      objectives: "Relieving poverty in Salisbury.\nGiving food to people in need.",
      purposes: ["The prevention or relief of poverty", "General charitable purposes"],
      years: [
        { date: "2025-03-31", income: 150250, expenditure: 149000 },
        { date: "2024-03-31", income: 120000, expenditure: 110500 },
      ],
      foodbank: { name: "Salisbury", full_name: "Salisbury Foodbank", slug: "salisbury" },
      urls: {
        self: `${ORIGIN}/api/2/foodbank/salisbury/charity/`,
        html: `${ORIGIN}/needs/at/salisbury/charity/`,
        foodbank: `${ORIGIN}/api/2/foodbank/salisbury/`,
        register: "https://register-of-charities.charitycommission.gov.uk/charity-details/?regid=1084806&subid=0",
        open_charities: "https://opencharities.uk/ew/1084806",
      },
    });
  });

  it("gives nulls and empty lists for what the register doesn't say", async () => {
    seedFoodbank({
      id: 2,
      slug: "craigshill",
      name: "Craigshill",
      country: "Scotland",
      charityNumber: "SC039424",
      charityName: "Daisy Drop In",
      justFoodbank: 0,
      charityType: "Other",
      regDate: null,
      objectives: "  ",
      purpose: null,
    });
    const body = (await (await get("/api/2/foodbank/craigshill/charity/")).json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      name: "Daisy Drop In",
      just_foodbank: false,
      regulator: "Office of the Scottish Charity Regulator",
      type: null,
      registered: null,
      objectives: null,
      purposes: [],
      years: [],
    });
    expect((body.urls as Record<string, unknown>).open_charities).toBe("https://opencharities.uk/sc/SC039424");
  });

  it("names Northern Ireland's regulator and drops NIC from the OpenCharities link", async () => {
    seedFoodbank({ id: 3, slug: "armagh", name: "Armagh", country: "Northern Ireland", charityNumber: "NIC100001" });
    const body = (await (await get("/api/2/foodbank/armagh/charity/")).json()) as Record<string, unknown>;
    expect(body.regulator).toBe("Charity Commission for Northern Ireland");
    expect((body.urls as Record<string, unknown>).open_charities).toBe("https://opencharities.uk/ni/100001");
  });

  // The page's own 404s, which charity.details_url on the detail endpoint
  // already leaves out, so the apps never ask for these.
  it("404s where the website's charity page does", async () => {
    seedFoodbank({ id: 4, slug: "no-name", name: "No Name", charityName: null });
    seedFoodbank({ id: 5, slug: "douglas", name: "Douglas", country: "Isle of Man" });
    expect((await get("/api/2/foodbank/no-name/charity/")).status).toBe(404);
    expect((await get("/api/2/foodbank/douglas/charity/")).status).toBe(404);
    expect((await get("/api/2/foodbank/nowhere/charity/")).status).toBe(404);
  });

  it("is also mounted at /api/, and answers in xml and yaml", async () => {
    seedFoodbank({ id: 1, slug: "salisbury", name: "Salisbury" });
    expect((await get("/api/foodbank/salisbury/charity/")).status).toBe(200);
    expect((await get("/api/2/foodbank/salisbury/charity/?format=xml")).headers.get("Content-Type")).toBe("text/xml");
    expect((await get("/api/2/foodbank/salisbury/charity/?format=yaml")).headers.get("Content-Type")).toBe("text/yaml");
    expect((await get("/api/2/foodbank/salisbury/charity/?format=geojson")).status).toBe(400);
  });
});

describe("charityTypeLabel", () => {
  it("puts the registers' legal forms in plain words", () => {
    expect(charityTypeLabel("CIO")).toBe("Charitable incorporated organisation");
    expect(charityTypeLabel("SCIO (Scottish Charitable Incorporated Organisation)")).toBe("Scottish charitable incorporated organisation");
    expect(charityTypeLabel("Company (the charity is registered with Companies House)")).toBe("Charitable company");
    expect(charityTypeLabel("Trust")).toBe("Trust");
  });

  it("leaves out forms that say nothing", () => {
    expect(charityTypeLabel("Other")).toBeNull();
    expect(charityTypeLabel("Previously excepted")).toBeNull();
    expect(charityTypeLabel("")).toBeNull();
    expect(charityTypeLabel(null)).toBeNull();
  });
});

describe("sentenceCase", () => {
  it("lowers every word but the first", () => {
    expect(sentenceCase("The Prevention Or Relief Of Poverty")).toBe("The prevention or relief of poverty");
    expect(sentenceCase("the advancement of education")).toBe("The advancement of education");
    expect(sentenceCase("Education/training")).toBe("Education/training");
  });
});
