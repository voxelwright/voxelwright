# Pane rows of the gate, read from the GLB itself (#960, husk10). Separate command so each stage stays under 5 minutes.
#   python -I panegate.py <car.glb> <faired source.glb> <out.json> [--sheet sheetglass.npz] [--zebra zebra-<tag>.json]
# Units: CAR_MM (car length, mm). Nodes pane_*. Source = the faired body the car was assembled from (no glass).
#  lip (b): from each pane boundary edge, a ray along the pane's own surface, outward (in-surface, away from the pane).
#     The edge "ends on a free lip" when that ray starts inside the body and leaves it within 20 mm through a surface
#     facing away (the pane pierces a thin piece) and then runs at least 12 mm through open air (the piece is free beyond:
#     a spoiler tip, not a frame). husk8's rear glass ran through the spoiler's 17 mm tip. Pass: lip share of each pane's
#     boundary length <= 2%. Also reported, not gated: share of edge that stops short under an overhang (12 mm extension
#     crosses nothing, lies in air, under skin more than 10 mm proud).
#  edge (c): each boundary loop resampled every 2 mm, compared with a copy smoothed along its length (Gaussian sigma 4 mm);
#     p95 of the in-plane deviation per pane. A grid stair or sawtooth deviates by about its tooth height; a smooth curve
#     with corners of radius >= 6 mm by well under 0.5 mm except at the corner itself. Plus folded facets: triangles whose
#     normal points against the pane's own quadratic surface normal there (the cause of husk8's white sawtooth).
#     Pass: p95 <= 0.5 mm and no folded facets.
#  cover (a): pixels of the sheet glass (glassmask.py: with-glass minus glass-removed view, registered to the mesh) are cast
#     onto the car; each is given to the nearest pane facing that view; covered when a pane is hit no more than 10 mm behind
#     the source surface. Pass: each pane covers >= 95% of its sheet glass.  (The sheet mask is a lower bound of the glass:
#     it marks glass only where the interior behind it is lighter than the tint.)
#  reflection (d): from zebra.py's json, glass stripe-edge stray p95 per view; pass < 15 mm.
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d
from scipy import ndimage
from scipy.spatial import cKDTree
import glbio
from open_parts import read_glb, mesh_nodes
a = sys.argv[1:]; glbp, srcp, outp = a[:3]
opt = lambda k: a[a.index(k) + 1] if k in a else None
t0 = time.time(); src = glbio.read(srcp, want_image=False); SP = src['pos']; SI = src['idx']; MM = float(os.environ['CAR_MM']) / np.ptp(SP[:, 0])
j, buf = read_glb(glbp); nodes = mesh_nodes(j, buf); panes = {n['name']: n for n in nodes if n['name'].startswith('pane_')}
scn = o3d.t.geometry.RaycastingScene(); scn.add_triangles(o3d.core.Tensor(SP.astype(np.float32)), o3d.core.Tensor(SI.astype(np.uint32)))
FN = np.cross(SP[SI[:, 1]] - SP[SI[:, 0]], SP[SI[:, 2]] - SP[SI[:, 0]]); FN /= np.maximum(np.linalg.norm(FN, axis=1, keepdims=True), 1e-20)
def cast(O, D):
    r = scn.cast_rays(o3d.core.Tensor(np.concatenate([O, D], 1).astype(np.float32))); return r['t_hit'].numpy(), r['primitive_ids'].numpy().astype(np.int64)
def quad_normals(V):
    c = V.mean(0); X = V - c; _, _, vt = np.linalg.svd(X, full_matrices=False); au, av, an = vt; u, v, w = X @ au, X @ av, X @ an; s = max(np.abs(u).max(), np.abs(v).max())
    A = np.stack([np.ones_like(u), u / s, v / s, (u / s) ** 2, u * v / s ** 2, (v / s) ** 2], 1); k = np.linalg.lstsq(A, w, rcond=None)[0]
    du = (k[1] + 2 * k[3] * u / s + k[4] * v / s) / s; dv = (k[2] + k[4] * u / s + 2 * k[5] * v / s) / s
    n = an[None] - du[:, None] * au[None] - dv[:, None] * av[None]; return n / np.linalg.norm(n, axis=1, keepdims=True), an
