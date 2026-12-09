# One GLB of named nodes (husk10: pane normals from panes.npz *_N): outside, cabin, pane_* (dark tint, 25% see-through).   blender -b -P pack.py -- <work dir> <car.glb>
import bpy, sys, numpy as np
_a = sys.argv[sys.argv.index('--') + 1:]; OUTSIDE_ONLY = '--outside-only' in _a   # the uncut route (#1002): one `outside` node, no cabin and no panes
wd, outp = [a for a in _a if a != '--outside-only'][:2]
bpy.ops.wm.read_factory_settings(use_empty=True)
for n in (('outside',) if OUTSIDE_ONLY else ('outside', 'cabin')):
    bpy.ops.import_scene.gltf(filepath=f'{wd}/{n}.glb')
    for o in bpy.context.selected_objects:
        if o.type == 'MESH': o.name = n; o.data.name = n
m = bpy.data.materials.new('pane_tint'); m.use_nodes = True; b = m.node_tree.nodes['Principled BSDF']
b.inputs['Base Color'].default_value = (0.02, 0.025, 0.03, 1); b.inputs['Alpha'].default_value = 0.75; b.inputs['Roughness'].default_value = 0.05
m.blend_method = 'BLEND' if hasattr(m, 'blend_method') else None
z = None if OUTSIDE_ONLY else np.load(f'{wd}/panes.npz')
for k in ([] if OUTSIDE_ONLY else sorted(k[:-2] for k in z.files if k.endswith('_V'))):
    V = z[k + '_V'].astype(float); T = z[k + '_T']
    me = bpy.data.meshes.new(k); me.from_pydata([(x, -zz, y) for x, y, zz in V], [], [tuple(int(i) for i in t) for t in T]); me.update()
    if k + '_N' in z.files:  # husk10: exact normals of the pane's fitted quadratic (panes.py), kept through export
        Nn = z[k + '_N'].astype(float); me.polygons.foreach_set('use_smooth', [True] * len(me.polygons))
        me.normals_split_custom_set_from_vertices([(x, -zz, y) for x, y, zz in Nn])
    o = bpy.data.objects.new(k, me); bpy.context.scene.collection.objects.link(o); me.materials.append(m)
bpy.ops.export_scene.gltf(filepath=outp, export_format='GLB', export_yup=True, export_materials='EXPORT', export_image_format='AUTO')
print('PACKED', outp)
