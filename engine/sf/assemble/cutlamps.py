#!/usr/bin/env python3
# cutlamps.py <body.glb> <views-with-lamps> <views-lamps-black> <out-folder> --length-mm L   (#960; the assembler imports it only as a library for glassmask.py and panegate.py)
# Cuts each lamp out of a generated body as its own lens part and builds a recess (housing) behind it. No model, no network.
#  stage A (LAMP-SPECIFIC, function lamp_seeds_in_views): lamp masks per view = pixels that differ between the two view sets
#          and are flat black in the lamps-black set; named by position. Everything after this is generic: it takes
#          {part name: {view: mask}} and cuts any named region out of any textured model as its own part with a recess.
#  stage B register: each view to the mesh by silhouette (start guess), then per part a local shift+scale match of the view
#          against an ortho render of the mesh's own texture (normalised correlation); mask carried onto visible vertices.
#  stage C chart: one ortho chart per part along its mean normal (0.5-1 mm/px); boundary snapped to the texture's own
#          lens/body colour change inside a band round the seed; smoothed level set F.
#  stage D cut: body triangles split along F = 0 (new vertices on the curve); boundary loop chained; wobble measured.
#  stage E lens: chart grid clipped at F_ext (4 mm skirt), heights on the body, skirt sunk 1.5 mm; texture = chart colours.
#  stage F housing: walls from the exact cut loop along -n, back = lens field pushed in by depth = clamp(0.3*sqrt(area), 30, 100) mm.
#  stage G write lamps.glb, body.glb (lamp faces removed, split faces added, colour texture bytes copied), lamps.json.
import sys, os, json, time, struct, io
import numpy as np
from PIL import Image
from scipy import ndimage as ndi, optimize
from scipy.cluster.vq import kmeans2
from scipy.spatial import cKDTree
import open3d as o3d
Image.MAX_IMAGE_PIXELS = None

SKIRT_MM, SINK_MM, BAND_MM, SMOOTH_MM, INSET_MM = 4.0, 1.5, 10.0, 2.0, 1.2
def DEPTH_RULE(area_mm2): return float(np.clip(0.3 * np.sqrt(area_mm2), 30.0, 100.0))
VIEWS = {  # toward-camera t, image-right r (mesh axes: x forward, y up, z right)
    'front': (np.array([1., 0, 0]), np.array([0, 0, -1.])), 'rear': (np.array([-1., 0, 0]), np.array([0, 0, 1.])),
    'left': (np.array([0, 0, -1.]), np.array([-1., 0, 0])), 'right': (np.array([0, 0, 1.]), np.array([1., 0, 0]))}
UP = np.array([0, 1., 0]); FAR = 8000.0
CT = {5120: np.int8, 5121: np.uint8, 5122: np.int16, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}
NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}

# ---------------- io
def read_glb(path):
    b = open(path, 'rb').read(); off = 12; J = B = None
    while off < len(b):
        ln, ty = struct.unpack_from('<II', b, off)
        if ty == 0x4E4F534A: J = json.loads(b[off + 8:off + 8 + ln])
        elif ty == 0x004E4942: B = b[off + 8:off + 8 + ln]
        off += 8 + ln
    def acc(i):
        a = J['accessors'][i]; v = J['bufferViews'][a['bufferView']]; o = v.get('byteOffset', 0) + a.get('byteOffset', 0)
        return np.frombuffer(B, CT[a['componentType']], count=a['count'] * NC[a['type']], offset=o).reshape(a['count'], NC[a['type']])
    out = []
    for node in J['nodes']:
        if 'mesh' not in node: continue
        for p in J['meshes'][node['mesh']]['primitives']:
            r = dict(name=node.get('name', ''), pos=acc(p['attributes']['POSITION']).astype(np.float64), idx=acc(p['indices']).reshape(-1, 3).astype(np.int64))
            if 'NORMAL' in p['attributes']: r['nrm'] = acc(p['attributes']['NORMAL']).astype(np.float64)
            if 'TEXCOORD_0' in p['attributes']: r['uv'] = acc(p['attributes']['TEXCOORD_0']).astype(np.float64)
            mat = J['materials'][p['material']] if 'material' in p else {}
            t = mat.get('pbrMetallicRoughness', {}).get('baseColorTexture')
            if t is not None:
                im = J['images'][J['textures'][t['index']]['source']]; v = J['bufferViews'][im['bufferView']]; o = v.get('byteOffset', 0)
                r['img_bytes'] = B[o:o + v['byteLength']]; r['img_mime'] = im.get('mimeType', 'image/png')
            r['emissive'] = mat.get('emissiveFactor'); r['colour'] = mat.get('pbrMetallicRoughness', {}).get('baseColorFactor')
            out.append(r)
    return out

def write_glb(path, parts, generator='cutlamps.py #960'):
    """parts: list of dict(name, pos f32 (n,3), nrm, uv or None, idx (m,3), img_bytes|img_rgb|None, colour, rough, double)."""
    nodes, meshes, mats, texs, imgs, acc, views = [], [], [], [], [], [], []; blob = bytearray()
    def add(arr, target=None):
        arr = np.ascontiguousarray(arr); off = len(blob); blob.extend(arr.tobytes() if not isinstance(arr, (bytes, bytearray)) else arr)
        while len(blob) % 4: blob.append(0)
        v = dict(buffer=0, byteOffset=off, byteLength=arr.nbytes)
        if target: v['target'] = target
        views.append(v); return len(views) - 1
    for p in parts:
        P = p['pos'].astype(np.float32); a0 = len(acc); attrs = dict(POSITION=a0, NORMAL=a0 + 1)
        acc.append(dict(bufferView=add(P, 34962), componentType=5126, count=len(P), type='VEC3', min=P.min(0).tolist(), max=P.max(0).tolist()))
        acc.append(dict(bufferView=add(p['nrm'].astype(np.float32), 34962), componentType=5126, count=len(P), type='VEC3'))
        if p.get('uv') is not None:
            attrs['TEXCOORD_0'] = len(acc); acc.append(dict(bufferView=add(p['uv'].astype(np.float32), 34962), componentType=5126, count=len(P), type='VEC2'))
        ia = len(acc); acc.append(dict(bufferView=add(p['idx'].astype(np.uint32).ravel(), 34963), componentType=5125, count=int(p['idx'].size), type='SCALAR'))
        pbr = dict(baseColorFactor=list(p.get('colour', [1, 1, 1, 1])), metallicFactor=0.0, roughnessFactor=p.get('rough', 0.5))
        ib = p.get('img_bytes')
        if ib is None and p.get('img_rgb') is not None:
            bb = io.BytesIO(); Image.fromarray(p['img_rgb']).save(bb, 'PNG'); ib = bb.getvalue()
        if ib is not None:
            imgs.append(dict(bufferView=add(np.frombuffer(ib, np.uint8)), mimeType=p.get('img_mime', 'image/png')))
            texs.append(dict(source=len(imgs) - 1, sampler=0)); pbr['baseColorTexture'] = dict(index=len(texs) - 1)
        m = dict(name='mat_' + p['name'], pbrMetallicRoughness=pbr, doubleSided=bool(p.get('double', False)))
        if p.get('emissive'): m['emissiveFactor'] = p['emissive']
        mats.append(m)
        meshes.append(dict(name=p['name'], primitives=[dict(attributes=attrs, indices=ia, material=len(mats) - 1)]))
        nodes.append(dict(name=p['name'], mesh=len(meshes) - 1))
    J = dict(asset=dict(version='2.0', generator=generator), scene=0, scenes=[dict(nodes=list(range(len(nodes))))], nodes=nodes, meshes=meshes,
             materials=mats, accessors=acc, bufferViews=views, buffers=[dict(byteLength=len(blob))])
    if texs: J.update(textures=texs, images=imgs, samplers=[{}])
    js = json.dumps(J).encode(); js += b' ' * ((4 - len(js) % 4) % 4)
    with open(path, 'wb') as f:
        f.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(blob)))
        f.write(struct.pack('<II', len(js), 0x4E4F534A)); f.write(js); f.write(struct.pack('<II', len(blob), 0x004E4942)); f.write(bytes(blob))

