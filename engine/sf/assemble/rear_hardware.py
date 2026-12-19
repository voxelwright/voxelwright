"""Reusable, view-driven headless Blender 4.2 LTS rear hardware stage (#1970).

Runs inside Blender 4.2 (`blender -b -t 4 --python-exit-code 1 -P engine/sf/assemble/rear_hardware.py -- ...`):
  blender -b -t 4 --python-exit-code 1 -P engine/sf/assemble/rear_hardware.py -- \
      <in car.glb> <wells/car.json> <views dir> <key views dir> \
      <out car.glb> <out rear-hardware.json> [--no-diffuser] [--selftest]

Design rules:
- Zero per-car coordinates, zero hosted inputs, zero manual cleanup.
- Reads `outside` geometry from `car.glb` via glbw and NEVER modifies `outside` or any
  existing node, texture, `maskTexture`, `badge`, `cabin`, or `extras`.
- Reads the car's own registered `views/rear.png` and `key/rear.png`.
- Module 1 (layout-driven exhausts + exact flame anchors + matte diffuser valance/fins):
  * Detects symmetric round/oval metallic exhaust tips (dark circular bore + bright
    neutral metallic rim ring, outside lamp/reflector keys).
  * Places crisp beveled double-walled hollow chrome tips seated cleanly into the
    rear bumper/tunnel via BVH raycasts, and records exact flame-anchor coordinates.
  * Only when a wide solid dark matte neutral rear valance is detected (never on
    body-painted lower bumpers or EVs), adds a curved matte-charcoal valance panel
    with sculpted exhaust-tunnel recesses and detected vertical diffuser fins,
    cleanly covering false cavities while preserving real tunnels.
- Appends one `hardware_rear` node with a compact 32x32 colour + linear PBR
  `extras.materialTexture` (unpainted brushed chrome, deep matte bore, matte diffuser).
- On electric vehicles with no detected exhausts or dark valance, passes `car.glb`
  through byte-for-byte unchanged and writes `present: false, exhaust_tips: []`.
"""
import json
import math
import os
import shutil
import struct
import sys
import tempfile
import time
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import bpy
import bmesh
from mathutils import Vector
from mathutils.bvhtree import BVHTree
import numpy as np

import glbw


def _quat_mat(q):
    x, y, z, w = q
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
        [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
        [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
    ], dtype=np.float64)


def read_outside_mesh(J, B):
    """Read the `outside` primitive geometry from loaded GLB JSON/BIN without PIL."""
    ct = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
    nc = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4, 'MAT4': 16}

    def acc(i):
        a = J['accessors'][i]
        v = J['bufferViews'][a['bufferView']]
        o = v.get('byteOffset', 0) + a.get('byteOffset', 0)
        n = nc[a['type']]
        dt = np.dtype(ct[a['componentType']])
        stride = v.get('byteStride', 0)
        if stride and stride != n * dt.itemsize:
            raw = np.frombuffer(B, np.uint8, count=stride * a['count'], offset=o).reshape(a['count'], stride)[:, :n * dt.itemsize]
            return np.ascontiguousarray(raw).view(dt).reshape(a['count'], n)
        return np.frombuffer(B, dt, count=a['count'] * n, offset=o).reshape(a['count'], n)

    node = next(n for n in J['nodes'] if n.get('name') == 'outside')
    M = np.eye(3, dtype=np.float64)
    t = np.zeros(3, dtype=np.float64)
    if 'matrix' in node:
        m = np.array(node['matrix'], dtype=np.float64).reshape(4, 4).T
        M, t = m[:3, :3], m[:3, 3]
    else:
        if 'scale' in node:
            M = M * np.array(node['scale'], dtype=np.float64)[None, :]
        if 'rotation' in node:
            M = _quat_mat(node['rotation']) @ M
        if 'translation' in node:
            t = np.array(node['translation'], dtype=np.float64)
    neg_det = np.linalg.det(M) < 0
    prim = J['meshes'][node['mesh']]['primitives'][0]
    at = prim['attributes']
    pos = acc(at['POSITION']).astype(np.float64) @ M.T + t
    idx = acc(prim['indices']).reshape(-1, 3).astype(np.int64, copy=True)
    if neg_det:
        idx = idx[:, [0, 2, 1]]
    return {'pos': pos, 'idx': idx}


# 4-quadrant 32x32 hardware atlas (R=paintMask, G=roughness, B=metallic, A=clearcoat; ~11 KB GPU mip chain)
# Non-zero alpha (2 instead of 0) on matte slots prevents browser premultiplyAlpha RGB zeroing.
ATLAS_SIZE = 32
QUAD_UV = {
    'chrome':   (0.25, 0.25),
    'bore':     (0.75, 0.25),
    'diffuser': (0.25, 0.75),
}
MAT_CHROME = (0, 42, 255, 255)      # unpainted brushed chrome (rough 0.165, metal 1.0, coat 1.0)
MAT_BORE = (0, 236, 0, 2)           # deep matte soot bore (rough 0.925, metal 0.0, coat ~0)
MAT_DIFFUSER = (0, 196, 0, 2)       # matte charcoal valance/fins (rough 0.769, metal 0.0, coat ~0)

CHROME_RGB = (214, 218, 224)
BORE_RGB = (10, 10, 12)


# ------------------------------------------------------------------ pure-numpy PNG & 2D ops
def encode_png(arr):
    """Encode an HxWx3 (RGB) or HxWx4 (RGBA) uint8 numpy array to PNG bytes without PIL."""
    h, w, c = arr.shape
    color_type = 2 if c == 3 else 6
    raw = b''.join(b'\x00' + arr[y].tobytes() for y in range(h))

    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)

    ihdr = struct.pack('>IIBBBBB', w, h, 8, color_type, 0, 0, 0)
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr) + chunk(b'IDAT', zlib.compress(raw, 6)) + chunk(b'IEND', b'')


def load_rgb_image(path):
    """Load an image via Blender into an HxWx3 float32 numpy array in [0, 255] (row 0 = top)."""
    img = bpy.data.images.load(str(path), check_existing=False)
    try:
        w, h = img.size[0], img.size[1]
        px = np.empty(w * h * 4, dtype=np.float32)
        img.pixels.foreach_get(px)
        arr = px.reshape(h, w, 4)[::-1, :, :3] * 255.0
        return np.clip(arr, 0.0, 255.0).copy()
    finally:
        bpy.data.images.remove(img)


def morph_dilate(mask, ry=1, rx=1):
    """Separable rectangular binary dilation in pure numpy."""
    out = mask.copy()
    if rx > 0:
        acc = out.copy()
        for d in range(1, rx + 1):
            acc[:, d:] |= out[:, :-d]
            acc[:, :-d] |= out[:, d:]
        out = acc
    if ry > 0:
        acc = out.copy()
        for d in range(1, ry + 1):
            acc[d:, :] |= out[:-d, :]
            acc[:-d, :] |= out[d:, :]
        out = acc
    return out


def morph_erode(mask, ry=1, rx=1):
    return ~morph_dilate(~mask, ry=ry, rx=rx)


def morph_open(mask, ry=1, rx=1):
    return morph_dilate(morph_erode(mask, ry=ry, rx=rx), ry=ry, rx=rx)


def morph_close(mask, ry=1, rx=1):
    return morph_erode(morph_dilate(mask, ry=ry, rx=rx), ry=ry, rx=rx)


def label_cc4(mask):
    """Fast 4-connected component labeling in pure numpy/Python (returns labels int32, count)."""
    h, w = mask.shape
    labels = np.zeros((h, w), dtype=np.int32)
    ys, xs = np.nonzero(mask)
    if len(ys) == 0:
        return labels, 0
    m = mask
    cur = 0
    for y0, x0 in zip(ys.tolist(), xs.tolist()):
        if labels[y0, x0] != 0:
            continue
        cur += 1
        labels[y0, x0] = cur
        stack = [(y0, x0)]
        while stack:
            y, x = stack.pop()
            if y > 0 and m[y - 1, x] and labels[y - 1, x] == 0:
                labels[y - 1, x] = cur; stack.append((y - 1, x))
            if y + 1 < h and m[y + 1, x] and labels[y + 1, x] == 0:
                labels[y + 1, x] = cur; stack.append((y + 1, x))
            if x > 0 and m[y, x - 1] and labels[y, x - 1] == 0:
                labels[y, x - 1] = cur; stack.append((y, x - 1))
            if x + 1 < w and m[y, x + 1] and labels[y, x + 1] == 0:
                labels[y, x + 1] = cur; stack.append((y, x + 1))
    return labels, cur


