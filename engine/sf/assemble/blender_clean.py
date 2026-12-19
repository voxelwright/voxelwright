#!/usr/bin/env python3
"""Targeted headless Blender 4.2 hard-surface cleanup for canonical local car meshes (#1970).

Runs inside Blender 4.2 LTS (`blender -b -t 4 -P engine/sf/assemble/blender_clean.py -- ...`).
Designed strictly for measured local-generator defects (never duplicates `normalbake.py` and
never blindly carves arches that already pass):
  - Flattens multi-object / parent-node hierarchies into one `body` mesh with identity transform
  - Welds duplicate seam vertices (`remove_doubles`) while preserving per-loop UVs
  - Removes degenerate slivers and tiny detached debris islands
  - Closes boundary holes left after outer-shell extraction (isolated per-loop beauty `triangle_fill`
    with conformal chord splitting + centroid fan fallback), triangulates fill caps, and transfers
    adjacent UVs via `face_attribute_fill` + vertex/midpoint fallback
  - Recalculates consistent outward normals (`recalc_face_normals`)
  - Optional `--symmetrize` (mirror across car centreline) and `--weighted-normals` (Blender 4.2
    `WEIGHTED_NORMAL` modifier with `keep_sharp=True`)
  - Exports lossless PNG-embedded glTF 2.0 binary (`export_image_format='AUTO'` on PNG images)

Usage:
  blender -b -t 4 -P engine/sf/assemble/blender_clean.py -- <in.glb> <out.glb> \
      [--weld-dist 1e-5] [--no-fill-holes] [--symmetrize] [--weighted-normals] \
      [--report <report.json>]
  blender -b -t 4 -P engine/sf/assemble/blender_clean.py -- --selftest
"""

import argparse
import collections
import json
import os
import sys
import tempfile
import time
from pathlib import Path

import bpy
import bmesh
from mathutils import Matrix, Vector


def _parse_args(argv):
    if '--' in argv:
        argv = argv[argv.index('--') + 1:]
    else:
        argv = []
    ap = argparse.ArgumentParser(description='Targeted Blender 4.2 hard-surface cleanup for canonical car GLBs.')
    ap.add_argument('input', nargs='?', help='Input canonical GLB path')
    ap.add_argument('output', nargs='?', help='Output cleaned GLB path')
    ap.add_argument('--weld-dist', type=float, default=1e-5, help='Vertex weld distance in mesh units (default 1e-5)')
    ap.add_argument('--no-fill-holes', action='store_true', help='Skip boundary hole filling')
    ap.add_argument('--max-hole-sides', type=int, default=0, help='Max loop edges for holes_fill (0 = unlimited)')
    ap.add_argument('--symmetrize', action='store_true', help='Mirror-bisect across car centreline (Blender Y=0)')
    ap.add_argument('--sym-keep', choices=('right', 'left'), default='right', help='Side to mirror when --symmetrize is set')
    ap.add_argument('--weighted-normals', action='store_true', help='Apply Blender 4.2 WEIGHTED_NORMAL modifier')
    ap.add_argument('--report', default=None, help='Optional JSON report output path')
    ap.add_argument('--selftest', action='store_true', help='Run headless Blender 4.2 cleanup self-test')
    return ap.parse_args(argv)


def _mesh_topology_counts(bm):
    boundary = sum(1 for e in bm.edges if e.is_boundary)
    nonmanifold = sum(1 for e in bm.edges if len(e.link_faces) > 2)
    wire = sum(1 for e in bm.edges if len(e.link_faces) == 0)
    return {
        'verts': len(bm.verts),
        'faces': len(bm.faces),
        'boundary_edges': boundary,
        'nonmanifold_edges': nonmanifold,
        'wire_edges': wire,
    }


def _keep_largest_component(bm):
    bm.faces.ensure_lookup_table()
    visited = set()
    components = []
    for f in bm.faces:
        if f in visited:
            continue
        comp = []
        q = collections.deque([f])
        visited.add(f)
        while q:
            cur = q.popleft()
            comp.append(cur)
            for e in cur.edges:
                for nf in e.link_faces:
                    if nf not in visited:
                        visited.add(nf)
                        q.append(nf)
        components.append(comp)
    if len(components) <= 1:
        return len(components), 0
    largest = max(components, key=len)
    keep = set(largest)
    drop = [f for f in bm.faces if f not in keep]
    bmesh.ops.delete(bm, geom=drop, context='FACES')
    # Prune now-isolated vertices/edges
    loose_v = [v for v in bm.verts if not v.link_faces]
    if loose_v:
        bmesh.ops.delete(bm, geom=loose_v, context='VERTS')
    return len(components), len(drop)


