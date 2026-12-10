# The cabin behind an uncut car's glass (#1214): a parametric interior fitted to the body's own glass, written into the
# car as a `cabin` node, so the game can draw the mask glass see-through without showing a hollow shell.
#   python -I interior.py <car-masked.glb> <wheels.json> <length mm> <out car-cabin.glb> <out interior.json>
#
# The glass is the mask map's R channel (lampmask.py) on the outside's UVs: a triangle is glass when R is over half at
# its middle (as sf/husk-bindings.mjs `maskGlass`). From the glass alone it reads the cabin: the windshield (glass facing
# forward), the side glass (facing across) and its beltline (the side glass's low edge), the roof line (the glass's top)
# and how far back the side glass runs. wheels.json says which end is the front (the front axle's arch x). The cabin is
# boxes in the car's frame (x forward, y up, z right; left-hand drive): floor, dash under the windshield's foot, door
# cards to the beltline, two front seats with headrests, a steering wheel before the left seat, a centre console, a rear
# bench with headrests where the side glass runs far enough behind the front seats (else a bulkhead), and a parcel shelf.
# Every vertex is then pulled toward the cabin's middle until it is at least CLEAR mm inside the body, followed by a
# triangle-level signed-distance pass so no face crosses a concave exterior recess. Colours come from a 4x4 palette texture.
# No per-car numbers: every size is a share of the measured cabin or a fixed car-interior size in mm.
import os, sys, io, json, time
import numpy as np
from PIL import Image
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import glbw  # noqa: E402

CLEAR = 25.0          # mm every cabin vertex keeps inside the body
PALETTE = {           # sRGB, readable through tinted glass at street scale with clear seat/headrest/dash separation
    'seat': (96, 98, 108), 'headrest': (118, 120, 130), 'dash': (44, 46, 52), 'trim': (56, 58, 64), 'floor': (34, 36, 40),
    'wheel': (22, 24, 28), 'console': (68, 70, 76), 'shelf': (60, 62, 68),
}
SLOTS = {k: i for i, k in enumerate(PALETTE)}


def accessor(J, B, i):
    a = J['accessors'][i]; v = J['bufferViews'][a['bufferView']]
    n = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}[a['type']]
    dt = {5121: np.uint8, 5123: np.uint16, 5125: np.uint32, 5126: np.float32}[a['componentType']]
    o = v.get('byteOffset', 0) + a.get('byteOffset', 0)
    return np.frombuffer(B, dt, count=a['count'] * n, offset=o).reshape(a['count'], n)


def image(J, B, tex):
    im = J['images'][J['textures'][tex]['source']]; v = J['bufferViews'][im['bufferView']]; o = v.get('byteOffset', 0)
    return np.asarray(Image.open(io.BytesIO(B[o:o + v['byteLength']])).convert('RGBA'))


def outside_of(J, B):
    """The outside node's positions, u32 triangles, UVs and mask map (or None)."""
    node = next(n for n in J['nodes'] if n.get('name') == 'outside')
    p = J['meshes'][node['mesh']]['primitives'][0]
    pos = accessor(J, B, p['attributes']['POSITION']).astype(np.float64)
    tri = accessor(J, B, p['indices']).reshape(-1, 3).astype(np.int64)
    uv = accessor(J, B, p['attributes']['TEXCOORD_0']).astype(np.float64)
    mat = J['materials'][p.get('material', 0)]
    mt = (mat.get('extras') or {}).get('maskTexture')
    return pos, tri, uv, (image(J, B, mt['index']) if mt else None)


def glass_triangles(tri, uv, mask):
    """Glass triangles: the mask's R over half at the triangle's middle (sf/husk-bindings.mjs `maskGlass`)."""
    if mask is None: return np.zeros(len(tri), bool)
    m = uv[tri].mean(1); h, w = mask.shape[:2]
    px = np.clip(np.floor((m[:, 0] - np.floor(m[:, 0])) * w), 0, w - 1).astype(int)
    py = np.clip(np.floor((m[:, 1] - np.floor(m[:, 1])) * h), 0, h - 1).astype(int)
    return mask[py, px, 0] > 127


