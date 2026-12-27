"""Which ordinary city buildings may get measured roof tiers or rooms, for the offline whole-building work (#2580).

Reads the pinned near tiles, partitions every outline row into physical buildings, and writes one private record for
each with what stops it. It fits nothing, enables nothing and is never shipped: a selection says only that the inputs
are clear, not that a building has a usable plan.

    PY=~/.village/engine/bay/venv/bin/python
    $PY engine/bay/building_selection.py build --dist <built sf> --pins <private>/pins.json --out <private folder>
    $PY engine/bay/building_selection.py check --dist <built sf> --pins <private>/pins.json --out <private folder>
    $PY engine/bay/building_selection.py sample --out <private folder> --kind interior --count 20

`pins.json` names the private evidence and its hashes, so that neither appears here:

    {"release": sha256, "expect": {"rows", "outlines", "aliased"},
     "inputs": {"outlines" | "ledger" | "towers" | "used" | "places" | "heroes" | "landmarks": {"path", "sha256"}}}

A relative path is under `--dist`. `outlines` is the audited ownership index, `ledger` its use table, `towers` the
development source of tall buildings, and `used` lists the ids earlier trials have used:
{"clay": [...], "district": [...], "measured": [...]}. The first two were built or looked at, so nothing within 100 m of
them, or in the same 250 m tile, is untouched. A `measured` one only gave numbers to a citywide study and answers for itself.

An outline in a sealed area keeps only its id, a hash of its shape and its row count. Nothing about its size, height,
place or use is written or counted by class.
"""

import argparse
import gzip
import hashlib
import json
import math
import random
import struct
import subprocess
from collections import Counter, OrderedDict, defaultdict, namedtuple
from pathlib import Path

import numpy as np
import shapely
from shapely.strtree import STRtree

import house_census as hc
from compact_store import split_tile
from evidence_tile import GLASS_BIT, WALL_BIT
from house_protection import photo_wall_starts

FORMAT = "sf-building-selection-1"
KINDS = ("envelope", "interior")
BOTH, ENVELOPE, INTERIOR = KINDS, KINDS[:1], KINDS[1:]

# Every reason, and which of the two uses it stops. A record is eligible for a use only when no reason stops it.
SCOPES = {
    "sealed": BOTH,  # held out for the final judgement
    "aliased_key": BOTH,  # two shapes share this key, so a key cannot name either
    "saturated_key": BOTH,  # the key has lost part of the bounds
    "duplicate_in_tile": BOTH,  # one tile holds the shape twice
    "variant_outline": BOTH,  # copies in different tiles disagree, by what they disagree on
    "variant_frontage": BOTH,
    "variant_eave": BOTH,
    "variant_door": BOTH,
    "variant_detail": BOTH,
    "variant_storey": BOTH,
    "variant_base": BOTH,
    "variant_ground": BOTH,
    "variant_style": BOTH,
    "broken_outline": BOTH,
    "special_form": BOTH,  # an authored shape in the tile itself
    "authored_survey": BOTH,  # a reviewed or corrected building
    "photo_paint": BOTH,  # carries colour or material read from photographs
    "landmark": BOTH,  # within reach of an authored landmark's full bounds
    "tenant": BOTH,  # a real listing stands on this building
    "roof_unseen": BOTH,
    "roof_outlier": BOTH,
    "roof_copies_differ": BOTH,
    "too_many_corners": ENVELOPE,
    "tenant_unplaced": INTERIOR,  # the nearest building to a listing that stands on none
    "business_evidence": INTERIOR,  # a recorded business nearby with no listing to place
    "no_street_door": INTERIOR,
    "tiny_footprint": INTERIOR,
    "low_roof": INTERIOR,
    "storey_pitch": INTERIOR,
}
SEALED_FIELDS = {"id", "shape", "rows", "pool", "reasons", *KINDS}

STEP = 5  # cells between samples of a tile's roof grid
CANOPY = 8  # leaves stand over the sample
NO_SAMPLE, ROOF_OVER = -32768, 22  # core `NONE`, and how far over its base `roof_raster` starts to believe a roof
REACH = 15  # core `OUT`: bays, stoops and awnings stand this far off a wall
MAX_CORNERS, MAX_RINGS = 512, 32  # what the tier fitter takes
DOOR_WALL = 22  # what the floor planner needs of one street wall
CLEAR = 24  # headroom of a floor
PITCH = (24, 60)
MIN_AREA = 2000  # 20 m2
TIER = 80  # a mass this far over the eave is a tier, or something that is not the building
MIN_PATCH = 36  # samples (9 m2) in the smallest tier
SEEN = 0.5
MARGIN = 1000  # 100 m, as `house_census` keeps its holdout clear
SIZES = ((120, "low"), (240, "mid"), (400, "tall"), (math.inf, "tower"))
GROUNDS = {0: "plain", 1: "shop", 2: "garage", 3: "loading", 4: "lobby", 5: "arcade"}

