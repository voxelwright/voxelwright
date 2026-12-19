"""Pre-skin studio specular de-lighting stage for car views and outside textures (#2097, #1970).

Removes baked studio lightbox specular stripes on painted hood/roof/trunk/door panels BEFORE
`skin.py` projection, without shifting vivid paint hue (<= 6 sRGB mean hue shift).

Two modes:
  --mode stabledelight  Uses locally cached Apache-2.0 StableDelight weights in
                        `~/.village/engine/local-gen/delight/` (or `VW_DELIGHT_DIR`) when installed
                        with CUDA available, blending ONLY its de-lit CIELAB L* channel with the
                        original image's a*b* chroma so vivid car paint never shifts hue, and
                        cleanly unloading CUDA cache afterward. Automatically falls back to `lab`
                        when weights, torch/diffusers, or CUDA are unavailable.
  --mode lab            Fast, deterministic pure-NumPy/SciPy CIELAB luminance-only specular
                        highlight suppression: detects blown studio lightbox stripes (high L*,
                        low chroma relative to the surrounding panel) and suppresses L* toward
                        the local panel luminance while preserving a*b* chroma 100% (0 hue shift)
                        and leaving matte black trim, glass, and lamps untouched.
  --mode auto           Default: uses `stabledelight` when installed and CUDA is ready, else `lab`.

Usage:
  python -I -B engine/sf/assemble/delight.py <in.glb|in.png|in_dir> <out.glb|out.png|out_dir>
      [--report <report.json>] [--mode auto|stabledelight|lab] [--no-delight]
      [--opt-in] [--enable]
"""
import argparse
import gc
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from PIL import Image
from scipy import ndimage as ndi

# IEC 61966-2-1 sRGB <-> CIE XYZ (D65, 2 deg) matrices.
_M_RGB2XYZ = np.array([
    [0.4124564, 0.3575761, 0.1804375],
    [0.2126729, 0.7151522, 0.0721750],
    [0.0193339, 0.1191920, 0.9503041],
], dtype=np.float64)
_M_XYZ2RGB = np.array([
    [3.2404542, -1.5371385, -0.4985314],
    [-0.9692660, 1.8760108, 0.0415560],
    [0.0556434, -0.2040259, 1.0572252],
], dtype=np.float64)
_D65 = np.array([0.95047, 1.00000, 1.08883], dtype=np.float64)
_LAB_EPS = 216.0 / 24389.0
_LAB_KAPPA = 24389.0 / 27.0

# Thresholds for studio lightbox specular stripe detection in CIELAB.
DARK_TRIM_L = 32.0        # L* below this is matte black trim / tyres / cavities (never touched)
BACKDROP_TOL = 28.0       # border-connected uniform studio backdrop tolerance (sRGB)
MASK_EXCLUDE_THR = 32     # glTF maskTexture channel threshold (glass/head/tail/reflector)
IMAGE_EXTS = ('.png', '.jpg', '.jpeg', '.webp')


