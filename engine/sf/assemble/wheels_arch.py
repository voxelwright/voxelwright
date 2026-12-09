# The uncut route's wheel record, from the body's own arches only (#1002).   python -I wheels_arch.py <wells.json> <out.json>
# The two-mesh route reads each tyre off the reference side view (wheels.py). The uncut route's views carry no wheels (the body is
# generated without them), so nothing but the arches says where a wheel goes. uncut1 borrowed another car's per-axle ratios and the wheels
# hung 89 to 94 mm under the arch top and 25 mm lower at the rear than the front. This stage reads wells.py's arches and nothing else:
# the circle fit (centre x, radius) and the lip edge measured over the hub (arch_edge_y_mm).
#   hub x = the arch centre x; tyre top = the lip edge - GAP (GAP = ARCH_GAP x arch radius); all four tyre bottoms on ONE ground plane g;
#   each tyre's radius = (tyre top - g) / 2 and its hub y = g + radius.
#   g starts at the mean of (tyre top - 2 x arch radius x (1 - ARCH_GAP)) over the four wheels and is then held inside the band where
#   every wheel's radius stays within wheels.py's range [R / 1.25, R - 15 mm] and its tyre inside the arch circle (bottom no lower than
#   the circle bottom - GAP + 8 mm). So the car stands level by construction; only when no ground fits all four is a radius clamped (and the gate fails).
# The hub is NOT pinned to the circle centre's y: on a squared-off SUV flare the circle fit's centre and top move with which part of the lip
# the fit sees (the Rove's front circle top stood 22 mm over its flat lip), and pinning hub y to it put the front tyre through the arch and
# the rear 71 mm under it, tyre bottoms 45 mm apart (#1002). Width as wheels.py: 0.62 x radius within [0.45 x radius, usable depth p10 - 15].
# One constant for every car. The record has wheels.py's form, so manifest.py, husk-pack and bake-mesh --wheels read it as is. The gate that
# checks it (wheelgate_uncut.py) measures the arch edge off the mesh again with its own rays (meshside.py).
import sys, json
import numpy as np
ARCH_GAP = 0.07   # tyre top this fraction of the arch radius under the lip edge: 28 mm on a 400 mm arch
INSIDE_MIN = 10.0  # wheelgate_uncut.py's inside row (8 mm) plus 2 mm so rounding never lands under it


def place(wells):
    """(ground_y, {key: (hub_y, radius, rmin, rmax)}) for wells.json's wheels."""
    W = wells['wheels']; keys = list(W)
    R = {k: W[k]['arch_radius_mm'] for k in keys}; edge = {k: W[k].get('arch_edge_y_mm', W[k]['arch_top_y_mm']) for k in keys}
    top = {k: edge[k] - ARCH_GAP * R[k] for k in keys}
    g = float(np.mean([top[k] - 2 * R[k] * (1 - ARCH_GAP) for k in keys]))
    lo = max(max(top[k] - 2 * (R[k] - 15) for k in keys),                                          # radius <= R - 15
             max(W[k]['arch_centre_y_mm'] - R[k] + INSIDE_MIN for k in keys))   # tyre inside the arch circle (hub under the centre: R - (cy - g) >= 8)
    hi = min(top[k] - 2 * R[k] / 1.25 for k in keys)                                                # radius >= R / 1.25
    if lo <= hi: g = float(np.clip(g, lo, hi))
    out = {}
    for k in keys:
        rmax, rmin = R[k] - 15, R[k] / 1.25; r = float(np.clip((top[k] - g) / 2, rmin, rmax)); out[k] = (g + r, r, rmin, rmax)
    return g, out


def main():
    wells = json.load(open(sys.argv[1])); outp = sys.argv[2]
    ground, pl = place(wells)
    rec = {'rules': {'default': f'uncut: hub x at the arch centre, tyre top {ARCH_GAP} x arch radius under the lip edge, the four tyre bottoms on one plane (wheels_arch.py)',
                     'min_radius': 'arch_radius / 1.25', 'max_radius': 'arch_radius - 15 mm', 'max_width': 'usable depth p10 - 15 mm', 'min_width': '0.45 x default radius'},
           'view': {'note': 'uncut: no wheel in the views; everything here is from the body\'s arches (wells.py)'}, 'ground_y_mm': round(ground, 1), 'wheels': {}}
    for key, wv in wells['wheels'].items():
        hub, rdef, rmin, rmax = pl[key]; Ra = wv['arch_radius_mm']
        d = wv['usable_depth_upper_disc_mm']; wmax = d['p10'] - 15; wmin = 0.45 * rdef; wdef = float(np.clip(0.62 * rdef, wmin, wmax))
        cx = wv['arch_centre_x_mm']; cyy = round(hub, 1); rdef = round(rdef, 1); outb = round(wv['lip_plane_outboard_mm'] - 15, 1)
        edge = wv.get('arch_edge_y_mm', wv['arch_top_y_mm'])
        rec['wheels'][key] = {'arch_centre_mm': [cx, wv['arch_centre_y_mm']], 'arch_radius_mm': Ra, 'arch_edge_y_mm': edge, 'lip_plane_outboard_mm': wv['lip_plane_outboard_mm'], 'usable_depth_mm': d,
            'radius_mm': {'min': round(rmin, 1), 'max': round(rmax, 1), 'default': rdef}, 'width_mm': {'min': round(wmin, 1), 'max': round(wmax, 1), 'default': round(wdef, 1)},
            'default_centre_y_mm': cyy, 'default_centre_x_mm': cx, 'default_outer_face_outboard_mm': outb,
            'centre_from': 'x: the arch centre (wells.py circle fit); y and radius: tyre top under the lip edge, one ground plane (wheels_arch.py)',
            'gap_above_default_tyre_mm': round(edge - (cyy + rdef), 1)}
        rec['wheels'][key]['default'] = {'centre_x_mm': cx, 'centre_y_mm': cyy, 'centre_outboard_mm': round(outb - wdef / 2, 1), 'radius_mm': rdef, 'width_mm': round(wdef, 1),
            'ground_y_mm': round(cyy - rdef, 1), 'arch_radius_mm': Ra, 'gap_above_tyre_mm': rec['wheels'][key]['gap_above_default_tyre_mm'], 'frame': 'mm, y up from the mesh lowest point, x along the car'}
    json.dump(rec, open(outp, 'w'), indent=1); print({k: (v['radius_mm']['default'], v['default']['ground_y_mm'], v['gap_above_default_tyre_mm']) for k, v in rec['wheels'].items()})


if __name__ == '__main__': main()
