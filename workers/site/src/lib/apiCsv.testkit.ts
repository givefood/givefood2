// Helpers for the `?format=csv` tests of gfapi2's list endpoints (lib/apiCsv.ts).

// An RFC 4180 reader, written separately from formatCsvRow so that the tests
// read the body the way a spreadsheet would.
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') cell += text[++i];
      else quoted = false;
    } else if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\r" && text[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else {
      cell += c;
    }
  }
  if (cell !== "" || row.length > 0) throw new Error("the CSV doesn't end with a line break");
  return rows;
}

// Each row as an object keyed by column name.
export function csvRecords(text: string): Record<string, string>[] {
  const [header, ...rows] = parseCsv(text);
  return rows.map((row) => {
    if (row.length !== header!.length) throw new Error(`a row has ${row.length} cells under ${header!.length} columns`);
    return Object.fromEntries(header!.map((name, i) => [name, row[i]!]));
  });
}

// The column names a JSON item's fields should have, sorted. Comparing these
// with the real header is what catches a field added to the JSON and not to
// the CSV.
export function expectedColumns(item: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(item)
    .flatMap(([key, value]) => {
      if (prefix === "" && key === "lat_lng") return ["latitude", "longitude"];
      const name = prefix + key;
      if (value !== null && typeof value === "object") return expectedColumns(value as Record<string, unknown>, `${name}_`);
      return [name];
    })
    .sort();
}