def uniform_filter1d(arr, size):
    n = len(arr)
    if n == 0 or size <= 1:
        return arr.copy()
    r = size // 2
    pad = np.pad(arr, (r, size - 1 - r), mode='edge')
    cs = np.cumsum(np.r_[0.0, pad])
    return (cs[size:] - cs[:-size]) / float(size)


def foreground_mask(rgb):
    b = np.concatenate([rgb[:3].reshape(-1, 3), rgb[-3:].reshape(-1, 3), rgb[:, :3].reshape(-1, 3), rgb[:, -3:].reshape(-1, 3)])
    bg = np.median(b, axis=0)
    is_bg = np.abs(rgb - bg).max(axis=2) < 16.0
    lab, _ = label_cc4(is_bg)
    border_labs = set(np.unique(np.r_[lab[0], lab[-1], lab[:, 0], lab[:, -1]]).tolist()) - {0}
    outer_bg = np.isin(lab, list(border_labs))
    return ~outer_bg, is_bg, bg


def key_exclusions(key_rgb, tol=60.0):
    """Pixels matching lampmask.py's four key colours (glass, head, tail, reflector) within tol=60."""
    mx = key_rgb.max(axis=2)
    mn = key_rgb.min(axis=2)
    sat = ((mx - mn) >= 100.0) & ((mx - mn) >= 0.5 * np.maximum(mx, 1.0))
    out = np.zeros(key_rgb.shape[:2], dtype=bool)
    for target in ((255.0, 0.0, 255.0), (0.0, 255.0, 0.0), (0.0, 0.0, 255.0), (255.0, 255.0, 0.0)):
        t = np.array(target, dtype=np.float32)
        out |= np.all(np.abs(key_rgb - t) <= tol, axis=2) & sat
    return out


def align_key_exclusions(rear_key, fg_ref, bx0, bx1, y0, y1):
    """Map rear key-view exclusions into `rear_rgb`'s exact pixel grid, handling both
    mismatched resolutions and framing shifts (e.g. wheeled key sheet vs wheelless mesh view)."""
    H, W = fg_ref.shape
    if rear_key is None:
        return np.zeros((H, W), dtype=bool)
    raw_excl = key_exclusions(rear_key)
    kh, kw = raw_excl.shape
    fg_k, _, _ = foreground_mask(rear_key)
    kys, _ = np.nonzero(fg_k)
    if len(kys) >= 100:
        ky0, ky1 = int(kys.min()), int(kys.max())
        kym_lo = ky0 + int(0.55 * (ky1 - ky0))
        kbody_cols = np.nonzero(fg_k[kym_lo:ky1 + 1].any(axis=0))[0]
    else:
        kbody_cols = np.empty(0, dtype=np.int64)

    if len(kys) >= 100 and len(kbody_cols) >= 20 and (bx1 > bx0) and (y1 > y0):
        kbx0, kbx1 = int(kbody_cols.min()), int(kbody_cols.max())
        sx = (kbx1 - kbx0) / float(bx1 - bx0)
        sy = (ky1 - ky0) / float(y1 - y0)
        xs = np.rint(kbx0 + (np.arange(W, dtype=np.float64) - bx0) * sx).astype(np.int64)
        ys = np.rint(ky0 + (np.arange(H, dtype=np.float64) - y0) * sy).astype(np.int64)
        vx = (xs >= 0) & (xs < kw)
        vy = (ys >= 0) & (ys < kh)
        aligned = np.zeros((H, W), dtype=bool)
        if vy.any() and vx.any():
            aligned[np.ix_(vy, vx)] = raw_excl[np.ix_(ys[vy], xs[vx])]
    elif (kh, kw) == (H, W):
        aligned = raw_excl
    else:
        xs = np.clip(np.rint((np.arange(W, dtype=np.float64) + 0.5) * (kw / float(W)) - 0.5).astype(np.int64), 0, kw - 1)
        ys = np.clip(np.rint((np.arange(H, dtype=np.float64) + 0.5) * (kh / float(H)) - 0.5).astype(np.int64), 0, kh - 1)
        aligned = raw_excl[np.ix_(ys, xs)]
    return morph_dilate(aligned, 2, 2)


