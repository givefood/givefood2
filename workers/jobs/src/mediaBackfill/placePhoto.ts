import {
  getDonationPointBySlugs,
  getFoodbankBySlug,
  getFoodbankLocationBySlugs,
  setPlaceHasPhoto,
  upsertPlacePhoto,
} from "@givefood/db";
import type { PlaceOwnerTable } from "@givefood/db";
import { foodbankTag, noPhotoKey } from "@givefood/urls";
import type { Env } from "../../worker-configuration";

// gfwfbn `foodbank_photo` / `foodbank_location_photo` /
// `foodbank_donationpoint_photo` (gfwfbn/views.py:493-505 and siblings),
// whose real work is givefood/utils/geo.py:107-141 photo_from_place_id():
// a `.get(place_id=...)` against the PlacePhoto table, and only on a miss
// two billed Google calls -- Place Details for a photo_reference, then
// Place Photo for the bytes -- whose result is saved back so it never
// happens again.
//
// Same shape here, with R2 as the store instead of a Postgres bytea and
// this queue consumer instead of the request path (PLAN.md §3.7: the
// billed call NEVER happens inside a user's request; routes/media.ts just
// enqueues and 404s).
//
// THIS IS NOT HOW THE EXISTING 7,122 PHOTOS GOT IN. Those came out of
// Django's own PlacePhoto table via tools/pg-to-r2/load_photos.py, which
// cost nothing because we already owned the bytes. This consumer exists for
// places that appear AFTER that load -- a new food bank, a new donation
// point -- where there is genuinely no photo anywhere yet. If it ever finds
// itself fetching thousands of photos, something has gone wrong with the
// bulk load rather than right with this.

const CACHE_CONTROL_WEEK = "public, max-age=604800"; // @cache_page(SECONDS_IN_WEEK) on the Django views

// givefood/utils/geo.py:107 photo_from_place_id(place_id, size=1080).
const PHOTO_MAX_WIDTH = 1080;

// media/needs/at/<slug>/photo.jpg
// media/needs/at/<slug>/donationpoint/<dpslug>/photo.jpg
// media/needs/at/<slug>/<locslug>/photo.jpg
//
// ORDER MATTERS, exactly as it does in gfwfbn/urls/generic.py:12-17 and in
// workers/site/src/routes/media.ts: the two-segment location pattern also
// matches a donation point path with locslug="donationpoint", so the
// donation point shape has to be tested first.
const FOODBANK_PHOTO_RE = /^media\/needs\/at\/([^/]+)\/photo\.jpg$/;
const DONATIONPOINT_PHOTO_RE = /^media\/needs\/at\/([^/]+)\/donationpoint\/([^/]+)\/photo\.jpg$/;
const LOCATION_PHOTO_RE = /^media\/needs\/at\/([^/]+)\/([^/]+)\/photo\.jpg$/;

export function isPlacePhotoKey(key: string): boolean {
  return FOODBANK_PHOTO_RE.test(key) || DONATIONPOINT_PHOTO_RE.test(key) || LOCATION_PHOTO_RE.test(key);
}

interface Place {
  placeId: string | null;
  hasPhoto: boolean | null;
  // Where the row lives, so a stored photo can set its place_has_photo, and
  // whose pages to purge when it does.
  table: PlaceOwnerTable;
  id: number;
  foodbankSlug: string;
}

async function resolvePlace(env: Env, key: string): Promise<Place | null> {
  const db = env.DB.withSession("first-unconstrained");

  const dp = DONATIONPOINT_PHOTO_RE.exec(key);
  if (dp) {
    const row = await getDonationPointBySlugs(db, dp[1]!, dp[2]!);
    return row ? { placeId: row.place_id, hasPhoto: row.place_has_photo, table: "foodbankdonationpoint", id: row.id, foodbankSlug: dp[1]! } : null;
  }

  const fb = FOODBANK_PHOTO_RE.exec(key);
  if (fb) {
    const row = await getFoodbankBySlug(db, fb[1]!);
    return row ? { placeId: row.place_id, hasPhoto: row.place_has_photo, table: "foodbank", id: row.id, foodbankSlug: fb[1]! } : null;
  }

  const loc = LOCATION_PHOTO_RE.exec(key);
  if (loc) {
    const row = await getFoodbankLocationBySlugs(db, loc[1]!, loc[2]!);
    return row ? { placeId: row.place_id, hasPhoto: row.place_has_photo, table: "foodbanklocation", id: row.id, foodbankSlug: loc[1]! } : null;
  }

  return null;
}

