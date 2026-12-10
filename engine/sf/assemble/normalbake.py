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
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d
from scipy import ndimage
import glbio, glbw, glbx, frames, png16

CAGE, RAY = 0.003, 0.012      # source units, as reduce_fast.py's transfer
AGREE = 0.5                   # a hit counts when the high normal is within 60 deg of the low normal
MAX_FALLBACK = 0.05           # more texels than this with no agreeing hit: the high mesh is not this car's source
O = o3d.core.Tensor

def unit(v): return v / np.linalg.norm(v, axis=-1, keepdims=True).clip(1e-12)

def bake(low, T, B, hs, hn, hix, W, H):
    """Tangent-space normals [H, W, 3] (unit) and the covered mask, for one part."""
    lp, li, luv, ln = low['pos'], low['idx'], low['uv'], low['nrm']
    us = o3d.t.geometry.RaycastingScene(); us.add_triangles(O(np.c_[luv, np.zeros(len(luv))].astype(np.float32)), O(li.astype(np.uint32)))
    ys, xs = np.mgrid[0:H, 0:W]; tc = np.c_[(xs.ravel() + .5) / W, (ys.ravel() + .5) / H]
    r = us.cast_rays(O(np.c_[tc, np.ones(len(tc)), np.zeros((len(tc), 2)), -np.ones(len(tc))].astype(np.float32)))
    fid = r['primitive_ids'].numpy(); inside = fid != us.INVALID_ID; at = np.nonzero(inside)[0]
    f = fid[inside].astype(np.int64); bb = r['primitive_uvs'].numpy()[inside].astype(np.float64)
    w = np.stack([1 - bb[:, 0] - bb[:, 1], bb[:, 0], bb[:, 1]], 1)[:, :, None]; tri = li[f]
    X = (lp[tri] * w).sum(1); Ni = (ln[tri] * w).sum(1); N = unit(Ni)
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
    hw = np.c_[1 - bu.sum(1), bu][:, :, None]; Hn = unit((hn[hix[bf]] * hw).sum(1))
    M = np.stack([(T[tri] * w).sum(1), (B[tri] * w).sum(1), Ni], 2)   # columns T, B, N as the page interpolates them
    tn = unit(np.linalg.solve(M, Hn[:, :, None])[:, :, 0])
    img = np.zeros((H * W, 3)); img[:, 2] = 1; img[at] = tn; cov = np.zeros(H * W, bool); cov[at] = True
    img = img.reshape(H, W, 3); cov = cov.reshape(H, W)
    _, (iy, ix) = ndimage.distance_transform_edt(~cov, return_indices=True)
    return img[iy, ix], cov, float(miss.mean())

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
        img, cov, miss = bake(low, T, Bt, hs, hn, hix, Wd, Hd); mark('bake')
        if miss > MAX_FALLBACK:
            sys.exit(f'normalbake: {miss:.1%} of {node.get("name")} texels found no agreeing high surface (limit {MAX_FALLBACK:.0%}): '
                     f'{highp} is not the source of {lowp}, or they are not in one frame')
        replace[view] = png16.write(np.round((img * 0.5 + 0.5) * 65535).astype(np.uint16)); mark('encode')
        rep['parts'][node.get('name', '')] = {'texture_px': [Wd, Hd], 'texels': int(cov.sum()), 'fallback': round(miss, 4), 'png_bytes': len(replace[view])}
    if not replace: sys.exit(f'normalbake: {lowp} has no part with a normal map')
    glbw.save(outp, J, Bn, replace); mark('write')
    rep['phases_s'] = ph; rep['seconds'] = round(time.time() - t0, 1)
    json.dump(rep, open(os.path.splitext(outp)[0] + '.json', 'w'), indent=1); print(json.dumps(rep))

if __name__ == '__main__':
    a = sys.argv[1:]; only = None
    if '--parts' in a: i = a.index('--parts'); only = set(a[i + 1].split(',')); a = a[:i] + a[i + 2:]
    if len(a) != 3: sys.exit('usage: normalbake.py <car-packed.glb> <high.glb> <out.glb> [--parts outside,...]')
    main(*a, only=only)
