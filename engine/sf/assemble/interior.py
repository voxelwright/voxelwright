# The cabin behind an uncut car's glass (#1214): a parametric interior fitted to the body's own glass, written into the
# car as a `cabin` node, so the game can draw the mask glass see-through without showing a hollow shell.
#   python -I interior.py <car-masked.glb> <wheels.json> <length mm> <out car-cabin.glb> <out interior.json>
#                         [--badge <brand id | picture>] [--archetype generic|auto|sedan|coupe|hatch|suv|supercar] [--door-outline]
#
# The glass is the mask map's R channel (lampmask.py) on the outside's UVs: a triangle is glass when R is over half at
# its middle (as sf/husk-bindings.mjs `maskGlass`). From the glass alone it reads the cabin: the windshield (glass facing
# forward), the side glass (facing across) and its beltline (the side glass's low edge), the roof line (the glass's top)
# and how far back the side glass runs. Adapt the measurements to the shared interior kit (metres).
# Fit the result to the sealed body in mm and preserve moving card ranges through clipping.
import subprocess
import os, sys, io, json, time
import numpy as np
from PIL import Image
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import glbw  # noqa: E402

CLEAR = 25.0          # mm every cabin vertex keeps inside the body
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
    # Use area-weighted triangle corners for the reach. Sparse panes have no centroids near either end.
    def edge(group, axis, q):
        return pc(v[group, :, axis].reshape(-1), np.repeat(area[group], 3), q)
    m = {
        'ws_foot_x': pc(mid[ws, 0], area[ws], 95), 'ws_foot_y': edge(ws, 1, 3),
        'ws_top_x': pc(mid[ws, 0], area[ws], 5), 'ws_top_y': edge(ws, 1, 97),
        'belt_y': edge(side, 1, 5), 'side_top_y': edge(side, 1, 97),
        'side_front_x': edge(side, 0, 98), 'side_back_x': edge(side, 0, 2),
        'half_w_belt': pc(np.abs(mid[side, 2]), area[side], 10),
        'glass_share': float(area[g].sum() / area.sum()),
    }
    upper = v[side].reshape(-1, 3)
    weights = np.repeat(area[side], 3)
    high = upper[:, 1] >= m['belt_y'] + .86 * (m['side_top_y'] - m['belt_y'])
    m['upper_front'] = pc(upper[high, 0], weights[high], 98)
    m['upper_width'] = pc(np.abs(upper[high, 2]), weights[high], 50)
    m['roof_y'] = max(m['ws_top_y'], m['side_top_y'])
    # The rear glass: facing back, behind the middle and over the beltline (lamp lenses and specks low on the tail are not).
    rear = g & (n[:, 0] < -0.45) & (mid[:, 0] < 0) & (mid[:, 1] > m['belt_y'] - 50)
    m['rear_glass'] = bool(rear.sum() >= 4)
    m['rear_foot_x'] = pc(mid[rear, 0], area[rear], 5) if m['rear_glass'] else None
    return m


def panel_seams(x, light, hip):
    """Find narrow dark gaps that persist down both sides. Ignore isolated handles, decals and wheel wells."""
    from scipy.ndimage import maximum_filter1d
    # At 4 mm per sample compare each paint texel with both shoulders 24 mm away.
    dip = np.minimum(light[..., :-12], light[..., 12:]) - light[..., 6:-6]
    x = x[6:-6]
    # Allow a curved seam to shift 24 mm either way from its centre.
    score = np.median(maximum_filter1d(dip, size=13, axis=-1), axis=1).min(axis=0)
    def seam(lo, hi):
        candidates = np.flatnonzero((x >= lo) & (x <= hi) & (score >= 8))
        if not len(candidates): return None
        best = candidates[score[candidates].argmax()]
        tied = candidates[(score[candidates] == score[best]) & (abs(x[candidates] - x[best]) <= 48)]
        centre = np.median(x[tied])
        band = np.flatnonzero(abs(x - centre) <= 40)
        peaks = band[dip[..., band].argmax(axis=-1)]
        return float(np.median(x[peaks]))
    rear, front = seam(hip - 590, hip - 55), seam(hip + 470, hip + 1120)
    if rear is not None and front is not None and 780 <= front - rear <= 1450:
        return rear, front
    return None


