import { readFileSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";

// The sticky app bar (includes/appbar.njk). gf.js decides whether to show
// it, and it's a shipped asset with no build step, so this runs THE SHIPPED
// SCRIPT against a fake DOM: which browsers get it, which badge, when it
// appears, and that closing it is remembered for good.
const GF_JS: string = readFileSync(
  fileURLToPath(new URL("../../../dist/static/static/js/gf.js", import.meta.url)),
  "utf8",
);

const UA = {
  androidChrome: "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidWebView: "Mozilla/5.0 (Linux; Android 14; Pixel 7; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36",
  iphoneSafari: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  iphoneChrome: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
  desktop: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

function storage(initial: Record<string, string> = {}) {
  const data: Record<string, string> = { ...initial };
  return {
    data,
    getItem: (k: string) => (k in data ? data[k] : null),
    setItem: (k: string, v: string) => { data[k] = v; },
  };
}

function load(options: {
  ua: string;
  local?: Record<string, string>;
  session?: Record<string, string>;
  standalone?: boolean;
  bar?: boolean;
}) {
  const scrollListeners: Array<() => void> = [];
  const window = {
    location: { hash: "", href: "https://www.givefood.org.uk/" },
    scrollY: 0,
    addEventListener: (type: string, fn: () => void) => { if (type === "scroll") scrollListeners.push(fn); },
    removeEventListener: (type: string, fn: () => void) => {
      const i = scrollListeners.indexOf(fn);
      if (type === "scroll" && i >= 0) scrollListeners.splice(i, 1);
    },
    matchMedia: () => ({ matches: Boolean(options.standalone) }),
  };
  const badges = { ios: { hidden: true }, android: { hidden: true } };
  let onClose: (() => void) | null = null;
  const bar = {
    hidden: true,
    querySelector: (sel: string) => {
      if (sel === '[data-platform="ios"]') return badges.ios;
      if (sel === '[data-platform="android"]') return badges.android;
      if (sel === ".app-bar-close") return { addEventListener: (_t: string, fn: () => void) => { onClose = fn; } };
      return null;
    },
  };
  const bodyClasses = new Set<string>();
  const document = {
    addEventListener: () => {},
    querySelectorAll: () => [],
    getElementById: (id: string) => (id === "app-bar" && options.bar !== false ? bar : null),
    body: { classList: { add: (c: string) => bodyClasses.add(c), remove: (c: string) => bodyClasses.delete(c) } },
  };
  const local = storage(options.local);
  const session = storage(options.session);
  new Function("window", "document", "history", "navigator", "localStorage", "sessionStorage", GF_JS)(
    window, document, {}, { userAgent: options.ua }, local, session,
  );
  const scroll = (y: number) => {
    window.scrollY = y;
    for (const fn of [...scrollListeners]) fn();
  };
  const close = () => onClose?.();
  return { bar, badges, bodyClasses, local, session, scroll, close };
}

describe("gf.js app bar", () => {
  it("shows Android browsers the Google Play badge once they scroll", () => {
    const t = load({ ua: UA.androidChrome });
    expect(t.badges.android.hidden).toBe(false);
    expect(t.badges.ios.hidden).toBe(true);
    expect(t.bar.hidden).toBe(true);
    t.scroll(100);
    expect(t.bar.hidden).toBe(true);
    t.scroll(250);
    expect(t.bar.hidden).toBe(false);
    expect(t.bodyClasses.has("has-app-bar")).toBe(true);
  });

  it("shows straight away on the visitor's second page", () => {
    const t = load({ ua: UA.androidChrome, session: { "gf-app-bar-views": "1" } });
    expect(t.bar.hidden).toBe(false);
  });

  it("shows Chrome on iPhone the App Store badge", () => {
    const t = load({ ua: UA.iphoneChrome, session: { "gf-app-bar-views": "1" } });
    expect(t.bar.hidden).toBe(false);
    expect(t.badges.ios.hidden).toBe(false);
    expect(t.badges.android.hidden).toBe(true);
  });

  // Safari has Apple's Smart App Banner; an Android WebView is most likely
  // inside an app, ours included; desktops aren't phones.
  it.each([
    ["Safari on iPhone", UA.iphoneSafari],
    ["an Android WebView", UA.androidWebView],
    ["a desktop browser", UA.desktop],
  ])("never shows in %s", (_name, ua) => {
    const t = load({ ua, session: { "gf-app-bar-views": "5" } });
    t.scroll(1000);
    expect(t.bar.hidden).toBe(true);
  });

  it("never shows when running as an installed web app", () => {
    const t = load({ ua: UA.androidChrome, standalone: true, session: { "gf-app-bar-views": "5" } });
    expect(t.bar.hidden).toBe(true);
  });

  it("closes for good: hidden now and on every later page", () => {
    const t = load({ ua: UA.androidChrome, session: { "gf-app-bar-views": "1" } });
    t.close();
    expect(t.bar.hidden).toBe(true);
    expect(t.bodyClasses.has("has-app-bar")).toBe(false);
    expect(t.local.data["gf-app-bar-closed"]).toBe("1");

    const later = load({ ua: UA.androidChrome, local: t.local.data, session: { "gf-app-bar-views": "9" } });
    later.scroll(1000);
    expect(later.bar.hidden).toBe(true);
  });

  it("does nothing on pages without the bar", () => {
    expect(() => load({ ua: UA.androidChrome, bar: false })).not.toThrow();
  });
});
