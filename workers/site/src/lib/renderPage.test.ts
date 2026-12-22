// lib/renderPage.ts -- the Browser Rendering fallback the food bank check and
// its preview proxy use once a site has refused a plain fetch twice.
//
// MOCKED: `@cloudflare/puppeteer` only, as routes/wfbn/screenshot.test.ts
// does. What matters here is the session's shape -- one browser however many
// pages, every page closed, the browser closed once -- and that a failure
// anywhere comes back as null rather than a throw, because the callers treat
// null as "could not read it" and carry on.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPageRenderer } from "./renderPage";

const { launchMock } = vi.hoisted(() => ({ launchMock: vi.fn() }));
vi.mock("@cloudflare/puppeteer", () => ({ default: { launch: launchMock } }));

interface Plan {
  launch: Error | null;
  /** The status goto's response reports, null for no response, or an Error for a rejection. */
  goto: number | null | Error;
  content: string;
  browserClose: Error | null;
}

let plan: Plan;
let calls: string[];
let gotoCalls: { url: string; options: unknown }[];
const BINDING = { fetch: () => {} } as unknown as Fetcher;

beforeEach(() => {
  plan = { launch: null, goto: 200, content: "<html><body>rendered</body></html>", browserClose: null };
  calls = [];
  gotoCalls = [];
  launchMock.mockReset();
  launchMock.mockImplementation(async (binding: unknown) => {
    calls.push("launch");
    expect(binding).toBe(BINDING);
    if (plan.launch) throw plan.launch;
    return {
      newPage: async () => {
        calls.push("newPage");
        return {
          goto: async (url: string, options: unknown) => {
            calls.push("goto");
            gotoCalls.push({ url, options });
            if (plan.goto instanceof Error) throw plan.goto;
            return plan.goto === null ? null : { status: () => plan.goto };
          },
          content: async () => {
            calls.push("content");
            return plan.content;
          },
          close: async () => void calls.push("page.close"),
        };
      },
      close: async () => {
        calls.push("browser.close");
        if (plan.browserClose) throw plan.browserClose;
      },
    };
  });
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("createPageRenderer", () => {
  it("answers the page's HTML once it has loaded", async () => {
    const renderer = createPageRenderer(BINDING);

    expect(await renderer.render("https://newark.foodbank.org.uk/give-help/donate-food/")).toBe(plan.content);
    expect(gotoCalls).toEqual([{ url: "https://newark.foodbank.org.uk/give-help/donate-food/", options: { waitUntil: "domcontentloaded", timeout: 20_000 } }]);
  });

  // Sessions are a limited per-account resource: a check with three refused
  // pages must not start three browsers.
  it("starts one browser for every page it renders, and closes each page", async () => {
    const renderer = createPageRenderer(BINDING);

    await Promise.all([renderer.render("https://a.example/one"), renderer.render("https://a.example/two")]);
    await renderer.close();

    expect(calls.filter((c) => c === "launch")).toHaveLength(1);
    expect(calls.filter((c) => c === "page.close")).toHaveLength(2);
    expect(calls.filter((c) => c === "browser.close")).toHaveLength(1);
    expect(calls.at(-1)).toBe("browser.close");
  });

  it("starts no browser until something is rendered, so close() alone costs nothing", async () => {
    const renderer = createPageRenderer(BINDING);

    await renderer.close();

    expect(launchMock).not.toHaveBeenCalled();
  });

  // A page the browser is refused too is not a page: the error body must not
  // reach the model as the food bank's text.
  it.each([403, 404, 500])("answers null when the browser gets a %i too", async (status) => {
    plan.goto = status;
    const renderer = createPageRenderer(BINDING);

    expect(await renderer.render("https://a.example/")).toBeNull();
    expect(calls).not.toContain("content");
    expect(calls).toContain("page.close");
  });

  it("answers null when navigation gives no response", async () => {
    plan.goto = null;

    expect(await createPageRenderer(BINDING).render("https://a.example/")).toBeNull();
  });

  it.each([
    ["the browser cannot start", "launch"],
    ["navigation times out", "goto"],
  ] as const)("answers null rather than throwing when %s", async (_label, where) => {
    if (where === "launch") plan.launch = new Error("no browser available");
    else plan.goto = new Error("Navigation timeout of 20000 ms exceeded");
    const renderer = createPageRenderer(BINDING);

    expect(await renderer.render("https://a.example/")).toBeNull();
    await expect(renderer.close()).resolves.toBeUndefined();
  });

  it("never throws from close(), even when the browser's own close fails", async () => {
    plan.browserClose = new Error("session already gone");
    const renderer = createPageRenderer(BINDING);
    await renderer.render("https://a.example/");

    await expect(renderer.close()).resolves.toBeUndefined();
  });
});
