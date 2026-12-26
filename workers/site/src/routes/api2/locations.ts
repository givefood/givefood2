import { Hono } from "hono";
import {
  getAllOpenLocationsFlagged,
  getFoodbanksByIds,
  getLocationsByIds,
  getOpenFoodbankCoordinates,
  getOpenLocationCoordinates,
  toDashedUuid,
  type CoordinateRow,
  type FoodbankChangeRow,
  type Session,
} from "@givefood/db";
import { R_EARTHDISTANCE, isUk, miles, nearest, type Ranked } from "@givefood/geo";
import { round2, type SerialisableValue } from "@givefood/serialise";
import type { AppEnv } from "../../types";
import { dbSession } from "../../lib/session";
import { geocode } from "../../lib/geocode";
import { rankLocationsByCategory } from "../../lib/findLocationsByCategory";
import { ITEM_CATEGORIES } from "../../lib/itemCategories";
import { apiCsvResponse, type CsvColumns } from "../../lib/apiCsv";
import { apiResponse, SECONDS_IN_DAY, SECONDS_IN_MONTH } from "../../lib/apiResponse";
import { foodbankFullName } from "../../lib/foodbankFullName";
import {
  emailOrFoodbankEmail,
  fullAddressNullable,
  fullAddressUnconditional,
  fullNameLocation,
  noItems,
  phoneOrFoodbankPhone,
  urlWithRefFoodbank,
} from "@givefood/models";

// gfapi2 `locations` / `location_search` -- givefood/urls.py: /locations/,
// /locations/search/. Ported straight from gfapi2/views.py, verbatim.
export const api2LocationsApp = new Hono<AppEnv>();

// Every "self"/"html" URL below is a literal "https://www.givefood.org.uk"
// prefix, not derived from the request (see task point 12) -- reproduced
// as a hardcoded string here, same as the sibling api2 route files.
const SITE_DOMAIN = "https://www.givefood.org.uk";

// FoodbankRow.lat_lng / FoodbankLocationRow.lat_lng are trusted, always
// well-formed "lat,lng" strings written by our own ingestion, not user
// input -- plain split+parseFloat, no validation, matching the sibling
// api2/foodbanks.ts's parseLatLng exactly (same column shape, same
// unguarded read the Django model methods do).
function parseLatLng(latLng: string): [number, number] {
  const parts = latLng.split(",");
  return [parseFloat(parts[0] as string), parseFloat(parts[1] as string)];
}

// Django's `is_uk(lat_lng)` does a bare `float(lat_lng.split(",")[0])` /
// `[1]` with NO format pre-validation before it here (frozen bug B5,
// PLAN.md §7.5.4 / §4.8.2: only `foodbank_search` has the `.isdigit()`
// guard seen in the sibling foodbanks.ts -- this endpoint relies on
// float() raising instead). Python's float() raises ValueError on
// non-numeric input, and unpacking two values from a comma count != 1
// raises too -- both uncaught, surfacing as a 500. JS's Number()/
// parseFloat() never throw (they silently return NaN), which would make
// `isUk(NaN, NaN) === true` instead -- a worse divergence than not
// matching Python's exact exception type, since it would let a garbage
// lat_lng return a 200 instead of erroring. This throws in the same
// situations Python's does, so the same uncaught-exception behaviour
// (not a clean 400) reaches the client. Deliberately NOT wrapped in a
// try/catch at either call site below.
function parseQueryLatLng(latLng: string): [number, number] {
  const parts = latLng.split(",");
  if (parts.length !== 2) throw new Error(`not enough values to unpack: '${latLng}'`);
  const [latStr, lngStr] = parts as [string, string];
  const lat = Number(latStr);
  const lng = Number(lngStr);
  if (latStr.trim() === "" || lngStr.trim() === "" || Number.isNaN(lat) || Number.isNaN(lng)) {
    throw new Error(`could not convert string to float: '${latLng}'`);
  }
  return [lat, lng];
}

