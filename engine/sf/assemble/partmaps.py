# Part maps (#2004): the outside's lamp, glass and paint maps, written from ONE set of part outlines, each as the distance to the outline.
#   python -I -B partmaps.py <body.glb> <car in.glb> <projection.npz> <key views dir> <mesh views dir> <car out.glb> <out partmaps.json>    CAR_MM set
#
# The outlines are the key views' flat colours (glass, head lamp, tail lamp, reflector) on the cameras lampmask.py fitted. No texel is
# given a class. Each view holds the signed distance in mm to every part's outline (inside positive), each texel takes the distance from the
# views that see it, weighted to the squarest, and the map stores 0.5 + d / (2 * REACH_MM). Bilinear filtering of a distance is a straight
# edge, so an outline does not follow the atlas's own grid, and both sides of a UV cut read the same distance. The page turns it into
# coverage with the pixel's footprint (husk-view.ts), because the glTF textures say `extras.edges = "distance"`.
#   mask      R glass, G head lamp, B tail lamp, A reflector (as is; husk-pack.mjs inverts A)
#   material  R paint: the source picture's paint colour AND outside every part, so the two maps cannot disagree. G roughness, B metal,
#             A coat stay skin.py's, moved only where the paint coverage moved.
# Parts come from the four square-on views. The top and 45 degree views add paint on the surfaces those see poorly. A spoiler hides a band
# of the rear pane from the square-on rear view, so the pane is grown in the 45 degree rear view (whole_pane).
import io, json, os, sys, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from concurrent.futures import ThreadPoolExecutor
import numpy as np
from PIL import Image
from scipy import ndimage as ndi
from scipy.spatial import cKDTree
import cutlamps as CL
import glbw
import lampmask as LM
import projection

SIZE = 1024                 # both maps: the size the page's mask already is (#2004; 2304 looked nearly the same at the chase camera)
REACH_MM = 16.0             # mm a stored distance runs either side of an outline: over two texels of a 1024 px map
MM_PER_PX = 1.8             # the grid the outlines are worked in
SMOOTH_MM = 3.0             # an outline's own smoothing: a key view's pixel is about 5 mm and its mask has pixel stairs
VIS_MM = 9.0                # a texel is seen when the view's depth there is within this
UNSEEN = -200.0
PARTS = ('glass', 'head', 'tail', 'reflector')          # the mask's channels R, G, B, A
RIM_MM, RIM_SHARE = 8, .25             # how far into a lamp its outline may be wrong, and the paint-hue share over which the lamp is the paint's colour
S2 = np.sqrt(.5)
EXTRA = {'top': (np.array([0., 1, 0]), np.array([0., 0, 1]), np.array([1., 0, 0])),           # toward camera, image right, image up
         'front45': (np.array([S2, S2, 0]), np.array([0., 0, -1]), np.array([-S2, S2, 0])),
         'rear45': (np.array([-S2, S2, 0]), np.array([0., 0, 1]), np.array([S2, S2, 0]))}
# (roughness, metal, coat) a texel moves toward where the paint coverage differs from skin.py's: skin.material's own paint and satin trim.
PAINT, TRIM, LENS = (.28, 0., 1.), (.72, 0., .06), (.08, 0., 1.)


def ramp(x): return np.clip(x, 0, 1)


