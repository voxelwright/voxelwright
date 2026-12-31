"""Census of the city's buildings for the offline photo-to-rules lane (#2580), from what is already on this disk.

It joins four things and freezes which buildings the pilot may use. Nothing is fetched and no model runs.

    outlines   the near tiles of the pinned release, read raw, before anything removes a duplicate key
    panoramas  the solved spherical cameras of `prestage-1867/dense-360`, with their drive from the coverage tiles
    records    the parcels, assessor facts, registered trades and street centrelines of the square archives
    places     the storefront catalogue (categories only: no business name, address or person is written)

A candidate pose is a camera near a street wall and in front of it. Nothing here checks for trees, parked trucks or
another building in between, so a pose count is never a count of photographed walls.

Three splits, which never share a building:

    clay_powell                every front on the four blocks that meet at Clay and Powell
    multi_neighbourhood_sample the same few buildings per neighbourhood, spread over age and use, for fitting rules
    noe_holdout                one Noe Valley block, kept for judging the rules. Nothing within `--holdout-margin` of
                               Noe Valley, and no building seen by one of the block's panoramas, is in the sample.

    ~/.village/engine/bay/venv/bin/python engine/bay/house_census.py --out ~/.village/ws4/census/pilot-manifest.json

The manifest and `summary.json` beside it name real buildings and private camera records. They stay out of git: the
program refuses to write inside a repository.
"""

import argparse
import gzip
import hashlib
import json
import math
import re
import struct
import subprocess
import zipfile
from collections import Counter, defaultdict
from functools import lru_cache
from itertools import combinations
from pathlib import Path

import numpy as np
import shapely
from shapely.geometry import LineString, Point, Polygon, shape
from shapely.strtree import STRtree

ENGINE = Path(__file__).resolve().parents[1]
BAY = Path.home() / ".village/engine/bay"
PIN = ENGINE / "sf/pilot/current.json"
PLACES = ENGINE / "sf/places-raw.json.br"

# Lengths are cells of 10 cm in the world's frame (x east, z south) unless a name ends in _m.
TILE = 2500
SIZE_TOP = 2047  # the packed key has 11 bits for a width and for a depth
CORNER_ZERO = 1 << 20
CORNER_TOP = (1 << 21) - 1
SHORT_WALL = 7
STREET, RING_END, EAVE = 2, 4, 128  # a corner's flags in a BAY1 tile
SHOP = 1
CENTRELINE = 300  # a front belongs to a street whose centreline is this near
PARALLEL = 0.8  # cosine between a wall and its street
ON_BLOCK = 20  # wall along a street before a building counts as one of its fronts: more than a bay window's side
ON_WALL = 15
SPLITS = ("clay_powell", "multi_neighbourhood_sample", "noe_holdout")
HELD_OUT = "Noe Valley"
ERAS = ((1906, "to-1906"), (1929, "1907-1929"), (1945, "1930-1945"), (1979, "1946-1979"), (9999, "1980-on"))

DEFAULTS = {
    "radius_m": 25.0,
    "baseline_m": 4.0,
    "angle_deg": 15.0,
    "pass_gap_s": 3600,
    "per_neighbourhood": 12,
    "holdout_margin_m": 100.0,
    "noe_fronts": [24, 40],
    "noe_grade_m": 1.0,
}


# ── Keys ──
def corners_of(extent):
    """[x, z, width, depth] as `facade-colours` writes a key, to (x0, z0, x1, z1) as a tile's own bounds are read."""
    x, z, w, d = extent
    return (x, z, x + w, z + d)


def extent_of(corners):
    x0, z0, x1, z1 = corners
    return (x0, z0, x1 - x0, z1 - z0)


def bounds_of(verts):
    v = np.asarray(verts)[:, :2]
    return (*v.min(0).tolist(), *v.max(0).tolist())


def pack_key(corners):
    """The u64 the architecture table is keyed by. Widths and depths stop at 2,047 cells, corners at ±2^20."""
    x, z, w, d = extent_of(corners)
    corner = lambda v: min(CORNER_TOP, max(0, v + CORNER_ZERO))
    size = lambda v: min(SIZE_TOP, max(0, v))
    return corner(x) << 43 | corner(z) << 22 | size(w) << 11 | size(d)


def saturated(corners):
    """Whether the packed key has lost part of the bounds: it may then also stand for another building."""
    x, z, w, d = extent_of(corners)
    return max(w, d) >= SIZE_TOP or not all(0 < v + CORNER_ZERO < CORNER_TOP for v in (x, z))


def rings_of(verts):
    rings, ring = [], []
    for x, z, flags in verts:
        ring.append((int(x), int(z)))
        if flags & RING_END:
            rings.append(ring)
            ring = []
    return [r for r in (*rings, ring) if len(r) >= 3]


def canonical(verts):
    """The outline's shape whichever corner it starts at and whichever way round it goes."""

    def turned(ring):
        ways = []
        for r in (ring, ring[::-1]):
            low = min(r)
            ways += [r[i:] + r[:i] for i, p in enumerate(r) if p == low]
        return tuple(min(ways))

    rings = [turned(r) for r in rings_of(verts)]
    return (*rings[:1], *sorted(rings[1:]))


class AuditedOutlines(list):
    """Only accepted rows are iterable. Rejected shapes can still contest a parcel."""

    def __init__(self):
        super().__init__()
        self.rejected = []


