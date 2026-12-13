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
import { decodeCloudflareEmails } from "@givefood/models";

// At most `n` of the calls given to it run at once; the rest wait their turn.
// check_live sends twenty-odd requests for one food bank, often to one host,
// and a Worker only holds six connections open waiting for headers. Each
// lookup creates its own timeout when it starts, so waiting here does not eat
// into it.
export function limiter(n: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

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
  // Whether every redirect on the way was permanent (301/308). Null with no
  // redirect. A 302/307 is a site saying "for now", which is no evidence of a
  // new address.
  permanent: boolean | null;
  chain: { status: number; location: string }[];
  note: string | null;
  error: string | null;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_HOPS = 10;

// Whether an address still answers, and every redirect on the way there,
// followed by hand so each hop's status is kept: a permanent move is evidence
// of a new address, a temporary one or a bounce to the home page is not. GET
// rather than HEAD: plenty of small sites (and Facebook) answer HEAD
// differently from a browser's GET. No body is read.
export async function checkUrl(raw: string): Promise<UrlCheck> {
  const url = usableUrl(raw);
  const blank = { status: null, final_url: null, redirected: false, permanent: null, chain: [], note: null };
  if (!url) return { url: raw, ...blank, error: "not an http(s) address" };
  const chain: { status: number; location: string }[] = [];
  let current = url;
  try {
    for (let hop = 0; ; hop++) {
      const res = await fetch(current.toString(), { headers: PAGE_HEADERS, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
      await res.body?.cancel();
      const location = res.headers.get("Location");
      if (!REDIRECTS.has(res.status) || !location) {
        const redirected = chain.length > 0;
        return {
          url: url.toString(),
          status: res.status,
          final_url: current.toString(),
          redirected,
          permanent: redirected ? chain.every((h) => h.status === 301 || h.status === 308) : null,
          chain,
          note: redirectNote(url, current, redirected),
          error: null,
        };
      }
      let next: URL | null;
      try {
        next = usableUrl(new URL(location, current).toString());
      } catch {
        next = null;
      }
      chain.push({ status: res.status, location: next?.toString() ?? location });
      if (!next) return { url: url.toString(), ...blank, chain, redirected: true, error: `redirects to something that is not a web address: ${location.slice(0, 200)}` };
      if (hop + 1 >= MAX_HOPS) return { url: url.toString(), ...blank, chain, redirected: true, error: `more than ${MAX_HOPS} redirects` };
      current = next;
    }
  } catch (err) {
    return { url: url.toString(), ...blank, chain, redirected: chain.length > 0, error: errorText(err) };
  }
}

// A deleted page that a CMS bounces to the home page looks like a working
// link. Say so, so the redirect is not taken for a new address.
function redirectNote(from: URL, to: URL, redirected: boolean): string | null {
  if (!redirected) return null;
  if ((to.pathname === "/" || to.pathname === "") && from.pathname !== "/" && from.pathname !== "") {
    return "Redirects to the site's home page, which is often what a site does with a page it has deleted. Not evidence of a new address.";
  }
  if (/(login|signin|sign-in|consent|cookie|captcha|challenge)/i.test(to.pathname + to.search)) {
    return "Ends on what looks like a login, consent or bot-check page, not the content.";
  }
  if (to.hostname !== from.hostname) return `Moves to another host (${to.hostname}).`;
  return null;
}

// Body, capped. Counted in bytes as it arrives so a huge response is never
// buffered whole.
async function readCapped(res: Response, cap: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), truncated: false };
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
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return { bytes, truncated };
}

// Small charity sites still serve ISO-8859-1 and Windows-1252. Decoding those
// as UTF-8 turns every £, ’ and é into U+FFFD, and then the evidence Claude
// quotes no longer matches the page. The declared charset wins, then a
// <meta charset> near the top, then UTF-8.
export function decodeBody(bytes: Uint8Array, contentType: string | null): string {
  const declared = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType ?? "")?.[1];
  const head = declared ? null : new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
  const sniffed = head ? /<meta[^>]{0,200}?charset\s*=\s*["']?([\w.:-]+)/i.exec(head)?.[1] : undefined;
  const label = declared ?? sniffed ?? "utf-8";
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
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

// HTML is cut to this many characters before it is read. Past it is page
// furniture; the text Claude gets back is capped far lower anyway.
export const MAX_HTML_CHARS = 1_000_000;

const DROPPED_ELEMENTS = /^<(script|style|svg|noscript|iframe|canvas|template)\b/;

// Comments and non-content elements out, in one forward pass. Every search
// starts where the last one ended, so an unclosed comment or <script> costs
// one scan to the end of the page (and drops the rest), never one per
// opening tag.
function dropNonContent(html: string): string {
  const lower = html.toLowerCase();
  const kept: string[] = [];
  let keepFrom = 0;
  let i = 0;
  for (;;) {
    const lt = lower.indexOf("<", i);
    if (lt === -1) break;
    let end = -1;
    if (lower.startsWith("<!--", lt)) {
      const close = lower.indexOf("-->", lt + 4);
      end = close === -1 ? html.length : close + 3;
    } else {
      const element = DROPPED_ELEMENTS.exec(lower.slice(lt, lt + 12))?.[1];
      if (element) {
        const close = lower.indexOf(`</${element}`, lt + 1);
        const gt = close === -1 ? -1 : lower.indexOf(">", close);
        end = gt === -1 ? html.length : gt + 1;
      }
    }
    if (end === -1) {
      i = lt + 1;
      continue;
    }
    kept.push(html.slice(keepFrom, lt), " ");
    keepFrom = i = end;
    if (end >= html.length) break;
  }
  kept.push(html.slice(keepFrom));
  return kept.join("");
}

const LINE_BREAK_TAG = /^<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/header|\/footer)\b/i;

// Tags out, in one forward pass: each "<" that starts a tag is dropped up to
// the next ">", however long the tag (a base64 image, a JSON data attribute),
// and a "<" that cannot start a tag ("n < 5") is left as text. Tags that end
// a line become a newline, the rest a space.
function stripTags(html: string): string {
  const out: string[] = [];
  let i = 0;
  for (let from = 0; ; ) {
    const lt = html.indexOf("<", from);
    if (lt === -1) break;
    if (!/[a-zA-Z\/!?]/.test(html.charAt(lt + 1))) {
      from = lt + 1;
      continue;
    }
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) break;
    out.push(html.slice(i, lt), LINE_BREAK_TAG.test(html.slice(lt, lt + 12)) ? "\n" : " ");
    i = from = gt + 1;
  }
  out.push(html.slice(i));
  return out.join("");
}

