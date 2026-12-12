// Reading the content of embedded iframes into a need check's page.
//
// WHY. Some food banks keep their shopping list inside an embedded iframe:
// a Wix "Table Master" or HTML embed, a Google Doc published to the web, a
// widget from another site. The Browser Rendering /markdown endpoint
// converts the top-level document only, so a list that lives in an iframe
// never reaches the model. Redhill (December 2026) was the case that showed
// it: its Priority List is a Table Master iframe on
// wix-visual-data.appspot.com, absent from both the server HTML and the
// rendered markdown.
//
// HOW, in two renders, and only the second is new work:
//
//   1. The REST /markdown call that already happens for every food bank
//      carries a small addScriptTag script (iframeMarkerScript() below).
//      After the page has loaded it replaces each embedded iframe worth
//      reading with a one-line marker paragraph, so the markdown says where
//      each iframe sat and which page it showed. Iframes it skips (ads,
//      maps, video players, social embeds, anything hidden or tiny) are left
//      untouched, so a page with none of the others gets exactly the
//      markdown it got before.
//   2. Only when the markdown has markers, scrape.ts opens one session on
//      the BROWSER binding, renders the page again, reads each matching
//      frame's HTML in place, converts it, and splices it in where its marker
//      is (spliceIframes() below).
//
// WHY NOT FETCH EACH IFRAME URL ON ITS OWN. Tried first, against Redhill:
// the Table Master URL answers 403 without the parent page as Referer, and
// with it renders an empty table, because the app gets its data from the
// Wix page around it by postMessage. Reading the frame inside the page it
// belongs to is the only way that works for embeds like that, and it works
// for the simple ones too.
//
// WHY THE TOP PAGE STAYS ON REST. scrape.ts's long comment on getMarkdown:
// the model's output is only stable if its input is, and every published
// need was extracted from REST markdown. Only the iframe content is
// converted by the binding path's own converter, and only for pages that
// have iframes.

/** The marker the injected script writes. Letters only, so no markdown converter escapes it. */
export const IFRAME_MARKER = "GIVEFOODIFRAME";

/** At most this many iframes are read from one page, in document order. */
export const MAX_IFRAMES = 5;

/** Each iframe's markdown is cut to this many characters, so one runaway embed can't flood the prompt. */
export const MAX_IFRAME_CHARS = 20_000;

/** Smaller than this, in CSS pixels, an iframe is a tracker or a hidden widget, not content. */
export const MIN_IFRAME_WIDTH = 50;
export const MIN_IFRAME_HEIGHT = 20;

/**
 * Iframes never read. `host` matches that host and any subdomain of it;
 * `path`, when given, must prefix the iframe's path too (so google.com/maps
 * is skipped but docs.google.com is not).
 */
export const SKIPPED_IFRAMES: readonly { host: string; path?: string }[] = [
  // Video and audio players.
  { host: "youtube.com" },
  { host: "youtube-nocookie.com" },
  { host: "youtu.be" },
  { host: "vimeo.com" },
  { host: "dailymotion.com" },
  { host: "wistia.com" },
  { host: "wistia.net" },
  { host: "vidyard.com" },
  { host: "loom.com" },
  { host: "spotify.com" },
  { host: "soundcloud.com" },
  // Maps.
  { host: "google.com", path: "/maps" },
  { host: "google.co.uk", path: "/maps" },
  { host: "maps.google.com" },
  { host: "maps.google.co.uk" },
  { host: "openstreetmap.org" },
  { host: "bing.com", path: "/maps" },
  { host: "mapbox.com" },
  { host: "what3words.com" },
  // Ads and trackers.
  { host: "doubleclick.net" },
  { host: "googlesyndication.com" },
  { host: "googleadservices.com" },
  { host: "googletagmanager.com" },
  { host: "google-analytics.com" },
  { host: "adnxs.com" },
  { host: "amazon-adsystem.com" },
  { host: "criteo.com" },
  { host: "criteo.net" },
  { host: "taboola.com" },
  { host: "outbrain.com" },
  // Social embeds. Facebook has its own scrape type, and its posts were the
  // largest source of rejected needs in the October 2026 review.
  { host: "facebook.com" },
  { host: "twitter.com" },
  { host: "x.com" },
  { host: "instagram.com" },
  { host: "tiktok.com" },
  { host: "linkedin.com" },
  { host: "pinterest.com" },
  // Captchas, payments and chat widgets.
  { host: "google.com", path: "/recaptcha" },
  { host: "recaptcha.net" },
  { host: "hcaptcha.com" },
  { host: "challenges.cloudflare.com" },
  { host: "stripe.com" },
  { host: "paypal.com" },
  { host: "tawk.to" },
  { host: "intercom.io" },
];

/**
 * The script sent as the REST call's addScriptTag. Plain ES5 on purpose: it
 * runs in whatever page the food bank has, and must never throw there. It
 * writes each kept iframe's index and origin+path (as UTF-16 hex, so nothing
 * in it can be read as markdown) into a marker, which is all step 2 needs
 * to find the same frame again: the full URL can differ between renders
 * (Wix signs it with a timestamp).
 */
