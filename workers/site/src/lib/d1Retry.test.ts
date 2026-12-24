import { afterEach, describe, expect, it, vi } from "vitest";
import { isReadOnlySql, isRetryableD1Error, retryReads, unwrapRetrying } from "./d1Retry";

afterEach(() => {
  vi.restoreAllMocks();
});

// The error GIVEFOOD2-SITE-2 recorded, word for word.
const LOST = () => new Error("D1_ERROR: Network connection lost");

interface Call {
  sql: string;
  params: unknown[];
  method: string;
  self: unknown;
}

// A session double whose statements fail with the given errors, in order, and
// then answer. Records every attempt and the `this` it ran with.
function failingSession(failures: Error[]) {
  const calls: Call[] = [];
  const batches: { statements: unknown[]; self: unknown }[] = [];
  const queue = [...failures];
  const attempt = async (call: Call) => {
    calls.push(call);
    const next = queue.shift();
    if (next) throw next;
    return { ok: call.sql };
  };
  const statement = (sql: string, params: unknown[]): object => {
    const s: Record<string, unknown> = {
      bind: (...values: unknown[]) => statement(sql, values),
    };
    for (const method of ["first", "all", "run", "raw"]) {
      s[method] = function (this: unknown) {
        return attempt({ sql, params, method, self: this });
      };
    }
    return s;
  };
  const session = {
    prepare: (sql: string) => statement(sql, []),
    batch(this: unknown, statements: unknown[]) {
      batches.push({ statements, self: this });
      const next = queue.shift();
      return next ? Promise.reject(next) : Promise.resolve(statements.map(() => ({ results: [] })));
    },
    getBookmark: () => "bookmark",
  };
  return { session: session as unknown as D1DatabaseSession, calls, batches };
}

function recordSleep() {
  const slept: number[] = [];
  return { slept, sleep: async (ms: number) => void slept.push(ms) };
}

describe("a read that D1 fails with a transient error", () => {
  it("is tried again after a backoff, and answers once D1 does", async () => {
    const db = failingSession([LOST(), LOST()]);
    const { slept, sleep } = recordSleep();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const row = await retryReads(db.session, { sleep }).prepare("SELECT * FROM foodbank WHERE slug = ?").bind("braintree-area").first();

    expect(row).toEqual({ ok: "SELECT * FROM foodbank WHERE slug = ?" });
    expect(db.calls).toHaveLength(3);
    expect(db.calls.every((c) => c.params[0] === "braintree-area")).toBe(true);
    expect(slept).toHaveLength(2);
    expect(slept[0]).toBeGreaterThanOrEqual(100);
    expect(slept[0]).toBeLessThanOrEqual(150);
    expect(slept[1]).toBeGreaterThanOrEqual(300);
    expect(slept[1]).toBeLessThanOrEqual(450);
  });

  it("gives up after two retries and throws the last error unchanged", async () => {
    const last = LOST();
    const db = failingSession([LOST(), LOST(), last, LOST()]);
    const { sleep } = recordSleep();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const run = retryReads(db.session, { sleep }).prepare("SELECT 1").all();

    await expect(run).rejects.toBe(last);
    expect(db.calls).toHaveLength(3);
  });

  it("logs a warning for each retry, so how often it happens is visible", async () => {
    const db = failingSession([LOST()]);
    const { sleep } = recordSleep();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await retryReads(db.session, { sleep }).prepare("SELECT 1").first();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("Network connection lost");
  });

  it("runs every attempt on the statement D1 gave back, as `this`", async () => {
    const db = failingSession([LOST()]);
    const { sleep } = recordSleep();
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const statement = retryReads(db.session, { sleep }).prepare("SELECT 1");
    await statement.raw();

    expect(db.calls[0]!.self).toBe(unwrapRetrying(statement));
    expect(db.calls[1]!.self).toBe(unwrapRetrying(statement));
  });
});

