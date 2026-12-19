---
name: blender-hard-surface
description: "Verified headless Blender 4.2.23 LTS hard-surface cleanup recipes, glTF 2.0 export flags, bmesh manifold-sealing traps, and measured timings for Voxelwright's canonical car pipeline (engine/sf/assemble/blender_clean.py, #1970). Load before writing or editing headless Blender bpy/bmesh scripts for vehicle cleanup, symmetry, hole closing, or weighted normals."
---

# Headless Blender 4.2 hard-surface cleanup

Adopted December 18, 2026 for #1970 (Sovereignty-First 3D Asset Pipeline). Covers targeted,
defect-driven headless Blender 4.2 LTS (`bpy`/`bmesh`) cleanup for generated car meshes in
`engine/sf/assemble/blender_clean.py`, paired with the canonical-frame local-mesh import adapter
`engine/sf/assemble/canonical_import.py`.

Scope boundary: `engine/sf/assemble/normalbake.py` owns high-to-low 16-bit tangent-frame normal
transfer, and `engine/sf/assemble/wells.py` + `wheels_arch.py` own wheel-arch measurement.
Do not duplicate normal baking in Blender or blindly carve arches that already pass `wheelgate`.

## Installed version and resource limits

Verified on `knz-omarchy` (32 GB RAM, December 18, 2026):

| Item | Verified value |
| --- | --- |
| Blender binary | `/home/pasha_knz/.local/bin/blender` — **Blender 4.2.23 LTS** (`hash d0cbe84903e8`, built `2026-07-21`) |
| Bundled Python | CPython 3.11 (standalone; needs no external venv) |
| Headless command | `blender -b -t 4 --python-exit-code 1 -P engine/sf/assemble/blender_clean.py -- <in.glb> <out.glb> [flags]` |
| Thread cap | Always pass `-t 4` (or `<= 8` when idle) on 32 GB hosts so CPU spikes never perturb GPU ML jobs or hit `MemoryHigh=22G` |

Primary sources: installed Blender 4.2.23 LTS RNA inspection (`bpy.ops.export_scene.gltf.get_rna_type()`,
`bmesh.ops` docstrings) and executable probes on `hoshi_wrt` evaluation meshes (`P` and `P2`, 270K–305K
outer-shell triangles after inner-shell stripping).

## Coordinate convention (glTF 2.0 ↔ Blender 4.2)

Voxelwright's canonical car GLB frame is right-handed Y-up: **`+X` forward (nose), `+Y` up, `+Z` right**
(`single_local = True`, single root node, identity transform).

When `bpy.ops.import_scene.gltf` imports a Y-up glTF into Blender's Z-up world:
- `glTF +X` (nose) → `Blender +X`
- `glTF +Y` (up) → `Blender +Z`
- `glTF +Z` (right) → `Blender -Y` (`glTF -Z` left → `Blender +Y`)

Therefore:
- The car's left/right mirror plane (`glTF Z = 0`) is **`Blender Y = 0`** (`plane_no = Vector((0, 1, 0))`).
- Keeping the car's right side (`glTF +Z`) means clearing Blender `+Y` (`clear_outer=True` in `bmesh.ops.bisect_plane`).
- Exporting with `export_yup=True` maps Blender `(x, y, z)` back to canonical glTF `(x, z, -y)` identically.

## Verified recipes

### 1. Clean scene reset and single-node flattening
Always start headless scripts with `bpy.ops.wm.read_factory_settings(use_empty=True)` so default
Camera/Cube/Light objects never leak into the exported GLB. After `bpy.ops.import_scene.gltf`:
1. Unparent every `MESH` object while preserving `matrix_world`, join into one mesh object (`body`),
   and run `bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)`.
2. Delete all non-mesh objects (`EMPTY`, `LIGHT`, `CAMERA`) before exporting so the exported GLB
   has one root node with identity transform (`glbio.py` `single_local == True`).

### 2. UV-safe vertex welding
glTF splits vertices along UV chart seams, so an imported car mesh appears to have ~100K+ boundary
edges in `bmesh` until welded. Because `bmesh` stores UVs on **loops** (`bm.loops.layers.uv`),
`bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-5)` welds seam duplicates cleanly without
destroying UV seams or shifting texture coordinates. Follow with
`bmesh.ops.dissolve_degenerate(bm, dist=1e-6, edges=bm.edges)` and drop small disconnected debris
islands via edge-connected face BFS.

