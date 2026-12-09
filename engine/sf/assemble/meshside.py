# Side-silhouette landmarks of a mesh in the wheels' frame (report.frame: mm, y up from the mesh's lowest point), measured
# with the same rules wheelview.py uses on the reference side view (#960 husk8):
#   sill_y: median silhouette bottom over the columns between the two arches, outside |x - arch x| < 1.15 R;
#   arch edge per wheel: in the columns within 0.25 R of the arch x, the lowest OUTER skin (within 60 mm of that side's
#   95th-percentile outboard position, i.e. the lip/cladding, not the well liner behind it) above the arch centre; median.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, open3d as o3d, glbio, report
def measure(src, wells, radius_mm, step=4.0):
    m = glbio.read(src, want_image=False); to, MM = report.frame(m['pos']); P = to(m['pos']).astype(np.float32)
    s = o3d.t.geometry.RaycastingScene(); s.add_triangles(o3d.core.Tensor(P), o3d.core.Tensor(m['idx'].astype(np.uint32)))
    xs = np.arange(P[:, 0].min() + step, P[:, 0].max() - step, step); ys = np.arange(-50, P[:, 1].max() + 50, step / 2)
    X, Y = np.meshgrid(xs, ys); res = {'roof_y_mm': round(float(P[:, 1].max()), 1), 'wheels': {}}
    for side in (1, -1):
        org = np.stack([X.ravel(), Y.ravel(), np.full(X.size, side * 3000.0)], 1)
        r = s.cast_rays(o3d.core.Tensor(np.concatenate([org, np.tile([0, 0, -side * 1.0], (X.size, 1))], 1).astype(np.float32)))
        t = r['t_hit'].numpy().reshape(X.shape); hit = np.isfinite(t); o = np.where(hit, 3000.0 - t, -np.inf)
        outer = o > np.percentile(o[hit], 95) - 60
        cols = hit.any(0); bot = np.where(cols, ys[np.argmax(hit, 0)], np.nan)
        excl = np.zeros(len(xs), bool); cx_ = []
        for k, w in wells['wheels'].items():
            excl |= np.abs(xs - w['arch_centre_x_mm']) < 1.15 * radius_mm[k.split('_')[0]]; cx_.append(w['arch_centre_x_mm'])
        between = (xs > min(cx_)) & (xs < max(cx_)) & ~excl & cols
        res.setdefault('sill_y_mm', []).append(float(np.median(bot[between])))
        res.setdefault('body_low_y_mm', []).append(float(np.nanpercentile(bot[cols & ~excl], 1)))
        for k, w in wells['wheels'].items():
            R = radius_mm[k.split('_')[0]]; cx, cy = w['arch_centre_x_mm'], w['arch_centre_y_mm']
            cc = np.where(np.abs(xs - cx) < 0.25 * R)[0]; e = []
            for c in cc:
                rows = np.where(outer[:, c] & (ys > cy))[0]
                if len(rows): e.append(ys[rows.min()])
            if e and np.sign(np.mean(P[:, 2])) is not None:
                res['wheels'].setdefault(k, []).append(float(np.median(e)))
    res['sill_y_mm'] = round(float(np.mean(res['sill_y_mm'])), 1); res['body_low_y_mm'] = round(float(np.mean(res['body_low_y_mm'])), 1)
    # each wheel was measured from both sides; the side facing it is the one whose edge is lower-or-equal? use the min
    # (the far side's lip is hidden behind the near side's well, which only raises the found edge)
    res['wheels'] = {k: {'arch_edge_y_mm': round(min(v), 1), 'both_sides': [round(x, 1) for x in v]} for k, v in res['wheels'].items()}
    return res
if __name__ == '__main__':
    print(json.dumps(measure(sys.argv[1], json.load(open(sys.argv[2])), json.loads(sys.argv[3]))))  # <src.glb> <wells.json> '{"front": R, "rear": R}' (mm); CAR_MM set
