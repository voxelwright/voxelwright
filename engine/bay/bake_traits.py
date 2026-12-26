"""Deterministic ARC1 compositional building-trait baker (#2580).

Turns DataSF/lidar open-data priors (`house_priors.py`) and — in `calibrated` mode only — verified non-doubtful
vision-model observations (`house_observe.py`) plus rectified crop colours (`house_views.py`) into `ARC1`
`BuildingTrait` packs consumed directly by `engine/sf/build.mjs --traits`.

Two strict modes:

    priors-only   Reads ZERO photographs or observations of target buildings. Uses DataSF/lidar open data plus an
                  optional learned cross-neighbourhood model (`--priors-model`), verifying that zero held-out or
                  excluded buildings entered `trained_on`.
    calibrated    For non-holdout buildings with verified non-doubtful observations (and optional rectified crop
                  colour sampling via `--views-dir`), emits observed structure/surface traits and nearest engine
                  palette Lab colours, falling back field-by-field to `priors-only` for any occluded or unseen field.

Holdout isolation is enforced on every path: `noe_holdout`, any `--exclude-split`, and any `--holdout-neighbourhood`
(always including `Noe Valley`) raise `ValueError` if leaked via observations, views, or a learned model's `trained_on`.
Because output records key real SF footprints, `--out` inside a git repository is always refused.

    PY=~/.village/engine/bay/venv/bin/python
    $PY engine/bay/bake_traits.py --manifest ~/.village/ws4/census/pilot-manifest.json \
        --priors-model ~/.village/ws4/priors/learned-gemma4-31b.json \
        --split clay_powell --exclude-split clay_powell --mode priors-only \
        --out ~/.village/ws4/traits/clay_powell_blind.json
"""

import argparse
import json
import struct
from collections import Counter
from functools import lru_cache
from pathlib import Path

import numpy as np
from PIL import Image

import house_census as hc
import house_observe as ho
import house_priors as hp
import house_views as hv

# ── Exact Rust `engine/core/src/kinds.rs` & `engine/core/src/place_rules.rs` constants ──
CONCRETE = 7
BRICK = 8
PLASTER = 9
WOOD = 10
GLASS = 11

ARC1_MAGIC = 0x31435241  # 'ARC1'
ARC1_RECORD_BYTES = 20

BAY_FORMS = {
    "inherit": 0,
    "none": 1,
    "recessed": 2,
    "canted": 3,
    "round": 4,
    "square": 5,
    "turret": 6,
}

GROUND_STYLES = {
    "inherit": 0,
    "plain": 1,
    "shop": 2,
    "garage": 3,
    "lobby_portal": 4,
    "arcade": 5,
    "stoop": 6,
    "garage_stoop": 7,
}

ROOF_EDGES = {
    "inherit": 0,
    "flat": 1,
    "parapet": 2,
    "cornice": 3,
    "gable": 4,
    "mansard": 5,
}

WINDOW_STYLES = {
    "inherit": 0,
    "sash": 1,
    "grouped": 2,
    "arched": 3,
    "ribbon": 4,
    "full_height": 5,
}

TRAIT_SOCKETS = {
    "awning": 1,
    "fire_escape": 2,
    "two_fire_escapes": 4,
    "garages": 8,
    "central_portal": 16,
    "dark_base": 32,
    "authoritative": 64,
}
SOCKET_ORDER = ("awning", "fire_escape", "two_fire_escapes", "garages", "central_portal", "dark_base", "authoritative")

# Cladding mapping matches `engine/page/wall-surface.ts` (#2648):
# BRICK (8) -> running-bond brick; PLASTER (9) -> hand-troweled stucco; WOOD (10, ci!=0) -> painted clapboard;
# CONCRETE (7) -> architectural concrete/cut stone panels; GLASS (11) -> glazing.
SKIN_MATERIAL = {
    "brick": BRICK,
    "stucco": PLASTER,
    "clapboard": WOOD,
    "slats": WOOD,
    "concrete": CONCRETE,
    "stone": CONCRETE,
    "glass": GLASS,
}

ROOF_MAP = {
    "flat": "flat",
    "slab": "flat",
    "parapet": "parapet",
    "cornice": "cornice",
    "pediment": "cornice",
    "gable": "gable",
    "mansard": "mansard",
}

MIN_SAMPLE_PIXELS = 80
VIVID_CHROMA_THRESHOLD = 28.0
CHROMA_GREY_THRESHOLD = 4.5
BASE_DARK_DELTA_L = 12.0
BASE_DARK_MAX_L = 45.0


def grey(step):
    """Palette index 1..15 matching `kinds::grey` (white to charcoal)."""
    return 1 + min(max(int(step), 0), 14)


def colour(hue, tone):
    """Palette index 16..255 matching `kinds::colour(hue, tone)`."""
    return 16 + (int(hue) % 24) * 10 + (int(tone) % 10)


def kind(material, palette_byte):
    """Packed u16 voxel Kind matching `kinds::kind(material, colour)`."""
    mat = int(material) & 15
    ci = int(palette_byte) & 255
    return mat | (ci << 8)


# ── Exact `engine/page/palette.ts` GPU palette in sRGB [0..1] and CIELAB ──
@lru_cache(maxsize=1)
def engine_palette_srgb():
    """Exact 256x3 sRGB [0, 1] table matching `engine/page/palette.ts` before its `** 2.2` linear curve."""
    out = np.zeros((256, 3), dtype="f4")
    for i in range(1, 16):
        v = 0.86 - ((i - 1) / 14.0) * 0.8
        out[i] = (v, v, v * 0.99)
    tones = (
        (0.14, 0.97),
        (0.26, 0.94),
        (0.4, 0.88),
        (0.55, 0.8),
        (0.78, 0.86),
        (0.7, 0.55),
        (0.6, 0.32),
        (0.16, 0.8),
        (0.26, 0.62),
        (0.3, 0.42),
    )
    holds = (0.95, 0.95, 0.55, 0.55, 0.7, 0.5)
    painted = {0: (0.14, 0.93), 1: (0.26, 0.88), 2: (0.4, 0.8), 7: (0.16, 0.76)}
    for hue in range(24):
        for tone in range(10):
            h = hue / 4.0
            at = int(h)
            hold = holds[at] + (holds[(at + 1) % 6] - holds[at]) * (h - at)
            s, bright = (painted[tone][0] * hold, painted[tone][1]) if tone in painted else tones[tone]
            v = bright * 0.84
            f = lambda n: v - v * s * max(0.0, min((n + h) % 6.0, 4.0 - (n + h) % 6.0, 1.0))
            out[16 + hue * 10 + tone] = (f(5), f(3), f(1))
    return out


