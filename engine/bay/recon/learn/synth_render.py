"""Draws synth.py's scenes in Blender 4.2 with Cycles. Runs inside Blender and knows nothing of fronts or labels.

    blender -b --factory-startup -P synth_render.py -- FOLDER [samples]

FOLDER holds one folder a scene: scene.npz (polygons, atlas) and scene.json (light, views). Each view gets
<n>-c.exr (colour, linear), <n>-d.exr (metres along the ray) and <n>-o.exr (what the ray met, front.HIDES), cut to the window of the panorama it names. A scene that
is done holds `drawn`. The program waits for new scenes until FOLDER/last exists, so one Blender serves a whole batch.
Any other renderer that reads scene.npz and writes these files can take its place."""
import json
import math
import os
import sys
import time

import bpy
import numpy as np

ROOT, SAMPLES = sys.argv[sys.argv.index('--') + 1], int((sys.argv[sys.argv.index('--') + 2:] or ['48'])[0])
MATS = ['paint', 'clapboard', 'shingle', 'stucco', 'brick', 'concrete', 'tile', 'glass', 'metal', 'wood', 'cloth', 'image',
        'leaf', 'room', 'curtain', 'blind', 'asphalt', 'pavement', 'gloss', 'bark', 'mirror', 'corrugated', 'lit', 'shine', 'decal']


def device():
    p = bpy.context.preferences.addons['cycles'].preferences
    for kind in ('OPTIX', 'CUDA'):
        try:
            p.compute_device_type = kind
            p.get_devices()
        except TypeError:
            continue
        on = [d for d in p.devices if d.type == kind]
        if on:
            for d in p.devices:
                d.use = d.type == kind
            bpy.context.scene.cycles.device = 'GPU'
            return f'{kind} {on[0].name}'
    bpy.context.scene.cycles.device = 'CPU'
    return 'CPU'


class Nodes:
    def __init__(self, tree):
        self.t = tree

    def __call__(self, kind, *inputs, **props):
        n = self.t.nodes.new(kind)
        for k, v in props.items():
            setattr(n, k, v)
        for i, v in enumerate(inputs):
            if v is not None:
                self.set(n.inputs[i], v)
        return n

    def set(self, socket, v):
        if hasattr(v, 'is_output'):
            self.t.links.new(v, socket)
        else:
            socket.default_value = v

    def math(self, op, *v):
        return self('ShaderNodeMath', *v, operation=op).outputs[0]


