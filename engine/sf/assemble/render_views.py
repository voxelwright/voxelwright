# Exact orthographic front, rear, left and right views of a body GLB, ray cast on the CPU (#2096).
#   python -I render_views.py <body.glb> <out dir> [--size 2048] [--margin-mm 60]     CAR_MM set
#   python -I render_views.py --selftest <scratch dir>                                 (engine/test/car-detail.mjs)
# Writes <view>.png on white and ortho_meta.json: each view's camera (cutlamps.Cam: A = su, sv, tu, tv in px and body mm), the body
# frame it was taken in (origin, mm_per_unit), mm_per_px and bounds. Key colours painted on these views lie on the mesh with no
# perspective, so lampmask.py takes the cameras from this file and fits none.
import sys, os, json, hashlib
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from PIL import Image
from scipy import ndimage as ndi, optimize
import cutlamps as CL
import projection

META = 'ortho_meta.json'


def load_body(path, length_mm):
    """cutlamps.Body of the GLB's first part (the one lampmask.py reads), and whether it has a colour texture."""
    m = CL.read_glb(path)[0]
    textured = 'uv' in m and 'img_bytes' in m
    if 'nrm' not in m:
        tri = m['pos'][m['idx']]; face = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
        m['nrm'] = np.zeros_like(m['pos'])
        for k in range(3): np.add.at(m['nrm'], m['idx'][:, k], face)
    if 'uv' not in m: m['uv'] = np.zeros((len(m['pos']), 2))
    return CL.Body(m, length_mm, geometry_only=not textured), textured


def cameras(body, size, margin_mm):
    """One square canvas and one scale for all four views, the body's box centred."""
    lo, hi = body.P.min(0), body.P.max(0)
    mm_per_px = float((hi - lo).max() + 2 * margin_mm) / size
    s, c, mid = 1.0 / mm_per_px, (size - 1) / 2, (lo + hi) / 2
    return {v: CL.Cam(v, [s, s, c - s * float(mid @ r), c + s * float(mid @ CL.UP)]) for v, (_, r) in CL.VIEWS.items()}, mm_per_px


def render(body, cam, size, textured):
    vv, uu = np.mgrid[0:size, 0:size].astype(np.float64)          # pixel centres are the integers, as lampmask samples them
    O, D = cam.rays(uu.ravel(), vv.ravel()); hit = CL.cast(body.scn, O, D)
    on = np.isfinite(hit['t_hit']); pid = hit['primitive_ids'][on].astype(np.int64); bc = hit['primitive_uvs'][on]
    n = body.bary(pid, bc, body.N); n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    key = cam.t + 0.6 * CL.UP + 0.25 * cam.r; key /= np.linalg.norm(key)
    lit = np.abs(n @ key)[:, None]
    rgb = np.ones((size * size, 3), np.float32)
    rgb[on] = body.colour(pid, bc) * (0.7 + 0.3 * lit) if textured else np.repeat(0.2 + 0.55 * lit, 3, 1)
    return np.clip(rgb.reshape(size, size, 3) * 255 + 0.5, 0, 255).astype(np.uint8)


def write_views(body_path, out_dir, length_mm, size=2048, margin_mm=60.0):
    body, textured = load_body(body_path, length_mm)
    cams, mm_per_px = cameras(body, size, margin_mm)
    os.makedirs(out_dir, exist_ok=True)
    meta = dict(version=1, projection='orthographic', length_mm=length_mm, source=os.path.basename(body_path),
                source_sha256=projection.digest(body_path), origin=body.c0.tolist(), mm_per_unit=float(body.MM),
                width=size, height=size, mm_per_px=mm_per_px, up=CL.UP.tolist(), views={})
    for v, cam in cams.items():
        path = f'{out_dir}/{v}.png'
        Image.fromarray(render(body, cam, size, textured)).save(path)
        a, b = body.P @ cam.r, body.P @ CL.UP
        meta['views'][v] = dict(toward=cam.t.tolist(), right=cam.r.tolist(), A=cam.A.tolist(), sha256=projection.digest(path),
                                bounds_mm=dict(right=[float(a.min()), float(a.max())], up=[float(b.min()), float(b.max())]))
    with open(f'{out_dir}/{META}', 'w') as f: json.dump(meta, f, indent=1)
    return meta


