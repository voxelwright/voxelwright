"""Every building of the city that is so tall, from the pinned near tiles (#2580).

There is no list of buildings to skip here. A tenant, a reviewed front, a landmark's bounding box, a broken outline or
a poor roof scan never takes a tower out. What an authored landmark replaces is decided by the landmark's own model
(`landmark_lots.mjs`), when the buildings are made.

    PY=~/.village/engine/bay/venv/bin/python
    $PY engine/bay/tower_sites.py --dist <built sf> --out <private folder> [--least 240] [--near x,z,cells]

Writes sites.json (one record a building, by key) and roofs.npz (the half metre roof survey over each).
"""
import argparse
import json
import os
from collections import defaultdict
from pathlib import Path

import numpy as np
import shapely
from shapely.strtree import STRtree

import building_selection as bs
import house_census as hc

TALL = 240  # 24 m: seventy-five feet to the last floor is where the building code starts to say "high-rise"
STEP = bs.STEP
GREYS = range(1, 16)  # the colours a tile's tint has for them, near white to black
SLIVER = 45  # an outline that a disc of this diameter does not fit in is a strip of somebody else's wall


def polygon(verts):
    """The outline as an area, whatever is wrong with the survey's rings."""
    rings = [r for r in hc.rings_of(verts) if len(r) >= 3]
    shape = shapely.make_valid(shapely.Polygon(rings[0]))
    for hole in rings[1:]:
        shape = shape.difference(shapely.make_valid(shapely.Polygon(hole)))
    return shapely.union_all(areas(shape))


def areas(shape):
    """Its plain areas. A ring that runs back over itself is a collection with the areas a level further in."""
    parts = shapely.get_parts(shape)
    if any(p.geom_type == "MultiPolygon" for p in parts):
        parts = shapely.get_parts(parts)
    return [p for p in parts if p.geom_type == "Polygon" and p.area > 0]


def rise_of(heights, seen, inside, base):
    """(usual height, height of the top tenth) over the base, from the samples a square of roof stands behind."""
    good = bs.supported(heights, seen, inside) & (heights >= base + bs.ROOF_OVER)
    if good.sum() < max(6, 0.12 * inside.sum()):
        good = seen & (heights >= base + bs.ROOF_OVER)
    if good.sum() < 4:
        return 0, 0
    y = heights[good] - base
    return int(np.percentile(y, 50)), int(np.percentile(y, 92))


