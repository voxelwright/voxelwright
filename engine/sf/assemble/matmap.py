# Material map for an uncut car (#961, #976): which texels are repaintable body paint, matte plastic, chrome, glass and lamps,
# as one RGBA8 texture on the outside's colour UVs. Standalone; no node runs it yet.
#   python -I -B matmap.py --high <fair.glb> --low <car.glb> --out <dir> [--length-mm L] [--size 1024]
#   blender -b -P matmap.py -- --render <car-mat.glb> <out dir> [views]     lit renders: the car as the game shades it today, and with the map
#   python -I -B matmap.py --selftest                                         synthetic texels (engine/test/matmap.mjs runs it)
# Writes <out>/car-mat.glb (the car with the map as `extras.materialTexture`, and its G/B as the standard metallicRoughnessTexture
# plus a KHR_materials_clearcoat coat texture, so Blender and other glTF readers show it), <out>/matmap.png, <out>/matmap.json
# and <out>/matmap-sheet.png (albedo, class, roughness, metallic, coat, paint mask splatted in four views).
# Channels: R paint mask (1 = repaintable body paint), G roughness, B metallic, A clear-coat weight.
#
# Tripo's own metallicRoughnessTexture (which reduce_fast.py drops) is not used for values. Measured on the three uncut cars
# (December 9, 2026; texels off the glass and lamps):
#   Rove   white paint rough 0.29 metal 0.29; black cladding rough 0.24 (glossier than the paint) metal 0.00
#   patrol every texel metal 0.41 to 0.59 (paint, trim, glass); rough 0.15 to 0.18 on paint and trim alike
#   Furia  every texel metal 0.00 to 0.02; white paint rough 0.16, arch liners and diffuser 0.41 (the one channel pointing the right way)
# Passed through, the patrol is a half metal (rule 11 in the rendering skill) and the Rove's cladding is glossier than its paint.
# So each texel is given a class and each class one value set (VALUES); Tripo's roughness is one cue for matte, relative to the
# car's own paint, beside the albedo, the height, the surface's openness and its detail. Classes are cleaned on the surface
# (3D neighbours with agreeing normals), not in UV space, where 1,700 charts put unrelated texels side by side.
import sys, os

if 'bpy' in sys.modules or os.path.basename(sys.executable).startswith('blender'):
    pass   # the --render mode is at the bottom; it needs only bpy
else:
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    import io, json, time
    import numpy as np
    from PIL import Image
    from scipy import ndimage as ndi
    from scipy.spatial import cKDTree
    Image.MAX_IMAGE_PIXELS = None

CLASSES = ('paint', 'accent', 'matte', 'chrome', 'glass', 'lamp')
# (paint mask, roughness, metallic, clear coat). paint: the car's own colour, repainted with it. accent: another colour on a coated
# panel (livery, a two-tone roof, gloss black pillars), kept when the car is repainted. matte: unpainted plastic, rubber, grilles,
# liners. Metallic is 0 or 1, never between (a half metal reads as grey plastic). Roughness is the base layer's; the coat is the game's.
VALUES = {'paint': (1.0, 0.30, 0.0, 1.0), 'accent': (0.0, 0.30, 0.0, 1.0), 'matte': (0.0, 0.75, 0.0, 0.0),
          'chrome': (0.0, 0.12, 1.0, 0.0), 'glass': (0.0, 0.05, 0.0, 1.0), 'lamp': (0.0, 0.10, 0.0, 1.0)}
COLOURS = {'paint': (230, 230, 225), 'accent': (70, 120, 255), 'matte': (255, 140, 0), 'chrome': (0, 230, 230), 'glass': (255, 0, 255), 'lamp': (0, 255, 0)}
SIZE = 1024
PAINT_HUE, PAINT_LUM = 0.08, (0.55, 0.04, 1.2, 0.06)   # paint: hue offset (colour minus its grey) within 0.08 of the paint's, luminance in
                           # [0.55 Lp - 0.04, 1.2 Lp + 0.06]: the albedo carries baked shading, so a lower door's white is 0.2 under the roof's
DARK_LUM, NEUTRAL_CHROMA = 0.30, 0.12
LOW_BAND, ACCENT_BAND = 0.12, 0.45          # height fractions: under LOW_BAND a dark texel is matte (splitter, skirt, diffuser); under ACCENT_BAND an off-paint one is
OPEN_RAYS, OPEN_MM, OPEN_MIN = 24, 300.0, 0.35   # openness: share of hemisphere rays that leave within 300 mm; under 0.35 it is enclosed (a grille's inside, a cowl).
                           # It does not find wells: a well without its wheel is open below (liner median 0.92 on the patrol)
DETAIL_MIN = 0.06          # 1 - cos between the high surface's normal and the low one's, averaged over neighbours: grille and vent detail
TRIPO_ROUGH_STEP = 0.15    # Tripo's roughness this far over the car's own paint is a matte vote
DOWN_NY, INSET_MM, INSET_WIN = -0.3, 250.0, (600.0, 50.0)   # low on the car: facing down (a well's roof, a bumper's underside), or a side-facing
                           # texel 250 mm inboard of the widest skin within 600 mm along and 50 mm up (a well's inner wall). Measured against the gate's
                           # arch probe on the three cars: 92 to 99% of liner texels, 1% of door, hood and roof texels. Openness did not find
                           # liners (median 0.92: a well without its wheel is open below).
