import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { FIVEBAR_EVENTS_URL, FIVEBAR_SITE, sendServerEvent } from "./fivebar";

// sendServerEvent is fire-and-forget from waitUntil, so the two things that
// matter are what it sends (the shape https://fiveb.ar/docs/server-events
// documents) and that nothing it meets -- a refusal, a network error, a hang
// -- ever escapes as a rejection.

let fetchMock: MockInstance<typeof fetch>;
let consoleWarn: MockInstance<typeof console.warn>;

beforeEach(() => {
  fetchMock = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
  vi.stubGlobal("fetch", fetchMock);
  consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  consoleWarn.mockRestore();
});

describe("sendServerEvent", () => {
  it("POSTs the event as JSON to fivebar, for givefood.org.uk, with the token as a bearer", async () => {
    await sendServerEvent("not-a-real-token", {
      name: "/mcp/find_food_banks",
      props: { mcp_outcome: "ok" },
      ip: "203.0.113.7",
      user_agent: "claude-user",
      client: "claude-ai",
      server_timing: "db;dur=12.000, tool;dur=15.000",
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe(FIVEBAR_EVENTS_URL);
    expect(FIVEBAR_EVENTS_URL).toBe("https://fiveb.ar/api/events");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({ Authorization: "Bearer not-a-real-token", "Content-Type": "application/json" });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(init?.body))).toEqual({
      site: "givefood.org.uk",
      name: "/mcp/find_food_banks",
      props: { mcp_outcome: "ok" },
      ip: "203.0.113.7",
      user_agent: "claude-user",
      client: "claude-ai",
      server_timing: "db;dur=12.000, tool;dur=15.000",
    });
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it("names the site as the tally.js tag does, whatever the event carries", async () => {
    expect(FIVEBAR_SITE).toBe("givefood.org.uk");
    // ServerEvent has no site field, so only a cast gets one in; the site is
    // still always Give Food's.
    await sendServerEvent("t", { name: "/mcp/x", ip: "203.0.113.7", site: "other.example" } as never);
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).site).toBe("givefood.org.uk");
  });

  it("gives fivebar 2 seconds", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await sendServerEvent("t", { name: "/mcp/x", ip: "203.0.113.7" });
    expect(timeout).toHaveBeenCalledWith(2000);
    timeout.mockRestore();
  });

  it.each([
    [200, ""],
    [401, '{"error":"invalid token"}'],
    [404, '{"error":"unknown site"}'],
    [503, '{"error":"unavailable"}'],
  ])("resolves, and logs fivebar's reason, when it answers %i", async (status, body) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { status }));

    await expect(sendServerEvent("not-a-real-token-xyz", { name: "/mcp/x", ip: "203.0.113.7" })).resolves.toBeUndefined();
    expect(consoleWarn).toHaveBeenCalledWith(`fivebar event not counted: ${status} ${body}`); // 202 is the only success
    expect(String(consoleWarn.mock.calls[0]![0])).not.toContain("not-a-real-token-xyz");
  });

  it("resolves, and logs, when the request fails or times out", async () => {
    fetchMock.mockRejectedValueOnce(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    await expect(sendServerEvent("t", { name: "/mcp/x", ip: "203.0.113.7" })).resolves.toBeUndefined();

    fetchMock.mockRejectedValueOnce("not even an Error");
    await expect(sendServerEvent("t", { name: "/mcp/x", ip: "203.0.113.7" })).resolves.toBeUndefined();

    expect(consoleWarn.mock.calls.map((c) => c[0])).toEqual([
      "fivebar event not sent: The operation was aborted due to timeout",
      "fivebar event not sent: not even an Error",
    ]);
  });

  it("caps a long error body in the log", async () => {
    fetchMock.mockResolvedValueOnce(new Response("x".repeat(5000), { status: 500 }));
    await sendServerEvent("t", { name: "/mcp/x", ip: "203.0.113.7" });
    expect(String(consoleWarn.mock.calls[0]![0])).toBe(`fivebar event not counted: 500 ${"x".repeat(200)}`);
  });
});
