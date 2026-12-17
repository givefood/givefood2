import type { Context } from "hono";
// Both PAGE handlers below want has_service_area and so take the variant that
// batches its count; the openinghours FRAGMENT renders no map and no
// disclaimer, so it keeps the plain two-statement lookup rather than paying a
// third statement to compute a flag its template never reads.
import {
  getDonationPointBySlugs,
  getFoodbankBySlugWithServiceArea,
  getFoodbankLocationBySlugs,
} from "@givefood/db";
import { buildPageContext, render } from "@givefood/templates";
import { urlForLocale } from "@givefood/urls";
import type { AppEnv } from "../../types";
import { dbSession } from "../../lib/session";
import { elapsedMs } from "../../middleware/serverTiming";
import { bankuetUrl, CHARITY_DETAIL_COUNTRIES, emailOrFoodbankEmail, fullNameLocaleAware, networkUrl, phoneOrFoodbankPhone, urlWithRefDonationPoint, urlWithRefFoodbank } from "@givefood/models";
import { resolveNeedDisplay } from "../../lib/needDisplay";
import { donationPointSchemaOrgStr, locationSchemaOrgStr } from "../../lib/schemaOrg";
import { isOpen, openingHoursDays } from "../../lib/openingHours";

// FB SDK locale codes -- same map as ../foodbank.ts's own (not exported
// from there, and that file is out of this task's scope to touch).
const FACEBOOK_LOCALES: Record<string, string> = { en: "en_GB", cy: "cy_GB", ga: "en_GB", gd: "en_GB" };

// A location or donation point that no longer exists, under a food bank that
// still does: send the visitor to the food bank's list of them (or to the
// food bank's own page, when it has none left, since that list 404s) rather
// than to a 404. Deleted donation points and locations were the biggest
// group of 404s with a working parent in fivebar's Errors page (Dec 2026),
// from old links, bookmarks and search results.
//
// 302, not 301: a slug can come back (an admin check re-adds a donation
// point under the same name), and a browser remembers a 301. Only 200s are
// cached (pageCacheControl.ts), so nothing here is stored either way.
//
// The location route is also /needs/at/<slug>/<anything>/, so a retired food
// bank subpage that has no route of its own lands here too.
function goneChildRedirect(
  c: Context<AppEnv>,
  foodbank: { slug: string },
  listRoute: "wfbn:foodbank_locations" | "wfbn:foodbank_donationpoints",
  listCount: number | null,
): Response {
  const locale = c.get("lang") as "en" | "cy" | "ga" | "gd";
  const target = listCount
    ? urlForLocale(locale, listRoute, foodbank.slug)
    : urlForLocale(locale, "wfbn:foodbank", foodbank.slug);
  return c.redirect(target, 302);
}

