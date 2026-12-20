# How the badge reads, from the car itself (#1373): ray-cast pictures of each end, whatever drew the badge (a decal in the outside's
# maps or a mesh of its own). It reads no stage report.
#   python -I -B badgeview.py <car.glb> <wells/car.json> <out json> --badge <brand id | picture> [--pics <dir>]
# badgegate.py runs it as its view row; its selftest makes a badge that faces the sky and one with a bite out of its rim, and each fails.
# Read dedicated badge meshes when present. On old decals a badge texel is one a respray cannot reach (material map R <= 2),
# outside glass, lamps and reflectors. The factory's body finish also protects the grille, trim and exhausts. Per end:
#   frontal   the head-on picture (orthographic, along the car's length, 1 mm a pixel) holds the badge near the centreline, its face
#             within FACING_DEG of the end, at least SPAN_MM across, and not squashed: its height over width at least SQUASH of the
#             icon's own. A badge that faces the sky or the road (the Rove's decal on the hood's leading edge, 56 deg up) fails here.
#             One exception, at the front only: on a laid-back nose with no upright face at lamp height (badge.nose_is_sloped), a
#             badge mesh may face up to SLOPED_PITCH_MAX_DEG if it lies within CONFORM_DEG of the surface under it; its size and
#             squash are then measured square to its own plane, not foreshortened head-on.
#   rim       the picture square to the badge's own plane (RIM_PX mm a pixel): along the icon's outline (its alpha edge, fitted to the
#             badge's box) the badge's edge lies within EDGE_MM, and just inside it the surface rolls outward by at least TILT_DEG
#             (the shading normal, the normal map decoded in the page's frame). No run of failing outline longer than RUN_MM and
#             at most BAD_SHARE of it failing: a decal's edge stepped in colour texels, or broken by a UV chart seam, fails here.
# Contrast is not judged: it needs the scene's light, which changes with the hour; the judging renders show it.
import sys, os, io, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage as ndi

FACING_DEG, SPAN_MM, SQUASH, CONFORM_DEG = 30.0, 70.0, 0.85, 12.0
RIM_PX, EDGE_MM, INSET_MM, TILT_DEG, RUN_MM, BAD_SHARE = 0.25, 0.75, 0.8, 5.0, 3.0, 0.10
FALLBACK = np.array([255, 89, 0, 255])


def paint_parts(path, length_mm):
    """Paint parts (outside, lamp_*, badge*) in the outside's mm frame with their maps; the outside's frame."""
    import badge as BD, glbw, png16, matmap
    from PIL import Image
    J, B = glbw.load(path); names = [n.get('name', '') for n in J['nodes'] if 'mesh' in n]
    paint = [n for n in names if n == 'outside' or n.startswith('lamp_') or n.startswith('badge')]
    dedicated = any(n.startswith('badge') for n in paint)
    out = []
    for name in paint:
        _, _, m = matmap.read_part(path, name)
        # All geometry still occludes the badge. Only the badge itself (or
        # the decal in a legacy pack) can contribute painted emblem pixels.
        info = m['mat'].get('extras', {}).get('materialTexture', {})
        if (dedicated and not name.startswith('badge')) or info.get('extras', {}).get('usage') == 'body-finish':
            m['material'] = None
        nt = m['mat'].get('normalTexture'); nmap = None
        if nt is not None and m.get('material') is not None:
            raw = BD.view_bytes(J, B, J['images'][J['textures'][nt['index']]['source']]['bufferView'])
            nmap = png16.read(raw).astype(np.float64) / 65535.0 if png16.is16(raw) else np.asarray(Image.open(io.BytesIO(raw)).convert('RGB')).astype(np.float64) / 255.0
        out.append(dict(name=name, pos=m['pos'].astype(np.float64), nrm=BD.unit(m['nrm'].astype(np.float64)), uv=m['uv'].astype(np.float64), idx=m['idx'],
                        material=m.get('material'), mask=m.get('mask'), nmap=nmap, frames=None))
    o = next(p for p in out if p['name'] == 'outside'); frame = BD.frame_of(o['pos'], length_mm)
    for p in out: p['mm'] = BD.to_mm(p['pos'], frame)
    return out