Copy = namedtuple("Copy", "tile row verts wall trim style base marks")


def need(ok, why):
    if not ok:
        raise ValueError(why)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def line(value):
    return (json.dumps(value, separators=(",", ":"), sort_keys=True) + "\n").encode()


def read_pinned(path, want):
    data = Path(path).expanduser().read_bytes()
    need(sha(data) == want, f"changed input: {Path(path).name}")
    return data


# ── Tiles ──
def tile_header(name, data):
    need(len(data) >= 64, f"short tile {name}")
    h = struct.unpack_from("<16i", data)
    x, z = map(int, name.split("_"))
    need(h[0] == 0x31594142 and h[1:4] == (x * hc.TILE, z * hc.TILE, hc.TILE), f"wrong tile header {name}")
    need(h[5] > 1 and h[8] == STEP and h[9] > 1 and h[10] % STEP == h[11] % STEP == 0 and min(h[12:14]) >= 0, f"wrong tile grid {name}")
    return h


def read_rows(name, data):
    """Every outline row of one tile, as stored, with the photo marks that belong to it."""
    h = tile_header(name, data)
    if not h[12]:
        return []
    at = 64 + 2 * h[5] ** 2 + (4 + 2 * (h[15] & 1)) * h[9] ** 2
    points = at + 24 * h[12]
    need(points + 12 * h[13] <= len(data), f"short tile {name}")
    rows = list(struct.iter_unpack("<6i", data[at:points]))
    _, paint = split_tile(data)
    sampled = {struct.unpack_from("<I", p)[0] for p in paint or ()}
    painted = photo_wall_starts(data, rows)
    out = []
    for i, (start, count, wall, trim, style, base) in enumerate(rows):
        need(start >= 0 and count >= 3 and start + count <= h[13], f"wrong corner range in {name}")
        marks = set()
        if style >> 17 & 3:
            marks.add("special")
        if trim & WALL_BIT:
            marks.add("wall_bit")
        if trim & GLASS_BIT:
            marks.add("glass_bit")
        if start in painted:
            marks.add("effective")
        if not sampled.isdisjoint(range(start, start + count)):
            marks.add("samples")
        out.append(Copy(name, i, data[points + 12 * start : points + 12 * (start + count)], wall, trim, style, base, frozenset(marks)))
    return out


def corners(copy):
    return list(struct.iter_unpack("<3i", copy.verts))


def partition(copies):
    """{(key, shape hash): copies}. Tile order and row order do not matter: the copies come back sorted.

    The copy that speaks for a building is in the tile under its middle, else in the first tile by name. That is
    `house_census.audit`'s rule, with the row as the last tie.
    """
    groups = defaultdict(list)
    for c in copies:
        verts = corners(c)
        shape = hc.canonical(verts)
        need(shape and sum(map(len, shape)) == len(verts), f"broken rings in {c.tile} row {c.row}")
        groups[f"{hc.pack_key(hc.bounds_of(verts)):016x}", sha(repr(shape).encode())].append(c)
    for own in groups.values():
        x0, z0, x1, z1 = hc.bounds_of(corners(own[0]))
        middle = f"{(x0 + x1) // 2 // hc.TILE}_{(z0 + z1) // 2 // hc.TILE}"
        own.sort(key=lambda c: (c.tile != middle, c.tile, corners(c), c.style, c.base, c.row))
    return {k: groups[k] for k in sorted(groups)}


