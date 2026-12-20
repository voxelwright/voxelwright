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
    bpy.ops.mesh.primitive_cylinder_add(vertices=128, radius=.055, depth=.025,
                                        location=(0, .04, 0), rotation=(math.pi/2, 0, 0))
    hub = part("hub", .3)
    # A single stepped rotor. The outer disc sits behind the caliper and
    # only the narrower mounting hat projects through its Y band.
    rings = [(.16, -.045), (.16, -.025), (.065, -.025), (.065, .026)]
    points = [(r*math.cos(i*math.pi/64), y, r*math.sin(i*math.pi/64))
              for r, y in rings for i in range(128)]
    faces = [tuple(range(128)), tuple(reversed(range(384, 512)))]
    for start in (0, 128, 256):
        for i in range(128):
            a, b = start+i, start+(i+1)%128
            faces.append((a, a+128, b+128, b))
    mesh = bpy.data.meshes.new("Stepped")
    mesh.from_pydata(points, [], faces)
    rotor = bpy.data.objects.new("Disc", mesh)
    bpy.context.scene.collection.objects.link(rotor)
    bpy.context.view_layer.objects.active = rotor
    part("rotor", .3)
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
    bpy.ops.mesh.primitive_cube_add(location=(.141, .002, 0))
    fixed = part("caliper", .12)
    fixed.scale = (.018, .012, .025)
    bpy.ops.wm.save_as_mainfile(filepath=str(root/"wheel.blend"))
    bpy.ops.export_scene.gltf(filepath=str(root/"wheel.glb"), export_format='GLB', export_extras=True)
    # Hardware belongs to the hub and rotor roles. A radial lathe per
    # accessory consumes the far tier before any spokes are allocated.
    details = []
    for i in range(9):
        angle = 2*math.pi*i/9
        bpy.ops.mesh.primitive_cylinder_add(vertices=16, radius=.006, depth=.009,
            location=(.042*math.cos(angle), .053, .042*math.sin(angle)), rotation=(math.pi/2, 0, 0))
        pocket = part("hub", .15)
        pocket.name = "Lug pocket"
        details.append(pocket)
    for name, radius, y in [("Bezel", .024, .054), ("Enamel cap", .019, .057)]:
        bpy.ops.mesh.primitive_cylinder_add(vertices=32, radius=radius, depth=.003,
                                            location=(0, y, 0), rotation=(math.pi/2, 0, 0))
        detail = part("hub", .45)
        detail.name = name
        details.append(detail)
    bpy.ops.wm.save_as_mainfile(filepath=str(root/"hardware.blend"))
    bpy.ops.mesh.primitive_circle_add(vertices=16, radius=.004, fill_type="NGON",
                                      location=(.12, -.0248, 0), rotation=(math.pi/2, 0, 0))
    decal = part("rotor", .04)
    decal.name = "Drill row"
    # Exercise a disc and raised hat supplied as separate meshes too.
    rotor.hide_render = True
    for name, radius, y, depth in [("Disc", .16, -.035, .02), ("Hat", .065, .0005, .051)]:
        bpy.ops.mesh.primitive_cylinder_add(vertices=64, radius=radius, depth=depth,
                                            location=(0, y, 0), rotation=(math.pi/2, 0, 0))
        drum = part("rotor", .3)
        drum.name = name
        details.append(drum)
    bpy.ops.wm.save_as_mainfile(filepath=str(root/"details.blend"))
    rotor.hide_render = False
    for detail in [*details, decal]:
        bpy.data.objects.remove(detail, do_unlink=True)
    hub.scale = (3.5, 3.5, 1)
    bpy.ops.wm.save_as_mainfile(filepath=str(root/"hidden.blend"))
    hub.location.y = .002
    hub.scale = (2.5, 2.5, 1)
    bpy.ops.wm.save_as_mainfile(filepath=str(root/"hub-hit.blend"))
    hub.scale, hub.location.y = (1, 1, 1), .04
    # Only the outer tip dips into the caliper Y band, well outside
    # its swept radius.
    for o in bpy.context.scene.objects:
        if o.get("wheel_role") == "spoke":
            for v in o.data.vertices:
                if v.co.x > .99:
                    v.co.y -= 3.5
            o.data.update()
    bpy.ops.wm.save_as_mainfile(filepath=str(root/"dished.blend"))
    fixed.location.y = -.025
    bpy.ops.wm.save_as_mainfile(filepath=str(root/"disc-hit.blend"))
    # Between two installed spokes, on the path swept during rotation.
    fixed.location = (.12, .04, .07)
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
        if i == 0 and source.stem == "details":
            assert sum(o["wheel_role"] == "rotor" for o in objects) == 3
            assert sum(o["wheel_role"] == "hub" for o in objects) == 12
        if i:
            tire = next(o.data for o in objects if o["wheel_role"] == "tire")
            # Look for interpolated tread normals on the delivered mesh.
            assert any(abs(tire.corner_normals[k].vector.dot(poly.normal)) < .99999
                       for poly in tire.polygons for k in poly.loop_indices), f"L{i} flat tread"
        if 0 < i < 4:
            rotors = [o for o in objects if o["wheel_role"] == "rotor"]
            coords = [o.matrix_world @ v.co for o in rotors for v in o.data.vertices]
            assert any(math.hypot(x, z) > .15 for x, y, z in coords), f"L{i} missing disc"
            hubs = [o for o in objects if o["wheel_role"] == "hub"]
            assert len(hubs) == 1 and abs(hubs[0].dimensions.x - .11) < .0001
            assert all(y <= -.02 or math.hypot(x, z) < .1 for x, y, z in coords), f"L{i} buried caliper"
            assert any(y > .02 and math.hypot(x, z) > .06 for x, y, z in coords), f"L{i} missing hat"
            # End caps must keep sharp normals at the disc shoulder.
            rotor = rotors[0]
            end_caps = [f for f in rotor.data.polygons if abs(f.normal.y) > .9999]
            assert end_caps and all(rotor.data.corner_normals[k].vector.dot(f.normal) > .9999
                                    for f in end_caps for k in f.loop_indices)
            assert set(tier["clearance_by_role_m"]) == {"hub", "spoke", "rotor"}
        ground = min((o.matrix_world @ v.co).z for o in objects if o["wheel_role"] == "tire" for v in o.data.vertices)
        assert abs(ground+.34) < .0001
        assert sum(len(o.data.loop_triangles) for o in objects) == tier["triangles"] <= [50000,12000,3500,900,120][i]
        assert tier["caliper_clearance_lower_bound_m"] > .01
        assert .95 < tier["brightness_ratio"] < 1.05
    return [t["triangles"] for t in manifest["tiers"]]


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    master(root)
    for detail in ("hardware", "details"):
        run(root/(detail + ".blend"), root/detail)
    counts = run(root/"wheel.blend", root/"first")
    run(root/"wheel.blend", root/"repeat")
    for path in (root/"first").iterdir():
        assert path.read_bytes() == (root/"repeat"/path.name).read_bytes(), path.name
    run(root/"wheel.glb", root/"glb")
    run(root/"dished.blend", root/"dished")
    run(root/"bad.blend", root/"rejected", "spoke cannot certify 1 mm caliper clearance")
    run(root/"disc-hit.blend", root/"disc-hit", "rotor cannot certify 1 mm caliper clearance")
    run(root/"hub-hit.blend", root/"hub-hit", "hub cannot certify 1 mm caliper clearance")
    run(root/"hidden.blend", root/"hidden", "rotor or hub hides the caliper")
    print("wheel_lod: deterministic tiers, dished spokes, stepped rotor, hardware, decals, normals and 4 rejection controls passed", counts)