def audit(raw):
    """One outline per key out of every tile's own rows, and what was wrong with the keys.

    `raw` rows hold `tile` ("x_z"), `verts` ([x, z, flags] rows), `style` and `base`. A building that crosses a seam is
    in several tiles: those copies have the same shape, and the tile holding the building's centre speaks for it. Two
    different shapes under one key are a collision, and all of them are rejected: no order of reading can pick one.
    """
    groups, count, broken = defaultdict(lambda: defaultdict(list)), 0, 0
    for row in raw:
        count += 1
        shape_ = canonical(row["verts"])
        if not shape_:
            broken += 1
            continue
        groups[pack_key(bounds_of(row["verts"]))][shape_].append(row)
    found, collisions, full, copies = AuditedOutlines(), [], [], 0
    for key in sorted(groups):
        shapes = groups[key]
        name = f"{key:016x}"
        bounds = sorted({bounds_of(rows[0]["verts"]) for rows in shapes.values()})
        copies += sum(len(rows) - 1 for rows in shapes.values())
        if any(map(saturated, bounds)):
            full.append({"id": name, "bounds": bounds, "collides": len(shapes) > 1})
        if len(shapes) > 1:
            found.rejected.extend(rows[0]["verts"] for rows in shapes.values())
            collisions.append({"id": name, "bounds": bounds, "shapes": len(shapes), "saturated": any(map(saturated, bounds)),
                               "tiles": sorted({r["tile"] for rows in shapes.values() for r in rows})})
            continue
        ((shape_, rows),) = shapes.items()
        x0, z0, x1, z1 = bounds[0]
        owner = f"{(x0 + x1) // 2 // TILE}_{(z0 + z1) // 2 // TILE}"
        best = min(rows, key=lambda r: (r["tile"] != owner, r["tile"], [list(map(int, v)) for v in r["verts"]], r["style"], r["base"]))
        top = best.get("top")
        if top is None:
            for r in sorted(rows, key=lambda r: (r["tile"] != owner, r["tile"])):
                if r.get("top") is not None:
                    top = r["top"]
                    break
        entry = {"id": name, "bounds": bounds[0], "saturated": saturated(bounds[0]), "verts": best["verts"], "style": best["style"],
                 "base": best["base"], "ring": hashlib.sha256(repr(shape_).encode()).hexdigest()[:16]}
        if top is not None:
            entry["top"] = top
        found.append(entry)
    report = {"raw_rows": count, "broken_rows": broken, "keys": len(groups), "outlines": len(found), "seam_copies": copies,
              "collisions": len(collisions), "outlines_rejected": sum(c["shapes"] for c in collisions),
              "saturated_keys": len(full), "saturated_collisions": sum(f["collides"] for f in full)}
    return found, {**report, "collision_list": collisions, "saturated_list": full}


# ── Walls and fronts ──
def street_walls(verts):
    """The outer ring's walls that look on a street: [x0, z0, x1, z1, normal x, normal z, length], sorted."""
    ring = []
    for v in verts:
        ring.append(tuple(int(n) for n in v))
        if v[2] & RING_END:
            break
    area = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(ring, ring[1:] + ring[:1]))
    out = []
    for a, b in zip(ring, ring[1:] + ring[:1]):
        dx, dz = b[0] - a[0], b[1] - a[1]
        length = math.hypot(dx, dz)
        if a[2] & STREET and length >= SHORT_WALL:
            sign = 1 if area > 0 else -1
            out.append((a[0], a[1], b[0], b[1], sign * dz / length, -sign * dx / length, length))
    return sorted(out)


def fronts_of(walls):
    """Walls that look the same way are one front, bays and steps included. The longest front is first.

    `turn` counts quarter turns from the way the first front looks. Each wall is given as its index in `walls`.
    """
    if not walls:
        return []
    main = max(walls, key=lambda w: (w[6], w[:4]))[4:6]
    sides = defaultdict(list)
    for i, w in enumerate(walls):
        angle = math.atan2(main[0] * w[5] - main[1] * w[4], main[0] * w[4] + main[1] * w[5])
        sides[round(angle / (math.pi / 2)) % 4].append(i)
    order = sorted(sides, key=lambda s: (-sum(walls[i][6] for i in sides[s]), s))
    out = []
    for s in order:
        own = [walls[i] for i in sides[s]]
        total = sum(w[6] for w in own)
        nx, nz = (sum(w[k] * w[6] for w in own) for k in (4, 5))
        size = math.hypot(nx, nz) or 1.0
        out.append({"turn": (s - order[0]) % 4, "walls": sides[s], "length": total, "normal": (nx / size, nz / size),
                    "middle": tuple(sum((w[k] + w[k + 2]) / 2 * w[6] for w in own) / total for k in (0, 1))})
    return out


def has_tile_shop(o):
    """Whether a BAY1 outline carries a baked shopfront (`ground_floor == 1`) with an eligible open street wall."""
    if ((o["style"] >> 20) & 7) != SHOP:
        return False
    ring = []
    for v in o["verts"]:
        ring.append((int(v[0]), int(v[1]), int(v[2])))
        if v[2] & RING_END:
            break
    if len(ring) < 3:
        return False
    for a, b in zip(ring, ring[1:] + ring[:1]):
        if (a[2] & 3) == 3 and ((a[2] >> 24) & 12) == 0 and math.hypot(b[0] - a[0], b[1] - a[1]) >= 12.0:
            return True
    return False