# ------------------------------------------------------------------ view + 3D detector
def detect_exhausts_and_diffuser(rear_rgb, rear_key, Pmm):
    """Detect symmetric metallic exhaust pipes & solid dark matte lower diffuser valance."""
    x_min = float(Pmm[:, 0].min())
    y_max = float(Pmm[:, 1].max())
    rear_band = Pmm[Pmm[:, 0] <= x_min + 350.0]
    y_rear_bot = float(np.percentile(rear_band[:, 1], 2.0)) if len(rear_band) >= 30 else float(Pmm[:, 1].min())
    height_rear_mm = max(300.0, y_max - y_rear_bot)
    # Match lower-45% body width in both 3D and rear.png (excludes side mirrors cleanly!)
    low_body = Pmm[(Pmm[:, 0] <= x_min + 800.0) & (Pmm[:, 1] < 0.45 * y_max)]
    if len(low_body) < 30:
        low_body = Pmm[Pmm[:, 1] < 0.52 * y_max]
    width_mm = float(np.percentile(low_body[:, 2], 99.5) - np.percentile(low_body[:, 2], 0.5))

    fg, _, _ = foreground_mask(rear_rgb)
    ys, xs = np.nonzero(fg)
    if len(ys) < 100:
        return {'layout': 'none', 'tips': [], 'diffuser': None, 'y_rear_bot_mm': round(y_rear_bot, 1)}
    y0, y1 = int(ys.min()), int(ys.max())
    ym_lo, ym_hi = y0 + int(0.55 * (y1 - y0)), y1 + 1
    body_cols = np.nonzero(fg[ym_lo:ym_hi].any(axis=0))[0]
    if len(body_cols) < 20:
        return {'layout': 'none', 'tips': [], 'diffuser': None, 'y_rear_bot_mm': round(y_rear_bot, 1)}
    bx0, bx1 = int(body_cols.min()), int(body_cols.max())
    xc = 0.5 * (bx0 + bx1)
    mm_x = width_mm / max(1, (bx1 - bx0))
    mm_y = height_rear_mm / max(1, (y1 - y0))
    mm_px = 0.5 * (mm_x + mm_y)

    lum = 0.299 * rear_rgb[:, :, 0] + 0.587 * rear_rgb[:, :, 1] + 0.114 * rear_rgb[:, :, 2]
    chroma = rear_rgb.max(axis=2) - rear_rgb.min(axis=2)
    excl = align_key_exclusions(rear_key, fg, bx0, bx1, y0, y1)

    y_search_top = y1 - int(0.32 * (y1 - y0))
    roi = np.zeros_like(fg)
    roi[y_search_top:y1 + 1, bx0:bx1 + 1] = True
    roi &= fg & (~excl)

    cands = []
    yy_grid, xx_grid = np.ogrid[:lum.shape[0], :lum.shape[1]]
    for thr in (32.0, 44.0):
        dark = roi & (lum < thr) & (chroma < 26.0)
        dark_open = morph_open(dark, 1, 1)
        lab, n = label_cc4(dark_open)
        for k in range(1, n + 1):
            m = (lab == k)
            area = int(m.sum())
            area_mm2 = area * mm_px * mm_px
            if not (900.0 <= area_mm2 <= 18000.0):
                continue
            cy_pts, cx_pts = np.nonzero(m)
            bh = int(cy_pts.max() - cy_pts.min() + 1)
            bw = int(cx_pts.max() - cx_pts.min() + 1)
            if not (0.65 <= bw / max(1, bh) <= 1.55):
                continue
            fill = area / (math.pi * 0.25 * bw * bh)
            if fill < 0.62:
                continue
            cy, cx = float(cy_pts.mean()), float(cx_pts.mean())
            r_px = math.sqrt(area / math.pi)
            r_mm = r_px * mm_px
            if not (22.0 <= r_mm <= 72.0):
                continue
            # Circularity check: border radial CV rejects rectangular bezels
            eroded = morph_erode(m, 1, 1)
            by, bx = np.nonzero(m & (~eroded))
            if len(by) >= 6:
                rd = np.hypot(bx - cx, by - cy)
                if rd.std() / max(1e-3, rd.mean()) > 0.22:
                    continue
            dist = np.hypot(xx_grid - cx, yy_grid - cy)
            ring = (dist >= r_px * 1.05) & (dist <= max(r_px * 1.65, r_px + 2.8)) & fg
            if ring.sum() < 12:
                continue
            bore_lum = float(np.percentile(lum[m], 35))
            ry, rx = np.nonzero(ring)
            ang = np.arctan2(ry - cy, rx - cx)
            sectors_hit = 0
            rim_lums = []
            for si in range(12):
                a0 = -math.pi + si * (2 * math.pi / 12)
                a1 = a0 + (2 * math.pi / 12)
                sm = (ang >= a0) & (ang < a1)
                if not sm.any():
                    continue
                sl, sc_arr = lum[ry[sm], rx[sm]], chroma[ry[sm], rx[sm]]
                neut = sc_arr < 26.0
                if neut.any():
                    pk = float(sl[neut].max())
                    rim_lums.append(pk)
                    if pk >= bore_lum + 38.0 and pk >= 78.0:
                        sectors_hit += 1
            ring_cov = sectors_hit / 12.0
            rim_p80 = float(np.percentile(rim_lums, 80)) if rim_lums else 0.0
            rim_med_chroma = float(np.median(chroma[ring]))
            if ring_cov >= 0.65 and rim_med_chroma < 28.0 and rim_p80 >= 95.0:
                if any(math.hypot(cx - c['cx'], cy - c['cy']) < max(r_px, c['r_px']) * 0.8 for c in cands):
                    continue
                cands.append({
                    'cx': cx, 'cy': cy, 'r_px': r_px,
                    'z_mm': round((cx - xc) * mm_x, 1),
                    'y_mm': round(y_rear_bot + (y1 - cy) * mm_y, 1),
                    'r_bore_mm': round(r_mm, 1),
                    'r_outer_mm': round(r_mm * 1.25, 1),
                    'ring_cov': round(ring_cov, 2),
                })

    # Bilateral symmetry pairing across z=0
    pairs = []
    used = set()
    cands.sort(key=lambda c: c['z_mm'])
    for i, a in enumerate(cands):
        if i in used or a['z_mm'] >= -15.0:
            continue
        best_j = None
        best_err = 1e9
        for j, b in enumerate(cands):
            if j <= i or j in used or b['z_mm'] <= 15.0:
                continue
            ez, ey, er = abs(a['z_mm'] + b['z_mm']), abs(a['y_mm'] - b['y_mm']), abs(a['r_outer_mm'] - b['r_outer_mm'])
            if ez <= 65.0 and ey <= 35.0 and er <= 20.0 and (ez + ey + er) < best_err:
                best_err = ez + ey + er
                best_j = j
        if best_j is not None:
            b = cands[best_j]
            used.add(i); used.add(best_j)
            za = 0.5 * (abs(a['z_mm']) + abs(b['z_mm']))
            ya = 0.5 * (a['y_mm'] + b['y_mm'])
            ro = 0.5 * (a['r_outer_mm'] + b['r_outer_mm'])
            rb = 0.5 * (a['r_bore_mm'] + b['r_bore_mm'])
            pairs.append({**a, 'z_mm': round(-za, 1), 'y_mm': round(ya, 1), 'r_outer_mm': round(ro, 1), 'r_bore_mm': round(rb, 1)})
            pairs.append({**b, 'z_mm': round(+za, 1), 'y_mm': round(ya, 1), 'r_outer_mm': round(ro, 1), 'r_bore_mm': round(rb, 1)})

    for i, a in enumerate(cands):
        if i in used or abs(a['z_mm']) > 25.0:
            continue
        if not pairs or (
            abs(a['y_mm'] - np.median([p['y_mm'] for p in pairs])) <= 25.0 and
            abs(a['r_outer_mm'] - np.median([p['r_outer_mm'] for p in pairs])) <= 12.0
        ):
            pairs.append({**a, 'z_mm': 0.0})

    pairs.sort(key=lambda c: c['z_mm'])
    n = len(pairs)
    if n == 0:
        layout = 'none'
    elif n == 1:
        layout = 'single_center'
    elif n == 2:
        layout = 'dual_center' if max(abs(c['z_mm']) for c in pairs) < 220.0 else 'dual_outer'
    elif n == 4:
        layout = 'quad_center' if max(abs(c['z_mm']) for c in pairs) < 300.0 else 'quad_outer'
    else:
        layout = f'multi_{n}'

    # Wide solid dark matte neutral diffuser valance (ONLY when exhausts present AND >=60% dark neutral fill)
    diffuser = None
    if n > 0:
        raw_dark = roi & (lum < 58.0) & (chroma < 22.0)
        dark_val = morph_close(raw_dark, 2, 4)
        vl, vn = label_cc4(dark_val)
        best_w = 0
        for k in range(1, vn + 1):
            m = (vl == k)
            vy, vx = np.nonzero(m)
            vy0, vy1, vx0, vx1 = int(vy.min()), int(vy.max()), int(vx.min()), int(vx.max())
            w_px, h_px = vx1 - vx0 + 1, vy1 - vy0 + 1
            w_share = w_px / max(1, (bx1 - bx0))
            z_mid = ((0.5 * (vx0 + vx1)) - xc) * mm_x
            raw_fill = float(raw_dark[vy0:vy1 + 1, vx0:vx1 + 1].mean())
            if w_share >= 0.55 and abs(z_mid) < 90.0 and h_px * mm_y >= 80.0 and raw_fill >= 0.60 and w_px > best_w:
                best_w = w_px
                z_half = 0.5 * w_px * mm_x
                band = lum[vy0 + int(0.22 * h_px):vy1 - int(0.18 * h_px), vx0:vx1 + 1]
                prof = np.median(band, axis=0) if band.size else np.array([])
                fins_z = []
                if len(prof) > 20:
                    smooth = uniform_filter1d(prof, max(5, int(round(60.0 / mm_x))))
                    diff_p = prof - smooth
                    for px_i in range(2, len(prof) - 2):
                        if diff_p[px_i] > 3.5 and diff_p[px_i] == diff_p[px_i - 2:px_i + 3].max():
                            z_fin = (vx0 + px_i - xc) * mm_x
                            if abs(z_fin) < z_half - 100.0 and all(abs(z_fin - c['z_mm']) > c['r_outer_mm'] * 1.9 for c in pairs):
                                fins_z.append(round(z_fin, 1))
                    sym_fins = [round(abs(zf), 1) for zf in fins_z if zf < -40.0 and any(abs(zf + z2) < 45.0 for z2 in fins_z if z2 > 40.0)]
                    dedup = []
                    for zf in sorted(sym_fins):
                        if not dedup or zf - dedup[-1] > 55.0:
                            dedup.append(zf)
                    fins_z = sorted([-z for z in dedup] + dedup)
                val_pix = rear_rgb[m & (lum > 18) & (lum < 60)]
                val_rgb = np.median(val_pix, axis=0).astype(int).tolist() if len(val_pix) else [32, 34, 38]
                # Clamp valance RGB to clean matte charcoal so baked shadows never turn it pitch black or grey
                val_rgb = [int(np.clip(c, 26, 46)) for c in val_rgb]
                # Split center bezel edges (|z| <= 95 mm) from outer diffuser fins (|z| > 95 mm)
                center_bezel_half_z = None
                inner_pair = [abs(z) for z in fins_z if abs(z) <= 95.0]
                if inner_pair:
                    center_bezel_half_z = round(float(np.mean(inner_pair)), 1)
                outer_fins = [z for z in fins_z if abs(z) > 95.0]
                # Cap valance half-width tightly past outer exhaust tips (or 42% body width) so corner shadows under
                # painted rear bumper spats never become protruding square black side flaps.
                z_cap = 0.42 * width_mm
                if pairs:
                    max_tip_z = max(abs(c['z_mm']) + c['r_outer_mm'] for c in pairs)
                    if max_tip_z > 0.25 * width_mm:
                        z_cap = min(z_cap, max_tip_z + 75.0)
                diffuser = {
                    'z_half_mm': round(min(z_half, z_cap), 1),
                    'y_bot_mm': round(max(y_rear_bot + 2.0, y_rear_bot + (y1 - vy1) * mm_y), 1),
                    'y_top_mm': round(y_rear_bot + (y1 - vy0) * mm_y, 1),
                    'w_share': round(w_share, 3),
                    'raw_fill': round(raw_fill, 3),
                    'valance_rgb': val_rgb,
                    'fins_z_mm': outer_fins,
                    'center_bezel_half_z_mm': center_bezel_half_z,
                }

    return {'layout': layout, 'tips': pairs, 'diffuser': diffuser, 'width_mm': round(width_mm, 1), 'height_mm': round(y_max, 1), 'y_rear_bot_mm': round(y_rear_bot, 1)}


