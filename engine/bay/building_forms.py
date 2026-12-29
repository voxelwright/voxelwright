"""The record of a building that is more than a plain lot (#2580): its true outline, its masses, and what is known of its
look, for the one house generator (`HSE1` + `HSV1`, engine/core/src/houses/form.rs).

Nothing is refused. A broken outline, a poor scan or an unknown year only leaves more to the style.

    PY=~/.village/engine/bay/recon-1867/venv/bin/python
    $PY engine/bay/building_forms.py --dist <built sf> --sites <folder of tower_sites.py> --facts facts.json \\
        --study photo-study.json --out city.hse [--reads reads.json] [--near x,z,cells] [--ids id,id]
"""
import argparse
import collections
import json
import math
import os
import struct
import subprocess
from pathlib import Path

import numpy as np
import shapely
from shapely.strtree import STRtree

import bake_houses as bh
import building_masses as bm
import house_census as hc
from tower_sites import polygon

QUARTER = 4  # quarter cells in a cell
STYLES = dict(edwardian=0, brick=1, stucco=2, victorian=3, modern=4, stepped=5, postwar=6, dark=7, postmodern=8, curtain=9, residential=10, works=11)
# What its street storey is for (`HouseTrade`).
SHOPS, GARAGES, LOBBY, STOOP = 0, 1, 2, 4
TALL = 240  # dm: from here on it is told by its height and its year, under it by its use first
USES = dict(rooms=0, plant=1, mast=2)
MOST_CORNERS, MOST_VOLUMES = 160, 24
LEAST = 100  # square cells: less is a line on the survey's map, with nothing standing on it
# dm: a step less than this is the scan's, not the building's.
PLUMB = 5
# The cosine of the sharpest corner a building has: 20 degrees. The thinnest wedges on Market Street are of 35.
SHARPEST = math.cos(math.radians(20))
CITY = "sf"


def grey(step):
    return 1 + step


def colour(hue, tone):
    return 16 + hue * 10 + tone


# What a reader of photographs calls a wall or a pane, in the world's palette (kinds.rs).
SOLID = dict(sand=colour(2, 7), grey=grey(3), ivory=colour(3, 0), white=grey(1), charcoal=grey(12), silver=grey(2), brown=colour(1, 9), rust=colour(1, 8))
GLASS = dict(clear=colour(13, 9), blue=colour(14, 8), smoke=grey(12), bronze=colour(2, 6), green=colour(10, 9))


# ── What it is ──
def verdict(photos):
    """What most photographs of a building say, trait by trait."""
    out = {}
    for trait in ("wall", "lights", "solid", "glass", "share"):
        said = collections.Counter(p["answer"].get(trait) for p in photos if p["answer"].get(trait))
        if said:
            # A tower with stone on one side and glass on the other is known by its stone.
            out[trait] = min(said, key=lambda k: (-said[k], k in ("curtain", "silver", "clear"), k))
    return out


def style_of(site, year, use, seen, roll):
    """(style, variant) by what photographs show, else by its year and use, else by its size."""
    tall, wall, paned = site["high"], seen.get("wall"), {"single": 1, "paired": 2, "grouped": 3}.get(seen.get("lights"), 0)
    dark = seen.get("solid") in ("charcoal", "brown")
    if wall == "balcony":
        return "residential", 1
    if wall == "curtain":
        return "curtain", 0
    if wall == "ribbon":
        return "postwar", 2
    if wall == "piers":
        return ("dark", 1) if dark else ("postwar", 3)
    if wall == "frame":
        return ("dark", 1) if dark else ("postwar", 2 if seen.get("lights") == "continuous" else 1)
    if wall == "punched" and (year or 0) >= 1978:
        return "postmodern", 1
    if wall == "punched" and (year or 1925) <= 1945:
        return "stepped", 0 if seen.get("share") == "little" else paned
    if wall == "punched":
        return "postwar", 4
    if year is None:
        # Old lots are small, and what is broad and high was put together out of several of them since.
        year = 1915 + int(roll * 24) if tall < 500 or site["area"] < 700 and tall < 800 else 1955 + int(roll * 62)
    if use in ("apartments", "flats", "house", "hotel") and year >= 1950:
        return ("residential", 0) if year < 1996 or roll < 0.4 else ("curtain", 0)
    if year <= 1945:
        return "stepped", 0
    if year < 1963:
        return "postwar", 0
    if year < 1979:
        return ("dark", 0) if tall > 450 and roll < 0.55 else ("postwar", 0)
    return ("postmodern", 0) if year < 1997 else ("curtain", 0)