def _extract_boundary_loops(bm):
    """Chain boundary edges into oriented closed half-edge loops [(v_from, v_to, edge), ...].

    Each boundary edge has exactly 1 incident face; the cap triangle must traverse the edge
    in the opposite direction of that incident face's loop so winding stays 100% consistent
    and manifold. Never bridges across unrelated holes.
    """
    adj = collections.defaultdict(list)
    b_edges = []
    for e in bm.edges:
        if len(e.link_faces) != 1:
            continue
        f = e.link_faces[0]
        # Find the loop on f whose edge is e; its directed verts are (l.vert -> l.link_loop_next.vert).
        # The capping face must walk in the opposite direction: (v_next -> v_cur).
        for l in f.loops:
            if l.edge == e:
                v_from = l.link_loop_next.vert
                v_to = l.vert
                adj[v_from].append((v_to, e))
                b_edges.append((v_from, v_to, e))
                break

    used = set()
    loops = []
    for v_start, v_next, e_start in b_edges:
        if e_start in used:
            continue
        chain = [(v_start, v_next, e_start)]
        used.add(e_start)
        cur = v_next
        seen_verts = {v_start}
        closed = False
        while True:
            if cur == v_start:
                closed = True
                break
            if cur in seen_verts:
                # Pinch vertex (figure-8 loop): split off the closed sub-cycle cleanly!
                idx = next(i for i, (vf, _, _) in enumerate(chain) if vf == cur)
                sub = chain[idx:]
                loops.append(sub)
                # Release prefix edges so they can close on their own pass
                for _, _, pe in chain[:idx]:
                    used.discard(pe)
                closed = False
                chain = []
                break
            seen_verts.add(cur)
            nxt = None
            for cand_to, cand_e in adj.get(cur, ()):
                if cand_e not in used:
                    nxt = (cur, cand_to, cand_e)
                    break
            if nxt is None:
                break
            used.add(nxt[2])
            chain.append(nxt)
            cur = nxt[1]
        if closed and len(chain) >= 3:
            loops.append(chain)
    return loops


def _orient_tris_bfs_greedy(tri_list, bdir):
    """Orient triangles by topological edge BFS from boundary half-edges in `bdir`,
    greedily dropping any triangle that would create a reversed boundary edge, a duplicate
    directed half-edge, or >2 faces on an interior edge.
    """
    e2t = collections.defaultdict(list)
    for ti, (a, b, c) in enumerate(tri_list):
        for u, v in ((a, b), (b, c), (c, a)):
            e2t[(u, v) if u < v else (v, u)].append(ti)

    oriented = [None] * len(tri_list)
    q = collections.deque()
    for ti, (a, b, c) in enumerate(tri_list):
        for u, v in ((a, b), (b, c), (c, a)):
            if (u, v) in bdir:
                oriented[ti] = (a, b, c)
                q.append(ti)
                break
            if (v, u) in bdir:
                oriented[ti] = (a, c, b)
                q.append(ti)
                break

    while q:
        ti = q.popleft()
        a, b, c = oriented[ti]
        for u, v in ((a, b), (b, c), (c, a)):
            ek = (u, v) if u < v else (v, u)
            for nj in e2t[ek]:
                if oriented[nj] is not None:
                    continue
                na, nb, nc = tri_list[nj]
                edges_n = ((na, nb), (nb, nc), (nc, na))
                oriented[nj] = (na, nb, nc) if (v, u) in edges_n else (na, nc, nb)
                q.append(nj)

    dir_e = set()
    undir_cnt = collections.Counter()
    seen_tris = set()
    kept = []
    for t in oriented:
        if t is None:
            continue
        a, b, c = t
        tri_key = tuple(sorted((a, b, c)))
        if tri_key in seen_tris:
            continue
        es = ((a, b), (b, c), (c, a))
        if any((v, u) in bdir for u, v in es):
            continue
        if any(e in dir_e for e in es):
            continue
        uks = [(u, v) if u < v else (v, u) for u, v in es]
        if any(undir_cnt[uk] >= 2 for uk in uks):
            continue
        seen_tris.add(tri_key)
        for e, uk in zip(es, uks):
            dir_e.add(e)
            undir_cnt[uk] += 1
        kept.append(t)
    return kept


