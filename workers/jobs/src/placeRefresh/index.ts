import {
  getPlaceForRefresh,
  getPlacesDueForRefresh,
  hasPlaceDiscrepancy,
  insertFoodbankDiscrepancy,
  isPlaceOwnerTable,
  markPlaceRefreshed,
  replacePlaceId,
  setDonationPointOpeningHours,
  setPlaceHasPhoto,
  upsertPlacePhoto,
  type PlaceForRefresh,
} from "@givefood/db";
import type { PlaceOwnerTable } from "@givefood/db";
import { pyNow } from "@givefood/models";
import { foodbankTag, mediaTag } from "@givefood/urls";
import type { Env } from "../../worker-configuration";
import { isImage } from "../mediaBackfill/placePhoto";
import { clearMatch, clearVenueMatch, hasOwnListing, matchRadiusMetres, nameWords, namesMatch, venueName, type PlaceCandidate } from "./matchPlace";

// Keeps the Google Places data we hold from going stale: each place's photo,
// a donation point's opening hours, and whether Google says the place has
// closed for good. Before this, a photo or a set of hours was fetched once
// (Django, or the admin's Lookup button) and never again.
//
// THE COST IS THE DESIGN. Every call here is billed to the Maps Platform
// account, which has Google's free monthly allowance per SKU plus a $250 a
// month nonprofit credit. Prices checked 2026-12-20 (free a month, then per
// 1,000): Place Details with only `photos` is "Essentials (IDs only)" and
// free with no limit; adding `businessStatus` makes it Pro (5,000, $17);
// adding `regularOpeningHours` makes it Enterprise (1,000, $20). A call is
// billed at the highest SKU of any field in its mask, so food banks and
// locations ask for photos + status (Pro) and only donation points pay for
// hours. The photo bytes are "Place Details Photos" (1,000, $7).
// `displayName` is Pro as well, so it adds nothing to either mask. A place
// whose listing has closed or gone costs one or two Text Search Pro (5,000,
// $32) more, and one more details call if they find it.
//
// So the spend is set by one number, PLACE_REFRESH_BATCH: how many places the
// daily cron queues. 100 a day goes round all ~8,600 places with a place_id
// about every three months for about $30 a month. Raise it for a while to
// do a one-off full refresh, then put it back.

const DETAILS_BASE = "https://places.googleapis.com/v1/places/";
const SEARCH_URL = "https://places.googleapis.com/v1/places:searchText";
const SEARCH_FIELD_MASK = "places.id,places.displayName,places.location,places.businessStatus";
const PHOTO_BASE = "https://places.googleapis.com/v1/";
const PHOTO_MAX_WIDTH = 1080; // same as mediaBackfill/placePhoto.ts
const CACHE_CONTROL_WEEK = "public, max-age=604800";
const DEFAULT_BATCH = 100;
// sendBatch takes at most 100 messages.
const SEND_BATCH_MAX = 100;

const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"] as const;

export interface PlaceRefreshMessage {
  type: "place-refresh";
  table: PlaceOwnerTable;
  id: number;
}

// The cron. Queues the PLACE_REFRESH_BATCH places due soonest; the jobs
// queue consumer does the billed work one place at a time, so a Google
// failure retries one place rather than the whole day's batch.
export async function enqueuePlaceRefresh(env: Env): Promise<void> {
  const batch = refreshBatchSize(env.PLACE_REFRESH_BATCH);
  if (batch === 0) {
    console.log("place-refresh: PLACE_REFRESH_BATCH is 0, nothing queued");
    return;
  }
  const due = await getPlacesDueForRefresh(env.DB.withSession("first-unconstrained"), batch);
  for (let i = 0; i < due.length; i += SEND_BATCH_MAX) {
    const chunk = due.slice(i, i + SEND_BATCH_MAX);
    await env.JOBS_Q.sendBatch(chunk.map((t) => ({ body: { type: "place-refresh", table: t.table, id: t.id } satisfies PlaceRefreshMessage })));
  }
  console.log(`place-refresh: queued ${due.length} places`);
}

