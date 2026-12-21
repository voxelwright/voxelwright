"""Fit the Mod_paymo sensor suite to a civilian Jäger T-Pose master in Blender 4.2.

blender -b car.blend -t 2 --python-exit-code 1 -P paymo.py -- OUT
Writes car-paymo.blend and car-paymo.glb into OUT.
"""

import sys, bpy, bmesh
from pathlib import Path
from math import *
from mathutils import Vector as V
from mathutils.bvhtree import BVHTree
from mathutils.geometry import tessellate_polygon
import numpy as np

if "--" not in sys.argv or len(sys.argv) != sys.argv.index("--") + 2:
    raise SystemExit("Pass an output directory after --")
OUT = Path(sys.argv[-1]).expanduser().resolve()
OUT.mkdir(parents=True, exist_ok=True)
obj = bpy.data.objects
scene = bpy.context.scene
bpy.context.view_layer.update()
assert "Mod_paymo" not in bpy.data.collections
mods = bpy.data.collections.new("Mod_paymo")
scene.collection.children.link(mods)
base = set(obj)
scene.render.engine = "CYCLES"
scene.cycles.samples = 96
scene.cycles.use_denoising = True


def finish(name, rgb, metal, rough, coat=0, spec=0.5):
    m = bpy.data.materials.new("Paymo • " + name)
    m.diffuse_color = (*rgb, 1)
    m.metallic = metal
    m.roughness = rough
    m.use_nodes = True
    ps = m.node_tree.nodes["Principled BSDF"]
    for k, v in [
        ("Base Color", (*rgb, 1)),
        ("Metallic", metal),
        ("Roughness", rough),
        ("Coat Weight", coat),
        ("Coat Roughness", 0.109),
        ("Specular IOR Level", spec),
    ]:
        ps.inputs[k].default_value = v
    return m


silver = bpy.data.materials["Lunar silver • metallic clearcoat"]
ceramic = finish("porcelain pearl", (0.633, 0.649, 0.692), 0.34, 0.218, 0.45)
rubber = finish("graphite seals", (0.006, 0.0064, 0.0073), 0, 0.45, 0, 0.28)
dark = finish("light traps", (0.0016, 0.0019, 0.0024), 0.04, 0.35, 0, 0.14)
body = finish("satin basalt", (0.010, 0.0105, 0.0125), 0.31, 0.35, 0.028)
edge = finish("black nickel", (0.026, 0.03, 0.034), 0.8, 0.23, 0.1)
bright = finish("lathe cut edges", (0.248, 0.271, 0.305), 0.88, 0.19)
piano = finish("carbon black lacquer", (0.002, 0.0024, 0.003), 0.22, 0.17, 0.125, 0.32)
belt = finish("optical black PC", (0.0042, 0.0046, 0.0055), 0.17, 0.215, 0.125, 0.32)
window = finish("infrared grey", (0.0036, 0.0045, 0.006), 0.24, 0.125, 0.11, 0.28)
glass = finish("polished radome", (0.003, 0.0038, 0.0057), 0.16, 0.158, 0.23, 0.31)
black = finish("black oxide", (0.006, 0.0067, 0.008), 0.54, 0.265)
violet = finish("violet AR", (0.036, 0.017, 0.047), 0.53, 0.149, 0.3, 0.32)
jade = finish("green AR", (0.012, 0.041, 0.051), 0.56, 0.122, 0.29, 0.28)
blue = finish("blue AR", (0.008, 0.015, 0.026), 0.54, 0.124, 0.23, 0.24)
pupil = finish("optic core", (0.0018, 0.003, 0.005), 0.46, 0.087, 0.24, 0.32)
navy = finish("indigo vinyl", (0.002, 0.012, 0.051), 0, 0.42, 0, 0.065)
teal = finish("lagoon vinyl", (0.002, 0.165, 0.19), 0, 0.425, 0, 0.095)
Z = V((0, 0, 1))
X = V((1, 0, 0))
Y = V((0, 1, 0))
T = tau


def clamp(x):
    return max(0, min(1, x))


def smooth(t):
    t = clamp(t)
    return (3 - 2 * t) * t * t


def mix(a, b, t):
    return a + (b - a) * t


def sweep(n):
    return [T * i / n for i in range(n)]


def frame(axis):
    w = V(axis).normalized()
    u = Z.cross(w).normalized() if abs(w.z) < 0.9999 else X
    return u, w.cross(u).normalized(), w


class Part:
    def __init__(self):
        self.v = []
        self.f = []
        self.m = []

    def row(self, points):
        i = len(self.v)
        self.v.extend(points)
        return list(range(i, len(self.v)))

    def face(self, f, mat):
        self.f.append(f)
        self.m.append(mat)

    def join(self, A, B, mat, loop=True):
        assert len(A) == len(B)
        for j in range(len(A) - (0 if loop else 1)):
            k = (j + 1) % len(A)
            self.face([A[j], A[k], B[k], B[j]], mat(j) if callable(mat) else mat)

    def loft(self, rows, close=False):
        rr = [self.row(pts) for pts, m in rows]
        for i in range(1, len(rr)):
            self.join(rr[i - 1], rr[i], rows[i][1])
        if close:
            self.join(rr[-1], rr[0], rows[0][1])
        else:
            self.face(rr[0][::-1], rows[0][1])
            self.face(rr[-1], rows[-1][1])

    def spin(self, p, w, pr, n=80, closed=False, scale=1):
        p = V(p)
        u, v, w = frame(w)
        ring = [scale * (u * cos(t) + v * sin(t)) for t in sweep(n)]
        self.loft([([p + w * (scale * h) + r * d for d in ring], m) for r, h, m in pr], closed)

    def build(self, name, origin=(0, 0, 0), parent=None, normals=True):
        mesh = bpy.data.meshes.new("Paymo." + name)
        origin = V(origin)
        mesh.from_pydata([V(v) - origin for v in self.v], [], self.f)
        mats = list(dict.fromkeys(self.m))
        for m in mats:
            mesh.materials.append(m)
        mesh.polygons.foreach_set("material_index", np.array([mats.index(m) for m in self.m], dtype=np.int32))
        if normals:
            bm = bmesh.new()
            bm.from_mesh(mesh)
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
            bm.to_mesh(mesh)
            bm.free()
        mesh.update()
        mesh.polygons.foreach_set("use_smooth", np.ones(len(mesh.polygons), dtype=bool))
        assert not mesh.validate(verbose=True), name
        o = obj.new(mesh.name, mesh)
        mods.objects.link(o)
        o.parent = parent
        o.location = origin
        return o


