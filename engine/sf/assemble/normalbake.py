# The car's normal map (#976, #951): the faired source's own geometry normals, baked onto the reduced car's UVs in the frame the
# game decodes them in, at 16 bits. Replaces the paint pick (smoothshade.py) and the seam resampler (seamfair.py), which fought
# over one 8-bit map.
#   python -I -B normalbake.py <car-packed.glb> <high.glb> <out.glb> [--parts outside,...]   (writes <out>.json beside it)
#   A .npy output keeps the uncut map uncompressed until finish.py joins it to the masked car.
#   --parts: bake only these parts (the two-mesh route's high mesh is the outside alone); default every part with a normal map.
# Measured on the Rove, Furia and patrol (uncut11, frames in #976):
# - The zigzag in every reflection was the map's 8 bits: a code is 0.45 deg, and a flat door turns 0.01-0.05 deg/mm, so each
#   step moves a reflection line 10-45 mm. The same bake at 16 bits (or 12-bit octahedral, what the pack ships) draws smooth lines.
# - The generator's own normal texture is itself 8-bit and carries crumple and fake relief (the patrol's livery lettering).
#   Dequantising or bilateral-filtering it only traded paint against crease, so it is not baked: the geometry is the shape.
# Per texel: the low triangle under its centre (a ray on the UV layout), the high surface along the low normal (out to CAGE, in
# to RAY, the nearest hit whose normal agrees; the closest point otherwise), the high vertex normals interpolated there, then
# the tangent-space vector tn that the page turns back into that normal: normalize(tn.x T + tn.y B + tn.z N) with T, B, N the
# interpolated per-vertex frame (frames.py, the engine's vertexTangentFrames) and N the interpolated vertex normal, exactly as
# oracle-glb.ts does it, so the decode is exact up to the pack's quantisation. Gutter texels take their nearest covered texel.
# Where the high normal turns more than EDGE_DEG between neighbouring texels (17% of the Rove's), the texel takes the mean over SS x SS points
# of its footprint: point-sampled, a panel gap narrower than a texel drew a row of beads along it (door gap, frames in #976).
# Rove, knz-omarchy: 12.6 s (bake 11.7: open3d's Embree ray casts and numpy over 2.3M texels; the rest under 1 s).
import sys, os, json, time, math
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d
from scipy import ndimage, sparse
import glbw, glbx, frames, png16

CAGE, RAY = 0.003, 0.012      # source units, as reduce_fast.py's transfer
AGREE = 0.5                   # a hit counts when the high normal is within 60 deg of the low normal
RAY_PASSES = 3                # re-cast past disagreeing back-facing hits (double-walled lips/liners), as reduce_fast.py
SINGULAR = 0.05               # a frame whose determinant is under this share of its columns' lengths' product is solved by projection
MAX_FALLBACK = 0.05           # more texels than this with no agreeing hit: the high mesh is not this car's source
PITCH_MM, MAX_SIDE = 2.0, 4096   # the map doubles from the colour map's size until a texel is at most PITCH_MM on the car, up to MAX_SIDE
SS, EDGE_DEG = int(os.environ.get('NORMALBAKE_SS', '2')), float(os.environ.get('NORMALBAKE_EDGE_DEG', '3'))   # footprint samples a side, on texels whose high normal turns more than EDGE_DEG from a neighbour's
O = o3d.core.Tensor

def unit(v): return v / np.sqrt(np.einsum('ij,ij->i', v, v)).clip(1e-12)[:, None]
def at3(af, f, w):   # barycentric mix of per-face corner values af [F, 3, 3] on faces f: one gather of a face's 9 values, not 3 of a vertex's
    return np.einsum('ijk,ij->ik', af[f], w)

def solve_frame(a, b, n, h):
    """The unit tangent-space vector tn that the page turns back into the normal h: [T B N] tn = h with the columns a, b, n as the page
    interpolates them (badge.py writes its bevel through this too, so the map has one encoder).
    The inverse's rows are the columns' cross products over the determinant, and tn is normalised after, so only the determinant's sign is
    kept. Where |det| < SINGULAR (either collinear columns OR a cancelled/shrunk interpolated T/B/N across a mirrored seam), solve with
    Tikhonov-damped normal equations so tn stays accurate in the well-conditioned subspace without blowing up the vanished axis before
    16-bit quantisation."""
    def cross(u, v): return np.stack([u[:, 1] * v[:, 2] - u[:, 2] * v[:, 1], u[:, 2] * v[:, 0] - u[:, 0] * v[:, 2], u[:, 0] * v[:, 1] - u[:, 1] * v[:, 0]], 1)
    def dot(u, v): return np.einsum('ij,ij->i', u, v)
    bc = cross(b, n); det = dot(a, bc)
    tn_ = np.stack([dot(bc, h), dot(cross(n, a), h), dot(cross(a, b), h)], 1) * np.sign(det)[:, None]
    bad = np.abs(det) < np.float32(SINGULAR)
    if bad.any():
        M = np.stack([a[bad], b[bad], n[bad]], 2).astype(np.float64)
        MtM = np.einsum('nij,nik->njk', M, M) + np.eye(3, dtype=np.float64) * 1e-2
        Mth = np.einsum('nij,ni->nj', M, h[bad].astype(np.float64))
        tn_[bad] = np.linalg.solve(MtM, Mth[..., None])[..., 0].astype(tn_.dtype)
    return unit(tn_)

