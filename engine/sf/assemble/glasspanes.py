# Window panes measured from the same car generated WITH glass (#960, husk12).
#   CAR_MM=<len> python -I glasspanes.py <glassless faired.glb> <labels.npy> <with-glass.glb> <work dir> [<openings dir>]
# Reads the openings panes.py found (<openings dir>/panes.json: names; apertures.npz: each opening's frame and aperture mask) and
# writes <work dir>/panes.npz / panes.json (in place when the two folders are one).
# Per opening: (1) the with-glass mesh is fitted rigidly onto the glassless outer skin round the opening; (2) rays from outside
# through the opening's own aperture find its glass (first hits farther than TAU from any glassless surface, within BAND of the
# rim's depth, on one smooth sheet) (#1002); (3) a cubic height field is fitted to those hits in the glass's own frame (robust:
# wipers and bumps drop out); (4) the pane is that surface from the open middle out to where it meets the glassless body: it
# stops where it would pass through the body, hover over paint, or come nearer another opening's glass than its own.
# Nothing is fitted to a label border.
# Candidate openings (#1002): panes.py also passes recessed closed pieces (a small quarter window can be a closed dark piece behind
# the frame; so are lamp sockets and grilles). A candidate is kept only when the with-glass mesh shows a glass sheet through most of
# its aperture and that sheet is not one an opening of the main cabin piece already has; the rest are dropped quietly (listed in
# panes.json 'candidates_dropped'), and the survivors take their names with the others (panenames.py).
import sys, os, json, time, numpy as np, open3d as o3d
from scipy import ndimage
from scipy.spatial import Delaunay, cKDTree
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import glbio, panenames
srcp, labp, glassp, wd = sys.argv[1:5]; od = sys.argv[5] if len(sys.argv) > 5 else wd; t0 = time.time(); DBG = os.environ.get('PANE_DEBUG'); SEAT = os.environ.get('PANE_SEAT') == '1'
CAND_SHARE = 0.5   # a candidate opening needs with-glass hits through this share of its aperture
TAU, GRID, MARGIN, HOVER, STEP_MM, SMOOTH_MM, BAND, GROW, JUMP, REACH = 15.0, 4.0, 300.0, 6.0, 8.0, 6.0, 150.0, 250.0, 6.0, 40.0   # mm: glass is > TAU from the body; grid; search margin; hover height; seed band past the rim's depth; sheet read past the seeds; depth step that ends a sheet; open region's reach past the glass
m = glbio.read(srcp, want_image=False); MM = float(os.environ['CAR_MM']) / np.ptp(m['pos'][:, 0]); SP = m['pos'].astype(np.float64) * MM; SI = m['idx'].astype(np.int64); lab = np.load(labp)
g = glbio.read(glassp, want_image=False); GP = g['pos'].astype(np.float64); GI = g['idx'].astype(np.int64); GP *= float(os.environ['CAR_MM']) / np.ptp(GP[:, 0])
GP += np.array([(SP[:, 0].max() + SP[:, 0].min()) / 2 - (GP[:, 0].max() + GP[:, 0].min()) / 2, SP[:, 1].max() - GP[:, 1].max(), (SP[:, 2].max() + SP[:, 2].min()) / 2 - (GP[:, 2].max() + GP[:, 2].min()) / 2])
FN = np.cross(SP[SI[:, 1]] - SP[SI[:, 0]], SP[SI[:, 2]] - SP[SI[:, 0]]); FN /= np.linalg.norm(FN, axis=1)[:, None] + 1e-12; fc = SP[SI].mean(1); skin = lab == 0
rng = np.random.default_rng(0); R = o3d.pipelines.registration; T32 = lambda a: o3d.core.Tensor(np.ascontiguousarray(a, dtype=np.float32))
def cloud(P, I, sel, n):
    f = I[sel]; f = f[rng.choice(len(f), min(n, len(f)), replace=False)]; a, b, c = P[f[:, 0]], P[f[:, 1]], P[f[:, 2]]; nr = np.cross(b - a, c - a); nr /= np.linalg.norm(nr, axis=1)[:, None] + 1e-12
    pc = o3d.geometry.PointCloud(); pc.points = o3d.utility.Vector3dVector((a + b + c) / 3); pc.normals = o3d.utility.Vector3dVector(nr); return pc
