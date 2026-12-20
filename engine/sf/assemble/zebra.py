# Zebra (reflection-line) check for a car GLB (#976). Measures how far reflection lines on paint and glass stray from a
# smooth curve, from the mesh's shading normals (vertex normals, plus its normal map unless --no-nmap).
#   python -I zebra.py <car.glb> <tag> <out dir> [--no-nmap] [--control] [--views side,front34] [--wheels <wheels.json>] [--wells <wells/car.json>]
#                      [--frame-of <glb>]   (cameras and tyres placed from that GLB's bounds: the source seen along the car's rays)
# --wells: the car's front end (wells.py's front_is) points the views and stands the tyres; without it FRONT (env, default x>0) does.
# --wheels: the game's tyres (wheels.json's default radius, width and centre per wheel, as render5.py stands them) go into the scene as
#   plain cylinders that hide what is behind them and are never paint (#976). The body has no wheels: without them the empty arches'
#   liner and suspension detail is read as paint on a car whose paint is as dark as the liner (the patrol: 47K of its 47K side crease
#   pixels were mostly inside the arches), which no player sees.
# --control: replace every vertex normal by the normal of a heavily smoothed copy (1000 rounds of one-ring averaging over
#   the welded mesh) and drop the normal map: the analytically smooth reference a person sees as clean.
# Rules (same for every car; nothing hand-marked):
#   paint  = on a GLB whose `outside` part has extras.materialTexture: its R channel (the paint mask) > 127, off glass and the mask
#            map's lamps and reflectors (parts without a material map are not paint). Colour and shading say nothing about it (#2098:
#            by colour, a shaded or glared body measured a third of its paint and passed on it);
#            without one (the faired source): base colour within 0.15 (RGB) of the body's dominant colour (mode of an 8-level histogram
#            over all views). `paint_mask_source` says which: "material" or "colour";
#   glass  = nodes named pane*, or texels with extras.maskTexture R >= 0.5 (uncut cars after lampmask); if a car has neither,
#            dark (lum < .55) grey non-paint (chroma < .12) pixels above half height that do not face up (|n.up| < .9), in >= 0.04 m2 pieces;
#   excluded = within 8 mm of anything not in the region, of a depth jump (silhouette, edge, gap), or of a crease (normals
#            10 mm apart differ by more than 15 deg: character lines, handles, gaps, edges); pieces under 100 x 100 mm skipped.
#   fit    = local quadratic of the normal field over a 200 mm box on the car, inside each piece; the wobble is the angle
#            between the normal and the fit (deg); stripe edges (reflection elevation in 4 deg stripes, and azimuth) stray
#            from the fit's iso-line by (phase - fit phase) / |grad fit phase| (mm on the surface, capped at 100 mm).
#   verdict: PASS when every region/view with >= 0.05 m2 measured has stripe-edge stray p95 <= 15 mm (the degrees are
#            reported; they separate faulty from clean less well, because large-scale shape leaks into them).
#   edge_450mm_p95 (paint, diagnostic only, no verdict): the same stripe-edge stray against a fit over a 450 mm box, so waves about
#            as long as the gate's window, which its local quadratic follows, still show (#2098).
#   fit window 150 mm: control vs faulty separated best of 150/200 (control edge p95 <= 12.3 mm, faulty >= 25.8 mm).
import sys, os, io, json, struct, time, math
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d
from scipy import ndimage, sparse
from PIL import Image
import glbx, frames
from concurrent.futures import ThreadPoolExecutor

LIMIT_EDGE_MM_P95 = float(os.environ.get('ZEBRA_LIMIT_EDGE_MM_P95', '15'))
CAR_MM = float(os.environ['CAR_MM']) if 'CAR_MM' in os.environ else None; FRONT = os.environ.get('FRONT', 'x>0')   # the default front end when no --wells is given
WIN_MM, EXCL_MM, CREASE_MM, CREASE_DEG, MIN_PIECE_MM, STRIPE_DEG = 150.0, 8.0, 10.0, 15.0, 100.0, 4.0
LONG_WIN_MM = 450.0
RES = (1600, 900)

def weld(pos, eps):
    q = np.round(pos / eps).astype(np.int64); _, inv = np.unique(q, axis=0, return_inverse=True); return inv.ravel()