def load_rgb(p): return np.asarray(Image.open(p).convert('RGB')).astype(np.float32) / 255.0
def luma(a): return a @ np.array([0.299, 0.587, 0.114], np.float32)

# ---------------- stage A: LAMP-SPECIFIC (the only place that knows about lamps and the two view sets)
def lamp_seeds_in_views(vdir_with, vdir_black):
    """Returns ({part: {view: mask}}, report). Pair aligned by integer shift; lamp = differs from the black set by more than
    4x the pair's noise and is flat black (luma < 0.2) there. Names by position: end views pair by mirror column, upper pair
    head/tail, next fog/rear_fog, a centre-crossing piece strip; side-view pieces keep a provisional name and join a part in 3D."""
    seeds, rep = {}, {}
    for v in VIEWS:
        a, b = load_rgb(f'{vdir_with}/{v}.png'), load_rgb(f'{vdir_black}/{v}.png')
        ga = np.hypot(*np.gradient(ndi.gaussian_filter(luma(a), 1.0))); edge = ga > np.percentile(ga, 90)   # align on edges, not flat background
        best = None
        for dy in range(-4, 5):
            for dx in range(-4, 5):
                r = float(np.mean(np.abs(a - np.roll(b, (dy, dx), (0, 1))).max(-1)[edge]))
                if best is None or r < best[0]: best = (r, dx, dy)
        b = np.roll(b, (best[2], best[1]), (0, 1)); d = np.abs(a - b).max(-1)
        body = (luma(b) > 0.2); noise = float(np.percentile(d[body], 90)); thr = max(0.08, 4 * noise)
        seedm = ndi.binary_opening((d > thr) & (luma(b) < 0.2), iterations=1)
        # the painted lamp is flat black where the lamps-in view is not: grow each seed (<= 8 px) over pixels that are flat
        # black in the lamps-black view and either differ from it or carry texture in the lamps-in view
        def lstd(x): return np.sqrt(np.maximum(ndi.uniform_filter(x * x, 3) - ndi.uniform_filter(x, 3) ** 2, 0))
        flat = (luma(b) < 0.15) & (lstd(luma(b)) < 0.02) & ((d > 2 * noise) | (lstd(luma(a)) > 0.03))
        m = ndi.binary_closing(seedm | (flat & ndi.binary_dilation(seedm, iterations=8)), iterations=2)
        bg = np.median(np.concatenate([a[:, :20].reshape(-1, 3), a[:, -20:].reshape(-1, 3)]), 0)
        fg0 = ndi.binary_fill_holes(ndi.binary_closing(np.abs(a - bg).max(-1) > 0.05, iterations=4))
        lab0, _ = ndi.label(ndi.binary_opening(fg0, iterations=6)); car = lab0 == (np.argmax(np.bincount(lab0.ravel())[1:]) + 1)
        car = ndi.binary_fill_holes(ndi.binary_dilation(car, iterations=6) & fg0)     # car without its floor shadow
        rows = np.where(car.any(1))[0]; cols = np.where(car[rows[0]:rows[0] + int(0.75 * (rows[-1] - rows[0]))].any(0))[0]
        top, bot, left, right = rows[0], rows[-1], cols[0], cols[-1]; W, H = right - left, bot - top; cx = (left + right) / 2
        # body paint = the commonest colour of the car in the lamps-in view; a piece that was paint before it went black is
        # an edit of the body (bumper repainted), not a lamp
        cp = a[car & (luma(a) > 0.35)]; paint = np.median(cp, 0) if len(cp) else np.ones(3)
        lab, n = ndi.label(m); comps = []; dropped = []
        for k in range(1, n + 1):
            mk = ndi.binary_fill_holes(lab == k); ys, xs = np.where(mk)
            if mk.sum() < 25: continue
            paint_share = float((np.abs(a[mk] - paint).max(-1) < 0.12).mean()); inside = float(car[mk].mean())
            if inside < 0.8 or paint_share > 0.5: dropped.append(dict(px=int(mk.sum()), inside_car=round(inside, 2), paint_share=round(paint_share, 2))); continue
            comps.append(dict(mask=mk, cx=xs.mean(), cy=ys.mean(), x0=xs.min(), x1=xs.max(), area=int(mk.sum())))
        named = []
        if v in ('front', 'rear'):
            strips = [c for c in comps if c['x0'] < cx < c['x1']]; sides = [c for c in comps if not any(c is s for s in strips)]
            pairs = [c for c in sides if any(abs(o['cx'] - (2 * cx - c['cx'])) < 0.06 * W and abs(o['cy'] - c['cy']) < 0.05 * H for o in sides if o is not c)]
            lv = []                                                   # vertical levels: a new level after a gap > 5% of height
            for c in sorted(pairs, key=lambda c: c['cy']):
                if not lv or c['cy'] - lv[-1][-1]['cy'] > 0.05 * H: lv.append([c])
                else: lv[-1].append(c)
            main_area = np.mean([c['area'] for c in lv[0]]) if lv else 0
            for i, grp in enumerate(lv):
                kind = ('head' if v == 'front' else 'tail') if i == 0 else \
                       ('reflector' if np.mean([c['area'] for c in grp]) < 0.25 * main_area else ('fog' if v == 'front' else 'rear_fog'))
                if i > 1: kind += str(i)
                for c in grp:
                    img_right = c['cx'] > cx; car_left = img_right if v == 'front' else not img_right
                    named.append((f"{kind}_{'left' if car_left else 'right'}", c))
            for i, c in enumerate(strips): named.append((('front' if v == 'front' else 'rear') + f'_strip{i or ""}', c))
            for c in sides:
                if not any(c is q for q in pairs): named.append((f'unpaired_{v}_{int(c["cx"])}', c))
        else:
            for c in comps:
                if c['area'] < 100: continue                  # side specks: wheel-arch edges of the edit
                named.append((f"side_{v}_{'front' if (c['cx'] < cx) == (v == 'left') else 'rear'}_{int(c['cx'])}", c))
        for nm, c in named:
            if nm in seeds and v in seeds[nm]: seeds[nm][v] |= c['mask']
            else: seeds.setdefault(nm, {})[v] = c['mask']
        rep[v] = dict(pair_shift_px=[best[1], best[2]], pair_residual_edges_mean=round(best[0], 4), pair_noise_p90=round(noise, 4), threshold=round(thr, 3),
                      pieces={nm: c['area'] for nm, c in named}, dropped_not_lamp=dropped)
    return seeds, rep

def side_piece_join(name, verts3d, parts3d):
    """LAMP-SPECIFIC naming of a side-view piece: join the end-view part it touches in 3D (< 30 mm), else keep it as a side marker."""
    best = None
    for k, (tree, _) in parts3d.items():
        d = float(np.percentile(tree.query(verts3d)[0], 5))
        if best is None or d < best[0]: best = (d, k)
    if best and best[0] < 30: return best[1], best[0]
    return 'marker_' + name.split('_', 1)[1].rsplit('_', 1)[0], best[0] if best else None

# ---------------- generic helpers
def scene_of(P, I):
    s = o3d.t.geometry.RaycastingScene(); s.add_triangles(o3d.core.Tensor(P.astype(np.float32)), o3d.core.Tensor(I.astype(np.uint32))); return s
def cast(s, O, D):
    r = s.cast_rays(o3d.core.Tensor(np.concatenate([O, np.broadcast_to(D, O.shape)], 1).astype(np.float32)))
    return {k: v.numpy() for k, v in r.items()}

