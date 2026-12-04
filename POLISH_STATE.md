# Richter K3 (`suv`) Polish & Architecture Reset State

- **Branch / HEAD**: `t3/9a3d34b1` @ `330a7468` (Reset Waves 1 & 2A landed; local Blender `4.2.23 LTS`, multi-car `hero-bake`, landmark cuts ready).
- **Reset Wave 2A (`330a7468`, LANDED)**: Installed headless Blender `4.2.23 LTS` at `~/.local/opt/blender`; `split_wheels_glb.py` auto-detects 4 wheel axles & arch radii (`19.5s` local proof, `heroReady5Comp: true`); unlocked `hero-bake.mjs` from `'suv'`/single SHA; normalized `hero-mesh.ts` WGSL coords via `size`; added `hero-landmarks.mjs` shrinking `richter-k3-cuts.mjs` (`414 -> 198` lines).
- **Wave 3 Pilot Studio Views Ready**: 10 clean studio JPEGs in `/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/modules/views/` (`cockpit-dash`, `steering-wheel`, `sport-seat`, `engine-i6`, `rim-699m`).

## Architecture & Model Routing
- **Model Routing (Claude-only)**: Antigravity subscription & API credits low -> run all remaining waves on **`claudeAgent`** (**Opus 5.5** for 3D / Rust geometry / architecture / visual look; **Sonnet 5.5** for tight mechanical/tooling tasks; **Fable 5.2** for complex passes & Cold Visual Review #10). Max 1-3 items & 1-3 targeted crops per wave; full 22-shot suite only at milestone sign-off.
- **Reset Wave 2B (Opus 5.5 — ACTIVE)**: Independent `HMS1` sub-mesh buffers (`heroSubMeshes` for cockpit, engineBay, 4x instanced rim — each with own 65,535-vert `u16` space, transform, LOD; `HERO_PART_ID 16..=23` strictly for tiny exterior bolt-ons) + Rust bake-time panel rim-flange thickening (`hero_panel_rims`).
- **Reset Wave 3 (Opus 5.5)**: Wire the 5 fal.ai modular GLBs (`cockpit-dash`, `steering-wheel`, `sport-seat`, `engine-i6`, `rim-699m`) into `heroSubMeshes` & `wheels.ts`.
- **Reset Wave 4 (Opus/Sonnet)**: Nano Banana image-edited flat-color semantic masks + auto-symmetry, end-to-end Car #2 proof, then full milestone 22-shot capture + Cold Visual Review #10 (`>= 8.0/10`, target `>= 9.0/10`).

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/manifest.json` | **GLB**: `/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/out/richter-k3-lci.glb`
- **Caps**: `HMS1 <= 60,000` tris / `<= 2,000,000` raw/immutable bytes per buffer (`u16 <= 65,536` verts) | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; strictly erasable TS; never emit `k(STEEL, grey(4))` (`1292`); never `archive` threads; NEVER ingest personal user photos/IDs into refs or repo.
