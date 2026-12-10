# Seam fairing (#951): smooth and Nyquist-bandlimit a reduced car's normal map and gap colour ALONG its seams
# (panel gaps, character lines, lamp and trim borders), directly from the faired high-resolution source mesh.
#   python -I seamfair.py <in.glb> <out.glb> [--high <body-faired.glb>] [--packed-normal <outside-normal.png>]
#                         [--along-mm 10] [--across-mm 3] [--no-colour] [--route uncut|twomesh]
# Runs by default on the uncut route (set VW_SEAMFAIR=off to copy through; run.mjs tracks the toggle in seamfair-mode.txt
# so switching it reruns seamfair and downstream nodes). The two-mesh route was not measured and is always copied through.
#
# Why high-mesh anisotropic resampling + extrapolated seam gutters (#951 Round 7-8):
# 1. Round 7 proved that a sub-texel panel groove (walls ~1.83 mm out) point-sampled onto a 3.65 mm 2048 px map aliases
#    to 3.46 deg wobble even when analytically smooth. Filtering the already-aliased 3.65 mm map (Round 6) cannot beat
#    that floor. Resampling directly from `--high` with an anisotropic stencil (sigma --along-mm along the curved seam,
#    sigma --across-mm across it) removes generator wobble along the seam and bandlimits the cross-profile to Nyquist,
#    with an adaptive energy-preserving gain so narrow symmetric V-grooves keep their turn across.
# 2. xatlas cuts UV charts along sharp seams and excises recessed groove strips into 1-texel ribbons, leaving 1-texel
#    uncovered slits right down panel gaps. Nearest-texel gutter clamping stepped normals by up to 24 deg per texel at
#    every row crossing. Uncovered texels within 2.5 px of a seam texel are extrapolated in 3D from their chart's nearest
#    triangle and evaluated with the same high-mesh stencil in that chart's tangent frame.
# 3. Seam detection uses `--packed-normal` (which retains creases `paint` flattened on flat-paint cars like the Rove)
#    plus a black-top-hat dark-valley cue (0 on flat livery steps like the patrol's lettering, >0 only on dark grooves).
#    Same-side normal filtering and tangent-plane tensor projection prevent opposite-face mixing and crease collapse, and
#    low-coherence corners/T-junctions fall back smoothly to isotropic bandlimiting instead of dropping back to flat paint.
# Fallback: without `--high` (used by the synthetic single-GLB self-test), runs the surface-only along-seam filter.
import sys, os, io, json, time, shutil

def side(p): return os.path.splitext(p)[0] + '.json'

if __name__ == '__main__':
    _a = sys.argv[1:]
    _route = _a[_a.index('--route') + 1] if '--route' in _a else 'uncut'
    if _route != 'uncut' or os.environ.get('VW_SEAMFAIR') == 'off':
        shutil.copyfile(_a[0], _a[1])
        json.dump({'in': _a[0], 'out': _a[1], 'skipped': True, 'route': _route}, open(side(_a[1]), 'w'))
        sys.exit(0)

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage
from scipy.spatial import cKDTree
from PIL import Image
import glbx, glbw
from zebra import tangents as low_tangents
from smoothshade import raster
Image.MAX_IMAGE_PIXELS = None

CAR_MM = float(os.environ['CAR_MM'])
GRAD_MM, DIR_MM, SAME_SIDE = 6.0, 14.0, 0.75
MIN_DEG_PER_MM, EXPAND_MM, GUTTER_PX = 1.5, 8.5, 2.5
CAGE_MM, RAY_MM, AGREE = 18.5, 69.0, 0.15   # physical mm limits; AGREE=0.15 (81 deg) keeps steep gap walls while rejecting opposite shells
TARGET_ENERGY, MAX_GAIN = 0.95, 2.3

def unit(v): return v / np.linalg.norm(v, axis=-1, keepdims=True).clip(1e-12)

def high_tangents(pos_, idx_, uv_, n):
    uv_ = uv_.astype(np.float64).copy(); uv_[:, 1] = 1 - uv_[:, 1]; pos_ = pos_.astype(np.float64)
    e1 = pos_[idx_[:, 1]] - pos_[idx_[:, 0]]; e2 = pos_[idx_[:, 2]] - pos_[idx_[:, 0]]
    d1 = uv_[idx_[:, 1]] - uv_[idx_[:, 0]]; d2 = uv_[idx_[:, 2]] - uv_[idx_[:, 0]]
    det = d1[:, 0] * d2[:, 1] - d2[:, 0] * d1[:, 1]
    r = np.where(np.abs(det) > 1e-20, 1 / np.where(det == 0, 1, det), 0)[:, None]
    Tf = (e1 * d2[:, 1:2] - e2 * d1[:, 1:2]) * r; Bf = (e2 * d1[:, 0:1] - e1 * d2[:, 0:1]) * r
    vt = np.zeros_like(pos_); vb = np.zeros_like(pos_)
    for k in range(3):
        for j in range(3):
            vt[:, j] += np.bincount(idx_[:, k], Tf[:, j], len(pos_))
            vb[:, j] += np.bincount(idx_[:, k], Bf[:, j], len(pos_))
    vt -= n * (vt * n).sum(1, keepdims=True); vt = unit(vt)
    s = np.where((np.cross(n, vt) * vb).sum(1) < 0, -1.0, 1.0)
    return vt, s

