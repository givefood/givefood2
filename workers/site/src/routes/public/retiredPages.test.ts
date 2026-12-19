import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../../index";
import type { AppEnv } from "../../types";

// The 301s index.ts registers for pages that are gone but still asked for:
// a food bank's or location's politics/, history/ and socialmedia/ pages from
// the Django site's early days, the old /needs/click/<slug>/ link, and
// /colophon/ and /about/. All of them were in fivebar's Errors page in Dec
// 2026. The targets are written out here rather than derived, so a route
// that drifts fails below instead of agreeing with itself.
//
// No D1 binding: these routes answer without one. slugRedirect's lookup does
// run for the one-segment food bank subpages and fails open, which is what
// the console spy is for.

const ORIGIN = "https://www.givefood.org.uk";
const execCtx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as unknown as ExecutionContext;
const env = { SITE_DOMAIN: ORIGIN, CSRF_SECRET: "test-csrf-secret-not-a-real-one" } as unknown as AppEnv["Bindings"];
const get = async (path: string): Promise<Response> => app.fetch(new Request(`${ORIGIN}${path}`), env, execCtx);

afterEach(() => {
  vi.restoreAllMocks();
});

const PATHS: ReadonlyArray<[string, string]> = [
  ["/needs/at/woking/history/", "/needs/at/woking/"],
  ["/needs/at/welshpool-and-district/politics/", "/needs/at/welshpool-and-district/"],
  ["/needs/at/medway/socialmedia/", "/needs/at/medway/"],
  ["/needs/at/hart/odiham-all-saints/politics/", "/needs/at/hart/odiham-all-saints/"],
  ["/needs/at/cardigan/st-marys/history/", "/needs/at/cardigan/st-marys/"],
  ["/cy/needs/at/woking/history/", "/cy/needs/at/woking/"],
  ["/gd/needs/at/hart/darby-green/politics/", "/gd/needs/at/hart/darby-green/"],
  ["/needs/click/southwark/", "/needs/at/southwark/"],
  ["/colophon/", "/about-us/"],
  ["/about/", "/about-us/"],
  ["/ga/colophon/", "/ga/about-us/"],
];

describe("retired pages", () => {
  it.each(PATHS)("301s %s to %s", async (path, target) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await get(path);
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(target);
  });

  // Most of these arrive without the slash (that's how fivebar recorded
  // them). appendSlash's 301 to the slashed form gets them to the one above.
  it("301s the unslashed form to the slashed one first", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await get("/needs/at/woking/history");
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`${ORIGIN}/needs/at/woking/history/`);
  });

  it("leaves a food bank's real subpages to their own routes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // /locations/ is a real route; without D1 it errors rather than
    // redirecting, which is the point: the retired-subpage route did not take it.
    const res = await get("/needs/at/woking/locations/");
    expect(res.status).not.toBe(301);
  });
});