def smooth_normals(part, rounds=100):
    pos, idx = part['pos'], part['idx']; ext = np.ptp(pos, axis=0).max(); w = weld(pos, ext * 1e-5); nu = w.max() + 1
    f = w[idx]; r = np.concatenate([f[:, 0], f[:, 1], f[:, 2], f[:, 1], f[:, 2], f[:, 0]])
    c = np.concatenate([f[:, 1], f[:, 2], f[:, 0], f[:, 0], f[:, 1], f[:, 2]])
    A = sparse.csr_matrix((np.ones(len(r)), (r, c)), shape=(nu, nu)); A.data[:] = 1; A = A + sparse.identity(nu)
    A = sparse.diags(1 / np.asarray(A.sum(1)).ravel()) @ A
    e1 = pos[idx[:, 1]] - pos[idx[:, 0]]; e2 = pos[idx[:, 2]] - pos[idx[:, 0]]; fn = np.cross(e1, e2)
    n = np.zeros((nu, 3))
    for k in range(3): np.add.at(n, f[:, k], fn)
    n /= np.linalg.norm(n, axis=1, keepdims=True).clip(1e-12)
    for _ in range(rounds): n = A @ n; n /= np.linalg.norm(n, axis=1, keepdims=True).clip(1e-12)
    part['nrm'] = n[w]; part['nmap'] = None

def tangents(part):
    """The game's per-vertex tangent frame (frames.py: the engine's own vertexTangentFrames, which husk-pack ships), so the gates
    decode a normal map exactly as the page does (#976). Sets part['tan'] and part['bit'] (unit, per vertex)."""
    part['tan'], part['bit'] = frames.vertex_frames(part['pos'], part['nrm'], part['uv'], part['idx'])

def sample(img, uv, bilinear=True):
    H, W = img.shape[:2]; x = (uv[:, 0] % 1) * W - 0.5; y = (uv[:, 1] % 1) * H - 0.5
    if not bilinear: return img[np.clip(np.round(y).astype(int), 0, H - 1), np.clip(np.round(x).astype(int), 0, W - 1)]
    x0 = np.floor(x).astype(int); y0 = np.floor(y).astype(int); fx = (x - x0)[:, None]; fy = (y - y0)[:, None]
    g = lambda yy, xx: img[np.clip(yy, 0, H - 1), np.clip(xx, 0, W - 1)]
    return (g(y0, x0) * (1 - fx) + g(y0, x0 + 1) * fx) * (1 - fy) + (g(y0 + 1, x0) * (1 - fx) + g(y0 + 1, x0 + 1) * fx) * fy

def _body_parts(parts):
    return [p for p in parts if not any(s in p['name'].lower() for s in ('wheel', 'cabin', 'cylinder'))]

def material_maps(path):
    """One dict per glbx.read part (a node's primitive, in node order): `paintmap`, where its extras.materialTexture marks paint
    (R > 127), and `lampmap`, where its extras.maskTexture marks a lamp or reflector (G, B, A); either only when the map is there."""
    b = open(path, 'rb').read(); off = 12; J = B = None
    while off < len(b):
        ln, ty = struct.unpack_from('<II', b, off)
        if ty == 0x4E4F534A: J = json.loads(b[off + 8:off + 8 + ln])
        elif ty == 0x004E4942: B = memoryview(b)[off + 8:off + 8 + ln]
        off += 8 + ln
    def rgba(tex):
        v = J['bufferViews'][J['images'][J['textures'][tex['index']]['source']]['bufferView']]; o = v.get('byteOffset', 0)
        im = Image.open(io.BytesIO(B[o:o + v['byteLength']])); a = np.array(im.convert('RGBA'))
        if 'A' not in im.getbands(): a[..., 3] = 0   # no alpha channel: no reflectors
        return a
    out = []
    for node in J['nodes']:
        if 'mesh' not in node: continue
        for p in J['meshes'][node['mesh']]['primitives']:
            ex = (J['materials'][p['material']] if 'material' in p else {}).get('extras') or {}; m = {}
            if 'materialTexture' in ex: m['paintmap'] = rgba(ex['materialTexture'])[..., 0] > 127
            if 'maskTexture' in ex: m['lampmap'] = (rgba(ex['maskTexture'])[..., 1:] > 127).any(-1)
            out.append(m)
    return out

def load(path, control, use_nmap, *, colours=True):
    raw = glbx.read(path, normal_maps=use_nmap and not control, colours=colours)
    for p, m in zip(raw, material_maps(path), strict=True): p.update(m)
    parts = _body_parts(raw)
    for p in parts:
        if 'nrm' not in p or control: smooth_normals(p, 1000 if control else 0)
        if not use_nmap: p['nmap'] = None
        if use_nmap and p['nmap'] is not None and os.environ.get('ZEBRA_NMAP_NPY'): p['nmap'] = np.load(os.environ['ZEBRA_NMAP_NPY'])  # float map (diagnostic)
        if p['nmap'] is not None and 'uv' in p: tangents(p)
        p['glass'] = p['name'].lower().startswith('pane')
    return parts

