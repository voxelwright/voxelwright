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
`--holdout-neighbourhood` (defaulting to `Noe Valley` plus reserved confirmation neighbourhoods
`Sunset/Parkside` and `Inner Richmond`) raise `ValueError` if leaked through
`--priors-model` `trained_on`, `--observations`, or `--views-dir`. Both `--out` and `--summary`
refuse any path inside a git repository.

    PY=~/.village/engine/bay/venv/bin/python
    $PY engine/bay/bake_houses.py --manifest ~/.village/ws4/census/pilot-manifest.json \
        --split clay_powell --mode calibrated \
        --priors-model ~/.village/ws4/priors/learned-open-only.json \
        --observations ~/.village/ws4/priors/observations/clay_powell_gemma4_31b/observations.json \
        --views-dir ~/.village/ws4/views/clay_powell \
        --out ~/.village/ws4/houses/clay_powell_v1.json \
        --summary ~/.village/ws4/houses/clay_powell_v1_summary.json

    $PY engine/bay/bake_houses.py --manifest ~/.village/ws4/census/pilot-manifest.json \
        --split noe_holdout --mode priors-only \
        --priors-model ~/.village/ws4/priors/learned-open-only.json \
        --out ~/.village/ws4/houses/noe_holdout_v1.json \
        --summary ~/.village/ws4/houses/noe_holdout_v1_summary.json
"""

import argparse
import gzip
import hashlib
import json
import math
import re
import struct
from collections import Counter
from pathlib import Path

import numpy as np
from PIL import Image

import bake_traits as bt
import house_census as hc
import house_observe as ho
import house_priors as hp
import roof_lidar as rl

# ── Locked HSE1 + optional HSX2/HSX1 + optional HSB1 wire format constants (matching `record.rs` & `houses.mjs`) ──
HSE1_MAGIC = 0x31455348  # 'HSE1'
HSX1_MAGIC = 0x31585348  # 'HSX1' (legacy 8 B/record)
HSX2_MAGIC = 0x32585348  # 'HSX2' (enlarged 16 B/record)
HSB1_MAGIC = 0x31425348  # 'HSB1' (footprint-measured projecting bays, 12 B/bay)
KNOTS = 9
HOUSE_BYTES = 40 + 2 * 4 * KNOTS  # 112 bytes/record
HSX1_BYTES = 8  # legacy 8 bytes/record
HOUSE_EXTRAS_BYTES = 16  # enlarged 16 bytes/record in trailing HSX2 section
HOUSE_BAY_BYTES = 12  # 12 bytes/bay in trailing HSB1 section
BAY_SHAPES = ("canted", "square", "round")
BAY_SHAPE_CODES = {name: idx for idx, name in enumerate(BAY_SHAPES)}

ROOF_EXTRA_AUTO = 0
ROOF_EXTRA_GABLE_PEAK = 1
ROOF_EXTRA_PEDIMENT = 2
ROOF_EXTRA_MANSARD = 3
ROOF_EXTRA_HIPPED = 4
ROOF_EXTRA_TILE_EAVE = 5
ROOF_EXTRA_SHAPED_PARAPET = 6
ROOF_EXTRA_PAGODA_EAVE = 7
ROOF_EXTRA_HIP_BAND = 8

ORN_PILASTERS = 1 << 0
ORN_ARCHED_LINTELS = 1 << 1
ORN_SPANDREL_PANELS = 1 << 2
ORN_AWNING = 1 << 3
ORN_TWIN_BAYS = 1 << 4
ORN_RECESSED_ENTRY = 1 << 5
ORN_SECONDARY_WING = 1 << 6
ORN_WARM_TRIM = 1 << 7

ORN2_RAILING = 1 << 0
ORN2_FASCIA = 1 << 1
ORN2_BLADE = 1 << 2
ORN2_BRACKET = 1 << 3
ORN2_PLANT = 1 << 4
ORN2_BALCONY = 1 << 5
ORN2_SHUTTERS = 1 << 6
ORN2_DARK_SASH = 1 << 7

# Exact HSE1 `eave_2dm: u8` wire height limit (`255 * 0.2 m = 51.0 m` above `foot`).
MAX_EAVE_2DM = 255
MAX_EAVE_CELLS = MAX_EAVE_2DM * 2
MAX_EAVE_M = MAX_EAVE_CELLS * 0.1

GROUND_PATTERNS = ("auto", "garage_stoop", "court", "shop_stair")
GROUND_PATTERN_CODES = {name: idx for idx, name in enumerate(GROUND_PATTERNS)}
SIDE_GROUNDS = ("auto", "plain", "windows", "garages", "shop")
SIDE_GROUND_CODES = {name: idx for idx, name in enumerate(SIDE_GROUNDS)}
CLADDINGS = ("auto", "brick", "stucco", "clapboard", "slats", "concrete", "stone")
CLADDING_CODES = {name: idx for idx, name in enumerate(CLADDINGS)}
BAY_EXTRAS = ("auto", "round", "turret", "recessed", "plain_square")
BAY_EXTRA_CODES = {name: idx for idx, name in enumerate(BAY_EXTRAS)}
ENTRY_STYLES = ("auto", "standard", "deco_portal", "modern_side", "arched_portal", "recessed_alcove")
ENTRY_STYLE_CODES = {name: idx for idx, name in enumerate(ENTRY_STYLES)}
WIN_EXTRAS = ("auto", "full_height", "tripartite", "arched")
WIN_EXTRA_CODES = {name: idx for idx, name in enumerate(WIN_EXTRAS)}
ROOF_ACCESSES = ("auto", "hatch", "bulkhead")
ROOF_ACCESS_CODES = {name: idx for idx, name in enumerate(ROOF_ACCESSES)}

STYLES = ("Edwardian", "BrickCommercial", "StuccoApartment", "VictorianFlat", "ModernFlat")
STYLE_CODES = {name: idx for idx, name in enumerate(STYLES)}
STYLE_DEFAULT_CLADDING = {
    "Edwardian": "brick",
    "BrickCommercial": "brick",
    "StuccoApartment": "stucco",
    "VictorianFlat": "clapboard",
    "ModernFlat": "concrete",
}
AUDITED_LOW_PRECISION_SOCKETS = ("railing", "blade")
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
MIN_STANDALONE_WIDTH_CM, MIN_STANDALONE_DEPTH_CM = 400, 600
MIN_WIDTH_CM, MAX_WIDTH_CM = 280, 6000
MIN_DEPTH_CM, MAX_DEPTH_CM = 400, 8000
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
DEFAULT_MEASURED_COLOURS = hc.BAY / "facade-colours/colours.jsonl"
DEFAULT_MEASURED_COLOUR_QUALITY = hc.BAY / "facade-colours/quality.json"
DEFAULT_COLOUR_AUDIT_EXCLUSIONS = Path(__file__).resolve().parent / "colour_audit_exclusions.json"
DEFAULT_FALLBACK_WALL_TONES = Path(__file__).resolve().parent / "fallback_wall_tones.json"
VALID_WALL_TONES = ("warm", "neutral", "cool", "dark")
NON_DARK_WALL_TONES = ("warm", "neutral", "cool")
RESERVED_CONFIRMATION_HOODS = ("Sunset/Parkside", "Inner Richmond")
DEFAULT_PROTECTED_HOODS = (hc.HELD_OUT, *RESERVED_CONFIRMATION_HOODS)
COLOUR_MAX_EXP_RATIO = 1.50
COLOUR_DROPPED_BRIGHTER_DL = 12.0
COLOUR_DROPPED_MIN_BODY_PX = 500
COLOUR_DROPPED_MAX_CLIPPED = 0.2
COLOUR_DROPPED_MAX_VEG = 0.4
COLOUR_EXPOSURE_CEILING = 0.95 * 6.0
DEFAULT_COLOUR_TRAITS_V2 = Path.home() / ".village/ws4/traits/sf_city_priors_v2.arc1"
DEFAULT_COLOUR_TRAITS = Path.home() / ".village/ws4/traits/sf_city_priors_v1.arc1"


def default_colour_traits_path():
    """Return the newest local priors-only `ARC1` trait file (`v2` if present, else `v1`), or `None`."""
    for cand in (DEFAULT_COLOUR_TRAITS_V2, DEFAULT_COLOUR_TRAITS):
        if cand.is_file():
            return cand
    return None
DEFAULT_NHOODS_GEOJSON = hc.BAY / "facade-colours/nhoods.geojson"
DEFAULT_MIN_COLOUR_TRUST = 1
DEFAULT_MIN_HOOD_COLOUR_SUPPORT = 10
DEFAULT_MIN_GROUP_COLOUR_SUPPORT = 12
DEFAULT_COLOUR_CORE_FRACTION = 1.0
BRICK_ALLOWED_HUES = frozenset({0, 1, 2, 3, 4, 5, 22, 23})
CONCRETE_EXCLUDED_HUES = frozenset({18, 19, 20, 21, 22, 23})
CONCRETE_NEUTRAL_TONES = frozenset({0, 1, 7, 8, 9})
SF_UTM_E0, SF_UTM_N0 = 500_000.0, 4_250_000.0
WALL_COLOUR_SEED_SALT = 0x517CC1B727220A95
WALL_COLOUR_ACCEPT_SALT = 0x9E3779B97F4A7C15
WALL_COLOUR_EXCESS_SALT = 0xBF58476D1CE4E5B9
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


def _points_in_ring(xs, zs, ring):
    """Vectorized even-odd point-in-polygon test for 1D arrays `(xs, zs)` against a closed ring."""
    pts = np.asarray(ring, dtype=np.float64)
    if len(pts) < 3:
        return np.zeros(len(xs), dtype=bool)
    x0 = pts[:, 0]
    z0 = pts[:, 1]
    x1 = np.roll(x0, -1)
    z1 = np.roll(z0, -1)
    inside = np.zeros(len(xs), dtype=bool)
    for ax, az, bx, bz in zip(x0, z0, x1, z1):
        if az == bz:
            continue
        cond = (az > zs) != (bz > zs)
        x_int = ax + (zs - az) * (bx - ax) / (bz - az)
        inside ^= cond & (xs < x_int)
    return inside


def _sample_roof_stats(vs_list, base, top_grid, tstep, tw, tx0, tz0):
    """Sample interior `BAY1` lidar `top_grid` height percentiles `(p20, p50, p90)` in metres above `base`."""
    if top_grid is None or tstep <= 0 or len(vs_list) < 3:
        return None
    rings = hc.rings_of(vs_list)
    if not rings or len(rings[0]) < 3:
        return None
    outer = np.asarray(rings[0], dtype=np.float64)
    min_x, max_x = float(outer[:, 0].min()), float(outer[:, 0].max())
    min_z, max_z = float(outer[:, 1].min()), float(outer[:, 1].max())
    i0 = max(0, int((min_x - tx0) // tstep))
    i1 = min(tw - 1, int((max_x - tx0) // tstep))
    j0 = max(0, int((min_z - tz0) // tstep))
    j1 = min(tw - 1, int((max_z - tz0) // tstep))
    if i1 < i0 or j1 < j0:
        return None
    span_i = i1 - i0 + 1
    span_j = j1 - j0 + 1
    stride = max(1, int(math.sqrt(max(1, span_i * span_j) / 400.0)))
    ii = np.arange(i0, i1 + 1, stride, dtype=np.int32)
    jj = np.arange(j0, j1 + 1, stride, dtype=np.int32)
    gi, gj = np.meshgrid(ii, jj)
    px = tx0 + (gi.ravel() + 0.5) * tstep
    pz = tz0 + (gj.ravel() + 0.5) * tstep
    inside = _points_in_ring(px, pz, rings[0])
    for hole in rings[1:]:
        if len(hole) >= 3:
            inside &= ~_points_in_ring(px, pz, hole)
    if int(inside.sum()) < 6:
        return None
    vals = top_grid[gj.ravel()[inside], gi.ravel()[inside]].astype(np.float64)
    vals = vals[vals > float(base) + 15.0]
    if len(vals) < 6:
        return None
    p20, p50, p90 = np.percentile(vals, [20, 50, 90])
    return (
        round((float(p20) - float(base)) / 10.0, 2),
        round((float(p50) - float(base)) / 10.0, 2),
        round((float(p90) - float(base)) / 10.0, 2),
    )


# ── Tile reading with raw wall palette & roof pitch preservation ──
def read_tile_outlines(release_root, pin, *, target_bounds=None, include_top_tiles=False):
    """Read raw `BAY1` L0 tiles covering `target_bounds` (or all tiles), preserving raw `wall`/`trim`, lidar roof stats, and ground grids."""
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
    top_tiles = {} if include_top_tiles else None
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
        if top_tiles is not None and top_grid is not None and tstep > 0:
            top_tiles[name] = (tstep, tw, tx0, tz0, top_grid.copy())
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
                    roof_stats = _sample_roof_stats(vs_list, base, top_grid, tstep, tw, tx0, tz0)
                    wall_by_row[(bid, style, base)] = (rank, wall_u32, trim_u32, roof_stats)
                prev_fb = wall_fallback.get(bid)
                if prev_fb is None or rank < prev_fb[0]:
                    rs = wall_by_row[(bid, style, base)][3] if (bid, style, base) in wall_by_row else _sample_roof_stats(vs_list, base, top_grid, tstep, tw, tx0, tz0)
                    wall_fallback[bid] = (rank, wall_u32, trim_u32, rs)

    outlines, key_report = hc.audit(raw)
    by_id = {}
    for o in outlines:
        hit = wall_by_row.get((o["id"], o["style"], o["base"])) or wall_fallback.get(o["id"])
        o["wall"] = hit[1] if hit is not None else 0
        o["trim"] = hit[2] if hit is not None else 0
        o["roof_stats"] = hit[3] if hit is not None else None
        by_id[o["id"]] = o
    if top_tiles is not None:
        ground.top_tiles = top_tiles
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


def _dominant_polygon_front_normal(outer_ring, fronts, primary_index=0):
    """Find the dominant orthogonal axis (`mod 90°`) of the building's outer walls, aligned with `fronts[primary_index]`."""
    pts = np.asarray(outer_ring, dtype=np.float64)
    if len(pts) < 3 or not fronts:
        return None
    bins = {}
    for i in range(len(pts)):
        x0, z0 = pts[i]
        x1, z1 = pts[(i + 1) % len(pts)]
        length = math.hypot(x1 - x0, z1 - z0)
        if length < 5.0:
            continue
        ang = math.degrees(math.atan2(z1 - z0, x1 - x0)) % 90.0
        bkt = round(ang / 2.0) * 2.0 % 90.0
        prev_len, prev_sin, prev_cos = bins.get(bkt, (0.0, 0.0, 0.0))
        rad4 = math.radians(ang * 4.0)
        bins[bkt] = (prev_len + length, prev_sin + length * math.sin(rad4), prev_cos + length * math.cos(rad4))
    if not bins:
        return None
    _, sin_s, cos_s = max(bins.values(), key=lambda item: item[0])
    axis_rad = (math.atan2(sin_s, cos_s) / 4.0) % (math.pi * 0.5)
    c0, s0 = math.cos(axis_rad), math.sin(axis_rad)
    pidx = primary_index if 0 <= primary_index < len(fronts) else 0
    fnx, fnz = fronts[pidx]["normal"]
    fnorm = math.hypot(fnx, fnz) or 1.0
    fnx, fnz = fnx / fnorm, fnz / fnorm
    candidates = ((c0, s0), (-c0, -s0), (-s0, c0), (s0, -c0))
    return max(candidates, key=lambda v: v[0] * fnx + v[1] * fnz)


def _detect_side_bays_in_frame(outer_pts, corner, along, back, width_cells, depth_cells, side):
    """Detect discrete projecting bay windows on one street side directly from the building footprint polygon (#2580).

    Uses mild linear detrending on wide walls (>= 16 m) to remove survey polygon skew (`<= 2.3 deg`),
    monotone cheek descent to the local wall plane, local shoulder prominence (`>= 0.35 m`), and cheek
    bevel geometry (`square` vs `canted`) so straight slanted walls and shallow jogs stay flat while
    genuine projecting bays recover their exact position, width, projection depth, and shape.

    Returns `(bays, wall_v_cells)` where `wall_v_cells` is the median recessed wall offset relative to the
    fitted rectangle side (`< 0` means the fitted box still sits forward at bay tips).
    """
    if side not in ("front", "left", "right"):
        return [], 0.0
    c0, s0 = along
    bx, bz = back
    X, Z = corner
    p = np.asarray(outer_pts, dtype=np.float64)
    if len(p) < 3:
        return [], 0.0
    a = (p[:, 0] - X) * c0 + (p[:, 1] - Z) * s0
    o = (p[:, 0] - X) * bx + (p[:, 1] - Z) * bz
    if side == "front":
        u, v, L = a, -o, float(width_cells)
    elif side == "left":
        u, v, L = o, -a, float(depth_cells)
    elif side == "back":
        u, v, L = a, o - float(depth_cells), float(width_cells)
    else:
        u, v, L = o, a - float(width_cells), float(depth_cells)
    if L < 25.0:
        return [], 0.0

    step = 0.5  # 5 cm profile sampling
    xs = np.arange(0.5, L - 0.5, step)
    if len(xs) < 20:
        return [], 0.0
    u2, v2 = np.roll(u, -1), np.roll(v, -1)
    prof = np.full(len(xs), -1e9, dtype=np.float64)
    for a0, a1, o0, o1 in zip(u, u2, v, v2):
        if abs(a1 - a0) < 1e-6:
            continue
        t = (xs - a0) / (a1 - a0)
        m = (t >= 0.0) & (t <= 1.0)
        if m.any():
            prof[m] = np.maximum(prof[m], (o0 + t * (o1 - o0))[m])
    valid = prof > -1e8
    if int(valid.sum()) < 20:
        return [], 0.0
    top = float(prof[valid].max())
    near_mask = valid & (prof > top - 22.0)
    if int(near_mask.sum()) < 16:
        return [], 0.0

    mid_u = 0.5 * L
    left_nm = near_mask & (xs < mid_u)
    right_nm = near_mask & (xs >= mid_u)
    if L >= 160.0 and int(left_nm.sum()) >= 8 and int(right_nm.sum()) >= 8:
        v_l = float(np.percentile(prof[left_nm], 15))
        v_r = float(np.percentile(prof[right_nm], 15))
        u_l = float(np.median(xs[left_nm]))
        u_r = float(np.median(xs[right_nm]))
        slope = float(np.clip((v_r - v_l) / max(u_r - u_l, 1.0), -0.04, 0.04))
        base = v_l + slope * (xs - u_l)
        wall_v_med = float(np.median(base))
    else:
        wall_v_med = float(np.percentile(prof[near_mask], 15))
        base = np.full(len(xs), wall_v_med, dtype=np.float64)

    rel = prof - base
    out_mask = valid & (rel >= 3.5)
    bays = []
    st = None
    n = len(xs)
    for k in range(n + 1):
        flag = bool(out_mask[k]) if k < n else False
        if flag and st is None:
            st = k
        elif not flag and st is not None:
            peak_rel = float(rel[st:k].max())
            foot_thr = max(0.8, 0.10 * peak_rel)
            f0 = st
            while f0 > 0 and valid[f0 - 1] and rel[f0 - 1] > foot_thr and rel[f0 - 1] < rel[f0] - 0.02:
                f0 -= 1
            f1 = k
            while f1 < n and valid[f1] and rel[f1] > foot_thr and rel[f1] < rel[f1 - 1] - 0.02:
                f1 += 1
            touch_l = f0 <= 2
            touch_r = f1 >= n - 2
            if touch_l and touch_r:
                st = None
                continue
            l_near = rel[max(0, f0 - 30) : f0]
            l_near = l_near[l_near > -12.0]
            r_near = rel[f1 : min(n, f1 + 30)]
            r_near = r_near[r_near > -12.0]
            l_sh = float(np.median(l_near)) if len(l_near) >= 2 else None
            r_sh = float(np.median(r_near)) if len(r_near) >= 2 else None
            steps = []
            if not touch_l and l_sh is not None:
                steps.append(peak_rel - l_sh)
            if not touch_r and r_sh is not None:
                steps.append(peak_rel - r_sh)
            if not steps:
                st = None
                continue
            min_step = min(steps)
            ref_sh = max(s for s in (l_sh if not touch_l else None, r_sh if not touch_r else None) if s is not None)
            seg_full = rel[f0:f1] - ref_sh
            prom = peak_rel - ref_sh
            if prom < 3.5:
                st = None
                continue
            plateau = np.flatnonzero(seg_full >= 0.78 * prom)
            base_idx = np.flatnonzero(seg_full >= 0.12 * prom)
            if len(plateau) == 0 or len(base_idx) == 0:
                st = None
                continue
            u_lo = float(xs[f0 + base_idx[0]])
            u_hi = float(xs[f0 + base_idx[-1]])
            w_cells = u_hi - u_lo + step
            l_bevel = float(plateau[0] - base_idx[0]) * step
            r_bevel = float(base_idx[-1] - plateau[-1]) * step
            cheek_slopes = []
            bevels = []
            if not touch_l and l_sh is not None:
                cheek_slopes.append((peak_rel - l_sh) / max(l_bevel, 0.5))
                bevels.append(l_bevel)
            if not touch_r and r_sh is not None:
                cheek_slopes.append((peak_rel - r_sh) / max(r_bevel, 0.5))
                bevels.append(r_bevel)
            min_slope = min(cheek_slopes) if cheek_slopes else 0.0
            mean_bevel = sum(bevels) / len(bevels) if bevels else 0.0
            if 12.0 <= w_cells <= 55.0 and 3.5 <= min_step <= 17.5 and peak_rel <= 18.5 and min_slope >= 0.40:
                shape = "square" if (mean_bevel < 3.0 and mean_bevel / max(min_step, 1.0) < 0.35) else "canted"
                at_cells = round(js_round(0.5 * (u_lo + u_hi) * 10.0) / 10.0, 1)
                w_q = round(js_round(w_cells * 10.0) / 10.0, 1)
                out_q = round(js_round(min(max(min_step, 3.5), 18.0) * 10.0) / 10.0, 1)
                bays.append({"side": side, "shape": shape, "at": at_cells, "w": w_q, "out": out_q})
            st = None
    return bays, wall_v_med


