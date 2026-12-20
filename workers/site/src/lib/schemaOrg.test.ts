import { describe, expect, it } from "vitest";
import type { DonationPointRow, FoodbankLocationRow, FoodbankWithLatestNeed } from "@givefood/db";
import {
  buildConstituencySchemaOrg,
  buildDonationPointSchemaOrg,
  buildFoodbankSchemaOrg,
  buildLocationSchemaOrg,
  constituencySchemaOrgStr,
  donationPointSchemaOrgStr,
  isoCountry,
  jsonLdStr,
  locationSchemaOrgStr,
  openingHoursSpecification,
  schemaOrgStr,
} from "./schemaOrg";

// These builders emit the JSON-LD that Google, Bing and every other crawler
// reads off /needs/at/... -- the block that decides whether a food bank shows
// up as an organisation with an address, a charity number and a live list of
// what it needs, or as nothing at all. Nothing renders visibly from it, so a
// regression here is invisible on the page and only shows up weeks later in
// Search Console. The rules pinned here are the ones validator.schema.org and
// Google's Rich Results Test check: no null or empty values, properties only
// on types that define them, ISO country codes, no dead sameAs links.

// A complete, realistic FoodbankRow + latestNeed. Every schema-relevant
// field is populated so that each test can null ONE of them out and see
// exactly which key disappears -- the omission rules are the whole
// contract here, and a fixture full of nulls would hide them.
function foodbankFixture(overrides: Partial<FoodbankWithLatestNeed> = {}): FoodbankWithLatestNeed {
  return {
    id: 42,
    uuid: "a1b2c3d4e5f6478090ab12cd34ef5678", // stored 32-char dashless, see db/uuid.ts
    name: "Salisbury",
    alt_name: "Salisbury Foodbank",
    slug: "salisbury",
    address: "Unit 9 Ashfield Trading Estate, Ashfield Road",
    postcode: "SP2 7HL",
    country: "England",
    lat_lng: "51.0688,-1.7945",
    latitude: 51.0688,
    longitude: -1.7945,
    delivery_address: null,
    delivery_lat_lng: null,
    network: "Trussell",
    network_id: null,
    notes: null,
    charity_number: "1110522",
    charity_just_foodbank: true,
    charity_id: null,
    charity_name: null,
    charity_type: null,
    charity_reg_date: null,
    charity_postcode: null,
    charity_website: null,
    charity_objectives: null,
    charity_purpose: null,
    facebook_page: "salisburyfoodbank",
    bankuet_slug: null,
    fsa_id: "123456",
    contact_email: "info@salisbury.foodbank.org.uk",
    notification_email: null,
    phone_number: "01722 580180",
    secondary_phone_number: null,
    delivery_phone_number: null,
    url: "https://salisbury.foodbank.org.uk/",
    shopping_list_url: "https://salisbury.foodbank.org.uk/give-help/donate-food/",
    rss_url: null,
    news_url: null,
    donation_points_url: null,
    locations_url: null,
    contacts_url: null,
    place_id: "ChIJQ1Yn6Vt6c0gRPWfLuNzP1Ss",
    plus_code_compound: "3JR7+2M Salisbury",
    plus_code_global: "9C3W3JR7+2M",
    place_has_photo: null,
    county: "Wiltshire",
    district: "Wiltshire",
    ward: null,
    lsoa: null,
    msoa: null,
    parliamentary_constituency_id: 7,
    parliamentary_constituency_name: "Salisbury",
    parliamentary_constituency_slug: "salisbury",
    mp: null,
    mp_party: null,
    mp_parl_id: null,
    address_is_administrative: false,
    is_school: null,
    no_locations: 3,
    no_donation_points: 2,
    days_between_needs: 7,
    latest_need_id: 900,
    last_order: null,
    last_need: "2026-09-01 09:00:00.000000",
    last_rfi: null,
    last_crawl: null,
    last_social_media_check: null,
    last_discrepancy_check: null,
    last_need_check: null,
    last_charity_check: null,
    created: "2020-01-01 00:00:00.000000",
    modified: "2026-09-01 09:00:00.000000",
    edited: null,
    latestNeed: needFixture("Tinned Tomatoes\nPasta\nUHT Milk"),
    ...overrides,
  };
}

// Only change_text and created are read by this module; the rest is filled in so the
// fixture is a real FoodbankChangeRow rather than a cast.
function needFixture(changeText: string): NonNullable<FoodbankWithLatestNeed["latestNeed"]> {
  return {
    id: 900,
    need_id: "ffffffffffffffffffffffffffffffff",
    foodbank_id: 42,
    foodbank_name: "Salisbury",
    distill_id: null,
    name: null,
    uri: null,
    change_text: changeText,
    change_text_original: null,
    excess_change_text: null,
    excess_change_text_original: null,
    published: true,
    nonpertinent: null,
    is_categorised: null,
    notified: null,
    input_method: "scrape",
    created: "2026-09-01 09:00:00.000000",
    modified: "2026-09-01 09:00:00.000000",
  };
}