class Body:
    def __init__(self, m, length_mm, geometry_only=False):
        self.c0 = (m['pos'].min(0) + m['pos'].max(0)) / 2; self.MM = length_mm / np.ptp(m['pos'][:, 0])
        self.P = (m['pos'] - self.c0) * self.MM; self.I = m['idx']; self.UV = m['uv']
        self.N = m['nrm'] / np.maximum(np.linalg.norm(m['nrm'], axis=1, keepdims=True), 1e-12)
        if not geometry_only:
            self.img = np.asarray(Image.open(io.BytesIO(m['img_bytes'])).convert('RGB')); self.img_bytes = m['img_bytes']
        self.scn = scene_of(self.P, self.I)
    def colour(self, pid, bc):
        tri = self.I[pid]; w0 = 1 - bc[:, 0] - bc[:, 1]
        U = w0[:, None] * self.UV[tri[:, 0]] + bc[:, 0:1] * self.UV[tri[:, 1]] + bc[:, 1:2] * self.UV[tri[:, 2]]
        th, tw = self.img.shape[:2]; x = np.clip((np.mod(U[:, 0], 1) * tw).astype(int), 0, tw - 1); y = np.clip((np.mod(U[:, 1], 1) * th).astype(int), 0, th - 1)
        return self.img[y, x].astype(np.float32) / 255.0
    def bary(self, pid, bc, attr):
        tri = self.I[pid]; w0 = 1 - bc[:, 0] - bc[:, 1]
        return w0[:, None] * attr[tri[:, 0]] + bc[:, 0:1] * attr[tri[:, 1]] + bc[:, 1:2] * attr[tri[:, 2]]

class Cam:
    def __init__(self, view, A): self.t, self.r = VIEWS[view]; self.A = np.asarray(A, float)
    def proj(self, P): su, sv, tu, tv = self.A; return su * (P @ self.r) + tu, -sv * (P @ UP) + tv
    def rays(self, u, v):
        su, sv, tu, tv = self.A; a = (u - tu) / su; b = -(v - tv) / sv
        return a[:, None] * self.r + b[:, None] * UP + FAR * self.t, -self.t
    def mm_per_px(self): return 2.0 / (self.A[0] + self.A[1])

def register_view(body, view, img):
    """Orthographic silhouette fit (scale + shift per axis), the start guess for the local match (from an earlier lamp-cap stage)."""
    t, r = VIEWS[view]; P = body.P; a, b = P @ r, P @ UP; step = 4.0
    ga = np.arange(a.min() - 20, a.max() + 20, step); gb = np.arange(b.min() - 20, b.max() + 20, step); AA, BB = np.meshgrid(ga, gb)
    O = AA.ravel()[:, None] * r + BB.ravel()[:, None] * UP + FAR * t
    hit = ndi.binary_fill_holes(np.isfinite(cast(body.scn, O, -t)['t_hit']).reshape(AA.shape)); edge = hit & ~ndi.binary_erosion(hit)
    oa, ob = AA[edge], BB[edge]
    bg = np.median(np.concatenate([img[:, :20].reshape(-1, 3), img[:, -20:].reshape(-1, 3)]), 0)
    fg0 = ndi.binary_fill_holes(ndi.binary_closing(np.abs(img - bg).max(-1) > 0.03, iterations=4)); fg = ndi.binary_opening(fg0, iterations=6)
    lab, _ = ndi.label(fg); car = lab == (np.argmax(np.bincount(lab.ravel())[1:]) + 1)
    car = ndi.binary_fill_holes(ndi.binary_dilation(car, iterations=6) & fg0)
    DT = ndi.distance_transform_edt(~(car & ~ndi.binary_erosion(car)))
    rows = np.where(car.any(1))[0]; upper = car[rows[0]:rows[0] + int(0.6 * (rows[-1] - rows[0]))]; cols = np.where(upper.any(0))[0]
    su = (cols[-1] - cols[0]) / (a.max() - a.min()); tu = cols[0] - su * a.min(); tv = rows[0] + su * b.max()
    def loss(A):
        d = ndi.map_coordinates(DT, [-A[1] * ob + A[3], A[0] * oa + A[2]], order=1, mode='nearest'); k = int(len(d) * 0.8); return float(np.partition(d, k)[:k].mean())
    best = min(((loss(np.array([su, su * ky, tu, tv + dv])), np.array([su, su * ky, tu, tv + dv])) for ky in np.linspace(0.85, 1.15, 13) for dv in np.linspace(-30, 30, 13)), key=lambda x: x[0])
    A = optimize.minimize(loss, best[1], method='Nelder-Mead', options=dict(xatol=1e-4, fatol=1e-5, maxiter=1500)).x
    return Cam(view, A), round(loss(A) * 2.0 / (A[0] + A[1]), 2)

def ncc(x, y):
    x = x - x.mean(); y = y - y.mean(); return float((x * y).sum() / np.sqrt((x * x).sum() * (y * y).sum() + 1e-12))

def edges(x):
    g = np.hypot(*np.gradient(ndi.gaussian_filter(luma(x), 1.5))); return g / (g.max() + 1e-9)

def coarse_fit(ei, target, scales, dxs, dys):
    """All scale/shift correlations on the same 2 px grid as fit_frame.

    Bilinear sampling is separable. For each scale, interpolate columns for every dx once.
    Scatter the centred target back onto rows for every dy, then one matrix product gives
    all dot products. Row sums, square sums and adjacent-row products give the variances.
    Memory scales with (nx + ny), not nx * ny. Out-of-frame samples are zero.
    """
    H, W = ei.shape
    x, y = np.arange(0, W, 2), np.arange(0, H, 2)
    t = target.astype(float) - target.mean(dtype=float)
    energy = (t * t).sum()
    def taps(n, grid, scale, shifts):
        p = scale * (grid - n / 2) + n / 2 + np.asarray(shifts)[:, None]
        inside = (p >= 0) & (p <= n - 1)
        i = np.floor(p).astype(int).clip(0, n - 2)
        b = (p - i) * inside
        return i, inside - b, b
    for scale in scales:
        i, a, b = taps(W, x, scale, dxs)
        cols = (ei[:, i] * a + ei[:, i + 1] * b).transpose(1, 0, 2).copy()
        j, u, v = taps(H, y, scale, dys)
        rows = np.zeros((len(dys), H, len(x)))
        # Each in-frame row is separated by 2 * scale (>1). Clipping the last sample
        # onto the preceding pair of taps can duplicate an index, so accumulate both.
        for k in range(len(dys)):
            np.add.at(rows[k], j[k], t * u[k, :, None])
            np.add.at(rows[k], j[k] + 1, t * v[k, :, None])
        cross = cols.reshape(len(dxs), -1) @ rows.reshape(len(dys), -1).T
        s = cols.sum(-1)
        ss = np.einsum('ijk,ijk->ij', cols, cols)
        adj = np.einsum('ijk,ijk->ij', cols[:, 1:], cols[:, :-1])
        total = (s[:, j] * u + s[:, j + 1] * v).sum(-1)
        square = (ss[:, j] * u**2 + ss[:, j + 1] * v**2 + 2 * adj[:, j] * u * v).sum(-1)
        corr = cross / np.sqrt(np.maximum(0, square - total**2 / t.size) * energy + 1e-12)
        for ix, dx in enumerate(dxs):
            for iy, dy in enumerate(dys):
                yield corr[ix, iy], [scale, dx, dy]