def sample_img(img, uvs):
    H, W = img.shape[:2]; x = (uvs[:, 0] % 1) * W - 0.5; y = (uvs[:, 1] % 1) * H - 0.5
    x0 = np.floor(x).astype(int); y0 = np.floor(y).astype(int); fx = (x - x0)[:, None]; fy = (y - y0)[:, None]
    g = lambda yy, xx: img[np.clip(yy, 0, H - 1), np.clip(xx, 0, W - 1)].astype(np.float32)
    return (g(y0, x0) * (1 - fx) + g(y0, x0 + 1) * fx) * (1 - fy) + (g(y0 + 1, x0) * (1 - fx) + g(y0 + 1, x0 + 1) * fx) * fy

def tensor_subset(tree, P, F, nv, idx_sub, grad_mm=GRAD_MM, same_side=SAME_SIDE, chunk=200000):
    """Per-texel 3x3 gradient tensor of field F over same-side surface neighbours within grad_mm."""
    n = len(idx_sub); S = np.zeros((n, 3, 3), np.float32)
    for a in range(0, n, chunk):
        b = min(n, a + chunk); ids = idx_sub[a:b]
        d, j = tree.query(P[ids], k=16, distance_upper_bound=grad_mm, workers=-1)
        ok = np.isfinite(d); j = np.where(ok, j, ids[:, None])
        ok &= (nv[j] * nv[ids, None]).sum(-1) > same_side
        dp = P[j] - P[ids, None]
        dp -= nv[ids, None] * (dp * nv[ids, None]).sum(-1, keepdims=True)
        dp *= ok[..., None]
        dF = (F[j] - F[ids, None]) * ok[..., None]
        A = np.einsum('nki,nkj->nij', dp, dp) + np.eye(3)[None] * 1e-3
        Bm = np.einsum('nki,nkc->nic', dp, dF)
        G = np.linalg.solve(A, Bm)
        S[a:b] = np.einsum('nic,njc->nij', G, G)
    return S

def average_subset(tree, P, S_full, nv, idx_sub, dir_mm=DIR_MM, same_side=SAME_SIDE, chunk=200000):
    n = len(idx_sub); out = np.zeros((n, 3, 3), np.float32)
    for a in range(0, n, chunk):
        b = min(n, a + chunk); ids = idx_sub[a:b]
        d, j = tree.query(P[ids], k=32, distance_upper_bound=dir_mm, workers=-1)
        ok = np.isfinite(d); j = np.where(ok, j, ids[:, None])
        ok &= (nv[j] * nv[ids, None]).sum(-1) > same_side
        w = np.exp(-0.5 * (np.where(ok, d, 0) / (dir_mm / 2)) ** 2) * ok
        out[a:b] = np.einsum('nk,nkij->nij', w, S_full[j]) / w.sum(1).clip(1e-12)[:, None, None]
    return out

def tangent_eig(S_sub, n_sub):
    """Project 3x3 tensors into each texel's tangent plane (I - n n^T) S (I - n n^T) and eigendecompose."""
    Sn = np.einsum('nij,nj->ni', S_sub, n_sub); nSn = (n_sub * Sn).sum(1)
    ST = S_sub - n_sub[:, :, None] * Sn[:, None, :] - Sn[:, :, None] * n_sub[:, None, :] + nSn[:, None, None] * n_sub[:, :, None] * n_sub[:, None, :]
    return np.linalg.eigh(ST.astype(np.float64))

def extrap_bary(uv_tri, pt_uv):
    """Exact barycentrics of 2D points pt_uv (N,2) relative to triangles uv_tri (N,3,2)."""
    pa, pb, pc = uv_tri[:, 0], uv_tri[:, 1], uv_tri[:, 2]
    d = (pb[:, 1] - pc[:, 1]) * (pa[:, 0] - pc[:, 0]) + (pc[:, 0] - pb[:, 0]) * (pa[:, 1] - pc[:, 1])
    ok = np.abs(d) > 1e-12; ds = np.where(ok, d, 1.0)
    l0 = ((pb[:, 1] - pc[:, 1]) * (pt_uv[:, 0] - pc[:, 0]) + (pc[:, 0] - pb[:, 0]) * (pt_uv[:, 1] - pc[:, 1])) / ds
    l1 = ((pc[:, 1] - pa[:, 1]) * (pt_uv[:, 0] - pc[:, 0]) + (pa[:, 0] - pc[:, 0]) * (pt_uv[:, 1] - pc[:, 1])) / ds
    return np.stack([l0, l1, 1.0 - l0 - l1], 1), ok

