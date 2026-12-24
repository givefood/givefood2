import { describe, expect, it } from "vitest";
import { addBreadcrumbJsonLd, breadcrumbListJson } from "./breadcrumbJsonLd";

const TRAIL = `<div><nav class="breadcrumb has-arrow-separator" aria-label="breadcrumbs">
  <ul>
    <li><a href="/cy/">Hafan</a></li>
    <li><a href="/cy/needs/at/salisbury/">Banc Bwyd &amp; Salisbury</a></li>
    <li class="is-active"><a href="#" aria-current="page">
      Pwyntiau rhoi
    </a></li>
  </ul>
</nav><h1>x</h1></div>`;

describe("breadcrumbListJson", () => {
  it("builds a BreadcrumbList from the trail, absolute URLs, no URL for the current page", () => {
    expect(JSON.parse(breadcrumbListJson(TRAIL)!)).toEqual({
      "@context": "https://schema.org",
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Hafan", item: "https://www.givefood.org.uk/cy/" },
        { "@type": "ListItem", position: 2, name: "Banc Bwyd & Salisbury", item: "https://www.givefood.org.uk/cy/needs/at/salisbury/" },
        { "@type": "ListItem", position: 3, name: "Pwyntiau rhoi" },
      ],
    });
  });

  it("keeps the last crumb's URL when it is a real link", () => {
    const html = `<nav class="breadcrumb"><ul><li><a href="/">Home</a></li><li><a href="/write/x/">X</a></li></ul></nav>`;
    expect(JSON.parse(breadcrumbListJson(html)!).itemListElement[1]).toEqual({ "@type": "ListItem", position: 2, name: "X", item: "https://www.givefood.org.uk/write/x/" });
  });

  it("returns null for a page without a trail, or with only Home", () => {
    expect(breadcrumbListJson("<p>no nav</p>")).toBeNull();
    expect(breadcrumbListJson(`<nav class="breadcrumb"><ul><li><a href="/">Home</a></li></ul></nav>`)).toBeNull();
  });

  it("escapes < so a crumb can't close the script", () => {
    const html = `<nav class="breadcrumb"><ul><li><a href="/">Home</a></li><li><a href="#">&lt;/script&gt;</a></li></ul></nav>`;
    const json = breadcrumbListJson(html)!;
    expect(json).not.toContain("<");
    expect(JSON.parse(json).itemListElement[1].name).toBe("</script>");
  });

  it("strips tags inside a crumb", () => {
    const html = `<nav class="breadcrumb"><ul><li><a href="/">Home</a></li><li><a href="#"><span>A</span> <b>B</b></a></li></ul></nav>`;
    expect(JSON.parse(breadcrumbListJson(html)!).itemListElement[1].name).toBe("A B");
  });
});

describe("addBreadcrumbJsonLd", () => {
  // After it, the trail would stop being its column's last child, which is
  // what Bulma's :not(:last-child) margin goes by.
  it("puts the script straight before the trail", () => {
    const out = addBreadcrumbJsonLd(TRAIL);
    expect(out).toMatch(/<script type="application\/ld\+json">\{"@context":"https:\/\/schema.org","@type":"BreadcrumbList".*<\/script>\n<nav class="breadcrumb/);
    expect(out.replace(/<script.*<\/script>\n/, "")).toBe(TRAIL);
  });

  it("leaves pages without a trail untouched", () => {
    expect(addBreadcrumbJsonLd("<p>hello</p>")).toBe("<p>hello</p>");
  });
});
