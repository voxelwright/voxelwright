# The car's brand badge (#1373): the brand's emblem on the nose and on the tailgate, as a chrome decal in the outside's own maps.
#   python -I -B badge.py <car.glb> <wells/car.json> <out car.glb> <out badge.json> [--badge <brand id | picture>] [--place <json>]
# Without --badge (or with an empty one) the car passes through unchanged and badge.json says why (a car with no brand).
#
# Why a decal and not a mesh (#1373, December 11, 2026). The pack (husk-read.mjs partKind) takes paint parts named `outside` or
# `lamp_*` only, and its level 0 shares one 60,000-triangle body budget across paint parts while `outside` already holds 60,000:
# a badge part over ~3,000 triangles re-simplifies the whole body. The decal changes no format: the game's lit shader reads the
# colour, the 16-bit normal map and the material map (R paint mask, G roughness, B metallic, A coat) per pixel today.
# On the Rove (4600 mm) a 100 mm badge spans 28 texels of the 2048 px colour map (3.5 mm a texel), 55 of the 4096 px normal map
# (1.8 mm) and 28 of the material map, which this stage writes at the colour map's size when the car has none.
#
# What it writes, inside the emblem only (the icon's alpha; no texel outside it changes, and none on glass or lamps):
# - colour: the icon's flat colour as the metal's reflectance (F0), never the pre-lit badge render's highlights, floored at 0.04.
# - material: paint mask 0 (a respray never paints the emblem), roughness 0.18, metallic 1, coat 1 (A stays 255: a texel with A 0
#   may be premultiplied away by a PNG decoder). A car without a material map gets one: the game's fallback texel (255, 89, 0, 255)
#   everywhere else, so the rest of the car draws as before.
# - normals: a raised rim, RIM_MM high over BEVEL_MM from the emblem's edge, plus DETAIL_MM of relief from the icon's luminance, turned
#   into the bevel's normals in the frame the page decodes (normalbake.solve_frame), so live sun and sky move across it.
# Chart seams: the gutter texels next to stamped ones take the stamped value (the nearest covered texel, as every map's gutter does).
#
# Placement, per end: on the centreline (z = 0), at the height of that end's lamps in the mask map (head lamps at the front, tail
# lamps at the rear; 0.55 of the end's height without them), then the flattest spot within SEARCH_MM up or down whose footprint
# faces the end, lies within FLAT_MM of one plane, and touches no glass, lamp or reflector. The emblem's up is the world's up
# projected on that plane. Size: SIZE_SHARE of the car's width, within SIZE_MM; shrunk by 15% steps to MIN_MM where no spot fits.
# --place <json> overrides any of it: {"front": {"y_mm": 640, "z_mm": 0, "size_mm": 110} | false, "rear": {...} | false}
# (y from the body's lowest point, z across, 0 on the centreline; false: no badge at that end).
import sys, os, io, json, time, hashlib, shutil
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from PIL import Image
from scipy import ndimage as ndi
Image.MAX_IMAGE_PIXELS = None

HERE = os.path.dirname(os.path.abspath(__file__))
ICONS = os.path.normpath(os.path.join(HERE, '..', '..', 'page', 'brands'))   # <brand>-icon.webp: flat colour, alpha (import-brand-assets.mjs)
SIZE_SHARE, SIZE_MM, MIN_MM = 0.058, (95.0, 135.0), 60.0   # the icon square's side (the emblem fills 88% of it)
SEARCH_MM, STEP_MM = 220.0, 5.0
FLAT_MM, FACE_MIN, HIT_COS = 4.0, 0.5, np.cos(np.radians(35))   # footprint within 4 mm of one plane, the plane facing the end, no hit normal over 35 deg off it
DEPTH_MM, SHEET_COS = 15.0, 0.5   # a texel is on the badge's sheet within 15 mm of its plane and facing within 60 deg (no wrap onto a side face)
RIM_MM, BEVEL_MM, DETAIL_MM = 1.2, 2.5, 0.6
CHROME = (0, 46, 255, 255)        # material texel: paint 0, roughness 0.18, metallic 1, coat 1
FALLBACK = (255, 89, 0, 255)      # page/husk-materials.ts HUSK_MATERIAL_FALLBACK_RGBA: what a part without a map draws with
F0_MIN = 0.04
GUTTER_PX, SS = 2, 4


