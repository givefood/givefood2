// THE FOOD BANK CHECK, as a plain function over a D1 session -- no queue, no
// admin_job row, no Worker of its own. github #38: it used to run as a
// "foodbank-check" queue message and the admin's tab polled an admin_job row
// until it finished. Measured on production, that took 37-40 s wall clock for
// six of the seven checks ever run, and about 30 s of it was the `jobs`
// queue's own `max_batch_timeout: 30` -- an admin presses Check once, the
// batch never fills, and the message waits out the full timeout before the
// consumer is even invoked. The work itself is ~7-10 s.
//
// So the queue was costing four times what the work cost, to buy an
// architecture whose whole point was not making the reviewer wait. The
// maintainer's call (github #38) is to go back to Django's shape: do it
// inline, render the answer, no job row and nothing to poll.
//
// IT LIVES IN A PACKAGE BECAUSE TWO WORKERS COULD OTHERWISE HOLD TWO COPIES.
// workers/site now runs it on the check page and the admin MCP; workers/jobs
// still owns geminiJsonCall for the order-lines parse. A 300-line comparison algorithm
// duplicated across two deployed Workers is the drift this repo avoids
// everywhere else (see schema.testkit.ts's header for the same argument about
// fixture schemas), so the algorithm moved here and both Workers import it.
//
// Ported from gfadmin/views.py:861-1011 _build_foodbank_check_data +
// views.py:1138-1215 foodbank_check.
import type { Session } from "@givefood/db";
import { getFoodbankBySlug, getLocationsByFoodbankIdNarrow, getDonationPointsByFoodbankId } from "@givefood/db";
import { openRouterJsonCall } from "./openrouter";
import { buildCheckPrompt, FOODBANK_CHECK_RESPONSE_SCHEMA, CHECK_USE_AI_FIELDS, type FoodbankCheckAiResponse } from "./checkPrompt";
import { decodeCloudflareEmails, pyNow } from "@givefood/models";

const BOT_USER_AGENT = "Mozilla/5.0 (compatible; GiveFoodBot/1.0; +https://www.givefood.org.uk/bot/)";

// gfadmin/views.py:861-1011 _build_foodbank_check_data's htmlbodytext() --
// BeautifulSoup decomposing svg/style/script/iframe/canvas and returning
// soup.body.get_text(). Same HTMLRewriter pattern as needcheck/scrape.ts's
// scrapeFacebook(), kept as its own small copy rather than a shared
// import -- this WP's fetches are plain GETs with no retry/anti-bot logic,
// a materially simpler case than that pipeline's.
// Same headers and one-shot retry as routes/admin/proxy.ts's fetchPreview, for
// the same reason: several food bank sites sit behind bot protection that
// intermittently 403s a bot-UA request with no Accept header coming from
// Cloudflare's network. It matters more here than on the preview, because a
// blocked fetch here does not surface as an error -- it returns null, the page
// is reported to the model and the admin as "not found", and the AI comparison
// is then made against a page we simply failed to read.
const PAGE_HEADERS: Record<string, string> = {
  "User-Agent": BOT_USER_AGENT,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-GB,en;q=0.9",
};

// One retry after 750ms on a 403 or 429, each attempt with its own 20s
// timeout. Shared by the page GETs and the donation point finder's POST below,
// which goes to the same foodbank.org.uk hosts and meets the same protection.
async function fetchWithOneRetry(url: string, init: RequestInit): Promise<Response> {
  let res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (res.status === 403 || res.status === 429) {
    await new Promise((resolve) => setTimeout(resolve, 750));
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  }
  return res;
}

// A page the site refused us twice, read instead through a real browser
// (Browser Rendering). Injected by the caller because this package holds no
// bindings: workers/site passes one built on its BROWSER binding. Answers the
// rendered HTML, or null when the browser could not read it either.
export type RenderBlockedPage = (url: string) => Promise<string | null>;

// What reading one page came to. `failure` says why `text` is null, in words
// the check page shows beside "Could not fetch".
interface PageRead {
  text: string | null;
  networkId: string | null;
  failure: string | null;
}

// BLOCKED, NOT MISSING. 403 and 429 are what bot protection answers; the URL
// is fine. Dec 2026: Trussell's WordPress sites (*.foodbank.org.uk on WP
// Engine, behind Cloudflare) refuse fetches from Workers for minutes at a
// time -- Newark's donate-food and contact pages 403'd both attempts while
// the same URLs served a 200 to an ordinary client and to Browser Rendering,
// and the articles crawl sees the same 403 on most of their /feed/ URLs. The
// one-shot retry does not outlast that, so a refused page falls back to the
// browser when the caller supplied one.
const BLOCKED_STATUSES = new Set([403, 429]);

