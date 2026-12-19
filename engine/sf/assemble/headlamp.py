"""Recessed head lamps for an assembled car (#1856, #1970): opens the shell along the lens outline and fits a module behind it.

  blender -b -t 4 -P headlamp.py -- <car.glb> <car.json> <out.glb>
      [--mask-from <glb>] [--design <json>] [--report <json>] [--blend <file.blend>]

Reads the finished `car.glb` and writes the same car with
  outside          opened along the lens outline (+ 2 mm border pad aligned to #2007 distance maps). Every vertex that stays keeps
                   its position, normal and UV bit for bit, so the 16-bit normal bake, the colour, the glass and the tail lamps are
                   untouched; the cut edge is pinned (`nearPins`)
  lamp_head        one opaque part for both sides: gasket, stepped housing, LED guide, projector, side reflector. One texel a
                   material, so reduction cannot smear one into another (husk-pack.mjs `trimGuard`)
  lamp_head_lod    flush lens-wide emissive proxy folded into `lamp_head` from LOD1+ (husk-pack.mjs) so distant headlights stay lit
  pane_lamp_left   the clear covers, flush with the body (husk-read.mjs `lampCover`)
  pane_lamp_right
All other nodes are spliced through as bytes. A round trip through Blender would split their vertices, reorder the cabin's door
ranges and cut the normal map to 8 bits, so Blender only measures (ray casts), triangulates and keeps the editable copy.

The lens outline is the head lamp channel (G) of a mask map: the car's own, or `--mask-from` another GLB of the same body in the
same box. Both sides are read in one mirrored frame and averaged, so a ragged edge on one side does not become the lamp's shape.
Nothing here names a car: `DESIGN` is in millimetres and fractions of the outline, and `--design` overrides any of it.
"""
import json, os, struct, sys, tempfile, zlib
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree
from mathutils.geometry import delaunay_2d_cdt
import glbw

DESIGN = {
    'pad_mm': 2.0,             # lens border pad aligned with #2007 distance-field part maps
    'gap_mm': 3.0,             # the shut line between body and lens
    'cover_tint': [0.10, 0.11, 0.12, 0.04],
    # How deep the housing lies under the cover, by the distance in from the lens edge.
    'housing': [[5, 1.8], [9, 15], [21, 19], [33, 22], [37, 44], [50, 52], [64, 58]],
    'shelves': ['rim', 'step', 'step', 'wall', 'floor'],
    'guide': {'start': 0.24, 'end': 0.50, 'inset': 21.0, 'half_width': 8.5, 'tip': 2.0, 'top': 9.0, 'foot': 24.0},
    'projector': {'radius': 29.0, 'bezel': 38.0, 'clear': 13.0, 'at': None},
    'reflector': {'radius': 32.0, 'clear': 10.0, 'apart': 112.0, 'at': None},
    'setback': 90.0,           # how far behind the cover an optic may sit
    'leak': 0.004,             # sight lines through the cover that may miss the lamp
    'ring': 72,                # points round the outline
}
# name: sRGB colour, lamp mask (G), material (paint, roughness, metal, coat). No swatch is paint, so no respray reaches one. Only the
# parts that shine are lamp in the mask: the game makes lamp texels glossy dielectric and lights them by how pale they are.
SWATCHES = {
    'gasket': ((9, 10, 11), 0, (0, 168, 0, 20)),
    'rim': ((14, 15, 17), 0, (0, 95, 0, 60)),
    'step': ((40, 43, 48), 0, (0, 150, 60, 0)),
    'wall': ((26, 28, 32), 0, (0, 130, 60, 0)),
    'floor': ((11, 12, 14), 0, (0, 190, 0, 0)),
    'chrome': ((214, 218, 222), 0, (0, 34, 235, 60)),
    'barrel': ((24, 26, 29), 0, (0, 95, 90, 40)),
    'lens': ((88, 102, 116), 224, (0, 30, 0, 255)),
    'pupil': ((176, 190, 204), 240, (0, 30, 0, 255)),
    'guide': ((172, 180, 190), 240, (0, 60, 0, 210)),   # milky grey: pale enough to glow fully, dark enough that off does not look on
    'guide_side': ((128, 136, 146), 120, (0, 70, 0, 120)),
    'bowl': ((178, 184, 190), 176, (0, 46, 225, 60)),
    'bulb': ((60, 64, 70), 0, (0, 60, 200, 80)),
    'proxy': ((182, 190, 200), 244, (0, 30, 0, 255)),  # flush LOD1+ outer-lens emissive fallback (#2096)
}
CELL, COLS, ATLAS = 8, 8, (32, 64)   # texels a swatch, swatches a row, atlas height and width
CT = {5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}


# --- GLB and pictures -------------------------------------------------------------------------------------------------

def view_bytes(J, B, i):
    v = J['bufferViews'][i]; o = v.get('byteOffset', 0)
    return B[o:o + v['byteLength']]

def accessor(J, B, i):
    a = J['accessors'][i]; n = NC[a['type']]; o = a.get('byteOffset', 0)
    return np.frombuffer(view_bytes(J, B, a['bufferView']), CT[a['componentType']], a['count'] * n, o).reshape(a['count'], n)

def outside_of(J):
    node = next(n for n in J['nodes'] if n.get('name') == 'outside')
    prim = J['meshes'][node['mesh']]['primitives'][0]
    return node, prim, J['materials'][prim['material']]

def picture_view(J, mat, key):
    info = (mat.get('extras') or {}).get(key)
    return None if info is None else J['images'][J['textures'][info['index']]['source']]['bufferView']

def decode(png):
    """An 8-bit PNG as uint8 [H, W, 4], alpha not multiplied in."""
    with tempfile.NamedTemporaryFile(suffix='.png', delete=False) as f: f.write(png)
    try:
        im = bpy.data.images.load(f.name); im.colorspace_settings.name = 'Non-Color'; im.alpha_mode = 'CHANNEL_PACKED'
        w, h = im.size; a = np.empty(w * h * 4, np.float32); im.pixels.foreach_get(a); bpy.data.images.remove(im)
    finally: os.unlink(f.name)
    return np.round(a.reshape(h, w, 4)[::-1] * 255).astype(np.uint8)

def encode(a):
    h, w, c = a.shape; raw = b''.join(b'\0' + a[y].tobytes() for y in range(h))
    chunk = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d))
    return b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, {3: 2, 4: 6}[c], 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b'')

class Body:
    """An `outside` in millimetres from the middle of its box, with what a ray can read off it."""
    def __init__(self, path, length_mm):
        self.J, self.B = glbw.load(path); self.node, self.prim, self.mat = outside_of(self.J); at = self.prim['attributes']
        self.raw, self.nrm, self.uv = (accessor(self.J, self.B, at[k]) for k in ('POSITION', 'NORMAL', 'TEXCOORD_0'))
        self.idx = accessor(self.J, self.B, self.prim['indices']).reshape(-1, 3).astype(np.int64)
        lo, hi = self.raw.min(0).astype(float), self.raw.max(0).astype(float)
        self.mid, self.mm = (lo + hi) / 2, length_mm / (hi[0] - lo[0]); self.pos = (self.raw - self.mid) * self.mm
        v = picture_view(self.J, self.mat, 'maskTexture'); self.mask_view = v
        self.mask = None if v is None else decode(view_bytes(self.J, self.B, v))
        self.distance_edges = ((self.mat.get('extras') or {}).get('maskTexture') or {}).get('extras', {}).get('edges') == 'distance'

    def texel(self, uv, channel):
        h, w = self.mask.shape[:2]
        if not self.distance_edges:
            return self.mask[np.clip((uv[:, 1] % 1 * h).astype(int), 0, h - 1), np.clip((uv[:, 0] % 1 * w).astype(int), 0, w - 1), channel]
        x = (uv[:, 0] % 1) * w - 0.5; y = (uv[:, 1] % 1) * h - 0.5
        x0 = np.clip(np.floor(x).astype(int), 0, w - 1); x1 = np.clip(x0 + 1, 0, w - 1)
        y0 = np.clip(np.floor(y).astype(int), 0, h - 1); y1 = np.clip(y0 + 1, 0, h - 1)
        fx = np.clip(x - x0, 0.0, 1.0); fy = np.clip(y - y0, 0.0, 1.0)
        ch = self.mask[..., channel].astype(np.float32)
        return (1.0 - fy) * ((1.0 - fx) * ch[y0, x0] + fx * ch[y0, x1]) + fy * ((1.0 - fx) * ch[y1, x0] + fx * ch[y1, x1])

    def side(self, sign):
        """This half of the body mirrored so outboard is +z: (points, triangle ids, ray caster)."""
        p = self.pos * [1, 1, sign]; keep = np.flatnonzero(p[self.idx].mean(1)[:, 2] > 0); keep = keep[p[self.idx[keep]].mean(1)[:, 0] > 0]
        used, inv = np.unique(self.idx[keep], return_inverse=True)
        return p, keep, BVHTree.FromPolygons(p[used].tolist(), inv.reshape(-1, 3).tolist(), all_triangles=True)


