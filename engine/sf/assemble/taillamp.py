"""Recessed 3D tail lamps for an assembled car (#2096, #1970): opens the shell along the tail-lamp outline and fits a multi-layer optics module behind it.

  blender -b -t 4 --python-exit-code 1 -P taillamp.py -- <car.glb> <car.json> <out.glb>
      [--mask-from <glb>] [--design <json>] [--report <json>] [--blend <file.blend>]

Reads the finished `car.glb` and writes the same car with:
  outside                opened along each tail-lamp lens outline. Surviving vertices keep their position, normal,
                         and UV bit-for-bit so the 16-bit normal bake, colour, glass, and head lamps stay untouched;
                         the cut edge is pinned (`nearPins`).
  lamp_tail              one opaque part for both sides: matte shut-line gasket, dark smoked stepped reflector
                         bucket, raised 3D ruby/amber LED ring tubes (twin-ring quad) or perimeter C-blade +
                         horizontal LED bar (sedan cluster). One texel per swatch so reduction cannot smear them.
  pane_lamp_tail_left    flush clear/ruby outer glass covers matching the body curvature (`nearPins` on rim).
  pane_lamp_tail_right

All other nodes are spliced through as bytes. When the mesh carries no tail-lamp mask regions, copies `<car.glb>`
to `<out.glb>` unchanged and writes `present: false` to the report.
"""
import json
import os
import shutil
import struct
import sys
import tempfile
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
try:
    import bpy
    from mathutils import Vector
    from mathutils.bvhtree import BVHTree
    from mathutils.geometry import delaunay_2d_cdt
except ImportError:   # --selftest of the shape rules runs without Blender
    bpy = None
import glbw

RING_EDGE, RING_COVER = 2.0, 0.7   # red levels per mm at a lamp's rim, and the share of its turn that must show it


DESIGN = {
    'gap_mm': 3.0,             # shut line between body and outer cover
    'cover_tint': [0.16, 0.04, 0.04, 0.08],
    # Housing depth profile under the cover by inward distance from the lens edge (mm).
    'housing': [[4.0, 2.0], [8.0, 13.0], [18.0, 18.0], [28.0, 22.0], [34.0, 36.0], [46.0, 44.0]],
    'shelves': ['rim', 'step', 'step', 'wall', 'floor'],
    'ring_tube': {
        'outer_frac': 0.78,    # outer ring radius as fraction of inscribed lobe radius
        'width_mm': 7.5,       # radial width of raised LED ring
        'top_mm': 7.5,         # glowing face setback behind the cover
        'foot_mm': 34.0,       # tube skirt seat depth (clamped >= floor)
        'jewel_frac': 0.42,    # inner amber/ruby jewel ring radius as fraction of inner well
    },
    'blade': {
        'inset_mm': 12.0,      # perimeter C-blade inset from lens outline
        'half_width': 5.5,     # C-blade half width
        'tip': 2.2,            # tapered tip half width at inboard ends
        'top_mm': 8.0,         # glowing face setback behind the cover
        'foot_mm': 34.0,       # blade skirt seat depth (clamped >= floor)
        'bar_half_width': 4.6, # medial horizontal LED bar half width
        'bar_top_mm': 11.5,    # medial bar setback behind the cover
    },
    'min_component_mm2': 300.0,
    'leak': 0.004,             # max share of sight lines through cover allowed to miss lamp
    'ring': 72,                # points round each cutout outline
}

# Swatch atlas: name -> (sRGB colour, (R=glass, G=head, B=tail, A=reflector), (paint, rough, metal, coat)).
# Paint is 0 on every swatch so car resprays never reach taillight internals.
SWATCHES = {
    'gasket':     ((9, 10, 11),     (0, 0, 0, 0),   (0, 168, 0, 20)),
    'rim':        ((14, 15, 17),    (0, 0, 0, 0),   (0, 95, 0, 60)),
    'step':       ((132, 14, 16),   (0, 0, 115, 0), (0, 140, 40, 20)),
    'wall':       ((124, 14, 16),   (0, 0, 105, 0), (0, 120, 40, 20)),
    'floor':      ((118, 12, 14),   (0, 0, 95, 0),  (0, 185, 20, 0)),
    'chrome':     ((190, 194, 200), (0, 0, 0, 0),   (0, 38, 235, 60)),
    'smoked_rib': ((138, 18, 20),   (0, 0, 120, 0), (0, 90, 80, 60)),
    'ruby_led':   ((218, 22, 24),   (0, 0, 255, 0), (0, 35, 0, 230)),
    'ruby_side':  ((148, 14, 18),   (0, 0, 165, 0), (0, 55, 0, 160)),
    'amber_led':  ((232, 132, 16),  (0, 0, 220, 0), (0, 40, 0, 210)),
    'reflector':  ((155, 14, 18),   (0, 0, 0, 220), (0, 30, 0, 255)),
}
CELL, COLS, ATLAS = 8, 8, (32, 64)
CT = {5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}


# --- GLB and image helpers --------------------------------------------------------------------------------------------

def view_bytes(J, B, i):
    v = J['bufferViews'][i]
    o = v.get('byteOffset', 0)
    return B[o:o + v['byteLength']]


def accessor(J, B, i):
    a = J['accessors'][i]
    n = NC[a['type']]
    o = a.get('byteOffset', 0)
    return np.frombuffer(view_bytes(J, B, a['bufferView']), CT[a['componentType']], a['count'] * n, o).reshape(a['count'], n)


def outside_of(J):
    node = next(n for n in J['nodes'] if n.get('name') == 'outside')
    prim = J['meshes'][node['mesh']]['primitives'][0]
    return node, prim, J['materials'][prim['material']]


def picture_view(J, mat, key):
    info = (mat.get('extras') or {}).get(key)
    return None if info is None else J['images'][J['textures'][info['index']]['source']]['bufferView']


def decode(png):
    """Decode an 8-bit PNG into uint8 [H, W, 4] top-down without premultiplied alpha."""
    with tempfile.NamedTemporaryFile(suffix='.png', delete=False) as f:
        f.write(png)
        tmp_path = f.name
    try:
        im = bpy.data.images.load(tmp_path)
        im.colorspace_settings.name = 'Non-Color'
        im.alpha_mode = 'CHANNEL_PACKED'
        w, h = im.size
        a = np.empty(w * h * 4, np.float32)
        im.pixels.foreach_get(a)
        bpy.data.images.remove(im)
    finally:
        os.unlink(tmp_path)
    return np.round(a.reshape(h, w, 4)[::-1] * 255).astype(np.uint8)


def encode(a):
    h, w, c = a.shape
    raw = b''.join(b'\0' + a[y].tobytes() for y in range(h))
    chunk = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d))
    return (
        b'\x89PNG\r\n\x1a\n'
        + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, {3: 2, 4: 6}[c], 0, 0, 0))
        + chunk(b'IDAT', zlib.compress(raw, 9))
        + chunk(b'IEND', b'')
    )


class Body:
    """An `outside` mesh in millimetres centred on its bounding box, with BVH ray casting."""

    def __init__(self, path, length_mm):
        self.J, self.B = glbw.load(path)
        self.node, self.prim, self.mat = outside_of(self.J)
        at = self.prim['attributes']
        self.raw, self.nrm, self.uv = (accessor(self.J, self.B, at[k]) for k in ('POSITION', 'NORMAL', 'TEXCOORD_0'))
        self.idx = accessor(self.J, self.B, self.prim['indices']).reshape(-1, 3).astype(np.int64)
        lo, hi = self.raw.min(0).astype(float), self.raw.max(0).astype(float)
        self.mid, self.mm = (lo + hi) / 2, length_mm / (hi[0] - lo[0])
        self.pos = (self.raw - self.mid) * self.mm
        v = picture_view(self.J, self.mat, 'maskTexture')
        self.mask_view = v
        self.mask = None if v is None else decode(view_bytes(self.J, self.B, v))

    def texel(self, uv, channel):
        h, w = self.mask.shape[:2]
        return self.mask[
            np.clip((uv[:, 1] % 1 * h).astype(int), 0, h - 1),
            np.clip((uv[:, 0] % 1 * w).astype(int), 0, w - 1),
            channel,
        ]

    def side(self, sign):
        """Rear half mirrored so outboard is +z: (points, triangle ids, BVHTree)."""
        p = self.pos * [1, 1, sign]
        keep = np.flatnonzero(p[self.idx].mean(1)[:, 2] > 0)
        keep = keep[p[self.idx[keep]].mean(1)[:, 0] < 0]
        used, inv = np.unique(self.idx[keep], return_inverse=True)
        return p, keep, BVHTree.FromPolygons(p[used].tolist(), inv.reshape(-1, 3).tolist(), all_triangles=True)


# --- 2D frame, contours, and shape analysis ---------------------------------------------------------------------------

class Frame:
    """Millimetres in the tail lamp's view: a outboard (+Z/forward), b up, w out of the lamp."""

    def __init__(self, origin, out):
        n = out / np.linalg.norm(out)
        a = np.array([n[2], 0.0, -n[0]])
        if np.linalg.norm(a) < 1e-6:
            a = np.array([0.0, 0.0, 1.0])
        else:
            a /= np.linalg.norm(a)
        b = np.array([0.0, 1.0, 0.0]) - n[1] * n
        if np.linalg.norm(b) < 1e-6:
            b = np.cross(n, a)
        b /= np.linalg.norm(b)
        self.o, self.M = origin, np.array([a, b, n])

    def to(self, p):
        return (p - self.o) @ self.M.T

    def back(self, q):
        return q @ self.M + self.o