def tyres(path, lo, hi, MM, front):
    """The default tyres of a wheels.json in the GLB's frame (x along the car, y up, z to the right when the front is +x), as render5.py places them."""
    wh = json.load(open(path)); fs = 1 if front == 'x>0' else -1; xc, zc = (lo[0] + hi[0]) / 2, (lo[2] + hi[2]) / 2; out = []
    for key, w in wh['wheels'].items():
        R, Wd = w['radius_mm']['default'], w['width_mm']['default']; side = 1 if key.endswith('right') else -1
        c = o3d.geometry.TriangleMesh.create_cylinder(radius=R / MM, height=Wd / MM, resolution=64, split=1)
        c.translate((xc + w.get('default_centre_x_mm', w['arch_centre_mm'][0]) / MM, lo[1] + w.get('default_centre_y_mm', w['arch_centre_mm'][1]) / MM,
                     zc + fs * side * (w['default_outer_face_outboard_mm'] - Wd / 2) / MM))
        out.append((np.asarray(c.vertices, np.float64), np.asarray(c.triangles, np.int64)))
    return out

def views_of(lo, hi, front):
    mid = (lo + hi) / 2; L = (hi - lo)[0]; fs = 1 if front == 'x>0' else -1
    up = np.array([0, 1.0, 0]); left = np.array([0, 0, -1.0 * fs]); fwd = np.array([fs * 1.0, 0, 0])
    ctr = mid.copy()
    return {'side': (ctr, left + up * 0.08, L * 1.55), 'front34': (ctr, fwd * 0.8 + left * 0.6 + up * 0.28, L * 1.6),
            'rear': (ctr, -fwd + up * 0.10, L * 1.35), 'rear34': (ctr, -fwd * 0.8 + left * 0.6 + up * 0.25, L * 1.55),
            'door': (ctr + fwd * L * 0.12 + left * 0.0, left + fwd * 0.25 + up * 0.1, L * 0.75)}


def surface_ripple_metrics(N, region, jump, smooth, mmpx):
    """Unmasked 12/36 mm normal-turn distribution, interior curvature, and sign-changing ripple count per meter.

    Distinguishes broad sign-changing panel ripples from coherent narrow character lines without relying on
    zebra's 15-deg crease mask (which otherwise hides large rippled areas by excluding them from measured_m2).
    """
    H, W = region.shape
    k12 = max(1, int(round(12.0 / max(mmpx, 0.2))))
    k36 = max(1, int(round(36.0 / max(mmpx, 0.2))))
    ks = max(1, int(round(15.0 / max(mmpx, 0.2))))

    def turns(mask, k):
        if H <= k or W <= k:
            return None
        good = mask & ~jump
        # Require every intermediate pixel in [p .. p+k] to be valid & jump-free so spans never bridge masked gaps.
        bad_h = np.cumsum(~good, axis=1)
        mh = (bad_h[:, k:] - bad_h[:, :-k] == 0) & good[:, :-k] & good[:, k:]
        bad_v = np.cumsum(~good, axis=0)
        mv = (bad_v[k:, :] - bad_v[:-k, :] == 0) & good[:-k, :] & good[k:, :]
        ah = np.degrees(np.arccos(np.clip((N[:, :-k][mh] * N[:, k:][mh]).sum(-1), -1, 1))) if mh.any() else np.empty(0)
        av = np.degrees(np.arccos(np.clip((N[:-k, :][mv] * N[k:, :][mv]).sum(-1), -1, 1))) if mv.any() else np.empty(0)
        a = np.concatenate([ah, av])
        return a if a.size else None

    a12 = turns(region, k12)
    a36 = turns(region, k36)
    i36 = turns(smooth, k36)

    flips = 0
    span_m = 0.0
    if W > ks:
        good_r = region & ~jump
        bad_r = np.cumsum(~good_r, axis=1)
        mh_s = (bad_r[:, ks:] - bad_r[:, :-ks] == 0) & good_r[:, :-ks] & good_r[:, ks:]
        dny = N[:, ks:, 1] - N[:, :-ks, 1]
        for row_i in range(0, H, 2):
            m_row = mh_s[row_i]
            if not m_row.any():
                continue
            # Count sign flips strictly inside each contiguous valid run (never bridging across gaps or depth jumps).
            padded = np.r_[False, m_row, False]
            starts = np.nonzero(padded[1:] & ~padded[:-1])[0]
            ends = np.nonzero(~padded[1:] & padded[:-1])[0]
            for s_i, e_i in zip(starts.tolist(), ends.tolist()):
                cnt = e_i - s_i
                if cnt < 10:
                    continue
                vals = dny[row_i, s_i:e_i]
                sig = np.sign(vals[np.abs(vals) > 0.02])
                if sig.size >= 2:
                    flips += int((sig[1:] != sig[:-1]).sum())
                span_m += cnt * (mmpx / 1000.0)

    return {
        'turn_12mm_p50_deg': round(float(np.percentile(a12, 50)), 2) if a12 is not None else None,
        'turn_12mm_p95_deg': round(float(np.percentile(a12, 95)), 2) if a12 is not None else None,
        'turn_36mm_p50_deg': round(float(np.percentile(a36, 50)), 2) if a36 is not None else None,
        'turn_36mm_p75_deg': round(float(np.percentile(a36, 75)), 2) if a36 is not None else None,
        'turn_36mm_p90_deg': round(float(np.percentile(a36, 90)), 2) if a36 is not None else None,
        'turn_36mm_p95_deg': round(float(np.percentile(a36, 95)), 2) if a36 is not None else None,
        'interior_36mm_p50_deg': round(float(np.percentile(i36, 50)), 2) if i36 is not None else None,
        'interior_36mm_p75_deg': round(float(np.percentile(i36, 75)), 2) if i36 is not None else None,
        'ripple_flips_per_m': round(flips / max(1e-6, span_m), 2) if span_m > 0 else 0.0,
    }