class Scene:
    def __init__(self, parts):
        import open3d as o3d
        self.o3d, self.parts = o3d, parts; self.s = o3d.t.geometry.RaycastingScene(); self.gid = {}
        for i, p in enumerate(parts):
            g = self.s.add_triangles(o3d.core.Tensor(p['mm'].astype(np.float32)), o3d.core.Tensor(p['idx'].astype(np.uint32))); self.gid[int(g)] = i

    def cast(self, O, D, normals=True):
        """Per ray: hit, part index, point (mm), badge texel?, material RGBA, shading normal."""
        import badge as BD, matmap, frames
        r = self.s.cast_rays(self.o3d.core.Tensor(np.c_[O, D].astype(np.float32)))
        t = r['t_hit'].numpy().astype(np.float64); hit = np.isfinite(t); gi = r['geometry_ids'].numpy(); f = r['primitive_ids'].numpy().astype(np.int64)
        b = r['primitive_uvs'].numpy().astype(np.float64); w = np.c_[1 - b.sum(1), b]
        n = len(O); part = np.full(n, -1); pt = O + D * np.where(hit, t, 0)[:, None]
        mat = np.zeros((n, 4)); badge = np.zeros(n, bool); sn = np.zeros((n, 3))
        for k, gid in self.gid.items():
            s = hit & (gi == k)
            if not s.any(): continue
            p = self.parts[gid]; part[s] = gid; tri = p['idx'][f[s]]; ww = w[s]
            uvs = (p['uv'][tri] * ww[:, :, None]).sum(1)
            mat[s] = matmap.sample(p['material'], uvs) if p['material'] is not None else FALLBACK
            blocked = BD.blocked(BD.mask_at(p['mask'], uvs)) if p['mask'] is not None else np.zeros(s.sum(), bool)
            badge[s] = (mat[s][:, 0] <= 2.5) & ~blocked
            if not normals or not badge[s].any(): continue
            N = BD.unit((p['nrm'][tri] * ww[:, :, None]).sum(1))
            if p['nmap'] is not None:
                if p['frames'] is None: p['frames'] = frames.vertex_frames(p['pos'], p['nrm'], p['uv'], p['idx'])
                T, Bt = p['frames']; tv = (T[tri] * ww[:, :, None]).sum(1); bv = (Bt[tri] * ww[:, :, None]).sum(1)
                tn = matmap.sample(p['nmap'], uvs) * 2 - 1
                N = BD.unit(tn[:, :1] * tv + tn[:, 1:2] * bv + tn[:, 2:3] * N)
            sn[s] = N
        return hit, part, pt, badge, mat, sn


def icon_alpha(arg):
    import badge as BD
    path = BD.resolve_badge(arg); alpha, why, _ = BD.load_icon(path)
    if alpha is None: raise SystemExit(f'badgeview: {why}')
    return alpha


