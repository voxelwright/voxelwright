#!/usr/bin/env python3
"""Survey San Francisco's elevated bridges, viaducts, highway ramps, and untagged overpasses (#228).

Reads the city run's street graphs (`packs/graph/*.json`), the raw 0.25 m LiDAR + 1 m bare-earth DEM
inputs (`sf-450-city/inputs/*.zip`), and `engine/sf/heroes.json`, and emits a deterministic, compact
Brotli-compressed JSON survey (`engine/sf/bridges-survey.json.br`) that `engine/sf/bridges.mjs`
compiles into `bay/bridges.bin` without needing the multi-gigabyte raw LiDAR archive at build or CI time.

Usage:
    ~/.village/engine/bay/venv/bin/python engine/bay/bridges_survey.py \
        [--graphs ~/.village/engine/bay/sf-450-city/packs/graph] \
        [--inputs ~/.village/engine/bay/sf-450-city/inputs] \
        [--out engine/sf/bridges-survey.json.br]
"""
import argparse
import glob
import io
import json
import math
import os
import subprocess
import zipfile
from collections import OrderedDict, defaultdict
import numpy as np

E0, N0, SEA = 500_000.0, 4_250_000.0, 1.0

# Hero bridge geometry matching engine/core/src/heroes.rs (#228, #249):
#   sort 2 = Golden Gate Bridge: curved south approach (-1316..-1140) and north approach (1220..1416)
#   sort 4 = Bay Bridge western span: u in [-1438, 1438], |w| <= 26
GG_101_SOUTH = [
    (-1330.0, 74.0), (-1310.0, 62.2), (-1300.0, 56.3), (-1280.0, 44.5), (-1260.0, 33.9),
    (-1240.0, 24.4), (-1220.0, 16.7), (-1200.0, 10.5), (-1180.0, 5.6), (-1160.0, 2.4), (-1140.0, 0.0),
]
GG_101_NORTH = [
    (1220.0, 0.0), (1253.0, -3.5), (1282.0, -8.5), (1311.0, -16.5), (1325.0, -21.5),
    (1354.0, -34.5), (1380.0, -48.5), (1405.0, -66.0), (1425.0, -81.0),
]


def _interp_curve_offset(pts, u, w):
    i = 1
    while i < len(pts) - 1 and pts[i][0] < u:
        i += 1
    (u0, w0), (u1, w1) = pts[i - 1], pts[i]
    slope = (w1 - w0) / (u1 - u0)
    centre = w0 + slope * (u - u0)
    return (w - centre) / math.sqrt(1.0 + slope * slope)


def gg_offset_m(u, w):
    if u < GG_101_SOUTH[-1][0]:
        return _interp_curve_offset(GG_101_SOUTH, u, w)
    if u > GG_101_NORTH[0][0]:
        return _interp_curve_offset(GG_101_NORTH, u, w)
    return w


HERO_BRIDGE_SORTS = {2, 4}

MOTORWAY_HW = {"motorway", "motorway_link"}
OVERPASS_CANDIDATE_HW = {
    "motorway", "motorway_link", "trunk", "trunk_link",
    "primary", "primary_link", "secondary", "secondary_link",
    "tertiary", "tertiary_link", "residential",
}


def latlon_to_world_m(lat, lon):
    """WGS84 lat/lon -> UTM 10N world metres relative to (E0, N0), matching page/bay.ts `place` / 10."""
    zone = 10
    a = 6378137.0
    f = 1.0 / 298.257223563
    n = f / (2.0 - f)
    rad = math.pi / 180.0
    A = (a / (1.0 + n)) * (1.0 + n**2 / 4.0 + n**4 / 64.0)
    alpha = [
        n / 2.0 - (2.0 * n**2) / 3.0 + (5.0 * n**3) / 16.0,
        (13.0 * n**2) / 48.0 - (3.0 * n**3) / 5.0,
        (61.0 * n**3) / 240.0,
    ]
    phi = lat * rad
    lam = (lon - (zone * 6 - 183)) * rad
    e = (2.0 * math.sqrt(n)) / (1.0 + n)
    t = math.sinh(math.atanh(math.sin(phi)) - e * math.atanh(e * math.sin(phi)))
    xi = math.atan(t / math.cos(lam))
    eta = math.atanh(math.sin(lam) / math.sqrt(1.0 + t * t))
    east, north = eta, xi
    for j, c in enumerate(alpha):
        k = 2 * (j + 1)
        east += c * math.cos(k * xi) * math.sinh(k * eta)
        north += c * math.sin(k * xi) * math.cosh(k * eta)
    east = 500000.0 + 0.9996 * A * east
    north = 0.9996 * A * north
    return east - E0, N0 - north


def load_hero_bridge_exclusions(heroes_path):
    boxes = []
    if not os.path.exists(heroes_path):
        return boxes
    for h in json.load(open(heroes_path)):
        sort = h.get("sort")
        if sort not in HERO_BRIDGE_SORTS:
            continue
        hx, hz = latlon_to_world_m(h["at"][0], h["at"][1])
        tx, tz = latlon_to_world_m(h["toward"][0], h["toward"][1])
        length = math.hypot(tx - hx, tz - hz) or 1.0
        boxes.append((h["name"], sort, hx, hz, (tx - hx) / length, (tz - hz) / length))
    return boxes


def inside_hero_bridge(boxes, xm, zm):
    for _, sort, hx, hz, ax, az in boxes:
        dx, dz = xm - hx, zm - hz
        u = dx * ax + dz * az
        w = dz * ax - dx * az
        if sort == 2:
            # Golden Gate Bridge: curved south approach (-1316..-1140) and north approach (1220..1416)
            if -1316.0 <= u <= 1416.0:
                if u < -1140.0 or u > 1220.0:
                    if abs(gg_offset_m(u, w)) <= 22.0:
                        return True
                elif abs(w) <= 36.0:
                    return True
        elif sort == 4:
            # Bay Bridge western suspension span (leaves Rincon west approach u < -1438 to surveyed I-80 viaduct)
            if -1438.0 <= u <= 1438.0 and abs(w) <= 26.0:
                return True
    return False


class RasterSampler:
    """LRU-cached sampler over sf-450-city/inputs/*.zip (ground.npy, top_mm.npy, count/multi/footprint)."""

    def __init__(self, inputs_dir, max_open=28):
        self.inputs_dir = inputs_dir
        self.max_open = max_open
        self.cache = OrderedDict()
        # Index square bounding boxes from zip filenames (e.g. 549.7_4175.5.zip -> east 549700..550700, north 4175500..4176500)
        self.squares = []
        for path in sorted(glob.glob(os.path.join(inputs_dir, "*.zip"))):
            base = os.path.basename(path)[:-4]
            parts = base.split("_")
            if len(parts) != 2:
                continue
            try:
                e0 = float(parts[0]) * 1000.0
                n0 = float(parts[1]) * 1000.0
            except ValueError:
                continue
            self.squares.append((e0, n0, path))
        self.by_key = {(int(round(e0)), int(round(n0))): path for e0, n0, path in self.squares}

    def _find_path(self, east, north):
        # Squares sit on 1 km grid offset at .7 km east and .5 km north (e.g. 549700, 4175500)
        ek = int(math.floor((east - 700.0) / 1000.0) * 1000 + 700)
        nk = int(math.floor((north - 500.0) / 1000.0) * 1000 + 500)
        p = self.by_key.get((ek, nk))
        if p:
            return p
        # Fallback: check 16 m margin of adjacent squares
        for de in (0, -1000, 1000):
            for dn in (0, -1000, 1000):
                cand = self.by_key.get((ek + de, nk + dn))
                if cand:
                    ce, cn = ek + de, nk + dn
                    if ce - 15 <= east <= ce + 1015 and cn - 15 <= north <= cn + 1015:
                        return cand
        return None

    def _load(self, path):
        if path in self.cache:
            self.cache.move_to_end(path)
            return self.cache[path]
        with zipfile.ZipFile(path) as zf:
            fr = json.loads(zf.read("frame.json"))
            dem = np.load(io.BytesIO(zf.read("ground.npy")))
            top = np.load(io.BytesIO(zf.read("top_mm.npy")))
            cnt = np.load(io.BytesIO(zf.read("count.npy")))
            mul = np.load(io.BytesIO(zf.read("multi.npy")))
            fp = np.load(io.BytesIO(zf.read("footprint.npy")))
        rec = {
            "west": float(fr["west"]),
            "north": float(fr["north"]),
            "step": float(fr.get("step", 0.25)),
            "dem": dem,
            "top": top,
            "cnt": cnt,
            "mul": mul,
            "fp": fp,
        }
        self.cache[path] = rec
        if len(self.cache) > self.max_open:
            self.cache.popitem(last=False)
        return rec

    def sample(self, xm, zm, win=2):
        """Return (dem_m, top_m, multi_ratio, in_building) in world metres (NAVD88 - SEA), or None."""
        east, north = E0 + xm, N0 - zm
        path = self._find_path(east, north)
        if not path:
            return None
        r = self._load(path)
        dem, top, cnt, mul, fp = r["dem"], r["top"], r["cnt"], r["mul"], r["fp"]
        west, north0, step = r["west"], r["north"], r["step"]

        # Bilinear DEM (groundStep = 1 m)
        fx, fy = east - west, north0 - north
        ix, iy = int(math.floor(fx)), int(math.floor(fy))
        if not (0 <= ix < dem.shape[1] - 1 and 0 <= iy < dem.shape[0] - 1):
            return None
        tx, ty = fx - ix, fy - iy
        g = (
            float(dem[iy, ix]) * (1 - tx) * (1 - ty)
            + float(dem[iy, ix + 1]) * tx * (1 - ty)
            + float(dem[iy + 1, ix]) * (1 - tx) * ty
            + float(dem[iy + 1, ix + 1]) * tx * ty
        ) - SEA

        # 0.25 m LiDAR patch (win=2 -> 5x5 = 1.25m x 1.25m window; rejects vehicles/poles via 35th percentile)
        tc = int(round((east - west) / step))
        tr = int(round((north0 - north) / step))
        if not (win <= tc < top.shape[1] - win and win <= tr < top.shape[0] - win):
            return (g, None, 0.0, False)
        p_top = top[tr - win:tr + win + 1, tc - win:tc + win + 1]
        p_cnt = cnt[tr - win:tr + win + 1, tc - win:tc + win + 1]
        p_mul = mul[tr - win:tr + win + 1, tc - win:tc + win + 1]
        p_fp = fp[tr - win:tr + win + 1, tc - win:tc + win + 1]

        in_bldg = bool(fp[tr, tc] > 0)
        c_sum = float(p_cnt.sum())
        m_ratio = float(p_mul.sum()) / max(1.0, c_sum)

        # Prefer non-building, low-multi-return pixels when computing deck height
        hard = (p_top > -1_000_000) & (p_fp == 0)
        low_veg = hard & ((p_cnt == 0) | (p_mul <= p_cnt * 0.25))
        vals = p_top[low_veg] if low_veg.sum() >= 3 else p_top[hard]
        if vals.size == 0:
            tv = None
        else:
            # 35th percentile rejects transient trucks/cars/sign gantries on the road deck!
            tv = float(np.percentile(vals, 35)) / 1000.0 - SEA
        return (g, tv, m_ratio, in_bldg)

    def sample_top_point(self, xm, zm):
        """Fast 3x3 hard-surface top height at (xm, zm) for transverse deck width probing."""
        east, north = E0 + xm, N0 - zm
        path = self._find_path(east, north)
        if not path:
            return None, False, 1.0
        r = self._load(path)
        tc = int(round((east - r["west"]) / r["step"]))
        tr = int(round((r["north"] - north) / r["step"]))
        top, cnt, mul, fp = r["top"], r["cnt"], r["mul"], r["fp"]
        if not (1 <= tc < top.shape[1] - 1 and 1 <= tr < top.shape[0] - 1):
            return None, False, 1.0
        if fp[tr, tc] > 0:
            return None, True, 0.0
        p_top = top[tr - 1:tr + 2, tc - 1:tc + 2]
        p_cnt = cnt[tr - 1:tr + 2, tc - 1:tc + 2]
        p_mul = mul[tr - 1:tr + 2, tc - 1:tc + 2]
        m_ratio = float(p_mul.sum()) / max(1.0, float(p_cnt.sum()))
        vals = p_top[p_top > -1_000_000]
        if vals.size == 0:
            return None, False, m_ratio
        return float(np.median(vals)) / 1000.0 - SEA, False, m_ratio