function locationFixture(overrides: Partial<FoodbankLocationRow> = {}): FoodbankLocationRow {
  return {
    id: 501,
    uuid: "b2c3d4e5f6a7489012ab34cd56ef7890",
    foodbank_id: 42,
    foodbank_name: "Salisbury",
    foodbank_slug: "salisbury",
    foodbank_network: "Trussell",
    foodbank_phone_number: "01722 580180",
    foodbank_email: "info@salisbury.foodbank.org.uk",
    name: "St Thomas Church",
    slug: "st-thomas-church",
    address: "St Thomas's Square",
    postcode: "SP1 1BA",
    country: "England",
    lat_lng: "51.0693,-1.7970",
    latitude: 51.0693,
    longitude: -1.797,
    place_id: null,
    plus_code_compound: null,
    plus_code_global: null,
    place_has_photo: null,
    county: "Wiltshire",
    district: "Wiltshire",
    ward: null,
    lsoa: null,
    msoa: null,
    parliamentary_constituency_id: 7,
    parliamentary_constituency_name: "Salisbury",
    parliamentary_constituency_slug: "salisbury",
    mp: null,
    mp_party: null,
    mp_parl_id: null,
    is_donation_point: null,
    is_mobile: null,
    boundary_geojson: null,
    phone_number: "01722 111222",
    email: "stthomas@salisbury.foodbank.org.uk",
    url: null,
    modified: "2026-09-01 09:00:00.000000",
    edited: null,
    ...overrides,
  };
}

function donationPointFixture(overrides: Partial<DonationPointRow> = {}): DonationPointRow {
  return {
    id: 701,
    uuid: "c3d4e5f6a7b8490123ab45cd67ef8901",
    foodbank_id: 42,
    foodbank_name: "Salisbury",
    foodbank_slug: "salisbury",
    foodbank_network: "Trussell",
    name: "Tesco Extra Salisbury",
    slug: "tesco-extra-salisbury",
    address: "Southampton Road",
    postcode: "SP1 2LB",
    country: "England",
    lat_lng: "51.0620,-1.7830",
    latitude: 51.062,
    longitude: -1.783,
    place_id: null,
    plus_code_compound: null,
    plus_code_global: null,
    place_has_photo: null,
    county: "Wiltshire",
    district: "Wiltshire",
    ward: null,
    lsoa: null,
    msoa: null,
    parliamentary_constituency_id: 7,
    parliamentary_constituency_name: "Salisbury",
    parliamentary_constituency_slug: "salisbury",
    mp: null,
    mp_party: null,
    mp_parl_id: null,
    in_store_only: true,
    phone_number: "0345 677 9038",
    url: "https://www.tesco.com/store-locator/salisbury",
    opening_hours: "Monday: 6:00 AM – 12:00 AM\nTuesday: 6:00 AM – 12:00 AM",
    wheelchair_accessible: true,
    company: "Tesco",
    company_slug: "tesco",
    store_id: "3021",
    notes: null,
    modified: "2026-09-01 09:00:00.000000",
    edited: null,
    ...overrides,
  };
}

const FULL_NAME = "Salisbury Foodbank";

// Every value in a JSON-LD document, recursively, so a test can say "nothing
// anywhere is null or empty" in one line.
function allValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return [value, ...value.flatMap(allValues)];
  if (value && typeof value === "object") return [value, ...Object.values(value).flatMap(allValues)];
  return [value];
}

function expectNoEmptyValues(doc: unknown): void {
  for (const v of allValues(doc)) {
    expect(v).not.toBeNull();
    expect(v).not.toBeUndefined();
    expect(v).not.toBe("");
    if (Array.isArray(v)) expect(v.length).toBeGreaterThan(0);
    else if (v && typeof v === "object") expect(Object.keys(v).length).toBeGreaterThan(0);
  }
}

