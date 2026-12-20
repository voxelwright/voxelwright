"""blender -b -t 2 --factory-startup --python-exit-code 1 -P engine/factory/sculpt/test_studio.py"""
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import studio


def success(config, folder):
    result = json.loads(json.dumps(studio.run(config, folder)))
    assert not result['issues'], result
    return {key: Path(path) for key, path in result['artifacts'].items()}


def pixels(path):
    image = bpy.data.images.load(str(path))
    data = np.empty(len(image.pixels), dtype=np.float32)
    image.pixels.foreach_get(data)
    bpy.data.images.remove(image)
    return data.reshape(256, 384, 4)


def check(root):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    assert studio.run({'mode': 'render'}, root)['issues']
    photo = root / "fixture.png"
    img = bpy.data.images.new('fixture', width=64, height=36)
    img.generated_color = (.2, .4, .6, 1)
    img.save(filepath=str(photo))
    bpy.data.images.remove(img)
    config = dict(mode='prepare', dimensions=[4.4, 1.9, 1.5],
                  axles={name: dict(x=x, track=1.6, radius=.33, width=.24)
                         for name, x in [('front', 1.3), ('rear', -1.3)]},
                  backgrounds={'left': str(photo)})
    source = success(config, root)['reference']
    original = source.read_bytes()
    photo.unlink()
    bpy.ops.wm.open_mainfile(filepath=str(source))
    scene = bpy.context.scene
    assert not bpy.data.collections['Art'].objects and not any(o.type == 'MESH' for o in scene.objects)
    assert scene.unit_settings.system == 'METRIC' and scene.unit_settings.scale_length == 1
    assert bpy.data.collections['Guides'].hide_render
    assert np.allclose(scene.objects['Body bounds'].scale, [2.2, .95, .75])
    assert np.allclose(scene.objects['front left tire'].location, [1.3, .8, .33])
    assert np.allclose(scene.objects['rear right tire'].dimensions, [.66, .24, .66])
    assert sum(o.type == 'LIGHT' for o in scene.objects) == 3
    for name, axis in [('left', (0,1,0)), ('right', (0,-1,0)), ('top', (0,0,1)),
                       ('front', (1,0,0)), ('rear', (-1,0,0))]:
        cam = scene.objects[name]
        assert cam.data.type == 'ORTHO'
        assert np.allclose(cam.matrix_world.col[2].xyz, axis, atol=1e-6)
    assert scene.objects['top'].matrix_world.col[0].x < -.99
    image = scene.camera.data.background_images[0].image
    assert image.packed_file and tuple(image.size) == (64, 36)
    assert studio.run(config, root)['issues'] and original == source.read_bytes()
    print("OK standalone scene, guides, cameras, packed background and overwrite refusal")

    center = [1.3, .8, .33]
    bpy.ops.mesh.primitive_uv_sphere_add(segments=96, ring_count=64, radius=.33, location=center)
    bpy.ops.object.shade_smooth()
    obj = bpy.context.object
    paint = bpy.data.materials.new('Red')
    paint.diffuse_color = (1, 0, 0, 1)
    obj.data.materials.append(paint)
    source = root / 'sculpt.blend'
    bpy.ops.wm.save_as_mainfile(filepath=str(source))
    original = source.read_bytes()
    options = dict(mode='render', resolution=[384, 256], samples=16)
    detail = dict(eye=[1.3, 3, .33], target=center, scale=1.2)
    paths = success(dict(options, camera=detail), root)
    assert obj.active_material == paint and bpy.context.scene == scene and original == source.read_bytes()
    neutral, zebra = (pixels(paths[key]) for key in ('neutral', 'zebra'))
    for img in (neutral, zebra):
        y, x = np.where(img[:, :, 3] > .5)
        assert np.allclose([x.min(), x.max(), y.min(), y.max()], [86, 297, 22, 233], atol=2)
    gray = neutral[neutral[:, :, 3] == 1, :3]
    assert np.ptp(gray.mean(axis=0)) < .03 and gray.std() > .06
    assert np.percentile(gray, 95) < .88
    stripe = zebra[50:206, 192, 0]
    assert stripe.min() < .2 and stripe.max() > .8
    assert 8 <= np.count_nonzero(np.diff(stripe > .5)) <= 32
    assert studio.run(options, root)['issues']
    print("OK custom framing, neutral values, reflection bands and unmodified source")

    auto = root / 'auto'
    auto.mkdir()
    obj.data.materials.clear()
    obj.scale = (2.3, .85, .7)
    hidden = obj.copy()
    hidden.location.x = -8
    bpy.data.collections["Guides"].objects.link(hidden)
    for path in success(options, auto).values():
        img = pixels(path)
        assert img[128, 192, 3] == 1 and not img[[0,-1], :, 3].any() and not img[:, [0,-1], 3].any()
    print("OK automatic framing and material-free mesh")

    miss = root / 'miss'
    miss.mkdir()
    camera = dict(eye=[0, 3, 0], target=[0, 0, 0], scale=.5)
    result = studio.run(dict(options, camera=camera), miss)
    assert result['issues'] and not result['artifacts'] and not (miss / 'zebra.png').exists()
    print("OK empty crop reported")
    under = root / 'under'
    under.mkdir()
    success(dict(options, camera=dict(detail, eye=[1.3, .8, -1])), under)
    print("OK camera looking straight up")

    # Decomposing this parented world matrix loses its shear.
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.object.empty_add()
    parent = bpy.context.object
    parent.scale = (2, 1, 1)
    bpy.ops.mesh.primitive_cube_add(size=1)
    cube = bpy.context.object
    cube.parent = parent
    cube.rotation_euler.z = np.pi / 4
    cube.modifiers.new('Rounded', 'BEVEL').width = .08
    shear = root / 'shear'
    shear.mkdir()
    top = dict(eye=[0, 0, 5], target=[0, 0, 0], scale=3.2)
    for path in success(dict(options, camera=top), shear).values():
        y, x = np.where(pixels(path)[:, :, 3] > .5)
        assert abs(np.ptp(x) - 2 * np.ptp(y)) <= 3, (np.ptp(x), np.ptp(y))
    print("OK evaluated parent shear")


if __name__ == '__main__':
    with TemporaryDirectory() as folder:
        check(Path(folder))