# --- The lens outline -------------------------------------------------------------------------------------------------

class Frame:
    """Millimetres in the lamp's own view: a across (rearward and outboard), b up, w out of the lamp."""
    def __init__(self, origin, out):
        n = out / np.linalg.norm(out); a = np.array([-n[2], 0, n[0]]); a /= np.linalg.norm(a)
        b = np.array([0, 1, 0]) - n[1] * n; b /= np.linalg.norm(b); self.o, self.M = origin, np.array([a, b, n])
    def to(self, p): return (p - self.o) @ self.M.T
    def back(self, q): return q @ self.M + self.o

def cast(tree, frame, ab, top=150.0):
    """First surface under each (a, b) looking in along -w: its w (nan where nothing) and triangle."""
    o = frame.back(np.c_[ab, np.full(len(ab), top)]); d = Vector(-frame.M[2]); w = np.full(len(ab), np.nan); tri = np.full(len(ab), -1)
    for i, p in enumerate(o.tolist()):
        hit = tree.ray_cast(p, d, 400.0)
        if hit[0] is not None: w[i] = top - hit[3]; tri[i] = hit[2]
    return w, tri

def signed(poly, p):
    """Distance to a closed polygon, positive outside."""
    a, b = poly, np.roll(poly, -1, 0); e = b - a; out = np.empty(len(p))
    for i in range(0, len(p), 4096):
        q = p[i:i + 4096, None]; t = np.clip(((q - a) * e).sum(-1) / np.maximum((e * e).sum(-1), 1e-12), 0, 1)
        d = np.sqrt((((q - a) - t[..., None] * e) ** 2).sum(-1)).min(1)
        over = (a[:, 1] > q[..., 1]) != (b[:, 1] > q[..., 1])
        x = a[:, 0] + (q[..., 1] - a[:, 1]) * e[:, 0] / np.where(e[:, 1] == 0, 1e-12, e[:, 1])
        out[i:i + 4096] = np.where((over & (q[..., 0] < x)).sum(1) % 2 == 1, -d, d)
    return out

def blur(f, sigma):
    r = int(3 * sigma); k = np.exp(-0.5 * (np.arange(-r, r + 1) / sigma) ** 2); k /= k.sum()
    for ax in (0, 1): f = np.apply_along_axis(lambda v: np.convolve(np.pad(v, r, 'edge'), k, 'valid'), ax, f)
    return f

def biggest(on):
    """The largest connected piece of a picture, its holes filled."""
    def label(m):
        seen = np.zeros(m.shape, int); n = 0; sizes = [0]
        for s in zip(*np.nonzero(m)):
            if seen[s]: continue
            n += 1; seen[s] = n; stack = [s]; c = 0
            while stack:
                y, x = stack.pop(); c += 1
                for t in ((y - 1, x), (y + 1, x), (y, x - 1), (y, x + 1)):
                    if 0 <= t[0] < m.shape[0] and 0 <= t[1] < m.shape[1] and m[t] and not seen[t]: seen[t] = n; stack.append(t)
            sizes.append(c)
        return seen, sizes
    ids, sizes = label(on)
    if len(sizes) < 2: raise SystemExit('headlamp: the mask marks no head lamp in this view')
    out = ids == int(np.argmax(sizes)); gaps, _ = label(~np.pad(out, 1)); return out | (gaps[1:-1, 1:-1] != gaps[0, 0]) & ~out

def field(on, step):
    """Signed distance in mm of a picture's region, positive outside."""
    edge = np.zeros(on.shape, bool); edge[1:] |= on[1:] != on[:-1]; edge[:, 1:] |= on[:, 1:] != on[:, :-1]
    e = np.argwhere(edge).astype(np.float32); yx = np.indices(on.shape).reshape(2, -1).T.astype(np.float32); d = np.empty(len(yx), np.float32)
    for i in range(0, len(yx), 4096): d[i:i + 4096] = np.sqrt(((yx[i:i + 4096, None] - e) ** 2).sum(-1).min(1))
    return np.where(on, -1, 1) * d.reshape(on.shape) * step

def contour(f):
    """The longest closed line f = 0, as (column, row)."""
    links = {}
    for y, x in np.argwhere((np.minimum.reduce([f[:-1, :-1], f[1:, :-1], f[:-1, 1:], f[1:, 1:]]) < 0) & (np.maximum.reduce([f[:-1, :-1], f[1:, :-1], f[:-1, 1:], f[1:, 1:]]) >= 0)):
        ends = []
        for p, q in (((y, x), (y, x + 1)), ((y, x + 1), (y + 1, x + 1)), ((y + 1, x), (y + 1, x + 1)), ((y, x), (y + 1, x))):
            if (f[p] < 0) != (f[q] < 0): ends.append((p, q))
        for k in range(0, len(ends), 2): links.setdefault(ends[k], []).append(ends[k + 1]); links.setdefault(ends[k + 1], []).append(ends[k])
    best = []
    while links:
        at = next(iter(links)); line = [at]
        while True:
            nxt = next((n for n in links.get(at, []) if n in links and n != at), None); links.pop(at)
            if nxt is None or nxt not in links: break
            at = nxt; line.append(at)
        if len(line) > len(best): best = line
    t = lambda p, q: f[p] / (f[p] - f[q])
    return np.array([[p[1] + t(p, q) * (q[1] - p[1]), p[0] + t(p, q) * (q[0] - p[0])] for p, q in best])

def resample(line, n, closed=True):
    q = np.vstack([line, line[:1]]) if closed else line; s = np.r_[0, np.cumsum(np.linalg.norm(np.diff(q, axis=0), axis=1))]
    at = np.linspace(0, s[-1], n + 1)[:-1] if closed else np.linspace(0, s[-1], n)
    return np.c_[np.interp(at, s, q[:, 0]), np.interp(at, s, q[:, 1])]

def outward(line, closed=True):
    """Unit normals of a counter-clockwise line, pointing out."""
    t = np.roll(line, -1, 0) - np.roll(line, 1, 0) if closed else np.gradient(line, axis=0)
    return np.c_[t[:, 1], -t[:, 0]] / np.maximum(np.linalg.norm(t, axis=1, keepdims=True), 1e-9)


# --- The surface the cover lies on ------------------------------------------------------------------------------------