### 3. Guaranteed-manifold per-loop hole capping
When a local generator outputs a double-walled thin shell (e.g., 95% double wall + interior cabin
baffles blocking `reduce_panels.mjs` and `interior.py`), `canonical_import.py --strip-inner-shell auto`
strips the hidden inner shell in ~2.6–2.9 s via Open3D outward-hemisphere raycasts, leaving open
boundary loops where the inner wall detached.

To seal those loops with **0 boundary edges, 0 new non-manifold edges, and low cap area**:
1. Chain boundary edges (`len(e.link_faces) == 1`) into individual oriented closed half-edge loops,
   walking each edge in the **opposite** direction of its single incident face's loop (`v_next -> v_cur`).
   Handle figure-8 pinch vertices by splitting off closed sub-cycles cleanly.
2. For 3-edge loops, create one direct triangle `(v0, v1, v2)` only if `bm.faces.get((v0, v1, v2)) is None`.
3. **Pass 1 (isolated per-loop beauty triangulation):** For loops of 4+ edges, copy *only that single loop*
   into a scratch `bmesh.new()` and call `bmesh.ops.triangle_fill(tmp, use_beauty=True, use_dissolve=False, edges=tedges)`.
   Orient the resulting triangles by topological edge-BFS from the directed boundary half-edges
   (greedily dropping any triangle that would create a reversed boundary edge, duplicate face/directed edge,
   or >2 faces on an interior edge). Before inserting into `bm`, conformally split any interior chord
   whose endpoints already share an edge in `bm` at its midpoint vertex (keeping non-convex/ribbon loops
   near their true opening area without creating new non-manifold edges — e.g. `toro_furia_60` cap area
   drops from `+5.82 m²` to `+1.70 m²`, unblocking `reduce_panels.mjs --reduce fast`).
4. **Pass 2 (centroid fan fallback):** Only for any unclosed remainders left by Pass 1, create a
   fresh centroid vertex `v_cen` and fan-cap `(v_from, v_to, v_cen)` around the loop (0 non-manifold
   edges by construction, consistent outward winding).