// gfwfbn `foodbank_location` (GET /needs/at/<slug>/<locslug>/,
// i18n-patterned). Ported from gfwfbn/views.py:837-863 -- the real source
// has @cache_page stacked twice there, a known pre-existing Django bug
// (PLAN.md); no cache layer here to replicate it in. Same
// getFoodbankLocationBySlugs()/nonEmptyLines()-stripping/"" null-need
// fallback as ./md/locations.ts's mdFoodbankLocation.
export async function wfbnFoodbankLocation(c: Context<AppEnv>): Promise<Response> {
  const slug = c.req.param("slug")!;
  const locslug = c.req.param("locslug")!;
  const session = dbSession(c);
  // Three statements, one round trip -- see ../foodbank.ts's twin of this line
  // for why the count is keyed on the slug. The guard is inside the db
  // function; this page no longer diverges from the sibling below by omitting
  // it (github #52, and see the D1-traffic tests).
  const { foodbank, hasServiceArea: hasServiceAreaValue } = await getFoodbankBySlugWithServiceArea(session, slug);
  if (!foodbank) return c.notFound();
  // The count above is SPECULATIVE with respect to this 404: an unknown
  // locslug has already paid for it. One extra rows_read plus this food bank's
  // own location rows, against a round trip saved on every real page view.
  const location = await getFoodbankLocationBySlugs(session, foodbank.slug, locslug);
  if (!location) {
    // A dotted or odd segment (favicon.ico, a mistyped favicon.PNG) is a
    // file that isn't there, not a location that went away.
    if (!/^[-\w]+$/.test(locslug)) return c.notFound();
    return goneChildRedirect(c, foodbank, "wfbn:foodbank_locations", foodbank.no_locations);
  }

  const locale = c.get("lang") as "en" | "cy" | "ga" | "gd";
  const fullName = fullNameLocaleAware(foodbank.name, foodbank.alt_name, locale);
  const locationFullName = `${location.name}, ${fullName}`;

  // "" (not "Nothing") null-latestNeed fallback -- see mdFoodbankLocation's
  // own comment for why. No Promise.all left to run this inside: its former
  // partner, the service-area count, is in the batch at the top of the handler.
  const { changeText, excessChangeText, getChangeText, excessTextList } = await resolveNeedDisplay(session, foodbank, locale);

  // location.latitude/.longitude are nullable in production (unlike
  // lat_lng, NOT NULL) -- Django's own latt()/long() always derive from
  // lat_lng, never the raw columns, same as every other handler in this
  // codebase (foodbank.ts, locations.ts, nearby.ts, md/foodbank.ts).
  const [locationLatStr, locationLngStr] = location.lat_lng.split(",");
  const mapConfig = {
    geojson: urlForLocale(locale, "wfbn:foodbank_geojson", foodbank.slug),
    lat: Number(locationLatStr),
    lng: Number(locationLngStr),
    zoom: location.boundary_geojson ? 12 : 15,
    location_marker: false,
  };
  const locationMapUrl = urlForLocale(locale, "wfbn:foodbank_location_map", foodbank.slug, location.slug);

  const context = buildPageContext({
    path: c.req.path,
    pageTranslatable: true,
    locale,
    unprefixedPath: c.get("pathAfterPrefix"),
  });

  const html = await render(
    "wfbn/foodbank/location.njk",
    {
      ...context,
      render_time_ms: elapsedMs(c),
      section: "locations",
      // has_service_area nested here too (see ../locations.ts's identical
      // comment) -- includes/maplegend.njk and serviceareadisclaimer.njk
      // read it from different scopes (nested vs bare), see WIRING report.
      foodbank: {
        ...foodbank,
        latest_need_change_text: changeText,
        latest_need_get_change_text: getChangeText,
        latest_need_excess_text: excessChangeText,
        has_service_area: hasServiceAreaValue,
      },
      location: {
        ...location,
        phone_or_foodbank_phone: phoneOrFoodbankPhone(location.phone_number, location.foodbank_phone_number),
        email_or_foodbank_email: emailOrFoodbankEmail(location.email, location.foodbank_email),
        schema_org_str: locationSchemaOrgStr(location, foodbank, fullName, locationFullName),
      },
      full_name: fullName,
      excess_text_list: excessTextList,
      has_charity_details: CHARITY_DETAIL_COUNTRIES.has(foodbank.country),
      has_service_area: hasServiceAreaValue,
      network_url: networkUrl(foodbank.network),
      // The website link shows the location's own page when it has one
      // (migration 0032), else the food bank's, as phone and email already
      // fall back above. The Donate button (includes/ctas.njk, url_with_ref)
      // stays on the food bank's site: donations go to the charity.
      website_url: location.url || foodbank.url,
      website_url_with_ref: urlWithRefFoodbank(location.url || foodbank.url),
      url_with_ref: urlWithRefFoodbank(foodbank.url),
      bankuet_url: bankuetUrl(foodbank.bankuet_slug),
      facebook_locale: FACEBOOK_LOCALES[locale],
      map_config: JSON.stringify(mapConfig),
      location_map_url: locationMapUrl,
    },
    locale,
  );
  return c.html(html);
}