@lru_cache(maxsize=1)
def engine_palette_lab():
    """Exact CIELAB of the linear RGB uploaded to `looks.palette` (`palette.ts`: `c ** 2.2`)."""
    return hv.lab(engine_palette_srgb() ** 2.2)


# 4-condition midpoint stored->rendered CIELAB shift measured on 12 stucco wall swatches
# across sunlit + shaded faces at hour=11 and hour=14.5 (48 samples, original palette):
#   sunlit_h11=(+6.06, +0.61, +4.41), sunlit_h145=(+17.98, +0.71, +6.64),
#   shaded_h11=(+7.65, -0.02, +1.54), shaded_h145=(-19.52, -0.41, -0.88).
RENDER_LIGHT_SHIFT_LAB = (3.04, 0.22, 2.93)


def unlight_photo_lab(target_lab):
    """Undo our engine's midpoint stored->rendered lighting shift before matching a street-photo facade Lab.

    Street photos in `colours.jsonl` and rectified crops represent exposure-normalized lit appearance
    (`facade_evidence.py`), whereas `looks.palette` stores PBR albedo that our sun/sky/AgX renderer shifts
    brighter and warmer by `RENDER_LIGHT_SHIFT_LAB`. Subtracting that midpoint shift before
    `nearest_palette_index` prevents sunlit highlight blow-out (`L* > 90`) and warm-yellow drift while
    keeping the shared 256-entry palette unchanged.
    """
    lab = np.asarray(target_lab, dtype="f4")
    if lab.shape != (3,) or not np.all(np.isfinite(lab)):
        raise ValueError(f"target_lab must be a finite 3-vector, got {target_lab!r}")
    dL, da, db = RENDER_LIGHT_SHIFT_LAB
    return np.array(
        [float(np.clip(lab[0] - dL, 5.0, 98.0)), float(lab[1] - da), float(lab[2] - db)],
        dtype="f4",
    )


def nearest_palette_index(target_lab, *, allow_vivid=False, max_index=255, allow_grey=None):
    """Perceptually nearest engine palette byte (1..=max_index) in CIELAB (`CIE94` with chromatic grey guard).

    - Tone 4 (vivid saturation 0.78) is excluded for muted architectural walls unless `allow_vivid` or target chroma
      exceeds 28, preventing neon/plastic snaps while preserving genuine saturated accents.
    - Achromatic greys (`1..=15`) are excluded once target chroma >= 4.5 (unless explicitly overridden via
      `allow_grey`, e.g. when `match_photo_palette_index` preserves neutral-photo grey eligibility after undoing warm
      sunlight shift) so warm cream/ivory/buff stucco walls never collapse into cool medium grey.
    - `CIE94` (`k_H = 0.8`) preserves hue fidelity for pale warm walls while keeping lightness honest for dark brick.
    """
    target = np.asarray(target_lab, dtype="f4")
    if target.shape != (3,) or not np.all(np.isfinite(target)):
        raise ValueError(f"target_lab must be a finite 3-vector, got {target_lab!r}")
    top_index = min(max(int(max_index), 1), 255)
    c1 = float(np.hypot(target[1], target[2]))
    use_vivid = allow_vivid or c1 > VIVID_CHROMA_THRESHOLD
    grey_ok = (c1 < CHROMA_GREY_THRESHOLD) if allow_grey is None else bool(allow_grey)
    allowed = [
        i
        for i in range(1, top_index + 1)
        if (i < 16 and grey_ok) or (i >= 16 and (use_vivid or (i - 16) % 10 != 4))
    ]
    table = engine_palette_lab()[allowed]
    dL = table[:, 0] - target[0]
    da = table[:, 1] - target[1]
    db = table[:, 2] - target[2]
    c2 = np.hypot(table[:, 1], table[:, 2])
    dC = c2 - c1
    dH2 = np.maximum(0.0, da * da + db * db - dC * dC)
    sC = 1.0 + 0.045 * c1
    sH = 1.0 + 0.015 * c1
    dists = np.sqrt(dL * dL + (dC / sC) ** 2 + dH2 / ((0.8 * sH) ** 2))
    return int(allowed[int(np.argmin(dists))])


def match_photo_palette_index(photo_lab, *, allow_vivid=False, max_index=255):
    """Undo midpoint rendering light shift on a street-photo facade Lab and snap to `looks.palette`.

    Preserves achromatic grey (`1..=15`) eligibility whenever the original measured photo itself is near-neutral
    (`C* < CHROMA_GREY_THRESHOLD`), so subtracting our warm sun's `+2.93 b*` shift never forces a neutral grey
    building out of `1..=15` into cyan-teal palette entries.
    """
    orig = np.asarray(photo_lab, dtype="f4")
    if orig.shape != (3,) or not np.all(np.isfinite(orig)):
        raise ValueError(f"photo_lab must be a finite 3-vector, got {photo_lab!r}")
    unlit = unlight_photo_lab(orig)
    c_orig = float(np.hypot(orig[1], orig[2]))
    c_unlit = float(np.hypot(unlit[1], unlit[2]))
    return nearest_palette_index(
        unlit,
        allow_vivid=allow_vivid or c_orig > VIVID_CHROMA_THRESHOLD,
        max_index=max_index,
        allow_grey=(c_orig < CHROMA_GREY_THRESHOLD or c_unlit < CHROMA_GREY_THRESHOLD),
    )