def material(name, atlas, w=None):
    w = w or {}
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    t = m.node_tree
    t.nodes.clear()
    n = Nodes(t)
    out = n('ShaderNodeOutputMaterial')
    col = n('ShaderNodeAttribute', attribute_name='col').outputs['Color']
    uv = n('ShaderNodeUVMap', uv_map='uv').outputs[0]
    xyz = n('ShaderNodeSeparateXYZ', uv)
    u, v = xyz.outputs[0], xyz.outputs[1]
    where = n('ShaderNodeNewGeometry').outputs['Position']

    def noise(scale, detail=3., at=None):
        k = n('ShaderNodeTexNoise')
        n.set(k.inputs['Vector'], at or where)
        k.inputs['Scale'].default_value, k.inputs['Detail'].default_value = scale, detail
        return k.outputs['Fac']

    def shade(c, f):       # colour times a number
        k = n('ShaderNodeVectorMath', operation='SCALE')
        n.set(k.inputs[0], c)
        n.set(k.inputs['Scale'], f)
        return k.outputs[0]

    def span(x, a, b):
        k = n('ShaderNodeMapRange')
        n.set(k.inputs['Value'], x)
        k.inputs['To Min'].default_value, k.inputs['To Max'].default_value = a, b
        return k.outputs[0]

    if name in ('glass', 'shine'):
        wave = n('ShaderNodeBump')
        wave.inputs['Strength'].default_value, wave.inputs['Distance'].default_value = .12, .02
        n.set(wave.inputs['Height'], noise(1.3, 1.))
        gloss = n('ShaderNodeBsdfGlossy')
        gloss.inputs['Roughness'].default_value = .01
        n.set(gloss.inputs['Normal'], wave.outputs[0])
        clear = n('ShaderNodeBsdfTransparent')
        clear.inputs[0].default_value = (.82, .86, .85, 1)
        # a thin pane reflects alike from both sides. The Fresnel node takes the back of it for the inside of solid glass,
        # and then hardly any light reaches what stands behind a window
        g = n('ShaderNodeNewGeometry')
        dot = n('ShaderNodeVectorMath', g.outputs['Normal'], g.outputs['Incoming'], operation='DOT_PRODUCT').outputs['Value']
        rim = n.math('POWER', n.math('SUBTRACT', 1., n.math('ABSOLUTE', dot)), 5.)
        mix = n('ShaderNodeMixShader', n.math('ADD', .11 if name == 'glass' else .34, n.math('MULTIPLY', rim, .89 if name == 'glass' else .66)), clear.outputs[0], gloss.outputs[0])
        n.set(out.inputs[0], mix.outputs[0])
        return m
    if name in ('curtain', 'leaf'):
        if name == 'curtain':
            # folds hang straight, but no two are as wide or as deep
            hang = n('ShaderNodeVectorMath', uv, (1., .12, 1.), operation='MULTIPLY').outputs[0]
            fold = n.math('SINE', n.math('ADD', n.math('MULTIPLY', u, 48.), n.math('MULTIPLY', noise(3.2, 2., hang), 34.)))
            col = shade(col, n.math('MULTIPLY', span(n.math('MULTIPLY', fold, noise(5., 2., hang)), .72, 1.16), span(noise(.9), .82, 1.12)))
        else:
            col = shade(col, span(noise(9.), .5, 1.5))
        a, b = n('ShaderNodeBsdfDiffuse', col), n('ShaderNodeBsdfTranslucent', col)
        mix = n('ShaderNodeMixShader', .35, a.outputs[0], b.outputs[0])
        if name == 'leaf':      # a waxed leaf gives back some of the sky
            shine = n('ShaderNodeBsdfGlossy')
            shine.inputs['Roughness'].default_value = .4
            mix = n('ShaderNodeMixShader', .1, mix.outputs[0], shine.outputs[0])
        n.set(out.inputs[0], mix.outputs[0])
        return m
    if name in ('room', 'lit'):
        a = n('ShaderNodeBsdfDiffuse', shade(col, span(noise(3.), .5, 1.2)))
        e = n('ShaderNodeEmission', col, .03 if name == 'room' else .38)
        n.set(out.inputs[0], n('ShaderNodeAddShader', a.outputs[0], e.outputs[0]).outputs[0])
        return m
    b = n('ShaderNodeBsdfPrincipled')
    n.set(out.inputs[0], b.outputs[0])
    rough, height, deep = .75, None, .01
    runs = n('ShaderNodeVectorMath', uv, (7., .5, 1.), operation='MULTIPLY').outputs[0]
    dirt = n.math('MULTIPLY', n.math('MULTIPLY', span(noise(.7, 6.), .8, 1.14), span(noise(22., 4.), .9, 1.1)), span(noise(1., 4., runs), .82, 1.14))
    old = n('ShaderNodeMapRange')      # patches: paint gone thin, repairs, grime
    n.set(old.inputs['Value'], noise(2.3, 7.))
    for k, x in (('From Min', .6), ('From Max', .66), ('To Min', 1.), ('To Max', .8)):
        old.inputs[k].default_value = x
    dirt = n.math('MULTIPLY', dirt, old.outputs[0])
    if w.get('wear'):      # the same marks again, stronger on a wall long unpainted: streaks that run down, and grime in patches
        drip = n('ShaderNodeVectorMath', uv, (3.1, .16, 1.), operation='MULTIPLY').outputs[0]
        streak = n('ShaderNodeMapRange')
        n.set(streak.inputs['Value'], noise(1.7, 6., drip))
        for k, x in (('From Min', .52), ('From Max', .74), ('To Min', 1.), ('To Max', 1 - .17 * w['wear'])):
            streak.inputs[k].default_value = x
        dirt = n.math('MULTIPLY', dirt, n.math('MULTIPLY', streak.outputs[0], span(noise(.35, 3.), 1 - .09 * w['wear'], 1 + .07 * w['wear'])))
    if name == 'image':
        tex = n('ShaderNodeTexImage', image=atlas)
        n.set(tex.inputs[0], n('ShaderNodeUVMap', uv_map='im').outputs[0])
        col = tex.outputs[0]
        rough = .5
    elif name == 'decal':      # letters: solid where the sheet says so, and nothing between them
        tex = n('ShaderNodeTexImage', image=atlas)
        n.set(tex.inputs[0], n('ShaderNodeUVMap', uv_map='im').outputs[0])
        n.set(b.inputs['Base Color'], tex.outputs[0])
        b.inputs['Roughness'].default_value = .5
        n.set(out.inputs[0], n('ShaderNodeMixShader', tex.outputs[1], n('ShaderNodeBsdfTransparent').outputs[0], b.outputs[0]).outputs[0])
        return m
    elif name == 'clapboard':
        saw = n.math('FRACT', n.math('DIVIDE', v, w.get('lap', .115)))
        col = shade(col, n.math('SUBTRACT', 1., n.math('MULTIPLY', n.math('GREATER_THAN', saw, .9), .45)))
        height, deep = n.math('SUBTRACT', 1., saw), .02
    elif name in ('shingle', 'brick', 'tile'):
        k = n('ShaderNodeTexBrick')
        w, h, mortar = {'shingle': (.13, .14, .006), 'brick': (.21, .07, .009), 'tile': (.15, .15, .004)}[name]
        n.set(k.inputs['Vector'], uv)
        n.set(k.inputs['Color1'], shade(col, .78 if name == 'brick' else .9))
        n.set(k.inputs['Color2'], shade(col, 1.22 if name == 'brick' else 1.08))
        if name == 'brick':
            grey = n('ShaderNodeMix', data_type='RGBA')
            n.set(grey.inputs['A'], col)
            grey.inputs['Factor'].default_value, grey.inputs['B'].default_value = .45, (.3, .28, .25, 1)
            n.set(k.inputs['Mortar'], grey.outputs['Result'])
        else:
            n.set(k.inputs['Mortar'], shade(col, .45 if name == 'shingle' else .75))
        k.inputs['Scale'].default_value, k.inputs['Mortar Size'].default_value = 1, mortar
        k.inputs['Brick Width'].default_value, k.inputs['Row Height'].default_value = w, h
        if name == 'tile':
            k.offset, rough = 0, .25
        col, height, deep = k.outputs[0], n.math('SUBTRACT', 1., k.outputs[1]), .008
    elif name in ('stucco', 'concrete'):
        height, deep = noise(28. if name == 'stucco' else 14., 8.), .03
    elif name == 'wood':
        st = n('ShaderNodeVectorMath', uv, (90., 5., 1.), operation='MULTIPLY').outputs[0]
        col, rough = shade(col, span(noise(1., 3., st), .85, 1.12)), .45
    elif name == 'blind':
        col = shade(col, span(n.math('FRACT', n.math('DIVIDE', v, .05)), .55, 1.05))
    elif name == 'corrugated':
        s = n.math('SINE', n.math('MULTIPLY', v, 75.))
        height, deep, rough = s, .012, .4
        col = shade(col, span(s, .8, 1.05))
    elif name == 'asphalt':
        col, rough = shade(col, span(noise(90., 2.), .6, 1.4)), .9
    elif name == 'pavement':
        k = n('ShaderNodeTexBrick', offset=0)
        n.set(k.inputs['Vector'], uv)
        for c, f in (('Color1', .92), ('Color2', 1.06), ('Mortar', .45)):
            n.set(k.inputs[c], shade(col, f))
        k.inputs['Scale'].default_value, k.inputs['Mortar Size'].default_value = 1, .008
        k.inputs['Brick Width'].default_value, k.inputs['Row Height'].default_value = .9, .9
        col = k.outputs[0]
    elif name in ('gloss', 'mirror', 'metal'):
        rough = {'gloss': .4, 'mirror': .04, 'metal': .45}[name]
        dirt = n.math('MULTIPLY', span(noise(3., 5.), .84, 1.1), span(noise(40., 3.), .92, 1.07))
    n.set(b.inputs['Base Color'], shade(col, dirt))
    b.inputs['Roughness'].default_value = rough
    if name == 'mirror':
        b.inputs['Specular IOR Level'].default_value = .9
    if height is not None:
        k = n('ShaderNodeBump')
        k.inputs['Strength'].default_value, k.inputs['Distance'].default_value = .8, deep
        n.set(k.inputs['Height'], height)
        n.set(b.inputs['Normal'], k.outputs[0])
    return m