def frontal(S, end, L, H, pitch=1.0, half=400.0):
    """The head-on picture of one end: the badge blob's box, facing and the plane its hits lie in."""
    zs = np.arange(-half, half, pitch) + pitch / 2; ys = np.arange(0, H, pitch) + pitch / 2; Z, Y = np.meshgrid(zs, ys[::-1])
    O = np.c_[np.full(Z.size, end * (L / 2 + 600.0)), Y.ravel(), Z.ravel()]; D = np.tile([-end, 0.0, 0.0], (Z.size, 1))
    hit, part, pt, badge, mat, sn = S.cast(O, D, normals=True)
    img = badge.reshape(Z.shape)
    if not img.any(): return None, img
    # With a dedicated emblem, paint_parts excludes every other material.
    # Its visible strokes share one plane even when separated by body paint.
    # Legacy decals still need connected components to isolate them from trim.
    if any(p['name'].startswith('badge') for p in S.parts):
        lab = img.astype(np.int32)
    else:
        lab, _ = ndi.label(img)
    best = None
    area = np.bincount(lab.ravel()) * pitch * pitch
    total_z = np.bincount(lab.ravel(), weights=Z.ravel())
    for k in np.flatnonzero(area[1:] >= 150) + 1:
        a = area[k]
        zc = total_z[k] * pitch * pitch / a
        if abs(zc) > 80: continue
        if best is None or a > best[0]: best = (a, k)
    if best is None: return None, img
    s = (lab == best[1]); sr = s.ravel(); q_all = pt[sr]; n_all = sn[sr]
    c0 = q_all.mean(0); _, _, vt = np.linalg.svd(q_all - c0, full_matrices=False); nrm = vt[2] * np.sign(vt[2][0] * end or 1.0)
    # On a pitched badge, head-on rays hit the deep mounting plinth and side wall (sn perp to face);
    # excluding perpendicular side hits (and preferring the flat face interior) keeps least-squares SVD
    # aligned with the badge's actual face plane rather than tilting toward the plinth.
    for thresh in (0.35, 0.35, 0.95):
        face = np.abs(n_all @ nrm) > thresh
        if face.sum() < 16: continue
        q_f = q_all[face]; cf = q_f.mean(0); _, _, vt = np.linalg.svd(q_f - cf, full_matrices=False)
        nrm = vt[2] * np.sign(vt[2][0] * end or 1.0)
    face = np.abs(n_all @ nrm) > 0.35
    c = q_all[face].mean(0) if face.sum() >= 16 else c0
    rows, cols = np.nonzero(s)
    return dict(area_mm2=float(best[0]), width_mm=float((cols.max() - cols.min() + 1) * pitch), height_mm=float((rows.max() - rows.min() + 1) * pitch),
                centre_mm=c, normal=nrm, facing_deg=float(np.degrees(np.arccos(np.clip(nrm[0] * end, -1, 1))))), img


def plane_picture(S, c, n, span, px=RIM_PX):
    """The picture square to the badge's plane through c (a right, b up as a viewer facing it sees)."""
    import badge as BD
    r, u = BD.site_axes(n); g = np.arange(-span / 2, span / 2, px) + px / 2; A, Bb = np.meshgrid(g, g[::-1])
    O = c + n * 200.0 + A.ravel()[:, None] * r + Bb.ravel()[:, None] * u; D = np.tile(-n, (A.size, 1))
    hit, part, pt, badge, mat, sn = S.cast(O, D)
    # Exclude perpendicular chrome-wall / mounting-plinth side hits (|sn . n| <= 0.2) from the face outline mask.
    face_badge = badge & (np.abs(sn @ n) > 0.2)
    return dict(a=g, badge=face_badge.reshape(A.shape), sn=sn.reshape(A.shape + (3,)), r=r, u=u, n=n, px=px)


