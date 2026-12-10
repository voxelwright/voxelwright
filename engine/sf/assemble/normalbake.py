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
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d
from scipy import ndimage
import glbio, glbw, glbx, frames, png16

CAGE, RAY = 0.003, 0.012      # source units, as reduce_fast.py's transfer
AGREE = 0.5                   # a hit counts when the high normal is within 60 deg of the low normal
MAX_FALLBACK = 0.05           # more texels than this with no agreeing hit: the high mesh is not this car's source
SS, EDGE_DEG = int(os.environ.get('NORMALBAKE_SS', '3')), float(os.environ.get('NORMALBAKE_EDGE_DEG', '3'))   # footprint samples a side, on texels whose high normal turns more than EDGE_DEG from a neighbour's
O = o3d.core.Tensor

def unit(v): return v / np.linalg.norm(v, axis=-1, keepdims=True).clip(1e-12)

def bake(low, T, B, hs, hn, hix, W, H):
    """Tangent-space normals [H, W, 3] (unit) and the covered mask, for one part."""
    lp, li, luv, ln = low['pos'], low['idx'], low['uv'], low['nrm']
    us = o3d.t.geometry.RaycastingScene(); us.add_triangles(O(np.c_[luv, np.zeros(len(luv))].astype(np.float32)), O(li.astype(np.uint32)))
    ys, xs = np.mgrid[0:H, 0:W]; xs = xs.ravel().astype(np.float64); ys = ys.ravel().astype(np.float64)
    def on_layout(dx, dy):   # the low triangle and barycentrics under each texel's point (dx, dy) texels off its centre
        tc = np.c_[(xs + .5 + dx) / W, (ys + .5 + dy) / H]
        r = us.cast_rays(O(np.c_[tc, np.ones(len(tc)), np.zeros((len(tc), 2)), -np.ones(len(tc))].astype(np.float32)))
        fid = r['primitive_ids'].numpy(); inside = fid != us.INVALID_ID; bb = r['primitive_uvs'].numpy()[inside].astype(np.float64)
        return np.nonzero(inside)[0], li[fid[inside].astype(np.int64)], np.stack([1 - bb[:, 0] - bb[:, 1], bb[:, 0], bb[:, 1]], 1)[:, :, None]
    def high(tri, w):   # the high surface's interpolated normal (unit) under points of the low surface, and the share with no agreeing hit
        X = (lp[tri] * w).sum(1); N = unit((ln[tri] * w).sum(1))
        best = np.full(len(X), np.inf); bf = np.zeros(len(X), np.int64); bu = np.zeros((len(X), 2))
        for sgn, tmax in ((1, CAGE), (-1, RAY)):
            rr = hs.cast_rays(O(np.c_[X, sgn * N].astype(np.float32)))
            th = rr['t_hit'].numpy().astype(np.float64); pf = rr['primitive_ids'].numpy().astype(np.int64); pb = rr['primitive_uvs'].numpy()
            ok = np.isfinite(th) & (th <= tmax); k = np.nonzero(ok)[0]
            nn = (hn[hix[pf[k]]] * np.c_[1 - pb[k].sum(1), pb[k]][:, :, None]).sum(1)
            good = np.zeros(len(X), bool); good[k] = (nn * N[k]).sum(1) > AGREE * np.linalg.norm(nn, axis=1)
            take = good & (th < best); best[take] = th[take]; bf[take] = pf[take]; bu[take] = pb[take]
        miss = ~np.isfinite(best)
        if miss.any():
            c = hs.compute_closest_points(O(X[miss].astype(np.float32))); bf[miss] = c['primitive_ids'].numpy(); bu[miss] = c['primitive_uvs'].numpy()
        return unit((hn[hix[bf]] * np.c_[1 - bu.sum(1), bu][:, :, None]).sum(1)), float(miss.mean())
    at, tri, w = on_layout(0.0, 0.0)
    Hn, m0 = high(tri, w)
    # Where the high normal turns fast (gaps, creases, trim edges) a texel's normal is the mean of the high normals over its footprint
    # (SS x SS points), not the one under its centre: a gap narrower than a texel, point-sampled, lands on one wall or the other from
    # texel to texel, and filtered it draws a row of beads. Elsewhere one sample is the mean. The points' barycentrics extend the
    # centre's low triangle (its UV Jacobian), so no other layout ray is cast.
    G = np.zeros((H * W, 3)); G[at] = Hn; G = G.reshape(H, W, 3); cv = np.zeros(H * W, bool); cv[at] = True; cv = cv.reshape(H, W)
    turn = np.zeros((H, W))
    for ax in (0, 1):
        for sh in (1, -1):
            nb = np.roll(G, sh, ax); ok = cv & np.roll(cv, sh, ax)
            turn = np.maximum(turn, np.where(ok, np.degrees(np.arccos(np.clip((G * nb).sum(-1), -1, 1))), 0))
    fast = ndimage.binary_dilation(turn > EDGE_DEG).ravel()[at]; sel = np.nonzero(fast)[0]
    if len(sel):
        uvt = luv[tri[sel]].astype(np.float64); J = np.stack([uvt[:, 1] - uvt[:, 0], uvt[:, 2] - uvt[:, 0]], 2)   # d uv / d (b1, b2)
        ok = np.abs(np.linalg.det(J)) > 1e-14; Ji = np.zeros_like(J); Ji[ok] = np.linalg.inv(J[ok])
        acc = np.zeros((len(sel), 3)); ws = w[sel, :, 0]
        for i in range(SS):
            for j in range(SS):
                d = Ji @ np.array([((i + .5) / SS - .5) / W, ((j + .5) / SS - .5) / H])
                wb = ws.copy(); wb[:, 1:] += d; wb[:, 0] -= d.sum(1)
                acc += high(tri[sel], wb[:, :, None])[0]
        Hn[sel] = unit(acc)
    Ni = (ln[tri] * w).sum(1)
    M = np.stack([(T[tri] * w).sum(1), (B[tri] * w).sum(1), Ni], 2)   # columns T, B, N as the page interpolates them
    tn = unit(np.linalg.solve(M, Hn[:, :, None])[:, :, 0])
    img = np.zeros((H * W, 3)); img[:, 2] = 1; img[at] = tn; cov = np.zeros(H * W, bool); cov[at] = True
    img = img.reshape(H, W, 3); cov = cov.reshape(H, W)
    _, (iy, ix) = ndimage.distance_transform_edt(~cov, return_indices=True)
    return img[iy, ix], cov, m0, float(fast.mean())

