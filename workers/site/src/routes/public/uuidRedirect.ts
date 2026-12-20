import type { Context } from "hono";
import { getUuidRedirectTarget } from "@givefood/db";
import { dbSession } from "../../lib/session";
import type { AppEnv } from "../../types";

// givefood `uuid_redir` (/<uuid:pk>/, inside i18n_patterns): a food bank,
// location or donation point by uuid, 302 to its page, 404 otherwise. Every
// food bank page publishes its own one in JSON-LD `sameAs`. The unslashed
// form reaches this through lib/appendSlash.ts.
export const UUID_PATTERN = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

export function uuidRedirect(prefix: string) {
  return async (c: Context<AppEnv>) => {
    const target = await getUuidRedirectTarget(dbSession(c), c.req.param("uuid") ?? "");
    if (!target) return c.notFound();
    const base = `${prefix}/needs/at/${target.foodbankSlug}/`;
    if (target.kind === "foodbank") return c.redirect(base, 302);
    if (target.kind === "location") return c.redirect(`${base}${target.slug}/`, 302);
    return c.redirect(`${base}donationpoint/${target.slug}/`, 302);
  };
}
