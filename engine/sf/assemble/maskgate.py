# The uncut route's glass gate (#1002): does the mask map in car.glb reproduce the key views' glass?
#   python -I maskgate.py <body.glb> <car.glb> <key views dir> <mesh views dir> <out maskgate.json>      (CAR_MM set)
# Reads the finished car.glb (its outside mesh and its mask map, the way lampgate.py does), registers each key view to the body as
# lampmask.py does (the mesh view to the body by silhouette, the key view onto the mesh view), takes the outside texels that view sees
# square (weight > 0.3 and a ray from the view hits the body within VIS_MM of the texel), splats each class onto the view's image and
# compares the splat with the key view's own class mask. Per view and class: IoU, recall (key pixels the mask covers) and precision.
# Glass also gets its edge error: the distance from each edge pixel of the mask's glass to the nearest edge pixel of the key glass,
# in pixels and in mm by the view's scale (pieces of 400 px or more: windscreen, door glass, rear glass).
# The row that fails the gate is GLASS IoU per view (floor IOU_FLOOR = 0.85) AND glass edge quality (#961: smooth
# chart-local seam `jaggy_ratio <= 0.18`, detached specks on paint charts `speck_px <= 120`, interior glass gutters
# bled `gutter_miss_share <= 0.05`, and an anti-aliased ramp on the seam `aa_seam_share >= 0.80`). Lamps are reported
# here; their area is gated by lampgate.py. This compares the mask with the key views, which are edited reference
# pictures: it is not a comparison against a photograph.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage as ndi
from PIL import Image
import cutlamps as CL
import lampmask as LM
import lampgate

IOU_FLOOR, MIN_KEY_PX = 0.85, 400
# Glass-edge quality bounds (#961): catch ragged sawtooth seams, detached specks on paint charts, unbled UV-chart
# gutters (bilinear/mipmap sampling R=0 beside glass) and hard binary 0/255 staircases that show at ~3 m close-up.
EDGE_JAGGY_MAX, SPECK_INTERIOR_MAX_PX, SPECK_BORDER_MAX_PX, SPECK_PX_MAX, GUTTER_MISS_MAX, AA_SEAM_MIN = 0.18, 50, 16, 120, 0.05, 0.80


def px_per_mm_inverse(cam):
    """mm per image pixel of a view: the longest of the projected 1 m steps along x, y, z at the origin."""
    a = cam.proj(np.array([[0, 0, 0.0]]))
    steps = [np.hypot(*[(cam.proj(np.array([v]))[k] - a[k])[0] for k in (0, 1)]) for v in ([0, 0, 1000.0], [0, 1000.0, 0], [1000.0, 0, 0])]
    return 1000.0 / max(steps)


def load_car_atlas(body_p, car_p):
    """The body, outside texels, class bools, mask RGBA8 array and covered-triangle id map."""
    mm = float(os.environ['CAR_MM']); body = CL.Body(CL.read_glb(body_p)[0], mm)
    out = [p for p in CL.read_glb(car_p) if p['name'] == 'outside'][0]
    rgba = lampgate.read_outside_and_mask(car_p)[3]
    if rgba is None: raise SystemExit('car.glb carries no mask map')
    P = (out['pos'] - body.c0) * body.MM; N = out['nrm'] / np.maximum(np.linalg.norm(out['nrm'], axis=1, keepdims=True), 1e-12)
    size = rgba.shape[0]; ids = LM.raster_ids(out['uv'], out['idx'], size); yy, xx, tri, pt, nr = LM.texel_points(P, N, out['uv'], out['idx'], ids, size)
    return body, pt, nr, {c: rgba[yy, xx, k] > 127 for k, c in enumerate(LM.CLASSES)}, rgba, ids


def load_car(body_p, car_p):
    """The body and the car's outside texels with the mask map's classes: (body, texel points pt, normals nr, {class: texel bool})."""
    return load_car_atlas(body_p, car_p)[:4]


