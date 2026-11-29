import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import {
  handleMcp,
  LEGACY_VERSIONS,
  MAX_BODY_BYTES,
  MODERN_VERSIONS,
  NOT_ALLOWED_TEXT,
  TOOL_FAILURE_TEXT,
  ToolError,
  type JsonObject,
  type ServerDef,
  type Tool,
  type ToolCallRecord,
} from "./mcp";

// lib/mcp.ts is the whole wire protocol of /mcp: every status code, header and
// JSON-RPC error a client sees comes from here, and routes/mcp.ts only adds
// tools. So these tests drive handleMcp() the way the Worker does -- a raw
// Request in, a Response out -- against a stub ServerDef with three tools (one
// that echoes, one that throws ToolError, one that throws a plain Error), and
// assert on status, headers and body exactly as a client would read them.
//
// The things most worth defending, because each is easy to "tidy" away:
//
//   1. The common headers (no-store, CORS) go on EVERY response, including
//      the 202/204/403/405/413/500 that are built outside the JSON-RPC path.
//      A browser-based client (MCP Inspector) that loses CORS on the 202 for
//      notifications/initialized cannot finish its handshake.
//   2. The two protocol eras are told apart per request. A modern
//      (2026-07-28) request must be held to the modern rules (headers must
//      match the body, no initialize/ping), and a legacy one must not be.
//   3. Tool failures are tool results (200, isError), never protocol errors,
//      and an unexpected Error never leaks its message to an anonymous caller.
//   4. The ctx factory (a D1 session in production) is only built when a tool
//      actually runs.
//   5. The body cap is in bytes and is enforced while reading: a chunked
//      body with no Content-Length is cancelled as soon as it passes
//      MAX_BODY_BYTES, never buffered whole first.

const URL_ = "https://www.givefood.org.uk/mcp";
const MODERN = MODERN_VERSIONS[0];
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPS = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const ALLOW_HEADERS =
  "content-type, accept, authorization, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id";

type Ctx = { tag: string };

const INFO = { name: "test-server", version: "1.2.3", title: "Test" };
const INSTRUCTIONS = "Use echo to echo.";

const echo: Tool<Ctx> = {
  name: "echo",
  title: "Echo",
  description: "Echoes its arguments.",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
  annotations: { readOnlyHint: true, openWorldHint: false },
  async run(args, ctx) {
    return { args: args as JsonObject, tag: ctx.tag };
  },
};
// An extra, non-function property: tools/list must not pass it through. (A
// test for "no run key" alone would be vacuous, because JSON.stringify drops
// functions anyway; this is what catches a `({ run, ...rest }) => rest`.)
const failsWithToolErrorDef = {
  name: "fails_tool_error",
  title: "Fails (ToolError)",
  description: "Throws a ToolError.",
  inputSchema: { type: "object" },
  annotations: { readOnlyHint: true },
  internalNote: "must not reach the wire",
  async run(): Promise<JsonObject> {
    throw new ToolError("No food bank called 'nowhere'. Try find_food_banks.");
  },
};
const failsWithToolError: Tool<Ctx> = failsWithToolErrorDef;
const failsWithError: Tool<Ctx> = {
  name: "fails_error",
  title: "Fails (Error)",
  description: "Throws a plain Error.",
  inputSchema: { type: "object" },
  annotations: { readOnlyHint: true },
  async run() {
    throw new Error("D1_ERROR: secret internal detail");
  },
};

const SERVER: ServerDef<Ctx> = { info: INFO, instructions: INSTRUCTIONS, tools: [echo, failsWithToolError, failsWithError] };

let ctxFactory: MockInstance<() => Ctx> & (() => Ctx);
let consoleError: MockInstance<typeof console.error>;

beforeEach(() => {
  ctxFactory = vi.fn(() => ({ tag: "ctx-built" }));
  consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  consoleError.mockRestore();
});