def detect_outline_bays(outer_ring, lot):
    """Return sorted footprint-measured bay dicts across all non-seam street sides (`front`, `left`, `right`, `back`) of `lot`."""
    wing_seams = int(lot.get("wing_seams") or 0)
    bays = []
    for side in ("front", "left", "right", "back"):
        if side not in lot["streets"] or (wing_seams & SIDE_BITS[side]):
            continue
        side_bays, _ = _detect_side_bays_in_frame(
            outer_ring,
            lot["corner"],
            lot["along"],
            lot["back"],
            lot["width_cells"],
            lot["depth_cells"],
            side,
        )
        bays.extend(side_bays)
    return bays


def dominant_bay_shape(bays):
    """Return dominant bay shape (`'canted'` or `'square'`) for a non-empty list of outline bays, else `'none'`."""
    if not bays:
        return "none"
    counts = Counter(b["shape"] for b in bays)
    return "square" if counts.get("square", 0) > counts.get("canted", 0) else "canted"


def outline_bay_form_for_building(building, outline_row, *, total_floors=None):
    """Predict bay form (`'canted'`, `'square'`, or `'none'`) strictly from a building's `BAY1` footprint outline.

    Returns `None` only when `outline_row` is missing or cannot be fitted into whole-building wings.
    """
    if outline_row is None or not outline_row.get("verts"):
        return None
    floors = total_floors if total_floors is not None else (hp.estimate_floors(building) or 2)
    if int(floors) < 2:
        return "none"
    lots, _ = fit_lot_wings(building, outline_row)
    if not lots:
        return None
    rings = hc.rings_of(outline_row["verts"])
    if not rings or len(rings[0]) < 3:
        return None
    all_bays = []
    for lot in lots:
        all_bays.extend(detect_outline_bays(rings[0], lot))
    return dominant_bay_shape(all_bays)


def _fit_single_rect_in_frame(bounds, outer, area, walls, nx, nz, *, min_rectangularity, min_w_cm, min_d_cm):
    """Fit one street-aligned oriented rectangle in outward-front normal `(nx, nz)`."""
    c, s = -nz, nx
    bx, bz = -s, c  # == (-nx, -nz), strictly inward

    a_proj = outer[:, 0] * c + outer[:, 1] * s
    o_proj = outer[:, 0] * bx + outer[:, 1] * bz
    a0, a1 = float(a_proj.min()), float(a_proj.max())
    o0, o1 = float(o_proj.min()), float(o_proj.max())

    # Snap street-facing sides to the main facade wall plane instead of protruding bay-window tips (<= 12 cells),
    # keeping whole-building main walls flush with neighbouring street lines and clear of sidewalk cameras.
    def _snap_bay_protrusion(side_out_n, edge_inward_coord, outer_bound, sign_inward):
        bins = {}
        for x0, z0, x1, z1, wnx, wnz, length in walls:
            if length < 3.0 or (wnx * side_out_n[0] + wnz * side_out_n[1]) < ALIGN_COS_10DEG:
                continue
            mid_coord = edge_inward_coord(0.5 * (x0 + x1), 0.5 * (z0 + z1))
            dist = (mid_coord - outer_bound) * sign_inward
            if -0.5 <= dist <= 12.0:
                bucket = round(dist / 2.0) * 2.0
                prev_len, prev_sum = bins.get(bucket, (0.0, 0.0))
                bins[bucket] = (prev_len + length, prev_sum + dist * length)
        if not bins:
            return outer_bound
        tip_len = sum(v[0] for b, v in bins.items() if b <= 1.0)
        recessed = [(v[0], v[1] / v[0]) for b, v in bins.items() if 1.5 <= b <= 10.5]
        if recessed:
            best_len, best_dist = max(recessed, key=lambda item: item[0])
            if best_len > tip_len and best_dist <= 10.5:
                return outer_bound + sign_inward * best_dist
        return outer_bound

    o0_snapped = _snap_bay_protrusion((s, -c), lambda x, z: x * bx + z * bz, o0, 1.0)
    a0_snapped = _snap_bay_protrusion((-c, -s), lambda x, z: x * c + z * s, a0, 1.0)
    a1_snapped = _snap_bay_protrusion((c, s), lambda x, z: x * c + z * s, a1, -1.0)
    if (a1_snapped - a0_snapped) * 10.0 >= min_w_cm and (o1 - o0_snapped) * 10.0 >= min_d_cm:
        a0, a1, o0 = a0_snapped, a1_snapped, o0_snapped

    width_cells = a1 - a0
    depth_cells = o1 - o0
    if width_cells <= 0.0 or depth_cells <= 0.0:
        return None, "degenerate_polygon"

    width_cm = js_round(width_cells * 10.0)
    depth_cm = js_round(depth_cells * 10.0)
    if not (min_w_cm <= width_cm <= MAX_WIDTH_CM and min_d_cm <= depth_cm <= MAX_DEPTH_CM):
        return None, "out_of_bounds"

    rectangularity = area / (width_cells * depth_cells)
    if rectangularity < float(min_rectangularity):
        return None, "low_rectangularity"

    # Determine which of the 4 fitted rectangle sides coincide with STREET-flagged polygon walls.
    # Straight aligned segments (`dot >= STREET_SIDE_COS`) accumulate in `side_len`; short angled canted-bay
    # cheek segments (`L <= 3.5 m`, `0.60 <= dot < STREET_SIDE_COS`) lying within the side's span and band
    # accumulate in `side_cheek_len` so a 100%-street bay-fronted side (e.g. `bec31687` left, `bd3ac6d2` back)
    # is not dropped below `STREET_SIDE_MIN_SHARE` while oblique walls without >= 3 m of straight wall stay rejected.
    side_specs = (
        ("front", (s, -c), (c, s), width_cells, depth_cells),
        ("left", (-c, -s), (bx, bz), depth_cells, width_cells),
        ("right", (c, s), (bx, bz), depth_cells, width_cells),
        ("back", (-s, c), (c, s), width_cells, depth_cells),
    )
    side_len = {name: 0.0 for name in SIDES}
    side_cheek_len = {name: 0.0 for name in SIDES}
    for x0, z0, x1, z1, wnx, wnz, length in walls:
        mx, mz = 0.5 * (x0 + x1), 0.5 * (z0 + z1)
        ma = (mx * c + mz * s) - a0
        mo = (mx * bx + mz * bz) - o0
        dists = {"front": mo, "left": ma, "right": width_cells - ma, "back": depth_cells - mo}
        best_side = None
        best_dot = STREET_SIDE_COS
        for name, (onx, onz), (tx, tz), _span, perp in side_specs:
            dot = wnx * onx + wnz * onz
            band = min(25.0, max(20.0, 0.15 * perp))
            if dot >= best_dot and -12.0 <= dists[name] <= band:
                best_dot = dot
                best_side = (name, tx, tz)
        if best_side is not None:
            name, tx, tz = best_side
            side_len[name] += abs((x1 - x0) * tx + (z1 - z0) * tz)
        elif length <= 35.0:
            best_cheek = None
            best_cdot = 0.60
            for name, (onx, onz), (tx, tz), span, perp in side_specs:
                dot = wnx * onx + wnz * onz
                band = min(25.0, max(20.0, 0.15 * perp))
                along_m = ma if name in ("front", "back") else mo
                if dot >= best_cdot and -12.0 <= dists[name] <= band and -5.0 <= along_m <= span + 5.0:
                    best_cdot = dot
                    best_cheek = (name, tx, tz)
            if best_cheek is not None:
                name, tx, tz = best_cheek
                side_cheek_len[name] += abs((x1 - x0) * tx + (z1 - z0) * tz)

    if side_len["front"] < min(STREET_SIDE_MIN_CELLS, 0.35 * width_cells):
        return None, "no_front_street"

    streets = ["front"]
    for name, _out_n, _tan, span, _perp in side_specs[1:]:
        need = max(STREET_SIDE_MIN_CELLS, STREET_SIDE_MIN_SHARE * span)
        if side_len[name] >= need or (
            side_len[name] >= STREET_SIDE_MIN_CELLS and (side_len[name] + side_cheek_len[name]) >= need
        ):
            streets.append(name)

    # Secondary wall-plane snap for bay-heavy facades where bay tips exceed 50% of wall width or project > 1.05 m:
    # if a street side still sits forward at bay tips (`wall_v <= -3.5` cells) with discrete bays, pull that side
    # back to the true recessed wall plane so projecting bays terminate at the real footprint tips instead of protruding
    # past the lot into the sidewalk (#2580).
    snap_a0, snap_a1, snap_o0, snap_o1 = a0, a1, o0, o1
    cur_corner = (a0 * c + o0 * bx, a0 * s + o0 * bz)
    for name in ("front", "left", "right", "back"):
        if name not in streets:
            continue
        sbays, wv = _detect_side_bays_in_frame(outer, cur_corner, (c, s), (bx, bz), width_cells, depth_cells, name)
        if sbays and -15.0 <= wv <= -3.5:
            if name == "front":
                snap_o0 = o0 - wv
            elif name == "left":
                snap_a0 = a0 - wv
            elif name == "right":
                snap_a1 = a1 + wv
            elif name == "back":
                snap_o1 = o1 + wv
    if (snap_a0, snap_a1, snap_o0, snap_o1) != (a0, a1, o0, o1):
        nw_cells = snap_a1 - snap_a0
        nd_cells = snap_o1 - snap_o0
        nw_cm = js_round(nw_cells * 10.0)
        nd_cm = js_round(nd_cells * 10.0)
        if (
            nw_cells > 0.0
            and nd_cells > 0.0
            and min_w_cm <= nw_cm <= MAX_WIDTH_CM
            and min_d_cm <= nd_cm <= MAX_DEPTH_CM
            and (area / (nw_cells * nd_cells)) >= float(min_rectangularity)
        ):
            a0, a1, o0, o1 = snap_a0, snap_a1, snap_o0, snap_o1
            width_cells, depth_cells = nw_cells, nd_cells
            width_cm, depth_cm = nw_cm, nd_cm
            rectangularity = area / (width_cells * depth_cells)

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
            "wing_seams": 0,
            "is_secondary": False,
            "rectangularity": round(rectangularity, 4),
            "side_coverage": side_coverage,
        },
        None,
    )


