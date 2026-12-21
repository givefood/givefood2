import type { Context } from "hono";
import { getFoodbankBySlug } from "@givefood/db";
import type { AppEnv } from "../../types";
import { dbSession } from "../../lib/session";
import { createPageRenderer } from "../../lib/renderPage";

// gfadmin/views.py:3326 proxy() -- WP 6.3 (PLAN.md §10.2.7): Django's
// version is an unrestricted SSRF (any `?url=` is fetched server-side with
// no validation at all) that stayed unfixed only because it's load-bearing
// -- four templates (need.html, form.html, check.html, discrepancy.html)
// iframe it so a reviewer sees the live source page beside the extracted
// shopping list. Fixed here rather than ported: the caller names which
// food bank AND which of that food bank's 5 known URL fields to preview,
// never a raw URL Django would trust blindly. The actual URL value is
// resolved fresh from D1 on every request -- not cached, not trusted from
// the querystring -- so PROXYABLE_FIELDS is the entire attack surface, and
// it only admits the 5 fields PLAN.md's own acceptance criterion names.
const PROXYABLE_FIELDS = ["url", "shopping_list_url", "locations_url", "contacts_url", "donation_points_url"] as const;
type ProxyableField = (typeof PROXYABLE_FIELDS)[number];

function isProxyableField(value: string | undefined): value is ProxyableField {
  return !!value && (PROXYABLE_FIELDS as readonly string[]).includes(value);
}

function safeOrigin(value: string): string | null {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : null;
  } catch {
    return null;
  }
}

const BOT_USER_AGENT = "Mozilla/5.0 (compatible; GiveFoodBot/1.0; +https://www.givefood.org.uk/bot/)";

// Django's proxy is a bare `requests.get(url, headers={"User-Agent": BOT_USER_AGENT})`
// (views.py:3329-3332). `requests` also sends Accept, Accept-Encoding and
// Accept-Language by default; a Workers `fetch` with an explicit headers object
// sends close to nothing else, and several food bank sites sit behind bot
// protection that scores a request with a bot UA and no Accept header as
// automated. Sending what a normal client sends costs nothing and removes one
// reason to be blocked -- verified by hand against faversham.foodbank.org.uk
// (WP Engine behind Cloudflare), which serves every header combination fine
// from an ordinary IP but intermittently 403s the Worker.
const PREVIEW_HEADERS: Record<string, string> = {
  "User-Agent": BOT_USER_AGENT,
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-GB,en;q=0.9",
};

// One retry on the two statuses that mean "a bot filter turned us away this
// time" rather than "this URL is wrong". They are genuinely transient: the same
// URL that 403s here serves fine seconds later. Anything else (404, 500) is
// reported on the first attempt -- retrying those just doubles the wait.
const RETRYABLE = new Set([403, 429]);

async function fetchPreview(url: string): Promise<Response> {
  const res = await fetch(url, { headers: PREVIEW_HEADERS, signal: AbortSignal.timeout(20_000) });
  if (!RETRYABLE.has(res.status)) return res;
  await new Promise((resolve) => setTimeout(resolve, 750));
  return fetch(url, { headers: PREVIEW_HEADERS, signal: AbortSignal.timeout(20_000) });
}

// "You should check the URL" is Django's wording and it is actively misleading
// for a 403: the URL is correct, the SITE refused us, and an admin who follows
// that advice goes looking for a fault that is not there. Say what actually
// happened, and for the blocked case point at the one thing that does help --
// opening the page directly, outside the proxy.
function previewFailureMessage(url: string, status: number): string {
  if (status === 403 || status === 429) {
    return `${url} refused this request (HTTP ${status}). The URL looks fine -- the site's bot protection blocked the preview. Open it directly in a new tab instead; this often works again on a later attempt.`;
  }
  if (status === 404) return `${url} returned 404. You should check the URL`;
  return `${url} returned ${status}. That is the site erroring, not necessarily a bad URL -- try opening it directly.`;
}