interface PlaceDetailsPhoto {
  photo_reference?: string;
  html_attributions?: string[];
}

// geo.py:116-119. `fields=photo` keeps this on the cheapest Place Details
// SKU; the response's first photo is the one Django takes, so it is the one
// taken here.
async function fetchPhotoReference(env: Env, placeId: string): Promise<PlaceDetailsPhoto | null> {
  const url = new URL("https://maps.googleapis.com/maps/api/place/details/json");
  url.searchParams.set("place_id", placeId);
  url.searchParams.set("fields", "photo");
  url.searchParams.set("key", env.GMAP_PLACES_KEY);

  const res = await fetch(url);
  if (!res.ok) throw new Error(`Place Details HTTP ${res.status} for ${placeId}`);

  const body = (await res.json()) as { status?: string; result?: { photos?: PlaceDetailsPhoto[] } };

  // ZERO_RESULTS / NOT_FOUND are real answers about a real place, not
  // failures to retry -- Google is saying this place has no photo. Anything
  // else (OVER_QUERY_LIMIT, REQUEST_DENIED, UNKNOWN_ERROR) is worth a retry
  // and then the DLQ, so it throws.
  if (body.status === "ZERO_RESULTS" || body.status === "NOT_FOUND") return null;
  if (body.status !== "OK") throw new Error(`Place Details status ${body.status} for ${placeId}`);

  return body.result?.photos?.[0] ?? null;
}

// geo.py:121-123. Google answers this with a redirect to the image bytes,
// which fetch() follows.
async function fetchPhotoBytes(env: Env, photoReference: string): Promise<ArrayBuffer> {
  const url = new URL("https://maps.googleapis.com/maps/api/place/photo");
  url.searchParams.set("maxwidth", String(PHOTO_MAX_WIDTH));
  url.searchParams.set("photo_reference", photoReference);
  url.searchParams.set("key", env.GMAP_PLACES_KEY);

  const res = await fetch(url);
  if (!res.ok) throw new Error(`Place Photo HTTP ${res.status}`);
  const bytes = await res.arrayBuffer();
  // A 200 is not proof of an image. Django's photo_from_place_id() never
  // checked, and 19 of the photos it saved (Jul-Nov 2025) are Google's
  // 1,555-byte "Error 400 (Bad Request)" HTML page, which the bulk load
  // copied into R2 as photo.jpg -- every ?s= variant of them then failed
  // with a 415 from the resizer. Thrown rather than stored, so it retries
  // and then lands in the DLQ where it can be seen.
  if (!isImage(bytes)) throw new Error(`Place Photo returned ${bytes.byteLength} bytes that are not an image`);
  return bytes;
}