class Frame:
    """The GLB's units into the cabin frame: mm, x forward, y up from the body's lowest point, z right, origin mid box."""
    def __init__(self, pos, length_mm, sx):
        lo, hi = pos.min(0), pos.max(0)
        self.k = length_mm / (hi[0] - lo[0]); self.sx = sx; self.c = np.array([(lo[0] + hi[0]) / 2, lo[1], (lo[2] + hi[2]) / 2])
        self.lo = (lo - self.c) * self.k; self.hi = (hi - self.c) * self.k
    def to(self, p): q = (p - self.c) * self.k; q[..., 0] *= self.sx; q[..., 2] *= self.sx; return q
    def back(self, q): p = q.copy(); p[..., 0] *= self.sx; p[..., 2] *= self.sx; return p / self.k + self.c


def front_sign(wheels):
    w = wheels['wheels']
    f = np.mean([v['arch_centre_mm'][0] for k, v in w.items() if k.startswith('front')])
    r = np.mean([v['arch_centre_mm'][0] for k, v in w.items() if k.startswith('rear')])
    return 1.0 if f > r else -1.0


def measure(P, tri, glass):
    """The cabin from the glass (mm, cabin frame): windshield foot and top, beltline, roof, side glass reach, half width."""
    v = P[tri]; mid = v.mean(1); n = np.cross(v[:, 1] - v[:, 0], v[:, 2] - v[:, 0]); area = np.linalg.norm(n, axis=1) / 2
    n = n / np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    # Orient outward: away from the body's middle line (y at the glass's mean height).
    g = glass & (area > 0)
    if g.sum() < 4: raise SystemExit('interior: the mask map marks no glass on the outside, so there is no cabin to fill (run lampmask with --key-views)')
    ctr = np.array([0.0, np.average(mid[g, 1], weights=area[g]), 0.0])
    flip = np.einsum('ij,ij->i', n, mid - ctr) < 0; n[flip] *= -1
    ws = g & (n[:, 0] > 0.45) & (mid[:, 0] > 0)
    side = g & (np.abs(n[:, 2]) > 0.6)
    if ws.sum() < 4 or side.sum() < 4: raise SystemExit(f'interior: no windshield ({ws.sum()} triangles) or side glass ({side.sum()}) in the mask map')
    def pc(a, w, q):  # area-weighted percentile: a speck of glass at the tail must not move the cabin's end
        o = np.argsort(a); c = np.cumsum(w[o]); return float(a[o][min(np.searchsorted(c, q / 100 * c[-1]), len(o) - 1)])
    m = {
        'ws_foot_x': pc(mid[ws, 0], area[ws], 95), 'ws_foot_y': pc(mid[ws, 1], area[ws], 3),
        'ws_top_x': pc(mid[ws, 0], area[ws], 5), 'ws_top_y': pc(mid[ws, 1], area[ws], 97),
        'belt_y': pc(mid[side, 1], area[side], 5), 'side_top_y': pc(mid[side, 1], area[side], 97),
        'side_front_x': pc(mid[side, 0], area[side], 98), 'side_back_x': pc(mid[side, 0], area[side], 2),
        'half_w_belt': pc(np.abs(mid[side, 2]), area[side], 10),
        'glass_share': float(area[g].sum() / area.sum()),
    }
    m['roof_y'] = max(m['ws_top_y'], m['side_top_y'])
    # The rear glass: facing back, behind the middle and over the beltline (lamp lenses and specks low on the tail are not).
    rear = g & (n[:, 0] < -0.45) & (mid[:, 0] < 0) & (mid[:, 1] > m['belt_y'] - 50)
    m['rear_glass'] = bool(rear.sum() >= 4)
    m['rear_foot_x'] = pc(mid[rear, 0], area[rear], 5) if m['rear_glass'] else None
    return m


def box(c, s, slot, tilt=0.0, steps=3):
    """A box (centre, size, mm) tilted about z by `tilt` rad (positive leans its top backward), faces split steps x steps."""
    V, T, U = [], [], []
    t = np.linspace(-0.5, 0.5, steps + 1)
    for ax in range(3):
        for sgn in (-1, 1):
            a, b = [i for i in range(3) if i != ax]
            base = len(V)
            for i in t:
                for j in t:
                    p = np.zeros(3); p[ax] = 0.5 * sgn; p[a] = i; p[b] = j; V.append(p)
            outward = (sgn > 0) ^ (ax == 1)
            for i in range(steps):
                for j in range(steps):
                    q = base + i * (steps + 1) + j; r = q + steps + 1
                    T += [(q, r, q + 1), (q + 1, r, r + 1)] if outward else [(q, q + 1, r), (q + 1, r + 1, r)]
    V = np.array(V) * np.asarray(s, float)
    if tilt:
        ct, st = np.cos(tilt), np.sin(tilt)
        V = np.stack([V[:, 0] * ct - V[:, 1] * st, V[:, 0] * st + V[:, 1] * ct, V[:, 2]], 1)
    return V + np.asarray(c, float), np.array(T), np.full(len(V), SLOTS[slot])


