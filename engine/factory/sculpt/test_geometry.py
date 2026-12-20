"""Run with Blender and --python-exit-code 1. Synthetic scene only."""
import json
import sys
import tempfile
from pathlib import Path
from xml.etree import ElementTree as ET

import bmesh
import bpy
from mathutils import Matrix

sys.path.insert(0, str(Path(__file__).resolve().parent))
import geometry


def inspect(*names, **options):
    config = dict(objects=list(names), **options)
    before = json.dumps(config)
    with tempfile.TemporaryDirectory() as directory:
        out = Path(directory)
        result = geometry.run(config, out)
        assert before == json.dumps(config)
        json.dumps(result, allow_nan=False)
        for cut in result["sections"]:
            if cut["segments"]:
                svg = ET.parse(out / cut["file"])
                cut["lines"] = [tuple(float(line.get(k)) for k in ("x1", "y1", "x2", "y2"))
                                for line in svg.findall(".//{*}line")]
                assert len(cut["lines"]) == cut["segments"]
        return result


def create(name, vertices, faces):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(vertices, [], faces)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


bpy.ops.wm.read_factory_settings(use_empty=True)
body = create("Body", [], [])
body.location = (10, 5, 2)
body.scale = (-2, 1, 3)
bm = bmesh.new()
bmesh.ops.create_cube(bm, size=2)
small = bmesh.ops.create_cube(bm, size=1, matrix=Matrix.Translation((4, 0, 0)))["verts"]
small_faces = list({face for v in small for face in v.link_faces})
for face in small_faces:
    face.normal_flip()
bm.to_mesh(body.data)
broken = inspect("Body")
assert broken["objects"]["Body"]["reversed_components"] == 1, broken
assert "Body" in broken["issues"][0] and "XYZ" in broken["issues"][0]
small_faces[0].normal_flip()
bm.to_mesh(body.data)
twist = inspect("Body")
assert twist["objects"]["Body"]["inconsistent_edges"] == 4 and twist["issues"], twist
for face in small_faces[1:]:
    face.normal_flip()
bm.to_mesh(body.data)
bm.free()
fixed = inspect("Body")
assert not fixed["issues"] and fixed["objects"]["Body"]["closed_components"] == 2, fixed
assert fixed["objects"]["Body"]["bounds"] == [[1, 4, -1], [12, 6, 5]]

# A sloping sheet with an evaluated second copy. Cut halfway and through its face.
sheet = create("Fin & tab", [(0, 0, 0), (2, 0, 0), (0, 0, 4)], [(0, 1, 2)])
sheet.location = (3, 5, 1)
sheet.scale = (2, 1, .5)
array = sheet.modifiers.new("Pair", "ARRAY")
array.relative_offset_displace = (2, 0, 0)
assert inspect(sheet.name)["issues"]
result = inspect("Body", sheet.name, allow_open=[sheet.name], sections={"X": [13]})
assert not result["issues"], result
stats = result["objects"][sheet.name]
assert stats["boundary_edges"] == 6 and stats["bounds"] == [[3, 5, 1], [15, 5, 3]], stats
assert result["sections"][0]["lines"] == [(5, 1, 5, 2)]
cuts = inspect(sheet.name, allow_open=[sheet.name], sections={"Y": [5], "Z": [2], "X": [9]})
assert [c["segments"] for c in cuts["sections"]] == [6, 2, 0] and len(cuts["issues"]) == 1
assert len(sheet.data.polygons) == 1 and len(sheet.modifiers) == 1
assert inspect("Body", sections={"Z": [5]})["sections"][0]["segments"] == 4

# Neither a three-face junction nor a collapsed triangle is an intentional border.
bad = create("Junction", [(0, 0, 0), (1, 0, 0), (0, 1, 0), (0, 0, 1), (2, 0, 0)],
             [(0, 1, 2), (1, 0, 3), (0, 1, 4)])
bad.location = (0, 7, 0)
broken = inspect("Junction", allow_open=["Junction"])
stats = broken["objects"]["Junction"]
assert stats["nonmanifold_edges"] == stats["degenerate_faces"] == 1, broken
assert all("Junction" in s and ", 7, " in s for s in broken["issues"]), broken

# The collapsed face belongs to a larger patch. Its own position matters.
create("Patch", [(0, 0, 0), (3, 1, 0), (3, 2, 0), (3, 3, 0)], [(0, 1, 2), (2, 1, 3)])
patch = inspect("Patch", allow_open=["Patch"])
assert len(patch["issues"]) == 1 and "#1 at XYZ [3, 2, 0]" in patch["issues"][0], patch

create("Flat", [(0, 0, 0), (2, 0, 0), (0, 2, 0), (1, 2, 0)],
       [(0, 1, 2), (1, 0, 3), (2, 1, 3), (0, 2, 3)])
flat = inspect("Flat")
assert flat["issues"] and flat["objects"]["Flat"]["degenerate_components"] == 1, flat
bpy.data.objects["Flat"].rotation_euler = (.6, .54, .2)
assert inspect("Flat")["objects"]["Flat"]["degenerate_components"] == 1

create("Empty", [], [])
bpy.ops.object.camera_add()
for invalid in ({}, {"objects": []}, {"objects": ["Body", "Absent"]}, {"objects": ["Empty"]},
                {"objects": ["Camera"]}, {"objects": ["Body"], "allow_open": ["Absent"]},
                {"objects": ["Body"], "sections": {"X": [float("nan")]}},
                {"objects": ["Body"], "sections": {"Q": [0]}}):
    try:
        geometry.run(invalid, None)
    except ValueError:
        continue
    raise AssertionError(invalid)
print("PASS geometry: winding, repair, evaluated bounds, sections, sheets, junctions, invalid selections")