def low_style(site, year, use, shop, roll):
    """(style, variant, street storey) of a building of a few floors, by its use, its year and its size."""
    high, broad = max(site["high"], site["eave"]), site["area"] > 700
    if use == "unknown":
        use = "shops" if shop else "house" if site["home"] and site["area"] < 260 else "flats" if site["home"] and not broad else "industry" if broad and high < 130 else "mixed"
    if year is None:
        # Most of the city's small lots were built up between the fire and the war.
        year = 1895 + int(roll * 55) if not broad else 1920 + int(roll * 60)
    if use == "industry":
        return "works", 0, LOBBY
    if use in ("house", "flats") or use == "apartments" and high < 130 and not broad:
        style = "victorian" if year < 1906 else "edwardian" if year < 1924 else "stucco" if year < 1952 else "modern"
        return style, 0, SHOPS if shop else GARAGES if year > 1922 or roll < 0.55 else STOOP
    street = SHOPS if shop or use in ("shops", "mixed", "hotel") else STOOP
    if use == "apartments":
        return ("residential", 0, street) if year >= 1955 else ("brick" if roll < 0.45 else "stepped", 0, street)
    if year < 1946:
        return ("brick" if roll < 0.55 else "stepped"), 0, street
    return ("postwar", 0, street) if year < 1996 else ("curtain" if roll < 0.5 else "postwar", 0, street)


# ── Where it stands ──
def blunt(shape):
    """An outline without needles: a wall that runs out, or in, and doubles back on itself is the scan's scribble. Its windows
    and the dark behind them stood out of its other side."""
    def loop(ring):
        pts = [np.array(p) for p in shapely.get_coordinates(ring)[:-1]]
        i, calm = 0, 0
        while calm < len(pts) > 3:
            i %= len(pts)
            u, v = pts[i - 1] - pts[i], pts[(i + 1) % len(pts)] - pts[i]
            if np.dot(u, v) >= SHARPEST * np.hypot(*u) * np.hypot(*v):
                pts.pop(i)
                i, calm = i - 1, 0
            else:
                i, calm = i + 1, calm + 1
        return pts
    outer = loop(shape.exterior)
    if len(outer) < 3:
        return shape
    out = bm.biggest(shapely.make_valid(shapely.Polygon(outer, [h for h in map(loop, shape.interiors) if len(h) > 2])))
    return out if out.area > 0.9 * shape.area else shape


def clean(shape):
    """The outline without the survey's scribble: bays, piers and copies of a corner."""
    shape = bm.biggest(shape)
    for slack in (5, 8, 12, 20):
        plain = bm.biggest(shapely.make_valid(shape.simplify(slack)))
        if shapely.get_num_coordinates(plain) <= 48 or slack == 20:
            break
    courts = [r for r in plain.interiors if shapely.Polygon(r).area > 900 and not shapely.Polygon(r).buffer(-9).is_empty]
    plain = shapely.Polygon(plain.exterior, courts)
    # A notch no deeper than a pier is one.
    for by in (6, -6):
        flat = bm.biggest(shapely.make_valid(plain.buffer(by, join_style="mitre", mitre_limit=3).buffer(-by, join_style="mitre", mitre_limit=3)))
        if not flat.is_empty and abs(flat.area - plain.area) < 0.06 * plain.area and shapely.get_num_coordinates(flat) <= shapely.get_num_coordinates(plain):
            plain = flat
    plain = blunt(bm.biggest(shapely.make_valid(plain.simplify(4))))
    return plain if plain.area > 0.8 * shape.area else blunt(shape)


