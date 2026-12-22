"""Press a fresh copy of the approved Marconi 3 Blender scene. Keep the rig editable."""
import sys
from pathlib import Path

import bpy
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from brightwork import finishes, marks
from fenders import Fenders
from surfaces import alloy, body, reshape, unit


def vectors(collection, field, dtype=np.float32):
    v = np.empty(3*len(collection), dtype)
    collection.foreach_get(field, v)
    return v.reshape(-1, 3)


def press(obj, group):
    mesh = obj.data
    matrix = np.array(obj.matrix_world)
    rotation, offset = matrix[:3, :3], matrix[:3, 3]
    form = body
    if group == 'Wheels':
        # Linked meshes on the opposite side share this radial change.
        offset -= np.array(obj.parent.matrix_world.translation)
        form = alloy
    points = vectors(mesh.vertices, 'co') @ rotation.T + offset
    if group == 'Interior' and (points[:, 0].min() >= -.25 or points[:, 2].max() <= .96):
        return
    inverse = np.linalg.inv(rotation)
    if mesh.has_custom_normals:
        corners = np.empty(len(mesh.loops), np.int32)
        mesh.loops.foreach_get('vertex_index', corners)
        normals = vectors(mesh.corner_normals, 'vector') @ inverse
        for start in range(0, len(corners), 32768):
            span = slice(start, start+32768)
            _, normals[span] = reshape(points[corners[span]], normals[span], form)
        normals = unit(normals @ rotation)
    else:
        normals = None
    if group == 'Interior':
        # Keep the seats, cards and controls fixed. Only carry the headlining.
        moving = (points[:, 0] < -.25) & (points[:, 2] > .96)
        points[moving] = body(points[moving])
    else:
        points = form(points)
    local = (points-offset) @ inverse.T
    mesh.vertices.foreach_set('co', local.ravel().astype(np.float32))
    mesh.update()
    if normals is not None:
        mesh.normals_split_custom_set(normals.tolist())


def press_fenders(exterior):
    # Take all depths against the same sheet, before moving any of the parts.
    bpy.context.view_layer.update()
    panels, parts = [], {}
    for obj in exterior.all_objects:
        if obj.type != 'MESH' or obj.data in parts:
            continue
        mesh = obj.data
        matrix = np.array(obj.matrix_world)
        rotation, offset = matrix[:3, :3], matrix[:3, 3]
        q = vectors(mesh.vertices, 'co') @ rotation.T + offset
        x, y, z = q.T
        if not ((abs(x) > .77) & (abs(y) > .764) & (z < .98)).any():
            continue
        enamel = obj.active_material.name == 'Garnet • enamel'
        if enamel:
            mesh.calc_loop_triangles()
            panels.append((q, vectors(mesh.loop_triangles, 'vertices', np.int32)))
        parts[mesh] = q, rotation, offset, enamel

    fenders = Fenders(panels)
    for mesh, (q, rotation, offset, enamel) in parts.items():
        inverse = np.linalg.inv(rotation)
        normals = None
        if mesh.has_custom_normals or enamel:
            corners = np.empty(len(mesh.loops), np.int32)
            mesh.loops.foreach_get('vertex_index', corners)
            normals = vectors(mesh.corner_normals, 'vector') @ inverse
            fenders.fit(q[corners], normals, enamel)
        fenders.fit(q, enamel=enamel)
        local = (q-offset) @ inverse.T
        mesh.vertices.foreach_set('co', local.ravel().astype(np.float32))
        mesh.update()
        if normals is not None:
            mesh.normals_split_custom_set(unit(normals @ rotation).tolist())


def install_badges(exterior):
    # Project onto the evaluated enamel in this scene, including bevels.
    graph = bpy.context.evaluated_depsgraph_get()
    points, faces, base = [], [], 0
    for obj in exterior.objects:
        if obj.type != 'MESH' or obj.active_material.name != 'Garnet • enamel':
            continue
        evaluated = obj.evaluated_get(graph)
        mesh = evaluated.data
        matrix = np.array(evaluated.matrix_world)
        points.append(vectors(mesh.vertices, 'co') @ matrix[:3, :3].T + matrix[:3, 3])
        mesh.calc_loop_triangles()
        faces.append(vectors(mesh.loop_triangles, 'vertices', np.int32) + base)
        base += len(mesh.vertices)
    paint, triangles = np.vstack(points), np.vstack(faces)
    materials = {}
    for name, (colour, metal, rough) in finishes.items():
        mat = bpy.data.materials.new('Marconi • '+name)
        mat.use_nodes = True
        mat.diffuse_color = [*colour, 1]
        shader = mat.node_tree.nodes['Principled BSDF']
        shader.inputs['Base Color'].default_value = mat.diffuse_color
        shader.inputs['Metallic'].default_value = metal
        shader.inputs['Roughness'].default_value = rough
        materials[name] = mat
    for hood, label in [(True, 'Marconi • crest'), (False, 'MARCONI³')]:
        for finish, pos, normal, indices in marks(paint, triangles, 0, hood):
            mesh = bpy.data.meshes.new(label+' • '+finish)
            mesh.from_pydata(pos.tolist(), [], indices.tolist())
            mesh.materials.append(materials[finish])
            mesh.shade_smooth()
            mesh.normals_split_custom_set_from_vertices(normal.tolist())
            mesh.update()
            exterior.objects.link(bpy.data.objects.new(mesh.name, mesh))


def save(folder):
    source = Path(bpy.data.filepath)
    if source.stem not in ('car', 'exterior', 'wheels', 'interior') or folder.resolve() == source.parent:
        raise ValueError('Use an original Marconi scene and a separate output directory')
    if bpy.context.scene.get('marconi_cubed'):
        raise ValueError('Already pressed. Start from the original master')
    exterior = bpy.data.collections.get('Exterior')
    if exterior:
        for name in ['Marconi • crest', '3 • bright face', '3 • bevel', '3 • milled edge',
                     'MARCONI • Flake silver', 'MARCONI • Dark chrome', 'MARCONI • Bright nickel']:
            bpy.data.objects.remove(exterior.objects[name], do_unlink=True)
    groups = [bpy.data.collections.get(name) for name in ('Exterior', 'Wheels', 'Interior')]
    seen = set()
    for group in filter(None, groups):
        for obj in group.all_objects:
            if obj.type == 'MESH' and obj.data not in seen:
                press(obj, group.name)
                seen.add(obj.data)
    if exterior:
        press_fenders(exterior)
        install_badges(exterior)
    bpy.context.scene['marconi_cubed'] = True
    bpy.context.view_layer.update()
    folder.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(folder/source.name), compress=True)
    if source.stem != 'interior':
        bpy.ops.object.select_all(action='DESELECT')
        for group in filter(None, groups):
            for obj in group.all_objects:
                obj.select_set(True)
        bpy.ops.export_scene.gltf(filepath=str(folder/(source.stem+'.glb')), export_format='GLB',
                                  use_selection=True, export_apply=True, export_animations=False,
                                  export_extras=True, export_yup=True)


save(Path(sys.argv[sys.argv.index('--')+1]))