def bvh(*names):
    vs = []
    fs = []
    for name in names:
        o = obj[name]
        j = len(vs)
        vs.extend([o.matrix_world @ v.co for v in o.data.vertices])
        fs.extend([tuple(a + j for a in p.vertices) for p in o.data.polygons])
    return BVHTree.FromPolygons(vs, fs)


def sample(tree, p, d):
    loc, n, i, dist = tree.ray_cast(p, d)
    assert loc is not None, (p, d)
    return loc


def camera(q, p, axis, r, n=80):
    # Barrel, turned front lip, deeply stepped baffle and convex multicoated objective.
    pr = [
        (0.945, -0.33, dark),
        (0.995, -0.265, rubber),
        (1, -0.095, rubber),
        (0.994, -0.05, black),
        (0.973, -0.012, edge),
        (0.948, 0.001, edge),
        (0.919, 0.01, edge),
        (0.89, 0.009, edge),
        (0.873, 0.005, edge),
        (0.844, -0.027, black),
        (0.815, -0.07, black),
        (0.804, -0.118, dark),
        (0.77, -0.126, dark),
        (0.766, -0.115, black),
        (0.754, -0.107, edge),
        (0.742, -0.112, black),
        (0.734, -0.133, black),
        (0.687, -0.137, dark),
        (0.677, -0.119, black),
        (0.661, -0.113, edge),
        (0.65, -0.119, black),
        (0.642, -0.145, dark),
        (0.583, -0.149, dark),
        (0.572, -0.12, black),
        (0.56, -0.113, edge),
        (0.534, -0.116, black),
        (0.512, -0.134, black),
        (0.495, -0.144, dark),
        (0.48, -0.132, blue),
        (0.446, -0.102, violet),
        (0.39, -0.061, blue),
        (0.334, -0.031, jade),
        (0.294, -0.014, blue),
        (0.26, -0.002, blue),
        (0.237, 0.005, pupil),
        (0.18, 0.018, pupil),
        (0.105, 0.027, pupil),
        (0.05, 0.03, pupil),
    ]
    q.spin(p, axis, pr, n, False, r)


# Optical carrier plan, G1 Bezier sections measured about the roof centre line.
def curve(a, b, c, d, t):
    v = 1 - t
    return a * (v**3) + b * (3 * t * v * v) + c * (3 * t * t * v) + d * (t**3)


def plan(t):
    t = t % T
    s = 1 if t <= pi else -1
    u = min(t, T - t) / pi
    if u < 0.416:
        t = u / 0.416
        x = curve(0.208, 0.208, 0.005, -0.259, t)
        y = curve(0, 0.181, 0.321, 0.321, t)
    elif u < 0.825:
        t = (u - 0.416) / 0.409
        x = curve(-0.259, -0.496, -0.787, -0.947, t)
        y = curve(0.321, 0.321, 0.238, 0.148, t)
    else:
        t = (u - 0.825) / 0.175
        x = curve(-0.947, -1.021, -1.032, -1.032, t)
        y = curve(0.148, 0.1064, 0.077, 0, t)
    return V((x, s * y, 0))


roof = bvh("Glass.Panorama")
hub = V((-0.273, 0, 0))


def roofoff(v):
    return sample(roof, (v.x, v.y, 2), -Z).z


def datum(x):
    # Modest longitudinal camber on the camera extrusion.
    return 1.636 - 0.044 * (x + 0.38) ** 2


def edgepoint(v, d):
    return v + (v - hub).normalized() * d


