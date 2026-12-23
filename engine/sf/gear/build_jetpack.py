"""The jetpack worn in San Francisco (#2451), built, painted and exported whole by Blender 4.2:

  blender -b --factory-startup --python-exit-code 1 -P engine/sf/gear/build_jetpack.py -- --out engine/sf/weapons/jetpack.glb
      [--body body.obj] [--size 1024] [--samples 24] [--render folder] [--no-bake]

It stands in the wearer's chest frame (`Person.chest`, engine/page/people.ts): the origin is their upper spine, +X their
right, +Z up, and -Y behind them (the exporter turns that to glTF's +Y up, -Z ahead). Metres.

What moves is a top node of its own, with its origin on the axis it moves about, and engine/page/jetpack-pack.ts moves it:
  Body               shell, spine, harness
  FanL, FanR         the intake fans, about their own Z
  NozzleL, NozzleR   the nozzles on their gimbals: tilted to steer, opened by thrust, and the heat inside glows
  FinL, FinR         fins that lie round the nacelles and swing out about their hinge (Z). They are made folded.
  Charge1 .. Charge5 the strip that says how much boost there is, from the bottom
`--case` makes the open flight case it is found in instead (jetpack-case.glb): Body, and Lamp, the strobe on its mast. It
stands on the ground, its front to -Y, and the pack stands in it as `CASE` in games/voxels-world/places/sf/features/jetpack-find.ts says.
`--body` is the wearer's own body in that frame, for the harness to lie on (scripts beside it say how it was measured).
"""
import argparse
import math
import os
import sys

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector

args = argparse.ArgumentParser()
args.add_argument('--out', required=True)
args.add_argument('--body', default='')
args.add_argument('--size', type=int, default=1024)
args.add_argument('--samples', type=int, default=24)
args.add_argument('--render', default='')
args.add_argument('--no-bake', action='store_true')
args.add_argument('--case', action='store_true', help='the flight case it is found in, instead')
A = args.parse_args(sys.argv[sys.argv.index('--') + 1:])

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

# Where things are. The wearer's back is 13 cm behind their spine.
BACK = -0.13
NX, NY = 0.155, -0.252            # a nacelle's axis: across, behind
NOZZLE_Z = -0.262                 # the gimbals
FAN_Z = 0.138
FIN_R = 0.0975                    # the fins' own radius about the nacelle
TAU = math.tau


# ── Paint ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
class Paint:
    """A material as three things worked out at each point of the surface: colour, roughness, metal."""

    def __init__(self, name, colour, rough, metal=0.0, wear=0.0, under=(0.32, 0.33, 0.35), grime=0.35, heat=False, emit=None, brushed=0.0, lines=None):
        self.mat = m = bpy.data.materials.new(name)
        m.use_nodes = True
        self.emit = emit
        nt = self.nt = m.node_tree
        nt.nodes.clear()
        n = nt.nodes.new
        self.out = n('ShaderNodeOutputMaterial')
        self.bsdf = n('ShaderNodeBsdfPrincipled')
        rgb = n('ShaderNodeRGB'); rgb.outputs[0].default_value = (*colour, 1)
        col = rgb.outputs[0]
        geo = n('ShaderNodeNewGeometry')
        coord = n('ShaderNodeTexCoord')
        ro = n('ShaderNodeValue'); ro.outputs[0].default_value = rough
        rou = ro.outputs[0]
        me = n('ShaderNodeValue'); me.outputs[0].default_value = metal
        met = me.outputs[0]

        def mix(fac, a, b, mode='MIX'):
            x = n('ShaderNodeMix'); x.data_type = 'RGBA'; x.blend_type = mode
            (nt.links.new(fac, x.inputs[0]) if not isinstance(fac, float) else setattr(x.inputs[0], 'default_value', fac))
            nt.links.new(a, x.inputs[6])
            (nt.links.new(b, x.inputs[7]) if not isinstance(b, tuple) else setattr(x.inputs[7], 'default_value', (*b, 1)))
            return x.outputs[2]

        def fmix(fac, a, b):
            x = n('ShaderNodeMix'); x.data_type = 'FLOAT'
            nt.links.new(fac, x.inputs[0]); nt.links.new(a, x.inputs[2])
            (nt.links.new(b, x.inputs[3]) if not isinstance(b, float) else setattr(x.inputs[3], 'default_value', b))
            return x.outputs[0]

        def ramp(src, stops):
            r = n('ShaderNodeValToRGB'); e = r.color_ramp.elements
            while len(e) < len(stops): e.new(0.5)
            for i, (p, c) in enumerate(stops): e[i].position = p; e[i].color = (*c, 1) if isinstance(c, tuple) else (c, c, c, 1)
            nt.links.new(src, r.inputs[0]); return r.outputs[0]

        def noise(scale, detail=4.0, stretch=None):
            t = n('ShaderNodeTexNoise'); t.inputs['Scale'].default_value = scale; t.inputs['Detail'].default_value = detail
            src = coord.outputs['Object']
            if stretch:
                mp = n('ShaderNodeMapping'); mp.inputs['Scale'].default_value = stretch; nt.links.new(src, mp.inputs[0]); src = mp.outputs[0]
            nt.links.new(src, t.inputs[0]); return t.outputs[0]

        if lines:  # what is painted by where it is: (axis, from, to, colour) bands, metres in the part's own space
            sep = n('ShaderNodeSeparateXYZ'); nt.links.new(coord.outputs['Object'], sep.inputs[0])
            for axis, lo, hi, c in lines:
                g = n('ShaderNodeMath'); g.operation = 'GREATER_THAN'; nt.links.new(sep.outputs[axis], g.inputs[0]); g.inputs[1].default_value = lo
                l = n('ShaderNodeMath'); l.operation = 'LESS_THAN'; nt.links.new(sep.outputs[axis], l.inputs[0]); l.inputs[1].default_value = hi
                k = n('ShaderNodeMath'); k.operation = 'MULTIPLY'; nt.links.new(g.outputs[0], k.inputs[0]); nt.links.new(l.outputs[0], k.inputs[1])
                col = mix(k.outputs[0], col, c)
        if heat:  # titanium that has been hot: straw, then violet, then blue towards its mouth
            sep = n('ShaderNodeSeparateXYZ'); nt.links.new(coord.outputs['Object'], sep.inputs[0])
            mr = n('ShaderNodeMapRange'); nt.links.new(sep.outputs[2], mr.inputs[0])
            mr.inputs[1].default_value = 0.0; mr.inputs[2].default_value = -0.125
            wob = n('ShaderNodeMath'); wob.operation = 'MULTIPLY_ADD'; nt.links.new(noise(30.0), wob.inputs[0]); wob.inputs[1].default_value = 0.16; nt.links.new(mr.outputs[0], wob.inputs[2])
            col = ramp(wob.outputs[0], [(0.10, colour), (0.42, (0.50, 0.36, 0.20)), (0.62, (0.30, 0.16, 0.30)), (0.82, (0.10, 0.14, 0.36)), (1.0, (0.10, 0.10, 0.12))])
        if brushed:
            col = mix(1.0, col, ramp(noise(9.0, 2.0, (1, 1, 40)), [(0.35, 1.0 - brushed), (0.65, 1.0)]), 'MULTIPLY')
        # Grime where the light does not get, and paint rubbed off the edges.
        ao = n('ShaderNodeAmbientOcclusion'); ao.samples = 16; ao.inputs['Distance'].default_value = 0.05
        occl = ramp(ao.outputs['AO'], [(0.0, 1.0 - grime * 1.6 if grime < 0.6 else 0.05), (0.85, 1.0)])
        spots = ramp(noise(14.0, 6.0), [(0.38, 1.0 - grime * 0.45), (0.62, 1.0)])
        col = mix(1.0, col, occl, 'MULTIPLY'); col = mix(1.0, col, spots, 'MULTIPLY')
        rn = n('ShaderNodeMath'); rn.operation = 'MULTIPLY_ADD'; nt.links.new(noise(22.0, 5.0), rn.inputs[0]); rn.inputs[1].default_value = 0.22; add = n('ShaderNodeMath'); add.operation = 'SUBTRACT'
        nt.links.new(rou, add.inputs[0]); add.inputs[1].default_value = 0.11; nt.links.new(add.outputs[0], rn.inputs[2]); rou = rn.outputs[0]
        if wear:
            bev = n('ShaderNodeBevel'); bev.samples = 8; bev.inputs['Radius'].default_value = 0.0035
            dot = n('ShaderNodeVectorMath'); dot.operation = 'DOT_PRODUCT'; nt.links.new(bev.outputs[0], dot.inputs[0]); nt.links.new(geo.outputs['Normal'], dot.inputs[1])
            edge = ramp(dot.outputs['Value'], [(0.80, 1.0), (0.985, 0.0)])
            chip = n('ShaderNodeMath'); chip.operation = 'MULTIPLY'; nt.links.new(edge, chip.inputs[0]); nt.links.new(ramp(noise(55.0, 5.0), [(0.46 - wear * 0.10, 0.0), (0.56 - wear * 0.10, 1.0)]), chip.inputs[1])
            col = mix(chip.outputs[0], col, under); rou = fmix(chip.outputs[0], rou, 0.38); met = fmix(chip.outputs[0], met, 0.9)
        self.sockets = {'colour': col, 'rough': rou, 'metal': met}
        self.show()

    def show(self):
        nt = self.nt
        nt.links.new(self.sockets['colour'], self.bsdf.inputs['Base Color'])
        nt.links.new(self.sockets['rough'], self.bsdf.inputs['Roughness'])
        nt.links.new(self.sockets['metal'], self.bsdf.inputs['Metallic'])
        if self.emit:
            self.bsdf.inputs['Emission Color'].default_value = (*self.emit[0], 1); self.bsdf.inputs['Emission Strength'].default_value = self.emit[1]
        nt.links.new(self.bsdf.outputs[0], self.out.inputs[0])

    def bake(self, what, image):
        nt = self.nt
        em = nt.nodes.get('bake') or nt.nodes.new('ShaderNodeEmission'); em.name = 'bake'
        for l in list(em.inputs[0].links): nt.links.remove(l)
        if what == 'mask': em.inputs[0].default_value = (1, 1, 1, 1)
        elif what == 'colour': nt.links.new(self.sockets['colour'], em.inputs[0])
        else:  # glTF: green is rough, blue is metal
            c = nt.nodes.get('orm') or nt.nodes.new('ShaderNodeCombineColor'); c.name = 'orm'
            nt.links.new(self.sockets['rough'], c.inputs[1]); nt.links.new(self.sockets['metal'], c.inputs[2]); nt.links.new(c.outputs[0], em.inputs[0])
        nt.links.new(em.outputs[0], self.out.inputs[0])
        t = nt.nodes.get('to') or nt.nodes.new('ShaderNodeTexImage'); t.name = 'to'; t.image = image; nt.nodes.active = t