def _triangulate_loop_isolated(bm, chain, orig_uv_by_vert, uv_layer):
    """Triangulate one single boundary loop in an isolated scratch bmesh with conformal
    midpoint splitting of any interior chord that already exists in `bm`.

    Avoids both global `triangle_fill` cross-space webs and the huge overlapping area bloat
    of centroid fan-capping on non-convex serpentine loops, while guaranteeing 0 new
    non-manifold edges.
    """
    verts = [vf for vf, _, _ in chain]
    n = len(chain)
    tmp = bmesh.new()
    try:
        tverts = [tmp.verts.new(v.co) for v in verts]
        tedges = []
        for i in range(n):
            try:
                tedges.append(tmp.edges.new((tverts[i], tverts[(i + 1) % n])))
            except ValueError:
                return []
        res = bmesh.ops.triangle_fill(tmp, use_beauty=True, use_dissolve=False, edges=tedges)
        t_faces = [g for g in res.get('geom', []) if isinstance(g, bmesh.types.BMFace)]
        if not t_faces:
            return []
        idx_map = {tv: i for i, tv in enumerate(tverts)}
        bdir = {(i, (i + 1) % n) for i in range(n)}
        raw_tris = [tuple(idx_map[v] for v in tf.verts) for tf in t_faces if len(tf.verts) == 3]
        tri_list = _orient_tris_bfs_greedy(raw_tris, bdir)
        if not tri_list:
            return []

        # Conformal midpoint split of any interior chord already present in bm (0 new non-manifold edges).
        # Offset each midpoint slightly along its local cap normal so two opposing loops sharing the
        # same colliding chord never weld into an opposite-winding duplicate pair in downstream repair.
        pts = [v.co.copy() for v in verts]
        mid_parents = []
        mid_normals = {}
        colliding = {}
        for a, b, c in tri_list:
            fn = (pts[b] - pts[a]).cross(pts[c] - pts[a])
            fl = fn.length
            fnu = (fn / fl) if fl > 1e-12 else Vector((0.0, 0.0, 0.0))
            for u, w in ((a, b), (b, c), (c, a)):
                if (u, w) in bdir or (w, u) in bdir:
                    continue
                ek = (u, w) if u < w else (w, u)
                if ek not in colliding and bm.edges.get((verts[u], verts[w])) is not None:
                    colliding[ek] = len(pts)
                    pts.append(0.5 * (pts[u] + pts[w]))
                    mid_parents.append((u, w))
                    mid_normals[ek] = fnu.copy()
                elif ek in mid_normals:
                    mid_normals[ek] += fnu
        for ek, mid_i in colliding.items():
            mn = mid_normals.get(ek)
            if mn is not None and mn.length > 1e-12:
                pts[mid_i] += mn.normalized() * 5e-5
        if colliding:
            split_tris = []
            for a, b, c in tri_list:
                mab = colliding.get((a, b) if a < b else (b, a))
                mbc = colliding.get((b, c) if b < c else (c, b))
                mca = colliding.get((c, a) if c < a else (a, c))
                cnt = (mab is not None) + (mbc is not None) + (mca is not None)
                if cnt == 0:
                    split_tris.append((a, b, c))
                elif cnt == 3:
                    split_tris.extend([(a, mab, mca), (mab, b, mbc), (mca, mbc, c), (mab, mbc, mca)])
                elif cnt == 1:
                    if mab is not None:
                        split_tris.extend([(a, mab, c), (mab, b, c)])
                    elif mbc is not None:
                        split_tris.extend([(b, mbc, a), (mbc, c, a)])
                    else:
                        split_tris.extend([(c, mca, b), (mca, a, b)])
                else:
                    if mbc is None:
                        v0, v1, v2, m01, m20 = a, b, c, mab, mca
                    elif mca is None:
                        v0, v1, v2, m01, m20 = b, c, a, mbc, mab
                    else:
                        v0, v1, v2, m01, m20 = c, a, b, mca, mbc
                    split_tris.extend([(v0, m01, m20), (m01, v1, v2), (m01, v2, m20)])
            tri_list = split_tris

        bm_v = list(verts)
        for p, (u, w) in zip(pts[n:], mid_parents):
            vn = bm.verts.new(p)
            if uv_layer is not None and verts[u] in orig_uv_by_vert and verts[w] in orig_uv_by_vert:
                orig_uv_by_vert[vn] = 0.5 * (orig_uv_by_vert[verts[u]] + orig_uv_by_vert[verts[w]])
            bm_v.append(vn)
        return [(bm_v[a], bm_v[b], bm_v[c]) for a, b, c in tri_list]
    finally:
        tmp.free()


def _cap_boundary_loops_manifold(bm, orig_uv_by_vert):
    """Close every simple boundary loop with guaranteed manifold topology and consistent winding.

    Pass 1 runs isolated per-loop beauty `triangle_fill` in a scratch bmesh with topological
    BFS winding orientation and conformal midpoint splitting of any colliding chords, keeping
    non-convex/ribbon loops at minimal area without cross-space webs or new non-manifold edges.
    Pass 2 closes any remaining small unclosed sub-loops via a guaranteed-manifold centroid fan.
    """
    uv_layer = bm.loops.layers.uv.active
    small_filled = 0
    fan_filled = 0
    new_faces = []

    # Pass 1: isolated per-loop beauty triangulation (minimal area on non-convex/ribbon loops).
    for _pass in range(2):
        loops = _extract_boundary_loops(bm)
        if not loops:
            break
        progress = 0
        for chain in loops:
            loop_edges = [e for _, _, e in chain if e.is_valid and len(e.link_faces) == 1]
            if len(loop_edges) != len(chain):
                continue
            if len(chain) == 3:
                v0, v1, v2 = chain[0][0], chain[1][0], chain[2][0]
                if len({v0, v1, v2}) == 3 and bm.faces.get((v0, v1, v2)) is None:
                    try:
                        f = bm.faces.new((v0, v1, v2))
                        f.material_index = 0
                        small_filled += 1
                        new_faces.append(f)
                        progress += 1
                        continue
                    except ValueError:
                        pass
            tris = _triangulate_loop_isolated(bm, chain, orig_uv_by_vert, uv_layer)
            for v0, v1, v2 in tris:
                if len({v0, v1, v2}) == 3 and bm.faces.get((v0, v1, v2)) is None:
                    try:
                        f = bm.faces.new((v0, v1, v2))
                        f.material_index = 0
                        small_filled += 1
                        new_faces.append(f)
                        progress += 1
                    except ValueError:
                        pass
        if progress == 0:
            break

    # Pass 2: guaranteed-manifold centroid fan fallback ONLY for any tiny unclosed remainders.
    for _pass in range(3):
        loops = _extract_boundary_loops(bm)
        if not loops:
            break
        progress = 0
        for chain in loops:
            loop_edges = [e for _, _, e in chain if e.is_valid and len(e.link_faces) == 1]
            if len(loop_edges) != len(chain):
                continue
            if len(chain) == 3:
                v0, v1, v2 = chain[0][0], chain[1][0], chain[2][0]
                if len({v0, v1, v2}) == 3 and bm.faces.get((v0, v1, v2)) is None:
                    try:
                        f = bm.faces.new((v0, v1, v2))
                        f.material_index = 0
                        small_filled += 1
                        new_faces.append(f)
                        progress += 1
                        continue
                    except ValueError:
                        pass
            verts = [vf for vf, _, _ in chain]
            cen = sum((v.co for v in verts), Vector((0.0, 0.0, 0.0))) / len(verts)
            if any((v.co - cen).length < 1e-6 for v in verts):
                cen += Vector((0.0, 0.0, 1e-5))
            v_cen = bm.verts.new(cen)
            if uv_layer is not None:
                uvs = [orig_uv_by_vert[v] for v in verts if v in orig_uv_by_vert]
                if uvs:
                    orig_uv_by_vert[v_cen] = sum(uvs, Vector((0.0, 0.0))) / len(uvs)
            for vf, vt, e in chain:
                if not (vf.is_valid and vt.is_valid and e.is_valid and len(e.link_faces) == 1):
                    continue
                if vf == vt or vf == v_cen or vt == v_cen:
                    continue
                try:
                    f = bm.faces.new((vf, vt, v_cen))
                    f.material_index = 0
                    new_faces.append(f)
                    fan_filled += 1
                    progress += 1
                except ValueError:
                    pass
        if progress == 0:
            break

    return small_filled, fan_filled, new_faces