// GET /admin/proxy/?foodbank=<slug>&field=<one of PROXYABLE_FIELDS>&target=<absolute url, optional>
//
// `target` supports Django's original in-iframe-navigation UX (clicking a
// link inside the preview should stay inside the iframe): it's only ever
// honoured when its origin matches the already-resolved field URL's own
// origin, so a food bank's own site can't use a planted link to pivot this
// proxy at a third-party origin -- the allowlist is the field URL's origin,
// not "whatever target the client sends".
export async function adminProxy(c: Context<AppEnv>): Promise<Response> {
  const slug = c.req.query("foodbank");
  const field = c.req.query("field");
  if (!slug || !isProxyableField(field)) return c.text("Bad request", 400);

  const foodbank = await getFoodbankBySlug(dbSession(c), slug);
  if (!foodbank) return c.notFound();

  const fieldUrl = foodbank[field];
  const fieldOrigin = fieldUrl ? safeOrigin(fieldUrl) : null;
  if (!fieldUrl || !fieldOrigin) return c.text("No usable URL set for this field", 404);

  const requestedTarget = c.req.query("target");
  let targetUrl = fieldUrl;
  if (requestedTarget) {
    if (safeOrigin(requestedTarget) !== fieldOrigin) return c.text("URL not allowed", 403);
    targetUrl = requestedTarget;
  }

  let res: Response;
  try {
    res = await fetchPreview(targetUrl);
  } catch {
    return c.text(`${targetUrl} could not be reached. You should check the URL`, 502);
  }
  if (RETRYABLE.has(res.status)) {
    // Refused twice by the site's bot protection: show the page as a real
    // browser loads it instead (lib/renderPage.ts), so the check page's
    // preview matches what the check itself read.
    const renderer = createPageRenderer(c.env.BROWSER);
    const rendered = await renderer.render(targetUrl);
    c.executionCtx.waitUntil(renderer.close());
    if (rendered === null) return c.text(previewFailureMessage(targetUrl, res.status), 502);
    res = new Response(rendered, { headers: { "Content-Type": "text/html; charset=utf-8" } });
  } else if (res.status !== 200) {
    return c.text(previewFailureMessage(targetUrl, res.status), 502);
  }
  if (!(res.headers.get("Content-Type") ?? "").includes("html")) return sandboxed(res); // e.g. a PDF shopping list -- nothing to rewrite

  const proxyOrigin = new URL(c.req.url).origin;
  const rewriter = new HTMLRewriter().on("a[href]", {
    element(el) {
      const href = el.getAttribute("href");
      if (!href) return;
      let absolute: string;
      try {
        absolute = new URL(href, targetUrl).toString();
      } catch {
        return;
      }
      if (safeOrigin(absolute) === fieldOrigin) {
        // Same domain -- rewrite through the proxy so navigation stays inside the iframe, matching Django's own behaviour.
        el.setAttribute(
          "href",
          `${proxyOrigin}/admin/proxy/?foodbank=${encodeURIComponent(slug)}&field=${field}&target=${encodeURIComponent(absolute)}`,
        );
        el.removeAttribute("target");
      } else {
        el.setAttribute("href", absolute);
        el.setAttribute("target", "_blank");
      }
    },
  });
  return sandboxed(rewriter.transform(res));
}

// THE PREVIEW IS SOMEONE ELSE'S PAGE SERVED FROM THE ADMIN'S OWN ORIGIN, so
// without this any script on a food bank's site -- its own, an ad tag, or a
// compromised plugin -- would run as www.givefood.org.uk inside the admin:
// able to read admin pages and their CSRF tokens and post to admin forms. A CSP sandbox without
// allow-same-origin gives the document an opaque origin instead, so it can
// still run its scripts and lay itself out, but it is no longer the admin to
// anything it talks to. Links that open a new tab still work.
//
// The one exception is a PDF or a raster image (a PDF shopping list is
// common): neither can run script as the page's origin, and Chrome will not
// show a PDF in a sandboxed document at all. Those go out with nosniff, so a
// page labelled as a PDF is never sniffed into HTML and run unsandboxed.
// Everything else, SVG and XML included, is sandboxed.
export const PROXY_SANDBOX = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox";
//
// The upstream Content-Type is never passed through on that path: a browser
// splits the header on commas and takes the last type, so
// "application/pdf;x=1,text/html" (or two Content-Type headers, which
// Headers.get joins with a comma) would be HTML to the browser. Any comma
// refuses the exemption, and the response goes out labelled with the one
// type matched here and nothing else.
const INERT_TYPE = /^\s*(application\/pdf|image\/(?:png|jpeg|gif|webp|avif))\s*(;|$)/i;

export function inertPreviewType(contentType: string | null): string | null {
  if (!contentType || contentType.includes(",")) return null;
  return INERT_TYPE.exec(contentType)?.[1]?.toLowerCase() ?? null;
}

function sandboxed(res: Response): Response {
  const out = new Response(res.body, res);
  const inert = inertPreviewType(res.headers.get("Content-Type"));
  if (inert) {
    out.headers.set("Content-Type", inert);
    out.headers.delete("Content-Security-Policy");
    out.headers.set("X-Content-Type-Options", "nosniff");
  } else {
    out.headers.set("Content-Security-Policy", PROXY_SANDBOX);
  }
  return out;
}