# ------------------------------------------------------------------ Blender bmesh geometry builders
def build_bvh_from_arrays(Pmm, F):
    bm = bmesh.new()
    verts = [bm.verts.new((float(p[0]), float(p[1]), float(p[2]))) for p in Pmm]
    bm.verts.ensure_lookup_table()
    for tri in F:
        try:
            bm.faces.new((verts[int(tri[0])], verts[int(tri[1])], verts[int(tri[2])]))
        except ValueError:
            pass
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bvh = BVHTree.FromBMesh(bm)
    return bm, bvh


def raycast_rear_x(bvh, y_mm, z_mm, x_start):
    """Cast a ray along +X from behind the car to find the rear-most hit X in mm."""
    loc, nrm, idx, dist = bvh.ray_cast(Vector((x_start, y_mm, z_mm)), Vector((1.0, 0.0, 0.0)), 1800.0)
    return None if loc is None else float(loc.x)


def add_quad_or_tri(bm, uv_layer, verts, quad_name, smooth=True):
    uv = QUAD_UV[quad_name]
    # Small corner jitter avoids degenerate zero-area UV checks
    du = ((0.0, 0.0), (0.04, 0.0), (0.04, 0.04), (0.0, 0.04))
    try:
        f = bm.faces.new(verts)
    except ValueError:
        return None
    f.smooth = smooth
    for i, loop in enumerate(f.loops):
        ox, oy = du[i % 4]
        loop[uv_layer].uv = (uv[0] + ox, uv[1] + oy)
    return f


def add_exhaust_pipe(bm, uv_layer, x_mouth_mm, y_c, z_c, r_outer, r_bore, segs=28):
    """Build a watertight beveled double-walled hollow chrome exhaust pipe pointing toward -X."""
    r_outer = max(24.0, float(r_outer))
    r_inner = min(r_outer - 4.2, max(16.0, float(r_bore)))
    r_mid = 0.5 * (r_outer + r_inner)
    wall = r_outer - r_inner
    barrel_len = 115.0
    bore_depth = 68.0
    lip_r = min(4.5, 0.48 * wall)
    slash_mm = 3.5  # subtle automotive top-longer bevel

    # Walks from deep forward outer barrel -> rear rolled chrome lip -> inner dark carbon bore -> recessed baffle
    stations = [
        (barrel_len,          r_outer,               'chrome'),
        (lip_r * 1.4,         r_outer,               'chrome'),
        (lip_r * 0.45,        r_outer - 0.15 * wall, 'chrome'),
        (0.0,                 r_mid,                 'chrome'),
        (lip_r * 0.45,        r_inner + 0.12 * wall, 'chrome'),
        (lip_r * 1.6,         r_inner,               'bore'),
        (bore_depth,          r_inner * 0.94,        'bore'),
    ]

    rings = []
    for x_off, rad, tag in stations:
        ring = []
        for s in range(segs):
            th = (2.0 * math.pi * s) / segs
            cy = math.sin(th)
            cz = math.cos(th)
            slash = -slash_mm * cy * max(0.0, 1.0 - x_off / 25.0)
            v = bm.verts.new((x_mouth_mm + x_off + slash, y_c + rad * cy, z_c + rad * cz))
            ring.append(v)
        rings.append((ring, tag))

    for ri in range(len(rings) - 1):
        r0, tag0 = rings[ri]
        r1, tag1 = rings[ri + 1]
        tag = 'bore' if (tag0 == 'bore' or tag1 == 'bore') else 'chrome'
        for s in range(segs):
            sn = (s + 1) % segs
            add_quad_or_tri(bm, uv_layer, (r0[s], r0[sn], r1[sn], r1[s]), tag, smooth=True)

    # Cap inner dark bore backplate & forward hidden barrel end so pipe is 100% watertight manifold
    v_back = bm.verts.new((x_mouth_mm + bore_depth + 2.0, y_c, z_c))
    r_in = rings[-1][0]
    for s in range(segs):
        sn = (s + 1) % segs
        add_quad_or_tri(bm, uv_layer, (r_in[s], r_in[sn], v_back), 'bore', smooth=False)

    v_front = bm.verts.new((x_mouth_mm + barrel_len + 2.0, y_c, z_c))
    r_out = rings[0][0]
    for s in range(segs):
        sn = (s + 1) % segs
        add_quad_or_tri(bm, uv_layer, (r_out[sn], r_out[s], v_front), 'bore', smooth=False)


def add_box_prism(bm, uv_layer, x0, x1, y0, y1, z0, z1, tag, smooth=False):
    """Add a closed manifold 8-vertex box with outward winding."""
    v000 = bm.verts.new((x0, y0, z0))
    v100 = bm.verts.new((x1, y0, z0))
    v110 = bm.verts.new((x1, y1, z0))
    v010 = bm.verts.new((x0, y1, z0))
    v001 = bm.verts.new((x0, y0, z1))
    v101 = bm.verts.new((x1, y0, z1))
    v111 = bm.verts.new((x1, y1, z1))
    v011 = bm.verts.new((x0, y1, z1))
    for quad in (
        (v000, v010, v011, v001),  # -X rear
        (v100, v101, v111, v110),  # +X front
        (v000, v001, v101, v100),  # -Y bottom
        (v010, v110, v111, v011),  # +Y top
        (v000, v100, v110, v010),  # -Z left
        (v001, v011, v111, v101),  # +Z right
    ):
        add_quad_or_tri(bm, uv_layer, quad, tag, smooth=smooth)