def unit(v): return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)
def lin(c): return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
def srgb(c): c = np.clip(c, 0, 1); return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)
def smoothstep(a, b, x): t = np.clip((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t)


def resolve_badge(arg):
    """A brand id (a shipped icon) or a picture path, to a path; None when there is none."""
    if not arg: return None
    if os.path.isfile(arg): return arg
    p = os.path.join(ICONS, f'{arg}-icon.webp')
    if os.path.isfile(p): return p
    sys.exit(f'badge: {arg} is neither a picture nor a brand with an icon in {ICONS}')


def load_icon(path):
    """(alpha [H, W] 0..1, linear colour [H, W, 3]) of a picture with a transparent background, or (None, why)."""
    im = Image.open(path)
    if 'A' not in im.getbands(): return None, f'{os.path.basename(path)} has no alpha: a picture on a backdrop (a drawn or uploaded badge) is not stamped'
    a = np.asarray(im.convert('RGBA')).astype(np.float64) / 255.0
    if (a[..., 3] < 0.5).mean() < 0.02: return None, f'{os.path.basename(path)} has no transparent background: not stamped'
    return a[..., 3], lin(a[..., :3])


def bilinear(img, x, y):
    """img [H, W] or [H, W, C] at pixel coordinates (x right, y down; pixel centres at +0.5), clamped at the border."""
    H, W = img.shape[:2]; x = x - 0.5; y = y - 0.5
    x0 = np.floor(x).astype(np.int64); y0 = np.floor(y).astype(np.int64); fx = x - x0; fy = y - y0
    if img.ndim == 3: fx, fy = fx[:, None], fy[:, None]
    g = lambda yy, xx: img[np.clip(yy, 0, H - 1), np.clip(xx, 0, W - 1)]
    return (g(y0, x0) * (1 - fx) + g(y0, x0 + 1) * fx) * (1 - fy) + (g(y0 + 1, x0) * (1 - fx) + g(y0 + 1, x0 + 1) * fx) * fy


# ---------------------------------------------------------------- the car
def read_outside(path):
    import glbw, glbx
    J, B = glbw.load(path)
    part = next(p for p in glbx.read(path, images=False) if p['name'] == 'outside')
    ni = next(i for i, n in enumerate(J['nodes']) if n.get('name') == 'outside')
    mat = J['materials'][J['meshes'][J['nodes'][ni]['mesh']]['primitives'][0]['material']]
    def view_of(info): return None if info is None else J['images'][J['textures'][info['index']]['source']]['bufferView']
    pbr = mat.get('pbrMetallicRoughness', {}); ex = mat.get('extras', {})
    views = dict(base=view_of(pbr.get('baseColorTexture')), normal=view_of(mat.get('normalTexture')), mask=view_of(ex.get('maskTexture')),
                 material=view_of(ex.get('materialTexture')))
    return J, B, part, views


def view_bytes(J, B, v):
    bv = J['bufferViews'][v]; o = bv.get('byteOffset', 0); return B[o:o + bv['byteLength']]


def frame_of(P, length_mm):
    """matmap.texels' frame: mm, centred in x and z, y up from the lowest point."""
    return ((P.min(0) + P.max(0)) / 2, length_mm / np.ptp(P[:, 0]), P[:, 1].min())


def to_mm(p, frame):
    c0, mm, y0 = frame; q = (p - c0) * mm; q[:, 1] = (p[:, 1] - y0) * mm; return q


def texels(uv, idx, ids, tris_mask, size):
    """Covered texels whose triangle is selected: (yy, xx, tri, barycentric weights [n, 3])."""
    yy, xx = np.nonzero(ids); tri = ids[yy, xx] - 1; keep = tris_mask[tri]; yy, xx, tri = yy[keep], xx[keep], tri[keep]
    c = (np.stack([xx, yy], 1) + 0.5) / size
    a, b, d = uv[idx[tri, 0]], uv[idx[tri, 1]], uv[idx[tri, 2]]
    v0, v1, v2 = b - a, d - a, c - a
    den = v0[:, 0] * v1[:, 1] - v1[:, 0] * v0[:, 1]; den = np.where(np.abs(den) < 1e-12, 1e-12, den)
    w1 = (v2[:, 0] * v1[:, 1] - v1[:, 0] * v2[:, 1]) / den; w2 = (v0[:, 0] * v2[:, 1] - v2[:, 0] * v0[:, 1]) / den
    w1, w2 = np.clip(w1, 0, 1), np.clip(w2, 0, 1); s = np.maximum(w1 + w2, 1.0); w1, w2 = w1 / s, w2 / s
    return yy, xx, tri, np.c_[1 - w1 - w2, w1, w2]


def mix(V, idx, tri, w): return (V[idx[tri]] * w[:, :, None]).sum(1)


def mask_at(mask, uvs):
    """The mask map's texel (RGBA, A as stored: 255 where reflector) under glTF UVs, nearest."""
    H, W = mask.shape[:2]; x = np.clip((uvs[:, 0] % 1 * W).astype(int), 0, W - 1); y = np.clip((uvs[:, 1] % 1 * H).astype(int), 0, H - 1)
    return mask[y, x]


def blocked(m): return (m[:, 0] > 127) | (m[:, 1] > 127) | (m[:, 2] > 127) | (m[:, 3] > 127)


# ---------------------------------------------------------------- placement
class Surface:
    def __init__(self, Pmm, idx, uv, mask):
        import open3d as o3d
        self.o3d = o3d; self.P, self.idx, self.uv, self.mask = Pmm, idx, uv, mask
        self.s = o3d.t.geometry.RaycastingScene()
        self.s.add_triangles(o3d.core.Tensor(Pmm.astype(np.float32)), o3d.core.Tensor(idx.astype(np.uint32)))
        fn = np.cross(Pmm[idx[:, 1]] - Pmm[idx[:, 0]], Pmm[idx[:, 2]] - Pmm[idx[:, 0]]); self.fn = unit(fn)

    def cast(self, O, D):
        r = self.s.cast_rays(self.o3d.core.Tensor(np.c_[O, D].astype(np.float32)))
        t = r['t_hit'].numpy().astype(np.float64); f = r['primitive_ids'].numpy().astype(np.int64); b = r['primitive_uvs'].numpy().astype(np.float64)
        hit = np.isfinite(t); f = np.where(hit, f, 0)
        w = np.c_[1 - b.sum(1), b]; uvs = (self.uv[self.idx[f]] * w[:, :, None]).sum(1)
        return hit, O + D * np.where(hit, t, 0)[:, None], self.fn[f], uvs


def disc(r, rings=5, spokes=16):
    pts = [(0.0, 0.0)]
    for k in range(1, rings + 1):
        rr = r * k / rings; n = spokes * k // 2 + 4
        pts += [(rr * np.cos(2 * np.pi * j / n), rr * np.sin(2 * np.pi * j / n)) for j in range(n)]
    return np.array(pts)


def site_axes(n):
    up = np.array([0.0, 1.0, 0.0]) - n * n[1]; up = up / max(np.linalg.norm(up), 1e-9)
    return np.cross(up, n), up   # right as a viewer facing the surface sees it (looking along -n), up


def try_site(S, end, y, z, size):
    """The badge plane at (y, z) on one end (+1 or -1 along x), or (None, why)."""
    L = np.ptp(S.P[:, 0]); o = np.array([[end * (L / 2 + 400.0), y, z]]); d = np.array([[-end, 0.0, 0.0]])
    hit, p, fn, _ = S.cast(o, d)
    if not hit[0]: return None, 'no surface'
    p = p[0]; n = fn[0] * np.sign(fn[0, 0] * end or 1.0)
    for _ in range(2):   # the plane of the footprint's hits, then again around it
        r, u = site_axes(n); off = disc(0.5 * size * 0.95)
        O = p + n * 80.0 + off[:, :1] * r + off[:, 1:] * u
        hit, q, hn, uvs = S.cast(O, np.tile(-n, (len(O), 1)))
        if not hit.all(): return None, 'footprint off the body'
        c = q.mean(0); _, _, vt = np.linalg.svd(q - c); nf = vt[2] * np.sign(vt[2] @ n or 1.0)
        n = nf
    res = np.abs((q - c) @ n); hn = hn * np.sign((hn @ n))[:, None]
    if n[0] * end < FACE_MIN: return None, f'faces {np.degrees(np.arccos(np.clip(n[0] * end, -1, 1))):.0f} deg off the end'
    if res.max() > FLAT_MM: return None, f'not flat ({res.max():.1f} mm off one plane)'
    if (hn @ n).min() < HIT_COS: return None, 'folded footprint'
    big = disc(0.5 * size * 1.15); O = p + n * 80.0 + big[:, :1] * r + big[:, 1:] * u
    hit, _, _, uvs = S.cast(O, np.tile(-n, (len(O), 1)))
    if blocked(mask_at(S.mask, uvs[hit])).any(): return None, 'touches glass, a lamp or a reflector'
    centre = p - n * ((p - c) @ n)   # the footprint plane under the centre ray
    r, u = site_axes(n)
    return dict(centre_mm=centre, normal=n, right=r, up=u, size_mm=size, flat_mm=float(res.max())), None


def lamp_height(S, end, channel):
    """Median height of the mask's head (G) or tail (B) lamp at one end, from the mesh's vertices' UVs: None without lamps."""
    L = np.ptp(S.P[:, 0]); cen = S.P[S.idx].mean(1); cuv = S.uv[S.idx].mean(1)
    at = (cen[:, 0] * end > 0.3 * L) & (S.fn[:, 0] * end > 0.2)
    if not at.any(): return None
    lit = mask_at(S.mask, cuv[at])[:, channel] > 127
    return float(np.median(cen[at][lit, 1])) if lit.sum() >= 3 else None


def place(S, end, name, width, end_height, override):
    if override is False: return None, 'off (--place)'
    size = float((override or {}).get('size_mm', np.clip(SIZE_SHARE * width, *SIZE_MM)))
    if override and 'y_mm' in override:
        st, why = try_site(S, end, float(override['y_mm']), float(override.get('z_mm', 0.0)), size)
        return (dict(st, anchor='--place') if st else None), why
    anchor = lamp_height(S, end, 1 if name == 'front' else 2); how = 'lamps'
    if anchor is None: anchor = 0.55 * end_height; how = 'end height'
    ys = anchor + np.r_[0.0, np.repeat(np.arange(STEP_MM, SEARCH_MM + 1e-6, STEP_MM), 2) * np.tile([1.0, -1.0], int(SEARCH_MM / STEP_MM))]
    why = 'no spot'
    while size >= MIN_MM - 1e-6:
        best = None
        for y in ys:
            st, why = try_site(S, end, float(y), 0.0, size)
            if st is None: continue
            score = st['flat_mm'] + 0.03 * abs(y - anchor)   # 1 mm flatter is worth 33 mm further from the anchor
            if best is None or score < best[0] - 1e-9: best = (score, st)
        if best: return dict(best[1], anchor=f'{how} {anchor:.0f} mm'), None
        size *= 0.85
    return None, f'no flat spot within {SEARCH_MM:.0f} mm of {how} ({why})'


# ---------------------------------------------------------------- the emblem's height field
def relief(alpha, colour, size_mm, pitch_mm):
    """(dh/da, dh/db) maps [H, W] in mm per mm: a rim RIM_MM high over BEVEL_MM from the edge plus DETAIL_MM of the icon's luminance,
    low-passed to the map's texel so the bevel never aliases. a runs right, b up (image y runs down)."""
    H, W = alpha.shape; px = size_mm / W; inside = alpha > 0.5
    d_in = ndi.distance_transform_edt(inside) * px
    ramp = smoothstep(0.0, BEVEL_MM, d_in)
    lum = ndi.gaussian_filter(colour @ np.array([0.2126, 0.7152, 0.0722]), 0.6 / px)
    h = RIM_MM * ramp + DETAIL_MM * lum * ramp
    h = ndi.gaussian_filter(h, max(0.35 * pitch_mm, 0.5 * px) / px)
    gy, gx = np.gradient(h, px)
    return gx, -gy


# ---------------------------------------------------------------- stamping
def site_texels(site, pt, nr, uvs, mask):
    q = pt - site['centre_mm']; a = q @ site['right']; b = q @ site['up']; dep = q @ site['normal']; half = 0.5 * site['size_mm']
    sel = (np.abs(a) <= half) & (np.abs(b) <= half) & (np.abs(dep) <= DEPTH_MM) & (nr @ site['normal'] >= SHEET_COS)
    sel &= ~blocked(mask_at(mask, uvs))
    return sel, a, b


def coverage(alpha, colour, a, b, size, pitch):
    """Mean alpha over each texel's footprint (SS x SS points, pitch mm square) and the alpha-weighted mean colour there."""
    H, W = alpha.shape; acc = np.zeros(len(a)); col = np.zeros((len(a), 3)); pre = colour * alpha[..., None]
    for i in range(SS):
        for j in range(SS):
            aa = a + ((i + 0.5) / SS - 0.5) * pitch; bb = b + ((j + 0.5) / SS - 0.5) * pitch
            x = (aa / size + 0.5) * W; y = (0.5 - bb / size) * H
            out = (x < 0) | (x > W) | (y < 0) | (y > H)
            al = np.where(out, 0.0, bilinear(alpha, x, y)); acc += al
            col += np.where(out[:, None], 0.0, bilinear(pre, x, y))
    cov = acc / (SS * SS); return cov, col / np.maximum(acc, 1e-9)[:, None]


def gutter(img, ids, stamped):
    """Uncovered texels within GUTTER_PX of a stamped texel take their nearest covered texel's value where that texel was stamped."""
    ys, xs = np.nonzero(stamped)
    if not len(ys): return 0
    y0, y1 = max(ys.min() - 8, 0), min(ys.max() + 9, img.shape[0]); x0, x1 = max(xs.min() - 8, 0), min(xs.max() + 9, img.shape[1])
    cov = ids[y0:y1, x0:x1] > 0; st = stamped[y0:y1, x0:x1]
    d, (iy, ix) = ndi.distance_transform_edt(~cov, return_indices=True)
    g = ~cov & (d <= GUTTER_PX) & st[iy, ix]
    win = img[y0:y1, x0:x1]; win[g] = win[iy[g], ix[g]]; return int(g.sum())


def main(argv):
    def opt(k):
        if k not in argv: return None
        i = argv.index(k); v = argv[i + 1]; del argv[i:i + 2]; return v
    badge_arg, place_arg = opt('--badge'), opt('--place')
    if len(argv) != 4: sys.exit('usage: badge.py <car.glb> <wells/car.json> <out car.glb> <out badge.json> [--badge <brand id | picture>] [--place <json>]')
    src, wells_p, dst, rep_p = argv
    t0 = time.time(); rep = dict(present=False, sites={})
    def done(why):
        rep['why'] = why; rep['seconds'] = round(time.time() - t0, 2)
        if os.path.abspath(src) != os.path.abspath(dst): shutil.copyfile(src, dst)
        json.dump(rep, open(rep_p, 'w'), indent=1); print(json.dumps({k: rep[k] for k in ('present', 'why')}))
    path = resolve_badge(badge_arg)
    if path is None: return done('no brand: the car passes through unchanged')
    rep['badge'] = dict(path=os.path.basename(path), sha256=hashlib.sha256(open(path, 'rb').read()).hexdigest()[:16])
    alpha, colour = load_icon(path)
    if alpha is None: return done(colour)
    length = float(os.environ['CAR_MM']); wells = json.load(open(wells_p)); fs = 1.0 if wells.get('front_is', 'x>0') == 'x>0' else -1.0
    override = json.load(open(place_arg)) if place_arg else {}
    import glbw, png16, frames, matmap
    from normalbake import solve_frame
    import lampmask as LM
    J, B, part, views = read_outside(src)
    if views['base'] is None or views['normal'] is None or views['mask'] is None: sys.exit('badge: the outside needs a colour map, a normal map and a mask map (run normals and lampmask first)')
    P, idx, uv, N = part['pos'], part['idx'], part['uv'], unit(part['nrm'])
    frame = frame_of(P, length); Pmm = to_mm(P, frame)
    mask = np.asarray(Image.open(io.BytesIO(view_bytes(J, B, views['mask']))).convert('RGBA'))
    S = Surface(Pmm, idx, uv, mask)
    width = float(np.ptp(Pmm[:, 2]))
    eh = wells.get('end_heights_mm', {})
    sites = {}
    for name, end in (('front', fs), ('rear', -fs)):
        st, why = place(S, end, name, width, float(eh.get('x>0' if end > 0 else 'x<0', np.ptp(Pmm[:, 1]))), override.get(name))
        if st is None: rep['sites'][name] = dict(placed=False, why=why); continue
        sites[name] = st
    if not sites: return done('no end has a spot for the badge: ' + '; '.join(f'{k}: {v["why"]}' for k, v in rep['sites'].items()))
    # triangles near any site
    cen = Pmm[idx].mean(1); near = np.zeros(len(idx), bool)
    for st in sites.values(): near |= np.linalg.norm(cen - st['centre_mm'], axis=1) < st['size_mm'] * 1.2
    tri_area = np.linalg.norm(np.cross(Pmm[idx[:, 1]] - Pmm[idx[:, 0]], Pmm[idx[:, 2]] - Pmm[idx[:, 0]]), axis=1) / 2
    u1, u2 = uv[idx[:, 1]] - uv[idx[:, 0]], uv[idx[:, 2]] - uv[idx[:, 0]]; uv_area = np.abs(u1[:, 0] * u2[:, 1] - u1[:, 1] * u2[:, 0]) / 2
    def pitch(size): return float(np.sqrt(tri_area[near].sum() / (uv_area[near].sum() * size * size)))
    def at_size(size):
        ids = LM.raster_ids(uv, idx, size); yy, xx, tri, w = texels(uv, idx, ids, near, size)
        pt = mix(Pmm, idx, tri, w); nr = unit(mix(N, idx, tri, w)); uvs = (np.stack([xx, yy], 1) + 0.5) / size
        return ids, yy, xx, tri, w, pt, nr, uvs
    replace = {}; counts = {k: {} for k in sites}
    # colour
    bim = Image.open(io.BytesIO(view_bytes(J, B, views['base']))); bmode = 'RGBA' if 'A' in bim.getbands() else 'RGB'
    base = np.asarray(bim.convert(bmode)).copy(); Sb = base.shape[0]
    ids, yy, xx, tri, w, pt, nr, uvs = at_size(Sb); pb = pitch(Sb); stamped = np.zeros(base.shape[:2], bool)
    covs_b = {}
    for name, st in sites.items():
        sel, a, b = site_texels(st, pt, nr, uvs, mask); cov, col = coverage(alpha, colour, a[sel], b[sel], st['size_mm'], pb)
        k = cov >= 1 / 255; ty, tx = yy[sel][k], xx[sel][k]; c = cov[k][:, None]
        old = lin(base[ty, tx, :3] / 255.0); new = c * np.maximum(col[k], F0_MIN) + (1 - c) * old
        base[ty, tx, :3] = np.round(srgb(new) * 255).astype(np.uint8); stamped[ty, tx] = True; counts[name]['colour'] = int(k.sum())
        covs_b[name] = cov
    counts['gutter_colour'] = gutter(base, ids, stamped)
    bb = io.BytesIO(); Image.fromarray(base, bmode).save(bb, 'PNG'); replace[views['base']] = bb.getvalue()
    # material (made at the colour map's size when the car has none)
    made = views['material'] is None
    if made: mat = np.empty((Sb, Sb, 4), np.uint8); mat[:] = FALLBACK
    else: mat = np.asarray(Image.open(io.BytesIO(view_bytes(J, B, views['material']))).convert('RGBA')).copy()
    Sm = mat.shape[0]
    if Sm != Sb: ids, yy, xx, tri, w, pt, nr, uvs = at_size(Sm)
    pm = pitch(Sm); stamped = np.zeros(mat.shape[:2], bool)
    for name, st in sites.items():
        sel, a, b = site_texels(st, pt, nr, uvs, mask); cov, _ = coverage(alpha, colour, a[sel], b[sel], st['size_mm'], pm)
        k = cov >= 0.5; ty, tx = yy[sel][k], xx[sel][k]; mat[ty, tx] = CHROME; stamped[ty, tx] = True; counts[name]['material'] = int(k.sum())
    counts['gutter_material'] = gutter(mat, ids, stamped)
    bm = io.BytesIO(); Image.fromarray(mat, 'RGBA').save(bm, 'PNG')
    if made:
        bc = io.BytesIO(); Image.fromarray(np.repeat(mat[..., 3:4], 3, 2), 'RGB').save(bc, 'PNG')
    else: replace[views['material']] = bm.getvalue()
    # normals: the bevel's normal, encoded in the page's frame
    nraw = view_bytes(J, B, views['normal'])
    nimg = png16.read(nraw).astype(np.float64) if png16.is16(nraw) else np.asarray(Image.open(io.BytesIO(nraw)).convert('RGB')).astype(np.float64) * (65535.0 / 255.0)
    Sn = nimg.shape[0]; ids, yy, xx, tri, w, pt, nr, uvs = at_size(Sn); pn = pitch(Sn)
    T, Bt = frames.vertex_frames(P, part['nrm'], uv, idx)
    stamped = np.zeros(nimg.shape[:2], bool)
    for name, st in sites.items():
        sel, a, b = site_texels(st, pt, nr, uvs, mask); cov, _ = coverage(alpha, colour, a[sel], b[sel], st['size_mm'], pn)
        gx, gy = relief(alpha, colour, st['size_mm'], pn); H, W = alpha.shape
        x = (a[sel] / st['size_mm'] + 0.5) * W; y = (0.5 - b[sel] / st['size_mm']) * H
        da, db = bilinear(gx, x, y) * cov, bilinear(gy, x, y) * cov
        k = (cov > 0) & (np.hypot(da, db) > 1e-3); ty, tx = yy[sel][k], xx[sel][k]; tr, ww = tri[sel][k], w[sel][k]
        at = mix(T, idx, tr, ww); bt = mix(Bt, idx, tr, ww); nt = mix(N, idx, tr, ww)
        tn0 = nimg[ty, tx] / 65535.0 * 2 - 1
        h0 = unit(tn0[:, :1] * at + tn0[:, 1:2] * bt + tn0[:, 2:3] * nt)
        h1 = unit(h0 - da[k][:, None] * st['right'] - db[k][:, None] * st['up'])
        nimg[ty, tx] = np.round((solve_frame(at, bt, nt, h1) * 0.5 + 0.5) * 65535)
        stamped[ty, tx] = True; counts[name]['normal'] = int(k.sum())
        counts[name]['tilt_deg_p90'] = round(float(np.percentile(np.degrees(np.arctan(np.hypot(da[k], db[k]))), 90)), 1) if k.any() else 0.0
    counts['gutter_normal'] = gutter(nimg, ids, stamped)
    replace[views['normal']] = png16.write(np.clip(nimg, 0, 65535).astype(np.uint16))
    if made:
        glbw.save(dst + '.tmp', J, B, replace); J2, B2 = glbw.load(dst + '.tmp'); os.remove(dst + '.tmp')
        J2, B2 = matmap.attach_json(J2, B2, bm.getvalue(), bc.getvalue()); glbw.save(dst, J2, B2, {})
    else: glbw.save(dst, J, B, replace)
    for name, st in sites.items():
        rep['sites'][name] = dict(placed=True, centre_mm=[round(float(v), 1) for v in st['centre_mm']], normal=[round(float(v), 3) for v in st['normal']],
                                  size_mm=round(st['size_mm'], 1), flat_mm=round(st['flat_mm'], 2), anchor=st['anchor'], texels=counts[name])
    rep.update(present=True, why='badge on ' + ' and '.join(sites), material_map='made at the colour map\'s size' if made else 'stamped into the car\'s own',
               pitch_mm=dict(colour=round(pb, 2), material=round(pm, 2), normal=round(pn, 2)),
               gutter=dict(colour=counts['gutter_colour'], material=counts['gutter_material'], normal=counts['gutter_normal']),
               values=dict(paint=0, roughness=round(CHROME[1] / 255, 3), metallic=1, coat=1, rim_mm=RIM_MM, bevel_mm=BEVEL_MM, detail_mm=DETAIL_MM),
               seconds=round(time.time() - t0, 2))
    json.dump(rep, open(rep_p, 'w'), indent=1); print(json.dumps({k: rep[k] for k in ('present', 'why', 'pitch_mm', 'seconds')}))


if __name__ == '__main__':
    main(sys.argv[1:])