class View:
    """An orthographic camera: t toward it, r image right, up; A = su, sv, tu, tv as cutlamps.Cam."""
    def __init__(self, t, r, up, A, shape): self.t, self.r, self.up, self.A, self.shape = t, r, up, A, shape
    def proj(self, P): su, sv, tu, tv = self.A; return su * (P @ self.r) + tu, -sv * (P @ self.up) + tv

    def draw(self, body):
        h, w = self.shape; su, sv, tu, tv = self.A; self.z = np.full(h * w, np.nan, np.float32); self.rgb = np.zeros((h * w, 3), np.float32)
        for y0 in range(0, h, 256):                     # in bands: a whole view's rays at once is a few hundred MB
            y, x = np.mgrid[y0:min(y0 + 256, h), 0:w]
            a = ((x.ravel() - tu) / su)[:, None] * self.r + (-(y.ravel() - tv) / sv)[:, None] * self.up + CL.FAR * self.t
            hit = CL.cast(body.scn, a, -self.t); ok = np.flatnonzero(np.isfinite(hit['t_hit'])); at = y0 * w + ok
            self.z[at] = CL.FAR - hit['t_hit'][ok]
            self.rgb[at] = body.colour(hit['primitive_ids'][ok].astype(np.int64), hit['primitive_uvs'][ok]) * 255
        self.z, self.rgb = self.z.reshape(h, w), self.rgb.reshape(h, w, 3); self.on = np.isfinite(self.z); return self

    def points(self, y, x): su, sv, tu, tv = self.A; return ((x - tu) / su)[:, None] * self.r + (-(y - tv) / sv)[:, None] * self.up + self.z[y, x][:, None] * self.t
    def at(self, field, u, v, order=1, fill=UNSEEN): return ndi.map_coordinates(field, [v, u], order=order, mode='constant', cval=fill)

    def sees(self, P):
        u, v = self.proj(P); z = np.where(self.on, self.z, -1e6)
        return np.abs(self.at(z, u, v, 0, -1e6) - P @ self.t) < VIS_MM, u, v


def square_view(name, cam, mesh_shape, key_rgb8, fit):
    """A square-on view on the MM_PER_PX grid with its key masks: `cam` is lampmask's camera in the mesh view's pixels, `fit` its
    key view's (scale, dx, dy) onto the mesh view (cutlamps.warp_frame). The key view is read at its own resolution."""
    H, W = mesh_shape; S = max(1, int(round(cam.mm_per_px() / MM_PER_PX))); su, sv, tu, tv = cam.A; mid = (S - 1) / 2
    v = View(*CL.VIEWS[name], CL.UP, [su * S, sv * S, tu * S + mid, tv * S + mid], (H * S, W * S))
    Y, X = (np.mgrid[0:H * S, 0:W * S].astype(np.float64) + .5) / S - .5                # mesh view pixels
    s, dx, dy = fit; yk = s * (Y - H / 2) + H / 2 + dy; xk = s * (X - W / 2) + W / 2 + dx; kh, kw = key_rgb8.shape[:2]
    at = [(yk + .5) * kh / H - .5, (xk + .5) * kw / W - .5]
    v.key = {c: ndi.map_coordinates(LM.key_mask(key_rgb8, LM.KEYS[c]).astype(np.float32), at, order=1, mode='constant') > .5 for c in PARTS}
    return v


def distance(mask, on, mpp):
    """Signed mm to a mask's smoothed outline, inside positive. Off the body a pixel takes the nearest body pixel's side, so a part that
    runs over the silhouette gets no false outline there. Within 2 px the level set itself gives the sub-pixel part."""
    if not mask.any(): return np.full(mask.shape, UNSEEN, np.float32)
    i = ndi.distance_transform_edt(~on, return_distances=False, return_indices=True)
    s = ndi.gaussian_filter(mask[i[0], i[1]].astype(np.float32), SMOOTH_MM / mpp); del i
    b = s > .5
    d = np.where(b, ndi.distance_transform_edt(b) - .5, .5 - ndi.distance_transform_edt(~b)).astype(np.float32)
    gy, gx = np.gradient(s); near = (s - .5) / np.maximum(np.hypot(gx, gy), 1e-3); k = np.clip((np.abs(d) - 1) / 2, 0, 1)
    return (((1 - k) * np.clip(near, -3, 3) + k * d) * mpp).astype(np.float32)


def pigment(rgb):
    """The paint's hue as skin.py reads it, from the side views' body pixels (n, 3); None on a car whose paint has none."""
    lo, hi = rgb.min(1), rgb.max(1); s = (hi - lo > 55) & (hi > 90)
    if s.sum() < .25 * len(rgb): return None
    return np.median((rgb[s] - lo[s, None]) / (hi - lo)[s, None], 0)


