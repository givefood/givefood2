// Retries a read that D1 failed with a transient error, or has not answered,
// and asks the primary as well as the copy that let us down.
//
// GIVEFOOD2-SITE-2 (Sentry, 17 Dec 2026): a donation point page 500'd with
// "D1_ERROR: Network connection lost" on a plain SELECT. D1 already retries
// read-only queries twice on its own, straight away (Cloudflare changelog,
// 11 Sep 2025), so that error had survived three attempts in a row. What
// Cloudflare's "Retry queries" page still recommends on top is a retry in the
// application with a backoff, so the next attempt lands after the blip rather
// than inside it. That is this module: two more attempts, about 100 ms and
// 300 ms later, and only for errors worth repeating.
//
// THE TIME LIMIT. GIVEFOOD2-SITE-4, -5 and -6 (21-23 Dec 2026) are a D1
// instance that goes quiet instead of failing. Twice each attempt took about
// 18 seconds to say "Network connection lost", so three attempts kept a
// visitor waiting nearly a minute, and a page with two reads longer still.
// The third time one runaway query held an instance for D1's whole 30-second
// CPU allowance, and every read queued behind it failed with it: "D1 DB
// exceeded its CPU time limit and was reset". No query on this site averages a
// second, so an attempt that has said nothing after ATTEMPT_LIMIT_MS is stuck.
// The binding takes no timeout or AbortSignal, so giving up on it means
// ignoring its answer, not cancelling it: harmless for a read.
//
// RETRIES ASK TWO PLACES. Nothing in a failure says which instance it came
// from: it can be a replica or the primary. So a retry runs on the session it
// was given AND on a fresh "first-primary" one, and the first answer wins.
// Both are as up to date as the caller was promised: the session keeps its own
// bookmark, and the primary is never behind. Once a request has met a stuck
// instance, all its later reads do this from the start (the shared `route`),
// so a page with several reads waits out the limit once, not once per read.
//
// THE LAST ATTEMPT HAS NO LIMIT, so what it throws is D1's own error, and a
// slow answer still beats a 500. But a query that is slow in ITSELF would be
// started several times over by all this, which is how one instance's problem
// becomes every instance's. /admin/query/ runs whatever an admin types, so it
// opts out (lib/session.ts's `retry: false`).
//
// READS ONLY. A write that fails this way may still have been committed, and
// repeating an INSERT or an UPDATE that adds to a counter would apply it
// twice. So only a statement whose SQL starts with SELECT, WITH or EXPLAIN and
// has no INSERT, UPDATE or DELETE in it is retried or timed, and a batch only
// when every statement in it is. Everything else fails exactly as before.
//
// The last error is the one thrown, unchanged, so a read that is still
// failing after the retries reaches index.ts's onError and Sentry as it did
// before. Each retry logs a warning, so how often this happens shows up in
// Workers logs.
//
// SHAPE. Like lib/timings.ts's timedD1, this is a Proxy over the session that
// hands every method back bound to the object it wraps: the real session is a
// native class whose methods throw "Illegal invocation" with any other
// `this`. bind() returns a new statement, so that is wrapped too, and batch()
// gets back the statements it was given before they were wrapped. A statement
// belongs to the session that prepared it, so each wrapper also remembers its
// SQL and bound values, to prepare it again on the primary.

const RETRYABLE = [
  "Network connection lost",
  "storage caused object to be reset",
  "storage operation exceeded timeout",
  "reset because its code was updated",
  "Replica disconnected from primary",
  "Cannot resolve D1 DB due to transient issue",
  // Not one Cloudflare says to retry, because it means the query was too
  // heavy. Here it means somebody else's was: the reset fails every query on
  // the instance, and one of ours that had used up 30 seconds itself would
  // have been given up on long before.
  "exceeded its CPU time limit",
];

const DELAYS_MS = [100, 300];

export const ATTEMPT_LIMIT_MS = 5_000;

const RUNS = new Set<PropertyKey>(["first", "all", "run", "raw"]);

/** What a request has learned about D1: shared by every session it opens. */
export interface D1Route {
  /** An attempt has failed or hung, so reads ask the primary as well. */
  stuck: boolean;
}

