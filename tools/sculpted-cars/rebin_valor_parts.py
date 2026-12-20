#!/usr/bin/env python3
"""Reproducible Blender re-binning and door-trim clearance pipeline for Valor Duelist (#2164).

Run via heavy.mjs (never raw Blender outside heavy.mjs):
  node engine/heavy.mjs submit cpu --label valor-rebin -- \\
    blender -b --factory-startup --python-exit-code 1 \\
    -P tools/sculpted-cars/rebin_valor_parts.py

What this script does (strictly read-only on original source assets):
  1. Re-bins every sub-mesh in the unowned/mixed exterior batches
     (Seals_and_reveals, Ducts_and_trim, Brightwork, Underbody_and_valances,
     Fittings, Marques) into single-partId exterior nodes:
       - Hood scoop duct, heat extractors, scoop screen & hood shutline -> Trim_HOOD (partId=3)
       - Radiator grille (shadow box, webs, binding, bracket, bridge, crest, script)
         -> separable named node Grille_FRONT (partId=1, subpart='grille', separable=True)
       - Front bumper trim/splitter/intercooler/seams -> Trim_FRONT_BUMPER (partId=1)
       - Rear bumper diffuser/valance/sensors/seams -> Trim_REAR_BUMPER (partId=2)
       - Tailgate spoiler/shutline/camera/badges -> Trim_TAILGATE (partId=4)
       - Front/rear lamp trim & housings -> Trim_LAMPS_FRONT (12), Trim_LAMPS_REAR (13)
       - Front fender flare joints/plinths/badges -> Trim_FENDER_FL (14), Trim_FENDER_FR (15)
       - Remaining chassis seals/underbody/exhaust/wipers -> Trim_BODY (partId=0)
       - Door brightwork, handles, mirrors, moving seals verified under Door_FL (5) / Door_FR (6)
  2. Splits each corner's brake rotor (FL/FR/RL/RR | Rotor) out of *_Roll into a
     separate hub-mounted spinning node *_Rotor under Wheel_*, so detaching *_Roll
     leaves both the brake caliper (*_Fixed) and rotor (*_Rotor) on the suspension.
  3. Aligns Cabin.Door.L/R pivots to Door_FL/FR hinges and resolves the 0-20 deg
     (full 0-62 deg sweep) inner door trim vs cabin/body mesh intersections using
     Blender's BVHTree with smooth perimeter clearance adjustments.
  4. Exports a lossless, compacted glTF 2.0 binary to v2-rebinned/near/car.glb,
     validates with Khronos gltf-validator (0 errors, 0 warnings), saves an
     inspection .blend copy, and emits a lightweight sha256 JSON manifest.
"""

from __future__ import annotations

import argparse
import collections
import copy
import hashlib
import json
import math
import os
import struct
import subprocess
import sys
from pathlib import Path
from typing import Any

import bpy
import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_SOURCE_ROOT = Path("/home/pasha_knz/.cache/vw-astra-blender-valor-runtime")
DEFAULT_INPUT_GLB = DEFAULT_SOURCE_ROOT / "near" / "car.glb"
DEFAULT_OUTPUT_ROOT = DEFAULT_SOURCE_ROOT / "v2-rebinned"
DEFAULT_OUTPUT_GLB = DEFAULT_OUTPUT_ROOT / "near" / "car.glb"
DEFAULT_OUTPUT_BLEND = DEFAULT_OUTPUT_ROOT / "valor_v2.blend"
DEFAULT_MANIFEST = REPO_ROOT / "tools" / "sculpted-cars" / "valor-rebin-manifest.json"
DEFAULT_VALIDATOR_PKG = Path(
    "/home/pasha_knz/.cache/vw-astra-blender-valor/runs/persistent/wheels/validation/node_modules/gltf-validator"
)

UNOWNED_EXTERIOR_NODES = {
    "Seals_and_reveals",
    "Underbody_and_valances",
    "Ducts_and_trim",
    "Brightwork",
    "Fittings",
    "Marques",
}

GRILLE_SOURCES = {
    "Radiator grille shadow box",
    "Radiator grille staggered webs",
    "Radiator grille binding & returns",
    "Crest grille bracket",
    "Grille script bridge",
    "Valor crest grille",
    "DUELIST grille script",
}

SOURCE_PART_OVERRIDES = {
    "Hood shutline": 3,
    "Front flare plinths LH": 14,
    "Front flare plinths RH": 15,
}

PART_ID_NAMES = {
    0: "BODY",
    1: "FRONT_BUMPER",
    2: "REAR_BUMPER",
    3: "HOOD",
    4: "TAILGATE",
    5: "DOOR_FL",
    6: "DOOR_FR",
    11: "GLASS_FIXED",
    12: "LAMPS_FRONT",
    13: "LAMPS_REAR",
    14: "FENDER_FL",
    15: "FENDER_FR",
}

COMPONENT_DTYPE = {
    5120: np.dtype("<i1"),
    5121: np.dtype("<u1"),
    5122: np.dtype("<i2"),
    5123: np.dtype("<u2"),
    5125: np.dtype("<u4"),
    5126: np.dtype("<f4"),
}
TYPE_COMPONENTS = {
    "SCALAR": 1,
    "VEC2": 2,
    "VEC3": 3,
    "VEC4": 4,
    "MAT2": 4,
    "MAT3": 9,
    "MAT4": 16,
}

DENSE_SWEEP_ANGLES = [0, 1, 2, 3, 4, 5, 7, 10, 12, 15, 18, 20, 25, 30, 45, 62]
CHECK_SWEEP_ANGLES = [0, 5, 10, 15, 20, 25, 45, 62]


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


