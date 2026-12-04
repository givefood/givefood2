import type { Context } from "hono";
import type { AppEnv } from "../../types";

// givefood/givefood2#91. The iOS and Android apps open givefood.org.uk links
// that have a screen of their own (Universal Links on iOS, App Links on
// Android). Before either OS hands a link to an app it fetches a file from
// the site that says which app may claim which paths:
//
//   /.well-known/apple-app-site-association   (iOS)
//   /.well-known/assetlinks.json              (Android)
//
// Both must be a 200 with Content-Type application/json, over HTTPS, with no
// redirect. Both are registered slashless in index.ts, like security.txt, so
// app.notFound()'s APPEND_SLASH never sees them (see lib/appendSlash.ts).
//
// WHICH PATHS THE APPS CLAIM. Only pages that have an app screen, each with
// or without a /cy/, /ga/ or /gd/ prefix (the app-side list is in
// givefood/apps spec/wireframes/README.md, "Links into the app"):
//
//   /  and  /needs/  (any query: ?lat_lng=, ?address=, ?item=)
//   /needs/at/{slug}/  and its locations/, donationpoints/, nearby/,
//   donationpoint/{dp}/, donationpoint/{dp}/openinghours/, {location}/
//
// Everything else stays on the website. In particular /needs/at/{slug}/
// charity/ and news/ are opened by the apps in an in-app browser: if they
// were claimed, that browser could hand them straight back to the app. So
// are the machine-readable files under /needs/at/ (geo.json, rss.xml,
// favicon.png, screenshots/*.png), the email-subscription flow under
// updates/, and the POST-only hit/ beacon.
//
// Both platforms evaluate the rules IN ORDER AND STOP AT THE FIRST MATCH, so
// every exclusion sits above the broad /needs/at/* include whose `*` also
// matches deeper paths. A path matching no rule is not claimed.
//
// /needs/at/place/... is excluded on both platforms even though it 404s
// (index.ts registers it only to stop the {slug}/{location} route catching
// it): the app would otherwise be asked to open a food bank called "place".

// Team ID and bundle ID of the existing iOS app.
export const IOS_APP_ID = "P3BKPR3868.uk.org.givefood.ios";

// Package of the existing Android app.
export const ANDROID_PACKAGE = "uk.org.givefood.android";

// SHA-256 fingerprints of the Android signing certificate(s), as the Play
// Console shows them (Test and release > App integrity > "App signing key
// certificate"; add the upload key's too if debug/internal builds should
// verify). Upper-case hex pairs separated by colons.
//
// The app signing key (Play App Signing), as shown on the Play Console's
// Deep links page, supplied 2026-11-28.
//
// If this is ever emptied, /.well-known/assetlinks.json 404s: a statement
// with no fingerprint can never verify, and publishing one would only make a
// broken setup look finished.
export const ANDROID_SHA256_CERT_FINGERPRINTS: readonly string[] = [
  "8C:8F:6F:98:B1:CC:10:8D:4A:5B:89:B4:DF:CE:25:50:B8:C6:31:6B:A4:42:97:72:DE:C4:FE:E0:A5:20:A8:C1",
];

type Component = { "/": string; exclude?: true };

// Shared by both files: file types that are never an app screen, then the
// /needs/at/ sub-paths that stay on the website.
const EXCLUDED: readonly Component[] = [
  { "/": "*.json", exclude: true },
  { "/": "*.xml", exclude: true },
  { "/": "*.png", exclude: true },
  { "/": "*.jpg", exclude: true },
  { "/": "/needs/at/place/*", exclude: true },
  { "/": "/needs/at/*/charity/", exclude: true },
  { "/": "/needs/at/*/news/", exclude: true },
  { "/": "/needs/at/*/updates/*", exclude: true },
  { "/": "/needs/at/*/hit/", exclude: true },
  { "/": "/needs/at/*/screenshots/*", exclude: true },
  { "/": "/??/needs/at/place/*", exclude: true },
  { "/": "/??/needs/at/*/charity/", exclude: true },
  { "/": "/??/needs/at/*/news/", exclude: true },
  { "/": "/??/needs/at/*/updates/*", exclude: true },
];