function req(init: { method?: string; headers?: Record<string, string>; body?: string } = {}): Request {
  return new Request(URL_, { method: init.method ?? "POST", headers: init.headers, body: init.body });
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return req({
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

// A legacy JSON-RPC request with a numeric id.
function rpc(method: string, params?: unknown, id: unknown = 1): Record<string, unknown> {
  const msg: Record<string, unknown> = { jsonrpc: "2.0", id, method };
  if (params !== undefined) msg.params = params;
  return msg;
}

// A well-formed modern (2026-07-28) request: version + capabilities in _meta,
// and the three headers that must mirror the body.
function modern(
  method: string,
  params: Record<string, unknown> = {},
  overrides: { headers?: Record<string, string | null>; meta?: Record<string, unknown> } = {},
): Request {
  const meta = { [META_VERSION]: MODERN, [META_CAPS]: {}, ...overrides.meta };
  const headers: Record<string, string | null> = { "MCP-Protocol-Version": MODERN, "Mcp-Method": method };
  if (method === "tools/call") headers["Mcp-Name"] = String(params.name);
  Object.assign(headers, overrides.headers);
  const clean = Object.fromEntries(Object.entries(headers).filter((e): e is [string, string] => e[1] !== null));
  return post(rpc(method, { ...params, _meta: meta }), clean);
}

const run = (r: Request, server: ServerDef<Ctx> = SERVER) => handleMcp(r, server, ctxFactory);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function json(res: Response): Promise<any> {
  expect(res.headers.get("Content-Type")).toBe("application/json");
  return JSON.parse(await res.text());
}

function expectCommonHeaders(res: Response) {
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(res.headers.get("Access-Control-Allow-Methods")).toBe("POST, OPTIONS");
  expect(res.headers.get("Access-Control-Allow-Headers")).toBe(ALLOW_HEADERS);
  expect(res.headers.get("Access-Control-Max-Age")).toBe("86400");
  // Stateless: a session id would make a legacy client echo it back and a
  // modern one treat the server as broken.
  expect(res.headers.has("Mcp-Session-Id")).toBe(false);
}

describe("HTTP layer", () => {
  // The CORS preflight. A browser client sends this before every POST with a
  // custom header (Mcp-Method, MCP-Protocol-Version); anything but a 2xx with
  // the allow-* headers and the client never gets to POST.
  it("answers OPTIONS with 204, no body, and the CORS headers", async () => {
    const res = await run(req({ method: "OPTIONS", headers: { Origin: "https://inspector.example" } }));
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expectCommonHeaders(res);
  });

  // GET is what a person's browser sends for the address, and what a legacy
  // client sends to open an SSE stream; DELETE is a legacy session end. The
  // spec's answer for a server with neither is 405, and the body is the one
  // thing on this endpoint a human reads.
  it.each(["GET", "HEAD", "DELETE", "PUT", "PATCH"])("answers %s with 405, Allow, and the plain-text explanation", async (method) => {
    const res = await run(req({ method }));
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("POST, OPTIONS");
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe(NOT_ALLOWED_TEXT);
    expectCommonHeaders(res);
  });

  it("tells a person who opens the URL what it is for", () => {
    expect(NOT_ALLOWED_TEXT).toContain("https://www.givefood.org.uk/mcp");
  });

  // Content type is checked before the body is parsed, so a form post or a
  // text/plain probe never reaches JSON.parse.
  it.each([["text/plain"], ["application/x-www-form-urlencoded"], [null]])(
    "refuses Content-Type %s with 415",
    async (contentType) => {
      const headers: Record<string, string> = {};
      if (contentType) headers["Content-Type"] = contentType;
      const res = await run(req({ headers, body: JSON.stringify(rpc("ping")) }));
      expect(res.status).toBe(415);
      expect(await json(res)).toEqual({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Content-Type must be application/json" },
      });
      expectCommonHeaders(res);
    },
  );

  // Clients send "application/json; charset=utf-8" and some capitalise it;
  // an exact-match check would lock them out.
  it("accepts Content-Type with parameters and any case", async () => {
    const res = await run(req({ headers: { "Content-Type": "Application/JSON; charset=utf-8" }, body: JSON.stringify(rpc("ping")) }));
    expect(res.status).toBe(200);
    expect((await json(res)).result).toEqual({});
  });

  // A declared Content-Length over the limit is refused before the body is
  // read at all -- even before the content type is looked at.
  it("refuses a declared Content-Length over MAX_BODY_BYTES with 413, before reading the body", async () => {
    const r = req({ headers: { "Content-Type": "text/plain", "Content-Length": String(MAX_BODY_BYTES + 1) }, body: "{}" });
    const res = await run(r);
    expect(res.status).toBe(413);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } });
    expect(r.bodyUsed).toBe(false);
    expectCommonHeaders(res);
  });

  // Off-by-one guard on the declared length: exactly the limit is allowed.
  it("accepts a declared Content-Length of exactly MAX_BODY_BYTES", async () => {
    const res = await run(post(rpc("ping"), { "Content-Length": String(MAX_BODY_BYTES) }));
    expect(res.status).toBe(200);
  });

  // A chunked request has no Content-Length, so the body's own size is the
  // second check. Padded to exactly the limit and one over, to pin the edge.
  function pingOfLength(length: number, padChar = "x"): string {
    const shell = JSON.stringify(rpc("ping", { pad: "" }));
    return shell.replace('"pad":""', `"pad":"${padChar.repeat(length - shell.length)}"`);
  }
  it("refuses a body over MAX_BODY_BYTES with no Content-Length (413), and accepts exactly the limit", async () => {
    const over = req({ headers: { "Content-Type": "application/json" }, body: pingOfLength(MAX_BODY_BYTES + 1) });
    expect(over.headers.get("Content-Length")).toBeNull();
    const res = await run(over);
    expect(res.status).toBe(413);
    expect((await json(res)).error).toEqual({ code: -32600, message: "Request too large" });
    expectCommonHeaders(res);

    const atLimit = await run(req({ headers: { "Content-Type": "application/json" }, body: pingOfLength(MAX_BODY_BYTES) }));
    expect(atLimit.status).toBe(200);
  });

  // The cap is in BYTES, as the constant's name says. A check on text.length
  // (UTF-16 code units) would let a body of multi-byte characters through at
  // up to ~3x the limit: this one is exactly MAX_BODY_BYTES characters long
  // but twice that in UTF-8, and must be refused.
  it("measures an undeclared body in bytes, not characters: multi-byte text over the limit is 413", async () => {
    const body = pingOfLength(MAX_BODY_BYTES, "é"); // 2 bytes each in UTF-8
    expect(body.length).toBe(MAX_BODY_BYTES);
    expect(new TextEncoder().encode(body).length).toBeGreaterThan(MAX_BODY_BYTES);
    const res = await run(req({ headers: { "Content-Type": "application/json" }, body }));
    expect(res.status).toBe(413);
    expect((await json(res)).error).toEqual({ code: -32600, message: "Request too large" });
  });

  // ...and a multi-byte body UNDER the byte limit is decoded intact, so a
  // byte-counting reader that split a character across chunks, or decoded
  // each chunk on its own, would show up here as mangled text.
  it("decodes a multi-byte body under the limit intact", async () => {
    const res = await run(post(rpc("tools/call", { name: "echo", arguments: { text: "café ☕ ".repeat(500) } })));
    expect(res.status).toBe(200);
    expect((await json(res)).result.structuredContent.args.text).toBe("café ☕ ".repeat(500));
  });

  // A streamed body arrives in whatever chunks the network makes, and a
  // chunk boundary can fall inside a multi-byte character. The bytes must be
  // joined before decoding: decoding chunk by chunk would turn each half of
  // "é" into U+FFFD.
  it("decodes a streamed body whose chunks split a multi-byte character", async () => {
    const bytes = new TextEncoder().encode(JSON.stringify(rpc("tools/call", { name: "echo", arguments: { text: "café ☕" } })));
    const at = bytes.indexOf(0xc3) + 1; // between the two bytes of "é"
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, at));
        controller.enqueue(bytes.slice(at));
        controller.close();
      },
    });
    const r = new Request(URL_, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const res = await run(r);
    expect(res.status).toBe(200);
    expect((await json(res)).result.structuredContent.args.text).toBe("café ☕");
  });

  // A chunked body with no Content-Length is read chunk by chunk and given
  // up on as soon as it passes the limit. Without that, req.text() would
  // buffer all of an arbitrarily long stream before anything was checked;
  // this stream would go on for 10 MB, and the reader must stop pulling
  // within a chunk of the limit and cancel the rest.
  it("stops reading a streamed body with no Content-Length once it passes the limit (413), and cancels it", async () => {
    const CHUNK = 4096;
    const TOTAL_CHUNKS = 2560; // 10 MB if read to the end
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (pulled >= TOTAL_CHUNKS) {
            controller.close();
            return;
          }
          pulled++;
          controller.enqueue(new Uint8Array(CHUNK).fill(0x20)); // spaces: still "JSON-ish" if ever parsed
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const r = new Request(URL_, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    expect(r.headers.get("Content-Length")).toBeNull();
    const res = await run(r);
    expect(res.status).toBe(413);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } });
    expectCommonHeaders(res);
    // 16 chunks reach exactly the limit, the 17th passes it. Allow a little
    // slack for read-ahead, but nowhere near the 2,560 a full read pulls.
    expect(pulled).toBeGreaterThan(MAX_BODY_BYTES / CHUNK);
    expect(pulled).toBeLessThanOrEqual(MAX_BODY_BYTES / CHUNK + 3);
    expect(cancelled).toBe(true);
    expect(ctxFactory).not.toHaveBeenCalled();
  });

  it("answers unparseable JSON with 400 / -32700", async () => {
    const res = await run(post('{"jsonrpc": "2.0", "id": 1, "method": "ping"'));
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    expectCommonHeaders(res);
  });

  // Batches were removed from MCP in 2025-06-18; answering each element would
  // invent behaviour no client expects.
  it("refuses a JSON-RPC batch with 400 / -32600", async () => {
    const res = await run(post([rpc("ping", undefined, 1), rpc("ping", undefined, 2)]));
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "JSON-RPC batching is not supported" },
    });
  });

  it.each([["a string", '"ping"'], ["a number", "42"], ["null", "null"]])("refuses a body that is %s with 400 / -32600", async (_, body) => {
    const res = await run(post(body));
    expect(res.status).toBe(400);
    expect((await json(res)).error).toEqual({ code: -32600, message: "Invalid Request" });
  });

  it("refuses a request without jsonrpc 2.0 or without a string method, keeping a valid id", async () => {
    for (const msg of [{ id: 7, method: "ping" }, { jsonrpc: "1.0", id: 7, method: "ping" }, { jsonrpc: "2.0", id: 7, method: 5 }]) {
      const res = await run(post(msg));
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32600, message: "Invalid Request" } });
    }
  });

  // notifications/initialized is the second message of every legacy
  // handshake. Anything but 202-with-no-body and the SDK clients fail it.
  it("answers a notification with 202 and an empty body", async () => {
    const res = await run(post({ jsonrpc: "2.0", method: "notifications/initialized" }));
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(res.headers.get("Content-Type")).toBeNull();
    expectCommonHeaders(res);
  });

  // MCP says a request id MUST NOT be null, and only a request with NO id
  // member is a notification. Answering `id: null` with a silent 202 would
  // leave a client that sent it waiting forever for a result; a 400 tells it
  // what went wrong. The request must not run.
  it("refuses id: null with 400 / -32600, id null, rather than treating it as a notification", async () => {
    const res = await run(post(rpc("tools/call", { name: "echo" }, null)));
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    expectCommonHeaders(res);
    expect(ctxFactory).not.toHaveBeenCalled();
  });

  // The other side of the same line: a notification is told apart by the id
  // member being ABSENT, so an `id in message` or `id == null` check would
  // break one of these two tests.
  it("still answers a request with no id member as a notification (202), even for a request-only method", async () => {
    const res = await run(post({ jsonrpc: "2.0", method: "tools/call", params: { name: "echo" } }));
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expect(ctxFactory).not.toHaveBeenCalled();
  });

  // A legacy client answering a server-to-client request (this server never
  // makes one) must not get an error back for it.
  it.each([
    ["a result", { jsonrpc: "2.0", id: 3, result: {} }],
    ["an error", { jsonrpc: "2.0", id: 3, error: { code: -1, message: "no" } }],
  ])("accepts a client JSON-RPC response carrying %s with 202 and an empty body", async (_, msg) => {
    const res = await run(post(msg));
    expect(res.status).toBe(202);
    expect(await res.text()).toBe("");
    expectCommonHeaders(res);
  });

  it.each([["an array", [1, 2]], ["a string", "x"], ["null", null], ["a number", 3]])(
    "refuses params that are %s with 400 / -32600",
    async (_, params) => {
      const res = await run(post({ jsonrpc: "2.0", id: 9, method: "tools/list", params }));
      expect(res.status).toBe(400);
      expect(await json(res)).toEqual({ jsonrpc: "2.0", id: 9, error: { code: -32600, message: "params must be an object" } });
    },
  );

  // An id that is not a string or number cannot be echoed, so the error goes
  // back with id null -- and the request must not run.
  it.each([["true", true], ["an object", { a: 1 }], ["an array", [1]]])("refuses an id that is %s with 400 / -32600, id null", async (_, id) => {
    const res = await run(post(rpc("tools/call", { name: "echo" }, id)));
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
    expect(ctxFactory).not.toHaveBeenCalled();
  });

  it("echoes string and numeric ids unchanged", async () => {
    expect((await json(await run(post(rpc("ping", undefined, "abc-1"))))).id).toBe("abc-1");
    expect((await json(await run(post(rpc("ping", undefined, 0))))).id).toBe(0);
    expect((await json(await run(post(rpc("ping", undefined, 2.5))))).id).toBe(2.5);
  });

  // The spec says clients SHOULD send Accept: application/json,
  // text/event-stream; some hand-rolled ones send nothing. They get JSON.
  it("answers 200 JSON when Accept is missing", async () => {
    const res = await run(req({ headers: { "Content-Type": "application/json" }, body: JSON.stringify(rpc("ping")) }));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });
});