ORANGE = (0.62, 0.075, 0.018)     # the bridge's own, linear
SHELL = Paint('shell', (0.66, 0.65, 0.61), 0.42, wear=1.0, grime=0.30)
ACCENT = Paint('accent', ORANGE, 0.40, wear=1.0, grime=0.30)
GRAPHITE = Paint('graphite', (0.030, 0.032, 0.036), 0.55, 0.15, wear=0.7, under=(0.35, 0.36, 0.38), grime=0.30)
STEEL = Paint('steel', (0.42, 0.42, 0.43), 0.34, 1.0, grime=0.45, brushed=0.22)
DARK = Paint('dark', (0.012, 0.012, 0.014), 0.75, 0.2, grime=0.6)
TITAN = Paint('titan', (0.44, 0.42, 0.40), 0.30, 1.0, heat=True, grime=0.35, brushed=0.12)
WEB = Paint('web', (0.020, 0.021, 0.024), 0.88, grime=0.35)
PAD = Paint('pad', (0.035, 0.036, 0.040), 0.95, grime=0.45)
BRASS = Paint('brass', (0.62, 0.42, 0.16), 0.30, 1.0, grime=0.45)
INK = Paint('ink', (0.030, 0.032, 0.036), 0.5, grime=0.1)
# (What glows is told by a factor and no texture, so that the page can turn it up and down. The colours are of light.)
HEAT = Paint('heat', (0.02, 0.02, 0.02), 0.8, emit=((1.0, 0.30, 0.06), 1.0))
LED = Paint('led', (0.03, 0.05, 0.05), 0.25, emit=((0.10, 0.85, 1.0), 1.0))
PORT = Paint('port', (0.05, 0.01, 0.01), 0.25, emit=((1.0, 0.05, 0.03), 1.0))
STARBOARD = Paint('starboard', (0.01, 0.05, 0.02), 0.25, emit=((0.05, 1.0, 0.25), 1.0))
BEACON = Paint('beacon', (0.08, 0.03, 0.01), 0.2, emit=((1.0, 0.36, 0.05), 1.0))
GLOWS = (HEAT, LED, PORT, STARBOARD, BEACON)


# ── Shapes ────────────────────────────────────────────────────────────────────────────────────────────────────────────
parts = {}


def put(part, name, bm, paint, bevel=0.0, segments=1, angle=35.0, at=(0, 0, 0), weighted=True):
    """A made shape into `part`, whose origin is the part's own."""
    me = bpy.data.meshes.new(name)
    bm.normal_update(); bm.to_mesh(me); bm.free()
    ob = bpy.data.objects.new(name, me); scene.collection.objects.link(ob)
    ob.location = at
    me.materials.append(paint.mat)
    if bevel:
        b = ob.modifiers.new('bevel', 'BEVEL'); b.width = bevel; b.segments = segments; b.limit_method = 'ANGLE'; b.angle_limit = math.radians(angle); b.harden_normals = False
    ob['smooth'] = angle
    ob['weighted'] = weighted
    parts.setdefault(part, []).append(ob)
    return ob


def lathe(profile, around=40, start=0.0, sweep=TAU, close=False):
    """A profile of (radius, height) turned about Z. `close`: the profile's end joins its start (a wall with a thickness)."""
    bm = bmesh.new(); full = abs(sweep - TAU) < 1e-6; n = around if full else around + 1
    rows = [[bm.verts.new((r * math.cos(start + sweep * i / around), r * math.sin(start + sweep * i / around), z)) for i in range(n)] for r, z in profile]
    pairs = list(zip(rows, rows[1:])) + ([(rows[-1], rows[0])] if close else [])
    for a, b in pairs:
        for i in range(around):
            j = (i + 1) % n
            q = [a[i], a[j], b[j], b[i]]
            if len({v.co.to_tuple(7) for v in q}) >= 3:
                try: bm.faces.new(q)
                except ValueError: pass
    if not full and close:
        for k in (0, -1):
            f = [row[k] for row in rows]
            bm.faces.new(f if k else list(reversed(f)))
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-6)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def box(size, at=(0, 0, 0), turn=None):
    bm = bmesh.new(); bmesh.ops.create_cube(bm, size=1.0)
    m = Matrix.Translation(at) @ (turn.to_4x4() if turn else Matrix()) @ Matrix.Diagonal((*size, 1))
    bm.transform(m); return bm


