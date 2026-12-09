# Split the faired source by labels.npy (split.py) and reduce each part with its own budget and maps, in one Blender process.
#   nice blender -b -P reduce.py -- <faired.glb> <labels.npy> <out dir>
# outside = labels 0|2 -> 60K tris, 2K colour + 2K normal; cabin = labels 1|2 -> 8K tris, 1K colour. Each low part is baked
# from its own high part only. Steps per part follow ../seams3/convert.py (decimate, Smart UV 66 + concave pack, NSMOOTH
# normals from the high part, Cycles bake with the same cage/ray settings).
import bpy, bmesh, sys, os, time, math, json
import numpy as np
t0 = time.time(); T = {}; last = [t0]
def mark(k):
    now = time.time(); T[k] = round(now - last[0], 1); last[0] = now; print('PHASE', k, T[k], 'total', round(now - t0, 1), flush=True)
src, labp, out = sys.argv[sys.argv.index('--') + 1:][:3]
PARTS = [('outside', (0, 2), int(os.environ.get('OUT_TRIS', '60000')), 2048, True), ('cabin', (1, 2), int(os.environ.get('CAB_TRIS', '8000')), 1024, False)]
bpy.ops.wm.read_factory_settings(use_empty=True); bpy.ops.import_scene.gltf(filepath=src); mark('import')
meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']; high = max(meshes, key=lambda o: len(o.data.polygons))
for o in meshes:
    if o is not high: bpy.data.objects.remove(o)
lab = np.load(labp); hm = high.data; nf = len(hm.polygons)
assert nf == len(lab), f'face count {nf} != labels {len(lab)}'
# order check: polygon vertex ids must be the glTF index order (importer keeps it when nothing is merged)

L = max(high.dimensions); MM = float(os.environ['CAR_MM']) / L
sc = bpy.context.scene; sc.render.engine = 'CYCLES'; sc.cycles.device = 'CPU'; sc.cycles.samples = 1
sc.render.threads_mode = 'FIXED'; sc.render.threads = 32
bk = sc.render.bake; bk.use_selected_to_active = True; bk.margin = 8; bk.margin_type = 'EXTEND'
bk.cage_extrusion = float(os.environ.get('CAGE', '0.003')); bk.max_ray_distance = float(os.environ.get('RAY', '0.012'))
bk.normal_space = 'TANGENT'; bk.use_pass_direct = False; bk.use_pass_indirect = False; bk.use_pass_color = True
hn = high.material_slots[0].material.node_tree; hb = next(n for n in hn.nodes if n.type == 'BSDF_PRINCIPLED')
for l in list(hb.inputs['Metallic'].links): hn.links.remove(l)
hb.inputs['Metallic'].default_value = 0.0
def select(objs, active=None):
    for o in bpy.context.scene.objects: o.select_set(False)
    for o in objs: o.select_set(True)
    bpy.context.view_layer.objects.active = active or objs[0]
