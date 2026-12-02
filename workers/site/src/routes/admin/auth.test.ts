import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { adminSignIn, adminSignOut, safeNextPath } from "./auth";
import type { AppEnv } from "../../types";

// The old gfauth URLs, kept as redirects now that Cloudflare Access does the
// sign-in (lib/adminAuth.ts).

const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

const app = new Hono<AppEnv>();
app.get("/auth/", adminSignIn);
app.get("/auth/start/", adminSignIn);
app.get("/auth/receiver/", adminSignIn);
app.get("/auth/sign-out/", adminSignOut);

async function get(path: string): Promise<Response> {
  return app.fetch(new Request(`https://www.givefood.org.uk${path}`), {} as AppEnv["Bindings"], execCtx);
}

describe("/auth/ redirects", () => {
  it("sends the old sign-in URLs to the admin page they were heading for", async () => {
    for (const path of ["/auth/", "/auth/start/", "/auth/receiver/"]) {
      const res = await get(`${path}?next=${encodeURIComponent("/admin/foodbanks/?sort=-edited")}`);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe("/admin/foodbanks/?sort=-edited");
    }
  });

  it("defaults to /admin/ with no next", async () => {
    expect((await get("/auth/")).headers.get("Location")).toBe("/admin/");
  });

  it("never redirects off-site", async () => {
    // The tab and newline cases are the ones a prefix check misses: browsers
    // strip both from a Location before resolving it, so "/\t/evil.example"
    // lands on //evil.example. A newline would also make Headers.set throw.
    for (const next of [
      "https://evil.example/",
      "//evil.example/",
      "/\\evil.example/",
      "javascript:alert(1)",
      "/\t/evil.example",
      "/\t\\evil.example",
      "/\n/evil.example",
      "/admin//evil.example",
      "/admin/\t/evil.example",
      "/elsewhere/",
    ]) {
      expect((await get(`/auth/?next=${encodeURIComponent(next)}`)).headers.get("Location")).toBe("/admin/");
    }
  });

  it("signs out through Access's own logout", async () => {
    const res = await get("/auth/sign-out/");
    expect(res.status).toBe(302);
    expect(res.headers.get("Location")).toBe("/cdn-cgi/access/logout");
  });
});

describe("safeNextPath", () => {
  it("keeps admin paths only", () => {
    expect(safeNextPath("/admin/x/")).toBe("/admin/x/");
    expect(safeNextPath("/admin")).toBe("/admin");
    expect(safeNextPath("/admin/foodbanks/?sort=-edited&page=2")).toBe("/admin/foodbanks/?sort=-edited&page=2");
    expect(safeNextPath("/needs/")).toBe("/admin/");
    expect(safeNextPath("/administrator")).toBe("/admin/");
    expect(safeNextPath(undefined)).toBe("/admin/");
    expect(safeNextPath("admin/")).toBe("/admin/");
  });
});