def plumb(ring, root):
    """An upper outline whose walls go straight up where the scan has them less than half a metre off the wall below."""
    base, corners = root.exterior, shapely.get_coordinates(root.exterior)[:-1]
    out = []
    for at in shapely.get_coordinates(shapely.Polygon(ring).exterior)[:-1]:
        far = np.hypot(*(corners - at).T)
        on = base.interpolate(base.project(shapely.Point(at)))
        if far.min() < PLUMB * 1.5:
            at = corners[far.argmin()]
        elif math.dist(at, (on.x, on.y)) < PLUMB:
            at = np.array([on.x, on.y])
        out.append(tuple(at))
    moved = bm.biggest(shapely.make_valid(shapely.Polygon(out)))
    own = shapely.Polygon(ring)
    return blunt(moved if moved.area > 0.9 * own.area else own)


class City:
    """The rows round a building, for the ground at its walls and the neighbours that stand against them."""

    def __init__(self, rows, ground):
        self.ground = ground
        self.ids, self.shapes, self.tops, self.street = [], [], [], []
        for key, row in rows.items():
            shape = polygon(row["verts"])
            high = hc.measured(row)[0]
            if shape.is_empty or high is None:
                continue
            self.ids.append(key)
            self.shapes.append(shape)
            self.tops.append(row["base"] + round(high * 10))
            self.street += [shapely.LineString([w[:2], w[2:4]]) for w in hc.street_walls(row["verts"])]
        self.tree = STRtree(np.array(self.shapes, dtype=object))
        self.streets = STRtree(np.array(self.street, dtype=object))

    def height(self, x, z, otherwise):
        got = bh.sample_ground_cells(self.ground, x, z)
        return otherwise if got is None else got

    def against(self, own, a, b, out):
        """What stands within a metre and a half of the wall a-b: [(from, to, top)] along it."""
        beside = shapely.LineString([(a[0] + out[0] * 9, a[1] + out[1] * 9), (b[0] + out[0] * 9, b[1] + out[1] * 9)])
        long, found = math.dist(a, b), []
        for i in self.tree.query(beside, predicate="intersects"):
            if self.ids[i] in own:
                continue
            for part in shapely.get_parts(shapely.intersection(beside, self.shapes[i])):
                if part.geom_type != "LineString" or part.length < 8:
                    continue
                t = sorted(((x - a[0]) * (b[0] - a[0]) + (z - a[1]) * (b[1] - a[1])) / long for x, z in part.coords)
                found.append((max(0.0, t[0]), min(long, t[-1]), self.tops[i]))
        return found

    def on_street(self, a, b):
        """Whether the survey has a street front along most of a wall."""
        line = shapely.LineString([a, b])
        near = [shapely.intersection(line, self.street[i].buffer(14)).length for i in self.streets.query(line.buffer(14))]
        return sum(near) > 0.45 * line.length


def corners_of(ring, city, own, base):
    """[(x, z, ground, blind, street)] with a corner wherever what stands against a wall changes. Grounds and heights are
    dm of the world."""
    pts = shapely.get_coordinates(ring)[:-1]
    out = []
    signed = float(np.sum(pts[:, 0] * np.roll(pts[:, 1], -1) - np.roll(pts[:, 0], -1) * pts[:, 1]))
    for a, b in zip(pts, np.roll(pts, -1, 0)):
        long = math.dist(a, b)
        if long < 1:
            continue
        way = (b - a) / long
        away = np.array([way[1], -way[0]]) * (1 if signed > 0 else -1)
        near = city.against(own, tuple(a), tuple(b), away) if city else []
        cuts = [0.0, *sorted({round(t) for f, t_, _ in near for t in (f, t_) if 12 < t < long - 12}), long]
        walls = []
        for t0, t1 in zip(cuts, cuts[1:]):
            mid = (t0 + t1) / 2
            blind = max((top for f, t, top in near if f <= mid <= t), default=None)
            if walls and walls[-1][1] == blind:
                continue
            walls.append((t0, blind))
        for (t0, blind), (t1, _) in zip(walls, [*walls[1:], (long, None)]):
            p, q = a + way * t0, a + way * t1
            street = blind is None and (city is None or city.on_street(tuple(p), tuple(q)))
            at = p + away * 12
            out.append((float(p[0]), float(p[1]), city.height(at[0], at[1], base) if city else base, blind, street))
    return out


