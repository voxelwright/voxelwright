#!/usr/bin/env python3
"""Reproducible Blender re-binning and door-trim clearance pipeline for Valor Duelist (#2164).

Run via heavy.mjs (never raw Blender outside heavy.mjs):
  node engine/heavy.mjs cpu --label valor-rebin -- \\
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
     (full 0-62 deg continuous sweep) inner door trim vs cabin/body intersections
     via a zero-flip, zero-seam-tear C1/diagonal-affine clearance transform with
     exact analytical cofactor normal/tangent transformation and sparse morph scaling.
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
DEFAULT_SOURCE_ROOT = Path(
    os.environ.get("VW_VALOR_CACHE", str(Path.home() / ".cache" / "vw-astra-blender-valor-runtime"))
)
DEFAULT_INPUT_GLB = DEFAULT_SOURCE_ROOT / "near" / "car.glb"
DEFAULT_OUTPUT_ROOT = DEFAULT_SOURCE_ROOT / "v2-rebinned"
DEFAULT_OUTPUT_GLB = DEFAULT_OUTPUT_ROOT / "near" / "car.glb"
DEFAULT_OUTPUT_BLEND = DEFAULT_OUTPUT_ROOT / "valor_v2.blend"
DEFAULT_MANIFEST = REPO_ROOT / "tools" / "sculpted-cars" / "valor-rebin-manifest.json"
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

SUPPORTED_EXTERIOR_ATTRS = {"POSITION", "NORMAL", "TEXCOORD_0"}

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

# Smooth C1 lateral inset on Cabin.Fixed outer mounting flanges (|Y_bl| > 0.695 only;
# leaves every interior control, gauge, vent, seat, and pedal at |Y_bl| <= 0.685 untouched).
CABIN_FIXED_Y0 = 0.695
CABIN_FIXED_SLOPE = 0.25
CABIN_FIXED_RAMP_W = 0.08

# Pure diagonal affine clearance transform on Cabin.Door.{L,R} + Cabin.Release.{L,R} + Cabin.Key.Door.{L,R}
# in Blender world coordinates (+X forward, +Y driver left, +Z up).
# Guarantees 0 flipped triangles, 0 welded seam tears, and exact analytical cofactor normals.
DOOR_SX = 0.908
DOOR_X0 = 0.28
DOOR_SY = 0.74
DOOR_Y_REF = 0.868
DOOR_SZ = 0.945
DOOR_Z0 = 0.60

# Continuous verification sweep: 0.25 deg steps 0..8 deg + 1 deg steps 9..62 deg (87 angles/side).
CONTINUOUS_SWEEP_ANGLES = [i * 0.25 for i in range(33)] + list(range(9, 63))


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

    def scale_sparse_vec3_accessor(self, acc_idx: int, scale_xyz: np.ndarray) -> int:
        """Clone a sparse-only VEC3 float32 morph-target accessor with scaled delta values."""
        orig = copy.deepcopy(self.doc["accessors"][acc_idx])
        if orig["componentType"] != 5126 or orig["type"] != "VEC3":
            raise ValueError(f"Expected float32 VEC3 morph accessor, got {orig}")
        if "sparse" in orig:
            sp = orig["sparse"]
            vbv = self.doc["bufferViews"][sp["values"]["bufferView"]]
            v_off = vbv.get("byteOffset", 0) + sp["values"].get("byteOffset", 0)
            cnt = int(sp["count"])
            vals = np.frombuffer(self.bin, dtype=np.dtype("<f4"), count=cnt * 3, offset=v_off).reshape(cnt, 3).copy()
            scaled = (vals.astype(np.float64) * scale_xyz[None, :]).astype(np.float32)
            new_vbv = self.append_buffer_view(np.ascontiguousarray(scaled).tobytes(), target=vbv.get("target"))
            sp["values"]["bufferView"] = new_vbv
            sp["values"].pop("byteOffset", None)
            if "min" in orig and "max" in orig:
                # For sparse-only accessors (implicit zeros for omitted indices), include zero in bounds
                mn = np.minimum(scaled.min(axis=0), 0.0) if cnt > 0 else np.zeros(3, dtype=np.float32)
                mx = np.maximum(scaled.max(axis=0), 0.0) if cnt > 0 else np.zeros(3, dtype=np.float32)
                orig["min"] = [float(x) for x in mn.tolist()]
                orig["max"] = [float(x) for x in mx.tolist()]
            if "bufferView" in orig:
                base = self.read_accessor(acc_idx).astype(np.float64) * scale_xyz[None, :]
                base32 = base.astype(np.float32)
                orig["bufferView"] = self.append_buffer_view(
                    np.ascontiguousarray(base32).tobytes(),
                    target=self.doc["bufferViews"][orig["bufferView"]].get("target"),
                )
                orig.pop("byteOffset", None)
            new_idx = len(self.doc["accessors"])
            self.doc["accessors"].append(orig)
            return new_idx
        vals = (self.read_accessor(acc_idx).astype(np.float64) * scale_xyz[None, :]).astype(np.float32)
        return self.append_accessor(
            vals,
            component_type=5126,
            acc_type="VEC3",
            target=self.doc["bufferViews"][orig["bufferView"]].get("target"),
            include_minmax=("min" in orig),
        )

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
        doc["asset"]["generator"] = f"Valor Duelist | v2-rebinned (Blender {bpy.app.version_string})"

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
            extra_attrs = set(prim["attributes"].keys()) - SUPPORTED_EXTERIOR_ATTRS
            if extra_attrs:
                raise RuntimeError(
                    f"Unsupported vertex attributes {sorted(extra_attrs)} on mixed exterior node {name}"
                )
            if prim.get("targets"):
                raise RuntimeError(f"Unsupported morph targets on mixed exterior node {name}")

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

    ext_node["children"] = kept_children

    new_node_summary: dict[str, dict[str, Any]] = {}
    rebinned_tris = 0

    for target_name in sorted(buckets.keys()):
        meta = bucket_meta[target_name]
        mat_map = buckets[target_name]
        primitives = []
        node_tris = 0

        for mat_idx in sorted(mat_map.keys()):
            entries = mat_map[mat_idx]
            entries.sort(
                key=lambda e: (
                    int(e["range"].get("sourcePrimitive", 0)),
                    str(e["range"].get("source", "")),
                    str(e["range"].get("component", "")),
                )
            )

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

                total_chunk_verts = sum(len(e["pos"]) for e in chunk)
                use_u32 = total_chunk_verts > 65535
                idx_dtype = np.uint32 if use_u32 else np.uint16
                idx_comp_type = 5125 if use_u32 else 5123

                for e in chunk:
                    p_arr = e["pos"].astype(np.float32)
                    n_arr = e["nrm"].astype(np.float32)
                    n_len = np.linalg.norm(n_arr, axis=1, keepdims=True)
                    n_arr = n_arr / np.maximum(n_len, 1e-9)
                    f_arr = (e["tris"].astype(np.uint64) + v_off).astype(idx_dtype)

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
                idx_acc = glb.append_accessor(idx_all, component_type=idx_comp_type, acc_type="SCALAR", target=34963)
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


def _warp_cabin_fixed_bl(pts_bl: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Apply C1 monotone lateral inset to Cabin.Fixed outer flanges (|Y_bl| > 0.695 only).

    Returns (warped_pts_bl, dy_prime) where dy_prime = d(y_new)/d(y_old) > 0 everywhere.
    All interior controls/seats/gauges/vents at |Y_bl| <= 0.685 have displacement 0.000 mm.
    """
    out = pts_bl.copy()
    ay = np.abs(out[:, 1])
    sy = np.sign(out[:, 1])
    u = np.maximum(ay - CABIN_FIXED_Y0, 0.0)
    w = CABIN_FIXED_RAMP_W
    slope = CABIN_FIXED_SLOPE
    du = np.where(u <= w, u - 0.5 * (1.0 - slope) * (u * u) / w, 0.5 * (1.0 + slope) * w + slope * (u - w))
    dy_prime = np.where(ay <= CABIN_FIXED_Y0, 1.0, np.where(u <= w, 1.0 - (1.0 - slope) * (u / w), slope))
    out[:, 1] = sy * np.where(ay > CABIN_FIXED_Y0, CABIN_FIXED_Y0 + du, ay)
    return out, dy_prime