def bake(low, T, B, hs, hnf, W, H):
    # Process bounded runs of adjacent texels. The UV and high ray scenes are immutable after
    # commitment. Keep all NumPy working sets local to a run, and concatenate in raster order.
    workers = min(6, max(1, (os.cpu_count() or 1) // 3), max(1, W * H // 262144))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        return bake_tiles(low, T, B, hs, hnf, W, H, pool)


def bake_tiles(low, T, B, hs, hnf, W, H, pool):
    """Tangent-space normals [H, W, 3] (unit) and the covered mask, for one part."""
    li, luv = low['idx'], low['uv']
    lpf = low['pos'][li].astype(np.float32); lnf = low['nrm'][li].astype(np.float32)
    Tf = T[li].astype(np.float32); Bf = B[li].astype(np.float32)
    us = o3d.t.geometry.RaycastingScene(); us.add_triangles(O(np.c_[luv, np.zeros(len(luv))].astype(np.float32)), O(li.astype(np.uint32)))
    # Build the two acceleration structures independently. Only the UV scene
    # is needed to find texels. Finish committing the high scene before any
    # threads can cast against it concurrently.
    ray = O(np.array([[0, 0, 1, 0, 0, -1]], np.float32))
    high_ready = pool.submit(hs.cast_rays, ray)
    us.cast_rays(ray)
    def slices(n):
        return (slice(k, min(k + 131072, n)) for k in range(0, n, 131072))
    def weights(bb):
        w = np.empty((len(bb), 3), np.float32)
        w[:, 0] = 1 - bb[:, 0] - bb[:, 1]; w[:, 1:] = bb
        return w
    def on_layout(x, y):
        rays = np.zeros((len(x), 6), np.float32)
        rays[:, 0] = x / W; rays[:, 1] = y / H; rays[:, 2] = 1; rays[:, 5] = -1
        r = us.cast_rays(O.from_numpy(rays), nthreads=2)
        fid = r['primitive_ids'].numpy(); hit = np.flatnonzero(fid != us.INVALID_ID)
        return hit, fid[hit], weights(r['primitive_uvs'].numpy()[hit])
    def centre(sl):
        idx = np.arange(sl.start, sl.stop, dtype=np.int32)
        hit, tri, w = on_layout((idx % W).astype(np.float32) + .5, (idx // W).astype(np.float32) + .5)
        return hit + sl.start, tri, w
    at, tri, w = [np.concatenate(items) for items in zip(*pool.map(centre, slices(W * H)))]
    if not len(at): sys.exit(f'normalbake: no texel centre of the {W}x{H} map falls on a triangle of the UV layout')
    high_ready.result()
    cv = np.zeros(H * W, bool); cv[at] = True; cv = cv.reshape(H, W)
    def padding():
        expanded = ndimage.binary_dilation(cv, np.ones((3, 3), bool))
        border = np.flatnonzero(expanded & ~cv)
        nearest = ndimage.distance_transform_edt(~expanded, return_distances=False, return_indices=True)
        return border, nearest
    gutter = pool.submit(padding)
    def high_pts(X, N):
        best = np.full(len(X), np.inf, np.float32)
        result = np.empty_like(N)
        for sgn, tmax in ((1, CAGE), (-1, RAY)):
            rays = np.empty((len(X), 6), np.float32)
            rays[:, :3] = X; rays[:, 3:] = sgn * N
            base = np.zeros(len(X), np.float32); act = np.arange(len(X))
            for _ in range(RAY_PASSES):
                if not len(act): break
                rr = hs.cast_rays(O.from_numpy(rays), nthreads=2)
                th = rr['t_hit'].numpy(); tt = base + th
                k = np.flatnonzero((tt <= tmax) & (tt < best[act]))
                if not len(k): break
                ak = act[k]
                nn = at3(hnf, rr['primitive_ids'].numpy()[k], weights(rr['primitive_uvs'].numpy()[k]))
                agree = np.einsum('ij,ij->i', nn, N[ak]) > np.float32(AGREE) * np.sqrt(np.einsum('ij,ij->i', nn, nn))
                take = ak[agree]
                result[take] = nn[agree]; best[take] = tt[k[agree]]
                bad = k[~agree]
                if not len(bad): break
                step = th[bad] + np.float32(1e-5)
                rays = rays[bad]; rays[:, :3] += rays[:, 3:] * step[:, None]
                base = base[bad] + step; act = act[bad]
        miss = ~np.isfinite(best)
        if miss.any():
            c = hs.compute_closest_points(O.from_numpy(X[miss]), nthreads=2)
            result[miss] = at3(hnf, c['primitive_ids'].numpy(), weights(c['primitive_uvs'].numpy()))
        return unit(result), miss
    def high(f, weight): return high_pts(at3(lpf, f, weight), unit(at3(lnf, f, weight)))
    def trace(sl): return high(tri[sl], w[sl])
    Hn, m0 = [np.concatenate(items) for items in zip(*pool.map(trace, slices(len(at))))]
    used_miss = m0.astype(np.float32)
    # Connected UV-chart label per triangle (via shared UV vertex indices) so supersampling never mixes disconnected charts across a narrow gutter.
    nv = len(luv); rr_u = np.concatenate([li[:, 0], li[:, 1], li[:, 2]]); cc_u = np.concatenate([li[:, 1], li[:, 2], li[:, 0]])
    _, vchart = sparse.csgraph.connected_components(sparse.csr_matrix((np.ones(len(rr_u), np.int8), (rr_u, cc_u)), shape=(nv, nv)), directed=False)
    fchart = vchart[li[:, 0]]
    # Where the high normal turns fast (gaps, creases, trim edges) a texel's normal is the mean of the high normals over its footprint
    # (SS x SS points on the centre's UV chart), not the one under its centre: a gap narrower than a texel, point-sampled,
    # lands on one wall or the other from texel to texel, and filtered it draws a row of beads. Elsewhere one sample is the mean.
    G = np.zeros((H * W, 3), np.float32); G[at] = Hn; G = G.reshape(H, W, 3)
    c = np.float32(np.cos(np.radians(EDGE_DEG))); edge = np.zeros((H, W), bool)
    for A, Bq in (((slice(1, None), slice(None)), (slice(None, -1), slice(None))), ((slice(None), slice(1, None)), (slice(None), slice(None, -1)))):
        e = cv[A] & cv[Bq] & (np.einsum('ijk,ijk->ij', G[A], G[Bq]) < c); edge[A] |= e; edge[Bq] |= e
    del G
    fast = ndimage.binary_dilation(edge).ravel()[at]; sel = np.nonzero(fast)[0]
    def supersample(sl):
        idx = sel[sl]; loc = at[idx]
        px, py = (loc % W).astype(np.float32), (loc // W).astype(np.float32)
        acc = np.zeros((len(idx), 3), np.float32)
        sel_chart = fchart[tri[idx]]; miss_acc = np.zeros(len(idx), np.float32); cnt = np.zeros(len(idx), np.int32)
        for i in range(SS):
            for j in range(SS):
                hit, f, wb = on_layout(px + np.float32((i + .5) / SS), py + np.float32((j + .5) / SS))
                if not len(hit): continue
                same = fchart[f] == sel_chart[hit]
                hit = hit[same]
                if not len(hit): continue
                hn_s, ms_s = high(f[same], wb[same])
                acc[hit] += hn_s; miss_acc[hit] += ms_s; cnt[hit] += 1
        got = cnt > 0; dest = idx[got]
        Hn[dest] = unit(acc[got] + np.float32(1e-7) * Hn[dest])
        used_miss[dest] = miss_acc[got] / cnt[got]
    list(pool.map(supersample, slices(len(sel))))
    # tn solves [T B N] tn = Hn with the columns as the page interpolates them (solve_frame).
    def solve_tn(tri_, w_, Hn_): return solve_frame(at3(Tf, tri_, w_), at3(Bf, tri_, w_), at3(lnf, tri_, w_), Hn_)
    img = np.zeros((H * W, 3), np.float32); img[:, 2] = 1
    def encode(sl): img[at[sl]] = solve_tn(tri[sl], w[sl], Hn[sl])
    list(pool.map(encode, slices(len(at))))
    # 1-ring UV chart border gutter texels (~cv adjacent to cv): bilinear filtering along UV chart seams (which xatlas places on creases
    # and arch edges) reads one texel outside the chart. Nearest-neighbour gutter copy repeats interior normals and draws bright loops
    # along creases (#976); instead, extrapolate the closest chart-edge point along its triangle's tangent plane onto the high mesh.
    bat, (iy, ix) = gutter.result()
    if len(bat):
        bpx = ((bat % W).astype(np.float32) + 0.5) / W; bpy = ((bat // W).astype(np.float32) + 0.5) / H
        cp = us.compute_closest_points(O(np.c_[bpx, bpy, np.zeros(len(bat), np.float32)]))
        bf = cp['primitive_ids'].numpy().astype(np.int64); bbb = cp['primitive_uvs'].numpy().astype(np.float32)
        bw = np.c_[1.0 - bbb[:, 0] - bbb[:, 1], bbb].astype(np.float32)
        uvt = luv[li[bf]].astype(np.float32)
        uv_e = uvt[:, 0] * bw[:, 0:1] + uvt[:, 1] * bw[:, 1:2] + uvt[:, 2] * bw[:, 2:3]
        duv = np.c_[bpx, bpy] - uv_e
        e1u, e2u = uvt[:, 1] - uvt[:, 0], uvt[:, 2] - uvt[:, 0]
        detu = e1u[:, 0] * e2u[:, 1] - e1u[:, 1] * e2u[:, 0]
        ok_u = np.abs(detu) > 1e-12
        db1 = np.where(ok_u, (e2u[:, 1] * duv[:, 0] - e2u[:, 0] * duv[:, 1]) / np.where(ok_u, detu, 1.0), 0.0).astype(np.float32)
        db2 = np.where(ok_u, (-e1u[:, 1] * duv[:, 0] + e1u[:, 0] * duv[:, 1]) / np.where(ok_u, detu, 1.0), 0.0).astype(np.float32)
        dX = (lpf[bf, 1] - lpf[bf, 0]) * db1[:, None] + (lpf[bf, 2] - lpf[bf, 0]) * db2[:, None]
        dlen = np.sqrt(np.einsum('ij,ij->i', dX, dX))
        dX *= np.minimum(1.0, 0.002 / np.maximum(dlen, 1e-9)).astype(np.float32)[:, None]
        Hnb, _ = high_pts(at3(lpf, bf, bw) + dX, unit(at3(lnf, bf, bw)))
        img[bat] = solve_tn(bf, bw, Hnb)
    img = img.reshape(H, W, 3)
    return img[iy, ix], cv, float(used_miss.mean()), float(fast.mean())

def bake_part(low, hs, hnf, Wd, Hd, mm, mark, highp, lowp):
    pitch = lambda: math.sqrt(area_mm2 / (uv_area * Wd * Hd))
    e1, e2 = low['pos'][low['idx'][:, 1]] - low['pos'][low['idx'][:, 0]], low['pos'][low['idx'][:, 2]] - low['pos'][low['idx'][:, 0]]
    area_mm2 = np.linalg.norm(np.cross(e1, e2), axis=1).sum() / 2 * mm ** 2
    u1, u2 = low['uv'][low['idx'][:, 1]] - low['uv'][low['idx'][:, 0]], low['uv'][low['idx'][:, 2]] - low['uv'][low['idx'][:, 0]]
    uv_area = np.abs(u1[:, 0] * u2[:, 1] - u1[:, 1] * u2[:, 0]).sum() / 2
    while pitch() > PITCH_MM and max(Wd, Hd) * 2 <= MAX_SIDE: Wd, Hd = Wd * 2, Hd * 2
    T, Bt = frames.vertex_frames(low['pos'], low['nrm'], low['uv'], low['idx']); mark('frames')
    img, cov, miss, share = bake(low, T, Bt, hs, hnf, Wd, Hd); mark('bake')
    if miss > MAX_FALLBACK:
        sys.exit(f'normalbake: {miss:.1%} of {low.get("name")} texels found no agreeing high surface (limit {MAX_FALLBACK:.0%}): '
                 f'{highp} is not the source of {lowp}, or they are not in one frame')
    pixels = np.round((img * 0.5 + 0.5) * 65535).astype(np.uint16)
    return pixels, {'texture_px': [Wd, Hd], 'pitch_mm': round(pitch(), 2), 'texels': int(cov.sum()), 'fallback': round(miss, 4), 'supersampled': round(share, 4)}


def bake_outside(highp, lowp, outp, high, scene, low, size):
    """Use the reducer's committed scene. Match the standalone GLB reader's
    f32 storage and normalisation at both ends so retries give the same map."""
    started = time.time()
    times = {}
    def mark(key):
        times[key] = round(time.time() - started - sum(times.values()), 3)
    n = high['nrm'].astype(np.float64)
    n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    hnf = unit(n.astype(np.float32))[high['idx']]
    m = {k: a.astype(np.float32).astype(np.float64) for k, a in low.items() if k != 'idx'}
    m['idx'], m['name'] = low['idx'], 'outside'
    m['nrm'] /= np.maximum(np.linalg.norm(m['nrm'], axis=1, keepdims=True), 1e-12)
    mm = float(os.environ['CAR_MM']) / float(np.ptp(m['pos'][:, 0]))
    mark('load')
    pixels, part = bake_part(m, scene, hnf, size, size, mm, mark, highp, lowp)
    np.save(outp, pixels, allow_pickle=False)
    mark('encode')
    report = {'in': lowp, 'high': highp, 'out': outp, 'parts': {'outside': part},
              'phases_s': times, 'seconds': round(time.time() - started, 3)}
    with open(os.path.splitext(outp)[0] + '.json', 'w') as f:
        json.dump(report, f, indent=1)


def main(lowp, highp, outp, only=None):
    t0 = time.time(); ph = {}; last = [t0]
    def mark(k): now = time.time(); ph[k] = round(now - last[0], 2); last[0] = now
    J, Bn = glbw.load(lowp); parts = glbx.read(lowp, images=False)
    hparts = glbx.read(highp, images=False, compact=True)
    hp_l, hix_l, hn_l = [], [], []; voff = 0
    for p in hparts:
        hp_l.append(p['pos']); hix_l.append(p['idx'] + voff if voff else p['idx'])
        hn_l.append(unit(p['nrm']) if 'nrm' in p else np.zeros((len(p['pos']), 3), np.float32))
        voff += len(p['pos'])
    hp, hix, hn = [ls[0] if len(ls) == 1 else np.concatenate(ls) for ls in (hp_l, hix_l, hn_l)]
    hs = o3d.t.geometry.RaycastingScene(); hs.add_triangles(O(hp), O(hix)); hnf = hn[hix]
    del hparts, hp_l, hix_l, hn_l, hp, hix, hn, p
    allp = np.concatenate([p['pos'] for p in parts]); mm = float(os.environ['CAR_MM']) / float(np.ptp(allp[:, 0])); mark('load')   # source units -> mm
    raw = outp.endswith('.npy')
    if raw and only != {'outside'}: sys.exit('normalbake: raw map requires --parts outside')
    replace, rep = {}, {'in': lowp, 'high': highp, 'out': outp, 'parts': {}}
    for node in J['nodes']:
        if 'mesh' not in node: continue
        prim = J['meshes'][node['mesh']]['primitives'][0]; mat = J['materials'][prim['material']] if 'material' in prim else {}
        if only and node.get('name', '') not in only: continue
        if 'normalTexture' not in mat: continue
        low = next(p for p in parts if p['name'] == node.get('name', ''))
        img_i = J['textures'][mat['normalTexture']['index']]['source']; view = J['images'][img_i]['bufferView']
        v = J['bufferViews'][view]; o = v.get('byteOffset', 0); old = Bn[o:o + v['byteLength']]
        from PIL import Image; import io
        Wd, Hd = Image.open(io.BytesIO(old)).size
        name = node.get('name', '')
        pixels, rep['parts'][name] = bake_part(low, hs, hnf, Wd, Hd, mm, mark, highp, lowp)
        if raw:
            np.save(outp, pixels, allow_pickle=False)
        else:
            replace[view] = png16.write(pixels)
        mark('encode')
        if not raw: rep['parts'][node['name']]['png_bytes'] = len(replace[view])
    if not rep['parts']: sys.exit(f'normalbake: {lowp} has no part with a normal map')
    if not raw: glbw.save(outp, J, Bn, replace)
    mark('write')
    rep['phases_s'] = ph; rep['seconds'] = round(time.time() - t0, 1)
    json.dump(rep, open(os.path.splitext(outp)[0] + '.json', 'w'), indent=1); print(json.dumps(rep))

if __name__ == '__main__':
    a = sys.argv[1:]; only = None
    if '--parts' in a: i = a.index('--parts'); only = set(a[i + 1].split(',')); a = a[:i] + a[i + 2:]
    if len(a) != 3: sys.exit('usage: normalbake.py <car-packed.glb> <high.glb> <out.glb> [--parts outside,...]')
    main(*a, only=only)
