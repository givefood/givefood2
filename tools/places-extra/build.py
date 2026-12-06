"""Builds places-extra.sql: city districts and Northern Ireland towns for D1's
`place` table, which /aac/ (the site's place search box) and the MCP server's
`near` argument read.

WHY. `place` came from Django's givefood_place: Great Britain's towns, villages
and named features (woods, plantations), with Gemini-estimated populations.
It has no districts inside cities and only one row for Northern Ireland
(Belfast). So "Peckham", "Headingley", "Gorbals", "Splott", "Newry" and
"Derry" found nothing, and "Brixton" meant Brixton, Devon -- the MCP server
then answered "food banks in Brixton" with Plympton Foodbank.

WHAT IT ADDS.
  GB   Every "Suburban Area" and "Other Settlement" in OS Open Names
       (Ordnance Survey, OGL): Peckham, Brixton, Clapham, Bow. Its
       population is estimated from UKCEH's Census 2021 1 km population grid
       (OGL): the people in the ellipse inside the district's OS bounding
       box, counting each grid square by the share of it inside the box.
  NI   OSNI's gazetteer place names (OGL), plus every NISRA Settlement 2015
       in bands A-G (towns of about 1,000 people or more) that the
       gazetteer doesn't name. Populations are NISRA's Census 2021 counts
       by settlement (CT0118, OGL) where the name matches, otherwise the
       grid estimate within 1 km. Settlement points are the centroid of the
       settlement's Small Areas (NISRA's own allocation).

HOW IT IS APPLIED. The SQL is idempotent: it removes every row it added
before (ids from EXTRA_ID_BASE up, from `place` and from `place_fts`), then
inserts afresh. A row is skipped where `place` already has a place of the
same name within about 3 km ("Hackney", "Belfast"). Apply it with
    npx wrangler d1 execute givefood --remote --file tools/places-extra/places-extra.sql
and re-run after a new OS Open Names release if wanted.

Usage: pip install -r tools/places-extra/requirements.txt
       python3 tools/places-extra/build.py            # downloads to .cache/
"""

import collections
import csv
import glob
import io
import json
import os
import re
import sys
import unicodedata
import urllib.request
import zipfile

import openpyxl
import rasterio
import shapefile
import xlrd
from pyproj import Transformer
from rasterio.windows import Window

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.path.join(HERE, ".cache")
OUT_SQL = os.path.join(HERE, "places-extra.sql")
OUT_CSV = os.path.join(HERE, "places-extra.csv")

# Rows this tool owns: id and gbpnid both start here, far above givefood_place's
# own ids (344,760) and GBPN ids (325,626), so they can be found and replaced.
EXTRA_ID_BASE = 1_000_000

SOURCES = {
    "os_open_names": "https://api.os.uk/downloads/v1/products/OpenNames/downloads?area=GB&format=CSV&redirect",
    "ukceh_grid": "https://data-package.ceh.ac.uk/data/7beefde9-c520-4ddf-897a-0167e8918595.zip",
    "nisra_ct0118": "https://www.nisra.gov.uk/system/files/statistics/census-2021-commissioned-table-ct0118.xlsx",
    "nisra_settlement15": "https://www.nisra.gov.uk/files/nisra/publications/Settlement15-lookup.xls",
    "nisra_sa2011": "https://www.nisra.gov.uk/files/nisra/publications/SA2011_Esri_Shapefile_0.zip",
    "nisra_sa_lgd": "https://www.nisra.gov.uk/files/nisra/publications/11DC_Lookup_1_0.xls",
    # OSNI Open Data - Gazetteer - Place Names, as published on ArcGIS Online
    # by Land & Property Services (Valuations NI), which runs OSNI.
    "osni_gazetteer": "https://services-eu1.arcgis.com/TmVa9ArlzMkHKkzk/arcgis/rest/services/"
    "OSNI_Open_Data_Gazetteer_Place_Names/FeatureServer/0/query"
    "?where=1%3D1&outFields=PLACENAME,X,Y&returnGeometry=false&resultRecordCount=2000&f=json",
}

