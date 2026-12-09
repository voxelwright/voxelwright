# Window panes measured from the same car generated WITH glass (#960, husk12).
#   CAR_MM=<len> python -I glasspanes.py <glassless faired.glb> <labels.npy> <with-glass.glb> <work dir> [<openings dir>]
# Reads the openings panes.py found (<openings dir>/panes.json, panes.npz: names and rough place only; default the work dir) and
# writes <work dir>/panes.npz / panes.json (in place when the two folders are one).
# Per opening: (1) the with-glass mesh is fitted rigidly onto the glassless outer skin round the opening; (2) rays from inside the
# cabin find its glass (hits farther than TAU from any glassless surface), also under overhangs; (3) a cubic height field is fitted
# to those hits (robust: wipers and bumps drop out); (4) the pane is that surface from the open middle out to where it meets the
# glassless body: it stops where it would pass through the body, or hover over paint. Nothing is fitted to a label border.
import sys, os, json, time, numpy as np, open3d as o3d
from scipy import ndimage
from scipy.spatial import Delaunay
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import glbio
srcp, labp, glassp, wd = sys.argv[1:5]; od = sys.argv[5] if len(sys.argv) > 5 else wd; t0 = time.time(); DBG = os.environ.get('PANE_DEBUG'); SEAT = os.environ.get('PANE_SEAT') == '1'
TAU, GRID, MARGIN, HOVER, STEP_MM, SMOOTH_MM = 15.0, 4.0, 300.0, 6.0, 8.0, 6.0   # mm: glass is > TAU from the body; grid; search margin; hover height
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
old = np.load(f'{od}/panes-holefit.npz' if os.path.exists(f'{od}/panes-holefit.npz') else f'{od}/panes.npz'); rep = json.load(open(f'{od}/panes.json')); arrays = {}; G_ = max(1, int(round(STEP_MM / GRID)))
for p in rep['panes']:
    name = p['name']; tp = time.time(); Vo = old[name + '_V'].astype(np.float64) * MM; an = unit(Vo[old[name + '_T']].reshape(-1, 3, 3)[:, 0].mean(0) * 0 + np.array(p['normal'], float)); c = Vo.mean(0)
    lo, hi = Vo.min(0) - 200, Vo.max(0) + 200; near = skin & (fc > lo).all(1) & (fc < hi).all(1); gsel = (gcen > lo - 50).all(1) & (gcen < hi + 50).all(1)
    tg = cloud(SP, SI, near, 150000); sr = cloud(GP, GI, gsel, 150000); TL = np.array(T)
    for d in (30, 15): TL = np.array(R.registration_icp(sr, tg, d, TL, R.TransformationEstimationPointToPlane(), R.ICPConvergenceCriteria(max_iteration=40)).transformation)
    Ti = np.linalg.inv(TL)
    for rnd in (0, 1):   # round 0 finds the glass with the old pane's normal, round 1 repeats in the glass's own frame
        au, av = basis(an); uo, vo = (Vo - c) @ au, (Vo - c) @ av
        gu = np.arange(uo.min() - MARGIN, uo.max() + MARGIN, GRID); gv = np.arange(vo.min() - MARGIN, vo.max() + MARGIN, GRID); U, V = np.meshgrid(gu, gv); sh = U.shape
        O = c + U.reshape(-1, 1) * au + V.reshape(-1, 1) * av - 700 * an; t = cast(scG, O, np.tile(an, (len(O), 1)), Ti); ok = np.isfinite(t); X = O + np.where(ok, t, 0)[:, None] * an
        dB = scB.compute_distance(T32(X)).numpy(); glass = (ok & (dB > TAU)).reshape(sh)
        foot = np.zeros(sh, bool); iu = np.clip(((uo - gu[0]) / GRID).astype(int), 0, sh[1] - 1); iv = np.clip(((vo - gv[0]) / GRID).astype(int), 0, sh[0] - 1); foot[iv, iu] = True
        foot = ndimage.binary_dilation(foot, iterations=int(40 / GRID)); L, n = ndimage.label(glass)
        if n == 0: raise SystemExit(f'{name}: no glass found on the with-glass mesh over this opening')
        cnt = ndimage.sum(foot, L, np.arange(1, n + 1)); comp = L == (1 + int(np.argmax(cnt))); Xg = X[comp.ravel()]
        if rnd == 0:
            c = Xg.mean(0); n2 = np.linalg.svd(Xg - c, full_matrices=False)[2][2]; an = n2 if n2 @ an > 0 else -n2
    u, v, w = U[comp], V[comp], (Xg - c) @ an; keep = np.ones(len(u), bool)
    for it in range(5):
        co = np.linalg.lstsq(design(u[keep], v[keep]), w[keep], rcond=None)[0]; res = w - design(u, v) @ co; sg = 1.4826 * np.median(np.abs(res[keep] - np.median(res[keep]))); keep = np.abs(res) < max(1.5, 3 * sg)
    fit_p95 = float(np.percentile(np.abs(res[keep]), 95)); shift = [0.0]
    def surf(uu, vv): return design(np.ravel(uu), np.ravel(vv)) @ co - shift[0]
    def state():
        W = surf(U, V); Xs = c + U.reshape(-1, 1) * au + V.reshape(-1, 1) * av + W[:, None] * an; cp = scB.compute_closest_points(T32(Xs)); q = cp['points'].numpy().astype(np.float64); pid = cp['primitive_ids'].numpy()
        ds = np.linalg.norm(Xs - q, axis=1); nf = FN[pid]; h = ((Xs - q) * nf).sum(1); par = np.abs(nf @ an) > 0.8
        return Xs, ds.reshape(sh), ((lab[pid] == 0) & par & (h > 0)).reshape(sh), h.reshape(sh)
    Xs, ds, infront, h = state(); Lb, nb = ndimage.label(ds > TAU); S = Lb == (1 + int(np.argmax(ndimage.sum(comp, Lb, np.arange(1, nb + 1)))))
    # seat: where the surface hovers over near-parallel paint just outside the open middle, move it in until it does not
    band = ndimage.binary_dilation(S, iterations=int(25 / GRID)) & ~S; proud = band & infront & (ds < 25)
    proud_p90 = float(np.percentile(h[proud], 90)) if proud.sum() > 50 else 0.0
    # (measured only: on the first car this read 8-16 mm on every pane, mostly frame returns that sit behind real glass, so it does not move the pane)
    if SEAT and proud.sum() > 50:
        shift[0] = float(np.percentile(h[proud], 90)) + 2.0; Xs, ds, infront, h = state(); Lb, nb = ndimage.label(ds > TAU); S = Lb == (1 + int(np.argmax(ndimage.sum(comp, Lb, np.arange(1, nb + 1)))))
    # out to the body: a band cell joins the pane when the straight run to it from the nearest open cell passes through no body
    # surface, and it does not hover within HOVER mm over paint
    band = ndimage.binary_dilation(S, iterations=int(2.5 * TAU / GRID)) & ~S; _, (ir, ic) = ndimage.distance_transform_edt(~S, return_indices=True)
    bi = np.nonzero(band.ravel())[0]; si = (ir.ravel()[bi] * sh[1] + ic.ravel()[bi]); A_, B_ = Xs[si], Xs[bi]; th = cast(scB, A_, B_ - A_); free = ~(th < 1.0)
    Rg = S.copy().ravel(); Rg[bi[free & ~(infront.ravel()[bi] & (ds.ravel()[bi] < HOVER))]] = True; Rg = ndimage.binary_fill_holes(Rg.reshape(sh)); L2, _ = ndimage.label(Rg); Rg = L2 == L2[np.unravel_index(np.argmax(S.ravel()), sh)] if not Rg[S].all() else L2 == np.bincount(L2[S]).argmax()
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
              'local_fit_shift_mm': np.round(TL[:3, 3] - np.array(T)[:3, 3], 1).tolist(), 's': round(time.time() - tp, 1)})
    if DBG:
        from PIL import Image
        im = np.zeros(sh + (3,), np.uint8); im[ds <= TAU] = 70; im[Rg] = [60, 90, 200]; im[S] = [40, 160, 60]; im[comp & ~S] = [230, 200, 0]; Image.fromarray(im[::-1]).save(f'{DBG}/glass-{name}.png')
    print(name, {k_: p[k_] for k_ in ('area_m2', 'glass_samples', 'glass_fit_p95_mm', 'glass_fit_kept', 'seat_in_mm', 'edge_cells_added', 'edge_cells_blocked_by_body', 's')})
os.replace(f'{wd}/panes.npz', f'{wd}/panes-holefit.npz') if od == wd and not os.path.exists(f'{wd}/panes-holefit.npz') else None
np.savez(f'{wd}/panes.npz', **arrays); rep['s_glasspanes'] = round(time.time() - t0, 1); json.dump(rep, open(f'{wd}/panes.json', 'w'), indent=1); print('s', rep['s_glasspanes'])
