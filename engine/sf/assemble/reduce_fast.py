# The fast `reduce` node (#1002): split the faired source by labels.npy and reduce each part to the game's budgets, in one process
# plus two short Node calls (meshoptimizer, MikkTSpace). Writes what reduce.py (Blender) writes, so every later node is unchanged.
#   python -I -B reduce_fast.py <faired.glb> <labels.npy> <out dir>      (CAR_MM set; OUT_TRIS 60000, CAB_TRIS 8000; VW_NODE = node)
#   python -I -B reduce_fast.py --outside-only <faired.glb> <out dir>    the uncut route (#1002): the whole sealed body is the outside, no labels, no cabin
# outside = labels 0|2 -> 60K tris, 2K colour + 2K normal; cabin = labels 1|2 -> 8K tris, 1K colour. Route, as measured in the spike:
#   weld by position -> meshoptimizer simplifyWithUpdate (outside to 5x the budget, cabin to its budget) -> outside: open3d quadric to 60K,
#   then a least-squares fit to the high surface with borders locked -> xatlas -> ray-cast colour and normal transfer, normals in MikkTSpace.
# The normal map here is the high geometry's own, 8-bit: a stand-in that keeps the part drawable; the `normals` node (normalbake.py, #976)
# bakes the one the game draws, after pack, at 16 bits in the game's frame. The generator's own normal texture is not read (#976).
# See .agents/skills/meshoptimizer-xatlas-mikktspace for the settings and why.
import sys, os, json, struct, time, shutil, subprocess
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
import open3d as o3d
import xatlas
from PIL import Image
from scipy import ndimage, sparse
from scipy.sparse.linalg import spsolve, splu
import glbio

HERE = os.path.dirname(os.path.abspath(__file__))
OUTSIDE_ONLY = '--outside-only' in sys.argv
_args = [a for a in sys.argv[1:] if a != '--outside-only']
src, out = (_args[0], _args[1]) if OUTSIDE_ONLY else (_args[0], _args[2])
labp = None if OUTSIDE_ONLY else _args[1]
T = {}; t0 = time.time(); last = [t0]
def mark(k):
    now = time.time(); T[k] = round(now - last[0], 2); last[0] = now; print('PHASE', k, T[k], 'total', round(now - t0, 1), flush=True)
OUT_TRIS, CAB_TRIS = int(os.environ.get('OUT_TRIS', '60000')), int(os.environ.get('CAB_TRIS', '8000'))
PRE_FACTOR = 5                         # outside: meshoptimizer takes the source to PRE_FACTOR x the budget, the quadric finishes
CAGE, RAY = float(os.environ.get('CAGE', '0.003')), float(os.environ.get('RAY', '0.012'))   # source units, as reduce.py's bake
AGREE = 0.5                            # a ray hit counts when the high normal is within 60 degrees of the low normal
NSMOOTH, FEAT = 8, 0.8                 # vertex-normal diffusion rounds, and only over neighbours within acos(0.8) = 37 degrees
FIT_ITERS, FIT_LAM, FIT_MU, FIT_SAMPLES, FIT_CUT_MM = 3, 1e-3, 1e-3, 1_500_000, 4.0
LS_LAM, NMODE = 1e-3, os.environ.get('NMODE', 'ls' if OUTSIDE_ONLY else 'avg')   # the uncut route (#1002) fits its vertex normals; the two-mesh route keeps the barycentric mean
O = o3d.core.Tensor
tmp = f'{out}/reduce-tmp'; shutil.rmtree(tmp, ignore_errors=True); os.makedirs(tmp)
NODE = os.environ.get('VW_NODE') or shutil.which('node') or 'node'

def unit(v): return v / np.linalg.norm(v, axis=-1, keepdims=True).clip(1e-12)
def node(script, *args):
    r = subprocess.run([NODE, os.path.join(HERE, script), *args], capture_output=True, text=True, cwd=HERE)
    if r.returncode != 0: raise RuntimeError(f'{script} failed ({r.returncode}): {r.stderr.strip()[-600:]}')
    return r.stdout.strip()

