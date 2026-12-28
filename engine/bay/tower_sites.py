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
import math
import os
import struct
from collections import defaultdict
from pathlib import Path

import numpy as np
import shapely
from scipy import ndimage
from shapely import affinity
from shapely.geometry import LineString, Polygon, box
from shapely.strtree import STRtree

import building_selection as bs
import house_census as hc

TALL = 240  # 24 m: seventy-five feet to the last floor is where the building code starts to say "high-rise"
STEP = bs.STEP
GREYS = range(1, 16)  # the colours a tile's tint has for them, near white to black
SLIVER = 45  # an outline that a disc of this diameter does not fit in is a strip of somebody else's wall
FAR_NUMBER = 0x7FFFF
FAR_TILE = 5000  # 500 m in 10 cm cells
FAR_MIN_HEIGHT = 120  # 12 m over bare ground
FAR_CLUSTER_STEP = 20  # 2 m grid for clustering unnumbered far masses
FAR_MIN_AREA_M2 = 120.0
FAR_MIN_WALL_STEP = 30  # 3 m minimum step length in squared far outlines
ROAD_CLASS, PAVEMENT_CLASS, WATER_CLASS, YARD_CLASS = 0, 1, 5, 6
CANOPY_BIT = bs.CANOPY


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


def is_surveyed_tree_face(rgb, style):
    """True for surveyed tree bark (`0x544230`) or green foliage faces with `bid == 0` (matching `houses-tile.mjs`)."""
    rgb = np.asarray(rgb, dtype=np.uint32)
    style = np.asarray(style, dtype=np.uint32)
    r = (rgb >> 16) & 255
    g = (rgb >> 8) & 255
    b = rgb & 255
    return (rgb == 0x544230) | ((style == 0) & ((rgb == 0x2E4A24) | (rgb == 0x3E622E) | ((g > r + 8) & (g > b + 8))))


def read_far_faces(raw):
    """Decode one `FAR1` tile into `(head, words[N, 5] uint32)`."""
    if len(raw) < 8 or raw[:4] != b"FAR1":
        raise ValueError("not a FAR1 file")
    (hlen,) = struct.unpack_from("<I", raw, 4)
    head = json.loads(raw[8 : 8 + hlen])
    body = raw[8 + hlen :]
    n = len(body) // 20
    if not n:
        return head, np.zeros((0, 5), dtype="<u4")
    if head.get("grouped"):
        words = np.frombuffer(body, dtype=np.uint8).reshape(20, n).T.copy().view("<u4").reshape(n, 5)
    else:
        words = np.frombuffer(body, dtype="<u4").reshape(n, 5)
    return head, words


def load_bridge_polys(path, margin=80):
    """Buffered 2D footprints (10 cm cells) of all spans in `bay/bridges.bin`."""
    if path is None or not Path(path).exists():
        return []
    b = Path(path).read_bytes()
    if len(b) < 20 or b[:4] != b"BRDG":
        return []
    _, _, n_spans, _, _ = struct.unpack_from("<5i", b, 0)
    off = 20
    polys = []
    for _ in range(n_spans):
        _, _, _, m, _ = struct.unpack_from("<HBBHH", b, off)
        off += 8
        x0, z0, _, hl, hr, _, _ = struct.unpack_from("<iiiBBBB", b, off)
        off += 16
        pts, max_w, cx, cz = [(x0, z0)], max(hl, hr), x0, z0
        for _ in range(m - 1):
            dx, dz, _, hl, hr, _, _ = struct.unpack_from("<hhhBBBB", b, off)
            off += 10
            cx += dx
            cz += dz
            pts.append((cx, cz))
            max_w = max(max_w, hl, hr)
        if len(pts) >= 2:
            polys.append(LineString(pts).buffer(max_w + margin))
    return polys


def _biggest(shape):
    return max(areas(shape), key=lambda p: p.area, default=Polygon())


def _walls_in_1d(mask, need, gap, most=8):
    """Dominant orthogonal wall positions along columns of a boolean mask, spaced at least `gap` apart."""
    edge = np.abs(np.diff(np.pad(mask, ((0, 0), (1, 1))).astype("i1"), axis=1)).sum(0).astype("f4")
    run = np.convolve(edge, [0.7, 1.0, 0.7], "same")
    solid = np.flatnonzero(mask.sum(0) >= max(1, int(0.10 * mask.any(1).sum())))
    if not len(solid):
        return []
    taken = [int(solid[0]), int(solid[-1]) + 1]
    for k in np.argsort(-run):
        if run[k] < need or len(taken) >= most:
            break
        k = int(k)
        if taken[0] < k < taken[1] and all(abs(k - t) >= gap for t in taken):
            taken.append(k)
    return sorted(set(taken))


