import { formatCsvRow, formatDjangoJsonDatetime, isDatetimeValue, isPlainObject, type SerialisableValue } from "@givefood/serialise";
import { apiCacheControl } from "./apiResponse";

// `?format=csv` on gfapi2's five list endpoints (/foodbanks/, /locations/,
// /donationpoints/, /needs/ and /constituencies/). New: Django's gfapi2 never
// had it. Each list has one row per item, made from the same objects as its
// JSON, with the one-to-one nesting flattened into the column name:
// `politics.mp_party` is the column `politics_mp_party`.
//
// Kept apart from apiResponse()'s ALLOWED_FORMATS because the search endpoints
// share the lists' object names there, and they, like the single food bank and
// constituency (which hold several lists each), have no CSV.

// The columns of one CSV, in order, as dotted paths into its JSON objects.
//
// ADD NEW COLUMNS AT THE END, whatever the JSON's own order, and don't rename
// or remove one: people's spreadsheets refer to columns by position.
// The route tests fail when a JSON field has no column (lib/apiCsv.testkit.ts).
export type CsvColumns = readonly string[];

// The one path that isn't a column of its own: "51.07,-1.79" becomes two,
// which is what mapping tools expect.
const LAT_LNG = "lat_lng";

export function csvHeader(columns: CsvColumns): string[] {
  return columns.flatMap((path) => (path === LAT_LNG ? ["latitude", "longitude"] : [path.replaceAll(".", "_")]));
}

function valueAt(item: SerialisableValue, path: string): SerialisableValue {
  let value = item;
  for (const key of path.split(".")) {
    if (!isPlainObject(value)) return null;
    value = (value as Record<string, SerialisableValue>)[key] ?? null;
  }
  return value;
}

function csvCells(item: SerialisableValue, columns: CsvColumns): SerialisableValue[] {
  return columns.flatMap((path) => {
    const value = valueAt(item, path);
    if (path === LAT_LNG) {
      const [lat = "", lng = ""] = typeof value === "string" ? value.split(",") : [];
      return [lat.trim(), lng.trim()];
    }
    // "2026-11-28 15:19:16": spreadsheets read this as a date, but not the
    // JSON's "2026-11-28T15:19:16.847".
    if (isDatetimeValue(value)) return [formatDjangoJsonDatetime(value.__datetime).slice(0, 19).replace("T", " ")];
    return [value];
  });
}

export function apiCsvResponse(items: SerialisableValue[], columns: CsvColumns, name: string, maxAgeSeconds: number): Response {
  const rows = items.map((item) => formatCsvRow(csvCells(item, columns)));
  return new Response(formatCsvRow(csvHeader(columns)) + rows.join(""), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}.csv"`,
      "Access-Control-Allow-Origin": "*",
      "Cache-Control": apiCacheControl(maxAgeSeconds),
    },
  });
}
