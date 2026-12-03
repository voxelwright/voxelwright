# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` (`feature/262-auto-polish-main`) @ `b18d66cd` + state commit (Phase 0+0.5 complete; `v21` Review #6 `5.0/4.0`; Track 2 auto-killed; Track 1 Slice 1A verified).
- **Goal**: Perfect ONLY Richter K3 (`suv`) via **Track 1 (Hybrid Smooth Hero Mesh + Solid Volumetric Core)** (`>= 8.0/10` proof, `>= 9.0/10` gate) before scaling to other cars.

## Track 2 Auto-Kill Log (DO NOT RE-OPEN)
- **Isolated commit `9ead36c4` (`engine/probe/sdf-car/`, unmerged)**: Failed `< 1.50 ms` @ `1280×720` gate on Intel UHD 770.
  - GPU pass ms: `podium-3q` **`10.03 ms`** (`marchOnly 3.43 ms`, `floorOnly 2.76 ms`), `podium-side` **`11.37 ms`**, `driver-apillar` **`32.02 ms`** (`marchOnly 11.53 ms`), `cleaved` **`10.52 ms`**.
  - `409,570 B` brick VRAM forced `43 mm` spacing (`B=6, S=9`, 279 bricks, `[45,63,72]` `r16float`), causing rippled reflections, blocky 40 cm A-pillar bands, ragged window borders, and `2.82°` `±0.1 mm` seam jump.

## Track 1 Status & Verified Slice 1A Metrics (`b18d66cd`)
- **Slice 1A (Done & Verified, 10/10 `hero-mesh.mjs`)**: `395,796 B` `HMS1` (`399,135 B` immutable total), `14,914` tris (`13,316` exterior + `1,598` `CABIN_SHELL`), `12,026` verts across 7 layers; `0.25` fine-cell silhouette max, `0.494` `crashed-fl` deform max, `117/117` CarPlay 40 cm rays clear; clean 5-view masks (`engine/sf/masks/suv/`). Note: user approved relaxing `HMS1` cap up to `<= 28K tris / <= 750 KB` if curve fidelity ever needs it.
- **Slice 1B (In progress — `track1-slice1b-sol-1`)**: `hero-mesh.ts` renderer, `*Vel` 2-target MRT, `surfaceAux`, 3D crumple normals, 4-plane cleave + `CUT_CORE` sheared cap (never sample exterior grille/detail atlas onto cut faces!), live 3D occupancy coupling, uneven charring + dark soot crumbs.
- **Slice 1C (Pending Slice 1B)**: Wire `living.ts`, `main.ts`, `podium-refl.ts`, `workbench*.ts`, `shader-probe.ts`, `workbench.mjs`.

## Local Assets & Commands (`knz-omarchy`)
- **GLB / Refs**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb` | `/home/pasha_knz/.village/engine/asset-bench/richter-refs/`
- **Specs**: `.voxelwright/workbench/specs/track1-spec.md` | `.voxelwright/workbench/specs/track2-spec.md`
- **Workbench CLI**: `node engine/sf/workbench.mjs run richter-all [--bake] [--shots a,b] [--crop u0,v0,u1,v1 --baseline <dir>] --out <dir>` | `pick` | `knobs` | `sweep` | `check --static`
- **Checks**: `npm --prefix engine run typecheck && node engine/test/hero-mesh.mjs --glb ~/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb && node engine/test/bake-mesh.mjs && node engine/test/skin-clip.mjs && node engine/test/car-destruction.mjs && node engine/test/workbench-tooling.mjs`

## Known Traps
1. **`march.day == 0` kills shadows & scorch**: Never gate `under.ts` shadows/scorch on `march.day` or `alive.things.length > 0`.
2. **`voidFade` erases sky below horizon**: Composite `evalNeonVWall` in `march-shade.ts` AFTER `voidFade`.
3. **`CUT_CORE` & `lining` safeguards**: Cleaved cross-section cap strips MUST strictly shade as sheared bare sheet-metal / dark core and NEVER sample exterior grille/detail atlas projections. Never let `!fromSeat` `inCabinShell` overwrite `inner==0u`.
4. **No backticks in WGSL template strings** (`*.ts`) and **never emit `k(STEEL, grey(4))` (`1292`)** in `chassis.mjs`/`bake-mesh.mjs`.
5. **QEM seam locking & API pacing**: Unlock raw Blender UV seams in QEM (`>= 3`-layer junctions & `> 40°` boundary corners only). Keep `antigravity_antigravity_api` `<= 1` concurrent worker. Never `archive` finished child threads (only `settle`).
