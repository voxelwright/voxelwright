"""Headless Blender 4.2 wheel-arch carve and 5-component split for hero GLBs (#584).

Preserves the input mesh's native coordinate frame, UVs, Class-A surface
normals, and packed 4K PBR textures verbatim while:
  1. Carving stepped D-shaped wheel-well openings at the 4 measured axles so no
     fused tire geometry remains and the painted outer fender lips stay intact.
  2. Pruning disconnected micro-islands and Boolean slivers so the body hull
     is a single strictly watertight manifold component (0 non-manifold edges,
     0 degenerate triangles, 0 collapsed edges under 1/1000-cell welding).
  3. Emitting 4 independent watertight wheel components (`wheel_RL`, `wheel_RR`,
     `wheel_FL`, `wheel_FR`) mapped to dark charcoal matte UVs.
"""

import json
import math
import os
import struct
import sys
from collections import defaultdict

import bmesh
import bpy
from mathutils import Vector

# Expected hunyuan3d-pro.glb bounding box in Blender Z-up after applying glTF
# node transforms: (bx = gx, by = -gz, bz = gy).
EXPECTED_MIN = Vector((-0.269, -0.563, 0.000))
EXPECTED_MAX = Vector((0.267, 0.586, 0.425))
BBOX_TOL = 0.030

AXLES = (
    # label, side_tag, side_sign, by_center (-gz), bz_center (gy), r_outer, r_inner, r_wheel
    ('RL', -1.0, 0.3480, 0.094, 0.0965, 0.1020, 0.092),
    ('RR', 1.0, 0.3480, 0.094, 0.0965, 0.1020, 0.092),
    ('FL', -1.0, -0.3471, 0.094, 0.0985, 0.1020, 0.092),
    ('FR', 1.0, -0.3471, 0.094, 0.0985, 0.1020, 0.092),
)

WHEEL_TRACK_X = 0.193
WHEEL_WIDTH = 0.068