def scene(P, I):
    sc = o3d.t.geometry.RaycastingScene(); sc.add_triangles(T32(P), o3d.core.Tensor(I.astype(np.uint32))); return sc
gy = GP[GI].mean(1)[:, 1]; T = np.eye(4); src = cloud(GP, GI, gy > np.percentile(gy, 35), 300000); tgt = cloud(SP, SI, skin, 300000)
for d in (80, 40, 20): T = R.registration_icp(src, tgt, d, T, R.TransformationEstimationPointToPoint(with_scaling=True), R.ICPConvergenceCriteria(max_iteration=40)).transformation
scB = scene(SP, SI); scG = scene(GP, GI); gcen = GP[GI].mean(1) @ np.array(T)[:3, :3].T + np.array(T)[:3, 3]
print('global fit: scale', round(float(np.cbrt(np.linalg.det(np.array(T)[:3, :3]))), 4), round(time.time() - t0, 1), 's')
def cast(sc, O, D, Tinv=None):
    if Tinv is not None: O = O @ Tinv[:3, :3].T + Tinv[:3, 3]; D = D @ Tinv[:3, :3].T
    return sc.cast_rays(o3d.core.Tensor(np.concatenate([O, D], 1).astype(np.float32)))['t_hit'].numpy()
def unit(v): return v / np.linalg.norm(v)
def basis(an):
    up = np.array([0, 1.0, 0]) if abs(an[1]) < 0.9 else np.array([1.0, 0, 0]); av = unit(up - (up @ an) * an); return np.cross(av, an), av
EXP = [(i, j) for i in range(4) for j in range(4 - i)]
def design(u, v): return np.stack([(u / 500) ** i * (v / 500) ** j for i, j in EXP], 1)
rep = json.load(open(f'{od}/panes.json')); ap = np.load(f'{od}/apertures.npz'); arrays = {}; G_ = max(1, int(round(STEP_MM / GRID)))
# Pass 1 (#1002): each opening's glass is what the with-glass mesh shows through that opening's own aperture (panes.py's mask:
# rays along the opening normal that pass the glassless skin), seen from outside: the first with-glass hit more than TAU from
# the glassless body. Rays from outside cannot reach seats or dash, and no opening reads glass through another's aperture.
seed = {}; dropped_c = []
for p in list(rep['panes']):
    name = p['name']; tp = time.time(); A_ = lambda k: ap[name + '_' + k]
    c0, au0, av0, an0, Ga = A_('c') * MM, A_('au'), A_('av'), A_('an'), float(A_('grid')) * MM; Am = A_('A')
    ii, jj = np.nonzero(Am[::2, ::2]); ii, jj = ii * 2, jj * 2
    P0 = c0 + (A_('gu0') * MM + jj * Ga)[:, None] * au0 + (A_('gv0') * MM + ii * Ga)[:, None] * av0
    H = (np.abs((A_('rim') * MM - c0) @ an0).max() if not p.get('candidate') else ((SP - c0) @ an0).max()) + 40.0; O = P0 + H * an0   # a candidate's rim is a recessed piece's: its rays start outside the whole body
    lo, hi = P0.min(0) - 250, P0.max(0) + 250; near = skin & (fc > lo).all(1) & (fc < hi).all(1); gsel = (gcen > lo - 50).all(1) & (gcen < hi + 50).all(1)
    tg = cloud(SP, SI, near, 150000); sr = cloud(GP, GI, gsel, 150000); TL = np.array(T)
    for d in (30, 15): TL = np.array(R.registration_icp(sr, tg, d, TL, R.TransformationEstimationPointToPlane(), R.ICPConvergenceCriteria(max_iteration=40)).transformation)
    Ti = np.linalg.inv(TL); t = cast(scG, O, np.tile(-an0, (len(O), 1)), Ti); ok = np.isfinite(t); X = O - np.where(ok, t, 0)[:, None] * an0
    n_hit = int(ok.sum()); dB = scB.compute_distance(T32(X)).numpy(); ok &= dB > TAU; n_tau = int(ok.sum())
    # ...within the rim's own depth band (a ray through a hole in the generated glass reaches the cabin, far deeper), and on
    # the one smooth sheet most hits lie on (trimmed cubic in the opening frame: wipers, trim and stray cabin hits drop out)
    rw = (A_('rim') * MM - c0) @ an0; ok &= ((X - c0) @ an0 > rw.min() - BAND) & ((X - c0) @ an0 < rw.max() + BAND)
    if p.get('candidate'):
        # a window's aperture shows glass nearly everywhere; a socket or grille shows the body (within TAU of the glassless one)
        share = float(ok.sum() / max(len(O), 1))
        if ok.sum() < 50 or share < CAND_SHARE: dropped_c.append({'loop': p['loop'], 'centre_mm': p['centre_mm'], 'aperture_rays': int(len(O)), 'with_glass_hit_share': round(n_hit / len(O), 3), 'beyond_body_share': round(n_tau / len(O), 3), 'glass_share': round(share, 3)}); rep['panes'].remove(p); continue
    elif ok.sum() < 50: raise SystemExit(f'{name}: no glass found on the with-glass mesh through this opening')
    Xo = X[ok] - c0; uu_, vv_, ww_ = Xo @ au0, Xo @ av0, Xo @ an0; kk = np.ones(len(uu_), bool)
    for it in range(6):
        co_ = np.linalg.lstsq(design(uu_[kk], vv_[kk]), ww_[kk], rcond=None)[0]; r_ = np.abs(ww_ - design(uu_, vv_) @ co_); kk = r_ < max(3.0, 3 * 1.4826 * np.median(r_[kk]))
    seed[name] = dict(X=X[ok][kk], Ti=Ti, TL=TL, an0=an0, cells=int(len(O)), band_dropped=int(len(O) - ok.sum()), sheet_dropped=int((~kk).sum()), t=time.time() - tp)