def cast(tree, frame, ab, top=150.0):
    """First surface under each (a, b) looking in along -w: its w (nan where miss) and triangle id."""
    o = frame.back(np.c_[ab, np.full(len(ab), top)])
    d = Vector(-frame.M[2])
    w = np.full(len(ab), np.nan)
    tri = np.full(len(ab), -1)
    for i, p in enumerate(o.tolist()):
        hit = tree.ray_cast(p, d, 400.0)
        if hit[0] is not None:
            w[i] = top - hit[3]
            tri[i] = hit[2]
    return w, tri


def signed(poly, p):
    """Signed distance to a closed 2D polygon, positive outside."""
    a, b = poly, np.roll(poly, -1, 0)
    e = b - a
    out = np.empty(len(p))
    for i in range(0, len(p), 4096):
        q = p[i:i + 4096, None]
        t = np.clip(((q - a) * e).sum(-1) / np.maximum((e * e).sum(-1), 1e-12), 0, 1)
        d = np.sqrt((((q - a) - t[..., None] * e) ** 2).sum(-1)).min(1)
        over = (a[:, 1] > q[..., 1]) != (b[:, 1] > q[..., 1])
        x = a[:, 0] + (q[..., 1] - a[:, 1]) * e[:, 0] / np.where(e[:, 1] == 0, 1e-12, e[:, 1])
        out[i:i + 4096] = np.where((over & (q[..., 0] < x)).sum(1) % 2 == 1, -d, d)
    return out


def blur(f, sigma):
    r = max(1, int(3 * sigma))
    k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2)
    k /= k.sum()
    for ax in (0, 1):
        f = np.apply_along_axis(lambda v: np.convolve(np.pad(v, r, 'edge'), k, 'valid'), ax, f)
    return f


def _label_4(m):
    seen = np.zeros(m.shape, int)
    n = 0
    sizes = [0]
    h, w = m.shape
    for s in zip(*np.nonzero(m)):
        if seen[s]:
            continue
        n += 1
        seen[s] = n
        stack = [s]
        c = 0
        while stack:
            y, x = stack.pop()
            c += 1
            for ty, tx in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                if 0 <= ty < h and 0 <= tx < w and m[ty, tx] and not seen[ty, tx]:
                    seen[ty, tx] = n
                    stack.append((ty, tx))
        sizes.append(c)
    return seen, sizes


def clean_regions(on, min_area_px):
    """Keep all connected mask components >= min_area_px and fill interior holes."""
    ids, sizes = _label_4(on)
    keep_ids = [i for i, sz in enumerate(sizes) if i > 0 and sz >= min_area_px]
    if not keep_ids:
        return None
    out = np.isin(ids, keep_ids)
    gaps, _ = _label_4(~np.pad(out, 1))
    return out | ((gaps[1:-1, 1:-1] != gaps[0, 0]) & ~out)


def field(on, step):
    """Signed distance in mm of a mask's regions, positive outside."""
    edge = np.zeros(on.shape, bool)
    edge[1:] |= on[1:] != on[:-1]
    edge[:, 1:] |= on[:, 1:] != on[:, :-1]
    e = np.argwhere(edge).astype(np.float32)
    yx = np.indices(on.shape).reshape(2, -1).T.astype(np.float32)
    d = np.empty(len(yx), np.float32)
    for i in range(0, len(yx), 4096):
        d[i:i + 4096] = np.sqrt(((yx[i:i + 4096, None] - e) ** 2).sum(-1).min(1))
    return np.where(on, -1, 1) * d.reshape(on.shape) * step


def contours(f, min_points=20):
    """All closed level-0 contours of `f` with at least `min_points` vertices, as (column, row) arrays."""
    mask = (np.minimum.reduce([f[:-1, :-1], f[1:, :-1], f[:-1, 1:], f[1:, 1:]]) < 0) & (
        np.maximum.reduce([f[:-1, :-1], f[1:, :-1], f[:-1, 1:], f[1:, 1:]]) >= 0
    )
    links = {}
    for y, x in np.argwhere(mask):
        ends = []
        for p, q in (((y, x), (y, x + 1)), ((y, x + 1), (y + 1, x + 1)), ((y + 1, x), (y + 1, x + 1)), ((y, x), (y + 1, x))):
            if (f[p] < 0) != (f[q] < 0):
                ends.append((p, q))
        for k in range(0, len(ends), 2):
            links.setdefault(ends[k], []).append(ends[k + 1])
            links.setdefault(ends[k + 1], []).append(ends[k])
    loops = []
    t = lambda p, q: f[p] / (f[p] - f[q])
    while links:
        at = next(iter(links))
        line = [at]
        while True:
            nxt = next((n for n in links.get(at, []) if n in links and n != at), None)
            links.pop(at)
            if nxt is None or nxt not in links:
                break
            at = nxt
            line.append(at)
        if len(line) >= min_points:
            loops.append(np.array([[p[1] + t(p, q) * (q[1] - p[1]), p[0] + t(p, q) * (q[0] - p[0])] for p, q in line]))
    loops.sort(key=len, reverse=True)
    return loops


def resample(line, n, closed=True):
    q = np.vstack([line, line[:1]]) if closed else line
    s = np.r_[0, np.cumsum(np.linalg.norm(np.diff(q, axis=0), axis=1))]
    at = np.linspace(0, s[-1], n + 1)[:-1] if closed else np.linspace(0, s[-1], n)
    return np.c_[np.interp(at, s, q[:, 0]), np.interp(at, s, q[:, 1])]


def outward(line, closed=True):
    """Unit normals of a counter-clockwise line, pointing outward."""
    t = np.roll(line, -1, 0) - np.roll(line, 1, 0) if closed else np.gradient(line, axis=0)
    return np.c_[t[:, 1], -t[:, 0]] / np.maximum(np.linalg.norm(t, axis=1, keepdims=True), 1e-9)


def poly_area(poly):
    return 0.5 * float(((poly * np.roll(poly, -1, 0)[:, ::-1]) @ [1, -1]).sum())


def middle(lens):
    """Mid-height along `a` as (a_knots, b_mid) interpolation knots."""
    xs = np.linspace(lens[:, 0].min() + 2, lens[:, 0].max() - 2, 60)
    a, b = lens, np.roll(lens, -1, 0)
    ak, y = [], []
    for v in xs:
        k = (a[:, 0] > v) != (b[:, 0] > v)
        if not k.any():
            continue
        t = (v - a[k, 0]) / (b[k, 0] - a[k, 0])
        h = a[k, 1] + t * (b[k, 1] - a[k, 1])
        ak.append(v)
        y.append((h.min() + h.max()) / 2)
    return np.array(ak), np.array(y)


def find_rings(lens, rgb, lo):
    """Two round red or amber lamps drawn side by side inside one cutout (round lamps sunk in a wide bezel): [(centre_ab, r)] left to
    right, or [] when the picture shows no such pair. `rgb` is the lamp's colour [H, W, 3] at 1 mm, pixel (row, col) at lo + (col, row)
    + 0.5. A circle counts when its rim is one edge (the red channel steps the same way) round RING_COVER of its turn, so straight
    light bars, which only graze a circle, never do."""
    R = blur(rgb[..., 0].astype(float), 1.5)
    gy, gx = np.gradient(R)
    span_b = float(np.ptp(lens[:, 1]))
    r_lo, r_hi = max(18.0, 0.2 * span_b), 0.56 * span_b
    if r_hi <= r_lo:
        return []
    a, b = lens.min(0), lens.max(0)
    cand = np.stack(np.meshgrid(np.arange(a[0] + r_lo, b[0] - r_lo + 1, 4.0), np.arange(a[1] + r_lo, b[1] - r_lo + 1, 4.0)), -1).reshape(-1, 2)
    if not len(cand):
        return []
    depth = -signed(lens, cand)
    th = np.linspace(0, 2 * np.pi, 72, endpoint=False)
    u = np.c_[np.cos(th), np.sin(th)]
    found = []
    for r in np.arange(r_lo, r_hi, 3.0):
        c = cand[depth >= 0.85 * r]
        if not len(c):
            continue
        best = np.zeros((len(c), len(u)))
        for dr in (-2.0, 0.0, 2.0):
            q = np.rint(c[:, None] + (r + dr) * u[None] - lo - 0.5).astype(int)
            x, y = np.clip(q[..., 0], 0, R.shape[1] - 1), np.clip(q[..., 1], 0, R.shape[0] - 1)
            d = gx[y, x] * u[:, 0] + gy[y, x] * u[:, 1]
            best = np.where(np.abs(d) > np.abs(best), d, best)
        cover = np.maximum((best > RING_EDGE).mean(1), (best < -RING_EDGE).mean(1))
        found += [(float(cover[i]), float(r), c[i]) for i in np.flatnonzero(cover >= RING_COVER)]

    def lit(c, r):
        for radii in ((0.18, 0.42, 0.70), (0.78, 0.90, 0.97), (1.03, 1.12)):
            q = np.rint(c + r * np.vstack([u * k for k in radii]) - lo - 0.5).astype(int)
            m = rgb[np.clip(q[:, 1], 0, rgb.shape[0] - 1), np.clip(q[:, 0], 0, rgb.shape[1] - 1)].astype(float).mean(0)
            if m[0] >= 40 and m[0] >= 1.25 * m[1] and m[0] >= 1.3 * m[2]:
                return True
        return False

    rings = []
    for cover, r, c in sorted(found, key=lambda f: (-f[0], -f[1])):
        if all(np.linalg.norm(c - c2) >= 0.9 * (r + r2) for c2, r2 in rings) and lit(c, r):
            rings.append((c, r))
    for i, (c1, r1) in enumerate(rings):
        for c2, r2 in rings[i + 1:]:
            if max(r1, r2) <= 1.35 * min(r1, r2) and abs(c1[1] - c2[1]) <= 0.6 * min(r1, r2):
                return sorted([(c1, r1), (c2, r2)], key=lambda x: x[0][0])
    return []


