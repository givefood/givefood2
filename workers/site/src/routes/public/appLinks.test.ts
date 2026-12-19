import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import app from "../../index";
import type { AppEnv } from "../../types";
import {
  ANDROID_PACKAGE,
  ANDROID_SHA256_CERT_FINGERPRINTS,
  APPLE_APP_SITE_ASSOCIATION,
  IOS_APP_ID,
  assetLinksStatements,
  iosAppClaims,
  makeAssetLinks,
} from "./appLinks";

// routes/public/appLinks.ts -- the iOS Universal Links and Android App Links
// verification files (givefood/givefood2#91).
//
// WHY THIS FILE EXISTS. Nobody looks at either file, and both OSes fail
// silently: a wrong team ID, a 301, a text/html Content-Type or a rule in the
// wrong order just means links open in the browser instead of the app (or,
// worse, the app is handed pages it has no screen for, such as news/, which
// it opens in an in-app browser that hands it straight back).
// So this file pins:
//
//   * the serving contract both OSes enforce (200, application/json, no
//     redirect, no slash appended);
//   * the documents themselves, transcribed from the issue rather than from
//     the module, so a transcription slip in the module shows up here;
//   * WHAT THE RULES ACTUALLY CLAIM, by running every route the real router
//     registers through a model of each platform's matcher (rules in order,
//     first match wins, `*` = any run of characters including "/", `?` = one
//     character) and comparing the claimed routes with an explicit list.
//     That last part is the one that keeps working as the site grows: a new
//     route under /needs/at/{slug}/ (say a .csv export) is claimed by the
//     broad /needs/at/* rule unless an exclusion covers it, and this test
//     names it.
//
// The real production app is used for the HTTP tests, so route registration,
// securityHeaders, cacheTag, pageCacheControl and app.notFound()'s
// APPEND_SLASH are the genuine articles. Neither handler touches a binding.

const ORIGIN = "https://www.givefood.org.uk";
const execCtx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as unknown as ExecutionContext;
const env = { SITE_DOMAIN: ORIGIN } as unknown as AppEnv["Bindings"];

const get = async (path: string, init?: RequestInit): Promise<Response> =>
  app.fetch(new Request(`${ORIGIN}${path}`, init), env, execCtx);

const AASA = "/.well-known/apple-app-site-association";
const ASSETLINKS = "/.well-known/assetlinks.json";

// ===========================================================================
// The documents, transcribed from givefood/givefood2#91
// ===========================================================================

// The issue's apple-app-site-association, plus one rule it did not have:
// "/??/needs/at/place/*". The unprefixed /needs/at/place/* was already
// excluded; without the prefixed twin, /cy/needs/at/place/x/y/ (a registered
// 404) would be claimed and the app asked to open a food bank called "place".
const ISSUE_EXCLUSIONS = [
  { "/": "*.json", exclude: true },
  { "/": "*.xml", exclude: true },
  { "/": "*.png", exclude: true },
  { "/": "*.jpg", exclude: true },
  { "/": "/needs/at/place/*", exclude: true },
  { "/": "/needs/at/*/news/", exclude: true },
  { "/": "/needs/at/*/updates/*", exclude: true },
  { "/": "/needs/at/*/hit/", exclude: true },
  { "/": "/needs/at/*/screenshots/*", exclude: true },
  { "/": "/??/needs/at/place/*", exclude: true }, // added, see above
  { "/": "/??/needs/at/*/news/", exclude: true },
  { "/": "/??/needs/at/*/updates/*", exclude: true },
];

const ISSUE_AASA = {
  applinks: {
    details: [
      {
        appIDs: ["P3BKPR3868.uk.org.givefood.ios"],
        components: [
          ...ISSUE_EXCLUSIONS,
          { "/": "/" },
          { "/": "/needs/" },
          { "/": "/needs/at/*" },
          { "/": "/cy/" }, { "/": "/ga/" }, { "/": "/gd/" },
          { "/": "/cy/needs/" }, { "/": "/ga/needs/" }, { "/": "/gd/needs/" },
          { "/": "/cy/needs/at/*" }, { "/": "/ga/needs/at/*" }, { "/": "/gd/needs/at/*" },
        ],
      },
    ],
  },
};