// The page's body text for the model, and the foodbank.org.uk network id if
// the raw HTML carries one (see NETWORK_ID_RE). The id lives in a <script>,
// which the body text has removed, so it is read off the HTML first.
async function fetchPageBodyText(url: string, renderBlockedPage: RenderBlockedPage | null): Promise<PageRead> {
  let res: Response;
  try {
    res = await fetchWithOneRetry(url, { headers: PAGE_HEADERS });
  } catch {
    return { text: null, networkId: null, failure: "the site could not be reached" };
  }
  if (res.status !== 200) {
    if (BLOCKED_STATUSES.has(res.status) && renderBlockedPage) {
      let rendered: string | null = null;
      try {
        rendered = await renderBlockedPage(url);
      } catch {
        rendered = null;
      }
      if (rendered !== null) {
        console.log(`foodbank-check: ${url} returned ${res.status}, read it through Browser Rendering instead`);
        return { ...(await bodyTextOf(rendered)), failure: null };
      }
      console.log(`foodbank-check: ${url} returned ${res.status} and Browser Rendering could not read it either, treating the page as not found`);
      return { text: null, networkId: null, failure: `HTTP ${res.status}: the site's bot protection refused us, and a browser could not read it either` };
    }
    // Logged rather than swallowed: "the site blocked us" and "this page does
    // not exist" reach the check page as the same empty result, and only the
    // log distinguishes them.
    console.log(`foodbank-check: ${url} returned ${res.status}, treating the page as not found`);
    const blocked = BLOCKED_STATUSES.has(res.status);
    return { text: null, networkId: null, failure: blocked ? `HTTP ${res.status}: the site's bot protection refused us` : `HTTP ${res.status}` };
  }
  return { ...(await bodyTextOf(await res.text())), failure: null };
}

async function bodyTextOf(rawHtml: string): Promise<{ text: string; networkId: string | null }> {
  // Addresses decoded first: Trussell sites, and any other behind Cloudflare's
  // email obfuscation, otherwise show the model "[email protected]" and it
  // answers with the address we already hold (see @givefood/models cfEmail.ts).
  const html = decodeCloudflareEmails(rawHtml);
  const networkId = NETWORK_ID_RE.exec(html)?.[1] ?? null;

  let text = "";
  const rewriter = new HTMLRewriter()
    .on("svg, style, script, iframe, canvas", {
      element(el) {
        el.remove();
      },
    })
    .on("body", {
      text(chunk) {
        text += chunk.text;
      },
    });
  await rewriter.transform(new Response(html)).text();
  return { text, networkId };
}

// THE FOODBANK.ORG.UK DONATION POINT FINDER, github #63. Every food bank on
// the white-label platform (53 open ones when this was written) points
// donation_points_url at its own /support-us/donate-food, and that page lists
// no donation points at all -- it is a postcode box. The list arrives only
// after a search, from a Next.js Server Action the page's own JS POSTs to. So
// the page text the model reads holds nothing to find, and every check on
// these food banks came back with no found donation points, flagging every
// one we hold as a discrepancy with a Delete button beside it.
//
// Django made this call (gfadmin/views.py:955-987) and appended the reply to
// the donation_points page text; WP 6.8 left it out as a disclosed
// simplification. Restored here the same way, except that the reply is parsed
// and laid out as name and address blocks rather than handed to the model as
// raw RSC wire format with opening hours and phone numbers in it.
//
// THE ACTION ID IS THE PLATFORM'S BUILD ARTEFACT, NOT AN API. Next.js derives
// it from the action's source file and export, so it changes whenever the
// platform moves or upgrades that code. Django's
// (b8d1dab7508947f9e5f96fd1d7ebdbeb402a31ac) had already gone stale and
// answers "400 Invalid Server Action request." -- and Django never noticed,
// because it pasted that sentence into the prompt and the model found nothing
// in it. So a reply that is not a result list is an ERROR here, carried on
// the result and shown on the check page, never quietly an empty list.
//
// The ID below was read off the donate-food page's JS chunks on 18 Nov 2026,
// after the platform's redeploy turned the previous one
// (781623cbf05ebf81aee85060224b1bdafb59f142a5) into "409 Server Action
// unavailable." It is only the first guess, though. When the platform refuses
// it, findFinderActionCandidates below reads the current one off the page the same
// way a person would, tries it, and keeps it for the rest of the isolate's
// life -- so a redeploy costs one slower check per isolate rather than every
// check failing until someone edits this line. Update it when the log says
// "the action is now ...", to save that slower check.
const DONATION_POINT_FINDER_ACTION = "781721fb2f5c816bce1d9cf2ecb431600818fe8c0a";

// The action ID this isolate last saw work. Module state on purpose: it is a
// fact about the platform's current build, the same for every food bank on it.
let finderAction = DONATION_POINT_FINDER_ACTION;

// For the tests, which each start from a fresh isolate's state.
export function resetDonationPointFinderAction(): void {
  finderAction = DONATION_POINT_FINDER_ACTION;
}