def side_paint(scene, tri, uv, colour, belt, half_width):
    """Project the actual base colour through both side elevations below the window."""
    import open3d as o3d
    x = np.arange(-2000, 2000, 4)
    side, y, xs = np.meshgrid([-1, 1], belt - np.linspace(145, 568, 18), x, indexing='ij')
    rays = np.stack((xs, y, side * 1800, xs * 0, xs * 0, -side), axis=-1)
    hit = scene.cast_rays(o3d.core.Tensor(rays.astype(np.float32)))
    ids = hit['primitive_ids'].numpy()
    face = uv[tri[np.minimum(ids, len(tri) - 1)]]
    weights = hit['primitive_uvs'].numpy()
    st = face[..., 0, :] + ((face[..., 1:, :] - face[..., :1, :]) * weights[..., None]).sum(axis=-2)
    u, v = ((st % 1) * [colour.shape[1], colour.shape[0]]).astype(int).transpose(3, 0, 1, 2)
    light = colour[v, u, :3].mean(axis=-1)
    light[1800 - hit['t_hit'].numpy() < half_width * .9] = 0
    return x, light


def seat_hip(m):
    """(the back of the cabin, the front seats' hip), x in mm."""
    foot = m['ws_foot_x']
    back = m['side_back_x']
    if m['rear_glass'] and back - 1500 < m['rear_foot_x'] < back:
        back = m['rear_foot_x']
    back = max(back, foot - 3000)
    # Bound travel by the back of the cab too. A short truck cab can be well ahead of the body centre.
    return back, max(back + 305, min(foot - 1040, m['side_front_x'] - 450))


def hinge_limit(scene, hip, front, bottom, belt, half_width):
    """The furthest x (mm) the front door can hinge: `front`, or short of where the body's side turns in under it.

    A hinge over the front wheel tub leaves the card's front end with no skin to stand in. `clamp_inside` then folds it
    into the tub, and that fold swings through the dash and the seats as the door opens. Rays go sideways from the middle
    over the card's lower two thirds (above them the glass leans in anyway); the skin must be within 150 mm of the doors'
    half width."""
    import open3d as o3d
    xs = np.arange(front, hip + 200, -10.0)
    if not len(xs): return front
    ys = np.linspace(bottom + 20, bottom + .65 * (belt - bottom), 8)
    rays = np.array([[x, y, 0, 0, 0, side] for x in xs for y in ys for side in (-1, 1)], np.float32)
    reach = scene.cast_rays(o3d.core.Tensor(rays))['t_hit'].numpy().reshape(len(xs), -1)
    # Only a run that starts at the hinge end counts. A body narrow all the way back is no tub, and keeps its opening.
    clear = np.flatnonzero(~(reach < half_width - 150).any(1))
    if not len(clear) or clear[0] == 0: return front
    return float(xs[clear[0]])


