import type { Context } from "hono";
import type { AppEnv } from "../types";
import { sendServerEvent } from "../lib/fivebar";

// POST /app/view/ -- a screen view from the iPhone or Android app, sent on to
// fivebar as a server event (lib/fivebar.ts, https://fiveb.ar/docs/server-events).
// New on Cloudflare, not a Django port.
//
// WHY THE APPS GO THROUGH HERE. fivebar's events take a token, and one built
// into an app can be read out of it. Sent from here, the token stays a Worker
// secret. It also gives fivebar the phone's IP address, for the country and
// city, which an app can't know itself: only the server it talks to sees it.
//
// WHAT THE APPS SEND (spec/api.md in givefood/apps, "Other endpoints on the
// site", and Screen views in its wireframes README). A form body:
//   platform     ios or android: which fivebar site counts it
//   path         the page the view counts as, such as /needs/at/camden/, from
//                spec/fixtures/screen-views.json: the givefood.org.uk path the
//                screen mirrors, so the apps' Top pages read like the website's
//   screen       the screen's ID in the spec, such as FOODBANK-1
//   visitor      a random UUID the phone makes new each day: fivebar makes its
//                visitor code from it in place of the IP address and user
//                agent, so a phone is one visitor a day, as a browser is, and
//                everyone behind one mobile network address isn't one visitor
//   app_version  as /needs/mobsub/ has it
//   item         SEARCH-5 only: the category, as /api/2/items/ spells it
// No device ID, no location, nothing typed. Every field is checked against a
// narrow shape, so nothing else can be passed through to fivebar, and a bad
// one is a 400 with an empty body, as /needs/mobsub/ answers.
//
// OPTIONAL, AND OFF UNTIL CONFIGURED, as the MCP server's events are: with no
// FIVEBAR_APPS_TOKEN secret the view is checked and answered but not sent.
// The token is made in fivebar for ios.givefood.org.uk and
// android.givefood.org.uk only, "Send events" ticked and "Read stats" not.
//
// NEVER IN THE WAY. The answer is a 204 straight away; the event goes from
// waitUntil, and sendServerEvent swallows every failure. The apps never retry.

const SITES: Record<string, string> = {
  ios: "ios.givefood.org.uk",
  android: "android.givefood.org.uk",
};

// "/", or slugs of lowercase letters, digits and hyphens, each followed by a
// slash. No query, no fragment, no capitals: nothing a person typed.
const PATH = /^\/(?:[a-z0-9-]+\/)*$/;
const SCREEN = /^[A-Z]+(?:-[A-Z0-9]+)*$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// "2.0 (29)" on iOS, "2.0 (29)" or "2026-12-01" on Android.
const VERSION = /^[0-9A-Za-z.() -]{1,40}$/;
// /api/2/items/ categories: "Baby Food", "Tinned Fruit & Veg".
const ITEM = /^[A-Za-z0-9&',() -]{1,60}$/;

function field(value: string | File | (string | File)[] | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

export async function appView(c: Context<AppEnv>): Promise<Response> {
  const body = await c.req.parseBody();
  const site = SITES[field(body.platform)];
  const path = field(body.path);
  const screen = field(body.screen);
  const visitor = field(body.visitor).toLowerCase();
  const appVersion = field(body.app_version);
  const item = field(body.item);

  const valid =
    site !== undefined &&
    path.length <= 512 &&
    PATH.test(path) &&
    screen.length <= 32 &&
    SCREEN.test(screen) &&
    UUID.test(visitor) &&
    (appVersion === "" || VERSION.test(appVersion)) &&
    (item === "" || ITEM.test(item));
  if (!valid) return new Response("", { status: 400 });

  const token = c.env.FIVEBAR_APPS_TOKEN;
  if (token) {
    const props: Record<string, string> = { screen };
    if (appVersion) props.app_version = appVersion;
    if (item) props.item = item;
    const ip = c.req.header("CF-Connecting-IP");
    // Capped, as the MCP server's: it is the caller's own text.
    const userAgent = c.req.header("User-Agent")?.slice(0, 512);
    c.executionCtx.waitUntil(
      sendServerEvent(
        token,
        {
          name: path,
          props,
          id: visitor,
          ...(ip ? { ip } : {}),
          ...(userAgent ? { user_agent: userAgent } : {}),
        },
        site,
      ),
    );
  }
  return c.body(null, 204);
}