# ── Deck height rule (#2265) ──
# A deck's height comes from the lidar's hard-surface top. On its own line that top can be a vehicle: a truck caught
# in the scan reads about 4 m over the road for as long as it is, and the profile climbs to meet it. The road around
# the vehicle is still in the scan, so the height is read across the deck as well as on its line, and the tops that
# stand more than VEHICLE_OVER_M over (or under) the middle of them are dropped before the median is taken.
VEHICLE_OVER_M = 1.5
ACROSS_STEP_M = 1.25
ACROSS_INSET_M = 0.5
ACROSS_MAX_M = 8.0
MAX_DROP_M = 2.5
MOTORWAY_GRADE = 0.11


def across_offsets(hl, hr, step=ACROSS_STEP_M, inset=ACROSS_INSET_M, cap=ACROSS_MAX_M):
    """Signed transverse offsets (m, + to the left) every `step` inside a deck of half-widths hl/hr, inset from its edges."""
    out = []
    for side, half in ((1.0, hl), (-1.0, hr)):
        lim = min(cap, max(0.0, half - inset))
        k = 1
        while k * step <= lim + 1e-6:
            out.append(side * k * step)
            k += 1
    return out


def robust_deck_top(lane_top, across_tops, offsets=None, over=VEHICLE_OVER_M, fit_dev=0.5):
    """The road surface (m) on the deck's line from the top there and the tops across it (at signed `offsets`, m):
    the tops more than `over` from their median are dropped (a vehicle on the line, or a gap beside it). A deck is
    banked, so with offsets the height is the line fitted across the deck through the rest, read at the deck's line,
    refitted once without any top `fit_dev` off it; without offsets, the median of the rest. None if no top survives."""
    pts = [(0.0, lane_top)] + list(zip(offsets if offsets is not None else [None] * len(across_tops), across_tops))
    pts = [(o, t) for o, t in pts if t is not None and math.isfinite(t)]
    if not pts:
        return None
    med = float(np.median([t for _, t in pts]))
    keep = [(o, t) for o, t in pts if abs(t - med) <= over]
    if not keep:
        return None
    if offsets is None or len(keep) < 3:
        return float(np.median([t for _, t in keep]))
    for _ in range(2):
        a, b = np.polyfit([o for o, _ in keep], [t for _, t in keep], 1)
        tight = [(o, t) for o, t in keep if abs(t - (a * o + b)) <= fit_dev]
        if len(tight) < 3 or len(tight) == len(keep):
            return float(b)
        keep = tight
    return float(np.polyfit([o for o, _ in keep], [t for _, t in keep], 1)[1])


def hard_top(sampler, xm, zm):
    """(dem, hard-surface top or None) at a point, filtered the way the survey filters its deck samples."""
    samp = sampler.sample(xm, zm, win=2)
    if samp is None:
        return None, None
    g, tv, mr, in_bldg = samp
    return g, (tv if (tv is not None and not in_bldg and mr < 0.30) else None)


def sample_deck_top(sampler, xm, zm, tx, tz, hl, hr):
    """(dem, lane-line top, across tops) at a deck point with unit tangent (tx, tz); the left normal is (-tz, tx)."""
    lnx, lnz = -tz, tx
    g, lane = hard_top(sampler, xm, zm)
    across = []
    for o in across_offsets(hl, hr):
        across.append(hard_top(sampler, xm + lnx * o, zm + lnz * o)[1])
    return g, lane, across


def despike_profile(s, tops, max_dev=0.5, window=25.0, pinned=()):
    """Along-track: a vertex whose robust top stands more than `max_dev` off the line through its neighbours within
    `window` m (a wide load, a gantry, a gap the across read could not reject) takes that line's height instead. The
    worst vertex goes first and the lines are refitted after each, so one spike does not drag its neighbours."""
    out = list(tops)
    n = len(s)

    def fit_at(i):
        nb = [(s[j], out[j]) for j in range(n) if j != i and out[j] is not None and abs(s[j] - s[i]) <= window]
        if len(nb) < 2 or not (min(p[0] for p in nb) < s[i] < max(p[0] for p in nb)):
            return None
        a, b = np.polyfit([p[0] for p in nb], [p[1] for p in nb], 1)
        return float(a * s[i] + b)

    for _ in range(n):
        worst = None
        for i in range(n):
            if out[i] is None or i in pinned:
                continue
            f = fit_at(i)
            if f is not None and abs(out[i] - f) > max_dev and (worst is None or abs(out[i] - f) > worst[0]):
                worst = (abs(out[i] - f), i, f)
        if worst is None:
            break
        out[worst[1]] = worst[2]
    return out


def reheight_profile(s, old_y, lane_tops, across_tops, dems=None, across_offs=None, seed=0.25, grow=0.05, max_drop=MAX_DROP_M):
    """New deck heights (m) for one span: the robust road top along it (across, then along), written only where it is
    LOWER than the stored height. A vehicle only ever lifts a deck, and the stored heights also carry the survey's
    smoothing, grade limits, pins and upper-deck ceilings, which a raw read must not undo. A vertex moves when the road
    is more than `seed` m under it, or `grow` m under it beside a vertex that moved (so a run ends without a step);
    a drop over `max_drop` m is a gap or the ground through the deck, not a vehicle, and is left alone."""
    n = len(s)
    tops = [robust_deck_top(lane_tops[i], across_tops[i], None if across_offs is None else across_offs[i])
            for i in range(n)]
    # A crest confirmed across the deck and by the old profile need not lie on its neighbours' chord.
    supported = {i for i, top in enumerate(tops) if top is not None and abs(old_y[i] - top) <= grow
                 and any(t is not None for t in across_tops[i])}
    robust = despike_profile(s, tops, pinned=supported)
    drop = [None] * n
    for i in range(n):
        r = robust[i]
        if r is None:
            continue
        if dems is not None and dems[i] is not None:
            r = max(r, dems[i])
        d = old_y[i] - r
        if 0.0 < d <= max_drop:
            drop[i] = d
    moved = [d is not None and d > seed for d in drop]
    changed = True
    while changed:
        changed = False
        for i in range(n):
            if moved[i] or drop[i] is None or drop[i] <= grow:
                continue
            if (i > 0 and moved[i - 1]) or (i + 1 < n and moved[i + 1]):
                moved[i] = True
                changed = True
    return [old_y[i] - drop[i] if moved[i] else old_y[i] for i in range(n)]


def parse_layer(val):
    try:
        return int(str(val))
    except (ValueError, TypeError):
        return 0


def nominal_half_width(hw, lanes, two_way):
    """Reasonable deck half-width (m) including shoulders/barriers (or sidewalks on city streets)."""
    eff = max(1, lanes)
    if hw == "motorway":
        # Caltrans freeway: 3.6 m lanes + shoulders + barriers
        return max(4.2, eff * 1.85 + 2.3)
    if hw in ("motorway_link", "trunk_link"):
        return max(3.6, eff * 1.85 + 1.9)
    if hw in ("trunk", "primary", "secondary"):
        return max(4.0, eff * 1.7 + 2.2)
    if hw in ("primary_link", "secondary_link"):
        return max(3.4, eff * 1.75 + 1.7)
    if hw in ("tertiary", "tertiary_link"):
        return max(3.4, eff * 1.6 + 1.8)
    # residential / service
    return max(3.0, eff * 1.5 + 1.6)


def seg_dist_2d(px, pz, ax, az, bx, bz):
    dx, dz = bx - ax, bz - az
    l2 = dx * dx + dz * dz
    if l2 < 1e-6:
        return math.hypot(px - ax, pz - az), 0.0
    t = max(0.0, min(1.0, ((px - ax) * dx + (pz - az) * dz) / l2))
    return math.hypot(px - (ax + t * dx), pz - (az + t * dz)), t


def seg_intersect_2d(a, b, c, d):
    def cross(o, p, q):
        return (p[0] - o[0]) * (q[1] - o[1]) - (p[1] - o[1]) * (q[0] - o[0])
    d1, d2 = cross(c, d, a), cross(c, d, b)
    d3, d4 = cross(a, b, c), cross(a, b, d)
    if ((d1 > 0 and d2 < 0) or (d1 < 0 and d2 > 0)) and ((d3 > 0 and d4 < 0) or (d3 < 0 and d4 > 0)):
        return True
    return False


class SpatialSegments:
    """20 m bucket spatial grid over 2D segments with arbitrary payload."""

    def __init__(self, cell_size=25.0):
        self.cs = cell_size
        self.grid = defaultdict(list)

    def add(self, ax, az, bx, bz, pad, payload):
        x0 = int(math.floor((min(ax, bx) - pad) / self.cs))
        x1 = int(math.floor((max(ax, bx) + pad) / self.cs))
        z0 = int(math.floor((min(az, bz) - pad) / self.cs))
        z1 = int(math.floor((max(az, bz) + pad) / self.cs))
        item = (ax, az, bx, bz, pad, payload)
        for gx in range(x0, x1 + 1):
            for gz in range(z0, z1 + 1):
                self.grid[(gx, gz)].append(item)

    def query_point(self, px, pz):
        gx = int(math.floor(px / self.cs))
        gz = int(math.floor(pz / self.cs))
        return self.grid.get((gx, gz), ())


def resample_polyline(pts, step_m=4.5):
    """Resample 2D polyline (in metres) so consecutive vertices are at most ~step_m apart while keeping original corners."""
    if len(pts) < 2:
        return list(pts)
    out = [pts[0]]
    for i in range(len(pts) - 1):
        ax, az = pts[i]
        bx, bz = pts[i + 1]
        d = math.hypot(bx - ax, bz - az)
        if d < 0.2:
            continue
        n = max(1, int(math.ceil(d / step_m)))
        for k in range(1, n + 1):
            u = k / n
            out.append((ax + (bx - ax) * u, az + (bz - az) * u))
    return out


def polyline_arc(pts):
    s = [0.0]
    for i in range(1, len(pts)):
        s.append(s[-1] + math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]))
    return s


def tangent_at(pts, i):
    n = len(pts)
    i0 = max(0, i - 1)
    i1 = min(n - 1, i + 1)
    dx = pts[i1][0] - pts[i0][0]
    dz = pts[i1][1] - pts[i0][1]
    l = math.hypot(dx, dz)
    if l < 1e-6:
        return 1.0, 0.0
    return dx / l, dz / l


def load_all_edges(graphs_dir):
    """Load & deduplicate all road edges across all 155 SF street graphs into undirected edges with exact OSM nodes."""
    # First deduplicate directed segments by id
    directed = {}
    for p in sorted(glob.glob(os.path.join(graphs_dir, "*.json"))):
        d = json.load(open(p))
        for r in d.get("roads", []):
            rid = r.get("id")
            if not rid:
                continue
            pts = r.get("line") or []
            if len(pts) < 2:
                continue
            # Prefer longer/more-detailed copy if duplicated across square boundary
            prev = directed.get(rid)
            if prev is None or len(pts) > len(prev["line"]):
                directed[rid] = r

    # Collapse exact reverse duplicates of two-way streets (same way_id & reversed endpoint nodes)
    undirected = {}
    for rid, r in directed.items():
        parts = rid.split("/")
        wid = parts[0]
        nodes = r.get("nodes") or []
        if len(nodes) >= 2:
            na, nb = nodes[0], nodes[-1]
        else:
            na, nb = int(parts[1]), int(parts[2])
        key = (wid, min(na, nb), max(na, nb))
        pts_m = [(pt[0] / 10.0, pt[1] / 10.0) for pt in r["line"]]
        lanes = max(1, int(r.get("lanes") or 1))
        br = str(r.get("bridge") or "no")
        if br == "None":
            br = "no"
        tn = str(r.get("tunnel") or "no")
        if tn == "None":
            tn = "no"
        layer = parse_layer(r.get("layer", 0))
        hw = r.get("highway") or ""
        name = r.get("name") or ""

        if key in undirected:
            e = undirected[key]
            # Opposite direction of same undirected segment -> two-way road!
            if e["na"] == nb and e["nb"] == na:
                e["lanes"] += lanes
                e["two_way"] = True
        else:
            undirected[key] = {
                "key": key,
                "wid": wid,
                "na": na,
                "nb": nb,
                "pts": pts_m,
                "lanes": lanes,
                "two_way": False,
                "hw": hw,
                "bridge": br,
                "tunnel": tn,
                "layer": layer,
                "name": name,
            }
    return list(undirected.values())


