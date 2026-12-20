"""Run in background Blender. All inputs and rendered evidence are temporary."""

import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import bpy

sys.path.insert(0, str(Path(__file__).resolve().parent))
import delivery


def block(name, position, scale, color):
    bpy.ops.mesh.primitive_cube_add(location=position)
    obj = bpy.context.object
    obj.name, obj.scale = name, scale
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    material.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (*color, 1)
    obj.data.materials.append(material)
    return obj


def test(root):
    blend, glb = root / "model.blend", root / "model.glb"
    bpy.ops.wm.read_factory_settings(use_empty=True)
    body = block("Body", (0, 0, 0), (1, 0.8, 0.4), (0.6, 0.05, 0.03))
    body.modifiers.new("Round", "BEVEL").width = 0.15
    body.rotation_euler.z = 0.15
    pane = block("Pane", (0, 0, 0.85), (0.72, 0.08, 0.45), (0.12, 0.38, 0.5))
    glass = pane.active_material.node_tree.nodes["Principled BSDF"].inputs
    glass["Transmission Weight"].default_value = 1
    glass["Roughness"].default_value = 0.08
    bpy.ops.object.camera_add(location=(0, -5, 0.4), rotation=(1.5707963, 0, 0))
    bpy.context.object.name = "Front"
    bpy.ops.object.camera_add(location=(0, 0, -4))
    bpy.context.object.name = "Away"
    bpy.ops.wm.save_as_mainfile(filepath=str(blend))

    def export(name):
        bpy.ops.export_scene.gltf(filepath=str(root / (name + ".glb")), export_format='GLB',
                                  export_apply=True, export_animations=False)

    paint = body.active_material.node_tree.nodes["Principled BSDF"].inputs["Base Color"]
    paint.default_value = (0.01, 0.1, 0.85, 1)
    export("repainted")
    paint.default_value = (0.6, 0.05, 0.03, 1)
    glass["Transmission Weight"].default_value = 0
    export("opaque")
    glass["Transmission Weight"].default_value = 1
    pane.location.x += 0.1
    export("moved")
    pane.location.x -= 0.1
    export("model")
    vertex = pane.data.vertices[0]
    vertex.co.x += 0.4  # same counts, same bounds
    pane.data.update()
    export("bent")
    bpy.data.objects.remove(pane, do_unlink=True)
    export("missing")
    (root / "bad.glb").write_bytes(glb.read_bytes()[:12])

    def check(name, fault=None, camera="Front"):
        path = root / (name + ".glb")
        before = blend.read_bytes(), path.read_bytes()
        bpy.ops.wm.open_mainfile(filepath=str(blend))
        with TemporaryDirectory(dir=root) as temp:
            report = delivery.run(dict(glb=str(path), camera=camera), Path(temp))
            print("CHECK", name, camera, json.dumps(report), flush=True)
            assert before == (blend.read_bytes(), path.read_bytes())
            if fault:
                assert any(fault in msg for msg in report["issues"]), report
            else:
                assert not report["issues"], report
                assert len(report["views"]) == (1 if camera else 2)

    check("repainted", "Visible material")
    check("opaque", "Visible material")
    check("moved", "transform changed: Pane")
    check("bent", "geometry changed: Pane")
    check("missing", "Missing GLB part: Pane")
    check("bad", "importing GLB")
    check("model", "camera named", "Absent")
    check("model", "too little visible", "Away")
    check("model")
    check("model", camera=None)
    os.utime(glb, (1, 1))
    check("model", "Stale export")


with TemporaryDirectory() as temp:
    test(Path(temp))
print("delivery: 11 checks passed")