class Sheet:
    """A smooth w(a, b) through weighted samples (thin plate)."""
    def __init__(self, ab, w, weight, stiff=0.004):
        self.c, self.s = ab.mean(0), 100.0; self.p = (ab - self.c) / self.s; n = len(ab)
        A = np.zeros((n + 3, n + 3)); A[:n, :n] = self.kernel(self.p) + np.diag(stiff / weight); P = np.c_[np.ones(n), self.p]; A[:n, n:] = P; A[n:, :n] = P.T
        self.k = np.linalg.solve(A, np.r_[w, 0, 0, 0])
    def kernel(self, q):
        r2 = ((q[:, None] - self.p) ** 2).sum(-1); return 0.5 * r2 * np.log(np.maximum(r2, 1e-12))
    def __call__(self, ab):
        q = (ab - self.c) / self.s; return self.kernel(q) @ self.k[:-3] + np.c_[np.ones(len(q)), q] @ self.k[-3:]
    def normal(self, ab):
        da = (self(ab + [1, 0]) - self(ab - [1, 0])) / 2; db = (self(ab + [0, 1]) - self(ab - [0, 1])) / 2
        n = np.c_[-da, -db, np.ones(len(ab))]; return n / np.linalg.norm(n, axis=1, keepdims=True)

class Cover:
    """The clear cover: flush with the body at its edge, and inside it one calm cubic, since every light bar draws its line across it.
    Its normals are the cubic's alone; following the body's small lumps broke those lines into cracks."""
    def __init__(self, sheet, lens):
        self.sheet, self.lens, self.c = sheet, lens, lens.mean(0); g = np.stack(np.meshgrid(np.linspace(lens[:, 0].min(), lens[:, 0].max(), 40), np.linspace(lens[:, 1].min(), lens[:, 1].max(), 20)), -1).reshape(-1, 2)
        g = np.vstack([g[signed(lens, g) < 0], np.repeat(lens, 3, 0)]); self.k = np.linalg.lstsq(self.terms(g), sheet(g), rcond=None)[0]; off = np.abs(self.calm(lens) - sheet(lens)); self.off = [round(float(v), 1) for v in (np.median(off), off.max())]
    def terms(self, ab):
        x, y = ((ab - self.c) / 100).T; return np.stack([x ** i * y ** j for i in range(4) for j in range(4 - i)], 1)
    def calm(self, ab): return self.terms(ab) @ self.k
    def __call__(self, ab):
        near = np.exp(-np.maximum(-signed(self.lens, ab), 0) / 14); return self.calm(ab) + near * (self.sheet(ab) - self.calm(ab))
    def normal(self, ab):
        da = (self.calm(ab + [1, 0]) - self.calm(ab - [1, 0])) / 2; db = (self.calm(ab + [0, 1]) - self.calm(ab - [0, 1])) / 2
        n = np.c_[-da, -db, np.ones(len(ab))]; return n / np.linalg.norm(n, axis=1, keepdims=True)

def flush_sheet(body, tree, frame, lens, gap):
    """The cover's surface: the body round the lens carried across it, so a lump the generator left inside does not show."""
    lo, hi = lens.min(0) - 34, lens.max(0) + 34; g = np.stack(np.meshgrid(np.arange(lo[0], hi[0], 7), np.arange(lo[1], hi[1], 7)), -1).reshape(-1, 2)
    near = np.vstack([lens + outward(lens) * d for d in (gap + 1, gap + 5)]); g = np.vstack([near, g]); d = signed(lens, g); keep = (d > gap) & (d < 16) | (d < -8)
    g, d = g[keep], d[keep]; w, _ = cast(tree, frame, g); ok = np.isfinite(w); g, d, w = g[ok], d[ok], w[ok]
    weight = np.where(d < 0, 0.004, np.where(d < gap + 6, 1.0, 0.12))
    for _ in range(4):
        s = Sheet(g, w, weight); miss = np.abs(s(g) - w); weight = np.where(miss > np.where(d < 0, 14, 5), weight * 0.1, weight)
    return s


# --- Parts ------------------------------------------------------------------------------------------------------------

class Mesh:
    """Triangles collected by swatch, points in the mirrored body frame (mm)."""
    def __init__(self): self.parts = []
    def add(self, name, swatch, points, normals, tris):
        tris = np.asarray(tris, int); area = np.linalg.norm(np.cross(points[tris[:, 1]] - points[tris[:, 0]], points[tris[:, 2]] - points[tris[:, 0]]), axis=1)
        self.parts.append((name, swatch, points, normals / np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-9), tris[area > 1e-3]))

def strip(n, rings, closed=True):
    """Triangles of `rings` rows of n points."""
    m = n if closed else n - 1; i = np.arange(m); j = (i + 1) % n
    return np.vstack([np.r_[np.c_[r * n + i, r * n + j, (r + 1) * n + j], np.c_[r * n + i, (r + 1) * n + j, (r + 1) * n + i]] for r in range(rings - 1)])

def smooth_normals(p, tri, towards):
    """Area-weighted vertex normals, every face turned to `towards` first."""
    tri = tri.copy(); f = np.cross(p[tri[:, 1]] - p[tri[:, 0]], p[tri[:, 2]] - p[tri[:, 0]]); t = towards[tri].mean(1); bad = (f * t).sum(1) < 0
    tri[bad] = tri[bad][:, [0, 2, 1]]; f[bad] *= -1; n = np.zeros_like(p)
    for k in range(3): np.add.at(n, tri[:, k], f)
    return n, tri

def turned(mesh, name, swatch, centre, axis, profile, segments, hard=False):
    """A surface of revolution: `profile` rows of (along the axis, radius). `hard` shades every band on its own."""
    axis = axis / np.linalg.norm(axis); u = np.cross(axis, [0, 1, 0]); u /= np.linalg.norm(u); v = np.cross(u, axis); t = np.linspace(0, 2 * np.pi, segments, endpoint=False)
    ring = np.cos(t)[:, None] * u + np.sin(t)[:, None] * v; prof = np.asarray(profile, float)
    for part in (zip(prof[:-1], prof[1:]) if hard else (prof,)):
        part = np.array(part); d = np.gradient(part, axis=0); p = np.vstack([centre + x * axis + r * ring for x, r in part])
        n = np.vstack([ring * dx - axis * dr for dx, dr in d]); tri = strip(segments, len(part)); f = np.cross(p[tri[:, 1]] - p[tri[:, 0]], p[tri[:, 2]] - p[tri[:, 0]])
        flip = (f * n[tri].sum(1)).sum(1) < 0; tri[flip] = tri[flip][:, [0, 2, 1]]; mesh.add(name, swatch, p, n, tri)

def depth_of(profile, inside):
    p = np.array(profile, float); return np.interp(inside, p[:, 0], p[:, 1])

def axis_seat(frame, sheet, lens, ab, radius, clear, axis):
    """The point on `axis` under (a, b) where a disc of `radius` facing along it clears the cover by `clear` mm everywhere."""
    q = frame.back(np.array([[ab[0], ab[1], sheet(ab[None])[0] - clear]]))[0]; u = np.cross(axis, [0, 1, 0]); u /= np.linalg.norm(u); v = np.cross(u, axis)
    t = np.linspace(0, 2 * np.pi, 24, endpoint=False); rim = radius * (np.cos(t)[:, None] * u + np.sin(t)[:, None] * v)
    for _ in range(120):
        r = frame.to(q + rim); room = sheet(r[:, :2]) - r[:, 2]
        if room.min() >= clear: break
        q = q - 1.5 * axis
    return q