def chain_edges(edges):
    """Chain contiguous edges sharing the same OSM way_id, layer, and bridge/tunnel state into ordered polylines."""
    groups = defaultdict(list)
    for e in edges:
        groups[(e["wid"], e["layer"], e["bridge"] != "no", e["tunnel"] != "no")].append(e)

    chains = []
    for (wid, layer, is_br, is_tn), elist in sorted(groups.items()):
        adj = defaultdict(list)
        for idx, e in enumerate(elist):
            adj[e["na"]].append((idx, False))
            adj[e["nb"]].append((idx, True))
        used = [False] * len(elist)

        # Start from degree-1 nodes first, then any remaining cycles
        starts = [n for n, lst in adj.items() if len(lst) != 2]
        for start_pass in (0, 1):
            candidates = starts if start_pass == 0 else list(adj.keys())
            for node in candidates:
                for idx, rev in adj[node]:
                    if used[idx]:
                        continue
                    # Walk chain forward from `node` along edge `idx`
                    used[idx] = True
                    e0 = elist[idx]
                    pts = list(reversed(e0["pts"])) if rev else list(e0["pts"])
                    n_start = e0["nb"] if rev else e0["na"]
                    cur = e0["na"] if rev else e0["nb"]
                    seg_edges = [e0]
                    while True:
                        nxt = None
                        for nidx, nrev in adj[cur]:
                            if not used[nidx]:
                                nxt = (nidx, nrev)
                                break
                        if nxt is None:
                            break
                        nidx, nrev = nxt
                        used[nidx] = True
                        en = elist[nidx]
                        epts = list(reversed(en["pts"])) if nrev else list(en["pts"])
                        pts.extend(epts[1:])
                        cur = en["na"] if nrev else en["nb"]
                        seg_edges.append(en)
                    lanes = max(e["lanes"] for e in seg_edges)
                    two_way = any(e["two_way"] for e in seg_edges)
                    chains.append({
                        "wid": wid,
                        "layer": layer,
                        "is_bridge": is_br,
                        "is_tunnel": is_tn,
                        "hw": e0["hw"],
                        "name": e0["name"],
                        "lanes": lanes,
                        "two_way": two_way,
                        "n_start": n_start,
                        "n_end": cur,
                        "pts": pts,
                        "edge_keys": [e["key"] for e in seg_edges],
                    })
    return chains


def is_cantilevered_sidehill(sampler, xm, zm, tx, tz):
    """Detect cantilevered retaining-wall motorway decks where LiDAR road surface is flat across ±2.5 m
    while bare-earth DEM drops steeply off a side-hill cliff (fixes Paul/Silver/Cesar Chavez/Presidio cuts, #249)."""
    lnx, lnz = -tz, tx
    sl = sampler.sample(xm + lnx * 2.5, zm + lnz * 2.5, win=1)
    sr = sampler.sample(xm - lnx * 2.5, zm - lnz * 2.5, win=1)
    if sl is None or sr is None:
        return False
    gl, tl, mrl, bl = sl
    gr, tr, mrr, br = sr
    if tl is None or tr is None or bl or br or mrl > 0.25 or mrr > 0.25:
        return False
    dem_drop = abs(gl - gr)
    top_flat = abs(tl - tr)
    min_dem = min(gl, gr)
    top_mid = 0.5 * (tl + tr)
    return dem_drop >= 1.15 and top_flat <= 0.50 and (top_mid - min_dem) >= 0.95


def walk_approach(node_id, from_pt, node_edges, sampler=None, hero_boxes=(), max_len=115.0, min_len=9.0, consumed_edges=None, prefer_motorway=True, ribbon_grid=None, own_layer=0):
    """Walk along connected non-bridge, non-tunnel approach roads across consecutive OSM edges until the road
    genuinely reaches bare-earth ground (`top - dem < 0.75 m` and not cantilevered side-hill) plus `min_len` m
    ramp-in, stopping cleanly before any bridge, tunnel portal, or hero bridge (#249).
    Returns `(pts, stopped_at_tunnel)`."""
    out = []
    visited_keys = set()
    walked_keys = []
    cur_node = node_id
    prev_pt = from_pt
    acc = 0.0
    grounded_run = 0.0
    stopped_at_tunnel = False

    while acc < max_len:
        # Check if cur_node already hits a tunnel portal (e.g. Battery / Main Post Tunnel)
        if cur_node != node_id:
            if any(e["tunnel"] != "no" or e["layer"] < 0 for e in node_edges.get(cur_node, ())):
                stopped_at_tunnel = True
                break
            if any(e["bridge"] != "no" or (e["layer"] > 0 and e["hw"] in MOTORWAY_HW) for e in node_edges.get(cur_node, ())):
                break

        cands = []
        for e in node_edges.get(cur_node, ()):
            if e["key"] in visited_keys:
                continue
            if e["bridge"] != "no" or e["tunnel"] != "no" or e["layer"] < 0:
                continue
            if e["layer"] > 0 and e["hw"] in MOTORWAY_HW:
                continue
            if e["na"] == cur_node:
                epts = list(e["pts"])
                nxt_node = e["nb"]
            elif e["nb"] == cur_node:
                epts = list(reversed(e["pts"]))
                nxt_node = e["na"]
            else:
                continue
            if len(epts) < 2:
                continue
            dx0, dz0 = epts[1][0] - epts[0][0], epts[1][1] - epts[0][1]
            l0 = math.hypot(dx0, dz0)
            if l0 < 1e-4:
                continue
            bx, bz = epts[0][0] - prev_pt[0], epts[0][1] - prev_pt[1]
            bl = math.hypot(bx, bz) or 1.0
            align = (dx0 * bx + dz0 * bz) / (l0 * bl)
            if align < 0.35:
                continue
            score = align + (0.35 if (prefer_motorway and e["hw"] in MOTORWAY_HW) else 0.0)
            cands.append((score, e, epts, nxt_node))
        if not cands:
            break
        cands.sort(key=lambda x: -x[0])
        _, best_e, epts, nxt_node = cands[0]
        visited_keys.add(best_e["key"])
        walked_keys.append(best_e["key"])

        sub_pts = resample_polyline(epts, step_m=4.0)
        done = False
        for i in range(len(sub_pts) - 1):
            ax, az = sub_pts[i]
            bx, bz = sub_pts[i + 1]
            d = math.hypot(bx - ax, bz - az)
            if d < 1e-4:
                continue
            if hero_boxes and inside_hero_bridge(hero_boxes, bx, bz):
                done = True
                break
            tx, tz = (bx - ax) / d, (bz - az) / d
            still_elev = False
            occluded_upper = False
            occluded_high_double = False
            if ribbon_grid is not None:
                for rax, raz, rbx, rbz, _, pay in ribbon_grid.query_point(bx, bz):
                    if pay["layer"] > own_layer:
                        rd, _ = seg_dist_2d(bx, bz, rax, raz, rbx, rbz)
                        if rd <= max(pay["hl"], pay["hr"]) + 2.5:
                            occluded_upper = True
                            if best_e["hw"] in MOTORWAY_HW and sampler is not None:
                                s_occ = sampler.sample(bx, bz, win=1)
                                if s_occ is not None and (pay["ay"] + pay["by"]) * 0.5 - s_occ[0] > 14.0:
                                    occluded_high_double = True
                            break
            if occluded_high_double:
                still_elev = True
            elif sampler is not None and not occluded_upper:
                samp = sampler.sample(bx, bz, win=2)
                if samp is not None:
                    g, tv, mr, in_bldg = samp
                    if tv is not None and not in_bldg and mr < 0.30 and (tv - g) >= 0.75:
                        still_elev = True
                    elif best_e["hw"] in MOTORWAY_HW and is_cantilevered_sidehill(sampler, bx, bz, tx, tz):
                        still_elev = True
            if not still_elev:
                # Accumulate grounded ramp-in up to min_len
                if acc + d >= min_len and grounded_run + d >= min_len:
                    rem = max(0.0, max(min_len - acc, min_len - grounded_run))
                    u = min(1.0, rem / d)
                    out.append((ax + (bx - ax) * u, az + (bz - az) * u))
                    acc += d * u
                    done = True
                    break
                grounded_run += d
            else:
                grounded_run = 0.0

            if acc + d >= max_len:
                u = (max_len - acc) / d
                out.append((ax + (bx - ax) * u, az + (bz - az) * u))
                acc = max_len
                done = True
                break
            out.append((bx, bz))
            acc += d
            prev_pt = (ax, az)
        if done:
            break
        cur_node = nxt_node

    if consumed_edges is not None and acc > min_len + 4.0:
        for k in walked_keys[:-1]:
            consumed_edges.add(k)
    return out, stopped_at_tunnel