const LOCALE_PREFIXES = ["cy", "ga", "gd"] as const;

// iOS has no manifest-side path list (Associated Domains names only the
// host), so this file is the whole claim: list each include explicitly.
const IOS_INCLUDED: readonly Component[] = [
  { "/": "/" },
  { "/": "/needs/" },
  { "/": "/needs/at/*" },
  ...LOCALE_PREFIXES.map((l) => ({ "/": `/${l}/` })),
  ...LOCALE_PREFIXES.map((l) => ({ "/": `/${l}/needs/` })),
  ...LOCALE_PREFIXES.map((l) => ({ "/": `/${l}/needs/at/*` })),
];

export const APPLE_APP_SITE_ASSOCIATION = {
  applinks: {
    details: [
      {
        appIDs: [IOS_APP_ID],
        components: [...EXCLUDED, ...IOS_INCLUDED],
      },
    ],
  },
} as const;

// Whether the iOS app claims `path`, by Apple's matching rules: components
// in order, first match wins, `*` is zero or more characters and `?` exactly
// one, and the whole path must match. page.njk uses this (through
// setAppLinkMatcher in index.ts) to give the Smart App Banner an
// app-argument only on pages the app has a screen for.
function globToRegExp(glob: string): RegExp {
  const src = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${src}$`);
}

const IOS_RULES = APPLE_APP_SITE_ASSOCIATION.applinks.details[0].components.map((c) => ({
  re: globToRegExp(c["/"]),
  exclude: "exclude" in c && c.exclude === true,
}));

export function iosAppClaims(path: string): boolean {
  for (const { re, exclude } of IOS_RULES) {
    if (re.test(path)) return !exclude;
  }
  return false;
}

// Android's intent filters already limit the claim to /, /needs/ and the
// /needs/at/ prefix (with locale prefixes), and dynamic rules can only
// narrow that, never widen it -- so after the exclusions, "*" means "the rest
// of what the manifest claims". Android 15+ applies these rules; Android
// 6-14 ignore relation_extensions entirely and use the manifest alone, so on
// those versions charity/ and news/ still reach the app, which opens them in
// its in-app browser.
// https://developer.android.com/training/app-links/configure-assetlinks
export function assetLinksStatements(fingerprints: readonly string[] = ANDROID_SHA256_CERT_FINGERPRINTS) {
  return [
    {
      relation: ["delegate_permission/common.handle_all_urls"],
      target: {
        namespace: "android_app",
        package_name: ANDROID_PACKAGE,
        sha256_cert_fingerprints: [...fingerprints],
      },
      relation_extensions: {
        "delegate_permission/common.handle_all_urls": {
          dynamic_app_link_components: [...EXCLUDED, { "/": "*" }],
        },
      },
    },
  ];
}

// An hour: short enough that a fix reaches the edge cache quickly. Apple's
// CDN and Google's verifier keep their own copies on their own schedules
// regardless of this header.
const HEADERS = { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" };

export async function appleAppSiteAssociation(): Promise<Response> {
  return new Response(JSON.stringify(APPLE_APP_SITE_ASSOCIATION), { headers: HEADERS });
}

// A factory so the tests can exercise both states (no fingerprint yet, and
// fingerprints present) through the real router's handler shape.
export function makeAssetLinks(fingerprints: readonly string[]) {
  return async (c: Context<AppEnv>): Promise<Response> => {
    if (fingerprints.length === 0) return c.notFound();
    return new Response(JSON.stringify(assetLinksStatements(fingerprints)), { headers: HEADERS });
  };
}

export const assetLinks = makeAssetLinks(ANDROID_SHA256_CERT_FINGERPRINTS);
