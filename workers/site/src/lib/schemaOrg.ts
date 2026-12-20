import { toDashedUuid, type DonationPointRow, type FoodbankLocationRowNarrow, type FoodbankWithLatestNeed } from "@givefood/db";
import { charityRegisterUrl, emailOrFoodbankEmail, fsaUrl, phoneOrFoodbankPhone } from "@givefood/models";

// JSON-LD (schema.org) for the food bank, location, donation point and
// constituency pages. Started as a port of the Django models' schema_org()
// methods; reworked in Dec 2026 to be valid schema.org that Google's Rich
// Results Test and validator.schema.org accept without warnings: no null or
// empty-object values, properties only on types that define them, ISO country
// codes.

const SITE_DOMAIN = "https://www.givefood.org.uk";

const REGISTERS: Record<string, { name: string; opencharities: string }> = {
  England: { name: "Charity Commission for England and Wales", opencharities: "ew" },
  Wales: { name: "Charity Commission for England and Wales", opencharities: "ew" },
  Scotland: { name: "Office of the Scottish Charity Regulator", opencharities: "sc" },
  "Northern Ireland": { name: "Charity Commission for Northern Ireland", opencharities: "ni" },
};

// The two networks a food bank can belong to. Identity only (name, site,
// charity number, links to the same entity elsewhere): contact details for
// someone else's organisation go stale here, as Trussell's office address did.
const NETWORKS: Record<string, Record<string, unknown>> = {
  Trussell: {
    "@type": "NGO",
    name: "Trussell",
    url: "https://www.trussell.org.uk",
    identifier: charityIdentifier("1110522", "England"),
    sameAs: ["https://www.wikidata.org/wiki/Q15621299", "https://opencharities.uk/ew/1110522"],
  },
  IFAN: {
    "@type": "NGO",
    name: "Independent Food Aid Network",
    alternateName: "IFAN",
    url: "https://www.foodaidnetwork.org.uk",
    identifier: charityIdentifier("1180382", "England"),
    sameAs: ["https://www.wikidata.org/wiki/Q109638006", "https://opencharities.uk/ew/1180382"],
  },
};

function present(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim() !== "";
}

// Drops keys whose value is null, undefined or an empty string, so the
// builders can list every property in order and let absent ones fall away.
function compact(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    if (Array.isArray(value) && value.length === 0) continue;
    out[key] = value;
  }
  return out;
}

function charityIdentifier(charityNumber: string | null, country: string | null): Record<string, unknown> | null {
  if (!present(charityNumber)) return null;
  const register = country ? REGISTERS[country] : undefined;
  return compact({ "@type": "PropertyValue", propertyID: register?.name, value: charityNumber.trim() });
}

function opencharitiesUrl(charityNumber: string | null, country: string | null): string | null {
  if (!present(charityNumber)) return null;
  const register = country ? REGISTERS[country] : undefined;
  if (!register) return null;
  const number = register.opencharities === "ni" ? charityNumber.trim().replace(/^NIC/i, "") : charityNumber.trim();
  return `https://opencharities.uk/${register.opencharities}/${encodeURIComponent(number)}`;
}

// schema.org wants an ISO 3166-1 alpha-2 code. Jersey, Guernsey and the Isle
// of Man are not part of GB, and donation points store the first two only as
// "Channel Islands" (or nothing at all), so the postcode decides.
export function isoCountry(postcode: string | null, country: string | null): string {
  const area = (postcode ?? "").trim().toUpperCase().slice(0, 2);
  if (area === "JE") return "JE";
  if (area === "GY") return "GG";
  if (area === "IM") return "IM";
  if (country === "Jersey") return "JE";
  if (country === "Guernsey") return "GG";
  if (country === "Isle of Man") return "IM";
  return "GB";
}

// Addresses are stored one line per row with CRLF breaks; JSON-LD wants one
// string, and a literal "\r\n" in it reads badly wherever it is shown.
function oneLine(address: string | null): string | null {
  if (!present(address)) return null;
  return address
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(", ");
}

function postalAddress(row: { address: string | null; postcode: string | null; district?: string | null; country: string | null }): Record<string, unknown> {
  const region = present(row.country) && row.country !== "Channel Islands" ? row.country : null;
  return compact({
    "@type": "PostalAddress",
    streetAddress: oneLine(row.address),
    addressLocality: row.district,
    addressRegion: region,
    postalCode: row.postcode?.trim(),
    addressCountry: isoCountry(row.postcode, row.country),
  });
}