def roof_module():
    ang = sweep(256)
    planar = [plan(t) for t in ang]
    q = Part()
    rows = []
    for offset, h, mode, m in [
        (-0.032, -0.0021, 0, rubber),
        (-0.017, -0.0018, 0, rubber),
        (-0.009, -0.0008, 0, rubber),
        (-0.005, 0.0011, 0, rubber),
        (-0.003, 0.0033, 0, rubber),
        (-0.003, 0.0042, 0, rubber),
        (-0.006, 0.005, 0, dark),
        (-0.006, -0.064, 1, dark),
        (-0.004, -0.063, 1, piano),
        (-0.002, -0.0622, 1, edge),
        (-0.001, -0.0612, 1, piano),
        (-0.001, -0.060, 1, piano),
        (-0.002, -0.059, 1, piano),
        (-0.004, -0.0587, 1, dark),
        (-0.004, -0.0565, 1, dark),
        (-0.002, -0.0558, 1, black),
        (-0.001, -0.054, 1, edge),
        (-0.001, -0.053, 1, belt),
        (-0.0011, -0.048, 1, belt),
        (-0.005, -0.009, 1, belt),
        (-0.0057, -0.0053, 1, belt),
        (-0.0065, -0.0036, 1, belt),
        (-0.008, -0.0028, 1, edge),
        (-0.009, -0.0025, 1, dark),
        (-0.009, -0.0015, 1, dark),
        (-0.0093, -0.0008, 1, bright),
        (-0.010, 0, 1, bright),
    ]:
        pts = []
        for pt in planar:
            b = edgepoint(pt, offset)
            z = roofoff(b) + h if not mode else datum(b.x) + h - 0.006 * clamp((-h - 0.009) / 0.039)
            pts.append(b + Z * z)
        rows.append((pts, m))
    # Close the shell below the trim, keeping the roof contact patch concave.
    inner = []
    for i in range(1, 24):
        pts = []
        for pt in planar:
            b = mix(hub, edgepoint(pt, -0.032), i / 24)
            pts.append(b + Z * (roofoff(b) - 0.0021))
        inner.append((pts, rubber))
    q.loft(inner + rows)
    q.build("01.Optical belt and roof boot", (-0.399, 0, 1.57))
    q = Part()
    rows = []
    for r, h, m in [
        (1, -0.001, black),
        (1, 0.0001, ceramic),
        (0.9995, 0.00135, ceramic),
        (0.9984, 0.0025, ceramic),
    ] + [(cos(i * pi / 2 / 70), None, ceramic) for i in range(3, 70)]:
        pts = []
        for pt in planar:
            b = mix(hub, edgepoint(pt, -0.010), r)
            z = datum(b.x) + (h if h != None else (0.123 * (1 - r**2.45) ** 0.586))
            pts.append(b + Z * z)
        rows.append((pts, m))
    q.loft(rows)
    o = q.build("02.Pearl canopy", (-0.385, 0, 1.675))
    bpy.context.view_layer.update()
    hull = bvh(o.name)
    # Lidar window and spindle.
    p = V((-0.259, 0, 1.759))
    q = Part()
    profile = [
        (105, -18, rubber),
        (120, -14, rubber),
        (122, -11, rubber),
        (122, -3, rubber),
        (121.5, -2, rubber),
        (120, -1, dark),
        (119.5, 0.3, black),
        (119.3, 1, body),
        (118.1, 16, body),
        (117.8, 17.1, body),
        (117.1, 18, edge),
        (116, 18.4, body),
        (111, 18.7, body),
        (105, 18.7, body),
        (104, 18.5, edge),
        (103, 18, black),
        (102.4, 17, dark),
        (101.6, 16.5, dark),
        (101, 18, black),
        (100.3, 19, piano),
        (100, 22, piano),
        (100.4, 24, black),
        (101.5, 25, black),
        (102.2, 26, edge),
        (102.2, 27, edge),
        (102.1, 27.6, bright),
        (101.9, 28.2, black),
        (101.6, 29, window),
        (101.3, 33, window),
        (100.85, 76, window),
        (100.6, 78, window),
        (100.2, 78.6, black),
        (100.4, 79.5, dark),
        (101, 80, black),
        (101.55, 80.7, edge),
        (101.65, 82, body),
        (101.4, 94, body),
        (101.1, 96, body),
        (100, 97.3, body),
        (98.4, 98, edge),
        (96, 98.4, body),
        (94, 98.5, body),
        (93.5, 98.25, black),
        (93, 98.25, black),
        (92, 98.6, body),
        (85, 98.8, body),
        (60, 99.15, body),
        (27, 99.4, body),
        (7, 99.46, body),
    ]
    q.spin(p, Z, profile, 160, False, 0.001)
    q.build("03.Rotary lidar", p)
    # Symmetric forward / aft arcs, two side pairs.
    for name, pos in [
        ("Fore", [0, 0.129, -0.129, 0.241, -0.241]),
        ("Aft", [1, 0.864, -0.864]),
        ("Port", [0.435, 0.708]),
        ("Starboard", [-0.435, -0.708]),
    ]:
        q = Part()
        for t in pos:
            t *= pi
            center = edgepoint(plan(t), -0.0031)
            tangent = (plan(t + 0.0001) - plan(t - 0.0001)).normalized()
            axis = (tangent.cross(Z) + Z * 0.072).normalized()
            r = 0.0266 if name in ("Fore", "Aft") else 0.0212
            camera(q, center + Z * (datum(center.x) - 0.0327) + axis * 0.0041, axis, r)
        q.build("04." + name + " cameras", (-0.4, 0, 1.59))
    return hull


hull = roof_module()


# The four vinyl transfers are geometry so the complete export can be rendered
# without external fonts or decals. Draw outlines in a common cap-height grid.
def artwork():
    def bez(points):
        pts = []
        for j in range(0, len(points) - 1, 3):
            for k in range(12):
                pts.append(tuple(curve(*p, k / 12) for p in zip(*points[j : j + 4])))
        return pts + [points[-1]]

    # Two interlocked waves and the two short angled terminals.
    # One solid outline per ribbon, with clean radiused joins at the lobes.
    path = bez(
        [
            (0, -0.035),
            (0.335, -0.035),
            (0.322, 0.227),
            (0.538, 0.227),
            (0.71, 0.227),
            (0.765, 0.037),
            (1.02, 0.037),
            (1.38, 0.037),
            (1.468, 0.34),
            (1.555, 0.532),
            (1.67, 0.812),
            (1.838, 0.81),
            (2.002, 0.665),
            (2.303, 0.405),
            (2.259, 0.764),
            (2.534, 0.764),
        ]
    )
    path += bez(
        [
            (2.568, 1.024),
            (2.287, 1.024),
            (2.266, 0.80),
            (2.165, 0.883),
            (1.855, 1.132),
            (1.494, 1.03),
            (1.321, 0.637),
            (1.225, 0.425),
            (1.19, 0.297),
            (1.026, 0.297),
            (0.86, 0.297),
            (0.793, 0.49),
            (0.543, 0.49),
            (0.248, 0.49),
            (0.274, 0.225),
            (0.041, 0.225),
        ]
    )
    other = bez(
        [
            (0.36, 0.575),
            (0.465, 1.04),
            (0.931, 1.229),
            (1.338, 0.721),
            (1.607, 0.391),
            (1.89, 0.004),
            (2.135, 0.518),
        ]
    )
    other += bez(
        [
            (2.389, 0.469),
            (2.267, -0.023),
            (1.811, -0.148),
            (1.394, 0.291),
            (1.019, 0.687),
            (0.798, 1.014),
            (0.614, 0.524),
        ]
    )
    yield (
        teal,
        [
            path[:31]
            + [(1.42477, 0.262205)]
            + other[36:14:-1]
            + [(1.534695, 0.48563)]
            + path[36:85]
            + [(1.353885, 0.70144)]
            + other[12::-1]
            + other[:38:-1]
            + [(1.23957, 0.457275)]
            + path[89:]
        ],
    )

    def letter(x, *loops):
        return navy, [[(3.12 + a + x, b) for a, b in l] for l in loops]

    def bowl(x, y, w, h):
        return [(x + w * sin(i * pi / 24), y + h * cos(i * pi / 24)) for i in range(25)]

    yield letter(
        0,
        [(0, 0), (0, 1)] + bowl(0.437, 0.655, 0.365, 0.345) + [(0.224, 0.31), (0.224, 0)],
        [(0.224, 0.8)] + bowl(0.423, 0.655, 0.154, 0.145) + [(0.224, 0.51)],
    )
    yield letter(
        0.793,
        [(0, 0), (0.421, 1.007), (0.63, 1.007), (1.052, 0), (0.815, 0), (0.73, 0.218), (0.317, 0.218), (0.234, 0)],
        [(0.393, 0.414), (0.525, 0.744), (0.656, 0.414)],
    )
    yield letter(
        1.663,
        [
            (0, 1),
            (0.26, 1),
            (0.51, 0.602),
            (0.77, 1),
            (1.02, 1),
            (0.621, 0.396),
            (0.621, 0),
            (0.397, 0),
            (0.397, 0.397),
        ],
    )
    yield letter(
        2.754,
        [
            (0, 0),
            (0, 1),
            (0.239, 1),
            (0.522, 0.553),
            (0.8, 1),
            (1.04, 1),
            (1.04, 0),
            (0.82, 0),
            (0.82, 0.649),
            (0.525, 0.212),
            (0.516, 0.212),
            (0.221, 0.646),
            (0.221, 0),
        ],
    )

    def circle(r, h):
        return [(0.53 + r * cos(t), 0.5 + h * sin(t)) for t in sweep(52)]

    yield letter(3.932, circle(0.528, 0.518), circle(0.299, 0.311))


