"""General algorithmic SF Data -> HSE1 whole-building lot fitter & baker (#2580).

Turns San Francisco building footprints (`BAY1` tiles), bare-earth terrain heightmaps, lidar eaves,
DataSF parcel/assessor/landuse/trade/place open data, Gemma 4 31B cross-neighbourhood priors
(`house_priors.py`), and — in `calibrated` mode on non-holdout neighbourhoods only — verified
non-doubtful observations & rectified crop colours (`bake_traits.py`) into `HSE1` whole-building
records (112 bytes each, little-endian) consumed by `engine/sf/houses.mjs` and `engine/core/src/houses/`.

Zero per-building or per-block hardcoding: every lot frame, street bitmask, 9-knot ground profile,
architectural style (0..=4), ground-floor trade (0..=4), floor count (0..=10 upper floors),
wall palette byte (`wall_ci`), lidar eave (`eave_2dm`), and detail override bitfield (`detail_flags`)
is derived strictly from general data rules.

Holdout isolation is enforced on every path: `noe_holdout`, any `--exclude-split`, and any
`--holdout-neighbourhood` (always including `Noe Valley`) raise `ValueError` if leaked through
`--priors-model` `trained_on`, `--observations`, or `--views-dir`. Both `--out` and `--summary`
refuse any path inside a git repository.

    PY=~/.village/engine/bay/venv/bin/python
    $PY engine/bay/bake_houses.py --manifest ~/.village/ws4/census/pilot-manifest.json \
        --split clay_powell --mode calibrated \
        --priors-model ~/.village/ws4/priors/learned-gemma4-31b.json \
        --observations ~/.village/ws4/priors/observations/clay_powell_gemma4_31b/observations.json \
        --views-dir ~/.village/ws4/views/clay_powell \
        --out ~/.village/ws4/houses/clay_powell_v1.json \
        --summary ~/.village/ws4/houses/clay_powell_v1_summary.json

    $PY engine/bay/bake_houses.py --manifest ~/.village/ws4/census/pilot-manifest.json \
        --split noe_holdout --mode priors-only \
        --priors-model ~/.village/ws4/priors/learned-gemma4-31b.json \
        --out ~/.village/ws4/houses/noe_holdout_v1.json \
        --summary ~/.village/ws4/houses/noe_holdout_v1_summary.json
"""

import argparse
import hashlib
import json
import math
import struct
from collections import Counter
from pathlib import Path

import numpy as np

import bake_traits as bt
import house_census as hc
import house_observe as ho
import house_priors as hp

# ── Locked HSE1 wire format constants (matching `engine/core/src/houses/record.rs` & `engine/sf/houses.mjs`) ──
HSE1_MAGIC = 0x31455348  # 'HSE1'
KNOTS = 9
HOUSE_BYTES = 40 + 2 * 4 * KNOTS  # 112 bytes/record

STYLES = ("Edwardian", "BrickCommercial", "StuccoApartment", "VictorianFlat", "ModernFlat")
STYLE_CODES = {name: idx for idx, name in enumerate(STYLES)}
STYLE_ALIASES = {
    "edwardian": 0,
    "brickcommercial": 1,
    "brick_commercial": 1,
    "stuccoapartment": 2,
    "stucco_apartment": 2,
    "victorianflat": 3,
    "victorian_flat": 3,
    "modernflat": 4,
    "modern_flat": 4,
}

TRADES = ("grocery", "garages", "lobby", "cafe", "stoop")
TRADE_CODES = {name: idx for idx, name in enumerate(TRADES)}

SIDES = ("front", "left", "right", "back")
SIDE_BITS = {"front": 1, "left": 2, "right": 4, "back": 8}

MAX_WALL_CI = 247
MAX_FLOORS = 10
MIN_WIDTH_CM, MAX_WIDTH_CM = 400, 6000
MIN_DEPTH_CM, MAX_DEPTH_CM = 600, 8000
GROUND_MIN_CM, GROUND_MAX_CM = -1000, 3000

DETAIL_BAY_SHIFT = 0
DETAIL_ROOF_SHIFT = 2
DETAIL_WINDOW_SHIFT = 4
DETAIL_FIRE_ESCAPE = 1 << 6
DETAIL_DARK_BASE = 1 << 7

BAY_OVERRIDE_BITS = {
    "inherit": 0,
    "none": 1,
    "recessed": 1,
    "canted": 2,
    "round": 2,
    "turret": 2,
    "square": 3,
}

ROOF_OVERRIDE_BITS = {
    "inherit": 0,
    "gable": 0,
    "mansard": 0,
    "flat": 1,
    "parapet": 2,
    "cornice": 3,
}

WINDOW_OVERRIDE_BITS = {
    "inherit": 0,
    "arched": 0,
    "full_height": 0,
    "sash": 1,
    "grouped": 2,
    "ribbon": 3,
}

# General food/drink storefront classification for distinguishing `cafe` (3) from `grocery` (0).
CAFE_CATEGORIES = frozenset(
    {
        "bakery",
        "bar",
        "bistro",
        "brewery",
        "burger",
        "cafe",
        "coffee",
        "deli",
        "dessert",
        "diner",
        "dining",
        "donut",
        "fast_food",
        "food",
        "grill",
        "ice_cream",
        "juice",
        "pastry",
        "pizza",
        "pub",
        "restaurant",
        "sandwich",
        "tea",
        "wine_bar",
    }
)
CAFE_KEYWORDS = ("cafe", "coffee", "restaurant", "bakery", "dining", "bistro", "pizza", "burger", "bar", "pub", "tea", "deli")
CAFE_NAICS_PREFIXES = ("722",)

DEFAULT_MIN_RECTANGULARITY = 0.78
DEFAULT_STREET_OUT_CELLS = 5.0  # 0.5 m onto the sidewalk
DEFAULT_RELEASE = hc.BAY / "450-city-paint/sf"
BAY_NONE = -32768
ALIGN_COS_10DEG = 0.9848  # cos(10°) for grouping collinear primary-front walls
STREET_SIDE_COS = 0.80
STREET_SIDE_MIN_SHARE = 0.45
STREET_SIDE_MIN_CELLS = 30.0  # 3.0 m minimum street frontage along a side edge


def js_round(x):
    """Round-half-towards-+inf matching JavaScript `Math.round(x)` for exact Python/Node wire parity."""
    return math.floor(float(x) + 0.5)


def deterministic_seed(key_int):
    """Deterministic unsigned 32-bit seed hashed from the building's packed u64 key."""
    return int(hashlib.sha256(f"{int(key_int):016x}".encode("ascii")).hexdigest()[:8], 16)


