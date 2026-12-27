import { R_EARTHDISTANCE, haversineMeters } from "@givefood/geo";
import type { PlaceForRefresh } from "@givefood/db";

// Is this Google listing clearly the place we hold? Asked only when the
// listing we are linked to has closed or gone, to tell "the place closed"
// from "we are linked to the wrong or an out-of-date listing". The second is
// the common one: checked by hand on 2026-12-26, 14 of the first 23 closure
// warnings were false (Norwich's food bank was linked to a skatepark next
// door).
//
// A yes changes the stored place_id with nobody looking, so this is built to
// say no: Give Food would rather have no data than wrong data. A no only
// means the admin gets the warning.

// Our pin came from the listing that has just closed or gone, so it can be a
// little way off: Norwich's right listing was 120 m from its wrong one, and
// Wansbeck Valley's 160 m, across a hospital site. A chain can have two shops
// on one street, so a donation point has to be closer.
export function matchRadiusMetres(table: PlaceForRefresh["table"]): number {
  return table === "foodbankdonationpoint" ? 100 : 200;
}

export interface PlaceCandidate {
  id?: string;
  displayName?: { text?: string };
  location?: { latitude?: number; longitude?: number };
  businessStatus?: string;
}

type OwnPlace = Pick<PlaceForRefresh, "table" | "name" | "address" | "latLng" | "company">;

// Words that say what a place is, not which one it is.
const FILLER = new Set(["the", "and", "of", "at", "in"]);
const FOOD_BANK_WORDS = new Set(["food", "bank", "foodbank", "trussell", "trust", "charity", "cic", "cio", "ltd", "limited", "warehouse"]);
const SHOP_WORDS = new Set(["food", "foods", "store", "stores", "superstore", "supermarket"]);
// Different shops of one company can share a car park: a Tesco Extra and its
// Tesco Express, a Morrisons and the Morrisons Daily on its forecourt.
const SHOP_KINDS = new Set(["express", "extra", "local", "metro", "daily"]);

export function nameWords(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f'\u2018\u2019]/g, "")
    .toLowerCase()
    .replace(/\bco-op\b/g, "coop")
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== "" && !FILLER.has(w));
}

function saysFoodBank(words: string[]): boolean {
  return words.includes("foodbank") || words.some((w, i) => w === "food" && words[i + 1] === "bank");
}

export function namesMatch(own: OwnPlace, listing: string): boolean {
  const theirs = nameWords(listing);
  const ours = nameWords(own.name);
  const hasAll = (words: string[]) => words.length > 0 && words.every((w) => theirs.includes(w));

  if (own.table === "foodbankdonationpoint") {
    // Every word of the listing has to be explained by what we hold, so a
    // Tesco Cafe or an Asda Pharmacy is not the shop.
    const company = nameWords(own.company ?? "");
    const kinds = ours.filter((w) => SHOP_KINDS.has(w));
    if (!hasAll(company.length > 0 ? [...company, ...kinds] : ours)) return false;
    const known = new Set([...ours, ...company, ...nameWords(own.address ?? "")]);
    return theirs.every((w) => known.has(w) || (company.length > 0 && SHOP_WORDS.has(w)));
  }

  // Most food banks are named after their town, so the town alone is not
  // enough: "Norwich Guitars" may well be in the next unit.
  const which = ours.filter((w) => !FOOD_BANK_WORDS.has(w));
  if (hasAll(which) && saysFoodBank(theirs)) return true;
  if (own.table === "foodbank") {
    return hasAll(which) && theirs.includes("food") && theirs.every((w) => which.includes(w) || FOOD_BANK_WORDS.has(w));
  }
  // A location is often named after its venue: "St Clare's Church".
  return hasAll(ours) && theirs.every((w) => ours.includes(w));
}

function metresApart(latLng: string | null, location: PlaceCandidate["location"]): number {
  const [lat, lng] = (latLng ?? "").split(",").map((part) => (part.trim() === "" ? NaN : Number(part)));
  if (typeof location?.latitude !== "number" || typeof location.longitude !== "number") return NaN;
  return haversineMeters(lat ?? NaN, lng ?? NaN, location.latitude, location.longitude, R_EARTHDISTANCE);
}

function isNear(own: OwnPlace, candidate: PlaceCandidate): boolean {
  // NaN (a pin missing on either side) fails this comparison too.
  return metresApart(own.latLng, candidate.location) <= matchRadiusMetres(own.table);
}

function onlyOpenMatch(own: OwnPlace, linkedPlaceId: string, candidates: PlaceCandidate[], fits: (listing: string) => boolean): string | null {
  const matches = new Set<string>();
  for (const c of candidates) {
    if (!c.id || c.id === linkedPlaceId || c.businessStatus !== "OPERATIONAL") continue;
    if (isNear(own, c) && fits(c.displayName?.text ?? "")) matches.add(c.id);
  }
  return matches.size === 1 ? [...matches][0]! : null;
}

// The one open listing that is clearly this place, or null. Two that both
// fit is not clear either.
export function clearMatch(own: OwnPlace, linkedPlaceId: string, candidates: PlaceCandidate[]): string | null {
  return onlyOpenMatch(own, linkedPlaceId, candidates, (listing) => namesMatch(own, listing));
}

// Does Google have a listing here for the place itself, open or closed?
export function hasOwnListing(own: OwnPlace, candidates: PlaceCandidate[]): boolean {
  return candidates.some((c) => isNear(own, c) && namesMatch(own, c.displayName?.text ?? ""));
}

// The building a food bank runs from, when its address starts with one:
// "Erdington Six Ways Baptist Church". Null for "Unit 14" or "12 High St".
export function venueName(address: string | null): string | null {
  const first = (address ?? "").split(/\r?\n/)[0]!.trim();
  const words = nameWords(first);
  return words.length >= 2 && !words.some((w) => /\d/.test(w)) ? first : null;
}

// Every word of the venue, in any order, and nothing the address doesn't
// explain: Google has that church as "Six Ways Erdington Baptist Church",
// and a "Christ Church Nursery" is not Christ Church.
export function clearVenueMatch(own: OwnPlace, linkedPlaceId: string, candidates: PlaceCandidate[]): string | null {
  const venue = nameWords(venueName(own.address) ?? "");
  if (venue.length === 0) return null;
  const known = new Set(nameWords(own.address ?? ""));
  return onlyOpenMatch(own, linkedPlaceId, candidates, (listing) => {
    const theirs = nameWords(listing);
    return venue.every((w) => theirs.includes(w)) && theirs.every((w) => known.has(w));
  });
}