def decal(which, sign, side, tree):
    q = Part()
    # Subdivide in artwork space before projecting onto the curved substrates.
    door = which == "Door"
    size = 0.050 if door else 0.045
    cx = 0.595 if door else -0.457
    cz = 0.552 if door else 1.677

    def warp(x, y):
        x = cx - sign * (x - 4.056) * size
        z = cz + size * (y - 0.5) * (1 if door else 0.818)
        if not door:
            z -= 0.044 * (x + 0.38) ** 2
        return sample(tree, (x, sign * 1.2, z), -sign * Y) + sign * Y * 0.00042

    for m, loops in artwork():
        ll = [[V((x, y, 0)) for x, y in l] for l in loops]
        verts = [p for l in ll for p in l]
        tri = tessellate_polygon(ll)
        cache = {}

        def vertex(v):
            k = (round(v.x, 5), round(v.y, 5))
            if k not in cache:
                cache[k] = q.row([warp(*k)])[0]
            return cache[k]

        def piece(a, b, c):
            if (b - a).cross(c - a).z < 0:
                b, c = c, b
            f = [vertex(i) for i in (a, b, c)]
            if len(set(f)) == 3:
                q.face(f, m)

        # Split longest edges. Equal length criterion shared by neighbours.
        def draw(a, b, c):
            d1 = (b - a).length
            d2 = (c - a).length
            d3 = (c - b).length
            if max(d1, d2, d3) < (0.225 if door else 0.107):
                piece(a, b, c)
                return
            if d1 >= max(d2, d3):
                p, r, t = a, b, c
            elif d2 >= d3:
                p, r, t = a, c, b
            else:
                p, r, t = b, c, a
            u = (p + r) * 0.5
            draw(p, u, t)
            draw(r, u, t)

        for a, b, c in tri:
            draw(verts[a], verts[b], verts[c])
    par = obj["Door_F" + side] if door else None
    if par:
        inv = par.matrix_world.inverted()
        q.v = [inv @ v for v in q.v]
    q.build("05." + which + " sign " + side, sum(q.v, V()) / len(q.v), par, False)


for side, sign in [("L", 1), ("R", -1)]:
    decal("Door", sign, side, bvh("Door_F" + side + ".Skin"))
    decal("Canopy", sign, side, hull)

# Front cowl turrets. Seal each skirt to the bonnet, retaining wiper clearance.
bonnet = bvh("Body.Bonnet")