// FINDING THE ACTION ON THE PAGE. The donate-food page loads a couple of
// dozen /_next/static/chunks/*.js files (~2.7 MB). One of them declares each
// Server Action as
//   let h=(0,l.createServerReference)("<id>",l.callServer,void 0,l.findSourceMapURL,"default")
// and the finder's is the one whose variable is then called with the food
// bank's id and the coordinates: `await h(l.id,a,r,p)`. Minified names change
// with every build, so both patterns match names generically. A variable name
// can repeat in another module of the same chunk, and the chunk declares
// other actions (form submissions among them), so only a declaration followed
// by that call shape is a candidate, and a candidate counts only once it has
// actually answered a result list.
const SERVER_REFERENCE_RE = /([\w$]+)=\(0,[\w$]+\.createServerReference\)\("([0-9a-f]{40,})"/g;
const SCRIPT_SRC_RE = /<script[^>]*\ssrc="([^"]*\/_next\/static\/[^"]*\.js)"/g;
// Far more than the page loads; a ceiling so a page gone strange cannot make
// one check fan out into hundreds of requests.
const MAX_CHUNKS = 60;
const MAX_CANDIDATES = 3;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Action IDs in a chunk whose variable is called the way the finder is, in
// the order they appear.
export function finderActionCandidates(chunk: string): string[] {
  const ids: string[] = [];
  for (const [, name, id] of chunk.matchAll(SERVER_REFERENCE_RE)) {
    const call = new RegExp(`await ${escapeRegExp(name!)}\\([\\w$]+\\.id,[\\w$]+,[\\w$]+[,)]`);
    if (call.test(chunk) && !ids.includes(id!)) ids.push(id!);
  }
  return ids;
}

// The donate-food page's chunks, scanned for candidates, with the reason
// when there are none.
async function findFinderActionCandidates(pageUrl: string): Promise<{ ids: string[]; error: string | null }> {
  let html: string;
  try {
    const res = await fetchWithOneRetry(pageUrl, { headers: PAGE_HEADERS });
    if (res.status !== 200) return { ids: [], error: `its page answered ${res.status}` };
    html = await res.text();
  } catch (err) {
    return { ids: [], error: `its page could not be reached: ${err instanceof Error ? err.message : String(err)}` };
  }
  const srcs = [...new Set([...html.matchAll(SCRIPT_SRC_RE)].map((m) => new URL(m[1]!, pageUrl).href))].slice(0, MAX_CHUNKS);
  if (srcs.length === 0) return { ids: [], error: "its page loads no Next.js chunks" };
  const chunks = await Promise.all(
    srcs.map(async (src) => {
      try {
        const res = await fetchWithOneRetry(src, { headers: { "User-Agent": BOT_USER_AGENT } });
        return res.status === 200 ? await res.text() : "";
      } catch {
        return "";
      }
    }),
  );
  const ids = [...new Set(chunks.flatMap(finderActionCandidates))];
  return { ids, error: ids.length === 0 ? `none of the ${srcs.length} scripts its page loads declares it` : null };
}

// views.py:955's test, verbatim.
const DONATION_POINT_FINDER_PAGE = "foodbank.org.uk/support-us/donate-food";

// THE NETWORK ID BACKFILL, views.py:957-967. The finder needs the food bank's
// id on the platform, which we hold as network_id, and a food bank newly moved
// onto the platform has none. Every platform page carries it in the Next.js
// flight data the page pushes from inline <script>s, as JSON escaped inside a
// JS string -- hence the literal backslashes -- next to its "food we need"
// block. Django's pattern, verbatim; still matched on ely.foodbank.org.uk's
// homepage, donate-food and shopping list pages when ported.
const NETWORK_ID_RE = /\\"foodBank\\":\{\\"id\\":\\"([a-f0-9-]{36})\\"\}/;

// Django's search order. Food banks put the "food we need" block on different
// pages: Abergele has it on the shopping list, Stranraer only on its homepage.
const NETWORK_ID_PAGES = ["shopping_list", "homepage", "donation_points"];

export interface DonationPointFinderOutcome {
  // The page URL the action was POSTed to, with the query string the site's
  // own search puts there -- opened in a browser it shows the same list. Null
  // when the call was never made.
  url: string | null;
  count: number | null;
  error: string | null;
  // Set when the food bank had no network_id and this check found it on one
  // of its pages and saved it: the id, and the page it was read from.
  savedNetworkId: { id: string; url: string } | null;
}

interface FinderPoint {
  title?: string | null;
  address?: { addressLine1?: string | null; addressLine2?: string | null; locality?: string | null; postalCode?: string | null } | null;
}

// The reply is React Server Components wire format: one `<row id>:<json>`
// per line, the first row pointing at the second, which holds
// `{"results": [...], "pageInfo": ...}`. Called without the fourth `page`
// argument -- as the page's map view calls it -- the action answers every
// point at once rather than a page of them.
function parseFinderReply(body: string): FinderPoint[] | null {
  for (const line of body.split("\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    try {
      const row = JSON.parse(line.slice(colon + 1)) as { results?: unknown };
      if (row && Array.isArray(row.results)) return row.results as FinderPoint[];
    } catch {
      // Not every row is JSON (RSC text rows are `T<length>,<text>`).
    }
  }
  return null;
}

function finderPointText(point: FinderPoint): string {
  const a = point.address ?? {};
  return [point.title, a.addressLine1, a.addressLine2, a.locality, a.postalCode]
    .map((part) => (part ?? "").trim())
    .filter((part) => part !== "")
    .join("\n");
}

async function fetchDonationPointFinder(
  donationPointsUrl: string,
  networkId: string | null,
  latLng: string,
  postcode: string | null,
  savedNetworkId: DonationPointFinderOutcome["savedNetworkId"],
): Promise<{ outcome: DonationPointFinderOutcome; text: string | null; start: string | null; finish: string | null }> {
  // Neither held nor found on the pages the check read (a site that blocked
  // us, or a page layout without the "food we need" block). Told which field
  // to fill rather than a silent gap.
  if (!networkId) {
    return {
      outcome: { url: null, count: null, error: "No network id on this food bank, and none was found on its homepage, shopping list or donate-food page, so the foodbank.org.uk donation point finder was not asked. Set it on the edit form.", savedNetworkId },
      text: null,
      start: null,
      finish: null,
    };
  }
  const [lat, lng] = latLng.split(",").map((part) => part.trim());
  const url = `${donationPointsUrl}?lat=${encodeURIComponent(lat ?? "")}&lng=${encodeURIComponent(lng ?? "")}&address=${encodeURIComponent(postcode ?? "")}`;
  const fail = (error: string) => ({ outcome: { url, count: null, error, savedNetworkId }, text: null });

  // Headers and body as the page's own JS sends them: lat and lng are
  // strings because the browser reads them back out of its query string.
  const ask = async (action: string) => {
    const res = await fetchWithOneRetry(url, {
      method: "POST",
      headers: {
        "User-Agent": BOT_USER_AGENT,
        Accept: "text/x-component",
        "Content-Type": "text/plain;charset=UTF-8",
        "Next-Action": action,
      },
      body: JSON.stringify([networkId, lat, lng]),
    });
    const body = await res.text();
    return { status: res.status, body, points: res.status === 200 ? parseFinderReply(body) : null };
  };
  const unreachable = (err: unknown) => `The foodbank.org.uk donation point finder could not be reached: ${err instanceof Error ? err.message : String(err)}`;

  const start = pyNow();
  let reply: Awaited<ReturnType<typeof ask>>;
  try {
    reply = await ask(finderAction);
  } catch (err) {
    return { ...fail(unreachable(err)), start, finish: pyNow() };
  }

  // Next.js refuses an action ID its current build does not have -- "400
  // Invalid Server Action request." on older versions, "409 Server Action
  // unavailable." now; a 404 is taken the same way. Anything else (a block, an outage, a
  // 200 that is not a list) is not cured by a new ID, so is not worth the
  // page's 2.7 MB of chunks.
  let rediscovery: string | null = null;
  if (reply.points === null && [400, 404, 409].includes(reply.status)) {
    const refused = reply;
    const { ids, error } = await findFinderActionCandidates(donationPointsUrl);
    const fresh = ids.filter((id) => id !== finderAction).slice(0, MAX_CANDIDATES);
    rediscovery = error ?? (fresh.length === 0 ? "its page still declares the very ID that was refused" : null);
    for (const id of fresh) {
      try {
        const attempt = await ask(id);
        if (attempt.points !== null) {
          console.log(`foodbank-check: donation point finder action ${finderAction} was refused with ${refused.status}; the action is now ${id}, read off ${donationPointsUrl} -- update DONATION_POINT_FINDER_ACTION in packages/ai/src/foodbankCheck.ts`);
          finderAction = id;
          reply = attempt;
          break;
        }
      } catch (err) {
        return { ...fail(unreachable(err)), start, finish: pyNow() };
      }
    }
    if (reply.points === null) rediscovery ??= `${fresh.length === 1 ? "the one other action" : `the ${fresh.length} other actions`} its page calls the way it calls the finder did not answer a list either`;
  }
  const finish = pyNow();

  const points = reply.points;
  if (points === null) {
    const said = reply.body.trim().slice(0, 200);
    console.log(`foodbank-check: donation point finder ${url} returned ${reply.status}: ${said}`);
    const answered = `The foodbank.org.uk donation point finder answered ${reply.status}${said ? ` (${said})` : ""} instead of a list, so found donation points are missing from this check.`;
    return {
      ...fail(
        rediscovery === null
          ? answered
          : `${answered} That is how it refuses an action ID its site no longer has, and a current one could not be read off the donate-food page: ${rediscovery}. The page's JS has probably changed shape; see the comments by DONATION_POINT_FINDER_ACTION in packages/ai/src/foodbankCheck.ts.`,
      ),
      start,
      finish,
    };
  }

  const text = points.length > 0 ? `Donation points listed by the food bank's donation point finder...\n${points.map(finderPointText).join("\n\n")}` : "The food bank's donation point finder lists no donation points.";
  return { outcome: { url, count: points.length, error: null, savedNetworkId }, text, start, finish };
}

export interface FoodbankCheckResult {
  prompt: string;
  aiResponse: FoodbankCheckAiResponse;
  // `failure` is set only on a page that was not found, and says why.
  fetchedPages: { name: string; url: string; found: boolean; proxyField: string; failure?: string }[];
  detailChanges: Record<string, boolean>;
  ourLocations: { slug: string; name: string; address: string | null; postcode: string | null; discrepancy: boolean }[];
  foundLocations: { name: string; address: string; postcode: string; discrepancy: boolean }[];
  ourDonationPoints: { slug: string; name: string; address: string | null; postcode: string; discrepancy: boolean }[];
  foundDonationPoints: { name: string; address: string; postcode: string; discrepancy: boolean }[];
  // Null for a food bank not on the foodbank.org.uk platform.
  donationPointFinder: DonationPointFinderOutcome | null;
}

function normalisePostcode(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, "").toUpperCase();
}