def ring(c, radius, tube, tilt, slot, seg=14):
    """A steering wheel rim: `seg` short boxes round a circle in the y-z plane, its top leaning back by `tilt`."""
    parts = []
    for k in range(seg):
        a = 2 * np.pi * (k + 0.5) / seg; L = 2 * np.pi * radius / seg * 1.08
        V, T, S = box((0, 0, 0), (tube, L, tube), slot, steps=1)
        ca, sa = np.cos(a), np.sin(a)  # rotate about x so the box runs round the rim
        V = np.stack([V[:, 0], V[:, 1] * ca - V[:, 2] * sa, V[:, 1] * sa + V[:, 2] * ca], 1)
        V += np.array([0, radius * -sa, radius * ca])
        ct, st = np.cos(tilt), np.sin(tilt)
        V = np.stack([V[:, 0] * ct - V[:, 1] * st, V[:, 0] * st + V[:, 1] * ct, V[:, 2]], 1)
        parts.append((V + np.asarray(c, float), T, S))
    return parts


def layout(m, floor_lo, roof_at):
    """The cabin's boxes (mm, cabin frame) from `measure`'s numbers and the body's floor."""
    belt, roof = m['belt_y'], m['roof_y']
    floor = max(floor_lo, belt - 680.0)
    hw = m['half_w_belt']
    x_dash = m['ws_foot_x']                                   # the windshield's foot: the dash's front edge
    # The cabin runs back to the side glass's end, or on to the rear glass's foot where that is close behind it
    # (a hatch or a fastback, whose rear glass lies over the cabin's back).
    x_back = m['side_back_x']
    if m['rear_glass'] and m['side_back_x'] - 1500.0 < m['rear_foot_x'] < m['side_back_x']: x_back = m['rear_foot_x']
    x_back = max(x_back, x_dash - 3000.0)
    # The driver's hip: about 1.1 m behind the windshield's foot, and at least 0.45 m behind the side glass's front.
    hip_x = min(x_dash - 1100.0, m['side_front_x'] - 450.0)
    cush = floor + min(300.0, 0.42 * (belt - floor))         # seat cushion top
    seat_z = 0.47 * hw
    parts = []
    L = x_dash - x_back
    parts.append(box(((x_dash + x_back) / 2, floor - 15, 0), (L + 300, 30, 2 * hw + 200), 'floor', steps=8))
    dash_top = m['ws_foot_y'] - 10
    dash_depth = min(520.0, 0.45 * (x_dash - hip_x))
    parts.append(box((x_dash - dash_depth / 2 + 120, (dash_top + floor) / 2 + 100, 0), (dash_depth + 240, dash_top - floor - 200, 2 * hw + 200), 'dash', steps=7))
    parts.append(box((x_dash - dash_depth - 40, (dash_top + floor) / 2 + 60, 0), (80, dash_top - floor - 280, 2 * hw), 'dash', steps=4))
    for zs in (-1, 1):  # door cards up to the beltline
        parts.append(box(((x_dash + x_back) / 2, (belt - 10 + floor) / 2, zs * (hw + 60)), (L + 200, belt - 10 - floor, 140), 'trim', steps=8))
    # Centre console from the dash to the seats.
    cons_len = x_dash - dash_depth - hip_x + 150
    parts.append(box((hip_x - 150 + cons_len / 2, (cush + floor) / 2 + 40, 0), (cons_len, cush - floor + 80, 0.30 * hw), 'console', steps=3))
    seats = []
    for zs in (-1, 1):  # two front seats; left-hand drive, the driver on the left (-z)
        z = zs * seat_z; w = min(520.0, 0.78 * seat_z * 2 / 2 + 160)
        parts.append(box((hip_x + 170, cush - 70, z), (500, 140, w), 'seat', steps=3))
        back_h = min(580.0, max(260.0, roof - 210 - cush))
        # Positive tilt leans +y backward (-x): backrest centre sits back so its base meets the cushion rear.
        bc_x = hip_x - 70 - np.sin(0.26) * (back_h / 2)
        bc = (bc_x, cush + back_h / 2, z)
        parts.append(box(bc, (130, back_h, w), 'seat', tilt=0.26, steps=3))
        hr_h = min(160.0, max(90.0, roof - CLEAR - 30 - (cush + back_h + 20)))
        hr_y = cush + back_h + 20 + hr_h / 2
        if hr_y + hr_h / 2 < roof - CLEAR:
            hr_x = bc_x - np.sin(0.26) * (back_h / 2 + 20 + hr_h / 2)
            parts.append(box((hr_x, hr_y, z), (100, hr_h, 0.56 * w), 'headrest', tilt=0.26, steps=2))
        seats.append({'side': 'left' if zs < 0 else 'right', 'hip_mm': [hip_x, cush, z]})
    # Steering wheel before the driver, its upper arc sitting near beltline height so it reads through the windscreen.
    wx = hip_x + min(560.0, 0.5 * (x_dash - hip_x) + 150)
    wy = min(roof - 230.0, max(cush + 330.0, belt - 30.0))
    parts += ring((wx, wy, -seat_z), 185.0, 34.0, 0.42, 'wheel')
    parts.append(box(((wx + x_dash - dash_depth) / 2 + 40, wy - 40, -seat_z), (max(60.0, x_dash - dash_depth - wx + 160), 50, 50), 'wheel', tilt=-0.35, steps=1))
    # Behind the front seats: a rear bench where the side glass runs on far enough, else a bulkhead.
    rear_room = hip_x - 70 - x_back
    rx = hip_x - 70 - 0.55 * rear_room
    # A rear bench where there is room behind the front seats (550 mm) and a sitting person's headroom (750 mm) over it.
    if rear_room > 550 and roof_at(rx) - cush > 750:
        parts.append(box((rx + 180, cush - 50, 0), (480, 160, 2 * hw), 'seat', steps=4))
        bh = min(540.0, roof - 210 - cush)
        rb_x = rx - 60
        parts.append(box((rb_x, cush + bh / 2, 0), (140, bh, 2 * hw), 'seat', tilt=0.3, steps=4))
        r_hr_h = min(150.0, max(90.0, roof_at(rx) - CLEAR - 30 - (cush + bh + 20)))
        r_hr_y = cush + bh + 20 + r_hr_h / 2
        if r_hr_y + r_hr_h / 2 < roof_at(rx) - CLEAR:
            r_hr_x = rb_x - np.sin(0.3) * (bh / 2 + 20 + r_hr_h / 2)
            for zs in (-1, 1):
                parts.append(box((r_hr_x, r_hr_y, zs * seat_z), (95, r_hr_h, 220), 'headrest', tilt=0.3, steps=2))
        bulk_x = rx - 260; kind = 'bench'
    else:
        bulk_x = hip_x - 70 - min(rear_room, 260) + 40; kind = 'two-seat'
    # The bulkhead behind the last seats runs back to the cabin's end as one block under the shelf, so no bare floor or
    # skin shows below the beltline behind the seats (a two-seater's rear deck, a sedan's or hatch's load floor).
    deck = max(140.0, bulk_x - x_back + 180)
    parts.append(box((bulk_x + 10 - deck / 2, (belt - 15 + floor) / 2, 0), (deck, belt - 15 - floor, 2 * hw + 180), 'trim', steps=8))
    parts.append(box(((bulk_x + x_back) / 2 - 40, belt - 15, 0), (bulk_x - x_back + 220, 40, 2 * hw + 180), 'shelf', steps=7))
    return parts, {'rear_headroom_mm': round(roof_at(rx) - cush, 1), 'floor_y': floor, 'cushion_y': cush, 'hip_x': hip_x, 'seat_z': seat_z, 'wheel': [wx, wy, -seat_z], 'layout': kind, 'seats': seats}


