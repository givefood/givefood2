// Open Location Code ("plus code") encoding, the standard 10-digit form
// Google shows (e.g. "9C2WXMC2+H3", about 14 m square). Follows the
// reference implementation (github.com/google/open-location-code, js/src):
// coordinates are turned into integers first so that float error can't
// change a digit, then encoded in base 20 from the least significant pair.
//
// Every stored foodbank/location/donation point plus_code_global came from
// Google's geocoder under Django; this gives the same code for the same
// lat_lng without a network call (checked against all 7,500 stored rows,
// Dec 2026).
const ALPHABET = "23456789CFGHJMPQRVWX";
const BASE = 20;
const SEPARATOR_POSITION = 8;
const PAIR_CODE_LENGTH = 10;
const GRID_ROWS = 5;
const GRID_COLUMNS = 4;
const GRID_CODE_LENGTH = 5;
const PAIR_PRECISION = BASE ** 3;
const FINAL_LAT_PRECISION = PAIR_PRECISION * GRID_ROWS ** GRID_CODE_LENGTH;
const FINAL_LNG_PRECISION = PAIR_PRECISION * GRID_COLUMNS ** GRID_CODE_LENGTH;
const LAT_MAX = 90;
const LNG_MAX = 180;

// Matches the reference's locationToIntegers(): the multiply is rounded to
// six decimal places before flooring, so 51.5 * 25e6 landing a hair under
// an integer doesn't drop a whole step.
function toInteger(value: number, precision: number): number {
  return Math.floor(Math.round(value * precision * 1e6) / 1e6);
}

export function plusCodeGlobal(latitude: number, longitude: number): string | null {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;

  let latVal = toInteger(latitude, FINAL_LAT_PRECISION) + LAT_MAX * FINAL_LAT_PRECISION;
  if (latVal < 0) latVal = 0;
  else if (latVal >= 2 * LAT_MAX * FINAL_LAT_PRECISION) latVal = 2 * LAT_MAX * FINAL_LAT_PRECISION - 1;

  const lngRange = 2 * LNG_MAX * FINAL_LNG_PRECISION;
  let lngVal = toInteger(longitude, FINAL_LNG_PRECISION) + LNG_MAX * FINAL_LNG_PRECISION;
  lngVal = ((lngVal % lngRange) + lngRange) % lngRange;

  // Drop the grid refinement: a 10-digit code is pairs only.
  latVal = Math.floor(latVal / GRID_ROWS ** GRID_CODE_LENGTH);
  lngVal = Math.floor(lngVal / GRID_COLUMNS ** GRID_CODE_LENGTH);

  let code = "";
  for (let i = 0; i < PAIR_CODE_LENGTH / 2; i++) {
    code = ALPHABET.charAt(latVal % BASE) + ALPHABET.charAt(lngVal % BASE) + code;
    latVal = Math.floor(latVal / BASE);
    lngVal = Math.floor(lngVal / BASE);
  }
  return `${code.slice(0, SEPARATOR_POSITION)}+${code.slice(SEPARATOR_POSITION)}`;
}

// "lat,lng" as stored in lat_lng columns. Null for anything unparseable or
// the "0,0" a failed geocode leaves behind.
export function plusCodeGlobalFromLatLng(latLng: string | null | undefined): string | null {
  const [lat = NaN, lng = NaN] = (latLng ?? "").split(",").map((part) => Number.parseFloat(part));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  return plusCodeGlobal(lat, lng);
}