// A session that logs what runs on it and answers with `answer`: a value, an
// error to throw, or "hang" for a replica that never says anything.
function namedSession(name: string, answers: unknown[], log: string[]) {
  const reply = async () => {
    const answer = answers.length > 1 ? answers.shift() : answers[0];
    if (answer === "hang") return new Promise(() => {});
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const statement = (sql: string, params: unknown[] | null): object => {
    const s: Record<string, unknown> = { sql, params, bind: (...values: unknown[]) => statement(sql, values) };
    for (const method of ["first", "all", "run", "raw"]) {
      s[method] = (...args: unknown[]) => {
        log.push(`${name} ${method}(${args.join()}) ${sql} [${params === null ? "unbound" : params.join()}]`);
        return reply();
      };
    }
    return s;
  };
  return {
    prepare: (sql: string) => statement(sql, null),
    batch: (statements: { sql: string; params: unknown[] | null }[]) => {
      log.push(`${name} batch ${statements.map((s) => `${s.sql} [${s.params === null ? "unbound" : s.params.join()}]`).join("; ")}`);
      return reply();
    },
  } as unknown as D1DatabaseSession;
}

describe("an instance that has stopped answering", () => {
  const quick = { sleep: async () => {}, attemptLimitMs: 10 };

  function setUp(answers: { session: unknown[]; primary: unknown[] }) {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const log: string[] = [];
    const options = { ...quick, openPrimary: () => namedSession("primary", answers.primary, log) };
    return { log, options, session: () => namedSession("session", answers.session, log) };
  }

  it("is given up on, and the read answered by the primary with the same SQL, values and arguments", async () => {
    const { log, options, session } = setUp({ session: ["hang"], primary: ["row"] });

    const row = await retryReads(session(), options).prepare("SELECT name FROM foodbank WHERE slug = ?").bind("salisbury").first("name");

    expect(row).toBe("row");
    expect(log).toEqual([
      "session first(name) SELECT name FROM foodbank WHERE slug = ? [salisbury]",
      "session first(name) SELECT name FROM foodbank WHERE slug = ? [salisbury]",
      "primary first(name) SELECT name FROM foodbank WHERE slug = ? [salisbury]",
    ]);
  });

  // 23 Dec 2026: the primary was the one that was stuck.
  it("is answered by the session's second go when the primary is the stuck one", async () => {
    const { options, session } = setUp({ session: ["hang", "row"], primary: ["hang"] });

    await expect(retryReads(session(), options).prepare("SELECT 1").all()).resolves.toBe("row");
  });

  it("does not let one place failing hide the other one's answer", async () => {
    const { options, session } = setUp({ session: [LOST()], primary: ["row"] });

    await expect(retryReads(session(), options).prepare("SELECT 1").all()).resolves.toBe("row");
  });

  it("throws D1's own error when neither place answers", async () => {
    const last = LOST();
    const { options, session } = setUp({ session: ["hang", "hang", last], primary: ["hang", new Error("D1_ERROR: Replica disconnected from primary.")] });

    await expect(retryReads(session(), options).prepare("SELECT 1").all()).rejects.toBe(last);
  });

  it("is given up on for a batch too, with every statement prepared again", async () => {
    const { log, options, session } = setUp({ session: ["hang"], primary: ["rows"] });
    const db = retryReads(session(), options);

    await expect(db.batch([db.prepare("SELECT 1"), db.prepare("SELECT ?").bind(2)])).resolves.toBe("rows");

    expect(log.at(-1)).toBe("primary batch SELECT 1 [unbound]; SELECT ? [2]");
  });

  it("costs the request one wait: later reads ask both places at once, in this session or another", async () => {
    const { log, options, session } = setUp({ session: ["hang"], primary: ["row"] });
    const route = { stuck: false };
    await retryReads(session(), { ...options, route }).prepare("SELECT 1").all();
    log.length = 0;

    await retryReads(session(), { ...options, route, attemptLimitMs: 60_000 }).prepare("SELECT 2").all();

    expect(log).toEqual(["session all() SELECT 2 [unbound]", "primary all() SELECT 2 [unbound]"]);
  });

  it("leaves writes on their own session, once", async () => {
    const { log, options, session } = setUp({ session: ["written"], primary: ["written"] });

    await retryReads(session(), { ...options, route: { stuck: true } }).prepare("UPDATE foodbank SET name = ?").bind("x").run();

    expect(log).toEqual(["session run() UPDATE foodbank SET name = ? [x]"]);
  });

  it("puts no limit on the last attempt, or on a write", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let runs = 0;
    const slow = () => (runs++, new Promise((resolve) => setTimeout(() => resolve("slow"), 60)));
    const session = { prepare: () => ({ all: slow, run: slow }) } as unknown as D1DatabaseSession;

    await expect(retryReads(session, quick).prepare("SELECT 1").all()).resolves.toBe("slow");
    expect(runs).toBe(3);
    runs = 0;
    await expect(retryReads(session, quick).prepare("UPDATE t SET a = 1").run()).resolves.toBe("slow");
    expect(runs).toBe(1);
  });
});

