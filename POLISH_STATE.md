# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` (`feature/262-auto-polish-main`) @ `367dd84d` + state commit (Track 1 Wave 2C verified; Track 2 auto-killed).
- **Goal**: Perfect ONLY Richter K3 (`suv`) via **Track 1** (`>= 8.0/10` proof, `>= 9.0/10` gate) before scaling to other cars.

## Track 2 Auto-Kill Log (DO NOT RE-OPEN)
- **Isolated `9ead36c4` (`engine/probe/sdf-car/`, unmerged)**: `10.03–32.02 ms` @ 720p Intel UHD 770 (`marchOnly 3.33–11.53 ms` vs `< 1.50 ms`); `409,570 B` forced `43 mm` spacing (rippled reflections, blocky 40 cm A-pillar).

## Track 1 Status (`track1-v3`: `701,084 B`, `24,316` tris, `1,933,696 B` GPU, `87.27 ms` frame / `83.49 ms` GPU, `0.125` / `0.414` err)
- **Wave 2C (`367dd84d`, PASS)**: All 22 `track1-v3` PNGs opened; `typecheck` + `hero-render 47/47` PASS. Wins: owner's 10-entry `OemMaterial`/`OEM_MATERIALS` + decoupled `materialId` + Pacific Blue metallic flop & Olive satin wrap, **Track B D5 (`trackb-sliced-engine.png`)** black voxel stairs 100% fixed with clean `CUT_CORE` bare-steel rim, razor-clean rear hatch window header & rear bumper reflectors, lower daylight chrome grounded.
- **Wave 2D (Active — `track1-wave2d-lci-taillights-sol-1`)**: 1:1 replacement of rear taillight optics (`engine/page/hero-mesh.ts` + `engine/test/hero-render.mjs`) with the upgraded G01 LCI "Energy Sword / Twin-Pincer" 3D LED taillights (`richter-refs/lci-taillight-lit.jpg` & `lci-taillight-detail.jpg`), followed immediately by the single cold Opus 5.5 review.

## Local Paths & Checks (`knz-omarchy`)
- **GLB / Refs**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb` | `/home/pasha_knz/.village/engine/asset-bench/richter-refs/`
- **Known Traps**: Keep `corner[19] == 0` for `partId`; `CUT_CORE` never samples exterior/detail atlas; no `glow.ts` edits; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads.