def interpolate_profile(s, y_raw, valid, dem, y_ceil=None, max_grade=MOTORWAY_GRADE, pin_start=False, pin_end=False):
    """Fit a silky-smooth, grade-constrained longitudinal bridge deck profile from noisy LiDAR samples."""
    n = len(s)
    idx_v = [i for i in range(n) if valid[i]]
    if not idx_v:
        out = []
        for i in range(n):
            if y_ceil and y_ceil[i] is not None and (y_ceil[i] - dem[i]) > 14.0:
                # Double-deck lower viaduct occluded by a tall upper deck (e.g. Bay Bridge west approach lower deck, #249)
                out.append(max(dem[i] + 5.2, y_ceil[i] - 7.6))
            else:
                v = dem[i] + 5.2
                if y_ceil and y_ceil[i] is not None:
                    v = min(v, y_ceil[i] - 5.0)
                out.append(v)
        return out

    # Step 1: Running-median filter (+/- 18 m window) rejects multi-sample spikes (sign gantries, overhanging trees,
    # building edges, or higher-deck bleed) AND multi-sample potholes (gaps between parallel decks).
    keep = []
    for i in idx_v:
        if (pin_start and i == 0) or (pin_end and i == n - 1):
            keep.append(i)
            continue
        win_vals = [y_raw[j] for j in idx_v if abs(s[j] - s[i]) <= 18.0]
        if len(win_vals) >= 3:
            med = float(np.median(win_vals))
            if abs(y_raw[i] - med) > 1.6:
                continue
        keep.append(i)
    if not keep:
        keep = list(idx_v)

    # Step 2: Linear interpolation across invalid/occluded/rejected gaps
    y = [0.0] * n
    for i in range(n):
        if i <= keep[0]:
            y[i] = y_raw[keep[0]]
        elif i >= keep[-1]:
            y[i] = y_raw[keep[-1]]
        else:
            lo, hi = 0, len(keep) - 1
            while lo + 1 < hi:
                mid = (lo + hi) // 2
                if keep[mid] <= i:
                    lo = mid
                else:
                    hi = mid
            ia, ib = keep[lo], keep[hi]
            u = (s[i] - s[ia]) / max(1e-6, s[ib] - s[ia])
            y[i] = y_raw[ia] * (1 - u) + y_raw[ib] * u

    # Step 3: Apply upper-deck clearance ceiling before smoothing so transitions into/out of double-deck sections are gradual
    if y_ceil:
        for i in range(n):
            if y_ceil[i] is not None:
                y[i] = min(y[i], y_ceil[i] - 5.0)

    # Step 4: Iterative grade-limiting + smoothing so no bridge ever has an abrupt step or unnavigable spike
    for _ in range(24):
        # Symmetric grade projection (forward & backward)
        for i in range(1, n):
            max_dy = max_grade * max(0.5, s[i] - s[i - 1])
            dy = y[i] - y[i - 1]
            if abs(dy) > max_dy:
                excess = (abs(dy) - max_dy) * (1.0 if dy > 0 else -1.0)
                if pin_start and i - 1 == 0:
                    y[i] -= excess
                elif pin_end and i == n - 1:
                    y[i - 1] += excess
                else:
                    y[i - 1] += excess * 0.5
                    y[i] -= excess * 0.5
        for i in range(n - 2, -1, -1):
            max_dy = max_grade * max(0.5, s[i + 1] - s[i])
            dy = y[i + 1] - y[i]
            if abs(dy) > max_dy:
                excess = (abs(dy) - max_dy) * (1.0 if dy > 0 else -1.0)
                if pin_end and i + 1 == n - 1:
                    y[i] += excess
                elif pin_start and i == 0:
                    y[i + 1] -= excess
                else:
                    y[i] += excess * 0.5
                    y[i + 1] -= excess * 0.5
        # Soft smoothing pass
        nxt = list(y)
        for i in range(1, n - 1):
            w0 = 1.0 / max(1.0, s[i] - s[i - 1])
            w1 = 1.0 / max(1.0, s[i + 1] - s[i])
            avg = (y[i - 1] * w0 + y[i + 1] * w1) / (w0 + w1)
            nxt[i] = 0.65 * y[i] + 0.35 * avg
        y = nxt
        if y_ceil:
            for i in range(n):
                if y_ceil[i] is not None:
                    y[i] = min(y[i], y_ceil[i] - 4.8)
        for i in range(n):
            if y[i] < dem[i]:
                y[i] = dem[i]
        if pin_start:
            y[0] = dem[0]
        if pin_end:
            y[-1] = dem[-1]

    # Final grade cleanup pass so every adjacent pair satisfies max_grade cleanly while respecting grounded pins (#249)
    for _ in range(20):
        if pin_start:
            y[0] = dem[0]
        if pin_end:
            y[-1] = dem[-1]
        for i in range(1, n):
            max_dy = max_grade * max(0.5, s[i] - s[i - 1])
            dy = y[i] - y[i - 1]
            if abs(dy) > max_dy:
                excess = (abs(dy) - max_dy) * (1.0 if dy > 0 else -1.0)
                if pin_start and i - 1 == 0:
                    y[i] -= excess
                elif pin_end and i == n - 1:
                    y[i - 1] += excess
                else:
                    y[i - 1] += excess * 0.5
                    y[i] -= excess * 0.5
        for i in range(n - 2, -1, -1):
            max_dy = max_grade * max(0.5, s[i + 1] - s[i])
            dy = y[i + 1] - y[i]
            if abs(dy) > max_dy:
                excess = (abs(dy) - max_dy) * (1.0 if dy > 0 else -1.0)
                if pin_end and i + 1 == n - 1:
                    y[i] += excess
                elif pin_start and i == 0:
                    y[i + 1] -= excess
                else:
                    y[i] += excess * 0.5
                    y[i + 1] -= excess * 0.5
        for i in range(n):
            if y[i] < dem[i]:
                y[i] = dem[i]
    return y