// gfwfbn `foodbank_donationpoint` (GET
// /needs/at/<slug>/donationpoint/<dpslug>/, i18n-patterned). Ported from
// gfwfbn/views.py:949-987. Same getDonationPointBySlugs()/has_need/
// need-text stripping as ./md/donationpoints.ts's mdFoodbankDonationpoint.
export async function wfbnFoodbankDonationpoint(c: Context<AppEnv>): Promise<Response> {
  const slug = c.req.param("slug")!;
  const dpslug = c.req.param("dpslug")!;
  const session = dbSession(c);
  // Three statements, one round trip -- see wfbnFoodbankLocation above.
  const { foodbank, hasServiceArea: hasServiceAreaValue } = await getFoodbankBySlugWithServiceArea(session, slug);
  if (!foodbank) return c.notFound();
  const donationpoint = await getDonationPointBySlugs(session, slug, dpslug);
  if (!donationpoint) {
    if (!/^[-\w]+$/.test(dpslug)) return c.notFound();
    return goneChildRedirect(c, foodbank, "wfbn:foodbank_donationpoints", foodbank.no_donation_points);
  }

  const locale = c.get("lang") as "en" | "cy" | "ga" | "gd";
  const fullName = fullNameLocaleAware(foodbank.name, foodbank.alt_name, locale);

  // The `no_locations === 0` short circuit this handler used to spell out
  // inline still applies -- it is inside getFoodbankBySlugWithServiceArea now,
  // shared with the two sibling pages instead of copied into each. This page is
  // reachable for a food bank with no open locations (it is addressed by a
  // donation point), so the guard is live here, not theoretical.
  const { changeText, excessChangeText, getChangeText, excessTextList } = await resolveNeedDisplay(session, foodbank, locale);
  const hasNeed = changeText !== "Unknown" && changeText !== "Nothing" && changeText !== "Facebook";

  // donationpoint.latitude/.longitude are nullable in production (unlike
  // lat_lng, NOT NULL) -- same reasoning as wfbnFoodbankLocation above.
  const [dpLatStr, dpLngStr] = donationpoint.lat_lng.split(",");
  const mapConfig = {
    geojson: urlForLocale(locale, "wfbn:foodbank_geojson", foodbank.slug),
    lat: Number(dpLatStr),
    lng: Number(dpLngStr),
    zoom: 15,
    location_marker: false,
  };

  // Reused for both the Link preload header and the page's own
  // data-include src.
  //
  // crossorigin=anonymous IS LOAD-BEARING, and its absence made this header
  // inert from the day it was written (ticket #11). The preload has to be
  // issued in the same mode as the real request or the browser cannot reuse
  // it: static/js/csi.js fetches the fragment with
  // `fetch(url, {credentials: 'same-origin'})`, i.e. CORS mode with
  // credentials mode "same-origin". A preload with no `crossorigin` is made
  // in NO-CORS mode, which matches nothing here -- so the browser threw the
  // preload away, fetched the fragment a second time, and logged "was
  // preloaded using link preload but not used within a few seconds".
  // `crossorigin=anonymous` maps to exactly CORS + "same-origin"
  // credentials, which is why middleware/geoJsonPreload.ts has carried it
  // since it was ported.
  //
  // Only sent when the fragment will actually be requested: donationpoint.
  // njk renders the data-include under `{% if donationpoint.opening_hours %}`,
  // so hinting unconditionally would preload a request the page never makes.
  const openingHoursUrl = urlForLocale(locale, "wfbn:foodbank_donationpoint_openinghours", slug, dpslug);
  if (donationpoint.opening_hours && donationpoint.opening_hours.trim()) {
    c.header("Link", `<${openingHoursUrl}>; rel=preload; as=fetch; crossorigin=anonymous`);
  }

  const context = buildPageContext({
    path: c.req.path,
    pageTranslatable: true,
    locale,
    unprefixedPath: c.get("pathAfterPrefix"),
  });

  const html = await render(
    "wfbn/foodbank/donationpoint.njk",
    {
      ...context,
      render_time_ms: elapsedMs(c),
      section: "donationpoints",
      foodbank: {
        ...foodbank,
        latest_need_change_text: changeText,
        latest_need_get_change_text: getChangeText,
        latest_need_excess_text: excessChangeText,
        has_service_area: hasServiceAreaValue,
      },
      donationpoint: {
        ...donationpoint,
        url_with_ref: urlWithRefDonationPoint(donationpoint.url),
        schema_org_str: donationPointSchemaOrgStr(donationpoint, foodbank, fullName),
      },
      full_name: fullName,
      has_need: hasNeed,
      excess_text_list: excessTextList,
      has_charity_details: CHARITY_DETAIL_COUNTRIES.has(foodbank.country),
      has_service_area: hasServiceAreaValue,
      // includes/ctas.njk reads both as bare variables, as on the food bank
      // and location pages.
      url_with_ref: urlWithRefFoodbank(foodbank.url),
      bankuet_url: bankuetUrl(foodbank.bankuet_slug),
      openinghours_url: openingHoursUrl,
      map_config: JSON.stringify(mapConfig),
    },
    locale,
  );
  return c.html(html);
}

