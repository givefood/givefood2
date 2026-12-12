import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { plusCodesFor } from "./plusCodes";

// A stand-in for Google's reverse geocoder. Every URL asked for is recorded.
let calls: string[] = [];
let answer: unknown = { plus_code: { compound_code: "WX5W+8J Waterlooville, UK", global_code: "9C2WWX5W+8J" } };
let failWith: "network" | "500" | null = null;

beforeEach(() => {
  calls = [];
  failWith = null;
  answer = { plus_code: { compound_code: "WX5W+8J Waterlooville, UK", global_code: "9C2WWX5W+8J" } };
  vi.stubGlobal("fetch", async (input: string) => {
    calls.push(input);
    if (failWith === "network") throw new TypeError("fetch failed");
    if (failWith === "500") return new Response("oops", { status: 500 });
    return Response.json(answer);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const PIN = "50.908362,-1.003419";

describe("plusCodesFor", () => {
  it("computes the global code and takes the locality from Google for a new pin", async () => {
    expect(await plusCodesFor("key", PIN)).toEqual({ global: "9C2WWX5W+8J", compound: "WX5W+8J Waterlooville, UK" });
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!);
    expect(url.origin + url.pathname).toBe("https://maps.googleapis.com/maps/api/geocode/json");
    expect(url.searchParams.get("latlng")).toBe(PIN);
  });

  it("rebuilds the short code from the global one, so the two never disagree", async () => {
    answer = { plus_code: { compound_code: "WX5W+8H Waterlooville, UK" } };
    expect((await plusCodesFor("key", PIN)).compound).toBe("WX5W+8J Waterlooville, UK");
  });

  it("doesn't ask Google again when the pin hasn't moved and the stored codes fit it", async () => {
    const stored = { plus_code_global: "9C2WWX5W+8J", plus_code_compound: "WX5W+8J Waterlooville" };
    expect(await plusCodesFor("key", PIN, stored)).toEqual({ global: "9C2WWX5W+8J", compound: "WX5W+8J Waterlooville" });
    expect(calls).toEqual([]);
  });

  it("asks again when the pin moved or the row has no compound code", async () => {
    await plusCodesFor("key", PIN, { plus_code_global: "9C2WXMC2+H3", plus_code_compound: "XMC2+H3 Eastleigh, UK" });
    await plusCodesFor("key", PIN, { plus_code_global: null, plus_code_compound: null });
    expect(calls).toHaveLength(2);
  });

  it("still gives the global code when Google fails, has no answer, or there is no key", async () => {
    for (const mode of ["network", "500"] as const) {
      failWith = mode;
      expect(await plusCodesFor("key", PIN)).toEqual({ global: "9C2WWX5W+8J", compound: null });
    }
    failWith = null;
    answer = { status: "ZERO_RESULTS", results: [] };
    expect(await plusCodesFor("key", PIN)).toEqual({ global: "9C2WWX5W+8J", compound: null });

    calls = [];
    expect(await plusCodesFor(undefined, PIN)).toEqual({ global: "9C2WWX5W+8J", compound: null });
    expect(calls).toEqual([]);
  });

  it("gives nothing, without a lookup, for a pin it can't read", async () => {
    expect(await plusCodesFor("key", "0,0")).toEqual({ global: null, compound: null });
    expect(await plusCodesFor("key", "")).toEqual({ global: null, compound: null });
    expect(calls).toEqual([]);
  });
});