describe("Origin (the spec's DNS-rebinding rule)", () => {
  // Any real web origin is fine for a public, credential-less server --
  // including a local MCP Inspector on http://localhost:6274.
  it.each([["absent", null], ["https", "https://x.example"], ["local inspector", "http://localhost:6274"]])(
    "allows an Origin that is %s",
    async (_, origin) => {
      const res = await run(post(rpc("ping"), origin ? { Origin: origin } : {}));
      expect(res.status).toBe(200);
    },
  );

  // "null" is what a sandboxed iframe or file:// page sends.
  it.each([["null"], ["garbage"], ["file:///etc/passwd"], ["chrome-extension://abcdef"]])(
    "refuses Origin %s with 403 / -32600, on every method",
    async (origin) => {
      for (const r of [post(rpc("ping"), { Origin: origin }), req({ method: "OPTIONS", headers: { Origin: origin } }), req({ method: "GET", headers: { Origin: origin } })]) {
        const res = await run(r);
        expect(res.status).toBe(403);
        expect(await json(res)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Origin" } });
        expectCommonHeaders(res);
      }
    },
  );
});

describe("legacy era (initialize-based, 2025 revisions)", () => {
  // Each legacy client must get back the version it asked for, or it
  // disconnects (the SDKs check the echoed version against their own list).
  it.each(LEGACY_VERSIONS.map((v) => [v]))("initialize echoes protocolVersion %s", async (version) => {
    const res = await run(post(rpc("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "c", version: "1" } })));
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: version, capabilities: { tools: {} }, serverInfo: INFO, instructions: INSTRUCTIONS },
    });
    expectCommonHeaders(res);
  });

  // An unknown version, a future one, the modern one asked for via the old
  // handshake, or none at all: answer with the newest legacy version, as the
  // spec's negotiation says, and let the client decide.
  it.each([["2024-11-05"], ["2099-01-01"], [MODERN], [42], [undefined]])("initialize with protocolVersion %s answers 2025-11-25", async (version) => {
    const res = await run(post(rpc("initialize", { protocolVersion: version, capabilities: {} })));
    const body = await json(res);
    expect(body.result.protocolVersion).toBe("2025-11-25");
    expect(body.result.resultType).toBeUndefined();
    expect(body.result._meta).toBeUndefined();
  });

  it("answers ping with an empty result", async () => {
    const res = await run(post(rpc("ping")));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });

  // A legacy header must be allowed and must not switch the request to the
  // modern rules.
  it.each(LEGACY_VERSIONS.map((v) => [v]))("accepts MCP-Protocol-Version %s and stays legacy", async (version) => {
    const res = await run(post(rpc("ping"), { "MCP-Protocol-Version": version }));
    expect(res.status).toBe(200);
    expect((await json(res)).result).toEqual({});
  });

  // A header naming a version that is neither legacy nor modern-or-later.
  it.each([["2024-11-05"], ["2026-01-01"], ["1"]])("refuses an unsupported MCP-Protocol-Version %s with 400 / -32600", async (version) => {
    const res = await run(post(rpc("ping"), { "MCP-Protocol-Version": version }));
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32600, message: `Unsupported MCP-Protocol-Version: ${version}` },
    });
  });

  // CURRENT BEHAVIOUR: the era test compares header strings lexically, so a
  // header that is garbage text (or any future date) sorts after 2026-07-28
  // and the request is held to the modern rules -- it is still a 400, but
  // with the modern "missing _meta" error rather than "Unsupported
  // MCP-Protocol-Version". Pinned; still a 400, which is what matters.
  it.each([["garbage"], ["2099-01-01"]])("treats MCP-Protocol-Version %s as modern (pinned)", async (version) => {
    const res = await run(post(rpc("ping"), { "MCP-Protocol-Version": version }));
    expect(res.status).toBe(400);
    expect((await json(res)).error).toEqual({ code: -32602, message: `Missing _meta["${META_VERSION}"]` });
  });

  // Legacy clients must get -32601 at 200 (the JSON-RPC norm); 404 is only
  // the modern revision's rule.
  it("answers an unknown method with 200 / -32601", async () => {
    const res = await run(post(rpc("resources/list")));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found: resources/list" } });
  });

  // Exactly the five public fields, in definition order: run() and any
  // other property on the Tool object stay server-side, and order is how a
  // model sees the tools.
  it("lists tools with exactly name/title/description/inputSchema/annotations, in order", async () => {
    const res = await run(post(rpc("tools/list")));
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.result.tools.map((t: { name: string }) => t.name)).toEqual(["echo", "fails_tool_error", "fails_error"]);
    for (const t of body.result.tools) expect(Object.keys(t)).toEqual(["name", "title", "description", "inputSchema", "annotations"]);
    expect(body.result.tools[0]).toEqual({
      name: "echo",
      title: "Echo",
      description: "Echoes its arguments.",
      inputSchema: echo.inputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    });
    expect(failsWithToolErrorDef.internalNote).toBeDefined(); // the stub really has the extra key
    expect(JSON.stringify(body)).not.toContain("internalNote");
    // The modern-only cache hints stay out of legacy answers.
    expect(Object.keys(body.result)).toEqual(["tools"]);
  });

  // server/discover is not era-gated: a legacy client probing it gets the
  // discovery document, just without the modern envelope.
  it("answers server/discover without the modern envelope", async () => {
    const body = await json(await run(post(rpc("server/discover"))));
    expect(body.result.supportedVersions).toEqual([...MODERN_VERSIONS, ...LEGACY_VERSIONS]);
    expect(body.result.resultType).toBeUndefined();
  });
});

