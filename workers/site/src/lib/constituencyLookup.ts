import type { Session } from "@givefood/db";
import { getConstituencyIdByCode } from "@givefood/db";

// Which 2024 Westminster constituency a place is in, as the
// parliamentaryconstituency row id to store in parliamentary_constituency_id.
//
// Django's geocoder set this on every save; the Workers port never did, so
// every food bank, location and donation point added since the move had no
// constituency (no MP, missing from its constituency page and API). Filled by
// hand on 10 Dec 2026; this keeps new and moved places from falling into the
// same gap.
//
// postcodes.io (ONS Postcode Directory, no key) gives the ONS code
// (`codes.parliamentary_constituency_2024`, the same value as
// parliamentaryconstituency.pcon24cd). The postcode is tried first; a place
// with no postcode, or one postcodes.io doesn't know (terminated, or a typo),
// falls back to the nearest postcode to its map pin within 2 km.
//
// Never throws and never blocks a save: any failure, and anywhere outside the
// UK constituencies (Isle of Man, Jersey, Guernsey), returns null and the
// caller leaves the stored value alone.
const POSTCODES_IO = "https://api.postcodes.io";
const TIMEOUT_MS = 4000;

type PostcodeResult = { codes?: { parliamentary_constituency_2024?: string | null } } | null;

async function getJson(url: string): Promise<unknown> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

const codeOf = (result: PostcodeResult | undefined): string | null => result?.codes?.parliamentary_constituency_2024 ?? null;

export async function lookupConstituencyCode(postcode: string | null | undefined, latLng: string | null | undefined): Promise<string | null> {
  const compact = (postcode ?? "").replace(/\s+/g, "").toUpperCase();
  if (compact) {
    const data = (await getJson(`${POSTCODES_IO}/postcodes/${encodeURIComponent(compact)}`)) as { result?: PostcodeResult } | null;
    const code = codeOf(data?.result);
    if (code) return code;
  }

  const [lat = NaN, lng = NaN] = (latLng ?? "").split(",").map((part) => Number.parseFloat(part));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  const data = (await getJson(`${POSTCODES_IO}/postcodes?lat=${lat}&lon=${lng}&radius=2000&limit=1`)) as {
    result?: PostcodeResult[] | null;
  } | null;
  return codeOf(data?.result?.[0]);
}

// The id to write, or null when the place can't be placed in a constituency
// we hold -- in which case the caller must leave the stored id as it is.
export async function resolveConstituencyId(
  db: Session,
  postcode: string | null | undefined,
  latLng: string | null | undefined,
): Promise<number | null> {
  const code = await lookupConstituencyCode(postcode, latLng);
  if (!code) return null;
  return getConstituencyIdByCode(db, code);
}