def module(frame, sheet, hit, lens, D):
    """One lamp's opaque parts in the mirrored body frame, and where its lamps point from."""
    M = Mesh(); n = len(lens); N = outward(lens); at = lambda ab, depth: frame.back(np.c_[ab, sheet(ab) - depth]); out = frame.M[2]
    # Gasket: tucked under the body's edge, down into the shut line, up to the cover and in under its rim.
    lip = lens + N * (D['gap_mm'] + 4); under = np.fmin(sheet(lip), hit(lip)) - 1.6
    rows = [frame.back(np.c_[lip, under]), at(lens + N * (D['gap_mm'] - 0.6), 6.0), at(lens + N * 0.3, 5.5), at(lens, 1.0), at(lens - N * 7.5, 3.2)]   # the lip overhangs the first shelf
    for r, (a, b) in enumerate(zip(rows[:-1], rows[1:])):
        p = np.vstack([a, b]); nn, tri = smooth_normals(p, strip(n, 2), np.tile(out, (2 * n, 1))); M.add('gasket', 'rim' if r == 3 else 'gasket', p, nn, tri)
    # Optics look straight ahead whatever the cover's sweep.
    ahead = np.array([1.0, 0, 0]); grid_lo, grid_hi = lens.min(0), lens.max(0); span = np.ptp(lens[:, 0]); g = np.stack(np.meshgrid(np.arange(grid_lo[0], grid_hi[0], 3), np.arange(grid_lo[1], grid_hi[1], 3)), -1).reshape(-1, 2); room = -signed(lens, g)
    def seat(spec, allowed, shell):
        place = lambda ab: (ab, axis_seat(frame, sheet, lens, ab, shell, spec['clear'], ahead))
        if spec['at'] is not None: return place(np.array([lens[:, 0].min() + spec['at'][0] * span, lens[:, 1].min() + spec['at'][1] * np.ptp(lens[:, 1])]))
        # The roomiest spot, or where the cover sweeps back too fast there for an optic to sit near it, the closest spot where it can.
        best = g[allowed][np.argmax(room[allowed])]; fits = g[allowed & (room >= min(shell, room[allowed].max()))]
        for ab in fits[np.argsort(np.linalg.norm(fits - best, axis=1), kind='stable')]:
            ab, c = place(ab)
            if np.linalg.norm(c - at(ab[None], 0)[0]) <= D['setback']: return ab, c
        return None, None
    P = D['projector']; pa, c = seat(P, np.ones(len(g), bool), P['bezel']);
    if pa is None: raise SystemExit(f"headlamp: no place for a projector within {D['setback']:.0f} mm of the cover; give it a smaller bezel or a deeper setback")
    r, b = P['radius'], P['bezel']
    R = D['reflector']; lateral = (c - at(g, 0))[:, 2]; far = (g[:, 0] < pa[0] - R['apart']) & (lateral > b + R['radius'] + 6); second = far.any() and (R['at'] is not None or room[far].max() > R['radius'] * 0.6); discs = [(c, b)]
    if second: rr = min(R['radius'], room[far].max() - 10) if R['at'] is None else R['radius']; ab2, c2 = seat(R, far, rr + 2); second = ab2 is not None
    if second: discs.append((c2, rr + 3))
    def floor_at(q):
        """How deep the housing lies: its profile, and never in front of a disc it holds."""
        deep = depth_of(D['housing'], -signed(lens, q))
        for centre, size in discs:
            w = ((centre - frame.back(np.c_[q, np.zeros(len(q))])) @ ahead) / (frame.M[2] @ ahead); across = np.linalg.norm(frame.back(np.c_[q, w]) - centre, axis=1)
            deep = deep + np.clip((size + 22 - across) / 15, 0, 1) * np.maximum(sheet(q) - w + 9 - deep, 0)
        return deep
    # Housing: shelves that follow the outline, each shaded on its own so their edges stay crisp, down to where the sides meet.
    flow = N.copy()
    for _ in range(12): flow = flow * 0.5 + (np.roll(flow, 1, 0) + np.roll(flow, -1, 0)) * 0.25; flow /= np.linalg.norm(flow, axis=1, keepdims=True)
    reach = np.full(n, 5.0); open_ = np.ones(n, bool)
    for t in np.arange(6.0, 120, 1.0):
        open_ &= -signed(lens, lens - flow * t) > reach - 0.35; reach[open_] = t
    for _ in range(3): reach = np.minimum(reach, (np.roll(reach, 1) + reach + np.roll(reach, -1)) / 3)
    levels = [h[0] for h in D['housing']] + [200.0]; ring = lambda level: lens - flow * np.minimum(reach, level)[:, None]
    for k, (a, b) in enumerate(zip(levels[:-1], levels[1:])):
        ab = np.vstack([ring(a), ring(b)]); low = floor_at(ab)
        if k == 0: low[:n] = depth_of(D['housing'], -signed(lens, ab[:n]))   # the first edge stays up under the gasket, even beside an optic
        p = at(ab, low); swatch = D['shelves'][min(k, len(D['shelves']) - 1)]
        nn, tri = smooth_normals(p, strip(n, 2), np.tile(out, (2 * n, 1))); M.add('housing', swatch, p, nn, tri)
    # Where the sides stop short of each other a skirt runs on down to a backing sheet, or the inside of the body shows between them.
    last = ring(levels[-1]); deep = max(D['housing'][-1][1], floor_at(last).max()) + 4; p = np.vstack([at(last, floor_at(last)), at(last, deep + 2)]); nn, tri = smooth_normals(p, strip(n, 2), np.tile(out, (2 * n, 1))); M.add('housing', 'floor', p, nn, tri)
    M.add('housing', 'floor', at(lens, deep), np.tile(out, (n, 1)), triangulate(lens, n))
    # LED guide: a C that follows the outline along the top, round the outboard end and back along the bottom.
    G = D['guide']; frac = (lens[:, 0] - lens[:, 0].min()) / span; mid = np.interp(lens[:, 0], *middle(lens)); top = lens[:, 1] > mid
    first = min(np.flatnonzero(top), key=lambda i: abs(frac[i] - G['start'])); last = min(np.flatnonzero(~top), key=lambda i: abs(frac[i] - G['end']))
    run = []; i = first
    while True:   # clockwise: along the top towards the outboard end
        run.append(i)
        if i == last or len(run) > n: break
        i = (i - 1) % n
    line = lens[run] - N[run] * G['inset']
    for _ in range(30): line[1:-1] = line[1:-1] * 0.5 + (line[:-2] + line[2:]) * 0.25
    line = resample(line, 46, closed=False); s = np.linspace(0, 1, 46); half = G['half_width'] * np.clip(G['tip'] / G['half_width'] + s * 2.6, 0, 1); side = outward(line, closed=False)
    L, R = line - side * half[:, None], line + side * half[:, None]; inner, outer = line - side * half[:, None] * 0.72, line + side * half[:, None] * 0.72
    rows = [at(L, G['foot']), at(L, G['top'] + 3), at(inner, G['top']), at(outer, G['top']), at(R, G['top'] + 3), at(R, G['foot'])]; m = len(line)
    across = frame.back(np.c_[side, np.zeros(m)]) - frame.o
    for a, b, name, t in ((0, 1, 'guide_side', -across), (4, 5, 'guide_side', across)):
        p = np.vstack([rows[a], rows[b]]); nn, tri = smooth_normals(p, strip(m, 2, False), np.vstack([t, t])); M.add('guide', name, p, nn, tri)
    p = np.vstack(rows[1:5]); nn, tri = smooth_normals(p, strip(m, 4, False), np.tile(out, (len(p), 1))); M.add('guide', 'guide', p, nn, tri)
    for e in (0, m - 1):
        p = np.array([rows[k][e] for k in range(6)]); t = p[1] - rows[1][1 if e == 0 else m - 2]; M.add('guide', 'guide_side', p, np.tile(t, (6, 1)), [[0, 1, 4], [0, 4, 5], [1, 2, 3], [1, 3, 4]])
    turned(M, 'projector', 'chrome', c, ahead, [(-7, r + 0.5), (-1, r + 2), (0, r + 4), (-1.5, b - 1.5), (-5, b)], 28)
    turned(M, 'projector', 'barrel', c, ahead, [(-5, b), (-46, b - 3)], 28, hard=True)
    dome = [(-7 + 13 * np.cos(t), r * np.sin(t) + 0.6) for t in np.radians([90, 66, 44, 26])]
    turned(M, 'projector', 'lens', c, ahead, dome, 28)
    x, e = dome[-1]; turned(M, 'projector', 'pupil', c, ahead, [(x, e), (x + 1.2, e * 0.5), (x + 1.6, 0.01)], 28)
    report = {'projector_mm': c.round(1).tolist(), 'projector_at': pa.round(1).tolist(), 'projector_setback_mm': round(float(np.linalg.norm(c - at(pa[None], 0)[0])), 1)}
    if second:
        bowl = [(-(26 * (1 - (k / rr) ** 2)), k) for k in np.linspace(0.01, rr, 5)]
        turned(M, 'reflector', 'bowl', c2, ahead, bowl, 24); turned(M, 'reflector', 'rim', c2, ahead, [(0, rr), (0.5, rr + 2.5), (-30, rr + 2.5)], 24, hard=True)
        turned(M, 'reflector', 'bulb', c2, ahead, [(-26, 7), (-11, 7), (-8, 5), (-7, 0.01)], 16, hard=True); report.update(reflector_mm=c2.round(1).tolist(), reflector_radius_mm=round(float(rr), 1))
        # A blade between the two bays, from the floor to just under the guide.
        x = (pa[0] - P['bezel'] + ab2[0] + rr) / 2 - 2; col = np.c_[np.full(400, x), np.linspace(grid_lo[1], grid_hi[1], 400)]; ok = -signed(lens, col) > 9
        if ok.any():
            y = np.linspace(col[ok][0, 1], col[ok][-1, 1], 10); lean = 8 * np.sin(np.linspace(0, np.pi, 10))
            rows = [at(np.c_[x + lean + dx, y], h) for dx, h in ((-3.5, 60), (-2.5, 13), (2.5, 13), (3.5, 60))]; across = frame.M[0]
            for k, t in ((0, -across), (1, out), (2, across)):
                p = np.vstack(rows[k:k + 2]); nn, tri = smooth_normals(p, strip(10, 2, False), np.tile(t, (20, 1))); M.add('blade', 'rim', p, nn, tri)
    return M, report