// gfwfbn `foodbank_donationpoint_openinghours` (GET
// /needs/at/<slug>/donationpoint/<dpslug>/openinghours/, i18n-patterned).
// Ported from gfwfbn/views.py:990-1006 -- a tiny standalone fragment, not
// extending page.njk (matches donationpoint_openinghours.html having no
// {% extends %}). No /md/ twin exists for this route; opening_hours_days()/
// is_open are ported fresh in ../../lib/openingHours.ts.
export async function wfbnFoodbankDonationpointOpeninghours(c: Context<AppEnv>): Promise<Response> {
  const slug = c.req.param("slug")!;
  const dpslug = c.req.param("dpslug")!;
  const session = dbSession(c);
  // ONE ROUND TRIP, NOT THREE (github #46). This used to call
  // getFoodbankBySlug first and then never look at the result: `foodbank`
  // was bound, null-checked, and never read again. That call is two
  // sequential trips of its own -- the row, then attachLatestNeed's need
  // read -- so a fragment that needs one query was doing three, and the
  // needcheck-sized need row was fetched and thrown away every time.
  //
  // THE 404 IS UNCHANGED, AND STRUCTURALLY SO, which is why the guard could
  // go rather than being replaced with something cheaper.
  // `foodbankdonationpoint_full` derives foodbank_slug by LEFT JOIN
  // (`f.slug AS foodbank_slug`, 0019_drop_foodbank_cache.sql:78) rather than
  // storing it, so `WHERE slug = ? AND foodbank_slug = ?` IS the pairing
  // check: an unknown food bank matches no row, and a donation point whose
  // parent is missing gets NULL from the LEFT JOIN, which never equals a
  // non-null bind. Both 404 exactly as before, and the plan is all index
  // lookups -- SEARCH f USING INDEX foodbank_slug_uniq, then SEARCH d USING
  // INDEX dp_foodbank_slug_idx.
  const donationpoint = await getDonationPointBySlugs(session, slug, dpslug);
  if (!donationpoint) return c.notFound();
  if (!donationpoint.opening_hours) return c.notFound();

  const locale = c.get("lang") as "en" | "cy" | "ga" | "gd";
  const html = await render(
    "wfbn/foodbank/donationpoint_openinghours.njk",
    {
      donationpoint: {
        ...donationpoint,
        is_open: isOpen(donationpoint.opening_hours),
        opening_hours_days: openingHoursDays(donationpoint.opening_hours, donationpoint.country),
      },
    },
    locale,
  );
  c.header("X-Robots-Tag", "noindex");
  // A SHORT TTL OF ITS OWN, because this body depends on the clock. The
  // Open/Closed tag flips at the store's opening and closing times and the
  // seven rows start at today, so this is the one response under
  // /needs/at/<slug>/ that goes stale without anyone editing anything.
  // Without these headers pageCacheControl gave it the food bank pages' edge
  // week plus a week of stale-while-revalidate, which a fb-<slug> purge
  // cannot help with because nothing about the food bank changed. In a
  // colo where the fragment is requested rarely, the next visitor got
  // whatever was rendered last time, up to a fortnight old: Tesco Caterham
  // showed "Closed" with Thursday at the top on a Wednesday at 11:36
  // (2 Dec 2026), a copy rendered between midnight and 6 AM on a Thursday.
  // No stale-while-revalidate either, since a stale copy is the bug. A
  // minute keeps the tag close to the real clock; the fragment is one
  // indexed query, so the extra renders cost little.
  c.header("Cache-Control", "public, max-age=60");
  c.header("CDN-Cache-Control", "public, max-age=60");
  return c.html(html);
}