export interface RetryOptions {
  sleep?: (ms: number) => Promise<void>;
  /** Opens a session whose first query goes to the primary. Without it, retries only ask the session given. */
  openPrimary?: () => D1DatabaseSession;
  route?: D1Route;
  attemptLimitMs?: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class D1AttemptTimeout extends Error {}

export function isRetryableD1Error(err: unknown): boolean {
  if (err instanceof D1AttemptTimeout) return true;
  const message = err instanceof Error ? err.message : String(err);
  return RETRYABLE.some((text) => message.includes(text));
}

export function isReadOnlySql(sql: string): boolean {
  return /^\s*(select|with|explain)\b/i.test(sql) && !/\b(insert|update|delete)\b/i.test(sql);
}

// Wrapper -> what it wraps. Lets batch() hand D1 its own statements, and lets
// tests see which session a wrapper stands for.
const INNER = new WeakMap<object, object>();

/** What it takes to prepare a wrapped statement again on another session. */
interface Recipe {
  sql: string;
  /** null until bind() is called: bind() with nothing to bind is not the same call. */
  params: unknown[] | null;
}
const RECIPE = new WeakMap<object, Recipe>();

function prepareOn(session: D1DatabaseSession, { sql, params }: Recipe): D1PreparedStatement {
  const statement = session.prepare(sql);
  return params ? statement.bind(...params) : statement;
}

export function unwrapRetrying<T>(value: T): T {
  return (value !== null && typeof value === "object" ? (INNER.get(value) as T | undefined) : undefined) ?? value;
}

async function withLimit<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new D1AttemptTimeout(`no answer from D1 in ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

interface RetryContext {
  sleep: (ms: number) => Promise<void>;
  openPrimary: (() => D1DatabaseSession) | undefined;
  route: D1Route;
  attemptLimitMs: number;
}

// Whichever answers first. If neither does, the error thrown is one of theirs
// rather than the AggregateError: one that says the SQL is wrong if there is
// one, since no retry will fix that, or else the given session's own.
async function firstAnswer<T>(attempts: Promise<T>[]): Promise<T> {
  try {
    return await Promise.any(attempts);
  } catch (err) {
    const { errors } = err as AggregateError;
    throw errors.find((e) => !isRetryableD1Error(e)) ?? errors[0];
  }
}

// `onSession` runs the read on the session it was prepared on, `onPrimary` on
// the fresh one it is handed.
async function read<T>(ctx: RetryContext, label: string, onSession: () => Promise<T>, onPrimary: (primary: D1DatabaseSession) => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const last = attempt >= DELAYS_MS.length;
    try {
      const pending = ctx.route.stuck && ctx.openPrimary ? firstAnswer([onSession(), onPrimary(ctx.openPrimary())]) : onSession();
      return await (last ? pending : withLimit(pending, ctx.attemptLimitMs));
    } catch (err) {
      if (last || !isRetryableD1Error(err)) throw err;
      ctx.route.stuck = true;
      const delay = DELAYS_MS[attempt]! * (1 + Math.random() * 0.5);
      console.warn(`d1Retry: retrying read after "${err instanceof Error ? err.message : String(err)}" (attempt ${attempt + 2}): ${label}`);
      await ctx.sleep(delay);
    }
  }
}

function proxy<T extends object>(target: T, override: (prop: PropertyKey, method: Function) => Function | undefined): T {
  const wrapped = new Proxy(target, {
    get(t, prop) {
      const value: unknown = Reflect.get(t, prop, t);
      if (typeof value !== "function") return value;
      return override(prop, value) ?? value.bind(t);
    },
  });
  INNER.set(wrapped, target);
  return wrapped;
}

function retryingStatement(statement: D1PreparedStatement, recipe: Recipe, ctx: RetryContext): D1PreparedStatement {
  if (statement === null || typeof statement !== "object") return statement;
  const readOnly = isReadOnlySql(recipe.sql);
  const wrapped = proxy(statement, (prop, method) => {
    if (prop === "bind") return (...values: unknown[]) => retryingStatement(method.apply(statement, values), { sql: recipe.sql, params: values }, ctx);
    if (readOnly && RUNS.has(prop)) {
      return (...args: unknown[]) =>
        read(
          ctx,
          recipe.sql.trim().slice(0, 120),
          () => method.apply(statement, args),
          (primary) => {
            const again = prepareOn(primary, recipe);
            return (Reflect.get(again, prop, again) as Function).apply(again, args);
          },
        );
    }
    return undefined;
  });
  RECIPE.set(wrapped, recipe);
  return wrapped;
}

export function retryReads(session: D1DatabaseSession, options: RetryOptions = {}): D1DatabaseSession {
  if (session === null || typeof session !== "object") return session;
  const ctx: RetryContext = {
    sleep: options.sleep ?? defaultSleep,
    openPrimary: options.openPrimary,
    route: options.route ?? { stuck: false },
    attemptLimitMs: options.attemptLimitMs ?? ATTEMPT_LIMIT_MS,
  };
  return proxy(session, (prop, method) => {
    if (prop === "prepare") return (query: string) => retryingStatement(method.call(session, query), { sql: query, params: null }, ctx);
    if (prop === "batch") {
      return (statements: D1PreparedStatement[]) => {
        const onSession = () => method.call(session, statements.map((s) => unwrapRetrying(s)));
        const recipes = statements.map((s) => RECIPE.get(s)).filter((r) => r !== undefined && isReadOnlySql(r.sql)) as Recipe[];
        if (statements.length === 0 || recipes.length < statements.length) return onSession();
        return read(ctx, `batch of ${statements.length}`, onSession, (primary) => primary.batch(recipes.map((r) => prepareOn(primary, r))));
      };
    }
    return undefined;
  });
}