def add_diffuser_valance(bm, uv_layer, bvh, x_min, diffuser, tips):
    """Build a smooth curved matte-charcoal rear diffuser panel that cleanly covers false
    cavities while carving smooth exhaust-tunnel recesses around detected pipes, plus crisp fins."""
    z_half = diffuser['z_half_mm']
    y_bot = diffuser['y_bot_mm']
    y_top = diffuser['y_top_mm']

    # Sample smooth bumper envelope X(z) just above the valance top (clean, un-pitted bumper zone)
    zs_s = np.linspace(-z_half, z_half, 25)
    xs_hit = []
    zs_hit = []
    for z in zs_s:
        hits = []
        for dy in (14.0, 26.0, 40.0):
            h = raycast_rear_x(bvh, y_top + dy, float(z), x_min - 120.0)
            if h is not None:
                hits.append(h)
        if hits:
            xs_hit.append(min(hits))
            zs_hit.append(float(z))
    if len(xs_hit) < 5:
        return False

    # Fit symmetric even quadratic x_env(z) = a + b * z^2 (smooth bumper curve, zero cavity wobble)
    z_arr = np.array(zs_hit)
    x_arr = np.array(xs_hit)
    A = np.column_stack([np.ones_like(z_arr), z_arr * z_arr])
    coef, _, _, _ = np.linalg.lstsq(A, x_arr, rcond=None)
    a_c, b_c = float(coef[0]), max(0.0, float(coef[1]))

    def x_env(z):
        # Smooth rear surface plane: slightly tucked under bumper lip by ~10 mm
        return a_c + b_c * z * z + 10.0

    # Group tips into pocket intervals (so twin tips share one clean wide exhaust tunnel cutout)
    pockets = []
    for t in sorted(tips, key=lambda c: c['z_mm']):
        z0 = t['z_mm'] - t['r_outer_mm'] - 18.0
        z1 = t['z_mm'] + t['r_outer_mm'] + 18.0
        yt = t['y_mm'] + t['r_outer_mm'] + 18.0
        if pockets and z0 <= pockets[-1][1] + 22.0:
            pockets[-1] = (pockets[-1][0], max(pockets[-1][1], z1), max(pockets[-1][2], yt))
        else:
            pockets.append((z0, z1, yt))

    # Build smooth lofted valance shell across Z (48 cols x 6 rows), recessed +42mm inside exhaust pockets
    # and smoothly tucked into the painted bumper along the outer Z edges and top lip.
    nz = 48
    ny = 6
    z_vals = np.linspace(-z_half, z_half, nz)
    y_fracs = np.linspace(0.0, 1.0, ny)
    thickness = 46.0  # extends forward into bumper body so zero gap

    x_bumper_col = []
    for z in z_vals:
        hz = raycast_rear_x(bvh, y_top + 18.0, float(z), x_min - 120.0)
        x_bumper_col.append(hz if hz is not None else x_env(float(z)))

    front_grid = []
    rear_grid = []
    for yi, yf in enumerate(y_fracs):
        y = y_bot + yf * (y_top - y_bot)
        y_slope = 14.0 * (1.0 - yf) * (1.0 - yf)
        top_tuck = 18.0 * (max(0.0, (yf - 0.80) / 0.20) ** 2)
        row_r, row_f = [], []
        for zi, z in enumerate(z_vals):
            zf = float(z)
            recess = 0.0
            for pz0, pz1, pyt in pockets:
                if pz0 - 16.0 <= zf <= pz1 + 16.0 and y <= pyt + 14.0:
                    dz_in = min(zf - pz0, pz1 - zf)
                    dy_in = pyt - y
                    wz = float(np.clip((dz_in + 16.0) / 16.0, 0.0, 1.0))
                    wy = float(np.clip((dy_in + 14.0) / 14.0, 0.0, 1.0))
                    recess = max(recess, 42.0 * wz * wy)
            z_dist_edge = z_half - abs(zf)
            side_tuck = 32.0 * (max(0.0, 1.0 - z_dist_edge / 60.0) ** 2)
            x_base = max(x_env(zf), x_bumper_col[zi] + 6.0)
            xr = max(x_min + 2.0, x_base + y_slope + top_tuck + side_tuck + recess)
            row_r.append(bm.verts.new((xr, y, zf)))
            row_f.append(bm.verts.new((xr + thickness, y, zf)))
        rear_grid.append(row_r)
        front_grid.append(row_f)

    # Rear visible face (-X outward) and front hidden face (+X outward)
    for yi in range(ny - 1):
        for zi in range(nz - 1):
            add_quad_or_tri(bm, uv_layer, (rear_grid[yi][zi], rear_grid[yi + 1][zi], rear_grid[yi + 1][zi + 1], rear_grid[yi][zi + 1]), 'diffuser', smooth=True)
            add_quad_or_tri(bm, uv_layer, (front_grid[yi][zi], front_grid[yi][zi + 1], front_grid[yi + 1][zi + 1], front_grid[yi + 1][zi]), 'diffuser', smooth=False)
    # Close top, bottom, left, right perimeter strips (watertight solid)
    for zi in range(nz - 1):
        add_quad_or_tri(bm, uv_layer, (rear_grid[0][zi], rear_grid[0][zi + 1], front_grid[0][zi + 1], front_grid[0][zi]), 'diffuser', smooth=False)
        add_quad_or_tri(bm, uv_layer, (rear_grid[-1][zi], front_grid[-1][zi], front_grid[-1][zi + 1], rear_grid[-1][zi + 1]), 'diffuser', smooth=False)
    for yi in range(ny - 1):
        add_quad_or_tri(bm, uv_layer, (rear_grid[yi][0], front_grid[yi][0], front_grid[yi + 1][0], rear_grid[yi + 1][0]), 'diffuser', smooth=False)
        add_quad_or_tri(bm, uv_layer, (rear_grid[yi][-1], rear_grid[yi + 1][-1], front_grid[yi + 1][-1], front_grid[yi][-1]), 'diffuser', smooth=False)

    # Crisp symmetrical tapered vertical diffuser strakes/fins at each detected z_fin
    fin_y0 = y_bot + 4.0
    fin_y1 = y_top - 16.0
    for zf in diffuser.get('fins_z_mm', []):
        xb = max(x_min + 20.0, x_env(float(zf)))
        hw_base, hw_tip = 7.5, 4.0
        v_rb0 = bm.verts.new((xb - 18.0, fin_y0, zf - hw_tip))
        v_rb1 = bm.verts.new((xb - 18.0, fin_y0, zf + hw_tip))
        v_rt0 = bm.verts.new((xb - 3.0,  fin_y1, zf - hw_tip))
        v_rt1 = bm.verts.new((xb - 3.0,  fin_y1, zf + hw_tip))
        v_fb0 = bm.verts.new((xb + 24.0, fin_y0, zf - hw_base))
        v_fb1 = bm.verts.new((xb + 24.0, fin_y0, zf + hw_base))
        v_ft0 = bm.verts.new((xb + 24.0, fin_y1, zf - hw_base))
        v_ft1 = bm.verts.new((xb + 24.0, fin_y1, zf + hw_base))
        for q in (
            (v_rb0, v_rt0, v_rt1, v_rb1),  # rear fin crest
            (v_fb0, v_fb1, v_ft1, v_ft0),  # embedded base
            (v_rb0, v_rb1, v_fb1, v_fb0),  # bottom
            (v_rt0, v_ft0, v_ft1, v_rt1),  # top
            (v_rb0, v_fb0, v_ft0, v_rt0),  # left cheek
            (v_rb1, v_rt1, v_ft1, v_fb1),  # right cheek
        ):
            add_quad_or_tri(bm, uv_layer, q, 'diffuser', smooth=False)

    # Optional clean center bezel frame (if detected framing z=0)
    cb_hz = diffuser.get('center_bezel_half_z_mm')
    if cb_hz and 45.0 <= cb_hz <= 95.0:
        xb = max(x_min + 12.0, x_env(0.0))
        by0 = y_bot + 0.30 * (y_top - y_bot)
        by1 = y_top - 0.16 * (y_top - y_bot)
        frame_t = 10.0
        add_box_prism(bm, uv_layer, xb - 10.0, xb + 14.0, by1 - frame_t, by1, -cb_hz, cb_hz, 'diffuser')
        add_box_prism(bm, uv_layer, xb - 10.0, xb + 14.0, by0, by0 + frame_t, -cb_hz, cb_hz, 'diffuser')
        add_box_prism(bm, uv_layer, xb - 10.0, xb + 14.0, by0, by1, -cb_hz, -cb_hz + frame_t, 'diffuser')
        add_box_prism(bm, uv_layer, xb - 10.0, xb + 14.0, by0, by1, cb_hz - frame_t, cb_hz, 'diffuser')
        add_box_prism(bm, uv_layer, xb - 2.0,  xb + 16.0, by0 + frame_t - 1.0, by1 - frame_t + 1.0, -cb_hz + frame_t - 1.0, cb_hz - frame_t + 1.0, 'bore')
    return True


def build_hardware_atlas(valance_rgb):
    """Build compact 32x32 4-quadrant colour PNG + linear PBR material PNG."""
    half = ATLAS_SIZE // 2
    col = np.zeros((ATLAS_SIZE, ATLAS_SIZE, 3), dtype=np.uint8)
    mat = np.zeros((ATLAS_SIZE, ATLAS_SIZE, 4), dtype=np.uint8)
    # Top-left (v in 0..0.5, u in 0..0.5): unpainted brushed chrome
    col[:half, :half] = CHROME_RGB
    mat[:half, :half] = MAT_CHROME
    # Top-right (v in 0..0.5, u in 0.5..1.0): deep matte bore
    col[:half, half:] = BORE_RGB
    mat[:half, half:] = MAT_BORE
    # Bottom-left (v in 0.5..1.0, u in 0..0.5): matte charcoal diffuser valance/fins
    col[half:, :half] = valance_rgb
    mat[half:, :half] = MAT_DIFFUSER
    # Bottom-right (reserved/unused): neutral matte charcoal
    col[half:, half:] = valance_rgb
    mat[half:, half:] = MAT_DIFFUSER
    return encode_png(col), encode_png(mat)


def export_bmesh_arrays(bm, uv_layer):
    """Triangulate bmesh, ensure consistent outward normals, and export glTF vertex arrays."""
    bmesh.ops.triangulate(bm, faces=bm.faces)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.normal_update()
    bm.verts.index_update()

    pos, nrm, uv, idx = [], [], [], []
    smooth_map = {}
    for f in bm.faces:
        tri_i = []
        fn = f.normal
        for l in f.loops:
            luv = l[uv_layer].uv
            if f.smooth:
                key = (l.vert.index, int(luv.x > 0.5), int(luv.y > 0.5))
                vi = smooth_map.get(key)
                if vi is None:
                    vi = len(pos)
                    smooth_map[key] = vi
                    pos.append((l.vert.co.x, l.vert.co.y, l.vert.co.z))
                    acc = Vector((0.0, 0.0, 0.0))
                    for lf in l.vert.link_faces:
                        if lf.smooth:
                            acc += lf.normal * lf.calc_area()
                    if acc.length > 1e-10:
                        acc.normalize()
                    else:
                        acc = fn
                    nrm.append((acc.x, acc.y, acc.z))
                    uv.append((luv.x, luv.y))
            else:
                vi = len(pos)
                pos.append((l.vert.co.x, l.vert.co.y, l.vert.co.z))
                nrm.append((fn.x, fn.y, fn.z))
                uv.append((luv.x, luv.y))
            tri_i.append(vi)
        idx.append(tri_i)
    return (
        np.asarray(pos, dtype=np.float64),
        np.asarray(nrm, dtype=np.float32),
        np.asarray(uv, dtype=np.float32),
        np.asarray(idx, dtype=np.uint32),
    )