def disagreements(copies):
    """What the copies of one shape do not agree on. A finish is taken from each tile's own row, so it only gets a note."""
    first, why, notes = copies[0], set(), set()
    a = corners(first)
    for c in copies[1:]:
        b = corners(c)
        if [v[:2] for v in a] != [v[:2] for v in b]:
            why.add("variant_outline")
        else:
            for change in {p[2] ^ q[2] for p, q in zip(a, b)}:
                for mask, name in ((3, "frontage"), (hc.RING_END, "outline"), (0xFFFF80, "eave"), (12 << 24, "door"), (~(0xFFFF87 | 12 << 24), "detail")):
                    if change & mask:
                        why.add("variant_" + name)
        change = first.style ^ c.style
        for mask, name in ((255 | 1 << 19, "storey"), (7 << 20, "ground"), (~(255 | 15 << 19), "style")):
            if change & mask:
                why.add("variant_" + name)
        if first.base != c.base:
            why.add("variant_base")
        if (first.wall, first.trim) != (c.wall, c.trim):
            notes.add("finish_differs")
    return why, notes


# ── Roofs ──
class Tops:
    """The tiles' roof grids, a few at a time. `load(name)` returns a tile's bytes, or None outside the release."""

    def __init__(self, load, keep=180):
        self.load, self.keep, self.held = load, keep, OrderedDict()

    def grid(self, name):
        if name not in self.held:
            data = self.load(name)
            found = None
            if data is not None:
                h = tile_header(name, data)
                n, at = h[9], 64 + 2 * h[5] ** 2
                need(at + 3 * n * n <= len(data), f"short tile {name}")
                heights = np.frombuffer(data, "<i2", n * n, at).reshape(n, n).copy()
                kinds = np.frombuffer(data, "u1", n * n, at + 2 * n * n).reshape(n, n)
                found = h[10] // STEP, h[11] // STEP, heights, (kinds & CANOPY == 0) & (heights != NO_SAMPLE)
            self.held[name] = found
            if len(self.held) > self.keep:
                self.held.popitem(last=False)
        self.held.move_to_end(name)
        return self.held[name]


