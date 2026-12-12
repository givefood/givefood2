import * as Sentry from "@sentry/cloudflare";
import type { CloudflareOptions } from "@sentry/cloudflare";

// The SDK fills in the rest of these options from env itself: dsn from the
// SENTRY_DSN secret, release from CF_VERSION_METADATA.id, and
// tracesSampleRate from SENTRY_TRACES_SAMPLE_RATE. Tracing stays off unless
// that var is set, so only errors are sent.
//
// The SDK collects everything it can by default. This sends the error, its
// stack and the URL path, and nothing about the person behind the request or
// the data being handled: no IP address, cookies, headers, query strings or
// bodies, no D1 query parameters, and no queue messages, which can carry
// subscribers' email addresses and phone numbers.
function sentryOptions(): CloudflareOptions {
  return {
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
    },
  };
}

type Handler = (arg: any, env: any, ctx: ExecutionContext) => unknown;
type Handlers = { fetch?: Handler; scheduled?: Handler; queue?: Handler };
const METHODS = ["fetch", "scheduled", "queue"] as const;

// Reports uncaught errors to Sentry, but only once SENTRY_DSN is set. Without
// it each call goes straight to the handler, as it did before Sentry was
// added: withSentry would otherwise still wrap every request and add a
// waitUntil of its own to flush nothing. Replaces the methods in place, so
// the site's default export is still the Hono app its tests call.
export function withSentryIfConfigured<T extends object>(handler: T): T {
  const target = handler as Handlers;
  const plain: Handlers = {};
  for (const m of METHODS) if (typeof target[m] === "function") plain[m] = target[m];
  const wrapped = Sentry.withSentry(sentryOptions, { ...plain } as ExportedHandler) as Handlers;
  for (const m of METHODS) {
    const direct = plain[m];
    const viaSentry = wrapped[m];
    if (!direct || !viaSentry) continue;
    target[m] = (arg, env, ctx) => (env?.SENTRY_DSN ? viaSentry : direct).call(handler, arg, env, ctx);
  }
  return handler;
}
