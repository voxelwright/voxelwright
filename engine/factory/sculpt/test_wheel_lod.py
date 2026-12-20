"""Round trip a synthetic wheel through the Blender CLI, including a rejected master."""
import json
import math
from pathlib import Path
import subprocess
import tempfile

import bmesh
import bpy


def part(role, gray):
    obj = bpy.context.object
    obj.name = role
    obj["wheel_role"] = role
    mat = bpy.data.materials.new(role)
    mat.diffuse_color = (gray, gray, gray, 1)
    obj.data.materials.append(mat)
    return obj


def master(root):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for role, major, minor, gray in [("tire", .27, .07, .02), ("rim", .21, .01, .5)]:
        bpy.ops.mesh.primitive_torus_add(major_segments=192, minor_segments=32,
                                         major_radius=major, minor_radius=minor,
                                         rotation=(math.pi/2, 0, 0), location=(0, .005, 0))
        part(role, gray)
    for role, radius, y in [("hub", .055, .04), ("rotor", .16, -.02)]:
        bpy.ops.mesh.primitive_cylinder_add(vertices=128, radius=radius, depth=.025,
                                            location=(0, y, 0), rotation=(math.pi/2, 0, 0))
        part(role, .3)
    for i in range(6):
        a = i*math.pi/3
        bpy.ops.mesh.primitive_cube_add(location=(.12*math.cos(a), .04, .12*math.sin(a)),
                                        rotation=(0, -a, 0))
        obj = part("spoke", .6)
        obj.scale = (.09, .01, .018)
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        bmesh.ops.subdivide_edges(bm, edges=list(bm.edges), cuts=4, use_grid_fill=True)
        bm.to_mesh(obj.data)
        bm.free()
    bpy.ops.mesh.primitive_cube_add(location=(.15, -.02, 0))
    fixed = part("caliper", .12)
    fixed.scale = (.025, .035, .05)
    bpy.ops.wm.save_as_mainfile(filepath=str(root/"wheel.blend"))
    bpy.ops.export_scene.gltf(filepath=str(root/"wheel.glb"), export_format='GLB', export_extras=True)
    fixed.location.y = .02
    bpy.ops.wm.save_as_mainfile(filepath=str(root/"bad.blend"))


def run(source, out, error=None):
    proc = subprocess.run([bpy.app.binary_path, "-b", "-t", "2", "--factory-startup", "--python-exit-code",
                           "1", "-P", str(Path(__file__).with_name("wheel_lod.py")), "--", str(source), str(out)],
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if error:
        assert proc.returncode and error in proc.stdout and not out.exists(), proc.stdout[-2000:]
        return
    assert proc.returncode == 0, proc.stdout[-2500:]
    manifest = json.loads((out/"manifest.json").read_text())
    assert manifest["hub_axis"] == [0, 1, 0] and len(manifest["tiers"]) == 5
    for key, value in dict(tire_radius_m=.34, rim_flange_radius_m=.22, tread_width_m=.14, offset_m=.005).items():
        assert abs(manifest[key]-value) < .00001, (key, manifest[key])
    for i, tier in enumerate(manifest["tiers"]):
        assert tier["file"] == f"L{i}.glb"
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=str(out/tier["file"]))
        objects = [o for o in bpy.context.scene.objects if o.type == "MESH"]
        roles = {o["wheel_role"] for o in objects}
        assert ("cap" in roles) == (i == 4) and ("spoke" in roles) == (i < 4)
        for o in objects:
            assert o.name in tier["fixed" if o["wheel_role"] == "caliper" else "rolling"]
            assert o.data.polygons and all(t.area > 0 for t in o.data.loop_triangles)
        ground = min((o.matrix_world @ v.co).z for o in objects if o["wheel_role"] == "tire" for v in o.data.vertices)
        assert abs(ground+.34) < .0001
        assert sum(len(o.data.loop_triangles) for o in objects) == tier["triangles"] <= [50000,12000,3500,900,120][i]
        assert tier["caliper_clearance_lower_bound_m"] > .01
        assert .95 < tier["brightness_ratio"] < 1.05
    return [t["triangles"] for t in manifest["tiers"]]


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    master(root)
    counts = run(root/"wheel.blend", root/"first")
    run(root/"wheel.blend", root/"repeat")
    for path in (root/"first").iterdir():
        assert path.read_bytes() == (root/"repeat"/path.name).read_bytes(), path.name
    run(root/"wheel.glb", root/"glb")
    run(root/"bad.blend", root/"rejected", "caliper clearance")
    print("wheel_lod: deterministic blend and GLB tiers, contact, split, fill and collision control passed", counts)
