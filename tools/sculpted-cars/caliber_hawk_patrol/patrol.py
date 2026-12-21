"""Fit the Mod_police collection to a civilian Caliber Hawk master in Blender 4.2.

Generate the decals first with Python, FontTools, Liberation Sans, fontconfig and librsvg.
    python3 graphics.py OUT
    blender -b car.blend -t 2 --python-exit-code 1 -P patrol.py -- OUT
Writes car-police.blend and car-police.glb into OUT with the artwork packed.
"""

import bpy as b, sys
from mathutils import Vector as V, Matrix as M
from pathlib import Path
from math import *
from contextlib import contextmanager
import numpy as np

if "--" not in sys.argv or len(sys.argv) != sys.argv.index("--") + 2:
    raise SystemExit("Pass an output directory after --")
OUT = Path(sys.argv[-1]).expanduser().resolve()
OUT.mkdir(parents=True, exist_ok=True)
s = b.context.scene
assert "Mod_police" not in b.data.collections
C = b.data.collections.new("Mod_police")
s.collection.children.link(C)
b.context.preferences.filepaths.save_version = 0
s.render.engine = "CYCLES"
s.cycles.max_bounces = 6
s.cycles.transparent_max_bounces = 16
s.cycles.samples = 64
s.cycles.use_denoising = True
s.view_settings.view_transform = "AgX"
s.view_settings.look = "AgX - Medium High Contrast"


def srgb(h):
    return tuple(((int(h[i : i + 2], 16) / 255 + 0.055) / 1.055) ** 2.4 for i in [0, 2, 4])


def mat(n, c, metal=0, rough=0.36, coat=0, alpha=1, em=0, tex=None):
    if isinstance(c, str):
        c = srgb(c)
    m = b.data.materials.new("Patrol | " + n)
    m.use_nodes = True
    m.diffuse_color = (*c, alpha)
    m.metallic = metal
    m.roughness = rough
    bs = m.node_tree.nodes.get("Principled BSDF")
    for k, v in [
        ("Base Color", (*c, 1)),
        ("Roughness", rough),
        ("Metallic", metal),
        ("Coat Weight", coat),
        ("Coat Roughness", 0.145),
        ("Alpha", alpha),
        ("Emission Color", (*c, 1)),
        ("Emission Strength", em),
    ]:
        bs.inputs[k].default_value = v
    if alpha < 1:
        m.surface_render_method = "BLENDED"
        m.use_transparency_overlap = False
        m.use_backface_culling = True
    if tex:
        node = m.node_tree.nodes.new("ShaderNodeTexImage")
        node.location = (-470, 285)
        node.image = b.data.images.load(str(OUT / (tex + ".png")), check_existing=True)
        node.extension = "EXTEND"
        m.node_tree.links.new(node.outputs["Color"], bs.inputs["Base Color"])
        if em:
            m.node_tree.links.new(node.outputs["Color"], bs.inputs["Emission Color"])
    return m


rub = mat("Vulcanized pads", "151416", 0.02, 0.52)
dark = mat("Recess", "050607", 0.07, 0.49)
black = mat("Anodized black", "16191e", 0.56, 0.306)
epoxy = mat("Powder coat", "20242b", 0.43, 0.335, 0.12)
boot = mat("Elastomer", "202022", 0.02, 0.49)
steel = mat("Bead blasted gunmetal", "51555d", 0.76, 0.26)
iron = mat("Machined steel", "989ca1", 0.89, 0.215)
alloy = mat("Nickel", "d4dae1", 0.92, 0.164, 0.15)
chrome = mat("Reflector", "e4eaf2", 0.957, 0.08, 0.18)
piano = mat("Black enamel", "11161c", 0.47, 0.19, 0.48)
crystal = mat("Lens covers", "9eafc4", 0.34, 0.1, 0.56, 0.116)
smoke = mat("Smoked polycarbonate", "364452", 0.41, 0.164, 0.48, 0.22)
poly = mat("Graphite magnesium", "3b3b42", 0.47, 0.39)
pad = mat("Moulded rubber", "26272b", 0.06, 0.52)
metal = mat("Titanium trim", "74777d", 0.71, 0.29)
ice = mat("Opal optics", "b0c0cf", 0.24, 0.17, 0.44, em=0.21)
whitebeam = mat("Alley light", "deeef9", 0.09, 0.194, 0.32, em=1.1)
red = mat("Ruby flasher", (0.62, 0.004, 0.004), 0.16, 0.225, 0.38, em=1.12)
blue = mat("Cobalt flasher", (0.006, 0.058, 0.7), 0.15, 0.22, 0.36, em=1.19)
redhot = mat("Red diode", (1, 0.067, 0.039), 0.07, 0.18, 0.31, em=2.14)
bluehot = mat("Blue diode", (0.042, 0.167, 1), 0.08, 0.17, 0.28, em=2.35)
rededge = mat("Red prism", "a80908", 0.25, 0.23, 0.45, em=0.8)
blueedge = mat("Blue prism", "113791", 0.25, 0.23, 0.45, em=0.87)
sides = [(-1, "R"), (1, "L")]
X = V((1, 0, 0))
Y = V((0, 1, 0))
Z = V((0, 0, 1))
O = V()


def obj(name, me, parent=None):
    o = b.data.objects.new("247 · " + name, me)
    C.objects.link(o)
    if parent:
        o.parent = parent
        o.matrix_parent_inverse = parent.matrix_world.inverted()
    return o


def combined(name, verts, faces, m, sm=False, uv=None, parent=None):
    me = b.data.meshes.new("247 · " + name)
    me.from_pydata(verts, [], faces)
    me.materials.append(m)
    if sm:
        me.polygons.foreach_set("use_smooth", [True] * len(faces))
    if uv:
        d = me.uv_layers.new(name="Print").data
        ar = np.array(uv, dtype="f")
        inds = np.empty(len(d), dtype=np.int32)
        me.loops.foreach_get("vertex_index", inds)
        d.foreach_set("uv", ar[inds].ravel())
    me.update()
    return obj(name, me, parent)


# Batch authored solids within each named part. Frames are expressed locally in metres.
world = M.Identity(4)
group = ""
solids = {}


def RX(a):
    return M.Rotation(a, 3, "X")


def RY(a):
    return M.Rotation(a, 3, "Y")


def RZ(a):
    return M.Rotation(a, 3, "Z")


def frame(u, v, w):
    return M((u, v, w)).transposed()


@contextmanager
def local(p=O, r=None):
    global world
    q = world
    world = q @ M.Translation(p)
    if r is not None:
        world = world @ r.to_4x4()
    yield
    world = q


@contextmanager
def part(name):
    global group
    tmp = group
    group = name
    yield
    group = tmp


def emit(v, f, m, smooth=True, uv=None):
    assert group
    if group not in solids:
        solids[group] = [[], [], [], [], [], {}]
    vv, ff, ii, ss, tt, mm = solids[group]
    k = len(vv)
    vv.extend(world @ V(p) for p in v)
    if m not in mm:
        mm[m] = len(mm)
    ff.extend(tuple(i + k for i in face) for face in f)
    ii.extend([mm[m]] * len(f))
    ss.extend([smooth] * len(f) if type(smooth) == bool else smooth)
    if uv is None:
        tt.extend([None] * len(v))
    else:
        tt.extend(uv)