def loft(sections, around=32, cap=True):
    """Sections of (height, middle, half width, half depth, squareness): a superellipse each, joined."""
    bm = bmesh.new(); rows = []
    for z, (cx, cy), hw, hd, p in sections:
        row = []
        for i in range(around):
            t = TAU * i / around; c, s = math.cos(t), math.sin(t)
            row.append(bm.verts.new((cx + hw * math.copysign(abs(c) ** (2 / p), c), cy + hd * math.copysign(abs(s) ** (2 / p), s), z)))
        rows.append(row)
    for a, b in zip(rows, rows[1:]):
        for i in range(around): bm.faces.new((a[i], a[(i + 1) % around], b[(i + 1) % around], b[i]))
    if cap: bm.faces.new(list(reversed(rows[0]))); bm.faces.new(rows[-1])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def tube(points, radius, around=8, ribs=0.0, step=0.010):
    """A hose along a smooth line through `points`; `ribs`: how much its radius goes up and down along it."""
    pts = [Vector(p) for p in points]; line = []
    for i in range(len(pts) - 1):
        p0, p1, p2, p3 = pts[max(0, i - 1)], pts[i], pts[i + 1], pts[min(len(pts) - 1, i + 2)]
        n = max(3, int((p2 - p1).length / step))
        for k in range(n + (i == len(pts) - 2)):
            t = k / n
            line.append(0.5 * ((2 * p1) + (p2 - p0) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t * t + (3 * p1 - p0 - 3 * p2 + p3) * t ** 3))
    bm = bmesh.new(); rows = []; side = None
    for i, p in enumerate(line):
        d = (line[min(i + 1, len(line) - 1)] - line[max(i - 1, 0)]).normalized()
        side = (d.orthogonal() if side is None else side - d * side.dot(d)).normalized(); over = d.cross(side)
        r = radius * (1 + (ribs if i % 2 else 0.0))
        rows.append([bm.verts.new(p + (side * math.cos(TAU * k / around) + over * math.sin(TAU * k / around)) * r) for k in range(around)])
    for a, b in zip(rows, rows[1:]):
        for k in range(around): bm.faces.new((a[k], a[(k + 1) % around], b[(k + 1) % around], b[k]))
    bm.faces.new(list(reversed(rows[0]))); bm.faces.new(rows[-1])
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return bm


def bolt(part, at, out, r=0.0042, paint=STEEL):
    bm = bmesh.new(); bmesh.ops.create_cone(bm, cap_ends=True, segments=6, radius1=r, radius2=r * 0.82, depth=r * 0.9)
    bmesh.ops.delete(bm, geom=[f for f in bm.faces if f.normal.z < -0.9], context='FACES_ONLY')
    bm.transform(Matrix.Translation(at) @ Vector(out).to_track_quat('Z', 'Y').to_matrix().to_4x4())
    put(part, 'bolt', bm, paint, angle=30)


# ── The case ──────────────────────────────────────────────────────────────────────────────────────────────────────────
def build_case():
    """A flight case on end, its lid swung open to one side: foam cut to the pack, corners of steel, and a strobe on a mast."""
    W, D, H, T = 0.74, 0.40, 0.92, 0.018          # across, deep (the lid has a third as much more), high, how thick a wall is
    for x, y, sx, sy in ((0, D / 2 - T / 2, W, T), (-W / 2 + T / 2, 0, T, D), (W / 2 - T / 2, 0, T, D)):
        put('Body', 'wall', box((sx, sy, H), (x, y, H / 2)), GRAPHITE, 0.003)
    for z in (T / 2, H - T / 2): put('Body', 'wall', box((W, D, T), (0, 0, z)), GRAPHITE, 0.003)
    # The foam, and the pack's own shape pressed into it: two rounds and a waist.
    put('Body', 'foam', box((W - 2 * T, 0.05, H - 2 * T), (0, D / 2 - T - 0.025, H / 2)), PAD, 0.004)
    for sx in (-1, 1):
        put('Body', 'foam', box((0.075, D - T - 0.03, H - 2 * T), (sx * (W / 2 - T - 0.0375), 0.0, H / 2)), PAD, 0.010)
        put('Body', 'foam foot', box((0.24, D - 0.09, 0.10), (sx * 0.17, 0.02, T + 0.05)), PAD, 0.010)
    # Its edges are angled steel, its corners balls of it.
    for sx in (-1, 1):
        for sy in (-1, 1):
            put('Body', 'edge', box((0.026, 0.026, H - 0.06), (sx * (W / 2 - 0.009), sy * (D / 2 - 0.009), H / 2)), STEEL, 0.003)
            for z in (0.012, H - 0.012): put('Body', 'corner', lathe([(0, 0.032), (0.018, 0.028), (0.030, 0.014), (0.033, 0.0), (0.030, -0.014), (0.018, -0.028), (0, -0.032)], 14), STEEL, at=(sx * (W / 2 - 0.012), sy * (D / 2 - 0.012), z))
    for z in (0.009, H - 0.009):
        for sy in (-1, 1): put('Body', 'edge', box((W - 0.06, 0.026, 0.026), (0, sy * (D / 2 - 0.009), z)), STEEL, 0.003)
        for sx in (-1, 1): put('Body', 'edge', box((0.026, D - 0.06, 0.026), (sx * (W / 2 - 0.009), 0, z)), STEEL, 0.003)
    # The lid, hinged on the left of whoever faces it, swung right round and a little back.
    a = math.radians(-112); hinge = Vector((-W / 2, -D / 2, 0)); LD = 0.13
    def lid(name, size, at, paint, bevel=0.003):
        bm = box(size, at); bm.transform(Matrix.Translation(hinge) @ Matrix.Rotation(a, 4, 'Z')); return put('Body', name, bm, paint, bevel)
    lid('lid', (W, T, H), (W / 2, -LD + T / 2, H / 2), GRAPHITE)
    for x in (T / 2, W - T / 2): lid('lid side', (T, LD, H), (x, -LD / 2, H / 2), GRAPHITE)
    for z in (T / 2, H - T / 2): lid('lid end', (W, LD, T), (W / 2, -LD / 2, z), GRAPHITE)
    for z in (0.009, H - 0.009): lid('lid edge', (W - 0.02, 0.026, 0.026), (W / 2, -0.012, z), STEEL)
    for x in (0.009, W - 0.009): lid('lid edge', (0.026, 0.026, H - 0.02), (x, -0.012, H / 2), STEEL)
    lid('lid foam', (W - 2 * T, 0.045, H - 2 * T), (W / 2, -LD + T + 0.0225, H / 2), PAD, 0.006)
    lid('card', (0.30, 0.004, 0.20), (W / 2, -LD + T + 0.047, H * 0.62), SHELL, 0.0)
    for x in (W * 0.3, W * 0.7): lid('catch', (0.05, 0.020, 0.07), (x, -LD - 0.006, H * 0.5), STEEL)
    # What is written: on the card in the lid, and across the case's back and side.
    def text(words_, size, at, turn, paint):
        c = bpy.data.curves.new('words', 'FONT'); c.body = words_; c.size = size; c.align_x = 'CENTER'; c.align_y = 'CENTER'; c.resolution_u = 2; c.space_line = 1.1
        o = bpy.data.objects.new('words', c); scene.collection.objects.link(o)
        m = bpy.data.meshes.new_from_object(o.evaluated_get(bpy.context.evaluated_depsgraph_get())); bpy.data.objects.remove(o)
        b = bmesh.new(); b.from_mesh(m); b.transform(turn @ Matrix.Translation(at) @ Matrix.Rotation(math.pi / 2, 4, 'X')); put('Body', 'words', b, paint, angle=60)
    inlid = Matrix.Translation(hinge) @ Matrix.Rotation(a, 4, 'Z') @ Matrix.Rotation(math.pi, 4, 'Z')
    text('VW-1\nTEST ARTICLE', 0.040, (-W / 2, LD - T - 0.0505, H * 0.66), inlid, INK)
    text('do NOT fly off the bridge', 0.017, (-W / 2, LD - T - 0.0505, H * 0.565), inlid, ACCENT)
    text('VW-1', 0.17, (0, -D / 2 - 0.0008, H * 0.60), Matrix.Rotation(math.pi, 4, 'Z'), SHELL)
    # A stripe round it, and feet.
    for sx in (-1, 1): put('Body', 'stripe', box((0.004, D - 0.05, 0.06), (sx * (W / 2 + 0.0005), 0, H * 0.24)), ACCENT)
    put('Body', 'stripe', box((W - 0.05, 0.004, 0.06), (0, D / 2 + 0.0005, H * 0.24)), ACCENT)
    # The strobe: a mast of three draws at the back corner, a cage and a lens. It stands half a metre over the balcony's
    # handrail (landmark-baker/src/bridge.rs `railing`, 1.35 m), or whoever comes along the sidewalk has the rail before the light.
    mx, my, UP = W / 2 - 0.05, D / 2 - 0.05, 0.55
    put('Body', 'mast', lathe([(0.016, 0), (0.016, 0.02), (0.012, 0.026), (0.012, 0.34), (0.0145, 0.345), (0.0145, 0.365), (0.0095, 0.37), (0.0095, 0.66), (0.012, 0.665), (0.012, 0.685), (0.007, 0.69), (0.007, 0.40 + UP), (0.030, 0.405 + UP), (0.030, 0.425 + UP), (0, 0.425 + UP)], 16), STEEL, at=(mx, my, H))
    for k in range(4):
        t = TAU * k / 4; put('Body', 'cage', tube([(math.cos(t) * 0.031, math.sin(t) * 0.031, 0.42 + UP), (math.cos(t) * 0.036, math.sin(t) * 0.036, 0.47 + UP), (math.cos(t) * 0.022, math.sin(t) * 0.022, 0.515 + UP), (0, 0, 0.525 + UP)], 0.0026, 6), GRAPHITE, at=(mx, my, H))
    put('Lamp', 'lens', lathe([(r, z + UP) for r, z in ((0.026, 0.425), (0.028, 0.45), (0.025, 0.48), (0.014, 0.500), (0, 0.505))], 20), BEACON, at=(mx, my, H))


