"""Build a routable transport graph in the engine frame from retained street observations."""

import gzip
import hashlib
import json
import math
import sys
import zipfile
from collections import defaultdict
from pathlib import Path

from pyproj import Transformer
from shapely.geometry import LineString, Point, box
from shapely.strtree import STRtree
from coverage import bounds

PROJECT = Transformer.from_crs(4326, 26910, always_xy=True)
DRIVE = set(
    "motorway trunk primary secondary tertiary unclassified residential living_street service motorway_link trunk_link primary_link secondary_link tertiary_link".split()
)


MOTORWAY_HW = frozenset(("motorway", "motorway_link"))
LEVELS = {"bridge": "no", "tunnel": "no", "layer": "0"}
TRANSPORT = ("roads", "closed", "pavements", "crossings")


def assign_levels(graph, obs):
    """Restore levels only for the exact legacy way inventory and surveyed values."""
    edges = [(e["id"].split("/")[0], e) for k in TRANSPORT for e in graph[k]]
    if obs.get("roadTagVersion") == 1:
        tags = {w: obs["ways"][w]["tags"] for w, _ in edges}
    else:
        survey = json.loads(Path(__file__).with_name("sf-way-levels.json").read_text())
        tags = {str(w): row for row in survey["levels"] for w in row["ways"]}
        rows = [(w, *(tags.get(w, LEVELS)[k] for k in LEVELS)) for w in sorted({w for w, _ in edges})]
        stamp = hashlib.sha256(json.dumps(rows, separators=(",", ":")).encode()).hexdigest()
        if stamp != survey["squares"].get(graph["square"]):
            raise ValueError(f"{graph['square']}: missing transport survey, refresh street observations")
    for way, edge in edges:
        row = tags.get(way, {})
        edge.update({k: row.get(k, default) for k, default in LEVELS.items()})


def ground_way(edge):
    return (edge["bridge"] == edge["tunnel"] == "no"
            and not (edge.get("highway") in MOTORWAY_HW and int(edge["layer"]) > 0))


def check_transport(graph):
    """An old cached graph can contain false 'no' pedestrian defaults or no levels at all."""
    if graph.get("transportVersion") != 1 or any(k not in graph for k in TRANSPORT):
        raise ValueError("unverified transport survey, rebuild street graph")
    for key in TRANSPORT:
        for edge in graph[key]:
            if not all(edge.get(k) for k in LEVELS) or (key in ("roads", "closed") and not edge.get("highway")):
                raise ValueError(f"missing transport tags on {edge['id']}, rebuild street graph")


def motorway_half_width(r):
    lanes = max(1, int(r.get("lanes") or 1))
    if r.get("highway") == "motorway":
        return max(55.0, lanes * 17.5 + 20.0)
    return max(35.0, lanes * 17.5 + 10.0)


def clip_motorway_kerbs(graph):
    """Remove obsolete kerb runs once, before either the raster or kerbs.bin reads them.
    Sample even long straight edges with both ends outside the corridor. Preserve original
    vertices, including on distant parts of the same loop, except at an actual cut.
    """
    roads = [r for r in graph["roads"] + graph["closed"] if ground_way(r)]
    motorways = [r for r in roads if r["highway"] in MOTORWAY_HW]
    if not motorways:
        return
    motorway = STRtree([LineString(r["line"]) for r in motorways])
    local = STRtree([LineString(r["line"]) for r in roads if r["highway"] not in MOTORWAY_HW])
    walks = STRtree([LineString(r["line"]) for r in graph["pavements"]
                     if r["kind"] == "sidewalk" and ground_way(r)])

    def blocked(point):
        index = motorway.nearest(point)
        d = point.distance(motorway.geometries[index])
        if d >= 150 or len(local.query(point, predicate="dwithin", distance=d)):
            return False
        return d < motorway_half_width(motorways[index]) or not len(walks.query(point, predicate="dwithin", distance=30))

    kept = []
    for kerb in graph["kerbs"]:
        raw = kerb["line"]
        if not len(motorway.query(LineString(raw), predicate="dwithin", distance=150)):
            kept.append(kerb)
            continue
        first = len(kept)
        run = []
        for a, b in zip(raw, raw[1:]):
            n = max(1, math.ceil(math.dist(a, b) / 10))

            def at(i):
                return [round(x + (y - x) * i / n) for x, y in zip(a, b)]
            start = 0
            for i in range(n):
                if any(blocked(Point(at(t))) for t in (i, i + 0.5, i + 1)):
                    if start < i:
                        run.extend([at(start), at(i)] if not run else [at(i)])
                    if run:
                        kept.append({**kerb, "line": run})
                        run = []
                    start = i + 1
            if start < n:
                run.extend([at(start), b] if not run else [b])
        if run:
            # A clipped ring can still span vertex zero. Keep that face in one piece.
            if first < len(kept) and run[-1] == kept[first]["line"][0]:
                kept[first]["line"] = run + kept[first]["line"][1:]
            else:
                kept.append({**kerb, "line": run})
        if first < len(kept) and kept[first]["line"] != raw:
            # Keep the winding evidence for the packer. Opening a loop before
            # it is oriented can flip a distant block or resurrect a crossing.
            kept[first].update(survey=raw, parts=len(kept) - first)
    graph["kerbs"] = kept