def flush():
    for name, (v, f, ii, ss, tt, mm) in solids.items():
        anchor = sum(v, V()) / len(v)
        o = combined(
            name, [q - anchor for q in v], f, next(iter(mm)), uv=[t or (0, 0) for t in tt] if any(tt) else None
        )
        o.location = anchor
        me = o.data
        for m in list(mm)[1:]:
            me.materials.append(m)
        me.polygons.foreach_set("material_index", np.array(ii, dtype=np.int32))
        me.polygons.foreach_set("use_smooth", np.array(ss, dtype=bool))
        me.update()
    solids.clear()


def sequence(a, b, n):
    return [a + (b - a) * i / n for i in range(n + 1)]


def loft(rows, m, cap=True, smooth=True, loop=False):
    n = len(rows[0])
    l = (len(rows) - 1) * n
    f = [(i, i - (i % n) + (i + 1) % n, i - (i % n) + (i + 1) % n + n, i + n) for i in range(l)]
    sm = [smooth] * len(f)
    if loop:
        f.extend([(l + i, l + (i + 1) % n, (i + 1) % n, i) for i in range(n)])
        sm.extend([smooth] * n)
    elif cap:
        f.extend([tuple(reversed(range(n))), tuple(range(l, l + n))])
        sm.extend([False, False])
    emit([p for row in rows for p in row], f, m, sm)


def rim(w, d, r, n):
    r = min(r, w * 0.4999, d * 0.4999)
    if r <= 1e-7:
        return [(w / 2, d / 2), (-w / 2, d / 2), (-w / 2, -d / 2), (w / 2, -d / 2)]
    return [
        ((w / 2 - r) * sx + r * cos(a), (d / 2 - r) * sy + r * sin(a))
        for j, (sx, sy) in enumerate([(1, 1), (-1, 1), (-1, -1), (1, -1)])
        for a in sequence(j * pi / 2, (j + 1) * pi / 2, n)
    ]


def box(p, d, m, r=0.002, e=None, n=5, R=None):
    w, l, h = d
    r = min(r, w * 0.499, l * 0.499)
    if e is None:
        e = min(r * 0.87, h * 0.43)
    e = min(e, h * 0.484, r * 0.94)
    layers = [(0, -h * 0.5), (0, h * 0.5)]
    if e > 1e-6:
        rot = sequence(0, pi / 2, 3 if n > 3 else 2)
        layers = [
            (e * (1 - cos(a)), s0 * (h * 0.5 - e + e * sin(a)))
            for s0, angles in [(-1, rot[::-1]), (1, rot)]
            for a in angles
        ]
    with local(p, R):
        loft([[(x, y, z) for x, y in rim(w - 2 * b, l - 2 * b, r - b, n)] for b, z in layers], m, smooth=r > 0)


def orient(v):
    w = V(v).normalized()
    u = Y if abs(w.dot(Y)) < 0.91 else Z
    v = w.cross(u).normalized()
    u = v.cross(w)
    return frame(u, v, w)


def plate(p, axis, w, h, depth, m, r=0.003, e=None, n=6):
    box(p, (w, h, depth), m, r, e, n, orient(axis))


def turned(p, v, profile, m, n=48, smooth=True, cap=True):
    with local(p, orient(v)):
        circle = [(cos(t * 2 * pi / n), sin(t * 2 * pi / n)) for t in range(n)]
        loft([[(r * x, r * y, z) for x, y in circle] for z, r in profile], m, cap, smooth)


def cyl(p, v, r, h, m, e=None, n=32):
    if e == None:
        e = min(r * 0.12, 0.22 * h)
    e = min(h * 0.47, r * 0.97, e)
    z = h * 0.5
    profile = (
        [(-z, r), (z, r)]
        if not e
        else [
            (-z, r - e),
            (-z + 0.3 * e, r - 0.29 * e),
            (-z + e, r),
            (z - e, r),
            (z - 0.3 * e, r - 0.29 * e),
            (z, r - e),
        ]
    )
    turned(p, v, profile, m, n, n >= 12)


def rod(a, b0, r, m, n=20):
    a, b0 = V(a), V(b0)
    cyl((a + b0) * 0.5, b0 - a, r, (b0 - a).length, m, 0, n)


def ring(p, axis, r, t, m, N=48, n=10):
    with local(p, orient(axis)):
        loft(
            [
                [
                    ((r + cos(a) * t) * cos(b0), (r + cos(a) * t) * sin(b0), sin(a) * t)
                    for b0 in sequence(0, tau, N)[:-1]
                ]
                for a in sequence(-pi, pi, n)[:-1]
            ],
            m,
            False,
            True,
            True,
        )


def tube(pts, r, m, n=24):
    pts = list(map(V, pts))
    rows = []
    for i, p in enumerate(pts):
        d = (pts[min(i + 1, len(pts) - 1)] - pts[max(0, i - 1)]).normalized()
        if not i:
            u = d.orthogonal().normalized()
        u = (u - d * d.dot(u)).normalized()
        v = d.cross(u)
        rows.append([p + r * (u * cos(t * 2 * pi / n) + v * sin(t * 2 * pi / n)) for t in range(n)])
    loft(rows, m)


def curvetube(seg, r, m, n=24, steps=14):
    pts = [V(seg[0])]
    for i in range(1, len(seg), 3):
        p = pts[-1]
        a, c, d = map(V, seg[i : i + 3])
        pts.extend(
            p * (1 - t) ** 3 + 3 * t * (1 - t) ** 2 * a + 3 * t * t * (1 - t) * c + t**3 * d
            for t in sequence(0, 1, steps)[1:]
        )
    tube(pts, r, m, n)


def screw(p, axis, r, m=iron, socket=True):
    p = V(p)
    a = V(axis).normalized()
    cyl(p, a, r * 1.25, r * 0.28, black, n=20)
    cyl(p + a * r * 0.27, a, r, r * 0.52, m, r * 0.18, 24)
    if socket:
        cyl(p + a * r * 0.539, a, r * 0.464, r * 0.04, dark, 0, 6)


def screen(base, u, v, w, h, m, uv=None, r=0):
    # U and V are image-right and up
    base = V(base)
    u = V(u)
    v = V(v)
    per = rim(w, h, r, 6)
    u0, v0, u1, v1 = uv or [0, 0, 1, 1]
    emit(
        [base + u * x + v * y for x, y in per],
        [tuple(range(len(per)))],
        m,
        False,
        [(u0 + (u1 - u0) * (x / w + 0.5), v0 + (v1 - v0) * (y / h + 0.5)) for x, y in per],
    )


# Lay separate, reversible films against the original paint, following the door pivots.
white = mat("Arctic white", "e6e8ec", 0.19, 0.254, 0.43)
jet = mat("Piano black", "131619", 0.42, 0.239, 0.408)
unit = mat("Emergency identification", "131619", 0.42, 0.239, 0.408, tex="Unit")
roof = mat("Aerial code 247", "e6e8ec", 0.19, 0.254, 0.43, tex="Aerial")
doors = {tag: mat("Police star " + tag, "e6e8ec", 0.19, 0.254, 0.43, tex="Door" + tag) for i, tag in sides}
tints = [mat("Solar film", "09121d", 0.14, 0.13, 0.24, 0.69), mat("Rear film", "0b1420", 0.14, 0.123, 0.22, 0.43)]
dg = b.context.evaluated_depsgraph_get()