def fit_frame(ref, img):
    """Scale + shift (x_img = s*(x - cx) + cx + dx, one s for both axes) that puts img onto ref by edge correlation: coarse grid, then
    Nelder-Mead. Shared by glassmask.py (the sheet's views) and lampmask.py (the key views), both against the mesh's own views (#960, #961)."""
    er, ei = edges(ref), edges(img); H, W = ref.shape[:2]; yy, xx = np.mgrid[0:H:2, 0:W:2].astype(float); cx, cy = W / 2, H / 2
    def warp(q, im, yy=yy, xx=xx): return ndi.map_coordinates(im, [q[0] * (yy - cy) + cy + q[2], q[0] * (xx - cx) + cx + q[1]], order=1, mode='constant')
    tgt = er[::2, ::2]
    def score(q): return ncc(warp(q, ei), tgt)
    choices = list(coarse_fit(ei, tgt, np.linspace(0.85, 1.15, 13), range(-60, 61, 10), range(-40, 41, 10)))
    peak = max(c for c, _ in choices)
    # Re-score near ties with the original float32 sampler in original traversal order.
    best = max(((score(q), q) for c, q in choices if c >= peak - 1e-5), key=lambda z: z[0])
    q = optimize.minimize(lambda q: -score(q), best[1], method='Nelder-Mead', options=dict(xatol=1e-3, fatol=1e-5, maxiter=300)).x
    return q, dict(scale=round(float(q[0]), 4), dx=round(float(q[1]), 1), dy=round(float(q[2]), 1), ncc=round(score(q), 3))

def warp_frame(q, im, shape):
    """One image plane resampled into the reference's pixels with fit_frame's q."""
    H, W = shape; Y, X = np.mgrid[0:H, 0:W].astype(float); cx, cy = W / 2, H / 2
    return ndi.map_coordinates(im, [q[0] * (Y - cy) + cy + q[2], q[0] * (X - cx) + cx + q[1]], order=1, mode='constant')

def to_frame(ref, img):
    """img (H, W, 3) resampled into ref's pixels, and the fit's report."""
    q, rep = fit_frame(ref, img)
    return np.stack([warp_frame(q, img[..., k], ref.shape[:2]) for k in range(3)], -1), rep

def local_match(body, cam, img, mask, pad=22, R=16):
    """Shift + scale (per axis) of the view window round `mask` onto an ortho render of the mesh's own texture.
    Returns (map view px -> render px params, ncc, render luma window, offsets)."""
    ys, xs = np.where(mask); y0, y1, x0, x1 = ys.min() - pad, ys.max() + pad, xs.min() - pad, xs.max() + pad
    y0, x0 = max(y0, 0), max(x0, 0); y1, x1 = min(y1, img.shape[0] - 1), min(x1, img.shape[1] - 1)
    S = 2.0; ry0, rx0 = y0 - R - 6, x0 - R - 6
    vv, uu = np.mgrid[ry0:y1 + R + 6:1 / S, rx0:x1 + R + 6:1 / S]
    O, D = cam.rays(uu.ravel(), vv.ravel()); h = cast(body.scn, O, D); hit = np.isfinite(h['t_hit'])
    col = np.full((hit.size, 3), 0.5, np.float32); col[hit] = body.colour(h['primitive_ids'][hit].astype(np.int64), h['primitive_uvs'][hit])
    rl = luma(col).reshape(uu.shape)
    pv, pu = np.mgrid[y0:y1 + 1, x0:x1 + 1].astype(np.float64); target = luma(img[y0:y1 + 1, x0:x1 + 1]).ravel()
    cu, cv = (x0 + x1) / 2, (y0 + y1) / 2
    def sample(p):
        su, sv, dx, dy = p; u = cu + su * (pu - cu) + dx; v = cv + sv * (pv - cv) + dy
        return ndi.map_coordinates(rl, [(v - ry0) * S, (u - rx0) * S], order=1, mode='nearest').ravel()
    best = max(((ncc(sample([s, s, dx, dy]), target), [s, s, dx, dy]) for s in (0.94, 0.97, 1.0, 1.03, 1.06) for dx in range(-R, R + 1, 2) for dy in range(-R, R + 1, 2)), key=lambda x: x[0])
    p = optimize.minimize(lambda q: -ncc(sample(q), target), best[1], method='Nelder-Mead', options=dict(xatol=1e-3, fatol=1e-5, maxiter=400)).x
    return dict(p=p, cu=cu, cv=cv, ncc=ncc(sample(p), target), start_ncc=ncc(sample([1, 1, 0, 0]), target))

def carry_mask(body, cam, mask, M):
    """Per vertex value of the (locally matched) view mask, for vertices visible in that view. Returns (vid, val)."""
    su, sv, dx, dy = M['p']; cu, cv = M['cu'], M['cv']
    u, v = cam.proj(body.P)                                    # render px
    vu = (u - dx - cu) / su + cu; vvv = (v - dy - cv) / sv + cv  # view px
    ys, xs = np.where(mask)
    cand = np.where((vu > xs.min() - 4) & (vu < xs.max() + 4) & (vvv > ys.min() - 4) & (vvv < ys.max() + 4) & (body.N @ cam.t > 0.05))[0]
    if not len(cand): return cand, np.zeros(0)
    O, D = cam.rays(u[cand], v[cand]); th = cast(body.scn, O, D)['t_hit'] - FAR
    vis = np.abs(th - (-(body.P[cand] @ cam.t))) < 4.0
    cand = cand[vis]
    val = ndi.map_coordinates(ndi.gaussian_filter(mask.astype(np.float32), 0.7), [vvv[cand], vu[cand]], order=1, mode='constant')
    return cand, val

# ---------------- generic: cut a named region out as its own part
def chart_axes(n):
    e1 = UP - (UP @ n) * n
    if np.linalg.norm(e1) < 0.3: e1 = np.array([1., 0, 0]) - n[0] * n
    e1 /= np.linalg.norm(e1); return e1, np.cross(n, e1)

def split_tris(F, attrs):
    """Split triangles by the sign of per-corner F (n,3). attrs: list of (n,3,k) corner arrays. Returns
    (inside attrs list of (m,3,k), outside attrs list, boundary segments (s,2,k) of attrs[0])."""
    pos = F > 0; c = pos.sum(1)
    ins = [a[c == 3] for a in attrs]; outs = [a[c == 0] for a in attrs]
    mix = np.where((c == 1) | (c == 2))[0]
    if not len(mix): return ins, outs, np.zeros((0, 2, attrs[0].shape[2]))
    Fm, pm = F[mix], pos[mix]
    lone_pos = c[mix] == 1
    lone = np.where(lone_pos, np.argmax(pm, 1), np.argmin(pm, 1))
    order = np.stack([lone, (lone + 1) % 3, (lone + 2) % 3], 1); rr = np.arange(len(mix))[:, None]
    Fo = Fm[rr, order]; Ao = [a[mix][rr, order] for a in attrs]
    t1 = (Fo[:, 0] / (Fo[:, 0] - Fo[:, 1]))[:, None]; t2 = (Fo[:, 0] / (Fo[:, 0] - Fo[:, 2]))[:, None]
    L1 = [a[:, 0] + t1 * (a[:, 1] - a[:, 0]) for a in Ao]; L2 = [a[:, 0] + t2 * (a[:, 2] - a[:, 0]) for a in Ao]
    lone_tri = [np.stack([a[:, 0], p1, p2], 1) for a, p1, p2 in zip(Ao, L1, L2)]
    q1 = [np.stack([p1, a[:, 1], a[:, 2]], 1) for a, p1 in zip(Ao, L1)]; q2 = [np.stack([p1, a[:, 2], p2], 1) for a, p1, p2 in zip(Ao, L1, L2)]
    lp = lone_pos
    for k in range(len(attrs)):
        ins[k] = np.concatenate([ins[k], lone_tri[k][lp], q1[k][~lp], q2[k][~lp]])
        outs[k] = np.concatenate([outs[k], lone_tri[k][~lp], q1[k][lp], q2[k][lp]])
    return ins, outs, np.stack([L1[0], L2[0]], 1)

