# The cabin gate (#1214): is there something behind the glass, seen as a person on the street sees it?
#   python -I interiorgate.py <car.glb> <wheels.json> <length mm> <out interiorgate.json>
#
# Reads car.glb only (the `outside` node with its mask map and the `cabin` node, if any). Twelve cameras stand 7 m from
# the car's middle at a person's eye height (1.6 m), every 30 degrees round it. Each glass triangle belonging to a
# see-through pane (mask map R over half, connected component >= 150 cm², matching sf/husk-bindings.mjs) is sampled on
# a ~100 mm barycentric lattice weighted by sub-triangle area, so the score does not depend on how the glass is
# triangulated. A sample counts when the camera's first hit is that glass triangle. The ray then goes on through the
# glass: hitting the cabin is filled, hitting the outside's own skin from inside below the beltline (a door, the floor,
# a bare footwell: where a cabin's seats, dash and trims belong) is hollow, and hitting more glass (out the far window)
# or the skin above the beltline (pillars and roof from inside, as on a real car) is neither. The beltline is computed
# here from car.glb's own side-facing glass panes (5th area percentile), independent of interior.py's builder. The
# unrounded area-weighted share filled / (filled + hollow) must be at least FLOOR over all views and WORST in every
# view whose visible pane glass area is at least MIN_AREA_M2 (including a qualifying view whose rays miss both cabin
# and lower skin, which scores 0): an empty shell measures 0, a car with seats, dash and trims well over the floor.
import os, sys, json
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import glbw  # noqa: E402
import interior as I  # noqa: E402

FLOOR, WORST, UPPER_FLOOR, MIN_AREA_M2 = 0.8, 0.6, 0.05, 0.05
MIN_PANE_MM2 = 15000.0  # 150 cm²: matches engine/sf/husk-bindings.mjs MIN_PANE_CM2 so opaque glass specks are excluded
EYE_MM, RANGE_MM, VIEWS = 1600.0, 7000.0, 12
SAMPLE_STEP_MM = 100.0


def glass_panes(P, tri, glass, min_area_mm2=MIN_PANE_MM2):
    """Keep only edge-connected glass components of at least min_area_mm2 (panes the game actually draws see-through)."""
    gidx = np.nonzero(glass)[0]
    if not len(gidx):
        return np.zeros(len(glass), bool)
    v = P[tri[gidx]]
    areas = np.linalg.norm(np.cross(v[:, 1] - v[:, 0], v[:, 2] - v[:, 0]), axis=1) * 0.5
    # Weld vertices at 0.025 mm (matching husk-bindings.mjs Math.round(v * 1000) in 25 mm fine cells).
    q = np.round(P * 40.0).astype(np.int64)
    vkeys = {}
    vid = np.empty(len(P), np.int64)
    for idx in np.unique(tri[gidx]):
        k = (int(q[idx, 0]), int(q[idx, 1]), int(q[idx, 2]))
        vid[idx] = vkeys.setdefault(k, len(vkeys))
    edges = {}
    for li, ti in enumerate(gidx):
        a0, a1, a2 = int(vid[tri[ti, 0]]), int(vid[tri[ti, 1]]), int(vid[tri[ti, 2]])
        for u, w in ((a0, a1), (a1, a2), (a2, a0)):
            if u == w: continue
            key = (u, w) if u < w else (w, u)
            edges.setdefault(key, []).append(li)
    adj = [[] for _ in range(len(gidx))]
    for lst in edges.values():
        if len(lst) > 1:
            for i in range(len(lst)):
                for j in range(i + 1, len(lst)):
                    adj[lst[i]].append(lst[j]); adj[lst[j]].append(lst[i])
    vis = np.zeros(len(gidx), bool)
    kept = np.zeros(len(glass), bool)
    for i in range(len(gidx)):
        if vis[i]: continue
        stack = [i]; vis[i] = True; comp = []
        while stack:
            u = stack.pop(); comp.append(u)
            for nb in adj[u]:
                if not vis[nb]: vis[nb] = True; stack.append(nb)
        if float(areas[comp].sum()) >= min_area_mm2:
            kept[gidx[comp]] = True
    return kept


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
    if not len(pts): return {}, 0.0, 0.0, 0.0, 0
    views, tf, th, tu, tvis = {}, 0.0, 0.0, 0.0, 0.0
    qual_shares = []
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
        if vis_a / 1e6 >= MIN_AREA_M2:
            qual_shares.append(share)
        views[f'{round(np.degrees(a))}'] = {
            'points': int(seen.sum()), 'area_m2': round(vis_a / 1e6, 4),
            'filled_m2': round(filled_a / 1e6, 4), 'hollow_m2': round(hollow_a / 1e6, 4),
            'upper_m2': round(upper_a / 1e6, 4), 'through_m2': round(through_a / 1e6, 4), 'share': round(share, 3),
        }
        tf += filled_a; th += hollow_a; tu += upper_a; tvis += vis_a
    worst = min(qual_shares) if qual_shares else 0.0
    return views, (tf / (tf + th)) if (tf + th) > 0 else 0.0, (tu / tvis) if tvis > 0 else 0.0, worst, len(qual_shares)


