import type { Env } from "../../worker-configuration";
import { getChangeLinesForNeed, getLatestCategoriesForItems, getNeedById, replaceNeedLines, type FoodbankChangeRow, type NeedLineInput } from "@givefood/db";
import { categoriseItems } from "@givefood/ai";
import { pyNow } from "@givefood/models";

// "jobs" queue, type "categorise-need" -- one message each time a need is
// published (workers/site's lib/publishedNeedJobs.ts). Gives every line of the
// need a category, which is what the "by item" search, the item dashboards and
// the MCP server's item filter read. A person used to do this by hand on the
// admin's categorise page, which is now where they correct it.
//
// Each item takes the first of:
//   1. the category this need's own line already has (a need edited after it
//      was categorised keeps everything the edit did not touch);
//   2. the category the same item text was last given on any need. This covers
//      about 94% of lines and is a person's judgement, or one they could have
//      corrected, so it beats asking a model again;
//   3. the model's (packages/ai/src/itemCategory.ts).
//
// ALL OR NOTHING. If the model fails, this throws before writing: the message
// retries, and after the last retry the need is simply left uncategorised, as
// the red cross on its admin page shows, with the categorise page there to do
// it by hand.
export interface CategoriseNeedMessage {
  type: "categorise-need";
  needId: number;
}

// change_text values that are not shopping lists (PLAN.md §7). They have never
// been given lines.
const SENTINELS = new Set(["Nothing", "Unknown", "Facebook"]);

function itemsOf(text: string | null): string[] {
  if (text === null || SENTINELS.has(text.trim())) return [];
  return text.split("\n").filter((item) => item.trim() !== "");
}

function sameText(a: FoodbankChangeRow, b: FoodbankChangeRow): boolean {
  return a.change_text === b.change_text && a.excess_change_text === b.excess_change_text;
}

export async function handleCategoriseNeed(message: CategoriseNeedMessage, env: Env): Promise<void> {
  // first-primary: the edit form clears is_categorised moments before it sends
  // this message, and a replica still showing the old flag would skip the need
  // for good.
  const session = env.DB.withSession("first-primary");
  const need = await getNeedById(session, message.needId);
  // Deleted since, or already done: by a person, or by an earlier delivery.
  if (!need || need.is_categorised) return;

  const lines = [
    ...itemsOf(need.change_text).map((item) => ({ item, type: "need" as const })),
    ...itemsOf(need.excess_change_text).map((item) => ({ item, type: "excess" as const })),
  ];
  if (lines.length === 0) return;

  const items = lines.map((line) => line.item);
  const [own, latest] = await Promise.all([getChangeLinesForNeed(session, need.id), getLatestCategoriesForItems(session, items)]);
  const known = (item: string): string | undefined => own.get(item)?.category ?? latest.get(item);

  const unseen = items.filter((item) => known(item) === undefined);
  const fromModel = await categoriseItems(env.OPENROUTER_KEY, unseen);

  if (fromModel.size > 0) {
    // The model calls take seconds, long enough for someone to categorise the
    // need by hand or edit it. Theirs wins; an edit sends its own message.
    const now = await getNeedById(session, need.id);
    if (!now || now.is_categorised || !sameText(now, need)) return;
    console.log(`categorise-need: need ${need.id}, new items: ${[...fromModel].map(([item, category]) => `"${item}" -> ${category}`).join(", ")}`);
  }

  const categorised: NeedLineInput[] = lines.map((line) => ({ ...line, category: known(line.item) ?? fromModel.get(line.item)! }));
  await replaceNeedLines(session, { needId: need.id, needCreated: need.created, needUuid: need.need_id, modified: pyNow() }, categorised);
}