describe("what is not retried", () => {
  it("an error that is not a transient one", async () => {
    const boom = new Error("D1_ERROR: no such column: nope: SQLITE_ERROR");
    const db = failingSession([boom]);
    const { slept, sleep } = recordSleep();

    await expect(retryReads(db.session, { sleep }).prepare("SELECT nope FROM foodbank").first()).rejects.toBe(boom);
    expect(db.calls).toHaveLength(1);
    expect(slept).toEqual([]);
  });

  // A write that lost its connection may still have been committed.
  it.each([
    "INSERT INTO hit (path) VALUES (?)",
    "UPDATE foodbank SET modified = ? WHERE id = ?",
    "DELETE FROM need WHERE id = ?",
    "WITH old AS (SELECT id FROM need) DELETE FROM need WHERE id IN old",
  ])("a write: %s", async (sql) => {
    const db = failingSession([LOST()]);
    const { sleep } = recordSleep();

    await expect(retryReads(db.session, { sleep }).prepare(sql).bind(1).run()).rejects.toThrow("Network connection lost");
    expect(db.calls).toHaveLength(1);
  });
});

describe("batch()", () => {
  it("retries a batch of reads, handing D1 its own statements", async () => {
    const db = failingSession([LOST()]);
    const { sleep } = recordSleep();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const session = retryReads(db.session, { sleep });
    const statements = [session.prepare("SELECT 1"), session.prepare("SELECT 2").bind(2)];

    const results = await session.batch(statements);

    expect(results).toHaveLength(2);
    expect(db.batches).toHaveLength(2);
    expect(db.batches[1]!.statements).toEqual(statements.map((s) => unwrapRetrying(s)));
    expect(db.batches[1]!.statements[0]).not.toBe(statements[0]);
    expect(db.batches[1]!.self).toBe(db.session);
  });

  it("does not retry a batch with a write in it", async () => {
    const db = failingSession([LOST()]);
    const { sleep } = recordSleep();
    const session = retryReads(db.session, { sleep });

    await expect(session.batch([session.prepare("SELECT 1"), session.prepare("UPDATE foodbank SET name = ?").bind("x")])).rejects.toThrow("Network connection lost");
    expect(db.batches).toHaveLength(1);
  });
});

describe("the session itself", () => {
  it("passes getBookmark() through to the session", () => {
    const db = failingSession([]);

    expect(retryReads(db.session).getBookmark()).toBe("bookmark");
  });

  it("hands back anything that is not a session as it is", () => {
    expect(retryReads(undefined as unknown as D1DatabaseSession)).toBeUndefined();
  });
});

describe("isRetryableD1Error", () => {
  it.each([
    "D1_ERROR: Network connection lost",
    "D1_ERROR: Internal error in D1 DB storage caused object to be reset.",
    "D1_ERROR: Internal error while starting up D1 DB storage caused object to be reset.",
    "D1_ERROR: Durable Object reset because its code was updated.",
    "D1_ERROR: Replica disconnected from primary.",
    "D1_ERROR: D1 DB storage operation exceeded timeout which caused object to be reset.",
    "D1_ERROR: Cannot resolve D1 DB due to transient issue on remote node.",
    "D1_ERROR: D1 DB exceeded its CPU time limit and was reset.",
  ])("retries %s", (message) => {
    expect(isRetryableD1Error(new Error(message))).toBe(true);
  });

  it.each(["D1_ERROR: UNIQUE constraint failed: foodbank.slug", "D1_ERROR: no such column: nope: SQLITE_ERROR"])("does not retry %s", (message) => {
    expect(isRetryableD1Error(new Error(message))).toBe(false);
  });
});

describe("isReadOnlySql", () => {
  it.each(["SELECT 1", "\n    SELECT id FROM foodbank", "select replace(name, ' ', '-') from foodbank", "WITH x AS (SELECT 1) SELECT * FROM x", "EXPLAIN QUERY PLAN SELECT 1", "SELECT updated_at, deleted FROM t"])(
    "reads: %s",
    (sql) => {
      expect(isReadOnlySql(sql)).toBe(true);
    },
  );

  it.each(["INSERT INTO t VALUES (1)", "UPDATE t SET a = 1", "DELETE FROM t", "PRAGMA table_info(t)", "WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x", "REPLACE INTO t VALUES (1)"])(
    "writes or might: %s",
    (sql) => {
      expect(isReadOnlySql(sql)).toBe(false);
    },
  );
});
