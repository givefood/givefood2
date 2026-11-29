import { describe, expect, it } from "vitest";
// @ts-ignore -- this package's tsconfig has no node types; node:fs is real
// under vitest's node environment. Same suppression as
// workers/jobs/src/mediaBackfill/placePhoto.test.ts's node:sqlite import.
import { readFileSync } from "node:fs";
import { NO_PHOTO_MAX_AGE, NO_PHOTO_PREFIX, NO_PHOTO_TTL_DAYS, noPhotoKey, noPhotoKeyForPath, url } from "./index";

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

// infra/r2/givefood-media.lifecycle.json is what actually expires the markers.
// It is applied by hand (pnpm r2:lifecycle:media), so this is the one place
// the repo can hold it to the code: the prefix the markers are written under,
// the TTL the comments promise, and the rule `lifecycle set` would otherwise
// silently drop because it replaces the bucket's whole configuration.
describe("the givefood-media lifecycle file", () => {
  interface Rule {
    id: string;
    enabled: boolean;
    conditions: { prefix?: string };
    deleteObjectsTransition?: { condition: { type: string; maxAge?: number } };
    abortMultipartUploadsTransition?: { condition: { type: string; maxAge?: number } };
  }
  // @ts-ignore -- URL and import.meta.url are untyped here for the same reason as node:fs above.
  const file = new URL("../../../infra/r2/givefood-media.lifecycle.json", import.meta.url);
  const { rules } = JSON.parse(readFileSync(file, "utf8")) as { rules: Rule[] };

  it("deletes nophoto/ markers NO_PHOTO_TTL_DAYS after they are written", () => {
    const rule = rules.find((r) => r.conditions.prefix === NO_PHOTO_PREFIX);

    expect(rule).toMatchObject({
      enabled: true,
      deleteObjectsTransition: { condition: { type: "Age", maxAge: NO_PHOTO_TTL_DAYS * 86400 } },
    });
    expect(NO_PHOTO_TTL_DAYS).toBe(180);
  });

  // A marker that expired while its cached 404 lived on would send visitors a
  // stale "no photo" for up to NO_PHOTO_MAX_AGE; far longer is the sane shape.
  it("outlives the day-long 404 it backs by a wide margin", () => {
    expect(NO_PHOTO_TTL_DAYS * 86400).toBeGreaterThan(NO_PHOTO_MAX_AGE * 30);
  });

  // Every other rule is scoped away from the markers' prefix, or is not a
  // delete -- one bucket-wide expiry would delete the photos and maps too.
  it("deletes nothing outside nophoto/", () => {
    for (const rule of rules) {
      if (rule.deleteObjectsTransition) expect(rule.conditions.prefix).toBe(NO_PHOTO_PREFIX);
    }
  });

  it("keeps Cloudflare's default multipart-abort rule, which lifecycle set would otherwise remove", () => {
    expect(rules.find((r) => r.id === "Default Multipart Abort Rule")).toMatchObject({
      enabled: true,
      abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 604800 } },
    });
  });
});