def film(o, m, project=None, glass=False, offset=0.00046):
    src = o.evaluated_get(dg).data
    matx = o.matrix_world
    norm = matx.to_3x3().inverted().transposed()
    k = len(src.vertices) // (2 if glass else 1)
    vv = [matx @ v.co for v in src.vertices[:k]]
    ff = [list(f.vertices) for f in src.polygons if not glass or max(f.vertices) < k]
    vn = [(norm @ v.normal).normalized() for v in src.vertices[:k]]
    pts = [p + offset * a for p, a in zip(vv, vn)]
    faces0 = len(ff)
    front = sum(map(len, ff))
    if not glass:
        # Roll the film back into panel shut lines to conceal thin foil edges.
        edges = {}
        for face in ff:
            for i, j in zip(face, face[1:] + face[:1]):
                if (j, i) in edges:
                    del edges[(j, i)]
                else:
                    edges[(i, j)] = 1
        backs = {}
        for i, j in edges:
            for a in [i, j]:
                if a not in backs:
                    backs[a] = len(pts)
                    pts.append(vv[a] - vn[a] * 0.00017)
            ff.append([j, i, backs[i], backs[j]])
    uv = [project(p) for p in pts] if project else None
    wrap = combined(("Tint · " if glass else "Film · ") + o.name, pts, ff, m, uv=uv, parent=o.parent)
    me = wrap.data
    me.polygons.foreach_set(
        "use_smooth",
        np.array([f.use_smooth for f in src.polygons[:faces0]] + [False] * (len(ff) - faces0), dtype=bool),
    )
    if not glass:
        cn = np.empty(3 * len(src.loops), np.float32)
        src.corner_normals.foreach_get("vector", cn)
        n_orig = cn.reshape(-1, 3) @ np.array(norm).T
        me.normals_split_custom_set(np.concatenate([n_orig, np.zeros((len(me.loops) - front, 3))]))
    me.update()


for o in list(b.data.collections["Exterior"].objects):
    if o.type != "MESH":
        continue
    n = o.name
    m = o.material_slots[0].name
    sn = n[-1]
    sg = 1 if sn == "L" else -1
    if n == "Plate blank":
        continue
    if m.startswith("Solar"):
        film(o, tints[int(n == "Rear light")], glass=True, offset=0.00022)
    elif m.startswith("Argent"):
        if n.startswith("Outer skin."):
            film(o, doors[sn], lambda p: (0.5 - sg * p.x / 1.6, (p.z - 0.2) / 0.85))
        elif n.startswith("Wing · Rear."):
            film(o, unit, lambda p: (0.5 - sg * (p.x + 1.721) / 0.66, 0.5 + (p.z - 0.855) / 0.32))
        elif n == "Tensioned roof":
            film(o, roof, lambda p: (0.5 + p.y / 1.16, 0.5 - (p.x + 0.483) / 1.16))
        elif n.startswith(
            (
                "Waist roll",
                "Pull.",
                "Door end",
                "Door bottom",
                "Door fold",
                "Door pressing",
                "Pressed rib",
                "A crown",
                "A foot",
                "Cant crown",
                "Antenna",
            )
        ):
            film(o, white)
        else:
            film(o, jet)
    elif n in ["CALIBER", "HAWK"]:
        film(o, alloy, offset=0.00031)
exempt = mat("Fleet plate", "e6e8ec", 0.23, 0.33, 0.22, tex="Exempt")
with part("Exempt registration"):
    plate((-2.329, 0, 0.5115), -X, 0.346, 0.166, 0.0015, white, 0.004, 0.00051)
    screen((-2.32981, 0, 0.5115), -Y, Z, 0.344, 0.164, exempt, r=0.004)

# Roof rack and its edge clips
barx = -0.118
with part("Beacon · extrusions"):
    for z, dep, w, t, r, m in [
        (1.403, 0.264, 1.288, 0.014, 0.094, epoxy),
        (1.411, 0.26, 1.285, 0.004, 0.092, black),
        (1.435, 0.242, 1.266, 0.05, 0.083, piano),
        (1.459, 0.261, 1.283, 0.003, 0.092, black),
        (1.464, 0.255, 1.277, 0.008, 0.089, epoxy),
        (1.471, 0.217, 0.274, 0.007, 0.032, black),
    ]:
        box((barx, 0, z), (dep, w, t), m, r, 0.00135, 22)
    for f in (-1, 1):
        plate((barx + f * 0.124, 0, 1.435), X * f, 0.097, 0.04, 0.011, black, 0.004)
        plate((barx + f * 0.13, 0, 1.435), X * f, 0.088, 0.031, 0.002, epoxy, 0.001)
        for y in [-0.514, -0.309, 0.309, 0.514]:
            screw((barx + f * 0.085, y, 1.468), Z, 0.0044, alloy)


# Conforming undersides sampled on the built-up rain gutter
def height(names, x, y, origin=2.0):
    return max(
        (o.ray_cast((x, y, origin), -Z)[1].z for o in names if o.ray_cast((x, y, origin), -Z)[0]), default=0
    )


def slab(p, outline, z0, z1, m):
    x, y = p
    loft([[(x + i, y + j, g(x + i, y + j)) for i, j in outline] for g in [z0, z1]], m, smooth=False)


