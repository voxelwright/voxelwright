# Window panes set behind the frame (#960).  python -I panes.py <faired.glb> <labels.npy> <envelope.npz> <wells.json> <outside.glb> <out dir> <classes.npy>
# Openings: boundary loops of the main cabin piece (labels) with extent > 350 mm and rim on the envelope (as round 1); they give
# each opening its centre, PCA frame and name only. Aperture: parallel rays on a 2 mm grid along -normal, started 40 mm
# outboard of the rim; a ray that hits no outside-class skin passes the opening. Pane: bicubic height field through the skin
# hits in a 6 mm ring just outside the aperture (the frame inner edge), moved INSET mm inboard, over the aperture grown by
# MARGIN mm and clipped wherever the skin would not cover it from outside; grid mesh over the region (husk8).
# its position and the wells' front/side signs; side panes are ordered front to back.
import sys, os, json, time
DBG = os.environ.get('PANE_DEBUG')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d
import glbio, panenames
from open_parts import weld, face_components, boundary, poly_terms, read_glb, mesh_nodes
K, MARGIN_MM, NB = 6, 3.0, 72
RIM_DEPTH_MM, MIN_OPEN_MM, RECESS_MM, GLASS_LUMA = 60.0, 200.0, float(os.environ.get('PANE_RECESS_MM', '10')), float(os.environ.get('PANE_GLASS_LUMA', '45'))
OPEN_MM = float(os.environ.get('PANE_OPEN_MM', '10')); STEP_MM = float(os.environ.get('PANE_STEP_MM', '8')); GROW = os.environ.get('PANE_GROW', '0') == '1'; SMOOTH_IT = 12
srcp, labp, envp, wellp, outp, out = sys.argv[1:7]; cls_ = np.load(sys.argv[7]); candp = sys.argv[8] if len(sys.argv) > 8 else None
t0 = time.time(); m = glbio.read(srcp, want_image=True); IMG = m['img']; TH, TW = IMG.shape[:2]; UVs = m['uv']; IDX = m['idx']; lab = np.load(labp); env = dict(np.load(envp)); wells = json.load(open(wellp))
P = m['pos']; MM = float(os.environ['CAR_MM']) / np.ptp(P[:, 0]); C = (P.min(0) + P.max(0)) / 2
w = weld(P); t3 = w[m['idx']]; nv = w.max() + 1; wpos = np.zeros((nv, 3)); wpos[w] = P
cab = np.where(lab >= 1)[0]
be, bl, nl = boundary(t3[cab], nv, wpos)
def depth_at(p):
    ijk = np.clip(np.round((p - env['lo']) / env['vox']).astype(int), 0, np.array(env['depth'].shape) - 1)
    return env['depth'][ijk[:, 0], ijk[:, 1], ijk[:, 2]]
j, buf = read_glb(outp); body = mesh_nodes(j, buf)[0]
sc = o3d.t.geometry.RaycastingScene(); sc.add_triangles(o3d.core.Tensor(body['pos']), o3d.core.Tensor(body['tri'].astype(np.uint32)))
front_sign = 1 if wells['front_is'] == 'x>0' else -1
cands = []
for L in range(nl):
    vid = np.unique(be[bl == L]); pts = wpos[vid]
    on = depth_at(pts) <= RIM_DEPTH_MM  # rim points on the envelope = on the frame (glass) surface
    if on.mean() < 0.25 or not on.any() or np.ptp(pts[on], 0).max() * MM < MIN_OPEN_MM: continue
    cands.append((L, pts, float(np.median(depth_at(pts)))))  # whole rim for the frame (the accept test alone uses `on`)
# Recessed closed pieces (#1002): small cabin-class pieces split.py gave back to the outside part (candidates.npy: piece number per
# face) are candidate openings too. A small rear quarter window can be a closed dark piece 70 mm behind the frame; lamp sockets and
# grilles pass the same tests. Each is processed like an opening; the glass stage keeps one only where the with-glass mesh has
# glass over it and drops the rest. A candidate that fails here is dropped quietly the same way.
if candp and os.path.exists(candp):
    cp_ = np.load(candp)
    for k_ in np.unique(cp_[cp_ > 0]):
        be2, bl2, nl2 = boundary(t3[np.nonzero(cp_ == k_)[0]], nv, wpos)
        for L in range(nl2):
            vid = np.unique(be2[bl2 == L]); pts = wpos[vid]; on = depth_at(pts) <= RIM_DEPTH_MM
            if on.mean() < 0.25 or not on.any() or np.ptp(pts[on], 0).max() * MM < MIN_OPEN_MM: continue
            cands.append((100000 + int(k_) * 100 + L, pts, float(np.median(depth_at(pts)))))
