# Seam fairing (#951): smooth a reduced car's normal map and base colour ALONG its seams (panel gaps, character lines, lamp
# and trim borders), never across them, so a seam keeps its profile and loses the wobble the generated surface gave it.
#   python -I seamfair.py <in.glb> <out.glb> [--along-mm 6] [--no-colour] [--route uncut|twomesh]
# Off by default (#951 review): it lowers the crease row on every car measured (Rove 0.78 to 0.72, Furia 0.93 to 0.90, patrol 0.87
# to 0.86) and does not yet pass seamgate, so the node copies the car through unless VW_SEAMFAIR=on (the runner's freshness does not see
# the variable: pass --force with it). Runs on the uncut route only; the two-mesh route was not measured and is always copied through.
# Done on the surface, not in the UV map: the reduced copy's atlas cuts the body into many small charts, and gaps run along
# chart borders, so a filter in texture space would mix unrelated charts. Every covered texel gets its surface point (mm), its
# low-mesh normal and the shading normal the game draws there (the map turned by the vertex tangent frame), as an offset from
# the low normal, so curvature is not averaged away and charts with different tangent frames agree.
# Direction: the gradient of that offset (and of the colour) over the surface, from a least-squares fit over the texels within
# GRAD_MM, as a 3x3 tensor averaged over DIR_MM; the seam runs across its main axis, in the surface's plane.
# Filter: each texel whose tensor is strong and coherent (a seam, not paint or a blob) takes the Gaussian (sigma --along-mm)
# average of the offsets at points up to 2 sigma along the seam, each the nearest texel on the same side of the body
# (normals within ~37 deg). Weak or round texels keep their value, with a blend between. Uncovered texels next to charts take
# their nearest covered texel again, so the game's bilinear filter reads the new values at chart borders.
import sys, os, io, json, time, shutil
def side(p): return os.path.splitext(p)[0] + '.json'
if __name__ == '__main__':
    _a = sys.argv[1:]
    if (_a[_a.index('--route') + 1] if '--route' in _a else 'uncut') != 'uncut' or os.environ.get('VW_SEAMFAIR') != 'on':
        shutil.copyfile(_a[0], _a[1]); json.dump({'in': _a[0], 'out': _a[1], 'skipped': True}, open(side(_a[1]), 'w')); sys.exit(0)
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage
from scipy.spatial import cKDTree
from PIL import Image
import glbx, glbw
from zebra import tangents
from smoothshade import raster
Image.MAX_IMAGE_PIXELS = None
CAR_MM = float(os.environ['CAR_MM'])
GRAD_MM, DIR_MM, SAME_SIDE = 6.0, 10.0, 0.8
MIN_DEG_PER_MM, MIN_COHERENCE = 1.0, 0.5

def unit(v): return v / np.linalg.norm(v, axis=-1, keepdims=True).clip(1e-12)

def tensor(tree, P, F, nv, chunk=200000):
    """Per-texel 3x3 gradient tensor of the field F (n x c) over the surface: least-squares gradient over neighbours within GRAD_MM."""
    n = len(P); S = np.zeros((n, 3, 3), np.float32)
    for a in range(0, n, chunk):
        b = min(n, a + chunk); d, j = tree.query(P[a:b], k=16, distance_upper_bound=GRAD_MM, workers=-1)
        ok = np.isfinite(d); j = np.where(ok, j, a)
        dp = P[j] - P[a:b, None]; dp -= nv[a:b, None] * (dp * nv[a:b, None]).sum(-1, keepdims=True); dp *= ok[..., None]
        dF = (F[j] - F[a:b, None]) * ok[..., None]
        A = np.einsum('nki,nkj->nij', dp, dp) + np.eye(3)[None] * 1e-3   # 3x3 second moment of the offsets (rank 2 + regulariser)
        Bm = np.einsum('nki,nkc->nic', dp, dF)                          # 3 x c
        G = np.linalg.solve(A, Bm)                                       # gradient: 3 x c (each field channel's gradient in 3D)
        S[a:b] = np.einsum('nic,njc->nij', G, G)
    return S

def average(tree, P, S, chunk=200000):
    n = len(P); out = np.zeros_like(S)
    for a in range(0, n, chunk):
        b = min(n, a + chunk); d, j = tree.query(P[a:b], k=32, distance_upper_bound=DIR_MM, workers=-1)
        ok = np.isfinite(d); j = np.where(ok, j, a); w = np.exp(-0.5 * (np.where(ok, d, 0) / (DIR_MM / 2)) ** 2) * ok
        out[a:b] = np.einsum('nk,nkij->nij', w, S[j]) / w.sum(1)[:, None, None]
    return out

