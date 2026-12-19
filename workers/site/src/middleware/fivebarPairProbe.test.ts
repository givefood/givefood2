import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { AppEnv } from "../types";
import { fivebarPairProbe, osOf } from "./fivebarPairProbe";

// TEMPORARY, with the middleware. What matters: a probe goes out for a page a
// browser navigated to, with exactly the address and user agent tally.js's
// beacon is hashed with and the path as asked; and nothing at all goes out
// while it is switched off, or for anything that is not such a page load.

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1";

let fetchMock: MockInstance<typeof fetch>;
let waited: Promise<unknown>[];

beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  waited = [];
});
afterEach(() => vi.unstubAllGlobals());

function app() {
  const a = new Hono<AppEnv>();
  a.use("*", fivebarPairProbe);
  a.get("/json", (c) => c.json({}));
  a.get("*", (c) => c.html("<p>page</p>"));
  return a;
}

const browser = {
  "CF-Connecting-IP": "2001:db8::7",
  "User-Agent": IPHONE,
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "document",
};

async function load(path: string, headers: Record<string, string>, env: Record<string, string> = { FIVEBAR_TOKEN: "t", FIVEBAR_PAIR_PROBE: "on" }) {
  const ctx = { waitUntil: (p: Promise<unknown>) => void waited.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
  const res = await app().fetch(new Request(`https://www.givefood.org.uk${path}`, { headers }), env as unknown as AppEnv["Bindings"], ctx);
  await Promise.all(waited);
  return res;
}

describe("fivebarPairProbe", () => {
  it("sends a Pair probe for a browser's page load, with its address, user agent and path", async () => {
    const res = await load("/needs/at/hackney/", browser);
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({
      site: "givefood.org.uk",
      name: "/needs/at/hackney/",
      event: "Pair probe",
      ip: "2001:db8::7",
      user_agent: IPHONE,
      data: { os: "ios", ip: "v6" },
    });
  });

  it("sends nothing unless switched on and given a token", async () => {
    await load("/", browser, { FIVEBAR_TOKEN: "t" });
    await load("/", browser, { FIVEBAR_PAIR_PROBE: "on" });
    await load("/", browser, { FIVEBAR_TOKEN: "t", FIVEBAR_PAIR_PROBE: "yes" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends nothing for what is not a browser's page load", async () => {
    await load("/", { ...browser, "Sec-Fetch-Mode": "no-cors" });
    await load("/", { ...browser, "Sec-Fetch-Dest": "iframe" });
    await load("/", { ...browser, "Sec-Purpose": "prefetch" });
    await load("/", { ...browser, "User-Agent": "curl/8.7.1" });
    await load("/json", browser);
    const { "CF-Connecting-IP": _, ...noAddress } = browser;
    await load("/", noAddress);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("labels an IPv4 address v4", async () => {
    await load("/", { ...browser, "CF-Connecting-IP": "203.0.113.7" });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).data.ip).toBe("v4");
  });
});

describe("osOf", () => {
  it("reads the system coarsely", () => {
    expect(osOf(IPHONE)).toBe("ios");
    expect(osOf("Mozilla/5.0 (Linux; Android 15; Pixel 9)")).toBe("android");
    expect(osOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows");
    expect(osOf("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe("macos");
    expect(osOf("Mozilla/5.0 (X11; Linux x86_64)")).toBe("linux");
    expect(osOf("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)")).toBe("ipados");
  });
});