def rays(target, direction, dist, res=None, fov_tan=None):
    W, H = res or RES; d = direction / np.linalg.norm(direction); eye = target + d * dist; f = -d
    right = np.cross(f, [0, 1, 0]); right /= np.linalg.norm(right); u = np.cross(right, f); t = fov_tan or math.tan(math.atan(18 / 50))
    jj, ii = np.meshgrid(np.arange(W), np.arange(H)); x = (jj + 0.5 - W / 2) / (W / 2) * t; y = -(ii + 0.5 - H / 2) / (W / 2) * t
    D = f[None, None] + x[..., None] * right + y[..., None] * u; D /= np.linalg.norm(D, axis=-1, keepdims=True)
    return eye, D

def moments_fit(mask, vals, h):
    # local quadratic least squares in a (2h+1)^2 box at every pixel, inside mask; returns fitted value (k channels), support
    d = np.arange(-h, h + 1) / h; m = mask.astype(np.float64)
    def corr(img, a, b): return ndimage.correlate1d(ndimage.correlate1d(img, d ** a, axis=1, mode='constant'), d ** b, axis=0, mode='constant')
    ex = [(0, 0), (1, 0), (0, 1), (2, 0), (1, 1), (0, 2)]
    # correlate gives sum over neighbours q of img(p+q) * q^a: basis phi(q) = (q/h)^a, value at centre = coefficient 0
    mom = {}
    for a in range(5):
        for b in range(5 - a): mom[(a, b)] = corr(m, a, b)
    A = np.empty(mask.shape + (6, 6))
    for k, (a1, b1) in enumerate(ex):
        for l, (a2, b2) in enumerate(ex): A[..., k, l] = mom[(a1 + a2, b1 + b2)]
    out = np.zeros(mask.shape + (vals.shape[-1],)); sup = mom[(0, 0)]
    ok = mask & (sup >= 0.25 * (2 * h + 1) ** 2)
    if not ok.any(): return out, ok
    Ao = A[ok] + np.eye(6) * 1e-6
    rhs = np.stack([np.stack([corr(m * vals[..., c], a, b)[ok] for a, b in ex], -1)
                    for c in range(vals.shape[-1])], -1)
    out[ok] = np.linalg.solve(Ao, rhs)[:, 0, :]
    return out, ok