const HREF_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

// Text and links out of HTML, for a model to read. Hand-rolled rather than a
// parser, so the same code runs in the Worker and in node's tests, and
// written so its cost is linear in the page: every pattern is bounded and
// every search moves forward, because a broken or hostile page must come back
// as an answer, not as a Worker killed for CPU. mailto: and tel: links are
// always kept, outside the cap, because they are often the only place a
// contact page states its address and number exactly.
export function readHtml(rawHtml: string, baseUrl: string, maxLinks = 150): PageRead {
  // Cloudflare-obfuscated addresses decoded, so the text and the mailto: links
  // show the address rather than "[email protected]".
  const html = decodeCloudflareEmails(rawHtml.length > MAX_HTML_CHARS ? rawHtml.slice(0, MAX_HTML_CHARS) : rawHtml);
  const title = /<title\b[^<>]{0,200}>([^<]{0,500})/i.exec(html)?.[1];
  const cleaned = dropNonContent(html);
  const lower = cleaned.toLowerCase();

  const links: PageLink[] = [];
  const seen = new Set<string>();
  let others = 0;
  let contacts = 0;
  for (let from = 0; ; ) {
    const pos = lower.indexOf("<a", from);
    if (pos === -1) break;
    from = pos + 2;
    if (!/[\s>]/.test(lower.charAt(pos + 2))) continue;
    // The open tag runs to the next ">", however long its attributes. The
    // next search starts after it, so no stretch of the page is scanned twice.
    const gt = lower.indexOf(">", pos);
    if (gt === -1) break;
    from = gt + 1;
    const hrefMatch = HREF_RE.exec(cleaned.slice(pos, gt));
    if (!hrefMatch) continue;
    const rawHref = decodeEntities((hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3] ?? "").trim());
    if (!rawHref || rawHref.startsWith("#") || /^javascript:/i.test(rawHref)) continue;
    let href: string;
    try {
      href = new URL(rawHref, baseUrl).toString();
    } catch {
      continue;
    }
    if (seen.has(href)) continue;
    const isContact = /^(mailto|tel):/i.test(href);
    if (isContact ? contacts >= 50 : others >= maxLinks) continue;
    seen.add(href);
    if (isContact) contacts++;
    else others++;
    const closeRel = lower.slice(gt + 1, gt + 1 + 4000).indexOf("</a");
    const inner = closeRel === -1 ? "" : cleaned.slice(gt + 1, gt + 1 + closeRel);
    const text = decodeEntities(stripTags(inner)).replace(/\s+/g, " ").trim().slice(0, 120);
    links.push({ text, href });
  }

  const bodyOpen = lower.indexOf("<body");
  const bodyStart = bodyOpen === -1 ? 0 : cleaned.indexOf(">", bodyOpen) + 1 || 0;
  const bodyClose = lower.lastIndexOf("</body");
  const body = cleaned.slice(bodyStart, bodyClose > bodyStart ? bodyClose : cleaned.length);
  const text = decodeEntities(stripTags(body))
    .replace(/[ \t\f\v\u00a0]+/g, " ")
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
//
// Redirects are followed by hand, and `allow` is asked about every hop before
// it is fetched: a caller that limits where a fetch may go means the whole
// chain, not just the first address, which an open redirect would undo.
export async function fetchPage(raw: string, maxChars = 20_000, allow?: (next: URL, from: URL) => boolean | Promise<boolean>): Promise<FetchedPage> {
  const url = usableUrl(raw);
  const empty = { status: null, final_url: null, content_type: null, title: null, text: "", text_truncated: false, links: [] };
  if (!url) return { url: raw, ...empty, error: "not an http(s) address" };
  let res: Response;
  let current = url;
  try {
    for (let hop = 0; ; hop++) {
      res = await fetch(current.toString(), { headers: PAGE_HEADERS, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
      const location = res.headers.get("Location");
      if (!REDIRECTS.has(res.status) || !location) break;
      await res.body?.cancel();
      let next: URL | null;
      try {
        next = usableUrl(new URL(location, current).toString());
      } catch {
        next = null;
      }
      if (!next) return { url: url.toString(), ...empty, status: res.status, error: `redirects to something that is not a web address: ${location.slice(0, 200)}` };
      if (hop + 1 >= MAX_HOPS) return { url: url.toString(), ...empty, status: res.status, error: `more than ${MAX_HOPS} redirects` };
      if (allow && !(await allow(next, current))) {
        return { url: url.toString(), ...empty, status: res.status, final_url: next.toString(), error: `redirects to ${next.hostname}, which this fetch may not reach; not followed` };
      }
      current = next;
    }
  } catch (err) {
    return { url: url.toString(), ...empty, error: errorText(err) };
  }
  const finalUrl = current.toString();
  const contentType = res.headers.get("Content-Type");
  const base = { url: url.toString(), status: res.status, final_url: finalUrl, content_type: contentType };
  if (contentType && !/(text\/|html|xml|json)/i.test(contentType)) {
    await res.body?.cancel();
    return { ...base, title: null, text: "", text_truncated: false, links: [], error: `not a web page (${contentType})` };
  }
  let body: { text: string; truncated: boolean };
  try {
    const read = await readCapped(res, MAX_PAGE_BYTES);
    body = { text: decodeBody(read.bytes, contentType), truncated: read.truncated };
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