# ---- load, split, weld ---------------------------------------------------------------------------------------------------
m = glbio.read(src, want_image=True)
pos, nrm, uv, idx, col = m['pos'], m['nrm'], m['uv'], m['idx'], m['img']
lab = np.zeros(len(idx), np.uint8) if OUTSIDE_ONLY else np.load(labp)
assert len(idx) == len(lab), f'face count {len(idx)} != labels {len(lab)}'
MM = float(os.environ['CAR_MM']) / float(np.ptp(pos, axis=0).max())   # mm per source unit, as reduce.py: the longest side is the car's length
mark('load')
_, first, wid = np.unique(np.round(pos / 1e-6).astype(np.int64), axis=0, return_index=True, return_inverse=True); wid = wid.ravel()   # remove_doubles at 1e-6
mark('weld')
parts = {}
for name, keep, budget, res, want_nrm in (('outside', (0, 2), OUT_TRIS, 2048, True), ('cabin', (1, 2), CAB_TRIS, 1024, False)):
    if OUTSIDE_ONLY and name == 'cabin': continue            # the uncut route has no cabin part
    I = idx[np.isin(lab, keep)]
    used, inv = np.unique(I.ravel(), return_inverse=True)            # the high part, source vertices (uv and normals kept for the transfer)
    hi = dict(pos=pos[used].astype(np.float32), nrm=nrm[used].astype(np.float32), uv=uv[used].astype(np.float32), idx=inv.reshape(-1, 3).astype(np.int64))
    wu, winv = np.unique(wid[I].ravel(), return_inverse=True)        # the welded high part, for the decimator
    wn = np.stack([np.bincount(winv, nrm[I.ravel(), j], len(wu)) for j in range(3)], 1); wn = unit(wn)
    pre = min(PRE_FACTOR * budget, len(I)) if name == 'outside' else budget
    pos[first[wu]].astype(np.float32).tofile(f'{tmp}/{name}_w_pos.f32'); winv.reshape(-1, 3).astype(np.uint32).tofile(f'{tmp}/{name}_w_idx.u32')
    wn.astype(np.float32).tofile(f'{tmp}/{name}_w_nrm.f32')
    parts[name] = dict(hi=hi, budget=budget, res=res, want_nrm=want_nrm, pre=int(pre), high_faces=len(I))
del m, pos, nrm, uv, idx, wid, first
mark('split')

# ---- decimate (meshoptimizer, Node) ---------------------------------------------------------------------------------------
node('reduce_dec.mjs', tmp, *[f'{k}:{p["pre"]}' for k, p in parts.items()]); mark('decimate-meshopt')
for k, p in parts.items():
    P = np.fromfile(f'{tmp}/{k}_dec_pos.f32', np.float32).reshape(-1, 3); I = np.fromfile(f'{tmp}/{k}_dec_idx.u32', np.uint32).reshape(-1, 3)
    u, inv = np.unique(I.ravel(), return_inverse=True); p['P'], p['I'] = P[u].astype(np.float32), inv.reshape(-1, 3).astype(np.int64)

# ---- outside: quadric to the budget (vertices at the quadric optimum), then the fit --------------------------------------------
p = parts['outside']
if len(p['I']) > p['budget']:
    mesh = o3d.geometry.TriangleMesh(o3d.utility.Vector3dVector(p['P'].astype(np.float64)), o3d.utility.Vector3iVector(p['I'].astype(np.int32)))
    mesh = mesh.simplify_quadric_decimation(p['budget'])
    P = np.asarray(mesh.vertices).astype(np.float32); I = np.asarray(mesh.triangles).astype(np.int64)
    u, inv = np.unique(I.ravel(), return_inverse=True); p['P'], p['I'] = P[u], inv.reshape(-1, 3)
mark('decimate-quadric')

