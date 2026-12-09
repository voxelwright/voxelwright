# Sheet glass per view (#960, husk10).  python -I glassmask.py <body.glb> <views-with-glass> <views-glass-removed> <views-of-the-mesh> <out.npz> [debug.jpg]
# <views-of-the-mesh> are the views the body was made from (no wheels): they register to the mesh by silhouette
# (cutlamps.register_view, as the lamp cutter does). The with-glass and glass-removed views are each registered to that view
# image to image (scale + shift maximising the correlation of edge maps), the glass-removed view is resampled into the
# mesh view's pixels, and glass is where the two
# differ by more than 4x the pair's own noise (90th pct over the car), opened, holes filled, pieces under 1% of the car's
# silhouette dropped, kept only above the car's mid height. Output: for each view its camera (A) and mask in its pixels.
import sys, os, json, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage as ndi
from PIL import Image
import cutlamps as CL
src, vg, vn, vk, outp = sys.argv[1:6]; dbg = sys.argv[6] if len(sys.argv) > 6 else None
t0 = time.time(); body = CL.Body(CL.read_glb(src)[0], float(os.environ['CAR_MM']))
def edges(x): g = np.hypot(*np.gradient(ndi.gaussian_filter(CL.luma(x), 1.5))); return g / (g.max() + 1e-9)
def to_frame(ref, img):
    # resample img into ref's pixels: x_img = s*(x - cx) + cx + dx (same s for both axes); coarse grid, then Nelder-Mead
    er, ei = edges(ref), edges(img); H, W = ref.shape[:2]; yy, xx = np.mgrid[0:H:2, 0:W:2].astype(float); cx, cy = W / 2, H / 2
    def warp(q, im, yy=yy, xx=xx): return ndi.map_coordinates(im, [q[0] * (yy - cy) + cy + q[2], q[0] * (xx - cx) + cx + q[1]], order=1, mode='constant')
    tgt = er[::2, ::2]
    def score(q): return CL.ncc(warp(q, ei), tgt)
    best = max(((score([sc, dx, dy]), [sc, dx, dy]) for sc in np.linspace(0.85, 1.15, 13) for dx in range(-60, 61, 10) for dy in range(-40, 41, 10)), key=lambda z: z[0])
    q = CL.optimize.minimize(lambda q: -score(q), best[1], method='Nelder-Mead', options=dict(xatol=1e-3, fatol=1e-5, maxiter=300)).x
    Y, X = np.mgrid[0:H, 0:W].astype(float)
    return np.stack([warp(q, img[..., k], Y, X) for k in range(3)], -1), dict(scale=round(float(q[0]), 4), dx=round(float(q[1]), 1), dy=round(float(q[2]), 1), ncc=round(score(q), 3))
out = {}; rep = {}; tiles = []
for v in CL.VIEWS:
    k_ = CL.load_rgb(f'{vk}/{v}.png'); ca, la = CL.register_view(body, v, k_)
    a, ra = to_frame(k_, CL.load_rgb(f'{vg}/{v}.png')); bb, rb = to_frame(k_, CL.load_rgb(f'{vn}/{v}.png')); lb = [ra, rb]
    H, W = a.shape[:2]; yy, xx = np.mgrid[0:H, 0:W].astype(float)
    # residual shift: best integer shift on edges (registration is silhouette-only)
    ga = np.hypot(*np.gradient(ndi.gaussian_filter(CL.luma(a), 1.0))); edge = ga > np.percentile(ga, 90); best = None
    for dy in range(-3, 4):
        for dx in range(-3, 4):
            r = float(np.mean(np.abs(a - np.roll(bb, (dy, dx), (0, 1))).max(-1)[edge]))
            if best is None or r < best[0]: best = (r, dx, dy)
    bb = np.roll(bb, (best[2], best[1]), (0, 1))
    d = ndi.gaussian_filter(np.abs(a - bb).max(-1), 1.0)
    # car silhouette in a (mesh rendered through ca)
    O, D = ca.rays(xx.ravel(), yy.ravel()); hit = np.isfinite(CL.cast(body.scn, O, D)['t_hit']).reshape(H, W)
    noise = float(np.percentile(d[hit], 50)); thr = max(0.1, 5 * noise)
    m = (d > thr) & hit
    rows = np.where(hit.any(1))[0]; mid = rows[0] + 0.5 * (rows[-1] - rows[0]); m[int(mid):] = False
    m = ndi.binary_opening(m, iterations=3)  # drops the 1-3 px edge lines a residual misregistration leaves
    m = ndi.binary_closing(m, iterations=2); fh = ndi.binary_fill_holes(m) & ~m; lh, _ = ndi.label(fh); ch = np.bincount(lh.ravel()); m |= np.isin(lh, np.nonzero((ch > 0) & (ch < 0.004 * hit.sum()))[0][1:] if len(ch) > 1 else [])
    lab, n = ndi.label(m); cnt = np.bincount(lab.ravel()); keep = np.nonzero(cnt >= 0.01 * hit.sum())[0]; keep = keep[keep > 0]
    m = np.isin(lab, keep)
    out[v + '_A'] = ca.A; out[v + '_mask'] = m
    rep[v] = dict(mesh_reg_mm=la, img_reg=lb, shift=best[1:], noise=round(noise, 3), thr=round(thr, 3), glass_px=int(m.sum()), pieces=int(len(keep)), mm_per_px=round(ca.mm_per_px(), 2))
    if dbg:
        t_ = (a * 255).astype(np.uint8).copy(); t_[m] = (0.5 * t_[m] + [0, 0, 127]).astype(np.uint8)
        e_ = m & ~ndi.binary_erosion(m); t_[e_] = [255, 0, 0]; tiles.append(np.concatenate([t_, (np.clip(d / max(thr, 1e-3) * 128, 0, 255)).astype(np.uint8)[..., None].repeat(3, -1)], 1))
np.savez(outp, **out); rep['s'] = round(time.time() - t0, 1); print(json.dumps(rep))
json.dump(rep, open(outp.replace('.npz', '.json'), 'w'), indent=1)
if dbg:  # the views need not share a width (a sheet cut to each view's car): pad each row to the widest
    w = max(t.shape[1] for t in tiles); Image.fromarray(np.concatenate([np.pad(t, ((0, 0), (0, w - t.shape[1]), (0, 0))) for t in tiles], 0)).save(dbg, quality=88)
