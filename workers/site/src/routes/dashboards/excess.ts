import type { Context } from "hono";
import { getRecentPublishedChanges, type ExcessNeedRow } from "@givefood/db";
import { buildPageContext, render } from "@givefood/templates";
import type { AppEnv } from "../../types";
import { dbSession } from "../../lib/session";
import { elapsedMs } from "../../middleware/serverTiming";
import { timesince } from "../../lib/timesince";

const LIMIT = 200;

function pageContext(c: Context<AppEnv>) {
  return { ...buildPageContext({ path: c.req.path }), render_time_ms: elapsedMs(c) };
}

interface ExcessTemplateRow {
  foodbank_name: string | null;
  foodbank_slug: string;
  excess_change_text: string | null;
  created_timesince: string;
}

// The food bank's real slug from foodbankchange_full, not Django's
// FoodbankChange.foodbank_name_slug() (slugify(foodbank_name)), which 404s
// for names with apostrophes or commas and for renamed food banks. A need
// whose food bank is gone keeps the old "" (a link to /needs/at//).
function toTemplateRow(row: ExcessNeedRow, now: Date): ExcessTemplateRow {
  return {
    foodbank_name: row.foodbank_name,
    foodbank_slug: row.foodbank_slug ?? "",
    excess_change_text: row.excess_change_text,
    created_timesince: timesince(row.created, now),
  };
}

// gfdash `excess` (views.py:338-344) -- the 200 most recently created
// published FoodbankChange rows, newest first.
export async function gfdashExcess(c: Context<AppEnv>): Promise<Response> {
  const session = dbSession(c);
  const now = new Date();
  const rows = await getRecentPublishedChanges(session, LIMIT);

  const excesses = rows.map((row) => toTemplateRow(row, now));

  return c.html(await render("dash/excess.njk", { ...pageContext(c), excesses }));
}