class GLBDocument:
    """Lossless glTF 2.0 binary editor preserving materials, extensions, sparse morphs, and instances."""

    def __init__(self, path: Path) -> None:
        raw = path.read_bytes()
        magic, version, total_len = struct.unpack_from("<4sII", raw, 0)
        if magic != b"glTF" or version != 2 or total_len != len(raw):
            raise ValueError(f"Invalid GLB header in {path}")
        json_len, json_type = struct.unpack_from("<II", raw, 12)
        if json_type != 0x4E4F534A:
            raise ValueError("Missing JSON chunk")
        self.doc: dict[str, Any] = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
        bin_off = 20 + json_len
        bin_len, bin_type = struct.unpack_from("<II", raw, bin_off)
        if bin_type != 0x004E4942:
            raise ValueError("Missing BIN chunk")
        self.bin = bytearray(raw[bin_off + 8 : bin_off + 8 + bin_len])
        self.source_sha256 = sha256_bytes(raw)
        self.source_bytes = len(raw)

    def read_accessor(self, acc_idx: int) -> np.ndarray:
        acc = self.doc["accessors"][acc_idx]
        if "sparse" in acc and "bufferView" not in acc:
            raise ValueError(f"Cannot directly read sparse-only accessor {acc_idx}")
        bv = self.doc["bufferViews"][acc["bufferView"]]
        offset = bv.get("byteOffset", 0) + acc.get("byteOffset", 0)
        dtype = COMPONENT_DTYPE[acc["componentType"]]
        comps = TYPE_COMPONENTS[acc["type"]]
        count = acc["count"]
        stride = bv.get("byteStride")
        if stride and stride != dtype.itemsize * comps:
            out = np.empty((count, comps), dtype=dtype)
            item_bytes = dtype.itemsize * comps
            for i in range(count):
                s = offset + i * stride
                out[i] = np.frombuffer(self.bin, dtype=dtype, count=comps, offset=s)
            return out.reshape(count) if comps == 1 else out
        arr = np.frombuffer(self.bin, dtype=dtype, count=count * comps, offset=offset).copy()
        return arr.reshape(count, comps) if comps > 1 else arr

    def append_buffer_view(self, data: bytes, target: int | None = None) -> int:
        pad = (-len(self.bin)) % 4
        if pad:
            self.bin.extend(b"\x00" * pad)
        bv_idx = len(self.doc["bufferViews"])
        bv: dict[str, Any] = {
            "buffer": 0,
            "byteOffset": len(self.bin),
            "byteLength": len(data),
        }
        if target is not None:
            bv["target"] = target
        self.doc["bufferViews"].append(bv)
        self.bin.extend(data)
        return bv_idx

    def append_accessor(
        self,
        arr: np.ndarray,
        *,
        component_type: int,
        acc_type: str,
        target: int | None = None,
        normalized: bool = False,
        include_minmax: bool = False,
    ) -> int:
        dtype = COMPONENT_DTYPE[component_type]
        contig = np.ascontiguousarray(arr, dtype=dtype)
        bv_idx = self.append_buffer_view(contig.tobytes(), target=target)
        acc: dict[str, Any] = {
            "bufferView": bv_idx,
            "componentType": component_type,
            "count": int(contig.shape[0]),
            "type": acc_type,
        }
        if normalized:
            acc["normalized"] = True
        if include_minmax:
            acc["min"] = [float(x) for x in contig.min(axis=0).tolist()]
            acc["max"] = [float(x) for x in contig.max(axis=0).tolist()]
        acc_idx = len(self.doc["accessors"])
        self.doc["accessors"].append(acc)
        return acc_idx

    def find_node(self, name: str) -> int:
        for i, n in enumerate(self.doc["nodes"]):
            if n.get("name") == name:
                return i
        raise KeyError(f"Node not found: {name}")

    def compact_and_serialize(self) -> bytes:
        """Drop unreferenced meshes, accessors, and bufferViews and pack a clean 4-byte-aligned GLB."""
        doc = self.doc
        scene_roots = doc["scenes"][doc.get("scene", 0)]["nodes"]

        # 1. Reachable nodes
        used_nodes: list[int] = []
        seen_nodes: set[int] = set()

        def walk_nodes(ni: int) -> None:
            if ni in seen_nodes:
                return
            seen_nodes.add(ni)
            used_nodes.append(ni)
            for c in doc["nodes"][ni].get("children", []):
                walk_nodes(c)

        for r in scene_roots:
            walk_nodes(r)

        node_remap = {old: new for new, old in enumerate(used_nodes)}
        new_nodes = []
        for old in used_nodes:
            n = copy.deepcopy(doc["nodes"][old])
            if "children" in n:
                n["children"] = [node_remap[c] for c in n["children"] if c in node_remap]
                if not n["children"]:
                    del n["children"]
            new_nodes.append(n)
        doc["nodes"] = new_nodes
        doc["scenes"][doc.get("scene", 0)]["nodes"] = [node_remap[r] for r in scene_roots]

        # 2. Reachable meshes
        used_meshes: list[int] = []
        seen_meshes: set[int] = set()
        for n in doc["nodes"]:
            mi = n.get("mesh")
            if mi is not None and mi not in seen_meshes:
                seen_meshes.add(mi)
                used_meshes.append(mi)
        mesh_remap = {old: new for new, old in enumerate(used_meshes)}
        doc["meshes"] = [doc["meshes"][old] for old in used_meshes]
        for n in doc["nodes"]:
            if "mesh" in n:
                n["mesh"] = mesh_remap[n["mesh"]]

        # 3. Reachable accessors
        used_accs: list[int] = []
        seen_accs: set[int] = set()

        def mark_acc(ai: int | None) -> None:
            if ai is not None and ai not in seen_accs:
                seen_accs.add(ai)
                used_accs.append(ai)

        for mesh in doc["meshes"]:
            for p in mesh["primitives"]:
                for ai in p["attributes"].values():
                    mark_acc(ai)
                mark_acc(p.get("indices"))
                for tgt in p.get("targets", []):
                    for ai in tgt.values():
                        mark_acc(ai)

        acc_remap = {old: new for new, old in enumerate(used_accs)}
        doc["accessors"] = [doc["accessors"][old] for old in used_accs]
        for mesh in doc["meshes"]:
            for p in mesh["primitives"]:
                p["attributes"] = {k: acc_remap[v] for k, v in p["attributes"].items()}
                if "indices" in p:
                    p["indices"] = acc_remap[p["indices"]]
                for tgt in p.get("targets", []):
                    for k in list(tgt.keys()):
                        tgt[k] = acc_remap[tgt[k]]

        # 4. Reachable bufferViews (from accessors, sparse accessors, and images)
        used_bvs: list[int] = []
        seen_bvs: set[int] = set()

        def mark_bv(bi: int | None) -> None:
            if bi is not None and bi not in seen_bvs:
                seen_bvs.add(bi)
                used_bvs.append(bi)

        for acc in doc["accessors"]:
            mark_bv(acc.get("bufferView"))
            if "sparse" in acc:
                mark_bv(acc["sparse"]["indices"]["bufferView"])
                mark_bv(acc["sparse"]["values"]["bufferView"])
        for img in doc.get("images", []):
            mark_bv(img.get("bufferView"))

        new_bin = bytearray()
        new_bvs: list[dict[str, Any]] = []
        bv_remap: dict[int, int] = {}
        for old_bi in used_bvs:
            bv = copy.deepcopy(doc["bufferViews"][old_bi])
            old_off = bv.get("byteOffset", 0)
            blen = bv["byteLength"]
            pad = (-len(new_bin)) % 4
            if pad:
                new_bin.extend(b"\x00" * pad)
            bv["buffer"] = 0
            bv["byteOffset"] = len(new_bin)
            new_bin.extend(self.bin[old_off : old_off + blen])
            bv_remap[old_bi] = len(new_bvs)
            new_bvs.append(bv)

        pad = (-len(new_bin)) % 4
        if pad:
            new_bin.extend(b"\x00" * pad)

        doc["bufferViews"] = new_bvs
        for acc in doc["accessors"]:
            if "bufferView" in acc:
                acc["bufferView"] = bv_remap[acc["bufferView"]]
            if "sparse" in acc:
                acc["sparse"]["indices"]["bufferView"] = bv_remap[acc["sparse"]["indices"]["bufferView"]]
                acc["sparse"]["values"]["bufferView"] = bv_remap[acc["sparse"]["values"]["bufferView"]]
        for img in doc.get("images", []):
            if "bufferView" in img:
                img["bufferView"] = bv_remap[img["bufferView"]]

        doc["buffers"] = [{"byteLength": len(new_bin)}]
        doc["asset"]["generator"] = "Valor Duelist | v2-rebinned (Blender 4.2 LTS)"

        js = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        js_pad = (-len(js)) % 4
        if js_pad:
            js += b" " * js_pad
        total_len = 12 + 8 + len(js) + 8 + len(new_bin)
        header = struct.pack("<4sIIII", b"glTF", 2, total_len, len(js), 0x4E4F534A)
        bin_hdr = struct.pack("<II", len(new_bin), 0x004E4942)
        return header + js + bin_hdr + bytes(new_bin)