mark('setup')
rep = {'mm_per_unit': MM, 'parts': {}}
for name, keep, target, tex, want_nrm in PARTS:
    last[0] = time.time()
    me = hm.copy(); bm = bmesh.new(); bm.from_mesh(me); bm.faces.ensure_lookup_table()
    drop = np.nonzero(~np.isin(lab, keep))[0]
    bmesh.ops.delete(bm, geom=[bm.faces[i] for i in drop], context='FACES')
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-6); bm.to_mesh(me); bm.free()
    hp = bpy.data.objects.new(f'{name}_high', me); sc.collection.objects.link(hp)
    if os.environ.get('KEEP_FAIR', '1') == '1':  # husk10b (#976): the bmesh split drops the source's faired custom normals; carry them over
        select([hp]); dk = hp.modifiers.new('keep', 'DATA_TRANSFER'); dk.object = high; dk.use_loop_data = True
        dk.data_types_loops = {'CUSTOM_NORMAL'}; dk.loop_mapping = 'POLYINTERP_NEAREST'; bpy.ops.object.modifier_apply(modifier='keep')
    mark(f'{name}-split')
    low = bpy.data.objects.new(name, me.copy()); sc.collection.objects.link(low); select([low])
    if low.data.has_custom_normals:
        with bpy.context.temp_override(object=low, active_object=low): bpy.ops.mesh.customdata_custom_splitnormals_clear()
    n0 = len(low.data.polygons)
    mod = low.modifiers.new('dec', 'DECIMATE'); mod.decimate_type = 'COLLAPSE'; mod.ratio = target / n0; mod.use_collapse_triangulate = True
    bpy.ops.object.modifier_apply(modifier='dec'); mark(f'{name}-decimate')
    bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.select_all(action='SELECT')
    bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=0.003, area_weight=0.0, scale_to_bounds=True)
    bpy.ops.uv.select_all(action='SELECT')
    bpy.ops.uv.pack_islands(udim_source='CLOSEST_UDIM', rotate=True, rotate_method='ANY', scale=True, merge_overlap=False,
                            margin_method='FRACTION', margin=float(os.environ.get('UV_MARGIN', '0.0015')), pin=False, shape_method='CONCAVE')
    bpy.ops.object.mode_set(mode='OBJECT'); mark(f'{name}-unwrap')
    bpy.ops.object.shade_smooth_by_angle(angle=math.radians(45))
    for mm in list(low.modifiers): bpy.ops.object.modifier_apply(modifier=mm.name)
    dt = low.modifiers.new('dt', 'DATA_TRANSFER'); dt.object = hp; dt.use_loop_data = True
    dt.data_types_loops = {'CUSTOM_NORMAL'}; dt.loop_mapping = 'POLYINTERP_NEAREST'; bpy.ops.object.modifier_apply(modifier='dt')
    bpy.ops.object.mode_set(mode='EDIT'); bpy.ops.mesh.select_all(action='SELECT')
    for _ in range(int(os.environ.get('NSMOOTH', '3'))): bpy.ops.mesh.smooth_normals(factor=1.0)
    bpy.ops.object.mode_set(mode='OBJECT'); mark(f'{name}-normals')
    mat = bpy.data.materials.new(name); mat.use_nodes = True; low.data.materials.clear(); low.data.materials.append(mat)
    nt = mat.node_tree; bsdf = nt.nodes['Principled BSDF']
    col = bpy.data.images.new(f'{name}_base', tex, tex, alpha=False); tcol = nt.nodes.new('ShaderNodeTexImage'); tcol.image = col
    select([hp, low], low)
    for n in nt.nodes: n.select = False
    nt.nodes.active = tcol; tcol.select = True; bpy.ops.object.bake(type='DIFFUSE'); mark(f'{name}-bake-colour')
    nt.links.new(tcol.outputs['Color'], bsdf.inputs['Base Color'])
    if want_nrm:
        nrm = bpy.data.images.new(f'{name}_normal', tex, tex, alpha=False); nrm.colorspace_settings.name = 'Non-Color'
        tnrm = nt.nodes.new('ShaderNodeTexImage'); tnrm.image = nrm; nmap = nt.nodes.new('ShaderNodeNormalMap')
        tcol.select = False; nt.nodes.active = tnrm; tnrm.select = True; bpy.ops.object.bake(type='NORMAL'); mark(f'{name}-bake-normal')
        if os.environ.get('NOSRC_BAKE', '1') == '1':  # husk10b (#976): second bake without the generator's own normal texture -> {name}-normal-nosrc.png
            ws = np.empty(tex * tex * 4, np.float32); nrm.pixels.foreach_get(ws); keep_links = []
            for hh in [o for o in bpy.context.selected_objects if o is not low]:
                for sl in hh.material_slots:
                    hn_ = sl.material.node_tree; hb_ = next(n for n in hn_.nodes if n.type == 'BSDF_PRINCIPLED')
                    for l in list(hb_.inputs['Normal'].links): keep_links.append((hn_, l.from_socket, hb_.inputs['Normal'])); hn_.links.remove(l)
            bpy.ops.object.bake(type='NORMAL'); nrm.filepath_raw = f'{out}/{name}-normal-nosrc.png'; nrm.file_format = 'PNG'; nrm.save()
            for hn_, a_, b_ in keep_links: hn_.links.new(a_, b_)
            nrm.pixels.foreach_set(ws); nrm.update(); mark(f'{name}-bake-normal-nosrc')  # the part keeps the with-texture bake; paint takes the clean one later (smoothshade.py)
        nt.links.new(tnrm.outputs['Color'], nmap.inputs['Color']); nt.links.new(nmap.outputs['Normal'], bsdf.inputs['Normal'])
        nrm.filepath_raw = f'{out}/{name}-normal.png'; nrm.file_format = 'PNG'; nrm.save()
    bsdf.inputs['Roughness'].default_value = 0.35 if name == 'outside' else 0.6
    col.filepath_raw = f'{out}/{name}-base.png'; col.file_format = 'PNG'; col.save()
    select([low]); bpy.ops.export_scene.gltf(filepath=f'{out}/{name}.glb', use_selection=True, export_format='GLB',
        export_normals=True, export_texcoords=True, export_materials='EXPORT', export_image_format='AUTO', export_yup=True)
    mark(f'{name}-export')
    rep['parts'][name] = {'high_faces': n0, 'tris': len(low.data.polygons), 'texture_px': tex, 'normal_map': want_nrm}
    hp.hide_render = True; select([low])
rep['phases_s'] = T; rep['total_s'] = round(time.time() - t0, 1)
json.dump(rep, open(f'{out}/reduce.json', 'w'), indent=1); print('TOTAL', rep['total_s'])