def fit(P, I, hi):
    """Least squares on high-surface area samples: each vertex's offset, Laplacian-regularised, open-border vertices locked."""
    P = P.astype(np.float64); nv = len(P)
    hp, hix, hn = hi['pos'].astype(np.float64), hi['idx'], hi['nrm'].astype(np.float64)
    Tr = hp[hix]; area = 0.5 * np.linalg.norm(np.cross(Tr[:, 1] - Tr[:, 0], Tr[:, 2] - Tr[:, 0]), axis=1)
    rng = np.random.default_rng(11); pick = rng.choice(len(hix), FIT_SAMPLES, p=area / area.sum()); r = rng.random((FIT_SAMPLES, 2)); s = r.sum(1) > 1; r[s] = 1 - r[s]
    S = Tr[pick, 0] + r[:, :1] * (Tr[pick, 1] - Tr[pick, 0]) + r[:, 1:] * (Tr[pick, 2] - Tr[pick, 0])
    SN = unit(hn[hix[pick, 0]] * (1 - r.sum(1))[:, None] + hn[hix[pick, 1]] * r[:, :1] + hn[hix[pick, 2]] * r[:, 1:])
    E = np.sort(np.concatenate([I[:, [0, 1]], I[:, [1, 2]], I[:, [2, 0]]]), 1); u, c = np.unique(E, axis=0, return_counts=True)
    border = np.zeros(nv, bool); border[u[c == 1].ravel()] = True; free = ~border
    L = sparse.coo_matrix((np.ones(len(u)), (u[:, 0], u[:, 1])), shape=(nv, nv)); L = L + L.T; L = sparse.diags(np.asarray(L.sum(1)).ravel()) - L
    for it in range(FIT_ITERS):
        sc = o3d.t.geometry.RaycastingScene(); sc.add_triangles(O(P.astype(np.float32)), O(I.astype(np.uint32)))
        cp = sc.compute_closest_points(O(S.astype(np.float32))); f = cp['primitive_ids'].numpy().astype(np.int64); b = cp['primitive_uvs'].numpy().astype(np.float64)
        w = np.stack([1 - b[:, 0] - b[:, 1], b[:, 0], b[:, 1]], 1); q = (P[I[f]] * w[:, :, None]).sum(1)
        fn = unit(np.cross(P[I[f, 1]] - P[I[f, 0]], P[I[f, 2]] - P[I[f, 0]]))
        d = np.linalg.norm(S - q, axis=1) * MM; ok = (d < FIT_CUT_MM) & (np.abs((fn * SN).sum(1)) > 0.5)
        A = sparse.csr_matrix((w[ok].ravel(), (np.repeat(np.arange(ok.sum()), 3), I[f[ok]].ravel())), shape=(ok.sum(), nv))
        M = (A.T @ A + FIT_LAM * sparse.identity(nv) + FIT_MU * L).tocsr(); rhs = (A.T @ (S[ok] - q[ok]))[free]
        Mf = M[free][:, free].tocsc(); D = np.zeros_like(P); D[free] = np.stack([spsolve(Mf, rhs[:, k]) for k in range(3)], 1); P = P + D
        print(f'fit {it}: used {ok.mean():.3f} mean {d[ok].mean():.3f} mm p99 {np.percentile(d[ok], 99):.2f} mm', flush=True)
    return P.astype(np.float32)
p['P'] = fit(p['P'], p['I'], p['hi']); mark('fit')

# ---- unwrap (xatlas) -----------------------------------------------------------------------------------------------------------
for k, p in parts.items():
    atlas = xatlas.Atlas(); co = xatlas.ChartOptions(); po = xatlas.PackOptions(); po.resolution = p['res']; po.padding = 4 if p['res'] >= 2048 else 2
    atlas.add_mesh(np.ascontiguousarray(p['P']), p['I'].astype(np.uint32)); atlas.generate(co, po)
    vm, ind, luv = atlas[0]
    p['lp'], p['li'], p['luv'] = p['P'][vm].astype(np.float32), ind.astype(np.int64), luv.astype(np.float32)
    p['charts'] = int(atlas.chart_count)
    mark(f'{k}-unwrap')

# ---- transfer ------------------------------------------------------------------------------------------------------------------
def mikk(lp, ln, fl, li, tag):
    """Per-vertex MikkTSpace tangent and bitangent sign: corner results summed per vertex (Blender's import flips V, so the map is read in that frame)."""
    c = li.ravel(); pre = f'{tmp}/mk_{tag}'
    for k, a in (('pos', lp), ('nrm', ln), ('uv', fl)): np.ascontiguousarray(a[c], np.float32).tofile(f'{pre}_{k}.f32')
    node('reduce_mikk.mjs', pre); t = np.fromfile(f'{pre}_tan.f32', np.float32).reshape(-1, 4).astype(np.float64)
    vt = np.stack([np.bincount(c, t[:, j], len(lp)) for j in range(3)], 1); vs = np.bincount(c, t[:, 3], len(lp))
    return unit(vt), np.where(vs < 0, -1.0, 1.0)