def meshes(s, mats):
    """One object for each thing that can stand before a wall, so that the render can say which it met."""
    at = np.repeat(np.arange(len(s['sizes'])), s['sizes'])
    for who in np.unique(s['who']):
        on = s['who'] == who
        loop = on[at]
        used, loops = np.unique(s['loops'][loop], return_inverse=True)
        part = {k: s[k][on] for k in ('sizes', 'mat', 'col')} | {k: s[k][loop] for k in ('uv', 'im')} | {'v': s['v'][used], 'loops': loops.ravel().astype(np.int32)}
        mesh(part, mats).pass_index = int(who)


def mesh(s, mats):
    me = bpy.data.meshes.new('front')
    v = s['v'][:, [0, 2, 1]] * np.array([1, -1, 1], np.float32)       # (along, up, out) to Blender's x, y, z: out is -y
    me.vertices.add(len(v))
    me.vertices.foreach_set('co', v.ravel())
    me.loops.add(len(s['loops']))
    me.loops.foreach_set('vertex_index', s['loops'])
    me.polygons.add(len(s['sizes']))
    me.polygons.foreach_set('loop_start', np.r_[0, np.cumsum(s['sizes'])[:-1]].astype(np.int32))
    me.polygons.foreach_set('loop_total', s['sizes'])
    for m in mats:
        me.materials.append(m)
    me.polygons.foreach_set('material_index', s['mat'])
    c = me.attributes.new('col', 'FLOAT_COLOR', 'FACE')
    c.data.foreach_set('color', np.c_[s['col'], np.ones(len(s['col']))].astype(np.float32).ravel())
    for k in ('uv', 'im'):
        me.uv_layers.new(name=k).data.foreach_set('uv', s[k].ravel())
    me.update(calc_edges=True)
    me.shade_flat()
    ob = bpy.data.objects.new('front', me)
    bpy.context.scene.collection.objects.link(ob)
    return ob