def survey_roof(shape, bounds, tops):
    """(heights, open samples inside, samples inside, how many of them overlapping tiles put over 1 m apart). Three grids.

    Each sample comes from the tile that owns its place, never from a neighbour's margin.
    """
    x0, z0, x1, z1 = (v // STEP for v in bounds)
    w, d = x1 - x0 + 1, z1 - z0 + 1
    heights, open_ = np.zeros((d, w), int), np.zeros((d, w), bool)
    side = hc.TILE // STEP
    crops = []
    for i in range(x0 // side, x1 // side + 1):
        for j in range(z0 // side, z1 // side + 1):
            grid = tops.grid(f"{i}_{j}")
            if grid is None:
                continue
            u, v, top, roof = grid

            def cut(a, b, c, e):
                a, c = max(a, x0, u), max(c, z0, v)
                b, e = min(b, x1 + 1, u + top.shape[1]), min(e, z1 + 1, v + top.shape[0])
                if a >= b or c >= e:
                    return None
                return (slice(c - z0, e - z0), slice(a - x0, b - x0)), (slice(c - v, e - v), slice(a - u, b - u))

            if own := cut(i * side, (i + 1) * side, j * side, (j + 1) * side):
                heights[own[0]], open_[own[0]] = top[own[1]], roof[own[1]]
            if every := cut(-math.inf, math.inf, -math.inf, math.inf):
                crops.append((every, top, roof))
    xs, zs = np.meshgrid((np.arange(x0, x1 + 1) + 0.5) * STEP, (np.arange(z0, z1 + 1) + 0.5) * STEP)
    shapely.prepare(shape)
    inside = shapely.contains_xy(shape, xs, zs)
    differ = np.zeros((d, w), bool)
    if len(crops) > 1:
        for (here, there), top, roof in crops:
            both = open_[here] & roof[there]
            differ[here] |= both & (np.abs(heights[here] - top[there]) > 10)
    return heights, inside & open_, inside, int((differ & inside).sum())


def supported(heights, seen, inside):
    """Samples that belong to some 1.5 m square of roof, to within 1.5 m of height.

    A crane, a branch or the strip of a taller neighbour along a lot line has no such square of its own. A sample under
    leaves is unknown, so it does not spoil a square. One outside the outline does.
    """
    low = np.pad(np.where(seen, heights, np.where(inside, 1 << 20, -(1 << 20))), 2, constant_values=-(1 << 20))
    for pick in (np.minimum, np.maximum):
        for axis in (0, 1):
            low = pick(pick(np.roll(low, 1, axis), np.roll(low, -1, axis)), low)
    return seen & (heights <= low[2:-2, 2:-2] + 15)


def ceiling(heights, seen, inside, differ, base, eave):
    """(ceiling, highest sample, reasons, notes). The ceiling leaves out the top 1% of the supported roof, at least 1 m2."""
    raised = seen & (heights >= base + ROOF_OVER)
    ys = np.sort(heights[supported(heights, seen, inside) & raised])[::-1]
    if len(ys) <= 8 or raised.sum() < SEEN * inside.sum():
        return None, None, {"roof_unseen"}, set()
    roof, peak = int(ys[max(4, math.ceil(len(ys) * 0.01))]), int(heights[raised].max())
    why, notes = set(), set()
    if peak - roof > 30:
        notes.add("roof_spike")
    if differ > 0.02 * inside.sum():
        why.add("roof_copies_differ")
    if eave is not None:
        # A real tier over the street eave has a floor's worth of roof.
        if roof > eave + TIER and (ys > eave + TIER).sum() < max(MIN_PATCH, 0.05 * len(ys)):
            why.add("roof_outlier")
        if roof < eave - 20:
            why.add("roof_outlier")
    return roof, peak, why, notes


# ── Evidence ──
def read_index(blob, ledger, release):
    """{(key, shape hash): the audited row}, joined to the parcel use of the anonymous ledger that was frozen with it."""
    rows = [json.loads(v) for v in gzip.decompress(blob).splitlines()]
    head = rows.pop(0)
    need(head["release"] == release and head["ledger"] == sha(ledger) and head["count"] == len(rows), "ownership index of another release")
    uses = [json.loads(v) for v in gzip.decompress(ledger).splitlines()]
    need(len(uses) == len(rows), "ledger and index lengths differ")
    aliased = [r for r in rows if r[6] == "collision"]
    ordinary = [r for r in rows if r[6] != "collision"]
    out = {}
    for row, use in zip(aliased + ordinary, uses):
        key, shape, bounds, _, copies, _, bake, coarse, flags, hits, clay = row[:11]
        need((bake == "collision") == (use[4] == "collision") and hits == len(use[7]) and clay == use[8], "ledger order")
        need(bake == "collision" or flags == use[6] and coarse == (use[1] if use[1] in ("house", "flats", "apartments") else "other"), "ledger order")
        need((key, shape) not in out, "one outline indexed twice")
        out[key, shape] = {"bounds": tuple(bounds), "copies": {(t, r) for t, r in copies}, "flags": set(flags), "hits": hits, "clay": clay,
                           "use": use[1], "aliased": bake == "collision"}
    return out


def landmark_boxes(heroes, landmarks):
    """Every landmark's full reach as the page computes it, the ones only shown at night included."""
    script = """
import {readFileSync as read} from 'node:fs'
import {splitLandmarkBundle, computeLandmarkBoxes} from './page/bay/landmark-demand.ts'
const heroes = JSON.parse(read(process.argv[1])).map(({only, ...h}) => h)
const {meta} = splitLandmarkBundle(Uint8Array.from(read(process.argv[2])).buffer)
const boxes = computeLandmarkBoxes(heroes, meta)
if (boxes.length !== meta.length) throw Error('landmark without a place')
console.log(JSON.stringify(boxes.map(b => [b.minX, b.minZ, b.maxX, b.maxZ])))"""
    ran = subprocess.run(["node", "--input-type=module", "-e", script, str(heroes), str(landmarks)], cwd=hc.ENGINE, check=True, capture_output=True)
    boxes = json.loads(ran.stdout)
    need(boxes and all(len(b) == 4 and all(isinstance(v, int) for v in b) for b in boxes), "landmark bounds")
    return boxes


def cross_check(groups, index):
    """The audited index must describe exactly these rows. Any drift stops the build, it never drops a building."""
    need(groups.keys() == index.keys(), f"index and tiles name different outlines: {len(groups.keys() ^ index.keys())}")
    keys = Counter(k for k, _ in groups)
    for (key, shape), copies in groups.items():
        row, tiles = index[key, shape], {c.tile for c in copies}
        need(row["copies"] == {(c.tile, c.row) for c in copies} and len(row["copies"]) == len(copies), "index and tiles place a building differently")
        need(row["bounds"] == hc.bounds_of(corners(copies[0])) and row["aliased"] == (keys[key] > 1), "index bounds differ")
        if row["aliased"]:
            continue
        have = set().union(*(c.marks for c in copies))
        for name, yes in (("cross_tile", len(tiles) > 1), ("same_tile", len(copies) > len(tiles)), ("saturated", hc.saturated(row["bounds"])),
                          ("different_vertices_or_flags", len({c.verts for c in copies}) > 1),
                          ("different_style_or_base", len({(c.style, c.base) for c in copies}) > 1),
                          *((m, m in have) for m in ("special", "wall_bit", "glass_bit", "effective", "samples"))):
            need((name in row["flags"]) == yes, f"index disagrees on {name}")


# ── Records ──
def outline_shape(verts):
    """The polygon, and whether the survey rings already are one."""
    rings = hc.rings_of(verts)
    if sum(map(len, rings)) != len(verts):
        return None, False
    shape = shapely.Polygon(rings[0], rings[1:])
    return shape, bool(shape.is_valid and shape.area > 0)


def geometry(copies, tops):
    """One unsealed building as its tiles have it: (record fields, reasons, notes, polygon or None)."""
    best = copies[0]
    verts = [list(v) for v in corners(best)]
    why, notes = disagreements(copies)
    if len({c.tile for c in copies}) < len(copies):
        why.add("duplicate_in_tile")
    bounds = hc.bounds_of(verts)
    if hc.saturated(bounds):
        why.add("saturated_key")
    marks = set().union(*(c.marks for c in copies))
    if "special" in marks:
        why.add("special_form")
    if marks & {"wall_bit", "glass_bit", "effective", "samples"}:
        why.add("photo_paint")
    rings = sum(1 for v in verts[:-1] if v[2] & hc.RING_END) + 1
    if len(verts) > MAX_CORNERS or rings > MAX_RINGS:
        why.add("too_many_corners")
    eave_m, _, source = hc.measured_with_source({"verts": verts, "style": best.style, "base": best.base})
    eave = None if eave_m is None else best.base + round(eave_m * 10)
    storey = max(20, best.style & 255) * (3 if best.style >> 19 & 1 else 1)
    shape, sound = outline_shape(verts)
    roof = peak = None
    if not sound:
        why.add("broken_outline")
    else:
        roof, peak, bad, more = ceiling(*survey_roof(shape, bounds, tops), best.base, eave)
        why |= bad
        notes |= more
        if shape.area < MIN_AREA:
            why.add("tiny_footprint")
    if not any(w[6] >= DOOR_WALL for w in hc.street_walls(verts)):
        why.add("no_street_door")
    if roof is not None and roof - best.base < CLEAR:
        why.add("low_roof")
    if roof is not None and roof - best.base >= storey + CLEAR and not PITCH[0] <= storey <= PITCH[1]:
        why.add("storey_pitch")
    ground = best.style >> 20 & 7
    fields = {
        "base": best.base, "roof": roof, "peak": peak, "eave": eave, "eave_source": source, "bounds": list(bounds), "verts": verts,
        "copies": [[c.tile, c.row] for c in copies], "style": best.style, "wall": best.wall, "trim": best.trim, "storey": storey,
        "module": max(16, best.style >> 8 & 255), "home": bool(best.style >> 16 & 1), "ground": GROUNDS.get(ground, "unknown"),
        "door": "recorded" if any(v[2] >> 24 & 8 and v[2] & 2 for v in verts) else "inferred",
        "size": next(name for top, name in SIZES if roof - best.base < top) if roof is not None else "unknown",
        "group": f"{(bounds[0] + bounds[2]) // 2 // hc.TILE}_{(bounds[1] + bounds[3]) // 2 // hc.TILE}",
    }
    return fields, why, notes, shape if sound else None


def survey(groups, index, boxes, listings, towers, used, tops):
    """All records in (key, shape) order. `listings` are cells [(x, z)] and carry no name or trade."""
    need(set(used) == {"clay", "district", "measured"}, "used ids need the three known lists")
    aliased = {k for k, n in Counter(k for k, _ in groups).items() if n > 1}
    sets = {i: "clay" for i in used["clay"]} | {k: "clay" for (k, _), r in index.items() if r["clay"]}
    sets = {i: "district" for i in used["district"]} | sets | {i: "towers" for i in towers}
    seen = set(used["measured"])
    need((sets.keys() | seen) <= {k for k, _ in groups}, "a used building is not in this release")
    sealed = {k for k, r in index.items() if "protected_area" in r["flags"]}
    need(not {k for k, _ in sealed} & towers.keys(), "a tower of the development source is sealed")

    records, shapes, order = {}, {}, sorted(groups, key=lambda k: (groups[k][0].tile, k))
    for at in order:
        key, copies = at[0], groups[at]
        record = {"id": key, "shape": at[1][:16], "rows": len(copies)}
        if at in sealed:
            records[at] = {**record, "pool": "sealed", "why": {"sealed"}}
            continue
        if key in aliased:
            # Nobody checked which area these stand in, and a key cannot tell them apart. Say nothing more.
            records[at] = {**record, "pool": "unresolved", "why": {"aliased_key"}}
            continue
        fields, why, notes, shape = geometry(copies, tops)
        flags = index[at]["flags"]
        if key in towers:
            need(towers[key] == (fields["base"], fields["verts"]), "the tower development source has another outline")
        if flags & {"reviewed", "override", "cleared"}:
            why.add("authored_survey")
        x0, z0, x1, z1 = fields["bounds"]
        reach = (x0 - REACH, z0 - REACH, x1 + REACH, z1 + REACH)
        if flags & {"landmark_bounds", "landmark_reach"} or any(reach[0] <= X and reach[1] <= Z and reach[2] >= x and reach[3] >= z for x, z, X, Z in boxes):
            why.add("landmark")
        if index[at]["hits"]:
            why.add("tenant")
        if flags & {"source_category", "original_anchor"}:
            why.add("business_evidence")
        if "no_shop_rule" in flags:
            notes.add("no_shop_rule")
            if fields["ground"] == "shop":
                fields["ground"] = "plain"
        if fields["ground"] == "shop":
            notes.add("generic_shop")
        records[at] = {**record, **fields, "use": index[at]["use"], "why": why, "notes": notes}
        shapes[at] = shape if shape is not None else shapely.box(*fields["bounds"])

    # Listings: on a building they are its tenants. One that stands on none still belongs to somebody close by. A sealed
    # building can own one, so look at all of them, but only write about the others.
    every = {at: shapes.get(at) or shapely.box(*hc.bounds_of(corners(groups[at][0]))) for at in groups}
    names = list(every)
    tally = Counter(listings=len(listings))
    if listings:
        tree, points = STRtree(list(every.values())), shapely.points(listings)
        p, b = tree.query(points, predicate="dwithin", distance=hc.ON_WALL)
        for i in b.tolist():
            records[names[i]]["why"].add("tenant")
        rest = np.setdiff1d(np.arange(len(listings)), p)
        tally["listings_on_buildings"] = len(listings) - len(rest)
        if len(rest):
            for i in tree.query_nearest(points[rest])[1].tolist():
                records[names[i]]["why"].add("tenant_unplaced")

    # A development building, and all within 100 m of one or of a sealed building, cannot count as unseen.
    near = STRtree([every[at] for at in groups if at in sealed or at[0] in sets and at[0] not in aliased])
    free = [at for at in groups if "pool" not in records[at] and at[0] not in sets]
    close = {free[i] for i in near.query([every[at] for at in free], predicate="dwithin", distance=MARGIN)[0].tolist()} if len(near) and free else set()
    # Only a whole tile can be unseen: one building of it that was looked at shows the street the others stand on.
    spoiled = {records[at]["group"] for at in groups if "group" in records[at] and (at in close or at[0] in sets)}
    out = []
    for at in groups:
        r = records[at]
        why, notes = r.pop("why"), r.pop("notes", set())
        if r.get("pool") in ("sealed", "unresolved"):
            why = {"sealed"} if r["pool"] == "sealed" else {"aliased_key"}
        else:
            if at[0] in sets:
                r["pool"], r["set"] = "development", sets[at[0]]
            else:
                r["pool"] = "buffer" if r["group"] in spoiled or at[0] in seen else "untouched"
            if "tenant" in why:
                why -= {"business_evidence", "tenant_unplaced"}
            r["notes"] = sorted(notes)
        need(why <= SCOPES.keys(), "unknown reason")
        r["reasons"] = sorted(why)
        for kind in KINDS:
            r[kind] = not any(kind in SCOPES[w] for w in why)
        out.append(r)
    return out, tally


def audit(records):
    """Check finished records without the state that made them. Raises on the first fault, else returns the row totals."""
    last, eligible, rows = ("", ""), set(), 0
    for r in records:
        at = r["id"], r["shape"]
        need(at > last, "records out of order or repeated")
        last, rows = at, rows + r["rows"]
        need(set(r["reasons"]) <= SCOPES.keys() and all(r[k] == (not any(k in SCOPES[w] for w in r["reasons"])) for k in KINDS), "eligibility without its reasons")
        if r["pool"] in ("sealed", "unresolved"):
            need(r.keys() == SEALED_FIELDS and not r["envelope"] and not r["interior"], "a withheld building says too much")
            need(r["reasons"] == [{"sealed": "sealed", "unresolved": "aliased_key"}[r["pool"]]], "a withheld building gives its reasons")
            continue
        need(r["pool"] in ("development", "buffer", "untouched") and ("set" in r) == (r["pool"] == "development"), "unknown pool")
        need(len(r["copies"]) == r["rows"] == len({(t, n) for t, n in r["copies"]}), "copies do not add up")
        need(tuple(r["bounds"]) == hc.bounds_of(r["verts"]) and f"{hc.pack_key(r['bounds']):016x}" == r["id"], "identity does not match the outline")
        if r["envelope"] or r["interior"]:
            need(r["id"] not in eligible and not hc.saturated(r["bounds"]), "ambiguous key selected")
            eligible.add(r["id"])
            need(r["verts"][-1][2] & hc.RING_END and type(r["roof"]) is int and r["roof"] > r["base"], "incomplete selected outline")
    return {"rows": rows, "eligible": len(eligible)}


def coverage(records, tally):
    """Counts only. The sealed total is one number."""
    known = [r for r in records if r["pool"] not in ("sealed", "unresolved")]
    out = {"outlines": len(records), "rows": sum(r["rows"] for r in records), "pools": Counter(r["pool"] for r in records),
           "listings": tally, "reasons": Counter(w for r in records for w in r["reasons"]), "notes": Counter(n for r in known for n in r["notes"]),
           "street_eave_40m": sum(r["eave"] is not None and r["eave"] - r["base"] >= 400 for r in known)}
    for kind in KINDS:
        stops = [([w for w in r["reasons"] if kind in SCOPES[w]], r) for r in known]
        table = defaultdict(Counter)
        for why, r in stops:
            for label in ("all", "size/" + r["size"], "use/" + r["use"], f"size/{r['size']}/use/{r['use']}", "pool/" + r["pool"], f"pool/{r['pool']}/size/{r['size']}"):
                table[label]["outlines"] += 1
                table[label]["available"] += not why
        out[kind] = {"table": table, "only_reason": {s: Counter(w[0] for w, r in stops if len(w) == 1 and s in ("all", r["size"])) for s in ("all", *(n for _, n in SIZES), "unknown")}}
    out["untouched_groups"] = len({r["group"] for r in known if r["pool"] == "untouched"})
    out["both"] = sum(r["envelope"] and r["interior"] for r in known)
    return out


# ── Using a selection ──
def read(folder, release=None):
    """Every record, after checking the file."""
    folder = Path(folder).expanduser()
    manifest = json.loads((folder / "manifest.json").read_bytes())
    need(manifest["format"] == FORMAT and release in (None, manifest["release"]), "a selection of another format or release")
    records = [json.loads(v) for v in gzip.decompress(read_pinned(folder / "buildings.jsonl.gz", manifest["sha256"])).splitlines()]
    need(len(records) == manifest["outlines"], "short selection")
    audit(records)
    return records


def load(folder, kind, pools=("development",), sets=None, release=None):
    """Eligible records. Development only unless the caller names another pool."""
    need(kind in KINDS, "name envelope or interior")
    pools = (pools,) if isinstance(pools, str) else tuple(pools)
    need(pools and set(pools) <= {"development", "buffer", "untouched"}, "that pool cannot be selected from")
    return [r for r in read(folder, release) if r[kind] and r["pool"] in pools and (sets is None or r.get("set") in sets)]


def doorless(folder, release=None):
    """Buildings that only the missing street wall keeps from rooms, for `fit_rooms --doorless`. In no pool that is unseen.

    This is a list of its own. Its records stay ineligible, so `load` never returns one, and a door still has to be found.
    """
    return [r for r in read(folder, release) if r["reasons"] == ["no_street_door"] and r["pool"] in ("development", "buffer")]


def sample(records, count, seed="1", by=("size", "use")):
    """The same `count` buildings for a seed whatever order they arrive in: one from each stratum in turn."""
    need(all(r["envelope"] or r["interior"] for r in records), "sample eligible buildings only")
    strata = defaultdict(list)
    for r in sorted(records, key=lambda r: sha(f"{seed}/{r['id']}".encode())):
        strata[tuple(str(r[k]) for k in by)].append(r)
    turns = sorted((n, s) for s, own in strata.items() for n in range(len(own)))
    return [strata[s][n] for n, s in turns[:count]]


# ── The city ──
def build(dist, pins, seed=None):
    """(compressed records, manifest, coverage). `seed` shuffles the tiles and rows, which must change nothing."""
    dist, spec = Path(dist).expanduser(), pins["inputs"]
    paths = {k: Path(v["path"]).expanduser() if Path(v["path"]).expanduser().is_absolute() else dist / v["path"] for k, v in spec.items()}
    data = {k: read_pinned(paths[k], v["sha256"]) for k, v in spec.items()}
    pin, live = json.loads(hc.PIN.read_bytes()), json.loads((dist / "sf/current.json").read_bytes())
    need(pin["release"] == live["release"] == pins["release"] and pin["manifest"] == live["manifest"], "not the pinned release")
    manifest = dist / "sf" / pin["manifest"]
    [tiles] = [v["tiles"] for v in json.loads(read_pinned(manifest, pin["release"]))["levels"] if v["level"] == 0]

    def tile(name):
        return read_pinned(manifest.parent / tiles[name]["path"], tiles[name]["sha256"]) if name in tiles else None

    order, copies, rng = sorted(tiles), [], random.Random(seed)
    if seed is not None:
        rng.shuffle(order)
    for name in order:
        rows = read_rows(name, tile(name))
        if seed is not None:
            rng.shuffle(rows)
        copies += rows
    total = len(copies)
    groups = partition(copies)
    del copies
    index = read_index(data.pop("outlines"), data.pop("ledger"), pin["release"])
    cross_check(groups, index)
    print(f"{total} rows, {len(groups)} outlines agree with the index", flush=True)
    towers = {b["id"]: (b["base"], b["verts"]) for s in (json.loads(data["towers"]),) for v in s["splits"].values() for b in v["buildings"]}
    need(json.loads(data["towers"])["release"] == pin["release"], "tower source of another release")
    listings = [(s["x"] * 10, s["z"] * 10) for s in json.loads(data["places"])["shops"]]
    records, tally = survey(groups, index, landmark_boxes(paths["heroes"], paths["landmarks"]), listings, towers, json.loads(data["used"]), Tops(tile))
    found = {"rows": audit(records)["rows"], "outlines": len(records), "aliased": sum(r["pool"] == "unresolved" for r in records)}
    need(found["rows"] == total and found == pins["expect"], f"the partition changed: {found}")
    blob = gzip.compress(b"".join(map(line, records)), 6, mtime=0)
    about = {"format": FORMAT, "release": pin["release"], "sha256": sha(blob), **found, "inputs": {k: v["sha256"] for k, v in spec.items()}, "scopes": SCOPES,
             "runtime_enabled": False}
    return blob, about, coverage(records, tally)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("do", choices=("build", "check", "sample"))
    parser.add_argument("--out", type=Path, required=True, help="private folder, outside every repository")
    parser.add_argument("--dist", type=Path, help="the built city that holds sf/ and bay/")
    parser.add_argument("--pins", type=Path, help="private inputs and their hashes")
    parser.add_argument("--kind", choices=KINDS, default="interior")
    parser.add_argument("--pool", default="development")
    parser.add_argument("--count", type=int, default=20)
    parser.add_argument("--seed", default="1")
    args = parser.parse_args()
    out = hc.outside_git(args.out / "manifest.json").parent
    if args.do == "sample":
        for r in sample(load(out, args.kind, args.pool), args.count, args.seed):
            print(r["id"], r["size"], r["use"], r["group"])
        return
    if not args.dist or not args.pins:
        parser.error("build and check need --dist and --pins")
    blob, about, counts = build(args.dist, json.loads(args.pins.read_bytes()), 2580 if args.do == "check" else None)
    files = {"buildings.jsonl.gz": blob, "manifest.json": hc.encoded(about), "coverage.json": hc.encoded(counts)}
    for name, value in files.items():
        if args.do == "check":
            need((out / name).read_bytes() == value, f"{name} differs in another reading order")
            continue
        out.mkdir(parents=True, exist_ok=True, mode=0o700)
        part = out / (name + ".part")
        part.write_bytes(value)
        part.chmod(0o600)
        part.replace(out / name)
    print(args.do, about["sha256"], "envelopes", counts["envelope"]["table"]["all"]["available"], "interiors", counts["interior"]["table"]["all"]["available"])


if __name__ == "__main__":
    main()