// /locations/?format=csv. `foodbank_slug` joins it to the food banks CSV's
// `slug`. New columns go at the end, see lib/apiCsv.ts.
export const LOCATIONS_CSV_COLUMNS: CsvColumns = [
  "id",
  "name",
  "slug",
  "phone",
  "email",
  "address",
  "postcode",
  "lat_lng",
  "urls.html",
  "foodbank.name",
  "foodbank.full_name",
  "foodbank.slug",
  "foodbank.network",
  "foodbank.urls.self",
  "foodbank.urls.html",
  "politics.parliamentary_constituency",
  "politics.mp",
  "politics.mp_party",
  "politics.mp_parl_id",
  "politics.ward",
  "politics.district",
  "politics.urls.self",
  "politics.urls.html",
];

// --- locations (GET /locations/) ------------------------------------------
api2LocationsApp.get("/locations/", async (c) => {
  const format = c.req.query("format") ?? "json";
  const session = dbSession(c);

  // getAllOpenLocationsFlagged, NOT getAllOpenLocations: neither the json
  // nor the geojson branch below names boundary_geojson, and this is the
  // site's largest payload (572.8 MB/day). The projection removes
  // 3,466,212 bytes of D1 result payload per call (measured on production:
  // a median 161 ms -> 99 ms over 7 interleaved runs of each) and changes no
  // response byte -- the whole 2,258,305-byte body is unmoved. rows_read is
  // unchanged.
  const locations = await getAllOpenLocationsFlagged(session);

  let responseData: SerialisableValue;
  if (format !== "geojson") {
    responseData = locations.map((location) => ({
      id: toDashedUuid(location.uuid),
      name: location.name,
      slug: location.slug,
      phone: phoneOrFoodbankPhone(location.phone_number, location.foodbank_phone_number),
      email: emailOrFoodbankEmail(location.email, location.foodbank_email),
      address: fullAddressNullable(location.address, location.postcode),
      postcode: location.postcode,
      lat_lng: location.lat_lng,
      urls: { html: `${SITE_DOMAIN}/needs/at/${location.foodbank_slug}/${location.slug}/` },
      foodbank: {
        name: location.foodbank_name,
        // github #96.
        full_name: foodbankFullName(location.foodbank_name),
        slug: location.foodbank_slug,
        network: location.foodbank_network,
        urls: {
          self: `${SITE_DOMAIN}/api/2/foodbank/${location.foodbank_slug}/`,
          html: `${SITE_DOMAIN}/needs/at/${location.foodbank_slug}/`,
        },
      },
      politics: {
        parliamentary_constituency: location.parliamentary_constituency_name,
        // This endpoint is NOT affected by frozen bug B2 (the PARENT
        // food bank's mp_parl_id substitution is specific to the
        // foodbank() detail endpoint's location loop) -- the location's
        // own mp_parl_id column is used here, verbatim.
        mp: location.mp,
        mp_party: location.mp_party,
        mp_parl_id: location.mp_parl_id,
        ward: location.ward,
        district: location.district,
        urls: {
          self: `${SITE_DOMAIN}/api/2/constituency/${location.parliamentary_constituency_slug}/`,
          html: `${SITE_DOMAIN}/needs/in/constituency/${location.parliamentary_constituency_slug}/`,
        },
      },
    }));
    if (format === "csv") return apiCsvResponse(responseData, LOCATIONS_CSV_COLUMNS, "locations", SECONDS_IN_MONTH);
  } else {
    const features = locations.map((location) => {
      const [lat, lng] = parseLatLng(location.lat_lng);
      return {
        type: "Feature",
        geometry: { type: "Point", coordinates: [lng, lat] },
        properties: {
          name: fullNameLocation(location.name, location.foodbank_name),
          slug: location.slug,
          address: fullAddressNullable(location.address, location.postcode),
          url: `${SITE_DOMAIN}/needs/at/${location.foodbank_slug}/${location.slug}/`,
          network: location.foodbank_network,
          email: emailOrFoodbankEmail(location.email, location.foodbank_email),
          telephone: phoneOrFoodbankPhone(location.phone_number, location.foodbank_phone_number),
          foodbank: location.foodbank_name,
          // github #96.
          foodbank_full_name: foodbankFullName(location.foodbank_name),
          foodbank_slug: location.foodbank_slug,
          foodbank_url: `${SITE_DOMAIN}/needs/at/${location.foodbank_slug}/`,
          parliamentary_constituency: location.parliamentary_constituency_name,
        },
      };
    });
    responseData = { type: "FeatureCollection", features };
  }

  return apiResponse(responseData, "locations", format, SECONDS_IN_MONTH);
});