def run(inp, outp, along_mm=6.0, colour=True):
    t0 = time.time(); J, B = glbw.load(inp); parts = glbx.read(inp)
    body = next(p for p in parts if p.get('nmap') is not None)
    allp = np.concatenate([p['pos'] for p in parts]); lo, hi = allp.min(0), allp.max(0); MM = CAR_MM / (hi - lo)[0]
    node = next((nd for nd in J['nodes'] if nd.get('name') == body['name']), J['nodes'][0])
    mat = J['materials'][J['meshes'][node['mesh']]['primitives'][0]['material']]
    nm = body['nmap']; H, W = nm.shape[:2]
    col_i = J['textures'][mat['pbrMetallicRoughness']['baseColorTexture']['index']]['source']
    nm_i = J['textures'][mat['normalTexture']['index']]['source']
    tangents(body)
    tri, bary = raster(body['uv'], body['idx'], W, H); cov = tri >= 0; tt = body['idx'][tri[cov]]; bb = bary[cov]
    def interp(attr): return attr[tt[:, 0]] * bb[:, 0:1] + attr[tt[:, 1]] * bb[:, 1:2] + attr[tt[:, 2]] * bb[:, 2:3]
    P = interp(body['pos']) * MM; nv = unit(interp(body['nrm']))
    t = interp(body['tan']); t = unit(t - nv * (t * nv).sum(1, keepdims=True)); bt = np.cross(nv, t) * body['tsign'][tt[:, 0], None]
    tn = nm[cov] * 2 - 1
    N = unit(t * tn[:, 0:1] + bt * tn[:, 1:2] + nv * tn[:, 2:3]); D = N - nv          # shading normal as an offset from the low normal
    col = body['col']
    if col.shape[:2] != (H, W): col = np.asarray(Image.fromarray((col * 255).astype(np.uint8)).resize((W, H), Image.BILINEAR), np.float32) / 255.0
    C = col[cov].astype(np.float64)
    tree = cKDTree(P)
    # gradient tensor of the shading normal's offset (radians per mm) and of the colour (per mm), one tensor
    F = np.concatenate([D, C * 1.0], 1)
    S = average(tree, P, tensor(tree, P, F, nv))
    ev, evec = np.linalg.eigh(S.astype(np.float64)); g = evec[..., 2]   # main axis: across the seam
    l1, l2 = ev[..., 2].clip(0), ev[..., 1].clip(0)
    strength = np.degrees(np.sqrt(l1)); coh = (l1 - l2) / np.maximum(l1 + l2, 1e-12)
    w = np.clip((strength - MIN_DEG_PER_MM) / MIN_DEG_PER_MM, 0, 1) * np.clip((coh - MIN_COHERENCE) / (1 - MIN_COHERENCE) * 2, 0, 1)
    sel = np.nonzero(w > 0)[0]
    along = unit(np.cross(nv[sel], g[sel]))
    steps = np.arange(-2 * along_mm, 2 * along_mm + 1e-9, max(1.0, along_mm / 3)); gw = np.exp(-0.5 * (steps / along_mm) ** 2)
    accD = np.zeros((len(sel), 3)); accC = np.zeros((len(sel), 3)); accw = np.zeros(len(sel))
    for s, ws in zip(steps, gw):
        q = P[sel] + along * s
        d, j = tree.query(q, k=1, distance_upper_bound=3.0, workers=-1)   # nearest texel: a Gaussian over nearby texels melted gaps
        ok = np.isfinite(d); j = np.where(ok, j, 0); ok &= (nv[j] * nv[sel]).sum(1) > SAME_SIDE
        accD += ws * ok[:, None] * D[j]; accC += ws * ok[:, None] * C[j]; accw += ws * ok
    Dn = D.copy(); Cn = C.copy(); ws_ = w[sel][:, None]
    Dn[sel] = D[sel] * (1 - ws_) + accD / accw[:, None].clip(1e-9) * ws_
    if colour: Cn[sel] = C[sel] * (1 - ws_) + accC / accw[:, None].clip(1e-9) * ws_
    Nn = unit(nv + Dn)
    tn2 = np.stack([(Nn * t).sum(1), (Nn * bt).sum(1), (Nn * nv).sum(1)], 1)
    dist, idx0 = ndimage.distance_transform_edt(~cov, return_indices=True); gutter = (dist <= 4, idx0)   # one transform for both maps
    def fill(img, vals):
        out = img.copy(); out[cov] = vals
        near, idx = gutter
        out[near & ~cov] = out[idx[0][near & ~cov], idx[1][near & ~cov]]
        return out
    nm2 = fill(nm, (tn2 + 1) / 2)
    replace = {}
    def put(img_i, arr):
        png = io.BytesIO(); Image.fromarray(np.clip(np.round(arr * 255), 0, 255).astype(np.uint8)).save(png, 'PNG')
        replace[J['images'][img_i]['bufferView']] = png.getvalue()
    put(nm_i, nm2)
    if colour:
        col2 = fill(col.astype(np.float64), Cn)
        if body['col'].shape[:2] != (H, W): col2 = np.asarray(Image.fromarray(np.clip(np.round(col2 * 255), 0, 255).astype(np.uint8)).resize(body['col'].shape[1::-1], Image.BILINEAR), np.float32) / 255.0
        put(col_i, col2)
    glbw.save(outp, J, B, replace)
    rep = {'in': inp, 'out': outp, 'along_mm': along_mm, 'colour': colour, 'texels': int(cov.sum()), 'texels_faired': int(len(sel)),
           'mm_per_texel': round(float(np.median(tree.query(P[:20000], k=2)[0][:, 1])), 2), 'seconds': round(time.time() - t0, 1)}
    json.dump(rep, open(side(outp), 'w'), indent=1); print(json.dumps(rep))
    return rep

if __name__ == '__main__':
    a = sys.argv[1:]; opt = lambda k, d=None: a[a.index(k) + 1] if k in a else d
    run(a[0], a[1], float(opt('--along-mm', '6')), '--no-colour' not in a)
