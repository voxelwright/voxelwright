# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` (`feature/262-auto-polish-main`) @ `787043d8` + state commit (Track 1 Wave 2B verified; Track 2 auto-killed).
- **Goal**: Perfect ONLY Richter K3 (`suv`) via **Track 1** (`>= 8.0/10` proof, `>= 9.0/10` gate) before scaling to other cars.

## Track 2 Auto-Kill Log (DO NOT RE-OPEN)
- **Isolated `9ead36c4` (`engine/probe/sdf-car/`, unmerged)**: `10.03–32.02 ms` @ 720p Intel UHD 770 (`marchOnly 3.33–11.53 ms` vs `< 1.50 ms`); `409,570 B` forced `43 mm` spacing (rippled reflections, blocky 40 cm A-pillar).

## Track 1 Status (`track1-v2`: `705,084 B`, `24,316` tris, `93.59 ms` frame / `83.15 ms` GPU, `0.125` err)
- **Wave 2B (`787043d8`, PASS)**: All 21 `track1-v2` PNGs opened; `typecheck` + `hero-render 39/39` PASS. Wins: smooth side rocker & rear diffuser, amber/crimson bumper reflectors, zero blue daylight chrome, upright charred wreck (`trackb-wreck-*`) with zero white confetti & scorched ejected panels.
- **Wave 2C (Active — `track1-wave2c-oem-table-cleave-plane-sol-1`)**:
  - **10-Entry `OemMaterial` / `OEM_MATERIALS`**: Wire owner's exact starter table (`baseColor`, `metallic`, `roughness`, `coatWeight`, `coatRoughness`, `flopColor`, `flopPower`) with decoupled `materialId` indirection + grazing flop in `hero-mesh.ts` (keeping urban IBL preventing blue lower chrome at `r=0.04`).
  - **Track B D5 (`trackb-sliced-engine.png`)**: Fix `living.ts:1022` `clipHeroPlane` (`params[6] > 0` rejected!), ensure `pieces.ts` refits after `attachHero` so surviving body & detached nose get real `CUT_CORE` bare-steel rims and zero black voxel stairs around the cut.
  - **Window Headers & Reflector Tick**: Raise `hero_qem.rs` pre-QEM fairing to `(8, 0.28)` + fix grazing `hero_topology.rs` votes/barbs on windshield top header, rear window top edge, and rear reflector inner tick.

## Local Paths & Checks (`knz-omarchy`)
- **GLB / Refs**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb` | `/home/pasha_knz/.village/engine/asset-bench/richter-refs/`
- **Known Traps**: Keep `corner[19] == 0` for `partId`; `CUT_CORE` never samples exterior/detail atlas; no `glow.ts` edits; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads.