panes = []; arrays = {}; covered_faces = []; dropped = []
FN = np.cross(P[m['idx'][:, 1]] - P[m['idx'][:, 0]], P[m['idx'][:, 2]] - P[m['idx'][:, 0]]); FN /= np.maximum(np.linalg.norm(FN, axis=1, keepdims=True), 1e-20)
full = o3d.t.geometry.RaycastingScene(); full.add_triangles(o3d.core.Tensor(P.astype(np.float32)), o3d.core.Tensor(m['idx'].astype(np.uint32)))
GRID, START, INSET, EXT, RING = 2.0 / MM, 40.0 / MM, float(os.environ.get('PANE_INSET_MM', '5')) / MM, float(os.environ.get('PANE_MARGIN_MM', '15')) / MM, 6.0 / MM
from scipy import ndimage
def process(L, pts, dep):
    if os.environ.get("PANE_ONLY") and L != int(os.environ["PANE_ONLY"]): return  # debugging: one opening
    c = pts.mean(0); X = pts - c; _, _, Vt = np.linalg.svd(X, full_matrices=False); au, av, an = Vt
    if np.dot(an, c - C) < 0: an = -an; av = -av
    # opening mean outward normal: area-weighted normals of the outside-class faces around the rim
    u0, v0 = X @ au, X @ av
    # grid pad: the rim may outline only the open part (a quarter half closed by a dark panel), so pad by the rim's own size,
    # 150-400 mm, so that a closed part inside the frame does not reach the grid border and get dropped as a leak
    PAD = float(np.clip(np.ptp(pts, 0).max(), 150 / MM, 400 / MM))
    lo_u, hi_u, lo_v, hi_v = u0.min() - PAD, u0.max() + PAD, v0.min() - PAD, v0.max() + PAD
    gu = np.arange(lo_u, hi_u, GRID); gv = np.arange(lo_v, hi_v, GRID); U, V = np.meshgrid(gu, gv)
    # ray start height along the opening normal: 40 mm outboard of the rim; a candidate's rim is the rim of a recessed piece and may lie
    # under the outer skin, so its rays start outside the whole body (else they begin inside the shell and every one hits it)
    HS = np.abs(X @ an).max() + START if L < 100000 else float(((P - c) @ an).max()) + START
    start = c + an * HS
    org = start + U.reshape(-1, 1) * au + V.reshape(-1, 1) * av
    r = full.cast_rays(o3d.core.Tensor(np.concatenate([org, np.broadcast_to(-an, org.shape)], 1).astype(np.float32)))
    t = r['t_hit'].numpy(); h = np.isfinite(t); f = np.where(h, r['primitive_ids'].numpy(), 0).astype(np.int64)
    skin = h & (cls_[f] == 0); A = ~skin  # aperture: the ray passes the body skin (cabin hit or nothing)
    A = A.reshape(U.shape); A[[0, -1], :] = False; A[:, [0, -1]] = False
    lab_, nlab = ndimage.label(A)
    # the aperture is the component nearest the rim centre (grid point of u=v=0)
    ci = (np.abs(gv).argmin(), np.abs(gu).argmin()); k = lab_[ci]
    if k == 0:
        cnt = np.bincount(lab_.ravel()); cnt[0] = 0; k = cnt.argmax()
    A = ndimage.binary_fill_holes(lab_ == k); A = ndimage.binary_opening(A, iterations=2); hole0 = A.copy()
    tt = t.reshape(U.shape); SK = skin.reshape(U.shape)
    skin_w = HS - tt  # skin hit height along an (relative to c)
    q2 = lambda a_, b_: np.stack([np.ones_like(a_), a_, b_, a_ * a_, a_ * b_, b_ * b_], 1)  # quadratic: glass is a gentle curve
    overhang_share = [0.0]; hid_pts = [0]; INSET0 = INSET; tilt = [None]; tilt_k = [0.0]; no_pivot = [False]
    def frame_fit(A, drop=None):
        # frame inner edge: skin hits in a ring just outside the aperture (husk10: minus ring cells over a free lip, `drop`)
        ring = ndimage.binary_dilation(A, iterations=int(RING / GRID)) & ~A & SK
        if drop is not None and (ring & ~drop).sum() >= 50: ring &= ~drop
        rp = (org.reshape(*U.shape, 3) - an * tt[..., None])[ring]
        Xr = rp - c; ur, vr, wr = Xr @ au, Xr @ av, Xr @ an
        sc_ = max(np.abs(ur).max(), np.abs(vr).max())
        Am = q2(ur / sc_, vr / sc_)
        def trimmed(keep0, cols=6):
            keep = keep0.copy()
            for _ in range(5):  # trimmed fit: ring hits on a mirror sail, cowl, pillar trim or a recessed panel are not the frame edge
                coef = np.zeros(6); coef[:cols] = np.linalg.lstsq(Am[keep][:, :cols], wr[keep], rcond=None)[0]; res_ = np.abs(Am @ coef - wr)
                mad = np.median(res_[keep]); keep = keep0 & (res_ <= max(3.0 / MM, 2.5 * mad))
            return coef, keep
        # husk10, item 1: overhangs. The rim loop (where outside skin meets cabin) is the frame all round. Where a rim point
        # is visible from outside along the opening normal the frame is flush and the skin ring hits there are the frame
        # edge (as before). Where a skin surface hides it, the side is an overhang (a spoiler over the rear glass): the skin
        # ring there is the lip's tip, not where the glass sits, so those ring hits are dropped and the hidden rim points
        # themselves (the header under the lip) are the frame points. Nothing is measured against a threshold of this car.
        Xp = pts - c; pu_, pv_, pw_ = Xp @ au, Xp @ av, Xp @ an; R0 = HS
        o_ = pts + an * (R0 - pw_)[:, None]
        rh = full.cast_rays(o3d.core.Tensor(np.concatenate([o_, np.broadcast_to(-an, o_.shape)], 1).astype(np.float32)))
        th_ = rh['t_hit'].numpy(); fh_ = np.where(np.isfinite(th_), rh['primitive_ids'].numpy(), 0).astype(np.int64)
        hidden = np.isfinite(th_) & (th_ < (R0 - pw_) - 3.0 / MM) & (cls_[fh_] == 0)
        from scipy.spatial import cKDTree as _KD
        near_hidden = hidden[_KD(np.c_[pu_, pv_]).query(np.c_[ur, vr])[1]]
        overhang_share[0] = float(hidden.mean()); hid_pts[0] = int(hidden.sum())
        tilt[0] = None
        if hidden.sum() >= 10:
            # lip underside under each lip ring hit: continue the ray past the skin top; it leaves the lip through its
            # underside (a surface facing away from the ray)
            lr = ring_idx = np.nonzero(near_hidden)[0]
            o2 = rp[lr] - an * (0.3 / MM); r2 = full.cast_rays(o3d.core.Tensor(np.concatenate([o2, np.broadcast_to(-an, o2.shape)], 1).astype(np.float32)))
            t2 = r2['t_hit'].numpy(); f2 = np.where(np.isfinite(t2), r2['primitive_ids'].numpy(), 0).astype(np.int64)
            ok_ = np.isfinite(t2) & (FN[f2] @ (-an) > 0)
            # ...and below the underside is open air for at least 12 mm (a free lip, not the body)
            o3_ = o2 - an * (np.where(np.isfinite(t2), t2, 0) + 0.3 / MM)[:, None]
            t3 = full.cast_rays(o3d.core.Tensor(np.concatenate([o3_, np.broadcast_to(-an, o3_.shape)], 1).astype(np.float32)))['t_hit'].numpy()
            ok_ &= ~(t3 * MM < 12.0)
            if ok_.sum() >= 10:
                d_ = np.array([pu_[hidden].mean(), pv_[hidden].mean()]) - np.array([ur.mean(), vr.mean()]); d_ /= np.linalg.norm(d_)
                tilt[0] = (d_, ur[lr][ok_], vr[lr][ok_], wr[lr][ok_] - t2[ok_] - 0.3 / MM)
        coef, keep = trimmed(np.ones(len(wr), bool))
        return ring, sc_, coef, float(np.sqrt(((Am @ coef - wr)[keep] ** 2).mean()) * MM), float(keep.mean())
    # Openings partly closed by a recessed surface (a dark panel 15-30 mm inside the frame, classed outside because it lies
    # within the classifier's 30 mm tolerance) are one opening with the hole. The envelope hugs every convex skin and spans
    # each opening like glass, so a skin hit more than RECESS_MM inside the envelope (trilinear depth) is under the span;
    # such hits that touch the hole join the aperture. The envelope does not curve away from the roof or a bumper the way
    # an extrapolated frame fit does, so the growth stops at the frame.
    hp = org - an * np.where(h, t, 0)[:, None]
    ijk = ((hp - env['lo']) / env['vox']).T
    hd = ndimage.map_coordinates(env['depth'].astype(np.float32), ijk, order=1, mode='nearest').reshape(U.shape)
    # ...and is painted as glass: dark (sRGB luma < GLASS_LUMA) in the source texture. Depth alone floods into concave
    # paint (tailgate, door bottoms); colour alone floods into black pillars and trim, which lie on the envelope.
    pid = np.where(h, r['primitive_ids'].numpy(), 0).astype(np.int64); bu = r['primitive_uvs'].numpy()
    uvh = UVs[IDX[pid, 0]] * (1 - bu[:, :1] - bu[:, 1:2]) + UVs[IDX[pid, 1]] * bu[:, :1] + UVs[IDX[pid, 2]] * bu[:, 1:2]
    px = np.clip((np.mod(uvh[:, 0], 1) * TW).astype(int), 0, TW - 1); py = np.clip((np.mod(uvh[:, 1], 1) * TH).astype(int), 0, TH - 1)
    luma = (IMG[py, px].astype(np.float32) @ np.array([0.2126, 0.7152, 0.0722])).reshape(U.shape)
    rec = SK & (hd > RECESS_MM) & (luma < GLASS_LUMA)
    # Only glass enclosed by the frame: open the recess mask by OPEN_MM (cuts seams and thin channels along trim), keep its
    # pieces that touch the hole and stay clear of the ray grid's border (a piece reaching the border runs out under the
    # cowl, a pillar or the body: it is not enclosed by this opening's frame).
    rec_o = ndimage.binary_opening(rec, iterations=max(1, int(OPEN_MM / MM / GRID)))
    lab3, n3 = ndimage.label(rec_o); touch = np.unique(lab3[ndimage.binary_dilation(A, iterations=3) & rec_o])
    edge = np.unique(np.r_[lab3[0], lab3[-1], lab3[:, 0], lab3[:, -1]])
    keep_ = [k_ for k_ in touch if k_ and k_ not in edge]
    if not GROW: keep_ = []  # growth off by default: three forms of it flooded or dropped the closed parts (husk8 report)
    A2 = ndimage.binary_fill_holes(A | np.isin(lab3, keep_)); A2 = ndimage.binary_opening(A2, iterations=2) | A
    border_touch = bool(A2[[0, -1], :].any() or A2[:, [0, -1]].any())
    grown = int(A2.sum() - A.sum()); covered_faces.append(np.unique(pid[((A2 & ~A).ravel()) & skin])); A = A2
    # husk10, item 1: the pane continues under an overhang. A cell outside the aperture is under a free lip when the skin
    # covers it from outside and stands more than LIP_GAP (2x the inset) above the pane surface there (at a flush frame the
    # skin sits one inset above the pane). The pane floods from the aperture over such cells, along its own fitted surface,
    # until the surface meets the body (an edge ray between neighbouring cells hits any source triangle) or the skin comes
    # back down to the frame. Ring cells over the flooded lip are not frame edges: the fit is redone without them (2 rounds).
    LIP_GAP = 2 * INSET; drop = None; SKb = SK
    P3g = org.reshape(*U.shape, 3) - an * HS  # grid on the plane through c (w = 0)
    def flood(surf):
        wp = surf(U.ravel(), V.ravel()).reshape(U.shape); P3 = P3g + an * wp[..., None]
        gap = np.where(SKb, skin_w - wp, -1e9); lip = SKb & (gap > LIP_GAP)
        # ...and the pane point is in air, not inside the body's shell: a ray from it outward first meets a surface that
        # faces it (the underside of the overhang). Inside a hollow door the first surface is the skin's back face.
        li = np.nonzero(lip.ravel())[0]
        if len(li):
            o_ = P3.reshape(-1, 3)[li] + an * (0.5 / MM)
            rh = full.cast_rays(o3d.core.Tensor(np.concatenate([o_, np.broadcast_to(an, o_.shape)], 1).astype(np.float32)))
            th_ = rh['t_hit'].numpy(); pf = np.where(np.isfinite(th_), rh['primitive_ids'].numpy(), 0).astype(np.int64)
            air = np.isfinite(th_) & (FN[pf] @ an < 0); l2 = lip.ravel().copy(); l2[li] = air; lip = l2.reshape(lip.shape)
        free = []
        for a_, b_ in ((P3[:, :-1], P3[:, 1:]), (P3[:-1, :], P3[1:, :])):
            d_ = (b_ - a_).reshape(-1, 3); L_ = np.linalg.norm(d_, axis=1)
            rr = full.cast_rays(o3d.core.Tensor(np.concatenate([a_.reshape(-1, 3), d_ / L_[:, None]], 1).astype(np.float32)))['t_hit'].numpy()
            free.append((rr > L_).reshape(a_.shape[:2]))
        node = A | lip; ny, nx = U.shape; idx_ = np.arange(ny * nx).reshape(ny, nx)
        eh = free[0] & node[:, :-1] & node[:, 1:]; ev = free[1] & node[:-1, :] & node[1:, :]
        from scipy.sparse import coo_matrix
        from scipy.sparse.csgraph import connected_components
        r_ = np.r_[idx_[:, :-1][eh], idx_[:-1, :][ev]]; c__ = np.r_[idx_[:, 1:][eh], idx_[1:, :][ev]]
        g_ = coo_matrix((np.ones(len(r_)), (r_, c__)), shape=(ny * nx, ny * nx))
        _, comp = connected_components(g_, directed=False); comp = comp.reshape(ny, nx)
        cA = np.unique(comp[A]); F = np.isin(comp, cA) & node
        return F & ~A, wp, lip
    no_pivot[0] = False
    for it in range(6):
        if it == 3:
            # a glass that must turn more than 5 deg to clear the overhang is under body, not a lip: redo without a pivot
            if tilt_k[0] <= np.tan(np.radians(5.0)): break
            no_pivot[0] = True; drop = None
        ring, sc_, coef, fit_rms, ring_kept = frame_fit(A, drop)
        surf = (lambda sc0, co0: (lambda uu, vv: q2(uu / sc0, vv / sc0) @ co0 - INSET))(sc_, coef)
        # husk10, item 1: pivot about the flush edge opposite the overhang until the surface passes one inset under the
        # lip's underside (90th percentile over the lip ring), so the pane can run on under the lip to the header
        if tilt[0] is not None:
            d_, uL, vL, wL = tilt[0]; sA = (U[A] * d_[0] + V[A] * d_[1]).min(); sL = uL * d_[0] + vL * d_[1] - sA
            far = sL > 0.5 * sL.max()   # the lip side, away from the pivot
            need = (surf(uL, vL) - (wL - INSET))[far] / sL[far]; k_t = float(max(0.0, np.percentile(need, 90))) if far.sum() >= 5 else 0.0
            if no_pivot[0]: k_t = 0.0
            tilt_k[0] = k_t; base_ = surf
            surf = (lambda b0, k0, dd, s0: (lambda uu, vv: b0(uu, vv) - k0 * np.maximum(uu * dd[0] + vv * dd[1] - s0, 0)))(base_, k_t, d_, sA)
        under, wpane, lipc = flood(surf)
        if it % 3 < 2: drop = ndimage.binary_dilation(under, iterations=2)
    ring_dropped = int((ndimage.binary_dilation(A, iterations=int(RING / GRID)) & ~A & SK & drop).sum())
    # pane region: aperture grown by the margin, clipped where the pane would sit in front of the skin, plus the lip flood
    R_ = ndimage.binary_dilation(A, iterations=int(EXT / GRID))
    front = skin.reshape(U.shape) & (skin_w < wpane + 1.0 / MM)  # skin lies behind (or within 1 mm of) the pane -> pane would show
    R_ &= ~(front & ~A); R_ |= under; R_ = ndimage.binary_fill_holes(R_)
    lab2, _ = ndimage.label(R_); R_ = lab2 == lab2[ci] if lab2[ci] else R_
    # husk10, item 3: the outline is the 0.5 level of the region smoothed over SMOOTH_MM, sampled where it crosses grid edges
    # (sub-cell, so no stair), thinned to half a step; interior nodes every step at least half a step inside; Delaunay in
    # (u, v), triangles kept by centroid. husk8 moved the stair outline's vertices instead, which folded triangles over
    # (every pane had flipped facets along its edge: the white sawtooth).
    G_ = max(1, int(round(STEP_MM / MM / GRID))); Ms = ndimage.gaussian_filter(R_.astype(np.float32), float(os.environ.get('PANE_SMOOTH_MM', '6')) / MM / GRID)
    bp = []
    for ax_ in (0, 1):
        m0 = Ms if ax_ == 0 else Ms.T; a_, b_ = m0[:, :-1], m0[:, 1:]; cr = (a_ - 0.5) * (b_ - 0.5) < 0; r_, k_ = np.nonzero(cr)
        f_ = (0.5 - a_[cr]) / (b_[cr] - a_[cr]); x_ = k_ + f_
        bp.append(np.stack([r_, x_], 1) if ax_ == 0 else np.stack([x_, r_], 1))
    bp = np.concatenate(bp)  # (row, col) float
    q_ = np.floor(bp / (G_ / 2)).astype(np.int64); _, first = np.unique(q_[:, 0] * 100000 + q_[:, 1], return_index=True); bp = bp[first]
    inside = Ms > 0.5; dist_ = ndimage.distance_transform_edt(inside)
    rr_, cc_ = np.mgrid[0:U.shape[0]:G_, 0:U.shape[1]:G_]; ok = dist_[rr_, cc_] > G_ / 2
    ip = np.stack([rr_[ok], cc_[ok]], 1).astype(float); allp = np.concatenate([ip, bp])
    from scipy.spatial import Delaunay
    tri = Delaunay(allp[:, ::-1]).simplices; cen_ = allp[tri].mean(1)
    tri = tri[ndimage.map_coordinates(Ms, [cen_[:, 0], cen_[:, 1]], order=1) > 0.5]
    used = np.unique(tri); remap = -np.ones(len(allp), np.int64); remap[used] = np.arange(len(used)); allp = allp[used]; tri = remap[tri]
    vv = gv[0] + allp[:, 0] * GRID; uu = gu[0] + allp[:, 1] * GRID
    ww = surf(uu, vv); V3 = c + uu[:, None] * au + vv[:, None] * av + ww[:, None] * an
    # husk10, item 4: exact normals of the fitted quadratic at every vertex
    hh = 0.5 / MM; dwu = (surf(uu + hh, vv) - surf(uu - hh, vv)) / (2 * hh); dwv = (surf(uu, vv + hh) - surf(uu, vv - hh)) / (2 * hh)  # quadratic (+ pivot plane)
    N3 = an[None] - dwu[:, None] * au[None] - dwv[:, None] * av[None]; N3 /= np.linalg.norm(N3, axis=1, keepdims=True)
    fn = np.cross(V3[tri[:, 1]] - V3[tri[:, 0]], V3[tri[:, 2]] - V3[tri[:, 0]]).mean(0)
    if np.dot(fn, an) < 0: tri = tri[:, ::-1]
    # cabin in front of the pane inside the aperture (e.g. the dash top behind the windscreen base)
    cab_front = A & h.reshape(U.shape) & ~skin.reshape(U.shape) & (skin_w > wpane)
    area = 0.5 * np.linalg.norm(np.cross(V3[tri[:, 1]] - V3[tri[:, 0]], V3[tri[:, 2]] - V3[tri[:, 0]]), axis=1).sum() * MM * MM / 1e6
    cen = (c - C) * MM
    # the opening's own aperture for the glass stage (#1002): its frame, grid, aperture mask (A), pane region (R_) and rim loop
    ap_ = {'c': c, 'au': au, 'av': av, 'an': an, 'gu0': gu[0], 'gv0': gv[0], 'grid': GRID, 'A': A, 'R': R_, 'rim': pts, 'wpane': wpane.astype(np.float32)}
    if DBG:
        from PIL import Image
        im = np.zeros(U.shape + (3,), np.uint8); im[SK] = 90; im[rec & ~A] = [0, 0, 160]; np.save(f'{DBG}/hd-{L}.npy', hd); im[A] = [220, 60, 40]; im[hole0] = [255, 200, 0]; im[ring] = [0, 255, 0]
        Image.fromarray(im[::-1]).save(f'{DBG}/ap-{L}.png')
    panes.append({'loop': int(L), 'centre_mm': np.round(cen).tolist(), 'normal': np.round(an, 3).tolist(), 'rim_points': int(len(pts)),
                  'aperture_m2': round(float(A.sum() * (GRID * MM) ** 2 / 1e6), 3), 'hole_m2': round(float(hole0.sum() * (GRID * MM) ** 2 / 1e6), 3), 'recessed_added_m2': round(float(grown * (GRID * MM) ** 2 / 1e6), 3), 'recess_pieces_kept': len(keep_), 'recess_pieces_at_border_dropped': int(len([k_ for k_ in touch if k_ and k_ in edge])), 'aperture_touches_grid_border': border_touch, 'area_m2': round(float(area), 3),
                  'frame_ring_points': int(ring.sum()), 'frame_fit_rms_mm': round(fit_rms, 2), 'frame_ring_kept': round(ring_kept, 2), 'inset_mm': round(INSET * MM, 1), 'margin_mm': round(EXT * MM, 1),
                  'margin_clipped_cells': int((ndimage.binary_dilation(A, iterations=int(EXT / GRID)) & front & ~A).sum()),
                  'cabin_in_front_of_pane_cm2': round(float(cab_front.sum() * (GRID * MM) ** 2 / 100), 1),
                  '_V': V3, '_T': tri, '_N': N3, '_ap': ap_, 'lip_cells_flooded': int(under.sum()), 'lip_m2': round(float(under.sum() * (GRID * MM) ** 2 / 1e6), 3), 'ring_cells_dropped_as_lip': ring_dropped, 'rim_hidden_share': round(overhang_share[0], 3), 'rim_hidden_points': hid_pts[0], 'pivot_mm_per_m': round(tilt_k[0] * 1000, 1), 'lip_underside_points': int(len(tilt[0][1])) if tilt[0] is not None else 0})