def srgb_to_kind(rgb, skin="stucco", *, allow_vivid=False):
    """Map an 8-bit sRGB triple [0..255] + skin name to an exact packed engine voxel `Kind`."""
    mat = SKIN_MATERIAL.get(skin, PLASTER)
    target_lab = hv.lab(hv.linear(np.asarray(rgb, dtype="f4")))
    return kind(mat, nearest_palette_index(target_lab, allow_vivid=allow_vivid))


def lab_to_kind(target_lab, skin="stucco", *, allow_vivid=False):
    """Map a CIELAB triple + skin name to an exact packed engine voxel `Kind`."""
    mat = SKIN_MATERIAL.get(skin, PLASTER)
    return kind(mat, nearest_palette_index(target_lab, allow_vivid=allow_vivid))


def prior_colour_kinds(building, skin, ground, floors):
    """Material-only `(wall, trim, base_kind)` for `priors-only` mode (reads zero photographs).

    Emits a material-only wall override `kind(mat, 0)` (`ci == 0`) with `trim = 0` and `baseKind = 0` so `pack.rs`
    applies the predicted cladding texture (`PLASTER`/`WOOD`/`BRICK`/`CONCRETE`/`GLASS`) while leaving wall colour
    selection to the house baker's measured palette pools or the tile's baked wall palette byte.
    """
    _ = (building, ground, floors)
    mat = SKIN_MATERIAL.get(skin, PLASTER)
    return kind(mat, 0), 0, 0


# ── Calibrated rectified crop colour sampling (non-doubtful, non-holdout crops only) ──
def apply_occlusion_bands(mask, occluded_parts):
    """Trim mask bands corresponding to occluded facade parts so trees/cars/scaffolding never pollute colours."""
    out = mask.copy()
    ys, xs = np.where(out)
    if len(ys) == 0:
        return out
    y0, y1 = int(ys.min()), int(ys.max())
    x0, x1 = int(xs.min()), int(xs.max())
    h, w = max(1, y1 - y0 + 1), max(1, x1 - x0 + 1)
    parts = set(occluded_parts or ())
    if "ground" in parts:
        out[y0 + int(0.65 * h) :, :] = False
    if "roof" in parts:
        out[: y0 + int(0.15 * h), :] = False
    if "left" in parts:
        out[:, : x0 + int(0.20 * w)] = False
    if "right" in parts:
        out[:, x1 - int(0.20 * w) + 1 :] = False
    return out


def sample_view_colours(img_rgb, mask_bool, occluded=(), trim_hint=None):
    """Extract robust `(wall_lab, trim_lab, base_lab)` medians from one non-doubtful rectified crop.

    Excludes sky, foliage, blown highlights, deep shadow/glass black, and any occluded facade band.
    """
    img = np.asarray(img_rgb, dtype="u1")
    msk = np.asarray(mask_bool, dtype=bool)
    if img.ndim != 3 or img.shape[2] != 3 or msk.shape != img.shape[:2]:
        raise ValueError(f"mismatched crop/mask shapes: {img.shape}, {msk.shape}")
    losses = hv.photo_losses(img)
    r, g, b = (img[..., c].astype("f4") for c in range(3))
    peak = np.maximum(np.maximum(r, g), b)
    clean_all = msk & ~losses["sky"] & ~losses["leaves"] & (peak > 25) & (peak < 248)
    clean = apply_occlusion_bands(clean_all, occluded)
    if int(clean.sum()) < MIN_SAMPLE_PIXELS:
        return None
    lab_img = hv.lab(hv.linear(img))
    med = np.median(lab_img[clean], axis=0)
    body = clean & (np.linalg.norm(lab_img - med, axis=-1) <= hv.TRIM_APART)
    if int(body.sum()) < MIN_SAMPLE_PIXELS // 2:
        body = clean
    wall_lab = np.median(lab_img[body], axis=0).astype("f4")

    non_body = clean & ~body
    trim_lab = None
    if trim_hint == "matched":
        trim_lab = wall_lab.copy()
    elif trim_hint == "light":
        cand = non_body & (lab_img[..., 0] > wall_lab[0] + 8.0)
        if int(cand.sum()) >= MIN_SAMPLE_PIXELS // 2:
            trim_lab = np.median(lab_img[cand], axis=0).astype("f4")
    elif trim_hint == "dark":
        cand = non_body & (lab_img[..., 0] < wall_lab[0] - 8.0) & (lab_img[..., 0] > 15.0)
        if int(cand.sum()) >= MIN_SAMPLE_PIXELS // 2:
            trim_lab = np.median(lab_img[cand], axis=0).astype("f4")
    else:
        cand = non_body & (lab_img[..., 0] > 18.0) & (lab_img[..., 0] < 92.0)
        if int(cand.sum()) >= MIN_SAMPLE_PIXELS // 2:
            trim_lab = np.median(lab_img[cand], axis=0).astype("f4")

    base_lab = None
    base_checked = False
    if "ground" not in set(occluded or ()):
        ys = np.where(msk.any(1))[0]
        if len(ys) >= 10:
            y0, y1 = int(ys[0]), int(ys[-1])
            # Sample the bottom 22% of the facade mask (trimmed 18% on left/right to dodge sloped sidewalk corners
            # and parked cars at lot edges) so tall 5-6 storey buildings read their true ground plinth cleanly.
            y_split = y0 + int(0.78 * (y1 - y0))
            low_clean = clean_all.copy()
            low_clean[:y_split, :] = False
            lxs = np.where(msk.any(0))[0]
            if len(lxs) >= 20:
                lx0, lx1 = int(lxs[0]), int(lxs[-1])
                lpad = int(0.18 * (lx1 - lx0 + 1))
                if lpad > 0:
                    low_clean[:, : lx0 + lpad] = False
                    low_clean[:, lx1 - lpad + 1 :] = False
            if int(low_clean.sum()) >= MIN_SAMPLE_PIXELS:
                base_checked = True
                low_L = lab_img[low_clean, 0]
                cand_base = np.median(lab_img[low_clean], axis=0).astype("f4")
                low_p75 = float(np.percentile(low_L, 75))
                # Require a genuinely dark plinth (median AND 75th-percentile L* significantly darker than upper wall).
                # Under direct bright sunlight (wall L* >= 75), a dark slate/olive ground plinth photographs around L* 48..68
                # while still sitting >= 16 L* below the sunlit upper stucco; in shade keep the stricter BASE_DARK_MAX_L bound.
                shaded_dark = (
                    cand_base[0] <= wall_lab[0] - BASE_DARK_DELTA_L
                    and cand_base[0] < BASE_DARK_MAX_L
                    and low_p75 <= wall_lab[0] - BASE_DARK_DELTA_L
                )
                sunlit_dark = (
                    wall_lab[0] >= 75.0
                    and cand_base[0] <= wall_lab[0] - 16.0
                    and cand_base[0] < 68.0
                    and low_p75 <= wall_lab[0] - 14.0
                )
                if shaded_dark or sunlit_dark:
                    base_lab = cand_base

    return {"wall_lab": wall_lab, "trim_lab": trim_lab, "base_lab": base_lab, "base_checked": base_checked}


