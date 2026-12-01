import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { requireAdminAuth } from "./adminAuth";
import { noStore } from "./noStore";
import type { AppEnv } from "../types";
import { ACCESS_JWT_HEADER, ADMIN_ACCESS_JWT, accessEnv, signAccessJwt } from "../lib/adminAccess.testkit";

// The gate in front of every /admin/* handler. Two properties:
//   1. FAIL CLOSED. Every refusal ends with the downstream handler NOT
//      RUNNING, so each refusal test asserts the handler was never called, not
//      just the status: a regression that answered 403 and rendered anyway
//      would leak the page body underneath.
//   2. Nothing survives a request. The session is read per request and put on
//      the context, never onto anything module-level.

const execCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
const GATED_PATH = "/admin/foodbank/sid-valley/";

function gatedApp(handler = vi.fn((c) => c.json({ user: c.get("adminUser") ?? null }))) {
  const app = new Hono<AppEnv>();
  app.use("/admin/*", noStore);
  app.use("/admin/*", requireAdminAuth);
  app.get(GATED_PATH, handler);
  return { app, handler };
}

async function get(app: Hono<AppEnv>, headers: Record<string, string> = {}, env: Record<string, unknown> = accessEnv): Promise<Response> {
  return app.fetch(new Request(`https://www.givefood.org.uk${GATED_PATH}`, { headers }), env as unknown as AppEnv["Bindings"], execCtx);
}

describe("requireAdminAuth", () => {
  it("lets the admin through and puts them on the context", async () => {
    const { app, handler } = gatedApp();
    const res = await get(app, { [ACCESS_JWT_HEADER]: ADMIN_ACCESS_JWT });
    expect(res.status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await res.json()).toEqual({ user: { email: "jason@givefood.org.uk", name: "jason@givefood.org.uk", givenName: "Jason", picture: "" } });
  });

  it("refuses with a 403, not a redirect, and never runs the handler, when there is no token", async () => {
    const { app, handler } = gatedApp();
    const res = await get(app);
    expect(res.status).toBe(403);
    expect(res.headers.get("Location")).toBeNull();
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses another address's valid token", async () => {
    const { app, handler } = gatedApp();
    const res = await get(app, { [ACCESS_JWT_HEADER]: await signAccessJwt({ email: "someone@givefood.org.uk" }) });
    expect(res.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it("refuses the admin's token when the Worker has no Access settings", async () => {
    const { app, handler } = gatedApp();
    const res = await get(app, { [ACCESS_JWT_HEADER]: ADMIN_ACCESS_JWT }, {});
    expect(res.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it("does not let the session cookie of the old Google sign-in in", async () => {
    const { app, handler } = gatedApp();
    const res = await get(app, { Cookie: "__Host-gfsession=b1QYcO9xEXAMPLEsessionidnotreal" });
    expect(res.status).toBe(403);
    expect(handler).not.toHaveBeenCalled();
  });

  it("marks the refusal uncacheable", async () => {
    const { app } = gatedApp();
    const res = await get(app);
    expect(res.headers.get("Cache-Control")).toMatch(/no-store/);
  });

  it("decides each request on its own token, with nothing carried over", async () => {
    const { app, handler } = gatedApp();
    expect((await get(app, { [ACCESS_JWT_HEADER]: ADMIN_ACCESS_JWT })).status).toBe(200);
    expect((await get(app)).status).toBe(403);
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
