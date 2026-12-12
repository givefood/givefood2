import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../index";
import type { Env } from "../../worker-configuration";

// Error reporting through the real app: index.ts's default export, its
// middleware and its app.onError. /write/to/<slug>/ needs the D1 binding, and
// these envs have none, so the route throws and the request reaches onError,
// the way render500.test.ts reaches it. The network is stubbed, so nothing
// leaves the test: an event "sent to Sentry" is a POST to the stub.

const ORIGIN = "https://www.givefood.org.uk";
const PATH = "/write/to/sid-valley/";
const DSN = "https://0123456789abcdef0123456789abcdef@o0.ingest.sentry.invalid/1";

let posts: { url: string; body: string }[];
let waited: Promise<unknown>[];

function ctx(): ExecutionContext {
  return {
    waitUntil: (p: Promise<unknown>) => void waited.push(p),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;
}

async function request(env: Partial<Env>, headers: Record<string, string> = {}) {
  const res = await app.fetch(new Request(`${ORIGIN}${PATH}?email=someone@example.org`, { headers }), env as Env, ctx());
  await res.text();
  await Promise.allSettled(waited);
  return res;
}

beforeEach(() => {
  posts = [];
  waited = [];
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    posts.push({ url: req.url, body: await req.text() });
    return new Response("{}", { status: 200 });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Sentry error reporting", () => {
  it("sends nothing, and adds no waitUntil, without SENTRY_DSN", async () => {
    const res = await request({});

    expect(res.status).toBe(500);
    expect(posts).toEqual([]);
    expect(waited).toEqual([]);
  });

  // One request for both: Sentry's dedupe drops a second identical error
  // from the same client, so a second test of the same failure would see no
  // event at all.
  it("reports an error that app.onError caught, without the visitor's details", async () => {
    const res = await request(
      { SENTRY_DSN: DSN, CF_VERSION_METADATA: { id: "version-abc", tag: "", timestamp: "" } },
      {
        "CF-Connecting-IP": "203.0.113.7",
        "User-Agent": "PrivacyTestAgent/1.0",
        Cookie: "csrftoken=cookie-value-xyz",
      },
    );

    expect(res.status).toBe(500);
    const envelopes = posts.filter((p) => p.url.startsWith("https://o0.ingest.sentry.invalid/api/1/envelope/"));
    expect(envelopes).toHaveLength(1);
    const body = envelopes[0]?.body ?? "";
    expect(body).toContain('"type":"event"');
    expect(body).toContain('"release":"version-abc"');
    expect(body).toContain(PATH);

    expect(body).not.toContain("203.0.113.7");
    expect(body).not.toContain("PrivacyTestAgent");
    expect(body).not.toContain("cookie-value-xyz");
    expect(body).not.toContain("someone@example.org");
  });
});
