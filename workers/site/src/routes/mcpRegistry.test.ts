import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SERVER_INFO } from "./mcp";

// workers/site/server.json is the listing for /mcp in the official MCP
// Registry (registry.modelcontextprotocol.io). The registry only changes when
// someone publishes it again, under a version it hasn't seen, so these checks
// keep the file honest against what /mcp itself reports: bump
// MCP_SERVER_VERSION and this test asks for server.json to follow, which is
// the reminder to republish (see the "MCP Registry" section of README.md).
const SERVER_JSON = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../server.json"), "utf8"),
) as {
  name: string;
  title: string;
  description: string;
  version: string;
  icons: { src: string }[];
  remotes: { type: string; url: string }[];
};

describe("server.json (MCP Registry listing)", () => {
  it("is under the givefood.org.uk domain namespace", () => {
    // Domain auth (a TXT record on givefood.org.uk) grants uk.org.givefood/*
    // and its subdomains; any other prefix can't be published by us.
    expect(SERVER_JSON.name).toMatch(/^uk\.org\.givefood\/[a-zA-Z0-9._-]+$/);
  });

  it("carries the same version, title and description as serverInfo", () => {
    expect(SERVER_JSON.version).toBe(SERVER_INFO.version);
    expect(SERVER_JSON.title).toBe(SERVER_INFO.title);
    expect(SERVER_JSON.description).toBe(SERVER_INFO.description);
  });

  it("keeps the description within the registry's 100-character limit", () => {
    expect(SERVER_JSON.description.length).toBeLessThanOrEqual(100);
  });

  it("points at the www streamable HTTP endpoint, not the apex", () => {
    // The apex 301s to www, and an MCP client may not follow a redirect on POST.
    expect(SERVER_JSON.remotes).toEqual([{ type: "streamable-http", url: "https://www.givefood.org.uk/mcp" }]);
  });

  it("lists serverInfo's icon", () => {
    expect(SERVER_JSON.icons.map((i) => i.src)).toContain(SERVER_INFO.icons[0]!.src);
  });
});