def sample_front_colours(view_obs_rows, view_files, trim_hint=None):
    """Aggregate robust wall/trim/base CIELAB medians across non-doubtful views of a front."""
    walls, trims, bases = [], [], []
    base_checked = False
    for v in sorted(view_obs_rows, key=lambda r: r["name"]):
        if v.get("doubtful") or v.get("observation") is None:
            continue
        pair = view_files.get(v["name"])
        if pair is None:
            continue
        rect_path, mask_path = pair
        if not (rect_path.is_file() and mask_path.is_file()):
            continue
        with Image.open(rect_path) as im:
            rgb = np.asarray(im.convert("RGB"))
        with Image.open(mask_path) as im:
            msk = np.asarray(im.convert("L")) > 127
        got = sample_view_colours(rgb, msk, occluded=v["observation"].get("occluded", ()), trim_hint=trim_hint)
        if got is None:
            continue
        walls.append(got["wall_lab"])
        if got["trim_lab"] is not None:
            trims.append(got["trim_lab"])
        if got["base_checked"]:
            base_checked = True
        if got["base_lab"] is not None:
            bases.append(got["base_lab"])
    if not walls:
        return None
    return {
        "wall_lab": np.median(np.stack(walls, axis=0), axis=0).astype("f4"),
        "trim_lab": np.median(np.stack(trims, axis=0), axis=0).astype("f4") if trims else None,
        "base_lab": np.median(np.stack(bases, axis=0), axis=0).astype("f4") if bases else None,
        "base_checked": base_checked,
    }


def trim_from_hint(wall_ci, trim_hint):
    """Fallback trim Kind from VLM `trim` word when crop non-wall pixels are sparse."""
    if wall_ci == 0:
        if trim_hint == "light":
            return kind(PLASTER, grey(1))
        if trim_hint == "dark":
            return kind(PLASTER, grey(11))
        return 0
    wall_L = float(engine_palette_lab()[wall_ci, 0])
    if trim_hint == "matched":
        return kind(PLASTER, wall_ci)
    if trim_hint == "light":
        return kind(PLASTER, colour(3, 0) if wall_ci >= 16 and wall_L < 72.0 else grey(1))
    if trim_hint == "dark":
        return kind(PLASTER, grey(11))
    if trim_hint == "accent":
        return kind(PLASTER, colour(2, 9) if wall_L >= 55.0 else colour(3, 7))
    return kind(PLASTER, grey(2) if wall_L < 60.0 else grey(10))


# ── Building -> ARC1 BuildingTrait conversion ──
def map_ground(ground_word, building, floors):
    """Map house_observe/house_priors ground word to ARC1 `GroundStyle`."""
    if ground_word is None:
        return "inherit"
    if ground_word == "court":
        return "lobby_portal"
    if ground_word == "plain":
        f = hp.features(building)
        width = building["facts"].get("width_m") or 0.0
        if f["use"] in ("apartments", "hotel", "office", "civic") and (floors or 0) >= 4 and width >= 14.0:
            return "lobby_portal"
        return "plain"
    if ground_word in GROUND_STYLES:
        return ground_word
    raise ValueError(f"unknown ground word: {ground_word!r}")


def map_bay_count(bay_form, obs_count, obs_centres, building):
    """Compute ARC1 `bayCount` (0..=15) for projecting bays or observed flat-wall window column rhythms."""
    if bay_form in ("canted", "round", "square", "turret"):
        if obs_count is not None and obs_count > 0:
            return min(15, int(obs_count))
        if bay_form == "turret":
            return 1
        width = building["facts"].get("width_m") or 8.0
        if width < 7.5:
            return 1
        if width < 13.5:
            return 2
        return min(6, max(3, round(width / 5.5)))
    if bay_form in ("none", "recessed") and obs_centres:
        n = len(obs_centres)
        width = building["facts"].get("width_m") or 0.0
        # Only override module rhythm from flat-wall centres when multiple columns were observed or spacing is plausible.
        if n >= 2 or (n == 1 and 0 < width <= 6.5):
            return min(15, n)
    return 0


def map_sockets(socket_words, ground, floors, building, base_kind, authoritative=True, *, sockets_observed=False):
    """Map house_observe/house_priors sockets + ground to ARC1 `TRAIT_SOCKETS` name list.

    Unobserved/blind priors never emit speculative `awning` (`sockets_observed=False`) so awning-free storefronts stay
    clean; observed `calibrated` fronts pass `sockets_observed=True` when `sockets` was seen without occlusion.
    """
    words = set(socket_words or ())
    out = set()
    if sockets_observed and "awning" in words:
        out.add("awning")
    if "fire_escape" in words:
        width = building["facts"].get("width_m") or 0.0
        if width >= 24.0 and (floors or 0) >= 4:
            out.add("two_fire_escapes")
        else:
            out.add("fire_escape")
    if ground in ("garage", "garage_stoop"):
        out.add("garages")
    if ground == "lobby_portal":
        out.add("central_portal")
    if (sockets_observed and "dark_base" in words) or (
        base_kind != 0 and float(engine_palette_lab()[(base_kind >> 8) & 255, 0]) < BASE_DARK_MAX_L
    ):
        out.add("dark_base")
    if authoritative:
        out.add("authoritative")
    return [name for name in SOCKET_ORDER if name in out]