def rim(pic, alpha):
    """Fits the icon's alpha to the badge's box in the picture and walks its outline."""
    import badge as BD
    E = pic['badge']; lab, k = ndi.label(ndi.binary_closing(E, np.ones((5, 5), bool)))
    if not k: return dict(pass_=False, why='no badge in the plane picture')
    # the largest blob whose box reaches the centre (a ring's middle is a hole: its box covers the centre, its pixels do not)
    cy, cx = np.array(E.shape) // 2; area = np.bincount(lab.ravel())
    around = [j for j, (by, bx) in enumerate(ndi.find_objects(lab), 1) if by.start < cy + 40 and by.stop > cy - 40 and bx.start < cx + 40 and bx.stop > cx - 40]
    if not around: return dict(pass_=False, why='no badge at the plane picture\'s centre')
    # every blob within that blob's reach (a badge of separate strokes is several blobs)
    rows, cols = np.nonzero(lab == max(around, key=lambda j: area[j])); keep = np.zeros_like(E)
    for j in range(1, k + 1):
        rr, cc = np.nonzero(lab == j)
        if rr.min() > rows.max() + 200 or rr.max() < rows.min() - 200 or cc.min() > cols.max() + 200 or cc.max() < cols.min() - 200: continue
        keep |= (lab == j) & E
    E = keep; rows, cols = np.nonzero(E); px = pic['px']
    ia = alpha > 0.5; ir, ic = np.nonzero(ia); iH, iW = alpha.shape
    # icon pixel (x, y) -> picture pixel, by the two boxes
    sx = (cols.max() - cols.min() + 1) / (ic.max() - ic.min() + 1); sy = (rows.max() - rows.min() + 1) / (ir.max() - ir.min() + 1)
    def to_pic(x, y): return cols.min() + (x - ic.min()) * sx - 0.5, rows.min() + (y - ir.min()) * sy - 0.5
    up = 4; a = ndi.zoom(alpha, up, order=1); inside = a > 0.5
    d = np.where(inside, ndi.distance_transform_edt(inside) - 0.5, -(ndi.distance_transform_edt(~inside) - 0.5)); d = ndi.gaussian_filter(d, 1.0)
    gy, gx = np.gradient(d)
    band = np.abs(d) < 0.6; yy, xx = np.nonzero(band)
    x, y = (xx + 0.5) / up, (yy + 0.5) / up   # icon px
    g = np.c_[gx[yy, xx], gy[yy, xx]]; g /= np.maximum(np.linalg.norm(g, axis=1, keepdims=True), 1e-9)
    X, Y = to_pic(x, y); mm_per_icon = np.sqrt(sx * sy) * px
    # thin the outline to one point per RIM_PX * 2 mm
    key = np.floor(np.c_[X, Y] / 2).astype(np.int64); _, first = np.unique(key[:, 0] * 1_000_003 + key[:, 1], return_index=True)
    X, Y, g = X[first], Y[first], g[first]
    out_dir = -g * np.array([1.0, 1.0])   # outward in picture pixels (y down), as icon pixels are
    # edge: distance from each outline point to the badge mask's edge
    edge = E ^ ndi.binary_erosion(E); de = ndi.distance_transform_edt(~edge) * px
    Xi, Yi = np.clip(np.round(X).astype(int), 0, E.shape[1] - 1), np.clip(np.round(Y).astype(int), 0, E.shape[0] - 1)
    edge_err = de[Yi, Xi]
    # tilt just inside: the shading normal's lean along the outward direction
    step = INSET_MM / px; Xin, Yin = X - out_dir[:, 0] * step, Y - out_dir[:, 1] * step
    Xn, Yn = np.clip(np.round(Xin).astype(int), 0, E.shape[1] - 1), np.clip(np.round(Yin).astype(int), 0, E.shape[0] - 1)
    sn = pic['sn'][Yn, Xn]; ow = out_dir[:, :1] * pic['r'] - out_dir[:, 1:] * pic['u']   # picture y runs down, u up
    lean = np.degrees(np.arcsin(np.clip((sn * ow).sum(1), -1, 1))); inside_ok = E[Yn, Xn]
    bad = (edge_err > EDGE_MM) | (lean < TILT_DEG) | ~inside_ok
    # runs along the outline: order the points by walking nearest neighbours
    from scipy.spatial import cKDTree
    pts = np.c_[X, Y] * px; distances, neighbors = cKDTree(pts).query(pts, k=8); left = np.ones(len(pts), bool); i = 0
    runs = []; cur = 0.0
    while left.any():
        if not left[i]: i = int(np.nonzero(left)[0][0]); cur = 0.0
        left[i] = False
        cur = cur + 2 * px if bad[i] else 0.0; runs.append(cur)
        dd, jj = distances[i], neighbors[i]
        nxt = [j for dist, j in zip(dd, jj) if j < len(pts) and left[j] and dist < 4 * px * 2]
        if nxt: i = nxt[0]
        elif left.any(): i = int(np.nonzero(left)[0][0]); cur = 0.0
    run = float(max(runs)) if runs else 0.0; share = float(bad.mean())
    ok = run <= RUN_MM and share <= BAD_SHARE
    return dict(pass_=bool(ok), outline_points=int(len(pts)), edge_mm_p95=round(float(np.percentile(edge_err, 95)), 2), lean_deg_p10=round(float(np.percentile(lean, 10)), 1),
                bad_share=round(share, 3), longest_bad_run_mm=round(run, 1), icon_mm_per_px=round(float(mm_per_icon), 3),
                why=(f'the rim is whole: edge within {EDGE_MM} mm and rolling out at least {TILT_DEG:.0f} deg along {1 - share:.0%} of the outline' if ok
                     else f'the rim is broken: {share:.0%} of the outline fails (edge off by over {EDGE_MM} mm, or not rolling out), longest run {run:.1f} mm'),
                _pics=(E, bad, X, Y))


