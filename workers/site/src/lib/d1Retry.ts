// Retries a read that D1 failed with a transient error, a little later.
//
// GIVEFOOD2-SITE-2 (Sentry, 17 Dec 2026): a donation point page 500'd with
// "D1_ERROR: Network connection lost" on a plain SELECT. D1 already retries
// read-only queries twice on its own, straight away (Cloudflare changelog,
// 11 Sep 2025), so that error had survived three attempts in a row. What
// Cloudflare's "Retry queries" page still recommends on top is a retry in the
// application with a backoff, so the next attempt lands after the blip rather
// than inside it. That is this module: two more attempts, about 100 ms and
// 300 ms later, and only for the error messages that page lists as transient.
//
// READS ONLY. A write that fails this way may still have been committed, and
// repeating an INSERT or an UPDATE that adds to a counter would apply it
// twice. So only a statement whose SQL starts with SELECT, WITH or EXPLAIN and
// has no INSERT, UPDATE or DELETE in it is retried, and a batch only when
// every statement in it is. Everything else fails exactly as before.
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
// gets back the statements it was given before they were wrapped.

const RETRYABLE = [
  "Network connection lost",
  "storage caused object to be reset",
  "reset because its code was updated",
  "Replica disconnected from primary",
];

const DELAYS_MS = [100, 300];

const RUNS = new Set<PropertyKey>(["first", "all", "run", "raw"]);

export interface RetryOptions {
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function isRetryableD1Error(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return RETRYABLE.some((text) => message.includes(text));
}

export function isReadOnlySql(sql: string): boolean {
  return /^\s*(select|with|explain)\b/i.test(sql) && !/\b(insert|update|delete)\b/i.test(sql);
}

// Wrapper -> what it wraps. Lets batch() hand D1 its own statements, and lets
// tests see which session a wrapper stands for.
const INNER = new WeakMap<object, object>();
const SQL = new WeakMap<object, string>();

export function unwrapRetrying<T>(value: T): T {
  return (value !== null && typeof value === "object" ? (INNER.get(value) as T | undefined) : undefined) ?? value;
}

async function withRetries<T>(work: () => Promise<T>, label: string, sleep: (ms: number) => Promise<void>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await work();
    } catch (err) {
      if (attempt >= DELAYS_MS.length || !isRetryableD1Error(err)) throw err;
      const delay = DELAYS_MS[attempt]! * (1 + Math.random() * 0.5);
      console.warn(`d1Retry: retrying read after "${err instanceof Error ? err.message : String(err)}" (attempt ${attempt + 2}): ${label}`);
      await sleep(delay);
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

function retryingStatement(statement: D1PreparedStatement, sql: string, sleep: (ms: number) => Promise<void>): D1PreparedStatement {
  if (statement === null || typeof statement !== "object") return statement;
  const readOnly = isReadOnlySql(sql);
  const wrapped = proxy(statement, (prop, method) => {
    if (prop === "bind") return (...values: unknown[]) => retryingStatement(method.apply(statement, values), sql, sleep);
    if (readOnly && RUNS.has(prop)) return (...args: unknown[]) => withRetries(() => method.apply(statement, args), sql.trim().slice(0, 120), sleep);
    return undefined;
  });
  SQL.set(wrapped, sql);
  return wrapped;
}

export function retryReads(session: D1DatabaseSession, options: RetryOptions = {}): D1DatabaseSession {
  if (session === null || typeof session !== "object") return session;
  const sleep = options.sleep ?? defaultSleep;
  return proxy(session, (prop, method) => {
    if (prop === "prepare") return (query: string) => retryingStatement(method.call(session, query), query, sleep);
    if (prop === "batch") {
      return (statements: D1PreparedStatement[]) => {
        const inner = statements.map((s) => (INNER.get(s) as D1PreparedStatement | undefined) ?? s);
        const readOnly = statements.length > 0 && statements.every((s) => isReadOnlySql(SQL.get(s) ?? ""));
        const run = () => method.call(session, inner);
        return readOnly ? withRetries(run, `batch of ${statements.length}`, sleep) : run();
      };
    }
    return undefined;
  });
}
