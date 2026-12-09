# Remove the photo's own lighting from the paint of a car GLB's colour map (#1002). The generated views are lit: a car
# can carry a light/shadow wedge across its doors that the game's light then fights, and every repaint shows it as a band.
#   python -I delight.py <in.glb> <out.glb> <paint json (zebra: paint_rgb)> <report.json> [<debug.png>]
# 1. Paint class (one owner, shared with lightgate.py): the zebra/smoothshade class (base colour within 0.15 RGB of the
#    dominant colour) misses paint in shadow, so here a texel is paint when its linear-light chromaticity is within
#    CHROMA_TOL of the paint's and its linear luminance is LUM_LO..LUM_HI times the paint's, in a texture component that
#    holds at least MIN_CORE texels of the 0.15 class. Black roof, trim, tyres, grilles and dark lamps sit under 0.3x
#    (white car 2: trim < 0.1x, the wedge 0.55 to 0.7x), red tail lamps fail the chromaticity test; they are not touched.
# 2. Shading, measured on the surface, not in UV space: each paint texel is placed on the low mesh in mm; texels are
#    binned into CELL_MM cells (mean log luminance, mean normal); a texel's shading is the median log luminance of the
#    cells within RADIUS_MM of its own point whose normal is within 60 degrees of its own (so a sharp fold or the other
#    side of a thin part does not count). The median, not a mean: a shadow edge is a step, and a mean would leave a
#    halo either side of it; a median keeps the step and passes features narrower than about the radius as detail.
# 3. Each paint texel is scaled in linear light by mean / shading (hue kept: all three channels take one factor), then the
#    whole class is rescaled so its area mean luminance is what it was.
# Width: RADIUS_MM = 40. Features under about 40 mm across stay (panel-line shadows, handle pockets, badges, small dents);
#    anything wider is lighting (the wedge on car 2 is 300+ mm, the photo's reflection streaks on the doors 40 to 80 mm).
#    The texel is 4 mm, so a 40 mm radius holds about 35 cells of 12 mm: enough for a stable median.
import sys, os, io, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage, spatial
from PIL import Image
import glbx, glbw
from smoothshade import raster
Image.MAX_IMAGE_PIXELS = None
CORE_RGB_TOL, CHROMA_TOL, LUM_LO, LUM_HI, MIN_CORE = 0.15, 0.035, 0.3, 1.8, 200
CELL_MM, RADIUS_MM, NORMAL_COS = 12.0, 40.0, 0.5
W_LUM = np.array([0.2126, 0.7152, 0.0722])

def lin(c): return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
def srgb(c): c = np.clip(c, 0, 1); return np.where(c <= 0.0031308, c * 12.92, 1.055 * c ** (1 / 2.4) - 0.055)

def surface(path):
    """The outside part, its colour map (sRGB 0..1), and for every covered texel its point (mm) and normal."""
    parts = glbx.read(path); body = next(p for p in parts if p['name'] == 'outside')
    allp = np.concatenate([p['pos'] for p in parts]); lo, hi = allp.min(0), allp.max(0); MM = float(os.environ['CAR_MM']) / (hi - lo)[0]
    col = body['col']; H, W = col.shape[:2]
    tri, bary = raster(body['uv'], body['idx'], W, H); cov = tri >= 0; tt = body['idx'][tri[cov]]; bb = bary[cov]
    interp = lambda a: a[tt[:, 0]] * bb[:, 0:1] + a[tt[:, 1]] * bb[:, 1:2] + a[tt[:, 2]] * bb[:, 2:3]
    pos = interp(body['pos']) * MM; nrm = interp(body['nrm']); nrm /= np.linalg.norm(nrm, axis=1, keepdims=True).clip(1e-12)
    return body, col, cov, pos, nrm

def paint_colour(C, paint_rgb):
    """For colours C (N, 3; sRGB 0..1): (core: the 0.15 class, cand: paint by colour in light or shadow)."""
    core = np.linalg.norm(C - np.asarray(paint_rgb), axis=1) < CORE_RGB_TOL
    L = lin(C); Pl = lin(np.asarray(paint_rgb, float)); lum = L @ W_LUM; plum = float(Pl @ W_LUM)
    ch = L / L.sum(1, keepdims=True).clip(1e-6); pch = Pl / max(Pl.sum(), 1e-6)
    return core, core | ((np.abs(ch - pch).max(1) < CHROMA_TOL) & (lum > LUM_LO * plum) & (lum < LUM_HI * plum))

