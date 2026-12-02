import type { Context } from "hono";
import {
  countPendingReviewItems,
  getFoodbankBySlug,
  getFoodbankSlugAndUrlById,
  getReviewItem,
  getReviewItemsForFoodbank,
  getReviewQueue,
  getReviewQueueTotals,
  setReviewItemStatus,
  setFoodbankFieldIfUnchanged,
  touchFoodbank,
  type ReviewItem,
} from "@givefood/db";
import { render } from "@givefood/templates";
import { AGGREGATE_TAG, constituencyTag, foodbankTag } from "@givefood/urls";
import type { AppEnv } from "../../types";
import type { AdminSessionData } from "../../lib/adminAuth";
import { dbSession } from "../../lib/session";
import { issueCsrfToken, verifyCsrf } from "../../lib/csrf";
import { FIELD_LABELS, URL_FIELDS, cleanFieldValue, isReviewableField, sameFieldValue } from "../../lib/foodbankFieldEdit";
import { adminPageContext } from "./pageContext";

// /admin/review/ -- the maintainer's side of the batch food bank check.
//
// Claude files proposals through the admin MCP (migrations/0026_review_queue
// .sql); nothing it files touches a food bank. This page is where they are
// decided, built to be fast: one food bank at a time, every item a row with
// its evidence, Accept and Reject as htmx POSTs that swap just that row, and
// keyboard shortcuts (a, r, u, j, k, Shift+A) so a food bank with nothing
// controversial takes a few keystrokes.
//
// When the last pending item for a food bank is decided, the food bank is
// marked checked (as the Touch button does) and the browser is sent to the
// next one. A finished food bank's page still shows its last batch, so an
// accepted change can be undone.
//
// ACCEPTING A CHANGE uses the check page's Use rules (lib/foodbankFieldEdit
// .ts), plus two of its own:
//   - STALE CHECK. The item carries the value Claude saw. If the food bank no
//     longer holds it, the change is not applied and the item is marked
//     `stale`: an edit made in the admin since Claude looked is never
//     overwritten by an older proposal.
//   - CLAIM, THEN WRITE. The item is moved pending -> accepted before the
//     write and only if it was still pending, so two tabs (or a double
//     keypress) cannot apply it twice. A write that fails puts it back.
// It also purges the food bank's cached pages, as the edit form's save does,
// which the Use button never did.

type Action = "accept" | "reject" | "undo";

function adminEmail(c: Context<AppEnv>): string {
  return (c.get("adminUser") as AdminSessionData | undefined)?.email ?? "unknown";
}

function purge(c: Context<AppEnv>, slug: string, constituencySlug: string | null): void {
  const tags = [foodbankTag(slug), AGGREGATE_TAG];
  if (constituencySlug) tags.push(constituencyTag(constituencySlug));
  c.executionCtx.waitUntil(c.env.PURGE_Q.send({ tags }).catch((err: unknown) => console.error("review: purge enqueue failed", err)));
}

interface ItemView extends ReviewItem {
  label: string;
  is_url: boolean;
  current_value: string | null;
  // The server's own stale test, so the page's "changed since Claude looked"
  // warning agrees with what Accept will do.
  changed_since: boolean;
  message?: string | null;
}

function itemView(item: ReviewItem, foodbank: Record<string, unknown>, message: string | null = null): ItemView {
  const field = item.field ?? "";
  const reviewable = isReviewableField(field);
  const current = item.kind === "change" && reviewable ? ((foodbank[field] as string | null) ?? null) : null;
  return {
    ...item,
    label: reviewable ? FIELD_LABELS[field] : field,
    is_url: URL_FIELDS.has(field) || /^https?:\/\//.test(item.new_value ?? ""),
    current_value: current,
    changed_since: item.kind === "change" && reviewable && !sameFieldValue(field, current, item.old_value),
    message,
  };
}

// GET /admin/review/ -- the head of the queue, or the empty state.
export async function adminReviewQueue(c: Context<AppEnv>): Promise<Response> {
  const db = dbSession(c);
  const queue = await getReviewQueue(db, 1);
  const done = c.req.query("done");
  if (queue[0]) {
    const next = `/admin/review/${queue[0].slug}/`;
    return c.redirect(done ? `${next}?done=${encodeURIComponent(done)}` : next, 302);
  }
  const html = await render("admin/review.njk", {
    ...(await adminPageContext(c, "review")),
    foodbank: null,
    items: [],
    totals: { foodbanks: 0, items: 0 },
    done_slug: done ?? null,
  });
  return c.html(html);
}