def shell_crossings(P, tri, C, CT, sc_out=None):
    """Exact bidirectional edge-vs-triangle crossing mask over cabin triangles CT against exterior shell (P, tri)."""
    if C is None or not len(CT):
        return np.zeros(0, bool)
    import open3d as o3d
    if sc_out is None:
        sc_out = body_scene(P, tri)
    tv = C[CT]
    # 1. Cabin triangle edges against the exterior shell.
    ca = np.concatenate([tv[:, 0], tv[:, 1], tv[:, 2]], 0)
    cb = np.concatenate([tv[:, 1], tv[:, 2], tv[:, 0]], 0)
    cd = cb - ca; cl = np.linalg.norm(cd, axis=1)
    cm = cl > 1e-4
    ccross = np.zeros(len(ca), bool)
    if cm.any():
        crays = np.concatenate([ca[cm], cd[cm] / cl[cm, None]], 1).astype(np.float32)
        chits = sc_out.cast_rays(o3d.core.Tensor(crays))['t_hit'].numpy()
        ccross[cm] = np.isfinite(chits) & (chits >= 0.0) & (chits <= cl[cm])
    bad = ccross.reshape(3, len(CT)).any(0)
    # 2. Exterior shell edges inside the active cabin AABB against the cabin mesh.
    cmin = tv.min((0, 1)) - 1.0; cmax = tv.max((0, 1)) + 1.0
    sv = P[tri]
    in_box = (sv.max(1) >= cmin).all(1) & (sv.min(1) <= cmax).all(1)
    sub_t = tri[in_box]
    if len(sub_t):
        edges = np.unique(np.sort(np.concatenate([sub_t[:, [0, 1]], sub_t[:, [1, 2]], sub_t[:, [2, 0]]], 0), axis=1), axis=0)
        sa = P[edges[:, 0]]; sb = P[edges[:, 1]]
        sd = sb - sa; sl = np.linalg.norm(sd, axis=1)
        sm = sl > 1e-4
        if sm.any():
            sc_cab = o3d.t.geometry.RaycastingScene()
            sc_cab.add_triangles(o3d.core.Tensor(C.astype(np.float32)), o3d.core.Tensor(CT.astype(np.uint32)))
            srays = np.concatenate([sa[sm], sd[sm] / sl[sm, None]], 1).astype(np.float32)
            sr = sc_cab.cast_rays(o3d.core.Tensor(srays))
            st = sr['t_hit'].numpy(); sp = sr['primitive_ids'].numpy()
            hit_m = np.isfinite(st) & (st >= 0.0) & (st <= sl[sm]) & (sp < len(CT))
            if hit_m.any():
                bad[sp[hit_m]] = True
    return bad


