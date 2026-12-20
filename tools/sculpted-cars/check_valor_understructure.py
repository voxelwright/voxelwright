#!/usr/bin/env python3
"""Automated glTF, budget, extras, zero-poke-through BVH clearance verifier + Cycles GPU renderer (#2165).

Run via heavy.mjs (never raw Blender outside heavy.mjs):
  # Geometry & clearance checks only (CPU):
  node engine/heavy.mjs cpu --label valor-understructure-check-cpu -- \\
    blender -b --factory-startup --python-exit-code 1 \\
    -P tools/sculpted-cars/check_valor_understructure.py -- --no-render

  # Full verification + 4 Cycles GPU PNG proof shots:
  node engine/heavy.mjs gpu --label valor-understructure-check-gpu -- \\
    blender -b --factory-startup --python-exit-code 1 \\
    -P tools/sculpted-cars/check_valor_understructure.py
"""

from __future__ import annotations

import argparse
import hashlib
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

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CACHE_ROOT = Path(
    os.environ.get("VW_VALOR_CACHE", str(Path.home() / ".cache" / "vw-astra-blender-valor-runtime"))
)
DEFAULT_CAR_GLB = DEFAULT_CACHE_ROOT / "v2-rebinned" / "near" / "car.glb"
DEFAULT_UNDERSTRUCTURE_DIR = DEFAULT_CACHE_ROOT / "v2-understructure"
DEFAULT_UNDERSTRUCTURE_GLB = DEFAULT_UNDERSTRUCTURE_DIR / "understructure.glb"
DEFAULT_RENDER_DIR = DEFAULT_UNDERSTRUCTURE_DIR / "renders"
DEFAULT_REPORT = DEFAULT_UNDERSTRUCTURE_DIR / "check-report.json"
DEFAULT_MANIFEST = REPO_ROOT / "tools" / "sculpted-cars" / "valor-understructure-manifest.json"
DEFAULT_DECODER_TS = REPO_ROOT / "engine" / "page" / "sculpted-car-decode.ts"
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

REQUIRED_REVEAL_ZONES = {
    "front",
    "rear",
    "wheel_FL",
    "wheel_FR",
    "wheel_RL",
    "wheel_RR",
    "door_L",
    "door_R",
}

MIN_TRIANGLES = 15000
MAX_TRIANGLES = 35000
DOOR_SWEEP_ANGLES = [0.0, 2.0, 5.0, 10.0, 20.0, 35.0, 50.0, 62.0]
SUPPORTED_ENGINE_EXTENSIONS = {
    "KHR_materials_clearcoat",
    "KHR_materials_specular",
    "KHR_materials_ior",
    "KHR_materials_sheen",
    "KHR_materials_transmission",
    "KHR_materials_emissive_strength",
}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def read_glb_json(path: Path) -> dict[str, Any]:
    raw = path.read_bytes()
    magic, version, total_len = struct.unpack_from("<4sII", raw, 0)
    if magic != b"glTF" or version != 2 or total_len != len(raw):
        raise ValueError(f"Invalid GLB header: {path}")
    json_len, json_type = struct.unpack_from("<II", raw, 12)
    if json_type != 0x4E4F534A:
        raise ValueError("Invalid JSON chunk")
    return json.loads(raw[20 : 20 + json_len].decode("utf-8"))


