import { describe, expect, it } from "vitest";
import app from "../../index";
import type { AppEnv } from "../../types";
import { API2_OPENAPI } from "./openapi";

// routes/api2/openapi.ts -- GET /api/2/openapi.json, the OpenAPI 3.1
// description of gfapi2.
//
// WHAT CAN GO WRONG WITH A STATIC DOCUMENT is that it stops describing the
// API, and nothing about a well-formed, out-of-date spec looks wrong. So the
// main claim here is COMPLETENESS against the real router: every gfapi2 data
// route mounted under /api/2 has a path in the document, and every path in
// the document is a real route, with the same method. An endpoint added
// without documenting it, or removed while its documentation stays, fails
// here rather than surfacing months later as a client generated against an
// API that no longer exists.
//
// The schemas themselves were checked when they were written, against every
// endpoint's live production response with a JSON Schema validator and with
// unknown properties forbidden, and the document was linted against the
// OpenAPI 3.1 meta-schema. Neither tool is a dependency of this repo, so
// those checks are not repeated here; what is repeated is the structural
// integrity a hand edit is most likely to break -- a dangling $ref, a path
// parameter with no declaration, a duplicated operationId.

const ORIGIN = "https://www.givefood.org.uk";

// No DB, KV or anything else: the document is static, and a binding that
// throws on use proves the handler never touches one.
const unusable = new Proxy(
  {},
  {
    get: (_target, prop) => {
      throw new Error(`openapi.json touched a binding (${String(prop)})`);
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

const get = async (path: string, method = "GET"): Promise<Response> =>
  app.fetch(new Request(`${ORIGIN}${path}`, { method }), env, execCtx);

type Operation = { operationId: string; parameters?: { $ref?: string; name?: string; in?: string }[] };
const paths = API2_OPENAPI.paths as Record<string, Record<string, Operation>>;

// Hono's ":slug" against OpenAPI's "{slug}", under the server prefix /api/2.
const toHonoPath = (specPath: string): string => `/api/2${specPath.replace(/\{([^}]+)\}/g, ":$1")}`;

// The three /api/2 routes that are not data endpoints and so are not in the
// document: the HTML landing page, the HTML docs page, and the document.
const NOT_DATA = new Set(["/api/2/", "/api/2/docs/", "/api/2/openapi.json"]);

describe("GET /api/2/openapi.json", () => {
  it("serves the document as JSON, readable cross-origin, cached for an hour", async () => {
    const res = await get("/api/2/openapi.json");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300, s-maxage=3600");
    expect(await res.json()).toEqual(API2_OPENAPI);
  });

  // The append-slash middleware 301s any unmatched path to its slashed form
  // when that form exists. Nothing exists at /api/2/openapi.json/, so this
  // must be served as-is -- a redirect here would break every tool that
  // fetches the URL without following redirects.
  it("is served at the exact path, with no trailing-slash redirect", async () => {
    const res = await get("/api/2/openapi.json");
    expect(res.headers.get("Location")).toBeNull();
  });

  it("answers HEAD with the same headers and no body", async () => {
    const res = await get("/api/2/openapi.json", "HEAD");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(await res.text()).toBe("");
  });

  // Deliberately versioned-only (see index.ts): the bare /api/ alias serves
  // every gfapi2 DATA route, but not this.
  it("is not repeated under the unversioned /api/ alias", async () => {
    expect((await get("/api/openapi.json")).status).toBe(404);
  });
});

describe("the document covers exactly the routes /api/2 serves", () => {
  const mounted = app.routes
    .filter((route) => route.path.startsWith("/api/2/") && !NOT_DATA.has(route.path))
    .map((route) => `${route.method} ${route.path}`)
    .sort();
  const documented = Object.entries(paths)
    .flatMap(([path, item]) => Object.keys(item).map((method) => `${method.toUpperCase()} ${toHonoPath(path)}`))
    .sort();

  // A floor, so that a router refactor that hid every route from app.routes
  // could not make the equality below pass vacuously.
  it("finds all thirteen gfapi2 data routes in the router", () => {
    expect(mounted).toHaveLength(13);
  });

  it("documents every route, and nothing that is not a route", () => {
    expect(documented).toEqual(mounted);
  });
});

describe("the document is internally consistent", () => {
  it("declares OpenAPI 3.1 and points at the /api/2 server", () => {
    expect(API2_OPENAPI.openapi).toBe("3.1.0");
    expect(API2_OPENAPI.servers).toEqual([{ url: `${ORIGIN}/api/2`, description: "Production" }]);
  });

  it("resolves every $ref", () => {
    const refs = new Set<string>();
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) {
          if (k === "$ref" && typeof x === "string") refs.add(x);
          else walk(x);
        }
      }
    };
    walk(API2_OPENAPI);
    expect(refs.size).toBeGreaterThan(0);
    for (const r of refs) {
      expect(r, r).toMatch(/^#\//);
      const target = r
        .slice(2)
        .split("/")
        .reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], API2_OPENAPI);
      expect(target, `${r} does not resolve`).toBeDefined();
    }
  });

  it("gives every operation a unique operationId", () => {
    const ids = Object.values(paths).flatMap((item) => Object.values(item).map((op) => op.operationId));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
  });

  it("declares every tag an operation uses, and uses every tag it declares", () => {
    const declared = API2_OPENAPI.tags.map((t) => t.name).sort();
    const used = [
      ...new Set(Object.values(paths).flatMap((item) => Object.values(item).flatMap((op) => (op as { tags?: string[] }).tags ?? []))),
    ].sort();
    expect(used).toEqual(declared);
  });

  // The excess items ride along in the `excess` field of other responses, so
  // the tag belongs on exactly the operations whose responses carry one.
  it("tags Excess on the operations that return an excess field", () => {
    const tagged = Object.values(paths)
      .flatMap((item) => Object.values(item))
      .filter((op) => (op as { tags?: string[] }).tags?.includes("Excess"))
      .map((op) => op.operationId)
      .sort();
    expect(tagged).toEqual(
      ["getConstituency", "getFoodbank", "getNeed", "listNeeds", "searchDonationPoints", "searchFoodbanks", "searchLocations"].sort(),
    );
  });

  it("declares every path parameter the path template names", () => {
    const parameters = API2_OPENAPI.components.parameters as Record<string, { name: string; in: string }>;
    for (const [path, item] of Object.entries(paths)) {
      const templated = [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]).sort();
      for (const op of Object.values(item)) {
        const declared = (op.parameters ?? [])
          .map((p) => (p.$ref ? parameters[p.$ref.split("/").pop() as string] : p))
          .filter((p): p is { name: string; in: string } => p?.in === "path")
          .map((p) => p.name)
          .sort();
        expect(declared, path).toEqual(templated);
      }
    }
  });
});

