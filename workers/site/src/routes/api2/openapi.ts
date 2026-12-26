import type { Context } from "hono";
import type { AppEnv } from "../../types";
import { apiCacheControl, SECONDS_IN_DAY, SECONDS_IN_HOUR, SECONDS_IN_MONTH, SECONDS_IN_WEEK } from "../../lib/apiResponse";
import { ITEM_CATEGORIES } from "../../lib/itemCategories";

// GET /api/2/openapi.json -- an OpenAPI 3.1 description of every gfapi2 data
// endpoint (the twelve routes the six sibling files register). New: Django
// never published one, so there is no parity to keep here, only accuracy.
//
// WRITTEN FROM THE HANDLERS, CHECKED AGAINST PRODUCTION. Every schema below
// was written by reading the route file it describes. The HTML docs page's
// field tables are generated from this file (lib/openapiFields.ts), so a
// description here is also what /api/2/docs/ shows. Nullability follows packages/db's row
// types, which are wider than any one day's data: a column that happens to
// hold no NULLs in production today is still typed nullable here if the
// schema allows it, because the spec is a promise about tomorrow's data too.
//
// THE QUIRKS ARE DOCUMENTED, NOT HIDDEN. The handlers reproduce Django's
// output exactly, frozen bugs included (PLAN.md §7.3): B2's parent-food-bank
// mp_parl_id, B3's location slugs in a /foodbank/ URL, B9's missing fields on
// the detail endpoint, B10's `created`/`found` split, B1's `<None>` XML tag,
// and B5's 500 on a malformed lat_lng. B12's 500 for a food bank with no
// published need was fixed in github #103: such a food bank's need is
// "Unknown", with null ids and dates, and is documented as such below.
// A consumer generating a client from this file needs to know about each one,
// so each schema says so where it applies, rather than describing the API the
// way it would be if those bugs were fixed.
//
// openapi.test.ts holds this file to the router: every route the six api2
// sub-apps register must have a path here, and every path here a route, so
// adding an endpoint without documenting it fails the suite.

const SITE_DOMAIN = "https://www.givefood.org.uk";

type Schema = Record<string, unknown>;

const ref = (name: string): Schema => ({ $ref: `#/components/schemas/${name}` });
const nullable = (type: string, description?: string): Schema => ({
  type: [type, "null"],
  ...(description ? { description } : {}),
});
const str = (description: string, extra: Schema = {}): Schema => ({ type: "string", description, ...extra });
const url = (description: string): Schema => ({ type: "string", format: "uri", description });
// A component schema or null. anyOf rather than a `type` array, because the
// component carries its own format and pattern.
const nullableRef = (name: string, description: string): Schema => ({ anyOf: [ref(name), { type: "null" }], description });
const obj = (properties: Record<string, Schema>, required: string[] = Object.keys(properties), extra: Schema = {}): Schema => ({
  type: "object",
  ...extra,
  properties,
  required,
});
const arrayOf = (items: Schema, description?: string): Schema => ({
  type: "array",
  ...(description ? { description } : {}),
  items,
});

// --- shared field descriptions ----------------------------------------------

// github #89: the chain a donation point is at, for showing its company icon.
const COMPANY_ICON = "The icon is at https://www.givefood.org.uk/static/img/co/{company_slug}.png.";
// `bank_holidays` on a donation point, the same list in /foodbank/{slug}/ and
// /donationpoints/search/.
const bankHolidays = (description: string) =>
  arrayOf(
    obj(
      {
        date: str("The bank holiday's date.", { format: "date", example: "2026-12-28" }),
        title: str("Name of the bank holiday.", { example: "Boxing Day" }),
      },
      undefined,
      { description: "A bank holiday." },
    ),
    description,
  );

const companyFields = (whenNull: string): Record<string, Schema> => ({
  company: {
    type: ["string", "null"],
    description: `Name of the supermarket or shop chain the donation point is at, such as "Tesco". Null ${whenNull}`,
    example: "Tesco",
  },
  company_slug: {
    type: ["string", "null"],
    description: `\`company\` as a slug, such as "tesco". ${COMPANY_ICON} Null ${whenNull}`,
    example: "tesco",
  },
});

const ITEM_LIST =
  'Newline-separated list of the items the food bank is asking for, in the food bank\'s own order. Or one of the keywords "Nothing", "Unknown" or "Facebook" in place of a list. "Unknown" is also given for a food bank that has no published need, such as a newly added one.';
// github #103: a food bank with no published need still gets a need object,
// with every key, so these say when an id or date in it is null.
const NO_NEED_NULL = 'Null when the food bank has no published need, in which case `needs` is "Unknown".';
const EXCESS_LIST = "Newline-separated list of items the food bank has too much of. An empty string or null when there are none.";
// github #96: `full_name`, the food bank's display name, for the apps.
const FULL_NAME_RULE =
  'the stored name with " Foodbank" appended, for example "Sid Valley Foodbank". Nine names on a fixed list, such as "Salvation Army" and "Family Food Bank", are used unchanged. Nothing else is checked, so a name can end up containing "Foodbank" twice.';
const FULL_NAME = `Full name of the food bank: ${FULL_NAME_RULE}`;

const FULL_ADDRESS =
  "Full address, with the postcode on its own last line, joined by CRLF (\\r\\n). Line breaks within the stored address may be CRLF or bare LF.";
const LOCATION_ADDRESS =
  "Full address. The address and postcode are joined by CRLF (\\r\\n) when both are known; either may be missing, and the string is empty when both are. Line breaks within the stored address may be CRLF or bare LF.";
const CONSTITUENCY_URLS_NOTE =
  'Built from the constituency\'s slug. When the place has no constituency, the slug is null and these URLs contain the literal text "null", so they do not resolve.';

// --- parameters ---------------------------------------------------------------

const formatParam = (values: string[], fallback: string, description: string): Schema => ({
  name: "format",
  in: "query",
  required: false,
  description,
  schema: { type: "string", enum: values, default: fallback },
});

const FORMAT_DESCRIPTION = "Response format. Any other value returns an empty 400.";

// --- responses ----------------------------------------------------------------

const cacheHeader = (maxAge: number): Schema => ({
  description:
    "How long the response may be cached. Browsers and apps may keep it for at most five minutes (max-age); shared caches may keep it for the full s-maxage.",
  schema: { type: "string", example: apiCacheControl(maxAge) },
});

const XML_NOTE =
  "The same data as the JSON response, as XML. A list is wrapped in a plural element, with one singular element per item (for example <needs><need>...</need></needs>), except that donation points are named <None> in /foodbank/{slug}/ and /donationpoints/search/. Null values and empty strings are both empty elements. Date-times have six fractional digits, or none when the microseconds are zero.";
const CSV_NOTE =
  "The same data as CSV, in UTF-8, with a header row and one row per item. Nested fields are joined with an underscore, so `politics.mp_party` is the column `politics_mp_party`. `lat_lng` is split into `latitude` and `longitude`. Date-times are to the second, with a space separator (2026-11-28 15:19:16). Null values are empty cells. Cells can contain line breaks, for example in addresses and lists of needs. New columns are added at the end.";
const YAML_NOTE =
  "The same data as the JSON response, as YAML. Keys are sorted alphabetically, and date-times use a space separator and six fractional digits, or none when the microseconds are zero (2026-11-28 15:19:16.847000).";