def sample(img, uvs):   # bilinear, wrapping, as a texture lookup
    H, W = img.shape[:2]; x = (uvs[:, 0] % 1) * W - 0.5; y = (uvs[:, 1] % 1) * H - 0.5
    x0 = np.floor(x).astype(int); y0 = np.floor(y).astype(int); fx = (x - x0)[:, None]; fy = (y - y0)[:, None]
    g = lambda yy, xx: img[np.clip(yy, 0, H - 1), np.clip(xx, 0, W - 1)].astype(np.float32)
    return (g(y0, x0) * (1 - fx) + g(y0, x0 + 1) * fx) * (1 - fy) + (g(y0 + 1, x0) * (1 - fx) + g(y0 + 1, x0 + 1) * fx) * fy
def weld_ids(p64): _, w = np.unique(np.round(p64 * 2e6).astype(np.int64), axis=0, return_inverse=True); return w.ravel()

def vertex_normals(hs, hi, lp, li, sampled):
    """The low vertex normals. cabin: the high normal at each vertex's closest point. outside: the barycentric mean of the high normals at the closest
    points of a 28-point lattice on each adjacent face (same layer only), welded by position, then NSMOOTH rounds of 1-ring averaging over neighbours
    within acos(FEAT) of the vertex's own normal. Smoothing is what keeps a clear coat from drawing thin lines inside a triangle."""
    hn, hix = hi['nrm'], hi['idx']
    cp = hs.compute_closest_points(O(lp)); f = cp['primitive_ids'].numpy(); b = cp['primitive_uvs'].numpy()
    ln = unit((hn[hix[f]] * np.stack([1 - b[:, 0] - b[:, 1], b[:, 0], b[:, 1]], 1)[:, :, None]).sum(1)).astype(np.float64)
    if not sampled: return ln
    K = 6; p64 = lp.astype(np.float64); lat = np.array([(i, j) for i in range(K + 1) for j in range(K + 1 - i)], float) / K; L = len(lat)
    bw = np.c_[1 - lat.sum(1), lat]; fnn = unit(np.cross(p64[li[:, 1]] - p64[li[:, 0]], p64[li[:, 2]] - p64[li[:, 0]]))
    smp = (p64[li][:, None, :, :] * bw[None, :, :, None]).sum(2).reshape(-1, 3)
    cq = hs.compute_closest_points(O(smp.astype(np.float32))); ff = cq['primitive_ids'].numpy(); bq = cq['primitive_uvs'].numpy()
    wq = np.stack([1 - bq[:, 0] - bq[:, 1], bq[:, 0], bq[:, 1]], 1); hnq = unit((hn[hix[ff]] * wq[:, :, None]).sum(1).astype(np.float64))
    ok = ((hnq.reshape(len(li), -1, 3) * fnn[:, None, :]).sum(2) > AGREE).reshape(-1)
    acc = np.zeros((len(lp), 3))
    for k in range(3):
        wgt = (bw[None, :, k].repeat(len(li), 0).reshape(-1) * ok)[:, None] * hnq
        for j in range(3): acc[:, j] += np.bincount(np.repeat(li[:, k], L), wgt[:, j], len(lp))
    wid = weld_ids(p64); nw = wid.max() + 1; accw = np.stack([np.bincount(wid, acc[:, j], nw) for j in range(3)], 1); ln = unit(accw)[wid]
    if NMODE == 'ls':   # the vertex normals whose interpolation over each face best matches the high normals at the lattice points (least squares, welded vertices)
        nf = len(li); rows = np.repeat(np.arange(nf * L), 3); cols = np.stack([wid[li[:, k]] for k in range(3)], 1)            # [nf, 3]
        cols = np.repeat(cols, L, axis=0).reshape(-1); vals = np.stack([np.tile(bw[:, k], nf) for k in range(3)], 1).reshape(-1)
        vals = vals * np.repeat(ok.astype(np.float64), 3)
        A = sparse.csr_matrix((vals, (rows, cols)), shape=(nf * L, nw)); M = (A.T @ A).tocsc(); M = M + LS_LAM * sparse.identity(nw) * M.diagonal().mean()
        solve = splu(M.tocsc()); rhs = A.T @ hnq; X = np.stack([solve.solve(rhs[:, j]) for j in range(3)], 1); X = unit(np.where(np.linalg.norm(X, axis=1, keepdims=True) > 1e-9, X, accw))
        ln = X[wid]
    ed = wid[np.concatenate([li[:, [0, 1]], li[:, [1, 2]], li[:, [2, 0]]])]; ed = np.concatenate([ed, ed[:, ::-1]]); ed = np.unique(ed[ed[:, 0] != ed[:, 1]], axis=0)
    a = np.zeros((nw, 3)); a[wid] = ln
    for _ in range(NSMOOTH):
        wf = ((a[ed[:, 0]] * a[ed[:, 1]]).sum(1) > FEAT).astype(np.float64)
        s_ = np.stack([np.bincount(ed[:, 0], a[ed[:, 1], j] * wf, nw) for j in range(3)], 1); cw = np.bincount(ed[:, 0], wf, nw)[:, None]; a = unit(a + s_ / cw.clip(1))
    return a[wid]

