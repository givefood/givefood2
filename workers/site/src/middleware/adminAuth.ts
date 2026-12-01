import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv } from "../types";
import { getAdminSession } from "../lib/adminAuth";
import { render403 } from "../render403";

// The gate on every /admin/* route. Cloudflare Access does the sign-in in
// front of this Worker (lib/adminAuth.ts says how and why); this checks the
// token Access attached and refuses anything else.
//
// A REFUSAL IS A 403, NOT A REDIRECT. There is no sign-in page in this Worker
// to send anyone to any more: on the hostnames Access covers, an anonymous
// visitor never reaches here, because Access shows them its own login first.
// So a request that arrives without a valid token is one that bypassed Access
// (workers.dev, a preview URL, a hostname missing from the application) or
// was signed in as someone not on ADMIN_EMAILS, and there is nothing useful to
// redirect it to.
//
// On success the session is set on the context (`adminUser`) so every
// downstream handler can read it without verifying the token again.
export const requireAdminAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const session = await getAdminSession(c);
  if (!session) return refuseAdmin(c);
  c.set("adminUser", session);
  await next();
};

// The site's own 403 page where it can render, and a bare 403 where it
// cannot (a test app or an early error with no locale on the context): a
// refusal must never become a 500 that a retry might get past.
export async function refuseAdmin(c: Context<AppEnv>): Promise<Response> {
  try {
    return c.html(await render403(c), 403);
  } catch {
    return c.text("Forbidden", 403);
  }
}