SKIN_MM = 60.0             # side-facing and this close to the widest skin: the outer skin, where shape cues do not make paint matte
KNN, ROUNDS = 16, 2
REGION_STEP, REGION_MIN = 0.05, 200   # neighbours whose colours differ by under 0.05 per channel are one region (baked shading changes slowly, a livery edge does not)

# ---------------------------------------------------------------- glb
def glb_image(J, B, ti, mode='RGB'):
    im = J['images'][J['textures'][ti]['source']]; v = J['bufferViews'][im['bufferView']]; o = v.get('byteOffset', 0)
    return np.asarray(Image.open(io.BytesIO(B[o:o + v['byteLength']])).convert(mode))


def glb_acc(J, B, i):
    CT = {5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}; NC = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}
    a = J['accessors'][i]; v = J['bufferViews'][a['bufferView']]; o = v.get('byteOffset', 0) + a.get('byteOffset', 0); n = NC[a['type']]
    dt = np.dtype(CT[a['componentType']]); st = v.get('byteStride', 0)
    if st and st != n * dt.itemsize:   # interleaved: the view may end right after the last element, not a whole stride later
        return np.ndarray((a['count'], n), dt, B, offset=o, strides=(st, dt.itemsize)).astype(np.float64)
    return np.frombuffer(B, dt, count=a['count'] * n, offset=o).reshape(a['count'], n).astype(np.float64)


def read_part(path, node=None):
    """(J, B, mesh dict) of the named node's first primitive (or the largest), with its material's images decoded."""
    import glbw
    J, B = glbw.load(path)
    if node is not None: mi = J['nodes'][next(i for i, n in enumerate(J['nodes']) if n.get('name') == node)]['mesh']; p = J['meshes'][mi]['primitives'][0]
    else: p = max((p for m in J['meshes'] for p in m['primitives']), key=lambda p: J['accessors'][p['attributes']['POSITION']]['count'])
    mat = J['materials'][p.get('material', 0)]; pbr = mat.get('pbrMetallicRoughness', {})
    m = dict(pos=glb_acc(J, B, p['attributes']['POSITION']), nrm=glb_acc(J, B, p['attributes']['NORMAL']), uv=glb_acc(J, B, p['attributes']['TEXCOORD_0']),
             idx=glb_acc(J, B, p['indices']).reshape(-1, 3).astype(np.int64), mat=mat)
    if 'baseColorTexture' in pbr: m['base'] = glb_image(J, B, pbr['baseColorTexture']['index'])
    if 'metallicRoughnessTexture' in pbr: m['orm'] = glb_image(J, B, pbr['metallicRoughnessTexture']['index'])
    mk = mat.get('extras', {}).get('maskTexture')
    if mk: m['mask'] = glb_image(J, B, mk['index'], 'RGBA')
    mt = mat.get('extras', {}).get('materialTexture')
    if mt: m['material'] = glb_image(J, B, mt['index'], 'RGBA')
    return J, B, m


def unit(v): return v / np.maximum(np.linalg.norm(v, axis=-1, keepdims=True), 1e-12)


def sample(img, uvs):
    """Bilinear lookup at glTF UVs (v is the image row), wrapping."""
    H, W = img.shape[:2]; x = (uvs[:, 0] % 1) * W - 0.5; y = (uvs[:, 1] % 1) * H - 0.5
    x0 = np.floor(x).astype(int); y0 = np.floor(y).astype(int); fx = (x - x0)[:, None]; fy = (y - y0)[:, None]
    g = lambda yy, xx: img[np.clip(yy, 0, H - 1), np.clip(xx, 0, W - 1)].astype(np.float32)
    return (g(y0, x0) * (1 - fx) + g(y0, x0 + 1) * fx) * (1 - fy) + (g(y0 + 1, x0) * (1 - fx) + g(y0 + 1, x0 + 1) * fx) * fy


def texels(m, size, length_mm):
    """Every covered texel of the outside atlas: (yy, xx, point in mm (x long, y up from the lowest point, z across, centred), unit normal)."""
    import lampmask as LM
    ids = LM.raster_ids(m['uv'], m['idx'], size)
    yy, xx, tri, pt, nr = LM.texel_points(m['pos'], unit(m['nrm']), m['uv'], m['idx'], ids, size)
    P = m['pos']; frame = ((P.min(0) + P.max(0)) / 2, length_mm / np.ptp(P[:, 0]), P[:, 1].min())
    return yy, xx, to_mm(pt, frame), nr, frame


def to_mm(p, frame):
    """Source units to the wells frame: mm, centred in x and z, y up from the low mesh's lowest point."""
    c0, mm, y0 = frame; q = (p - c0) * mm; q[:, 1] = (p[:, 1] - y0) * mm; return q


# ---------------------------------------------------------------- transfer
def scene(P, I):
    import open3d as o3d
    s = o3d.t.geometry.RaycastingScene(); s.add_triangles(o3d.core.Tensor(P.astype(np.float32)), o3d.core.Tensor(I.astype(np.uint32))); return s


def cast(s, O, D):
    import open3d as o3d
    r = s.cast_rays(o3d.core.Tensor(np.c_[O, D].astype(np.float32))); return {k: v.numpy() for k, v in r.items()}