def append_hardware_glb(J, B, hw_part, colour_png, mat_png):
    """Append one `hardware_rear` node cleanly without modifying `outside` or any existing
    node, bufferView, texture, `maskTexture`, `badge`, `cabin`, or `extras`."""
    B = bytearray(B)

    def add_view(data, target=None):
        while len(B) % 4:
            B.append(0)
        v = {'buffer': 0, 'byteOffset': len(B), 'byteLength': len(data)}
        if target:
            v['target'] = target
        J['bufferViews'].append(v)
        B.extend(data)
        return len(J['bufferViews']) - 1

    def add_acc(arr, ctype, typ, target, box=False):
        a = {'bufferView': add_view(arr.tobytes(), target), 'componentType': ctype, 'count': int(len(arr)), 'type': typ}
        if box:
            a['min'] = arr.min(0).tolist()
            a['max'] = arr.max(0).tolist()
        J['accessors'].append(a)
        return len(J['accessors']) - 1

    pos, nrm, uv, idx = hw_part
    p_acc = add_acc(pos.astype(np.float32), 5126, 'VEC3', 34962, True)
    n_acc = add_acc(nrm.astype(np.float32), 5126, 'VEC3', 34962)
    t_acc = add_acc(uv.astype(np.float32), 5126, 'VEC2', 34962)
    i_acc = add_acc(idx.astype(np.uint32).ravel(), 5125, 'SCALAR', 34963)

    if not J.get('samplers'):
        J['samplers'] = [{}]
    J.setdefault('images', []).append({'bufferView': add_view(colour_png), 'mimeType': 'image/png', 'name': 'hardware_rear_colour'})
    col_tex = len(J.setdefault('textures', []))
    J['textures'].append({'source': len(J['images']) - 1, 'sampler': 0})

    J['images'].append({'bufferView': add_view(mat_png), 'mimeType': 'image/png', 'name': 'hardware_rear_material'})
    mat_tex = len(J['textures'])
    J['textures'].append({'source': len(J['images']) - 1, 'sampler': 0})

    mat_idx = len(J.setdefault('materials', []))
    J['materials'].append({
        'name': 'hardware_rear',
        'doubleSided': False,
        'pbrMetallicRoughness': {
            'baseColorTexture': {'index': col_tex},
            'metallicFactor': 0.0,
            'roughnessFactor': 0.35,
        },
        'extras': {
            'materialTexture': {'index': mat_tex},
        },
    })
    mesh_idx = len(J.setdefault('meshes', []))
    J['meshes'].append({
        'name': 'hardware_rear',
        'primitives': [{
            'attributes': {'POSITION': p_acc, 'NORMAL': n_acc, 'TEXCOORD_0': t_acc},
            'indices': i_acc,
            'material': mat_idx,
        }],
    })
    node_idx = len(J.setdefault('nodes', []))
    J['nodes'].append({'name': 'hardware_rear', 'mesh': mesh_idx})
    J['scenes'][J.get('scene', 0)]['nodes'].append(node_idx)

    return J, bytes(B)


# ------------------------------------------------------------------ main pipeline
def run_stage(src_glb, wells_json, views_dir, key_dir, dst_glb, rep_json, enable_diffuser=True):
    t0 = time.perf_counter()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.context.scene.render.threads_mode = 'FIXED'
    bpy.context.scene.render.threads = 4

    length_mm = float(os.environ.get('CAR_MM', '4600'))
    wells = json.load(open(wells_json))
    fs = 1.0 if wells.get('front_is', 'x>0') == 'x>0' else -1.0

    J, B = glbw.load(src_glb)
    part = read_outside_mesh(J, B)
    P_src = part['pos'].astype(np.float64)
    F_src = part['idx'].astype(np.int64)

    # Canonical mm frame matching wells.py / badge.py (+X front, +Y up, +Z right)
    c0 = 0.5 * (P_src.min(0) + P_src.max(0))
    sc = length_mm / float(np.ptp(P_src[:, 0]))
    y0 = float(P_src[:, 1].min())

    def to_mm(pts):
        q = (pts - c0) * sc
        q[:, 0] *= fs
        q[:, 1] = (pts[:, 1] - y0) * sc
        q[:, 2] *= fs
        return q

    def from_mm(pts_mm):
        q = pts_mm.copy()
        q[:, 0] *= fs
        q[:, 2] *= fs
        out = q / sc + c0
        out[:, 1] = pts_mm[:, 1] / sc + y0
        return out

    def nrm_from_mm(nrm_mm):
        out = nrm_mm.copy()
        out[:, 0] *= fs
        out[:, 2] *= fs
        return out

    Pmm = to_mm(P_src)
    x_min = float(Pmm[:, 0].min())

    rear_rgb = load_rgb_image(os.path.join(views_dir, 'rear.png'))
    rear_key_p = os.path.join(key_dir, 'rear.png')
    rear_key = load_rgb_image(rear_key_p) if os.path.isfile(rear_key_p) else None

    ex_info = detect_exhausts_and_diffuser(rear_rgb, rear_key, Pmm)
    has_exhausts = len(ex_info['tips']) > 0
    has_diffuser = bool(enable_diffuser and ex_info['diffuser'] is not None)

    if not (has_exhausts or has_diffuser):
        if os.path.abspath(src_glb) != os.path.abspath(dst_glb):
            shutil.copyfile(src_glb, dst_glb)
        rep = {
            'present': False,
            'enabled': True,
            'why': 'no exhausts or matte diffuser valance detected (no-op)',
            'exhaust_layout': 'none',
            'exhaust_tips': [],
            'diffuser': None,
            'triangles': 0,
            'hardware_boundary_edges': 0,
            'hardware_nonmanifold_edges': 0,
            'seconds': round(time.perf_counter() - t0, 3),
        }
        json.dump(rep, open(rep_json, 'w'), indent=2)
        print(json.dumps({k: rep[k] for k in ('present', 'why', 'exhaust_layout', 'triangles', 'seconds')}))
        return rep

    # Build BVH of outside mesh in canonical mm
    bm_out_bvh, bvh = build_bvh_from_arrays(Pmm, F_src)
    bm_hw = bmesh.new()
    uv_hw = bm_hw.loops.layers.uv.new('UVMap')

    # Module 1a: Diffuser valance + vertical fins (when wide dark matte valance detected)
    diffuser_built = False
    if has_diffuser:
        diffuser_built = add_diffuser_valance(bm_hw, uv_hw, bvh, x_min, ex_info['diffuser'], ex_info['tips'])

    # Module 1b: Layout-driven chrome exhaust tips + exact flame anchors
    flame_anchors = []
    for t in ex_info['tips']:
        z_c, y_c = float(t['z_mm']), float(t['y_mm'])
        r_out, r_bore = float(t['r_outer_mm']), float(t['r_bore_mm'])
        # Raycast surround annulus [1.25*r_out .. 1.75*r_out] to anchor pipe mouth cleanly proud of bumper/tunnel
        hits = []
        for s in range(12):
            th = 2.0 * math.pi * s / 12.0
            for mult in (1.25, 1.75):
                h = raycast_rear_x(bvh, y_c + r_out * mult * math.sin(th), z_c + r_out * mult * math.cos(th), x_min - 120.0)
                if h is not None:
                    hits.append(h)
        h_ctr = raycast_rear_x(bvh, y_c, z_c, x_min - 120.0)
        if hits:
            x_surf = float(np.percentile(hits, 25))
        elif h_ctr is not None:
            x_surf = h_ctr
        else:
            x_surf = x_min + 40.0
        # Place open rear mouth 14 mm proud of surrounding valance/bumper lip, leaving >= 2.5 mm margin after the
        # 3.5 mm top slash bevel so hardware_rear never extends behind outside's rear x_min (locking zebra's camera frame).
        x_mouth = max(x_min + 6.0, x_surf - 14.0)
        add_exhaust_pipe(bm_hw, uv_hw, x_mouth, y_c, z_c, r_out, r_bore, segs=28)
        # Flame anchor sits right at open bore mouth in wells/manifest mm coordinates (turned back by fs)
        anchor_mm = [round(float((x_mouth - 4.0) * fs), 1), round(y_c, 1), round(float(z_c * fs), 1)]
        flame_anchors.append({
            'centre_mm': anchor_mm,
            'radius_mm': round(r_bore, 1),
            'outer_radius_mm': round(r_out, 1),
            'dir': [round(-1.0 * fs, 3), 0.04, 0.0],
        })

    bm_out_bvh.free()

    # Check manifold health of generated hardware mesh
    hw_bdry = sum(1 for e in bm_hw.edges if len(e.link_faces) == 1)
    hw_nonman = sum(1 for e in bm_hw.edges if len(e.link_faces) > 2)
    pos_hw_mm, nrm_hw_mm, uv_hw_arr, idx_hw = export_bmesh_arrays(bm_hw, uv_hw)
    bm_hw.free()

    val_rgb = ex_info['diffuser']['valance_rgb'] if ex_info['diffuser'] else [32, 34, 38]
    colour_png, mat_png = build_hardware_atlas(val_rgb)

    hw_tuple = (from_mm(pos_hw_mm), nrm_from_mm(nrm_hw_mm), uv_hw_arr, idx_hw)
    J2, B2 = append_hardware_glb(J, B, hw_tuple, colour_png, mat_png)
    glbw.save(dst_glb, J2, B2, {})

    rep = {
        'present': True,
        'enabled': True,
        'part': 'hardware_rear',
        'blender_version': bpy.app.version_string,
        'exhaust_layout': ex_info['layout'],
        'exhaust_tips': flame_anchors,
        'diffuser': {**ex_info['diffuser'], 'built': diffuser_built} if ex_info['diffuser'] else None,
        'triangles': int(len(idx_hw)),
        'hardware_boundary_edges': int(hw_bdry),
        'hardware_nonmanifold_edges': int(hw_nonman),
        'atlas_px': ATLAS_SIZE,
        'seconds': round(time.perf_counter() - t0, 3),
    }
    json.dump(rep, open(rep_json, 'w'), indent=2)
    print(json.dumps({k: rep[k] for k in ('present', 'exhaust_layout', 'triangles', 'hardware_boundary_edges', 'hardware_nonmanifold_edges', 'seconds')}))
    return rep


