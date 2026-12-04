"""Fold the street graph's road segments into a junction-only graph for city-wide macro routing.

Reads the per-square street graphs `street_graph.build` writes and writes the `.vjg` file that
`engine/page/junction-graph.ts` reads. Standard library only, and kept out of `street_graph.py` so the bake's
recipe digest (full_run.py) does not change with it:

    python3 engine/bay/junction_graph.py <folder of square graphs> <out.vjg>
"""

import json
import math
import struct
import sys
from collections import defaultdict
from pathlib import Path


# ── Junction graph: the city's roads as junctions and the roads between them, for macro routing ──
#
# The street graph holds every OSM node a road bends at: about 101,000 nodes and 179,000 directed segments over
# San Francisco's 155 squares. A route across the city only needs the places a driver can choose, so `junctions`
# folds each run of segments with one way on and one way off into a single directed edge between two junctions,
# keeping its length, narrowest lane count, speed class and flags, the turns allowed at its end, the first and last
# segment (so a route step names the `way/a/b` road the page drives) and a simplified line (for craters and snapping).
# `engine/page/junction-graph.ts` reads the file this writes. Layout (little-endian, every section padded to 8 bytes):
#
#   header   "VJG1", u32 version, squares, junctions N, edges E, turns T, points P, road segments folded
#   f64[N]   junction OSM node id          f64[E] second node of the first segment   f64[E] first node of the last
#   i32[N]   x, then i32[N] z (cells)      u32[E] from, to, length (cells), first way, last way
#   u32[E+1] turn start, u32[T] turn to    (edge e may continue onto turnTo[turnStart[e] .. turnStart[e+1]])
#   u32[E+1] point start, i32[P] x, i32[P] z
#   u16[E]   flags (J_* below)             u8[E] lanes, u8[E] speed class, i8[N] layer
#
# Destructible shortcuts are carriageways a civilian may not drive but a racer or a police car can force: car-free
# carriageways (`closed`, #580: Market Street, the busways), whose bollards and planters break, and pedestrian plazas
# (`highway=pedestrian` pavements), whose furniture does. Released graphs carry no `surface`, so J_UNPAVED is set only
# where a road record has one.

J_TUNNEL, J_BRIDGE, J_ALLEY, J_SHORTCUT, J_PLAZA, J_LANES_INFERRED = 1, 2, 4, 8, 16, 32
J_UNPAVED, J_RAMP, J_PASSAGE, J_ONEWAY, J_CLOSED = 64, 128, 256, 512, 1024
J_KIND = J_TUNNEL | J_BRIDGE | J_SHORTCUT | J_PLAZA | J_PASSAGE | J_CLOSED
SPEED_CLASS = {
    "service": 0, "living_street": 1, "residential": 2, "unclassified": 2, "tertiary": 3, "secondary": 4,
    "primary": 5, "trunk": 6, "motorway": 7, "tertiary_link": 2, "secondary_link": 3, "primary_link": 4,
    "trunk_link": 5, "motorway_link": 5, "busway": 3,
}
UNPAVED = {"unpaved", "gravel", "dirt", "compacted", "ground", "sett", "cobblestone", "unhewn_cobblestone", "grass"}
SIMPLIFY = 15  # cells: a crater or a car is placed against a line within 1.5 m of the surveyed one
VERSION = 1


def _layer(v):
    try:
        return int(str(v or 0).split(";")[0])
    except ValueError:
        return 0


