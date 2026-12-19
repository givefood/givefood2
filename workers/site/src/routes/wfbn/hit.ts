import type { Context } from "hono";
import type { AppEnv } from "../../types";

// gfwfbn `foodbank_hit` (POST /needs/at/<slug>/hit/, no i18n prefix -- see
// gfwfbn/urls/generic.py -- 204 no body). Ported from gfwfbn/views.py:1203-1228,
// with one deliberate architecture change: the Django view does a single
// atomic upsert against `foodbankhit` (INSERT ... ON CONFLICT DO UPDATE SET
// hits = hits + 1), keyed on (foodbank_id, day); the Workers port writes one
// Analytics Engine data point per hit instead. See PLAN.md §10.7.3.
//
// No D1 at all (December 2026). The beacon fires on every food bank page view
// and is the busiest route in the Worker. It used to look the slug up only so
// an unknown food bank could 404 as Django's did; the id was then thrown away.
// A per-isolate memo of every slug (PR #196) was tried and loaded the whole
// table on about half of all beacons, because isolates rarely live long
// enough to reuse it. The lookup is not needed for correctness: the hourly
// rollup (workers/jobs hitRollup -> upsertFoodbankHitsForDay) joins on
// foodbank.slug, so hits for a slug that is not a food bank are dropped there.
//
// So a well-formed slug is counted with a 204 whether or not it exists, and
// only a slug that could never be a food bank's (Django slugify output:
// lowercase letters, digits, hyphen, underscore) 404s, which keeps junk out of
// the Analytics Engine index.
const SLUG_SHAPE = /^[a-z0-9_-]{1,100}$/;

export async function wfbnFoodbankHit(c: Context<AppEnv>): Promise<Response> {
  const slug = c.req.param("slug")!;
  if (!SLUG_SHAPE.test(slug)) return c.notFound();

  // `cf` is typed `any` by @cloudflare/workers-types (it varies by
  // product/plan), hence the narrow local shape -- `country` is the only
  // field this endpoint reads. Absent on non-Cloudflare-proxied requests
  // (e.g. local `wrangler dev`), hence the "" fallback.
  const cf = c.req.raw.cf as { country?: string } | undefined;
  const country = cf?.country ?? "";

  c.env.HITS.writeDataPoint({
    indexes: [slug],
    blobs: [slug, country],
    doubles: [1],
  });

  return c.body(null, 204);
}