# Ways of looking in through a cover, in the mirrored body frame (None is square on to it).
VIEWS = {'ahead': (-1, -0.1, 0), 'square': None, 'side': (-0.3, -0.25, -1), 'above': (-0.7, -0.75, -0.25), 'below': (-0.9, 0.35, -0.3), 'inboard': (-0.95, -0.05, 0.3)}

def sight_lines(frame, sheet, lens):
    """Points 5 mm apart over the cover, and each view's direction."""
    g = np.stack(np.meshgrid(np.arange(lens[:, 0].min(), lens[:, 0].max(), 5), np.arange(lens[:, 1].min(), lens[:, 1].max(), 5)), -1).reshape(-1, 2); g = g[-signed(lens, g) > 1]
    return frame.back(np.c_[g, sheet(g)]), {k: (lambda d: d / np.linalg.norm(d))(np.array(-frame.M[2] if v is None else v, float)) for k, v in VIEWS.items()}

def lamp_tree(mesh):
    P, T, base = [], [], 0
    for _, _, p, _, tri in mesh.parts: P.append(p); T.append(tri + base); base += len(p)
    return BVHTree.FromPolygons(np.vstack(P).tolist(), np.vstack(T).tolist(), all_triangles=True)

def leaks(mesh, frame, sheet, lens):
    """Share of sight lines through the cover that get past the lamp, by view: each one shows the inside of the body. A line that
    skims under the curved cover and comes out of it again is no leak."""
    def past(p, d):
        q = frame.to(p + d * np.arange(2, 500, 2)[:, None]); under = sheet(q[:, :2]) - q[:, 2]; gone = np.flatnonzero((signed(lens, q[:, :2]) > 0) | (under < 0)); return not len(gone) or under[gone[0]] > 2
    tree = lamp_tree(mesh); start, views = sight_lines(frame, sheet, lens)
    return {name: round(sum(tree.ray_cast(Vector(p), Vector(d), 500.0)[0] is None and past(p, d) for p in start) / len(start), 4) for name, d in views.items()}

def in_front(points, tris, mesh, frame, sheet, lens):
    """Which body triangles a sight line meets inside the lens outline before it meets the lamp."""
    if not len(tris): return np.zeros(0, int)
    body, lamp = BVHTree.FromPolygons(points.tolist(), tris.tolist(), all_triangles=True), lamp_tree(mesh); start, views = sight_lines(frame, sheet, lens); seen = {}
    for d in views.values():
        v = Vector(d)
        for p in start:
            at, _, t, far = body.ray_cast(Vector(p - d * 2), v, 500.0)
            if at is None: continue
            stop = lamp.ray_cast(Vector(p - d * 2), v, 500.0)[3]
            if stop is None or far < stop - 0.5: seen.setdefault(t, np.array(at))
    ids = np.array(list(seen), int)
    return ids[signed(lens, frame.to(np.array(list(seen.values())))[:, :2]) < -1] if len(ids) else ids

def middle(lens):
    """The outline's mid height along a, as interpolation knots."""
    x = np.linspace(lens[:, 0].min() + 2, lens[:, 0].max() - 2, 60); a, b = lens, np.roll(lens, -1, 0); y = []
    for v in x:
        k = (a[:, 0] > v) != (b[:, 0] > v); t = (v - a[k, 0]) / (b[k, 0] - a[k, 0]); h = a[k, 1] + t * (b[k, 1] - a[k, 1]); y.append((h.min() + h.max()) / 2)
    return x, np.array(y)

def triangulate(pts, ring):
    """Triangles over `pts`, whose first `ring` points are the closed border."""
    e = [(i, (i + 1) % ring) for i in range(ring)]
    v, _, f, orig, _, _ = delaunay_2d_cdt([Vector(p) for p in pts.tolist()], e, [], 1, 1e-4)
    if len(v) != len(pts): raise SystemExit('headlamp: the lens outline crosses itself')
    back = [o[0] for o in orig]; return np.array([[back[i] for i in t] for t in f])


# --- Opening the shell ------------------------------------------------------------------------------------------------