# ── Tile reading with raw wall palette preservation ──
def read_tile_outlines(release_root, pin, *, target_bounds=None):
    """Read raw `BAY1` L0 tiles covering `target_bounds` (or all tiles), preserving raw `wall`/`trim` and ground grids."""
    root = Path(release_root).expanduser()
    pin_path = Path(pin).expanduser()
    manifest_path = root / json.loads(pin_path.read_text())["manifest"]
    level0 = next(v for v in json.loads(manifest_path.read_text())["levels"] if v["level"] == 0)
    tiles_map = level0["tiles"]

    if target_bounds is not None:
        wanted = set()
        for bounds in target_bounds:
            x0, z0, x1, z1 = (int(v) for v in bounds)
            for tx in range(x0 // hc.TILE - 1, x1 // hc.TILE + 2):
                for tz in range(z0 // hc.TILE - 1, z1 // hc.TILE + 2):
                    name = f"{tx}_{tz}"
                    if name in tiles_map:
                        wanted.add(name)
        tile_names = sorted(wanted)
    else:
        tile_names = sorted(tiles_map)

    raw = []
    ground = hc.Ground()
    wall_by_row = {}
    wall_fallback = {}
    for name in tile_names:
        tile = tiles_map[name]
        data = (manifest_path.parent / tile["path"]).read_bytes()
        h = struct.unpack_from("<16i", data)
        if h[0] != 0x31594142:
            raise ValueError("expected a raw BAY1 tile: " + tile["path"])
        ground.tiles[tuple(map(int, name.split("_")))] = (
            h[6],
            h[7],
            h[4],
            np.frombuffer(data, "<i2", h[5] ** 2, 64).reshape(h[5], h[5]).copy(),
        )
        if not h[12]:
            continue
        tstep, tw, tx0, tz0 = h[8], h[9], h[10], h[11]
        top_grid = np.frombuffer(data, "<i2", tw * tw, 64 + 2 * h[5] ** 2).reshape(tw, tw) if tw > 0 else None
        at = 64 + 2 * h[5] ** 2 + (4 + 2 * (h[15] & 1)) * h[9] ** 2
        rows = np.frombuffer(data, "<i4", 6 * h[12], at).reshape(-1, 6)
        verts = np.frombuffer(data, "<i4", 3 * h[13], at + 24 * h[12]).reshape(-1, 3)
        for start, count, wall, trim, style, base in rows.tolist():
            vs = verts[start : start + count]
            vs_list = vs.tolist()
            row = {"tile": name, "verts": vs_list, "style": style, "base": base}
            if top_grid is not None and tstep > 0 and count > 0 and not np.any(vs[:, 2] & hc.EAVE):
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
            if len(vs_list) >= 3:
                bounds = hc.bounds_of(vs_list)
                bid = f"{hc.pack_key(bounds):016x}"
                wall_u32 = int(wall) & 0xFFFF_FFFF
                trim_u32 = int(trim) & 0xFFFF_FFFF
                owner = f"{(bounds[0] + bounds[2]) // 2 // hc.TILE}_{(bounds[1] + bounds[3]) // 2 // hc.TILE}"
                rank = (name != owner, name, style, base)
                prev = wall_by_row.get((bid, style, base))
                if prev is None or rank < prev[0]:
                    wall_by_row[(bid, style, base)] = (rank, wall_u32, trim_u32)
                prev_fb = wall_fallback.get(bid)
                if prev_fb is None or rank < prev_fb[0]:
                    wall_fallback[bid] = (rank, wall_u32, trim_u32)

    outlines, key_report = hc.audit(raw)
    by_id = {}
    for o in outlines:
        hit = wall_by_row.get((o["id"], o["style"], o["base"])) or wall_fallback.get(o["id"])
        o["wall"] = hit[1] if hit is not None else 0
        o["trim"] = hit[2] if hit is not None else 0
        by_id[o["id"]] = o
    return by_id, ground, key_report


# ── Step A: General Oriented Rectangular Lot Fitter ──
def _dominant_front_normal(walls, front):
    """Compute the dominant collinear outward unit normal of a street front (eliminating angled bay-facet skew)."""
    front_walls = [walls[i] for i in front["walls"]]
    if not front_walls:
        nx, nz = front["normal"]
        norm = math.hypot(nx, nz) or 1.0
        return (nx / norm, nz / norm)
    best_group = None
    best_score = (-1.0, ())
    for idx, w in enumerate(front_walls):
        wnx, wnz = w[4], w[5]
        group = [u for u in front_walls if (u[4] * wnx + u[5] * wnz) >= ALIGN_COS_10DEG]
        total = sum(u[6] for u in group)
        score = (round(total, 6), -idx)
        if score > best_score:
            best_score = score
            best_group = group
    nx = sum(u[4] * u[6] for u in best_group)
    nz = sum(u[5] * u[6] for u in best_group)
    norm = math.hypot(nx, nz)
    if norm <= 1e-9:
        nx, nz = front["normal"]
        norm = math.hypot(nx, nz) or 1.0
    return (nx / norm, nz / norm)


def fit_lot_rect(building, outline_row, *, min_rectangularity=DEFAULT_MIN_RECTANGULARITY):
    """Fit a street-aligned oriented rectangle to a building polygon, matching `houses::record::Site::lot_lines`.

    Frame convention (`record.rs:138-150`):
        `along = (c, s)` runs along the primary street front from `corner` to `toward`.
        `back  = (-s, c)` points strictly INWARD into the building (right-hand side of `along` in `(x, z)`).
        `at(a, o) = corner + a * along + o * back` maps every outer polygon vertex into
        `a in [0, width_cells]`, `o in [0, depth_cells]`.

    Returns `(lot_dict, None)` when the building qualifies as a rectangular whole-building lot, or
    `(None, reason_str)` when skipped (leaving irregular/special/saturated footprints on `BAY1` + `ARC1`).
    """
    if outline_row is None:
        return None, "missing_outline"

    verts = outline_row.get("verts") or ()
    bounds = tuple(int(v) for v in (outline_row.get("bounds") or building.get("bounds") or hc.bounds_of(verts)))
    if building.get("saturated") or outline_row.get("saturated") or hc.saturated(bounds):
        return None, "saturated"
    if building.get("special") or bool((int(outline_row.get("style", 0)) >> 17) & 3):
        return None, "special"

    rings = hc.rings_of(verts)
    if not rings or len(rings[0]) < 3:
        return None, "degenerate_polygon"
    poly = hc.polygon(verts)
    area = float(poly.area)
    if area <= 0.0:
        return None, "zero_area"

    walls = hc.street_walls(verts)
    fronts = hc.fronts_of(walls)
    if not fronts:
        return None, "no_street_front"

    # Primary street outward normal (nx, nz); inward = (-nx, -nz) = back = (-s, c) => c = -nz, s = nx.
    nx, nz = _dominant_front_normal(walls, fronts[0])
    c, s = -nz, nx
    bx, bz = -s, c  # == (-nx, -nz), strictly inward

    outer = np.asarray(rings[0], dtype=np.float64)
    a_proj = outer[:, 0] * c + outer[:, 1] * s
    o_proj = outer[:, 0] * bx + outer[:, 1] * bz
    a0, a1 = float(a_proj.min()), float(a_proj.max())
    o0, o1 = float(o_proj.min()), float(o_proj.max())
    width_cells = a1 - a0
    depth_cells = o1 - o0
    if width_cells <= 0.0 or depth_cells <= 0.0:
        return None, "degenerate_polygon"

    width_cm = js_round(width_cells * 10.0)
    depth_cm = js_round(depth_cells * 10.0)
    if not (MIN_WIDTH_CM <= width_cm <= MAX_WIDTH_CM and MIN_DEPTH_CM <= depth_cm <= MAX_DEPTH_CM):
        return None, "out_of_bounds"

    rectangularity = area / (width_cells * depth_cells)
    if rectangularity < float(min_rectangularity):
        return None, "low_rectangularity"

    # Determine which of the 4 fitted rectangle sides coincide with STREET-flagged polygon walls.
    side_specs = (
        ("front", (s, -c), (c, s), width_cells, depth_cells),
        ("left", (-c, -s), (bx, bz), depth_cells, width_cells),
        ("right", (c, s), (bx, bz), depth_cells, width_cells),
        ("back", (-s, c), (c, s), width_cells, depth_cells),
    )
    side_len = {name: 0.0 for name in SIDES}
    for x0, z0, x1, z1, wnx, wnz, _length in walls:
        mx, mz = 0.5 * (x0 + x1), 0.5 * (z0 + z1)
        ma = (mx * c + mz * s) - a0
        mo = (mx * bx + mz * bz) - o0
        dists = {"front": mo, "left": ma, "right": width_cells - ma, "back": depth_cells - mo}
        best_side = None
        best_dot = STREET_SIDE_COS
        for name, (onx, onz), (tx, tz), _span, perp in side_specs:
            dot = wnx * onx + wnz * onz
            band = min(25.0, max(20.0, 0.15 * perp))
            if dot >= best_dot and -1.0 <= dists[name] <= band:
                best_dot = dot
                best_side = (name, tx, tz)
        if best_side is not None:
            name, tx, tz = best_side
            side_len[name] += abs((x1 - x0) * tx + (z1 - z0) * tz)

    if side_len["front"] < min(STREET_SIDE_MIN_CELLS, 0.35 * width_cells):
        return None, "no_front_street"

    streets = ["front"]
    for name, _out_n, _tan, span, _perp in side_specs[1:]:
        if side_len[name] >= max(STREET_SIDE_MIN_CELLS, STREET_SIDE_MIN_SHARE * span):
            streets.append(name)

    streets_mask = 0
    for name in streets:
        streets_mask |= SIDE_BITS[name]

    # Quantize `corner` and `depth` to exact 1 cm wire resolution and derive `toward` cleanly so
    # Python `encode_hse1_bytes` and JS `houses.mjs encodeHouses` produce identical wire bytes.
    raw_cx = a0 * c + o0 * bx
    raw_cz = a0 * s + o0 * bz
    corner = [round(js_round(raw_cx * 10.0) / 10.0, 1), round(js_round(raw_cz * 10.0) / 10.0, 1)]
    width_q_cells = width_cm / 10.0
    depth_q_cells = round(depth_cm / 10.0, 1)
    toward = [round(corner[0] + width_q_cells * c, 4), round(corner[1] + width_q_cells * s, 4)]

    # Recompute exact frame unit vector from stored `(corner, toward)` to stay consistent with wire encoding.
    dx, dz = toward[0] - corner[0], toward[1] - corner[1]
    w_exact = math.hypot(dx, dz)
    c_exact, s_exact = dx / w_exact, dz / w_exact

    side_coverage = {
        name: round(side_len[name] / max(span, 1e-6), 3)
        for name, _out_n, _tan, span, _perp in side_specs
    }
    return (
        {
            "replaces": list(bounds),
            "corner": corner,
            "toward": toward,
            "depth": depth_q_cells,
            "width_cells": width_q_cells,
            "depth_cells": depth_q_cells,
            "width_m": round(width_cm / 100.0, 2),
            "depth_m": round(depth_cm / 100.0, 2),
            "along": (c_exact, s_exact),
            "back": (-s_exact, c_exact),
            "turn": js_round(math.atan2(s_exact, c_exact) * 1e6),
            "streets": streets,
            "streets_mask": streets_mask,
            "rectangularity": round(rectangularity, 4),
            "side_coverage": side_coverage,
        },
        None,
    )


# ── Step B: Real 9-Knot Ground Profile Sampling ──
def _sample_tile_bilinear(tile_entry, x, z):
    """Bilinearly sample one tile's bare-earth ground grid at `(x, z)` in cells, ignoring `BAY_NONE`."""
    gx0, gz0, step, levels = tile_entry
    h, w = levels.shape
    fx = (x - gx0) / step
    fz = (z - gz0) / step
    i0 = int(math.floor(fx))
    j0 = int(math.floor(fz))
    tx = fx - i0
    tz = fz - j0
    samples = []
    weights = []
    for dj, wy in ((0, 1.0 - tz), (1, tz)):
        jj = j0 + dj
        if not (0 <= jj < h):
            continue
        for di, wx in ((0, 1.0 - tx), (1, tx)):
            ii = i0 + di
            if not (0 <= ii < w):
                continue
            val = int(levels[jj, ii])
            if val == BAY_NONE:
                continue
            wt = wx * wy
            if wt > 0.0:
                samples.append(val)
                weights.append(wt)
    if weights:
        return float(sum(v * wt for v, wt in zip(samples, weights)) / sum(weights))
    # Nearest valid cell within tile if point lands right on the upper edge or next to a NONE sample.
    ic = min(max(round(fx), 0), w - 1)
    jc = min(max(round(fz), 0), h - 1)
    if 0 <= round(fx) <= w and 0 <= round(fz) <= h:
        val = int(levels[jc, ic])
        if val != BAY_NONE:
            return float(val)
    return None


def sample_ground_cells(ground_grids, x, z):
    """Sample bare-earth terrain height in 10 cm cells at world `(x, z)` from a `Ground` or callable."""
    if hasattr(ground_grids, "tiles"):
        tx, tz = int(math.floor(x / hc.TILE)), int(math.floor(z / hc.TILE))
        entry = ground_grids.tiles.get((tx, tz))
        if entry is not None:
            got = _sample_tile_bilinear(entry, x, z)
            if got is not None:
                return got
        # Check immediate neighbour tiles when `(x, z)` lies on a tile seam.
        for dtx in (-1, 0, 1):
            for dtz in (-1, 0, 1):
                if dtx == 0 and dtz == 0:
                    continue
                alt = ground_grids.tiles.get((tx + dtx, tz + dtz))
                if alt is not None:
                    got = _sample_tile_bilinear(alt, x, z)
                    if got is not None:
                        return got
        return None
    val = ground_grids(x, z)
    return None if val is None or val == BAY_NONE else float(val)


def sample_lot_ground(
    corner,
    along,
    back,
    width_cells,
    depth_cells,
    ground_grids,
    *,
    streets=("front",),
    out_cells=DEFAULT_STREET_OUT_CELLS,
    fallback_base=None,
):
    """Sample 9 evenly spaced bare-earth knots (`0/8..8/8`) along each of the 4 lot sides.

    Reads `out_cells` (default 5 cells = 0.5 m) outside street-facing edges onto the sidewalk, and
    right on the lot boundary for non-street edges. Returns `(foot_cells, ground_cm_dict)` where
    `foot_cells = floor(min_ground_cells)` and each knot is `round((g - foot) * 10)` clamped to `[-1000..=3000]`.
    """
    c, s = float(along[0]), float(along[1])
    bx, bz = float(back[0]), float(back[1])
    cx, cz = float(corner[0]), float(corner[1])
    w, d = float(width_cells), float(depth_cells)
    street_set = set(streets or ())

    def at(a, o):
        return (cx + a * c + o * bx, cz + a * s + o * bz)

    out_f = float(out_cells) if "front" in street_set else 0.0
    out_l = float(out_cells) if "left" in street_set else 0.0
    out_r = float(out_cells) if "right" in street_set else 0.0
    out_b = float(out_cells) if "back" in street_set else 0.0

    side_samplers = {
        "front": lambda u: at(w * u, -out_f),
        "left": lambda u: at(-out_l, d * u),
        "right": lambda u: at(w + out_r, d * u),
        "back": lambda u: at(w * u, d + out_b),
    }

    raw_sides = {}
    all_valid = []
    for side in SIDES:
        fn = side_samplers[side]
        vals = []
        for k in range(KNOTS):
            px, pz = fn(k / (KNOTS - 1))
            g = sample_ground_cells(ground_grids, px, pz)
            vals.append(g)
            if g is not None:
                all_valid.append(g)
        raw_sides[side] = vals

    if not all_valid:
        if fallback_base is None:
            raise ValueError("terrain heightmap returned no valid ground samples around lot")
        all_valid = [float(fallback_base)]

    global_fallback = float(np.median(all_valid))
    filled = {}
    for side in SIDES:
        vals = raw_sides[side]
        if all(v is not None for v in vals):
            filled[side] = vals
            continue
        present = [(i, v) for i, v in enumerate(vals) if v is not None]
        if not present:
            filled[side] = [global_fallback] * KNOTS
        else:
            row = []
            for i, v in enumerate(vals):
                if v is not None:
                    row.append(v)
                else:
                    nearest = min(present, key=lambda item: abs(item[0] - i))[1]
                    row.append(nearest)
            filled[side] = row

    min_ground = min(v for vals in filled.values() for v in vals)
    foot = int(math.floor(min_ground))
    ground = {
        side: [max(GROUND_MIN_CM, min(GROUND_MAX_CM, js_round((v - foot) * 10.0))) for v in filled[side]]
        for side in SIDES
    }
    return foot, ground


# ── Step C: General Architectural Mapping ──
def is_cafe_storefront(place_categories, registered_naics):
    """True when general DataSF/Overture place categories or NAICS codes indicate food/drink/cafe trade."""
    for cat in place_categories or ():
        low = str(cat).strip().lower()
        if low in CAFE_CATEGORIES or any(kw in low for kw in CAFE_KEYWORDS):
            return True
    for code in registered_naics or ():
        if str(code).strip().startswith(CAFE_NAICS_PREFIXES):
            return True
    return False


def classify_house_style(skin, wall_kind, period, bay_form, roof_edge, window_style, ground_style, total_floors):
    """Map general compositional building traits to one of the 5 `HSE1` `HouseStyle` names (`0..=4`)."""
    wall_mat = int(wall_kind) & 0x0F
    if skin == "brick" or wall_mat == bt.BRICK:
        return "BrickCommercial"
    if (
        skin in ("concrete", "glass")
        or window_style == "ribbon"
        or (period in ("1946-1979", "1980-on") and bay_form == "none" and ground_style in ("garage", "plain"))
    ):
        return "ModernFlat"
    if skin == "clapboard" and (period == "to-1906" or roof_edge == "gable"):
        return "VictorianFlat"
    if skin == "stucco" and (
        bay_form in ("none", "recessed")
        or int(total_floors) >= 5
        or ground_style == "lobby_portal"
        or roof_edge == "parapet"
    ):
        return "StuccoApartment"
    return "Edwardian"


def classify_house_trade(ground_style, place_categories, registered_naics, use, total_floors, *, tile_shop=None):
    """Map general ground-floor traits + DataSF/Overture trades to one of the 5 `HSE1` `HouseTrade` names (`0..=4`)."""
    cafe = is_cafe_storefront(place_categories, registered_naics)
    if ground_style == "shop":
        return "cafe" if cafe else "grocery"
    if ground_style == "lobby_portal" or (ground_style == "plain" and use in ("apartments", "hotel", "office", "civic")):
        return "lobby"
    if ground_style in ("garage", "garage_stoop"):
        return "garages"
    if ground_style == "stoop":
        return "stoop"
    # Fallback for `"inherit"` or `"plain"` residential / mixed uses.
    if int(total_floors) >= 4:
        return "lobby"
    if use in ("shops", "mixed") and tile_shop is not False:
        return "cafe" if cafe else "grocery"
    if use in ("house", "flats", "assumed_flats"):
        return "stoop"
    return "grocery"


def pack_detail_flags(bay_form, roof_edge, window_style, sockets):
    """Pack `bay_override`, `roof_override`, `window_override`, `fire_escape`, and `dark_base` into byte 35."""
    bay_bits = BAY_OVERRIDE_BITS.get(bay_form, 0) & 0x03
    roof_bits = ROOF_OVERRIDE_BITS.get(roof_edge, 0) & 0x03
    win_bits = WINDOW_OVERRIDE_BITS.get(window_style, 0) & 0x03
    sock_set = set(sockets or ())
    flags = (bay_bits << DETAIL_BAY_SHIFT) | (roof_bits << DETAIL_ROOF_SHIFT) | (win_bits << DETAIL_WINDOW_SHIFT)
    if "fire_escape" in sock_set or "two_fire_escapes" in sock_set:
        flags |= DETAIL_FIRE_ESCAPE
    if "dark_base" in sock_set:
        flags |= DETAIL_DARK_BASE
    return flags & 0xFF


def _enrich_building(building, outline_row):
    """Return a non-mutating copy of `building` enriched with tile lidar eave and tile shopfront facts if absent."""
    facts = dict(building.get("facts") or {})
    out = dict(building)
    out["facts"] = facts
    if outline_row is not None:
        if facts.get("eave_m") is None and outline_row.get("verts"):
            eave_m, storeys_m, src = hc.measured_with_source(outline_row)
            if eave_m is not None:
                facts["eave_m"] = eave_m
                facts["storeys_measured"] = storeys_m
                facts["eave_source"] = src
        if "tile_shop" not in out and "style" in outline_row and "verts" in outline_row:
            out["tile_shop"] = hc.has_tile_shop(outline_row)
    return out


def map_house_record(
    building,
    outline_row,
    lot,
    foot,
    ground,
    *,
    priors_model=None,
    obs_row=None,
    view_files=None,
    mode="priors-only",
    min_views=1,
):
    """Map one fitted building lot + open data (+ calibrated observations in non-holdout mode) to an `HSE1` record dict."""
    if mode not in ("priors-only", "calibrated"):
        raise ValueError(f"unknown mode {mode!r}, expected 'priors-only' or 'calibrated'")
    if mode == "priors-only" and (obs_row is not None or view_files):
        raise ValueError("priors-only mode must never receive observations or photographs")

    b_enriched = _enrich_building(building, outline_row)
    trait_rec, trait_meta = bt.bake_building_trait(
        b_enriched,
        priors_model=priors_model,
        obs_row=obs_row if mode == "calibrated" else None,
        view_files=view_files if mode == "calibrated" else None,
        mode=mode,
        min_views=min_views,
    )

    feat = hp.features(b_enriched)
    facts = b_enriched["facts"]
    period = feat["period"]
    use = feat["use"]
    skin = trait_meta["skin"]
    bay_form = trait_rec["bayForm"]
    ground_style = trait_rec["ground"]
    roof_edge = trait_rec["roofEdge"]
    window_style = trait_rec["windowStyle"]
    wall_kind = int(trait_rec["wall"])
    sockets = trait_rec["sockets"]
    tile_shop = bt.building_has_tile_shop(b_enriched)

    # Resolve total storey count (trait_rec['floors'] == 0 means ARC1 inherit on 1-storey or unestimated fronts).
    trait_floors = int(trait_rec["floors"])
    if trait_floors >= 1:
        total_floors = trait_floors
    else:
        est = hp.estimate_floors(b_enriched)
        if est is not None and est >= 1:
            total_floors = int(est)
        elif facts.get("storeys_measured"):
            total_floors = int(facts["storeys_measured"])
        elif facts.get("eave_m"):
            total_floors = max(1, js_round(float(facts["eave_m"]) / 3.3))
        else:
            total_floors = 2

    # HSE1 byte 29 holds upper floors OVER the street storey (0 = 1-storey, 2 = 3-storey, 10 = 11-storey).
    hse_floors = max(0, min(MAX_FLOORS, total_floors - 1))

    style_name = classify_house_style(
        skin=skin,
        wall_kind=wall_kind,
        period=period,
        bay_form=bay_form,
        roof_edge=roof_edge,
        window_style=window_style,
        ground_style=ground_style,
        total_floors=total_floors,
    )
    trade_name = classify_house_trade(
        ground_style=ground_style,
        place_categories=facts.get("place_categories"),
        registered_naics=facts.get("registered_naics"),
        use=use,
        total_floors=total_floors,
        tile_shop=tile_shop,
    )

    # Byte 33 (`wall_ci`): calibrated crop Lab palette byte first, else raw BAY1 tile survey wall palette byte.
    cal_ci = (wall_kind >> 8) & 0xFF
    tile_ci = (int(outline_row.get("wall", 0)) >> 8) & 0xFF if outline_row is not None else 0
    if cal_ci > 0:
        wall_ci = min(cal_ci, MAX_WALL_CI)
        wall_ci_source = "calibrated_crop"
    elif 1 <= tile_ci <= MAX_WALL_CI:
        wall_ci = tile_ci
        wall_ci_source = "tile_survey"
    else:
        wall_ci = 0
        wall_ci_source = "scheme"

    # Byte 34 (`eave_2dm`): measured lidar eave above `foot` in 20 cm steps (1..=255), or 0 if unknown.
    eave_m = facts.get("eave_m")
    base_cells = outline_row.get("base") if outline_row is not None else None
    if eave_m is not None and base_cells is not None:
        eave_abs_cells = int(base_cells) + js_round(float(eave_m) * 10.0)
        delta_cells = eave_abs_cells - int(foot)
        eave_2dm = max(1, min(255, js_round(delta_cells / 2.0))) if delta_cells > 0 else 0
    else:
        eave_2dm = 0

    # Byte 35 (`detail_flags`): bay, roof, window, fire_escape, dark_base overrides.
    detail_flags = pack_detail_flags(bay_form, roof_edge, window_style, sockets)

    key_int = hc.pack_key(lot["replaces"])
    bid = f"{key_int:016x}"
    record = {
        "id": bid,
        "replaces": list(lot["replaces"]),
        "corner": list(lot["corner"]),
        "toward": list(lot["toward"]),
        "depth": lot["depth"],
        "style": style_name,
        "floors": hse_floors,
        "streets": list(lot["streets"]),
        "trade": trade_name,
        "scheme": 255,
        "wallCi": wall_ci,
        "eave2dm": eave_2dm,
        "detailFlags": detail_flags,
        "seed": deterministic_seed(key_int),
        "foot": int(foot),
        "ground": {side: [int(v) for v in ground[side]] for side in SIDES},
    }
    meta = {
        "calibrated_fields": trait_meta["calibrated_fields"],
        "colour_source": trait_meta["colour_source"],
        "wall_ci_source": wall_ci_source,
        "skin": skin,
        "total_floors": total_floors,
        "rectangularity": lot["rectangularity"],
        "width_m": lot["width_m"],
        "depth_m": lot["depth_m"],
        "eave_m": eave_m,
    }
    return record, meta


# ── Binary HSE1 codec matching `engine/sf/houses.mjs` & `engine/core/src/houses/record.rs` ──
def _resolve_style_code(value):
    if isinstance(value, int) and not isinstance(value, bool) and 0 <= value < len(STYLES):
        return value
    if isinstance(value, str):
        if value in STYLE_CODES:
            return STYLE_CODES[value]
        low = value.strip().lower()
        if low in STYLE_ALIASES:
            return STYLE_ALIASES[low]
    raise ValueError(f"unknown house style: {value!r}")


def _resolve_trade_code(value):
    if isinstance(value, int) and not isinstance(value, bool) and 0 <= value < len(TRADES):
        return value
    if isinstance(value, str):
        low = value.strip().lower()
        if low in TRADE_CODES:
            return TRADE_CODES[low]
    raise ValueError(f"unknown house trade: {value!r}")


def _resolve_streets_mask(streets):
    if isinstance(streets, int) and not isinstance(streets, bool):
        if not (1 <= streets <= 15 and (streets & 1) != 0):
            raise ValueError(f"invalid streets bitmask: {streets!r}")
        return streets
    mask = 0
    for side in streets:
        if side not in SIDE_BITS:
            raise ValueError(f"unknown street side: {side!r}")
        mask |= SIDE_BITS[side]
    if (mask & 1) == 0:
        raise ValueError("streets must include 'front'")
    return mask


def encode_hse1_bytes(records):
    """Encode house records into exact little-endian `HSE1` binary bytes (112 bytes/record)."""
    out = bytearray(8 + len(records) * HOUSE_BYTES)
    struct.pack_into("<II", out, 0, HSE1_MAGIC, len(records))
    for i, r in enumerate(records):
        at = 8 + i * HOUSE_BYTES
        key_int = hc.pack_key(r["replaces"])
        cx, cz = float(r["corner"][0]), float(r["corner"][1])
        tx, tz = float(r["toward"][0]), float(r["toward"][1])
        along_x, along_z = tx - cx, tz - cz
        width = math.hypot(along_x, along_z)
        if width <= 0.0:
            raise ValueError(f"{r.get('id')}: degenerate corner/toward frame")
        c, s = along_x / width, along_z / width
        corner_x_cm = js_round(cx * 10.0)
        corner_z_cm = js_round(cz * 10.0)
        turn = js_round(math.atan2(s, c) * 1e6)
        foot = js_round(r["foot"])
        width_cm = js_round(width * 10.0)
        depth_cm = js_round(float(r["depth"]) * 10.0)
        if not (MIN_WIDTH_CM <= width_cm <= MAX_WIDTH_CM and MIN_DEPTH_CM <= depth_cm <= MAX_DEPTH_CM):
            raise ValueError(f"{r.get('id')}: lot size {width_cm}x{depth_cm} cm out of HSE1 bounds")
        style_code = _resolve_style_code(r["style"])
        floors = int(r["floors"])
        if not (0 <= floors <= MAX_FLOORS):
            raise ValueError(f"{r.get('id')}: floors {floors} out of range 0..={MAX_FLOORS}")
        streets_mask = _resolve_streets_mask(r["streets"])
        trade_code = _resolve_trade_code(r["trade"])
        scheme = int(r.get("scheme", 255))
        wall_ci = int(r.get("wallCi", r.get("wall_ci", 0)))
        eave_2dm = int(r.get("eave2dm", r.get("eave_2dm", 0)))
        detail_flags = int(r.get("detailFlags", r.get("detail_flags", 0)))
        seed = int(r["seed"]) & 0xFFFF_FFFF
        if not (0 <= scheme <= 255 and 0 <= wall_ci <= MAX_WALL_CI and 0 <= eave_2dm <= 255 and 0 <= detail_flags <= 255):
            raise ValueError(f"{r.get('id')}: invalid scheme/wallCi/eave2dm/detailFlags")

        struct.pack_into(
            "<QiiiiHHBBBBBBBBI",
            out,
            at,
            key_int,
            corner_x_cm,
            corner_z_cm,
            turn,
            foot,
            width_cm,
            depth_cm,
            style_code,
            floors,
            streets_mask,
            trade_code,
            scheme,
            wall_ci,
            eave_2dm,
            detail_flags,
            seed,
        )
        ground = r["ground"]
        off = at + 40
        for side in SIDES:
            knots = ground[side]
            if len(knots) != KNOTS:
                raise ValueError(f"{r.get('id')}: ground.{side} must have {KNOTS} knots")
            for v in knots:
                iv = int(v)
                if not (GROUND_MIN_CM <= iv <= GROUND_MAX_CM):
                    raise ValueError(f"{r.get('id')}: ground.{side} value {iv} out of range")
                struct.pack_into("<h", out, off, iv)
                off += 2
    return bytes(out)


def decode_hse1_bytes(raw):
    """Decode validated little-endian `HSE1` binary bytes back into record field dicts."""
    buf = memoryview(raw)
    if len(buf) < 8:
        raise ValueError("HSE1 buffer truncated")
    magic, count = struct.unpack_from("<II", buf, 0)
    if magic != HSE1_MAGIC:
        raise ValueError(f"invalid HSE1 magic: 0x{magic:08x}")
    expected = 8 + count * HOUSE_BYTES
    if len(buf) != expected:
        raise ValueError(f"HSE1 length mismatch: expected {expected}, got {len(buf)}")
    out = []
    for i in range(count):
        at = 8 + i * HOUSE_BYTES
        (
            key_int,
            corner_x_cm,
            corner_z_cm,
            turn,
            foot,
            width_cm,
            depth_cm,
            style_code,
            floors,
            streets_mask,
            trade_code,
            scheme,
            wall_ci,
            eave_2dm,
            detail_flags,
            seed,
        ) = struct.unpack_from("<QiiiiHHBBBBBBBBI", buf, at)
        if not (
            MIN_WIDTH_CM <= width_cm <= MAX_WIDTH_CM
            and MIN_DEPTH_CM <= depth_cm <= MAX_DEPTH_CM
            and 0 <= style_code < len(STYLES)
            and 0 <= floors <= MAX_FLOORS
            and (streets_mask & 1) != 0
            and 0 <= trade_code < len(TRADES)
            and 0 <= wall_ci <= MAX_WALL_CI
        ):
            raise ValueError(f"invalid HSE1 record at index {i}")
        knots = struct.unpack_from(f"<{4 * KNOTS}h", buf, at + 40)
        if any(not (GROUND_MIN_CM <= v <= GROUND_MAX_CM) for v in knots):
            raise ValueError(f"out-of-range HSE1 ground knot at index {i}")
        ground = {side: list(knots[j * KNOTS : (j + 1) * KNOTS]) for j, side in enumerate(SIDES)}
        out.append(
            {
                "key": key_int,
                "id": f"{key_int:016x}",
                "corner_cm": [corner_x_cm, corner_z_cm],
                "turn": turn,
                "foot": foot,
                "width_cm": width_cm,
                "depth_cm": depth_cm,
                "style": STYLES[style_code],
                "floors": floors,
                "streets": [side for side in SIDES if streets_mask & SIDE_BITS[side]],
                "streets_mask": streets_mask,
                "trade": TRADES[trade_code],
                "scheme": scheme,
                "wallCi": wall_ci,
                "eave2dm": eave_2dm,
                "detailFlags": detail_flags,
                "seed": seed,
                "ground": ground,
            }
        )
    return out


# ── Batch baker with ironclad holdout isolation ──
def bake_houses(
    census,
    outlines_by_id,
    ground_grids,
    *,
    mode="priors-only",
    splits=None,
    priors_model=None,
    observations_paths=(),
    views_dirs=(),
    holdout_splits=(hp.HOLDOUT,),
    exclude_splits=(),
    holdout_neighbourhoods=(hc.HELD_OUT,),
    min_views=1,
    min_rectangularity=DEFAULT_MIN_RECTANGULARITY,
):
    """Bake sorted deterministic `HSE1` whole-building records for target splits with ironclad holdout isolation."""
    if mode not in ("priors-only", "calibrated"):
        raise ValueError(f"unknown mode {mode!r}, expected 'priors-only' or 'calibrated'")
    if mode == "priors-only" and (observations_paths or views_dirs):
        raise ValueError("priors-only mode refuses --observations and --views-dir")

    all_splits = bt.manifest_splits(census)
    target_splits = list(splits) if splits else list(all_splits)
    for name in target_splits:
        if name not in all_splits:
            raise ValueError(f"census has no split {name!r}, only {sorted(all_splits)}")

    prot_splits = sorted({hp.HOLDOUT, *(holdout_splits or ()), *(exclude_splits or ())})
    prot_hoods = sorted({hc.HELD_OUT, *(holdout_neighbourhoods or ())})
    prot_ids = sorted(
        {
            hp.key_of(b["id"])
            for sname, rows in all_splits.items()
            for b in rows
            if sname in prot_splits or b.get("neighbourhood") in prot_hoods
        }
    )
    by_key = {hp.key_of(b["id"]): b for rows in all_splits.values() for b in rows}

    # Verify learned priors model never trained on any held-out or excluded building/neighbourhood.
    if priors_model is not None:
        trained = priors_model.get("trained_on") or []
        split_prot_ids = sorted({hp.key_of(b["id"]) for sname in prot_splits for b in all_splits.get(sname, ())})
        if trained and split_prot_ids:
            hp.refuse_holdout(trained, split_prot_ids, doing="house baking")
        for tid in trained:
            tb = by_key.get(hp.key_of(tid))
            if tb is not None and tb.get("neighbourhood") in prot_hoods:
                raise ValueError(f"priors model trained_on includes {tid} in held-out neighbourhood {tb['neighbourhood']}")

    release = census.get("release")
    obs_by_key = {}
    view_files = {}
    if mode == "calibrated":
        obs_by_key = bt.load_calibrated_observations(
            observations_paths,
            release=release,
            protected_splits=prot_splits,
            protected_ids=prot_ids,
            protected_hoods=prot_hoods,
        )
        view_files = bt.load_views_index(
            views_dirs,
            release=release,
            protected_splits=prot_splits,
            protected_ids=prot_ids,
            protected_hoods=prot_hoods,
        )

    prot_id_set = set(prot_ids)
    prot_hood_set = set(prot_hoods)
    selected = []
    seen_keys = set()
    for sname in target_splits:
        for b in all_splits[sname]:
            bk = hp.key_of(b["id"])
            if bk in seen_keys:
                raise ValueError(f"duplicate building key in selected splits: {b['id']}")
            seen_keys.add(bk)
            selected.append((sname, b))

    records = []
    skipped = Counter()
    skipped_ids = {}
    style_counts = Counter()
    trade_counts = Counter()
    floors_counts = Counter()
    wall_ci_sources = Counter()
    street_sides_counts = Counter()
    calibrated_buildings = 0
    crop_coloured_buildings = 0
    holdout_fitted = 0
    holdout_photo_hits = 0
    eaves_present = 0
    eave_vals = []
    rect_vals = []

    for sname, b in selected:
        bk = hp.key_of(b["id"])
        outline_row = outlines_by_id.get(bk) or outlines_by_id.get(b["id"])
        lot, skip_reason = fit_lot_rect(b, outline_row, min_rectangularity=min_rectangularity)
        if skip_reason is not None:
            skipped[skip_reason] += 1
            skipped_ids[bk] = skip_reason
            continue

        foot, ground = sample_lot_ground(
            lot["corner"],
            lot["along"],
            lot["back"],
            lot["width_cells"],
            lot["depth_cells"],
            ground_grids,
            streets=lot["streets"],
            fallback_base=outline_row.get("base"),
        )

        is_protected = sname in prot_splits or bk in prot_id_set or b.get("neighbourhood") in prot_hood_set
        b_mode = "priors-only" if (mode == "priors-only" or is_protected) else "calibrated"
        rec, meta = map_house_record(
            b,
            outline_row,
            lot,
            foot,
            ground,
            priors_model=priors_model,
            obs_row=obs_by_key.get(bk) if b_mode == "calibrated" else None,
            view_files=view_files if b_mode == "calibrated" else None,
            mode=b_mode,
            min_views=min_views,
        )
        if is_protected and (meta["calibrated_fields"] or meta["colour_source"] == "crop"):
            raise RuntimeError(f"holdout isolation invariant violated on {b['id']}")

        records.append(rec)
        if is_protected:
            holdout_fitted += 1
            if meta["calibrated_fields"] or meta["colour_source"] == "crop":
                holdout_photo_hits += 1
        if meta["calibrated_fields"]:
            calibrated_buildings += 1
        if meta["colour_source"] == "crop":
            crop_coloured_buildings += 1

        style_counts[rec["style"]] += 1
        trade_counts[rec["trade"]] += 1
        floors_counts[str(rec["floors"])] += 1
        wall_ci_sources[meta["wall_ci_source"]] += 1
        street_sides_counts["+".join(rec["streets"])] += 1
        if rec["eave2dm"] > 0:
            eaves_present += 1
            eave_vals.append(rec["eave2dm"])
        rect_vals.append(meta["rectangularity"])

    records.sort(key=lambda r: int(r["id"], 16))
    hse1_bytes = encode_hse1_bytes(records)
    sorted_dist = lambda c: dict(sorted(c.items(), key=lambda kv: (-kv[1], kv[0])))

    summary = {
        "version": 1,
        "release": release,
        "mode": mode,
        "splits": target_splits,
        "min_rectangularity": float(min_rectangularity),
        "holdout_splits": sorted({hp.HOLDOUT, *(holdout_splits or ())}),
        "exclude_splits": sorted(set(exclude_splits or ())),
        "holdout_neighbourhoods": prot_hoods,
        "counts": {
            "candidates": len(selected),
            "fitted": len(records),
            "skipped_total": sum(skipped.values()),
            "skipped_reasons": sorted_dist(skipped),
            "calibrated_buildings": calibrated_buildings,
            "crop_coloured_buildings": crop_coloured_buildings,
            "holdout_fitted": holdout_fitted,
            "holdout_photo_hits": holdout_photo_hits,
            "eave_2dm_nonzero": eaves_present,
            "eave_2dm_range": [min(eave_vals), max(eave_vals)] if eave_vals else None,
            "rectangularity_min_median_max": (
                [round(min(rect_vals), 4), round(float(np.median(rect_vals)), 4), round(max(rect_vals), 4)]
                if rect_vals
                else None
            ),
            "hse1_bytes": len(hse1_bytes),
            "style": sorted_dist(style_counts),
            "trade": sorted_dist(trade_counts),
            "floors": sorted_dist(floors_counts),
            "wall_ci_source": sorted_dist(wall_ci_sources),
            "streets": sorted_dist(street_sides_counts),
        },
        "skipped_by_id": dict(sorted(skipped_ids.items())),
    }
    return records, hse1_bytes, summary


def write_atomic(path, data):
    """Write bytes atomically via a `.part` sibling and replace."""
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_suffix(path.suffix + ".part")
    part.write_bytes(data)
    part.replace(path)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    home = Path.home() / ".village/ws4"
    parser.add_argument("--manifest", type=Path, default=home / "census/pilot-manifest.json", help="census manifest JSON")
    parser.add_argument("--release", type=Path, default=DEFAULT_RELEASE, help="folder holding releases/<pin>/tiles")
    parser.add_argument("--pin", type=Path, default=hc.PIN, help="pinned release pointer JSON")
    parser.add_argument("--split", action="append", default=[], help="target split(s) to bake (default: all splits in manifest)")
    parser.add_argument("--priors-model", type=Path, help="learned priors JSON from house_priors.py")
    parser.add_argument("--observations", type=Path, nargs="+", action="extend", default=[], help="house_observe.py observations.json files (calibrated mode only)")
    parser.add_argument("--views-dir", type=Path, nargs="+", action="extend", default=[], help="house_views.py view directories for crop Lab colour sampling (calibrated mode only)")
    parser.add_argument("--holdout-split", action="append", default=[], help="holdout split(s) strictly excluded from observations/priors (noe_holdout is always protected)")
    parser.add_argument("--exclude-split", action="append", default=[], help="additional split(s) to exclude from observations/priors")
    parser.add_argument("--holdout-neighbourhood", action="append", default=[], help="additional neighbourhood(s) to hold out (Noe Valley is always protected)")
    parser.add_argument("--min-views", type=int, choices=(1, 2), default=1, help="minimum clean views per field in calibrated mode (default: 1)")
    parser.add_argument("--min-rectangularity", type=float, default=DEFAULT_MIN_RECTANGULARITY, help="minimum polygon-area / fitted-rect-area ratio (default: 0.78)")
    parser.add_argument("--mode", choices=("priors-only", "calibrated"), default="priors-only")
    parser.add_argument("--out", type=Path, required=True, help="output .json or .hse1/.bin file outside git")
    parser.add_argument("--summary", type=Path, help="optional companion aggregate summary JSON outside git")
    args = parser.parse_args(argv)

    try:
        out = bt.outside_git(args.out)
        summary_out = bt.outside_git(args.summary) if args.summary else None
    except ValueError as e:
        raise SystemExit(str(e)) from None

    if args.mode == "priors-only" and (args.observations or args.views_dir):
        raise SystemExit("priors-only mode refuses --observations and --views-dir")

    census = json.loads(args.manifest.expanduser().read_text())
    all_splits = bt.manifest_splits(census)
    target_splits = args.split or list(all_splits)
    for name in target_splits:
        if name not in all_splits:
            raise SystemExit(f"census has no split {name!r}, only {sorted(all_splits)}")

    target_bounds = [b["bounds"] for name in target_splits for b in all_splits[name]]
    outlines_by_id, ground_grids, _key_report = read_tile_outlines(
        args.release,
        args.pin,
        target_bounds=target_bounds,
    )

    model = bt.load_priors_model(args.priors_model) if args.priors_model else None
    records, hse1_bytes, summary = bake_houses(
        census,
        outlines_by_id,
        ground_grids,
        mode=args.mode,
        splits=target_splits,
        priors_model=model,
        observations_paths=args.observations,
        views_dirs=args.views_dir,
        holdout_splits=[hp.HOLDOUT, *args.holdout_split],
        exclude_splits=args.exclude_split,
        holdout_neighbourhoods=[hc.HELD_OUT, *args.holdout_neighbourhood],
        min_views=args.min_views,
        min_rectangularity=args.min_rectangularity,
    )

    if out.suffix.lower() in (".hse1", ".bin"):
        out_bytes = hse1_bytes
    else:
        out_bytes = hc.encoded(records)
    write_atomic(out, out_bytes)
    out_sha = ho.digest(out_bytes)

    if summary_out is not None:
        clean_summary = {
            **{k: v for k, v in summary.items() if k != "skipped_by_id"},
            "out_format": "hse1" if out.suffix.lower() in (".hse1", ".bin") else "json",
            "out_bytes": len(out_bytes),
            "out_sha256": out_sha,
        }
        write_atomic(summary_out, hc.encoded(clean_summary))

    print(json.dumps(summary["counts"], indent=1))
    print(f"{out}  sha256 {out_sha[:16]}")
    if summary_out is not None:
        print(f"{summary_out}  (summary)")


if __name__ == "__main__":
    main()
