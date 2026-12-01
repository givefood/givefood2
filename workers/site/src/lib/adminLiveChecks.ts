// The live lookups behind the admin MCP's checks (routes/admin/mcp.ts): what a
// food bank's own website, Google, the charity register, the FSA and Postmark
// say today, as opposed to what Give Food has stored.
//
// EVERY FUNCTION HERE ANSWERS, NONE THROWS for a remote failure. A site that
// is down, a register that 404s, an API that times out: each comes back as a
// result with `error` set, because "the website is down" is itself a finding
// for the check, and one slow host must not cost the others' answers.
//
// Nothing fetched here is trusted. Page text, a register's phone number, a
// Places listing: all of it goes back to Claude as evidence for a proposal
// that the maintainer then accepts or rejects on /admin/review/. None of it is
// ever written to a food bank from here.

import type { JsonObject } from "./mcp";

export const BOT_USER_AGENT = "Mozilla/5.0 (compatible; GiveFoodBot/1.0; +https://www.givefood.org.uk/bot/)";

const PAGE_HEADERS: Record<string, string> = {
  "User-Agent": BOT_USER_AGENT,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-GB,en;q=0.9",
};

const TIMEOUT_MS = 15_000;

// A page is read up to this many bytes. A food bank's contact page is a few
// hundred KB at most; past this is a PDF or a video someone linked, and none
// of it would fit in a tool answer anyway.
export const MAX_PAGE_BYTES = 2_000_000;

function errorText(err: unknown): string {
  if (err instanceof Error) return err.name === "TimeoutError" ? `timed out after ${TIMEOUT_MS / 1000}s` : err.message;
  return String(err);
}

// Only http(s), no credentials in the URL, no non-default port. The Worker
// cannot reach a private network anyway; this keeps the tool to what a person
// pasting the address into a browser would see.
export function usableUrl(raw: string): URL | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.port) return null;
  return url;
}

export interface UrlCheck extends JsonObject {
  url: string;
  status: number | null;
  final_url: string | null;
  redirected: boolean;
  error: string | null;
}

// Whether an address still answers, and where it ends up. GET rather than
// HEAD: plenty of small sites (and Facebook) answer HEAD differently from a
// browser's GET. The body is not read.
export async function checkUrl(raw: string): Promise<UrlCheck> {
  const url = usableUrl(raw);
  if (!url) return { url: raw, status: null, final_url: null, redirected: false, error: "not an http(s) address" };
  try {
    const res = await fetch(url.toString(), { headers: PAGE_HEADERS, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) });
    await res.body?.cancel();
    const finalUrl = res.url || url.toString();
    return { url: url.toString(), status: res.status, final_url: finalUrl, redirected: res.redirected || finalUrl !== url.toString(), error: null };
  } catch (err) {
    return { url: url.toString(), status: null, final_url: null, redirected: false, error: errorText(err) };
  }
}

// Body, capped. Counted in bytes as it arrives so a huge response is never
// buffered whole.
async function readCapped(res: Response, cap: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: "", truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > cap) {
      chunks.push(value.subarray(0, cap - size));
      size = cap;
      truncated = true;
      await reader.cancel();
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(body), truncated };
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", pound: "£", ndash: "–", mdash: "—", rsquo: "’", lsquo: "‘", hellip: "…" };

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[name.toLowerCase()] ?? whole;
  });
}

export interface PageLink extends JsonObject {
  text: string;
  href: string;
}

export interface PageRead {
  title: string | null;
  text: string;
  links: PageLink[];
}

