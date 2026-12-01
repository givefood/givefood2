import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../index";
import type { AppEnv } from "../types";

// routes/appView.ts -- the apps' screen views, sent on to fivebar. Through the
// real router and middleware, with fetch swapped for a recorder and
// waitUntil's promises awaited, so what fivebar would have been sent is
// asserted exactly, not just the 204: like the needs hit, a relay that has
// stopped sending looks the same as one that works from the phone's side.

const ORIGIN = "https://www.givefood.org.uk";
const VISITOR = "3f2c9d4e-8a1b-4c5d-9e6f-7a8b9c0d1e2f";

type Sent = { url: string; headers: Record<string, string>; body: any };

function env(token: string | null): AppEnv["Bindings"] {
  return {
    SESSIONS: { get: async () => null, put: async () => {}, delete: async () => {} },
    DATA: { get: async () => null, put: async () => {}, delete: async () => {} },
    CSRF_SECRET: "test-csrf-secret-not-a-real-one",
    SITE_DOMAIN: ORIGIN,
    ...(token === null ? {} : { FIVEBAR_APPS_TOKEN: token }),
  } as unknown as AppEnv["Bindings"];
}

async function post(
  form: Record<string, string>,
  opts: { token?: string | null; headers?: Record<string, string>; method?: string } = {},
): Promise<{ status: number; text: string; sent: Sent[] }> {
  const sent: Sent[] = [];
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push({ url: String(input), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return new Response(null, { status: 202 });
  });
  const method = opts.method ?? "POST";
  const res = await app.fetch(
    new Request(`${ORIGIN}/app/view/`, {
      method,
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...opts.headers },
      ...(method === "POST" ? { body: new URLSearchParams(form).toString() } : {}),
    }),
    env(opts.token === undefined ? "not-a-real-fivebar-token" : opts.token),
    ctx,
  );
  const text = await res.text();
  await Promise.all(pending);
  return { status: res.status, text, sent };
}

const IOS_FOODBANK = {
  platform: "ios",
  path: "/needs/at/camden/",
  screen: "FOODBANK-1",
  visitor: VISITOR,
  app_version: "2.0 (29)",
};

afterEach(() => vi.unstubAllGlobals());

describe("POST /app/view/", () => {
  it("sends a food bank view to the iOS site as a pageview of the website's path", async () => {
    const { status, text, sent } = await post(IOS_FOODBANK, {
      headers: { "CF-Connecting-IP": "203.0.113.7", "User-Agent": "GiveFood/29 CFNetwork/3826 Darwin/25.0.0" },
    });
    expect(status).toBe(204);
    expect(text).toBe("");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://fiveb.ar/api/events");
    expect(sent[0]!.headers.Authorization).toBe("Bearer not-a-real-fivebar-token");
    expect(sent[0]!.body).toEqual({
      site: "ios.givefood.org.uk",
      name: "/needs/at/camden/",
      props: { screen: "FOODBANK-1", app_version: "2.0 (29)" },
      id: VISITOR,
      ip: "203.0.113.7",
      user_agent: "GiveFood/29 CFNetwork/3826 Darwin/25.0.0",
    });
  });

  it("sends Android's to the Android site, with SEARCH-5's item", async () => {
    const { status, sent } = await post({
      platform: "android",
      path: "/needs/",
      screen: "SEARCH-5",
      visitor: VISITOR,
      app_version: "2.0 (29)",
      item: "Baby Food",
    });
    expect(status).toBe(204);
    expect(sent[0]!.body.site).toBe("android.givefood.org.uk");
    expect(sent[0]!.body.name).toBe("/needs/");
    expect(sent[0]!.body.props).toEqual({ screen: "SEARCH-5", app_version: "2.0 (29)", item: "Baby Food" });
  });

  it("lowercases the visitor's UUID, and leaves out what wasn't sent", async () => {
    const { sent } = await post({ platform: "ios", path: "/following/", screen: "FOLLOWING-1", visitor: VISITOR.toUpperCase() });
    expect(sent[0]!.body).toEqual({ site: "ios.givefood.org.uk", name: "/following/", props: { screen: "FOLLOWING-1" }, id: VISITOR });
  });

  it("answers but sends nothing without a FIVEBAR_APPS_TOKEN", async () => {
    const { status, sent } = await post(IOS_FOODBANK, { token: null });
    expect(status).toBe(204);
    expect(sent).toHaveLength(0);
  });

  it.each([
    ["no platform", { platform: "" }],
    ["another platform", { platform: "web" }],
    ["no path", { path: "" }],
    ["a path without its last slash", { path: "/needs/at/camden" }],
    ["a path with a query", { path: "/needs/?address=NW1" }],
    ["a path with capitals", { path: "/needs/at/Camden/" }],
    ["a path with a space", { path: "/needs/at/nw1 0pe/" }],
    ["a path that isn't one", { path: "needs/" }],
    ["no screen", { screen: "" }],
    ["a screen that isn't an ID", { screen: "food bank" }],
    ["no visitor", { visitor: "" }],
    ["a visitor that isn't a UUID", { visitor: "a-device-id" }],
    ["an app version with other characters", { app_version: "2.0<script>" }],
    ["an item with other characters", { item: "me@example.com" }],
  ])("is a 400 with an empty body, and sends nothing, for %s", async (_name, change) => {
    const { status, text, sent } = await post({ ...IOS_FOODBANK, ...change });
    expect(status).toBe(400);
    expect(text).toBe("");
    expect(sent).toHaveLength(0);
  });

  it("takes only a POST", async () => {
    const { status, sent } = await post(IOS_FOODBANK, { method: "GET" });
    expect(status).toBe(404);
    expect(sent).toHaveLength(0);
  });

  it("isn't under a language prefix", async () => {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
    vi.stubGlobal("fetch", async () => new Response(null, { status: 202 }));
    const res = await app.fetch(
      new Request(`${ORIGIN}/cy/app/view/`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(IOS_FOODBANK).toString(),
      }),
      env("not-a-real-fivebar-token"),
      ctx,
    );
    expect(res.status).toBe(404);
  });
});