def turrets(s, side):
    p = V((1.282, s * 0.739, 0))
    p.z = sample(bonnet, p + Z * 2, -Z).z
    q = Part()
    rows = []
    for r, h, f, m in [
        (45, -4, 0, rubber),
        (60, -2, 0, rubber),
        (62, -0.4, 0, rubber),
        (62.5, 0.8, 0, rubber),
        (62.2, 2, 0, rubber),
        (61, 3, 0, black),
        (60, 4, 0.15, body),
        (59, 5, 0.27, body),
        (58, 6, 0.48, body),
        (56, 7, 0.6, body),
        (54, 8, 0.7, body),
        (51, 8.6, 0.8, body),
        (50, 8.4, 0.85, black),
        (49, 8, 0.93, dark),
        (48, 8.7, 0.95, piano),
        (46, 10, 1, piano),
        (39, 13.5, 1, piano),
        (31, 17.5, 1, piano),
        (25, 21, 1, piano),
        (21, 27, 1, piano),
    ]:
        ring = []
        for a in sweep(96):
            b = p + V((cos(a) * r * 0.00104, sin(a) * r * 0.001, 0))
            level = sample(bonnet, b + Z, -Z).z
            b.z = mix(level, p.z, f) + h * 0.001
            ring.append(b)
        rows.append((ring, m))
    q.loft(rows)
    axis = V((1, s * 0.223, -0.024)).normalized()
    u, v, w = frame(axis)
    center = p + Z * 0.065
    # Half-shell with eyebrow relief. Each ring follows the optical axis.
    rows = []
    for a, r in [
        (-56, 3),
        (-55.7, 8),
        (-54, 17),
        (-52, 23),
        (-48, 31),
        (-43, 38),
        (-37, 44),
        (-30, 49),
        (-22, 52.5),
        (-14, 54.5),
        (-5, 55.4),
        (4, 55.4),
        (12, 54.6),
        (20, 53.2),
        (27, 51.2),
        (33, 48.7),
        (38, 46),
        (42, 43.1),
        (45, 40.6),
        (47, 38.8),
        (48, 37.6),
        (48.5, 36.5),
        (48.3, 35.6),
        (47.6, 35),
        (46, 34),
        (41, 33.2),
        (38, 32.8),
        (36, 31),
    ]:
        pts = []
        for t in sweep(96):
            # Lift the centre of curvature behind the lens.
            h = sin(t)
            rv = cos(t)
            curvefactor = (abs(rv) ** 2.22 + abs(h) ** 2.22) ** (-1 / 2.22)
            b = (a * w + r * curvefactor * (rv * u + v * h) + v * (4 * smooth((44 - a) / 53))) * 0.001
            pts.append(center + b)
        rows.append((pts, body if a < 47 else black))
    q.loft(rows)
    # Silver visor with a moulded edge, fine dark joint between upper and lower.
    rows = []
    for a, r, material in [
        (-58, 3, ceramic),
        (-57.65, 8, ceramic),
        (-55.8, 17, ceramic),
        (-53.7, 23, ceramic),
        (-49.7, 31.8, ceramic),
        (-44.5, 39, ceramic),
        (-38, 45.3, ceramic),
        (-30.5, 50.8, ceramic),
        (-22.5, 54.3, ceramic),
        (-14, 56.4, ceramic),
        (-5, 57.4, ceramic),
        (4, 57.4, ceramic),
        (12, 56.6, ceramic),
        (20, 55.25, ceramic),
        (27, 53.35, ceramic),
        (33, 50.9, ceramic),
        (38, 48.25, ceramic),
        (42, 45.7, ceramic),
        (45, 43.6, ceramic),
        (47, 42.0, ceramic),
        (48.3, 40.7, ceramic),
        (49.1, 39.7, ceramic),
        (49.6, 38.6, ceramic),
        (49.7, 37.7, ceramic),
        (49.4, 37.1, ceramic),
        (48.8, 36.6, edge),
        (47, 36.2, black),
    ]:
        pts = []
        limit = -0.20 + 0.136 * smooth((a - 17) / 31)
        arc = [(limit, 0.96), (limit, 0.983), (limit + 0.003, 0.992), (limit + 0.012, 0.998)]
        arc += [(mix(limit + 0.032, pi - limit - 0.032, j / 48), 1) for j in range(49)]
        arc += [(pi - t, rho) for t, rho in arc[:4][::-1]]
        arc += [(mix(pi - limit, limit, j / 42), 0.931) for j in range(43)]
        for t, rho in arc:
            h = sin(t)
            rv = cos(t)
            cf = (abs(rv) ** 2.22 + abs(h) ** 2.22) ** (-1 / 2.22)
            cf *= 1 + 0.077 * smooth((a - 20) / 29) * abs(h) ** 1.35
            b = (a * w + r * rho * cf * (rv * u + v * h) + v * (4 * smooth((44 - a) / 53))) * 0.001
            pts.append(center + b)
        rows.append((pts, lambda j, m=material: m if 1 <= j <= 53 else black))
    rows[0] = (rows[0][0], ceramic)
    rows[-1] = (rows[-1][0], black)
    q.loft(rows)
    camera(q, center + axis * 0.0487, axis, 0.0348, 104)
    q.build("06.Cowl eye " + side, p)


for s, side in [(1, "L"), (-1, "R")]:
    turrets(s, side)


def backlight():
    q = Part()
    p = V((-1.794, 0, 1.332))
    axis = V((-1, 0, -0.068)).normalized()
    # Flattened underwing saddle transitions into the circular rear camera.
    rows = []
    for h, rx, ry, dx, m in [
        (-30, 5, 6, 0, black),
        (-29, 12, 11, 0, black),
        (-26, 17, 17, 0, black),
        (-21, 20, 22, 0, black),
        (-15, 22, 27, 0, black),
        (-8, 23, 29, 0, black),
        (0, 23, 30, 0, black),
        (9, 23, 30.8, 0.4, black),
        (17, 23.5, 31.5, 0.9, black),
        (24, 24, 32.8, 1.4, black),
        (28, 24.6, 34, 2, black),
        (31, 25.5, 35.5, 2.5, black),
        (33, 26, 36, 3, body),
        (35, 26.4, 36.3, 3.4, rubber),
        (40, 26, 36, 3.5, rubber),
        (43, 24, 33, 3.5, rubber),
    ]:
        pts = []
        for t in sweep(72):
            a = (cos(t) ** 4 + sin(t) ** 4) ** -0.25
            pts.append(p + V((dx + rx * cos(t) * a, ry * sin(t) * a, h)) * 0.001)
        rows.append((pts, m))
    q.loft(rows)
    camera(q, p + axis * 0.026, axis, 0.0275, 96)
    q.build("07.Underwing camera", p)


backlight()