def chain_loops(seg, tol=1e-3, stitch_mm=5.0):
    """Chain boundary segments (s,2,3) into polylines by welded endpoints, then stitch polylines end to end where the gap is
    under stitch_mm (T-junctions in the source mesh leave open ends). Returns (loops longest first, largest stitch gap mm)."""
    pts = seg.reshape(-1, 3); key = np.round(pts / tol).astype(np.int64)
    _, inv = np.unique(key, axis=0, return_inverse=True); inv = inv.ravel(); e = inv.reshape(-1, 2)
    e = e[e[:, 0] != e[:, 1]]
    nb = {}
    for a, b in e: nb.setdefault(a, []).append(b); nb.setdefault(b, []).append(a)
    P = np.zeros((inv.max() + 1, 3)); P[inv] = pts
    seen, chains = set(), []
    for s0 in sorted(nb, key=lambda k: len(nb[k])):              # start at open ends first
        if s0 in seen: continue
        ch = [s0]; seen.add(s0); prev, cur = None, s0
        while True:
            nxt = [x for x in nb[cur] if x != prev and x not in seen]
            if not nxt: break
            prev, cur = cur, nxt[0]; seen.add(cur); ch.append(cur)
        chains.append(P[ch])
    chains.sort(key=lambda c: -len(c)); loops, gap = [], 0.0
    while chains:
        cur = chains.pop(0)
        while chains:
            if np.linalg.norm(cur[-1] - cur[0]) < 1e-6 or (len(cur) > 8 and np.linalg.norm(cur[-1] - cur[0]) < 0.5): break
            ds = [(min(np.linalg.norm(c[0] - cur[-1]), np.linalg.norm(c[-1] - cur[-1])), i) for i, c in enumerate(chains)]
            dmin, i = min(ds)
            if dmin > stitch_mm or dmin > np.linalg.norm(cur[-1] - cur[0]) and np.linalg.norm(cur[-1] - cur[0]) < stitch_mm: break
            c = chains.pop(i); c = c if np.linalg.norm(c[0] - cur[-1]) <= np.linalg.norm(c[-1] - cur[-1]) else c[::-1]
            gap = max(gap, dmin); cur = np.vstack([cur, c])
        if len(cur) > 8: loops.append(cur)
    return sorted(loops, key=lambda L: -np.linalg.norm(np.diff(L, axis=0), axis=1).sum()), gap

def wobble(loop, win_mm=10.0):
    d = np.r_[0, np.cumsum(np.linalg.norm(np.diff(np.vstack([loop, loop[:1]]), axis=0), axis=1))]; Ltot = d[-1]
    s = np.arange(0, Ltot, 0.5); Q = np.stack([np.interp(s, d, np.r_[loop[:, k], loop[0, k]]) for k in range(3)], 1)
    w = int(win_mm / 0.5) | 1; ker = np.ones(w) / w
    sm = np.stack([np.convolve(np.r_[Q[-w:, k], Q[:, k], Q[:w, k]], ker, 'same')[w:-w] for k in range(3)], 1)
    dev = np.linalg.norm(Q - sm, axis=1); return dict(p50_mm=round(float(np.median(dev)), 2), p95_mm=round(float(np.percentile(dev, 95)), 2), max_mm=round(float(dev.max()), 2), length_mm=round(float(Ltot), 1), window_mm=win_mm)

def make_part(body, name, vval):
    """vval: dense per-vertex seed value (0..1). Returns part record with chart, field, lens and housing."""
    S = np.where(vval > 0.5)[0]
    if len(S) < 30: return None, 'seed has under 30 vertices on the mesh'
    n = body.N[S].mean(0); n /= np.linalg.norm(n); e1, e2 = chart_axes(n)
    a, b, h = body.P[S] @ e1, body.P[S] @ e2, body.P[S] @ n
    a0, a1, b0, b1 = a.min() - 30, a.max() + 30, b.min() - 30, b.max() + 30
    px = float(np.clip(max(a1 - a0, b1 - b0) / 1024, 0.5, 1.0))
    ga = np.arange(a0, a1, px); gb = np.arange(b0, b1, px); GA, GB = np.meshgrid(ga, gb)
    O = GA.ravel()[:, None] * e1 + GB.ravel()[:, None] * e2 + (h.max() + 300) * n
    r = cast(body.scn, O, -n); hit = np.isfinite(r['t_hit']); pid = np.where(hit, r['primitive_ids'], 0).astype(np.int64); bc = r['primitive_uvs']
    face_ok = hit & (body.bary(pid, bc, body.N) @ n > 0.0)
    depth = np.where(hit, h.max() + 300 - r['t_hit'], -1e9).reshape(GA.shape)
    col = np.where(face_ok[:, None], body.colour(pid, bc), 0.0).reshape(GA.shape + (3,))
    seed = np.where(face_ok, body.bary(pid, bc, vval[:, None])[:, 0], 0).reshape(GA.shape) > 0.5
    seed = ndi.binary_fill_holes(seed); lab, k = ndi.label(seed)
    if k == 0: return None, 'seed not seen in its chart'
    seed = lab == (np.argmax(np.bincount(lab.ravel())[1:]) + 1)
    ok = face_ok.reshape(GA.shape)
    # snap: colour model of lens (seed eroded by the band) and body (ring outside the band); p = lens likeness in the band
    B = int(round(BAND_MM / px)); core = ndi.binary_erosion(seed, iterations=max(1, int(6 / px)))
    dout = ndi.distance_transform_edt(~seed) * px; din = ndi.distance_transform_edt(seed) * px
    ring = (dout > 8) & (dout < 30) & ok
    rng = np.random.default_rng(0)
    def km(X): X = X[rng.choice(len(X), min(len(X), 6000), replace=False)]; return kmeans2(X.astype(np.float64), 4, seed=1, minit='++')[0]
    if ring.sum() < 30: return None, 'too little body round the seed to model colour'
    # body paint model = the dominant colours of the ring (k-means clusters holding >= 25% of it); a chart pixel is lens
    # if it is further from every paint colour than 95% of ring pixels are. Inside the seed grown by the band; not limited inward.
    X = col[ring]; X = X[rng.choice(len(X), min(len(X), 8000), replace=False)].astype(np.float64)
    C, lab_ = kmeans2(X, 4, seed=1, minit='++'); share = np.bincount(lab_, minlength=4) / len(lab_); Cb = C[share >= 0.25]
    db = np.min(np.linalg.norm(col[..., None, :] - Cb, axis=-1), -1)
    tau = float(np.percentile(np.min(np.linalg.norm(X[:, None, :] - Cb, axis=-1), -1)[np.isin(lab_, np.where(share >= 0.25)[0])], 95)) + 0.04
    lensy = ndi.gaussian_filter((db > tau).astype(np.float32), 1.0 / px) > 0.5
    region = lensy & (dout < BAND_MM) & ok
    region = ndi.binary_opening(region, iterations=max(1, int(1.5 / px))); region = ndi.binary_closing(region, iterations=max(1, int(3 / px)))
    lab, k = ndi.label(region)
    if k == 0: return None, 'no lens-coloured area in the seed'
    ov = np.bincount(lab[seed].ravel(), minlength=k + 1); ov[0] = 0; keep = [int(np.argmax(ov))]
    Cl = None; core = seed
    region = ndi.binary_fill_holes(np.isin(lab, keep))
    if region.sum() < 30: return None, 'snapped region vanished'
    if not (0.33 < region.sum() / max(seed.sum(), 1) < 3.0):
        return None, f'snap left the seed: snapped area {region.sum() / max(seed.sum(), 1):.2f}x the carried seed (the texture shows no lens of that shape there)'
    region = ndi.distance_transform_edt(region) * px > INSET_MM     # cut INSET_MM inside the colour edge: no paint rim on the lens
    sm = ndi.gaussian_filter(region.astype(np.float32), SMOOTH_MM / px); F = sm - 0.5
    reg2 = sm > 0.5; dist_out = ndi.distance_transform_edt(~reg2) * px
    Fext = ndi.gaussian_filter((dist_out <= SKIRT_MM).astype(np.float32), SMOOTH_MM / px) - 0.5
    snap_move = float(np.mean(region != seed) * seed.size * px * px / max(np.sum(seed) * px, 1)) if False else None
    def at(img_, A, Bc, order=1): return ndi.map_coordinates(img_, [(Bc - b0) / px, (A - a0) / px], order=order, mode='constant', cval=-1e9 if img_ is depth else 0)
    # vertex field: vertices of front-facing surface at the chart's first hit (within 3 mm)
    Pa, Pb, Ph = body.P @ e1, body.P @ e2, body.P @ n
    cand = np.where((Pa > a0) & (Pa < a1) & (Pb > b0) & (Pb < b1) & (body.N @ n > -0.2))[0]
    # the surface the chart sees: vertices nothing covers along +n, or within the chart's first-hit depth (tolerance grows
    # with slope, a chart pixel's worth of height on a steep face)
    r2 = cast(body.scn, body.P[cand] + n * 0.3, n); free = ~np.isfinite(r2['t_hit'])
    c_ = np.clip(body.N[cand] @ n, 0.15, 1); tol = 3.0 + 2 * px * np.sqrt(1 - c_ ** 2) / c_
    near = np.abs(at(depth, Pa[cand], Pb[cand], 0) - Ph[cand]) < tol
    cand = cand[free | near]
    Fv = np.full(len(body.P), -0.5); Fv[cand] = at(F, Pa[cand], Pb[cand]) - 0.0
    Fv[cand] = np.where(at(ok.astype(np.float32), Pa[cand], Pb[cand], 0) > 0.5, Fv[cand], -0.5)
    Fv[Fv == 0] = -1e-6
    # one patch: keep the connected piece of positive vertices (welded by position) with the most of them; others stay body
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    pv = np.where(Fv > 0)[0]
    if len(pv):
        Tp = body.I[(Fv[body.I] > 0).any(1)]; vs = np.unique(Tp)
        _, wid = np.unique(np.round(body.P[vs] / 1e-3).astype(np.int64), axis=0, return_inverse=True); wid = wid.ravel()
        loc = -np.ones(len(body.P), int); loc[vs] = wid; E = loc[Tp]; E = np.concatenate([E[:, [0, 1]], E[:, [1, 2]], E[:, [2, 0]]])
        nw = wid.max() + 1; G = coo_matrix((np.ones(len(E)), (E[:, 0], E[:, 1])), shape=(nw, nw))
        _, comp = connected_components(G, directed=False); cpos = comp[loc[pv]]
        main = np.argmax(np.bincount(cpos)); drop = pv[cpos != main]; Fv[drop] = -0.5
        stats_extra = dict(dropped_positive_vertices_off_main_patch=int(len(drop)))
    else: stats_extra = {}
    stats = dict(chart_px_mm=round(px, 3), seed_area_cm2=round(float(seed.sum() * px * px / 100), 1), snapped_area_cm2=round(float(reg2.sum() * px * px / 100), 1),
                 **stats_extra, snap_changed_share=round(float((region != seed).sum() / max(seed.sum(), 1)), 3), paint_distance_tau=round(tau, 3), normal=n.round(3).tolist())
    dbg = (np.clip(col, 0, 1) * 255).astype(np.uint8).copy()
    dbg[seed & ~ndi.binary_erosion(seed, iterations=2)] = [60, 120, 255]; dbg[reg2 & ~ndi.binary_erosion(reg2, iterations=2)] = [255, 0, 200]
    stats['_dbg'] = dbg
    return dict(name=name, n=n, e1=e1, e2=e2, a0=a0, b0=b0, px=px, GA=GA, GB=GB, depth=depth, col=col, F=F, Fext=Fext, dist_out=dist_out,
                region=reg2, ok=ok, Fv=Fv, Cb=Cb, stats=stats), None

