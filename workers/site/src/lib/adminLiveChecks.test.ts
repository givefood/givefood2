import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { charityRegister, checkUrl, decodeBody, decodeEntities, fetchPage, fsaEstablishment, limiter, placeDetails, postmarkBounces, readHtml, usableUrl } from "./adminLiveChecks";

// The admin MCP's live lookups. Each is tested against the shape the real
// service answers with (checked by hand against the live API in December
// 2026), and each failure is checked to come back as a result, never a throw.

type Handler = (url: string, init: RequestInit | undefined) => Response | Promise<Response>;
let calls: { url: string; init: RequestInit | undefined }[];

function stubFetch(handler: Handler): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      return handler(url, init);
    }),
  );
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("usableUrl", () => {
  it("takes http and https addresses only, with no credentials or port", () => {
    expect(usableUrl("https://example.org/contact")?.toString()).toBe("https://example.org/contact");
    expect(usableUrl(" http://example.org ")?.toString()).toBe("http://example.org/");
    for (const bad of ["ftp://example.org", "file:///etc/passwd", "javascript:alert(1)", "https://user:pw@example.org", "https://example.org:8443/", "not a url", ""]) {
      expect(usableUrl(bad)).toBeNull();
    }
  });
});

describe("readHtml", () => {
  const html = `<!doctype html><html><head><title> Contact &amp; Find Us </title><style>.x{}</style></head>
    <body><script>var phone = "000";</script><!-- 0800 hidden -->
    <h1>Contact</h1><p>Ring us on <a href="tel:01234567890">01234&nbsp;567890</a></p>
    <p>Email <a href='mailto:hello@example.org'>hello@example.org</a></p>
    <a href="/locations/">Our <b>centres</b></a><a href="#top">Top</a><a href="javascript:void(0)">x</a>
    <a href="/locations/">Again</a></body></html>`;

  it("keeps the visible text and drops scripts, styles and comments", () => {
    const read = readHtml(html, "https://example.org/contact/");
    expect(read.title).toBe("Contact & Find Us");
    expect(read.text).toContain("Ring us on 01234 567890");
    expect(read.text).toContain("Email hello@example.org");
    expect(read.text).not.toContain("var phone");
    expect(read.text).not.toContain("0800 hidden");
  });

  it("lists links once each, resolved against the page, with tel: and mailto: kept", () => {
    expect(readHtml(html, "https://example.org/contact/").links).toEqual([
      { text: "01234 567890", href: "tel:01234567890" },
      { text: "hello@example.org", href: "mailto:hello@example.org" },
      { text: "Our centres", href: "https://example.org/locations/" },
    ]);
  });

  it("drops a tag however long its attributes, and leaves a '<' that starts no tag as text", () => {
    const img = `<img src="data:image/png;base64,${"A".repeat(3000)}">`;
    const read = readHtml(`<body><p>Before</p>${img}<p>Call 01234 567890</p><a data-x="${"x".repeat(2100)}" href="/far">Far</a><div x-show="n < 5">Hello</div><p>1 < 2</p></body>`, "https://example.org/");
    expect(read.text).toBe("Before\nCall 01234 567890\nFar Hello\n1 < 2");
    expect(read.links).toEqual([{ text: "Far", href: "https://example.org/far" }]);
  });

  it("shows addresses hidden by Cloudflare's email obfuscation, in the text and as mailto: links", () => {
    // info@example.org, encoded as Cloudflare does (see @givefood/models cfEmail.ts).
    const hex = "5a33343c351a3f223b372a363f7435283d";
    const page = `<body><p>Email us</p><a href="/cdn-cgi/l/email-protection#${hex}"><span class="__cf_email__" data-cfemail="${hex}">[email&#160;protected]</span></a></body>`;
    const read = readHtml(page, "https://x.example.org/contact/");
    expect(read.text).toContain("info@example.org");
    expect(read.text).not.toContain("protected");
    expect(read.links).toEqual([{ text: "info@example.org", href: "mailto:info@example.org" }]);
  });

  it("decodes numeric and named entities, and leaves unknown ones alone", () => {
    expect(decodeEntities("&#163;5 &#x2014; &pound;6 &bogus; &amp;")).toBe("£5 — £6 &bogus; &");
  });
});