def clamp_inside(V, T, scene, centre, P, tri):
    """Pull vertices inside the body along rays from `centre`, then pull/drop any triangle touching or crossing the shell."""
    import open3d as o3d
    d = V - centre; dist = np.linalg.norm(d, axis=1); dirs = d / np.maximum(dist[:, None], 1e-9)
    rays = np.concatenate([np.repeat(centre[None], len(V), 0), dirs], 1).astype(np.float32)
    hit = scene.cast_rays(o3d.core.Tensor(rays))['t_hit'].numpy().astype(np.float64)
    lim = np.where(np.isfinite(hit), hit - CLEAR, dist)
    s = np.minimum(dist, np.maximum(lim, 0.0))
    V = centre + dirs * s[:, None]
    pulled = int((s < dist - 0.5).sum())
    # Pull any vertex whose triangle centroid or edge midpoint still gets within 6 mm of (or pokes outside) a concave exterior pocket.
    for _ in range(5):
        tri_v = V[T]
        samples = np.concatenate([
            tri_v.mean(1),
            (tri_v[:, 0] + tri_v[:, 1]) * 0.5,
            (tri_v[:, 1] + tri_v[:, 2]) * 0.5,
            (tri_v[:, 2] + tri_v[:, 0]) * 0.5,
        ], 0)
        sd = scene.compute_signed_distance(o3d.core.Tensor(samples.astype(np.float32))).numpy().reshape(4, len(T)).max(0)
        bad_t = np.nonzero(sd > -6.0)[0]
        if not len(bad_t): break
        v_push = np.zeros(len(V), np.float64)
        np.maximum.at(v_push, T[bad_t].ravel(), np.repeat(sd[bad_t] + 14.0, 3))
        mv = v_push > 0
        dv = V[mv] - centre; lv = np.linalg.norm(dv, axis=1)
        ns = np.maximum(lv - v_push[mv], 0.0)
        V[mv] = centre + dv * (ns / np.maximum(lv, 1e-9))[:, None]
        pulled += int(mv.sum())
    # Drop any residual triangle with a vertex, edge midpoint or centroid outside or within 2 mm of the shell.
    tri_v = V[T]
    samples = np.concatenate([
        tri_v[:, 0], tri_v[:, 1], tri_v[:, 2], tri_v.mean(1),
        (tri_v[:, 0] + tri_v[:, 1]) * 0.5,
        (tri_v[:, 1] + tri_v[:, 2]) * 0.5,
        (tri_v[:, 2] + tri_v[:, 0]) * 0.5,
    ], 0)
    sd = scene.compute_signed_distance(o3d.core.Tensor(samples.astype(np.float32))).numpy().reshape(7, len(T)).max(0)
    keep = sd <= -2.0
    dropped = int((~keep).sum())
    T = T[keep]
    # Exact bidirectional edge-vs-triangle pass: drop any remaining triangle that intersects the shell between samples.
    for _ in range(5):
        if not len(T): break
        cross = shell_crossings(P, tri, V, T, scene)
        if not cross.any(): break
        dropped += int(cross.sum())
        T = T[~cross]
    return V, T, pulled, dropped