def reflection_fit(N, D, lab, sizes, pieces, h, minpx, mmpx):
    """Fits each labelled piece's normals over a (2h+1) px box and compares the reflection stripes with the fit's. Returns where it
    measured, the normal angle to the fit (deg), the reflection elevation phase (stripes) and the stripe-edge strays (mm)."""
    H, W = lab.shape; fitN = np.zeros((H, W, 3)); meas = np.zeros((H, W), bool)
    for i, s in enumerate(pieces):
        if sizes[i] < minpx: continue
        y0, y1 = max(0, s[0].start - h), min(H, s[0].stop + h); x0, x1 = max(0, s[1].start - h), min(W, s[1].stop + h)
        m = lab[y0:y1, x0:x1] == i + 1
        f, sup = moments_fit(m, N[y0:y1, x0:x1], h); fitN[y0:y1, x0:x1][sup] = f[sup]; meas[y0:y1, x0:x1] |= sup
    fn = fitN / np.linalg.norm(fitN, axis=-1, keepdims=True).clip(1e-12)
    ang = np.degrees(np.arccos(np.clip((N * fn).sum(-1), -1, 1)))
    # stripes: reflection direction of the view ray; elevation and azimuth phases, real and fitted
    def refl(n): return D - 2 * (D * n).sum(-1, keepdims=True) * n
    r, rf = refl(N), refl(fn)
    el, elf = np.degrees(np.arcsin(np.clip(r[..., 1], -1, 1))) / STRIPE_DEG, np.degrees(np.arcsin(np.clip(rf[..., 1], -1, 1))) / STRIPE_DEG
    az, azf = np.degrees(np.arctan2(r[..., 2], r[..., 0])) / STRIPE_DEG, np.degrees(np.arctan2(rf[..., 2], rf[..., 0])) / STRIPE_DEG
    disp = []
    for ph, phf in ((el, elf), (az, azf)):
        gy, gx = np.gradient(np.where(meas, phf, np.nan)); g = np.hypot(gx, gy)
        s_ = np.floor(ph); edge = np.zeros((H, W), bool)
        edge[:, :-1] |= (s_[:, :-1] != s_[:, 1:]) & meas[:, 1:]; edge[:-1] |= (s_[:-1] != s_[1:]) & meas[1:]
        edge &= meas & np.isfinite(g) & (g > 1e-6) & (np.abs(ph - phf) < 2)
        disp.append(np.minimum(np.abs(ph - phf)[edge] / g[edge] * mmpx, 100.0))
    return meas, ang, el, np.concatenate(disp)

def scene_of(parts, wheels, lo, hi, MM, front):
    """open3d ray scene of the parts (geometry id = part index) and, after them, the game's tyres; returns (scene, tyres)."""
    scene = o3d.t.geometry.RaycastingScene()
    for p in parts: scene.add_triangles(o3d.core.Tensor(p['pos'].astype(np.float32)), o3d.core.Tensor(p['idx'].astype(np.uint32)))
    tyre = tyres(wheels, lo, hi, MM, front) if wheels else []
    for tp, ti in tyre: scene.add_triangles(o3d.core.Tensor(tp.astype(np.float32)), o3d.core.Tensor(ti.astype(np.uint32)))
    return scene, tyre

def shade(parts, scene, tyre, eye, D, bilinear_colour=False, *, glass_only=False):
    """Cast one view's rays and shade every hit as the game does: the interpolated vertex normal, turned by the normal map in the
    vertex tangent frame, flipped only on geometric back-faces (matching @builtin(front_facing)). Returns per-pixel N (shading normal),
    C (base colour), G (glass part), M (paint by the material map), P (hit point), valid, D (ray directions) and T (a tyre). bilinear_colour: filter the colour texture
    as the game does (zebra's own paint test reads the nearest texel)."""
    H, W = D.shape[:2]
    rr = np.concatenate([np.broadcast_to(eye, D.shape), D], -1).reshape(-1, 6).astype(np.float32)
    hit = scene.cast_rays(o3d.core.Tensor(rr)); th = hit['t_hit'].numpy(); gidh = hit['geometry_ids'].numpy(); prim = hit['primitive_ids'].numpy()
    bu = hit['primitive_uvs'].numpy(); valid = np.isfinite(th)
    G = np.zeros(H * W, bool); M = np.zeros(H * W, bool)
    if not glass_only:
        N = np.zeros((H * W, 3)); C = np.zeros((H * W, 3)); P = np.full((H * W, 3), np.nan); T = np.zeros(H * W, bool)
        Dv = D.reshape(-1, 3); P[valid] = eye + Dv[valid] * th[valid, None]
    for k, p in enumerate(parts):
        sel = valid & (gidh == k)
        if not sel.any(): continue
        tri = p['idx'][prim[sel]]; b1 = bu[sel, 0:1]; b2 = bu[sel, 1:2]; b0 = 1 - b1 - b2
        if 'uv' in p:
            uv = p['uv'][tri[:, 0]] * b0 + p['uv'][tri[:, 1]] * b1 + p['uv'][tri[:, 2]] * b2
        if p['glass']: G[sel] = True
        elif 'uv' in p and p.get('mask') is not None: G[sel] = sample(p['mask'], uv, False)[:, 0] >= 0.5
        if 'uv' in p and p.get('paintmap') is not None:
            M[sel] = sample(p['paintmap'], uv, False)
            if p.get('lampmap') is not None: M[sel] &= ~sample(p['lampmap'], uv, False)
        if glass_only: continue
        n = p['nrm'][tri[:, 0]] * b0 + p['nrm'][tri[:, 1]] * b1 + p['nrm'][tri[:, 2]] * b2
        n /= np.linalg.norm(n, axis=1, keepdims=True).clip(1e-12)
        # Double-sided back-face flip follows the triangle's geometric winding (matching @builtin(front_facing) in
        # oracle-glb.ts), never the post-map normal: a normal map tilting a grazing pixel past 90 deg from the eye
        # must not flip it 180 deg.
        fn = np.cross(p['pos'][tri[:, 1]] - p['pos'][tri[:, 0]], p['pos'][tri[:, 2]] - p['pos'][tri[:, 0]])
        flip = (fn * Dv[sel]).sum(1) > 0
        if 'uv' in p:
            C[sel] = sample(p['col'], uv, bilinear_colour) * p['colf'][:3] if p['col'] is not None else p['colf'][:3]
            if p.get('nmap') is not None:   # oracle-glb.ts: T, B and N interpolated as they are (not re-orthonormalised), then normalised
                I = lambda a: a[tri[:, 0]] * b0 + a[tri[:, 1]] * b1 + a[tri[:, 2]] * b2
                tn = sample(p['nmap'], uv) * 2 - 1
                n = I(p['tan']) * tn[:, 0:1] + I(p['bit']) * tn[:, 1:2] + I(p['nrm']) * tn[:, 2:3]; n /= np.linalg.norm(n, axis=1, keepdims=True).clip(1e-12)
        else: C[sel] = p['colf'][:3]
        n[flip] *= -1; N[sel] = n
    if glass_only: return G.reshape(H, W), M.reshape(H, W)
    for k, (tp, ti) in enumerate(tyre):   # a tyre: flat-shaded, never paint or glass, so its outline is an edge like any other
        sel = valid & (gidh == len(parts) + k)
        if not sel.any(): continue
        t3 = tp[ti[prim[sel]]]; n = np.cross(t3[:, 1] - t3[:, 0], t3[:, 2] - t3[:, 0]); n /= np.linalg.norm(n, axis=1, keepdims=True).clip(1e-12)
        n[(n * Dv[sel]).sum(1) > 0] *= -1; N[sel] = n; T[sel] = True
    return dict(H=H, W=W, N=N.reshape(H, W, 3), C=C.reshape(H, W, 3), G=G.reshape(H, W), M=M.reshape(H, W), P=P.reshape(H, W, 3),
                valid=valid.reshape(H, W), D=D, T=T.reshape(H, W))

