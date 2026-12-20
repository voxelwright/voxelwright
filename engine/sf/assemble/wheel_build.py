"""
Build a reusable, car-grade 3D wheel asset (`WHL1`, #1094) directly from a car's reference side view.

Reads `left.png` / `right.png` (or an explicit `--ref-image`), locates the wheel with balanced lower-flank
tyre detection and sub-pixel radial-symmetry center locking, folds the rim face into a clean rotational
sector (excluding the fixed brake caliper), extracts its parametric CAD spoke architecture (symmetry N,
single vs twin/V/Y-fork vs aero-blade topology, smooth arm centerlines & widths, finish class, rim lip,
hub/lug style, brake caliper colour), extrudes precision chamfered 3D spokes + turned hub/hex lugs +
ventilated brake rotor + sculpted 3D multi-piston caliper + rounded tyre into 3 outward-CCW indexed LODs
(`L0`, `L1`, `L2`) matching `engine/page/wheels.ts` (`VERT_FLOATS = 15`), runs programmatic quality gates,
and writes `<out>.bin` (`WHL1`) + `<meta>.json`.

Strictly zero real-world vehicle or wheel brand names in wheel IDs, filenames, or shipped JSON metadata.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import struct
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from wheelview import outline as wheelview_outline  # noqa: E402
import wheel_trace  # noqa: E402


def backdrop_mask(img_rgb: np.ndarray, tol: float = 26.0) -> np.ndarray:
    """True on border-connected background pixels matching each row's own border colour (handles studio floor gradients)."""
    h, w, _ = img_rgb.shape
    f = img_rgb.astype(np.float32)
    margin = max(4, min(14, w // 40))
    row_bg = np.median(np.concatenate([f[:, :margin, :], f[:, -margin:, :]], axis=1), axis=1)
    near = np.linalg.norm(f - row_bg[:, None, :], axis=-1) <= tol
    # Also allow top/bottom uniform border matches
    top_bg = np.median(f[:margin, :, :], axis=(0, 1))
    near |= np.linalg.norm(f - top_bg[None, None, :], axis=-1) <= tol * 0.85
    seed = np.zeros((h, w), dtype=bool)
    seed[0, :] = near[0, :]
    seed[-1, :] = near[-1, :]
    seed[:, 0] = near[:, 0]
    seed[:, -1] = near[:, -1]
    lbl, _ = ndimage.label(near)
    bg_labels = np.unique(lbl[seed])
    bg_labels = bg_labels[bg_labels > 0]
    return np.isin(lbl, bg_labels)

WHEEL_PACK_MAGIC = b"WHL1"
WHEEL_PACK_VERSION = 1
VERT_FLOATS = 15

# Finish kinds matching `engine/page/wheels.ts` exactly:
PLAIN = 0
TREAD = 1
SIDEWALL = 2
MACHINED = 3
ROTOR = 4
CAP_KIND = 5
PLAIN_RUBBER = 6
CLEARCOAT_ALLOY = 7

# Caliper angular span matching `engine/page/wheels.ts` (`CALIPER_A_RAD`, `CALIPER_B_RAD`).
CALIPER_A_RAD = 2.34
CALIPER_B_RAD = 3.16
# The smallest tyre, in pixels across, that a standalone single-view crop may be built from (#2097).
CROP_MIN_DIAMETER_PX = 175
CALIPER_CHROMA, CALIPER_SAT = 0.08, 0.45   # sRGB max-min, and its share of the max, that a painted caliper's pixels must show
# A caliper runs about 3 mm off the spokes and the barrel on a tight production wheel.
MIN_CALIPER_GAP_MM = 3.0

WHEEL_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$")

# FNV-1a 32-bit hashes of disallowed real-world automotive/wheel-maker tokens (matches `page/wheel-pack.ts`).
FORBIDDEN_TOKEN_HASHES = {
    0x0BB843B0, 0x0F6C49C3, 0x11586417, 0x13946AAE, 0x1432148D, 0x14981E49, 0x156816B9, 0x18DA2F12,
    0x19C6EB4D, 0x1BB4FE9C, 0x1D7A7B7A, 0x1E37F00E, 0x1E5A0074, 0x1F9DDC17, 0x20628BB9, 0x213D2F02,
    0x22F89336, 0x232C53D0, 0x2712F234, 0x2D80C9D6, 0x32A06A98, 0x34C28AA0, 0x3758B91C, 0x3A860F2A,
    0x3B95F850, 0x444757F5, 0x4D480050, 0x537801FD, 0x53AD6EA9, 0x551A7A0D, 0x560F4929, 0x595EF624,
    0x5D2040E3, 0x5E59781C, 0x64809865, 0x67BFB442, 0x69745F51, 0x6CABE59E, 0x6DBDFB63, 0x73C205BD,
    0x746683CC, 0x7598EB7F, 0x77F7CC88, 0x7D995897, 0x7FD2906A, 0x8689DBBC, 0x9A7842AF, 0xA0CDB297,
    0xA0FAC112, 0xA1552974, 0xA47B3DE4, 0xAEECCC61, 0xAFB63E28, 0xB153EE57, 0xBE1206A7, 0xC2C7E2D1,
    0xC3A4DCD6, 0xC4ED61CE, 0xCBCD2DCA, 0xCE06FAF1, 0xD18E87F6, 0xE1035853, 0xE111A487, 0xE18869DE,
    0xE9B0C8CD, 0xF2381A57, 0xFD3125E1,
}


def _fnv1a32(token: str) -> int:
    h = 0x811C9DC5
    for ch in token.encode("ascii", errors="ignore"):
        h ^= ch
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def assert_valid_wheel_id(wheel_id: str) -> str:
    if not isinstance(wheel_id, str) or not WHEEL_ID_RE.match(wheel_id):
        raise ValueError(f"invalid wheel id {wheel_id!r}: must match {WHEEL_ID_RE.pattern}")
    tokens = [t for t in re.split(r"[_-]+", wheel_id.lower()) if t]
    for tok in tokens:
        if _fnv1a32(tok) in FORBIDDEN_TOKEN_HASHES:
            raise ValueError(f"wheel id {wheel_id!r} contains a disallowed real-world brand token")
    if len(tokens) > 1 and _fnv1a32("".join(tokens)) in FORBIDDEN_TOKEN_HASHES:
        raise ValueError(f"wheel id {wheel_id!r} contains a disallowed real-world brand token")
    return wheel_id


def srgb_to_linear(v: np.ndarray | float) -> np.ndarray | float:
    arr = np.asarray(v, dtype=np.float64)
    out = np.where(arr <= 0.04045, arr / 12.92, np.power(np.clip((arr + 0.055) / 1.055, 0.0, 1.0), 2.4))
    return float(out) if np.ndim(v) == 0 else out


def rgb_luma(rgb: np.ndarray) -> np.ndarray:
    return 0.2126 * rgb[..., 0] + 0.7152 * rgb[..., 1] + 0.0722 * rgb[..., 2]


def _pick_side_views(ref_views: Path | None, ref_image: Path | None) -> list[Path]:
    if ref_image is not None:
        if not ref_image.exists():
            raise FileNotFoundError(f"reference image not found: {ref_image}")
        return [ref_image]
    if ref_views is None:
        raise ValueError("either --ref-views or --ref-image is required")
    paths = [p for name in ("left.png", "right.png", "side-left.png", "side-right.png", "side.png") if (p := ref_views / name).exists()]
    if not paths:
        raise FileNotFoundError(f"no left.png / right.png found in {ref_views}")
    return paths


def detect_wheel_circles(img_rgb: np.ndarray) -> list[dict]:
    """Locate front and rear wheels via `wheelview.outline` on backdrop-cleaned grey, then sub-pixel-lock hub symmetry."""
    h, w, _ = img_rgb.shape
    bg = backdrop_mask(img_rgb)
    car = ~bg
    ys, xs = np.where(car)
    if len(xs) < 100:
        raise RuntimeError("reference side view has no car silhouette")
    x0, x1 = int(xs.min()), int(xs.max())
    y0, y1 = int(ys.min()), int(ys.max())
    car_w = max(1, x1 - x0)
    sc = w / 2752.0

    lum = rgb_luma(img_rgb.astype(np.float32) / 255.0)
    # Run `wheelview.outline` on a <= 960 px downsampled greyscale copy (10x faster, identical <1 px accuracy!).
    ds = max(1.0, w / 960.0)
    if ds > 1.05:
        sw, sh = max(64, int(round(w / ds))), max(64, int(round(h / ds)))
        im_grey_full = np.where(bg, 255.0, lum * 255.0).astype(np.uint8)
        im_grey = np.asarray(Image.fromarray(im_grey_full).resize((sw, sh), Image.Resampling.BILINEAR), dtype=np.float32)
        bg_s = np.asarray(Image.fromarray((bg.astype(np.uint8) * 255)).resize((sw, sh), Image.Resampling.NEAREST)) > 127
        sx0, sx1, sy0 = int(round(x0 / ds)), int(round(x1 / ds)), int(round(y0 / ds))
        sc_w = max(1, sx1 - sx0)
    else:
        ds = 1.0
        sw, sh = w, h
        im_grey = np.where(bg, 255.0, lum * 255.0).astype(np.float32)
        bg_s = bg
        sx0, sx1, sy0, sc_w = x0, x1, y0, car_w
    sc = sw / 2752.0
    dark = (~bg_s) & (im_grey < 72.0)
    solid = ndimage.binary_fill_holes(dark)

    # Locate the two lower wheel runs (front & rear) cleanly across the lower 12% of the car silhouette.
    wheels = []
    for side_idx, (bx0, bx1) in enumerate((
        (sx0 + int(sc_w * 0.04), sx0 + int(sc_w * 0.44)),
        (sx0 + int(sc_w * 0.56), sx0 + int(sc_w * 0.96)),
    )):
        sub = solid[:, bx0:bx1]
        rows_with_dark = np.where(sub.sum(axis=1) >= max(8, int(sc_w * 0.03)))[0]
        if not len(rows_with_dark):
            continue
        floor = int(rows_with_dark[-1])
        probe_y = max(sy0, floor - max(5, int(round(20 * sc))))
        xs_run = np.nonzero(solid[probe_y, bx0:bx1])[0] + bx0
        if len(xs_run) < max(10, int(sc_w * 0.04)):
            continue
        runs = [r for r in np.split(xs_run, np.where(np.diff(xs_run) > 4)[0] + 1) if len(r) >= max(10, int(sc_w * 0.04))]
        if not runs:
            continue
        run = max(runs, key=len)
        a, b = int(run.min()), int(run.max())
        half = max(8.0, (b - a) / 2.0)
        mid_a, mid_b = int(a + half * 0.4), int(b - half * 0.4)
        floor_rows = np.nonzero(dark[:, max(0, mid_a) : min(sw, max(mid_a + 1, mid_b))].any(axis=1))[0]
        if len(floor_rows):
            floor = int(floor_rows[-1])
        ocx_s, ocy_s, oR_s, oscore, _ = wheelview_outline(im_grey, a, b, floor, sc)
        # Scale back to full-res image coordinates and clamp radius to realistic automotive proportions.
        r_lo = max(24.0, car_w * 0.065)
        r_hi = max(r_lo + 14.0, car_w * 0.125)
        r0 = float(np.clip(oR_s * ds, r_lo, r_hi))
        cx0, cy0 = float(ocx_s * ds), float(ocy_s * ds)

        # Sub-pixel hub center lock within +-6% R of the tyre outline center using 120-angle high-pass + dark-channel symmetry.
        th_sym = np.linspace(0.0, 2.0 * math.pi, 120, endpoint=False)
        r_sym = np.linspace(0.18, 0.62, 14) * r0
        ca_s, sa_s = np.cos(th_sym)[None, :], np.sin(th_sym)[None, :]
        rs_col = r_sym[:, None]
        max_shift = max(6.0, r0 * 0.085)

        def hub_sym_score(cx: float, cy: float) -> float:
            d2 = (cx - cx0) ** 2 + (cy - cy0) ** 2
            if d2 > max_shift * max_shift:
                return -1e9
            xs_ = np.clip(cx + rs_col * ca_s, 0, w - 1)
            ys_ = np.clip(cy + rs_col * sa_s, 0, h - 1)
            strip = ndimage.map_coordinates(lum, [ys_, xs_], order=1, mode="nearest")
            best_s = -1e9
            for mode in (0, 1):
                s0 = strip if mode == 0 else np.clip(strip, 0.0, 0.26)
                hp = s0 - ndimage.uniform_filter1d(s0, size=19, axis=1, mode="wrap")
                row_std = np.maximum(np.std(hp, axis=1, keepdims=True), 1e-4)
                norm = hp / row_std
                for cand_n in (5, 6, 7):
                    shift = 120 // cand_n
                    c1 = np.mean(norm * np.roll(norm, shift, axis=1))
                    c2 = np.mean(norm * np.roll(norm, 2 * shift, axis=1))
                    s = 0.5 * (c1 + c2)
                    if s > best_s:
                        best_s = float(s)
            return best_s - 0.10 * (d2 / (max_shift * max_shift))

        best_cx, best_cy = cx0, cy0
        best_sym = hub_sym_score(cx0, cy0)
        for step, span in ((2.5, max_shift), (0.75, 2.5)):
            cur_cx, cur_cy = best_cx, best_cy
            for dy in np.arange(-span, span + 0.01, step):
                for dx in np.arange(-span, span + 0.01, step):
                    sc_ = hub_sym_score(cur_cx + dx, cur_cy + dy)
                    if sc_ > best_sym:
                        best_sym = sc_
                        best_cx = cur_cx + dx
                        best_cy = cur_cy + dy
        wheels.append({
            "cx": float(best_cx),
            "cy": float(best_cy),
            "r": float(r0),
            "score": float(oscore),
            "side": side_idx,
        })
    return wheels


def crop_wheel_circle(img_rgb: np.ndarray) -> dict:
    """The one wheel of a standalone crop: centre and radius off the tyre's silhouette against the backdrop around it."""
    lbl, n = ndimage.label(ndimage.binary_fill_holes(~backdrop_mask(img_rgb)))
    if not n:
        raise RuntimeError("wheel crop has no silhouette against its backdrop")
    wheel = lbl == 1 + int(np.argmax(np.bincount(lbl.ravel())[1:]))
    ys, xs = np.where(wheel)
    w, h = int(xs.max() - xs.min()) + 1, int(ys.max() - ys.min()) + 1
    d = 0.5 * (w + h)
    if d < CROP_MIN_DIAMETER_PX:
        raise RuntimeError(f"wheel crop's tyre is {d:.0f} px across, under {CROP_MIN_DIAMETER_PX} px")
    fill = float(wheel.sum()) / (math.pi * d * d / 4.0)
    if max(w, h) > 1.1 * min(w, h) or not 0.88 <= fill <= 1.08:
        raise RuntimeError(f"wheel crop is not one round wheel clear of its edges ({w}x{h} px, {fill:.2f} of its circle)")
    return {"cx": 0.5 * float(xs.min() + xs.max()), "cy": 0.5 * float(ys.min() + ys.max()), "r": 0.5 * d, "score": 1.0, "side": 0}


def sample_polar(img_rgb: np.ndarray, cx: float, cy: float, r_tyre: float, nr: int = 128, na: int = 360) -> np.ndarray:
    """Sample `(nr, na, 3)` float32 sRGB [0,1] in polar coordinates `(r in [0, 1.0], theta in [0, 2*pi))`."""
    radii = np.linspace(0.0, 1.0, nr, dtype=np.float32)[:, None] * r_tyre
    angles = np.linspace(0.0, 2.0 * math.pi, na, endpoint=False, dtype=np.float32)[None, :]
    xs = cx + radii * np.cos(angles)
    ys = cy + radii * np.sin(angles)
    out = np.empty((nr, na, 3), dtype=np.float32)
    h, w, _ = img_rgb.shape
    xs_c = np.clip(xs, 0.0, w - 1.0)
    ys_c = np.clip(ys, 0.0, h - 1.0)
    for c in range(3):
        out[..., c] = ndimage.map_coordinates(img_rgb[..., c].astype(np.float32) / 255.0, [ys_c, xs_c], order=1, mode="nearest")
    return out


def analyze_wheel_reference(
    polar: np.ndarray,
    *,
    spoke_override: int | None = None,
    rim_share_override: float | None = None,
    style_override: str | None = None,
) -> dict:
    """Extract spoke count N, rim share, parametric spoke architecture, finish class, lip, lug style, and caliper."""
    nr, na, _ = polar.shape
    lum = rgb_luma(polar)
    r_frac = np.linspace(0.0, 1.0, nr)

    # 1. Measure rim share (outer rim lip radius / outer tyre radius).
    rim_share_clamped = False
    if rim_share_override is not None:
        rim_share = float(np.clip(rim_share_override, 0.50, 0.84))
    else:
        ring_p85 = np.percentile(lum, 85, axis=1)
        ring_p95 = np.percentile(lum, 95, axis=1)
        ring_std = np.std(lum, axis=1)
        tyre_outer_lum = float(np.median(lum[int(nr * 0.84) : int(nr * 0.94)]))
        bright_thresh = max(tyre_outer_lum + 0.08, 0.22)
        candidates = np.where(
            (r_frac >= 0.56) & (r_frac <= 0.82) & ((ring_p85 > bright_thresh) | (ring_p95 > bright_thresh + 0.06))
        )[0]
        if len(candidates) > 0:
            raw_rim = float(r_frac[int(candidates[-1])]) + 0.014
        else:
            grad = -np.gradient(ring_std)
            band = (r_frac >= 0.56) & (r_frac <= 0.78)
            idx_band = np.where(band)[0]
            raw_rim = float(r_frac[idx_band[int(np.argmax(grad[idx_band]))]]) if len(idx_band) else 0.68
        rim_share = float(np.clip(raw_rim, 0.56, 0.80))
        rim_share_clamped = abs(rim_share - raw_rim) > 1e-4

    # 2. Detect brake caliper (saturated coloured region in rotor band) BEFORE folding spokes.
    # Calipers sit in wheel-cavity shadow in photos, so lower saturation/value floors catch navy-blue & dark-red calipers,
    # then normalize the painted caliper's peak albedo to realistic automotive gloss paint so it isn't double-shadowed in 3D.
    r_cal_lo, r_cal_hi = int(nr * rim_share * 0.44), int(nr * rim_share * 0.90)
    cal_band = polar[r_cal_lo:r_cal_hi]
    cmax = cal_band.max(axis=-1)
    cmin = cal_band.min(axis=-1)
    sat = (cmax - cmin) / np.maximum(cmax, 1e-4)
    cal_mask = (sat > 0.25) & (cmax > 0.14) & ((cmax - cmin) > 0.045)
    cal_angle_mask = np.zeros(na, dtype=bool)
    caliper_rgb_lin = [0.10, 0.105, 0.11]
    caliper_vivid = False
    # Paint has a colour of its own. Cavity shadow, brake dust and a tinted backdrop through the windows are drab, and lifting one
    # to paint reflectance made a cream caliper that read as sky through the spokes (#2098).
    if int(np.sum(cal_mask)) >= 10:
        col_hits = np.sum(cal_mask, axis=0)
        smooth_hits = ndimage.uniform_filter1d(col_hits.astype(np.float32), size=11, mode="wrap")
        peak_col = int(np.argmax(smooth_hits))
        px = cal_band[cal_mask]
        px_sat = (px.max(axis=-1) - px.min(axis=-1)) / np.maximum(px.max(axis=-1), 1e-4)
        med_srgb = np.median(px[px_sat >= np.percentile(px_sat, 65)], axis=0)
        chroma = float(med_srgb.max() - med_srgb.min())
        if smooth_hits[peak_col] > 0.9 and chroma >= CALIPER_CHROMA and chroma >= CALIPER_SAT * float(med_srgb.max()):
            dist_ang = np.minimum((np.arange(na) - peak_col) % na, (peak_col - np.arange(na)) % na)
            cal_angle_mask = dist_ang <= int(na * 0.11)
            lin = np.array([float(srgb_to_linear(c)) for c in np.clip(med_srgb, 0.0, 1.0)], dtype=np.float64)
            peak = float(np.max(lin))
            if peak > 1e-4:
                # Lift shadowed photo sample to calibrated gloss caliper paint reflectance (0.68..0.78 peak).
                target_peak = 0.78 if (lin[0] > 0.4 * peak and lin[1] > 0.35 * peak) else 0.66
                lin = np.clip(lin * (target_peak / peak), 0.015, 0.88)
            caliper_rgb_lin = [float(c) for c in lin]
            caliper_vivid = True

    # 3. Detect rotational symmetry N (5, 6, 7, 8, 10) via caliper-immune trimmed median-folded fit.
    r_sp_lo, r_sp_hi = int(nr * rim_share * 0.28), int(nr * rim_share * 0.88)
    band_full = lum[r_sp_lo:r_sp_hi].copy()
    band_hp = band_full - ndimage.uniform_filter1d(band_full, size=45, axis=1, mode="wrap")
    band_hp = band_hp / np.maximum(np.std(band_hp, axis=1, keepdims=True), 1e-4)
    band_dark = np.clip(band_full, 0.0, 0.26)
    band_dark = band_dark - ndimage.uniform_filter1d(band_dark, size=45, axis=1, mode="wrap")
    band_dark = band_dark / np.maximum(np.std(band_dark, axis=1, keepdims=True), 1e-4)

    def sym_fit(sig: np.ndarray, n_cand: int) -> float:
        per = na / float(n_cand)
        cols = np.arange(int(round(per)), dtype=np.float32)
        copies = []
        for k in range(n_cand):
            ang_idx = (cols + k * per) % na
            in_cal = cal_angle_mask[np.round(ang_idx).astype(np.int32) % na]
            c = np.empty((sig.shape[0], len(cols)), dtype=np.float32)
            for row in range(sig.shape[0]):
                c[row] = np.interp(ang_idx, np.arange(na), sig[row], period=na)
            c[:, in_cal] = np.nan
            copies.append(c)
        stack = np.stack(copies, axis=0)
        med = np.nanmedian(stack, axis=0)
        med = np.where(np.isfinite(med), med, 0.0)
        var_med = float(np.var(med))
        var_tot = float(np.var(sig))
        return var_med / max(var_tot, 1e-6)

    if spoke_override is not None:
        spoke_count = int(spoke_override)
    else:
        scores = {}
        for n_cand in (5, 6, 7, 8, 10):
            s_full = sym_fit(band_hp, n_cand)
            s_dark = sym_fit(band_dark, n_cand)
            s = max(s_full, s_dark)
            if n_cand == 10:
                s *= 0.90  # prefer 5 twin-spokes over 10 unless strictly 10-fold
            scores[n_cand] = s
        spoke_count = max(scores, key=scores.get)

    # 4. Fold the polar image over `spoke_count` sectors (NaN-masked over caliper wedge).
    sector_na = 144
    per = na / float(spoke_count)
    cols = np.linspace(0.0, per, sector_na, endpoint=False, dtype=np.float32)
    fold_copies = []
    for k in range(spoke_count):
        ang_idx = (cols + k * per) % na
        in_cal = cal_angle_mask[np.round(ang_idx).astype(np.int32) % na]
        c = np.empty((nr, sector_na, 3), dtype=np.float32)
        for ch in range(3):
            for row in range(nr):
                c[row, :, ch] = np.interp(ang_idx, np.arange(na), polar[row, :, ch], period=na)
        if np.any(in_cal):
            c[r_cal_lo:r_cal_hi, in_cal, :] = np.nan
        fold_copies.append(c)
    fold_rgb = np.nanmedian(np.stack(fold_copies, axis=0), axis=0)
    fold_rgb = np.where(np.isfinite(fold_rgb), fold_rgb, 0.08).astype(np.float32)
    fold_lum = rgb_luma(fold_rgb)

    # 5. Classify surface finish from inner spoke root, outer rim lip, and overall face luminance.
    in_lo, in_hi = int(nr * rim_share * 0.28), int(nr * rim_share * 0.45)
    mid_lo, mid_hi = int(nr * rim_share * 0.46), int(nr * rim_share * 0.84)
    # Check outer rim lip brightness across [0.84..1.14]*rim_share (deep-dish polished chrome lips sit at outer rim edge).
    lip_lo, lip_hi = int(nr * rim_share * 0.84), min(nr, int(nr * min(0.88, rim_share * 1.14)))
    in_lum = fold_lum[in_lo:in_hi]
    mid_lum = fold_lum[mid_lo:mid_hi]
    lip_lum = fold_lum[lip_lo:lip_hi]

    in_p90 = float(np.percentile(in_lum, 90))
    in_med = float(np.median(in_lum))
    mid_p85 = float(np.percentile(mid_lum, 85))
    mid_p92 = float(np.percentile(mid_lum, 92))
    mid_p15 = float(np.percentile(mid_lum, 15))
    lip_ring_med = np.median(lip_lum, axis=1) if lip_lum.size else np.array([0.0])
    lip_p85 = float(np.percentile(lip_lum, 85)) if lip_lum.size else 0.0
    lip_ring_peak = float(np.max(lip_ring_med))

    dark_on_bright_rotor = (in_p90 < 0.34) and (mid_p85 > in_med + 0.08)
    has_polished_lip = (lip_ring_peak > 0.46 or lip_p85 > 0.54) and (in_p90 < 0.34)

    if style_override:
        style = style_override
    elif in_p90 >= 0.34 and mid_p92 >= 0.48:
        style = "two-tone-machined" if mid_p15 < 0.14 else "silver-alloy"
    elif in_p90 >= 0.24 and not dark_on_bright_rotor:
        style = "graphite-alloy"
    elif has_polished_lip:
        style = "gloss-black-polished-lip"
    else:
        style = "gloss-black"

    # Sample cap color (inner 12% of rim).
    cap_rgb = np.median(fold_rgb[: max(3, int(nr * rim_share * 0.12))], axis=(0, 1))
    cap_lin = [float(srgb_to_linear(c)) for c in np.clip(cap_rgb, 0.02, 0.92)]

    # 6. Build crisp radial-band spoke salience S(r, theta) in [0, 1].
    # On dark-on-bright-rotor wheels, spokes are darker than the exposed silver brake rotor.
    # Otherwise, spokes are brighter than the deep shadowed windows/cavities.
    sal = np.zeros_like(fold_lum, dtype=np.float32)
    for row in range(in_lo, lip_lo):
        ring = fold_lum[row]
        p15 = float(np.percentile(ring, 15))
        p88 = float(np.percentile(ring, 88))
        span = max(p88 - p15, 0.045)
        if dark_on_bright_rotor and row >= mid_lo:
            sal[row] = np.clip((p88 - ring) / span, 0.0, 1.0)
        elif dark_on_bright_rotor:
            # Near hub root, dark spokes still stand slightly brighter than deep lug holes or darker than rotor edge.
            sal[row] = np.clip((p88 - ring) / span, 0.0, 1.0)
        else:
            sal[row] = np.clip((ring - p15) / span, 0.0, 1.0)
    sal = ndimage.gaussian_filter(sal, sigma=(1.2, 1.6), mode=("nearest", "wrap"))

    # 7. Auto-align sector phase so primary mirror symmetry plane is centered at column 0 (and spoke/Y-stem at theta=0!).
    band_sal = sal[int(nr * rim_share * 0.36) : int(nr * rim_share * 0.86)]
    inner_sal = sal[int(nr * rim_share * 0.32) : int(nr * rim_share * 0.56)]
    half_col = sector_na // 2
    best_shift = 0
    best_mirror = -1e9
    for sh in range(half_col):
        rolled = np.roll(band_sal, -sh, axis=1)
        mir = rolled[:, ::-1]
        corr = float(np.mean(rolled * mir))
        if corr > best_mirror:
            best_mirror = corr
            best_shift = sh
    # Between the two mirror axes (best_shift vs best_shift + half_col), pick the one with HIGHER spoke salience at theta=0!
    c0 = np.roll(inner_sal, -best_shift, axis=1)
    c1 = np.roll(inner_sal, -(best_shift + half_col), axis=1)
    w_band = max(4, sector_na // 8)
    m0 = float(np.mean(c0[:, :w_band]) + np.mean(c0[:, -w_band:]))
    m1 = float(np.mean(c1[:, :w_band]) + np.mean(c1[:, -w_band:]))
    if m1 > m0:
        best_shift = (best_shift + half_col) % sector_na
    sal_al = np.roll(sal, -best_shift, axis=1)
    fold_al = np.roll(fold_rgb, -best_shift, axis=1)
    fold_lum_al = np.roll(fold_lum, -best_shift, axis=1)

    # Shift so theta = 0 is at the middle index `half_col` covering [-half_sec, +half_sec).
    sal_c = np.roll(sal_al, half_col, axis=1)
    lum_c = np.roll(fold_lum_al, half_col, axis=1)
    sal_sym = 0.5 * (sal_c + sal_c[:, ::-1])
    half_sec_rad = math.pi / float(spoke_count)

    # 8. Extract parametric CAD spoke curves across 5 radial stations in [0.38, 0.84] * rim_share.
    stations_u = np.array([0.38, 0.50, 0.62, 0.74, 0.84], dtype=np.float32)
    right_angles = np.linspace(0.0, half_sec_rad, half_col, endpoint=False)

    center_vals = []
    off_peaks = []
    peak_thetas = []
    peak_widths = []
    single_widths = []

    for su in stations_u:
        row = int(np.clip(round(su * rim_share * nr), in_lo, lip_lo - 1))
        prof = sal_sym[row, half_col:]  # theta in [0, half_sec_rad)
        c_val = float(np.mean(prof[: max(2, int(half_col * 0.10))]))
        off_slice = prof[int(half_col * 0.14) : int(half_col * 0.86)]
        p_idx_rel = int(np.argmax(off_slice))
        p_idx = int(half_col * 0.14) + p_idx_rel
        p_val = float(off_slice[p_idx_rel])
        center_vals.append(c_val)
        off_peaks.append(p_val)
        peak_thetas.append(float(right_angles[p_idx]))

        # Local half-width around off-center peak (FWHM).
        thresh = 0.50 * p_val
        lo_i = p_idx
        while lo_i > 0 and prof[lo_i] > thresh:
            lo_i -= 1
        hi_i = p_idx
        while hi_i < half_col - 1 and prof[hi_i] > thresh:
            hi_i += 1
        hw = 0.5 * (hi_i - lo_i) * (half_sec_rad / half_col)
        peak_widths.append(float(hw))

        # Single-spoke half-width from theta=0 outward.
        s_thresh = 0.48 * max(c_val, 0.25)
        s_hi = 0
        while s_hi < half_col - 1 and prof[s_hi] > s_thresh:
            s_hi += 1
        single_widths.append(float(s_hi * (half_sec_rad / half_col)))

    # Decide topology: single spoke vs twin/V/Y spoke.
    outer_center = float(np.mean(center_vals[2:]))
    outer_off = float(np.mean(off_peaks[2:]))
    inner_center = float(np.mean(center_vals[:2]))
    is_twin = (outer_off > outer_center + 0.08) or (
        style == "two-tone-machined" and outer_off > outer_center - 0.04
    )

    # Check if two-tone wheel has a closed recessed aero pocket inside the sector (e.g. aero turbine/petal wheel).
    has_aero_pocket = False
    if style == "two-tone-machined" and is_twin:
        win_cols = np.abs(np.arange(sector_na) - half_col) < int(half_col * 0.28)
        win_lum = float(np.median(lum_c[mid_lo:mid_hi, win_cols]))
        # Closed aero wheels have deep dark matte-black triangular infill pockets and no vivid sports brake caliper.
        if (not caliper_vivid) and (win_lum < 0.09):
            has_aero_pocket = True

    if is_twin:
        # Smooth monotonic linear fit for arm centerline theta_c(u) and half-width w(u).
        u_norm = (stations_u - stations_u[0]) / (stations_u[-1] - stations_u[0])
        slope_t, inter_t = np.polyfit(u_norm, np.array(peak_thetas), 1)
        # Y-spokes flare outward cleanly; parallel/V-twin stay nearly straight or flare gently.
        theta_hub = float(np.clip(inter_t, 0.14 * half_sec_rad, 0.52 * half_sec_rad))
        theta_rim = float(np.clip(inter_t + slope_t, max(theta_hub, 0.26 * half_sec_rad), 0.72 * half_sec_rad))
        # Determine if Y-fork (joins into one stem at hub) vs V-twin (separate arms from hub).
        y_fork = (inner_center > outer_center + 0.08) or (theta_rim - theta_hub > 0.14 * half_sec_rad)
        if y_fork:
            theta_hub = min(theta_hub, 0.17 * half_sec_rad)
        # Keep arm width physically realistic & razor-crisp (never pinched needles, never blobby paddles).
        raw_w = float(np.median(peak_widths[1:4]))
        min_w = 0.052 if spoke_count <= 5 else 0.044
        max_w = 0.105 if spoke_count <= 5 else 0.085
        w_hub = float(np.clip(raw_w * 0.82, min_w * 0.95, max_w * 0.95))
        w_rim = float(np.clip(raw_w * 0.68, min_w * 0.80, max_w * 0.82))
        if has_aero_pocket:
            # Aero blades have crisp machined perimeter ribs framing the recessed dark aero pocket.
            theta_hub = 0.20 * half_sec_rad
            theta_rim = 0.44 * half_sec_rad
            w_hub = 0.056
            w_rim = 0.048
        spoke_arch = {
            "topology": "aero-twin" if has_aero_pocket else ("y-fork" if y_fork else "v-twin"),
            "arms": 2,
            "theta_hub": round(theta_hub, 4),
            "theta_rim": round(theta_rim, 4),
            "w_hub": round(w_hub, 4),
            "w_rim": round(w_rim, 4),
            "aero_pocket": has_aero_pocket,
        }
    else:
        w_hub = float(np.clip(np.median(single_widths[:2]) * 0.85, 0.095, 0.23 * half_sec_rad))
        w_rim = float(np.clip(np.median(single_widths[2:]) * 0.78, 0.072, 0.19 * half_sec_rad))
        spoke_arch = {
            "topology": "single",
            "arms": 1,
            "theta_hub": 0.0,
            "theta_rim": 0.0,
            "w_hub": round(w_hub, 4),
            "w_rim": round(w_rim, 4),
            "aero_pocket": False,
        }

    # 9. Detect center-lock race hub vs 5/6-lug street hub.
    lug_band = fold_lum[int(nr * rim_share * 0.14) : int(nr * rim_share * 0.30)]
    lug_ang_var = float(np.mean(np.std(lug_band, axis=1)))
    center_lock = (style == "graphite-alloy") and (lug_ang_var < 0.045)

    # 10. Detect tyre tread profile (chunky block tread for high-sidewall off-road wheels).
    tread = "block" if rim_share <= 0.64 else "rib"
    shoulder = 0.82 if rim_share <= 0.64 else 0.34

    # 11. Calibrated linear PBR material palette per finish class.
    if style == "two-tone-machined":
        base_col = [0.80, 0.82, 0.85]
        side_col = [0.045, 0.048, 0.054]
        lip_col = [0.76, 0.78, 0.82]
        top_kind, side_kind, lip_kind = MACHINED, CLEARCOAT_ALLOY, MACHINED
        met, rgh, coat = 0.94, 0.16, 0.75
        side_met, side_rgh = 0.12, 0.18
    elif style == "silver-alloy":
        base_col = [0.68, 0.70, 0.74]
        side_col = [0.46, 0.48, 0.52]
        lip_col = [0.76, 0.78, 0.82]
        top_kind, side_kind, lip_kind = MACHINED, MACHINED, MACHINED
        met, rgh, coat = 0.92, 0.18, 0.65
        side_met, side_rgh = 0.88, 0.24
    elif style == "graphite-alloy":
        base_col = [0.36, 0.38, 0.42]
        side_col = [0.22, 0.24, 0.27]
        lip_col = [0.46, 0.48, 0.52]
        top_kind, side_kind, lip_kind = MACHINED, CLEARCOAT_ALLOY, MACHINED
        met, rgh, coat = 0.90, 0.20, 0.60
        side_met, side_rgh = 0.78, 0.26
    elif style == "gloss-black-polished-lip":
        base_col = [0.055, 0.058, 0.064]
        side_col = [0.038, 0.040, 0.045]
        lip_col = [0.88, 0.90, 0.94]
        top_kind, side_kind, lip_kind = CLEARCOAT_ALLOY, CLEARCOAT_ALLOY, MACHINED
        met, rgh, coat = 0.18, 0.17, 0.92
        side_met, side_rgh = 0.14, 0.22
    else:  # gloss-black / satin-black
        satin = tread == "block"
        base_col = [0.090, 0.095, 0.102] if satin else [0.062, 0.066, 0.072]
        side_col = [0.058, 0.062, 0.068] if satin else [0.040, 0.042, 0.048]
        lip_col = [0.115, 0.120, 0.128] if satin else [0.105, 0.110, 0.118]
        top_kind = PLAIN if satin else CLEARCOAT_ALLOY
        side_kind = PLAIN if satin else CLEARCOAT_ALLOY
        lip_kind = CLEARCOAT_ALLOY
        met = 0.24 if satin else 0.20
        rgh = 0.36 if satin else 0.18
        coat = 0.30 if satin else 0.88
        side_met, side_rgh = met * 0.8, rgh + 0.06

    # Measure diffuse colours in the folded crop. Use the middle of the
    # sidewall, avoiding the lip, lettering and outside background. At the
    # spoke roots reject deep holes and the specular peak. A style override
    # keeps the authored finish, independent of the original photograph.
    wall = fold_lum[(r_frac > rim_share + (1-rim_share)*.35) & (r_frac < .94)]
    tyre_luma = float(np.median(wall))
    rubber = float(np.clip(srgb_to_linear(tyre_luma)*.23, .0025, .014))
    metal_luma = float(np.percentile(in_lum, 70))
    if not style_override:
        limits = (.14, .70) if style in ("two-tone-machined", "silver-alloy") else (.015, .14)
        # The bright spoke sample already includes the studio reflection.
        # Graphite gets a satin finish. The machined shader adds a second
        # polished highlight which is only present on bright alloy.
        target = float(np.clip(srgb_to_linear(metal_luma) * (.43 if style == 'graphite-alloy' else 1.), *limits))
        gain = target / float(rgb_luma(np.array(base_col)))
        def corrected(col):
            return [round(float(v), 5) for v in np.clip(np.array(col) * gain, .004, .94)]
        base_col, side_col = corrected(base_col), corrected(side_col)
        if style != "gloss-black-polished-lip":
            lip_col = corrected(lip_col)
        if style == 'graphite-alloy':
            top_kind = side_kind = lip_kind = PLAIN
            rgh, side_rgh = .34, .40

    return {
        "rim_share": round(rim_share, 4),
        "rubber": rubber,
        "reference": dict(sidewall=round(tyre_luma, 4), spoke=round(metal_luma, 4)),
        "rim_share_clamped": rim_share_clamped,
        "spoke_count": int(spoke_count),
        "style": style,
        "arch": spoke_arch,
        "center_lock": center_lock,
        "tread": tread,
        "shoulder": round(shoulder, 3),
        "lettering": True,
        "caliper": [round(c, 4) for c in caliper_rgb_lin],
        "caliper_vivid": caliper_vivid,
        "caliper_angles": cal_angle_mask,
        "cap": [round(c, 4) for c in cap_lin],
        "finish": {
            "color": base_col,
            "sideColor": side_col,
            "lipColor": lip_col,
            "metallic": met,
            "roughness": rgh,
            "clearcoat": coat,
            "topKind": top_kind,
            "sideKind": side_kind,
            "lipKind": lip_kind,
            "sideMetallic": side_met,
            "sideRoughness": side_rgh,
        },
        "fold_rgb": fold_al,
    }


class MeshBuilder:
    """Outward-CCW indexed vertex/triangle builder matching `engine/page/wheels.ts` (`VERT_FLOATS = 15`)."""

    def __init__(self) -> None:
        self.verts: list[float] = []
        self.tris: list[int] = []

    @property
    def vert_count(self) -> int:
        return len(self.verts) // VERT_FLOATS

    def add_vert(
        self,
        pos: tuple[float, float, float],
        nrm: tuple[float, float, float],
        col: tuple[float, float, float],
        *,
        spins: float = 1.0,
        glow: float = 0.0,
        met: float = 0.0,
        rgh: float = 0.5,
        kind: int = PLAIN,
        along: float = 0.0,
    ) -> int:
        nx, ny, nz = nrm
        nl = math.sqrt(nx * nx + ny * ny + nz * nz)
        if nl < 1e-7:
            nx, ny, nz = 0.0, 0.0, 1.0
        else:
            nx, ny, nz = nx / nl, ny / nl, nz / nl
        idx = self.vert_count
        self.verts.extend((
            float(pos[0]), float(pos[1]), float(pos[2]),
            float(nx), float(ny), float(nz),
            float(col[0]), float(col[1]), float(col[2]),
            float(spins), float(glow), float(met), float(rgh),
            float(kind), float(along),
        ))
        return idx

    def add_tri(self, i0: int, i1: int, i2: int) -> None:
        if i0 == i1 or i1 == i2 or i2 == i0:
            return
        o0, o1, o2 = i0 * VERT_FLOATS, i1 * VERT_FLOATS, i2 * VERT_FLOATS
        ax, ay, az = self.verts[o0], self.verts[o0 + 1], self.verts[o0 + 2]
        bx, by, bz = self.verts[o1], self.verts[o1 + 1], self.verts[o1 + 2]
        cx, cy, cz = self.verts[o2], self.verts[o2 + 1], self.verts[o2 + 2]
        ex1, ey1, ez1 = bx - ax, by - ay, bz - az
        ex2, ey2, ez2 = cx - ax, cy - ay, cz - az
        gx = ey1 * ez2 - ez1 * ey2
        gy = ez1 * ex2 - ex1 * ez2
        gz = ex1 * ey2 - ey1 * ex2
        area2 = gx * gx + gy * gy + gz * gz
        if area2 < 1e-13:
            return
        nx = self.verts[o0 + 3] + self.verts[o1 + 3] + self.verts[o2 + 3]
        ny = self.verts[o0 + 4] + self.verts[o1 + 4] + self.verts[o2 + 4]
        nz = self.verts[o0 + 5] + self.verts[o1 + 5] + self.verts[o2 + 5]
        if gx * nx + gy * ny + gz * nz < 0.0:
            self.tris.extend((i0, i2, i1))
        else:
            self.tris.extend((i0, i1, i2))

    def add_quad_flat(
        self,
        p0: tuple[float, float, float],
        p1: tuple[float, float, float],
        p2: tuple[float, float, float],
        p3: tuple[float, float, float],
        col: tuple[float, float, float],
        *,
        out_hint: tuple[float, float, float],
        spins: float = 1.0,
        glow: float = 0.0,
        met: float = 0.0,
        rgh: float = 0.5,
        kind: int = PLAIN,
        along: float = 0.0,
    ) -> None:
        e1 = (p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2])
        e2 = (p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2])
        nx = e1[1] * e2[2] - e1[2] * e2[1]
        ny = e1[2] * e2[0] - e1[0] * e2[2]
        nz = e1[0] * e2[1] - e1[1] * e2[0]
        nl = math.sqrt(nx * nx + ny * ny + nz * nz)
        if nl < 1e-9:
            return
        nx, ny, nz = nx / nl, ny / nl, nz / nl
        if nx * out_hint[0] + ny * out_hint[1] + nz * out_hint[2] < 0.0:
            nx, ny, nz = -nx, -ny, -nz
            p1, p3 = p3, p1
        n = (nx, ny, nz)
        v0 = self.add_vert(p0, n, col, spins=spins, glow=glow, met=met, rgh=rgh, kind=kind, along=along)
        v1 = self.add_vert(p1, n, col, spins=spins, glow=glow, met=met, rgh=rgh, kind=kind, along=along)
        v2 = self.add_vert(p2, n, col, spins=spins, glow=glow, met=met, rgh=rgh, kind=kind, along=along)
        v3 = self.add_vert(p3, n, col, spins=spins, glow=glow, met=met, rgh=rgh, kind=kind, along=along)
        self.add_tri(v0, v1, v2)
        self.add_tri(v0, v2, v3)

    def add_lathe_strip(
        self,
        profile: list[tuple[float, float, float, float, float]],
        segs: int,
        col: tuple[float, float, float],
        *,
        spins: float = 1.0,
        glow: float = 0.0,
        met: float = 0.0,
        rgh: float = 0.5,
        kind: int = PLAIN,
        col_fn=None,
    ) -> None:
        """Profile entries: `(r, z, nr, nz, along)`. Builds an outward-CCW closed ring strip."""
        n_rings = len(profile)
        ring_starts = []
        for ri, (r, z, nr_, nz_, along) in enumerate(profile):
            start = self.vert_count
            ring_starts.append(start)
            for s in range(segs):
                a = (2.0 * math.pi * s) / segs
                ca, sa = math.cos(a), math.sin(a)
                c = col_fn(ri, s, a) if col_fn is not None else col
                self.add_vert(
                    (r * ca, r * sa, z),
                    (nr_ * ca, nr_ * sa, nz_),
                    c,
                    spins=spins, glow=glow, met=met, rgh=rgh, kind=kind, along=along,
                )
        for ri in range(n_rings - 1):
            a0, b0 = ring_starts[ri], ring_starts[ri + 1]
            for s in range(segs):
                s1 = (s + 1) % segs
                self.add_tri(a0 + s, a0 + s1, b0 + s1)
                self.add_tri(a0 + s, b0 + s1, b0 + s)

    def add_disc(
        self,
        r_in: float,
        r_out: float,
        z: float,
        nz: float,
        segs: int,
        col: tuple[float, float, float],
        *,
        spins: float = 1.0,
        glow: float = 0.0,
        met: float = 0.0,
        rgh: float = 0.5,
        kind: int = PLAIN,
        along_in: float = 0.0,
        along_out: float = 1.0,
    ) -> None:
        if r_in <= 1e-5:
            center = self.add_vert((0.0, 0.0, z), (0.0, 0.0, nz), col, spins=spins, glow=glow, met=met, rgh=rgh, kind=kind, along=along_in)
            ring = []
            for s in range(segs):
                a = (2.0 * math.pi * s) / segs
                ring.append(self.add_vert((r_out * math.cos(a), r_out * math.sin(a), z), (0.0, 0.0, nz), col, spins=spins, glow=glow, met=met, rgh=rgh, kind=kind, along=along_out))
            for s in range(segs):
                self.add_tri(center, ring[s], ring[(s + 1) % segs])
        else:
            self.add_lathe_strip(
                [(r_in, z, 0.0, nz, along_in), (r_out, z, 0.0, nz, along_out)],
                segs, col, spins=spins, glow=glow, met=met, rgh=rgh, kind=kind,
            )

    def finalize(self, lod: int) -> dict:
        v_arr = np.asarray(self.verts, dtype=np.float32)
        v_count = self.vert_count
        if v_count < 65535:
            i_arr = np.asarray(self.tris, dtype=np.uint16)
            fmt = "uint16"
        else:
            i_arr = np.asarray(self.tris, dtype=np.uint32)
            fmt = "uint32"
        return {
            "lod": lod,
            "vertices": v_arr,
            "indices": i_arr,
            "indexFormat": fmt,
            "vertexCount": v_count,
            "indexCount": len(self.tris),
            "triangles": len(self.tris) // 3,
        }


def _skin_arm(
    mb: MeshBuilder,
    pts: list[tuple[tuple[float, float, float], ...]],
    sides: list[tuple[float, float]],
    top_col: tuple[float, float, float],
    side_col: tuple[float, float, float],
    top_kind: int,
    side_kind: int,
    top_met: float,
    top_rgh: float,
    side_met: float,
    side_rgh: float,
) -> None:
    """Skin an arm's six-point sections. `sides[k]` is the left unit vector of the piece from section k to k + 1."""
    for k, (lx, ly) in enumerate(sides):
        rx, ry = -lx, -ly
        a = pts[k]
        b = pts[k + 1]
        # 1. Crisp top machined/painted face (top_kind)
        mb.add_quad_flat(
            a[2], a[3], b[3], b[2], top_col,
            out_hint=(0.0, 0.0, 1.0), met=top_met, rgh=top_rgh, kind=top_kind, along=0.85,
        )
        # 2. Left 45-deg machined chamfer bevel
        mb.add_quad_flat(
            a[1], a[2], b[2], b[1], top_col,
            out_hint=(lx * 0.72, ly * 0.72, 0.70), met=top_met, rgh=max(0.14, top_rgh * 0.90), kind=top_kind, along=0.72,
        )
        # 3. Right 45-deg machined chamfer bevel
        mb.add_quad_flat(
            a[3], a[4], b[4], b[3], top_col,
            out_hint=(rx * 0.72, ry * 0.72, 0.70), met=top_met, rgh=max(0.14, top_rgh * 0.90), kind=top_kind, along=0.72,
        )
        # 4. Left deep structural flank wall (side_kind)
        mb.add_quad_flat(
            a[0], a[1], b[1], b[0], side_col,
            out_hint=(lx, ly, 0.08), met=side_met, rgh=side_rgh, kind=side_kind, along=0.45,
        )
        # 5. Right deep structural flank wall (side_kind)
        mb.add_quad_flat(
            a[4], a[5], b[5], b[4], side_col,
            out_hint=(rx, ry, 0.08), met=side_met, rgh=side_rgh, kind=side_kind, along=0.45,
        )


def _add_cad_spoke_arm(
    mb: MeshBuilder,
    *,
    base_angle: float,
    side_sign: float,
    r_start: float,
    r_end: float,
    theta_hub: float,
    theta_rim: float,
    hw_hub_lin: float,
    hw_rim_lin: float,
    z_hub: float,
    z_rim: float,
    z_back: float,
    top_col: tuple[float, float, float],
    side_col: tuple[float, float, float],
    top_kind: int,
    side_kind: int,
    top_met: float,
    top_rgh: float,
    side_met: float,
    side_rgh: float,
    rad_steps: int,
    bevel_frac: float = 0.24,
    bevel_depth: float = 0.022,
) -> None:
    """Extrude one precision straight Cartesian CAD spoke arm with crisp 45-deg bevels and smooth concave dish."""
    t0 = base_angle + side_sign * theta_hub
    t1 = base_angle + side_sign * theta_rim
    x0, y0 = r_start * math.cos(t0), r_start * math.sin(t0)
    x1, y1 = r_end * math.cos(t1), r_end * math.sin(t1)
    dx, dy = x1 - x0, y1 - y0
    seg_len = max(1e-5, math.hypot(dx, dy))
    # Outward-left and outward-right perpendicular unit vectors in the wheel face plane.
    lx, ly = -dy / seg_len, dx / seg_len
    rx, ry = dy / seg_len, -dx / seg_len

    pts: list[tuple[tuple[float, float, float], ...]] = []
    for k in range(rad_steps + 1):
        u = k / float(rad_steps)
        cx = x0 + dx * u
        cy = y0 + dy * u
        # Subtle machined fillet flare at hub root and barrel outer seat so joins are solid and seamless.
        flare_hub = 0.16 * ((1.0 - min(u / 0.16, 1.0)) ** 2)
        flare_rim = 0.22 * ((max(0.0, (u - 0.82) / 0.18)) ** 2)
        hw = (hw_hub_lin + (hw_rim_lin - hw_hub_lin) * u) * (1.0 + flare_hub + flare_rim)
        hw_top = hw * (1.0 - bevel_frac)
        hw_back = hw * 1.12

        # Smooth concave dish from outer rim barrel dipping toward hub center.
        dish_t = 1.0 - (1.0 - u) ** 1.35
        zf = z_hub + (z_rim - z_hub) * dish_t
        zb = zf - bevel_depth
        z_rear = min(z_back, zf - 0.10)

        pts.append((
            (cx + lx * hw_back, cy + ly * hw_back, z_rear),
            (cx + lx * hw,      cy + ly * hw,      zb),
            (cx + lx * hw_top,  cy + ly * hw_top,  zf),
            (cx + rx * hw_top,  cy + ry * hw_top,  zf),
            (cx + rx * hw,      cy + ry * hw,      zb),
            (cx + rx * hw_back, cy + ry * hw_back, z_rear),
        ))

    _skin_arm(mb, pts, [(lx, ly)] * rad_steps, top_col, side_col, top_kind, side_kind, top_met, top_rgh, side_met, side_rgh)


def _add_traced_arm(
    mb: MeshBuilder,
    path: list[tuple[float, float, float]],
    turn: float,
    *,
    face,
    z_back: float,
    lift: float,
    step: float,
    skin: tuple,
    bevel_frac: float = 0.30,
    bevel_depth: float = 0.022,
) -> None:
    """One spoke along a traced `(radius, angle, half width)` line, closed at both ends. `face(r)` is the wheel face's height."""
    xy = [(r * math.cos(a + turn), r * math.sin(a + turn), w) for r, a, w in path]
    fine = [xy[0]]
    for p, q in zip(xy, xy[1:]):
        n = max(1, round(math.hypot(q[0] - p[0], q[1] - p[1]) / step)) if step else 1
        fine += [tuple(p[i] + (q[i] - p[i]) * k / n for i in range(3)) for k in range(1, n + 1)]
    lefts = []
    for p, q in zip(fine, fine[1:]):
        dx, dy = q[0] - p[0], q[1] - p[1]
        d = max(1e-9, math.hypot(dx, dy))
        lefts.append((-dy / d, dx / d))
    pts = []
    for k, (x, y, hw) in enumerate(fine):
        a, b = lefts[max(0, k - 1)], lefts[min(k, len(lefts) - 1)]
        mx, my = a[0] + b[0], a[1] + b[1]
        d = max(1e-9, math.hypot(mx, my))
        mx, my = mx / d, my / d
        # A mitred corner keeps the arm's width on both pieces.
        hw = hw / max(0.6, mx * a[0] + my * a[1])
        top, back = hw * (1.0 - bevel_frac), hw * 1.12
        zf = face(math.hypot(x, y)) + lift
        zb, zr = zf - bevel_depth, min(z_back, zf - 0.05)
        pts.append(tuple((x + mx * s, y + my * s, z) for s, z in ((back, zr), (hw, zb), (top, zf), (-top, zf), (-hw, zb), (-back, zr))))
    _skin_arm(mb, pts, lefts, *skin)
    top_col, side_col, _, side_kind, _, _, side_met, side_rgh = skin
    for sec, (lx, ly), s in ((pts[0], lefts[0], 1.0), (pts[-1], lefts[-1], -1.0)):
        # The direction out of the end: back along the arm at its start, on along it at its finish.
        hint = (-ly * s, lx * s, 0.0)
        for quad in ((sec[0], sec[1], sec[4], sec[5]), (sec[1], sec[2], sec[3], sec[4])):
            mb.add_quad_flat(*quad, side_col, out_hint=hint, met=side_met, rgh=side_rgh, kind=side_kind, along=0.45)


def _add_hex_lug(
    mb: MeshBuilder,
    cx: float,
    cy: float,
    z_base: float,
    r_socket: float,
    r_nut: float,
    h_nut: float,
    socket_col: tuple[float, float, float],
    nut_col: tuple[float, float, float],
) -> None:
    """Counterbored dark lug socket + protruding 6-sided metallic hex lug bolt."""
    # Dark socket backing disc
    c_idx = mb.add_vert((cx, cy, z_base), (0.0, 0.0, 1.0), socket_col, met=0.15, rgh=0.65, kind=PLAIN, along=0.2)
    ring_s = []
    for s in range(8):
        a = (2.0 * math.pi * s) / 8.0
        ring_s.append(mb.add_vert((cx + r_socket * math.cos(a), cy + r_socket * math.sin(a), z_base), (0.0, 0.0, 1.0), socket_col, met=0.15, rgh=0.65, kind=PLAIN, along=0.2))
    for s in range(8):
        mb.add_tri(c_idx, ring_s[s], ring_s[(s + 1) % 8])

    # 6-sided protruding metallic hex lug bolt
    z_top = z_base + h_nut
    n_hex = 6
    hex_top = [(cx + r_nut * math.cos(2.0 * math.pi * s / n_hex), cy + r_nut * math.sin(2.0 * math.pi * s / n_hex), z_top) for s in range(n_hex)]
    hex_bot = [(cx + r_nut * math.cos(2.0 * math.pi * s / n_hex), cy + r_nut * math.sin(2.0 * math.pi * s / n_hex), z_base) for s in range(n_hex)]
    c_top = mb.add_vert((cx, cy, z_top), (0.0, 0.0, 1.0), nut_col, met=0.92, rgh=0.18, kind=MACHINED, along=0.9)
    top_ids = [mb.add_vert(p, (0.0, 0.0, 1.0), nut_col, met=0.92, rgh=0.18, kind=MACHINED, along=0.9) for p in hex_top]
    for s in range(n_hex):
        mb.add_tri(c_top, top_ids[s], top_ids[(s + 1) % n_hex])
        s1 = (s + 1) % n_hex
        a_mid = 2.0 * math.pi * (s + 0.5) / n_hex
        mb.add_quad_flat(
            hex_bot[s], hex_bot[s1], hex_top[s1], hex_top[s], nut_col,
            out_hint=(math.cos(a_mid), math.sin(a_mid), 0.15), met=0.90, rgh=0.22, kind=MACHINED, along=0.8,
        )


def _add_sculpted_caliper(
    mb: MeshBuilder,
    *,
    r_in: float,
    r_out: float,
    z_front: float,
    z_back: float,
    col: tuple[float, float, float],
    segs: int,
) -> None:
    """Sculpted 3D curved multi-piston brake caliper wrapping cleanly over the rotor perimeter."""
    a0, a1 = CALIPER_A_RAD, CALIPER_B_RAD
    # Chamfered outer caliper housing with front face, outer bridge over rotor, inner wall, and end caps.
    bev_r = (r_out - r_in) * 0.10
    bev_z = (z_front - z_back) * 0.18
    r_in_f = r_in + bev_r
    r_out_f = r_out - bev_r
    z_bev = z_front - bev_z

    rings = []
    for k in range(segs + 1):
        u = k / float(segs)
        ang = a0 + (a1 - a0) * u
        # Gentle tapered ends so caliper reads as an organic cast monoblock housing, never a harsh brick.
        end_t = 1.0 - 0.14 * (2.0 * u - 1.0) ** 4
        r_lo = r_in + (1.0 - end_t) * 0.03
        r_hi = r_out - (1.0 - end_t) * 0.02
        ca, sa = math.cos(ang), math.sin(ang)
        rings.append((
            (r_lo * ca, r_lo * sa, z_back),
            (r_lo * ca, r_lo * sa, z_bev),
            ((r_lo + bev_r) * ca, (r_lo + bev_r) * sa, z_front),
            ((r_hi - bev_r) * ca, (r_hi - bev_r) * sa, z_front),
            (r_hi * ca, r_hi * sa, z_bev),
            (r_hi * ca, r_hi * sa, z_back),
            ca, sa,
        ))

    for k in range(segs):
        ra, rb = rings[k], rings[k + 1]
        ca, sa = 0.5 * (ra[6] + rb[6]), 0.5 * (ra[7] + rb[7])
        # Use PLAIN (not CAP_KIND) so painted red/yellow calipers never trigger CAP_KIND's hubcap roundel shader!
        # wheels.ts applies clearcoat (coat=0.82, coatR=0.085) to PLAIN surfaces with rough < 0.34.
        mb.add_quad_flat(ra[2], ra[3], rb[3], rb[2], col, out_hint=(0.0, 0.0, 1.0), spins=0.0, met=0.14, rgh=0.18, kind=PLAIN, along=0.8)
        mb.add_quad_flat(ra[1], ra[2], rb[2], rb[1], col, out_hint=(-ca * 0.7, -sa * 0.7, 0.7), spins=0.0, met=0.14, rgh=0.18, kind=PLAIN, along=0.7)
        mb.add_quad_flat(ra[3], ra[4], rb[4], rb[3], col, out_hint=(ca * 0.7, sa * 0.7, 0.7), spins=0.0, met=0.14, rgh=0.18, kind=PLAIN, along=0.7)
        mb.add_quad_flat(ra[0], ra[1], rb[1], rb[0], col, out_hint=(-ca, -sa, 0.0), spins=0.0, met=0.12, rgh=0.22, kind=PLAIN, along=0.5)
        mb.add_quad_flat(ra[4], ra[5], rb[5], rb[4], col, out_hint=(ca, sa, 0.0), spins=0.0, met=0.12, rgh=0.22, kind=PLAIN, along=0.5)

    # End caps at a0 and a1
    for end_idx, sgn in ((0, -1.0), (segs, 1.0)):
        r = rings[end_idx]
        ca, sa = r[6], r[7]
        hint = (-sa * sgn, ca * sgn, 0.1)
        mb.add_quad_flat(r[0], r[5], r[4], r[1], col, out_hint=hint, spins=0.0, met=0.12, rgh=0.22, kind=PLAIN, along=0.5)
        mb.add_quad_flat(r[1], r[4], r[3], r[2], col, out_hint=hint, spins=0.0, met=0.14, rgh=0.18, kind=PLAIN, along=0.6)


def traced_paths(arms: list[dict], r_hub: float, r_rim: float) -> list[tuple[list[tuple[float, float, float]], bool]]:
    """The traced arms run on to the rim seat and, where nothing joins them, to the hub: straight, along their own last piece."""
    def on(p: tuple, q: tuple, r: float) -> tuple:
        (x0, y0), (x1, y1) = [(a[0] * math.cos(a[1]), a[0] * math.sin(a[1])) for a in (p, q)]
        dx, dy = x1 - x0, y1 - y0
        a, b, c = dx * dx + dy * dy, x1 * dx + y1 * dy, x1 * x1 + y1 * y1 - r * r
        root = b * b - a * c
        # A line that misses the hub circle ends at its nearest point to the centre.
        t = (-b + (math.sqrt(root) if r > q[0] else -math.sqrt(root))) / a if root > 0 else -b / a
        x, y = x1 + dx * max(0.0, t), y1 + dy * max(0.0, t)
        return (math.hypot(x, y), q[1] + math.remainder(math.atan2(y, x) - q[1], 2 * math.pi), q[2])

    out = []
    for arm in arms:
        path = [(r, a, float(np.clip(w, 0.017, 0.075))) for r, a, w in arm["path"]]
        if len(path) > 1 and not arm["stem"]:
            path = [on(path[1], path[0], r_rim), *path]
        if arm["open"]:
            path = [*path, on(path[-2], path[-1], r_hub)]
        # The last pixel or two before a join turns sharply; a piece shorter than the spoke is wide bends the arm for nothing.
        kept = [path[0]]
        for k, p in enumerate(path[1:], 1):
            gap = math.hypot(p[0] * math.cos(p[1]) - kept[-1][0] * math.cos(kept[-1][1]), p[0] * math.sin(p[1]) - kept[-1][0] * math.sin(kept[-1][1]))
            if gap >= 0.035:
                kept.append(p)
            elif k == len(path) - 1 and len(kept) > 1:
                kept[-1] = p
        if len(kept) > 1:
            out.append((kept, arm["stem"]))
    return out


def parametric_arms(analysis: dict) -> list[dict]:
    """The parametric face as `wheel_trace` draws one, to score both against the photograph."""
    arch, r = analysis["arch"], analysis["rim_share"]
    return [{"path": [(r * 0.94, s * arch["theta_rim"], arch["w_rim"] * r * 0.65), (r * 0.26, s * arch["theta_hub"], arch["w_hub"] * r * 0.55)]}
            for s in ((1.0,) if arch["arms"] == 1 else (-1.0, 1.0))]


def wheel_clearance(lod: dict, wheels: dict | None) -> dict:
    """Gaps between the still caliper and everything that turns, off the built mesh: the share of the tyre radius (and width) and, with the
    car's `wheels.json`, millimetres on its smallest wheel."""
    v = lod["vertices"].reshape(-1, VERT_FLOATS)
    tri = lod["indices"].reshape(-1, 3).astype(np.int64)
    r, z, spins = np.hypot(v[:, 0], v[:, 1]), v[:, 2], v[:, 9] > 0.5
    # The caliper is the still part that is not the flat dust shield.
    still = ~spins & (r > 0.05) & (np.abs(v[:, 5]) < 0.999)
    still |= ~spins & (z > v[~spins, 2].min() + 0.15)
    rubber = np.isin(np.round(v[:, 13]), (TREAD, SIDEWALL, PLAIN_RUBBER))
    lo, hi, top, bottom = r[still].min(), r[still].max(), z[still].max(), z[still].min()
    turn = spins[tri].all(1)
    # Sample the turning faces, not only their corners: a long spoke face crosses the caliper between its ends.
    w = np.array([(i, j, 6 - i - j) for i in range(7) for j in range(7 - i)]) / 6.0
    p = np.einsum("sk,tkc->tsc", w, v[tri[turn]][:, :, :3]).reshape(-1, 3)
    pr, pz = np.hypot(p[:, 0], p[:, 1]), p[:, 2]
    over = (pr > lo) & (pr < hi) & (pz > 0.5 * (top + bottom) + 0.02)
    outside = (pr >= hi) & (pz > bottom) & (pz < top)
    # A negative gap is how far the spokes cut into the caliper.
    out = {"spoke_gap_width": float(pz[over].min() - top) if over.any() else 1.0, "barrel_gap_radius": float(pr[outside].min() - hi) if outside.any() else 1.0,
           "rim_proud_width": float(z[~rubber].max() - z[rubber].max())}
    if not wheels:
        return {k: round(x, 4) for k, x in out.items()}
    sizes = [(w_["default"]["radius_mm"], w_["default"]["width_mm"]) for w_ in wheels["wheels"].values()]
    radius, width = min(s[0] for s in sizes), min(s[1] for s in sizes)
    mm = {"spoke_gap_mm": round(out["spoke_gap_width"] * width, 1), "barrel_gap_mm": round(out["barrel_gap_radius"] * radius, 1),
          "rim_proud_mm": round(out["rim_proud_width"] * width, 1), "disc_mm": round(2 * float(r[np.round(v[:, 13]) == ROTOR].max()) * radius)}
    mm["ok"] = mm["spoke_gap_mm"] >= MIN_CALIPER_GAP_MM and mm["barrel_gap_mm"] >= MIN_CALIPER_GAP_MM and mm["rim_proud_mm"] <= 0
    return mm


def build_wheel_lod(analysis: dict, lod: int) -> dict:
    """Build one outward-CCW indexed LOD (`0`, `1`, or `2`) from parametric wheel analysis."""
    mb = MeshBuilder()
    rim_r = float(analysis["rim_share"])
    n_spokes = int(analysis["spoke_count"])
    arch = analysis["arch"]
    fin = analysis["finish"]
    caliper_col = tuple(analysis["caliper"])
    cap_col = tuple(analysis["cap"])
    top_col = tuple(fin["color"])
    side_col = tuple(fin["sideColor"])
    lip_col = tuple(fin["lipColor"])
    top_kind = int(fin["topKind"])
    side_kind = int(fin["sideKind"])
    lip_kind = int(fin["lipKind"])
    top_met = float(fin["metallic"])
    top_rgh = float(fin["roughness"])
    side_met = float(fin["sideMetallic"])
    side_rgh = float(fin["sideRoughness"])
    is_polished_lip = analysis["style"] == "gloss-black-polished-lip"
    tread_kind = TREAD if analysis["tread"] == "block" else TREAD
    shoulder = float(analysis["shoulder"])

    shade = analysis.get('rubber', .013)
    rubber = (shade, shade*1.025, shade*1.08)
    rubber_tread = tuple(v*.77 for v in rubber)
    barrel_dark = (0.012, 0.013, 0.015)
    arch_charcoal = (0.014, 0.015, 0.017)
    # The disc sits in the shade of the arch and spokes.
    rotor_col = (0.068, 0.071, 0.075)
    rotor_hat_col = (0.047, 0.05, 0.055)
    lug_nut_col = (0.30, 0.31, 0.33)

    if lod == 2:
        # Ultra-light distant LOD (<= 120 tris, <= 80 verts) preserving wheel color & silhouette.
        segs = 8
        tyre_prof = [
            (rim_r, 0.44, 0.0, 1.0, 0.0),
            (0.95, 0.48, 0.35, 0.94, 0.5),
            (1.00, 0.36, 0.95, 0.30, 0.0),
            (1.00, -0.36, 0.95, -0.30, 1.0),
            (0.95, -0.48, 0.35, -0.94, 0.5),
            (rim_r, -0.44, 0.0, -1.0, 0.0),
        ]
        mb.add_lathe_strip(tyre_prof, segs, rubber, met=0.0, rgh=0.82, kind=PLAIN_RUBBER)
        # Front alloy disc + back dark cap
        disc_col = tuple(0.55 * top_col[c] + 0.45 * lip_col[c] for c in range(3))
        mb.add_disc(0.0, rim_r, 0.40, 1.0, segs, disc_col, met=top_met, rgh=top_rgh, kind=top_kind)
        mb.add_disc(0.0, rim_r, -0.42, -1.0, segs, barrel_dark, met=0.1, rgh=0.7, kind=PLAIN)
        return mb.finalize(lod)

    segs = 48 if lod == 0 else 16
    half_w = 0.50

    # 1. Precision Tyre Cross-Section (outer sidewall -> rounded shoulder -> tread crown -> inner sidewall).
    r_mid = rim_r + (1.0 - rim_r) * 0.46
    r_sh = 1.0 - (1.0 - rim_r) * (0.14 if shoulder < 0.5 else 0.08)
    z_sw = half_w * 0.96
    z_cr = half_w * (0.76 if shoulder < 0.5 else 0.84)

    # Outer sidewall (SIDEWALL kind for subtle sidewall ring & sheen)
    sw_out = [
        (rim_r * 1.01, half_w * 0.84, -0.20, 0.98, 0.00),
        (r_mid, z_sw, 0.08, 0.99, 0.45),
        (r_sh, z_sw * 0.96, 0.42, 0.91, 0.85),
        (0.985, z_cr * 1.08, 0.78, 0.62, 1.00),
    ]
    mb.add_lathe_strip(sw_out, segs, rubber, met=0.0, rgh=0.86, kind=SIDEWALL)

    # Contact patch tread crown
    tread_prof = [
        (0.985, z_cr * 1.08, 0.78, 0.62, 0.00),
        (1.000, z_cr * 0.70, 0.99, 0.10, 0.20),
        (1.000, 0.000, 1.00, 0.00, 0.50),
        (1.000, -z_cr * 0.70, 0.99, -0.10, 0.80),
        (0.985, -z_cr * 1.08, 0.78, -0.62, 1.00),
    ]
    mb.add_lathe_strip(tread_prof, segs, rubber_tread, met=0.0, rgh=0.93, kind=tread_kind)

    # Inner sidewall
    sw_in = [
        (0.985, -z_cr * 1.08, 0.78, -0.62, 1.00),
        (r_sh, -z_sw * 0.96, 0.42, -0.91, 0.75),
        (r_mid, -z_sw, 0.08, -0.99, 0.40),
        (rim_r * 1.01, -half_w * 0.84, -0.20, -0.98, 0.00),
    ]
    mb.add_lathe_strip(sw_in, segs, rubber, met=0.0, rgh=0.80, kind=PLAIN_RUBBER)

    # 2. Outer Rim Lip & Stepped Barrel (polished deep-dish lip for furia, machined/alloy flange for others).
    r_lip_in = rim_r * (0.875 if is_polished_lip else 0.915)
    z_lip_front = half_w * 0.86
    z_lip_step = half_w * (0.50 if is_polished_lip else 0.72)
    lip_met = 0.98 if is_polished_lip else (0.94 if lip_kind == MACHINED else max(0.32, top_met))
    lip_rgh = 0.08 if is_polished_lip else (0.14 if lip_kind == MACHINED else 0.18)

    lip_prof = [
        (rim_r * 1.015, half_w * 0.82, 0.15, 0.99, 0.0),
        (rim_r * 0.985, z_lip_front, 0.00, 1.00, 0.3),
        (rim_r * 0.945, z_lip_front * 0.97, -0.35, 0.94, 0.6),
        (r_lip_in, z_lip_step, -0.92, 0.39, 1.0),
    ]
    mb.add_lathe_strip(lip_prof, segs, lip_col, met=lip_met, rgh=lip_rgh, kind=lip_kind)

    # Inner dark wheel barrel (opaque cylinder from front lip step to rear bead) + closed backplate.
    z_back_plate = -half_w * 0.78
    barrel_prof = [
        (r_lip_in, z_lip_step, -1.0, 0.0, 0.0),
        (r_lip_in * 0.98, z_back_plate, -1.0, 0.0, 1.0),
        (rim_r * 1.01, -half_w * 0.84, 0.0, -1.0, 1.0),
    ]
    mb.add_lathe_strip(barrel_prof, segs, barrel_dark, met=0.0, rgh=0.92, kind=PLAIN)   # matte: a glossier barrel mirrors the sky
    # Opaque rear dust shield / wheel-well backing so zero rays see through the wheel from any angle.
    mb.add_disc(0.0, r_lip_in * 0.99, z_back_plate + 0.02, 1.0, segs, barrel_dark, spins=0.0, met=0.15, rgh=0.72, kind=PLAIN)
    mb.add_disc(0.0, rim_r * 1.01, -half_w * 0.84, -1.0, segs, barrel_dark, spins=0.0, met=0.15, rgh=0.75, kind=PLAIN)

    # 3. Ventilated Brake Rotor + Raised Hub Hat + Sculpted 3D Brake Caliper.
    z_rotor = half_w * (-0.08 if is_polished_lip else 0.06)
    # Matte charcoal arch backing just behind the caliper, wall to wall (#2097): a car's painted inner faces that reach into
    # the wheel stay behind it. It turns with the wheel so `wheel_clearance` does not read it as part of the still caliper.
    mb.add_disc(0.0, r_lip_in * 0.995, z_rotor - 0.12, 1.0, segs, arch_charcoal, spins=1.0, met=0.0, rgh=0.92, kind=PLAIN)
    r_rotor_out = r_lip_in * 0.88
    if analysis.get("rotor"):
        # The disc as the photograph's windows show it (wheel_trace.rotor_edge).
        r_rotor_out = float(np.clip(analysis["rotor"], r_lip_in * 0.60, r_lip_in * 0.90))
    r_hat = min(r_lip_in * 0.44, r_rotor_out * 0.50)
    # Rotor friction ring (ROTOR kind gives concentric machined steel sheen + thermal braking glow)
    mb.add_disc(r_hat, r_rotor_out, z_rotor, 1.0, segs, rotor_col, spins=1.0, glow=1.0, met=0.90, rgh=0.26, kind=ROTOR, along_in=0.15, along_out=1.0)
    # Rotor outer vented edge ring
    mb.add_lathe_strip(
        [(r_rotor_out, z_rotor, 1.0, 0.0, 0.0), (r_rotor_out, z_rotor - 0.09, 1.0, 0.0, 1.0)],
        segs, rotor_hat_col, spins=1.0, met=0.65, rgh=0.45, kind=PLAIN,
    )
    # Raised dark steel rotor hat
    mb.add_lathe_strip(
        [
            (r_hat, z_rotor, 0.70, 0.70, 0.0),
            (r_hat * 0.95, z_rotor + 0.06, 0.30, 0.95, 0.5),
            (0.02, z_rotor + 0.06, 0.0, 1.0, 1.0),
        ],
        segs, rotor_hat_col, spins=1.0, met=0.55, rgh=0.48, kind=PLAIN,
    )

    # Sculpted 3D brake caliper wrapping snugly around the rotor perimeter (visible through spoke windows!).
    cal_segs = 10 if lod == 0 else 5
    z_cal_front = min(z_lip_step - 0.05, z_rotor + 0.16)
    _add_sculpted_caliper(
        mb,
        r_in=r_rotor_out * 0.62,
        r_out=min(r_lip_in * 0.95, r_rotor_out * 1.04),
        z_front=z_cal_front,
        z_back=z_rotor - 0.10,
        col=caliper_col,
        segs=cal_segs,
    )

    # 4. Precision Turned Hub Ring + Domed Center Cap + Lug Bolts / Center-Lock Nut.
    r_hub = r_lip_in * (0.28 if arch["topology"] != "single" else 0.32)
    r_cap = r_hub * 0.44
    z_hub = half_w * (0.42 if is_polished_lip else 0.56)
    z_rim_face = half_w * (0.52 if is_polished_lip else 0.74)

    # Hub face & chamfered outer boss
    hub_prof = [
        (r_cap, z_hub + 0.015, 0.0, 1.0, 0.0),
        (r_hub * 0.90, z_hub, 0.0, 1.0, 0.6),
        (r_hub * 1.02, z_hub - 0.04, 0.65, 0.76, 0.85),
        (r_hub * 1.04, z_rotor + 0.05, 1.0, 0.0, 1.0),
    ]
    mb.add_lathe_strip(hub_prof, segs, top_col, met=top_met, rgh=top_rgh, kind=top_kind)

    # Center cap + crisp chrome bezel ring
    cap_bezel = (0.78, 0.80, 0.84)
    mb.add_lathe_strip(
        [
            (r_cap * 0.88, z_hub + 0.025, 0.0, 1.0, 0.0),
            (r_cap * 1.04, z_hub + 0.020, 0.35, 0.94, 0.5),
            (r_cap * 1.06, z_hub, 0.95, 0.30, 1.0),
        ],
        segs if lod == 0 else 12, cap_bezel, met=0.92, rgh=0.16, kind=MACHINED,
    )
    mb.add_disc(0.0, r_cap * 0.89, z_hub + 0.026, 1.0, segs if lod == 0 else 12, cap_col, met=0.25, rgh=0.22, kind=CAP_KIND)

    # Lug sockets + 3D hex lug bolts (L0 only for clean poly budget) OR center-lock spline nut
    if lod == 0:
        if analysis.get("center_lock"):
            cl_col = (0.28, 0.30, 0.34)
            _add_hex_lug(mb, 0.0, 0.0, z_hub + 0.024, r_cap * 0.95, r_cap * 0.62, 0.045, cl_col, cap_bezel)
        else:
            n_lugs = 6 if n_spokes == 6 else 5
            r_bolt_circle = r_hub * 0.68
            r_sock = r_hub * 0.145
            r_nut = r_hub * 0.095
            for li in range(n_lugs):
                la = (2.0 * math.pi * li) / n_lugs + (math.pi / n_lugs if arch["arms"] == 1 else 0.0)
                _add_hex_lug(
                    mb,
                    r_bolt_circle * math.cos(la),
                    r_bolt_circle * math.sin(la),
                    z_hub + 0.004,
                    r_sock, r_nut, 0.026,
                    barrel_dark, lug_nut_col,
                )

    # 5. Precision Straight Cartesian CAD-Extruded Chamfered Spoke Arms!
    rad_steps = 8 if lod == 0 else 2
    r_sp_start = r_hub * 0.84
    r_sp_end = r_lip_in * 1.015
    z_sp_back = z_cal_front + 0.032

    # Convert reference angular widths to well-proportioned Cartesian linear half-widths (fraction of unit wheel radius).
    if arch["arms"] == 1:
        # Classic muscular single-spoke width (e.g. 5-spoke deep-dish supercar wheel).
        hw_hub_lin = float(np.clip(arch["w_hub"] * r_lip_in * 0.52, 0.052, 0.095))
        hw_rim_lin = float(np.clip(arch["w_rim"] * r_lip_in * 0.62, 0.042, 0.082))
    else:
        # Twin / V / Y-fork automotive spoke arm linear width (never wire-thin, never blobby).
        scale_n = 1.0 if n_spokes <= 5 else (0.86 if n_spokes == 6 else 0.74)
        hw_hub_lin = float(np.clip(arch["w_hub"] * r_lip_in * 0.64 * scale_n, 0.025 * scale_n, 0.046 * scale_n))
        hw_rim_lin = float(np.clip(arch["w_rim"] * r_lip_in * 0.72 * scale_n, 0.022 * scale_n, 0.042 * scale_n))

    traced = analysis.get("traced") or []
    if traced:
        skin = (top_col, side_col, top_kind, side_kind, top_met, top_rgh, side_met, side_rgh)

        def face(r: float) -> float:
            u = min(1.0, max(0.0, (r - r_sp_start) / (r_sp_end - r_sp_start)))
            return z_hub + 0.010 + (z_rim_face - z_hub - 0.010) * (1.0 - (1.0 - u) ** 1.35)

        for path, stem in traced_paths(traced, r_sp_start, r_sp_end):
            for k in range(n_spokes):
                # A stem stands a hair proud of the arms that run into it, so no two faces share a plane.
                _add_traced_arm(mb, path, 2.0 * math.pi * k / n_spokes, face=face, z_back=z_sp_back,
                                lift=0.004 if stem else 0.0, step=0.085 if lod == 0 else 0.0, skin=skin)

    for k in range(0 if traced else n_spokes):
        base_a = (2.0 * math.pi * k) / float(n_spokes)
        if arch["arms"] == 1:
            _add_cad_spoke_arm(
                mb,
                base_angle=base_a, side_sign=1.0,
                r_start=r_sp_start, r_end=r_sp_end,
                theta_hub=0.0, theta_rim=0.0,
                hw_hub_lin=hw_hub_lin, hw_rim_lin=hw_rim_lin,
                z_hub=z_hub + 0.012, z_rim=z_rim_face, z_back=z_sp_back,
                top_col=top_col, side_col=side_col,
                top_kind=top_kind, side_kind=side_kind,
                top_met=top_met, top_rgh=top_rgh, side_met=side_met, side_rgh=side_rgh,
                rad_steps=rad_steps,
            )
        else:
            for sgn in (-1.0, 1.0):
                _add_cad_spoke_arm(
                    mb,
                    base_angle=base_a, side_sign=sgn,
                    r_start=r_sp_start, r_end=r_sp_end,
                    theta_hub=arch["theta_hub"], theta_rim=arch["theta_rim"],
                    hw_hub_lin=hw_hub_lin, hw_rim_lin=hw_rim_lin,
                    z_hub=z_hub + 0.010, z_rim=z_rim_face, z_back=z_sp_back,
                    top_col=top_col, side_col=side_col,
                    top_kind=top_kind, side_kind=side_kind,
                    top_met=top_met, top_rgh=top_rgh, side_met=side_met, side_rgh=side_rgh,
                    rad_steps=rad_steps,
                )
            # For closed aero-blade two-tone wheels (`kensho_pious`), add recessed gloss-black stepped triangular
            # aero infill cleanly in front of the rotor (`z_p0..z_p1`) across ALL N sectors!
            if arch.get("aero_pocket"):
                pocket_r0 = r_hub * 0.92
                pocket_r1 = r_lip_in * 0.99
                z_p0 = z_hub - 0.024
                z_p1 = z_rim_face - 0.042
                th0 = arch["theta_hub"]
                th1 = arch["theta_rim"]
                p0 = (pocket_r0 * math.cos(base_a - th0), pocket_r0 * math.sin(base_a - th0), z_p0)
                p1 = (pocket_r0 * math.cos(base_a + th0), pocket_r0 * math.sin(base_a + th0), z_p0)
                p2 = (pocket_r1 * math.cos(base_a + th1), pocket_r1 * math.sin(base_a + th1), z_p1)
                p3 = (pocket_r1 * math.cos(base_a - th1), pocket_r1 * math.sin(base_a - th1), z_p1)
                n_fwd = (0.0, 0.0, 1.0)
                v0 = mb.add_vert(p0, n_fwd, side_col, met=0.12, rgh=0.20, kind=CLEARCOAT_ALLOY, along=0.45)
                v1 = mb.add_vert(p1, n_fwd, side_col, met=0.12, rgh=0.20, kind=CLEARCOAT_ALLOY, along=0.45)
                v2 = mb.add_vert(p2, n_fwd, side_col, met=0.12, rgh=0.20, kind=CLEARCOAT_ALLOY, along=0.45)
                v3 = mb.add_vert(p3, n_fwd, side_col, met=0.12, rgh=0.20, kind=CLEARCOAT_ALLOY, along=0.45)
                mb.add_tri(v0, v1, v2)
                mb.add_tri(v0, v2, v3)

    return mb.finalize(lod)


def audit_lods(lods: list[dict]) -> dict:
    """Programmatic geometry gate: outward CCW winding, zero degenerates, zero mixed-kind tris, LOD budgets."""
    report = {"levels": [], "ok": True, "errors": []}
    for lod in lods:
        verts = lod["vertices"].reshape(-1, VERT_FLOATS)
        inds = lod["indices"].reshape(-1, 3)
        pos = verts[:, 0:3]
        nrm = verts[:, 3:6]
        kinds = np.round(verts[:, 13]).astype(np.int32)
        if not np.all(np.isfinite(verts)):
            report["errors"].append(f"L{lod['lod']}: non-finite vertex floats")
        p0, p1, p2 = pos[inds[:, 0]], pos[inds[:, 1]], pos[inds[:, 2]]
        cross = np.cross(p1 - p0, p2 - p0)
        area2 = np.sum(cross * cross, axis=1)
        degen = int(np.sum(area2 < 1e-13))
        avg_n = nrm[inds[:, 0]] + nrm[inds[:, 1]] + nrm[inds[:, 2]]
        inward = int(np.sum(np.sum(cross * avg_n, axis=1) < -1e-9))
        k0, k1, k2 = kinds[inds[:, 0]], kinds[inds[:, 1]], kinds[inds[:, 2]]
        mixed_kind = int(np.sum((k0 != k1) | (k1 != k2)))
        if degen > 0:
            report["errors"].append(f"L{lod['lod']}: {degen} degenerate triangles")
        if inward > 0:
            report["errors"].append(f"L{lod['lod']}: {inward} inward-wound triangles")
        if mixed_kind > 0:
            report["errors"].append(f"L{lod['lod']}: {mixed_kind} mixed-finish-kind triangles")
        report["levels"].append({
            "lod": lod["lod"],
            "verts": lod["vertexCount"],
            "tris": lod["triangles"],
            "degen": degen,
            "inward": inward,
            "mixedKind": mixed_kind,
        })
    l0_tris, l1_tris, l2_tris = [r["tris"] for r in report["levels"]]
    if l0_tris < 1200:
        report["errors"].append(f"L0 too sparse ({l0_tris} tris < 1200)")
    if l1_tris > max(1400, int(l0_tris * 0.45)):
        report["errors"].append(f"L1 budget exceeded ({l1_tris} vs L0 {l0_tris})")
    if l2_tris > 120 or report["levels"][2]["verts"] > 80:
        report["errors"].append(f"L2 budget exceeded ({l2_tris} tris, {report['levels'][2]['verts']} verts)")
    report["ok"] = len(report["errors"]) == 0
    return report


def encode_whl1(wheel_id: str, analysis: dict, lods: list[dict]) -> bytes:
    """Pack 3 indexed LODs into a 4-byte-aligned `WHL1` binary file."""
    assert_valid_wheel_id(wheel_id)
    fin = analysis["finish"]
    sections_meta: dict[str, list[int]] = {}
    chunks: list[bytes] = []
    offset = 0

    def add_section(name: str, raw: bytes) -> None:
        nonlocal offset
        pad = (4 - (len(raw) & 3)) & 3
        sections_meta[name] = [offset, len(raw)]
        chunks.append(raw + (b"\x00" * pad))
        offset += len(raw) + pad

    levels_meta = []
    for lod in lods:
        i = lod["lod"]
        add_section(f"L{i}.vertex", lod["vertices"].astype("<f4", copy=False).tobytes())
        idx_dtype = "<u4" if lod["indexFormat"] == "uint32" else "<u2"
        add_section(f"L{i}.index", lod["indices"].astype(idx_dtype, copy=False).tobytes())
        levels_meta.append({
            "lod": i,
            "vertexCount": int(lod["vertexCount"]),
            "indexCount": int(lod["indexCount"]),
            "indexFormat": lod["indexFormat"],
            "triangles": int(lod["triangles"]),
        })

    header = {
        "version": WHEEL_PACK_VERSION,
        "id": wheel_id,
        "source": "reference-image",
        "rimShare": float(analysis["rim_share"]),
        "spokeCount": int(analysis["spoke_count"]),
        "style": str(analysis["style"]),
        "tread": str(analysis["tread"]),
        "shoulder": float(analysis["shoulder"]),
        "lettering": bool(analysis["lettering"]),
        "caliper": [float(c) for c in analysis["caliper"]],
        "cap": [float(c) for c in analysis["cap"]],
        "finish": {
            "color": [float(c) for c in fin["color"]],
            "lipColor": [float(c) for c in fin["lipColor"]],
            "metallic": float(fin["metallic"]),
            "roughness": float(fin["roughness"]),
            "clearcoat": float(fin["clearcoat"]),
        },
        "levels": levels_meta,
        "sections": sections_meta,
    }
    hb = json.dumps(header, separators=(",", ":")).encode("utf-8")
    hpad = (4 - (len(hb) & 3)) & 3
    hb_padded = hb + (b" " * hpad)
    return WHEEL_PACK_MAGIC + struct.pack("<I", len(hb_padded)) + hb_padded + b"".join(chunks)


def face_picture(lod: dict, sz: int) -> np.ndarray:
    """The built wheel from straight ahead, nearest face first, lit from above: what the mesh is, not what was meant."""
    v = lod["vertices"].reshape(-1, VERT_FLOATS)
    tri = v[lod["indices"].reshape(-1, 3).astype(np.int64)]
    n = np.cross(tri[:, 1, :3] - tri[:, 0, :3], tri[:, 2, :3] - tri[:, 0, :3])
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    front = np.flatnonzero(n[:, 2] > 1e-4)
    front = front[np.argsort(tri[front, :, 2].mean(1), kind="stable")]
    shade = np.clip(0.35 + 0.65 * (0.35 * n[:, 1] + 0.94 * n[:, 2]), 0, 1)
    big = Image.new("RGB", (sz * 2, sz * 2), (24, 25, 28))
    dr = ImageDraw.Draw(big)
    for t in front:
        col = np.power(np.clip(tri[t, :, 6:9].mean(0) * shade[t], 0, 1), 1 / 2.2) * 255
        dr.polygon([(sz * (1 + x), sz * (1 - y)) for x, y in tri[t, :, :2]], fill=tuple(int(c) for c in col))
    return np.asarray(big.resize((sz, sz), Image.Resampling.LANCZOS))


def save_diagnostic_sheet(
    crop_rgb: np.ndarray,
    analysis: dict,
    out_path: Path,
    lod: dict,
) -> None:
    """Save a 3-panel diagnostic strip: Reference Crop | Folded Polar | the built wheel, seen from the side."""
    sz = 256
    crop_img = Image.fromarray(crop_rgb).resize((sz, sz), Image.Resampling.LANCZOS)

    # Reconstruct Cartesian view of folded polar image
    fold = analysis["fold_rgb"]
    nr, na_s, _ = fold.shape
    n_sp = analysis["spoke_count"]
    yy, xx = np.mgrid[-1.0:1.0:complex(sz), -1.0:1.0:complex(sz)]
    rr = np.sqrt(xx * xx + yy * yy)
    th = (np.arctan2(yy, xx) + 2.0 * math.pi) % (2.0 * math.pi / n_sp)
    ri = np.clip((rr * (nr - 1)).astype(np.int32), 0, nr - 1)
    ti = np.clip((th / (2.0 * math.pi / n_sp) * na_s).astype(np.int32), 0, na_s - 1)
    fold_cart = fold[ri, ti]
    fold_cart[rr > 1.0] = 0.08
    fold_img = Image.fromarray(np.clip(fold_cart * 255.0, 0, 255).astype(np.uint8))

    bp = Image.fromarray(face_picture(lod, sz))

    sheet = Image.new("RGB", (sz * 3, sz + 22), (18, 19, 22))
    sheet.paste(crop_img, (0, 22))
    sheet.paste(fold_img, (sz, 22))
    sheet.paste(bp, (sz * 2, 22))
    s_dr = ImageDraw.Draw(sheet)
    s_dr.text((6, 4), "Ref crop", fill=(210, 210, 210))
    s_dr.text((sz + 6, 4), f"Folded N={n_sp} R={analysis['rim_share']:.2f}", fill=(210, 210, 210))
    s_dr.text((sz * 2 + 6, 4), f"{analysis['style']} ({'traced' if analysis.get('traced') else analysis['arch']['topology']})", fill=(210, 210, 210))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path)


