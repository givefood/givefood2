import { djangoDate, slugify as djangoSlugify } from "@givefood/templates";
import {
  getArticlesForNeedEmail,
  getFoodbankForNeedEmail,
  getPreviousPublishedNeed,
  getTopDonationPointCompanies,
  type NeedEmailFoodbankRow,
  type PreviousNeedRow,
} from "./needAdminExtras";
import type { FoodbankChangeRow } from "./needs";
import type { Session } from "./types";
import { fullNameLocaleAware, newItems, nonEmptyLines, slugify, titleCapitalised, urlWithRefFoodbank } from "@givefood/models";

// The precomputed context behind the need notification email:
// packages/templates/templates/emails/need_notification.njk (HTML) and
// need_notification_txt.njk (plain text).
//
// ONE shared builder with two callers: the admin preview (workers/site) and
// the actual send (workers/jobs). That is why it lives in packages/db rather
// than in either Worker -- the send MUST render the same body the preview
// shows, and two independently-assembled contexts would drift.
//
// Everything a reader sees is decided here, so the HTML and plain text
// halves cannot disagree about it and the templates hold only layout.

export interface NeedEmailArticleContext {
  /** FoodbankArticle.title_captialised() -- articles.py:35-49. */
  title_captialised: string;
  /** FoodbankArticle.url_with_ref() -- articles.py:29-33. */
  url_with_ref: string;
  /** "22 December", ready to print. */
  published_date: string;
}

export interface NeedEmailCompanyContext {
  name: string;
  /** Names the icon, static/img/co/256/<slug>.png. Null for a company with no icon. */
  icon_slug: string | null;
  /** "9 shops", or the street when there is only one. */
  where: string;
}

export interface NeedEmailContactContext {
  /** Empty when the only address we hold is an office, which takes no food. */
  address_lines: string[];
  phone: string | null;
  email: string;
}

export interface NeedEmailContext {
  full_name: string;
  foodbank_slug: string;
  /** "Salisbury Foodbank needs 12 items". */
  headline: string;
  /** Items to tag as new. Only filled when some of the list is new and some is not. */
  new_items: string[];
  /** Every other item, in the food bank's own order. */
  other_items: string[];
  /** The line inboxes show after the subject. */
  preheader: string;
  /** "Baked Beans, Pasta and 3 more", or empty. */
  excess_text: string;
  /** The utm params every givefood.org.uk link in the HTML carries. */
  utm: string;
  articles: NeedEmailArticleContext[];
  donation_points: number;
  companies: NeedEmailCompanyContext[];
  contact: NeedEmailContactContext;
  /** Empty in the preview, see buildNeedEmailContext. */
  subscriber_created_date: string;
  unsub_key: string;
}