def build_lens(body, part, target_tris=1000):
    px, a0, b0, n, e1, e2 = part['px'], part['a0'], part['b0'], part['n'], part['e1'], part['e2']
    area = part['region'].sum() * px * px; g = max(2.0, np.sqrt(2 * area / target_tris))
    H, W = part['F'].shape; ga = np.arange(0, W * px, g) + a0; gb = np.arange(0, H * px, g) + b0
    GA, GB = np.meshgrid(ga, gb); idx = np.arange(GA.size).reshape(GA.shape)
    def at(img_, A, Bc, order=1): return ndi.map_coordinates(img_, [(Bc - b0) / px, (A - a0) / px], order=order, mode='nearest')
    hmax = part['depth'][part['ok']].max() + 300
    O = GA.ravel()[:, None] * e1 + GB.ravel()[:, None] * e2 + hmax * n
    r = cast(body.scn, O, -n); hit = np.isfinite(r['t_hit'])
    pid = np.where(hit, r['primitive_ids'], 0).astype(np.int64); bc = r['primitive_uvs']
    Pg = O - n * np.where(hit, r['t_hit'], 0)[:, None]; Ng = body.bary(pid, bc, body.N); Ng /= np.maximum(np.linalg.norm(Ng, axis=1, keepdims=True), 1e-9)
    Fe = at(part['Fext'], GA, GB).ravel(); Fe = np.where(hit, Fe, -1); Fe[Fe == 0] = -1e-6
    push = SINK_MM * np.clip(at(part['dist_out'], GA, GB).ravel() / SINK_MM, 0, 1)
    Pg = Pg - push[:, None] * Ng
    q = np.stack([idx[:-1, :-1], idx[:-1, 1:], idx[1:, 1:], idx[1:, :-1]], -1).reshape(-1, 4)
    T = np.concatenate([q[:, [0, 2, 1]], q[:, [0, 3, 2]]])        # wound to face +n (e1 x e2 = n; rows go +e2)
    T = T[(Fe[T] > -0.45).any(1)]
    UVg = np.stack([(GA.ravel() - a0) / (W * px), (GB.ravel() - b0) / (H * px)], 1)
    attrs = [Pg[T], Ng[T], UVg[T], np.repeat(push[:, None], 3, 1)[T][..., :1]]
    ins, _, _ = split_tris(Fe[T], attrs)
    P3, N3, UV3, PU3 = [x.reshape(-1, x.shape[-1]) for x in ins]
    key = np.round(P3 / 1e-4).astype(np.int64); _, first, inv = np.unique(key, axis=0, return_index=True, return_inverse=True)
    V, Nn, UV, PU = P3[first], N3[first], UV3[first], PU3[first, 0]; Ti = inv.ravel().reshape(-1, 3)
    # texture: chart colours over the whole chart, long side resampled into 512..1024
    long = max(H, W); sc = float(np.clip(long, 512, 1024)) / long
    tex = (np.clip(part['col'], 0, 1) * 255).astype(np.uint8)
    tex = np.asarray(Image.fromarray(tex).resize((max(8, int(W * sc)), max(8, int(H * sc))), Image.LANCZOS))
    return dict(V=V, N=Nn, UV=UV, T=Ti, push=PU, tex=tex, grid_mm=round(float(g), 2), texel_mm=round(px / sc, 3))