def main(lowp, highp, outp, only=None):
    t0 = time.time(); ph = {}; last = [t0]
    def mark(k): now = time.time(); ph[k] = round(now - last[0], 2); last[0] = now
    J, Bn = glbw.load(lowp); parts = glbx.read(lowp, images=False)
    hm = glbio.read(highp, want_image=False)
    hp = hm['pos'].astype(np.float32); hix = hm['idx'].astype(np.int64); hn = unit(hm['nrm'].astype(np.float64))
    hs = o3d.t.geometry.RaycastingScene(); hs.add_triangles(O(hp), O(hix.astype(np.uint32))); mark('load')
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
        T, Bt = frames.vertex_frames(low['pos'], low['nrm'], low['uv'], low['idx']); mark('frames')
        img, cov, miss, share = bake(low, T, Bt, hs, hn, hix, Wd, Hd); mark('bake')
        if miss > MAX_FALLBACK:
            sys.exit(f'normalbake: {miss:.1%} of {node.get("name")} texels found no agreeing high surface (limit {MAX_FALLBACK:.0%}): '
                     f'{highp} is not the source of {lowp}, or they are not in one frame')
        replace[view] = png16.write(np.round((img * 0.5 + 0.5) * 65535).astype(np.uint16)); mark('encode')
        rep['parts'][node.get('name', '')] = {'texture_px': [Wd, Hd], 'texels': int(cov.sum()), 'fallback': round(miss, 4), 'supersampled': round(share, 4), 'png_bytes': len(replace[view])}
    if not replace: sys.exit(f'normalbake: {lowp} has no part with a normal map')
    glbw.save(outp, J, Bn, replace); mark('write')
    rep['phases_s'] = ph; rep['seconds'] = round(time.time() - t0, 1)
    json.dump(rep, open(os.path.splitext(outp)[0] + '.json', 'w'), indent=1); print(json.dumps(rep))

if __name__ == '__main__':
    a = sys.argv[1:]; only = None
    if '--parts' in a: i = a.index('--parts'); only = set(a[i + 1].split(',')); a = a[:i] + a[i + 2:]
    if len(a) != 3: sys.exit('usage: normalbake.py <car-packed.glb> <high.glb> <out.glb> [--parts outside,...]')
    main(*a, only=only)
