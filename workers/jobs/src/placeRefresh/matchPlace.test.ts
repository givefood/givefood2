import { describe, expect, it } from "vitest";
import { clearMatch, clearVenueMatch, hasOwnListing, namesMatch, venueName } from "./matchPlace";

// The names are real ones from Google Maps, 2026-12-26: the listings around
// the first closure warnings this check exists to thin out.

type Own = Parameters<typeof namesMatch>[0];
const own = (table: Own["table"], name: string, extra: Partial<Own> = {}): Own => ({ table, name, address: null, latLng: "52.6354541,1.2561945", company: null, ...extra });

describe("namesMatch", () => {
  it.each([
    ["Norwich", "Norwich Foodbank Warehouse", true],
    ["Plymouth", "Plymouth Foodbank", true],
    ["Still Good", "Still Good Food", true],
    ["Roots", "Roots HHFS Food Bank", true],
    ["Norwich", "Henderson Skatepark", false],
    ["Norwich", "Norwich Guitars", false],
    ["Norwich", "Norwich", false],
    ["Still Good", "Elseys Gallery", false],
    ["Neath", "The Trussell Trust Food Bank", false],
    ["Neath", "Orchard Restaurant", false],
    ["Mid Cheshire", "Mid Cheshire Frozen Food", false],
    ["Food Bank", "Any Food Bank", false],
  ])("food bank %s, listing %s: %s", (name, listing, expected) => {
    expect(namesMatch(own("foodbank", name), listing)).toBe(expected);
  });

  it.each([
    ["St Clare's Church", "St Clare\u2019s Church", true],
    ["Newton Aycliffe", "Newton Aycliffe Food Bank", true],
    ["Newton Aycliffe", "St Clare's Church", false],
    ["Unity Park", "Unity Place", false],
    ["Community Centre", "Trecastle Community Centre", false],
  ])("location %s, listing %s: %s", (name, listing, expected) => {
    expect(namesMatch(own("foodbanklocation", name), listing)).toBe(expected);
  });

  it.each([
    ["Co-op Clive Parade", "Co-op", "Co-op Food - Swindon - Clive Parade", true],
    ["Co-op Clive Parade", "Co-op", "Londis Crossway", false],
    ["Co-op Clive Parade", "Co-op", "Central Co-op Funeral - Cricklade Road, Swindon", false],
    ["Tesco Swindon", "Tesco", "Tesco Superstore", true],
    ["Tesco Swindon", "Tesco", "Tesco Caf\u00e9", false],
    ["Tesco Swindon", "Tesco", "Tesco Express", false],
    ["Tesco Express Swindon", "Tesco", "Tesco Superstore", false],
    ["Salem Methodist Church", null, "Salem Methodist Church", true],
    ["Salem Methodist Church", null, "Salem Church", false],
  ])("donation point %s (%s), listing %s: %s", (name, company, listing, expected) => {
    expect(namesMatch(own("foodbankdonationpoint", name, { company, address: "533 Cricklade Road\r\nSwindon" }), listing)).toBe(expected);
  });
});

describe("clearMatch", () => {
  const norwich = own("foodbank", "Norwich");
  const right = { id: "right", displayName: { text: "Norwich Foodbank Warehouse" }, businessStatus: "OPERATIONAL", location: { latitude: 52.6343799, longitude: 1.256534 } };

  it("finds Norwich from the skatepark it was linked to, 120 m away", () => {
    expect(clearMatch(norwich, "skatepark", [{ ...right, id: "other", displayName: { text: "Gain Fitness" } }, right])).toBe("right");
  });

  it.each([
    ["too far away", [{ ...right, location: { latitude: 52.6325, longitude: 1.256534 } }]],
    ["without a pin", [{ ...right, location: undefined }]],
    ["closed", [{ ...right, businessStatus: "CLOSED_PERMANENTLY" }]],
    ["of unknown status, such as the town itself", [{ ...right, businessStatus: undefined }]],
    ["the one already linked", [{ ...right, id: "skatepark" }]],
    ["one of two that fit", [right, { ...right, id: "right2" }]],
  ])("refuses a listing that is %s", (_, candidates) => {
    expect(clearMatch(norwich, "skatepark", candidates)).toBeNull();
  });

  it("wants a donation point's listing closer than a food bank's", () => {
    const shop = own("foodbankdonationpoint", "Tesco Norwich", { company: "Tesco" });
    const tesco = { ...right, displayName: { text: "Tesco Superstore" } };
    expect(clearMatch(shop, "old", [tesco])).toBeNull(); // the same 120 m
    expect(clearMatch({ ...shop, latLng: "52.6343799,1.2574" }, "old", [tesco])).toBe("right");
  });

  it("refuses everything when we hold no pin", () => {
    expect(clearMatch({ ...norwich, latLng: null }, "skatepark", [right])).toBeNull();
    expect(clearMatch({ ...norwich, latLng: "" }, "skatepark", [right])).toBeNull();
  });
});

describe("the venue", () => {
  const erdington = own("foodbank", "Erdington", {
    address: "Erdington Six Ways Baptist Church\r\nWood End Road\r\nErdington\r\nBirmingham",
    latLng: "52.5214525,-1.8432635",
  });
  const church = { id: "church", displayName: { text: "Six Ways Erdington Baptist Church" }, businessStatus: "OPERATIONAL", location: { latitude: 52.52145, longitude: -1.8433 } };

  it.each([
    ["Erdington Six Ways Baptist Church\r\nWood End Road", "Erdington Six Ways Baptist Church"],
    ["The Oasis Project\r\n28 Manor Street", "The Oasis Project"],
    ["Unit 14\r\nHenderson Industrial Units", null],
    ["13-15 Cadzow Street\r\nHamilton", null],
    ["The Hub\r\nHigh Street", null],
    ["", null],
    [null, null],
  ])("reads the venue of %j as %j", (address, expected) => {
    expect(venueName(address)).toBe(expected);
  });

  it("finds Erdington's church under Google's order of its name", () => {
    expect(clearVenueMatch(erdington, "gone", [church])).toBe("church");
  });

  it.each([
    ["closed", { ...church, businessStatus: "CLOSED_PERMANENTLY" }],
    ["far away", { ...church, location: { latitude: 52.53, longitude: -1.8433 } }],
    ["something else in the same building", { ...church, displayName: { text: "Six Ways Erdington Baptist Church Nursery" } }],
    ["another church", { ...church, displayName: { text: "Erdington Baptist Church" } }],
  ])("refuses a venue that is %s", (_, candidate) => {
    expect(clearVenueMatch(erdington, "gone", [candidate])).toBeNull();
  });

  it("knows the food bank's own listing whether it is open or closed", () => {
    const listing = { ...church, displayName: { text: "Erdington Foodbank" }, businessStatus: "CLOSED_PERMANENTLY" };
    expect(hasOwnListing(erdington, [church, listing])).toBe(true);
    expect(hasOwnListing(erdington, [church])).toBe(false);
    expect(hasOwnListing(erdington, [{ ...listing, location: { latitude: 52.6, longitude: -1.8433 } }])).toBe(false);
  });
});
