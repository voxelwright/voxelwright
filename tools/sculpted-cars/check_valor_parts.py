#!/usr/bin/env python3
"""Automated geometry, partId, wheel-rotor, mesh-integrity, and door-clearance verifier + Cycles GPU renderer (#2164).

Run via heavy.mjs (never raw Blender outside heavy.mjs):
  # Geometry checks only (CPU):
  node engine/heavy.mjs cpu --label valor-check-cpu -- \\
    blender -b --factory-startup --python-exit-code 1 \\
    -P tools/sculpted-cars/check_valor_parts.py -- --no-render

  # Full verification + Cycles OptiX PNG proof shots (GPU):
  node engine/heavy.mjs gpu --label valor-check-gpu -- \\
    blender -b --factory-startup --python-exit-code 1 \\
    -P tools/sculpted-cars/check_valor_parts.py
"""

from __future__ import annotations

import argparse
import collections
import json
import math
import os
import struct
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import bpy
import numpy as np
from mathutils import Euler, Matrix, Vector
from mathutils.bvhtree import BVHTree

DEFAULT_CACHE_ROOT = Path(
    os.environ.get("VW_VALOR_CACHE", str(Path.home() / ".cache" / "vw-astra-blender-valor-runtime"))
)
DEFAULT_SOURCE_GLB = DEFAULT_CACHE_ROOT / "near" / "car.glb"
DEFAULT_ROOT = DEFAULT_CACHE_ROOT / "v2-rebinned"
DEFAULT_GLB = DEFAULT_ROOT / "near" / "car.glb"
DEFAULT_RENDER_DIR = DEFAULT_ROOT / "renders"
DEFAULT_REPORT = DEFAULT_ROOT / "check-report.json"
DEFAULT_VALIDATOR_PKG = Path(
    os.environ.get(
        "VW_GLTF_VALIDATOR",
        str(
            Path.home()
            / ".cache"
            / "vw-astra-blender-valor"
            / "runs"
            / "persistent"
            / "wheels"
            / "validation"
            / "node_modules"
            / "gltf-validator"
        ),
    )
)

FORBIDDEN_MIXED_NODES = {
    "Seals_and_reveals",
    "Underbody_and_valances",
    "Ducts_and_trim",
    "Brightwork",
    "Fittings",
    "Marques",
}

VALID_EXTERIOR_PART_IDS = {0, 1, 2, 3, 4, 5, 6, 11, 12, 13, 14, 15}

REQUIRED_GRILLE_SOURCES = {
    "Radiator grille shadow box",
    "Radiator grille staggered webs",
    "Radiator grille binding & returns",
    "Crest grille bracket",
    "Grille script bridge",
    "Valor crest grille",
    "DUELIST grille script",
}

HOOD_FORBIDDEN_SUBSTRINGS = (
    "hood scoop",
    "hood shutline",
    "power bulge hood",
    "scoop screen",
    "heat extractor",
    "intake rolled edge",
)

# Full continuous sweep: 0.25 deg steps 0..8 deg + 1 deg steps 9..62 deg (87 angles/side).
CHECK_ANGLES = [i * 0.25 for i in range(33)] + list(range(9, 63))
EXPECTED_TOTAL_TRIS = 802548
MAX_SEAM_TEAR_MM = 0.20

COMPONENT_DTYPE = {
    5120: np.dtype("<i1"),
    5121: np.dtype("<u1"),
    5122: np.dtype("<i2"),
    5123: np.dtype("<u2"),
    5125: np.dtype("<u4"),
    5126: np.dtype("<f4"),
}
TYPE_COMPONENTS = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4}


def read_glb(path: Path) -> tuple[dict[str, Any], bytes]:
    raw = path.read_bytes()
    magic, version, total_len = struct.unpack_from("<4sII", raw, 0)
    if magic != b"glTF" or version != 2 or total_len != len(raw):
        raise ValueError(f"Invalid GLB header: {path}")
    json_len, json_type = struct.unpack_from("<II", raw, 12)
    if json_type != 0x4E4F534A:
        raise ValueError("Invalid JSON chunk")
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    bin_off = 20 + json_len
    bin_len, bin_type = struct.unpack_from("<II", raw, bin_off)
    if bin_type != 0x004E4942:
        raise ValueError("Invalid BIN chunk")
    return doc, raw[bin_off + 8 : bin_off + 8 + bin_len]


def read_accessor(doc: dict[str, Any], bin_data: bytes, acc_idx: int) -> np.ndarray:
    acc = doc["accessors"][acc_idx]
    bv = doc["bufferViews"][acc["bufferView"]]
    off = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
    dt = COMPONENT_DTYPE[acc["componentType"]]
    comps = TYPE_COMPONENTS[acc["type"]]
    cnt = int(acc["count"])
    arr = np.frombuffer(bin_data, dtype=dt, count=cnt * comps, offset=off).copy()
    return arr.reshape(cnt, comps) if comps > 1 else arr


