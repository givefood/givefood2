import type { Context, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import type { AppEnv } from "../types";

// Port of givefood/middleware.py's GeoJSONPreload. Runs after routing (it
// wraps `next()`), and reads the template of the page route that answered
// -- the equivalent of Django's `resolve(request.path).url_name`.
// Route templates below must stay in sync with routes/wfbn.ts as that file
// is built out; this middleware is inert (adds no header) for any route it
// does not recognise, which is the same fail-open behaviour as the Django
// original's try/except around resolve().
export const geoJsonPreload: MiddlewareHandler<AppEnv> = async (c, next) => {
  const ownIndex = c.req.routeIndex;
  await next();

  if (c.res.status !== 200 || !(c.res.headers.get("Content-Type") ?? "").includes("text/html")) {
    return;
  }

  // THE LOCALE PREFIX IS STRIPPED BEFORE MATCHING AND PUT BACK AFTER (github
  // #30). index.ts registers every page twice -- once bare and once per
  // locale, `app.get("/" + locale + "/needs/at/:slug/", ...)` -- so a Welsh
  // request matches the route template "/cy/needs/at/:slug/", which equalled
  // none of the literals below. Every /cy/, /ga/ and /gd/ page therefore lost
  // the preload on all six map pages, worst on /cy/needs/ where the payload
  // is the ~8,800-feature all-food-banks geo.json. Django loses nothing:
  // LocaleMiddleware sits outside GeoJSONPreload, so `resolve()` has already
  // stripped the i18n prefix by the time the header is built, and `reverse()`
  // puts it back.
  //
  // TAKEN FROM `lang`, NOT FROM A SECOND LIST OF LOCALES. resolveLanguage
  // (registered immediately before this middleware) has already decided the
  // language from the same @givefood/templates LOCALES that index.ts's
  // registration loop uses; reading its answer means a fifth language needs
  // no edit here. Defaulting to "en" covers a caller that mounts this
  // middleware without resolveLanguage in front of it -- which the test suite
  // does, and which must keep behaving like an unprefixed request.
  const lang = c.get("lang") ?? "en";
  const prefix = lang === "en" ? "" : `/${lang}`;
  const page = answeringRoute(c, ownIndex);
  if (page === null) return;
  const matched = page.path;
  const routePath = prefix && matched.startsWith(`${prefix}/`) ? matched.slice(prefix.length) : matched;
  const slugParam = (): string | undefined => {
    const restore = c.req.routeIndex;
    c.req.routeIndex = page.index;
    try {
      return c.req.param("slug");
    } finally {
      c.req.routeIndex = restore;
    }
  };
  let geojsonUrl: string | null = null;

  if (routePath === "/needs/") {
    geojsonUrl = "/needs/geo.json";
  } else if (
    routePath === "/needs/at/:slug/" ||
    routePath === "/needs/at/:slug/locations/" ||
    routePath === "/needs/at/:slug/donationpoints/" ||
    routePath === "/needs/at/:slug/:locslug/"
  ) {
    const slug = slugParam();
    if (slug) geojsonUrl = `/needs/at/${slug}/geo.json`;
  } else if (routePath === "/needs/at/:slug/nearby/") {
    geojsonUrl = "/needs/geo.json";
    // `/needs/in/constituency/:slug/`, WITH the prefix (github #29). This
    // literal was the only one of the five missing `/needs`, so the branch
    // below could never be entered: index.ts registers the page at
    // `/needs/in/constituency/:slug/` and nothing in workers/ is registered
    // at `/in/constituency/...` at all. ~650 constituency pages therefore
    // sent no Link header, where Django's middleware.py:135 sends one --
    // and PLAN.md's own G3 acceptance criterion lists `constituency` among
    // the seven route names this must cover.
  } else if (routePath === "/needs/in/constituency/:slug/") {
    const slug = slugParam();
    if (slug) geojsonUrl = `/needs/in/constituency/${slug}/geo.json`;
  }

  if (geojsonUrl) {
    // Prefixed back on, matching what the PAGE actually fetches: routes/wfbn's
    // handlers build map_config.geojson with urlForLocale(), so a Welsh page
    // requests /cy/needs/at/x/geo.json. Preloading the unprefixed URL would be
    // worse than preloading nothing -- a wasted request that also warms a
    // cache entry the page never reads.
    c.res.headers.set("Link", `<${prefix}${geojsonUrl}>; rel=preload; as=fetch; crossorigin=anonymous`);
  }
};

// WHICH ROUTE ANSWERED (Hono 5). Hono 4 left `c.req.routeIndex` on the last
// route it dispatched, so after `await next()` this middleware could read
// `c.req.routePath` and `c.req.param()` and see the PAGE's template and
// params. Hono 5 restores routeIndex when each `next()` settles, so both now
// report this middleware's own "/*" registration and every preload would
// vanish. The matched list itself is unchanged, so the page is recovered from
// it: the first route after this middleware that was registered for a method
// (app.get), skipping app.use() middleware and app.all() routes, which Hono
// records as "ALL". None of the page routes this file knows about call
// `next()`, so the first such route is the one that responded -- the same
// route Hono 4's routeIndex pointed at.
function answeringRoute(c: Context<AppEnv>, ownIndex: number): { path: string; index: number } | null {
  const routes = matchedRoutes(c);
  for (let i = ownIndex + 1; i < routes.length; i++) {
    const route = routes[i];
    if (route && route.method !== "ALL") return { path: route.path, index: i };
  }
  return null;
}