def _transfer_uvs_to_new_faces(bm, new_faces, orig_uv_by_vert, synthesized_verts=()):
    uv_layer = bm.loops.layers.uv.active
    if uv_layer is None or not new_faces:
        return 0
    valid_new = [f for f in new_faces if f.is_valid]
    if not valid_new:
        return 0
    # Blender 4.2's face_attribute_fill replaces input faces with fresh BMFace handles,
    # invalidating handles in `valid_new`. Snapshot existing untouched faces first so we can
    # inspect the live post-fill cap faces directly.
    new_set = set(valid_new)
    existing_faces = {f for f in bm.faces if f not in new_set}
    res = bmesh.ops.face_attribute_fill(bm, faces=valid_new, use_normals=False, use_data=True)
    failed = set(res.get('faces_fail', []))
    live_new = [f for f in bm.faces if f.is_valid and f not in existing_faces]
    repaired_fallback = 0
    for f in live_new:
        need_fix = f in failed or all(
            (l[uv_layer].uv.x == 0.0 and l[uv_layer].uv.y == 0.0) for l in f.loops
        )
        if need_fix:
            # Gather any known UVs from original faces incident to this face's vertices.
            vert_uvs = [orig_uv_by_vert[l.vert] for l in f.loops if l.vert in orig_uv_by_vert]
            fallback_uv = (
                sum(vert_uvs, Vector((0.0, 0.0))) / len(vert_uvs)
                if vert_uvs
                else Vector((0.5, 0.5))
            )
            for l in f.loops:
                l[uv_layer].uv = orig_uv_by_vert.get(l.vert, fallback_uv).copy()
            repaired_fallback += 1
        else:
            # Synthesized midpoint/centroid vertices and vertices only touching original faces
            # through a single corner (not an edge) can be left at (0, 0) by face_attribute_fill
            # even when other corners on the same cap face receive valid UVs.
            fixed_loop = False
            for l in f.loops:
                orig_uv = orig_uv_by_vert.get(l.vert)
                if orig_uv is None:
                    continue
                if l.vert in synthesized_verts or (
                    l[uv_layer].uv.x == 0.0 and l[uv_layer].uv.y == 0.0
                    and (orig_uv.x != 0.0 or orig_uv.y != 0.0)
                ):
                    l[uv_layer].uv = orig_uv.copy()
                    fixed_loop = True
            if fixed_loop:
                repaired_fallback += 1
    return repaired_fallback


def _symmetrize_bmesh(bm, keep_side='right', weld_dist=1e-5):
    """Mirror-bisect across Blender Y=0 (glTF Z=0 car centreline)."""
    # After glTF Y-up import, glTF +Z (right) maps to Blender -Y, glTF -Z (left) maps to Blender +Y.
    clear_outer = (keep_side == 'right')  # clear +Y (left) when keeping right (-Y)
    clear_inner = not clear_outer
    geom = list(bm.verts) + list(bm.edges) + list(bm.faces)
    bmesh.ops.bisect_plane(
        bm,
        geom=geom,
        dist=weld_dist,
        plane_co=Vector((0.0, 0.0, 0.0)),
        plane_no=Vector((0.0, 1.0, 0.0)),
        clear_inner=clear_inner,
        clear_outer=clear_outer,
    )
    bm.faces.ensure_lookup_table()
    # Duplicate remaining half and mirror across Y=0 (flipping face winding to preserve outward normals).
    dup = bmesh.ops.duplicate(bm, geom=list(bm.verts) + list(bm.edges) + list(bm.faces))
    dup_verts = [g for g in dup['geom'] if isinstance(g, bmesh.types.BMVert)]
    dup_faces = [g for g in dup['geom'] if isinstance(g, bmesh.types.BMFace)]
    for v in dup_verts:
        v.co.y = -v.co.y
    bmesh.ops.reverse_faces(bm, faces=dup_faces)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=max(weld_dist, 1e-4))
    ngons = [f for f in bm.faces if len(f.verts) > 3]
    if ngons:
        bmesh.ops.triangulate(bm, faces=ngons, quad_method='BEAUTY', ngon_method='BEAUTY')


