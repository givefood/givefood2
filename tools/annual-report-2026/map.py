"""Draws the 2026 annual report's hero map: the UK's outline with a dot for
every food bank (red), food bank location (yellow) and donation point (blue).
The colours, the order and the relative sizes are the ones the website's maps
use (layers in workers/site/assets/js/maps.js, /static/img/mapmarkers/).

Reads the public API 2 lists (no keys), so anyone can re-run it:

    python3 tools/annual-report-2026/map.py \
        workers/site/dist/static/static/img/ar/2026/map.svg

The coastline is Natural Earth's 1:10m countries (public domain), from the
world-atlas package. The projection is a transverse Mercator centred on 2
degrees west, like Ordnance Survey maps, so the UK has its familiar shape.

The SVG carries its own dark-mode outline (prefers-color-scheme works in
an SVG shown through <img>), and draws each layer of dots as one path of
zero-length round-capped strokes, which keeps ~8,600 dots near 100 KB.
"""

import json
import math
import sys
import urllib.request

API = "https://www.givefood.org.uk/api/2"
ATLAS = "https://cdn.jsdelivr.net/npm/world-atlas@2.0.2/countries-10m.json"
# ISO 3166 numeric: the UK, Isle of Man, Jersey and Guernsey.
COUNTRIES = {"826", "833", "832", "831"}
WIDTH = 600
PAD = 4
# Everything the API covers, Shetland to Jersey. Leaves out bad coordinates.
LAT_MIN, LAT_MAX = 49.0, 61.0
LNG_MIN, LNG_MAX = -8.7, 1.9
# Coastline detail too small to see, in SVG units.
MIN_STEP = 0.7
MIN_ISLAND = 5


def fetch(url):
    # The site's WAF turns away urllib's default User-Agent.
    req = urllib.request.Request(url, headers={"User-Agent": "givefood-annual-report/1.0"})
    with urllib.request.urlopen(req) as r:
        return json.load(r)


def project(lat, lng):
    """Spherical transverse Mercator, y pointing down."""
    lat, lng = math.radians(lat), math.radians(lng + 2)
    b = math.cos(lat) * math.sin(lng)
    return math.atanh(b), -math.atan2(math.tan(lat), math.cos(lng))


def coastline(atlas):
    """The outer ring of every island, as lists of (lat, lng)."""
    sx, sy = atlas["transform"]["scale"]
    tx, ty = atlas["transform"]["translate"]

    def arc(i):
        # TopoJSON: arcs are delta-encoded, and ~i means arc i backwards.
        x = y = 0
        points = []
        for dx, dy in atlas["arcs"][i if i >= 0 else ~i]:
            x, y = x + dx, y + dy
            points.append((y * sy + ty, x * sx + tx))
        return points if i >= 0 else points[::-1]

    rings = []
    for country in atlas["objects"]["countries"]["geometries"]:
        if country.get("id") not in COUNTRIES:
            continue
        polygons = country["arcs"] if country["type"] == "MultiPolygon" else [country["arcs"]]
        for polygon in polygons:
            ring = []
            for i in polygon[0]:
                ring.extend(arc(i))
            # Leaves out Rockall.
            if min(lng for _, lng in ring) > LNG_MIN:
                rings.append(ring)
    return rings


def main(out):
    foodbanks, locations = ([r["lat_lng"] for r in fetch(f"{API}/{path}/") if r.get("lat_lng")] for path in ("foodbanks", "locations"))
    donation_points = fetch(f"{API}/donationpoints/")["features"]
    rings = [[project(*p) for p in ring] for ring in coastline(fetch(ATLAS))]

    xs = [x for ring in rings for x, _ in ring]
    ys = [y for ring in rings for _, y in ring]
    scale = (WIDTH - 2 * PAD) / (max(xs) - min(xs))
    height = round((max(ys) - min(ys)) * scale + 2 * PAD)

    def place(point):
        return round((point[0] - min_x) * scale + PAD, 1), round((point[1] - min_y) * scale + PAD, 1)

    min_x, min_y = min(xs), min(ys)

    land = []
    for ring in rings:
        points = []
        for point in map(place, ring):
            if not points or math.dist(point, points[-1]) >= MIN_STEP:
                points.append(point)
        size = max(max(p[a] for p in points) - min(p[a] for p in points) for a in (0, 1))
        if size >= MIN_ISLAND:
            land.append("M" + "L".join(f"{x:g} {y:g}" for x, y in points) + "z")

    def dots(coords):
        unique = {
            place(project(lat, lng))
            for lat, lng in coords
            if LAT_MIN <= lat <= LAT_MAX and LNG_MIN <= lng <= LNG_MAX
        }
        return "".join(f"M{x:g} {y:g}h0" for x, y in sorted(unique)), len(unique)

    fb_path, fb_n = dots(tuple(map(float, s.split(","))) for s in foodbanks)
    loc_path, loc_n = dots(tuple(map(float, s.split(","))) for s in locations)
    dp_path, dp_n = dots(reversed(f["geometry"]["coordinates"][:2]) for f in donation_points)

    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {WIDTH} {height}" width="{WIDTH}" height="{height}">
<style>
.land{{stroke:#353740}}.dp{{stroke:#0087CF}}.loc{{stroke:#F7A724}}.fb{{stroke:#FF5050}}
@media (prefers-color-scheme:dark){{.land{{stroke:#A0A3AB}}}}
</style>
<path class="land" fill="none" stroke-width="1.4" stroke-linejoin="round" d="{"".join(land)}"/>
<path class="dp" fill="none" stroke-width="4.8" stroke-linecap="round" d="{dp_path}"/>
<path class="loc" fill="none" stroke-width="6.4" stroke-linecap="round" d="{loc_path}"/>
<path class="fb" fill="none" stroke-width="8" stroke-linecap="round" d="{fb_path}"/>
</svg>
"""
    with open(out, "w") as f:
        f.write(svg)
    print(f"{fb_n} food bank dots, {loc_n} location dots, {dp_n} donation point dots, {len(svg) // 1024} KB, {WIDTH}x{height}")


if __name__ == "__main__":
    main(sys.argv[1])