def open_shell(body, cuts):
    """Clip the outside along each cut. Returns attributes (kept vertices untouched, then new ones on the cut), triangles and pins."""
    pos, nrm, uv, idx = body.raw, body.nrm, body.uv, body.idx; n = len(pos); drop = np.zeros(len(idx), bool); extra = []; tris = []; made = {}; removed = []; deeper = []
    for sign, frame, sheet, edge, reach, lens, mesh in cuts:
        q = frame.to(body.pos * [1, 1, sign]); lo, hi = edge.min(0) - 60, edge.max(0) + 60; c = (body.pos[idx] * [1, 1, sign]).mean(1)
        near = np.flatnonzero((c[:, 2] > 0) & (c[:, 0] > 0) & ((q[idx, 0] > lo[0]) & (q[idx, 0] < hi[0]) & (q[idx, 1] > lo[1]) & (q[idx, 1] < hi[1])).any(1))
        ids = np.unique(idx[near]); d = np.full(n, 1e3); d[ids] = signed(edge, q[ids, :2]); over = np.full(n, -1e3); over[ids] = q[ids, 2] - sheet(q[ids, :2])
        # The skin over the lamp, then whatever else of the body stands in front of it: a second wall reaches deeper than the skin.
        skin = ((q[idx[near], :2] > lo) & (q[idx[near], :2] < hi)).all((1, 2)) & (over[idx[near]] > -reach).all(1) & (over[idx[near]] < 25).all(1); rest, near = near[~skin], near[skin]; place = body.pos * [1, 1, sign]; behind = 0
        for _ in range(12):
            ids = in_front(place, idx[rest], mesh, frame, sheet, lens)
            if not len(ids): break
            near = np.r_[near, rest[ids]]; rest = np.delete(rest, ids); behind += len(ids)
        else: raise SystemExit('headlamp: the body still stands in front of the lamp after 12 rounds of opening it')
        deeper.append(behind)
        def split(a, b):
            key = (min(a, b), max(a, b));
            if key in made: return made[key]
            a, b = key; lo_t, hi_t = 0.0, 1.0; inside_a = d[a] < 0
            for _ in range(22):
                t = (lo_t + hi_t) / 2; s = signed(edge, (q[a, :2] + t * (q[b, :2] - q[a, :2]))[None])[0]
                if (s < 0) == inside_a: lo_t = t
                else: hi_t = t
            made[key] = n + len(extra); extra.append((a, b, t)); return made[key]
        for t in near:
            tri = idx[t]; on = d[tri] < 0
            if not on.any(): continue
            drop[t] = True; removed.append(t)
            if on.all(): continue
            k = int(np.flatnonzero(on)[0] if on.sum() == 1 else np.flatnonzero(~on)[0]); a, b, e = (int(tri[(k + i) % 3]) for i in range(3)); ab, ae = split(a, b), split(a, e)
            tris += [[ab, b, e], [ab, e, ae]] if on.sum() == 1 else [[a, ab, ae]]
    A, Bi, T = (np.array(x) for x in zip(*extra)); T = T[:, None]; mix = lambda f: f[A] + T * (f[Bi] - f[A]); nn = mix(nrm.astype(float)); nn /= np.linalg.norm(nn, axis=1, keepdims=True)
    P = np.vstack([pos, mix(pos.astype(float)).astype(np.float32)]); N = np.vstack([nrm, nn.astype(np.float32)]); U = np.vstack([uv, mix(uv.astype(float)).astype(np.float32)])
    I = np.vstack([idx[~drop], np.array(tris, int)]); used = np.unique(I); to = np.full(len(P), -1); to[used] = np.arange(len(used))
    if not (np.array_equal(P[used].min(0), pos.min(0)) and np.array_equal(P[used].max(0), pos.max(0))): raise SystemExit('headlamp: the cut would change the body box every part is placed by')
    old_pins = body.node.get('extras', {}).get('nearPins') or []
    kept_pins = [int(to[i]) for i in old_pins if 0 <= int(i) < n and to[int(i)] >= 0]
    new_pins = sorted(set(kept_pins) | set(to[np.arange(n, len(P))].tolist()))
    return P[used], N[used], U[used], to[I], np.array(new_pins, dtype=int), {'removed': int(drop.sum()), 'added': len(tris), 'cut_vertices': len(extra), 'walls_behind': deeper}


# --- Writing ----------------------------------------------------------------------------------------------------------

def _dist_to_false(mask, max_r=8):
    """Vectorised Euclidean distance in texels from True pixels to nearest False pixel, capped at max_r (pure NumPy)."""
    d = np.where(mask, float(max_r), 0.0).astype(np.float32)
    for _ in range(max_r):
        p = np.pad(d, 1, mode='edge')
        orth = np.minimum(np.minimum(p[:-2, 1:-1], p[2:, 1:-1]), np.minimum(p[1:-1, :-2], p[1:-1, 2:])) + 1.0
        diag = np.minimum(np.minimum(p[:-2, :-2], p[:-2, 2:]), np.minimum(p[2:, :-2], p[2:, 2:])) + 1.4142135
        d = np.minimum(d, np.minimum(orth, diag))
    return d


def repaint_distance_field(m, paint, fix, texel_mm=6.0):
    """Update a #2007 signed-distance material map strictly inside `fix` using physical mm / 32.0 (matching partmaps.py REACH_MM=16)."""
    if not fix.any(): return m
    out = m.copy()
    paint_region = (m[..., 0] > 127) | fix
    max_r = max(4, int(np.ceil(16.0 / max(float(texel_mm), 0.25))) + 1)
    signed_mm = (_dist_to_false(paint_region, max_r) - 0.5) * float(texel_mm)
    encoded_d = np.clip(np.round((0.5 + signed_mm / 32.0) * 255.0), 0, 255).astype(np.uint8)
    out[fix, 0] = np.maximum(out[fix, 0], encoded_d[fix])
    med = np.median(m[paint], 0).astype(np.uint8)
    out[fix, 1:] = med[1:]
    return out


def has_front_recessed_nodes(nodes):
    """True only when front recessed headlamp nodes are already present; rear `lamp_tail` / `pane_lamp_tail_*` may coexist."""
    for node in nodes:
        name = str(node.get('name', ''))
        if name in ('lamp_head', 'lamp_head_lod', 'pane_lamp_left', 'pane_lamp_right') or name.startswith('pane_lamp_head_'):
            return True
    return False


def repaint(body, lens_frames):
    """The outside's own maps after the cut: no head lamp is left in the mask, and where it had spilled onto the body beside the
    opening the skin is paint again wherever its colour says so, or a respray would leave a strip of the old colour."""
    J, mat = body.J, body.mat; mask = body.mask.copy(); spill = mask[..., 1] > 0; mask[..., 1] = 0; out = {body.mask_view: encode(mask)}
    v = picture_view(J, mat, 'materialTexture')
    if v is None: return out, 0
    m = decode(view_bytes(J, body.B, v)); info = mat['pbrMetallicRoughness']['baseColorTexture']; col = decode(view_bytes(J, body.B, J['images'][J['textures'][info['index']]['source']]['bufferView']))
    h, w = m.shape[:2]; pick = lambda im: im[((np.arange(h) + 0.5) * im.shape[0] / h).astype(int)][:, ((np.arange(w) + 0.5) * im.shape[1] / w).astype(int)]
    # Texels of surface beside an opening, by their place on the body: rasterise the triangles in reach.
    near = np.zeros((h, w), bool)
    for sign, frame, sheet, edge, *_ in lens_frames:
        q = frame.to(body.pos * [1, 1, sign]); c = q[body.idx].mean(1); t = np.flatnonzero((np.abs(c[:, 2] - sheet(c[:, :2])) < 25) & (signed(edge, c[:, :2]) < 45) & (body.pos[body.idx].mean(1)[:, 2] * sign > 0))
        for uv in body.uv[body.idx[t]] * [w, h]:
            lo, hi = np.floor(uv.min(0)).astype(int) - 1, np.ceil(uv.max(0)).astype(int) + 1; near[max(lo[1], 0):hi[1], max(lo[0], 0):hi[0]] = True
    c = pick(col)[..., :3].astype(float); paint = m[..., 0] > 200; ref = np.median(c[paint], 0) if paint.any() else None
    if ref is None: return out, 0
    unit = lambda x: x / np.maximum(np.linalg.norm(x, axis=-1, keepdims=True), 1); like = (unit(c) @ unit(ref) > 0.965) & (c.max(-1) > 0.35 * ref.max())
    if body.distance_edges:
        # Preserve #2007 signed distance semantics: recompute physical mm distance strictly inside `fix` so unrelated dark trim/glass is untouched.
        other_parts = np.maximum.reduce([pick(mask)[..., 0], pick(mask)[..., 2], pick(mask)[..., 3]])
        fix = near & like & (m[..., 0] < 240) & (other_parts < 64)
        if not fix.any(): return out, 0
        e_mm = np.linalg.norm(body.pos[body.idx[:, 1]] - body.pos[body.idx[:, 0]], axis=1)
        e_px = np.linalg.norm((body.uv[body.idx[:, 1]] - body.uv[body.idx[:, 0]]) * [w, h], axis=1)
        valid_e = e_px > 1e-4
        texel_mm = float(np.median(e_mm[valid_e] / e_px[valid_e])) if valid_e.any() else 6.0
        m = repaint_distance_field(m, paint, fix, texel_mm)
        out[v] = encode(m); return out, int(fix.sum())
    fix = near & like & ~paint; m[fix] = np.median(m[paint], 0); out[v] = encode(m); return out, int(fix.sum())