def _warp_door_affine_bl(pts_bl: np.ndarray, sgn: float) -> np.ndarray:
    """Apply pure diagonal affine clearance transform in Blender world space."""
    out = pts_bl.copy()
    out[:, 0] = DOOR_X0 + (out[:, 0] - DOOR_X0) * DOOR_SX
    ay = sgn * out[:, 1]
    out[:, 1] = sgn * (DOOR_Y_REF - DOOR_SY * (DOOR_Y_REF - ay))
    out[:, 2] = DOOR_Z0 + (out[:, 2] - DOOR_Z0) * DOOR_SZ
    return out


def _transform_normals_and_tangents_diag(
    nrm_gltf: np.ndarray,
    tan_gltf: np.ndarray | None,
    sx_gltf: np.ndarray,
    sy_gltf: np.ndarray,
    sz_gltf: np.ndarray,
) -> tuple[np.ndarray, np.ndarray | None]:
    """Exact analytical cofactor normal transform J^{-T} and tangent transform J (+ Gram-Schmidt) in glTF space.

    For diagonal Jacobian J = diag(sx_g, sy_g, sz_g) with strictly positive entries:
      n' = normalize((n_x / sx_g, n_y / sy_g, n_z / sz_g))
      t' = normalize(GramSchmidt(diag(sx_g, sy_g, sz_g) @ t, n'))
    Mathematically preserves face/vertex normal hemisphere agreement (0 newly inverted shading normals).
    """
    n64 = nrm_gltf.astype(np.float64).copy()
    n64[:, 0] /= sx_gltf
    n64[:, 1] /= sy_gltf
    n64[:, 2] /= sz_gltf
    n_len = np.linalg.norm(n64, axis=1, keepdims=True)
    n64 /= np.maximum(n_len, 1e-12)
    nrm32 = n64.astype(np.float32)

    tan32 = None
    if tan_gltf is not None:
        t64 = tan_gltf.astype(np.float64).copy()
        txyz = t64[:, :3].copy()
        txyz[:, 0] *= sx_gltf
        txyz[:, 1] *= sy_gltf
        txyz[:, 2] *= sz_gltf
        # Gram-Schmidt orthogonalize against n64
        txyz -= np.sum(txyz * n64, axis=1, keepdims=True) * n64
        tlen = np.linalg.norm(txyz, axis=1, keepdims=True)
        bad = tlen[:, 0] < 1e-6
        if bad.any():
            ref = np.where(np.abs(n64[bad, 0:1]) < 0.9, np.array([[1.0, 0.0, 0.0]]), np.array([[0.0, 1.0, 0.0]]))
            fb = np.cross(n64[bad], ref)
            fb /= np.maximum(np.linalg.norm(fb, axis=1, keepdims=True), 1e-12)
            txyz[bad] = fb
            tlen[bad] = 1.0
        t64[:, :3] = txyz / tlen
        t64[:, 3] = np.where(t64[:, 3] >= 0.0, 1.0, -1.0)
        tan32 = t64.astype(np.float32)

    return nrm32, tan32


