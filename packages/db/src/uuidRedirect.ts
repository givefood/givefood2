import type { Session } from "./types";
import { normalizeUuid } from "./uuid";

// givefood `uuid_redir` (the old site's /<uuid:pk>/ route): a food bank,
// location or donation point by its uuid, tried in that order. The food bank
// page's JSON-LD `sameAs` publishes this URL, so it is a permanent identifier.
// One round trip: each table has its own uuid index, and `kind` keeps the
// order if two tables ever held the same uuid.
export type UuidRedirectTarget =
  | { kind: "foodbank"; foodbankSlug: string }
  | { kind: "location"; foodbankSlug: string; slug: string }
  | { kind: "donationpoint"; foodbankSlug: string; slug: string };

interface Row {
  kind: 1 | 2 | 3;
  foodbank_slug: string;
  slug: string | null;
}

export async function getUuidRedirectTarget(session: Session, uuid: string): Promise<UuidRedirectTarget | null> {
  const id = normalizeUuid(uuid);
  const row = await session
    .prepare(
      `SELECT 1 AS kind, slug AS foodbank_slug, NULL AS slug FROM foodbank WHERE uuid = ?
       UNION ALL
       SELECT 2, f.slug, l.slug FROM foodbanklocation l JOIN foodbank f ON f.id = l.foodbank_id WHERE l.uuid = ?
       UNION ALL
       SELECT 3, f.slug, d.slug FROM foodbankdonationpoint d JOIN foodbank f ON f.id = d.foodbank_id WHERE d.uuid = ?
       ORDER BY kind LIMIT 1`,
    )
    .bind(id, id, id)
    .first<Row>();
  if (!row) return null;
  if (row.kind === 1) return { kind: "foodbank", foodbankSlug: row.foodbank_slug };
  if (row.kind === 2) return { kind: "location", foodbankSlug: row.foodbank_slug, slug: row.slug as string };
  return { kind: "donationpoint", foodbankSlug: row.foodbank_slug, slug: row.slug as string };
}