def paint_class(col, cov, paint_rgb):
    """Boolean (H, W): paint in light or shadow (see 1. above)."""
    core, cand = paint_colour(col[cov], paint_rgb)
    M = np.zeros(cov.shape, bool); M[cov] = cand; K = np.zeros(cov.shape, bool); K[cov] = core
    lab, n = ndimage.label(M, np.ones((3, 3)))
    cores = ndimage.sum(K, lab, np.arange(1, n + 1)); keep = np.concatenate([[False], cores >= MIN_CORE])
    return keep[lab]

def cells(pos, nrm, val, cell_mm):
    q = np.floor(pos / cell_mm).astype(np.int64); _, inv, cnt = np.unique(q, axis=0, return_inverse=True, return_counts=True); inv = inv.ravel()
    k = len(cnt); cp = np.zeros((k, 3)); cn = np.zeros((k, 3)); cv = np.zeros(k)
    np.add.at(cp, inv, pos); np.add.at(cn, inv, nrm); np.add.at(cv, inv, val)
    cp /= cnt[:, None]; cv /= cnt; cn /= np.linalg.norm(cn, axis=1, keepdims=True).clip(1e-12)
    return cp, cn, cv, cnt

def neighbours(cp, cn, qp, qn, radius, k, chunk=200000):
    """For each query point: the cell values' indices within radius whose normal agrees (-1 where none)."""
    tree = spatial.cKDTree(cp); out = np.full((len(qp), k), -1, np.int64)
    for s in range(0, len(qp), chunk):
        d, i = tree.query(qp[s:s + chunk], k=k, distance_upper_bound=radius); ok = np.isfinite(d)
        ii = np.where(ok, i, 0); ok &= (cn[ii] * qn[s:s + chunk, None]).sum(-1) > NORMAL_COS
        out[s:s + chunk] = np.where(ok, ii, -1)
    return out

def masked(vals, idx, fn):
    v = np.where(idx >= 0, vals[np.maximum(idx, 0)], np.nan); return fn(v, axis=1)

def main(inp, outp, paint_json, repp, dbgp=None):
    t0 = time.time(); paint_rgb = json.load(open(paint_json))['paint_rgb']
    body, col, cov, pos, nrm = surface(inp); H, W = col.shape[:2]
    P = paint_class(col, cov, paint_rgb); sel = P[cov]
    L = lin(col[P]); lum = (L @ W_LUM).clip(1e-4); ll = np.log(lum); p3 = pos[sel]; n3 = nrm[sel]
    cp, cn, cv, cnt = cells(p3, n3, ll, CELL_MM)
    idx = neighbours(cp, cn, p3, n3, RADIUS_MM, 64)
    shade = masked(cv, idx, np.nanmedian); shade = np.where(np.isfinite(shade), shade, ll)
    mean = float(lum.mean()); f = mean / np.exp(shade); L2 = L * f[:, None]
    L2 *= mean / float((L2 @ W_LUM).mean())
    new = col.copy(); new[P] = srgb(L2)
    J, B = glbw.load(inp); node = next(nd for nd in J['nodes'] if nd.get('name') == 'outside')
    mat = J['materials'][J['meshes'][node['mesh']]['primitives'][0]['material']]
    img = J['images'][J['textures'][mat['pbrMetallicRoughness']['baseColorTexture']['index']]['source']]
    png = io.BytesIO(); Image.fromarray(np.clip(np.round(new * 255), 0, 255).astype(np.uint8)).save(png, 'PNG'); img['mimeType'] = 'image/png'
    glbw.save(outp, J, B, {img['bufferView']: png.getvalue()})
    rep = {'in': inp, 'out': outp, 'paint_rgb': paint_rgb, 'texels_paint': int(P.sum()), 'texels_core': int((np.linalg.norm(col[cov] - np.asarray(paint_rgb), axis=1) < CORE_RGB_TOL).sum()),
           'cell_mm': CELL_MM, 'radius_mm': RADIUS_MM, 'cells': int(len(cv)), 'mean_lum_linear': round(mean, 4),
           'factor_p5_p50_p95': [round(float(x), 3) for x in np.percentile(f, [5, 50, 95])], 'clipped_share': round(float((L2.max(1) > 1).mean()), 4),
           'seconds': round(time.time() - t0, 1)}
    json.dump(rep, open(repp, 'w'), indent=1); print(json.dumps(rep))
    if dbgp:  # left: the class (red) over the covered atlas; right: the shading the stage removed (log2, +-1 stop)
        a = np.zeros((H, W, 3)); a[cov] = 0.25; a[P] = [1, 0, 0]
        b = np.zeros((H, W, 3)); s = np.zeros((H, W)); s[P] = np.clip((shade - np.log(mean)) / np.log(2) / 2 + 0.5, 0, 1); b[P] = s[P, None]
        Image.fromarray((np.concatenate([a, b], 1)[::2, ::2] * 255).astype(np.uint8)).save(dbgp)

if __name__ == '__main__':
    main(*sys.argv[1:6])