def body_scene(P, tri):
    import open3d as o3d
    sc = o3d.t.geometry.RaycastingScene()
    sc.add_triangles(o3d.core.Tensor(P.astype(np.float32)), o3d.core.Tensor(tri.astype(np.uint32)))
    return sc


def floor_of(scene, m):
    """The body's inner floor under the cabin: a ray down from the beltline at mid cabin, both sides of the middle."""
    import open3d as o3d
    xs = np.linspace(m['ws_foot_x'] - 200, m['side_back_x'] + 200, 5)
    o = np.array([[x, m['belt_y'], z] for x in xs for z in (-0.3 * m['half_w_belt'], 0.3 * m['half_w_belt'])], np.float32)
    rays = np.concatenate([o, np.tile([0, -1, 0], (len(o), 1))], 1).astype(np.float32)
    t = scene.cast_rays(o3d.core.Tensor(rays))['t_hit'].numpy()
    t = t[np.isfinite(t)]
    return float(m['belt_y'] - np.median(t) + CLEAR) if len(t) else 0.0


def build(pos, tri, uv, mask, length_mm, sx):
    """The cabin mesh in the GLB's units: (positions, normals, uvs, u32 indices, report)."""
    F = Frame(pos, length_mm, sx)
    P = F.to(pos)
    glass = glass_triangles(tri, uv, mask)
    m = measure(P, tri, glass)
    scene = body_scene(P, tri)
    def roof_at(x):  # the body's inner roof over the middle line at x (a ray up from the beltline)
        import open3d as o3d
        r = np.array([[x, m['belt_y'], 0, 0, 1, 0]], np.float32)
        t = float(scene.cast_rays(o3d.core.Tensor(r))['t_hit'].numpy()[0])
        return m['belt_y'] + (t if np.isfinite(t) else 0.0)
    parts, lay = layout(m, floor_of(scene, m), roof_at)
    V = np.concatenate([p[0] for p in parts]); S = np.concatenate([p[2] for p in parts])
    off = np.cumsum([0] + [len(p[0]) for p in parts[:-1]])
    T = np.concatenate([p[1] + o for p, o in zip(parts, off)])
    centre = np.array([(m['ws_foot_x'] + m['side_back_x']) / 2, (m['belt_y'] + lay['floor_y']) / 2 + 60, 0.0])
    V, T, pulled, dropped = clamp_inside(V, T, scene, centre, P, tri)
    if not len(T):
        raise SystemExit('interior: no cabin triangles remained inside the body shell (check exterior orientation/watertightness)')
    # Flat normals: every triangle its own three vertices.
    Vf = V[T].reshape(-1, 3); Sf = S[T].reshape(-1)
    a, b, c = V[T[:, 0]], V[T[:, 1]], V[T[:, 2]]
    n = np.cross(b - a, c - a); n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    Nf = np.repeat(n, 3, 0)
    U = np.stack([(Sf % 4 + 0.5) / 4, (Sf // 4 + 0.5) / 4], 1)
    Tf = np.arange(len(Vf), dtype=np.uint32).reshape(-1, 3)
    # Back to the GLB's frame; a turn by sx about y keeps handedness, so winding holds.
    Pg = F.back(Vf); Ng = Nf.copy(); Ng[:, 0] *= sx; Ng[:, 2] *= sx
    rep = {'measured_mm': {k: (round(v, 1) if isinstance(v, float) else v) for k, v in m.items()}, **{k: v for k, v in lay.items() if k != 'seats'},
           'seats': lay['seats'], 'triangles': int(len(Tf)), 'vertices_pulled_inside': pulled, 'triangles_dropped_poke': dropped, 'clear_mm': CLEAR}
    return Pg.astype(np.float32), Ng.astype(np.float32), U.astype(np.float32), Tf, rep


def palette_png():
    im = np.zeros((4, 4, 3), np.uint8)
    for k, i in SLOTS.items(): im[i // 4, i % 4] = PALETTE[k]
    b = io.BytesIO(); Image.fromarray(im).resize((16, 16), Image.NEAREST).save(b, 'PNG'); return b.getvalue()


def add_cabin(J, B, P, N, U, T):
    """Append a `cabin` node (one primitive, palette texture, rough, no coat) to the GLB's JSON; returns the new bytes."""
    J = json.loads(json.dumps(J))
    if any(n.get('name') == 'cabin' for n in J['nodes']): raise SystemExit('interior: the car already has a cabin node')
    blobs = {}
    def view(data, target=None):
        J['bufferViews'].append({'buffer': 0, 'byteOffset': 0, 'byteLength': len(data), **({'target': target} if target else {})})
        i = len(J['bufferViews']) - 1; blobs[i] = data; return i
    def acc(arr, ctype, typ, target, minmax=False):
        a = {'bufferView': view(arr.tobytes(), target), 'componentType': ctype, 'count': len(arr), 'type': typ}
        if minmax: a['min'] = arr.min(0).tolist(); a['max'] = arr.max(0).tolist()
        J['accessors'].append(a); return len(J['accessors']) - 1
    ap = acc(P, 5126, 'VEC3', 34962, True); an = acc(N, 5126, 'VEC3', 34962); au = acc(U, 5126, 'VEC2', 34962)
    ai = acc(T.reshape(-1), 5125, 'SCALAR', 34963)
    J.setdefault('images', []).append({'bufferView': view(palette_png()), 'mimeType': 'image/png', 'name': 'cabin_palette'})
    J.setdefault('samplers', []).append({'magFilter': 9728, 'minFilter': 9728})
    J.setdefault('textures', []).append({'source': len(J['images']) - 1, 'sampler': len(J['samplers']) - 1})
    J['materials'].append({'name': 'cabin', 'doubleSided': True, 'pbrMetallicRoughness': {'baseColorTexture': {'index': len(J['textures']) - 1}, 'metallicFactor': 0, 'roughnessFactor': 0.8}})
    J['meshes'].append({'name': 'cabin', 'primitives': [{'attributes': {'POSITION': ap, 'NORMAL': an, 'TEXCOORD_0': au}, 'indices': ai, 'material': len(J['materials']) - 1}]})
    J['nodes'].append({'name': 'cabin', 'mesh': len(J['meshes']) - 1})
    J['scenes'][J.get('scene', 0)]['nodes'].append(len(J['nodes']) - 1)
    return J, blobs


def main():
    glbp, wheelsp, length_mm, outp, repp = sys.argv[1:6]
    t0 = time.time()
    J, B = glbw.load(glbp)
    pos, tri, uv, mask = outside_of(J, B)
    sx = front_sign(json.load(open(wheelsp)))
    P, N, U, T, rep = build(pos, tri, uv, mask, float(length_mm), sx)
    J2, blobs = add_cabin(J, B, P, N, U, T)
    # glbw.save re-lays every view: the old ones from B, the new ones from `blobs`.
    glbw.save(outp, J2, B, blobs)
    rep['ms'] = round((time.time() - t0) * 1000)
    json.dump(rep, open(repp, 'w'), indent=1)
    print('interior', rep['layout'], rep['triangles'], 'triangles,', rep['vertices_pulled_inside'], 'vertices pulled inside,', rep['ms'], 'ms')


if __name__ == '__main__':
    main()
