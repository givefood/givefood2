import { describe, expect, it } from "vitest";
import { decodeCfEmail, decodeCloudflareEmails } from "./cfEmail";

// Hex values encoded the way Cloudflare does (first byte the key, the rest the
// address's UTF-8 bytes XORed with it), for placeholder addresses.
const INFO = "5a33343c351a3f223b372a363f7435283d"; // info@example.org, key 0x5a
const HELLO = "3c54595050537c59445d514c505912534e5b"; // hello@example.org, key 0x3c
const NOT_AN_ADDRESS = "117f7e6531707f31747c70787d"; // "not an email"
const ACCENTED = "22414344e18b62475a434f524e470c4d5045"; // café@example.org

describe("decodeCfEmail", () => {
  it("decodes an address with the first byte as the key", () => {
    expect(decodeCfEmail(INFO)).toBe("info@example.org");
    expect(decodeCfEmail(HELLO.toUpperCase())).toBe("hello@example.org");
  });

  it("reads the bytes as UTF-8", () => {
    expect(decodeCfEmail(ACCENTED)).toBe("café@example.org");
  });

  it("refuses anything that isn't an address, or isn't hex", () => {
    expect(decodeCfEmail(NOT_AN_ADDRESS)).toBeNull();
    expect(decodeCfEmail("5a3")).toBeNull();
    expect(decodeCfEmail("zz33")).toBeNull();
    expect(decodeCfEmail("")).toBeNull();
  });
});

describe("decodeCloudflareEmails", () => {
  it("puts the address back in a protected link, span and href both", () => {
    const html = `<a href="/cdn-cgi/l/email-protection#${HELLO}"><span class="__cf_email__" data-cfemail="${INFO}">[email&#160;protected]</span></a>`;
    expect(decodeCloudflareEmails(html)).toBe(`<a href="mailto:hello@example.org">info@example.org</a>`);
  });

  it("keeps the text around the span", () => {
    const html = `<a href="https://x.example.org/cdn-cgi/l/email-protection#${INFO}">e: <span class="__cf_email__" data-cfemail="${INFO}">[email&#160;protected]</span></a>`;
    expect(decodeCloudflareEmails(html)).toBe(`<a href="mailto:info@example.org">e: info@example.org</a>`);
  });

  it("turns a bare protected address, which Cloudflare makes a link, into a mailto: link", () => {
    const html = `<p>Write to <a href="/cdn-cgi/l/email-protection" class="__cf_email__" data-cfemail="${INFO}">[email&#160;protected]</a> today</p>`;
    expect(decodeCloudflareEmails(html)).toBe(`<p>Write to <a href="mailto:info@example.org">info@example.org</a> today</p>`);
  });

  it("leaves a value that doesn't decode to an address as it was", () => {
    const html = `<span data-cfemail="${NOT_AN_ADDRESS}">[email&#160;protected]</span><a href="/cdn-cgi/l/email-protection#${NOT_AN_ADDRESS}">x</a>`;
    expect(decodeCloudflareEmails(html)).toBe(html);
  });

  it("returns a page with nothing protected untouched", () => {
    const html = "<p>Email <a href='mailto:info@example.org'>info@example.org</a></p>";
    expect(decodeCloudflareEmails(html)).toBe(html);
  });

  it("stays fast on a page full of near-misses", () => {
    const html = `<span data-cfemail="${INFO}" ${"x".repeat(400)}>`.repeat(5000) + "<a href=" + "/cdn-cgi/l/email-protection".repeat(2000);
    const started = performance.now();
    decodeCloudflareEmails(html);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