def analyze_shape(lens, n_loops, picture=None):
    """Classify a cutout contour as a circular pod, connected twin-ring capsule, or C-blade/bar cluster. `picture` is (rgb, lo), the
    lamp's colour on the 1 mm grid, which shows round lamps that a rectangular outline hides."""
    lo, hi = lens.min(0), lens.max(0)
    span_a, span_b = float(hi[0] - lo[0]), float(hi[1] - lo[1])
    aspect = span_a / max(span_b, 1.0)
    perim = float(np.linalg.norm(np.diff(np.vstack([lens, lens[:1]]), axis=0), axis=1).sum())
    area = abs(poly_area(lens))
    circularity = 4.0 * np.pi * area / max(perim * perim, 1e-6)

    step = max(2.0, min(span_a, span_b) / 40.0)
    g = np.stack(np.meshgrid(np.arange(lo[0], hi[0] + step * 0.5, step), np.arange(lo[1], hi[1] + step * 0.5, step)), -1).reshape(-1, 2)
    r_all = -signed(lens, g)
    inside = r_all > 0.5
    if not inside.any():
        return {'kind': 'blade', 'r_max': 10.0, 'lobes': []}
    gi, ri = g[inside], r_all[inside]
    r_max = float(ri.max())

    # 1. Single compact circular pod (e.g. one of two separated twin-ring cutouts).
    if (n_loops >= 2 or aspect < 1.38) and circularity > 0.70 and aspect < 1.45:
        top = ri >= 0.90 * r_max
        c = (gi[top] * ri[top, None]).sum(0) / ri[top].sum()
        return {'kind': 'single_ring', 'r_max': r_max, 'lobes': [(c, r_max)]}

    # 2. Connected twin-ring capsule: two distinct inscribed-radius peaks with a waist between them.
    if aspect >= 1.55 and r_max >= 12.0:
        a_edges = np.linspace(lo[0], hi[0], 25)
        slice_r, slice_c = [], []
        for k in range(24):
            m = (gi[:, 0] >= a_edges[k]) & (gi[:, 0] < a_edges[k + 1])
            if m.any():
                idx = int(np.argmax(ri[m]))
                slice_r.append(float(ri[m][idx]))
                slice_c.append(gi[m][idx])
            else:
                slice_r.append(0.0)
                slice_c.append(np.array([(a_edges[k] + a_edges[k + 1]) / 2, (lo[1] + hi[1]) / 2]))
        slice_r = np.array(slice_r)
        # Split into inboard half and outboard half to find two candidate lobe centres.
        mid_bin = 12
        i1 = int(np.argmax(slice_r[:mid_bin]))
        i2 = mid_bin + int(np.argmax(slice_r[mid_bin:]))
        r1, r2 = float(slice_r[i1]), float(slice_r[i2])
        c1, c2 = slice_c[i1], slice_c[i2]
        if r1 >= 12.0 and r2 >= 12.0 and i2 - i1 >= 4:
            waist = float(slice_r[i1:i2 + 1].min())
            dist = float(np.linalg.norm(c2 - c1))
            if waist <= 0.88 * min(r1, r2) and dist >= 1.1 * (r1 + r2) * 0.7:
                return {'kind': 'twin_rings', 'r_max': r_max, 'lobes': [(c1, r1), (c2, r2)]}

    # 3. Round lamps inside a rectangular bezel: the outline says bar, the picture says two rings.
    if aspect >= 1.55 and picture is not None:
        rings = find_rings(lens, *picture)
        if rings:
            return {'kind': 'twin_rings', 'r_max': r_max, 'lobes': rings}

    return {'kind': 'blade', 'r_max': r_max, 'lobes': [(gi[int(np.argmax(ri))], r_max)]}


# --- Smooth cover surface ---------------------------------------------------------------------------------------------

class Sheet:
    """Thin-plate spline w(a, b) through weighted body samples."""

    def __init__(self, ab, w, weight, stiff=0.004):
        self.c, self.s = ab.mean(0), 100.0
        self.p = (ab - self.c) / self.s
        n = len(ab)
        A = np.zeros((n + 3, n + 3))
        A[:n, :n] = self.kernel(self.p) + np.diag(stiff / np.maximum(weight, 1e-6))
        P = np.c_[np.ones(n), self.p]
        A[:n, n:] = P
        A[n:, :n] = P.T
        self.k = np.linalg.solve(A, np.r_[w, 0, 0, 0])

    def kernel(self, q):
        r2 = ((q[:, None] - self.p) ** 2).sum(-1)
        return 0.5 * r2 * np.log(np.maximum(r2, 1e-12))

    def __call__(self, ab):
        q = (ab - self.c) / self.s
        return self.kernel(q) @ self.k[:-3] + np.c_[np.ones(len(q)), q] @ self.k[-3:]

    def normal(self, ab):
        da = (self(ab + [1, 0]) - self(ab - [1, 0])) / 2
        db = (self(ab + [0, 1]) - self(ab - [0, 1])) / 2
        n = np.c_[-da, -db, np.ones(len(ab))]
        return n / np.linalg.norm(n, axis=1, keepdims=True)


class Cover:
    """Flush clear/ruby outer cover: matches the body rim smoothly while staying calm over the lens."""

    def __init__(self, sheet, lens):
        self.sheet, self.lens, self.c = sheet, lens, lens.mean(0)
        g = np.stack(
            np.meshgrid(
                np.linspace(lens[:, 0].min(), lens[:, 0].max(), 40),
                np.linspace(lens[:, 1].min(), lens[:, 1].max(), 20),
            ),
            -1,
        ).reshape(-1, 2)
        g = np.vstack([g[signed(lens, g) < 0], np.repeat(lens, 3, 0)])
        self.k = np.linalg.lstsq(self.terms(g), sheet(g), rcond=None)[0]
        off = np.abs(self.calm(lens) - sheet(lens))
        self.off = [round(float(v), 1) for v in (np.median(off), off.max())]

    def terms(self, ab):
        x, y = ((ab - self.c) / 100.0).T
        return np.stack([x ** i * y ** j for i in range(4) for j in range(4 - i)], 1)

    def calm(self, ab):
        return self.terms(ab) @ self.k

    def __call__(self, ab):
        near = np.exp(-np.maximum(-signed(self.lens, ab), 0) / 14.0)
        return self.calm(ab) + near * (self.sheet(ab) - self.calm(ab))

    def normal(self, ab):
        da = (self.calm(ab + [1, 0]) - self.calm(ab - [1, 0])) / 2
        db = (self.calm(ab + [0, 1]) - self.calm(ab - [0, 1])) / 2
        n = np.c_[-da, -db, np.ones(len(ab))]
        return n / np.linalg.norm(n, axis=1, keepdims=True)


def flush_sheet(tree, frame, lens, gap):
    """Carry the surrounding body curvature across the lens opening."""
    lo, hi = lens.min(0) - 34, lens.max(0) + 34
    g = np.stack(np.meshgrid(np.arange(lo[0], hi[0], 7), np.arange(lo[1], hi[1], 7)), -1).reshape(-1, 2)
    near = np.vstack([lens + outward(lens) * d for d in (gap + 1, gap + 5)])
    g = np.vstack([near, g])
    d = signed(lens, g)
    keep = ((d > gap) & (d < 16)) | (d < -8)
    g, d = g[keep], d[keep]
    w, _ = cast(tree, frame, g)
    ok = np.isfinite(w)
    g, d, w = g[ok], d[ok], w[ok]
    weight = np.where(d < 0, 0.004, np.where(d < gap + 6, 1.0, 0.12))
    for _ in range(4):
        s = Sheet(g, w, weight)
        miss = np.abs(s(g) - w)
        weight = np.where(miss > np.where(d < 0, 14, 5), weight * 0.1, weight)
    return s


# --- 3D Optics Geometry Builders --------------------------------------------------------------------------------------

class Mesh:
    """Triangles collected by swatch, points in the mirrored body frame (mm)."""

    def __init__(self):
        self.parts = []

    def add(self, name, swatch, points, normals, tris):
        tris = np.asarray(tris, int)
        if not len(tris):
            return
        area = np.linalg.norm(np.cross(points[tris[:, 1]] - points[tris[:, 0]], points[tris[:, 2]] - points[tris[:, 0]]), axis=1)
        keep = tris[area > 1e-3]
        if not len(keep):
            return
        used, inv = np.unique(keep, return_inverse=True)
        pts = points[used]
        nrm = normals[used]
        nlen = np.linalg.norm(nrm, axis=1, keepdims=True)
        nrm = np.where(nlen > 1e-9, nrm / np.maximum(nlen, 1e-9), np.array([0.0, 0.0, 1.0]))
        self.parts.append((name, swatch, pts, nrm, inv.reshape(-1, 3)))