// lat_lng is the NOT NULL column (latitude/longitude are nullable). A
// malformed value yields no geo rather than NaN, which JSON writes as null.
function geoCoordinates(latLng: string | null): Record<string, unknown> | null {
  if (!latLng) return null;
  const [latStr, lngStr] = latLng.split(",");
  const latitude = Number(latStr);
  const longitude = Number(lngStr);
  if (!latStr?.trim() || !lngStr?.trim() || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return { "@type": "GeoCoordinates", latitude, longitude };
}

// Stored as "2026-12-19 15:08:28.072000" (UTC). The date is all a Demand needs.
function isoDate(value: string | null | undefined): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(value ?? "");
  return m ? m[1]! : null;
}

// The latest need as Demand entries -- one per item, blank lines and the
// 'Nothing'/'Unknown'/'Facebook' sentinels dropped.
function computeSeeks(foodbank: FoodbankWithLatestNeed): Record<string, unknown>[] {
  const need = foodbank.latestNeed;
  const changeText = need?.change_text ?? "Nothing";
  if (changeText === "Nothing" || changeText === "Unknown" || changeText === "Facebook") return [];
  const validFrom = isoDate(need?.created);
  return changeText
    .split("\n")
    .map((item) => item.trim())
    .filter((item) => item !== "")
    .map((item) => compact({ "@type": "Demand", itemOffered: { "@type": "Product", name: item }, validFrom }));
}

function foodbankPageUrl(slug: string): string {
  return `${SITE_DOMAIN}/needs/at/${slug}/`;
}

function googleMapsUrl(placeId: string | null, plusCodeGlobal: string | null): string | null {
  if (!present(placeId) || !present(plusCodeGlobal)) return null;
  return `https://www.google.co.uk/maps/place/${encodeURIComponent(plusCodeGlobal)}/`;
}

// An organisation's whereabouts. hasMap is a Place property, so the Google
// Maps link goes here rather than on the NGO.
function placeWithGeo(geo: Record<string, unknown> | null, hasMap: string | null): Record<string, unknown> | null {
  if (!geo && !hasMap) return null;
  return compact({ "@type": "Place", geo, hasMap });
}

// The food bank as an NGO. `asSubProperty` leaves out @context and seeks, for
// when it is nested in a location's or donation point's own document.
export function buildFoodbankSchemaOrg(foodbank: FoodbankWithLatestNeed, fullName: string, asSubProperty = false): Record<string, unknown> {
  // The uuid permalink (/<uuid>/ redirects to the food bank page) stays
  // stable across slug changes.
  const sameAs: string[] = [`${SITE_DOMAIN}/${toDashedUuid(foodbank.uuid)}/`];
  if (foodbank.charity_number) {
    const registerUrl = charityRegisterUrl(foodbank.charity_number, foodbank.country);
    // The Isle of Man "register" is one index page for every charity, not
    // this one's.
    if (registerUrl && foodbank.country !== "Isle of Man") sameAs.push(registerUrl);
    const oc = opencharitiesUrl(foodbank.charity_number, foodbank.country);
    if (oc) sameAs.push(oc);
  }
  if (present(foodbank.fsa_id)) {
    const url = fsaUrl(foodbank.fsa_id);
    if (url) sameAs.push(url);
  }
  if (present(foodbank.facebook_page)) sameAs.push(`https://www.facebook.com/${foodbank.facebook_page}`);

  const geo = geoCoordinates(foodbank.lat_lng);
  const network = foodbank.network ? NETWORKS[foodbank.network] : undefined;

  return compact({
    ...(asSubProperty ? {} : { "@context": "https://schema.org" }),
    "@type": "NGO",
    "@id": foodbankPageUrl(foodbank.slug),
    additionalType: "https://www.wikidata.org/wiki/Q113603",
    name: fullName,
    alternateName: foodbank.alt_name,
    url: foodbank.url,
    email: foodbank.contact_email,
    telephone: foodbank.phone_number,
    address: postalAddress(foodbank),
    location: placeWithGeo(geo, googleMapsUrl(foodbank.place_id, foodbank.plus_code_global)),
    identifier: charityIdentifier(foodbank.charity_number, foodbank.country),
    memberOf: network,
    areaServed: present(foodbank.parliamentary_constituency_name)
      ? { "@type": "AdministrativeArea", name: foodbank.parliamentary_constituency_name }
      : null,
    sameAs,
    seeks: asSubProperty ? null : computeSeeks(foodbank),
  });
}