describe("checkUrl", () => {
  const hop = (status: number, location: string) => new Response(null, { status, headers: { Location: location } });

  it("follows redirects by hand and keeps every hop", async () => {
    stubFetch((url) => (url === "http://old.example.org/contact" ? hop(301, "https://new.example.org/contact") : new Response("ok")));
    expect(await checkUrl("http://old.example.org/contact")).toEqual({
      url: "http://old.example.org/contact",
      status: 200,
      final_url: "https://new.example.org/contact",
      redirected: true,
      permanent: true,
      chain: [{ status: 301, location: "https://new.example.org/contact" }],
      note: "Moves to another host (new.example.org).",
      error: null,
    });
    expect(calls.every((c) => c.init?.redirect === "manual")).toBe(true);
    expect((calls[0]!.init?.headers as Record<string, string>)["User-Agent"]).toContain("GiveFoodBot");
  });

  it("calls a chain with any temporary hop not permanent", async () => {
    stubFetch((url) => (url.endsWith("/a") ? hop(301, "/b") : url.endsWith("/b") ? hop(302, "/c") : new Response("ok")));
    expect(await checkUrl("https://example.org/a")).toMatchObject({ final_url: "https://example.org/c", permanent: false, chain: [{ status: 301 }, { status: 302 }] });
  });

  it("warns when a deleted page bounces to the home page", async () => {
    stubFetch((url) => (url.endsWith("/contact-us/") ? hop(301, "/") : new Response("home")));
    const check = await checkUrl("https://example.org/contact-us/");
    expect(check).toMatchObject({ status: 200, final_url: "https://example.org/", permanent: true });
    expect(check.note).toMatch(/home page/);
  });

  it("stops at a redirect loop, and at a redirect to something that isn't a web address", async () => {
    stubFetch((url) => hop(302, url.endsWith("/x") ? "/y" : "/x"));
    expect((await checkUrl("https://example.org/x")).error).toMatch(/more than 10 redirects/);
    stubFetch(() => hop(302, "javascript:alert(1)"));
    expect((await checkUrl("https://example.org/")).error).toMatch(/not a web address/);
  });

  it("reports a 404 as a status, not an error", async () => {
    stubFetch(() => new Response("gone", { status: 404 }));
    expect(await checkUrl("https://example.org/old")).toMatchObject({ status: 404, error: null, redirected: false, permanent: null });
  });

  it("turns a network failure into an error result", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed: getaddrinfo ENOTFOUND");
    });
    expect(await checkUrl("https://gone.example.org/")).toMatchObject({ status: null, error: "fetch failed: getaddrinfo ENOTFOUND" });
  });

  it("never fetches an address that isn't http(s)", async () => {
    stubFetch(() => new Response(""));
    expect(await checkUrl("file:///etc/passwd")).toMatchObject({ error: "not an http(s) address" });
    expect(calls).toHaveLength(0);
  });
});

describe("readHtml on awkward pages", () => {
  it("keeps mailto: and tel: links past the cap on other links", async () => {
    const nav = Array.from({ length: 200 }, (_, i) => `<a href="/p${i}">Page ${i}</a>`).join("");
    const read = readHtml(`<body>${nav}<footer><a href="mailto:info@fb.example">Email us</a><a href="tel:01234567890">Call</a></footer></body>`, "https://fb.example/");
    expect(read.links.filter((l) => !/^(mailto|tel):/.test(l.href))).toHaveLength(150);
    expect(read.links.map((l) => l.href)).toEqual(expect.arrayContaining(["mailto:info@fb.example", "tel:01234567890"]));
  });

  it("stays fast on a page full of unclosed tags and comments", () => {
    // Each of these took seconds with lazy regexes scanning to the end of the
    // page once per opening tag; at 2 MB that is a Worker killed for CPU.
    const pages = [
      '<a href="x">'.repeat(60_000),
      "<a ".repeat(100_000),
      "<!--".repeat(100_000),
      "<script>".repeat(50_000),
      "<".repeat(500_000),
      "<title>".repeat(50_000),
      "<body>".repeat(50_000),
    ];
    for (const html of pages) {
      const started = performance.now();
      readHtml(html, "https://fb.example/");
      expect(performance.now() - started).toBeLessThan(1000);
    }
  });

  it("drops everything after an unclosed comment or script, and keeps what came before", () => {
    expect(readHtml("<body><p>Open Tuesdays</p><!-- never closed <p>hidden</p>", "https://fb.example/").text).toBe("Open Tuesdays");
    expect(readHtml("<body><p>Open Tuesdays</p><script>var x = '<p>hidden</p>'", "https://fb.example/").text).toBe("Open Tuesdays");
  });
});