describe("buildFoodbankSchemaOrg", () => {
  it("emits the whole document for a fully-populated food bank", () => {
    expect(buildFoodbankSchemaOrg(foodbankFixture(), FULL_NAME)).toEqual({
      "@context": "https://schema.org",
      "@type": "NGO",
      "@id": "https://www.givefood.org.uk/needs/at/salisbury/",
      additionalType: "https://www.wikidata.org/wiki/Q113603",
      name: "Salisbury Foodbank",
      alternateName: "Salisbury Foodbank",
      url: "https://salisbury.foodbank.org.uk/",
      email: "info@salisbury.foodbank.org.uk",
      telephone: "01722 580180",
      address: {
        "@type": "PostalAddress",
        streetAddress: "Unit 9 Ashfield Trading Estate, Ashfield Road",
        addressLocality: "Wiltshire",
        addressRegion: "England",
        postalCode: "SP2 7HL",
        addressCountry: "GB",
      },
      location: {
        "@type": "Place",
        geo: { "@type": "GeoCoordinates", latitude: 51.0688, longitude: -1.7945 },
        hasMap: "https://www.google.co.uk/maps/place/9C3W3JR7%2B2M/",
      },
      identifier: { "@type": "PropertyValue", propertyID: "Charity Commission for England and Wales", value: "1110522" },
      memberOf: {
        "@type": "NGO",
        name: "Trussell",
        url: "https://www.trussell.org.uk",
        identifier: { "@type": "PropertyValue", propertyID: "Charity Commission for England and Wales", value: "1110522" },
        sameAs: ["https://www.wikidata.org/wiki/Q15621299", "https://opencharities.uk/ew/1110522"],
      },
      areaServed: { "@type": "AdministrativeArea", name: "Salisbury" },
      sameAs: [
        "https://www.givefood.org.uk/a1b2c3d4-e5f6-4780-90ab-12cd34ef5678/",
        "https://register-of-charities.charitycommission.gov.uk/charity-details/?regid=1110522&subid=0",
        "https://opencharities.uk/ew/1110522",
        "https://ratings.food.gov.uk/business/123456",
        "https://www.facebook.com/salisburyfoodbank",
      ],
      seeks: [
        { "@type": "Demand", itemOffered: { "@type": "Product", name: "Tinned Tomatoes" }, validFrom: "2026-09-01" },
        { "@type": "Demand", itemOffered: { "@type": "Product", name: "Pasta" }, validFrom: "2026-09-01" },
        { "@type": "Demand", itemOffered: { "@type": "Product", name: "UHT Milk" }, validFrom: "2026-09-01" },
      ],
    });
  });

  it("never emits a null, empty string, empty array or empty object", () => {
    const sparse = foodbankFixture({
      alt_name: null,
      phone_number: null,
      network: null,
      charity_number: null,
      fsa_id: null,
      facebook_page: null,
      place_id: null,
      plus_code_global: null,
      district: null,
      parliamentary_constituency_name: null,
      latestNeed: null,
    });
    const doc = buildFoodbankSchemaOrg(sparse, FULL_NAME);
    expectNoEmptyValues(doc);
    expect(doc.sameAs).toEqual(["https://www.givefood.org.uk/a1b2c3d4-e5f6-4780-90ab-12cd34ef5678/"]);
    for (const key of ["alternateName", "telephone", "memberOf", "identifier", "areaServed", "seeks"]) {
      expect(doc).not.toHaveProperty(key);
    }
    expect(doc.location).not.toHaveProperty("hasMap");
  });

  it("treats empty strings in optional columns as absent", () => {
    const doc = buildFoodbankSchemaOrg(foodbankFixture({ alt_name: "", fsa_id: "", facebook_page: "", district: "" }), FULL_NAME);
    expectNoEmptyValues(doc);
    expect(doc).not.toHaveProperty("alternateName");
    expect(doc.sameAs).toEqual(["https://www.givefood.org.uk/a1b2c3d4-e5f6-4780-90ab-12cd34ef5678/", "https://register-of-charities.charitycommission.gov.uk/charity-details/?regid=1110522&subid=0", "https://opencharities.uk/ew/1110522"]);
  });

  it("takes `name` from the caller's fullName, not from foodbank.name", () => {
    expect(buildFoodbankSchemaOrg(foodbankFixture(), "Banc Bwyd Salisbury").name).toBe("Banc Bwyd Salisbury");
  });

  it("drops @context and seeks when nested as a sub-property", () => {
    const doc = buildFoodbankSchemaOrg(foodbankFixture(), FULL_NAME, true);
    expect(doc).not.toHaveProperty("@context");
    expect(doc).not.toHaveProperty("seeks");
    expect(doc["@id"]).toBe("https://www.givefood.org.uk/needs/at/salisbury/");
  });

  it("lists the uuid permalink first, dashed even when stored dashless, and not the website", () => {
    const sameAs = buildFoodbankSchemaOrg(foodbankFixture(), FULL_NAME).sameAs as string[];
    expect(sameAs[0]).toBe("https://www.givefood.org.uk/a1b2c3d4-e5f6-4780-90ab-12cd34ef5678/");
    expect(sameAs).not.toContain("https://salisbury.foodbank.org.uk/");
  });

  describe("memberOf", () => {
    it("names IFAN in full", () => {
      expect(buildFoodbankSchemaOrg(foodbankFixture({ network: "IFAN" }), FULL_NAME).memberOf).toMatchObject({
        name: "Independent Food Aid Network",
        alternateName: "IFAN",
        identifier: { value: "1180382" },
      });
    });

    it("is left out for independents and unknown networks", () => {
      expect(buildFoodbankSchemaOrg(foodbankFixture({ network: "Independent" }), FULL_NAME)).not.toHaveProperty("memberOf");
      expect(buildFoodbankSchemaOrg(foodbankFixture({ network: "Something" }), FULL_NAME)).not.toHaveProperty("memberOf");
    });

    it("carries no contact details for the network, which go stale", () => {
      const memberOf = buildFoodbankSchemaOrg(foodbankFixture(), FULL_NAME).memberOf as Record<string, unknown>;
      expect(memberOf).not.toHaveProperty("address");
      expect(memberOf).not.toHaveProperty("telephone");
      expect(memberOf).not.toHaveProperty("email");
    });
  });

  describe("address", () => {
    it("joins CRLF address lines with commas and drops blank lines", () => {
      const doc = buildFoodbankSchemaOrg(foodbankFixture({ address: "Wally Foster Centre\r\n\r\nHomerton Road \r\nLondon" }), FULL_NAME);
      expect((doc.address as Record<string, unknown>).streetAddress).toBe("Wally Foster Centre, Homerton Road, London");
    });

    it("gives the country as an ISO code and the nation as the region", () => {
      const doc = buildFoodbankSchemaOrg(foodbankFixture({ country: "Scotland", charity_number: "SC012345" }), FULL_NAME);
      expect(doc.address).toMatchObject({ addressCountry: "GB", addressRegion: "Scotland" });
    });

    it("uses the Crown Dependencies' own codes", () => {
      const doc = buildFoodbankSchemaOrg(foodbankFixture({ country: "Isle of Man", postcode: "IM1 1AA" }), FULL_NAME);
      expect(doc.address).toMatchObject({ addressCountry: "IM", addressRegion: "Isle of Man" });
    });
  });

  describe("charity links", () => {
    it("uses the Scottish register and OpenCharities' sc path for Scotland", () => {
      const doc = buildFoodbankSchemaOrg(foodbankFixture({ country: "Scotland", charity_number: "SC012345", fsa_id: null, facebook_page: null }), FULL_NAME);
      expect(doc.identifier).toEqual({ "@type": "PropertyValue", propertyID: "Office of the Scottish Charity Regulator", value: "SC012345" });
      expect(doc.sameAs).toEqual([
        "https://www.givefood.org.uk/a1b2c3d4-e5f6-4780-90ab-12cd34ef5678/",
        "https://www.oscr.org.uk/about-charities/search-the-register/charity-details?number=SC012345",
        "https://opencharities.uk/sc/SC012345",
      ]);
    });

    it("drops the NIC prefix for OpenCharities in Northern Ireland", () => {
      const doc = buildFoodbankSchemaOrg(foodbankFixture({ country: "Northern Ireland", charity_number: "NIC100123", fsa_id: null, facebook_page: null }), FULL_NAME);
      expect(doc.sameAs).toContain("https://opencharities.uk/ni/100123");
    });

    it("leaves out the Isle of Man's register index page, which isn't about this charity", () => {
      const doc = buildFoodbankSchemaOrg(foodbankFixture({ country: "Isle of Man", postcode: "IM1 1AA", charity_number: "1234", fsa_id: null, facebook_page: null }), FULL_NAME);
      expect(doc.sameAs).toEqual(["https://www.givefood.org.uk/a1b2c3d4-e5f6-4780-90ab-12cd34ef5678/"]);
      expect(doc.identifier).toEqual({ "@type": "PropertyValue", value: "1234" });
    });
  });

  describe("hasMap", () => {
    it("sits on the location Place, never on the NGO", () => {
      const doc = buildFoodbankSchemaOrg(foodbankFixture(), FULL_NAME);
      expect(doc).not.toHaveProperty("hasMap");
      expect(doc.location).toHaveProperty("hasMap");
    });

    it("needs both a place_id and a Plus Code", () => {
      expect(buildFoodbankSchemaOrg(foodbankFixture({ place_id: null }), FULL_NAME).location).not.toHaveProperty("hasMap");
      expect(buildFoodbankSchemaOrg(foodbankFixture({ plus_code_global: null }), FULL_NAME).location).not.toHaveProperty("hasMap");
    });
  });

  describe("seeks", () => {
    it("drops the sentinels, matched on the whole text", () => {
      for (const text of ["Nothing", "Unknown", "Facebook"]) {
        expect(buildFoodbankSchemaOrg(foodbankFixture({ latestNeed: needFixture(text) }), FULL_NAME)).not.toHaveProperty("seeks");
      }
      const doc = buildFoodbankSchemaOrg(foodbankFixture({ latestNeed: needFixture("Nothing\nPasta") }), FULL_NAME);
      expect((doc.seeks as unknown[]).length).toBe(2);
    });

    it("trims items and skips blank and CR-only lines", () => {
      const doc = buildFoodbankSchemaOrg(foodbankFixture({ latestNeed: needFixture(" Pasta \r\n\r\n\nRice\n") }), FULL_NAME);
      expect((doc.seeks as Array<{ itemOffered: { name: string } }>).map((d) => d.itemOffered.name)).toEqual(["Pasta", "Rice"]);
    });

    it("omits seeks for an empty need, rather than one blank Demand", () => {
      expect(buildFoodbankSchemaOrg(foodbankFixture({ latestNeed: needFixture("") }), FULL_NAME)).not.toHaveProperty("seeks");
    });
  });

  describe("geo", () => {
    it("reads lat_lng, not the numeric columns", () => {
      const doc = buildFoodbankSchemaOrg(foodbankFixture({ lat_lng: "52.5,-2.25", latitude: 0, longitude: 0 }), FULL_NAME);
      expect((doc.location as Record<string, unknown>).geo).toEqual({ "@type": "GeoCoordinates", latitude: 52.5, longitude: -2.25 });
    });

    it("leaves location out for a malformed or empty lat_lng instead of NaN or Null Island", () => {
      for (const latLng of ["", ",", "abc,def", "52.5"]) {
        expect(buildFoodbankSchemaOrg(foodbankFixture({ lat_lng: latLng, place_id: null }), FULL_NAME)).not.toHaveProperty("location");
      }
    });
  });
});

