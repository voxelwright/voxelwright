# Fast car reduction (#1002). The two-mesh route takes a face label file.
#   python -I -B reduce_fast.py <faired.glb> <labels.npy> <out dir>
#   python -I -B reduce_fast.py --outside-only [--atlas panels|xatlas] [--tiles] <faired.glb> <out dir>
# CAR_MM sets the length. OUT_TRIS and CAB_TRIS default to 60K and 8K.
# Both routes weld, simplify with meshoptimizer, finish the outside with
# Open3D quadrics, fit with locked borders, unwrap, then ray-cast colour.
# --tiles enables spatially parallel pre-reduction and stratified fitting.
# Only the split route needs an intermediate MikkTSpace bake. The uncut
# route lets normalbake.py bake directly at 16 bits in the game's frame.
import argparse
from concurrent.futures import ThreadPoolExecutor
import sys, os, json, struct, time, shutil, subprocess
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
import open3d as o3d
from PIL import Image
from scipy import ndimage, sparse
from scipy.sparse.linalg import splu
import glbio

HERE = os.path.dirname(os.path.abspath(__file__))
parser = argparse.ArgumentParser()
parser.add_argument('--outside-only', action='store_true')
parser.add_argument('--join-normals', help=argparse.SUPPRESS)
parser.add_argument('--atlas', choices=['panels', 'xatlas'], default='xatlas',
                    help='UV layout for uncut bodies (default xatlas)')
parser.add_argument('--tiles', action='store_true',
                    help='parallel simplification and stratified fitting for uncut bodies')
parser.add_argument('src')
parser.add_argument('labp', nargs='?')
parser.add_argument('out')
args = parser.parse_args()
src, labp, out, OUTSIDE_ONLY = args.src, args.labp, os.path.abspath(args.out), args.outside_only
if OUTSIDE_ONLY != (labp is None) or (not OUTSIDE_ONLY and (args.atlas == 'panels' or args.tiles)):
    parser.error('provide labels for the two-mesh route. --tiles and --atlas panels need --outside-only')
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
    if r.returncode != 0: raise RuntimeError(f'{script} failed ({r.returncode}): {r.stderr.strip()[:600]}')
    return r.stdout.strip()

# ---- load, split, weld ---------------------------------------------------------------------------------------------------
image_pool = ThreadPoolExecutor(1)
m = glbio.read(src, want_image=True, compact=args.tiles, image_pool=image_pool)
single_local = m['single_local']
pos, nrm, uv, idx, col = m['pos'], m['nrm'], m['uv'], m['idx'], m['img']
lab = np.zeros(len(idx), np.uint8) if OUTSIDE_ONLY else np.load(labp)
assert len(idx) == len(lab), f'face count {len(idx)} != labels {len(lab)}'
MM = float(os.environ['CAR_MM']) / float((pos.max(0).astype(np.float64) - pos.min(0)).max())   # longest side in source units
mark('load')
if not args.tiles:
    _, first, wid = np.unique(np.round(pos / 1e-6).astype(np.int64), axis=0, return_index=True, return_inverse=True); wid = wid.ravel()   # remove_doubles at 1e-6
    mark('weld')
