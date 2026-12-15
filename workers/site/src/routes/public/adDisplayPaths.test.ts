import { describe, expect, it } from "vitest";
import app from "../../index";
import type { AppEnv } from "../../types";

// The Google Ads display-path redirects registered in index.ts. Each search
// ad shows a path after the domain that the site would otherwise 404 on, so
// someone typing what they saw in the ad lands on the ad's final URL
// instead. The list is written out here rather than imported, so a path
// dropped from index.ts fails below instead of agreeing with itself.

const ORIGIN = "https://www.givefood.org.uk";
const execCtx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as unknown as ExecutionContext;
const env = { SITE_DOMAIN: ORIGIN, CSRF_SECRET: "test-csrf-secret-not-a-real-one" } as unknown as AppEnv["Bindings"];
const get = async (path: string): Promise<Response> => app.fetch(new Request(`${ORIGIN}${path}`), env, execCtx);

const PATHS: ReadonlyArray<[string, string]> = [
  ["/food-banks/needs/", "/"],
  ["/food-banks/near-you/", "/"],
  ["/donate-food/near-you/", "/"],
  ["/christmas/donations/", "/"],
  ["/food-banks/n-ireland/", "/northern-ireland/"],
  ["/scotland/food-banks/", "/scotland/"],
  ["/wales/food-banks/", "/wales/"],
  ["/volunteer/food-banks/", "/"],
  ["/donate-food/what-to-give/", "/dashboard/most-requested-items/"],
  ["/donate-food/drop-off/", "/"],
  ["/harvest/donations/", "/dashboard/most-requested-items/"],
];

describe("Google Ads display paths", () => {
  it.each(PATHS)("302s %s to %s", async (path, target) => {
    const res = await get(path);
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe(target);
  });

  // An ad shows the path without a trailing slash, which is how people type
  // it. appendSlash's 301 to the slashed form gets them to the 302 above.
  it.each(PATHS)("301s %s without its trailing slash to the slashed form", async (path) => {
    const res = await get(path.slice(0, -1));
    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`${ORIGIN}${path}`);
  });

  it("leaves paths next to them alone", async () => {
    const res = await get("/food-banks/");
    expect(res.status).toBe(404);
  });
});