# ── The record ──
THINNEST = 50  # cm: what the game takes for a width or a depth (`Site::read`)


def encloses(pts, outer):
    """Whether a loop is one the game takes (`Ring::new`): it has ground in it, and runs the right way round. A light well
    narrower than a cell shrinks to a line when it is told in quarter cells."""
    twice = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(pts, pts[1:] + pts[:1]))
    return len(pts) >= 3 and twice != 0 and (twice > 0) == outer


def record(site, tiers, root, city, look, host=None):
    """(HSE1 row, HSV1 form) of one building."""
    outline = shapely.orient_polygons(root, exterior_cw=False)
    own = {site["id"]}
    rings = [[corners_of(r, city, own, site["base"]) for r in (outline.exterior, *outline.interiors)]]
    if not any(c[4] for c in rings[0][0]):
        # A back building is entered from its longest open side.
        ring = rings[0][0]
        open_ = [i for i, c in enumerate(ring) if c[3] is None] or list(range(len(ring)))
        far = max(open_, key=lambda i: math.dist(ring[i][:2], ring[(i + 1) % len(ring)][:2]))
        ring[far] = (*ring[far][:4], True)
    volumes = [(0, "rooms", tiers[0]["top"])]
    for t in tiers[1:MOST_VOLUMES]:
        inner = shapely.orient_polygons(plumb(t["ring"], root), exterior_cw=False)
        rings.append([corners_of(inner.exterior, city, own, site["base"])])
        volumes.append((len(rings) - 1, t["use"], t["top"]))
    outer = rings[0][0]
    # Its longest side on a street is its front: `a` runs along it with the building behind.
    size = lambda i: (outer[i][4], math.dist(outer[i][:2], outer[(i + 1) % len(outer)][:2]))
    k = max(range(len(outer)), key=size)
    p, q = np.array(outer[k][:2]), np.array(outer[(k + 1) % len(outer)][:2])
    along = (q - p) / math.dist(p, q)
    back = np.array([-along[1], along[0]])
    frame = lambda c: (np.dot(np.array(c[:2]) - p, along), np.dot(np.array(c[:2]) - p, back))
    all_ = np.array([frame(c) for c in outer])
    low, high = all_.min(0), all_.max(0)
    corner = p + along * low[0] + back * low[1]
    foot = round(min(c[2] for c in outer))
    told, kept = [], []
    for loops, (_, use, top) in zip(rings, volumes):
        ring = []
        for n, loop in enumerate(loops):
            pts = []
            for c in loop:
                a, o = frame(c)
                at = (round((a - low[0]) * QUARTER), round((o - low[1]) * QUARTER))
                if not pts or pts[-1][:2] != at:
                    pts.append((*at, round((c[2] - foot) * 10), 0 if c[3] is None else max(0, c[3] - foot), c[4]))
            while len(pts) > 1 and pts[0][:2] == pts[-1][:2]:
                pts.pop()
            if encloses(pts, n == 0):
                ring.append(pts)
            elif n == 0:
                break
        if ring:
            kept.append((len(told), use, top))
            told.append(ring)
    turn = round(math.atan2(along[1], along[0]) * 1e6)
    width, depth = (max(THINNEST, round(float(v) * 10)) for v in high - low)
    knots = [round(sum(c[2] for c in outer) / len(outer) - foot) * 10] * 36
    seed = bh.deterministic_seed(int((host or site)["id"], 16)) & 0xFFFFFFFF
    row = struct.pack("<QiiiiHHBBBBBBBBI36h", int(site["id"], 16), round(corner[0] * 10), round(corner[1] * 10), turn, foot, width, depth,
                      STYLES[look["style"]], min(10, max(0, look["storeys"] - 1)), 1, look.get("trade", LOBBY), 255, look.get("wall", 0), 0, 0, seed, *knots)
    rise = site["base"] - foot
    form = dict(look=look, rings=told, volumes=[(r, USES[u], max(10, top + rise)) for r, u, top in kept])
    return row, form