def strip(n, rings, closed=True):
    m = n if closed else n - 1
    i = np.arange(m)
    j = (i + 1) % n
    return np.vstack([
        np.r_[np.c_[r * n + i, r * n + j, (r + 1) * n + j], np.c_[r * n + i, (r + 1) * n + j, (r + 1) * n + i]]
        for r in range(rings - 1)
    ])


def smooth_normals(p, tri, towards):
    tri = tri.copy()
    f = np.cross(p[tri[:, 1]] - p[tri[:, 0]], p[tri[:, 2]] - p[tri[:, 0]])
    t = towards[tri].mean(1)
    bad = (f * t).sum(1) < 0
    tri[bad] = tri[bad][:, [0, 2, 1]]
    f[bad] *= -1
    n = np.zeros_like(p)
    for k in range(3):
        np.add.at(n, tri[:, k], f)
    nlen = np.linalg.norm(n, axis=1, keepdims=True)
    tlen = np.maximum(np.linalg.norm(towards, axis=1, keepdims=True), 1e-9)
    n = np.where(nlen > 1e-9, n, towards / tlen)
    return n, tri


def depth_of(profile, inside):
    p = np.array(profile, float)
    return np.interp(inside, p[:, 0], p[:, 1])


def triangulate(pts, ring):
    e = [(i, (i + 1) % ring) for i in range(ring)]
    v, _, f, orig, _, _ = delaunay_2d_cdt([Vector(p) for p in pts.tolist()], e, [], 1, 1e-4)
    if len(v) != len(pts):
        raise SystemExit('taillamp: the lens outline crosses itself')
    back = [o[0] for o in orig]
    return np.array([[back[i] for i in t] for t in f])


def add_extruded_tube(M, frame, at, out, line, half_widths, top_depth, foot_depth, front_swatch, side_swatch, closed=False, part_name='led_blade'):
    """Build a beveled 3D LED light-tube extruded forward from `foot_depth` up to `top_depth` along `line`."""
    m = len(line)
    side = outward(line, closed=closed)
    half = np.asarray(half_widths, float)
    L, R = line - side * half[:, None], line + side * half[:, None]
    inner, outer = line - side * half[:, None] * 0.72, line + side * half[:, None] * 0.72
    rows = [
        at(L, foot_depth),
        at(L, top_depth + 2.5),
        at(inner, top_depth),
        at(outer, top_depth),
        at(R, top_depth + 2.5),
        at(R, foot_depth),
    ]
    across = frame.back(np.c_[side, np.zeros(m)]) - frame.o
    for a, b, sw, t in ((0, 1, side_swatch, -across), (4, 5, side_swatch, across)):
        p = np.vstack([rows[a], rows[b]])
        nn, tri = smooth_normals(p, strip(m, 2, closed), np.vstack([t, t]))
        M.add(part_name, sw, p, nn, tri)
    p = np.vstack(rows[1:5])
    nn, tri = smooth_normals(p, strip(m, 4, closed), np.tile(out, (len(p), 1)))
    M.add(part_name, front_swatch, p, nn, tri)
    if not closed:
        for e in (0, m - 1):
            pe = np.array([rows[k][e] for k in range(6)])
            t = pe[1] - rows[1][1 if e == 0 else m - 2]
            if np.linalg.norm(t) < 1e-6:
                t = out
            M.add(part_name, side_swatch, pe, np.tile(t, (6, 1)), [[0, 1, 4], [0, 4, 5], [1, 2, 3], [1, 3, 4]])


def add_ring_pod(M, frame, at, out, centre_ab, lobe_r, deep, D):
    """Build one raised circular 3D ruby LED ring tube and inner smoked/amber jewel inside the reflector bucket."""
    R = D['ring_tube']
    r_out = float(np.clip(lobe_r * R['outer_frac'], 10.0, 56.0))
    w_tube = float(np.clip(min(R['width_mm'], r_out * 0.34), 3.8, 11.0))
    r_in = max(r_out - w_tube, 4.0)
    top = min(R['top_mm'], deep - 8.0)
    foot = max(R['foot_mm'], deep + 1.0)
    segs = 36
    t = np.linspace(0, 2 * np.pi, segs, endpoint=False)
    circ = np.c_[np.cos(t), np.sin(t)]

    # Outer dark bezel step -> glowing ruby outer bevel -> front ruby face -> inner bevel -> dark inner well
    profile_rings = [
        (r_out + 2.2, foot, 'smoked_rib'),
        (r_out + 0.6, top + 3.0, 'ruby_side'),
        (r_out - 0.6, top, 'ruby_led'),
        (r_in + 0.6, top, 'ruby_led'),
        (r_in - 0.4, top + 3.0, 'ruby_side'),
        (max(r_in - 2.0, 1.5), foot, 'smoked_rib'),
    ]
    pts = [at(centre_ab[None] + r * circ, d) for r, d, _ in profile_rings]
    dirs = [
        circ,
        circ,
        np.zeros_like(circ),
        np.zeros_like(circ),
        -circ,
        -circ,
    ]
    for k in range(len(profile_rings) - 1):
        sw = profile_rings[k][2] if k in (0, 1, 4) else 'ruby_led'
        if k == 2:
            sw = 'ruby_led'
            tw = np.tile(out, (2 * segs, 1))
        elif k in (1, 3):
            sw = 'ruby_side'
            tw = np.tile(out, (2 * segs, 1))
        else:
            sw = 'smoked_rib'
            radial = frame.back(np.c_[dirs[k] if k == 0 else dirs[k + 1], np.zeros(segs)]) - frame.o
            tw = np.vstack([radial, radial]) * 0.6 + np.tile(out, (2 * segs, 1)) * 0.4
        p = np.vstack([pts[k], pts[k + 1]])
        nn, tri = smooth_normals(p, strip(segs, 2, closed=True), tw)
        M.add('led_ring', sw, p, nn, tri)

    # Inner smoked floor dish + optional central amber/chrome jewel inside the ring
    r_core = max(r_in - 2.0, 1.5)
    c_pt = at(centre_ab[None], foot)
    inner_pts = np.vstack([c_pt, pts[-1]])
    tri_disc = np.array([[0, 1 + i, 1 + (i + 1) % segs] for i in range(segs)])
    nn, tri_disc = smooth_normals(inner_pts, tri_disc, np.tile(out, (len(inner_pts), 1)))
    M.add('led_ring', 'floor', inner_pts, nn, tri_disc)

    if r_in >= 10.0:
        r_j = max(r_in * R['jewel_frac'], 3.5)
        j_top = min(top + 5.5, deep - 5.0)
        j_pts = [at(centre_ab[None] + r_j * circ, foot), at(centre_ab[None] + (r_j * 0.72) * circ, j_top), at(centre_ab[None], j_top - 0.5)]
        p_wall = np.vstack([j_pts[0], j_pts[1]])
        nn, tri = smooth_normals(p_wall, strip(segs, 2, closed=True), np.tile(out, (2 * segs, 1)))
        M.add('led_jewel', 'chrome', p_wall, nn, tri)
        p_cap = np.vstack([j_pts[2], j_pts[1]])
        tri_j = np.array([[0, 1 + i, 1 + (i + 1) % segs] for i in range(segs)])
        nn, tri_j = smooth_normals(p_cap, tri_j, np.tile(out, (len(p_cap), 1)))
        M.add('led_jewel', 'amber_led', p_cap, nn, tri_j)