def _segments(folder):
    """Every directed carriageway in the folder's square graphs, deduplicated across their 50-cell overlaps."""
    roads, turns, extra, squares = {}, set(), {}, 0
    for path in sorted(Path(folder).glob("*.json")):
        if path.name == "index.json":
            continue
        g = json.loads(path.read_text())
        squares += 1
        for r in g["roads"]:
            roads[r["id"]] = r
        turns.update(tuple(t) for t in g["turns"])
        for r in g.get("closed", ()):
            extra[r["id"]] = (r, J_SHORTCUT | J_CLOSED)
        for r in g.get("pavements", ()):
            if r.get("kind") == "pedestrian":
                extra[r["id"]] = (r, J_SHORTCUT | J_PLAZA)
    segs = {}

    def add(ident, way, a, b, line, highway, lanes, flags, layer):
        length = sum(math.dist(p, q) for p, q in zip(line, line[1:]))
        if a != b and length > 0:
            segs[ident] = dict(id=ident, way=way, a=a, b=b, line=line, cls=SPEED_CLASS.get(highway, 2), lanes=lanes,
                               flags=flags, layer=layer, length=length)

    for r in roads.values():
        tunnel, bridge, highway = r.get("tunnel") or "no", r.get("bridge") or "no", r["highway"]
        flags = (J_PASSAGE if tunnel == "building_passage" else J_TUNNEL if tunnel != "no" else 0)
        flags |= J_BRIDGE if bridge != "no" else 0
        flags |= J_ALLEY if highway in ("service", "living_street") or not r.get("name") else 0
        flags |= J_RAMP if highway.endswith("_link") else 0
        flags |= J_LANES_INFERRED if r.get("lanesInferred") else 0
        flags |= J_UNPAVED if r.get("surface") in UNPAVED else 0
        a, b = r["nodes"]
        add(r["id"], int(r["id"].split("/")[0]), a, b, r["line"], highway, max(1, int(r.get("lanes") or 1)), flags,
            _layer(r.get("layer")))
    for ident, (r, flags) in extra.items():
        way, (a, b) = int(ident.split("/")[0]), r["nodes"]
        lanes = max(1, int(r.get("lanes") or 2) // 2)
        highway = r.get("highway", "service") if flags & J_CLOSED else "service"
        for x, y, line in ((a, b, r["line"]), (b, a, r["line"][::-1])):
            key = f"{way}/{x}/{y}"
            if key not in roads:
                add(key, way, x, y, line, highway, lanes, flags, 0)
    for s in segs.values():
        if f"{s['way']}/{s['b']}/{s['a']}" not in segs:
            s["flags"] |= J_ONEWAY
    return segs, turns, squares


def _simplify(points, tolerance):
    """Douglas-Peucker on a polyline of cells; keeps both ends."""
    keep, stack = {0, len(points) - 1}, [(0, len(points) - 1)]
    while stack:
        i, j = stack.pop()
        (ax, az), (bx, bz) = points[i], points[j]
        dx, dz = bx - ax, bz - az
        norm = math.hypot(dx, dz) or 1
        far, at = -1, -1
        for k in range(i + 1, j):
            px, pz = points[k]
            d = abs((px - ax) * dz - (pz - az) * dx) / norm if (dx or dz) else math.hypot(px - ax, pz - az)
            if d > far:
                far, at = d, k
        if far > tolerance:
            keep.add(at)
            stack += [(i, at), (at, j)]
    return [points[k] for k in sorted(keep)]


def junctions(folder):
    """Fold a folder of square street graphs into the junction graph (a dict of lists; `write_junctions` packs it)."""
    segs, turns, squares = _segments(folder)
    out, inc = defaultdict(list), defaultdict(list)
    for s in segs.values():
        out[s["a"]].append(s)
        inc[s["b"]].append(s)

    def onward(f):
        # Roads continue where the bake allowed the turn; a shortcut meets anything at its end except going back.
        # Where nothing goes on (a cul-de-sac, a stub at the city's edge), a car turns round, as traffic does.
        both = not (f["flags"] & J_SHORTCUT)
        on = [g for g in out[f["b"]] if g["b"] != f["a"] and (
            (f["id"], g["id"]) in turns if both and not g["flags"] & J_SHORTCUT else True)]
        return on or [g for g in out[f["b"]] if g["b"] == f["a"]]

    succ = {i: onward(s) for i, s in segs.items()}

    def through(v):
        ins, outs = inc[v], out[v]
        if not ins or len(ins) != len(outs) or len(ins) > 2:
            return False
        if len({s["a"] for s in ins} | {s["b"] for s in outs}) != 2:
            return False
        seen = set()
        for f in ins:
            nxt = succ[f["id"]]
            if len(nxt) != 1 or (f["flags"] & J_KIND) != (nxt[0]["flags"] & J_KIND) or f["layer"] != nxt[0]["layer"]:
                return False
            seen.add(nxt[0]["id"])
        return len(seen) == len(outs)

    nodes = set(out) | set(inc)
    junction = {v for v in nodes if not through(v)}
    chains, owner = [], {}
    while True:
        for v in sorted(junction):
            for f in out[v]:
                if f["id"] in owner:
                    continue
                chain = [f]
                while chain[-1]["b"] not in junction:
                    chain.append(succ[chain[-1]["id"]][0])
                for s in chain:
                    owner[s["id"]] = len(chains)
                chains.append(chain)
        loose = [s for s in segs.values() if s["id"] not in owner]
        if not loose:
            break
        junction.add(min(s["a"] for s in loose))  # a loop with no junction on it: open it at one node

    # Shortcut networks that reach no road junction cannot be routed onto; drop them.
    road_nodes = {s["a"] for s in segs.values() if not s["flags"] & J_SHORTCUT}
    road_nodes |= {s["b"] for s in segs.values() if not s["flags"] & J_SHORTCUT}
    link = defaultdict(list)
    for c in chains:
        link[c[0]["a"]].append(c[-1]["b"])
        link[c[-1]["b"]].append(c[0]["a"])
    reach, todo = set(road_nodes & junction), list(road_nodes & junction)
    while todo:
        for w in link[todo.pop()]:
            if w not in reach:
                reach.add(w)
                todo.append(w)
    chains = [c for c in chains if c[0]["a"] in reach]

    index, ids, xs, zs, layers = {}, [], [], [], []

    def node(v, at, layer):
        if v not in index:
            index[v] = len(ids)
            ids.append(v)
            xs.append(round(at[0]))
            zs.append(round(at[1]))
            layers.append(max(-128, min(127, layer)))
        return index[v]

    edge_of = {c[0]["id"]: e for e, c in enumerate(chains)}
    g = {k: [] for k in ("frm", "to", "length", "lanes", "cls", "flags", "first_way", "first_b", "last_way",
                         "last_a", "turn_start", "turn_to", "point_start", "px", "pz")}
    for c in chains:
        first, last = c[0], c[-1]
        g["frm"].append(node(first["a"], first["line"][0], first["layer"]))
        g["to"].append(node(last["b"], last["line"][-1], last["layer"]))
        length = sum(s["length"] for s in c)
        by_class, alley = defaultdict(float), 0.0
        for s in c:
            by_class[s["cls"]] += s["length"]
            alley += s["length"] if s["flags"] & J_ALLEY else 0
        flags = 0
        for s in c:
            flags |= s["flags"] & ~J_ALLEY
        flags |= J_ALLEY if alley * 2 > length else 0
        g["length"].append(max(1, round(length)))
        g["lanes"].append(min(255, min(s["lanes"] for s in c)))
        g["cls"].append(max(by_class, key=lambda k: (by_class[k], -k)))
        g["flags"].append(flags)
        g["first_way"].append(first["way"])
        g["first_b"].append(first["b"])
        g["last_way"].append(last["way"])
        g["last_a"].append(last["a"])
        line = [first["line"][0]] + [p for s in c for p in s["line"][1:]]
        g["point_start"].append(len(g["px"]))
        for x, z in _simplify(line, SIMPLIFY):
            g["px"].append(round(x))
            g["pz"].append(round(z))
    g["point_start"].append(len(g["px"]))
    for c in chains:
        g["turn_start"].append(len(g["turn_to"]))
        g["turn_to"] += sorted(edge_of[s["id"]] for s in succ[c[-1]["id"]] if s["id"] in edge_of)
    g["turn_start"].append(len(g["turn_to"]))
    g.update(ids=ids, x=xs, z=zs, layer=layers, squares=squares, segments=len(segs), nodes=len(nodes))
    return g


def _pack(fmt, values):
    body = struct.pack(f"<{len(values)}{fmt}", *values)
    return body + b"\0" * (-len(body) % 8)


def write_junctions(g, dest):
    """Pack a junction graph (`junctions`) into the VJG1 file `junction-graph.ts` reads; returns its size in bytes."""
    n, e = len(g["ids"]), len(g["frm"])
    if max(g["first_way"] + g["last_way"], default=0) >= 1 << 32:
        raise ValueError("an OSM way id no longer fits 32 bits: widen the VJG way columns")
    parts = [
        b"VJG1" + struct.pack("<7I", VERSION, g["squares"], n, e, len(g["turn_to"]), len(g["px"]), g["segments"]),
        _pack("d", g["ids"]), _pack("d", g["first_b"]), _pack("d", g["last_a"]),
        _pack("i", g["x"]), _pack("i", g["z"]),
        *(_pack("I", g[k]) for k in ("frm", "to", "length", "first_way", "last_way", "turn_start", "turn_to",
                                       "point_start")),
        _pack("i", g["px"]), _pack("i", g["pz"]),
        _pack("H", g["flags"]), _pack("B", g["lanes"]), _pack("B", g["cls"]), _pack("b", g["layer"]),
    ]
    body = b"".join(parts)
    dest = Path(dest)
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".part")
    tmp.write_bytes(body)
    tmp.replace(dest)
    return len(body)


