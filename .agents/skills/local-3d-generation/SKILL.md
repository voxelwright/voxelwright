---
name: local-3d-generation
description: "How Voxelwright generates a car's geometry on its own RTX 4090 with Pixal3D multi-view and no nvdiffrast (#1970): pinned versions, the geometry-only route, the sparse projection that makes 1536 fit, the closed-shell and repair steps the assembler needs, measured time, memory and swap, what repeats exactly, gate results, and the licence chain. Load before running or changing local mesh generation, wiring it into engine/factory, trying another local 3D model, or claiming a local mesh is clear to ship."
---

# Local 3D generation

Measured December 18, 2026 on `knz-omarchy` (RTX 4090 24 GB, 32 GB RAM, agents capped at 22 to 26 GB)
on one car, `hoshi_wrt`. Everything here is one car and two seeds: treat it as a working recipe, not
as a success rate.

Scope: from four views to a mesh the assembler accepts. Cleanup inside Blender is
[blender-hard-surface](../blender-hard-surface/SKILL.md), the assembler is
[car-assembler](../car-assembler/SKILL.md), the factory is [vehicle-pipeline](../vehicle-pipeline/SKILL.md).

Meshes, pictures, scripts and hashes are private, in
`~/.village/engine/asset-bench/sovereign-2026-12-18/lane-a/` (start at `manifest.json`). Never commit them.

## Versions

