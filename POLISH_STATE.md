# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` @ `daf069c3` (Wave 4A + Wave 4B infra verified; Wave 4B shape pivoted via Option 1 -> Wave 4B-R).
- **Goal**: Clear `>= 8.0/10` (`>= 9.0/10` bar) on Track A & Track B for Richter K3 with a scalable photo/GLB -> multi-part `HMS1` pipeline for Cars #2-#11.
- **Wave 4B-R Decision (Owner — Option 1)**: Retire global B-spline exterior fitting (`richter-k3.mjs` / `hero-multipart.mjs`, which lost G01 M-Sport sculpting); keep `bmw-views2-colour.glb`'s sculpted 330K geometry + general Rust/Wasm curve-sliced multi-part pipeline.

## Active Wave 4 Roadmap
- **Wave 4A (`657a0f9e`, PASS)**: `64x64x6` city env cubemap (`319.5 KiB` VRAM, `0.255 ms/frame`), studio softboxes, EPFL RGL `oem.wgsl`, badge/plate/floor/camera/fog fixes.
- **Wave 4B Infra (`9eba6496`, KEPT)**: `corner[19]` `partId` (`0..=31`) + `partMask` in `hero_format.rs`/`hero-mesh.ts`, `HERO_PART_ID` `0..13`, `--hero-only`, procedural `ENGINE_BAY` (`partId = 9`).
- **Wave 4B-R (Active — Gemini 4 Neon)**: Keep 330K sculpted GLB surface; add Rust/Wasm `hero_despeckle` + exact smooth-SDF triangle slicing (`5`-view contours & `partId` `0..13` panels) + feature-preserving bilateral normal-guided vertex fairing + undertray/wheel-arch sealing + `(label, partId)` QEM + extracted `hero-engine-bay.mjs` + airtight `COCKPIT`; verify `track1-v5c` G01 X3 shape before Track B.
- **Wave 4C (Queued after `track1-v5c` visual gate)**: Mesh-native Track B (`partMask` breakaway debris, dual-sided cleave bulkhead + suppress voxel engine cubes over 3D `ENGINE_BAY`, 3D FL crash buckling, charred wreck wheels, volumetric fire/smoke) + unified 22-shot `track1-v5` -> Cold Review #9 on Opus 5.5.

## History & Baseline
- **Track 2 Auto-Kill (`9ead36c4`, unmerged)**: `10.03-32.02 ms` @ 720p, `43 mm` ripples — DO NOT RE-OPEN.
- **Review #8 (`review8-track1-v4-cold-opus-1`)**: Track A `5.0/10`, Track B `3.5/10`. Fast Inner Loop (`3d2dd854`), GT7 SDR (`61caecef`), LCI taillights (`244ab62b`) active.

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/` | **Source GLB**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb`
- **Caps**: `HMS1 <= 28,000` tris / `<= 750,000` raw/immutable bytes | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads.