def run_surface_only(inp, outp, along_mm=6.0, colour=True):
    """Single-GLB fallback when --high is not given (used by synthetic self-tests)."""
    if not (np.isfinite(along_mm) and along_mm > 0): sys.exit(f'seamfair: --along-mm must be finite and > 0 (got {along_mm})')
    t0 = time.time(); J, B = glbw.load(inp); parts = glbx.read(inp)
    body = next((p for p in parts if p.get('nmap') is not None), None)
    if body is None: sys.exit(f'seamfair: {inp} has no part with a normal map')
    allp = np.concatenate([p['pos'] for p in parts]); lo, hi = allp.min(0), allp.max(0); MM = CAR_MM / (hi - lo)[0]
    node = next((nd for nd in J['nodes'] if nd.get('name') == body['name']), J['nodes'][0])
    mat = J['materials'][J['meshes'][node['mesh']]['primitives'][0]['material']]
    nm = body['nmap']; H, W = nm.shape[:2]
    col_i = J['textures'][mat['pbrMetallicRoughness']['baseColorTexture']['index']]['source']
    nm_i = J['textures'][mat['normalTexture']['index']]['source']
    low_tangents(body)
    tri, bary = raster(body['uv'], body['idx'], W, H); cov = tri >= 0; tt = body['idx'][tri[cov]]; bb = bary[cov]
    interp = lambda attr: attr[tt[:, 0]] * bb[:, 0:1] + attr[tt[:, 1]] * bb[:, 1:2] + attr[tt[:, 2]] * bb[:, 2:3]
    P = interp(body['pos']) * MM; nv = unit(interp(body['nrm']))
    t = interp(body['tan']); t = unit(t - nv * (t * nv).sum(1, keepdims=True)); bt = np.cross(nv, t) * body['tsign'][tt[:, 0], None]
    tn = nm[cov] * 2 - 1; N = unit(t * tn[:, 0:1] + bt * tn[:, 1:2] + nv * tn[:, 2:3]); D = N - nv
    col = body['col']
    if col.shape[:2] != (H, W): col = np.asarray(Image.fromarray((col * 255).astype(np.uint8)).resize((W, H), Image.BILINEAR), np.float32) / 255.0
    C = col[cov].astype(np.float64); lum = C @ np.array([0.2126, 0.7152, 0.0722])
    dist_g, idx_g = ndimage.distance_transform_edt(~cov, return_indices=True)
    lum_2d = np.zeros((H, W), np.float32); lum_2d[cov] = lum; lum_f = lum_2d[idx_g[0], idx_g[1]]
    dp_2d = np.zeros((H, W, 3), np.float32); dp_2d[cov] = D; dp_f = dp_2d[idx_g[0], idx_g[1]]
    d_nm_cov = np.sqrt(sum((ndimage.maximum_filter(dp_f[..., c], 5) - ndimage.minimum_filter(dp_f[..., c], 5)) ** 2 for c in range(3)))[cov]
    valley = np.where(d_nm_cov >= 0.05, np.clip(ndimage.grey_closing(lum_f, size=(7, 7))[cov] - lum, 0, 1), 0.0)
    tree = cKDTree(P); all_idx = np.arange(len(P))
    S = average_subset(tree, P, tensor_subset(tree, P, np.concatenate([D, valley[:, None] * 0.6], 1), nv, all_idx), nv, all_idx, dir_mm=10.0)
    ev, evec = tangent_eig(S, nv); l1, l2 = ev[..., 2].clip(0), ev[..., 1].clip(0)
    strength = np.degrees(np.sqrt(l1)); coh = (l1 - l2) / np.maximum(l1 + l2, 1e-12)
    w = np.clip((strength - 1.0) / 1.0, 0, 1) * np.clip((coh - 0.5) / 0.25, 0, 1)
    sel = np.nonzero(w > 0)[0]; along = unit(np.cross(nv[sel], evec[sel, :, 2]))
    steps = np.arange(-2 * along_mm, 2 * along_mm + 1e-9, max(1.0, along_mm / 3)); gw = np.exp(-0.5 * (steps / along_mm) ** 2)
    accD = np.zeros((len(sel), 3)); accC = np.zeros((len(sel), 3)); accw = np.zeros(len(sel))
    for s, ws in zip(steps, gw):
        d, j = tree.query(P[sel] + along * s, k=1, distance_upper_bound=3.0, workers=-1)
        ok = np.isfinite(d); j = np.where(ok, j, 0); ok &= (nv[j] * nv[sel]).sum(1) > SAME_SIDE
        accD += ws * ok[:, None] * D[j]; accC += ws * ok[:, None] * C[j]; accw += ws * ok
    Dn = D.copy(); Cn = C.copy(); ws_ = w[sel][:, None]
    Dn[sel] = D[sel] * (1 - ws_) + accD / accw[:, None].clip(1e-9) * ws_
    if colour:
        wc_ = ws_ * (valley[sel] > 0.05)[:, None]
        Cn[sel] = C[sel] * (1 - wc_) + accC / accw[:, None].clip(1e-9) * wc_
    Nn = unit(nv + Dn); tn2 = np.stack([(Nn * t).sum(1), (Nn * bt).sum(1), (Nn * nv).sum(1)], 1)
    near_g = dist_g <= 4
    def fill(img, vals):
        out = img.copy(); out[cov] = vals; out[near_g & ~cov] = out[idx_g[0][near_g & ~cov], idx_g[1][near_g & ~cov]]; return out
    replace = {}
    def put(img_i, arr):
        png = io.BytesIO(); Image.fromarray(np.clip(np.round(arr * 255), 0, 255).astype(np.uint8)).save(png, 'PNG')
        replace[J['images'][img_i]['bufferView']] = png.getvalue()
    put(nm_i, fill(nm, (tn2 + 1) / 2))
    if colour:
        col2 = fill(col.astype(np.float64), Cn)
        if body['col'].shape[:2] != (H, W): col2 = np.asarray(Image.fromarray(np.clip(np.round(col2 * 255), 0, 255).astype(np.uint8)).resize(body['col'].shape[1::-1], Image.BILINEAR), np.float32) / 255.0
        put(col_i, col2)
    glbw.save(outp, J, B, replace)
    rep = {'in': inp, 'out': outp, 'mode': 'surface', 'along_mm': along_mm, 'colour': colour, 'texels': int(cov.sum()),
           'texels_faired': int(len(sel)), 'seconds': round(time.time() - t0, 1)}
    json.dump(rep, open(side(outp), 'w'), indent=1); print(json.dumps(rep))
    return rep