def _edge_lengths(ring):
    coords = shapely.get_coordinates(ring)
    if len(coords) < 4:
        return np.zeros(0)
    d = np.diff(coords, axis=0)
    return np.hypot(d[:, 0], d[:, 1])


def square_outline(shape, min_step=FAR_MIN_WALL_STEP):
    """Square a far-scan mass to its own dominant direction: straight orthogonal walls, no step shorter than `min_step`."""
    poly = _biggest(shapely.make_valid(shape))
    if poly.is_empty or poly.area < 1000:
        return Polygon()
    mrr = poly.minimum_rotated_rectangle
    if mrr.geom_type != "Polygon":
        return Polygon()
    mc = shapely.get_coordinates(mrr)[:-1]
    edges = np.diff(np.vstack([mc, mc[:1]]), axis=0)
    lens = np.hypot(edges[:, 0], edges[:, 1])
    longest = edges[int(np.argmax(lens))]
    angle = math.atan2(longest[1], longest[0]) % (math.pi / 2)
    about = (poly.centroid.x, poly.centroid.y)
    turned = affinity.rotate(poly, -angle, origin=about, use_radians=True)
    u0, v0, u1, v1 = turned.bounds
    rect = box(u0, v0, u1, v1)
    chosen = rect
    if poly.area < 0.85 * mrr.area and min(u1 - u0, v1 - v0) >= 2 * min_step:
        cell = 10  # 1 m local squaring grid
        w = max(2, int(math.ceil((u1 - u0) / cell)))
        h = max(2, int(math.ceil((v1 - v0) / cell)))
        xs_g, zs_g = np.meshgrid(u0 + (np.arange(w) + 0.5) * cell, v0 + (np.arange(h) + 0.5) * cell)
        shapely.prepare(turned)
        mask = shapely.contains_xy(turned, xs_g, zs_g)
        gap = max(2, round(min_step / cell))
        us = _walls_in_1d(mask, max(3.0, 0.2 * mask.any(1).sum()), gap)
        vs = _walls_in_1d(mask.T, max(3.0, 0.2 * mask.any(0).sum()), gap)
        if len(us) >= 2 and len(vs) >= 2:
            total = np.pad(np.cumsum(np.cumsum(mask.astype("i4"), 0), 1), ((1, 0), (1, 0)))
            parts = [
                box(u0 + a * cell, v0 + c * cell, u0 + b * cell, v0 + d * cell)
                for a, b in zip(us, us[1:])
                for c, d in zip(vs, vs[1:])
                if 2 * (total[d, b] - total[c, b] - total[d, a] + total[c, a]) > (b - a) * (d - c)
            ]
            if parts:
                plan = _biggest(shapely.make_valid(shapely.union_all(np.array(parts, dtype=object))))
                if not plan.is_empty:
                    plan = Polygon(plan.exterior).simplify(0)
                    el = _edge_lengths(plan.exterior)
                    if len(el) >= 4 and el.min() >= min_step - 2 and plan.area >= 0.70 * poly.area:
                        chosen = plan
    out = affinity.rotate(chosen, angle, origin=about, use_radians=True)
    pts = []
    for x, z in np.round(shapely.get_coordinates(out.exterior)[:-1]).astype(int).tolist():
        if not pts or [x, z] != pts[-1]:
            pts.append([x, z])
    while len(pts) > 1 and pts[0] == pts[-1]:
        pts.pop()
    if len(pts) < 3:
        return Polygon()
    rebuilt = _biggest(shapely.make_valid(Polygon(pts)))
    return shapely.orient_polygons(rebuilt, exterior_cw=False) if not rebuilt.is_empty else Polygon()