# Corner pods use moulded transition boots and convex smoked cover lenses.
def radar(front, s, side):
    q = Part()
    if front:
        p = V((2.055, 0.884 * s, 0.532))
        normal = V((0.474, 0.88 * s, -0.053)).normalized()
        tree = bvh("Body.Nose", "Body.Wing_F" + side)
        width, height = 0.123, 0.111
    else:
        p = V((-2.168, 0.817 * s, 0.537))
        normal = V((-0.735, 0.678 * s, -0.082)).normalized()
        tree = bvh("Rear apron • rolled corner recesses")
        width, height = 0.130, 0.125
    u, v, w = frame(normal)
    p = sample(tree, p + 0.25 * w, -w)
    if not front:
        p += w * 0.005

    def ring(scale, z, surface_mix, n=4.18):
        out = []
        for t in sweep(144):
            factor = (abs(cos(t)) ** n + abs(sin(t)) ** n) ** (-1 / n)
            pos = p + (cos(t) * width * u + sin(t) * height * v) * (0.5 * scale * factor)
            if not front:
                pos += 0.0125 * (1 - surface_mix) ** 1.6 * (-v + 0.94 * s * -u) * max(0, -sin(t)) ** 3
            base = sample(tree, pos + 0.18 * w, -w)
            if not front:
                # Carry the skirt across the deep rolled return, away from the optical face.
                dist = (base - pos).dot(w)
                back = mix(dist, max(dist, -0.036), smooth((z + 6) / 6))
                if z > 0:
                    back = max(back, -0.040 + min(1, z / 7) * 0.025)
                base = pos + w * back
            out.append(mix(base, pos, surface_mix) + z * 0.001 * w)
        return out

    rows = []
    for r, h, a, m in [
        (1, -6, 0, rubber),
        (1.012, -1.4, 0, rubber),
        (1.012, 0.25, 0, rubber),
        (1.006, 0.6, 0, rubber),
        (1.001, 0.9, 0, silver),
        (0.995, 1.3, 0.04, silver),
        (0.98, 2.55, 0.19, silver),
        (0.956, 5, 0.48, silver),
        (0.936, 8.2, 0.78, silver),
        (0.918, 10.2, 0.95, silver),
        (0.897, 11.7, 1, silver),
        (0.88, 12, 1, silver),
        (0.864, 12, 1, silver),
        (0.852, 11.6, 1, silver),
        (0.84, 10.4, 1, silver),
        (0.829, 9, 1, black),
        (0.811, 8.8, 1, dark),
        (0.801, 9.4, 1, dark),
        (0.79, 10, 1, black),
        (0.789, 13.5, 1, black),
        (0.782, 16, 1, piano),
        (0.765, 17.3, 1, piano),
        (0.749, 17.85, 1, edge),
        (0.733, 17.9, 1, piano),
        (0.714, 17.4, 1, dark),
        (0.70, 17.2, 1, dark),
        (0.692, 18, 1, glass),
        (0.684, 19.6, 1, glass),
        (0.66, 21.3, 1, glass),
        (0.613, 22.7, 1, glass),
        (0.54, 23.5, 1, glass),
        (0.43, 24.0, 1, glass),
        (0.32, 24.38, 1, glass),
        (0.225, 24.62, 1, glass),
        (0.11, 24.76, 1, glass),
        (0.035, 24.81, 1, glass),
    ]:
        rows.append((ring(r, h, a), m))
    q.loft(rows)
    if not front:
        q.spin(
            p + w * 0.0248,
            w,
            [
                (0.0037, -0.0004, black),
                (0.0037, 0.00004, black),
                (0.0033, 0.00014, black),
                (0.003, 0.00013, dark),
                (0.0024, 0.00006, window),
                (0.0013, 0.0002, blue),
                (0.0006, 0.00027, pupil),
            ],
            40,
        )
    q.build("08.Corner scanner " + ("F" if front else "R") + side, p)


for s, side in [(1, "L"), (-1, "R")]:
    for front in (True, False):
        radar(front, s, side)


# Clipped in front shutter. Loft from the measured trim return to the shoulder
# of the original badge, which remains in its factory mounting.
def shutter():
    q = Part()
    trim = obj["Fascia • rolled bright surround"].data.vertices
    outline = [V((0, v.co.y, v.co.z)) for v in trim[5632:5888]]
    mid = V((0, 0, 0.623))

    def point(v, off=0):
        y, z = v.y, v.z
        return V((2.3007 - 0.119 * y * y - 0.415 * (z - 0.61) ** 2 - 0.033 * (z - 0.61) + off, y, z))

    def outer(offset, thick):
        ring = []
        for i, v in enumerate(outline):
            tangent = outline[(i + 1) % 256] - outline[i - 1]
            n = tangent.cross(X).normalized()
            ring.append(point(v + n * offset, thick))
        return ring

    def inner(r, thick):
        return [point(mid + (v - mid).normalized() * r, thick) for v in outline]

    rows = []
    for o, d, m in [
        (0.0017, -0.009, rubber),
        (0.0013, -0.005, rubber),
        (0.0006, -0.004, rubber),
        (-0.0006, -0.0032, black),
        (-0.0012, -0.0032, dark),
        (-0.00165, -0.0032, silver),
        (-0.00215, -0.0019, silver),
        (-0.003, -0.00092, silver),
        (-0.004, -0.00035, silver),
        (-0.0054, -0.00008, silver),
        (-0.007, 0, silver),
    ]:
        rows.append((outer(o, d), m))
    ed = outer(-0.007, 0)
    ho = inner(0.059, 0)
    for i in range(1, 39):
        rows.append(([point(mix(a, b, i / 38)) for a, b in zip(ed, ho)], silver))
    for r, d, m in [
        (0.056, 0, silver),
        (0.055, -0.0002, silver),
        (0.0542, -0.0008, silver),
        (0.0537, -0.0016, silver),
        (0.05345, -0.0028, silver),
        (0.053, -0.0032, rubber),
        (0.05245, -0.0029, rubber),
        (0.05225, -0.001, black),
        (0.05175, -0.001, black),
        (0.05175, -0.0067, dark),
    ]:
        rows.append((inner(r, d), m))
    q.loft(rows, True)
    q.build("09.Intake shutter", (2.298, 0, 0.623))


shutter()