def build_lens2(body, part, loop, target_tris=1900):
    """Lens = the exact cut-out surface (body triangles inside the curve, split on it), welded and reduced by quadric
    decimation with a heavy boundary weight; plus a skirt strip from 1 mm inside the curve to SKIRT_MM outside it, sunk
    to SINK_MM under the surface so it tucks under the body's lip. UV = chart coordinates; texture = chart colours."""
    n, e1, e2, px, a0, b0 = part['n'], part['e1'], part['e2'], part['px'], part['a0'], part['b0']
    H, W = part['F'].shape
    P3 = part['inside_hi'].reshape(-1, 3); key = np.round(P3 / 1e-4).astype(np.int64)
    _, first, inv = np.unique(key, axis=0, return_index=True, return_inverse=True)
    m = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(P3[first]), o3d.utility.Vector3iVector(inv.ravel().reshape(-1, 3)))
    m.remove_degenerate_triangles(); m.remove_unreferenced_vertices()
    hi_tris = len(m.triangles)
    budget = max(200, target_tris - 2 * int(np.linalg.norm(np.diff(loop, axis=0), axis=1).sum() / 4.0) - 2)
    if len(m.triangles) > budget:   # stop at the budget or when the next collapse would move the surface ~0.25 mm
        m = m.simplify_quadric_decimation(budget, maximum_error=float(os.environ.get("LENS_QEM_MAX", "2.0")), boundary_weight=1000.0)
    m.compute_vertex_normals(); V = np.asarray(m.vertices).copy(); T = np.asarray(m.triangles); N = np.asarray(m.vertex_normals)
    cp = body.scn.compute_closest_points(o3d.core.Tensor(V.astype(np.float32)))['points'].numpy().astype(np.float64)
    V = np.where((np.linalg.norm(cp - V, axis=1) < 3.0)[:, None], cp, V)        # decimated vertices back onto the body surface
    # skirt: loop resampled every 4 mm; outward = in the surface, away from the patch (chart plane, away from the lens centroid side)
    d = np.r_[0, np.cumsum(np.linalg.norm(np.diff(np.vstack([loop, loop[:1]]), axis=0), axis=1))]
    s_ = np.arange(0, d[-1], 4.0); Q = np.stack([np.interp(s_, d, np.r_[loop[:, k], loop[0, k]]) for k in range(3)], 1)
    tq = np.roll(Q, -1, 0) - np.roll(Q, 1, 0); tq /= np.maximum(np.linalg.norm(tq, axis=1, keepdims=True), 1e-9)
    Nq = N[cKDTree(V).query(Q)[1]]; out = np.cross(tq, Nq); out /= np.maximum(np.linalg.norm(out, axis=1, keepdims=True), 1e-9)
    inside_pts = V[cKDTree(V).query(Q - 3 * out)[1]]; probe = np.linalg.norm(Q - 3 * out - inside_pts, axis=1) > np.linalg.norm(Q + 3 * out - V[cKDTree(V).query(Q + 3 * out)[1]], axis=1)
    if probe.mean() > 0.5: out = -out                                        # pick the side away from the lens
    Qi = Q - 1.0 * out - 0.8 * Nq; Qo = Q + SKIRT_MM * out - SINK_MM * Nq
    M = len(Q); i = np.arange(M); j = (i + 1) % M; b = len(V)
    Ts = np.concatenate([np.stack([b + i, b + M + i, b + M + j], 1), np.stack([b + i, b + M + j, b + j], 1)])
    # wind the skirt like the lens (normal toward +Nq)
    e_ = np.vstack([Qi, Qo]); fn = np.cross(e_[Ts[:, 1] - b] - e_[Ts[:, 0] - b], e_[Ts[:, 2] - b] - e_[Ts[:, 0] - b])
    if (np.einsum('ij,ij->i', fn, np.vstack([Nq, Nq])[Ts[:, 0] - b]) < 0).mean() > 0.5: Ts = Ts[:, [0, 2, 1]]
    V = np.vstack([V, Qi, Qo]); N = np.vstack([N, Nq, Nq]); T = np.vstack([T, Ts])
    push = np.r_[np.zeros(b), np.full(M, 0.8), np.full(M, SINK_MM)]
    UV = np.stack([(V @ e1 - a0) / (W * px), (V @ e2 - b0) / (H * px)], 1)
    Qin = Q - 3.0 * out                                   # skirt shows the lens colour 3 mm inside the curve, never body paint
    UV[b:] = np.tile(np.stack([(Qin @ e1 - a0) / (W * px), (Qin @ e2 - b0) / (H * px)], 1), (2, 1))
    long = max(H, W); sc = float(np.clip(long, 512, 1024)) / long
    tex = np.asarray(Image.fromarray((np.clip(part['col'], 0, 1) * 255).astype(np.uint8)).resize((max(8, int(W * sc)), max(8, int(H * sc))), Image.LANCZOS))
    return dict(V=V, N=N, UV=UV, T=T, push=push, tex=tex, grid_mm=None, hi_tris=hi_tris, skirt_tris=int(len(Ts)), texel_mm=round(px / sc, 3))

def build_housing(part, loops, lens, depth):
    """Walls from every boundary loop of the cut (outer rim and any body island inside it) along -n to `depth`, and a
    back = the lens field with its skirt pushed in by `depth` (bigger than the wall ring, so the walls meet it)."""
    n = part['n']; Vs, Ws, b = [], [], 0
    for loop in loops:
        M = len(loop); Vs += [loop, loop - depth * n]; i = np.arange(M); j = (i + 1) % M
        Ws.append(b + np.concatenate([np.stack([i, j, M + j], 1), np.stack([i, M + j, M + i], 1)])); b += 2 * M
    V = np.concatenate(Vs); walls = np.concatenate(Ws)
    back = lens['V'] - (depth + lens['push'][:, None] * 0) * n          # lens field (with its skirt) pushed in: oversized back
    T = np.concatenate([walls, lens['T'] + len(V)]); V = np.concatenate([V, back])
    e1 = V[T[:, 1]] - V[T[:, 0]]; e2 = V[T[:, 2]] - V[T[:, 0]]; fn = np.cross(e1, e2)
    N = np.zeros_like(V)
    for k in range(3): np.add.at(N, T[:, k], fn)
    N /= np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-12)
    return dict(V=V, T=T, N=N)