# A candidate inside the frame of an opening of the main cabin piece (its centre within that opening's rim extent, in the opening's
# own plane, and near its plane) is a recessed part of one window, not a window of its own: dropped. Then the survivors are named
# with the others, the seeds follow their pane's new name.
def inside_opening(cp, bp):
    c_ = ap[bp['name'] + '_c'] * MM; au_, av_, an_ = ap[bp['name'] + '_au'], ap[bp['name'] + '_av'], ap[bp['name'] + '_an']; rim = (ap[bp['name'] + '_rim'] * MM - c_)
    cc_ = np.array(cp['centre_mm']) + (SP.min(0) + SP.max(0)) / 2 - c_; u_, v_ = rim @ au_, rim @ av_
    return u_.min() <= cc_ @ au_ <= u_.max() and v_.min() <= cc_ @ av_ <= v_.max() and abs(cc_ @ an_) < 150.0
for p in list(rep['panes']):
    if not p.get('candidate'): continue
    host = [b_['name'] for b_ in rep['panes'] if not b_.get('candidate') and inside_opening(p, b_)]
    if host: dropped_c.append({'loop': p['loop'], 'centre_mm': p['centre_mm'], 'inside_opening': host}); rep['panes'].remove(p)
old_names = [p['name'] for p in rep['panes']]; panenames.assign(rep['panes'], rep['front_sign'])
seed = {p['name']: seed[o] for p, o in zip(rep['panes'], old_names)}
rep['candidates_dropped'] = dropped_c; rep['openings_found'] = len(rep['panes'])
# Pass 2 (#1002): the aperture can be smaller than the glass (a quarter half closed by a panel in the glassless body), and a
# cubic fitted to part of a pane bends where it is carried past its data. So the seeds name each opening's glass sheet, and
# the sheet is then read whole: first with-glass hits from outside over a wider grid, more than TAU from the body, joined to
# the seeds without a depth jump, and nearer this opening's aperture seeds than any other's (neighbours meet at the pillar).
ap_tree = cKDTree(np.concatenate([v['X'] for v in seed.values()])); ap_id = np.concatenate([np.full(len(v['X']), k) for k, v in enumerate(seed.values())])
for pi, (name, sd) in enumerate(seed.items()):
    tp = time.time(); Xa = sd['X']; c = Xa.mean(0); n2 = np.linalg.svd(Xa - c, full_matrices=False)[2][2]; an = n2 if n2 @ sd['an0'] > 0 else -n2; au, av = basis(an)
    ua, va, wa = (Xa - c) @ au, (Xa - c) @ av, (Xa - c) @ an
    gu = np.arange(ua.min() - GROW, ua.max() + GROW, GRID); gv = np.arange(va.min() - GROW, va.max() + GROW, GRID); U, V = np.meshgrid(gu, gv); sh = U.shape
    O = c + U.reshape(-1, 1) * au + V.reshape(-1, 1) * av + (wa.max() + 150.0) * an; tt = np.zeros(len(O)); ok = np.zeros(len(O), bool); go = np.ones(len(O), bool)
    for layer in range(4):   # past body hits (a roof lip or spoiler over the glass) to the first hit that is not body
        ix = np.nonzero(go)[0]; t = cast(scG, O[ix] - tt[ix, None] * an, np.tile(-an, (len(ix), 1)), sd['Ti']); hit = np.isfinite(t); tt[ix[hit]] += t[hit]; go[ix[~hit]] = False
        gl = np.zeros(len(O), bool); gl[ix[hit]] = scB.compute_distance(T32(O[ix[hit]] - tt[ix[hit], None] * an)).numpy() > TAU; ok |= gl; go &= ~gl; tt[go] += 1.0
    X = O - tt[:, None] * an; w = ((X - c) @ an).reshape(sh)
    ok &= (ap_id[ap_tree.query(X)[1]] == pi); g = ok.reshape(sh) & (w > wa.min() - BAND) & (w < wa.max() + BAND)
    jump = np.zeros(sh, bool)
    for ax_ in (0, 1):
        d_ = np.abs(np.diff(w, axis=ax_)) > JUMP; both = g[:-1] & g[1:] if ax_ == 0 else g[:, :-1] & g[:, 1:]; d_ &= both
        if ax_ == 0: jump[:-1] |= d_; jump[1:] |= d_
        else: jump[:, :-1] |= d_; jump[:, 1:] |= d_
    Lg, _ = ndimage.label(g & ~jump); si_ = (np.clip(((va - gv[0]) / GRID).astype(int), 0, sh[0] - 1), np.clip(((ua - gu[0]) / GRID).astype(int), 0, sh[1] - 1))
    ks = np.unique(Lg[si_]); ks = ks[ks > 0]; grown = np.isin(Lg, ks)
    # the sheet as read, not the seeds again: a second copy of the aperture's part weights the fit to it and the far side curls
    sd['X'] = X[grown.ravel()] if grown.sum() >= len(Xa) // 2 else Xa; sd['grown'] = int(grown.sum()); sd['t'] += time.time() - tp
