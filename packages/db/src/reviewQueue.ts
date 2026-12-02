// The review queue (migrations/0026_review_queue.sql): proposals Claude files
// through the admin MCP, decided by the maintainer on /admin/review/.
//
// This module only stores and reads proposals. Applying an accepted change to
// a food bank -- validation, the stale-value check, the cache purge -- lives in
// workers/site's routes/admin/review.ts, next to the check page's Use button
// whose rules it shares.
import type { Session } from "./types";
import { pyNow } from "@givefood/models";

export type ReviewKind = "change" | "flag" | "none";
export type ReviewStatus = "pending" | "accepted" | "rejected" | "dismissed" | "stale" | "undone";

export interface ReviewItem {
  id: number;
  foodbank_id: number;
  batch: string;
  kind: ReviewKind;
  field: string | null;
  old_value: string | null;
  new_value: string | null;
  title: string;
  detail: string | null;
  source_url: string | null;
  evidence: string | null;
  status: ReviewStatus;
  created: string;
  decided: string | null;
  decided_by: string | null;
}

export interface NewReviewItem {
  kind: ReviewKind;
  field?: string | null;
  old_value?: string | null;
  new_value?: string | null;
  title: string;
  detail?: string | null;
  source_url?: string | null;
  evidence?: string | null;
}

const COLUMNS = "id, foodbank_id, batch, kind, field, old_value, new_value, title, detail, source_url, evidence, status, created, decided, decided_by";

// One batch of proposals for one food bank, in one round trip. Returns the new
// rows' ids in input order.
export async function insertReviewItems(session: Session, foodbankId: number, batch: string, items: NewReviewItem[]): Promise<number[]> {
  if (items.length === 0) return [];
  const now = pyNow();
  const statements = items.map((item) =>
    session
      .prepare(
        `INSERT INTO review_item (foodbank_id, batch, kind, field, old_value, new_value, title, detail, source_url, evidence, status, created)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?) RETURNING id`,
      )
      .bind(
        foodbankId,
        batch,
        item.kind,
        item.field ?? null,
        item.old_value ?? null,
        item.new_value ?? null,
        item.title,
        item.detail ?? null,
        item.source_url ?? null,
        item.evidence ?? null,
        now,
      ),
  );
  const results = await session.batch<{ id: number }>(statements);
  return results.map((r) => r.results[0]!.id);
}

export async function getReviewItem(session: Session, id: number): Promise<ReviewItem | null> {
  return session.prepare(`SELECT ${COLUMNS} FROM review_item WHERE id = ?`).bind(id).first<ReviewItem>();
}

// Everything still pending for a food bank, plus what was decided in the same
// batches, so the page can show a decision next to the ones still to make.
// With nothing pending, the most recent batch, so a finished food bank can
// still be looked at and an accepted change undone. Changes first, then
// flags, then "nothing to change", each in the order Claude filed them.
export async function getReviewItemsForFoodbank(session: Session, foodbankId: number): Promise<ReviewItem[]> {
  const { results } = await session
    .prepare(
      `SELECT ${COLUMNS} FROM review_item
        WHERE foodbank_id = ?1
          AND (batch IN (SELECT batch FROM review_item WHERE foodbank_id = ?1 AND status = 'pending')
               OR batch = (SELECT batch FROM review_item WHERE foodbank_id = ?1 ORDER BY id DESC LIMIT 1))
        ORDER BY CASE kind WHEN 'change' THEN 0 WHEN 'flag' THEN 1 ELSE 2 END, id`,
    )
    .bind(foodbankId)
    .all<ReviewItem>();
  return results;
}

export interface ReviewQueueFoodbank {
  foodbank_id: number;
  slug: string;
  name: string;
  pending: number;
}

// Food banks with something pending, the one Claude filed for first at the
// head, so the queue is worked in the order it was filled.
export async function getReviewQueue(session: Session, limit = 100): Promise<ReviewQueueFoodbank[]> {
  const { results } = await session
    .prepare(
      `SELECT r.foodbank_id AS foodbank_id, f.slug AS slug, f.name AS name, COUNT(*) AS pending
         FROM review_item r JOIN foodbank f ON f.id = r.foodbank_id
        WHERE r.status = 'pending'
        GROUP BY r.foodbank_id
        ORDER BY MIN(r.created), MIN(r.id)
        LIMIT ?`,
    )
    .bind(limit)
    .all<ReviewQueueFoodbank>();
  return results;
}

export async function countPendingReviewItems(session: Session, foodbankId: number): Promise<number> {
  const row = await session.prepare("SELECT COUNT(*) AS n FROM review_item WHERE foodbank_id = ? AND status = 'pending'").bind(foodbankId).first<{ n: number }>();
  return row?.n ?? 0;
}

export interface ReviewQueueTotals {
  foodbanks: number;
  items: number;
}