def painted(rgb, mode):
    """(paint, neutral highlight) of each colour 0..255: skin.material's hue rule."""
    lo, hi = rgb.min(-1), rgb.max(-1); ch = hi - lo
    if mode is None: return ramp((hi - 24) / 36) * ramp((.58 - ch / hi.clip(1)) / .3), np.zeros(hi.shape)
    far = np.abs((rgb - lo[..., None]) / np.maximum(ch, 1)[..., None] - mode).max(-1)
    return ramp((ch - 10) / 22) * ramp((.38 - far) / .19), ramp((lo - 110) / 30) * ramp((40 - ch) / 12)


def areas(m, least): l, _ = ndi.label(m); c = np.bincount(l.ravel()); c[0] = 0; return (c >= least)[l]


def paint_side(v, mode, named, mpp):
    """A view's painted pixels. A wide bright neutral patch is the paint's own baked highlight; a shut line is not a part (the colour
    map's own dark carries it); crumbs of either side are dropped."""
    cm2 = lambda a: int(a * 100 / mpp ** 2); p, white = painted(v.rgb, mode)
    bright = (white > .5) & v.on & ~named; wide = areas(bright, cm2(45)); m = (p > .5) | wide
    m = ndi.binary_closing(np.pad(m & v.on, 8), iterations=4)[8:-8, 8:-8] & v.on
    m = areas(m, cm2(4)); m |= v.on & ~areas(v.on & ~m, cm2(4))
    return m


def carried(v, squares, cls):
    """A part's pixels in another view: each of its surface points looked up in the square views that see it."""
    y, x = np.nonzero(v.on); P = v.points(y, x); hit = np.zeros(len(P), bool)
    for q in squares:
        if not q.key[cls].any(): continue
        ok, u, w = q.sees(P); hit |= ok & (q.at(q.key[cls].astype(np.float32), u, w, 0, 0) > .5)
    out = np.zeros(v.on.shape, bool); out[y, x] = hit; return out


def whole_pane(v, known, mpp):
    """The rear pane in the 45 degree view: from the pane the square view found, grow over pixels of the pane's own tint until the dark
    joint round it, and keep what lies on one smooth sheet (a spoiler's foot stands off it). Sets v.sheet to that sheet's coefficients."""
    c = ndi.gaussian_filter(v.rgb, (1, 1, 0)); hi, lo = c.max(-1), c.min(-1); core = ndi.binary_erosion(known, iterations=8)
    l, n = ndi.label(core)
    if not n: return known
    core = l == np.argmax(np.bincount(l.ravel())[1:]) + 1; chroma, tone = np.median((hi - lo)[core]), np.median(hi[core])
    like = v.on & (np.abs(hi - lo - chroma) < 14) & (hi > .6 * tone)
    g = ndi.binary_propagation(core, mask=ndi.binary_opening(like, iterations=3) | core)
    g = ndi.binary_fill_holes(ndi.binary_closing(g, iterations=5)) & v.on
    wide = ndi.distance_transform_edt(g) * mpp > 32; l, _ = ndi.label(wide); keep = np.unique(l[core & wide])      # a strip that leaks past the joint is narrow
    wide = np.isin(l, keep[keep > 0])
    if not wide.any(): return known
    y, x = np.mgrid[0:v.z.shape[0], 0:v.z.shape[1]] / 1000.
    basis = lambda m: np.stack([np.ones(m.sum()), x[m], y[m], x[m] ** 2, y[m] ** 2, x[m] * y[m]], 1)
    v.sheet = np.linalg.lstsq(basis(core), v.z[core], rcond=None)[0]
    off = np.full(g.shape, 1e3); off[v.on] = np.abs(v.z[v.on] - basis(v.on) @ v.sheet)
    return (g & (ndi.distance_transform_edt(~wide) * mpp < 46) & (off < 25)) | known