E_MM, LIP_GAP_MM, R_MM, PIERCE_MM = 12.0, 10.0, 600.0, 20.0
res = {'glb': glbp, 'panes': {}}
for name, p in sorted(panes.items()):
    V = p['pos'].astype(np.float64); T = p['tri'].astype(np.int64)
    _, first, wv = np.unique(np.round(V / (0.01 / MM)).astype(np.int64), axis=0, return_index=True, return_inverse=True)  # weld (export splits per facet)
    V = V[first]; T = wv.ravel()[T]; T = T[(T[:, 0] != T[:, 1]) & (T[:, 1] != T[:, 2]) & (T[:, 0] != T[:, 2])]; Nq, an = quad_normals(V)
    cen = V.mean(0)
    if np.dot(an, cen - (SP.min(0) + SP.max(0)) / 2) < 0: an = -an
    Nq *= np.sign((Nq @ an))[:, None]
    fnm = np.cross(V[T[:, 1]] - V[T[:, 0]], V[T[:, 2]] - V[T[:, 0]]); fa = np.linalg.norm(fnm, axis=1); fnm /= np.maximum(fa, 1e-20)[:, None]
    tn = Nq[T].mean(1); s_ = np.sign(np.median(np.sum(fnm * tn, 1)))
    folded = int((np.sum(fnm * tn, 1) * s_ < 0).sum())
    # boundary edges with their triangle's third vertex
    e = np.concatenate([T[:, [0, 1, 2]], T[:, [1, 2, 0]], T[:, [2, 0, 1]]]); key = np.sort(e[:, :2], 1)
    _, inv, cnt = np.unique(key, axis=0, return_inverse=True, return_counts=True); be = e[cnt[inv.ravel()] == 1]
    A_, B_, C_ = V[be[:, 0]], V[be[:, 1]], V[be[:, 2]]; m = (A_ + B_) / 2; L = np.linalg.norm(B_ - A_, axis=1)
    n_ = (Nq[be[:, 0]] + Nq[be[:, 1]]); n_ /= np.linalg.norm(n_, axis=1, keepdims=True)
    out = np.cross(B_ - A_, n_); out /= np.maximum(np.linalg.norm(out, axis=1, keepdims=True), 1e-20)
    out *= np.where(np.sum(out * (m - C_), 1) < 0, -1, 1)[:, None]
    E = E_MM / MM; Q = m + out * E
    th, _ = cast(m, out); free = ~(th < E)
    tc, _ = cast(Q + n_ * R_MM / MM, -n_); covered = np.isfinite(tc) & ((R_MM / MM - tc) * MM > LIP_GAP_MM)
    ta, pa = cast(Q + n_ * 0.5 / MM, n_); air = np.isfinite(ta) & (np.sum(FN[np.where(np.isfinite(ta), pa, 0)] * n_, 1) < 0)
    short = free & covered & air   # stops short under an overhang (reported, not gated)
    # the edge pierces a free lip: along the pane's own surface outward, the edge is inside the body and leaves it within
    # PIERCE_MM through a surface facing away (a thin piece), with at least E_MM of open air beyond it
    t1, p1 = cast(m, out); f1 = np.where(np.isfinite(t1), p1, 0)
    exits = np.isfinite(t1) & (t1 * MM <= PIERCE_MM) & (np.sum(FN[f1] * out, 1) > 0)
    t2, _ = cast(m + out * (np.where(np.isfinite(t1), t1, 0) + 0.5 / MM)[:, None], out)
    lip = exits & ~(t2 * MM <= E_MM)
    # edge smoothness: chain boundary edges into loops
    nxt = {int(x): int(y) for x, y in be[:, :2]}; seen = set(); devs = []
    for s0 in list(nxt):
        if s0 in seen: continue
        loop = [s0]; seen.add(s0); k_ = nxt.get(s0)
        while k_ is not None and k_ not in seen: loop.append(k_); seen.add(k_); k_ = nxt.get(k_)
        if len(loop) < 8: continue
        P = V[loop]; P = np.vstack([P, P[:1]]); sl = np.r_[0, np.cumsum(np.linalg.norm(np.diff(P, axis=0), axis=1))] * MM
        if sl[-1] < 50: continue
        ss = np.arange(0, sl[-1], 2.0); R = np.stack([np.interp(ss, sl, P[:, k]) for k in range(3)], 1)
        Rs = ndimage.gaussian_filter1d(R, 2.0, axis=0, mode='wrap'); d = (R - Rs); nn = Nq[cKDTree(V).query(R)[1]]
        d -= np.sum(d * nn, 1)[:, None] * nn; devs.append(np.linalg.norm(d, axis=1) * MM)
    dv = np.concatenate(devs) if devs else np.zeros(1)
    area = 0.5 * fa.sum() * MM * MM / 1e6
    res['panes'][name] = {'area_m2': round(float(area), 3), 'boundary_mm': round(float(L.sum() * MM)), 'lip_share': round(float(L[lip].sum() / L.sum()), 4),
                          'lip_mm': round(float(L[lip].sum() * MM)), 'short_under_overhang_share': round(float(L[short].sum() / L.sum()), 4), 'edge_dev_p95_mm': round(float(np.percentile(dv, 95)), 2), 'edge_dev_max_mm': round(float(dv.max()), 2),
                          'folded_facets': folded, '_an': an, '_V': V}