export function iframeMarkerScript(): string {
  const config = JSON.stringify({
    marker: IFRAME_MARKER,
    max: MAX_IFRAMES,
    minWidth: MIN_IFRAME_WIDTH,
    minHeight: MIN_IFRAME_HEIGHT,
    skip: SKIPPED_IFRAMES.map((s) => ({ h: s.host, p: s.path ?? "" })),
  });
  return `(function(){try{var c=${config};var fs=document.querySelectorAll("iframe");var n=0;for(var i=0;i<fs.length&&n<c.max;i++){var f=fs[i];var u;try{u=new URL(f.src)}catch(e){continue}if(u.protocol!=="http:"&&u.protocol!=="https:")continue;var r=f.getBoundingClientRect();if(r.width<c.minWidth||r.height<c.minHeight)continue;var h=u.hostname.toLowerCase();var s=false;for(var j=0;j<c.skip.length;j++){var k=c.skip[j];if((h===k.h||h.slice(-k.h.length-1)==="."+k.h)&&u.pathname.indexOf(k.p)===0){s=true;break}}if(s)continue;var key=u.origin+u.pathname;var x="";for(var q=0;q<key.length;q++){x+=("000"+key.charCodeAt(q).toString(16)).slice(-4)}var p=document.createElement("p");p.textContent=c.marker+n+"x"+x+c.marker;f.parentNode.replaceChild(p,f);n++}}catch(e){}})();`;
}

/** One marker found in the rendered markdown: the iframe's place in the page and the page it showed. */
export interface IframeRef {
  index: number;
  /** origin + pathname, e.g. "https://wix-visual-data.appspot.com/index". */
  key: string;
}

const MARKER_RE = new RegExp(`${IFRAME_MARKER}(\\d+)x([0-9a-f]*)${IFRAME_MARKER}`, "g");

function decodeKey(hex: string): string {
  let out = "";
  for (let i = 0; i + 4 <= hex.length; i += 4) out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  return out;
}

/** The markers in a page's markdown, in order. */
export function findIframeMarkers(markdown: string): IframeRef[] {
  return [...markdown.matchAll(MARKER_RE)].map((m) => ({ index: Number(m[1]), key: decodeKey(m[2]!) }));
}

/** origin + pathname of a frame's URL, the same key the injected script writes, or null for about:blank and the like. */
export function iframeKey(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return parsed.origin + parsed.pathname;
}

/**
 * Pair each marker with a frame from the second render: the first unused
 * frame showing the same origin+path, in document order. A marker with no
 * match is left out, and its marker is simply removed by spliceIframes().
 */
export function matchFrames<F>(refs: IframeRef[], frames: { key: string | null; frame: F }[]): Map<number, F> {
  const used = new Set<number>();
  const matched = new Map<number, F>();
  for (const ref of refs) {
    const at = frames.findIndex((f, i) => !used.has(i) && f.key === ref.key);
    if (at === -1) continue;
    used.add(at);
    matched.set(ref.index, frames[at]!.frame);
  }
  return matched;
}

const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * Drop the frame's <head>, so its <title> ("Table Master") isn't read as
 * page text. The binding path's converter reads the whole document, which
 * is right for a page and wrong for a frame inside one.
 */
export function iframeBodyHtml(html: string): string {
  return html.replace(/<head[\s>][\s\S]*?<\/head>/i, "");
}

/**
 * Tidy an iframe's markdown: decode the entities HTMLRewriter leaves as
 * written (Redhill's table ends every item with &nbsp;), trim each line,
 * squeeze blank lines, and cut to MAX_IFRAME_CHARS so one runaway embed
 * can't flood the prompt.
 */
export function tidyIframeMarkdown(markdown: string): string {
  const decoded = markdown.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code === 160 ? " " : code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return ENTITIES[name.toLowerCase()] ?? entity;
  });
  const tidy = decoded
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return tidy.length > MAX_IFRAME_CHARS ? tidy.slice(0, MAX_IFRAME_CHARS).trimEnd() : tidy;
}

/**
 * Replace each marker with its iframe's markdown, or remove it when there is
 * none. Only the blank lines around a marker are touched: the rest of the
 * page's markdown is returned byte for byte, because the need check compares
 * its output against needs extracted from that same text.
 */
export function spliceIframes(markdown: string, contents: Map<number, string>): string {
  // split() with one capture group alternates: text, marker index, text, ...
  const parts = markdown.split(new RegExp(`\\n*[ \\t]*${IFRAME_MARKER}(\\d+)x[0-9a-f]*${IFRAME_MARKER}[ \\t]*\\n*`));
  if (parts.length === 1) return markdown;
  const blocks: string[] = [];
  parts.forEach((part, i) => {
    const block = i % 2 === 0 ? part : (contents.get(Number(part)) ?? "");
    if (block) blocks.push(block);
  });
  return blocks.join("\n\n");
}