// The issue's assetlinks.json, with the same added rule as above and also
// "/needs/at/place/*", which the issue's Android list lacked (its iOS list
// had it). Both sit inside the manifest's /needs/at/ prefix, so without them
// Android 15+ would claim the "place" URLs that iOS does not.
const FINGERPRINT = "AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89";
const ISSUE_ASSETLINKS = (fingerprints: string[]) => [
  {
    relation: ["delegate_permission/common.handle_all_urls"],
    target: {
      namespace: "android_app",
      package_name: "uk.org.givefood.android",
      sha256_cert_fingerprints: fingerprints,
    },
    relation_extensions: {
      "delegate_permission/common.handle_all_urls": {
        dynamic_app_link_components: [...ISSUE_EXCLUSIONS, { "/": "*" }],
      },
    },
  },
];

describe("the documents", () => {
  it("apple-app-site-association is the issue's document, rule for rule and in order", () => {
    // toStrictEqual, so order, extra keys and an `exclude: false` all count.
    // Order is the whole semantics here: iOS stops at the first matching
    // rule, so the same rules with /needs/at/* moved to the top would claim
    // news/.
    expect(APPLE_APP_SITE_ASSOCIATION).toStrictEqual(ISSUE_AASA);
    expect(IOS_APP_ID).toBe("P3BKPR3868.uk.org.givefood.ios");
  });

  it("assetlinks.json is the issue's document, with the fingerprints it is given", () => {
    expect(assetLinksStatements([FINGERPRINT])).toStrictEqual(ISSUE_ASSETLINKS([FINGERPRINT]));
    expect(ANDROID_PACKAGE).toBe("uk.org.givefood.android");
  });

  it("every configured Android fingerprint is a SHA-256 in the Play Console's format", () => {
    // 32 upper-case hex pairs joined by colons. Pasting the SHA-1 (20 pairs)
    // from the same Play Console page is the easy mistake, and Android just
    // fails verification without saying why.
    for (const fp of ANDROID_SHA256_CERT_FINGERPRINTS) {
      expect(fp).toMatch(/^[0-9A-F]{2}(?::[0-9A-F]{2}){31}$/);
    }
    expect(new Set(ANDROID_SHA256_CERT_FINGERPRINTS).size).toBe(ANDROID_SHA256_CERT_FINGERPRINTS.length);
  });
});

// ===========================================================================
// Serving
// ===========================================================================