parts = {}
for name, keep, budget, res, want_nrm in (('outside', (0, 2), OUT_TRIS, 2048, True), ('cabin', (1, 2), CAB_TRIS, 1024, False)):
    if OUTSIDE_ONLY and name == 'cabin': continue            # the uncut route has no cabin part
    if args.tiles:
        # All source faces survive the uncut split. Keep their original UVs
        # and indices. Only Node's private copy goes through the weld.
        hi = dict(pos=pos, nrm=nrm, uv=uv, idx=idx)
        for key, suffix in [('pos', 'pos.f32'), ('idx', 'idx.u32'), ('nrm', 'nrm.f32')]:
            hi[key].tofile(f'{tmp}/{name}_w_{suffix}')
        parts[name] = dict(hi=hi, budget=budget, res=res, want_nrm=True, pre=min(3 * budget, len(idx)), high_faces=len(idx))
        continue
    I = idx[np.isin(lab, keep)]
    used, inv = np.unique(I.ravel(), return_inverse=True)            # the high part, source vertices (uv and normals kept for the transfer)
    hi = dict(pos=pos[used].astype(np.float32), nrm=nrm[used].astype(np.float32), uv=uv[used].astype(np.float32), idx=inv.reshape(-1, 3).astype(np.int64))
    wu, winv = np.unique(wid[I].ravel(), return_inverse=True)        # the welded high part, for the decimator
    wn = np.stack([np.bincount(winv, nrm[I.ravel(), j], len(wu)) for j in range(3)], 1); wn = unit(wn)
    pre = min(PRE_FACTOR * budget, len(I)) if name == 'outside' else budget
    pos[first[wu]].astype(np.float32).tofile(f'{tmp}/{name}_w_pos.f32'); winv.reshape(-1, 3).astype(np.uint32).tofile(f'{tmp}/{name}_w_idx.u32')
    wn.astype(np.float32).tofile(f'{tmp}/{name}_w_nrm.f32')
    parts[name] = dict(hi=hi, budget=budget, res=res, want_nrm=want_nrm, pre=int(pre), high_faces=len(I))
del m, pos, nrm, uv, idx
if not args.tiles: del wid, first
mark('split')

def surface_samples(hi):
    hp, hix, hn = hi['pos'], hi['idx'], hi['nrm']
    if not args.tiles: hp, hn = hp.astype(np.float64), hn.astype(np.float64)
    Tr = hp[hix]; area = 0.5 * np.linalg.norm(np.cross(Tr[:, 1] - Tr[:, 0], Tr[:, 2] - Tr[:, 0]), axis=1)
    rng = np.random.default_rng(11)
    if args.tiles:
        # Stratify by area so a smaller sample still covers the whole surface.
        count = 900_000
        cdf = np.cumsum(area, dtype=np.float64)
        pick = np.searchsorted(cdf, (np.arange(count) + rng.random(count)) * (cdf[-1] / count))
    else:
        count = FIT_SAMPLES
        pick = rng.choice(len(hix), count, p=area / area.sum())
    r = rng.random((count, 2)); s = r.sum(1) > 1; r[s] = 1 - r[s]
    S = Tr[pick, 0] + r[:, :1] * (Tr[pick, 1] - Tr[pick, 0]) + r[:, 1:] * (Tr[pick, 2] - Tr[pick, 0])
    SN = unit(hn[hix[pick, 0]] * (1 - r.sum(1))[:, None] + hn[hix[pick, 1]] * r[:, :1] + hn[hix[pick, 2]] * r[:, 1:])
    return S, SN

def prepare_source(hi):
    hs = o3d.t.geometry.RaycastingScene()
    hs.add_triangles(O(hi['pos']), O(hi['idx'].astype(np.uint32, copy=False)))
    # Open3D commits the acceleration structure lazily on the first query.
    hs.compute_closest_points(O(hi['pos'][:1]))
    return hs

# ---- decimate (meshoptimizer, Node) ---------------------------------------------------------------------------------------
with ThreadPoolExecutor(2) as pool:
    # Build the high-surface acceleration structure and draw fit samples
    # while Node simplifies. In tiled mode Node also owns the weld.
    samples = pool.submit(surface_samples, parts['outside']['hi'])
    source = pool.submit(prepare_source, parts['outside']['hi'])
    node('reduce_dec.mjs', tmp, *[f'{k}:{p["pre"]}' + (":tiles" if args.tiles else "") for k, p in parts.items()])
mark('weld-meshopt-and-prepare' if args.tiles else 'meshopt-and-prepare')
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

