import type { Context } from "hono";
import { buildPageContext, render } from "@givefood/templates";
import type { AppEnv } from "../../types";
import { elapsedMs } from "../../middleware/serverTiming";

// Two static pages that sit beside /privacy/ and work the same way (see
// privacy.ts): English only, with no /cy/, /ga/ or /gd/ form, no database
// reads, and held at the edge for a week (WEEKLY_PAGES in
// ../../middleware/pageCacheControl.ts).
//
// /privacy/delete/ is the page Google Play's Data safety form links to, to
// say how someone deletes what the Give Food app has sent us.
// /terms/ is the terms of use Google's Connected Console asks for before the
// Android app's Gemini actions can be switched on (store/gemini.md in
// givefood/apps).

async function renderStatic(c: Context<AppEnv>, template: string): Promise<Response> {
  const context = buildPageContext({
    path: c.req.path,
    pageTranslatable: false,
  });

  const html = await render(template, {
    ...context,
    render_time_ms: elapsedMs(c),
  });
  return c.html(html);
}

export async function publicDeleteData(c: Context<AppEnv>): Promise<Response> {
  return renderStatic(c, "public/delete_data.njk");
}

export async function publicTerms(c: Context<AppEnv>): Promise<Response> {
  return renderStatic(c, "public/terms.njk");
}