describe("modern era (2026-07-28, stateless)", () => {
  it("server/discover returns versions, capabilities, info, instructions and cache hints", async () => {
    const res = await run(modern("server/discover"));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        resultType: "complete",
        _meta: { [META_SERVER_INFO]: INFO },
        supportedVersions: ["2026-07-28", "2025-11-25", "2025-06-18", "2025-03-26"],
        capabilities: { tools: {} },
        serverInfo: INFO,
        instructions: INSTRUCTIONS,
        ttlMs: 3600000,
        cacheScope: "public",
      },
    });
    expectCommonHeaders(res);
  });

  // Every modern result carries resultType and serverInfo in _meta -- there
  // is no initialize to have told the client who the server is.
  it("puts resultType and _meta serverInfo on tools/list and tools/call results", async () => {
    const list = await json(await run(modern("tools/list")));
    expect(list.result.resultType).toBe("complete");
    expect(list.result._meta).toEqual({ [META_SERVER_INFO]: INFO });
    expect(list.result.ttlMs).toBe(3600000);
    expect(list.result.cacheScope).toBe("public");
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(["echo", "fails_tool_error", "fails_error"]);

    const call = await json(await run(modern("tools/call", { name: "echo", arguments: { text: "hi" } })));
    expect(call.result.resultType).toBe("complete");
    expect(call.result._meta).toEqual({ [META_SERVER_INFO]: INFO });
    expect(call.result.structuredContent).toEqual({ args: { text: "hi" }, tag: "ctx-built" });
  });

  it("refuses a modern request without clientCapabilities with 400 / -32602", async () => {
    const res = await run(modern("tools/list", {}, { meta: { [META_CAPS]: undefined } }));
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: `Missing _meta["${META_CAPS}"]` } });
  });

  // A modern header with no _meta version at all.
  it("refuses a modern header with no _meta version with 400 / -32602", async () => {
    const res = await run(post(rpc("tools/list"), { "MCP-Protocol-Version": MODERN, "Mcp-Method": "tools/list" }));
    expect(res.status).toBe(400);
    expect((await json(res)).error).toEqual({ code: -32602, message: `Missing _meta["${META_VERSION}"]` });
  });

  // The modern client retries with a version from data.supported, so the
  // list must be there and complete.
  it("refuses an unsupported _meta version with 400 / -32022 and data.supported", async () => {
    const res = await run(modern("tools/list", {}, { meta: { [META_VERSION]: "2027-01-01" }, headers: { "MCP-Protocol-Version": "2027-01-01" } }));
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32022,
        message: "Unsupported protocol version",
        data: { supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS], requested: "2027-01-01" },
      },
    });
  });

  // CURRENT BEHAVIOUR: a legacy version named in _meta is refused as
  // "unsupported" with a data.supported list that contains that very
  // version. The client can recover (it falls back to initialize), so this
  // is cosmetic. Pinned.
  it("refuses a legacy version named in _meta with -32022 (pinned)", async () => {
    const res = await run(modern("tools/list", {}, { meta: { [META_VERSION]: "2025-11-25" }, headers: { "MCP-Protocol-Version": "2025-11-25" } }));
    expect(res.status).toBe(400);
    const body = await json(res);
    expect(body.error.code).toBe(-32022);
    expect(body.error.data.supported).toContain("2025-11-25");
  });

  // The modern revision makes the headers a routing contract: a proxy may
  // act on Mcp-Method without reading the body, so a mismatch is refused.
  it.each([
    ["MCP-Protocol-Version missing", "tools/list", {}, { "MCP-Protocol-Version": null }, "MCP-Protocol-Version header does not match _meta"],
    ["MCP-Protocol-Version legacy", "tools/list", {}, { "MCP-Protocol-Version": "2025-11-25" }, "MCP-Protocol-Version header does not match _meta"],
    ["Mcp-Method missing", "tools/list", {}, { "Mcp-Method": null }, "Mcp-Method header does not match the request"],
    ["Mcp-Method different", "tools/list", {}, { "Mcp-Method": "tools/call" }, "Mcp-Method header does not match the request"],
    ["Mcp-Name missing", "tools/call", { name: "echo" }, { "Mcp-Name": null }, "Mcp-Name header does not match the request"],
    ["Mcp-Name different", "tools/call", { name: "echo" }, { "Mcp-Name": "fails_error" }, "Mcp-Name header does not match the request"],
    ["Mcp-Name malformed base64", "tools/call", { name: "echo" }, { "Mcp-Name": "=?base64?!!!not base64?=" }, "Mcp-Name header does not match the request"],
    ["Mcp-Name base64 of invalid UTF-8", "tools/call", { name: "echo" }, { "Mcp-Name": "=?base64?/w==?=" }, "Mcp-Name header does not match the request"],
    // Kills a non-fatal TextDecoder: 0xFF would decode to U+FFFD and "match".
    ["Mcp-Name invalid UTF-8 vs a U+FFFD name", "tools/call", { name: "\ufffd" }, { "Mcp-Name": "=?base64?/w==?=" }, "Mcp-Name header does not match the request"],
    // Kills dropping the `name === null` guard: an undecodable header must not
    // "match" a null tool name.
    ["Mcp-Name malformed vs a null name", "tools/call", { name: null }, { "Mcp-Name": "=?base64?!!!?=" }, "Mcp-Name header does not match the request"],
  ] as const)("refuses %s with 400 / -32020", async (_, method, params, headers, message) => {
    const res = await run(modern(method, params, { headers }));
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32020, message } });
    expect(ctxFactory).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  // A tool name that is not plain ASCII cannot go in a header as-is, so the
  // client base64-encodes it. Both an ASCII and a non-ASCII name must decode.
  it("accepts a base64 Mcp-Name", async () => {
    const res = await run(modern("tools/call", { name: "echo", arguments: {} }, { headers: { "Mcp-Name": `=?base64?${btoa("echo")}?=` } }));
    expect(res.status).toBe(200);
    expect((await json(res)).result.isError).toBeUndefined();
  });

  it("decodes a base64 Mcp-Name as UTF-8", async () => {
    const utf8 = String.fromCharCode(...new TextEncoder().encode("café"));
    const res = await run(modern("tools/call", { name: "café" }, { headers: { "Mcp-Name": `=?base64?${btoa(utf8)}?=` } }));
    // The header matched; the name is just not a tool here.
    expect(res.status).toBe(200);
    expect((await json(res)).error).toEqual({ code: -32602, message: "Unknown tool: café" });
  });

  // initialize and ping do not exist in 2026-07-28; a modern client that
  // sends them gets the modern "not found", which is a 404.
  it.each([["initialize"], ["ping"], ["resources/list"]])("answers %s with 404 / -32601", async (method) => {
    const res = await run(modern(method, method === "initialize" ? { protocolVersion: MODERN } : {}));
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: `Method not found: ${method}` } });
    expectCommonHeaders(res);
  });
});