// MATCHING A PLACE THE PAGES NAME BUT GIVE NO POSTCODE FOR, Dec 2026. Many
// food banks list donation points as shop names under a town heading
// ("Inverurie: Tesco, Morrisons, Poundland") and some list a delivery-only
// centre with no address at all. The model can only answer those with an
// empty postcode, and a postcode-only comparison then flagged every one of
// ours for deletion and every found one as new: Aberdeenshire North's check
// read all 23 of its donation points off the page and showed 23 Delete
// buttons beside 23 Add ones. So a found place with no postcode is matched on
// its words instead: it is the same place as one of ours when every word of
// its name and address is in that place's name and address. Apostrophes are
// dropped ("Morrison's" is "Morrisons") and "&" is "and". A bare "Tesco"
// matches every Tesco we hold, which is the right way to be wrong here: it
// only ever stops a Delete button from appearing, never adds one.
const PLACE_STOP_WORDS = new Set(["the", "and", "of"]);

function placeWords(...parts: (string | null | undefined)[]): string[] {
  return parts
    .join(" ")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['\u2018\u2019`]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !PLACE_STOP_WORDS.has(w));
}

interface ComparablePlace {
  name: string | null;
  address: string | null;
  postcode: string | null;
}

function placeNamesMatch(found: ComparablePlace, ours: ComparablePlace): boolean {
  const foundWords = placeWords(found.name, found.address);
  if (foundWords.length === 0) return false;
  const ourWords = new Set(placeWords(ours.name, ours.address));
  return foundWords.every((w) => ourWords.has(w));
}

// Same place on postcode when the found one has a postcode, on words when it
// has none. A blank postcode never matches a blank postcode: two places with
// no postcode are not the same place for that reason alone.
function samePlace(found: ComparablePlace, ours: ComparablePlace): boolean {
  const foundPostcode = normalisePostcode(found.postcode);
  if (foundPostcode) return foundPostcode === normalisePostcode(ours.postcode);
  return placeNamesMatch(found, ours);
}

// AI string nulls -- views.py:1182-1188 normalizes "none"/"null"/"nothing"
// (case-insensitive) to Python None before comparing.
function normaliseAiString(value: string | undefined): string {
  const v = (value ?? "").trim();
  return ["none", "null", "nothing"].includes(v.toLowerCase()) ? "" : v;
}

// gfadmin/views.py:1195 -- phone_number is the one detail field Django
// normalises before comparing: it strips spaces from BOTH sides (the model's
// save() strips them too, givefood/models/foodbank.py:649-650), so
// "01234 567890" held against "01234567890" found is not a change. Every
// other field in detail_changes is a plain string compare. All whitespace is
// stripped here rather than Django's literal spaces only, so the comparison
// agrees with the port's own write path (routes/admin/useAi.ts:41, which
// strips /\s+/ before storing).
function addressForCompare(value: string): string {
  return value
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join("\n");
}

function normaliseForCompare(field: string, value: string): string {
  return field === "phone_number" ? value.replace(/\s+/g, "") : value;
}

// Throws on failure rather than recording it. The caller decides what a
// failure looks like: the check page renders the message in a notification
// and keeps the rest of the page usable.
export async function runFoodbankCheck(
  session: Session,
  foodbankSlug: string,
  openRouterKey: string,
  options: { renderBlockedPage?: RenderBlockedPage } = {},
): Promise<FoodbankCheckResult> {
  const foodbank = await getFoodbankBySlug(session, foodbankSlug);
  if (!foodbank) throw new Error(`no such foodbank: ${foodbankSlug}`);

  // NARROW, not the unprojected `SELECT *` (github #52's closing observation,
  // fourth and last caller). Every read of these rows names its field --
  // `postcode` for the discrepancy sets, and slug/name/address/postcode for
  // `ourLocations` and the prompt's location list -- so boundary_geojson was
  // pure freight. The `...l` spreads further down are over aiResponse's rows,
  // not these. On canterbury that is 2,319,826 -> 19,532 bytes at unchanged
  // rows_read; this job runs per food bank, so it paid that on every check of
  // the 7 food banks that carry a boundary at all.
  const [locations, donationPoints] = await Promise.all([getLocationsByFoodbankIdNarrow(session, foodbank.id), getDonationPointsByFoodbankId(session, foodbank.id)]);

  // Django's 6th fetch, the foodbank.org.uk donation point finder
  // (views.py:955-987), is fetchDonationPointFinder above -- github #63 --
  // and its network_id backfill is NETWORK_ID_RE. proxyField matches WP 6.3's allowlisted proxy field names exactly
  // (lib/adminFormFields.ts's FOODBANK_FIELDS url-kind fields) -- the
  // check page's preview iframes go through that same proxy.
  const candidatePages: { name: string; url: string | null; proxyField: string }[] = [
    { name: "homepage", url: foodbank.url, proxyField: "url" },
    {
      name: "shopping_list",
      url: foodbank.shopping_list_url.includes("facebook.com") || foodbank.shopping_list_url.includes("bankthefood.org") ? null : foodbank.shopping_list_url,
      proxyField: "shopping_list_url",
    },
    { name: "locations", url: foodbank.locations_url, proxyField: "locations_url" },
    { name: "contacts", url: foodbank.contacts_url, proxyField: "contacts_url" },
    { name: "donation_points", url: foodbank.donation_points_url, proxyField: "donation_points_url" },
  ];

  // CONCURRENT, github #38. These were fetched one after another, each
  // followed by its own awaited INSERT -- so five sites and five D1 round
  // trips in series, on a path a reviewer is now watching. They are five
  // independent GETs to five URLs with nothing shared between them, so the
  // serialisation bought nothing; the timings recorded per page are still
  // that page's own.
  //
  // Five at once is polite enough. It is fewer than the six connections a
  // browser opens to a single host, these are usually spread across more than
  // one host anyway (the shopping list and donation points often sit
  // elsewhere), and it happens once per manual check rather than on a crawl
  // schedule -- unlike needcheck-render, whose max_batch_size of 5 exists
  // precisely to be gentle with food banks' own hosting.
  //
  // The donation point finder is a sixth request alongside them, which is
  // still no more than a browser would open. It needs nothing from the
  // donate-food page itself, so it does not wait for it -- unless the food
  // bank has no network_id, when it waits for the pages to find one.
  //
  // ONE REQUEST PER DISTINCT URL, as Django's fetch_page memoised by URL
  // (views.py:918-929). Many food banks' shopping list IS their donation
  // points page (every Trussell WordPress site's /give-help/donate-food/), and
  // fetching it twice at the same instant is exactly what bot protection
  // counts: Newark's two copies were both refused in Dec 2026. Each page still
  // gets its own entry below; the crawl history records the one request.
  const renderBlockedPage = options.renderBlockedPage ?? null;
  const reads = new Map<string, Promise<PageRead & { start: string; finish: string }>>();
  const readOnce = (url: string) => {
    let read = reads.get(url);
    if (!read) {
      read = (async () => {
        const start = pyNow();
        const result = await fetchPageBodyText(url, renderBlockedPage);
        return { ...result, start, finish: pyNow() };
      })();
      reads.set(url, read);
    }
    return read;
  };
  const pagesFetched = Promise.all(
    candidatePages.map(async (page) => {
      if (!page.url) return { page, text: null, networkId: null, failure: null, start: null, finish: null, firstForUrl: false };
      const firstForUrl = !reads.has(page.url);
      const read = await readOnce(page.url);
      return { page, ...read, firstForUrl };
    }),
  );
  const donationPointsUrl = foodbank.donation_points_url;
  const finderAsked = donationPointsUrl?.includes(DONATION_POINT_FINDER_PAGE)
    ? (async () => {
        if (foodbank.network_id) return fetchDonationPointFinder(donationPointsUrl, foodbank.network_id, foodbank.lat_lng, foodbank.postcode, null);
        // Read off the pages this check fetches anyway, so the backfill costs
        // no request of its own. Django fetched the shopping list for it even
        // when the check skipped it as Facebook or Bank the Food; neither is
        // ever a platform food bank's.
        const pages = await pagesFetched;
        const found = NETWORK_ID_PAGES.map((name) => pages.find((f) => f.page.name === name)).find((f) => f?.networkId);
        const saved = found ? { id: found.networkId!, url: found.page.url! } : null;
        return fetchDonationPointFinder(donationPointsUrl, saved?.id ?? null, foodbank.lat_lng, foodbank.postcode, saved);
      })()
    : null;
  const [fetched, finder] = await Promise.all([pagesFetched, finderAsked]);

  // gfadmin/views.py's CrawlItem bookkeeping -- crawl_type "check", no
  // crawl_set (matches Django: these check-crawls are never grouped into a
  // CrawlSet). ONE batch rather than one awaited INSERT per page: same rows,
  // one round trip. Skipped entirely when no page had a URL, so a food bank
  // with nothing to crawl does not pay for an empty batch. The finder's POST
  // gets a row of its own after the pages', as Django's did.
  const crawls: { start: string | null; finish: string | null; url: string | null }[] = fetched
    .filter((f) => f.start !== null && f.firstForUrl)
    .map((f) => ({ start: f.start, finish: f.finish, url: f.page.url }));
  if (finder?.start) crawls.push({ start: finder.start, finish: finder.finish, url: finder.outcome.url });
  const writes = crawls.map((crawl) =>
    session
      .prepare("INSERT INTO crawlitem (crawl_type, start, finish, foodbank_id, url) VALUES ('check', ?, ?, ?, ?)")
      .bind(crawl.start, crawl.finish, foodbank.id, crawl.url),
  );
  // The backfill's save, in the same round trip. Django's foodbank.save()
  // also bumped `modified`; this leaves it alone, because `modified` is the
  // public "Last updated" footer and no public page shows network_id (see
  // needAdmin.ts's recomputeFoodbankNeedFields for the same rule). Guarded so
  // an id typed on the edit form while the check ran is not overwritten.
  const savedNetworkId = finder?.outcome.savedNetworkId;
  if (savedNetworkId) {
    writes.push(
      session.prepare("UPDATE foodbank SET network_id = ? WHERE id = ? AND (network_id IS NULL OR network_id = '')").bind(savedNetworkId.id, foodbank.id),
    );
  }
  if (writes.length > 0) await session.batch(writes);

  // Promise.all preserves input order, so both of these stay in
  // candidatePages order -- which is the order the prompt lists the pages in
  // and the order the check page's preview tabs appear in.
  //
  // The finder's list goes under the donation_points page, after its text, as
  // views.py:984-986 put it -- and stands alone if the page itself could not
  // be read, since the list does not come from it.
  const pageTexts = fetched.map((f) => {
    if (f.page.name !== "donation_points" || !finder?.text) return { name: f.page.name, text: f.text };
    return { name: f.page.name, text: f.text === null ? finder.text : `${f.text}\n${finder.text}` };
  });
  // `f.start !== null` and NOT `f.page.url !== null`: a food bank whose
  // locations_url is the EMPTY STRING has a url that is falsy but not null,
  // and the fetch above skips it on the same `if (!page.url)` test Django
  // used. Filtering on null here kept those pages in the list as
  // `found: false` with a blank URL, which put a dead preview tab on the
  // check page. Both filters key off the timestamp instead, which exists only
  // when a fetch really happened.
  const fetchedPages: FoodbankCheckResult["fetchedPages"] = fetched
    .filter((f) => f.start !== null)
    .map((f) => ({
      name: f.page.name,
      url: f.page.url!,
      found: f.text !== null,
      proxyField: f.page.proxyField,
      ...(f.text === null && f.failure ? { failure: f.failure } : {}),
    }));

  const foodbankJson = JSON.stringify(
    {
      details: {
        name: foodbank.name,
        address: foodbank.address,
        postcode: foodbank.postcode,
        country: foodbank.country,
        phone_number: foodbank.phone_number,
        contact_email: foodbank.contact_email,
        network: foodbank.network,
        charity_number: foodbank.charity_number,
        facebook_page: foodbank.facebook_page,
        bankuet_slug: foodbank.bankuet_slug,
        rss_url: foodbank.rss_url,
        news_url: foodbank.news_url,
        donation_points_url: foodbank.donation_points_url,
        locations_url: foodbank.locations_url,
        contacts_url: foodbank.contacts_url,
      },
      locations: locations.map((l) => ({ name: l.name, address: l.address, postcode: l.postcode })),
      // OUR DONATION POINTS ARE NOT SHOWN TO THE MODEL, Dec 2026. Shown
      // Waveney's 75, it either copied all 75 back as "found" or, told the
      // finder lists none, answered none -- never the ~55 its donate-food
      // page names in plain text, most without a postcode. On 24 food banks'
      // real pages, Dover's 8 came back word for word though its pages name
      // none, and North Lakes' 50 though its pages name a handful. The
      // comparison below is ours to do, on postcode, so the model needs only
      // what the pages say.
    },
    null,
    2,
  );

  const prompt = buildCheckPrompt({ foodbankFullName: foodbank.name, foodbankJson, pages: pageTexts });

  // BUDGETS FOR A BROWSER TAB, NOT A QUEUE CONSUMER (github #38). ai.py's
  // were a 60 s sleep before the single retry and a 120 s per-attempt
  // timeout, fine on a queue and wrong now that a reviewer is watching.
  // Cloudflare's edge gives up on a response at around 100 s. 2 s and 25 s
  // keep the worst case (attempt, sleep, attempt) inside about 52 s.
  //
  // THE MODEL, Dec 2026: openai/gpt-5.6-luna through OpenRouter, reasoning
  // off. This was Gemini direct as "gemini-2.5-flash" (temperature 0,
  // thinking off), which Google shut on 1 Dec 2026 and silently served as
  // gemini-3.5-flash-lite. Benchmarked on 24 food banks' real pages, with a
  // stale phone number, a stale email, a made-up location and a missing real
  // location planted in what we send: Luna never echoed a planted value back
  // and dropped every made-up location; 3.5 Flash-Lite echoed 6 and kept 2;
  // 2.5 Flash-Lite echoed 8 and kept 6. It costs about half what 3.5
  // Flash-Lite did. No temperature: Luna takes none, and with
  // require_parameters a temperature would rule out every provider.
  const aiResponse = (await openRouterJsonCall({
    apiKey: openRouterKey,
    model: "openai/gpt-5.6-luna",
    prompt,
    responseSchema: FOODBANK_CHECK_RESPONSE_SCHEMA,
    reasoning: { effort: "none" },
    retryDelayMs: 2_000,
    timeoutMs: 25_000,
  })) as FoodbankCheckAiResponse;

  // gfadmin/views.py:1186-1188 -- Django rewrites check_result["details"]
  // IN PLACE with the nullish-normalised values, before both the
  // comparison and the render. That matters twice over: a field the model
  // answered "none" for shows as empty in the Found column, and check.html
  // suppresses its "Use" button on the same truthiness test, so the button
  // can never offer to write the literal string "none" into the field.
  for (const key of Object.keys(aiResponse.details) as (keyof typeof aiResponse.details)[]) {
    aiResponse.details[key] = normaliseAiString(aiResponse.details[key]);
  }

  // gfadmin/views.py:1195-1204 -- detail_changes is a plain inequality per
  // field over a FIXED key list, so "we hold a value the AI did not find"
  // IS a change and the row highlights, warning the reviewer that what we
  // hold may now be stale. The "Use" button is gated separately in the
  // template on the found value being non-empty (check.html:80 et seq,
  // `{% if detail_changes.x and check_result.details.x %}`) -- that test
  // belongs there, not folded in here. The key list is Django's dict keys
  // minus "address" (computed below); note Django has no `network` entry,
  // and iterating the AI response instead would silently skip any field
  // the model omitted from its JSON.
  const detailChanges: Record<string, boolean> = {};
  for (const field of CHECK_USE_AI_FIELDS) {
    const ours = ((foodbank as unknown as Record<string, string | null>)[field] ?? "").trim();
    const found = aiResponse.details[field] ?? "";
    detailChanges[field] = normaliseForCompare(field, ours) !== normaliseForCompare(field, found);
  }
  // gfadmin/views.py:1192-1194 -- "address" in Django's detail_changes is
  // address+postcode combined (joined by a newline) and compared as a
  // plain trimmed string, with none of phone_number's space stripping.
  // The nullish normalisation above already applies to both halves
  // (views.py:1186-1188 rewrites every key). Previously skipped here
  // entirely (never computed at all), which is why the Details table's
  // Address row never highlighted on a real change and postcode was
  // silently dropped from the comparison.
  //
  // LINE BREAKS ARE NORMALISED, Dec 2026. Our addresses are stored with
  // "\r\n" (Django's textarea) and models answer with "\n". Gemini happened
  // to copy the "\r\n" back from the JSON we send it, so a plain comparison
  // worked; GPT-5.6 Luna writes "\n", and every unchanged address lit up.
  // Each line is also trimmed and blank lines dropped, which no reader of
  // the page can see either. Words, spelling and the postcode's own spacing
  // still count.
  const oursAddress = addressForCompare(`${foodbank.address ?? ""}\n${foodbank.postcode ?? ""}`);
  const foundAddress = addressForCompare(`${aiResponse.details.address ?? ""}\n${aiResponse.details.postcode ?? ""}`);
  detailChanges.address = oursAddress !== foundAddress;

  // Django also excludes the delivery-address postcode from this set;
  // this D1 schema has no separate `delivery_postcode` column to
  // compare against (only free-text `delivery_address`), so that half
  // is dropped here rather than parsed unreliably out of prose.
  const ourAddressPostcode = normalisePostcode(foodbank.postcode);
  const foundIn = (list: ComparablePlace[], ours: ComparablePlace) => list.some((f) => samePlace(f, ours));
  const oursIn = (list: ComparablePlace[], found: ComparablePlace) => list.some((o) => samePlace(found, o));

  const result: FoodbankCheckResult = {
    prompt,
    aiResponse,
    fetchedPages,
    detailChanges,
    ourLocations: locations.map((l) => ({ slug: l.slug, name: l.name, address: l.address, postcode: l.postcode, discrepancy: !foundIn(aiResponse.locations, l) })),
    // A found location matching the food bank's own address is on postcode
    // only: on words, a found "Inverurie" would be cleared by an address in
    // Inverurie.
    foundLocations: aiResponse.locations.map((l) => ({
      ...l,
      discrepancy: !oursIn(locations, l) && !(ourAddressPostcode !== "" && normalisePostcode(l.postcode) === ourAddressPostcode),
    })),
    ourDonationPoints: donationPoints.map((d) => ({ slug: d.slug, name: d.name, address: d.address, postcode: d.postcode, discrepancy: !foundIn(aiResponse.donation_points, d) })),
    // gfadmin/views.py:1176-1180 -- the donation-points loop's second
    // exclusion set is foodbank_json["locations"] (our locations), NOT the
    // food bank's own address: that is the locations loop's rule at
    // views.py:1173. Getting these the same way round badges a found
    // donation point sitting at one of our existing locations as "new" with
    // an Add button -- a duplicate waiting to be created -- and suppresses
    // one at the food bank's own postcode.
    foundDonationPoints: aiResponse.donation_points.map((d) => ({
      ...d,
      discrepancy: !oursIn(donationPoints, d) && !oursIn(locations, d),
    })),
    donationPointFinder: finder?.outcome ?? null,
  };

  return result;
}
