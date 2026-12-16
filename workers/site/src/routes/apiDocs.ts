import type { Context } from "hono";
import { getPublishedNeeds, toDashedUuid } from "@givefood/db";
import { buildPageContext, render } from "@givefood/templates";
import type { AppEnv } from "../types";
import { dbSession } from "../lib/session";
import { elapsedMs } from "../middleware/serverTiming";
import { descriptionHtml, OpenApiFields } from "../lib/openapiFields";
import { API2_OPENAPI } from "./api2/openapi";

// The three HTML doc pages PLAN.md calls out as WP 2.7 (see index.ts's old
// notPortedYet mount for this group): gfapi1's deprecated-API page, and
// gfapi2's index + docs pages. Each is a straight `render()` through the
// same page.njk every other page extends -- see packages/templates.

function pageContext(c: Context<AppEnv>) {
  return { ...buildPageContext({ path: c.req.path }), render_time_ms: elapsedMs(c) };
}

// gfapi1 `api` (GET /api/1/) -- static doc page, no DB reads.
export async function api1Index(c: Context<AppEnv>): Promise<Response> {
  return c.html(await render("api1.njk", pageContext(c)));
}

// gfapi2 `index` (GET /api/2/). The real page's "Dumps" table (dumps were
// gfdumps' own daily CSV/JSON/XML exports) is gone -- WP 5.6, maintainer
// decision 2026-09-02: dropped entirely rather than built. See index.njk's
// own comment and PLAN.md §8.8.
export async function api2Index(c: Context<AppEnv>): Promise<Response> {
  return c.html(await render("api2/index.njk", pageContext(c)));
}

// Each method on the docs page, in sidebar order and grouped as the sidebar
// groups them, with the spec path it documents. Its id names its pane, and
// its hash (the id with the first "-" as "/") is the URL fragment that opens
// it. Everything else on a pane (title, description, parameters, formats,
// cache time and fields) comes from openapi.ts, so the page can't drift from
// the spec. /items/ and the `item` parameter are left off the page on purpose
// (Jason, Nov 2026): they are in the spec only. The full lists are not
// fetched until asked for, since they run to megabytes.
const DOC_GROUPS: { name: string; methods: { id: string; path: string; large?: boolean }[] }[] = [
  {
    name: "Food banks",
    methods: [
      { id: "foodbanks", path: "/foodbanks/", large: true },
      { id: "foodbank", path: "/foodbank/{slug}/" },
      { id: "foodbank-charity", path: "/foodbank/{slug}/charity/" },
      { id: "foodbanks-search", path: "/foodbanks/search/" },
    ],
  },
  {
    name: "Locations",
    methods: [
      { id: "locations", path: "/locations/", large: true },
      { id: "locations-search", path: "/locations/search/" },
    ],
  },
  {
    name: "Donation points",
    methods: [
      { id: "donationpoints", path: "/donationpoints/", large: true },
      { id: "donationpoints-search", path: "/donationpoints/search/" },
    ],
  },
  {
    name: "Needs",
    methods: [
      { id: "needs", path: "/needs/" },
      { id: "need", path: "/need/{id}/" },
    ],
  },
  {
    name: "Constituencies",
    methods: [
      { id: "constituencies", path: "/constituencies/" },
      { id: "constituency", path: "/constituency/{slug}/" },
    ],
  },
];

export const DOC_DEFAULT_METHOD = "foodbank";

const HIDDEN_PARAMS = new Set(["item"]);

const FORMAT_LABELS: Record<string, string> = { json: "JSON", xml: "XML", yaml: "YAML", geojson: "GeoJSON" };

const CACHE_LABELS: Record<number, string> = { 3600: "an hour", 86400: "a day", 604800: "a week" };

// The <datalist> of examples each Try it input offers, by spec path and
// parameter name. The lists themselves are rendered once, in docs.njk.
function examplesList(path: string, param: string): string | null {
  if (param === "slug") return path.startsWith("/constituency/") ? "constituency_examples" : "foodbank_examples";
  if (param === "id") return "need_examples";
  if (param === "address") return "address_examples";
  if (param === "lat_lng") return "lat_lng_examples";
  return null;
}