def find_dark_uv(car_obj):
    """Find a UV coordinate on dark charcoal matte (< 25 lum) in Base Color."""
    mat = car_obj.data.materials[0] if car_obj.data.materials else None
    if not mat or not mat.use_nodes:
        return (0.01, 0.01), None
    tex_img = None
    bsdf = next((n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)
    if bsdf:
        inp = bsdf.inputs.get('Base Color')
        if inp and inp.is_linked:
            src = inp.links[0].from_node
            if src.type == 'TEX_IMAGE' and src.image:
                tex_img = src.image
    if tex_img is None:
        tex_img = next((n.image for n in mat.node_tree.nodes if n.type == 'TEX_IMAGE' and n.image), None)
    if tex_img is None or tex_img.size[0] == 0 or tex_img.size[1] == 0:
        return (0.01, 0.01), None

    w, h = tex_img.size[0], tex_img.size[1]
    pixels = list(tex_img.pixels)
    best_lum = 1e9
    best_uv = (0.01, 0.01)
    step_y = max(1, h // 128)
    step_x = max(1, w // 128)
    for py in range(4, h - 4, step_y):
        row = py * w * 4
        for px in range(4, w - 4, step_x):
            i = row + px * 4
            a = pixels[i + 3]
            if a < 0.9:
                continue
            r, g, b = pixels[i], pixels[i + 1], pixels[i + 2]
            lum = (0.299 * r + 0.587 * g + 0.114 * b) * 255.0
            if lum < best_lum:
                best_lum = lum
                best_uv = ((px + 0.5) / w, (py + 0.5) / h)
                if lum <= 12.0:
                    return best_uv, tex_img
    return best_uv, tex_img


def image_lum_sampler(tex_img):
    """Build a fast lookup function(u, v) -> sRGB-scale luminance [0..255]."""
    if tex_img is None or tex_img.size[0] == 0 or tex_img.size[1] == 0:
        return lambda _u, _v: 255.0
    w, h = tex_img.size[0], tex_img.size[1]
    pixels = list(tex_img.pixels)

    def sample(u, v):
        u_wrap = u % 1.0
        v_wrap = v % 1.0
        px = min(w - 1, max(0, int(u_wrap * (w - 1) + 0.5)))
        py = min(h - 1, max(0, int(v_wrap * (h - 1) + 0.5)))
        i = (py * w + px) * 4
        return (0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]) * 255.0

    return sample


def find_islands(bm):
    """Return vertex connected components sorted largest-first."""
    seen = set()
    islands = []
    for v in bm.verts:
        if v.index in seen:
            continue
        stack = [v]
        comp = []
        seen.add(v.index)
        while stack:
            cur = stack.pop()
            comp.append(cur)
            for e in cur.link_edges:
                other = e.other_vert(cur)
                if other.index not in seen:
                    seen.add(other.index)
                    stack.append(other)
        islands.append(comp)
    islands.sort(key=len, reverse=True)
    return islands


def make_d_arch_prism(name, x0, x1, by_c, bz_c, radius, mat, dark_uv, z_floor=-0.030, segs=44):
    """Build a closed watertight extruded D-profile prism along X."""
    assert x1 > x0, f'Invalid X span {[x0, x1]}'
    profile = [(by_c + radius, z_floor), (by_c - radius, z_floor)]
    for k in range(segs + 1):
        ang = math.pi * (1.0 - k / segs)
        profile.append((by_c + radius * math.cos(ang), bz_c + radius * math.sin(ang)))

    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new('UVMap')
    v_lo = [bm.verts.new((x0, py, pz)) for (py, pz) in profile]
    v_hi = [bm.verts.new((x1, py, pz)) for (py, pz) in profile]

    # Cap faces (triangles fan around center for clean triangulated manifold)
    c_lo = bm.verts.new((x0, by_c, (z_floor + bz_c + radius) * 0.5))
    c_hi = bm.verts.new((x1, by_c, (z_floor + bz_c + radius) * 0.5))
    n = len(profile)
    for i in range(n):
        j = (i + 1) % n
        f_lo = bm.faces.new((c_lo, v_lo[j], v_lo[i]))
        f_hi = bm.faces.new((c_hi, v_hi[i], v_hi[j]))
        f_side = bm.faces.new((v_lo[i], v_lo[j], v_hi[j], v_hi[i]))
        for f in (f_lo, f_hi, f_side):
            for loop in f.loops:
                loop[uv_layer].uv = dark_uv

    bmesh.ops.triangulate(bm, faces=bm.faces)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.edges.ensure_lookup_table()
    bad = [e for e in bm.edges if not e.is_manifold]
    assert not bad, f'Cutter {name} has {len(bad)} non-manifold edges'

    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    if mat:
        mesh.materials.append(mat)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def clean_body_manifold(car_obj, weld_dist=1.2e-5, fill_sides=64):
    """Reduce post-Boolean body mesh to a strictly watertight single manifold."""
    bm = bmesh.new()
    bm.from_mesh(car_obj.data)
    bmesh.ops.triangulate(bm, faces=bm.faces)

    # First keep only the dominant connected body component before welding.
    islands = find_islands(bm)
    if len(islands) > 1:
        drop = [v for comp in islands[1:] for v in comp]
        bmesh.ops.delete(bm, geom=drop, context='VERTS')

    for _pass in range(6):
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=weld_dist)
        bmesh.ops.dissolve_degenerate(bm, dist=weld_dist, edges=bm.edges)

        # Explicitly collapse any short edges remaining below hero_topology weld floor (~1.2e-5).
        short_edges = [e for e in bm.edges if e.calc_length() < weld_dist]
        if short_edges:
            bmesh.ops.collapse(bm, edges=short_edges, uvs=True)

        # Delete zero-area / invalid faces.
        tiny_faces = [f for f in bm.faces if len(f.verts) < 3 or f.calc_area() < 1e-11]
        if tiny_faces:
            bmesh.ops.delete(bm, geom=tiny_faces, context='FACES')

        # Remove thin fin/flap faces attached to >2-face non-manifold pinch edges.
        bm.edges.ensure_lookup_table()
        pinch_faces = set()
        for e in bm.edges:
            if len(e.link_faces) > 2:
                # Drop the smallest-area face incident to a >2-face non-manifold edge.
                smallest = min(e.link_faces, key=lambda f: f.calc_area())
                pinch_faces.add(smallest)
        if pinch_faces:
            bmesh.ops.delete(bm, geom=list(pinch_faces), context='FACES')

        bmesh.ops.triangulate(bm, faces=bm.faces)

        boundary = [e for e in bm.edges if e.is_boundary]
        if boundary:
            bmesh.ops.holes_fill(bm, edges=boundary, sides=fill_sides)
            bmesh.ops.triangulate(bm, faces=bm.faces)

        # Fix consistent winding before checking e.is_contiguous.
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        bm.edges.ensure_lookup_table()
        bm.faces.ensure_lookup_table()
        flipped = [
            f for f in bm.faces
            if sum(1 for e in f.edges if e.is_manifold and not e.is_contiguous) >= 2
        ]
        if flipped:
            bmesh.ops.reverse_faces(bm, faces=flipped)

        # Re-prune isolated vertices or tiny islands created by cleanup.
        orphan_verts = [v for v in bm.verts if not v.link_faces]
        if orphan_verts:
            bmesh.ops.delete(bm, geom=orphan_verts, context='VERTS')
        islands = find_islands(bm)
        if len(islands) > 1:
            drop = [v for comp in islands[1:] for v in comp]
            bmesh.ops.delete(bm, geom=drop, context='VERTS')

        bm.edges.ensure_lookup_table()
        bm.faces.ensure_lookup_table()
        non_manifold = [e for e in bm.edges if not e.is_manifold or not e.is_contiguous]
        tiny = [f for f in bm.faces if f.calc_area() < 1e-11]
        if not non_manifold and not tiny:
            break

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(car_obj.data)
    bm.free()
    car_obj.data.update()


def paint_wheel_well_walls_dark(car_obj, dark_uv, lum_fn):
    """Ensure carved wheel-well interior walls map onto dark matte charcoal UVs."""
    bm = bmesh.new()
    bm.from_mesh(car_obj.data)
    uv_layer = bm.loops.layers.uv.active or bm.loops.layers.uv.new('UVMap')
    updated = 0
    for f in bm.faces:
        c = f.calc_center_median()
        if abs(c.x) >= 0.222 or c.z >= 0.202:
            continue
        in_well = False
        for _tag, _side, by_c, bz_c, _r_out, r_in, _rw in AXLES:
            if math.hypot(c.z - bz_c, c.y - by_c) < r_in + 0.003:
                in_well = True
                break
        if not in_well:
            continue
        uvs = [loop[uv_layer].uv for loop in f.loops]
        avg_u = sum(p.x for p in uvs) / len(uvs)
        avg_v = sum(p.y for p in uvs) / len(uvs)
        near_origin = (abs(avg_u) < 1e-4 and abs(avg_v) < 1e-4)
        bright_uv = lum_fn(avg_u, avg_v) > 90.0
        if near_origin or bright_uv:
            for loop in f.loops:
                loop[uv_layer].uv = dark_uv
            updated += 1
    bm.to_mesh(car_obj.data)
    bm.free()
    car_obj.data.update()
    return updated


def create_wheel_object(name, cx, by_c, bz_c, radius, width, mat, dark_uv):
    """Create a closed watertight wheel cylinder oriented along the X axle."""
    bpy.ops.mesh.primitive_cylinder_add(
        vertices=36,
        radius=radius,
        depth=width,
        location=(cx, by_c, bz_c),
        rotation=(0.0, math.pi * 0.5, 0.0),
    )
    w_obj = bpy.context.active_object
    w_obj.name = name
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    bm = bmesh.new()
    bm.from_mesh(w_obj.data)
    bmesh.ops.triangulate(bm, faces=bm.faces)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    uv_layer = bm.loops.layers.uv.active or bm.loops.layers.uv.new('UVMap')
    for f in bm.faces:
        for loop in f.loops:
            loop[uv_layer].uv = dark_uv
    bm.to_mesh(w_obj.data)
    bm.free()
    w_obj.data.update()
    if mat:
        w_obj.data.materials.clear()
        w_obj.data.materials.append(mat)
    return w_obj


def check_posed_topology(mesh_obj, pose_scale=160.14):
    """Mirror Rust `hero_topology::inspect` check at posed 1/1000-cell weld resolution."""
    bm = bmesh.new()
    bm.from_mesh(mesh_obj.data)
    bmesh.ops.triangulate(bm, faces=bm.faces)
    bm.verts.ensure_lookup_table()
    bm.faces.ensure_lookup_table()

    weld = {}
    welded = []
    for v in bm.verts:
        # glTF coords: (gx = bx, gy = bz, gz = -by)
        g = (v.co.x, v.co.z, -v.co.y)
        key = tuple(math.floor(c * pose_scale * 1000.0 + 0.5) for c in g)
        if key not in weld:
            weld[key] = len(weld)
        welded.append(weld[key])

    incidences = defaultdict(list)
    collapsed_edges = 0
    degenerate_tris = 0
    for face_idx, f in enumerate(bm.faces):
        verts = f.verts
        p0, p1, p2 = verts[0].co, verts[1].co, verts[2].co
        if (p1 - p0).cross(p2 - p0).length <= 1e-12:
            degenerate_tris += 1
        w_ids = [welded[v.index] for v in verts]
        for ia, ib in ((0, 1), (1, 2), (2, 0)):
            lo, hi = w_ids[ia], w_ids[ib]
            if lo == hi:
                collapsed_edges += 1
            fwd = lo < hi
            key = (lo, hi) if fwd else (hi, lo)
            incidences[key].append((face_idx, fwd))

    bad_edges = 0
    bad_samples = []
    for key, inc in incidences.items():
        if len(inc) != 2 or inc[0][1] == inc[1][1]:
            bad_edges += 1
            if len(bad_samples) < 6:
                f = bm.faces[inc[0][0]]
                c = f.calc_center_median()
                bad_samples.append({
                    'inc_len': len(inc),
                    'same_dir': len(inc) == 2 and inc[0][1] == inc[1][1],
                    'pos': [round(c.x, 4), round(c.y, 4), round(c.z, 4)],
                })

    islands = find_islands(bm)
    bm.free()
    return {
        'tris': len(mesh_obj.data.polygons),
        'verts': len(mesh_obj.data.vertices),
        'islands': len(islands),
        'bad_edges': bad_edges,
        'collapsed_edges': collapsed_edges,
        'degenerate_tris': degenerate_tris,
        'bad_samples': bad_samples,
    }


def read_glb_chunks(path):
    """Parse GLB v2 JSON dict and raw BIN bytes."""
    with open(path, 'rb') as fp:
        data = fp.read()
    magic, version, _total = struct.unpack_from('<III', data, 0)
    assert magic == 0x46546C67 and version == 2, f'{path} is not a valid GLB v2'
    off = 12
    doc = None
    bin_bytes = b''
    while off + 8 <= len(data):
        clen, ctype = struct.unpack_from('<II', data, off)
        chunk = data[off + 8:off + 8 + clen]
        if ctype == 0x4E4F534A:
            doc = json.loads(chunk.decode('utf-8'))
        elif ctype == 0x004E4942:
            bin_bytes = chunk
        off += 8 + clen
    assert doc is not None, f'{path} missing JSON chunk'
    return doc, bytearray(bin_bytes)


def write_glb_chunks(path, doc, bin_bytes):
    """Write a compliant 4-byte-aligned GLB v2 file."""
    while len(bin_bytes) % 4:
        bin_bytes.append(0)
    if doc.get('buffers'):
        doc['buffers'][0]['byteLength'] = len(bin_bytes)
    json_raw = json.dumps(doc, separators=(',', ':')).encode('utf-8')
    pad_j = (-len(json_raw)) % 4
    json_padded = json_raw + b' ' * pad_j
    total_len = 12 + 8 + len(json_padded) + 8 + len(bin_bytes)
    with open(path, 'wb') as fp:
        fp.write(struct.pack('<III', 0x46546C67, 2, total_len))
        fp.write(struct.pack('<II', len(json_padded), 0x4E4F534A))
        fp.write(json_padded)
        fp.write(struct.pack('<II', len(bin_bytes), 0x004E4942))
        fp.write(bin_bytes)


def attach_source_materials(src_glb_path, dst_glb_path):
    """Copy exact original PNG textures and PBR material from src_glb onto dst_glb."""
    src_doc, src_bin = read_glb_chunks(src_glb_path)
    dst_doc, dst_bin = read_glb_chunks(dst_glb_path)

    src_bvs = src_doc.get('bufferViews', [])
    dst_bvs = dst_doc.setdefault('bufferViews', [])
    src_imgs = src_doc.get('images', [])
    src_texs = src_doc.get('textures', [])
    src_samplers = src_doc.get('samplers', [])
    src_mats = src_doc.get('materials', [])

    assert src_imgs and src_mats, 'Source GLB missing packed images or materials'

    # Copy images & PNG bufferViews verbatim without re-encoding.
    dst_imgs = []
    for img in src_imgs:
        bv_idx = img.get('bufferView')
        assert bv_idx is not None, f'Source image missing bufferView: {img}'
        bv = src_bvs[bv_idx]
        start = bv.get('byteOffset', 0)
        length = bv['byteLength']
        while len(dst_bin) % 4:
            dst_bin.append(0)
        new_off = len(dst_bin)
        dst_bin.extend(src_bin[start:start + length])
        new_bv_idx = len(dst_bvs)
        dst_bvs.append({'buffer': 0, 'byteOffset': new_off, 'byteLength': length})
        new_img = {'bufferView': new_bv_idx, 'mimeType': img.get('mimeType', 'image/png')}
        if 'name' in img:
            new_img['name'] = img['name']
        dst_imgs.append(new_img)

    dst_doc['images'] = dst_imgs
    dst_doc['samplers'] = list(src_samplers) if src_samplers else [{'magFilter': 9729, 'minFilter': 9987, 'wrapS': 10497, 'wrapT': 10497}]
    dst_doc['textures'] = list(src_texs)
    dst_doc['materials'] = list(src_mats)
    for ext in src_doc.get('extensionsUsed', []):
        used = dst_doc.setdefault('extensionsUsed', [])
        if ext not in used:
            used.append(ext)

    for mesh in dst_doc.get('meshes', []):
        for prim in mesh.get('primitives', []):
            prim['material'] = 0

    write_glb_chunks(dst_glb_path, dst_doc, dst_bin)


def inspect_glb_header(path):
    """Read GLB JSON chunk directly to verify textures and materials survived export."""
    doc, bin_bytes = read_glb_chunks(path)
    return {
        'meshes': len(doc.get('meshes', [])),
        'nodes': len(doc.get('nodes', [])),
        'materials': doc.get('materials', []),
        'images': doc.get('images', []),
        'bytes': os.path.getsize(path),
        'bin_bytes': len(bin_bytes),
    }


def main():
    argv = sys.argv[sys.argv.index('--') + 1:]
    cfg = json.loads(argv[0])

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=cfg['input_glb'])

    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    assert meshes, 'No mesh objects found in input GLB'

    bpy.ops.object.select_all(action='DESELECT')
    for o in meshes:
        o.select_set(True)
        bpy.context.view_layer.objects.active = o
        bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    if len(meshes) > 1:
        bpy.ops.object.select_all(action='DESELECT')
        for o in meshes:
            o.select_set(True)
        bpy.context.view_layer.objects.active = meshes[0]
        bpy.ops.object.join()

    car = bpy.context.view_layer.objects.active
    car.name = 'vehicle_body'
    if len(car.material_slots) > 1:
        for poly in car.data.polygons:
            poly.material_index = 0
        while len(car.data.materials) > 1:
            car.data.materials.pop()
    primary_mat = car.data.materials[0] if car.data.materials else None

    coords = [v.co for v in car.data.vertices]
    bb_min = Vector((min(c.x for c in coords), min(c.y for c in coords), min(c.z for c in coords)))
    bb_max = Vector((max(c.x for c in coords), max(c.y for c in coords), max(c.z for c in coords)))
    for axis, val, exp in zip('xyz', bb_min, EXPECTED_MIN):
        assert abs(val - exp) <= BBOX_TOL, f'Unexpected bbox min.{axis}={val:.4f} vs expected {exp:.4f} (min={bb_min}, max={bb_max})'
    for axis, val, exp in zip('xyz', bb_max, EXPECTED_MAX):
        assert abs(val - exp) <= BBOX_TOL, f'Unexpected bbox max.{axis}={val:.4f} vs expected {exp:.4f} (min={bb_min}, max={bb_max})'

    dark_result = find_dark_uv(car)
    if isinstance(dark_result, tuple) and len(dark_result) == 2 and not isinstance(dark_result[0], float):
        dark_uv, base_img = dark_result
    else:
        dark_uv, base_img = dark_result, None
    lum_fn = image_lum_sampler(base_img)

    # Apply 2 stepped Exact Boolean cuts per wheel arch (inner well + outer tire/lip).
    for tag, side, by_c, bz_c, r_out, r_in, _rw in AXLES:
        x_in_0, x_in_1 = sorted((side * 0.138, side * 0.214))
        x_out_0, x_out_1 = sorted((side * 0.210, side * 0.260))
        for step_name, x0, x1, radius in (
            (f'{tag}_inner', x_in_0, x_in_1, r_in),
            (f'{tag}_outer', x_out_0, x_out_1, r_out),
        ):
            cutter = make_d_arch_prism(
                f'ArchCut_{step_name}', x0, x1, by_c, bz_c, radius,
                mat=primary_mat, dark_uv=dark_uv,
            )
            mod = car.modifiers.new(name=f'Bool_{step_name}', type='BOOLEAN')
            mod.operation = 'DIFFERENCE'
            mod.solver = 'EXACT'
            mod.use_self = False
            mod.use_hole_tolerant = True
            mod.object = cutter
            bpy.context.view_layer.objects.active = car
            bpy.ops.object.modifier_apply(modifier=mod.name)
            bpy.data.objects.remove(cutter, do_unlink=True)

    clean_body_manifold(car)
    dark_uv_faces = paint_wheel_well_walls_dark(car, dark_uv, lum_fn)

    body_check = check_posed_topology(car)
    assert body_check['islands'] == 1, f'Expected 1 body island, got {body_check}'
    assert body_check['bad_edges'] == 0, f'Body has non-manifold/bad edges: {body_check}'
    assert body_check['collapsed_edges'] == 0, f'Body has collapsed edges under 1/1000-cell weld: {body_check}'
    assert body_check['degenerate_tris'] == 0, f'Body has degenerate tris: {body_check}'

    # Emit 4 watertight independent wheel components.
    wheel_checks = {}
    for tag, side, by_c, _bz_c, _r_out, _r_in, r_wheel in AXLES:
        w_obj = create_wheel_object(
            f'wheel_{tag}', side * WHEEL_TRACK_X, by_c, r_wheel,
            r_wheel, WHEEL_WIDTH, primary_mat, dark_uv,
        )
        w_check = check_posed_topology(w_obj)
        assert w_check['islands'] == 1 and w_check['bad_edges'] == 0 and w_check['degenerate_tris'] == 0, f'Wheel {tag} failed check: {w_check}'
        wheel_checks[w_obj.name] = w_check

    # Replace material with a textureless stub before Blender export so
    # TEXCOORD_0 + NORMAL export cleanly without triggering Blender's
    # packed-image re-encoding bug, then splice original 4K PNGs verbatim.
    stub_mat = bpy.data.materials.new(name='MaterialStub')
    stub_mat.use_nodes = True
    for o in [car, *bpy.data.objects]:
        if o.type == 'MESH':
            o.data.materials.clear()
            o.data.materials.append(stub_mat)
    for img in list(bpy.data.images):
        bpy.data.images.remove(img)

    bpy.ops.export_scene.gltf(
        filepath=cfg['output_glb'],
        export_format='GLB',
        export_texcoords=True,
        export_normals=True,
        export_materials='EXPORT',
        export_image_format='AUTO',
        export_draco_mesh_compression_enable=False,
        export_yup=True,
    )

    attach_source_materials(cfg['input_glb'], cfg['output_glb'])
    glb_info = inspect_glb_header(cfg['output_glb'])
    doc_check, _ = read_glb_chunks(cfg['output_glb'])
    for m_idx, mesh in enumerate(doc_check.get('meshes', [])):
        for p_idx, prim in enumerate(mesh.get('primitives', [])):
            attrs = prim.get('attributes', {})
            assert 'POSITION' in attrs and 'NORMAL' in attrs and 'TEXCOORD_0' in attrs, (
                f'Mesh {m_idx} prim {p_idx} missing required attributes: {list(attrs.keys())}'
            )
    summary = {
        'bbox_min': [round(v, 4) for v in bb_min],
        'bbox_max': [round(v, 4) for v in bb_max],
        'dark_uv': [round(v, 5) for v in dark_uv],
        'dark_uv_faces_fixed': dark_uv_faces,
        'body': body_check,
        'wheels': wheel_checks,
        'exported_glb': glb_info,
    }
    print('BLENDER_SUMMARY:' + json.dumps(summary))


if __name__ == '__main__':
    main()