# D1's county vocabulary is givefood_place's: council areas, English names.
# OS Open Names names a few differently.
COUNTY_RENAMES = {
    "Aberdeen City": "City of Aberdeen",
    "Dundee City": "City of Dundee",
    "Glasgow City": "City of Glasgow",
    "Scottish Borders": "The Scottish Borders",
    "the Vale of Glamorgan": "The Vale of Glamorgan",
    "St. Helens": "St Helens",
    "The City of Brighton and Hove": "Brighton and Hove",
    "City and County of the City of London": "City of London",
    "City of Westminster": "Westminster",
}

ELLIPSE = 3.141592653589793 / 4

# OS Open Names files Peckham and Brixton as "Suburban Area" but Clapham,
# Bow and Camden Town as "Other Settlement" (which elsewhere is mostly a
# rural hamlet: harmless here, as its population comes out small).
DISTRICT_TYPES = {"Suburban Area", "Other Settlement"}

BNG_TO_WGS84 = Transformer.from_crs("EPSG:27700", "EPSG:4326", always_xy=True)
IRISH_TO_WGS84 = Transformer.from_crs("EPSG:29902", "EPSG:4326", always_xy=True)
IRISH_TO_BNG = Transformer.from_crs("EPSG:29902", "EPSG:27700", always_xy=True)


def fetch(key, filename):
    os.makedirs(CACHE, exist_ok=True)
    path = os.path.join(CACHE, filename)
    if not os.path.exists(path):
        print("downloading", key, file=sys.stderr)
        req = urllib.request.Request(SOURCES[key], headers={"User-Agent": "givefood-places-extra"})
        with urllib.request.urlopen(req) as res, open(path + ".part", "wb") as f:
            while chunk := res.read(1 << 20):
                f.write(chunk)
        os.rename(path + ".part", path)
    return path


def extract(zip_path, dirname):
    target = os.path.join(CACHE, dirname)
    if not os.path.isdir(target):
        with zipfile.ZipFile(zip_path) as z:
            z.extractall(target)
    return target


# Django's slugify(), as givefood_place's name_slug/county_slug used.
def slugify(value):
    value = unicodedata.normalize("NFKD", value).encode("ascii", "ignore").decode("ascii")
    value = re.sub(r"[^\w\s-]", "", value.lower())
    return re.sub(r"[-\s]+", "-", value).strip("-_")


# Postgres upper(), which name_upper must match: per character, so "ß" stays
# one character rather than Python's "SS".
def pg_upper(value):
    return "".join(c.upper() if len(c.upper()) == 1 else c for c in value)


SMALL_WORDS = {"and", "of", "the", "on", "upon", "in", "by"}


def title_case(upper_name):
    words = upper_name.lower().split(" ")
    out = []
    for i, word in enumerate(words):
        if i > 0 and word in SMALL_WORDS:
            out.append(word)
        else:
            out.append("-".join(part[:1].upper() + part[1:] for part in word.split("-")))
    return " ".join(out)