def on_sloped_nose(parts, end, fr, end_height):
    """A dedicated badge mesh lying on a laid-back nose: faces up past the upright limit, no upright face at lamp height, and within
    CONFORM_DEG of the outside straight behind it."""
    import badge as BD
    n = fr['normal']; o = next(p for p in parts if p['name'] == 'outside')
    if not any(p['name'].startswith('badge') for p in parts) or o['mask'] is None: return False
    if not (BD.PITCH_MAX_DEG < fr['facing_deg'] <= BD.SLOPED_PITCH_MAX_DEG and n[1] > 0): return False
    S = BD.Surface(o['mm'], o['idx'], o['uv'], o['mask']); lamps = BD.lamp_height(S, end, 1)
    if not BD.nose_is_sloped(S, end, 0.55 * end_height if lamps is None else lamps): return False
    r, u = BD.site_axes(n); off = BD.disc(40.0)
    hit, _, fn, _ = S.cast(fr['centre_mm'] + n * 40.0 + off[:, :1] * r + off[:, 1:] * u, np.tile(-n, (len(off), 1)))
    if hit.sum() < 0.8 * len(off): return False
    under = BD.unit((fn[hit] * np.where(fn[hit] @ n < 0, -1.0, 1.0)[:, None]).sum(0))
    return bool(np.degrees(np.arccos(np.clip(under @ n, -1, 1))) <= CONFORM_DEG)