def pack(rows, forms):
    return b"HSE1" + struct.pack("<I", len(rows)) + b"".join(rows) + pack_forms(enumerate(forms))


def pack_forms(forms):
    """`forms` is [(which row of the houses, form)], in order."""
    forms = list(forms)
    out = bytearray(b"HSV1" + struct.pack("<I", len(forms)))
    for i, f in forms:
        k = f["look"]
        out += struct.pack("<I4H6B", i, k["storeys"], k.get("storey", 0), k.get("street", 0), k.get("bay", 0), k.get("glass", 0), k.get("frame", 0),
                           k.get("accent", 0), k.get("variant", 0), len(f["rings"]), len(f["volumes"]))
        for ring in f["rings"]:
            out += struct.pack("<B", len(ring))
            for loop in ring:
                out += struct.pack("<B", len(loop))
                for a, o, ground, blind, street in loop:
                    out += struct.pack("<hhhH", a, o, ground, min(0x7FFF, blind) | int(street) << 15)
        for v in f["volumes"]:
            out += struct.pack("<BBh", *v)
    return bytes(out)


def look_of(site, facts, study, reads, shop=False):
    """What is known of a building's look. 0 leaves a thing to its style. `reads` is what somebody saw in its photographs."""
    key, tall = site["id"], site["high"] / 10
    listed = study.get("inventory", {}).get(key) or {}
    known = facts.get(key) or {}
    year = listed.get("year") or known.get("year")
    use = known.get("use") if known.get("use") not in (None, "unknown") else listed.get("use")
    photos = [p for p in study.get("photos", ()) if p["key"] == key]
    seen = verdict(photos)
    roll = (bh.deterministic_seed(int(key, 16) ^ 0x51) & 0xFFFF) / 65536
    style, variant = style_of(site, year, use, seen, roll)
    storeys = listed.get("levels") or known.get("storeys") or 0
    if not storeys or not 2.7 <= tall / storeys <= 5.6:
        storeys = 0
    trade = LOBBY
    if tall * 10 < TALL and not photos:
        style, variant, trade = low_style(site, year, use or "unknown", shop, roll)
    look = dict(style=style, variant=variant, trade=trade, storeys=storeys, storey=(listed.get("step") or 0) * 10, street=(listed.get("lobby") or 0) * 10, year=year, seen=seen)
    if seen.get("solid"):
        look["wall"] = SOLID[seen["solid"]]
    if seen.get("glass"):
        look["glass"] = GLASS[seen["glass"]]
    look.update(reads.get(key) or {})
    return look


def host_of(site, by_id):
    """The building a strip of wall belongs to: the one it leans on longest that is no strip itself."""
    if not site["sliver"]:
        return None
    return next((by_id[i] for i, _ in site["beside"] if i in by_id and not by_id[i]["sliver"] and by_id[i]["high"] >= 0.6 * site["high"]), None)


def build(dist, sites, roofs, facts, study, reads, wanted):
    pin = hc.survey_pin(dist)
    near = [s["bounds"] for s in sites["rows"] if wanted(s)]
    rows, ground, _ = bh.read_tile_outlines(dist / "sf", pin, target_bounds=near, expected_release=json.loads(pin.read_bytes())["release"])
    return maker(dist, sites, roofs, rows, ground, facts, study, reads)(wanted)