def module(frame, sheet, hit, lens, shape_info, D):
    """Build one tail-lamp cutout's opaque parts (gasket, smoked bucket, LED rings/blades) in mirrored frame."""
    M = Mesh()
    n = len(lens)
    N = outward(lens)
    at = lambda ab, depth: frame.back(np.c_[ab, sheet(ab) - depth])
    out = frame.M[2]

    # 1. Matte black shut-line gasket tucked under the body skin (no z-fighting).
    lip = lens + N * (D['gap_mm'] + 4.0)
    under = np.fmin(sheet(lip), hit(lip)) - 1.6
    rows = [
        frame.back(np.c_[lip, under]),
        at(lens + N * (D['gap_mm'] - 0.6), 6.0),
        at(lens + N * 0.3, 5.5),
        at(lens, 1.0),
        at(lens - N * 7.5, 3.2),
    ]
    for r, (a, b) in enumerate(zip(rows[:-1], rows[1:])):
        p = np.vstack([a, b])
        nn, tri = smooth_normals(p, strip(n, 2), np.tile(out, (2 * n, 1)))
        M.add('gasket', 'rim' if r == 3 else 'gasket', p, nn, tri)

    # 2. Stepped dark smoked inner reflector bucket scaled to the cutout's medial reach.
    flow = N.copy()
    for _ in range(12):
        flow = flow * 0.5 + (np.roll(flow, 1, 0) + np.roll(flow, -1, 0)) * 0.25
        flow /= np.linalg.norm(flow, axis=1, keepdims=True)
    reach = np.full(n, 4.0)
    open_ = np.ones(n, bool)
    for t in np.arange(5.0, 120.0, 1.0):
        open_ &= -signed(lens, lens - flow * t) > reach - 0.35
        reach[open_] = t
    for _ in range(3):
        reach = np.minimum(reach, (np.roll(reach, 1) + reach + np.roll(reach, -1)) / 3)

    max_reach = float(reach.max())
    r_scale = min(1.0, max(0.38, max_reach / 46.0))
    d_scale = min(1.0, max(0.58, max_reach / 38.0))
    housing = [[max(3.0, p[0] * r_scale), p[1] if k == 0 else p[1] * d_scale] for k, p in enumerate(D['housing'])]
    floor_at = lambda q: depth_of(housing, -signed(lens, q))

    levels = [h[0] for h in housing] + [200.0]
    ring = lambda level: lens - flow * np.minimum(reach, level)[:, None]
    for k, (a, b) in enumerate(zip(levels[:-1], levels[1:])):
        ab = np.vstack([ring(a), ring(b)])
        low = floor_at(ab)
        if k == 0:
            low[:n] = depth_of(housing, -signed(lens, ab[:n]))
        p = at(ab, low)
        swatch = D['shelves'][min(k, len(D['shelves']) - 1)]
        nn, tri = smooth_normals(p, strip(n, 2), np.tile(out, (2 * n, 1)))
        M.add('housing', swatch, p, nn, tri)

    # Solid dark smoked floor backing plate across the full lens outline so zero sight lines leak through.
    last = ring(levels[-1])
    deep = max(housing[-1][1], float(floor_at(last).max())) + 4.0
    p_skirt = np.vstack([at(last, floor_at(last)), at(last, deep + 2.0)])
    nn, tri = smooth_normals(p_skirt, strip(n, 2), np.tile(out, (2 * n, 1)))
    M.add('housing', 'floor', p_skirt, nn, tri)
    M.add('housing', 'floor', at(lens, deep), np.tile(out, (n, 1)), triangulate(lens, n))

    # 3. Raised 3D ruby/amber LED optics inside the smoked bucket.
    kind = shape_info['kind']
    report = {'kind': kind, 'housing_depth_mm': round(deep, 1)}
    if kind in ('single_ring', 'twin_rings'):
        lobes = shape_info['lobes']
        for c_ab, lobe_r in lobes:
            add_ring_pod(M, frame, at, out, c_ab, lobe_r, deep, D)
        report['ring_count'] = len(lobes)
        report['ring_centres_ab'] = [np.round(c, 1).tolist() for c, _ in lobes]
    else:
        B = D['blade']
        span_a = float(np.ptp(lens[:, 0]))
        top_mm = min(B['top_mm'], deep - 8.0)
        foot_mm = max(B['foot_mm'], deep + 1.0)
        blade_count = 0

        # Perimeter C-blade along top -> outboard corner -> bottom when the cluster is tall enough.
        if shape_info['r_max'] >= 14.0:
            ak, ym = middle(lens)
            if len(ak) >= 4:
                mid_y = np.interp(lens[:, 0], ak, ym)
                top = lens[:, 1] > mid_y
                if top.any() and (~top).any():
                    frac = (lens[:, 0] - lens[:, 0].min()) / max(span_a, 1.0)
                    first = min(np.flatnonzero(top), key=lambda i: abs(frac[i] - 0.14))
                    last = min(np.flatnonzero(~top), key=lambda i: abs(frac[i] - 0.24))
                    run = []
                    i = first
                    while True:
                        run.append(i)
                        if i == last or len(run) > n:
                            break
                        i = (i - 1) % n
                    if len(run) >= 8:
                        local_inset = np.minimum(B['inset_mm'], 0.55 * reach[run])
                        line = lens[run] - N[run] * local_inset[:, None]
                        for _ in range(24):
                            line[1:-1] = line[1:-1] * 0.5 + (line[:-2] + line[2:]) * 0.25
                        line = resample(line, 44, closed=False)
                        s = np.linspace(0, 1, len(line))
                        hw_cap = np.minimum(B['half_width'], 0.36 * np.interp(s, np.linspace(0, 1, len(run)), reach[run]))
                        taper = np.minimum(1.0, (B['tip'] / max(B['half_width'], 1e-3)) + np.minimum(s, 1.0 - s) * 4.5)
                        add_extruded_tube(M, frame, at, out, line, hw_cap * taper, top_mm, foot_mm, 'ruby_led', 'ruby_side', closed=False, part_name='led_c_blade')
                        blade_count += 1

        # Medial horizontal LED bar across the cluster centerline.
        ak, ym = middle(lens)
        if len(ak) >= 4:
            a0 = lens[:, 0].min() + (0.10 if blade_count == 0 else 0.14) * span_a
            a1 = lens[:, 0].min() + (0.90 if blade_count == 0 else 0.68) * span_a
            xs = np.linspace(a0, a1, 32)
            bar = np.c_[xs, np.interp(xs, ak, ym)]
            hh = -signed(lens, bar)
            ok = hh > 4.0
            if ok.sum() >= 6:
                bar, hh = bar[ok], hh[ok]
                bar = resample(bar, 28, closed=False)
                hh = -signed(lens, bar)
                hw = np.minimum(B['bar_half_width'], 0.42 * np.maximum(hh, 3.0))
                bar_top = min(B['bar_top_mm'] if blade_count else top_mm, deep - 6.0)
                sw_front = 'amber_led' if blade_count > 0 else 'ruby_led'
                add_extruded_tube(M, frame, at, out, bar, hw, bar_top, foot_mm, sw_front, 'ruby_side', closed=False, part_name='led_bar')
                blade_count += 1

        # Subtle smoked horizontal reflector louver rib on the floor for multi-layer depth.
        if len(ak) >= 4 and shape_info['r_max'] >= 16.0:
            xs = np.linspace(lens[:, 0].min() + 0.18 * span_a, lens[:, 0].min() + 0.78 * span_a, 14)
            rib_b = np.interp(xs, ak, ym) - 0.35 * shape_info['r_max']
            rib = np.c_[xs, rib_b]
            if (-signed(lens, rib) > 4.0).all():
                add_extruded_tube(M, frame, at, out, rib, np.full(len(rib), 2.0), max(deep - 5.0, top_mm + 6.0), foot_mm, 'smoked_rib', 'floor', closed=False, part_name='smoked_rib')

        report['blade_count'] = blade_count

    return M, report


# --- Sight-line leak and shell clipping -------------------------------------------------------------------------------

# Directions looking INTO the rear taillight (mirrored body frame: rear is -X, outboard is +Z).
VIEWS = {
    'behind': (1.0, -0.1, 0.0),
    'square': None,
    'side': (0.3, -0.25, -1.0),
    'above': (0.7, -0.75, -0.25),
    'below': (0.9, 0.35, -0.3),
    'inboard': (0.95, -0.05, 0.3),
}


def sight_lines(frame, sheet, lens):
    lo, hi = lens.min(0), lens.max(0)
    step = min(5.0, max(2.0, min(float(hi[0] - lo[0]), float(hi[1] - lo[1])) / 12.0))
    g = np.stack(np.meshgrid(np.arange(lo[0], hi[0], step), np.arange(lo[1], hi[1], step)), -1).reshape(-1, 2)
    g = g[-signed(lens, g) > 1.0]
    if not len(g):
        g = lens.mean(0, keepdims=True)
    return frame.back(np.c_[g, sheet(g)]), {
        k: (lambda d: d / np.linalg.norm(d))(np.array(-frame.M[2] if v is None else v, float)) for k, v in VIEWS.items()
    }


def lamp_tree(mesh):
    P, T, base = [], [], 0
    for _, _, p, _, tri in mesh.parts:
        P.append(p)
        T.append(tri + base)
        base += len(p)
    return BVHTree.FromPolygons(np.vstack(P).tolist(), np.vstack(T).tolist(), all_triangles=True)


def leaks(mesh, frame, sheet, lens):
    def past(p, d):
        q = frame.to(p + d * np.arange(2, 500, 2)[:, None])
        under = sheet(q[:, :2]) - q[:, 2]
        gone = np.flatnonzero((signed(lens, q[:, :2]) > 0) | (under < 0))
        return not len(gone) or under[gone[0]] > 2

    tree = lamp_tree(mesh)
    start, views = sight_lines(frame, sheet, lens)
    return {
        name: round(sum(tree.ray_cast(Vector(p), Vector(d), 500.0)[0] is None and past(p, d) for p in start) / len(start), 4)
        for name, d in views.items()
    }


def in_front(points, tris, mesh, frame, sheet, lens):
    if not len(tris):
        return np.zeros(0, int)
    body = BVHTree.FromPolygons(points.tolist(), tris.tolist(), all_triangles=True)
    lamp = lamp_tree(mesh)
    start, views = sight_lines(frame, sheet, lens)
    seen = {}
    for d in views.values():
        v = Vector(d)
        for p in start:
            at, _, t, far = body.ray_cast(Vector(p - d * 2), v, 500.0)
            if at is None:
                continue
            stop = lamp.ray_cast(Vector(p - d * 2), v, 500.0)[3]
            if stop is None or far < stop - 0.5:
                seen.setdefault(t, np.array(at))
    ids = np.array(list(seen), int)
    return ids[signed(lens, frame.to(np.array(list(seen.values())))[:, :2]) < -1] if len(ids) else ids