def fit_lot_rect(building, outline_row, *, min_rectangularity=DEFAULT_MIN_RECTANGULARITY):
    """Fit a street-aligned oriented rectangle to a building polygon, matching `houses::record::Site::lot_lines`.

    Frame convention (`record.rs:138-150`):
        `along = (c, s)` runs along the primary street front from `corner` to `toward`.
        `back  = (-s, c)` points strictly INWARD into the building (right-hand side of `along` in `(x, z)`).
        `at(a, o) = corner + a * along + o * back` maps every outer polygon vertex into
        `a in [0, width_cells]`, `o in [0, depth_cells]`.

    Returns `(lot_dict, None)` when the building qualifies as a rectangular whole-building lot, or
    `(None, reason_str)` when skipped.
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

    pidx = hp.primary_front_index(building, fronts)
    primary_front = fronts[pidx]
    outer = np.asarray(rings[0], dtype=np.float64)
    nx, nz = _dominant_front_normal(walls, primary_front)
    lot, reason = _fit_single_rect_in_frame(
        bounds,
        outer,
        area,
        walls,
        nx,
        nz,
        min_rectangularity=min_rectangularity,
        min_w_cm=MIN_STANDALONE_WIDTH_CM,
        min_d_cm=MIN_STANDALONE_DEPTH_CM,
    )
    if lot is not None:
        lot["primary_front_index"] = pidx
        lot["front_flipped"] = pidx != 0
        return lot, None

    # Fallback: if a small angled front bay tilted the primary street normal away from the building's
    # true orthogonal side walls, try the dominant orthogonal polygon axis.
    if reason in ("low_rectangularity", "no_front_street"):
        pn = _dominant_polygon_front_normal(rings[0], fronts, primary_index=pidx)
        if pn is not None:
            alt_lot, alt_reason = _fit_single_rect_in_frame(
                bounds,
                outer,
                area,
                walls,
                pn[0],
                pn[1],
                min_rectangularity=min_rectangularity,
                min_w_cm=MIN_STANDALONE_WIDTH_CM,
                min_d_cm=MIN_STANDALONE_DEPTH_CM,
            )
            if alt_lot is not None:
                alt_lot["primary_front_index"] = pidx
                alt_lot["front_flipped"] = pidx != 0
                return alt_lot, None
            if reason == "no_front_street" and alt_reason != "no_front_street":
                reason = alt_reason
    return None, reason


def _rasterize_poly_local(rings, a0, o0, width_cells, depth_cells, c, s, step=5.0):
    """Rasterize outer ring minus interior holes in local `(a, o)` coordinates onto a `(no, na)` boolean grid."""
    bx, bz = -s, c
    na = max(1, int(math.ceil(width_cells / step)))
    no = max(1, int(math.ceil(depth_cells / step)))
    aa = a0 + (np.arange(na, dtype=np.float64) + 0.5) * step
    oo = o0 + (np.arange(no, dtype=np.float64) + 0.5) * step
    ga, go = np.meshgrid(aa, oo)
    px = (ga * c + go * bx).ravel()
    pz = (ga * s + go * bz).ravel()
    inside = _points_in_ring(px, pz, rings[0])
    for hole in rings[1:]:
        if len(hole) >= 3:
            inside &= ~_points_in_ring(px, pz, hole)
    return inside.reshape(no, na), step


def _has_deep_notch_or_hole(rings, poly, lot):
    """True when an apparently rectangular lot hides an interior courtyard hole or deep front/side lightwell."""
    if len(rings) > 1:
        outer_area = abs(
            0.5
            * sum(
                rings[0][i][0] * rings[0][(i + 1) % len(rings[0])][1]
                - rings[0][(i + 1) % len(rings[0])][0] * rings[0][i][1]
                for i in range(len(rings[0]))
            )
        )
        if outer_area - float(poly.area) >= 2000.0:
            return True
    c, s = lot["along"]
    bx, bz = lot["back"]
    cx, cz = lot["corner"]
    a0 = cx * c + cz * s
    o0 = cx * bx + cz * bz
    mask, step = _rasterize_poly_local(rings, a0, o0, lot["width_cells"], lot["depth_cells"], c, s, step=5.0)
    no, na = mask.shape
    # Check deep front lightwell notch: >= 1.5 m wide (3 cols) where >= 55% of front 70% depth is empty,
    # flanked on both left and right by >= 4.5 m (9 cols) solid wings.
    front_rows = max(4, int(round(no * 0.70)))
    if na >= 21 and front_rows >= 12:
        col_empty = (~mask[:front_rows, :]).mean(axis=0)
        run = 0
        for ia in range(na):
            if col_empty[ia] >= 0.55:
                run += 1
            else:
                if run >= 3 and (ia - run) >= 9 and (na - ia) >= 9:
                    return True
                run = 0
    return False


def _largest_rect_in_mask(mask, min_cells_short, min_cells_long):
    """Exact O(H*W) maximal 100%-filled axis-aligned rectangle in binary `mask` meeting wing size bounds."""
    no, na = mask.shape
    heights = [0] * (na + 1)
    best = (0, 0, 0, 0, 0)
    for r in range(no):
        row = mask[r]
        for c in range(na):
            heights[c] = heights[c] + 1 if row[c] else 0
        stack = []
        for c in range(na + 1):
            h = heights[c]
            start = c
            while stack and stack[-1][1] > h:
                idx, sh = stack.pop()
                sw = c - idx
                if (sw >= min_cells_short and sh >= min_cells_long) or (sw >= min_cells_long and sh >= min_cells_short):
                    area = sw * sh
                    if area > best[0]:
                        best = (area, r + 1 - sh, r + 1, idx, c)
                start = idx
            stack.append((start, h))
    return best


def _merge_intervals(spans):
    """Merge overlapping 1D `(lo, hi)` intervals into sorted disjoint ranges."""
    clean = sorted((float(lo), float(hi)) for lo, hi in spans if hi > lo)
    merged = []
    for lo, hi in clean:
        if merged and lo <= merged[-1][1] + 1e-6:
            merged[-1] = (merged[-1][0], max(merged[-1][1], hi))
        else:
            merged.append((lo, hi))
    return merged


def _open_interval_overlap(seg0, seg1, box0, box1, seam_spans):
    """Overlap of `[seg0, seg1]` with the open (non-seam-covered) portion of `[box0, box1]`."""
    lo = max(float(seg0), float(box0))
    hi = min(float(seg1), float(box1))
    if hi <= lo:
        return 0.0
    total = hi - lo
    for s0, s1 in seam_spans:
        ov = min(hi, s1) - max(lo, s0)
        if ov > 0.0:
            total -= ov
    return max(0.0, total)


def _multi_wing_front_ok(wings, walls, fronts, *, max_skew_deg=15.0, min_front_cov=0.70, primary_index=0):
    """Verify a multi-wing decomposition aligns with and covers the building's primary street front (#2580).

    1. Primary street normal must sit within `max_skew_deg` of the wings' orthogonal axes (rejecting sawtooth fits on
       slanted/trapezoidal lots so the surveyed `BAY1` + `ARC1` outline follows the true street line).
    2. At least `min_front_cov` of the primary street wall length must be covered by a side marked in `streets` on some
       wing (preventing blank party/rear walls facing the primary street).
    """
    if not wings or not fronts:
        return False
    pidx = primary_index if 0 <= primary_index < len(fronts) else 0
    f0 = fronts[pidx]
    fn = f0["normal"]
    w0 = wings[0]
    axis_cos = max(
        abs(fn[0] * w0["along"][0] + fn[1] * w0["along"][1]),
        abs(fn[0] * w0["back"][0] + fn[1] * w0["back"][1]),
    )
    if axis_cos < math.cos(math.radians(max_skew_deg)):
        return False

    wing_sides = []
    for w in wings:
        wc, ws = w["along"]
        wbx, wbz = w["back"]
        wx, wz = w["corner"]
        W, D = float(w["width_cells"]), float(w["depth_cells"])
        p00 = (wx, wz)
        p10 = (wx + W * wc, wz + W * ws)
        p01 = (wx + D * wbx, wz + D * wbz)
        p11 = (wx + W * wc + D * wbx, wz + W * ws + D * wbz)
        st = set(w["streets"])
        wing_sides.extend(
            (
                ((-wbx, -wbz), p00, p10, "front" in st),
                ((-wc, -ws), p00, p01, "left" in st),
                ((wc, ws), p10, p11, "right" in st),
                ((wbx, wbz), p01, p11, "back" in st),
            )
        )

    tot = 0.0
    cov = 0.0
    for wi in f0["walls"]:
        x0, z0, x1, z1, _nx, _nz, length = walls[wi]
        steps = max(2, int(length / 2.0))
        step_len = length / steps
        for k in range(steps):
            t = (k + 0.5) / steps
            px = x0 + t * (x1 - x0)
            pz = z0 + t * (z1 - z0)
            best = None
            for sn, a, q, is_st in wing_sides:
                if sn[0] * fn[0] + sn[1] * fn[1] < 0.70:
                    continue
                dx, dz = q[0] - a[0], q[1] - a[1]
                slen = math.hypot(dx, dz)
                if slen <= 1e-6:
                    continue
                u = ((px - a[0]) * dx + (pz - a[1]) * dz) / slen
                if not (-5.0 <= u <= slen + 5.0):
                    continue
                # Inward depth of the sample point behind the wing side plane.
                d = -((a[0] + dx * (u / slen) - px) * fn[0] + (a[1] + dz * (u / slen) - pz) * fn[1])
                if d < -30.0:
                    continue
                if best is None or d < best[0]:
                    best = (d, is_st)
            tot += step_len
            if best is not None and best[1]:
                cov += step_len
    return tot > 0.0 and (cov / tot) >= min_front_cov


def _decompose_rectilinear_wings(poly, rings, walls, bounds, nx, nz):
    """Decompose an L/U/T/courtyard/lightwell rectilinear footprint into 1..4 disjoint abutting `HSE1` wings."""
    c, s = -nz, nx
    bx, bz = -s, c
    outer = np.asarray(rings[0], dtype=np.float64)
    # Refuse genuinely non-rectilinear footprints (triangles, Flatiron wedges, round pavilions):
    # at least 72% of the outer perimeter must align within ~12° of the orthogonal frame axes.
    total_perim = 0.0
    ortho_perim = 0.0
    for i in range(len(outer)):
        dx = float(outer[(i + 1) % len(outer), 0] - outer[i, 0])
        dz = float(outer[(i + 1) % len(outer), 1] - outer[i, 1])
        seg_len = math.hypot(dx, dz)
        if seg_len < 1e-6:
            continue
        total_perim += seg_len
        dot_a = abs(dx * c + dz * s) / seg_len
        dot_o = abs(dx * bx + dz * bz) / seg_len
        if max(dot_a, dot_o) >= 0.978:
            ortho_perim += seg_len
    if total_perim <= 0.0 or (ortho_perim / total_perim) < 0.72:
        return None
    a_proj = outer[:, 0] * c + outer[:, 1] * s
    o_proj = outer[:, 0] * bx + outer[:, 1] * bz
    a0, a1 = float(a_proj.min()), float(a_proj.max())
    o0, o1 = float(o_proj.min()), float(o_proj.max())
    span_a, span_o = a1 - a0, o1 - o0
    if span_a <= 0.0 or span_o <= 0.0:
        return None

    step = 5.0  # 0.5 m raster cell
    full_mask, step = _rasterize_poly_local(rings, a0, o0, span_a, span_o, c, s, step=step)
    no, na = full_mask.shape
    rem = full_mask.copy()
    used = np.zeros_like(full_mask, dtype=bool)
    min_short = max(1, int(math.ceil((MIN_WIDTH_CM / 10.0) / step)))  # 2.8 m -> 6 cells = 3.0 m
    min_long = max(1, int(math.ceil((MIN_DEPTH_CM / 10.0) / step)))  # 4.0 m -> 8 cells = 4.0 m

    raw_boxes = []
    for _ in range(4):
        area_cells, r0, r1, c0, c1 = _largest_rect_in_mask(rem, min_short, min_long)
        if area_cells <= 0:
            break
        # Expand each edge greedily one 0.5 m strip at a time while zero sibling overlap and high polygon fill
        # (absorbs minor facade steps/bays cleanly while strictly refusing to bridge courtyards or lightwells).
        changed = True
        while changed:
            changed = False
            for dr0, dr1, dc0, dc1 in ((-1, 0, 0, 0), (0, 1, 0, 0), (0, 0, -1, 0), (0, 0, 0, 1)):
                nr0, nr1, nc0, nc1 = r0 + dr0, r1 + dr1, c0 + dc0, c1 + dc1
                if nr0 < 0 or nr1 > no or nc0 < 0 or nc1 > na:
                    continue
                if dr0 == -1:
                    strip_u, strip_f = used[nr0, nc0:nc1], full_mask[nr0, nc0:nc1]
                elif dr1 == 1:
                    strip_u, strip_f = used[r1, nc0:nc1], full_mask[r1, nc0:nc1]
                elif dc0 == -1:
                    strip_u, strip_f = used[nr0:nr1, nc0], full_mask[nr0:nr1, nc0]
                else:
                    strip_u, strip_f = used[nr0:nr1, c1], full_mask[nr0:nr1, c1]
                if bool(strip_u.any()):
                    continue
                if float(strip_f.mean()) < 0.72:
                    continue
                new_fill = float(full_mask[nr0:nr1, nc0:nc1].mean())
                if new_fill < 0.85:
                    continue
                r0, r1, c0, c1 = nr0, nr1, nc0, nc1
                changed = True
        used[r0:r1, c0:c1] = True
        rem[r0:r1, c0:c1] = False
        wa0 = a0 + c0 * step
        wa1 = min(a1, a0 + c1 * step)
        wo0 = o0 + r0 * step
        wo1 = min(o1, o0 + r1 * step)
        raw_boxes.append([wa0, wa1, wo0, wo1])

    if not raw_boxes:
        return None

    # Snap abutting wing seams within <= 6 cells (0.6 m) flush so wings connect cleanly without narrow cracks.
    for i in range(len(raw_boxes)):
        for j in range(i + 1, len(raw_boxes)):
            bi, bj = raw_boxes[i], raw_boxes[j]
            # Vertical seam along a (bi.a1 ~ bj.a0 or bj.a1 ~ bi.a0) with o-overlap >= 18 cells
            o_ov = min(bi[3], bj[3]) - max(bi[2], bj[2])
            if o_ov >= 18.0:
                if 0.0 < bj[0] - bi[1] <= 6.0:
                    mid = 0.5 * (bi[1] + bj[0])
                    bi[1] = bj[0] = mid
                elif 0.0 < bi[0] - bj[1] <= 6.0:
                    mid = 0.5 * (bj[1] + bi[0])
                    bj[1] = bi[0] = mid
            # Horizontal seam along o (bi.o1 ~ bj.o0 or bj.o1 ~ bi.o0) with a-overlap >= 18 cells
            a_ov = min(bi[1], bj[1]) - max(bi[0], bj[0])
            if a_ov >= 18.0:
                if 0.0 < bj[2] - bi[3] <= 6.0:
                    mid = 0.5 * (bi[3] + bj[2])
                    bi[3] = bj[2] = mid
                elif 0.0 < bi[2] - bj[3] <= 6.0:
                    mid = 0.5 * (bj[3] + bi[2])
                    bj[3] = bi[2] = mid

    # Evaluate coverage and excess void strictly on the raster grid.
    covered_poly = int((full_mask & used).sum())
    total_poly = max(1, int(full_mask.sum()))
    total_used = max(1, int(used.sum()))
    poly_coverage = covered_poly / total_poly
    wings_rect = covered_poly / total_used
    if len(raw_boxes) == 1:
        # Single dominant rectangular body with minor rear porch/side notches: accept only with high coverage + crisp fill.
        if poly_coverage < 0.78 or wings_rect < 0.85:
            return None
    elif poly_coverage < 0.78 or wings_rect < 0.78:
        return None

    # Build per-wing street-side and abutting-seam masks, then rotate each wing in 90° steps so its
    # longest exterior street side (or longest non-seam exterior wall for courtyard wings) is `front`.
    base_sides = (
        ("front", (s, -c), (c, s)),
        ("left", (-c, -s), (bx, bz)),
        ("right", (c, s), (bx, bz)),
        ("back", (-s, c), (c, s)),
    )
    wings = []
    for idx, (wa0, wa1, wo0, wo1) in enumerate(raw_boxes):
        w_cells = wa1 - wa0
        d_cells = wo1 - wo0
        if w_cells <= 0.0 or d_cells <= 0.0:
            continue

        # Detect abutting seam intervals in base `(c, s)` frame. Subtracting only the touching stretch keeps
        # partially-abutted sides open to the street instead of blanking an entire facade (#2580).
        raw_seams = {"front": [], "left": [], "right": [], "back": []}
        for jdx, (oa0, oa1, oo0, oo1) in enumerate(raw_boxes):
            if jdx == idx:
                continue
            a_lo, a_hi = max(wa0, oa0), min(wa1, oa1)
            o_lo, o_hi = max(wo0, oo0), min(wo1, oo1)
            if a_hi - a_lo >= 18.0:
                if abs(wo0 - oo1) <= 8.0:
                    raw_seams["front"].append((a_lo, a_hi))
                if abs(wo1 - oo0) <= 8.0:
                    raw_seams["back"].append((a_lo, a_hi))
            if o_hi - o_lo >= 18.0:
                if abs(wa0 - oa1) <= 8.0:
                    raw_seams["left"].append((o_lo, o_hi))
                if abs(wa1 - oa0) <= 8.0:
                    raw_seams["right"].append((o_lo, o_hi))

        seam_spans = {name: _merge_intervals(raw_seams[name]) for name in SIDES}
        seam_len = {name: sum(hi - lo for lo, hi in seam_spans[name]) for name in SIDES}
        spans = {"front": w_cells, "back": w_cells, "left": d_cells, "right": d_cells}
        perps = {"front": d_cells, "back": d_cells, "left": w_cells, "right": w_cells}
        open_len = {name: max(0.0, spans[name] - seam_len[name]) for name in SIDES}
        seams_base = {name: seam_len[name] >= 18.0 for name in SIDES}

        # Measure street frontage along the open (non-seam-covered) stretches of each side.
        side_len = {name: 0.0 for name in SIDES}
        for x0, z0, x1, z1, wnx, wnz, _length in walls:
            mx, mz = 0.5 * (x0 + x1), 0.5 * (z0 + z1)
            ma = mx * c + mz * s
            mo = mx * bx + mz * bz
            a_seg0, a_seg1 = sorted((x0 * c + z0 * s, x1 * c + z1 * s))
            o_seg0, o_seg1 = sorted((x0 * bx + z0 * bz, x1 * bx + z1 * bz))
            dists = {"front": mo - wo0, "back": wo1 - mo, "left": ma - wa0, "right": wa1 - ma}
            overlaps = {
                "front": _open_interval_overlap(a_seg0, a_seg1, wa0, wa1, seam_spans["front"]),
                "back": _open_interval_overlap(a_seg0, a_seg1, wa0, wa1, seam_spans["back"]),
                "left": _open_interval_overlap(o_seg0, o_seg1, wo0, wo1, seam_spans["left"]),
                "right": _open_interval_overlap(o_seg0, o_seg1, wo0, wo1, seam_spans["right"]),
            }
            best_side = None
            best_dot = STREET_SIDE_COS
            for name, (onx, onz), _tan in base_sides:
                if open_len[name] < 20.0 or overlaps[name] <= 2.0:
                    continue
                dot = wnx * onx + wnz * onz
                band = min(34.0, max(16.0, 0.18 * perps[name]))
                if dot >= best_dot and -12.0 <= dists[name] <= band:
                    best_dot = dot
                    best_side = name
            if best_side is not None:
                side_len[best_side] += overlaps[best_side]

        street_flags = {
            name: (open_len[name] >= 25.0) and side_len[name] >= min(STREET_SIDE_MIN_CELLS, 0.35 * open_len[name])
            for name in SIDES
        }
        # Only treat a side as a closed internal party seam when it does not carry an open street facade.
        closed_seam = {name: seams_base[name] and not street_flags[name] for name in SIDES}

        # Evaluate 4 right-handed 90° orientations of this wing box:
        # rot=0: front=base.front (along=+c,+s; back=-s,+c)
        # rot=1: front=base.right (along=+bx,+bz; back=-c,-s)
        # rot=2: front=base.back  (along=-c,-s; back=+s,-c)
        # rot=3: front=base.left  (along=-bx,-bz; back=+c,+s)
        rot_specs = (
            (0, (c, s), (bx, bz), (wa0, wo0), w_cells, d_cells, ("front", "left", "right", "back")),
            (1, (bx, bz), (-c, -s), (wa1, wo0), d_cells, w_cells, ("right", "front", "back", "left")),
            (2, (-c, -s), (-bx, -bz), (wa1, wo1), w_cells, d_cells, ("back", "right", "left", "front")),
            (3, (-bx, -bz), (c, s), (wa0, wo1), d_cells, w_cells, ("left", "back", "front", "right")),
        )
        best_rot = None
        for rot_id, r_along, r_back, (ca, co), rw, rd, mapping in rot_specs:
            rw_cm = js_round(rw * 10.0)
            rd_cm = js_round(rd * 10.0)
            if not (MIN_WIDTH_CM <= rw_cm <= MAX_WIDTH_CM and MIN_DEPTH_CM <= rd_cm <= MAX_DEPTH_CM):
                continue
            front_src = mapping[0]
            has_st = street_flags[front_src]
            # Prefer a street-facing front with maximal street frontage; when a wing already fronts the
            # building's primary street cleanly (`rot_id == 0`, >= 55% of open span), keep twin lightwell/courtyard
            # wings aligned to that primary street so their ground storefronts and bays match across the lot.
            keep_primary_front = 1 if (rot_id == 0 and has_st and side_len[front_src] >= 0.55 * max(open_len[front_src], 1e-6)) else 0
            score = (
                1 if has_st else 0,
                keep_primary_front,
                round(side_len[front_src], 2) if has_st else 0.0,
                0 if closed_seam[front_src] else 1,
                round(rw, 2),
                -rot_id,
            )
            if best_rot is None or score > best_rot[0]:
                best_rot = (score, r_along, r_back, ca, co, rw_cm, rd_cm, mapping)
        if best_rot is None:
            return None

        _, (rc, rs), (rbx, rbz), ca, co, rw_cm, rd_cm, mapping = best_rot
        new_streets = []
        new_seams_mask = 0
        for new_idx, src_name in enumerate(mapping):
            new_name = SIDES[new_idx]
            if closed_seam[src_name]:
                new_seams_mask |= SIDE_BITS[new_name]
            elif street_flags[src_name]:
                new_streets.append(new_name)
        new_streets_mask = sum(SIDE_BITS[name] for name in new_streets)

        raw_cx = ca * c + co * bx
        raw_cz = ca * s + co * bz
        corner = [round(js_round(raw_cx * 10.0) / 10.0, 1), round(js_round(raw_cz * 10.0) / 10.0, 1)]
        w_q = rw_cm / 10.0
        d_q = round(rd_cm / 10.0, 1)
        toward = [round(corner[0] + w_q * rc, 4), round(corner[1] + w_q * rs, 4)]
        dx, dz = toward[0] - corner[0], toward[1] - corner[1]
        w_ex = math.hypot(dx, dz)
        c_ex, s_ex = dx / w_ex, dz / w_ex

        wings.append(
            {
                "replaces": list(bounds),
                "corner": corner,
                "toward": toward,
                "depth": d_q,
                "width_cells": w_q,
                "depth_cells": d_q,
                "width_m": round(rw_cm / 100.0, 2),
                "depth_m": round(rd_cm / 100.0, 2),
                "along": (c_ex, s_ex),
                "back": (-s_ex, c_ex),
                "turn": js_round(math.atan2(s_ex, c_ex) * 1e6),
                "streets": new_streets,
                "streets_mask": new_streets_mask,
                "wing_seams": new_seams_mask,
                "is_secondary": True,
                "rectangularity": round(wings_rect, 4),
                "wing_index": idx,
                "wing_count": len(raw_boxes),
                "side_coverage": {SIDES[k]: round(side_len[mapping[k]] / max(spans[mapping[k]], 1e-6), 3) for k in range(4)},
            }
        )

    street_wings = [w for w in wings if (w["streets_mask"] & 1) != 0]
    if not wings or not street_wings:
        return None
    primary = max(street_wings, key=lambda w: (w["side_coverage"]["front"] * w["width_m"], w["width_m"] * w["depth_m"]))
    primary["is_secondary"] = False
    # Put primary wing first, then sort secondary wings deterministically by (corner_x, corner_z).
    wings.sort(key=lambda w: (0 if not w["is_secondary"] else 1, w["corner"][0], w["corner"][1]))
    for idx, w in enumerate(wings):
        w["wing_index"] = idx
        w["wing_count"] = len(wings)
    return wings


def fit_lot_wings(building, outline_row, *, min_rectangularity=DEFAULT_MIN_RECTANGULARITY, allow_multi_wing=True):
    """Fit either 1 clean oriented rectangle OR 2..4 rectilinear wings (for L/U/T/courtyard/lightwell lots)."""
    lot, reason = fit_lot_rect(building, outline_row, min_rectangularity=min_rectangularity)
    if not allow_multi_wing:
        return ([lot], None) if lot is not None else (None, reason)

    if outline_row is None:
        return None, reason
    verts = outline_row.get("verts") or ()
    bounds = tuple(int(v) for v in (outline_row.get("bounds") or building.get("bounds") or hc.bounds_of(verts)))
    rings = hc.rings_of(verts)
    if not rings or len(rings[0]) < 3:
        return ([lot], None) if lot is not None else (None, reason)
    poly = hc.polygon(verts)
    walls = hc.street_walls(verts)
    fronts = hc.fronts_of(walls)

    need_decompose = (lot is None and reason in ("low_rectangularity", "no_front_street")) or (
        lot is not None and _has_deep_notch_or_hole(rings, poly, lot)
    )
    if need_decompose and fronts:
        pidx = hp.primary_front_index(building, fronts)
        pn = _dominant_polygon_front_normal(rings[0], fronts, primary_index=pidx) or _dominant_front_normal(walls, fronts[pidx])
        wings = _decompose_rectilinear_wings(poly, rings, walls, bounds, pn[0], pn[1])
        if wings is not None and (len(wings) == 1 or _multi_wing_front_ok(wings, walls, fronts, primary_index=pidx)):
            for w in wings:
                w["primary_front_index"] = pidx
                w["front_flipped"] = pidx != 0
            return wings, None
        # Also try the primary street front normal if polygon axis didn't decompose cleanly.
        fn = _dominant_front_normal(walls, fronts[pidx])
        if abs(fn[0] * pn[0] + fn[1] * pn[1]) < 0.99:
            wings = _decompose_rectilinear_wings(poly, rings, walls, bounds, fn[0], fn[1])
            if wings is not None and (len(wings) == 1 or _multi_wing_front_ok(wings, walls, fronts, primary_index=pidx)):
                for w in wings:
                    w["primary_front_index"] = pidx
                    w["front_flipped"] = pidx != 0
                return wings, None
        if lot is None:
            return None, "multi_wing_front_uncovered" if wings is not None else reason

    if lot is not None:
        return [lot], None
    return None, reason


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

    def side_point(side, u, out_dist):
        if side == "front":
            return at(w * u, -out_dist)
        if side == "left":
            return at(-out_dist, d * u)
        if side == "right":
            return at(w + out_dist, d * u)
        return at(w * u, d + out_dist)

    out_for = {side: (float(out_cells) if side in street_set else 0.0) for side in SIDES}
    # When a recessed hillside building sits behind a raw DEM retaining ledge (`> 0.5 m` drop onto a flat/gentle
    # sidewalk `1.5..1.9 m` out), anchor that street knot to the real sidewalk elevation so ground floors and
    # garages align smoothly with the street instead of bouncing on embankment cliffs.
    sidewalk_mid = max(float(out_cells) + 10.0, 15.0)
    sidewalk_far = max(float(out_cells) + 14.0, 19.0)

    raw_sides = {}
    all_valid = []
    for side in SIDES:
        out_d = out_for[side]
        is_street = side in street_set and out_d > 0.0
        vals = []
        for k in range(KNOTS):
            u = k / (KNOTS - 1)
            px, pz = side_point(side, u, out_d)
            g = sample_ground_cells(ground_grids, px, pz)
            if is_street and g is not None:
                sx1, sz1 = side_point(side, u, sidewalk_mid)
                sx2, sz2 = side_point(side, u, sidewalk_far)
                g_mid = sample_ground_cells(ground_grids, sx1, sz1)
                g_far = sample_ground_cells(ground_grids, sx2, sz2)
                if g_mid is not None and g_far is not None:
                    # Only snap when the sidewalk outside is level/gentle (`|g_mid - g_far| <= 2.5` cells over 0.4 m)
                    # while `o = -5` sits up on a sharp retaining ledge (`g - g_far > 5.0` cells = > 0.5 m drop).
                    if abs(g_mid - g_far) <= 2.5 and (g - g_far) > 5.0:
                        g = min(g_mid, g_far)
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
def _extract_view_consensus(obs_row):
    """Extract a clean per-field consensus from non-refused Gemma 4 31B view observations (calibrated mode only).

    Prefers non-doubtful views when present; falls back to views whose only doubt is framing (`neighbour_strip` /
    `ends_not_seen`), always ignoring any field listed in a view's `occluded` array.
    """
    if not obs_row:
        return {}
    audited_doubtful = ho.load_view_audit_doubtful()
    views = []
    for front in obs_row.get("fronts") or ():
        for v in front.get("views") or ():
            obs = v.get("observation")
            if obs and not v.get("refused"):
                vname = str(v.get("name", ""))
                views.append(
                    (
                        bool(v.get("doubtful")) or vname in audited_doubtful,
                        int(front.get("front", 0)),
                        vname,
                        obs,
                        tuple(v.get("doubtful_reasons") or ()),
                    )
                )
    if not views:
        return {}
    trusted = [item for item in views if not item[0]]
    pool = trusted if trusted else views
    # Sort deterministically (primary front first, then view name).
    pool.sort(key=lambda item: (item[0], item[1], item[2]))

    def pick_mode(key, valid=None, skip_if_occluded=()):
        counts = Counter()
        for _, _, _, obs, _ in pool:
            occ = set(obs.get("occluded") or ())
            if any(tag in occ for tag in skip_if_occluded):
                continue
            val = obs.get(key)
            if val is None or (valid is not None and val not in valid):
                continue
            counts[val] += 1
        if not counts:
            return None
        return sorted(counts.items(), key=lambda kv: (-kv[1], str(kv[0])))[0][0]

    out = {}
    skin = pick_mode("skin", {"brick", "stucco", "clapboard", "slats", "concrete", "glass", "stone"})
    if skin:
        out["skin"] = skin
    bay = pick_mode("bay", {"none", "recessed", "canted", "round", "turret", "square"}, skip_if_occluded=("upper",))
    if bay:
        out["bay"] = bay
    roof = pick_mode("roofEdge", {"flat", "parapet", "cornice", "gable", "mansard", "pediment", "slab"}, skip_if_occluded=("roof",))
    if roof:
        out["roofEdge"] = "flat" if roof == "slab" else roof
    windows = pick_mode("windows", {"sash", "grouped", "ribbon", "arched", "full_height"}, skip_if_occluded=("upper",))
    if windows:
        out["windows"] = windows
    ground = pick_mode("ground", {"shop", "garage", "garage_stoop", "court", "lobby_portal", "stoop", "plain"}, skip_if_occluded=("ground",))
    if ground:
        out["ground"] = ground
    trim = pick_mode("trim", {"light", "dark", "matched", "accent"})
    if trim:
        out["trim"] = trim
    floor_vals = []
    for _, _, _, obs, _ in pool:
        occ = set(obs.get("occluded") or ())
        if "upper" in occ or "roof" in occ:
            continue
        fv = obs.get("floors")
        if isinstance(fv, int) and 1 <= fv <= 20:
            floor_vals.append(fv)
    if floor_vals:
        floor_vals.sort()
        out["floors"] = floor_vals[len(floor_vals) // 2]
    sock_counts = Counter()
    for _, _, _, obs, _ in pool:
        for s in obs.get("sockets") or ():
            sock_counts[str(s)] += 1
    out["sockets"] = sorted(s for s, cnt in sock_counts.items() if cnt >= max(1, (len(pool) + 1) // 2))
    col_vals = []
    for _, _, _, obs, _ in pool:
        occ = set(obs.get("occluded") or ())
        if "upper" in occ or "left" in occ or "right" in occ:
            continue
        centres = obs.get("centres") or ()
        if isinstance(centres, list) and 1 <= len(centres) <= 8:
            col_vals.append(len(centres))
    if col_vals:
        col_vals.sort()
        out["bay_cols"] = col_vals[len(col_vals) // 2]
    out["views_used"] = [item[2] for item in pool]
    out["obs_list"] = [(item[2], item[3], item[0], item[4]) for item in pool]
    return out


def _sample_calibrated_crop_colours(obs_consensus, view_files, trim_hint=None):
    """Sample median Lab wall/trim/base colour from rectified street-photo crops, quantizing strictly within `1..=MAX_WALL_CI`.

    Applies a center-54% horizontal core crop only when a view is soft-doubtful (e.g. `neighbour_strip`), keeping
    clean full-facade masks intact so dark brick and warm stucco sample their true primary wall body.
    """
    if not obs_consensus or not view_files:
        return None
    walls = []
    trims = []
    bases = []
    base_checked = False
    for entry in obs_consensus.get("obs_list") or ():
        vname, obs = entry[0], entry[1]
        reasons = set(entry[3]) if len(entry) > 3 else set()
        pair = view_files.get(vname)
        if pair is None:
            continue
        rect_path, mask_path = pair
        if not (rect_path.is_file() and mask_path.is_file()):
            continue
        with Image.open(rect_path) as im:
            rgb = np.asarray(im.convert("RGB"))
        with Image.open(mask_path) as im:
            msk = np.asarray(im.convert("L")) > 127
        use_mask = msk
        if "neighbour_strip" in reasons:
            xs = np.where(msk.any(0))[0]
            if len(xs) < 16:
                continue
            x0, x1 = int(xs[0]), int(xs[-1])
            # Trim 15% off each edge only when a view actually flags a neighbouring strip.
            pad = int(0.15 * (x1 - x0 + 1))
            if pad > 0:
                core_mask = msk.copy()
                core_mask[:, : x0 + pad] = False
                core_mask[:, x1 - pad + 1 :] = False
                use_mask = core_mask
        got = bt.sample_view_colours(rgb, use_mask, occluded=obs.get("occluded", ()), trim_hint=trim_hint)
        if got is None and use_mask is not msk:
            got = bt.sample_view_colours(rgb, msk, occluded=obs.get("occluded", ()), trim_hint=trim_hint)
        if got is None:
            continue
        walls.append(got["wall_lab"])
        if got.get("trim_lab") is not None:
            trims.append(got["trim_lab"])
        if got["base_checked"]:
            base_checked = True
        if got["base_lab"] is not None:
            bases.append(got["base_lab"])
    if not walls:
        return None
    wall_lab = np.median(np.stack(walls, axis=0), axis=0).astype("f4")
    # Undo midpoint rendering light shift before quantizing exposure-normalized photo Lab, strictly within
    # `1..=MAX_WALL_CI` (247) so dark red/burgundy brick (`248..255`) maps to true dark brick (`ci = 25` etc.).
    wall_ci = int(bt.match_photo_palette_index(wall_lab, max_index=MAX_WALL_CI))
    trim_ci = 0
    if trims:
        trim_lab = np.median(np.stack(trims, axis=0), axis=0).astype("f4")
        # Only emit an explicit trim colour override when trim visibly differs from the main wall body
        # and does not reflect sky-blue window glazing or tree-canopy green.
        if float(np.linalg.norm(trim_lab - wall_lab)) >= 7.0:
            cand_ci = min(max(int(bt.match_photo_palette_index(trim_lab, max_index=MAX_WALL_CI)), 1), MAX_WALL_CI)
            if cand_ci < 16:
                trim_ci = cand_ci
            else:
                thue = (cand_ci - 16) // 10
                ttone = (cand_ci - 16) % 10
                # Reject sky/glass cyan-blue-violet (hues 12..21, tone >= 1) and foliage green (hues 7..11).
                if not ((7 <= thue <= 11) or (12 <= thue <= 21 and ttone >= 1)):
                    trim_ci = cand_ci
    return {
        "wall_ci": min(max(wall_ci, 1), MAX_WALL_CI),
        "trim_ci": trim_ci,
        "has_dark_base": bool(bases),
        "base_checked": base_checked,
    }


def _load_nhoods_index(nhoods_path):
    """Load prepared SF neighbourhood polygons + EPSG:32610 -> WGS84 transformer for spatial joins."""
    from pyproj import Transformer
    from shapely.geometry import Point, shape
    from shapely.prepared import prep

    doc = json.loads(Path(nhoods_path).expanduser().read_text())
    polys = []
    for feat in doc.get("features") or ():
        props = feat.get("properties") or {}
        name = props.get("nhood") or props.get("name")
        geom = feat.get("geometry")
        if name and geom:
            polys.append((str(name), prep(shape(geom))))
    to_ll = Transformer.from_crs("EPSG:32610", "EPSG:4326", always_xy=True)
    return polys, to_ll, Point


def _lookup_nhood_for_key(key_quad, nhoods_index):
    """Map a `[x, z, w, d]` 10 cm cell key to its SF neighbourhood via `nhoods.geojson`."""
    polys, to_ll, Point = nhoods_index
    x, z, w, d = (float(v) for v in key_quad)
    easting = SF_UTM_E0 + (x + 0.5 * w) * 0.1
    northing = SF_UTM_N0 - (z + 0.5 * d) * 0.1
    lon, lat = to_ll.transform(easting, northing)
    pt = Point(lon, lat)
    for name, geom in polys:
        if geom.covers(pt):
            return name
    return None


def _trim_colour_pool(rows, core_fraction):
    """Keep the central `core_fraction` of measured Lab rows closest to the pool median, preserving empirical weights."""
    if not rows:
        return []
    frac = float(core_fraction)
    if not (0.0 < frac <= 1.0):
        raise ValueError(f"core_fraction must be in (0, 1], got {core_fraction!r}")
    labs = np.stack([r[1] for r in rows], axis=0)
    med = np.median(labs, axis=0)
    scored = sorted(rows, key=lambda r: (float(np.linalg.norm(r[1] - med)), r[2], r[0]))
    keep = max(1, round(len(scored) * frac))
    return [int(r[2]) for r in scored[:keep]]


def colour_group_for(floors, ground, use=None):
    """3-way architectural colour class separating tall/lobby blocks, low residential homes, and low commercial/civic.

    Conditioning the full-range empirical colour pool on this coarse class keeps dark/warm masonry tones on tall
    downtown/Nob Hill blocks (`floors >= 5` or `lobby_portal`) while keeping low residential streets (`garage`,
    `garage_stoop`, `stoop`, excluding non-residential industrial/commercial/civic buildings) authentically lighter
    and reducing strict LONO Lab error without median collapse (#2580).
    """
    g = (ground or "").strip().lower()
    u = (use or "").strip().lower()
    if (floors or 0) >= 5 or g == "lobby_portal":
        return "tall_lobby"
    if g in ("garage", "garage_stoop", "stoop") and u not in ("industry", "civic", "shops", "office"):
        return "res_low"
    return "other"


def load_colour_groups_from_arc1(traits_path):
    """Decode a priors-only `ARC1` trait file into `{key_hex: colour_group}` for measured colour conditioning."""
    raw = Path(traits_path).expanduser().read_bytes()
    out = {}
    for rec in bt.decode_arc1_bytes(raw):
        key_hex = hp.key_of(rec["key"])
        out[key_hex] = colour_group_for(rec.get("floors"), rec.get("ground"))
    return out


def _view_is_shaded(view):
    """True when `facade_colours.combine()` excludes `view` as shaded/ceiling/leaves."""
    sun = view.get("sun")
    return (
        (sun is not None and float(sun) < 0.5)
        or float(view.get("exposure") or 0.0) >= COLOUR_EXPOSURE_CEILING
        or float(view.get("veg") or 0.0) > COLOUR_DROPPED_MAX_VEG
    )


def _linear_rgb_to_lab_l(rgb):
    """CIELAB lightness `L*` of linear sRGB `[r, g, b]` (exact match to `facade_evidence.lab`)."""
    y = 0.2126 * float(rgb[0]) + 0.7152 * float(rgb[1]) + 0.0722 * float(rgb[2])
    fy = y ** (1.0 / 3.0) if y > 0.008856 else 7.787 * y + 16.0 / 116.0
    return float(116.0 * fy - 16.0)


def evaluate_colour_row_quality(row_lab_l, views):
    """Evaluate a measured `colours.jsonl` row against its per-panorama `views/*.jsonl.gz` records (#2580).

    Distrusts a row when either:
    1. `dropped_brighter`: a view dropped *only* for `sun < 0.5` (with clipping <= 0.2, >= 500 body pixels,
       veg <= 0.4, and exposure below the ceiling) reads > 12 L* brighter than the row's voted colour, OR
    2. `exp_ratio`: the ratio of max to min face exposure across lit voting views exceeds 1.50.
    """
    ev = [v for v in (views or ()) if isinstance(v, dict)]
    lit = [v for v in ev if not _view_is_shaded(v)]
    exps = [float(v["exposure"]) for v in lit if v.get("body") and float(v.get("exposure") or 0.0) > 0.0]
    exp_ratio = (max(exps) / min(exps)) if exps else 9.0
    dropped_only_sun = [
        v
        for v in ev
        if _view_is_shaded(v)
        and isinstance(v.get("body"), (list, tuple))
        and len(v["body"]) >= 5
        and float(v["body"][4]) <= COLOUR_DROPPED_MAX_CLIPPED
        and int(v["body"][3]) >= COLOUR_DROPPED_MIN_BODY_PX
        and float(v.get("exposure") or 0.0) < COLOUR_EXPOSURE_CEILING
        and float(v.get("veg") or 0.0) <= COLOUR_DROPPED_MAX_VEG
    ]
    hi_drop_l = max((_linear_rgb_to_lab_l(v["body"][:3]) for v in dropped_only_sun), default=None)
    dropped_dl = round(hi_drop_l - float(row_lab_l), 2) if hi_drop_l is not None else None
    reasons = []
    if dropped_dl is not None and dropped_dl > COLOUR_DROPPED_BRIGHTER_DL:
        reasons.append("dropped_brighter")
    if exp_ratio > COLOUR_MAX_EXP_RATIO:
        reasons.append("exp_ratio")
    return {
        "distrust": bool(reasons),
        "reasons": reasons,
        "exp_ratio": round(float(exp_ratio), 4),
        "dropped_brighter_dl": dropped_dl,
    }


def _colour_row_key_hex(row, src_path="<colours>"):
    """Extract `(bk, key_int, key_quad)` from a `colours.jsonl` row."""
    key_quad = row.get("key")
    if isinstance(key_quad, (list, tuple)) and len(key_quad) == 4:
        x, z, w, d = (int(v) for v in key_quad)
        key_int = hc.pack_key((x, z, x + w, z + d))
        return f"{key_int:016x}", key_int, (x, z, w, d)
    if row.get("id") is not None:
        bk = hp.key_of(row["id"])
        return bk, int(bk, 16), None
    raise ValueError(f"measured colour row in {src_path} lacks 'key' or 'id'")


def build_colour_quality_sidecar(colours_path, views_dir=None, *, min_trust=DEFAULT_MIN_COLOUR_TRUST):
    """Compute per-building quality flags from raw `colours.jsonl` + `views/*.jsonl.gz` without editing `colours.jsonl`."""
    src_path = Path(colours_path).expanduser()
    vdir = Path(views_dir).expanduser() if views_dir is not None else (src_path.parent / "views")
    if not src_path.is_file():
        raise FileNotFoundError(f"measured colours file not found: {src_path}")
    if not vdir.is_dir():
        raise FileNotFoundError(f"facade views directory not found: {vdir}")

    trusted = {}
    for raw_line in src_path.read_text().splitlines():
        line = raw_line.strip()
        if not line:
            continue
        row = json.loads(line)
        body = row.get("body")
        if not isinstance(body, dict) or int(body.get("trust") or 0) < int(min_trust):
            continue
        raw_lab = body.get("lab")
        if not isinstance(raw_lab, (list, tuple)) or len(raw_lab) != 3:
            continue
        lab = np.asarray(raw_lab, dtype="f4")
        if not np.all(np.isfinite(lab)):
            continue
        bk, _, quad = _colour_row_key_hex(row, src_path)
        trusted[bk] = (float(lab[0]), quad)

    views_by_bk = {}
    view_files = sorted(list(vdir.glob("*.jsonl.gz")) + list(vdir.glob("*.jsonl")))
    if not view_files:
        raise FileNotFoundError(f"no view files (*.jsonl.gz / *.jsonl) found in {vdir}")
    for vf in view_files:
        if vf.stat().st_size == 0:
            continue
        opener = gzip.open if vf.suffix == ".gz" else open
        with opener(vf, "rt") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                v = json.loads(line)
                q = v.get("key")
                if isinstance(q, (list, tuple)) and len(q) == 4:
                    x, z, w, d = (int(c) for c in q)
                    vbk = f"{hc.pack_key((x, z, x + w, z + d)):016x}"
                elif v.get("id") is not None:
                    vbk = hp.key_of(v["id"])
                else:
                    continue
                if vbk in trusted:
                    views_by_bk.setdefault(vbk, []).append(v)

    rows_out = {}
    reason_counts = Counter()
    distrusted = 0
    for bk in sorted(trusted):
        row_l, _ = trusted[bk]
        info = evaluate_colour_row_quality(row_l, views_by_bk.get(bk, ()))
        rows_out[bk] = info
        if info["distrust"]:
            distrusted += 1
            for r in info["reasons"]:
                reason_counts[r] += 1
    return {
        "schema": "facade-colours-quality-v1",
        "source": src_path.name,
        "min_trust": int(min_trust),
        "rules": {
            "max_exp_ratio": COLOUR_MAX_EXP_RATIO,
            "dropped_brighter_dl": COLOUR_DROPPED_BRIGHTER_DL,
            "dropped_min_body_px": COLOUR_DROPPED_MIN_BODY_PX,
            "dropped_max_clipped": COLOUR_DROPPED_MAX_CLIPPED,
            "dropped_max_veg": COLOUR_DROPPED_MAX_VEG,
            "exposure_ceiling": COLOUR_EXPOSURE_CEILING,
        },
        "trusted_rows": len(rows_out),
        "distrusted_rows": distrusted,
        "distrusted_by_reason": dict(sorted(reason_counts.items())),
        "rows": rows_out,
    }


def load_colour_quality_sidecar(quality_path):
    """Load `quality.json` sidecar flags; fail loudly if missing or malformed."""
    qpath = Path(quality_path).expanduser()
    if not qpath.is_file():
        raise FileNotFoundError(
            f"missing facade colour quality sidecar: {qpath} "
            f"(build it with `bake_houses.py --build-colour-quality --out {qpath}`)"
        )
    doc = json.loads(qpath.read_text())
    if not isinstance(doc, dict) or doc.get("schema") != "facade-colours-quality-v1" or not isinstance(doc.get("rows"), dict):
        raise ValueError(f"invalid facade colour quality sidecar schema in {qpath}")
    return {hp.key_of(k): v for k, v in doc["rows"].items() if isinstance(v, dict)}


def load_colour_audit_exclusions(exclusions_path=DEFAULT_COLOUR_AUDIT_EXCLUSIONS):
    """Load repo-tracked manual sub-60 audit exclusions (`{id_hex: reason}`); return `{}` only when `None`."""
    if exclusions_path is None:
        return {}
    epath = Path(exclusions_path).expanduser()
    if not epath.is_file():
        raise FileNotFoundError(f"missing facade colour audit exclusions file: {epath}")
    doc = json.loads(epath.read_text())
    items = doc.get("exclusions") if isinstance(doc, dict) else None
    if not isinstance(items, list):
        raise ValueError(f"invalid facade colour audit exclusions file: {epath}")
    out = {}
    for entry in items:
        if not isinstance(entry, dict) or not entry.get("id") or not entry.get("reason"):
            raise ValueError(f"malformed exclusion entry in {epath}: {entry!r}")
        out[hp.key_of(entry["id"])] = str(entry["reason"])
    return out


def load_fallback_wall_tones(tones_path=DEFAULT_FALLBACK_WALL_TONES):
    """Load repo-tracked blind eye-tone labels and fallback non-dark target weights; return `None` only when `None`."""
    if tones_path is None:
        return None
    tpath = Path(tones_path).expanduser()
    if not tpath.is_file():
        raise FileNotFoundError(f"missing fallback wall tones file: {tpath}")
    doc = json.loads(tpath.read_text())
    if not isinstance(doc, dict) or doc.get("schema") != "fallback_wall_tones_v1":
        raise ValueError(f"invalid fallback wall tones schema in {tpath}")
    raw_tones = doc.get("tones")
    if not isinstance(raw_tones, dict) or not raw_tones:
        raise ValueError(f"missing tones map in {tpath}")
    tones = {}
    for raw_ci, raw_tone in raw_tones.items():
        ci = int(raw_ci)
        tone = str(raw_tone).strip().lower()
        if not (1 <= ci <= MAX_WALL_CI) or tone not in VALID_WALL_TONES:
            raise ValueError(f"invalid tone mapping {raw_ci!r}: {raw_tone!r} in {tpath}")
        tones[ci] = tone
    raw_target = doc.get("target_non_dark_counts")
    if not isinstance(raw_target, dict):
        raise ValueError(f"missing target_non_dark_counts in {tpath}")
    target = {}
    for tone in NON_DARK_WALL_TONES:
        val = float(raw_target.get(tone, -1.0))
        if val <= 0.0:
            raise ValueError(f"target_non_dark_counts[{tone!r}] must be > 0 in {tpath}")
        target[tone] = val
    return {
        "tones": tones,
        "target_non_dark_counts": target,
        "keep_measured_dark_share": bool(doc.get("keep_measured_dark_share", True)),
        "path": str(tpath),
    }


def _reweight_fallback_pool(pool, tone_spec):
    """Re-weight a citywide fallback pool so non-dark eye-tone shares match `tone_spec` while keeping measured dark share.

    Within each eye tone (`warm`/`neutral`/`cool`/`dark`), measured relative weights between palette entries are
    preserved exactly. Fails loudly with `ValueError` if any palette byte in `pool` has no eye-tone label.
    Returns a Lab-sorted list of `(ci, weight, raw_count)` tuples summing to `1.0`.
    """
    if not pool:
        return []
    tones = tone_spec["tones"]
    target = tone_spec["target_non_dark_counts"]
    cnt = Counter(int(ci) for ci in pool)
    missing = sorted(ci for ci in cnt if ci not in tones)
    if missing:
        raise ValueError(
            f"fallback pool palette index(es) {missing} have no eye-tone label in {tone_spec['path']}"
        )
    total = float(len(pool))
    tone_counts = Counter()
    for ci, k in cnt.items():
        tone_counts[tones[ci]] += k
    p_dark = float(tone_counts["dark"]) / total
    p_nondark = 1.0 - p_dark
    present_nd = [t for t in NON_DARK_WALL_TONES if tone_counts[t] > 0]
    p_tone = {"dark": p_dark}
    if present_nd and p_nondark > 0.0:
        tgt_sum = sum(target[t] for t in present_nd)
        for t in present_nd:
            p_tone[t] = p_nondark * (target[t] / tgt_sum)
    weighted = []
    for ci in sorted(cnt.keys(), key=_palette_sort_key):
        t = tones[ci]
        w = p_tone[t] * (float(cnt[ci]) / float(tone_counts[t]))
        weighted.append((int(ci), float(w), int(cnt[ci])))
    return weighted


def load_measured_colours(
    path,
    *,
    nhoods_path=None,
    colour_traits_path=None,
    colour_groups_by_key=None,
    quality_path=None,
    exclusions_path=DEFAULT_COLOUR_AUDIT_EXCLUSIONS,
    fallback_tones_path=DEFAULT_FALLBACK_WALL_TONES,
    require_quality=True,
    min_trust=DEFAULT_MIN_COLOUR_TRUST,
    min_hood_support=DEFAULT_MIN_HOOD_COLOUR_SUPPORT,
    min_group_support=DEFAULT_MIN_GROUP_COLOUR_SUPPORT,
    core_fraction=DEFAULT_COLOUR_CORE_FRACTION,
    protected_ids=(),
    protected_hoods=DEFAULT_PROTECTED_HOODS,
):
    """Load measured facade colours (`colours.jsonl`, trust >= `min_trust`) into holdout-isolated pools.

    Raw `BAY1` tile wall bytes come overwhelmingly from a deterministic `crc32(sf16_bldgid)` hash in `bake.py`
    (98.9% of SF outlines) with the small remainder from low-elevation RGB samples in `appearance.py`; neither is
    an aerial facade survey. Instead, unobserved walls draw deterministically from real street-measured colours
    conditioned on architectural class (`tall_lobby` / `res_low` / `other`) and neighbourhood (when non-protected
    and supported by >= `min_hood_support` trusted rows), falling back to holdout-excluded citywide class/full
    pools. Any building matching `protected_ids` or `protected_hoods` (defaulting to `Noe Valley` plus reserved
    confirmation areas `Sunset/Parkside` and `Inner Richmond`) is strictly excluded from every pool.

    By default (`require_quality=True`), fails loudly unless the sibling `quality.json` sidecar computed from
    `views/*.jsonl.gz` exists and covers every trusted row, filtering out rows distrusted by `dropped_brighter`
    (> 12 L*) or `exp_ratio` (> 1.50), plus audited sub-60 rejections from `exclusions_path`.
    """
    src_path = Path(path).expanduser()
    prot_ids = {hp.key_of(v) for v in (protected_ids or ())}
    prot_hoods = {hc.HELD_OUT, *(protected_hoods or ())}

    quality_rows = None
    resolved_quality = None
    if require_quality or quality_path is not None:
        resolved_quality = Path(quality_path).expanduser() if quality_path is not None else src_path.with_name("quality.json")
        quality_rows = load_colour_quality_sidecar(resolved_quality)
    audit_exclusions = load_colour_audit_exclusions(exclusions_path)

    resolved_nhoods = None
    if nhoods_path is not None:
        resolved_nhoods = Path(nhoods_path).expanduser()
    else:
        sibling = src_path.parent / "nhoods.geojson"
        if sibling.is_file():
            resolved_nhoods = sibling
    nhoods_index = None

    groups_map = None
    if colour_groups_by_key is not None:
        groups_map = {hp.key_of(k): str(v) for k, v in colour_groups_by_key.items() if v}
    elif colour_traits_path is not None:
        groups_map = load_colour_groups_from_arc1(colour_traits_path)
    elif src_path.resolve() == DEFAULT_MEASURED_COLOURS.expanduser().resolve():
        default_traits = default_colour_traits_path()
        if default_traits is not None:
            groups_map = load_colour_groups_from_arc1(default_traits)

    by_key = {}
    hood_rows = {}
    hood_group_rows = {}
    group_rows = {}
    all_rows = []
    skipped_protected = 0
    skipped_quality = 0
    skipped_audited = 0
    for raw_line in src_path.read_text().splitlines():
        line = raw_line.strip()
        if not line:
            continue
        row = json.loads(line)
        body = row.get("body")
        if not isinstance(body, dict):
            continue
        if int(body.get("trust") or 0) < int(min_trust):
            continue
        raw_lab = body.get("lab")
        if not isinstance(raw_lab, (list, tuple)) or len(raw_lab) != 3:
            continue
        lab = np.asarray(raw_lab, dtype="f4")
        if not np.all(np.isfinite(lab)):
            continue

        bk, key_int, key_quad = _colour_row_key_hex(row, src_path)

        hood = row.get("neighbourhood")
        if hood is None:
            if key_quad is not None and resolved_nhoods is not None:
                if nhoods_index is None:
                    nhoods_index = _load_nhoods_index(resolved_nhoods)
                hood = _lookup_nhood_for_key(key_quad, nhoods_index)
            elif prot_hoods:
                raise ValueError(
                    f"cannot enforce holdout neighbourhood isolation on {src_path} without 'neighbourhood' labels or nhoods.geojson"
                )

        if bk in prot_ids or (hood is not None and hood in prot_hoods):
            skipped_protected += 1
            continue

        if quality_rows is not None:
            qentry = quality_rows.get(bk)
            if qentry is None:
                raise ValueError(f"measured colour row {bk} missing from quality sidecar {resolved_quality}")
            if qentry.get("distrust"):
                skipped_quality += 1
                continue

        if bk in audit_exclusions:
            skipped_audited += 1
            continue

        ci = int(bt.match_photo_palette_index(lab, max_index=MAX_WALL_CI))
        by_key[bk] = ci
        item = (key_int, lab, ci)
        all_rows.append(item)
        grp = groups_map.get(bk) if groups_map is not None else row.get("colour_group")
        if grp:
            group_rows.setdefault(grp, []).append(item)
        if hood:
            hood_rows.setdefault(hood, []).append(item)
            if grp:
                hood_group_rows.setdefault((hood, grp), []).append(item)

    by_hood = {
        h: _trim_colour_pool(rs, core_fraction)
        for h, rs in sorted(hood_rows.items())
        if len(rs) >= int(min_hood_support)
    }
    by_hood_group = {
        k: _trim_colour_pool(rs, core_fraction)
        for k, rs in sorted(hood_group_rows.items())
        if len(rs) >= int(min_group_support)
    }
    by_group = {
        g: _trim_colour_pool(rs, core_fraction)
        for g, rs in sorted(group_rows.items())
        if len(rs) >= int(min_group_support)
    }
    citywide = _trim_colour_pool(all_rows, core_fraction)
    tone_spec = load_fallback_wall_tones(fallback_tones_path)
    fallback_citywide = _reweight_fallback_pool(citywide, tone_spec) if tone_spec is not None else None
    fallback_by_group = (
        {g: _reweight_fallback_pool(rs, tone_spec) for g, rs in sorted(by_group.items())}
        if tone_spec is not None
        else None
    )
    return {
        "version": 3,
        "min_trust": int(min_trust),
        "min_hood_support": int(min_hood_support),
        "min_group_support": int(min_group_support),
        "core_fraction": float(core_fraction),
        "protected_hoods": sorted(prot_hoods),
        "protected_ids_sha256": ho.digest(sorted(prot_ids)),
        "source_rows_used": len(all_rows),
        "source_rows_skipped_protected": skipped_protected,
        "source_rows_skipped_quality": skipped_quality,
        "source_rows_skipped_audited": skipped_audited,
        "quality_sidecar": str(resolved_quality) if resolved_quality is not None else None,
        "fallback_wall_tones": tone_spec["path"] if tone_spec is not None else None,
        "by_key": by_key,
        "by_hood": by_hood,
        "by_hood_group": by_hood_group,
        "by_group": by_group,
        "fallback_by_group": fallback_by_group,
        "hood_support": {h: len(rs) for h, rs in sorted(hood_rows.items())},
        "hood_group_support": {f"{h}:{g}": len(rs) for (h, g), rs in sorted(hood_group_rows.items())},
        "group_support": {g: len(rs) for g, rs in sorted(group_rows.items())},
        "citywide": citywide,
        "fallback_citywide": fallback_citywide,
    }


def _validate_measured_colours_isolation(measured_colours, prot_hoods, prot_ids):
    """Ensure a preloaded `measured_colours` table strictly excluded every protected neighbourhood and building key."""
    covered_hoods = set(measured_colours.get("protected_hoods") or ())
    missing_hoods = sorted(set(prot_hoods) - covered_hoods)
    if missing_hoods:
        raise ValueError(f"measured_colours table did not exclude held-out neighbourhoods: {missing_hoods}")
    leaked_hoods = sorted(set(measured_colours.get("by_hood") or ()) & set(prot_hoods))
    if leaked_hoods:
        raise ValueError(f"measured_colours by_hood contains held-out neighbourhoods: {leaked_hoods}")
    leaked_hg = sorted({k[0] for k in (measured_colours.get("by_hood_group") or ()) if isinstance(k, tuple) and k} & set(prot_hoods))
    if leaked_hg:
        raise ValueError(f"measured_colours by_hood_group contains held-out neighbourhoods: {leaked_hg}")
    leaked_keys = sorted(set(measured_colours.get("by_key") or ()) & set(prot_ids))
    if leaked_keys:
        raise ValueError(f"measured_colours by_key contains held-out building keys: {leaked_keys[:3]}")


def _colour_allowed_for_cladding(ci, cladding):
    """True when palette byte `ci` is architecturally authentic for `cladding` (e.g. no mint-teal bare brick)."""
    ci = int(ci)
    if not (1 <= ci <= MAX_WALL_CI):
        return False
    clad = (cladding or "").strip().lower()
    if clad == "brick":
        if ci < 16:
            return True
        return ((ci - 16) // 10) in BRICK_ALLOWED_HUES
    if clad in ("concrete", "stone"):
        if ci < 16:
            return True
        hue = (ci - 16) // 10
        tone = (ci - 16) % 10
        return (tone in CONCRETE_NEUTRAL_TONES) and (hue not in CONCRETE_EXCLUDED_HUES)
    return True


def _is_weighted_pool(pool):
    return bool(pool) and isinstance(pool[0], tuple)


def _pool_support_count(pool):
    if not pool:
        return 0
    if _is_weighted_pool(pool):
        return sum(int(entry[2]) for entry in pool)
    return len(pool)


def _pool_prob_map(pool):
    if _is_weighted_pool(pool):
        tot = sum(float(w) for _, w, _ in pool)
        if tot <= 0.0:
            return {}
        out = {}
        for ci, w, _ in pool:
            out[int(ci)] = out.get(int(ci), 0.0) + float(w) / tot
        return out
    cnt = Counter(int(ci) for ci in pool)
    n = float(len(pool))
    return {ci: float(k) / n for ci, k in cnt.items()} if n > 0.0 else {}


def _filter_pool_for_cladding(pool, cladding):
    """Filter a measured palette pool (unweighted or weighted) by `cladding`; return the filtered list when non-empty."""
    if not pool:
        return []
    clad = (cladding or "").strip().lower()
    if clad not in ("brick", "concrete", "stone"):
        return list(pool)
    if _is_weighted_pool(pool):
        return [(int(ci), float(w), int(k)) for ci, w, k in pool if _colour_allowed_for_cladding(ci, clad)]
    return [int(ci) for ci in pool if _colour_allowed_for_cladding(ci, clad)]


def _palette_sort_key(ci):
    """Deterministic perceptual sort key `(L*, a*, b*, ci)` so quantile draws stay visually stable under pool edits."""
    lab = bt.engine_palette_lab()[int(ci)]
    return (round(float(lab[0]), 2), round(float(lab[1]), 2), round(float(lab[2]), 2), int(ci))


def _quantile_pick(pool, q):
    """Pick deterministically from `pool` sorted perceptually by Lab using continuous quantile `q in [0, 1)`."""
    if _is_weighted_pool(pool):
        ordered = sorted(((int(ci), float(w)) for ci, w, _ in pool), key=lambda item: _palette_sort_key(item[0]))
        tot = sum(w for _, w in ordered)
        acc = 0.0
        picked = int(ordered[-1][0])
        for ci, w in ordered:
            acc += w / tot
            if q < acc:
                picked = int(ci)
                break
        return picked
    ordered = sorted((int(ci) for ci in pool), key=_palette_sort_key)
    return int(ordered[min(len(ordered) - 1, int(q * len(ordered)))])


def _draw_from_pool_stable(raw_pool, cladding, draw_seed, min_clad, *, base_pool=None, accept_u=None, excess_u=None):
    """Draw deterministically from `raw_pool` with maximal stability across both group and cladding changes.

    1. When `base_pool` (e.g. unconditioned neighbourhood or citywide pool) is supplied, draws a group-invariant
       base colour `base_ci` by Lab-sorted quantile, then applies exact maximal coupling (`accept_u * P_base < P_target`,
       redrawing from Lab-sorted excess `max(0, P_target - P_base)` using independent `excess_u` only when rejected).
       That preserves exact `P_target` marginals while keeping every plausible colour unchanged when `colour_group`
       changes (e.g. adding `use` or flipping storeys).
    2. Keeps the resulting colour whenever it already satisfies `_colour_allowed_for_cladding`, redrawing from the
       cladding-filtered Lab-sorted subset only when disallowed.
    """
    if not raw_pool:
        return None
    q = float(int(draw_seed) & 0xFFFF_FFFF) / float(1 << 32)
    if base_pool and len(base_pool) > 0:
        base_ci = _quantile_pick(base_pool, q)
        if base_pool is raw_pool:
            group_ci = base_ci
        else:
            pb_map = _pool_prob_map(base_pool)
            pt_map = _pool_prob_map(raw_pool)
            pb = pb_map.get(base_ci, 0.0)
            pt = pt_map.get(base_ci, 0.0)
            u = q if accept_u is None else float(accept_u)
            if pt > 0.0 and u * pb < pt:
                group_ci = base_ci
            else:
                uniq = sorted(pt_map.keys(), key=_palette_sort_key)
                excess = [(ci, max(0.0, pt_map[ci] - pb_map.get(ci, 0.0))) for ci in uniq]
                tot = sum(w for _, w in excess)
                eq = q if excess_u is None else float(excess_u)
                if tot <= 1e-12:
                    group_ci = _quantile_pick(raw_pool, eq)
                else:
                    acc = 0.0
                    group_ci = int(excess[-1][0])
                    for ci, w in excess:
                        acc += w / tot
                        if eq < acc:
                            group_ci = int(ci)
                            break
    else:
        group_ci = _quantile_pick(raw_pool, q)

    if _colour_allowed_for_cladding(group_ci, cladding):
        return group_ci
    filtered = _filter_pool_for_cladding(raw_pool, cladding)
    if _pool_support_count(filtered) >= min_clad:
        return _quantile_pick(filtered, q)
    return None


def select_measured_wall_ci(
    key_int,
    neighbourhood,
    measured_colours,
    *,
    allow_direct_photo=False,
    is_protected=False,
    cladding=None,
    colour_group=None,
):
    """Select wall palette byte `wall_ci` (`0..=MAX_WALL_CI`) and source tag from a holdout-isolated measured table.

    - Direct per-building photo colour (`measured_photo`) is permitted ONLY when `allow_direct_photo=True` and
      `is_protected=False`.
    - Otherwise draws deterministically from the narrowest supported pool conditioned on neighbourhood (when
      non-protected) and 3-way architectural class (`tall_lobby` / `res_low` / `other`), coupled against the
      unconditioned base pool (`by_hood` or `citywide`) so adding or refining group/cladding fields never repaints
      a building whose existing colour is already plausible in the new group and cladding.
    """
    if not measured_colours:
        return 0, "scheme"
    bk = f"{int(key_int):016x}"
    if allow_direct_photo and not is_protected:
        direct = (measured_colours.get("by_key") or {}).get(bk)
        if direct is not None and 1 <= int(direct) <= MAX_WALL_CI:
            return int(direct), "measured_photo"
    draw_seed = deterministic_seed(int(key_int) ^ WALL_COLOUR_SEED_SALT)
    accept_u = float(deterministic_seed(int(key_int) ^ WALL_COLOUR_ACCEPT_SALT)) / float(1 << 32)
    excess_u = float(deterministic_seed(int(key_int) ^ WALL_COLOUR_EXCESS_SALT)) / float(1 << 32)
    min_clad = 3 if (cladding or "").strip().lower() in ("brick", "concrete", "stone") else 1
    city_base = measured_colours.get("citywide") or ()
    fb_city_base = measured_colours.get("fallback_citywide") or city_base
    fb_by_group = measured_colours.get("fallback_by_group") or measured_colours.get("by_group") or {}
    hood_base = None if (is_protected or not neighbourhood) else (measured_colours.get("by_hood") or {}).get(neighbourhood)
    if not is_protected and neighbourhood:
        if colour_group:
            ci = _draw_from_pool_stable(
                (measured_colours.get("by_hood_group") or {}).get((neighbourhood, colour_group)),
                cladding,
                draw_seed,
                min_clad,
                base_pool=hood_base or city_base,
                accept_u=accept_u,
                excess_u=excess_u,
            )
            if ci is not None:
                return ci, "measured_neighbourhood_group"
        ci = _draw_from_pool_stable(
            hood_base,
            cladding,
            draw_seed,
            min_clad,
            base_pool=hood_base or city_base,
            accept_u=accept_u,
            excess_u=excess_u,
        )
        if ci is not None:
            return ci, "measured_neighbourhood"
    if colour_group:
        ci = _draw_from_pool_stable(
            fb_by_group.get(colour_group),
            cladding,
            draw_seed,
            min_clad,
            base_pool=fb_city_base,
            accept_u=accept_u,
            excess_u=excess_u,
        )
        if ci is not None:
            return ci, "measured_citywide_group"
    ci = _draw_from_pool_stable(
        fb_city_base, cladding, draw_seed, 1, base_pool=fb_city_base, accept_u=accept_u, excess_u=excess_u
    )
    if ci is not None:
        return ci, "measured_citywide"
    return 0, "scheme"


def load_grammar_v2(paths, *, release=None, protected_splits=(hp.HOLDOUT,), protected_ids=(), protected_hoods=(hc.HELD_OUT,)):
    """Load calibrated Gemma 4 31B v2 grammar files with the same ironclad holdout refusal as observations."""
    prot_splits = set(protected_splits or ())
    prot_ids = {hp.key_of(v) for v in (protected_ids or ())}
    prot_hoods = set(protected_hoods or ())
    by_key = {}
    for raw_path in paths or ():
        path = Path(raw_path).expanduser()
        doc = json.loads(path.read_text())
        if release and doc.get("release") and doc["release"] != release:
            raise ValueError(f"grammar_v2 {path} release {doc['release']!r} != census release {release!r}")
        split = doc.get("split")
        if split in prot_splits:
            raise ValueError(f"refusing holdout grammar_v2 split {split!r} from {path}")
        buildings = doc.get("buildings") or {}
        for bid, row in buildings.items():
            bk = hp.key_of(bid)
            if bk in prot_ids:
                raise ValueError(f"refusing holdout building {bid} in grammar_v2 {path}")
            hood = row.get("neighbourhood") if isinstance(row, dict) else None
            if hood in prot_hoods:
                raise ValueError(f"refusing held-out neighbourhood {hood!r} in grammar_v2 {path}")
            by_key[bk] = row
    return by_key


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
    if ground_style == "lobby_portal":
        return "lobby"
    if ground_style == "plain":
        if use == "industry":
            return "garages"
        if use in ("house", "flats", "assumed_flats") and int(total_floors) < 4:
            return "stoop"
        return "lobby"
    if ground_style in ("garage", "garage_stoop"):
        return "garages"
    if ground_style == "stoop":
        return "stoop"
    # Fallback for `"inherit"` residential / mixed uses.
    if int(total_floors) >= 4:
        return "lobby"
    if use in ("shops", "mixed"):
        if not place_categories and not registered_naics:
            return "garages" if int(total_floors) == 1 else "lobby"
        if tile_shop is not False:
            return "cafe" if cafe else "grocery"
    if use in ("house", "flats", "assumed_flats"):
        return "stoop"
    return "lobby" if tile_shop is False else "grocery"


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


def street_eave_min_m_for_lot(eave_m, base_cells, foot, ground):
    """True physical eave height (m) above the lowest front-street sidewalk knot, or `None` when front knots are absent."""
    fg = (ground or {}).get("front") if isinstance(ground, dict) else None
    if eave_m is None or not fg:
        return None
    min_fg_cm = min(fg)
    if base_cells is not None and foot is not None:
        eave_abs_cells = int(base_cells) + js_round(float(eave_m) * 10.0)
        front_min_cells = float(foot) + float(min_fg_cm) / 10.0
        h_m = (eave_abs_cells - front_min_cells) / 10.0
    else:
        h_m = float(eave_m) - float(min_fg_cm) * 0.01
    return round(h_m, 3) if h_m > 0.0 else None


def street_eave_min_m_for_building(building, outline_row, ground_grids):
    """Sample a building's primary lot front knots and return `(enriched_building, street_eave_min_m)`."""
    if outline_row is None or not outline_row.get("verts"):
        return _enrich_building(building, outline_row), None
    lots, _ = fit_lot_wings(building, outline_row)
    if not lots:
        return _enrich_building(building, outline_row), None
    lot = lots[0]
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
    enriched = _enrich_building(building, outline_row, foot=foot, ground=ground)
    return enriched, enriched["facts"].get("street_eave_min_m")


def _enrich_building(building, outline_row, *, foot=None, ground=None):
    """Return a non-mutating copy of `building` enriched with tile lidar eave, front street height, and tile shopfront facts."""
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
        # Neighbor lidar-bleed guard: when a low building's perimeter EAVE vertex samples a taller adjacent
        # neighbor (`eave_m > interior roof p90 + 1.5 m`, or a flat interior roof `p50 - p20 <= 0.6 m` whose
        # perimeter eave jumps `> 1.8 m` above `p50`), trust the interior median roof grid (`p50`) instead.
        roof_stats = outline_row.get("roof_stats")
        if roof_stats is not None and facts.get("eave_m") is not None:
            p20, p50, p90 = (float(roof_stats[0]), float(roof_stats[1]), float(roof_stats[2]))
            eave_val = float(facts["eave_m"])
            flat_interior_bleed = (p50 - p20) <= 0.6 and eave_val > p50 + 1.8
            if p50 >= 2.4 and (eave_val > p90 + 1.5 or flat_interior_bleed):
                facts["eave_m"] = round(p50, 2)
                facts["storeys_measured"] = max(1, js_round(p50 / 3.3))
                facts["eave_clamped_from_roof"] = True
        if "tile_shop" not in out and "style" in outline_row and "verts" in outline_row:
            out["tile_shop"] = hc.has_tile_shop(outline_row)
    if ground is not None:
        base_cells = outline_row.get("base") if outline_row is not None else None
        street_h = street_eave_min_m_for_lot(facts.get("eave_m"), base_cells, foot, ground)
        if street_h is not None:
            facts["street_eave_min_m"] = street_h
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
    grammar_v2_row=None,
    measured_colours=None,
    is_protected=False,
    mode="priors-only",
    min_views=1,
    shared_building=None,
    top_tiles=None,
):
    """Map one fitted building lot + open data (+ calibrated observations/grammar_v2 in non-holdout mode) to an `HSE1`/`HSX1` record dict."""
    if mode not in ("priors-only", "calibrated"):
        raise ValueError(f"unknown mode {mode!r}, expected 'priors-only' or 'calibrated'")
    if mode == "priors-only" and (obs_row is not None or view_files or grammar_v2_row is not None):
        raise ValueError("priors-only mode must never receive observations, grammar_v2, or photographs")

    if shared_building is not None:
        style_name = shared_building["style_name"]
        trade_name = shared_building["trade_name"]
        hse_floors = shared_building["hse_floors"]
        total_floors = shared_building["total_floors"]
        wall_ci = shared_building["wall_ci"]
        wall_ci_source = shared_building["wall_ci_source"]
        detail_flags = shared_building["detail_flags"]
        # Streetless rear wings were not part of the blind lidar roof validation: keep them flat at the
        # primary wing's pre-lidar gutter height rather than inheriting an untested pitched roof band.
        skip_wing_lidar_roof = bool(shared_building.get("lidar_roof_applied")) and not lot.get("streets")
        roof_extra = ROOF_EXTRA_AUTO if skip_wing_lidar_roof else shared_building["roof_extra"]
        ornament = shared_building["ornament"]
        bay_cols = 0 if lot.get("is_secondary") else shared_building["bay_cols"]
        trim_ci = shared_building["trim_ci"]
        shop_bays = 0 if lot.get("is_secondary") else shared_building["shop_bays"]
        ground_pattern = "auto" if lot.get("is_secondary") else shared_building["ground_pattern"]
        side_ground = "auto" if lot.get("is_secondary") else shared_building["side_ground"]
        cladding = shared_building["cladding"]
        bay_extra = "auto" if (lot.get("is_secondary") and shared_building["bay_extra"] == "turret") else shared_building["bay_extra"]
        ornament2 = (
            shared_building["ornament2"] & (ORN2_BRACKET | ORN2_BALCONY | ORN2_DARK_SASH)
            if lot.get("is_secondary")
            else shared_building["ornament2"]
        )
        entry_style = "auto" if lot.get("is_secondary") else shared_building["entry_style"]
        win_extra = shared_building["win_extra"]
        roof_access = "auto" if lot.get("is_secondary") else shared_building.get("roof_access", "auto")
        shop_units = 0 if lot.get("is_secondary") else int(shared_building.get("shop_units") or 0)
        undrawn_grammar = list(shared_building["undrawn_grammar"])
        skipped_low_precision = list(shared_building["skipped_low_precision"])
        flat_eave_abs_cells = shared_building.get("flat_eave_abs_cells", shared_building["eave_abs_cells"])
        lidar_roof_applied = bool(shared_building.get("lidar_roof_applied"))
        eave_abs_cells = flat_eave_abs_cells if skip_wing_lidar_roof else shared_building["eave_abs_cells"]
        if eave_abs_cells is not None:
            delta_cells = eave_abs_cells - int(foot)
            eave_2dm = max(1, min(255, js_round(delta_cells / 2.0))) if delta_cells > 0 else 0
        else:
            eave_2dm = 0
        calibrated_fields = list(shared_building["calibrated_fields"])
        colour_source = shared_building["colour_source"]
        skin = shared_building["skin"]
        eave_m = shared_building["eave_m"]
        period = shared_building["period"]
        known_era = shared_building["known_era"]
    else:
        b_enriched = _enrich_building(building, outline_row, foot=foot, ground=ground)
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
        known_era = feat["era"]
        use = feat["use"]
        skin = trait_meta["skin"]
        bay_form = trait_rec["bayForm"]
        ground_style = trait_rec["ground"]
        roof_edge = trait_rec["roofEdge"]
        window_style = trait_rec["windowStyle"]
        wall_kind = int(trait_rec["wall"])
        sockets = list(trait_rec["sockets"])
        tile_shop = bt.building_has_tile_shop(b_enriched)
        calibrated_fields = list(trait_meta["calibrated_fields"])
        colour_source = trait_meta["colour_source"]

        # In calibrated (non-holdout) mode, incorporate per-view Gemma 4 31B consensus & center-crop colours
        # whenever fused traits abstained solely on single-view / framing-doubtful views.
        obs_consensus = _extract_view_consensus(obs_row) if mode == "calibrated" else {}
        g2 = (grammar_v2_row.get("consensus") or {}) if (mode == "calibrated" and isinstance(grammar_v2_row, dict)) else {}
        if obs_consensus:
            if ("skin" not in calibrated_fields or obs_consensus.get("skin") == "slats") and "skin" in obs_consensus:
                skin = obs_consensus["skin"]
                if "skin" not in calibrated_fields:
                    calibrated_fields.append("skin")
            if ("bay" not in calibrated_fields or obs_consensus.get("bay") in ("round", "turret", "recessed")) and "bay" in obs_consensus:
                bay_form = obs_consensus["bay"]
                if "bay" not in calibrated_fields:
                    calibrated_fields.append("bay")
            if ("roofEdge" not in calibrated_fields or obs_consensus.get("roofEdge") in ("pediment", "mansard")) and "roofEdge" in obs_consensus:
                roof_edge = obs_consensus["roofEdge"]
                if "roofEdge" not in calibrated_fields:
                    calibrated_fields.append("roofEdge")
            if ("windows" not in calibrated_fields or obs_consensus.get("windows") == "full_height") and "windows" in obs_consensus:
                window_style = obs_consensus["windows"]
                if "windows" not in calibrated_fields:
                    calibrated_fields.append("windows")
            if ("ground" not in calibrated_fields or obs_consensus.get("ground") in ("garage_stoop", "court")) and "ground" in obs_consensus:
                ground_style = obs_consensus["ground"]
                if "ground" not in calibrated_fields:
                    calibrated_fields.append("ground")
            if "fire_escape" in obs_consensus.get("sockets", ()) and "fire_escape" not in sockets:
                sockets.append("fire_escape")
                if "sockets" not in calibrated_fields:
                    calibrated_fields.append("sockets")

        # Compute true lidar eave height above BOTH `foot` (wire `eave_2dm`) AND front-street median grade (`street_eave_m`).
        eave_m = facts.get("eave_m")
        base_cells = outline_row.get("base") if outline_row is not None else None
        front_knots = ground.get("front") or [0]
        front_med_cm = float(np.median(front_knots))
        front_med_cells = float(foot) + front_med_cm / 10.0
        street_eave_m = None
        eave_abs_cells = None
        if eave_m is not None and base_cells is not None:
            eave_abs_cells = int(base_cells) + js_round(float(eave_m) * 10.0)
            delta_cells = eave_abs_cells - int(foot)
            eave_2dm = max(1, min(255, js_round(delta_cells / 2.0))) if delta_cells > 0 else 0
            street_eave_m = (eave_abs_cells - front_med_cells) / 10.0
        else:
            eave_2dm = 0

        # Resolve total storey count, guarded against steep-hillside backyard drop inflation (`street_eave_m`).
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

        obs_floors = obs_consensus.get("floors")
        if obs_floors is not None and "floors" not in calibrated_fields:
            # Honor VLM floor count when geometrically plausible against street eave height.
            if street_eave_m is None or (obs_floors == 1 and street_eave_m <= 7.2) or abs(obs_floors * 3.3 - street_eave_m) <= 4.2:
                total_floors = int(obs_floors)
                calibrated_fields.append("floors")

        # Universal hillside storey cap: never stack more storeys than physically fit between front pavement and lidar
        # roof. Only single-family `house` and `flats` lots use the lowest front knot (`street_eave_min_m`) so sloped
        # 2-storey hillside homes (`bbf7deb6`, `bb6fd68f`, `bc3e6ec9`) keep their downhill storey; all other uses
        # (`apartments`, `shops`, `unknown`, etc.) cap against the median front knot (`street_eave_m`) (#2580).
        cap_eave_m = b_enriched["facts"].get("street_eave_min_m") if use in ("house", "flats") else street_eave_m
        if cap_eave_m is None:
            cap_eave_m = street_eave_m
        if cap_eave_m is not None and cap_eave_m >= 1.5:
            if cap_eave_m < 5.4:
                total_floors = 1
            else:
                max_by_street = max(1, js_round(cap_eave_m / 2.75))
                if total_floors > max_by_street:
                    total_floors = max_by_street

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

        # General physics-based lidar pitched-gable detection (zero photos):
        # True pitched front gables on Victorian residential lots show a continuous vertical ramp across the
        # interior `top_grid` (`p50 - p20 >= 0.6 m` AND `p90 - p50 >= 0.8 m`), whereas flat roofs + stair
        # bulkheads have `p50 - p20 <= 0.3 m`. Anchor the vertical wall eave to the real pitched eave (`p20`)
        # rather than the ridge so the 3D triangular gable + attic window rises cleanly above the upper bays.
        roof_extra = ROOF_EXTRA_AUTO
        roof_stats = outline_row.get("roof_stats") if outline_row is not None else None
        is_lidar_gable = (
            roof_stats is not None
            and style_name == "VictorianFlat"
            and lot["width_m"] <= 12.0
            and total_floors <= 3
            and (roof_stats[1] - roof_stats[0]) >= 0.6
            and (roof_stats[2] - roof_stats[1]) >= 0.8
        )
        if is_lidar_gable or roof_edge == "gable" or g2.get("gable_roof"):
            if style_name in ("VictorianFlat", "Edwardian") and lot["width_m"] <= 13.0 and total_floors <= 3:
                roof_extra = ROOF_EXTRA_GABLE_PEAK
                if is_lidar_gable and base_cells is not None:
                    # True vertical eave sits below the lower roof slope (`p20 - 1.4 m`), clamped >= 6.8 m for 2-storey.
                    p20_m = float(roof_stats[0])
                    if total_floors >= 3 and facts.get("storeys_assessor") in (1, 2):
                        total_floors = 2
                    target_eave_m = max(6.8 if total_floors >= 2 else 3.6, p20_m - 1.4)
                    eave_abs_cells = int(base_cells) + js_round(target_eave_m * 10.0)
                    delta_cells = eave_abs_cells - int(foot)
                    eave_2dm = max(1, min(255, js_round(delta_cells / 2.0))) if delta_cells > 0 else 0
        elif roof_edge == "pediment":
            roof_extra = ROOF_EXTRA_PEDIMENT
        elif roof_edge == "mansard":
            roof_extra = ROOF_EXTRA_MANSARD

        # HSE1 byte 29 holds upper floors OVER the street storey (0 = 1-storey, 2 = 3-storey, 10 = 11-storey).
        hse_floors = max(0, min(MAX_FLOORS, total_floors - 1))

        if total_floors == 1 and ground_style == "plain":
            trade_name = "garages" if use not in ("civic", "office", "hotel") else "lobby"
        else:
            trade_name = classify_house_trade(
                ground_style=ground_style,
                place_categories=facts.get("place_categories"),
                registered_naics=facts.get("registered_naics"),
                use=use,
                total_floors=total_floors,
                tile_shop=tile_shop,
            )

        # Byte 33 (`wall_ci`): calibrated street-photo Lab colour first (`calibrated_crop` or exact `measured_photo`
        # when allowed on non-holdout buildings), else deterministic draw from measured neighbourhood/citywide pools
        # (never reading hashed `BAY1` tile wall bytes), else `0` (Rust style scheme).
        cal_ci = (wall_kind >> 8) & 0xFF
        crop_info = None
        trim_ci = 0
        if mode == "calibrated" and obs_consensus and view_files:
            crop_info = _sample_calibrated_crop_colours(obs_consensus, view_files, trim_hint=obs_consensus.get("trim"))
            if crop_info is not None:
                if cal_ci == 0 or cal_ci > MAX_WALL_CI:
                    cal_ci = crop_info["wall_ci"]
                    colour_source = "crop"
                trim_ci = int(crop_info.get("trim_ci") or 0)
                if crop_info["base_checked"]:
                    if crop_info["has_dark_base"] and "dark_base" not in sockets:
                        sockets.append("dark_base")
                    elif not crop_info["has_dark_base"] and "dark_base" in sockets:
                        sockets = [s for s in sockets if s != "dark_base"]
        if mode == "calibrated" and not is_protected and cal_ci > 0:
            wall_ci = min(cal_ci, MAX_WALL_CI)
            wall_ci_source = "calibrated_crop"
        else:
            eff_cladding = skin if (skin in CLADDING_CODES and skin != "auto") else STYLE_DEFAULT_CLADDING.get(style_name, "stucco")
            wall_ci, wall_ci_source = select_measured_wall_ci(
                hc.pack_key(lot["replaces"]),
                building.get("neighbourhood"),
                measured_colours,
                allow_direct_photo=(mode == "calibrated" and not is_protected),
                is_protected=is_protected,
                cladding=eff_cladding,
                colour_group=colour_group_for(total_floors, ground_style, use=use),
            )

        # Never emit blind dark_base on light-stucco apartments unless verified by crop/observation.
        if style_name in ("StuccoApartment", "ModernFlat") and "dark_base" in sockets and colour_source != "crop":
            sockets = [s for s in sockets if s != "dark_base"]

        # Byte 35 (`detail_flags`): bay, roof, window, fire_escape, dark_base overrides.
        detail_flags = pack_detail_flags(bay_form, roof_edge, window_style, sockets)

        # Expanded `HSX1` architectural grammar (ornament flags, explicit column/shop counts, trim colour).
        ornament = 0
        if g2.get("pilasters"):
            ornament |= ORN_PILASTERS
        if g2.get("arched_windows") or window_style == "arched":
            ornament |= ORN_ARCHED_LINTELS
        if g2.get("spandrel_panels"):
            ornament |= ORN_SPANDREL_PANELS
        if g2.get("awning") or "awning" in obs_consensus.get("sockets", ()):
            ornament |= ORN_AWNING
        if g2.get("twin_bays"):
            ornament |= ORN_TWIN_BAYS
        if g2.get("recessed_entry") or (
            mode == "calibrated"
            and style_name == "BrickCommercial"
            and period in ("to-1906", "1907-1929")
            and trade_name in ("grocery", "cafe")
            and lot["width_m"] >= 10.0
        ):
            ornament |= ORN_RECESSED_ENTRY
        if g2.get("warm_trim"):
            ornament |= ORN_WARM_TRIM
        # When VLM confirms light or warm stone trim, reject dark shadow/mullion crop samples (`trim_ci`)
        # so warm cream/buff cornices and pilasters never turn dark charcoal.
        if trim_ci > 0 and (g2.get("warm_trim") or obs_consensus.get("trim") == "light"):
            is_dark_grey = trim_ci < 16 and trim_ci >= 7
            is_dark_tone = trim_ci >= 16 and ((trim_ci - 16) % 10) in (3, 5, 6, 8, 9)
            if is_dark_grey or is_dark_tone:
                trim_ci = 0

        bay_cols = 0
        if g2.get("upper_cols"):
            bay_cols = max(0, min(8, int(g2["upper_cols"])))
        elif obs_consensus.get("bay_cols"):
            bay_cols = max(0, min(8, int(obs_consensus["bay_cols"])))
        # Guard against both impossible crowding (< 1.75 m/col) and tight-crop undercounting (> 5.2 m/col).
        if bay_cols > 0:
            if lot["width_m"] / bay_cols < 1.75:
                bay_cols = max(1, int(lot["width_m"] // 2.0))
            elif lot["width_m"] / bay_cols > 5.2:
                bay_cols = 0
        shop_bays = max(0, min(6, int(g2.get("shop_bays") or 0)))
        shop_units = 0
        if total_floors == 1 and trade_name in ("grocery", "cafe"):
            # Distinct ground-floor shop unit count for single-storey commercial fronts (#2580):
            # count trading registered NAICS (excluding real-estate/lessor 53*/65* and junk 00*),
            # and for long commercial rows (>= 20 m with >= 4 units) allow multi-tenant units capped by width/6 m.
            trading_naics = {
                str(c).strip()
                for c in (facts.get("registered_naics") or ())
                if str(c).strip() and not str(c).strip().startswith(("00", "53", "65"))
            }
            n_naics = len(trading_naics)
            raw_units = facts.get("units")
            n_units = int(raw_units) if isinstance(raw_units, (int, float)) and int(raw_units) > 0 else 0
            count = 1
            if n_naics >= 2 and lot["width_m"] >= 7.0:
                count = max(count, min(n_naics, max(2, int(lot["width_m"] // 4.5))))
            if n_units >= 4 and lot["width_m"] >= 20.0:
                u_count = min(n_units, max(2, int(lot["width_m"] // 6.0)))
                place_cats = {
                    str(p).strip().lower()
                    for p in (facts.get("place_categories") or ())
                    if str(p).strip()
                }
                if len(place_cats) >= 2:
                    u_count = min(u_count, len(place_cats))
                count = max(count, u_count)
            shop_units = max(1, min(8, count))
        elif total_floors >= 2 and trade_name in ("grocery", "cafe"):
            # Provisional multi-storey side-street retail density signal (`HSX2::shop_units`):
            # count distinct retail/food/personal-service NAICS (`44*`, `45*`, `722*`, `812*`).
            # When >= 3 distinct street-facing tenant codes exist, Rust continues side-street shop
            # glazing past the default 11.5 m stop (#2580).
            rfs_naics = {
                str(c).strip()
                for c in (facts.get("registered_naics") or ())
                if str(c).strip().startswith(("44", "45", "722", "812"))
            }
            if len(rfs_naics) >= 3:
                shop_units = min(8, len(rfs_naics))

        # ── Step 2 HSX2 carried traits + blind no-photo rules + explicit undrawn tracking ──
        obs_sockets = set(obs_consensus.get("sockets") or ())
        if obs_sockets and "sockets" not in calibrated_fields:
            calibrated_fields.append("sockets")
        skipped_low_precision = sorted(s for s in obs_sockets if s in AUDITED_LOW_PRECISION_SOCKETS)
        undrawn_grammar = []
        primary_seed = deterministic_seed(hc.pack_key(lot["replaces"]))
        has_corner = (
            "front" in lot["streets"]
            and ("left" in lot["streets"] or "right" in lot["streets"])
        )

        # 1. Ground pattern (`garage_stoop` priority #1; `court` stored & flagged undrawn).
        #    No-photo blind rule: pre-1946 residential garage lots (2+ storeys, 5.8..11.8 m wide, non-shopfront)
        #    get `garage_stoop` (classic SF raised stoop beside street-level garage).
        ground_pattern = "auto"
        if ground_style == "garage_stoop" and total_floors >= 2:
            trade_name = "garages"
            ground_pattern = "garage_stoop"
        elif ground_style == "court":
            ground_pattern = "court"
            undrawn_grammar.append("ground_court")
        elif (
            "ground" not in calibrated_fields
            and trade_name == "garages"
            and total_floors >= 2
            and use in ("house", "flats", "assumed_flats", "apartments")
            and period in ("to-1906", "1907-1929", "1930-1945")
            and style_name in ("VictorianFlat", "Edwardian", "StuccoApartment")
            and 5.8 <= lot["width_m"] <= 11.8
            and not tile_shop
        ):
            ground_pattern = "garage_stoop"

        # 2. Decoupled exterior cladding (`skin` audited at 89.4% accuracy on Gemma 4 31B;
        #    blind no-photo rule comes directly from `house_priors` `skin` prediction).
        cladding = "auto"
        if skin in CLADDING_CODES and skin != "auto" and skin != STYLE_DEFAULT_CLADDING.get(style_name):
            cladding = skin

        # 3. Bay extra (`round` 100% P / 100% R; `turret` on 2-street corners; `recessed` flagged undrawn).
        #    Blind no-photo rules:
        #    - `turret`: pre-1906 2-street Victorian/Edwardian corners >= 7x7 m, 2+ storeys (~35% cadence).
        #    - `round`: intentionally NO blind rule (2D footprints + 0.5 m lidar cannot distinguish curved bow
        #      bays from 45-deg canted upper bays without imagery, so blind bay lots stay `canted`).
        bay_extra = "auto"
        if bay_form == "round":
            bay_extra = "round"
        elif bay_form == "turret":
            if total_floors >= 2 and has_corner and lot["width_m"] >= 6.5 and lot["depth_m"] >= 6.5:
                bay_extra = "turret"
            else:
                undrawn_grammar.append("turret_non_corner")
        elif bay_form == "recessed":
            bay_extra = "recessed"
            undrawn_grammar.append("bay_recessed")
        elif (
            "bay" not in calibrated_fields
            and period == "to-1906"
            and style_name in ("VictorianFlat", "Edwardian")
            and total_floors >= 2
            and has_corner
            and lot["width_m"] >= 7.0
            and lot["depth_m"] >= 7.0
            and (primary_seed % 20) < 7
        ):
            bay_extra = "turret"

        # 4. Verified high-precision sockets into `ornament2` (`fascia` 100% P, `bracket` 100% P, `plant` 85.7% P).
        #    Deliberately DO NOT carry `railing` (55.6% P) or `blade` (50.0% P).
        ornament2 = 0
        sockets_calibrated = mode == "calibrated" and bool(obs_consensus)
        if "fascia" in obs_sockets or (
            not sockets_calibrated
            and trade_name in ("grocery", "cafe")
            and lot["width_m"] >= 6.5
        ):
            ornament2 |= ORN2_FASCIA
        if "bracket" in obs_sockets or (
            not sockets_calibrated
            and period in ("to-1906", "1907-1929")
            and roof_extra != ROOF_EXTRA_GABLE_PEAK
            and not (total_floors == 1 and trade_name in ("grocery", "cafe"))
            and (
                roof_edge == "cornice"
                or (roof_edge == "inherit" and style_name in ("Edwardian", "VictorianFlat", "BrickCommercial"))
            )
        ):
            ornament2 |= ORN2_BRACKET
        if "plant" in obs_sockets or (
            not sockets_calibrated
            and (trade_name == "stoop" or ground_pattern == "garage_stoop")
            and (primary_seed % 10) < 4
        ):
            ornament2 |= ORN2_PLANT

        # ── Step 3 HSX2 rules: richer roofs, side-street ground, balconies, entry portals, tripartite windows ──
        # 5. Blind no-photo roof rules (`Pediment` on wide pre-1930 civic halls; `Mansard`, `TileEave`, and
        #    `ShapedParapet` stay calibrated/evidence-only rather than coin-flipping on seed hashes, #2580).
        if roof_extra == ROOF_EXTRA_AUTO and "roofEdge" not in calibrated_fields and total_floors >= 2:
            if (
                period in ("to-1906", "1907-1929")
                and use == "civic"
                and style_name in ("Edwardian", "BrickCommercial", "StuccoApartment")
                and roof_edge in ("cornice", "inherit")
                and lot["width_m"] >= 12.0
            ):
                roof_extra = ROOF_EXTRA_PEDIMENT

        # 6. Side-street ground treatments (`side_ground`: `plain | windows | garages | shop`) on 2+ street corners
        #    so corner flanks stop blindly mirroring front retail or sitting blank.
        #    Three-way per-building audit on 32 readable residential corners (24 eligible) confirmed `front_flipped`
        #    is a real geometric signal (old rule 22/32 = 68.8%, 16/24 = 66.7% vs always-windows 56.2%/50.0% and
        #    seeded 40/60 E=56.2%/50.0%; #2580).
        is_residential_use = use in ("house", "flats", "apartments", "assumed_flats")
        side_ground = "auto"
        if has_corner:
            if use == "industry" or (total_floors == 1 and use == "shops" and not tile_shop):
                side_ground = "plain"
            elif lot.get("front_flipped") and trade_name in ("garages", "stoop", "lobby"):
                # Narrow residential corner lots whose entrance sits on the short end keep plain windowed long side
                # flanks rather than a secondary row of side-street garages (#2580).
                side_ground = "windows"
            elif trade_name == "lobby" and total_floors <= 3:
                side_ground = "windows"
            elif trade_name in ("garages", "stoop") and total_floors >= 2:
                side_ground = "garages"
            elif trade_name in ("grocery", "cafe") and (tile_shop or bool(facts.get("place_categories"))):
                side_ground = "shop"

        # 7. Shallow wrought-iron balconies (`ORN2_BALCONY`) only when observed/calibrated evidence confirms balconies
        #    (blind era/hash guesses invented balconies on 8/9 photographed flats without balconies).
        if g2.get("balconies") or "balcony" in obs_sockets or "balconies" in obs_sockets:
            ornament2 |= ORN2_BALCONY

        # 7b. Era/use/cladding window sash colour (`ORN2_DARK_SASH`) calibrated from readable open SF photos (#2580):
        #     pre-1980 residential ModernFlat stucco 85% light / 15% dark (incl. 1f residential bungalows);
        #     1980-on stucco 70% dark (anodized aluminum); commercial/civic/industry 1f garages & ModernFlat dark;
        #     clapboard 0% dark; brick 25% dark; non-ModernFlat stucco: pre-1946 ~15%, 1946-1979 res ~25%.
        eff_skin_sash = skin if (skin in CLADDING_CODES and skin != "auto") else STYLE_DEFAULT_CLADDING.get(style_name, "stucco")
        sash_seed = deterministic_seed(int(primary_seed) ^ 0x5A54_C010)
        want_dark_sash = False
        if (
            eff_skin_sash == "concrete"
            or (total_floors <= 1 and trade_name == "garages" and not is_residential_use)
            or (ornament & ORN_ARCHED_LINTELS)
        ):
            want_dark_sash = True
        elif eff_skin_sash == "clapboard":
            want_dark_sash = False
        elif eff_skin_sash == "brick":
            want_dark_sash = (sash_seed % 4) == 0
        elif eff_skin_sash == "stucco":
            if style_name == "ModernFlat" and not is_residential_use:
                want_dark_sash = True
            elif period == "1980-on":
                want_dark_sash = (sash_seed % 10) < 7
            elif style_name == "ModernFlat":
                want_dark_sash = (sash_seed % 20) < 3
            elif period == "1946-1979":
                if use in ("civic", "shops", "office", "industry"):
                    want_dark_sash = True
                else:
                    want_dark_sash = (sash_seed % 4) == 0
            else:
                want_dark_sash = (sash_seed % 7) == 0
        if want_dark_sash:
            ornament2 |= ORN2_DARK_SASH

        # 8. Richer entry portals (`arched_portal`, `recessed_alcove`).
        entry_style = "auto"
        if trade_name == "lobby" and (
            (ornament & ORN_ARCHED_LINTELS)
            or (
                style_name == "StuccoApartment"
                and period in ("1907-1929", "1930-1945")
                and (roof_extra in (ROOF_EXTRA_TILE_EAVE, ROOF_EXTRA_SHAPED_PARAPET) or (primary_seed % 10) < 4)
            )
        ):
            entry_style = "arched_portal"
        elif (
            trade_name == "garages"
            and ground_pattern == "auto"
            and total_floors >= 2
            and style_name in ("StuccoApartment", "ModernFlat")
            and period in ("1907-1929", "1930-1945", "1946-1979")
        ):
            entry_style = "recessed_alcove"

        # 9. Tripartite upper windows (`win_extra = "tripartite"`): pre-1930 flat-wall stucco/Edwardian buildings
        #    without arched lintels (arched-lintel civic/historic buildings keep narrow rhythmic arched sashes).
        win_extra = "auto"
        if (
            total_floors >= 2
            and bay_form in ("none", "inherit")
            and period in ("to-1906", "1907-1929")
            and (
                ("windows" in calibrated_fields and window_style == "grouped")
                or (
                    "windows" not in calibrated_fields
                    and (ornament & ORN_ARCHED_LINTELS) == 0
                    and style_name in ("StuccoApartment", "Edwardian")
                    and (primary_seed % 2) == 0
                )
            )
        ):
            win_extra = "tripartite"

        # 9b. Compact rooftop access hatch (`roof_access = "hatch"`, <= 0.5 m) for all 1-3 storey buildings
        #     (0/88 readable 1-3f SF photos show a roof stair box), keeping full 2.4 m bulkheads on 4+ storey blocks (#2580).
        roof_access = "auto"
        if 1 <= total_floors <= 3:
            roof_access = "hatch"

        # 10. Track remaining undrawn grammar values explicitly so nothing is ever dropped silently.
        #     (`roof_pediment` and `roof_mansard` are now drawn in Rust geometry as of Step 3!)
        if window_style == "full_height":
            undrawn_grammar.append("win_full_height")
        undrawn_grammar = sorted(set(undrawn_grammar))

    wing_seams = int(lot.get("wing_seams") or 0)
    if lot.get("is_secondary"):
        ornament |= ORN_SECONDARY_WING
        # Secondary rear/courtyard wings without street frontage default to residential lobby/stoop interior.
        if (lot["streets_mask"] & 1) == 0 and trade_name in ("grocery", "cafe"):
            trade_name = "lobby"

    # Footprint-measured outline bays (`HSB1`): overrides the learned guess & style defaults in BOTH directions
    # across all 5 styles when no calibrated photo bay read is active (#2580).
    outline_bays = []
    if outline_row is not None and outline_row.get("verts") and "bay" not in calibrated_fields:
        rings = hc.rings_of(outline_row["verts"])
        if rings and len(rings[0]) >= 3 and total_floors >= 2:
            outline_bays = detect_outline_bays(rings[0], lot)
        if outline_bays:
            dom_shape = dominant_bay_shape(outline_bays)
            bay_bits = BAY_OVERRIDE_BITS.get(dom_shape, 0) & 0x03
            detail_flags = (detail_flags & ~(0x03 << DETAIL_BAY_SHIFT)) | (bay_bits << DETAIL_BAY_SHIFT)
            ornament &= ~ORN_TWIN_BAYS
            # Keep blind corner turrets clear of footprint bays occupying the front-left corner.
            if bay_extra == "turret" and any(
                b["side"] in ("front", "left") and (b["at"] - 0.5 * b["w"]) < 30.0 for b in outline_bays
            ):
                bay_extra = "auto"
        else:
            bay_bits = BAY_OVERRIDE_BITS["none"] & 0x03
            detail_flags = (detail_flags & ~(0x03 << DETAIL_BAY_SHIFT)) | (bay_bits << DETAIL_BAY_SHIFT)
            ornament &= ~ORN_TWIN_BAYS
            if bay_extra in ("round", "turret"):
                bay_extra = "auto"

    # Post-1930 square bays with their own recorded year (`known_era`, never neighbourhood-imputed fallback or shared
    # parcels) are plain wall-coloured boxes in 23/24 readable SF photos (vs 6/7 trimmed <1930; #2580).
    if (
        bay_extra == "auto"
        and known_era in ("1930-1945", "1946-1979", "1980-on")
        and (
            (detail_flags >> DETAIL_BAY_SHIFT) & 0x03 == BAY_OVERRIDE_BITS["square"]
            or any(b.get("shape") == "square" for b in outline_bays)
        )
    ):
        bay_extra = "plain_square"

    # Validated post-1930 Sunset/Parkside lidar roofs (`HipBand` + v1&v2 `Hipped`, #2580).
    # Scoped strictly to Sunset/Parkside primary wings with no calibrated roofEdge override; zero effect elsewhere.
    if shared_building is None:
        flat_eave_abs_cells = eave_abs_cells
        lidar_roof_applied = False
    if (
        shared_building is None
        and not lot.get("is_secondary")
        and roof_extra == ROOF_EXTRA_AUTO
        and "roofEdge" not in calibrated_fields
        and top_tiles
        and outline_row is not None
    ):
        ok_roof, rmeta = rl.is_eligible_post1930_sunset(building)
        if ok_roof:
            rgrid = rl.sample_lot_grid(outline_row, lot, top_tiles)
            if rgrid is not None:
                raw_eave_m = rmeta["eave_m"] if rmeta["eave_m"] is not None else eave_m
                rres = rl.classify_post1930_roof(
                    rgrid,
                    est_floors=rmeta["est_floors"],
                    eave_m=raw_eave_m,
                    foot=foot,
                )
                if rres["roof_extra"] > 0:
                    lidar_roof_applied = True
                    flat_e2 = eave_2dm
                    target_e2 = int(rres.get("eave2dm") or flat_e2)
                    if flat_e2 > 0:
                        target_e2 = min(target_e2, flat_e2)
                    roof_extra, eave_2dm, _bump = rl.adjust_gutter_for_stoop(
                        rres["roof_extra"],
                        target_e2,
                        flat_e2,
                        trade=trade_name,
                        ground_pattern=ground_pattern,
                        hse_floors=hse_floors,
                        width_m=lot["width_m"],
                        front_knots=ground.get("front") or (),
                        outline_bays=outline_bays,
                    )
                    if eave_2dm > 0:
                        eave_abs_cells = int(foot) + eave_2dm * 2

    key_int = hc.pack_key(lot["replaces"])
    wing_idx = int(lot.get("wing_index") or 0)
    bid = f"{key_int:016x}" if wing_idx == 0 else f"{key_int:016x}_w{wing_idx}"
    seed = deterministic_seed(key_int) if wing_idx == 0 else deterministic_seed(key_int ^ (wing_idx * 0x9E37_79B9_7F4A_7C15))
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
        "seed": seed,
        "foot": int(foot),
        "ground": {side: [int(v) for v in ground[side]] for side in SIDES},
    }
    if roof_extra:
        record["roofExtra"] = roof_extra
    if ornament:
        record["ornament"] = ornament
    if bay_cols:
        record["bayCols"] = bay_cols
    if trim_ci:
        record["trimCi"] = trim_ci
    if wing_seams:
        record["wingSeams"] = wing_seams
    if shop_bays:
        record["shopBays"] = shop_bays
    if ground_pattern != "auto":
        record["groundPattern"] = ground_pattern
    if side_ground != "auto":
        record["sideGround"] = side_ground
    if cladding != "auto":
        record["cladding"] = cladding
    if bay_extra != "auto":
        record["bayExtra"] = bay_extra
    if ornament2:
        record["ornament2"] = ornament2
    if entry_style != "auto":
        record["entryStyle"] = entry_style
    if win_extra != "auto":
        record["winExtra"] = win_extra
    if roof_access != "auto":
        record["roofAccess"] = roof_access
    if shop_units:
        record["shopUnits"] = shop_units
    wing_count = int(lot.get("wing_count") or 1)
    if wing_count > 1:
        record["wingCount"] = wing_count
    if outline_bays:
        record["bays"] = outline_bays

    shared_out = {
        "style_name": style_name,
        "trade_name": trade_name,
        "hse_floors": hse_floors,
        "total_floors": total_floors,
        "wall_ci": wall_ci,
        "wall_ci_source": wall_ci_source,
        "detail_flags": detail_flags,
        "roof_extra": roof_extra,
        "ornament": ornament & ~ORN_SECONDARY_WING,
        "bay_cols": bay_cols,
        "trim_ci": trim_ci,
        "shop_bays": shop_bays,
        "ground_pattern": ground_pattern,
        "side_ground": side_ground,
        "cladding": cladding,
        "bay_extra": bay_extra,
        "ornament2": ornament2,
        "entry_style": entry_style,
        "win_extra": win_extra,
        "roof_access": roof_access,
        "shop_units": shop_units,
        "undrawn_grammar": undrawn_grammar,
        "skipped_low_precision": skipped_low_precision,
        "eave_abs_cells": eave_abs_cells,
        "flat_eave_abs_cells": flat_eave_abs_cells,
        "lidar_roof_applied": lidar_roof_applied,
        "calibrated_fields": calibrated_fields,
        "colour_source": colour_source,
        "skin": skin,
        "eave_m": eave_m,
        "period": period,
        "known_era": known_era,
    }
    meta = {
        "calibrated_fields": calibrated_fields,
        "colour_source": colour_source,
        "wall_ci_source": wall_ci_source,
        "skin": skin,
        "total_floors": total_floors,
        "rectangularity": lot["rectangularity"],
        "width_m": lot["width_m"],
        "depth_m": lot["depth_m"],
        "eave_m": eave_m,
        "roof_extra": roof_extra,
        "ornament": ornament,
        "ground_pattern": ground_pattern,
        "cladding": cladding,
        "bay_extra": bay_extra,
        "ornament2": ornament2,
        "undrawn_grammar": undrawn_grammar,
        "skipped_low_precision": skipped_low_precision,
        "shared": shared_out,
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


def _resolve_streets_mask(streets, *, allow_no_front=False):
    if isinstance(streets, int) and not isinstance(streets, bool):
        if not (0 <= streets <= 15 and (allow_no_front or (streets & 1) != 0)):
            raise ValueError(f"invalid streets bitmask: {streets!r}")
        return streets
    mask = 0
    for side in streets:
        if side not in SIDE_BITS:
            raise ValueError(f"unknown street side: {side!r}")
        mask |= SIDE_BITS[side]
    if not allow_no_front and (mask & 1) == 0:
        raise ValueError("streets must include 'front'")
    return mask


def _resolve_wing_seams(seams):
    if seams is None:
        return 0
    if isinstance(seams, int) and not isinstance(seams, bool):
        if not (0 <= seams <= 15):
            raise ValueError(f"invalid wingSeams bitmask: {seams!r}")
        return seams
    mask = 0
    for side in seams:
        if side not in SIDE_BITS:
            raise ValueError(f"unknown wing seam side: {side!r}")
        mask |= SIDE_BITS[side]
    return mask


def _resolve_enum_byte(val, code_map, label):
    if val is None:
        return 0
    if isinstance(val, int) and not isinstance(val, bool):
        if not (0 <= val <= 255):
            raise ValueError(f"invalid {label}: {val}")
        return val
    if isinstance(val, str):
        key = val.strip().lower()
        if key in code_map:
            return code_map[key]
    raise ValueError(f"unknown {label}: {val!r}")


def encode_hse1_bytes(records):
    """Encode house records into exact little-endian `HSE1` (+ optional trailing `HSX2` and `HSB1`) binary bytes."""
    out = bytearray(8 + len(records) * HOUSE_BYTES)
    struct.pack_into("<II", out, 0, HSE1_MAGIC, len(records))
    extras_rows = []
    bay_rows = []
    any_extras = False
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
        roof_extra = int(r.get("roofExtra", r.get("roof_extra", 0)))
        ornament = int(r.get("ornament", 0))
        bay_cols = int(r.get("bayCols", r.get("bay_cols", 0)))
        trim_ci = int(r.get("trimCi", r.get("trim_ci", 0)))
        wing_seams = _resolve_wing_seams(r.get("wingSeams", r.get("wing_seams", 0)))
        shop_bays = int(r.get("shopBays", r.get("shop_bays", 0)))
        ground_pattern = _resolve_enum_byte(r.get("groundPattern", r.get("ground_pattern")), GROUND_PATTERN_CODES, "groundPattern")
        side_ground = _resolve_enum_byte(r.get("sideGround", r.get("side_ground")), SIDE_GROUND_CODES, "sideGround")
        cladding = _resolve_enum_byte(r.get("cladding"), CLADDING_CODES, "cladding")
        bay_extra = _resolve_enum_byte(r.get("bayExtra", r.get("bay_extra")), BAY_EXTRA_CODES, "bayExtra")
        ornament2 = int(r.get("ornament2", 0))
        entry_style = _resolve_enum_byte(r.get("entryStyle", r.get("entry_style")), ENTRY_STYLE_CODES, "entryStyle")
        base_ci = int(r.get("baseCi", r.get("base_ci", 0)))
        win_extra = _resolve_enum_byte(r.get("winExtra", r.get("win_extra")), WIN_EXTRA_CODES, "winExtra")
        roof_access = _resolve_enum_byte(r.get("roofAccess", r.get("roof_access")), ROOF_ACCESS_CODES, "roofAccess")
        shop_units = int(r.get("shopUnits", r.get("shop_units", 0)))
        if not (
            0 <= roof_extra <= 255
            and 0 <= ornament <= 255
            and 0 <= bay_cols <= 255
            and 0 <= trim_ci <= MAX_WALL_CI
            and 0 <= wing_seams <= 15
            and 0 <= shop_bays <= 255
            and 0 <= ornament2 <= 255
            and 0 <= base_ci <= MAX_WALL_CI
            and 0 <= roof_access <= 2
            and 0 <= shop_units <= 8
        ):
            raise ValueError(f"{r.get('id')}: invalid HSX2 extras")
        if (
            roof_extra
            or ornament
            or bay_cols
            or trim_ci
            or wing_seams
            or shop_bays
            or ground_pattern
            or side_ground
            or cladding
            or bay_extra
            or ornament2
            or entry_style
            or base_ci
            or win_extra
            or roof_access
            or shop_units
        ):
            any_extras = True
        extras_rows.append(
            (
                roof_extra,
                ornament,
                bay_cols,
                trim_ci,
                wing_seams,
                shop_bays,
                ground_pattern,
                side_ground,
                cladding,
                bay_extra,
                ornament2,
                entry_style,
                base_ci,
                win_extra,
                roof_access,
                shop_units,
            )
        )

        streets_mask = _resolve_streets_mask(r["streets"], allow_no_front=bool(ornament & ORN_SECONDARY_WING))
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
        for b in r.get("bays") or ():
            side_raw = b.get("side")
            side_idx = side_raw if isinstance(side_raw, int) and not isinstance(side_raw, bool) else SIDES.index(str(side_raw).lower())
            shape_raw = b.get("shape")
            shape_idx = shape_raw if isinstance(shape_raw, int) and not isinstance(shape_raw, bool) else BAY_SHAPE_CODES[str(shape_raw).lower()]
            at_cm = js_round(float(b["at"]) * 10.0)
            w_cm = js_round(float(b["w"]) * 10.0)
            out_cm = js_round(float(b["out"]) * 10.0)
            if not (0 <= side_idx <= 3 and 0 <= shape_idx <= 2 and 0 <= at_cm <= 8000 and 80 <= w_cm <= 600 and 30 <= out_cm <= 200):
                raise ValueError(f"{r.get('id')}: invalid HSB1 bay spec {b!r}")
            bay_rows.append((i, side_idx, shape_idx, at_cm, w_cm, out_cm))
    parts = [out]
    if any_extras:
        hsx = bytearray(8 + len(records) * HOUSE_EXTRAS_BYTES)
        struct.pack_into("<II", hsx, 0, HSX2_MAGIC, len(records))
        for i, row in enumerate(extras_rows):
            struct.pack_into("<16B", hsx, 8 + i * HOUSE_EXTRAS_BYTES, *row)
        parts.append(hsx)
    if bay_rows:
        hsb = bytearray(8 + len(bay_rows) * HOUSE_BAY_BYTES)
        struct.pack_into("<II", hsb, 0, HSB1_MAGIC, len(bay_rows))
        for k, row in enumerate(bay_rows):
            struct.pack_into("<IBBHHH", hsb, 8 + k * HOUSE_BAY_BYTES, *row)
        parts.append(hsb)
    return b"".join(bytes(p) for p in parts)


def decode_hse1_bytes(raw):
    """Decode validated little-endian `HSE1` (+ optional trailing `HSX2`/`HSX1` and `HSB1`) binary bytes back into record field dicts."""
    buf = memoryview(raw)
    if len(buf) < 8:
        raise ValueError("HSE1 buffer truncated")
    magic, count = struct.unpack_from("<II", buf, 0)
    if magic != HSE1_MAGIC:
        raise ValueError(f"invalid HSE1 magic: 0x{magic:08x}")
    pos = 8 + count * HOUSE_BYTES
    if len(buf) < pos:
        raise ValueError(f"HSE1 length mismatch: expected at least {pos}, got {len(buf)}")
    extras_rows = None
    bays_by_house = {}
    while pos < len(buf):
        if pos + 8 > len(buf):
            raise ValueError(f"truncated trailing HSE1 section at offset {pos}")
        tmagic, tcount = struct.unpack_from("<II", buf, pos)
        if tmagic == HSX2_MAGIC and extras_rows is None:
            end = pos + 8 + tcount * HOUSE_EXTRAS_BYTES
            if tcount != count or end > len(buf):
                raise ValueError(f"invalid HSX2 header/length: count={tcount} (expected {count}), end={end}, len={len(buf)}")
            extras_rows = [struct.unpack_from("<16B", buf, pos + 8 + i * HOUSE_EXTRAS_BYTES) for i in range(count)]
            pos = end
        elif tmagic == HSX1_MAGIC and extras_rows is None:
            end = pos + 8 + tcount * HSX1_BYTES
            if tcount != count or end > len(buf):
                raise ValueError(f"invalid HSX1 header/length: count={tcount} (expected {count}), end={end}, len={len(buf)}")
            extras_rows = []
            for i in range(count):
                r1 = struct.unpack_from("<8B", buf, pos + 8 + i * HSX1_BYTES)
                if r1[6] != 0 or r1[7] != 0:
                    raise ValueError(f"non-zero reserved bytes in legacy HSX1 at index {i}")
                extras_rows.append((*r1[:6], 0, 0, 0, 0, 0, 0, 0, 0, 0, 0))
            pos = end
        elif tmagic == HSB1_MAGIC and not bays_by_house:
            end = pos + 8 + tcount * HOUSE_BAY_BYTES
            if end > len(buf):
                raise ValueError(f"invalid HSB1 length: count={tcount}, end={end}, len={len(buf)}")
            for k in range(tcount):
                hidx, sidx, shidx, at_cm, w_cm, out_cm = struct.unpack_from("<IBBHHH", buf, pos + 8 + k * HOUSE_BAY_BYTES)
                if not (hidx < count and sidx <= 3 and shidx <= 2 and at_cm <= 8000 and 80 <= w_cm <= 600 and 30 <= out_cm <= 200):
                    raise ValueError(f"invalid HSB1 bay record at index {k}")
                bays_by_house.setdefault(hidx, []).append(
                    {
                        "side": SIDES[sidx],
                        "shape": BAY_SHAPES[shidx],
                        "at": round(at_cm / 10.0, 1),
                        "w": round(w_cm / 10.0, 1),
                        "out": round(out_cm / 10.0, 1),
                    }
                )
            pos = end
        else:
            raise ValueError(f"invalid trailing HSE1 section magic=0x{tmagic:08x} at offset {pos}")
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
        ex = extras_rows[i] if extras_rows is not None else (0,) * 16
        allow_no_front = bool(ex[1] & ORN_SECONDARY_WING)
        if not (
            MIN_WIDTH_CM <= width_cm <= MAX_WIDTH_CM
            and MIN_DEPTH_CM <= depth_cm <= MAX_DEPTH_CM
            and 0 <= style_code < len(STYLES)
            and 0 <= floors <= MAX_FLOORS
            and (allow_no_front or (streets_mask & 1) != 0)
            and streets_mask <= 15
            and 0 <= trade_code < len(TRADES)
            and 0 <= wall_ci <= MAX_WALL_CI
            and ex[3] <= MAX_WALL_CI
            and ex[4] <= 15
            and ex[12] <= MAX_WALL_CI
            and ex[14] <= 2
            and ex[15] <= 8
        ):
            raise ValueError(f"invalid HSE1 record at index {i}")
        knots = struct.unpack_from(f"<{4 * KNOTS}h", buf, at + 40)
        if any(not (GROUND_MIN_CM <= v <= GROUND_MAX_CM) for v in knots):
            raise ValueError(f"out-of-range HSE1 ground knot at index {i}")
        ground = {side: list(knots[j * KNOTS : (j + 1) * KNOTS]) for j, side in enumerate(SIDES)}
        item = {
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
        if extras_rows is not None:
            item["roofExtra"] = ex[0]
            item["ornament"] = ex[1]
            item["bayCols"] = ex[2]
            item["trimCi"] = ex[3]
            item["wingSeams"] = ex[4]
            item["shopBays"] = ex[5]
            item["groundPattern"] = ex[6]
            item["sideGround"] = ex[7]
            item["cladding"] = ex[8]
            item["bayExtra"] = ex[9]
            item["ornament2"] = ex[10]
            item["entryStyle"] = ex[11]
            item["baseCi"] = ex[12]
            item["winExtra"] = ex[13]
            item["roofAccess"] = ex[14]
            if ex[15]:
                item["shopUnits"] = ex[15]
        if i in bays_by_house:
            item["bays"] = bays_by_house[i]
        out.append(item)
    return out


_WING_SUFFIX_RE = re.compile(r"_w(\d+)$")


def base_house_id(rec_id):
    """Strip any `_w<N>` multi-wing suffix to return the base 16-hex building ID."""
    return _WING_SUFFIX_RE.sub("", str(rec_id))


def _load_pack_records(pack_or_path):
    if isinstance(pack_or_path, (str, Path)):
        raw = json.loads(Path(pack_or_path).expanduser().read_text())
        return raw["houses"] if isinstance(raw, dict) and "houses" in raw else raw
    return list(pack_or_path)


def validate_pack_completeness(records, source_packs=None):
    """Verify no multi-wing building lost sibling parts (`_w1`, `_w2`, ...).

    Checks internal wing consistency (`wingCount`, `wingSeams`, `ORN_SECONDARY_WING`, contiguous `_wN` indices)
    AND, when `source_packs` is given, compares every building's wing IDs directly against the source bake(s)
    so even multi-wing buildings without `wingSeams` or `wingCount` fail loudly if any wing is dropped.
    """
    by_key = {}
    for r in records:
        by_key.setdefault(hc.pack_key(r["replaces"]), []).append(r)

    for k, group in by_key.items():
        label = base_house_id(group[0].get("id") or f"{k:016x}")
        declared = set()
        multi_signal = False
        indices = []
        for r in group:
            wc = r.get("wingCount", r.get("wing_count"))
            if wc is not None:
                wc_i = int(wc)
                if wc_i < 1:
                    raise ValueError(f"{r.get('id')}: invalid wingCount {wc}")
                declared.add(wc_i)
                if wc_i > 1:
                    multi_signal = True
            seams = _resolve_wing_seams(r.get("wingSeams", r.get("wing_seams", 0)))
            orn = int(r.get("ornament", 0))
            if seams != 0 or (orn & ORN_SECONDARY_WING) != 0:
                multi_signal = True
            m = _WING_SUFFIX_RE.search(str(r.get("id", "")))
            indices.append(int(m.group(1)) if m else 0)
        if len(declared) > 1:
            raise ValueError(f"{label}: inconsistent wingCount values across sibling wings: {sorted(declared)}")
        if len(declared) == 1:
            want_n = next(iter(declared))
            if len(group) != want_n:
                raise ValueError(
                    f"{label}: incomplete multi-wing building (expected {want_n} wings, found {len(group)}: "
                    f"{[r.get('id') for r in group]})"
                )
        if multi_signal and len(group) < 2:
            raise ValueError(f"{label}: incomplete multi-wing building (only 1 wing present with multi-wing flag)")
        if any(idx > 0 for idx in indices):
            s_idx = sorted(indices)
            if s_idx != list(range(len(s_idx))):
                raise ValueError(
                    f"{label}: non-contiguous or missing wing index (have {s_idx} for {[r.get('id') for r in group]})"
                )

    if source_packs is not None:
        src_by_key = {}
        for sp in source_packs:
            for r in _load_pack_records(sp):
                src_by_key.setdefault(hc.pack_key(r["replaces"]), set()).add(str(r["id"]))
        for k, group in by_key.items():
            want_ids = src_by_key.get(k)
            if not want_ids:
                continue
            have_ids = {str(r["id"]) for r in group}
            missing = sorted(want_ids - have_ids)
            if missing:
                label = base_house_id(group[0].get("id") or f"{k:016x}")
                raise ValueError(f"{label}: missing {len(missing)} wing(s) vs source bake: {missing}")


def merge_house_packs(source_packs, target_ids=None):
    """Merge one or more baked house packs by base building ID, always retaining ALL wings of each building."""
    loaded = [_load_pack_records(sp) for sp in source_packs]
    for pack in loaded:
        validate_pack_completeness(pack)

    want_bases = {base_house_id(bid) for bid in target_ids} if target_ids is not None else None
    merged_by_base = {}
    for pack in loaded:
        pack_groups = {}
        for r in pack:
            pack_groups.setdefault(base_house_id(r["id"]), []).append(r)
        for bid, wings in pack_groups.items():
            if want_bases is not None and bid not in want_bases:
                continue
            if bid in merged_by_base:
                prev_ids = {r["id"] for r in merged_by_base[bid]}
                cur_ids = {r["id"] for r in wings}
                if prev_ids != cur_ids:
                    raise ValueError(f"{bid}: conflicting wing sets across merged packs ({sorted(prev_ids)} vs {sorted(cur_ids)})")
                continue
            merged_by_base[bid] = list(wings)

    if want_bases is not None:
        missing_targets = sorted(want_bases - set(merged_by_base))
        if missing_targets:
            raise ValueError(f"requested building ID(s) not found in source packs: {missing_targets}")

    out = [r for wings in merged_by_base.values() for r in wings]
    out.sort(key=lambda r: (hc.pack_key(r["replaces"]), r["id"]))
    validate_pack_completeness(out, source_packs=loaded)
    return out


# ── Batch baker with ironclad holdout isolation ──
def bake_houses(
    census,
    outlines_by_id,
    ground_grids,
    *,
    mode="priors-only",
    splits=None,
    neighbourhoods=None,
    priors_model=None,
    observations_paths=(),
    views_dirs=(),
    grammar_v2_paths=(),
    measured_colours=None,
    colour_quality_path=None,
    colour_exclusions_path=DEFAULT_COLOUR_AUDIT_EXCLUSIONS,
    fallback_tones_path=DEFAULT_FALLBACK_WALL_TONES,
    nhoods_path=None,
    colour_traits_path=None,
    holdout_splits=(hp.HOLDOUT,),
    exclude_splits=(),
    holdout_neighbourhoods=DEFAULT_PROTECTED_HOODS,
    min_views=1,
    min_rectangularity=DEFAULT_MIN_RECTANGULARITY,
    allow_multi_wing=True,
    top_tiles=None,
):
    """Bake sorted deterministic `HSE1` (+ optional `HSX1`) whole-building records for target splits with ironclad holdout isolation."""
    if mode not in ("priors-only", "calibrated"):
        raise ValueError(f"unknown mode {mode!r}, expected 'priors-only' or 'calibrated'")
    if mode == "priors-only" and (observations_paths or views_dirs or grammar_v2_paths):
        raise ValueError("priors-only mode refuses --observations, --views-dir, and --grammar-v2")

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
    grammar_v2_by_key = {}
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
        grammar_v2_by_key = load_grammar_v2(
            grammar_v2_paths,
            release=release,
            protected_splits=prot_splits,
            protected_ids=prot_ids,
            protected_hoods=prot_hoods,
        )

    measured_table = None
    if measured_colours is not None:
        if isinstance(measured_colours, (str, Path)):
            measured_table = load_measured_colours(
                measured_colours,
                nhoods_path=nhoods_path,
                colour_traits_path=colour_traits_path,
                quality_path=colour_quality_path,
                exclusions_path=colour_exclusions_path,
                fallback_tones_path=fallback_tones_path,
                protected_ids=prot_ids,
                protected_hoods=prot_hoods,
            )
        elif isinstance(measured_colours, dict):
            _validate_measured_colours_isolation(measured_colours, prot_hoods, prot_ids)
            measured_table = measured_colours
        else:
            raise ValueError(f"measured_colours must be a path or dict, got {type(measured_colours).__name__}")

    prot_id_set = set(prot_ids)
    prot_hood_set = set(prot_hoods)
    hood_filter = set(neighbourhoods or ())
    selected = []
    seen_keys = set()
    for sname in target_splits:
        for b in all_splits[sname]:
            if hood_filter and b.get("neighbourhood") not in hood_filter:
                continue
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
    ground_pattern_counts = Counter()
    side_ground_counts = Counter()
    cladding_counts = Counter()
    bay_extra_counts = Counter()
    roof_extra_counts = Counter()
    entry_style_counts = Counter()
    win_extra_counts = Counter()
    ornament2_flag_counts = Counter()
    skipped_low_precision_counts = Counter()
    undrawn_by_kind = {}
    calibrated_buildings = 0
    crop_coloured_buildings = 0
    holdout_fitted = 0
    holdout_photo_hits = 0
    eaves_present = 0
    fitted_buildings = 0
    multi_wing_buildings = 0
    gable_roof_buildings = 0
    eave_vals = []
    rect_vals = []

    eff_top_tiles = top_tiles if top_tiles is not None else getattr(ground_grids, "top_tiles", None)
    for sname, b in selected:
        bk = hp.key_of(b["id"])
        outline_row = outlines_by_id.get(bk) or outlines_by_id.get(b["id"])
        lots, skip_reason = fit_lot_wings(
            b, outline_row, min_rectangularity=min_rectangularity, allow_multi_wing=allow_multi_wing
        )
        if skip_reason is not None or not lots:
            skipped[skip_reason or "low_rectangularity"] += 1
            skipped_ids[bk] = skip_reason or "low_rectangularity"
            continue

        is_protected = sname in prot_splits or bk in prot_id_set or b.get("neighbourhood") in prot_hood_set
        b_mode = "priors-only" if (mode == "priors-only" or is_protected) else "calibrated"

        shared_state = None
        first_meta = None
        b_enriched_check = _enrich_building(b, outline_row)
        eave_m_check = (b_enriched_check.get("facts") or {}).get("eave_m")
        base_cells_check = outline_row.get("base") if outline_row is not None else None
        sampled_lots = []
        too_tall = False
        for lot in lots:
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
            if eave_m_check is not None:
                if base_cells_check is not None:
                    delta_c = int(base_cells_check) + js_round(float(eave_m_check) * 10.0) - int(foot)
                    if delta_c > MAX_EAVE_CELLS:
                        too_tall = True
                elif float(eave_m_check) > MAX_EAVE_M:
                    too_tall = True
            sampled_lots.append((lot, foot, ground))
        if too_tall:
            skipped["too_tall"] += 1
            skipped_ids[bk] = "too_tall"
            continue

        for lot, foot, ground in sampled_lots:
            rec, meta = map_house_record(
                b,
                outline_row,
                lot,
                foot,
                ground,
                priors_model=priors_model,
                obs_row=obs_by_key.get(bk) if b_mode == "calibrated" else None,
                view_files=view_files if b_mode == "calibrated" else None,
                grammar_v2_row=grammar_v2_by_key.get(bk) if b_mode == "calibrated" else None,
                measured_colours=measured_table,
                is_protected=is_protected,
                mode=b_mode,
                min_views=min_views,
                shared_building=shared_state,
                top_tiles=eff_top_tiles,
            )
            if is_protected and (
                meta["calibrated_fields"]
                or meta["colour_source"] == "crop"
                or meta["wall_ci_source"]
                in ("calibrated_crop", "measured_photo", "measured_neighbourhood", "measured_neighbourhood_group")
            ):
                raise RuntimeError(f"holdout isolation invariant violated on {b['id']}")
            if shared_state is None:
                shared_state = meta["shared"]
                first_meta = meta
            records.append(rec)
            street_sides_counts["+".join(rec["streets"]) or "courtyard"] += 1
            if rec["eave2dm"] > 0:
                eaves_present += 1
                eave_vals.append(rec["eave2dm"])

        fitted_buildings += 1
        if len(lots) > 1:
            multi_wing_buildings += 1
        if first_meta["roof_extra"] == ROOF_EXTRA_GABLE_PEAK:
            gable_roof_buildings += 1
        if is_protected:
            holdout_fitted += 1
            if (
                first_meta["calibrated_fields"]
                or first_meta["colour_source"] == "crop"
                or first_meta["wall_ci_source"] in ("calibrated_crop", "measured_photo", "measured_neighbourhood")
            ):
                holdout_photo_hits += 1
        if first_meta["calibrated_fields"]:
            calibrated_buildings += 1
        if first_meta["colour_source"] == "crop":
            crop_coloured_buildings += 1

        style_counts[shared_state["style_name"]] += 1
        trade_counts[shared_state["trade_name"]] += 1
        floors_counts[str(shared_state["hse_floors"])] += 1
        wall_ci_sources[first_meta["wall_ci_source"]] += 1
        ground_pattern_counts[shared_state["ground_pattern"]] += 1
        side_ground_counts[shared_state["side_ground"]] += 1
        cladding_counts[shared_state["cladding"]] += 1
        bay_extra_counts[shared_state["bay_extra"]] += 1
        roof_extra_names = {
            ROOF_EXTRA_AUTO: "auto",
            ROOF_EXTRA_GABLE_PEAK: "gable_peak",
            ROOF_EXTRA_PEDIMENT: "pediment",
            ROOF_EXTRA_MANSARD: "mansard",
            ROOF_EXTRA_HIPPED: "hipped",
            ROOF_EXTRA_TILE_EAVE: "tile_eave",
            ROOF_EXTRA_SHAPED_PARAPET: "shaped_parapet",
            ROOF_EXTRA_PAGODA_EAVE: "pagoda_eave",
            ROOF_EXTRA_HIP_BAND: "hip_band",
        }
        roof_extra_counts[roof_extra_names.get(shared_state["roof_extra"] & 0x0F, str(shared_state["roof_extra"]))] += 1
        entry_style_counts[shared_state["entry_style"]] += 1
        win_extra_counts[shared_state["win_extra"]] += 1
        orn2 = shared_state["ornament2"]
        for bit, label in ((ORN2_FASCIA, "fascia"), (ORN2_BRACKET, "bracket"), (ORN2_PLANT, "plant"), (ORN2_BALCONY, "balcony")):
            if orn2 & bit:
                ornament2_flag_counts[label] += 1
        for lp in shared_state["skipped_low_precision"]:
            skipped_low_precision_counts[lp] += 1
        for uk in shared_state["undrawn_grammar"]:
            slot = undrawn_by_kind.setdefault(uk, {"count": 0, "sample_ids": []})
            slot["count"] += 1
            if len(slot["sample_ids"]) < 8:
                slot["sample_ids"].append(b["id"])
        rect_vals.append(first_meta["rectangularity"])

    records.sort(key=lambda r: (hc.pack_key(r["replaces"]), r["id"]))
    hse1_bytes = encode_hse1_bytes(records)
    sorted_dist = lambda c: dict(sorted(c.items(), key=lambda kv: (-kv[1], kv[0])))

    summary = {
        "version": 1,
        "release": release,
        "mode": mode,
        "splits": target_splits,
        "neighbourhoods": sorted(hood_filter) if hood_filter else None,
        "min_rectangularity": float(min_rectangularity),
        "holdout_splits": sorted({hp.HOLDOUT, *(holdout_splits or ())}),
        "exclude_splits": sorted(set(exclude_splits or ())),
        "holdout_neighbourhoods": prot_hoods,
        "counts": {
            "candidates": len(selected),
            "fitted": fitted_buildings,
            "wing_records": len(records),
            "multi_wing_buildings": multi_wing_buildings,
            "gable_roof_buildings": gable_roof_buildings,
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
            "hsx2_traits": {
                "ground_pattern": sorted_dist(ground_pattern_counts),
                "side_ground": sorted_dist(side_ground_counts),
                "cladding": sorted_dist(cladding_counts),
                "bay_extra": sorted_dist(bay_extra_counts),
                "roof_extra": sorted_dist(roof_extra_counts),
                "entry_style": sorted_dist(entry_style_counts),
                "win_extra": sorted_dist(win_extra_counts),
                "ornament2_flags": sorted_dist(ornament2_flag_counts),
                "skipped_low_precision_fields": sorted_dist(skipped_low_precision_counts),
            },
            "undrawn_grammar": {
                "total": sum(v["count"] for v in undrawn_by_kind.values()),
                "by_kind": dict(sorted(undrawn_by_kind.items(), key=lambda kv: (-kv[1]["count"], kv[0]))),
            },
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
    parser.add_argument("--neighbourhood", action="append", default=[], help="optional neighbourhood filter within target splits")
    parser.add_argument("--priors-model", type=Path, help="learned priors JSON from house_priors.py")
    parser.add_argument("--observations", type=Path, nargs="+", action="extend", default=[], help="house_observe.py observations.json files (calibrated mode only)")
    parser.add_argument("--views-dir", type=Path, nargs="+", action="extend", default=[], help="house_views.py view directories for crop Lab colour sampling (calibrated mode only)")
    parser.add_argument("--grammar-v2", type=Path, nargs="+", action="extend", default=[], help="house_grammar_vlm.py grammar v2 JSON files (calibrated mode only)")
    parser.add_argument("--measured-colours", type=Path, default=None, help="measured facade colours JSONL (e.g. ~/.village/engine/bay/facade-colours/colours.jsonl) for holdout-isolated wall colour draws")
    parser.add_argument("--colour-quality", type=Path, default=None, help="facade colour quality sidecar JSON (default: sibling quality.json next to --measured-colours)")
    parser.add_argument("--colour-exclusions", type=Path, default=DEFAULT_COLOUR_AUDIT_EXCLUSIONS, help="audited sub-60 colour exclusions JSON (default: engine/bay/colour_audit_exclusions.json)")
    parser.add_argument("--fallback-wall-tones", type=Path, default=DEFAULT_FALLBACK_WALL_TONES, help="blind eye-labeled palette tones JSON for fallback pool non-dark re-weighting (default: engine/bay/fallback_wall_tones.json)")
    parser.add_argument("--build-colour-quality", action="store_true", help="compute quality.json sidecar from --measured-colours (default facade-colours/colours.jsonl) and sibling views/*.jsonl.gz into --out")
    parser.add_argument("--views-quality-dir", type=Path, default=None, help="override views/*.jsonl.gz directory for --build-colour-quality")
    parser.add_argument("--nhoods", type=Path, default=None, help="SF neighbourhood GeoJSON for spatial join of --measured-colours (default: sibling nhoods.geojson)")
    parser.add_argument("--colour-traits", type=Path, default=None, help="optional priors-only ARC1 traits file for 3-way architectural colour conditioning")
    parser.add_argument("--holdout-split", action="append", default=[], help="holdout split(s) strictly excluded from observations/priors (noe_holdout is always protected)")
    parser.add_argument("--exclude-split", action="append", default=[], help="additional split(s) to exclude from observations/priors")
    parser.add_argument("--holdout-neighbourhood", action="append", default=[], help="additional neighbourhood(s) to hold out (Noe Valley + reserved confirmation areas are always protected by default)")
    parser.add_argument("--unlock-neighbourhood", action="append", default=[], help="explicitly unlock a reserved confirmation neighbourhood (never Noe Valley)")
    parser.add_argument("--min-views", type=int, choices=(1, 2), default=1, help="minimum clean views per field in calibrated mode (default: 1)")
    parser.add_argument("--min-rectangularity", type=float, default=DEFAULT_MIN_RECTANGULARITY, help="minimum polygon-area / fitted-rect-area ratio (default: 0.78)")
    parser.add_argument("--no-multi-wing", action="store_true", help="disable multi-wing rectilinear footprint decomposition")
    parser.add_argument("--merge-packs", type=Path, nargs="+", default=None, help="merge one or more baked house JSON packs by base ID (retaining all sibling wings) instead of baking")
    parser.add_argument("--ids", action="append", default=[], help="base building ID(s) to keep when using --merge-packs (comma-separated or repeated)")
    parser.add_argument("--mode", choices=("priors-only", "calibrated"), default="priors-only")
    parser.add_argument("--out", type=Path, required=True, help="output .json or .hse1/.bin file outside git")
    parser.add_argument("--summary", type=Path, help="optional companion aggregate summary JSON outside git")
    args = parser.parse_args(argv)

    try:
        out = bt.outside_git(args.out)
        summary_out = bt.outside_git(args.summary) if args.summary else None
    except ValueError as e:
        raise SystemExit(str(e)) from None

    if args.build_colour_quality:
        col_src = args.measured_colours or DEFAULT_MEASURED_COLOURS
        doc = build_colour_quality_sidecar(col_src, views_dir=args.views_quality_dir)
        out_bytes = (json.dumps(doc, indent=2, sort_keys=True) + "\n").encode("utf-8")
        write_atomic(out, out_bytes)
        out_sha = ho.digest(out_bytes)
        print(
            f"built colour quality sidecar: {doc['trusted_rows']} trusted, "
            f"{doc['distrusted_rows']} distrusted ({doc['distrusted_by_reason']}) -> {out}  sha256 {out_sha[:16]}"
        )
        return

    if args.merge_packs:
        raw_ids = [tok.strip() for item in args.ids for tok in item.split(",") if tok.strip()]
        merged = merge_house_packs(args.merge_packs, target_ids=raw_ids or None)
        out_bytes = encode_hse1_bytes(merged) if out.suffix.lower() in (".hse1", ".bin") else hc.encoded(merged)
        write_atomic(out, out_bytes)
        out_sha = ho.digest(out_bytes)
        print(f"merged {len(merged)} wing record(s) across {len({base_house_id(r['id']) for r in merged})} building(s) -> {out}  sha256 {out_sha[:16]}")
        return

    if args.mode == "priors-only" and (args.observations or args.views_dir or args.grammar_v2):
        raise SystemExit("priors-only mode refuses --observations, --views-dir, and --grammar-v2")

    census = json.loads(args.manifest.expanduser().read_text())
    all_splits = bt.manifest_splits(census)
    target_splits = args.split or list(all_splits)
    for name in target_splits:
        if name not in all_splits:
            raise SystemExit(f"census has no split {name!r}, only {sorted(all_splits)}")

    hood_filter = set(args.neighbourhood or ())
    target_bounds = [
        b["bounds"]
        for name in target_splits
        for b in all_splits[name]
        if not hood_filter or b.get("neighbourhood") in hood_filter
    ]
    has_sunset = any(
        b.get("neighbourhood") == rl.SUNSET_HOOD
        for name in target_splits
        for b in all_splits[name]
        if not hood_filter or b.get("neighbourhood") in hood_filter
    )
    outlines_by_id, ground_grids, _key_report = read_tile_outlines(
        args.release,
        args.pin,
        target_bounds=target_bounds,
        include_top_tiles=has_sunset,
    )

    unlock_set = set(args.unlock_neighbourhood or ())
    if hc.HELD_OUT in unlock_set:
        raise SystemExit(f"cannot unlock permanent holdout neighbourhood {hc.HELD_OUT!r}")
    holdout_hoods = sorted((set(DEFAULT_PROTECTED_HOODS) - unlock_set) | set(args.holdout_neighbourhood or ()) | {hc.HELD_OUT})

    model = bt.load_priors_model(args.priors_model) if args.priors_model else None
    records, hse1_bytes, summary = bake_houses(
        census,
        outlines_by_id,
        ground_grids,
        mode=args.mode,
        splits=target_splits,
        neighbourhoods=args.neighbourhood,
        priors_model=model,
        observations_paths=args.observations,
        views_dirs=args.views_dir,
        grammar_v2_paths=args.grammar_v2,
        measured_colours=args.measured_colours,
        colour_quality_path=args.colour_quality,
        colour_exclusions_path=args.colour_exclusions,
        fallback_tones_path=args.fallback_wall_tones,
        nhoods_path=args.nhoods,
        colour_traits_path=args.colour_traits,
        holdout_splits=[hp.HOLDOUT, *args.holdout_split],
        exclude_splits=args.exclude_split,
        holdout_neighbourhoods=holdout_hoods,
        min_views=args.min_views,
        min_rectangularity=args.min_rectangularity,
        allow_multi_wing=not args.no_multi_wing,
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
