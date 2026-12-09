# The baked-light gate (#1002), read from the car's own colour map: how much the paint's brightness still varies over
# the car at a scale no paint detail has. A painted car is one colour; light left in its colour map shows as a band the
# game's own light (and every repaint) carries.
#   python -I lightgate.py <car.glb> <paint json (zebra of the same car: paint_rgb)> <out json>
# Paint: delight.paint_class (paint in light and in shadow). Each paint texel is placed on the mesh (mm) and binned in
# CELL_MM cells; each cell's luminance is the mean of the cells within SCALE_MM on the surface (normal within 60 deg),
# area-weighted by texel count. spread = (p95 - p5) / mean of that smoothed linear luminance over the paint's texels.
# 100 mm: wider than every paint detail delight keeps (40 mm), so what is left is lighting.
# PASS when spread <= LIMIT (0.2). Measured December 9, 2026: car 2 0.329 before, 0.039 after delight; the Rove 0.561 and 0.048.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np
import delight as dl

CELL_MM, SCALE_MM, LIMIT = 20.0, 100.0, float(os.environ.get('LIGHTGATE_LIMIT', '0.2'))

def spread(path, paint_rgb):
    body, col, cov, pos, nrm = dl.surface(path); P = dl.paint_class(col, cov, paint_rgb); sel = P[cov]
    lum = dl.lin(col[P]) @ dl.W_LUM; cp, cn, cv, cnt = dl.cells(pos[sel], nrm[sel], lum, CELL_MM)
    idx = dl.neighbours(cp, cn, cp, cn, SCALE_MM, 96)
    w = np.where(idx >= 0, cnt[np.maximum(idx, 0)], 0); v = np.where(idx >= 0, cv[np.maximum(idx, 0)], 0)
    sm = (w * v).sum(1) / w.sum(1).clip(1)
    order = np.argsort(sm); cw = np.cumsum(cnt[order]) / cnt.sum()
    p5, p50, p95 = (float(sm[order][np.searchsorted(cw, q)]) for q in (0.05, 0.5, 0.95)); mean = float((sm * cnt).sum() / cnt.sum())
    return {'paint_texels': int(P.sum()), 'cells': int(len(cv)), 'scale_mm': SCALE_MM, 'mean_lum_linear': round(mean, 4),
            'p5': round(p5, 4), 'p50': round(p50, 4), 'p95': round(p95, 4), 'spread': round((p95 - p5) / max(mean, 1e-6), 3)}

if __name__ == '__main__':
    glb, pj, outp = sys.argv[1:4]; r = spread(glb, json.load(open(pj))['paint_rgb']); r['limit'] = LIMIT
    r['verdict'] = 'PASS' if r['spread'] <= LIMIT else 'FAIL'; r['glb'] = glb
    os.makedirs(os.path.dirname(os.path.abspath(outp)), exist_ok=True); json.dump(r, open(outp, 'w'), indent=1); print(json.dumps(r))