def layout(m, floor_lo, roof_at, paint=None, kind=None, second=None, lining=None, outline=None, pillars=None, skin=None):
    """Measure placement in mm. The kit owns the geometry shared with existing cars."""
    belt, hw = m['belt_y'], m['half_w_belt']
    floor = max(floor_lo + 25, belt - 680)
    foot, side_back = m['ws_foot_x'], m['side_back_x']
    back, hip = seat_hip(m)
    roof = roof_at(hip - 175)
    cushion = floor + min(300, 0.42 * (belt - floor), max(150, roof - floor - 765))
    eye = min(cushion + 705, roof - 140)
    if foot - hip < 450 or eye - cushion < 400 or belt - floor < 310 or hw < 505:
        raise SystemExit('interior: cannot fit an entry and two seats behind the measured glass')
    offset = min(480, hw * 0.49)
    face = min(hip + 620, foot - 100)
    top = min(eye - 155, m['ws_foot_y'] - 25)
    rear = hip - min(850, 0.69 * (hip - back))
    room = roof_at(rear) - cushion
    bench = hip - back >= 890 and hip - side_back >= 730 and room >= 690 and kind != 'supercar'
    def row(x):
        return [[x / 1000, cushion / 1000, side * offset / 1000] for side in (-1, 1)]
    spec = dict(eye=[hip / 1000, eye / 1000, -offset / 1000], sy=cushion / 1000, before=0,
                fronts=row(hip), rears=row(rear) if bench else [], floorY=floor / 1000, belt=belt / 1000,
                middle=0, sides=[hw / 1000] * 2, xBack=back / 1000, foot=[foot / 1000, m['ws_foot_y'] / 1000],
                xf=face / 1000, top0=top / 1000)
    spec['window'] = dict(top=m['side_top_y'] / 1000, front=m['upper_front'] / 1000,
                          inset=max(0, hw - m['upper_width']) / 1000)
    if kind:
        spec.update(kind=kind, shelf=m['rear_foot_y'] / 1000, roof=(np.asarray(lining) / 1000).tolist() if lining else None)
        if pillars: spec['pillars'] = [(np.asarray(g) / 1000).tolist() for g in pillars]
        if second is not None: spec['second'] = second / 1000
    # Keep the hinge at the foot of the side window, clear of the windscreen and front wing.
    spec['opening'] = dict(rear=max(back, hip - (346 if bench else 426)) / 1000,
                           front=min(hip + 750, m['side_front_x'] + 20) / 1000,
                           bottom=(floor + 73) / 1000)
    if paint is not None:
        seams = panel_seams(*paint, hip)
        if seams and seams[0] > back and seams[1] < foot + 130:
            m['seam_rear_x'], m['seam_front_x'] = seams
            spec['opening'].update(rear=seams[0] / 1000, front=seams[1] / 1000)
    if skin is not None:
        opening = spec['opening']
        opening['front'] = hinge_limit(skin, hip, opening['front'] * 1000, opening['bottom'] * 1000, belt, hw) / 1000
    front_mm = spec['opening']['front'] * 1000
    if outline:
        outline = [[y, a, max(a + 10.0, min(b, front_mm))] for y, a, b in outline]
    # A door that reaches under the floor needs a sill face to open off and a lining down to its own foot.
    if outline and outline[0][0] < spec['opening']['bottom'] * 1000 - 20:
        spec['doorFoot'] = [v / 1000 for v in outline[0]]
        spec['sill'] = spec['doorFoot'][0]
    kit = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'furnish.mjs')
    result = json.loads(subprocess.check_output([os.environ.get('VW_NODE', 'node'), kit], input=json.dumps(spec).encode()))
    parts = []
    for v, t, slot, side, badge_uv in result.pop('parts'):
        if badge_uv:
            start = sum(len(p[0]) for p in parts)
            result['hub_faces'] = sum(all(badge_uv[j] for j in face) for face in t)
            result['hub_uv'] = [(start + i, uv) for i, uv in enumerate(badge_uv) if uv]
        parts.append((np.asarray(v), np.asarray(t), np.full(len(v), slot), np.full(len(v), side)))
    entry = result['entry']
    entry['top'] = m['side_top_y']
    if outline:
        entry['profile'] = outline
    result.update(rear_headroom_mm=round(room, 1), floor_y=floor, cushion_y=cushion, hip_x=hip, seat_z=offset,
                  eye_mm=[hip, eye, -offset], seats=[dict(side=side, hip_mm=[hip, cushion, z])
                                                     for side, z in [('left', -offset), ('right', offset)]])
    return parts, result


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
    V = V.copy(); before = V.copy(); half_x = np.abs(V[:, 2]) > 1
    # Outboard first: a wall, post or door card that reaches past the skin comes straight in, so it keeps its place along
    # the car. Pulled only toward the middle of the cabin, a post by the hinge slides 10 cm back into the doorway.
    o = np.c_[V[:, 0], V[:, 1], np.zeros(len(V))]; inside = scene.compute_signed_distance(o3d.core.Tensor(o.astype(np.float32)), nsamples=5).numpy() < -CLEAR
    side = np.sign(V[:, 2]); use = inside & half_x
    reach = scene.cast_rays(o3d.core.Tensor(np.c_[o, o[:, :2] * 0, side].astype(np.float32)))['t_hit'].numpy().astype(np.float64)
    use &= np.isfinite(reach) & (np.abs(V[:, 2]) > reach - CLEAR) & (reach > 250)
    V[use, 2] = side[use] * (reach[use] - CLEAR)
    d = V - centre; dist = np.linalg.norm(d, axis=1); dirs = d / np.maximum(dist[:, None], 1e-9)
    rays = np.concatenate([np.repeat(centre[None], len(V), 0), dirs], 1).astype(np.float32)
    hit = scene.cast_rays(o3d.core.Tensor(rays))['t_hit'].numpy().astype(np.float64)
    lim = np.where(np.isfinite(hit), hit - CLEAR, dist)
    s = np.minimum(dist, np.maximum(lim, 0.0))
    V = centre + dirs * s[:, None]
    pulled = int((np.linalg.norm(V - before, axis=1) > 0.5).sum())
    # Pull any vertex whose triangle centroid or edge midpoint still gets within 6 mm of (or pokes outside) a concave exterior pocket.
    for _ in range(5):
        tri_v = V[T]
        samples = np.concatenate([
            tri_v.mean(1),
            (tri_v[:, 0] + tri_v[:, 1]) * 0.5,
            (tri_v[:, 1] + tri_v[:, 2]) * 0.5,
            (tri_v[:, 2] + tri_v[:, 0]) * 0.5,
        ], 0)
        sd = scene.compute_signed_distance(o3d.core.Tensor(samples.astype(np.float32)), nsamples=5).numpy().reshape(4, len(T)).max(0)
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
    sd = scene.compute_signed_distance(o3d.core.Tensor(samples.astype(np.float32)), nsamples=5).numpy().reshape(7, len(T)).max(0)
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