def views_of(body, proj_path, proj, key_dir, mesh_dir, snap=None):
    """The seven views: the four square-on ones with their key masks on lampmask's cameras, and the three EXTRA ones."""
    V = {}
    with np.load(proj_path, allow_pickle=False) as d:
        for name in CL.VIEWS:
            with Image.open(f'{mesh_dir}/{name}.png') as m: shape = (m.height, m.width)
            V[name] = square_view(name, proj.views[name][0], shape, np.asarray(Image.open(f'{key_dir}/{name}.png').convert('RGB')), d[name + '_fit'][1:])
    if snap:
        import sam_snap
        masks_in = {name: {c: V[name].key[c].astype(np.float32) for c in PARTS} for name in CL.VIEWS}
        images_in = {
            name: np.asarray(Image.open(f'{mesh_dir}/{name}.png').convert('RGB').resize((V[name].shape[1], V[name].shape[0]), Image.Resampling.BILINEAR), np.uint8)
            for name in CL.VIEWS
        }
        mpps = {name: mpp_of(V[name]) for name in CL.VIEWS}
        snapped, _ = sam_snap.snap(masks_in, images_in, mpps, cpu_fallback=(snap == 'cpu'))
        for name in CL.VIEWS:
            V[name].key = {c: snapped[name][c] > 0.5 for c in PARTS}
    s = 1 / MM_PER_PX
    for name, (t, r, up) in EXTRA.items():
        a, b = body.P @ r, body.P @ up
        V[name] = View(t, r, up, [s, s, -(a.min() - 30) * s, (b.max() + 30) * s], (int((np.ptp(b) + 60) * s), int((np.ptp(a) + 60) * s)))
    for v in V.values(): v.draw(body)                   # the ray caster is threaded already
    return V


def mpp_of(v): return 2.0 / (v.A[0] + v.A[1])


def votes_of(k):
    """What a view has a say in. A part's outline is carried onto the extra views pixel by pixel, which is ragged, so only the square-on
    views draw parts; the extra ones see the surfaces those miss for paint, and the 45 degree rear view the whole rear pane."""
    return (*PARTS, 'paint') if k in CL.VIEWS else ('glass', 'paint') if k == 'rear45' else ('paint',)


def fields_of(V, mode):
    """{view: {'glass'|'head'|'tail'|'reflector'|'paint'|'accent': signed mm}}."""
    squares = [V[k] for k in CL.VIEWS]

    def one(k):
        v = V[k]; mpp = mpp_of(v)
        if k in CL.VIEWS: got = {c: v.key[c] & v.on for c in PARTS}
        else:
            got = {c: carried(v, squares, c) for c in PARTS}
            if k == 'rear45':
                # Only what the square-on rear view cannot see is filled in: where it can, its key view draws the pane.
                known = carried(v, [V['rear']], 'glass'); y, x = np.nonzero(v.on); hidden = np.zeros(v.on.shape, bool)
                hidden[y, x] = ~V['rear'].sees(v.points(y, x))[0]
                got['glass'] = known | whole_pane(v, known, mpp) & hidden
        if got['glass'].any(): got['glass'] = ndi.binary_fill_holes(ndi.binary_closing(got['glass'], iterations=3)) & v.on    # a wiper's slits
        named = np.logical_or.reduce([got[c] for c in PARTS])
        got['paint'] = paint_side(v, mode, named, mpp) & ~got['glass']
        return k, {c: distance(got[c], v.on, mpp) for c in votes_of(k)}

    with ThreadPoolExecutor(3) as ex: return dict(ex.map(one, V))