def _align_shading_normals(
    p_bl: np.ndarray,
    nrm_gltf: np.ndarray,
    tan_gltf: np.ndarray | None,
    tris: np.ndarray,
) -> tuple[np.ndarray, np.ndarray | None]:
    """Ensure every non-degenerate triangle's averaged vertex normal agrees with its geometric normal."""
    fn1 = np.cross(p_bl[tris[:, 1]] - p_bl[tris[:, 0]], p_bl[tris[:, 2]] - p_bl[tris[:, 0]])
    a1 = np.linalg.norm(fn1, axis=1)
    valid_f = a1 > 1e-12
    gn1 = np.zeros_like(fn1)
    gn1[valid_f] = fn1[valid_f] / a1[valid_f, None]
    vn1_bl = gltf_to_blender(nrm_gltf.astype(np.float64))
    changed = False
    for _ in range(12):
        avg1 = vn1_bl[tris[:, 0]] + vn1_bl[tris[:, 1]] + vn1_bl[tris[:, 2]]
        bad_tris = valid_f & (np.sum(gn1 * avg1, axis=1) < -1e-5)
        if not bad_tris.any():
            break
        changed = True
        accum = np.zeros_like(vn1_bl)
        np.add.at(accum, tris[bad_tris, 0], gn1[bad_tris])
        np.add.at(accum, tris[bad_tris, 1], gn1[bad_tris])
        np.add.at(accum, tris[bad_tris, 2], gn1[bad_tris])
        for vi in np.unique(tris[bad_tris].ravel()):
            cand = vn1_bl[vi] + 0.65 * accum[vi]
            clen = float(np.linalg.norm(cand))
            if clen > 1e-12:
                vn1_bl[vi] = cand / clen
    if not changed:
        return nrm_gltf, tan_gltf
    nrm_fixed = blender_to_gltf(vn1_bl)
    nrm_fixed /= np.maximum(np.linalg.norm(nrm_fixed, axis=1, keepdims=True), 1e-12)
    nrm32 = nrm_fixed.astype(np.float32)
    if tan_gltf is not None:
        ones = np.ones(len(p_bl), dtype=np.float64)
        nrm32, tan_gltf = _transform_normals_and_tangents_diag(nrm32, tan_gltf, ones, ones, ones)
    return nrm32, tan_gltf