own_tree, own_id = ap_tree, ap_id   # bound by what each aperture shows: a sheet read on under a pillar would let neighbours meet there, stacked
for pi, p in enumerate(rep['panes']):
    name = p['name']; tp = time.time(); sd = seed[name]; Xg = sd['X']; Ti = sd['Ti']; TL = sd['TL']
    c = Xg.mean(0); n2 = np.linalg.svd(Xg - c, full_matrices=False)[2][2]; an = n2 if n2 @ sd['an0'] > 0 else -n2   # the glass's own frame
    au, av = basis(an); u, v, w = (Xg - c) @ au, (Xg - c) @ av, (Xg - c) @ an
    gu = np.arange(u.min() - MARGIN, u.max() + MARGIN, GRID); gv = np.arange(v.min() - MARGIN, v.max() + MARGIN, GRID); U, V = np.meshgrid(gu, gv); sh = U.shape
    comp = np.zeros(sh, bool); comp[np.clip(((v - gv[0]) / GRID).astype(int), 0, sh[0] - 1), np.clip(((u - gu[0]) / GRID).astype(int), 0, sh[1] - 1)] = True
    keep = np.ones(len(u), bool)
    for it in range(5):
        co = np.linalg.lstsq(design(u[keep], v[keep]), w[keep], rcond=None)[0]; res = w - design(u, v) @ co; sg = 1.4826 * np.median(np.abs(res[keep] - np.median(res[keep]))); keep = np.abs(res) < max(1.5, 3 * sg)
    fit_p95 = float(np.percentile(np.abs(res[keep]), 95)); shift = [0.0]
    def surf(uu, vv): return design(np.ravel(uu), np.ravel(vv)) @ co - shift[0]
    def state():
        W = surf(U, V); Xs = c + U.reshape(-1, 1) * au + V.reshape(-1, 1) * av + W[:, None] * an; cp = scB.compute_closest_points(T32(Xs)); q = cp['points'].numpy().astype(np.float64); pid = cp['primitive_ids'].numpy()
        ds = np.linalg.norm(Xs - q, axis=1); nf = FN[pid]; h = ((Xs - q) * nf).sum(1); par = np.abs(nf @ an) > 0.8
        return Xs, ds.reshape(sh), ((lab[pid] == 0) & par & (h > 0)).reshape(sh), h.reshape(sh)
    Xs, ds, infront, h = state()
    # bound (#1002): a cell is this pane's only where its surface point is nearer this opening's glass seeds than any other,
    # and within REACH of measured glass (past the glass the fitted surface floats over cowl or sill and would flood out)
    # opening's: neighbouring windows meet at the pillar between them, and no flood runs across openings
    own = (own_id[own_tree.query(Xs)[1]] == pi).reshape(sh)
    ok_ = own & ndimage.binary_dilation(comp, iterations=int(REACH / GRID)); Lb, nb = ndimage.label((ds > TAU) & ok_); S = Lb == (1 + int(np.argmax(ndimage.sum(comp, Lb, np.arange(1, nb + 1)))))
    # seat: where the surface hovers over near-parallel paint just outside the open middle, move it in until it does not
    band = ndimage.binary_dilation(S, iterations=int(25 / GRID)) & ~S; proud = band & infront & (ds < 25)
    proud_p90 = float(np.percentile(h[proud], 90)) if proud.sum() > 50 else 0.0
    # (measured only: on the first car this read 8-16 mm on every pane, mostly frame returns that sit behind real glass, so it does not move the pane)
    if SEAT and proud.sum() > 50:
        shift[0] = float(np.percentile(h[proud], 90)) + 2.0; Xs, ds, infront, h = state(); Lb, nb = ndimage.label((ds > TAU) & ok_); S = Lb == (1 + int(np.argmax(ndimage.sum(comp, Lb, np.arange(1, nb + 1)))))
    # out to the body: a band cell joins the pane when the straight run to it from the nearest open cell passes through no body
    # surface, it does not hover within HOVER mm over paint, and it is this opening's (own)
    band = ndimage.binary_dilation(S, iterations=int(2.5 * TAU / GRID)) & ~S & ok_; _, (ir, ic) = ndimage.distance_transform_edt(~S, return_indices=True)
    bi = np.nonzero(band.ravel())[0]; si = (ir.ravel()[bi] * sh[1] + ic.ravel()[bi]); A_, B_ = Xs[si], Xs[bi]; th = cast(scB, A_, B_ - A_); free = ~(th < 1.0)
    Rg = S.copy().ravel(); Rg[bi[free & ~(infront.ravel()[bi] & (ds.ravel()[bi] < HOVER))]] = True; Rg = ndimage.binary_fill_holes(Rg.reshape(sh)) & own; L2, _ = ndimage.label(Rg); Rg = L2 == L2[np.unravel_index(np.argmax(S.ravel()), sh)] if not Rg[S].all() else L2 == np.bincount(L2[S]).argmax()
    # mesh (panes.py's outline: 0.5 level of the smoothed region at sub-cell crossings, Delaunay inside)
    Ms = ndimage.gaussian_filter(Rg.astype(np.float32), SMOOTH_MM / GRID); bp = []
    for ax_ in (0, 1):
        m0 = Ms if ax_ == 0 else Ms.T; a_, b_ = m0[:, :-1], m0[:, 1:]; cr = (a_ - 0.5) * (b_ - 0.5) < 0; r_, k_ = np.nonzero(cr); x_ = k_ + (0.5 - a_[cr]) / (b_[cr] - a_[cr])
        bp.append(np.stack([r_, x_], 1) if ax_ == 0 else np.stack([x_, r_], 1))
    bp = np.concatenate(bp); q_ = np.floor(bp / (G_ / 2)).astype(np.int64); _, first = np.unique(q_[:, 0] * 100000 + q_[:, 1], return_index=True); bp = bp[first]
    dist_ = ndimage.distance_transform_edt(Ms > 0.5); rr_, cc_ = np.mgrid[0:sh[0]:G_, 0:sh[1]:G_]; okk = dist_[rr_, cc_] > G_ / 2; allp = np.concatenate([np.stack([rr_[okk], cc_[okk]], 1).astype(float), bp])
    tri = Delaunay(allp[:, ::-1]).simplices; cen_ = allp[tri].mean(1); tri = tri[ndimage.map_coordinates(Ms, [cen_[:, 0], cen_[:, 1]], order=1) > 0.5]
    used = np.unique(tri); remap = -np.ones(len(allp), np.int64); remap[used] = np.arange(len(used)); allp = allp[used]; tri = remap[tri]
    vv = gv[0] + allp[:, 0] * GRID; uu = gu[0] + allp[:, 1] * GRID; ww = surf(uu, vv); V3 = c + uu[:, None] * au + vv[:, None] * av + ww[:, None] * an
    hh = 0.5; dwu = (surf(uu + hh, vv) - surf(uu - hh, vv)) / (2 * hh); dwv = (surf(uu, vv + hh) - surf(uu, vv - hh)) / (2 * hh); N3 = an[None] - dwu[:, None] * au[None] - dwv[:, None] * av[None]; N3 /= np.linalg.norm(N3, axis=1, keepdims=True)
    if np.cross(V3[tri[:, 1]] - V3[tri[:, 0]], V3[tri[:, 2]] - V3[tri[:, 0]]).mean(0) @ an < 0: tri = tri[:, ::-1]
    area = 0.5 * np.linalg.norm(np.cross(V3[tri[:, 1]] - V3[tri[:, 0]], V3[tri[:, 2]] - V3[tri[:, 0]]), axis=1).sum() / 1e6
    arrays[name + '_V'] = (V3 / MM).astype(np.float32); arrays[name + '_T'] = tri; arrays[name + '_N'] = N3.astype(np.float32)
    C0 = (SP.min(0) + SP.max(0)) / 2
    p.update({'area_m2': round(float(area), 3), 'centre_mm': np.round(c - C0).tolist(), 'normal': np.round(an, 3).tolist(), 'source': 'with-glass mesh', 'glass_samples': int(comp.sum()), 'glass_fit_p95_mm': round(fit_p95, 2),
              'glass_fit_kept': round(float(keep.mean()), 3), 'seat_in_mm': round(shift[0], 1), 'hover_p90_mm': round(proud_p90, 1), 'open_cells': int(S.sum()), 'edge_cells_added': int(Rg.sum() - S.sum()), 'edge_cells_blocked_by_body': int((~free).sum()),
              'local_fit_shift_mm': np.round(TL[:3, 3] - np.array(T)[:3, 3], 1).tolist(), 'aperture_rays': sd['cells'], 'seed_band_dropped': sd['band_dropped'], 'seed_sheet_dropped': sd['sheet_dropped'], 'sheet_cells_grown': sd['grown'], 'not_own_cells': int((~own & (ds > TAU)).sum()), 's': round(time.time() - tp + sd['t'], 1)})
    if DBG:
        from PIL import Image
        np.savez(f'{DBG}/glass-{name}.npz', seeds=Xg, U=U, V=V, c=c, au=au, av=av, an=an, co=co, Rg=Rg, S=S, own=own, ds=ds, MM=MM)
        im = np.zeros(sh + (3,), np.uint8); im[ds <= TAU] = 70; im[(ds > TAU) & ~own] = [150, 30, 30]; im[Rg] = [60, 90, 200]; im[S] = [40, 160, 60]; im[comp & ~S] = [230, 200, 0]; Image.fromarray(im[::-1]).save(f'{DBG}/glass-{name}.png')
    print(name, {k_: p[k_] for k_ in ('area_m2', 'glass_samples', 'glass_fit_p95_mm', 'glass_fit_kept', 'seat_in_mm', 'edge_cells_added', 'edge_cells_blocked_by_body', 's')})
os.replace(f'{wd}/panes.npz', f'{wd}/panes-holefit.npz') if od == wd and not os.path.exists(f'{wd}/panes-holefit.npz') else None
np.savez(f'{wd}/panes.npz', **arrays); rep['s_glasspanes'] = round(time.time() - t0, 1); json.dump(rep, open(f'{wd}/panes.json', 'w'), indent=1); print('s', rep['s_glasspanes'])