def gltf_to_blender(pts: np.ndarray) -> np.ndarray:
    """Convert glTF Y-up (X, Y, Z) -> Blender Z-up (X, -Z, Y)."""
    out = np.empty_like(pts)
    out[:, 0] = pts[:, 0]
    out[:, 1] = -pts[:, 2]
    out[:, 2] = pts[:, 1]
    return out


def blender_to_gltf(pts: np.ndarray) -> np.ndarray:
    """Convert Blender Z-up (X, Y, Z) -> glTF Y-up (X, Z, -Y)."""
    out = np.empty_like(pts)
    out[:, 0] = pts[:, 0]
    out[:, 1] = pts[:, 2]
    out[:, 2] = -pts[:, 1]
    return out


def split_shutline_islands(
    pos: np.ndarray,
    nrm: np.ndarray,
    uv: np.ndarray | None,
    tris: np.ndarray,
    base_range: dict[str, Any],
) -> list[tuple[int, dict[str, Any], np.ndarray, np.ndarray, np.ndarray | None, np.ndarray]]:
    """Split Shutlines LH/RH disconnected islands by longitudinal X zone so bumper seams stay with bumpers."""
    adj: dict[int, list[int]] = collections.defaultdict(list)
    for a, b, c in tris:
        ia, ib, ic = int(a), int(b), int(c)
        adj[ia].extend((ib, ic))
        adj[ib].extend((ia, ic))
        adj[ic].extend((ia, ib))

    vert_comp: dict[int, int] = {}
    cid = 0
    for v in adj:
        if v in vert_comp:
            continue
        stack = [v]
        vert_comp[v] = cid
        while stack:
            u = stack.pop()
            for w in adj[u]:
                if w not in vert_comp:
                    vert_comp[w] = cid
                    stack.append(w)
        cid += 1

    tri_cids = np.array([vert_comp[int(t[0])] for t in tris], dtype=np.int32)
    out = []
    for c in range(cid):
        sub_tris = tris[tri_cids == c]
        uniq, inv = np.unique(sub_tris.ravel(), return_inverse=True)
        sub_pos = pos[uniq]
        sub_nrm = nrm[uniq]
        sub_uv = uv[uniq] if uv is not None else None
        remapped = inv.reshape(-1, 3).astype(np.uint32)
        mean_x = float(sub_pos[:, 0].mean())
        if mean_x < -1.5:
            pid, comp_tag = 2, "rear_bumper_seam"
        elif mean_x > 1.5:
            pid, comp_tag = 1, "front_bumper_seam"
        else:
            pid, comp_tag = 0, "body_jamb"
        r = dict(base_range)
        r["partId"] = pid
        r["component"] = comp_tag
        out.append((pid, r, sub_pos, sub_nrm, sub_uv, remapped))
    return out


