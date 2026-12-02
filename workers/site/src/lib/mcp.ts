// A small Model Context Protocol server: Streamable HTTP, stateless, JSON
// responses only, tools only. routes/mcp.ts defines Give Food's tools on top
// of it; nothing in this file knows about food banks.
//
// HAND-WRITTEN RATHER THAN THE OFFICIAL SDK, on purpose (PLAN.md's goal 4,
// "keep it simple"). A public, read-only, tools-only server touches a small
// corner of the protocol: no sessions, no SSE stream, no subscriptions, no
// sampling, no auth. That corner is about 200 lines, needs no dependency, and
// adds ~2 KB to the Worker. @modelcontextprotocol/server (SDK v2) speaks the
// same corner but brings ~700 KB minified plus zod, and SDK v1 cannot speak
// the 2026-07-28 revision at all. Measured, not guessed: both SDK clients
// (v1, and v2 in its legacy, auto and pinned-2026-07-28 modes) were run
// against this handler under wrangler dev before it was committed. If the site
// ever wants streaming, progress or elicitation, move to SDK v2's
// createMcpHandler; the Tool definitions carry over almost unchanged.
//
// TWO PROTOCOL ERAS ON ONE ENDPOINT. The 2026-07-28 revision ("modern") made
// MCP stateless: no initialize handshake, no ping, no sessions; every request
// carries its protocol version in _meta and in headers, and server/discover
// replaces initialize. Almost every client in late 2026 still speaks the
// handshake-based 2025 revisions ("legacy") by default, and a modern client
// falls back to legacy when it has to, while a legacy client cannot move
// forward. So both are answered here, told apart per request:
//
//   modern  <=> the body carries _meta["io.modelcontextprotocol/protocolVersion"],
//               or the MCP-Protocol-Version header names a version that is
//               not a legacy one and sorts at or after 2026-07-28.
//
// What each status means is the spec's, not a choice made here: a
// notification gets 202 with no body; GET and DELETE get 405 (no server-sent
// event stream, no sessions to end); batches have not been part of MCP since
// 2025-06-18; an Origin header that is present but not a real http(s) origin
// gets 403 (the spec's DNS-rebinding rule -- any real website is a valid
// origin for a public, credential-less server, so that is all it means here).

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export interface Tool<Ctx> {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonObject;
  annotations: { readOnlyHint?: boolean; openWorldHint?: boolean; idempotentHint?: boolean; destructiveHint?: boolean };
  // Returns the tool's structured result. A thrown ToolError becomes an
  // isError result the model can read and act on; anything else thrown is
  // logged and becomes a generic isError result (see callTool below).
  run(args: Record<string, unknown>, ctx: Ctx): Promise<JsonObject>;
  // Whether a result found nothing (a search with no places), so a call
  // that answered but found nothing is counted apart from one that found
  // something: "ok:empty" rather than "ok" in ToolCallRecord.outcome.
  isEmpty?(data: JsonObject): boolean;
}

export interface ServerDef<Ctx> {
  info: JsonObject & { name: string; version: string };
  instructions: string;
  tools: Tool<Ctx>[];
  // Set for a server that sits behind a sign-in (the admin MCP at /admin/mcp,
  // routes/admin/mcp.ts) rather than one anyone may call. Such a server sends
  // no CORS headers, so no other website's script can read an answer with the
  // admin's credentials attached; refuses an Origin that is not its own, so no
  // other website can make the browser send one either; and marks discovery
  // results private to the caller.
  private?: { notAllowedText: string };
  // The largest request body accepted, MAX_BODY_BYTES unless set. The admin
  // server's propose_changes carries quoted evidence for up to 20 items, which
  // a public search call never needs.
  maxBodyBytes?: number;
}

// A failure the caller can fix -- an unknown postcode, an ambiguous name, an
// argument of the wrong type. Its message is shown to the model verbatim.
// `kind` is never shown to anyone: it only sorts the failure for analytics
// (ToolCallRecord.outcome), so a wave of unknown places can be told apart
// from a client sending malformed arguments.
export type ToolErrorKind = "invalid_argument" | "not_found" | "ambiguous";