def measure_poke(P, tri, C, CT):
    """Count cabin triangles outside, touching or crossing the exterior shell (7-point SDF + exact bidirectional edge crossing)."""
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
    sd = sc_out.compute_signed_distance(o3d.core.Tensor(samples.astype(np.float32)), nsamples=5).numpy().reshape(7, len(CT)).max(0)
    cross = I.shell_crossings(P, tri, C, CT, sc_out)
    bad = (sd >= -0.01) | cross
    return int(bad.sum()), round(float(max(sd.max(), 0.0)), 1)


def entry_fault(J, C, CT, uv=None):
    """Probe the serialized cabin. A through-glass pass alone also accepts a fixed wall across the doorway."""
    if C is None: return 'no cabin'
    if len(CT) > 8000: return 'cabin exceeds the near mesh budget'
    extras = next(n for n in J['nodes'] if n.get('name') == 'cabin').get('extras', {})
    entry = extras.get('entry')
    seats = extras.get('occupants', {}).get('seats', [])
    if not entry or len(seats) != 2: return 'missing entry or front seat anchors'
    import open3d as o3d
    def distances(scene, rays):
        return scene.cast_rays(o3d.core.Tensor(np.asarray(rays, np.float32)))['t_hit'].numpy()
    full = I.body_scene(C, CT)
    for name, side, (x, y, z) in zip(('left', 'right'), (-1, 1), seats):
        start, count = entry.get(name, (-1, 0))
        if start < 0 or count < 1 or start + count > len(CT): return f'{name} trim range missing'
        panel = CT[start:start + count]
        card = C[panel]
        if np.min(card[:, :, 2] * side) <= 0: return f'{name} trim spans both sides'
        if np.ptp(card[:, :, 0]) < 500 or np.ptp(card[:, :, 1]) < 200 or np.ptp(card[:, :, 2]) < 70:
            return f'{name} trim too small or flat'
        # A panel ending at the belt leaves a loose sheet of glass when swung out.
        if card[:, :, 1].max() < entry['belt'] + .6 * (entry['top'] - entry['belt']):
            return f'{name} window frame missing'
        # Rays across the side must meet attached trim first, then gain clear space to the seat when it swings away.
        outside = np.max(card[:, :, 2] * side) + 100
        rays = [[x + dx, y + dy, side * outside, 0, 0, -side] for dx in (0, 90, 180) for dy in (60, 120, 180)]
        panel_scene = I.body_scene(C, panel)
        # A separate lower apron can leave daylight through the moving door
        # just below the main card. Sweep across that joint on the actual
        # trim, clear of the rounded ends and the fixed sill.
        if entry.get('profile'):
            foot, rear, front = entry['profile'][0]
            if foot < entry['bottom'] - 25:
                probes = [[rear + u * (front-rear), h, side * outside, 0, 0, -side]
                          for u in (.25, .5, .75) for h in np.arange(foot+25, entry['bottom']+60, 2)]
                if not np.isfinite(distances(panel_scene, probes)).all():
                    return f'{name} gap below the door card'
        shut = distances(panel_scene, rays)
        fixed = distances(I.body_scene(C, np.delete(CT, np.s_[start:start + count], axis=0)), rays)
        if np.count_nonzero(np.isfinite(shut) & (fixed > shut + 50)) < 6:
            return f'{name} door panel missing or fixed trim blocks entry'
        # From inside an open door the upper trim panel must be visible.
        # A tapered shell can push the backing right through the insert.
        if uv is not None and 'upholstery' in extras:
            xs = entry['rear'] + np.array([.2, .35, .5]) * (entry['front'] - entry['rear'])
            ys = entry['bottom'] + np.array([.61, .68, .75]) * (entry['belt'] - entry['bottom'])
            probes = [[a, b, 0, 0, 0, side] for a in xs for b in ys]
            hits = panel_scene.cast_rays(o3d.core.Tensor(np.asarray(probes, np.float32)))['primitive_ids'].numpy()
            visible = panel[hits[hits < len(panel)], 0]
            if np.all(uv[visible] == extras['upholstery'][2], axis=1).sum() < 5:
                return f'{name} upholstery insert obscured'
        # A cushion supports the hip, a backrest supports the shoulders.
        support = distances(full, [[x + 70, y + 135, z, 0, -1, 0], [x + 65, y + 235, z, -1, 0, 0]])
        if not (35 <= support[0] <= 190 and 55 <= support[1] <= 330):
            return f'{name} seat misses its occupant'
    return None