def rebin_exterior_parts(glb: GLBDocument) -> dict[str, Any]:
    """Re-assign all sub-meshes in mixed exterior batches into single-partId nodes + separable Grille_FRONT."""
    doc = glb.doc
    ext_idx = glb.find_node("Exterior")
    ext_node = doc["nodes"][ext_idx]

    # Bucket key: (target_node_name, part_id, extra_dict_json) -> {material_idx: [entries]}
    buckets: dict[str, dict[int, list[dict[str, Any]]]] = collections.defaultdict(
        lambda: collections.defaultdict(list)
    )
    bucket_meta: dict[str, dict[str, Any]] = {}
    reassigned_sources: list[dict[str, Any]] = []

    old_children = list(ext_node.get("children", []))
    kept_children: list[int] = []
    original_unowned_tris = 0

    for ci in old_children:
        node = doc["nodes"][ci]
        name = node.get("name", "")
        if name not in UNOWNED_EXTERIOR_NODES:
            kept_children.append(ci)
            continue

        mesh = doc["meshes"][node["mesh"]]
        for prim in mesh["primitives"]:
            mat_idx = prim["material"]
            pos = glb.read_accessor(prim["attributes"]["POSITION"])
            nrm = glb.read_accessor(prim["attributes"]["NORMAL"])
            uv = glb.read_accessor(prim["attributes"]["TEXCOORD_0"]) if "TEXCOORD_0" in prim["attributes"] else None
            indices = glb.read_accessor(prim["indices"])
            ranges = prim.get("extras", {}).get("ranges", [])
            if not ranges:
                raise RuntimeError(f"Missing extras.ranges on mixed exterior node {name}")

            for r in ranges:
                first_i = int(r["firstIndex"])
                count_i = int(r["indexCount"])
                sub_tris = indices[first_i : first_i + count_i].reshape(-1, 3)
                tri_count = len(sub_tris)
                original_unowned_tris += tri_count
                src = r["source"]
                orig_pid = int(r["partId"])

                if src in ("Shutlines LH", "Shutlines RH"):
                    pieces = split_shutline_islands(pos, nrm, uv, sub_tris, r)
                else:
                    uniq, inv = np.unique(sub_tris.ravel(), return_inverse=True)
                    sub_pos = pos[uniq]
                    sub_nrm = nrm[uniq]
                    sub_uv = uv[uniq] if uv is not None else None
                    remapped = inv.reshape(-1, 3).astype(np.uint32)
                    pid = SOURCE_PART_OVERRIDES.get(src, orig_pid)
                    r_copy = dict(r)
                    r_copy["partId"] = pid
                    pieces = [(pid, r_copy, sub_pos, sub_nrm, sub_uv, remapped)]

                for pid, r_out, sp, sn, su, st in pieces:
                    if pid not in PART_ID_NAMES:
                        raise ValueError(f"Unknown partId {pid} for {src}")
                    if src in GRILLE_SOURCES:
                        target_name = "Grille_FRONT"
                        pid = 1
                        r_out["partId"] = 1
                        parent_name = "Exterior"
                        extras = {"partId": 1, "subpart": "grille", "separable": True}
                    elif pid == 5:
                        target_name = "Trim_DOOR_FL"
                        parent_name = "Datum_FL"
                        extras = {"partId": 5, "animationGroup": "FL"}
                    elif pid == 6:
                        target_name = "Trim_DOOR_FR"
                        parent_name = "Datum_FR"
                        extras = {"partId": 6, "animationGroup": "FR"}
                    else:
                        target_name = f"Trim_{PART_ID_NAMES[pid]}"
                        parent_name = "Exterior"
                        extras = {"partId": pid}

                    bucket_meta[target_name] = {"parent": parent_name, "extras": extras}
                    buckets[target_name][mat_idx].append(
                        {
                            "range": r_out,
                            "pos": sp,
                            "nrm": sn,
                            "uv": su,
                            "tris": st,
                        }
                    )
                    reassigned_sources.append(
                        {
                            "fromNode": name,
                            "toNode": target_name,
                            "source": src,
                            "component": r_out.get("component", ""),
                            "origPartId": orig_pid,
                            "partId": pid,
                            "triangles": int(len(st)),
                        }
                    )

    # Remove old unowned nodes from Exterior children
    ext_node["children"] = kept_children

    # Emit new single-partId nodes in deterministic order
    new_node_summary: dict[str, dict[str, Any]] = {}
    rebinned_tris = 0

    for target_name in sorted(buckets.keys()):
        meta = bucket_meta[target_name]
        mat_map = buckets[target_name]
        primitives = []
        node_tris = 0

        for mat_idx in sorted(mat_map.keys()):
            entries = mat_map[mat_idx]
            # Sort deterministically by sourcePrimitive, source, component
            entries.sort(
                key=lambda e: (
                    int(e["range"].get("sourcePrimitive", 0)),
                    str(e["range"].get("source", "")),
                    str(e["range"].get("component", "")),
                )
            )

            # Chunk at <= 65535 vertices to keep uint16 indices
            chunks: list[list[dict[str, Any]]] = []
            cur: list[dict[str, Any]] = []
            vc = 0
            for e in entries:
                n_v = len(e["pos"])
                if cur and vc + n_v > 65535:
                    chunks.append(cur)
                    cur = []
                    vc = 0
                cur.append(e)
                vc += n_v
            if cur:
                chunks.append(cur)

            for chunk in chunks:
                xs, ns, us, fs = [], [], [], []
                out_ranges = []
                v_off = 0
                i_off = 0
                has_uv = any(e["uv"] is not None for e in chunk)
                if has_uv and not all(e["uv"] is not None for e in chunk):
                    raise RuntimeError(f"Mixed UV presence in {target_name} mat={mat_idx}")

                for e in chunk:
                    p_arr = e["pos"].astype(np.float32)
                    n_arr = e["nrm"].astype(np.float32)
                    # Guarantee unit normals
                    n_len = np.linalg.norm(n_arr, axis=1, keepdims=True)
                    n_arr = n_arr / np.maximum(n_len, 1e-9)
                    f_arr = (e["tris"] + v_off).astype(np.uint16)

                    xs.append(p_arr)
                    ns.append(n_arr)
                    if has_uv:
                        us.append(e["uv"].astype(np.float32))
                    fs.append(f_arr)

                    r_new = dict(e["range"])
                    r_new["firstIndex"] = int(i_off)
                    r_new["indexCount"] = int(f_arr.size)
                    r_new["firstVertex"] = int(v_off)
                    r_new["vertexCount"] = int(len(p_arr))
                    out_ranges.append(r_new)

                    v_off += len(p_arr)
                    i_off += f_arr.size
                    node_tris += len(f_arr)
                    rebinned_tris += len(f_arr)

                pos_all = np.vstack(xs)
                nrm_all = np.vstack(ns)
                idx_all = np.vstack(fs).reshape(-1)
                attrs = {
                    "POSITION": glb.append_accessor(
                        pos_all, component_type=5126, acc_type="VEC3", target=34962, include_minmax=True
                    ),
                    "NORMAL": glb.append_accessor(
                        nrm_all, component_type=5126, acc_type="VEC3", target=34962
                    ),
                }
                if has_uv:
                    uv_all = np.vstack(us)
                    attrs["TEXCOORD_0"] = glb.append_accessor(
                        uv_all, component_type=5126, acc_type="VEC2", target=34962
                    )
                idx_acc = glb.append_accessor(idx_all, component_type=5123, acc_type="SCALAR", target=34963)
                primitives.append(
                    {
                        "attributes": attrs,
                        "indices": idx_acc,
                        "material": mat_idx,
                        "extras": {"ranges": out_ranges},
                    }
                )

        mesh_idx = len(doc["meshes"])
        doc["meshes"].append({"name": target_name, "primitives": primitives})
        node_idx = len(doc["nodes"])
        doc["nodes"].append(
            {
                "name": target_name,
                "mesh": mesh_idx,
                "extras": dict(meta["extras"]),
            }
        )
        parent_idx = glb.find_node(meta["parent"])
        doc["nodes"][parent_idx].setdefault("children", []).append(node_idx)
        new_node_summary[target_name] = {
            "partId": meta["extras"]["partId"],
            "parent": meta["parent"],
            "primitives": len(primitives),
            "triangles": node_tris,
            "extras": dict(meta["extras"]),
        }

    if rebinned_tris != original_unowned_tris:
        raise RuntimeError(
            f"Triangle count mismatch during exterior re-binning: {rebinned_tris} != {original_unowned_tris}"
        )

    return {
        "removedMixedNodes": sorted(UNOWNED_EXTERIOR_NODES),
        "rebinnedTriangles": rebinned_tris,
        "newNodes": new_node_summary,
        "reassignedOverrides": [
            x for x in reassigned_sources if x["origPartId"] != x["partId"] or x["toNode"] == "Grille_FRONT"
        ],
    }


def split_wheel_rotors(glb: GLBDocument) -> dict[str, Any]:
    """Move FL/FR/RL/RR | Rotor out of *_Roll into hub-mounted *_Rotor nodes under Wheel_*."""
    doc = glb.doc
    report: dict[str, Any] = {}

    for corner in ("FL", "FR", "RL", "RR"):
        wheel_idx = glb.find_node(f"Wheel_{corner}")
        roll_idx = glb.find_node(f"{corner}_Roll")
        fixed_idx = glb.find_node(f"{corner}_Fixed")
        wheel_node = doc["nodes"][wheel_idx]
        roll_node = doc["nodes"][roll_idx]
        fixed_node = doc["nodes"][fixed_idx]

        roll_children = list(roll_node.get("children", []))
        rotor_children = []
        kept_roll_children = []
        for ci in roll_children:
            cn = doc["nodes"][ci]
            if cn.get("extras", {}).get("role") == "rotor" or cn.get("name") == f"{corner} | Rotor":
                rotor_children.append(ci)
            else:
                kept_roll_children.append(ci)

        if len(rotor_children) != 1:
            raise RuntimeError(f"Expected exactly 1 rotor child under {corner}_Roll, found {len(rotor_children)}")

        rotor_child_idx = rotor_children[0]
        rotor_child = doc["nodes"][rotor_child_idx]
        rotor_child.setdefault("extras", {})["detachableWithWheel"] = False

        roll_node["children"] = kept_roll_children
        roll_extras = roll_node.setdefault("extras", {})
        roll_extras["part_group"] = "Wheel and tire"
        roll_extras["detachableWithWheel"] = True

        fixed_node.setdefault("extras", {})["detachableWithWheel"] = False

        # Create <corner>_Rotor sibling under Wheel_<corner> preserving spin axis metadata
        rotor_hub_extras = {
            "local_axis": roll_extras.get("local_axis", "Y"),
            "local_spin_for_forward_motion": roll_extras.get("local_spin_for_forward_motion", 1),
            "glTF_axis": roll_extras.get("glTF_axis", "-Z"),
            "glTF_spin_about_plus_Z": roll_extras.get("glTF_spin_about_plus_Z", -1),
            "role": "rotor_hub",
            "part_group": "Rotor",
            "spins": True,
            "detachableWithWheel": False,
        }
        rotor_hub_idx = len(doc["nodes"])
        doc["nodes"].append(
            {
                "name": f"{corner}_Rotor",
                "children": [rotor_child_idx],
                "extras": rotor_hub_extras,
            }
        )
        wheel_node.setdefault("children", []).append(rotor_hub_idx)

        report[corner] = {
            "rollChildren": [doc["nodes"][c]["name"] for c in kept_roll_children],
            "rotorNode": f"{corner}_Rotor",
            "rotorChildren": [doc["nodes"][c]["name"] for c in [rotor_child_idx]],
            "fixedChildren": [doc["nodes"][c]["name"] for c in fixed_node.get("children", [])],
        }

    return report


