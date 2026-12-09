# The uncut route's wheel record, from the body's own arches only (#1002).   python -I wheels_arch.py <wells.json> <out.json>
# The two-mesh route reads each tyre off the reference side view (wheels.py). The uncut route's views carry no wheels (the body is
# generated without them), so nothing but the arches says where a wheel goes. uncut1 borrowed another car's per-axle ratios and the wheels
# hung 89 to 94 mm under the arch top and 25 mm lower at the rear than the front. This stage reads wells.py's circle fit to each arch
# (centre, radius, lip plane, usable depth) and nothing else:
#   hub = the arch centre (x and y), tyre radius = arch radius x (1 - ARCH_GAP) so the top of the tyre sits about ARCH_GAP of the arch
#   radius under the arch, then the four tyre bottoms move to one plane (the mean of the four) so the car stands level: each wheel's radius
#   is hub y - that plane, clamped into wheels.py's range [R / 1.25, R - 15 mm]. Width as wheels.py: 0.62 x radius within [0.45 x radius, usable depth p10 - 15].
# One constant for every car. The record has wheels.py's form, so manifest.py, husk-pack and bake-mesh --wheels read it as is. The gate that
# checks it (wheelgate_uncut.py) reads the arch EDGE off the mesh, which this stage does not.
import sys, json
import numpy as np
ARCH_GAP = 0.07   # tyre top this fraction of the arch radius under the arch circle's top: 28 mm on a 400 mm arch
wells = json.load(open(sys.argv[1])); outp = sys.argv[2]
keys = list(wells['wheels'])
cy = {k: wells['wheels'][k]['arch_centre_y_mm'] for k in keys}; R = {k: wells['wheels'][k]['arch_radius_mm'] for k in keys}
ground = float(np.mean([cy[k] - R[k] * (1 - ARCH_GAP) for k in keys]))   # one plane under all four tyres
rec = {'rules': {'default': f'uncut: hub at the arch centre, tyre radius so the four tyre bottoms share one plane, mean top gap {ARCH_GAP} x arch radius (wheels_arch.py)',
                 'min_radius': 'arch_radius / 1.25', 'max_radius': 'arch_radius - 15 mm', 'max_width': 'usable depth p10 - 15 mm', 'min_width': '0.45 x default radius'},
       'view': {'note': 'uncut: no wheel in the views; everything here is from the body\'s arches (wells.py)'}, 'ground_y_mm': round(ground, 1), 'wheels': {}}
for key in keys:
    wv = wells['wheels'][key]; Ra = R[key]; rmax = Ra - 15; rmin = Ra / 1.25
    d = wv['usable_depth_upper_disc_mm']; wmax = d['p10'] - 15
    rdef = float(np.clip(cy[key] - ground, rmin, rmax)); wmin = 0.45 * rdef; wdef = float(np.clip(0.62 * rdef, wmin, wmax))
    cx = wv['arch_centre_x_mm']; cyy = round(cy[key], 1); outb = round(wv['lip_plane_outboard_mm'] - 15, 1)
    rec['wheels'][key] = {'arch_centre_mm': [cx, wv['arch_centre_y_mm']], 'arch_radius_mm': Ra, 'lip_plane_outboard_mm': wv['lip_plane_outboard_mm'], 'usable_depth_mm': d,
        'radius_mm': {'min': round(rmin, 1), 'max': round(rmax, 1), 'default': round(rdef, 1)}, 'width_mm': {'min': round(wmin, 1), 'max': round(wmax, 1), 'default': round(wdef, 1)},
        'default_centre_y_mm': cyy, 'default_centre_x_mm': cx, 'default_outer_face_outboard_mm': outb,
        'centre_from': 'the arch centre (wells.py circle fit); radius from one ground plane (wheels_arch.py)',
        'gap_above_default_tyre_mm': round(wv['arch_top_y_mm'] - (cyy + rdef), 1)}
    rec['wheels'][key]['default'] = {'centre_x_mm': cx, 'centre_y_mm': cyy, 'centre_outboard_mm': round(outb - wdef / 2, 1), 'radius_mm': round(rdef, 1), 'width_mm': round(wdef, 1),
        'ground_y_mm': round(cyy - rdef, 1), 'arch_radius_mm': Ra, 'gap_above_tyre_mm': rec['wheels'][key]['gap_above_default_tyre_mm'], 'frame': 'mm, y up from the mesh lowest point, x along the car'}
json.dump(rec, open(outp, 'w'), indent=1); print({k: (v['radius_mm']['default'], v['default']['ground_y_mm'], v['gap_above_default_tyre_mm']) for k, v in rec['wheels'].items()})
