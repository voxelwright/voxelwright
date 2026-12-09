# The uncut route's glass gate (#1002): does the mask map in car.glb reproduce the key views' glass?
#   python -I maskgate.py <body.glb> <car.glb> <key views dir> <mesh views dir> <out maskgate.json>      (CAR_MM set)
# Reads the finished car.glb (its outside mesh and its mask map, the way lampgate.py does), registers each key view to the body as
# lampmask.py does (the mesh view to the body by silhouette, the key view onto the mesh view), takes the outside texels that view sees
# square (weight > 0.3 and a ray from the view hits the body within VIS_MM of the texel), splats each class onto the view's image and
# compares the splat with the key view's own class mask. Per view and class: IoU, recall (key pixels the mask covers) and precision.
# Glass also gets its edge error: the distance from each edge pixel of the mask's glass to the nearest edge pixel of the key glass,
# in pixels and in mm by the view's scale (pieces of 400 px or more: windscreen, door glass, rear glass).
# The row that fails the gate is GLASS IoU per view, floor IOU_FLOOR (0.85): the first run (uncut1, car2nb) measured 0.973 front, 0.959 and
# 0.964 sides and 0.902 rear, the weakest because the rear key view registers 7 mm out. Lamps are reported here; their area is gated
# by lampgate.py. This compares the mask with the key views, which are edited reference pictures: it is not a comparison against a photograph.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage as ndi
from PIL import Image
import cutlamps as CL
import lampmask as LM
import lampgate

IOU_FLOOR, MIN_KEY_PX = 0.85, 400


def px_per_mm_inverse(cam):
    """mm per image pixel of a view: the longest of the projected 1 m steps along x, y, z at the origin."""
    a = cam.proj(np.array([[0, 0, 0.0]]))
    steps = [np.hypot(*[(cam.proj(np.array([v]))[k] - a[k])[0] for k in (0, 1)]) for v in ([0, 0, 1000.0], [0, 1000.0, 0], [1000.0, 0, 0])]
    return 1000.0 / max(steps)


def load_car(body_p, car_p):
    """The body and the car's outside texels with the mask map's classes: (body, texel points pt, normals nr, {class: texel bool})."""
    mm = float(os.environ['CAR_MM']); body = CL.Body(CL.read_glb(body_p)[0], mm)
    out = [p for p in CL.read_glb(car_p) if p['name'] == 'outside'][0]
    rgba = lampgate.read_outside_and_mask(car_p)[3]
    if rgba is None: raise SystemExit('car.glb carries no mask map')
    P = (out['pos'] - body.c0) * body.MM; N = out['nrm'] / np.maximum(np.linalg.norm(out['nrm'], axis=1, keepdims=True), 1e-12)
    size = LM.SIZE; ids = LM.raster_ids(out['uv'], out['idx'], size); yy, xx, tri, pt, nr = LM.texel_points(P, N, out['uv'], out['idx'], ids, size)
    return body, pt, nr, {c: rgba[yy, xx, k] > 127 for k, c in enumerate(LM.CLASSES)}


def project_view(body, pt, nr, v, mv):
    """One mesh view's frame: (cam, registration report, candidate texel ids, their pixels iy, ix, H, W). Texels the view sees square, as maskgate.measure reads them."""
    H, W = mv.shape[:2]
    cam, reg = CL.register_view(body, v, mv)
    u, w = cam.proj(pt); wt = np.clip((nr @ cam.t - LM.MIN_GRAZE) / 0.3, 0, 1)
    inside = (u > 1) & (u < W - 2) & (w > 1) & (w < H - 2); cand = np.where(inside & (wt > 0.3))[0]
    O, D = cam.rays(u[cand], w[cand]); th = CL.cast(body.scn, O, D)['t_hit'] - CL.FAR; cand = cand[np.abs(th + pt[cand] @ cam.t) < LM.VIS_MM]
    iy, ix = np.clip(w[cand].astype(int), 0, H - 1), np.clip(u[cand].astype(int), 0, W - 1)
    return cam, reg, cand, iy, ix, H, W


