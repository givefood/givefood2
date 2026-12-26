import { Hono } from "hono";
import { getNeedByUuid, getPublishedNeeds, toDashedUuid, type NeedWithFoodbankSlugRow } from "@givefood/db";
import type { SerialisableValue } from "@givefood/serialise";
import type { AppEnv } from "../../types";
import { dbSession } from "../../lib/session";
import { apiCsvResponse, type CsvColumns } from "../../lib/apiCsv";
import { apiResponse, SECONDS_IN_DAY, SECONDS_IN_HOUR } from "../../lib/apiResponse";
import { foodbankFullName } from "../../lib/foodbankFullName";

// gfapi2 `needs` / `need` -- givefood/urls.py: /needs/, /need/<uuid:id>/.
// Ported straight from gfapi2/views.py, verbatim.
export const api2NeedsApp = new Hono<AppEnv>();

// Every "self"/"html" URL in gfapi2/views.py is a literal
// "https://www.givefood.org.uk" prefix, not derived from the request (see
// task point 12) -- reproduced as a hardcoded string here.
const SITE_DOMAIN = "https://www.givefood.org.uk";

// THE FOOD BANK'S REAL SLUG, NOT ONE GUESSED FROM ITS NAME -- a deliberate
// divergence from Django, maintainer decision 2026-11-28. Django published
// FoodbankChange.foodbank_name_slug(), `slugify(self.foodbank_name)`, which
// is not the food bank's slug for any food bank renamed since its slug was
// set or whose name has a comma in it ("Trussell Trust, Salisbury" ->
// "trussell-trust-salisbury", slug "salisbury"). This port's own reduced
// slugify was worse again: it hyphenated apostrophes where Django deletes
// them, so every need from Bishop's Stortford linked to a 404. The view
// already carries the real slug, so the guess is gone rather than improved
// -- the same upgrade the RSS feed, the articles dashboard and the beauty
// banks dashboard already made.
//
// A need whose food bank row is gone has a NULL slug (and a NULL name) from
// the view's LEFT JOIN, published as "" exactly as before, so its two URLs
// below are still dead ends -- there is no food bank to point at.
function needToResponseDict(need: NeedWithFoodbankSlugRow): SerialisableValue {
  const needIdStr = toDashedUuid(need.need_id);
  const foodbankSlug = need.foodbank_slug ?? "";
  return {
    id: needIdStr,
    found: { __datetime: need.created },
    foodbank: {
      name: need.foodbank_name,
      // github #96: the display name ("Camden Foodbank"). null, like `name`,
      // when the food bank row is gone (the view's LEFT JOIN, see above).
      full_name: foodbankFullName(need.foodbank_name),
      slug: foodbankSlug,
      urls: {
        self: `${SITE_DOMAIN}/api/2/foodbank/${foodbankSlug}/`,
        html: `${SITE_DOMAIN}/needs/at/${foodbankSlug}/`,
      },
    },
    needs: need.change_text,
    excess: need.excess_change_text,
    self: `${SITE_DOMAIN}/api/2/need/${needIdStr}/`,
  };
}

// /needs/?format=csv. `needs` and `excess` stay one cell each, with a line
// break between items. New columns go at the end, see lib/apiCsv.ts.
export const NEEDS_CSV_COLUMNS: CsvColumns = [
  "id",
  "found",
  "foodbank.name",
  "foodbank.full_name",
  "foodbank.slug",
  "foodbank.urls.self",
  "foodbank.urls.html",
  "needs",
  "excess",
  "self",
];

// --- needs (GET /needs/) -------------------------------------------------
// Hardcoded limit=100, no querystring override (unlike gfapi1's api_needs).
api2NeedsApp.get("/needs/", async (c) => {
  const format = c.req.query("format") ?? "json";
  const session = dbSession(c);

  const needs = await getPublishedNeeds(session, 100);
  const responseList = needs.map(needToResponseDict);
  if (format === "csv") return apiCsvResponse(responseList, NEEDS_CSV_COLUMNS, "needs", SECONDS_IN_HOUR);

  return apiResponse(responseList, "needs", format, SECONDS_IN_HOUR);
});

// --- need (GET /need/<uuid:id>/) -----------------------------------------
api2NeedsApp.get("/need/:id/", async (c) => {
  const format = c.req.query("format") ?? "json";
  const idParam = c.req.param("id");
  const session = dbSession(c);

  const need = await getNeedByUuid(session, idParam);
  if (!need) return c.notFound();

  return apiResponse(needToResponseDict(need), "need", format, SECONDS_IN_DAY);
});