export class ToolError extends Error {
  constructor(
    message: string,
    readonly kind: ToolErrorKind = "invalid_argument",
  ) {
    super(message);
  }
}

// One tools/call that ran a tool, reported after it has its answer (see
// handleMcp's onToolCall). Nothing in it comes from the call's arguments, so
// nothing a person typed -- a postcode, a name -- ever leaves the Worker this
// way.
//
//   outcome   "ok", "ok:empty" (answered, found nothing), "isError:<kind>"
//             for a ToolError, "isError:unavailable" for anything else
//             thrown (a D1 failure or a bug).
//   client    The calling app's clientInfo.name. Only the 2026-07-28
//             revision sends it on every request (in _meta); a legacy
//             client sends it once, in initialize, which a stateless server
//             can't connect to later calls -- so null there.
//   durationMs  Wall-clock time the tool took. On Workers this only moves
//             at I/O boundaries, which is all a tool does that takes time.
export interface ToolCallRecord {
  tool: string;
  outcome: string;
  client: string | null;
  durationMs: number;
}

export type OnToolCall = (record: ToolCallRecord) => void;

export const MODERN_VERSIONS = ["2026-07-28"] as const;
export const LEGACY_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const SUPPORTED: string[] = [...MODERN_VERSIONS, ...LEGACY_VERSIONS];
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";

// 64 KB. The largest legitimate request -- a tools/call with a 200-character
// argument -- is well under 1 KB, so this only stops someone making the Worker
// buffer and parse something large for nothing.
export const MAX_BODY_BYTES = 65536;

// What a tool failure that is not a ToolError tells the model. Deliberately
// says nothing about the cause: the cause goes to console.error (Workers
// Logs), where the maintainer can see it, and not to an anonymous caller.
export const TOOL_FAILURE_TEXT = "Give Food's database didn't answer. Try again in a moment.";

// The 405 body: the one response a person, rather than a client, is likely to
// read, because it is what a browser shows for the address.
export const NOT_ALLOWED_TEXT =
  "This is Give Food's MCP server. Add https://www.givefood.org.uk/mcp to your AI assistant as a remote MCP server.";

const COMMON_HEADERS: Record<string, string> = {
  // POSTs are never cached by Workers Caching, but the 405 and 204 would be
  // eligible for heuristic caching by something downstream without this. No
  // response from this endpoint is ever cacheable.
  "Cache-Control": "no-store",
  // Browser-based clients (MCP Inspector, web chat apps) call from their own
  // origin. Nothing here is credentialed, so * is safe and sufficient.
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "content-type, accept, authorization, mcp-protocol-version, mcp-method, mcp-name, mcp-session-id, last-event-id",
  "Access-Control-Max-Age": "86400",
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const jsonResponse = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type RpcId = string | number | null;

const rpcError = (id: RpcId, code: number, message: string, status: number, data?: Json): Response =>
  jsonResponse({ jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data } }, status);

function badOrigin(req: Request, sameOriginOnly: boolean): boolean {
  const origin = req.headers.get("Origin");
  if (origin === null) return false;
  if (sameOriginOnly) return origin !== new URL(req.url).origin;
  try {
    const parsed = new URL(origin);
    return !(parsed.protocol === "https:" || parsed.protocol === "http:");
  } catch {
    return true;
  }
}

// RFC 2047-style "=?base64?<data>?=" is how a modern client sends an Mcp-Name
// that is not plain ASCII. A malformed one is a mismatch, never a 500.
function decodeHeaderValue(value: string): string | null {
  const encoded = /^=\?base64\?(.*)\?=$/.exec(value);
  if (!encoded) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(atob(encoded[1]!), (ch) => ch.charCodeAt(0)));
  } catch {
    return null;
  }
}

// onToolCall is told about every tools/call that ran a tool, once its answer
// is ready and before it is returned. It must not block or throw: anything
// it starts belongs in waitUntil, and a throw is caught and logged here so
// analytics can never break an answer.
export async function handleMcp<Ctx>(
  req: Request,
  server: ServerDef<Ctx>,
  ctx: () => Ctx,
  onToolCall?: OnToolCall,
): Promise<Response> {
  let res: Response;
  try {
    res = await dispatch(req, server, ctx, onToolCall);
  } catch (err) {
    // Nothing above should throw -- tool failures are caught where tools run
    // -- but if something does, the answer is still JSON-RPC, never the
    // site's HTML 500 page, which no MCP client can read.
    console.error(err);
    res = rpcError(null, -32603, "Internal error", 500);
  }
  for (const [name, value] of Object.entries(COMMON_HEADERS)) {
    if (server.private && name.startsWith("Access-Control-")) continue;
    res.headers.set(name, value);
  }
  return res;
}