def cameras_for(meta_path, body, mesh_dir):
    """The meta's cameras in `body`'s frame (mm about its own centre), after checking the views are the ones it describes."""
    with open(meta_path) as f: meta = json.load(f)
    length = float(os.environ['CAR_MM'])
    if meta.get('version') != 1 or meta.get('projection') != 'orthographic':
        raise SystemExit(f'{meta_path}: not an orthographic view record')
    if abs(meta['length_mm'] - length) > 0.5:
        raise SystemExit(f'{meta_path}: rendered for a {meta["length_mm"]} mm car, CAR_MM is {length}')
    scale = meta['mm_per_unit'] / body.MM                          # P_render = P_body * scale + shift
    shift = (body.c0 - np.array(meta['origin'])) * meta['mm_per_unit']
    out = {}
    for v, (_, r) in CL.VIEWS.items():
        view = meta['views'][v]
        if projection.digest(f'{mesh_dir}/{v}.png') != view['sha256']:
            raise SystemExit(f'{mesh_dir}/{v}.png is not the picture {meta_path} describes; render the views again')
        su, sv, tu, tv = view['A']
        out[v] = CL.Cam(v, [su * scale, sv * scale, tu + su * float(shift @ r), tv - sv * float(shift @ CL.UP)])
    return out


def key_fit(ref, img):
    """cutlamps.fit_frame's (scale, dx, dy) for a repainted orthographic render. It starts from the outlines on white (or from no
    change) and polishes on edges: fit_frame's 10 px coarse grid misses the thin edges of a clean render."""
    H, W = ref.shape[:2]; c = np.array([(W - 1) / 2, (H - 1) / 2])
    def box(a):
        ys, xs = np.nonzero(ndi.binary_opening(np.abs(a - 1).max(-1) > 0.03, iterations=2))
        return np.array([xs.min(), ys.min()], float), np.array([xs.max(), ys.max()], float)
    er, ei = CL.edges(ref), CL.edges(img); yy, xx = np.mgrid[0:H:2, 0:W:2].astype(float); tgt = er[::2, ::2]
    def score(q):
        at = [q[0] * (yy - H / 2) + H / 2 + q[2], q[0] * (xx - W / 2) + W / 2 + q[1]]     # fit_frame's centre
        return CL.ncc(ndi.map_coordinates(ei, at, order=1, mode='constant'), tgt)
    (r0, r1), (i0, i1) = box(ref), box(img)
    s = float(np.mean((i1 - i0) / (r1 - r0)))
    mid = np.array([W / 2, H / 2])
    shift = (i0 + i1) / 2 - mid - s * ((r0 + r1) / 2 - mid)
    start = max(([1.0, 0.0, 0.0], [s, *shift]), key=score)
    simplex = np.array(start) + np.vstack([np.zeros(3), np.diag([0.004, 1.5, 1.5])])
    q = optimize.minimize(lambda q: -score(q), start, method='Nelder-Mead',
                          options=dict(initial_simplex=simplex, xatol=1e-3, fatol=1e-6, maxiter=300)).x
    return q, dict(scale=round(float(q[0]), 4), dx=round(float(q[1]), 1), dy=round(float(q[2]), 1), ncc=round(score(q), 3))


# ---------------- selftest: a sloped, curved car and a tail lamp painted on its rear view
L_MM, W_MM, H_MM = 4600.0, 1900.0, 1250.0
LAMP_Y, LAMP_Z = (850.0, 1010.0), (380.0, 760.0)          # height over the floor, distance off the centre line


