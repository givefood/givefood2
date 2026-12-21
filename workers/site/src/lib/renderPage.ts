// READING A PAGE THROUGH A REAL BROWSER, for the admin pages that fetch food
// banks' sites: the food bank check and its preview proxy. Only ever a
// fallback, used once a plain fetch has been refused (403/429) twice.
//
// Why it exists: Dec 2026, Trussell's WordPress sites (*.foodbank.org.uk on
// WP Engine, behind Cloudflare) started refusing fetches from Workers for
// minutes at a time. Newark's donate-food page 403'd both of the check's
// attempts while an ordinary client and Browser Rendering both got a 200, so
// "Could not fetch" was the site's bot protection, not a bad URL. needcheck
// reads every shopping list through Browser Rendering and never saw it.
//
// ONE BROWSER PER RENDERER, launched on the first render and shared by every
// page after it, because sessions are a limited per-account resource and a
// check can have several refused pages. The caller must close() it.

// TYPE-ONLY, as in routes/wfbn/screenshot.ts: the deferred import inside
// launch() stays this module's only runtime reference to puppeteer.
type PuppeteerBrowser = Awaited<ReturnType<(typeof import("@cloudflare/puppeteer"))["default"]["launch"]>>;

// The same 20s a plain fetch of these pages is allowed.
const GOTO_TIMEOUT_MS = 20_000;

export interface PageRenderer {
  /** The page's HTML once loaded, or null when the browser could not read it. */
  render(url: string): Promise<string | null>;
  /** Ends the browser session, if one was started. Never throws. */
  close(): Promise<void>;
}

export function createPageRenderer(binding: Fetcher): PageRenderer {
  let launched: Promise<PuppeteerBrowser> | null = null;
  const launch = (): Promise<PuppeteerBrowser> => {
    // Deferred for the reason screenshot.ts gives: puppeteer is a large module
    // graph and almost no request needs it.
    launched ??= import("@cloudflare/puppeteer").then(({ default: puppeteer }) => puppeteer.launch(binding));
    return launched;
  };

  return {
    async render(url) {
      try {
        const browser = await launch();
        const page = await browser.newPage();
        try {
          const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: GOTO_TIMEOUT_MS });
          if (!res || res.status() !== 200) {
            console.log(`render-page: ${url} answered ${res ? res.status() : "nothing"} in the browser too`);
            return null;
          }
          return await page.content();
        } finally {
          await page.close().catch(() => {});
        }
      } catch (err) {
        console.error(`render-page: could not read ${url} in a browser`, err);
        return null;
      }
    },
    async close() {
      if (!launched) return;
      const browser = await launched.catch(() => null);
      if (browser) await browser.close().catch(() => {});
    },
  };
}