def roof_lining(scene, panes, m, back):
    """Points 30 mm under the roof's own skin, from the back glass's top to the windscreen's, in mm. Each row across the
    car ends at the top of the side glass there. None when fewer than four rows can be measured."""
    import open3d as o3d
    cast = lambda rays: scene.cast_rays(o3d.core.Tensor(np.asarray(rays, np.float32)))
    xs = np.linspace(back, m['ws_top_x'] - 15, 11)
    ys = np.arange(m['belt_y'] + 60, m['side_top_y'] + 40, 12.0); edges = []
    for side in (-1, 1):
        hit = cast([[x, y, 0, 0, 0, side] for x in xs for y in ys]); t = hit['t_hit'].numpy().reshape(len(xs), -1)
        ids = hit['primitive_ids'].numpy().reshape(t.shape)
        glass = panes[np.minimum(ids, len(panes) - 1)] & (ids < len(panes)) & np.isfinite(t)
        top = np.where(glass.any(1), ys[glass.shape[1] - 1 - glass[:, ::-1].argmax(1)], np.nan)
        ok = np.isfinite(top)
        if ok.sum() < 3: return None
        # Over a pillar there is no glass, so the line runs on between its neighbours; a lone low reading is a pillar too.
        line = np.interp(xs, xs[ok], top[ok]); line = np.maximum(line, np.interp(xs, [xs[0], xs[-1]], line[[0, -1]]))
        row = cast([[x, y, 0, 0, 0, side] for x, y in zip(xs, line)])['t_hit'].numpy()
        edges.append((line, row - 32))
    rows = []; full = float(np.nanmax(np.where(np.isfinite(edges[0][1]), edges[0][1], np.nan)))
    for i, x in enumerate(xs):
        (yl, zl), (yr, zr) = [(e[0][i], e[1][i]) for e in edges]
        # The windscreen and back glass wrap round the ends, where a ray across meets no side of the car.
        if not (np.isfinite([zl, zr]).all() and min(zl, zr) > .48 * full):
            if rows: break
            continue
        z = np.r_[np.array([-1, -.97, -.74, -.38]) * zl, 0, np.array([.38, .74, .97, 1]) * zr]
        up = cast([[x, m['belt_y'], a, 0, 1, 0] for a in z])['t_hit'].numpy()
        if not np.isfinite(up[2:-2]).all(): break
        y = m['belt_y'] + up - 30
        y[1], y[-2] = [v if np.isfinite(v) and v > e else e + 12 for v, e in ((y[1], yl), (y[-2], yr))]
        y[0], y[-1] = yl + 4, yr + 4
        rows.append([[float(x), float(b), float(a)] for a, b in zip(z, y)])
    if len(rows) < 4: return None
    # The lining tucks up to the roof at both ends, or its turned-down edge would end in a hanging corner.
    for row in (rows[0], rows[-1]):
        row[0][1], row[-1][1] = row[1][1], row[-2][1]
    return rows


