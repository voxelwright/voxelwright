"""Build the Delivery Scooter in Blender 4.2. Dimensions are in millimetres.

blender -b --factory-startup -t 2 --python-exit-code 1 -P scooter.py -- OUT
Writes car.blend and car.glb into OUT.
"""

import bpy, bmesh, sys, numpy as np
from pathlib import Path
from mathutils import Vector as V, geometry as geo
from math import cos, sin, pi, sqrt, radians as rad, exp, hypot


def steps(*args):
    return np.linspace(*args).tolist()


if "--" not in sys.argv or len(sys.argv) != sys.argv.index("--") + 2:
    raise SystemExit("Pass an output directory after --")
root = Path(sys.argv[-1]).expanduser().resolve()
root.mkdir(parents=True, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
sc = bpy.context.scene
sc.unit_settings.system = "METRIC"
sc.unit_settings.length_unit = "METERS"
sc.render.engine = "CYCLES"
sc.cycles.samples = 80
sc.cycles.use_denoising = True
sc.cycles.max_bounces = 8
sc.world = bpy.data.worlds.new("Ambient")
sc.world.use_nodes = True
sc.world.node_tree.nodes.get("Background").inputs[0].default_value = (0.6, 0.6, 0.6, 1)
ext = bpy.data.collections.new("Exterior")
wheels = bpy.data.collections.new("Wheels")
for group in (ext, wheels):
    sc.collection.children.link(group)
coll = ext
prefix = ""
X, Y, Z = V((1, 0, 0)), V((0, 1, 0)), V((0, 0, 1))


def lin(hex):
    return tuple(
        (
            int(hex[i : i + 2], 16) / 255 / 12.92
            if int(hex[i : i + 2], 16) < 11
            else ((int(hex[i : i + 2], 16) / 255 + 0.055) / 1.055) ** 2.4
        )
        for i in [0, 2, 4]
    ) + (1.0,)


def material(name, col, metal=0, rough=0.4, coat=0, emit=0, grain=0, sheen=0):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    m.diffuse_color = lin(col)
    m.metallic = metal
    m.roughness = rough
    tree = m.node_tree
    bs = tree.nodes.get("Principled BSDF")

    def prop(key, v):
        bs.inputs[key].default_value = v

    prop("Base Color", lin(col))
    prop("Metallic", metal)
    prop("Roughness", rough)
    prop("Coat Weight", coat)
    prop("Coat Roughness", 0.135 if metal else 0.19)
    prop("Sheen Weight", 1.0 if sheen else 0)
    if sheen:
        prop("Sheen Tint", (sheen, sheen, sheen, 1.0))
    if emit:
        prop("Emission Color", lin(col))
        prop("Emission Strength", emit)
    if grain:
        tex = tree.nodes.new("ShaderNodeTexNoise")
        tex.location = (-570, -220)
        tc = tree.nodes.new("ShaderNodeTexCoord")
        tc.location = (-780, -220)
        tree.links.new(tc.outputs["Object"], tex.inputs["Vector"])
        tex.inputs["Scale"].default_value = grain
        tex.inputs["Detail"].default_value = 2
        bump = tree.nodes.new("ShaderNodeBump")
        bump.location = (-245, -170)
        bump.inputs["Distance"].default_value = 0.000085
        bump.inputs["Strength"].default_value = 0.25
        tree.links.new(tex.outputs["Fac"], bump.inputs["Height"])
        tree.links.new(bump.outputs[0], bs.inputs["Normal"])
    return m


red = material("Vermilion • candy clearcoat", "d00920", 0.74, 0.225, 0.46)
deep = material("Vermilion • shadow line", "7c0413", 0.64, 0.285, 0.25)
black = material("Electrophoretic black", "202027", 0.64, 0.33, 0.1, grain=5200)
char = material("Graphite alloy", "37373e", 0.68, 0.31, 0.14, grain=5000)
dark = material("Gaskets", "0e0e12", 0.06, 0.535)
tyre = material("Asphalt rubber", "202025", 0.02, 0.575, grain=4300)
sidewall = material("Moulded sidewall", "222126", 0.04, 0.49, grain=5100)
grip = material("Grip elastomer", "19191e", 0.07, 0.485, grain=4500)
mat = material("Standing pad", "242428", 0.02, 0.663, grain=4250)
mat.node_tree.nodes.get("Principled BSDF").inputs["Specular IOR Level"].default_value = 0.19
edge = material("Bright-cut aluminium", "d9d9dc", 0.83, 0.23, 0.15)
alloy = material("Diecast • satin", "c1bfc3", 0.68, 0.315, 0.12, grain=6650)
disc = material("Honed brake steel", "bdbec2", 0.8, 0.36, grain=6000)
bolt = material("Stainless fasteners", "aaa9ab", 0.87, 0.265)
steel = material("Blued steel", "515157", 0.8, 0.28)
plastic = material("Soft touch ABS", "202025", 0.13, 0.36, grain=5500)
piano = material("Black enamel", "17171a", 0.45, 0.24, 0.33)
amber = material("Amber prismatic PMMA", "ff7203", 0.21, 0.24, 0.5, 0.32)
honey = material("Amber microprisms", "ffac0d", 0.27, 0.21, 0.36, 0.28)
honey2 = material("Amber prism recess", "ce4700", 0.3, 0.27, 0.23, 0.3)
tail = material("Ruby lens", "d70013", 0.17, 0.24, 0.4, 0.52)
led = material("Stop • diode", "ff886b", 0.04, 0.22, 0.18, 5.8)
opal = material("Lamp diffuser", "e7edff", 0.1, 0.22, 0.18, 2.2)
ice = material("Headlight • LED", "f1f6ff", 0, 0.15, 0.25, 5.7)
screen = material("LCD mineral glass", "0a0b12", 0.25, 0.185, 0.4)
digit = material("Speed readout", "ebf3ff", 0.08, 0.27, 0, 2)
canvas = material("Scarlet • woven insulated shell", "db051e", 0.015, 0.59, sheen=0.1)
tape = material("Reflective tape", "d3d3d7", 0.3, 0.41, sheen=0.18)
welt = material("Scarlet cord", "bc0415", 0, 0.58, grain=4000)
thread = material("Scarlet thread", "ed1a34", 0, 0.53)
seam = material("Binding shadow", "560413", 0, 0.69)
sew = material("Reflective stitch", "fcfbfb", 0.1, 0.46)
nylon = material("Polyester binding", "15151a", 0.02, 0.63, sheen=0.05)
teeth = material("Zip • graphite coil", "28282e", 0.42, 0.36)
slider = material("Zip • burnished", "303037", 0.8, 0.26, 0.1)


def weave(m, scale, strength):
    # Tangent-space textile relief, repeat over 20 mm.
    y, x = np.mgrid[0:512, 0:512] * (2 * pi / 512)
    u = (x + y) * scale
    v = (x - y) * scale
    h = np.cos(u) * np.sin(v) + 0.35 * np.cos(u * 2) + 0.35 * np.cos(v * 2)
    gx = (np.roll(h, 1, 1) - np.roll(h, -1, 1)) * strength
    gy = (np.roll(h, 1, 0) - np.roll(h, -1, 0)) * strength
    den = np.sqrt(gx * gx + gy * gy + 1.0)
    rgb = np.stack((gx / den * 0.5 + 0.5, gy / den * 0.5 + 0.5, 0.5 / den + 0.5, np.ones_like(gx)), axis=2)
    img = bpy.data.images.new(m.name + " • twill", width=512, height=512, alpha=False)
    img.colorspace_settings.name = "Non-Color"
    img.pixels.foreach_set(rgb.astype("f").ravel())
    img.pack()
    tr = m.node_tree
    t = tr.nodes.new("ShaderNodeTexImage")
    t.image = img
    t.location = (-595, -90)
    norm = tr.nodes.new("ShaderNodeNormalMap")
    norm.location = (-280, -100)
    norm.inputs["Strength"].default_value = 0.74
    tr.links.new(t.outputs[0], norm.inputs["Color"])
    tr.links.new(norm.outputs[0], tr.nodes.get("Principled BSDF").inputs["Normal"])
    if m == canvas:
        fleck = np.random.default_rng(224).normal(0, 0.078, h.shape)
        val = np.clip(0.82 + 0.245 * h + fleck, 0.31, 1.34)
        albedo = np.stack([val * 0.956, val * 0.0012, val * 0.0205, np.ones_like(val)], axis=2).astype("f")
        tex = bpy.data.images.new("Scarlet • thread dye", width=512, height=512, alpha=False)
        tex.pixels.foreach_set(albedo.ravel())
        tex.pack()
        base = tr.nodes.new("ShaderNodeTexImage")
        base.image = tex
        base.location = (-600, 375)
        tr.links.new(base.outputs["Color"], tr.nodes.get("Principled BSDF").inputs["Base Color"])
        tr.nodes.get("Principled BSDF").inputs["Specular IOR Level"].default_value = 0.245


weave(canvas, 10, 1.12)
weave(tape, 27, 0.115)
weave(nylon, 22, 0.41)


def mesh(name, verts, faces, m, bevel=0, smooth=True, recalc=True, uv=None, nseg=3, angle=29):
    data = bpy.data.meshes.new(prefix + name)
    va = np.array(verts, dtype=np.float64).reshape((-1, 3))
    center = (va.min(axis=0) + va.max(axis=0)) * 0.5
    data.from_pydata(((va - center) * 0.001).tolist(), [], faces)
    data.materials.append(m)
    if recalc:
        bm = bmesh.new()
        bm.from_mesh(data)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
        bm.to_mesh(data)
        bm.free()
    if uv is not None:
        layer = data.uv_layers.new(name="UVMap")
        indices = np.empty(len(data.loops), dtype="i")
        data.loops.foreach_get("vertex_index", indices)
        coords = np.asarray(uv)[indices].astype("f")
        if isinstance(uv, list):
            for poly in data.polygons:
                a = poly.loop_start
                sub = coords[a : a + poly.loop_total]
                if np.ptp(sub[:, 0]) > 10:
                    sub[sub[:, 0] < 1, 0] += round(sub[:, 0].max())
        layer.data.foreach_set("uv", coords.ravel())
    if smooth:
        data.polygons.foreach_set("use_smooth", np.ones(len(data.polygons), dtype="bool"))
    data.update()
    o = bpy.data.objects.new(prefix + name, data)
    o.location = center * 0.001
    coll.objects.link(o)
    if bevel:
        b = o.modifiers.new("Edge radii", "BEVEL")
        b.width = bevel * 0.001
        b.segments = nseg
        b.limit_method = "ANGLE"
        b.angle_limit = rad(angle)
        b.harden_normals = True
        w = o.modifiers.new("Face-weighted normals", "WEIGHTED_NORMAL")
        w.keep_sharp = True
        w.weight = 45
    return o


def loft(name, rows, m, bevel=0, close=False, cap=True, **kw):
    n = len(rows[0])
    l = len(rows)
    faces = []
    for j in range(l if close else l - 1):
        b = j * n
        c = ((j + 1) % l) * n
        faces.extend((b + i, b + (i + 1) % n, c + (i + 1) % n, c + i) for i in range(n))
    if cap and not close:
        faces.extend([tuple(range(n - 1, -1, -1)), tuple(range(n * (l - 1), n * l))])
    return mesh(name, [p for row in rows for p in row], faces, m, bevel, **kw)


def basis(axis):
    a = V(axis).normalized()
    u = (Y if abs(a.dot(Y)) < 0.9 else Z).cross(a).normalized()
    return u, a.cross(u), a


def lathe(name, center, axis, profile, m, bevel=0, n=64, closed=False, **kw):
    u, v, k = basis(axis)
    cir = [cos(i * 2 * pi / n) * u + sin(i * 2 * pi / n) * v for i in range(n)]
    return loft(name, [[V(center) + k * z + r * d for d in cir] for z, r in profile], m, bevel, close=closed, **kw)


def rod(name, p, q, r, m, b=0.0, n=48, r2=None):
    p, q = V(p), V(q)
    return lathe(name, p, q - p, [(0, r), ((q - p).length, r if r2 == None else r2)], m, b, n, smooth=n > 8)


def ring(name, c, axis, r, t, m, n=64, ns=10):
    return lathe(
        name,
        c,
        axis,
        [(t * sin(i * pi * 2 / ns), r + t * cos(i * pi * 2 / ns)) for i in range(ns)],
        m,
        n=n,
        closed=True,
        recalc=False,
    )


def ball(name, c, r, m, n=32):
    return lathe(
        name, c, Z, [(r * sin(a), r * cos(a)) for a in steps(-1.55, 1.55, n // 2 + 1)], m, n=n, recalc=False
    )


def rr(w, h, r, n=10, step=None):
    r = min(w / 2 - 0.0001, h / 2 - 0.0001, r)
    out = []
    for j, (sx, sy) in enumerate([(1, 1), (-1, 1), (-1, -1), (1, -1)]):
        for i in range(n + 1):
            a = (j + i / n) * pi / 2
            out.append((sx * (w * 0.5 - r) + r * cos(a), sy * (h * 0.5 - r) + r * sin(a)))
        if step:
            a, b = out[-1]
            k = max(1, round(((w if j % 2 == 0 else h) - 2 * r) / step))
            out.extend(
                [((a * (1 - 2 * i / k), b) if j % 2 == 0 else (a, b * (1 - 2 * i / k))) for i in range(1, k)]
            )
    return out


def plate(name, c, u, v, outline, th, m, b=0, **kw):
    u = V(u).normalized()
    v = V(v).normalized()
    d = u.cross(v)
    return loft(name, [[V(c) + x * u + y * v + d * z for x, y in outline] for z in (-th / 2, th / 2)], m, b, **kw)


def box(name, c, u, v, w, h, t, r, m, b=0.4, **kw):
    return plate(name, c, u, v, rr(w, h, r), t, m, b, **kw)


def bez(points, n=16):
    p = list(map(V, points))
    return [
        (1 - t) ** 3 * p[0] + 3 * (1 - t) ** 2 * t * p[1] + 3 * (1 - t) * t**2 * p[2] + t**3 * p[3]
        for t in steps(0, 1, n + 1)
    ]


def flow(name, path, r, m, n=12, loop=False):
    path = list(map(V, path))
    rows = []
    u = None
    for j, p in enumerate(path):
        v = (
            path[(j + 1) % len(path) if loop else min(len(path) - 1, j + 1)]
            - path[j - 1 if loop else max(j - 1, 0)]
        ).normalized()
        if u is None:
            u = basis(v)[0]
        u = (u - u.dot(v) * v).normalized()
        w = v.cross(u)
        rr = r[j] if type(r) == list else r
        rows.append([p + (u * cos(a * 2 * pi / n) + w * sin(a * 2 * pi / n)) * rr for a in range(n)])
    return loft(name, rows, m, close=loop, recalc=False)


def dashes(name, paths, r, m, sides=6):
    verts = []
    faces = []
    for p, q in paths:
        p, q = V(p), V(q)
        u, v, k = basis(q - p)
        idx = len(verts)
        for a in [p, q]:
            for i in range(sides):
                t = i * 2 * pi / sides
                verts.append(a + (cos(t) * u + sin(t) * v) * r)
        for i in range(sides):
            j = (i + 1) % sides
            faces.append((idx + i, idx + j, idx + j + sides, idx + i + sides))
        faces.extend(
            [tuple(idx + i for i in reversed(range(sides))), tuple(idx + sides + i for i in range(sides))]
        )
    mesh(name, verts, faces, m, recalc=False)


def fastener(c, axis, r=4, m=bolt, torx=False):
    c = V(c)
    k = V(axis).normalized()
    lathe(
        "Socket screw",
        c,
        k,
        [
            (0, r * 0.98),
            (0.13 * r, r),
            (0.25 * r, 0.94 * r),
            (0.33 * r, 0.78 * r),
            (0.33 * r, 0.53 * r),
            (0.28 * r, 0.48 * r),
            (0.2 * r, 0.45 * r),
        ],
        m,
        n=32,
    )
    if torx:
        u, v, k = basis(axis)
        plate(
            "Six lobe drive",
            c + k * (0.314 * r),
            u,
            v,
            [
                (cos(a) * r * (0.431 + 0.082 * cos(6 * a)), sin(a) * r * (0.431 + 0.082 * cos(6 * a)))
                for a in np.arange(48) * pi / 24
            ],
            r * 0.05,
            dark,
            0,
            smooth=False,
        )
    else:
        rod("Hex recess", c + k * (r * 0.21), c + k * (r * 0.30), r * 0.46, dark, 0, 6)


# Wheel assemblies. The crown is swept along the directional siping.
def tire(c):
    rows = []
    N = 26
    for i in range(-48, 49):
        a = i / 48 * pi * 0.46
        t = abs(i / 48)
        y = 40.2 * sin(a)
        r = 139.061 - 21 * (1 - cos(a))
        fade = min(1, t * 17, (1 - t) * 18)
        fade = max(fade, 0.0)
        arc = 0.044 + 0.169 * (0.24 * t + 0.76 * sqrt(t * t + 0.018) - 0.102)
        offset = arc * (-1 if c.x > 0 else 1)
        line = 1.1 * exp(-((i / 1.02) ** 2)) + 0.43 * exp(-(((abs(i) - 32) / 0.69) ** 2))
        row = []
        for j in range(N):
            for u, depth in [
                (0, 2.75),
                (0.017, 2.6),
                (0.043, 0.4),
                (0.052, 0.08),
                (0.074, 0),
                (0.23, 0),
                (0.4, 0),
                (0.47, 0),
                (0.49, 0.21),
                (0.505, 1.58),
                (0.522, 1.55),
                (0.542, 0.14),
                (0.56, 0),
                (0.74, 0),
                (0.905, 0),
                (0.935, 0.04),
                (0.952, 0.36),
                (0.984, 2.57),
            ]:
                length = fade if u < 0.4 or u > 0.7 else min(1, max(0, (t - 0.4) * 4), fade)
                theta = (j + u) * 2 * pi / N + offset
                dr = depth * length + line
                row.append(
                    c
                    + V(
                        (
                            (r - dr * cos(a * 0.76)) * cos(theta),
                            y - dr * sin(a * 0.76),
                            (r - dr * cos(a * 0.76)) * sin(theta),
                        )
                    )
                )
        rows.append(row)
        # Align the contact land exactly with the ground datum.
    rmax = max(c.z - p.z for row in rows for p in row)
    for row in rows:
        for p in row:
            p.x = c.x + (p.x - c.x) * 139 / rmax
            p.z = c.z + (p.z - c.z) * 139 / rmax
    loft("Rain channels • directional casing", rows[::-1], tyre, cap=False, recalc=False)
    for s in [-1, 1]:
        lathe(
            "Bead and shoulder",
            c,
            Y * s,
            [
                (37.75, 121.7),
                (39.83, 120.89),
                (39.98, 120.2),
                (40.06, 119.49),
                (40, 119.26),
                (39.73, 119.01),
                (39.99, 118.7),
                (40.48, 116.5),
                (40.86, 113),
                (40.7, 109),
                (40.26, 106),
                (39.4, 103.4),
                (38, 101),
                (36.5, 99.3),
                (34, 98),
                (31, 96),
                (30, 93),
                (25, 93),
                (24, 120),
            ],
            sidewall,
            n=192,
            closed=True,
        )
        ring("Bead protector", c + Y * s * 37.15, Y, 100.1, 0.57, tyre, 160, 8)
        ring("Sidewall shoulder", c + Y * s * 40, Y, 119.37, 0.23, tyre, 192, 8)
        marks = []
        for i in range(26):
            a = (i + 0.5) * pi / 13
            d = V((cos(a), 0, sin(a)))
            marks.append([c + d * 116.8 + Y * s * 40.45, c + d * 118.2 + Y * s * 40.14])
        dashes("Mould witness marks", marks, 0.23, tyre)


def wheelhub(c, side):
    lathe(
        "Traction motor • sealed drum",
        c,
        Y,
        [(-21, 78), (-21, 87), (-18, 92), (18, 92), (21, 87), (21, 78)],
        black,
        1.6,
        128,
    )
    lathe(
        "Deep drop rim",
        c,
        Y,
        [(-34, 97), (-33, 98), (33, 98), (34, 97), (34, 88), (30, 86), (-30, 86), (-34, 88)],
        alloy,
        0.8,
        160,
        True,
    )
    for s in [-1, 1]:
        ax = Y * s
        lathe(
            "Machined lip",
            c,
            ax,
            [(32, 96), (34, 97), (35, 96.5), (35.3, 95), (35.3, 89), (34, 88), (31.5, 89)],
            edge,
            0.35,
            160,
            True,
        )
        ring("Rim inner glint", c + ax * 35.1, Y, 93.8, 0.18, alloy, 144, 8)
        ring("Bearing channel", c + ax * 21, Y, 79, 0.8, dark, 96, 8)
        for j in range(5):
            a = (0.5 + j * 2) * pi / 5 + pi * 0.4
            radv = X * cos(a) + Z * sin(a)
            t = Z * cos(a) - X * sin(a)
            rows = []
            for r, w, h in [
                (31, 20, 32),
                (42, 19, 32.5),
                (75, 23, 33.5),
                (83, 25, 34),
                (87, 28, 34),
                (91, 30, 34),
            ]:
                rows.append([c + r * radv + t * x + ax * (y + (h + 17) / 2) for x, y in rr(w, h - 17, 2, 5)])
            loft("Five blade • forged spoke", rows, alloy, 1.1)
            plate(
                "Diamond cut face",
                c + ax * 33.2 + radv * 63,
                t,
                (radv + ax * 0.031),
                [(-7.1, -23), (7.1, -23), (9.85, 23), (-9.85, 23)],
                0.94,
                edge,
                0.38,
            )
        lathe(
            "Axle housing",
            c,
            ax,
            [
                (18, 43.5),
                (23, 45),
                (32, 44),
                (34, 42),
                (35.5, 39),
                (35.8, 37.8),
                (36.2, 37.2),
                (36.2, 30),
                (38, 30),
                (38, 25),
            ],
            black,
            0.45,
            96,
        )
        ring("Motor flange", c + ax * 36.35, Y, 36.55, 0.44, steel, 96)
        for j in range(5):
            a = (0.5 + j * 2) * pi / 5 + pi * 0.4
            fastener(c + ax * 35.25 + (X * cos(a) + Z * sin(a)) * 40.8, ax, 2.4, steel)
        if s != side:
            lathe(
                "Hub motor • cover",
                c,
                ax,
                [(36, 32), (38, 33), (39, 32), (39, 18), (40, 17), (40.4, 14)],
                char,
                0.37,
                96,
            )
            ring("Motor cover seal", c + ax * 39.1, Y, 17, 0.47, dark)
        rod("Solid spindle", c + ax * 34, c + ax * 73, 10, steel, 1)
        rod("Axle spacer", c + ax * 38, c + ax * 58, 14, black, 0.8)


def cutout(name, c, u, v, loops, th, m, b):
    # Constrained triangulation keeps slots and drillings open.
    coords = []
    rings = []
    for l in loops:
        rings.append(list(range(len(coords), len(coords) + len(l))))
        coords.extend(V(p) for p in l)
    points, es, tri, _, _, _ = geo.delaunay_2d_cdt(coords, [], rings, 5, 0.00001)
    d = u.cross(v)
    verts = [c + u * x + v * y + d * z for z in [-th / 2, th / 2] for x, y in points]
    n = len(points)
    faces = []
    edges = set()
    for face in tri:
        faces.append(tuple(face[::-1]))
        faces.append(tuple(i + n for i in face))
        for i, j in zip(face, face[1:] + face[:1]):
            k = (min(i, j), max(i, j))
            if k in edges:
                edges.remove(k)
            else:
                edges.add(k)
    for i, j in edges:
        faces.append((i, j, j + n, i + n))
    return mesh(name, verts, faces, m, b, nseg=2)


def circle(r, n, x=0, y=0):
    return [(x + r * cos(i * 2 * pi / n), y + r * sin(i * 2 * pi / n)) for i in range(n)]


def rotor(c, s):
    k = Y * s
    d = c + k * 47
    loops = [circle(57, 144), circle(19, 64)]
    for j in range(6):
        a = j * pi / 3
        loops.append(circle(2.5, 16, 28 * cos(a), 28 * sin(a)))
        l = []
        for x, y in rr(24.5, 10.5, 4.6, 6):
            theta = a + pi / 6 + x / 34 + 0.012 * y
            l.append(((y + 34.1) * cos(theta), (y + 34.1) * sin(theta)))
        loops.append(l)
    for j in range(24):
        a = j * pi / 12 + 0.04
        loops.append(circle(2.47, 16, 51.7 * cos(a), 51.7 * sin(a)))
        a += 0.127
        loops.append(circle(2.06, 14, 46.75 * cos(a), 46.75 * sin(a)))
    cutout("Drilled disc • 114 mm", d, X, Z, loops, 2.7, disc, 0.22)
    for r in [41.55, 42, 43.9, 49.35, 54.8, 55.55]:
        ring("Turned track", d + k * 1.34, Y, r, 0.065, alloy, 144, 6)
    lathe(
        "Disc carrier",
        c,
        k,
        [(35, 30), (40, 30), (43.5, 34), (45.7, 34), (45.7, 20), (50, 20), (50.5, 18), (50.5, 13), (42, 12)],
        char,
        0.5,
        72,
    )
    for j in range(6):
        a = j * pi / 3
        p = d + (X * cos(a) + Z * sin(a)) * 28
        rod("Rotor washer", p + k * 1.27, p + k * 1.86, 5.1, edge, 0.19, 28)
        fastener(p + k * 1.83, k, 4.35, bolt, True)
    # Mount and floating caliper in local radial / tangential coordinates
    a = rad(164 if s == 1 else 49)
    u = cos(a) * X + sin(a) * Z
    v = -sin(a) * X + cos(a) * Z

    def at(x, y, z):
        return c + u * x + v * y + k * z

    plate(
        "Torque arm",
        at(0, 0, 55),
        u,
        v,
        [(1, -14), (37, -25), (51, -20), (58, -13), (58, 20), (46, 27), (17, 14), (0, 13), (-9, 7), (-9, -8)],
        6,
        char,
        2,
    )
    for dy in [-10, 10]:
        box("Caliper bridge", at(60, dy, 47.7), u, v, 17, 19, 22, 5, black, 2)
    for z in [39, 56]:
        box("Brake shoes", at(51, 0, z), u, v, 24, 42, 10, 7, black, 2)
    plate(
        "Caliper casting",
        at(0, 0, 61),
        u,
        v,
        [(36, -13), (42, -20), (58, -21), (69, -11), (71, 8), (64, 18), (48, 20), (39, 14)],
        11,
        black,
        2,
    )
    rod("Caliper barrel", at(55, 0, 62), at(55, 0, 72), 13.9, char, 1.3)
    rod("Piston dust cover", at(55, 0, 71), at(55, 0, 73), 11.1, black, 0.55)
    for x, y, r in [(34, -17, 6), (34, 16, 6), (64, -17, 4), (65, 14, 4)]:
        rod("Caliper boss", at(x, y, 51), at(x, y, 65), r + 1, black, 0.85, 32)
        fastener(at(x, y, 64.9), k, r * 0.84, bolt if x < 50 else steel, True)
    p = at(68, -13, 60)
    up = -v if s < 0 else V((-0.19, 0, 0.982))
    for low, high, r, m, n in [
        (0, 8, 5, black, 24),
        (7, 15, 3.25, steel, 24),
        (11, 18, 5.3, bolt, 6),
        (18, 24, 4.3, steel, 16),
        (24, 29, 3.7, black, 24),
    ]:
        rod("Cable adjuster", p + low * up, p + high * up, r, m, 0.32, n)
    return p + up * 27


front = 485
rear = -485
wheelZ = 139
coll = wheels
for cx, s, part in [(front, 1, "Front"), (rear, -1, "Rear")]:
    c = V((cx, 0, wheelZ))
    prefix = part + " | "
    tire(c)
    wheelhub(c, s)
    if s == 1:
        brakeA = rotor(c, s)
    else:
        brakeB = rotor(c, s)
coll = ext
prefix = ""
print("Wheelsets built", len(wheels.objects), flush=True)


def prism(name, c, u, v, layers, m, b=0.0, **kw):
    return loft(
        name, [[V(c) + u * x + v * y + u.cross(v) * z for x, y in shape] for z, shape in layers], m, b, **kw
    )


def reflect(c, u, v, w, h):
    # Catadioptric lens with staggered rows of prism facets.
    n = u.cross(v)
    r = min(w, h) * 0.48
    box("Reflector • recess", c, u, v, w + 4, h + 4, 4, r + 2, deep, 0.85)
    box("Amber • perimeter", c + n * 2.1, u, v, w + 1.6, h + 1.6, 3.6, r + 0.8, honey2, 0.8)
    box("Amber • lens", c + n * 4.1, u, v, w, h, 3.5, r, amber, 1)
    flow(
        "Fresnel lip",
        [c + n * 5.8 + u * x + v * y for x, y in rr(w - 2.75, h - 2.75, r - 1.4, 10)],
        0.38,
        honey,
        8,
        True,
    )
    verts = []
    faces = []
    colors = []
    for j in range(-int(h / 3.8), int(h / 3.8) + 1):
        for i in range(-int(w / 4), int(w / 4) + 1):
            x = i * 2.58 + 1.29 * (j % 2)
            y = j * 2.24
            if hypot(max(0, abs(x) - w / 2 + r), max(0, abs(y) - h / 2 + r)) > r - 2.7:
                continue
            pt = c + n * 5.78 + u * x + v * y
            b = len(verts)
            for k in range(6):
                a = (k + 0.5) * pi / 3
                verts.append(pt + (u * cos(a) + v * sin(a)) * 1.48)
            verts.append(pt + n * (0.44 + 0.24 * sin(i + j)))
            for k in range(6):
                faces.append((b + k, b + (k + 1) % 6, b + 6))
                colors.append([0, 1, 1, 0, 2, 0][k])
    o = mesh("Microprism matrix", verts, faces, amber, smooth=False, recalc=False)
    o.data.materials.append(honey)
    o.data.materials.append(honey2)
    for f, i in zip(o.data.polygons, colors):
        f.material_index = i


prefix = "Deck | "


# Seamless pan and overhanging rolled edge. The wheel well is open at the rear.
def deckoutline(q=0):
    w = 86 + q
    p = [(232 + (76 + q) * cos(a), w * sin(a)) for a in steps(-pi / 2, pi / 2, 37)]
    p.extend(
        [
            (-311, w),
            (-337, w - 1),
            (-358, w - 4),
            (-367, w - 8),
            (-372, w - 15),
            (-372, 55 - 0.2 * q),
            (-368, 51 - 0.2 * q),
            (-362, 49 - 0.2 * q),
        ]
    )
    p.extend([(-357 + (48 - 0.4 * q) * cos(a), (48 - 0.2 * q) * sin(a)) for a in steps(pi / 2, -pi / 2, 33)])
    p.extend(
        [
            (-362, -49 + 0.2 * q),
            (-368, -51 + 0.2 * q),
            (-372, -55 + 0.2 * q),
            (-372, 15 - w),
            (-367, 8 - w),
            (-358, 4 - w),
            (-337, 1 - w),
            (-311, -w),
        ]
    )
    return p


prism(
    "Battery • tapered tray",
    (0, 0, 0),
    X,
    Y,
    [
        (z, deckoutline(q))
        for z, q in [(113, -13), (114, -10), (117, -8), (121, -6.5), (154, -2), (161, -1), (166, -1)]
    ],
    red,
    1.6,
)
plate("Undertray seal", (0, 0, 113), X, Y, deckoutline(-14), 3, deep, 1.2)
box("Controller service plate", (-10, 0, 110), X, Y, 526, 131, 5, 29, black, 1.7)
prism(
    "Rolled deck edge",
    (0, 0, 0),
    X,
    Y,
    [
        (z, deckoutline(q))
        for z, q in [
            (156, -4),
            (157, 0.5),
            (159, 3),
            (162, 4.5),
            (165, 4.8),
            (168.5, 4.1),
            (171, 2.5),
            (173.5, 0),
            (175, -3),
            (175, -6),
        ]
    ],
    red,
    1,
)


# Tread is cut into separate chevrons with bevelled leading edges.
def limits(y):
    y = abs(y)
    return -314 + 28 * (1 - sqrt(max(0, 1 - (max(0, y - 47) / 30) ** 2))), 229 + 57 * sqrt(
        max(0, 1 - (y / 77) ** 2)
    ) - 84 * sqrt(max(0, 1 - (y / 48) ** 2))


ys = steps(-76.9, 76.9, 101)
outline = [(limits(y)[1], y) for y in ys] + [(limits(y)[0], y) for y in reversed(ys)]
plate("Traction pad • base", (0, 0, 177), X, Y, outline, 6, grip, 1.9)
for x in range(-350, 365, 40):
    lower = []
    upper = []
    for y in ys + [80]:
        lo, hi = limits(y)
        a = max(lo, x - 0.83 * abs(y))
        b = min(hi, x + 37.8 - 0.83 * abs(y))
        if b - a > 0.24 and y < 78:
            upper.append((b, y))
            lower.append((a, y))
        elif upper:
            if len(upper) > 2:
                plate(
                    "Herringbone tread",
                    V((0, 0, 181.35)),
                    X,
                    Y,
                    upper + lower[::-1],
                    3.2,
                    mat,
                    0.78,
                    nseg=3,
                    angle=27,
                )
            upper = []
            lower = []
# Left and right trailing blades follow the pack down to the rear axle.
for s in [-1, 1]:
    k = Y * s
    for x in (-269, 171):
        reflect(V((x, 82.6 * s, 137.2)), X * (-s), Z, 64, 19)
    plate(
        "Trailing blade",
        V((0, 66 * s, 0)),
        X,
        Z,
        [
            (rear - 17, 139),
            (rear - 15, 148),
            (rear - 11, 152),
            (rear - 5, 155),
            (-365, 170),
            (-330, 160),
            (-329, 119),
            (-390, 120),
            (rear - 5, 122),
            (rear - 12, 125),
            (rear - 16, 132),
        ],
        15,
        red,
        3.7,
    )
    plate(
        "Blade stiffener",
        V((0, 75 * s, 0)),
        X,
        Z,
        [(-462, 142), (-385, 151), (-369, 149), (-369, 157), (-410, 155), (-460, 149)],
        3,
        deep,
        1,
    )
    box("Chainstay end cap", (-446, 76 * s, 137), X, Z, 40, 15, 3, 7, black, 0.85)
    for x in [-458, -435]:
        fastener((x, s * 77.4, 137), k, 4.75, steel)
    p = V((rear, 0, 139))
    rod("Washer", p + k * 72, p + k * 76, 12, steel, 0.55)
    if s < 0:
        rod("Axle locknut", p + k * 76, p + k * 82, 10, bolt, 1, 6)
    if s < 0:
        fastener(p + k * 82, k, 6.8, bolt)
    for x in range(-232, 233, 116):
        fastener((x, s * 51, 107.7), -Z, 4, steel, True)
prefix = "Rear | "
coll = wheels
p = V((rear, 0, 139))
lathe(
    "Motor end cap",
    p,
    Y,
    [
        (41, 37),
        (45, 41),
        (50, 43.5),
        (66, 44),
        (73, 46),
        (76, 46.5),
        (79, 45.5),
        (80.5, 44.4),
        (81, 41.5),
        (81.5, 38),
        (82, 36),
        (82, 32),
        (82.3, 25),
        (82.4, 20),
        (84, 18.6),
        (85.5, 16.7),
        (85.6, 1.4),
    ],
    black,
    0.65,
    112,
)
rod("Motor insert", p + Y * 82.5, p + Y * 85.7, 16.9, char, 0.65, 80)
ring("Motor cover seal", p + Y * 82.15, Y, 35.9, 0.75, dark, 112)
ring("Axle cap", p + Y * 83.08, Y, 19.92, 0.69, steel, 96)
for i in range(6):
    t = i * pi / 3 + 0.35
    fastener(p + V((40.8 * cos(t), 81, 40.8 * sin(t))), Y, 2.6, steel, True)
coll = ext
prefix = "Stand | "
for s in [-1, 1]:
    box("Swingarm shoe", (-351, s * 84, 128), X, Z, 57, 45, 9, 6, red, 2.2)
    for x in [-372, -330]:
        fastener((x, s * 88.5, 142), Y * s, 3.5, steel, True)
box("Parking stand clevis", (-350, 94, 124), X, Z, 30, 35, 12, 6, black, 2)
p = V((-350, 97, 122))
q = V((-322, 157, 8.8))
d = (q - p).normalized()
rod("Pivot shaft", (-350, 88, 122), (-350, 107, 122), 10, steel, 1.4)
fastener((-350, 107, 122), Y, 6.4, bolt, True)
rod("Strut", p, q, 8.4, black, 1.2)
for lo, hi, r, m in [
    (1, 22, 12, char),
    (22, 25, 11, steel),
    (25, 51, 10.2, black),
    (49, 56, 11, black),
    (55, 59, 9.2, steel),
]:
    rod("Stand collar", p + lo * d, p + hi * d, r, m, 0.65)
rod("Non-skid foot", (q.x, q.y, 0), (q.x, q.y, 14.6), 14.5, grip, 2)
ring("Rubber ferrule", (q.x, q.y, 11), Z, 14, 0.65, dark)
a = p - X * 14 - Z * 3
u, v, _ = basis(d)
flow(
    "Return spring",
    [a + d * (t * 52) + 4 * (u * cos(15 * 2 * pi * t) + v * sin(15 * 2 * pi * t)) for t in steps(0, 1, 250)],
    1.15,
    steel,
    8,
)
rod("Hook", a + d * 52, p + d * 55, 2.3, steel, 0.4)


def fender(cx, start, end, isrear=False):
    rows = []
    cr = V((cx, 0, 139))
    dt = end - start
    for i in range(97):
        t = i / 96
        row = []
        for j in list(range(-32, 33)) + list(range(32, -33, -1)):
            phi = j * pi / 64
            edge = abs(sin(phi))
            y = sin(phi) * 46.8
            angle = rad(start + t * dt + (edge**4) * (6.7 * exp(-t * 20) - 6.7 * exp(-(1 - t) * 20)))
            r = 149 + 23.4 * cos(phi)
            if isrear:
                r -= 1.75 * exp(-(((abs(y) - 22) / 2.1) ** 2)) + 2.4 * (1 - exp(-((y / 21) ** 4)))
            if len(row) >= 65:
                r -= 5.3
            row.append(cr + r * (X * cos(angle) + Z * sin(angle)) + Y * y)
        rows.append(row)
    loft("Pressed mudguard", rows, red, 1.5, nseg=4, angle=34)
    for s in [-1, 1]:
        flow(
            "Rolled fender lip",
            [
                row[64 if s == 1 else 0] - ((row[64 if s == 1 else 0] - cr) - s * Y * 46.8).normalized() * 2.75
                for row in rows
            ],
            2.73,
            red,
            12,
        )


prefix = "Rear guard | "
fender(rear, 9, 149, True)
plate("Guard mounting bridge", (-333, 0, 161), X, Y, rr(41, 134, 12), 22, red, 5)
for s in [-1, 1]:
    box("Foot bracket", (-332, s * 44, 174), X, Y, 46, 28, 9, 10, red, 2)
    fastener((-326, s * 46, 178), Z, 4.2, steel)
    rod("Mudguard attachment", (-329, s * 51, 164), (-339, s * 36, 184), 5, red, 1)
a = rad(133)
dn = cos(a) * X + sin(a) * Z
v = dn.cross(Y)
p = V((rear, 0, 139)) + dn * 167
for name, t, w, h, th, r, m, b in [
    ("Lamp plinth", 0.1, 75, 69, 23, 21, red, 7),
    ("Gasket", 11, 68, 57, 5, 15, deep, 1.3),
    ("Stop light • bezel", 15, 64, 54, 9, 14, red, 3),
    ("Red lens", 19, 59, 47, 9, 12, tail, 3.7),
]:
    box(name, p + dn * t, Y, v, w, h, th, r, m, b, nseg=5)
for y in range(-4, 5):
    for j in range(-2, 3):
        box("LED die", p + dn * 23.6 + Y * y * 5.35 + v * j * 7.2, Y, v, 4.15, 3.7, 1.3, 1.7, led, 0.55)
prefix = "Front guard | "
fender(front, 35, 177)
print("Platform built", len(ext.objects), flush=True)
# Curved yoke, forged lower crown and two-stage folding steering column.
prefix = "Steering | "


def stem(z):
    return V((419 - 0.176 * (z - 337), 0, z))


ds = (stem(600) - stem(337)).normalized()
dsx = Y.cross(ds)
lathe(
    "Head • lower race",
    stem(336),
    ds,
    [(-13, 33), (-10, 34.7), (-1, 34.7), (0, 34), (1, 32), (2, 32), (2.5, 34), (91, 34), (97, 33.6), (102, 31.9)],
    red,
    0.6,
    96,
)
ring("Lower headset seal", stem(344), ds, 34.1, 0.72, deep, 96)
for s in [-1, 1]:
    ax = Y * s
    # Fork section has a semicircular axle end that blends into the wider shoulder.
    dl = V((-0.314, 0, 1)).normalized()
    u = Y.cross(dl)
    p = V((front, 64 * s, 139))
    path = [
        (p + dl * t, 20 * sqrt(max(0.0001, 1 - (t / 20) ** 2)), 9 + min(1, (t + 20) / 4) * 2)
        for t in [-19.9, -19.3, -18, -16, -13, -10, -7, -4, 0]
    ]
    path += [
        (p + dl * t, w, r) for t, w, r in [(10, 20, 11.1), (55, 21.5, 12.8), (100, 23.5, 13.2), (125, 24.8, 13.9)]
    ]
    curve = bez([path[-1][0], p + dl * 186, (421, s * 38, 326), (419, 0, 326)], 28)
    path.extend((pt, 24.8 + 3.8 * i / 28, 13.9 + 1.7 * i / 28) for i, pt in enumerate(curve[1:], 1))
    rows = []
    for i, (pt, w, h) in enumerate(path):
        d = (path[min(len(path) - 1, i + 1)][0] - path[max(0, i - 1)][0]).normalized()
        a = u - d * d.dot(u)
        a.normalize()
        lateral = d.cross(a)
        rows.append([pt + a * x + lateral * y for x, y in rr(2 * w, 2 * h, min(6.5, w * 0.85), 7)])
    loft("Swept fork blade", rows, red, 1, nseg=3, angle=40)
    rod("Axle trim", p + ax * 10, p + ax * 12, 12.3, black, 0.6)
    fastener(p + ax * 11.9, ax, 10.8, steel)
    reflect(p + dl * 77 + ax * 12.3, -u * s, dl, 21, 79)
# Upper fork bleed hose follows inner edge of the crown.
hose = bez([brakeA, brakeA + V((-7, 0, 31)), (406, 59, 260), (403, 54, 279)], 20)
hose += bez([hose[-1], (402, 49, 305), (409, 29, 314), (398, 20, 349)], 16)[1:]
flow("Front • brake cable", hose, 3.18, dark, 16)
rod("Fork cable anchor", hose[10], hose[10] + X * 23, 4.55, black, 1)
p = V((405, 12, 353))
rod("Lower fairlead", p, p + V((-2, 9, -16)), 5.4, dark, 1)
flow("Steerer hose", bez([(399, 12, 350), (383, 24, 394), (397, 28, 480), (399, 9, 510)], 32), 3.23, black, 14)
box("Fork cable clip", hose[10], X, Z, 14, 10, 12, 3, black, 1.45)
fastener(hose[10] + Y * 6, Y, 2.85, steel)
flow(
    "Rear • brake cable",
    bez([brakeB, brakeB + V((24, 0, -13)), (-394, -66, 172), (-358, -65, 164)], 24),
    3.3,
    dark,
    14,
)
# Down tube. Parametric intersection of tube and headset for weld bead.
du = V((157, 0, 204)).normalized()
foot = V((250, 0, 176))
neck = foot + du * (204 / du.z)
rod("Sloping frame tube", foot - du * 16, neck, 34.35, red, 0.8, 96, 32.2)
for zz, rx, ry in [(176, 48, 39), (181, 46, 37)]:
    pts = [V((250 + rx * cos(a) + 0.75 * (zz - 176), ry * sin(a), zz)) for a in steps(0, 2 * pi, 121)[:-1]]
    flow("Weld • foot", pts, [3.1 + sin(46 * i * pi / 60) * 0.3 for i in range(120)], red, 10, True)
prism(
    "Foot socket",
    foot,
    X,
    Y,
    [
        (h, [(x + dx, y * ry / rx) for x, y in circle(rx, 96)])
        for h, dx, rx, ry in [(-6, -2, 50, 41), (1, 0, 49, 40), (5, 4, 46, 37), (9, 7, 43, 34)]
    ],
    red,
    1,
)
pts = []
for a in steps(0, 2 * pi, 145)[:-1]:
    p = neck + 32.5 * (Y * cos(a) + Y.cross(du) * sin(a))
    t = (-(sqrt(max(0, 34**2 - p.y**2))) - (p - stem(380)).dot(dsx)) / du.dot(dsx)
    pts.append(p + t * du)
flow("Weld • steering head", pts, [2.6 + 0.37 * sin(i * pi * 2 * 42 / 144) for i in range(144)], red, 10, True)
lathe(
    "Telescopic steering tube",
    stem(420),
    ds,
    [(0, 25.2), (61, 25.2), (70, 25.7), (82, 25.7), (85, 25.35), (647, 25.35), (653, 25.9)],
    red,
    0.55,
    96,
)
for z, r, ht, m in [
    (429, 36, 6, black),
    (434, 38.3, 29, black),
    (462.8, 37, 2, dark),
    (465, 38.5, 28, black),
    (492, 34, 3.2, steel),
    (495, 27.4, 4.2, red),
]:
    rod("Folding clamp", stem(z), stem(z) + ds * ht, r, m, 1.15, 96)
for z in (448, 478):
    base = stem(z)
    for k in [dsx, -Y]:
        rod("Clamp counterbore", base + k * 37.3, base + k * 38.54, 7.75, dark, 0.35)
        fastener(base + k * 38.2, k, 6.75, steel, True)
p = stem(477) - dsx * 41
box("Hinge yoke", p + dsx * 9, dsx, ds, 33, 25, 47, 9, black, 2.4)
rod("Hinge pin", p - Y * 28, p + Y * 28, 13.8, black, 1.5)
for s in [-1, 1]:
    rod("Pivot sleeve", p + Y * s * 27, p + Y * s * 29.5, 9, steel, 0.8)
    fastener(p + Y * s * 29, Y * s, 7, char)
plate(
    "Release cam",
    p,
    -dsx,
    ds,
    [
        (-9, -6),
        (-8, 8),
        (1, 12),
        (19, 13),
        (29, 12),
        (38, 7),
        (47, -3),
        (50, -12),
        (49, -18),
        (46, -21),
        (41, -21),
        (37, -18),
        (34, -12),
        (28, -8),
        (20, -7),
        (10, -10),
        (0, -10),
    ],
    15,
    black,
    2.75,
)
prefix = "Rack | "
# Bag base and triangular cantilever.
bagx = 493
flow("Powder coated perimeter", [V((x + bagx, y, 632)) for x, y in rr(184, 281, 35, 16)], 9, black, 24, True)
box("Carrier pan", (bagx, 0, 633), X, Y, 183, 279, 10, 34, black, 3)
for s in [-1, 1]:
    k = Y * s
    p = stem(531) + k * 35
    rod("Side stay", p, (422, s * 35, 630), 7.6, black, 1)
    rod("Diagonal brace", p, (536, 99 * s, 630), 8.4, black, 1)
    rod("Deck crossbar", (413, s * 98, 631), (574, s * 98, 631), 7.25, black, 1)
    box("Clevis", p - Y * s * 5, dsx, ds, 27, 51, 19, 9, black, 2.4)
    rod("Stay bushing", p - dsx * 9, p + dsx * 11, 11.4, char, 1)
    fastener(p + dsx * 11, dsx, 7, bolt)
    fastener(p + k * 5, k, 5.5, steel)
rod("Carrier clamp", stem(509), stem(551), 27.7, red, 1.4)
rod("Saddle", stem(570), stem(585), 26.8, black, 1)
box("Saddle block", (398, 0, 578), dsx, ds, 48, 17, 76, 5, black, 2)
print("Frame complete", len(ext.objects), flush=True)
prefix = "Handlebar | "
hc = V((271, 0, 1161))
# Forged swoop into upper T.
path = bez([stem(1059), stem(1110), (277, 0, 1137), hc], 32)
loft(
    "Stem elbow",
    [
        [p + X * (25.8 + 1.2 * t) * cos(a) + Y * (25.4 + 5.2 * t**4) * sin(a) for a in steps(0, 2 * pi, 81)[:-1]]
        for p, t in zip(path, steps(0, 1, 33))
    ],
    red,
    0.8,
)
ring("Headset joint", stem(1062), ds, 25.8, 0.72, deep, 80)
rod("Handlebar", hc - Y * 267, hc + Y * 267, 18.4, red, 0.5, 96)
rod("Stem clamp", hc - Y * 32, hc + Y * 32, 20.5, red, 2, 96)
for s in [-1, 1]:
    k = s * Y
    ring("Collar", hc + k * 29, Y, 20.4, 1.15, red)
    lathe(
        "Lockring",
        hc,
        k,
        [
            (136, 18.4),
            (137, 21.25),
            (139, 22),
            (152, 22),
            (155, 21.5),
            (156, 20.7),
            (159, 20.7),
            (160, 21.5),
            (161, 21.5),
        ],
        plastic,
        0.5,
        72,
    )
    ring("Gasket", hc + k * 155.4, Y, 21.2, 0.6, dark)
    lathe(
        "Bar end",
        hc,
        k,
        [
            (268, 20.9),
            (270, 21.4),
            (271, 21.4),
            (272, 22.4),
            (277.5, 22.4),
            (279.3, 21.8),
            (280.3, 20.55),
            (281, 18.6),
            (281.35, 6),
            (281.2, 1.7),
            (280.4, 1.55),
        ],
        plastic,
        0.3,
        80,
    )
    rod("Vent", hc + k * 280.5, hc + k * 281.3, 1.47, dark, 0.1, 16)
    rod("Grip", hc + k * 159, hc + k * 271, 20.49, grip, 0.55, 112)
    # Staggered, truncated rubber pyramids on the grip cylinder.
    verts = []
    faces = []
    count = 33
    cols = 54
    for j in range(cols):
        for i in range(count):
            pos = 160 + j * (109.65 / (cols - 1))
            t = (i + (j % 2) * 0.5) * 2 * pi / count
            base = len(verts)
            for width, r in [(1, 20.42), (0.72, 21.04), (0.35, 21.29)]:
                for da, dy in [(1, 0), (0, 1), (-1, 0), (0, -1)]:
                    a = t + da * width * pi / count
                    verts.append(hc + k * (pos + dy * 2.08 * width) + r * (X * cos(a) - s * Z * sin(a)))
            for h in range(2):
                p = base + h * 4
                for a in range(4):
                    b = (a + 1) % 4
                    faces.append((p + a, p + b, p + 4 + b, p + 4 + a))
            faces.append(tuple(base + 8 + i for i in range(4)))
    mesh("Knurled grip • diamonds", verts, faces, grip, recalc=False, smooth=False)
    # Brake and throttle cables through external clips.
    a = hc + Y * s * (94 if s > 0 else 143) + X * (42 if s > 0 else 7) - Z * (23 if s > 0 else 14)
    b = stem(1050) + Y * s * 30 + X * 6
    route = bez([a, a - Y * s * 36 - Z * 6, b + Z * 46, b], 24)
    route += bez([b, b - Z * 84 + X * 15, stem(852) + Y * s * 31, stem(802) + Y * s * 16], 25)[1:]
    flow("Bowden outer", route, 3.65, dark, 16)
    box("Sleeve entry", stem(818) + Y * s * 24, dsx, ds, 11, 21, 7, 5.3, dark, 2.1)
    for z in (1050, 864):
        c = stem(z) + Y * s * 27 + X * (6 if z > 1000 else 1)
        box("Cable guide", c, X, Y, 14, 14, 13, 4, black if s < 0 else red, 1.1)
        rod("Guide saddle", c - Y * s * 8, c + Y * s * 3, 6, red, 0.75)
prefix = "Controls | "
# Bell, plunger and left brake.
lathe("Brake perch", hc, Y, [(107, 19), (107, 21.5), (109, 22), (128, 22), (130, 21), (130, 19)], black, 0.5, 80)
p = hc + Y * 119
rod("Bell base", p + Z * 18, p + Z * 34, 9.4, black, 1)
lathe(
    "Bell • anodised dome",
    p,
    Z,
    [
        (30, 19),
        (31, 22),
        (32.2, 23.8),
        (37.1, 23.8),
        (37.6, 24.6),
        (42.3, 24.6),
        (46.5, 24.2),
        (50, 23.1),
        (54, 20.9),
        (57, 18.2),
        (59.3, 14.1),
        (60.5, 9.9),
        (60.9, 4.1),
    ],
    piano,
    0.53,
    96,
)
ring("Bell rim", p + Z * 35.2, Z, 23.6, 0.82, black, 96)
rod("Bell screw bezel", p + Z * 59, p + Z * 61.9, 7.3, black, 0.45)
fastener(p + Z * 62, Z, 5.35, bolt)
rod("Striker arm", p + Z * 31 + Y * 8, p + Z * 36 + Y * 37, 4.5, steel, 0.6)
box("Striker pivot", p + Z * 36 + Y * 34, X, Y, 17, 21, 13, 6, black, 2)
fastener(p + Z * 36 + Y * 34 + X * 8.4, X, 2.8, steel)
plate(
    "Bell paddle",
    p,
    Y,
    Z,
    [(31, 39), (31, 51), (34, 57), (40, 59), (57, 58), (59, 56), (59, 50), (56, 48), (44, 48), (41, 45), (40, 39)],
    15,
    plastic,
    2.25,
)
for i in range(4):
    rod(
        "Striker ribs",
        p + Y * (40 + i * 5) + Z * 58.5 - X * 5,
        p + Y * (40 + i * 5) + Z * 58.5 + X * 5,
        0.72,
        grip,
        0.1,
        12,
    )
plate(
    "Lever • bracket",
    p,
    X,
    Z,
    [(-4, -20), (5, -31), (21, -33), (35, -32), (52, -30), (55, -18), (41, -15), (26, -6), (20, 4), (12, 6)],
    23,
    black,
    2.6,
)
box("Cable stop", p + V((43, -8, -23)), X, Y, 19, 20, 13, 4, black, 2)
for y, w, r, m in [(86, 8, 6.2, steel), (91, 8, 7, black), (98, 11, 7.3, black)]:
    c = hc + V((42, y, -23))
    rod("Barrel adjuster", c, c + Y * w, r, m, 0.8, 36)
fastener(p + V((29, 11.6, -18)), Y, 5.7, steel)
# Lever blade with changing cross section and dog leg.
arm = bez([p + V((42, 9, -23)), p + V((43, 34, -26)), p + V((59, 20, -19)), p + V((57, 54, -25))], 18)
arm += bez([arm[-1], p + V((58, 76, -27)), p + V((55, 107, -39)), p + V((48, 115, -46))], 28)[1:]
rows = []
for i, b in enumerate(arm):
    tangent = (arm[min(i + 1, len(arm) - 1)] - arm[max(0, i - 1)]).normalized()
    a = tangent.cross(Z).normalized()
    up = a.cross(tangent)
    t = i / (len(arm) - 1)
    rows.append([b + x * a + y * up for x, y in rr(18 - t * 8, 13 - t * 2.6, 4.7, 6)])
loft("Forged brake lever", rows, black, 1.2)
ball("Lever ball", arm[-1], 9.2, black)
p = hc - Y * 130
rod("Throttle pivot", p - Y * 13, p + Y * 13, 21.4, plastic, 1.4)
plate(
    "Thumb throttle",
    p,
    X,
    Z,
    [(-11, 9), (2, 18), (23, 27), (45, 17), (54, 8), (48, 2), (25, 8), (7, 4)],
    24,
    black,
    2.4,
)
u = V((0.827, 0, -0.562)).normalized()
n = u.cross(Y)
a = p + V((30, 0, 18))
box("Thumb pad", a, u, Y, 47, 28, 9, 8, plastic, 2.5)
box("Throttle traction", a + n * 4.6, u, Y, 42, 24, 2.8, 6, grip, 1)
for i in range(-7, 8):
    b = a + u * i * 2.45 + n * 6
    rod("Thumb pad rib", b - Y * 8, b + Y * 8, 0.58, char, 0.2, 12)
prefix = "Instruments | "
for s in [-1, 1]:
    box("Isolator", hc + Z * 23 + Y * s * 18, X, Y, 27, 14, 15, 4, plastic, 2)
d = hc + Z * 42
v = V((-0.52, 0, 0.854)).normalized()
n = Y.cross(v)
box("Dash • capsule", d, Y, v, 93, 39, 33, 13, plastic, 4.7, nseg=6)
box("Dash • bezel", d + n * 16, Y, v, 89, 35, 3, 11, steel, 1)
box("Speedometer glass", d + n * 17.5, Y, v, 85, 31.8, 2.8, 9, screen, 1)
box("Rider display", d - n * 16, Y, v, 84, 31, 2.8, 9, screen, 0.8)
# Six luminous bars form the parked zero.
d += n * 18.98
for s in [-1, 1]:
    box("LCD digit", d + v * s * 8.7 + Y * s * 1.6, Y, v, 8.8, 1.7, 0.32, 0.7, digit, 0.1)
    for j in [-1, 1]:
        box(
            "LCD digit",
            d + Y * (s * 5 + j * 0.78) + v * j * 4.35,
            Y,
            (v + Y * 0.18).normalized(),
            1.75,
            7.65,
            0.32,
            0.7,
            digit,
            0.09,
        )
c = hc + V((39, 0, -31))
box("Headlamp foot", c - X * 14, X, Y, 32, 36, 23, 5, black, 3)
box("Light • housing", c, Y, Z, 97, 32, 33, 14, plastic, 4.3, nseg=6)
box("Light • bezel", c + X * 16, Y, Z, 90, 26, 4, 12, steel, 1.5)
box("Light • gasket", c + X * 17.6, Y, Z, 86, 23.5, 3, 10.5, dark, 1.2)
box("Light • diffuser", c + X * 19.1, Y, Z, 83, 20, 4, 9.5, opal, 1.8)
for i in [-1, 0, 1]:
    pt = c + X * 21 + Y * 22 * i
    rod("Headlight • projector", pt, pt + X * 1.5, 7.9, ice, 0.68, 40)
    ring("Collimator", pt + X * 0.65, X, 8.2, 0.42, opal, 48)
print("Controls complete", len(ext.objects), flush=True)
prefix = "Courier | "
# Parameterised padded shell. Arc length gives one continuous stitch path
# through the radiused corners and keeps the twill scale constant.
F = 127
L = 69
R = 31
A = R * pi / 2
P = 4 * (F + L + A)


def perimeter(s):
    s = s % P
    side = 1
    if s >= P / 2:
        s -= P / 2
        side = -1
    if s < F:
        x, y, a = L + R, s, 0
    elif s < F + A:
        a = (s - F) / R
        x, y = L + cos(a) * R, F + sin(a) * R
    elif s < F + A + 2 * L:
        x, y, a = L - (s - F - A), F + R, pi / 2
    elif s < F + 2 * A + 2 * L:
        a = pi / 2 + (s - F - A - 2 * L) / R
        x, y = -L + cos(a) * R, F + sin(a) * R
    else:
        x, y, a = -L - R, P / 2 - s, pi
    return side * x, side * y, side * cos(a), side * sin(a)


def bagpt(s, z, q=0):
    x, y, nx, ny = perimeter(s)
    t = max(0, min(1, (z - 642) / 248))
    u = sin(t * pi)
    ph = s * pi * 2 / P
    # Low broad bulges, with puckers pinched along the sewn edges.
    bulge = 3.3 * u * (0.45 + 0.55 * (cos(ph * 2) ** 2))
    k = abs(sin(ph * 2))
    depth = 0.54 * sin(9 * ph + z * 0.066) + 0.22 * sin(27 * ph - z * 0.136) + 0.24 * cos(13 * ph - z * 0.045)
    rumple = (
        0.65 * sin(z * 0.186 + 4 * sin(11 * ph)) + 0.68 * sin(z * 0.104 + 19 * ph) + 0.55 * cos(z * 0.18 - 8 * ph)
    ) * k**4
    bulge += u * (
        0.83 * depth + 0.49 * rumple + 0.27 * k * sin(0.17 * z + 3 * sin(0.088 * z + 17 * ph) + sin(22 * ph))
    )
    ss = min((s - F - 17) % (P / 2), (s + F + 17) % (P / 2), (-s - F - 17) % (P / 2), (-s + F + 17) % (P / 2))
    bulge -= 0.91 * exp(-ss * ss / 6) * (0.5 + 0.5 * u)
    if z < 654:
        bulge -= 7.5 * (1 - sqrt(max(0.0, 1 - ((654 - z) / 12) ** 2)))
    elif z > 895:
        bulge -= 0.078 * (z - 895)
    z += (0.43 * sin(ph * 4 + 0.12) + 0.27 * sin(ph * 11)) * (0.72 + 0.37 * u) + u * 0.32 * cos(ph * 5 + z * 0.09)
    return V((x + bagx + (bulge + q) * nx, y + (bulge + q) * ny, z))


def samples(n):
    return [P * i / n for i in range(n)]


def fabric(name, sections, m, n=360, closed=False, cap=True):
    uv = []
    rows = []
    for z, q in sections:
        rows.append([bagpt(s, z, q) for s in samples(n)])
        uv.extend([(s / P * 49, (z - 642) / 20) for s in samples(n)])
    return loft(name, rows, m, close=closed, cap=cap, uv=uv)


fabric(
    "Insulated main compartment",
    [(642, -3), (642.3, -0.5), (643, 0), (644.5, 0), (646, 0), (649, 0)]
    + [(z, 0) for z in steps(653, 884, 72)]
    + [(887, -0.35), (890, -2), (891, -3)],
    canvas,
)
fabric(
    "Zip overflap",
    [
        (890, -2.2),
        (892, -0.75),
        (897, 0.4),
        (903, 0.7),
        (912, 0.6),
        (917, 0.25),
        (919, -0.45),
        (921, -1.75),
        (923, -4.7),
    ],
    canvas,
)


def piping(name, z, q, r, m):
    return flow(name, [bagpt(s, z, q) for s in samples(360)], r, m, 10, True)


piping("Base binding", 645, 0.06, 1.55, welt)
piping("Base seam", 644, -0.12, 0.59, seam)
piping("Lid piping", 921, -1.3, 2.04, welt)
piping("Lid edge highlight", 921.65, 0.53, 0.32, thread)
# Pillow top, smooth over the foam and slightly drawn at its bound corners.
rows = []
uv = []
for off, z in [
    (4, 921),
    (4.1, 923),
    (4.7, 925),
    (6, 927.5),
    (8, 929.6),
    (11.5, 932.1),
    (16, 934.45),
    (22, 936.4),
    (31, 938.3),
    (44, 939.5),
    (60, 940.3),
    (77, 940.6),
    (91, 940.73),
]:
    row = []
    for s in samples(280):
        x, y, nx, ny = perimeter(s)
        a = s / P * 2 * pi
        xo = x * (1 - off / 100)
        yo = y * (1 - off / 158)
        zz = z + (0.4 * sin(4 * a + 0.12) + 0.29 * sin(11 * a)) * exp(-off / 16)
        row.append(V((xo + bagx, yo, zz)))
        uv.append((xo / 20, yo / 20))
    rows.append(row)
loft("Padded lid panel", rows, canvas, uv=np.array(uv))


def stitching(name, z, q, r, m, count=310, frac=0.68):
    dashes(name, [(bagpt(s, z, q), bagpt(s + P * frac / count, z, q)) for s in samples(count)], r, m)


stitching("Lid stitching", 917.5, 0.4, 0.23, thread)
stitching("Bottom topstitch", 648, 0.08, 0.24, thread)
fabric(
    "Reflective safety ribbon",
    [
        (673.2, 0.04),
        (673.34, 0.86),
        (673.75, 1.42),
        (675, 1.54),
        (680, 1.6),
        (686, 1.6),
        (691, 1.58),
        (697, 1.6),
        (702, 1.54),
        (704.7, 1.46),
        (705.3, 1),
        (705.35, -0.12),
        (704, -0.48),
        (690, -0.56),
        (675, -0.54),
    ],
    tape,
    closed=True,
)
for z in [675.5, 703.05]:
    piping("Ribbon hem", z, 1.53, 0.237, alloy)
    stitching("Retroreflective topstitch", z, 1.67, 0.33, sew, 278, 0.71)
for s in (F + 17, -F - 17, P / 2 - F - 17, P / 2 + F + 17):
    for z1, z2, q, r, m in [
        (643, 674, 0.4, 0.78, seam),
        (673, 705, 1.81, 0.52, steel),
        (705, 885, 0.4, 0.82, seam),
        (897, 920, 0.85, 0.68, seam),
    ]:
        flow("Panel join", [bagpt(s, z, q) for z in steps(z1, z2, max(12, int((z2 - z1) / 2)))], r, m, 9)
    dashes(
        "Panel seam thread",
        [(bagpt(s + 1.9, z, 0.23), bagpt(s + 1.9, z + 2, 0.23)) for z in range(710, 882, 3)],
        0.23,
        thread,
    )
fabric(
    "Zipper tape",
    [
        (882, -1),
        (882, 0.98),
        (883, 2.67),
        (885, 3.32),
        (890, 3.72),
        (895, 3.41),
        (896.6, 2.6),
        (897.6, 0.43),
        (896, -1.1),
        (887, -2),
    ],
    nylon,
    closed=True,
)
for z, q, r, m in [
    (883.4, 2.76, 0.91, black),
    (887, 3.68, 0.58, dark),
    (890, 3.65, 1.24, grip),
    (892.8, 3.82, 0.6, dark),
    (896.4, 2.95, 0.85, black),
]:
    piping("Zipper binding", z, q, r, m)
for z in [884.75, 895.1]:
    stitching("Zip stitching", z, 3.39, 0.23, char, 385)
for j in [-1, 1]:
    dashes(
        "Zip • interlocking coil",
        [
            (bagpt(s, 890 - j * 0.43, 4.08), bagpt(s + j * 0.38, 890 + j * 2.54, 3.9))
            for s in (i + (0.76 if j == 1 else 0) for i in samples(544))
        ],
        0.71,
        teeth,
        7,
    )
for s in [-1, 1]:
    p = bagpt(s * 8.4, 890, 5.25)
    box("Zip • slider carriage", p, Y, Z, 15.5, 11.5, 5.4, 4.8, slider, 1.15)
    box("Zip • bridge", p + X * 3.75 + Y * s * 2, Y, Z, 8, 5, 5, 2.1, black, 0.8)
    rod("Zip • barrel", p + X * 5 - Y * 6, p + X * 5 + Y * 6, 1.82, bolt, 0.4, 20)
    v = V((0.115, -s * 0.067, 1)).normalized()
    u = v.cross(X).normalized()
    center = p + X * 6.4 - v * 17 + Y * s * 1.65
    outline = [
        (5.15, 15),
        (6.65, -11),
        (6.5, -15),
        (5.8, -17.4),
        (4, -19),
        (1, -19.65),
        (-1, -19.65),
        (-4, -19),
        (-5.8, -17.4),
        (-6.5, -15),
        (-6.65, -11),
        (-5.15, 15),
        (-4.92, 17.84),
        (-3.44, 19.3),
        (0, 19.96),
        (3.44, 19.3),
        (4.92, 17.84),
    ]
    cutout(
        "Zip • pierced pull",
        center,
        u,
        v,
        [outline[::-1], circle(4.17, 32, 0, -12.84), circle(2.93, 28, 0, 14.25)],
        2.7,
        slider,
        0.47,
    )
    flow(
        "Zip • slider link",
        [
            p + Y * s * 1.65 + V((3, 0, 1)),
            p + Y * s * 1.65 + V((7.9, 0, 1)),
            p + Y * s * 1.65 + V((8.5, 0, -2.6)),
            p + Y * s * 1.65 + V((4, 0, -2.6)),
        ],
        1.12,
        steel,
        10,
    )
# Webbing deflects away from the shell and through the buckle slots.
for s in [-1, 1]:
    normal = Y * s

    def strap(name, profile):
        rows = []
        uv = []
        for z, y in profile:
            rows.append([V((bagx + x, (y + dy) * s, z)) for x, dy in rr(31, 2.65, 1.16, 4)])
            uv.extend([(x / 20, z / 20) for x, dy in rr(31, 2.65, 1.16, 4)])
        loft(name, rows, nylon, uv=np.asarray(uv))
        for (z, y), (z2, y2) in zip(profile, profile[1:]):
            if z2 - z < 5:
                continue
            dashes(
                "Webbing ribs",
                [
                    (
                        V((bagx - 14.6, s * (y + (y2 - y) * (a - z) / (z2 - z) + 1.32), a)),
                        V((bagx + 14.6, s * (y + (y2 - y) * (a - z) / (z2 - z) + 1.32), a)),
                    )
                    for a in steps(z, z2, int((z2 - z) * 1.12) + 1)
                ],
                0.148,
                grip,
            )

    strap(
        "Compression strap • lower",
        [
            (703, 159),
            (707, 161.5),
            (723, 162.4),
            (758, 162.55),
            (767, 163.7),
            (774, 167.1),
            (781, 168),
            (786, 166),
        ],
    )
    strap(
        "Compression strap • upper",
        [(825, 166), (834, 167.9), (841, 166.8), (850, 163.1), (874, 161.55), (880, 161.15), (885, 159.9)],
    )
    p = V((bagx, 168 * s, 806))
    for dz in [-23, 23]:
        box("Buckle • keeper", p + Z * dz, X, Z, 40, 15, 10, 4, plastic, 2)
        box("Buckle • webbing slot", p + Z * dz + normal * 5, X, Z, 32.3, 7.3, 2, 2, dark, 0.82)
        box("Buckle • folded return", p + Z * dz + normal * 5.9, X, Z, 30, 4, 2.8, 1.6, grip, 1)
    box("Buckle • tongue", p - normal * 1.4, X, Z, 36, 38, 9, 7, black, 1.7)
    half = [
        (20, 19),
        (20, 12),
        (19.3, 10),
        (16, 8),
        (14.5, 5),
        (14.1, 1),
        (14.4, -4),
        (15.5, -7),
        (17.8, -9),
        (20, -10),
        (20, -18),
    ]
    plate(
        "Buckle • contoured body",
        p + normal * 2,
        X,
        Z,
        half + [(-x, z) for x, z in half[::-1]],
        10.9,
        plastic,
        1.8,
    )
    for i in [-1, 1]:
        box("Buckle • release pad", p + X * i * 17.8 + normal * 0.1, X, Z, 6.7, 14.5, 9, 3.1, char, 1.43)
print("Bag finished", len(ext.objects), flush=True)


# Save and export before creating the temporary photographic stage.
def finish_fillets():
    # Collapse tiny bevel corners before writing out the meshes. Keep all
    # other objects parametric, with their original modifier stacks.
    deps = bpy.context.evaluated_depsgraph_get()
    pending = []
    for o in sc.objects:
        if not o.modifiers:
            continue
        obj = o.evaluated_get(deps)
        data = obj.data
        data.calc_loop_triangles()
        area = np.empty(len(data.loop_triangles), dtype="f")
        data.loop_triangles.foreach_get("area", area)
        if np.min(area) < 1.0e-14:
            pending.append((o, bpy.data.meshes.new_from_object(obj)))
    for o, data in pending:
        old = o.data
        o.modifiers.clear()
        o.data = data
        bpy.data.meshes.remove(old)
        bm = bmesh.new()
        bm.from_mesh(data)
        bmesh.ops.remove_doubles(bm, verts=bm.verts[:], dist=1.5e-6)
        bmesh.ops.dissolve_degenerate(bm, edges=bm.edges[:], dist=2e-7)
        bmesh.ops.triangulate(bm, faces=[f for f in bm.faces if len(f.verts) > 4], ngon_method="BEAUTY")
        bmesh.ops.dissolve_degenerate(bm, edges=bm.edges[:], dist=1e-7)
        bm.normal_update()
        bm.to_mesh(data)
        bm.free()
        data.update()
        w = o.modifiers.new("Face-weighted normals", "WEIGHTED_NORMAL")
        w.keep_sharp = True
    print("Fillets resolved", len(pending), flush=True)


finish_fillets()
sc.name = "Delivery Scooter"
sc.view_settings.view_transform = "Khronos PBR Neutral"
sc.render.resolution_x = 1600
sc.render.resolution_y = 1600
sc.render.resolution_percentage = 100
bpy.context.preferences.filepaths.save_version = 0
for screenlayout in bpy.data.screens:
    for area in screenlayout.areas:
        if area.type == "VIEW_3D":
            space = area.spaces.active
            space.region_3d.view_location = (0, 0, 0.6)
            space.region_3d.view_distance = 2.22
            space.region_3d.view_rotation = V((-1, -1.25, -0.37)).to_track_quat("-Z", "Y")
            space.overlay.show_overlays = False
            space.clip_start = 0.001
            space.shading.type = "SOLID"
            space.shading.color_type = "MATERIAL"
            space.shading.light = "STUDIO"
            space.shading.show_cavity = True
            space.shading.cavity_type = "BOTH"
            space.shading.curvature_ridge_factor = 0.55
            space.shading.curvature_valley_factor = 0.67
bpy.context.view_layer.update()
bpy.ops.file.pack_all()
bpy.ops.wm.save_as_mainfile(filepath=str(root / "car.blend"), compress=True)
result = bpy.ops.export_scene.gltf(
    filepath=str(root / "car.glb"),
    export_format="GLB",
    export_yup=True,
    export_hierarchy_full_collections=True,
    export_apply=True,
    export_normals=True,
    export_texcoords=True,
    export_materials="EXPORT",
    export_tangents=False,
    export_animations=False,
    export_cameras=False,
    export_lights=False,
)
assert result == {"FINISHED"}