def build_wheel_from_refs(
    *,
    wheel_id: str,
    out_bin: Path,
    out_meta: Path,
    ref_views: Path | None = None,
    ref_image: Path | None = None,
    spoke_override: int | None = None,
    rim_share_override: float | None = None,
    style_override: str | None = None,
    crop_out: Path | None = None,
    preview_out: Path | None = None,
    wheels: dict | None = None,
    face: str = "auto",
    crop_image: Path | None = None,
) -> dict:
    assert_valid_wheel_id(wheel_id)
    view_paths = [crop_image] if crop_image is not None else _pick_side_views(ref_views, ref_image)

    picks = []
    for vp in view_paths:
        img = np.asarray(Image.open(vp).convert("RGB"))
        found = [crop_wheel_circle(img)] if crop_image is not None else detect_wheel_circles(img)
        picks += [{**w_cand, "img": img, "path": vp} for w_cand in found]
    if not picks:
        raise RuntimeError("no wheel detected in reference side views")
    picks.sort(key=lambda p: -p["score"])
    best_pick = picks[0]

    img = best_pick["img"]
    cx, cy, r = best_pick["cx"], best_pick["cy"], best_pick["r"]
    h, w, _ = img.shape
    pad = int(round(r * 1.15))
    x0, x1 = max(0, int(round(cx)) - pad), min(w, int(round(cx)) + pad)
    y0, y1 = max(0, int(round(cy)) - pad), min(h, int(round(cy)) + pad)
    crop = img[y0:y1, x0:x1]
    if crop_out is not None:
        crop_out.parent.mkdir(parents=True, exist_ok=True)
        Image.fromarray(crop).save(crop_out)

    polar = sample_polar(img, cx, cy, r)
    analysis = analyze_wheel_reference(
        polar,
        spoke_override=spoke_override,
        rim_share_override=rim_share_override,
        style_override=style_override,
    )
    read = {"used": False, "why": "--face parametric"}
    if face == "auto":
        polars = [rgb_luma(polar)] + [rgb_luma(sample_polar(p["img"], p["cx"], p["cy"], p["r"])) for p in picks[1:]]
        seen = wheel_trace.read_face(polars, analysis["rim_share"], analysis["spoke_count"], parametric_arms(analysis), analysis["caliper_angles"])
        analysis["traced"], analysis["rotor"], read = seen["arms"], seen["rotor"], seen["report"]

    lods = [build_wheel_lod(analysis, lod) for lod in (0, 1, 2)]
    if preview_out is not None:
        save_diagnostic_sheet(crop, analysis, preview_out, lods[0])
    audit = audit_lods(lods)
    clearance = wheel_clearance(lods[0], wheels)
    if wheels and not clearance["ok"]:
        audit["errors"].append(f"the caliper does not clear the wheel: {clearance}")
        audit["ok"] = False
    if not audit["ok"]:
        raise RuntimeError(f"wheelpack geometry gate failed for {wheel_id}: {'; '.join(audit['errors'])}")

    packed = encode_whl1(wheel_id, analysis, lods)
    out_bin.parent.mkdir(parents=True, exist_ok=True)
    out_bin.write_bytes(packed)

    meta = {
        "ok": True,
        "id": wheel_id,
        "source": "reference-image",
        "reference": analysis["reference"],
        "rim_share": analysis["rim_share"],
        "rim_share_clamped": analysis["rim_share_clamped"],
        "spoke_count": analysis["spoke_count"],
        "style": analysis["style"],
        "topology": "traced" if analysis.get("traced") else analysis["arch"]["topology"],
        "face": read,
        "rotor_radius": None if not analysis.get("rotor") else round(analysis["rotor"], 4),
        "clearance": clearance,
        "tread": analysis["tread"],
        "shoulder": analysis["shoulder"],
        "caliper": analysis["caliper"],
        "cap": analysis["cap"],
        "center_lock": analysis["center_lock"],
        "bytes": len(packed),
        "sha256": hashlib.sha256(packed).hexdigest(),
        "gate": audit,
    }
    out_meta.parent.mkdir(parents=True, exist_ok=True)
    out_meta.write_text(json.dumps(meta, indent=2) + "\n", encoding="utf-8")
    return meta


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Build reusable WHL1 bespoke wheel pack from reference side views.")
    ap.add_argument("--id", required=True, help="Strictly in-game wheel ID (no real-world brand names)")
    ap.add_argument("--out", required=True, type=Path, help="Output WHL1 .bin path")
    ap.add_argument("--meta", required=True, type=Path, help="Output JSON metadata path")
    ap.add_argument("--ref-views", type=Path, default=None, help="Directory with left.png / right.png")
    ap.add_argument("--ref-image", type=Path, default=None, help="Single reference side-view image")
    ap.add_argument("--crop", type=Path, default=None, help="Standalone single-view wheel crop on a plain backdrop, tyre >= 175 px across")
    ap.add_argument("--length-mm", type=float, default=None, help="Optional vehicle length in mm")
    ap.add_argument("--spokes", type=int, default=None, help="Optional spoke count override")
    ap.add_argument("--rim-share", type=float, default=None, help="Optional rim-to-tyre radius ratio override")
    ap.add_argument("--style", type=str, default=None, help="Optional finish style override")
    ap.add_argument("--wheels", type=Path, default=None, help="The car's wheels.json: checks the caliper's clearance in mm on its smallest wheel")
    ap.add_argument("--face", choices=("auto", "parametric"), default="auto", help="auto: spokes traced off the photograph where they match it better; parametric: never")
    ap.add_argument("--crop-out", type=Path, default=None, help="Optional wheel reference crop PNG path")
    ap.add_argument("--preview-out", type=Path, default=None, help="Optional diagnostic sheet PNG path")
    ap.add_argument("--allow-fallback", action="store_true", help="Emit fallback wheel.json instead of failing assembly")
    args = ap.parse_args(argv)

    try:
        meta = build_wheel_from_refs(
            wheel_id=args.id,
            out_bin=args.out,
            out_meta=args.meta,
            ref_views=args.ref_views,
            ref_image=args.ref_image,
            spoke_override=args.spokes,
            rim_share_override=args.rim_share,
            style_override=args.style,
            crop_out=args.crop_out,
            preview_out=args.preview_out,
            wheels=json.loads(args.wheels.read_text()) if args.wheels else None,
            face=args.face,
            crop_image=args.crop,
        )
        print(
            f"wheelpack {meta['id']}: N={meta['spoke_count']} topo={meta['topology']} style={meta['style']} "
            f"R={meta['rim_share']:.3f} L0={meta['gate']['levels'][0]['tris']}t "
            f"L1={meta['gate']['levels'][1]['tris']}t L2={meta['gate']['levels'][2]['tris']}t ({meta['bytes']} B)"
        )
        return 0
    except Exception as exc:
        if args.allow_fallback:
            if args.out.exists():
                args.out.unlink()
            args.meta.parent.mkdir(parents=True, exist_ok=True)
            args.meta.write_text(
                json.dumps({"ok": False, "fallback": True, "id": args.id, "reason": str(exc)}, indent=2) + "\n",
                encoding="utf-8",
            )
            print(f"wheelpack {args.id}: fallback to procedural wheels ({exc})")
            return 0
        raise


if __name__ == "__main__":
    raise SystemExit(main())
