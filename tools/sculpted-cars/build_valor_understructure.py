#!/usr/bin/env python3
"""Reproducible Blender mechanical under-structure builder for Valor Duelist (#2165).

Run via heavy.mjs (never raw Blender outside heavy.mjs):
  node engine/heavy.mjs cpu --label valor-understructure-build -- \\
    blender -b --factory-startup --python-exit-code 1 \\
    -P tools/sculpted-cars/build_valor_understructure.py

Builds Valor Duelist's exposed mechanical core (15K-30K tris, Valor-matched PBR
materials + procedural micro-detail textures + clean UVs) strictly inside the
cavities of v2-rebinned/near/car.glb (+X nose, +Y up, -Z driver left in glTF;
+X nose, +Y driver left, +Z up in Blender):

  - Front bay (revealZone="front"):
      Front extruded aluminum crash beam + corrugated steel crush cans +
      longitudinal front frame rails & subframe crossmember; upper & lower
      radiator core support (slam panel + hood latch receiver); finned aluminum
      radiator core + forward AC condenser + dual 7-blade cooling fans/shroud;
      upper/lower EPDM coolant hoses + translucent pressurized expansion tank;
      longitudinal 90-deg V8 engine block, oil pan, angled heads, finned valve
      covers, ignition coils, billet fuel rails, sculpted intake plenum/cover,
      exhaust headers, front serpentine accessory drive + alternator, cold-air
      airbox + corrugated intake duct; left/right strut towers + brushed
      aluminum strut tower brace + inner fender aprons; ribbed firewall bulkhead
      with dimpled aluminum heat shield, brake booster/master cylinder, fuse
      box, and braided lines.
  - Rear bay (revealZone="rear"):
      Curved rear crash beam + corrugated crush cans + rear rail stubs; stamped
      rear body bulkhead panel + trunk latch striker; recessed trunk inner tub
      with stiffening ribs, inner quarter structure, and under-trunk aluminum
      exhaust heat shield.
  - Suspension / wheel wells (revealZone="wheel_FL|FR|RL|RR"):
      Cast aluminum uprights/knuckles + stamped brake dust shields; forged
      aluminum upper & lower double-wishbone A-arms with bushings/ball joints;
      coilover damper struts with helical steel springs & CNC perches; front
      steering tie rods + rubber rack boots; rear toe links + CV half-shaft
      axles with ribbed boots; anti-roll bar drop links.
  - Door jambs (revealZone="door_L|R"):
      Continuous inner sill box-section reinforcement beam seamlessly joined to
      both the hinge-pillar structural U-channel (with upper/lower forged door
      hinges, wiring bellows & lower A-pillar cowl gusset) and the inner
      B-pillar reinforcement channel (with zinc-plated door latch striker plate
      & U-loop).

Outputs (outside git, under cache dir):
  - understructure.glb  (validated with Khronos gltf-validator: 0 errors, 0 warnings)
  - understructure.blend
  - validation.json
Manifest (committed to git):
  - tools/sculpted-cars/valor-understructure-manifest.json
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
from pathlib import Path
from typing import Any

import bmesh
import bpy
import numpy as np
from mathutils import Euler, Matrix, Vector

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CACHE_ROOT = Path(
    os.environ.get("VW_VALOR_CACHE", str(Path.home() / ".cache" / "vw-astra-blender-valor-runtime"))
)
DEFAULT_OUT_DIR = DEFAULT_CACHE_ROOT / "v2-understructure"
DEFAULT_OUT_GLB = DEFAULT_OUT_DIR / "understructure.glb"
DEFAULT_OUT_BLEND = DEFAULT_OUT_DIR / "understructure.blend"
DEFAULT_OUT_VAL = DEFAULT_OUT_DIR / "validation.json"
DEFAULT_MANIFEST = REPO_ROOT / "tools" / "sculpted-cars" / "valor-understructure-manifest.json"
DEFAULT_REF_CAR_GLB = DEFAULT_CACHE_ROOT / "v2-rebinned" / "near" / "car.glb"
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

# World-space anchors in Blender coords (+X front, +Y driver left, +Z up)
# Converted to glTF coords (+X front, +Y up, -Z driver left) on export!
ENGINE_BAY_STEAM_ANCHOR_BL = (1.60, 0.0, 0.81)
RADIATOR_ANCHOR_BL = (2.085, 0.0, 0.56)

FRONT_HUB_X = 1.554
FRONT_HUB_Y = 0.813
FRONT_HUB_Z = 0.3605

REAR_HUB_X = -1.397
REAR_HUB_Y = 0.809
REAR_HUB_Z = 0.3605


# Per-material UV tiling scale baked directly into TEXCOORD_0 (avoids KHR_texture_transform so
# Voxelwright's engine/page/sculpted-car-decode.ts decodes understructure.glb with zero extensions).
MAT_UV_SCALE: dict[str, float] = {
    "brushed_alu": 4.0,
    "cast_alu": 6.0,
    "gunmetal_steel": 5.0,
    "radiator_core": 3.0,
    "braided": 6.0,
    "heat_shield": 5.0,
    "anodized_damper": 3.0,
    "exhaust": 5.0,
}


def bl_to_gltf_vec(v: tuple[float, float, float]) -> list[float]:
    """Convert Blender (+X nose, +Y left, +Z up) to glTF (+X nose, +Y up, -Z left)."""
    return [
        round(float(v[0]), 4) + 0.0,
        round(float(v[2]), 4) + 0.0,
        round(float(-v[1]), 4) + 0.0,
    ]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# ---------------------------------------------------------------------------
# Procedural micro-detail PBR texture synthesis (compact 256x256 tileable maps)
# ---------------------------------------------------------------------------

def _make_blender_image(name: str, rgba: np.ndarray, colorspace: str = "Non-Color") -> bpy.types.Image:
    h, w, _ = rgba.shape
    img = bpy.data.images.new(name=name, width=w, height=h, alpha=True, float_buffer=False)
    img.colorspace_settings.name = colorspace
    # Blender expects bottom-to-top flattened RGBA float32 in [0, 1]
    flat = np.ascontiguousarray(rgba[::-1, :, :], dtype=np.float32).ravel()
    img.pixels.foreach_set(flat)
    img.pack()
    return img


def _height_to_normal_rgba(height: np.ndarray, strength: float = 2.5) -> np.ndarray:
    """Convert tileable 2D height field [0,1] into tangent-space normal map RGBA [0,1]."""
    dx = (np.roll(height, -1, axis=1) - np.roll(height, 1, axis=1)) * 0.5 * strength
    dy = (np.roll(height, -1, axis=0) - np.roll(height, 1, axis=0)) * 0.5 * strength
    nx = -dx
    ny = -dy
    nz = np.ones_like(height)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz)
    rgba = np.empty((*height.shape, 4), dtype=np.float32)
    rgba[..., 0] = nx * inv * 0.5 + 0.5
    rgba[..., 1] = ny * inv * 0.5 + 0.5
    rgba[..., 2] = nz * inv * 0.5 + 0.5
    rgba[..., 3] = 1.0
    return rgba


def build_pbr_materials() -> dict[str, bpy.types.Material]:
    """Create Valor-matched automotive PBR material library with procedural micro-detail maps."""
    rng = np.random.default_rng(2165)
    sz = 256
    u = np.linspace(0.0, 1.0, sz, endpoint=False, dtype=np.float32)
    v = np.linspace(0.0, 1.0, sz, endpoint=False, dtype=np.float32)
    uu, vv = np.meshgrid(u, v)

    # 1. Brushed aluminum anisotropic streaks
    streak_1d = rng.normal(0.0, 1.0, size=(sz, 1)).astype(np.float32)
    # Smooth slightly along U, crisp along V
    brushed_h = np.tile(streak_1d, (1, sz)) * 0.65 + rng.normal(0.0, 0.18, size=(sz, sz)).astype(np.float32)
    brushed_h = (brushed_h - brushed_h.min()) / (brushed_h.max() - brushed_h.min() + 1e-6)
    img_brushed_n = _make_blender_image("US_Tex_BrushedAlu_N", _height_to_normal_rgba(brushed_h, 0.85))

    # 2. Cast aluminum micro-grain (multi-octave tileable grain)
    g1 = rng.random((64, 64), dtype=np.float32)
    g1_up = np.repeat(np.repeat(g1, 4, axis=0), 4, axis=1)
    g2 = rng.random((sz, sz), dtype=np.float32)
    cast_h = 0.65 * g1_up + 0.35 * g2
    img_cast_n = _make_blender_image("US_Tex_CastAlu_N", _height_to_normal_rgba(cast_h, 1.1))

    # 3. Finned radiator core (horizontal coolant tubes + dense vertical corrugated louver fins)
    tubes = np.clip(np.cos(vv * 2.0 * math.pi * 16.0) * 1.4, -1.0, 1.0)
    fins = np.sin(uu * 2.0 * math.pi * 64.0) * 0.5 + 0.5
    is_tube = tubes > 0.55
    rad_h = np.where(is_tube, 0.88 + 0.12 * tubes, 0.25 + 0.55 * fins)
    img_rad_n = _make_blender_image("US_Tex_Radiator_N", _height_to_normal_rgba(rad_h.astype(np.float32), 2.8))
    rad_col = np.zeros((sz, sz, 4), dtype=np.float32)
    # Silvery-aluminum fins with subtle darker recessed core cavities and warm alloy tubes
    ao = np.where(is_tube, 0.68, 0.22 + 0.42 * fins)
    rad_col[..., 0] = ao * np.where(is_tube, 0.72, 0.62)
    rad_col[..., 1] = ao * np.where(is_tube, 0.70, 0.64)
    rad_col[..., 2] = ao * np.where(is_tube, 0.66, 0.68)
    rad_col[..., 3] = 1.0
    img_rad_c = _make_blender_image("US_Tex_Radiator_C", rad_col, colorspace="sRGB")

    # 4. Braided stainless steel hose weave (diagonal crisscross)
    d1 = np.sin((uu + vv) * 2.0 * math.pi * 24.0)
    d2 = np.sin((uu - vv) * 2.0 * math.pi * 24.0)
    braid_h = (np.maximum(d1, d2) * 0.5 + 0.5).astype(np.float32)
    img_braid_n = _make_blender_image("US_Tex_Braid_N", _height_to_normal_rgba(braid_h, 2.2))

    # 5. Dimpled aluminum heat shield (hexagonal quilted dimples)
    hx = uu * 24.0
    hy = vv * 24.0
    dimple = (
        np.cos(hx * 2.0 * math.pi)
        + np.cos((hx * 0.5 + hy * 0.8660254) * 2.0 * math.pi)
        + np.cos((hx * 0.5 - hy * 0.8660254) * 2.0 * math.pi)
    ) / 3.0
    shield_h = (dimple * 0.5 + 0.5).astype(np.float32)
    img_shield_n = _make_blender_image("US_Tex_HeatShield_N", _height_to_normal_rgba(shield_h, 2.0))

    def make_mat(
        name: str,
        base_color: tuple[float, float, float],
        metallic: float,
        roughness: float,
        normal_img: bpy.types.Image | None = None,
        normal_strength: float = 0.5,
        color_img: bpy.types.Image | None = None,
    ) -> bpy.types.Material:
        mat = bpy.data.materials.new(name=name)
        mat.use_nodes = True
        nt = mat.node_tree
        bsdf = nt.nodes["Principled BSDF"]
        bsdf.inputs["Base Color"].default_value = (*base_color, 1.0)
        bsdf.inputs["Metallic"].default_value = metallic
        bsdf.inputs["Roughness"].default_value = roughness

        coord = None
        if normal_img is not None or color_img is not None:
            coord = nt.nodes.new("ShaderNodeTexCoord")

        if color_img is not None:
            tex_c = nt.nodes.new("ShaderNodeTexImage")
            tex_c.image = color_img
            nt.links.new(coord.outputs["UV"], tex_c.inputs["Vector"])
            nt.links.new(tex_c.outputs["Color"], bsdf.inputs["Base Color"])

        if normal_img is not None:
            tex_n = nt.nodes.new("ShaderNodeTexImage")
            tex_n.image = normal_img
            nmap = nt.nodes.new("ShaderNodeNormalMap")
            nmap.inputs["Strength"].default_value = normal_strength
            nt.links.new(coord.outputs["UV"], tex_n.inputs["Vector"])
            nt.links.new(tex_n.outputs["Color"], nmap.inputs["Color"])
            nt.links.new(nmap.outputs["Normal"], bsdf.inputs["Normal"])

        return mat

    mats = {
        "brushed_alu": make_mat("US_BrushedAluminum", (0.62, 0.65, 0.68), 0.90, 0.27, img_brushed_n, 0.32),
        "cast_alu": make_mat("US_CastAluminum", (0.42, 0.44, 0.46), 0.82, 0.42, img_cast_n, 0.35),
        "ecoat_steel": make_mat("US_ECoatSteel", (0.036, 0.039, 0.045), 0.32, 0.44),
        "gunmetal_steel": make_mat("US_GunmetalSteel", (0.11, 0.12, 0.135), 0.78, 0.36, img_cast_n, 0.22),
        "radiator_core": make_mat("US_RadiatorCore", (0.55, 0.56, 0.58), 0.78, 0.34, img_rad_n, 0.85, img_rad_c),
        "copper": make_mat("US_CopperAlloy", (0.68, 0.35, 0.17), 0.92, 0.30),
        "rubber": make_mat("US_RubberEPDM", (0.015, 0.016, 0.018), 0.0, 0.66),
        "composite": make_mat("US_MatteComposite", (0.024, 0.026, 0.030), 0.04, 0.48),
        "braided": make_mat("US_BraidedSteel", (0.50, 0.53, 0.56), 0.88, 0.30, img_braid_n, 0.65),
        "heat_shield": make_mat("US_HeatShield", (0.58, 0.60, 0.63), 0.92, 0.32, img_shield_n, 0.55),
        "expansion_tank": make_mat("US_ExpansionPolymer", (0.64, 0.59, 0.48), 0.0, 0.38),
        "anodized_damper": make_mat("US_AnodizedDamper", (0.24, 0.19, 0.13), 0.86, 0.28, img_brushed_n, 0.25),
        "coil_spring": make_mat("US_CoilSpring", (0.075, 0.082, 0.095), 0.24, 0.30),
        "chrome": make_mat("US_ChromeSteel", (0.76, 0.79, 0.82), 0.96, 0.14),
        "exhaust": make_mat("US_ExhaustAlloy", (0.26, 0.22, 0.18), 0.78, 0.44, img_cast_n, 0.28),
        "accent_red": make_mat("US_AccentRed", (0.48, 0.025, 0.022), 0.08, 0.32),
    }
    return mats


# ---------------------------------------------------------------------------
# MeshBuilder helper (clean bmesh geometry + material slots + sharp split + UVs)
# ---------------------------------------------------------------------------

class PartBuilder:
    """Accumulates triangulated, UV-mapped mechanical geometry into a single named Blender object."""

    def __init__(self, name: str, mat_lib: dict[str, bpy.types.Material]) -> None:
        self.name = name
        self.mat_lib = mat_lib
        self.bm = bmesh.new()
        self.uv_layer = self.bm.loops.layers.uv.new("UVMap")
        self.tagged_layer = self.bm.faces.layers.int.new("tagged")
        self.mat_names: list[str] = []
        self.mat_index_map: dict[str, int] = {}

    def mat_idx(self, key: str) -> int:
        if key not in self.mat_index_map:
            self.mat_index_map[key] = len(self.mat_names)
            self.mat_names.append(key)
        return self.mat_index_map[key]

    def _tag_faces(self, faces: list[bmesh.types.BMFace], mat_key: str, smooth: bool = True, uv_scale: float = 2.0) -> None:
        mi = self.mat_idx(mat_key)
        tl = self.tagged_layer
        eff = uv_scale * MAT_UV_SCALE.get(mat_key, 1.0)
        for f in faces:
            if not f.is_valid:
                continue
            f.normal_update()
            f.material_index = mi
            f.smooth = smooth
            f[tl] = 1
            n = f.normal
            ax, ay, az = abs(n.x), abs(n.y), abs(n.z)
            for loop in f.loops:
                co = loop.vert.co
                if az >= ax and az >= ay:
                    u, v = co.x * eff, co.y * eff
                elif ax >= ay and ax >= az:
                    u, v = co.y * eff, co.z * eff
                else:
                    u, v = co.x * eff, co.z * eff
                loop[self.uv_layer].uv = (u, v)

    def add_box(
        self,
        center: tuple[float, float, float],
        size: tuple[float, float, float],
        mat_key: str,
        rot_euler: tuple[float, float, float] = (0.0, 0.0, 0.0),
        bevel: float = 0.0,
        bevel_segs: int = 1,
        uv_scale: float = 2.0,
    ) -> None:
        sx, sy, sz = size
        tl = self.tagged_layer
        ret = bmesh.ops.create_cube(self.bm, size=1.0)
        verts = ret["verts"]
        xform = (
            Matrix.Translation(Vector(center))
            @ Euler(rot_euler, "XYZ").to_matrix().to_4x4()
            @ Matrix.Diagonal((sx, sy, sz, 1.0))
        )
        bmesh.ops.transform(self.bm, matrix=xform, verts=verts)
        if bevel > 0.0:
            new_faces = [f for f in self.bm.faces if f[tl] == 0]
            edges = list({e for f in new_faces for e in f.edges})
            bmesh.ops.bevel(
                self.bm,
                geom=edges,
                offset=min(bevel, min(sx, sy, sz) * 0.35),
                offset_type="OFFSET",
                segments=bevel_segs,
                profile=0.5,
                affect="EDGES",
                clamp_overlap=True,
            )
        all_new = [f for f in self.bm.faces if f[tl] == 0]
        self._tag_faces(all_new, mat_key, smooth=(bevel > 0.0), uv_scale=uv_scale)

    def add_prism(
        self,
        p0: tuple[float, float, float],
        p1: tuple[float, float, float],
        r0: float,
        r1: float,
        mat_key: str,
        segs: int = 12,
        cap: bool = True,
        uv_scale: float = 2.5,
    ) -> None:
        v0 = Vector(p0)
        v1 = Vector(p1)
        axis = v1 - v0
        length = axis.length
        if length < 1e-6:
            return
        mid = (v0 + v1) * 0.5
        quat = Vector((0.0, 0.0, 1.0)).rotation_difference(axis.normalized())
        ret = bmesh.ops.create_cone(
            self.bm,
            cap_ends=cap,
            cap_tris=False,
            segments=segs,
            radius1=r0,
            radius2=r1,
            depth=length,
        )
        verts = ret["verts"]
        xform = Matrix.Translation(mid) @ quat.to_matrix().to_4x4()
        bmesh.ops.transform(self.bm, matrix=xform, verts=verts)
        faces = list({f for v in verts for f in v.link_faces})
        self._tag_faces(faces, mat_key, smooth=True, uv_scale=uv_scale)

    def add_rect_strut(
        self,
        p0: tuple[float, float, float],
        p1: tuple[float, float, float],
        width: float,
        thickness: float,
        mat_key: str,
        up_hint: tuple[float, float, float] = (0.0, 0.0, 1.0),
        bevel: float = 0.002,
    ) -> None:
        v0, v1 = Vector(p0), Vector(p1)
        d = v1 - v0
        length = d.length
        if length < 1e-6:
            return
        z_ax = d.normalized()
        up = Vector(up_hint)
        if abs(z_ax.dot(up)) > 0.96:
            up = Vector((1.0, 0.0, 0.0))
        x_ax = up.cross(z_ax).normalized()
        y_ax = z_ax.cross(x_ax).normalized()
        rot = Matrix((
            (x_ax.x, y_ax.x, z_ax.x, 0.0),
            (x_ax.y, y_ax.y, z_ax.y, 0.0),
            (x_ax.z, y_ax.z, z_ax.z, 0.0),
            (0.0, 0.0, 0.0, 1.0),
        ))
        ret = bmesh.ops.create_cube(self.bm, size=1.0)
        verts = ret["verts"]
        xform = Matrix.Translation((v0 + v1) * 0.5) @ rot @ Matrix.Diagonal((width, thickness, length, 1.0))
        bmesh.ops.transform(self.bm, matrix=xform, verts=verts)
        tl = self.tagged_layer
        if bevel > 0.0:
            new_faces = [f for f in self.bm.faces if f[tl] == 0]
            edges = list({e for f in new_faces for e in f.edges})
            bmesh.ops.bevel(
                self.bm,
                geom=edges,
                offset=min(bevel, min(width, thickness) * 0.32),
                offset_type="OFFSET",
                segments=1,
                profile=0.5,
                affect="EDGES",
                clamp_overlap=True,
            )
        all_new = [f for f in self.bm.faces if f[tl] == 0]
        self._tag_faces(all_new, mat_key, smooth=False, uv_scale=2.5)

    def add_tube(
        self,
        points: list[tuple[float, float, float]],
        radii: float | list[float],
        mat_key: str,
        segs: int = 10,
        cap_ends: bool = True,
        uv_scale: float = 3.0,
    ) -> None:
        if len(points) < 2:
            return
        pts = [Vector(p) for p in points]
        r_list = [radii] * len(pts) if isinstance(radii, (int, float)) else list(radii)
        rings: list[list[bmesh.types.BMVert]] = []
        prev_u: Vector | None = None
        for i, p in enumerate(pts):
            if i == 0:
                t = (pts[1] - pts[0]).normalized()
            elif i == len(pts) - 1:
                t = (pts[-1] - pts[-2]).normalized()
            else:
                t = (pts[i + 1] - pts[i - 1]).normalized()
            if t.length < 1e-6:
                t = Vector((1.0, 0.0, 0.0))
            if prev_u is None:
                ref = Vector((0.0, 0.0, 1.0)) if abs(t.z) < 0.92 else Vector((1.0, 0.0, 0.0))
                u_ax = t.cross(ref).normalized()
            else:
                u_ax = (prev_u - t * prev_u.dot(t))
                if u_ax.length < 1e-5:
                    ref = Vector((0.0, 0.0, 1.0)) if abs(t.z) < 0.92 else Vector((1.0, 0.0, 0.0))
                    u_ax = t.cross(ref)
                u_ax.normalize()
            v_ax = t.cross(u_ax).normalized()
            prev_u = u_ax
            r = float(r_list[i])
            ring = []
            for s in range(segs):
                ang = (2.0 * math.pi * s) / segs
                pos = p + (u_ax * math.cos(ang) + v_ax * math.sin(ang)) * r
                ring.append(self.bm.verts.new(pos))
            rings.append(ring)

        mi = self.mat_idx(mat_key)
        eff = uv_scale * MAT_UV_SCALE.get(mat_key, 1.0)
        faces: list[bmesh.types.BMFace] = []
        cum_len = [0.0]
        for i in range(1, len(pts)):
            cum_len.append(cum_len[-1] + (pts[i] - pts[i - 1]).length)
        for i in range(len(rings) - 1):
            r0, r1 = rings[i], rings[i + 1]
            v0_uv, v1_uv = cum_len[i] * eff, cum_len[i + 1] * eff
            for s in range(segs):
                sn = (s + 1) % segs
                f = self.bm.faces.new((r0[s], r0[sn], r1[sn], r1[s]))
                f.material_index = mi
                f.smooth = True
                f[self.tagged_layer] = 1
                u0_uv, u1_uv = (s / segs) * 2.0 * MAT_UV_SCALE.get(mat_key, 1.0), ((s + 1) / segs) * 2.0 * MAT_UV_SCALE.get(mat_key, 1.0)
                uvs = [(u0_uv, v0_uv), (u1_uv, v0_uv), (u1_uv, v1_uv), (u0_uv, v1_uv)]
                for loop, uv in zip(f.loops, uvs):
                    loop[self.uv_layer].uv = uv
                faces.append(f)

        if cap_ends:
            for ring, flip in ((rings[0], True), (rings[-1], False)):
                verts_cap = list(reversed(ring)) if flip else list(ring)
                f = self.bm.faces.new(verts_cap)
                f.material_index = mi
                f.smooth = False
                f[self.tagged_layer] = 1
                for s, loop in enumerate(f.loops):
                    ang = 2.0 * math.pi * s / segs
                    loop[self.uv_layer].uv = (0.5 + 0.5 * math.cos(ang), 0.5 + 0.5 * math.sin(ang))
                faces.append(f)

    def add_swept_profile(
        self,
        centers: list[tuple[float, float, float]],
        profile_2d: list[tuple[float, float]],
        mat_key: str,
        up_vec: tuple[float, float, float] = (0.0, 0.0, 1.0),
        cap_ends: bool = True,
        uv_scale: float = 2.0,
    ) -> None:
        """Sweep a closed 2D (local_right, local_up) cross-section along a 3D spine."""
        pts = [Vector(c) for c in centers]
        up_ref = Vector(up_vec).normalized()
        rings: list[list[bmesh.types.BMVert]] = []
        n_prof = len(profile_2d)
        for i, p in enumerate(pts):
            if i == 0:
                t = (pts[1] - pts[0]).normalized()
            elif i == len(pts) - 1:
                t = (pts[-1] - pts[-2]).normalized()
            else:
                t = (pts[i + 1] - pts[i - 1]).normalized()
            right = t.cross(up_ref)
            if right.length < 1e-5:
                right = Vector((0.0, 1.0, 0.0))
            right.normalize()
            up_loc = right.cross(t).normalized()
            ring = [self.bm.verts.new(p + right * px + up_loc * py) for (px, py) in profile_2d]
            rings.append(ring)

        mi = self.mat_idx(mat_key)
        eff = uv_scale * MAT_UV_SCALE.get(mat_key, 1.0)
        ms = MAT_UV_SCALE.get(mat_key, 1.0)
        cum_len = [0.0]
        for i in range(1, len(pts)):
            cum_len.append(cum_len[-1] + (pts[i] - pts[i - 1]).length)
        for i in range(len(rings) - 1):
            r0, r1 = rings[i], rings[i + 1]
            v0, v1 = cum_len[i] * eff, cum_len[i + 1] * eff
            for s in range(n_prof):
                sn = (s + 1) % n_prof
                f = self.bm.faces.new((r0[s], r0[sn], r1[sn], r1[s]))
                f.material_index = mi
                f.smooth = False
                f[self.tagged_layer] = 1
                u0, u1 = (s / n_prof) * ms, ((s + 1) / n_prof) * ms
                for loop, uv in zip(f.loops, [(u0, v0), (u1, v0), (u1, v1), (u0, v1)]):
                    loop[self.uv_layer].uv = uv
        if cap_ends:
            for ring, flip in ((rings[0], True), (rings[-1], False)):
                verts_cap = list(reversed(ring)) if flip else list(ring)
                f = self.bm.faces.new(verts_cap)
                f.material_index = mi
                f.smooth = False
                f[self.tagged_layer] = 1
                for loop in f.loops:
                    loop[self.uv_layer].uv = (loop.vert.co.x * uv_scale, loop.vert.co.z * uv_scale)

    def add_coil_spring(
        self,
        p_bottom: tuple[float, float, float],
        p_top: tuple[float, float, float],
        coil_radius: float,
        wire_radius: float,
        turns: float,
        mat_key: str,
        steps_per_turn: int = 12,
        wire_segs: int = 6,
    ) -> None:
        v0, v1 = Vector(p_bottom), Vector(p_top)
        axis = v1 - v0
        length = axis.length
        z_ax = axis.normalized()
        ref = Vector((1.0, 0.0, 0.0)) if abs(z_ax.x) < 0.9 else Vector((0.0, 1.0, 0.0))
        x_ax = z_ax.cross(ref).normalized()
        y_ax = z_ax.cross(x_ax).normalized()
        total_steps = max(8, int(round(turns * steps_per_turn)))
        pts = []
        for i in range(total_steps + 1):
            t = i / total_steps
            ang = 2.0 * math.pi * turns * t
            # Flatten first/last 0.25 turn slightly for seated perches
            z_t = t
            pos = v0 + z_ax * (length * z_t) + (x_ax * math.cos(ang) + y_ax * math.sin(ang)) * coil_radius
            pts.append((pos.x, pos.y, pos.z))
        self.add_tube(pts, wire_radius, mat_key, segs=wire_segs, cap_ends=True, uv_scale=4.0)

    def add_washer_ring(
        self,
        center: tuple[float, float, float],
        axis_dir: tuple[float, float, float],
        r_inner: float,
        r_outer: float,
        thickness: float,
        mat_key: str,
        segs: int = 24,
        arc_start: float = 0.0,
        arc_end: float = 2.0 * math.pi,
    ) -> None:
        """Create an annular ring or partial arc (e.g. brake dust shield, fan shroud ring)."""
        c = Vector(center)
        z_ax = Vector(axis_dir).normalized()
        ref = Vector((1.0, 0.0, 0.0)) if abs(z_ax.x) < 0.9 else Vector((0.0, 1.0, 0.0))
        x_ax = z_ax.cross(ref).normalized()
        y_ax = z_ax.cross(x_ax).normalized()
        closed = abs((arc_end - arc_start) - 2.0 * math.pi) < 1e-4
        n = segs if closed else segs + 1
        half_t = thickness * 0.5
        rings = [[], [], [], []]  # inner_back, outer_back, outer_front, inner_front
        for i in range(n):
            ang = arc_start + (arc_end - arc_start) * (i / segs)
            d = x_ax * math.cos(ang) + y_ax * math.sin(ang)
            rings[0].append(self.bm.verts.new(c + d * r_inner - z_ax * half_t))
            rings[1].append(self.bm.verts.new(c + d * r_outer - z_ax * half_t))
            rings[2].append(self.bm.verts.new(c + d * r_outer + z_ax * half_t))
            rings[3].append(self.bm.verts.new(c + d * r_inner + z_ax * half_t))
        mi = self.mat_idx(mat_key)
        faces: list[bmesh.types.BMFace] = []
        count = segs if closed else segs
        for i in range(count):
            inext = (i + 1) % segs if closed else i + 1
            quads = [
                (rings[0][i], rings[0][inext], rings[1][inext], rings[1][i]),  # back
                (rings[1][i], rings[1][inext], rings[2][inext], rings[2][i]),  # outer
                (rings[2][i], rings[2][inext], rings[3][inext], rings[3][i]),  # front
                (rings[3][i], rings[3][inext], rings[0][inext], rings[0][i]),  # inner
            ]
            for q in quads:
                f = self.bm.faces.new(q)
                faces.append(f)
        if not closed:
            faces.append(self.bm.faces.new((rings[0][0], rings[1][0], rings[2][0], rings[3][0])))
            faces.append(self.bm.faces.new((rings[3][-1], rings[2][-1], rings[1][-1], rings[0][-1])))
        self._tag_faces(faces, mat_key, smooth=True, uv_scale=3.0)

    def finalize(self, parent: bpy.types.Object, extras: dict[str, Any]) -> bpy.types.Object:
        # Recalculate outward normals, split sharp edges (>38 deg) for crisp glTF shading, and triangulate
        bmesh.ops.recalc_face_normals(self.bm, faces=self.bm.faces)
        # Remove any tiny degenerate faces
        deg = [f for f in self.bm.faces if f.calc_area() < 1e-9]
        if deg:
            bmesh.ops.delete(self.bm, geom=deg, context="FACES")

        sharp_edges = []
        thresh = math.radians(38.0)
        for e in self.bm.edges:
            if len(e.link_faces) == 2:
                f0, f1 = e.link_faces
                if (not f0.smooth) or (not f1.smooth) or (e.calc_face_angle(0.0) > thresh):
                    sharp_edges.append(e)
        if sharp_edges:
            bmesh.ops.split_edges(self.bm, edges=sharp_edges)

        bmesh.ops.triangulate(self.bm, faces=self.bm.faces, quad_method="BEAUTY", ngon_method="BEAUTY")

        # Validate no zero-area triangles after triangulation
        deg2 = [f for f in self.bm.faces if f.calc_area() < 1e-10]
        if deg2:
            bmesh.ops.delete(self.bm, geom=deg2, context="FACES")

        mesh = bpy.data.meshes.new(self.name)
        self.bm.to_mesh(mesh)
        self.bm.free()

        for mk in self.mat_names:
            mesh.materials.append(self.mat_lib[mk])
        mesh.update()

        obj = bpy.data.objects.new(self.name, mesh)
        bpy.context.scene.collection.objects.link(obj)
        obj.parent = parent
        for k, val in extras.items():
            obj[k] = val
        return obj


# ---------------------------------------------------------------------------
# 1. FRONT BAY (revealZone="front")
# ---------------------------------------------------------------------------

def build_front_crash_beam_and_rails(parent: bpy.types.Object, mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """Front extruded aluminum crash beam, corrugated crush cans, longitudinal frame rails & subframe."""
    pb = PartBuilder("Front_CrashBeam_And_Rails", mats)

    # 1a. Curved extruded aluminum front crash beam (strictly behind bumper X_min=2.29..2.32 & below grille Z=0.59)
    # Profile: flanged C-box extrusion (local_right=+X forward, local_up=+Z)
    beam_profile = [
        (-0.026, -0.056),
        (+0.024, -0.052),
        (+0.028, -0.036),
        (+0.028, +0.036),
        (+0.024, +0.052),
        (-0.026, +0.056),
        (-0.026, +0.042),
        (-0.012, +0.038),
        (-0.012, -0.038),
        (-0.026, -0.042),
    ]
    spine_pts = []
    for i in range(13):
        t = -1.0 + 2.0 * (i / 12.0)
        y = t * 0.64
        # Smooth aerodynamic sweep back toward the bumper corners
        x = 2.255 - 0.085 * (t * t)
        spine_pts.append((x, y, 0.495))
    pb.add_swept_profile(spine_pts, beam_profile, "brushed_alu", up_vec=(0.0, 0.0, 1.0), cap_ends=True, uv_scale=2.5)

    # Longitudinal reinforcing rib strip along crash beam front face
    rib_pts = [(2.283 - 0.085 * ((-1.0 + 2.0 * i / 12.0) ** 2), (-1.0 + 2.0 * i / 12.0) * 0.56, 0.495) for i in range(13)]
    pb.add_tube(rib_pts, 0.008, "brushed_alu", segs=6, cap_ends=True)

    # Tow-hook threaded boss on front right of crash beam
    pb.add_prism((2.23, -0.34, 0.495), (2.285, -0.34, 0.495), 0.020, 0.020, "gunmetal_steel", segs=12)
    pb.add_prism((2.280, -0.34, 0.495), (2.287, -0.34, 0.495), 0.011, 0.011, "ecoat_steel", segs=10)

    # 1b. Left & Right energy-absorbing crush cans + mounting flange plates + bolts
    for sgn in (1.0, -1.0):
        y_rail = sgn * 0.435
        # Front mounting plate welded to crash beam
        pb.add_box((2.200, y_rail, 0.495), (0.012, 0.112, 0.128), "ecoat_steel", bevel=0.002)
        # Corrugated octagonal crush can (4 accordion bellows segments)
        can_pts = [
            (2.194, y_rail, 0.495),
            (2.165, y_rail, 0.495),
            (2.145, y_rail, 0.495),
            (2.125, y_rail, 0.495),
            (2.105, y_rail, 0.495),
            (2.085, y_rail, 0.495),
            (2.055, y_rail, 0.495),
            (2.025, y_rail, 0.495),
        ]
        can_rad = [0.052, 0.045, 0.052, 0.044, 0.052, 0.044, 0.052, 0.054]
        pb.add_tube(can_pts, can_rad, "ecoat_steel", segs=8, cap_ends=True, uv_scale=3.0)
        # Rear flange plate bolted to front frame rail
        pb.add_box((2.018, y_rail, 0.495), (0.014, 0.126, 0.142), "ecoat_steel", bevel=0.002)
        for dy in (-0.044, 0.044):
            for dz in (-0.050, 0.050):
                pb.add_prism((2.025, y_rail + dy, 0.495 + dz), (2.036, y_rail + dy, 0.495 + dz), 0.007, 0.007, "chrome", segs=6)

        # 1c. Longitudinal boxed front frame rail (crush can back to firewall X=1.15)
        # Steps down slightly toward firewall as real sports-car chassis rails do
        rail_pts = [
            (2.012, y_rail, 0.485),
            (1.880, y_rail, 0.460),
            (1.680, y_rail, 0.415),
            (1.420, y_rail, 0.375),
            (1.155, y_rail, 0.345),
        ]
        rail_prof = [(-0.042, -0.052), (+0.042, -0.052), (+0.042, +0.052), (-0.042, +0.052)]
        pb.add_swept_profile(rail_pts, rail_prof, "ecoat_steel", up_vec=(0.0, 0.0, 1.0), cap_ends=True)

        # Rail outer weld flange & lightening bosses
        pb.add_box((1.58, y_rail + sgn * 0.044, 0.40), (0.72, 0.010, 0.036), "ecoat_steel")
        # Engine mount pedestal on inner face of frame rail
        pb.add_box((1.55, y_rail - sgn * 0.068, 0.385), (0.11, 0.075, 0.065), "cast_alu", bevel=0.004)
        pb.add_prism((1.55, y_rail - sgn * 0.075, 0.418), (1.55, y_rail - sgn * 0.075, 0.455), 0.028, 0.024, "rubber", segs=10)

        # Lower front subframe rail (below frame rail, Z=0.255..0.305, carrying lower A-arms)
        pb.add_rect_strut((1.88, y_rail, 0.275), (1.24, y_rail, 0.265), 0.065, 0.044, "gunmetal_steel", bevel=0.003)
        # Vertical subframe-to-rail shear mounts
        pb.add_prism((1.82, y_rail, 0.295), (1.82, y_rail, 0.415), 0.024, 0.026, "cast_alu", segs=10)
        pb.add_prism((1.30, y_rail, 0.285), (1.30, y_rail, 0.335), 0.024, 0.026, "cast_alu", segs=10)

    # 1d. Front lower subframe crossmembers (under engine front & rear, Z>=0.245 strictly above underbody Z=0.197)
    pb.add_box((1.78, 0.0, 0.265), (0.082, 0.88, 0.042), "gunmetal_steel", bevel=0.003)
    pb.add_box((1.36, 0.0, 0.262), (0.088, 0.88, 0.042), "gunmetal_steel", bevel=0.003)
    # Front anti-roll bar spanning across subframe
    arb_pts = [
        (1.74, -0.52, 0.295),
        (1.77, -0.42, 0.305),
        (1.78, -0.18, 0.300),
        (1.78, +0.18, 0.300),
        (1.77, +0.42, 0.305),
        (1.74, +0.52, 0.295),
    ]
    pb.add_tube(arb_pts, 0.013, "coil_spring", segs=8, cap_ends=True)
    # Steering rack housing behind front axle (X=1.64, Z=0.292)
    pb.add_prism((1.64, -0.45, 0.292), (1.64, +0.45, 0.292), 0.024, 0.024, "cast_alu", segs=12)
    pb.add_prism((1.64, +0.34, 0.292), (1.58, +0.36, 0.365), 0.026, 0.020, "cast_alu", segs=10)  # pinion tower

    return pb.finalize(
        parent,
        {
            "revealZone": "front",
            "deformWithCrashGrid": True,
            "componentGroup": "crash_beam_and_frame_rails",
        },
    )


def build_front_radiator_and_core_support(parent: bpy.types.Object, mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """Upper/lower radiator core support, finned radiator core, AC condenser, dual cooling fans, hoses & expansion tank."""
    pb = PartBuilder("Front_Radiator_And_CoreSupport", mats)

    # 2a. Upper radiator core support / slam panel (swept gently to match nose, Z=0.77..0.81, safely below hood Z>=0.846)
    slam_pts = []
    for i in range(11):
        t = -1.0 + 2.0 * (i / 10.0)
        y = t * 0.67
        x = 2.135 - 0.060 * (t * t)
        slam_pts.append((x, y, 0.785))
    slam_prof = [(-0.056, -0.018), (+0.052, -0.018), (+0.058, +0.010), (+0.036, +0.020), (-0.044, +0.020), (-0.056, +0.008)]
    pb.add_swept_profile(slam_pts, slam_prof, "ecoat_steel", up_vec=(0.0, 0.0, 1.0), cap_ends=True)

    # Central hood-latch mechanism housing & striker catch on slam panel
    pb.add_box((2.145, 0.0, 0.782), (0.072, 0.115, 0.054), "gunmetal_steel", bevel=0.003)
    pb.add_box((2.145, 0.0, 0.808), (0.042, 0.055, 0.012), "chrome", bevel=0.001)
    # Brushed spec/warning placard riveted to slam panel right side
    pb.add_box((2.125, -0.26, 0.806), (0.048, 0.13, 0.004), "brushed_alu")
    # Hood rubber bump stops on L/R slam panel
    for sgn in (1.0, -1.0):
        pb.add_prism((2.115, sgn * 0.44, 0.804), (2.115, sgn * 0.44, 0.822), 0.014, 0.012, "rubber", segs=10)
        # Diagonal gusset braces from slam panel back to inner aprons
        pb.add_rect_strut((2.10, sgn * 0.50, 0.785), (1.96, sgn * 0.57, 0.795), 0.032, 0.016, "ecoat_steel")
        # Radiator support vertical side uprights
        pb.add_box((2.085, sgn * 0.495, 0.535), (0.068, 0.042, 0.50), "ecoat_steel", bevel=0.003)
        # Stamped headlight carrier mounting bracket extending from upright cleanly behind Light_head_L/R (X<=2.28 < 2.303!)
        pb.add_box((2.175, sgn * 0.595, 0.685), (0.165, 0.165, 0.018), "ecoat_steel", bevel=0.002)
        pb.add_box((2.245, sgn * 0.620, 0.685), (0.022, 0.195, 0.125), "ecoat_steel", bevel=0.003)
        pb.add_rect_strut((2.10, sgn * 0.51, 0.55), (2.23, sgn * 0.61, 0.64), 0.022, 0.014, "ecoat_steel")
        # Upper radiator isolation rubber brackets
        pb.add_box((2.085, sgn * 0.34, 0.770), (0.055, 0.052, 0.024), "rubber", bevel=0.002)

    # Lower radiator core support crossmember
    pb.add_box((2.085, 0.0, 0.278), (0.078, 1.04, 0.044), "ecoat_steel", bevel=0.003)
    # Auxiliary lower engine-oil / transmission cooler mounted ahead of lower core support (behind lower bumper grille)
    pb.add_box((2.175, 0.0, 0.335), (0.024, 0.52, 0.095), "radiator_core", uv_scale=4.0)
    for sgn in (1.0, -1.0):
        pb.add_box((2.175, sgn * 0.270, 0.335), (0.030, 0.024, 0.102), "brushed_alu", bevel=0.002)
        pb.add_rect_strut((2.175, sgn * 0.26, 0.335), (2.10, sgn * 0.34, 0.295), 0.018, 0.012, "ecoat_steel")
        pb.add_tube([(2.16, sgn * 0.27, 0.365), (2.06, sgn * 0.32, 0.360), (1.92, sgn * 0.25, 0.350)], 0.007, "braided", segs=6)

    # 2b. Finned Radiator Core + End Tanks + Headers + Physical Cooling Tube Bars
    # Main finned core block
    pb.add_box((2.082, 0.0, 0.530), (0.042, 0.84, 0.435), "radiator_core", uv_scale=3.0)
    # Physical horizontal tube/fin louver relief ribs across front & rear core faces for crisp close-up silhouette
    for k in range(13):
        zf = 0.335 + k * 0.0325
        pb.add_box((2.104, 0.0, zf), (0.005, 0.82, 0.005), "brushed_alu")
    # Radiator top & bottom aluminum header channels
    pb.add_box((2.082, 0.0, 0.752), (0.054, 0.88, 0.022), "brushed_alu", bevel=0.002)
    pb.add_box((2.082, 0.0, 0.308), (0.054, 0.88, 0.022), "brushed_alu", bevel=0.002)
    # Left & right composite/cast radiator end tanks
    for sgn in (1.0, -1.0):
        pb.add_box((2.082, sgn * 0.445, 0.530), (0.062, 0.052, 0.468), "composite", bevel=0.008, bevel_segs=2)
        # Aluminum crimp-tab seam strips clamping end tanks to core
        pb.add_box((2.082, sgn * 0.420, 0.530), (0.058, 0.010, 0.455), "brushed_alu")
    # Pressurized aluminum radiator filler neck & cap on top-right
    pb.add_prism((2.082, -0.36, 0.760), (2.082, -0.36, 0.790), 0.022, 0.022, "brushed_alu", segs=12)
    pb.add_prism((2.082, -0.36, 0.790), (2.082, -0.36, 0.802), 0.027, 0.027, "chrome", segs=12)

    # 2c. Forward AC Condenser Core + Receiver-Dryer Canister + Aluminum AC Hard Lines
    pb.add_box((2.132, 0.0, 0.515), (0.018, 0.78, 0.385), "radiator_core", uv_scale=4.0)
    pb.add_prism((2.132, +0.41, 0.335), (2.132, +0.41, 0.695), 0.022, 0.022, "brushed_alu", segs=12)
    pb.add_box((2.132, -0.398, 0.515), (0.024, 0.022, 0.395), "brushed_alu", bevel=0.002)
    # Thin aluminum AC hard line sweeping along right apron back to firewall
    ac_line = [
        (2.12, -0.39, 0.66),
        (2.04, -0.49, 0.69),
        (1.80, -0.54, 0.73),
        (1.45, -0.55, 0.72),
        (1.17, -0.42, 0.66),
    ]
    pb.add_tube(ac_line, 0.007, "brushed_alu", segs=6, cap_ends=True)

    # 2d. Dual Cooling Fan Shroud + Two 7-Blade Axial Fans (mounted on engine side X=2.015..2.058)
    # Perimeter shroud frame (top, bottom, left, right, center divider)
    pb.add_box((2.045, 0.0, 0.725), (0.032, 0.82, 0.044), "composite", bevel=0.003)
    pb.add_box((2.045, 0.0, 0.335), (0.032, 0.82, 0.044), "composite", bevel=0.003)
    pb.add_box((2.045, +0.395, 0.530), (0.032, 0.042, 0.36), "composite", bevel=0.003)
    pb.add_box((2.045, -0.395, 0.530), (0.032, 0.042, 0.36), "composite", bevel=0.003)
    pb.add_box((2.045, 0.0, 0.530), (0.032, 0.044, 0.36), "composite", bevel=0.003)

    for fy in (+0.205, -0.205):
        fc = (2.032, fy, 0.530)
        # Circular shroud duct ring
        pb.add_washer_ring(fc, (1.0, 0.0, 0.0), 0.165, 0.184, 0.038, "composite", segs=24)
        # Central brushless fan motor hub + rear cap
        pb.add_prism((2.054, fy, 0.530), (2.008, fy, 0.530), 0.048, 0.044, "gunmetal_steel", segs=14)
        pb.add_prism((2.010, fy, 0.530), (2.002, fy, 0.530), 0.034, 0.030, "brushed_alu", segs=12)
        # 3 radial stator support struts holding motor to shroud ring
        for k in range(3):
            ang = math.radians(k * 120.0 + 30.0)
            p_in = (2.018, fy + math.cos(ang) * 0.044, 0.530 + math.sin(ang) * 0.044)
            p_out = (2.022, fy + math.cos(ang) * 0.172, 0.530 + math.sin(ang) * 0.172)
            pb.add_rect_strut(p_in, p_out, 0.012, 0.010, "composite", up_hint=(1.0, 0.0, 0.0), bevel=0.001)
        # 7 pitched curved fan blades
        for b in range(7):
            ang = math.radians(b * (360.0 / 7.0) + (18.0 if fy < 0 else 0.0))
            r_mid = 0.105
            by = fy + math.cos(ang) * r_mid
            bz = 0.530 + math.sin(ang) * r_mid
            # Blade angled 28 deg into airflow around its radial axis
            # Create via small twisted box positioned radially
            rad_dir = Vector((0.0, math.cos(ang), math.sin(ang)))
            tan_dir = Vector((0.0, -math.sin(ang), math.cos(ang)))
            pitch = math.radians(28.0)
            chord_dir = (tan_dir * math.cos(pitch) + Vector((1.0, 0.0, 0.0)) * math.sin(pitch)).normalized()
            thick_dir = rad_dir.cross(chord_dir).normalized()
            rot_m = Matrix((
                (rad_dir.x, chord_dir.x, thick_dir.x, 0.0),
                (rad_dir.y, chord_dir.y, thick_dir.y, 0.0),
                (rad_dir.z, chord_dir.z, thick_dir.z, 0.0),
                (0.0, 0.0, 0.0, 1.0),
            ))
            ret = bmesh.ops.create_cube(pb.bm, size=1.0)
            bverts = ret["verts"]
            bxform = Matrix.Translation(Vector((2.036, by, bz))) @ rot_m @ Matrix.Diagonal((0.116, 0.038, 0.005, 1.0))
            bmesh.ops.transform(pb.bm, matrix=bxform, verts=bverts)
            bfaces = list({f for v in bverts for f in v.link_faces})
            pb._tag_faces(bfaces, "composite", smooth=True, uv_scale=4.0)

    # 2e. Upper & Lower EPDM Coolant Hoses + Stainless Clamps + Expansion Tank
    upper_hose = [
        (2.055, +0.41, 0.715),
        (1.985, +0.39, 0.735),
        (1.925, +0.29, 0.740),
        (1.860, +0.17, 0.730),
        (1.805, +0.085, 0.714),
        (1.775, +0.070, 0.712),
    ]
    pb.add_tube(upper_hose, 0.022, "rubber", segs=10, cap_ends=True)
    # Stainless worm-gear clamps on upper hose ends (at radiator outlet & engine thermostat neck)
    pb.add_prism((2.042, +0.408, 0.718), (2.056, +0.410, 0.715), 0.025, 0.025, "chrome", segs=12)
    pb.add_prism((1.782, +0.074, 0.713), (1.798, +0.082, 0.714), 0.025, 0.025, "chrome", segs=12)

    lower_hose = [
        (2.055, -0.41, 0.345),
        (1.970, -0.37, 0.348),
        (1.895, -0.26, 0.372),
        (1.845, -0.15, 0.425),
    ]
    pb.add_tube(lower_hose, 0.022, "rubber", segs=10, cap_ends=True)
    pb.add_prism((2.040, -0.406, 0.345), (2.055, -0.410, 0.345), 0.025, 0.025, "chrome", segs=12)

    # Pressurized Coolant Expansion Tank on left inner apron (X=1.26..1.42, Y=+0.41..+0.53, Z=0.69..0.81)
    pb.add_box((1.34, +0.47, 0.748), (0.165, 0.118, 0.105), "expansion_tank", bevel=0.020, bevel_segs=2)
    # Mid-seam molding flange + mounting bracket
    pb.add_box((1.34, +0.47, 0.748), (0.172, 0.125, 0.009), "expansion_tank")
    pb.add_box((1.34, +0.54, 0.725), (0.12, 0.022, 0.065), "ecoat_steel", bevel=0.002)
    # Black threaded pressure cap on top of tank
    pb.add_prism((1.35, +0.465, 0.798), (1.35, +0.465, 0.822), 0.026, 0.026, "composite", segs=14)
    pb.add_prism((1.35, +0.465, 0.820), (1.35, +0.465, 0.828), 0.029, 0.029, "composite", segs=14)
    # Braided coolant bleed line from expansion tank to radiator upper-left
    bleed_line = [
        (1.42, +0.45, 0.780),
        (1.60, +0.49, 0.785),
        (1.84, +0.49, 0.778),
        (2.04, +0.43, 0.745),
    ]
    pb.add_tube(bleed_line, 0.0065, "braided", segs=8, cap_ends=True)

    return pb.finalize(
        parent,
        {
            "revealZone": "front",
            "deformWithCrashGrid": True,
            "componentGroup": "radiator_and_core_support",
            "radiatorAnchor": bl_to_gltf_vec(RADIATOR_ANCHOR_BL),
        },
    )


def build_front_v8_engine_and_intake(parent: bpy.types.Object, mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """Longitudinal 90-deg V8 engine block, heads, finned valve covers, intake plenum/cover, exhaust headers, pulleys & airbox."""
    pb = PartBuilder("Front_V8_Engine_And_Intake", mats)

    # 3a. Cast Aluminum Oil Pan + Lower V8 Crankcase Block + Front Timing Cover + Rear Bellhousing Stub
    pb.add_box((1.50, 0.0, 0.305), (0.58, 0.25, 0.095), "cast_alu", bevel=0.012, bevel_segs=2)
    # Finned oil sump cooling ribs on underside/sides
    for k in range(5):
        pb.add_box((1.34 + k * 0.08, 0.0, 0.258), (0.012, 0.22, 0.012), "cast_alu")
    # Main V8 lower block casting
    pb.add_box((1.51, 0.0, 0.445), (0.60, 0.31, 0.21), "cast_alu", bevel=0.014, bevel_segs=2)
    # Front aluminum timing chain cover
    pb.add_box((1.825, 0.0, 0.510), (0.055, 0.29, 0.32), "cast_alu", bevel=0.012, bevel_segs=2)
    # Rear transmission bellhousing taper toward firewall tunnel
    pb.add_prism((1.21, 0.0, 0.395), (1.155, 0.0, 0.395), 0.165, 0.135, "cast_alu", segs=16)

    # 3b. Left & Right 45-deg Cylinder Banks, Finned Valve Covers, Ignition Coils, Fuel Rails & Exhaust Headers
    # Negative roll for +Y left bank tilts the bank top OUTWARD (+Y), forming a true upward-opening V8!
    for sgn in (1.0, -1.0):
        roll = -sgn * math.radians(38.0)
        rot_m = Euler((roll, 0.0, 0.0), "XYZ").to_matrix()
        head_c = Vector((1.50, sgn * 0.175, 0.585))
        vc_c = Vector((1.50, sgn * 0.228, 0.658))

        def vc_world(dx: float, ly: float, lz: float) -> tuple[float, float, float]:
            p = vc_c + Vector((dx, 0.0, 0.0)) + (rot_m @ Vector((0.0, ly, lz)))
            return (p.x, p.y, p.z)

        # Cylinder head casting (outward-tilted bank)
        pb.add_box((head_c.x, head_c.y, head_c.z), (0.56, 0.145, 0.135), "cast_alu", rot_euler=(roll, 0.0, 0.0), bevel=0.008)
        # Sculpted finned valve cover sitting flush atop outward-tilted cylinder head
        pb.add_box((vc_c.x, vc_c.y, vc_c.z), (0.54, 0.118, 0.072), "gunmetal_steel", rot_euler=(roll, 0.0, 0.0), bevel=0.010, bevel_segs=2)
        # Brushed aluminum machined accent stripes computed in valve cover local frame (flush on both L & R banks!)
        for ly_stripe in (-0.028, +0.028):
            pb.add_box(
                vc_world(0.0, ly_stripe, 0.038),
                (0.50, 0.010, 0.008),
                "brushed_alu",
                rot_euler=(roll, 0.0, 0.0),
            )
        # 4 Ignition coil packs along each outward-angled V8 bank + red coil-boot accent caps
        for ci in range(4):
            dx = -0.19 + ci * 0.125
            pb.add_box(vc_world(dx, 0.0, 0.046), (0.042, 0.044, 0.030), "composite", rot_euler=(roll, 0.0, 0.0), bevel=0.003)
            pb.add_box(vc_world(dx, 0.0, 0.063), (0.026, 0.024, 0.009), "accent_red", rot_euler=(roll, 0.0, 0.0))

        # Billet aluminum fuel rail running along inner valley edge of each bank
        pb.add_prism((1.25, sgn * 0.155, 0.715), (1.76, sgn * 0.155, 0.715), 0.011, 0.011, "brushed_alu", segs=10)
        # 4 fuel injector bosses
        for ci in range(4):
            cx = 1.31 + ci * 0.125
            pb.add_prism((cx, sgn * 0.155, 0.675), (cx, sgn * 0.155, 0.715), 0.008, 0.009, "composite", segs=8)

        # Tubular 4-into-1 exhaust header runners curving from outer head down inside frame rails
        coll = (1.36, sgn * 0.305, 0.385)
        for ci in range(4):
            cx = 1.31 + ci * 0.125
            hdr_pts = [
                (cx, sgn * 0.245, 0.560),
                (cx, sgn * 0.325, 0.540),
                (cx * 0.55 + coll[0] * 0.45, sgn * 0.330, 0.465),
                coll,
            ]
            pb.add_tube(hdr_pts, 0.019, "exhaust", segs=8, cap_ends=True)
        # Exhaust collector & downpipe heading back along transmission tunnel
        pb.add_tube([coll, (1.26, sgn * 0.26, 0.315), (1.16, sgn * 0.20, 0.290)], [0.032, 0.028, 0.026], "exhaust", segs=10)

    # Cast-aluminum thermostat housing & coolant outlet neck bolted to front of intake valley (meets upper_hose!)
    pb.add_box((1.770, +0.065, 0.712), (0.056, 0.062, 0.052), "cast_alu", bevel=0.006)
    pb.add_prism((1.770, +0.065, 0.712), (1.815, +0.088, 0.715), 0.024, 0.023, "cast_alu", segs=12)

    # Braided stainless fuel crossover line connecting L & R fuel rails at rear of intake
    fuel_cross = [
        (1.25, +0.155, 0.715),
        (1.21, +0.110, 0.730),
        (1.20, 0.000, 0.735),
        (1.21, -0.110, 0.730),
        (1.25, -0.155, 0.715),
    ]
    pb.add_tube(fuel_cross, 0.008, "braided", segs=8, cap_ends=True)

    # 3c. Sculpted Center V8 Intake Plenum & Top Engine Cover (Z_max=0.835, cleanly below hood Z>=0.91..0.99)
    # Lower cast aluminum intake valley manifold
    pb.add_box((1.51, 0.0, 0.715), (0.52, 0.25, 0.088), "cast_alu", bevel=0.010)
    # Twin longitudinal sculpted composite intake plenums (dual-plenum V8 aesthetic)
    for sgn in (1.0, -1.0):
        pb.add_box((1.51, sgn * 0.082, 0.778), (0.48, 0.115, 0.072), "composite", bevel=0.018, bevel_segs=2)
        # Machined brushed aluminum longitudinal crest ribs on top cover
        pb.add_box((1.51, sgn * 0.082, 0.816), (0.42, 0.026, 0.010), "brushed_alu", bevel=0.003)
        # Cross-runner intake ribs
        for ci in range(4):
            cx = 1.33 + ci * 0.118
            pb.add_box((cx, sgn * 0.135, 0.752), (0.036, 0.048, 0.034), "cast_alu", bevel=0.004)
    # Center brushed-aluminum Valor V8 spine plate
    pb.add_box((1.51, 0.0, 0.812), (0.44, 0.056, 0.016), "brushed_alu", bevel=0.004)
    # Billet aluminum oil filler cap mounted cleanly on front-left outward-tilted valve cover
    pb.add_prism((1.72, +0.258, 0.688), (1.72, +0.280, 0.716), 0.022, 0.022, "brushed_alu", segs=12)
    pb.add_box((1.72, +0.284, 0.720), (0.042, 0.014, 0.010), "chrome", rot_euler=(-math.radians(38.0), 0.0, 0.0), bevel=0.002)

    # Front electronic throttle body snout at X=1.79
    pb.add_prism((1.74, 0.0, 0.768), (1.825, 0.0, 0.762), 0.046, 0.044, "cast_alu", segs=16)
    pb.add_box((1.79, +0.052, 0.765), (0.044, 0.032, 0.038), "composite", bevel=0.004)  # throttle actuator motor

    # 3d. Front Serpentine Accessory Drive (Pulleys, Alternator, Water Pump, Serpentine Belt)
    # Harmonic balancer crank pulley
    pb.add_prism((1.855, 0.0, 0.405), (1.895, 0.0, 0.405), 0.072, 0.072, "gunmetal_steel", segs=18)
    pb.add_prism((1.893, 0.0, 0.405), (1.902, 0.0, 0.405), 0.022, 0.022, "chrome", segs=6)
    # Water pump pulley
    pb.add_prism((1.855, 0.0, 0.575), (1.892, 0.0, 0.575), 0.054, 0.054, "ecoat_steel", segs=16)
    # Alternator on upper-left front of block (cast aluminum housing + subtle copper winding band + pulley)
    pb.add_prism((1.745, +0.205, 0.610), (1.845, +0.205, 0.610), 0.062, 0.062, "cast_alu", segs=16)
    pb.add_prism((1.780, +0.205, 0.610), (1.810, +0.205, 0.610), 0.059, 0.059, "copper", segs=16)
    pb.add_prism((1.845, +0.205, 0.610), (1.892, +0.205, 0.610), 0.032, 0.032, "brushed_alu", segs=14)
    # AC compressor on lower-right front of block + pulley
    pb.add_prism((1.745, -0.205, 0.440), (1.850, -0.205, 0.440), 0.056, 0.056, "cast_alu", segs=14)
    pb.add_prism((1.850, -0.205, 0.440), (1.892, -0.205, 0.440), 0.044, 0.044, "ecoat_steel", segs=14)
    # Idler pulley on upper-right
    pb.add_prism((1.858, -0.145, 0.595), (1.890, -0.145, 0.595), 0.028, 0.028, "chrome", segs=12)

    # Continuous serpentine belt path looping around pulleys at X=1.874
    belt_loop = [
        (1.874, +0.000, 0.333),
        (1.874, +0.068, 0.390),
        (1.874, +0.234, 0.600),
        (1.874, +0.210, 0.642),
        (1.874, +0.000, 0.629),
        (1.874, -0.148, 0.623),
        (1.874, -0.244, 0.455),
        (1.874, -0.220, 0.398),
        (1.874, -0.068, 0.365),
        (1.874, +0.000, 0.333),
    ]
    belt_prof = [(-0.012, -0.004), (+0.012, -0.004), (+0.012, +0.004), (-0.012, +0.004)]
    pb.add_swept_profile(belt_loop, belt_prof, "rubber", up_vec=(1.0, 0.0, 0.0), cap_ends=False)

    # 3e. Cold-Air Intake Airbox (right front apron Y=-0.35..-0.51, X=1.76..1.98, Z=0.54..0.75) + Corrugated Duct
    pb.add_box((1.88, -0.435, 0.645), (0.21, 0.165, 0.185), "composite", bevel=0.012, bevel_segs=2)
    # Airbox lid ribs & stainless retaining clips
    for k in range(4):
        pb.add_box((1.81 + k * 0.045, -0.435, 0.740), (0.012, 0.145, 0.008), "composite")
    for cx in (1.82, 1.94):
        pb.add_box((cx, -0.352, 0.715), (0.016, 0.010, 0.034), "chrome")
    # Fresh-air ram snorkel feeding airbox from slam panel
    snorkel_pts = [(1.98, -0.435, 0.710), (2.06, -0.400, 0.735), (2.11, -0.320, 0.748)]
    pb.add_tube(snorkel_pts, [0.034, 0.032, 0.030], "composite", segs=10, cap_ends=True)

    # Corrugated black rubber intake duct curving from airbox to front throttle body
    duct_pts = [
        (1.88, -0.355, 0.715),
        (1.89, -0.285, 0.742),
        (1.89, -0.255, 0.746),
        (1.89, -0.225, 0.750),
        (1.89, -0.195, 0.754),
        (1.885, -0.140, 0.758),
        (1.865, -0.065, 0.760),
        (1.822, -0.005, 0.762),
    ]
    duct_rads = [0.042, 0.042, 0.048, 0.041, 0.048, 0.042, 0.043, 0.044]
    pb.add_tube(duct_pts, duct_rads, "rubber", segs=12, cap_ends=True)
    # Stainless intake band clamps
    pb.add_prism((1.88, -0.355, 0.715), (1.885, -0.335, 0.722), 0.046, 0.046, "chrome", segs=14)
    pb.add_prism((1.820, 0.0, 0.762), (1.835, -0.012, 0.762), 0.047, 0.047, "chrome", segs=14)

    return pb.finalize(
        parent,
        {
            "revealZone": "front",
            "deformWithCrashGrid": True,
            "componentGroup": "v8_engine_and_intake",
            "engineBaySteamAnchor": bl_to_gltf_vec(ENGINE_BAY_STEAM_ANCHOR_BL),
        },
    )


def build_front_strut_towers_aprons_firewall(parent: bpy.types.Object, mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """Left/right strut towers, brushed aluminum strut tower brace, inner fender aprons & ribbed firewall bulkhead."""
    pb = PartBuilder("Front_StrutTowers_Aprons_Firewall", mats)

    # 4a. Left & Right Strut/Shock Towers (centered at X=1.554, Y=±0.488, strictly inside wheelhouse liner |Y|=0.583!)
    for sgn in (1.0, -1.0):
        ty = sgn * 0.488
        # Conical stamped e-coat steel tower body rising from rail/apron up to Z=0.810 (max |Y|=0.568 < 0.583)
        pb.add_prism((FRONT_HUB_X, ty, 0.49), (FRONT_HUB_X, ty, 0.805), 0.080, 0.066, "ecoat_steel", segs=18)
        # Cast aluminum upper strut mount ring + 3 studs + central damper piston rod nut
        pb.add_prism((FRONT_HUB_X, ty, 0.805), (FRONT_HUB_X, ty, 0.822), 0.064, 0.058, "cast_alu", segs=18)
        pb.add_prism((FRONT_HUB_X, ty, 0.820), (FRONT_HUB_X, ty, 0.836), 0.020, 0.018, "rubber", segs=12)
        pb.add_prism((FRONT_HUB_X, ty, 0.834), (FRONT_HUB_X, ty, 0.846), 0.011, 0.011, "chrome", segs=6)
        for k in range(3):
            ang = math.radians(k * 120.0 + 30.0)
            sx = FRONT_HUB_X + math.cos(ang) * 0.043
            sy = ty + math.sin(ang) * 0.043
            pb.add_prism((sx, sy, 0.820), (sx, sy, 0.836), 0.0065, 0.0065, "chrome", segs=6)

        # 4b. Inner Fender Aprons / Upper Structural Rails (X=1.24..2.06, |Y|=0.53..0.58, Z=0.80..0.845)
        # Positioned ABOVE the wheelhouse arch (Z_max=0.777) and strictly BELOW the hood (Z_min=0.90..0.95)
        apron_pts = [
            (2.05, sgn * 0.53, 0.790),
            (1.88, sgn * 0.56, 0.812),
            (1.68, sgn * 0.57, 0.828),
            (1.44, sgn * 0.57, 0.836),
            (1.23, sgn * 0.55, 0.842),
        ]
        apron_prof = [(-0.036, -0.022), (+0.036, -0.022), (+0.040, +0.020), (-0.034, +0.020)]
        pb.add_swept_profile(apron_pts, apron_prof, "ecoat_steel", up_vec=(0.0, 0.0, 1.0), cap_ends=True)

        # Inner wheelhouse skirt panels joining firewall -> strut tower -> radiator upright & rail -> apron (zero floating gap!)
        pb.add_box((1.375, sgn * 0.532, 0.625), (0.315, 0.020, 0.415), "ecoat_steel", bevel=0.003)
        pb.add_box((1.835, sgn * 0.525, 0.625), (0.495, 0.020, 0.390), "ecoat_steel", bevel=0.003)
        # Inner gusset bridge tying rear apron skirt seamlessly to firewall outer edge (Y=±0.47..±0.54)
        pb.add_box((1.235, sgn * 0.502, 0.625), (0.042, 0.072, 0.410), "ecoat_steel", bevel=0.002)

    # 4c. Brushed Aluminum Cross-Engine Strut Tower Brace (spanning L & R strut towers behind intake plenum)
    brace_pts = [
        (FRONT_HUB_X, +0.488, 0.830),
        (1.46, +0.40, 0.848),
        (1.36, +0.24, 0.858),
        (1.34, 0.00, 0.860),
        (1.36, -0.24, 0.858),
        (1.46, -0.40, 0.848),
        (FRONT_HUB_X, -0.488, 0.830),
    ]
    brace_prof = [(-0.018, -0.009), (+0.018, -0.009), (+0.014, +0.010), (-0.014, +0.010)]
    pb.add_swept_profile(brace_pts, brace_prof, "brushed_alu", up_vec=(0.0, 0.0, 1.0), cap_ends=True)
    # Clevis brackets bolting brace to strut towers
    for sgn in (1.0, -1.0):
        pb.add_box((FRONT_HUB_X, sgn * 0.488, 0.826), (0.046, 0.046, 0.020), "gunmetal_steel", bevel=0.002)

    # 4d. Firewall Bulkhead (X=1.215..1.238 lower / 1.195..1.215 upper — strictly ahead of Cabin.Fixed & Trim_BODY cowl!)
    pb.add_box((1.225, 0.0, 0.555), (0.022, 0.94, 0.54), "ecoat_steel", bevel=0.004)
    # Upper cowl plenum lip below windshield wiper cowl (Z=0.81..0.85, safely below hood/cowl)
    pb.add_box((1.230, 0.0, 0.832), (0.056, 1.02, 0.032), "ecoat_steel", bevel=0.004)
    # Dimpled aluminum thermal heat shield across center firewall behind V8
    pb.add_box((1.239, 0.0, 0.540), (0.008, 0.64, 0.42), "heat_shield", uv_scale=4.0)
    # Stamped vertical firewall stiffening ribs
    for ry in (-0.38, -0.20, 0.0, +0.20, +0.38):
        pb.add_box((1.240, ry, 0.555), (0.014, 0.022, 0.48), "ecoat_steel", bevel=0.002)

    # Vacuum Brake Booster Drum + Cast Aluminum Master Cylinder + Brake Fluid Reservoir (driver side Y=+0.38)
    pb.add_prism((1.240, +0.375, 0.685), (1.300, +0.375, 0.685), 0.092, 0.088, "ecoat_steel", segs=18)
    pb.add_prism((1.300, +0.375, 0.685), (1.390, +0.375, 0.685), 0.023, 0.020, "cast_alu", segs=12)
    pb.add_box((1.350, +0.375, 0.732), (0.074, 0.048, 0.058), "expansion_tank", bevel=0.008)
    pb.add_prism((1.350, +0.375, 0.762), (1.350, +0.375, 0.774), 0.017, 0.017, "composite", segs=10)
    # Braided brake lines leaving master cylinder down to ABS modulator block
    for dz in (-0.012, 0.012):
        pb.add_tube(
            [(1.345, +0.355, 0.685 + dz), (1.320, +0.315, 0.635 + dz), (1.280, +0.335, 0.520)],
            0.0045,
            "braided",
            segs=6,
        )
    # ABS Hydraulic Modulator Block below brake booster
    pb.add_box((1.285, +0.365, 0.495), (0.072, 0.082, 0.068), "cast_alu", bevel=0.004)
    pb.add_prism((1.321, +0.365, 0.495), (1.365, +0.365, 0.495), 0.030, 0.030, "ecoat_steel", segs=12)

    # Power Distribution / Fuse & Relay Box on passenger-side firewall apron (Y=-0.42)
    pb.add_box((1.32, -0.425, 0.725), (0.17, 0.125, 0.092), "composite", bevel=0.008)
    pb.add_box((1.32, -0.425, 0.774), (0.15, 0.105, 0.012), "composite", bevel=0.003)
    # Positive jump-start red terminal cover on fuse box
    pb.add_box((1.38, -0.390, 0.783), (0.034, 0.028, 0.016), "accent_red", bevel=0.003)
    # Main engine wiring harness loom across upper firewall
    loom_pts = [
        (1.255, -0.43, 0.785),
        (1.245, -0.24, 0.802),
        (1.245, +0.00, 0.805),
        (1.245, +0.24, 0.802),
        (1.255, +0.43, 0.785),
    ]
    pb.add_tube(loom_pts, 0.014, "rubber", segs=8, cap_ends=True)

    return pb.finalize(
        parent,
        {
            "revealZone": "front",
            "deformWithCrashGrid": True,
            "componentGroup": "strut_towers_aprons_firewall",
        },
    )


# ---------------------------------------------------------------------------
# 2. REAR BAY (revealZone="rear")
# ---------------------------------------------------------------------------

def build_rear_crash_beam_and_trunk_tub(parent: bpy.types.Object, mats: dict[str, bpy.types.Material]) -> bpy.types.Object:
    """Rear curved crash beam, corrugated crush cans, rear body panel & trunk inner tub."""
    pb = PartBuilder("Rear_CrashBeam_And_TrunkTub", mats)

    # 2a. Curved Extruded Aluminum Rear Crash Beam (strictly forward of rear bumper X=-2.366..-2.486, Z=0.44..0.56)
    beam_profile = [
        (-0.024, -0.054),
        (+0.024, -0.050),
        (+0.026, +0.050),
        (-0.024, +0.054),
        (-0.024, +0.040),
        (-0.010, +0.036),
        (-0.010, -0.036),
        (-0.024, -0.040),
    ]
    spine = []
    for i in range(13):
        t = -1.0 + 2.0 * (i / 12.0)
        y = t * 0.62
        # Curve slightly forward at outer corners to clear bumper wrap
        x = -2.315 + 0.080 * (t * t)
        spine.append((x, y, 0.505))
    pb.add_swept_profile(spine, beam_profile, "brushed_alu", up_vec=(0.0, 0.0, 1.0), cap_ends=True, uv_scale=2.5)

    # 2b. Left & Right Rear Corrugated Crush Cans + Mounting Flanges + Rear Frame Rail Stubs
    for sgn in (1.0, -1.0):
        y_rail = sgn * 0.44
        pb.add_box((-2.255, y_rail, 0.505), (0.012, 0.110, 0.122), "ecoat_steel", bevel=0.002)
        can_pts = [
            (-2.248, y_rail, 0.505),
            (-2.222, y_rail, 0.505),
            (-2.202, y_rail, 0.505),
            (-2.182, y_rail, 0.505),
            (-2.162, y_rail, 0.505),
            (-2.138, y_rail, 0.505),
        ]
        can_rads = [0.050, 0.043, 0.050, 0.043, 0.050, 0.052]
        pb.add_tube(can_pts, can_rads, "ecoat_steel", segs=8, cap_ends=True)
        pb.add_box((-2.132, y_rail, 0.505), (0.014, 0.124, 0.136), "ecoat_steel", bevel=0.002)
        for dy in (-0.042, 0.042):
            for dz in (-0.046, 0.046):
                pb.add_prism((-2.144, y_rail + dy, 0.505 + dz), (-2.132, y_rail + dy, 0.505 + dz), 0.007, 0.007, "chrome", segs=6)
        # Rear longitudinal chassis rails running forward to rear subframe/cabin bulkhead
        pb.add_box((-1.93, y_rail, 0.445), (0.40, 0.082, 0.092), "ecoat_steel", bevel=0.004)

    # 2c. Rear Body Bulkhead Panel (behind rear bumper & below tailgate/rear lamps; X=-2.13..-2.10, clearing lamps X=-2.325)
    pb.add_box((-2.118, 0.0, 0.565), (0.024, 1.12, 0.47), "ecoat_steel", bevel=0.004)
    # Upper trunk lip reinforcement channel below tailgate shutline (Z=0.80..0.85, safely below tailgate Z=0.965)
    pb.add_box((-2.118, 0.0, 0.818), (0.068, 1.10, 0.044), "ecoat_steel", bevel=0.004)
    # Central trunk latch striker plate + chrome U-loop catch
    pb.add_box((-2.118, 0.0, 0.842), (0.052, 0.095, 0.014), "gunmetal_steel", bevel=0.002)
    pb.add_tube(
        [(-2.118, -0.022, 0.846), (-2.118, -0.022, 0.870), (-2.118, +0.022, 0.870), (-2.118, +0.022, 0.846)],
        0.0055,
        "chrome",
        segs=8,
        cap_ends=False,
    )
    # Stamped X-beads & cabin pressure relief vent boxes on rear body panel
    for sgn in (1.0, -1.0):
        pb.add_box((-2.132, sgn * 0.45, 0.68), (0.016, 0.13, 0.082), "composite", bevel=0.003)  # pressure vent louver box
        for k in range(3):
            pb.add_box((-2.142, sgn * 0.45, 0.655 + k * 0.024), (0.006, 0.11, 0.008), "rubber")
        # Tail lamp bulkhead wiring grommets + stamped tail-lamp carrier brackets behind Light_tail_L/R (X>=-2.295 > -2.325!)
        pb.add_prism((-2.132, sgn * 0.47, 0.775), (-2.155, sgn * 0.47, 0.775), 0.018, 0.016, "rubber", segs=10)
        pb.add_box((-2.195, sgn * 0.615, 0.815), (0.145, 0.145, 0.018), "ecoat_steel", bevel=0.002)
        pb.add_box((-2.265, sgn * 0.635, 0.815), (0.020, 0.165, 0.105), "ecoat_steel", bevel=0.003)
        pb.add_rect_strut((-2.125, sgn * 0.54, 0.66), (-2.255, sgn * 0.62, 0.78), 0.020, 0.014, "ecoat_steel")
    # Rear cross-brace stiffening ribs on rear panel
    for rz in (0.42, 0.62, 0.74):
        pb.add_box((-2.132, 0.0, rz), (0.012, 0.70, 0.022), "ecoat_steel", bevel=0.002)

    # 2d. Trunk Inner Tub Floor Deck with True Open Recessed Spare-Wheel/Tool Well + Side Walls + Exhaust Heat Shield
    # Perimeter trunk floor deck slabs around an actual open recessed well (X=[-2.05,-1.79], Y=[-0.23,+0.23])!
    pb.add_box((-1.92, +0.390, 0.475), (0.39, 0.320, 0.022), "ecoat_steel", bevel=0.003)  # left deck
    pb.add_box((-1.92, -0.390, 0.475), (0.39, 0.320, 0.022), "ecoat_steel", bevel=0.003)  # right deck
    pb.add_box((-2.082, 0.0, 0.475), (0.068, 0.480, 0.022), "ecoat_steel", bevel=0.003)   # rear deck lip
    pb.add_box((-1.758, 0.0, 0.475), (0.068, 0.480, 0.022), "ecoat_steel", bevel=0.003)   # forward deck lip
    # Raised stiffening floor beads on L/R trunk floor decks
    for ry in (-0.38, -0.29, +0.29, +0.38):
        pb.add_box((-1.92, ry, 0.490), (0.34, 0.020, 0.010), "ecoat_steel")
    # Actual open recessed spare/tool well pan (bottom at Z=0.365 + 4 vertical tub walls rising to deck Z=0.475!)
    pb.add_box((-1.92, 0.0, 0.365), (0.275, 0.475, 0.016), "ecoat_steel")  # recessed bottom floor
    for ry_w in (-0.12, 0.0, +0.12):
        pb.add_box((-1.92, ry_w, 0.376), (0.22, 0.018, 0.008), "ecoat_steel")  # well floor ribs
    pb.add_box((-2.052, 0.0, 0.420), (0.016, 0.475, 0.118), "ecoat_steel")  # well rear wall
    pb.add_box((-1.788, 0.0, 0.420), (0.016, 0.475, 0.118), "ecoat_steel")  # well front wall
    pb.add_box((-1.92, +0.232, 0.420), (0.275, 0.016, 0.118), "ecoat_steel")  # well left wall
    pb.add_box((-1.92, -0.232, 0.420), (0.275, 0.016, 0.118), "ecoat_steel")  # well right wall
    # Threaded central spare-tire hold-down boss at bottom of open well
    pb.add_prism((-1.92, 0.0, 0.372), (-1.92, 0.0, 0.398), 0.020, 0.016, "gunmetal_steel", segs=10)
    pb.add_prism((-1.92, 0.0, 0.396), (-1.92, 0.0, 0.415), 0.008, 0.008, "chrome", segs=8)
    # Dimpled aluminum rear muffler heat shield directly under trunk floor (Z=0.338, clearing underbody Z<=0.29)
    pb.add_box((-2.02, 0.0, 0.338), (0.34, 0.88, 0.008), "heat_shield", uv_scale=4.0)

    # Trunk side inner walls & rear package-shelf/cabin bulkhead separator (at X=-1.725, clearing Cabin.Fixed X=-1.688)
    pb.add_box((-1.725, 0.0, 0.660), (0.022, 1.09, 0.38), "ecoat_steel", bevel=0.004)
    # Diagonal V-brace stiffening struts behind rear cabin bulkhead (sports-coupe chassis bracing)
    for sgn in (1.0, -1.0):
        pb.add_rect_strut((-1.74, 0.0, 0.82), (-1.74, sgn * 0.46, 0.50), 0.024, 0.016, "brushed_alu")
        # Trunk side inner quarter walls (|Y|=0.548, max 0.559 strictly inside Trim_BODY wheelhouse liner 0.583!)
        pb.add_box((-1.92, sgn * 0.548, 0.650), (0.39, 0.020, 0.36), "ecoat_steel", bevel=0.004)
        # Rear inner shock-tower dome peeking into trunk forward corners
        pb.add_prism((-1.77, sgn * 0.48, 0.48), (-1.77, sgn * 0.48, 0.72), 0.068, 0.052, "ecoat_steel", segs=14)
        pb.add_prism((-1.77, sgn * 0.48, 0.72), (-1.77, sgn * 0.48, 0.735), 0.034, 0.030, "cast_alu", segs=12)

    # Rear-mounted 12V AGM battery & power distribution block inside right trunk pocket
    pb.add_box((-1.89, -0.39, 0.565), (0.21, 0.145, 0.155), "composite", bevel=0.008)
    pb.add_box((-1.89, -0.39, 0.648), (0.22, 0.026, 0.014), "brushed_alu", bevel=0.002)  # hold-down strap
    pb.add_prism((-1.82, -0.35, 0.645), (-1.82, -0.35, 0.665), 0.014, 0.014, "accent_red", segs=10)
    pb.add_prism((-1.96, -0.35, 0.645), (-1.96, -0.35, 0.665), 0.014, 0.014, "gunmetal_steel", segs=10)

    return pb.finalize(
        parent,
        {
            "revealZone": "rear",
            "deformWithCrashGrid": True,
            "componentGroup": "rear_crash_beam_and_trunk_tub",
        },
    )


# ---------------------------------------------------------------------------
# 3. SUSPENSION / WHEEL WELLS (revealZone="wheel_FL|FR|RL|RR")
# ---------------------------------------------------------------------------

def build_suspension_corner(
    parent: bpy.types.Object,
    mats: dict[str, bpy.types.Material],
    corner: str,
) -> bpy.types.Object:
    """Build detailed double-wishbone suspension, coilover damper, upright/knuckle & steering/axle for one corner."""
    is_front = corner.startswith("F")
    sgn = 1.0 if corner.endswith("L") else -1.0  # +1 = Left (+Y), -1 = Right (-Y)
    hx = FRONT_HUB_X if is_front else REAR_HUB_X
    hy = sgn * (FRONT_HUB_Y if is_front else REAR_HUB_Y)
    hz = FRONT_HUB_Z if is_front else REAR_HUB_Z

    pb = PartBuilder(f"Suspension_{corner}", mats)

    # Clearance envelope verified against v2-rebinned/near/car.glb:
    # - Wheelhouse inner wall (Trim_BODY) sits at |Y| = 0.583 -> stay strictly at |Y| >= 0.594!
    # - Tire inner wall sits at |Y| = 0.661 (front) / 0.657 (rear) for R >= 0.25m
    # - Rim inner barrel sits at |Y| = 0.672 (front) / 0.668 (rear) for R >= 0.20m
    # - Rotor inboard face sits at |Y| = 0.787 (front) / 0.788 (rear), R <= 0.195m (F) / 0.175m (R)
    # - Brake caliper:
    #     Front: trailing X=[1.338, 1.462], |Y|=[0.730, 0.878], Z=[0.218, 0.504]
    #     Rear:  leading  X=[-1.320, -1.200], |Y|=[0.731, 0.873], Z=[0.244, 0.479]

    # 3a. Cast Aluminum Upright / Steering Knuckle (|Y|=0.698..0.772, strictly inside R<=0.175m & clearing caliper!)
    # Central wheel-bearing hub carrier housing directly behind rotor hat
    pb.add_prism((hx, sgn * 0.708, hz), (hx, sgn * 0.774, hz), 0.068, 0.072, "cast_alu", segs=18)
    # Hub center spindle & axle nut recessed cleanly behind rotor hat
    pb.add_prism((hx, sgn * 0.695, hz), (hx, sgn * 0.715, hz), 0.036, 0.038, "gunmetal_steel", segs=12)

    # Upper & lower upright vertical spine arms reaching upper & lower ball joints
    ubj = (hx - (0.010 if is_front else 0.0), sgn * 0.720, hz + 0.148)  # Z=0.508, R=0.148m (<0.20m rim barrel!)
    lbj = (hx + (0.008 if is_front else 0.0), sgn * 0.732, hz - 0.125)  # Z=0.235, R=0.125m (<0.20m rim barrel!)
    pb.add_rect_strut((hx, sgn * 0.722, hz + 0.045), ubj, 0.034, 0.028, "cast_alu", up_hint=(0.0, 1.0, 0.0), bevel=0.004)
    pb.add_rect_strut((hx, sgn * 0.728, hz - 0.045), lbj, 0.038, 0.030, "cast_alu", up_hint=(0.0, 1.0, 0.0), bevel=0.004)

    # Upper & lower ball joint housings + rubber dust boots
    pb.add_prism((ubj[0], ubj[1], ubj[2] - 0.016), (ubj[0], ubj[1], ubj[2] + 0.018), 0.022, 0.020, "gunmetal_steel", segs=12)
    pb.add_prism((ubj[0], ubj[1], ubj[2] + 0.016), (ubj[0], ubj[1], ubj[2] + 0.028), 0.016, 0.011, "rubber", segs=10)
    pb.add_prism((lbj[0], lbj[1], lbj[2] - 0.018), (lbj[0], lbj[1], lbj[2] + 0.016), 0.024, 0.022, "gunmetal_steel", segs=12)
    pb.add_prism((lbj[0], lbj[1], lbj[2] - 0.028), (lbj[0], lbj[1], lbj[2] - 0.016), 0.012, 0.017, "rubber", segs=10)

    # Caliper mounting bracket ears on upright (stopping 8mm inboard of caliper |Y|=0.730 so 0 overlap!)
    cal_dir = -1.0 if is_front else 1.0  # front caliper is -X trailing; rear caliper is +X leading
    for dz_ear in (+0.072, -0.072):
        p_ear_in = (hx + cal_dir * 0.042, sgn * 0.716, hz + dz_ear * 0.65)
        p_ear_out = (hx + cal_dir * 0.115, sgn * 0.716, hz + dz_ear)
        pb.add_rect_strut(p_ear_in, p_ear_out, 0.024, 0.022, "cast_alu", up_hint=(0.0, 1.0, 0.0), bevel=0.003)
        pb.add_prism(
            (p_ear_out[0], sgn * 0.702, p_ear_out[2]),
            (p_ear_out[0], sgn * 0.722, p_ear_out[2]),
            0.010,
            0.010,
            "chrome",
            segs=6,
        )

    # 3b. Stamped E-Coat Steel Brake Dust Shield / Backing Plate (behind rotor at |Y|=0.774, with caliper cutout!)
    # Arc avoids the caliper sector so zero intersection with Brake caliper
    r_shield_out = 0.165 if is_front else 0.156
    if is_front:
        # Caliper is at -X (angle pi in (X, Z) plane); shield covers [-125 deg, +125 deg] around +X
        # In add_washer_ring with axis_dir=(0, sgn, 0), x_ax = z_ax x (1,0,0) = (0,0,-sgn), y_ax = (1,0,0)
        # Let's build dust shield directly with explicit (X, Z) angle for crystal-clear caliper clearance!
        cal_angle = math.pi  # -X
    else:
        cal_angle = 0.0  # +X
    shield_segs = 18
    arc_half = math.radians(122.0)
    a0 = (cal_angle + math.pi) - arc_half
    a1 = (cal_angle + math.pi) + arc_half
    y_sh_in = sgn * 0.772
    y_sh_out = sgn * 0.776
    r_sh_in = 0.072
    r_list_in_a, r_list_out_a, r_list_out_b, r_list_in_b = [], [], [], []
    for i in range(shield_segs + 1):
        ang = a0 + (a1 - a0) * (i / shield_segs)
        cx, cz = math.cos(ang), math.sin(ang)
        r_list_in_a.append(pb.bm.verts.new((hx + cx * r_sh_in, y_sh_in, hz + cz * r_sh_in)))
        r_list_out_a.append(pb.bm.verts.new((hx + cx * r_shield_out, y_sh_in, hz + cz * r_shield_out)))
        r_list_out_b.append(pb.bm.verts.new((hx + cx * r_shield_out, y_sh_out, hz + cz * r_shield_out)))
        r_list_in_b.append(pb.bm.verts.new((hx + cx * r_sh_in, y_sh_out, hz + cz * r_sh_in)))
    sh_faces = []
    for i in range(shield_segs):
        for q in (
            (r_list_in_a[i], r_list_in_a[i + 1], r_list_out_a[i + 1], r_list_out_a[i]),
            (r_list_out_a[i], r_list_out_a[i + 1], r_list_out_b[i + 1], r_list_out_b[i]),
            (r_list_out_b[i], r_list_out_b[i + 1], r_list_in_b[i + 1], r_list_in_b[i]),
            (r_list_in_b[i], r_list_in_b[i + 1], r_list_in_a[i + 1], r_list_in_a[i]),
        ):
            sh_faces.append(pb.bm.faces.new(q))
    sh_faces.append(pb.bm.faces.new((r_list_in_a[0], r_list_out_a[0], r_list_out_b[0], r_list_in_b[0])))
    sh_faces.append(pb.bm.faces.new((r_list_in_b[-1], r_list_out_b[-1], r_list_out_a[-1], r_list_in_a[-1])))
    pb._tag_faces(sh_faces, "ecoat_steel", smooth=True, uv_scale=3.0)

    # 3c. Upper & Lower Forged Aluminum Double-Wishbone A-Arm Control Arms
    # Inner mounting bushings sit at |Y| = 0.602 (strictly outboard of Trim_BODY wheelhouse wall |Y| = 0.583!)
    y_in = sgn * 0.604
    # Upper wishbone A-arm
    u_fwd = (hx + 0.115, y_in, hz + 0.165)
    u_aft = (hx - 0.115, y_in, hz + 0.165)
    pb.add_rect_strut(u_fwd, ubj, 0.022, 0.016, "cast_alu", bevel=0.003)
    pb.add_rect_strut(u_aft, ubj, 0.022, 0.016, "cast_alu", bevel=0.003)
    # Web gusset bridging upper A-arm legs near ball joint
    u_mid_f = (u_fwd[0] * 0.35 + ubj[0] * 0.65, u_fwd[1] * 0.35 + ubj[1] * 0.65, u_fwd[2] * 0.35 + ubj[2] * 0.65)
    u_mid_a = (u_aft[0] * 0.35 + ubj[0] * 0.65, u_aft[1] * 0.35 + ubj[1] * 0.65, u_aft[2] * 0.35 + ubj[2] * 0.65)
    pb.add_rect_strut(u_mid_f, u_mid_a, 0.016, 0.012, "cast_alu", bevel=0.002)
    for mp in (u_fwd, u_aft):
        pb.add_prism((mp[0] - 0.022, mp[1], mp[2]), (mp[0] + 0.022, mp[1], mp[2]), 0.017, 0.017, "gunmetal_steel", segs=10)
        pb.add_prism((mp[0] - 0.025, mp[1], mp[2]), (mp[0] + 0.025, mp[1], mp[2]), 0.011, 0.011, "rubber", segs=10)
        # Stamped e-coat steel subframe clevis mounting ears anchoring bushing barrel toward wheelhouse wall (|Y|>=0.589)
        pb.add_box((mp[0], sgn * 0.594, mp[2]), (0.062, 0.010, 0.044), "ecoat_steel")
        for dx_e in (-0.028, +0.028):
            pb.add_box((mp[0] + dx_e, sgn * 0.602, mp[2]), (0.008, 0.024, 0.036), "ecoat_steel")
            pb.add_prism((mp[0] + dx_e * 1.15, mp[1], mp[2]), (mp[0] + dx_e * 0.85, mp[1], mp[2]), 0.007, 0.007, "chrome", segs=6)

    # Lower wishbone A-arm (heavier forged aluminum arms)
    l_fwd = (hx + 0.140, y_in, hz - 0.125)
    l_aft = (hx - 0.140, y_in, hz - 0.125)
    pb.add_rect_strut(l_fwd, lbj, 0.028, 0.020, "cast_alu", bevel=0.003)
    pb.add_rect_strut(l_aft, lbj, 0.028, 0.020, "cast_alu", bevel=0.003)
    # Crossbar & shock-mount clevis between lower A-arm legs
    l_clev_f = (l_fwd[0] * 0.72 + lbj[0] * 0.28, l_fwd[1] * 0.72 + lbj[1] * 0.28, l_fwd[2] * 0.72 + lbj[2] * 0.28)
    l_clev_a = (l_aft[0] * 0.72 + lbj[0] * 0.28, l_aft[1] * 0.72 + lbj[1] * 0.28, l_aft[2] * 0.72 + lbj[2] * 0.28)
    pb.add_rect_strut(l_clev_f, l_clev_a, 0.022, 0.016, "cast_alu", bevel=0.002)
    for mp in (l_fwd, l_aft):
        pb.add_prism((mp[0] - 0.025, mp[1], mp[2]), (mp[0] + 0.025, mp[1], mp[2]), 0.020, 0.020, "gunmetal_steel", segs=10)
        pb.add_prism((mp[0] - 0.028, mp[1], mp[2]), (mp[0] + 0.028, mp[1], mp[2]), 0.013, 0.013, "rubber", segs=10)
        pb.add_box((mp[0], sgn * 0.594, mp[2]), (0.068, 0.010, 0.050), "ecoat_steel")
        for dx_e in (-0.031, +0.031):
            pb.add_box((mp[0] + dx_e, sgn * 0.602, mp[2]), (0.008, 0.026, 0.042), "ecoat_steel")
            pb.add_prism((mp[0] + dx_e * 1.15, mp[1], mp[2]), (mp[0] + dx_e * 0.85, mp[1], mp[2]), 0.008, 0.008, "chrome", segs=6)

    # 3d. Coilover Damper Strut + Helical Spring (strictly inside |Y|=[0.594, 0.650] between wheelhouse 0.583 & tire 0.657!)
    # Lower shock mount clevis at |Y|=0.625, leaning slightly inward to top mount at |Y|=0.618, Z=0.615
    shock_x = hx + (0.015 if is_front else -0.020)
    p_sh_bot = (shock_x, sgn * 0.625, hz - 0.118)
    p_sh_mid = (shock_x, sgn * 0.622, hz + 0.070)
    p_sh_top = (shock_x, sgn * 0.618, hz + 0.250)  # Z=0.610, safely below wheelhouse arch top!
    # Lower mounting fork / clevis
    pb.add_prism((shock_x - 0.018, sgn * 0.625, hz - 0.122), (shock_x + 0.018, sgn * 0.625, hz - 0.122), 0.015, 0.015, "gunmetal_steel", segs=10)
    # Anodized threaded shock body
    pb.add_prism(p_sh_bot, p_sh_mid, 0.020, 0.021, "anodized_damper", segs=14)
    # Bright chrome damper piston rod
    pb.add_prism(p_sh_mid, p_sh_top, 0.009, 0.009, "chrome", segs=12)
    # Upper rubber isolator top-hat boot anchoring coilover up toward wheelhouse strut dome (Z=0.605..0.720)
    pb.add_prism((shock_x, sgn * 0.618, hz + 0.242), (shock_x, sgn * 0.616, hz + 0.345), 0.025, 0.022, "rubber", segs=14)
    pb.add_prism((shock_x, sgn * 0.616, hz + 0.342), (shock_x, sgn * 0.615, hz + 0.365), 0.028, 0.026, "ecoat_steel", segs=14)
    # CNC machined brushed aluminum lower & upper spring perches (radius 0.029 -> |Y| stays within [0.593, 0.651]!)
    p_sp_bot = (shock_x, sgn * 0.623, hz - 0.015)
    p_sp_top = (shock_x, sgn * 0.619, hz + 0.228)
    pb.add_prism(
        (shock_x, sgn * 0.623, hz - 0.028),
        (shock_x, sgn * 0.623, hz - 0.010),
        0.028,
        0.028,
        "brushed_alu",
        segs=16,
    )
    pb.add_prism(
        (shock_x, sgn * 0.619, hz + 0.225),
        (shock_x, sgn * 0.619, hz + 0.244),
        0.029,
        0.026,
        "brushed_alu",
        segs=16,
    )
    # True 3D helical coil spring (coil radius 0.0225 + wire 0.0048 = 0.0273m outer radius -> stays cleanly in [0.594, 0.650]!)
    pb.add_coil_spring(p_sp_bot, p_sp_top, coil_radius=0.0225, wire_radius=0.0048, turns=7.5, mat_key="coil_spring", steps_per_turn=12, wire_segs=6)

    # 3e. Front Steering Tie Rod + Rack Boot OR Rear Toe Link + CV Half-Shaft Axle
    if is_front:
        # Forward steering arm on upright (+X side, completely opposite the trailing -X caliper!)
        st_arm_tip = (hx + 0.112, sgn * 0.725, hz - 0.062)
        pb.add_rect_strut((hx + 0.035, sgn * 0.722, hz - 0.048), st_arm_tip, 0.024, 0.018, "cast_alu", bevel=0.003)
        # Tie-rod end ball joint
        pb.add_prism((st_arm_tip[0], st_arm_tip[1], st_arm_tip[2] - 0.014), (st_arm_tip[0], st_arm_tip[1], st_arm_tip[2] + 0.016), 0.016, 0.014, "gunmetal_steel", segs=10)
        # Tie rod shaft + hex adjuster sleeve
        tie_in = (hx + 0.095, sgn * 0.602, hz - 0.066)
        pb.add_prism(tie_in, st_arm_tip, 0.009, 0.009, "chrome", segs=8)
        pb.add_prism(
            (tie_in[0] * 0.4 + st_arm_tip[0] * 0.6, sgn * 0.675, hz - 0.064),
            (tie_in[0] * 0.2 + st_arm_tip[0] * 0.8, sgn * 0.700, hz - 0.063),
            0.013,
            0.013,
            "gunmetal_steel",
            segs=6,
        )
        # Ribbed EPDM steering-rack boot at inner wheelhouse pass-through
        boot_pts = [
            (hx + 0.092, sgn * 0.596, hz - 0.067),
            (hx + 0.095, sgn * 0.614, hz - 0.066),
            (hx + 0.097, sgn * 0.626, hz - 0.066),
            (hx + 0.099, sgn * 0.638, hz - 0.066),
            (hx + 0.101, sgn * 0.650, hz - 0.065),
        ]
        pb.add_tube(boot_pts, [0.022, 0.017, 0.021, 0.015, 0.012], "rubber", segs=10, cap_ends=True)
        # Front anti-roll bar end-arm stub & drop link cleanly connecting lower A-arm front leg to ARB end ear (clears steering boot!)
        arb_ear = (hx + 0.136, sgn * 0.626, hz - 0.018)
        l_arm_tab = (hx + 0.116, sgn * 0.638, hz - 0.122)
        pb.add_prism((hx + 0.136, sgn * 0.594, hz - 0.018), arb_ear, 0.011, 0.010, "coil_spring", segs=8)
        pb.add_prism(l_arm_tab, arb_ear, 0.0065, 0.0065, "gunmetal_steel", segs=8)
        # Ball-joint rod ends at both top (ARB ear) and bottom (lower A-arm tab)
        pb.add_prism((l_arm_tab[0], l_arm_tab[1] - sgn * 0.008, l_arm_tab[2]), (l_arm_tab[0], l_arm_tab[1] + sgn * 0.008, l_arm_tab[2]), 0.011, 0.011, "gunmetal_steel", segs=8)
        pb.add_prism((arb_ear[0], arb_ear[1] - sgn * 0.008, arb_ear[2]), (arb_ear[0], arb_ear[1] + sgn * 0.008, arb_ear[2]), 0.011, 0.011, "gunmetal_steel", segs=8)
    else:
        # Rear toe-control link on trailing -X side (opposite the leading +X rear caliper!)
        toe_out = (hx - 0.105, sgn * 0.722, hz - 0.055)
        toe_in = (hx - 0.115, sgn * 0.602, hz - 0.060)
        pb.add_rect_strut((hx - 0.038, sgn * 0.720, hz - 0.045), toe_out, 0.022, 0.018, "cast_alu", bevel=0.003)
        pb.add_prism(toe_in, toe_out, 0.010, 0.010, "gunmetal_steel", segs=8)
        # Rear CV half-shaft drive axle with inner & outer ribbed rubber CV boots entering hub center!
        cv_pts = [
            (hx, sgn * 0.596, hz - 0.006),
            (hx, sgn * 0.612, hz - 0.005),
            (hx, sgn * 0.624, hz - 0.004),
            (hx, sgn * 0.638, hz - 0.003),
            (hx, sgn * 0.668, hz - 0.002),
            (hx, sgn * 0.682, hz - 0.001),
            (hx, sgn * 0.696, hz),
            (hx, sgn * 0.710, hz),
        ]
        cv_rads = [0.036, 0.028, 0.034, 0.018, 0.018, 0.032, 0.026, 0.035]
        pb.add_tube(cv_pts, cv_rads, "rubber", segs=12, cap_ends=True)
        # Steel axle shaft visible between boots
        pb.add_prism((hx, sgn * 0.635, hz - 0.003), (hx, sgn * 0.672, hz - 0.002), 0.019, 0.019, "gunmetal_steel", segs=10)
        # Rear anti-roll bar end-arm stub & drop link cleanly connected at both ends
        r_arb_ear = (hx - 0.122, sgn * 0.624, hz - 0.012)
        r_arm_tab = (hx - 0.112, sgn * 0.636, hz - 0.122)
        pb.add_prism((hx - 0.122, sgn * 0.594, hz - 0.012), r_arb_ear, 0.010, 0.009, "coil_spring", segs=8)
        pb.add_prism(r_arm_tab, r_arb_ear, 0.0065, 0.0065, "gunmetal_steel", segs=8)
        pb.add_prism((r_arm_tab[0], r_arm_tab[1] - sgn * 0.008, r_arm_tab[2]), (r_arm_tab[0], r_arm_tab[1] + sgn * 0.008, r_arm_tab[2]), 0.011, 0.011, "gunmetal_steel", segs=8)
        pb.add_prism((r_arb_ear[0], r_arb_ear[1] - sgn * 0.008, r_arb_ear[2]), (r_arb_ear[0], r_arb_ear[1] + sgn * 0.008, r_arb_ear[2]), 0.011, 0.011, "gunmetal_steel", segs=8)

    return pb.finalize(
        parent,
        {
            "revealZone": f"wheel_{corner}",
            "deformWithCrashGrid": True,
            "componentGroup": f"suspension_{corner.lower()}",
        },
    )


# ---------------------------------------------------------------------------
# 4. DOOR JAMBS (revealZone="door_L|R")
# ---------------------------------------------------------------------------

def build_door_jamb(parent: bpy.types.Object, mats: dict[str, bpy.types.Material], side: str) -> bpy.types.Object:
    """Build continuous sill box beam seamlessly joined to hinge-pillar U-channel (+ hinges/bellows/cowl gusset) & B-pillar (+ striker)."""
    sgn = 1.0 if side == "L" else -1.0  # +Y = Left, -Y = Right
    pb = PartBuilder(f"DoorJamb_{side}", mats)

    # Exact clearance envelope verified from v2-rebinned/near/car.glb free-space scan:
    # - Sill hollow rocker cavity: X=[-0.595, +0.868], Z=[0.224, 0.264], |Y|=[0.764, 0.832]
    #   (seamlessly bridges B-pillar foot at X=-0.588 to hinge-pillar foot at X=+0.863!)
    # - Door-facing hinge-pillar U-channel: X=[0.856, 0.870], Z=[0.258, 0.822], |Y|=[0.774, 0.858]
    # - B-pillar cavity: X=[-0.606, -0.570], Z=[0.258, 0.915], |Y|=[0.774, 0.874]

    # 4a. Continuous Structural Sill Reinforcement Box Beam (joined directly into both B-pillar & hinge-pillar feet!)
    pb.add_box((0.136, sgn * 0.800, 0.244), (1.464, 0.064, 0.034), "ecoat_steel", bevel=0.004)
    # Brushed aluminum scuff-plate reinforcement top rail along door threshold
    pb.add_box((0.15, sgn * 0.800, 0.263), (1.26, 0.052, 0.005), "brushed_alu")
    for rx in (-0.42, -0.14, +0.14, +0.42, +0.70):
        pb.add_box((rx, sgn * 0.800, 0.244), (0.018, 0.068, 0.036), "gunmetal_steel")

    # 4b. Connected Hinge-Pillar Stamped U-Channel Column (welded onto sill top Z=0.258 up to cowl node Z=0.822!)
    # Main jamb web
    pb.add_box((0.863, sgn * 0.816, 0.538), (0.014, 0.082, 0.564), "ecoat_steel")
    # Inboard & outboard stiffening return flanges turning the jamb face into a structural U-channel pillar
    pb.add_box((0.861, sgn * 0.778, 0.538), (0.018, 0.012, 0.564), "ecoat_steel")
    pb.add_box((0.861, sgn * 0.854, 0.538), (0.018, 0.012, 0.548), "ecoat_steel")
    # Welded sill-to-hinge-pillar gusset collar at foot (Z=0.256..0.320)
    pb.add_box((0.861, sgn * 0.806, 0.286), (0.018, 0.072, 0.064), "gunmetal_steel")

    # Upper & lower forged steel door hinge body-side leaves + vertical chrome hinge pins
    for hz in (0.415, 0.695):
        pb.add_box((0.858, sgn * 0.822, hz), (0.008, 0.064, 0.088), "gunmetal_steel", bevel=0.002)
        pb.add_box((0.857, sgn * 0.830, hz + 0.020), (0.012, 0.036, 0.014), "gunmetal_steel", bevel=0.002)
        pb.add_box((0.857, sgn * 0.830, hz - 0.020), (0.012, 0.036, 0.014), "gunmetal_steel", bevel=0.002)
        pb.add_prism((0.855, sgn * 0.842, hz - 0.032), (0.855, sgn * 0.842, hz + 0.032), 0.005, 0.005, "chrome", segs=10)
        for dz_b in (-0.030, +0.030):
            pb.add_prism((0.852, sgn * 0.804, hz + dz_b), (0.858, sgn * 0.804, hz + dz_b), 0.005, 0.005, "chrome", segs=6)

    # Rubber accordion door wiring harness bellows mounted at Z=0.555 on hinge jamb face
    bellows_pts = [
        (0.866, sgn * 0.814, 0.555),
        (0.862, sgn * 0.814, 0.555),
        (0.858, sgn * 0.814, 0.555),
        (0.854, sgn * 0.814, 0.555),
    ]
    pb.add_tube(bellows_pts, [0.018, 0.014, 0.017, 0.013], "rubber", segs=10, cap_ends=True)

    # 4c. Lower A-Pillar Cowl-Corner Gusset Cap (terminates cleanly below windshield cowl weatherstrip at Z=0.822)
    pb.add_box((0.862, sgn * 0.812, 0.812), (0.014, 0.072, 0.022), "gunmetal_steel", bevel=0.002)

    # 4d. Inner B-Pillar Structural Reinforcement Channel (main column above Trim_BODY sill lip Z=0.272 + inner foot welded onto sill Z=0.256!)
    pb.add_box((-0.588, sgn * 0.822, 0.542), (0.034, 0.094, 0.536), "ecoat_steel", bevel=0.004)
    # Welded sill-to-B-pillar inner foot collar bridging cleanly from sill Z=0.255 into B-pillar base Z=0.310 (|Y|=0.774..0.828 clears Trim_BODY lip!)
    pb.add_box((-0.586, sgn * 0.800, 0.282), (0.034, 0.056, 0.058), "gunmetal_steel")
    # Upper tapered B-pillar continuation following roofline tumblehome (Z=0.805..0.915, strictly inside Paint_BODY!)
    b_top_pts = [
        (-0.588, sgn * 0.822, 0.805),
        (-0.586, sgn * 0.808, 0.870),
        (-0.582, sgn * 0.790, 0.915),
    ]
    b_top_prof = [(-0.015, -0.028), (+0.015, -0.028), (+0.015, +0.028), (-0.015, +0.028)]
    pb.add_swept_profile(b_top_pts, b_top_prof, "ecoat_steel", up_vec=(1.0, 0.0, 0.0), cap_ends=True)

    # Zinc-plated / chrome Door Latch Striker Plate + U-Loop Striker Pin (mounted at Z=0.655, X=-0.569)
    pb.add_box((-0.569, sgn * 0.830, 0.655), (0.008, 0.044, 0.072), "brushed_alu", bevel=0.002)
    for dz_s in (-0.022, +0.022):
        pb.add_prism((-0.571, sgn * 0.830, 0.655 + dz_s), (-0.563, sgn * 0.830, 0.655 + dz_s), 0.005, 0.005, "chrome", segs=8)
    # Chrome U-loop striker bar projecting forward slightly to X=-0.561 (clearing closed door X=-0.555!)
    pb.add_tube(
        [
            (-0.569, sgn * 0.830, 0.643),
            (-0.561, sgn * 0.830, 0.643),
            (-0.561, sgn * 0.830, 0.667),
            (-0.569, sgn * 0.830, 0.667),
        ],
        0.004,
        "chrome",
        segs=8,
        cap_ends=False,
    )

    return pb.finalize(
        parent,
        {
            "revealZone": f"door_{side}",
            "deformWithCrashGrid": True,
            "componentGroup": f"door_jamb_{side.lower()}",
        },
    )


# ---------------------------------------------------------------------------
# Export, post-export extras sanitization, Khronos validation & manifest
# ---------------------------------------------------------------------------

def sanitize_glb_extras_and_stats(glb_path: Path, expected_anchors: dict[str, list[float]]) -> dict[str, Any]:
    """Verify node extras are clean JSON types (no Blender _RNA_UI) and collect exact GLB stats."""
    raw = glb_path.read_bytes()
    magic, version, total_len = struct.unpack_from("<4sII", raw, 0)
    if magic != b"glTF" or version != 2 or total_len != len(raw):
        raise ValueError(f"Invalid GLB header in {glb_path}")
    json_len, json_type = struct.unpack_from("<II", raw, 12)
    doc = json.loads(raw[20 : 20 + json_len].decode("utf-8"))
    bin_off = 20 + json_len
    bin_len, bin_type = struct.unpack_from("<II", raw, bin_off)
    bin_chunk = raw[bin_off + 8 : bin_off + 8 + bin_len]

    # Clean up any Blender-converted bool-as-int (1 -> True) in custom extras
    dirty = False
    for n in doc.get("nodes", []):
        ex = n.get("extras")
        if not isinstance(ex, dict):
            continue
        if "deformWithCrashGrid" in ex and not isinstance(ex["deformWithCrashGrid"], bool):
            ex["deformWithCrashGrid"] = bool(ex["deformWithCrashGrid"])
            dirty = True
        for ak, aval in expected_anchors.items():
            if ak in ex:
                ex[ak] = [round(float(c), 4) for c in aval]
                dirty = True

    if dirty:
        jb = json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        pad_j = (4 - (len(jb) % 4)) % 4
        jb += b" " * pad_j
        pad_b = (4 - (len(bin_chunk) % 4)) % 4
        bb = bin_chunk + (b"\x00" * pad_b)
        new_total = 12 + 8 + len(jb) + 8 + len(bb)
        out = bytearray()
        out += struct.pack("<4sII", b"glTF", 2, new_total)
        out += struct.pack("<II", len(jb), 0x4E4F534A)
        out += jb
        out += struct.pack("<II", len(bb), 0x004E4942)
        out += bb
        glb_path.write_bytes(bytes(out))

    # Collect stats
    nodes = doc.get("nodes", [])
    meshes = doc.get("meshes", [])
    accessors = doc.get("accessors", [])
    total_tris = 0
    zone_tris: dict[str, int] = {}
    node_summaries: list[dict[str, Any]] = []
    for n in nodes:
        if "mesh" not in n:
            continue
        m = meshes[n["mesh"]]
        tris = sum(accessors[p["indices"]]["count"] // 3 for p in m["primitives"])
        total_tris += tris
        rz = n.get("extras", {}).get("revealZone", "unknown")
        zone_tris[rz] = zone_tris.get(rz, 0) + tris
        node_summaries.append(
            {
                "name": n["name"],
                "revealZone": rz,
                "triangles": tris,
                "primitives": len(m["primitives"]),
                "extras": n.get("extras", {}),
            }
        )

    return {
        "totalTriangles": total_tris,
        "trianglesByRevealZone": {k: zone_tris[k] for k in sorted(zone_tris)},
        "meshNodes": node_summaries,
        "nodes": len(nodes),
        "meshes": len(meshes),
        "materials": len(doc.get("materials", [])),
        "images": len(doc.get("images", [])),
    }


def validate_glb_with_khronos(glb_path: Path, validator_pkg: Path, out_json: Path) -> dict[str, Any]:
    if not validator_pkg.exists():
        raise FileNotFoundError(f"gltf-validator package not found at {validator_pkg}")
    script = (
        "const fs=require('node:fs');"
        "const v=require(process.argv[1]);"
        "const buf=fs.readFileSync(process.argv[2]);"
        "v.validateBytes(buf,{uri:'understructure.glb',maxIssues:5000}).then(r=>{"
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


def parse_args() -> argparse.Namespace:
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    p = argparse.ArgumentParser(description="Build Valor Duelist mechanical under-structure GLB (#2165).")
    p.add_argument("--output", type=Path, default=DEFAULT_OUT_GLB)
    p.add_argument("--blend", type=Path, default=DEFAULT_OUT_BLEND)
    p.add_argument("--validation", type=Path, default=DEFAULT_OUT_VAL)
    p.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    p.add_argument("--ref-car-glb", type=Path, default=DEFAULT_REF_CAR_GLB)
    p.add_argument("--validator-pkg", type=Path, default=DEFAULT_VALIDATOR_PKG)
    p.add_argument("--skip-blend", action="store_true")
    return p.parse_args(argv)


def main() -> None:
    args = parse_args()
    out_glb = args.output.resolve()
    out_blend = args.blend.resolve()
    out_val = args.validation.resolve()
    out_glb.parent.mkdir(parents=True, exist_ok=True)

    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene

    mats = build_pbr_materials()

    anchors_gltf = {
        "engineBaySteamAnchor": bl_to_gltf_vec(ENGINE_BAY_STEAM_ANCHOR_BL),
        "radiatorAnchor": bl_to_gltf_vec(RADIATOR_ANCHOR_BL),
    }

    # Root hierarchy node
    root = bpy.data.objects.new("Understructure", None)
    scene.collection.objects.link(root)
    root["vehicle"] = "Valor Duelist"
    root["assembly"] = "Understructure"
    root["units"] = "m"
    root["axes"] = "+X nose, +Y up, -Z driver left"
    root["deformWithCrashGrid"] = True
    root["engineBaySteamAnchor"] = anchors_gltf["engineBaySteamAnchor"]
    root["radiatorAnchor"] = anchors_gltf["radiatorAnchor"]

    # Explicit Empty anchor nodes for Wave 3 puffs.ts steam/smoke/fire
    steam_empty = bpy.data.objects.new("Anchor_EngineBaySteam", None)
    scene.collection.objects.link(steam_empty)
    steam_empty.parent = root
    steam_empty.location = Vector(ENGINE_BAY_STEAM_ANCHOR_BL)
    steam_empty["anchorRole"] = "engineBaySteamAnchor"
    steam_empty["revealZone"] = "front"
    steam_empty["deformWithCrashGrid"] = True

    rad_empty = bpy.data.objects.new("Anchor_Radiator", None)
    scene.collection.objects.link(rad_empty)
    rad_empty.parent = root
    rad_empty.location = Vector(RADIATOR_ANCHOR_BL)
    rad_empty["anchorRole"] = "radiatorAnchor"
    rad_empty["revealZone"] = "front"
    rad_empty["deformWithCrashGrid"] = True

    # Build all mechanical zones
    print("[build] Building front bay (crash beam, rails, radiator, core support, V8, strut towers, firewall)...", flush=True)
    build_front_crash_beam_and_rails(root, mats)
    build_front_radiator_and_core_support(root, mats)
    build_front_v8_engine_and_intake(root, mats)
    build_front_strut_towers_aprons_firewall(root, mats)

    print("[build] Building rear bay (crash beam, crush cans, rear bulkhead, trunk inner tub)...", flush=True)
    build_rear_crash_beam_and_trunk_tub(root, mats)

    print("[build] Building suspension assemblies (FL, FR, RL, RR)...", flush=True)
    for corner in ("FL", "FR", "RL", "RR"):
        build_suspension_corner(root, mats, corner)

    print("[build] Building door jamb reinforcements (L, R)...", flush=True)
    for side in ("L", "R"):
        build_door_jamb(root, mats, side)

    bpy.context.view_layer.update()

    if not args.skip_blend:
        out_blend.parent.mkdir(parents=True, exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=str(out_blend))
        print(f"[build] Saved inspection .blend -> {out_blend}", flush=True)

    # Export clean glTF 2.0 binary
    res = bpy.ops.export_scene.gltf(
        filepath=str(out_glb),
        export_format="GLB",
        export_yup=True,
        export_extras=True,
        export_texcoords=True,
        export_normals=True,
        export_tangents=True,
        export_materials="EXPORT",
        export_image_format="AUTO",
        export_apply=True,
    )
    if res != {"FINISHED"}:
        raise RuntimeError(f"glTF export failed: {res}")

    stats = sanitize_glb_extras_and_stats(out_glb, anchors_gltf)
    val_issues = validate_glb_with_khronos(out_glb, args.validator_pkg, out_val)

    glb_sha = sha256_file(out_glb)
    ref_sha = sha256_file(args.ref_car_glb) if args.ref_car_glb.exists() else None

    manifest = {
        "issue": "#2165",
        "vehicle": "valor_duelist",
        "variant": "v2-understructure",
        "blenderVersion": bpy.app.version_string,
        "axes": "+X nose, +Y up, -Z driver left",
        "units": "m",
        "referenceCar": {
            "relativePath": "v2-rebinned/near/car.glb",
            "sha256": ref_sha,
        },
        "output": {
            "relativeGlbPath": "v2-understructure/understructure.glb",
            "bytes": out_glb.stat().st_size,
            "sha256": glb_sha,
            "relativeBlendPath": "v2-understructure/understructure.blend",
            "stats": stats,
            "gltfValidation": {
                "numErrors": val_issues["numErrors"],
                "numWarnings": val_issues["numWarnings"],
                "numInfos": val_issues["numInfos"],
                "numHints": val_issues["numHints"],
            },
        },
        "anchors": {
            "axes": "+X nose, +Y up, -Z driver left",
            "engineBaySteamAnchor": anchors_gltf["engineBaySteamAnchor"],
            "radiatorAnchor": anchors_gltf["radiatorAnchor"],
            "blenderAxes": {
                "axes": "+X nose, +Y driver left, +Z up",
                "engineBaySteamAnchor": list(ENGINE_BAY_STEAM_ANCHOR_BL),
                "radiatorAnchor": list(RADIATOR_ANCHOR_BL),
            },
        },
    }
    args.manifest.parent.mkdir(parents=True, exist_ok=True)
    args.manifest.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print(
        f"[build] DONE: {out_glb} ({out_glb.stat().st_size:,} bytes, {stats['totalTriangles']:,} tris, "
        f"{stats['materials']} mats, {stats['images']} textures, gltf-validator "
        f"{val_issues['numErrors']} errors / {val_issues['numWarnings']} warnings).",
        flush=True,
    )
    print(f"[build] Triangles by revealZone: {stats['trianglesByRevealZone']}", flush=True)


if __name__ == "__main__":
    main()