def cells(lon, lat):
    e, n = PROJECT.transform(lon, lat)
    return [round((e - 500000) * 10), round((4250000 - n) * 10)]


def build(name, archive, sources, dest):
    w, n, e, s = [v * 10 for v in bounds(name)]
    area = box(w - 50, n - 50, e + 50, s + 50)
    with gzip.open(sources) as stream:
        obs = json.load(stream)
    coord = {int(i): cells(*p[:2]) for i, p in obs["nodes"].items()}
    graph = {
        k: []
        for k in (
            "roads",
            "turns",
            "pavements",
            "crossings",
            "kerbs",
            "tracks",
            "parking",
            "closed",
        )
    }
    with zipfile.ZipFile(archive) as src:

        def lines(layer):
            for f in json.loads(src.read(layer + ".geojson"))["features"]:
                g = f["geometry"]
                if g:
                    for pts in (
                        g["coordinates"]
                        if g["type"] == "MultiLineString"
                        else [g["coordinates"]]
                    ):
                        line = LineString([cells(*p[:2]) for p in pts])
                        if area.intersects(line):
                            yield f["properties"], line

        streets = [
            (p, l)
            for p, l in lines("streets")
            if p.get("active") not in ("false", False)
            and not p.get("date_dropped")
            and p.get("layer") not in ("PAPER_FWYS", "PAPER_WATER")
        ]
        lookup = STRtree([l for p, l in streets])
        for p, line in lines("curbs"):
            clipped = line.intersection(area)
            for part in getattr(clipped, "geoms", [clipped]):
                if part.geom_type == "LineString":
                    graph["kerbs"].append(
                        {
                            "id": p["objectid"],
                            "line": [[round(x), round(y)] for x, y in part.coords],
                        }
                    )
    allowed = defaultdict(list)
    for rel in obs["relations"]:
        tags = rel["tags"]
        if "restriction" in tags:
            members = {m["role"]: m for m in rel["members"]}
            if (
                set(members) >= {"from", "to", "via"}
                and members["via"]["type"] == "node"
            ):
                allowed[members["from"]["ref"], members["via"]["ref"]].append(
                    (tags["restriction"], members["to"]["ref"])
                )
    incoming, outgoing = defaultdict(list), defaultdict(list)
    for id_, way in obs["ways"].items():
        tags = way["tags"]
        typ = tags.get("highway")
        road = (
            typ in DRIVE
            and tags.get("access") not in ("private", "no")
            and tags.get("motor_vehicle") not in ("private", "no")
        )
        rail = tags.get("railway") == "cable_car" or (
            tags.get("railway") == "tram" and tags.get("gauge") == "1067"
        )
        # A carriageway closed to cars (#580): car-free Market Street, the Van Ness and Transbay busways. Buses, taxis
        # and streetcars run on its asphalt, so the bake keeps it road (street_detail.carriageway), but no car routes
        # over it. Private and service stubs stay out: their driveways would cap the roads they leave.
        closed = not road and (
            typ == "busway"
            or (typ in DRIVE and typ != "service" and tags.get("motor_vehicle") == "no")
        )
        walk = typ in ("footway", "steps", "path", "pedestrian")
        for a, b in zip(way["nodes"], way["nodes"][1:]):
            pa, pb = coord[a], coord[b]
            if pa == pb or not area.intersects(LineString([pa, pb])):
                continue
            ident = f"{id_}/{a}/{b}"
            segment = {"id": ident, "nodes": [a, b], "line": [pa, pb]}
            if rail:
                graph["tracks"].append(segment)
            if walk:
                key = "crossings" if tags.get("footway") == "crossing" else "pavements"
                graph[key].append(
                    {
                        **segment,
                        "kind": tags.get("footway", typ),
                        "markings": tags.get("crossing:markings", tags.get("crossing")),
                    }
                )
            if closed:
                total = tags.get("lanes", "")
                one = tags.get("oneway", "no") in ("yes", "true", "1", "-1")
                graph["closed"].append(
                    {
                        **segment,
                        "highway": typ,
                        "lanes": int(total) if total.isdigit() else 1 if one else 2,
                    }
                )
            if not road:
                continue
            mid = LineString([pa, pb]).centroid
            near = lookup.nearest(mid) if streets else None
            p = (
                streets[near][0]
                if near is not None and streets[near][1].distance(mid) < 100
                else {}
            )
            one = tags.get(
                "oneway",
                "yes"
                if typ == "motorway" or tags.get("junction") == "roundabout"
                else "no",
            )
            directions = (
                [-1] if one == "-1" else [1] if one in ("yes", "true", "1") else [1, -1]
            )
            for d in directions:
                start, end = (a, b) if d == 1 else (b, a)
                edge = f"{id_}/{start}/{end}"
                lanes = tags.get("lanes:forward" if d == 1 else "lanes:backward")
                total = tags.get("lanes", "")
                if lanes and lanes.isdigit():
                    lanes, inferred = int(lanes), False
                elif len(directions) == 1 and total.isdigit():
                    lanes, inferred = int(total), False
                else:
                    lanes, inferred = (
                        max(1, int(total) // 2) if total.isdigit() else 1,
                        True,
                    )
                graph["roads"].append(
                    {
                        "id": edge,
                        "nodes": [start, end],
                        "line": [coord[start], coord[end]],
                        "highway": typ,
                        "lanes": lanes,
                        "lanesInferred": inferred,
                        "cnn": p.get("cnn"),
                        "name": tags.get("name", p.get("streetname", "")),
                    }
                )
                incoming[end].append((edge, int(id_), start))
                outgoing[start].append((edge, int(id_), end))
            for side in ("left", "right"):
                kind = next(
                    (
                        tags[k]
                        for k in (
                            f"parking:{side}",
                            f"parking:lane:{side}",
                            "parking:both",
                            "parking:lane:both",
                        )
                        if k in tags
                    ),
                    None,
                )
                if kind in (
                    "lane",
                    "street_side",
                    "on_kerb",
                    "half_on_kerb",
                    "parallel",
                    "diagonal",
                    "perpendicular",
                ):
                    dx, dz = pb[0] - pa[0], pb[1] - pa[1]
                    shift = (1 if side == "right" else -1) * 32 / math.hypot(dx, dz)
                    line = [
                        [round(x - dz * shift), round(z + dx * shift)]
                        for x, z in (pa, pb)
                    ]
                    graph["parking"].append(
                        {
                            "id": ident + "/" + side,
                            "line": line,
                            "side": side,
                            "kind": kind,
                        }
                    )
    for node, edges in incoming.items():
        for eid, fr, prev in edges:
            rules = allowed[fr, node]
            for target, to, end in outgoing[node]:
                only = {way for rule, way in rules if rule.startswith("only_")}
                blocked = {
                    way
                    for rule, way in rules
                    if rule.startswith("no_") and rule != "no_u_turn"
                }
                if end == prev or to in blocked or (only and to not in only):
                    continue
                graph["turns"].append([eid, target])
    data = {"version": 1, "square": name, **graph}
    assign_levels(data, obs)
    data["transportVersion"] = 1
    check_transport(data)
    clip_motorway_kerbs(data)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".part")
    tmp.write_text(json.dumps(data, separators=(",", ":")) + "\n")
    tmp.replace(dest)
    print(name, {k: len(v) for k, v in graph.items()}, flush=True)


if __name__ == "__main__":
    from full_run import PILOT

    for name in PILOT:
        build(
            name,
            Path(sys.argv[1]) / (name + ".zip"),
            Path(sys.argv[2]) / (name + ".json.gz"),
            Path(sys.argv[3]) / (name + ".json"),
        )