export function schemaOrgStr(foodbank: FoodbankWithLatestNeed, fullName: string): string {
  return jsonLdStr(buildFoodbankSchemaOrg(foodbank, fullName));
}

function locationPageUrl(location: FoodbankLocationRowNarrow): string {
  return `${SITE_DOMAIN}/needs/at/${location.foodbank_slug}/${location.slug}/`;
}

// A food bank location -- a centre where it gives out food -- as an NGO that
// is part of the food bank. `locationFullName` is "{location}, {food bank}".
export function buildLocationSchemaOrg(
  location: FoodbankLocationRowNarrow,
  foodbank: FoodbankWithLatestNeed,
  fullName: string,
  locationFullName: string,
): Record<string, unknown> {
  const geo = geoCoordinates(location.lat_lng);
  const hasAddress = present(location.address) || present(location.postcode);
  return compact({
    "@context": "https://schema.org",
    "@type": "NGO",
    "@id": locationPageUrl(location),
    name: locationFullName,
    url: foodbank.url,
    email: emailOrFoodbankEmail(location.email, location.foodbank_email),
    telephone: phoneOrFoodbankPhone(location.phone_number, location.foodbank_phone_number),
    address: hasAddress ? postalAddress(location) : null,
    location: placeWithGeo(geo, googleMapsUrl(location.place_id, location.plus_code_global)),
    parentOrganization: buildFoodbankSchemaOrg(foodbank, fullName, true),
    seeks: computeSeeks(foodbank),
  });
}

export function locationSchemaOrgStr(location: FoodbankLocationRowNarrow, foodbank: FoodbankWithLatestNeed, fullName: string, locationFullName: string): string {
  return jsonLdStr(buildLocationSchemaOrg(location, foodbank, fullName, locationFullName));
}

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

// "9:00 AM" -> "09:00". A start time with no AM/PM ("12:00 – 10:30 PM") takes
// the end time's, which is how Google Places writes a range within one half
// of the day.
function to24h(text: string, fallbackMeridiem: string | null): string | null {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i.exec(text.trim());
  if (!m) return null;
  const meridiem = (m[3] ?? fallbackMeridiem)?.toUpperCase();
  if (!meridiem) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour < 1 || hour > 12 || minute > 59) return null;
  if (meridiem === "AM" && hour === 12) hour = 0;
  if (meridiem === "PM" && hour !== 12) hour += 12;
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

function parseRanges(hours: string): Array<[string, string]> | null {
  if (/^open 24 hours$/i.test(hours)) return [["00:00", "23:59"]];
  const ranges: Array<[string, string]> = [];
  for (const range of hours.split(",")) {
    const parts = range.split(/\s*[–—-]\s*/);
    if (parts.length !== 2) return null;
    const endMeridiem = /(AM|PM)\s*$/i.exec(parts[1]!)?.[1] ?? null;
    const opens = to24h(parts[0]!, endMeridiem);
    const closes = to24h(parts[1]!, null);
    if (!opens || !closes) return null;
    ranges.push([opens, closes]);
  }
  return ranges;
}

// `opening_hours` is seven "Day: hours" lines, Monday first. Days with the
// same hours share one OpeningHoursSpecification; closed days are left out,
// which schema.org reads as closed. Any line that doesn't parse drops the
// whole lot, since partial hours would claim the shop shuts on that day.
export function openingHoursSpecification(openingHours: string | null): Record<string, unknown>[] | null {
  if (!present(openingHours)) return null;
  const lines = openingHours.split("\n").map((line) => line.trim());
  if (lines.length !== 7) return null;
  const byRange = new Map<string, { opens: string; closes: string; days: string[] }>();
  for (const [index, line] of lines.entries()) {
    const day = DAYS[index]!;
    const sep = line.indexOf(": ");
    if (sep === -1 || line.slice(0, sep) !== day) return null;
    const hours = line.slice(sep + 2).trim();
    if (hours === "Closed") continue;
    const ranges = parseRanges(hours);
    if (!ranges) return null;
    for (const [opens, closes] of ranges) {
      const key = `${opens}-${closes}`;
      const entry = byRange.get(key) ?? { opens, closes, days: [] };
      entry.days.push(day);
      byRange.set(key, entry);
    }
  }
  return Array.from(byRange.values()).map(({ opens, closes, days }) => ({
    "@type": "OpeningHoursSpecification",
    dayOfWeek: days.length === 1 ? days[0] : days,
    opens,
    closes,
  }));
}