OPEN_DEG = (12, 24, 36, 48, 62)      # the game opens a front door to 62 degrees (page/car-entry.ts DOOR_OPEN_MAX_RAD)
DOOR_UNDERBODY_MAX_CM2 = 25.0


def _clip_poly(pts, vals):
    """Clip a 3D convex polygon `pts` (N, 3) to the half-space `vals >= 0` (Sutherland-Hodgman)."""
    if len(pts) < 3:
        return pts[:0]
    out = []
    n = len(pts)
    for i in range(n):
        j = (i + 1) % n
        a, b = pts[i], pts[j]
        da, db = vals[i], vals[j]
        if da >= 0.0:
            out.append(a)
        if (da >= 0.0) != (db >= 0.0):
            t = da / (da - db)
            out.append(a + t * (b - a))
    return np.asarray(out, dtype=np.float64) if len(out) >= 3 else pts[:0]


def _poly_area_cm2(pts):
    if len(pts) < 3:
        return 0.0
    e1 = pts[1:-1] - pts[0]
    e2 = pts[2:] - pts[0]
    return float(np.linalg.norm(np.cross(e1, e2), axis=1).sum()) * 0.5 / 100.0


def door_underbody_cm2(P, tri, entry):
    """Exact clipped area (cm²) of inboard downward-facing underbody triangles inside each front door's cut aperture.

    Matches the packer's `doorPlanes` aperture (engine/sf/husk-bindings.mjs): `side * z >= 0.60 * halfWidth` and the
    interpolated `[rear(y), front(y)]` outline bands (or plain rectangle), clipped per triangle before summing area so
    large straddling floor triangles cannot evade detection by centroid position. Returns unrounded floats."""
    if not entry:
        return {'left': 0.0, 'right': 0.0}
    v = P[tri]
    fn = np.cross(v[:, 1] - v[:, 0], v[:, 2] - v[:, 0])
    ny = fn[:, 1] / np.maximum(np.linalg.norm(fn, axis=1), 1e-9)
    hw = float(entry['halfWidth'])
    prof = entry.get('profile')
    lo_y = float(prof[0][0]) if prof else float(entry['bottom'])
    hi_y = min(float(entry['belt']) - 40.0, max(float(entry['bottom']) + 40.0, 0.5 * float(entry['belt'])))
    if hi_y <= lo_y:
        return {'left': 0.0, 'right': 0.0}
    if prof:
        rows = np.asarray(prof, dtype=np.float64)
        bands = []
        for i in range(len(rows) - 1):
            b_lo, a0, b0 = rows[i]
            b_hi, a1, b1 = rows[i + 1]
            c_lo, c_hi = max(b_lo, lo_y), min(b_hi, hi_y)
            if c_hi > c_lo:
                bands.append((b_lo, b_hi, c_lo, c_hi, a0, b0, a1, b1))
        x_min, x_max = float(rows[:, 1].min()), float(rows[:, 2].max())
    else:
        r0, f0 = float(entry['rear']), float(entry['front'])
        bands = [(lo_y, hi_y, lo_y, hi_y, r0, f0, r0, f0)]
        x_min, x_max = r0, f0
    if not bands:
        return {'left': 0.0, 'right': 0.0}
    # Coarse bbox pre-filter before exact polygon clipping.
    vmin = v.min(axis=1); vmax = v.max(axis=1)
    cand = np.flatnonzero(
        (ny < -0.6)
        & (vmax[:, 1] >= lo_y) & (vmin[:, 1] <= hi_y)
        & (vmax[:, 0] >= x_min) & (vmin[:, 0] <= x_max)
    )
    out = {'left': 0.0, 'right': 0.0}
    if not len(cand):
        return out
    z_in, z_out = 0.60 * hw, 0.90 * hw
    for name, side in (('left', -1.0), ('right', 1.0)):
        total = 0.0
        for ti in cand:
            tri_pts = v[ti]
            sz = tri_pts[:, 2] * side
            if sz.max() < z_in or sz.min() > z_out:
                continue
            p = _clip_poly(tri_pts, sz - z_in)
            if len(p) < 3:
                continue
            p = _clip_poly(p, z_out - p[:, 2] * side)
            if len(p) < 3:
                continue
            for bi, (b_lo, b_hi, c_lo, c_hi, a0, b0, a1, b1) in enumerate(bands):
                if p[:, 1].max() < c_lo or p[:, 1].min() > c_hi:
                    continue
                if bi < len(bands) - 1 and p[:, 1].min() >= c_hi:
                    continue
                q = _clip_poly(p, p[:, 1] - c_lo)
                if len(q) < 3:
                    continue
                q = _clip_poly(q, c_hi - q[:, 1])
                if len(q) < 3:
                    continue
                dh = b_hi - b_lo
                if dh > 0.0:
                    rear_val = q[:, 0] - (a0 + (a1 - a0) * (q[:, 1] - b_lo) / dh)
                    q = _clip_poly(q, rear_val)
                    if len(q) < 3:
                        continue
                    front_val = (b0 + (b1 - b0) * (q[:, 1] - b_lo) / dh) - q[:, 0]
                    q = _clip_poly(q, front_val)
                    if len(q) >= 3:
                        total += _poly_area_cm2(q)
        out[name] = total
    return out