// find_locations(lat_lng, 20, False)'s two chained candidate querysets --
// open food banks tagged "organisation", open locations tagged "location".
// PLAN.md §7.5.2 proves a single global nearest() call over the combined
// array is contract-exact for every skip_first=False search (every one of
// these), so the two sources are concatenated before ranking once, not
// independently capped at 20 first.
//
// WP 2.5 perf: ranking runs against the cheap id+coordinate candidate set
// (a covering-index scan over ~3000 rows combined), not the full
// open-foodbank/open-location row sets -- full rows for only the 20
// survivors are fetched afterward, by id.
type LocationSearchCandidate = { kind: "organisation" | "location"; coord: CoordinateRow };

async function rankNearest(
  session: Session,
  lat: number,
  lng: number,
): Promise<Ranked<LocationSearchCandidate>[]> {
  const [foodbankCoords, locationCoords] = await Promise.all([
    getOpenFoodbankCoordinates(session),
    getOpenLocationCoordinates(session),
  ]);

  const candidates: LocationSearchCandidate[] = [
    ...foodbankCoords.map((coord): LocationSearchCandidate => ({ kind: "organisation", coord })),
    ...locationCoords.map((coord): LocationSearchCandidate => ({ kind: "location", coord })),
  ];

  return nearest(
    candidates,
    lat,
    lng,
    (candidate) => [candidate.coord.latitude, candidate.coord.longitude],
    20,
    R_EARTHDISTANCE,
    false,
  );
}