def fit(P, I, S, SN):
    """Least squares on high-surface area samples: each vertex's offset, Laplacian-regularised, open-border vertices locked."""
    P = P.astype(np.float64); nv = len(P)
    E = np.sort(np.concatenate([I[:, [0, 1]], I[:, [1, 2]], I[:, [2, 0]]]), 1); u, c = np.unique(E, axis=0, return_counts=True)
    border = np.zeros(nv, bool); border[u[c == 1].ravel()] = True; free = ~border
    if not free.any(): return P.astype(np.float32)
    L = sparse.coo_matrix((np.ones(len(u)), (u[:, 0], u[:, 1])), shape=(nv, nv)); L = L + L.T; L = sparse.diags(np.asarray(L.sum(1)).ravel()) - L
    for it in range(2 if args.tiles else FIT_ITERS):
        sc = o3d.t.geometry.RaycastingScene(); sc.add_triangles(O(P.astype(np.float32)), O(I.astype(np.uint32)))
        cp = sc.compute_closest_points(O(S.astype(np.float32))); f = cp['primitive_ids'].numpy().astype(np.int64); b = cp['primitive_uvs'].numpy().astype(np.float64)
        w = np.stack([1 - b[:, 0] - b[:, 1], b[:, 0], b[:, 1]], 1); q = (P[I[f]] * w[:, :, None]).sum(1)
        fn = unit(np.cross(P[I[:, 1]] - P[I[:, 0]], P[I[:, 2]] - P[I[:, 0]]))[f]
        d = np.linalg.norm(S - q, axis=1) * MM; ok = (d < FIT_CUT_MM) & (np.abs((fn * SN).sum(1)) > 0.5)
        A = sparse.csr_matrix((w[ok].ravel(), (np.repeat(np.arange(ok.sum()), 3), I[f[ok]].ravel())), shape=(ok.sum(), nv))
        M = (A.T @ A + FIT_LAM * sparse.identity(nv) + FIT_MU * L).tocsr(); rhs = (A.T @ (S[ok] - q[ok]))[free]
        Mf = M[free][:, free].tocsc(); D = np.zeros_like(P); D[free] = splu(Mf).solve(rhs); P = P + D
        print(f'fit {it}: used {ok.mean():.3f} mean {d[ok].mean():.3f} mm p99 {np.percentile(d[ok], 99):.2f} mm', flush=True)
    return P.astype(np.float32)
p['P'] = fit(p['P'], p['I'], *samples.result())
del samples
mark('fit')

# ---- unwrap (panels or xatlas) -----------------------------------------------------------------------------------------------------------
for k, p in parts.items():
    if args.atlas == 'panels':
        p['P'].tofile(f'{tmp}/pos')
        p['I'].astype(np.uint32).tofile(f'{tmp}/idx')
        report = json.loads(node('reduce_panels.mjs', tmp, str(p['res']), str(MM)))
        vm = np.fromfile(f'{tmp}/map', np.uint32)
        p['li'] = np.fromfile(f'{tmp}/indices', np.uint32).reshape(-1, 3).astype(np.int64)
        p['lp'] = p['P'][vm]
        p['luv'] = np.fromfile(f'{tmp}/uv', np.float32).reshape(-1, 2)
        p['charts'] = report['charts']
        p['pitch_mm'] = round(report['pitch'], 3)
        mark(f'{k}-unwrap')
        continue
    import xatlas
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
def sample(img, uvs):
    """Bilinear lookup. Wrap UVs, then clamp taps at the texture edge."""
    coords = ((uvs[:, ::-1] % 1) * img.shape[:2] - 0.5).T
    def channel(c):
        return ndimage.map_coordinates(img[..., c], coords, order=1, mode='nearest', output=np.float32)
    with ThreadPoolExecutor(3) as pool:
        return np.stack(list(pool.map(channel, range(3))), axis=1)

def weld_ids(p64): _, w = np.unique(np.round(p64 * 2e6).astype(np.int64), axis=0, return_inverse=True); return w.ravel()