def door_hinge(P, tri, entry, side):
    """The pivot (x, z) the packer gives this door: `entry.hinge`, else its front edge on the door's own outer skin."""
    if entry.get('hinge'): return float(entry['hinge'][0]), side * float(entry['hinge'][2])
    mid = P[tri].mean(1); span = entry['front'] - entry['rear']
    near = ((mid[:, 2] * side > 0) & (mid[:, 0] > entry['front'] - .25 * span) & (mid[:, 0] < entry['front'])
            & (mid[:, 1] > entry['bottom']) & (mid[:, 1] < entry['belt']))
    # A mirror stands proud of the skin below the belt, so take the skin most of the panel lies on.
    z = np.percentile(np.abs(mid[near, 2]), 75) if near.any() else entry['halfWidth']
    return float(entry['front']), side * float(z)


def measure_swing(P, tri, C, CT, entry):
    """Swing each front door's trim on its hinge: {side: {angle: trim triangles that cut a fixed cabin part}}.

    Shut, trim and seals touch on purpose. Once the door is 12 degrees open nothing of it may pass through the sill, the
    posts, a seat or the dashboard."""
    out = {}
    for name, side in (('left', -1), ('right', 1)):
        start, count = entry[name]; card = CT[start:start + count]
        fixed = np.concatenate([CT[:start], CT[start + count:]])
        # The other door is fixed only while it is shut, and it is on the far side of the car.
        x, z = door_hinge(P, tri, entry, side); scene = I.body_scene(C, fixed); out[name] = {}
        for deg in OPEN_DEG:
            a = np.radians(deg) * side; q = C.copy(); dx, dz = C[:, 0] - x, C[:, 2] - z
            # The latch edge is behind the hinge and goes outward.
            q[:, 0] = x + dx * np.cos(a) + dz * np.sin(a); q[:, 2] = z - dx * np.sin(a) + dz * np.cos(a)
            v = q[card]; a0 = np.concatenate([v[:, 0], v[:, 1], v[:, 2]]); b0 = np.concatenate([v[:, 1], v[:, 2], v[:, 0]])
            d = b0 - a0; l = np.maximum(np.linalg.norm(d, axis=1), 1e-6)
            import open3d as o3d
            t = scene.cast_rays(o3d.core.Tensor(np.concatenate([a0, d / l[:, None]], 1).astype(np.float32)))['t_hit'].numpy()
            out[name][str(deg)] = int(np.count_nonzero((t < l - .5).reshape(3, -1).any(0)))
    return out