def open_shell(body, cuts):
    """Clip `outside` along each tail-lamp cut, preserving surviving vertices and UVs bit-for-bit."""
    pos, nrm, uv, idx = body.raw, body.nrm, body.uv, body.idx
    n = len(pos)
    drop = np.zeros(len(idx), bool)
    extra = []
    tris = []
    made = {}
    deeper = []

    for sign, frame, sheet, edge, reach, lens, mesh in cuts:
        q = frame.to(body.pos * [1, 1, sign])
        lo, hi = edge.min(0) - 60, edge.max(0) + 60
        c = (body.pos[idx] * [1, 1, sign]).mean(1)
        near = np.flatnonzero(
            (~drop)
            & (c[:, 2] > 0)
            & (c[:, 0] < 0)
            & ((q[idx, 0] > lo[0]) & (q[idx, 0] < hi[0]) & (q[idx, 1] > lo[1]) & (q[idx, 1] < hi[1])).any(1)
        )
        if not len(near):
            deeper.append(0)
            continue
        ids = np.unique(idx[near])
        d = np.full(n, 1e3)
        d[ids] = signed(edge, q[ids, :2])
        over = np.full(n, -1e3)
        over[ids] = q[ids, 2] - sheet(q[ids, :2])
        skin = ((q[idx[near], :2] > lo) & (q[idx[near], :2] < hi)).all((1, 2)) & (over[idx[near]] > -reach).all(1) & (over[idx[near]] < 25).all(1)
        rest, near = near[~skin], near[skin]
        place = body.pos * [1, 1, sign]
        behind = 0
        for _ in range(12):
            hit_ids = in_front(place, idx[rest], mesh, frame, sheet, lens)
            if not len(hit_ids):
                break
            near = np.r_[near, rest[hit_ids]]
            rest = np.delete(rest, hit_ids)
            behind += len(hit_ids)
        else:
            raise SystemExit('taillamp: the body still stands in front of the tail lamp after 12 rounds of opening it')
        deeper.append(behind)

        def split(a, b):
            key = (min(a, b), max(a, b))
            if key in made:
                return made[key]
            a, b = key
            lo_t, hi_t = 0.0, 1.0
            inside_a = d[a] < 0
            for _ in range(22):
                t = (lo_t + hi_t) / 2
                s = signed(edge, (q[a, :2] + t * (q[b, :2] - q[a, :2]))[None])[0]
                if (s < 0) == inside_a:
                    lo_t = t
                else:
                    hi_t = t
            made[key] = n + len(extra)
            extra.append((a, b, t))
            return made[key]

        for t in near:
            if drop[t]:
                continue
            tri = idx[t]
            on = d[tri] < 0
            if not on.any():
                continue
            drop[t] = True
            if on.all():
                continue
            k = int(np.flatnonzero(on)[0] if on.sum() == 1 else np.flatnonzero(~on)[0])
            a, b, e = (int(tri[(k + i) % 3]) for i in range(3))
            ab, ae = split(a, b), split(a, e)
            tris += [[ab, b, e], [ab, e, ae]] if on.sum() == 1 else [[a, ab, ae]]

    if extra:
        A, Bi, T = (np.array(x) for x in zip(*extra))
        T = T[:, None]
        mix = lambda f: f[A] + T * (f[Bi] - f[A])
        nn = mix(nrm.astype(float))
        nn /= np.maximum(np.linalg.norm(nn, axis=1, keepdims=True), 1e-12)
        P = np.vstack([pos, mix(pos.astype(float)).astype(np.float32)])
        N = np.vstack([nrm, nn.astype(np.float32)])
        U = np.vstack([uv, mix(uv.astype(float)).astype(np.float32)])
    else:
        P, N, U = pos.copy(), nrm.copy(), uv.copy()
    I = np.vstack([idx[~drop], np.array(tris, int).reshape(-1, 3)])
    used = np.unique(I)
    to = np.full(len(P), -1)
    to[used] = np.arange(len(used))
    if not (np.array_equal(P[used].min(0), pos.min(0)) and np.array_equal(P[used].max(0), pos.max(0))):
        raise SystemExit('taillamp: the cut would change the body box every part is placed by')
    old_pins = body.node.get('extras', {}).get('nearPins') or []
    kept_pins = [int(to[i]) for i in old_pins if 0 <= i < n and to[i] >= 0]
    new_pins = [int(x) for x in to[np.arange(n, len(P))] if x >= 0]
    pins = np.array(sorted(set(kept_pins) | set(new_pins)), int)
    return P[used], N[used], U[used], to[I], pins, {
        'removed': int(drop.sum()),
        'added': len(tris),
        'cut_vertices': len(extra),
        'walls_behind': deeper,
    }


# --- GLB writing and Blender editing export ---------------------------------------------------------------------------

def repaint(body, lens_frames):
    """Clear outside's tail-lamp mask channel (B) and restore any paint texels beside the opening."""
    J, mat = body.J, body.mat
    mask = body.mask.copy()
    mask[..., 2] = 0
    out = {body.mask_view: encode(mask)}
    v = picture_view(J, mat, 'materialTexture')
    if v is None:
        return out, 0
    m = decode(view_bytes(J, body.B, v))
    info = mat['pbrMetallicRoughness']['baseColorTexture']
    col = decode(view_bytes(J, body.B, J['images'][J['textures'][info['index']]['source']]['bufferView']))
    h, w = m.shape[:2]
    pick = lambda im: im[((np.arange(h) + 0.5) * im.shape[0] / h).astype(int)][:, ((np.arange(w) + 0.5) * im.shape[1] / w).astype(int)]
    near = np.zeros((h, w), bool)
    for sign, frame, sheet, edge, *_ in lens_frames:
        q = frame.to(body.pos * [1, 1, sign])
        c = q[body.idx].mean(1)
        t = np.flatnonzero((np.abs(c[:, 2] - sheet(c[:, :2])) < 25) & (signed(edge, c[:, :2]) < 45) & (body.pos[body.idx].mean(1)[:, 2] * sign > 0))
        for uv in body.uv[body.idx[t]] * [w, h]:
            lo, hi = np.floor(uv.min(0)).astype(int) - 1, np.ceil(uv.max(0)).astype(int) + 1
            near[max(lo[1], 0):hi[1], max(lo[0], 0):hi[0]] = True
    c = pick(col)[..., :3].astype(float)
    paint = m[..., 0] > 200
    ref = np.median(c[paint], 0) if paint.any() else None
    if ref is None:
        return out, 0
    unit = lambda x: x / np.maximum(np.linalg.norm(x, axis=-1, keepdims=True), 1)
    like = (unit(c) @ unit(ref) > 0.965) & (c.max(-1) > 0.35 * ref.max())
    fix = near & like & ~paint
    m[fix] = np.median(m[paint], 0)
    out[v] = encode(m)
    return out, int(fix.sum())


def swatch_maps():
    h, w = ATLAS
    col = np.zeros((h, w, 3), np.uint8)
    mask = np.zeros((h, w, 4), np.uint8)
    mat = np.zeros((h, w, 4), np.uint8)
    uv = {}
    for i, (name, (rgb, msk, m)) in enumerate(SWATCHES.items()):
        y, x = i // COLS * CELL, i % COLS * CELL
        s = np.s_[y:y + CELL, x:x + CELL]
        col[s], mask[s], mat[s] = rgb, msk, m
        uv[name] = ((x + CELL / 2) / w, (y + CELL / 2) / h)
    return encode(col), encode(mask), encode(mat), uv


class Writer:
    def __init__(self, J, B):
        self.J, self.B = J, bytearray(B)

    def view(self, data, target=None):
        while len(self.B) % 4:
            self.B.append(0)
        v = {'buffer': 0, 'byteOffset': len(self.B), 'byteLength': len(data), **({'target': target} if target else {})}
        self.J['bufferViews'].append(v)
        self.B += data
        return len(self.J['bufferViews']) - 1

    def acc(self, a, ctype, typ, target, box=False):
        e = {'bufferView': self.view(a.tobytes(), target), 'componentType': ctype, 'count': len(a), 'type': typ}
        if box:
            e['min'], e['max'] = a.min(0).tolist(), a.max(0).tolist()
        self.J['accessors'].append(e)
        return len(self.J['accessors']) - 1

    def geometry(self, p, n, uv, idx):
        if not np.isfinite(p).all() or not np.isfinite(n).all():
            raise ValueError('taillamp: non-finite geometry attribute')
        at = {'POSITION': self.acc(p.astype('<f4'), 5126, 'VEC3', 34962, True), 'NORMAL': self.acc(n.astype('<f4'), 5126, 'VEC3', 34962)}
        if uv is not None:
            at['TEXCOORD_0'] = self.acc(uv.astype('<f4'), 5126, 'VEC2', 34962)
        return {'attributes': at, 'indices': self.acc(idx.astype('<u4').ravel(), 5125, 'SCALAR', 34963)}

    def texture(self, png, name):
        J = self.J
        J['images'].append({'bufferView': self.view(png), 'mimeType': 'image/png', 'name': name})
        J['textures'].append({'source': len(J['images']) - 1, **({'sampler': 0} if J.get('samplers') else {})})
        return {'index': len(J['textures']) - 1}

    def node(self, name, prim, material, extras=None):
        J = self.J
        J['materials'].append({'name': name, **material})
        prim['material'] = len(J['materials']) - 1
        J['meshes'].append({'name': name, 'primitives': [prim]})
        J['nodes'].append({'name': name, 'mesh': len(J['meshes']) - 1, **({'extras': extras} if extras else {})})
        J['scenes'][J.get('scene', 0)]['nodes'].append(len(J['nodes']) - 1)


