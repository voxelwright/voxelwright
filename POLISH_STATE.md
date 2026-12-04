# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` (`feature/262-auto-polish-main`) @ `79e4c086` + state commit (GT7 `origin/main` merge `61caecef` + Wave 3B `79e4c086` verified).
- **Goal**: Perfect ONLY Richter K3 (`suv`) via **Track 1** (`>= 8.0/10` proof, `>= 9.0/10` gate) before scaling to other cars.

## Track 2 Auto-Kill Log (DO NOT RE-OPEN)
- **Isolated `9ead36c4` (`engine/probe/sdf-car/`, unmerged)**: `10.03–32.02 ms` @ 720p Intel UHD 770 (`marchOnly 3.33–11.53 ms` vs `< 1.50 ms`); `409,570 B` forced `43 mm` spacing (rippled reflections, blocky 40 cm A-pillar).

## Track 1 Status (`track1-v4`: `719,424 B` raw, `25,022` tris, `1,952,036 B` GPU, `0.177` / `0.414` err, `corner[19] == 0`, `117/117` CarPlay rays, GT7 `podium-white-3q` `1,988 ms` capture / `richter-all` `87.6 s`)
- **Wave 2C (`367dd84d`, PASS)**: Owner 10-entry `OemMaterial`/`OEM_MATERIALS` + decoupled `materialId` + Pacific Blue/Olive flop; Track B D5 slice fixed.
- **Wave 2D (`244ab62b`, PASS)**: `typecheck` + `hero-render 48/48` PASS; 1:1 G01 LCI "Energy Sword / Twin-Pincer" LED taillights matching both LCI refs.
- **Cold Visual Review #7 (`review7-track1-v3-cold-opus-1`, `claude-opus-5-5`, settled)**: **Track A 6/10**, **Track B 4/10** — confirmed zero structural ceiling; every blocker is fixable.
- **Wave 3A (`2570eda3`, PASS, settled)**: All 18 Track A renders + 12× 4× crops inspected; A1–A5 resolved (`hero-render 53/53`, `hero-mesh 11/11`, `cargo 701`, 0 faults).
- **Fast Inner Visual Loop (`3d2dd854` from `7a25c9c4`, PASS, settled)**: Verified `typecheck` + `workbench-tooling 14/14`; measured `2.88×` podium GPU speedup (`79.14 -> 27.47 ms` at `MAE 0.56–1.15`), byte-identical `--hero-only`, batched `stageShot`, auto 4× `--crops`.
- **Wave 3B (`61caecef` + `79e4c086`, PASS, settled)**: Clean `origin/main` merge (GT7 default SDR tone mapper `35fcedb1`) + B1–B5 overhaul verified across all 22 full-size GT7 renders & 16× 4× crops; all checks green (`typecheck` 0, `cargo 702`, `hero-mesh 11/11`, `hero-render 52/52`, `bake-mesh 9/9`, `skin-clip 74/74`, `car-destruction 38/38`, `workbench-tooling 14/14`, `car-chassis 7/7`, `sky-lut 22/22`, `postfx-themes 14/14`, 0 faults).
- **Cold Visual Review #8 (Active — `review8-track1-v4-cold-opus-1`, `claude-opus-5-5`, `thought_level: "high"`)**: Unanchored cold visual gate over the 22 clean beauty PNGs in `.voxelwright/workbench/renders/review8-candidate/` beside all 8 reference photos in `richter-refs/`. Post-gate: `4173c189` EPFL RGL 200+ catalog fitter (`tools/hms1/results/oem.wgsl`).

## Local Paths & Checks (`knz-omarchy`)
- **GLB / Refs**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb` | `/home/pasha_knz/.village/engine/asset-bench/richter-refs/`
- **Known Traps**: Keep `corner[19] == 0` for `partId`; `CUT_CORE` never samples exterior/detail atlas; no `glow.ts` edits; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads.
