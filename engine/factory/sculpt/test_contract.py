"""Synthetic controls for the lead's installed-car inspection."""
import json
from pathlib import Path
import sys

import bmesh
import bpy

sys.path.insert(0, str(Path(__file__).resolve().parent))
import contract


def box(name, xyz, scale=(.05, .05, .05)):
    bpy.ops.mesh.primitive_cube_add(location=xyz)
    obj = bpy.context.object
    obj.name, obj.scale = name, scale
    return obj


def pivot(name, xyz):
    bpy.ops.object.empty_add(location=xyz)
    bpy.context.object.name = name
    return name


def car():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    shell = box("Shell", (0, 0, 0), (1, 1, 1))
    bm = bmesh.new()
    bm.from_mesh(shell.data)
    bm.faces.remove(max(bm.faces, key=lambda f: f.normal.z))
    bmesh.ops.reverse_faces(bm, faces=list(bm.faces))  # Cabin-facing skin.
    bm.to_mesh(shell.data)
    bm.free()
    box("Glass", (0, 0, 1), (1.1, 1.1, .01))
    box("Trim", (.5, .2, .2))
    box("Steering", (.6, .3, .3))
    box("Pedal_L", (.6, .3, -.3))
    material = bpy.data.materials.new("Fabric")
    material.use_nodes = True
    bpy.data.objects["Trim"].data.materials.append(material)
    motion = dict(axis=[0, 0, 1], degrees=[0, 180], samples=3, clearance_m=.002)
    doors, wheels = [], {}
    for i, x in enumerate([2, 6]):
        box(f"Door.{i}", (x+.5, 0, 0), (.35, .05, .2))
        doors.append(dict(motion, parts=f"Door.{i}", hinge=pivot(f"Hinge.{i}", (x, 0, 0))))
    for corner, x, y in [("FL", 4, 4), ("FR", 4, -4), ("RL", -4, 4), ("RR", -4, -4)]:
        box("Wheel."+corner, (x, y, 0), (.4, .1, .2))
        box("Arch."+corner, (x, y+.6, 0))
        wheels[corner] = dict(motion, parts="Wheel."+corner, arch="Arch."+corner,
                              hub=pivot("Hub."+corner, (x, y, 0)))
    return dict(body="Shell*", glass="Glass*", cabin_trim="Trim", steering="Steering",
                pedals="Pedal_*", doors=doors, wheels=wheels, seats_m=[[0, 0, 0]],
                targets_m=[[.2, .1, 1]])


def inspect(expected=None):
    report = contract.run(spec, None)
    json.dumps(report, allow_nan=False)
    if expected:
        assert any(expected in s for s in report["issues"]), report["issues"]
    else:
        assert not report["issues"], report["issues"]
    return report


spec = car()
clean = inspect()
assert clean["measurements"] == []
assert len(clean["summary"]) == 18
assert sum(s["checked"] for s in clean["summary"]) == 24
assert clean["stats"]["fallback_queries"] == 0
assert clean["stats"]["grid_builds"] <= 5
spec["pedals"] = ["Pedal_*", "Missing"]
inspect("no match")
spec = car()
spec["wheels"]["RR"]["hub"] = "Hub.*"
inspect("one pivot")
spec = car()
bpy.data.materials["Fabric"].node_tree.nodes["Principled BSDF"].inputs["Sheen Weight"].default_value = 1
inspect("Sheen Weight")
spec = car()
mesh = bpy.data.objects["Steering"].data
a, b, _ = mesh.loop_triangles[0].loops
mesh.uv_layers.active.data[a].uv = mesh.uv_layers.active.data[b].uv
mesh.update()
inspect("collapsed UVs")
mesh.uv_layers.remove(mesh.uv_layers.active)
mesh.update()
inspect("no render UVs")
spec = car()
# Four panes around a 2 mm square hole above the seat.
bpy.data.objects.remove(bpy.data.objects["Glass"], do_unlink=True)
for sign in [-1, 1]:
    box("GlassSide", (sign*.551, 0, 1), (.55, 1.1, .01))
    box("GlassEnd", (0, sign*.551, 1), (.01, .55, .01))
assert inspect("rays escaped")["rays"]["escaped"] == 1
spec = car()
box("ShellStop", (2, .5, 0), (.08, .08, .08))
inspect("Door.0 and ShellStop make contact at 90")
spec = car()
bpy.data.objects["Door.1"].location = (2, .5, 0)
inspect("Door.0 and Door.1 make contact at 90")
spec = car()
bpy.data.objects["Arch.FL"].location.y = 4.38
inspect("Wheel.FL and Arch.FL make contact at 90")

failures = []


def expect_issue(label):
    report = contract.run(spec, None)
    if not any(label in s for s in report["issues"]):
        failures.append(label)


spec = car()
mesh = bpy.data.objects["Steering"].data
for item in mesh.uv_layers.active.data:
    item.uv *= 1e-6
mesh.update()
expect_issue("collapsed UVs")
spec = car()
box("ShellPillar", (0, 0, 0), (.22, .22, .22))
expect_issue("back faces")
spec = car()
close = box("ShellPocket", (0, 0, 0), (.025, .025, .025))
close.data.flip_normals()
expect_issue("too close")
spec = car()
part = box("InstancedTrim", (0, 0, 0))
part.data.uv_layers.remove(part.data.uv_layers.active)
part.data.update()
collection = bpy.data.collections.new("Extra trim")
collection.objects.link(part)
bpy.context.scene.collection.objects.unlink(part)
bpy.ops.object.collection_instance_add(collection=collection.name)
expect_issue("InstancedTrim has no render UVs")
bpy.context.object.hide_render = True
inspect()
spec = car()
gmat = bpy.data.materials.new("MilkyGlass")
gmat.use_nodes = True
bsdf = gmat.node_tree.nodes["Principled BSDF"]
bsdf.inputs["Transmission Weight"].default_value = 0.85
bsdf.inputs["Metallic"].default_value = 0.18
bpy.data.objects["Glass"].data.materials.append(gmat)
expect_issue("transmissive glass with Metallic > 0.05")
spec = car()
bpy.data.objects["Shell"].scale.x = -1
inspect()
spec = car()
mesh = bpy.data.objects["Steering"].data
a = mesh.loop_triangles[0].loops[0]
mesh.uv_layers.active.data[a].uv.x = float("nan")
mesh.update()
expect_issue("collapsed UVs")
spec = car()
box("ShellGap", (2, .901, 0), (.05, .05, .05))
gap_report = inspect("gap at 90°, below 0.002 m.")
assert len(gap_report["measurements"]) == 1, gap_report["measurements"]
gap_row = gap_report["measurements"][0]
assert gap_row["a"] == "Door.0" and gap_row["b"] == "ShellGap"
assert gap_row["intersections"] == 0
assert abs(gap_row["distance_m"] - 0.001) < 1e-6, gap_row
assert any(
    s.startswith("Door.0 and ShellGap have a ") and "0.001" in s and s.endswith(" m gap at 90°, below 0.002 m.")
    for s in gap_report["issues"]
), gap_report["issues"]
assert not failures, failures
print("contract: clean car, mirrored shell, and 16 injected faults passed")
