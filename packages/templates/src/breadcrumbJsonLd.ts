// BreadcrumbList JSON-LD for every page that shows a Bulma breadcrumb trail
// (<nav class="breadcrumb ...">), built from that trail after the page is
// rendered, so the two can never disagree and no template has to say the
// trail twice. The script goes straight before the <nav>: Bulma gives a
// breadcrumb a bottom margin unless it's the last thing in its column, and a
// script after it doubled the gap above the dashboards' headings.
//
// The trail's own links are relative ("/", "/cy/needs/at/x/"); JSON-LD needs
// them absolute. The current page's crumb links to "#", and Google's
// breadcrumb rules let the last item go without an `item` URL, so it does.

const SITE_DOMAIN = "https://www.givefood.org.uk";

const NAV_RE = /<nav class="breadcrumb[^"]*"[^>]*>([\s\S]*?)<\/nav>/;
const LINK_RE = /<li[^>]*>\s*<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>\s*<\/li>/g;

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    if (entity[0] === "#") {
      const code = entity[1] === "x" || entity[1] === "X" ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[entity.toLowerCase()] ?? whole;
  });
}

function crumbName(html: string): string {
  return decodeEntities(html.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

export function breadcrumbListJson(html: string): string | null {
  const nav = NAV_RE.exec(html);
  if (!nav) return null;
  const items: Array<Record<string, unknown>> = [];
  for (const [, href, inner] of nav[1]!.matchAll(LINK_RE)) {
    const name = crumbName(inner!);
    if (!name) continue;
    const item: Record<string, unknown> = { "@type": "ListItem", position: items.length + 1, name };
    const link = decodeEntities(href!);
    if (link && link !== "#") item.item = link.startsWith("/") ? `${SITE_DOMAIN}${link}` : link;
    items.push(item);
  }
  // A lone "Home" crumb is not a trail.
  if (items.length < 2) return null;
  const json = JSON.stringify({ "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: items });
  return json.replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function addBreadcrumbJsonLd(html: string): string {
  if (!html.includes('<nav class="breadcrumb')) return html;
  const json = breadcrumbListJson(html);
  if (!json) return html;
  const start = NAV_RE.exec(html)!.index;
  return `${html.slice(0, start)}<script type="application/ld+json">${json}</script>\n${html.slice(start)}`;
}