def vote(V, F, Q, n):
    """{class: signed mm a texel} from the views that see it; a class no view saw there reads far outside. Also who saw paint."""
    sheet = getattr(V['rear45'], 'sheet', None)

    def one(k):
        v = V[k]; cos = n @ v.t; i = np.flatnonzero(cos > .12); ok, u, w = v.sees(Q[i]); i, u, w = i[ok], u[ok], w[ok]; wt = ramp((cos[i] - .12) / .3) * cos[i] ** 4
        got = {c: np.clip(v.at(f, u, w), -120, 120) for c, f in F[k].items()}
        if k == 'rear' and sheet is not None:           # the square view's pane outline runs over a spoiler's foot: hold it to the sheet
            q = V['rear45']; x, y = (a / 1000 for a in q.proj(Q[i])); z = np.stack([np.ones(len(x)), x, y, x * x, y * y, x * y], 1) @ sheet
            got['glass'] = np.where(np.abs(Q[i] @ q.t - z) < 25, got['glass'], -120)
        return k, i, wt, got

    num = {c: np.zeros(len(Q)) for c in (*PARTS, 'paint')}; den = {c: np.zeros(len(Q)) for c in num}
    with ThreadPoolExecutor(4) as ex:
        for k, i, wt, got in ex.map(one, V):
            for c, f in got.items():
                q = wt * np.where(f > -40, 1e3, 0) if c == 'glass' and k == 'rear45' else wt   # the 45 degree pane is the whole one
                num[c][i] += q * f; den[c][i] += q
    return {c: np.where(den[c] > 1e-4, num[c] / np.maximum(den[c], 1e-9), -120) for c in num}, den['paint'] <= 1e-4


def unseen(D, blind, Q, n):
    """A texel no view sees (a lip, the inside of a fold) takes its parts from the seen surface within 20 mm that faces the same way, so a
    pane or a lamp has no holes where a ray missed."""
    seen, lost = np.flatnonzero(~blind), np.flatnonzero(blind)
    if not len(seen) or not len(lost): return
    dist, at = cKDTree(Q[seen]).query(Q[lost], k=8, distance_upper_bound=20.)
    near = seen[np.where(at < len(seen), at, 0)]
    w = np.isfinite(dist) * (np.einsum('ik,ijk->ij', n[lost], n[near]) > .5) / (1. + np.where(np.isfinite(dist), dist, 0))
    total = w.sum(1); got = total > 0
    for c in PARTS: D[c][lost[got]] = (w[got] * D[c][near[got]]).sum(1) / total[got]


def encode(d): return .5 + np.clip(d, -REACH_MM, REACH_MM) / (2 * REACH_MM)


def lamp_rims(D, own, chroma):
    """A carried lamp outline is only as good as its view's registration, and the paint it runs onto keeps the source picture's colour,
    which the game's tint never reaches. So the paint's strong hue ends a lamp within RIM_MM of its outline, on a lamp kind that is mostly
    another colour (a red lens on a red car is left as the key views drew it)."""
    hue = own * ramp((chroma - 45) / 30)
    for c in ('head', 'tail', 'reflector'):
        inside = D[c] > 0
        if inside.any() and (hue[inside] > .5).mean() < RIM_SHARE:
            D[c] = np.where((D[c] < RIM_MM) & (hue > 0), np.minimum(D[c], (.5 - hue) * 2 * REACH_MM), D[c])


