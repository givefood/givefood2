// The "no photo" marker for place photos (givefood/givefood2#102), in one
// place because two Workers have to agree on its key: workers/jobs writes it
// when it finds a place has no photo to fetch (mediaBackfill/placePhoto.ts),
// workers/site reads it on an R2 miss (routes/media.ts) and deletes it when an
// admin saves a new place_id (routes/admin/*).
//
// WHY A MARKER AT ALL. A missing photo used to be checked again on every
// request: each R2 miss 404s for ten seconds and queues a media-backfill job,
// and for a place Google has no photo of that job bought a Place Details call
// every time, forever. The marker records the answer, so the photo route can
// give a day-long 404 without queueing anything.
//
// WHY R2 AND NOT A D1 COLUMN. routes/media.ts serves photos with no D1 at all
// (its header: "a single env.MEDIA.get() with no D1 dependency"); a marker in
// the same bucket keeps it that way.
//
// THE KEY IS THE MEDIA KEY WITH ITS PREFIX SWAPPED, so it covers every photo
// shape the media route answers without a table of its own:
//
//   media/needs/at/<slug>/photo.jpg                      -> nophoto/needs/at/<slug>/photo.jpg
//   media/needs/at/<slug>/<loc>/photo.jpg                -> nophoto/needs/at/<slug>/<loc>/photo.jpg
//   media/needs/at/<slug>/donationpoint/<dp>/photo.jpg   -> nophoto/needs/at/<slug>/donationpoint/<dp>/photo.jpg
//
// EXPIRY IS AN R2 LIFECYCLE RULE on the givefood-media bucket, not code:
// objects under `nophoto/` are deleted 30 days after they were written, so a
// place is asked about again roughly once a month. Set it with
//
//   wrangler r2 bucket lifecycle add givefood-media nophoto-30d nophoto/ --expire-days 30
//
// Without the rule a marker lasts until an admin changes the place's place_id.
export const NO_PHOTO_PREFIX = "nophoto/";

const MEDIA_PREFIX = "media/";

// How long a 404 for a place with a marker may be cached. A day, against the
// ten seconds an unchecked miss gets.
export const NO_PHOTO_MAX_AGE = 86400;

// `mediaKey` is the photo's R2 key, "media" + the URL path (routes/media.ts).
export function noPhotoKey(mediaKey: string): string {
  if (!mediaKey.startsWith(MEDIA_PREFIX)) throw new Error(`noPhotoKey: not a media key: ${mediaKey}`);
  return NO_PHOTO_PREFIX + mediaKey.slice(MEDIA_PREFIX.length);
}

// The marker for a photo URL path such as /needs/at/<slug>/photo.jpg -- what
// the admin routes have to hand, from url("wfbn-generic:foodbank_photo", ...).
export function noPhotoKeyForPath(path: string): string {
  return noPhotoKey("media" + path);
}