def swatch_maps():
    h, w = ATLAS; col, mask, mat = np.zeros((h, w, 3), np.uint8), np.zeros((h, w, 4), np.uint8), np.zeros((h, w, 4), np.uint8); uv = {}
    for i, (name, (rgb, lamp, m)) in enumerate(SWATCHES.items()):
        y, x = i // COLS * CELL, i % COLS * CELL; s = np.s_[y:y + CELL, x:x + CELL]; col[s], mask[s], mat[s] = rgb, (0, lamp, 0, 0), m; uv[name] = ((x + CELL / 2) / w, (y + CELL / 2) / h)
    return encode(col), encode(mask), encode(mat), uv

class Writer:
    def __init__(self, J, B): self.J, self.B, self.new = J, bytearray(B), {}
    def view(self, data, target=None):
        while len(self.B) % 4: self.B.append(0)
        v = {'buffer': 0, 'byteOffset': len(self.B), 'byteLength': len(data), **({'target': target} if target else {})}
        self.J['bufferViews'].append(v); self.B += data; return len(self.J['bufferViews']) - 1
    def acc(self, a, ctype, typ, target, box=False):
        e = {'bufferView': self.view(a.tobytes(), target), 'componentType': ctype, 'count': len(a), 'type': typ}
        if box: e['min'], e['max'] = a.min(0).tolist(), a.max(0).tolist()
        self.J['accessors'].append(e); return len(self.J['accessors']) - 1
    def geometry(self, p, n, uv, idx):
        at = {'POSITION': self.acc(p.astype('<f4'), 5126, 'VEC3', 34962, True), 'NORMAL': self.acc(n.astype('<f4'), 5126, 'VEC3', 34962)}
        if uv is not None: at['TEXCOORD_0'] = self.acc(uv.astype('<f4'), 5126, 'VEC2', 34962)
        return {'attributes': at, 'indices': self.acc(idx.astype('<u4').ravel(), 5125, 'SCALAR', 34963)}
    def texture(self, png, name):
        J = self.J; J['images'].append({'bufferView': self.view(png), 'mimeType': 'image/png', 'name': name}); J['textures'].append({'source': len(J['images']) - 1, **({'sampler': 0} if J.get('samplers') else {})})
        return {'index': len(J['textures']) - 1}
    def node(self, name, prim, material, extras=None):
        J = self.J; J['materials'].append({'name': name, **material}); prim['material'] = len(J['materials']) - 1; J['meshes'].append({'name': name, 'primitives': [prim]})
        J['nodes'].append({'name': name, 'mesh': len(J['meshes']) - 1, **({'extras': extras} if extras else {})}); J['scenes'][J.get('scene', 0)]['nodes'].append(len(J['nodes']) - 1)

def compact(J, B, replace):
    """Drop bufferViews nothing reads any more (the old shell)."""
    used = {a['bufferView'] for a in J['accessors'] if a} | {i['bufferView'] for i in J['images']}; order = sorted(used); to = {v: i for i, v in enumerate(order)}
    views = J['bufferViews']; J['bufferViews'] = [views[v] for v in order]
    for a in J['accessors']: a['bufferView'] = to[a['bufferView']]
    for i in J['images']: i['bufferView'] = to[i['bufferView']]
    return {to[k]: v for k, v in replace.items()}

def keep_blend(path, objects):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for name, swatch, p, tri in objects:
        me = bpy.data.meshes.new(name); me.from_pydata((p[:, [0, 2, 1]] * [1, -1, 1] / 1000).tolist(), [], tri.tolist()); mat = bpy.data.materials.get(swatch) or bpy.data.materials.new(swatch)
        mat.use_nodes = True; b = mat.node_tree.nodes['Principled BSDF']; rgb, _, m = SWATCHES.get(swatch, ((210, 225, 240), 0, (0, 12, 0, 255)))
        b.inputs['Base Color'].default_value = [*((np.array(rgb) / 255) ** 2.2), 1]; b.inputs['Roughness'].default_value = m[1] / 255; b.inputs['Metallic'].default_value = m[2] / 255
        if swatch == 'cover': b.inputs['Alpha'].default_value = 0.08
        me.materials.append(mat); o = bpy.data.objects.new(name, me); bpy.context.scene.collection.objects.link(o)
    bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(path), compress=True)