describe("tools/call", () => {
  it("runs a tool with its arguments and the built context", async () => {
    const res = await run(post(rpc("tools/call", { name: "echo", arguments: { text: "hello", n: 2 } })));
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.result.structuredContent).toEqual({ args: { text: "hello", n: 2 }, tag: "ctx-built" });
    expect(body.result.isError).toBeUndefined();
    expect(ctxFactory).toHaveBeenCalledTimes(1);
  });

  // Clients that cannot read structuredContent read content[0].text, so the
  // two must be the same data.
  it("returns content[0].text as the JSON of structuredContent", async () => {
    const body = await json(await run(post(rpc("tools/call", { name: "echo", arguments: { text: "x\ny é" } }))));
    expect(body.result.content).toHaveLength(1);
    expect(body.result.content[0].type).toBe("text");
    expect(JSON.parse(body.result.content[0].text)).toEqual(body.result.structuredContent);
    // Compact, not pretty-printed: the text is what a model pays tokens for.
    expect(body.result.content[0].text).toBe(JSON.stringify(body.result.structuredContent));
  });

  it("treats missing arguments as {}", async () => {
    const body = await json(await run(post(rpc("tools/call", { name: "echo" }))));
    expect(body.result.structuredContent).toEqual({ args: {}, tag: "ctx-built" });
  });

  // Unknown tool and bad arguments are protocol errors at 200 (the spec's
  // -32602), and the context is never built for them.
  it("answers an unknown tool with 200 / -32602", async () => {
    const res = await run(post(rpc("tools/call", { name: "nope" })));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool: nope" } });
    expect(ctxFactory).not.toHaveBeenCalled();
  });

  it.each([["an array", [1]], ["a string", "x"], ["null", null], ["a number", 1]])(
    "answers arguments that are %s with 200 / -32602",
    async (_, args) => {
      const res = await run(post(rpc("tools/call", { name: "echo", arguments: args })));
      expect(res.status).toBe(200);
      expect(await json(res)).toEqual({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "arguments must be an object" } });
      expect(ctxFactory).not.toHaveBeenCalled();
    },
  );

  // A ToolError is the caller's to fix, so the model sees its message
  // verbatim -- and it is not a fault, so nothing is logged.
  it("turns a ToolError into an isError result with its message", async () => {
    const res = await run(post(rpc("tools/call", { name: "fails_tool_error", arguments: {} })));
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "No food bank called 'nowhere'. Try find_food_banks." }], isError: true },
    });
    expect(consoleError).not.toHaveBeenCalled();
  });

  // Any other Error is a fault: logged for the maintainer, and the caller
  // gets a generic isError result at 200 -- never the error's own message
  // (which could carry SQL or internals), never a 500.
  it("turns a plain Error into the generic TOOL_FAILURE_TEXT at 200 and logs it", async () => {
    const res = await run(post(rpc("tools/call", { name: "fails_error", arguments: {} })));
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: TOOL_FAILURE_TEXT }], isError: true },
    });
    expect(text).not.toContain("secret internal detail");
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(String(consoleError.mock.calls[0]![0])).toContain("secret internal detail");
    expectCommonHeaders(res);
  });

  // The ctx factory opens a D1 session in production. Throwing there is a
  // tool failure like any other, not a 500.
  it("treats a throwing ctx factory as a tool failure", async () => {
    const throwing = vi.fn((): Ctx => {
      throw new Error("no D1");
    });
    const res = await handleMcp(post(rpc("tools/call", { name: "echo" })), SERVER, throwing);
    expect(res.status).toBe(200);
    expect((await json(res)).result).toEqual({ content: [{ type: "text", text: TOOL_FAILURE_TEXT }], isError: true });
    expect(consoleError).toHaveBeenCalledTimes(1);
  });

  // routes/mcp.ts relies on this: initialize, tools/list, discovery,
  // notifications and refusals never open a D1 session.
  it("never builds the context for anything but a tool run", async () => {
    await run(post(rpc("initialize", { protocolVersion: "2025-11-25" })));
    await run(post(rpc("tools/list")));
    await run(post(rpc("ping")));
    await run(post({ jsonrpc: "2.0", method: "notifications/initialized" }));
    await run(modern("server/discover"));
    await run(modern("tools/list"));
    await run(req({ method: "GET" }));
    await run(req({ method: "OPTIONS" }));
    expect(ctxFactory).not.toHaveBeenCalled();
    await run(post(rpc("tools/call", { name: "echo" })));
    expect(ctxFactory).toHaveBeenCalledTimes(1);
  });
});