describe("serving apple-app-site-association", () => {
  it("is a 200 application/json at the exact .well-known path, with no redirect", async () => {
    const res = await get(AASA, { redirect: "manual" });

    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    // Exactly application/json: Apple's CDN rejects anything else.
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(await res.json()).toStrictEqual(ISSUE_AASA);
  });

  it("answers HEAD too", async () => {
    const res = await get(AASA, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
  });

  it("is never sent to the slashed URL by APPEND_SLASH, and the slashed URL is not a second copy", async () => {
    // The registration is slashless, so app.notFound() never runs for the
    // real path. The slashed spelling must 404 rather than 301 back, and must
    // not serve the document either.
    const res = await get(`${AASA}/`, { redirect: "manual" });
    expect(res.status).toBe(404);
    expect(res.headers.get("Location")).toBeNull();
  });

  it.each(["/apple-app-site-association", "/.well-known/apple-app-site-association.json", "/cy/.well-known/apple-app-site-association"])(
    "is not served at %s",
    async (path) => {
      // Apple reads only the .well-known path (the root location is legacy),
      // and a .json suffix is explicitly not looked for. No locale copy:
      // like security.txt, it is outside i18n_patterns.
      expect((await get(path)).status).toBe(404);
    },
  );
});

describe("serving assetlinks.json", () => {
  // The app signing key fingerprint, transcribed from the assetlinks.json
  // the Play Console's Deep links page generates for uk.org.givefood.android
  // (pasted by Jason, 2026-11-28) -- not from the module, so a slipped
  // character there fails here.
  const PLAY_CONSOLE_FINGERPRINT = "8C:8F:6F:98:B1:CC:10:8D:4A:5B:89:B4:DF:CE:25:50:B8:C6:31:6B:A4:42:97:72:DE:C4:FE:E0:A5:20:A8:C1";

  it("is a 200 application/json through the real router, carrying the Play Console fingerprint", async () => {
    const res = await get(ASSETLINKS, { redirect: "manual" });

    expect(res.status).toBe(200);
    expect(res.headers.get("Location")).toBeNull();
    // Exactly application/json, as Android's verifier requires.
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(await res.json()).toStrictEqual(ISSUE_ASSETLINKS([PLAY_CONSOLE_FINGERPRINT]));
  });

  it("answers HEAD too", async () => {
    const res = await get(ASSETLINKS, { method: "HEAD" });
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
  });

  // Both states of the handler, through a Hono app of the same shape as
  // index.ts's registration.
  const mini = (fingerprints: string[]) => {
    const h = new Hono<AppEnv>();
    h.get(ASSETLINKS, makeAssetLinks(fingerprints));
    return (path: string) => h.fetch(new Request(`${ORIGIN}${path}`), env, execCtx);
  };

  it("with fingerprints: a 200 application/json carrying exactly those fingerprints", async () => {
    const second = FINGERPRINT.replace(/^AB/, "CD");
    const res = await mini([FINGERPRINT, second])(ASSETLINKS);

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    expect(await res.json()).toStrictEqual(ISSUE_ASSETLINKS([FINGERPRINT, second]));
  });

  it("without fingerprints: not found", async () => {
    expect((await mini([])(ASSETLINKS)).status).toBe(404);
  });

  it("is not served with a slash appended or under a locale prefix", async () => {
    for (const path of [`${ASSETLINKS}/`, "/cy/.well-known/assetlinks.json"]) {
      const res = await get(path, { redirect: "manual" });
      expect(res.status).toBe(404);
      expect(res.headers.get("Location")).toBeNull();
    }
  });
});

// ===========================================================================
// What the rules claim, against every route the router has
// ===========================================================================

type Rule = { "/": string; exclude?: boolean };

// A model of both matchers. Apple: "* matches zero or more characters, ?
// matches exactly one". Android: "Android evaluates each rule in order until
// it finds a match ... If no matches are found ... the URL won't open the
// app". Neither anchors a pattern partially, so the whole path must match.
function globToRegExp(glob: string): RegExp {
  const src = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${src}$`);
}

function claimedBy(rules: readonly Rule[], path: string): boolean {
  for (const rule of rules) {
    if (globToRegExp(rule["/"]).test(path)) return !rule.exclude;
  }
  return false;
}

// What the Android app's intent filters claim (the issue: "/", "/needs/" and
// the prefix "/needs/at/", each with the locale prefixes). Dynamic rules can
// only narrow this.
function inAndroidManifestScope(path: string): boolean {
  const bare = path.replace(/^\/(?:cy|ga|gd)(?=\/)/, "");
  return bare === "/" || bare === "/needs/" || bare.startsWith("/needs/at/");
}

// A concrete URL for each registered route pattern.
function concrete(pattern: string): string {
  return pattern
    .replace(/:page\{[^/]*\}/, "homepage.png")
    .replace(/:size\{[^}]*\}/, "600")
    .replace(/:action\{[^}]*\}/, "subscribe")
    .replace(/:countrySlug\{[^}]*\}/, "scotland")
    .replace(/:year\{[^}]*\}/, "2025")
    .replace(/:frag\{[^}]*\}/, "news")
    .replace(/:(\w+)\{[^}]*\}/g, "sample-$1")
    .replace(/:(\w+)/g, "sample-$1")
    .replace(/\*/g, "anything");
}

// Left out: the 301s for a food bank's or location's retired politics/,
// history/ and socialmedia/ pages (index.ts, Dec 2026). They fall under the
// /needs/at/* claim like any other path there, as they did when they 404'd;
// a redirect is not a page the app has or lacks a screen for.
const RETIRED_SUBPAGE_REDIRECT = /:sub\{politics\|history\|socialmedia\}\/$/;

const ROUTES = [...new Set(app.routes.filter((r) => r.method === "GET" || r.method === "ALL").map((r) => r.path))].filter(
  (p) => p.startsWith("/") && !RETIRED_SUBPAGE_REDIRECT.test(p),
);

// Exactly the pages with an app screen, per the issue's table, in all four
// languages.
const APP_SCREENS = [
  "/",
  "/needs/",
  "/needs/at/:slug/",
  "/needs/at/:slug/locations/",
  "/needs/at/:slug/donationpoints/",
  "/needs/at/:slug/nearby/",
  // The apps' CHARITY-1. Until it existed this page was opened in the apps'
  // in-app browser, and was excluded.
  "/needs/at/:slug/charity/",
  "/needs/at/:slug/donationpoint/:dpslug/",
  "/needs/at/:slug/donationpoint/:dpslug/openinghours/",
  "/needs/at/:slug/:locslug/",
];
const EXPECTED_CLAIMED = ["", "/cy", "/ga", "/gd"].flatMap((prefix) => APP_SCREENS.map((p) => `${prefix}${p}`)).sort();

describe("what the rules claim", () => {
  it("the router really has every app-screen route, so the comparison below is not vacuous", () => {
    for (const route of EXPECTED_CLAIMED) expect(ROUTES).toContain(route);
    expect(ROUTES.length).toBeGreaterThan(300);
  });

  it("iOS claims exactly the app-screen routes, and nothing else the site serves", () => {
    const rules = APPLE_APP_SITE_ASSOCIATION.applinks.details[0]!.components as readonly Rule[];
    const claimed = ROUTES.filter((r) => claimedBy(rules, concrete(r))).sort();
    expect(claimed).toStrictEqual(EXPECTED_CLAIMED);
  });

  // page.njk's Smart App Banner gets an app-argument only where iosAppClaims
  // says yes, so the banner's Open button and the AASA file must agree.
  it("iosAppClaims (the banner's app-argument) agrees with the iOS rules on every route", () => {
    const claimed = ROUTES.filter((r) => iosAppClaims(concrete(r))).sort();
    expect(claimed).toStrictEqual(EXPECTED_CLAIMED);
    expect(iosAppClaims("/needs/at/sid-valley/news/")).toBe(false);
    expect(iosAppClaims("/needs/at/sid-valley/charity/")).toBe(true);
    expect(iosAppClaims("/cy/needs/at/sid-valley/")).toBe(true);
  });

  it("Android 15+ claims the same routes within the manifest's scope", () => {
    const rules = assetLinksStatements([FINGERPRINT])[0]!.relation_extensions["delegate_permission/common.handle_all_urls"]
      .dynamic_app_link_components as readonly Rule[];
    const claimed = ROUTES.filter((r) => inAndroidManifestScope(concrete(r)) && claimedBy(rules, concrete(r))).sort();
    expect(claimed).toStrictEqual(EXPECTED_CLAIMED);
  });

  it.each([
    // The in-app-browser page: claiming it would loop.
    ["/needs/at/sid-valley/news/", false],
    ["/cy/needs/at/sid-valley/news/", false],
    // The charity page has an app screen (CHARITY-1).
    ["/needs/at/sid-valley/charity/", true],
    ["/gd/needs/at/sid-valley/charity/", true],
    // Pages with no app screen.
    ["/flag/", false],
    ["/needs/in/constituency/sample/", false],
    ["/needs/at/place/devon/exeter/", false],
    ["/ga/needs/at/place/devon/exeter/", false],
    ["/needs/at/sid-valley/updates/subscribe/", false],
    ["/needs/at/sid-valley/hit/", false],
    ["/needs/at/sid-valley/geo.json", false],
    ["/needs/at/sid-valley/rss.xml", false],
    ["/needs/at/sid-valley/photo.jpg", false],
    ["/needs/at/sid-valley/screenshots/homepage.png", false],
    ["/md/needs/at/sid-valley/", false],
    ["/api/2/foodbank/sid-valley/", false],
    [AASA, false],
    ["/.well-known/assetlinks.json", false],
    // App screens, including a location whose slug happens to be a word the
    // exclusions use as a prefix ("newsagent", "charity-shop").
    ["/needs/at/sid-valley/", true],
    ["/needs/at/sid-valley/newsagent/", true],
    ["/needs/at/sid-valley/charity-shop/", true],
    ["/cy/needs/at/sid-valley/donationpoint/tesco-sidmouth/openinghours/", true],
  ])("iOS: %s claimed = %s", (path, expected) => {
    const rules = APPLE_APP_SITE_ASSOCIATION.applinks.details[0]!.components as readonly Rule[];
    expect(claimedBy(rules, path)).toBe(expected);
  });
});