5. Transfer UVs to new cap faces via `bmesh.ops.face_attribute_fill(bm, faces=new_faces, use_normals=False, use_data=True)`
   plus a per-vertex fallback that also unconditionally writes interpolated UVs onto every synthesized
   midpoint/centroid vertex loop (since synthesized vertices touch no original face; see trap #4 below).

### 4. Lossless PNG glTF 2.0 export (`export_image_format='AUTO'`)
Before exporting:
```python
for img in bpy.data.images:
    img.file_format = 'PNG'
mesh.validate(verbose=False)
bpy.ops.export_scene.gltf(
    filepath=str(out_path),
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
```

### 5. Optional targeted modifiers (only when measured defects require them)
- **Symmetry (`--symmetrize`)**: bisect across `Blender Y = 0`, duplicate + negate `v.co.y`,
  `bmesh.ops.reverse_faces` on the mirrored copy, then `remove_doubles(dist=1e-4)` on the seam.
- **Weighted normals (`--weighted-normals`)**: add `WEIGHTED_NORMAL` modifier (`keep_sharp=True`,
  `weight=50`) and apply before export. Use only when vertex normals on flat panels show shading
  gradients; never use to replace `normalbake.py`.

### 6. Appending parametric rear hardware without mutating `outside` (`rear_hardware.py`)
`engine/sf/assemble/rear_hardware.py` (opt-in `--rear-hardware` via `hardware.mjs`) builds
layout-driven chrome exhaust tips + exact flame anchors and, when a wide dark matte valance is
detected, a curved matte diffuser valance/fins directly in `bmesh`, then appends one
`hardware_rear` node via `glbw.py` with a 32×32 colour + linear PBR `extras.materialTexture`
atlas (~11 KB GPU mip chain). Always pass `--python-exit-code 1` to Blender so Python exceptions never exit 0, avoid
`PIL`/`scipy` imports (Blender 4.2's bundled CPython 3.11 ships `numpy` + `zlib` only), and never
mutate `outside` or extend geometry rearward of `outside`'s `x_min` (keeping `zebra.py` camera
frames identical to `sourceref`).

## Verified traps (paid for in #1970)

1. **`export_image_format='PNG'` does not exist in Blender 4.2.23 LTS.**
   Probing `bpy.ops.export_scene.gltf.get_rna_type().properties['export_image_format'].enum_items`
   returns `['AUTO', 'JPEG', 'WEBP', 'NONE']`. Passing `'PNG'` raises `TypeError`. Set
   `img.file_format = 'PNG'` on every packed image and pass `export_image_format='AUTO'`.
2. **Never pass multiple disconnected boundary loops to `bmesh.ops.triangle_fill`.**
   Calling `triangle_fill` on all remaining boundary edges of `P`'s extracted outer shell bridged
   across unrelated loops inside the car, creating **1,653 non-manifold edges**, triggering
   `WARNING: Mesh body is not valid, and may be exported wrongly`, and causing `fair-topology.mjs`
   to reject the mesh.
3. **Never call `bmesh.ops.holes_fill` on pinched loops > 3 edges without chord checks.**
   On `P`, `holes_fill(sides=24)` spanned chords between vertices that already shared an interior
   edge, creating **49 non-manifold edges** (`fair-topology.mjs` still rejected it). Switching loops
   of 4+ edges to the per-loop centroid fan-cap dropped `nonmanifold_edges` from `49` to **`0`**
   and `boundary_edges` to **`0`**.
4. **`bmesh.ops.face_attribute_fill` replaces faces in its input list, invalidating old `BMFace` handles.**
   Iterating `new_faces` after `face_attribute_fill` either raises `ReferenceError` or silently skips
   every replaced face when guarded by `f.is_valid`, leaving synthesized midpoint/centroid vertices at
   UV `(0, 0)`. Snapshot `existing_faces = set(bm.faces) - set(valid_new)` before the call and inspect
   `live_new = [f for f in bm.faces if f.is_valid and f not in existing_faces]` afterward.
5. **Never call `bmesh.ops.recalc_face_normals` on a mesh with open boundaries or non-manifold edges.**
   On the earlier non-manifold `P` trial, global `recalc_face_normals` flipped ~15% of exterior
   faces inside-out (`outward_hit_share` dropped `0.985 → 0.843`, `signed_volume` `0.058 → 0.039`).
   Only run `recalc_face_normals` after verifying `boundary_edges == 0 and nonmanifold_edges == 0`.

## Measured timings (`knz-omarchy`, `blender -b -t 4`, December 18, 2026)

| Stage / Case | Mesh size | Measured time | Result |
| --- | --- | --- | --- |
| `blender_clean.py --selftest` | synthetic open box + debris | **0.04–0.43 s** | `boundary 23→0`, `nonmanifold 0`, debris dropped |
| `P` (`hoshi_wrt` local eval seed): `canonical_import --strip-inner-shell auto` | `944,082 → 300,814` tris | **4.30 s** (2.64 s strip) | `thin_second_hit 0.953 → 0.111`, `vol 0.0044 → 0.0579` |
| `P`: `blender_clean.py -t 4` | `300,814 → 305,532` tris | **3.89 s** (0.59 s import, 0.86 s export) | `boundary 0`, `nonmanifold 0`, `outward_hit 0.994` |
| `P2` (`hoshi_wrt` local eval seed): `canonical_import --strip-inner-shell auto` | `934,171 → 280,607` tris | **4.35 s** (2.91 s strip) | `thin_second_hit 0.948 → 0.076`, `vol 0.0046 → 0.0631` |
| `P2`: `blender_clean.py -t 4` | `280,607 → 284,344` tris | **3.59 s** (0.31 s import, 0.98 s export) | `boundary 0`, `nonmanifold 0`, `outward_hit 0.9995`; passes **11/11** default uncut `--reduce fast` gates in 26.5 s |

## Not verified

- Cycles baking or UV unwrapping inside `blender_clean.py` (intentionally omitted; `reduce_fast.py`
  and `normalbake.py` own reduction, atlas layout, and 16-bit normal baking).
- Blender versions newer than 4.2.23 LTS (e.g., 4.3+ or 5.x).
- Bare untextured zero-`nvdiffrast` meshes through `blender_clean.py` after 4-view projection
  (unit-tested in `canonical_import.py --selftest`; live local zero-`nvdiffrast` mesh awaits Lane A).

## Refresh when

- Blender leaves the 4.2 LTS line (re-probe `export_scene.gltf` enum items and `bmesh.ops` signatures).
- New measured defects appear on clean zero-`nvdiffrast` local meshes from Lane A.