type TextFormat = "xml" | "yaml" | "csv";
const TEXT_FORMAT_NOTES: Record<TextFormat, string> = { xml: XML_NOTE, yaml: YAML_NOTE, csv: CSV_NOTE };

function ok(description: string, json: Schema, maxAge: number, textFormats: TextFormat[] = ["xml", "yaml"]): Schema {
  const content: Record<string, Schema> = { "application/json": { schema: json } };
  for (const format of textFormats) {
    content[`text/${format}`] = { schema: { type: "string", description: TEXT_FORMAT_NOTES[format] } };
  }
  return {
    description,
    headers: {
      "Cache-Control": cacheHeader(maxAge),
      "Access-Control-Allow-Origin": { $ref: "#/components/headers/AccessControlAllowOrigin" },
    },
    content,
  };
}

const BAD_REQUEST = { $ref: "#/components/responses/BadRequest" };
const NOT_FOUND = { $ref: "#/components/responses/NotFound" };
// OpenAPI 3.1 lets a Reference Object override the description, so each
// endpoint says which inputs reach its 500 (uncaught exceptions Django raised
// too -- frozen bug B5, reproduced, not fixed). B12's "never had a need" 500
// is gone since github #103; the body of every 500 under /api/ is now JSON.
const serverError = (description: string): Schema => ({ $ref: "#/components/responses/ServerError", description });
const SEARCH_500_LOOSE = "Sent when `lat_lng` is not exactly two numbers separated by a comma (for example `abc` or `51.5`), rather than a 400.";

// --- reusable schema fragments ------------------------------------------------

const GEO_POINT = ref("PointGeometry");

const politicsProperties = (where: string): Record<string, Schema> => ({
  parliamentary_constituency: nullable("string", `Name of the parliamentary constituency ${where} is in.`),
  mp: nullable("string", "Name of the MP for that constituency."),
  mp_party: nullable("string", "Political party of the MP for that constituency."),
  mp_parl_id: nullable("integer", "UK Parliament member id of the MP, as used by members.parliament.uk."),
  ward: nullable("string", `Name of the electoral ward ${where} is in.`),
  district: nullable("string", `Name of the local authority district ${where} is in.`),
  urls: ref("ConstituencyUrls"),
});

const foodbankUrls = (withMap: boolean): Schema =>
  obj({
    self: url("API URL of the food bank."),
    html: url("Give Food page for the food bank."),
    homepage: url("The food bank's own website."),
    shopping_list: url("The food bank's page listing what it needs donated."),
    ...(withMap ? { map: url("PNG map of the food bank and its locations.") } : {}),
  });

const charityProperties: Record<string, Schema> = {
  registration_id: nullable("string", "Number of the registered charity the food bank operates under."),
  // No `format: "uri"`: the charity number is pasted into the URL
  // unencoded, and production has one with a soft hyphen in it.
  register_url: nullable(
    "string",
    "Page for the charity on its regulator's register (England and Wales, Scotland, Northern Ireland or the Isle of Man). Null when there is no charity number, or the food bank is somewhere without a supported register.",
  ),
};

const CHARITY_DESCRIPTION = "The registered charity behind the food bank, if any.";

const charity = obj(charityProperties, undefined, { description: CHARITY_DESCRIPTION });

// /foodbank/{slug}/ only (github #83). The list and search endpoints keep the
// two-field shape above.
const charityDetail = obj(
  {
    ...charityProperties,
    details_url: {
      type: ["string", "null"],
      format: "uri",
      description:
        "Give Food's page about the charity, with its finances and trustees from the regulator. Only for food banks in England, Wales, Scotland or Northern Ireland whose charity Give Food holds details of, otherwise null. Use `register_url` when this is null.",
    },
  },
  undefined,
  { description: CHARITY_DESCRIPTION },
);

const needSummary = obj(
  {
    id: nullableRef("NeedId", `Unique identifier of the need. ${NO_NEED_NULL}`),
    needs: str(ITEM_LIST),
    excess: nullable("string", EXCESS_LIST),
    found: nullableRef("Timestamp", `When Give Food found the need. ${NO_NEED_NULL}`),
    number: {
      type: "integer",
      minimum: 0,
      description: 'Number of lines in `needs`, or 0 when it is "Nothing" or "Unknown".',
    },
  },
  undefined,
  { description: 'The food bank\'s most recently published need. A food bank with none gets `needs` "Unknown", `excess` null, `number` 0, and null `id` and `found`.' },
);

const foodbankRef = (withFacebook: boolean): Schema =>
  obj({
    name: str("Name of the food bank."),
    full_name: str(FULL_NAME),
    slug: ref("FoodbankSlug"),
    network: nullable("string", "Food bank network (Trussell, IFAN or Independent)."),
    ...(withFacebook ? { facebook_page: nullable("string", "The food bank's Facebook page name.") } : {}),
    urls: obj({ self: url("API URL of the food bank."), html: url("Give Food page for the food bank.") }),
  });

// The fields of /donationpoints/, the same in all its formats but for how
// `web` says there is no website.
const donationPointListProperties = (web: Schema): Record<string, Schema> => ({
  name: str('Name of the donation point. For a delivery address, the food bank\'s name followed by " delivery address".'),
  slug: ref("Slug"),
  ...companyFields("when the donation point isn't at a chain, and always null for a delivery address."),
  address: str(`${FULL_ADDRESS} For a delivery address, this is the address as Give Food holds it, which may have no postcode.`),
  url: url("Give Food page for the donation point, or for the food bank in the case of a delivery address."),
  network: nullable("string", "Network of the food bank collected for."),
  telephone: nullable("string", "Phone number. For a delivery address, the food bank's main phone number."),
  web,
  foodbank: str("Name of the food bank collected for."),
  foodbank_full_name: str(`Full name of the food bank collected for: ${FULL_NAME_RULE}`),
  foodbank_slug: ref("FoodbankSlug"),
  foodbank_url: url("Give Food page for the food bank collected for."),
  parliamentary_constituency: nullable(
    "string",
    "Name of the parliamentary constituency. Always null for a delivery address.",
  ),
});

function featureCollection(name: string, feature: Schema, description: string): Schema {
  return obj(
    {
      type: { type: "string", const: "FeatureCollection" },
      features: arrayOf(feature),
    },
    undefined,
    { title: name, description },
  );
}

const pointFeature = (properties: Schema): Schema =>
  obj({
    type: { type: "string", const: "Feature" },
    geometry: GEO_POINT,
    properties,
  });

// --- the document -------------------------------------------------------------