def light(w):
    world = bpy.data.worlds.new('sky')
    world.use_nodes = True
    bpy.context.scene.world = world
    t = world.node_tree
    t.nodes.clear()
    n = Nodes(t)
    out, bg = n('ShaderNodeOutputWorld'), n('ShaderNodeBackground')
    if w.get('hdri'):
        tex = n('ShaderNodeTexEnvironment', image=bpy.data.images.load(w['hdri']))
        turn = n('ShaderNodeMapping')
        n.set(turn.inputs['Vector'], n('ShaderNodeTexCoord').outputs['Generated'])
        turn.inputs['Rotation'].default_value = (0, 0, w['turn'])
        n.set(tex.inputs[0], turn.outputs[0])
        n.set(bg.inputs[0], tex.outputs[0])
    else:
        up = n('ShaderNodeSeparateXYZ', n('ShaderNodeTexCoord').outputs['Generated']).outputs[2]
        sky = n('ShaderNodeMix', data_type='RGBA')
        n.set(sky.inputs['Factor'], n.math('POWER', n.math('MAXIMUM', up, 0.), w.get('deep', .45)))
        sky.inputs['A'].default_value, sky.inputs['B'].default_value = (*w['horizon'], 1), (*w['zenith'], 1)
        # clouds: a lit layer over the clear sky, thick or thin
        at = n('ShaderNodeVectorMath', n('ShaderNodeTexCoord').outputs['Generated'], (1., 1., 2.6), operation='MULTIPLY').outputs[0]
        k = n('ShaderNodeTexNoise')
        n.set(k.inputs['Vector'], n('ShaderNodeVectorMath', at, (w['seed'], 0., 0.), operation='ADD').outputs[0])
        k.inputs['Scale'].default_value, k.inputs['Detail'].default_value, k.inputs['Roughness'].default_value = 1.8, 5, .55
        r = n('ShaderNodeMapRange')
        n.set(r.inputs['Value'], k.outputs['Fac'])
        r.inputs['From Min'].default_value, r.inputs['From Max'].default_value = .72 - .5 * w['cloud'], .9 - .5 * w['cloud']
        mix = n('ShaderNodeMix', data_type='RGBA')
        n.set(mix.inputs['Factor'], r.outputs[0])
        n.set(mix.inputs['A'], sky.outputs['Result'])
        g = w['grey']
        n.set(mix.inputs['B'], (g, g * 1.02, g * 1.06, 1))
        n.set(bg.inputs[0], mix.outputs['Result'])
    bg.inputs[1].default_value = w['sky']
    n.set(out.inputs[0], bg.outputs[0])
    if w['sun'] > 0:
        sun = bpy.data.lights.new('sun', 'SUN')
        sun.energy, sun.angle, sun.color = w['sun'], w['soft'], w['tint']
        ob = bpy.data.objects.new('sun', sun)
        x, y, z = w['to']       # towards the sun, (along, up, out)
        ob.rotation_mode = 'QUATERNION'
        import mathutils
        ob.rotation_quaternion = mathutils.Vector((x, -z, y)).to_track_quat('Z', 'Y')
        bpy.context.scene.collection.objects.link(ob)


def camera(v):
    sc = bpy.context.scene
    cam = sc.camera
    R, c = np.array(v['R']), v['c']
    B = np.array([[1, 0, 0], [0, 0, -1], [0, 1, 0.]])      # world (x, y up, z south) to Blender
    m = np.eye(4)
    m[:3, :3] = B @ np.c_[R[0], -R[1], -R[2]]
    m[:3, 3] = B @ c
    import mathutils
    cam.matrix_world = mathutils.Matrix(m.tolist())
    W, H = v['pano']
    x0, y0, x1, y1 = v['box']
    sc.render.resolution_x, sc.render.resolution_y, sc.render.resolution_percentage = W, H, 100
    sc.render.use_border = sc.render.use_crop_to_border = True
    sc.render.border_min_x, sc.render.border_max_x = x0 / W, x1 / W
    sc.render.border_min_y, sc.render.border_max_y = 1 - y1 / H, 1 - y0 / H


