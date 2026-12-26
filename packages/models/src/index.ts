// Ports of computed Foodbank/FoodbankLocation/FoodbankDonationPoint/
// FoodbankChange model methods the API views read, taken verbatim from
// givefood/models/foodbank.py and needs.py (read directly, not
// paraphrased) and givefood/const/general.py for the two constant lists.
// full_name()/full_name_en() are ported English-only: the JSON API has no
// language prefix and always serves English (see resolveLanguage.ts) --
// the cy-locale branch in the Django source is unreachable here.

const DONT_APPEND_FOOD_BANK = [
  "Salvation Army",
  "Oxford Food Hub",
  "Staffordshire Food and Furniture Bank",
  "The Shack Food Project",
  "Family Food Bank",
  "Adat Yeshua Foodbank",
  "New Hope Food Bank",
  "Felix Multibank",
  "Soar Valley Community Food Project",
];

const QUERYSTRING_RUBBISH = ["utm_source", "utm_medium", "utm_campaign", "y_source", "sc_cmp", "extcam", "utm_content"];

// Countries whose charity register wfbn/foodbank/includes/charitynetwork.njk
// can link to (has_charity_details) -- shared by every route that includes
// that same partial (foodbank.ts, nearby.ts, updates.ts) rather than each
// keeping its own copy.
export const CHARITY_DETAIL_COUNTRIES = new Set(["England", "Wales", "Scotland", "Northern Ireland"]);

// givefood/const/general.py's COUNTRIES/FOODBANK_NETWORKS -- the
// FoodbankRegistrationForm select options (routes/public/registerFoodbank.ts).
// Django's ChoiceField pairs each with itself as (value, label); ported as a
// plain string array instead, since every value and its label are always
// identical here and register_foodbank.njk just needs one string per
// <option>, not a {value, label} pair.
export const COUNTRIES = ["England", "Wales", "Scotland", "Northern Ireland", "Isle of Man", "Jersey", "Guernsey"];
export const FOODBANK_NETWORKS = ["Trussell", "IFAN", "Independent"];

// URLField's default scheme allowlist is http/https/ftp/ftps -- this app
// never expects anything but http/https in practice. Shared by both
// registerFoodbank.ts (website/shopping_list_link/facebook) and flag.ts
// (our_page) rather than each keeping its own copy.
export function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

// Neither Django's plain CharField nor URLField/EmailField reject an
// embedded newline in a single-line form value -- but this port also
// re-emits every field verbatim as one "key: value" line in a plain-text
// internal email (lib/email.ts's redactedKeyValueLines()), where an
// embedded \n/\r would let a submitted value forge additional-looking
// "key: value" lines ahead of the real ones. Rejecting newlines in every
// single-line field (registerFoodbank.ts's name/postcode/phone_number/
// charity_number/website/shopping_list_link/facebook, flag.ts's
// our_page/your_email) closes that off; address/explanation are genuine
// multi-line textareas and don't use this check.
export function isSingleLine(value: string): boolean {
  return !value.includes("\n") && !value.includes("\r");
}

// A simple, not-Django's-exact-EmailValidator check -- good enough to
// reject obviously malformed input server-side. Shared by every route that
// validates a submitted email address (updates.ts's subscribe action,
// routes/write/index.ts's two form steps) rather than each keeping its own
// copy of the same literal.
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function fullNameFoodbank(name: string): string {
  if (DONT_APPEND_FOOD_BANK.includes(name)) return name;
  return `${name} Foodbank`;
}

export function fullNameLocation(locationName: string, foodbankName: string): string {
  return `${locationName}, ${fullNameFoodbank(foodbankName)}`;
}

// "Foodbank" translated, matching the cy/gd .po catalogues' own msgstr for
// this exact msgid -- hardcoded rather than threading async catalogue
// access into what's otherwise a synchronous helper (only 2 of the 4
// supported locales need this word at all; en/ga both use the English
// suffix form below).
const FOODBANK_WORD: Record<"cy" | "gd", string> = { cy: "Banc Bwyd", gd: "Banca-bìdh" };

// Foodbank.full_name()/full_name_en() -- locale-aware, unlike
// fullNameFoodbank() above (which is the JSON API's English-only version).
// cy with a set alt_name returns alt_name verbatim, no suffix/prefix at
// all; cy/gd otherwise prefix the translated word; every other locale
// (including cy without an alt_name) appends "Foodbank" in English.
export function fullNameLocaleAware(name: string, altName: string | null, locale: "en" | "cy" | "ga" | "gd"): string {
  if (locale === "cy" && altName) return altName;
  if (DONT_APPEND_FOOD_BANK.includes(name)) return name;
  if (locale === "cy" || locale === "gd") return `${FOODBANK_WORD[locale]} ${name}`;
  return `${name} Foodbank`;
}