// GET /admin/review/<slug>/
export async function adminReviewFoodbank(c: Context<AppEnv>): Promise<Response> {
  const db = dbSession(c);
  const foodbank = await getFoodbankBySlug(db, c.req.param("slug")!);
  if (!foodbank) return c.notFound();

  const [items, totals, queue] = await Promise.all([getReviewItemsForFoodbank(db, foodbank.id), getReviewQueueTotals(db), getReviewQueue(db, 100)]);
  const position = queue.findIndex((q) => q.foodbank_id === foodbank.id);
  const following = queue.find((q) => q.foodbank_id !== foodbank.id) ?? null;

  const html = await render("admin/review.njk", {
    ...(await adminPageContext(c, "review")),
    foodbank,
    items: items.map((item) => itemView(item, foodbank as unknown as Record<string, unknown>)),
    pending: items.filter((i) => i.status === "pending").length,
    totals,
    position: position === -1 ? null : position + 1,
    next_slug: following?.slug ?? null,
    // For the keyboard script's `n`. JSON so it is a JS literal; slugs are
    // [a-z0-9-] only, so it cannot close the <script> it sits in.
    next_url_json: JSON.stringify(following ? `/admin/review/${following.slug}/` : null),
    done_slug: c.req.query("done") ?? null,
  });
  return c.html(html);
}

type Outcome = { status: "accepted" | "rejected" | "dismissed" | "stale" | "undone"; message?: string } | { error: string };

type Db = ReturnType<typeof dbSession>;
type Foodbank = NonNullable<Awaited<ReturnType<typeof getFoodbankBySlug>>>;

// ONE D1 session per request, passed down, never a fresh dbSession() per
// helper: this database has read replication, and a read in a new session
// straight after a write in another can land on a replica that has not seen
// it -- which would re-render an accepted item as still pending.
async function decide(c: Context<AppEnv>, db: Db, item: ReviewItem, action: Action, foodbank: Foodbank): Promise<Outcome> {
  const by = adminEmail(c);

  if (action === "reject") {
    if (item.status !== "pending") return { error: "Already decided" };
    const to = item.kind === "flag" ? "dismissed" : "rejected";
    return (await setReviewItemStatus(db, item.id, "pending", to, by)) ? { status: to } : { error: "Already decided" };
  }

  if (action === "undo") {
    if (item.kind !== "change" || item.status !== "accepted") return { error: "Only an accepted change can be undone" };
    const field = item.field ?? "";
    if (!isReviewableField(field)) return { error: "Not a field this page can change" };
    const current = (foodbank as unknown as Record<string, string | null>)[field] ?? null;
    if (!sameFieldValue(field, current, item.new_value)) return { error: "The field has been changed again since, so it was left alone" };
    if (!(await setReviewItemStatus(db, item.id, "accepted", "undone", by))) return { error: "Already undone" };
    // Conditional on the value just read, so an edit landing in between is
    // not overwritten either. old_value is the exact value Accept replaced.
    let written: boolean;
    try {
      written = await setFoodbankFieldIfUnchanged(db, foodbank.id, field, current, item.old_value ?? "");
    } catch (err) {
      console.error("review: undoing a change failed", err);
      await setReviewItemStatus(db, item.id, "undone", "accepted", by);
      return { error: "The database refused the change, so nothing was saved" };
    }
    if (!written) {
      await setReviewItemStatus(db, item.id, "undone", "accepted", by);
      return { error: "The field has been changed again since, so it was left alone" };
    }
    purge(c, foodbank.slug, foodbank.parliamentary_constituency_slug ?? null);
    return { status: "undone" };
  }

  // accept
  if (item.status !== "pending") return { error: "Already decided" };
  if (item.kind === "flag") return { error: "A flag is dismissed, not accepted" };
  if (item.kind === "none") {
    return (await setReviewItemStatus(db, item.id, "pending", "accepted", by)) ? { status: "accepted" } : { error: "Already decided" };
  }

  const field = item.field ?? "";
  if (!isReviewableField(field)) return { error: `Claude proposed a change to ${field || "no field"}, which this page cannot make` };
  const current = (foodbank as unknown as Record<string, string | null>)[field] ?? null;

  if (!sameFieldValue(field, current, item.old_value)) {
    await setReviewItemStatus(db, item.id, "pending", "stale", by);
    return { status: "stale", message: "Not applied: the food bank's value has changed since Claude looked." };
  }
  const cleaned = cleanFieldValue(field, item.new_value ?? "");
  if (!cleaned.ok) return { error: cleaned.error };
  if (field === "contact_email" && !cleaned.value) return { error: "A food bank must have a contact email" };

  // The claim records exactly what is being swapped, for Undo.
  if (!(await setReviewItemStatus(db, item.id, "pending", "accepted", by, { oldValue: current, newValue: cleaned.value }))) return { error: "Already decided" };
  if (!sameFieldValue(field, current, cleaned.value)) {
    let written: boolean;
    try {
      written = await setFoodbankFieldIfUnchanged(db, foodbank.id, field, current, cleaned.value);
    } catch (err) {
      console.error("review: applying a change failed", err);
      await setReviewItemStatus(db, item.id, "accepted", "pending", by);
      return { error: "The database refused the change, so nothing was saved" };
    }
    if (!written) {
      // Someone saved this field between the read above and the write.
      await setReviewItemStatus(db, item.id, "accepted", "stale", by);
      return { status: "stale", message: "Not applied: the food bank's value changed while this was being accepted." };
    }
    purge(c, foodbank.slug, foodbank.parliamentary_constituency_slug ?? null);
  }
  return { status: "accepted" };
}