def measure(body_p, car_p, key_dir, mesh_dir):
    body, pt, nr, cls = load_car(body_p, car_p)
    res = {}
    for v in CL.VIEWS:
        k8 = np.asarray(Image.open(f'{key_dir}/{v}.png').convert('RGB')); mv = CL.load_rgb(f'{mesh_dir}/{v}.png'); H, W = mv.shape[:2]
        cam, reg, cand, iy, ix, H, W = project_view(body, pt, nr, v, mv)
        kr = np.asarray(Image.fromarray(k8).resize((W, H), Image.Resampling.LANCZOS)).astype(np.float32) / 255.0
        q, fit = CL.fit_frame(mv, kr)
        key = {c: CL.warp_frame(q, np.asarray(Image.fromarray(LM.key_mask(k8, LM.KEYS[c]).astype(np.float32), 'F').resize((W, H), Image.Resampling.BILINEAR)), (H, W)) > 0.5 for c in LM.CLASSES}
        pxmm = px_per_mm_inverse(cam)
        seen = np.zeros((H, W), bool); seen[iy, ix] = True; seen = ndi.binary_closing(seen, iterations=3)
        r = {'mesh_reg_mm': reg, 'mm_per_px': round(float(pxmm), 3)}
        for c in LM.CLASSES:
            pred = np.zeros((H, W), bool); pred[iy, ix] = cls[c][cand]
            pred = ndi.binary_closing(pred, iterations=2) & seen; kk = key[c] & seen
            if kk.sum() < 30 and pred.sum() < 30: continue
            inter = (pred & kk).sum(); union = (pred | kk).sum()
            e = {'key_px': int(kk.sum()), 'mask_px': int(pred.sum()), 'iou': round(float(inter / max(union, 1)), 3), 'recall': round(float(inter / max(kk.sum(), 1)), 3), 'precision': round(float(inter / max(pred.sum(), 1)), 3)}
            if c == 'glass':
                lab, n = ndi.label(kk); big = np.isin(lab, [i for i in range(1, n + 1) if (lab == i).sum() >= MIN_KEY_PX])
                kedge = big & ~ndi.binary_erosion(big); mb = ndi.binary_dilation(big, iterations=6) & pred; medge = mb & ~ndi.binary_erosion(mb)
                if kedge.any() and medge.any():
                    d = np.r_[ndi.distance_transform_edt(~medge)[kedge], ndi.distance_transform_edt(~kedge)[medge]]
                    e['edge_mm_p50'] = round(float(np.median(d)) * float(pxmm), 1); e['edge_mm_p95'] = round(float(np.percentile(d, 95)) * float(pxmm), 1)
                e['pieces_over_400px'] = int(sum((lab == i).sum() >= MIN_KEY_PX for i in range(1, n + 1)))
            r[c] = e
        res[v] = r
    return res


def main():
    body_p, car_p, key_dir, mesh_dir, outp = sys.argv[1:6]
    views = measure(body_p, car_p, key_dir, mesh_dir)
    rows = {v: r['glass'] for v, r in views.items() if 'glass' in r and r['glass']['key_px'] >= MIN_KEY_PX}
    low = [f"{v} {g['iou']}" for v, g in rows.items() if g['iou'] < IOU_FLOOR]
    res = {'iou_floor': IOU_FLOOR, 'glass_rows': {v: g['iou'] for v, g in rows.items()}, 'views': views, 'compared_with': 'the key views (edited reference pictures), not a photograph',
           'PASS': bool(rows) and not low, 'why': 'glass IoU holds in every view that shows glass' if rows and not low else (f'glass IoU under {IOU_FLOOR}: {", ".join(low)}' if low else 'no view shows glass')}
    json.dump(res, open(outp, 'w'), indent=1); print(json.dumps({k: res[k] for k in ('iou_floor', 'glass_rows', 'PASS', 'why')}))


if __name__ == '__main__': main()
