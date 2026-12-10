import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@givefood/db";
import { lookupConstituencyCode, resolveConstituencyId } from "./constituencyLookup";

// A stand-in for postcodes.io: postcode lookups answer from POSTCODES, reverse
// lookups (by lat/lon) from NEAREST. Every URL asked for is recorded.
const POSTCODES: Record<string, string | null> = {
  SP29DY: "E14001460", // Salisbury
  IM44QE: null, // Isle of Man: postcodes.io knows it, but it has no Westminster seat
};
let NEAREST: string | null = "E14001460";
let calls: string[] = [];
let failWith: "network" | "500" | null = null;

beforeEach(() => {
  calls = [];
  NEAREST = "E14001460";
  failWith = null;
  vi.stubGlobal("fetch", async (input: string) => {
    calls.push(input);
    if (failWith === "network") throw new TypeError("fetch failed");
    if (failWith === "500") return new Response("oops", { status: 500 });
    const url = new URL(input);
    if (url.pathname === "/postcodes") {
      return Response.json({ status: 200, result: NEAREST ? [{ codes: { parliamentary_constituency_2024: NEAREST } }] : null });
    }
    const postcode = decodeURIComponent(url.pathname.split("/").pop()!);
    if (!(postcode in POSTCODES)) return Response.json({ status: 404, error: "Postcode not found" }, { status: 404 });
    return Response.json({ status: 200, result: { codes: { parliamentary_constituency_2024: POSTCODES[postcode] } } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("lookupConstituencyCode", () => {
  it("uses the postcode, normalised, and doesn't touch the map pin when the postcode answers", async () => {
    expect(await lookupConstituencyCode(" sp2 9dy ", "51.07,-1.79")).toBe("E14001460");
    expect(calls).toEqual(["https://api.postcodes.io/postcodes/SP29DY"]);
  });

  it("falls back to the nearest postcode to the map pin when the postcode is unknown", async () => {
    NEAREST = "E14001372";
    expect(await lookupConstituencyCode("ZZ99 9ZZ", "54.07,-2.86")).toBe("E14001372");
    expect(calls[1]).toBe("https://api.postcodes.io/postcodes?lat=54.07&lon=-2.86&radius=2000&limit=1");
  });

  it("uses the map pin alone when there is no postcode (MapIt area locations)", async () => {
    expect(await lookupConstituencyCode(null, "51.2648,1.0599")).toBe("E14001460");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("lat=51.2648&lon=1.0599");
  });

  it("returns null for the islands, which have no Westminster constituency", async () => {
    NEAREST = null;
    expect(await lookupConstituencyCode("IM4 4QE", "54.17,-4.51")).toBeNull();
  });

  it("returns null rather than asking about 0,0 or an unparseable pin", async () => {
    expect(await lookupConstituencyCode(null, "0,0")).toBeNull();
    expect(await lookupConstituencyCode(null, "")).toBeNull();
    expect(await lookupConstituencyCode(null, null)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("returns null, never throws, when postcodes.io is down or erroring", async () => {
    failWith = "network";
    expect(await lookupConstituencyCode("SP2 9DY", "51.07,-1.79")).toBeNull();
    failWith = "500";
    expect(await lookupConstituencyCode("SP2 9DY", "51.07,-1.79")).toBeNull();
  });
});

describe("resolveConstituencyId", () => {
  const ids: Record<string, number> = { E14001460: 412 };
  const asked: unknown[][] = [];
  const db = {
    prepare: (sql: string) => ({
      bind: (...binds: unknown[]) => ({
        first: async () => {
          asked.push([sql, ...binds]);
          const id = ids[binds[0] as string];
          return id === undefined ? null : { id };
        },
      }),
    }),
  } as unknown as Session;

  beforeEach(() => {
    asked.length = 0;
  });

  it("turns the ONS code into our constituency row id", async () => {
    expect(await resolveConstituencyId(db, "SP2 9DY", null)).toBe(412);
    expect(asked).toEqual([["SELECT id FROM parliamentaryconstituency WHERE pcon24cd = ?", "E14001460"]]);
  });

  it("returns null for a code we hold no row for", async () => {
    NEAREST = "E99999999";
    expect(await resolveConstituencyId(db, null, "51.1,-1.1")).toBeNull();
  });

  it("doesn't query the database when the lookup found nothing", async () => {
    failWith = "network";
    expect(await resolveConstituencyId(db, "SP2 9DY", "51.07,-1.79")).toBeNull();
    expect(asked).toHaveLength(0);
  });
});
