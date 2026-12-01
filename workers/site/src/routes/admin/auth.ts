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

// Only a same-origin relative path is safe to redirect to. An absolute URL and
// a protocol-relative one ("//evil.com", which browsers treat as absolute) are
// refused the way Django's url_has_allowed_host_and_scheme() refused them.
export function safeNextPath(value: string | undefined | null): string {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return "/admin/";
  return value;
}

export async function adminSignIn(c: Context<AppEnv>): Promise<Response> {
  return c.redirect(safeNextPath(c.req.query("next")), 302);
}

export async function adminSignOut(c: Context<AppEnv>): Promise<Response> {
  return c.redirect(ACCESS_LOGOUT_PATH, 302);
}
