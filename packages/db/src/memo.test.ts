import { afterEach, describe, expect, it, vi } from "vitest";
import { clearMemo, memoised, MEMO_TTL_MS } from "./memo";

// memo.ts: the per-isolate memo behind the coordinate candidate lists and
// the hit beacon's slug->id map. vitest.setup.ts clears it before every test.

afterEach(() => {
  vi.useRealTimers();
});

describe("memoised", () => {
  it("loads once and answers from memory inside the TTL", async () => {
    const load = vi.fn(async () => ["row"]);
    expect(await memoised("k", load)).toEqual(["row"]);
    expect(await memoised("k", load)).toEqual(["row"]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("reloads once the TTL has passed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
    let n = 0;
    const load = vi.fn(async () => ++n);
    expect(await memoised("k", load)).toBe(1);
    vi.setSystemTime(Date.now() + MEMO_TTL_MS - 1);
    expect(await memoised("k", load)).toBe(1);
    vi.setSystemTime(Date.now() + 1);
    expect(await memoised("k", load)).toBe(2);
  });

  it("keeps keys apart", async () => {
    expect(await memoised("a", async () => "A")).toBe("A");
    expect(await memoised("b", async () => "B")).toBe("B");
    expect(await memoised("a", async () => "not read")).toBe("A");
  });

  it("does not memoise a failed load, so the next call retries", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("D1_ERROR")).mockResolvedValueOnce("ok");
    await expect(memoised("k", load)).rejects.toThrow("D1_ERROR");
    expect(await memoised("k", load)).toBe("ok");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("forgets everything on clearMemo()", async () => {
    await memoised("k", async () => "old");
    clearMemo();
    expect(await memoised("k", async () => "new")).toBe("new");
  });
});