def compact(J, replace):
    used = {a['bufferView'] for a in J['accessors'] if a} | {i['bufferView'] for i in J['images']}
    order = sorted(used)
    to = {v: i for i, v in enumerate(order)}
    views = J['bufferViews']
    J['bufferViews'] = [views[v] for v in order]
    for a in J['accessors']:
        a['bufferView'] = to[a['bufferView']]
    for i in J['images']:
        i['bufferView'] = to[i['bufferView']]
    return {to[k]: v for k, v in replace.items()}


def keep_blend(path, objects):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for name, swatch, p, tri in objects:
        me = bpy.data.meshes.new(name)
        me.from_pydata((p[:, [0, 2, 1]] * [1, -1, 1] / 1000).tolist(), [], tri.tolist())
        mat = bpy.data.materials.get(swatch) or bpy.data.materials.new(swatch)
        mat.use_nodes = True
        b = mat.node_tree.nodes['Principled BSDF']
        rgb, _, m = SWATCHES.get(swatch, ((210, 80, 80), (0, 0, 0, 0), (0, 12, 0, 255)))
        b.inputs['Base Color'].default_value = [*((np.array(rgb) / 255) ** 2.2), 1]
        b.inputs['Roughness'].default_value = m[1] / 255
        b.inputs['Metallic'].default_value = m[2] / 255
        if swatch == 'cover':
            b.inputs['Alpha'].default_value = 0.08
        me.materials.append(mat)
        o = bpy.data.objects.new(name, me)
        bpy.context.scene.collection.objects.link(o)
    bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(path), compress=True)


def passthrough(src_path, dst_path, opt, reason):
    if os.path.abspath(src_path) != os.path.abspath(dst_path):
        shutil.copyfile(src_path, dst_path)
    rep = {'present': False, 'reason': reason, 'triangles': {'lamp_tail': 0, 'cover': 0}}
    if 'report' in opt:
        with open(opt['report'], 'w') as f:
            json.dump(rep, f, indent=1)
    print('TAILLAMP', json.dumps(rep))


def selftest():
    """The shape rules on drawn lamps (no Blender): twin round lamps in a wide dark bezel, and a continuous bar that must stay one."""
    lens = resample(np.array([[0.0, 0.0], [420.0, 0.0], [420.0, 180.0], [0.0, 180.0]]), 240)
    lo = np.array([-30.0, -30.0])
    yy, xx = np.mgrid[0:240, 0:480] + 0.5 + np.array([lo[1], lo[0]])[:, None, None]
    field_rgb = np.full((240, 480, 3), (105.0, 6.0, 5.0))
    rings = field_rgb.copy()
    for cx in (115.0, 300.0):
        d = np.hypot(xx - cx, yy - 90.0)
        rings[d < 72] = (130, 8, 6)
        rings[(d >= 66) & (d < 76)] = (28, 2, 2)
    hollow = np.full((240, 480, 3), (20.0, 20.0, 20.0))
    for cx in (115.0, 300.0):
        d = np.hypot(xx - cx, yy - 90.0)
        hollow[d < 54] = (30, 30, 30)
        hollow[(d >= 54) & (d < 72)] = (220, 18, 12)
    bar = field_rgb.copy()
    bar[(yy > 75) & (yy < 105) & (xx > 20) & (xx < 400)] = (245, 20, 15)
    slats = field_rgb.copy()
    slats[(np.floor(yy / 28) % 2 == 0)] = (35, 3, 3)
    ok = True
    for name, rgb, kind in (('twin rings in a rectangular bezel', rings, 'twin_rings'),
                            ('hollow red LED rings with dark centres', hollow, 'twin_rings'),
                            ('one continuous LED bar', bar, 'blade'),
                            ('horizontal slats', slats, 'blade'), ('plain red lens', field_rgb, 'blade')):
        got = analyze_shape(lens, 1, (rgb, lo))
        good = got['kind'] == kind
        if kind == 'twin_rings' and good:
            good = all(abs(c[0] - cx) <= 6 and abs(c[1] - 90) <= 6 and 60 <= r <= 80 for (c, r), cx in zip(got['lobes'], (115.0, 300.0)))
        ok &= good
        print(('ok  ' if good else 'FAIL'), f'{name}: {got["kind"]}')
    old = analyze_shape(lens, 1)['kind']
    print(('ok  ' if old == 'blade' else 'FAIL'), f'outline alone cannot tell them apart: {old}')
    print('PASS' if ok and old == 'blade' else 'FAIL')
    sys.exit(0 if ok and old == 'blade' else 1)


