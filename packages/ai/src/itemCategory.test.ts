import { ITEM_CATEGORIES } from "@givefood/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { categoriseItems } from "./itemCategory";

interface SentBody {
  model: string;
  messages: { role: string; content: string }[];
  temperature?: number;
  seed?: number;
  reasoning?: unknown;
  provider?: unknown;
  response_format: { json_schema: { strict: boolean; schema: { properties: { category: { enum: string[] } } } } };
}

let sent: SentBody[];
let answer: (item: string) => unknown;

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  answer = () => ({ category: "Other" });
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as SentBody;
    sent.push(body);
    const item = /^Item: "(.*)"$/s.exec(body.messages[1]!.content)![1]!;
    const reply = answer(item);
    if (reply instanceof Response) return reply;
    return Response.json({ choices: [{ message: { content: JSON.stringify(reply) } }] });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("categoriseItems", () => {
  it("asks once per distinct item and maps each to its own answer", async () => {
    const byItem: Record<string, string> = { Walnuts: "Other", "Pot Rice": "Rice", "Loo Roll (4-Roll Packs)": "Toilet Roll" };
    answer = (item) => ({ category: byItem[item] });

    const result = await categoriseItems("key", ["Walnuts", "Pot Rice", "Walnuts", "Loo Roll (4-Roll Packs)"]);

    expect(Object.fromEntries(result)).toEqual(byItem);
    expect(sent).toHaveLength(3);
  });

  // The benchmarked request. See the note in itemCategory.ts.
  it("sends the benchmarked model, settings and the full category list", async () => {
    await categoriseItems("key", ["Walnuts"]);

    const body = sent[0]!;
    expect(body.model).toBe("deepseek/deepseek-v4.1-flash");
    expect(body.temperature).toBe(0);
    expect(body.seed).toBe(1);
    expect(body.reasoning).toEqual({ enabled: false });
    expect(body.provider).toEqual({ require_parameters: true });
    expect(body.response_format.json_schema.strict).toBe(true);
    expect(body.response_format.json_schema.schema.properties.category.enum).toEqual(ITEM_CATEGORIES);
    expect(body.messages[0]!.role).toBe("system");
    for (const category of ITEM_CATEGORIES) expect(body.messages[0]!.content).toContain(category);
  });

  it("makes no request when there is nothing to ask", async () => {
    expect((await categoriseItems("key", [])).size).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("covers a list longer than one round of requests", async () => {
    const items = Array.from({ length: 20 }, (_, i) => `Item ${i}`);
    expect([...(await categoriseItems("key", items)).keys()]).toEqual(items);
  });

  it.each([{ category: "Nuts" }, {}, null])("throws on an answer that is not one of our categories: %j", async (reply) => {
    answer = () => reply;
    await expect(categoriseItems("key", ["Walnuts"])).rejects.toThrow("no usable category");
  });

  it("throws when OpenRouter refuses the request", async () => {
    answer = () => new Response("no credit", { status: 402 });
    const outcome = expect(categoriseItems("key", ["Walnuts"])).rejects.toThrow("402");
    await vi.runAllTimersAsync();
    await outcome;
  });
});
