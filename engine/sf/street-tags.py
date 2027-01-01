"""What sf/marks.ts needs of San Francisco's streets (#450) that the city run's street graphs do not keep, from the
same retained OSM observations (bay/street_sources.py): the rails set in the streets, and which roads are the city's
grid, which other streets have marked lanes, and which are out of the street (a tunnel or a bridge).

    ~/.village/engine/bay/venv/bin/python -I engine/sf/street-tags.py [--inputs DIR] [--out engine/sf/street-tags.json] [--apart-from FILE]

The city run's graphs keep a road's way, name and lanes but not its highway class or whether it is a tunnel or a
bridge (the pilot's six squares do), so no centre line could be drawn: `grid` lists the ways of primary, secondary
and tertiary roads and their links, `apart` those in a tunnel, on a bridge or under the ground. The observations the
city run retained have no tunnel, bridge or layer tags at all, so `apart` is asked of Overpass, once: without it the
Muni Metro's subway under Market Street and through Twin Peaks would be rails on the streets over it. `--apart-from`
takes `apart` from an earlier street-tags.json instead of asking again.

`marked` lists the two-way residential and unclassified streets whose lanes OSM counts (`lanes` 2 or more, or
`lanes:forward` / `lanes:backward`): OSM counts the lanes a street's paint marks, so these have a centre line, and the
graph cannot tell them from the streets nobody counted (it guesses one lane each way for both). Chestnut Street
(way 48211062, `lanes=2`) has its broken yellow line in Mapillary's pictures; Larkin Street north of Broadway (no
`lanes`) has none (#704). Service roads (alleys, driveways) are left out.

The street graph (bay/street_graph.py) keeps only the cable cars' 1067 mm ways as tracks, so the streetcars' 1435 mm
rails (the F and E on the Embarcadero and Market, the J, K, L, M, N and T where they run in the street) were never
drawn. Kept: railway tram, light_rail or cable_car with a gauge of 1067 or 1435, not in a tunnel, not on a bridge and
not below the ground (layer under 0): the Muni Metro's subway is out of sight. Ways that come in several squares'
observations are kept once. Surface transit boarding islands (`railway=platform` or `public_transport=platform` closed
polygons within 5.5 m of surface tracks, outside tunnels/bridges/negative layers) are extracted into `platforms` with
their oriented polygon ring, vertical rise (20 cm boarding island, 40 cm ADA mini-high ramp), track-side boarding edges
(`boards`), and carriageway-side guardrail edges (`guards`, excluding double-sided center islands and sidewalk bulb-outs).
The file: {"tracks": [{"id", "gauge", "line": [[x, z], ...]}], "grid": [way ids], "marked": [way ids], "apart": [way ids],
"platforms": [{"id", "rise", "poly": [[x, z], ...], "boards": [[ax, az, bx, bz], ...], "guards": [[ax, az, bx, bz], ...]}]},
cells of 10 cm.
"""

import argparse
import gzip
import json
import math
import time
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from pyproj import Transformer
from shapely.geometry import LineString, Point, Polygon
from shapely.ops import unary_union
from shapely.strtree import STRtree

PROJECT = Transformer.from_crs(4326, 26910, always_xy=True)
INPUTS = Path.home() / ".village/engine/bay/sf-450-city/inputs"
GRID = {"primary", "secondary", "tertiary", "primary_link", "secondary_link", "tertiary_link"}
STREET = {"residential", "unclassified"}
DRIVE = set(
    "motorway trunk primary secondary tertiary unclassified residential living_street service "
    "motorway_link trunk_link primary_link secondary_link tertiary_link".split()
)


def _signed_area2(ring):
    return sum(x0 * z1 - x1 * z0 for (x0, z0), (x1, z1) in zip(ring, ring[1:]))


def _is_underground(tags):
    if tags.get("tunnel", "no") != "no":
        return True
    layer = str(tags.get("layer", "0")).strip()
    return layer.startswith("-") and layer[1:].isdigit()