// Exported for the tests. Anything that isn't a whole number of 0 or more
// falls back to the default rather than to "everything".
export function refreshBatchSize(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return DEFAULT_BATCH;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_BATCH;
}

interface PlaceDetails {
  id?: string;
  displayName?: { text?: string };
  businessStatus?: string;
  photos?: Array<{ name?: string; authorAttributions?: Array<{ displayName?: string; uri?: string }> }>;
  regularOpeningHours?: { weekdayDescriptions?: string[] };
}

export function fieldMask(table: PlaceOwnerTable): string {
  return table === "foodbankdonationpoint" ? "id,displayName,photos,businessStatus,regularOpeningHours" : "id,displayName,photos,businessStatus";
}

// null means Google no longer knows this place_id: a real answer, not an
// outage, so the caller records it rather than retrying. Anything else that
// isn't a 200 throws, which is a queue retry and then jobs-dlq.
async function fetchDetails(env: Env, placeId: string, table: PlaceOwnerTable): Promise<PlaceDetails | null> {
  // languageCode=en keeps weekdayDescriptions in the "7:00 AM – 10:00 PM"
  // shape the admin's Lookup button has always stored, which is the shape
  // the site's opening hours code parses (workers/site lib/openingHours.ts).
  const url = `${DETAILS_BASE}${encodeURIComponent(placeId)}?languageCode=en`;
  const res = await fetch(url, {
    headers: { "X-Goog-Api-Key": env.GMAP_PLACES_KEY, "X-Goog-FieldMask": fieldMask(table) },
  });
  if (res.status === 404) return null;
  if (res.status === 400) {
    // An id Google can't parse any more answers 400 INVALID_ARGUMENT. A
    // rejected key or missing field mask is also a 400, so only the
    // place-id case counts as "gone".
    const text = await res.text();
    if (/place id|placeid|place_id|not a valid/i.test(text)) return null;
    throw new Error(`Places details HTTP 400 for ${placeId}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) throw new Error(`Places details HTTP ${res.status} for ${placeId}`);
  return (await res.json()) as PlaceDetails;
}

// What to ask Google for. The postcode keeps the search to the right town;
// clearMatch does the real checking.
export function searchText(place: Pick<PlaceForRefresh, "table" | "name" | "postcode">): string {
  const words = nameWords(place.name);
  const isFoodBank = place.table === "foodbank" && !words.includes("foodbank") && !words.includes("bank");
  return [`${place.name}${isFoodBank ? " food bank" : ""}`, place.postcode].filter(Boolean).join(", ");
}

// A failed search throws like a failed details call: raising the warning
// because Google was down is how a false one gets made.
async function searchNearby(env: Env, place: PlaceForRefresh, textQuery: string): Promise<PlaceCandidate[]> {
  const [latitude, longitude] = (place.latLng ?? "").split(",").map(Number);
  // No pin, nothing to check a listing against.
  if (!latitude || longitude === undefined || Number.isNaN(longitude)) return [];
  const res = await fetch(SEARCH_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Goog-Api-Key": env.GMAP_PLACES_KEY, "X-Goog-FieldMask": SEARCH_FIELD_MASK },
    body: JSON.stringify({
      textQuery,
      languageCode: "en",
      regionCode: "GB",
      pageSize: 10,
      locationBias: { circle: { center: { latitude, longitude }, radius: matchRadiusMetres(place.table) } },
    }),
  });
  if (!res.ok) throw new Error(`Places search HTTP ${res.status} for ${place.table} ${place.id}`);
  return ((await res.json()) as { places?: PlaceCandidate[] }).places ?? [];
}

const RECENT_NEED_MS = 365 * 24 * 60 * 60 * 1000;

// An open church says nothing about the food bank inside it, so the venue
// only settles it when nothing points to the food bank itself having closed:
//   * the listing that closed was not the food bank's own;
//   * Google has no listing here in the food bank's name, open or closed (an
//     open one would have matched already, unless there were two);
//   * we have published a need for it in the last year.
// Only for food banks. A location or donation point has no need of its own.
function venueCanSettleIt(place: PlaceForRefresh, linked: PlaceDetails | null, byName: PlaceCandidate[]): boolean {
  if (place.table !== "foodbank" || !place.latestNeedCreated) return false;
  if (linked?.displayName?.text && namesMatch(place, linked.displayName.text)) return false;
  if (hasOwnListing(place, byName)) return false;
  // Stored as UTC, "2026-12-27 02:51:21.989000".
  const made = Date.parse(`${place.latestNeedCreated.slice(0, 19).replace(" ", "T")}Z`);
  return Date.now() - made < RECENT_NEED_MS;
}

// The place's right listing, when the one we are linked to has closed or
// gone: its own if it has one, or else its venue's.
async function findCurrentListing(env: Env, place: PlaceForRefresh, linkedPlaceId: string, linked: PlaceDetails | null): Promise<string | null> {
  const byName = await searchNearby(env, place, searchText(place));
  const own = clearMatch(place, linkedPlaceId, byName);
  if (own) return own;
  const venue = venueName(place.address);
  if (!venue || !venueCanSettleIt(place, linked, byName)) return null;
  return clearVenueMatch(place, linkedPlaceId, await searchNearby(env, place, [venue, place.postcode].filter(Boolean).join(", ")));
}

function warningText(place: PlaceForRefresh, details: PlaceDetails | null): string {
  if (!details) {
    return `Google Maps no longer has the listing for ${place.name}, and a search found no clear match at the same spot. It may have closed, or its place ID may need looking up again in the admin.`;
  }
  const listing = details.displayName?.text;
  if (!listing || namesMatch(place, listing)) return `Google Maps says ${place.name} has closed permanently.`;
  return `Google Maps says "${listing}" has closed permanently. That is the listing ${place.name} is linked to, so either its venue has closed or it is linked to the wrong place.`;
}

async function fetchPhoto(env: Env, photoName: string): Promise<ArrayBuffer> {
  const url = `${PHOTO_BASE}${photoName}/media?maxWidthPx=${PHOTO_MAX_WIDTH}&key=${encodeURIComponent(env.GMAP_PLACES_KEY)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Places photo HTTP ${res.status}`);
  const bytes = await res.arrayBuffer();
  // Never overwrite a photo with an error page (see isImage's note).
  if (!isImage(bytes)) throw new Error(`Places photo returned ${bytes.byteLength} bytes that are not an image`);
  return bytes;
}

// The same "Day: hours" lines, one per day, Monday first, that the admin
// stores. Google orders the days by locale, so they are put in order by
// name here, and anything that isn't exactly the seven days gives null so
// the stored hours are left alone.
export function openingHoursText(descriptions: string[] | undefined): string | null {
  if (!descriptions || descriptions.length !== 7) return null;
  const byDay = new Map<string, string>();
  for (const line of descriptions) {
    const day = DAYS.find((d) => line.startsWith(`${d}: `));
    if (!day || byDay.has(day)) return null;
    byDay.set(day, line);
  }
  return DAYS.map((d) => byDay.get(d)!).join("\r\n");
}

function sameHours(a: string | null, b: string): boolean {
  return (a ?? "").replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim();
}

function attributionsHtml(attributions: Array<{ displayName?: string; uri?: string }> | undefined): string {
  const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return (attributions ?? [])
    .filter((a) => a.displayName)
    .map((a) => (a.uri?.startsWith("https://") ? `<a href="${escape(a.uri)}">${escape(a.displayName!)}</a>` : escape(a.displayName!)))
    .join(" ");
}

export function photoKey(place: Pick<PlaceForRefresh, "table" | "foodbankSlug" | "ownSlug">): string {
  if (place.table === "foodbank") return `media/needs/at/${place.foodbankSlug}/photo.jpg`;
  if (place.table === "foodbankdonationpoint") return `media/needs/at/${place.foodbankSlug}/donationpoint/${place.ownSlug}/photo.jpg`;
  return `media/needs/at/${place.foodbankSlug}/${place.ownSlug}/photo.jpg`;
}

export async function handlePlaceRefresh(message: PlaceRefreshMessage, env: Env): Promise<void> {
  if (!isPlaceOwnerTable(message.table) || !Number.isInteger(message.id)) {
    console.error("place-refresh: bad message", message);
    return;
  }
  const session = env.DB.withSession("first-unconstrained");
  const place = await getPlaceForRefresh(session, message.table, message.id);
  if (!place) {
    console.log(`place-refresh: ${message.table} ${message.id} no longer exists`);
    return;
  }
  if (!place.placeId) {
    console.log(`place-refresh: ${message.table} ${message.id} has no place_id`);
    await markPlaceRefreshed(session, place.table, place.id, pyNow());
    return;
  }

  const linkedPlaceId = place.placeId;
  let placeId = linkedPlaceId;
  let details = await fetchDetails(env, placeId, place.table);
  const tags = new Set<string>();

  if (!details || details.businessStatus === "CLOSED_PERMANENTLY") {
    const found = await findCurrentListing(env, place, linkedPlaceId, details);
    const current = found ? await fetchDetails(env, found, place.table) : null;
    if (!found || current?.businessStatus !== "OPERATIONAL") {
      const url = `https://www.google.com/maps/place/?q=place_id:${linkedPlaceId}`;
      if (!(await hasPlaceDiscrepancy(session, place.foodbankId, url, place.name))) {
        await insertFoodbankDiscrepancy(session, {
          foodbankId: place.foodbankId,
          url,
          discrepancyType: "place",
          discrepancyText: warningText(place, details),
        });
      }
      console.log(`place-refresh: ${linkedPlaceId} is ${details ? "closed permanently" : "not found"} (${place.table} ${place.id})`);
      // Nothing more is taken from a closed listing: it may not be this
      // place at all, and then its photo is of somewhere else.
      await markPlaceRefreshed(session, place.table, place.id, pyNow());
      return;
    }
    if (!(await replacePlaceId(session, place.table, place.id, linkedPlaceId, found, pyNow()))) {
      console.log(`place-refresh: ${place.table} ${place.id} was edited meanwhile, left alone`);
      return;
    }
    console.log(`place-refresh: ${place.table} ${place.id} moved from ${linkedPlaceId} to ${found} ("${current.displayName?.text}")`);
    placeId = found;
    details = current;
    tags.add(foodbankTag(place.foodbankSlug));
  }

  // place_has_photo = 0 is the admin's Delete button: never bring that
  // photo back. A place Google has no photo for keeps the one we have.
  const photo = details.photos?.[0];
  if (place.hasPhoto !== false && photo?.name) {
    const key = photoKey(place);
    const before = await env.MEDIA.head(key);
    const bytes = await fetchPhoto(env, photo.name);
    const put = await env.MEDIA.put(key, bytes, {
      httpMetadata: { contentType: "image/jpeg", cacheControl: CACHE_CONTROL_WEEK },
    });
    await upsertPlacePhoto(session, {
      placeId,
      photoRef: photo.name,
      htmlAttributions: attributionsHtml(photo.authorAttributions),
      r2Key: key,
      bytes: bytes.byteLength,
      md5: put.etag,
    });
    if (before?.etag !== put.etag) tags.add(mediaTag(place.foodbankSlug));
    if (place.hasPhoto === null) {
      await setPlaceHasPhoto(session, place.table, place.id);
      tags.add(foodbankTag(place.foodbankSlug));
    }
  }

  if (place.table === "foodbankdonationpoint") {
    const hours = openingHoursText(details.regularOpeningHours?.weekdayDescriptions);
    if (hours && !sameHours(place.openingHours, hours)) {
      await setDonationPointOpeningHours(session, place.id, hours, pyNow());
      tags.add(foodbankTag(place.foodbankSlug));
      console.log(`place-refresh: new opening hours for donation point ${place.id}`);
    }
  }

  await markPlaceRefreshed(session, place.table, place.id, pyNow());

  if (tags.size > 0) {
    // Logged, not thrown: the data is already written, and a retry would buy
    // the same Google calls again just to send this.
    await env.PURGE_Q.send({ tags: [...tags] }).catch((err) =>
      console.error(`place-refresh: purge enqueue failed for ${place.foodbankSlug}`, err),
    );
  }
}