// --- location_search (GET /locations/search/) ------------------------------
// geocoding, matching the sibling foodbanks.ts's foodbank_search: the real
// view falls back to Google Maps Geocoding when only `?address=` is given
// -- ported via lib/geocode.ts. A failed/misconfigured geocode falls back
// to "0,0", which the isUk() check below then correctly rejects as a 400.
//
// `item` (github #81, new -- Django's gfapi2 never had it): the apps' "By
// item" search, the same query as the website's /needs/?item= tab. When it
// is given, only food banks whose CURRENT need includes that category, and
// their locations, are candidates, and anything over 20 km is dropped -- the
// selection is rankLocationsByCategory(), shared with wfbn/index.ts so the
// two can't drift. The response shape is unchanged. An absent or empty
// `item` is the original endpoint, byte for byte.
api2LocationsApp.get("/locations/search/", async (c) => {
  const format = c.req.query("format") ?? "json";
  let latLngParam = c.req.query("lat_lng");
  const addressParam = c.req.query("address");
  const itemParam = c.req.query("item") ?? "";

  if (format === "geojson") {
    return new Response("", { status: 400 });
  }
  if (!latLngParam && !addressParam) {
    return new Response("", { status: 400 });
  }
  // Unlike the website, which silently ignores an unknown category and
  // shows unfiltered results, the API refuses it: a client bug sending
  // "pasta" or a renamed category should fail loudly, not quietly show the
  // app's user food banks that don't need the item. Checked before
  // geocoding so a bad request costs no Google call. A short JSON body and
  // a CORS header (which the empty 400s above don't have), so a browser
  // client can read why.
  if (itemParam !== "" && !ITEM_CATEGORIES.includes(itemParam)) {
    return new Response(
      JSON.stringify({ error: `Unknown item "${itemParam}". See /api/2/items/ for the list.` }),
      { status: 400, headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } },
    );
  }
  if (addressParam && !latLngParam) {
    latLngParam = await geocode(c, addressParam);
  }

  // latLngParam is guaranteed defined here: the only ways to reach this
  // point without it are covered by the two early returns above (or it was
  // just set by geocode()).
  // B5: no digit-format pre-validation and no try/catch here -- see
  // parseQueryLatLng's own comment.
  const [lat, lng] = parseQueryLatLng(latLngParam as string);
  if (!isUk(lat, lng)) {
    return new Response("", { status: 400 });
  }

  const session = dbSession(c);
  const ranked: Ranked<LocationSearchCandidate>[] =
    itemParam !== "" ? await rankLocationsByCategory(session, lat, lng, itemParam, 20) : await rankNearest(session, lat, lng);

  // Full rows for only the 20 survivors -- organisation ids fetch their
  // own food bank row (with latest_need attached); location ids fetch
  // their own location row, plus their PARENT food bank's row (for
  // facebook_page/url/latest_need) in the same batched call.
  const organisationIds = ranked.filter((r) => r.item.kind === "organisation").map((r) => r.item.coord.id);
  const locationIds = ranked.filter((r) => r.item.kind === "location").map((r) => r.item.coord.id);
  const [organisationFoodbanks, winningLocations] = await Promise.all([
    getFoodbanksByIds(session, organisationIds),
    getLocationsByIds(session, locationIds),
  ]);
  const locationById = new Map(winningLocations.map((loc) => [loc.id, loc]));
  const parentFoodbankIds = Array.from(new Set(winningLocations.map((loc) => loc.foodbank_id)));
  const parentFoodbanks =
    parentFoodbankIds.length === 0 ? [] : await getFoodbanksByIds(session, parentFoodbankIds);
  const foodbankById = new Map([...organisationFoodbanks, ...parentFoodbanks].map((fb) => [fb.id, fb]));

  // flatMap and explicit misses, not `!` -- github #48; lib/findLocations.ts
  // carries the full reasoning. Ranking and hydration are separate D1 reads,
  // a row deleted between them is ranked and then not found, and `!` made
  // that a TypeError rather than a shorter list. A food bank with no
  // published need is not a miss: it gets the "Unknown" need (github #103).
  const responseList = ranked.flatMap(({ item, distanceM }) => {
    let address: string;
    let phone: string | null;
    let email: string;
    let foodbankName: string;
    let foodbankSlug: string;
    let foodbankNetwork: string | null;
    let facebookPage: string | null;
    let htmlUrl: string;
    let homepage: string;
    let latestNeed: FoodbankChangeRow | null;
    let commonUuid: string;
    let commonSlug: string;
    let commonName: string;
    let commonLatLng: string;
    let commonPostcode: string | null;
    let commonParlConName: string | null;
    let commonMp: string | null;
    let commonMpParty: string | null;
    let commonMpParlId: number | null;
    let commonWard: string | null;
    let commonDistrict: string | null;
    let commonParlConSlug: string | null;

    if (item.kind === "organisation") {
      const row = foodbankById.get(item.coord.id);
      if (row === undefined) return [];
      address = fullAddressUnconditional(row.address, row.postcode);
      phone = row.phone_number;
      email = row.contact_email;
      // Self-referential, matching Django's odd copy-onto-self for
      // template uniformity: an organisation entry's "foodbank" is
      // itself.
      foodbankName = row.name;
      foodbankSlug = row.slug;
      foodbankNetwork = row.network;
      facebookPage = row.facebook_page;
      htmlUrl = `${SITE_DOMAIN}/needs/at/${row.slug}/`;
      homepage = urlWithRefFoodbank(row.url);
      // Formerly frozen bug B12 -- see the needs block below (github #103).
      latestNeed = row.latestNeed;
      commonUuid = row.uuid;
      commonSlug = row.slug;
      commonName = row.name;
      commonLatLng = row.lat_lng;
      commonPostcode = row.postcode;
      commonParlConName = row.parliamentary_constituency_name;
      commonMp = row.mp;
      commonMpParty = row.mp_party;
      commonMpParlId = row.mp_parl_id;
      commonWard = row.ward;
      commonDistrict = row.district;
      commonParlConSlug = row.parliamentary_constituency_slug;
    } else {
      const row = locationById.get(item.coord.id);
      if (row === undefined) return [];
      const parentFoodbank = foodbankById.get(row.foodbank_id);
      if (parentFoodbank === undefined) return [];
      address = fullAddressNullable(row.address, row.postcode);
      phone = phoneOrFoodbankPhone(row.phone_number, row.foodbank_phone_number);
      email = emailOrFoodbankEmail(row.email, row.foodbank_email);
      foodbankName = row.foodbank_name;
      foodbankSlug = row.foodbank_slug;
      foodbankNetwork = row.foodbank_network;
      facebookPage = parentFoodbank.facebook_page;
      // Approximated: the real URL is Django's `wfbn:foodbank_location`
      // route, which this Worker hasn't built yet (Phase 3). This is the
      // same shape every other location URL in this file uses and is
      // expected to be exactly right, but flagged here since it's the one
      // URL in this response not built from a route already verified
      // elsewhere in this pass -- see final report.
      htmlUrl = `${SITE_DOMAIN}/needs/at/${row.foodbank_slug}/${row.slug}/`;
      homepage = urlWithRefFoodbank(parentFoodbank.url);
      latestNeed = parentFoodbank.latestNeed;
      commonUuid = row.uuid;
      commonSlug = row.slug;
      commonName = row.name;
      commonLatLng = row.lat_lng;
      commonPostcode = row.postcode;
      commonParlConName = row.parliamentary_constituency_name;
      commonMp = row.mp;
      commonMpParty = row.mp_party;
      commonMpParlId = row.mp_parl_id;
      commonWard = row.ward;
      commonDistrict = row.district;
      commonParlConSlug = row.parliamentary_constituency_slug;
    }

    return {
      id: toDashedUuid(commonUuid),
      type: item.kind,
      slug: commonSlug,
      name: commonName,
      lat_lng: commonLatLng,
      distance_m: Math.trunc(distanceM),
      distance_mi: round2(miles(distanceM)),
      address,
      postcode: commonPostcode,
      politics: {
        parliamentary_constituency: commonParlConName,
        mp: commonMp,
        mp_party: commonMpParty,
        mp_parl_id: commonMpParlId,
        ward: commonWard,
        district: commonDistrict,
        urls: {
          self: `${SITE_DOMAIN}/api/2/constituency/${commonParlConSlug}/`,
          html: `${SITE_DOMAIN}/needs/in/constituency/${commonParlConSlug}/`,
        },
      },
      phone,
      email,
      // Formerly frozen bug B12: Django 500s the whole search when one food
      // bank in it has no published need. github #103 gives that entry the
      // "Unknown" need instead, with the same keys, as the detail endpoint
      // does.
      needs: {
        id: latestNeed ? toDashedUuid(latestNeed.need_id) : null,
        needs: latestNeed ? latestNeed.change_text : "Unknown",
        excess: latestNeed ? latestNeed.excess_change_text : null,
        number: latestNeed ? noItems(latestNeed.change_text) : 0,
        found: latestNeed ? { __datetime: latestNeed.created } : null,
      },
      foodbank: {
        name: foodbankName,
        // github #96. For an organisation entry this is the entry's own full
        // name too, since its "foodbank" is itself.
        full_name: foodbankFullName(foodbankName),
        slug: foodbankSlug,
        network: foodbankNetwork,
        facebook_page: facebookPage,
        urls: {
          self: `${SITE_DOMAIN}/api/2/foodbank/${foodbankSlug}/`,
          html: `${SITE_DOMAIN}/needs/at/${foodbankSlug}/`,
        },
      },
      urls: { html: htmlUrl, homepage },
    };
  });

  return apiResponse(responseList, "locations", format, SECONDS_IN_DAY);
});