def rear_infiller():
    q = Part()
    # Use all four edges of the stock plate surround as the boundary conditions.
    va = obj["Body.Valance"].data.vertices

    def at(i):
        return va[i].co.copy()

    lower = [at(i) for i in range(750, 791)]
    upper = [at(i) for i in range(854, 813, -1)]
    edgeR = [at(i) for i in range(790, 815)]

    def lookup(v, t):
        t = (len(v) - 1) * clamp(t)
        j = min(int(t), len(v) - 2)
        return mix(v[j], v[j + 1], t - j)

    def panel(u, t):
        b = lookup(lower, u)
        c = lookup(upper, u)
        e = lookup(edgeR, t)
        v = mix(b, c, t)
        v.x += e.x - mix(lower[-1].x, upper[-1].x, t) - 0.00075
        v.y += (2 * u - 1) * (e.y - mix(lower[-1].y, upper[-1].y, t))
        v.z = e.z
        v.x += 0.0023 * (sin(t * pi) ** 2) * sin(u * pi) ** 4
        return v

    def ring(a, b, offset):
        uv = (
            [(i / 80, 0) for i in range(80)]
            + [(1, i / 48) for i in range(48)]
            + [(1 - i / 80, 1) for i in range(80)]
            + [(0, 1 - i / 48) for i in range(48)]
        )
        return [panel(a + (1 - 2 * a) * u, b + (1 - 2 * b) * t) + V((offset, 0, 0)) for u, t in uv]

    rows = []
    for a, b, offset, m in [
        (0.001, 0.002, 0.011, rubber),
        (0.0001, 0.0005, 0.007, rubber),
        (0.00025, 0.0005, 0.0026, rubber),
        (0.0008, 0.002, 0.0013, silver),
        (0.0014, 0.004, 0.00054, silver),
        (0.0024, 0.007, 0.00015, silver),
        (0.0038, 0.012, 0, silver),
    ]:
        rows.append((ring(a, b, offset), m))
    for i in range(1, 29):
        rows.append((ring(mix(0.0038, 0.5, i / 29), mix(0.012, 0.5, i / 29), 0), silver))
    q.loft(rows)
    q.build("10.Apron infill", (-2.33, 0, 0.56))


rear_infiller()

# Wheel-mounted fairings. All four retain the factory hub medallions and lug
# bolts through open, counterbored wells. Coordinates are in the roll frame.
fan = finish("jet graphite", (0.0315, 0.0318, 0.0335), 0.57, 0.303, 0.08)
fanS = finish("smoke graphite", (0.020, 0.0205, 0.022), 0.54, 0.303, 0.06)
flute = finish("graphite flute", (0.011, 0.011, 0.012), 0.47, 0.255, 0.12)
bead = finish("spun aluminium", (0.46, 0.457, 0.45), 0.9, 0.188, 0.12)