def measured_with_source(o):
    """Eave height, storeys, and height source (`street` | `ring` | `top` | `none`) as the tile has them."""
    storey = max(20, o["style"] & 255)
    high = 0
    source = "none"
    for mask, name in ((STREET | EAVE, "street"), (EAVE, "ring")):
        eaves = sorted((int(v[2]) >> 8 & 0xFFFF ^ 0x8000) - 0x8000 for v in o["verts"] if (v[2] & mask) == mask)
        if eaves:
            cand = eaves[len(eaves) // 2] - o["base"]
            if cand > 0:
                high = cand
                source = name
                break
    if high <= 0 and o.get("top") is not None:
        cand = int(o["top"]) - o["base"]
        if cand > 0:
            high = cand
            source = "top"
    return (round(high / 10, 1), max(1, round(high / storey)), source) if high > 0 else (None, None, "none")


def measured(o):
    """Eave height and storeys as the tile has them: street-wall EAVE vertices, falling back to any ring EAVE, then tile `top`."""
    eave_m, storeys, _ = measured_with_source(o)
    return eave_m, storeys


# ── Panoramas ──
def spread(poses, target):
    """The widest baseline between two of these poses, and the widest angle between them as seen from the wall."""
    far = wide = 0.0
    for a, b in combinations(poses, 2):
        far = max(far, math.hypot(a["x"] - b["x"], a["z"] - b["z"]) / 10)
        p, q = ((c["x"] - target[0], c["z"] - target[1]) for c in (a, b))
        wide = max(wide, abs(math.degrees(math.atan2(p[0] * q[1] - p[1] * q[0], p[0] * q[0] + p[1] * q[1]))))
    return far, wide


def passes(poses, gap_s):
    """How many separate drives these poses come from, and whether that is known.

    Photographs of one drive share its light, its parked cars and its errors, so they cannot check each other. Two are
    held apart only where both name a sequence and a time, the sequences differ and an hour lies between them (one drive
    is often cut into several sequences). A pose that lacks either adds nothing, and leaves the answer unknown unless
    the others already show two drives. Returns (count or None, "independent" | "single" | "unknown", {pose id: pass}).
    """
    known = sorted((p for p in poses if p.get("sequence") and p.get("captured_at")), key=lambda p: (p["captured_at"], p["id"]))
    group = {p["id"]: i for i, p in enumerate(known)}

    def join(a, b):
        low, high = sorted((group[a], group[b]))
        for k, v in group.items():
            if v == high:
                group[k] = low

    first = {}
    for before, p in zip([None, *known], known):
        if before and p["captured_at"] - before["captured_at"] < gap_s * 1000:
            join(before["id"], p["id"])
        join(first.setdefault(p["sequence"], p["id"]), p["id"])
    names = {g: i for i, g in enumerate(sorted(set(group.values())))}
    group = {k: names[g] for k, g in group.items()}
    if len(names) >= 2:
        return len(names), "independent", group
    if not poses or len(known) < len(poses):
        return None, "unknown", group
    return 1, "single", group


def join_poses(outlines, poses, config):
    """Give each outline its `near` pose ids and each of its fronts the poses that stand before it."""
    poses = sorted(poses, key=lambda p: p["id"])
    walls = [(i, f, *o["walls"][w]) for i, o in enumerate(outlines) for f, front in enumerate(o["fronts"]) for w in front["walls"]]
    near, facing = defaultdict(set), defaultdict(set)
    if walls and poses:
        table = np.array(walls, float)
        at = np.array([[p["x"], p["z"]] for p in poses], float)
        lines = shapely.linestrings(table[:, 2:6].reshape(-1, 2, 2))
        w, p = STRtree(shapely.points(at)).query(lines, predicate="dwithin", distance=config["radius_m"] * 10)
        before = ((at[p] - table[w, 2:4]) * table[w, 6:8]).sum(1) > 0
        for i, f, k, ok in zip(table[w, 0].astype(int).tolist(), table[w, 1].astype(int).tolist(), p.tolist(), before.tolist()):
            near[i].add(k)
            if ok:
                facing[i, f].add(k)
    for i, o in enumerate(outlines):
        o["near"] = [poses[k]["id"] for k in sorted(near[i])]
        for f, front in enumerate(o["fronts"]):
            own = [poses[k] for k in sorted(facing[i, f])]
            far, wide = spread(own, front["middle"])
            front.update(poses=own, baseline_m=round(far, 2), angle_deg=round(wide, 1),
                         diverse=len(own) >= 2 and (far >= config["baseline_m"] or wide >= config["angle_deg"]))
            front["passes"], front["independence"], front["pass_of"] = passes(own, config["pass_gap_s"])
        o["facing"] = sorted({p["id"] for f in o["fronts"] for p in f["poses"]})


# ── Records ──
def overlap_join(shapes, others, names):
    """For each shape, [(share of the shape, index into `others`)] with the largest overlap first, then the lowest name."""
    out = [[] for _ in shapes]
    if not len(shapes) or not len(others):
        return out
    shapes, others = np.asarray(shapes, object), np.asarray(others, object)
    i, j = STRtree(others).query(shapes, predicate="intersects")
    share = np.round(shapely.area(shapely.intersection(shapes[i], others[j])) / np.maximum(shapely.area(shapes[i]), 1), 4)
    for a, b, s in zip(i.tolist(), j.tolist(), share.tolist()):
        if s > 0:
            out[a].append((s, b))
    for row in out:
        row.sort(key=lambda r: (-r[0], names[r[1]]))
    return out


def join_parcels(outlines, parcels):
    """Attach each outline's parcel by largest overlap, and say when that parcel cannot speak for this one building."""
    parcels = sorted(parcels, key=lambda p: p["id"])
    names = [p["id"] for p in parcels]
    shapes = [o["shape"] for o in outlines]
    audited = isinstance(outlines, AuditedOutlines)
    if audited:
        shapes.extend(polygon(verts) for verts in outlines.rejected)
    overlaps = overlap_join(shapes, [p["shape"] for p in parcels], names)
    found = overlaps[:len(outlines)]
    on = Counter(names[row[0][1]] for row in found if row)
    # The name tie-break is useful for classification, but cannot settle which
    # parcel owns a second building. Withhold all plausible runners-up as well.
    disputed = {names[j] for row in overlaps for share, j in row[1:] if share >= row[0][0] / 2}
    disputed.update(names[row[0][1]] for row in overlaps[len(outlines):] if row)
    disputed.update(name for name, copies in Counter(names).items() if copies > 1)
    for o, row in zip(outlines, found):
        if not row:
            o["parcel"], o["lot"] = {"status": "missing"}, None
            continue
        share, best = row[0]
        second = row[1][0] if len(row) > 1 else 0.0
        clear = share >= 0.5 and second < share / 2
        many = on[names[best]]
        # A plain subset has lost the collision evidence. Keep its legacy join only.
        o["unit_dispute"] = not audited or names[best] in disputed
        o["lot"] = parcels[best]
        o["parcel"] = {"id": names[best], "share": share, "second_share": second, "buildings": many,
                       "status": "ambiguous" if not clear else "multi_building" if many > 1 else "single"}


def year_of(year):
    """(year or None, what is known). The records write 1900 for a year nobody knew."""
    if not year:
        return None, "missing"
    if year == 1900:
        return None, "uncertain_1900"
    return (year, "known") if 1840 < year <= 2026 else (None, "out_of_range")


def era_of(year):
    return next(name for last, name in ERAS if year <= last) if year else "unknown"


def use_of(lot):
    """What a parcel is for, by the floor areas in the land use layer."""
    if lot is None:
        return "unknown"
    units = lot["units"] or 0
    work, area = max((("office", lot["mips"]), ("industry", lot["pdr"]), ("civic", lot["cie"] + lot["med"]),
                      ("hotel", lot["visitor"]), ("shops", lot["retail"])), key=lambda v: v[1])
    if units and units * 900 >= area * 0.6:
        return "mixed" if lot["retail"] > 0 else "house" if units == 1 else "flats" if units <= 4 else "apartments"
    return work if area > 0 else "unknown"


def unit_facts(o):
    """Parcel evidence for the whole outline. Older lots have only the legacy maximum."""
    if o.get("held_out"):
        return {}
    lot = o["lot"] or {}
    assessor = lot.get("units_assessor")
    land = lot.get("units_land_use")
    agreed = None
    if (type(assessor) is int and type(land) is int and assessor == land > 0
            and o["parcel"]["status"] == "single" and not o.get("saturated")
            and o.get("unit_dispute") is False and lot.get("unit_conflict") is False):
        agreed = assessor
    return {"units_assessor": assessor, "units_land_use": land, "agreed_units": agreed}


def describe(o, ground):
    """The open facts about one outline, in metres. A value nobody recorded is None."""
    lot = o["lot"]
    year, year_status = year_of(lot and lot["year"])
    out = {"year_built": year, "year_status": year_status, "era": era_of(year), "use": use_of(lot),
           "units": lot and lot["units"], "storeys_assessor": (lot and lot["storeys"]) or None,
           "registered_naics": sorted(lot["naics"]) if lot else [], "place_categories": o["categories"], "osm": o["osm"]}
    out.update(unit_facts(o))
    out["eave_m"], out["storeys_measured"], out["eave_source"] = measured_with_source(o)
    outer = np.array(rings_of(o["verts"])[0], float)
    if o["fronts"]:
        nx, nz = o["fronts"][0]["normal"]
        along, deep = outer @ (-nz, nx), outer @ (nx, nz)
        out["width_m"], out["depth_m"] = (round(float(np.ptp(v)) / 10, 1) for v in (along, deep))
        ends = [(w[k], w[k + 1]) for i in o["fronts"][0]["walls"] for w in (o["walls"][i],) for k in (0, 2)]
        levels = [g for p in ends if (g := ground(*p)) is not None]
        out["front_rise_m"] = out["front_slope"] = None
        if len(levels) >= 2:
            rise, run = max(levels) - min(levels), float(np.ptp(np.array(ends) @ (-nz, nx)))
            out["front_rise_m"], out["front_slope"] = round(rise / 10, 2), round(rise / max(run, 10), 3)
    else:
        # No street to measure from: the shorter side is the width. A sliver without area has neither.
        turned = shapely.minimum_rotated_rectangle(o["shape"])
        sides = sorted(a.distance(b) for a, b in zip(corners, corners[1:3])) if (corners := [Point(p) for p in shapely.get_coordinates(turned)]) and turned.area else (None, None)
        out["width_m"], out["depth_m"] = (v and round(v / 10, 1) for v in sides)
        out["front_rise_m"] = out["front_slope"] = None
    levels = [g for p in outer.tolist() if (g := ground(*p)) is not None]
    out["site_relief_m"] = round((max(levels) - min(levels)) / 10, 2) if levels else None
    return out


# ── Streets and blocks ──
def blocks_of(segments):
    """Centrelines joined into blocks that run from one crossing to the next.

    The city cuts a street at every alley that meets it. A block goes on past a street that only ends there or that is a
    blind alley on one side, and stops where another street passes through or its own street forks or ends. Its id is
    its lowest centreline number.
    """
    segments = sorted(segments, key=lambda s: s["cnn"])
    at = defaultdict(list)
    for i, s in enumerate(segments):
        for node in {s["from"], s["to"]}:
            at[node].append(i)
    root = list(range(len(segments)))

    def top(i):
        while root[i] != i:
            i = root[i]
        return i

    for node in sorted(at):
        names = defaultdict(list)
        for i in at[node]:
            names[segments[i]["name"]].append(i)
        leads_on = lambda i: all(len(at[n]) > 1 for n in (segments[i]["from"], segments[i]["to"]))
        for name, own in names.items():
            if len(own) == 2 and sum(leads_on(i) for i in at[node] if i not in own) < 2:
                a, b = sorted(map(top, own))
                root[b] = a
    blocks = {}
    for i, s in enumerate(segments):
        b = blocks.setdefault(top(i), {"id": segments[top(i)]["cnn"], "street": s["name"], "cnn": [], "lines": [], "nodes": Counter(), "areas": set()})
        b["cnn"].append(s["cnn"])
        b["lines"].append(s["line"])
        b["nodes"].update((s["from"], s["to"]))
        b["areas"].update(s["areas"])
    for b in blocks.values():
        b["ends"] = sorted(n for n, times in b["nodes"].items() if times == 1)
    return [blocks[k] for k in sorted(blocks)]


def join_blocks(outlines, blocks):
    """Which blocks each outline has a front on: the nearest centreline that a wall runs along and looks out on, with no
    other building between. A building on two streets that meet is a corner. One that only backs on an alley is not."""
    lines, owner = [], []
    for b, block in enumerate(blocks):
        block["fronts"] = {}
        for line in block["lines"]:
            for a, c in zip(line, line[1:]):
                if a != c:
                    lines.append((*a, *c))
                    owner.append(b)
    walls = [(i, *w) for i, o in enumerate(outlines) for w in o["walls"]]
    if walls and lines:
        table, street = np.array(walls, float), np.array(lines, float)
        middle = (table[:, 1:3] + table[:, 3:5]) / 2
        geometry = shapely.linestrings(street.reshape(-1, 2, 2))
        w, s = STRtree(geometry).query(shapely.points(middle), predicate="dwithin", distance=CENTRELINE)
        run = street[:, 2:4] - street[:, 0:2]
        run /= np.hypot(*run.T)[:, None]
        along = np.abs((table[w, 5:7] * np.stack((-run[s, 1], run[s, 0]), 1)).sum(1)) >= PARALLEL
        w, s = w[along], s[along]
        foot = shapely.get_coordinates(shapely.line_interpolate_point(geometry[s], shapely.line_locate_point(geometry[s], shapely.points(middle[w]))))
        before = ((foot - middle[w]) * table[w, 5:7]).sum(1) > 0
        far = np.round(np.hypot(*(foot - middle[w]).T), 3)
        best = {}
        for k, l, d, ok in zip(w.tolist(), s.tolist(), far.tolist(), before.tolist()):
            if ok:
                best[k] = min(best.get(k, (math.inf, 0, 0)), (d, owner[l], l))
        order = sorted(best)
        ray = shapely.shortest_line(shapely.points(middle[order]), geometry[[best[k][2] for k in order]])
        shapes = np.array([o["shape"] for o in outlines], object)
        r, other = STRtree(shapes).query(ray, predicate="intersects")
        shut = {order[a] for a, b in zip(r.tolist(), other.tolist()) if walls[order[a]][0] != b}
        length = defaultdict(float)
        for k in order:
            if k not in shut:
                length[walls[k][0], best[k][1]] += walls[k][7]
        for (i, b), size in sorted(length.items()):
            if size >= ON_BLOCK:
                blocks[b]["fronts"][outlines[i]["id"]] = round(size / 10, 1)
    on = defaultdict(list)
    for b in blocks:
        for name in b["fronts"]:
            on[name].append(b)
    for o in outlines:
        o["corner"] = any(a["street"] != b["street"] and a["nodes"].keys() & b["nodes"].keys() for a, b in combinations(on[o["id"]], 2))


def grade_of(block, ground):
    """The rise between the lowest and the highest point of a block's centreline, in metres."""
    levels = []
    for line in block["lines"]:
        path = LineString(line)
        points = [path.interpolate(d) for d in np.linspace(0, path.length, max(2, round(path.length / 50)))]
        levels += [g for p in points if (g := ground(p.x, p.y)) is not None]
    return round((max(levels) - min(levels)) / 10, 1) if levels else None


# ── Splits ──
def pick_crossing(blocks, first, second):
    """The blocks that meet where two streets cross."""
    ends = lambda name: {n for b in blocks if b["street"] == name for n in b["ends"]}
    shared = sorted(ends(first) & ends(second))
    return [b for b in blocks if b["street"] in (first, second) and set(b["ends"]) & set(shared)]


def pick_holdout(blocks, by_id, ground, config):
    """The Noe Valley block with the most fronts that three poses face, among those with a slope and a trading corner."""
    low, high = config["noe_fronts"]
    rows = []
    for b in blocks:
        own = [by_id[i] for i in b["fronts"]]
        if not own or any(o["neighbourhood"] != HELD_OUT for o in own):
            continue
        grade = grade_of(b, ground)
        mixed = sum(o["corner"] and o["facts"]["use"] == "mixed" for o in own)
        fits = low <= len(own) <= high and mixed >= 1 and (grade or 0) >= config["noe_grade_m"]
        rows.append({"block": b, "fronts": len(own), "mixed_corners": mixed, "grade_m": grade, "qualifies": fits,
                     "three_pose_fronts": sum(len(o["facing"]) >= 3 for o in own)})
    rows.sort(key=lambda r: (not r["qualifies"], -r["three_pose_fronts"], r["block"]["id"]))
    return rows


def sample(outlines, taken, seen, config):
    """The same number of buildings from every neighbourhood, taking turns over age and use so the common kind cannot fill it."""
    strata = defaultdict(lambda: defaultdict(list))
    for o in outlines:
        front = o["fronts"][0] if o["fronts"] else None
        if (o["id"] in taken or o["held_out"] or o["special"] or o["saturated"] or o["parcel"]["status"] != "single"
                or not front or not front["diverse"] or seen.intersection(o["near"])):
            continue
        strata[o["neighbourhood"]][o["facts"]["era"], o["facts"]["use"]].append(o["id"])
    chosen, report = [], {n: {"eligible": 0, "kinds": 0, "chosen": 0} for n in sorted({o["neighbourhood"] for o in outlines} - {HELD_OUT})}
    lot = lambda name: hashlib.sha256(name.encode()).hexdigest()
    for hood in sorted(strata):
        queues = [sorted(strata[hood][k], key=lot) for k in sorted(strata[hood], key=lambda k: lot(f"{hood}/{k}"))]
        own = []
        for turn in range(max(map(len, queues))):
            own += [q[turn] for q in queues if turn < len(q)]
        own = own[: config["per_neighbourhood"]]
        chosen += own
        report[hood].update(eligible=sum(map(len, queues)), kinds=len(queues), chosen=len(own))
    return sorted(chosen), report


def check_splits(splits, by_id):
    """Raise where a held-out building, or a photograph of one, could reach the fitting set."""
    for a, b in combinations(SPLITS, 2):
        if both := set(splits[a]) & set(splits[b]):
            raise ValueError(f"{a} and {b} share {sorted(both)[:3]}")
    if bad := [i for i in splits["multi_neighbourhood_sample"] if by_id[i]["held_out"]]:
        raise ValueError(f"the sample reaches into {HELD_OUT}: {bad[:3]}")
    if bad := [i for i in splits["clay_powell"] if by_id[i]["neighbourhood"] == HELD_OUT]:
        raise ValueError(f"the first block reaches into {HELD_OUT}: {bad[:3]}")
    views = lambda name: {p for i in splits[name] for p in by_id[i]["near"]}
    if both := views("noe_holdout") & (views("multi_neighbourhood_sample") | views("clay_powell")):
        raise ValueError(f"a fitting split sees the held-out block's panoramas {sorted(both)[:3]}")


# ── The census ──
def counts(outlines):
    """How many of these outlines have poses, and how many have each open fact."""
    main = [o["fronts"][0] for o in outlines if o["fronts"]]
    has = lambda test: sum(bool(test(o)) for o in outlines)
    fact = lambda name: has(lambda o: o["facts"][name] is not None)
    return {
        "outlines": len(outlines),
        "without_area": has(lambda o: not o["shape"].area),
        "with_street_front": len(main),
        "poses_within_radius": {f">={n}": has(lambda o: len(o["near"]) >= n) for n in (1, 2, 3)},
        "poses_facing_a_front": {f">={n}": has(lambda o: len(o["facing"]) >= n) for n in (1, 2, 3)},
        "poses_facing_main_front": {f">={n}": sum(len(f["poses"]) >= n for f in main) for n in (1, 2, 3)},
        "main_front_diverse": sum(f["diverse"] for f in main),
        "main_front_passes": dict(sorted(Counter(f["independence"] for f in main if f["poses"]).items())),
        "distinct_panoramas": len({p for o in outlines for p in o["near"]}),
        "parcel": dict(sorted(Counter(o["parcel"]["status"] for o in outlines).items())),
        "year": dict(sorted(Counter(o["facts"]["year_status"] for o in outlines).items())),
        "use": dict(sorted(Counter(o["facts"]["use"] for o in outlines).items())),
        "facts": {**{n: fact(n) for n in ("units", "storeys_assessor", "storeys_measured", "eave_m", "width_m", "depth_m", "front_slope", "site_relief_m")},
                  **{n: has(lambda o: o["facts"][n]) for n in ("registered_naics", "place_categories", "osm")}},
        "special": has(lambda o: o["special"]), "saturated": has(lambda o: o["saturated"]),
    }


def row_of(o):
    """One building as the manifest has it."""
    front = lambda f: {
        "turn": f["turn"], "length_m": round(f["length"] / 10, 1), "normal": [round(v, 3) for v in f["normal"]],
        "middle_m": [round(v / 10, 2) for v in f["middle"]], "baseline_m": f["baseline_m"], "angle_deg": f["angle_deg"],
        "diverse": f["diverse"], "passes": f["passes"], "independence": f["independence"],
        "poses": [{"id": p["id"], "square": p["square"], "x_m": round(p["x"] / 10, 2), "z_m": round(p["z"] / 10, 2), "pass": f["pass_of"].get(p["id"])} for p in f["poses"]],
    }
    return {"id": o["id"], "bounds": list(o["bounds"]), "extent": list(extent_of(o["bounds"])), "ring": o["ring"], "saturated": o["saturated"],
            "special": o["special"], "survey_id": o["survey_id"], "neighbourhood": o["neighbourhood"], "corner": o["corner"],
            "parcel": o["parcel"], "facts": o["facts"], "poses_within_radius": len(o["near"]), "poses_facing": len(o["facing"]),
            "fronts": [front(f) for f in o["fronts"]]}


def polygon(verts):
    rings = rings_of(verts)
    shape_ = Polygon(rings[0], rings[1:])
    return shape_ if shape_.is_valid else shapely.make_valid(shape_)


def census(raw, poses, parcels, segments, hoods, ground, surveys=(), shops=(), osm=(), config=None):
    """The manifest and the summary. Pure: the same inputs in any order give the same two values.

    poses    id, x, z, square, and sequence and captured_at (ms) where known
    parcels  id, shape, year, units, storeys, retail, mips, pdr, cie, med, visitor, naics
    segments cnn, name, from, to, line [(x, z)], areas (every name a layer gives the neighbourhood)
    hoods    (name, shape)      surveys (id, shape)      shops (category, x, z)      osm (tags, shape)
    ground   (x, z) -> level in cells, or None
    """
    config = {**DEFAULTS, **(config or {})}
    outlines, keys = audit(raw)
    for o in outlines:
        o["shape"], o["walls"], o["special"] = polygon(o["verts"]), street_walls(o["verts"]), bool(o["style"] >> 17 & 3)
        o["fronts"], o["categories"], o["osm"] = fronts_of(o["walls"]), [], {}
    shapes = [o["shape"] for o in outlines]
    join_poses(outlines, poses, config)
    join_parcels(outlines, parcels)

    surveys = sorted(surveys, key=lambda s: s[0])
    for o, row in zip(outlines, overlap_join(shapes, [s[1] for s in surveys], [s[0] for s in surveys])):
        o["survey_id"] = surveys[row[0][1]][0] if row and row[0][0] >= 0.5 else None
    osm = sorted(osm, key=lambda t: json.dumps(t[0], sort_keys=True))
    for o, row in zip(outlines, overlap_join(shapes, [t[1] for t in osm], list(range(len(osm))))):
        o["osm"] = osm[row[0][1]][0] if row and row[0][0] >= 0.5 else {}
    if shops:
        s, i = STRtree(shapes).query(shapely.points([(x, z) for _, x, z in shops]), predicate="dwithin", distance=ON_WALL)
        for a, b in zip(s.tolist(), i.tolist()):
            outlines[b]["categories"] = sorted({*outlines[b]["categories"], shops[a][0]})

    hoods = sorted(hoods, key=lambda h: h[0])
    middle = shapely.point_on_surface(np.array(shapes, object)) if shapes else []
    tree = STRtree([h[1] for h in hoods])
    inside = dict(zip(*map(np.ndarray.tolist, tree.query(middle, predicate="within")[:, ::-1]))) if shapes else {}
    nearest = [inside[i] if i in inside else int(tree.nearest(p)) for i, p in enumerate(middle)]
    held = [h[1] for h in hoods if h[0] == HELD_OUT]
    margin = shapely.union_all(held).buffer(config["holdout_margin_m"] * 10)
    shapely.prepare(margin)
    blocks = blocks_of(segments)
    join_blocks(outlines, blocks)
    # The two layers that name neighbourhoods draw Noe Valley differently. What either calls so is held out.
    also = {i for b in blocks if HELD_OUT in b["areas"] for i in b["fronts"]}
    for o, h, near in zip(outlines, nearest, shapely.intersects(margin, np.array(shapes, object)) if shapes else []):
        o["neighbourhood"], o["held_out"] = hoods[h][0], bool(near) or o["id"] in also
        o["facts"] = describe(o, ground)
    by_id = {o["id"]: o for o in outlines}

    first = pick_crossing(blocks, "CLAY ST", "POWELL ST")
    ranked = pick_holdout(blocks, by_id, ground, config)
    best = ranked[0] if ranked else None
    splits = {"clay_powell": sorted({i for b in first for i in b["fronts"]}), "noe_holdout": sorted(best["block"]["fronts"]) if best else []}
    seen = {p for i in splits["noe_holdout"] for p in by_id[i]["near"]}
    splits["multi_neighbourhood_sample"], spread_ = sample(outlines, {*splits["clay_powell"], *splits["noe_holdout"]}, seen, config)
    check_splits(splits, by_id)

    block = lambda b: {"id": b["id"], "street": b["street"], "cnn": b["cnn"], "grade_m": grade_of(b, ground), "fronts": dict(sorted(b["fronts"].items()))}
    noe = {"status": "qualified" if best and best["qualifies"] else "shortfall" if best else "none",
           "blocks_considered": len(ranked), "blocks_qualified": sum(r["qualifies"] for r in ranked),
           **({k: best[k] for k in ("fronts", "mixed_corners", "grade_m", "three_pose_fronts")} if best else {})}
    drives = lambda name: {p["sequence"] for i in splits[name] for f in by_id[i]["fronts"] for p in f["poses"] if p.get("sequence")}
    noe["drives_shared_with_sample"] = len(drives("noe_holdout") & drives("multi_neighbourhood_sample"))
    detail = {"clay_powell": {"blocks": [block(b) for b in first]}, "noe_holdout": {"blocks": [block(best["block"])] if best else [], "choice": noe},
              "multi_neighbourhood_sample": {"neighbourhoods": spread_}}
    manifest = {"version": 1, "config": config, "rejected_keys": keys.pop("collision_list"), "saturated_keys": keys.pop("saturated_list"),
                "splits": {n: {**detail[n], "buildings": [row_of(by_id[i]) for i in splits[n]]} for n in SPLITS}}
    summary = {"version": 1, "config": config, "keys": keys,
               "panoramas": {"solved": len(poses), "with_sequence_and_time": sum(bool(p.get("sequence") and p.get("captured_at")) for p in poses),
                             "near_an_outline": len({p for o in outlines for p in o["near"]}), "facing_a_front": len({p for o in outlines for p in o["facing"]})},
               "city": {**counts(outlines), "matched_to_survey_id": sum(o["survey_id"] is not None for o in outlines)},
               "splits": {n: counts([by_id[i] for i in splits[n]]) for n in SPLITS}, "sample_neighbourhoods": spread_, "noe_choice": noe}
    return manifest, summary


def encoded(value):
    return (json.dumps(value, indent=1, sort_keys=True, ensure_ascii=False) + "\n").encode()


# ── What is on this disk ──
class Ground:
    """The tiles' own ground, one sample a metre."""

    def __init__(self):
        self.tiles = {}

    def __call__(self, x, z):
        found = self.tiles.get((int(x // TILE), int(z // TILE)))
        if found is None:
            return None
        x0, z0, step, levels = found
        i, j = round((x - x0) / step), round((z - z0) / step)
        return int(levels[j, i]) if 0 <= j < levels.shape[0] and 0 <= i < levels.shape[1] else None


def survey_pin(dist):
    """The pointer of a build of the survey release, which is what a generated city is made from: its far scan finds the
    towers built since. The release this checkout pins may hold generated buildings already, and then names its survey."""
    pin = json.loads(PIN.read_text())
    want = json.loads((PIN.parent / pin["manifest"]).read_text()).get("houses", {}).get("survey", pin["release"])
    live = Path(dist).expanduser() / "sf/current.json"
    got = json.loads(live.read_text())["release"]
    if got != want:
        raise ValueError(f"{dist} is a build of release {got}: the city is made from its survey, {want} (guide/city-pipeline.md)")
    return live


def read_tiles(root, pin):
    """Every outline row of every near tile, and the ground under them."""
    manifest = root / json.loads(pin.read_text())["manifest"]
    level = next(v for v in json.loads(manifest.read_text())["levels"] if v["level"] == 0)
    raw, ground = [], Ground()
    for name, tile in sorted(level["tiles"].items()):
        data = (manifest.parent / tile["path"]).read_bytes()
        h = struct.unpack_from("<16i", data)
        if h[0] != 0x31594142:
            raise ValueError("expected a raw BAY1 tile: " + tile["path"])
        if not h[12]:
            continue
        ground.tiles[tuple(map(int, name.split("_")))] = (h[6], h[7], h[4], np.frombuffer(data, "<i2", h[5] ** 2, 64).reshape(h[5], h[5]).copy())
        tstep, tw, tx0, tz0 = h[8], h[9], h[10], h[11]
        top_grid = np.frombuffer(data, "<i2", tw * tw, 64 + 2 * h[5] ** 2).reshape(tw, tw) if tw > 0 else None
        at = 64 + 2 * h[5] ** 2 + (4 + 2 * (h[15] & 1)) * h[9] ** 2
        rows = np.frombuffer(data, "<i4", 6 * h[12], at).reshape(-1, 6)
        verts = np.frombuffer(data, "<i4", 3 * h[13], at + 24 * h[12]).reshape(-1, 3)
        for start, count, _, _, style, base in rows.tolist():
            vs = verts[start : start + count]
            row = {"tile": name, "verts": vs.tolist(), "style": style, "base": base}
            if top_grid is not None and tstep > 0 and count > 0 and not np.any(vs[:, 2] & EAVE):
                cx = (int(vs[:, 0].min()) + int(vs[:, 0].max())) // 2
                cz = (int(vs[:, 1].min()) + int(vs[:, 1].max())) // 2
                pts = [(cx, cz), *(((int(v[0]) + cx) // 2, (int(v[1]) + cz) // 2) for v in vs)]
                vals = []
                for px, pz in pts:
                    i, j = (px - tx0) // tstep, (pz - tz0) // tstep
                    if 0 <= i < tw and 0 <= j < tw:
                        tv = int(top_grid[j, i])
                        if tv > base:
                            vals.append(tv)
                if vals:
                    vals.sort()
                    row["top"] = vals[len(vals) // 2]
            raw.append(row)
    return raw, ground


@lru_cache
def utm():
    from pyproj import Transformer

    return Transformer.from_crs(4326, 26910, always_xy=True)


def to_cells(lonlat):
    """Longitude and latitude rows into world cells."""
    e, n = utm().transform(*np.asarray(lonlat, float)[:, :2].T)
    return np.stack(((np.asarray(e) - 500000) * 10, (4250000 - np.asarray(n)) * 10), 1)


def cell_shapes(geometries):
    return list(shapely.make_valid(shapely.transform(np.array([shape(g) for g in geometries], object), to_cells))) if geometries else []


def read_poses(photos, coverage):
    """The solved cameras that have a picture on this disk, with the drive each belongs to."""
    import mapbox_vector_tile

    found, records = {}, 0
    for path in sorted(photos.glob("*/cameras.json")):
        files = {p.name for p in path.parent.iterdir()}
        for c in json.loads(path.read_text()):
            records += 1
            if c.get("camera_type") == "spherical" and c.get("computed_rotation") and c.get("computed_geometry") and f"{c['id']}.jpg" in files:
                found.setdefault(str(c["id"]), {"id": str(c["id"]), "square": path.parent.name, "at": c["computed_geometry"]["coordinates"], "captured_at": c.get("captured_at")})
    for path in sorted(coverage.glob("*.mvt")):
        for f in mapbox_vector_tile.decode(path.read_bytes()).get("image", {}).get("features", []):
            if pose := found.get(str(f["properties"]["id"])):
                pose["sequence"] = f["properties"].get("sequence_id")
    poses = [found[k] for k in sorted(found)]
    for p, (x, z) in zip(poses, to_cells([p.pop("at") for p in poses]).tolist() if poses else []):
        p["x"], p["z"] = x, z
    return poses, records


def land_units(value):
    """Keep the historical truncation for use_of, but never round a fraction into evidence."""
    try:
        legacy = int(float(value or 0))
    except (TypeError, ValueError, OverflowError):
        return 0, None
    # The archive uses decimal text. A JSON float may have rounded during decoding.
    if type(value) is int and value >= 0:
        return legacy, value
    if isinstance(value, str) and (match := re.fullmatch(r"([0-9]+)(?:\.0+)?", value.strip())):
        return legacy, int(match[1].lstrip("0") or "0")
    return legacy, None


def read_records(inputs):
    """Parcels, building footprints, street centrelines and OSM building tags of every square, once each."""
    lots, footprints, streets, assessed, trades, osm, conflicts = {}, {}, {}, {}, {}, {}, 0
    disputed = set()
    for archive in sorted(inputs.glob("*.zip")):
        stem = str(archive.with_suffix(""))
        with zipfile.ZipFile(archive) as src:
            layer = lambda name: json.loads(src.read(name + ".geojson"))["features"]
            for f in layer("landuse"):
                p = f.get("properties") or {}
                if p.get("geography_type") != "parcel":
                    continue
                parcel = p.get("mapblklot") or ""
                if not f["geometry"]:
                    disputed.add(parcel)
                    continue
                record = p.get("ludb_id") or ""
                first = lots.setdefault((parcel, record), f)
                if (not str(parcel).strip() or not str(record).strip()
                        or first != f or type(first["properties"].get("resunits")) is not type(p.get("resunits"))):
                    disputed.add(parcel)
            for f in layer("footprints"):
                if f["geometry"]:
                    footprints.setdefault(f["properties"]["sf16_bldgid"], f["geometry"])
            for f in layer("streets"):
                streets.setdefault(f["properties"]["cnn"], f)
        with gzip.open(stem + ".detail.json.gz") as src:
            detail = json.load(src)
        for number, facts in detail["assessor2025"].items():
            first = assessed.setdefault(number, facts)
            conflicts += first != facts
            if first != facts or type(first[1]) is not type(facts[1]):
                disputed.add(number)
        for f in detail["extraDataSF"]:
            footprints.setdefault(f["id"], f["geometry"])
        tags = detail.get("osmBuildingTags", {})
        for number, ring in detail["osmBuildings"]:
            if str(number) in tags:
                osm.setdefault(number, (tags[str(number)], shapely.make_valid(Polygon(ring))))
        with gzip.open(stem + ".json.gz") as src:
            for b in json.load(src)["businesses"]:
                if code := b.get("self_reported_naics_code"):
                    trades[code, *b["location"]["coordinates"][:2]] = None

    number = lambda p, k: float(p.get(k) or 0)
    parcels = []
    names = sorted(lots)
    for name, shape_ in zip(names, cell_shapes([lots[n]["geometry"] for n in names])):
        p = lots[name]["properties"]
        year, units, storeys = assessed.get(name[0], (0, 0, 0))
        legacy, land = land_units(p.get("resunits"))
        assessor = units if name[0] in assessed and type(units) is int and units >= 0 else None
        if not isinstance(units, int) and not (isinstance(units, float) and math.isfinite(units)):
            units = 0
        parcels.append({"id": name[0], "shape": shape_, "year": year, "units": max(units, legacy), "storeys": storeys,
                        "units_assessor": assessor, "units_land_use": land, "unit_conflict": name[0] in disputed,
                        **{k: number(p, k) for k in ("retail", "mips", "pdr", "cie", "med", "visitor")}, "naics": set()})
    if trades:
        rows = sorted(trades)
        t, i = STRtree([p["shape"] for p in parcels]).query(shapely.points(to_cells([r[1:] for r in rows])), predicate="intersects")
        for a, b in zip(t.tolist(), i.tolist()):
            parcels[b]["naics"].add(rows[a][0])
    names = sorted(footprints)
    surveys = list(zip(names, cell_shapes([footprints[n] for n in names])))
    segments = []
    for cnn in sorted(streets):
        p = streets[cnn]["properties"]
        if p.get("layer") != "STREETS" or p.get("active") is not True or not (p.get("f_node_cnn") and p.get("t_node_cnn")):
            continue
        line = [tuple(v) for v in to_cells(streets[cnn]["geometry"]["coordinates"]).round(2).tolist()]
        segments.append({"cnn": cnn, "name": p["streetname"], "from": p["f_node_cnn"], "to": p["t_node_cnn"], "line": line,
                         "areas": sorted({p[k] for k in ("nhood", "analysis_neighborhood") if p.get(k)})})
    return parcels, surveys, segments, [osm[k] for k in sorted(osm)], conflicts


def read_shops(path):
    unpack = "process.stdout.write(require('zlib').brotliDecompressSync(require('fs').readFileSync(process.argv[1])))"
    raw = subprocess.run(["node", "-e", unpack, str(path)], check=True, capture_output=True).stdout
    return sorted((s["c"], s["x"] * 10, s["z"] * 10) for s in json.loads(raw)["shops"])


def outside_git(path):
    """The output names private photographs. Refuse a folder that a commit could pick it up from."""
    path = path.expanduser().resolve()
    if any((p / ".git").exists() for p in path.parents):
        raise SystemExit(f"{path} is inside a git repository. Write the census under ~/.village/ws4/census.")
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", type=Path, default=Path.home() / ".village/ws4/census/pilot-manifest.json", help="the manifest; summary.json goes beside it")
    parser.add_argument("--release", type=Path, default=BAY / "450-city-paint/sf", help="the folder that holds releases/<pin>/tiles")
    parser.add_argument("--radius", type=float, default=DEFAULTS["radius_m"], help="metres from a street wall to a candidate camera")
    parser.add_argument("--per-neighbourhood", type=int, default=DEFAULTS["per_neighbourhood"], help="buildings the sample takes from each")
    parser.add_argument("--holdout-margin", type=float, default=DEFAULTS["holdout_margin_m"], help="metres around Noe Valley the sample keeps clear of")
    args = parser.parse_args()
    out = outside_git(args.out)
    raw, ground = read_tiles(args.release, PIN)
    print(f"{len(raw)} outline rows", flush=True)
    poses, records = read_poses(BAY / "prestage-1867/dense-360", BAY / "prestage-1867/coverage-z14")
    print(f"{len(poses)} solved panoramas of {records} camera records", flush=True)
    parcels, surveys, segments, osm, conflicts = read_records(BAY / "sf-450-city/inputs")
    print(f"{len(parcels)} parcels, {len(surveys)} footprints, {len(segments)} street segments", flush=True)
    areas = json.loads((BAY / "facade-colours/nhoods.geojson").read_text())["features"]
    hoods = list(zip([f["properties"]["nhood"] for f in areas], cell_shapes([f["geometry"] for f in areas])))
    manifest, summary = census(raw, poses, parcels, segments, hoods, ground, surveys, read_shops(PLACES), osm,
                               {"radius_m": args.radius, "per_neighbourhood": args.per_neighbourhood, "holdout_margin_m": args.holdout_margin})
    manifest["release"] = summary["release"] = json.loads(PIN.read_text())["release"]
    summary["records"] = {"parcels": len(parcels), "footprints": len(surveys), "street_segments": len(segments), "camera_records": records,
                          "assessor_conflicts_between_squares": conflicts, "osm_tagged_buildings": len(osm)}
    out.parent.mkdir(parents=True, exist_ok=True)
    for path, value in ((out, manifest), (out.with_name("summary.json"), summary)):
        part = path.with_suffix(".part")
        part.write_bytes(encoded(value))
        part.replace(path)
        print(f"{path}  sha256 {hashlib.sha256(encoded(value)).hexdigest()[:16]}")
    print(encoded(summary).decode())


if __name__ == "__main__":
    main()
