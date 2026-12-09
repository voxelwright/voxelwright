# Gate read from the GLB itself.  python -I gate.py <car.glb> <faired source.glb> <source classes.npy> <labels.npy|-> <out.json> [one-mesh baseline glb]
# Units: CAR_MM (car length, mm) from the environment. Nodes: 'outside' (or the largest node), 'cabin', 'pane_*'.
#  texel / deviation: as round 1 (outside node's own map; area samples on outside-class source faces -> distance).
#  seen colour (blotches): 300 views (classify.directions), orthographic rays at 10 mm. Where the source's first hit and the
#   opaque assembly's first hit (outside+cabin) lie within 10 mm of each other, compare colours (each from its own texture).
#   A ray is bad if any channel differs by > 60/255, or if the source sees skin (not main cabin) and the assembly's first hit
#   is 10 mm or more away from it (a hole in the skin showing what is behind, or something poking through). Bad masks get a 3x3 opening (drops seam lines and texture-res detail);
#   report the share of compared rays and the largest connected bad patch in cm2 (1 ray = 1 cm2). Pass: patch <= 25 cm2.
#   With GATE_PAINT (the zebra json of the packed car), a ray is not bad where the source shows paint in light or shadow
#   (delight.paint_colour's wide class) and the car shows the paint colour itself (its 0.15 class): delight relights paint on
#   purpose. A grey or dark blotch on the car's paint, or paint against trim, still is.
#  skin shows cabin: rays whose source first hit is outside-class skin (in the given, corrected classes) but whose first hit on
#   the whole car (panes included) is the cabin node: a hole in the outside part with the cabin's copy behind it (round 1's door
#   blotch). Largest connected patch, cm2. Pass: <= 4 cm2. Pane gaps are counted separately below.
#  holes (cracks as seen): a ray that hits the source but none of outside/cabin/panes, counted per view, minus the same
#   count for the one-mesh copy (baseline); largest connected hole in cm2. Pass: excess rays <= 0.1% of silhouette rays and
#   largest hole <= the baseline's largest (or 4 cm2).
#  panes: (a) gap: rays whose source first hit is the main cabin (labels 1|2), more than 60 mm inside the envelope
#   (GATE_ENVELOPE, from classify.py), and that cross no pane; (b) poke: rays whose source first hit is outside-class at depth t and a pane is hit before
#   t - 2 mm; (c) smooth: max deviation of each pane from its own bicubic height field, mm; (d) left/right areas within 5%;
#   (e) overlap: rays crossing two panes within OVER_MM of each other (a pane run on under its neighbour); largest patch <= 4 cm2.
#   (f) bend: facet normals against each pane's best quadratic surface, area-weighted p95 <= 8 degrees (a surface carried past
#   the glass it was fitted to curls, and its reflection bends; #1002 Rove quarter 10.5, main 6.2).
import sys, os, json, time, io, warnings
warnings.filterwarnings("ignore")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d
from PIL import Image
from scipy import ndimage
import glbio
from classify import directions
from open_parts import read_glb, mesh_nodes, poly_terms
import delight
Image.MAX_IMAGE_PIXELS = None
EXPECTED = ['pane_windscreen', 'pane_rear', 'pane_left_front_door', 'pane_left_rear_door', 'pane_left_quarter',
            'pane_right_front_door', 'pane_right_rear_door', 'pane_right_quarter']
glbp, srcp, clsp, labp, outp = sys.argv[1:6]; basep = sys.argv[6] if len(sys.argv) > 6 else None
PAINT = json.load(open(os.environ['GATE_PAINT']))['paint_rgb'] if os.environ.get('GATE_PAINT') else None  # the source's paint colour (zebra)
NV = int(os.environ.get('GATE_VIEWS', '300')); GAP_DEPTH_MM = 60.0; OVER_MM = 60.0
env = dict(np.load(os.environ['GATE_ENVELOPE'])) if os.environ.get('GATE_ENVELOPE') else None
t0 = time.time()
def load(path):
    j, buf = read_glb(path); nodes = mesh_nodes(j, buf)
    for n in nodes:
        n['img'] = None
        try:
            mat = j['materials'][n['material']]; t = mat['pbrMetallicRoughness']['baseColorTexture']['index']; im = j['images'][j['textures'][t]['source']]
            v = j['bufferViews'][im['bufferView']]; o = v.get('byteOffset', 0)
            n['img'] = np.asarray(Image.open(io.BytesIO(bytes(buf[o:o + v['byteLength']]))).convert('RGB'))
        except (KeyError, IndexError, TypeError): pass
    return nodes