def fanblade():
    q = Part()
    # Front face of the underlying casting sampled radially (millimetres).
    stations = [
        (26, 78.25),
        (30, 78.65),
        (36, 79.7),
        (43, 81.6),
        (53, 83.1),
        (61, 84.0),
        (69, 85.5),
        (80, 88.2),
        (91, 92.3),
        (103, 97.4),
        (115, 103.4),
        (128, 108.8),
        (141, 112.5),
        (155, 115.6),
        (174, 118.15),
        (193, 119.32),
        (212, 119.6),
        (228, 119.5),
        (247, 118.75),
        (264, 117.84),
        (272, 117.33),
    ]

    def depth(r):
        for k, (x, y) in enumerate(stations[1:]):
            if r <= x:
                a, b = stations[k]
                c, d = stations[max(0, k - 1)]
                e, f = stations[min(k + 2, len(stations) - 1)]
                return curve(
                    b,
                    b + (x - a) * (y - d) / (x - c) / 3,
                    y - (x - a) * (f - b) / (e - a) / 3,
                    y,
                    (r - a) / (x - a),
                )
        return stations[-1][1]

    def polar(r, t, z):
        return V((r * sin(t), z, r * cos(t))) * 0.001

    def seam(r):
        a = clamp((r - 65) / 198)
        return pi * 0.2 - 0.119 - 0.66 * a + 0.123 * a * a + 0.112 * sin(a * pi)

    # Blade sections have a narrow running edge, a deep return, and a blade
    # face whose crown dies away at both ends.
    pitch = T / 5
    sections = [
        (0, 0.016, dark),
        (0.003, 0.005, dark),
        (0.007, 0.018, flute),
        (0.012, 0.061, flute),
        (0.021, 0.32, flute),
        (0.026, 0.56, flute),
        (0.031, 0.795, edge),
        (0.034, 0.928, edge),
        (0.037, 0.99, bright),
        (0.041, 1, bright),
        (0.046, 0.998, edge),
        (0.055, 0.994, fan),
    ]
    sections += [(mix(0.065, 0.748, i / 25), 1.005 - 0.44 * (i / 25) ** 1.21, fan) for i in range(26)]
    sections += [
        (0.770, 0.54, fan),
        (0.787, 0.51, fan),
        (0.8, 0.478, fan),
        (0.81, 0.441, fan),
        (0.826, 0.38, fan),
        (0.85, 0.297, fan),
        (0.88, 0.215, fanS),
        (0.914, 0.143, fanS),
        (0.945, 0.089, flute),
        (0.973, 0.048, flute),
        (0.986, 0.03, flute),
        (0.995, 0.02, flute),
    ]
    N = len(sections)

    def field(r, back=0, flat=False):
        f = smooth((r - 62) / 41) * (0.635 + 0.365 * smooth((r - 100) / 82)) * (1 - 0.42 * smooth((r - 230) / 34))
        return [
            polar(r, pitch * (j + t) + seam(r), depth(r) + back + (0 if flat else a * 12.3 * f))
            for j in range(5)
            for t, a, m in sections
        ]

    def material(k):
        return sections[(k + 1) % N][2]

    rows = [
        (field(69, -2, True), black),
        (field(69, -1.25, True), black),
        (field(69.25, -0.62), edge),
        (field(69.9, -0.19), fanS),
        (field(70.6), fanS),
    ]
    for r in [71, 72] + list(range(74, 261, 3)) + [261, 262, 262.7]:
        rows.append((field(r), material))
    for r, d, m in [(263, -0.18, edge), (263.35, -0.54, edge), (263.45, -1.5, black), (263.43, -3, black)]:
        rows.append((field(r, d), m))
    for r in [263.43, 261, 250, 235, 218, 200, 180, 165, 150, 135, 120, 105, 90, 80, 72, 69.8]:
        rows.append((field(r, -2.1, True), black))
    q.loft(rows, True)
    # Turned retaining lip and the narrow black channel behind it.
    q.spin(
        (0, 0, 0),
        Y,
        [
            (262, 114, black),
            (263, 114, black),
            (266, 113, black),
            (270.5, 113, black),
            (271.75, 114, black),
            (272, 115.6, piano),
            (271.8, 117, piano),
            (271.35, 118.1, piano),
            (270.65, 118.6, edge),
            (269.75, 118.85, edge),
            (269.4, 119.08, bead),
            (268.9, 119.45, bead),
            (268, 119.55, bead),
            (267.4, 119.53, bead),
            (266.5, 119.26, bead),
            (266.05, 118.78, bead),
            (265.69, 117.9, edge),
            (265.2, 117.3, piano),
            (264.55, 117.1, piano),
            (263.1, 117, black),
            (262, 116, black),
        ],
        260,
        True,
        0.001,
    )
    # Crown about the original lug pattern. Lay out a closed patch for each bore.
    for j in range(5):
        ang = j * pitch
        lug = polar(54, ang, 0)
        # Low, dark hexagonal lug caps with a recessed six-point centre.
        q.spin(
            lug,
            Y,
            [
                (10.35, 73.3, black),
                (10.64, 76.8, black),
                (10.57, 77.4, edge),
                (9.70, 78.45, edge),
                (8.9, 78.8, black),
                (6, 78.94, black),
                (5.55, 78.90, edge),
                (5.12, 78.68, bright),
                (4.95, 78.32, edge),
                (4.9, 76.4, dark),
                (4.55, 76.1, dark),
            ],
            6,
            False,
            0.001,
        )
        perim = (
            [polar(72.5, ang + pitch * (i / 32 - 0.5), 0) for i in range(32)]
            + [polar(mix(72.5, 28.3, i / 16), ang + pitch * 0.5, 0) for i in range(16)]
            + [polar(28.3, ang + pitch * (0.5 - i / 24), 0) for i in range(24)]
            + [polar(mix(28.3, 72.5, i / 16), ang - pitch * 0.5, 0) for i in range(16)]
        )

        def welt(r, d, t=0):
            rr = []
            for a in perim:
                p = mix(lug + (a - lug).normalized() * (r * 0.001), a, t)
                radius = p.length * 1000
                h = depth(radius) - 0.52 * smooth((radius - 62) / 9)
                rr.append(p + Y * ((h + d) * 0.001))
            return rr

        rows = []
        for t in [1, 0.94, 0.75, 0.52, 0.27, 0.1, 0]:
            rows.append((welt(15.7, 0, t), fanS))
        for r, h, m in [
            (14.5, -0.2, fanS),
            (13.7, -0.55, edge),
            (13.1, -1.1, black),
            (12.7, -1.9, black),
            (12.4, -2.6, dark),
            (12.28, -4.15, dark),
            (12.25, -4.7, dark),
            (13.1, -5.6, black),
            (14.7, -5.3, black),
        ]:
            rows.append((welt(r, h), m))
        for t in [0.18, 0.42, 0.7, 1]:
            rows.append((welt(15.7, -4.8, t), black))
        q.loft(rows, True)
    q.spin(
        (0, 0, 0),
        Y,
        [
            (28.15, 75.2, black),
            (30, 75.2, black),
            (31.1, 77, black),
            (31.08, 78.8, edge),
            (30.6, 79.85, edge),
            (30.2, 80.1, black),
            (29, 80.16, piano),
            (28.4, 79.99, piano),
            (28.12, 79.6, edge),
            (27.98, 78.9, edge),
            (27.96, 77.5, dark),
        ],
        120,
        True,
        0.001,
    )
    return q


unit = fanblade()
wheel = unit.build("11.Aero disc FL", parent=obj["Wheel_FL_Roll"])
for name in ("FR", "RL", "RR"):
    other = wheel.copy()
    other.name = "Paymo.11.Aero disc " + name
    other.parent = obj["Wheel_" + name + "_Roll"]
    mods.objects.link(other)
bpy.context.view_layer.update()
print(
    "Built",
    len(mods.objects),
    "additions",
    sum(len(o.data.loop_triangles) for o in mods.objects),
    "triangles",
    flush=True,
)
assert set(obj) - base == set(mods.objects)


def deliver():
    for screen in bpy.data.screens:
        for area in screen.areas:
            if area.type == "VIEW_3D":
                sp = area.spaces.active
                sp.region_3d.view_rotation = V((0.91, 1, 0.43)).to_track_quat("Z", "Y")
                sp.region_3d.view_location = (0, 0, 0.86)
                sp.region_3d.view_distance = 6.65
                sp.region_3d.view_perspective = "PERSP"
                sp.lens = 61
                sp.shading.color_type = "MATERIAL"
                sp.overlay.show_overlays = False
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.file.pack_all()
    assert all(i.packed_file for i in bpy.data.images if i.source == "FILE")
    bpy.ops.wm.save_as_mainfile(filepath=str(OUT / "car-paymo.blend"), compress=True)
    bpy.ops.export_scene.gltf(
        filepath=str(OUT / "car-paymo.glb"),
        export_format="GLB",
        export_yup=True,
        export_materials="EXPORT",
        export_texcoords=True,
        export_normals=True,
        export_animations=False,
        export_cameras=False,
        export_lights=False,
        export_image_format="AUTO",
        use_selection=False,
        export_apply=False,
        export_extras=True,
    )


deliver()