def from_high(h, pt_mm, nr, frame):
    """Tripo's roughness and metallic and the high surface's normal under each texel: rays both ways along the low normal (out 3 mm, in 12 mm
    of the car's scale, as reduce_fast.py's bake), the nearest hit whose high normal agrees within 60 degrees, the closest point otherwise."""
    HP = to_mm(h['pos'], frame)
    HI, HN = h['idx'], unit(h['nrm']); s = scene(HP, HI); L = np.ptp(HP[:, 0])
    def go(org, d, tmax):
        r = cast(s, org, d); th = r['t_hit']; f = r['primitive_ids'].astype(np.int64); b = r['primitive_uvs']
        ok = np.isfinite(th) & (th <= tmax); f = np.where(ok, f, 0)
        hn = (HN[HI[f]] * np.c_[1 - b.sum(1), b][:, :, None]).sum(1); ok &= (hn * nr).sum(1) > 0.5 * np.linalg.norm(hn, axis=1)
        return np.where(ok, th, np.inf), f, b
    e = 1e-4 * L; tO, fO, bO = go(pt_mm - nr * e, nr, 0.003 * L); tI, fI, bI = go(pt_mm + nr * e, -nr, 0.012 * L)
    useI = tI <= tO; f = np.where(useI, fI, fO); b = np.where(useI[:, None], bI, bO); miss = ~np.isfinite(np.minimum(tI, tO))
    if miss.any():
        import open3d as o3d
        c = s.compute_closest_points(o3d.core.Tensor(pt_mm[miss].astype(np.float32))); f[miss] = c['primitive_ids'].numpy(); b[miss] = c['primitive_uvs'].numpy()
    w = np.c_[1 - b.sum(1), b][:, :, None]; huv = (h['uv'][HI[f]] * w).sum(1); hn = unit((HN[HI[f]] * w).sum(1))
    o = sample(h['orm'], huv) / 255.0 if 'orm' in h else np.zeros((len(pt_mm), 3))
    return o[:, 1], o[:, 2], hn, float(miss.mean())


# ---------------------------------------------------------------- features
def openness(s, pt, nr, rays=OPEN_RAYS, reach=OPEN_MM):
    """Share of a cosine-weighted hemisphere of rays from each texel that leave the car within `reach` mm: low in wells, liners, grille insides."""
    k = np.arange(rays) + 0.5; r = np.sqrt(k / rays); ph = k * 2.399963
    loc = np.c_[r * np.cos(ph), r * np.sin(ph), np.sqrt(1 - r * r)]
    a = np.where(np.abs(nr[:, :1]) < 0.9, np.array([[1., 0, 0]]), np.array([[0, 1., 0]]))
    t1 = unit(np.cross(nr, a)); t2 = np.cross(nr, t1); out = np.zeros(len(pt))
    for j in range(rays):
        d = loc[j, 0] * t1 + loc[j, 1] * t2 + loc[j, 2] * nr; th = cast(s, pt + nr * 1.0, d)['t_hit']
        out += ~(th < reach)
    return out / rays


def neighbours(pt, nr, k=KNN):
    """k nearest texels in 3D (mm) and whether each lies on the same sheet (normals within 60 degrees)."""
    d, j = cKDTree(pt).query(pt, k=k); same = (nr[j] * nr[:, None, :]).sum(2) > 0.5
    return j, same & (d < 25.0)