# ------------------------------------------------------------------ unit & regression selftest
def _write_test_glb(path, pos, idx):
    """Write a minimal valid GLB with one `outside` node for end-to-end run_stage testing."""
    pos = np.asarray(pos, dtype=np.float32)
    idx = np.asarray(idx, dtype=np.uint32).ravel()
    nrm = np.tile(np.array([[0.0, 1.0, 0.0]], dtype=np.float32), (len(pos), 1))
    uv = np.zeros((len(pos), 2), dtype=np.float32)
    col_png = encode_png(np.full((4, 4, 3), (45, 95, 195), dtype=np.uint8))
    blobs = [pos.tobytes(), nrm.tobytes(), uv.tobytes(), idx.tobytes(), col_png]
    views, off = [], 0
    for b in blobs:
        views.append({'buffer': 0, 'byteOffset': off, 'byteLength': len(b)})
        off += len(b) + (-len(b) % 4)
    body = b''.join(b + b'\x00' * (-len(b) % 4) for b in blobs)
    J = {
        'asset': {'version': '2.0'},
        'scene': 0,
        'scenes': [{'nodes': [0]}],
        'nodes': [{'name': 'outside', 'mesh': 0}],
        'buffers': [{'byteLength': len(body)}],
        'bufferViews': views,
        'accessors': [
            {'bufferView': 0, 'componentType': 5126, 'count': len(pos), 'type': 'VEC3', 'min': pos.min(0).tolist(), 'max': pos.max(0).tolist()},
            {'bufferView': 1, 'componentType': 5126, 'count': len(nrm), 'type': 'VEC3'},
            {'bufferView': 2, 'componentType': 5126, 'count': len(uv), 'type': 'VEC2'},
            {'bufferView': 3, 'componentType': 5125, 'count': len(idx), 'type': 'SCALAR'},
        ],
        'meshes': [{'primitives': [{'attributes': {'POSITION': 0, 'NORMAL': 1, 'TEXCOORD_0': 2}, 'indices': 3, 'material': 0}]}],
        'materials': [{'name': 'outside', 'pbrMetallicRoughness': {'baseColorTexture': {'index': 0}, 'metallicFactor': 0.0, 'roughnessFactor': 0.35}}],
        'samplers': [{}],
        'textures': [{'source': 0, 'sampler': 0}],
        'images': [{'bufferView': 4, 'mimeType': 'image/png'}],
    }
    glbw.save(path, J, body, {})