def _rot_z(pts: np.ndarray, pivot: np.ndarray, deg: float) -> np.ndarray:
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    dx = pts[:, 0] - pivot[0]
    dy = pts[:, 1] - pivot[1]
    out = pts.copy()
    out[:, 0] = pivot[0] + dx * c - dy * s
    out[:, 1] = pivot[1] + dx * s + dy * c
    return out


def _collect_node_world_geometry(
    glb: GLBDocument,
    node_idx: int,
    parent_pos: np.ndarray,
    parent_signs: np.ndarray,
    skip_names: set[str],
    out_verts: list[np.ndarray],
    out_tris: list[np.ndarray],
    v_offset: list[int],
) -> None:
    node = glb.doc["nodes"][node_idx]
    name = node.get("name", "")
    if name in skip_names:
        return
    t = np.array(node.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
    pos = parent_pos + t * parent_signs
    signs = parent_signs.copy()
    if "rotation" in node:
        q = node["rotation"]
        # Exact axis-aligned 180-deg rotations used by Valor (same invariant as valor-decode.ts)
        signs = np.array([signs[i] * (1.0 if (q[3] or q[i]) else -1.0) for i in range(3)], dtype=np.float64)

    if "mesh" in node:
        mesh = glb.doc["meshes"][node["mesh"]]
        for prim in mesh["primitives"]:
            p_local = glb.read_accessor(prim["attributes"]["POSITION"]).astype(np.float64)
            p_gltf = p_local * signs[None, :] + pos[None, :]
            p_bl = gltf_to_blender(p_gltf)
            idx = glb.read_accessor(prim["indices"]).reshape(-1, 3).astype(np.int64)
            out_verts.append(p_bl)
            out_tris.append(idx + v_offset[0])
            v_offset[0] += len(p_bl)

    for ci in node.get("children", []):
        _collect_node_world_geometry(glb, ci, pos, signs, skip_names, out_verts, out_tris, v_offset)


def _recompute_moved_normals_and_tangents(
    pos_gltf: np.ndarray,
    nrm_gltf: np.ndarray,
    tan_gltf: np.ndarray | None,
    tris: np.ndarray,
    moved_mask: np.ndarray,
) -> tuple[np.ndarray, np.ndarray | None]:
    """Recompute smooth area-weighted normals only on vertices touched by moved triangles, keeping hemisphere."""
    new_nrm = nrm_gltf.astype(np.float64).copy()
    tri_moved = moved_mask[tris].any(axis=1)
    if tri_moved.any():
        affected_verts = np.unique(tris[tri_moved].ravel())
        v0 = pos_gltf[tris[:, 0]]
        v1 = pos_gltf[tris[:, 1]]
        v2 = pos_gltf[tris[:, 2]]
        fn = np.cross(v1 - v0, v2 - v0)  # area-weighted face normal

        accum = np.zeros_like(new_nrm)
        np.add.at(accum, tris[:, 0], fn)
        np.add.at(accum, tris[:, 1], fn)
        np.add.at(accum, tris[:, 2], fn)

        for vi in affected_verts:
            cand = accum[vi]
            length = float(np.linalg.norm(cand))
            if length > 1e-12:
                cand /= length
                # Preserve original shading hemisphere on thin/single-sided trim strips
                if float(np.dot(cand, new_nrm[vi])) < 0.15:
                    cand = new_nrm[vi]
                    cand /= max(float(np.linalg.norm(cand)), 1e-9)
                new_nrm[vi] = cand

    # Guarantee strict unit length
    lens = np.linalg.norm(new_nrm, axis=1, keepdims=True)
    new_nrm = (new_nrm / np.maximum(lens, 1e-9)).astype(np.float32)

    new_tan = None
    if tan_gltf is not None:
        t_arr = tan_gltf.astype(np.float64).copy()
        n64 = new_nrm.astype(np.float64)
        # Gram-Schmidt orthogonalize tangent.xyz against normal, keeping handedness sign w in {-1, +1}
        txyz = t_arr[:, :3]
        proj = np.sum(txyz * n64, axis=1, keepdims=True) * n64
        txyz = txyz - proj
        tlen = np.linalg.norm(txyz, axis=1, keepdims=True)
        # Fallback orthogonal tangent if degenerate
        bad = (tlen[:, 0] < 1e-6)
        if bad.any():
            ref = np.where(np.abs(n64[bad, 0:1]) < 0.9, np.array([[1.0, 0.0, 0.0]]), np.array([[0.0, 1.0, 0.0]]))
            fb = np.cross(n64[bad], ref)
            fb /= np.maximum(np.linalg.norm(fb, axis=1, keepdims=True), 1e-9)
            txyz[bad] = fb
            tlen[bad] = 1.0
        t_arr[:, :3] = txyz / tlen
        t_arr[:, 3] = np.where(t_arr[:, 3] >= 0.0, 1.0, -1.0)
        new_tan = t_arr.astype(np.float32)

    return new_nrm, new_tan


def _write_back_mesh_primitives(
    glb: GLBDocument,
    mesh_idx: int,
    prim_records: list[dict[str, Any]],
) -> None:
    """Replace modified POSITION/NORMAL/TANGENT accessors cleanly with exact min/max bounds."""
    mesh = glb.doc["meshes"][mesh_idx]
    for rec in prim_records:
        prim = mesh["primitives"][rec["prim_idx"]]
        pos32 = rec["pos_gltf"].astype(np.float32)
        nrm32, tan32 = _recompute_moved_normals_and_tangents(
            pos32, rec["nrm_gltf"], rec["tan_gltf"], rec["tris"], rec["moved_mask"]
        )
        prim["attributes"]["POSITION"] = glb.append_accessor(
            pos32, component_type=5126, acc_type="VEC3", target=34962, include_minmax=True
        )
        prim["attributes"]["NORMAL"] = glb.append_accessor(
            nrm32, component_type=5126, acc_type="VEC3", target=34962
        )
        if tan32 is not None:
            prim["attributes"]["TANGENT"] = glb.append_accessor(
                tan32, component_type=5126, acc_type="VEC4", target=34962
            )


def fix_door_trim_clearance(glb: GLBDocument) -> dict[str, Any]:
    """Align Cabin.Door.L/R pivots to Door_FL/FR and clear 0-62 deg door trim intersections via BVHTree."""
    doc = glb.doc
    report: dict[str, Any] = {}

    # 1. Align Cabin.Door.L/R pivot translations to Door_FL/FR and tag partId=5/6 on interior door nodes
    for side, pid in (("L", 5), ("R", 6)):
        ext_door = doc["nodes"][glb.find_node(f"Door_F{side}")]
        cab_door = doc["nodes"][glb.find_node(f"Cabin.Door.{side}")]
        old_t = np.array(cab_door.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
        new_t = np.array(ext_door["translation"], dtype=np.float64)
        delta_t = new_t - old_t

        cab_door["translation"] = [float(x) for x in new_t.tolist()]
        cab_door.setdefault("extras", {})["partId"] = pid

        # Compensate child translations so Cabin.Release.* and Cabin.Key.Door.* remain at exact rest positions
        for ci in cab_door.get("children", []):
            child = doc["nodes"][ci]
            ct = np.array(child.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
            child["translation"] = [float(x) for x in (ct - delta_t).tolist()]
            child.setdefault("extras", {})["partId"] = pid

        # Shift Cabin.Door.* local vertices by -delta_t (stored as initial local coords before clearance fix)
        cab_mesh = doc["meshes"][cab_door["mesh"]]
        for prim in cab_mesh["primitives"]:
            p = glb.read_accessor(prim["attributes"]["POSITION"]).astype(np.float64) - delta_t[None, :]
            prim["attributes"]["POSITION"] = glb.append_accessor(
                p.astype(np.float32), component_type=5126, acc_type="VEC3", target=34962, include_minmax=True
            )

    # 2. Tuck Cabin.Fixed hidden outer sill lip (|Y_bl| > 0.790 -> 0.790 in door sill zone)
    #    This clears Paint_FL/FR inner bottom hem (|Y_bl| >= 0.801) cleanly at 0-5 deg while
    #    leaving the visible brushed-aluminum sill plate (|Y_bl| <= 0.760) untouched.
    fixed_node_idx = glb.find_node("Cabin.Fixed")
    fixed_node = doc["nodes"][fixed_node_idx]
    fixed_mesh_idx = fixed_node["mesh"]
    fixed_mesh = doc["meshes"][fixed_mesh_idx]
    fixed_t = np.array(fixed_node.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)

    fixed_tucked_total = 0
    fixed_prim_updates = []
    for pi, prim in enumerate(fixed_mesh["primitives"]):
        p_local = glb.read_accessor(prim["attributes"]["POSITION"]).astype(np.float64)
        p_bl = gltf_to_blender(p_local + fixed_t[None, :])
        sill_mask = (
            (p_bl[:, 0] >= -0.70)
            & (p_bl[:, 0] <= 0.92)
            & (p_bl[:, 2] >= 0.25)
            & (p_bl[:, 2] <= 0.355)
            & (np.abs(p_bl[:, 1]) > 0.790)
        )
        if sill_mask.any():
            fixed_tucked_total += int(sill_mask.sum())
            p_bl[sill_mask, 1] = np.sign(p_bl[sill_mask, 1]) * 0.790
            new_local = blender_to_gltf(p_bl) - fixed_t[None, :]
            nrm = glb.read_accessor(prim["attributes"]["NORMAL"])
            tan = glb.read_accessor(prim["attributes"]["TANGENT"]) if "TANGENT" in prim["attributes"] else None
            tris = glb.read_accessor(prim["indices"]).reshape(-1, 3)
            fixed_prim_updates.append(
                {
                    "prim_idx": pi,
                    "pos_gltf": new_local,
                    "nrm_gltf": nrm,
                    "tan_gltf": tan,
                    "tris": tris,
                    "moved_mask": sill_mask,
                }
            )
    if fixed_prim_updates:
        _write_back_mesh_primitives(glb, fixed_mesh_idx, fixed_prim_updates)
    report["cabinFixedSillVerticesTucked"] = fixed_tucked_total

    # 3. Build fixed cabin BVH (all stationary Interior nodes) and fixed exterior BVH
    int_root = glb.find_node("Interior")
    ext_root = glb.find_node("Exterior")
    moving_int = {"Cabin.Door.L", "Cabin.Door.R"}
    moving_ext = {"Door_FL", "Door_FR"}

    fc_v, fc_t, fc_off = [], [], [0]
    _collect_node_world_geometry(glb, int_root, np.zeros(3), np.ones(3), moving_int, fc_v, fc_t, fc_off)
    fixed_cab_bvh = BVHTree.FromPolygons(
        [Vector(v) for v in np.vstack(fc_v)],
        np.vstack(fc_t).tolist(),
        all_triangles=True,
        epsilon=0.0,
    )

    fe_v, fe_t, fe_off = [], [], [0]
    _collect_node_world_geometry(glb, ext_root, np.zeros(3), np.ones(3), moving_ext, fe_v, fe_t, fe_off)
    fixed_ext_bvh = BVHTree.FromPolygons(
        [Vector(v) for v in np.vstack(fe_v)],
        np.vstack(fe_t).tolist(),
        all_triangles=True,
        epsilon=0.0,
    )

    # 4. Solve smooth perimeter clearance for Cabin.Door.L and Cabin.Door.R
    for side in ("L", "R"):
        sgn = 1.0 if side == "L" else -1.0
        rot_sgn = -1.0 if side == "L" else 1.0
        cab_node_idx = glb.find_node(f"Cabin.Door.{side}")
        cab_node = doc["nodes"][cab_node_idx]
        cab_mesh_idx = cab_node["mesh"]
        cab_mesh = doc["meshes"][cab_mesh_idx]
        pivot_gltf = np.array(cab_node["translation"], dtype=np.float64)
        pivot_bl = gltf_to_blender(pivot_gltf[None, :])[0]

        # Flatten all primitives of Cabin.Door.{side} into a unified vertex array in Blender world space
        prim_slices = []
        all_pts_bl = []
        all_tris = []
        v_base = 0
        for pi, prim in enumerate(cab_mesh["primitives"]):
            p_local = glb.read_accessor(prim["attributes"]["POSITION"]).astype(np.float64)
            n_local = glb.read_accessor(prim["attributes"]["NORMAL"])
            t_local = glb.read_accessor(prim["attributes"]["TANGENT"]) if "TANGENT" in prim["attributes"] else None
            tris = glb.read_accessor(prim["indices"]).reshape(-1, 3)
            p_bl = gltf_to_blender(p_local + pivot_gltf[None, :])
            prim_slices.append(
                {
                    "prim_idx": pi,
                    "start": v_base,
                    "count": len(p_bl),
                    "nrm_gltf": n_local,
                    "tan_gltf": t_local,
                    "tris": tris,
                }
            )
            all_pts_bl.append(p_bl)
            all_tris.append(tris.astype(np.int64) + v_base)
            v_base += len(p_bl)

        mpts = np.vstack(all_pts_bl)
        orig_mpts = mpts.copy()
        mpolys = np.vstack(all_tris).tolist()

        # Spatial welded adjacency (0.2 mm grid) so smoothing propagates cleanly across material seams
        quant = np.round(mpts * 5000.0).astype(np.int64)
        weld_groups: dict[tuple[int, int, int], list[int]] = collections.defaultdict(list)
        for vi, q in enumerate(quant):
            weld_groups[(int(q[0]), int(q[1]), int(q[2]))].append(vi)

        adj: list[set[int]] = [set() for _ in range(len(mpts))]
        for tri in mpolys:
            a, b, c = tri
            adj[a].update((b, c))
            adj[b].update((a, c))
            adj[c].update((a, b))
        for group in weld_groups.values():
            if len(group) > 1:
                for vi in group:
                    adj[vi].update(group)
                    adj[vi].discard(vi)

        # Step A: Smooth sill lip lift (Z < 0.368 -> [0.346, 0.368])
        # Leaves speaker (Z>=0.369), Alcantara (Z>=0.552), leather (Z>=0.604), handle, switches untouched.
        z_lo, z_hi, z_target = 0.262, 0.368, 0.346
        mask_z = mpts[:, 2] < z_hi
        t_z = np.clip((mpts[mask_z, 2] - z_lo) / (z_hi - z_lo), 0.0, 1.0)
        mpts[mask_z, 2] = z_target + t_z * (z_hi - z_target)

        # Step B: Smooth upper front A-pillar corner relief (clears A-pillar jamb + seal through 0..25 deg)
        t_front_hi = np.clip((mpts[:, 0] - 0.62) / 0.18, 0.0, 1.0) * np.clip((mpts[:, 2] - 0.91) / 0.07, 0.0, 1.0)
        mpts[:, 0] -= 0.032 * t_front_hi
        mpts[:, 2] -= 0.016 * t_front_hi

        # Step C: Iterative BVH clearance solver across full dense sweep (0..62 deg)
        converged_iter = -1
        for it in range(45):
            push = np.zeros_like(mpts)
            counts = np.zeros(len(mpts), dtype=np.float64)
            total_cab = 0
            total_ext = 0

            for deg in DENSE_SWEEP_ANGLES:
                rp = _rot_z(mpts, pivot_bl, rot_sgn * deg)
                mbvh = BVHTree.FromPolygons([Vector(q) for q in rp], mpolys, all_triangles=True, epsilon=0.0)
                cab_pairs = mbvh.overlap(fixed_cab_bvh)
                ext_pairs = mbvh.overlap(fixed_ext_bvh)
                total_cab += len(cab_pairs)
                total_ext += len(ext_pairs)

                if cab_pairs:
                    hit_cab = {vi for a, _ in cab_pairs for vi in mpolys[a]}
                    for vi in hit_cab:
                        x, y, z = mpts[vi]
                        dv = np.zeros(3)
                        if x > 0.30:
                            dv[0] -= 0.0028 * min(1.0, (x - 0.25) / 0.30)
                        elif x < -0.25:
                            dv[0] += 0.0028 * min(1.0, (-0.20 - x) / 0.25)
                        if sgn * y < 0.805:
                            dv[1] += sgn * 0.0022
                        if z > 0.88:
                            dv[2] -= 0.0018 * min(1.0, (z - 0.86) / 0.08)
                        elif z < 0.38:
                            dv[2] += 0.0020
                        if np.linalg.norm(dv) < 1e-6:
                            dv[1] = sgn * 0.0020
                        push[vi] += dv
                        counts[vi] += 1.0

                if ext_pairs:
                    hit_ext = {vi for a, _ in ext_pairs for vi in mpolys[a]}
                    for vi in hit_ext:
                        x, y, z = mpts[vi]
                        dv = np.zeros(3)
                        if x > 0.50:
                            dv[0] -= 0.0030
                            if z > 0.90:
                                dv[2] -= 0.0020
                        elif x < -0.30:
                            dv[0] += 0.0030
                            dv[1] -= sgn * 0.0015
                        else:
                            dv[1] -= sgn * 0.0020
                        push[vi] += dv
                        counts[vi] += 1.0

            if total_cab == 0 and total_ext == 0:
                converged_iter = it
                break

            moved = counts > 0
            delta = np.zeros_like(mpts)
            delta[moved] = push[moved] / counts[moved, None]

            # Keep coincident welded seam vertices moving in lockstep
            for group in weld_groups.values():
                if len(group) > 1 and any(moved[vi] for vi in group):
                    avg = np.mean([delta[vi] for vi in group if moved[vi]], axis=0)
                    for vi in group:
                        delta[vi] = avg
                        moved[vi] = True

            # Smooth 1-ring boundary blending so trim bevels stay continuous
            smooth_delta = delta.copy()
            for vi in np.where(moved)[0]:
                for nb in adj[vi]:
                    if not moved[nb]:
                        smooth_delta[nb] += 0.35 * delta[vi] / max(1, len(adj[nb]))
            mpts += smooth_delta

            # Keep inner door card strictly inside outer painted door skin (|Y| <= 0.850)
            over_y = sgn * mpts[:, 1] > 0.850
            mpts[over_y, 1] = sgn * 0.850

        if converged_iter < 0:
            raise RuntimeError(
                f"Door clearance solver failed to converge for side {side}: cab={total_cab}, ext={total_ext}"
            )

        # Write modified vertices + updated smooth normals/tangents back into each primitive
        disp = np.linalg.norm(mpts - orig_mpts, axis=1)
        moved_global = disp > 1e-5
        prim_updates = []
        for sl in prim_slices:
            s0, s1 = sl["start"], sl["start"] + sl["count"]
            sub_bl = mpts[s0:s1]
            sub_local_gltf = blender_to_gltf(sub_bl) - pivot_gltf[None, :]
            prim_updates.append(
                {
                    "prim_idx": sl["prim_idx"],
                    "pos_gltf": sub_local_gltf,
                    "nrm_gltf": sl["nrm_gltf"],
                    "tan_gltf": sl["tan_gltf"],
                    "tris": sl["tris"],
                    "moved_mask": moved_global[s0:s1],
                }
            )
        _write_back_mesh_primitives(glb, cab_mesh_idx, prim_updates)

        moved_dists = disp[moved_global]
        report[f"Door_F{side}"] = {
            "pivotBlender": [round(float(x), 4) for x in pivot_bl.tolist()],
            "convergedIter": converged_iter,
            "movedVertices": int(moved_global.sum()),
            "totalVertices": int(len(mpts)),
            "maxDisplacementMm": round(float(disp.max() * 1000.0), 2),
            "medianMovedMm": round(float(np.median(moved_dists) * 1000.0), 2) if len(moved_dists) else 0.0,
            "p95MovedMm": round(float(np.percentile(moved_dists, 95) * 1000.0), 2) if len(moved_dists) else 0.0,
        }

    return report


def validate_glb_with_khronos(glb_path: Path, validator_pkg: Path, out_json: Path) -> dict[str, Any]:
    """Run Khronos gltf-validator via Node and assert 0 errors and 0 warnings."""
    if not validator_pkg.exists():
        raise FileNotFoundError(f"gltf-validator package not found at {validator_pkg}")
    script = (
        "const fs=require('node:fs');"
        "const v=require(process.argv[1]);"
        "const buf=fs.readFileSync(process.argv[2]);"
        "v.validateBytes(buf,{uri:'car.glb',maxIssues:5000}).then(r=>{"
        "fs.writeFileSync(process.argv[3],JSON.stringify(r,null,2)+'\\n');"
        "console.log(JSON.stringify(r.issues));"
        "}).catch(e=>{console.error(e);process.exit(1);});"
    )
    proc = subprocess.run(
        ["node", "-e", script, str(validator_pkg), str(glb_path), str(out_json)],
        check=True,
        capture_output=True,
        text=True,
    )
    issues = json.loads(proc.stdout.strip().splitlines()[-1])
    if issues["numErrors"] != 0 or issues["numWarnings"] != 0:
        raise RuntimeError(f"glTF validation failed: {issues}")
    return issues


def save_inspection_blend(glb_path: Path, blend_path: Path) -> None:
    """Import exported GLB into a clean Blender scene and save an inspection .blend."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    res = bpy.ops.import_scene.gltf(filepath=str(glb_path))
    if res != {"FINISHED"}:
        raise RuntimeError(f"Blender failed to re-import {glb_path}: {res}")
    bpy.context.view_layer.update()
    blend_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(blend_path))


def collect_glb_stats(doc: dict[str, Any]) -> dict[str, Any]:
    placed = 0
    draws = 0
    unique = 0
    instances = 0
    used_meshes: set[int] = set()

    def walk(ni: int) -> None:
        nonlocal placed, draws, unique, instances
        n = doc["nodes"][ni]
        for c in n.get("children", []):
            walk(c)
        if "mesh" not in n:
            return
        instances += 1
        mi = n["mesh"]
        for p in doc["meshes"][mi]["primitives"]:
            tris = doc["accessors"][p["indices"]]["count"] // 3
            placed += tris
            draws += 1
            if mi not in used_meshes:
                unique += tris
        used_meshes.add(mi)

    for r in doc["scenes"][doc.get("scene", 0)]["nodes"]:
        walk(r)
    return {
        "placedTriangles": placed,
        "uniqueTriangles": unique,
        "meshInstances": instances,
        "placedPrimitives": draws,
        "nodes": len(doc["nodes"]),
        "meshes": len(doc["meshes"]),
        "materials": len(doc["materials"]),
        "images": len(doc.get("images", [])),
    }


def parse_args() -> argparse.Namespace:
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    p = argparse.ArgumentParser(description="Re-bin Valor Duelist GLB by partId & fix door trim clearance.")
    p.add_argument("--input", type=Path, default=DEFAULT_INPUT_GLB)
    p.add_argument("--output", type=Path, default=DEFAULT_OUTPUT_GLB)
    p.add_argument("--blend", type=Path, default=DEFAULT_OUTPUT_BLEND)
    p.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    p.add_argument("--validator-pkg", type=Path, default=DEFAULT_VALIDATOR_PKG)
    p.add_argument("--skip-blend", action="store_true")
    return p.parse_args(argv)


def main() -> None:
    args = parse_args()
    in_path: Path = args.input.resolve()
    out_path: Path = args.output.resolve()
    if out_path == in_path:
        raise RuntimeError("Refusing to overwrite read-only source GLB!")

    print(f"[rebin] Loading source GLB: {in_path}", flush=True)
    glb = GLBDocument(in_path)
    before_stats = collect_glb_stats(glb.doc)

    print("[rebin] Step 1/4: Re-binning exterior unowned/mixed groups by partId...", flush=True)
    rebin_report = rebin_exterior_parts(glb)

    print("[rebin] Step 2/4: Splitting wheel brake rotors onto hub-mounted *_Rotor nodes...", flush=True)
    rotor_report = split_wheel_rotors(glb)

    print("[rebin] Step 3/4: Fixing 0-62 deg inner door trim clearance via Blender BVHTree...", flush=True)
    door_report = fix_door_trim_clearance(glb)

    print("[rebin] Step 4/4: Compacting & exporting lossless glTF 2.0 binary...", flush=True)
    out_bytes = glb.compact_and_serialize()
    after_stats = collect_glb_stats(glb.doc)

    if after_stats["placedTriangles"] != before_stats["placedTriangles"]:
        raise RuntimeError(
            f"Total placed triangle count changed! {before_stats['placedTriangles']} -> {after_stats['placedTriangles']}"
        )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_suffix(".glb.tmp")
    tmp_path.write_bytes(out_bytes)
    tmp_path.replace(out_path)
    out_sha = sha256_bytes(out_bytes)

    val_json = out_path.parent / "validation.json"
    print(f"[rebin] Validating with Khronos gltf-validator -> {val_json}", flush=True)
    val_issues = validate_glb_with_khronos(out_path, args.validator_pkg, val_json)

    blend_sha = None
    if not args.skip_blend:
        print(f"[rebin] Saving Blender inspection copy -> {args.blend}", flush=True)
        save_inspection_blend(out_path, args.blend)
        blend_sha = sha256_file(args.blend)

    # Summarize exterior partId triangle totals
    ext_root = glb.find_node("Exterior")
    part_id_totals: dict[str, int] = collections.defaultdict(int)
    exterior_nodes_report: list[dict[str, Any]] = []

    def walk_ext(ni: int) -> None:
        n = glb.doc["nodes"][ni]
        if "mesh" in n:
            pid = n.get("extras", {}).get("partId")
            tris = sum(glb.doc["accessors"][p["indices"]]["count"] // 3 for p in glb.doc["meshes"][n["mesh"]]["primitives"])
            part_id_totals[str(pid)] += tris
            exterior_nodes_report.append(
                {
                    "name": n["name"],
                    "partId": pid,
                    "triangles": tris,
                    "primitives": len(glb.doc["meshes"][n["mesh"]]["primitives"]),
                    "extras": n.get("extras", {}),
                }
            )
        for c in n.get("children", []):
            walk_ext(c)

    walk_ext(ext_root)

    manifest = {
        "issue": "#2164",
        "vehicle": "valor_duelist",
        "variant": "v2-rebinned",
        "source": {
            "path": str(in_path),
            "bytes": glb.source_bytes,
            "sha256": glb.source_sha256,
            "stats": before_stats,
        },
        "output": {
            "glbPath": str(out_path),
            "bytes": len(out_bytes),
            "sha256": out_sha,
            "blendPath": str(args.blend) if not args.skip_blend else None,
            "blendSha256": blend_sha,
            "stats": after_stats,
            "gltfValidation": {
                "numErrors": val_issues["numErrors"],
                "numWarnings": val_issues["numWarnings"],
                "numInfos": val_issues["numInfos"],
                "numHints": val_issues["numHints"],
            },
        },
        "exteriorRebin": {
            "removedMixedNodes": rebin_report["removedMixedNodes"],
            "rebinnedTriangles": rebin_report["rebinnedTriangles"],
            "trianglesByPartId": {k: part_id_totals[k] for k in sorted(part_id_totals, key=lambda s: int(s))},
            "newNodes": rebin_report["newNodes"],
            "exteriorNodes": exterior_nodes_report,
        },
        "wheelRotorSplit": rotor_report,
        "doorClearanceFix": door_report,
    }

    args.manifest.parent.mkdir(parents=True, exist_ok=True)
    args.manifest.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"[rebin] Wrote manifest -> {args.manifest}", flush=True)
    print(
        f"[rebin] DONE: {out_path} ({len(out_bytes):,} bytes, sha256={out_sha[:12]}..., "
        f"tris={after_stats['placedTriangles']:,}, gltfErrors={val_issues['numErrors']}, "
        f"gltfWarnings={val_issues['numWarnings']})",
        flush=True,
    )


if __name__ == "__main__":
    main()
