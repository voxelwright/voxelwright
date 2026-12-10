# The cabin gate (#1214): is there something behind the glass, seen as a person on the street sees it?
#   python -I interiorgate.py <car.glb> <wheels.json> <length mm> <out interiorgate.json>
#
# Reads car.glb only (the `outside` node with its mask map and the `cabin` node, if any). Twelve cameras stand 7 m from
# the car's middle at a person's eye height (1.6 m), every 30 degrees round it. Each glass triangle (the mask map's R
# over half, as sf/husk-bindings.mjs) is sampled on a ~100 mm barycentric lattice weighted by sub-triangle area, so the
# score does not depend on how the glass is triangulated. A sample counts when the camera's first hit is that glass
# triangle. The ray then goes on through the glass: hitting the cabin is filled, hitting the outside's own skin from
# inside below the beltline (a door, the floor, a bare footwell: where a cabin's seats, dash and trims belong) is hollow,
# and hitting more glass (out the far window) or the skin above the beltline (pillars and roof from inside, as on a real
# car) is neither. The beltline is computed here from car.glb's own side-facing glass (5th area percentile), independent
# of interior.py's builder. The area-weighted share filled / (filled + hollow) must be at least FLOOR over all views and
# WORST in each view whose visible glass area is at least MIN_AREA_M2: an empty shell measures 0, a car with seats, dash
# and trims well over the floor.
import os, sys, json
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import glbw  # noqa: E402
import interior as I  # noqa: E402

FLOOR, WORST, UPPER_FLOOR, MIN_AREA_M2 = 0.8, 0.6, 0.05, 0.05
EYE_MM, RANGE_MM, VIEWS = 1600.0, 7000.0, 12
SAMPLE_STEP_MM = 100.0


def ground_of(wheels):
    """Lowest tyre bottom in the cabin frame (mm; 0 when wheels lack radius/hub height)."""
    w = (wheels or {}).get('wheels') or {}
    ys = [v['default_centre_y_mm'] - v['radius_mm']['default'] for v in w.values()
          if 'default_centre_y_mm' in v and isinstance(v.get('radius_mm'), dict) and 'default' in v['radius_mm']]
    return float(min(ys)) if ys else 0.0


def cabin_of(J, B):
    node = next((n for n in J['nodes'] if n.get('name') == 'cabin'), None)
    if node is None: return None, None
    p = J['meshes'][node['mesh']]['primitives'][0]
    return I.accessor(J, B, p['attributes']['POSITION']).astype(np.float64), I.accessor(J, B, p['indices']).reshape(-1, 3).astype(np.int64)


def beltline_y(P, tri, glass):
    """Independent beltline measurement from car.glb's side-facing glass (5th area percentile of sampled glass, mm)."""
    v = P[tri]; mid = v.mean(1)
    n = np.cross(v[:, 1] - v[:, 0], v[:, 2] - v[:, 0])
    area = np.linalg.norm(n, axis=1) * 0.5
    g = glass & (area > 1e-6)
    if not g.any(): return 0.0
    n = n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    ctr = np.array([0.0, np.average(mid[g, 1], weights=area[g]), 0.0])
    n[np.einsum('ij,ij->i', n, mid - ctr) < 0] *= -1
    side = g & (np.abs(n[:, 2]) > 0.6)
    pts, _, ws = sample_glass(P, tri, side if side.any() else g)
    if not len(pts): return 0.0
    ys = pts[:, 1]
    o = np.argsort(ys); c = np.cumsum(ws[o])
    return float(ys[o][min(np.searchsorted(c, 0.05 * c[-1]), len(o) - 1)])