def transfer(name, p):
    t_ = time.time(); res, want_nrm = p['res'], p['want_nrm']; hi, lp, li, luv = p['hi'], p['lp'], p['li'], p['luv']
    hp, hix, hn, huv = hi['pos'], hi['idx'], hi['nrm'], hi['uv']
    hs = o3d.t.geometry.RaycastingScene(); hs.add_triangles(O(hp), O(hix.astype(np.uint32)))
    ln = vertex_normals(hs, hi, lp, li, sampled=want_nrm); mark(f'{name}-normals')
    if want_nrm:
        fl = luv.astype(np.float64).copy(); fl[:, 1] = 1 - fl[:, 1]; lt, ls = mikk(lp, ln, fl, li, name); mark(f'{name}-mikktspace')
    # texel -> low triangle and barycentrics: the low UV triangles at z = 0, one ray per texel centre
    us = o3d.t.geometry.RaycastingScene(); us.add_triangles(O(np.c_[luv, np.zeros(len(luv), np.float32)]), O(li.astype(np.uint32)))
    ys, xs = np.mgrid[0:res, 0:res]; tc = np.c_[(xs.ravel() + .5) / res, (ys.ravel() + .5) / res]
    r = us.cast_rays(O(np.c_[tc, np.ones(len(tc)), np.zeros((len(tc), 2)), -np.ones(len(tc))].astype(np.float32)))
    fid = r['primitive_ids'].numpy(); inside = fid != us.INVALID_ID; fid = fid[inside].astype(np.int64); bb = r['primitive_uvs'].numpy()[inside]
    w = np.stack([1 - bb[:, 0] - bb[:, 1], bb[:, 0], bb[:, 1]], 1)[:, :, None]; tri = li[fid]
    X = (lp[tri] * w).sum(1); N = unit((ln[tri] * w).sum(1))
    if want_nrm: TT = (lt[tri] * w).sum(1); S = ls[tri[:, 0]]
    mark(f'{name}-raster')
    # the high surface under each texel: rays both ways from the low surface (out to CAGE, in to RAY), the nearest hit whose high normal agrees; closest point otherwise
    hnu = unit(hn.astype(np.float64))
    def cast(org, dirs, tmax, passes=4):
        n = len(org); T_ = np.full(n, np.inf); F_ = np.zeros(n, np.int64); B_ = np.zeros((n, 2), np.float32); act = np.arange(n); base = np.zeros(n); o = org.copy()
        for _ in range(passes):
            if not len(act): break
            r = hs.cast_rays(O(np.c_[o[act], dirs[act]].astype(np.float32))); th = r['t_hit'].numpy().astype(np.float64); pf = r['primitive_ids'].numpy().astype(np.int64); pb = r['primitive_uvs'].numpy()
            tt = base[act] + th; hit = np.isfinite(th) & (tt <= tmax)
            ww = np.c_[1 - pb[hit].sum(1), pb[hit]][:, :, None]; nn = (hnu[hix[pf[hit]]] * ww).sum(1)
            good = np.zeros(len(act), bool); good[np.nonzero(hit)[0]] = (nn * N[act[hit]]).sum(1) / np.linalg.norm(nn, axis=1).clip(1e-12) > AGREE
            g = act[good]; T_[g] = tt[good]; F_[g] = pf[good]; B_[g] = pb[good]
            again = hit & ~good; a2 = act[again]; step = th[again] + 1e-6; o[a2] = o[a2] + dirs[a2] * step[:, None]; base[a2] += step; act = a2
        return T_, F_, B_
    X64 = X.astype(np.float64); tO, fO, bO = cast(X64, N, CAGE); tI, fI, bI = cast(X64, -N, RAY)
    useI = tI <= tO; hf = np.where(useI, fI, fO); hb = np.where(useI[:, None], bI, bO); miss = ~np.isfinite(np.minimum(tI, tO))
    if miss.any():
        c2 = hs.compute_closest_points(O(X[miss].astype(np.float32))); hf[miss] = c2['primitive_ids'].numpy(); hb[miss] = c2['primitive_uvs'].numpy()
    hw = np.stack([1 - hb[:, 0] - hb[:, 1], hb[:, 0], hb[:, 1]], 1)[:, :, None]; ht = hix[hf]; Huv = (huv[ht] * hw).sum(1)
    mark(f'{name}-high-lookup')
    def fill(vals):   # the covered texels, then every empty texel from its nearest covered one (an 8 px extend margin, and the rest of the atlas too)
        img = np.zeros((res * res, vals.shape[1]), np.float32); m_ = np.zeros(res * res, bool); at = np.nonzero(inside)[0]; img[at] = vals; m_[at] = True
        img = img.reshape(res, res, -1); m_ = m_.reshape(res, res); _, (iy, ix) = ndimage.distance_transform_edt(~m_, return_indices=True); return img[iy, ix]
    def save(arr, fn): Image.fromarray(np.clip(arr + .5, 0, 255).astype(np.uint8)).save(f'{out}/{fn}', compress_level=1)
    # colour, box-prefiltered to the footprint of one output texel on the source texture (a power of two, as a mip level): a point read of an 8192 px
    # texture into a 2048 px one aliases, and a gap's dark line then wanders sideways by a source texel (#976: gap colour stray 0.74 mm on the source, 1.10 on the car)
    col = p['col']; e1 = huv[hix[:, 1]] - huv[hix[:, 0]]; e2 = huv[hix[:, 2]] - huv[hix[:, 0]]
    uv_area = 0.5 * np.abs(e1[:, 0] * e2[:, 1] - e1[:, 1] * e2[:, 0]).astype(np.float64).sum()
    foot = np.sqrt(col.shape[0] * col.shape[1] * uv_area / max(int(inside.sum()), 1))
    k = min(2 ** int(np.floor(np.log2(max(foot, 1.0)))), max(1, min(col.shape[0], col.shape[1])))
    if k > 1:
        # Box-filter in linear light (matching husk-pack.mjs) so high-contrast markings and gap edges are not darkened by sRGB averaging.
        Hc, Wc = col.shape[:2]
        u = np.arange(256, dtype=np.float32) / 255.0
        s2l = np.where(u <= 0.04045, u / 12.92, ((u + 0.055) / 1.055) ** 2.4).astype(np.float32)
        lin = s2l[np.clip(col, 0, 255).astype(np.uint8)]
        if Hc % k == 0 and Wc % k == 0:
            lin = lin.reshape(Hc // k, k, Wc // k, k, -1).mean((1, 3))
        else:
            nw, nh = max(1, round(Wc / k)), max(1, round(Hc / k))
            lin = np.stack([np.asarray(Image.fromarray(lin[..., c], mode='F').resize((nw, nh), Image.Resampling.BOX), dtype=np.float32) for c in range(lin.shape[2])], axis=-1)
        lin = np.clip(lin, 0.0, 1.0)
        col = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * (lin ** (1.0 / 2.4)) - 0.055) * 255.0
    save(fill(sample(col, Huv)), f'{name}-base.png'); imgs = {'base': f'{out}/{name}-base.png'}; mark(f'{name}-colour')
    p['colour_prefilter'] = k
    if want_nrm:
        Hn = unit((hn[ht] * hw).sum(1).astype(np.float64))
        def to_low(v):   # a world normal in the low part's tangent frame (+Y up, GL), 0..255
            Tn = unit(TT - N * (TT * N).sum(1, keepdims=True)); Bn = np.cross(N, Tn) * S[:, None]
            return (np.c_[(v * Tn).sum(1), (v * Bn).sum(1), (v * N).sum(1)] * 0.5 + 0.5) * 255
        save(fill(to_low(Hn)), f'{name}-normal.png'); imgs['normal'] = f'{out}/{name}-normal.png'; mark(f'{name}-normal')
    write_glb(name, lp, ln, luv, li, imgs)
    mark(f'{name}-export'); return dict(miss=float(miss.mean()), texels=int(inside.sum()))

