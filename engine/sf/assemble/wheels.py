# Wheel record from wells.json + the reference side views as the views node writes them (backdrop white, #1002).   python -I wheels.py <wells.json> <views dir> <out.json>   (CAR_MM in env)
# Per wheel: arch centre/radius, lip plane, usable depth. Fit rules (same for every car):
#  largest tyre radius = arch radius - 15 mm; smallest = arch radius / 1.25; largest width = usable depth p10 - 15 mm inset;
#  smallest width = 0.45 x default radius. husk10b: the default is taken relative to the arch, so it holds whatever the generator
#  did to the body's proportions. Per axle in the reference side views (mean of left and right): k_r = tyre radius / arch radius,
#  k_y = (hub y - arch centre y) / arch radius (up +), k_x = (hub x - arch centre x) / arch radius (forward +), the arch being
#  wheelview.arches() (the same Kasa fit on the lip's inner edge that wells.py does on the mesh). On this mesh: default radius
#  = k_r * R_arch, hub = arch centre + (k_x, k_y) * R_arch, width = 0.62 x default radius, all clamped into [min, max].
import sys, json, os
import numpy as np
from PIL import Image
wells = json.load(open(sys.argv[1])); views = sys.argv[2]; outp = sys.argv[3]; srcp = sys.argv[4] if len(sys.argv) > 4 else None
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__))); import wheelview
car_mm = float(os.environ['CAR_MM']); vw = {k: wheelview.measure(f'{views}/{k}.png', car_mm) for k in ('left', 'right')}
im = np.asarray(Image.open(f'{views}/left.png').convert('L')).astype(float); fg = im < 225
cols = np.nonzero(fg.sum(0) > 3)[0]; x0, x1 = cols.min(), cols.max()
endh = lambda c0, c1: np.nonzero(fg[:, c0:c1].any(1))[0].min()
front_left = endh(x0, x0 + (x1 - x0) // 8) > endh(x1 - (x1 - x0) // 8, x1)  # bonnet end (lower top) is the front
meas = {}
for view, front_is_left in (('left', front_left), ('right', not front_left)):
    ws = vw[view]['wheels']
    if len(ws) != 2: continue
    for k, w in enumerate(ws):
        end = 'front' if (k == 0) == front_is_left else 'rear'
        a = wheelview.arches(f'{views}/{view}.png', [w])[0]; Ra = a['arch_radius_px']; fwd = -1 if front_is_left else 1
        meas.setdefault(end, {})[view] = {'k_r': w['radius_px'] / Ra, 'k_y': (a['arch_centre_px'][1] - w['centre_px'][1]) / Ra,
                                          'k_x': fwd * (w['centre_px'][0] - a['arch_centre_px'][0]) / Ra, 'arch_fit_rms_px': a['fit_rms_px']}
for end, m_ in meas.items():
    vs = list(m_.values())
    for q in ('k_r', 'k_y', 'k_x'): m_[q] = round(float(np.mean([v[q] for v in vs])), 4)
    m_['left_right_diff_k_r'] = round(abs(vs[0]['k_r'] - vs[-1]['k_r']), 4)
rec = {'rules': {'max_radius': 'arch_radius - 15 mm', 'min_radius': 'arch_radius / 1.25 (top arch gap <= 25% of tyre radius)',
                 'max_width': 'usable depth p10 - 15 mm', 'min_width': '0.45 x default radius', 'default': 'reference side views, per axle: tyre radius / arch radius and hub offset / arch radius (wheelview.measure + arches), applied to this mesh arch (wells.py), clamped'},
       'view': {'mm_per_px': vw['left']['mm_per_px'], 'front_is_image_left_in_left_view': bool(front_left), 'measured': meas, 'right_is_mirrored_left': bool(np.array_equal(np.asarray(Image.open(f'{views}/left.png'))[:, ::-1], np.asarray(Image.open(f'{views}/right.png'))))}, 'wheels': {}}
for key, wv in wells['wheels'].items():
    end = key.split('_')[0]; R = wv['arch_radius_mm']; rmax = R - 15; rmin = R / 1.25
    d = wv['usable_depth_upper_disc_mm']; wmax = d['p10'] - 15
    rdef = float(np.clip(meas[end]['k_r'] * R, rmin, rmax)); wmin = 0.45 * rdef
    wdef = float(np.clip(0.62 * rdef, wmin, wmax))
    rec['wheels'][key] = {'arch_centre_mm': [wv['arch_centre_x_mm'], wv['arch_centre_y_mm']], 'arch_radius_mm': R,
        'lip_plane_outboard_mm': wv['lip_plane_outboard_mm'], 'usable_depth_mm': d,
        'radius_mm': {'min': round(rmin, 1), 'max': round(rmax, 1), 'default': round(rdef, 1)},
        'width_mm': {'min': round(wmin, 1), 'max': round(wmax, 1), 'default': round(wdef, 1)},
        'default_centre_y_mm': round(wv['arch_centre_y_mm'] + meas[end]['k_y'] * R, 1), 'default_centre_x_mm': round(wv['arch_centre_x_mm'] + (1 if wells['front_is'] == 'x>0' else -1) * meas[end]['k_x'] * R, 1),
        'centre_from': 'arch-relative: reference view hub offset / arch radius x this arch radius (wheels.py husk10b)', 'default_outer_face_outboard_mm': round(wv['lip_plane_outboard_mm'] - 15, 1)}
# Centre height (husk8): the reference side view ties the floor to the body by the sill (median silhouette bottom between
# the tyres, wheelview.py); the mesh's sill is measured with the same rule (meshside.py). Hub centre = mesh sill - the
# reference's sill height above the floor + the default radius (hub to floor, as the radius itself is measured). Cross-check:
# the arch edge (bottom of the lip/cladding over the hub) above the hub, reference against mesh. Both in mm by car length.
if srcp:
    import meshside
    lv = vw['left']; mmpx = lv['mm_per_px']; refw = {}
    for k_, w_ in enumerate(lv['wheels']):
        end = 'front' if (k_ == 0) == front_left else 'rear'
        refw[end] = {'hub_above_floor_mm': round(w_['radius_px'] * mmpx, 1), 'sill_above_floor_mm': round(w_['sill_above_floor_px'] * mmpx, 1),
                     'arch_edge_above_hub_mm': round((w_['centre_px'][1] - w_['arch_edge_px']) * mmpx, 1), 'gap_above_tyre_mm': round(w_['gap_above_tyre_px'] * mmpx, 1)}
    ms = meshside.measure(srcp, wells, {e: rec['wheels'][f'{e}_left']['radius_mm']['default'] for e in ('front', 'rear')})
    rec['reference_side_view'] = {'mm_per_px': mmpx, 'by_end': refw, 'rule': 'sill = median silhouette bottom between the tyres; arch edge = top of the dark well run above the tyre at the hub column'}
    rec['mesh_side'] = ms
    for key, r_ in rec['wheels'].items():
        end = key.split('_')[0]; rf = refw[end]; R = r_['radius_mm']['default']; W = r_['width_mm']['default']
        cy = r_['default_centre_y_mm']; edge = ms['wheels'][key]['arch_edge_y_mm']
        r_['sill_anchor_centre_y_mm'] = round(ms['sill_y_mm'] - rf['sill_above_floor_mm'] + R, 1)  # the husk8 rule, for comparison only
        r_['gap_above_default_tyre_mm'] = round(edge - (cy + R), 1); r_['arch_edge_y_mm'] = edge
        r_['default'] = {'centre_x_mm': r_['default_centre_x_mm'], 'centre_y_mm': cy, 'centre_outboard_mm': round(r_['default_outer_face_outboard_mm'] - W / 2, 1),
                         'radius_mm': R, 'width_mm': W, 'ground_y_mm': round(cy - R, 1), 'arch_radius_mm': r_['arch_radius_mm'],
                         'gap_above_tyre_mm': r_['gap_above_default_tyre_mm'], 'frame': 'report.frame: mm, y up from the mesh lowest point, x along the car'}
json.dump(rec, open(outp, 'w'), indent=1); print(json.dumps(rec['view'])); print({k: (v['radius_mm'], v['width_mm']) for k, v in rec['wheels'].items()})