/** The subscriber half of the email context -- null in the preview, see buildNeedEmailContext. */
export interface NeedEmailSubscriber {
  created: string;
  unsub_key: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const ARTICLES_MONTH_DAYS = 28; // Foodbank.articles_month() -- foodbank.py:573-575
const MAX_ARTICLES = 3;
const MAX_COMPANIES = 4;
const MAX_EXCESS = 8;
const MAX_PREHEADER_ITEMS = 6;
// Past this the previous list is too old for "new" to mean much.
const MAX_COMPARISON_DAYS = 183;
// Above this share of new items, tagging each one marks nearly the whole list.
const MOSTLY_NEW = 2 / 3;

// change_text values that stand for "no list" rather than naming an item.
const SENTINEL_HEADLINES: Record<string, (fullName: string) => string> = {
  Nothing: (fullName) => `${fullName} doesn't need anything right now`,
  Unknown: (fullName) => `We don't know what ${fullName} needs right now`,
  Facebook: (fullName) => `${fullName} posts what it needs on Facebook`,
};

// Companies offered in the admin that static/img/co/256 has no icon for. An
// email client shows a broken image where a web page would show nothing.
const COMPANIES_WITHOUT_ICON = new Set(["farmfoods", "mccolls"]);

// The first line of a shop's address that helps someone find it. A few start
// with the company again ("Tesco Stores Ltd") or a bare "Unit 3 & 4".
function shopStreet(company: string, address: string): string {
  const lines = listItems(address);
  const bareNumber = /^(\d+[a-z]?|units? [a-z0-9]{1,3}( ?[&-] ?[a-z0-9]{1,3})?)$/i;
  const useful = lines.find((line) => !line.toLowerCase().startsWith(company.toLowerCase()) && !bareNumber.test(line));
  return useful ?? lines[0] ?? "1 shop";
}

export function companyIconSlug(company: string): string | null {
  const slug = djangoSlugify(company);
  return COMPANIES_WITHOUT_ICON.has(slug) ? null : slug;
}

function listItems(text: string | null): string[] {
  return nonEmptyLines(text ?? "").map((line) => line.trim());
}

function capped(items: string[], max: number): string {
  const shown = items.slice(0, max).join(", ");
  return items.length > max ? `${shown} and ${items.length - max} more` : shown;
}

interface ListChange {
  new_items: string[];
  other_items: string[];
  preheader: string;
}

function describeChange(items: string[], need: FoodbankChangeRow, previous: PreviousNeedRow | null): ListChange {
  const plain: ListChange = {
    new_items: [],
    other_items: items,
    preheader: capped(items, MAX_PREHEADER_ITEMS),
  };
  if (!previous || previous.change_text.trim() in SENTINEL_HEADLINES) return plain;
  const age = parseStoredUtc(need.created).getTime() - parseStoredUtc(previous.created).getTime();
  if (age > MAX_COMPARISON_DAYS * DAY_MS) return plain;

  const fresh = newItems(items, listItems(previous.change_text));
  if (fresh.length === 0) return plain;

  const preheader = `New: ${capped(fresh, MAX_PREHEADER_ITEMS)}`;
  if (fresh.length > items.length * MOSTLY_NEW) return { ...plain, preheader };
  return {
    new_items: fresh,
    other_items: items.filter((item) => !fresh.includes(item)),
    preheader,
  };
}

export async function buildNeedEmailContext(
  session: Session,
  need: FoodbankChangeRow,
  subscriber: NeedEmailSubscriber | null,
): Promise<NeedEmailContext | null> {
  if (need.foodbank_id === null) return null;
  const foodbank = await getFoodbankForNeedEmail(session, need.foodbank_id);
  if (!foodbank) return null;

  const cutoff = new Date(Date.now() - ARTICLES_MONTH_DAYS * DAY_MS).toISOString().slice(0, 10);
  const [articleRows, previous, companies] = await Promise.all([
    getArticlesForNeedEmail(session, foodbank.id, cutoff),
    getPreviousPublishedNeed(session, foodbank.id, need.created),
    getTopDonationPointCompanies(session, foodbank.id, MAX_COMPANIES),
  ]);

  // The emails are English-only: localising them would visibly change mail
  // people already receive. fullNameLocaleAware is called with a fixed "en"
  // rather than the request's locale for that reason.
  const fullName = fullNameLocaleAware(foodbank.name, foodbank.alt_name, "en");

  const sentinelHeadline = SENTINEL_HEADLINES[need.change_text.trim()];
  const items = sentinelHeadline ? [] : listItems(need.change_text);

  // need.foodbank_name_slug (needs.py:90-91) is slugify() over the
  // DENORMALISED foodbank_name column, not over the live foodbank.name --
  // they can differ after a rename, and the utm_campaign value in every
  // already-sent email used the denormalised one.
  const foodbankNameSlug = slugify(need.foodbank_name ?? "");
  const utm = `utm_source=notificationemail&utm_medium=email&utm_campaign=${foodbankNameSlug}-${djangoDate(need.created, "Y-m-d")}`;

  return {
    full_name: fullName,
    foodbank_slug: foodbank.slug,
    headline: sentinelHeadline ? sentinelHeadline(fullName) : `${fullName} needs ${items.length} item${items.length === 1 ? "" : "s"}`,
    ...describeChange(items, need, previous),
    excess_text: capped(listItems(need.excess_change_text), MAX_EXCESS),
    utm,
    articles: articleRows.slice(0, MAX_ARTICLES).map((article) => ({
      title_captialised: titleCapitalised(article.title),
      url_with_ref: safeUrlWithRef(article.url),
      published_date: formatDay(article.published_date),
    })),
    donation_points: foodbank.no_donation_points,
    companies: companies.map(({ company, shops, address }) => ({
      name: company,
      icon_slug: companyIconSlug(company),
      where: shops === 1 ? shopStreet(company, address) : `${shops} shops`,
    })),
    contact: contactDetails(foodbank),
    // The preview has no subscriber, and both templates leave the date out
    // rather than inventing one.
    subscriber_created_date: subscriber ? formatSubscribedDate(subscriber.created) : "",
    unsub_key: subscriber ? subscriber.unsub_key : "",
  };
}

function contactDetails(foodbank: NeedEmailFoodbankRow): NeedEmailContactContext {
  const delivery = foodbank.delivery_address?.trim();
  const ownAddress = foodbank.address_is_administrative ? "" : `${foodbank.address}\n${foodbank.postcode}`;
  return {
    address_lines: listItems(delivery || ownAddress),
    phone: (delivery && foodbank.delivery_phone_number) || foodbank.phone_number || null,
    email: foodbank.contact_email,
  };
}

// FoodbankArticle.url_with_ref() goes through Python's PreparedRequest,
// which tolerates a lot; urlWithRefFoodbank() uses `new URL()`, which
// throws on a malformed stored url. A single bad row in a food bank's RSS
// history must not 500 the preview page it appears on, so the raw url is
// used as-is when it will not parse.
function safeUrlWithRef(url: string): string {
  try {
    return urlWithRefFoodbank(url);
  } catch {
    return url;
  }
}

const MONTHS_FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function parseStoredUtc(value: string): Date {
  const withT = value.includes(" ") ? value.replace(" ", "T") : value;
  const hasTime = withT.includes("T");
  return new Date(`${hasTime ? withT.replace(/Z$/, "") : `${withT}T00:00:00`}Z`);
}

/** "2 December", with the year when it is not this one. */
function formatDay(stored: string): string {
  const d = parseStoredUtc(stored);
  if (Number.isNaN(d.getTime())) return "";
  const day = `${d.getUTCDate()} ${MONTHS_FULL[d.getUTCMonth()]}`;
  return d.getUTCFullYear() === new Date().getUTCFullYear() ? day : `${day} ${d.getUTCFullYear()}`;
}

/** "3 March 2024", or empty for a timestamp that will not parse. */
export function formatSubscribedDate(created: string): string {
  const d = parseStoredUtc(created);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getUTCDate()} ${MONTHS_FULL[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