describe("schemaOrgStr", () => {
  it("serialises exactly what the builder returns", () => {
    expect(JSON.parse(schemaOrgStr(foodbankFixture(), FULL_NAME))).toEqual(buildFoodbankSchemaOrg(foodbankFixture(), FULL_NAME));
  });

  it("cannot be closed early by a </script> in an item name", () => {
    const str = schemaOrgStr(foodbankFixture({ latestNeed: needFixture("Pasta</script><script>alert(1)</script>") }), FULL_NAME);
    expect(str).not.toContain("<");
    expect(JSON.parse(str).seeks[0].itemOffered.name).toBe("Pasta</script><script>alert(1)</script>");
  });
});

describe("jsonLdStr", () => {
  it("escapes the JS line separators too, and round-trips", () => {
    const value = { name: "a\u2028b\u2029c<d>" };
    const str = jsonLdStr(value);
    expect(str).not.toMatch(/[\u2028\u2029<]/);
    expect(JSON.parse(str)).toEqual(value);
  });
});

describe("isoCountry", () => {
  it("maps Channel Island postcodes to Jersey and Guernsey", () => {
    expect(isoCountry("JE2 3AB", "Channel Islands")).toBe("JE");
    expect(isoCountry("GY1 1AA", "Channel Islands")).toBe("GG");
    expect(isoCountry("IM2 4NR", null)).toBe("IM");
  });

  it("falls back to the country name, then to GB", () => {
    expect(isoCountry("", "Jersey")).toBe("JE");
    expect(isoCountry("BT1 1AA", "Northern Ireland")).toBe("GB");
    expect(isoCountry(null, null)).toBe("GB");
  });
});