class BaySampler:
    """On-demand bare-ground elevation and surface-class sampler over L0 `BAY1` tiles."""

    def __init__(self, tile_loader):
        self.load = tile_loader
        self.cache = {}

    def _tile(self, tx, tz):
        key = f"{tx}_{tz}"
        if key not in self.cache:
            data = self.load(key)
            if data is None:
                self.cache[key] = None
            else:
                h = bs.tile_header(key, data)
                gw, tw = h[5], h[9]
                g = np.frombuffer(data, "<i2", gw * gw, 64).reshape(gw, gw).copy()
                at = 64 + 2 * gw * gw
                cl = np.frombuffer(data, "u1", tw * tw, at + 2 * tw * tw).reshape(tw, tw).copy()
                self.cache[key] = (h, g, cl)
        return self.cache[key]

    def sample(self, xs, zs):
        xs = np.asarray(xs, dtype=np.int64)
        zs = np.asarray(zs, dtype=np.int64)
        gr = np.zeros(len(xs), dtype=np.int32)
        cl = np.full(len(xs), 255, dtype=np.uint8)
        if not len(xs):
            return gr, cl
        txs = xs // hc.TILE
        tzs = zs // hc.TILE
        for tx, tz in set(zip(txs.tolist(), tzs.tolist())):
            t = self._tile(tx, tz)
            if t is None:
                continue
            h, g, c = t
            m = (txs == tx) & (tzs == tz)
            gi = np.clip((xs[m] - h[6]) // h[4], 0, h[5] - 1)
            gj = np.clip((zs[m] - h[7]) // h[4], 0, h[5] - 1)
            gr[m] = g[gj, gi]
            ti = np.clip((xs[m] - h[10]) // h[8], 0, h[9] - 1)
            tj = np.clip((zs[m] - h[11]) // h[8], 0, h[9] - 1)
            cl[m] = c[tj, ti]
        return gr, cl


def extract_far_faces_from_bytes(far_blobs, sampler, world_bounds, include_numbered=False, min_height=FAR_MIN_HEIGHT):
    """Extract non-tree faces from `far` and `near` sections of `FAR1` tiles.

    Returns dict of int32 arrays: `lo_x`, `lo_z`, `hi_x`, `hi_z`, `y1`, `h_over`, `bid`.
    """
    x0_w, z0_w, x1_w, z1_w = world_bounds
    out = {k: [] for k in ("lo_x", "lo_z", "hi_x", "hi_z", "y1", "h_over", "bid")}
    for raw in far_blobs:
        head, words = read_far_faces(raw)
        if not len(words):
            continue
        for s in head["sections"]:
            if s["layer"] not in ("far", "near"):
                continue
            w = words[s["start"] : s["start"] + s["count"]]
            if not len(w):
                continue
            bid = w[:, 4] & FAR_NUMBER
            if not include_numbered:
                keep_bid = bid == 0
                if not keep_bid.any():
                    continue
                w = w[keep_bid]
                bid = bid[keep_bid]
            w3 = w[:, 3]
            tree = is_surveyed_tree_face(w3 & 0xFFFFFF, w3 >> 24)
            w = w[~tree]
            bid = bid[~tree]
            if not len(w):
                continue
            w0, w1, w2 = w[:, 0], w[:, 1], w[:, 2]
            fx = (w0 & 0x7FF).astype(np.int64)
            fz = ((w0 >> 11) & 0x7FF).astype(np.int64)
            lu = (w0 >> 22).astype(np.int64)
            lw = (w2 & 0x3FF).astype(np.int64)
            ax = (w2 >> 10) & 3
            x1 = np.where(ax == 1, fx + 1, fx + lu)
            z1 = np.where(ax == 2, fz + 1, fz + lw)
            pos, c0, c2, cell = s["pos"], s["c0"], s["c2"], s["cell"]
            y1 = int(round(pos[1])) + (w1 >> 16).astype(np.int64)
            px0 = np.round(pos[0] + (c0[0] * fx + c2[0] * fz) * cell).astype(np.int64)
            pz0 = np.round(pos[2] + (c0[2] * fx + c2[2] * fz) * cell).astype(np.int64)
            px1 = np.round(pos[0] + (c0[0] * x1 + c2[0] * z1) * cell).astype(np.int64)
            pz1 = np.round(pos[2] + (c0[2] * x1 + c2[2] * z1) * cell).astype(np.int64)
            lo_x, hi_x = np.minimum(px0, px1), np.maximum(px0, px1)
            lo_z, hi_z = np.minimum(pz0, pz1), np.maximum(pz0, pz1)
            mx, mz = (lo_x + hi_x) // 2, (lo_z + hi_z) // 2
            inb = (
                (hi_x - lo_x <= 2000)
                & (hi_z - lo_z <= 2000)
                & (mx >= x0_w)
                & (mx < x1_w)
                & (mz >= z0_w)
                & (mz < z1_w)
            )
            if not inb.any():
                continue
            lo_x, lo_z, hi_x, hi_z, mx, mz, y1, bid = (
                lo_x[inb], lo_z[inb], hi_x[inb], hi_z[inb], mx[inb], mz[inb], y1[inb], bid[inb]
            )
            gr, cl = sampler.sample(mx, mz)
            h_over = y1 - gr
            keep = (cl != 255) & (h_over >= min_height)
            if not keep.any():
                continue
            out["lo_x"].append(lo_x[keep].astype(np.int32))
            out["lo_z"].append(lo_z[keep].astype(np.int32))
            out["hi_x"].append(hi_x[keep].astype(np.int32))
            out["hi_z"].append(hi_z[keep].astype(np.int32))
            out["y1"].append(y1[keep].astype(np.int32))
            out["h_over"].append(h_over[keep].astype(np.int32))
            out["bid"].append(bid[keep].astype(np.int32))
    return {k: (np.concatenate(v) if v else np.zeros(0, dtype=np.int32)) for k, v in out.items()}


def _rasterize_roof(bounds, faces_list, base, shape, max_cap=None):
    """Build the half-metre (`STEP = 5`) roof height grid over `bounds` from far faces' tops."""
    x0, z0, x1, z1 = (v // STEP for v in bounds)
    w, d = x1 - x0 + 1, z1 - z0 + 1
    heights = np.full((d, w), bs.NO_SAMPLE, dtype=np.int32)
    bx0, bz0, bx1, bz1 = x0 * STEP, z0 * STEP, (x1 + 1) * STEP, (z1 + 1) * STEP
    for faces in faces_list:
        if not len(faces["lo_x"]):
            continue
        m = (faces["hi_x"] >= bx0) & (faces["lo_x"] <= bx1) & (faces["hi_z"] >= bz0) & (faces["lo_z"] <= bz1)
        if not m.any():
            continue
        i0s = np.clip((faces["lo_x"][m] // STEP) - x0, 0, w - 1)
        i1s = np.clip((faces["hi_x"][m] // STEP) - x0, 0, w - 1)
        j0s = np.clip((faces["lo_z"][m] // STEP) - z0, 0, d - 1)
        j1s = np.clip((faces["hi_z"][m] // STEP) - z0, 0, d - 1)
        ys = faces["y1"][m]
        for i0, i1, j0, j1, yy in zip(i0s.tolist(), i1s.tolist(), j0s.tolist(), j1s.tolist(), ys.tolist()):
            if max_cap is not None and yy > max_cap:
                continue
            sub = heights[j0 : j1 + 1, i0 : i1 + 1]
            np.maximum(sub, yy, out=sub)
    xs, zs = np.meshgrid((np.arange(x0, x1 + 1) + 0.5) * STEP, (np.arange(z0, z1 + 1) + 0.5) * STEP)
    shapely.prepare(shape)
    inside = shapely.contains_xy(shape, xs, zs)
    seen = inside & (heights >= base + bs.ROOF_OVER)
    # Remove isolated crane spikes (thin masts/jibs > 18 m over p90) from the roof survey.
    if seen.sum() >= 16:
        ys_in = heights[seen]
        p90, p100 = float(np.percentile(ys_in, 90)), float(ys_in.max())
        if p100 > p90 + 180:
            high_cut = p90 + 100
            spike = seen & (heights > high_cut)
            # Only keep elevated mass above `high_cut` if it forms a solid >= 10 m wide tier.
            solid_hi = ndimage.binary_opening(spike, np.ones((20, 20)))
            solid_hi = ndimage.binary_propagation(solid_hi, mask=spike)
            crane = spike & ~solid_hi
            heights[crane] = bs.NO_SAMPLE
            seen &= ~crane
    return heights, seen, inside


def _street_verts(poly, base, middle, sampler):
    """Encode a CCW polygon as BAY1 `[x, z, flags]` vertices with `STREET`, `EAVE`, and `RING_END`."""
    pts = np.round(shapely.get_coordinates(poly.exterior)[:-1]).astype(int).tolist()
    dedup = []
    for p in pts:
        if not dedup or p != dedup[-1]:
            dedup.append(p)
    while len(dedup) > 1 and dedup[0] == dedup[-1]:
        dedup.pop()
    if len(dedup) < 3:
        return []
    abs_eave = max(-32768, min(32767, int(base + middle)))
    eave_bits = ((abs_eave & 0xFFFF) << 8) | hc.EAVE
    signed = sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(dedup, dedup[1:] + dedup[:1]))
    sign = 1 if signed > 0 else -1
    verts = []
    for i, a in enumerate(dedup):
        b = dedup[(i + 1) % len(dedup)]
        dx, dz = b[0] - a[0], b[1] - a[1]
        long = math.hypot(dx, dz) or 1.0
        nx, nz = sign * dz / long, -sign * dx / long
        # Sample 1.5 m and 3.5 m outside the wall along its length to detect street frontage.
        ts = np.linspace(0.2, 0.8, 5)
        sx = np.concatenate([np.round(a[0] + dx * ts + nx * off).astype(np.int64) for off in (15, 35)])
        sz = np.concatenate([np.round(a[1] + dz * ts + nz * off).astype(np.int64) for off in (15, 35)])
        _, cl = sampler.sample(sx, sz)
        ok = cl != 255
        on_street = bool(ok.any() and np.isin(cl[ok] & 7, (ROAD_CLASS, PAVEMENT_CLASS)).mean() >= 0.4)
        flags = eave_bits | (hc.STREET if on_street else 0) | (hc.RING_END if i == len(dedup) - 1 else 0)
        verts.append([int(a[0]), int(a[1]), int(flags)])
    return verts


def find_far_sites(
    far_blobs,
    sampler,
    world_bounds,
    existing_rows,
    bridge_polys=(),
    least=TALL,
    near=None,
    extra_faces_for_box=None,
):
    """Discover buildings known only to the far scan (and any undersized surveyed outlines they replace).

    Returns `(new_rows, new_roofs, replaced_ids)`.
    """
    x0_w, z0_w, x1_w, z1_w = world_bounds
    faces = extract_far_faces_from_bytes(far_blobs, sampler, world_bounds, include_numbered=False)
    if not len(faces["lo_x"]):
        return [], {}, set()

    S = FAR_CLUSTER_STEP
    W = (x1_w - x0_w) // S + 2
    H = (z1_w - z0_w) // S + 2
    top_over = np.zeros((H, W), dtype=np.int16)
    i0s = np.clip((faces["lo_x"] - x0_w) // S, 0, W - 1)
    i1s = np.clip((faces["hi_x"] - x0_w) // S, 0, W - 1)
    j0s = np.clip((faces["lo_z"] - z0_w) // S, 0, H - 1)
    j1s = np.clip((faces["hi_z"] - z0_w) // S, 0, H - 1)
    for i0, i1, j0, j1, hh in zip(i0s.tolist(), i1s.tolist(), j0s.tolist(), j1s.tolist(), faces["h_over"].tolist()):
        if i1 - i0 > 100 or j1 - j0 > 100:
            continue
        sub = top_over[j0 : j1 + 1, i0 : i1 + 1]
        np.maximum(sub, hh, out=sub)

    # Close single-cell 2 m pinholes, then require an 8 m x 8 m core so thin overhangs and crane booms vanish.
    closed = ndimage.binary_closing(top_over > 0, iterations=1)
    core = ndimage.binary_opening(closed, np.ones((4, 4))) & (top_over > 0)
    lab, _ = ndimage.label(core)

    bridge_tree = STRtree(np.array(bridge_polys, dtype=object)) if bridge_polys else None
    site_polys = [(r, polygon(r["verts"])) for r in existing_rows]
    site_tree = STRtree(np.array([p for _, p in site_polys], dtype=object)) if site_polys else None

    # First pass: filter clusters by physical rules (area, canopy, water, road, bridge, crane, existing overlap).
    candidates = []
    for k, sl in enumerate(ndimage.find_objects(lab), 1):
        if sl is None:
            continue
        b_core = lab[sl] == k
        # Restore up to one 2 m rim cell around the solid core without bleeding along thin alleys/overhangs.
        j0 = max(0, sl[0].start - 1)
        j1 = min(H, sl[0].stop + 1)
        i0 = max(0, sl[1].start - 1)
        i1 = min(W, sl[1].stop + 1)
        sub_core = lab[j0:j1, i0:i1] == k
        b = ndimage.binary_dilation(sub_core, iterations=1) & (top_over[j0:j1, i0:i1] > 0)
        sl = (slice(j0, j1), slice(i0, i1))
        area_m2 = int(b_core.sum()) * (S / 10.0) ** 2
        if area_m2 < FAR_MIN_AREA_M2:
            continue
        j, i = np.nonzero(b)
        xs = x0_w + (sl[1].start + i) * S + S // 2
        zs = z0_w + (sl[0].start + j) * S + S // 2
        if near is not None:
            cx, cz = float(xs.mean()), float(zs.mean())
            if max(abs(cx - near[0]), abs(cz - near[1])) >= near[2] + hc.TILE:
                continue
        gr, cl = sampler.sample(xs, zs)
        ok = cl != 255
        if ok.sum() < len(xs) * 0.5:
            continue
        cl_ok = cl[ok]
        canopy = float(((cl_ok & CANOPY_BIT) > 0).mean())
        classes = np.bincount(cl_ok & 7, minlength=8) / len(cl_ok)
        water, road, yard = float(classes[WATER_CLASS]), float(classes[ROAD_CLASS]), float(classes[YARD_CLASS])
        if canopy >= 0.35 or water >= 0.05 or road >= 0.35:
            continue
        # Trim protruding crane jibs (> 18 m above p90 and < 10 m wide) before measuring shape & footprint.
        vals = top_over[sl][b]
        p50, p90, p100 = (float(np.percentile(vals, q)) for q in (50, 90, 100))
        if p100 > p90 + 180:
            hi_mask = b & (top_over[sl] > p90 + 100)
            solid_hi = ndimage.binary_opening(hi_mask, np.ones((5, 5)))
            solid_hi = ndimage.binary_propagation(solid_hi, mask=hi_mask)
            crane_jib = hi_mask & ~solid_hi
            body = b & ~crane_jib
            body_area = int(body.sum()) * (S / 10.0) ** 2
            # Standalone crane: peak stands far above p90, median is low relative to peak, and no substantial solid yarded base.
            if p50 < 0.55 * p100 and (body_area < 400.0 or yard < 0.10):
                continue
            if body_area >= FAR_MIN_AREA_M2:
                b = body
                j, i = np.nonzero(b)
                xs = x0_w + (sl[1].start + i) * S + S // 2
                zs = z0_w + (sl[0].start + j) * S + S // 2
                vals = top_over[sl][b]
                p50, p90, p100 = (float(np.percentile(vals, q)) for q in (50, 90, 100))
                area_m2 = body_area
        if p50 < FAR_MIN_HEIGHT:
            continue
        poly = shapely.union_all(np.array([box(x - S // 2, z - S // 2, x + S // 2, z + S // 2) for x, z in zip(xs.tolist(), zs.tolist())], dtype=object))
        if poly.is_empty:
            continue
        if bridge_tree is not None:
            bhits = bridge_tree.query(poly, predicate="intersects")
            if len(bhits):
                br_ov = poly.intersection(shapely.union_all(np.array([bridge_polys[idx] for idx in bhits], dtype=object))).area / poly.area
                if br_ov >= 0.35:
                    continue
        if site_tree is not None:
            shits = site_tree.query(poly, predicate="intersects")
            if len(shits):
                s_ov = poly.intersection(shapely.union_all(np.array([site_polys[idx][1] for idx in shits], dtype=object))).area / poly.area
                if s_ov >= 0.45:
                    continue
        # Reject skeletal/spiky cranes (e.g. tall mast/boom on a small pad) with high vertical spread and low compactness.
        mrr = poly.minimum_rotated_rectangle
        fill = poly.area / max(1.0, mrr.area)
        if p100 - p90 >= 180 and p50 < 0.55 * p100 and (fill < 0.55 or area_m2 < 400.0 or yard < 0.10):
            continue
        candidates.append(dict(poly=poly, p50=p50, p90=p90, area_m2=area_m2, yard=yard))

    if not candidates:
        return [], {}, set()

    # Second pass: find any old, much smaller surveyed outline standing inside / embraced by a mass, and merge any
    # sibling pieces of the same ring that touch the same replaced outline.
    replaced_by = {}  # site_id -> candidate index
    cand_replaces = defaultdict(list)
    if site_tree is not None:
        for ci, c in enumerate(candidates):
            hull = c["poly"].convex_hull
            buf = c["poly"].buffer(65)
            for idx in site_tree.query(buf, predicate="intersects"):
                s, sp = site_polys[idx]
                if s.get("special", 0) in (1, 2) or sp.area <= 0:
                    continue
                in_hull = hull.intersection(sp).area / sp.area
                perim = buf.intersection(sp.exterior).length / max(1.0, sp.exterior.length) if sp.geom_type == "Polygon" else 0.0
                same_h = abs(s["high"] - c["p90"]) <= 0.25 * max(s["high"], c["p90"], 1.0)
                new_over_old = s["high"] >= 1.5 * max(s["eave"], 100)
                enclosed_small = in_hull >= 0.65 and sp.area < 0.70 * (c["poly"].area + sp.area)
                embraced_old = (
                    same_h
                    and c["poly"].area >= 0.70 * sp.area
                    and ((new_over_old and perim >= 0.35) or (in_hull >= 0.35 and perim >= 0.45))
                )
                if enclosed_small or embraced_old:
                    prev = replaced_by.get(s["id"])
                    if prev is None or candidates[prev]["area_m2"] < c["area_m2"]:
                        replaced_by[s["id"]] = ci
        for sid, ci in replaced_by.items():
            cand_replaces[ci].append(sid)

    # Absorb any smaller satellite candidate that touches the same replaced outline(s) at the same height.
    site_by_id = {r["id"]: (r, p) for r, p in site_polys}
    absorbed = set()
    for ci, sids in list(cand_replaces.items()):
        if not sids:
            continue
        rep_union = shapely.union_all(np.array([site_by_id[sid][1] for sid in sids], dtype=object)).buffer(40)
        for cj, other in enumerate(candidates):
            if cj == ci or cj in absorbed or cand_replaces.get(cj):
                continue
            if other["poly"].intersects(rep_union) and abs(other["p90"] - candidates[ci]["p90"]) <= 0.25 * max(other["p90"], candidates[ci]["p90"]):
                candidates[ci]["poly"] = shapely.union_all(np.array([candidates[ci]["poly"], other["poly"]], dtype=object))
                absorbed.add(cj)

    replaced_ids = set(replaced_by)
    kept_polys = [p for r, p in site_polys if r["id"] not in replaced_ids]
    kept_tree = STRtree(np.array(kept_polys, dtype=object)) if kept_polys else None

    new_rows, new_roofs = [], {}
    existing_keys = {r["id"] for r in existing_rows if r["id"] not in replaced_ids}
    for ci, c in enumerate(candidates):
        if ci in absorbed:
            continue
        sids = sorted(cand_replaces.get(ci, ()))
        raw_poly = c["poly"]
        if sids:
            parts = [raw_poly, *(site_by_id[sid][1] for sid in sids)]
            # Close the 3 m `beside` seam between the old outline and the bid==0 ring around it.
            raw_poly = shapely.union_all(np.array(parts, dtype=object)).buffer(30).buffer(-30)
        # Keep clear of unreplaced neighbouring outlines before squaring.
        if kept_tree is not None:
            khits = kept_tree.query(raw_poly, predicate="intersects")
            if len(khits):
                raw_poly = raw_poly.difference(shapely.union_all(np.array([kept_polys[idx] for idx in khits], dtype=object)))
        outline = square_outline(raw_poly)
        if outline.is_empty or outline.area < FAR_MIN_AREA_M2 * 100:
            continue
        # Ensure squared outline does not swallow an unreplaced existing building.
        if kept_tree is not None:
            khits = kept_tree.query(outline, predicate="intersects")
            if len(khits):
                clipped = outline.difference(shapely.union_all(np.array([kept_polys[idx].buffer(2) for idx in khits], dtype=object)))
                if clipped.area < 0.70 * outline.area:
                    outline = square_outline(clipped)
                    if outline.is_empty or outline.area < FAR_MIN_AREA_M2 * 100:
                        continue
        # Bare ground base sampled inside the outline.
        bx0, bz0, bx1, bz1 = (int(math.floor(v)) for v in outline.bounds)
        gxs, gzs = np.meshgrid(np.arange(bx0, bx1 + 1, 20), np.arange(bz0, bz1 + 1, 20))
        shapely.prepare(outline)
        gin = shapely.contains_xy(outline, gxs, gzs)
        if not gin.any():
            continue
        gvals, gcl = sampler.sample(gxs[gin], gzs[gin])
        gok = gcl != 255
        if not gok.any():
            continue
        base = int(round(float(np.median(gvals[gok]))))

        # Half-metre roof survey from far faces' tops (including numbered faces over any replaced enclosed outline).
        face_sets = [faces]
        if sids and extra_faces_for_box is not None:
            face_sets.append(extra_faces_for_box((bx0, bz0, bx1, bz1)))
        verts = _street_verts(outline, base, int(round(c["p50"])), sampler)
        if len(verts) < 3:
            continue
        bounds = hc.bounds_of(verts)
        shape_poly = polygon(verts)
        heights, seen, inside = _rasterize_roof(bounds, face_sets, base, shape_poly)
        middle, high = rise_of(heights, seen, inside, base)
        if max(middle, high) < max(least, FAR_MIN_HEIGHT):
            continue
        # Re-encode eave height in vertex flags now that we know exact `middle`.
        verts = _street_verts(shape_poly, base, middle, sampler)
        bounds = hc.bounds_of(verts)
        key = f"{hc.pack_key(bounds):016x}"
        if key in existing_keys:
            continue
        existing_keys.add(key)
        shape_hash = bs.sha(repr(hc.canonical(verts)).encode())[:16]
        # Post-2015 mid-to-high-rise residential towers (under ~95 m) vs tall commercial/mixed towers.
        home = high < 950
        storey = 34
        style_int = storey | (int(home) << 16) | (4 << 20)  # lobby ground
        row = dict(
            id=key,
            shape=shape_hash,
            copies=1,
            base=base,
            verts=verts,
            bounds=list(bounds),
            style=style_int,
            wall=0,
            trim=0,
            storey=storey,
            home=home,
            special=0,
            ground="lobby",
            eave=middle,
            middle=middle,
            high=high,
            area=round(shape_poly.area / 100, 1),
            painted=False,
            sliver=False,
            roof=0,
            source="far",
        )
        if sids:
            row["replaces"] = sids
        new_rows.append(row)
        new_roofs[key + shape_hash] = np.where(seen, heights, bs.NO_SAMPLE).astype("<i2")

    return new_rows, new_roofs, replaced_ids


def build(dist, least=TALL, near=None):
    pin, live = json.loads(hc.PIN.read_bytes()), json.loads((dist / "sf/current.json").read_bytes())
    bs.need(pin["release"] == live.get("release"), "not the pinned release")
    manifest = dist / "sf" / pin["manifest"]
    man = json.loads(bs.read_pinned(manifest, pin["release"]))
    [tiles] = [v["tiles"] for v in man["levels"] if v["level"] == 0]

    def tile(name):
        return bs.read_pinned(manifest.parent / tiles[name]["path"], tiles[name]["sha256"]) if name in tiles else None

    loaded_names = [name for name in sorted(tiles) if near is None or beside_tile(name, near)]
    copies = [row for name in loaded_names for row in bs.read_rows(name, tile(name))]
    groups = bs.partition(copies)
    rows, roofs, tops = [], {}, bs.Tops(tile)
    # Neighbours in the city read the same tiles, so go tile by tile.
    for (key, shape), own in sorted(groups.items(), key=lambda g: (g[1][0].tile, g[0])):
        found = tall(own, tops, least)
        if found:
            record, heights, seen, inside = found
            rows.append({"id": key, "shape": shape[:16], "copies": len(own), **record})
            roofs[key + shape[:16]] = np.where(seen, heights, bs.NO_SAMPLE).astype("<i2")

    # Second source: buildings known only to the far scan (post-survey towers & masses replacing undersized outlines).
    far = man.get("far")
    if far and loaded_names:
        xs_t = [int(n.split("_")[0]) for n in loaded_names]
        zs_t = [int(n.split("_")[1]) for n in loaded_names]
        world_bounds = (min(xs_t) * hc.TILE, min(zs_t) * hc.TILE, (max(xs_t) + 1) * hc.TILE, (max(zs_t) + 1) * hc.TILE)
        sampler = BaySampler(tile)
        far_tiles = far.get("tiles", {})

        def far_blobs_in(box_w):
            bx0, bz0, bx1, bz1 = box_w
            blobs = []
            for tk, recs in sorted(far_tiles.items()):
                tx_f, tz_f = map(int, tk.split("_"))
                if (tx_f + 1) * FAR_TILE < bx0 or tx_f * FAR_TILE > bx1 or (tz_f + 1) * FAR_TILE < bz0 or tz_f * FAR_TILE > bz1:
                    continue
                for rec in recs:
                    if rec:
                        blobs.append((manifest.parent / rec["path"]).read_bytes())
            return blobs

        bridge_polys = load_bridge_polys(dist / "bay/bridges.bin")
        extra_fn = lambda b: extract_far_faces_from_bytes(far_blobs_in(b), sampler, b, include_numbered=True)
        far_rows, far_roofs, replaced_ids = find_far_sites(
            far_blobs_in(world_bounds),
            sampler,
            world_bounds,
            rows,
            bridge_polys=bridge_polys,
            least=least,
            near=near,
            extra_faces_for_box=extra_fn,
        )
        if replaced_ids:
            rows = [r for r in rows if r["id"] not in replaced_ids]
            for r_id in replaced_ids:
                for k in [rk for rk in roofs if rk.startswith(r_id)]:
                    del roofs[k]
        rows.extend(far_rows)
        roofs.update(far_roofs)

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
    far_n = sum(r.get("source") == "far" for r in rows)
    print(len(rows), "buildings,", far_n, "from far scan,", sum(r["sliver"] for r in rows), "slivers,", sum(r["high"] >= 600 for r in rows), "over 60 m")


if __name__ == "__main__":
    main()
