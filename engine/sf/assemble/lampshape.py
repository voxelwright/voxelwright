# Tail-lamp SHAPE gate (#1002): is the game car's tail lamp the shape of the reference's, on each side?
#   python -I lampshape.py <body.glb> <car.glb> <mesh views dir> <reference views dir> <out lampshape.json>      (CAR_MM set)
# lampgate.py gates a lamp's area and maskgate.py compares the mask with the KEY views, which the lampmask stage itself reads. This row
# reads a picture the stage does not: the reference rear view (the plain pearl-white render the sheet was made from, wheels on). Its lamps
# are the red and dark-red pixels (r over 60 and over 1.5 x g and 1.5 x b), grouped into lamps, each the convex hull of its red pixels (the
# glass inside a ring lamp is dark; the rim and glow enclose it), keeping the groups at least 40% of the biggest (the bumper reflectors are red too, 20%). The reference registers to the mesh's rear view
# the way maskgate registers a key view (padded to the view's aspect with its edge row as the sheet composer did, then cutlamps.fit_frame),
# and the game car's tail lamp is the mask map's B channel projected into the same view (texels the view sees square, as maskgate does).
# Per side of the car (split at the silhouette's middle column): IoU of the two, floor IOU_FLOOR = 0.7. A car whose tail lamps lost a ring
# (one of two on a side) or whose lamp sits off its place fails; selftest.py holds both.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
from scipy import ndimage as ndi
from PIL import Image

IOU_FLOOR, MIN_PIECE_SHARE = 0.7, 0.4


def reference_lamps(img):
    """Boolean mask of the lamps in a reference rear view (RGB uint8). Red and dark-red pixels, grouped into lamps (pixels within 6 px per 1000 of
    width of each other: the rings of one lamp), pieces under 40% of the biggest group's red dropped (the bumper reflectors), and each lamp is the
    convex hull of its red pixels: a ring lamp's glass is dark, so only its rim and glow read red, and the housing is what they enclose."""
    from scipy.spatial import ConvexHull
    from PIL import ImageDraw
    a = img.astype(int); r, g, b = a[..., 0], a[..., 1], a[..., 2]
    red = (r > 60) & (r > 1.5 * g) & (r > 1.5 * b)
    lab, n = ndi.label(ndi.binary_dilation(red, iterations=max(3, round(img.shape[1] * 6 / 1000))))
    out = Image.new('L', (img.shape[1], img.shape[0]), 0)
    if not n: return np.zeros(red.shape, bool)
    size = np.array([(red & (lab == i)).sum() for i in range(1, n + 1)])
    for i, sz in enumerate(size, 1):
        if sz < MIN_PIECE_SHARE * size.max() or sz < 12: continue
        ys, xs = np.where(red & (lab == i)); pts = np.stack([xs, ys], 1).astype(float)
        hull = ConvexHull(pts); ImageDraw.Draw(out).polygon([tuple(pts[v]) for v in hull.vertices], fill=255)
    return np.asarray(out) > 0


def judge(pred, ref, seen):
    """Per side (left half, right half of `seen`'s columns): {'pred_px', 'ref_px', 'iou'} and PASS. pred, ref, seen are (H, W) bools in one frame."""
    cols = np.where(seen.any(0))[0]; mid = (cols[0] + cols[-1]) / 2.0
    X = np.arange(pred.shape[1])[None, :] * np.ones((pred.shape[0], 1))
    rows = {}
    for name, half in (('image_left', X < mid), ('image_right', X >= mid)):
        p, q = pred & half, ref & half & seen
        u = (p | q).sum()
        rows[name] = {'pred_px': int(p.sum()), 'ref_px': int(q.sum()), 'iou': round(float((p & q).sum() / u), 3) if u else 0.0}
    # A red body can join the two lights into the convex hull of the boot.
    # A mask that covers more of the visible rear than the remaining body
    # cannot independently establish the shape of two lamps.
    ok = not flooded_reference(rows, seen) and all(r['ref_px'] >= 30 and r['iou'] >= IOU_FLOOR for r in rows.values())
    return rows, ok


def flooded_reference(rows, seen):
    return 2 * sum(r['ref_px'] for r in rows.values()) > np.count_nonzero(seen)


def main():
    import cutlamps as CL, lampmask as LM, maskgate as MG
    body_p, car_p, mesh_dir, ref_dir, outp = sys.argv[1:6]
    body, pt, nr, cls = MG.load_car(body_p, car_p, sys.argv[6] if len(sys.argv) > 6 else None, mesh_dir)
    mv = CL.load_rgb(f'{mesh_dir}/rear.png'); H, W = mv.shape[:2]
    cam, reg, cand, iy, ix, H, W = MG.project_view(body, pt, nr, 'rear', mv)
    seen = np.zeros((H, W), bool); seen[iy, ix] = True; seen = ndi.binary_closing(seen, iterations=3)
    pred = np.zeros((H, W), bool); pred[iy, ix] = cls['tail'][cand]; pred = ndi.binary_closing(pred, iterations=2) & seen
    ref8 = np.asarray(Image.open(f'{ref_dir}/rear.png').convert('RGB'))
    lamps = reference_lamps(ref8).astype(np.float32)
    # the reference into the mesh view's frame: scale to the view's height, pad the width with the edge column, then fit_frame as for a key view
    w2 = round(ref8.shape[1] * H / ref8.shape[0])
    def to_view(im, resample):
        a = np.asarray(Image.fromarray(im).resize((w2, H), resample)); pad = W - w2
        if pad < 0: a = a[:, -pad // 2: -pad // 2 + W]; pad = 0
        return np.pad(a, ((0, 0), (pad // 2, pad - pad // 2)) + ((0, 0),) * (a.ndim - 2), mode='edge')
    refrgb = to_view(ref8, Image.Resampling.LANCZOS).astype(np.float32) / 255.0
    q, fit = CL.fit_frame(mv, refrgb)
    ref = CL.warp_frame(q, to_view(lamps, Image.Resampling.BILINEAR), (H, W)) > 0.5
    ref = ndi.binary_closing(ref, iterations=2) & seen
    rows, ok = judge(pred, ref, seen)
    res = {'iou_floor': IOU_FLOOR, 'sides': rows, 'registration': {'mesh_reg_mm': reg, 'ref_fit': fit}, 'compared_with': 'the reference rear view (red and dark-red lamp pixels), which the lampmask stage does not read',
           'PASS': ok, 'why': 'each side\'s tail lamp has the reference lamp\'s shape' if ok else 'a tail lamp side is under the IoU floor or finds no reference lamp: ' + ', '.join(f'{k} {v["iou"]}' for k, v in rows.items())}
    if flooded_reference(rows, seen):
        res['why'] = 'The reference marks most of the rear as tail lamps. Use a neutral body colour in the reference sheet and keep the red lenses.'
    json.dump(res, open(outp, 'w'), indent=1)
    d = os.path.dirname(os.path.abspath(outp)); sc = lambda m: (m * 255).astype(np.uint8)
    Image.fromarray(np.stack([sc(pred), sc(ref), sc(seen) // 4], -1)).save(f'{d}/lampshape.png')  # R game lamp, G reference lamp, dim blue the car
    print(json.dumps({k: res[k] for k in ('iou_floor', 'sides', 'PASS', 'why')}))


if __name__ == '__main__': main()