def extract_platforms(platform_ways, nodes, tracks, road_lines):
    """Build surface transit boarding islands from retained OSM platform polygons near surface tracks."""
    if not platform_ways or not tracks:
        return []
    rails = unary_union([LineString(t["line"]) for t in tracks])
    road_tree = STRtree(road_lines) if road_lines else None
    out = []
    for wid, (tags, nids) in sorted(platform_ways.items(), key=lambda kv: int(kv[0])):
        pts = [cells(*nodes[n][:2]) for n in nids]
        pts = [p for k, p in enumerate(pts) if k == 0 or p != pts[k - 1]]
        if len(pts) < 4 or pts[0] != pts[-1]:
            continue
        poly = Polygon(pts)
        if not poly.is_valid or poly.area < 100 or poly.distance(rails) > 55:
            continue
        if _signed_area2(pts) < 0:
            pts = list(reversed(pts))
        rect = list(poly.minimum_rotated_rectangle.exterior.coords)
        length = max(math.dist(rect[0], rect[1]), math.dist(rect[1], rect[2]))
        mini = poly.area < 800 and length < 50
        rise = 4 if mini else 2
        boards, guards = [], []
        min_edge = 12.0 if mini else 35.0
        for (x0, z0), (x1, z1) in zip(pts, pts[1:]):
            elen = math.hypot(x1 - x0, z1 - z0)
            if elen < min_edge:
                continue
            # Outward unit normal = RIGHT of (a -> b) when signed_area2 > 0 in (x east, z south).
            nx, nz = (z1 - z0) / elen, -(x1 - x0) / elen
            mx, mz = (x0 + x1) * 0.5, (z0 + z1) * 0.5
            d_mid = Point(mx, mz).distance(rails)
            d_out = Point(mx + nx * 12.0, mz + nz * 12.0).distance(rails)
            if d_mid <= 28.0 and d_out < d_mid - 4.0:
                boards.append([round(x0), round(z0), round(x1), round(z1)])
            elif elen >= (14.0 if mini else 50.0) and d_out > 22.0:
                probe = Point(mx + nx * 25.0, mz + nz * 25.0)
                faces_road = mini or (road_tree is not None and probe.distance(road_lines[road_tree.nearest(probe)]) <= 65.0)
                if faces_road:
                    guards.append([round(x0 - nx), round(z0 - nz), round(x1 - nx), round(z1 - nz)])
        ring = [[round(x), round(z)] for x, z in pts[:-1]]
        if len(ring) < 3 or len(ring) > 64:
            continue
        out.append({"id": int(wid), "rise": rise, "poly": ring, "boards": boards[:4], "guards": guards[:4]})
    return out


def marked_lanes(tags):
    """A two-way residential or unclassified street whose lanes OSM counts: its lanes are marked."""
    if tags.get("highway") not in STREET or tags.get("oneway", "no") in ("yes", "true", "1", "-1"):
        return False
    total = tags.get("lanes", "")
    return (total.isdigit() and int(total) >= 2) or "lanes:forward" in tags or "lanes:backward" in tags


def cells(lon, lat):
    e, n = PROJECT.transform(lon, lat)
    return [round((e - 500000) * 10), round((4250000 - n) * 10)]


def apart_ways():
    """Every way of a road or a railway in the city that is in a tunnel, on a bridge or below the ground (Overpass)."""
    query = (
        '[out:json][timeout:120];(way["highway"]["tunnel"](37.70,-122.52,37.83,-122.35);way["highway"]["bridge"](37.70,-122.52,37.83,-122.35);'
        'way["railway"]["tunnel"](37.70,-122.52,37.83,-122.35);way["railway"]["bridge"](37.70,-122.52,37.83,-122.35);'
        'way["railway"]["layer"](37.70,-122.52,37.83,-122.35);way["railway"="subway"](37.70,-122.52,37.83,-122.35););out tags;'
    )
    for tries, host in enumerate(["overpass-api.de", "overpass.private.coffee", "overpass-api.de"]):
        try:
            request = Request(f"https://{host}/api/interpreter", data=urlencode({"data": query}).encode(), headers={"User-Agent": "village-engine"})
            with urlopen(request, timeout=180) as answer:
                elements = json.load(answer)["elements"]
            break
        except OSError as e:
            print(f"  Overpass at {host}: {e}")
            time.sleep(10 * (tries + 1))
    else:
        raise SystemExit("Overpass did not answer")
    out = set()
    for e in elements:
        t = e.get("tags", {})
        layer = t.get("layer", "0")
        under = layer.lstrip("-").isdigit() and int(layer) < 0
        if t.get("tunnel", "no") not in ("no",) or t.get("bridge", "no") not in ("no",) or under or t.get("railway") == "subway":
            out.add(e["id"])
    return out


