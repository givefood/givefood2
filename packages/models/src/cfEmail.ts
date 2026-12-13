// CLOUDFLARE EMAIL ADDRESS OBFUSCATION, undone. A site behind Cloudflare with
// Scrape Shield's email obfuscation on is served with every address replaced
// by "[email protected]" in a span carrying the real one XOR-encoded in
// data-cfemail, and every mailto: link turned into
// /cdn-cgi/l/email-protection#<hex>. A script Cloudflare injects puts them
// back in a browser; anything that reads the HTML without running it sees
// only "[email protected]".
//
// Every Trussell site (*.foodbank.org.uk) has it on, so the admin check page
// never saw a Trussell food bank's email: Gemini read "[email protected]",
// found no address, and answered with the one we already hold. Llanelli's
// new address was missed that way in Dec 2026.
//
// The encoding: the first byte is the key, and every byte after it, XORed
// with the key, is the address in UTF-8. This decodes both forms in the raw
// HTML before anything reads it. A value that doesn't decode to something
// shaped like an address is left exactly as it was.
//
// Plain bounded regexes, so the cost stays linear in the page (see
// readHtml in workers/site's adminLiveChecks.ts for why that matters).

const ADDRESS_RE = /^[^\s@<>"'&]+@[^\s@<>"'&]+$/;

export function decodeCfEmail(hex: string): string | null {
  if (hex.length < 4 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) return null;
  const key = parseInt(hex.slice(0, 2), 16);
  const bytes = new Uint8Array(hex.length / 2 - 1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16) ^ key;
  let address: string;
  try {
    address = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return null;
  }
  return ADDRESS_RE.test(address) ? address : null;
}

// The element Cloudflare puts the address in: a span inside a link, or the
// link itself when the address was bare text. Its whole content is the
// placeholder, so the element is replaced whole: an <a> by a mailto: link,
// anything else by the address as plain text.
const CFEMAIL_ELEMENT_RE = /<([a-z][a-z0-9]{0,9})\b[^<>]{0,500}?\bdata-cfemail\s*=\s*["']?([0-9a-f]{4,512})["']?[^<>]{0,500}>[^<]{0,200}<\/\1\s*>/gi;

// A link Cloudflare rewrote, the address in its fragment, relative or
// absolute.
const PROTECTED_HREF_RE = /(\bhref\s*=\s*["']?)[^"'\s<>]{0,300}\/cdn-cgi\/l\/email-protection#([0-9a-f]{4,512})/gi;

export function decodeCloudflareEmails(html: string): string {
  if (!html.includes("cfemail") && !html.includes("/cdn-cgi/l/email-protection")) return html;
  return html
    .replace(CFEMAIL_ELEMENT_RE, (whole, tag: string, hex: string) => {
      const address = decodeCfEmail(hex);
      if (!address) return whole;
      return tag.toLowerCase() === "a" ? `<a href="mailto:${address}">${address}</a>` : address;
    })
    .replace(PROTECTED_HREF_RE, (whole, prefix: string, hex: string) => {
      const address = decodeCfEmail(hex);
      return address ? `${prefix}mailto:${address}` : whole;
    });
}
