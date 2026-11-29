import { afterEach, describe, expect, it, vi } from "vitest";
import app from "./index";
import type { Env } from "../worker-configuration";

// github #103: every 404 and 500 under /api/ is JSON, with the CORS header
// that normal API responses carry (lib/apiResponse.ts), so an app or a
// browser client can read why a request failed. Everywhere else keeps the
// site's HTML error pages. The status codes are unchanged, and so are the
// API's empty-body 400s.
//
// Through the real app from ./index, so these are index.ts's real
// app.notFound and app.onError. As in render500.test.ts, the 500s are reached
// the way production reaches them: a route that needs D1, in an env with no
// D1 binding, throws.

const env = {} as unknown as Env;
const ORIGIN = "https://www.givefood.org.uk";

const execCtx = { waitUntil: (p: Promise<unknown>) => void p, passThroughOnException: () => {} } as unknown as ExecutionContext;

const request = async (path: string, init: RequestInit = {}): Promise<Response> =>
  app.fetch(new Request(`${ORIGIN}${path}`, init), env, execCtx);
const get = (path: string) => request(path);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("404s under /api/", () => {
  it.each([
    "/api/2/no-such-endpoint/",
    "/api/1/no-such-endpoint/",
    "/api/3/no-such-endpoint/",
    "/api/no-such-endpoint/",
    "/api/2/no-such-endpoint",
  ])("answers %s with a JSON 404 and the CORS header", async (path) => {
    const res = await get(path);

    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("answers a POST to a GET-only endpoint with the same JSON 404", async () => {
    const res = await request("/api/2/foodbanks/", { method: "POST" });

    expect(res.status).toBe(404);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(await res.json()).toEqual({ error: "Not found" });
  });

  it("still redirects a slash-less URL first, as everywhere else", async () => {
    const res = await get("/api/2/items");

    expect(res.status).toBe(301);
    expect(res.headers.get("Location")).toBe(`${ORIGIN}/api/2/items/`);
  });

  it("keeps the HTML 404 page outside /api/", async () => {
    const res = await get("/no-such-page/");

    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/html/);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("does not treat a path that merely starts with /api as the API", async () => {
    const res = await get("/apiary/");

    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/html/);
  });
});

describe("500s under /api/", () => {
  it.each([
    "/api/2/foodbank/salisbury/",
    "/api/2/foodbanks/search/?lat_lng=51.0688,-1.7945",
    "/api/foodbank/salisbury/",
    "/api/1/foodbank/salisbury/",
    "/api/3/donationpoints/company/tesco/",
  ])("answers %s with a JSON 500 and the CORS header", async (path) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await get(path);

    expect(res.status).toBe(500);
    expect(res.headers.get("Content-Type")).toBe("application/json");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    // Says nothing about what went wrong: the error is logged, not published.
    expect(await res.json()).toEqual({ error: "Something went wrong" });
    expect(errors).toHaveBeenCalledTimes(1);
  });

  it("keeps the HTML 500 page outside /api/", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await get("/needs/at/salisbury/");

    expect(res.status).toBe(500);
    expect(res.headers.get("Content-Type")).toMatch(/^text\/html/);
  });
});

describe("400s under /api/", () => {
  it("leaves the empty-body 400s as they are", async () => {
    const res = await get("/api/2/foodbanks/search/");

    expect(res.status).toBe(400);
    expect(await res.text()).toBe("");
  });
});
