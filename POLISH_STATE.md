# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` (`feature/262-auto-polish-main`) @ `69bdab2f` + state commit (Phase 0+0.5 workbench complete; `v21` baseline rendered).
- **Status: PIVOT TRIGGERED** — Review #4 (`v18`): `5.2/4.3` -> Review #5 (`v20`): `5.5/5.0` -> Review #6 (`v21`, cold Opus 5.5): **`5.0/4.0`**. Below `<7.5/10` threshold; halting 2.5 cm voxel whack-a-mole and proposing **Hybrid Smooth Hero Mesh (Track A) + Solid-Core Planar-Clipped Destruction (Track B)** for owner go-ahead.
- **Gate**: Perfect ONLY Richter K3 (`suv`) until Track A & Track B score `>= 9.0/10` (`0 [BLOCKING]`) before scaling to other cars.

## Local Assets, References & Workbench CLI (`knz-omarchy`)
- **GLB / Refs**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb` | `/home/pasha_knz/.village/engine/asset-bench/richter-refs/` (`uploaded_media_*.jpg`)
- **Workbench State / Assets / Renders**: `.voxelwright/workbench/` (`assets/suv.json`, `assets/suv.prov.*`, `renders/v21/`, `daemon.json`)
- **CLI**: `node engine/sf/workbench.mjs run richter-all [--bake] [--shots a,b] [--crop u0,v0,u1,v1 --baseline <dir>] --out <dir>` | `pick <u> <v>` / `--box u0,v0,u1,v1 --grid 5` | `knobs <json|--reset>` | `sweep` | `check --static`
- **Unit Checks**: `npm --prefix engine run typecheck && node engine/test/workbench-tooling.mjs && node engine/test/bake-mesh.mjs && node engine/test/skin-clip.mjs && node engine/test/car-destruction.mjs`

## Review #6 Active Defect Queue (`.voxelwright/workbench/renders/v21/`)
- **A1 [STRUCTURAL/SHADER]** Windows look like black gloss paint w/ wobbly highlights & staircase frames (`podium-white-side.png`, `podium-wheel.png`, `podium-badge-rear.png`).
- **A2 [HEURISTIC/BAKER]** FL lower bumper black torn hole + smeared white front lip (`podium-white-3q.png`, `podium-headlight.png`, `city-day-3q.png`, `city-night-front.png`, `trackb-crashed-fl.png`).
- **A3 [STRUCTURAL GRID]** Ragged stair-stepped wheel arches, sills, roofline, notched rear diffuser (`podium-white-side.png`, `podium-badge-rear.png`, `podium-wheel.png`).
- **A4 [STRUCTURAL NORMALS]** Melted contour-line paint highlights across doors & tailgate (`podium-white-side.png`, `podium-neon-rear.png`, `podium-badge-rear.png`).
- **A5 [STRUCTURAL/INTERIOR]** Driver view A-pillar jagged black blob + floating shards, broken hood sliver (`driver-seat.png`).
- **B1 [DEFORM BUG]** Crash damage painted-on scuff/cracked texture; bumper/hood/fender silhouette uncrumpled (`trackb-crashed-fl.png`).
- **B2 [STRUCTURAL FORMAT]** Cleaved pieces are hollow 1-cell eggshell skins w/ jagged black rims + blocky toy engine cubes (`trackb-sliced-engine.png`).
- **B3 [DESTRUCTION BUG]** Wreck body uniform charcoal; zero surviving white paint/lights/plate, reads generic hatchback (`trackb-wreck-front.png`, `trackb-wreck-rear.png`).
- **B4 [STRUCTURAL/DESTRUCTION]** Loose debris looks like stretched cardboard / paper-thin unburned inner panels (`trackb-wreck-front.png`, `trackb-wreck-rear.png`).
- **B5 [FX/BAKER]** White confetti specks around wrecks (`trackb-wreck-front.png`, `trackb-wreck-rear.png`) + FL hole (`trackb-crashed-fl.png`).

## Known Traps
1. **`march.day == 0` kills shadows & scorch**: Never gate `under.ts` shadows/scorch on `march.day` or `alive.things.length > 0`.
2. **`voidFade` erases sky below horizon**: Composite `evalNeonVWall` in `march-shade.ts` AFTER `voidFade`.
3. **`inCabinShell` & `lining` blackening**: Never let `!fromSeat` overwrite `inner==0u`; handle `cleavedExteriorPaint`/`cleavedCutSteel`.
4. **No backticks in WGSL template strings** (`*.ts`) and **never emit `k(STEEL, grey(4))` (`1292`)** in `chassis.mjs`/`bake-mesh.mjs`.
5. **`World.setPodium()` octree release**: Switching `podium <-> city` must release all slots and wait for `stale === 0`.
