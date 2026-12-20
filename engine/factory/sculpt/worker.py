"""Blender side of the local sculpt inspector. Each module gets a clean scene."""
import importlib
import json
from pathlib import Path
import sys

import bpy


def load(source, check):
    if source and source.lower().endswith(".blend"):
        result = bpy.ops.wm.open_mainfile(filepath=source, load_ui=False, use_scripts=False)
    else:
        bpy.ops.wm.read_factory_settings(use_empty=True)
        if not source:
            return
        # glTF stores separate vertices at hard normals. The importer only
        # merges those seams if it ignores normals. Keep them for renders.
        weld = check == "geometry"
        result = bpy.ops.import_scene.gltf(filepath=source, merge_vertices=weld,
                                           import_shading="FLAT" if weld else "NORMALS")
    if "FINISHED" not in result:
        raise RuntimeError("Could not open source")
    bpy.context.view_layer.update()


def main(directory):
    request = json.loads((directory / "request.json").read_text())
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    results = {}
    for name, options in request["checks"].items():
        if name not in ("geometry", "fit", "alignment", "studio", "delivery"):
            raise ValueError("Unknown inspection")
        module = importlib.import_module(name)
        load(request["source"], name)
        if name == "geometry" and "objects" not in options:
            options["objects"] = [obj.name for obj in bpy.context.visible_objects if obj.type == "MESH"]
        out = directory / name
        out.mkdir()
        results[name] = module.run(options, out)
    (directory / "results.json").write_text(json.dumps(results, allow_nan=False))


if __name__ == "__main__":
    main(Path(sys.argv[sys.argv.index("--") + 1]))