def pillar_lining(scene, glass, m, lining):
    """The windscreen pillars' inner faces: for each side a grid of points 25 mm inside the skin between the windscreen's
    edge and the side glass's, from the belt to the roof's lining, in mm. A side it cannot follow is left out."""
    import open3d as o3d
    if not lining: return []
    top = lining[-1][0][1] + 6; out = []
    turn = np.radians(np.arange(12, 88, .75))
    for side in (-1, 1):
        rows = []
        for y in np.linspace(m['belt_y'] + 25, top, 12):
            # Look from the same distance behind the windscreen at every height: it leans back over the cabin.
            ahead = float(scene.cast_rays(o3d.core.Tensor(np.array([[m['ws_top_x'] - 500, y, 0, 1, 0, 0]], np.float32)))['t_hit'].numpy()[0])
            if not np.isfinite(ahead): continue
            x0 = m['ws_top_x'] - 500 + ahead - 900
            d = np.stack([np.cos(turn), turn * 0, side * np.sin(turn)], 1)
            hit = scene.cast_rays(o3d.core.Tensor(np.c_[np.tile([x0, y, 0], (len(turn), 1)), d].astype(np.float32)))
            t, ids = hit['t_hit'].numpy(), hit['primitive_ids'].numpy(); clear = glass[np.minimum(ids, len(glass) - 1)] & np.isfinite(t)
            # The pillar is the first solid run past the windscreen, with side glass after it.
            solid = np.flatnonzero(~clear); runs = [r for r in np.split(solid, np.flatnonzero(np.diff(solid) > 1) + 1) if len(r) >= 3 and r[0] > 0 and r[-1] < len(turn) - 1]
            if not runs or not np.isfinite(t).all(): continue
            a, b = runs[0][0], runs[0][-1]; ends = [np.array([x0, y, 0]) + d[k] * (t[k] - 27) for k in (a, (a + b) // 2, b)]
            if 30 < np.linalg.norm(ends[2] - ends[0]) < 420: rows.append([p.tolist() for p in (ends if side > 0 else ends[::-1])])
        if len(rows) < 5: continue
        # The glass's edge is ragged at the size of the mesh's triangles, and a pillar is not.
        g = np.array(rows); h = g[:, 1, 1]
        for j in range(3):
            for k in (0, 2):
                keep = np.ones(len(h), bool)
                for _ in range(2):
                    fit = np.polyval(np.polyfit(h[keep], g[keep, j, k], 2), h); keep = np.abs(g[:, j, k] - fit) < 30
                    if keep.sum() < 5: break
                g[:, j, k] = fit
        # Lap the edge of the lining under the rubber, including the gaps
        # left by the glass classification at each end of the pillar.
        for j in (0, 2):
            edge = g[:, j] - g[:, 1]
            g[:, j] += 14 * edge / np.maximum(1, np.linalg.norm(edge, axis=1, keepdims=True))
        out.append(g.tolist())
    return out


def build(pos, tri, uv, mask, length_mm, sx, branded=False, colour=None, wheels=None, ground=0.0, force=None, outline=False):
    """The cabin mesh in the GLB's units: (positions, normals, uvs, u32 indices, report). With `wheels` (wheels.json) the
    body is also read for its kind (archetype.py), and the cabin is the one that kind has."""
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
    # Tapered greenhouses can be much narrower than the doors. Measure the inner skin below
    # the window so the armrest and the back of the trim meet the actual door.
    xs = np.linspace(m['side_back_x'] + 120, m['side_front_x'] - 120, 9)
    rays = [[x, m['belt_y'] - dy, 0, 0, 0, side] for side in (-1, 1) for x in xs for dy in (45, 170)]
    import open3d as o3d
    widths = scene.cast_rays(o3d.core.Tensor(np.asarray(rays, np.float32)))['t_hit'].numpy()
    widths = widths[np.isfinite(widths) & (widths > m['half_w_belt'] * .8)]
    if len(widths):
        m['half_w_belt'] = float(np.percentile(widths, 60))
    paint = None if colour is None else side_paint(scene, tri, uv, colour, m['belt_y'], m['half_w_belt'])
    found, second, lining = None, None, None
    if wheels is not None and force != 'generic':
        import archetype
        from interiorgate import glass_panes
        panes = glass_panes(P, tri, glass)
        found = archetype.read(P, tri, panes, m, wheels, sx, scene, ground)
        if force: found.update(kind=force, why='asked for by name')
        if found['kind'] and found['measures']:
            top, foot, low = found['measures']['back_glass_mm'] or (m['side_back_x'], m['side_back_x'], m['belt_y'])
            m.update(rear_glass=True, rear_foot_x=foot, rear_foot_y=low)
            rows = [side[1][0] for side in found['measures']['windows_mm'] if len(side) > 1]
            if rows and found['kind'] in ('sedan', 'hatch', 'suv'): second = max(rows) - 30
            lining = roof_lining(scene, panes, m, max(top, m['side_back_x']))
        else: found['kind'] = None
    kind = found['kind'] if found else None
    floor = floor_of(scene, m); door = None
    if outline:
        door = dict(why='the front door has no two shut lines to start from'), None
        hip = None if paint is None else seat_hip(m)[1]
        seams = None if paint is None else panel_seams(*paint, hip)
        if seams:
            import doorline
            from interiorgate import glass_panes
            rows, seen = doorline.read(scene, P, tri, uv, colour, glass_panes(P, tri, glass), m, *seams, max(floor + 25, m['belt_y'] - 680), body_floor=floor)
            door = seen, rows
    parts, lay = layout(m, floor, roof_at, paint, kind, second, lining, door[1] if door else None,
                        pillar_lining(scene, glass, m, lining) if lining else None, scene)
    if door:
        lay['door_outline'] = door[0]
    lay['headliner_rows'] = len(lining or [])
    lay['archetype'] = found or dict(kind=None, why='not asked for', margins={}, measures=None)
    V = np.concatenate([p[0] for p in parts]); S = np.concatenate([p[2] for p in parts])
    off = np.cumsum([0] + [len(p[0]) for p in parts[:-1]])
    T = np.concatenate([p[1] + o for p, o in zip(parts, off)])
    centre = np.array([(m['ws_foot_x'] + m['side_back_x']) / 2, (m['belt_y'] + lay['floor_y']) / 2 + 60, 0.0])
    fixed = np.concatenate([p[3] for p in parts]) == 0; was = V[:, 0].copy()
    V, T, pulled, dropped = clamp_inside(V, T, scene, centre, P, tri)
    # A post or wall ahead of the hinge or behind the latch may not end up in the doorway: the door swings through there.
    rear, front = lay['entry']['rear'], lay['entry']['front']
    slid = fixed & (np.abs(V[:, 2]) > m['half_w_belt'] - 260) & (((was > front - 12) & (V[:, 0] < front - 25)) | ((was < rear + 12) & (V[:, 0] > rear + 8)))
    cut = slid[T].any(1)
    if cut.any(): T = T[~cut]; lay['doorway_cleared'] = int(cut.sum())
    if not len(T):
        raise SystemExit('interior: no cabin triangles remained inside the body shell (check exterior orientation/watertightness)')
    # A dropped triangle must not shift trim onto the dashboard. Recompute the runs on the retained indices.
    sides = np.concatenate([p[3] for p in parts])[T[:, 0]]
    for side, name in [(-1, 'left'), (1, 'right')]:
        ids = np.flatnonzero(sides == side)
        if not len(ids) or ids[-1] - ids[0] + 1 != len(ids):
            raise SystemExit(f'interior: missing or split {name} door trim')
        lay['entry'][name] = [int(ids[0]), len(ids)]
    # Flat normals: every triangle its own three vertices.
    Vf = V[T].reshape(-1, 3); Sf = S[T].reshape(-1)
    a, b, c = V[T[:, 0]], V[T[:, 1]], V[T[:, 2]]
    n = np.cross(b - a, c - a); n /= np.maximum(np.linalg.norm(n, axis=1, keepdims=True), 1e-12)
    Nf = np.repeat(n, 3, 0)
    # Keep the original 4x4 swatches in the left square. A branded car uses
    # the right square for the hub face, with padding for minification.
    def swatch(slot):
        return [(slot % 4 + 0.5) / (8 if branded else 4), (slot // 4 + 0.5) / 4]
    U = np.stack(swatch(Sf), 1)
    lay['upholstery'] = [swatch(slot) for slot in lay['upholstery']]
    hub = lay.pop('hub_uv')
    lay['wheelBadgeFaces'] = lay.pop('hub_faces') * int(branded)
    if branded:
        for i, (u, v) in hub:
            U[T.ravel() == i] = [(1 + u) / 2, v]
        if not lay['wheelBadgeFaces'] or np.count_nonzero(U[:, 0] > .5) != 3 * lay['wheelBadgeFaces']:
            raise SystemExit('interior: the steering wheel badge face was clipped')
    Tf = np.arange(len(Vf), dtype=np.uint32).reshape(-1, 3)
    # Back to the GLB's frame; a turn by sx about y keeps handedness, so winding holds.
    Pg = F.back(Vf); Ng = Nf.copy(); Ng[:, 0] *= sx; Ng[:, 2] *= sx
    rep = {'measured_mm': {k: (round(v, 1) if isinstance(v, float) else v) for k, v in m.items()}, **{k: v for k, v in lay.items() if k != 'seats'},
           'seats': lay['seats'], 'triangles': int(len(Tf)), 'vertices_pulled_inside': pulled, 'triangles_dropped_poke': dropped, 'clear_mm': CLEAR}
    return Pg.astype(np.float32), Ng.astype(np.float32), U.astype(np.float32), Tf, rep


def palette_png(rep, emblem=None):
    im = np.zeros((4, 4, 3), np.uint8)
    for i, colour in enumerate(rep['palette']): im[i // 4, i % 4] = colour
    side = 128 if emblem else 16
    atlas = Image.fromarray(im).resize((side, side), Image.NEAREST)
    if emblem:
        import badge
        alpha, colour, _ = badge.load_icon(badge.resolve_badge(emblem))
        if alpha is None: raise SystemExit(f'interior: {colour}')
        # Keep the brand's enamel colours. Lift neutral ink to satin silver so
        # even a dark monochrome mark reads against the matte horn pad.
        ink = np.where((np.ptp(colour, axis=2) < .045)[..., None], np.maximum(colour, .55), colour)
        pad = np.asarray(rep['hubColour'], float) / 255
        face = badge.srgb(ink * alpha[..., None] + badge.lin(pad) * (1 - alpha[..., None]))
        mark = Image.fromarray(np.rint(face * 255).astype(np.uint8)).resize((60, 60), Image.LANCZOS)
        texture = Image.new('RGB', (side * 2, side), tuple(rep['hubColour']))
        texture.paste(atlas)
        texture.paste(mark, (side + (side - mark.width) // 2, (side - mark.height) // 2))
        atlas = texture
    b = io.BytesIO(); atlas.save(b, 'PNG'); return b.getvalue()


def add_cabin(J, B, P, N, U, T, rep, emblem=None):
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
    J.setdefault('images', []).append({'bufferView': view(palette_png(rep, emblem)), 'mimeType': 'image/png', 'name': 'cabin_palette'})
    J.setdefault('samplers', []).append({'magFilter': 9728, 'minFilter': 9728})
    J.setdefault('textures', []).append({'source': len(J['images']) - 1, 'sampler': len(J['samplers']) - 1})
    J['materials'].append({'name': 'cabin', 'doubleSided': True, 'pbrMetallicRoughness': {'baseColorTexture': {'index': len(J['textures']) - 1}, 'metallicFactor': 0, 'roughnessFactor': 0.8}})
    J['meshes'].append({'name': 'cabin', 'primitives': [{'attributes': {'POSITION': ap, 'NORMAL': an, 'TEXCOORD_0': au}, 'indices': ai, 'material': len(J['materials']) - 1}]})
    J['nodes'].append({'name': 'cabin', 'mesh': len(J['meshes']) - 1, 'extras': {
        'upholstery': rep['upholstery'], 'wheelBadgeFaces': rep['wheelBadgeFaces'],
        'entry': rep['entry'], 'occupants': {'eye': rep['eye_mm'], 'seats': [s['hip_mm'] for s in rep['seats']]}}})
    J['scenes'][J.get('scene', 0)]['nodes'].append(len(J['nodes']) - 1)
    return J, blobs


def selftest():
    """A box car whose front wheel tubs turn the lower sides in under the front of the doors (#2098): the hinge must
    stand short of them, and the door trim must swing open without cutting a fixed cabin part."""
    from interiorgate import measure_swing
    pos, tri, uv = [], [], []
    def quad(a, b, c, d, glass=False):
        n, base = 8, len(pos); a, b, c, d = map(np.array, (a, b, c, d))
        for j in range(n + 1):
            for i in range(n + 1):
                pos.append((a + (b - a) * i / n) * (1 - j / n) + (d + (c - d) * i / n) * j / n)
                uv.append((.75 if glass else .25, .5))
        for j in range(n):
            for i in range(n):
                k = base + j * (n + 1) + i
                tri.extend([[k, k + 1, k + n + 2], [k, k + n + 2, k + n + 1]])
    X0, X1, BELT, TOP, W, TUB, TX, TY = -2.3, 2.3, .85, 1.45, .95, .54, 1.0, .55
    quad([X0, 0, -W], [X1, 0, -W], [X1, 0, W], [X0, 0, W]); quad([X0, TOP, W], [X1, TOP, W], [X1, TOP, -W], [X0, TOP, -W])
    for end in (X0, X1):
        quad([end, 0, -W], [end, 0, W], [end, BELT, W], [end, BELT, -W]); quad([end, BELT, -W], [end, BELT, W], [end, TOP, W], [end, TOP, -W], True)
    for z in (-W, W):
        t = np.sign(z) * TUB
        quad([X0, 0, z], [TX, 0, z], [TX, TY, z], [X0, TY, z]); quad([X0, TY, z], [TX, TY, z], [TX, BELT, z], [X0, BELT, z])
        quad([TX, TY, z], [X1, TY, z], [X1, BELT, z], [TX, BELT, z])
        quad([TX, 0, t], [X1, 0, t], [X1, TY, t], [TX, TY, t])                                  # the tub's inner wall
        quad([TX, 0, z], [TX, 0, t], [TX, TY, t], [TX, TY, z]); quad([TX, TY, z], [TX, TY, t], [X1, TY, t], [X1, TY, z])
        for a, b, glass in ((X0, -1.2, False), (-1.2, 1.1, True), (1.1, X1, False)):
            quad([a, BELT, z], [b, BELT, z], [b, TOP, z], [a, TOP, z], glass)
    pos, tri, uv = np.array(pos), np.array(tri), np.array(uv)
    mask = np.zeros((8, 8, 4), np.uint8); mask[:, 4:, 0] = 255
    C, _, _, T, rep = build(pos, tri, uv, mask, 4600.0, 1.0)
    F = Frame(pos, 4600.0, 1.0)
    swing = measure_swing(F.to(pos), tri, F.to(C.astype(np.float64)), T.astype(np.int64), rep['entry'])
    front = rep['entry']['front']
    assert not any(n for row in swing.values() for n in row.values()), f'door trim cuts a fixed part as it opens: {swing}'
    assert front < TX * 1000, f'the front door hinges at {front:.0f} mm, over the wheel tub that starts at {TX * 1000:.0f}'
    # With a painted door outline reaching past the wheel tub, the clamped hinge must clip the cut profile too (#2122 review).
    P_mm = F.to(pos); sc = body_scene(P_mm, tri); glass = glass_triangles(tri, uv, mask); m_box = measure(P_mm, tri, glass)
    over_outline = [[20.0, -500.0, 1150.0], [500.0, -500.0, 1150.0], [850.0, -500.0, 1080.0]]
    roof_max = float(P_mm[:, 1].max())
    _, lay_out = layout(m_box, float(P_mm[:, 1].min()), lambda _x: roof_max, outline=over_outline, skin=sc)
    prof = lay_out['entry']['profile']
    assert max(row[2] for row in prof) <= lay_out['entry']['front'] + 1e-6 and max(row[2] for row in prof) < TX * 1000, f'outline front escaped hinge clamp: {prof} vs {lay_out["entry"]["front"]}'
    print(f'interior selftest: the hinge stands at {front:.0f} mm, short of the wheel tub, and both doors + cut profile swing clear')


def main():
    if sys.argv[1:] == ['--selftest']: return selftest()
    import argparse
    ap = argparse.ArgumentParser(prog='interior.py')
    ap.add_argument('car'); ap.add_argument('wheels'); ap.add_argument('length_mm', type=float)
    ap.add_argument('out'); ap.add_argument('report')
    ap.add_argument('--badge', help='brand id or picture for the steering wheel')
    ap.add_argument('--archetype', default='generic', choices=['generic', 'auto', 'sedan', 'coupe', 'hatch', 'suv', 'supercar'],
                    help='the cabin that fits any car, the one this body measures as, or one by name')
    ap.add_argument('--surfaces', help='socket registration for the baked paint and joints')
    ap.add_argument('--front', help='registered front mesh view for repeated intake detail')
    ap.add_argument('--door-outline', action='store_true', help="cut the front doors along the car's painted shut lines")
    o = ap.parse_args()
    t0 = time.time()
    J, B = glbw.load(o.car)
    pos, tri, uv, mask = outside_of(J, B)
    wheels = json.load(open(o.wheels)); sx = front_sign(wheels)
    from interiorgate import ground_of
    node = next(n for n in J['nodes'] if n.get('name') == 'outside')
    material = J['materials'][J['meshes'][node['mesh']]['primitives'][0].get('material', 0)]
    tex = material.get('pbrMetallicRoughness', {}).get('baseColorTexture')
    colour = image(J, B, tex['index']) if tex else None
    P, N, U, T, rep = build(pos, tri, uv, mask, o.length_mm, sx, bool(o.badge), colour,
                            None if o.archetype == 'generic' else wheels, ground_of(wheels), None if o.archetype == 'auto' else o.archetype, o.door_outline)
    J2, blobs = add_cabin(J, B, P, N, U, T, rep, o.badge)
    if o.surfaces:
        import skin
        view = J['images'][J['textures'][tex['index']]['source']]['bufferView']
        blobs[view], pbr, rep['surfaces'] = skin.finish(colour, mask, pos, tri, uv, Frame(pos, o.length_mm, sx),
                                                       rep['entry'], o.surfaces, o.front)
        # Preserve an explicitly authored material map on reworked cars.
        mat = J2['materials'][J2['meshes'][node['mesh']]['primitives'][0].get('material', 0)]
        extras = mat.setdefault('extras', {})
        if 'materialTexture' not in extras:
            idx = len(J2['bufferViews'])
            J2['bufferViews'].append(dict(buffer=0, byteLength=len(pbr)))
            blobs[idx] = pbr
            J2['images'].append(dict(bufferView=idx, mimeType='image/png', name='outside_material'))
            J2['textures'].append(dict(source=len(J2['images'])-1))
            extras['materialTexture'] = dict(index=len(J2['textures'])-1, extras=dict(usage='body-finish'))
    # glbw.save re-lays every view: the old ones from B, the new ones from `blobs`.
    glbw.save(o.out, J2, B, blobs)
    rep['ms'] = round((time.time() - t0) * 1000)
    json.dump(rep, open(o.report, 'w'), indent=1)
    kind = rep['archetype']
    print('interior', rep['layout'], kind['kind'] or 'generic', f"({kind['why']})", rep['triangles'], 'triangles,', rep['vertices_pulled_inside'], 'vertices pulled inside,', rep['ms'], 'ms')


if __name__ == '__main__':
    main()