// Text and links out of HTML, for a model to read. Deliberately a few regular
// expressions rather than a parser: the reader is Claude, which copes with a
// stray fragment, and the same code runs in the Worker and in node's tests.
// mailto: and tel: links are kept, because they are often the only place a
// contact page states its address and number exactly.
export function readHtml(html: string, baseUrl: string, maxLinks = 150): PageRead {
  const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1];
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|svg|noscript|iframe|canvas|template)\b[\s\S]*?<\/\1\s*>/gi, " ");

  const links: PageLink[] = [];
  const seen = new Set<string>();
  for (const match of cleaned.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi)) {
    if (links.length >= maxLinks) break;
    const rawHref = decodeEntities((match[1] ?? match[2] ?? match[3] ?? "").trim());
    if (!rawHref || rawHref.startsWith("#") || /^javascript:/i.test(rawHref)) continue;
    let href: string;
    try {
      href = new URL(rawHref, baseUrl).toString();
    } catch {
      continue;
    }
    if (seen.has(href)) continue;
    seen.add(href);
    const text = decodeEntities((match[4] ?? "").replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 120);
    links.push({ text, href });
  }

  const body = /<body\b[^>]*>([\s\S]*)<\/body\s*>/i.exec(cleaned)?.[1] ?? cleaned;
  const text = decodeEntities(
    body
      .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/header|\/footer)\b[^>]*>/gi, "\n")
      .replace(/<[^>]*>/g, " "),
  )
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ *\n[ \n]*/g, "\n")
    .trim();
  return { title: title ? decodeEntities(title).replace(/\s+/g, " ").trim() : null, text, links };
}

export interface FetchedPage extends JsonObject {
  url: string;
  status: number | null;
  final_url: string | null;
  content_type: string | null;
  title: string | null;
  text: string;
  text_truncated: boolean;
  links: PageLink[];
  error: string | null;
}