def write_glb(name, lp, ln, luv, li, imgs):
    """POSITION, NORMAL, TEXCOORD_0, one material named for the part (metallic 0, roughness .35 outside / .6 cabin, double sided): reduce.py's form."""
    bins, views, accs = [], [], []
    def add(a, comp, typ, target=None, mm=False):
        a = np.ascontiguousarray(a); off = sum(len(x) for x in bins); bins.append(a.tobytes() + b'\0' * ((-a.nbytes) % 4))
        views.append(dict(buffer=0, byteOffset=off, byteLength=a.nbytes, **({'target': target} if target else {})))
        acc = dict(bufferView=len(views) - 1, componentType=comp, count=len(a), type=typ)
        if mm: acc['min'] = a.min(0).tolist(); acc['max'] = a.max(0).tolist()
        accs.append(acc); return len(accs) - 1
    ap = add(lp.astype(np.float32), 5126, 'VEC3', 34962, True); an = add(ln.astype(np.float32), 5126, 'VEC3', 34962); au = add(luv.astype(np.float32), 5126, 'VEC2', 34962)
    ai = add(li.astype(np.uint32).ravel(), 5125, 'SCALAR', 34963)
    images, texs = [], []
    for k in ('normal', 'base'):
        if k in imgs:
            d = np.frombuffer(open(imgs[k], 'rb').read(), np.uint8); off = sum(len(x) for x in bins); bins.append(d.tobytes() + b'\0' * ((-len(d)) % 4))
            views.append(dict(buffer=0, byteOffset=off, byteLength=len(d))); images.append(dict(bufferView=len(views) - 1, mimeType='image/png', name=f'{name}_{k}'))
            texs.append(dict(source=len(images) - 1))
    mat = dict(name=name, doubleSided=True, pbrMetallicRoughness=dict(baseColorTexture=dict(index=len(texs) - 1), metallicFactor=0, roughnessFactor=0.35 if name == 'outside' else 0.6))
    if 'normal' in imgs: mat['normalTexture'] = dict(index=0)
    B = b''.join(bins)
    J = dict(asset=dict(version='2.0', generator='car-assembler reduce_fast'), scene=0, scenes=[dict(nodes=[0])], nodes=[dict(name=name, mesh=0)],
             meshes=[dict(name=name, primitives=[dict(attributes=dict(POSITION=ap, NORMAL=an, TEXCOORD_0=au), indices=ai, material=0)])],
             materials=[mat], textures=texs, images=images, accessors=accs, bufferViews=views, buffers=[dict(byteLength=len(B))])
    js = json.dumps(J, separators=(',', ':')).encode(); js += b' ' * ((-len(js)) % 4)
    with open(f'{out}/{name}.glb', 'wb') as fh:
        fh.write(struct.pack('<III', 0x46546C67, 2, 12 + 8 + len(js) + 8 + len(B))); fh.write(struct.pack('<II', len(js), 0x4E4F534A)); fh.write(js); fh.write(struct.pack('<II', len(B), 0x004E4942)); fh.write(B)

rep = {'route': 'fast', 'mm_per_unit': MM, 'parts': {}}
parts['outside']['col'] = col
if 'cabin' in parts: parts['cabin']['col'] = col
for k, p in parts.items():
    r = transfer(k, p)
    rep['parts'][k] = {'high_faces': p['high_faces'], 'tris': len(p['li']), 'texture_px': p['res'], 'normal_map': p['want_nrm'], 'charts': p['charts'], 'colour_prefilter': p.get('colour_prefilter'), **r}
shutil.rmtree(tmp, ignore_errors=True)
rep['phases_s'] = T; rep['total_s'] = round(time.time() - t0, 1)
json.dump(rep, open(f'{out}/reduce.json', 'w'), indent=1); print('TOTAL', rep['total_s'])
