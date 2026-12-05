import { Hono } from "hono";
import { getCharityYearsByFoodbankSlug, getFoodbankBySlug } from "@givefood/db";
import { djangoTitle } from "@givefood/templates/src/filters";
import type { AppEnv } from "../../types";
import { dbSession } from "../../lib/session";
import { apiResponse, SECONDS_IN_DAY } from "../../lib/apiResponse";
import { CHARITY_DETAIL_COUNTRIES, charityRegisterUrl, fullNameFoodbank } from "@givefood/models";
import { openCharitiesUrl, pythonSplitlines } from "../wfbn/md/newsCharity";

// GET /api/2/foodbank/<slug>/charity/ -- the website's charity page
// (/needs/at/<slug>/charity/, wfbn/newsCharity.ts) as data, for the apps'
// own charity screen (givefood/apps CHARITY-1). Until this the apps opened
// that page in an in-app browser.
//
// SAME 404 AS THE PAGE, ON PURPOSE: a food bank with no charity name, or in
// a country Give Food holds no charity details for, has no page, and the
// detail endpoint's `charity.details_url` is null for exactly those (see
// charityDetailsUrl in foodbanks.ts), so the apps never ask for one that 404s.
//
// The values are tidied for reading, where the page shows them as stored:
// the name goes through the page's own `|django_title`, the purposes are in
// sentence case, the type is in plain words, and dates lose any time part.
export const api2CharityApp = new Hono<AppEnv>();

const SITE_DOMAIN = "https://www.givefood.org.uk";

// The page's Regulator line, by country. Official names, with "and" for the
// page's "&".
const REGULATORS: Record<string, string> = {
  England: "Charity Commission for England and Wales",
  Wales: "Charity Commission for England and Wales",
  Scotland: "Office of the Scottish Charity Regulator",
  "Northern Ireland": "Charity Commission for Northern Ireland",
};

// The registers' legal forms (OpenCharities' `legal_form`, which the charity
// crawl stores as `charity_type`) in plain words. "Other" and "Previously
// excepted" say nothing to a reader, so they're null, as an unknown one is.
const CHARITY_TYPES: Record<string, string> = {
  cio: "Charitable incorporated organisation",
  "cio (charitable incorporated organisation, e&w)": "Charitable incorporated organisation",
  "charitable incorporated organisation": "Charitable incorporated organisation",
  "scio (scottish charitable incorporated organisation)": "Scottish charitable incorporated organisation",
  "charitable company": "Charitable company",
  "company (the charity is registered with companies house)": "Charitable company",
  trust: "Trust",
  "trust (founding document is a deed of trust) (other than educational endowment)": "Trust",
  "unincorporated association": "Unincorporated association",
  "registered society": "Registered society",
  "community benefit society": "Community benefit society",
  "educational endowment": "Educational endowment",
};

export function charityTypeLabel(raw: string | null): string | null {
  if (!raw) return null;
  return CHARITY_TYPES[raw.trim().toLowerCase()] ?? null;
}

// "The Prevention Or Relief Of Poverty" (England and Wales' classifications
// are stored in title case) -> "The prevention or relief of poverty".
// Scotland's are already lower case, and get their capital.
export function sentenceCase(text: string): string {
  const lower = text.trim().toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

// "2025-03-31" or "2025-03-31 00:00:00.000000" (both shapes are stored, see
// getCharityYearsByFoodbankSlug) -> "2025-03-31".
function datePart(value: string): string {
  return value.slice(0, 10);
}

api2CharityApp.get("/foodbank/:slug/charity/", async (c) => {
  const format = c.req.query("format") ?? "json";
  const slug = c.req.param("slug");
  const session = dbSession(c);
  const [foodbank, years] = await Promise.all([getFoodbankBySlug(session, slug), getCharityYearsByFoodbankSlug(session, slug)]);
  if (!foodbank) return c.notFound();
  if (!foodbank.charity_name || !CHARITY_DETAIL_COUNTRIES.has(foodbank.country)) return c.notFound();

  const purposes = foodbank.charity_purpose
    ? pythonSplitlines(foodbank.charity_purpose)
        .map((p) => p.trim())
        .filter((p) => p !== "")
        .map(sentenceCase)
    : [];

  const responseData = {
    name: djangoTitle(foodbank.charity_name),
    registration_id: foodbank.charity_number,
    // The page's first line: true is "{food bank} is a registered charity",
    // false "{food bank} operates under a registered charity".
    just_foodbank: foodbank.charity_just_foodbank,
    regulator: REGULATORS[foodbank.country] ?? null,
    type: charityTypeLabel(foodbank.charity_type),
    registered: foodbank.charity_reg_date ? datePart(foodbank.charity_reg_date) : null,
    objectives: foodbank.charity_objectives?.trim() ? foodbank.charity_objectives.trim() : null,
    purposes,
    // Newest first, as the page's table.
    years: years.map((y) => ({ date: datePart(y.date), income: y.income, expenditure: y.expenditure })),
    foodbank: {
      name: foodbank.name,
      full_name: fullNameFoodbank(foodbank.name),
      slug: foodbank.slug,
    },
    urls: {
      self: `${SITE_DOMAIN}/api/2/foodbank/${foodbank.slug}/charity/`,
      html: `${SITE_DOMAIN}/needs/at/${foodbank.slug}/charity/`,
      foodbank: `${SITE_DOMAIN}/api/2/foodbank/${foodbank.slug}/`,
      register: charityRegisterUrl(foodbank.charity_number, foodbank.country),
      open_charities: openCharitiesUrl(foodbank.charity_number, foodbank.country),
    },
  };

  return apiResponse(responseData, "charity", format, SECONDS_IN_DAY);
});