describe("unexpected failures", () => {
  // If dispatch itself throws, the answer must still be JSON-RPC with the
  // common headers -- not the site's HTML 500 page, which no client can read.
  it("answers a throw inside dispatch with a JSON 500 / -32603 and the common headers", async () => {
    const broken = {
      info: INFO,
      instructions: INSTRUCTIONS,
      get tools(): Tool<Ctx>[] {
        throw new Error("tools getter exploded");
      },
    } as ServerDef<Ctx>;
    const res = await run(post(rpc("tools/list")), broken);
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(text)).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } });
    expect(text).not.toContain("exploded");
    expect(consoleError).toHaveBeenCalledTimes(1);
    expectCommonHeaders(res);
    // The same broken server still answers requests that never touch tools.
    expect((await run(post(rpc("ping")), broken)).status).toBe(200);
  });
});

describe("common headers on every response type", () => {
  const brokenServer = {
    info: INFO,
    instructions: INSTRUCTIONS,
    get tools(): Tool<Ctx>[] {
      throw new Error("boom");
    },
  } as ServerDef<Ctx>;

  // One row per distinct way a Response is built in lib/mcp.ts. The 202,
  // 204, 403, 405 and 413 are built outside the JSON-RPC helpers, which is
  // exactly where a header would be forgotten.
  const cases: [string, number, () => Request, ServerDef<Ctx>?][] = [
    ["200 result", 200, () => post(rpc("ping"))],
    ["200 tool result", 200, () => post(rpc("tools/call", { name: "echo" }))],
    ["202 notification", 202, () => post({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } })],
    ["202 client response", 202, () => post({ jsonrpc: "2.0", id: 1, result: {} })],
    ["204 preflight", 204, () => req({ method: "OPTIONS" })],
    ["400 parse error", 400, () => post("{")],
    ["403 bad origin", 403, () => post(rpc("ping"), { Origin: "null" })],
    ["404 modern unknown method", 404, () => modern("ping")],
    ["405 GET", 405, () => req({ method: "GET" })],
    ["413 too large", 413, () => req({ headers: { "Content-Type": "application/json", "Content-Length": "999999" }, body: "{}" })],
    ["415 wrong type", 415, () => req({ headers: { "Content-Type": "text/plain" }, body: "{}" })],
    ["500 internal", 500, () => post(rpc("tools/list")), brokenServer],
  ];
  it.each(cases)("%s", async (_, status, make, server) => {
    const res = await run(make(), server ?? SERVER);
    expect(res.status).toBe(status);
    expectCommonHeaders(res);
  });
});