// github #96: the apps read a food bank's display name from `full_name` (or
// `foodbank_full_name`, beside a bare `foodbank` string) on every endpoint,
// rather than copying fullNameFoodbank()'s rules. Each schema that publishes
// a food bank's name must declare the field and require it, so a client
// generated from this document gets it as non-optional. The route tests pin
// the values; this pins the document to them.
describe("full_name (github #96)", () => {
  type S = { properties?: Record<string, S>; required?: string[]; type?: unknown };
  const schemas = API2_OPENAPI.components.schemas as unknown as Record<string, S>;
  // A schema's properties, or a GeoJSON collection's feature properties.
  const props = (name: string, ...path: string[]): S => {
    let schema = schemas[name]!;
    for (const key of path) schema = schema.properties![key]!;
    return schema;
  };
  const featureProps = (collection: string): S => {
    const features = props(collection, "features") as unknown as { items: S };
    return features.items.properties!.properties!;
  };

  const withFullName: Array<[string, S]> = [
    ["Foodbank", props("Foodbank")],
    ["FoodbankDetail", props("FoodbankDetail")],
    ["NearbyFoodbank", props("NearbyFoodbank")],
    ["FoodbankSearchResult", props("FoodbankSearchResult")],
    ["Location.foodbank", props("Location", "foodbank")],
    ["LocationSearchResult.foodbank", props("LocationSearchResult", "foodbank")],
    ["DonationPointSearchResult.foodbank", props("DonationPointSearchResult", "foodbank")],
    ["Need.foodbank", props("Need", "foodbank")],
    ["FoodbanksFeatureCollection feature", featureProps("FoodbanksFeatureCollection")],
    ["FoodbankFeature", props("FoodbankFeature", "properties")],
  ];

  it.each(withFullName)("declares and requires full_name on %s", (_label, schema) => {
    expect(schema.properties).toHaveProperty("full_name");
    expect(schema.properties).toHaveProperty("name");
    expect(schema.required).toContain("full_name");
  });

  it.each([
    ["LocationsFeatureCollection", featureProps("LocationsFeatureCollection")],
    ["DonationPointsFeatureCollection", featureProps("DonationPointsFeatureCollection")],
  ])("declares and requires foodbank_full_name beside foodbank on %s", (_label, schema) => {
    expect(schema.properties).toHaveProperty("foodbank");
    expect(schema.properties).toHaveProperty("foodbank_full_name");
    expect(schema.required).toContain("foodbank_full_name");
  });

  // Null exactly where `name` is: a need whose food bank has gone.
  it("lets Need.foodbank.full_name be null, like its name", () => {
    expect(props("Need", "foodbank", "full_name").type).toEqual(["string", "null"]);
    expect(props("Need", "foodbank", "name").type).toEqual(["string", "null"]);
  });
});

// `csv` is on the five full lists and nothing else: the search endpoints and
// the single food bank and constituency don't have it (lib/apiCsv.ts).
describe("format=csv", () => {
  type Op = { operationId: string; parameters: { name?: string; schema?: { enum?: string[] } }[]; responses: Record<string, { content?: Record<string, unknown> }> };

  it("is offered, and described as a response, on exactly the five lists", () => {
    const ops = Object.values(paths).flatMap((item) => Object.values(item)) as unknown as Op[];
    const offered = ops.filter((op) => op.parameters.find((p) => p.name === "format")?.schema?.enum?.includes("csv"));
    const described = ops.filter((op) => op.responses["200"]?.content?.["text/csv"]);

    expect(offered.map((op) => op.operationId).sort()).toEqual(
      ["listConstituencies", "listDonationPoints", "listFoodbanks", "listLocations", "listNeeds"],
    );
    expect(described).toEqual(offered);
  });
});