def setup():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sc = bpy.context.scene
    sc.render.engine = 'CYCLES'
    what = device()
    c = sc.cycles
    c.samples, c.use_adaptive_sampling, c.adaptive_threshold = SAMPLES, True, .03
    c.use_denoising, c.denoiser = True, 'OPTIX' if what.startswith('OPTIX') else 'OPENIMAGEDENOISE'
    c.max_bounces, c.diffuse_bounces, c.glossy_bounces, c.transmission_bounces, c.transparent_max_bounces = 5, 2, 3, 2, 8
    c.caustics_reflective = c.caustics_refractive = False
    c.sample_clamp_indirect = 4
    sc.render.use_persistent_data = True
    sc.view_settings.view_transform = 'Raw'
    vl = sc.view_layers[0]
    vl.use_pass_z = vl.use_pass_object_index = True
    vl.pass_alpha_threshold = 0
    cam = bpy.data.cameras.new('pano')
    cam.type, cam.panorama_type = 'PANO', 'EQUIRECTANGULAR'
    cam.clip_start, cam.clip_end = .05, 500
    ob = bpy.data.objects.new('pano', cam)
    sc.collection.objects.link(ob)
    sc.camera = ob
    sc.use_nodes = True
    t = sc.node_tree
    t.nodes.clear()
    rl, f = t.nodes.new('CompositorNodeRLayers'), t.nodes.new('CompositorNodeOutputFile')
    f.format.file_format, f.format.color_mode, f.format.color_depth, f.format.exr_codec = 'OPEN_EXR', 'RGB', '16', 'NONE'
    f.file_slots.clear()
    f.file_slots.new('c')
    f.file_slots.new('d')
    d = f.file_slots['d']
    d.use_node_format = False
    d.format.file_format, d.format.color_mode, d.format.color_depth, d.format.exr_codec = 'OPEN_EXR', 'RGB', '32', 'NONE'
    f.file_slots.new('o')
    t.links.new(rl.outputs['IndexOB'], f.inputs['o'])
    t.links.new(rl.outputs['Image'], f.inputs['c'])
    t.links.new(rl.outputs['Depth'], f.inputs['d'])
    return f, what


def draw(folder):
    t = time.time()
    f, what = setup()
    with np.load(f'{folder}/scene.npz') as z:
        s = dict(z)
    job = json.loads(open(f'{folder}/scene.json').read())
    atlas = bpy.data.images.load(f'{folder}/atlas.png')
    atlas.alpha_mode = 'CHANNEL_PACKED'
    meshes(s, [material(k, atlas, job['light']) for k in MATS])
    light(job['light'])
    made, f.base_path = time.time() - t, folder
    for i, v in enumerate(job['views']):
        camera(v)
        f.file_slots[0].path, f.file_slots[1].path, f.file_slots[2].path = f'{i}-c', f'{i}-d', f'{i}-o'
        bpy.context.scene.cycles.seed = i
        bpy.ops.render.render(write_still=False)
        for k in 'cdo':
            os.replace(f'{folder}/{i}-{k}0001.exr', f'{folder}/{i}-{k}.exr')
    px = sum((v['box'][2] - v['box'][0]) * (v['box'][3] - v['box'][1]) for v in job['views']) / 1e6
    line = f'{os.path.basename(folder)}: {len(job["views"])} views, {px:.1f} Mpx, {len(s["sizes"])} polygons, made {made:.1f} s, drawn {time.time() - t - made:.1f} s on {what}'
    open(f'{folder}/drawn', 'w').write(line)
    print(line, flush=True)


if __name__ == '__main__':
    while True:
        todo = sorted(d for d in os.listdir(ROOT) if os.path.exists(f'{ROOT}/{d}/ready') and not os.path.exists(f'{ROOT}/{d}/drawn') and not os.path.exists(f'{ROOT}/{d}/failed'))
        for d in todo:
            try:
                draw(f'{ROOT}/{d}')
            except Exception as e:
                open(f'{ROOT}/{d}/failed', 'w').write(repr(e))
                print(d, 'FAILED', repr(e), flush=True)
        if not todo:
            if os.path.exists(f'{ROOT}/last'):
                break
            time.sleep(.5)