// ---------------------------------------------------------------------------
// onToolCall -- the report routes/mcp.ts turns into a fivebar server event
// ---------------------------------------------------------------------------

describe("onToolCall", () => {
  const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";

  const finds = (places: unknown[]): Tool<Ctx> => ({
    name: "finds",
    title: "Finds",
    description: "Returns the places it was built with.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
    isEmpty: (data) => Array.isArray(data.places) && data.places.length === 0,
    async run() {
      return { places: places as JsonObject[] };
    },
  });
  const failsWith = (err: unknown): Tool<Ctx> => ({
    name: "fails",
    title: "Fails",
    description: "Throws.",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true },
    async run(): Promise<JsonObject> {
      throw err;
    },
  });
  const serverWith = (...tools: Tool<Ctx>[]): ServerDef<Ctx> => ({ info: INFO, instructions: INSTRUCTIONS, tools });

  async function record(r: Request, server: ServerDef<Ctx>): Promise<{ calls: ToolCallRecord[]; body: any; res: Response }> {
    const calls: ToolCallRecord[] = [];
    const res = await handleMcp(r, server, ctxFactory, (call) => calls.push(call));
    return { calls, body: JSON.parse(await res.text()), res };
  }

  it.each([
    ["ok", finds([{ name: "A" }]), "ok"],
    ["ok:empty, when the tool says its result found nothing", finds([]), "ok:empty"],
    ["isError:invalid_argument, a ToolError's default kind", failsWith(new ToolError("bad")), "isError:invalid_argument"],
    ["isError:not_found", failsWith(new ToolError("no such place", "not_found")), "isError:not_found"],
    ["isError:ambiguous", failsWith(new ToolError("which one?", "ambiguous")), "isError:ambiguous"],
    ["isError:unavailable, for anything thrown that is not a ToolError", failsWith(new Error("D1_ERROR")), "isError:unavailable"],
  ])("reports %s", async (_, tool, outcome) => {
    const { calls } = await record(post(rpc("tools/call", { name: tool.name })), serverWith(tool));

    expect(calls).toHaveLength(1);
    expect(calls[0]!.tool).toBe(tool.name);
    expect(calls[0]!.outcome).toBe(outcome);
    expect(calls[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("reports ok, not ok:empty, for a tool with no isEmpty", async () => {
    const { calls } = await record(post(rpc("tools/call", { name: "echo", arguments: {} })), SERVER);
    expect(calls.map((c) => c.outcome)).toEqual(["ok"]);
  });

  it("leaves the answer itself exactly as it is without a hook", async () => {
    for (const tool of [finds([]), finds([{ name: "A" }]), failsWith(new ToolError("x", "not_found")), failsWith(new Error("y"))]) {
      const server = serverWith(tool);
      const without = await (await handleMcp(post(rpc("tools/call", { name: tool.name })), server, ctxFactory)).text();
      const { body } = await record(post(rpc("tools/call", { name: tool.name })), server);
      expect(body).toEqual(JSON.parse(without));
    }
  });

  it("names the client from a modern request's _meta clientInfo, trimmed and capped", async () => {
    const tool = finds([{}]);
    const named = await record(modern("tools/call", { name: "finds" }, { meta: { [META_CLIENT_INFO]: { name: " claude-ai ", version: "1" } } }), serverWith(tool));
    expect(named.calls[0]!.client).toBe("claude-ai");

    const long = await record(modern("tools/call", { name: "finds" }, { meta: { [META_CLIENT_INFO]: { name: "x".repeat(500) } } }), serverWith(tool));
    expect(long.calls[0]!.client).toBe("x".repeat(100));
  });

  it.each([
    ["no clientInfo", {}],
    ["a clientInfo that is not an object", { "io.modelcontextprotocol/clientInfo": "claude" }],
    ["a name that is not a string", { "io.modelcontextprotocol/clientInfo": { name: 42 } }],
    ["a blank name", { "io.modelcontextprotocol/clientInfo": { name: "   " } }],
  ])("has no client for a modern request with %s", async (_, meta) => {
    const { calls } = await record(modern("tools/call", { name: "finds" }, { meta }), serverWith(finds([{}])));
    expect(calls[0]!.client).toBeNull();
  });

  it("has no client for a legacy request, even one that puts clientInfo in _meta", async () => {
    // A legacy client names itself once, in initialize, which a stateless
    // server cannot tie to later calls. _meta on a legacy call is not where
    // the 2025 revisions put it, and taking it would mean a request choosing
    // its own source on the dashboard by a route no real client uses.
    const { calls } = await record(
      post(rpc("tools/call", { name: "finds", _meta: { [META_CLIENT_INFO]: { name: "claude-ai" } } }), { "MCP-Protocol-Version": "2025-11-25" }),
      serverWith(finds([{}])),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.client).toBeNull();
  });

  it("is told about nothing but tools/call requests that ran a tool", async () => {
    const calls: ToolCallRecord[] = [];
    const hook = (call: ToolCallRecord) => calls.push(call);
    const requests = [
      post(rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } })),
      post(rpc("ping")),
      post(rpc("tools/list")),
      modern("server/discover"),
      post({ jsonrpc: "2.0", method: "notifications/initialized" }),
      post(rpc("tools/call", { name: "no_such_tool" })),
      post(rpc("tools/call", { name: "echo", arguments: "not an object" })),
      req({ method: "GET" }),
    ];
    for (const r of requests) await handleMcp(r, SERVER, ctxFactory, hook);
    expect(calls).toEqual([]);
  });

  it("answers normally, and logs, when the hook throws", async () => {
    const res = await handleMcp(post(rpc("tools/call", { name: "echo", arguments: { text: "hi" } })), SERVER, ctxFactory, () => {
      throw new Error("analytics broke");
    });

    expect(res.status).toBe(200);
    const body = JSON.parse(await res.text());
    expect(body.result.structuredContent.args).toEqual({ text: "hi" });
    expect(consoleError).toHaveBeenCalledWith(expect.objectContaining({ message: "analytics broke" }));
  });

  it("answers ok, and logs, when isEmpty throws", async () => {
    const tool: Tool<Ctx> = {
      ...finds([{}]),
      isEmpty: () => {
        throw new Error("isEmpty broke");
      },
    };
    const { calls, body } = await record(post(rpc("tools/call", { name: "finds" })), serverWith(tool));

    expect(body.result.isError).toBeUndefined();
    expect(calls[0]!.outcome).toBe("ok");
    expect(consoleError).toHaveBeenCalledWith(expect.objectContaining({ message: "isEmpty broke" }));
  });

  it("carries nothing from the call's arguments", async () => {
    const { calls } = await record(post(rpc("tools/call", { name: "echo", arguments: { text: "SW1A 1AA" } })), SERVER);
    expect(JSON.stringify(calls)).not.toContain("SW1A");
    expect(Object.keys(calls[0]!).sort()).toEqual(["client", "durationMs", "outcome", "tool"]);
  });
});