def build_pack():
    global body
    # ── The body ──────────────────────────────────────────────────────────────────────────────────────────────────────────
    # Against the back: a pad, a plate over it, and a frame the rest is hung on.
    put('Body', 'pad', loft([(-0.30, (0, BACK - 0.004), 0.120, 0.016, 5), (-0.27, (0, BACK - 0.008), 0.150, 0.020, 5), (-0.05, (0, BACK - 0.004), 0.158, 0.020, 5), (0.10, (0, BACK + 0.004), 0.150, 0.020, 5), (0.15, (0, BACK + 0.010), 0.118, 0.016, 5)]), PAD, 0.004)
    put('Body', 'plate', loft([(-0.285, (0, BACK - 0.030), 0.108, 0.007, 6), (-0.25, (0, BACK - 0.030), 0.146, 0.008, 6), (0.09, (0, BACK - 0.024), 0.150, 0.008, 6), (0.145, (0, BACK - 0.018), 0.112, 0.007, 6)]), GRAPHITE, 0.002)
    for z in (-0.19, 0.045):
        put('Body', 'crossbar', box((0.30, 0.020, 0.030), (0, BACK - 0.046, z)), STEEL, 0.005)
        for sx in (-1, 1):
            # A pylon out to the nacelle, thick in the middle and thin at its edges.
            put('Body', 'pylon', loft([(-0.045, (0, 0), 0.044, 0.006, 2.4), (0.0, (0, 0), 0.044, 0.014, 2.4), (0.045, (0, 0), 0.044, 0.006, 2.4)], 24), GRAPHITE, 0.0015, at=(sx * 0.082, NY + 0.022, z))
            bolt('Body', (sx * 0.135, BACK - 0.058, z), (0, -1, 0), 0.006)

    # The spine: a shell in two halves with a seam, a dark waist between them, and the strip down its middle.
    S = NY - 0.004
    put('Body', 'spine low', loft([(-0.255, (0, S + 0.028), 0.034, 0.030, 3.4), (-0.235, (0, S + 0.022), 0.050, 0.044, 3.6), (-0.12, (0, S + 0.012), 0.062, 0.062, 3.8), (-0.052, (0, S + 0.010), 0.064, 0.066, 3.8)]), SHELL, 0.0025)
    put('Body', 'spine waist', loft([(-0.060, (0, S + 0.012), 0.058, 0.058, 3.8), (-0.030, (0, S + 0.012), 0.058, 0.058, 3.8)]), DARK)
    put('Body', 'spine high', loft([(-0.038, (0, S + 0.010), 0.064, 0.066, 3.8), (0.06, (0, S + 0.012), 0.064, 0.064, 3.8), (0.135, (0, S + 0.026), 0.054, 0.050, 3.6), (0.168, (0, S + 0.040), 0.036, 0.030, 3.2)]), SHELL, 0.0025)
    rear = S + 0.010 - 0.066
    # What the strip is let into, and its five lamps (made at the foot, below).
    put('Body', 'strip bed', box((0.030, 0.012, 0.150), (0, rear + 0.002, 0.040)), GRAPHITE, 0.003)
    put('Body', 'badge', box((0.074, 0.010, 0.034), (0, rear + 0.007, -0.094)), ACCENT, 0.003)
    txt = bpy.data.curves.new('mark', 'FONT'); txt.body = 'VW-1'; txt.size = 0.025; txt.align_x = 'CENTER'; txt.align_y = 'CENTER'; txt.extrude = 0.0006
    tob = bpy.data.objects.new('mark', txt); scene.collection.objects.link(tob)
    tm = bpy.data.meshes.new_from_object(tob.evaluated_get(bpy.context.evaluated_depsgraph_get())); bpy.data.objects.remove(tob)
    bm = bmesh.new(); bm.from_mesh(tm); bm.transform(Matrix.Translation((0, rear + 0.0016, -0.094)) @ Matrix.Rotation(math.pi / 2, 4, 'X')); put('Body', 'mark', bm, SHELL, angle=30)


    def words(text, size, paint, at, r, a, z):
        """Stencilled on the shell round the upright through `at`, `r` out, at angle `a`."""
        c = bpy.data.curves.new('words', 'FONT'); c.body = text; c.size = size; c.align_x = 'CENTER'; c.align_y = 'CENTER'; c.resolution_u = 2; c.space_character = 1.15
        o = bpy.data.objects.new('words', c); scene.collection.objects.link(o)
        m = bpy.data.meshes.new_from_object(o.evaluated_get(bpy.context.evaluated_depsgraph_get())); bpy.data.objects.remove(o)
        b = bmesh.new(); b.from_mesh(m)
        for v in b.verts: t = a + v.co.x / r; v.co = Vector((r * math.cos(t), r * math.sin(t), z + v.co.y))
        put('Body', 'words', b, paint, at=(at[0], at[1], 0), angle=60)


    for i in range(5):  # Slats low on the spine.
        put('Body', 'slat', box((0.066 - i * 0.004, 0.010, 0.006), (0, rear + 0.011 + i * 0.0035, -0.140 - i * 0.017), Matrix.Rotation(-0.5, 3, 'X')), DARK, 0.0015)
    for sx in (-1, 1):
        for z in (-0.066, -0.024, 0.10): bolt('Body', (sx * 0.049, rear + 0.0085, z), (sx * 0.3, -1, 0), 0.0036)
    # A grab handle over the top.
    put('Body', 'handle', tube([(-0.050, S + 0.030, 0.140), (-0.048, S + 0.026, 0.188), (-0.030, S + 0.024, 0.206), (0.030, S + 0.024, 0.206), (0.048, S + 0.026, 0.188), (0.050, S + 0.030, 0.140)], 0.0075, 12), ACCENT)
    put('Body', 'grip', tube([(-0.027, S + 0.024, 0.206), (0.027, S + 0.024, 0.206)], 0.0100, 12, 0.05), GRAPHITE)

    for sx, side in ((-1, 'L'), (1, 'R')):
        at = (sx * NX, NY, 0)
        # A nacelle: the lip and its duct, a shell in three bands, the hot end in bare metal.
        put('Body', 'lip', lathe([(0.0660, 0.150), (0.0650, 0.190), (0.0680, 0.206), (0.0745, 0.212), (0.0815, 0.207), (0.0855, 0.194), (0.0865, 0.184), (0.0835, 0.182), (0.0790, 0.150)], 44, close=True), STEEL, at=at)
        put('Body', 'duct', lathe([(0.0665, 0.186), (0.0655, 0.140), (0.0640, 0.095), (0.0, 0.092)], 40), DARK, at=at)
        put('Body', 'nacelle high', lathe([(0.0845, 0.1825), (0.0880, 0.178), (0.0905, 0.120), (0.0910, 0.066), (0.0895, 0.062), (0.080, 0.062)], 44), SHELL, 0.0010, at=at)
        put('Body', 'nacelle band', lathe([(0.0860, 0.064), (0.0860, 0.052)], 44), DARK, at=at)
        put('Body', 'nacelle stripe', lathe([(0.080, 0.054), (0.0895, 0.054), (0.0910, 0.050), (0.0908, 0.018), (0.0893, 0.014), (0.080, 0.014)], 44), ACCENT, 0.0010, at=at)
        put('Body', 'nacelle seam', lathe([(0.0860, 0.016), (0.0855, 0.008)], 44), DARK, at=at)
        put('Body', 'nacelle low', lathe([(0.080, 0.010), (0.0890, 0.010), (0.0904, 0.006), (0.0880, -0.080), (0.0850, -0.128), (0.0835, -0.131), (0.075, -0.131)], 44), SHELL, 0.0010, at=at)
        put('Body', 'hot case', lathe([(0.0790, -0.126), (0.0785, -0.200), (0.0730, -0.236), (0.0640, -0.250), (0.050, -0.252)], 40), STEEL, 0.0010, at=at)
        for z in (-0.146, -0.166, -0.186): put('Body', 'rib', lathe([(0.0775, z + 0.005), (0.0835, z + 0.0035), (0.0835, z - 0.0035), (0.0775, z - 0.005)], 40), GRAPHITE, at=at)
        # Panel lines down the shells, a hatch, and the bolts round them.
        for k in range(6):
            a = TAU * k / 6     # (none straight behind, where the words are)
            for (z0, z1, r) in ((0.068, 0.176, 0.0907), (-0.122, 0.004, 0.0893)):
                put('Body', 'line', box((0.0022, 0.0022, z1 - z0), (0, 0, 0)), DARK, at=(at[0] + math.cos(a) * r, at[1] + math.sin(a) * r, (z0 + z1) / 2)).rotation_euler = (0, 0, a)
            for z in (0.078, 0.168, -0.006, -0.110):
                b = a + 0.12; r = 0.0905 if z > 0.05 else 0.0892 if z > -0.05 else 0.0862
                bolt('Body', (at[0] + math.cos(b) * r, at[1] + math.sin(b) * r, z), (math.cos(b), math.sin(b), 0), 0.0030)
        words('01' if sx < 0 else '02', 0.036, ACCENT, at, 0.0896, -math.pi / 2, -0.040)
        words('JET INTAKE', 0.0095, INK, at, 0.0896, -math.pi / 2, 0.156)
        words('KEEP CLEAR', 0.0095, INK, at, 0.0901, -math.pi / 2, 0.143)
        for k in range(9):  # Louvres over the hot end, behind.
            a = -math.pi / 2 + (k - 4) * 0.17
            put('Body', 'louvre', box((0.0055, 0.010, 0.036), (0, 0, 0), Matrix.Rotation(0.5, 3, 'Z')), DARK, 0.001, at=(at[0] + math.cos(a) * 0.0868, at[1] + math.sin(a) * 0.0868, -0.092)).rotation_euler = (0, 0, a + math.pi / 2)
        # Fixed vanes behind the fan, and the hinge a fin swings on.
        for k in range(5):
            a = TAU * k / 5 + 0.3
            put('Body', 'vane', box((0.056, 0.004, 0.020), (0.036, 0, 0)), STEEL, 0.001, at=(at[0], at[1], 0.108)).rotation_euler = (0, 0, a)
        hx = at[0] + sx * FIN_R
        for z in (0.098, -0.112): put('Body', 'hinge ear', lathe([(0, 0.012), (0.0075, 0.012), (0.0085, 0.010), (0.0085, -0.010), (0.0075, -0.012), (0, -0.012)], 16), STEEL, at=(hx, at[1], z))
        for z in (0.098, -0.112): put('Body', 'hinge arm', box((0.016, 0.010, 0.016), (hx - sx * 0.009, at[1], z)), GRAPHITE, 0.002)
        # Hoses from the spine: two feed the hot end, one the fan's bearing.
        put('Body', 'feed', tube([(sx * 0.052, S + 0.004, -0.205), (sx * 0.074, S - 0.030, -0.214), (sx * 0.098, S - 0.046, -0.204), (sx * 0.112, S - 0.050, -0.176)], 0.0062, 8, 0.16, 0.005), GRAPHITE)
        put('Body', 'feed end', lathe([(0, 0.010), (0.0085, 0.010), (0.0095, 0.006), (0.0095, -0.006), (0, -0.006)], 14), BRASS, at=(sx * 0.112, S - 0.050, -0.172))
        put('Body', 'line high', tube([(sx * 0.050, S - 0.020, 0.108), (sx * 0.070, S - 0.052, 0.118), (sx * 0.094, S - 0.064, 0.112), (sx * 0.114, S - 0.072, 0.094)], 0.0042, 8), ACCENT)
        put('Body', 'line end', lathe([(0, 0.006), (0.0068, 0.006), (0.0068, -0.006), (0, -0.006)], 12), BRASS, at=(sx * 0.114, S - 0.072, 0.092))

    # ── The fans ──────────────────────────────────────────────────────────────────────────────────────────────────────────
    for sx, side in ((-1, 'L'), (1, 'R')):
        at = (sx * NX, NY, FAN_Z)
        put('Fan' + side, 'spinner', lathe([(0, 0.034), (0.006, 0.031), (0.013, 0.022), (0.0175, 0.010), (0.019, -0.002), (0.019, -0.014), (0, -0.014)], 28), ACCENT, at=at)
        bm = bmesh.new(); blades = 13
        for k in range(blades):
            a = TAU * k / blades; rows = []
            for i in range(6):
                t = i / 5; r = 0.0175 + t * 0.0460; twist = 0.55 + 0.62 * t; chord = 0.0125 + 0.0075 * math.sin(math.pi * min(1, t * 1.05)); lead = 0.16 * t * t
                row = []
                for u in (-1.0, -0.33, 0.33, 1.0):
                    d = u * chord; y = d * math.sin(twist) ; z = -d * math.cos(twist) + 0.0016 * (1 - u * u)
                    ang = a + sx * (y / r + lead); row.append(bm.verts.new((r * math.cos(ang), r * math.sin(ang), z)))
                rows.append(row)
            for p, q in zip(rows, rows[1:]):
                for i in range(3): bm.faces.new((p[i], p[i + 1], q[i + 1], q[i]))
        fan = put('Fan' + side, 'blades', bm, STEEL, angle=60, at=at)
        sol = fan.modifiers.new('thick', 'SOLIDIFY'); sol.thickness = 0.0016; sol.offset = 0

    # ── The nozzles ───────────────────────────────────────────────────────────────────────────────────────────────────────
    for sx, side in ((-1, 'L'), (1, 'R')):
        at = (sx * NX, NY, NOZZLE_Z)
        part = 'Nozzle' + side
        put(part, 'ball', lathe([(0.046, 0.020), (0.058, 0.012), (0.0635, 0.0), (0.0600, -0.012), (0.050, -0.020)], 40), GRAPHITE, at=at)
        put(part, 'ring', lathe([(0.0600, 0.004), (0.0690, 0.003), (0.0700, 0.0), (0.0700, -0.010), (0.0690, -0.013), (0.0600, -0.014)], 40, close=True), STEEL, 0.001, at=at)
        leaves = 12
        for k in range(leaves):
            # A leaf: bent round, drawn in at the throat and out at the mouth, with a rib down its back.
            a = TAU * k / leaves; w = TAU / leaves * 0.94
            prof = [(0.0635, -0.012), (0.0600, -0.040), (0.0560, -0.066), (0.0545, -0.090), (0.0560, -0.118)]
            inner = [(r - 0.0032, z) for r, z in reversed(prof)]
            put(part, 'leaf', lathe(prof + inner, 3, a - w / 2, w, close=True), TITAN, at=at)
            put(part, 'leaf rib', lathe([(r + 0.0010 + 0.0040 * math.sin(math.pi * min(1, i / 3.2)), z) for i, (r, z) in enumerate(prof[:4])] + [(r - 0.001, z) for r, z in reversed(prof[:4])], 1, a - 0.045, 0.09, close=True), STEEL, at=at)
        put(part, 'liner', lathe([(0.0530, -0.020), (0.0520, -0.040), (0.0500, -0.066), (0.0505, -0.090)], 28), DARK, at=at)
        # The heat: a ring of burning gas round a cone, deep inside, seen from behind and below.
        put(part, 'heat', lathe([(0.0515, -0.036), (0.0300, -0.032), (0.0, -0.030)], 28), HEAT, at=at)
        put(part, 'cone', lathe([(0.0200, -0.040), (0.0160, -0.066), (0.0070, -0.088), (0.0, -0.094)], 24), TITAN, at=at)
        for k in range(3):  # The rams that turn it.
            a = TAU * k / 3 + (0.5 if sx > 0 else math.pi - 0.5)
            put(part, 'ram', tube([(math.cos(a) * 0.0735, math.sin(a) * 0.0735, 0.002), (math.cos(a) * 0.0635, math.sin(a) * 0.0635, -0.050)], 0.0036, 8), BRASS, at=at)
            for q, z in ((0.0735, 0.0), (0.0625, -0.052)): put(part, 'ram end', lathe([(0, 0.007), (0.0060, 0.0055), (0.0060, -0.0055), (0, -0.007)], 10), GRAPHITE, at=(at[0] + math.cos(a) * q, at[1] + math.sin(a) * q, at[2] + z))

    # ── The fins ──────────────────────────────────────────────────────────────────────────────────────────────────────────
    # Rolled round the nacelle from its hinge on the outside, behind it, towards the spine. Its leading edge is the high one.
    for sx, side in ((-1, 'L'), (1, 'R')):
        hinge = (sx * (NX + FIN_R), NY, 0)
        part = 'Fin' + side

        def leaf(t0, t1, rise, thick, steps=18, trim=0.0):
            """From share `t0` to `t1` of its reach; `rise`: moved out from the nacelle."""
            bm = bmesh.new(); reach = 2.35; rows = []
            for i in range(steps + 1):
                t = t0 + (t1 - t0) * i / steps; a = -t * reach
                high, low = 0.082 - 0.150 * t ** 1.25 - trim, -0.096 - 0.066 * t + trim
                row = []
                for face in (0, 1):
                    for u, th in ((0.0, 0.12), (0.10, 0.75), (0.32, 1.0), (0.66, 0.8), (1.0, 0.10)) if not face else ((1.0, -0.10), (0.66, -0.8), (0.32, -1.0), (0.10, -0.75), (0.0, -0.12)):
                        r = FIN_R + rise + th * thick * (1 - 0.45 * t); z = high + (low - high) * u
                        row.append(bm.verts.new((sx * (r * math.cos(a) - FIN_R), r * math.sin(a), z)))
                rows.append(row)
            n = len(rows[0])
            for p, q in zip(rows, rows[1:]):
                for i in range(n): bm.faces.new((p[i], p[(i + 1) % n], q[(i + 1) % n], q[i]))
            bm.faces.new(list(reversed(rows[0]))); bm.faces.new(rows[-1])
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
            return bm
        put(part, 'fin', leaf(0.02, 0.80, 0.0022, 0.0040), SHELL, at=hinge, angle=50)
        put(part, 'fin tip', leaf(0.805, 0.95, 0.0022, 0.0042, 5), ACCENT, at=hinge, angle=50)
        put(part, 'fin cap', leaf(0.955, 1.0, 0.0022, 0.0048, 3), GRAPHITE, at=hinge, angle=50)
        put(part, 'fin band', leaf(0.60, 0.64, 0.0022, 0.0046, 3), GRAPHITE, at=hinge, angle=50)
        lamp = 0.978 * 2.35
        put(part, 'lamp', loft([(-0.014, (0, 0), 0.0030, 0.0030, 2), (-0.010, (0, 0), 0.0066, 0.0066, 2), (0.010, (0, 0), 0.0066, 0.0066, 2), (0.014, (0, 0), 0.0030, 0.0030, 2)], 14), PORT if sx < 0 else STARBOARD, at=(hinge[0] + sx * ((FIN_R + 0.002) * math.cos(lamp) - FIN_R), hinge[1] - (FIN_R + 0.002) * math.sin(lamp), -0.115))
        put(part, 'barrel', lathe([(0, 0.084), (0.0062, 0.084), (0.0070, 0.081), (0.0070, -0.095), (0.0062, -0.098), (0, -0.098)], 14), STEEL, at=hinge)

    # ── The strip ─────────────────────────────────────────────────────────────────────────────────────────────────────────
    for i in range(5):
        put('Charge%d' % (i + 1), 'lamp', box((0.018, 0.006, 0.0225), (0, 0, 0)), LED, 0.0022, at=(0, rear - 0.0045, -0.016 + i * 0.0280))

    # ── The harness ───────────────────────────────────────────────────────────────────────────────────────────────────────
    body = None
    if A.body:
        bpy.ops.wm.obj_import(filepath=A.body, forward_axis='NEGATIVE_Z', up_axis='Y')
        body = bpy.context.selected_objects[0]; body.name = 'wearer'
        bpy.context.view_layer.update()
        from mathutils.bvhtree import BVHTree
        deps = bpy.context.evaluated_depsgraph_get(); tree = BVHTree.FromObject(body, deps); inv = body.matrix_world.inverted()

        def lie(p, inward, off):
            """`p` moved along `inward` onto the body, and off it again by `off`."""
            d = Vector(inward).normalized(); start = Vector(p) - d * 0.30
            hit = tree.ray_cast(inv @ start, (inv.to_3x3() @ d).normalized())
            return (body.matrix_world @ hit[0]) - d * off if hit[0] else Vector(p)

        def ribs(p, outward, off):
            """From within the chest at `p` out to its own side, and off it by `off`."""
            d = Vector(outward).normalized(); hit = tree.ray_cast(inv @ Vector(p), (inv.to_3x3() @ d).normalized())
            q = body.matrix_world @ hit[0] if hit[0] else Vector(p) + d * 0.17
            if abs(q.x) > 0.185: q -= d * ((abs(q.x) - 0.185) / max(0.2, abs(d.x)))   # (where the sleeve is one with the side)
            return q + d * off

        def strap(points, wide, thick, paint, off=0.007, smooth=6, feel=lie):
            """A band over the body through `points` of (place, inward, which way it is wide)."""
            line = [(feel(p, d, off), Vector(d).normalized(), Vector(w).normalized()) for p, d, w in points]
            for _ in range(smooth):  # Pulled tight: no hollow is followed, and it never goes under the cloth.
                mid = [line[0]] + [((a[0] + b[0] * 2 + c[0]) / 4, b[1], b[2]) for a, b, c in zip(line, line[1:], line[2:])] + [line[-1]]
                line = [(p if (p - q[0]).dot(q[1]) < 0 else q[0], d, w) for (p, d, w), q in zip(mid, line)]
            bm = bmesh.new(); rows = []
            for p, d, w in line:
                rows.append([bm.verts.new(p + w * (wide / 2 * sw) - d * (thick * up)) for sw, up in ((-1, 0), (-0.94, 1), (0.94, 1), (1, 0))])
            for a, b in zip(rows, rows[1:]):
                for i in range(4): bm.faces.new((a[i], a[(i + 1) % 4], b[(i + 1) % 4], b[i]))
            bm.faces.new(list(reversed(rows[0]))); bm.faces.new(rows[-1])
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
            put('Body', 'strap', bm, paint, angle=50, weighted=False)
            return line
        for sx in (-1, 1):
            # Over the shoulder: up the back, over the top, down the chest to the hub.
            over = []
            for i in range(25):
                t = i / 24; a = math.radians(-35 + 235 * t)      # round the shoulder, from behind to before
                x = sx * (0.098 - 0.040 * max(0, t - 0.55) / 0.45)
                y, z = -math.cos(a) * 0.10, math.sin(a) * 0.12 + 0.05
                if t < 0.2: over.append(((x, BACK, 0.02 + 0.6 * t), (0, 1, 0), (1, 0, 0)))
                elif t < 0.62:
                    b = (t - 0.2) / 0.42 * math.pi; over.append(((x, -math.cos(b) * 0.09, 0.14), (0, math.cos(b), -math.sin(b) - 0.15), (1, 0, 0)))
                else: over.append(((x, 0.10, 0.14 - (t - 0.62) / 0.38 * 0.20), (0, -1, 0), (1, 0, sx * -0.18)))
            line = strap(over, 0.044, 0.0050, WEB)
            strap([(p - d * 0.004, d, w) for p, d, w in line[3:19]], 0.054, 0.0085, PAD, off=0.011)
            p, d, w = line[20]; put('Body', 'buckle', box((0.052, 0.010, 0.026)), GRAPHITE, 0.003, at=p - d * 0.006).rotation_euler = d.to_track_quat('Y', 'Z').to_euler()
            # Round the ribs, from the pack to the hub.
            round_ = []
            for i in range(21):
                a = math.radians(-62 + 146 * i / 20); y, x = math.sin(a), math.cos(a)
                round_.append(((0, 0, -0.115 + 0.040 * (i / 20)), (-sx * x, -y, 0), (0, 0, 1)))
            strap(round_, 0.036, 0.0045, WEB, feel=lambda p, d, off: ribs(p, -Vector(d), off))
        c = lie((0, 0.1, -0.072), (0, -1, 0), 0.010)
        hub = Matrix.Rotation(-math.pi / 2, 4, 'X')
        for prof, paint in (([(0, 0.0), (0.040, 0.0), (0.040, 0.010), (0.036, 0.014), (0.028, 0.014), (0.028, 0.010), (0, 0.010)], GRAPHITE), ([(0.0265, 0.010), (0.0265, 0.0155), (0.0215, 0.0155), (0.0215, 0.010)], LED), ([(0, 0.019), (0.0165, 0.019), (0.0195, 0.016), (0.0195, 0.010)], ACCENT)):
            bm = lathe(prof, 28); bm.transform(hub); put('Body', 'hub', bm, paint, at=c)


