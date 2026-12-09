# The uncut route's wheel gate (#1002): do the wheels sit in this body's own arches?
#   python -I wheelgate_uncut.py <car.json> <source.glb> <wells.json> <out.json>      (CAR_MM set)
# Reads what the engine reads from the shipped manifest (default_centre_x_mm, default_centre_y_mm, radius_mm.default) and measures the rest
# off the mesh: the arch EDGE over each hub (meshside.py: the lowest outer skin above the arch centre in the columns about the axle), which
# wheels_arch.py never reads (it places by the arch's circle fit), and the arch circle (wells.py). Rows, in mm:
#   top_gap:  arch edge - tyre top, within [TOP_GAP_MIN, TOP_GAP_MAX] (a tyre 89 to 94 mm under the arch, as when another car's ratios
#             were used, fails; a tyre through the arch fails)
#   inside:   arch radius - (distance of the hub from the arch centre + tyre radius) at least INSIDE_MIN (the tyre lies inside the arch circle)
#   axle_x:   |axle x - arch centre x| within AXLE_TOL
# and for the car: tyre bottoms in one plane (spread within GROUND_TOL), left and right radii within LR_TOL.
import sys, os, json
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import numpy as np, meshside
TOP_GAP_MIN, TOP_GAP_MAX, INSIDE_MIN, AXLE_TOL, GROUND_TOL, LR_TOL = 8.0, 50.0, 8.0, 10.0, 5.0, 5.0


def judge(whl, wells, edge_y):
    """(rows, car-level rows, pass) from the manifest's wheels, the wells and each wheel's arch edge y."""
    rows = {}; ok = True
    for key, w in whl.items():
        wv = wells['wheels'][key]; R = w['radius_mm']['default']; cx, cy = w['default_centre_x_mm'], w['default_centre_y_mm']
        top_gap = edge_y[key] - (cy + R)
        inside = wv['arch_radius_mm'] - (float(np.hypot(cx - wv['arch_centre_x_mm'], cy - wv['arch_centre_y_mm'])) + R)
        dx = abs(cx - wv['arch_centre_x_mm'])
        r_ = {'top_gap_mm': {'value': round(top_gap, 1), 'pass': bool(TOP_GAP_MIN <= top_gap <= TOP_GAP_MAX)},
              'inside_mm': {'value': round(inside, 1), 'pass': bool(inside >= INSIDE_MIN)},
              'axle_x_mm': {'value': round(dx, 1), 'pass': bool(dx <= AXLE_TOL)}, 'bottom_y_mm': round(cy - R, 1)}
        ok &= all(v['pass'] for v in r_.values() if isinstance(v, dict)); rows[key] = r_
    bottoms = [r_['bottom_y_mm'] for r_ in rows.values()]; spread = max(bottoms) - min(bottoms)
    lr = {}
    for end in ('front', 'rear'):
        a, b = whl[f'{end}_left']['radius_mm']['default'], whl[f'{end}_right']['radius_mm']['default']
        lr[end] = {'radius_diff_mm': round(abs(a - b), 1), 'pass': bool(abs(a - b) <= LR_TOL)}; ok &= lr[end]['pass']
    car = {'ground_spread_mm': {'value': round(spread, 1), 'pass': bool(spread <= GROUND_TOL)}, 'left_right': lr}; ok &= car['ground_spread_mm']['pass']
    return rows, car, bool(ok)


def main():
    carp, srcp, wellp, outp = sys.argv[1:5]
    car = json.load(open(carp)); whl = car['wheels']['wheels']; wells = json.load(open(wellp)); os.environ['CAR_MM'] = str(car['car_length_mm'])
    ms = meshside.measure(srcp, wells, {e: whl[f'{e}_left']['radius_mm']['default'] for e in ('front', 'rear')})
    rows, carrows, ok = judge(whl, wells, {k: ms['wheels'][k]['arch_edge_y_mm'] for k in whl})
    res = {'units': 'mm', 'bands': {'top_gap': [TOP_GAP_MIN, TOP_GAP_MAX], 'inside_min': INSIDE_MIN, 'axle_x_tol': AXLE_TOL, 'ground_spread_tol': GROUND_TOL, 'left_right_tol': LR_TOL},
           'wheels': rows, 'car': carrows, 'pass': ok}
    json.dump(res, open(outp, 'w'), indent=1)
    for k, r_ in rows.items(): print(k, {n: v['value'] if isinstance(v, dict) else v for n, v in r_.items()}, 'pass' if all(v['pass'] for v in r_.values() if isinstance(v, dict)) else 'FAIL')
    print('car', carrows); print('wheel fit pass', ok)


if __name__ == '__main__': main()