| Part | Pinned at | Licence |
| --- | --- | --- |
| [Pixal3D](https://github.com/TencentARC/Pixal3D) code | `f7cf38429b0bd264f1995f0f8743a88b1c728b94` | MIT |
| `TencentARC/Pixal3D` multi-view weights | `b0cb2e1b794cab9aa0ac38a95d794a4d9337437f` | MIT |
| `facebook/dinov3-vitl16-pretrain-lvd1689m`, the image encoder | `ea8dc2863c51be0a264bab82070e3e8836b02d51` | DINOv3 License, gated |
| [NAF](https://github.com/valeoai/NAF) feature upsampler | `37f2dfc180f2de53d98bd601109c0da0dd6b0f43` | Apache-2.0 |
| cumesh 0.0.1, flex_gemm 0.0.1, utils3d 0.0.2 | prebuilt wheels | MIT |
| o_voxel 0.0.1 | prebuilt wheel | no licence file in the wheel; its source repository is MIT |
| torch 2.6.0+cu124, flash-attn 2.7.4.post1, natten 0.17.5 | | BSD-3, BSD-3, MIT |

The environment is `~/.village/engine/local-gen/pixal/venv-clean`. `nvdiffrast` is not installed in it.

### Differences from upstream

A fresh clone at these revisions does not reproduce this route. The working clones carry small patches, kept as
`pixal3d-local.diff`, `pipeline_mv.diff` and `naf-low-memory.diff` in
`~/.village/engine/asset-bench/local-pipeline-2026-12-18/pixal3d/`, with the reasons in the setup notes beside them:

- **Encoder id.** Upstream's multi-view script names third-party copies of the encoder; ours uses Meta's own repository.
- **No background remover.** Upstream's pipeline file loads `briaai/RMBG-2.0`, whose licence is non-commercial
  (CC BY-NC 4.0). Ours sets `rembg_model` to null, so every view must already have an alpha channel.
- **NAF** loads from the pinned local clone, and its attention runs one head at a time to save memory, with the same result.
- **natten 0.17.5, not 0.21.0.** The wheel upstream points at is built for data-centre GPUs and does not run on a 4090.

## Licence: what dropping nvdiffrast does and does not settle

`nvdiffrast` is licensed for "research or evaluation purposes only". The stock exporter bakes textures
with it, so every stock GLB has passed through it. This route stops before textures and never loads it.

That removes one restriction. It is **not** clearance to ship:

- The DINOv3 encoder runs on every generation. Its licence is Meta's own, not an open-source one. It grants
  royalty-free use and modification; weights may only be passed on under the same agreement; publications
  must acknowledge it; military, ITAR, nuclear, espionage and weapons end uses are barred; the user
  indemnifies Meta. The sections we read neither bar commercial use nor grant anything about outputs.
- Nobody has looked into what the Pixal3D and DINOv3 weights were trained on.
- The environment also holds `plyfile` (GPL-3), `easydict` (LGPL-3) and NVIDIA's proprietary CUDA runtime wheels.
  They matter if the environment is ever passed on.
- The rights in the input views of the car are a separate question.
- No one with legal authority has reviewed any of this. Say "no nvdiffrast", not "licence-clean".

## Recipe

1. **Generate, geometry only.** Load the five shape checkpoints and no texture models. The `o_voxel` package
   imports its exporter, which imports `nvdiffrast`, so register a bare `o_voxel` package with the real
   `__path__` first; only `o_voxel.convert` is needed. Assert after the run that no `nvdiff*` module loaded.
2. **Sample only occupied cells.** At 1536 the stock code projects image features onto every cell of a
   96³ grid: 6.75 GiB for one tensor, and out of memory on 24 GB. Restrict `proj_grid.grid_points` to the
   occupied cells. At 1024 the result is byte-identical to the stock path, and peak torch memory drops from
   8.6 to 4.6 GB.
3. **Close the surface.** The decoder's mesh is open. Fill small holes, run
   `cumesh.remeshing.remesh_narrow_band_dc` at the run's actual resolution, and simplify to 1M triangles.
4. **Repair.** Split the edges that still have three or more faces and drop pieces no outside ray reaches.
   Without this the fairing step rejects the mesh.
5. **Into the assembler.** Prepare views at near-orthographic `fovDeg: 2` (`d = 31.5095`) so the pinhole projection matches the orthographic studio sheets without pinching body width or breaking rear wings; run `canonical_import.py --nose=-z --strip-inner-shell auto`, `blender_clean.py --symmetrize`,
   `repair_geom.py` (heals centreline seam edges back to 0/0 manifold), `canonical_import.py --nose=+x --strip-inner-shell off --views <views>` (registered silhouettes + ray-cast occlusion rejection + halo-stripped EDT + height-separated top-down shoulder-propagated tiles for grazing hood/roof paint with raked cabin glass preserved),
   `fair.mjs --unified` (single-class `SOURCE_FAIR_UNIFIED`: welds pure UV-seam vertex splits before graph 10 iters / 10° sigma + 2-pass ball filter, avoiding curved-panel Otsu/shock-filter terracing and UV-seam normal cliffs while preserving real creases and hard edges), then the uncut route with `--reduce fast` (default `panels`; if an unsymmetrized seed ever exceeds the 4 mm panel pitch cap, `--reduce xatlas` remains available).

Run the GPU steps through `node engine/heavy.mjs submit ml --vram 20000 --exclusive`, with at least 16 GB of
video memory free for sedan-sized shapes. Taller 1536 shapes with higher sparse token counts (e.g. `paymo`
with rooftop LiDAR dome at `29,293` tokens peaked at `21,172 MiB` process VRAM / `23,083 MiB` card peak and
`17,501 MiB` resident host RAM) need at least `23,220 MiB` free VRAM (`21,172` + `2,048` shared margin) and
sufficient host/cgroup RAM headroom verified explicitly before and after queue admission (`--vram 21172 --exclusive`;
`heavy.mjs` skips the free-VRAM check when idle).

## Results

All gate counts are from the uncut route, without the game and render nodes.

| Camera, resolution, seed | Tokens | Gates |
| --- | --- | --- |
| 20°, 1536, 42 | 22,618 | **10 of 11**; `badge` fails. Steps 3 to 5 rerun twice on the same raw mesh: the same |
| 20°, 1536, 43 | 22,555 | 9 of 11: `paint_reflection`, `badge` |
| 20°, 1024, 42 | 9,314 | 8 of 11: `paint_reflection`, `glass_reflection`, `badge` |
| 20°, 1024, 43 | 9,457 | stops in fairing: mesh rejected; 1 non-manifold and 3 boundary edges were left, the likely cause |
| 12°, 1024, 42 | 9,659 | stops in fairing: "asymmetric sides" |
| 12°, 1024, 43 | 9,837 | stops in fairing: "asymmetric sides" |

No local mesh made this way has passed all 11. On the best mesh the badge miss is small: the longest broken stretch
of rim is 3.5 to 4.0 mm against a limit of 3.0. Seed 43 at 1536 misses by far more, 55 mm at the rear.

**Camera.** The four views are the same; only the assumed field of view differs. On silhouette overlap 12° is
ahead by about 0.01 with seed 43; with seed 42 it is ahead by 0.004 on the sides and behind by 0.003 at the
ends. On the gates 20° is ahead, because both 12° meshes are rejected. Why is not known. 12° was not run at 1536.

**Looks.** 1536 is visibly cleaner than 1024, with two separate lamp units where 1024 leaves torn surfaces, but it
is well behind the hosted mesh we compare with. The grille has no pattern, the windscreen is faceted, the boot has an
extra lip and the rear glass an invented mark. The open mesh has real door and bonnet shut lines; step 3 seals them over. Both
resolutions invent suspension parts inside the wheel arches.

## Time and memory

| | 1024 | 1536 |
| --- | --- | --- |
| Cold, process start to cleaned mesh | 60 s and 112 s | not measured |
| Warm, views to cleaned mesh | 35, 51, 61, 71 s | 68, 78 s |
| Peak torch memory, occupied cells only | 4.6 GB | 7.2 GB |

- Process video memory peaked at 11.4 GB and the whole card at 13.4 GB, counting the desktop.
- **Host memory is the tight one.** The process reached 20.5 GB resident. Swap, sampled at the end of each
  run, reached 12.5 GB for the process and 15.3 GB for all agents, after the second 1536 car in one process.
- Warm runs were mostly slower than the fastest cold one, because the process was swapping by then. Don't quote a
  throughput from the fastest run. One car per process should avoid the worst of it; that was not measured.
- On top of that: step 3 takes 3 to 11 s, step 4 about 3 s, and the assembler 30 to 39 s with xatlas.

## What repeats exactly

At 1024 the same seed gives the same shape latent and raw mesh, byte for byte, in three runs. At 1536 each seed was
generated once, so this is expected there but not shown. Everything after `cumesh`'s GPU
simplifier does not: two cleaned meshes from one raw mesh differ by 0.09 mm on average and 0.29 mm at the 95th
percentile on a 4.6 m car, with about 1% of samples more than 1 mm apart where small pieces are kept or dropped.
A different seed moves the surface by about 12 mm. Pin and cache the raw mesh or the latent, never the cleaned one.

## Traps

- The assembler needs the closed shell. The open mesh has 55,000 to 74,000 boundary edges.
- The double wall seen in older local meshes comes from the narrow-band remesh, not the model: 4 to 10% of rays
  meet a second wall within 20 mm before it, 49 to 93% after.
- Above 49,152 tokens the pipeline quietly lowers the resolution in steps of 128. Log the resolution it used.
- Left and right have not been verified. The reference has a fuel flap on its right rear; the local meshes lost it, and
  they show no other one-sided feature.

## Parked until the factory's local route lands

- **Direct3D-V3 1.1** (MIT; needs the gated DINOv3 ViT-H+ encoder). Never run, and its models
  were never loaded. Its two CUDA kernels build and import without a system CUDA toolkit: `nvidia-cuda-nvcc` 13.0.88 from PyPI with conda-forge GCC 14, because CUDA 13.0 refuses the
  host's GCC 16. Skip the FlashAttention build, which had compiled 10 files after 11 minutes: an adapter over
  torch's own attention matches a float64 reference on random inputs (3e-6 in float32, 1e-2 in bfloat16), not yet in the model. Its default command calls a non-commercial image model; pass a
  coarse mesh and a cut-out image instead.
- **TRELLIS.2-4B**: not downloaded.

## Refresh when

Any pinned version changes, the assembler's gates or reduce route change, the host's memory changes, a second car
goes through, or someone with authority rules on the DINOv3 terms.
