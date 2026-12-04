# Richter K3 (`suv`) Polish & Architecture Reset State

- **Branch / HEAD**: `t3/9a3d34b1` @ `83776e6e` (Wave 5 committed & settled; `track1-v7` captured).
- **Stage 0 (`0628f551`) + Wave 5 (`83776e6e`, LANDED)**:
  - Integrated clean 5-component `richter-k3-lci.glb` (`564c527b...`, `321,786` body + `4x140` wheels, 4K PBR PNGs, `MID = 45`, `richter-hero:10:lci-curve-sliced:hms1`), symmetric reviewed masks, LAMP/atlas normal smoothing, pearl chrome, G01 cockpit trim, and Track B engine bay/wreck fixes.
  - Known remaining gap (`track1-v7`): QEM vertex/tri pressure + exterior `supportedCell()` `covered()` culling on recessed grille backing/modular interiors; blocky hand-coded cockpit/engine bay/rims; slow mega-waves & stale daemon reloads.

## Architecture & Velocity Reset Roadmap (2026-12-04)
- **Velocity Cadence**: Max **1-3 tightly scoped items** and **1-3 targeted crops** per worker wave; full 22-shot suite only at milestone sign-off.
- **Reset Wave 1 (Foundation Infra — ACTIVE)**: Lift `HMS1` caps (`28K / 750 KB` -> `60,000` tris / `2.0 MB`, within `u16 <= 65,536` verts) + reserve modular `HERO_PART_ID` slots (`16..=23`), fix `covered()` culling (`partMask` + clip planes for `ENGINE_BAY`, `COCKPIT`, `GRILLE_INTAKE`, `flags & 4`, modular `>= 16`), auto-reload/restart stale daemon in `workbench.mjs`.
- **Reset Wave 2 (Panel Rims & Modular Slots)**: Automatic Rust bake-time panel rim-flange thickening/backing for opening/breakaway panels + modular sub-mesh slot loader/LOD (including 4x instanced hero alloy rim centers on analytical tire barrels).
- **Reset Wave 3 (Nano Banana -> 3D Modular Pilot)**: Studio views -> Image-to-3D for cockpit kit (dash+console, steering wheel, mirrored front seat), reusable engine bay insert, and 1 hero 699M rim center.
- **Reset Wave 4 (Auto-Masks & Car #2 Proof)**: Nano Banana image-edited flat-color semantic masks aligned to studio orthos + auto-symmetry, proven on Car #2 before milestone 22-shot capture + Cold Visual Review #10 (`>= 8.0/10`, target `>= 9.0/10`).

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/manifest.json`
- **Source GLB**: `/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/out/richter-k3-lci.glb`
- **Caps**: `HMS1 <= 60,000` tris / `<= 2,000,000` raw/immutable bytes (`u16 <= 65,536` verts) | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; strictly erasable TS; never emit `k(STEEL, grey(4))` (`1292`); never `archive` threads; NEVER ingest personal user photos/IDs into refs or repo.
