"""Blender 4.2 reference setup and CPU inspection. See studio.md for the option shapes."""
from math import cos, isfinite, pi, sin
from pathlib import Path

import bpy
import numpy as np
from mathutils import Vector

from sculpt_visibility import renderable_objects


def _positive(value):
    if not isfinite(value) or value <= 0:
        raise ValueError("Expected a positive finite dimension")
    return value


def _object(collection, name, data, location):
    obj = bpy.data.objects.new(name, data)
    collection.objects.link(obj)
    obj.location = location
    return obj


def _camera(scene, name, eye, target, scale):
    if len(eye) != 3 or len(target) != 3 or not all(map(isfinite, (*eye, *target))):
        raise ValueError("Camera eye and target each need three finite coordinates")
    if (eye - target).length < .001:
        raise ValueError("Camera eye and target must be distinct")
    data = bpy.data.cameras.new(name)
    data.type = 'ORTHO'
    data.ortho_scale = _positive(scale)
    data.clip_start = .001
    cam = _object(scene.collection, name, data, eye)
    cam.rotation_euler = (target - eye).to_track_quat('-Z', 'Y').to_euler()
    if eye.xy == target.xy:  # Nose left from above or below
        cam.rotation_euler = (0 if eye.z > target.z else pi, 0, pi)
    return cam


def _lights(scene, center, size):
    for name, direction, power in [('Key', (1, 1, 1.6), 42), ('Fill', (-1, 1, .5), 12),
                                   ('Rim', (-.4, -1, 1), 38)]:
        light = bpy.data.lights.new(name, 'AREA')
        light.energy = power * size**2
        light.shape = 'RECTANGLE'
        light.size, light.size_y = size, size * .36
        obj = _object(scene.collection, name, light, center + Vector(direction) * size)
        obj.rotation_euler = (-Vector(direction)).to_track_quat('-Z', 'Y').to_euler()


def _guide(collection, name, origin, paths):
    curve = bpy.data.curves.new(name, 'CURVE')
    curve.dimensions = '3D'
    for path in paths:
        line = curve.splines.new('POLY')
        line.points.add(len(path) - 1)
        for point, xyz in zip(line.points, path):
            point.co = (*xyz, 1)
    _object(collection, name, curve, origin)


def _prepare(cfg, path):
    scene = bpy.context.scene
    if scene.objects:
        raise ValueError("Prepare needs an empty scene")
    length, width, height = map(_positive, cfg['dimensions'])
    center = Vector((0, 0, height / 2))
    scene.unit_settings.system = 'METRIC'
    scene.unit_settings.scale_length = 1
    guides = bpy.data.collections.new("Guides")
    scene.collection.children.link(guides)
    guides.hide_render = guides.hide_select = True
    box = _object(guides, "Body bounds", None, center)
    box.empty_display_type = 'CUBE'
    box.scale = (length / 2, width / 2, height / 2)
    for name in ('front', 'rear'):
        axle = cfg['axles'][name]
        x = axle['x']
        track, radius, tread = (_positive(axle[k]) for k in ('track', 'radius', 'width'))
        if not isfinite(x) or not -length / 2 < x < length / 2 or track <= tread:
            raise ValueError(f"Check {name} axle position and track")
        _guide(guides, name + " axle", (x, 0, radius), [[(0, -track/2, 0), (0, track/2, 0)]])
        for side, sign in [('left', 1), ('right', -1)]:
            rings = [[(radius*cos(i*pi/32), y, radius*sin(i*pi/32)) for i in range(65)]
                     for y in (-tread/2, tread/2)]
            ribs = [[a, b] for a, b in zip(rings[0][:-1:8], rings[1][:-1:8])]
            cross = [[(-.04, 0, 0), (.04, 0, 0)], [(0, 0, -.04), (0, 0, .04)]]
            _guide(guides, f"{name} {side} tire", (x, sign*track/2, radius), rings + ribs + cross)
    if cfg['axles']['front']['x'] <= cfg['axles']['rear']['x']:
        raise ValueError("Front axle must be ahead of rear (+X)")

    scene.render.resolution_x, scene.render.resolution_y = 1600, 900
    views = {'left': (0, 1, 0), 'right': (0, -1, 0), 'front': (1, 0, 0),
             'rear': (-1, 0, 0), 'top': (0, 0, 1)}
    backgrounds = cfg.get('backgrounds', {})
    if not isinstance(backgrounds, dict) or backgrounds.keys() - views.keys():
        raise ValueError("Background must name a left, right, front, rear or top view")
    for name, direction in views.items():
        span = max(width if direction[0] else length, (width if direction[2] else height) * 16/9)
        cam = _camera(scene, name, center + Vector(direction)*10, center, span * 1.1)
        if name in backgrounds:
            image = bpy.data.images.load(str(Path(backgrounds[name]).resolve()))
            if not image.size[0]:
                raise ValueError(f"Cannot decode {name} background")
            image.pack()
            image.name = name + " reference"
            image.filepath_raw = "//" + name + Path(backgrounds[name]).suffix
            cam.data.show_background_images = True
            bg = cam.data.background_images.new()
            bg.image, bg.frame_method, bg.alpha = image, 'FIT', .6
        if name == 'left':
            scene.camera = cam
    _lights(scene, center, length)
    art = bpy.data.collections.new("Art")
    scene.collection.children.link(art)
    bpy.context.view_layer.active_layer_collection = bpy.context.view_layer.layer_collection.children[art.name]
    if 'FINISHED' not in bpy.ops.wm.save_as_mainfile(filepath=str(path), copy=True):
        raise RuntimeError("Could not save reference.blend")


