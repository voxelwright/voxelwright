"""CPU smoke test. Run in Blender 4.2 with --factory-startup."""

import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import bpy
from bpy_extras.object_utils import world_to_camera_view
from mathutils import Matrix, Vector
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import alignment


def pixel(scene, point):
    x, y, _ = world_to_camera_view(scene, scene.camera, Vector(point))
    return [x * scene.render.resolution_x, (1 - y) * scene.render.resolution_y]


def test(root):
    def output(name):
        path = root / name
        path.mkdir()
        return path

    width, height = 320, 200
    scene = bpy.context.scene
    scene.render.resolution_x, scene.render.resolution_y = width, height
    camera = scene.camera
    cube = scene.objects["Cube"]
    cube.scale, cube.location.z = (1.5, 0.75, 0.45), 0.6
    camera.location = (4, 6, 3)
    camera.rotation_euler = (cube.location - camera.location).to_track_quat('-Z', 'Y').to_euler()
    camera.rotation_euler.rotate_axis('Z', 0.14)
    camera.data.lens = 52
    bpy.context.view_layer.update()
    expected = np.array(camera.matrix_world)
    points = [cube.matrix_world @ v.co for v in cube.data.vertices]
    landmarks = [dict(name=f"P{i}", xyz=list(p), uv=pixel(scene, p)) for i, p in enumerate(points)]
    roof = pixel(scene, cube.matrix_world @ Vector((0, -1, 1)))
    reference = root / "test.png"
    image = bpy.data.images.new("Reference", width, height)
    image.generated_color = (0.5, 0.2, 0.1, 1)
    image.filepath_raw = str(reference)
    image.save()
    original = reference.read_bytes()
    config = dict(reference=str(reference), landmarks=landmarks, profile=[roof], max_error_px=1.5)

    # Neither a guide around the sculpt nor geometry inside the near clip
    # plane should occlude the silhouette, even if visible in the viewport.
    guides = bpy.data.collections.new("Guides")
    scene.collection.children.link(guides)
    guides.hide_render = True
    guide = cube.copy()
    guides.objects.link(guide)
    guide.scale = (4, 4, 4)
    card = cube.copy()
    scene.collection.objects.link(card)
    card.matrix_world = camera.matrix_world @ Matrix.Translation((0, 0, -0.05))
    card.scale = (0.05, 0.05, 0.001)
    clean = alignment.run(config, output("clean"))
    json.dumps(clean, allow_nan=False)
    assert not clean["issues"], clean
    assert max(m["error_px"] for m in clean["landmarks"]) < 0.001
    assert abs(clean["lens_mm"] - 52) < 0.001
    overlay = bpy.data.images.load(str(root / "clean" / "overlay.png"))
    rgba = np.array(overlay.pixels[:]).reshape(height, width, 4)[::-1]
    x, y = map(int, roof)
    assert (rgba[y-2:y+3, x-2:x+3, 1:3] > 0.99).all(axis=2).any()
    assert np.allclose(rgba[0, 0], image.pixels[:4], atol=0.005)
    assert np.allclose(camera.matrix_world, expected) and reference.read_bytes() == original

    shift = cube.modifiers.new("Drop 30 cm", 'DISPLACE')
    shift.direction, shift.strength = 'Z', -0.6 / cube.scale.z
    moved = alignment.run(config, output("moved"))
    assert len(moved["issues"]) == 1 and moved["profile"][0]["error_px"] > 10, moved
    cube.modifiers.remove(shift)
    camera.location = (-3, 5, 2)
    camera.rotation_euler = (cube.location - camera.location).to_track_quat('-Z', 'Y').to_euler()
    camera.data.lens = 39
    bpy.context.view_layer.update()
    perturbed = [dict(p, uv=pixel(scene, p["xyz"])) for p in landmarks]
    perturbed[0]["uv"][0] += 12
    noisy = alignment.run(dict(config, landmarks=perturbed, profile=[]), output("noisy"))
    assert len(noisy["issues"]) == 1 and noisy["landmarks"][0]["error_px"] > 10, noisy
    assert abs(noisy["lens_mm"] - 39) < 1, noisy

    failures = [
        landmarks[:5],
        landmarks[:7] + [landmarks[0]],
        [dict(p, xyz=[i % 3, i // 3, 0]) for i, p in enumerate(landmarks)],
        [dict(p, uv=[10, 20]) for p in landmarks],
        [dict(p, uv=[160 + 50 * p["xyz"][0], 100 - 50 * p["xyz"][2]]) for p in landmarks],
        [dict(p, uv=[float("nan"), 1]) for p in landmarks],
    ]
    for i, bad in enumerate(failures):
        with np.testing.assert_raises(ValueError):
            alignment.run(dict(config, landmarks=bad), output(f"bad-{i}"))
    with np.testing.assert_raises(ValueError):
        alignment.run(config, root / "clean")

    with bpy.data.libraries.load(str(root / "clean" / "camera.blend")) as (source, dest):
        assert not source.images and not source.meshes
        dest.scenes = source.scenes
    saved, = dest.scenes
    saved.view_layers[0].update()
    assert np.allclose(saved.camera.matrix_world, expected, atol=1e-5)
    for point in landmarks:
        assert np.allclose(pixel(saved, point["xyz"]), point["uv"], atol=0.001, rtol=0)
    print(f"alignment OK: lens {clean['lens_mm']:.3f} mm, profile {clean['profile'][0]['error_px']:.2f} px "
          f"before and {moved['profile'][0]['error_px']:.2f} px after displacement, "
          f"noisy pose {noisy['lens_mm']:.2f} mm, camera and overlay verified, {len(failures)+1} rejections")


with TemporaryDirectory() as temp:
    test(Path(temp))