def _car():
    """Six grids: a tail that slopes 260 mm forward toward its top and bows 120 mm in plan, a raked nose. One UV tile a face, the rear's large."""
    def rear(y, z): return -L_MM / 2 + 260 * (y / H_MM) ** 2 + 120 * (2 * z / W_MM) ** 2
    def front(y, z): return L_MM / 2 - 420 * (y / H_MM) ** 2 - 90 * (2 * z / W_MM) ** 2
    def x_at(s, y, z): return rear(y, z) + s * (front(y, z) - rear(y, z))
    a, b = lambda t: H_MM * t, lambda t: W_MM * (t - 0.5)
    faces = [  # (position of (p, q) in 0..1, UV tile x, y, w, h)
        (lambda p, q: (rear(a(q), b(p)), a(q), b(p)), (0.01, 0.01, 0.58, 0.58)),
        (lambda p, q: (front(a(q), b(1 - p)), a(q), b(1 - p)), (0.61, 0.01, 0.38, 0.28)),
        (lambda p, q: (x_at(p, a(q), W_MM / 2), a(q), W_MM / 2), (0.01, 0.61, 0.48, 0.18)),
        (lambda p, q: (x_at(1 - p, a(q), -W_MM / 2), a(q), -W_MM / 2), (0.51, 0.61, 0.48, 0.18)),
        (lambda p, q: (x_at(p, H_MM, b(1 - q)), H_MM, b(1 - q)), (0.01, 0.81, 0.48, 0.18)),
        (lambda p, q: (x_at(p, 0.0, b(q)), 0.0, b(q)), (0.51, 0.81, 0.48, 0.18))]
    n = 48; P, U, I = [], [], []
    for at, (tx, ty, tw, th) in faces:
        base = len(P)
        for j in range(n + 1):
            for i in range(n + 1): P.append(at(i / n, j / n)); U.append((tx + tw * i / n, ty + th * (1 - j / n)))
        for j in range(n):
            for i in range(n):
                k = base + j * (n + 1) + i; I += [(k, k + 1, k + n + 2), (k, k + n + 2, k + n + 1)]
    P, I = np.array(P), np.array(I)
    tri = P[I]; face = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]); N = np.zeros_like(P)
    for k in range(3): np.add.at(N, I[:, k], face)
    N /= np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-12)
    return P / 1000.0, N, np.array(U), I


def _paint_lamp(img, hit_points):
    """Key blue where a pixel's ray meets the tail lamp's region on the rear of the body (both sides)."""
    y, z, x = hit_points[..., 1] + H_MM / 2, np.abs(hit_points[..., 2]), hit_points[..., 0]
    out = img.copy()
    out[(x < -L_MM / 4) & (y > LAMP_Y[0]) & (y < LAMP_Y[1]) & (z > LAMP_Z[0]) & (z < LAMP_Z[1])] = (0, 0, 255)
    return out


def _cast_points(body, O, D, size):
    t = CL.cast(body.scn, O, D)['t_hit']
    return (O + np.where(np.isfinite(t), t, 0)[:, None] * D).reshape(size, size, 3), np.isfinite(t).reshape(size, size)


def _lamp_error(d, name, key_dir, mesh_dir, flags=()):
    """Runs lampmask.main as the graph does; the worst of the two lamps' vertical centre error in mm, on the atlas."""
    import lampmask as LM
    body_p, car_p = f'{d}/body.glb', f'{d}/car.glb'
    png, cache = f'{d}/{name}.png', f'{d}/{name}.npz'
    LM.main([body_p, car_p, key_dir, mesh_dir, cache, png, f'{d}/{name}.json', f'{d}/{name}-debug.png', '--project', 'glass', *flags])
    car = [p for p in CL.read_glb(car_p) if p['name'] == 'outside'][0]
    body = load_body(body_p, L_MM)[0]
    P = (car['pos'] - body.c0) * body.MM
    ids = LM.raster_ids(car['uv'], car['idx'], LM.SIZE)
    yy, xx, _, pt, _ = LM.texel_points(P, car['nrm'], car['uv'], car['idx'], ids, LM.SIZE)
    on = np.asarray(Image.open(png))[yy, xx, 2] > 127
    worst = 0.0
    for side in (-1, 1):
        y = pt[on & (pt[:, 2] * side > 0) & (pt[:, 0] < -L_MM / 4), 1] + H_MM / 2
        if not len(y): return None, False
        worst = max(worst, abs((y.min() + y.max()) / 2 - sum(LAMP_Y) / 2))
    out = [p for p in CL.read_glb(car_p) if p['name'] == 'outside'][0]
    reused = projection.load(cache, body_p, out, LM.SIZE, mesh_dir, key_dir) is not None
    return round(float(worst), 2), reused