describe("buildLocationSchemaOrg", () => {
  const location = locationFixture();

  it("emits the whole document", () => {
    expect(buildLocationSchemaOrg(location, foodbankFixture(), FULL_NAME, "St Thomas Church, Salisbury Foodbank")).toEqual({
      "@context": "https://schema.org",
      "@type": "NGO",
      "@id": "https://www.givefood.org.uk/needs/at/salisbury/st-thomas-church/",
      name: "St Thomas Church, Salisbury Foodbank",
      url: "https://salisbury.foodbank.org.uk/",
      email: "stthomas@salisbury.foodbank.org.uk",
      telephone: "01722 111222",
      address: {
        "@type": "PostalAddress",
        streetAddress: "St Thomas's Square",
        addressLocality: "Wiltshire",
        addressRegion: "England",
        postalCode: "SP1 1BA",
        addressCountry: "GB",
      },
      location: { "@type": "Place", geo: { "@type": "GeoCoordinates", latitude: 51.0693, longitude: -1.797 } },
      parentOrganization: buildFoodbankSchemaOrg(foodbankFixture(), FULL_NAME, true),
      seeks: buildFoodbankSchemaOrg(foodbankFixture(), FULL_NAME).seeks,
    });
  });

  it("leaves identifier and memberOf to the parent organisation", () => {
    const doc = buildLocationSchemaOrg(location, foodbankFixture(), FULL_NAME, "x");
    expect(doc).not.toHaveProperty("identifier");
    expect(doc).not.toHaveProperty("memberOf");
    expect(doc.parentOrganization).toMatchObject({ memberOf: { name: "Trussell" } });
  });

  it("falls back to the food bank's email and phone, on nulls and empty strings", () => {
    for (const blank of [null, ""]) {
      const doc = buildLocationSchemaOrg(locationFixture({ email: blank, phone_number: blank }), foodbankFixture(), FULL_NAME, "x");
      expect(doc.email).toBe("info@salisbury.foodbank.org.uk");
      expect(doc.telephone).toBe("01722 580180");
    }
  });

  it("omits the address when there is no address and no postcode", () => {
    const doc = buildLocationSchemaOrg(locationFixture({ address: "", postcode: "" }), foodbankFixture(), FULL_NAME, "x");
    expect(doc).not.toHaveProperty("address");
    expectNoEmptyValues(doc);
  });

  it("keeps a postcode-only address", () => {
    const doc = buildLocationSchemaOrg(locationFixture({ address: "" }), foodbankFixture(), FULL_NAME, "x");
    expect(doc.address).toEqual({ "@type": "PostalAddress", addressLocality: "Wiltshire", addressRegion: "England", postalCode: "SP1 1BA", addressCountry: "GB" });
  });

  it("drops an empty country rather than emitting an empty region", () => {
    const doc = buildLocationSchemaOrg(locationFixture({ country: "" }), foodbankFixture(), FULL_NAME, "x");
    expect(doc.address).not.toHaveProperty("addressRegion");
    expect(doc.address).toMatchObject({ addressCountry: "GB" });
  });

  it("omits seeks when the parent food bank needs nothing", () => {
    expect(buildLocationSchemaOrg(location, foodbankFixture({ latestNeed: needFixture("Nothing") }), FULL_NAME, "x")).not.toHaveProperty("seeks");
  });
});