# ── Put together ──────────────────────────────────────────────────────────────────────────────────────────────────────
body = None
build_case() if A.case else build_pack()
PIVOT = {'Body': (0, 0, 0), 'Lamp': (0, 0, 0)}
if not A.case:
  for sx, side in ((-1, 'L'), (1, 'R')):
    PIVOT['Fan' + side] = (sx * NX, NY, FAN_Z); PIVOT['Nozzle' + side] = (sx * NX, NY, NOZZLE_Z); PIVOT['Fin' + side] = (sx * (NX + FIN_R), NY, 0)
whole = {}
for name, obs in parts.items():
    bpy.ops.object.select_all(action='DESELECT')
    for ob in obs:
        ob.select_set(True); bpy.context.view_layer.objects.active = ob
    bpy.ops.object.convert(target='MESH')
    for ob in bpy.context.selected_objects:
        bpy.context.view_layer.objects.active = ob
        ob.data.set_sharp_from_angle(angle=math.radians(ob.get('smooth', 35.0)))
        for p in ob.data.polygons: p.use_smooth = True
    bpy.context.view_layer.objects.active = obs[0]
    bpy.ops.object.join()
    ob = bpy.context.view_layer.objects.active; ob.name = ob.data.name = name
    piv = Vector(PIVOT.get(name, ob.location))
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    ob.data.transform(Matrix.Translation(-piv)); ob.location = piv
    whole[name] = ob
    PIVOT[name] = tuple(piv)