def inset(pt, win=INSET_WIN, cell=25.0):
    """How far each texel sits inboard (mm) of the widest skin on its side within win = (along, up) of it."""
    out = np.zeros(len(pt)); ix = ((pt[:, 0] - pt[:, 0].min()) // cell).astype(int); iy = ((pt[:, 1] - pt[:, 1].min()) // cell).astype(int)
    for s in (-1, 1):
        sel = np.sign(pt[:, 2]) == s; env = np.zeros((ix.max() + 1, iy.max() + 1)); np.maximum.at(env, (ix[sel], iy[sel]), np.abs(pt[sel, 2]))
        env = ndi.maximum_filter(env, size=(2 * int(win[0] / cell) + 1, 2 * int(win[1] / cell) + 1)); out[sel] = env[ix[sel], iy[sel]] - np.abs(pt[sel, 2])
    return out


def smooth_mean(v, nb):
    j, same = nb; return (v[j] * same).sum(1) / np.maximum(same.sum(1), 1)


def paint_colour(alb, h, opn, nr, free):
    """The car's own colour: the commonest colour (1/8 bins per channel) over open texels in the upper body, off the glass and lamps."""
    sel = free & (h > 0.35) & (opn > 0.6) & (nr[:, 1] > -0.3)
    if sel.sum() < 100: sel = free   # no open upper body (a part, not a car): the commonest colour off the glass and lamps
    if not sel.any(): sys.exit('matmap: every texel is glass or lamp; no paint colour to find')
    q = np.clip((alb[sel] * 8).astype(int), 0, 7); key = q[:, 0] * 64 + q[:, 1] * 8 + q[:, 2]
    top = np.bincount(key, minlength=512).argmax(); return alb[sel][key == top].mean(0), float((key == top).mean())


# ---------------------------------------------------------------- classes
def near_paint(alb, lum, pc):
    lp = float(pc @ np.array([0.299, 0.587, 0.114])); a, b, c, d = PAINT_LUM
    return (np.linalg.norm((alb - lum[:, None]) - (pc - lp), axis=1) < PAINT_HUE) & (lum > a * lp - b) & (lum < c * lp + d)


def regions(alb, nb, step=REGION_STEP):
    """Connected regions of the surface: same-sheet 3D neighbours whose albedo differs by under `step` in every channel."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    j, same = nb; n = len(alb); i = np.repeat(np.arange(n), j.shape[1]); jj = j.ravel()
    ok = same.ravel() & (np.abs(alb[i] - alb[jj]).max(1) < step)
    return connected_components(coo_matrix((np.ones(ok.sum()), (i[ok], jj[ok])), shape=(n, n)), directed=False)[1]


def by_region(near, reg, min_size=REGION_MIN):
    """Texels near the paint colour, and every texel of a region (200 texels or more) mostly near it: the highlights baked into a black hood go
    with it. A region only adds paint, never takes it away: on car2nb a region leaked through soft edges into the liners and glass, was mostly
    not near, and took the whole white body out of the paint (1.2% paint; matgate's panel row caught it at 0.03 repaintable)."""
    size = np.bincount(reg); frac = np.bincount(reg, near.astype(float)) / np.maximum(size, 1)
    return near | ((size[reg] >= min_size) & (frac[reg] > 0.5))


def classify(f, reg=None):
    """f: per-texel features (alb, mask, h, ny, nz, inset, open, detail, t_rough, t_metal). Returns (class index per texel, report).
    Mask channels decide glass and lamps. A texel near the paint colour is paint unless it is dark and matte by position or shape;
    a dark neutral texel off the paint colour is matte low on the car or where shape says so, else an accent (gloss black roof, pillars)."""
    alb, mk = f['alb'], f['mask']; lum = alb @ np.array([0.299, 0.587, 0.114]); chroma = alb.max(1) - alb.min(1)
    glass = mk[:, 0] > 127; lamp = (mk[:, 1:] > 127).any(1); free = ~glass & ~lamp
    pc, share = paint_colour(alb, f['h'], f['open'], np.c_[np.zeros_like(f['ny']), f['ny'], np.zeros_like(f['ny'])], free)
    near = near_paint(alb, lum, pc)
    if reg is not None: near = by_region(near, reg)
    ref = free & near & (f['h'] > 0.35) & (f['open'] > 0.6)
    t_paint_rough = float(np.median(f['t_rough'][ref])) if ref.any() else 0.0; t_paint_metal = float(np.median(f['t_metal'][ref])) if ref.any() else 0.0
    darkish = (lum < DARK_LUM) & (chroma < NEUTRAL_CHROMA)
    # On a dark paint (the patrol) the shape cues count only in the lower car: above it, a sharp crease on a fender peak reads as detail (paint's
    # own detail p90 is 0.05 to 0.07) and a cowl as enclosed, and they are paint. Off the paint colour (a white car's cowl, rails, grille) they count everywhere.
    low = f['h'] < ACCENT_BAND
    cue = (f['open'] < OPEN_MIN) | (f['detail'] > DETAIL_MIN) | (f['t_rough'] > t_paint_rough + TRIPO_ROUGH_STEP)
    well = (f['ny'] < DOWN_NY) | ((np.abs(f['nz']) > 0.5) & (f['inset'] > INSET_MM))
    # The outer skin's side (within SKIN_MM of the widest skin) is the fender itself: a crease at its arch lip reads as detail, and on a dark
    # paint it stayed matte as a thin rim round every arch (the patrol, run6). Shape cues do not turn paint-coloured skin matte; position still does.
    skin = (np.abs(f['nz']) > 0.5) & (f['inset'] < SKIN_MM)
    matte = free & darkish & ((near & ((low & (well | (cue & ~skin))) | (f['h'] < LOW_BAND))) | (~near & (cue | low)))
    chrome = free & ~near & (chroma < NEUTRAL_CHROMA) & (lum > 0.3) & (f['t_metal'] >= max(0.6, t_paint_metal + 0.3))
    cls = np.full(len(alb), CLASSES.index('accent'))
    cls[free & near] = CLASSES.index('paint'); cls[matte] = CLASSES.index('matte'); cls[chrome] = CLASSES.index('chrome')
    cls[glass] = CLASSES.index('glass'); cls[lamp] = CLASSES.index('lamp')
    rep = dict(paint_rgb=[round(float(x), 3) for x in pc], paint_bin_share=round(share, 3), tripo_paint=dict(rough=round(t_paint_rough, 3), metal=round(t_paint_metal, 3)))
    return cls, rep


def clean(cls, nb, rounds=ROUNDS):
    """Majority of each texel's same-sheet 3D neighbours, glass and lamps fixed (the mask map owns them)."""
    j, same = nb; fixed = np.isin(cls, [CLASSES.index('glass'), CLASSES.index('lamp')])
    for _ in range(rounds):
        votes = np.zeros((len(cls), len(CLASSES)))
        for c in range(len(CLASSES)): votes[:, c] = ((cls[j] == c) & same).sum(1)
        new = votes.argmax(1); cls = np.where(fixed | (votes.max(1) == 0), cls, new)
    return cls


def raster(yy, xx, vals, size):
    """Covered texels, then every empty texel from its nearest covered one, so the texture filter never draws a seam."""
    img = np.zeros((size, size, vals.shape[1]), np.float32); m = np.zeros((size, size), bool); img[yy, xx] = vals; m[yy, xx] = True
    _, (iy, ix) = ndi.distance_transform_edt(~m, return_indices=True); return img[iy, ix]


# ---------------------------------------------------------------- outputs
def attach(src, dst, mat_png, coat_png, node='outside'):
    """The car plus the map as `extras.materialTexture`, its G/B as the standard metallicRoughnessTexture (factors 1) and its A as a
    KHR_materials_clearcoat texture, so glTF readers show the same material the game reads."""
    import glbw
    J, B = glbw.load(src); J, B = attach_json(J, B, mat_png, coat_png, node); glbw.save(dst, J, B, {})


def attach_json(J, B, mat_png, coat_png, node='outside'):
    """attach() on a loaded GLB (glbw.load's J and B): returns (J, B) with the map added (badge.py adds a map this way when the car has none)."""
    B = bytearray(B)
    def add_image(png, name):
        while len(B) % 4: B.append(0)
        J['bufferViews'].append({'buffer': 0, 'byteOffset': len(B), 'byteLength': len(png)}); B.extend(png)
        J.setdefault('images', []).append({'bufferView': len(J['bufferViews']) - 1, 'mimeType': 'image/png', 'name': name})
        J.setdefault('textures', []).append({'source': len(J['images']) - 1, 'sampler': 0} if J.get('samplers') else {'source': len(J['images']) - 1})
        return len(J['textures']) - 1
    tm = add_image(mat_png, f'{node}_material'); tc = add_image(coat_png, f'{node}_coat')
    ni = next(i for i, n in enumerate(J['nodes']) if n.get('name') == node)
    mat = J['materials'][J['meshes'][J['nodes'][ni]['mesh']]['primitives'][0]['material']]
    mat.setdefault('extras', {})['materialTexture'] = {'index': tm}
    pbr = mat.setdefault('pbrMetallicRoughness', {}); pbr['metallicRoughnessTexture'] = {'index': tm}; pbr['metallicFactor'] = 1.0; pbr['roughnessFactor'] = 1.0
    mat.setdefault('extensions', {})['KHR_materials_clearcoat'] = {'clearcoatFactor': 1.0, 'clearcoatTexture': {'index': tc}, 'clearcoatRoughnessFactor': 0.04}
    used = J.setdefault('extensionsUsed', [])
    if 'KHR_materials_clearcoat' not in used: used.append('KHR_materials_clearcoat')
    return J, bytes(B)


VIEW_AXES = {'left': ((0, 0, -1.), (-1., 0, 0), (0, 1., 0)), 'front': ((1., 0, 0), (0, 0, -1.), (0, 1., 0)),
             'rear': ((-1., 0, 0), (0, 0, 1.), (0, 1., 0)), 'top': ((0, 1., 0), (-1., 0, 0), (0, 0, -1.))}


def splat(pt, nr, cols, view, width=640):
    """Orthographic splat of coloured texel points, nearest last (a z-ordered point picture, no renderer)."""
    t, r, up = (np.array(a) for a in VIEW_AXES[view]); u, v, d = pt @ r, pt @ up, pt @ t
    s = (width - 20) / np.ptp(pt[:, 0]); x = ((u - u.min()) * s + 10).astype(int); y = ((v.max() - v) * s + 10).astype(int)
    face = (nr @ t) > 0.05; o = np.argsort(d[face]); xs, ys, cs = x[face][o], y[face][o], cols[face][o]
    img = np.full((y.max() + 12, x.max() + 12, 3), 255, np.uint8)
    for dy in (0, 1):
        for dx in (0, 1): img[ys + dy, xs + dx] = cs
    return img


def sheet(pt, nr, rows, path, width=640):
    out = []
    for cols in rows:
        ims = [splat(pt, nr, cols, v, width) for v in ('left', 'front', 'rear', 'top')]
        R = np.full((max(i.shape[0] for i in ims), sum(i.shape[1] for i in ims), 3), 255, np.uint8); x = 0
        for i in ims: R[:i.shape[0], x:x + i.shape[1]] = i; x += i.shape[1]
        out.append(R)
    S = np.full((sum(r.shape[0] for r in out), max(r.shape[1] for r in out), 3), 255, np.uint8); y = 0
    for r in out: S[y:y + r.shape[0], :r.shape[1]] = r; y += r.shape[0]
    Image.fromarray(S).save(path)


def grey(a): return (np.repeat(np.clip(a, 0, 1)[:, None], 3, 1) * 255).astype(np.uint8)


def main(argv):
    def opt(k, d=None): return argv[argv.index(k) + 1] if k in argv else d
    high, low, out = opt('--high'), opt('--low'), opt('--out'); size = int(opt('--size', SIZE))
    length = float(opt('--length-mm', os.environ.get('CAR_MM', 'nan')))
    if not (high and low and out) or not np.isfinite(length):
        sys.exit('matmap: usage: matmap.py --high <fair.glb> --low <car.glb> --out <dir> --length-mm <mm> (or CAR_MM)')
    os.makedirs(out, exist_ok=True); t0 = time.time(); T = {}
    def mark(k): T[k] = round(time.time() - t0 - sum(T.values()), 1)
    _, _, lo = read_part(low, 'outside')
    if 'mask' not in lo: sys.exit(f'matmap: {low} has no mask map (extras.maskTexture); run the lampmask node first')
    yy, xx, pt, nr, frame = texels(lo, size, length); mark('texels')
    _, _, hi = read_part(high)
    if 'orm' not in hi: print(f'matmap: {high} has no metallicRoughnessTexture; Tripo cues off', flush=True)
    t_rough, t_metal, hn, miss = from_high(hi, pt, nr, frame); del hi; mark('transfer')
    opn = openness(scene(to_mm(lo['pos'], frame), lo['idx']), pt, nr); mark('openness')
    nb = neighbours(pt, nr); detail = smooth_mean(1 - np.clip((hn * nr).sum(1), -1, 1), nb); mark('neighbours')
    tuv = (np.stack([xx, yy], 1) + 0.5) / size
    f = dict(alb=sample(lo['base'], tuv) / 255.0, mask=lo['mask'][(yy * lo['mask'].shape[0]) // size, (xx * lo['mask'].shape[1]) // size], h=(pt[:, 1] - pt[:, 1].min()) / np.ptp(pt[:, 1]), ny=nr[:, 1], nz=nr[:, 2], inset=inset(pt), open=opn, detail=detail, t_rough=t_rough, t_metal=t_metal)
    reg = regions(f['alb'], nb); cls, rep = classify(f, reg); cls = clean(cls, nb); rep['largest_region_share'] = round(float(np.bincount(reg).max() / len(reg)), 3); mark('classify')
    V = np.array([VALUES[c] for c in CLASSES]); vals = V[cls]
    img = np.clip(raster(yy, xx, vals, size) * 255 + 0.5, 0, 255).astype(np.uint8)
    b1 = io.BytesIO(); Image.fromarray(img, 'RGBA').save(b1, 'PNG'); 
    with open(f'{out}/matmap.png', 'wb') as fh: fh.write(b1.getvalue())
   
    coat = np.repeat(img[..., 3:4], 3, 2); b2 = io.BytesIO(); Image.fromarray(coat, 'RGB').save(b2, 'PNG')
    attach(low, f'{out}/car-mat.glb', b1.getvalue(), b2.getvalue()); mark('write')
    ccol = np.array([COLOURS[c] for c in CLASSES], np.uint8)[cls]
    sheet(pt, nr, [(f['alb'] * 255).astype(np.uint8), ccol, grey(vals[:, 1]), grey(vals[:, 2]), grey(vals[:, 3]), grey(vals[:, 0])], f'{out}/matmap-sheet.png')
    sheet(pt, nr, [(f['alb'] * 255).astype(np.uint8), grey(t_rough), grey(t_metal), grey(opn), grey(detail * 8)], f'{out}/matmap-cues.png'); mark('sheets')
    # the audit: Tripo's own channels within each final class, so a later generator's channels can be judged the same way
    audit = {c: dict(share=round(float((cls == k).mean()), 4), tripo_rough=np.percentile(t_rough[cls == k], [10, 50, 90]).round(2).tolist(),
                     tripo_metal=np.percentile(t_metal[cls == k], [10, 50, 90]).round(2).tolist()) for k, c in enumerate(CLASSES) if (cls == k).any()}
    rep.update(size=size, texels=int(len(cls)), ray_miss=round(miss, 4), classes=audit, values={c: VALUES[c] for c in CLASSES}, seconds=T, total_s=round(time.time() - t0, 1),
               channels='R paint mask, G roughness, B metallic, A clear coat')
    with open(f'{out}/matmap.json', 'w') as fh: json.dump(rep, fh, indent=1)
    print(json.dumps({k: rep[k] for k in ('paint_rgb', 'tripo_paint', 'total_s')}), flush=True)
    for c, a in audit.items(): print(f'  {c:7s} {a["share"]:.3f}  tripo rough {a["tripo_rough"]} metal {a["tripo_metal"]}')


def selftest():
    """Synthetic texels, no files. A black car whose hood carries a baked grey highlight (a slow gradient) and a white livery patch (a sharp
    edge): the gradient stays paint, the patch is a coated accent. A white car: its black roof is a gloss accent, its black lower band and a
    well's down-facing roof matte, its glass glass. Tripo's metallic at 0.52 everywhere (the patrol) never reaches the map: metallic is 0 or 1."""
    bad = []
    def feats(pt, nr, alb, h, mask=None, t_metal=0.52):
        n = len(pt); return dict(alb=alb, mask=np.zeros((n, 4), np.uint8) if mask is None else mask, h=h, ny=nr[:, 1], nz=nr[:, 2], inset=inset(pt),
                                 open=np.ones(n), detail=np.zeros(n), t_rough=np.full(n, 0.16), t_metal=np.full(n, t_metal))
    g = np.mgrid[0:120, 0:100].reshape(2, -1).T.astype(float) * 4.0                      # a 480 x 400 mm door, 4 mm texels
    pt = np.c_[g[:, 0] - 240, 700 + g[:, 1], np.full(len(g), 900.)]; nr = np.tile([0, 0, 1.], (len(g), 1))
    col = g[:, 0] / 4; alb = np.full((len(g), 3), 0.03)
    grad = (col >= 30) & (col < 90); alb[grad] = (0.03 + (col[grad] - 30) * 0.005)[:, None]   # 0.03 to 0.33, 0.005 a texel
    patch = col >= 100; alb[patch] = 0.92
    w = np.mgrid[0:40, 0:40].reshape(2, -1).T.astype(float) * 4.0                         # a well's inner wall: black, side-facing, 300 mm inboard, low
    wall = np.r_[np.zeros(len(g), bool), np.ones(len(w), bool)]
    pt = np.r_[pt, np.c_[w[:, 0] - 100, 700 + w[:, 1], np.full(len(w), 600.)]]; nr = np.r_[nr, np.tile([0, 0, 1.], (len(w), 1))]; alb = np.r_[alb, np.full((len(w), 3), 0.03)]
    grad, patch = np.r_[grad, np.zeros(len(w), bool)], np.r_[patch, np.zeros(len(w), bool)]
    f = feats(pt, nr, alb, np.where(wall, 0.3, 0.7)); nb = neighbours(pt, nr)
    cls = clean(classify(f, regions(alb, nb))[0], nb)
    w_ok = (cls[wall] == CLASSES.index('matte')).mean()
    print(f"  {'ok  ' if w_ok > 0.95 else 'BAD '} black car: a well's inner wall, black like the paint, read as matte {w_ok:.3f}")
    if w_ok <= 0.95: bad.append('well wall')
    p_ok = (cls[grad] == CLASSES.index('paint')).mean(); a_ok = (cls[patch] == CLASSES.index('accent')).mean()
    print(f"  {'ok  ' if p_ok > 0.95 else 'BAD '} black car: baked highlight read as paint {p_ok:.3f}")
    print(f"  {'ok  ' if a_ok > 0.95 else 'BAD '} black car: white livery patch read as accent {a_ok:.3f}")
    bad += ['highlight'] * int(p_ok <= 0.95) + ['livery'] * int(a_ok <= 0.95)
    # a region that leaks (car2nb): a white panel joined by a soft edge (0.022 a texel) to a larger black liner region; the white stays paint
    g2 = np.mgrid[0:160, 0:60].reshape(2, -1).T.astype(float) * 4.0; c2 = g2[:, 0] / 4
    p2 = np.c_[g2[:, 0] - 320, 700 + g2[:, 1], np.full(len(g2), 900.)]; n2 = np.tile([0, 0, 1.], (len(g2), 1))
    a2 = np.full((len(g2), 3), 0.03); a2[c2 < 40] = 0.92; m2 = (c2 >= 40) & (c2 < 80); a2[m2] = (0.92 - (c2[m2] - 40) * 0.0222)[:, None]
    f = feats(p2, n2, a2, np.where(c2 < 60, 0.7, 0.2), t_metal=0.0); nb = neighbours(p2, n2); cls = clean(classify(f, regions(a2, nb))[0], nb)
    l_ok = (cls[c2 < 40] == CLASSES.index('paint')).mean()
    print(f"  {'ok  ' if l_ok > 0.95 else 'BAD '} leaking region: white panel joined to black liners stays paint {l_ok:.3f}")
    if l_ok <= 0.95: bad.append('leaking region')
    # a white car: door (paint), roof band (black, up-facing, high), sill band (black, low), well roof (black, facing down, low), glass
    parts = []
    def part(x0, y0, z0, nrm, colr, n=40, m=40, glass=False):
        q = np.mgrid[0:n, 0:m].reshape(2, -1).T.astype(float) * 4.0
        p = np.c_[x0 + q[:, 0], np.full(len(q), y0) if nrm[1] else y0 + q[:, 1], z0 + q[:, 1] if nrm[1] else np.full(len(q), z0)]
        parts.append((p, np.tile(nrm, (len(q), 1)), np.tile(colr, (len(q), 1)), np.full(len(q), glass)))
    part(-600, 500, 900, [0, 0, 1.], [0.94] * 3, 150, 100)      # door
    part(-600, 1400, 0, [0, 1., 0], [0.03] * 3, 150, 40)        # roof, black
    part(-600, 30, 900, [0, 0, 1.], [0.03] * 3, 150, 20)        # sill band, black, low
    part(1200, 400, 700, [0, -1., 0], [0.03] * 3, 60, 40)       # a well's roof, facing down
    part(-600, 1000, 850, [0, 0, 1.], [0.2, 0.22, 0.25], 100, 40, glass=True)
    P = np.concatenate([p[0] for p in parts]); N = np.concatenate([p[1] for p in parts]); A = np.concatenate([p[2] for p in parts]); G = np.concatenate([p[3] for p in parts])
    P = np.r_[P, [[0, 0, 0], [0, 1500, 0]]]; N = np.r_[N, [[0, -1., 0], [0, 1., 0]]]; A = np.r_[A, [[0.5] * 3] * 2]; G = np.r_[G, [False, False]]
    mk = np.zeros((len(P), 4), np.uint8); mk[G, 0] = 255
    f = feats(P, N, A, P[:, 1] / 1500, mk, t_metal=0.0); nb = neighbours(P, N); cls = clean(classify(f, regions(A, nb))[0], nb)
    k = np.cumsum([0] + [len(p[0]) for p in parts])
    for (name, want), a, b in zip([('door', 'paint'), ('roof', 'accent'), ('sill', 'matte'), ('well roof', 'matte'), ('glass', 'glass')], k[:-1], k[1:]):
        share = (cls[a:b] == CLASSES.index(want)).mean(); print(f"  {'ok  ' if share > 0.95 else 'BAD '} white car: {name} read as {want} {share:.3f}")
        if share <= 0.95: bad.append(name)
    V = np.array([VALUES[c] for c in CLASSES])
    if not np.isin(V[:, 2], [0.0, 1.0]).all(): bad.append('a class with a half metal')
    img = raster(np.array([1, 1, 6]), np.array([1, 2, 6]), np.array([[0.2], [0.2], [0.9]]), 8)
    if (img == 0).any(): bad.append('raster left an empty texel (the filter would draw a seam)')
    if bad: sys.exit(f'matmap selftest: {bad}')
    print('matmap selftest ok')


# ---------------------------------------------------------------- lit renders (Blender)
def render(glb, out, views):
    """The car as the game shades it today (rough 0.35, metal 0, coat 1 everywhere) beside the car with the map, in one studio light."""
    import bpy, math
    from mathutils import Vector
    os.makedirs(out, exist_ok=True)
    for tag in ('flat', 'mat'):
        bpy.ops.wm.read_factory_settings(use_empty=True); bpy.ops.import_scene.gltf(filepath=glb)
        body = [o for o in bpy.context.scene.objects if o.type == 'MESH']
        for o in body:
            for s in o.material_slots:
                nt = s.material.node_tree; b = next(n for n in nt.nodes if n.type == 'BSDF_PRINCIPLED')
                if tag == 'flat':
                    for k in ('Metallic', 'Roughness', 'Coat Weight'):
                        for l in list(b.inputs[k].links): nt.links.remove(l)
                    b.inputs['Metallic'].default_value = 0.0; b.inputs['Roughness'].default_value = 0.35; b.inputs['Coat Weight'].default_value = 1.0
                b.inputs['Coat Roughness'].default_value = 0.04
        lo = Vector((1e9,) * 3); hi = Vector((-1e9,) * 3)
        for o in body:
            for v in o.data.vertices: p = o.matrix_world @ v.co; lo = Vector(map(min, lo, p)); hi = Vector(map(max, hi, p))
        sc = bpy.context.scene; sc.render.engine = 'CYCLES'; sc.cycles.device = 'CPU'; sc.cycles.samples = int(os.environ.get('SAMPLES', '32'))
        sc.cycles.use_denoising = True; sc.view_settings.view_transform = 'Standard'
        w = bpy.data.worlds.new('w'); sc.world = w; w.use_nodes = True; w.node_tree.nodes['Background'].inputs['Color'].default_value = (0.25, 0.26, 0.28, 1)
        mid = (lo + hi) / 2; L = hi.x - lo.x; Hh = hi.z - lo.z
        bpy.ops.mesh.primitive_plane_add(size=L * 30, location=(mid.x, mid.y, lo.z))
        fl = bpy.data.materials.new('floor'); fl.use_nodes = True; fl.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (0.05, 0.05, 0.055, 1)
        bpy.context.object.data.materials.append(fl)
        tube = bpy.data.materials.new('tube'); tube.use_nodes = True; tb = tube.node_tree.nodes['Principled BSDF']
        tb.inputs['Emission Color'].default_value = (1, 1, 1, 1); tb.inputs['Emission Strength'].default_value = 20
        for loc, scl in (((mid.x, mid.y + L * 0.75, lo.z + Hh * 1.6), (L * 2.2, L * 0.035, L * 0.02)), ((mid.x, mid.y - L * 0.75, lo.z + Hh * 1.6), (L * 2.2, L * 0.035, L * 0.02)),
                         ((mid.x, mid.y, hi.z + Hh * 1.6), (L * 1.8, L * 0.035, L * 0.02)), ((mid.x + L * 0.95, mid.y, lo.z + Hh * 1.9), (L * 0.035, L * 1.6, L * 0.02)),
                         ((mid.x - L * 0.95, mid.y, lo.z + Hh * 1.9), (L * 0.035, L * 1.6, L * 0.02))):
            bpy.ops.mesh.primitive_cube_add(size=1, location=loc); bpy.context.object.scale = scl; bpy.context.object.data.materials.append(tube); bpy.context.object.visible_camera = False
        sun = bpy.data.objects.new('sun', bpy.data.lights.new('sun', 'SUN')); sun.data.energy = 3.0; sc.collection.objects.link(sun); sun.rotation_euler = (math.radians(40), 0, math.radians(30))
        cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam')); sc.collection.objects.link(cam); sc.camera = cam; cam.data.lens = 50
        ctr = Vector((mid.x, mid.y, lo.z + Hh * 0.45)); fwd = Vector((1, 0, 0)); left = Vector((0, 1, 0))
        dirs = {'front34': fwd * 0.8 + left * 0.6 + Vector((0, 0, 0.25)), 'rear34': -fwd * 0.8 + left * 0.6 + Vector((0, 0, 0.25)), 'side': left + Vector((0, 0, 0.06)),
                'front34low': fwd * 0.8 + left * 0.6 + Vector((0, 0, 0.02)), 'rear': -fwd + Vector((0, 0, 0.1))}
        for name in views:
            cam.location = ctr + dirs[name].normalized() * L * 1.5; cam.rotation_euler = (ctr - cam.location).to_track_quat('-Z', 'Y').to_euler()
            sc.render.resolution_x, sc.render.resolution_y = 1400, 800; sc.render.filepath = f'{out}/{tag}-{name}.png'; bpy.ops.render.render(write_still=True)
            print('RENDER', tag, name, flush=True)


if __name__ == '__main__':
    a = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else sys.argv[1:]
    if a and a[0] == '--render': render(a[1], a[2], (a[3] if len(a) > 3 else 'front34,rear34,side').split(','))
    elif a and a[0] == '--selftest': selftest()
    else: main(a)