// JPEG, PNG, GIF or WebP by magic number -- what Google's photo service
// sends, and what cf.image can read. The stored object is labelled
// image/jpeg whatever it is; the resizer sniffs, so a PNG is fine there.
export function isImage(buf: ArrayBuffer): boolean {
  const b = new Uint8Array(buf, 0, Math.min(buf.byteLength, 12));
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true;
  if (b.length >= 4 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return true;
  return b.length >= 12 && String.fromCharCode(...b.subarray(0, 4)) === "RIFF" && String.fromCharCode(...b.subarray(8, 12)) === "WEBP";
}

// THE "NO PHOTO" MARKER (givefood/givefood2#102). Written for every outcome
// that means "there is no photo to fetch for this place": no place_id,
// place_has_photo = 0, or Google answering with no photo. routes/media.ts
// HEADs it on an R2 miss and, when it is there, 404s for a day without
// queueing this job again. An R2 lifecycle rule deletes it after 180 days, so
// the place is asked about again about every six months; an admin saving a new
// place_id deletes it at once. See @givefood/urls' noPhoto.ts for the key.
//
// Not written when the key names no place at all: that is any URL anyone
// types, and a marker per made-up slug is an R2 write per made-up slug.
async function markNoPhoto(env: Env, key: string): Promise<void> {
  await env.MEDIA.put(noPhotoKey(key), new Uint8Array(0));
}

// Entry point for handleMediaBackfill (queues/jobs.ts) once it recognises
// `key` as a photo.jpg-shaped path.
//
// EVERY "no photo here" OUTCOME RETURNS QUIETLY rather than throwing. A
// throw is a queue retry and then the DLQ, which is right for a Google
// outage and wrong for a place that simply has no photograph -- and the
// latter is permanent, so retrying it three times per request is pure cost.
export async function backfillPlacePhoto(env: Env, key: string): Promise<void> {
  const place = await resolvePlace(env, key);
  if (!place) {
    console.log(`media-backfill: no place for ${key}`);
    return;
  }
  if (!place.placeId) {
    console.log(`media-backfill: place has no place_id for ${key}`);
    await markNoPhoto(env, key);
    return;
  }

  // THE ADMIN'S DELETE BUTTON DEPENDS ON THIS CHECK. Django's photo_delete
  // (gfadmin/views.py:1877-1913) leaves place_has_photo = 1, so its next
  // page view re-fetches the identical photo from Google and reinserts it --
  // its "Delete" is a cache bust, not a delete. The port's
  // clearPlaceHasPhoto() sets the flag to 0 precisely so that a delete can
  // be a delete, and honouring it here is the half of that which lives on
  // this side. See packages/db/src/placePhotos.ts's own note.
  if (place.hasPhoto === false) {
    console.log(`media-backfill: place_has_photo is 0, not refetching ${key}`);
    await markNoPhoto(env, key);
    return;
  }

  // Idempotency. A queue retry, or a second request that raced the first
  // through routes/media.ts's 10-second 404, must not buy the photo twice.
  const existing = await env.MEDIA.head(key);
  if (existing) {
    console.log(`media-backfill: ${key} already in R2`);
    return;
  }

  // The same guard for the other settled answer. Several messages for one
  // place can be queued before the first of them writes its marker (one per
  // colo per ten seconds, plus redeliveries); without this each of them
  // would buy the same Place Details call to learn the same "no photo".
  if (await env.MEDIA.head(noPhotoKey(key))) {
    console.log(`media-backfill: ${key} already marked as having no photo`);
    return;
  }

  const photo = await fetchPhotoReference(env, place.placeId);
  if (!photo?.photo_reference) {
    console.log(`media-backfill: Google has no photo for ${place.placeId} (${key})`);
    await markNoPhoto(env, key);
    return;
  }

  const bytes = await fetchPhotoBytes(env, photo.photo_reference);

  const put = await env.MEDIA.put(key, bytes, {
    httpMetadata: { contentType: "image/jpeg", cacheControl: CACHE_CONTROL_WEEK },
  });

  await upsertPlacePhoto(env.DB.withSession("first-unconstrained"), {
    placeId: place.placeId,
    photoRef: photo.photo_reference,
    // givefood_placephoto.html_attributions is the empty string in all 7,117
    // production rows (PLAN.md:946) because Django never stored what Google
    // returns. Stored properly here -- it costs nothing and it is the field
    // Google's terms are about -- without claiming the site does anything
    // with it yet. Whether it should be displayed is the open compliance
    // question PLAN.md already flags.
    htmlAttributions: (photo.html_attributions ?? []).join(" "),
    r2Key: key,
    bytes: bytes.byteLength,
    md5: put.etag,
  });

  // The website only asks for a photo where place_has_photo is 1
  // (wfbn/foodbank/index.njk and siblings), and nothing else sets it for a
  // place added since the migration -- so without this a photo bought here
  // was never shown. NULL -> 1 only: a 0 never reaches this line (the guard
  // above returns), and a 1 needs no write.
  //
  // Then the food bank's pages are purged, because they are cached for a
  // day and were rendered without the photo.
  if (place.hasPhoto !== true) {
    await setPlaceHasPhoto(env.DB.withSession("first-unconstrained"), place.table, place.id);
    // A failed enqueue is logged rather than thrown: the photo and the flag
    // are already written, and a retry would only find the photo in R2 and
    // ack without purging anyway.
    await env.PURGE_Q.send({ tags: [foodbankTag(place.foodbankSlug)] }).catch((err) =>
      console.error(`media-backfill: purge enqueue failed for ${place.foodbankSlug}`, err),
    );
  }

  console.log(`media-backfill: stored ${key} (${bytes.byteLength} bytes)`);
}
