import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";
import { render } from "@givefood/templates";

// Google Ads conversions for the Ad Grants account. Ad Grants requires a real
// conversion every month and conversion-based bidding; the account had
// neither because nothing on the site sent one. static/js/gf.js now does,
// and it is a shipped asset with no build step, so nothing type-checks it or
// runs it. This file evaluates THE SHIPPED SCRIPT against a fake DOM and
// checks which clicks and submits reach gtag, and that the markup it keys
// off still says what it expects.
const GF_JS: string = readFileSync(
  fileURLToPath(new URL("../../../dist/static/static/js/gf.js", import.meta.url)),
  "utf8",
);
const WEBPUSH_JS: string = readFileSync(
  fileURLToPath(new URL("../../../dist/static/static/js/webpush.js", import.meta.url)),
  "utf8",
);

type Listener = (event: unknown) => void;
type GtagCall = [string, string, Record<string, unknown>];

function loadGfJs(options: { gtag?: boolean } = {}) {
  const listeners: Record<string, Listener[]> = {};
  const calls: GtagCall[] = [];
  const window: Record<string, unknown> = {
    location: { hash: "", href: "https://www.givefood.org.uk/" },
    addEventListener: () => {},
  };
  if (options.gtag !== false) {
    window.gtag = (...args: GtagCall) => { calls.push(args); };
  }
  const document = {
    addEventListener: (type: string, fn: Listener) => { (listeners[type] ??= []).push(fn); },
    querySelectorAll: () => [],
    getElementById: () => null,
  };
  new Function("window", "document", "history", GF_JS)(window, document, {});

  const link = (href: string, classes: string[] = []) => {
    const a = {
      getAttribute: (name: string) => (name === "href" ? href : null),
      classList: { contains: (c: string) => classes.includes(c) },
      closest: (sel: string) => (sel === "a[href]" ? a : null),
    };
    return a;
  };
  const click = (target: unknown) => { for (const fn of listeners.click ?? []) fn({ target }); };
  const submit = (hasSubscribeAction: boolean) => {
    const form = {
      querySelector: (sel: string) =>
        sel === 'input[name="action"][value="subscribe"]' && hasSubscribeAction ? {} : null,
    };
    for (const fn of listeners.submit ?? []) fn({ target: form });
  };
  const sentTo = () => calls.map((c) => c[2].send_to);
  return { window, calls, sentTo, link, click, submit };
}

const DOWNLOAD = "AW-448372895/Wws-CJ7NhcUdEJ_B5tUB";
const SIGNUP = "AW-448372895/H7vnCJvNhcUdEJ_B5tUB";
const CONTACT = "AW-448372895/9YNGCJjNhcUdEJ_B5tUB";

describe("gf.js Google Ads conversions", () => {
  it("counts App Store and Google Play links as an app download", () => {
    const page = loadGfJs();
    page.click(page.link("https://apps.apple.com/gb/app/give-food/id6755759247"));
    page.click(page.link("https://play.google.com/store/apps/details?id=uk.org.givefood.android"));
    expect(page.sentTo()).toEqual([DOWNLOAD, DOWNLOAD]);
    expect(page.calls[0]).toEqual([
      "event",
      "conversion",
      { send_to: DOWNLOAD, value: 5, currency: "USD", transport_type: "beacon" },
    ]);
  });

  it("doesn't count another app's store page", () => {
    const page = loadGfJs();
    page.click(page.link("https://apps.apple.com/gb/app/something-else/id123"));
    page.click(page.link("https://play.google.com/store/apps/details?id=uk.org.givefood.android.other"));
    expect(page.calls).toEqual([]);
  });

  it("counts WhatsApp updates and the email updates form as an alert sign-up", () => {
    const page = loadGfJs();
    page.click(page.link("https://wa.me/442039206758?text=subscribe%20hackney"));
    page.submit(true);
    expect(page.sentTo()).toEqual([SIGNUP, SIGNUP]);
  });

  it("ignores other forms", () => {
    const page = loadGfJs();
    page.submit(false);
    expect(page.calls).toEqual([]);
  });

  it("counts calling, emailing or visiting a food bank as a contact", () => {
    const page = loadGfJs();
    page.click(page.link("tel:+441234567890"));
    page.click(page.link("mailto:info@hackney.foodbank.org.uk"));
    page.click(page.link("https://hackney.foodbank.org.uk/?utm_source=givefood", ["website"]));
    expect(page.sentTo()).toEqual([CONTACT, CONTACT, CONTACT]);
  });

  it("doesn't count emailing Give Food, or ordinary links", () => {
    const page = loadGfJs();
    page.click(page.link("mailto:mail@givefood.org.uk"));
    page.click(page.link("https://hackney.foodbank.org.uk/"));
    page.click(page.link("/needs/at/hackney/"));
    page.click({ closest: () => null });
    expect(page.calls).toEqual([]);
  });

  it("does nothing when the Google tag hasn't loaded", () => {
    const page = loadGfJs({ gtag: false });
    page.click(page.link("https://apps.apple.com/gb/app/give-food/id6755759247"));
    expect(page.calls).toEqual([]);
    expect(() => (page.window.gfConversion as (k: string) => void)("signup")).not.toThrow();
  });

  it("is what webpush.js calls once the browser has subscribed", () => {
    expect(WEBPUSH_JS).toContain("window.gfConversion('signup')");
    const page = loadGfJs();
    (page.window.gfConversion as (k: string) => void)("signup");
    expect(page.sentTo()).toEqual([SIGNUP]);
  });
});

// The markup gf.js keys off. If one of these changes, the conversion it
// feeds silently stops counting.
describe("markup the conversions rely on", () => {
  it("the app badges link to the two store pages", async () => {
    const html = await render("includes/appbadges.njk", {});
    expect(html).toContain('href="https://apps.apple.com/gb/app/give-food/id6755759247"');
    expect(html).toContain('href="https://play.google.com/store/apps/details?id=uk.org.givefood.android"');
  });

  it("every page loads the Google tag before gf.js runs", () => {
    const pageNjk = readFileSync(
      fileURLToPath(new URL("../../../../../packages/templates/templates/page.njk", import.meta.url)),
      "utf8",
    );
    expect(pageNjk).toContain("gtag('config', 'AW-448372895')");
    expect(pageNjk).toMatch(/<script src="\/static\/js\/gf\.js\?v=\{\{ version \}\}" defer><\/script>/);
  });

  it("the subscribe form still posts action=subscribe and the WhatsApp number", () => {
    const subscribe = readFileSync(
      fileURLToPath(
        new URL("../../../../../packages/templates/templates/wfbn/foodbank/includes/subscribe.njk", import.meta.url),
      ),
      "utf8",
    );
    expect(subscribe).toContain('<input type="hidden" name="action" value="subscribe">');
    expect(subscribe).toContain("https://wa.me/442039206758?text=subscribe");
  });

  it("food bank website links keep the website class", () => {
    // location.njk links the location's own page when it has one
    // (website_url_with_ref), else the food bank's, under the same class.
    for (const [file, href] of [["index.njk", "url_with_ref"], ["location.njk", "website_url_with_ref"]]) {
      const njk = readFileSync(
        fileURLToPath(new URL(`../../../../../packages/templates/templates/wfbn/foodbank/${file}`, import.meta.url)),
        "utf8",
      );
      expect(njk).toContain(`<a href="{{ ${href} }}" class="website">`);
    }
  });
});
