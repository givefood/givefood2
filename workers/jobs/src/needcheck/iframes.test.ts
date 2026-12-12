import { describe, expect, it } from "vitest";
import {
  IFRAME_MARKER,
  MAX_IFRAMES,
  MAX_IFRAME_CHARS,
  findIframeMarkers,
  iframeBodyHtml,
  iframeKey,
  iframeMarkerScript,
  matchFrames,
  spliceIframes,
  tidyIframeMarkdown,
} from "./iframes";

// iframes.ts's pure half. The binding half (opening a session and reading
// the frames) is exercised through getMarkdown() in scrape.test.ts.

/** The marker the injected script writes, built here independently of the module. */
function marker(index: number, key: string): string {
  let hex = "";
  for (const ch of key) hex += ch.charCodeAt(0).toString(16).padStart(4, "0");
  return `GIVEFOODIFRAME${index}x${hex}GIVEFOODIFRAME`;
}

// ---------------------------------------------------------------------------
// The injected script, run against a minimal fake DOM
// ---------------------------------------------------------------------------

interface FakeIframe {
  src: string;
  width: number;
  height: number;
  replacedWith?: string;
}

/** Runs iframeMarkerScript() over the given iframes and returns what each was replaced with. */
function runScript(iframes: FakeIframe[]): (string | undefined)[] {
  const nodes = iframes.map((frame) => ({
    get src() {
      return frame.src;
    },
    getBoundingClientRect: () => ({ width: frame.width, height: frame.height }),
    parentNode: {
      replaceChild: (replacement: { textContent: string }) => {
        frame.replacedWith = replacement.textContent;
      },
    },
  }));
  const document = {
    querySelectorAll: (selector: string) => (selector === "iframe" ? nodes : []),
    createElement: () => ({ textContent: "" }),
  };
  new Function("document", "URL", iframeMarkerScript())(document, URL);
  return iframes.map((frame) => frame.replacedWith);
}

const SIZED = { width: 460, height: 360 };

