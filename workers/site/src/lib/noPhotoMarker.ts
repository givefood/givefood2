import type { Context } from "hono";
import { noPhotoKeyForPath } from "@givefood/urls";
import type { AppEnv } from "../types";
import { timedR2 } from "./timings";

// givefood/givefood2#102. When an admin saves a food bank, location or
// donation point with a different place_id, the "no photo" marker the
// media-backfill job left for the old one no longer says anything true: the
// new place_id may well have a photo. Deleting it sends the next request for
// the photo back through routes/media.ts's ordinary miss, which queues the
// backfill straight away instead of after the marker's 180 days.
//
// A changed slug counts too: the marker is keyed by URL path, so a place
// renamed onto a path that once belonged to something else would otherwise
// inherit that place's answer.
//
// Returns whether it deleted anything worth purging for, so the caller can add
// the media cache-tag to the purge it already sends -- the day-long 404 the
// marker produced is cached under that tag.
//
// Never throws. The save has already been written by the time this runs, and
// a failed R2 delete costs at most a month's wait for a photo; an error page
// for a save that succeeded would cost more.
export async function clearNoPhotoMarker(
  c: Context<AppEnv>,
  photoPath: string,
  before: { placeId: string | null; slug: string } | null,
  after: { placeId: string | null; slug: string },
): Promise<boolean> {
  if (before && (before.placeId ?? null) === (after.placeId ?? null) && before.slug === after.slug) return false;
  try {
    await timedR2(c, c.env.MEDIA).delete(noPhotoKeyForPath(photoPath));
    return true;
  } catch (err) {
    console.error("admin save: no-photo marker delete failed", photoPath, err);
    return false;
  }
}
