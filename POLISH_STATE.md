# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` (`feature/262-auto-polish-main`) @ `464b63e4` + state commit (Track 1 Slices 1A–1C integrated, 17/17 rendered; Track 2 auto-killed).
- **Goal**: Perfect ONLY Richter K3 (`suv`) via **Track 1** (`>= 8.0/10` proof, `>= 9.0/10` gate) before scaling to other cars.

## Track 2 Auto-Kill Log (DO NOT RE-OPEN)
- **Isolated `9ead36c4` (`engine/probe/sdf-car/`, unmerged)**: `10.03–32.02 ms` @ 720p on Intel UHD 770 (`marchOnly 3.33–11.53 ms` vs `< 1.50 ms` gate); `409,570 B` forced `43 mm` spacing causing rippled reflections & blocky 40 cm A-pillar bands.

## Track 1 Status & Active Polish Queue (`track1-v1`)
- **Slices 1A–1C Done**: `b18d66cd`, `ff1c7a0b`, `464b63e4` (typecheck, `hero-mesh` 10/10, `hero-render` 38/38, `bake-mesh` 9/9, `skin-clip` 74/74, `car-destruction` 38/38, `workbench-tooling` 11/11, `car-chassis` 7/7, `carplay` 31/31; 17/17 `track1-v1` zero errors/blank frames).
- **Wave 1 (Active — Mesh, Masks & Cabin)**:
  - **D1**: Relax `HMS1` cap to `<= 28K tris / <= 750 KB`; smooth 2-layer semantic polylines (rocker sill, rear diffuser, window frames); fair `BODY_PAINT`/`GLASS` normals & flatten AI normal-map noise for unbroken ribbons; remove L-shaped grey fender vent bleed behind front wheel arch (`podium-white-side`, `podium-neon-rear`, `podium-badge-rear`, `podium-wheel`, `city-day-3q`).
  - **D4**: Close gap under left A-pillar/cowl leaking street + soften `#000000` A-pillar & lower windshield hood reflection (`driver-seat.png`).
- **Wave 2 (Queued — Optics, Badges, Chrome & Track B)**:
  - **D2**: Headlight Ref-6 amber louver brow + bright twin hex U-DRLs + dual projectors; brighter crimson taillights; crisp Richter CNC roundel + clean `8VXL415` typography (`podium-headlight`, `podium-badge-front/rear`, `podium-neon-rear`).
  - **D3**: Neutralize neon baby-blue daylight `CHROME_METAL` reflection (`city-day-3q`, `trackb-crashed-fl`, `trackb-sliced-engine`).
  - **D5**: Eliminate jagged black voxel-staircase rim along surviving body cut edge (`trackb-sliced-engine`).
  - **D6**: Keep `trackb-wreck-*` upright, suppress white road confetti specks, darken ejected panel inner steel face (`trackb-wreck-front/rear`).

## Local Paths & Commands (`knz-omarchy`)
- **GLB / Refs**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb` | `/home/pasha_knz/.village/engine/asset-bench/richter-refs/`
- **CLI**: `node engine/sf/workbench.mjs run richter-all [--bake] [--shots a,b] [--crop u0,v0,u1,v1 --baseline <dir>] --out <dir>` | `pick` | `knobs` | `sweep` | `check --static`
- **Known Traps**: Never gate `under.ts` on `march.day` or `alive.things.length > 0`; `evalNeonVWall` after `voidFade`; `CUT_CORE` never samples exterior atlas; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); keep `antigravity_antigravity_api <= 1` concurrent; never `archive` finished threads.
