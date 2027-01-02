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
(`boards`), and carriageway-side guardrail edges (`guards`, excluding double-sided center islands, sidewalk bulb-outs,
and mapped crosswalk gaps). Polygons are trimmed cleanly outside active rail gauge (`>= 9.0` cells from track
centerlines) and open surface traffic lane swept corridors (`>= 14.5` cells from release traffic lane centerlines,
including `railShiftFor` offsets), dropping any polygon bisected below `0.8 m` width or `1.0 m²` area so traffic
never clips or jams on a boarding island.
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
from shapely.geometry import LineString, MultiLineString, MultiPolygon, Point, Polygon
from shapely.ops import unary_union
from shapely.strtree import STRtree

PROJECT = Transformer.from_crs(4326, 26910, always_xy=True)
INPUTS = Path.home() / ".village/engine/bay/sf-450-city/inputs"
PILOT_CURRENT = Path(__file__).parent / "pilot/current.json"
RELEASE_ROOT = Path.home() / ".village/engine/bay/450-city-paint/sf/releases"
GRID = {"primary", "secondary", "tertiary", "primary_link", "secondary_link", "tertiary_link"}
STREET = {"residential", "unclassified"}
DRIVE = set(
    "motorway trunk primary secondary tertiary unclassified residential living_street service "
    "motorway_link trunk_link primary_link secondary_link tertiary_link".split()
)
LANE_CELLS = 32.0
RAIL_CLEAR = 28.0
RAIL_TRIM_CELLS = 9.0
LANE_TRIM_CELLS = 14.5
CROSSWALK_GUARD_GAP_CELLS = 15.0


def _signed_area2(ring):
    return sum(x0 * z1 - x1 * z0 for (x0, z0), (x1, z1) in zip(ring, ring[1:]))


def _is_underground(tags):
    if tags.get("tunnel", "no") != "no":
        return True
    layer = str(tags.get("layer", "0")).strip()
    return layer.startswith("-") and layer[1:].isdigit()


def _default_release_dir():
    if not PILOT_CURRENT.exists():
        return None
    rel = json.loads(PILOT_CURRENT.read_text()).get("release")
    if not rel:
        return None
    path = RELEASE_ROOT / rel
    return path if path.is_dir() else None


def _lane_offset(lanes, flags, lane, rail_shift):
    base = (lane - (lanes - 1) / 2.0) * LANE_CELLS if (flags & 1) else (lane + 0.5) * LANE_CELLS
    return base + rail_shift


def _along(pts, cum, s):
    if s <= 0:
        dx, dz = pts[1][0] - pts[0][0], pts[1][1] - pts[0][1]
        length = math.hypot(dx, dz) or 1.0
        return pts[0][0], pts[0][1], dx / length, dz / length
    if s >= cum[-1]:
        dx, dz = pts[-1][0] - pts[-2][0], pts[-1][1] - pts[-2][1]
        length = math.hypot(dx, dz) or 1.0
        return pts[-1][0], pts[-1][1], dx / length, dz / length
    for i in range(len(cum) - 1):
        if s <= cum[i + 1]:
            span = cum[i + 1] - cum[i] or 1.0
            t = (s - cum[i]) / span
            dx, dz = pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]
            length = math.hypot(dx, dz) or 1.0
            return pts[i][0] + dx * t, pts[i][1] + dz * t, dx / length, dz / length
    return pts[-1][0], pts[-1][1], 1.0, 0.0


