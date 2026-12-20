"""Compare a saved Blender sculpt with its delivered GLB in a disposable process."""

from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

SIZE, BLOCK = 192, 8


def _triangles(mesh):
    # glTF splits seam vertices and regroups faces by material. Keep winding
    # and connectivity in position space, ignoring indices and cyclic starts.
    mesh.calc_loop_triangles()
    xyz = np.empty((len(mesh.vertices), 3), dtype=np.float32)
    mesh.vertices.foreach_get("co", xyz.ravel())
    indices = np.empty((len(mesh.loop_triangles), 3), dtype=np.int32)
    mesh.loop_triangles.foreach_get("vertices", indices.ravel())
    faces = xyz[indices]
    first = np.lexsort(faces.transpose(2, 0, 1))[:, :1]
    rows = faces[np.arange(len(faces))[:, None], (first + np.arange(3)) % 3].reshape(-1, 9)
    return rows[np.lexsort(rows.T)]


def _renderable(collection):
    if not collection.hide_render:
        yield from collection.objects
        for child in collection.children:
            yield from _renderable(child)


def _snapshot():
    # Freeze the same evaluated meshes for measurement and rendering. A new
    # scene keeps the file's lights, compositor and output settings out.
    stage = bpy.data.scenes.new("Delivery")
    root = bpy.data.objects.new("World", None)
    stage.collection.objects.link(root)
    graph = bpy.context.evaluated_depsgraph_get()
    renderable = set(_renderable(bpy.context.scene.collection))
    parts, corners = {}, []
    for obj in graph.objects:
        if obj.type != 'MESH' or obj.hide_render or obj.original not in renderable or not obj.data.polygons:
            continue
        if obj.name in parts:
            raise ValueError(f"ambiguous part name: {obj.name}")
        mesh = bpy.data.meshes.new_from_object(obj, depsgraph=graph)
        # Evaluated material IDs expire when we switch scenes.
        for i, slot in enumerate(obj.material_slots):
            mesh.materials[i] = slot.material.original if slot.material else None
        copy = bpy.data.objects.new(obj.name, mesh)
        stage.collection.objects.link(copy)
        # Store the full matrix without decomposing shear into rotation and
        # scale. Local vertices stay intact for materials and face comparison.
        copy.parent = root
        copy.matrix_parent_inverse = obj.matrix_world
        parts[obj.name] = np.array(obj.matrix_world), _triangles(mesh)
        corners.extend(obj.matrix_world @ Vector(p) for p in obj.bound_box)
    if not parts:
        raise ValueError("no renderable mesh faces")
    return stage, parts, np.array(corners)


def _views(camera, bounds):
    if camera:
        obj = bpy.context.scene.objects.get(camera)
        if obj is None or obj.type != 'CAMERA' or obj.data.type == 'PANO':
            raise ValueError(f"expected a perspective or orthographic camera named {camera!r}")
        obj = obj.evaluated_get(bpy.context.evaluated_depsgraph_get())
        fields = ("type", "lens", "sensor_fit", "sensor_width", "sensor_height",
                  "shift_x", "shift_y", "ortho_scale", "clip_start", "clip_end")
        return [(obj.matrix_world.copy(), {k: getattr(obj.data, k) for k in fields})]
    lo, hi = Vector(bounds.min(axis=0)), Vector(bounds.max(axis=0))
    span = (hi - lo).length
    views = []
    for side in (1, -1):
        direction = Vector((side, -1.5 * side, 0.65)).normalized()
        matrix = (-direction).to_track_quat('-Z', 'Y').to_matrix().to_4x4()
        matrix.translation = (lo + hi) / 2 + direction * (2 * span)
        views.append((matrix, dict(type='ORTHO', ortho_scale=1.08 * span, clip_end=4 * span)))
    return views