export const API2_OPENAPI = {
  openapi: "3.1.0",
  info: {
    title: "Give Food API",
    version: "2",
    summary: "UK food banks, their locations and donation points, and the items they need donated.",
    description: [
      "Give Food maintains the largest public database of UK food banks and the items they are asking to have donated. This API gives read-only access to it over HTTPS.",
      "",
      "No key or sign-up is needed. Every endpoint answers GET, and takes a `format` query parameter of `json` (the default), `xml` or `yaml`, plus `geojson` and `csv` where noted. Only /donationpoints/ has a different default, `geojson`. Paths end with a slash, as written here; without it the response is a 301 redirect to the slashed path.",
      "",
      "Every path is also served without the version, under https://www.givefood.org.uk/api/ (for example /api/foodbanks/). The `self` URLs in responses, and `json` in GeoJSON, always point at the /api/2/ form, whichever prefix served the request. The `html` and `url` URLs are Give Food web pages, not API URLs.",
      "",
      "**Rules.** Do good with the data, and credit Give Food with a link when you use it. If you show a food bank's details, link to the food bank too. Treat lists of needed items as a hint rather than a definitive list, link to the food bank's shopping list where you can, and don't modify or reorder the lists. Keep your copy up to date, because the data changes many times a day. Don't bulk email, call or message the contact details. Full rules: https://www.givefood.org.uk/api/2/",
      "",
      "Date-times are UTC, written without an offset.",
      "",
      'A 404 or 500 has a JSON body, `{"error": "..."}`, whatever `format` was asked for, and can be read cross-origin. A 400 has an empty body, except for an unknown `item`.',
    ].join("\n"),
    contact: { name: "Give Food", url: `${SITE_DOMAIN}/`, email: "mail@givefood.org.uk" },
  },
  externalDocs: { description: "Interactive API documentation", url: `${SITE_DOMAIN}/api/2/docs/` },
  servers: [{ url: `${SITE_DOMAIN}/api/2`, description: "Production" }],
  security: [],
  tags: [
    { name: "Food banks", description: "Food bank organisations." },
    { name: "Locations", description: "Distribution sites run by food banks, other than their main address." },
    { name: "Donation points", description: "Places that collect donations for food banks, such as supermarkets." },
    { name: "Needs", description: "What food banks are asking to have donated." },
    {
      name: "Excess",
      description:
        "Items food banks have too much of, so would rather not be given. Not an endpoint of its own: these operations return them in an `excess` field beside the needs.",
    },
    { name: "Constituencies", description: "UK parliamentary constituencies and the food banks in them." },
    { name: "Items", description: "The categories needed items are sorted into, for searching by item." },
  ],
  paths: {
    "/foodbanks/": {
      get: {
        operationId: "listFoodbanks",
        tags: ["Food banks"],
        summary: "List all food banks",
        description:
          "Every food bank, in no particular order. With `format=geojson`, a FeatureCollection with one Point per food bank instead. With `format=csv`, one row per food bank, with nested fields as columns such as `politics_mp_party`, and `lat_lng` split into `latitude` and `longitude`.",
        parameters: [formatParam(["json", "xml", "yaml", "geojson", "csv"], "json", FORMAT_DESCRIPTION)],
        responses: {
          "200": ok(
            "All food banks.",
            { oneOf: [arrayOf(ref("Foodbank")), ref("FoodbanksFeatureCollection")] },
            SECONDS_IN_HOUR,
            ["xml", "yaml", "csv"],
          ),
          "400": BAD_REQUEST,
        },
      },
    },
    "/foodbank/{slug}/": {
      get: {
        operationId: "getFoodbank",
        tags: ["Food banks", "Excess"],
        summary: "Get one food bank",
        description:
          "A food bank, including its locations, donation points, latest need and the nearest other food banks. With `format=geojson`, a FeatureCollection of the food bank, its locations and its donation points. In XML, each item of `donationpoints` is an element named `None`.",
        parameters: [
          { $ref: "#/components/parameters/FoodbankSlug" },
          formatParam(["json", "xml", "yaml", "geojson"], "json", FORMAT_DESCRIPTION),
        ],
        responses: {
          "200": ok(
            "The food bank.",
            { oneOf: [ref("FoodbankDetail"), ref("FoodbankFeatureCollection")] },
            SECONDS_IN_DAY,
          ),
          "400": BAD_REQUEST,
          "404": NOT_FOUND,
        },
      },
    },
    "/foodbank/{slug}/charity/": {
      get: {
        operationId: "getFoodbankCharity",
        tags: ["Food banks"],
        summary: "Get the charity behind a food bank",
        description:
          "The registered charity a food bank is or operates under, from its regulator's register: the same details as the food bank's charity page on Give Food (`charity.details_url` on /foodbank/{slug}/). 404 when that page doesn't exist: when Give Food holds no charity name for the food bank, or it isn't in England, Wales, Scotland or Northern Ireland. `charity.details_url` is null for exactly those food banks.",
        parameters: [
          { $ref: "#/components/parameters/FoodbankSlug" },
          formatParam(["json", "xml", "yaml"], "json", FORMAT_DESCRIPTION),
        ],
        responses: {
          "200": ok("The charity.", ref("Charity"), SECONDS_IN_DAY),
          "400": BAD_REQUEST,
          "404": NOT_FOUND,
        },
      },
    },
    "/foodbanks/search/": {
      get: {
        operationId: "searchFoodbanks",
        tags: ["Food banks", "Excess"],
        summary: "Find the nearest food banks",
        description:
          "The ten food banks nearest a point, closest first, each with its latest need. Give the point as `lat_lng`, or as an `address` to geocode. If both are given, `lat_lng` is used. A point outside the UK returns 400.",
        parameters: [
          {
            $ref: "#/components/parameters/SearchLatLng",
          },
          { $ref: "#/components/parameters/SearchAddress" },
          formatParam(["json", "xml", "yaml"], "json", "Response format. GeoJSON is not available for searches. Any other value returns an empty 400."),
        ],
        responses: {
          "200": ok("The nearest food banks, closest first.", arrayOf(ref("FoodbankSearchResult")), SECONDS_IN_DAY),
          "400": BAD_REQUEST,
          "500": serverError(
            "Sent when `lat_lng` passes this endpoint's character check (a comma, and nothing but digits, commas, hyphens and full stops) but is still not two numbers, for example `51.5,`.",
          ),
        },
      },
    },
    "/locations/": {
      get: {
        operationId: "listLocations",
        tags: ["Locations"],
        summary: "List all food bank locations",
        description:
          "Every location of every food bank. Food banks' main addresses are not included: see /foodbanks/ for those. With `format=geojson`, a FeatureCollection with one Point per location instead. With `format=csv`, one row per location; its `foodbank_slug` column matches `slug` in the /foodbanks/ CSV.",
        parameters: [formatParam(["json", "xml", "yaml", "geojson", "csv"], "json", FORMAT_DESCRIPTION)],
        responses: {
          "200": ok(
            "All locations of food banks.",
            { oneOf: [arrayOf(ref("Location")), ref("LocationsFeatureCollection")] },
            SECONDS_IN_MONTH,
            ["xml", "yaml", "csv"],
          ),
          "400": BAD_REQUEST,
        },
      },
    },
    "/locations/search/": {
      get: {
        operationId: "searchLocations",
        tags: ["Locations", "Excess"],
        summary: "Find the nearest food banks and locations",
        description:
          "The twenty places nearest a point, closest first, mixing food banks' main addresses (`type: organisation`) and their locations (`type: location`). Give the point as `lat_lng`, or as an `address` to geocode. If both are given, `lat_lng` is used. A point outside the UK returns 400.\n\nWith `item`, only food banks whose latest need includes that item category, and those food banks' locations, are returned, and only those within 20 km: up to twenty of them, closest first, or an empty list when none nearby needs it. This is the same search as the \"By item\" tab on https://www.givefood.org.uk/needs/.",
        parameters: [
          { $ref: "#/components/parameters/SearchLatLng" },
          { $ref: "#/components/parameters/SearchAddress" },
          {
            name: "item",
            in: "query",
            required: false,
            description:
              "Only return places whose food bank currently needs an item in this category. One of the names /items/ lists, matched exactly, including case. An empty value is the same as leaving it out. Any other value returns 400 with a JSON error message.",
            schema: ref("ItemCategory"),
            example: "Pasta",
          },
          formatParam(["json", "xml", "yaml"], "json", "Response format. GeoJSON is not available for searches. Any other value returns an empty 400."),
        ],
        responses: {
          "200": ok("The nearest food banks and locations, closest first.", arrayOf(ref("LocationSearchResult")), SECONDS_IN_DAY),
          "400": {
            description:
              "Sent for the same reasons as the other endpoints' empty 400 (see BadRequest), with an empty body, or when `item` is not a known category, with a JSON body saying so. The unknown-item response carries the CORS header; the empty one does not.",
            content: {
              "application/json": {
                schema: obj({ error: str("What was wrong with the request.") }),
                example: { error: 'Unknown item "pasta". See /api/2/items/ for the list.' },
              },
            },
          },
          "500": serverError(SEARCH_500_LOOSE),
        },
      },
    },
    "/donationpoints/": {
      get: {
        operationId: "listDonationPoints",
        tags: ["Donation points"],
        summary: "List all donation points",
        description:
          "Every donation point, followed by one entry for each food bank that has a separate delivery address for donations. For a delivery address, `address` and the coordinates are the delivery address's, and `parliamentary_constituency` is null; everything else is the food bank's own. The default format here is GeoJSON, a FeatureCollection with one Point per entry; use `format=json` for a plain list of the same fields with `lat_lng`. With `format=csv`, one row per entry; its `foodbank_slug` column matches `slug` in the /foodbanks/ CSV.",
        parameters: [formatParam(["geojson", "json", "xml", "yaml", "csv"], "geojson", FORMAT_DESCRIPTION)],
        responses: {
          "200": ok(
            "All donation points.",
            { oneOf: [ref("DonationPointsFeatureCollection"), arrayOf(ref("DonationPoint"))] },
            SECONDS_IN_WEEK,
            ["xml", "yaml", "csv"],
          ),
          "400": BAD_REQUEST,
        },
      },
    },
    "/donationpoints/search/": {
      get: {
        operationId: "searchDonationPoints",
        tags: ["Donation points", "Excess"],
        summary: "Find the nearest donation points",
        description:
          "The twenty places nearest a point where food can be donated, closest first, mixing donation points (`type: donationpoint`) and food bank locations that accept donations (`type: location`). Give the point as `lat_lng`, or as an `address` to geocode. If both are given, `lat_lng` is used. A point outside the UK returns 400. In XML, each item's element is named `None`.",
        parameters: [
          { $ref: "#/components/parameters/SearchLatLng" },
          { $ref: "#/components/parameters/SearchAddress" },
          formatParam(["json", "xml", "yaml"], "json", "Response format. GeoJSON is not available for searches. Any other value returns an empty 400."),
        ],
        responses: {
          "200": ok("The nearest donation points, closest first.", arrayOf(ref("DonationPointSearchResult")), SECONDS_IN_DAY),
          "400": BAD_REQUEST,
          "500": serverError(SEARCH_500_LOOSE),
        },
      },
    },
    "/needs/": {
      get: {
        operationId: "listNeeds",
        tags: ["Needs", "Excess"],
        summary: "List the latest needs",
        description:
          "The 100 published needs Give Food found most recently, across all food banks, ordered by `found`, newest first. Publishing does not move a need: one found days ago and published today is placed by when it was found. With `format=csv`, one row per need, with the items in `needs` and `excess` on separate lines of one cell.",
        parameters: [formatParam(["json", "xml", "yaml", "csv"], "json", FORMAT_DESCRIPTION)],
        responses: {
          "200": ok("The latest needs, newest `found` first.", arrayOf(ref("Need")), SECONDS_IN_HOUR, ["xml", "yaml", "csv"]),
          "400": BAD_REQUEST,
        },
      },
    },
    "/need/{id}/": {
      get: {
        operationId: "getNeed",
        tags: ["Needs", "Excess"],
        summary: "Get one need",
        description: "A single need, by its id.",
        parameters: [
          { $ref: "#/components/parameters/NeedId" },
          formatParam(["json", "xml", "yaml"], "json", FORMAT_DESCRIPTION),
        ],
        responses: {
          "200": ok("The need.", ref("Need"), SECONDS_IN_DAY),
          "400": BAD_REQUEST,
          "404": NOT_FOUND,
        },
      },
    },
    "/constituencies/": {
      get: {
        operationId: "listConstituencies",
        tags: ["Constituencies"],
        summary: "List all parliamentary constituencies",
        description: "Every UK parliamentary constituency, in no particular order. With `format=csv`, one row per constituency.",
        parameters: [formatParam(["json", "xml", "yaml", "csv"], "json", FORMAT_DESCRIPTION)],
        responses: {
          "200": ok("All parliamentary constituencies.", arrayOf(ref("ConstituencySummary")), SECONDS_IN_DAY, ["xml", "yaml", "csv"]),
          "400": BAD_REQUEST,
        },
      },
    },
    "/constituency/{slug}/": {
      get: {
        operationId: "getConstituency",
        tags: ["Constituencies", "Excess"],
        summary: "Get one parliamentary constituency",
        description:
          "A parliamentary constituency and the food banks and food bank locations in it, each with its latest need. With `format=geojson`, a FeatureCollection of those places followed by the constituency's boundary.",
        parameters: [
          { $ref: "#/components/parameters/ConstituencySlug" },
          formatParam(["json", "xml", "yaml", "geojson"], "json", FORMAT_DESCRIPTION),
        ],
        responses: {
          "200": ok(
            "The constituency.",
            { oneOf: [ref("Constituency"), ref("ConstituencyFeatureCollection")] },
            SECONDS_IN_WEEK,
          ),
          "400": BAD_REQUEST,
          "404": NOT_FOUND,
          "500": serverError(
            "Sent with `format=geojson` when no boundary is stored for the constituency.",
          ),
        },
      },
    },
    "/items/": {
      get: {
        operationId: "listItems",
        tags: ["Items"],
        summary: "List the item categories",
        description:
          "Every category `item` accepts on /locations/search/, in display order (alphabetical). The same list as the \"By item\" tab on https://www.givefood.org.uk/needs/. The list changes rarely, but it can change, so fetch it rather than copying it.",
        parameters: [formatParam(["json", "xml", "yaml"], "json", FORMAT_DESCRIPTION)],
        responses: {
          "200": ok("The item categories, in display order.", arrayOf(ref("ItemCategory")), SECONDS_IN_DAY),
          "400": BAD_REQUEST,
        },
      },
    },
  },
  components: {
    parameters: {
      FoodbankSlug: {
        name: "slug",
        in: "path",
        required: true,
        description: "The food bank's slug, as given in `slug` fields and in Give Food URLs.",
        schema: ref("FoodbankSlug"),
        example: "sid-valley",
      },
      ConstituencySlug: {
        name: "slug",
        in: "path",
        required: true,
        description: "The constituency's slug, as given by /constituencies/.",
        schema: ref("Slug"),
        example: "north-norfolk",
      },
      NeedId: {
        name: "id",
        in: "path",
        required: true,
        description: "The need's id, with or without dashes. An id that matches no need returns 404.",
        schema: {
          type: "string",
          pattern: "^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{32})$",
        },
        example: "5bf9e5e3-0158-476f-82f6-145c547092a2",
      },
      SearchLatLng: {
        name: "lat_lng",
        in: "query",
        required: false,
        description:
          "The point to search from, as latitude and longitude separated by a comma. Required unless `address` is given. Must be inside the UK (latitude 49.1 to 61.061, longitude -14.015517 to 2.0919117), or the response is 400. A value that is not two numbers separated by a comma is not always a 400: see each endpoint's 500 response.",
        schema: ref("LatLng"),
        example: "51.178889,-1.826111",
      },
      SearchAddress: {
        name: "address",
        in: "query",
        required: false,
        description:
          "An address, place name or postcode to search from, geocoded with Google Maps. Required unless `lat_lng` is given, and ignored when it is. \",UK\" is appended before geocoding, so an address Google does not recognise usually resolves to the middle of the UK and returns the places nearest there rather than an error. Only an outright geocoding failure returns 400.",
        schema: { type: "string" },
        example: "12 Millbank, Westminster, London SW1P 4QE",
      },
    },
    headers: {
      AccessControlAllowOrigin: {
        description:
          "Every successful response can be read cross-origin, and so can the JSON 404 and 500 errors. The empty-body 400s do not carry this header.",
        schema: { type: "string", const: "*" },
      },
    },
    responses: {
      BadRequest: {
        description:
          "Empty body. Sent when `format` is not allowed for the endpoint, or a search has no usable point: neither `lat_lng` nor `address`, a point outside the UK, or a geocoding failure.",
      },
      NotFound: {
        description: 'No such item. The body is JSON, `{"error": "Not found"}`, whatever `format` was asked for.',
        headers: { "Access-Control-Allow-Origin": { $ref: "#/components/headers/AccessControlAllowOrigin" } },
        content: {
          "application/json": {
            schema: obj({ error: str("Says what went wrong.") }),
            example: { error: "Not found" },
          },
        },
      },
      ServerError: {
        description:
          'Server error, for inputs the original API also failed on, such as a malformed `lat_lng` on a search. The body is JSON, `{"error": "Something went wrong"}`, whatever `format` was asked for.',
        headers: { "Access-Control-Allow-Origin": { $ref: "#/components/headers/AccessControlAllowOrigin" } },
        content: {
          "application/json": {
            schema: obj({ error: str("Says that something went wrong, without details.") }),
            example: { error: "Something went wrong" },
          },
        },
      },
    },
    schemas: {
      // --- scalars -----------------------------------------------------------
      Uuid: { type: "string", format: "uuid", description: "Unique identifier.", example: "d3268f14-4e5f-4f3d-8e3a-9b0c5d6e7f8a" },
      NeedId: { type: "string", format: "uuid", description: "Unique identifier of a need.", example: "5bf9e5e3-0158-476f-82f6-145c547092a2" },
      Slug: { type: "string", pattern: "^[-a-zA-Z0-9_]+$", description: "URL-safe name.", example: "north-norfolk" },
      ItemCategory: {
        type: "string",
        enum: [...ITEM_CATEGORIES],
        description: "An item category, as listed by /items/. New categories may be added, so treat the list here as a snapshot.",
        example: "Pasta",
      },
      FoodbankSlug: { type: "string", pattern: "^[-a-zA-Z0-9_]+$", description: "URL-safe name of the food bank.", example: "sid-valley" },
      LatLng: {
        type: "string",
        pattern: "^-?[0-9]+(\\.[0-9]+)?,-?[0-9]+(\\.[0-9]+)?$",
        description: "Latitude and longitude in decimal degrees, separated by a comma.",
        example: "50.6895,-3.2405",
      },
      Timestamp: {
        type: "string",
        pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{3})?$",
        description:
          "UTC date and time in ISO 8601 form, without an offset, truncated to the millisecond. The fraction is left out only when the stored microseconds are all zero, so `.000` can appear.",
        example: "2026-11-28T15:19:16.847",
      },
      ConstituencyUrls: obj(
        {
          self: url("API URL of the parliamentary constituency."),
          html: url("Give Food page for the parliamentary constituency."),
        },
        undefined,
        { description: CONSTITUENCY_URLS_NOTE },
      ),
      PointGeometry: obj(
        {
          type: { type: "string", const: "Point" },
          coordinates: {
            type: "array",
            description: "Longitude then latitude, as GeoJSON requires.",
            items: { type: "number" },
            minItems: 2,
            maxItems: 2,
          },
        },
        undefined,
        { description: "A GeoJSON Point." },
      ),
      Politics: obj(politicsProperties("the place"), undefined, {
        description: "The place's parliamentary constituency, MP and local government areas.",
      }),

      // --- food banks --------------------------------------------------------
      Foodbank: obj(
        {
          id: ref("Uuid"),
          name: str(FULL_NAME),
          full_name: str(`${FULL_NAME} The same as \`name\` on this endpoint; elsewhere \`name\` is the short name and only \`full_name\` has the suffix.`),
          alt_name: nullable("string", "Alternative name, for example in Welsh."),
          slug: ref("FoodbankSlug"),
          phone: nullable("string", "Phone number."),
          secondary_phone: nullable("string", "Second phone number."),
          email: str("Contact email address.", { format: "email" }),
          address: str(FULL_ADDRESS),
          postcode: str("Postcode."),
          closed: { type: "boolean", deprecated: true, description: "Always false. A food bank that stops running is removed, not marked closed." },
          country: str("Country, or Crown dependency, the food bank is in.", {
            examples: ["England", "Scotland", "Wales", "Northern Ireland", "Isle of Man", "Jersey", "Guernsey"],
          }),
          lat_lng: ref("LatLng"),
          network: nullable("string", "Food bank network: Trussell, IFAN or Independent."),
          created: { $ref: "#/components/schemas/Timestamp", description: "When Give Food first added the food bank." },
          urls: foodbankUrls(false),
          charity,
          politics: { $ref: "#/components/schemas/Politics", description: "Where the food bank's main address is." },
        },
        undefined,
        { description: "A food bank, as listed by /foodbanks/." },
      ),
      Charity: obj(
        {
          name: str("The charity's name, in title case."),
          registration_id: nullable("string", "The charity's number on its register."),
          just_foodbank: {
            type: "boolean",
            description: "True when the food bank is the charity itself, false when it is run by a bigger charity, such as a church.",
          },
          regulator: str("The charity's regulator: Charity Commission for England and Wales, Office of the Scottish Charity Regulator or Charity Commission for Northern Ireland."),
          type: nullable(
            "string",
            "The charity's legal form in plain words, such as \"Charitable incorporated organisation\" or \"Trust\". Null when unknown, or when the register says only \"Other\".",
          ),
          registered: { type: ["string", "null"], format: "date", description: "The day the charity was registered, or null." },
          objectives: nullable("string", "What the charity says it is for, in its own words, from the register. Can hold newlines. Null when blank."),
          purposes: arrayOf(str("One purpose."), "The register's list of the charity's purposes, in sentence case, such as \"The prevention or relief of poverty\". Empty when there are none."),
          years: arrayOf(
            obj({
              date: str("The last day of the financial year.", { format: "date" }),
              income: { type: "number", description: "Income for the year, in pounds." },
              expenditure: { type: "number", description: "Spending for the year, in pounds." },
            }),
            "The charity's income and spending for each financial year the register has, newest first. Empty when there are none.",
          ),
          foodbank: obj({
            name: str("Name of the food bank, as on /foodbank/{slug}/."),
            full_name: str(FULL_NAME),
            slug: ref("FoodbankSlug"),
          }),
          urls: obj({
            self: url("API URL of this charity."),
            html: url("Give Food page for the charity."),
            foodbank: url("API URL of the food bank."),
            register: nullable("string", "Page for the charity on its regulator's register."),
            open_charities: nullable("string", "Page for the charity on OpenCharities, with its trustees, accounts and history."),
          }),
        },
        undefined,
        { description: "The registered charity behind a food bank." },
      ),
      FoodbankDetail: obj(
        {
          id: ref("Uuid"),
          name: str("Name of the food bank, without the \"Foodbank\" suffix that /foodbanks/ adds."),
          full_name: str(FULL_NAME),
          alt_name: nullable("string", "Alternative name, for example in Welsh."),
          slug: ref("FoodbankSlug"),
          phone: nullable("string", "Phone number."),
          secondary_phone: nullable("string", "Second phone number."),
          email: str("Contact email address.", { format: "email" }),
          facebook_page: nullable(
            "string",
            "The food bank's Facebook page name or path, without the domain, or null when it has none. The page is at https://www.facebook.com/{facebook_page}.",
          ),
          address: str(FULL_ADDRESS),
          postcode: str("Postcode."),
          address_is_administrative: {
            type: "boolean",
            description: "Whether `address` is an office rather than somewhere people can visit. The website shows such an address without directions or a photo.",
          },
          is_school: {
            type: "boolean",
            description: "Whether the food bank is at a school, and so may not be open to the public.",
          },
          closed: { type: "boolean", deprecated: true, description: "Always false. A food bank that stops running is removed, not marked closed." },
          lat_lng: ref("LatLng"),
          network: nullable("string", "Food bank network: Trussell, IFAN or Independent."),
          created: { $ref: "#/components/schemas/Timestamp", description: "When Give Food first added the food bank." },
          urls: obj(
            {
              ...(foodbankUrls(true).properties as Record<string, Schema>),
              network: {
                type: ["string", "null"],
                format: "uri",
                description: "Website of the food bank's network, for Trussell and IFAN food banks. Null for an independent food bank.",
              },
            },
          ),
          charity: charityDetail,
          delivery_address: nullable("string", "Separate address for delivering donations, or an empty string or null when there isn't one."),
          delivery_lat_lng: {
            anyOf: [ref("LatLng"), { type: "null" }],
            description: "Latitude and longitude of the delivery address, or null.",
          },
          locations: arrayOf(ref("FoodbankDetailLocation"), "All of the food bank's locations, sorted by name."),
          donationpoints: arrayOf(ref("FoodbankDetailDonationPoint"), "All of the food bank's donation points, sorted by name."),
          politics: obj(
            (({ mp_parl_id: _omitted, ...rest }) => rest)(politicsProperties("the food bank's main address")),
            undefined,
            { description: "Where the food bank's main address is. Unlike every other politics object, this one has no mp_parl_id." },
          ),
          need: obj(
            {
              id: nullableRef("NeedId", `Unique identifier of the need. ${NO_NEED_NULL}`),
              needs: str(ITEM_LIST),
              excess: nullable("string", EXCESS_LIST),
              created: nullableRef("Timestamp", `When Give Food found the need. Called \`found\` on every other endpoint. ${NO_NEED_NULL}`),
              self: { type: ["string", "null"], format: "uri", description: `API URL of the need. ${NO_NEED_NULL}` },
            },
            undefined,
            {
              description:
                'The food bank\'s most recently published need. A food bank with none gets `needs` "Unknown", `excess` null, and null `id`, `created` and `self`.',
            },
          ),
          nearby_foodbanks: arrayOf(
            ref("NearbyFoodbank"),
            "Up to ten nearby food banks, closest first. The eleven food banks nearest this one are ranked and the first is dropped, which is normally this food bank itself.",
          ),
        },
        undefined,
        {
          description:
            "A food bank, as returned by /foodbank/{slug}/. Unlike /foodbanks/, there is no top-level `country`, and `name` has no suffix.",
        },
      ),
      FoodbankDetailLocation: obj(
        {
          id: ref("Uuid"),
          name: str("Name of the location."),
          slug: ref("Slug"),
          address: str(LOCATION_ADDRESS),
          postcode: nullable("string", "Postcode."),
          lat_lng: ref("LatLng"),
          phone: nullable("string", "The location's own phone number, if it has one."),
          is_donation_point: nullable("boolean", "Whether donations can be dropped off here."),
          is_mobile: { type: "boolean", description: "Whether this is a stop for a mobile food bank rather than a fixed building." },
          politics: {
            $ref: "#/components/schemas/Politics",
            description: "Where the location is. Note that `mp_parl_id` here is the parent food bank's, not the location's own.",
          },
        },
        undefined,
        { description: "A location in /foodbank/{slug}/." },
      ),
      FoodbankDetailDonationPoint: obj(
        {
          id: ref("Uuid"),
          name: str("Name of the donation point."),
          slug: ref("Slug"),
          ...companyFields("when it isn't at a chain."),
          address: str(FULL_ADDRESS),
          postcode: str("Postcode."),
          lat_lng: ref("LatLng"),
          phone: nullable("string", "Phone number."),
          url: { type: ["string", "null"], format: "uri", description: "The donation point's own website, or null when it has none." },
          opening_hours: nullable("string", "Opening hours, one day per line."),
          wheelchair_accessible: nullable("boolean", "Whether the donation point is wheelchair accessible, or null if unknown."),
          in_store_only: {
            type: "boolean",
            description: "Whether the donation point only accepts items bought in the store. Some will still take other items, so it is worth checking.",
          },
          notes: nullable("string", "Notes about the donation point, such as who it is for, or null when there are none. May contain newlines."),
          bank_holidays: bankHolidays(
            "Bank holidays in the next 8 days (today and the 7 days after it, UK time) in the donation point's country, oldest first, when opening hours may vary. Empty when there are none, and always empty outside England, Wales, Scotland and Northern Ireland. Eight days rather than seven because this response may be cached for up to a day.",
          ),
          politics: { $ref: "#/components/schemas/Politics", description: "Where the donation point is." },
        },
        undefined,
        { description: "A donation point in /foodbank/{slug}/." },
      ),
      NearbyFoodbank: obj(
        {
          name: str("Name of the food bank."),
          full_name: str(FULL_NAME),
          slug: ref("FoodbankSlug"),
          urls: foodbankUrls(false),
          address: str(FULL_ADDRESS),
          lat_lng: ref("LatLng"),
        },
        undefined,
        { description: "A nearby food bank in /foodbank/{slug}/." },
      ),
      FoodbankSearchResult: obj(
        {
          id: ref("Uuid"),
          name: str("Name of the food bank, without a \"Foodbank\" suffix."),
          full_name: str(FULL_NAME),
          alt_name: nullable("string", "Alternative name, for example in Welsh."),
          slug: ref("FoodbankSlug"),
          phone: nullable("string", "Phone number."),
          secondary_phone: nullable("string", "Second phone number."),
          email: str("Contact email address.", { format: "email" }),
          address: str(FULL_ADDRESS),
          postcode: str("Postcode."),
          lat_lng: ref("LatLng"),
          distance_m: { type: "integer", minimum: 0, description: "Distance from the search point in metres, rounded down." },
          distance_mi: { type: "number", minimum: 0, description: "Distance from the search point in miles, to two decimal places." },
          needs: needSummary,
          urls: foodbankUrls(true),
          charity,
          politics: { $ref: "#/components/schemas/Politics", description: "Where the food bank's main address is." },
        },
        undefined,
        { description: "A food bank found by /foodbanks/search/." },
      ),

      // --- locations ---------------------------------------------------------
      Location: obj(
        {
          id: ref("Uuid"),
          name: str("Name of the location."),
          slug: ref("Slug"),
          phone: nullable("string", "Phone number: the location's own, or else its food bank's."),
          email: str("Email address: the location's own, or else its food bank's.", { format: "email" }),
          address: str(LOCATION_ADDRESS),
          postcode: nullable("string", "Postcode."),
          lat_lng: ref("LatLng"),
          urls: obj({ html: url("Give Food page for the location.") }),
          foodbank: foodbankRef(false),
          politics: { $ref: "#/components/schemas/Politics", description: "Where the location is." },
        },
        undefined,
        { description: "A food bank location, as listed by /locations/." },
      ),
      LocationSearchResult: obj(
        {
          id: ref("Uuid"),
          type: {
            type: "string",
            enum: ["organisation", "location"],
            description: "`organisation` for a food bank's main address, `location` for one of its other locations.",
          },
          slug: ref("Slug"),
          name: str("Name of the food bank or location."),
          lat_lng: ref("LatLng"),
          distance_m: { type: "integer", minimum: 0, description: "Distance from the search point in metres, rounded down." },
          distance_mi: { type: "number", minimum: 0, description: "Distance from the search point in miles, to two decimal places." },
          address: str(`For an \`organisation\`: ${FULL_ADDRESS} For a \`location\`: ${LOCATION_ADDRESS}`),
          postcode: nullable("string", "Postcode."),
          politics: { $ref: "#/components/schemas/Politics", description: "Where the food bank or location is." },
          phone: nullable("string", "Phone number. For a location, its own or else its food bank's."),
          email: str("Email address. For a location, its own or else its food bank's.", { format: "email" }),
          needs: needSummary,
          foodbank: {
            ...foodbankRef(true),
            description: "The food bank. For an `organisation` result, this is the result itself.",
          },
          urls: obj({
            html: url("Give Food page for the food bank or location."),
            homepage: url("The food bank's own website, with a ref=givefood.org.uk query parameter added."),
          }),
        },
        undefined,
        { description: "A place found by /locations/search/." },
      ),

      // --- donation points ---------------------------------------------------
      DonationPoint: obj(
        {
          ...donationPointListProperties({
            type: ["string", "null"],
            format: "uri",
            description: "Website, with a ref=givefood.org.uk query parameter added, or null when there is none.",
          }),
          lat_lng: { $ref: "#/components/schemas/LatLng", description: "Latitude and longitude, separated by a comma. For a delivery address, those of the delivery address." },
        },
        undefined,
        { description: "A donation point or food bank delivery address, as listed by /donationpoints/." },
      ),
      DonationPointSearchResult: obj(
        {
          id: ref("Uuid"),
          type: {
            type: "string",
            enum: ["donationpoint", "location"],
            description: "`donationpoint` for a donation point, `location` for a food bank location that accepts donations.",
          },
          slug: ref("Slug"),
          name: str("Name of the donation point or location."),
          ...companyFields("when a donation point isn't at a chain, and always null for a location."),
          lat_lng: ref("LatLng"),
          distance_m: { type: "integer", minimum: 0, description: "Distance from the search point in metres, rounded down." },
          distance_mi: { type: "number", minimum: 0, description: "Distance from the search point in miles, to two decimal places." },
          address: str(`For a \`donationpoint\`: ${FULL_ADDRESS} For a \`location\`: ${LOCATION_ADDRESS}`),
          postcode: nullable("string", "Postcode."),
          politics: { $ref: "#/components/schemas/Politics", description: "Where the donation point or location is." },
          needs: {
            ...needSummary,
            description: 'The latest need of the food bank the place collects for. When it has none, `needs` is "Unknown", `excess` null, `number` 0, and `id` and `found` are null.',
          },
          foodbank: { ...foodbankRef(false), description: "The food bank the place collects for." },
          phone: nullable("string", "Phone number. For a location, its own or else its food bank's."),
          email: str("Email address: the location's own, or else its food bank's. Only present when `type` is `location`.", {
            format: "email",
          }),
          opening_hours: nullable(
            "string",
            "The donation point's opening hours, one day per line, the same as in /foodbank/{slug}/. Null when there are none, and always null for a location.",
          ),
          bank_holidays: bankHolidays(
            "Bank holidays in the next 8 days (today and the 7 days after it, UK time) in the donation point's country, oldest first, when opening hours may vary, the same as in /foodbank/{slug}/. Empty when there are none, and always empty for a location.",
          ),
          url: {
            type: ["string", "null"],
            format: "uri",
            description: "The donation point's own website, or null when it has none. Always null for a location.",
          },
          urls: obj(
            {
              html: url("Give Food page for the donation point or location."),
              homepage: url("Website of the donation point, the same as `url`. Only present for a donation point that has one."),
            },
            ["html"],
          ),
        },
        ["id", "type", "slug", "name", "company", "company_slug", "lat_lng", "distance_m", "distance_mi", "address", "postcode", "politics", "needs", "foodbank", "phone", "opening_hours", "bank_holidays", "url", "urls"],
        { description: "A place found by /donationpoints/search/." },
      ),

      // --- needs -------------------------------------------------------------
      Need: obj(
        {
          id: ref("NeedId"),
          found: { $ref: "#/components/schemas/Timestamp", description: "When Give Food found the need." },
          foodbank: obj({
            name: nullable("string", "Name of the food bank. Null for a need whose food bank no longer exists."),
            full_name: nullable("string", `${FULL_NAME} Null for a need whose food bank no longer exists.`),
            slug: str("Slug of the food bank. An empty string for a need whose food bank no longer exists, which makes the two URLs below dead ends."),
            urls: obj({ self: url("API URL of the food bank."), html: url("Give Food page for the food bank.") }),
          }),
          needs: str(ITEM_LIST),
          excess: nullable("string", EXCESS_LIST),
          self: url("API URL of the need."),
        },
        undefined,
        { description: "A list of items a food bank asked to have donated, at one point in time." },
      ),

      // --- constituencies ----------------------------------------------------
      ConstituencySummary: obj(
        {
          name: nullable("string", "Name of the parliamentary constituency."),
          slug: ref("Slug"),
          country: nullable("string", "Country the constituency is in."),
          urls: obj({
            self: url("API URL of the parliamentary constituency."),
            html: url("Give Food page for the parliamentary constituency."),
          }),
        },
        undefined,
        { description: "A parliamentary constituency, as listed by /constituencies/." },
      ),
      Constituency: obj(
        {
          name: nullable("string", "Name of the parliamentary constituency."),
          slug: ref("Slug"),
          foodbanks: arrayOf(
            ref("ConstituencyFoodbank"),
            "Food banks whose main address is in the constituency, followed by food bank locations in it. Neither group is sorted.",
          ),
        },
        undefined,
        { description: "A parliamentary constituency, as returned by /constituency/{slug}/." },
      ),
      ConstituencyFoodbank: obj(
        {
          name: str("Name of the food bank or location."),
          slug: ref("Slug"),
          lat_lng: ref("LatLng"),
          needs: str(`${ITEM_LIST} For a location, this is its food bank's.`),
          excess: nullable("string", EXCESS_LIST),
          urls: obj({
            self: url("API URL of the food bank, built from `slug`. For a location, `slug` is the location's own, so this URL is wrong and normally returns 404."),
            html: url("Give Food page for the food bank, built from `slug`. Wrong for a location, as with `self`."),
            homepage: url("The food bank's own website. For a location, its food bank's."),
            shopping_list: url("The food bank's page listing what it needs donated. For a location, its food bank's."),
            map: url("PNG map, built from `slug`. Wrong for a location, as with `self`."),
          }),
        },
        undefined,
        { description: "A food bank or food bank location in /constituency/{slug}/. Nothing in the object says which it is." },
      ),

      // --- GeoJSON -----------------------------------------------------------
      FoodbanksFeatureCollection: featureCollection(
        "FoodbanksFeatureCollection",
        pointFeature(
          obj({
            name: str("Name of the food bank, without a \"Foodbank\" suffix."),
            full_name: str(FULL_NAME),
            slug: ref("FoodbankSlug"),
            address: str(FULL_ADDRESS),
            country: str("Country, or Crown dependency, the food bank is in."),
            url: url("Give Food page for the food bank."),
            json: url("API URL of the food bank."),
            network: nullable("string", "Food bank network: Trussell, IFAN or Independent."),
            email: str("Contact email address.", { format: "email" }),
            telephone: nullable("string", "Phone number."),
            parliamentary_constituency: nullable("string", "Name of the parliamentary constituency."),
          }),
        ),
        "/foodbanks/?format=geojson: one Point per food bank.",
      ),
      FoodbankFeatureCollection: featureCollection(
        "FoodbankFeatureCollection",
        { anyOf: [ref("FoodbankFeature"), ref("FoodbankLocationFeature"), ref("FoodbankDonationPointFeature")] },
        "/foodbank/{slug}/?format=geojson: the food bank itself, then all its locations, then all its donation points.",
      ),
      FoodbankFeature: pointFeature(
        obj({
          name: str("Name of the food bank."),
          full_name: str(FULL_NAME),
          slug: ref("FoodbankSlug"),
          address: str(FULL_ADDRESS),
          url: url("Give Food page for the food bank."),
          network: nullable("string", "Food bank network: Trussell, IFAN or Independent."),
          email: str("Contact email address.", { format: "email" }),
          telephone: nullable("string", "Phone number."),
          parliamentary_constituency: nullable("string", "Name of the parliamentary constituency."),
        }),
      ),
      FoodbankLocationFeature: pointFeature(
        obj({
          name: str("Name of the location."),
          slug: ref("Slug"),
          address: str(LOCATION_ADDRESS),
          url: url("Give Food page for the location."),
          network: nullable("string", "Network of the location's food bank."),
          email: str("Email address: the location's own, or else its food bank's.", { format: "email" }),
          telephone: nullable("string", "Phone number: the location's own, or else its food bank's."),
          parliamentary_constituency: nullable("string", "Name of the parliamentary constituency."),
          is_donation_point: nullable("boolean", "Whether donations can be dropped off here."),
        }),
      ),
      FoodbankDonationPointFeature: pointFeature(
        obj({
          name: str("Name of the donation point."),
          slug: ref("Slug"),
          address: str(FULL_ADDRESS),
          url: url("Give Food page for the donation point."),
          web: { type: ["string", "null"], format: "uri", description: "Website of the donation point." },
          network: nullable("string", "Network of the donation point's food bank."),
          telephone: nullable("string", "Phone number."),
          opening_hours: nullable("string", "Opening hours, one day per line."),
          wheelchair_accessible: nullable("boolean", "Whether the donation point is wheelchair accessible, or null if unknown."),
          parliamentary_constituency: nullable("string", "Name of the parliamentary constituency."),
          is_donation_point: { type: "boolean", const: true, description: "Always true." },
        }),
      ),
      LocationsFeatureCollection: featureCollection(
        "LocationsFeatureCollection",
        pointFeature(
          obj({
            name: str('Full name of the location, followed by its food bank\'s full name, for example "Brixton, Norwood & Brixton Foodbank".'),
            slug: ref("Slug"),
            address: str(LOCATION_ADDRESS),
            url: url("Give Food page for the location."),
            network: nullable("string", "Network of the location's food bank."),
            email: str("Email address: the location's own, or else its food bank's.", { format: "email" }),
            telephone: nullable("string", "Phone number: the location's own, or else its food bank's."),
            foodbank: str("Name of the location's food bank."),
            foodbank_full_name: str(`Full name of the location's food bank: ${FULL_NAME_RULE}`),
            foodbank_slug: ref("FoodbankSlug"),
            foodbank_url: url("Give Food page for the location's food bank."),
            parliamentary_constituency: nullable("string", "Name of the parliamentary constituency."),
          }),
        ),
        "/locations/?format=geojson: one Point per food bank location.",
      ),
      DonationPointsFeatureCollection: featureCollection(
        "DonationPointsFeatureCollection",
        pointFeature(
          obj(
            donationPointListProperties({
              anyOf: [{ type: "string", format: "uri" }, { type: "boolean", const: false }],
              description:
                "Website, with a ref=givefood.org.uk query parameter added. `false`, not null, when a donation point has no website.",
            }),
          ),
        ),
        "/donationpoints/, by default or with ?format=geojson: one Point per donation point, then one per food bank delivery address.",
      ),
      ConstituencyFeatureCollection: featureCollection(
        "ConstituencyFeatureCollection",
        { anyOf: [ref("ConstituencyFoodbankFeature"), ref("ConstituencyBoundary")] },
        "/constituency/{slug}/?format=geojson: a Point for each food bank and location in the constituency, in the same order as the JSON response, and finally the constituency's boundary.",
      ),
      ConstituencyFoodbankFeature: pointFeature(
        obj({
          name: str("Name of the food bank or location."),
          slug: ref("Slug"),
          needs: str(`${ITEM_LIST} For a location, this is its food bank's.`),
          excess: nullable("string", EXCESS_LIST),
          url: url("Give Food page for the food bank or location."),
        }),
      ),
      ConstituencyBoundary: {
        type: "object",
        description:
          "The constituency's boundary, exactly as Give Food stores it from the ONS boundary data: normally a GeoJSON Feature with a Polygon or MultiPolygon geometry and the ONS's own properties.",
        properties: { type: { type: "string" } },
        required: ["type"],
      },
    },
  },
};

const BODY = JSON.stringify(API2_OPENAPI, null, 2);

// The spec only changes with a deploy, and wrangler.jsonc's
// cross_version_cache keeps cached responses across deploys, so the TTL is
// the bound on how long an old spec outlives the code it describes. An hour,
// like the busiest list endpoints, rather than a day. CORS is open so that
// Swagger UI, editors and code generators hosted elsewhere can fetch it.
export function api2OpenApi(_c: Context<AppEnv>): Response {
  return new Response(BODY, {
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": apiCacheControl(SECONDS_IN_HOUR),
    },
  });
}