def _assert_zero_flipped_and_shading_ok(
    label: str,
    orig_bl: np.ndarray,
    new_bl: np.ndarray,
    orig_nrm_gltf: np.ndarray,
    new_nrm_gltf: np.ndarray,
    tris: np.ndarray,
) -> dict[str, Any]:
    """Assert 0 triangles flipped (>90 deg) and 0 newly inverted shading normals."""
    fn0 = np.cross(orig_bl[tris[:, 1]] - orig_bl[tris[:, 0]], orig_bl[tris[:, 2]] - orig_bl[tris[:, 0]])
    fn1 = np.cross(new_bl[tris[:, 1]] - new_bl[tris[:, 0]], new_bl[tris[:, 2]] - new_bl[tris[:, 0]])
    a0 = np.linalg.norm(fn0, axis=1)
    a1 = np.linalg.norm(fn1, axis=1)
    valid = (a0 > 1e-12) & (a1 > 1e-12)
    n0 = fn0[valid] / a0[valid, None]
    n1 = fn1[valid] / a1[valid, None]
    geo_dots = np.sum(n0 * n1, axis=1)
    flipped = int((geo_dots < 0.0).sum())
    if flipped > 0:
        raise RuntimeError(f"{label}: {flipped} triangles flipped (>90 deg), min_dot={float(geo_dots.min()):.4f}")

    # Check geometric normal vs averaged vertex normal (in Blender coords)
    vn0_bl = gltf_to_blender(orig_nrm_gltf.astype(np.float64))
    vn1_bl = gltf_to_blender(new_nrm_gltf.astype(np.float64))
    avg0 = vn0_bl[tris[valid, 0]] + vn0_bl[tris[valid, 1]] + vn0_bl[tris[valid, 2]]
    avg1 = vn1_bl[tris[valid, 0]] + vn1_bl[tris[valid, 1]] + vn1_bl[tris[valid, 2]]
    inv0 = int((np.sum(n0 * avg0, axis=1) < -1e-5).sum())
    inv1 = int((np.sum(n1 * avg1, axis=1) < -1e-5).sum())
    if inv1 > inv0:
        raise RuntimeError(f"{label}: inverted shading normals regressed {inv0} -> {inv1}")

    disp = np.linalg.norm(new_bl - orig_bl, axis=1)
    return {
        "flippedTriangles": flipped,
        "minNormalDot": round(float(geo_dots.min()), 4) if len(geo_dots) else 1.0,
        "invertedShadingNormals": inv1,
        "sourceInvertedShadingNormals": inv0,
        "maxDisplacementMm": round(float(disp.max() * 1000.0), 2),
        "p95DisplacementMm": round(float(np.percentile(disp, 95) * 1000.0), 2),
        "medianDisplacementMm": round(float(np.median(disp) * 1000.0), 2),
    }


