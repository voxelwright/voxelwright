# Wheel record against the reference side view, in arch radii (#960 husk10b).
#   python -I wheelgate.py <car.json> <views dir> <source.glb> <wells.json> <out.json>
# Reads what the engine reads from the shipped manifest (arch_centre_mm[0] as the axle x, default_centre_y_mm, radius_mm.default)
# and measures the rest itself: the reference view's tyres and arches (wheelview.measure + arches, a Kasa fit on the lip's inner
# edge), the mesh's arches (wells.json, the same fit on the mesh) and the mesh's arch edge over the hub (meshside.py).
# Rows per wheel, each a ratio to that wheel's arch radius, record against reference, within TOL:
#   tyre_r:  default tyre radius / arch radius
#   centre_y: (hub y - arch centre y) / arch radius   (up +)
#   centre_x: (axle x the engine reads - arch centre x) / arch radius (forward +); the engine and render5.py take the axle x from
#             arch_centre_mm[0], so this row only catches a record whose axle left its arch; the reference's 0.006-0.010 offset is not applied
#   gap:     (arch edge over the hub - tyre top) / arch radius  (an independent read of the arch: the edge, not the circle)
#   sill:    (sill - tyre bottom) / arch radius  (independent of the arch fit: the sill rule of wheelview.py / meshside.py)
# and per axle left/right: |radius| and |hub y| differences / arch radius within LR_TOL.
# TOL 0.025 R_arch is about 10 mm on this car's 411-420 mm arches: half of the 0.05 R_arch oversize the owner saw in husk8.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, wheelview, meshside
from PIL import Image
TOL, LR_TOL = 0.025, 0.01
carp, views, srcp, wellp, outp = sys.argv[1:6]
car = json.load(open(carp)); whl = car['wheels']['wheels']; wells = json.load(open(wellp)); car_mm = float(car['car_length_mm'])
os.environ['CAR_MM'] = str(car_mm)
lp = f'{views}/left.png'; lv = wheelview.measure(lp, car_mm); arch = wheelview.arches(lp, lv['wheels'])
fg = np.asarray(Image.open(lp).convert('L')).astype(float) < 225
cols = np.nonzero(fg.sum(0) > 3)[0]; x0, x1 = cols.min(), cols.max(); endh = lambda a, b: np.nonzero(fg[:, a:b].any(1))[0].min()
front_left = endh(x0, x0 + (x1 - x0) // 8) > endh(x1 - (x1 - x0) // 8, x1); fwd = -1 if front_left else 1
ref = {}
for k, (w, a) in enumerate(zip(lv['wheels'], arch)):
    end = 'front' if (k == 0) == front_left else 'rear'; Ra = a['arch_radius_px']
    ref[end] = {'tyre_r': w['radius_px'] / Ra, 'centre_y': (a['arch_centre_px'][1] - w['centre_px'][1]) / Ra,
                'centre_x': fwd * (w['centre_px'][0] - a['arch_centre_px'][0]) / Ra, 'gap': w['gap_above_tyre_px'] / Ra, 'sill': w['sill_above_floor_px'] / Ra}
ms = meshside.measure(srcp, wells, {e: whl[f'{e}_left']['radius_mm']['default'] for e in ('front', 'rear')})
mfwd = 1 if wells['front_is'] == 'x>0' else -1
rows = {}; ok = True
for key, w in whl.items():
    end = key.split('_')[0]; wv = wells['wheels'][key]; Ra = wv['arch_radius_mm']; R = w['radius_mm']['default']; cy = w['default_centre_y_mm']
    got = {'tyre_r': R / Ra, 'centre_y': (cy - wv['arch_centre_y_mm']) / Ra, 'centre_x': mfwd * (w['arch_centre_mm'][0] - wv['arch_centre_x_mm']) / Ra,
           'gap': (ms['wheels'][key]['arch_edge_y_mm'] - (cy + R)) / Ra, 'sill': (ms['sill_y_mm'] - (cy - R)) / Ra}
    r_ = {}
    for n in got:
        d = got[n] - ref[end][n]; p = abs(d) <= TOL; ok &= p
        r_[n] = {'record': round(got[n], 4), 'reference': round(ref[end][n], 4), 'diff': round(d, 4), 'diff_mm': round(d * Ra, 1), 'pass': bool(p)}
    rows[key] = r_
lr = {}
for end in ('front', 'rear'):
    a_, b_ = whl[f'{end}_left'], whl[f'{end}_right']; Ra = wells['wheels'][f'{end}_left']['arch_radius_mm']
    dr = abs(a_['radius_mm']['default'] - b_['radius_mm']['default']) / Ra; dy = abs(a_['default_centre_y_mm'] - b_['default_centre_y_mm']) / Ra
    p = dr <= LR_TOL and dy <= LR_TOL; ok &= p; lr[end] = {'radius_diff': round(dr, 4), 'centre_y_diff': round(dy, 4), 'pass': bool(p)}
res = {'units': 'arch radii', 'tolerance': TOL, 'left_right_tolerance': LR_TOL, 'wheels': rows, 'left_right': lr, 'pass': bool(ok)}
json.dump(res, open(outp, 'w'), indent=1)
for k, r_ in rows.items(): print(k, {n: (v['record'], v['reference'], v['diff'], v['pass']) for n, v in r_.items()})
print('left/right', lr); print('wheel gate pass', ok)