def clean_glass_distance(glass_d, ids, yy, xx, texel_mm, smooth_sigma=1.6, min_interior_speck=55, min_border_speck=16, max_hole=32):
    """Clean per-UV-chart glass signed distances (mm): drop detached specks on mixed charts, fill tiny enclosed
    holes, and lightly smooth multi-view ray stairsteps without crossing chart gutters or widening the AA ramp."""
    H, W = ids.shape
    covered = ids > 0
    if not covered.any() or not (glass_d > 0).any():
        return glass_d.copy()
    field = np.full((H, W), -REACH_MM, np.float32)
    field[yy, xx] = glass_d
    struct4 = np.array([[0, 1, 0], [1, 1, 1], [0, 1, 0]], int)
    struct8 = np.ones((3, 3), int)
    chart_id, _ = ndi.label(covered, structure=struct4)
    slices = ndi.find_objects(chart_id)
    glass_charts = np.unique(chart_id[(field > 0) & covered])
    glass_charts = glass_charts[glass_charts > 0]
    pad = int(np.ceil(smooth_sigma * 3 + 4))
    out_grid = field.copy()
    mpp = float(max(texel_mm, 1e-3))

    def drop_specks(m, sub_border, protected=None):
        gl, gn = ndi.label(m)
        if gn == 0:
            return m
        gs = np.bincount(gl.ravel()); gs[0] = 0
        tb = np.bincount(gl[sub_border].ravel(), minlength=gn + 1) > 0
        lim = np.where(tb, min_border_speck, min_interior_speck)
        keep_mask = (np.arange(gn + 1) > 0) & (gs >= lim)
        if protected is not None and protected.any():
            # Keep any smoothed component that overlaps a pre-smooth qualifying pane (e.g. a small quarter window)
            # so smoothing cannot erase a valid pane that shrank by a few pixels across the cutoff (#2123 review).
            keep_mask |= (np.bincount(gl[protected].ravel(), minlength=gn + 1) > 0) & (np.arange(gn + 1) > 0)
        keep = np.where(keep_mask)[0]
        return np.isin(gl, keep)

    for cid in glass_charts:
        sl = slices[cid - 1]
        y0 = max(0, sl[0].start - pad); y1 = min(H, sl[0].stop + pad)
        x0 = max(0, sl[1].start - pad); x1 = min(W, sl[1].stop + pad)
        sub_cov = (chart_id[y0:y1, x0:x1] == cid)
        sub_d = field[y0:y1, x0:x1]
        sub_g = (sub_d > 0) & sub_cov
        cov_px = int(sub_cov.sum()); g_px = int(sub_g.sum())
        if g_px == 0:
            continue
        sub_p = sub_cov & ~sub_g
        if not sub_p.any() or g_px >= 0.98 * cov_px or (cov_px < min_interior_speck and g_px >= 0.5 * cov_px):
            continue
        sub_border = sub_cov & ndi.binary_dilation(~sub_cov, structure=struct8)
        _, idx = ndi.distance_transform_edt(~sub_cov, return_indices=True)
        pad_g = sub_g[idx[0], idx[1]]
        holes = ndi.binary_fill_holes(pad_g) & ~pad_g
        if holes.any():
            hl, _ = ndi.label(holes); hs = np.bincount(hl.ravel()); hs[0] = 0
            small_h = np.where((hs > 0) & (hs <= max_hole))[0]
            if len(small_h):
                pad_g = pad_g | np.isin(hl, small_h)
        sub_g2 = drop_specks(pad_g & sub_cov, sub_border)
        if not sub_g2.any():
            out_grid[y0:y1, x0:x1][sub_cov] = np.minimum(sub_d[sub_cov], -REACH_MM)
            continue
        work_d = np.clip(sub_d, -REACH_MM, REACH_MM)
        work_d[sub_g & ~sub_g2] = -REACH_MM
        work_d[~sub_g & sub_g2] = REACH_MM
        s = ndi.gaussian_filter(work_d[idx[0], idx[1]], smooth_sigma)
        b_cov = (s > 0) & sub_cov
        b = drop_specks(b_cov, sub_border, protected=sub_g2)
        if not b.any():
            out_grid[y0:y1, x0:x1][sub_cov] = np.minimum(sub_d[sub_cov], -REACH_MM)
            continue
        if (b != b_cov).any():
            work_d[b_cov & ~b] = -REACH_MM
            s = ndi.gaussian_filter(work_d[idx[0], idx[1]], smooth_sigma)
        b_pad = s > 0
        b_final = drop_specks(b_pad & sub_cov, sub_border, protected=sub_g2)
        if not b_final.any():
            out_grid[y0:y1, x0:x1][sub_cov] = np.minimum(sub_d[sub_cov], -REACH_MM)
            continue
        b_pad = np.where(sub_cov, b_final, b_pad)
        d_px = np.where(b_pad, ndi.distance_transform_edt(b_pad) - 0.5, 0.5 - ndi.distance_transform_edt(~b_pad)).astype(np.float32)
        gy, gx = np.gradient(s)
        near = s / np.maximum(np.hypot(gx, gy), 1e-3)
        k = np.clip((np.abs(d_px) - 1.0) / 2.0, 0.0, 1.0)
        sdf = ((1.0 - k) * np.clip(near, -3.0, 3.0) + k * d_px) * mpp
        sdf = np.where(b_pad, np.maximum(sdf, 1e-3), np.minimum(sdf, -1e-3))
        out_grid[y0:y1, x0:x1][sub_cov] = sdf[sub_cov]
    return out_grid[yy, xx].astype(np.float32)