// A donation point -- usually a supermarket with a collection trolley -- as a
// Place. A Place can't have seeks or a parent organisation, so the food bank
// it collects for, with its shopping list, hangs off a DonateAction.
export function buildDonationPointSchemaOrg(donationpoint: DonationPointRow, foodbank: FoodbankWithLatestNeed, fullName: string): Record<string, unknown> {
  const pageUrl = `${SITE_DOMAIN}/needs/at/${foodbank.slug}/donationpoint/${donationpoint.slug}/`;
  const recipient = compact({ ...buildFoodbankSchemaOrg(foodbank, fullName, true), seeks: computeSeeks(foodbank) });
  return compact({
    "@context": "https://schema.org",
    "@type": "Place",
    "@id": pageUrl,
    name: donationpoint.name,
    url: donationpoint.url,
    telephone: donationpoint.phone_number,
    address: postalAddress(donationpoint),
    geo: geoCoordinates(donationpoint.lat_lng),
    hasMap: googleMapsUrl(donationpoint.place_id, donationpoint.plus_code_global),
    openingHoursSpecification: openingHoursSpecification(donationpoint.opening_hours),
    amenityFeature:
      donationpoint.wheelchair_accessible === null
        ? null
        : [{ "@type": "LocationFeatureSpecification", name: "Wheelchair accessible", value: donationpoint.wheelchair_accessible }],
    potentialAction: { "@type": "DonateAction", recipient },
  });
}

export function donationPointSchemaOrgStr(donationpoint: DonationPointRow, foodbank: FoodbankWithLatestNeed, fullName: string): string {
  return jsonLdStr(buildDonationPointSchemaOrg(donationpoint, foodbank, fullName));
}

// Python's urllib.parse.quote_plus, for the Wikipedia link: encodeURIComponent
// also leaves `! ' ( ) *` unescaped, which quote_plus does not.
function quotePlus(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

// A constituency's food banks and locations as the Places it contains. Each
// links to its own page, where the full NGO document is.
export function buildConstituencySchemaOrg(
  constituency: { name: string | null },
  foodbanks: Array<{ foodbank: FoodbankWithLatestNeed; fullName: string }>,
  locations: Array<{ location: FoodbankLocationRowNarrow; foodbank: FoodbankWithLatestNeed; fullName: string; locationFullName: string }>,
): Record<string, unknown> {
  const containsPlace: Record<string, unknown>[] = [
    ...foodbanks.map(({ foodbank, fullName }) =>
      compact({
        "@type": "Place",
        name: fullName,
        url: foodbankPageUrl(foodbank.slug),
        address: postalAddress(foodbank),
        geo: geoCoordinates(foodbank.lat_lng),
      }),
    ),
    ...locations.map(({ location, locationFullName }) =>
      compact({
        "@type": "Place",
        name: locationFullName,
        url: locationPageUrl(location),
        address: present(location.address) || present(location.postcode) ? postalAddress(location) : null,
        geo: geoCoordinates(location.lat_lng),
      }),
    ),
  ];
  return compact({
    "@context": "https://schema.org",
    "@type": "AdministrativeArea",
    name: constituency.name,
    containsPlace,
    sameAs: present(constituency.name)
      ? `https://en.wikipedia.org/wiki/${quotePlus(constituency.name.replace(/ /g, "_"))}_(UK_Parliament_constituency)`
      : null,
  });
}

export function constituencySchemaOrgStr(
  constituency: { name: string | null },
  foodbanks: Array<{ foodbank: FoodbankWithLatestNeed; fullName: string }>,
  locations: Array<{ location: FoodbankLocationRowNarrow; foodbank: FoodbankWithLatestNeed; fullName: string; locationFullName: string }>,
): string {
  return jsonLdStr(buildConstituencySchemaOrg(constituency, foodbanks, locations));
}

// JSON for inside a <script> element. Item names come from food banks' own
// websites, so a "</script>" in one must not end the element: escaping every
// "<" (and the two JS line separators) keeps the JSON identical once parsed.
export function jsonLdStr(value: unknown): string {
  return JSON.stringify(value, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
