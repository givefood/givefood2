import { describe, expect, it } from "vitest";
import { NO_PHOTO_MAX_AGE, NO_PHOTO_PREFIX, noPhotoKey, noPhotoKeyForPath, url } from "./index";

// The "no photo" marker key (github #102). Written by workers/jobs, read and
// deleted by workers/site: these are the literal keys both sides are held to.
describe("noPhotoKey", () => {
  it.each([
    ["media/needs/at/salisbury/photo.jpg", "nophoto/needs/at/salisbury/photo.jpg"],
    ["media/needs/at/salisbury/central/photo.jpg", "nophoto/needs/at/salisbury/central/photo.jpg"],
    ["media/needs/at/salisbury/donationpoint/tesco/photo.jpg", "nophoto/needs/at/salisbury/donationpoint/tesco/photo.jpg"],
  ])("maps %s to %s", (mediaKey, marker) => {
    expect(noPhotoKey(mediaKey)).toBe(marker);
  });

  // Anything else is a programming error, not a key to guess at: a marker
  // under the wrong prefix is one the lifecycle rule never expires.
  it.each([["needs/at/salisbury/photo.jpg"], ["/media/needs/at/salisbury/photo.jpg"], ["mediax/needs/at/x/photo.jpg"]])(
    "refuses %s",
    (key) => {
      expect(() => noPhotoKey(key)).toThrow("not a media key");
    },
  );

  it("is under the prefix the lifecycle rule names", () => {
    expect(NO_PHOTO_PREFIX).toBe("nophoto/");
    expect(noPhotoKey("media/needs/at/x/photo.jpg").startsWith(NO_PHOTO_PREFIX)).toBe(true);
  });

  it("caches a settled 404 for a day", () => {
    expect(NO_PHOTO_MAX_AGE).toBe(86400);
  });
});

describe("noPhotoKeyForPath", () => {
  // From the same url() names the admin routes use, so a change to the photo
  // routes moves the marker with them.
  it.each([
    [url("wfbn-generic:foodbank_photo", "salisbury"), "nophoto/needs/at/salisbury/photo.jpg"],
    [url("wfbn-generic:foodbank_location_photo", "salisbury", "central"), "nophoto/needs/at/salisbury/central/photo.jpg"],
    [url("wfbn-generic:foodbank_donationpoint_photo", "salisbury", "tesco"), "nophoto/needs/at/salisbury/donationpoint/tesco/photo.jpg"],
  ])("maps %s to %s", (path, marker) => {
    expect(noPhotoKeyForPath(path)).toBe(marker);
  });
});