def paint_distance(D, own, chroma, mode, blind):
    """The paint's signed mm: the source picture's paint colour (a view's outline, or the texel's own colour where no view looks: jambs,
    liners, floor), outside every part. A texel still holding the paint's strong hue is paint wherever it is not a part."""
    parts = np.max([D[c] for c in PARTS], 0)
    paint = np.where(blind, (own - .5) * 2 * REACH_MM, D['paint'])
    if mode is not None: paint = np.maximum(paint, (own * ramp((chroma - 18) / 22) - .5) * 2 * REACH_MM)
    return np.minimum(paint, -parts), parts


def remap_material(old, cover_new, in_part):
    """skin.py's (roughness, metal, coat), moved only where the paint coverage moved. Its rough matte joint and grille aperture (rough > .5, metal > .5, coat < .5) stays; smooth chrome (rough < .5) is not treated as an aperture."""
    out = old[:, 1:].copy(); aperture = (old[:, 1] > .5) & (old[:, 2] > .5) & (old[:, 3] < .5)
    up = ramp(cover_new - old[:, 0]) * ~aperture; down = ramp(old[:, 0] - cover_new)
    out += up[:, None] * (np.array(PAINT) - out)
    out += down[:, None] * (np.where(in_part[:, None], np.array(LENS), np.array(TRIM)) - out)
    return out


def resize_rgba(im, size):
    """Resize 4-channel data textures independently per channel so Pillow never premultiplies RGB by alpha (clearcoat=0 is not transparent)."""
    rgba = im.convert('RGBA')
    if rgba.size == (size, size): return np.asarray(rgba, np.float32)
    return np.stack([np.asarray(ch.resize((size, size), Image.Resampling.BILINEAR), np.float32) for ch in rgba.split()], axis=-1)


def png(a):
    buf = io.BytesIO(); Image.fromarray(a, 'RGBA').save(buf, 'PNG'); return buf.getvalue()


