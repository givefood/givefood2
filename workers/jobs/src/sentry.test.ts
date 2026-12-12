import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSentryIfConfigured } from "./sentry";

// The jobs Worker has no fetch: its errors come from crons and queue
// consumers, which withSentry reports when they throw. The network is
// stubbed, so an event "sent to Sentry" is a POST to the stub.

const DSN = "https://0123456789abcdef0123456789abcdef@o0.ingest.sentry.invalid/2";

let posts: string[];
let waited: Promise<unknown>[];

function ctx(): ExecutionContext {
  return { waitUntil: (p: Promise<unknown>) => void waited.push(p), passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;
}

function batch(): MessageBatch<unknown> {
  return { queue: "jobs", messages: [], ackAll: () => {}, retryAll: () => {} } as unknown as MessageBatch<unknown>;
}

beforeEach(() => {
  posts = [];
  waited = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    posts.push(await new Request(input, init).text());
    return new Response("{}", { status: 200 });
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("withSentryIfConfigured", () => {
  it("calls the handler directly without SENTRY_DSN", async () => {
    const worker = withSentryIfConfigured({
      async queue(_batch: MessageBatch<unknown>, _env: unknown, _ctx: ExecutionContext) {
        throw new Error("jobs queue failure without a DSN");
      },
    });

    await expect(worker.queue(batch(), {}, ctx())).rejects.toThrow("jobs queue failure without a DSN");
    await Promise.allSettled(waited);
    expect(posts).toEqual([]);
    expect(waited).toEqual([]);
  });

  it("reports a queue consumer's error, and still rethrows it, once SENTRY_DSN is set", async () => {
    const worker = withSentryIfConfigured({
      async queue(_batch: MessageBatch<unknown>, _env: unknown, _ctx: ExecutionContext) {
        throw new Error("jobs queue failure with a DSN");
      },
    });

    await expect(worker.queue(batch(), { SENTRY_DSN: DSN }, ctx())).rejects.toThrow("jobs queue failure with a DSN");
    await Promise.allSettled(waited);
    const events = posts.filter((p) => p.includes('"type":"event"'));
    expect(events).toHaveLength(1);
    expect(events[0]).toContain("jobs queue failure with a DSN");
  });
});