def roof_light(shape, tops):
    """How light the roof is in the aerial picture: the palette's grey of its middle sample, 1 (near white) to 15, or 0
    where too little of it is seen. The outer metre is left out: a lip, a wall that leans in the picture, or the street."""
    inner = shape.buffer(-10)
    inner = shape if inner.is_empty else inner
    if inner.is_empty:
        return 0
    x0, z0, x1, z1 = (int(v) // STEP for v in inner.bounds)
    xs, zs = (v.ravel() for v in np.meshgrid(np.arange(x0, x1 + 1), np.arange(z0, z1 + 1)))
    shapely.prepare(inner)
    keep = shapely.contains_xy(inner, (xs + 0.5) * STEP, (zs + 0.5) * STEP)
    xs, zs, side, tints = xs[keep], zs[keep], hc.TILE // STEP, []
    for i, j in sorted(set(zip((xs // side).tolist(), (zs // side).tolist()))):
        grid = tops.grid(f"{i}_{j}")
        if grid is not None:
            own = (xs // side == i) & (zs // side == j)
            u, v, _, open_ = grid
            at = zs[own] - v, xs[own] - u
            tints.append(tops.tints[f"{i}_{j}"][at][open_[at]])
    tints = np.concatenate(tints) if tints else np.zeros(0, int)
    tints = tints[np.isin(tints, GREYS)]
    return int(np.median(tints)) if len(tints) >= 4 else 0


def tall(copies, tops, least=TALL):
    best = copies[0]
    verts = [list(v) for v in bs.corners(best)]
    bounds = hc.bounds_of(verts)
    shape = polygon(verts)
    eave = hc.measured_with_source({"verts": verts, "style": best.style, "base": best.base})[0]
    eave = 0 if eave is None else round(eave * 10)
    heights, seen, inside, _ = bs.survey_roof(shape, bounds, tops)
    middle, high = rise_of(heights, seen, inside, best.base)
    if max(middle, high) < least and eave < least:
        return None
    ground = best.style >> 20 & 7
    record = dict(
        base=best.base, verts=verts, bounds=list(bounds), style=best.style, wall=best.wall, trim=best.trim,
        storey=max(20, best.style & 255), home=bool(best.style >> 16 & 1), special=best.style >> 17 & 3,
        ground=bs.GROUNDS.get(ground, "plain"), eave=eave, middle=middle, high=high, area=round(shape.area / 100, 1),
        painted=bool(set().union(*(c.marks for c in copies)) & {"wall_bit", "glass_bit", "effective", "samples"}),
        sliver=shape.buffer(-SLIVER / 2).is_empty, roof=roof_light(shape, tops))
    return record, heights, seen, inside


def beside(rows):
    """The tall buildings each one touches or overlaps, with the length of wall they share. A sliver finds its tower here."""
    shapes = [polygon(r["verts"]) for r in rows]
    near = np.array([s.buffer(6) for s in shapes], dtype=object)
    tree, out = STRtree(np.array(shapes, dtype=object)), defaultdict(list)
    for i, j in zip(*tree.query(near, predicate="intersects")):
        if i != j:
            shared = shapely.intersection(near[i], shapes[j]).area / 6
            if shared >= 10:
                out[int(i)].append([rows[j]["id"], round(float(shared))])
    for i, row in enumerate(rows):
        row["beside"] = sorted(out[i], key=lambda v: -v[1])


def beside_tile(name, near):
    x, z = (int(v) * hc.TILE + hc.TILE / 2 for v in name.split("_"))
    return max(abs(x - near[0]), abs(z - near[1])) < near[2] + hc.TILE


def build(dist, least=TALL, near=None):
    pin, live = json.loads(hc.PIN.read_bytes()), json.loads((dist / "sf/current.json").read_bytes())
    bs.need(pin["release"] == live.get("release"), "not the pinned release")
    manifest = dist / "sf" / pin["manifest"]
    [tiles] = [v["tiles"] for v in json.loads(bs.read_pinned(manifest, pin["release"]))["levels"] if v["level"] == 0]

    def tile(name):
        return bs.read_pinned(manifest.parent / tiles[name]["path"], tiles[name]["sha256"]) if name in tiles else None

    copies = [row for name in sorted(tiles) if near is None or beside_tile(name, near) for row in bs.read_rows(name, tile(name))]
    groups = bs.partition(copies)
    rows, roofs, tops = [], {}, bs.Tops(tile)
    # Neighbours in the city read the same tiles, so go tile by tile.
    for (key, shape), own in sorted(groups.items(), key=lambda g: (g[1][0].tile, g[0])):
        found = tall(own, tops, least)
        if found:
            record, heights, seen, inside = found
            rows.append({"id": key, "shape": shape[:16], "copies": len(own), **record})
            roofs[key + shape[:16]] = np.where(seen, heights, bs.NO_SAMPLE).astype("<i2")
    rows.sort(key=lambda r: (r["id"], r["shape"]))
    beside(rows)
    return pin["release"], rows, roofs


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--dist", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--least", type=int, default=TALL, help="dm to its roof (0: every building)")
    parser.add_argument("--near", help="x,z,cells: only the tiles that near a place")
    args = parser.parse_args()
    out = hc.outside_git(args.out / "sites.json").parent
    release, rows, roofs = build(args.dist.expanduser(), args.least, [float(v) for v in args.near.split(",")] if args.near else None)
    out.mkdir(parents=True, exist_ok=True)
    (out / "sites.json").write_text(json.dumps({"release": release, "rows": rows}, separators=(",", ":")) + "\n")
    np.savez_compressed(out / "roofs.npz", **roofs)
    print(len(rows), "buildings,", sum(r["sliver"] for r in rows), "slivers,", sum(r["high"] >= 600 for r in rows), "over 60 m")


if __name__ == "__main__":
    main()