def building_key_int(building):
    """Exact u64 key matching `houses::record::key(low, high)` and `place-rules.mjs` `buildingKey`."""
    if "bounds" in building and building["bounds"] is not None:
        packed = hc.pack_key(building["bounds"])
        if "id" in building and building["id"] is not None:
            given = int(hp.key_of(building["id"]), 16)
            if given != packed:
                raise ValueError(f"building {building['id']} bounds pack to {packed:016x}, mismatch")
        return packed
    return int(hp.key_of(building["id"]), 16)


def select_front_observation(obs_row, building, min_views=1):
    """Select the architectural primary front's fused observation (following `hp.primary_front_index`), falling back cleanly."""
    fronts = obs_row.get("fronts") or []
    primary_idx = hp.primary_front_index(building)
    ordered = sorted(fronts, key=lambda f: (f.get("front", 0) != primary_idx, not f.get("primary", False), f.get("front", 0)))
    for front in ordered:
        views = front.get("views")
        if views is not None:
            fused = ho.fuse_observations(views, building, min_views=min_views)
        else:
            fused = front.get("fused") or {"fields": {}, "abstained": {}, "status": "abstained"}
        if fused.get("fields"):
            return fused, views or []
    return None, []


def building_has_tile_shop(building):
    """Return True/False when the building carries tile shopfront data (`tile_shop` or raw `style`/`verts`), else None."""
    if "tile_shop" in building and building["tile_shop"] is not None:
        return bool(building["tile_shop"])
    facts_flag = (building.get("facts") or {}).get("tile_shop")
    if facts_flag is not None:
        return bool(facts_flag)
    if "style" in building and "verts" in building:
        return hc.has_tile_shop(building)
    return None


def bake_building_trait(building, *, priors_model=None, obs_row=None, view_files=None, mode="priors-only", min_views=1):
    """Bake one building into an `ARC1` `BuildingTrait` JSON dict (pure and deterministic)."""
    if mode not in ("priors-only", "calibrated"):
        raise ValueError(f"unknown mode {mode!r}, expected 'priors-only' or 'calibrated'")
    if mode == "priors-only" and (obs_row is not None or view_files):
        raise ValueError("priors-only mode must never receive observations or photographs")

    prior_pred = hp.predict_rules(priors_model, building) if priors_model is not None else hp.predict_prior(building)
    prior_rules = prior_pred["rules"]
    prior_floors = hp.estimate_floors(building)

    obs_fields = {}
    front_views = []
    if mode == "calibrated" and obs_row is not None:
        fused, front_views = select_front_observation(obs_row, building, min_views=min_views)
        if fused is not None:
            obs_fields = fused.get("fields") or {}

    floors_observed = "floors" in obs_fields
    floors_val = obs_fields.get("floors")
    if floors_val is None:
        floors_val = prior_floors
    floors = int(floors_val) if floors_val is not None and 1 <= int(floors_val) <= 255 else 0

    ground_observed = "ground" in obs_fields
    ground_word = obs_fields.get("ground") or prior_rules["ground"]
    ground = map_ground(ground_word, building, floors)

    # Single-storey open-data guards (#2580):
    # - Never force open-data `ground="shop"` on a 1-storey building with no baked tile shopfront, or `ground="plain"`
    #   on a 1-storey building (`GroundStyle::Plain` suppresses ground sashes in `pack.rs`). Use `"inherit"` so Rust
    #   keeps natural ground openings.
    # - Emit `floors=0` (inherit) rather than `floors=1` on unobserved 1-storey buildings so `detail.rs` does not
    #   blank out non-street open side walls (`b.traits.floors == 1` returns `None` on every non-street wall).
    if floors == 1 and not floors_observed:
        if not ground_observed:
            tile_shop = building_has_tile_shop(building)
            if (ground == "shop" and tile_shop is False) or ground == "plain":
                ground = "inherit"
        floors = 0

    bay_word = obs_fields.get("bay") or prior_rules["bay"]
    bay_form = bay_word if bay_word in BAY_FORMS else "inherit"
    bay_count = map_bay_count(bay_form, obs_fields.get("count"), obs_fields.get("centres"), building)

    roof_word = obs_fields.get("roofEdge") or prior_rules["roofEdge"]
    roof_edge = ROOF_MAP.get(roof_word, "inherit")

    win_word = obs_fields.get("windows") or prior_rules["windows"]
    window_style = win_word if win_word in WINDOW_STYLES else "inherit"

    skin = obs_fields.get("skin") or prior_rules["skin"]
    trim_hint = obs_fields.get("trim")
    sockets_observed = "sockets" in obs_fields
    socket_words = obs_fields["sockets"] if sockets_observed else prior_rules["sockets"]

    wall_k, trim_k, base_k = prior_colour_kinds(building, skin, ground, floors)
    colour_source = "prior"
    if mode == "calibrated" and front_views and view_files:
        sampled = sample_front_colours(front_views, view_files, trim_hint=trim_hint)
        if sampled is not None:
            wall_k = kind(SKIN_MATERIAL.get(skin, PLASTER), match_photo_palette_index(sampled["wall_lab"]))
            wall_ci = (wall_k >> 8) & 255
            if sampled["trim_lab"] is not None:
                trim_k = kind(PLASTER, match_photo_palette_index(sampled["trim_lab"]))
            else:
                trim_k = trim_from_hint(wall_ci, trim_hint)
            if sampled["base_lab"] is not None:
                base_mat = CONCRETE if skin in ("brick", "concrete", "stone") else PLASTER
                base_k = kind(base_mat, match_photo_palette_index(sampled["base_lab"]))
            elif sampled.get("base_checked"):
                base_k = 0
            colour_source = "crop"
    elif mode == "calibrated" and trim_hint is not None:
        trim_k = trim_from_hint((wall_k >> 8) & 255, trim_hint)

    if base_k == 0 and sockets_observed and "dark_base" in (socket_words or ()):
        base_mat = CONCRETE if skin in ("brick", "concrete", "stone") else PLASTER
        base_k = kind(base_mat, grey(10))

    sockets = map_sockets(
        socket_words,
        ground,
        floors,
        building,
        base_k,
        authoritative=(bay_form != "inherit"),
        sockets_observed=sockets_observed,
    )
    key_int = building_key_int(building)
    record = {
        "key": f"0x{key_int:016x}",
        "wall": wall_k,
        "trim": trim_k,
        "floors": floors,
        "bayForm": bay_form,
        "bayCount": bay_count,
        "ground": ground,
        "roofEdge": roof_edge,
        "sockets": sockets,
        "baseKind": base_k,
        "windowStyle": window_style,
    }
    meta = {
        "calibrated_fields": sorted(obs_fields),
        "colour_source": colour_source,
        "skin": skin,
    }
    return record, meta