for sg, tag in sides:
    y = sg * 0.54
    with part("Beacon · gutter clamps " + tag):
        outer = [b.data.objects[g] for g in ["Tensioned roof", "Cant crown." + tag, "Rain channel." + tag]]

        def seat(x, y):
            return height(outer, x, y) - 0.00135

        # flexible rubber foot swept to the roof
        def topseat(x, y):
            return 1.351 - 0.085 * (x - barx) - 0.071 * (abs(y) - 0.54)

        # Continuous elastomer cast around the break in the roof.
        strip = []
        for i in range(29):
            x = barx + (0.193 * (i / 28 - 0.5))
            edge = (
                0.039 - 0.007 * (1 - sqrt(1 - max(0, (abs(x - barx) - 0.0895) / 0.007) ** 2))
                if abs(x - barx) < 0.09649
                else 0.032
            )
            ys = sequence(y - edge, y + edge, 16)
            strip.append([(x, v, seat(x, v)) for v in ys] + [(x, v, topseat(x, v)) for v in ys[::-1]])
        loft(strip, rub, True, True)
        box((barx, y, 1.352), (0.205, 0.087, 0.012), boot, 0.015, 0.005, 8, RY(0.085))
        box((barx, y, 1.375), (0.15, 0.055, 0.049), black, 0.01, 0.004)
        box((barx, y, 1.3915), (0.192, 0.08, 0.011), epoxy, 0.009, 0.003)
        for f in (-1, 1):
            x = barx + f * 0.057
            cyl((x, y + sg * 0.029, 1.371), Y, 0.008, 0.008, alloy, 0.00043, 6)
            cyl((x, y + sg * 0.0275, 1.371), Y, 0.011, 0.002, steel)
            # upper strap folds just over the metal lip, clear of the lowered side pane
            edge = 0.648 + 0.004 * f
            ys = [0.563, 0.577, 0.59, 0.604, 0.617, edge - 0.017, edge - 0.012]
            q = [(u, height(outer, x, sg * u) + 0.0046) for u in ys]
            q.extend(
                [(edge, 1.302 - 0.003 * f), (edge + 0.003, 1.298 - 0.003 * f), (edge + 0.0037, 1.292 - 0.003 * f)]
            )
            rows = []
            for j, (a, h0) in enumerate(q):
                dv = V(q[min(j + 1, len(q) - 1)]) - V(q[max(0, j - 1)])
                dy, dz = dv.normalized()
                rows.append(
                    [(x + u, sg * (a - dz * v), h0 + dy * v) for u, v in rim(0.029, 0.0068, 0.0014, 3)[::-sg]]
                )
            loft(rows, epoxy)
    face, hot, edge = (red, redhot, rededge) if sg > 0 else (blue, bluehot, blueedge)
    for f in (1, -1):
        with part("Beacon · " + ("forward " if f > 0 else "rear ") + tag):
            for i in range(5):
                y = sg * (0.054 + (i + 0.5) * 0.101)
                with local((barx + f * 0.121, y, 1.435), RZ(0 if f > 0 else pi)):
                    plate((0.001, 0, 0), X, 0.100, 0.045, 0.006, black, 0.004, 0.0015)
                    plate((0.004, 0, 0), X, 0.097, 0.038, 0.005, edge, 0.0035, 0.0017)
                    plate((0.006, 0, 0), X, 0.094, 0.035, 0.0027, face, 0.003, 0.0012)
                    for j in range(6):
                        v = (j - 2.5) * 0.0151
                        if j:
                            box((0.00738, v - 0.00755, 0), (0.0005, 0.00047, 0.032), edge, 0.00015, 0, 2)
                        cyl((0.00758, v, 0), X, 0.00622, 0.0009, hot, 0.00033, 24)
                    plate((0.0088, 0, 0), X, 0.097, 0.037, 0.0013, crystal, 0.003, 0.00054)
                    plate((0.004, 0, 0.0222), X, 0.099, 0.0028, 0.002, edge, 0.0006, 0.0005)
            for j in range(3):
                a = (j + 0.5) * pi / 6
                n = V((f * cos(a), sg * sin(a), 0))
                with local(V((barx + f * 0.037, sg * 0.551, 1.435)) + n * 0.083, RZ(atan2(n.y, n.x))):
                    plate((0, 0, 0), X, 0.045, 0.044, 0.008, piano, 0.0033)
                    plate((0.0035, 0, 0), X, 0.043, 0.037, 0.005, edge, 0.003)
                    plate((0.005, 0, 0), X, 0.041, 0.034, 0.0042, face, 0.003)
                    plate((0.0074, 0, 0), X, 0.042, 0.035, 0.0012, crystal, 0.003)
    with part("Beacon · alley floods " + tag):
        with local((barx, sg * 0.633, 1.435), RZ(sg * pi / 2)):
            plate(O, X, 0.08, 0.043, 0.008, black, 0.004, 0.0016)
            plate((0.004, 0, 0), X, 0.074, 0.036, 0.005, ice, 0.003)
            for j in range(4):
                v = (j - 1.5) * 0.016
                cyl((0.0068, v, 0), X, 0.006, 0.002, metal)
                cyl((0.0077, v, 0), X, 0.0049, 0.001, whitebeam)
            plate((0.0087, 0, 0), X, 0.075, 0.037, 0.0014, crystal, 0.003)
    # flexible tapered whips, molded locking rings
    with part("UHF · quarter whip " + tag):
        with local((-2.033, sg * 0.397, 1.0536)):
            cyl(O, Z, 0.036, 0.009, rub, 0.002, 64)
            turned(
                O,
                Z,
                [(0.002, 0.034), (0.005, 0.035), (0.009, 0.034), (0.01, 0.024), (0.014, 0.022), (0.017, 0.02)],
                black,
            )
            cyl((0, 0, 0.021), Z, 0.019, 0.013, piano, 0.003, 40)
            cyl((0, 0, 0.03), Z, 0.018, 0.008, steel, 0.001, 6)
            cyl((0, 0, 0.034), Z, 0.013, 0.006, dark, 0.001)
            with local((0, 0, 0.034), RY(-0.112)):
                turned(O, Z, [(0, 0.010), (0.021, 0.011), (0.026, 0.009), (0.029, 0.008)], steel)
                for j in range(5):
                    cyl((0, 0, 0.005 + j * 0.003), Z, 0.0112, 0.0013, black, 0.0003, 30)
                turned(O, Z, [(0.027, 0.0055), (0.12, 0.00451), (0.333, 0.00275), (0.453, 0.00182)], black, 24)
                cyl((0, 0, 0.453), Z, 0.0042, 0.012, black, 0.0013)
                ring((0, 0, 0.45), Z, 0.0041, 0.00046, metal, 24, 8)
with part("Rear deck · light rack"):
    box((-1.442, 0, 1.118), (0.079, 0.931, 0.053), black, 0.014, 0.004)
    for sg in (-1, 1):
        y = sg * 0.193
        box((-1.434, y, 0.981), (0.084, 0.096, 0.011), boot, 0.01, 0.003)
        box((-1.435, y, 1.039), (0.036, 0.062, 0.123), epoxy, 0.006, 0.003)
        for dx in [-0.03, 0.03]:
            screw((-1.434 + dx, y, 0.9865), Z, 0.005)
for sg, tag in sides:
    with part("Rear deck · flash bank " + tag):
        for j in range(5):
            y = sg * (0.006 + j * 0.091 + 0.042)
            plate((-1.482, y, 1.118), -X, 0.088, 0.041, 0.009, rededge if sg > 0 else blueedge, 0.004)
            plate((-1.487, y, 1.118), -X, 0.083, 0.036, 0.005, red if sg > 0 else blue, 0.003)
            for i in range(5):
                plate(
                    (-1.4898, y + (i - 2) * 0.0156, 1.118),
                    -X,
                    0.0146,
                    0.031,
                    0.0012,
                    redhot if sg > 0 else bluehot,
                    0.0016,
                )

# Three cross tubes, hammer rails and independently bent perimeter hoops.
with part("Push bumper · ladder"):
    for z, r in [(0.211, 0.024), (0.452, 0.0195), (0.725, 0.023)]:
        rod((2.434, -0.345, z), (2.434, 0.345, z), r, black, 48)
        for sg in [-1, 1]:
            ring((2.434, sg * 0.316, z), Y, r, 0.00185, epoxy, 48)
    plate((2.426, 0, 0.511), X, 0.664, 0.087, 0.058, epoxy, 0.008, 0.006)