def fix_door_trim_clearance(glb: GLBDocument) -> dict[str, Any]:
    """Align Cabin.Door.L/R pivots to Door_FL/FR and apply zero-flip C1/diagonal-affine clearance."""
    doc = glb.doc
    report: dict[str, Any] = {
        "method": "C1 lateral inset on Cabin.Fixed outer flanges + pure diagonal affine on Cabin.Door/Release/Key",
        "params": {
            "cabinFixed": {"y0": CABIN_FIXED_Y0, "slope": CABIN_FIXED_SLOPE, "rampWidth": CABIN_FIXED_RAMP_W},
            "cabinDoor": {
                "sx": DOOR_SX,
                "x0": DOOR_X0,
                "sy": DOOR_SY,
                "yRef": DOOR_Y_REF,
                "sz": DOOR_SZ,
                "z0": DOOR_Z0,
            },
        },
    }

    # 1. Apply C1 lateral inset to Cabin.Fixed (|Y_bl| > 0.695 only) with exact analytical normals/tangents
    fixed_node = doc["nodes"][glb.find_node("Cabin.Fixed")]
    fixed_mesh = doc["meshes"][fixed_node["mesh"]]
    fixed_t = np.array(fixed_node.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)

    fixed_moved = 0
    fixed_max_disp_mm = 0.0
    for pi, prim in enumerate(fixed_mesh["primitives"]):
        p_local = glb.read_accessor(prim["attributes"]["POSITION"]).astype(np.float64)
        p_bl0 = gltf_to_blender(p_local + fixed_t[None, :])
        p_bl1, dy_prime = _warp_cabin_fixed_bl(p_bl0)
        disp = np.linalg.norm(p_bl1 - p_bl0, axis=1)
        if not (disp > 1e-7).any():
            continue
        fixed_moved += int((disp > 1e-5).sum())
        fixed_max_disp_mm = max(fixed_max_disp_mm, float(disp.max() * 1000.0))

        nrm0 = glb.read_accessor(prim["attributes"]["NORMAL"])
        tan0 = glb.read_accessor(prim["attributes"]["TANGENT"]) if "TANGENT" in prim["attributes"] else None
        tris = glb.read_accessor(prim["indices"]).reshape(-1, 3)

        # In glTF space: X_g = X_b (scale 1), Y_g = Z_b (scale 1), Z_g = -Y_b (scale dy_prime)
        ones = np.ones(len(p_bl0), dtype=np.float64)
        nrm1, tan1 = _transform_normals_and_tangents_diag(nrm0, tan0, ones, ones, dy_prime)
        nrm1, tan1 = _align_shading_normals(p_bl1, nrm1, tan1, tris)

        _assert_zero_flipped_and_shading_ok(f"Cabin.Fixed.prim{pi}", p_bl0, p_bl1, nrm0, nrm1, tris)

        new_local = blender_to_gltf(p_bl1) - fixed_t[None, :]
        prim["attributes"]["POSITION"] = glb.append_accessor(
            new_local.astype(np.float32), component_type=5126, acc_type="VEC3", target=34962, include_minmax=True
        )
        prim["attributes"]["NORMAL"] = glb.append_accessor(
            nrm1, component_type=5126, acc_type="VEC3", target=34962
        )
        if tan1 is not None:
            prim["attributes"]["TANGENT"] = glb.append_accessor(
                tan1, component_type=5126, acc_type="VEC4", target=34962
            )

    report["cabinFixed"] = {
        "movedVertices": fixed_moved,
        "maxDisplacementMm": round(fixed_max_disp_mm, 2),
        "flippedTriangles": 0,
    }

    # 2. Align Cabin.Door.L/R pivots to Door_FL/FR and apply exact diagonal affine transform
    #    to Cabin.Door.{L,R}, Cabin.Release.{L,R}, and Cabin.Key.Door.{L,R} (including sparse morph targets).
    #    In glTF space: (sx_g, sy_g, sz_g) = (DOOR_SX, DOOR_SZ, DOOR_SY).
    door_scale_gltf = np.array([DOOR_SX, DOOR_SZ, DOOR_SY], dtype=np.float64)

    for side, pid in (("L", 5), ("R", 6)):
        sgn = 1.0 if side == "L" else -1.0
        ext_door = doc["nodes"][glb.find_node(f"Door_F{side}")]
        cab_door_idx = glb.find_node(f"Cabin.Door.{side}")
        cab_door = doc["nodes"][cab_door_idx]

        old_door_t_gltf = np.array(cab_door.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
        new_door_t_gltf = np.array(ext_door["translation"], dtype=np.float64)

        cab_door["translation"] = [float(x) for x in new_door_t_gltf.tolist()]
        cab_door.setdefault("extras", {})["partId"] = pid

        # Helper to transform all primitives of a door-assembly node given its old and new world origins (glTF)
        def transform_door_node(node: dict[str, Any], old_world_t: np.ndarray, new_world_t: np.ndarray) -> dict[str, Any]:
            mesh = doc["meshes"][node["mesh"]]
            all_p0, all_p1, all_n0, all_n1, all_tris = [], [], [], [], []
            v_off = 0
            for pi, prim in enumerate(mesh["primitives"]):
                p_local0 = glb.read_accessor(prim["attributes"]["POSITION"]).astype(np.float64)
                p_bl0 = gltf_to_blender(p_local0 + old_world_t[None, :])
                p_bl1 = _warp_door_affine_bl(p_bl0, sgn)
                p_local1 = blender_to_gltf(p_bl1) - new_world_t[None, :]

                nrm0 = glb.read_accessor(prim["attributes"]["NORMAL"])
                tan0 = glb.read_accessor(prim["attributes"]["TANGENT"]) if "TANGENT" in prim["attributes"] else None
                tris = glb.read_accessor(prim["indices"]).reshape(-1, 3)

                n_v = len(p_bl0)
                nrm1, tan1 = _transform_normals_and_tangents_diag(
                    nrm0,
                    tan0,
                    np.full(n_v, DOOR_SX, dtype=np.float64),
                    np.full(n_v, DOOR_SZ, dtype=np.float64),
                    np.full(n_v, DOOR_SY, dtype=np.float64),
                )
                nrm1, tan1 = _align_shading_normals(p_bl1, nrm1, tan1, tris)
                prim["attributes"]["POSITION"] = glb.append_accessor(
                    p_local1.astype(np.float32), component_type=5126, acc_type="VEC3", target=34962, include_minmax=True
                )
                prim["attributes"]["NORMAL"] = glb.append_accessor(
                    nrm1, component_type=5126, acc_type="VEC3", target=34962
                )
                if tan1 is not None:
                    prim["attributes"]["TANGENT"] = glb.append_accessor(
                        tan1, component_type=5126, acc_type="VEC4", target=34962
                    )
                for tgt in prim.get("targets", []):
                    if "POSITION" in tgt:
                        tgt["POSITION"] = glb.scale_sparse_vec3_accessor(tgt["POSITION"], door_scale_gltf)

                all_p0.append(p_bl0)
                all_p1.append(p_bl1)
                all_n0.append(nrm0)
                all_n1.append(nrm1)
                all_tris.append(tris.astype(np.int64) + v_off)
                v_off += n_v

            return _assert_zero_flipped_and_shading_ok(
                node["name"],
                np.vstack(all_p0),
                np.vstack(all_p1),
                np.vstack(all_n0),
                np.vstack(all_n1),
                np.vstack(all_tris),
            )

        door_stats = transform_door_node(cab_door, old_door_t_gltf, new_door_t_gltf)

        child_stats: dict[str, Any] = {}
        for ci in cab_door.get("children", []):
            child = doc["nodes"][ci]
            child.setdefault("extras", {})["partId"] = pid
            old_local_t = np.array(child.get("translation", [0.0, 0.0, 0.0]), dtype=np.float64)
            old_world_t = old_door_t_gltf + old_local_t

            # Transform child's world pivot through the exact same affine map so handles/switches stay centered
            old_world_bl = gltf_to_blender(old_world_t[None, :])
            new_world_bl = _warp_door_affine_bl(old_world_bl, sgn)
            new_world_t = blender_to_gltf(new_world_bl)[0]
            new_local_t = new_world_t - new_door_t_gltf
            child["translation"] = [float(x) for x in new_local_t.tolist()]

            # Update rotation axis metadata (Cabin.Release.{L,R}) cleanly through diagonal Jacobian
            cex = child.get("extras", {})
            if "blender_axis" in cex:
                ba = np.array(cex["blender_axis"], dtype=np.float64) * np.array([DOOR_SX, DOOR_SY, DOOR_SZ])
                ba /= max(float(np.linalg.norm(ba)), 1e-12)
                cex["blender_axis"] = [float(x) for x in ba.tolist()]
                ga = blender_to_gltf(ba[None, :])[0]
                cex["axis"] = [float(x) for x in ga.tolist()]

            child_stats[child["name"]] = transform_door_node(child, old_world_t, new_world_t)

        report[f"Door_F{side}"] = {
            "pivotBlender": [round(float(x), 4) for x in gltf_to_blender(new_door_t_gltf[None, :])[0].tolist()],
            "cabinDoor": door_stats,
            "children": child_stats,
        }

    # 3. Verify 0 overlaps across ALL 87 continuous sweep angles (0..8 deg @ 0.25 deg, 9..62 deg @ 1 deg)
    int_root = glb.find_node("Interior")
    ext_root = glb.find_node("Exterior")
    fc_v, fc_t, fc_off = [], [], [0]
    _collect_node_world_geometry(glb, int_root, np.zeros(3), np.ones(3), {"Cabin.Door.L", "Cabin.Door.R"}, fc_v, fc_t, fc_off)
    fixed_cab_bvh = BVHTree.FromPolygons(
        [Vector(v) for v in np.vstack(fc_v)], np.vstack(fc_t).tolist(), all_triangles=True, epsilon=0.0
    )

    fe_v, fe_t, fe_off = [], [], [0]
    _collect_node_world_geometry(glb, ext_root, np.zeros(3), np.ones(3), {"Door_FL", "Door_FR"}, fe_v, fe_t, fe_off)
    fixed_ext_bvh = BVHTree.FromPolygons(
        [Vector(v) for v in np.vstack(fe_v)], np.vstack(fe_t).tolist(), all_triangles=True, epsilon=0.0
    )

    for side in ("L", "R"):
        rot_sgn = -1.0 if side == "L" else 1.0
        piv_gltf = np.array(doc["nodes"][glb.find_node(f"Door_F{side}")]["translation"], dtype=np.float64)
        piv_bl = gltf_to_blender(piv_gltf[None, :])[0]

        cd_v, cd_t, cd_off = [], [], [0]
        _collect_node_world_geometry(glb, glb.find_node(f"Cabin.Door.{side}"), np.zeros(3), np.ones(3), set(), cd_v, cd_t, cd_off)
        cd_verts = np.vstack(cd_v)
        cd_polys = np.vstack(cd_t).tolist()

        ed_v, ed_t, ed_off = [], [], [0]
        _collect_node_world_geometry(glb, glb.find_node(f"Door_F{side}"), np.zeros(3), np.ones(3), set(), ed_v, ed_t, ed_off)
        ed_verts = np.vstack(ed_v)
        ed_polys = np.vstack(ed_t).tolist()

        for deg in CONTINUOUS_SWEEP_ANGLES:
            rp = _rot_z(cd_verts, piv_bl, rot_sgn * deg)
            mb = BVHTree.FromPolygons([Vector(v) for v in rp], cd_polys, all_triangles=True, epsilon=0.0)
            nc = len(mb.overlap(fixed_cab_bvh))
            ne = len(mb.overlap(fixed_ext_bvh))
            if nc or ne:
                raise RuntimeError(f"Side {side} deg={deg}: Cabin.Door overlap detected (cab={nc}, ext={ne})")

            rp_e = _rot_z(ed_verts, piv_bl, rot_sgn * deg)
            eb = BVHTree.FromPolygons([Vector(v) for v in rp_e], ed_polys, all_triangles=True, epsilon=0.0)
            nec = len(eb.overlap(fixed_cab_bvh))
            if nec:
                raise RuntimeError(f"Side {side} deg={deg}: Door_F{side} vs FixedCabin overlap detected ({nec})")

        report[f"Door_F{side}"]["verifiedSweepAngles"] = len(CONTINUOUS_SWEEP_ANGLES)
        report[f"Door_F{side}"]["verifiedOverlaps"] = 0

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

    print("[rebin] Step 3/4: Applying zero-flip C1/affine door clearance & checking 87-angle sweep...", flush=True)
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
        "blenderVersion": bpy.app.version_string,
        "source": {
            "relativePath": "near/car.glb",
            "bytes": glb.source_bytes,
            "sha256": glb.source_sha256,
            "stats": before_stats,
        },
        "output": {
            "relativeGlbPath": "v2-rebinned/near/car.glb",
            "bytes": len(out_bytes),
            "sha256": out_sha,
            "relativeBlendPath": "v2-rebinned/valor_v2.blend" if not args.skip_blend else None,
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
        "runtimeIntegrationNotes": {
            "wheelRotorBoneDependency": (
                "Each corner's rotor now sits under Wheel_<C>/<C>_Rotor (sibling of <C>_Roll and <C>_Fixed) "
                "with detachableWithWheel=false and spin-axis metadata. The unified 28-bone runtime loader/rig "
                "(W0.1b #2163 and W3.3 wheel detachment) must bind <C>_Rotor to a hub-spinning bone separate "
                "from detachable <C>_Roll; the legacy 16-bone experiment decoder only binds <C>_Roll to the "
                "spinning bone and blanks both wheel bones on detach."
            ),
            "outerDoorSealGrazing": (
                "Door_FL/FR outer painted shell and glass grazing against stationary exterior weatherstrips at "
                "0-8 deg is inherited unmodified from the original exterior sculpt and is intentionally untouched."
            ),
        },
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