export async function getReviewQueueTotals(session: Session): Promise<ReviewQueueTotals> {
  const row = await session
    .prepare(
      "SELECT COUNT(DISTINCT r.foodbank_id) AS foodbanks, COUNT(*) AS items FROM review_item r JOIN foodbank f ON f.id = r.foodbank_id WHERE r.status = 'pending'",
    )
    .first<ReviewQueueTotals>();
  return { foodbanks: row?.foodbanks ?? 0, items: row?.items ?? 0 };
}

// Moves one item from `from` to `to`, and only from `from`: two tabs pressing
// Accept on the same item, or an Accept arriving after an Undo, cannot both
// take effect. Returns whether this call made the change.
//
// `values`, when given, also records the exact values an Accept is about to
// swap: the stored value it replaces and the cleaned value it writes. Undo
// restores the first and only while the field still holds the second, so it
// puts back what the food bank really had, not Claude's spelling of it.
export async function setReviewItemStatus(
  session: Session,
  id: number,
  from: ReviewStatus,
  to: ReviewStatus,
  decidedBy: string,
  values?: { oldValue: string | null; newValue: string | null },
): Promise<boolean> {
  const result = values
    ? await session
        .prepare("UPDATE review_item SET status = ?, decided = ?, decided_by = ?, old_value = ?, new_value = ? WHERE id = ? AND status = ?")
        .bind(to, pyNow(), decidedBy, values.oldValue, values.newValue, id, from)
        .run()
    : await session
        .prepare("UPDATE review_item SET status = ?, decided = ?, decided_by = ? WHERE id = ? AND status = ?")
        .bind(to, pyNow(), decidedBy, id, from)
        .run();
  return (result.meta?.changes ?? 0) > 0;
}

const FIELD_NAME_RE = /^[a-z_]+$/;

// Sets one food bank field, but only if it still holds exactly `expected`
// (NULL and empty alike), stamping edited and modified as the edit form does.
// The comparison is in the UPDATE itself, so an edit that lands between the
// caller's read and this write is never overwritten: the write simply does
// not happen, and the caller is told. `field` must come from the caller's own
// allowlist; the pattern here is only a backstop against interpolating
// anything else into the SQL.
export async function setFoodbankFieldIfUnchanged(session: Session, foodbankId: number, field: string, expected: string | null, value: string): Promise<boolean> {
  if (!FIELD_NAME_RE.test(field)) throw new Error(`refusing to update unexpected column: ${field}`);
  const now = pyNow();
  const result = await session
    .prepare(`UPDATE foodbank SET ${field} = ?, modified = ?, edited = ? WHERE id = ? AND COALESCE(${field}, '') = ?`)
    .bind(value, now, now, foodbankId, expected ?? "")
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export interface FoodbankToCheck {
  id: number;
  slug: string;
  name: string;
  edited: string | null;
}

// The next food banks to check: open, least recently edited first -- the
// order the maintainer has always worked /admin/foodbanks/ in -- leaving out
// any already waiting in the queue, so a second batch never re-checks the
// first. `skip` pages past ones Claude has already looked at this session but
// found nothing to file for.
export async function getFoodbanksToCheck(session: Session, limit: number, skip = 0): Promise<FoodbankToCheck[]> {
  const { results } = await session
    .prepare(
      `SELECT f.id AS id, f.slug AS slug, f.name AS name, f.edited AS edited FROM foodbank f
        WHERE f.is_closed = 0
          AND NOT EXISTS (SELECT 1 FROM review_item r WHERE r.foodbank_id = f.id AND r.status = 'pending')
        ORDER BY f.edited ASC, f.id ASC
        LIMIT ? OFFSET ?`,
    )
    .bind(limit, skip)
    .all<FoodbankToCheck>();
  return results;
}

export interface ReviewDecisionCounts {
  status: ReviewStatus;
  kind: ReviewKind;
  field: string | null;
  n: number;
}

// How the maintainer has decided Claude's proposals since `since`, by kind and
// field: what Claude reads to learn which kinds of proposal get rejected.
export async function getReviewDecisionCounts(session: Session, since: string): Promise<ReviewDecisionCounts[]> {
  const { results } = await session
    .prepare(
      `SELECT status, kind, field, COUNT(*) AS n FROM review_item
        WHERE status != 'pending' AND decided >= ?
        GROUP BY status, kind, field
        ORDER BY n DESC`,
    )
    .bind(since)
    .all<ReviewDecisionCounts>();
  return results;
}

// The proposals the maintainer rejected most recently, with what Claude said,
// so the next batch can avoid repeating them.
export async function getRecentRejections(session: Session, limit = 20): Promise<(ReviewItem & { slug: string })[]> {
  const { results } = await session
    .prepare(
      `SELECT ${COLUMNS.split(", ").map((c) => `r.${c}`).join(", ")}, f.slug AS slug
         FROM review_item r JOIN foodbank f ON f.id = r.foodbank_id
        WHERE r.status IN ('rejected', 'undone')
        ORDER BY r.decided DESC, r.id DESC
        LIMIT ?`,
    )
    .bind(limit)
    .all<ReviewItem & { slug: string }>();
  return results;
}
