import type { Context } from "hono";
import { getFoodbankBySlug, updateFoodbankFields } from "@givefood/db";
import type { AppEnv } from "../../types";
import { dbSession } from "../../lib/session";
import { verifyCsrf } from "../../lib/csrf";
import { USE_AI_FIELDS, cleanFieldValue } from "../../lib/foodbankFieldEdit";

// gfadmin/views.py:1313-1360 foodbank_use_ai_detail, @require_POST.
// Confirmed (WP 6.8 research): makes no AI call itself, just commits one
// value the check job already found -- its only caller is the check page
// (WP 6.8), which now exists. Not built on WP 6.5's generic
// updateFoodbankFields path (30-field form semantics, required-field
// validation) -- this is a single named field with its own bespoke
// validation, matching Django's own hand-written checks per field.
export async function adminFoodbankUseAiDetail(c: Context<AppEnv>): Promise<Response> {
  const slug = c.req.param("slug")!;
  const field = c.req.param("field")!;
  if (!(USE_AI_FIELDS as readonly string[]).includes(field)) return c.text("Invalid field", 400);

  const db = dbSession(c);
  const foodbank = await getFoodbankBySlug(db, slug);
  if (!foodbank) return c.notFound();

  const body = await c.req.parseBody();
  const csrfToken = typeof body.csrf_token === "string" ? body.csrf_token : undefined;
  if (!(await verifyCsrf(c, c.env.CSRF_SECRET, csrfToken))) return c.text("Forbidden", 403);

  const cleaned = cleanFieldValue(field as (typeof USE_AI_FIELDS)[number], typeof body.value === "string" ? body.value : "");
  if (!cleaned.ok) return c.text(cleaned.error, 400);

  await updateFoodbankFields(db, foodbank.id, { [field]: cleaned.value }, true);

  if (c.req.header("HX-Request")) {
    return c.html('<button type="button" class="button is-small is-success is-light" disabled>Used</button>');
  }
  return c.redirect(`/admin/foodbank/${foodbank.slug}/check/`, 302);
}