def main(argv):
    opt = {}; pos = []; it = iter(argv)
    for a in it:
        if a.startswith('--'): opt[a[2:]] = next(it)
        else: pos.append(a)
    if len(pos) != 3 or set(opt) - {'mask-from', 'design', 'report', 'blend'}: raise SystemExit(__doc__)
    D = json.loads(json.dumps(DESIGN))
    if 'design' in opt:
        for k, v in json.load(open(opt['design'])).items(): D[k].update(v) if isinstance(v, dict) else D.__setitem__(k, v)
    manifest = json.load(open(pos[1])); length = float(manifest['car_length_mm']); body = Body(pos[0], length); src = Body(opt['mask-from'], length) if 'mask-from' in opt else body
    wheels = manifest['wheels']['wheels']
    if wheels['front_right']['arch_centre_mm'][0] < wheels['rear_right']['arch_centre_mm'][0]: raise SystemExit('headlamp: the car faces -x; assemble it facing +x')
    if body.mask is None or src.mask is None: raise SystemExit('headlamp: no mask map to read the head lamps from')
    if has_front_recessed_nodes(body.J['nodes']): raise SystemExit('headlamp: this car already has recessed head lamps')
    if np.abs(body.raw.min(0) - src.raw.min(0)).max() * body.mm > 4 or np.abs(body.raw.max(0) - src.raw.max(0)).max() * body.mm > 4: raise SystemExit('headlamp: --mask-from is not this body in this box')
    # One frame for both sides, from the marked lens.
    out, where = np.zeros(3), []
    for sign in (-1, 1):
        p = src.pos * [1, 1, sign]; c = p[src.idx].mean(1); t = np.flatnonzero((c[:, 2] > 0) & (c[:, 0] > 0) & (src.texel(src.uv[src.idx].mean(1), 1) > 127))
        if not len(t): raise SystemExit('headlamp: the mask marks no head lamp on one side')
        f = np.cross(p[src.idx[t, 1]] - p[src.idx[t, 0]], p[src.idx[t, 2]] - p[src.idx[t, 0]]) * sign; out += f.sum(0); where.append((p[src.idx[t]].reshape(-1, 3), np.linalg.norm(f, axis=1), c[t]))
    frame = Frame(sum((a[:, None] * c).sum(0) for _, a, c in where) / sum(a.sum() for _, a, _ in where), out)
    ab = np.vstack([frame.to(p)[:, :2] for p, _, _ in where]); lo, hi = ab.min(0) - 30, ab.max(0) + 30; shape = np.ceil((hi - lo) / 1.0).astype(int)[::-1]
    grid = np.stack(np.meshgrid(np.arange(shape[1]), np.arange(shape[0])), -1).reshape(-1, 2) + lo + 0.5; fields, sides, areas = [], {}, []
    for sign in (-1, 1):
        p, keep, tree = src.side(sign); w, t = cast(tree, frame, grid); on = t >= 0; hit = frame.back(np.c_[grid[on], w[on]]); tri = src.idx[keep[t[on]]]; a, b, c = (p[tri[:, k]] for k in range(3))
        e1, e2, r = b - a, c - a, hit - a; d11, d12, d22, d1, d2 = ((x * y).sum(1) for x, y in ((e1, e1), (e1, e2), (e2, e2), (r, e1), (r, e2))); det = np.maximum(d11 * d22 - d12 * d12, 1e-12)
        v, u = (d22 * d1 - d12 * d2) / det, (d11 * d2 - d12 * d1) / det; uv = src.uv[tri[:, 0]] * (1 - v - u)[:, None] + src.uv[tri[:, 1]] * v[:, None] + src.uv[tri[:, 2]] * u[:, None]
        sampled = src.texel(uv, 1); pic = np.zeros(len(grid), bool); pic[on] = sampled > (127.5 if src.distance_edges else 127)
        region = biggest(pic.reshape(shape)); areas.append(int(region.sum())); df = field(region, 1.0)
        if src.distance_edges:
            # Blend #2007's sub-texel signed distance (16 mm reach) directly into the 1 mm field near the zero crossing.
            raw_d = np.full(len(grid), np.nan, np.float32); raw_d[on] = (0.5 - sampled / 255.0) * 32.0; raw_d = raw_d.reshape(shape)
            band = np.isfinite(raw_d) & (np.abs(df) < 12.0) & (np.abs(raw_d) < 14.0)
            df = np.where(band, raw_d, df)
        fields.append(df); sides[sign] = body.side(sign)
    f = blur((fields[0] + fields[1]) / 2, 1.5 if src.distance_edges else 4.0); line = contour(f) + lo + 0.5; apart = np.abs(fields[0] - fields[1])[np.abs(f) < 1.5]
    line = resample(line, 400); line = line if ((line * np.roll(line, -1, 0)[:, ::-1]) @ [1, -1]).sum() > 0 else line[::-1]
    for k in range(60): line += (0.5 if k % 2 == 0 else -0.52) * ((np.roll(line, 1, 0) + np.roll(line, -1, 0)) / 2 - line)
    pad = float(D.get('pad_mm', 2.0))
    if pad > 0.0: line = resample(line + outward(line) * pad, 400)
    lens = resample(line, D['ring']); edge = resample(line + outward(line) * D['gap_mm'], 240)
    cuts, mods, report = [], {}, {'mask_from': opt.get('mask-from', 'the car'), 'outline': {'area_px': areas, 'sides_apart_mm_p95': round(float(np.percentile(apart, 95)), 1), 'size_mm': np.ptp(lens, axis=0).round(1).tolist(), 'out': frame.M[2].round(3).tolist(), 'pad_mm': pad, 'distance_edges': bool(src.distance_edges)}, 'sides': {}}
    covers, blend = {}, []
    for sign in (-1, 1):
        _, _, tree = sides[sign]; sheet = Cover(flush_sheet(body, tree, frame, lens, D['gap_mm']), lens); rim = resample(line + outward(line) * (D['gap_mm'] + 1), 240); flush = sheet(rim) - cast(tree, frame, rim)[0]; flush = flush[np.isfinite(flush)]
        hit = lambda ab, tree=tree: cast(tree, frame, ab)[0]; M, where = module(frame, sheet, hit, lens, D); mods[sign] = M; cuts.append((sign, frame, sheet, edge, 45.0, lens, M))
        g = np.stack(np.meshgrid(np.arange(lens[:, 0].min(), lens[:, 0].max(), 26), np.arange(lens[:, 1].min(), lens[:, 1].max(), 26)), -1).reshape(-1, 2); g = g[-signed(lens, g) > 11]
        ab = np.vstack([lens, g]); tri = triangulate(ab, len(lens)); covers[sign] = (frame.back(np.c_[ab, sheet(ab) - 0.3]), sheet.normal(ab) @ frame.M, tri)
        report['sides']['left' if sign < 0 else 'right'] = {**where, 'sees_past_lamp': leaks(M, frame, sheet, lens), 'cover_calm_off_edge_mm': sheet.off, 'cover_off_body_mm': {'median': round(float(np.median(np.abs(flush))), 2), 'p95': round(float(np.percentile(np.abs(flush), 95)), 2)}}
    if max(v for r in report['sides'].values() for v in r['sees_past_lamp'].values()) > D['leak']: raise SystemExit('headlamp: the inside of the body shows through the lamp: ' + json.dumps({k: r['sees_past_lamp'] for k, r in report['sides'].items()}))
    P, N, U, I, pins, report['shell'] = open_shell(body, cuts); maps, report['texels_back_to_paint'] = repaint(body, cuts)
    W = Writer(body.J, body.B); old = body.prim; keep = {k: v for k, v in old.items() if k not in ('attributes', 'indices')}
    for i in [*old['attributes'].values(), old['indices']]: body.J['accessors'][i] = None
    new = W.geometry(P, N, U, I); old.clear(); old.update(keep, **new); body.node.setdefault('extras', {})['nearPins'] = pins.tolist()
    col, mask, mat, swatch_uv = swatch_maps(); VP, VN, VU, VI, base, count = [], [], [], [], 0, {}
    def placed(p, n, tri, sign):
        p, n = p * [1, 1, sign], n * [1, 1, sign]; f = np.cross(p[tri[:, 1]] - p[tri[:, 0]], p[tri[:, 2]] - p[tri[:, 0]]); tri = np.where(((f * n[tri].sum(1)).sum(1) < 0)[:, None], tri[:, [0, 2, 1]], tri); return p, n, tri
    for sign in (-1, 1):
        for name, swatch, p, n, tri in mods[sign].parts:
            p, n, tri = placed(p, n, tri, sign); VP.append(p / body.mm + body.mid); VN.append(n); VU.append(np.tile(swatch_uv[swatch], (len(p), 1))); VI.append(tri + base); base += len(p); count[name] = count.get(name, 0) + len(tri)
            blend.append((f"{name}_{'left' if sign < 0 else 'right'}", swatch, p, tri))
    lamp_mat = {'pbrMetallicRoughness': {'baseColorTexture': W.texture(col, 'lamp_head_colour'), 'metallicFactor': 0.0, 'roughnessFactor': 0.35}, 'extras': {'maskTexture': W.texture(mask, 'lamp_head_mask'), 'materialTexture': W.texture(mat, 'lamp_head_material')}}
    W.node('lamp_head', W.geometry(np.vstack(VP), np.vstack(VN), np.vstack(VU), np.vstack(VI)), lamp_mat)
    LP, LN, LU, LI, lbase = [], [], [], [], 0
    for sign in (-1, 1):
        side = 'left' if sign < 0 else 'right'; p, n, tri = placed(*covers[sign], sign); blend.append((f'cover_{side}', 'cover', p, tri)); count['cover'] = count.get('cover', 0) + len(tri)
        W.node(f'pane_lamp_{side}', W.geometry(p / body.mm + body.mid, n, None, tri), {'alphaMode': 'BLEND', 'pbrMetallicRoughness': {'baseColorFactor': D['cover_tint'], 'metallicFactor': 0.0, 'roughnessFactor': 0.05}}, {'nearPins': list(range(len(lens)))})
        LP.append(p / body.mm + body.mid); LN.append(n); LU.append(np.tile(swatch_uv['proxy'], (len(p), 1))); LI.append(tri + lbase); lbase += len(p)
    # Flush lens-wide emissive proxy folded into `lamp_head` at LOD1+ so distant headlights stay bright (> 10 m, #2096).
    W.node('lamp_head_lod', W.geometry(np.vstack(LP), np.vstack(LN), np.vstack(LU), np.vstack(LI)), lamp_mat, {'lodFallbackFor': 'lamp_head', 'minLevel': 1})
    J = body.J; alive = [i for i, a in enumerate(J['accessors']) if a]; to = {v: i for i, v in enumerate(alive)}; J['accessors'] = [J['accessors'][i] for i in alive]
    for m in J['meshes']:
        for p in m['primitives']: p['attributes'] = {k: to[v] for k, v in p['attributes'].items()}; p['indices'] = to[p['indices']]
    replace = compact(J, W.B, maps); glbw.save(pos[2], J, bytes(W.B), replace); report['triangles'] = {**count, 'lamp_head': int(sum(map(len, VI))), 'lamp_head_lod': int(sum(map(len, LI)))}
    if 'blend' in opt: keep_blend(opt['blend'], blend)
    if 'report' in opt: json.dump(report, open(opt['report'], 'w'), indent=1)
    print('HEADLAMP', json.dumps(report))


if __name__ == '__main__': main(sys.argv[sys.argv.index('--') + 1:])
