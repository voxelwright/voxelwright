# The cabin gate (#1214): is there something behind the glass, seen as a person on the street sees it?
#   python -I interiorgate.py <car.glb> <wheels.json> <length mm> <out interiorgate.json>
#
# Reads car.glb only (the `outside` node with its mask map and the `cabin` node, if any). Twelve cameras stand 7 m from
# the car's middle at a person's eye height (1.6 m), every 30 degrees round it. Each looks at the glass triangles'
# middles (the mask map's R over half, as sf/husk-bindings.mjs); a point counts when the camera's first hit is that glass.
# The ray then goes on through the glass: hitting the cabin is filled, hitting the outside's own skin from inside below
# the beltline (a door, the floor, a bare footwell: where a cabin's seats, dash and trims belong) is hollow, and hitting
# more glass (out the far window) or the skin above the beltline (pillars and roof from inside, as on a real car) is
# neither. The beltline is the side glass's low edge (5th area percentile), measured here from car.glb. The share filled over filled plus hollow must be at least FLOOR over all views and WORST in each view that
# sees at least MIN_POINTS glass points: an empty shell measures 0, a car with seats, dash and trims well over the floor.
import os, sys, json
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import glbw  # noqa: E402
import interior as I  # noqa: E402

FLOOR, WORST, MIN_POINTS = 0.8, 0.6, 40
EYE_MM, RANGE_MM, VIEWS = 1600.0, 7000.0, 12


def cabin_of(J, B):
    node = next((n for n in J['nodes'] if n.get('name') == 'cabin'), None)
    if node is None: return None, None
    p = J['meshes'][node['mesh']]['primitives'][0]
    return I.accessor(J, B, p['attributes']['POSITION']).astype(np.float64), I.accessor(J, B, p['indices']).reshape(-1, 3).astype(np.int64)


def measure(P, tri, glass, C, CT, belt_y, ground_mm=0.0):
    import open3d as o3d
    sc = o3d.t.geometry.RaycastingScene()
    gid_out = sc.add_triangles(o3d.core.Tensor(P.astype(np.float32)), o3d.core.Tensor(tri.astype(np.uint32)))
    gid_cab = sc.add_triangles(o3d.core.Tensor(C.astype(np.float32)), o3d.core.Tensor(CT.astype(np.uint32))) if C is not None and len(CT) else -1
    pts = P[tri[glass]].mean(1); gidx = np.nonzero(glass)[0]
    views, tf, th = {}, 0, 0
    for k in range(VIEWS):
        a = 2 * np.pi * k / VIEWS
        eye = np.array([RANGE_MM * np.cos(a), EYE_MM - ground_mm, RANGE_MM * np.sin(a)])
        d = pts - eye; dist = np.linalg.norm(d, axis=1); d /= dist[:, None]
        r = sc.cast_rays(o3d.core.Tensor(np.concatenate([np.repeat(eye[None], len(d), 0), d], 1).astype(np.float32)))
        g0, p0, t0 = r['geometry_ids'].numpy(), r['primitive_ids'].numpy(), r['t_hit'].numpy()
        seen = (g0 == gid_out) & (p0 == gidx) & (np.abs(t0 - dist) < 5.0)
        if seen.sum() == 0: views[f'{round(np.degrees(a))}'] = {'points': 0}; continue
        o2 = eye + d * (t0[:, None] + 2.0)
        r2 = sc.cast_rays(o3d.core.Tensor(np.concatenate([o2[seen], d[seen]], 1).astype(np.float32)))
        g1, p1, t1 = r2['geometry_ids'].numpy(), r2['primitive_ids'].numpy(), r2['t_hit'].numpy()
        hit_y = o2[seen][:, 1] + d[seen][:, 1] * np.where(np.isfinite(t1), t1, 0)
        filled = int((g1 == gid_cab).sum()) if gid_cab >= 0 else 0
        out_hit = (g1 == gid_out)
        skin = out_hit & ~glass[np.minimum(p1, len(glass) - 1)]
        hollow = int((skin & (hit_y < belt_y)).sum())
        through = int((out_hit & glass[np.minimum(p1, len(glass) - 1)]).sum()) + int((skin & (hit_y >= belt_y)).sum())
        share = filled / max(filled + hollow, 1)
        views[f'{round(np.degrees(a))}'] = {'points': int(seen.sum()), 'filled': filled, 'hollow': hollow, 'through': through, 'share': round(share, 3)}
        tf += filled; th += hollow
    return views, tf / max(tf + th, 1)


def main():
    glbp, wheelsp, length_mm, outp = sys.argv[1:5]
    J, B = glbw.load(glbp)
    pos, tri, uv, mask = I.outside_of(J, B)
    F = I.Frame(pos, float(length_mm), I.front_sign(json.load(open(wheelsp))))
    glass = I.glass_triangles(tri, uv, mask)
    C, CT = cabin_of(J, B)
    P = F.to(pos)
    belt = I.measure(P, tri, glass)['belt_y']
    views, share = measure(P, tri, glass, None if C is None else F.to(C), CT, belt)
    counted = {k: v for k, v in views.items() if v.get('points', 0) >= MIN_POINTS and v['filled'] + v['hollow'] > 0}
    worst = min((v['share'] for v in counted.values()), default=0.0)
    ok = C is not None and bool(counted) and share >= FLOOR and worst >= WORST
    why = ('no cabin node: the glass shows an empty shell' if C is None else
           f'{share:.0%} of what shows through the glass is cabin (floor {FLOOR:.0%}), worst view {worst:.0%} (floor {WORST:.0%})')
    res = {'PASS': ok, 'why': why, 'share': round(share, 3), 'worst_view': round(worst, 3), 'floor': FLOOR, 'worst_floor': WORST,
           'cabin_triangles': 0 if CT is None else int(len(CT)), 'glass_triangles': int(glass.sum()), 'views': views}
    json.dump(res, open(outp, 'w'), indent=1)
    print('interiorgate', 'PASS' if ok else 'FAIL', why)


if __name__ == '__main__':
    main()