def measure_deck_widths(sampler, pts, ys, dems, hw, lanes, two_way, ribbon_grid, layer):
    """Measure true left/right deck half-widths from LiDAR drop-offs, bounded cleanly around nominal lane width."""
    nom = nominal_half_width(hw, lanes, two_way)
    min_hw = max(2.8, nom * 0.78)
    max_hw = min(22.0, nom + 4.5)
    left_meas, right_meas = [], []

    for i in range(1, len(pts) - 1, max(1, len(pts) // 24)):
        if ys[i] - dems[i] < 2.2:
            continue
        xm, zm = pts[i]
        # Skip if occluded by a higher deck
        occluded = False
        for ax, az, bx, bz, pad, pay in ribbon_grid.query_point(xm, zm):
            if pay["layer"] > layer:
                d, _ = seg_dist_2d(xm, zm, ax, az, bx, bz)
                if d <= pad:
                    occluded = True
                    break
        if occluded:
            continue
        tx, tz = tangent_at(pts, i)
        # In (x east, z south), LEFT normal is (tz, -tx), RIGHT normal is (-tz, tx)
        # Wait: cross((tx, tz), (nx, nz)) = tx*nz - tz*nx. For LEFT in (x east, z south), let's match bay.rs kerbs:
        # In bay.rs: cross(b - a, q - a) = dx*(qz-az) - dz*(qx-ax) > 0 => normal (-dz, +dx)!
        # Let's use exact convention: left normal = (-tz, +tx) so cross(T, N_left) = tx*tx - tz*(-tz) = +1 > 0!
        lnx, lnz = -tz, tx
        for side_sign, bucket in ((1.0, left_meas), (-1.0, right_meas)):
            edge = None
            dist = 1.5
            while dist <= max_hw + 1.0:
                px = xm + side_sign * lnx * dist
                pz = zm + side_sign * lnz * dist
                tv, in_bldg, mr = sampler.sample_top_point(px, pz)
                if in_bldg or mr > 0.35:
                    break
                if tv is None or tv < ys[i] - 1.5:
                    edge = dist - 0.25
                    break
                # Stop if we hit a much higher adjacent deck
                if tv > ys[i] + 2.2:
                    edge = dist - 0.5
                    break
                dist += 0.5
            if edge is not None and min_hw * 0.7 <= edge <= max_hw + 0.5:
                bucket.append(edge)

    hl = float(np.median(left_meas)) if len(left_meas) >= 3 else nom
    hr = float(np.median(right_meas)) if len(right_meas) >= 3 else nom
    hl = max(min_hw, min(max_hw, hl))
    hr = max(min_hw, min(max_hw, hr))
    return hl, hr


def rdp_3d(verts, eps_xy=0.25, eps_y=0.06):
    """3D RDP simplification preserving vflag transitions and smooth curves.
    Each vert is (x, z, y, hl, hr, vflags).
    """
    n = len(verts)
    if n <= 2:
        return verts
    keep = [False] * n
    keep[0] = keep[-1] = True
    # Always preserve vflags or width transitions
    for i in range(1, n - 1):
        if verts[i][5] != verts[i - 1][5] or verts[i][5] != verts[i + 1][5]:
            keep[i] = True
        elif abs(verts[i][3] - verts[i - 1][3]) > 0.4 or abs(verts[i][4] - verts[i - 1][4]) > 0.4:
            keep[i] = True

    # Run RDP between pinned indices
    pinned = [i for i in range(n) if keep[i]]
    for k in range(len(pinned) - 1):
        stack = [(pinned[k], pinned[k + 1])]
        while stack:
            a, b = stack.pop()
            if b <= a + 1:
                continue
            va, vb = verts[a], verts[b]
            dx, dz = vb[0] - va[0], vb[1] - va[1]
            l2 = dx * dx + dz * dz
            best_err, best_i = 0.0, -1
            for i in range(a + 1, b):
                vi = verts[i]
                if l2 < 1e-6:
                    t = 0.0
                    dxy = math.hypot(vi[0] - va[0], vi[1] - va[1])
                else:
                    t = max(0.0, min(1.0, ((vi[0] - va[0]) * dx + (vi[1] - va[1]) * dz) / l2))
                    dxy = math.hypot(vi[0] - (va[0] + t * dx), vi[1] - (va[1] + t * dz))
                dy = abs(vi[2] - (va[2] + t * (vb[2] - va[2])))
                err = max(dxy / eps_xy, dy / eps_y)
                if err > best_err:
                    best_err, best_i = err, i
            if best_err > 1.0 and best_i > a:
                keep[best_i] = True
                stack.append((a, best_i))
                stack.append((best_i, b))
    return [verts[i] for i in range(n) if keep[i]]


def _brotli(raw, decompress=False):
    js = ("const z=require('zlib'),b=require('fs').readFileSync(0);process.stdout.write(z.brotliDecompressSync(b))" if decompress else
          "const z=require('zlib'),b=require('fs').readFileSync(0);process.stdout.write(z.brotliCompressSync(b,{params:{[z.constants.BROTLI_PARAM_QUALITY]:11}}))")
    return subprocess.run(["node", "-e", js], input=raw, capture_output=True, check=True).stdout


def lower_steep_runs(ceiling, edges):
    """Highest legal profile below the original, propagating corrections across shared joints."""
    changed = True
    while changed:
        changed = False
        for a, b, limit in edges:
            if ceiling[a] < ceiling[b]:
                a, b = b, a
            if ceiling[a] > ceiling[b] + limit:
                ceiling[a] = ceiling[b] + limit
                changed = True


def follow_merges(spans, ceiling):
    """Carry a grade repair along open, overlapping decks that join the repaired run."""
    drops = {k: k[2] - y for k, y in ceiling.items()}
    for sp in spans:
        v = sp["v"]
        keys = {tuple(p[:3]) for p in v}
        if not any(drops[k] for k in keys):
            continue
        for other in spans:
            if other is sp or sp["layer"] != other["layer"] or not any(tuple(p[:3]) in keys for p in other["v"]):
                continue
            for p in other["v"]:
                if not p[5] & 3:
                    continue
                segments = ((a, b, *seg_dist_2d(*p[:2], *a[:2], *b[:2])) for a, b in zip(v, v[1:]))
                a, b, d, t = min(segments, key=lambda seg: seg[2])
                near = a if t < 0.5 else b
                if not near[5] & 3 or d > max(near[3:5]) + max(p[3:5]):
                    continue
                if abs(p[2] - ((1 - t) * a[2] + t * b[2])) > MAX_DROP_M * 40:
                    continue
                drop = round((1 - t) * drops[tuple(a[:3])] + t * drops[tuple(b[:3])])
                key = tuple(p[:3])
                ceiling[key] = min(ceiling[key], p[2] - drop)


def reconcile_heights(spans, per_span, held):
    """Reconcile all copies of each original (x, z, y4) and enforce grades in packed units."""
    joint = {}
    pinned = set()
    edges = []
    selected = []
    for idx, sp in enumerate(spans):
        keys = [tuple(p[:3]) for p in sp["v"]]
        if idx not in per_span or str(sp["wid"]) in held:
            pinned.update(keys)
            continue
        selected.append(sp)
        for k, height in zip(keys, per_span[idx]):
            joint[k] = max(joint.get(k, height), height)
        for a, b in zip(keys, keys[1:]):
            # Horizontal distances are cells, heights quarter-cells. Round toward a shallower grade.
            limit = math.floor(4 * MOTORWAY_GRADE * math.dist(a[:2], b[:2]))
            if sp["hw"] not in MOTORWAY_HW:
                # Surface streets can already be steeper. Never steepen those segments.
                limit = max(limit, abs(a[2] - b[2]))
            edges.append((a, b, limit))
    for k in pinned:
        joint[k] = k[2]

    # Correct pre-existing motorway grades before limiting new drops. A merge may cover the
    # same road for several vertices before its first exact joint. Move that open stretch too.
    ceiling = {k: k[2] for k in joint}
    lower_steep_runs(ceiling, edges)
    follow_merges(selected, ceiling)
    lower_steep_runs(ceiling, edges)
    for k, height in ceiling.items():
        if height < k[2] - MAX_DROP_M * 40 or (k in pinned and height != k[2]):
            raise ValueError("Motorway grade conflicts with a pinned joint or the 2.5 m drop limit")
        joint[k] = min(joint[k], height)

    # Reduce proposed drops on the low side of each steep edge. This can only raise a proposal
    # as far as the legal ceiling, so a pin stays fixed and no vertex rises above its old height.
    changed = True
    while changed:
        changed = False
        for a, b, limit in edges:
            if joint[a] < joint[b]:
                a, b = b, a
            if joint[b] < joint[a] - limit:
                joint[b] = joint[a] - limit
                changed = True
    return joint


def reheight(args):
    """--reheight: re-read every deck vertex's height from the lidar with the deck height rule and write the survey back
    with only heights changed (vertex y and the tops of piers standing under a lowered stretch). Needs no street graphs."""
    with open(args.out, "rb") as f:
        raw = _brotli(f.read(), decompress=True)
    survey = json.loads(raw)
    assert json.dumps(survey, separators=(",", ":")).encode("utf-8") == raw, "survey does not round-trip"
    spans = survey["spans"]
    only = set(args.wids.split(",")) if args.wids else None

    def tile_of(sp):
        e, n_ = E0 + sp["v"][0][0] / 10.0, N0 - sp["v"][0][1] / 10.0
        return (int(math.floor((e - 700.0) / 1000.0)), int(math.floor((n_ - 500.0) / 1000.0)))

    # Spans a hand fix in sf/bridges.mjs names keep their heights: those fixes name vertices by exact height and
    # refuse a survey that moved them. What the rule would have done there is printed for whoever redoes the fix.
    held = set()
    if args.hold_fixed and os.path.exists(args.hold_fixed):
        import re
        held = set(re.findall(r"'(\d{5,})'", open(args.hold_fixed).read()))
    order = sorted((i for i, sp in enumerate(spans) if only is None or str(sp["wid"]) in only), key=lambda i: (tile_of(spans[i]), i))
    cache = {}
    if args.samples and os.path.exists(args.samples):
        with open(args.samples) as f:
            cache = json.load(f)
    sampler = None
    per_span = {}
    for idx in order:
        sp = spans[idx]
        v = sp["v"]
        pts = [(p[0] / 10.0, p[1] / 10.0) for p in v]
        key = f"{idx}:{sp['wid']}"
        if key not in cache:
            if sampler is None:
                sampler = RasterSampler(args.inputs, max_open=args.max_open)
            rows = []
            for i, (xm, zm) in enumerate(pts):
                tx, tz = tangent_at(pts, i)
                g, lane, across = sample_deck_top(sampler, xm, zm, tx, tz, v[i][3] / 10.0, v[i][4] / 10.0)
                rows.append([g, lane, across])
            cache[key] = rows
        rows = cache[key]
        s = polyline_arc(pts)
        old = [p[2] / 40.0 for p in v]
        offs = [across_offsets(p[3] / 10.0, p[4] / 10.0) for p in v]
        new = reheight_profile(s, old, [r[1] for r in rows], [r[2] for r in rows], dems=[r[0] for r in rows], across_offs=offs)
        y4 = [int(round(y * 40.0)) if y != old[i] else v[i][2] for i, y in enumerate(new)]
        if str(sp["wid"]) in held:
            would = min((a - b[2]) / 40.0 for a, b in zip(y4, v))
            if would < 0:
                print(f"  held span {idx:4d} way {sp['wid']} (named by a fix): the rule would lower it up to {would:+.2f} m")
        per_span[idx] = y4
    if args.samples:
        with open(args.samples, "w") as f:
            json.dump(cache, f, allow_nan=False)

    joint = reconcile_heights(spans, per_span, held)
    changes = []
    moved_runs = []
    for idx in order:
        sp = spans[idx]
        v = sp["v"]
        new_v = []
        for p in v:
            ny = joint[tuple(p[:3])]
            new_v.append([p[0], p[1], ny, *p[3:]])
        deltas = [(nv[2] - p[2]) for nv, p in zip(new_v, v)]
        if any(deltas):
            moved_runs.append((idx, v, new_v, sp["thick"]))
            worst = min(range(len(deltas)), key=lambda i: deltas[i])
            changes.append((deltas[worst] / 40.0, idx, sp["wid"], worst, sum(1 for d in deltas if d)))
            sp["v"] = new_v
    changes.sort()
    print(f"Re-height: {len(order)} spans read, {len(changes)} lowered, {sum(c[4] for c in changes)} vertices moved")
    for d, idx, wid, worst, cnt in changes:
        print(f"  span {idx:4d} way {wid}: {cnt} vertices, max change {d:+.2f} m at vertex {worst}")

    # Piers under a lowered stretch go down with it: a pier within the deck's width whose top stood at most the
    # girder's depth plus 1 m under the old deck is lowered by the deck's change there.
    piers_moved = 0
    for p in survey["piers"]:
        best = None
        for idx, old_v, new_v, thick in moved_runs:
            for i in range(1, len(old_v)):
                a, b = old_v[i - 1], old_v[i]
                dx, dz = b[0] - a[0], b[1] - a[1]
                l2 = dx * dx + dz * dz
                if l2 <= 0:
                    continue
                t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / l2
                if t < 0.0 or t > 1.0:
                    continue
                off = abs((p[0] - a[0]) * dz - (p[1] - a[1]) * dx) / math.sqrt(l2)
                if off > max(a[3], a[4], b[3], b[4]) + 10:
                    continue
                oy = (a[2] + (b[2] - a[2]) * t) / 4.0  # cells
                ny = (new_v[i - 1][2] + (new_v[i][2] - new_v[i - 1][2]) * t) / 4.0
                under = oy - p[2]
                if 0 <= under <= thick + 10 and (best is None or off < best[0]):
                    best = (off, ny - oy)
        if best and round(best[1]):
            p[2] += int(round(best[1]))
            piers_moved += 1
    print(f"Re-height: {piers_moved} pier tops lowered with their decks")

    if args.dry_run:
        print("Dry run: survey not written")
        return
    out = json.dumps(survey, separators=(",", ":"), allow_nan=False).encode("utf-8")
    with open(args.out, "wb") as f:
        f.write(_brotli(out))
    print(f"Wrote {args.out}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--graphs", default=os.path.expanduser("~/.village/engine/bay/sf-450-city/packs/graph"))
    ap.add_argument("--inputs", default=os.path.expanduser("~/.village/engine/bay/sf-450-city/inputs"))
    ap.add_argument("--heroes", default=os.path.join(os.path.dirname(__file__), "../sf/heroes.json"))
    ap.add_argument("--out", default=os.path.join(os.path.dirname(__file__), "../sf/bridges-survey.json.br"))
    ap.add_argument("--reheight", action="store_true", help="re-read deck heights of the existing --out survey from the lidar (no street graphs)")
    ap.add_argument("--wids", default="", help="--reheight: only these OSM way ids (comma-separated)")
    ap.add_argument("--max-open", type=int, default=4, help="lidar squares held in memory at once (~280 MB each)")
    ap.add_argument("--samples", default="", help="--reheight: cache of the lidar reads (JSON), reused when present")
    ap.add_argument("--hold-fixed", default=os.path.join(os.path.dirname(__file__), "../sf/bridges.mjs"), help="--reheight: leave the spans this file's fixes name (by way id) at their heights")
    ap.add_argument("--dry-run", action="store_true", help="--reheight: print the changes without writing the survey")
    args = ap.parse_args()
    if args.reheight:
        return reheight(args)

    hero_boxes = load_hero_bridge_exclusions(args.heroes)
    print(f"Loaded {len(hero_boxes)} hero bridge exclusions: {[b[0] for b in hero_boxes]}")

    edges = load_all_edges(args.graphs)
    if not any(e["bridge"] != "no" for e in edges):
        raise SystemExit(
            f"bridges_survey: no bridge tags in {args.graphs} (the packs/graph and cloud-backup copies are untagged). "
            "Run node engine/sf/build.mjs --fast --out <scratch> and pass --graphs <scratch>/sf/releases/<id>/graph, "
            "or re-read the committed survey's heights with --reheight."
        )
    print(f"Loaded {len(edges)} unique undirected road edges from {args.graphs}")

    # Build node adjacency across ALL roads (for grounded approach extension & shared-node locking)
    node_edges = defaultdict(list)
    tunnel_grid = SpatialSegments(25.0)
    lower_road_grid = SpatialSegments(25.0)

    for e in edges:
        node_edges[e["na"]].append(e)
        node_edges[e["nb"]].append(e)
        hw_w = nominal_half_width(e["hw"], e["lanes"], e["two_way"])
        if e["tunnel"] != "no" or e["layer"] < 0:
            pts = e["pts"]
            for i in range(len(pts) - 1):
                tunnel_grid.add(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], hw_w + 3.0, e)
        if e["bridge"] == "no" and not (e["layer"] > 0 and e["hw"] in MOTORWAY_HW) and e["hw"] in OVERPASS_CANDIDATE_HW:
            pts = e["pts"]
            for i in range(len(pts) - 1):
                lower_road_grid.add(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], hw_w + 1.6, (e["layer"], hw_w))

    chains = chain_edges(edges)
    # Pass 1 elevated chains: explicit bridges PLUS elevated layer > 0 motorways/links (e.g. Presidio Pkwy 619568400, 778988057, #249)
    explicit_bridges = [c for c in chains if c["is_bridge"] or (c["layer"] > 0 and not c["is_tunnel"] and c["hw"] in MOTORWAY_HW)]
    non_bridge_chains = [
        c for c in chains
        if not c["is_bridge"] and not c["is_tunnel"] and not (c["layer"] > 0 and c["hw"] in MOTORWAY_HW)
        and c["layer"] >= 0 and c["hw"] in OVERPASS_CANDIDATE_HW
    ]
    print(f"Chained {len(explicit_bridges)} elevated bridge chains and {len(non_bridge_chains)} surface road chains")

    # Sort explicit bridges TOP-DOWN by OSM layer (4 -> 0), then spatially for optimal zip cache locality
    explicit_bridges.sort(key=lambda c: (
        -c["layer"],
        int(math.floor((E0 + c["pts"][0][0] - 700.0) / 1000.0)),
        int(math.floor((N0 - c["pts"][0][1] - 500.0) / 1000.0)),
    ))
    for ci, c in enumerate(explicit_bridges):
        c["cid"] = ci

    # Count distinct Pass 1 elevated bridge endpoints touching each OSM node across ALL layers (#249)
    node_bridge_cids = defaultdict(list)
    node_pos = {}
    for c in explicit_bridges:
        node_bridge_cids[c["n_start"]].append(c["cid"])
        node_bridge_cids[c["n_end"]].append(c["cid"])
        node_pos[c["n_start"]] = c["pts"][0]
        node_pos[c["n_end"]] = c["pts"][-1]

    # Build 1- and 2-hop shared-node adjacency between Pass 1 chains (with shared-node coordinates) so a lower-layer
    # continuation of the same physical roadway is NEVER falsely clamped 4.8 m below its higher-layer predecessor (#249)!
    chain_shared = defaultdict(dict)  # cid -> {other_cid: (sx, sz)}
    for nid, cids in node_bridge_cids.items():
        if len(cids) < 2:
            continue
        pos = node_pos[nid]
        for a in cids:
            for b in cids:
                if a != b:
                    chain_shared[a][b] = pos
    # Also propagate 1 hop across short (< 55 m) connecting bridge spans (ramp splits/gores)
    cid_len = {c["cid"]: polyline_arc(c["pts"])[-1] for c in explicit_bridges}
    extra_shared = defaultdict(dict)
    for a, nbrs in chain_shared.items():
        for mid, pos_am in nbrs.items():
            if cid_len[mid] <= 55.0:
                for b in chain_shared[mid]:
                    if b != a and b not in nbrs:
                        extra_shared[a][b] = pos_am
    for a, d in extra_shared.items():
        chain_shared[a].update(d)

    sampler = RasterSampler(args.inputs, max_open=args.max_open)
    ribbon_grid = SpatialSegments(25.0)
    spans = []
    consumed_edges = set()

    def add_ribbon(span):
        verts = span["verts"]
        for i in range(len(verts) - 1):
            ax, az, ay, ahl, ahr, _ = verts[i]
            bx, bz, by, bhl, bhr, _ = verts[i + 1]
            pad = max(ahl, ahr, bhl, bhr) + 3.0
            ribbon_grid.add(ax, az, bx, bz, pad, {
                "span_idx": span["idx"],
                "cid": span.get("cid", -1),
                "layer": span["layer"],
                "thick": span["thick"],
                "ay": ay, "by": by,
                "hl": max(ahl, bhl), "hr": max(ahr, bhr),
                "ax": ax, "az": az, "bx": bx, "bz": bz,
            })

    # ── PASS 1: Explicit Bridges & Elevated Layer>0 Motorways, processed TOP-DOWN by OSM layer (4 -> 0) ──
    skipped_hero = 0
    skipped_flat = 0

    for c in explicit_bridges:
        # Resample BEFORE hero trimming so long edges crossing a hero bridge (e.g. Bay Bridge west approach 8921938)
        # preserve their full approach span right up to the hero anchorage (#249)!
        dense_pts = resample_polyline(c["pts"], step_m=4.5)
        kept_runs = []  # (pts, trimmed_start, trimmed_end)
        cur_run = []
        cur_trim_start = False
        for idx_p, pt in enumerate(dense_pts):
            if inside_hero_bridge(hero_boxes, pt[0], pt[1]):
                if len(cur_run) >= 2:
                    kept_runs.append((cur_run, cur_trim_start, True))
                cur_run = []
                cur_trim_start = True
            else:
                if not cur_run:
                    cur_trim_start = (idx_p > 0)
                cur_run.append(pt)
        if len(cur_run) >= 2:
            kept_runs.append((cur_run, cur_trim_start, False))
        if not kept_runs:
            skipped_hero += 1
            continue

        for run_idx, (run_pts, trim_s, trim_e) in enumerate(kept_runs):
            is_first_run = (run_idx == 0) and not trim_s
            is_last_run = (run_idx == len(kept_runs) - 1) and not trim_e
            # Extend free (non-bridge-connected) abutments along connected retaining-wall approach roads until
            # the road genuinely lands on bare-earth DEM + 9 m ramp-in (#249)!
            ext_start = []
            ext_end = []
            start_grounded = False
            end_grounded = False
            start_at_tunnel = False
            end_at_tunnel = False
            if is_first_run and len(node_bridge_cids[c["n_start"]]) == 1:
                ext, hit_tun = walk_approach(
                    c["n_start"], run_pts[min(1, len(run_pts) - 1)], node_edges,
                    sampler=sampler, hero_boxes=hero_boxes, max_len=115.0, min_len=9.0,
                    consumed_edges=consumed_edges, prefer_motorway=(c["hw"] in MOTORWAY_HW),
                    ribbon_grid=ribbon_grid, own_layer=c["layer"],
                )
                if ext:
                    ext_start = list(reversed(ext))
                    start_grounded = True
                    start_at_tunnel = hit_tun
            if is_last_run and len(node_bridge_cids[c["n_end"]]) == 1:
                ext, hit_tun = walk_approach(
                    c["n_end"], run_pts[max(0, len(run_pts) - 2)], node_edges,
                    sampler=sampler, hero_boxes=hero_boxes, max_len=115.0, min_len=9.0,
                    consumed_edges=consumed_edges, prefer_motorway=(c["hw"] in MOTORWAY_HW),
                    ribbon_grid=ribbon_grid, own_layer=c["layer"],
                )
                if ext:
                    ext_end = ext
                    end_grounded = True
                    end_at_tunnel = hit_tun

            full_pts = ext_start + run_pts + ext_end
            pts = resample_polyline(full_pts, step_m=4.5)
            if len(pts) < 2:
                continue
            s = polyline_arc(pts)
            n = len(pts)
            dems, y_raw, valid, y_ceil = [], [], [], []
            any_sampled = False
            my_shared = chain_shared.get(c["cid"], {})

            nom_hw = nominal_half_width(c["hw"], c["lanes"], c["two_way"])
            for i, (xm, zm) in enumerate(pts):
                tx, tz = tangent_at(pts, i)
                g, lane_tv, across_tv = sample_deck_top(sampler, xm, zm, tx, tz, nom_hw, nom_hw)
                if g is None:
                    dems.append(0.0)
                    y_raw.append(0.0)
                    valid.append(False)
                    y_ceil.append(None)
                    continue
                any_sampled = True
                dems.append(g)
                hard_tv = robust_deck_top(lane_tv, across_tv, across_offsets(nom_hw, nom_hw))

                # Check if an UNCONNECTED higher-layer bridge occludes this column:
                #   1. Connected continuations at a shared OSM node stay flush instead of plunging 4.8 m (#249).
                #   2. If hard-surface LiDAR at this point is strictly ABOVE `uy + 2.0 m` (e.g. OSM mis-tagged an
                #      overpass as L=1 when it physically flies ABOVE an L=2/L=3 ramp, like 27652284 at Alemany!),
                #      this deck is ABOVE `pay`, not occluded underneath it!
                upper_y = None
                for ax, az, bx, bz, pad, pay in ribbon_grid.query_point(xm, zm):
                    if pay["layer"] > c["layer"]:
                        sh_pos = my_shared.get(pay["cid"])
                        if sh_pos is not None and math.hypot(xm - sh_pos[0], zm - sh_pos[1]) <= 75.0:
                            continue
                        d, t = seg_dist_2d(xm, zm, ax, az, bx, bz)
                        if d <= max(pay["hl"], pay["hr"]) + 2.8:
                            uy = pay["ay"] * (1 - t) + pay["by"] * t
                            if hard_tv is not None and hard_tv > uy + 2.0:
                                continue
                            upper_y = uy if upper_y is None else min(upper_y, uy)
                y_ceil.append(upper_y)

                if upper_y is not None:
                    # Occluded by upper deck: do NOT use upper deck's LiDAR return as lower deck height!
                    y_raw.append(g)
                    valid.append(False)
                elif hard_tv is not None:
                    y_raw.append(max(hard_tv, g))
                    valid.append(True)
                else:
                    y_raw.append(g)
                    valid.append(False)

            if not any_sampled:
                continue

            # Pin grounded approach tips strictly to DEM once the extended approach reaches ground (or a tunnel portal
            # floor), skipping only double-deck motorway lower decks suspended >14 m above ground under an upper viaduct (#249).
            high_double_s = c["hw"] in MOTORWAY_HW and y_ceil[0] is not None and (y_ceil[0] - dems[0]) > 14.0
            high_double_e = c["hw"] in MOTORWAY_HW and y_ceil[-1] is not None and (y_ceil[-1] - dems[-1]) > 14.0
            pin_start = start_grounded and not high_double_s and (not valid[0] or abs(y_raw[0] - dems[0]) < 2.6 or start_at_tunnel)
            pin_end = end_grounded and not high_double_e and (not valid[-1] or abs(y_raw[-1] - dems[-1]) < 2.6 or end_at_tunnel)
            if pin_start:
                y_raw[0] = dems[0]
                valid[0] = True
            if pin_end:
                y_raw[-1] = dems[-1]
                valid[-1] = True

            max_gr = MOTORWAY_GRADE if c["hw"] in MOTORWAY_HW else 0.15
            ys = interpolate_profile(s, y_raw, valid, dems, y_ceil=y_ceil, max_grade=max_gr, pin_start=pin_start, pin_end=pin_end)

            # Guarantee bridge deck never dips below bare-earth DEM
            for i in range(n):
                ys[i] = max(ys[i], dems[i])

            # Check whether this bridge actually rises meaningfully above bare-earth DEM
            max_clear = max(ys[i] - dems[i] for i in range(n))
            if max_clear < 0.45:
                skipped_flat += 1
                continue

            hl, hr = measure_deck_widths(sampler, pts, ys, dems, c["hw"], c["lanes"], c["two_way"], ribbon_grid, c["layer"])

            # Deck structural thickness (m): thicker box girder for wide motorways, sleeker for ramps/streets
            if c["hw"] == "motorway":
                thick = 1.6
            elif c["hw"] in ("motorway_link", "trunk", "primary"):
                thick = 1.3
            else:
                thick = 1.0

            span = {
                "idx": len(spans),
                "cid": c["cid"],
                "kind": "bridge",
                "wid": c["wid"],
                "name": c["name"],
                "hw": c["hw"],
                "layer": c["layer"],
                "lanes": min(7, c["lanes"]),
                "two_way": c["two_way"],
                "n_start": None if start_grounded or not is_first_run else c["n_start"],
                "n_end": None if end_grounded or not is_last_run else c["n_end"],
                "start_grounded": start_grounded,
                "end_grounded": end_grounded,
                "thick": thick,
                "max_clear": max_clear,
                "verts": [(pts[i][0], pts[i][1], ys[i], hl, hr, 0) for i in range(n)],
                "dems": dems,
            }
            spans.append(span)
            add_ribbon(span)

    print(f"Pass 1 (explicit bridges + layer>0 motorways): {len(spans)} spans kept (skipped {skipped_hero} hero-owned, {skipped_flat} flush-at-grade)")

    # ── PASS 2: Untagged Overpasses & Cantilevered Side-Hill Motorway Decks (e.g. I-280 over 309010731, US-101 Paul/Silver/Presidio, #249) ──
    non_bridge_chains.sort(key=lambda c: (
        int(math.floor((E0 + c["pts"][0][0] - 700.0) / 1000.0)),
        int(math.floor((N0 - c["pts"][0][1] - 500.0) / 1000.0)),
    ))
    untagged_count = 0
    for c in non_bridge_chains:
        # Skip surface chains already absorbed into Pass 1 retaining-wall approach extensions
        if c.get("edge_keys") and all(k in consumed_edges for k in c["edge_keys"]):
            continue
        if c["hw"] in ("residential", "tertiary", "tertiary_link"):
            near_tunnel = False
            for xm, zm in c["pts"]:
                if tunnel_grid.query_point(xm, zm):
                    near_tunnel = True
                    break
            if not near_tunnel:
                continue
        pts = resample_polyline(c["pts"], step_m=4.0)
        if len(pts) < 3:
            continue
        n = len(pts)
        s = polyline_arc(pts)
        dems, tops, valid, over_tunnel, sidehill = [], [], [], [], []
        is_mw = c["hw"] in MOTORWAY_HW
        c_end_nodes = {c["n_start"], c["n_end"]}

        for i, (xm, zm) in enumerate(pts):
            if inside_hero_bridge(hero_boxes, xm, zm):
                dems.append(0.0); tops.append(None); valid.append(False); over_tunnel.append(False); sidehill.append(False)
                continue
            hit_t = False
            for ax, az, bx, bz, pad, te in tunnel_grid.query_point(xm, zm):
                # A road sharing an endpoint node with a tunnel is ENTERING that tunnel portal, NOT crossing over it (#249)!
                if te["na"] in c_end_nodes or te["nb"] in c_end_nodes:
                    continue
                d, _ = seg_dist_2d(xm, zm, ax, az, bx, bz)
                if d <= pad:
                    hit_t = True
                    break
            under_bridge = False
            for ax, az, bx, bz, pad, pay in ribbon_grid.query_point(xm, zm):
                d, _ = seg_dist_2d(xm, zm, ax, az, bx, bz)
                if d <= max(pay["hl"], pay["hr"]) + 3.5:
                    under_bridge = True
                    break
            samp = sampler.sample(xm, zm, win=2)
            if samp is None:
                dems.append(0.0); tops.append(None); valid.append(False); over_tunnel.append(False); sidehill.append(False)
                continue
            g, tv, mr, in_bldg = samp
            dems.append(g)
            if under_bridge:
                tops.append(None); valid.append(False); over_tunnel.append(hit_t); sidehill.append(False)
                continue
            ok = (tv is not None and not in_bldg and mr < 0.20)
            tops.append(tv if ok else None)
            valid.append(ok)
            over_tunnel.append(hit_t)
            sh = False
            if is_mw and ok:
                tx, tz = tangent_at(pts, i)
                sh = is_cantilevered_sidehill(sampler, xm, zm, tx, tz)
            sidehill.append(sh)

        # Contiguous elevated runs: hard-surface LiDAR >= 1.5 m above DEM, over a tunnel, or cantilevered side-hill motorway deck
        elev = [(valid[i] and (tops[i] - dems[i] >= 1.5)) or over_tunnel[i] or sidehill[i] for i in range(n)]
        for i in range(1, n - 1):
            if not elev[i] and elev[i - 1] and elev[i + 1]:
                elev[i] = True

        i = 0
        while i < n:
            if not elev[i]:
                i += 1
                continue
            j = i
            while j < n and elev[j]:
                j += 1
            run_len_m = s[j - 1] - s[i]
            has_tunnel = any(over_tunnel[k] for k in range(i, j))
            has_sidehill = any(sidehill[k] for k in range(i, j))
            sidehill_cnt = sum(1 for k in range(i, j) if sidehill[k])
            valid_diffs = [tops[k] - dems[k] for k in range(i, j) if valid[k] and tops[k] is not None]
            max_diff = max(valid_diffs) if valid_diffs else 0.0

            a0 = max(0, i - 6)
            b1 = min(n - 1, j + 5)
            pre = next((k for k in range(i - 1, max(-1, i - 10), -1) if valid[k] and abs(tops[k] - dems[k]) < 1.1 and not sidehill[k]), None)
            post = next((k for k in range(j, min(n, j + 10)) if valid[k] and abs(tops[k] - dems[k]) < 1.1 and not sidehill[k]), None)

            accept = False
            if has_tunnel and ((max_diff >= 1.8 and len(valid_diffs) >= 2) or (pre is not None and post is not None and min(dems[pre], dems[post]) - min(dems[i:j]) >= 2.0)):
                accept = True
            elif is_mw and has_sidehill and sidehill_cnt >= 2 and run_len_m >= 6.0:
                accept = True
            elif pre is not None and post is not None and run_len_m >= 6.0 and max_diff >= 2.2 and len(valid_diffs) >= 2:
                y_pre, y_post = dems[pre], dems[post]
                ds_pp = max(1.0, s[post] - s[pre])
                grade_pp = abs(y_post - y_pre) / ds_pp
                if grade_pp <= 0.14:
                    chord_errs = []
                    dem_dips = []
                    for k in range(i, j):
                        if valid[k] and tops[k] is not None:
                            u = (s[k] - s[pre]) / ds_pp
                            ch = y_pre * (1 - u) + y_post * u
                            chord_errs.append(abs(tops[k] - ch))
                            dem_dips.append(ch - dems[k])
                    if chord_errs and float(np.median(chord_errs)) < 1.5 and max(dem_dips) >= 2.0:
                        accept = True

            if accept:
                lo = pre if pre is not None else a0
                hi = post if post is not None else b1
                # Give short portal overpasses extra horizontal ramp distance along pts if needed so grade stays <= max_gr (#249)
                max_gr = MOTORWAY_GRADE if is_mw else 0.15
                while lo > 0 and valid[i] and tops[i] is not None and (tops[i] - dems[lo]) / max(1.0, s[i] - s[lo]) > max_gr * 0.95:
                    lo -= 1
                while hi < n - 1 and valid[j - 1] and tops[j - 1] is not None and (tops[j - 1] - dems[hi]) / max(1.0, s[hi] - s[j - 1]) > max_gr * 0.95:
                    hi += 1
                if hi > lo + 1:
                    sub_pts = list(pts[lo:hi + 1])
                    # If still elevated at chain ends, extend smoothly onto connected non-bridge approaches
                    ext_s, ext_e = [], []
                    if lo == 0 and (tops[0] is None or tops[0] - dems[0] >= 0.9):
                        ex, _ = walk_approach(c["n_start"], sub_pts[1], node_edges, sampler=sampler, hero_boxes=hero_boxes, max_len=45.0, min_len=9.0, prefer_motorway=is_mw)
                        if ex:
                            ext_s = list(reversed(ex))
                    if hi == n - 1 and (tops[-1] is None or tops[-1] - dems[-1] >= 0.9):
                        ex, _ = walk_approach(c["n_end"], sub_pts[-2], node_edges, sampler=sampler, hero_boxes=hero_boxes, max_len=45.0, min_len=9.0, prefer_motorway=is_mw)
                        if ex:
                            ext_e = ex
                    if ext_s or ext_e:
                        sub_pts = resample_polyline(ext_s + sub_pts + ext_e, step_m=4.0)
                    sub_s = polyline_arc(sub_pts)
                    sub_dems, sub_yraw, sub_val = [], [], []
                    for k in range(len(sub_pts)):
                        samp = sampler.sample(sub_pts[k][0], sub_pts[k][1], win=2)
                        g = samp[0] if samp else 0.0
                        tv = samp[1] if samp else None
                        mr = samp[2] if samp else 1.0
                        ib = samp[3] if samp else True
                        sub_dems.append(g)
                        ok = (tv is not None and not ib and mr < 0.25)
                        for ax, az, bx, bz, pad, pay in ribbon_grid.query_point(sub_pts[k][0], sub_pts[k][1]):
                            d, _ = seg_dist_2d(sub_pts[k][0], sub_pts[k][1], ax, az, bx, bz)
                            if d <= max(pay["hl"], pay["hr"]) + 2.5:
                                ok = False
                                break
                        sub_yraw.append(max(tv, g) if ok else g)
                        sub_val.append(ok)
                    pin_s = (pre is not None or bool(ext_s)) and (not sub_val[0] or abs(sub_yraw[0] - sub_dems[0]) < 2.2)
                    pin_e = (post is not None or bool(ext_e)) and (not sub_val[-1] or abs(sub_yraw[-1] - sub_dems[-1]) < 2.2)
                    if pin_s:
                        sub_yraw[0] = sub_dems[0]; sub_val[0] = True
                    if pin_e:
                        sub_yraw[-1] = sub_dems[-1]; sub_val[-1] = True
                    sub_ys = interpolate_profile(sub_s, sub_yraw, sub_val, sub_dems, max_grade=max_gr, pin_start=pin_s, pin_end=pin_e)
                    for k in range(len(sub_ys)):
                        sub_ys[k] = max(sub_ys[k], sub_dems[k])
                    max_c = max(sub_ys[k] - sub_dems[k] for k in range(len(sub_ys)))
                    if max_c >= (0.45 if (is_mw and has_sidehill) else 1.4):
                        hl, hr = measure_deck_widths(sampler, sub_pts, sub_ys, sub_dems, c["hw"], c["lanes"], c["two_way"], ribbon_grid, c["layer"])
                        thick = 1.5 if c["hw"] == "motorway" else 1.2
                        span = {
                            "idx": len(spans),
                            "cid": -1,
                            "kind": "sidehill" if (is_mw and has_sidehill and max_c < 1.4) else "overpass",
                            "wid": c["wid"],
                            "name": c["name"],
                            "hw": c["hw"],
                            "layer": c["layer"],
                            "lanes": min(7, c["lanes"]),
                            "two_way": c["two_way"],
                            "n_start": None,
                            "n_end": None,
                            "start_grounded": pin_s,
                            "end_grounded": pin_e,
                            "thick": thick,
                            "max_clear": max_c,
                            "verts": [(sub_pts[k][0], sub_pts[k][1], sub_ys[k], hl, hr, 0) for k in range(len(sub_pts))],
                            "dems": sub_dems,
                        }
                        spans.append(span)
                        add_ribbon(span)
                        untagged_count += 1
            i = j

    print(f"Pass 2 (untagged overpasses & side-hill motorways): {untagged_count} spans added (total {len(spans)})")

    # ── PASS 3: Shared OSM Node Elevation Locking across ALL layers (seamless viaduct joints & ramp merges, #249!) ──
    locked_nodes = 0
    for _pass3_iter in range(2):
        node_hits = defaultdict(list)  # node_id -> list of (span_idx, is_end, weight, y)
        for sp in spans:
            w = 3.0 if sp["hw"] == "motorway" else 1.0
            if sp["n_start"] is not None:
                node_hits[sp["n_start"]].append((sp["idx"], False, w, sp["verts"][0][2]))
            if sp["n_end"] is not None:
                node_hits[sp["n_end"]].append((sp["idx"], True, w, sp["verts"][-1][2]))

        modified = set()
        for nid, hits in node_hits.items():
            if len(hits) < 2:
                continue
            ys = [h[3] for h in hits]
            if max(ys) - min(ys) > 6.5:
                continue
            target_y = sum(h[2] * h[3] for h in hits) / sum(h[2] for h in hits)
            if _pass3_iter == 0:
                locked_nodes += 1
            for sp_idx, is_end, _, old_y in hits:
                dy = target_y - old_y
                if abs(dy) < 0.01:
                    continue
                sp = spans[sp_idx]
                verts = sp["verts"]
                pts = [(v[0], v[1]) for v in verts]
                arc = polyline_arc(pts)
                total = arc[-1]
                blend_len = min(48.0, max(24.0, total * 0.7))
                for k in range(len(verts)):
                    dist_from_end = (total - arc[k]) if is_end else arc[k]
                    if dist_from_end < blend_len:
                        w_blend = 1.0 - dist_from_end / blend_len
                        w_blend = w_blend * w_blend * (3.0 - 2.0 * w_blend)  # smoothstep
                        x, z, y, hl, hr, vf = verts[k]
                        verts[k] = (x, z, max(sp["dems"][k], y + dy * w_blend), hl, hr, vf)
                modified.add(sp_idx)
        # Gentle grade cleanup on any span moved by Pass 3 while keeping locked endpoints pinned
        for sp_idx in modified:
            sp = spans[sp_idx]
            verts = sp["verts"]
            if len(verts) < 3:
                continue
            pts = [(v[0], v[1]) for v in verts]
            arc = polyline_arc(pts)
            ys = [v[2] for v in verts]
            max_gr = 0.12 if sp["hw"] in MOTORWAY_HW else 0.16
            pin_s = sp["n_start"] is not None or sp["start_grounded"]
            pin_e = sp["n_end"] is not None or sp["end_grounded"]
            for _ in range(10):
                for k in range(1, len(ys)):
                    max_dy = max_gr * max(0.5, arc[k] - arc[k - 1])
                    dy = ys[k] - ys[k - 1]
                    if abs(dy) > max_dy:
                        ex = (abs(dy) - max_dy) * (1.0 if dy > 0 else -1.0)
                        if pin_s and k - 1 == 0:
                            ys[k] -= ex
                        elif pin_e and k == len(ys) - 1:
                            ys[k - 1] += ex
                        else:
                            ys[k - 1] += ex * 0.5
                            ys[k] -= ex * 0.5
                for k in range(len(ys)):
                    ys[k] = max(ys[k], sp["dems"][k])
            for k in range(len(verts)):
                x, z, _, hl, hr, vf = verts[k]
                verts[k] = (x, z, ys[k], hl, hr, vf)
    print(f"Pass 3: locked {locked_nodes} shared elevated junction nodes across all layers")

    # ── PASS 4: Per-Vertex Barrier Suppression (left_open / right_open at merges & parallel decks) + ramp_in ──
    final_grid = SpatialSegments(25.0)
    for sp in spans:
        verts = sp["verts"]
        for i in range(len(verts) - 1):
            ax, az, ay, ahl, ahr, _ = verts[i]
            bx, bz, by, bhl, bhr, _ = verts[i + 1]
            pad = max(ahl, ahr, bhl, bhr) + 3.0
            final_grid.add(ax, az, bx, bz, pad, {
                "span_idx": sp["idx"],
                "thick": sp["thick"],
                "ay": ay, "by": by,
                "hl": max(ahl, bhl), "hr": max(ahr, bhr),
            })

    for sp in spans:
        verts = sp["verts"]
        dems = sp["dems"]
        pts = [(v[0], v[1]) for v in verts]
        arc = polyline_arc(pts)
        total = arc[-1]
        n = len(verts)
        for i in range(n):
            x, z, y, hl, hr, _ = verts[i]
            tx, tz = tangent_at(pts, i)
            lnx, lnz = -tz, tx  # left normal
            vf = 0
            start_at_ground = sp["start_grounded"] or (verts[0][2] - dems[0] < 0.8)
            end_at_ground = sp["end_grounded"] or (verts[-1][2] - dems[-1] < 0.8)
            near_grounded_end = (start_at_ground and arc[i] < 14.0) or (end_at_ground and total - arc[i] < 14.0)
            if near_grounded_end and y - dems[i] < 1.3:
                vf |= 4  # ramp_in
            # Check left edge (+ln) and right edge (-ln) for adjacent flush deck (|dy| <= 1.4 m) at two lateral
            # probes (0.3 m inside edge and 0.9 m outside edge) so acute ramp gores open cleanly without notches (#249).
            for bit, side_sign, hw_side in ((1, 1.0, hl), (2, -1.0, hr)):
                opened = False
                for probe_d in (hw_side - 0.3, hw_side + 0.9):
                    px = x + side_sign * lnx * probe_d
                    pz = z + side_sign * lnz * probe_d
                    for ax, az, bx, bz, pad, pay in final_grid.query_point(px, pz):
                        if pay["span_idx"] == sp["idx"]:
                            continue
                        sdx, sdz = bx - ax, bz - az
                        sl2 = sdx * sdx + sdz * sdz
                        if sl2 < 1e-6:
                            continue
                        raw_t = ((px - ax) * sdx + (pz - az) * sdz) / sl2
                        if raw_t < -0.02 or raw_t > 1.02:
                            continue
                        t = max(0.0, min(1.0, raw_t))
                        sl = math.sqrt(sl2)
                        signed_other = ((px - ax) * (-sdz) + (pz - az) * sdx) / sl
                        other_hw = pay["hl"] if signed_other >= 0.0 else pay["hr"]
                        if abs(signed_other) <= other_hw - 0.15:
                            oy = pay["ay"] * (1 - t) + pay["by"] * t
                            if abs(oy - y) <= 1.4:
                                vf |= bit
                                opened = True
                                break
                    if opened:
                        break
            verts[i] = (x, z, y, hl, hr, vf)

    # ── PASS 5: Smart Viaduct Pier Placement (zero deck collisions + straddle bents over parallel streets, #249!) ──
    piers = []
    pier_grid = SpatialSegments(20.0)

    def column_clear_of_roads(px, pz, layer, col_rad):
        for ax, az, bx, bz, pad, (rlayer, rhw) in lower_road_grid.query_point(px, pz):
            if rlayer < layer:
                d, _ = seg_dist_2d(px, pz, ax, az, bx, bz)
                if d < rhw + col_rad + 0.8:
                    return False
        return True

    def pier_conflicts_with_deck(px, pz, y_bot, y_top, rad, lnx, lnz, cap_l, cap_r, span_idx, own_deck_y):
        """Return True if the pier shaft or transverse bent cap pokes through or clips ANY other bridge deck (#249)."""
        # Test shaft center + bent cap extremities
        test_pts = [
            (px, pz, rad + 0.8, y_bot, y_top),
            (px + lnx * cap_l, pz + lnz * cap_l, 0.8, y_top - 0.9, y_top),
            (px - lnx * cap_r, pz - lnz * cap_r, 0.8, y_top - 0.9, y_top),
        ]
        for tx, tz, pad_r, lo_y, hi_y in test_pts:
            for ax, az, bx, bz, _, pay in final_grid.query_point(tx, tz):
                if pay["span_idx"] == span_idx:
                    continue
                sdx, sdz = bx - ax, bz - az
                sl2 = sdx * sdx + sdz * sdz
                if sl2 < 1e-6:
                    continue
                raw_t = ((tx - ax) * sdx + (tz - az) * sdz) / sl2
                if raw_t < -0.05 or raw_t > 1.05:
                    continue
                t = max(0.0, min(1.0, raw_t))
                sl = math.sqrt(sl2)
                signed_other = ((tx - ax) * (-sdz) + (tz - az) * sdx) / sl
                other_hw = pay["hl"] if signed_other >= 0.0 else pay["hr"]
                if abs(signed_other) > other_hw + pad_r:
                    continue
                oy = pay["ay"] * (1 - t) + pay["by"] * t
                osoffit = oy - pay["thick"]
                # Allow shared support ONLY when other deck is flush at the same elevation and our pier stops cleanly beneath its soffit
                if abs(oy - own_deck_y) <= 0.7 and hi_y <= osoffit + 0.15:
                    continue
                # Conflict if vertical column/cap intersects [osoffit - 0.5, oy + 1.2] or pier top pokes above other deck
                if lo_y <= oy + 1.2 and hi_y >= osoffit - 0.5:
                    return True
        return False

    for sp in spans:
        verts = sp["verts"]
        dems = sp["dems"]
        pts = [(v[0], v[1]) for v in verts]
        arc = polyline_arc(pts)
        total = arc[-1]
        if total < 16.0 or sp["max_clear"] < 3.0:
            continue
        spacing = 26.0
        n_bents = max(1, int(round((total - 14.0) / spacing)))
        if total < 36.0:
            stations = [total * 0.5]
        else:
            step = (total - 20.0) / n_bents
            stations = [10.0 + k * step for k in range(n_bents + 1)]

        def eval_at_s(target_s):
            target_s = max(0.0, min(total, target_s))
            lo = 0
            while lo + 1 < len(arc) and arc[lo + 1] < target_s:
                lo += 1
            hi = min(len(arc) - 1, lo + 1)
            u = (target_s - arc[lo]) / max(1e-6, arc[hi] - arc[lo])
            va, vb = verts[lo], verts[hi]
            x = va[0] * (1 - u) + vb[0] * u
            z = va[1] * (1 - u) + vb[1] * u
            y = va[2] * (1 - u) + vb[2] * u
            hl = va[3] * (1 - u) + vb[3] * u
            hr = va[4] * (1 - u) + vb[4] * u
            g = dems[lo] * (1 - u) + dems[hi] * u
            dx, dz = vb[0] - va[0], vb[1] - va[1]
            l = math.hypot(dx, dz) or 1.0
            return x, z, y, hl, hr, g, dx / l, dz / l

        for st in stations:
            placed = False
            for nudge in (0.0, 5.0, -5.0, 9.0, -9.0):
                s_try = st + nudge
                if s_try < 6.0 or s_try > total - 6.0:
                    continue
                x, z, y, hl, hr, g, tx, tz = eval_at_s(s_try)
                soffit = y - sp["thick"]
                if soffit - g < 2.2:
                    continue
                lnx, lnz = -tz, tx
                width = hl + hr
                if width <= 11.5:
                    offset_layouts = [([0.0], 0.85, False)]
                else:
                    # Try normal interior double columns first, then outer straddle-bent columns (for viaducts straddling
                    # a parallel city street underneath, like Central Freeway over 13th St, #249).
                    offset_layouts = [
                        ([hl * 0.50, -hr * 0.50], 0.95, False),
                        ([max(2.0, hl - 0.9), -max(2.0, hr - 0.9)], 0.90, True),
                    ]

                for offsets, rad, is_straddle in offset_layouts:
                    cols_ok = []
                    for ci_off, off in enumerate(offsets):
                        px = x + lnx * off
                        pz = z + lnz * off
                        samp = sampler.sample(px, pz, win=1)
                        if samp is None or samp[3]:  # building
                            break
                        pg = samp[0]
                        if soffit - pg < 1.8:
                            break
                        if not column_clear_of_roads(px, pz, sp["layer"], rad):
                            break
                        if len(offsets) == 1:
                            cl, cr = max(1.2, hl - 1.0), max(1.2, hr - 1.0)
                        elif is_straddle:
                            # Straddle column on left edge extends cap inward (-ln); right edge extends inward (+ln)
                            cl, cr = (1.0, max(2.0, hl * 0.65)) if ci_off == 0 else (max(2.0, hr * 0.65), 1.0)
                        else:
                            cl, cr = max(1.4, hl * 0.35), max(1.4, hr * 0.35)
                        if pier_conflicts_with_deck(px, pz, pg - 1.5, soffit + 0.1, rad, lnx, lnz, cl, cr, sp["idx"], y):
                            break
                        too_close = False
                        for ax, az, _, _, _, _ in pier_grid.query_point(px, pz):
                            if math.hypot(px - ax, pz - az) < 5.0:
                                too_close = True
                                break
                        if too_close:
                            break
                        cols_ok.append((px, pz, pg, cl, cr))
                    if len(cols_ok) == len(offsets):
                        for px, pz, pg, cl, cr in cols_ok:
                            piers.append({
                                "x": round(px, 2),
                                "z": round(pz, 2),
                                "y_top": round(soffit + 0.1, 2),
                                "y_bot": round(pg - 1.5, 2),
                                "rad": round(rad, 2),
                                "nx": round(lnx, 4),
                                "nz": round(lnz, 4),
                                "cap_l": round(cl, 2),
                                "cap_r": round(cr, 2),
                            })
                            pier_grid.add(px, pz, px, pz, 5.0, None)
                        placed = True
                        break
                if placed:
                    break

    print(f"Pass 5: placed {len(piers)} road- and deck-clear concrete viaduct piers")

    # ── PASS 6: 3D RDP Simplification & Serialization ──
    out_spans = []
    total_verts = 0
    for sp in spans:
        simp = rdp_3d(sp["verts"], eps_xy=0.25, eps_y=0.06)
        if len(simp) < 2:
            continue
        total_verts += len(simp)
        flags = 0
        if sp["hw"] in MOTORWAY_HW:
            flags |= 1
        flags |= 2 | 4  # barrier_left | barrier_right enabled (per-vertex vflags can open merges)
        if sp["max_clear"] >= 3.0:
            flags |= 8  # has_piers
        if not sp["start_grounded"]:
            flags |= 16
        if not sp["end_grounded"]:
            flags |= 32
        flags |= (min(7, max(1, sp["lanes"])) & 7) << 6
        layer_enc = max(0, min(7, sp["layer"] + 2))
        flags |= (layer_enc & 7) << 9
        if sp["two_way"]:
            flags |= 4096

        out_spans.append({
            "wid": sp["wid"],
            "name": sp["name"],
            "hw": sp["hw"],
            "kind": sp["kind"],
            "layer": sp["layer"],
            "flags": flags,
            "thick": int(round(sp["thick"] * 10)),  # cells (10 cm)
            # Compact vertex arrays: [x_cell, z_cell, y_qcell, hl_cell, hr_cell, vflags]
            "v": [
                [
                    int(round(v[0] * 10.0)),
                    int(round(v[1] * 10.0)),
                    int(round(v[2] * 40.0)),  # quarter-cells (2.5 cm)
                    int(max(20, min(255, round(v[3] * 10.0)))),
                    int(max(20, min(255, round(v[4] * 10.0)))),
                    int(v[5]),
                ]
                for v in simp
            ],
        })

    out_piers = [
        [
            int(round(p["x"] * 10.0)),
            int(round(p["z"] * 10.0)),
            int(round(p["y_top"] * 10.0)),
            int(round(p["y_bot"] * 10.0)),
            int(max(4, min(30, round(p["rad"] * 10.0)))),
            int(max(-127, min(127, round(p["nx"] * 127.0)))),
            int(max(-127, min(127, round(p["nz"] * 127.0)))),
            int(max(0, min(255, round(p["cap_l"] * 10.0)))),
            int(max(0, min(255, round(p["cap_r"] * 10.0)))),
        ]
        for p in piers
    ]

    payload = {
        "version": 1,
        "frame": "10n4250",
        "spans": out_spans,
        "piers": out_piers,
    }
    raw = json.dumps(payload, separators=(",", ":"), allow_nan=False).encode("utf-8")
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    if args.out.endswith(".br"):
        comp = subprocess.run(
            ["node", "-e", "const z=require('zlib'),b=require('fs').readFileSync(0);process.stdout.write(z.brotliCompressSync(b,{params:{[z.constants.BROTLI_PARAM_QUALITY]:11}}))"],
            input=raw,
            capture_output=True,
            check=True,
        ).stdout
        with open(args.out, "wb") as f:
            f.write(comp)
        print(f"Wrote {args.out}: {len(out_spans)} spans ({total_verts} verts), {len(out_piers)} piers -> {len(raw):,} B raw, {len(comp):,} B Brotli")
    else:
        with open(args.out, "wb") as f:
            f.write(raw)
        print(f"Wrote {args.out}: {len(out_spans)} spans ({total_verts} verts), {len(out_piers)} piers -> {len(raw):,} B")


if __name__ == "__main__":
    main()