def maker(dist, sites, roofs, rows, ground, facts, study, reads):
    """What gives the rows, forms and notes of the sites that are `wanted`, with the survey round them read once."""
    by_id, city = {s["id"]: s for s in sites["rows"]}, City(rows, ground)
    listed = STRtree([shapely.Point(s["x"] * 10, s["z"] * 10) for s in json.loads((dist / "bay/places.json").read_bytes())["shops"]])
    return lambda wanted: make(filter(wanted, sites["rows"]), by_id, city, listed, roofs, facts, study, reads)


def make(chosen, by_id, city, listed, roofs, facts, study, reads):
    made, forms, told = [], [], []
    for site in chosen:
        host, whole = host_of(site, by_id), bm.biggest(polygon(site["verts"]))
        if whole.area < LEAST:
            continue
        root = clean(whole) if not site["sliver"] else whole.simplify(3)
        heights = roofs[site["id"] + site["shape"]].astype(int)
        x0, z0 = (v // bm.STEP * bm.STEP for v in site["bounds"][:2])
        h, w = heights.shape
        xs, zs = np.meshgrid((np.arange(w) + 0.5) * bm.STEP + x0, (np.arange(h) + 0.5) * bm.STEP + z0)
        if site["sliver"]:
            tiers, notes = [dict(top=max(site["middle"], site["eave"]) or 28, use="rooms")], [f"a strip of {host['id']}" if host else "a shed"]
        else:
            tiers, notes = bm.compose(site, root, heights, heights != -32768, shapely.contains_xy(root, xs, zs))
        look = look_of(host or site, facts, study, reads, len(listed.query(root.buffer(12), predicate="intersects")) > 0 or site["ground"] == "shop")
        if site["sliver"]:
            look = dict(look, storeys=0, trade=STOOP) if host else dict(look, style="works", variant=0, storeys=1, trade=LOBBY)
        row, form = record(site, tiers, root, city, look, host)
        made.append(row)
        forms.append(form)
        told.append(dict(id=site["id"], look=look, tops=[t["top"] for t in tiers], uses=[t["use"] for t in tiers], notes=notes, corners=[len(r[0]) for r in form["rings"]]))
    return made, forms, told


def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ("dist", "sites", "facts", "study", "out"):
        p.add_argument("--" + name, type=Path, required=True)
    p.add_argument("--reads", type=Path, help="style, variant and palette colours by building, as read off photographs")
    p.add_argument("--near", help="x,z,cells: only what stands that near a place")
    p.add_argument("--ids")
    args = p.parse_args()
    out = hc.outside_git(args.out)
    sites = json.loads((args.sites / "sites.json").read_text())
    # An authored landmark keeps its ground. Its own model says which that is.
    asked = subprocess.run(["node", Path(__file__).with_name("landmark_lots.mjs"), args.sites / "sites.json"], check=True, capture_output=True, text=True)
    authored = json.loads(asked.stdout)
    ids = set(args.ids.split(",")) if args.ids else None
    near = [float(v) for v in args.near.split(",")] if args.near else None

    def wanted(s):
        x, z = ((s["bounds"][i] + s["bounds"][i + 2]) / 2 for i in (0, 1))
        return s["id"] not in authored and (ids is None or s["id"] in ids) and (near is None or max(abs(x - near[0]), abs(z - near[1])) < near[2])

    made, forms, told = build(args.dist.expanduser(), sites, np.load(args.sites / "roofs.npz"), json.loads(args.facts.read_text()), json.loads(args.study.read_text()), json.loads(args.reads.read_text()) if args.reads else {}, wanted)
    out.write_bytes(pack(made, forms))
    out.with_suffix(".json").write_text(json.dumps([t["id"] for t in told]))
    for i, t in enumerate(told):
        print(i, t["id"], t["look"]["style"], t["look"]["variant"], "street", t["look"]["trade"], "year", t["look"]["year"], "storeys", t["look"]["storeys"], "tops", t["tops"], t["uses"], "corners", t["corners"], *t["notes"])


if __name__ == "__main__":
    main()