def _zebra(world):
    # Parallel white strips in the environment. Only glossy reflections see them.
    world.use_nodes = True
    world.cycles.sampling_method = 'NONE'  # No direct lighting on the mirror
    nodes, links = world.node_tree.nodes, world.node_tree.links
    coords = nodes.new('ShaderNodeTexCoord')
    wave = nodes.new('ShaderNodeTexWave')
    wave.bands_direction = 'Z'
    wave.inputs['Scale'].default_value = 2
    links.new(coords.outputs['Generated'], wave.inputs['Vector'])
    ramp = nodes.new('ShaderNodeValToRGB')
    dark, bright = ramp.color_ramp.elements
    dark.position, dark.color = .49, (.006, .006, .006, 1)
    bright.position, bright.color = .51, (2, 2, 2, 1)
    links.new(wave.outputs['Fac'], ramp.inputs['Fac'])
    links.new(ramp.outputs['Color'], nodes['Background'].inputs['Color'])


def _render(cfg, paths):
    # Snapshot evaluated geometry only. Source lights, materials and compositor stay out.
    graph = bpy.context.evaluated_depsgraph_get()
    renderable = renderable_objects(bpy.context.scene)
    meshes = [obj.evaluated_get(graph) for obj in bpy.context.visible_objects
              if obj.type == 'MESH' and obj in renderable]
    if not meshes:
        raise ValueError("Render needs a visible mesh")
    scene = bpy.data.scenes.new("Inspection")
    scene.world = bpy.data.worlds.new("Studio")
    scene.world.color = (.22, .22, .22)
    points = []
    for obj in meshes:
        data = bpy.data.meshes.new_from_object(obj)
        data.materials.clear()
        # A standalone object cannot represent shear from a scaled parent.
        data.transform(obj.matrix_world)
        if obj.matrix_world.is_negative:
            data.flip_normals()
        _object(scene.collection, obj.name, data, (0, 0, 0))
        points.extend(obj.matrix_world @ Vector(c) for c in obj.bound_box)
    lo, hi = (Vector(map(fn, zip(*points))) for fn in (min, max))
    center = (lo + hi) / 2
    size = _positive((hi - lo).length)
    _lights(scene, center, size)
    render = scene.render
    render.engine = 'CYCLES'
    scene.cycles.device = 'CPU'
    scene.cycles.samples = _positive(cfg.get('samples', 16))
    scene.cycles.use_denoising = False
    render.film_transparent = True
    render.image_settings.file_format = 'PNG'
    render.image_settings.color_mode = 'RGBA'
    render.resolution_percentage = 100
    render.resolution_x, render.resolution_y = map(_positive, cfg.get('resolution', (1280, 720)))
    if 'camera' in cfg:
        cam = cfg['camera']
        scene.camera = _camera(scene, "Detail", Vector(cam['eye']), Vector(cam['target']), cam['scale'])
    else:
        eye = center + Vector((1, 1.4, .55)) * size
        cam = _camera(scene, "Overview", eye, center, size)
        aspect = render.resolution_x / render.resolution_y
        to_camera = cam.rotation_euler.to_matrix().transposed()
        projected = [to_camera @ (p - center) for p in points]
        cam.data.ortho_scale = 2.2 * max(max(abs(p.x), abs(p.y)*aspect) for p in projected) / min(1, aspect)
        scene.camera = cam
    material = bpy.data.materials.new("Inspection")
    material.use_nodes = True
    shader = material.node_tree.nodes['Principled BSDF']
    shader.inputs['Base Color'].default_value = (.5, .5, .5, 1)
    scene.view_layers[0].material_override = material
    for style, path in paths.items():
        if style == 'zebra':
            for obj in scene.objects:
                if obj.type == 'LIGHT':
                    obj.hide_render = True
            _zebra(scene.world)
            shader.inputs['Metallic'].default_value = 1
            shader.inputs['Roughness'].default_value = .015
        render.filepath = str(path)
        if 'FINISHED' not in bpy.ops.render.render(scene=scene.name, write_still=True):
            raise RuntimeError(f"Could not render {style}")
        image = bpy.data.images.load(str(path))
        try:
            pixels = np.empty(len(image.pixels), dtype=np.float32)
            image.pixels.foreach_get(pixels)
            if not pixels[3::4].any():
                raise ValueError(f"Empty {style} view. Check camera and mesh visibility")
        finally:
            bpy.data.images.remove(image)


def run(config, out):
    """Run once in a fresh Blender process. Never save the loaded scene in place."""
    try:
        mode = config['mode']
        if mode not in ('prepare', 'render'):
            raise ValueError("Choose prepare or render")
        keys = {'dimensions', 'axles', 'backgrounds'} if mode == 'prepare' else {'resolution', 'camera', 'samples'}
        if config.keys() - keys - {'mode'}:
            raise ValueError(f"Unknown option for studio {mode}")
        files = {'reference': 'reference.blend'} if mode == 'prepare' else {
            'neutral': 'neutral.png', 'zebra': 'zebra.png'}
        paths = {key: out.resolve() / name for key, name in files.items()}
        for path in paths.values():
            if path.exists() or path.is_symlink():
                raise ValueError(f"Refusing to replace {path.name}")
        if mode == 'prepare':
            _prepare(config, paths['reference'])
        else:
            _render(config, paths)
        return {'issues': [], 'artifacts': {key: str(path) for key, path in paths.items()}}
    except KeyError as exc:
        return {'issues': [f"Missing studio option {exc}"], 'artifacts': {}}
    except (TypeError, ValueError, RuntimeError, OSError, OverflowError) as exc:
        return {'issues': [str(exc)], 'artifacts': {}}