def selftest():
    """Verify positive detection (quad_outer + diffuser, dual_center no-diffuser), strict EV no-op,
    clean manifold bmesh topology (0 boundary, 0 non-manifold), finite flame anchors, and end-to-end
    GLB preservation (`outside` untouched, EV byte-identical pass-through)."""
    t0 = time.perf_counter()
    H, W = 360, 480
    bg = np.array([128.0, 128.0, 128.0], dtype=np.float32)

    def make_box_mesh(L=4600.0, Wb=1820.0, Hb=1320.0):
        bm = bmesh.new()
        res_body = bmesh.ops.create_cube(bm, size=1.0)
        for v in res_body['verts']:
            v.co.x *= L
            v.co.y = (v.co.y + 0.5) * (Hb * 0.72)
            v.co.z *= Wb
        x_edges = [e for e in bm.edges if abs(e.verts[0].co.x - e.verts[1].co.x) > 100.0]
        bmesh.ops.subdivide_edges(bm, edges=x_edges, cuts=24, use_grid_fill=True)
        z_edges = [e for e in bm.edges if abs(e.verts[0].co.z - e.verts[1].co.z) > 100.0]
        bmesh.ops.subdivide_edges(bm, edges=z_edges, cuts=12, use_grid_fill=True)
        bmesh.ops.triangulate(bm, faces=bm.faces)
        bm.verts.index_update()
        P = np.array([[v.co.x, v.co.y, v.co.z] for v in bm.verts], dtype=np.float64)
        F = np.array([[l.vert.index for l in f.loops] for f in bm.faces], dtype=np.int64)
        bm.free()
        return P, F

    def draw_circle(img, cx, cy, r_out, r_in, rim_rgb, bore_rgb):
        yy, xx = np.ogrid[:img.shape[0], :img.shape[1]]
        d = np.hypot(xx - cx, yy - cy)
        img[d <= r_out] = rim_rgb
        img[d <= r_in] = bore_rgb

    # Case 1: Quad outer + dark diffuser + 4 fins
    rear1 = np.broadcast_to(bg, (H, W, 3)).copy()
    rear1[80:300, 110:370] = [45, 95, 195]          # blue body
    rear1[258:300, 122:358] = [28, 30, 32]          # solid charcoal diffuser valance
    for fx in (195, 215, 265, 285):
        rear1[262:296, fx - 1:fx + 2] = [56, 58, 60]  # 4 vertical fins
    for px in (148, 168, 312, 332):
        draw_circle(rear1, px, 284, 8.5, 5.5, [195, 198, 202], [12, 12, 14])
    key1 = np.zeros_like(rear1)
    P1, F1 = make_box_mesh()
    ex1 = detect_exhausts_and_diffuser(rear1, key1, P1)
    assert ex1['layout'] == 'quad_outer' and len(ex1['tips']) == 4, f'Case 1 exhausts failed: {ex1}'
    assert ex1['diffuser'] is not None and len(ex1['diffuser']['fins_z_mm']) >= 2, f'Case 1 diffuser failed: {ex1}'

    # Case 1b: Mismatched-resolution + shifted-framing key view masks out fake outer circular reflectors cleanly
    rear1_fake = rear1.copy()
    for px in (128, 352):
        draw_circle(rear1_fake, px, 272, 7.5, 5.0, [205, 208, 212], [12, 12, 14])
    key_hi = np.full((540, 720, 3), 128.0, dtype=np.float32)
    # Shifted & scaled car silhouette (1.5x scale + offset) with yellow reflectors marking those two fake circles
    key_hi[90:420, 140:530] = [45, 95, 195]
    for fx in (128, 352):
        kx = int(round(140 + (fx - 110) * (530 - 140) / float(370 - 110)))
        ky = int(round(90 + (272 - 80) * (420 - 90) / float(300 - 80)))
        key_hi[ky - 16:ky + 17, kx - 16:kx + 17] = [255, 255, 0]
    ex1b = detect_exhausts_and_diffuser(rear1_fake, key_hi, P1)
    assert ex1b['layout'] == 'quad_outer' and len(ex1b['tips']) == 4, f'Case 1b mismatched key registration failed: {ex1b}'

    # Case 2: Dual center exhausts, painted bumper (no wide dark diffuser)
    rear2 = np.broadcast_to(bg, (H, W, 3)).copy()
    rear2[120:300, 100:380] = [220, 120, 30]        # orange body bumper
    rear2[265:300, 212:268] = [24, 24, 26]          # narrow center exhaust tunnel only
    for px in (230, 250):
        draw_circle(rear2, px, 282, 9.0, 6.0, [205, 208, 212], [10, 10, 12])
    P2, F2 = make_box_mesh()
    ex2 = detect_exhausts_and_diffuser(rear2, key1, P2)
    assert ex2['layout'] == 'dual_center' and len(ex2['tips']) == 2, f'Case 2 exhausts failed: {ex2}'
    assert ex2['diffuser'] is None, f'Case 2 should NOT add wide dark diffuser: {ex2}'

    # Case 3: Electric vehicle with teal lower trim (STRICT NO-OP)
    rear3 = np.broadcast_to(bg, (H, W, 3)).copy()
    rear3[90:300, 110:370] = [230, 232, 235]        # white body
    rear3[268:300, 140:340] = [95, 165, 160]        # teal lower trim (no pipes)
    P3, F3 = make_box_mesh()
    ex3 = detect_exhausts_and_diffuser(rear3, key1, P3)
    assert ex3['layout'] == 'none' and len(ex3['tips']) == 0, f'Case 3 EV should have 0 tips: {ex3}'
    assert ex3['diffuser'] is None, f'Case 3 EV should have no diffuser: {ex3}'

    # Case 4: End-to-end run_stage on a minimal GLB (both quad_outer + EV byte-identical no-op)
    tmp_dir = tempfile.mkdtemp(prefix='vw_rh_selftest_')
    try:
        src_glb = os.path.join(tmp_dir, 'in.glb')
        wells_p = os.path.join(tmp_dir, 'wells.json')
        views1 = os.path.join(tmp_dir, 'v1')
        views3 = os.path.join(tmp_dir, 'v3')
        keys_d = os.path.join(tmp_dir, 'key')
        os.makedirs(views1); os.makedirs(views3); os.makedirs(keys_d)
        _write_test_glb(src_glb, P1 / 1000.0, F1)
        json.dump({'front_is': 'x>0'}, open(wells_p, 'w'))
        open(os.path.join(views1, 'rear.png'), 'wb').write(encode_png(rear1.astype(np.uint8)))
        open(os.path.join(views3, 'rear.png'), 'wb').write(encode_png(rear3.astype(np.uint8)))
        open(os.path.join(keys_d, 'rear.png'), 'wb').write(encode_png(key1.astype(np.uint8)))

        prev_car_mm = os.environ.get('CAR_MM')
        os.environ['CAR_MM'] = '4600'
        try:
            dst1 = os.path.join(tmp_dir, 'out1.glb')
            rep1_p = os.path.join(tmp_dir, 'rep1.json')
            rep1 = run_stage(src_glb, wells_p, views1, keys_d, dst1, rep1_p)
            assert rep1['present'] is True and rep1['exhaust_layout'] == 'quad_outer', f'Case 4a rep failed: {rep1}'
            assert rep1['hardware_boundary_edges'] == 0 and rep1['hardware_nonmanifold_edges'] == 0, f'Case 4a topology failed: {rep1}'
            assert rep1['triangles'] > 1000 and len(rep1['exhaust_tips']) == 4, f'Case 4a tips failed: {rep1}'
            for tip in rep1['exhaust_tips']:
                assert all(math.isfinite(v) for v in tip['centre_mm']) and tip['centre_mm'][0] < -2000.0, f'Invalid anchor: {tip}'
            # Verify `outside` geometry is untouched and `hardware_rear` stays within outside's rear bound
            J_in, B_in = glbw.load(src_glb)
            J_out, B_out = glbw.load(dst1)
            out_names = [n.get('name') for n in J_out['nodes']]
            assert out_names == ['outside', 'hardware_rear'], f'Unexpected nodes: {out_names}'
            p_in = read_outside_mesh(J_in, B_in)
            p_out = read_outside_mesh(J_out, B_out)
            assert np.array_equal(p_in['pos'], p_out['pos']) and np.array_equal(p_in['idx'], p_out['idx']), 'outside mesh was mutated!'
            # Inspect exported `hardware_rear` positions, UVs, triangle areas, rear camera bound, and welded topology
            hw_node = next(n for n in J_out['nodes'] if n.get('name') == 'hardware_rear')
            hw_prim = J_out['meshes'][hw_node['mesh']]['primitives'][0]
            def _read_acc(J_g, B_g, ai):
                a = J_g['accessors'][ai]; bv = J_g['bufferViews'][a['bufferView']]
                off = bv.get('byteOffset', 0) + a.get('byteOffset', 0)
                dt = np.float32 if a['componentType'] == 5126 else np.uint32
                nc = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3}[a['type']]
                return np.frombuffer(B_g, dt, count=a['count'] * nc, offset=off).reshape(a['count'], nc)
            hw_pos = _read_acc(J_out, B_out, hw_prim['attributes']['POSITION'])
            hw_uv = _read_acc(J_out, B_out, hw_prim['attributes']['TEXCOORD_0'])
            hw_idx = _read_acc(J_out, B_out, hw_prim['indices']).reshape(-1, 3)
            assert np.isfinite(hw_pos).all() and np.isfinite(hw_uv).all(), 'Non-finite exported hardware arrays'
            assert float(hw_uv.min()) >= 0.0 and float(hw_uv.max()) <= 1.0, f'Exported UVs out of [0,1]: {hw_uv.min()}..{hw_uv.max()}'
            assert float(hw_pos[:, 0].min()) >= float(p_out['pos'][:, 0].min()), (
                f'hardware_rear protruded behind outside x_min: {hw_pos[:, 0].min()} < {p_out["pos"][:, 0].min()}'
            )
            tris_e = hw_pos[hw_idx].astype(np.float64)
            areas_e = 0.5 * np.linalg.norm(np.cross(tris_e[:, 1] - tris_e[:, 0], tris_e[:, 2] - tris_e[:, 0]), axis=1)
            assert float(areas_e.min()) > 1e-10, f'Degenerate zero-area hardware triangle: min area {areas_e.min()}'
            # Verify exported welded mesh is strictly closed manifold (0 boundary, 0 non-manifold edges)
            q_hw = np.round(hw_pos.astype(np.float64) * 1e5).astype(np.int64)
            _, inv_hw = np.unique(q_hw, axis=0, return_inverse=True)
            f_w = inv_hw[hw_idx]
            edge_cnt = {}
            for a_i, b_i, c_i in f_w.tolist():
                for u_i, v_i in ((a_i, b_i), (b_i, c_i), (c_i, a_i)):
                    ek = (u_i, v_i) if u_i < v_i else (v_i, u_i)
                    edge_cnt[ek] = edge_cnt.get(ek, 0) + 1
            exp_bdry = sum(1 for c_v in edge_cnt.values() if c_v == 1)
            exp_nonman = sum(1 for c_v in edge_cnt.values() if c_v > 2)
            assert exp_bdry == 0 and exp_nonman == 0, f'Exported hardware_rear non-manifold: bdry={exp_bdry} nonman={exp_nonman}'

            dst3 = os.path.join(tmp_dir, 'out3.glb')
            rep3_p = os.path.join(tmp_dir, 'rep3.json')
            rep3 = run_stage(src_glb, wells_p, views3, keys_d, dst3, rep3_p)
            assert rep3['present'] is False and rep3['exhaust_tips'] == [] and rep3['triangles'] == 0, f'Case 4b EV rep failed: {rep3}'
            assert open(src_glb, 'rb').read() == open(dst3, 'rb').read(), 'Case 4b EV output GLB was not byte-identical!'
        finally:
            if prev_car_mm is None:
                os.environ.pop('CAR_MM', None)
            else:
                os.environ['CAR_MM'] = prev_car_mm
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    print(f'  ok   rear_hardware selftest (Blender {bpy.app.version_string}): '
          f'case1=quad_outer+diffuser ({rep1["triangles"]} tris, 0 bdry, 0 nonman, 4 finite anchors, outside intact), '
          f'case2=dual_center(no diffuser), case3=ev_noop (byte-identical) ({time.perf_counter()-t0:.2f}s)')


def main():
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else sys.argv[1:]
    if '--selftest' in argv:
        selftest()
        return
    enable_diffuser = '--no-diffuser' not in argv
    pos = [a for a in argv if not a.startswith('--')]
    if len(pos) != 6:
        raise SystemExit('usage: blender -b -t 4 --python-exit-code 1 -P rear_hardware.py -- <in car.glb> <wells/car.json> <views dir> <key dir> <out car.glb> <out rear-hardware.json> [--no-diffuser]')
    run_stage(pos[0], pos[1], pos[2], pos[3], pos[4], pos[5], enable_diffuser=enable_diffuser)


if __name__ == '__main__':
    main()