// The spec's own words for `format`, after the values it takes. The first is
// the default on every endpoint.
function formatDescription(values: string[], description: string): string {
  if (values.length < 2) return description;
  const list = values.map((v) => `\`${v}\``);
  return `One of ${list.join(", ")}. The default is ${list[0]}. ${description.replace(/^Response format\.\s*/, "")}`.trim();
}

// Built once per isolate: the spec is a constant.
function buildDocMethods() {
  const spec = new OpenApiFields(API2_OPENAPI as unknown as Record<string, unknown>);
  return DOC_GROUPS.map((group) => ({
    name: group.name,
    methods: group.methods.map(({ id, path, large }) => {
      const table = spec.table(path);
      const op = spec.operation(path);
      const params = op.params.filter((p) => !HIDDEN_PARAMS.has(p.name));
      const formats = spec.formats(path).map((value) => ({ value, label: FORMAT_LABELS[value] ?? value }));
      const keys: string[] = [];
      const rows = table.rows.map((row, i) => {
        keys.length = row.depth;
        keys.push(row.name);
        const next = table.rows[i + 1];
        return {
          ...row,
          key: keys.join("."),
          has_children: !!next && next.depth > row.depth,
          description_html: descriptionHtml(row.description),
        };
      });
      return {
        id,
        hash: id.replace("-", "/"),
        path,
        api_path: `/api/2${path}`,
        large: !!large,
        summary: op.summary,
        description_html: op.description.split(/\n\s*\n/).map(descriptionHtml),
        cache: op.cacheSeconds === null ? null : (CACHE_LABELS[op.cacheSeconds] ?? `${op.cacheSeconds} seconds`),
        formats,
        formats_text: formats.map((f) => f.label).join(" · "),
        params: params.map((p) => ({
          ...p,
          description_html: descriptionHtml(p.name === "format" ? formatDescription(formats.map((f) => f.value), p.description) : p.description),
          list: examplesList(path, p.name),
        })),
        fields: { geojson_properties: table.geojsonProperties, rows },
      };
    }),
  }));
}

let docMethods: ReturnType<typeof buildDocMethods> | undefined;
export function api2DocMethods(): ReturnType<typeof buildDocMethods> {
  docMethods ??= buildDocMethods();
  return docMethods;
}

// gfapi2/views.py:33-40 -- static, verbatim from the Python source.
// The first of each list is what a Try it input starts with.
const EG_FOODBANKS = ["Sid Valley", "Kingsbridge", "Meon Valley", "Black Country"];
const EG_SEARCHES = [
  { type: "address", query: "12 Millbank, Westminster, London SW1P 4QE" },
  { type: "address", query: "Mount Pleasant Rd, Porthleven, Helston TR13 9JSE" },
  { type: "address", query: "Gartocharn, Scotland" },
  { type: "address", query: "Bexhill-on-Sea" },
  { type: "address", query: "ZE2 9AU" },
  { type: "lat_lng", query: "51.178889,-1.826111" },
  { type: "lat_lng", query: "52.090833,0.131944" },
];

// gfapi2/views.py:57 was `ParliamentaryConstituency.objects.all()
// .order_by("?")[:5]` -- a full random-order scan of ~650 rows on every
// cache miss. Replaced with a fixed list of five real constituencies
// (confirmed against production, 2026-08-30) rather than porting the
// random ordering: PLAN.md §7.6 calls this out explicitly as a deliberate,
// non-regressing change ("the output is already non-deterministic... flag
// it to the maintainer rather than doing it silently") -- consider this
// that flag.
const EG_PARL_CONS = ["Broadland and Fakenham", "Great Yarmouth", "North Norfolk", "Mid Norfolk", "South West Norfolk"];

// gfapi2 `docs` (GET /api/2/docs/) -- `eg_needs` stays a live query (PLAN.md
// accepts this page's structural-parity-only status; the 5 most recent
// published needs change several times a day either way).
export async function api2Docs(c: Context<AppEnv>): Promise<Response> {
  const session = dbSession(c);
  const recentNeeds = await getPublishedNeeds(session, 5);

  return c.html(
    await render("api2/docs.njk", {
      ...pageContext(c),
      groups: api2DocMethods(),
      default_method: DOC_DEFAULT_METHOD,
      eg_foodbanks: EG_FOODBANKS,
      eg_searches: EG_SEARCHES,
      eg_needs: recentNeeds.map((need) => toDashedUuid(need.need_id)),
      eg_parl_cons: EG_PARL_CONS,
    }),
  );
}
