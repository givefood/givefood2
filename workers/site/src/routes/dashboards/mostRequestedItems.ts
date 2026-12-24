import type { Context } from "hono";
import { getLatestNeedLinesSince, getLatestNeedTextsSince, type Session } from "@givefood/db";
import { buildPageContext, render } from "@givefood/templates";
import type { AppEnv } from "../../types";
import { dbSession } from "../../lib/session";
import { elapsedMs } from "../../middleware/serverTiming";

function pageContext(c: Context<AppEnv>) {
  return { ...buildPageContext({ path: c.req.path }), render_time_ms: elapsedMs(c) };
}

// gfdash `most_requested_items`/`tt_most_requested_items` (views.py:83-143)
// -- the same allowed-days gate as most_excess_items. Django's table listed
// items; since Dec 2026 it lists their categories.
export const ALLOWED_DAYS = [7, 30, 60, 90, 120, 365];
export const DEFAULT_DAYS = 30;
const MS_PER_DAY = 86_400_000;

// The three keyword sentinels views.py's `invalid_text` list excludes --
// exact-string match, not substring, and NOT the same two-item list
// no_items() in @givefood/models checks (that one deliberately omits
// "Facebook" -- see its own comment), so this is spelled out inline
// rather than reusing that helper.
const INVALID_TEXT = new Set(["Nothing", "Unknown", "Facebook"]);

export interface ItemCount {
  item: string;
  count: number;
}

// D1's `created`/`last_need` columns sort correctly as plain text against
// any zero-padded "YYYY-MM-DD HH:MM:SS" prefix, even without matching the
// stored value's ".ffffff" fractional-second width -- see
// packages/db/src/dashboards.ts's getLatestNeedTextsSince for the query
// this feeds.
function sinceIso(days: number, now: Date): string {
  return new Date(now.getTime() - days * MS_PER_DAY).toISOString().slice(0, 19).replace("T", " ");
}

// Counting items as each food bank words them: this page's headline numbers,
// and the MCP server's get_most_requested_items tool (routes/mcp.ts), so the
// two can never disagree about what food banks are asking for. `days` must
// already be one of ALLOWED_DAYS -- the caller decides what an invalid value
// means (a 403 here, a tool error there).
export async function countMostRequestedItems(
  session: Session,
  days: number,
  trusselltrust: boolean,
  now: Date,
): Promise<{ itemsSorted: ItemCount[]; numberFoodbanks: number; numberItems: number }> {
  const rows = await getLatestNeedTextsSince(session, sinceIso(days, now), trusselltrust);

  const items: string[] = [];
  let numberFoodbanks = 0;

  for (const row of rows) {
    if (!INVALID_TEXT.has(row.change_text)) {
      items.push(...row.change_text.split("\n"));
    }
    numberFoodbanks += 1;
  }

  // group_list() (givefood/utils/text.py:133-135) -- a Counter over the
  // flat items list, first-seen order preserved (JS's Map iterates in
  // insertion order, same as Python's Counter). Array.prototype.sort is
  // stable (ES2019+), matching Python's sorted(reverse=True)'s tie
  // behaviour -- equal counts keep this same first-seen order.
  const itemsFreq = new Map<string, number>();
  for (const item of items) {
    itemsFreq.set(item, (itemsFreq.get(item) ?? 0) + 1);
  }
  const itemsSorted: ItemCount[] = Array.from(itemsFreq.entries())
    .map(([item, count]) => ({ item, count }))
    .sort((a, b) => b.count - a.count);

  return { itemsSorted, numberFoodbanks, numberItems: itemsFreq.size };
}

export interface CategoryCount {
  category: string;
  // Food banks asking for anything in the category, not lines: one asking for
  // rice pudding and custard wants "Dessert" once.
  count: number;
  // The wordings asked for most, leaving out any that only repeat the name.
  examples: string[];
}

const MAX_EXAMPLES = 3;
// A wording only one food bank uses is often a sentence, not an item.
const MIN_EXAMPLE_FOODBANKS = 2;

// "Long-Life Milk", "Long Life Milk" and "Longlife Milk" are one item, as are
// "Toilet Roll" and "Toilet Rolls". Only ever compared, never shown.
function wordingKey(item: string): string {
  return item
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['\u2019]/g, "")
    .split(/[^a-z0-9]+/)
    .map((word) => word.replace(/oes$/, "o").replace(/([^s])s$/, "$1"))
    .join("");
}

interface Wording {
  foodbanks: Set<number>;
  spellings: Map<string, number>;
}

// The table: the same food banks' lines, by category.
export async function countMostRequestedCategories(
  session: Session,
  days: number,
  trusselltrust: boolean,
  now: Date,
): Promise<CategoryCount[]> {
  const lines = await getLatestNeedLinesSince(session, sinceIso(days, now), trusselltrust);

  const categories = new Map<string, { foodbanks: Set<number>; wordings: Map<string, Wording> }>();
  for (const line of lines) {
    let category = categories.get(line.category);
    if (!category) categories.set(line.category, (category = { foodbanks: new Set(), wordings: new Map() }));
    category.foodbanks.add(line.foodbank_id);

    const item = line.item.trim();
    const key = wordingKey(item);
    let wording = category.wordings.get(key);
    if (!wording) category.wordings.set(key, (wording = { foodbanks: new Set(), spellings: new Map() }));
    wording.foodbanks.add(line.foodbank_id);
    wording.spellings.set(item, (wording.spellings.get(item) ?? 0) + 1);
  }

  return Array.from(categories, ([category, { foodbanks, wordings }]) => {
    wordings.delete(wordingKey(category));
    const examples = Array.from(wordings.values())
      .filter((wording) => wording.foodbanks.size >= MIN_EXAMPLE_FOODBANKS)
      .sort((a, b) => b.foodbanks.size - a.foodbanks.size)
      .slice(0, MAX_EXAMPLES)
      .map(({ spellings }) => Array.from(spellings).sort((a, b) => b[1] - a[1])[0]![0]);
    return { category, count: foodbanks.size, examples };
  }).sort((a, b) => b.count - a.count);
}

// Shared by both public entry points below -- `trusselltrust` is passed in
// explicitly by the caller (derived from which route matched) rather than
// re-derived from the request path here, so this function's behaviour
// never depends on how it happens to have been reached.
async function renderMostRequestedItems(c: Context<AppEnv>, trusselltrust: boolean): Promise<Response> {
  const daysParam = c.req.query("days") ?? String(DEFAULT_DAYS);
  const days = Number(daysParam);
  if (!ALLOWED_DAYS.includes(days)) {
    return new Response("", { status: 403 });
  }

  const session = dbSession(c);
  const now = new Date();
  const [{ numberFoodbanks, numberItems }, categories] = await Promise.all([
    countMostRequestedItems(session, days, trusselltrust, now),
    countMostRequestedCategories(session, days, trusselltrust, now),
  ]);

  return c.html(
    await render("dash/most_requested_items.njk", {
      ...pageContext(c),
      categories,
      allowed_days: ALLOWED_DAYS,
      days,
      default_days: DEFAULT_DAYS,
      number_foodbanks: numberFoodbanks,
      number_items: numberItems,
      trusselltrust,
    }),
  );
}

// GET /dashboard/most-requested-items/
export async function gfdashMostRequestedItems(c: Context<AppEnv>): Promise<Response> {
  return renderMostRequestedItems(c, false);
}

// GET /dashboard/trusselltrust/most-requested-items/
export async function gfdashTtMostRequestedItems(c: Context<AppEnv>): Promise<Response> {
  return renderMostRequestedItems(c, true);
}