nodes = load(glbp); by = {n['name']: n for n in nodes}
outside = by.get('outside') or max(nodes, key=lambda n: len(n['tri'])); cabin = by.get('cabin')
panes = {k: v for k, v in by.items() if k.startswith('pane_')}
src = glbio.read(srcp); cls = np.load(clsp); SP = src['pos']; SI = src['idx']; MM = float(os.environ['CAR_MM']) / np.ptp(SP[:, 0])
lab = np.load(labp) if labp != '-' else None
def scene(*ns):
    s = o3d.t.geometry.RaycastingScene(); ids = []
    for n in ns: ids.append(s.add_triangles(o3d.core.Tensor(np.ascontiguousarray(n['pos'], np.float32)), o3d.core.Tensor(n['tri'].astype(np.uint32))))
    return s, ids
def colour(n, f, b):
    if n['img'] is None or n['uv'] is None: return np.zeros((len(f), 3))
    uvt = n['uv'][n['tri'][f]]; uv = uvt[:, 0] * (1 - b.sum(1))[:, None] + uvt[:, 1] * b[:, :1] + uvt[:, 2] * b[:, 1:2]
    H, W = n['img'].shape[:2]; uv = uv - np.floor(uv)
    return n['img'][np.clip((uv[:, 1] * H).astype(int), 0, H - 1), np.clip((uv[:, 0] * W).astype(int), 0, W - 1)].astype(float)
res = {'glb': glbp, 'nodes': {n['name']: {'tris': int(len(n['tri']))} for n in nodes}}
T = outside['pos'][outside['tri']].astype(np.float64); a3 = 0.5 * np.linalg.norm(np.cross(T[:, 1] - T[:, 0], T[:, 2] - T[:, 0]), axis=1) * MM * MM
if outside['uv'] is not None and outside['img'] is not None:
    U = outside['uv'][outside['tri']].astype(np.float64); e1 = U[:, 1] - U[:, 0]; e2 = U[:, 2] - U[:, 0]; a2 = 0.5 * np.abs(e1[:, 0] * e2[:, 1] - e1[:, 1] * e2[:, 0])
    px = outside['img'].shape[1]; res['outside_texture_px'] = px; res['outside_uv_fill'] = round(float(a2.sum()), 3)
    res['outside_texel_mm'] = round(float(np.sqrt(a3.sum() / (a2.sum() * px * px))), 2)
so, _ = scene(outside); ST = SP[SI]; sa = 0.5 * np.linalg.norm(np.cross(ST[:, 1] - ST[:, 0], ST[:, 2] - ST[:, 0]), axis=1)
rng = np.random.default_rng(3); o = np.where(cls == 0)[0]; pick = rng.choice(o, 300000, p=sa[o] / sa[o].sum())
a, b = rng.random(300000), rng.random(300000); f = a + b > 1; a[f], b[f] = 1 - a[f], 1 - b[f]
pts = ST[pick, 0] + a[:, None] * (ST[pick, 1] - ST[pick, 0]) + b[:, None] * (ST[pick, 2] - ST[pick, 0])
d = so.compute_distance(o3d.core.Tensor(pts.astype(np.float32))).numpy() * MM
res['outside_deviation_mm'] = {'mean': round(float(d.mean()), 3), 'p99': round(float(np.percentile(d, 99)), 2), 'max': round(float(d.max()), 1)}
# ray views
srcn = {'pos': SP, 'tri': SI, 'uv': src['uv'], 'img': src['img']}
ss, _ = scene(srcn); opq = [n for n in (outside, cabin) if n is not None]; sa_, ida = scene(*opq)
plist = list(panes.values()); sp_ = scene(*plist)[0] if plist else None; pscenes = [scene(q)[0] for q in plist]; pnames = list(panes.keys())
allm = opq + plist; sall, idall = scene(*allm)
base = None
if basep:
    bn = load(basep); sb, _ = scene(*bn)