# ---------------- main
def main(src, vwith, vblack, out, length_mm):
    os.makedirs(out, exist_ok=True); st = {}; t0 = t = time.time()
    def lap(k):
        nonlocal t; st[k] = round(time.time() - t, 2); t = time.time()
    m = read_glb(src)[0]; body = Body(m, length_mm); lap('load_s')
    seeds, pair_rep = lamp_seeds_in_views(vwith, vblack); lap('A_view_masks_s')
    imgs = {v: load_rgb(f'{vwith}/{v}.png') for v in VIEWS}; cams, reg = {}, {}
    for v in VIEWS: cams[v], reg[v] = register_view(body, v, imgs[v])
    nv = len(body.P); match_rep = {}; vvals = {}
    for nm, per in seeds.items():
        for v, mk in per.items():
            Mt = local_match(body, cams[v], imgs[v], mk)
            vid, val = carry_mask(body, cams[v], mk, Mt)
            match_rep.setdefault(nm, {})[v] = dict(ncc=round(Mt['ncc'], 3), ncc_before_local=round(Mt['start_ncc'], 3), scale=[round(float(x), 3) for x in Mt['p'][:2]],
                                                   shift_mm=[round(float(x) * cams[v].mm_per_px(), 1) for x in Mt['p'][2:]], vertices=int((val > 0.5).sum()))
            vvals.setdefault(nm, {})[v] = (vid, val)
    lap('B_register_match_carry_s')
    # merge: end-view parts first, then side pieces join the part they touch in 3D
    parts_v, joined = {}, {}
    for nm, per in vvals.items():
        if nm.startswith('side_'): continue
        d = np.zeros(nv, np.float32)
        for vid, val in per.values(): d[vid] = np.maximum(d[vid], val)
        parts_v[nm] = d
    trees = {k: (cKDTree(body.P[d > 0.5]), None) for k, d in parts_v.items() if (d > 0.5).sum() > 10}
    for nm, per in vvals.items():
        if not nm.startswith('side_'): continue
        for vid, val in per.values():
            if (val > 0.5).sum() < 10: continue
            tgt, dist = side_piece_join(nm, body.P[vid[val > 0.5]], trees)
            joined[nm] = dict(into=tgt, nearest_mm=None if dist is None else round(dist, 1))
            d = parts_v.setdefault(tgt, np.zeros(nv, np.float32)); d[vid] = np.maximum(d[vid], val)
    parts, notdone = {}, []
    for nm in [k for k in parts_v if k.startswith('marker_')]:      # LAMP-SPECIFIC: side markers come in mirrored pairs
        c = body.P[parts_v[nm] > 0.5].mean(0); mate = [k for k in parts_v if k.startswith('marker_') and k != nm
                                                         and np.linalg.norm(body.P[parts_v[k] > 0.5].mean(0) * [1, 1, -1] - c) < 60]
        if not mate: notdone.append(dict(name=nm, reason='side-view piece with no mirrored piece on the other side (an edit, not a lamp)')); del parts_v[nm]
    lap('B_merge_views_s')
    for nm, d in sorted(parts_v.items()):
        p, why = make_part(body, nm, d)
        if p is None: notdone.append(dict(name=nm, reason=why)); continue
        parts[nm] = p
    lap('C_charts_snap_s')
    # cut the body: all parts at once (they are disjoint); per vertex F = max over parts
    Fall = np.full(nv, -0.5); owner = -np.ones(nv, int); names = list(parts)
    for i, nm in enumerate(names):
        f = parts[nm]['Fv']; w = f > Fall; Fall[w] = f[w]; owner[w] = i
    Fall[Fall == 0] = -1e-6
    touch = (Fall[body.I] > 0).any(1)
    tI = body.I[touch]; tri_owner = owner[tI].max(1)
    attrs = [body.P[tI], body.UV[tI], body.N[tI]]
    keepI = body.I[~touch]
    newP, newUV, newN, newT = [], [], [], []; base = nv
    for i, nm in enumerate(names):
        sel = tri_owner == i; pt = parts[nm]
        ins, outs, seg = split_tris(Fall[tI[sel]], [a[sel] for a in attrs])
        k = len(outs[0]); newP.append(outs[0].reshape(-1, 3)); newUV.append(outs[1].reshape(-1, 2)); newN.append(outs[2].reshape(-1, 3))
        newT.append(base + np.arange(3 * k).reshape(-1, 3)); base += 3 * k
        loops, gap = chain_loops(seg); pt['stats']['loop_stitch_gap_max_mm'] = round(float(gap), 2)
        pt['stats']['loop_closure_mm'] = round(float(np.linalg.norm(loops[0][-1] - loops[0][0])), 2) if loops else None
        pt['loops'] = loops; pt['removed_tris'] = int(sel.sum()); pt['inside_hi'] = ins[0]
        pt['stats']['boundary_loops'] = len(loops)
        if loops: pt['stats']['wobble'] = wobble(loops[0])
        a = ins[0]; pt['area_mm2'] = float(0.5 * np.linalg.norm(np.cross(a[:, 1] - a[:, 0], a[:, 2] - a[:, 0]), axis=1).sum())
        el = np.linalg.norm(body.P[body.I[touch][sel][:, 1]] - body.P[body.I[touch][sel][:, 0]], axis=1)
        pt['stats']['body_edge_mm_median'] = round(float(np.median(el)), 2)
    removed = touch
    lap('D_cut_s')
    lam = []; rec = {}
    for nm in names:
        pt = parts[nm]
        if not pt['loops']: notdone.append(dict(name=nm, reason='no closed boundary loop')); continue
        lens = build_lens2(body, pt, pt['loops'][0])
        dep = DEPTH_RULE(pt['area_mm2']); hs = build_housing(pt, [L_ for L_ in pt['loops'] if np.linalg.norm(np.diff(L_, axis=0), axis=1).sum() > 20], lens, dep)
        lam.append(dict(name='lamp_' + nm, pos=lens['V'] / body.MM + body.c0, nrm=lens['N'], uv=lens['UV'], idx=lens['T'], img_rgb=lens['tex'], rough=0.08))
        lam.append(dict(name='housing_' + nm, pos=hs['V'] / body.MM + body.c0, nrm=hs['N'], uv=None, idx=hs['T'], colour=[0.035, 0.035, 0.04, 1], rough=0.6, double=True))
        Image.fromarray(lens['tex']).save(f'{out}/lens-{nm}.png'); Image.fromarray(pt['stats'].pop('_dbg')).save(f'{out}/chart-{nm}.png')
        pt['stats']['loop_lengths_mm'] = [round(float(np.linalg.norm(np.diff(L_, axis=0), axis=1).sum()), 1) for L_ in pt['loops']]
        vm = {}
        for k, per in seeds.items():
            if k == nm or joined.get(k, {}).get('into') == nm:
                for v, mk in per.items(): vm[v] = vm.get(v, False) | mk
        for v, mk in vm.items(): Image.fromarray((mk * 255).astype(np.uint8)).save(f'{out}/mask-{v}-{nm}.png')
        views_seen = sorted({v for k, per in seeds.items() for v in per if k == nm or joined.get(k, {}).get('into') == nm})
        rec[nm] = dict(views=views_seen, match={v: r_ for k, per in match_rep.items() if k == nm or joined.get(k, {}).get('into') == nm for v, r_ in per.items()},
                       area_cm2=round(pt['area_mm2'] / 100, 1), housing_depth_mm=round(dep, 1), lens_tris=int(len(lens['T'])), housing_tris=int(len(hs['T'])),
                       lens_from_tris=lens['hi_tris'], lens_skirt_tris=lens['skirt_tris'], lens_texture_px=list(lens['tex'].shape[1::-1]), lens_texel_mm=lens['texel_mm'],
                       body_tris_removed=pt['removed_tris'], **pt['stats'])
    lap('E_F_lens_housing_s')
    write_glb(f'{out}/lamps.glb', lam)
    P2 = np.concatenate([body.P] + newP); UV2 = np.concatenate([body.UV] + newUV); N2 = np.concatenate([body.N] + newN); T2 = np.concatenate([keepI] + newT)
    write_glb(f'{out}/body.glb', [dict(name='body', pos=P2 / body.MM + body.c0, nrm=N2, uv=UV2, idx=T2, img_bytes=body.img_bytes, rough=0.35)])
    np.save(f'{out}/removed_faces.npy', np.packbits(removed))
    lap('G_write_s'); st['total_s'] = round(time.time() - t0, 2)
    J = dict(source=os.path.abspath(src), views_with=os.path.abspath(vwith), views_black=os.path.abspath(vblack), length_mm=length_mm, mm_per_unit=body.MM, centre_units=body.c0.tolist(),
             frame='lamps.glb and body.glb are in the source GLB units and axes; mm frame = (p - centre_units) * mm_per_unit',
             rules=dict(cut_inset_mm=INSET_MM, depth='clamp(0.3*sqrt(lens area mm2), 30, 100) mm', skirt_mm=SKIRT_MM, skirt_sink_mm=SINK_MM, snap_band_mm=BAND_MM, smooth_mm=SMOOTH_MM,
                        walls='straight from the exact body cut loop along -n (part mean normal) to depth; back = lens field incl. skirt pushed in by depth'),
             view_pairs=pair_rep, view_registration_silhouette_mm=reg, side_pieces=joined, lamps=rec, not_done=notdone,
             not_done_global=['body.glb keeps only the colour texture (source ORM and normal maps are not copied)', 'lens material is opaque; no glass layer or inner reflector'],
             stages_s=st)
    json.dump(J, open(f'{out}/lamps.json', 'w'), indent=1)
    print(json.dumps(dict(stages=st, lamps={k: (v['views'], v['area_cm2'], v.get('wobble'), v['lens_tris']) for k, v in rec.items()}, not_done=notdone, joined=joined), indent=0))

if __name__ == '__main__':
    a = sys.argv[1:]; i = a.index('--length-mm'); L = float(a[i + 1]); del a[i:i + 2]   # car length in mm, required
    main(*a[:4], L)