def gltf_to_blender(pts: np.ndarray) -> np.ndarray:
    out = np.empty_like(pts)
    out[:, 0] = pts[:, 0]
    out[:, 1] = -pts[:, 2]
    out[:, 2] = pts[:, 1]
    return out


def check_gltf_structure(glb_path: Path, validator_pkg: Path) -> tuple[list[str], dict[str, Any]]:
    """Verify partId ownership, contiguous index ranges, separable grille, hood, wheel/rotor split, and validation."""
    errors: list[str] = []
    doc, _ = read_glb(glb_path)
    nodes = doc["nodes"]
    meshes = doc["meshes"]
    accessors = doc["accessors"]

    def find_node(name: str) -> int | None:
        for i, n in enumerate(nodes):
            if n.get("name") == name:
                return i
        return None

    def walk_subtree(ni: int) -> list[int]:
        out = [ni]
        for c in nodes[ni].get("children", []):
            out.extend(walk_subtree(c))
        return out

    # 1. Total triangle conservation
    total_tris = 0
    for root in doc["scenes"][doc.get("scene", 0)]["nodes"]:
        for ni in walk_subtree(root):
            n = nodes[ni]
            if "mesh" in n:
                for p in meshes[n["mesh"]]["primitives"]:
                    total_tris += accessors[p["indices"]]["count"] // 3
    if total_tris != EXPECTED_TOTAL_TRIS:
        errors.append(f"Total placed triangles {total_tris} != expected {EXPECTED_TOTAL_TRIS}")

    # 2. Exterior partId ownership & contiguous index-range coverage
    ext_idx = find_node("Exterior")
    if ext_idx is None:
        errors.append("Missing Exterior root node")
        return errors, {}

    ext_nodes = walk_subtree(ext_idx)
    unowned_tris = 0
    mismatched_range_tris = 0
    found_forbidden = []
    floating_hood_sources: list[str] = []
    grille_sources_found: set[str] = set()
    grille_node_ok = False
    part_id_tris: dict[int, int] = {}

    for ni in ext_nodes:
        n = nodes[ni]
        name = n.get("name", f"node_{ni}")
        if name in FORBIDDEN_MIXED_NODES:
            found_forbidden.append(name)
        if "mesh" not in n:
            continue

        extras = n.get("extras", {})
        node_pid = extras.get("partId")
        mesh = meshes[n["mesh"]]
        node_tris = sum(accessors[p["indices"]]["count"] // 3 for p in mesh["primitives"])

        if not isinstance(node_pid, int) or isinstance(node_pid, bool) or node_pid not in VALID_EXTERIOR_PART_IDS:
            unowned_tris += node_tris
            errors.append(f"Exterior mesh node '{name}' missing/invalid partId={node_pid!r} ({node_tris} tris)")
        else:
            part_id_tris[node_pid] = part_id_tris.get(node_pid, 0) + node_tris

        if name == "Grille_FRONT":
            grille_node_ok = node_pid == 1 and extras.get("separable") is True
            if not grille_node_ok:
                errors.append(f"Grille_FRONT node extras invalid: {extras}")

        for pi, p in enumerate(mesh["primitives"]):
            prim_index_count = int(accessors[p["indices"]]["count"])
            ranges = p.get("extras", {}).get("ranges", [])
            if not ranges:
                errors.append(f"Exterior mesh '{name}' prim {pi} missing extras.ranges")
                continue

            # Verify ranges partition [0, prim_index_count) contiguously with zero gaps or overlaps
            spans = sorted((int(r["firstIndex"]), int(r["firstIndex"]) + int(r["indexCount"])) for r in ranges)
            cursor = 0
            for start, end in spans:
                if start != cursor or end <= start or (end - start) % 3 != 0:
                    errors.append(
                        f"Non-contiguous or invalid index range in '{name}' prim {pi}: expected start={cursor}, got [{start},{end})"
                    )
                    break
                cursor = end
            if cursor != prim_index_count:
                errors.append(
                    f"Incomplete range coverage in '{name}' prim {pi}: covered {cursor} != {prim_index_count} indices"
                )

            for r in ranges:
                r_pid = r.get("partId")
                r_tris = int(r.get("indexCount", 0)) // 3
                src = str(r.get("source", ""))
                if r_pid != node_pid:
                    mismatched_range_tris += r_tris
                    errors.append(
                        f"Range partId mismatch in '{name}': source='{src}' has partId={r_pid}, node has {node_pid}"
                    )
                if name == "Grille_FRONT":
                    grille_sources_found.add(src)
                if node_pid != 3:
                    low = src.lower()
                    if any(sub in low for sub in HOOD_FORBIDDEN_SUBSTRINGS):
                        floating_hood_sources.append(f"{name}:{src} (partId={node_pid}, tris={r_tris})")

    if found_forbidden:
        errors.append(f"Forbidden mixed exterior nodes still present: {sorted(found_forbidden)}")
    if not grille_node_ok:
        errors.append("Missing separable Grille_FRONT node (partId=1, separable=true)")
    missing_grille = REQUIRED_GRILLE_SOURCES - grille_sources_found
    if missing_grille:
        errors.append(f"Grille_FRONT missing expected sources: {sorted(missing_grille)}")
    if floating_hood_sources:
        errors.append(f"Hood detachment would leave floating hood sources: {floating_hood_sources}")

    # 3. Wheel hub/rotor split
    wheel_report: dict[str, Any] = {}
    for corner in ("FL", "FR", "RL", "RR"):
        w_idx = find_node(f"Wheel_{corner}")
        r_idx = find_node(f"{corner}_Roll")
        rot_idx = find_node(f"{corner}_Rotor")
        f_idx = find_node(f"{corner}_Fixed")
        if None in (w_idx, r_idx, rot_idx, f_idx):
            errors.append(
                f"Corner {corner} missing required nodes: Wheel={w_idx}, Roll={r_idx}, Rotor={rot_idx}, Fixed={f_idx}"
            )
            continue
        w_children = set(nodes[w_idx].get("children", []))
        if not ({r_idx, rot_idx, f_idx} <= w_children):
            errors.append(f"Wheel_{corner} children missing one of Roll/Rotor/Fixed")

        roll_sub = walk_subtree(r_idx)
        for ci in roll_sub:
            cn = nodes[ci]
            if cn.get("extras", {}).get("role") == "rotor" or "Rotor" in cn.get("name", ""):
                errors.append(f"{corner}_Roll still contains rotor node '{cn.get('name')}'")

        rotor_sub = [nodes[ci] for ci in walk_subtree(rot_idx) if "mesh" in nodes[ci]]
        if len(rotor_sub) != 1 or rotor_sub[0].get("extras", {}).get("role") != "rotor":
            errors.append(f"{corner}_Rotor does not contain exactly 1 rotor mesh node")

        fixed_sub = [nodes[ci] for ci in walk_subtree(f_idx) if "mesh" in nodes[ci]]
        if not any(n.get("extras", {}).get("role") == "fixed" for n in fixed_sub):
            errors.append(f"{corner}_Fixed missing brake caliper mesh node")

        wheel_report[corner] = {
            "rollMeshes": [nodes[ci]["name"] for ci in roll_sub if "mesh" in nodes[ci]],
            "rotorMeshes": [n["name"] for n in rotor_sub],
            "fixedMeshes": [n["name"] for n in fixed_sub],
        }

    # 4. Pivot alignment check (Cabin.Door.L/R matches Door_FL/FR)
    for side in ("L", "R"):
        ed = find_node(f"Door_F{side}")
        cd = find_node(f"Cabin.Door.{side}")
        if ed is not None and cd is not None:
            et = np.array(nodes[ed].get("translation", [0, 0, 0]), dtype=np.float64)
            ct = np.array(nodes[cd].get("translation", [0, 0, 0]), dtype=np.float64)
            diff_m = float(np.linalg.norm(et - ct))
            if diff_m > 1e-4:
                errors.append(f"Cabin.Door.{side} pivot differs from Door_F{side} by {diff_m*1000:.2f} mm")

    # 5. Khronos gltf-validator
    val_issues: dict[str, Any] = {}
    if validator_pkg.exists():
        script = (
            "const fs=require('node:fs');"
            "const v=require(process.argv[1]);"
            "v.validateBytes(fs.readFileSync(process.argv[2]),{uri:'car.glb',maxIssues:5000})"
            ".then(r=>console.log(JSON.stringify(r.issues)))"
            ".catch(e=>{console.error(e);process.exit(1);});"
        )
        proc = subprocess.run(
            ["node", "-e", script, str(validator_pkg), str(glb_path)],
            check=True,
            capture_output=True,
            text=True,
        )
        val_issues = json.loads(proc.stdout.strip().splitlines()[-1])
        if val_issues["numErrors"] != 0 or val_issues["numWarnings"] != 0:
            errors.append(f"Khronos gltf-validator issues: {val_issues}")
    else:
        errors.append(f"gltf-validator missing at {validator_pkg}")

    summary = {
        "totalTriangles": total_tris,
        "unownedExteriorTriangles": unowned_tris,
        "mismatchedRangeTriangles": mismatched_range_tris,
        "grilleNodeOk": grille_node_ok,
        "grilleSourcesCount": len(grille_sources_found),
        "floatingHoodSources": floating_hood_sources,
        "partIdTriangles": {str(k): part_id_tris[k] for k in sorted(part_id_tris)},
        "wheels": wheel_report,
        "gltfValidation": val_issues,
    }
    return errors, summary


def check_mesh_integrity_vs_source(glb_path: Path, source_glb: Path) -> tuple[list[str], dict[str, Any]]:
    """Compare modified interior meshes against source GLB: assert 0 flipped tris, 0 newly inverted normals, 0 seam tears."""
    errors: list[str] = []
    report: dict[str, Any] = {}
    if not source_glb.exists():
        return [f"Source GLB missing for mesh-integrity comparison: {source_glb}"], report

    s_doc, s_bin = read_glb(source_glb)
    o_doc, o_bin = read_glb(glb_path)

    def node_world_origin(doc: dict[str, Any], name: str) -> tuple[int, np.ndarray]:
        parents: dict[int, int] = {}
        for i, n in enumerate(doc["nodes"]):
            for c in n.get("children", []):
                parents[c] = i
        ni = next(i for i, n in enumerate(doc["nodes"]) if n.get("name") == name)
        t = np.zeros(3, dtype=np.float64)
        cur: int | None = ni
        while cur is not None:
            t += np.array(doc["nodes"][cur].get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
            cur = parents.get(cur)
        return ni, t

    def load_node_world_mesh(doc: dict[str, Any], bin_data: bytes, name: str) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        ni, t = node_world_origin(doc, name)
        mesh = doc["meshes"][doc["nodes"][ni]["mesh"]]
        vs, ns, ts = [], [], []
        off = 0
        for p in mesh["primitives"]:
            v = gltf_to_blender(read_accessor(doc, bin_data, p["attributes"]["POSITION"]).astype(np.float64) + t[None, :])
            n = gltf_to_blender(read_accessor(doc, bin_data, p["attributes"]["NORMAL"]).astype(np.float64))
            idx = read_accessor(doc, bin_data, p["indices"]).reshape(-1, 3).astype(np.int64)
            vs.append(v)
            ns.append(n)
            ts.append(idx + off)
            off += len(v)
        return np.vstack(vs), np.vstack(ns), np.vstack(ts)

    for nm in (
        "Cabin.Fixed",
        "Cabin.Door.L",
        "Cabin.Release.L",
        "Cabin.Key.Door.L",
        "Cabin.Door.R",
        "Cabin.Release.R",
        "Cabin.Key.Door.R",
    ):
        v0, n0, t0 = load_node_world_mesh(s_doc, s_bin, nm)
        v1, n1, t1 = load_node_world_mesh(o_doc, o_bin, nm)
        if len(v0) != len(v1) or len(t0) != len(t1):
            errors.append(f"Mesh topology changed on {nm}: verts {len(v0)}->{len(v1)}, tris {len(t0)}->{len(t1)}")
            continue

        # 1. Flipped triangles (>90 deg geometric normal reversal)
        fn0 = np.cross(v0[t0[:, 1]] - v0[t0[:, 0]], v0[t0[:, 2]] - v0[t0[:, 0]])
        fn1 = np.cross(v1[t1[:, 1]] - v1[t1[:, 0]], v1[t1[:, 2]] - v1[t1[:, 0]])
        a0 = np.linalg.norm(fn0, axis=1)
        a1 = np.linalg.norm(fn1, axis=1)
        valid = (a0 > 1e-12) & (a1 > 1e-12)
        gn0 = fn0[valid] / a0[valid, None]
        gn1 = fn1[valid] / a1[valid, None]
        geo_dots = np.sum(gn0 * gn1, axis=1)
        flipped = int((geo_dots < 0.0).sum())

        # 2. Shading normal agreement (geometric face normal vs averaged vertex normal)
        avg0 = n0[t0[valid, 0]] + n0[t0[valid, 1]] + n0[t0[valid, 2]]
        avg1 = n1[t1[valid, 0]] + n1[t1[valid, 1]] + n1[t1[valid, 2]]
        inv0 = int((np.sum(gn0 * avg0, axis=1) < -1e-5).sum())
        inv1 = int((np.sum(gn1 * avg1, axis=1) < -1e-5).sum())

        # 3. Welded seam conservation (any coincident vertex pair in source must stay coincident in output)
        quant = np.round(v0 * 10000.0).astype(np.int64)  # 0.1 mm spatial buckets
        groups: dict[tuple[int, int, int], list[int]] = collections.defaultdict(list)
        for vi, q in enumerate(quant):
            groups[(int(q[0]), int(q[1]), int(q[2]))].append(vi)
        max_seam_gap_mm = 0.0
        torn_groups = 0
        for g in groups.values():
            if len(g) < 2:
                continue
            p0 = v0[g]
            if float(np.linalg.norm(p0.max(axis=0) - p0.min(axis=0))) > 1e-4:
                continue
            p1 = v1[g]
            gap_mm = float(np.linalg.norm(p1.max(axis=0) - p1.min(axis=0)) * 1000.0)
            if gap_mm > max_seam_gap_mm:
                max_seam_gap_mm = gap_mm
            if gap_mm > MAX_SEAM_TEAR_MM:
                torn_groups += 1

        disp_mm = np.linalg.norm(v1 - v0, axis=1) * 1000.0
        report[nm] = {
            "flippedTriangles": flipped,
            "minNormalDot": round(float(geo_dots.min()), 4) if len(geo_dots) else 1.0,
            "invertedShadingNormals": inv1,
            "sourceInvertedShadingNormals": inv0,
            "maxSeamGapMm": round(max_seam_gap_mm, 4),
            "tornSeamGroups": torn_groups,
            "maxDisplacementMm": round(float(disp_mm.max()), 2),
        }
        if flipped > 0:
            errors.append(f"{nm}: {flipped} flipped triangles (>90 deg), min_dot={geo_dots.min():.4f}")
        if inv1 > inv0:
            errors.append(f"{nm}: inverted shading normals regressed {inv0} -> {inv1}")
        if torn_groups > 0:
            errors.append(f"{nm}: {torn_groups} torn welded seam groups (max gap {max_seam_gap_mm:.2f} mm)")

    return errors, report


def make_bvh(obj: bpy.types.Object, xform: Matrix = Matrix.Identity(4)) -> BVHTree:
    m = xform @ obj.matrix_world
    verts = [m @ v.co for v in obj.data.vertices]
    polys = [p.vertices[:] for p in obj.data.polygons]
    return BVHTree.FromPolygons(verts, polys, all_triangles=True, epsilon=0.0)


def meshes_under(node: bpy.types.Object) -> list[bpy.types.Object]:
    return [o for o in [node, *node.children_recursive] if o.type == "MESH"]


def check_blender_door_clearance(glb_path: Path) -> tuple[list[str], dict[str, Any]]:
    """Re-import GLB in Blender and assert 0 door-trim vs cabin/body overlaps across all 87 sweep angles."""
    errors: list[str] = []
    bpy.ops.wm.read_factory_settings(use_empty=True)
    res = bpy.ops.import_scene.gltf(filepath=str(glb_path))
    if res != {"FINISHED"}:
        raise RuntimeError(f"Failed to import {glb_path}: {res}")
    bpy.context.view_layer.update()

    objs = bpy.data.objects
    int_root = objs["Interior"]
    ext_root = objs["Exterior"]

    moving_all: set[bpy.types.Object] = set()
    for side in ("L", "R"):
        moving_all.update(meshes_under(objs[f"Door_F{side}"]))
        moving_all.update(meshes_under(objs[f"Cabin.Door.{side}"]))

    fixed_cabin = [o for o in meshes_under(int_root) if o not in moving_all]
    fixed_exterior = [o for o in meshes_under(ext_root) if o not in moving_all]

    fixed_cab_bvhs = {o.name: make_bvh(o) for o in fixed_cabin}
    fixed_ext_bvhs = {o.name: make_bvh(o) for o in fixed_exterior}

    clearance_report: dict[str, Any] = {"testedAnglesCount": len(CHECK_ANGLES)}

    for side in ("L", "R"):
        rot_sgn = -1.0 if side == "L" else 1.0
        ext_door = objs[f"Door_F{side}"]
        cab_door = objs[f"Cabin.Door.{side}"]
        pivot = ext_door.matrix_world.translation.copy()

        cab_moving = meshes_under(cab_door)
        ext_moving = meshes_under(ext_door)

        failed_angles: dict[str, Any] = {}
        for deg in CHECK_ANGLES:
            rot = (
                Matrix.Translation(pivot)
                @ Matrix.Rotation(math.radians(rot_sgn * deg), 4, "Z")
                @ Matrix.Translation(-pivot)
            )
            cab_hits: dict[str, int] = {}
            ext_door_cab_hits: dict[str, int] = {}
            cab_vs_ext_hits: dict[str, int] = {}

            for mo in cab_moving:
                mbvh = make_bvh(mo, rot)
                for fn, fb in fixed_cab_bvhs.items():
                    n = len(mbvh.overlap(fb))
                    if n:
                        cab_hits[f"{mo.name}<>{fn}"] = n
                for fn, fb in fixed_ext_bvhs.items():
                    n = len(mbvh.overlap(fb))
                    if n:
                        cab_vs_ext_hits[f"{mo.name}<>{fn}"] = n

            for mo in ext_moving:
                mbvh = make_bvh(mo, rot)
                for fn, fb in fixed_cab_bvhs.items():
                    n = len(mbvh.overlap(fb))
                    if n:
                        ext_door_cab_hits[f"{mo.name}<>{fn}"] = n

            if cab_hits or ext_door_cab_hits or cab_vs_ext_hits:
                failed_angles[str(deg)] = {
                    "cabinDoorVsFixedCabin": cab_hits,
                    "exteriorDoorVsFixedCabin": ext_door_cab_hits,
                    "cabinDoorVsFixedExterior": cab_vs_ext_hits,
                }
            if cab_hits:
                errors.append(f"Side {side} deg={deg}: Cabin.Door vs fixed cabin overlap: {cab_hits}")
            if ext_door_cab_hits:
                errors.append(f"Side {side} deg={deg}: Door_F{side} vs fixed cabin overlap: {ext_door_cab_hits}")
            if cab_vs_ext_hits:
                errors.append(f"Side {side} deg={deg}: Cabin.Door vs fixed exterior overlap: {cab_vs_ext_hits}")

        clearance_report[f"Door_F{side}"] = {
            "pivot": [round(float(c), 4) for c in pivot],
            "failedAngleCount": len(failed_angles),
            "failedAngles": failed_angles,
        }

    # Spatial floating-hood geometry check
    doc, _ = read_glb(glb_path)
    hood_names = {
        n["name"]
        for n in doc["nodes"]
        if "mesh" in n and n.get("extras", {}).get("partId") == 3
    }
    floating_hood_tris = 0
    for o in meshes_under(ext_root):
        if o.name in hood_names:
            continue
        mw = o.matrix_world
        verts = np.array([[c for c in (mw @ v.co)] for v in o.data.vertices], dtype=np.float64)
        polys = np.array([p.vertices[:] for p in o.data.polygons], dtype=np.int64)
        if not len(polys):
            continue
        cent = verts[polys].mean(axis=1)
        in_hood_core = (
            (cent[:, 0] > 1.18)
            & (cent[:, 0] < 2.24)
            & (np.abs(cent[:, 1]) < 0.72)
            & (cent[:, 2] > 0.87)
        )
        n_bad = int(in_hood_core.sum())
        if n_bad:
            floating_hood_tris += n_bad
            errors.append(f"Non-hood exterior mesh '{o.name}' has {n_bad} triangles inside hood core volume")

    clearance_report["hoodPartNodes"] = sorted(hood_names)
    clearance_report["floatingHoodCoreTriangles"] = floating_hood_tris
    return errors, clearance_report


def _setup_cycles_studio(scene: bpy.types.Scene, samples: int = 48) -> None:
    scene.render.engine = "CYCLES"
    prefs = bpy.context.preferences.addons["cycles"].preferences
    prefs.refresh_devices()
    used_gpu = False
    for dev_type in ("OPTIX", "CUDA"):
        prefs.compute_device_type = dev_type
        prefs.refresh_devices()
        gpus = [d for d in prefs.devices if d.type == dev_type]
        if gpus:
            for d in prefs.devices:
                d.use = d.type == dev_type
            scene.cycles.device = "GPU"
            used_gpu = True
            break
    if not used_gpu:
        scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.cycles.seed = 42
    scene.cycles.max_bounces = 8
    scene.cycles.diffuse_bounces = 3
    scene.cycles.glossy_bounces = 4
    scene.cycles.transmission_bounces = 6
    scene.render.use_persistent_data = True
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.exposure = -0.45

    world = bpy.data.worlds.new("StudioWorld")
    scene.world = world
    world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputWorld")
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Color"].default_value = (0.32, 0.34, 0.38, 1.0)
    bg.inputs["Strength"].default_value = 0.70
    nt.links.new(bg.outputs["Background"], out.inputs["Surface"])

    bpy.ops.mesh.primitive_plane_add(size=40.0, location=(0.0, 0.0, 0.0))
    floor = bpy.context.active_object
    floor.name = "StudioFloor"
    mat = bpy.data.materials.new("StudioFloorMat")
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes["Principled BSDF"]
    bsdf.inputs["Base Color"].default_value = (0.28, 0.29, 0.31, 1.0)
    bsdf.inputs["Roughness"].default_value = 0.72
    floor.data.materials.append(mat)

    def add_area(
        name: str,
        loc: tuple[float, float, float],
        target: tuple[float, float, float],
        energy: float,
        sx: float,
        sy: float,
    ) -> bpy.types.Object:
        ldata = bpy.data.lights.new(name, type="AREA")
        ldata.shape = "RECTANGLE"
        ldata.size = sx
        ldata.size_y = sy
        ldata.energy = energy
        lobj = bpy.data.objects.new(name, ldata)
        scene.collection.objects.link(lobj)
        lobj.location = Vector(loc)
        direction = Vector(target) - Vector(loc)
        lobj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        return lobj

    add_area("SoftboxTop", (0.2, 0.0, 4.2), (0.2, 0.0, 0.6), 750.0, 5.5, 2.8)
    add_area("KeyFL", (3.8, 3.6, 2.2), (0.4, 0.5, 0.6), 460.0, 2.8, 1.8)
    add_area("KeyFR", (3.8, -3.6, 2.2), (0.4, -0.5, 0.6), 420.0, 2.8, 1.8)
    add_area("FillDoorGapL", (0.2, 2.8, 1.1), (0.45, 0.75, 0.55), 140.0, 1.6, 1.2)
    add_area("FillDoorGapR", (0.2, -2.8, 1.1), (0.45, -0.75, 0.55), 140.0, 1.6, 1.2)
    add_area("RimRear", (-3.5, -2.5, 2.4), (0.0, 0.0, 0.6), 280.0, 3.0, 1.6)
    add_area("WheelKey", (1.6, 2.6, 0.75), (1.554, 0.813, 0.36), 110.0, 1.2, 0.8)
    add_area("CabinFill", (0.12, -0.05, 1.22), (0.45, 0.78, 0.45), 65.0, 0.7, 0.7)


def _render_view(
    scene: bpy.types.Scene,
    name: str,
    cam_loc: tuple[float, float, float],
    target: tuple[float, float, float],
    lens_mm: float,
    out_path: Path,
    width: int = 1600,
    height: int = 1000,
) -> float:
    cdata = bpy.data.cameras.new(name)
    cdata.lens = lens_mm
    cdata.clip_start = 0.02
    cdata.clip_end = 100.0
    cam = bpy.data.objects.new(name, cdata)
    scene.collection.objects.link(cam)
    cam.location = Vector(cam_loc)
    direction = Vector(target) - Vector(cam_loc)
    cam.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    scene.camera = cam
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.filepath = str(out_path)
    t0 = time.monotonic()
    bpy.ops.render.render(write_still=True)
    dt = time.monotonic() - t0
    bpy.data.objects.remove(cam, do_unlink=True)
    bpy.data.cameras.remove(cdata)
    return dt


def _set_hide_recursive(obj: bpy.types.Object, hide: bool) -> None:
    obj.hide_render = hide
    obj.hide_viewport = hide
    for c in obj.children_recursive:
        c.hide_render = hide
        c.hide_viewport = hide


def render_verification_shots(glb_path: Path, render_dir: Path, samples: int = 48) -> dict[str, Any]:
    """Render the 4 required proof shots plus 62-deg L/R door-card inspection shots."""
    render_dir.mkdir(parents=True, exist_ok=True)
    doc, _ = read_glb(glb_path)
    hood_node_names = {
        n["name"]
        for n in doc["nodes"]
        if "mesh" in n and n.get("extras", {}).get("partId") == 3
    }

    bpy.ops.wm.read_factory_settings(use_empty=True)
    res = bpy.ops.import_scene.gltf(filepath=str(glb_path))
    if res != {"FINISHED"}:
        raise RuntimeError(f"Failed to import {glb_path}: {res}")
    bpy.context.view_layer.update()

    scene = bpy.context.scene
    _setup_cycles_studio(scene, samples=samples)
    objs = bpy.data.objects

    door_nodes = {
        "L": (objs["Door_FL"], objs["Cabin.Door.L"]),
        "R": (objs["Door_FR"], objs["Cabin.Door.R"]),
    }
    saved_rots = {
        side: [(o.rotation_mode, o.rotation_euler.copy(), o.rotation_quaternion.copy()) for o in pair]
        for side, pair in door_nodes.items()
    }

    def set_door_deg(side: str, deg: float) -> None:
        rad = math.radians((-deg) if side == "L" else deg)
        for o in door_nodes[side]:
            o.rotation_mode = "XYZ"
            o.rotation_euler = Euler((0.0, 0.0, rad), "XYZ")
        bpy.context.view_layer.update()

    def reset_doors() -> None:
        for side, pair in door_nodes.items():
            for o, (mode, eul, quat) in zip(pair, saved_rots[side]):
                o.rotation_mode = mode
                o.rotation_euler = eul.copy()
                o.rotation_quaternion = quat.copy()
        bpy.context.view_layer.update()

    shots_meta: dict[str, Any] = {}

    # 1. door-open-10deg.png — interior clearance vantage across driver sill, dash end-cap & inner door trim
    set_door_deg("L", 10.0)
    out_10 = render_dir / "door-open-10deg.png"
    dt = _render_view(scene, "CamDoor10", (0.02, -0.18, 0.92), (0.52, 0.80, 0.52), 24.0, out_10)
    shots_meta["door-open-10deg.png"] = {"path": str(out_10), "seconds": round(dt, 2)}
    print(f"[check] Rendered {out_10.name} in {dt:.1f}s", flush=True)

    # 2. door-open-20deg.png — same interior clearance vantage at 20 deg open
    set_door_deg("L", 20.0)
    out_20 = render_dir / "door-open-20deg.png"
    dt = _render_view(scene, "CamDoor20", (0.02, -0.18, 0.92), (0.52, 0.82, 0.52), 24.0, out_20)
    shots_meta["door-open-20deg.png"] = {"path": str(out_20), "seconds": round(dt, 2)}
    print(f"[check] Rendered {out_20.name} in {dt:.1f}s", flush=True)

    # 3. door-open-62deg-L.png — full-open left door card inspection (checks stitching, upper corner, skirt)
    set_door_deg("L", 62.0)
    out_62l = render_dir / "door-open-62deg-L.png"
    dt = _render_view(scene, "CamDoor62L", (-0.65, 1.48, 0.86), (0.48, 1.28, 0.64), 34.0, out_62l)
    shots_meta["door-open-62deg-L.png"] = {"path": str(out_62l), "seconds": round(dt, 2)}
    print(f"[check] Rendered {out_62l.name} in {dt:.1f}s", flush=True)

    reset_doors()

    # 4. door-open-62deg-R.png — full-open right door card + dash end-cap + sill inspection
    set_door_deg("R", 62.0)
    out_62r = render_dir / "door-open-62deg-R.png"
    dt = _render_view(scene, "CamDoor62R", (-0.65, -1.48, 0.86), (0.48, -1.28, 0.64), 34.0, out_62r)
    shots_meta["door-open-62deg-R.png"] = {"path": str(out_62r), "seconds": round(dt, 2)}
    print(f"[check] Rendered {out_62r.name} in {dt:.1f}s", flush=True)

    reset_doors()

    # 5. hood-removed.png — hide all partId=3 exterior nodes (Paint_HOOD + Trim_HOOD)
    hidden_hood: list[bpy.types.Object] = []
    for name in hood_node_names:
        if name in objs:
            _set_hide_recursive(objs[name], True)
            hidden_hood.append(objs[name])
    bpy.context.view_layer.update()
    out_hood = render_dir / "hood-removed.png"
    dt = _render_view(scene, "CamHoodRemoved", (3.65, 2.15, 2.15), (1.45, 0.0, 0.78), 44.0, out_hood)
    shots_meta["hood-removed.png"] = {"path": str(out_hood), "seconds": round(dt, 2), "hiddenNodes": sorted(hood_node_names)}
    print(f"[check] Rendered {out_hood.name} in {dt:.1f}s", flush=True)
    for o in hidden_hood:
        _set_hide_recursive(o, False)
    bpy.context.view_layer.update()

    # 6. wheel-detached-fl.png — hide FL_Roll, confirm FL_Rotor + FL_Fixed caliper stay mounted
    fl_roll = objs["FL_Roll"]
    _set_hide_recursive(fl_roll, True)
    bpy.context.view_layer.update()
    out_wheel = render_dir / "wheel-detached-fl.png"
    dt = _render_view(scene, "CamWheelDetachedFL", (2.15, 2.15, 0.54), (1.554, 0.813, 0.365), 52.0, out_wheel)
    shots_meta["wheel-detached-fl.png"] = {"path": str(out_wheel), "seconds": round(dt, 2), "hiddenNode": "FL_Roll"}
    print(f"[check] Rendered {out_wheel.name} in {dt:.1f}s", flush=True)
    _set_hide_recursive(fl_roll, False)

    return shots_meta


def parse_args() -> argparse.Namespace:
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    p = argparse.ArgumentParser(description="Verify Valor Duelist v2-rebinned GLB & render PNG proofs.")
    p.add_argument("--glb", type=Path, default=DEFAULT_GLB)
    p.add_argument("--source-glb", type=Path, default=DEFAULT_SOURCE_GLB)
    p.add_argument("--render-dir", type=Path, default=DEFAULT_RENDER_DIR)
    p.add_argument("--report", type=Path, default=DEFAULT_REPORT)
    p.add_argument("--validator-pkg", type=Path, default=DEFAULT_VALIDATOR_PKG)
    p.add_argument("--samples", type=int, default=48)
    p.add_argument("--no-render", action="store_true")
    return p.parse_args(argv)


def main() -> None:
    args = parse_args()
    glb_path = args.glb.resolve()
    src_path = args.source_glb.resolve()
    print(f"[check] Verifying GLB: {glb_path}", flush=True)

    struct_errors, struct_summary = check_gltf_structure(glb_path, args.validator_pkg)
    integrity_errors, integrity_summary = check_mesh_integrity_vs_source(glb_path, src_path)
    door_errors, door_summary = check_blender_door_clearance(glb_path)
    all_errors = struct_errors + integrity_errors + door_errors

    renders_meta = {}
    if not args.no_render and not all_errors:
        print(f"[check] Rendering 6 verification shots -> {args.render_dir}", flush=True)
        renders_meta = render_verification_shots(glb_path, args.render_dir, samples=args.samples)

    report = {
        "glb": str(glb_path),
        "passed": len(all_errors) == 0,
        "errorCount": len(all_errors),
        "errors": all_errors,
        "structure": struct_summary,
        "meshIntegrity": integrity_summary,
        "doorClearance": door_summary,
        "renders": renders_meta,
    }
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    if all_errors:
        print(f"[check] FAILED with {len(all_errors)} error(s):", flush=True)
        for e in all_errors[:30]:
            print(f"  - {e}", flush=True)
        if len(all_errors) > 30:
            print(f"  ... ({len(all_errors) - 30} more)", flush=True)
        sys.exit(1)

    print(
        f"[check] PASSED: 0 unowned tris (contiguous ranges verified), Grille_FRONT verified, "
        f"0 floating hood tris, 4/4 wheel rotors split, 0 flipped tris, 0 newly inverted normals, "
        f"0 seam tears, 0 Cabin.Door-vs-cabin/body and 0 exterior-door-vs-cabin overlaps across "
        f"{len(CHECK_ANGLES)} sweep angles (0-8 deg @ 0.25 deg, 9-62 deg @ 1 deg; outer-door seal "
        f"grazing inherited from source), glTF 0 errors/0 warnings.",
        flush=True,
    )


if __name__ == "__main__":
    main()