def _load_release_lanes(life_dir, apart):
    """Build exact open surface traffic lane centerline segments from release `life/*.json`."""
    if not life_dir or not life_dir.is_dir():
        return []
    roads, trams = {}, []
    for path in sorted(life_dir.glob("*.json")):
        data = json.loads(path.read_text())
        rtags = data.get("roadTags") or {}
        for r in data.get("rail", []):
            if r[2] == 1:
                pts = [(r[i], r[i + 1]) for i in range(3, len(r) - 1, 2)]
                if len(pts) >= 2:
                    trams.append(pts)
        for r in data.get("roads", []):
            way, a, b, lanes, flags = r[0], r[1], r[2], max(1, min(4, r[3])), r[4]
            key = (way, a, b)
            if key in roads or way in apart:
                continue
            tag = rtags.get(str(way)) or {}
            bridge = bool(tag.get("bridge") and tag["bridge"] not in ("no", "None"))
            tunnel = bool(tag.get("tunnel") and tag["tunnel"] not in ("no", "None"))
            layer = int(tag.get("layer") or 0)
            if bridge or tunnel or layer != 0:
                continue
            pts = [(r[i], r[i + 1]) for i in range(7, len(r) - 1, 2)]
            if len(pts) >= 2:
                roads[key] = (lanes, flags, pts)
    tram_segs, tram_lines = [], []
    for pts in trams:
        for i in range(len(pts) - 1):
            ax, az = pts[i]
            bx, bz = pts[i + 1][0] - ax, pts[i + 1][1] - az
            l2 = bx * bx + bz * bz
            if l2 >= 1.0:
                tram_segs.append((ax, az, bx, bz, l2, math.sqrt(l2)))
                tram_lines.append(LineString([pts[i], pts[i + 1]]))
    tram_tree = STRtree(tram_lines) if tram_lines else None
    lane_segs = []
    for lanes, flags, pts in roads.values():
        cum = [0.0]
        for i in range(1, len(pts)):
            cum.append(cum[-1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
        rlen = cum[-1]
        if rlen < 1.0:
            continue
        rail_shift = 0.0
        if tram_tree is not None:
            base0 = _lane_offset(lanes, flags, 0, 0.0)
            step = max(40.0, rlen / 4.0)
            s = 0.0
            while s <= rlen + 1e-6:
                x, z, tx, tz = _along(pts, cum, min(s, rlen))
                lx, lz = x - tz * base0, z + tx * base0
                for idx in tram_tree.query(Point(lx, lz).buffer(60.0)):
                    ax, az, bx, bz, l2, seg_len = tram_segs[idx]
                    if (tx * bx + tz * bz) / seg_len > -0.9:
                        continue
                    t = max(0.0, min(1.0, ((lx - ax) * bx + (lz - az) * bz) / l2))
                    d = math.hypot(lx - ax - bx * t, lz - az - bz * t)
                    if d < RAIL_CLEAR:
                        rail_shift = max(rail_shift, RAIL_CLEAR - d)
                s += step
            rail_shift = min(35.0, rail_shift)
        for lane in range(lanes):
            off = _lane_offset(lanes, flags, lane, rail_shift)
            for i in range(len(pts) - 1):
                ax, az = pts[i]
                bx, bz = pts[i + 1]
                dx, dz = bx - ax, bz - az
                seg_len = math.hypot(dx, dz)
                if seg_len < 1e-6:
                    continue
                tx, tz = dx / seg_len, dz / seg_len
                lane_segs.append(LineString([(ax - tz * off, az + tx * off), (bx - tz * off, bz + tx * off)]))
    return lane_segs


def _load_graph_crossings(graph_dir):
    if not graph_dir or not graph_dir.is_dir():
        return []
    out = []
    for path in sorted(graph_dir.glob("*.json")):
        data = json.loads(path.read_text())
        for c in data.get("crossings", []):
            line = c.get("line")
            if line and len(line) >= 2:
                out.append(LineString(line))
    return out


def _simplify_ring(poly, near_rails, near_lanes):
    """Simplify a trimmed platform polygon while preserving rail/lane clearance and <= 64 vertices."""
    for tol in (0.6, 0.25, 0.0, 1.0, 1.5, 2.5):
        cand = poly.simplify(tol, preserve_topology=True) if tol > 0 else poly
        if not isinstance(cand, Polygon) or not cand.is_valid or cand.area < 100:
            continue
        coords = [(round(x), round(z)) for x, z in cand.exterior.coords]
        coords = [p for k, p in enumerate(coords) if k == 0 or p != coords[k - 1]]
        if len(coords) < 4 or coords[0] != coords[-1]:
            continue
        if len(coords) - 1 > 64:
            continue
        snapped = Polygon(coords)
        if not snapped.is_valid or snapped.area < 100:
            continue
        if near_rails is not None and snapped.distance(near_rails) < 8.1:
            continue
        if near_lanes is not None and snapped.distance(near_lanes) < 13.0:
            continue
        return coords, snapped
    return None, None


def _trim_guard_crossings(seg, crossing_buf):
    line = LineString([(seg[0], seg[1]), (seg[2], seg[3])])
    if crossing_buf is None or crossing_buf.is_empty:
        return [seg]
    rem = line.difference(crossing_buf)
    if rem.is_empty:
        return []
    parts = list(rem.geoms) if isinstance(rem, MultiLineString) else ([rem] if isinstance(rem, LineString) else [])
    out = []
    for part in parts:
        if part.length < 10.0:
            continue
        coords = list(part.coords)
        out.append([round(coords[0][0]), round(coords[0][1]), round(coords[-1][0]), round(coords[-1][1])])
    return out


def extract_platforms(platform_ways, nodes, tracks, road_lines, lane_lines=None, crossing_lines=None):
    """Build surface transit boarding islands from retained OSM platform polygons near surface tracks."""
    if not platform_ways or not tracks:
        return []
    rail_lines = [LineString(t["line"]) for t in tracks]
    rails = unary_union(rail_lines)
    rail_tree = STRtree(rail_lines)
    road_tree = STRtree(road_lines) if road_lines else None
    lane_tree = STRtree(lane_lines) if lane_lines else None
    crossing_tree = STRtree(crossing_lines) if crossing_lines else None
    out = []
    for wid, (tags, nids) in sorted(platform_ways.items(), key=lambda kv: int(kv[0])):
        pts = [cells(*nodes[n][:2]) for n in nids]
        pts = [p for k, p in enumerate(pts) if k == 0 or p != pts[k - 1]]
        if len(pts) < 4 or pts[0] != pts[-1]:
            continue
        poly = Polygon(pts)
        if not poly.is_valid or poly.area < 100 or poly.distance(rails) > 55:
            continue
        raw_rect = list(poly.minimum_rotated_rectangle.exterior.coords)
        raw_len = max(math.dist(raw_rect[0], raw_rect[1]), math.dist(raw_rect[1], raw_rect[2]))
        mini = poly.area < 800 and raw_len < 50
        rise = 4 if mini else 2

        local_rails = [rail_lines[i] for i in rail_tree.query(poly.buffer(16.0))]
        near_rails = unary_union(local_rails) if local_rails else None
        local_lanes = [lane_lines[i] for i in lane_tree.query(poly.buffer(LANE_TRIM_CELLS + 4.0))] if lane_tree is not None else []
        near_lanes = unary_union(local_lanes) if local_lanes else None

        cuts = []
        if near_rails is not None:
            cuts.append(near_rails.buffer(RAIL_TRIM_CELLS))
        if near_lanes is not None:
            cuts.append(near_lanes.buffer(LANE_TRIM_CELLS))
        if cuts:
            rem = poly.difference(unary_union(cuts))
            if rem.is_empty:
                continue
            pieces = list(rem.geoms) if isinstance(rem, MultiPolygon) else ([rem] if isinstance(rem, Polygon) else [])
            pieces = [g for g in pieces if isinstance(g, Polygon) and g.is_valid and g.area >= 100]
            if not pieces:
                continue
            poly = max(pieces, key=lambda g: g.area)
            rect = list(poly.minimum_rotated_rectangle.exterior.coords)
            if min(math.dist(rect[0], rect[1]), math.dist(rect[1], rect[2])) < 8.0:
                continue
            pts, poly = _simplify_ring(poly, near_rails, near_lanes)
            if pts is None:
                continue

        if _signed_area2(pts) < 0:
            pts = list(reversed(pts))

        local_cw = [crossing_lines[i] for i in crossing_tree.query(poly.buffer(CROSSWALK_GUARD_GAP_CELLS + 4.0))] if crossing_tree is not None else []
        cw_buf = unary_union(local_cw).buffer(CROSSWALK_GUARD_GAP_CELLS) if local_cw else None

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
                    raw_seg = [round(x0 - nx), round(z0 - nz), round(x1 - nx), round(z1 - nz)]
                    for piece in _trim_guard_crossings(raw_seg, cw_buf):
                        # Re-verify trimmed guardrail piece stays clear of open traffic lanes.
                        if near_lanes is not None and LineString([(piece[0], piece[1]), (piece[2], piece[3])]).distance(near_lanes) < 12.5:
                            continue
                        guards.append(piece)
        boards.sort(key=lambda s: math.hypot(s[2] - s[0], s[3] - s[1]), reverse=True)
        guards.sort(key=lambda s: math.hypot(s[2] - s[0], s[3] - s[1]), reverse=True)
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
    rel = _default_release_dir()
    cli.add_argument("--life", type=Path, default=(rel / "life" if rel else None), help="release life/ dir for open traffic lane clearance")
    cli.add_argument("--graph", type=Path, default=(rel / "graph" if rel else None), help="release graph/ dir for mapped crosswalk clearance")
    a = cli.parse_args()
    apart = set(json.loads(a.apart_from.read_text())["apart"]) if a.apart_from else apart_ways()
    ways, platform_ways, road_ways, crossing_ways, nodes, grid, marked = {}, {}, {}, {}, {}, set(), set()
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
                i not in crossing_ways
                and (t.get("footway") == "crossing" or t.get("crossing"))
                and t.get("highway") in ("footway", "path", "crossing", "cycleway", "pedestrian")
                and not _is_underground(t)
                and len(w["nodes"]) >= 2
                and all(str(n) in obs["nodes"] for n in w["nodes"])
            ):
                crossing_ways[i] = LineString([cells(*obs["nodes"][str(n)][:2]) for n in w["nodes"]])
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
    lane_lines = _load_release_lanes(a.life, apart)
    crossing_lines = list(crossing_ways.values()) + _load_graph_crossings(a.graph)
    platforms = extract_platforms(
        platform_ways,
        nodes,
        tracks,
        list(road_ways.values()),
        lane_lines=lane_lines,
        crossing_lines=crossing_lines,
    )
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
