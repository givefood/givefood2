import type { Context } from "hono";
import type { AppEnv } from "../../types";
import { ACCESS_LOGOUT_PATH } from "../../lib/adminAuth";

// gfauth's old URLs. Sign-in is Cloudflare Access now (lib/adminAuth.ts), so
// there is no sign-in page, no Google redirect and no session to clear here.
// The four URLs are kept as redirects because they are in bookmarks, browser
// history and the admin's own Sign out link:
//   /auth/, /auth/start/, /auth/receiver/  ->  the admin page they were
//     heading for. Access shows its own login on the way if needed.
//   /auth/sign-out/  ->  Access's own logout, which clears its cookie.

// These routes sit outside the Access application (it covers /admin only), so
// anyone can reach them: `next` must never be able to send a visitor off the
// site. Only an admin path made of plain URL characters is followed; anything
// else -- an absolute URL, "//evil.com", "/\\evil.com", or a path hiding a
// tab or newline that browsers strip before resolving ("/\t/evil.com" is
// "//evil.com" to a browser) -- goes to /admin/.
const SAFE_NEXT = /^\/admin(?:\/[A-Za-z0-9\-._~\/%?=&+]*)?$/;

export function safeNextPath(value: string | undefined | null): string {
  if (!value || !SAFE_NEXT.test(value) || value.includes("//")) return "/admin/";
  return value;
}

export async function adminSignIn(c: Context<AppEnv>): Promise<Response> {
  return c.redirect(safeNextPath(c.req.query("next")), 302);
}

export async function adminSignOut(c: Context<AppEnv>): Promise<Response> {
  return c.redirect(ACCESS_LOGOUT_PATH, 302);
}