def main(body_path, car_in, proj_path, key_dir, mesh_dir, car_out, report, snap=None):
    t0 = time.time(); mm = float(os.environ['CAR_MM']); say = lambda *a: print(round(time.time() - t0, 1), *a, flush=True)
    body = CL.Body(CL.read_glb(body_path)[0], mm)
    low = next(p for p in CL.read_glb(car_in) if p['name'] == 'outside')
    proj = projection.load(proj_path, body_path, low, LM.SIZE, mesh_dir, key_dir)
    if proj is None: raise SystemExit('partmaps: the lamp registration is stale for this shell, run lampmask again')
    V = views_of(body, proj_path, proj, key_dir, mesh_dir, snap=snap)
    say('seven views')
    mode = pigment(np.concatenate([V[k].rgb[V[k].on] for k in ('left', 'right')]))
    F = fields_of(V, mode); say('outline distances, pigment', None if mode is None else mode.round(3).tolist())

    J, B = glbw.load(car_in)
    mat = J['materials'][J['meshes'][next(n for n in J['nodes'] if n.get('name') == 'outside')['mesh']]['primitives'][0]['material']]
    view_of = lambda info: J['images'][J['textures'][info['index']]['source']]['bufferView']
    def image(info):
        v = J['bufferViews'][view_of(info)]; o = v.get('byteOffset', 0)
        return Image.open(io.BytesIO(B[o:o + v['byteLength']]))
    extras = mat.get('extras') or {}
    if not extras.get('maskTexture') or not extras.get('materialTexture'): raise SystemExit('partmaps: the outside has no mask and material maps (run lampmask and interior first)')
    art = image(mat['pbrMetallicRoughness']['baseColorTexture']).convert('RGB')
    P = (low['pos'] - body.c0) * body.MM; N = low['nrm'] / np.maximum(np.linalg.norm(low['nrm'], axis=1, keepdims=True), 1e-12)
    ids = LM.raster_ids(low['uv'], low['idx'], SIZE)
    yy, xx, _, Q, n = LM.texel_points(P, N, low['uv'], low['idx'], ids, SIZE)
    # one texel's width in mm
    texel = float(np.median(np.linalg.norm(P[low['idx'][:, 1]] - P[low['idx'][:, 0]], axis=1)
                            / np.maximum(np.linalg.norm(low['uv'][low['idx'][:, 1]] - low['uv'][low['idx'][:, 0]], axis=1) * SIZE, 1e-9)))
    D, blind = vote(V, F, Q, n); unseen(D, blind, Q, n); say('texels', len(Q))
    D['glass'] = clean_glass_distance(D['glass'], ids, yy, xx, texel)
    rgb = np.asarray(art.resize((SIZE, SIZE), Image.Resampling.BOX if SIZE < art.width else Image.Resampling.BICUBIC), np.float32)[yy, xx]
    own = painted(rgb, mode)[0]
    if mode is not None: lamp_rims(D, own, np.ptp(rgb, axis=1))
    paint, parts = paint_distance(D, own, np.ptp(rgb, axis=1), mode, blind)
    old = resize_rgba(image(extras['materialTexture']), SIZE)[yy, xx] / 255.0
    gba = remap_material(old, ramp(.5 + paint / texel), parts > 0)
    fill = ndi.distance_transform_edt(ids == 0, return_distances=False, return_indices=True)     # a gutter reads its own chart's edge

    def tex(columns):
        a = np.zeros((SIZE, SIZE, len(columns)), np.float32)
        for k, c in enumerate(columns): a[yy, xx, k] = c
        return (np.clip(a[fill[0], fill[1]], 0, 1) * 255 + .5).astype(np.uint8)

    mask_png = png(tex([encode(D[c]) for c in PARTS])); material_png = png(tex([encode(paint), *gba.T]))
    mask_view, material_view = view_of(extras['maskTexture']), view_of(extras['materialTexture'])
    extras['maskTexture'].setdefault('extras', {})['edges'] = 'distance'
    extras['materialTexture'].setdefault('extras', {})['edges'] = 'distance'
    glbw.save(car_out, J, B, {mask_view: mask_png, material_view: material_png})
    rep = dict(size=SIZE, reach_mm=REACH_MM, mm_per_px=MM_PER_PX, texel_mm=round(texel, 2), pigment=None if mode is None else mode.round(3).tolist(),
               unseen_share=round(float(blind.mean()), 3), share={**{c: round(float((D[c] > 0).mean()), 4) for c in PARTS}, 'paint': round(float((paint > 0).mean()), 4)},
               mask_bytes=len(mask_png), material_bytes=len(material_png), s=round(time.time() - t0, 1))
    json.dump(rep, open(report, 'w'), indent=1); print(json.dumps(rep))


if __name__ == '__main__':
    args = list(sys.argv[1:])
    snap = None
    if '--sam-snap' in args:
        snap = 'cpu' if '--cpu-fallback' in args else 'auto'
        args = [a for a in args if a not in ('--sam-snap', '--cpu-fallback')]
    main(*args, snap=snap)
