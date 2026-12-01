// fivebar server events: counting calls to something with no pages to put
// the tally.js tag on -- here, the MCP server's tool calls (routes/mcp.ts),
// and the apps' screen views (routes/appView.ts), each for its own site.
// https://fiveb.ar/docs/server-events
//
// Each call becomes a pageview of its name on the givefood.org.uk dashboard,
// beside the site's own pages, the same way Jason's OpenCommons MCP servers
// report theirs: the tool as /mcp/<tool>, and how the call went as the
// mcp_outcome custom property. The caller's IP address and user agent tell
// callers apart and place them, exactly as the tag does for a browser;
// fivebar keeps neither. An AI app calls from its own servers, so "where"
// is the app's data centre, not the person using it.
//
// OPTIONAL, AND OFF UNTIL CONFIGURED. Nothing is sent unless the Worker has a
// FIVEBAR_TOKEN secret: a fivebar API token made for givefood.org.uk with
// only "Send events" ticked, so a leaked copy can read nothing. It is NOT in
// wrangler.jsonc's secrets.required list -- see the note there.
//
// NEVER IN THE WAY OF AN ANSWER. Sent from waitUntil after the response is
// built, given 2 seconds, and every failure swallowed: an analytics outage
// must never slow or break a tool call.

export const FIVEBAR_EVENTS_URL = "https://fiveb.ar/api/events";

// The tally.js tag's data-domain (packages/templates/templates/page.njk).
export const FIVEBAR_SITE = "givefood.org.uk";

export interface ServerEvent {
  name: string;
  props?: Record<string, string | number>;
  ip?: string;
  // The caller's id, which fivebar makes the visitor code from in place of the
  // IP address and user agent. fivebar refuses an event with neither ip nor id.
  id?: string;
  user_agent?: string;
  client?: string;
  server_timing?: string;
}

export async function sendServerEvent(token: string, event: ServerEvent, site: string = FIVEBAR_SITE): Promise<void> {
  try {
    const res = await fetch(FIVEBAR_EVENTS_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ...event, site }),
      signal: AbortSignal.timeout(2000),
    });
    // 202 is the only success. Anything else is logged with fivebar's own
    // error word ("invalid token", "unknown site"...), which is what says a
    // token was revoked or mistyped; the body never contains the token.
    if (res.status !== 202) console.warn(`fivebar event not counted: ${res.status} ${(await res.text()).slice(0, 200)}`);
  } catch (err) {
    console.warn(`fivebar event not sent: ${err instanceof Error ? err.message : String(err)}`);
  }
}
