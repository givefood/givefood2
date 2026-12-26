import { formatJson, formatXml, formatYaml, xmlItemName, type SerialisableValue } from "@givefood/serialise";

// Port of gfapi2/func.py's ApiResponse() + its ALLOWED_FORMATS table,
// read verbatim from source. json/geojson both render through the same
// JSON encoder (geojson is just a GeoJSON-shaped dict, not a distinct
// wire format -- func.py routes both to the same JsonResponse branch).
// CORS is 2xx-only by construction here: the 400 branch returns before
// the header would be set, matching the real asymmetry PLAN.md's §7.7.2
// documents (a malformed request gets an opaque CORS failure, not a
// clean 400, in any browser client -- reproduce it, don't fix it).
const STD_FORMATS = ["json", "xml", "yaml"];
const STD_FORMATS_GEOJSON = ["json", "xml", "yaml", "geojson"];

const ALLOWED_FORMATS: Record<string, string[]> = {
  foodbank: STD_FORMATS_GEOJSON,
  foodbanks: STD_FORMATS_GEOJSON,
  location: STD_FORMATS,
  locations: STD_FORMATS_GEOJSON,
  donationpoints: STD_FORMATS_GEOJSON,
  need: STD_FORMATS,
  needs: STD_FORMATS,
  constituency: STD_FORMATS_GEOJSON,
  constituencies: STD_FORMATS,
  items: STD_FORMATS,
  // GET /foodbank/<slug>/charity/ (routes/api2/charity.ts), for the apps.
  charity: STD_FORMATS,
};

export const SECONDS_IN_HOUR = 3600;
export const SECONDS_IN_DAY = 86400;
export const SECONDS_IN_WEEK = 604800;
export const SECONDS_IN_MONTH = 2419200;

// What a BROWSER or app may keep an API response for, whatever the route's
// TTL. github #97, decided 29 Nov 2026: this used to send the route's TTL as
// both max-age and s-maxage, so a food bank or need detail response sat in an
// iOS URL cache (or any other client's) for a day -- an app opened from a
// needs notification could show yesterday's list. The edge is purged when a
// food bank changes (middleware/cacheTag.ts, queues/cachePurge.ts); a client's
// cache cannot be, so it gets five minutes and the edge keeps the long TTL.
// Same split, and the same number, as middleware/pageCacheControl.ts's
// BROWSER_MAX_AGE for HTML.
export const API_BROWSER_MAX_AGE = 300;

// The Cache-Control every gfapi2 response carries. s-maxage is the route's
// TTL unchanged: shared caches, Workers Caching included, take it over
// max-age (RFC 9111 s5.2.2.10), so the edge TTL is exactly what it was
// before the browser cap. Math.min passes NaN and negatives through as
// before, so a route bug still shows up as an unparseable header.
export function apiCacheControl(maxAgeSeconds: number): string {
  return `public, max-age=${Math.min(maxAgeSeconds, API_BROWSER_MAX_AGE)}, s-maxage=${maxAgeSeconds}`;
}

export function apiResponse(
  data: SerialisableValue,
  objName: keyof typeof ALLOWED_FORMATS,
  format: string,
  maxAgeSeconds: number,
  // The XML element name of each item of a top-level list, for a list whose
  // name isn't in xml.ts's table.
  xmlItem?: string,
): Response {
  const allowed = ALLOWED_FORMATS[objName] as string[]; // objName's type guarantees a hit; noUncheckedIndexedAccess doesn't know that
  if (!allowed.includes(format)) {
    return new Response("", { status: 400 }); // HttpResponseBadRequest() -- empty body, no CORS header
  }

  let body: string;
  let contentType: string;
  if (format === "json" || format === "geojson") {
    body = formatJson(data, 2);
    contentType = "application/json";
  } else if (format === "xml") {
    // formatXml/formatYaml take an array or a keyed object -- a `need`/
    // `foodbank` detail endpoint passes an object, a list endpoint passes
    // response_list (a bare array) straight through, matching the Python
    // source exactly either way (see formatXml's own header comment).
    const itemName = xmlItem === undefined ? undefined : (key: string) => (key === objName ? xmlItem : xmlItemName(key));
    body = formatXml(objName, data as SerialisableValue[] | { [key: string]: SerialisableValue }, itemName);
    contentType = "text/xml";
  } else {
    body = formatYaml(data as SerialisableValue[] | { [key: string]: SerialisableValue });
    contentType = "text/yaml";
  }

  return new Response(body, {
    headers: {
      "Content-Type": contentType,
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": apiCacheControl(maxAgeSeconds),
    },
  });
}

// github #103. Every path under /api/, of any API version. Used by index.ts's
// app.notFound and app.onError to answer in JSON there instead of with the
// site's HTML error pages.
export function isApiPath(path: string): boolean {
  return path.startsWith("/api/");
}

// The JSON 404 and 500 under /api/ (github #103): `{"error": "..."}` with the
// CORS header that apiResponse() above gives every normal API response, so a
// browser client can read why its request failed. No Cache-Control, as the
// HTML error pages have none. The status is the caller's: this changes the
// body, never the code. The empty-body 400s above are not routed here.
export function apiErrorResponse(message: string, status: 404 | 500): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
