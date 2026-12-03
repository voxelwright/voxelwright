# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` (`feature/262-auto-polish-main`) @ `06cbbf0b` + state commit (Track 1 Wave 2A verified; Track 2 auto-killed).
- **Goal**: Perfect ONLY Richter K3 (`suv`) via **Track 1** (`>= 8.0/10` proof, `>= 9.0/10` gate) before scaling to other cars.

## Track 2 Auto-Kill Log (DO NOT RE-OPEN)
- **Isolated `9ead36c4` (`engine/probe/sdf-car/`, unmerged)**: `10.03–32.02 ms` @ 720p Intel UHD 770 (`marchOnly 3.33–11.53 ms` vs `< 1.50 ms`); `409,570 B` forced `43 mm` spacing (rippled reflections, blocky 40 cm A-pillar).

## Track 1 Status (`track1-wave2a`: `674,848 B`, `23,526` tris, `0.125` max silhouette err)
- **Wave 2A (`06cbbf0b`, PASS)**: All 17 PNGs opened; `typecheck` PASS. Wins: Ref-6 headlights, silver CNC roundels, `8VXL415` plate, sculpted rear L-blades, rich zero-lilac `navy` metallic paint, crisp `driver-seat` gauges/CarPlay.
- **Wave 2B (Active — `track1-wave2b-borders-chrome-trackb-sol-1`)**:
  - **Cluster A (Borders & Reflectors)**: Dual-graph sawtooth ironing in `hero_topology.rs` + pre/post-QEM tangential fairing (`2.2`-cell arc, `55°` corner angle) in `hero_qem.rs`; shade unpowered `LAMP sub==0` bumper reflectors amber/crimson instead of black.
  - **Cluster B (Chrome IBL & Atlas Hook)**: Fix sky-blue daylight upward `CHROME_METAL` via Lagarde specular occlusion + roughness-aware urban canyon IBL; export `OemMaterialPreset`/`OEM_MATERIALS` cleanly (parallel EPFL RGL branch); add optional shared `detailAtlas` (`1×1` fallback, 4 focal zones only, bulk textureless, `glow.ts` untouched).
  - **Cluster C (D5 Sliced Rim)**: Hide non-mechanical body-shell voxels within `0.75` cells of `hero.planes` in `heroFaceCovered()` (`hero-vehicle.ts`) so `CUT_CORE` bare steel rim shows with zero black voxel teeth.
  - **Cluster D (D6 Wreck)**: Moderate `bodies.rs` hulk blast `kick_vel`/`kick_spin` to land upright on squashed tires; seed full-body blast `HeroHeat` on hulk & panels + darken `!front` steel; replace white road confetti (`main.ts`) with dark crumbs/ash.

## Local Paths & Checks (`knz-omarchy`)
- **GLB / Refs**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb` | `/home/pasha_knz/.village/engine/asset-bench/richter-refs/`
- **Known Traps**: Keep `corner[19] == 0` for `partId`; `CUT_CORE` never samples exterior/detail atlas; no `glow.ts` edits; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads.