# ── Binary ARC1 codec matching `engine/sf/place-rules.mjs` & `engine/core/src/place_rules.rs` ──
def is_noop_trait(record):
    """True when an ARC1 trait record leaves every axis at inherit/0 and sets no wall/trim/base/sockets overrides."""
    if int(record.get("wall", 0)) != 0:
        return False
    if int(record.get("trim", 0)) != 0:
        return False
    if int(record.get("baseKind", 0)) != 0:
        return False
    if int(record.get("floors", 0)) != 0:
        return False
    bay_form = record.get("bayForm", "inherit")
    bay_form_code = BAY_FORMS[bay_form] if isinstance(bay_form, str) else int(bay_form)
    if bay_form_code != 0 or int(record.get("bayCount", 0)) != 0:
        return False
    ground = record.get("ground", "inherit")
    ground_code = GROUND_STYLES[ground] if isinstance(ground, str) else int(ground)
    if ground_code != 0:
        return False
    roof_edge = record.get("roofEdge", "inherit")
    roof_code = ROOF_EDGES[roof_edge] if isinstance(roof_edge, str) else int(roof_edge)
    if roof_code != 0:
        return False
    win = record.get("windowStyle", "inherit")
    win_code = WINDOW_STYLES[win] if isinstance(win, str) else int(win)
    if win_code != 0:
        return False
    raw_socks = record.get("sockets", 0)
    if isinstance(raw_socks, int):
        sock_mask = raw_socks
    else:
        sock_mask = 0
        for item in raw_socks:
            sock_mask |= item if isinstance(item, int) else TRAIT_SOCKETS[item]
    return sock_mask == 0


def decode_arc1_bytes(raw):
    """Decode validated little-endian `ARC1` binary bytes back into trait dicts (strict magic, order, and range checks)."""
    buf = memoryview(raw)
    if len(buf) == 0:
        return []
    if len(buf) < 8:
        raise ValueError("ARC1 buffer truncated")
    magic, count = struct.unpack_from("<II", buf, 0)
    if magic != ARC1_MAGIC:
        raise ValueError(f"invalid ARC1 magic: 0x{magic:08x}")
    expected = 8 + count * ARC1_RECORD_BYTES
    if len(buf) != expected:
        raise ValueError(f"ARC1 length mismatch: expected {expected}, got {len(buf)}")
    bay_names = {v: k for k, v in BAY_FORMS.items()}
    ground_names = {v: k for k, v in GROUND_STYLES.items()}
    roof_names = {v: k for k, v in ROOF_EDGES.items()}
    win_names = {v: k for k, v in WINDOW_STYLES.items()}
    out = []
    prev_key = None
    off = 8
    for i in range(count):
        key_int, wall, trim, floors, bay_byte, gr_byte, sock_mask, base_kind, win_flags = struct.unpack_from(
            "<QHHBBBBHH", buf, off
        )
        off += ARC1_RECORD_BYTES
        if prev_key is not None and key_int <= prev_key:
            raise ValueError(f"ARC1 keys must be strictly ascending at index {i}")
        prev_key = key_int
        bay_code = bay_byte & 0x0F
        bay_count = bay_byte >> 4
        ground_code = gr_byte & 0x0F
        roof_code = gr_byte >> 4
        win_code = win_flags & 0x000F
        if (
            bay_code not in bay_names
            or ground_code not in ground_names
            or roof_code not in roof_names
            or (sock_mask & ~0x7F) != 0
            or (win_flags & ~0x000F) != 0
            or win_code not in win_names
        ):
            raise ValueError(f"invalid ARC1 record at index {i}")
        out.append(
            {
                "key": f"0x{key_int:016x}",
                "wall": wall,
                "trim": trim,
                "floors": floors,
                "bayForm": bay_names[bay_code],
                "bayCount": bay_count,
                "ground": ground_names[ground_code],
                "roofEdge": roof_names[roof_code],
                "sockets": [name for name in SOCKET_ORDER if sock_mask & TRAIT_SOCKETS[name]],
                "baseKind": base_kind,
                "windowStyle": win_names[win_code],
            }
        )
    return out


