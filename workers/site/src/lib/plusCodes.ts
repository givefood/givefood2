import { plusCodeGlobalFromLatLng } from "@givefood/geo";

// The plus codes stored beside a place's map pin: plus_code_global
// ("9C2WWX5W+8J", what the public food bank, location and donation point
// pages show and link to Google Maps with) and plus_code_compound ("WX5W+8J
// Waterlooville, UK", the short form with Google's locality, in the dumps).
//
// Django's save() set both from Google's geocoder; the Workers port never
// did, so every place added in the admin since the move had neither and the
// public page showed an empty plus code (Morrisons Waterlooville, 12 Dec
// 2026), and a moved map pin kept its old code.
//
// The global code is computed here, so it is always there and always matches
// lat_lng. The compound code needs Google's choice of locality, so it comes
// from a reverse geocode, and only when the pin is new or moved or the row
// has none; the short code in it is rebuilt from the global code so the two
// never disagree. A failed lookup leaves the compound code NULL rather than
// failing the save.
export interface PlusCodes {
  global: string | null;
  compound: string | null;
}

export interface StoredPlusCodes {
  plus_code_global: string | null;
  plus_code_compound: string | null;
}

const GEOCODE_URL = "https://maps.googleapis.com/maps/api/geocode/json";
const TIMEOUT_MS = 4000;

async function reverseGeocodeLocality(key: string, latLng: string): Promise<string | null> {
  try {
    const params = new URLSearchParams({ latlng: latLng, key });
    const response = await fetch(`${GEOCODE_URL}?${params}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok) return null;
    const data = (await response.json()) as { plus_code?: { compound_code?: string } };
    const compound = data.plus_code?.compound_code;
    if (typeof compound !== "string") return null;
    const space = compound.indexOf(" ");
    const locality = space === -1 ? "" : compound.slice(space + 1).trim();
    return locality || null;
  } catch {
    return null;
  }
}

export async function plusCodesFor(key: string | undefined, latLng: string | null | undefined, stored?: StoredPlusCodes | null): Promise<PlusCodes> {
  const global = plusCodeGlobalFromLatLng(latLng);
  if (!global) return { global: null, compound: null };

  const short = global.slice(4);
  if (stored?.plus_code_global === global && stored.plus_code_compound?.startsWith(`${short} `)) {
    return { global, compound: stored.plus_code_compound };
  }

  const locality = key ? await reverseGeocodeLocality(key, latLng as string) : null;
  return { global, compound: locality ? `${short} ${locality}` : null };
}
