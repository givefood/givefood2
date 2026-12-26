import { describe, expect, it } from "vitest";
import { API2_OPENAPI } from "../routes/api2/openapi";
import { descriptionHtml, OpenApiFields } from "./openapiFields";

// lib/openapiFields.ts -- the /api/2/docs/ field tables, generated from the
// OpenAPI spec. A synthetic spec pins each schema shape the flattener has to
// understand; the real spec is checked for the shapes the docs page relies on.

const SPEC = {
  paths: {
    "/thing/": {
      get: {
        parameters: [{ $ref: "#/components/parameters/Format" }],
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: { oneOf: [{ $ref: "#/components/schemas/Thing" }, { $ref: "#/components/schemas/ThingCollection" }] },
              },
            },
          },
        },
      },
    },
    "/things/": {
      get: {
        responses: {
          "200": { content: { "application/json": { schema: { type: "array", items: { $ref: "#/components/schemas/Thing" } } } } },
        },
      },
    },
    "/points/": {
      get: {
        parameters: [{ name: "format", in: "query", schema: { type: "string", enum: ["geojson"] } }],
        responses: { "200": { content: { "application/json": { schema: { $ref: "#/components/schemas/ThingCollection" } } } } },
      },
    },
  },
  components: {
    parameters: {
      Format: { name: "format", in: "query", schema: { type: "string", enum: ["json", "xml", "geojson"] } },
    },
    schemas: {
      Uuid: { type: "string", format: "uuid", description: "Unique identifier." },
      Timestamp: { type: "string", description: "A time." },
      Thing: {
        type: "object",
        properties: {
          id: { $ref: "#/components/schemas/Uuid" },
          when: { anyOf: [{ $ref: "#/components/schemas/Timestamp" }, { type: "null" }], description: "When, or null." },
          note: { type: ["string", "null"], description: "A `note`." },
          old: { type: "boolean", deprecated: true, description: "Always false." },
          web: { anyOf: [{ type: "string", format: "uri" }, { type: "boolean", const: false }], description: "Site or false." },
          tags: { type: "array", items: { type: "string" }, description: "Tags." },
          parts: {
            type: "array",
            description: "Parts.",
            items: { type: "object", properties: { size: { type: "integer", description: "Size." } } },
          },
          owner: {
            type: "object",
            description: "Owner.",
            properties: { urls: { type: "object", properties: { self: { type: "string", format: "uri", description: "Self." } } } },
          },
        },
      },
      ThingCollection: {
        type: "object",
        title: "ThingCollection",
        properties: {
          type: { type: "string", const: "FeatureCollection" },
          features: {
            type: "array",
            items: {
              type: "object",
              properties: {
                type: { type: "string", const: "Feature" },
                properties: { type: "object", properties: { name: { type: "string", description: "Name." } } },
              },
            },
          },
        },
      },
    },
  },
};

const fields = new OpenApiFields(SPEC);

describe("OpenApiFields.table", () => {
  it("flattens nested objects and lists of objects with their depth, and leaves out the GeoJSON branch", () => {
    const { rows, geojsonProperties } = fields.table("/thing/");

    expect(geojsonProperties).toBe(false);
    expect(rows.map((r) => `${r.depth}:${r.name}:${r.type}`)).toEqual([
      "0:id:UUID",
      "0:when:Date and time or null",
      "0:note:String or null",
      "0:old:Boolean",
      "0:web:URL or false",
      "0:tags:List of strings",
      "0:parts:List of objects",
      "1:size:Integer",
      "0:owner:Object",
      "1:urls:Object",
      "2:self:URL",
    ]);
  });

  it("keeps a reference's own description over the referenced schema's", () => {
    const rows = fields.table("/thing/").rows;

    expect(rows.find((r) => r.name === "id")!.description).toBe("Unique identifier.");
    expect(rows.find((r) => r.name === "when")!.description).toBe("When, or null.");
    expect(rows.find((r) => r.name === "old")!.deprecated).toBe(true);
  });

  it("describes a list endpoint by its items", () => {
    expect(fields.table("/things/").rows.map((r) => r.name)).toEqual(fields.table("/thing/").rows.map((r) => r.name));
  });

  it("describes a GeoJSON-only endpoint by its features' properties", () => {
    const table = fields.table("/points/");

    expect(table.geojsonProperties).toBe(true);
    expect(table.rows.map((r) => r.name)).toEqual(["name"]);
  });

  it("refuses a path the spec doesn't have", () => {
    expect(() => fields.table("/nope/")).toThrow();
  });
});

describe("OpenApiFields.formats", () => {
  it("reads the format enum, through a $ref or inline", () => {
    expect(fields.formats("/thing/")).toEqual(["json", "xml", "geojson"]);
    expect(fields.formats("/points/")).toEqual(["geojson"]);
    expect(fields.formats("/things/")).toEqual([]);
  });
});

describe("descriptionHtml", () => {
  it("escapes HTML and turns backticks into <code>", () => {
    expect(descriptionHtml('Use `a<b>` & "c"')).toBe("Use <code>a&lt;b&gt;</code> &amp; &quot;c&quot;");
  });
});

describe("the real API 2 spec", () => {
  const real = new OpenApiFields(API2_OPENAPI as unknown as Record<string, unknown>);

  it("gives the food bank detail every top-level field the handler returns", () => {
    const top = real.table("/foodbank/{slug}/").rows.filter((r) => r.depth === 0).map((r) => r.name);

    expect(top).toEqual(
      expect.arrayContaining(["full_name", "facebook_page", "locations", "donationpoints", "need", "nearby_foodbanks", "politics"]),
    );
    expect(top).not.toContain("needs");
  });

  it("documents no MP object on constituencies, since no response has one", () => {
    expect(real.table("/constituencies/").rows.map((r) => r.name)).toEqual(["name", "slug", "country", "urls", "self", "html"]);
    expect(real.table("/constituency/{slug}/").rows.some((r) => r.name === "mp")).toBe(false);
  });

  // Its default format is GeoJSON, but the plain list has the same fields.
  it("documents /donationpoints/ by its plain list", () => {
    const table = real.table("/donationpoints/");

    expect(table.geojsonProperties).toBe(false);
    expect(table.rows.map((r) => r.name)).toContain("lat_lng");
    expect(table.rows.map((r) => r.name)).toContain("company_slug");
  });
});

describe("OpenApiFields.operation", () => {
  const real = new OpenApiFields(API2_OPENAPI as unknown as Record<string, unknown>);

  it("resolves $ref parameters, keeping their place, requiredness and example", () => {
    const op = real.operation("/foodbank/{slug}/");

    expect(op.summary).toBe("Get one food bank");
    expect(op.params.map((p) => [p.name, p.in, p.required, p.example])).toEqual([
      ["slug", "path", true, "sid-valley"],
      ["format", "query", false, null],
    ]);
    expect(op.params[0]!.description).toContain("`slug` fields");
  });

  it("reads the shared-cache time from the Cache-Control example", () => {
    expect(real.operation("/foodbank/{slug}/").cacheSeconds).toBe(86400);
    expect(real.operation("/needs/").cacheSeconds).toBe(3600);
  });

  it("lists a search's parameters in the spec's order, `item` included", () => {
    expect(real.operation("/locations/search/").params.map((p) => p.name)).toEqual(["lat_lng", "address", "item", "format"]);
  });

  it("gives no cache time when the 200 has no Cache-Control header", () => {
    expect(new OpenApiFields(SPEC).operation("/thing/").cacheSeconds).toBeNull();
  });
});