def main():
    cli = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    cli.add_argument("--inputs", type=Path, default=INPUTS)
    cli.add_argument("--out", type=Path, default=Path(__file__).parent / "street-tags.json")
    cli.add_argument("--apart-from", type=Path, help="take `apart` from this street-tags.json, not from Overpass")
    a = cli.parse_args()
    apart = set(json.loads(a.apart_from.read_text())["apart"]) if a.apart_from else apart_ways()
    ways, platform_ways, road_ways, nodes, grid, marked = {}, {}, {}, {}, set(), set()
    squares = sorted(p for p in a.inputs.glob("*_*.json.gz") if p.name.count(".") == 4)
    for path in squares:
        with gzip.open(path) as stream:
            obs = json.load(stream)
        for i, w in obs["ways"].items():
            t = w["tags"]
            if t.get("highway") in GRID:
                grid.add(int(i))
            if marked_lanes(t):
                marked.add(int(i))
            if (
                i not in road_ways
                and t.get("highway") in DRIVE
                and int(i) not in apart
                and not _is_underground(t)
                and len(w["nodes"]) >= 2
                and all(str(n) in obs["nodes"] for n in w["nodes"])
            ):
                road_ways[i] = LineString([cells(*obs["nodes"][str(n)][:2]) for n in w["nodes"]])
            if (
                (t.get("railway") == "platform" or t.get("public_transport") == "platform")
                and i not in platform_ways
                and int(i) not in apart
                and not _is_underground(t)
                and not t.get("service")
                and len(w["nodes"]) >= 4
                and w["nodes"][0] == w["nodes"][-1]
                and all(str(n) in obs["nodes"] for n in w["nodes"])
            ):
                platform_ways[i] = (t, w["nodes"])
                for n in w["nodes"]:
                    nodes[n] = obs["nodes"][str(n)]
            if t.get("railway") not in ("tram", "light_rail", "cable_car") or t.get("gauge") not in ("1067", "1435"):
                continue
            if int(i) in apart:
                continue
            if i in ways:
                continue
            if not all(str(n) in obs["nodes"] for n in w["nodes"]):
                continue
            ways[i] = (int(t["gauge"]), w["nodes"])
            for n in w["nodes"]:
                nodes[n] = obs["nodes"][str(n)]
    tracks = []
    for i, (gauge, ids) in sorted(ways.items(), key=lambda kv: int(kv[0])):
        line = [cells(*nodes[n][:2]) for n in ids]
        line = [p for k, p in enumerate(line) if k == 0 or p != line[k - 1]]
        if len(line) >= 2:
            tracks.append({"id": int(i), "gauge": gauge, "line": line})
    platforms = extract_platforms(platform_ways, nodes, tracks, list(road_ways.values()))
    a.out.write_text(
        json.dumps(
            {
                "tracks": tracks,
                "grid": sorted(grid),
                "marked": sorted(marked),
                "apart": sorted(apart),
                "platforms": platforms,
            },
            separators=(",", ":"),
        )
    )
    by = {g: sum(1 for t in tracks if t["gauge"] == g) for g in (1067, 1435)}
    print(f"  {len(squares)} squares: {len(tracks)} ways of track ({by[1067]} cable car, {by[1435]} streetcar), {len(platforms)} platforms, {len(grid)} of the grid, {len(marked)} marked, {len(apart)} apart; {a.out.stat().st_size} bytes")


if __name__ == "__main__":
    main()