def clean_glb(
    in_path,
    out_path,
    *,
    weld_dist=1e-5,
    fill_holes=True,
    max_hole_sides=0,
    symmetrize=False,
    sym_keep='right',
    weighted_normals=False,
    report_path=None,
):
    t0 = time.monotonic()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=str(in_path))

    mesh_objs = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    if not mesh_objs:
        raise RuntimeError(f'{in_path}: no mesh objects imported')

    # Unparent while keeping world transforms, apply transforms, and join into one `body` object.
    bpy.ops.object.select_all(action='DESELECT')
    for o in mesh_objs:
        mw = o.matrix_world.copy()
        o.parent = None
        o.matrix_world = mw
        o.select_set(True)
    bpy.context.view_layer.objects.active = mesh_objs[0]
    if len(mesh_objs) > 1:
        bpy.ops.object.join()
    obj = bpy.context.view_layer.objects.active
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    obj.name = 'body'
    obj.data.name = 'body'

    # Remove all non-body objects (empties, lights, cameras) so exported glTF has 1 node.
    for o in list(bpy.context.scene.objects):
        if o != obj:
            bpy.data.objects.remove(o, do_unlink=True)

    mesh = obj.data
    bm = bmesh.new()
    bm.from_mesh(mesh)
    before = _mesh_topology_counts(bm)

    # 1. Weld seam duplicates (preserves per-loop UVs in bmesh) and remove degenerate slivers.
    if weld_dist > 0:
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=weld_dist)
    bmesh.ops.dissolve_degenerate(bm, dist=1e-6, edges=bm.edges)

    # 2. Drop tiny floating debris islands.
    comps_before, debris_faces_dropped = _keep_largest_component(bm)

    # 3. Optional centreline symmetrization (only when explicitly requested for measured asymmetry).
    if symmetrize:
        _symmetrize_bmesh(bm, keep_side=sym_keep, weld_dist=weld_dist)

    # Snapshot original per-vertex UV representative for clean fallback on filled hole caps.
    uv_layer = bm.loops.layers.uv.active
    orig_uv_by_vert = {}
    if uv_layer is not None:
        for f in bm.faces:
            for l in f.loops:
                if l.vert not in orig_uv_by_vert:
                    orig_uv_by_vert[l.vert] = l[uv_layer].uv.copy()

    # 4. Targeted per-loop manifold hole closing for open boundaries left by outer-shell extraction.
    holes_filled_faces = 0
    tri_filled_faces = 0
    uv_fallback_faces = 0
    if fill_holes:
        orig_verts = set(orig_uv_by_vert)
        holes_filled_faces, tri_filled_faces, new_faces = _cap_boundary_loops_manifold(bm, orig_uv_by_vert)
        synthesized_verts = set(orig_uv_by_vert) - orig_verts
        if new_faces:
            for f in new_faces:
                if f.is_valid:
                    f.material_index = 0
            uv_fallback_faces = _transfer_uvs_to_new_faces(bm, new_faces, orig_uv_by_vert, synthesized_verts)
            ngons = [f for f in bm.faces if f.is_valid and len(f.verts) > 3]
            if ngons:
                bmesh.ops.triangulate(bm, faces=ngons, quad_method='BEAUTY', ngon_method='BEAUTY')

    # Ensure pure triangle mesh and prune any loose geometry.
    ngons_all = [f for f in bm.faces if len(f.verts) > 3]
    if ngons_all:
        bmesh.ops.triangulate(bm, faces=ngons_all, quad_method='BEAUTY', ngon_method='BEAUTY')
    loose_v = [v for v in bm.verts if not v.link_faces]
    if loose_v:
        bmesh.ops.delete(bm, geom=loose_v, context='VERTS')

    # 5. Only run global recalc_face_normals when the mesh is strictly closed & manifold
    # (on meshes with non-manifold seams, recalc_face_normals can flip patches inside-out).
    after = _mesh_topology_counts(bm)
    if after['boundary_edges'] == 0 and after['nonmanifold_edges'] == 0:
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    for f in bm.faces:
        f.smooth = True

    bm.to_mesh(mesh)
    bm.free()
    mesh.validate(verbose=False)
    mesh.update()

    # 6. Optional Blender 4.2 Weighted Normal modifier (never duplicates normalbake.py).
    if weighted_normals:
        mod = obj.modifiers.new(name='WeightedNormal', type='WEIGHTED_NORMAL')
        mod.keep_sharp = True
        mod.weight = 50
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.modifier_apply(modifier=mod.name)

    # Force lossless PNG format on all embedded images (Blender 4.2 export_image_format='AUTO'
    # preserves PNG without emitting EXT_texture_webp; 'PNG' is not a valid enum in Blender 4.2).
    for img in bpy.data.images:
        img.file_format = 'PNG'

    out_p = Path(out_path)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    tmp_p = out_p.with_suffix(out_p.suffix + f'.{os.getpid()}.part.glb')
    try:
        bpy.ops.export_scene.gltf(
            filepath=str(tmp_p),
            export_format='GLB',
            export_yup=True,
            export_apply=True,
            export_normals=True,
            export_texcoords=True,
            export_tangents=False,
            export_materials='EXPORT',
            export_image_format='AUTO',
            export_animations=False,
        )
        tmp_p.replace(out_p)
    except Exception:
        tmp_p.unlink(missing_ok=True)
        raise

    report = {
        'blender_version': bpy.app.version_string,
        'input': str(in_path),
        'output': str(out_path),
        'before': before,
        'after': after,
        'components_before': comps_before,
        'debris_faces_dropped': debris_faces_dropped,
        'holes_filled_faces': holes_filled_faces,
        'tri_filled_faces': tri_filled_faces,
        'uv_fallback_faces': uv_fallback_faces,
        'symmetrize': symmetrize,
        'weighted_normals': weighted_normals,
        'seconds': round(time.monotonic() - t0, 3),
    }
    if report_path:
        rp = Path(report_path)
        rp.parent.mkdir(parents=True, exist_ok=True)
        rp.write_text(json.dumps(report, indent=2) + '\n')
    return report