def _renders(stage, views, out, tag):
    bpy.context.window.scene = stage
    stage.render.engine = 'CYCLES'
    stage.cycles.device = 'CPU'
    stage.cycles.samples = 16
    stage.cycles.use_denoising = False
    stage.render.resolution_x = stage.render.resolution_y = SIZE
    stage.render.resolution_percentage = 100
    stage.render.film_transparent = True
    stage.render.image_settings.color_mode = 'RGBA'
    stage.view_settings.view_transform = 'Standard'
    stage.world = bpy.data.worlds.new("Fill")
    stage.world.color = (0.22,) * 3
    sun = bpy.data.objects.new("Key", bpy.data.lights.new("Key", 'SUN'))
    sun.data.energy, sun.data.angle = 2.5, 0.4
    sun.rotation_euler = (0.5, -0.6, 0)
    stage.collection.objects.link(sun)
    cam = bpy.data.objects.new("View", bpy.data.cameras.new("View"))
    stage.collection.objects.link(cam)
    stage.camera = cam
    frames = []
    for i, (matrix, settings) in enumerate(views):
        cam.matrix_world = matrix
        for key, value in settings.items():
            setattr(cam.data, key, value)
        path = out / f"{tag}-{i + 1}.png"
        stage.render.filepath = str(path)
        if path.exists() or bpy.ops.render.render(write_still=True) != {'FINISHED'}:
            raise RuntimeError(f"could not write fresh {path.name}")
        image = bpy.data.images.load(str(path), check_existing=False)
        image.colorspace_settings.name = 'Non-Color'
        rgba = np.array(image.pixels[:]).reshape(SIZE, SIZE, 4)
        if not np.isfinite(rgba).all() or rgba[:, :, 3].sum() < 64:
            raise ValueError(f"{path.name} has too little visible surface to compare")
        rgba[:, :, :3] *= rgba[:, :, 3:]
        frames.append(rgba)
    return frames


def run(config, out):
    issues = []
    result = {"issues": issues, "views": []}
    step = "reading inputs"
    try:
        glb = Path(bpy.path.abspath(str(config["glb"]))).resolve()
        if not bpy.data.filepath:
            raise ValueError("save the source .blend before checking delivery")
        if Path(bpy.data.filepath).stat().st_mtime_ns > glb.stat().st_mtime_ns:
            issues.append("Stale export: source .blend is newer than the GLB")
        with glb.open("rb") as stream:
            if stream.read(8) != b"glTF\x02\0\0\0":
                raise ValueError("expected a binary glTF 2.0 file")
        step = "checking source"
        stage, source, bounds = _snapshot()
        views = _views(config.get("camera"), bounds)
        expected = _renders(stage, views, out, "source")

        step = "importing GLB"
        if bpy.ops.wm.read_factory_settings(use_empty=True) != {'FINISHED'}:
            raise RuntimeError("could not reset the scene")
        if bpy.ops.import_scene.gltf(filepath=str(glb)) != {'FINISHED'}:
            raise RuntimeError("GLB import cancelled")
        stage, delivered, _ = _snapshot()
        for name in sorted(source.keys() - delivered.keys()):
            issues.append(f"Missing GLB part: {name}")
        for name in sorted(delivered.keys() - source.keys()):
            issues.append(f"Unexpected GLB part: {name}")
        for name in sorted(source.keys() & delivered.keys()):
            matrix, faces = source[name]
            actual, triangles = delivered[name]
            if not np.allclose(matrix, actual, atol=1e-5, rtol=1e-6):
                issues.append(f"World transform changed: {name}")
            if faces.shape != triangles.shape or not np.allclose(faces, triangles, atol=1e-6, rtol=0):
                issues.append(f"Evaluated geometry changed: {name}")

        step = "comparing renders"
        frames = _renders(stage, views, out, "glb")
        for i, (a, b) in enumerate(zip(expected, frames, strict=True), 1):
            # Average before taking absolute differences to suppress sample noise.
            tiles = SIZE // BLOCK
            blocks = (a - b).reshape(tiles, BLOCK, tiles, BLOCK, 4)
            delta = np.abs(blocks.mean(axis=(1, 3)))
            peak = float(delta.max())
            coverage = np.maximum(a[:, :, 3], b[:, :, 3]).sum()
            mean = float(delta.max(axis=2).sum() * BLOCK**2 / coverage)
            result["views"].append(dict(source=f"source-{i}.png", glb=f"glb-{i}.png",
                                        peak=peak, mean=mean))
            if peak > 0.10 or mean > 0.03:
                issues.append(f"Visible material or silhouette difference in view {i} "
                              f"(peak {peak:.1%}, mean {mean:.1%})")
    except Exception as exc:
        issues.append(f"Delivery failed while {step}: {exc}")
    return result