def encode_arc1_bytes(records):
    """Encode trait records into exact little-endian `ARC1` binary bytes (20 bytes/record, sorted unique keys)."""
    if not records:
        return b""
    packed = []
    for rec in records:
        k = rec["key"]
        key_int = k if isinstance(k, int) else int(str(k), 0)
        if not (0 <= key_int <= 0xFFFF_FFFF_FFFF_FFFF):
            raise ValueError(f"out-of-range key: {k!r}")
        wall = int(rec.get("wall", 0))
        trim = int(rec.get("trim", 0))
        floors = int(rec.get("floors", 0))
        bay_form = rec.get("bayForm", "inherit")
        bay_form_code = BAY_FORMS[bay_form] if isinstance(bay_form, str) else int(bay_form)
        bay_count = int(rec.get("bayCount", 0))
        ground = rec.get("ground", "inherit")
        ground_code = GROUND_STYLES[ground] if isinstance(ground, str) else int(ground)
        roof_edge = rec.get("roofEdge", "inherit")
        roof_code = ROOF_EDGES[roof_edge] if isinstance(roof_edge, str) else int(roof_edge)
        win = rec.get("windowStyle", "inherit")
        win_code = WINDOW_STYLES[win] if isinstance(win, str) else int(win)
        base_kind = int(rec.get("baseKind", 0))
        raw_socks = rec.get("sockets", 0)
        if isinstance(raw_socks, int):
            sock_mask = raw_socks
        else:
            sock_mask = 0
            for item in raw_socks:
                sock_mask |= item if isinstance(item, int) else TRAIT_SOCKETS[item]
        if not (0 <= wall <= 0xFFFF and 0 <= trim <= 0xFFFF and 0 <= base_kind <= 0xFFFF):
            raise ValueError(f"invalid u16 kind in record {rec['key']}")
        if not (0 <= floors <= 255 and 0 <= bay_form_code <= 6 and 0 <= bay_count <= 15):
            raise ValueError(f"invalid floors/bay in record {rec['key']}")
        if not (0 <= ground_code <= 7 and 0 <= roof_code <= 5 and 0 <= win_code <= 5 and 0 <= sock_mask <= 0x7F):
            raise ValueError(f"invalid ground/roof/window/sockets in record {rec['key']}")
        bay_byte = (bay_form_code & 0x0F) | ((bay_count & 0x0F) << 4)
        gr_byte = (ground_code & 0x0F) | ((roof_code & 0x0F) << 4)
        packed.append((key_int, wall, trim, floors, bay_byte, gr_byte, sock_mask, base_kind, win_code))

    packed.sort(key=lambda r: r[0])
    for prev, curr in zip(packed, packed[1:]):
        if prev[0] == curr[0]:
            raise ValueError(f"duplicate ARC1 key: 0x{curr[0]:016x}")

    out = bytearray(8 + len(packed) * ARC1_RECORD_BYTES)
    struct.pack_into("<II", out, 0, ARC1_MAGIC, len(packed))
    off = 8
    for row in packed:
        struct.pack_into("<QHHBBBBHH", out, off, *row)
        off += ARC1_RECORD_BYTES
    return bytes(out)


# ── Manifest, holdout checks, and batch baking ──
def outside_git(path):
    """Refuse any output path inside a git repository (trait packs key real SF footprints)."""
    full = Path(path).expanduser().resolve()
    if any((p / ".git").exists() for p in (full, *full.parents)):
        raise ValueError(f"{full} is inside a git repository. Write trait packs under ~/.village/ws4/traits.")
    return full


def load_priors_model(path):
    """Load a learned model dict from either `house_priors.py` output (`{model: ...}`) or a bare model JSON."""
    raw = json.loads(Path(path).expanduser().read_text())
    model = raw["model"] if isinstance(raw, dict) and "model" in raw and isinstance(raw["model"], dict) else raw
    if not isinstance(model, dict) or "tables" not in model or "contexts" not in model:
        raise ValueError(f"{path} is not a house_priors learned model")
    return model


def manifest_splits(census):
    """Return `{split_name: [buildings...]}` from either a pilot manifest (`splits`) or a flat city census (`buildings`)."""
    if "splits" in census:
        if all(s in census["splits"] for s in hc.SPLITS):
            return {name: hv.check_isolated(census, name) for name in census["splits"]}
        return {name: data["buildings"] for name, data in census["splits"].items()}
    if "buildings" in census:
        return {"all": census["buildings"]}
    raise ValueError("census manifest must contain 'splits' or 'buildings'")


def load_views_index(views_dirs, *, release=None, protected_splits=(), protected_ids=(), protected_hoods=()):
    """Map `{view_name: (rectified_path, rectified_mask_path)}` across views dirs, strictly refusing holdouts."""
    index = {}
    prot_splits = set(protected_splits)
    prot_ids = {hp.key_of(i) for i in protected_ids}
    prot_hoods = set(protected_hoods)
    for folder in views_dirs or ():
        root = Path(folder).expanduser()
        manifest_path = root if root.is_file() else root / "views-manifest.json"
        root_dir = manifest_path.parent
        data = json.loads(manifest_path.read_text())
        if release and data.get("release") and data["release"] != release:
            raise ValueError(f"{manifest_path} release {data['release']} differs from census release {release}")
        if data.get("split") in prot_splits:
            raise ValueError(f"{manifest_path} is of held-out/excluded split {data['split']!r}")
        for b in data.get("buildings", ()):
            if hp.key_of(b["id"]) in prot_ids or b.get("neighbourhood") in prot_hoods:
                raise ValueError(f"{manifest_path} contains held-out building {b['id']} ({b.get('neighbourhood')})")
            for f in b.get("fronts", ()):
                for v in f.get("views", ()):
                    files = v.get("files") or {}
                    if "rectified" in files and "rectified_mask" in files:
                        index[v["name"]] = (root_dir / files["rectified"], root_dir / files["rectified_mask"])
    return index


def load_calibrated_observations(paths, *, release=None, protected_splits=(), protected_ids=(), protected_hoods=()):
    """Load `{building_id_key: obs_row}` across observation manifests, strictly refusing holdouts and mocks."""
    out = {}
    prot_splits = set(protected_splits)
    prot_ids = {hp.key_of(i) for i in protected_ids}
    prot_hoods = set(protected_hoods)
    for path in paths or ():
        p = Path(path).expanduser()
        data = json.loads(p.read_text())
        if data.get("synthetic"):
            raise ValueError(f"{p} was made by the mock backend: refused for trait baking")
        if release and data.get("release") and data["release"] != release:
            raise ValueError(f"{p} release {data['release']} differs from census release {release}")
        if data.get("split") in prot_splits:
            raise ValueError(f"{p} is of held-out/excluded split {data['split']!r}")
        for b in data.get("buildings", ()):
            bk = hp.key_of(b["id"])
            if bk in prot_ids or b.get("neighbourhood") in prot_hoods:
                raise ValueError(f"{p} contains held-out building {b['id']} ({b.get('neighbourhood')})")
            out[bk] = b
    return out


