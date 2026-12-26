import { describe, expect, it } from "vitest";
import { apiCsvResponse, csvHeader } from "./apiCsv";
import { csvRecords, parseCsv } from "./apiCsv.testkit";
import { SECONDS_IN_WEEK } from "./apiResponse";

// lib/apiCsv.ts, `?format=csv` on gfapi2's lists. Each route's own test file
// pins its columns and rows; this covers what they share.

const text = (items: Parameters<typeof apiCsvResponse>[0], columns: string[]) => apiCsvResponse(items, columns, "things", 60).text();

describe("apiCsvResponse", () => {
  it("sends a UTF-8 CSV download, readable cross-origin, with the API's usual caching", () => {
    const res = apiCsvResponse([], ["name"], "donationpoints", SECONDS_IN_WEEK);

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="donationpoints.csv"');
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=300, s-maxage=604800");
  });

  it("sends only the header for an empty list", async () => {
    expect(await text([], ["name", "lat_lng", "urls.self"])).toBe("name,latitude,longitude,urls_self\r\n");
  });

  it("names nested columns after their path and splits lat_lng", () => {
    expect(csvHeader(["id", "lat_lng", "politics.urls.self"])).toEqual(["id", "latitude", "longitude", "politics_urls_self"]);
  });

  // The order is the column list's, whatever order the object's keys are in,
  // so a field added in the middle of the JSON can't move anyone's columns.
  it("follows the column list's order and leaves out fields it doesn't name", async () => {
    expect(await text([{ extra: "x", b: "2", a: "1" }], ["a", "b"])).toBe("a,b\r\n1,2\r\n");
  });

  it("keeps the coordinates as stored, digits and all", async () => {
    expect(await text([{ lat_lng: "51.500,-0.00001" }, { lat_lng: "51.5, -1.2" }], ["lat_lng"])).toBe(
      "latitude,longitude\r\n51.500,-0.00001\r\n51.5,-1.2\r\n",
    );
  });

  it("keeps every row the same width when a value or its parent is missing", async () => {
    const body = await text([{ a: null, lat_lng: null, politics: null }, {}], ["a", "lat_lng", "politics.mp"]);

    expect(parseCsv(body)).toEqual([
      ["a", "latitude", "longitude", "politics_mp"],
      ["", "", "", ""],
      ["", "", "", ""],
    ]);
  });

  it("quotes commas, quotes and line breaks so they stay in one cell", async () => {
    const value = 'Tinned "tomatoes", chopped\nUHT milk\r\nCrème fraîche';

    expect(csvRecords(await text([{ needs: value, next: "after" }], ["needs", "next"]))).toEqual([{ needs: value, next: "after" }]);
  });

  // Both shapes the database has held: Django's, and toISOString()'s.
  it("writes date-times to the second, in the form spreadsheets read as dates", async () => {
    const items = ["2020-01-24 16:30:23.173268", "2026-09-05T08:00:00.000Z", "2026-09-04 10:00:00"].map((raw) => ({
      found: { __datetime: raw },
    }));

    expect(csvRecords(await text(items, ["found"])).map((r) => r.found)).toEqual([
      "2020-01-24 16:30:23",
      "2026-09-05 08:00:00",
      "2026-09-04 10:00:00",
    ]);
  });
});