def judge(car, wells, badge_arg, expect=True, pics=None, rear_arg=None):
    import badge as BD
    length = float(os.environ['CAR_MM']); w = json.load(open(wells)); fs = 1.0 if w.get('front_is', 'x>0') == 'x>0' else -1.0
    parts = paint_parts(car, length); S = Scene(parts); o = next(p for p in parts if p['name'] == 'outside')
    L = np.ptp(o['mm'][:, 0]); H = np.ptp(o['mm'][:, 1])
    rows = {}
    for name, end in (('front', fs), ('rear', -fs)):
        fr, img = frontal(S, end, L, H)
        if pics: save(f'{pics}/{name}-frontal.png', img)
        if fr is None:
            rows[name] = dict(pass_=not expect, why='no badge at this end' if expect else 'not present (no brand)'); continue
        if not expect: rows[name] = dict(pass_=False, why='a badge on a car with no brand'); continue
        alpha = icon_alpha(rear_arg if name == 'rear' and rear_arg else badge_arg)
        ia = alpha > 0.5; ir, ic = np.nonzero(ia); icon_aspect = (np.ptp(ir) + 1) / (np.ptp(ic) + 1)
        eh = float(w.get('end_heights_mm', {}).get('x>0' if end > 0 else 'x<0', H))
        sloped = name == 'front' and on_sloped_nose(parts, end, fr, eh)
        width, height = fr['width_mm'], fr['height_mm']
        if sloped:   # head-on foreshortens a laid-back face by cos(pitch): measure square to its plane
            flat = plane_picture(S, fr['centre_mm'], fr['normal'], 2.5 * max(width, height), px=1.0)['badge']
            lab, _ = ndi.label(ndi.binary_closing(flat, np.ones((5, 5), bool))); rows_, cols_ = np.nonzero(flat & (lab > 0))
            if len(rows_): width, height = float(cols_.max() - cols_.min() + 1), float(rows_.max() - rows_.min() + 1)
        squash = (height / width) / icon_aspect; span = max(width, height)
        okf = (fr['facing_deg'] <= FACING_DEG or sloped) and span >= SPAN_MM and squash >= SQUASH
        front_row = dict(pass_=bool(okf), facing_deg=round(fr['facing_deg'], 1), width_mm=round(width, 1), height_mm=round(height, 1), squash=round(float(squash), 2), sloped_nose=sloped,
                         centre_mm=np.round(fr['centre_mm'], 1).tolist(),
                         why=f'seen head-on: faces {fr["facing_deg"]:.0f} deg off the end, {span:.0f} mm across, height over width {squash:.2f} of the icon\'s'
                         + ('' if okf else f' (want at most {FACING_DEG:.0f} deg, at least {SPAN_MM:.0f} mm and {SQUASH})'))
        # The frontal search is only 800 mm wide. A blob spanning half of
        # that area is body trim, or too large to isolate with this camera.
        if span > 400:
            rows[name] = dict(pass_=False, why='badge spans more than half the inspection window')
            continue
        pic = plane_picture(S, fr['centre_mm'], fr['normal'], 1.5 * span)
        rr = rim(pic, alpha); walked = rr.pop('_pics', None)   # none when there was no outline to walk: the row still fails with its reason
        if pics and walked: save_rim(f'{pics}/{name}-rim.png', *walked)
        rows[name] = dict(pass_=bool(okf and rr['pass_']), frontal=front_row, rim={k: v for k, v in rr.items() if k != 'pass_'} | dict(pass_=rr['pass_']),
                          why='; '.join(x['why'] for x in (front_row, rr) if not x['pass_']) or 'reads head-on with a whole rim')
    out = {k: strip(v) for k, v in rows.items()}
    ok = all(v['pass_'] for v in rows.values())
    return dict(expect=bool(expect), PASS=bool(ok), rows=out, why='; '.join(f'{k}: {v["why"]}' for k, v in rows.items() if not v['pass_']) or 'both badges read head-on with whole rims')


def strip(v):
    if isinstance(v, dict): return {('pass' if k == 'pass_' else k): strip(x) for k, x in v.items()}
    return v


def save(path, img):
    from PIL import Image
    Image.fromarray((img * 255).astype(np.uint8)).save(path)


def save_rim(path, E, bad, X, Y):
    from PIL import Image
    rgb = np.dstack([E * 160] * 3).astype(np.uint8)
    for x, y, b in zip(X, Y, bad):
        xi, yi = int(round(x)), int(round(y))
        if 0 <= yi < rgb.shape[0] and 0 <= xi < rgb.shape[1]: rgb[max(yi - 1, 0):yi + 2, max(xi - 1, 0):xi + 2] = (230, 40, 40) if b else (40, 200, 80)
    Image.fromarray(rgb).save(path)


def main(argv):
    def opt(k):
        if k not in argv: return None
        i = argv.index(k); v = argv[i + 1]; del argv[i:i + 2]; return v
    badge_arg, pics, rear_arg = opt('--badge'), opt('--pics'), opt('--rear-badge')
    if len(argv) != 3: sys.exit('usage: badgeview.py <car.glb> <wells/car.json> <out json> [--badge <brand id | picture>] [--rear-badge <picture>] [--pics <dir>]')
    car, wells, out = argv
    if pics: os.makedirs(pics, exist_ok=True)
    g = judge(car, wells, badge_arg, expect=bool(badge_arg), pics=pics, rear_arg=rear_arg)
    json.dump(g, open(out, 'w'), indent=1); print(json.dumps(dict(PASS=g['PASS'], why=g['why'])))


if __name__ == '__main__':
    main(sys.argv[1:])