# coverage against the sheet glass
sp = opt('--sheet')
if sp:
    import cutlamps as CL
    z = np.load(sp); body_c0 = (SP.min(0) + SP.max(0)) / 2   # cutlamps' Body frame: centred, mm; x forward, y up, z right
    allp = o3d.t.geometry.RaycastingScene(); pid_of = {}
    for name, p in panes.items():
        g = allp.add_triangles(o3d.core.Tensor(((p['pos'] - body_c0) * MM).astype(np.float32)), o3d.core.Tensor(p['tri'].astype(np.uint32))); pid_of[g] = name
    scm = o3d.t.geometry.RaycastingScene(); scm.add_triangles(o3d.core.Tensor(((SP - body_c0) * MM).astype(np.float32)), o3d.core.Tensor(SI.astype(np.uint32)))
    tot = {k: [0.0, 0.0] for k in panes}
    names = sorted(panes); cents = np.array([(res['panes'][k]['_V'].mean(0) - body_c0) * MM for k in names]); ans = np.array([res['panes'][k]['_an'] for k in names])
    for v in CL.VIEWS:
        if v + '_mask' not in z: continue
        cam = CL.Cam(v, z[v + '_A']); yy, xx = np.nonzero(z[v + '_mask']); O, D = cam.rays(xx.astype(float), yy.astype(float)); D = np.broadcast_to(D, O.shape)
        rs = scm.cast_rays(o3d.core.Tensor(np.concatenate([O, D], 1).astype(np.float32))); ts = rs['t_hit'].numpy(); h = np.isfinite(ts)
        rp = allp.cast_rays(o3d.core.Tensor(np.concatenate([O, D], 1).astype(np.float32))); tp = rp['t_hit'].numpy()
        cov = h & np.isfinite(tp) & (tp <= ts + 10.0)
        X = O[h] + D[h] * ts[h, None]; face = (ans @ cam.t) > 0.3
        dd = np.linalg.norm(X[:, None] - cents[None], axis=2); dd[:, ~face] = 1e18; own = dd.argmin(1)
        pxa = cam.mm_per_px() ** 2 / 1e6
        for i, k in enumerate(names):
            sel = own == i; cosv = max(abs(float(ans[i] @ cam.t)), 0.2)
            tot[k][0] += sel.sum() * pxa / cosv; tot[k][1] += cov[h][sel].sum() * pxa / cosv
    for k in names:
        res['panes'][k]['sheet_glass_m2'] = round(tot[k][0], 3); res['panes'][k]['sheet_cover'] = round(tot[k][1] / tot[k][0], 3) if tot[k][0] > 0 else None
zp = opt('--zebra')
if zp:
    zj = json.load(open(zp)); res['zebra_glass_edge_p95_mm'] = {vn: vv['glass']['edge_mm_p95'] for vn, vv in zj['views'].items()}
for k in res['panes']: res['panes'][k].pop('_an'); res['panes'][k].pop('_V')
P_ = res['panes'].values()
res['pass'] = {'pane_no_lip_edge_le_2pct': bool(P_) and max(p['lip_share'] for p in P_) <= 0.02,
               'pane_edge_smooth_p95_le_0.5mm_no_folds': bool(P_) and max(p['edge_dev_p95_mm'] for p in P_) <= 0.5 and sum(p['folded_facets'] for p in P_) == 0}
if sp: res['pass']['pane_covers_sheet_glass_ge_95pct'] = all((p['sheet_cover'] or 0) >= 0.95 for p in P_ if p.get('sheet_glass_m2', 0) > 0.005)
if zp: res['pass']['glass_reflection_p95_lt_15mm'] = all(x is not None and x < 15 for x in res['zebra_glass_edge_p95_mm'].values())
res['PASS'] = all(res['pass'].values()); res['s'] = round(time.time() - t0, 1)
json.dump(res, open(outp, 'w'), indent=1); print(json.dumps(res, indent=1))