def bake_traits(
    census,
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
):
    """Bake sorted deterministic `ARC1` trait records for target splits while enforcing ironclad holdout isolation."""
    if mode not in ("priors-only", "calibrated"):
        raise ValueError(f"unknown mode {mode!r}")
    if mode == "priors-only" and (observations_paths or views_dirs):
        raise ValueError("priors-only mode refuses --observations and --views-dir")

    all_splits = manifest_splits(census)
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

    # Verify the learned priors model never trained on any held-out or excluded building/neighbourhood.
    if priors_model is not None:
        trained = priors_model.get("trained_on") or []
        split_prot_ids = sorted({hp.key_of(b["id"]) for sname in prot_splits for b in all_splits.get(sname, ())})
        if trained and split_prot_ids:
            hp.refuse_holdout(trained, split_prot_ids, doing="baking")
        for tid in trained:
            tb = by_key.get(hp.key_of(tid))
            if tb is not None and tb.get("neighbourhood") in prot_hoods:
                raise ValueError(f"priors model trained_on includes {tid} in held-out neighbourhood {tb['neighbourhood']}")

    release = census.get("release")
    obs_by_key = {}
    view_files = {}
    if mode == "calibrated":
        obs_by_key = load_calibrated_observations(
            observations_paths,
            release=release,
            protected_splits=prot_splits,
            protected_ids=prot_ids,
            protected_hoods=prot_hoods,
        )
        view_files = load_views_index(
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
    stats = {
        "buildings": 0,
        "calibrated_buildings": 0,
        "crop_coloured_buildings": 0,
        "bayForm": Counter(),
        "ground": Counter(),
        "roofEdge": Counter(),
        "windowStyle": Counter(),
        "skin": Counter(),
    }
    for sname, b in selected:
        bk = hp.key_of(b["id"])
        is_protected = sname in prot_splits or bk in prot_id_set or b.get("neighbourhood") in prot_hood_set
        b_mode = "priors-only" if (mode == "priors-only" or is_protected) else "calibrated"
        rec, meta = bake_building_trait(
            b,
            priors_model=priors_model,
            obs_row=obs_by_key.get(bk) if b_mode == "calibrated" else None,
            view_files=view_files if b_mode == "calibrated" else None,
            mode=b_mode,
            min_views=min_views,
        )
        records.append(rec)
        stats["buildings"] += 1
        if meta["calibrated_fields"]:
            stats["calibrated_buildings"] += 1
        if meta["colour_source"] == "crop":
            stats["crop_coloured_buildings"] += 1
        for k in ("bayForm", "ground", "roofEdge", "windowStyle"):
            stats[k][rec[k]] += 1
        stats["skin"][meta["skin"]] += 1

    records.sort(key=lambda r: int(r["key"], 16))
    # Validate binary ARC1 encoding unconditionally (checks uniqueness, ascending order, enum bounds, u16/u8 ranges).
    arc1_bytes = encode_arc1_bytes(records)
    counts = {
        "buildings": stats["buildings"],
        "calibrated_buildings": stats["calibrated_buildings"],
        "crop_coloured_buildings": stats["crop_coloured_buildings"],
        "arc1_bytes": len(arc1_bytes),
        **{k: dict(sorted(stats[k].items(), key=lambda kv: (-kv[1], kv[0]))) for k in ("bayForm", "ground", "roofEdge", "windowStyle", "skin")},
    }
    payload = {
        "version": 1,
        "release": release,
        "mode": mode,
        "splits": target_splits,
        "holdout_splits": sorted({hp.HOLDOUT, *(holdout_splits or ())}),
        "exclude_splits": sorted(set(exclude_splits or ())),
        "holdout_neighbourhoods": prot_hoods,
        "counts": counts,
        "traits": records,
    }
    return payload, arc1_bytes


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    home = Path.home() / ".village/ws4"
    parser.add_argument("--manifest", type=Path, default=home / "census/pilot-manifest.json", help="census manifest JSON")
    parser.add_argument("--split", action="append", default=[], help="target split(s) to bake (default: all splits in manifest)")
    parser.add_argument("--priors-model", type=Path, help="learned priors JSON from house_priors.py")
    parser.add_argument("--observations", type=Path, nargs="+", default=[], help="house_observe.py observations.json files (calibrated mode only)")
    parser.add_argument("--views-dir", type=Path, nargs="+", default=[], help="house_views.py view directories for crop Lab colour sampling (calibrated mode only)")
    parser.add_argument("--holdout-split", action="append", default=[], help="holdout split(s) strictly excluded from observations/priors (noe_holdout is always protected)")
    parser.add_argument("--exclude-split", action="append", default=[], help="additional split(s) to exclude from observations/priors (e.g. clay_powell for blind tests)")
    parser.add_argument("--holdout-neighbourhood", action="append", default=[], help="additional neighbourhood(s) to hold out (Noe Valley is always protected)")
    parser.add_argument("--min-views", type=int, choices=(1, 2), default=1, help="minimum clean views per field in calibrated mode (default: 1)")
    parser.add_argument("--mode", choices=("priors-only", "calibrated"), default="priors-only")
    parser.add_argument("--out", type=Path, required=True, help="output .json or .arc1/.bin file outside git")
    args = parser.parse_args(argv)

    try:
        out = outside_git(args.out)
    except ValueError as e:
        raise SystemExit(str(e)) from None

    census = json.loads(args.manifest.expanduser().read_text())
    model = load_priors_model(args.priors_model) if args.priors_model else None
    payload, arc1_bytes = bake_traits(
        census,
        mode=args.mode,
        splits=args.split or None,
        priors_model=model,
        observations_paths=args.observations,
        views_dirs=args.views_dir,
        holdout_splits=[hp.HOLDOUT, *args.holdout_split],
        exclude_splits=args.exclude_split,
        holdout_neighbourhoods=[hc.HELD_OUT, *args.holdout_neighbourhood],
        min_views=args.min_views,
    )
    out.parent.mkdir(parents=True, exist_ok=True)
    part = out.with_suffix(out.suffix + ".part")
    if out.suffix.lower() in (".arc1", ".bin"):
        part.write_bytes(arc1_bytes)
        digest_hex = ho.digest(arc1_bytes)[:16]
    else:
        raw = hc.encoded(payload)
        part.write_bytes(raw)
        digest_hex = ho.digest(raw)[:16]
    part.replace(out)
    print(json.dumps(payload["counts"], indent=1))
    print(f"{out}  sha256 {digest_hex}")


if __name__ == "__main__":
    main()