// Called after every decision: once nothing is pending for the food bank it
// counts as checked, and the browser moves on to the next one.
async function finishIfDone(c: Context<AppEnv>, db: Db, foodbankId: number, slug: string): Promise<boolean> {
  if ((await countPendingReviewItems(db, foodbankId)) > 0) return false;
  await touchFoodbank(db, foodbankId);
  c.header("HX-Redirect", `/admin/review/?done=${encodeURIComponent(slug)}`);
  return true;
}

async function checkCsrf(c: Context<AppEnv>): Promise<boolean> {
  const body = await c.req.parseBody();
  const csrfToken = typeof body.csrf_token === "string" ? body.csrf_token : undefined;
  return verifyCsrf(c, c.env.CSRF_SECRET, csrfToken);
}

// POST /admin/review/item/<id>/<accept|reject|undo>/
export async function adminReviewItemAction(c: Context<AppEnv>): Promise<Response> {
  const id = Number(c.req.param("id"));
  const action = c.req.param("action");
  if (!Number.isInteger(id) || (action !== "accept" && action !== "reject" && action !== "undo")) return c.notFound();
  if (!(await checkCsrf(c))) return c.text("Forbidden", 403);

  const db = dbSession(c);
  const item = await getReviewItem(db, id);
  if (!item) return c.notFound();
  const foodbank = await foodbankById(db, item.foodbank_id);
  if (!foodbank) return c.notFound();

  const outcome = await decide(c, db, item, action, foodbank);
  const fresh = (await getReviewItem(db, id))!;
  const freshFoodbank = (await getFoodbankBySlug(db, foodbank.slug)) ?? foodbank;

  if (!c.req.header("HX-Request")) {
    if ("error" in outcome) return c.text(outcome.error, 400);
    const finished = (await countPendingReviewItems(db, foodbank.id)) === 0;
    if (finished) await touchFoodbank(db, foodbank.id);
    return c.redirect(finished ? `/admin/review/?done=${encodeURIComponent(foodbank.slug)}` : `/admin/review/${foodbank.slug}/`, 302);
  }

  if (!("error" in outcome) && action !== "undo") await finishIfDone(c, db, foodbank.id, foodbank.slug);
  const message = "error" in outcome ? outcome.error : (outcome.message ?? null);
  return c.html(
    await render("admin/includes/review_item.njk", {
      item: itemView(fresh, freshFoodbank as unknown as Record<string, unknown>, message),
      csrf_token: await issueCsrfToken(c, c.env.CSRF_SECRET),
      foodbank: freshFoodbank,
    }),
  );
}

// POST /admin/review/<slug>/accept-all/ -- every pending change and "nothing
// to change" for this food bank that the page showed. Flags are left for an explicit Dismiss: they
// are the items that need a person to go and look.
export async function adminReviewAcceptAll(c: Context<AppEnv>): Promise<Response> {
  const body = await c.req.parseBody({ all: true });
  const csrfToken = typeof body.csrf_token === "string" ? body.csrf_token : undefined;
  if (!(await verifyCsrf(c, c.env.CSRF_SECRET, csrfToken))) return c.text("Forbidden", 403);
  const db = dbSession(c);
  let foodbank = await getFoodbankBySlug(db, c.req.param("slug")!);
  if (!foodbank) return c.notFound();

  // ONLY THE ITEMS THE PAGE SHOWED. The form carries the id of every pending
  // item it rendered; anything filed since the page loaded is left pending
  // for the maintainer to see, never accepted unseen.
  const rawIds = body.item;
  const shown = new Set((Array.isArray(rawIds) ? rawIds : rawIds === undefined ? [] : [rawIds]).map((v) => Number(v)).filter((n) => Number.isInteger(n)));
  const items = (await getReviewItemsForFoodbank(db, foodbank.id)).filter((i) => i.status === "pending" && i.kind !== "flag" && shown.has(i.id));
  for (const item of items) {
    await decide(c, db, item, "accept", foodbank);
    // Re-read between items: two proposals for the same field must each see
    // the value the one before left behind, or the second would clobber the
    // first without its stale check ever firing.
    foodbank = (await getFoodbankBySlug(db, foodbank.slug)) ?? foodbank;
  }

  if (c.req.header("HX-Request")) {
    if (!(await finishIfDone(c, db, foodbank.id, foodbank.slug))) c.header("HX-Redirect", `/admin/review/${foodbank.slug}/`);
    return c.body(null, 204);
  }
  const finished = (await countPendingReviewItems(db, foodbank.id)) === 0;
  if (finished) await touchFoodbank(db, foodbank.id);
  return c.redirect(finished ? `/admin/review/?done=${encodeURIComponent(foodbank.slug)}` : `/admin/review/${foodbank.slug}/`, 302);
}

async function foodbankById(db: Db, id: number): Promise<Foodbank | null> {
  const row = await getFoodbankSlugAndUrlById(db, id);
  return row ? getFoodbankBySlug(db, row.slug) : null;
}