def vertex_normals(hs, hi, lp, li, sampled):
    """The low vertex normals. cabin: the high normal at each vertex's closest point. outside: the barycentric mean of the high normals at the closest
    points of a triangular lattice on each adjacent face (same layer only), welded by position, then NSMOOTH rounds of 1-ring averaging over neighbours
    within acos(FEAT) of the vertex's own normal. Smoothing is what keeps a clear coat from drawing thin lines inside a triangle."""
    hn, hix = hi['nrm'], hi['idx']
    cp = hs.compute_closest_points(O(lp)); f = cp['primitive_ids'].numpy(); b = cp['primitive_uvs'].numpy()
    ln = unit((hn[hix[f]] * np.stack([1 - b[:, 0] - b[:, 1], b[:, 0], b[:, 1]], 1)[:, :, None]).sum(1)).astype(np.float64)
    if not sampled: return ln
    # 15 samples per face in tiled mode, 28 on the established path.
    K = 4 if args.tiles else 6
    p64 = lp.astype(np.float64); lat = np.array([(i, j) for i in range(K + 1) for j in range(K + 1 - i)], float) / K; L = len(lat)
    bw = np.c_[1 - lat.sum(1), lat]; fnn = unit(np.cross(p64[li[:, 1]] - p64[li[:, 0]], p64[li[:, 2]] - p64[li[:, 0]]))
    smp = (bw @ p64[li]).reshape(-1, 3)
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