def selftest():
    """Self-test inside headless Blender 4.2: open box with hole + floating debris -> sealed PNG GLB."""
    with tempfile.TemporaryDirectory(prefix='vw-bclean-') as td:
        td = Path(td)
        in_glb = td / 'open_box.glb'
        out_glb = td / 'sealed_box.glb'

        # Build a textured box with one missing face (hole) + a tiny detached floating triangle.
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.mesh.primitive_cube_add(size=1.0)
        obj = bpy.context.active_object
        obj.scale = (2.3, 1.0, 0.7)  # car-proportioned in Blender Z-up
        bpy.ops.object.transform_apply(scale=True)

        # Create a 32x32 packed PNG base-colour texture and material.
        img = bpy.data.images.new('albedo', width=32, height=32)
        img.pixels = [0.7, 0.2, 0.2, 1.0] * (32 * 32)
        img.file_format = 'PNG'
        img.pack()
        mat = bpy.data.materials.new('body')
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes['Principled BSDF']
        tex = mat.node_tree.nodes.new('ShaderNodeTexImage')
        tex.image = img
        mat.node_tree.links.new(tex.outputs['Color'], bsdf.inputs['Base Color'])
        obj.data.materials.append(mat)

        bm = bmesh.new()
        bm.from_mesh(obj.data)
        bm.faces.ensure_lookup_table()
        # Delete one face to create a 4-edge hole, and add a tiny disconnected debris triangle.
        bmesh.ops.delete(bm, geom=[bm.faces[0]], context='FACES')
        v0 = bm.verts.new((0.0, 0.0, 2.0))
        v1 = bm.verts.new((0.05, 0.0, 2.0))
        v2 = bm.verts.new((0.0, 0.05, 2.0))
        bm.faces.new((v0, v1, v2))
        bmesh.ops.triangulate(bm, faces=bm.faces)
        bm.to_mesh(obj.data)
        bm.free()

        bpy.ops.export_scene.gltf(
            filepath=str(in_glb),
            export_format='GLB',
            export_yup=True,
            export_image_format='AUTO',
        )

        rep = clean_glb(in_glb, out_glb, fill_holes=True, weighted_normals=False)
        assert rep['before']['boundary_edges'] > 0, f'expected open hole before clean: {rep["before"]}'
        assert rep['after']['boundary_edges'] == 0, f'expected watertight mesh after clean: {rep["after"]}'
        assert rep['after']['nonmanifold_edges'] == 0, f'expected manifold mesh after clean: {rep["after"]}'
        assert rep['debris_faces_dropped'] == 1, f'expected 1 debris triangle dropped: {rep}'
        assert out_glb.is_file() and out_glb.stat().st_size > 1000
        print(
            f'  ok   blender_clean selftest ({rep["blender_version"]}): '
            f'boundary {rep["before"]["boundary_edges"]}->0, debris dropped={rep["debris_faces_dropped"]}, '
            f'filled={rep["holes_filled_faces"]}+{rep["tri_filled_faces"]} faces in {rep["seconds"]}s'
        )

        # Symmetrize path: break Y-symmetry on one side (+Y), bisect/mirror across Y=0,
        # and verify watertight, manifold, symmetric output.
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=str(out_glb))
        sym_obj = [o for o in bpy.context.scene.objects if o.type == 'MESH'][0]
        bm_asym = bmesh.new()
        bm_asym.from_mesh(sym_obj.data)
        for v in bm_asym.verts:
            if v.co.y > 0.1:
                v.co.y += 0.45
        bm_asym.to_mesh(sym_obj.data)
        bm_asym.free()
        in_asym = td / 'asym_box.glb'
        bpy.ops.export_scene.gltf(filepath=str(in_asym), export_format='GLB', export_yup=True, export_image_format='AUTO')

        out_sym = td / 'sym_box.glb'
        rep_sym = clean_glb(in_asym, out_sym, fill_holes=True, symmetrize=True, weighted_normals=False)
        assert rep_sym['symmetrize'] is True
        assert rep_sym['after']['boundary_edges'] == 0, f'expected watertight symmetrized mesh: {rep_sym["after"]}'
        assert rep_sym['after']['nonmanifold_edges'] == 0, f'expected manifold symmetrized mesh: {rep_sym["after"]}'
        assert out_sym.is_file() and out_sym.stat().st_size > 1000
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=str(out_sym))
        s_obj = [o for o in bpy.context.scene.objects if o.type == 'MESH'][0]
        ys = [v.co.y for v in s_obj.data.vertices]
        assert abs(max(ys) + min(ys)) < 1e-4, f'expected symmetric Y bounds after --symmetrize, got [{min(ys)}, {max(ys)}]'
        print(
            f'  ok   blender_clean --symmetrize selftest: '
            f'boundary={rep_sym["after"]["boundary_edges"]}, nonmanifold={rep_sym["after"]["nonmanifold_edges"]}, '
            f'Y=[{min(ys):.3f}, {max(ys):.3f}] in {rep_sym["seconds"]}s'
        )

        # Non-convex C-shaped ribbon hole regression test (#1970): a centroid fan bloats a thin
        # C-shaped channel cap by 1.44x (0.52 vs true 0.36) via overlapping spokes outside the
        # ribbon, crashing reduce_panels.mjs texel-pitch packing; isolated per-loop triangle_fill
        # seals it at the true opening area with 0 boundary edges and 0 non-manifold edges.
        bpy.ops.wm.read_factory_settings(use_empty=True)
        mesh_c = bpy.data.meshes.new('c_ribbon')
        obj_c = bpy.data.objects.new('c_ribbon', mesh_c)
        bpy.context.collection.objects.link(obj_c)
        bm_c = bmesh.new()
        # 5x5 grid on z=0 with a C-shaped cutout of 9 interior cells removed, extruded to a closed slab
        # minus the top C-shaped ribbon so the open boundary loop is strictly non-convex.
        g = 6
        grid_v = [[bm_c.verts.new((ix * 0.2, iy * 0.2, 0.0)) for iy in range(g)] for ix in range(g)]
        # Cut a C-shaped ribbon of 9 cells (true cutout area = 9 * 0.04 = 0.36):
        # left arm (ix=1, iy=1..3), top bar (ix=1..4, iy=3), bottom bar (ix=1..4, iy=1),
        # leaving a solid peninsula at (ix=2..4, iy=2) surrounded on 3 sides by the open ribbon!
        cutout = {(1, 1), (1, 2), (1, 3), (2, 1), (3, 1), (4, 1), (2, 3), (3, 3), (4, 3)}
        # Build top face grid minus cutout, plus bottom slab closing all outer borders so ONLY the C-cutout is open.
        bot_v = [[bm_c.verts.new((ix * 0.2, iy * 0.2, -0.2)) for iy in range(g)] for ix in range(g)]
        for ix in range(g - 1):
            for iy in range(g - 1):
                if (ix, iy) not in cutout:
                    bm_c.faces.new((grid_v[ix][iy], grid_v[ix + 1][iy], grid_v[ix + 1][iy + 1], grid_v[ix][iy + 1]))
                bm_c.faces.new((bot_v[ix][iy], bot_v[ix][iy + 1], bot_v[ix + 1][iy + 1], bot_v[ix + 1][iy]))
        # Stitch outer perimeter walls
        for ix in range(g - 1):
            bm_c.faces.new((bot_v[ix][0], bot_v[ix + 1][0], grid_v[ix + 1][0], grid_v[ix][0]))
            bm_c.faces.new((bot_v[ix + 1][g - 1], bot_v[ix][g - 1], grid_v[ix][g - 1], grid_v[ix + 1][g - 1]))
        for iy in range(g - 1):
            bm_c.faces.new((bot_v[0][iy + 1], bot_v[0][iy], grid_v[0][iy], grid_v[0][iy + 1]))
            bm_c.faces.new((bot_v[g - 1][iy], bot_v[g - 1][iy + 1], grid_v[g - 1][iy + 1], grid_v[g - 1][iy]))
        bmesh.ops.triangulate(bm_c, faces=bm_c.faces)
        area_before_c = sum(f.calc_area() for f in bm_c.faces)
        bm_c.to_mesh(mesh_c)
        bm_c.free()
        in_c = td / 'c_ribbon.glb'
        out_c = td / 'c_ribbon_sealed.glb'
        bpy.ops.export_scene.gltf(filepath=str(in_c), export_format='GLB', export_yup=True, export_materials='NONE')

        rep_c = clean_glb(in_c, out_c, fill_holes=True, symmetrize=False, weighted_normals=False)
        assert rep_c['after']['boundary_edges'] == 0, f'expected closed C-ribbon: {rep_c["after"]}'
        assert rep_c['after']['nonmanifold_edges'] == 0, f'expected manifold C-ribbon: {rep_c["after"]}'
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=str(out_c))
        c_obj = [o for o in bpy.context.scene.objects if o.type == 'MESH'][0]
        bm_check = bmesh.new()
        bm_check.from_mesh(c_obj.data)
        area_after_c = sum(f.calc_area() for f in bm_check.faces)
        bm_check.free()
        added_c = area_after_c - area_before_c
        expected_c = len(cutout) * 0.04  # 0.36 exact planar cutout area
        assert abs(added_c - expected_c) < 0.02, (
            f'non-convex C-ribbon cap bloated area: added={added_c:.4f} vs expected={expected_c:.4f} '
            f'(centroid fan adds ~0.52)'
        )
        print(
            f'  ok   blender_clean non-convex C-ribbon selftest: '
            f'added_area={added_c:.4f} (expected {expected_c:.4f}), '
            f'boundary=0, nonmanifold=0 in {rep_c["seconds"]}s'
        )

        # Colliding-chord conformal split + midpoint UV propagation regression test (#1970):
        # build a closed textured box whose top face is removed, while both diagonals of the open
        # 4-edge top loop already exist as edges on a sunken inner pocket touching the 4 corners,
        # so any diagonal chord chosen by triangle_fill collides with bm and must be midpoint-split
        # with interpolated non-zero UVs (never (0, 0)) and 0 non-manifold edges.
        bpy.ops.wm.read_factory_settings(use_empty=True)
        mesh_ch = bpy.data.meshes.new('chord_box')
        obj_ch = bpy.data.objects.new('chord_box', mesh_ch)
        bpy.context.collection.objects.link(obj_ch)
        img_ch = bpy.data.images.new('albedo_ch', width=16, height=16)
        img_ch.pixels = [0.6, 0.3, 0.2, 1.0] * (16 * 16)
        img_ch.file_format = 'PNG'
        img_ch.pack()
        mat_ch = bpy.data.materials.new('body_ch')
        mat_ch.use_nodes = True
        bsdf_ch = mat_ch.node_tree.nodes['Principled BSDF']
        tex_ch = mat_ch.node_tree.nodes.new('ShaderNodeTexImage')
        tex_ch.image = img_ch
        mat_ch.node_tree.links.new(tex_ch.outputs['Color'], bsdf_ch.inputs['Base Color'])
        obj_ch.data.materials.append(mat_ch)

        bm_ch = bmesh.new()
        uv_ch = bm_ch.loops.layers.uv.new('UVMap')
        # Single-component diamond sheet whose short diagonal (t0, t2) (len 0.6 < 2.0) is already a
        # 2-face interior edge in bm; beauty triangle_fill on the 4-edge perimeter picks (t0, t2),
        # exercising conformal midpoint splitting, +5e-5 normal offset, and midpoint UV transfer.
        t0 = bm_ch.verts.new((0.0, -0.3, 0.0))
        t1 = bm_ch.verts.new((1.0, 0.0, 0.0))
        t2 = bm_ch.verts.new((0.0, 0.3, 0.0))
        t3 = bm_ch.verts.new((-1.0, 0.0, 0.0))
        bm_ch.faces.new((t0, t2, t3))
        bm_ch.faces.new((t0, t1, t2))
        for f in bm_ch.faces:
            for l in f.loops:
                l[uv_ch].uv = Vector((0.45, 0.55))
        bm_ch.to_mesh(mesh_ch)
        bm_ch.free()
        in_ch = td / 'chord_box.glb'
        out_ch = td / 'chord_box_sealed.glb'
        bpy.ops.export_scene.gltf(filepath=str(in_ch), export_format='GLB', export_yup=True, export_image_format='AUTO')

        rep_ch = clean_glb(in_ch, out_ch, fill_holes=True, symmetrize=False, weighted_normals=False)
        assert rep_ch['after']['boundary_edges'] == 0, f'expected closed chord_box: {rep_ch["after"]}'
        assert rep_ch['after']['nonmanifold_edges'] == 0, f'expected 0 nonmanifold after chord split: {rep_ch["after"]}'
        assert rep_ch['holes_filled_faces'] >= 4, f'expected midpoint-split >=4 cap faces, got {rep_ch}'
        bpy.ops.wm.read_factory_settings(use_empty=True)
        bpy.ops.import_scene.gltf(filepath=str(out_ch))
        ch_obj = [o for o in bpy.context.scene.objects if o.type == 'MESH'][0]
        uv_data = ch_obj.data.uv_layers.active.data
        uvs_out = [(d.uv.x, d.uv.y) for d in uv_data]
        assert all(0.35 <= u <= 0.65 and 0.35 <= v <= 0.65 for u, v in uvs_out), (
            f'midpoint UV dropped to corner (0, 0): min={min(uvs_out)}, max={max(uvs_out)}'
        )
        print(
            f'  ok   blender_clean colliding-chord + midpoint-UV selftest: '
            f'cap_faces={rep_ch["holes_filled_faces"]}, boundary=0, nonmanifold=0, '
            f'uv_min=({min(u for u, _ in uvs_out):.2f},{min(v for _, v in uvs_out):.2f}) in {rep_ch["seconds"]}s'
        )


def main():
    args = _parse_args(sys.argv)
    if args.selftest:
        selftest()
        return
    if not args.input or not args.output:
        raise SystemExit('blender_clean.py requires <in.glb> <out.glb> (or --selftest)')
    rep = clean_glb(
        args.input,
        args.output,
        weld_dist=args.weld_dist,
        fill_holes=not args.no_fill_holes,
        max_hole_sides=args.max_hole_sides,
        symmetrize=args.symmetrize,
        sym_keep=args.sym_keep,
        weighted_normals=args.weighted_normals,
        report_path=args.report,
    )
    print(json.dumps(rep, indent=2))


if __name__ == '__main__':
    main()