describe("locationSchemaOrgStr", () => {
  it("serialises exactly what the builder returns", () => {
    const loc = locationFixture();
    expect(JSON.parse(locationSchemaOrgStr(loc, foodbankFixture(), FULL_NAME, "x"))).toEqual(buildLocationSchemaOrg(loc, foodbankFixture(), FULL_NAME, "x"));
  });
});

const WEEK = [
  "Monday: 8:00 AM – 10:00 PM",
  "Tuesday: 8:00 AM – 10:00 PM",
  "Wednesday: 8:00 AM – 10:00 PM",
  "Thursday: 8:00 AM – 10:00 PM",
  "Friday: 8:00 AM – 10:00 PM",
  "Saturday: 8:00 AM – 12:00 AM",
  "Sunday: 10:00 AM – 4:00 PM",
].join("\r\n");

describe("openingHoursSpecification", () => {
  it("groups days with the same hours, in 24-hour time", () => {
    expect(openingHoursSpecification(WEEK)).toEqual([
      { "@type": "OpeningHoursSpecification", dayOfWeek: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"], opens: "08:00", closes: "22:00" },
      { "@type": "OpeningHoursSpecification", dayOfWeek: "Saturday", opens: "08:00", closes: "00:00" },
      { "@type": "OpeningHoursSpecification", dayOfWeek: "Sunday", opens: "10:00", closes: "16:00" },
    ]);
  });

  it("leaves closed days out", () => {
    const spec = openingHoursSpecification(WEEK.replace("Sunday: 10:00 AM – 4:00 PM", "Sunday: Closed"))!;
    expect(spec.flatMap((s) => s.dayOfWeek)).not.toContain("Sunday");
  });

  it("reads 'Open 24 hours' as 00:00 to 23:59", () => {
    const spec = openingHoursSpecification(WEEK.replace("Sunday: 10:00 AM – 4:00 PM", "Sunday: Open 24 hours"))!;
    expect(spec).toContainEqual({ "@type": "OpeningHoursSpecification", dayOfWeek: "Sunday", opens: "00:00", closes: "23:59" });
  });

  it("gives a start time with no AM/PM the end time's", () => {
    const spec = openingHoursSpecification(WEEK.replace("Sunday: 10:00 AM – 4:00 PM", "Sunday: 12:00 – 4:00 PM"))!;
    expect(spec).toContainEqual({ "@type": "OpeningHoursSpecification", dayOfWeek: "Sunday", opens: "12:00", closes: "16:00" });
  });

  it("emits one specification per range on split days", () => {
    const spec = openingHoursSpecification(WEEK.replace("Sunday: 10:00 AM – 4:00 PM", "Sunday: 9:00 AM – 12:00 PM, 1:00 – 5:00 PM"))!;
    expect(spec).toContainEqual({ "@type": "OpeningHoursSpecification", dayOfWeek: "Sunday", opens: "09:00", closes: "12:00" });
    expect(spec).toContainEqual({ "@type": "OpeningHoursSpecification", dayOfWeek: "Sunday", opens: "13:00", closes: "17:00" });
  });

  it("gives up on anything it can't read, rather than publish partial hours", () => {
    expect(openingHoursSpecification(WEEK.replace("10:00 AM – 4:00 PM", "by appointment"))).toBeNull();
    expect(openingHoursSpecification("Monday: 8:00 AM – 10:00 PM")).toBeNull();
    expect(openingHoursSpecification(WEEK.replace("Monday", "Sunday"))).toBeNull();
    expect(openingHoursSpecification(null)).toBeNull();
    expect(openingHoursSpecification("")).toBeNull();
  });
});

describe("buildDonationPointSchemaOrg", () => {
  it("emits a Place with the food bank as the recipient of a DonateAction", () => {
    const doc = buildDonationPointSchemaOrg(donationPointFixture({ opening_hours: WEEK }), foodbankFixture(), FULL_NAME);
    expect(doc).toEqual({
      "@context": "https://schema.org",
      "@type": "Place",
      "@id": "https://www.givefood.org.uk/needs/at/salisbury/donationpoint/tesco-extra-salisbury/",
      name: "Tesco Extra Salisbury",
      url: "https://www.tesco.com/store-locator/salisbury",
      telephone: "0345 677 9038",
      address: {
        "@type": "PostalAddress",
        streetAddress: "Southampton Road",
        addressLocality: "Wiltshire",
        addressRegion: "England",
        postalCode: "SP1 2LB",
        addressCountry: "GB",
      },
      geo: { "@type": "GeoCoordinates", latitude: 51.062, longitude: -1.783 },
      openingHoursSpecification: openingHoursSpecification(WEEK),
      amenityFeature: [{ "@type": "LocationFeatureSpecification", name: "Wheelchair accessible", value: true }],
      potentialAction: {
        "@type": "DonateAction",
        recipient: { ...buildFoodbankSchemaOrg(foodbankFixture(), FULL_NAME, true), seeks: buildFoodbankSchemaOrg(foodbankFixture(), FULL_NAME).seeks },
      },
    });
  });

  it("only uses properties a Place has", () => {
    const doc = buildDonationPointSchemaOrg(donationPointFixture(), foodbankFixture(), FULL_NAME);
    for (const key of ["seeks", "parentOrganization", "isAccessibleForFree", "location", "email"]) expect(doc).not.toHaveProperty(key);
  });

  it("says nothing about wheelchair access when it is unknown, and false when it isn't", () => {
    expect(buildDonationPointSchemaOrg(donationPointFixture({ wheelchair_accessible: null }), foodbankFixture(), FULL_NAME)).not.toHaveProperty("amenityFeature");
    expect(buildDonationPointSchemaOrg(donationPointFixture({ wheelchair_accessible: false }), foodbankFixture(), FULL_NAME).amenityFeature).toEqual([
      { "@type": "LocationFeatureSpecification", name: "Wheelchair accessible", value: false },
    ]);
  });

  it("leaves unreadable opening hours out", () => {
    expect(buildDonationPointSchemaOrg(donationPointFixture(), foodbankFixture(), FULL_NAME)).not.toHaveProperty("openingHoursSpecification");
  });

  it("works out Channel Island countries from a null or regional country", () => {
    const doc = buildDonationPointSchemaOrg(donationPointFixture({ country: "Channel Islands", postcode: "JE2 4UH" }), foodbankFixture(), FULL_NAME);
    expect(doc.address).toEqual({ "@type": "PostalAddress", streetAddress: "Southampton Road", addressLocality: "Wiltshire", postalCode: "JE2 4UH", addressCountry: "JE" });
    const nullCountry = buildDonationPointSchemaOrg(donationPointFixture({ country: null }), foodbankFixture(), FULL_NAME);
    expect(nullCountry.address).toMatchObject({ addressCountry: "GB" });
    expect(nullCountry.address).not.toHaveProperty("addressRegion");
  });

  it("keeps the shopping list on the recipient, and drops it when there is none", () => {
    const doc = buildDonationPointSchemaOrg(donationPointFixture(), foodbankFixture({ latestNeed: needFixture("Unknown") }), FULL_NAME);
    expect((doc.potentialAction as { recipient: Record<string, unknown> }).recipient).not.toHaveProperty("seeks");
    expectNoEmptyValues(doc);
  });
});

describe("donationPointSchemaOrgStr", () => {
  it("serialises exactly what the builder returns", () => {
    const dp = donationPointFixture();
    expect(JSON.parse(donationPointSchemaOrgStr(dp, foodbankFixture(), FULL_NAME))).toEqual(buildDonationPointSchemaOrg(dp, foodbankFixture(), FULL_NAME));
  });

  it("drops a null url rather than writing null", () => {
    expect(JSON.parse(donationPointSchemaOrgStr(donationPointFixture({ url: null }), foodbankFixture(), FULL_NAME))).not.toHaveProperty("url");
  });
});

describe("buildConstituencySchemaOrg", () => {
  const constituency = { name: "Salisbury" };
  const fb = foodbankFixture();
  const loc = locationFixture();

  it("lists every food bank and location as a Place linking to its page", () => {
    const doc = buildConstituencySchemaOrg(constituency, [{ foodbank: fb, fullName: FULL_NAME }], [{ location: loc, foodbank: fb, fullName: FULL_NAME, locationFullName: "St Thomas Church, Salisbury Foodbank" }]);
    expect(doc).toEqual({
      "@context": "https://schema.org",
      "@type": "AdministrativeArea",
      name: "Salisbury",
      containsPlace: [
        {
          "@type": "Place",
          name: "Salisbury Foodbank",
          url: "https://www.givefood.org.uk/needs/at/salisbury/",
          address: buildFoodbankSchemaOrg(fb, FULL_NAME).address,
          geo: { "@type": "GeoCoordinates", latitude: 51.0688, longitude: -1.7945 },
        },
        {
          "@type": "Place",
          name: "St Thomas Church, Salisbury Foodbank",
          url: "https://www.givefood.org.uk/needs/at/salisbury/st-thomas-church/",
          address: buildLocationSchemaOrg(loc, fb, FULL_NAME, "x").address,
          geo: { "@type": "GeoCoordinates", latitude: 51.0693, longitude: -1.797 },
        },
      ],
      sameAs: "https://en.wikipedia.org/wiki/Salisbury_(UK_Parliament_constituency)",
    });
  });

  it("only puts Places in containsPlace", () => {
    const doc = buildConstituencySchemaOrg(constituency, [{ foodbank: fb, fullName: FULL_NAME }], []);
    for (const place of doc.containsPlace as Array<Record<string, unknown>>) expect(place["@type"]).toBe("Place");
  });

  it("leaves containsPlace out for a constituency with no food banks", () => {
    expect(buildConstituencySchemaOrg(constituency, [], [])).not.toHaveProperty("containsPlace");
  });

  describe("the Wikipedia sameAs URL", () => {
    const sameAs = (name: string | null) => buildConstituencySchemaOrg({ name }, [], []).sameAs;

    it("encodes the way Python's quote_plus does", () => {
      expect(sameAs("Ynys Môn")).toBe("https://en.wikipedia.org/wiki/Ynys_M%C3%B4n_(UK_Parliament_constituency)");
      expect(sameAs("Bury St Edmunds (and Stowmarket)")).toBe("https://en.wikipedia.org/wiki/Bury_St_Edmunds_%28and_Stowmarket%29_(UK_Parliament_constituency)");
      expect(sameAs("A/B")).toBe("https://en.wikipedia.org/wiki/A%2FB_(UK_Parliament_constituency)");
    });

    it("is left out with the name for a nameless constituency", () => {
      const doc = buildConstituencySchemaOrg({ name: null }, [], []);
      expect(doc).not.toHaveProperty("sameAs");
      expect(doc).not.toHaveProperty("name");
      expect(sameAs("")).toBeUndefined();
    });
  });
});

describe("constituencySchemaOrgStr", () => {
  it("serialises exactly what the builder returns", () => {
    const fb = foodbankFixture();
    const foodbanks = [{ foodbank: fb, fullName: FULL_NAME }];
    expect(JSON.parse(constituencySchemaOrgStr({ name: "Salisbury" }, foodbanks, []))).toEqual(buildConstituencySchemaOrg({ name: "Salisbury" }, foodbanks, []));
  });
});
