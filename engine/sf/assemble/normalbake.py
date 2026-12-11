# The car's normal map (#976, #951): the faired source's own geometry normals, baked onto the reduced car's UVs in the frame the
# game decodes them in, at 16 bits. Replaces the paint pick (smoothshade.py) and the seam resampler (seamfair.py), which fought
# over one 8-bit map.
#   python -I -B normalbake.py <car-packed.glb> <high.glb> <out.glb> [--parts outside,...]   (writes <out>.json beside it)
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
    c = af[f]; return c[:, 0] * w[:, 0:1] + c[:, 1] * w[:, 1:2] + c[:, 2] * w[:, 2:3]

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
    """Tangent-space normals [H, W, 3] (unit) and the covered mask, for one part."""
    li, luv = low['idx'], low['uv']
    lpf = low['pos'][li].astype(np.float32); lnf = low['nrm'][li].astype(np.float32)
    Tf = T[li].astype(np.float32); Bf = B[li].astype(np.float32)
    us = o3d.t.geometry.RaycastingScene(); us.add_triangles(O(np.c_[luv, np.zeros(len(luv))].astype(np.float32)), O(li.astype(np.uint32)))
    def on_layout(x, y):   # the low triangle and barycentrics under UV points (texel units); the index of the points that hit one
        r = us.cast_rays(O(np.c_[x / W, y / H, np.ones(len(x)), np.zeros((len(x), 2)), -np.ones(len(x))].astype(np.float32)))
        fid = r['primitive_ids'].numpy(); hit = np.nonzero(fid != us.INVALID_ID)[0]; bb = r['primitive_uvs'].numpy()[hit]
        return hit, fid[hit].astype(np.int64), np.c_[1.0 - bb[:, 0] - bb[:, 1], bb]
    xs = np.tile(np.arange(W, dtype=np.float32) + .5, H); ys = np.repeat(np.arange(H, dtype=np.float32) + .5, W)
    at, tri, w = on_layout(xs, ys); del xs, ys   # the low triangle under each texel's centre
    if not len(at): sys.exit(f'normalbake: no texel centre of the {W}x{H} map falls on a triangle of the UV layout')
    def high_pts(X, N):   # the high surface's interpolated normal (unit) under 3D points X along N, and per-point miss mask
        X = X.astype(np.float32); N = N.astype(np.float32)
        best = np.full(len(X), np.inf, np.float32); bf = np.zeros(len(X), np.int64); bu = np.zeros((len(X), 2), np.float32)
        for sgn, tmax in ((1.0, CAGE), (-1.0, RAY)):
            dirs = np.float32(sgn) * N; org = X.copy(); base = np.zeros(len(X), np.float32); act = np.arange(len(X))
            for _ in range(RAY_PASSES):
                if not len(act): break
                rr = hs.cast_rays(O(np.c_[org[act], dirs[act]]))
                th = rr['t_hit'].numpy(); pf = rr['primitive_ids'].numpy().astype(np.int64); pb = rr['primitive_uvs'].numpy()
                tt = base[act] + th; ok = np.isfinite(th) & (tt <= tmax); k = np.nonzero(ok)[0]
                if not len(k): break
                ak = act[k]
                nn = at3(hnf, pf[k], np.c_[1.0 - pb[k, 0] - pb[k, 1], pb[k]])
                gmask = np.einsum('ij,ij->i', nn, N[ak]) > np.float32(AGREE) * np.sqrt(np.einsum('ij,ij->i', nn, nn))
                gk = k[gmask]; gak = ak[gmask]
                if len(gk):
                    take = tt[gk] < best[gak]
                    if take.any():
                        gt, gkt = gak[take], gk[take]; best[gt] = tt[gkt]; bf[gt] = pf[gkt]; bu[gt] = pb[gkt]
                bk = k[~gmask]; bak = ak[~gmask]
                if not len(bk): break
                step = th[bk] + np.float32(1e-5); org[bak] += dirs[bak] * step[:, None]; base[bak] += step; act = bak
        miss = ~np.isfinite(best)
        if miss.any():
            c = hs.compute_closest_points(O(X[miss])); bf[miss] = c['primitive_ids'].numpy(); bu[miss] = c['primitive_uvs'].numpy()
        return unit(at3(hnf, bf, np.c_[1.0 - bu[:, 0] - bu[:, 1], bu])), miss
    def high(tri, w): return high_pts(at3(lpf, tri, w), unit(at3(lnf, tri, w)))
    Hn, m0 = high(tri, w); used_miss = m0.astype(np.float32)
    # Connected UV-chart label per triangle (via shared UV vertex indices) so supersampling never mixes disconnected charts across a narrow gutter.
    nv = len(luv); rr_u = np.concatenate([li[:, 0], li[:, 1], li[:, 2]]); cc_u = np.concatenate([li[:, 1], li[:, 2], li[:, 0]])
    _, vchart = sparse.csgraph.connected_components(sparse.csr_matrix((np.ones(len(rr_u), np.int8), (rr_u, cc_u)), shape=(nv, nv)), directed=False)
    fchart = vchart[li[:, 0]]
    # Where the high normal turns fast (gaps, creases, trim edges) a texel's normal is the mean of the high normals over its footprint
    # (SS x SS points on the centre's UV chart), not the one under its centre: a gap narrower than a texel, point-sampled,
    # lands on one wall or the other from texel to texel, and filtered it draws a row of beads. Elsewhere one sample is the mean.
    G = np.zeros((H * W, 3), np.float32); G[at] = Hn; G = G.reshape(H, W, 3); cv = np.zeros(H * W, bool); cv[at] = True; cv = cv.reshape(H, W)
    c = np.float32(np.cos(np.radians(EDGE_DEG))); edge = np.zeros((H, W), bool)
    for A, Bq in (((slice(1, None), slice(None)), (slice(None, -1), slice(None))), ((slice(None), slice(1, None)), (slice(None), slice(None, -1)))):
        e = cv[A] & cv[Bq] & (np.einsum('ijk,ijk->ij', G[A], G[Bq]) < c); edge[A] |= e; edge[Bq] |= e
    del G
    fast = ndimage.binary_dilation(edge).ravel()[at]; sel = np.nonzero(fast)[0]
    if len(sel):
        px, py = (at[sel] % W).astype(np.float32), (at[sel] // W).astype(np.float32); acc = np.zeros((len(sel), 3), np.float32)
        sel_chart = fchart[tri[sel]]; miss_acc = np.zeros(len(sel), np.float32); cnt = np.zeros(len(sel), np.int32)
        for i in range(SS):
            for j in range(SS):
                hit, f, wb = on_layout(px + np.float32((i + .5) / SS), py + np.float32((j + .5) / SS))
                if len(hit):
                    same = fchart[f] == sel_chart[hit]   # allow neighbour triangles in the same chart; never mix disconnected charts
                    hit, f, wb = hit[same], f[same], wb[same]
                if len(hit):
                    hn_s, ms_s = high(f, wb)
                    acc[hit] += hn_s; miss_acc[hit] += ms_s; cnt[hit] += 1
        got = cnt > 0
        if got.any():
            Hn[sel[got]] = unit(acc[got] + np.float32(1e-7) * Hn[sel[got]])
            used_miss[sel[got]] = miss_acc[got] / cnt[got]
    # tn solves [T B N] tn = Hn with the columns as the page interpolates them (solve_frame).
    def solve_tn(tri_, w_, Hn_): return solve_frame(at3(Tf, tri_, w_), at3(Bf, tri_, w_), at3(lnf, tri_, w_), Hn_)
    tn = solve_tn(tri, w, Hn)
    img = np.zeros((H * W, 3), np.float32); img[:, 2] = 1; img[at] = tn
    # 1-ring UV chart border gutter texels (~cv adjacent to cv): bilinear filtering along UV chart seams (which xatlas places on creases
    # and arch edges) reads one texel outside the chart. Nearest-neighbour gutter copy repeats interior normals and draws bright loops
    # along creases (#976); instead, extrapolate the closest chart-edge point along its triangle's tangent plane onto the high mesh.
    border = ndimage.binary_dilation(cv, np.ones((3, 3), bool)) & ~cv
    bat = np.nonzero(border.ravel())[0]
    cov2 = cv.copy()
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
        img[bat] = solve_tn(bf, bw, Hnb); cov2.ravel()[bat] = True
    img = img.reshape(H, W, 3)
    _, (iy, ix) = ndimage.distance_transform_edt(~cov2, return_indices=True)
    return img[iy, ix], cv, float(used_miss.mean()), float(fast.mean())

def main(lowp, highp, outp, only=None):
    t0 = time.time(); ph = {}; last = [t0]
    def mark(k): now = time.time(); ph[k] = round(now - last[0], 2); last[0] = now
    J, Bn = glbw.load(lowp); parts = glbx.read(lowp, images=False)
    hparts = glbx.read(highp, images=False)
    hp_l, hix_l, hn_l = [], [], []; voff = 0
    for p in hparts:
        hp_l.append(p['pos'].astype(np.float32)); hix_l.append(p['idx'].astype(np.int64) + voff)
        hn_l.append(unit(p['nrm'].astype(np.float32)) if 'nrm' in p else np.zeros((len(p['pos']), 3), np.float32))
        voff += len(p['pos'])
    hp = np.concatenate(hp_l); hix = np.concatenate(hix_l); hn = np.concatenate(hn_l)
    hs = o3d.t.geometry.RaycastingScene(); hs.add_triangles(O(hp), O(hix.astype(np.uint32))); hnf = hn[hix]
    allp = np.concatenate([p['pos'] for p in parts]); mm = float(os.environ['CAR_MM']) / float(np.ptp(allp[:, 0])); mark('load')   # source units -> mm
    replace, rep = {}, {'in': lowp, 'high': highp, 'out': outp, 'parts': {}}
    for node in J['nodes']:
        if 'mesh' not in node: continue
        prim = J['meshes'][node['mesh']]['primitives'][0]; mat = J['materials'][prim['material']] if 'material' in prim else {}
        if 'normalTexture' not in mat or (only and node.get('name', '') not in only): continue
        low = next(p for p in parts if p['name'] == node.get('name', ''))
        img_i = J['textures'][mat['normalTexture']['index']]['source']; view = J['images'][img_i]['bufferView']
        v = J['bufferViews'][view]; o = v.get('byteOffset', 0); old = Bn[o:o + v['byteLength']]
        from PIL import Image; import io
        Wd, Hd = Image.open(io.BytesIO(old)).size
        pitch = lambda: math.sqrt(area_mm2 / (uv_area * Wd * Hd))
        e1, e2 = low['pos'][low['idx'][:, 1]] - low['pos'][low['idx'][:, 0]], low['pos'][low['idx'][:, 2]] - low['pos'][low['idx'][:, 0]]
        area_mm2 = np.linalg.norm(np.cross(e1, e2), axis=1).sum() / 2 * mm ** 2
        u1, u2 = low['uv'][low['idx'][:, 1]] - low['uv'][low['idx'][:, 0]], low['uv'][low['idx'][:, 2]] - low['uv'][low['idx'][:, 0]]
        uv_area = np.abs(u1[:, 0] * u2[:, 1] - u1[:, 1] * u2[:, 0]).sum() / 2
        while pitch() > PITCH_MM and max(Wd, Hd) * 2 <= MAX_SIDE: Wd, Hd = Wd * 2, Hd * 2
        T, Bt = frames.vertex_frames(low['pos'], low['nrm'], low['uv'], low['idx']); mark('frames')
        img, cov, miss, share = bake(low, T, Bt, hs, hnf, Wd, Hd); mark('bake')
        if miss > MAX_FALLBACK:
            sys.exit(f'normalbake: {miss:.1%} of {node.get("name")} texels found no agreeing high surface (limit {MAX_FALLBACK:.0%}): '
                     f'{highp} is not the source of {lowp}, or they are not in one frame')
        replace[view] = png16.write(np.round((img * 0.5 + 0.5) * 65535).astype(np.uint16)); mark('encode')
        rep['parts'][node.get('name', '')] = {'texture_px': [Wd, Hd], 'pitch_mm': round(pitch(), 2), 'texels': int(cov.sum()), 'fallback': round(miss, 4), 'supersampled': round(share, 4), 'png_bytes': len(replace[view])}
    if not replace: sys.exit(f'normalbake: {lowp} has no part with a normal map')
    glbw.save(outp, J, Bn, replace); mark('write')
    rep['phases_s'] = ph; rep['seconds'] = round(time.time() - t0, 1)
    json.dump(rep, open(os.path.splitext(outp)[0] + '.json', 'w'), indent=1); print(json.dumps(rep))

if __name__ == '__main__':
    a = sys.argv[1:]; only = None
    if '--parts' in a: i = a.index('--parts'); only = set(a[i + 1].split(',')); a = a[:i] + a[i + 2:]
    if len(a) != 3: sys.exit('usage: normalbake.py <car-packed.glb> <high.glb> <out.glb> [--parts outside,...]')
    main(*a, only=only)