def main():
    glbp, wheelsp, length_mm, outp = sys.argv[1:5]
    J, B = glbw.load(glbp)
    wheels = json.load(open(wheelsp))
    pos, tri, uv, mask = I.outside_of(J, B)
    F = I.Frame(pos, float(length_mm), I.front_sign(wheels))
    glass_all = I.glass_triangles(tri, uv, mask)
    C, CT = cabin_of(J, B)
    P = F.to(pos)
    CP = None if C is None else F.to(C)
    panes = glass_panes(P, tri, glass_all)
    belt = beltline_y(P, tri, panes)
    views, share, upper_share, worst, qualifying = measure(P, tri, panes, CP, CT, belt, ground_mm=ground_of(wheels))
    poke_tris, max_poke_mm = measure_poke(P, tri, CP, CT)
    cabin = next((n for n in J['nodes'] if n.get('name') == 'cabin'), None)
    trim_uv = None
    if cabin and 'upholstery' in cabin.get('extras', {}):
        attrs = J['meshes'][cabin['mesh']]['primitives'][0]['attributes']
        trim_uv = I.accessor(J, B, attrs['TEXCOORD_0'])
    fault = entry_fault(J, CP, CT, trim_uv)
    entry_meta = cabin['extras'].get('entry') if cabin else None
    door_underbody = door_underbody_cm2(P, tri, entry_meta) if entry_meta else None
    if fault is None and door_underbody:
        bad_sides = [f'{side} ({a:.1f} cm²)' for side, a in door_underbody.items() if a > DOOR_UNDERBODY_MAX_CM2]
        if bad_sides:
            fault = f'opened door captures underbody floor (over {DOOR_UNDERBODY_MAX_CM2:.0f} cm²): ' + ', '.join(bad_sides)
    swing = measure_swing(P, tri, CP, CT, cabin['extras']['entry']) if fault is None else None
    stuck = [] if swing is None else [f'{side} at {deg} degrees ({n} triangles)' for side, row in swing.items() for deg, n in row.items() if n]
    if stuck: fault = 'door trim passes through a fixed part as it opens: ' + ', '.join(stuck)
    ok = fault is None and qualifying > 0 and share >= FLOOR and worst >= WORST and upper_share >= UPPER_FLOOR and poke_tris == 0
    why = ('no cabin node: the glass shows an empty shell' if C is None else
           f'cabin pokes outside or crosses the body: {poke_tris} triangles (max {max_poke_mm} mm outside)' if poke_tris > 0 else
           fault if fault else
           f'no seats/headrests above the beltline: upper cabin share {upper_share:.1%} (floor {UPPER_FLOOR:.0%})' if upper_share < UPPER_FLOOR else
           f'{share:.0%} of visible pane glass area shows cabin (floor {FLOOR:.0%}), worst view {worst:.0%} (floor {WORST:.0%}), upper {upper_share:.0%}')
    res = {'PASS': ok, 'entry': fault is None, 'why': why, 'share': round(share, 3), 'worst_view': round(worst, 3), 'upper_share': round(upper_share, 3),
           'floor': FLOOR, 'worst_floor': WORST, 'upper_floor': UPPER_FLOOR,
           'swing': swing, 'door_underbody_cm2': None if door_underbody is None else {k: round(v, 1) for k, v in door_underbody.items()}, 'poke_tris': poke_tris, 'max_poke_mm': max_poke_mm,
           'belt_y_mm': round(belt, 1), 'cabin_triangles': 0 if CT is None else int(len(CT)), 'glass_triangles': int(panes.sum()), 'views': views}
    json.dump(res, open(outp, 'w'), indent=1)
    print('interiorgate', 'PASS' if ok else 'FAIL', why)


if __name__ == '__main__':
    main()