// The body, or null once it passes MAX_BODY_BYTES. Read chunk by chunk and
// counted in bytes, because a chunked request has no Content-Length to
// refuse up front, and req.text() would buffer all of it -- however large --
// before anything could be checked.
async function readCapped(req: Request, cap: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

async function dispatch<Ctx>(req: Request, server: ServerDef<Ctx>, ctx: () => Ctx, onToolCall?: OnToolCall): Promise<Response> {
  if (badOrigin(req, server.private !== undefined)) return rpcError(null, -32600, "Invalid Origin", 403);
  if (req.method === "OPTIONS") return new Response(null, { status: 204 });
  if (req.method !== "POST") {
    return new Response(server.private?.notAllowedText ?? NOT_ALLOWED_TEXT, {
      status: 405,
      headers: { Allow: "POST, OPTIONS", "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const maxBody = server.maxBodyBytes ?? MAX_BODY_BYTES;
  const declaredLength = Number(req.headers.get("Content-Length") ?? "0");
  if (declaredLength > maxBody) return rpcError(null, -32600, "Request too large", 413);
  if (!(req.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/json")) {
    return rpcError(null, -32700, "Content-Type must be application/json", 415);
  }
  const text = await readCapped(req, maxBody);
  if (text === null) return rpcError(null, -32600, "Request too large", 413);

  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return rpcError(null, -32700, "Parse error", 400);
  }
  if (Array.isArray(message)) return rpcError(null, -32600, "JSON-RPC batching is not supported", 400);
  if (!isObject(message)) return rpcError(null, -32600, "Invalid Request", 400);

  const rawId = message.id;
  const id: RpcId = typeof rawId === "string" || typeof rawId === "number" ? rawId : null;

  // A JSON-RPC response from the client (only legacy clients ever send one,
  // answering a server request this server never makes): accept and ignore.
  if (message.method === undefined && ("result" in message || "error" in message)) return new Response(null, { status: 202 });
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") return rpcError(id, -32600, "Invalid Request", 400);
  if (message.params !== undefined && !isObject(message.params)) return rpcError(id, -32600, "params must be an object", 400);
  // A notification (notifications/initialized, notifications/cancelled...):
  // a request with NO id member. Nothing here needs any of them. `id: null`
  // is not a notification -- MCP forbids null ids -- so it falls through to
  // the 400 below rather than leaving a client waiting for an answer.
  if (rawId === undefined) return new Response(null, { status: 202 });
  if (typeof rawId !== "string" && typeof rawId !== "number") return rpcError(null, -32600, "Invalid Request", 400);

  const method = message.method;
  const params = (message.params ?? {}) as Record<string, unknown>;
  const meta = isObject(params._meta) ? params._meta : undefined;
  const claimed = meta?.[META_VERSION];
  const header = req.headers.get("MCP-Protocol-Version");
  const isLegacyHeader = header !== null && (LEGACY_VERSIONS as readonly string[]).includes(header);
  const modern = claimed !== undefined || (header !== null && !isLegacyHeader && header >= MODERN_VERSIONS[0]);

  if (modern) {
    if (typeof claimed !== "string") return rpcError(id, -32602, `Missing _meta["${META_VERSION}"]`, 400);
    if (!isObject(meta?.[META_CLIENT_CAPABILITIES])) return rpcError(id, -32602, `Missing _meta["${META_CLIENT_CAPABILITIES}"]`, 400);
    if (!(MODERN_VERSIONS as readonly string[]).includes(claimed)) {
      return rpcError(id, -32022, "Unsupported protocol version", 400, { supported: SUPPORTED, requested: claimed });
    }
    if (header !== claimed) return rpcError(id, -32020, "MCP-Protocol-Version header does not match _meta", 400);
    if (req.headers.get("Mcp-Method") !== method) return rpcError(id, -32020, "Mcp-Method header does not match the request", 400);
    if (method === "tools/call") {
      const name = decodeHeaderValue(req.headers.get("Mcp-Name") ?? "");
      if (name === null || name !== params.name) return rpcError(id, -32020, "Mcp-Name header does not match the request", 400);
    }
  } else if (header !== null && !isLegacyHeader) {
    return rpcError(id, -32600, `Unsupported MCP-Protocol-Version: ${header}`, 400);
  }

  const ok = (result: Record<string, unknown>): Response =>
    jsonResponse(
      {
        jsonrpc: "2.0",
        id,
        result: modern ? { resultType: "complete", _meta: { [META_SERVER_INFO]: server.info }, ...result } : result,
      },
      200,
    );

  switch (method) {
    case "initialize": {
      if (modern) break; // not a modern method
      const requested = params.protocolVersion;
      const version =
        typeof requested === "string" && (LEGACY_VERSIONS as readonly string[]).includes(requested) ? requested : LEGACY_VERSIONS[0];
      return ok({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: server.info, instructions: server.instructions });
    }
    case "ping": // removed in 2026-07-28
      if (modern) break;
      return ok({});
    case "server/discover":
      return ok({
        supportedVersions: SUPPORTED,
        capabilities: { tools: {} },
        serverInfo: server.info,
        instructions: server.instructions,
        ttlMs: 3600000,
        cacheScope: server.private ? "private" : "public",
      });
    case "tools/list":
      return ok({
        tools: server.tools.map(({ name, title, description, inputSchema, annotations }) => ({
          name,
          title,
          description,
          inputSchema,
          annotations,
        })),
        ...(modern ? { ttlMs: 3600000, cacheScope: server.private ? "private" : "public" } : {}),
      });
    case "tools/call": {
      const tool = server.tools.find((t) => t.name === params.name);
      if (!tool) return rpcError(id, -32602, `Unknown tool: ${String(params.name)}`, 200);
      if (params.arguments !== undefined && !isObject(params.arguments)) {
        return rpcError(id, -32602, "arguments must be an object", 200);
      }
      const started = performance.now();
      const { result, outcome } = await callTool(tool, (params.arguments ?? {}) as Record<string, unknown>, ctx);
      if (onToolCall) {
        try {
          onToolCall({ tool: tool.name, outcome, client: modern ? clientName(meta) : null, durationMs: performance.now() - started });
        } catch (err) {
          console.error(err);
        }
      }
      return ok(result);
    }
  }
  return rpcError(id, -32601, `Method not found: ${method}`, modern ? 404 : 200);
}

// The calling app's name from a modern request's _meta clientInfo, or null.
// Trimmed and capped: it is the client's own text, and goes on to analytics.
function clientName(meta: Record<string, unknown> | undefined): string | null {
  const info = meta?.[META_CLIENT_INFO];
  if (!isObject(info) || typeof info.name !== "string") return null;
  const name = info.name.trim().slice(0, 100);
  return name === "" ? null : name;
}

interface ToolOutcome {
  result: Record<string, unknown>;
  outcome: string;
}

async function callTool<Ctx>(tool: Tool<Ctx>, args: Record<string, unknown>, ctx: () => Ctx): Promise<ToolOutcome> {
  let data: JsonObject;
  try {
    data = await tool.run(args, ctx());
  } catch (err) {
    if (err instanceof ToolError) {
      return { result: { content: [{ type: "text", text: err.message }], isError: true }, outcome: `isError:${err.kind}` };
    }
    // A D1 hiccup or a bug. Still a tool result, not a protocol error: the
    // model can tell the user and retry, where a 500 just looks like the
    // server is down.
    console.error(err);
    return { result: { content: [{ type: "text", text: TOOL_FAILURE_TEXT }], isError: true }, outcome: "isError:unavailable" };
  }
  let empty = false;
  try {
    empty = tool.isEmpty?.(data) ?? false;
  } catch (err) {
    console.error(err);
  }
  return {
    result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data },
    outcome: empty ? "ok:empty" : "ok",
  };
}