tris = {n: sum(len(p.vertices) - 2 for p in o.data.polygons) for n, o in whole.items()}
print('TRIANGLES', sum(tris.values()), tris)

if A.no_bake is False:
    objs = list(whole.values())
    bpy.ops.object.select_all(action='DESELECT')
    for ob in objs: ob.select_set(True); ob.data.uv_layers.new(name='UVMap')
    bpy.context.view_layer.objects.active = objs[0]
    bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(angle_limit=math.radians(62), island_margin=0.0, area_weight=0.0, correct_aspect=True, scale_to_bounds=False)
    bpy.ops.uv.average_islands_scale(); bpy.ops.uv.pack_islands(rotate=True, margin_method='FRACTION', margin=0.0025)
    bpy.ops.object.mode_set(mode='OBJECT')
    scene.render.engine = 'CYCLES'; scene.cycles.device = 'CPU'; scene.cycles.samples = A.samples; scene.cycles.use_denoising = False
    # Each part is baked by itself, and a margin round one would be laid over the next one's: there is none, and `spread` makes it for all.
    scene.render.bake.margin = 0; scene.render.bake.use_clear = False
    if body: body.hide_render = True
    paints = [p for p in (SHELL, ACCENT, GRAPHITE, STEEL, DARK, TITAN, WEB, PAD, BRASS, INK) + GLOWS]
    images = {}
    # The fins are baked standing out: what they lie on folded must not be black under them.
    turned = {}
    for side, s in () if A.case else (('L', -1), ('R', 1)): turned[side] = whole['Fin' + side].rotation_euler.copy(); whole['Fin' + side].rotation_euler = (0, 0, s * 1.75)
    for what in ('mask', 'colour', 'orm'):
        scene.cycles.samples = 1 if what == 'mask' else A.samples
        im = images[what] = bpy.data.images.new('jetpack ' + what, A.size, A.size, alpha=False, float_buffer=False)
        im.colorspace_settings.name = 'sRGB' if what == 'colour' else 'Non-Color'
        for p in paints: p.bake(what, im)
        bpy.ops.object.select_all(action='DESELECT')
        for ob in objs: ob.select_set(True)
        bpy.context.view_layer.objects.active = objs[0]
        bpy.ops.object.bake(type='EMIT')

    def spread(im, mask, by=24):
        """Fills what no part has with the nearest of what one has, so that smaller mips hold no black."""
        n = A.size; px = np.empty(n * n * 4, np.float32); im.pixels.foreach_get(px); px = px.reshape(n, n, 4); have = mask.copy()
        for _ in range(by):
            total, count = np.zeros((n, n, 3), np.float32), np.zeros((n, n), np.float32)
            for d in ((0, 1), (0, -1), (1, 0), (-1, 0)):
                h = np.roll(have, d, (0, 1)); total += np.roll(px[:, :, :3], d, (0, 1)) * h[:, :, None]; count += h
            new = ~have & (count > 0)
            px[new, :3] = total[new] / count[new][:, None]; have = have | new
        im.pixels.foreach_set(px.ravel()); im.update(); im.pack()
    m = np.empty(A.size * A.size * 4, np.float32); images['mask'].pixels.foreach_get(m); mask = m.reshape(A.size, A.size, 4)[:, :, 0] > 0.5
    print('ATLAS %.0f%% used' % (100 * mask.mean()))
    for what in ('colour', 'orm'): spread(images[what], mask)
    for side in turned: whole['Fin' + side].rotation_euler = turned[side]
    # What goes out: one material for all that is painted, and one for each thing that glows.
    def out(name, emit=None):
        m = bpy.data.materials.new(name); m.use_nodes = True; nt = m.node_tree; b = nt.nodes['Principled BSDF']
        if emit:
            b.inputs['Base Color'].default_value = (0.02, 0.025, 0.03, 1); b.inputs['Roughness'].default_value = 0.25
            b.inputs['Emission Color'].default_value = (*emit[0], 1); b.inputs['Emission Strength'].default_value = emit[1]
        else:
            t = nt.nodes.new('ShaderNodeTexImage'); t.image = images['colour']; nt.links.new(t.outputs[0], b.inputs['Base Color'])
            o = nt.nodes.new('ShaderNodeTexImage'); o.image = images['orm']; s = nt.nodes.new('ShaderNodeSeparateColor'); nt.links.new(o.outputs[0], s.inputs[0])
            nt.links.new(s.outputs[1], b.inputs['Roughness']); nt.links.new(s.outputs[2], b.inputs['Metallic'])
        return m
    painted = out('jetpack'); glows = {p.mat.name: out(p.mat.name + ' glow', p.emit) for p in GLOWS}
    for ob in objs:
        for i, slot in enumerate(ob.material_slots): slot.material = glows.get(slot.material.name, painted)
    # Slots that are one material now are one slot, or each would be a draw of its own.
    for ob in objs:
        names = [s.material.name for s in ob.material_slots]; keep = list(dict.fromkeys(names)); to = [keep.index(n) for n in names]
        idx = [to[p.material_index] for p in ob.data.polygons]; mats = [bpy.data.materials[n] for n in keep]
        ob.data.materials.clear()
        for m in mats: ob.data.materials.append(m)
        ob.data.polygons.foreach_set('material_index', idx)
    bpy.ops.object.select_all(action='DESELECT')
    for ob in objs: ob.select_set(True)
    os.makedirs(os.path.dirname(os.path.abspath(A.out)), exist_ok=True)
    bpy.ops.export_scene.gltf(filepath=os.path.abspath(A.out), export_format='GLB', use_selection=True, export_yup=True, export_apply=True, export_image_format='JPEG', export_jpeg_quality=92, export_animations=False, export_tangents=False)
    print('WROTE', A.out, os.path.getsize(A.out))