def _smoothstep(edge0, edge1, x):
    t = np.clip((x - edge0) / max(edge1 - edge0, 1e-6), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def srgb_to_lab(rgb8):
    """Convert uint8 or float [0..255] sRGB (..., 3) to float64 CIELAB (L* in 0..100, a*, b*)."""
    c = np.clip(np.asarray(rgb8, dtype=np.float64) / 255.0, 0.0, 1.0)
    lin = np.where(c <= 0.04045, c / 12.92, np.power((c + 0.055) / 1.055, 2.4))
    xyz = lin @ _M_RGB2XYZ.T
    t = xyz / _D65
    f = np.where(t > _LAB_EPS, np.cbrt(np.maximum(t, 0.0)), (_LAB_KAPPA * t + 16.0) / 116.0)
    L = 116.0 * f[..., 1] - 16.0
    a = 500.0 * (f[..., 0] - f[..., 1])
    b = 200.0 * (f[..., 1] - f[..., 2])
    return np.stack([L, a, b], axis=-1)


def _lab_to_linear_rgb(L, a, b):
    fy = (L + 16.0) / 116.0
    fx = fy + a / 500.0
    fz = fy - b / 200.0
    x = np.where(fx ** 3 > _LAB_EPS, fx ** 3, (116.0 * fx - 16.0) / _LAB_KAPPA)
    y = np.where(L > _LAB_KAPPA * _LAB_EPS, ((L + 16.0) / 116.0) ** 3, L / _LAB_KAPPA)
    z = np.where(fz ** 3 > _LAB_EPS, fz ** 3, (116.0 * fz - 16.0) / _LAB_KAPPA)
    xyz = np.stack([x * _D65[0], y * _D65[1], z * _D65[2]], axis=-1)
    return xyz @ _M_XYZ2RGB.T


def lab_to_srgb(lab):
    """Convert CIELAB (..., 3) back to uint8 sRGB, preserving exact hue angle at the gamut edge."""
    L = np.clip(lab[..., 0], 0.0, 100.0)
    a = lab[..., 1].copy()
    b = lab[..., 2].copy()
    lin = _lab_to_linear_rgb(L, a, b)
    # If any channel leaves [0, 1] after L* adjustment, pull chroma radially toward neutral
    # along the exact same hue ray (atan2(b*, a*) invariant) via a few bisection steps.
    oob = (lin.min(axis=-1) < 0.0) | (lin.max(axis=-1) > 1.0)
    if np.any(oob):
        idx = np.nonzero(oob)
        Lo, ao, bo = L[idx], a[idx], b[idx]
        lo_s = np.zeros_like(Lo)
        hi_s = np.ones_like(Lo)
        for _ in range(10):
            mid = 0.5 * (lo_s + hi_s)
            test = _lab_to_linear_rgb(Lo, ao * mid, bo * mid)
            inside = (test.min(axis=-1) >= 0.0) & (test.max(axis=-1) <= 1.0)
            lo_s = np.where(inside, mid, lo_s)
            hi_s = np.where(inside, hi_s, mid)
        a[idx] = ao * lo_s
        b[idx] = bo * lo_s
        lin = _lab_to_linear_rgb(L, a, b)
    lin = np.clip(lin, 0.0, 1.0)
    srgb = np.where(lin <= 0.0031308, 12.92 * lin, 1.055 * np.power(lin, 1.0 / 2.4) - 0.055)
    return np.clip(np.rint(srgb * 255.0), 0.0, 255.0).astype(np.uint8)


def detect_backdrop(rgb8):
    """Detect uniform border-connected studio backdrop on a studio view image."""
    h, w = rgb8.shape[:2]
    b = max(2, round(min(h, w) * 0.01))
    rgb = rgb8.astype(np.float32)
    border = np.concatenate([
        rgb[:b].reshape(-1, 3),
        rgb[-b:].reshape(-1, 3),
        rgb[:, :b].reshape(-1, 3),
        rgb[:, -b:].reshape(-1, 3),
    ], axis=0)
    bg_col = np.median(border, axis=0)
    # Only treat as studio backdrop if border is actually mostly uniform.
    if float(np.mean(np.linalg.norm(border - bg_col, axis=-1) <= BACKDROP_TOL)) < 0.65:
        return np.zeros((h, w), dtype=bool)
    near = np.linalg.norm(rgb - bg_col, axis=-1) <= BACKDROP_TOL
    seed = np.zeros((h, w), dtype=bool)
    seed[0, :] = near[0, :]
    seed[-1, :] = near[-1, :]
    seed[:, 0] = near[:, 0]
    seed[:, -1] = near[:, -1]
    if not seed.any():
        return np.zeros((h, w), dtype=bool)
    return ndi.binary_propagation(seed, mask=near)


def mean_hue_delta_srgb(before_rgb8, after_rgb8, mask=None):
    """Mean per-pixel sRGB chromaticity (hue/chroma offset from pixel luma) shift in [0..255] units.

    Measures change in zero-mean RGB chrominance `(R - M, G - M, B - M)` where `M = (R+G+B)/3`,
    which is 0 under pure achromatic luminance shifts and rises immediately if paint hue shifts.
    """
    b = before_rgb8.astype(np.float64)
    a = after_rgb8.astype(np.float64)
    if mask is not None:
        if not np.any(mask):
            return 0.0
        b = b[mask]
        a = a[mask]
    else:
        b = b.reshape(-1, 3)
        a = a.reshape(-1, 3)
    cb = b - b.mean(axis=-1, keepdims=True)
    ca = a - a.mean(axis=-1, keepdims=True)
    return float(np.mean(np.abs(ca - cb)))


def delight_lab(rgb8, exclude_mask=None):
    """Deterministic pure-NumPy/SciPy CIELAB luminance-only specular highlight suppression.

    Detects blown studio lightbox specular stripes (high L*, low chroma streaks standing above
    the local body panel) and suppresses L* smoothly toward the local panel luminance while
    preserving a*b* chroma 100% (0 hue shift) and leaving matte black trim untouched.
    Returns (out_rgb8, stats_dict).
    """
    h, w = rgb8.shape[:2]
    lab = srgb_to_lab(rgb8)
    L = lab[..., 0]
    a = lab[..., 1]
    b = lab[..., 2]
    C = np.hypot(a, b)

    if exclude_mask is None:
        fg = np.ones((h, w), dtype=bool)
    else:
        fg = ~np.asarray(exclude_mask, dtype=bool)

    dark_trim = L < DARK_TRIM_L
    eligible = fg & ~dark_trim
    if int(eligible.sum()) < 16:
        return rgb8.copy(), {
            'pixels_delit': 0,
            'mean_hue_delta_srgb': 0.0,
            'peak_l_before': round(float(L[fg].max()) if fg.any() else 0.0, 2),
            'peak_l_after': round(float(L[fg].max()) if fg.any() else 0.0, 2),
        }

    # Broad panel luminance/chroma baseline over non-dark foreground pixels.
    # For large atlases (> 512 px), compute smooth low-frequency Gaussian references on a
    # 512 px working grid (20x faster than sigma=100+ on 2048x2048, identical low-pass field).
    work_max = 512
    scale_ds = min(1.0, float(work_max) / float(max(h, w)))
    def _gauss_fast(arr, sig):
        if scale_ds >= 0.999 or sig < 6.0:
            return ndi.gaussian_filter(arr, sigma=sig)
        sh, sw = max(16, int(round(h * scale_ds))), max(16, int(round(w * scale_ds)))
        small = np.asarray(Image.fromarray(arr.astype(np.float32), mode='F').resize((sw, sh), Image.Resampling.BILINEAR), np.float64)
        filt = ndi.gaussian_filter(small, sigma=max(1.0, sig * scale_ds))
        return np.asarray(Image.fromarray(filt.astype(np.float32), mode='F').resize((w, h), Image.Resampling.BILINEAR), np.float64)

    sigma = max(12.0, min(h, w) * 0.05)
    elig_f = eligible.astype(np.float64)
    denom_broad = np.maximum(_gauss_fast(elig_f, sigma), 1e-6)
    L_broad = _gauss_fast(L * elig_f, sigma) / denom_broad

    # Exclude obvious blown specular cores from the refined local panel reference so a wide
    # lightbox stripe does not pull its own local reference luminance up toward white.
    L_excess_init = L - L_broad
    spec_core = eligible & (L > 76.0) & (C < 32.0) & (L_excess_init > 6.0)
    ref_mask = eligible & ~spec_core
    # If the car is almost entirely neutral bright white, keep all eligible pixels as reference.
    if int(ref_mask.sum()) < max(16, int(0.15 * eligible.sum())):
        ref_mask = eligible

    ref_f = ref_mask.astype(np.float64)
    sigma_ref = max(14.0, min(h, w) * 0.06)
    denom_ref = _gauss_fast(ref_f, sigma_ref)
    has_ref = denom_ref > 1e-3
    fallback_L = float(np.median(L[ref_mask]))
    fallback_C = float(np.median(C[ref_mask]))
    L_ref = np.where(has_ref, _gauss_fast(L * ref_f, sigma_ref) / np.maximum(denom_ref, 1e-6), fallback_L)
    C_ref = np.where(has_ref, _gauss_fast(C * ref_f, sigma_ref) / np.maximum(denom_ref, 1e-6), fallback_C)

    # Blend slightly toward global non-specular panel median when a very wide stripe spans
    # most of the Gaussian kernel footprint.
    local_coverage = np.clip(denom_ref / np.maximum(denom_broad, 1e-6), 0.0, 1.0)
    L_ref = local_coverage * L_ref + (1.0 - local_coverage) * fallback_L
    C_ref = local_coverage * C_ref + (1.0 - local_coverage) * fallback_C

    dL = np.maximum(0.0, L - L_ref)
    is_color = _smoothstep(10.0, 22.0, C_ref)

    # 1. Blown white studio lightbox stripes on colored panels: high L*, elevated over local panel, AND measurable chroma drop
    #    (requiring chroma_drop guarantees saturated bright paints like yellow (255,255,0) are never altered).
    chroma_drop = 1.0 - C / np.maximum(C_ref, 1.0)
    w_blown_color = (
        _smoothstep(70.0, 88.0, L)
        * _smoothstep(6.0, 22.0, dL)
        * _smoothstep(0.15, 0.55, chroma_drop)
    )
    # 2. Localized super-bright studio specular stripes on neutral/white/silver panels:
    #    require clipped white (L* > 97.5, RGB >= ~248) AND a square morphological top-hat so large
    #    flat white panels (including their 90-deg corners on an atlas) are 100% untouched while
    #    narrow blown-out lightbox stripes are suppressed cleanly.
    hot_neutral = eligible & (L > 97.5)
    if hot_neutral.any():
        r_hat = max(3, int(round(min(h, w) * 0.04)))
        if scale_ds < 0.999 and r_hat > 8:
            sh, sw = max(16, int(round(h * scale_ds))), max(16, int(round(w * scale_ds)))
            r_ds = max(3, int(round(r_hat * scale_ds)))
            hot_ds = np.asarray(Image.fromarray(hot_neutral.astype(np.uint8) * 255).resize((sw, sh), Image.Resampling.NEAREST)) > 127
            sq = np.ones((2 * r_ds + 1, 2 * r_ds + 1), dtype=bool)
            opened_ds = ndi.binary_dilation(ndi.binary_erosion(hot_ds, structure=sq), structure=sq)
            opened = np.asarray(Image.fromarray(opened_ds.astype(np.uint8) * 255).resize((w, h), Image.Resampling.NEAREST)) > 127
        else:
            sq = np.ones((2 * r_hat + 1, 2 * r_hat + 1), dtype=bool)
            opened = ndi.binary_dilation(ndi.binary_erosion(hot_neutral, structure=sq), structure=sq)
        narrow_stripe = (hot_neutral & ~opened).astype(np.float64)
    else:
        narrow_stripe = np.zeros_like(L)
    w_blown_neutral = narrow_stripe * _smoothstep(10.0, 24.0, dL)
    w_spec = is_color * w_blown_color + (1.0 - is_color) * w_blown_neutral
    w = np.clip(w_spec, 0.0, 1.0)
    w = np.where(eligible, w, 0.0)
    # Feather edges lightly so highlight boundaries stay smooth; keep dark trim strictly zero.
    w = ndi.gaussian_filter(w, sigma=1.0)
    w = np.where(eligible, np.clip(w, 0.0, 1.0), 0.0)

    # Suppress L* smoothly toward local panel luminance while keeping a* and b* 100% unchanged.
    L_new = L - w * 0.90 * dL
    changed = (L - L_new) > 0.5
    L_out = np.where(changed, L_new, L)
    out_lab = np.stack([L_out, a, b], axis=-1)
    out_rgb8 = lab_to_srgb(out_lab)
    # Guarantee pixels outside changed regions (including matte black trim & backdrop) are bit-exact.
    out_rgb8 = np.where(changed[..., None], out_rgb8, rgb8)

    paint_eval = eligible & (C >= 12.0)
    hue_mask = paint_eval if paint_eval.any() else eligible
    hue_delta = mean_hue_delta_srgb(rgb8, out_rgb8, mask=hue_mask)
    peak_before = float(L[eligible].max())
    peak_after = float(srgb_to_lab(out_rgb8)[..., 0][eligible].max())
    return out_rgb8, {
        'pixels_delit': int(changed.sum()),
        'mean_hue_delta_srgb': round(hue_delta, 3),
        'peak_l_before': round(peak_before, 2),
        'peak_l_after': round(peak_after, 2),
    }


def delight_home():
    return os.path.abspath(os.environ.get('VW_DELIGHT_DIR') or os.path.expanduser('~/.village/engine/local-gen/delight'))


def _find_stabledelight_weights(root):
    if not os.path.isdir(root):
        return None
    for candidate in (
        os.path.join(root, 'model'),
        os.path.join(root, 'weights'),
        os.path.join(root, 'stable-delight'),
        root,
    ):
        if os.path.isfile(os.path.join(candidate, 'model_index.json')):
            return candidate
    return None


def _run_stabledelight_inproc(rgb8, weights_dir):
    import torch
    if not torch.cuda.is_available():
        return None, 'no CUDA device available'
    try:
        from diffusers import DiffusionPipeline
    except Exception as exc:
        return None, f'diffusers import failed: {exc}'
    pipe = None
    try:
        dtype = torch.float16
        pipe = DiffusionPipeline.from_pretrained(weights_dir, torch_dtype=dtype, local_files_only=True)
        pipe = pipe.to('cuda')
        im = Image.fromarray(rgb8, 'RGB')
        with torch.inference_mode():
            res = pipe(im)
        if hasattr(res, 'prediction'):
            pred = res.prediction
            if hasattr(pred, 'cpu'):
                pred = pred.cpu().numpy()
            arr = np.asarray(pred)
            if arr.ndim == 4:
                arr = arr[0]
            if arr.shape[0] == 3 and arr.ndim == 3:
                arr = np.transpose(arr, (1, 2, 0))
            if arr.dtype != np.uint8:
                arr = np.clip(np.rint(arr * (255.0 if arr.max() <= 1.5 else 1.0)), 0, 255).astype(np.uint8)
        elif hasattr(res, 'images') and res.images:
            arr = np.asarray(res.images[0].convert('RGB'), dtype=np.uint8)
        else:
            return None, 'unexpected StableDelight output format'
        if arr.shape[:2] != rgb8.shape[:2]:
            arr = np.asarray(Image.fromarray(arr, 'RGB').resize((rgb8.shape[1], rgb8.shape[0]), Image.Resampling.LANCZOS), dtype=np.uint8)
        return arr, None
    except Exception as exc:
        return None, f'StableDelight inference failed: {exc}'
    finally:
        if pipe is not None:
            try:
                pipe.to('cpu')
            except Exception:
                pass
            del pipe
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()


def _run_stabledelight_raw(rgb8):
    """Run locally cached Apache-2.0 StableDelight on CUDA (either in-process or via its venv)."""
    root = delight_home()
    weights_dir = _find_stabledelight_weights(root)
    if not weights_dir:
        return None, f'StableDelight weights not cached at {root}'

    # Prefer a dedicated delight venv if present so the assembler venv stays torch-free.
    venv_py = os.path.join(root, 'venv', 'bin', 'python')
    if os.path.isfile(venv_py) and os.path.realpath(venv_py) != os.path.realpath(sys.executable):
        with tempfile.TemporaryDirectory(prefix='vw-delight-sd-') as tmp:
            in_p = os.path.join(tmp, 'in.png')
            out_p = os.path.join(tmp, 'out.png')
            Image.fromarray(rgb8, 'RGB').save(in_p, 'PNG')
            try:
                r = subprocess.run(
                    [venv_py, '-I', '-B', os.path.abspath(__file__), '--sd-worker', in_p, out_p, weights_dir],
                    capture_output=True, text=True, timeout=180,
                )
            except subprocess.TimeoutExpired:
                return None, 'StableDelight worker timed out after 180 s'
            if r.returncode != 0 or not os.path.isfile(out_p):
                tail = (r.stderr.strip().splitlines() or ['no message'])[-1][:240]
                return None, f'StableDelight worker exited {r.returncode}: {tail}'
            return np.asarray(Image.open(out_p).convert('RGB'), dtype=np.uint8), None

    try:
        import torch  # noqa: F401
    except Exception:
        return None, f'torch not installed in {sys.executable} and no venv at {venv_py}'
    return _run_stabledelight_inproc(rgb8, weights_dir)


def delight_image_array(rgb8, mode='auto', exclude_mask=None):
    """De-light one uint8 RGB image array. Returns (out_rgb8, report_dict)."""
    requested = mode
    if mode in ('auto', 'stabledelight'):
        sd_rgb, why = _run_stabledelight_raw(rgb8)
        if sd_rgb is not None:
            # Blend ONLY StableDelight's CIELAB L* with original a*b* so vivid paint hue never shifts,
            # keeping matte dark trim and excluded regions (backdrop/glass/lamps) untouched.
            orig_lab = srgb_to_lab(rgb8)
            sd_lab = srgb_to_lab(sd_rgb)
            L_orig = orig_lab[..., 0]
            L_sd = sd_lab[..., 0]
            fg = np.ones(rgb8.shape[:2], dtype=bool) if exclude_mask is None else ~np.asarray(exclude_mask, dtype=bool)
            eligible = fg & (L_orig >= DARK_TRIM_L)
            # Only suppress highlights where StableDelight lowered luminance (never blow out shadows).
            L_new = np.where(eligible, np.minimum(L_orig, L_sd), L_orig)
            changed = (L_orig - L_new) > 0.5
            L_out = np.where(changed, L_new, L_orig)
            out_rgb8 = lab_to_srgb(np.stack([L_out, orig_lab[..., 1], orig_lab[..., 2]], axis=-1))
            out_rgb8 = np.where(changed[..., None], out_rgb8, rgb8)
            C = np.hypot(orig_lab[..., 1], orig_lab[..., 2])
            paint_eval = eligible & (C >= 12.0)
            hue_mask = paint_eval if paint_eval.any() else eligible
            return out_rgb8, {
                'enabled': True,
                'mode': 'stabledelight',
                'requested_mode': requested,
                'fallback_reason': None,
                'pixels_delit': int(changed.sum()),
                'mean_hue_delta_srgb': round(mean_hue_delta_srgb(rgb8, out_rgb8, mask=hue_mask), 3),
                'peak_l_before': round(float(L_orig[eligible].max()) if eligible.any() else 0.0, 2),
                'peak_l_after': round(float(srgb_to_lab(out_rgb8)[..., 0][eligible].max()) if eligible.any() else 0.0, 2),
            }
        if mode == 'stabledelight':
            print(f'delight: StableDelight unavailable ({why}), falling back to CIELAB lab mode', file=sys.stderr)
        out_rgb8, stats = delight_lab(rgb8, exclude_mask=exclude_mask)
        return out_rgb8, {
            'enabled': True,
            'mode': 'lab',
            'requested_mode': requested,
            'fallback_reason': why,
            **stats,
        }
    if mode == 'lab':
        out_rgb8, stats = delight_lab(rgb8, exclude_mask=exclude_mask)
        return out_rgb8, {
            'enabled': True,
            'mode': 'lab',
            'requested_mode': requested,
            'fallback_reason': None,
            **stats,
        }
    raise ValueError(f'delight: unknown mode {mode!r} (expected auto, stabledelight, or lab)')


def delight_single_image(in_path, out_path, mode='auto', enabled=True):
    """De-light a single studio view image file."""
    t0 = time.time()
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    if not enabled:
        if os.path.abspath(in_path) != os.path.abspath(out_path):
            shutil.copyfile(in_path, out_path)
        return {
            'enabled': False,
            'mode': 'passthrough',
            'requested_mode': mode,
            'fallback_reason': None,
            'pixels_delit': 0,
            'mean_hue_delta_srgb': 0.0,
            'seconds': round(time.time() - t0, 3),
        }
    im = Image.open(in_path)
    has_alpha = im.mode in ('RGBA', 'LA') or ('transparency' in im.info)
    rgba = np.asarray(im.convert('RGBA'), dtype=np.uint8) if has_alpha else None
    rgb8 = rgba[..., :3] if has_alpha else np.asarray(im.convert('RGB'), dtype=np.uint8)
    exclude = detect_backdrop(rgb8)
    if has_alpha:
        exclude = exclude | (rgba[..., 3] < 128)
    out_rgb8, rep = delight_image_array(rgb8, mode=mode, exclude_mask=exclude)
    if has_alpha:
        out_rgba = np.dstack([out_rgb8, rgba[..., 3]])
        Image.fromarray(out_rgba, 'RGBA').save(out_path)
    else:
        Image.fromarray(out_rgb8, 'RGB').save(out_path)
    rep['seconds'] = round(time.time() - t0, 3)
    return rep


def delight_dir(in_dir, out_dir, mode='auto', enabled=True):
    """De-light a directory of 4-views (or any PNG/JPG/WEBP images) into out_dir."""
    t0 = time.time()
    os.makedirs(out_dir, exist_ok=True)
    entries = sorted(os.listdir(in_dir))
    views_rep = {}
    total_pixels = 0
    hue_deltas = []
    modes_used = set()
    fallback_reason = None
    for name in entries:
        src = os.path.join(in_dir, name)
        dst = os.path.join(out_dir, name)
        if not os.path.isfile(src):
            continue
        if not name.lower().endswith(IMAGE_EXTS):
            if os.path.abspath(src) != os.path.abspath(dst):
                shutil.copyfile(src, dst)
            continue
        r = delight_single_image(src, dst, mode=mode, enabled=enabled)
        stem = os.path.splitext(name)[0]
        views_rep[stem] = r
        total_pixels += int(r.get('pixels_delit', 0))
        hue_deltas.append(float(r.get('mean_hue_delta_srgb', 0.0)))
        modes_used.add(r.get('mode', 'passthrough'))
        if r.get('fallback_reason') and fallback_reason is None:
            fallback_reason = r['fallback_reason']
    used_mode = 'passthrough' if not enabled else (next(iter(modes_used)) if len(modes_used) == 1 else 'mixed')
    return {
        'enabled': bool(enabled),
        'mode': used_mode,
        'requested_mode': mode,
        'fallback_reason': fallback_reason,
        'pixels_delit': total_pixels,
        'mean_hue_delta_srgb': round(float(np.mean(hue_deltas)) if hue_deltas else 0.0, 3),
        'views': views_rep,
        'seconds': round(time.time() - t0, 3),
    }


def delight_glb(in_glb, out_glb, mode='auto', enabled=True):
    """De-light the `outside` node's baseColorTexture inside a GLB before skin.py runs.

    Excludes any texel marked as glass, head lamp, tail lamp, or reflector in `extras.maskTexture`,
    and splices only the updated baseColor PNG back via glbw.save so all other nodes, accessors,
    16-bit normal maps, and mask textures stay byte-for-byte untouched.
    """
    t0 = time.time()
    os.makedirs(os.path.dirname(os.path.abspath(out_glb)), exist_ok=True)
    if not enabled:
        if os.path.abspath(in_glb) != os.path.abspath(out_glb):
            shutil.copyfile(in_glb, out_glb)
        return {
            'enabled': False,
            'mode': 'passthrough',
            'requested_mode': mode,
            'fallback_reason': None,
            'pixels_delit': 0,
            'mean_hue_delta_srgb': 0.0,
            'seconds': round(time.time() - t0, 3),
        }

    import glbw
    J, B = glbw.load(in_glb)
    outside = next((n for n in J.get('nodes', []) if n.get('name') == 'outside'), None)
    if outside is None:
        raise SystemExit('delight: GLB has no outside node')
    prim = J['meshes'][outside['mesh']]['primitives'][0]
    mat = J['materials'][prim.get('material', 0)]
    base_info = (mat.get('pbrMetallicRoughness') or {}).get('baseColorTexture')
    if base_info is None:
        if os.path.abspath(in_glb) != os.path.abspath(out_glb):
            shutil.copyfile(in_glb, out_glb)
        return {
            'enabled': True,
            'mode': 'passthrough',
            'requested_mode': mode,
            'fallback_reason': 'outside material has no baseColorTexture',
            'pixels_delit': 0,
            'mean_hue_delta_srgb': 0.0,
            'seconds': round(time.time() - t0, 3),
        }

    def read_view_bytes(tex_idx):
        im_def = J['images'][J['textures'][tex_idx]['source']]
        bv_idx = im_def['bufferView']
        bv = J['bufferViews'][bv_idx]
        off = bv.get('byteOffset', 0)
        return bv_idx, B[off:off + bv['byteLength']]

    base_bv, base_bytes = read_view_bytes(base_info['index'])
    base_im = Image.open(io.BytesIO(base_bytes))
    has_alpha = base_im.mode in ('RGBA', 'LA')
    rgba = np.asarray(base_im.convert('RGBA'), dtype=np.uint8) if has_alpha else None
    rgb8 = rgba[..., :3] if has_alpha else np.asarray(base_im.convert('RGB'), dtype=np.uint8)
    h, w = rgb8.shape[:2]

    exclude = np.zeros((h, w), dtype=bool)
    mask_info = (mat.get('extras') or {}).get('maskTexture')
    if mask_info is not None:
        _, mask_bytes = read_view_bytes(mask_info['index'])
        mask_im = Image.open(io.BytesIO(mask_bytes)).convert('RGBA')
        if mask_im.size != (w, h):
            mask_im = mask_im.resize((w, h), Image.Resampling.NEAREST)
        mask_arr = np.asarray(mask_im, dtype=np.uint8)
        exclude |= mask_arr.max(axis=-1) > MASK_EXCLUDE_THR
    if has_alpha:
        exclude |= rgba[..., 3] < 128

    out_rgb8, rep = delight_image_array(rgb8, mode=mode, exclude_mask=exclude)
    buf = io.BytesIO()
    if has_alpha:
        Image.fromarray(np.dstack([out_rgb8, rgba[..., 3]]), 'RGBA').save(buf, 'PNG', compress_level=2)
    else:
        Image.fromarray(out_rgb8, 'RGB').save(buf, 'PNG', compress_level=2)
    glbw.save(out_glb, J, B, {base_bv: buf.getvalue()})
    rep['seconds'] = round(time.time() - t0, 3)
    return rep


def _sd_worker_main(in_path, out_path, weights_dir):
    rgb8 = np.asarray(Image.open(in_path).convert('RGB'), dtype=np.uint8)
    arr, why = _run_stabledelight_inproc(rgb8, weights_dir)
    if arr is None:
        raise SystemExit(why or 'StableDelight worker failed')
    Image.fromarray(arr, 'RGB').save(out_path, 'PNG')


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if len(argv) == 4 and argv[0] == '--sd-worker':
        _sd_worker_main(argv[1], argv[2], argv[3])
        return

    ap = argparse.ArgumentParser(prog='delight.py', description='Pre-skin specular de-lighting stage (StableDelight / CIELAB).')
    ap.add_argument('input', help='input .glb, image file, or 4-view directory')
    ap.add_argument('output', help='output .glb, image file, or directory')
    ap.add_argument('--report', help='optional JSON report path')
    ap.add_argument('--mode', default='auto', choices=['auto', 'stabledelight', 'lab'],
                    help='de-lighting backend (default: auto -> stabledelight if cached+CUDA else lab)')
    ap.add_argument('--no-delight', action='store_true', help='pass through unchanged (0 pixels modified)')
    ap.add_argument('--opt-in', action='store_true', help='pass through unless --enable is also given (used by nodes.json)')
    ap.add_argument('--enable', action='store_true', help='enable de-lighting when --opt-in is set')
    o = ap.parse_args(argv)

    enabled = (not o.no_delight) and (o.enable if o.opt_in else True)
    if os.path.isdir(o.input):
        rep = delight_dir(o.input, o.output, mode=o.mode, enabled=enabled)
    elif o.input.lower().endswith('.glb'):
        rep = delight_glb(o.input, o.output, mode=o.mode, enabled=enabled)
    else:
        rep = delight_single_image(o.input, o.output, mode=o.mode, enabled=enabled)

    if o.report:
        os.makedirs(os.path.dirname(os.path.abspath(o.report)), exist_ok=True)
        with open(o.report, 'w', encoding='utf-8') as f:
            json.dump(rep, f, indent=1)
            f.write('\n')
    print(json.dumps({
        'enabled': rep['enabled'],
        'mode': rep['mode'],
        'pixels_delit': rep['pixels_delit'],
        'mean_hue_delta_srgb': rep['mean_hue_delta_srgb'],
    }))


if __name__ == '__main__':
    main()