def sample_glass(P, tri, glass, step_mm=SAMPLE_STEP_MM):
    """Subdivides each glass triangle on a ~step_mm barycentric grid, returning (points, tri_indices, area_mm2)."""
    gidx = np.nonzero(glass)[0]
    if not len(gidx):
        return np.zeros((0, 3), np.float64), np.zeros(0, np.int64), np.zeros(0, np.float64)
    v = P[tri[gidx]]
    e0 = v[:, 1] - v[:, 0]; e1 = v[:, 2] - v[:, 0]; e2 = v[:, 2] - v[:, 1]
    area = np.linalg.norm(np.cross(e0, e1), axis=1) * 0.5
    max_e = np.maximum(np.linalg.norm(e0, axis=1), np.maximum(np.linalg.norm(e1, axis=1), np.linalg.norm(e2, axis=1)))
    ks = np.clip(np.ceil(max_e / step_mm).astype(int), 1, 16)
    pts_list, idx_list, w_list = [], [], []
    # Fast path for k == 1 (the vast majority of triangles on a 60K mesh).
    m1 = (ks == 1) & (area > 1e-6)
    if m1.any():
        pts_list.append(v[m1].mean(1))
        idx_list.append(gidx[m1])
        w_list.append(area[m1])
    for k in np.unique(ks[ks > 1]):
        mk = (ks == k) & (area > 1e-6)
        if not mk.any(): continue
        vk = v[mk]; ik = gidx[mk]; wk = area[mk] / (k * k)
        # Barycentric centroids of the k^2 uniform sub-triangles.
        bs = []
        for i in range(k):
            for j in range(k - i):
                bs.append(((i + 1 / 3) / k, (j + 1 / 3) / k))
                if i + j + 1 < k:
                    bs.append(((i + 2 / 3) / k, (j + 2 / 3) / k))
        B = np.asarray(bs, np.float64)  # (k^2, 2)
        b0 = (1.0 - B[:, 0] - B[:, 1])[None, :, None]
        b1 = B[:, 0][None, :, None]; b2 = B[:, 1][None, :, None]
        sub = b0 * vk[:, 0:1, :] + b1 * vk[:, 1:2, :] + b2 * vk[:, 2:3, :]
        pts_list.append(sub.reshape(-1, 3))
        idx_list.append(np.repeat(ik, len(B)))
        w_list.append(np.repeat(wk, len(B)))
    if not pts_list:
        return np.zeros((0, 3), np.float64), np.zeros(0, np.int64), np.zeros(0, np.float64)
    return np.concatenate(pts_list, 0), np.concatenate(idx_list, 0), np.concatenate(w_list, 0)


def measure(P, tri, glass, C, CT, belt_y, ground_mm=0.0):
    import open3d as o3d
    sc = o3d.t.geometry.RaycastingScene()
    gid_out = sc.add_triangles(o3d.core.Tensor(P.astype(np.float32)), o3d.core.Tensor(tri.astype(np.uint32)))
    gid_cab = sc.add_triangles(o3d.core.Tensor(C.astype(np.float32)), o3d.core.Tensor(CT.astype(np.uint32))) if C is not None and len(CT) else -1
    pts, gidx, weights = sample_glass(P, tri, glass)
    if not len(pts): return {}, 0.0, 0.0
    views, tf, th, tu, tvis = {}, 0.0, 0.0, 0.0, 0.0
    for k in range(VIEWS):
        a = 2 * np.pi * k / VIEWS
        eye = np.array([RANGE_MM * np.cos(a), EYE_MM + ground_mm, RANGE_MM * np.sin(a)])
        d = pts - eye; dist = np.linalg.norm(d, axis=1); d /= np.maximum(dist[:, None], 1e-9)
        r = sc.cast_rays(o3d.core.Tensor(np.concatenate([np.repeat(eye[None], len(d), 0), d], 1).astype(np.float32)))
        g0, p0, t0 = r['geometry_ids'].numpy(), r['primitive_ids'].numpy(), r['t_hit'].numpy()
        seen = (g0 == gid_out) & (p0 == gidx) & (np.abs(t0 - dist) < 5.0)
        if not seen.any(): views[f'{round(np.degrees(a))}'] = {'points': 0, 'area_m2': 0.0}; continue
        sw = weights[seen]
        o2 = eye + d * (t0[:, None] + 2.0)
        r2 = sc.cast_rays(o3d.core.Tensor(np.concatenate([o2[seen], d[seen]], 1).astype(np.float32)))
        g1, p1, t1 = r2['geometry_ids'].numpy(), r2['primitive_ids'].numpy(), r2['t_hit'].numpy()
        hit_y = o2[seen][:, 1] + d[seen][:, 1] * np.where(np.isfinite(t1), t1, 0)
        cab_hit = (g1 == gid_cab) if gid_cab >= 0 else np.zeros(len(sw), bool)
        filled_a = float(sw[cab_hit].sum())
        upper_a = float(sw[cab_hit & (hit_y > belt_y + 30.0)].sum())
        out_hit = (g1 == gid_out)
        skin = out_hit & ~glass[np.minimum(p1, len(glass) - 1)]
        hollow_a = float(sw[skin & (hit_y < belt_y)].sum())
        through_a = float(sw[(out_hit & glass[np.minimum(p1, len(glass) - 1)]) | (skin & (hit_y >= belt_y))].sum())
        denom = filled_a + hollow_a
        share = filled_a / denom if denom > 0 else 0.0
        vis_a = float(sw.sum())
        views[f'{round(np.degrees(a))}'] = {
            'points': int(seen.sum()), 'area_m2': round(vis_a / 1e6, 4),
            'filled_m2': round(filled_a / 1e6, 4), 'hollow_m2': round(hollow_a / 1e6, 4),
            'upper_m2': round(upper_a / 1e6, 4), 'through_m2': round(through_a / 1e6, 4), 'share': round(share, 3),
        }
        tf += filled_a; th += hollow_a; tu += upper_a; tvis += vis_a
    return views, (tf / (tf + th)) if (tf + th) > 0 else 0.0, (tu / tvis) if tvis > 0 else 0.0