def glass_edge_quality(glass_u8, covered, speck_interior_max_px=SPECK_INTERIOR_MAX_PX, speck_border_max_px=SPECK_BORDER_MAX_PX):
    """Measures glass-mask edge quality directly from the 8-bit glass channel (R) and covered atlas mask (ids > 0):
    - gutter_miss_share: interior glass texels (not on a glass/paint seam) 8-adjacent to an uncovered texel with R <= 127.
    - jaggy_ratio: share of covered glass/paint seam band disagreeing with a chart-local smooth contour (sigma=2.0).
    - speck_px / specks: detached glass islands (< speck_interior_max_px strictly inside paint, or < speck_border_max_px
      at a UV chart border) sitting on UV charts that also contain paint.
    - holes_px: covered non-glass pixels completely enclosed inside glass within a UV chart.
    - aa_seam_share: share of covered glass/paint seam texels (both sides) carrying intermediate ramp values (1..254).
    """
    H, W = covered.shape
    g = (glass_u8 > 127) & covered
    paint = covered & ~g
    struct8 = np.ones((3, 3), int)
    seam_all = g & ndi.binary_dilation(paint, structure=struct8)
    g_interior = g & ~seam_all
    uncov_adj_g = g_interior & ndi.binary_dilation(~covered, structure=struct8)
    uncov_low_adj_g = g_interior & ndi.binary_dilation((~covered) & (glass_u8 <= 127), structure=struct8)
    gutter_miss_px = int(uncov_low_adj_g.sum())
    gutter_miss_share = float(gutter_miss_px / max(int(uncov_adj_g.sum()), 1)) if uncov_adj_g.any() else 0.0

    chart_id, _ = ndi.label(covered, structure=struct8)
    slices = ndi.find_objects(chart_id)
    glass_charts = np.unique(chart_id[g])
    glass_charts = glass_charts[glass_charts > 0]
    seam_total = 0; jaggy_total = 0; holes_total = 0; specks = 0; speck_px = 0
    aa_num = 0; aa_den = 0
    pad = 8
    for cid in glass_charts:
        sl = slices[cid - 1]
        y0 = max(0, sl[0].start - pad); y1 = min(H, sl[0].stop + pad)
        x0 = max(0, sl[1].start - pad); x1 = min(W, sl[1].stop + pad)
        sub_cov = (chart_id[y0:y1, x0:x1] == cid)
        sub_g = g[y0:y1, x0:x1] & sub_cov
        sub_p = sub_cov & ~sub_g
        if not sub_p.any(): continue
        sub_r = glass_u8[y0:y1, x0:x1]
        sub_border = sub_cov & ndi.binary_dilation(~sub_cov, structure=struct8)
        seam_g = sub_g & ndi.binary_dilation(sub_p, iterations=1)
        seam_p = sub_p & ndi.binary_dilation(sub_g, iterations=1)
        seam_n = int(seam_g.sum())
        if seam_n == 0: continue
        seam_total += seam_n
        seam_both = seam_g | seam_p
        aa_num += int(((sub_r[seam_both] > 0) & (sub_r[seam_both] < 255)).sum())
        aa_den += int(seam_both.sum())
        gl, gn = ndi.label(sub_g)
        if gn > 0:
            gs = np.bincount(gl.ravel()); gs[0] = 0
            for i in range(1, gn + 1):
                lim = speck_border_max_px if ((gl == i) & sub_border).any() else speck_interior_max_px
                if gs[i] < lim: specks += 1; speck_px += int(gs[i])
        _, idx = ndi.distance_transform_edt(~sub_cov, return_indices=True)
        pad_g = sub_g[idx[0], idx[1]]
        holes_total += int((ndi.binary_fill_holes(pad_g) & ~pad_g & sub_cov).sum())
        sm = ndi.gaussian_filter(pad_g.astype(np.float32), 2.0) > 0.5
        band = ndi.binary_dilation(seam_g, iterations=3) & sub_cov
        jaggy_total += int(((sub_g ^ sm) & band).sum())
    return {
        'seam_px': seam_total,
        'jaggy_ratio': round(float(jaggy_total / max(seam_total, 1)), 3) if seam_total else 0.0,
        'specks': specks,
        'speck_px': speck_px,
        'holes_px': holes_total,
        'gutter_miss_px': gutter_miss_px,
        'gutter_miss_share': round(gutter_miss_share, 3),
        'aa_seam_share': round(float(aa_num / max(aa_den, 1)), 3) if aa_den else 1.0,
    }


def judge_edge_quality(q):
    """Judges `glass_edge_quality` output against the close-up seam ceilings/floors (#961)."""
    bad = []
    if q['seam_px'] > 0:
        if q['jaggy_ratio'] > EDGE_JAGGY_MAX: bad.append(f"jaggy_ratio {q['jaggy_ratio']} > {EDGE_JAGGY_MAX}")
        if q['speck_px'] > SPECK_PX_MAX: bad.append(f"speck_px {q['speck_px']} > {SPECK_PX_MAX} ({q['specks']} specks)")
        if q['aa_seam_share'] < AA_SEAM_MIN: bad.append(f"aa_seam_share {q['aa_seam_share']} < {AA_SEAM_MIN}")
    if q['gutter_miss_share'] > GUTTER_MISS_MAX: bad.append(f"gutter_miss_share {q['gutter_miss_share']} > {GUTTER_MISS_MAX} ({q['gutter_miss_px']} px)")
    return {
        **q,
        'limits': {'jaggy_ratio_max': EDGE_JAGGY_MAX, 'speck_px_max': SPECK_PX_MAX, 'gutter_miss_share_max': GUTTER_MISS_MAX, 'aa_seam_share_min': AA_SEAM_MIN},
        'PASS': not bad,
        'why': 'glass seam is smooth, anti-aliased, speck-free and gutter-bled' if not bad else 'ragged glass edge: ' + '; '.join(bad),
    }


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
    body, pt, nr, cls, rgba, ids = load_car_atlas(body_p, car_p)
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
    return res, judge_edge_quality(glass_edge_quality(rgba[..., 0], ids > 0))


def main():
    body_p, car_p, key_dir, mesh_dir, outp = sys.argv[1:6]
    views, edge_q = measure(body_p, car_p, key_dir, mesh_dir)
    rows = {v: r['glass'] for v, r in views.items() if 'glass' in r and r['glass']['key_px'] >= MIN_KEY_PX}
    low = [f"{v} {g['iou']}" for v, g in rows.items() if g['iou'] < IOU_FLOOR]
    iou_ok = bool(rows) and not low
    edge_ok = bool(edge_q['PASS'])
    why = []
    if not rows: why.append('no view shows glass')
    elif low: why.append(f'glass IoU under {IOU_FLOOR}: {", ".join(low)}')
    if not edge_ok: why.append(edge_q['why'])
    res = {'iou_floor': IOU_FLOOR, 'glass_rows': {v: g['iou'] for v, g in rows.items()}, 'edge_quality': edge_q, 'views': views,
           'compared_with': 'the key views (edited reference pictures), not a photograph',
           'PASS': iou_ok and edge_ok,
           'why': 'glass IoU and edge quality hold in every view that shows glass' if (iou_ok and edge_ok) else '; '.join(why)}
    json.dump(res, open(outp, 'w'), indent=1); print(json.dumps({k: res[k] for k in ('iou_floor', 'glass_rows', 'edge_quality', 'PASS', 'why')}))


if __name__ == '__main__': main()