def prefilter(hi, col, texels):
    # colour, box-prefiltered to the footprint of one output texel on the source texture (a power of two, as a mip level): a point read of an 8192 px
    # texture into a 2048 px one aliases, and a gap's dark line then wanders sideways by a source texel (#976: gap colour stray 0.74 mm on the source, 1.10 on the car)
    hix, huv = hi['idx'], hi['uv']
    e1 = huv[hix[:, 1]] - huv[hix[:, 0]]; e2 = huv[hix[:, 2]] - huv[hix[:, 0]]
    uv_area = 0.5 * np.abs(e1[:, 0] * e2[:, 1] - e1[:, 1] * e2[:, 0]).astype(np.float64).sum()
    foot = np.sqrt(col.shape[0] * col.shape[1] * uv_area / texels)
    k = min(2 ** int(np.floor(np.log2(max(foot, 1.0)))), max(1, min(col.shape[0], col.shape[1])))
    if k > 1:
        # Box-filter in linear light (matching husk-pack.mjs) so high-contrast markings and gap edges are not darkened by sRGB averaging.
        Hc, Wc = col.shape[:2]
        u = np.arange(256, dtype=np.float32) / 255.0
        s2l = np.where(u <= 0.04045, u / 12.92, ((u + 0.055) / 1.055) ** 2.4).astype(np.float32)

        if Hc % k == 0 and Wc % k == 0:
            # A whole float RGB copy of an 8K texture costs 768 MiB. Filter
            # bands independently, with a contiguous reduction along each row.
            def band(rows):
                block = s2l[rows].reshape(-1, k, Wc // k, k, 3)
                return block.sum(1).sum(2) / (k * k)
            with ThreadPoolExecutor(6) as pool:
                bands = [col[i:i+32*k] for i in range(0, Hc, 32*k)]
                lin = np.concatenate(list(pool.map(band, bands)))
        else:
            lin = s2l[col]
            nw, nh = max(1, round(Wc / k)), max(1, round(Hc / k))
            lin = np.stack([np.asarray(Image.fromarray(lin[..., c], mode='F').resize((nw, nh), Image.Resampling.BOX), dtype=np.float32) for c in range(lin.shape[2])], axis=-1)
        lin = np.clip(lin, 0.0, 1.0)
        col = np.where(lin <= 0.0031308, lin * 12.92, 1.055 * (lin ** (1.0 / 2.4)) - 0.055) * 255.0
    return col, k

def trace(hs, hnu, X, N):
    """Choose the nearest agreeing hit from either direction. Step through
    back-facing sheets at thin gaps and use nearest point only on a miss."""
    best = np.full(len(X), np.inf)
    face = np.empty(len(X), np.uint32)
    bary = np.empty((len(X), 2), np.float32)
    for sign, limit in ((1, CAGE), (-1, RAY)):
        active = np.arange(len(X))
        origin = X
        base = 0
        for _ in range(4):
            rays = np.empty((len(active), 6), np.float32)
            rays[:, :3] = origin
            rays[:, 3:] = N[active] * sign
            ray = hs.cast_rays(O.from_numpy(rays))
            t = base + ray['t_hit'].numpy()
            hit = np.flatnonzero(t <= limit)
            if not len(hit): break
            at = active[hit]
            pf = ray['primitive_ids'].numpy()[hit]
            uv = ray['primitive_uvs'].numpy()[hit]
            w = np.column_stack((1 - uv.sum(1), uv))
            normal = np.einsum('ij,ijk->ik', w, hnu[pf])
            agrees = np.einsum('ij,ij->i', normal, N[at]) > AGREE * np.sqrt(np.einsum('ij,ij->i', normal, normal))
            take = agrees & (t[hit] <= best[at])
            accepted = at[take]
            best[accepted] = t[hit[take]]
            face[accepted] = pf[take]
            bary[accepted] = uv[take]
            active = at[~agrees]
            if not len(active): break
            base = t[hit[~agrees]].astype(np.float64) + 1e-6
            origin = X[active] + sign * N[active] * base[:, None]
    miss = ~np.isfinite(best)
    if miss.any():
        cp = hs.compute_closest_points(O(X[miss]))
        face[miss] = cp['primitive_ids'].numpy()
        bary[miss] = cp['primitive_uvs'].numpy()
    return face, np.column_stack((1 - bary.sum(1), bary)), miss

def transfer(name, p):
    res, want_nrm = p['res'], p['want_nrm']; hi, lp, li, luv = p['hi'], p['lp'], p['li'], p['luv']
    hix, hn, huv = hi['idx'], hi['nrm'], hi['uv']
    hs = source.result() if name == 'outside' else prepare_source(hi)
    ln = vertex_normals(hs, hi, lp, li, sampled=want_nrm); mark(f'{name}-normals')
    if args.join_normals and single_local:
        import normalbake
        # Geometry is now final. Colour and normals trace this same read-only
        # scene. The graph can attach the mask as soon as colour finishes.
        low = dict(pos=lp, nrm=ln, uv=luv, idx=li)
        p['baking'] = normal_pool.submit(normalbake.bake_outside, src, f'{out}/outside.glb',
                                          args.join_normals, hi, hs, low, res)
    bake_normal = want_nrm and not OUTSIDE_ONLY
    if bake_normal:
        fl = luv.astype(np.float64).copy(); fl[:, 1] = 1 - fl[:, 1]; lt, ls = mikk(lp, ln, fl, li, name); mark(f'{name}-mikktspace')
    # texel -> low triangle and barycentrics: the low UV triangles at z = 0, one ray per texel centre
    us = o3d.t.geometry.RaycastingScene(); us.add_triangles(O(np.c_[luv, np.zeros(len(luv), np.float32)]), O(li.astype(np.uint32)))
    grid = (np.arange(res, dtype=np.float32) + .5) / res
    rays = np.zeros((res, res, 6), np.float32)
    rays[:, :, 0] = grid; rays[:, :, 1] = grid[:, None]; rays[:, :, 2] = 1; rays[:, :, 5] = -1
    r = us.cast_rays(O.from_numpy(rays.reshape(-1, 6)))
    fid = r['primitive_ids'].numpy(); inside = fid != us.INVALID_ID; fid = fid[inside].astype(np.int64); bb = r['primitive_uvs'].numpy()[inside]
    w = np.column_stack((1 - bb.sum(1), bb))
    X = np.einsum('ij,ijk->ik', w, lp[li][fid])
    N = unit(np.einsum('ij,ijk->ik', w, ln[li][fid]))
    if bake_normal:
        TT = np.einsum('ij,ijk->ik', w, lt[li][fid])
        S = ls[li[fid, 0]]
    mark(f'{name}-raster')
    if not len(fid): raise ValueError('no covered texel in UV atlas')
    # The gutter lookup and source mip level need only the layout's coverage.
    # Compute both while tracing the covered texels, in bounded batches.
    with ThreadPoolExecutor(6) as pool:
        filtered = pool.submit(prefilter, hi, p['col'], len(fid))
        gutter = pool.submit(ndimage.distance_transform_edt, ~inside.reshape(res, res),
                             return_distances=False, return_indices=True)
        hnu = unit(hn)[hix]
        def lookup(start):
            sl = slice(start, start + 200_000)
            return trace(hs, hnu, X[sl], N[sl])
        hits = list(pool.map(lookup, range(0, len(X), 200_000)))
        hf, hw, miss = (np.concatenate(v) for v in zip(*hits))
        ht = hix[hf]
        Huv = np.einsum('ij,ijk->ik', hw, huv[ht])
    mark(f'{name}-high-lookup')
    col, k = filtered.result()
    iy, ix = gutter.result()
    def save(vals, filename):
        img = np.zeros((res*res, 3), np.uint8)
        img[inside] = np.clip(vals + .5, 0, 255).astype(np.uint8)
        Image.fromarray(img.reshape(res, res, 3)[iy, ix]).save(filename, compress_level=1)
    imgs = {'base': f'{out}/{name}-base.png'}
    save(sample(col, Huv), imgs['base'])
    mark(f'{name}-colour')
    p['colour_prefilter'] = k
    if OUTSIDE_ONLY:
        # pack.py carries the normal texture slot through Blender. normalbake.py
        # uses only its dimensions before replacing it with the final 16-bit PNG.
        imgs['normal'] = f'{out}/{name}-normal.png'
        Image.new('RGB', (res, res), (128, 128, 255)).save(imgs['normal'], compress_level=1)
    if bake_normal:
        Hn = unit((hn[ht] * hw[:,:,None]).sum(1).astype(np.float64))
        def to_low(v):   # a world normal in the low part's tangent frame (+Y up, GL), 0..255
            Tn = unit(TT - N * (TT * N).sum(1, keepdims=True)); Bn = np.cross(N, Tn) * S[:, None]
            return (np.c_[(v * Tn).sum(1), (v * Bn).sum(1), (v * N).sum(1)] * 0.5 + 0.5) * 255
        imgs['normal'] = f'{out}/{name}-normal.png'
        save(to_low(Hn), imgs['normal'])
        mark(f'{name}-normal')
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

rep = {'route': 'fast', 'atlas': args.atlas, 'tiles': args.tiles, 'mm_per_unit': MM, 'parts': {}}
if args.join_normals:
    if not args.tiles or not OUTSIDE_ONLY or not args.join_normals.endswith('.npy'):
        parser.error('joint bake requires an uncut tiled reduction and a raw normal map')
    normal_pool = ThreadPoolExecutor(1)
col = col.result()
image_pool.shutdown()
parts['outside']['col'] = col
if 'cabin' in parts: parts['cabin']['col'] = col
for k, p in parts.items():
    r = transfer(k, p)
    if 'pitch_mm' in p: r['pitch_mm'] = p['pitch_mm']
    if OUTSIDE_ONLY: r['normal_placeholder'] = True
    rep['parts'][k] = {'high_faces': p['high_faces'], 'tris': len(p['li']), 'texture_px': p['res'], 'normal_map': p['want_nrm'], 'charts': p['charts'], 'colour_prefilter': p.get('colour_prefilter'), **r}
shutil.rmtree(tmp, ignore_errors=True)
rep['phases_s'] = T; rep['total_s'] = round(time.time() - t0, 1)
json.dump(rep, open(f'{out}/reduce.json', 'w'), indent=1); print('TOTAL', rep['total_s'])

if args.join_normals:
    # A one-byte checkpoint on an inherited pipe, never a flag left on disk.
    # The parent waits for process exit as well before accepting the bake.
    os.write(3, b'R')
    with normal_pool:
        if 'baking' in parts['outside']:
            parts['outside']['baking'].result()
        else:
            import normalbake
            normalbake.main(f'{out}/outside.glb', src, args.join_normals, {'outside'})