describe("iframeMarkerScript", () => {
  it("replaces a content iframe with a marker carrying its index and origin+path", () => {
    const [replaced] = runScript([
      { src: "https://wix-visual-data.appspot.com/index?pageId=z41u9&instance=signed", ...SIZED },
    ]);
    expect(replaced).toBe(marker(0, "https://wix-visual-data.appspot.com/index"));
  });

  it("numbers the kept iframes in document order, skipping the ones it leaves alone", () => {
    const out = runScript([
      { src: "https://docs.google.com/document/d/abc/pub?embedded=true", ...SIZED },
      { src: "https://www.youtube.com/embed/xyz", ...SIZED },
      { src: "https://example.org/list.html", ...SIZED },
    ]);
    expect(out).toEqual([
      marker(0, "https://docs.google.com/document/d/abc/pub"),
      undefined,
      marker(1, "https://example.org/list.html"),
    ]);
  });

  it.each([
    "https://www.youtube.com/embed/xyz",
    "https://www.youtube-nocookie.com/embed/xyz",
    "https://player.vimeo.com/video/1",
    "https://www.google.com/maps/embed?pb=1",
    "https://maps.google.co.uk/maps?q=x",
    "https://www.openstreetmap.org/export/embed.html",
    "https://tpc.googlesyndication.com/safeframe/1",
    "https://td.doubleclick.net/td/rul/1",
    "https://www.facebook.com/plugins/page.php?href=x",
    "https://www.google.com/recaptcha/api2/anchor",
    "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x",
    "https://js.stripe.com/v3/m-outer.html",
  ])("leaves %s alone", (src) => {
    expect(runScript([{ src, ...SIZED }])).toEqual([undefined]);
  });

  it("matches a skipped host exactly or as a subdomain, not as a suffix of another name", () => {
    expect(runScript([{ src: "https://notyoutube.com/list", ...SIZED }])[0]).toBe(marker(0, "https://notyoutube.com/list"));
  });

  it("skips google.com only on its map and captcha paths, so Google Docs embeds are read", () => {
    const out = runScript([
      { src: "https://www.google.com/maps/d/embed?mid=1", ...SIZED },
      { src: "https://docs.google.com/spreadsheets/d/e/x/pubhtml", ...SIZED },
    ]);
    expect(out).toEqual([undefined, marker(0, "https://docs.google.com/spreadsheets/d/e/x/pubhtml")]);
  });

  it("leaves tiny and hidden iframes alone", () => {
    const out = runScript([
      { src: "https://example.org/pixel", width: 1, height: 1 },
      { src: "https://example.org/hidden", width: 0, height: 0 },
      { src: "https://example.org/strip", width: 600, height: 10 },
    ]);
    expect(out).toEqual([undefined, undefined, undefined]);
  });

  it("leaves iframes with no http(s) src alone", () => {
    const out = runScript([
      { src: "", ...SIZED },
      { src: "about:blank", ...SIZED },
      { src: "javascript:void(0)", ...SIZED },
    ]);
    expect(out).toEqual([undefined, undefined, undefined]);
  });

  it(`marks at most ${MAX_IFRAMES} iframes`, () => {
    const out = runScript(Array.from({ length: MAX_IFRAMES + 2 }, (_, i) => ({ src: `https://example.org/${i}`, ...SIZED })));
    expect(out.filter(Boolean)).toHaveLength(MAX_IFRAMES);
    expect(out.slice(MAX_IFRAMES)).toEqual([undefined, undefined]);
  });

  it("never throws into the food bank's page", () => {
    const broken = {
      querySelectorAll: () => {
        throw new Error("boom");
      },
    };
    expect(() => new Function("document", "URL", iframeMarkerScript())(broken, URL)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Markers in the markdown
// ---------------------------------------------------------------------------

describe("findIframeMarkers", () => {
  it("finds every marker in order and decodes its key", () => {
    const md = `Intro\n\n${marker(0, "https://a.example/x")}\n\nMiddle\n\n${marker(1, "https://b.example/y/z")}`;
    expect(findIframeMarkers(md)).toEqual([
      { index: 0, key: "https://a.example/x" },
      { index: 1, key: "https://b.example/y/z" },
    ]);
  });

  it("finds nothing in ordinary markdown", () => {
    expect(findIframeMarkers("# Needs\n\n- Pasta\n- Rice")).toEqual([]);
  });

  it("decodes characters beyond ASCII", () => {
    expect(findIframeMarkers(marker(0, "https://café.example/ü"))).toEqual([{ index: 0, key: "https://café.example/ü" }]);
  });

  it("uses a marker made of letters only", () => {
    expect(IFRAME_MARKER).toMatch(/^[A-Z]+$/);
  });
});

describe("iframeKey", () => {
  it("is the origin and path, without query or fragment", () => {
    expect(iframeKey("https://wix-visual-data.appspot.com/index?pageId=1&instance=x#top")).toBe(
      "https://wix-visual-data.appspot.com/index",
    );
  });

  it("is null for about:blank and anything unparseable", () => {
    expect(iframeKey("about:blank")).toBeNull();
    expect(iframeKey("")).toBeNull();
    expect(iframeKey("not a url")).toBeNull();
  });
});

describe("matchFrames", () => {
  it("pairs each marker with the first unused frame of the same key", () => {
    const refs = [
      { index: 0, key: "https://a.example/x" },
      { index: 1, key: "https://a.example/x" },
      { index: 2, key: "https://b.example/y" },
    ];
    const frames = [
      { key: null, frame: "blank" },
      { key: "https://a.example/x", frame: "first" },
      { key: "https://b.example/y", frame: "bee" },
      { key: "https://a.example/x", frame: "second" },
    ];
    expect([...matchFrames(refs, frames)]).toEqual([
      [0, "first"],
      [1, "second"],
      [2, "bee"],
    ]);
  });

  it("leaves out a marker with no matching frame", () => {
    expect([...matchFrames([{ index: 0, key: "https://a.example/x" }], [{ key: "https://c.example/x", frame: 1 }])]).toEqual([]);
  });
});

describe("iframeBodyHtml", () => {
  it("drops the head, title and all, and keeps the body", () => {
    expect(iframeBodyHtml('<html><head><title>Table Master</title><meta charset="utf-8"></head><body><p>Rice</p></body></html>')).toBe(
      "<html><body><p>Rice</p></body></html>",
    );
  });

  it("does not mistake a <header> for the head", () => {
    const html = "<html><body><header>Needed now</header><p>Rice</p></body></html>";
    expect(iframeBodyHtml(html)).toBe(html);
  });
});

describe("tidyIframeMarkdown", () => {
  it("decodes the entities HTMLRewriter leaves alone, nbsp as a plain space", () => {
    expect(tidyIframeMarkdown("Meat meals&nbsp;\n\nTea &amp; coffee &#163;1 &#x2019; &lt;b&gt; &bogus;")).toBe(
      "Meat meals\n\nTea & coffee £1 ’ <b> &bogus;",
    );
  });

  it("trims each line and squeezes blank lines", () => {
    expect(tidyIframeMarkdown("\n\n  Priority List:  \n\n&nbsp;\n\nMeat meals&nbsp;\n\n\n\nCereals\n")).toBe(
      "Priority List:\n\nMeat meals\n\nCereals",
    );
  });

  it(`cuts to ${MAX_IFRAME_CHARS} characters`, () => {
    expect(tidyIframeMarkdown("x".repeat(MAX_IFRAME_CHARS + 500))).toHaveLength(MAX_IFRAME_CHARS);
  });
});

// ---------------------------------------------------------------------------
// Splicing
// ---------------------------------------------------------------------------

describe("spliceIframes", () => {
  const A = "https://a.example/x";

  it("returns markdown with no markers byte for byte, odd whitespace included", () => {
    const md = "\n# Needs\n\n\n\n- Pasta  \n- Rice\n";
    expect(spliceIframes(md, new Map())).toBe(md);
  });

  it("puts the iframe's markdown where the marker was", () => {
    expect(spliceIframes(`Before\n\n${marker(0, A)}\n\nAfter`, new Map([[0, "- Tea\n- Jam"]]))).toBe(
      "Before\n\n- Tea\n- Jam\n\nAfter",
    );
  });

  it("removes a marker with no content and its blank lines", () => {
    expect(spliceIframes(`Before\n\n${marker(0, A)}\n\nAfter`, new Map())).toBe("Before\n\nAfter");
  });

  it("handles markers at the start and the end", () => {
    expect(spliceIframes(`${marker(0, A)}\n\nMiddle\n\n${marker(1, A)}`, new Map([[0, "One"], [1, "Two"]]))).toBe(
      "One\n\nMiddle\n\nTwo",
    );
    expect(spliceIframes(`${marker(0, A)}\n\nMiddle\n\n${marker(1, A)}`, new Map())).toBe("Middle");
  });

  it("handles adjacent markers, one empty", () => {
    expect(spliceIframes(`A\n\n${marker(0, A)}\n\n${marker(1, A)}\n\nB`, new Map([[1, "Tea"]]))).toBe("A\n\nTea\n\nB");
  });

  it("leaves the text between markers untouched", () => {
    const middle = "Line one  \nLine two\n\n\n\n- item";
    expect(spliceIframes(`${marker(0, A)}\n\n${middle}\n\n${marker(1, A)}`, new Map())).toBe(middle);
  });
});
