import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../types";
import { sendServerEvent } from "../lib/fivebar";

// TEMPORARY (Dec 2026): fivebar's pairing measurement. Remove this file, its
// test and its app.use() in index.ts once the measurement has ended.
//
// fivebar is weighing letting a site send its pageviews from its own server
// as well as through tally.js, and pairing the two without a per-view id (so
// pages stay cacheable): by the visitor hash both get from the address and
// user agent, the path, and a few seconds. To find out how often that works
// on real visitors, this sends fivebar a "Pair probe" custom event for every
// page this Worker renders for a browser, with the visitor's address and user
// agent, which fivebar hashes exactly as it hashes the page's own tally.js
// beacon. fivebar's mother pairs the two in memory and logs counts only; the
// probe is never counted on givefood.org.uk's dashboard (fivebar/mother#14).
//
// Only cache misses reach here: Workers Cache serves a hit without running
// the Worker (wrangler.jsonc "cache"), so those views send nothing.
//
// OFF UNLESS SWITCHED ON. Nothing is sent unless FIVEBAR_PAIR_PROBE is "on"
// (`wrangler secret put FIVEBAR_PAIR_PROBE`, so it can be switched without a
// deploy) and FIVEBAR_TOKEN is set (lib/fivebar.ts). Switch it on only once
// fivebar's mother is watching givefood.org.uk, or the probes would be
// counted as a goal. Sent from waitUntil after the response, like the MCP
// server's tool calls, so it never slows a page.

const PROBE = "Pair probe";

// The system, read from the user agent as coarsely as the report needs.
export function osOf(ua: string): string {
  if (/iPhone|iPod/.test(ua)) return "ios";
  if (ua.includes("iPad")) return "ipados";
  if (ua.includes("Android")) return "android";
  if (ua.includes("Windows")) return "windows";
  if (ua.includes("Macintosh")) return "macos"; // and iPads asking for desktop sites
  if (ua.includes("CrOS")) return "chromeos";
  if (ua.includes("Linux")) return "linux";
  return "other";
}

// A page a browser navigated to and will run tally.js on: not a prefetch or
// prerender it may never show, a script's fetch, or a non-browser.
export function isBrowserPageLoad(req: Request, res: Response): boolean {
  const h = req.headers;
  return (
    req.method === "GET" &&
    res.status === 200 &&
    (res.headers.get("Content-Type") ?? "").startsWith("text/html") &&
    h.get("Sec-Fetch-Mode") === "navigate" &&
    h.get("Sec-Fetch-Dest") === "document" &&
    !h.has("Sec-Purpose") &&
    !h.has("Purpose") &&
    (h.get("User-Agent") ?? "").includes("Mozilla/")
  );
}

export const fivebarPairProbe: MiddlewareHandler<AppEnv> = async (c, next) => {
  // The path as the browser asked for it, which is what tally.js sends as
  // location.pathname, before any middleware rewrites the request.
  const path = new URL(c.req.url).pathname;
  await next();
  const token = c.env.FIVEBAR_TOKEN;
  const on = (c.env as { FIVEBAR_PAIR_PROBE?: string }).FIVEBAR_PAIR_PROBE === "on";
  const ip = c.req.header("CF-Connecting-IP");
  if (!on || !token || !ip || !isBrowserPageLoad(c.req.raw, c.res)) return;
  // Not capped as the MCP server's is: it must be the very user agent the
  // beacon is hashed with, and a browser's is never huge.
  const ua = c.req.header("User-Agent") ?? "";
  c.executionCtx.waitUntil(
    sendServerEvent(token, {
      name: path,
      event: PROBE,
      ip,
      user_agent: ua,
      data: { os: osOf(ua), ip: ip.includes(":") ? "v6" : "v4" },
    }),
  );
};