def read_junctions(path):
    """Unpack a VJG1 file back into `junctions`' lists (for checks)."""
    data = Path(path).read_bytes()
    if data[:4] != b"VJG1":
        raise ValueError(f"not a junction graph: {path}")
    version, squares, n, e, t, p, segments = struct.unpack_from("<7I", data, 4)
    if version != VERSION:
        raise ValueError(f"junction graph version {version}, expected {VERSION}")
    at, g = 32, {"squares": squares, "segments": segments}

    def take(fmt, count):
        nonlocal at
        values = list(struct.unpack_from(f"<{count}{fmt}", data, at))
        at += struct.calcsize(f"<{count}{fmt}")
        at += -at % 8
        return values

    g["ids"], g["first_b"], g["last_a"] = take("d", n), take("d", e), take("d", e)
    g["x"], g["z"] = take("i", n), take("i", n)
    for k, count in (("frm", e), ("to", e), ("length", e), ("first_way", e), ("last_way", e), ("turn_start", e + 1),
                     ("turn_to", t), ("point_start", e + 1)):
        g[k] = take("I", count)
    g["px"], g["pz"] = take("i", p), take("i", p)
    g["flags"], g["lanes"], g["cls"], g["layer"] = take("H", e), take("B", e), take("B", e), take("b", n)
    if at != len(data):
        raise ValueError(f"junction graph {path}: {len(data) - at} trailing bytes")
    return g


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit("usage: python3 junction_graph.py <folder of square graphs> <out.vjg>")
    graph = junctions(Path(sys.argv[1]))
    size = write_junctions(graph, Path(sys.argv[2]))
    print(
        f"{graph['squares']} squares: {graph['nodes']} nodes, {graph['segments']} segments -> "
        f"{len(graph['ids'])} junctions, {len(graph['frm'])} edges, {len(graph['turn_to'])} turns; {size} bytes",
        flush=True,
    )