// Foodbank.full_address() / FoodbankDonationPoint.full_address() -- both
// unconditional, no null-guard (their address/postcode columns are
// effectively always present).
export function fullAddressUnconditional(address: string, postcode: string): string {
  return `${address}\r\n${postcode}`;
}

// FoodbankLocation.full_address() -- nullable address/postcode, so it
// branches instead of assuming both are present.
export function fullAddressNullable(address: string | null, postcode: string | null): string {
  if (address && postcode) return `${address}\r\n${postcode}`;
  if (address) return address;
  if (postcode) return postcode;
  return "";
}

export function phoneOrFoodbankPhone(ownPhone: string | null, foodbankPhone: string | null): string | null {
  return ownPhone || foodbankPhone;
}

export function emailOrFoodbankEmail(ownEmail: string | null, foodbankEmail: string): string {
  return ownEmail || foodbankEmail;
}

// Foodbank.charity_register_url() -- None if no charity_number; else
// branches on country. Falls through to undefined for a country not
// listed (e.g. any value other than the five handled), matching Python's
// implicit `return None` -- verbatim, not "fixed" into an else clause.
export function charityRegisterUrl(charityNumber: string | null, country: string): string | null {
  if (!charityNumber) return null;
  if (country === "Scotland") {
    return `https://www.oscr.org.uk/about-charities/search-the-register/charity-details?number=${charityNumber}`;
  }
  if (country === "Northern Ireland") {
    return `https://www.charitycommissionni.org.uk/charity-search/charity-details-page/?regId=${charityNumber.replace(/NIC/g, "")}`;
  }
  if (country === "Wales" || country === "England") {
    return `https://register-of-charities.charitycommission.gov.uk/charity-details/?regid=${charityNumber}&subid=0`;
  }
  if (country === "Isle of Man") {
    return "https://www.gov.im/about-the-government/offices/attorney-generals-chambers/crown-office/charities/index-of-charities-registered-in-the-isle-of-man/";
  }
  return null;
}

// Foodbank.fsa_url()
export function fsaUrl(fsaId: string | null): string | null {
  return fsaId ? `https://ratings.food.gov.uk/business/${fsaId}` : null;
}

// Foodbank.network_url() -- `False` (not null/undefined) for anything
// other than the two known networks, matching Python's `return False`
// verbatim (same reasoning as urlWithRefDonationPoint below).
export function networkUrl(network: string | null): string | false {
  if (network === "Trussell") return "https://www.trussell.org.uk/";
  if (network === "IFAN") return "https://www.foodaidnetwork.org.uk/";
  return false;
}

// Foodbank.bankuet_url()
export function bankuetUrl(bankuetSlug: string | null): string | null {
  return bankuetSlug ? `https://www.bankuet.co.uk/${bankuetSlug}/?ref=givefood.org.uk` : null;
}

// Foodbank.url_with_ref() -- merges `ref=givefood.org.uk` into the
// existing querystring (PreparedRequest.prepare_url's merge semantics),
// never strips anything first.
export function urlWithRefFoodbank(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set("ref", "givefood.org.uk");
  return parsed.toString();
}

// FoodbankDonationPoint.url_with_ref() -- strips the known tracking
// params first, THEN adds ref. Returns false (not null) when there's no
// url, matching Python's `return False` verbatim (PLAN.md flags this as
// worth preserving exactly since `False`/`None` differ if ever
// JSON-serialised directly).
export function urlWithRefDonationPoint(url: string | null): string | false {
  if (!url) return false;
  const parsed = new URL(url);
  for (const key of QUERYSTRING_RUBBISH) parsed.searchParams.delete(key);
  parsed.searchParams.set("ref", "givefood.org.uk");
  return parsed.toString();
}

// Foodbank.changefreq() -- givefood/models/foodbank.py:168-176, for
// sitemap.xml's per-foodbank <changefreq> value.
export function changefreq(daysBetweenNeeds: number): string {
  if (daysBetweenNeeds === 0) return "yearly";
  if (daysBetweenNeeds > 90) return "yearly";
  if (daysBetweenNeeds > 25) return "monthly";
  if (daysBetweenNeeds > 6) return "weekly";
  return "daily";
}

// FoodbankChange.no_items() -- 0 for the two "no items" sentinels
// (deliberately excludes "Facebook", unlike has_needs()'s three-sentinel
// check -- verified against needs.py directly, not assumed symmetric).
export function noItems(changeText: string): number {
  if (changeText === "Unknown" || changeText === "Nothing") return 0;
  return changeText.split("\n").length;
}

// FoodbankChange.change_list() / excess_list() -- raw split, no sentinel
// handling (unlike no_items()), no blank-line filtering.
export function changeList(changeText: string): string[] {
  return changeText.split("\n");
}
export function excessList(excessChangeText: string | null): string[] {
  return excessChangeText ? excessChangeText.split("\n") : [];
}