print('PIVOTS', {n: [round(p[0], 4), round(p[2], 4), round(-p[1], 4)] for n, p in PIVOT.items()})

if A.render:
    os.makedirs(A.render, exist_ok=True)
    if scene.render.engine != 'CYCLES': scene.render.engine = 'CYCLES'; scene.cycles.device = 'CPU'
    scene.cycles.samples = 40; scene.cycles.use_denoising = True
    scene.view_settings.view_transform = 'AgX'
    w = scene.world = bpy.data.worlds.new('w'); w.use_nodes = True; w.node_tree.nodes['Background'].inputs[0].default_value = (0.55, 0.62, 0.72, 1); w.node_tree.nodes['Background'].inputs[1].default_value = 0.55
    for loc, e, size, c in (((1.2, -1.6, 1.4), 60, 0.8, (1, 0.93, 0.82)), ((-1.8, -0.8, 0.4), 22, 1.2, (0.7, 0.82, 1)), ((0.2, 1.6, 1.4), 30, 1.0, (1, 1, 1))):
        l = bpy.data.lights.new('l', 'AREA'); l.energy = e; l.size = size; l.color = c; o = bpy.data.objects.new('l', l); scene.collection.objects.link(o); o.location = loc; o.rotation_euler = (Vector((0, -0.2, 0)) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
    cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam')); cam.data.lens = 70; scene.collection.objects.link(cam); scene.camera = cam
    scene.render.resolution_x, scene.render.resolution_y = 1100, 1100
    if body:
        body.hide_render = False; m = bpy.data.materials.new('w'); m.use_nodes = True; m.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (0.10, 0.12, 0.16, 1); m.node_tree.nodes['Principled BSDF'].inputs['Roughness'].default_value = 0.9; body.data.materials.clear(); body.data.materials.append(m)
    for name, loc, look, fin in (('behind', (0.55, -1.75, 0.45), (0, -0.2, -0.05), 1.75), ('folded', (-0.75, -1.65, 0.30), (0, -0.2, -0.05), 0.0), ('above', (0.35, -1.05, 1.45), (0, -0.2, 0.0), 1.75), ('below', (-0.45, -1.35, -1.25), (0, -0.22, -0.12), 1.75), ('front', (0.6, 1.75, 0.35), (0, 0.0, 0.0), 0.0)):
        for side, s in () if A.case else (('L', -1), ('R', 1)): whole['Fin' + side].rotation_euler = (0, 0, s * fin)
        if A.case: loc = (loc[0] * 1.5, -abs(loc[1]) * 1.6, loc[2] + 0.7); look = (-0.15, 0, 0.55)
        cam.location = loc; cam.rotation_euler = (Vector(look) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = os.path.join(A.render, name + '.png'); bpy.ops.render.render(write_still=True)