for sg, tag in sides:
    y = 0.349 * sg
    with part("Push bumper · shock rail " + tag):
        # Stamped support with a ribbed replaceable bumper
        box((2.43, y, 0.47), (0.097, 0.572, 0.063), black, 0.022, 0.008, 9, frame(X, Z, -Y))
        plate((2.476, y, 0.47), X, 0.067, 0.529, 0.023, dark, 0.012, 0.006)
        plate((2.484, y, 0.47), X, 0.074, 0.538, 0.047, boot, 0.022, 0.012, 10)
        for t in [-1, 1]:
            plate((2.5074, y + t * 0.019, 0.469), X, 0.0027, 0.469, 0.0009, dark, 0.0013, 0.0003, 4)
        for z in [0.443, 0.681]:
            cyl((2.429, y + sg * 0.033, z), Y, 0.014, 0.005, black, n=32)
            cyl((2.429, y + sg * 0.036, z), Y, 0.0118, 0.007, epoxy, 0.0009, 6)
        for z, w, h, rear in [
            (0.306, 0.047, 0.04, 2.286),
            (0.494, 0.056, 0.052, 2.371),
            (0.63, 0.043, 0.037, 2.293),
        ]:
            box(((2.404 + rear) / 2, y, z), (2.404 - rear, w, h), black, 0.005)
            box((rear + 0.011, y, z), (0.027, w + 0.027, h + 0.019), epoxy, 0.004)
        # Continuous crash hoop from upper socket, swept outboard and aft
        seg = [
            (2.427, 0.37, 0.549),
            (2.427, 0.524, 0.549),
            (2.426, 0.722, 0.549),
            (2.363, 0.873, 0.547),
            (2.34, 0.928, 0.546),
            (2.316, 0.956, 0.536),
            (2.273, 0.972, 0.514),
            (2.19, 1.003, 0.472),
            (2.128, 0.997, 0.459),
            (2.115, 0.991, 0.385),
            (2.104, 0.986, 0.323),
            (2.125, 0.98, 0.28),
            (2.185, 0.961, 0.267),
            (2.238, 0.945, 0.257),
            (2.285, 0.937, 0.258),
            (2.328, 0.885, 0.256),
            (2.417, 0.776, 0.252),
            (2.427, 0.538, 0.253),
            (2.427, 0.37, 0.253),
        ]
        curvetube([(x, t * sg, z) for x, t, z in seg], 0.0245, black, 36, 16)
        for z in [0.253, 0.549]:
            ring((2.427, sg * 0.382, z), Y, 0.0246, 0.0023, epoxy)
        # Short bridge to the lower intake
        rod((2.383, 0.725 * sg, 0.253), (2.265, 0.725 * sg, 0.253), 0.018, black)
        cyl((2.266, 0.725 * sg, 0.253), X, 0.024, 0.017, epoxy)
        rod((2.267, 0.725 * sg, 0.253), (2.277, 0.725 * sg, 0.203), 0.012, black)
    with part("Push bumper · signal " + tag):
        y = 0.19 * sg
        plate((2.464, y, 0.512), X, 0.172, 0.059, 0.033, boot, 0.009, 0.007)
        plate((2.48, y, 0.512), X, 0.161, 0.048, 0.009, black, 0.006, 0.003)
        plate((2.485, y, 0.512), X, 0.151, 0.04, 0.005, rededge if sg > 0 else blueedge, 0.003, 0.002)
        for j in range(8):
            plate(
                (2.488, y + (j - 3.5) * 0.0185, 0.512),
                X,
                0.0178,
                0.035,
                0.006,
                red if sg > 0 else blue,
                0.0027,
                0.0012,
            )
        plate((2.492, y, 0.512), X, 0.154, 0.041, 0.0034, crystal, 0.004, 0.0015)

# A-post searchlights. Separate lamp body, concentric reflector and handle pivot.
for sg, tag in sides:
    with part("Searchlamp · swivel " + tag):
        # Trim the elastomer flange to the local A-post slope, clear of the window.
        a = V((0.459, sg * 0.71, 1.117))
        p = V((0.474, sg * 0.786, 1.14))
        target = V((0.479, sg * 0.862, 1.151))
        v = (target - p).normalized()
        U = V((1, 0.25 * sg, -0.477)).normalized() * sg
        W = V((0, sg, -0.265)).normalized()
        A = V((1, 0, 0)) * sg
        B = v.cross(A).normalized()
        A = B.cross(v).normalized()
        pillar = b.data.objects["A crown." + tag]
        rows = [[] for j in range(6)]
        for k in range(64):
            c = cos(tau * k / 64)
            h = sin(tau * k / 64)
            q = a + U * (0.043 * c) + W * (0.033 * h)
            z0 = height([pillar], q.x, q.y)
            assert z0 > 1
            q.z = z0 - 0.00076
            t = p + (A * c + B * h) * 0.027
            for row, pt in zip(
                rows,
                [
                    q,
                    q.lerp(t, 0.12) + Z * 0.0018,
                    q.lerp(t, 0.55) + Z * 0.003,
                    t - v * 0.004,
                    t - (A * c + B * h) * 0.001,
                    t + v * 0.001 - (A * c + B * h) * 0.003,
                ],
            ):
                row.append(pt)
        loft(rows, boot)
        turned(p, v, [(0, 0.018), (0.006, 0.018), (0.008, 0.015), (0.065, 0.013), (0.073, 0.012)], alloy)
        ring(p + v * 0.006, v, 0.017, 0.0015, steel)
        ring(p + v * 0.052, v, 0.013, 0.0015, iron)
        cyl((0.479, sg * 0.862, 1.151), Z, 0.0216, 0.037, black, 0.003)
        cyl((0.479, sg * 0.862, 1.148), Y, 0.016, 0.042, epoxy, 0.002)
        cyl((0.479, sg * 0.884, 1.148), Y, 0.014, 0.005, iron, 0.001)
        cyl((0.479, sg * 0.863, 1.17), Z, 0.019, 0.012, alloy, 0.001)
    with local((0.472, sg * 0.863, 1.246)):
        with part("Searchlamp · spun shell " + tag):
            turned(
                O,
                X,
                [
                    (-0.076, 0.015),
                    (-0.075, 0.023),
                    (-0.071, 0.03),
                    (-0.063, 0.039),
                    (-0.055, 0.05),
                    (-0.049, 0.057),
                    (-0.038, 0.064),
                    (-0.023, 0.07),
                    (-0.007, 0.074),
                    (0.007, 0.076),
                    (0.029, 0.075),
                    (0.035, 0.073),
                ],
                piano,
                80,
            )
            cyl((-0.076, 0, 0), X, 0.018, 0.003, black, 0.001)
            ring((-0.055, 0, 0), X, 0.049, 0.0019, black, 72)
            ring((-0.018, 0, 0), X, 0.072, 0.0025, black, 80)
            cyl((0.018, 0, 0), X, 0.078, 0.016, alloy, 0.0022, 80)
            ring((0.01, 0, 0), X, 0.077, 0.00125, steel, 80)
            cyl((0.033, 0, 0), X, 0.0786, 0.014, dark, 0.001, 80)
            cyl((0.043, 0, 0), X, 0.079, 0.01, chrome, 0.0017, 80)
            ring((0.048, 0, 0), X, 0.075, 0.0034, alloy, 80)
            cyl((0.048, 0, 0), X, 0.072, 0.006, steel, 0.001, 80)
            cyl((0.051, 0, 0), X, 0.0696, 0.003, iron, 0.001, 80)
        with part("Searchlamp · eight reflectors " + tag):
            for j in range(8):
                theta = pi * j / 4
                with local((0.052, 0.047 * cos(theta), 0.047 * sin(theta))):
                    cyl(O, X, 0.0178, 0.003, steel, 0.001, 40)
                    turned(
                        O,
                        X,
                        [
                            (0, 0.006),
                            (0.002, 0.009),
                            (0.004, 0.012),
                            (0.006, 0.015),
                            (0.007, 0.0165),
                            (0.007, 0.017),
                        ],
                        chrome,
                        40,
                        True,
                        False,
                    )
                    ring((0.006, 0, 0), X, 0.0165, 0.00085, alloy, 40)
                    turned(
                        O,
                        X,
                        [(0.002, 0.011), (0.0061, 0.0116), (0.0073, 0.0105), (0.0084, 0.007), (0.0088, 0.004)],
                        ice,
                        40,
                    )
            cyl((0.053, 0, 0), X, 0.026, 0.004, alloy, 0.0013, 56)
            cyl((0.055, 0, 0), X, 0.023, 0.004, ice, 0.0017, 56)
            ring((0.057, 0, 0), X, 0.023, 0.00087, chrome, 56)
            for j in range(4):
                a = pi * (j + 0.25) / 2
                screw((0.053, 0.065 * cos(a), 0.065 * sin(a)), X, 0.0021, alloy)
            turned(
                O,
                X,
                [(0.047, 0.074), (0.058, 0.074), (0.061, 0.072), (0.063, 0.069), (0.064, 0.056), (0.065, 0.026)],
                crystal,
                80,
            )