def check_gltf_contract(
    glb_path: Path,
    car_glb_path: Path,
    validator_pkg: Path,
    manifest_path: Path | None,
    decoder_ts: Path,
) -> tuple[list[str], dict[str, Any]]:
    """Verify gltf-validator, engine decodeSculptedGlb, zero texture extensions, budget, extras, anchors & manifest."""
    errors: list[str] = []
    doc = read_glb_json(glb_path)
    nodes = doc.get("nodes", [])
    meshes = doc.get("meshes", [])
    accessors = doc.get("accessors", [])

    # 1. Khronos gltf-validator
    val_issues: dict[str, Any] = {}
    if validator_pkg.exists():
        script = (
            "const fs=require('node:fs');"
            "const v=require(process.argv[1]);"
            "v.validateBytes(fs.readFileSync(process.argv[2]),{uri:'understructure.glb',maxIssues:5000})"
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
            errors.append(f"Khronos gltf-validator failed: {val_issues}")
    else:
        errors.append(f"gltf-validator missing at {validator_pkg}")

    # 1b. Engine glTF extension compatibility (reject KHR_texture_transform / unsupported extensions)
    for ext_field in ("extensionsRequired", "extensionsUsed"):
        bad_exts = [e for e in doc.get(ext_field, []) if e not in SUPPORTED_ENGINE_EXTENSIONS]
        if bad_exts:
            errors.append(f"GLB declares unsupported {ext_field}: {bad_exts}")
    for mi, mat in enumerate(doc.get("materials", [])):
        pbr = mat.get("pbrMetallicRoughness", {})
        for tex_slot, info in (
            ("baseColorTexture", pbr.get("baseColorTexture")),
            ("metallicRoughnessTexture", pbr.get("metallicRoughnessTexture")),
            ("normalTexture", mat.get("normalTexture")),
            ("occlusionTexture", mat.get("occlusionTexture")),
            ("emissiveTexture", mat.get("emissiveTexture")),
        ):
            if isinstance(info, dict) and (info.get("extensions") or info.get("texCoord")):
                errors.append(
                    f"Material[{mi}] '{mat.get('name')}' {tex_slot} uses unsupported texture extensions/texCoord: {info}"
                )

    # 1c. Run Voxelwright's actual decodeSculptedGlb() decoder via Node
    engine_decode: dict[str, Any] = {}
    if decoder_ts.exists():
        decode_script = (
            "import fs from 'node:fs';"
            "import { pathToFileURL } from 'node:url';"
            "const mod = await import(pathToFileURL(process.argv[1]).href);"
            "const buf = fs.readFileSync(process.argv[2]);"
            "const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);"
            "const dec = await mod.decodeSculptedGlb(ab);"
            "console.log(JSON.stringify({ ok: true, batches: dec.batches.length, triangles: Math.floor(dec.indices.length / 3), materials: dec.materials.length, images: dec.images.length }));"
        )
        proc = subprocess.run(
            ["node", "--input-type=module", "-e", decode_script, str(decoder_ts.resolve()), str(glb_path)],
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            errors.append(f"engine decodeSculptedGlb failed: {(proc.stderr or proc.stdout).strip()}")
        else:
            engine_decode = json.loads(proc.stdout.strip().splitlines()[-1])
    else:
        errors.append(f"Engine decoder missing at {decoder_ts}")

    # 2. Mesh nodes, triangle budget, revealZone & deformWithCrashGrid extras, UVs & normals
    total_tris = 0
    seen_zones: set[str] = set()
    zone_tris: dict[str, int] = {}
    mesh_node_count = 0
    found_steam_anchor = None
    found_rad_anchor = None

    for n in nodes:
        name = n.get("name", "<unnamed>")
        ex = n.get("extras", {})
        if isinstance(ex, dict):
            if "engineBaySteamAnchor" in ex and found_steam_anchor is None:
                found_steam_anchor = ex["engineBaySteamAnchor"]
            if "radiatorAnchor" in ex and found_rad_anchor is None:
                found_rad_anchor = ex["radiatorAnchor"]

        if "mesh" not in n:
            continue
        mesh_node_count += 1
        mesh = meshes[n["mesh"]]
        node_tris = 0
        for pi, p in enumerate(mesh["primitives"]):
            attrs = p.get("attributes", {})
            if "TEXCOORD_0" not in attrs:
                errors.append(f"Mesh '{name}' prim {pi} missing TEXCOORD_0 UVs")
            if "NORMAL" not in attrs:
                errors.append(f"Mesh '{name}' prim {pi} missing NORMAL")
            node_tris += accessors[p["indices"]]["count"] // 3
        total_tris += node_tris

        if not isinstance(ex, dict):
            errors.append(f"Mesh node '{name}' missing extras dict")
            continue
        rz = ex.get("revealZone")
        if rz not in REQUIRED_REVEAL_ZONES:
            errors.append(f"Mesh node '{name}' has invalid revealZone={rz!r}")
        else:
            seen_zones.add(rz)
            zone_tris[rz] = zone_tris.get(rz, 0) + node_tris
        if ex.get("deformWithCrashGrid") is not True:
            errors.append(f"Mesh node '{name}' missing deformWithCrashGrid=true (got {ex.get('deformWithCrashGrid')!r})")

    if total_tris < MIN_TRIANGLES or total_tris > MAX_TRIANGLES:
        errors.append(f"Total triangles {total_tris} outside allowed budget [{MIN_TRIANGLES}, {MAX_TRIANGLES}]")

    missing_zones = REQUIRED_REVEAL_ZONES - seen_zones
    if missing_zones:
        errors.append(f"Missing required revealZone(s): {sorted(missing_zones)}")

    def _valid_vec3(v: Any) -> bool:
        return isinstance(v, list) and len(v) == 3 and all(isinstance(x, (int, float)) and math.isfinite(x) for x in v)

    if not _valid_vec3(found_steam_anchor):
        errors.append(f"Missing or invalid engineBaySteamAnchor extra: {found_steam_anchor!r}")
    if not _valid_vec3(found_rad_anchor):
        errors.append(f"Missing or invalid radiatorAnchor extra: {found_rad_anchor!r}")
    if engine_decode and engine_decode.get("triangles") != total_tris:
        errors.append(
            f"engine decodeSculptedGlb decoded {engine_decode.get('triangles')} tris != GLB {total_tris}"
        )

    # 3. Verify committed manifest hashes, counts & anchors match built files
    manifest_ok = False
    if manifest_path is not None:
        if not manifest_path.exists():
            errors.append(f"Manifest file missing at {manifest_path}")
        else:
            mdata = json.loads(manifest_path.read_text(encoding="utf-8"))
            glb_sha = sha256_file(glb_path)
            car_sha = sha256_file(car_glb_path)
            m_out = mdata.get("output", {})
            m_ref = mdata.get("referenceCar", {})
            m_anc = mdata.get("anchors", {})
            m_errs: list[str] = []
            if m_out.get("sha256") != glb_sha:
                m_errs.append(f"output.sha256 mismatch: manifest={m_out.get('sha256')} actual={glb_sha}")
            if m_out.get("bytes") != glb_path.stat().st_size:
                m_errs.append(f"output.bytes mismatch: manifest={m_out.get('bytes')} actual={glb_path.stat().st_size}")
            if m_ref.get("sha256") != car_sha:
                m_errs.append(f"referenceCar.sha256 mismatch: manifest={m_ref.get('sha256')} actual={car_sha}")
            if m_out.get("stats", {}).get("totalTriangles") != total_tris:
                m_errs.append("output.stats.totalTriangles mismatch vs GLB")
            if m_anc.get("engineBaySteamAnchor") != found_steam_anchor:
                m_errs.append("anchors.engineBaySteamAnchor mismatch vs GLB")
            if m_anc.get("radiatorAnchor") != found_rad_anchor:
                m_errs.append("anchors.radiatorAnchor mismatch vs GLB")
            if m_errs:
                errors.extend(f"Manifest mismatch ({manifest_path.name}): {me}" for me in m_errs)
            else:
                manifest_ok = True

    summary = {
        "totalTriangles": total_tris,
        "meshNodes": mesh_node_count,
        "materials": len(doc.get("materials", [])),
        "images": len(doc.get("images", [])),
        "trianglesByRevealZone": {k: zone_tris[k] for k in sorted(zone_tris)},
        "engineBaySteamAnchor": found_steam_anchor,
        "radiatorAnchor": found_rad_anchor,
        "engineDecode": engine_decode,
        "manifestVerified": manifest_ok,
        "gltfValidation": val_issues,
    }
    return errors, summary


def make_bvh(obj: bpy.types.Object, xform: Matrix = Matrix.Identity(4)) -> BVHTree:
    m = xform @ obj.matrix_world
    verts = [m @ v.co for v in obj.data.vertices]
    polys = [p.vertices[:] for p in obj.data.polygons]
    return BVHTree.FromPolygons(verts, polys, all_triangles=True, epsilon=0.0)


def meshes_under(node: bpy.types.Object) -> list[bpy.types.Object]:
    return [o for o in [node, *node.children_recursive] if o.type == "MESH"]


def check_clearance_against_car(car_glb: Path, under_glb: Path) -> tuple[list[str], dict[str, Any]]:
    """Import intact car.glb + understructure.glb and assert 0 BVH overlaps & 0 exterior poke-through."""
    errors: list[str] = []
    bpy.ops.wm.read_factory_settings(use_empty=True)

    res1 = bpy.ops.import_scene.gltf(filepath=str(car_glb))
    if res1 != {"FINISHED"}:
        raise RuntimeError(f"Failed to import car GLB {car_glb}: {res1}")
    car_objs = set(bpy.data.objects)

    res2 = bpy.ops.import_scene.gltf(filepath=str(under_glb))
    if res2 != {"FINISHED"}:
        raise RuntimeError(f"Failed to import understructure GLB {under_glb}: {res2}")
    under_objs = [o for o in bpy.data.objects if o not in car_objs]
    bpy.context.view_layer.update()

    under_meshes = [o for o in under_objs if o.type == "MESH"]
    car_meshes = [o for o in car_objs if o.type == "MESH"]

    if not under_meshes:
        return ["No mesh objects found in understructure.glb"], {}

    # Categorize car meshes for clear diagnostics
    int_root = bpy.data.objects.get("Interior")
    ext_root = bpy.data.objects.get("Exterior")
    whl_root = bpy.data.objects.get("Wheels")
    int_set = set(meshes_under(int_root)) if int_root else set()
    ext_set = set(meshes_under(ext_root)) if ext_root else set()
    whl_set = set(meshes_under(whl_root)) if whl_root else set()

    def car_cat(o: bpy.types.Object) -> str:
        if o in int_set:
            return "interior"
        if o in whl_set:
            return "wheels"
        if o in ext_set:
            return "exterior"
        return "other"

    car_bvhs = {o.name: (car_cat(o), make_bvh(o)) for o in car_meshes}
    under_bvhs = {o.name: make_bvh(o) for o in under_meshes}

    # 1. Exact triangle-triangle BVH overlap check against EVERY intact car mesh (exterior + wheels + 263K cabin)
    overlaps: dict[str, dict[str, int]] = {}
    total_overlap_pairs = 0
    for uname, ubvh in under_bvhs.items():
        hits: dict[str, int] = {}
        for cname, (cat, cbvh) in car_bvhs.items():
            ov = ubvh.overlap(cbvh)
            if ov:
                hits[f"{cat}:{cname}"] = len(ov)
                total_overlap_pairs += len(ov)
        if hits:
            overlaps[uname] = hits
            errors.append(f"Understructure '{uname}' overlaps intact car meshes: {hits}")

    # 2. Door swing clearance: verify DoorJamb_L/R never overlap moving Door_FL/FR or Cabin.Door.L/R across 0..62 deg
    door_sweep_hits: dict[str, Any] = {}
    for side in ("L", "R"):
        jamb = bpy.data.objects.get(f"DoorJamb_{side}")
        ext_door = bpy.data.objects.get(f"Door_F{side}")
        cab_door = bpy.data.objects.get(f"Cabin.Door.{side}")
        if not (jamb and ext_door and cab_door):
            errors.append(
                f"Door swing clearance check missing required node(s) for side {side}: "
                f"DoorJamb_{side}={bool(jamb)}, Door_F{side}={bool(ext_door)}, Cabin.Door.{side}={bool(cab_door)}"
            )
            continue
        jbvh = under_bvhs[jamb.name]
        pivot = ext_door.matrix_world.translation.copy()
        rot_sgn = -1.0 if side == "L" else 1.0
        moving = meshes_under(ext_door) + meshes_under(cab_door)
        side_hits: dict[str, dict[str, int]] = {}
        for deg in DOOR_SWEEP_ANGLES:
            rot = (
                Matrix.Translation(pivot)
                @ Matrix.Rotation(math.radians(rot_sgn * deg), 4, "Z")
                @ Matrix.Translation(-pivot)
            )
            ang_hits: dict[str, int] = {}
            for mo in moving:
                ov = jbvh.overlap(make_bvh(mo, rot))
                if ov:
                    ang_hits[mo.name] = len(ov)
            if ang_hits:
                side_hits[str(deg)] = ang_hits
                errors.append(f"DoorJamb_{side} overlaps swinging door at {deg} deg: {ang_hits}")
        door_sweep_hits[f"DoorJamb_{side}"] = {"testedAngles": len(DOOR_SWEEP_ANGLES), "hits": side_hits}

    # 3. Exterior envelope / underbody / silhouette protrusion check
    # Compute global exterior bounds and check no understructure vertex protrudes outside car silhouette or below underbody
    all_ext_verts = np.vstack(
        [
            np.array([[c for c in (o.matrix_world @ v.co)] for v in o.data.vertices], dtype=np.float64)
            for o in ext_set
        ]
    )
    ext_min = all_ext_verts.min(axis=0)
    ext_max = all_ext_verts.max(axis=0)

    # Specifically check minimum Z of understructure stays safely above underbody pan (Z >= 0.195)
    under_bounds: dict[str, Any] = {}
    underbody_protrusions: list[str] = []
    for o in under_meshes:
        m = o.matrix_world
        pts = np.array([[c for c in (m @ v.co)] for v in o.data.vertices], dtype=np.float64)
        mn, mx = pts.min(axis=0), pts.max(axis=0)
        under_bounds[o.name] = {
            "minBl": [round(float(c), 4) for c in mn],
            "maxBl": [round(float(c), 4) for c in mx],
        }
        # Allow suspension lower ball joint / control arms down to Z=0.190 inside wheel well; everything else >= 0.210
        z_floor = 0.190 if o.name.startswith("Suspension_") else 0.210
        if mn[2] < z_floor:
            msg = f"Understructure '{o.name}' min Z={mn[2]:.4f} below underbody floor limit {z_floor:.3f}"
            underbody_protrusions.append(msg)
            errors.append(msg)
        if mn[0] < ext_min[0] + 0.05 or mx[0] > ext_max[0] - 0.05:
            errors.append(
                f"Understructure '{o.name}' X=[{mn[0]:.3f},{mx[0]:.3f}] too close to exterior X=[{ext_min[0]:.3f},{ext_max[0]:.3f}]"
            )
        if abs(mn[1]) > ext_max[1] - 0.02 or abs(mx[1]) > ext_max[1] - 0.02:
            errors.append(
                f"Understructure '{o.name}' Y=[{mn[1]:.3f},{mx[1]:.3f}] protrudes past exterior |Y|={ext_max[1]:.3f}"
            )

    # 4. Ray-occlusion check from exterior ring around intact car (ensures zero visible poke-through through grille/seams)
    # Build combined BVH for intact car and for understructure
    def build_combined_bvh(obj_list: list[bpy.types.Object]) -> BVHTree:
        verts_all: list[Vector] = []
        polys_all: list[tuple[int, int, int]] = []
        off = 0
        for o in obj_list:
            m = o.matrix_world
            vs = [m @ v.co for v in o.data.vertices]
            verts_all.extend(vs)
            for p in o.data.polygons:
                idx = p.vertices
                if len(idx) == 3:
                    polys_all.append((idx[0] + off, idx[1] + off, idx[2] + off))
                else:
                    for k in range(1, len(idx) - 1):
                        polys_all.append((idx[0] + off, idx[k] + off, idx[k + 1] + off))
            off += len(vs)
        return BVHTree.FromPolygons(verts_all, polys_all, all_triangles=True, epsilon=0.0)

    car_all_bvh = build_combined_bvh(car_meshes)
    under_all_bvh = build_combined_bvh(under_meshes)

    # Cast dense grid of rays from front/rear/sides/top/bottom toward car center: any ray hitting understructure
    # BEFORE hitting intact car (outside open wheel-well spoke gaps) is a poke-through!
    # We exclude wheel-spoke rays pointing directly into wheel hub apertures (since viewing brake/suspension
    # behind open wheel spokes is real & desirable; only protrusion outside intact panels/grille/underbody is bad).
    poke_rays: list[dict[str, Any]] = []
    # Front face rays (sweeping across front bumper, grille, hood)
    for y in np.linspace(-0.82, 0.82, 33):
        for z in np.linspace(0.22, 0.95, 25):
            orig = Vector((3.2, float(y), float(z)))
            direction = Vector((-1.0, 0.0, 0.0))
            u_hit = under_all_bvh.ray_cast(orig, direction)
            if u_hit[0] is None:
                continue
            c_hit = car_all_bvh.ray_cast(orig, direction)
            if c_hit[0] is None or u_hit[3] + 1e-4 < c_hit[3]:
                poke_rays.append(
                    {
                        "dir": "front",
                        "origin": [round(orig.x, 3), round(orig.y, 3), round(orig.z, 3)],
                        "underDist": round(float(u_hit[3]), 4),
                        "carDist": round(float(c_hit[3]), 4) if c_hit[0] is not None else None,
                    }
                )
    # Rear face rays (sweeping across rear bumper & tailgate)
    for y in np.linspace(-0.82, 0.82, 33):
        for z in np.linspace(0.22, 0.98, 25):
            orig = Vector((-3.2, float(y), float(z)))
            direction = Vector((1.0, 0.0, 0.0))
            u_hit = under_all_bvh.ray_cast(orig, direction)
            if u_hit[0] is None:
                continue
            c_hit = car_all_bvh.ray_cast(orig, direction)
            if c_hit[0] is None or u_hit[3] + 1e-4 < c_hit[3]:
                poke_rays.append(
                    {
                        "dir": "rear",
                        "origin": [round(orig.x, 3), round(orig.y, 3), round(orig.z, 3)],
                        "underDist": round(float(u_hit[3]), 4),
                        "carDist": round(float(c_hit[3]), 4) if c_hit[0] is not None else None,
                    }
                )
    # Top-down rays (sweeping across hood, roof, tailgate)
    for x in np.linspace(-2.45, 2.45, 45):
        for y in np.linspace(-0.82, 0.82, 25):
            orig = Vector((float(x), float(y), 2.2))
            direction = Vector((0.0, 0.0, -1.0))
            u_hit = under_all_bvh.ray_cast(orig, direction)
            if u_hit[0] is None:
                continue
            c_hit = car_all_bvh.ray_cast(orig, direction)
            if c_hit[0] is None or u_hit[3] + 1e-4 < c_hit[3]:
                poke_rays.append(
                    {
                        "dir": "top",
                        "origin": [round(orig.x, 3), round(orig.y, 3), round(orig.z, 3)],
                        "underDist": round(float(u_hit[3]), 4),
                        "carDist": round(float(c_hit[3]), 4) if c_hit[0] is not None else None,
                    }
                )
    # Side rays (+Y and -Y looking inward across body, doors, fenders & quarter panels, excluding open wheel-arch apertures)
    def _in_wheel_arch_side(xv: float, zv: float) -> bool:
        for hx in (1.554, -1.397):
            if math.hypot(xv - hx, zv - 0.3605) < 0.42:
                return True
        return False

    for sgn_side, side_label in ((1.0, "left"), (-1.0, "right")):
        for x in np.linspace(-2.35, 2.35, 47):
            for z in np.linspace(0.22, 1.32, 23):
                if _in_wheel_arch_side(float(x), float(z)):
                    continue
                orig = Vector((float(x), sgn_side * 2.2, float(z)))
                direction = Vector((0.0, -sgn_side, 0.0))
                u_hit = under_all_bvh.ray_cast(orig, direction)
                if u_hit[0] is None:
                    continue
                c_hit = car_all_bvh.ray_cast(orig, direction)
                if c_hit[0] is None or u_hit[3] + 1e-4 < c_hit[3]:
                    poke_rays.append(
                        {
                            "dir": side_label,
                            "origin": [round(orig.x, 3), round(orig.y, 3), round(orig.z, 3)],
                            "underDist": round(float(u_hit[3]), 4),
                            "carDist": round(float(c_hit[3]), 4) if c_hit[0] is not None else None,
                        }
                    )

    # Bottom-up rays (full-width underbody sweep |Y|<=0.85, excluding only the 4 open wheel-well footprints)
    def _in_wheel_well_bottom(xv: float, yv: float) -> bool:
        if abs(yv) < 0.57:
            return False
        return (1.14 <= xv <= 1.96) or (-1.80 <= xv <= -0.99)

    for x in np.linspace(-2.30, 2.30, 47):
        for y in np.linspace(-0.85, 0.85, 29):
            if _in_wheel_well_bottom(float(x), float(y)):
                continue
            orig = Vector((float(x), float(y), -0.5))
            direction = Vector((0.0, 0.0, 1.0))
            u_hit = under_all_bvh.ray_cast(orig, direction)
            if u_hit[0] is None:
                continue
            c_hit = car_all_bvh.ray_cast(orig, direction)
            if c_hit[0] is None or u_hit[3] + 1e-4 < c_hit[3]:
                poke_rays.append(
                    {
                        "dir": "bottom",
                        "origin": [round(orig.x, 3), round(orig.y, 3), round(orig.z, 3)],
                        "underDist": round(float(u_hit[3]), 4),
                        "carDist": round(float(c_hit[3]), 4) if c_hit[0] is not None else None,
                    }
                )

    if poke_rays:
        errors.append(f"Detected {len(poke_rays)} exterior ray poke-through hit(s) on intact car (first 5: {poke_rays[:5]})")

    report = {
        "testedCarMeshes": len(car_meshes),
        "testedUnderstructureMeshes": len(under_meshes),
        "totalBvhOverlapPairs": total_overlap_pairs,
        "overlapsByUnderstructureMesh": overlaps,
        "doorSwingClearance": door_sweep_hits,
        "underbodyProtrusions": underbody_protrusions,
        "exteriorPokeRayHits": len(poke_rays),
        "exteriorPokeRaySamples": poke_rays[:10],
        "understructureBoundsBl": under_bounds,
    }
    return errors, report


# ---------------------------------------------------------------------------
# Cycles GPU Verification Renders (4 required shots)
# ---------------------------------------------------------------------------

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
    scene.view_settings.exposure = -0.78

    world = bpy.data.worlds.new("StudioWorld")
    scene.world = world
    world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputWorld")
    bg = nt.nodes.new("ShaderNodeBackground")
    bg.inputs["Color"].default_value = (0.30, 0.32, 0.36, 1.0)
    bg.inputs["Strength"].default_value = 0.55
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
        lobj.visible_camera = False
        lobj.location = Vector(loc)
        direction = Vector(target) - Vector(loc)
        lobj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        return lobj

    add_area("SoftboxTop", (0.2, 0.0, 4.2), (0.2, 0.0, 0.6), 620.0, 5.5, 2.8)
    add_area("KeyFL", (3.8, 3.2, 2.3), (1.4, 0.2, 0.6), 380.0, 2.8, 1.8)
    add_area("KeyFR", (3.8, -3.2, 2.3), (1.4, -0.2, 0.6), 320.0, 2.8, 1.8)
    add_area("KeyRL", (-3.8, 3.2, 2.2), (-1.8, 0.2, 0.6), 360.0, 2.8, 1.8)
    add_area("KeyRR", (-3.8, -3.2, 2.2), (-1.8, -0.2, 0.6), 300.0, 2.8, 1.8)
    add_area("WheelKeyFL", (2.15, 2.35, 0.62), (1.554, 0.70, 0.37), 180.0, 1.4, 0.9)
    add_area("EngineBayOverhead", (1.65, 0.0, 2.45), (1.65, 0.0, 0.62), 180.0, 1.6, 1.2)
    add_area("RearBayFill", (-2.95, 0.95, 1.55), (-2.05, 0.0, 0.58), 160.0, 1.4, 1.0)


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


def render_verification_shots(
    car_glb: Path, under_glb: Path, render_dir: Path, samples: int = 48
) -> dict[str, Any]:
    """Render the 4 required full-size Cycles GPU verification PNGs."""
    render_dir.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if bpy.ops.import_scene.gltf(filepath=str(car_glb)) != {"FINISHED"}:
        raise RuntimeError(f"Failed to import {car_glb}")
    if bpy.ops.import_scene.gltf(filepath=str(under_glb)) != {"FINISHED"}:
        raise RuntimeError(f"Failed to import {under_glb}")
    bpy.context.view_layer.update()

    scene = bpy.context.scene
    _setup_cycles_studio(scene, samples=samples)
    objs = bpy.data.objects
    shots_meta: dict[str, Any] = {}

    # 1. intact-check.png — full intact car with understructure mounted (proves zero poke-through)
    out_intact = render_dir / "intact-check.png"
    dt = _render_view(scene, "CamIntact", (4.35, 2.75, 1.35), (0.35, 0.0, 0.58), 46.0, out_intact)
    shots_meta["intact-check.png"] = {"path": str(out_intact), "seconds": round(dt, 2), "hiddenNodes": []}
    print(f"[check] Rendered {out_intact.name} in {dt:.1f}s", flush=True)

    def _require_objs(names: list[str]) -> list[bpy.types.Object]:
        missing = [n for n in names if n not in objs]
        if missing:
            raise RuntimeError(f"Expected car node(s) missing for verification render: {missing}")
        return [objs[n] for n in names]

    # 2. hood-bumper-removed.png — hide hood, front bumper & grille
    front_hide_names = [
        "Paint_HOOD",
        "Trim_HOOD",
        "Paint_FRONT_BUMPER",
        "Trim_FRONT_BUMPER",
        "Grille_FRONT",
        "Light_marker_front_L",
        "Light_marker_front_R",
    ]
    hidden_front = _require_objs(front_hide_names)
    for o in hidden_front:
        _set_hide_recursive(o, True)
    bpy.context.view_layer.update()
    out_front = render_dir / "hood-bumper-removed.png"
    dt = _render_view(scene, "CamHoodBumperRemoved", (3.65, 2.05, 1.72), (1.72, 0.0, 0.58), 44.0, out_front)
    shots_meta["hood-bumper-removed.png"] = {
        "path": str(out_front),
        "seconds": round(dt, 2),
        "hiddenNodes": sorted(o.name for o in hidden_front),
    }
    print(f"[check] Rendered {out_front.name} in {dt:.1f}s", flush=True)
    for o in hidden_front:
        _set_hide_recursive(o, False)
    bpy.context.view_layer.update()

    # 3. rear-bumper-removed.png — hide rear bumper & tailgate
    rear_hide_names = [
        "Paint_REAR_BUMPER",
        "Trim_REAR_BUMPER",
        "Paint_TAILGATE",
        "Trim_TAILGATE",
        "Light_marker_rear_L",
        "Light_marker_rear_R",
        "Light_reflex_L",
        "Light_reflex_R",
    ]
    hidden_rear = _require_objs(rear_hide_names)
    for o in hidden_rear:
        _set_hide_recursive(o, True)
    bpy.context.view_layer.update()
    out_rear = render_dir / "rear-bumper-removed.png"
    dt = _render_view(scene, "CamRearBumperRemoved", (-3.85, 2.05, 1.55), (-1.98, 0.0, 0.58), 46.0, out_rear)
    shots_meta["rear-bumper-removed.png"] = {
        "path": str(out_rear),
        "seconds": round(dt, 2),
        "hiddenNodes": sorted(o.name for o in hidden_rear),
    }
    print(f"[check] Rendered {out_rear.name} in {dt:.1f}s", flush=True)
    for o in hidden_rear:
        _set_hide_recursive(o, False)
    bpy.context.view_layer.update()

    # 4. wheel-fl-removed.png — closeup with FL_Roll hidden (shows caliper, rotor, knuckle, arms, strut, tie rod)
    fl_roll = _require_objs(["FL_Roll"])[0]
    _set_hide_recursive(fl_roll, True)
    bpy.context.view_layer.update()
    out_wheel = render_dir / "wheel-fl-removed.png"
    dt = _render_view(scene, "CamWheelFLRemoved", (2.42, 1.66, 0.49), (1.54, 0.71, 0.37), 44.0, out_wheel)
    shots_meta["wheel-fl-removed.png"] = {
        "path": str(out_wheel),
        "seconds": round(dt, 2),
        "hiddenNodes": ["FL_Roll"],
    }
    print(f"[check] Rendered {out_wheel.name} in {dt:.1f}s", flush=True)
    _set_hide_recursive(fl_roll, False)
    bpy.context.view_layer.update()

    # 5. door-fl-removed.png — door-off jamb view (shows continuous sill beam, hinge-pillar U-channel & hinges, B-pillar & striker)
    hidden_door = _require_objs(["Door_FL", "Cabin.Door.L"])
    for o in hidden_door:
        _set_hide_recursive(o, True)
    bpy.context.view_layer.update()
    out_door = render_dir / "door-fl-removed.png"
    dt = _render_view(scene, "CamDoorFLRemoved", (-0.15, 2.85, 0.85), (0.28, 0.78, 0.54), 38.0, out_door)
    shots_meta["door-fl-removed.png"] = {
        "path": str(out_door),
        "seconds": round(dt, 2),
        "hiddenNodes": sorted(o.name for o in hidden_door),
    }
    print(f"[check] Rendered {out_door.name} in {dt:.1f}s", flush=True)
    for o in hidden_door:
        _set_hide_recursive(o, False)
    bpy.context.view_layer.update()

    return shots_meta


def parse_args() -> argparse.Namespace:
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    p = argparse.ArgumentParser(description="Verify Valor Duelist understructure GLB & render 4 GPU proof PNGs.")
    p.add_argument("--car-glb", type=Path, default=DEFAULT_CAR_GLB)
    p.add_argument("--understructure-glb", type=Path, default=DEFAULT_UNDERSTRUCTURE_GLB)
    p.add_argument("--render-dir", type=Path, default=DEFAULT_RENDER_DIR)
    p.add_argument("--report", type=Path, default=DEFAULT_REPORT)
    p.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    p.add_argument("--decoder-ts", type=Path, default=DEFAULT_DECODER_TS)
    p.add_argument("--validator-pkg", type=Path, default=DEFAULT_VALIDATOR_PKG)
    p.add_argument("--samples", type=int, default=48)
    p.add_argument("--no-render", action="store_true")
    return p.parse_args(argv)


def main() -> None:
    args = parse_args()
    car_path = args.car_glb.resolve()
    under_path = args.understructure_glb.resolve()
    print(f"[check] Verifying understructure GLB: {under_path} against {car_path}", flush=True)

    contract_errors, contract_summary = check_gltf_contract(
        under_path, car_path, args.validator_pkg, args.manifest, args.decoder_ts
    )
    clearance_errors, clearance_summary = check_clearance_against_car(car_path, under_path)
    all_errors = contract_errors + clearance_errors

    renders_meta: dict[str, Any] = {}
    if not args.no_render and not all_errors:
        print(f"[check] Rendering 5 Cycles GPU verification shots -> {args.render_dir}", flush=True)
        renders_meta = render_verification_shots(car_path, under_path, args.render_dir, samples=args.samples)

    report = {
        "carGlb": str(car_path),
        "understructureGlb": str(under_path),
        "passed": len(all_errors) == 0,
        "errorCount": len(all_errors),
        "errors": all_errors,
        "contract": contract_summary,
        "clearance": clearance_summary,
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
        f"[check] PASSED: {contract_summary['totalTriangles']:,} tris (budget {MIN_TRIANGLES:,}-{MAX_TRIANGLES:,}), "
        f"all 8 revealZones & anchors valid, gltf-validator 0 errors / 0 warnings, "
        f"engine decodeSculptedGlb ok ({contract_summary['engineDecode'].get('batches')} batches), "
        f"manifest sha256 verified={contract_summary['manifestVerified']}, "
        f"0 BVH overlaps across all {clearance_summary['testedCarMeshes']} intact car meshes "
        f"(exterior + wheels + 263K cabin), 0 door-swing overlaps across {len(DOOR_SWEEP_ANGLES)} angles, "
        f"0 exterior poke-through rays (front/rear/sides/top/full-width-bottom).",
        flush=True,
    )


if __name__ == "__main__":
    main()