def run(inp, outp, high_glb=None, packed_normal=None, along_mm=10.0, across_mm=3.0, colour=True):
    if not (np.isfinite(along_mm) and along_mm > 0): sys.exit(f'seamfair: --along-mm must be finite and > 0 (got {along_mm})')
    if not (np.isfinite(across_mm) and across_mm > 0): sys.exit(f'seamfair: --across-mm must be finite and > 0 (got {across_mm})')
    if not high_glb: return run_surface_only(inp, outp, along_mm=min(along_mm, 6.0), colour=colour)
    import open3d as o3d, glbio
    O = o3d.core.Tensor; t0 = time.time()
    # Validate explicit --high upfront so missing or malformed high meshes fail fast even on seamless panels
    if not os.path.isfile(high_glb): sys.exit(f'seamfair: --high {high_glb} does not exist')
    try:
        hm = glbio.read(high_glb, want_image=colour, want_normal=True)
    except (KeyError, IndexError):
        try: hm = glbio.read(high_glb, want_image=False, want_normal=True)
        except (KeyError, IndexError): hm = glbio.read(high_glb, want_image=False, want_normal=False)
    hp, hn, hix = hm.get('pos'), hm.get('nrm'), hm.get('idx')
    if hp is None or hn is None or hix is None or not len(hp) or not len(hix):
        sys.exit(f'seamfair: --high {high_glb} missing required position, normal, or index data')
    huv, hcol, hnmp = hm.get('uv'), hm.get('img'), hm.get('nimg')
    J, B = glbw.load(inp); parts = glbx.read(inp)
    body = next((p for p in parts if p.get('nmap') is not None), None)
    if body is None: sys.exit(f'seamfair: {inp} has no part with a normal map')
    allp = np.concatenate([p['pos'] for p in parts]); lo, hi = allp.min(0), allp.max(0); MM = CAR_MM / (hi - lo)[0]
    node = next((nd for nd in J['nodes'] if nd.get('name') == body['name']), J['nodes'][0])
    mat = J['materials'][J['meshes'][node['mesh']]['primitives'][0]['material']]
    nm_smooth = body['nmap']; H, W = nm_smooth.shape[:2]
    if packed_normal:
        nm_pack = np.asarray(Image.open(packed_normal).convert('RGB'), np.float32) / 255.0
        if nm_pack.shape[:2] != (H, W):
            sys.exit(f'seamfair: --packed-normal {packed_normal} size {nm_pack.shape[:2]} != normal map size {(H, W)}')
    else:
        nm_pack = nm_smooth
    col_i = J['textures'][mat['pbrMetallicRoughness']['baseColorTexture']['index']]['source']
    nm_i = J['textures'][mat['normalTexture']['index']]['source']
    low_tangents(body)

    tri, bary = raster(body['uv'], body['idx'], W, H); cov = tri >= 0
    cov_idx_map = np.full((H, W), -1, np.int64); cov_idx_map[cov] = np.arange(cov.sum())
    tt = body['idx'][tri[cov]]; bb = bary[cov]
    interp = lambda attr: attr[tt[:, 0]] * bb[:, 0:1] + attr[tt[:, 1]] * bb[:, 1:2] + attr[tt[:, 2]] * bb[:, 2:3]
    P = interp(body['pos']) * MM; nv = unit(interp(body['nrm']))
    t = interp(body['tan']); t = unit(t - nv * (t * nv).sum(1, keepdims=True))
    bt = np.cross(nv, t) * body['tsign'][tt[:, 0], None]

    tn_pack = nm_pack[cov] * 2 - 1; N_pack = unit(t * tn_pack[:, 0:1] + bt * tn_pack[:, 1:2] + nv * tn_pack[:, 2:3]); D_pack = N_pack - nv
    tn_sm = nm_smooth[cov] * 2 - 1; N_sm = unit(t * tn_sm[:, 0:1] + bt * tn_sm[:, 1:2] + nv * tn_sm[:, 2:3])
    col = body['col']
    if col.shape[:2] != (H, W): col = np.asarray(Image.fromarray((col * 255).astype(np.uint8)).resize((W, H), Image.BILINEAR), np.float32) / 255.0
    C_sm = col[cov].astype(np.float64); lum = C_sm @ np.array([0.2126, 0.7152, 0.0722])

    # Black top-hat dark-valley cue gated by local normal turn (d_nm >= 0.05) so thin painted pinstripes on flat paint
    # are never mistaken for recessed panel gaps, while genuine dark grooves keep full valley weight.
    dist_g, idx_g = ndimage.distance_transform_edt(~cov, return_indices=True)
    lum_2d = np.zeros((H, W), np.float32); lum_2d[cov] = lum; lum_filled = lum_2d[idx_g[0], idx_g[1]]

    dp_2d = np.zeros((H, W, 3), np.float32); dp_2d[cov] = D_pack; dp_f = dp_2d[idx_g[0], idx_g[1]]
    d_nm = np.sqrt(sum((ndimage.maximum_filter(dp_f[..., c], 5) - ndimage.minimum_filter(dp_f[..., c], 5)) ** 2 for c in range(3)))
    valley = np.where(d_nm[cov] >= 0.05, np.clip(ndimage.grey_closing(lum_filled, size=(7, 7))[cov] - lum, 0, 1), 0.0)
    d_lu = ndimage.maximum_filter(lum_filled, 5) - ndimage.minimum_filter(lum_filled, 5)
    cand_2d = cov & ((d_nm > 0.05) | (d_lu > 0.06) | ndimage.binary_dilation(~cov, iterations=3))
    cand_idx = cov_idx_map[cand_2d]

    tree = cKDTree(P)
    F_grad = np.concatenate([D_pack, valley[:, None] * 0.6], 1)
    S_full = np.zeros((len(P), 3, 3), np.float32)
    S_full[cand_idx] = tensor_subset(tree, P, F_grad, nv, cand_idx)
    S_avg = np.zeros((len(P), 3, 3), np.float32)
    S_avg[cand_idx] = average_subset(tree, P, S_full, nv, cand_idx)

    ev, evec = tangent_eig(S_avg[cand_idx], nv[cand_idx])
    l1, l2 = ev[..., 2].clip(0), ev[..., 1].clip(0)
    strength_deg = np.zeros(len(P), np.float32); coh = np.zeros(len(P), np.float32); along_dir = np.zeros((len(P), 3), np.float64)
    strength_deg[cand_idx] = np.degrees(np.sqrt(l1)); coh[cand_idx] = (l1 - l2) / np.maximum(l1 + l2, 1e-12)
    along_dir[cand_idx] = unit(np.cross(nv[cand_idx], evec[..., 2]))

    core = (strength_deg >= MIN_DEG_PER_MM) | (valley > 0.08); core_gap = valley > 0.08
    core_idx = np.nonzero(core)[0]
    if not len(core_idx):
        shutil.copyfile(inp, outp)
        rep = {'in': inp, 'out': outp, 'mode': 'high', 'texels': int(cov.sum()), 'texels_faired': 0, 'seconds': round(time.time() - t0, 1)}
        json.dump(rep, open(side(outp), 'w'), indent=1); print(json.dumps(rep)); return rep

    core_tree = cKDTree(P[core_idx])
    d_seam, j_seam = core_tree.query(P, k=1, distance_upper_bound=EXPAND_MM, workers=-1)
    near_seam = np.isfinite(d_seam); j_safe = np.where(near_seam, j_seam, 0)
    near_seam &= (nv * nv[core_idx[j_safe]]).sum(1) > SAME_SIDE
    w_dist = np.clip((EXPAND_MM - np.where(near_seam, d_seam, 999)) / 3.0, 0, 1) * near_seam
    w_seam = np.maximum(w_dist * np.clip((strength_deg[core_idx[j_safe]] - MIN_DEG_PER_MM * 0.6) / (MIN_DEG_PER_MM * 0.6), 0, 1),
                        w_dist * (valley[core_idx[j_safe]] > 0.08).astype(float))
    sel = np.nonzero(w_seam > 0.01)[0]
    gap_idx = np.nonzero(core_gap)[0]; gap_tree = cKDTree(P[gap_idx]) if len(gap_idx) else None

    # Conservative extrapolated seam gutters: evaluate uncovered texels within GUTTER_PX of seam texels in their own chart's frame
    sel_2d = np.zeros((H, W), bool); cov_ys, cov_xs = np.nonzero(cov); sel_2d[cov_ys[sel], cov_xs[sel]] = True
    near_sel_gut = (~cov) & (dist_g <= GUTTER_PX) & sel_2d[idx_g[0], idx_g[1]]
    gy, gx = np.nonzero(near_sel_gut); sy, sx = idx_g[0][gy, gx], idx_g[1][gy, gx]
    g_src_cov = cov_idx_map[sy, sx]; g_vidx = body['idx'][tri[sy, sx]]
    uv_px = body['uv'] * np.array([W, H], np.float64)
    gb, g_ok = extrap_bary(uv_px[g_vidx], np.stack([gx + 0.5, gy + 0.5], 1)) if len(gy) else (np.zeros((0, 3)), np.zeros(0, bool))
    P_src = P[g_src_cov]
    P_ext = (body['pos'][g_vidx[:, 0]] * gb[:, 0:1] + body['pos'][g_vidx[:, 1]] * gb[:, 1:2] + body['pos'][g_vidx[:, 2]] * gb[:, 2:3]) * MM if len(gy) else np.zeros((0, 3))
    d_ext = np.linalg.norm(P_ext - P_src, axis=1) if len(gy) else np.zeros(0)
    P_gut = np.where((g_ok & (d_ext < 10.0) & np.isfinite(d_ext))[:, None], P_ext, P_src) if len(gy) else np.zeros((0, 3))
    gb_c = np.clip(gb, -0.5, 1.5); gb_c /= gb_c.sum(1, keepdims=True).clip(1e-9)
    nv_gut = unit(body['nrm'][g_vidx[:, 0]] * gb_c[:, 0:1] + body['nrm'][g_vidx[:, 1]] * gb_c[:, 1:2] + body['nrm'][g_vidx[:, 2]] * gb_c[:, 2:3]) if len(gy) else np.zeros((0, 3))
    t_gut = (body['tan'][g_vidx[:, 0]] * gb_c[:, 0:1] + body['tan'][g_vidx[:, 1]] * gb_c[:, 1:2] + body['tan'][g_vidx[:, 2]] * gb_c[:, 2:3]) if len(gy) else np.zeros((0, 3))
    t_gut = unit(t_gut - nv_gut * (t_gut * nv_gut).sum(1, keepdims=True)) if len(gy) else np.zeros((0, 3))
    bt_gut = np.cross(nv_gut, t_gut) * body['tsign'][g_vidx[:, 0], None] if len(gy) else np.zeros((0, 3))
    w_gut = w_seam[g_src_cov]

    n_cov, n_gut = len(sel), len(gy); n_all = n_cov + n_gut
    P_all = np.concatenate([P[sel], P_gut], 0); nv_all = np.concatenate([nv[sel], nv_gut], 0)
    _, j_a = core_tree.query(P_all, k=1, workers=-1); nearest_core = core_idx[j_a]
    own_strong = np.zeros(n_all, bool); own_strong[:n_cov] = strength_deg[sel] >= MIN_DEG_PER_MM * 0.8
    t_raw = np.where(own_strong[:, None], np.vstack([along_dir[sel], np.zeros((n_gut, 3))]), along_dir[nearest_core])
    t_all = unit(t_raw - nv_all * (t_raw * nv_all).sum(1, keepdims=True))
    a_all = unit(np.cross(nv_all, t_all))
    coh_all = np.where(own_strong, np.concatenate([coh[sel], np.zeros(n_gut)]), coh[nearest_core])

    if gap_tree is not None:
        d_gap, j_gap = gap_tree.query(P_all, k=1, distance_upper_bound=EXPAND_MM, workers=-1)
        ok_g = np.isfinite(d_gap); jg_s = np.where(ok_g, j_gap, 0); ok_g &= (nv_all * nv[gap_idx[jg_s]]).sum(1) > SAME_SIDE
        w_col_all = np.clip((EXPAND_MM - np.where(ok_g, d_gap, 999)) / 3.0, 0, 1) * ok_g
    else: w_col_all = np.zeros(n_all)

    # March curved along-seam spines; low-coherence corners smoothly fall back to isotropic bandlimiting
    aniso = np.clip((coh_all - 0.15) / 0.30, 0, 1)
    step_scale = (across_mm / along_mm) * (1 - aniso) + aniso
    ds, K_al = 3.5, 4; s_vals = np.arange(-K_al, K_al + 1) * ds
    w_al = np.exp(-0.5 * (s_vals / along_mm) ** 2); w_al /= w_al.sum()
    du, K_ac = 2.0, 3; u_vals = np.arange(-K_ac, K_ac + 1) * du
    w_ac_n = np.exp(-0.5 * (u_vals / across_mm) ** 2); w_ac_n /= w_ac_n.sum()
    w_ac_c = np.exp(-0.5 * (u_vals / (across_mm * 0.73)) ** 2); w_ac_c /= w_ac_c.sum()

    spine_P = np.zeros((n_all, 2 * K_al + 1, 3), np.float64)
    spine_a = np.zeros((n_all, 2 * K_al + 1, 3), np.float64)
    spine_n = np.zeros((n_all, 2 * K_al + 1, 3), np.float64)
    spine_P[:, K_al] = P_all; spine_a[:, K_al] = a_all; spine_n[:, K_al] = nv_all
    t_field = along_dir.copy(); weak = strength_deg < MIN_DEG_PER_MM * 0.8
    t_field[weak & near_seam] = along_dir[core_idx[j_safe[weak & near_seam]]]

    for sign in (-1, 1):
        cur_P, cur_t, cur_n = P_all.copy(), t_all * sign, nv_all.copy(); step_ds = ds * step_scale[:, None]
        for step in range(1, K_al + 1):
            nxt_P = cur_P + cur_t * step_ds
            d_, j_ = tree.query(nxt_P, k=1, distance_upper_bound=8.0, workers=-1)
            ok = np.isfinite(d_); j_s = np.where(ok, j_, 0); ok &= (nv[j_s] * cur_n).sum(1) > SAME_SIDE
            new_n = np.where(ok[:, None], nv[j_s], cur_n)
            nxt_P = np.where(ok[:, None], nxt_P - new_n * ((nxt_P - P[j_s]) * new_n).sum(1, keepdims=True), nxt_P)
            cand_t = unit(t_field[j_s] - new_n * (t_field[j_s] * new_n).sum(1, keepdims=True))
            dot_t = (cand_t * cur_t).sum(1); cand_t *= np.where(dot_t < 0, -1.0, 1.0)[:, None]
            good_t = ok & (np.abs(dot_t) > 0.7) & (coh[j_s] > 0.35)
            new_t = np.where(good_t[:, None], unit(0.6 * cur_t + 0.4 * cand_t), unit(cur_t - new_n * (cur_t * new_n).sum(1, keepdims=True)))
            idx_k = K_al + sign * step
            spine_P[:, idx_k] = nxt_P; spine_a[:, idx_k] = unit(np.cross(new_n, new_t * sign)); spine_n[:, idx_k] = new_n
            cur_P, cur_t, cur_n = nxt_P, new_t, new_n

    # Build Embree raycasting scene from the already-validated high-res faired source mesh
    hnu = unit(hn.astype(np.float64))
    hs = o3d.t.geometry.RaycastingScene(); hs.add_triangles(O(hp.astype(np.float32)), O(hix.astype(np.uint32)))
    vt_hi, vs_hi = high_tangents(hp, hix, huv, hnu) if (hnmp is not None and huv is not None) else (None, None)
    cage_u, ray_u = CAGE_MM / MM, RAY_MM / MM

    def cast_batch(org_mm, dir_n):
        org = (org_mm / MM).astype(np.float64)
        def cast1(o0, dirs, tmax, passes=2):
            n = len(o0); T_ = np.full(n, np.inf); F_ = np.zeros(n, np.int64); B_ = np.zeros((n, 2), np.float32)
            act = np.arange(n); base = np.zeros(n); o = o0.copy()
            for _ in range(passes):
                if not len(act): break
                r = hs.cast_rays(O(np.c_[o[act], dirs[act]].astype(np.float32)))
                th = r['t_hit'].numpy().astype(np.float64); pf = r['primitive_ids'].numpy().astype(np.int64); pb = r['primitive_uvs'].numpy()
                tt_ = base[act] + th; hit = np.isfinite(th) & (tt_ <= tmax)
                if not hit.any(): break
                ww = np.c_[1 - pb[hit].sum(1), pb[hit]][:, :, None]; nn = (hnu[hix[pf[hit]]] * ww).sum(1)
                good = np.zeros(len(act), bool)
                good[np.nonzero(hit)[0]] = (nn * dir_n[act[hit]]).sum(1) / np.linalg.norm(nn, axis=1).clip(1e-12) > AGREE
                g = act[good]; T_[g] = tt_[good]; F_[g] = pf[good]; B_[g] = pb[good]
                again = hit & ~good; a2 = act[again]; step = th[again] + 1e-6
                o[a2] = o[a2] + dirs[a2] * step[:, None]; base[a2] += step; act = a2
            return T_, F_, B_
        tO, fO, bO = cast1(org, dir_n, cage_u); tI, fI, bI = cast1(org, -dir_n, ray_u)
        useI = tI <= tO; return np.isfinite(np.minimum(tI, tO)), np.where(useI, fI, fO), np.where(useI[:, None], bI, bO)

    L_ac = len(u_vals)
    N_prof = np.zeros((n_all, L_ac, 3), np.float64); W_prof = np.zeros((n_all, L_ac), np.float64)
    C_prof = np.zeros((n_all, L_ac, 3), np.float64); center_hit = np.zeros(n_all, bool)
    for ki, wk in enumerate(w_al):
        pk, ak, nk = spine_P[:, ki], spine_a[:, ki], spine_n[:, ki]
        for li, u in enumerate(u_vals):
            ok, hf, hb = cast_batch(pk + ak * u, nk)
            if ki == K_al and li == K_ac: center_hit = ok
            if not ok.any(): continue
            idx_ok = np.nonzero(ok)[0]; ht = hix[hf[idx_ok]]
            hw = np.stack([1 - hb[idx_ok, 0] - hb[idx_ok, 1], hb[idx_ok, 0], hb[idx_ok, 1]], 1)[:, :, None]
            Hn = unit((hn[ht] * hw).sum(1).astype(np.float64))
            Huv = (huv[ht] * hw).sum(1) if huv is not None else None
            if hnmp is not None and Huv is not None:
                Ht = unit((vt_hi[ht] * hw).sum(1)); Hs = vs_hi[ht[:, 0]]
                tn = sample_img(hnmp, Huv) / 255.0 * 2 - 1
                Ht = unit(Ht - Hn * (Ht * Hn).sum(1, keepdims=True)); Hb = np.cross(Hn, Ht) * Hs[:, None]
                Pn = unit(tn[:, :1] * Ht + tn[:, 1:2] * Hb + tn[:, 2:3] * Hn)
            else: Pn = Hn
            N_prof[idx_ok, li] += wk * Pn; W_prof[idx_ok, li] += wk
            if colour and hcol is not None and Huv is not None:
                C_prof[idx_ok, li] += wk * (sample_img(hcol, Huv) / 255.0)

    valid_p = W_prof > 1e-6
    inner = slice(K_ac - 1, K_ac + 2)
    hit_rate = float(center_hit.mean()) if len(center_hit) else 1.0
    if hit_rate < 0.90:
        sys.exit(f'seamfair: high mesh hit rate {hit_rate:.1%} below 90% floor (misaligned --high {high_glb}?)')
    N_p = np.where(valid_p[..., None], unit(N_prof), nv_all[:, None, :])
    N_base = unit(0.5 * (N_p[:, 0] + N_p[:, -1])); D_prof = N_p - N_base[:, None, :]
    w_eff_n = w_ac_n[None, :] * valid_p
    D_band = (D_prof * w_eff_n[..., None]).sum(1) / w_eff_n.sum(1).clip(1e-9)[:, None]

    # Adaptive energy-preserving gain so narrow symmetric V-grooves keep their turn after Nyquist bandlimiting
    du_mat = u_vals[:, None] - u_vals[None, :]
    G_ac = np.exp(-0.5 * (du_mat / across_mm) ** 2); G_ac /= G_ac.sum(1, keepdims=True)
    D_filt = np.einsum('ml,nlc->nmc', G_ac, D_prof)
    E_raw = np.sqrt((D_prof[:, inner, :] ** 2).sum(-1).mean(1))
    E_filt = np.sqrt((D_filt[:, inner, :] ** 2).sum(-1).mean(1))
    gain = np.clip(np.where((E_raw > 0.08) & (E_filt > 0.02), TARGET_ENERGY * E_raw / E_filt.clip(1e-6), 1.0), 1.0, MAX_GAIN)
    N_new_all = unit(N_base + D_band * gain[:, None])

    C_fallback = np.concatenate([C_sm[sel], C_sm[g_src_cov]], 0) if n_gut else C_sm[sel]
    C_p = np.where(valid_p[..., None], C_prof / W_prof.clip(1e-9)[..., None], C_fallback[:, None, :])
    w_eff_c = w_ac_c[None, :] * valid_p
    C_band = (C_p * w_eff_c[..., None]).sum(1) / w_eff_c.sum(1).clip(1e-9)[:, None]

    # Never overwrite texels where the central ray missed the high mesh: keep N_sm and C_sm intact
    hit_ok = center_hit & (w_eff_n.sum(1) >= 0.25)
    has_hcol = colour and hcol is not None and huv is not None
    ws_cov = (w_seam[sel] * hit_ok[:n_cov])[:, None]
    N_cov_out = N_sm.copy(); N_cov_out[sel] = unit(N_sm[sel] * (1 - ws_cov) + N_new_all[:n_cov] * ws_cov)
    tn_cov = np.stack([(N_cov_out * t).sum(1), (N_cov_out * bt).sum(1), (N_cov_out * nv).sum(1)], 1)
    C_cov_out = C_sm.copy()
    if has_hcol:
        wc_cov = (w_col_all[:n_cov] * hit_ok[:n_cov])[:, None]; C_cov_out[sel] = C_sm[sel] * (1 - wc_cov) + C_band[:n_cov] * wc_cov

    near_g = dist_g <= 4
    def fill_base(img, vals):
        out = img.copy(); out[cov] = vals; out[near_g & ~cov] = out[idx_g[0][near_g & ~cov], idx_g[1][near_g & ~cov]]; return out

    nm2 = fill_base(nm_smooth, (tn_cov + 1) / 2)
    g_hit = hit_ok[n_cov:] if n_gut else np.zeros(0, bool)
    if g_hit.any():
        ws_gut = w_gut[g_hit, None]; N_gut_out = unit(N_sm[g_src_cov[g_hit]] * (1 - ws_gut) + N_new_all[n_cov:][g_hit] * ws_gut)
        tn_gut = np.stack([(N_gut_out * t_gut[g_hit]).sum(1), (N_gut_out * bt_gut[g_hit]).sum(1), (N_gut_out * nv_gut[g_hit]).sum(1)], 1)
        nm2[gy[g_hit], gx[g_hit]] = (tn_gut + 1) / 2

    replace = {}
    def put(img_i, arr):
        png = io.BytesIO(); Image.fromarray(np.clip(np.round(arr * 255), 0, 255).astype(np.uint8)).save(png, 'PNG')
        replace[J['images'][img_i]['bufferView']] = png.getvalue()
    put(nm_i, nm2)
    if has_hcol:
        col2 = fill_base(col.astype(np.float64), C_cov_out)
        if g_hit.any():
            wc_gut = w_col_all[n_cov:][g_hit, None]; col2[gy[g_hit], gx[g_hit]] = C_sm[g_src_cov[g_hit]] * (1 - wc_gut) + C_band[n_cov:][g_hit] * wc_gut
        if body['col'].shape[:2] != (H, W):
            col2 = np.asarray(Image.fromarray(np.clip(np.round(col2 * 255), 0, 255).astype(np.uint8)).resize(body['col'].shape[1::-1], Image.BILINEAR), np.float32) / 255.0
        put(col_i, col2)

    glbw.save(outp, J, B, replace)
    rep = {'in': inp, 'out': outp, 'mode': 'high', 'high': high_glb, 'along_mm': along_mm, 'across_mm': across_mm, 'colour': colour,
           'texels': int(cov.sum()), 'texels_faired': int(hit_ok[:n_cov].sum()), 'gutters_faired': int(g_hit.sum()),
           'high_hit_rate': round(hit_rate, 4),
           'mm_per_texel': round(float(np.median(tree.query(P[:20000], k=2)[0][:, 1])), 2), 'seconds': round(time.time() - t0, 1)}
    json.dump(rep, open(side(outp), 'w'), indent=1); print(json.dumps(rep))
    return rep

if __name__ == '__main__':
    a = sys.argv[1:]; opt = lambda k, d=None: a[a.index(k) + 1] if k in a else d
    run(a[0], a[1], high_glb=opt('--high'), packed_normal=opt('--packed-normal'),
        along_mm=float(opt('--along-mm', '10')), across_mm=float(opt('--across-mm', '3')), colour='--no-colour' not in a)