def measure_poke(P, tri, C, CT):
    """Count cabin triangles with any vertex, edge midpoint or centroid poking outside the exterior shell."""
    if C is None or not len(CT): return 0, 0.0
    import open3d as o3d
    sc_out = o3d.t.geometry.RaycastingScene()
    sc_out.add_triangles(o3d.core.Tensor(P.astype(np.float32)), o3d.core.Tensor(tri.astype(np.uint32)))
    tv = C[CT]
    samples = np.concatenate([
        tv[:, 0], tv[:, 1], tv[:, 2], tv.mean(1),
        (tv[:, 0] + tv[:, 1]) * 0.5,
        (tv[:, 1] + tv[:, 2]) * 0.5,
        (tv[:, 2] + tv[:, 0]) * 0.5,
    ], 0)
    sd = sc_out.compute_signed_distance(o3d.core.Tensor(samples.astype(np.float32))).numpy().reshape(7, len(CT)).max(0)
    return int((sd > 0.0).sum()), round(float(max(sd.max(), 0.0)), 1)


def main():
    glbp, wheelsp, length_mm, outp = sys.argv[1:5]
    J, B = glbw.load(glbp)
    wheels = json.load(open(wheelsp))
    pos, tri, uv, mask = I.outside_of(J, B)
    F = I.Frame(pos, float(length_mm), I.front_sign(wheels))
    glass = I.glass_triangles(tri, uv, mask)
    C, CT = cabin_of(J, B)
    P = F.to(pos)
    CP = None if C is None else F.to(C)
    belt = beltline_y(P, tri, glass)
    views, share, upper_share = measure(P, tri, glass, CP, CT, belt, ground_mm=ground_of(wheels))
    poke_tris, max_poke_mm = measure_poke(P, tri, CP, CT)
    counted = {k: v for k, v in views.items() if v.get('area_m2', 0.0) >= MIN_AREA_M2 and (v.get('filled_m2', 0.0) + v.get('hollow_m2', 0.0)) > 0}
    worst = min((v['share'] for v in counted.values()), default=0.0)
    ok = C is not None and bool(counted) and share >= FLOOR and worst >= WORST and upper_share >= UPPER_FLOOR and poke_tris == 0
    why = ('no cabin node: the glass shows an empty shell' if C is None else
           f'cabin pokes outside the body: {poke_tris} triangles (max {max_poke_mm} mm outside)' if poke_tris > 0 else
           f'no seats/headrests above the beltline: upper cabin share {upper_share:.1%} (floor {UPPER_FLOOR:.0%})' if upper_share < UPPER_FLOOR else
           f'{share:.0%} of visible glass area shows cabin (floor {FLOOR:.0%}), worst view {worst:.0%} (floor {WORST:.0%}), upper {upper_share:.0%}')
    res = {'PASS': ok, 'why': why, 'share': round(share, 3), 'worst_view': round(worst, 3), 'upper_share': round(upper_share, 3),
           'floor': FLOOR, 'worst_floor': WORST, 'upper_floor': UPPER_FLOOR,
           'poke_tris': poke_tris, 'max_poke_mm': max_poke_mm,
           'belt_y_mm': round(belt, 1), 'cabin_triangles': 0 if CT is None else int(len(CT)), 'glass_triangles': int(glass.sum()), 'views': views}
    json.dump(res, open(outp, 'w'), indent=1)
    print('interiorgate', 'PASS' if ok else 'FAIL', why)


if __name__ == '__main__':
    main()