# Cabin barrier. Rounded perimeter frame and welded wire screen, tunnel relief below.
def contour(w, h, r):
    return [(u, 0.987 + v - 0.051 * (u / 0.57) ** 2 * (v / h + 0.5)) for u, v in rim(w, h, r, 24)]


def flange(x, w, h, r, g, d, m):
    rows = []
    for a, b0 in [
        (-d / 2 + 0.002, 0),
        (-d / 2, 0.002),
        (-d / 2, g - 0.002),
        (-d / 2 + 0.002, g),
        (d / 2 - 0.002, g),
        (d / 2, g - 0.002),
        (d / 2, 0.002),
        (d / 2 - 0.002, 0),
        (-d / 2 + 0.002, 0),
    ]:
        rows.append([(x + a, y, z) for y, z in contour(w - b0 * 2, h - b0 * 2, r - b0)])
    loft(rows[:-1][::-1], m, False, True, True)


with local((-0.678, 0, 0)):
    with part("Divider · lower bulkhead"):
        plate((0, 0, 0.562), X, 1.139, 0.338, 0.029, pad, 0.022, 0.007)
        for sg in [-1, 1]:
            plate((0, sg * 0.369, 0.307), X, 0.400, 0.202, 0.028, pad, 0.012, 0.005)
            box((0, sg * 0.546, 0.218), (0.095, 0.082, 0.019), epoxy, 0.01, 0.003)
            for x in [-0.034, 0.034]:
                screw((x, sg * 0.546, 0.227), Z, 0.006, steel)
            box((0, sg * 0.552, 0.45), (0.048, 0.043, 0.46), black, 0.008, 0.006)
            for j in range(3):
                plate((0.014, sg * (0.23 + 0.115 * j), 0.448), X, 0.055, 0.401, 0.007, boot, 0.023, 0.003)
            plate((0.0145, sg * 0.106, 0.541), X, 0.062, 0.21, 0.005, boot, 0.027, 0.002)
        plate((0, 0, 0.691), X, 1.167, 0.068, 0.045, black, 0.01, 0.004)
    with part("Divider · formed frame"):
        flange(0, 1.168, 0.639, 0.083, 0.049, 0.034, epoxy)
        flange(0.017, 1.16, 0.631, 0.079, 0.041, 0.006, black)
        box((0, 0, 0.984), (0.024, 0.024, 0.575), black, 0.003)
        for sg in [-1, 1]:
            for z in [0.71, 0.87, 1.048, 1.19]:
                screw((0.0202, sg * 0.56, z), X, 0.0078)
            box((0, sg * 0.59, 1.207), (0.026, 0.055, 0.041), black, 0.004)
            for y in [0.127, 0.262, 0.397, 0.49]:
                for z in [1.284 - 0.051 * (y / 0.57) ** 2, 0.689]:
                    screw((0.0201, sg * y, z), X, 0.0081)
        screw((0.0201, 0, 1.284), X, 0.0081)
        screw((0.0201, 0, 0.689), X, 0.0081)
    with part("Divider · welded mesh"):
        for i in range(-14, 15):
            y = i * 0.036
            z = 1.268 - 0.048 * (y / 0.57) ** 2
            rod((-0.0021, y, 0.705), (-0.0021, y, z), 0.0021, black, 12)
        for i in range(15):
            z = 0.729 + 0.036 * i
            w = min(0.54, 0.567 * sqrt(max(0, 1.267 - z) / 0.048))
            rod((0.0019, -w, z), (0.0019, w, z), 0.00205, black, 12)