// One page as a person would see it: where it ended up, its title, its text
// and its links. Text is capped at `maxChars` (and says so), so a long page
// costs a bounded amount of the model's context.
export async function fetchPage(raw: string, maxChars = 20_000): Promise<FetchedPage> {
  const url = usableUrl(raw);
  const empty = { status: null, final_url: null, content_type: null, title: null, text: "", text_truncated: false, links: [] };
  if (!url) return { url: raw, ...empty, error: "not an http(s) address" };
  let res: Response;
  try {
    res = await fetch(url.toString(), { headers: PAGE_HEADERS, redirect: "follow", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    return { url: url.toString(), ...empty, error: errorText(err) };
  }
  const finalUrl = res.url || url.toString();
  const contentType = res.headers.get("Content-Type");
  const base = { url: url.toString(), status: res.status, final_url: finalUrl, content_type: contentType };
  if (contentType && !/(text\/|html|xml|json)/i.test(contentType)) {
    await res.body?.cancel();
    return { ...base, title: null, text: "", text_truncated: false, links: [], error: `not a web page (${contentType})` };
  }
  let body: { text: string; truncated: boolean };
  try {
    body = await readCapped(res, MAX_PAGE_BYTES);
  } catch (err) {
    return { ...base, title: null, text: "", text_truncated: false, links: [], error: errorText(err) };
  }
  const isHtml = !contentType || /html/i.test(contentType) || /^\s*<(!doctype|html)/i.test(body.text);
  const read = isHtml ? readHtml(body.text, finalUrl) : { title: null, text: body.text, links: [] };
  const truncated = body.truncated || read.text.length > maxChars;
  return {
    ...base,
    title: read.title,
    text: read.text.slice(0, maxChars),
    text_truncated: truncated,
    links: read.links,
    error: res.ok ? null : `answered ${res.status}`,
  };
}

// ---------------------------------------------------------------------------
// Google Places
// ---------------------------------------------------------------------------

export interface PlaceCheck extends JsonObject {
  place_id: string;
  name: string | null;
  business_status: string | null;
  formatted_address: string | null;
  phone: string | null;
  website: string | null;
  maps_url: string | null;
  error: string | null;
}

// What Google's listing for a place says now. business_status is the point:
// CLOSED_PERMANENTLY or CLOSED_TEMPORARILY on a food bank or one of its
// locations is the strongest early sign of a closure Give Food has.
// The legacy Place Details endpoint, as routes/admin/gmapProxy.ts already
// calls with the same key.
export async function placeDetails(placeId: string, key: string | undefined): Promise<PlaceCheck> {
  const blank = { place_id: placeId, name: null, business_status: null, formatted_address: null, phone: null, website: null, maps_url: null };
  if (!key) return { ...blank, error: "GMAP_PLACES_KEY is not set" };
  const params = new URLSearchParams({
    place_id: placeId,
    fields: "name,business_status,formatted_address,formatted_phone_number,website,url",
    region: "uk",
    key,
  });
  try {
    const res = await fetch(`https://maps.googleapis.com/maps/api/place/details/json?${params}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    const data = (await res.json()) as { status?: string; error_message?: string; result?: Record<string, unknown> };
    if (data.status !== "OK" || !data.result) {
      // NOT_FOUND means the place id no longer exists: a listing that was
      // removed, which for a food bank is worth a look in itself.
      return { ...blank, error: `Places answered ${data.status ?? res.status}${data.error_message ? `: ${data.error_message}` : ""}` };
    }
    const r = data.result;
    const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
    return {
      place_id: placeId,
      name: str(r.name),
      business_status: str(r.business_status),
      formatted_address: str(r.formatted_address),
      phone: str(r.formatted_phone_number),
      website: str(r.website),
      maps_url: str(r.url),
      error: null,
    };
  } catch (err) {
    return { ...blank, error: errorText(err) };
  }
}

// ---------------------------------------------------------------------------
// Charity register (opencharities.uk, as workers/jobs' charity crawl uses)
// ---------------------------------------------------------------------------

const CHARITY_REGISTERS: Record<string, "ew" | "sc" | "ni"> = {
  England: "ew",
  Wales: "ew",
  Scotland: "sc",
  "Northern Ireland": "ni",
};

export interface CharityCheck extends JsonObject {
  charity_number: string;
  register_url: string | null;
  name: string | null;
  status: string | null;
  date_removed: string | null;
  reporting_state: string | null;
  phone: string | null;
  email: string | null;
  website: string | null;
  address: string | null;
  postcode: string | null;
  latest_income: number | null;
  fin_period_end: string | null;
  error: string | null;
}

// The register's own record today: whether the charity is still registered
// (a removal is a likely closure), whether its filings are up to date (a
// charity that stopped filing has often stopped operating), and the contact
// details it gave its regulator, which are a second source for the ones Give
// Food holds. opencharities.uk mirrors all three UK registers in one shape;
// the official register stays authoritative and `register_url` links to it.
export async function charityRegister(charityNumber: string, country: string): Promise<CharityCheck> {
  const register = CHARITY_REGISTERS[country];
  const number = register === "ni" ? charityNumber.replace(/NIC/gi, "").trim() : charityNumber.trim();
  const blank = {
    charity_number: charityNumber,
    register_url: null,
    name: null,
    status: null,
    date_removed: null,
    reporting_state: null,
    phone: null,
    email: null,
    website: null,
    address: null,
    postcode: null,
    latest_income: null,
    fin_period_end: null,
  };
  if (!register) return { ...blank, error: `no charity register for ${country}` };
  if (!/^[A-Za-z0-9-]{1,20}$/.test(number)) return { ...blank, error: "not a charity number" };
  try {
    const res = await fetch(`https://opencharities.uk/${register}/${encodeURIComponent(number)}.json`, {
      headers: { "User-Agent": BOT_USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 404) {
      await res.body?.cancel();
      return { ...blank, error: "not on the register: the number may be wrong, or the charity removed" };
    }
    if (!res.ok) {
      await res.body?.cancel();
      return { ...blank, error: `opencharities.uk answered ${res.status}` };
    }
    const d = (await res.json()) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
    const reporting = d.reporting && typeof d.reporting === "object" ? (d.reporting as Record<string, unknown>) : null;
    return {
      charity_number: charityNumber,
      register_url: str(d.register_url),
      name: str(d.display_name) ?? str(d.name),
      status: str(d.status),
      date_removed: str(d.date_removed),
      reporting_state: str(reporting?.state),
      phone: str(d.phone),
      email: str(d.email),
      website: str(d.website),
      address: str(d.address),
      postcode: str(d.postcode),
      latest_income: typeof d.latest_income === "number" ? d.latest_income : null,
      fin_period_end: str(d.fin_period_end),
      error: null,
    };
  } catch (err) {
    return { ...blank, error: errorText(err) };
  }
}

// ---------------------------------------------------------------------------
// Food Standards Agency hygiene ratings
// ---------------------------------------------------------------------------

export interface FsaCheck extends JsonObject {
  fsa_id: string;
  business_name: string | null;
  address: string | null;
  postcode: string | null;
  rating: string | null;
  rating_date: string | null;
  url: string;
  error: string | null;
}

// The establishment Give Food links as the food bank's hygiene rating. A 404
// means the local authority has removed it, which happens when a premises
// closes or moves.
export async function fsaEstablishment(fsaId: string): Promise<FsaCheck> {
  const id = fsaId.trim();
  const url = `https://ratings.food.gov.uk/business/${encodeURIComponent(id)}`;
  const blank = { fsa_id: id, business_name: null, address: null, postcode: null, rating: null, rating_date: null, url };
  if (!/^\d{1,10}$/.test(id)) return { ...blank, error: "not an FSA establishment id" };
  try {
    const res = await fetch(`https://api.ratings.food.gov.uk/Establishments/${id}`, {
      headers: { "x-api-version": "2", Accept: "application/json", "User-Agent": BOT_USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 404) {
      await res.body?.cancel();
      return { ...blank, error: "no such establishment: the local authority may have removed it" };
    }
    if (!res.ok) {
      await res.body?.cancel();
      return { ...blank, error: `the FSA API answered ${res.status}` };
    }
    const d = (await res.json()) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
    const address = [d.AddressLine1, d.AddressLine2, d.AddressLine3, d.AddressLine4].map(str).filter(Boolean).join(", ");
    return {
      fsa_id: id,
      business_name: str(d.BusinessName),
      address: address || null,
      postcode: str(d.PostCode),
      rating: str(d.RatingValue),
      rating_date: str(d.RatingDate),
      url,
      error: null,
    };
  } catch (err) {
    return { ...blank, error: errorText(err) };
  }
}

// ---------------------------------------------------------------------------
// Postmark bounces
// ---------------------------------------------------------------------------

export interface BounceCheck extends JsonObject {
  email: string;
  bounces: { type: string | null; description: string | null; bounced_at: string | null; inactive: boolean }[];
  error: string | null;
}

// Whether mail Give Food sent to an address has bounced. A hard bounce
// (HardBounce, BadEmailAddress) on a food bank's contact email means the
// address is dead and a new one is needed; Postmark has already stopped
// sending to it if `inactive`. The server token is the one the site sends
// with, and the bounces API is read-only.
export async function postmarkBounces(email: string, token: string | undefined): Promise<BounceCheck> {
  const blank = { email, bounces: [] };
  if (!token) return { ...blank, error: "POSTMARK_TOKEN is not set" };
  const params = new URLSearchParams({ count: "10", offset: "0", emailFilter: email });
  try {
    const res = await fetch(`https://api.postmarkapp.com/bounces?${params}`, {
      headers: { Accept: "application/json", "X-Postmark-Server-Token": token },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel();
      return { ...blank, error: `Postmark answered ${res.status}` };
    }
    const d = (await res.json()) as { Bounces?: Record<string, unknown>[] };
    const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
    return {
      email,
      // emailFilter matches part of an address, so keep only exact matches.
      bounces: (d.Bounces ?? [])
        .filter((b) => typeof b.Email === "string" && b.Email.toLowerCase() === email.toLowerCase())
        .map((b) => ({ type: str(b.Type), description: str(b.Description), bounced_at: str(b.BouncedAt), inactive: b.Inactive === true })),
      error: null,
    };
  } catch (err) {
    return { ...blank, error: errorText(err) };
  }
}
