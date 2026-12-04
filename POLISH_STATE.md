# Richter K3 (`suv`) Polish & Architecture Reset State

- **Branch / HEAD**: `t3/9a3d34b1` @ `f50d69f3` (Reset Wave 1 landed; `track1-v7` Baseline + Reset Wave 1 `60K/2MB` caps & `covered()` culling verified).
- **Reset Wave 1 (`f50d69f3`, LANDED)**: Raised `HMS1` caps (`60,000` tris / `2.0 MB`, `u16 <= 65,536` verts), exempted modular/recessed parts (`ENGINE_BAY`, `COCKPIT`, `GRILLE_INTAKE`, `flags & 4`, slots `>= 16`) from exterior voxel `supportedCell()` culling, and added auto-reload/restart for stale `workbench.mjs`/`serve.mjs` daemons. Richter K3 exterior baked at `47,132` tris / `44,513` verts / `1.24 MB`.
- **Wave 3 Pilot Studio Views Ready**: 10 clean studio JPEGs saved in `/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/modules/views/` (`cockpit-dash`, `steering-wheel`, `sport-seat`, `engine-i6`, `rim-699m`).

## Architecture & Velocity Reset Addendum (2026-12-04)
- **Model Routing & Cadence**: **Opus 5.5** (`claudeAgent`) for 3D / Rust geometry / visual look; **Neon** (`antigravity`) for pipeline / infra / tooling; Sonnet strictly for tiny mechanical tasks. Max 1-3 items and 1-3 targeted crops per wave; full 22-shot suite only at milestone sign-off.
- **Reset Wave 2A (Neon — ACTIVE)**: Local headless Blender 4.2 (`~/.local/opt/blender`) + auto-axle `split_wheels_glb.py` + `generate-car-glb.mjs --split-wheels` (Colab optional fallback); unlock `hero-bake.mjs` from `id !== 'suv'` / hardcoded SHA, normalize `hero-mesh.ts` WGSL coordinates (`in.rest / size`), and add landmark-derived generic panel cutter (`hero-landmarks.mjs`) shrinking `richter-k3-cuts.mjs`.
- **Reset Wave 2B (Opus 5.5)**: Independent `HMS1` sub-mesh buffers (`heroSubMeshes` for cockpit, engine bay, 4x instanced hero alloy rim — each with its own `65,535`-vert `u16` space, attachment transform, and distance/open-state LOD; `HERO_PART_ID 16..=23` strictly for tiny exterior bolt-ons) + Rust bake-time panel rim-flange thickening (`hero_panel_rims`).
- **Reset Wave 3 (Opus 5.5 + fal.ai)**: Convert the 5 studio view packs (`cockpit-dash`, `steering-wheel`, `sport-seat`, `engine-i6`, `rim-699m`) to 3D GLBs and wire them into `heroSubMeshes`.
- **Reset Wave 4 (Neon + Opus 5.5)**: Nano Banana image-edited flat-color semantic masks + auto-symmetry, end-to-end Car #2 proof, then full milestone 22-shot capture + Cold Visual Review #10 (`>= 8.0/10`, target `>= 9.0/10`).

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/manifest.json` | **GLB**: `/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/out/richter-k3-lci.glb`
- **Caps**: `HMS1 <= 60,000` tris / `<= 2,000,000` raw/immutable bytes per buffer (`u16 <= 65,536` verts) | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; strictly erasable TS; never emit `k(STEEL, grey(4))` (`1292`); never `archive` threads; NEVER ingest personal user photos/IDs into refs or repo.