# Dashboard radar and hooded amber readout
amberlit = mat("Amber readout", (1, 0.253, 0.006), 0.03, 0.25, 0.28, em=2.1)
dial = mat("Radar acrylic", "120e0d", 0.23, 0.23, 0.22)
lens = mat("Optical coating", "132534", 0.61, 0.088, 0.52)
with local((0.495, -0.106, 0.915)):
    with part("Radar · dash bracket"):
        # Wedge gasket against curved crash pad
        outline = rim(0.181, 0.276, 0.011, 9)
        loft(
            [
                [(x, y, (-0.02 + 0.122 * x - 0.27 * x * x if i == 0 else -0.0055)) for x, y in outline]
                for i in (0, 1)
            ],
            rub,
        )
        box((0, 0, -0.003), (0.185, 0.282, 0.007), black, 0.013, 0.0017)
        for i in (-1, 1):
            for j in (-1, 1):
                screw((i * 0.078, j * 0.127, 0.0005), Z, 0.0041, steel)
        with local((-0.011, -0.079, 0)):
            for z, d, m in [
                (0.002, (0.083, 0.073, 0.006), steel),
                (0.011, (0.066, 0.055, 0.018), epoxy),
                (0.022, (0.052, 0.042, 0.009), black),
                (0.03, (0.038, 0.033, 0.015), epoxy),
                (0.056, (0.063, 0.043, 0.012), black),
            ]:
                box((0, 0, z), d, m, 0.005, 0.002)
            cyl((0, 0, 0.041), Y, 0.017, 0.036, black, 0.003)
            for j in [-1, 1]:
                cyl((0, j * 0.018, 0.041), Y, 0.012, 0.007, steel, 0.001)
                screw((0, j * 0.022, 0.041), Y * j, 0.007, iron)
            curvetube(
                [(0.025, 0, 0.036), (0.074, 0, 0.034), (0.105, 0.034, 0.038), (0.092, 0.052, -0.007)],
                0.0048,
                rub,
                16,
                24,
            )
            for j in range(13):
                ring((0.022 + 0.00235 * j, 0.0001 * j, 0.036 - 0.000132 * j), X, 0.0047, 0.0006, black, 20, 6)
            cyl((0.027, 0, 0.036), X, 0.008, 0.016, pad, 0.001, 24)
    with part("Radar · cylindrical antenna"):
        with local((0.015, -0.079, 0.092)):
            cyl(O, X, 0.032, 0.193, black, 0.004, 72)
            for f in [-1, 1]:
                cyl((f * 0.095, 0, 0), X, 0.0326, 0.017, epoxy, 0.002, 72)
                ring((f * 0.0858, 0, 0), X, 0.0318, 0.00084, steel, 72)
                ring((f * 0.103, 0, 0), X, 0.031, 0.00093, black, 72)
                for j in range(84):
                    a = j * pi / 42
                    cyl((f * 0.095, 0.0325 * cos(a), 0.0325 * sin(a)), X, 0.00086, 0.012, pad, 0.00056, 8)
                cyl((f * 0.104, 0, 0), X, 0.031, 0.005, black, 0.001, 64)
                cyl((f * 0.107, 0, 0), X, 0.027, 0.003, dark, 0.001, 64)
                cyl((f * 0.108, 0, 0), X, 0.021, 0.0022, lens, 0.001, 64)
                ring((f * 0.108, 0, 0), X, 0.0223, 0.0015, epoxy, 64)
    with part("Radar · speed display"):
        box((-0.023, 0.048, 0.023), (0.11, 0.139, 0.045), epoxy, 0.009, 0.004)
        box((-0.007, 0.048, 0.046), (0.089, 0.145, 0.008), black, 0.006, 0.002)
        with local((-0.077, 0.048, 0.026), RY(0.36)):
            plate(O, -X, 0.143, 0.052, 0.024, black, 0.006, 0.003)
            plate((-0.0124, 0, 0.005), -X, 0.131, 0.035, 0.003, dial, 0.003)
            for j in range(4):
                plate((-0.013, 0.046 - 0.030 * j, -0.017), -X, 0.024, 0.009, 0.005, poly, 0.002)
                for k in range(j + 2):
                    plate(
                        (-0.0156, 0.05 - 0.030 * j - 0.002 * k, -0.017), -X, 0.0012, 0.0022, 0.00028, iron, 0.0003
                    )
            for idx, digit in enumerate(["abcdef", "acdefg", "acdfg"]):
                for seg, (u, vv) in zip(
                    "abcdefg", [(0, 1), (1, 0.5), (1, -0.5), (0, -1), (-1, -0.5), (-1, 0.5), (0, 0)]
                ):
                    w, h = (0.013, 0.0021) if not u else (0.0021, 0.0106)
                    plate(
                        (-0.01416, 0.046 - idx * 0.026 - u * 0.0079, 0.005 + vv * 0.0125),
                        -X,
                        w,
                        h,
                        0.00052,
                        amberlit if seg in digit else boot,
                        0.00096,
                        0.0002,
                        3,
                    )
            for j in range(3):
                plate(
                    (-0.0142, -0.042, 0.013 - j * 0.008), -X, 0.017 - 0.003 * j, 0.002, 0.00061, amberlit, 0.00054
                )
            plate((-0.0148, 0, 0.005), -X, 0.131, 0.035, 0.00062, smoke, 0.003)

keyboard = mat("Backlit legends", "25272a", 0.11, 0.48, em=0.135, tex="Keys")
display = mat("Dispatch LCD", "142536", 0.085, 0.34, 0.14, em=1.15, tex="Dispatch")
touch = mat("Track pad", "343339", 0.18, 0.45)


def link(a, d, z, w, h, m):
    a = V((*a, z))
    d = V((*d, z))
    v = d - a
    box((a + d) * 0.5, (v.length + w * 0.86, w, h), m, w * 0.445, 0.0035, 10, RZ(atan2(v.y, v.x)))


# Isolated, bolted console saddle. Upper link clears the seat cushion.
with part("Terminal · pedestal"):
    with local((0.238, -0.135, 0.344), RZ(-0.149)):
        box((0, -0.002, 0), (0.113, 0.014, 0.102), poly, 0.006, 0.004, 5, frame(X, Y, Z))
        box((0, 0.007, 0), (0.108, 0.009, 0.096), rub, 0.003)
        for i in [-1, 1]:
            for j in [-1, 1]:
                screw((i * 0.045, -0.009, j * 0.039), -Y, 0.0066, iron)
        box((0, -0.023, 0), (0.054, 0.036, 0.062), epoxy, 0.007)
    a = (0.233, -0.176)
    mid = (0.202, -0.293)
    c = (0.091, -0.324)
    link(a, mid, 0.348, 0.046, 0.037, poly)
    for (x, y), z, h in [(a, 0.347, 0.07), (mid, 0.407, 0.161), (c, 0.494, 0.056)]:
        cyl((x, y, z), Z, 0.024, h, epoxy, 0.003)
        for sg in [-1, 1]:
            cyl((x, y, z + sg * (h / 2 - 0.005)), Z, 0.026, 0.007, poly, 0.0017)
            screw((x, y, z + sg * h / 2), Z * sg, 0.011, metal)
        if z == 0.407:
            for z0 in [0.378, 0.429, 0.438]:
                ring((x, y, z0), Z, 0.024, 0.0017, steel)
            screw((x, y - 0.024, 0.407), -Y, 0.009, iron)
    link(mid, c, 0.481, 0.046, 0.027, poly)
    cyl((c[0], c[1], 0.506), Z, 0.047, 0.017, black, 0.002)
    box((0.091, -0.324, 0.513), (0.119, 0.149, 0.011), epoxy, 0.017, 0.002, 7, RZ(-0.198))
