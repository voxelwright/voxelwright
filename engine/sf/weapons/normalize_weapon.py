#!/usr/bin/env python3
"""Headless Blender 4.2 weapon normalizer, glTF->GLB packer, and 4-view preview renderer.

Invoked by `engine/sf/sketchfab-fetch.mjs`:
  blender --background --python engine/sf/weapons/normalize_weapon.py -- \\
    --in <input.glb|.gltf> --out <output.glb> --weapon <id> [options]

Canonical output coordinate frame (standard glTF 2.0, meters):
  - Origin (0, 0, 0) = right-hand grip center
  - -Z = forward (barrel / emitter / racket head)
  - +Y = up (sights / top rail)
  - +X = right
  - Units = meters (Voxelwright handR 10 cm cells = [x*10, z*10, -y*10])

Outputs a single JSON summary line prefixed with `NORMALIZE_JSON:` on stdout.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
from collections import deque

import bmesh
import bpy
import mathutils
import numpy as np


# Per-weapon defaults: target length (m), archetype, grip placement heuristic, muzzle profile.
WEAPON_SPECS = {
    "sixSeven": {
        "length_m": 0.28,
        "archetype": "pistol",
        "muzzle_profile": "narrow",
        "grip_frac_z": 0.78,
        "grip_frac_y": 0.28,
    },
    "deagle": {
        "length_m": 0.35,
        "archetype": "pistol",
        "muzzle_profile": "narrow",
        "grip_frac_z": 0.78,
        "grip_frac_y": 0.28,
    },
    "mac10": {
        "length_m": 0.54,
        "archetype": "smg",
        "muzzle_profile": "narrow",
        "grip_frac_z": 0.72,
        "grip_frac_y": 0.35,
    },
    "ak47": {
        "length_m": 0.96,
        "archetype": "rifle",
        "muzzle_profile": "narrow",
        "grip_frac_z": 0.69,
        "grip_frac_y": 0.34,
    },
    "awp": {
        "length_m": 1.24,
        "archetype": "rifle",
        "muzzle_profile": "narrow",
        "grip_frac_z": 0.71,
        "grip_frac_y": 0.34,
    },
    "rocket": {
        "length_m": 1.12,
        "archetype": "launcher",
        "muzzle_profile": "tube",
        "grip_frac_z": 0.62,
        "grip_frac_y": 0.18,
    },
    "laser": {
        "length_m": 0.48,
        "archetype": "rifle",
        "muzzle_profile": "narrow",
        "grip_frac_z": 0.72,
        "grip_frac_y": 0.30,
    },
    "saber": {
        "length_m": 0.29,
        "archetype": "hilt",
        "muzzle_profile": "tube",
        "grip_frac_z": 0.50,
        "grip_frac_y": 0.50,
    },
    "grapple": {
        "length_m": 0.40,
        "archetype": "pistol",
        "muzzle_profile": "narrow",
        "grip_frac_z": 0.76,
        "grip_frac_y": 0.28,
    },
    "tennis": {
        "length_m": 0.685,
        "archetype": "racket",
        "muzzle_profile": "wide",
        "grip_frac_z": 0.86,
        "grip_frac_y": 0.50,
    },
}

MECHANICAL_CLIP_RE = re.compile(
    r"(shoot|fire|shot|reload|bolt|cock|draw|equip|inspect|trigger|mag|slide|chamber|pump|rack|swing|slash)",
    re.IGNORECASE,
)
LOCOMOTION_CLIP_RE = re.compile(
    r"(idle|walk|run|sprint|jog|crouch|jump|fall|land|turn|strafe|loco)",
    re.IGNORECASE,
)

# Common game-rip object/material naming patterns (warn so owner can verify original provenance)
SUSPICIOUS_RIP_RE = re.compile(
    r"(^mtl_(t[4-9]|iw[3-9]|s[1-4]|h1|h2)_wpn_|^wpn_(t[4-9]|iw[3-9]|h1|h2)_|^(v|w)_(rif|pist|smg|snip|mach|shot)_)",
    re.IGNORECASE,
)

AXIS_MAP = {
    "+x": mathutils.Vector((1.0, 0.0, 0.0)),
    "-x": mathutils.Vector((-1.0, 0.0, 0.0)),
    "+y": mathutils.Vector((0.0, 1.0, 0.0)),
    "-y": mathutils.Vector((0.0, -1.0, 0.0)),
    "+z": mathutils.Vector((0.0, 0.0, 1.0)),
    "-z": mathutils.Vector((0.0, 0.0, -1.0)),
}


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []
    p = argparse.ArgumentParser()
    p.add_argument("--in", dest="inp", required=True)
    p.add_argument("--out", dest="out", required=True)
    p.add_argument("--weapon", required=True)
    p.add_argument("--length", type=float, default=None)
    p.add_argument("--forward", type=str, default=None)
    p.add_argument("--up", type=str, default=None)
    p.add_argument("--flip-forward", action="store_true")
    p.add_argument("--flip-up", action="store_true")
    p.add_argument("--grip", type=str, default=None, help="x,y,z override in glTF meters after auto-centering")
    p.add_argument("--muzzle", type=str, default=None, help="x,y,z override in final glTF meters")
    p.add_argument("--max-tex", type=int, default=1024)
    p.add_argument("--max-tris", type=int, default=16000)
    p.add_argument("--static", action="store_true", help="Bake clean static rest-pose mesh without armature/clips")
    p.add_argument("--keep-floating", action="store_true", help="Do not prune detached floating islands")
    p.add_argument("--exclude-mesh", type=str, default=None)
    p.add_argument("--exclude-material", type=str, default=None)
    p.add_argument(
        "--transform-mesh",
        action="append",
        default=[],
        help="Post-normalize mesh group transform in glTF space: '<regex>:<rx>,<ry>,<rz>:<dx>,<dy>,<dz>'",
    )
    p.add_argument("--preview", type=str, default=None, help="Path to write 2x2 verification PNG")
    p.add_argument("--meta-title", type=str, default=None)
    p.add_argument("--meta-author", type=str, default=None)
    p.add_argument("--meta-license", type=str, default=None)
    p.add_argument("--meta-source", type=str, default=None)
    return p.parse_args(argv)


def parse_vec3(s: str | None) -> mathutils.Vector | None:
    if not s:
        return None
    parts = [float(x.strip()) for x in s.split(",")]
    if len(parts) != 3:
        raise ValueError(f"Expected 3 comma-separated floats, got: {s}")
    return mathutils.Vector(parts)


def is_exported_mesh(obj) -> bool:
    if obj.type != "MESH":
        return False
    if obj.hide_viewport or obj.hide_render:
        return False
    for col in obj.users_collection:
        if col.name == "glTF_not_exported":
            return False
    if not obj.data or len(obj.data.vertices) == 0 or len(obj.data.polygons) == 0:
        return False
    return True


def aabb_distance(a_min, a_max, b_min, b_max) -> float:
    d2 = 0.0
    for i in range(3):
        if a_max[i] < b_min[i]:
            d = b_min[i] - a_max[i]
            d2 += d * d
        elif b_max[i] < a_min[i]:
            d = a_min[i] - b_max[i]
            d2 += d * d
    return math.sqrt(d2)


def clear_active_poses():
    for obj in bpy.data.objects:
        if obj.animation_data:
            obj.animation_data.action = None
            for tr in list(obj.animation_data.nla_tracks):
                tr.mute = True
        if obj.type == "ARMATURE":
            obj.data.pose_position = "REST"
    bpy.context.view_layer.update()


def remove_excluded(exclude_mesh_re, exclude_mat_re):
    removed = []
    for obj in list(bpy.data.objects):
        if not is_exported_mesh(obj):
            continue
        if exclude_mesh_re and exclude_mesh_re.search(obj.name):
            removed.append({"object": obj.name, "reason": "exclude-mesh"})
            bpy.data.objects.remove(obj, do_unlink=True)
            continue
        if exclude_mat_re and obj.data.materials:
            mat_indices = {
                i for i, m in enumerate(obj.data.materials) if m and exclude_mat_re.search(m.name)
            }
            if mat_indices:
                if obj.data.users > 1:
                    obj.data = obj.data.copy()
                bm = bmesh.new()
                bm.from_mesh(obj.data)
                del_faces = [f for f in bm.faces if f.material_index in mat_indices]
                if del_faces:
                    bmesh.ops.delete(bm, geom=del_faces, context="FACES")
                    bm.to_mesh(obj.data)
                    obj.data.update()
                    removed.append({
                        "object": obj.name,
                        "faces": len(del_faces),
                        "reason": "exclude-material",
                    })
                bm.free()
    bpy.context.view_layer.update()
    return removed


def prune_floating_islands(meshes):
    """Detects and removes detached floating prop islands (spare mags, floating cartridges, stands)
    using 3D-welded spatial connectivity so UV/normal seam splits are never mistaken for islands.
    """
    depsgraph = bpy.context.evaluated_depsgraph_get()
    all_verts = []  # list of (obj, vert_idx, world_vec)
    obj_offsets = {}
    for obj in meshes:
        ev = obj.evaluated_get(depsgraph)
        me = ev.to_mesh()
        mw = ev.matrix_world
        start = len(all_verts)
        obj_offsets[obj] = start
        for idx, v in enumerate(me.vertices):
            all_verts.append((obj, idx, mw @ v.co))
        ev.to_mesh_clear()

    n_total = len(all_verts)
    if n_total < 6:
        return []

    arr = np.array([[p.x, p.y, p.z] for _, _, p in all_verts], dtype=np.float64)
    total_span = float(np.max(arr.max(axis=0) - arr.min(axis=0)))
    if total_span <= 1e-8:
        return []

    # Union-Find across all vertices of all meshes
    parent = list(range(n_total))

    def find(x):
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[ra] = rb

    # 1. Mesh topology edges
    for obj in meshes:
        off = obj_offsets[obj]
        vcount = len(obj.data.vertices)
        for e in obj.data.edges:
            if e.vertices[0] < vcount and e.vertices[1] < vcount:
                union(off + e.vertices[0], off + e.vertices[1])

    # 2. Weld coincident / nearly-coincident 3D vertices (joins UV & sharp-normal seam splits)
    cell = max(1e-6, total_span * 0.0025)
    grid = {}
    for gi, (_, _, p) in enumerate(all_verts):
        key = (int(round(p.x / cell)), int(round(p.y / cell)), int(round(p.z / cell)))
        prev = grid.get(key)
        if prev is not None:
            union(prev, gi)
        else:
            grid[key] = gi

    # Collect spatial islands
    groups = {}
    for gi in range(n_total):
        r = find(gi)
        groups.setdefault(r, []).append(gi)

    if len(groups) <= 1:
        return []

    vg_lookup = {obj: {g.index: g.name for g in obj.vertex_groups} for obj in meshes}
    components = []
    for gis in groups.values():
        pts = arr[gis]
        bmin = mathutils.Vector(pts.min(axis=0).tolist())
        bmax = mathutils.Vector(pts.max(axis=0).tolist())
        diag = (bmax - bmin).length
        by_obj = {}
        vg_counts = {}
        for gi in gis:
            obj, vidx, _ = all_verts[gi]
            by_obj.setdefault(obj, []).append(vidx)
            if vidx < len(obj.data.vertices):
                mv = obj.data.vertices[vidx]
                if mv.groups:
                    best = max(mv.groups, key=lambda g: g.weight).group
                    bname = vg_lookup[obj].get(best, "")
                    if bname:
                        vg_counts[bname] = vg_counts.get(bname, 0) + 1
        dom_vg = max(vg_counts, key=vg_counts.get) if vg_counts else None
        dom_obj = max(by_obj, key=lambda o: len(by_obj[o])).name
        components.append({
            "by_obj": by_obj,
            "count": len(gis),
            "min": bmin,
            "max": bmax,
            "diag": diag,
            "score": diag * math.sqrt(len(gis)),
            "bone": dom_vg,
            "object": dom_obj,
        })

    # Seed primary weapon cluster with the highest spatial-extent * sqrt(verts) component
    components.sort(key=lambda c: c["score"], reverse=True)
    primary = [components[0]]
    remaining = components[1:]
    main_span = max(primary[0]["max"][i] - primary[0]["min"][i] for i in range(3))
    gap_thresh = max(1e-5, main_span * 0.025)

    changed = True
    while changed:
        changed = False
        next_rem = []
        for c in remaining:
            near = any(
                aabb_distance(c["min"], c["max"], p["min"], p["max"]) <= gap_thresh
                for p in primary
            )
            if near:
                primary.append(c)
                changed = True
            else:
                next_rem.append(c)
        remaining = next_rem

    primary_verts = sum(c["count"] for c in primary)
    to_prune = []
    for c in remaining:
        min_gap = min(aabb_distance(c["min"], c["max"], p["min"], p["max"]) for p in primary)
        if c["count"] < primary_verts * 0.35 and min_gap > gap_thresh:
            to_prune.append((c, min_gap))

    pruned_total_verts = sum(c["count"] for c, _ in to_prune)
    if not to_prune or pruned_total_verts > n_total * 0.40:
        return []

    del_by_obj = {}
    pruned_report = []
    for c, gap in to_prune:
        for obj, vidxs in c["by_obj"].items():
            del_by_obj.setdefault(obj, set()).update(vidxs)
        pruned_report.append({
            "object": c["object"],
            "bone": c["bone"],
            "vertices": c["count"],
            "gapRatio": round(gap / max(main_span, 1e-6), 4),
        })

    for obj, vset in del_by_obj.items():
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        bm.verts.ensure_lookup_table()
        del_verts = [bm.verts[i] for i in sorted(vset) if i < len(bm.verts)]
        if del_verts:
            bmesh.ops.delete(bm, geom=del_verts, context="VERTS")
            bm.to_mesh(obj.data)
            obj.data.update()
        bm.free()

    bpy.context.view_layer.update()
    return pruned_report


def collect_world_points(meshes):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    pts = []
    for obj in meshes:
        if not is_exported_mesh(obj):
            continue
        ev = obj.evaluated_get(depsgraph)
        me = ev.to_mesh()
        mw = ev.matrix_world
        for v in me.vertices:
            pts.append(mw @ v.co)
        ev.to_mesh_clear()
    return pts


def infer_orientation(pts, spec, forward_arg, up_arg, flip_forward, flip_up):
    """Computes right-handed orthonormal (right_v, fwd_v, up_v) in Blender Z-up space."""
    arr = np.array([[p.x, p.y, p.z] for p in pts], dtype=np.float64)
    mins = arr.min(axis=0)
    maxs = arr.max(axis=0)
    spans = maxs - mins

    # Axis ranking by bounding-box extent
    order = np.argsort(spans)[::-1]  # [longest, medium, shortest]
    axis_vecs = [
        mathutils.Vector((1.0, 0.0, 0.0)),
        mathutils.Vector((0.0, 1.0, 0.0)),
        mathutils.Vector((0.0, 0.0, 1.0)),
    ]

    if forward_arg:
        fwd_v = AXIS_MAP[forward_arg.lower()].copy()
    else:
        long_idx = int(order[0])
        # Decide + vs - along longest axis by comparing outer 22% slices
        lo_val, hi_val = mins[long_idx], maxs[long_idx]
        span = hi_val - lo_val
        lo_mask = arr[:, long_idx] <= lo_val + span * 0.22
        hi_mask = arr[:, long_idx] >= hi_val - span * 0.22
        other_axes = [i for i in range(3) if i != long_idx]

        def slice_bulk(mask):
            sub = arr[mask]
            if len(sub) < 3:
                return 0.0
            s0 = sub[:, other_axes[0]].max() - sub[:, other_axes[0]].min()
            s1 = sub[:, other_axes[1]].max() - sub[:, other_axes[1]].min()
            return float(s0 * s1 + (s0 + s1) * 0.1 * span)

        lo_bulk = slice_bulk(lo_mask)
        hi_bulk = slice_bulk(hi_mask)
        profile = spec["muzzle_profile"]
        if profile == "wide":
            # Tennis racket: wide oval head points forward
            sign = 1.0 if hi_bulk >= lo_bulk else -1.0
        else:
            # Firearms / launchers: narrower barrel tip points forward
            sign = 1.0 if hi_bulk <= lo_bulk else -1.0
        fwd_v = axis_vecs[long_idx] * sign

    if flip_forward:
        fwd_v = -fwd_v

    if up_arg:
        up_v = AXIS_MAP[up_arg.lower()].copy()
    else:
        # Pick the axis perpendicular to fwd_v with the largest remaining span
        perp_axes = [i for i in range(3) if abs(axis_vecs[i].dot(fwd_v)) < 0.5]
        perp_axes.sort(key=lambda i: spans[i], reverse=True)
        up_idx = perp_axes[0]
        # On firearms, the barrel/receiver centerline sits closer to the TOP (+up)
        # while the grip & magazine hang DOWN (-up).
        proj_fwd = arr @ np.array([fwd_v.x, fwd_v.y, fwd_v.z])
        f_min, f_max = proj_fwd.min(), proj_fwd.max()
        f_span = max(f_max - f_min, 1e-6)
        # Sample front 35% (barrel/slide) to find barrel height
        barrel_mask = proj_fwd >= f_max - f_span * 0.35
        barrel_pts = arr[barrel_mask] if barrel_mask.sum() >= 3 else arr
        barrel_med = float(np.median(barrel_pts[:, up_idx]))
        dist_to_max = float(maxs[up_idx] - barrel_med)
        dist_to_min = float(barrel_med - mins[up_idx])
        sign = 1.0 if dist_to_max <= dist_to_min else -1.0
        up_v = axis_vecs[up_idx] * sign

    if flip_up:
        up_v = -up_v

    # Gram-Schmidt orthogonalization & right-handed basis:
    # In Blender: right = fwd x up  (+Y x +Z = +X)
    fwd_v.normalize()
    up_v = (up_v - fwd_v * up_v.dot(fwd_v)).normalized()
    right_v = fwd_v.cross(up_v).normalized()
    return right_v, fwd_v, up_v


def estimate_grip_and_muzzle(arr_blender, spec, grip_override, muzzle_override):
    """Given points already rotated & scaled into Blender normalized space (+X right, +Y fwd, +Z up, meters),
    estimates grip origin (Blender coords) and muzzle tip (Blender coords).
    """
    mins = arr_blender.min(axis=0)
    maxs = arr_blender.max(axis=0)
    spans = maxs - mins

    # Robust lateral centerline from front 55% (barrel + receiver, ignoring side optics/handles)
    front_mask = arr_blender[:, 1] >= mins[1] + spans[1] * 0.45
    front_pts = arr_blender[front_mask] if front_mask.sum() >= 10 else arr_blender
    center_x = float(np.median(front_pts[:, 0]))

    # Forward length runs from ymin (rear/butt) to ymax (front/muzzle)
    # grip_frac_z is measured from front (0) to rear (1), so in Blender +Y:
    grip_y = float(maxs[1] - spans[1] * spec["grip_frac_z"])
    grip_z = float(mins[2] + spans[2] * spec["grip_frac_y"])

    # Refine grip Z for firearms by inspecting the local slice around grip_y
    if spec["archetype"] in ("rifle", "pistol", "smg"):
        band = spans[1] * 0.12
        sl = arr_blender[np.abs(arr_blender[:, 1] - grip_y) <= band]
        if len(sl) >= 8:
            sl_min_z = float(sl[:, 2].min())
            sl_max_z = float(sl[:, 2].max())
            # Grip palm sits ~32% up from bottom of pistol grip in that vertical band
            grip_z = sl_min_z + (sl_max_z - sl_min_z) * 0.34

    grip_blender = mathutils.Vector((center_x, grip_y, grip_z))

    if grip_override is not None:
        # User override is in glTF meters relative to auto grip: glTF (x,y,z) -> Blender (x, -z, y)
        grip_blender += mathutils.Vector((grip_override.x, -grip_override.z, grip_override.y))

    # Muzzle tip: inspect frontmost 4% along +Y
    tip_mask = arr_blender[:, 1] >= maxs[1] - spans[1] * 0.04
    tip_pts = arr_blender[tip_mask] if tip_mask.sum() >= 3 else arr_blender
    muzzle_y = float(maxs[1])
    muzzle_x = center_x
    if spec["archetype"] == "pistol":
        # Pistol bore sits in the upper-middle of the front face (above under-barrel rail, below front sight)
        tz_min = float(tip_pts[:, 2].min())
        tz_max = float(np.percentile(tip_pts[:, 2], 95))
        muzzle_z = tz_min + (tz_max - tz_min) * 0.65
    elif spec["archetype"] in ("rifle", "smg"):
        # Avoid front sight post skewing bore Z upward: inspect narrow barrel slice behind tip
        barrel_slice = arr_blender[
            (arr_blender[:, 1] >= maxs[1] - spans[1] * 0.16)
            & (arr_blender[:, 1] <= maxs[1] - spans[1] * 0.06)
        ]
        if len(barrel_slice) >= 6:
            bz_min = float(barrel_slice[:, 2].min())
            bz_max = float(barrel_slice[:, 2].max())
            muzzle_z = (bz_min + bz_max) * 0.5
        else:
            muzzle_z = float(np.percentile(tip_pts[:, 2], 35))
    else:
        muzzle_z = float(np.median(tip_pts[:, 2]))

    muzzle_rel_blender = mathutils.Vector((muzzle_x, muzzle_y, muzzle_z)) - grip_blender
    if muzzle_override is not None:
        # User override is in final glTF meters: glTF (x,y,z) -> Blender (x, -z, y)
        muzzle_rel_blender = mathutils.Vector((muzzle_override.x, -muzzle_override.z, muzzle_override.y))

    return grip_blender, muzzle_rel_blender


def filter_animations(keep_anims: bool):
    kept = []
    dropped = []
    if not keep_anims:
        for act in list(bpy.data.actions):
            dropped.append(act.name)
            bpy.data.actions.remove(act, do_unlink=True)
        for obj in bpy.data.objects:
            if obj.animation_data:
                obj.animation_data_clear()
        return kept, dropped

    # Filter actions: keep mechanical clips, drop locomotion/idle root-bob clips
    keep_actions = set()
    for act in list(bpy.data.actions):
        name = act.name
        is_mech = bool(MECHANICAL_CLIP_RE.search(name))
        is_loco = bool(LOCOMOTION_CLIP_RE.search(name))
        if is_mech and not is_loco:
            keep_actions.add(act)
            kept.append(name)
        else:
            dropped.append(name)
            bpy.data.actions.remove(act, do_unlink=True)

    # Clean NLA tracks referencing dropped actions and unmute kept tracks
    for obj in bpy.data.objects:
        if not obj.animation_data:
            continue
        for tr in list(obj.animation_data.nla_tracks):
            has_kept = any(s.action in keep_actions for s in tr.strips if s.action)
            if not has_kept:
                obj.animation_data.nla_tracks.remove(tr)
            else:
                tr.mute = False

    return sorted(kept), sorted(dropped)


def downscale_textures(max_tex: int):
    resized = []
    if max_tex <= 0:
        return resized
    for img in bpy.data.images:
        w, h = img.size[0], img.size[1]
        if w <= 0 or h <= 0:
            continue
        if max(w, h) > max_tex:
            scale = max_tex / float(max(w, h))
            nw = max(1, int(round(w * scale)))
            nh = max(1, int(round(h * scale)))
            img.scale(nw, nh)
            img.pack()
            resized.append({"name": img.name, "from": [w, h], "to": [nw, nh]})
    return resized


def decimate_if_needed(meshes, max_tris: int):
    if max_tris <= 0:
        return False
    count_tris = lambda: sum(
        sum(max(0, len(p.vertices) - 2) for p in o.data.polygons)
        for o in meshes
        if is_exported_mesh(o)
    )
    total = count_tris()
    if total <= max_tris:
        return False
    ratio = max(1e-4, float(max_tris) / float(total))
    for o in meshes:
        if not is_exported_mesh(o):
            continue
        if o.data.users > 1:
            o.data = o.data.copy()
        mod = o.modifiers.new(name="AutoDecimate", type="DECIMATE")
        mod.ratio = ratio
        bpy.context.view_layer.objects.active = o
        bpy.ops.object.modifier_apply(modifier=mod.name)
    after = count_tris()
    if after > int(max_tris * 1.25):
        raise RuntimeError(f"Decimation left {after} triangles, exceeding budget {max_tris}")
    return True


def blender_to_gltf(v: mathutils.Vector) -> list[float]:
    return [round(float(v.x), 5), round(float(v.z), 5), round(float(-v.y), 5)]


def gltf_to_handr_cells(g: list[float]) -> list[float]:
    # glTF meters (+X right, +Y up, -Z fwd) -> handR 10cm cells (+X right, -Y fwd, -Z up)
    return [round(g[0] * 10.0, 4), round(g[2] * 10.0, 4), round(-g[1] * 10.0, 4)]


def apply_mesh_transforms(specs: list[str]):
    """Applies post-normalization transforms (`<regex>:<rx>,<ry>,<rz>:<dx>,<dy>,<dz>` in glTF space)
    to matching static mesh objects (e.g. mounting a detached scope onto a rifle rail).
    """
    if not specs:
        return []
    # Basis change between Blender (bx, by, bz) and glTF (gx, gy, gz) = (bx, bz, -by)
    B_TO_G = mathutils.Matrix((
        (1.0, 0.0, 0.0, 0.0),
        (0.0, 0.0, 1.0, 0.0),
        (0.0, -1.0, 0.0, 0.0),
        (0.0, 0.0, 0.0, 1.0),
    ))
    G_TO_B = B_TO_G.inverted()
    applied = []
    for raw in specs:
        parts = raw.split(":")
        if len(parts) != 3:
            raise ValueError(f"--transform-mesh expects '<regex>:<rx,ry,rz>:<dx,dy,dz>', got: {raw}")
        pat = re.compile(parts[0], re.IGNORECASE)
        rx, ry, rz = [math.radians(float(x.strip())) for x in parts[1].split(",")]
        dx, dy, dz = [float(x.strip()) for x in parts[2].split(",")]
        matched = [o for o in bpy.data.objects if is_exported_mesh(o) and pat.search(o.name)]
        if not matched:
            continue
        # Compute combined pivot in glTF space
        g_pts = []
        for o in matched:
            for v in o.data.vertices:
                w = o.matrix_world @ v.co
                g_pts.append(B_TO_G @ w)
        gmin = mathutils.Vector((min(p.x for p in g_pts), min(p.y for p in g_pts), min(p.z for p in g_pts)))
        gmax = mathutils.Vector((max(p.x for p in g_pts), max(p.y for p in g_pts), max(p.z for p in g_pts)))
        pivot_g = (gmin + gmax) * 0.5
        R_g = mathutils.Euler((rx, ry, rz), "XYZ").to_matrix().to_4x4()
        M_g = (
            mathutils.Matrix.Translation(pivot_g + mathutils.Vector((dx, dy, dz)))
            @ R_g
            @ mathutils.Matrix.Translation(-pivot_g)
        )
        M_b = G_TO_B @ M_g @ B_TO_G
        for o in matched:
            if o.data.users > 1:
                o.data = o.data.copy()
            mw_inv = o.matrix_world.inverted()
            o.data.transform(mw_inv @ M_b @ o.matrix_world)
            o.data.update()
        applied.append({"regex": parts[0], "objects": len(matched), "rotDeg": parts[1], "deltaGltf": parts[2]})
    bpy.context.view_layer.update()
    return applied


def render_contact_sheet(out_png: str, grip_bl: mathutils.Vector, muzzle_bl: mathutils.Vector, bmin_bl, bmax_bl):
    """Renders a 2x2 Cycles CPU verification sheet (Side, Top, Front, 3/4) with Grip (green) & Muzzle (red) markers."""
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 12
    scene.cycles.use_denoising = False
    W, H = 512, 384
    scene.render.resolution_x = W
    scene.render.resolution_y = H
    scene.render.image_settings.file_format = "PNG"

    # Neutral studio lighting
    world = bpy.data.worlds.new("PreviewWorld")
    scene.world = world
    world.use_nodes = True
    bg = world.node_tree.nodes.get("Background")
    bg.inputs[0].default_value = (0.14, 0.16, 0.20, 1.0)
    bg.inputs[1].default_value = 1.1

    created = []
    for name, rot, energy in [
        ("KeySun", (math.radians(48), math.radians(18), math.radians(32)), 3.2),
        ("RimSun", (math.radians(65), math.radians(-15), math.radians(-145)), 1.4),
    ]:
        ld = bpy.data.lights.new(name, type="SUN")
        ld.energy = energy
        lo = bpy.data.objects.new(name, ld)
        scene.collection.objects.link(lo)
        lo.rotation_euler = rot
        created.append(lo)

    # Add emissive marker spheres at Grip (0,0,0 -> green) and Muzzle (red)
    span = max(bmax_bl[i] - bmin_bl[i] for i in range(3))
    r = max(0.008, span * 0.018)

    def make_emissive_mat(name, rgba):
        mat = bpy.data.materials.new(name + "_Mat")
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        bsdf.inputs["Base Color"].default_value = rgba
        bsdf.inputs["Emission Color"].default_value = rgba
        bsdf.inputs["Emission Strength"].default_value = 4.0
        return mat

    def add_marker(name, loc, rgba, crosshair=False):
        mat = make_emissive_mat(name, rgba)
        bpy.ops.mesh.primitive_uv_sphere_add(segments=12, ring_count=8, radius=r, location=loc)
        mobj = bpy.context.active_object
        mobj.name = name
        mobj.data.materials.append(mat)
        created.append(mobj)
        if crosshair:
            arm = max(0.04, span * 0.14)
            thick = max(0.0025, r * 0.28)
            for suffix, scale_v in [("X", (arm, thick, thick)), ("Y", (thick, arm, thick)), ("Z", (thick, thick, arm))]:
                bpy.ops.mesh.primitive_cube_add(size=2.0, location=loc)
                bar = bpy.context.active_object
                bar.name = f"{name}_{suffix}"
                bar.scale = scale_v
                bar.data.materials.append(mat)
                created.append(bar)

    add_marker("Marker_Grip", grip_bl, (0.1, 1.0, 0.35, 1.0), crosshair=True)
    add_marker("Marker_Muzzle", muzzle_bl, (1.0, 0.18, 0.12, 1.0), crosshair=False)

    center = (bmin_bl + bmax_bl) * 0.5
    cam_data = bpy.data.cameras.new("PreviewCam")
    cam_obj = bpy.data.objects.new("PreviewCam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj
    created.append(cam_obj)

    def look_at(cam, loc, target):
        cam.location = loc
        direction = (target - loc).normalized()
        cam.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()

    dist = max(0.5, span * 2.2)
    ortho_scale = span * 1.28

    views = [
        # (name, type, loc, target, scale)
        ("side", "ORTHO", center + mathutils.Vector((dist, 0.0, 0.0)), center, ortho_scale),
        ("top", "ORTHO", center + mathutils.Vector((0.0, 0.0, dist)), center, ortho_scale),
        ("front", "ORTHO", center + mathutils.Vector((0.0, dist, 0.0)), center, max(span * 0.65, 0.15)),
        ("three_quarter", "PERSP", center + mathutils.Vector((dist * 0.78, dist * 0.62, dist * 0.42)), center, 50.0),
    ]

    tmp_paths = []
    tiles = []
    out_dir = os.path.dirname(os.path.abspath(out_png))
    os.makedirs(out_dir, exist_ok=True)

    for vname, ctype, loc, tgt, val in views:
        cam_data.type = ctype
        cam_data.clip_start = 0.005
        cam_data.clip_end = 100.0
        if ctype == "ORTHO":
            cam_data.ortho_scale = val
        else:
            cam_data.lens = val
        look_at(cam_obj, loc, tgt)
        # For top view, align camera up with +X or +Y cleanly
        if vname == "top":
            cam_obj.rotation_euler = (0.0, 0.0, math.radians(-90))
        tp = f"{out_png}.{vname}.png"
        tmp_paths.append(tp)
        scene.render.filepath = tp
        bpy.ops.render.render(write_still=True)
        img = bpy.data.images.load(tp)
        px = np.array(img.pixels[:], dtype=np.float32).reshape((H, W, 4))
        tiles.append(px)
        bpy.data.images.remove(img)

    # Composite 2x2 grid (Blender image Y=0 is bottom, so bottom row is [front, 3/4], top row is [side, top])
    grid = np.zeros((H * 2, W * 2, 4), dtype=np.float32)
    grid[H : H * 2, 0:W, :] = tiles[0]      # Top-left: Right side (+Y fwd points right)
    grid[H : H * 2, W : W * 2, :] = tiles[1] # Top-right: Top view
    grid[0:H, 0:W, :] = tiles[2]            # Bottom-left: Front/muzzle view
    grid[0:H, W : W * 2, :] = tiles[3]      # Bottom-right: 3/4 view

    # Thin divider lines
    grid[H - 1 : H + 1, :, :3] = 0.35
    grid[:, W - 1 : W + 1, :3] = 0.35
    grid[:, :, 3] = 1.0

    sheet = bpy.data.images.new("ContactSheet", width=W * 2, height=H * 2, alpha=True)
    sheet.pixels.foreach_set(grid.ravel())
    sheet.filepath_raw = out_png
    sheet.file_format = "PNG"
    sheet.save()
    bpy.data.images.remove(sheet)

    for tp in tmp_paths:
        if os.path.exists(tp):
            os.remove(tp)
    for o in created:
        bpy.data.objects.remove(o, do_unlink=True)


def main():
    args = parse_args()
    weapon_id = "ak47" if args.weapon == "rifle" else args.weapon
    if weapon_id not in WEAPON_SPECS:
        raise ValueError(f"Unknown weapon id '{args.weapon}'. Expected one of: {', '.join(WEAPON_SPECS.keys())}")
    spec = WEAPON_SPECS[weapon_id]
    target_length = args.length if args.length is not None else spec["length_m"]

    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=os.path.abspath(args.inp))

    # Remove non-mesh cameras/lights imported from Sketchfab scenes
    for obj in list(bpy.data.objects):
        if obj.type in ("CAMERA", "LIGHT"):
            bpy.data.objects.remove(obj, do_unlink=True)

    clear_active_poses()

    exclude_mesh_re = re.compile(args.exclude_mesh, re.IGNORECASE) if args.exclude_mesh else None
    exclude_mat_re = re.compile(args.exclude_material, re.IGNORECASE) if args.exclude_material else None
    excluded_report = remove_excluded(exclude_mesh_re, exclude_mat_re)

    meshes = [o for o in bpy.data.objects if is_exported_mesh(o)]
    if not meshes:
        raise RuntimeError("No visible meshes found in input glTF/GLB")

    provenance_warnings = []
    seen_warn = set()
    for o in meshes:
        if SUSPICIOUS_RIP_RE.search(o.name) and o.name not in seen_warn:
            seen_warn.add(o.name)
            provenance_warnings.append(f"mesh '{o.name}' matches a game-rip naming prefix")
        for m in (o.data.materials or []):
            if m and SUSPICIOUS_RIP_RE.search(m.name) and m.name not in seen_warn:
                seen_warn.add(m.name)
                provenance_warnings.append(f"material '{m.name}' matches a game-rip naming prefix")

    pruned_islands = []
    if not args.keep_floating:
        pruned_islands = prune_floating_islands(meshes)
        meshes = [o for o in bpy.data.objects if is_exported_mesh(o)]

    # Measure raw geometry in rest pose
    raw_pts = collect_world_points(meshes)
    if len(raw_pts) < 3:
        raise RuntimeError("Insufficient vertices after cleaning")

    right_v, fwd_v, up_v = infer_orientation(
        raw_pts, spec, args.forward, args.up, args.flip_forward, args.flip_up
    )

    # Rotation mapping raw Blender space -> canonical Blender weapon space (+X right, +Y fwd, +Z up)
    R = mathutils.Matrix((
        (right_v.x, right_v.y, right_v.z, 0.0),
        (fwd_v.x, fwd_v.y, fwd_v.z, 0.0),
        (up_v.x, up_v.y, up_v.z, 0.0),
        (0.0, 0.0, 0.0, 1.0),
    ))
    rot_pts = np.array([[*(R @ p)[:3]] for p in raw_pts], dtype=np.float64)
    raw_len = float(rot_pts[:, 1].max() - rot_pts[:, 1].min())
    if raw_len <= 1e-8:
        raise RuntimeError("Degenerate weapon length")
    scale = float(target_length) / raw_len
    scaled_pts = rot_pts * scale

    grip_override = parse_vec3(args.grip)
    muzzle_override = parse_vec3(args.muzzle)
    grip_bl, muzzle_rel_bl = estimate_grip_and_muzzle(scaled_pts, spec, grip_override, muzzle_override)

    # Final similarity transform M_norm in Blender space:
    # p_final = S * (R @ p_raw) - grip_bl
    S = mathutils.Matrix.Scale(scale, 4)
    T = mathutils.Matrix.Translation(-grip_bl)
    M_norm = T @ S @ R

    armatures = [o for o in bpy.data.objects if o.type == "ARMATURE"]
    has_rig = len(armatures) > 0
    keep_anims = (not args.static) and has_rig and len(bpy.data.actions) > 0
    kept_clips, dropped_clips = filter_animations(keep_anims)
    # If rigged but zero mechanical clips survived, bake static unless explicitly kept
    bake_static = args.static or (not kept_clips)

    if bake_static:
        # Bake evaluated rest-pose meshes directly into clean world coordinates, drop armatures & empties
        depsgraph = bpy.context.evaluated_depsgraph_get()
        baked_objects = []
        for obj in list(meshes):
            ev = obj.evaluated_get(depsgraph)
            new_me = bpy.data.meshes.new_from_object(ev)
            new_me.transform(M_norm @ ev.matrix_world)
            new_obj = bpy.data.objects.new(obj.name, new_me)
            bpy.context.scene.collection.objects.link(new_obj)
            baked_objects.append(new_obj)

        # Remove old objects (armatures, empties, unbaked meshes, glTF_not_exported helpers)
        for obj in list(bpy.data.objects):
            if obj not in baked_objects:
                bpy.data.objects.remove(obj, do_unlink=True)
        for act in list(bpy.data.actions):
            bpy.data.actions.remove(act, do_unlink=True)

        meshes = baked_objects
        decimate_if_needed(meshes, args.max_tris)

        root = bpy.data.objects.new("WeaponRoot", None)
        bpy.context.scene.collection.objects.link(root)
        for obj in meshes:
            obj.parent = root
    else:
        # Preserve rig + mechanical clips under a normalized WeaponRoot parent
        decimate_if_needed(meshes, args.max_tris)
        top_roots = [
            o for o in bpy.data.objects
            if o.parent is None and not any(c.name == "glTF_not_exported" for c in o.users_collection)
        ]
        root = bpy.data.objects.new("WeaponRoot", None)
        bpy.context.scene.collection.objects.link(root)
        root.matrix_world = M_norm
        for o in top_roots:
            o.parent = root
            o.matrix_parent_inverse.identity()

    # Add semantic anchor empties in WeaponRoot space (identity at Grip, Muzzle at muzzle_rel_bl)
    grip_empty = bpy.data.objects.new("Grip", None)
    bpy.context.scene.collection.objects.link(grip_empty)
    grip_empty.location = (0.0, 0.0, 0.0)

    muzzle_empty = bpy.data.objects.new("Muzzle", None)
    bpy.context.scene.collection.objects.link(muzzle_empty)
    muzzle_empty.location = tuple(muzzle_rel_bl)

    bpy.context.view_layer.update()

    transformed_meshes = apply_mesh_transforms(args.transform_mesh)

    # Re-measure final world bounds in Blender space
    final_pts = collect_world_points([o for o in bpy.data.objects if is_exported_mesh(o)])
    f_arr = np.array([[p.x, p.y, p.z] for p in final_pts], dtype=np.float64)
    bmin_bl = mathutils.Vector(f_arr.min(axis=0).tolist())
    bmax_bl = mathutils.Vector(f_arr.max(axis=0).tolist())
    size_bl = bmax_bl - bmin_bl

    resized_textures = downscale_textures(args.max_tex)

    # Embed attribution & normalization metadata in glTF asset/root extras
    root["voxelwright_weapon"] = weapon_id
    root["voxelwright_convention"] = "gltf-yup-negz-fwd-meters-grip-origin"
    if args.meta_title:
        root["source_title"] = args.meta_title
    if args.meta_author:
        root["source_author"] = args.meta_author
    if args.meta_license:
        root["source_license"] = args.meta_license
    if args.meta_source:
        root["source_url"] = args.meta_source

    # Export clean GLB
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=os.path.abspath(args.out),
        export_format="GLB",
        export_yup=True,
        export_apply=False,
        export_texcoords=True,
        export_normals=True,
        export_tangents=False,
        export_materials="EXPORT",
        export_extras=True,
        export_cameras=False,
        export_lights=False,
        export_animations=not bake_static,
        export_nla_strips=not bake_static,
    )

    if args.preview:
        render_contact_sheet(
            os.path.abspath(args.preview),
            mathutils.Vector((0.0, 0.0, 0.0)),
            muzzle_rel_bl,
            bmin_bl,
            bmax_bl,
        )

    final_meshes = [o for o in bpy.data.objects if is_exported_mesh(o)]
    total_verts = sum(len(o.data.vertices) for o in final_meshes)
    total_tris = sum(sum(max(0, len(p.vertices) - 2) for p in o.data.polygons) for o in final_meshes)

    muzzle_gltf = blender_to_gltf(muzzle_rel_bl)
    bounds_min_gltf = [
        round(float(bmin_bl.x), 5),
        round(float(bmin_bl.z), 5),
        round(float(-bmax_bl.y), 5),
    ]
    bounds_max_gltf = [
        round(float(bmax_bl.x), 5),
        round(float(bmax_bl.z), 5),
        round(float(-bmin_bl.y), 5),
    ]

    report = {
        "weapon": weapon_id,
        "bakedStatic": bake_static,
        "vertices": total_verts,
        "triangles": total_tris,
        "scaleFactor": round(scale, 6),
        "rawLength": round(raw_len, 5),
        "lengthMeters": round(float(size_bl.y), 5),
        "boundsMeters": {"min": bounds_min_gltf, "max": bounds_max_gltf},
        "boundsCells": {
            "min": [
                round(bounds_min_gltf[0] * 10.0, 4),
                round(bounds_min_gltf[2] * 10.0, 4),
                round(-bounds_max_gltf[1] * 10.0, 4),
            ],
            "max": [
                round(bounds_max_gltf[0] * 10.0, 4),
                round(bounds_max_gltf[2] * 10.0, 4),
                round(-bounds_min_gltf[1] * 10.0, 4),
            ],
        },
        "gripMeters": [0.0, 0.0, 0.0],
        "muzzleMeters": muzzle_gltf,
        "muzzleCells": gltf_to_handr_cells(muzzle_gltf),
        "prunedIslands": pruned_islands,
        "provenanceWarnings": provenance_warnings,
        "excluded": excluded_report,
        "keptAnimations": kept_clips,
        "droppedAnimations": dropped_clips,
        "resizedTextures": resized_textures,
        "outputBytes": os.path.getsize(os.path.abspath(args.out)),
    }
    print("NORMALIZE_JSON:" + json.dumps(report))


if __name__ == "__main__":
    main()