def run(path, tag, out, control=False, use_nmap=True, views=('side', 'front34'), wheels=None, wells=None, frame_of=None, glass_from=None, glass_model=None):
    t0 = time.time(); os.makedirs(out, exist_ok=True); front = json.load(open(wells))['front_is'] if wells else FRONT
    if front not in ('x>0', 'x<0'): raise ValueError(f'zebra: front {front!r} is neither x>0 nor x<0')
    parts = load(path, control, use_nmap)
    # frame_of: another GLB whose bounds place the cameras and tyres, so two meshes of one car (the faired source and the game
    # car) are seen along the same rays and crease.py can compare them pixel by pixel.
    car_mm = float(os.environ['CAR_MM']) if CAR_MM is None else CAR_MM
    allp = np.concatenate([p['pos'] for p in (_body_parts(glbx.read(frame_of, images=False)) if frame_of else parts)]); lo, hi = allp.min(0), allp.max(0); MM = car_mm / (hi - lo)[0]
    scene, tyre = scene_of(parts, wheels, lo, hi, MM, front)
    VW = views_of(lo, hi, front)
    # The final car's glass never votes as paint on the source. Trace only its classification
    # with the same cameras, tyres and visibility as reflection, so neither gate waits for the other.
    own_material = any(p['name'] == 'outside' and p.get('paintmap') is not None for p in parts)
    car_material = False
    if glass_model:
        car = load(glass_model, False, False, colours=False)
        car_material = any(p['name'] == 'outside' and p.get('paintmap') is not None for p in car)
        cp = np.concatenate([p['pos'] for p in car])
        c0, c1 = cp.min(0), cp.max(0)
        cv = views_of(c0, c1, front)
        cs, ct = scene_of(car, wheels, c0, c1, car_mm / (c1 - c0)[0], front)
    def trace(name):
        v = shade(parts, scene, tyre, *rays(*VW[name]))
        if glass_model:
            bg, bm = shade(car, cs, ct, *rays(*cv[name]), glass_only=True)
            v['G'] = v['valid'] & bg
            if car_material and not own_material: v['M'] = v['valid'] & bm; v['borrowed_paint'] = True
        elif glass_from:
            npz = np.load(f'{glass_from}-{name}.npz')
            v['G'] = v['valid'] & npz['glass'].astype(bool)
            if 'paint' in npz and not own_material: v['M'] = v['valid'] & npz['paint'].astype(bool); v['borrowed_paint'] = True
        return name, v
    # The first query commits each scene. Subsequent reads may run concurrently.
    for sc in ([scene, cs] if glass_model else [scene]):
        sc.cast_rays(o3d.core.Tensor(np.array([[0, 0, 1, 0, 0, -1]], np.float32)))
    with ThreadPoolExecutor(max_workers=2) as pool:
        per = dict(pool.map(trace, views))
    borrowed = bool(glass_model or glass_from)
    borrowed_paint = all(v.get('borrowed_paint', False) for v in per.values()) and bool(per)
    # dominant body colour over all views (non-glass, non-tyre hits)
    cols = np.concatenate([v['C'][v['valid'] & ~v['G'] & ~v['T']] for v in per.values()])
    q = np.clip((cols * 8).astype(int), 0, 7); key = q[:, 0] * 64 + q[:, 1] * 8 + q[:, 2]; mode = np.bincount(key).argmax()
    paint_col = cols[key == mode].mean(0); has_glass = borrowed or any(p['glass'] or p.get('mask') is not None for p in parts)
    res = {'tag': tag, 'glb': path, 'control': control, 'wheels': wheels, 'front_is': front, 'normal_map': use_nmap and any(p.get('nmap') is not None for p in parts),
           'glass_source': 'from' if borrowed else ('pane' if any(p['glass'] for p in parts) else ('mask' if has_glass else 'heuristic')),
           'paint_rgb': [round(float(x), 3) for x in paint_col], 'limit_edge_mm_p95': LIMIT_EDGE_MM_P95, 'views': {}}
    by_material = own_material or borrowed_paint
    res['paint_mask_source'] = 'material' if own_material else ('from' if borrowed_paint else 'colour')
    up = np.array([0, 1.0, 0])
    def measure(item):
        vname, v = item
        H, W, N, C, P, valid = v['H'], v['W'], v['N'], v['C'], v['P'], v['valid']
        step = np.linalg.norm(np.diff(P, axis=1), axis=-1) * MM; mmpx = float(np.nanmedian(step))
        # depth jumps: neighbour more than 4 px footprints away in 3D
        jump = np.zeros((H, W), bool)
        dx = step; dy = np.linalg.norm(P[1:] - P[:-1], axis=-1) * MM
        bx = ~(dx < 4 * mmpx); by = ~(dy < 4 * mmpx)
        jump[:, 1:] |= bx; jump[:, :-1] |= bx; jump[1:] |= by; jump[:-1] |= by; jump &= valid
        k = max(1, int(round(CREASE_MM / mmpx)))
        crease = np.zeros((H, W), bool); cc = math.cos(math.radians(CREASE_DEG))
        for sh in ((0, k), (k, 0)):
            a = N[:H - sh[0], :W - sh[1]]; b = N[sh[0]:, sh[1]:]; c = (a * b).sum(-1) < cc
            crease[:H - sh[0], :W - sh[1]] |= c; crease[sh[0]:, sh[1]:] |= c
        paint = valid & ~v['G'] & ~v['T'] & (v['M'] if by_material else np.linalg.norm(C - paint_col, axis=-1) < 0.15)
        if has_glass: glass = valid & v['G']
        else:
            lum = C.mean(-1); chroma = C.max(-1) - C.min(-1); hgt = (P[..., 1] - lo[1]) / (hi - lo)[1]
            g0 = valid & ~v['T'] & (lum < 0.55) & ~paint & (chroma < 0.12) & (hgt > 0.5) & (np.abs((N * up).sum(-1)) < 0.9)
            lab, nl = ndimage.label(g0); area = ndimage.sum(np.ones_like(lab), lab, np.arange(1, nl + 1)) * (mmpx ** 2) / 1e6
            glass = np.isin(lab, 1 + np.nonzero(area >= 0.04)[0])
        e = max(1, int(round(EXCL_MM / mmpx))); st = np.ones((2 * e + 1, 2 * e + 1), bool)
        h = max(2, int(round(WIN_MM / 2 / mmpx))); h_long = max(2, int(round(LONG_WIN_MM / 2 / mmpx))); minpx = (MIN_PIECE_MM / mmpx) ** 2
        D = v['D']; vout = {'mm_per_px': round(mmpx, 2)}
        zeb = np.full((H, W, 3), 0.25, np.float32); heat = np.zeros((H, W), np.float32); measured_all = np.zeros((H, W), bool)
        sh = np.clip((N * np.array([0.3, 0.8, 0.5])).sum(-1), 0, 1) * 0.5 + 0.25
        zeb[valid] = (sh[valid, None] * np.array([0.55, 0.55, 0.6]))
        for rname, region in (('paint', paint), ('glass', glass)):
            bad = ~region | jump | crease; ok = region & ~ndimage.binary_dilation(bad, st)
            lab, nl = ndimage.label(ok); sizes = ndimage.sum(np.ones_like(lab), lab, np.arange(1, nl + 1))
            sl = ndimage.find_objects(lab)
            meas, ang, el, disp = reflection_fit(N, D, lab, sizes, sl, h, minpx, mmpx)
            a = ang[meas]; area = meas.sum() * mmpx ** 2 / 1e6
            reg_area = float(region.sum() * mmpx ** 2 / 1e6)
            vout[rname] = {'measured_m2': round(float(area), 3), 'region_m2': round(reg_area, 3),
                           'measured_share': round(float(area) / max(1e-9, reg_area), 3) if reg_area > 0 else 0.0,
                           'wobble_deg_p50': round(float(np.median(a)), 3) if a.size else None,
                           'wobble_deg_p95': round(float(np.percentile(a, 95)), 3) if a.size else None,
                           'edge_mm_p50': round(float(np.median(disp)), 1) if disp.size else None,
                           'edge_mm_p95': round(float(np.percentile(disp, 95)), 1) if disp.size else None, 'edge_px': int(disp.size)}
            if rname == 'paint':
                vout[rname].update(surface_ripple_metrics(N, region, jump, meas, mmpx))
                wide, _, _, far = reflection_fit(N, D, lab, sizes, sl, h_long, minpx, mmpx)   # diagnostic: no verdict reads it
                vout[rname]['measured_450mm_m2'] = round(float(wide.sum() * mmpx ** 2 / 1e6), 3)
                vout[rname]['edge_450mm_p95'] = round(float(np.percentile(far, 95)), 1) if far.size else None
            stripe = (np.floor(el) % 2 == 0)
            vis = region & valid
            zeb[vis] = np.where(stripe[vis, None], 0.95, 0.04) * np.where(meas[vis, None], 1.0, 0.55) + np.where(meas[vis, None], 0, 0.2)
            heat[meas] = ang[meas]; measured_all |= meas
        np.savez(f'{out}/n-{tag}-{vname}.npz', N=N.astype(np.float16), paint=paint, glass=glass, valid=valid, mmpx=mmpx)  # for crease.py / sourceref
        Image.fromarray((np.clip(zeb, 0, 1) * 255).astype(np.uint8)).save(f'{out}/zebra-{tag}-{vname}.png')
        hm = np.clip(heat / 2.0, 0, 1); hv = np.stack([hm, 1 - np.abs(hm - 0.5) * 2, 1 - hm], -1) * measured_all[..., None]
        hv[~measured_all & valid] = 0.2
        Image.fromarray((hv * 255).astype(np.uint8)).save(f'{out}/wobble-{tag}-{vname}.png')
        return vname, vout
    with ThreadPoolExecutor(max_workers=2) as pool:
        res['views'] = dict(pool.map(measure, per.items()))
    fails = [(vn, rn) for vn, vv in res['views'].items() for rn in ('paint', 'glass')
             if vv[rn]['measured_m2'] >= 0.05 and vv[rn]['edge_mm_p95'] is not None and vv[rn]['edge_mm_p95'] > LIMIT_EDGE_MM_P95]
    res['verdict'] = 'FAIL' if fails else 'PASS'; res['fails'] = fails; res['seconds'] = round(time.time() - t0, 1)
    json.dump(res, open(f'{out}/zebra-{tag}.json', 'w'), indent=1)
    print(tag, res['verdict'], json.dumps({vn: {rn: (vv[rn]['wobble_deg_p50'], vv[rn]['wobble_deg_p95'], vv[rn]['edge_mm_p50'], vv[rn]['edge_mm_p95'], vv[rn]['measured_m2']) for rn in ('paint', 'glass')} for vn, vv in res['views'].items()}), res['seconds'], 's', flush=True)
    return res

if __name__ == '__main__':
    a = sys.argv[1:]; vs = next((a[i + 1] for i, x in enumerate(a) if x == '--views'), 'side,front34').split(',')
    wp = a[a.index('--wheels') + 1] if '--wheels' in a else None; wl = a[a.index('--wells') + 1] if '--wells' in a else None
    fo = a[a.index('--frame-of') + 1] if '--frame-of' in a else None
    gf = a[a.index('--glass-from') + 1] if '--glass-from' in a else None
    gm = a[a.index('--glass-model') + 1] if '--glass-model' in a else None
    run(a[0], a[1], a[2], control='--control' in a, use_nmap='--no-nmap' not in a, views=vs, wheels=wp, wells=wl, frame_of=fo, glass_from=gf, glass_model=gm)