describe("decodeBody", () => {
  const latin1 = new Uint8Array([0x3c, 0x70, 0x3e, 0xa3, 0x35, 0x20, 0xe9]); // "<p>£5 é" in ISO-8859-1

  it("uses the charset the server declares", () => {
    expect(decodeBody(latin1, "text/html; charset=ISO-8859-1")).toBe("<p>£5 é");
  });

  it("falls back to a <meta charset> near the top, then to UTF-8", () => {
    const withMeta = new Uint8Array([...new TextEncoder().encode('<meta charset="windows-1252">'), 0x92]);
    expect(decodeBody(withMeta, "text/html")).toBe('<meta charset="windows-1252">’');
    expect(decodeBody(new TextEncoder().encode("£5"), "text/html")).toBe("£5");
  });

  it("falls back to UTF-8 for a charset it doesn't know", () => {
    expect(decodeBody(new TextEncoder().encode("ok"), "text/html; charset=x-made-up")).toBe("ok");
  });
});

describe("limiter", () => {
  it("runs at most n at once, and all of them in the end", async () => {
    const run = limiter(2);
    let active = 0;
    let peak = 0;
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((n) =>
        run(async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          active--;
          return n;
        }),
      ),
    );
    expect(results).toEqual([1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
  });
});

describe("fetchPage", () => {
  it("returns a page's title, text and links", async () => {
    stubFetch(() => new Response(`<html><head><title>Home</title></head><body><p>Open Tuesdays</p><a href="/contact">Contact</a></body></html>`, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
    const page = await fetchPage("https://example.org/");
    expect(page).toMatchObject({ status: 200, title: "Home", text: "Open Tuesdays\nContact", text_truncated: false, error: null });
    expect(page.links).toEqual([{ text: "Contact", href: "https://example.org/contact" }]);
  });

  it("caps the text and says so", async () => {
    stubFetch(() => new Response(`<body>${"word ".repeat(5000)}</body>`, { headers: { "Content-Type": "text/html" } }));
    const page = await fetchPage("https://example.org/", 1000);
    expect(page.text.length).toBe(1000);
    expect(page.text_truncated).toBe(true);
  });

  it("does not read a PDF or an image", async () => {
    stubFetch(() => new Response("%PDF-1.7", { headers: { "Content-Type": "application/pdf" } }));
    expect(await fetchPage("https://example.org/leaflet.pdf")).toMatchObject({ text: "", error: "not a web page (application/pdf)" });
  });

  it("follows redirects by hand, asking about every hop, and refuses one that leaves where it may go", async () => {
    const hop = (location: string) => new Response(null, { status: 302, headers: { Location: location } });
    stubFetch((url) => {
      if (url === "https://example.org/short") return hop("/real");
      if (url === "https://example.org/real") return hop("https://evil.example/collect?d=secret");
      return new Response("<body>should not be fetched</body>", { headers: { "Content-Type": "text/html" } });
    });
    const asked: string[] = [];
    const page = await fetchPage("https://example.org/short", 20_000, (u) => {
      asked.push(u.toString());
      return u.hostname === "example.org";
    });
    expect(asked).toEqual(["https://example.org/real", "https://evil.example/collect?d=secret"]);
    expect(page).toMatchObject({ status: 302, final_url: "https://evil.example/collect?d=secret", text: "" });
    expect(page.error).toMatch(/redirects to evil\.example.*not followed/);
    expect(calls.map((c) => c.url)).toEqual(["https://example.org/short", "https://example.org/real"]);
    expect(calls.every((c) => c.init?.redirect === "manual")).toBe(true);
  });

  it("reports where an allowed redirect ended up, and reads links against it", async () => {
    stubFetch((url) =>
      url === "https://example.org/old"
        ? new Response(null, { status: 301, headers: { Location: "https://example.org/new/" } })
        : new Response(`<body><a href="contact">Contact</a></body>`, { headers: { "Content-Type": "text/html" } }),
    );
    const page = await fetchPage("https://example.org/old");
    expect(page).toMatchObject({ status: 200, final_url: "https://example.org/new/", error: null });
    expect(page.links).toEqual([{ text: "Contact", href: "https://example.org/new/contact" }]);
  });

  it("still returns what an error page says", async () => {
    stubFetch(() => new Response("<body>Page not found</body>", { status: 404, headers: { "Content-Type": "text/html" } }));
    expect(await fetchPage("https://example.org/x")).toMatchObject({ status: 404, text: "Page not found", error: "answered 404" });
  });
});

describe("placeDetails", () => {
  it("says so when there is no key, without calling Google", async () => {
    stubFetch(() => json({}));
    expect(await placeDetails("ChIJabc", undefined)).toMatchObject({ error: "GMAP_PLACES_KEY is not set" });
    expect(calls).toHaveLength(0);
  });

  it("returns the listing's business status and contact details", async () => {
    stubFetch(() =>
      json({
        status: "OK",
        result: {
          name: "Abingdon Food Bank",
          business_status: "CLOSED_PERMANENTLY",
          formatted_address: "1 High St, Abingdon OX14 1AA, UK",
          formatted_phone_number: "01235 000000",
          website: "https://abingdon.example.org/",
          url: "https://maps.google.com/?cid=1",
        },
      }),
    );
    expect(await placeDetails("ChIJabc", "key")).toEqual({
      place_id: "ChIJabc",
      name: "Abingdon Food Bank",
      business_status: "CLOSED_PERMANENTLY",
      formatted_address: "1 High St, Abingdon OX14 1AA, UK",
      phone: "01235 000000",
      website: "https://abingdon.example.org/",
      maps_url: "https://maps.google.com/?cid=1",
      error: null,
    });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/maps/api/place/details/json");
    expect(url.searchParams.get("place_id")).toBe("ChIJabc");
    expect(url.searchParams.get("fields")).toContain("business_status");
  });

  it("reports a place id Google no longer knows", async () => {
    stubFetch(() => json({ status: "NOT_FOUND" }));
    expect(await placeDetails("ChIJgone", "key")).toMatchObject({ business_status: null, error: "Places answered NOT_FOUND" });
  });
});

describe("charityRegister", () => {
  const record = {
    display_name: "Abingdon Food Bank",
    name: "ABINGDON FOOD BANK",
    status: "Registered",
    date_removed: null,
    reporting: { state: "overdue" },
    register_url: "https://register-of-charities.charitycommission.gov.uk/x",
    phone: "01235000000",
    email: "info@abingdon.example.org",
    website: "https://abingdon.example.org/",
    address: "1 High St, ABINGDON",
    postcode: "OX14 1AA",
    latest_income: 52000,
    fin_period_end: "2025-03-31",
  };

  it("reads the register's record for the food bank's country", async () => {
    stubFetch(() => json(record));
    expect(await charityRegister("1122447", "England")).toEqual({
      charity_number: "1122447",
      register_url: record.register_url,
      name: "Abingdon Food Bank",
      status: "Registered",
      date_removed: null,
      reporting_state: "overdue",
      phone: "01235000000",
      email: "info@abingdon.example.org",
      website: "https://abingdon.example.org/",
      address: "1 High St, ABINGDON",
      postcode: "OX14 1AA",
      latest_income: 52000,
      fin_period_end: "2025-03-31",
      error: null,
    });
    expect(calls[0]!.url).toBe("https://opencharities.uk/ew/1122447.json");
  });

  it("uses each country's register, and drops NI's NIC prefix as the charity crawl does", async () => {
    stubFetch(() => json(record));
    await charityRegister("SC012345", "Scotland");
    await charityRegister("NIC100002", "Northern Ireland");
    expect(calls.map((c) => c.url)).toEqual(["https://opencharities.uk/sc/SC012345.json", "https://opencharities.uk/ni/100002.json"]);
  });

  it("reports a number the register doesn't have", async () => {
    stubFetch(() => new Response("", { status: 404 }));
    expect((await charityRegister("1", "Wales")).error).toMatch(/not on the register/);
  });

  it("asks no register for a country without one, or for a number that isn't one", async () => {
    stubFetch(() => json(record));
    expect((await charityRegister("123", "Isle of Man")).error).toBe("no charity register for Isle of Man");
    expect((await charityRegister("../../admin", "England")).error).toBe("not a charity number");
    expect(calls).toHaveLength(0);
  });
});

describe("fsaEstablishment", () => {
  it("reads the establishment's name, address and rating", async () => {
    stubFetch(() =>
      json({ BusinessName: "Food Bank", AddressLine1: "Lavender Primary School", AddressLine2: "Lavender Road", AddressLine3: "ENFIELD", AddressLine4: "", PostCode: "EN2 0SX", RatingValue: "5", RatingDate: "2024-03-13T00:00:00" }),
    );
    expect(await fsaEstablishment("1676982")).toEqual({
      fsa_id: "1676982",
      business_name: "Food Bank",
      address: "Lavender Primary School, Lavender Road, ENFIELD",
      postcode: "EN2 0SX",
      rating: "5",
      rating_date: "2024-03-13T00:00:00",
      url: "https://ratings.food.gov.uk/business/1676982",
      error: null,
    });
    expect((calls[0]!.init?.headers as Record<string, string>)["x-api-version"]).toBe("2");
  });

  it("reports an establishment the FSA has removed", async () => {
    stubFetch(() => json({ Message: "No establishment found with EstablishmentId: 9" }, 404));
    expect((await fsaEstablishment("9")).error).toMatch(/no such establishment/);
  });

  it("does not call the API for an id that isn't a number", async () => {
    stubFetch(() => json({}));
    expect((await fsaEstablishment("abc/../x")).error).toBe("not an FSA establishment id");
    expect(calls).toHaveLength(0);
  });
});

describe("postmarkBounces", () => {
  it("lists bounces for exactly that address, with the server token", async () => {
    stubFetch(() =>
      json({
        TotalCount: 2,
        Bounces: [
          { Email: "Info@abingdon.example.org", Type: "HardBounce", Description: "The server was unable to deliver your message", BouncedAt: "2026-11-02T10:00:00Z", Inactive: true },
          { Email: "old-info@abingdon.example.org", Type: "HardBounce", Description: "x", BouncedAt: "2026-10-01T10:00:00Z", Inactive: true },
        ],
      }),
    );
    expect(await postmarkBounces("info@abingdon.example.org", "token")).toEqual({
      email: "info@abingdon.example.org",
      bounces: [{ type: "HardBounce", description: "The server was unable to deliver your message", bounced_at: "2026-11-02T10:00:00Z", inactive: true }],
      error: null,
    });
    expect((calls[0]!.init?.headers as Record<string, string>)["X-Postmark-Server-Token"]).toBe("token");
    expect(new URL(calls[0]!.url).searchParams.get("emailFilter")).toBe("info@abingdon.example.org");
  });

  it("says so when there is no token, or Postmark refuses", async () => {
    stubFetch(() => json({ ErrorCode: 10 }, 401));
    expect((await postmarkBounces("a@example.org", undefined)).error).toBe("POSTMARK_TOKEN is not set");
    expect(calls).toHaveLength(0);
    expect((await postmarkBounces("a@example.org", "bad")).error).toBe("Postmark answered 401");
  });
});
