import { ITEM_CATEGORIES } from "@givefood/db";
import { openRouterJsonCall } from "./openrouter";

// Puts one shopping list item into one of the 50 item categories, for items
// nobody has categorised before (workers/jobs' categorise-need looks every
// item up first; about 94% of lines have been seen).
//
// THE PROMPT, SCHEMA, MODEL AND ONE-ITEM-PER-CALL SHAPE ARE AS BENCHMARKED
// (Nov 2026, 1,364 items first seen in 2026, scored against the category a
// person chose): 85% agreement, level with gemini-3.1-flash-lite and ahead of
// every classifier trained on our own history (78-84%). Many of the misses are
// arguable either way -- Sauce or Pasta Sauce, a line naming several items.
// Re-run the benchmark before changing any of them.
const MODEL = "deepseek/deepseek-v4.1-flash";

const SYSTEM_PROMPT =
  "You categorise items from UK food bank shopping lists into exactly one category from a fixed list. " +
  "If a line names several items, pick the category of the first or main item. Use Other only when nothing fits. " +
  `Categories: ${ITEM_CATEGORIES.join(", ")}.`;

const RESPONSE_SCHEMA = {
  type: "object",
  properties: { category: { type: "string", enum: ITEM_CATEGORIES } },
  required: ["category"],
  additionalProperties: false,
};

// A Worker has six connections to spend at once. Any more would sit waiting
// for one with their timeout already running.
const CONCURRENCY = 6;

async function categoriseItem(apiKey: string, item: string): Promise<string> {
  const reply = (await openRouterJsonCall({
    apiKey,
    model: MODEL,
    system: SYSTEM_PROMPT,
    prompt: `Item: "${item}"`,
    responseSchema: RESPONSE_SCHEMA,
    strict: true,
    temperature: 0,
    seed: 1,
    reasoning: { enabled: false },
    retryDelayMs: 2_000,
    timeoutMs: 30_000,
  })) as { category?: unknown } | null;
  const category = reply?.category;
  // The item text comes from a food bank's web page, so the answer is only
  // ever used if it is one of ours.
  if (typeof category !== "string" || !ITEM_CATEGORIES.includes(category)) {
    throw new Error(`categorise: no usable category for "${item}": ${JSON.stringify(reply)}`);
  }
  return category;
}

// Item text -> category, for every item given. Throws if any one fails.
export async function categoriseItems(apiKey: string, items: readonly string[]): Promise<Map<string, string>> {
  const distinct = [...new Set(items)];
  const categories = new Map<string, string>();
  for (let i = 0; i < distinct.length; i += CONCURRENCY) {
    const chunk = distinct.slice(i, i + CONCURRENCY);
    const answers = await Promise.all(chunk.map((item) => categoriseItem(apiKey, item)));
    chunk.forEach((item, n) => categories.set(item, answers[n]!));
  }
  return categories;
}
