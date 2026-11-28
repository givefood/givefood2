import { describe, expect, it } from "vitest";
import app from "../../index";
import type { AppEnv } from "../../types";
import { ITEM_CATEGORIES } from "../../lib/itemCategories";

// routes/api2/items.ts -- GET /api/2/items/ (github #81), the categories
// /locations/search/?item= accepts.

const ORIGIN = "https://www.givefood.org.uk";

// The list is static: a binding that throws on use proves the handler never
// touches one.
const unusable = new Proxy(
  {},
  {
    get: (_target, prop) => {
      throw new Error(`/api/2/items/ touched a binding (${String(prop)})`);
    },
  },
);
const env = {
  DB: unusable,
  SESSIONS: unusable,
  DATA: unusable,
  CSRF_SECRET: "test-csrf-secret-not-a-real-one",
  SITE_DOMAIN: ORIGIN,
} as unknown as AppEnv["Bindings"];
const execCtx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as unknown as ExecutionContext;
const get = async (path: string): Promise<Response> => app.fetch(new Request(`${ORIGIN}${path}`), env, execCtx);

describe("GET /api/2/items/", () => {
  it("lists the 49 item categories in display order, as JSON", async () => {
    const res = await get("/api/2/items/");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=86400, s-maxage=86400");
    const body = (await res.json()) as string[];
    expect(body).toEqual([...ITEM_CATEGORIES]);
    expect(body).toHaveLength(49);
    expect(body[0]).toBe("Baby Food");
    expect(body).not.toContain("Other");
  });

  it("serves XML and YAML like the other endpoints, and 400s anything else", async () => {
    const xml = await get("/api/2/items/?format=xml");
    expect(xml.headers.get("Content-Type")).toBe("text/xml");
    expect(await xml.text()).toContain("Baby Food");
    const yaml = await get("/api/2/items/?format=yaml");
    expect(yaml.headers.get("Content-Type")).toBe("text/yaml");
    expect(await yaml.text()).toContain("Baby Food");
    expect((await get("/api/2/items/?format=geojson")).status).toBe(400);
  });

  it("is served under the unversioned /api/ alias too, like every gfapi2 data route", async () => {
    expect((await get("/api/items/")).status).toBe(200);
  });
});