# All parts of the terminal share the same yaw. Front edge faces the operator.
with local((0.074, -0.331, 0.553), RZ(-0.198)):
    with part("Terminal · docking tray"):
        box((0, 0, -0.028), (0.252, 0.353, 0.015), black, 0.02, 0.003)
        box((0, 0, -0.023), (0.244, 0.344, 0.011), pad, 0.017, 0.003)
        for sg in [-1, 1]:
            box((-0.004, sg * 0.174, -0.022), (0.215, 0.011, 0.023), poly, 0.004)
            for xx in [-0.06, 0.06]:
                box((xx, sg * 0.177, -0.008), (0.024, 0.009, 0.046), steel, 0.003)
                screw((xx, sg * 0.182, -0.003), Y * sg, 0.0033)
            box((-0.128, sg * 0.042, -0.011), (0.012, 0.017, 0.043), steel, 0.003)
            box((-0.123, sg * 0.042, 0.008), (0.016, 0.017, 0.006), steel, 0.002)
            screw((-0.134, sg * 0.042, 0.001), -X, 0.0029)
        box((-0.005, -0.1775, -0.006), (0.089, 0.012, 0.045), poly, 0.004)
        cyl((-0.005, -0.185, -0.004), -Y, 0.016, 0.009, black, 0.002, 40)
        cyl((-0.005, -0.19, -0.004), -Y, 0.012, 0.003, alloy, 0.0011, 40)
        box((-0.005, -0.1917, -0.004), (0.0021, 0.00051, 0.012), dark, 0.00018)
        cyl((-0.005, -0.192, -0.003), Y, 0.0028, 0.0007, dark, 0.0002)
    with part("Terminal · shockproof base"):
        box((0, 0, -0.007), (0.249, 0.341, 0.031), pad, 0.02, 0.005, 9)
        box((0, 0, 0.009), (0.244, 0.34, 0.009), poly, 0.017, 0.002, 9)
        box((0.032, 0, 0.0135), (0.136, 0.309, 0.004), dark, 0.008, 0.0015, 7)
        for i in [-1, 1]:
            for j in [-1, 1]:
                box((i * 0.108, j * 0.156, -0.005), (0.048, 0.047, 0.051), poly, 0.014, 0.004, 2)
                box((i * 0.109, j * 0.157, -0.004), (0.046, 0.047, 0.047), boot, 0.014, 0.003, 2)
                screw((i * 0.107, j * 0.155, 0.0205), Z, 0.0035, steel)
                screw((i * 0.131, j * 0.151, -0.004), X * i, 0.003, steel)
                screw((i * 0.107, j * 0.178, -0.004), Y * j, 0.003, steel)
            for x in [-0.068, -0.035, 0.025, 0.081]:
                screw((x, i * 0.163, 0.0135), Z, 0.00232, steel)
            box((-0.1253, i * 0.079, -0.006), (0.004, 0.046, 0.017), black, 0.0016)
            box((-0.1275, i * 0.079, -0.006), (0.001, 0.039, 0.01), dark, 0.0004)
            box((-0.1281, i * 0.079, -0.005), (0.001, 0.032, 0.004), pad, 0.00025)
            for j in range(6):
                box((-0.125, i * (0.102 - 0.0024 * j), -0.011), (0.001, 0.0011, 0.011), boot, 0.0003)
            box((-0.112, i * 0.103, 0.013), (0.021, 0.038, 0.004), steel, 0.003, 0.001)
        box((-0.126, 0, -0.007), (0.006, 0.052, 0.02), black, 0.002)
        box((-0.13, 0, -0.004), (0.004, 0.036, 0.011), pad, 0.0018)
        for j in range(3):
            box((-0.116, 0.067 + 0.008 * j, 0.0139), (0.002, 0.005, 0.001), ice if j == 1 else black, 0.0005)
        # Trackpad and split buttons
        box((-0.0725, 0.006, 0.0134), (0.065, 0.101, 0.002), dark, 0.006, 0.0008)
        box((-0.066, 0.006, 0.0142), (0.049, 0.095, 0.002), touch, 0.004, 0.0008)
        for f in [-1, 1]:
            box((-0.0975, 0.006 + f * 0.024, 0.0147), (0.011, 0.046, 0.0031), poly, 0.002, 0.001)
    with part("Terminal · keyboard"):
        # Key caps with full legends, including modifiers and navigation
        rows = [
            [0.92] * 16,
            [1] * 13 + [1.86],
            [1.55] + [1] * 12,
            [1.61] + [1] * 11 + [1.84],
            [2.12] + [1] * 10 + [2.33],
            [1.45, 1.12, 1.23, 5.18, 1.24, 1, 1, 1, 1],
        ]
        key = 0
        for row, units in enumerate(rows):
            step = 0.296 / sum(units)
            x = 0.088 - 0.0224 * row
            y = 0.148
            for j, width in enumerate(units):
                w = width * step - 0.0023
                y -= step * width * 0.5
                dep = 0.0155 if row == 0 else 0.0189
                box((x, y, 0.0177), (dep, w, 0.0065), pad, 0.0025, 0.00175, 3)
                screen(
                    (x, y, 0.02104),
                    -Y,
                    X,
                    w - 0.0035,
                    dep - 0.0035,
                    keyboard,
                    (key % 16 / 16, 1 - (key // 16 + 1) / 5, (key % 16 + 1) / 16, 1 - (key // 16) / 5),
                    0.00155,
                )
                key += 1
                y -= step * width * 0.5
    with part("Terminal · hinge"):
        for i in [-1, 1]:
            cyl((0.115, i * 0.104, 0.022), Y, 0.012, 0.061, epoxy, 0.002)
            cyl((0.115, i * 0.103, 0.022), Y, 0.0125, 0.045, steel, 0.0017)
            ring((0.115, i * 0.092, 0.022), Y, 0.012, 0.00095, black)
        box((0.113, 0, 0.02), (0.02, 0.145, 0.016), black, 0.003)
        box((0.104, 0, 0.024), (0.009, 0.096, 0.009), pad, 0.0023)
    with local((0.115, 0, 0.022), RY(0.179)):
        with part("Terminal · display frame"):
            for p, w, h, t, r, m in [
                ((0.003, 0, 0.117), 0.342, 0.226, 0.022, 0.017, pad),
                ((-0.0065, 0, 0.117), 0.336, 0.221, 0.012, 0.015, poly),
                ((-0.013, 0, 0.118), 0.312, 0.187, 0.003, 0.01, black),
            ]:
                plate(p, -X, w, h, t, m, r, 0.00138, 9)
            plate((0.015, 0, 0.117), X, 0.31, 0.195, 0.006, black, 0.012, 0.0025)
            plate((0.018, 0, 0.117), X, 0.264, 0.157, 0.005, epoxy, 0.009, 0.0015)
            plate((-0.013, 0, 0.224), -X, 0.087, 0.014, 0.004, steel, 0.003, 0.001)
            cyl((-0.016, 0, 0.224), X, 0.004, 0.002, black)
            cyl((-0.017, 0, 0.224), X, 0.0029, 0.001, lens)
            for j in [-1, 1]:
                cyl((-0.016, 0.014 * j, 0.224), X, 0.0009, 0.0012, dark, n=12)
                for z in [0.016, 0.218]:
                    for y in [0.055, 0.129]:
                        screw((-0.0125, j * y, z), -X, 0.00263, steel)
            for j in [-1, 1]:
                for i in [-1, 1]:
                    z = 0.117 + 0.094 * i
                    plate((0.0003, j * 0.156, z), -X, 0.041, 0.052, 0.032, poly, 0.012, 0.003, 2)
                    plate((-0.016, j * 0.164, z), -X, 0.019, 0.043, 0.002, steel, 0.004, 0.0009, 3)
                    for dz in [-0.014, 0.014]:
                        screw((-0.0175, j * 0.163, z + dz), -X, 0.00265, black)
                for z in [0.060, 0.112, 0.175]:
                    screw((-0.0127, j * 0.162, z), -X, 0.00265, steel)
        with part("Terminal · dispatch map"):
            screen((-0.01458, 0, 0.118), -Y, Z, 0.294, 0.1654, display, r=0.004)

flush()
b.context.view_layer.update()
print("Complete", len(C.objects), "objects", sum(len(o.data.vertices) for o in C.objects), "verts", flush=True)
b.ops.object.select_all(action="DESELECT")
for a in b.context.screen.areas:
    if a.type == "VIEW_3D":
        space = a.spaces.active
        space.shading.color_type = "TEXTURE"
        space.overlay.show_overlays = False
        space.region_3d.view_distance = 6.2
        space.region_3d.view_location = (0, 0, 0.73)
        space.region_3d.view_rotation = V((-1, -1, -0.43)).to_track_quat("-Z", "Y")
b.ops.file.pack_all()
for o in C.objects:
    o["collection"] = C.name
b.ops.wm.save_as_mainfile(filepath=str(OUT / "car-police.blend"), compress=True)
for coll in s.collection.children:
    for ob in coll.all_objects:
        ob["collection"] = coll.name
b.ops.export_scene.gltf(
    filepath=str(OUT / "car-police.glb"),
    export_format="GLB",
    export_apply=True,
    export_extras=True,
    export_yup=True,
    export_cameras=False,
    export_lights=False,
    export_image_webp_fallback=True,
    export_materials="EXPORT",
)