for L, pts, dep in cands:
    if L < 100000: process(L, pts, dep); continue
    try: process(L, pts, dep)
    except Exception as e: dropped.append({'loop': int(L), 'reason': f'{type(e).__name__}: {e}'[:200]})
for p in panes: p['candidate'] = p['loop'] >= 100000
# names: the openings of the main cabin piece; each candidate gets its provisional name and its final one in glasspanes.py once the
# ones with no glass are dropped
panenames.assign([p for p in panes if not p['candidate']], front_sign)
for p in panes:
    if p['candidate']: p['name'] = f"pane_candidate_{p['loop']}"
aps = {}
for p in panes:
    arrays[p['name'] + '_V'] = p.pop('_V').astype(np.float32); arrays[p['name'] + '_T'] = p.pop('_T'); arrays[p['name'] + '_N'] = p.pop('_N').astype(np.float32)
    for k_, v_ in p.pop('_ap').items(): aps[p['name'] + '_' + k_] = np.asarray(v_)
np.savez(f'{out}/panes.npz', **arrays)
np.savez_compressed(f'{out}/apertures.npz', **aps)  # source units, as the faired mesh
# faces of the recessed glass-painted surface now behind a pane: the gate treats them as seen through glass (cabin side)
np.save(f'{out}/pane-covered-faces.npy', np.unique(np.concatenate(covered_faces)) if covered_faces else np.zeros(0, np.int64))
rep = {'openings_found': len([p for p in panes if not p['candidate']]), 'candidate_openings': len([p for p in panes if p['candidate']]), 'candidate_failed': dropped, 'front_sign': front_sign, 'panes': panes, 's': round(time.time() - t0, 1)}
json.dump(rep, open(f'{out}/panes.json', 'w'), indent=1)
for p in panes: print(p['name'], p['aperture_m2'], p['area_m2'], p['frame_fit_rms_mm'], p['margin_clipped_cells'], p['cabin_in_front_of_pane_cm2'])
print('s', rep['s'])