class Grid:
    """UKCEH 1 km residential population grid, British National Grid."""

    def __init__(self):
        root = extract(fetch("ukceh_grid", "ukceh_grid.zip"), "ukceh_grid")
        self.src = rasterio.open(glob.glob(os.path.join(root, "**", "*.tif"), recursive=True)[0])
        self.data = self.src.read(1)
        nodata = self.src.nodata
        self.data[(self.data != self.data) | (self.data == nodata)] = 0
        t = self.src.transform
        self.x0, self.y0, self.res = t.c, t.f, t.a

    def box(self, xmin, ymin, xmax, ymax):
        """People in a BNG rectangle, each square weighted by its overlap."""
        total = 0.0
        c0 = int((xmin - self.x0) // self.res)
        c1 = int((xmax - self.x0) // self.res)
        r0 = int((self.y0 - ymax) // self.res)
        r1 = int((self.y0 - ymin) // self.res)
        for r in range(max(r0, 0), min(r1, self.data.shape[0] - 1) + 1):
            top = self.y0 - r * self.res
            dy = min(top, ymax) - max(top - self.res, ymin)
            if dy <= 0:
                continue
            for c in range(max(c0, 0), min(c1, self.data.shape[1] - 1) + 1):
                left = self.x0 + c * self.res
                dx = min(left + self.res, xmax) - max(left, xmin)
                if dx > 0:
                    total += float(self.data[r, c]) * (dx * dy) / (self.res * self.res)
        return total

    def around(self, x, y, half=1000):
        return self.box(x - half, y - half, x + half, y + half)


def os_county(row):
    county, district = row["COUNTY_UNITARY"], row["DISTRICT_BOROUGH"]
    name = district if (not county or county == "Greater London") else county
    if " - " in name:  # "Caerdydd - Cardiff": the English name is second
        name = name.split(" - ", 1)[1]
    if name in COUNTY_RENAMES:
        return COUNTY_RENAMES[name]
    if name.startswith("City of ") and name not in ("City of Edinburgh", "City of London"):
        return name[len("City of "):]
    return name


def gb_suburbs(grid):
    root = extract(fetch("os_open_names", "opname_csv_gb.zip"), "opname_csv_gb")
    header = open(glob.glob(os.path.join(root, "Doc", "*Header*"))[0], encoding="utf-8-sig").read().strip().split(",")
    rows = []
    for path in sorted(glob.glob(os.path.join(root, "Data", "*.csv"))):
        for values in csv.reader(open(path, encoding="utf-8")):
            r = dict(zip(header, values))
            if r["TYPE"] != "populatedPlace" or r["LOCAL_TYPE"] not in DISTRICT_TYPES:
                continue
            x, y = float(r["GEOMETRY_X"]), float(r["GEOMETRY_Y"])
            lng, lat = BNG_TO_WGS84.transform(x, y)
            # The box overlaps its neighbours, so count the ellipse inside it
            # (pi/4 of the box): Brixton comes to about 100,000, Splott 12,000.
            pop = ELLIPSE * grid.box(float(r["MBR_XMIN"]), float(r["MBR_YMIN"]), float(r["MBR_XMAX"]), float(r["MBR_YMAX"]))
            county = os_county(r)
            for name in (r["NAME1"], r["NAME2"]):
                if name:
                    rows.append({"name": name, "county": county, "lat": lat, "lng": lng,
                                 "population": int(round(pop)), "source": "os:" + r["ID"]})
    return rows


def ni_places(grid):
    # Small Areas: polygon centroids (Irish Grid) and their council.
    sa_dir = extract(fetch("nisra_sa2011", "SA2011_shp.zip"), "SA2011_shp")
    sf = shapefile.Reader(glob.glob(os.path.join(sa_dir, "**", "SA2011.shp"), recursive=True)[0])
    sa_shapes = {}
    for sr in sf.iterShapeRecords():
        sa_shapes[sr.record["SA2011"]] = sr.shape
    lgd_book = xlrd.open_workbook(fetch("nisra_sa_lgd", "11DC_Lookup.xls")).sheet_by_name("SA2011_2_LGD2014")
    sa_lgd = {lgd_book.cell_value(i, 0): lgd_book.cell_value(i, 2) for i in range(1, lgd_book.nrows)}

    def lgd_at(x, y):
        best = None
        for sa, shape in sa_shapes.items():
            xmin, ymin, xmax, ymax = shape.bbox
            if xmin <= x <= xmax and ymin <= y <= ymax and point_in_shape(x, y, shape):
                return sa_lgd.get(sa)
            cx, cy = (xmin + xmax) / 2, (ymin + ymax) / 2
            d = (cx - x) ** 2 + (cy - y) ** 2
            if best is None or d < best[0]:
                best = (d, sa)
        return sa_lgd.get(best[1])

    # Settlements: Census 2021 population (summed over councils where one
    # spans two) and the Small Areas NISRA allocates to each.
    ct = openpyxl.load_workbook(fetch("nisra_ct0118", "ct0118.xlsx"), read_only=True)["CT0118"]
    settlements = {}
    for row in ct.iter_rows(values_only=True):
        if not row or not isinstance(row[1], str) or not row[1].startswith("N11"):
            continue
        name, code, band, lgd, _lgdcode, count = row[:6]
        s = settlements.setdefault(code, {"code": code, "name": name, "band": band, "pop": 0, "lgds": collections.Counter()})
        if isinstance(count, (int, float)):
            s["pop"] += int(count)
            s["lgds"][lgd] += int(count)
    alloc = xlrd.open_workbook(fetch("nisra_settlement15", "Settlement15-lookup.xls")).sheet_by_name("Allocation")
    members = collections.defaultdict(list)
    for i in range(4, alloc.nrows):
        values = alloc.row_values(i)
        if values[3] and values[3] != "-":
            members[values[3]].append(values[0])
    for code, s in settlements.items():
        pts = [shape_centroid(sa_shapes[sa]) for sa in members.get(code, []) if sa in sa_shapes]
        s["xy"] = (sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts)) if pts else None

    def plain(name):
        name = re.sub(r"\s*\(.*\)$", "", name)
        name = re.sub(r"\s+including\s+.*$", "", name, flags=re.I)
        name = re.sub(r"^METROPOLITAN\s+", "", name)
        return re.sub(r"\s+(CITY|TOWN|URBAN AREA)$", "", name)

    def keys(name):
        """Plain names a NISRA settlement goes by: "WARRENPOINT / BURREN"
        is Warrenpoint and Burren, "LISBURN CITY" is Lisburn."""
        return [k.strip() for k in re.split(r"\s*/\s*|\s+AND\s+", plain(name)) if k.strip()]

    by_key = collections.defaultdict(list)
    for s in settlements.values():
        # The gazetteer writes "KELLS / CONNOR" as "KELLS CONNOR".
        for k in set(keys(s["name"]) + [re.sub(r"\s*/\s*", " ", plain(s["name"]))]):
            by_key[k].append(s)
    by_key["LONDONDERRY"] = by_key["DERRY"]

    rows, used = [], set()
    gaz = json.load(open(fetch("osni_gazetteer", "osni_gazetteer.json")))
    for feature in gaz["features"]:
        a = feature["attributes"]
        raw = a["PLACENAME"].strip().strip('"')
        x, y = float(a["X"]), float(a["Y"])
        lgd = lgd_at(x, y)
        match = None
        for s in by_key.get(raw, []):
            near = s["xy"] is None or (s["xy"][0] - x) ** 2 + (s["xy"][1] - y) ** 2 < 5000 ** 2
            if s["pop"] and near and (s["xy"] is not None or lgd in s["lgds"]):
                match = s
                break
        if match:
            used.add(match["code"])
            pop, source = match["pop"], "nisra:" + match["code"]
        else:
            pop, source = int(round(grid.around(*IRISH_TO_BNG.transform(x, y)))), "osni-grid"
        lng, lat = IRISH_TO_WGS84.transform(x, y)
        rows.append({"name": title_case(raw), "county": lgd, "lat": lat, "lng": lng,
                     "population": pop, "source": "osni:" + source})

    # The gazetteer says Londonderry; most people say Derry.
    for r in list(rows):
        if r["name"] == "Londonderry" and r["source"].startswith("osni:nisra:"):
            rows.append(dict(r, name="Derry"))

    # Towns the gazetteer doesn't name (Culmore, Strathfoyle, Castlereagh...),
    # unless they'd repeat a name it does: METROPOLITAN LISBURN is the Belfast
    # side of Lisburn's council (Dunmurry, Poleglass), not a second Lisburn.
    named = {r["name"] for r in rows}
    for s in settlements.values():
        if s["code"] in used or s["band"] not in "ABCDEFG" or not s["xy"] or not s["pop"]:
            continue
        lng, lat = IRISH_TO_WGS84.transform(*s["xy"])
        lgd = s["lgds"].most_common(1)[0][0]
        for k in keys(s["name"]):
            if title_case(k) not in named:
                rows.append({"name": title_case(k), "county": lgd, "lat": lat, "lng": lng,
                             "population": s["pop"], "source": "nisra:" + s["code"]})
    return rows


def shape_centroid(shape):
    """Area-weighted centroid of a (multi-part) polygon."""
    pts, parts = shape.points, list(shape.parts) + [len(shape.points)]
    a_sum = cx = cy = 0.0
    for p in range(len(parts) - 1):
        ring = pts[parts[p]:parts[p + 1]]
        for (x0, y0), (x1, y1) in zip(ring, ring[1:] + ring[:1]):
            cross = x0 * y1 - x1 * y0
            a_sum += cross
            cx += (x0 + x1) * cross
            cy += (y0 + y1) * cross
    if a_sum == 0:
        xmin, ymin, xmax, ymax = shape.bbox
        return ((xmin + xmax) / 2, (ymin + ymax) / 2)
    return (cx / (3 * a_sum), cy / (3 * a_sum))


def point_in_shape(x, y, shape):
    pts, parts = shape.points, list(shape.parts) + [len(shape.points)]
    inside = False
    for p in range(len(parts) - 1):
        ring = pts[parts[p]:parts[p + 1]]
        for (x0, y0), (x1, y1) in zip(ring, ring[1:] + ring[:1]):
            if (y0 > y) != (y1 > y) and x < (x1 - x0) * (y - y0) / (y1 - y0) + x0:
                inside = not inside
    return inside


def sql_str(value):
    return "'" + value.replace("'", "''") + "'"


def main():
    grid = Grid()
    rows = gb_suburbs(grid) + ni_places(grid)
    with open(OUT_CSV, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["id", "name", "county", "lat_lng", "population", "source"])
        for i, r in enumerate(rows):
            w.writerow([EXTRA_ID_BASE + i + 1, r["name"], r["county"], f"{r['lat']:.9f},{r['lng']:.9f}", r["population"], r["source"]])

    # A place of the same name within ~3 km (0.03 deg lat, 0.05 deg lng)
    # already in givefood_place's own rows means this one is already there.
    duplicate = (
        "EXISTS (SELECT 1 FROM place p WHERE p.id < {base} AND p.name_upper = v.column4 "
        "AND abs(CAST(substr(p.lat_lng, 1, instr(p.lat_lng, ',') - 1) AS REAL) - v.lat) < 0.03 "
        "AND abs(CAST(substr(p.lat_lng, instr(p.lat_lng, ',') + 1) AS REAL) - v.lng) < 0.05)"
    ).format(base=EXTRA_ID_BASE)
    with open(OUT_SQL, "w", encoding="utf-8") as f:
        f.write("-- Generated by tools/places-extra/build.py. Do not edit by hand.\n")
        f.write("-- Contains OS data (c) Crown copyright and database right 2026; Contains OSNI and NISRA data (c) Crown copyright;\n")
        f.write("-- UKCEH UK gridded population 2021 (Carnell, Tomlinson & Reis, 2025). All under the Open Government Licence v3.0.\n")
        f.write(f"INSERT INTO place_fts(place_fts, rowid, name_upper) SELECT 'delete', id, name_upper FROM place WHERE id > {EXTRA_ID_BASE};\n")
        f.write(f"DELETE FROM place WHERE id > {EXTRA_ID_BASE};\n")
        for start in range(0, len(rows), 400):
            chunk = rows[start:start + 400]
            values = []
            for i, r in enumerate(chunk, start + 1):
                rid = EXTRA_ID_BASE + i
                values.append("({},{},{},{},{},{},{},{},{},{},{})".format(
                    rid, rid, sql_str(r["name"]), sql_str(pg_upper(r["name"])),
                    sql_str(f"{r['lat']:.9f},{r['lng']:.9f}"), sql_str(r["county"]),
                    sql_str(slugify(r["county"])), sql_str(slugify(r["name"])), r["population"],
                    f"{r['lat']:.9f}", f"{r['lng']:.9f}"))
            f.write(
                "INSERT INTO place (id, gbpnid, name, name_upper, lat_lng, county, county_slug, name_slug, population) "
                "SELECT column1, column2, column3, column4, column5, column6, column7, column8, column9 FROM ("
                "SELECT *, column10 AS lat, column11 AS lng FROM (VALUES " + ",".join(values) + ")) v "
                f"WHERE NOT {duplicate};\n"
            )
        f.write(f"INSERT INTO place_fts(rowid, name_upper) SELECT id, name_upper FROM place WHERE id > {EXTRA_ID_BASE};\n")
    print(f"{len(rows)} rows -> {OUT_SQL}", file=sys.stderr)


if __name__ == "__main__":
    main()