def selftest(d, size=1024):
    os.environ['CAR_MM'] = str(L_MM)
    os.makedirs(d, exist_ok=True)
    P, N, U, I = _car()
    for name, path in (('body', 'body.glb'), ('outside', 'car.glb')):
        CL.write_glb(f'{d}/{path}', [dict(name=name, pos=P, nrm=N, uv=U, idx=I)])
    mesh, key, drift = f'{d}/mesh', f'{d}/key', f'{d}/drift'
    meta = write_views(f'{d}/body.glb', mesh, L_MM, size=size)
    body = load_body(f'{d}/body.glb', L_MM)[0]
    cams = cameras_for(f'{mesh}/{META}', body, mesh)
    for k in (key, drift): os.makedirs(k, exist_ok=True)
    vv, uu = np.mgrid[0:size, 0:size].astype(np.float64)
    for v, cam in cams.items():
        img = np.asarray(Image.open(f'{mesh}/{v}.png').convert('RGB'))
        if v == 'rear':
            O, D = cam.rays(uu.ravel(), vv.ravel())
            img = _paint_lamp(img, _cast_points(body, O, np.broadcast_to(D, O.shape), size)[0])
        Image.fromarray(img).save(f'{key}/{v}.png')
        # an image editor that hands the picture back a few pixels off: the key view's own fit must undo it
        Image.fromarray(np.roll(img, (3, -4), (0, 1))).save(f'{drift}/{v}.png')
    ortho_mm, reused = _lamp_error(d, 'ortho', key, mesh)
    drift_mm = _lamp_error(d, 'drift', drift, mesh)[0]
    snap_mm = _lamp_error(d, 'snap', key, mesh, ['--ortho-meta', f'{mesh}/{META}', '--sam-snap', '--cpu-fallback'])[0]
    with open(f'{d}/snap.json') as f: snap_mode = json.load(f)['sam_snap']['mode']
    # a view changed after its record was written is refused
    other = f'{d}/stale'; os.makedirs(other, exist_ok=True)
    for v in CL.VIEWS: Image.open(f'{key}/{v}.png').save(f'{other}/{v}.png')
    try: cameras_for(f'{mesh}/{META}', body, other); stale_refused = False
    except SystemExit: stale_refused = True
    # The control: the same car and paint seen by a pinhole camera 6 m away, registered the legacy way (no ortho_meta.json).
    pmesh, pkey = f'{d}/pmesh', f'{d}/pkey'
    for k in (pmesh, pkey): os.makedirs(k, exist_ok=True)
    half = (L_MM + 200) / 2
    for v, (t, r) in CL.VIEWS.items():
        eye = t * 6000.0
        a = (uu.ravel() / (size - 1) * 2 - 1) * half; b = (1 - vv.ravel() / (size - 1) * 2) * half
        D = a[:, None] * r + b[:, None] * CL.UP - eye; D /= np.linalg.norm(D, axis=1, keepdims=True)
        pts, on = _cast_points(body, np.broadcast_to(eye, D.shape), D, size)
        img = np.full((size, size, 3), 255, np.uint8)
        n = np.clip(0.35 + 0.5 * np.abs(pts[..., 0]) / (L_MM / 2), 0, 1)
        img[on] = np.repeat((n[on] * 200).astype(np.uint8)[:, None], 3, 1)
        Image.fromarray(img).save(f'{pmesh}/{v}.png')
        Image.fromarray(_paint_lamp(img, pts) if v == 'rear' else img).save(f'{pkey}/{v}.png')
    perspective_mm = _lamp_error(d, 'perspective', pkey, pmesh)[0]
    return dict(views=sorted(meta['views']), mm_per_px=round(meta['mm_per_px'], 3), ortho_mm=ortho_mm, drift_mm=drift_mm,
                snap_mm=snap_mm, snap_mode=snap_mode, stale_refused=stale_refused, perspective_mm=perspective_mm, projection_reused=reused)


def main(args):
    if args[:1] == ['--selftest']:
        import contextlib
        with contextlib.redirect_stdout(sys.stderr): result = selftest(args[1])
        print(json.dumps(result)); return
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument('body'); ap.add_argument('out'); ap.add_argument('--size', type=int, default=2048)
    ap.add_argument('--margin-mm', type=float, default=60.0)
    a = ap.parse_args(args)
    meta = write_views(a.body, a.out, float(os.environ['CAR_MM']), a.size, a.margin_mm)
    print(json.dumps(dict(out=a.out, size=a.size, mm_per_px=round(meta['mm_per_px'], 3))))


if __name__ == '__main__': main(sys.argv[1:])