centre = (SP.min(0) + SP.max(0)) / 2; radius = np.linalg.norm(np.ptp(SP, 0)) / 2 * 1.02
pitch = 10.0 / MM; n = int(2 * radius / pitch) + 1; g = (np.arange(n) - n / 2) * pitch
mcab = (lab >= 1) if lab is not None else (cls == 1)
st = dict(cmp=0, bad=0, patch=0, patch_view=-1, sil=0, hole=0, hole_base=0, hole_max=0, hole_view=-1, gap=0, gap_max=0, poke=0, poke_max=0, gap_views=0, poke_views=0, bare=0, bare_max=0, bare_view=-1, hole_base_max=0, over=0, over_max=0, over_view=-1, over_pairs={})
box = np.ones((3, 3), bool)
for vi, v in enumerate(directions(300)[::max(1, 300 // NV)]):
    ax = np.cross(v, [0, 1, 0] if abs(v[1]) < .9 else [1, 0, 0]); ax /= np.linalg.norm(ax); bx = np.cross(v, ax)
    Ug, Vg = np.meshgrid(g, g); org = centre + v * radius * 1.5 + Ug.reshape(-1, 1) * ax + Vg.reshape(-1, 1) * bx
    R = o3d.core.Tensor(np.concatenate([org, np.broadcast_to(-v, org.shape)], 1).astype(np.float32))
    rs = ss.cast_rays(R); ts = rs['t_hit'].numpy(); hs = np.isfinite(ts); fs = np.where(hs, rs['primitive_ids'].numpy(), 0).astype(np.int64)
    ra = sa_.cast_rays(R); ta = ra['t_hit'].numpy(); ha = np.isfinite(ta); ga = ra['geometry_ids'].numpy(); fa = np.where(np.isfinite(ta), ra['primitive_ids'].numpy(), 0).astype(np.int64)
    # seen colour
    both = hs & ha & (np.abs(ts - ta) * MM < 10)
    cs = colour(srcn, fs[both], rs['primitive_uvs'].numpy()[both])
    ca = np.zeros_like(cs); gb = ga[both]; fb = fa[both]; ub = ra['primitive_uvs'].numpy()[both]
    for k, nd in enumerate(opq):
        s_ = gb == ida[k]; ca[s_] = colour(nd, fb[s_], ub[s_])
    diff = np.abs(cs - ca).max(1) > 60
    if PAINT is not None:  # delight (#1002) relights paint on purpose: paint seen as paint on both sides is not a blotch
        diff &= ~(delight.paint_colour(ca / 255.0, PAINT)[0] & delight.paint_colour(cs / 255.0, PAINT)[1])  # car: paint colour itself
    bad = np.zeros(n * n, bool); bad[np.nonzero(both)[0][diff]] = True
    skin = hs & ~mcab[fs]  # source sees body skin (not through an opening)
    bad |= skin & ha & (np.abs(ts - ta) * MM >= 10)  # assembly sees something else there (deeper: a hole in the skin; nearer: a poke)
    st['cmp'] += int((skin & ha).sum()) - int(both.sum())
    bad = ndimage.binary_opening(bad.reshape(n, n), box)
    st['cmp'] += int(both.sum()); st['bad'] += int(bad.sum())
    if bad.any():
        L, k = ndimage.label(bad); m_ = np.bincount(L.ravel())[1:].max()
        if m_ > st['patch']: st['patch'], st['patch_view'] = int(m_), vi
    # holes
    rall = sall.cast_rays(R); tall = rall['t_hit'].numpy(); gall = rall['geometry_ids'].numpy()
    if cabin is not None:  # cabin seen bare: first hit of the whole car (with panes) is the cabin node
        bare = (np.isfinite(tall) & (gall == idall[1]) & hs & (cls[fs] == 0)).reshape(n, n); st['bare'] += int(bare.sum())
        if bare.any():
            L, k = ndimage.label(bare); m_ = np.bincount(L.ravel())[1:].max()
            if m_ > st['bare_max']: st['bare_max'], st['bare_view'] = int(m_), vi
    hole = (hs & ~np.isfinite(tall)).reshape(n, n)
    st['sil'] += int(hs.sum()); st['hole'] += int(hole.sum())
    if hole.any():
        L, k = ndimage.label(hole); m_ = np.bincount(L.ravel())[1:].max()
        if m_ > st['hole_max']: st['hole_max'], st['hole_view'] = int(m_), vi
    if basep:
        tb = sb.cast_rays(R)['t_hit'].numpy(); hb = (hs & ~np.isfinite(tb)).reshape(n, n); st['hole_base'] += int(hb.sum())
        if hb.any(): st['hole_base_max'] = max(st['hole_base_max'], int(np.bincount(ndimage.label(hb)[0].ravel())[1:].max()))
    # panes
    if sp_ is not None:
        tp = sp_.cast_rays(R)['t_hit'].numpy(); hp = np.isfinite(tp)
        gap = hs & mcab[fs] & ~hp  # source sees the cabin through an opening and no pane is crossed
        if env is not None:  # only cabin well inside the body counts (frame flanges in front of the pane are not a gap)
            hp3 = org - v * np.where(hs, ts, 0)[:, None]
            ijk = np.clip(np.round((hp3 - env['lo']) / env['vox']).astype(int), 0, np.array(env['depth'].shape) - 1)
            gap &= env['depth'][ijk[:, 0], ijk[:, 1], ijk[:, 2]] > GAP_DEPTH_MM
        poke = hs & (cls[fs] == 0) & hp & ((ts - tp) * MM > 2.0)
        st['gap'] += int(gap.sum()); st['poke'] += int(poke.sum()); st['gap_views'] += int(gap.any()); st['poke_views'] += int(poke.any())
        st['gap_max'] = max(st['gap_max'], int(gap.sum())); st['poke_max'] = max(st['poke_max'], int(poke.sum()))
        # overlap (#1002): a ray that crosses two panes within OVER_MM of each other (one pane run under its neighbour)
        hi_ = np.nonzero(hp)[0]
        if len(plist) > 1 and len(hi_):
            Rh = o3d.core.Tensor(R.numpy()[hi_]); tk = np.stack([q.cast_rays(Rh)['t_hit'].numpy() for q in pscenes], 1)
            o_ = np.argsort(tk, 1); ts_ = np.take_along_axis(tk, o_, 1); dd = (ts_[:, 1] - ts_[:, 0]) * MM; two = np.isfinite(dd) & (dd < OVER_MM)
            ov = np.zeros(n * n, bool); ov[hi_[two]] = True; st['over'] += int(two.sum())
            for a_, b_ in zip(o_[two, 0], o_[two, 1]):
                k_ = '+'.join(sorted((pnames[a_], pnames[b_]))); st['over_pairs'][k_] = st['over_pairs'].get(k_, 0) + 1
            if two.any():
                m_ = np.bincount(ndimage.label(ov.reshape(n, n))[0].ravel())[1:].max()
                if m_ > st['over_max']: st['over_max'], st['over_view'] = int(m_), vi
res['seen_colour'] = {'compared_rays': st['cmp'], 'bad_share': round(st['bad'] / max(st['cmp'], 1), 5), 'largest_patch_cm2': st['patch'], 'patch_view': st['patch_view'], 'views': NV, 'pitch_mm': 10}
res['cabin_bare'] = {'rays': st['bare'], 'largest_patch_cm2': st['bare_max'], 'view': st['bare_view']}
res['holes'] = {'silhouette_rays': st['sil'], 'hole_rays': st['hole'], 'baseline_hole_rays': st['hole_base'] if basep else None,
                'excess_rays': st['hole'] - (st['hole_base'] if basep else 0), 'largest_hole_cm2': st['hole_max'], 'baseline_largest_hole_cm2': st['hole_base_max'] if basep else None, 'hole_view': st['hole_view']}
# pane shape
pinfo = {}
for k, p in panes.items():
    V = p['pos'].astype(np.float64); c = V.mean(0); _, _, Vt = np.linalg.svd(V - c, full_matrices=False); X = V - c
    u, w_, h = X @ Vt[0], X @ Vt[1], X @ Vt[2]; sc_ = max(np.abs(u).max(), np.abs(w_).max())
    A = poly_terms(u / sc_, w_ / sc_); co = np.linalg.lstsq(A, h, rcond=None)[0]
    TT = V[p['tri']]; area = 0.5 * np.linalg.norm(np.cross(TT[:, 1] - TT[:, 0], TT[:, 2] - TT[:, 0]), axis=1).sum() * MM * MM / 1e6
    # bend (#1002): facet normals against the pane's best quadratic surface, area-weighted p95, degrees. Glass is a gentle
    # quadric; a surface fitted to part of the glass and carried past it curls at the far side, and its reflection bends
    q2 = np.stack([np.ones_like(u), u, w_, u * u, u * w_, w_ * w_], 1); cq = np.linalg.lstsq(q2, h, rcond=None)[0]
    fn = np.cross(TT[:, 1] - TT[:, 0], TT[:, 2] - TT[:, 0]); fa = np.linalg.norm(fn, axis=1); fn /= fa[:, None] + 1e-30; Fc = TT.mean(1) - c; fu, fw = Fc @ Vt[0], Fc @ Vt[1]
    qn = Vt[2][None] - (cq[1] + 2 * cq[3] * fu + cq[4] * fw)[:, None] * Vt[0][None] - (cq[2] + cq[4] * fu + 2 * cq[5] * fw)[:, None] * Vt[1][None]; qn /= np.linalg.norm(qn, axis=1)[:, None]
    ang = np.degrees(np.arccos(np.clip(np.abs((fn * qn).sum(1)), 0, 1))); o_ = np.argsort(ang); cw_ = np.cumsum(fa[o_]) / fa.sum()
    pinfo[k] = {'area_m2': round(float(area), 3), 'fit_dev_max_mm': round(float(np.abs(A @ co - h).max() * MM), 2), 'bend_p95_deg': round(float(ang[o_][min(np.searchsorted(cw_, 0.95), len(o_) - 1)]), 2)}
lr = {}
for nm in ('front_door', 'rear_door', 'quarter'):
    l, r = pinfo.get(f'pane_left_{nm}'), pinfo.get(f'pane_right_{nm}')
    if l and r: lr[nm] = round(abs(l['area_m2'] - r['area_m2']) / max(l['area_m2'], r['area_m2']), 3)
res['panes'] = pinfo; res['pane_lr_area_diff'] = lr
res['pane_rays'] = {k: st[k] for k in ('gap', 'gap_views', 'gap_max', 'poke', 'poke_views', 'poke_max')}
res['pane_overlap'] = {'rays': st['over'], 'largest_patch_cm2': st['over_max'], 'view': st['over_view'], 'pairs': st['over_pairs'], 'depth_mm': OVER_MM}
res['openings_missing_pane'] = [e for e in EXPECTED if e not in panes]
ex = res['holes']['excess_rays']
res['pass'] = {'seen_colour_patch_le_25cm2': st['patch'] <= 25, 'cabin_bare_patch_le_4cm2': st['bare_max'] <= 4,
               'holes_excess_le_0.1pct_and_largest_le_baseline_or_4cm2': ex <= 0.001 * st['sil'] and st['hole_max'] <= max(4, st['hole_base_max']),
               'one_pane_per_opening': not res['openings_missing_pane'] and len(panes) == len(EXPECTED),
               'pane_no_gap': bool(panes) and st['gap'] == 0, 'pane_no_overlap_le_4cm2': bool(panes) and st['over_max'] <= 4, 'pane_no_poke': bool(panes) and st['poke'] == 0,
               'pane_smooth_le_1mm': bool(pinfo) and max(p['fit_dev_max_mm'] for p in pinfo.values()) <= 1.0,
               'pane_lr_area_within_5pct': bool(lr) and max(lr.values()) <= 0.05,
               'pane_bend_p95_le_8deg': bool(pinfo) and max(p['bend_p95_deg'] for p in pinfo.values()) <= 8.0,
               'texel_le_5mm': res.get('outside_texel_mm', 99) <= 5.0, 'deviation_p99_le_0.8mm': res['outside_deviation_mm']['p99'] <= 0.8}
res['PASS'] = all(res['pass'].values()); res['s'] = round(time.time() - t0, 1)
json.dump(res, open(outp, 'w'), indent=1); print(json.dumps(res, indent=1))