// FoodbankChange.get_text() (givefood/models/needs.py:216-259, backing
// get_change_text()/get_excess_text_list()) -- blank lines stripped, rest
// re-joined. Every /md/ page rendering "Items needed"/"Items not needed"
// needs this filtered form; changeList()/excessList() above are the raw,
// unfiltered siblings used elsewhere.
export function nonEmptyLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim().length > 0);
}

// FoodbankChange.get_text()'s locale-aware half (needs.py:216-259) --
// nonEmptyLines() above only ever did the final blank-line-strip step; this
// completes the port: for English, the raw text always wins outright (the
// `current_language == "en"` branch never even queries
// FoodbankChangeTranslation); for cy/ga/gd, a truthy translated value wins,
// otherwise raw English is the fallback. (The Django source's leading
// sentinel-check branch -- `if self.change_text in [...]: the_text = ...`
// -- is unconditionally overwritten by one of the two branches this
// reproduces, on every real code path, so it's dead code not reproduced
// here.) `translatedText` is `getNeedTranslation`/`getNeedTranslationsByIds`
// (@givefood/db)'s change_text or excess_change_text column for the
// current request's locale -- undefined/null when there's no row, or
// locale is "en" and the caller skipped the lookup entirely.
export function resolveNeedText(rawText: string | null, translatedText: string | null | undefined, locale: "en" | "cy" | "ga" | "gd"): string {
  const text = locale !== "en" && translatedText ? translatedText : rawText;
  if (!text) return "";
  return nonEmptyLines(text).join("\n");
}

// Django's slugify(), reproduced only roughly (PLAN.md R7: a full
// Unicode-faithful slugify is a much bigger job). It hyphenates punctuation
// where Django deletes it ("Bishop's" -> "bishop-s", Django "bishops"), so it
// must NOT be used to guess a food bank's URL from its name -- read the real
// foodbank.slug (every *_full view carries it). Its remaining callers only
// need a stable label: the need email's utm_campaign and the articles dump's
// organisation_slug.
export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// FoodbankArticle.title_captialised() -- Python's string.capwords() (split
// on whitespace, capitalize() each word, single-space join) followed by an
// acronym-restoring pass, a trailing-period strip, and whitespace
// collapse. Ported verbatim from articles.py, not paraphrased.
const NO_CAP_WORDS = ["UK", "AGM", "CEO", "NI", "GCK", "BBC", "COVID", "MP", "NHS", "ID", "TV", "UN", "FC", "UHT"];

function capwords(value: string): string {
  return value
    .trim()
    .split(/\s+/)
    .map((word) => (word.length ? word[0]!.toUpperCase() + word.slice(1).toLowerCase() : word))
    .join(" ");
}

export function titleCapitalised(title: string): string {
  let result = capwords(title);
  for (const word of NO_CAP_WORDS) {
    const capitalized = word[0]! + word.slice(1).toLowerCase();
    result = result.replace(new RegExp(`\\b${capitalized}\\b`, "g"), word);
  }
  result = result.replace(/\.+$/, "");
  while (result.includes("  ")) result = result.replace("  ", " ");
  return result;
}

// "YYYY-MM-DD" -- the "most viewed this week" day-range boundaries every
// hits-based query (public.ts, wfbn/country.ts) needs, shared rather than
// redefined per file.
export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

// givefood/const/general.py's ENABLE_WRITE -- a hardcoded constant, not an
// env flag (grep confirms no other value is ever assigned to it), so
// there's nothing to read at request time. Shared rather than redefined
// per file that needs the "Write to your MP" link gate.
export const ENABLE_WRITE = true;

export interface ArticleTemplateRow {
  foodbank: { slug: string; name: string | null };
  url_with_ref: string;
  title_captialised: string;
  published_date: string;
}

// FoodbankArticle -> the shape public/frags/news.njk actually reads --
// shared by public.ts's featured-articles section and news.ts's full
// listing, since both feed the same frag template.
export function mapArticleRow(a: { foodbank_slug: string; foodbank_name: string | null; url: string; title: string; published_date: string }): ArticleTemplateRow {
  return {
    foodbank: { slug: a.foodbank_slug, name: a.foodbank_name },
    url_with_ref: urlWithRefFoodbank(a.url),
    title_captialised: titleCapitalised(a.title),
    published_date: a.published_date,
  };
}

// givefood/utils/text.py -- clean_foodbank_need_text() and need_items_key().
// Lives here, not in workers/jobs, because BOTH Workers need it: the jobs
// Worker cleans what needcheck scrapes, and the site Worker must clean what
// the admin forms submit (see routes/admin/needNew.ts). Django gets this for
// free by cleaning inside FoodbankChange.save().
export * from "./textClean";

export * from "./pyDatetime";

// Cloudflare email obfuscation undone, for everything that reads food banks'
// HTML without running its scripts (the admin check page, the admin MCP's
// fetch_page).
export { decodeCloudflareEmails, decodeCfEmail } from "./cfEmail";

export { isSameItem, newItems } from "./needCompare";