def main(argv):
    if argv == ['--selftest']:
        return selftest()
    opt = {}
    pos = []
    it = iter(argv)
    for a in it:
        if a.startswith('--'):
            opt[a[2:]] = next(it)
        else:
            pos.append(a)
    if len(pos) != 3 or set(opt) - {'mask-from', 'design', 'report', 'blend'}:
        raise SystemExit(__doc__)

    D = json.loads(json.dumps(DESIGN))
    if 'design' in opt:
        with open(opt['design']) as f:
            for k, v in json.load(f).items():
                D[k].update(v) if isinstance(v, dict) and isinstance(D.get(k), dict) else D.__setitem__(k, v)

    with open(pos[1]) as f:
        manifest = json.load(f)
    length = float(manifest.get('car_length_mm') or os.environ.get('CAR_MM', 0))
    if not length > 0:
        raise SystemExit('taillamp: car_length_mm missing from manifest and CAR_MM not set')
    body = Body(pos[0], length)
    src = Body(opt['mask-from'], length) if 'mask-from' in opt else body

    wheels = manifest.get('wheels', {}).get('wheels')
    if wheels and wheels['front_right']['arch_centre_mm'][0] < wheels['rear_right']['arch_centre_mm'][0]:
        raise SystemExit('taillamp: the car faces -x; assemble it facing +x')
    if any(str(n.get('name', '')).startswith(('lamp_tail', 'pane_lamp_tail_')) for n in body.J['nodes']):
        raise SystemExit('taillamp: this car already has recessed tail lamps')
    if body.mask is None or src.mask is None:
        return passthrough(pos[0], pos[2], opt, 'no maskTexture on outside')
    if np.abs(body.raw.min(0) - src.raw.min(0)).max() * body.mm > 4 or np.abs(body.raw.max(0) - src.raw.max(0)).max() * body.mm > 4:
        raise SystemExit('taillamp: --mask-from is not this body in this box')

    out_vec, where = np.zeros(3), []
    for sign in (-1, 1):
        p = src.pos * [1, 1, sign]
        c = p[src.idx].mean(1)
        t = np.flatnonzero((c[:, 2] > 0) & (c[:, 0] < 0) & (src.texel(src.uv[src.idx].mean(1), 2) > 127))
        if not len(t):
            return passthrough(pos[0], pos[2], opt, 'no tail-lamp mask region on rear')
        f = np.cross(p[src.idx[t, 1]] - p[src.idx[t, 0]], p[src.idx[t, 2]] - p[src.idx[t, 0]]) * sign
        fn = src.nrm[src.idx[t]].mean(1) * [1, 1, sign]
        f = np.where(((f * fn).sum(1) < 0)[:, None], -f, f)
        out_vec += f.sum(0)
        where.append((p[src.idx[t]].reshape(-1, 3), np.linalg.norm(f, axis=1), c[t]))

    frame = Frame(sum((a[:, None] * c).sum(0) for _, a, c in where) / sum(a.sum() for _, a, _ in where), out_vec)
    ab = np.vstack([frame.to(p)[:, :2] for p, _, _ in where])
    lo, hi = ab.min(0) - 30, ab.max(0) + 30
    shape = np.ceil((hi - lo) / 1.0).astype(int)[::-1]
    grid = np.stack(np.meshgrid(np.arange(shape[1]), np.arange(shape[0])), -1).reshape(-1, 2) + lo + 0.5
    fields, sides, areas, pics = [], {}, [], []
    base = (src.mat.get('pbrMetallicRoughness') or {}).get('baseColorTexture')
    colour = None if base is None else decode(view_bytes(src.J, src.B, src.J['images'][src.J['textures'][base['index']]['source']]['bufferView']))
    for sign in (-1, 1):
        p, keep, tree = src.side(sign)
        w, t = cast(tree, frame, grid)
        on = t >= 0
        hit = frame.back(np.c_[grid[on], w[on]])
        tri = src.idx[keep[t[on]]]
        a, b, c = (p[tri[:, k]] for k in range(3))
        e1, e2, r = b - a, c - a, hit - a
        d11, d12, d22, d1, d2 = ((x * y).sum(1) for x, y in ((e1, e1), (e1, e2), (e2, e2), (r, e1), (r, e2)))
        det = np.maximum(d11 * d22 - d12 * d12, 1e-12)
        v, u = (d22 * d1 - d12 * d2) / det, (d11 * d2 - d12 * d1) / det
        uv = src.uv[tri[:, 0]] * (1 - v - u)[:, None] + src.uv[tri[:, 1]] * v[:, None] + src.uv[tri[:, 2]] * u[:, None]
        pic = np.zeros(len(grid), bool)
        pic[on] = src.texel(uv, 2) > 127
        if colour is not None:
            h, wd = colour.shape[:2]
            rgb = np.zeros((len(grid), 3))
            rgb[on] = colour[np.clip((uv[:, 1] % 1 * h).astype(int), 0, h - 1), np.clip((uv[:, 0] % 1 * wd).astype(int), 0, wd - 1), :3]
            pics.append(rgb.reshape(*shape, 3))
        region = clean_regions(pic.reshape(shape), D['min_component_mm2'])
        if region is None:
            return passthrough(pos[0], pos[2], opt, 'tail-lamp mask regions below minimum area')
        areas.append(int(region.sum()))
        fields.append(field(region, 1.0))
        sides[sign] = body.side(sign)

    f = blur((fields[0] + fields[1]) / 2, 3.0)
    raw_loops = contours(f)
    apart = np.abs(fields[0] - fields[1])[np.abs(f) < 1.5]
    cutouts = []
    for raw in raw_loops:
        line = raw + lo + 0.5
        line = resample(line, 240)
        if poly_area(line) < 0:
            line = line[::-1]
        for k in range(40):
            line += (0.5 if k % 2 == 0 else -0.52) * ((np.roll(line, 1, 0) + np.roll(line, -1, 0)) / 2 - line)
        if abs(poly_area(line)) < D['min_component_mm2'] * 0.8:
            continue
        lens = resample(line, D['ring'])
        edge = resample(line + outward(line) * D['gap_mm'], 200)
        cutouts.append((lens, edge, line))

    if not cutouts:
        return passthrough(pos[0], pos[2], opt, 'no closed tail-lamp contour extracted')

    picture = (sum(pics) / len(pics), lo) if pics else None
    shapes = [analyze_shape(lens, len(cutouts), picture) for lens, _, _ in cutouts]
    report = {
        'present': True,
        'mask_from': opt.get('mask-from', 'the car'),
        'outline': {
            'area_px': areas,
            'cutouts': len(cutouts),
            'archetypes': [s['kind'] for s in shapes],
            'sides_apart_mm_p95': round(float(np.percentile(apart, 95)), 1) if len(apart) else 0.0,
            'out': frame.M[2].round(3).tolist(),
        },
        'sides': {},
    }

    cuts, mods_by_side, covers_by_side, blend = [], {-1: [], 1: []}, {-1: [], 1: []}, []
    for sign in (-1, 1):
        side_name = 'left' if sign < 0 else 'right'
        _, _, tree = sides[sign]
        hit = lambda ab, tree=tree: cast(tree, frame, ab)[0]
        side_reports = []
        for idx_c, ((lens, edge, line), shape_info) in enumerate(zip(cutouts, shapes)):
            sheet = Cover(flush_sheet(tree, frame, lens, D['gap_mm']), lens)
            rim = resample(line + outward(line) * (D['gap_mm'] + 1), 160)
            flush = sheet(rim) - cast(tree, frame, rim)[0]
            flush = flush[np.isfinite(flush)]
            M, where = module(frame, sheet, hit, lens, shape_info, D)
            mods_by_side[sign].append(M)
            cuts.append((sign, frame, sheet, edge, 45.0, lens, M))

            lo_l, hi_l = lens.min(0), lens.max(0)
            min_span = min(float(hi_l[0] - lo_l[0]), float(hi_l[1] - lo_l[1]))
            g_step = min(24.0, max(8.0, min_span * 0.35))
            g_margin = min(11.0, max(4.0, min_span * 0.2))
            g = np.stack(np.meshgrid(np.arange(lo_l[0], hi_l[0], g_step), np.arange(lo_l[1], hi_l[1], g_step)), -1).reshape(-1, 2)
            g = g[-signed(lens, g) > g_margin]
            ab_cov = np.vstack([lens, g]) if len(g) else lens.copy()
            tri_cov = triangulate(ab_cov, len(lens))
            covers_by_side[sign].append((frame.back(np.c_[ab_cov, sheet(ab_cov) - 0.3]), sheet.normal(ab_cov) @ frame.M, tri_cov, len(lens)))

            leak_map = leaks(M, frame, sheet, lens)
            side_reports.append({
                **where,
                'sees_past_lamp': leak_map,
                'cover_calm_off_edge_mm': sheet.off,
                'cover_off_body_mm': {
                    'median': round(float(np.median(np.abs(flush))), 2) if len(flush) else 0.0,
                    'p95': round(float(np.percentile(np.abs(flush), 95)), 2) if len(flush) else 0.0,
                },
            })
        report['sides'][side_name] = side_reports if len(side_reports) > 1 else side_reports[0]

    max_leak = max(
        v
        for side_r in report['sides'].values()
        for item in (side_r if isinstance(side_r, list) else [side_r])
        for v in item['sees_past_lamp'].values()
    )
    if max_leak > D['leak']:
        raise SystemExit('taillamp: the inside of the body shows through the tail lamp: ' + json.dumps(report['sides']))

    P, N, U, I, pins, report['shell'] = open_shell(body, cuts)
    maps, report['texels_back_to_paint'] = repaint(body, cuts)
    W = Writer(body.J, body.B)
    old = body.prim
    keep = {k: v for k, v in old.items() if k not in ('attributes', 'indices')}
    for i in [*old['attributes'].values(), old['indices']]:
        body.J['accessors'][i] = None
    new = W.geometry(P, N, U, I)
    old.clear()
    old.update(keep, **new)
    body.node.setdefault('extras', {})['nearPins'] = pins.tolist()

    col, mask, mat, swatch_uv = swatch_maps()
    VP, VN, VU, VI, base, count = [], [], [], [], 0, {}

    def placed(p, n, tri, sign):
        p, n = p * [1, 1, sign], n * [1, 1, sign]
        f = np.cross(p[tri[:, 1]] - p[tri[:, 0]], p[tri[:, 2]] - p[tri[:, 0]])
        tri = np.where(((f * n[tri].sum(1)).sum(1) < 0)[:, None], tri[:, [0, 2, 1]], tri)
        return p, n, tri

    for sign in (-1, 1):
        side = 'left' if sign < 0 else 'right'
        for M in mods_by_side[sign]:
            for name, swatch, p, n, tri in M.parts:
                p, n, tri = placed(p, n, tri, sign)
                VP.append(p / body.mm + body.mid)
                VN.append(n)
                VU.append(np.tile(swatch_uv[swatch], (len(p), 1)))
                VI.append(tri + base)
                base += len(p)
                count[name] = count.get(name, 0) + len(tri)
                blend.append((f'{name}_{side}', swatch, p, tri))

    W.node(
        'lamp_tail',
        W.geometry(np.vstack(VP), np.vstack(VN), np.vstack(VU), np.vstack(VI)),
        {
            'pbrMetallicRoughness': {
                'baseColorTexture': W.texture(col, 'lamp_tail_colour'),
                'metallicFactor': 0.0,
                'roughnessFactor': 0.35,
            },
            'extras': {
                'maskTexture': W.texture(mask, 'lamp_tail_mask'),
                'materialTexture': W.texture(mat, 'lamp_tail_material'),
            },
        },
    )

    for sign in (-1, 1):
        side = 'left' if sign < 0 else 'right'
        CP, CN, CI, c_pins, c_base = [], [], [], [], 0
        for p, n, tri, ring_len in covers_by_side[sign]:
            p, n, tri = placed(p, n, tri, sign)
            blend.append((f'cover_tail_{side}', 'cover', p, tri))
            count['cover'] = count.get('cover', 0) + len(tri)
            CP.append(p / body.mm + body.mid)
            CN.append(n)
            CI.append(tri + c_base)
            c_pins.extend(range(c_base, c_base + ring_len))
            c_base += len(p)
        W.node(
            f'pane_lamp_tail_{side}',
            W.geometry(np.vstack(CP), np.vstack(CN), None, np.vstack(CI)),
            {
                'alphaMode': 'BLEND',
                'pbrMetallicRoughness': {
                    'baseColorFactor': D['cover_tint'],
                    'metallicFactor': 0.0,
                    'roughnessFactor': 0.05,
                },
            },
            {'nearPins': c_pins},
        )

    J = body.J
    alive = [i for i, a in enumerate(J['accessors']) if a]
    to = {v: i for i, v in enumerate(alive)}
    J['accessors'] = [J['accessors'][i] for i in alive]
    for m in J['meshes']:
        for p in m['primitives']:
            p['attributes'] = {k: to[v] for k, v in p['attributes'].items()}
            p['indices'] = to[p['indices']]
    replace = compact(J, maps)
    glbw.save(pos[2], J, bytes(W.B), replace)
    report['triangles'] = {**count, 'lamp_tail': int(sum(map(len, VI)))}
    if 'blend' in opt:
        keep_blend(opt['blend'], blend)
    if 'report' in opt:
        with open(opt['report'], 'w') as f:
            json.dump(report, f, indent=1)
    print('TAILLAMP', json.dumps(report))


if __name__ == '__main__':
    argv = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else sys.argv[1:]
    main(argv)
