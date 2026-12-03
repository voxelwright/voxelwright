# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` (`feature/262-auto-polish-main`) @ `26652d7b` + state commit (Track 1 Wave 1 verified; Track 2 auto-killed).
- **Goal**: Perfect ONLY Richter K3 (`suv`) via **Track 1** (`>= 8.0/10` proof, `>= 9.0/10` gate) before scaling to other cars.

## Track 2 Auto-Kill Log (DO NOT RE-OPEN)
- **Isolated `9ead36c4` (`engine/probe/sdf-car/`, unmerged)**: `10.03–32.02 ms` @ 720p Intel UHD 770 (`marchOnly 3.33–11.53 ms` vs `< 1.50 ms`); `409,570 B` forced `43 mm` spacing (rippled reflections, blocky 40 cm A-pillar).

## Track 1 Status & Active Polish Queue (`track1-wave1`: `676,548 B`, `23,646` tris)
- **Wave 1 (`26652d7b`, PASS)**: Fender vent bleed fixed; `driver-seat` A-pillar gap closed (`81/81` probes, `117/117` CarPlay rays); smooth door/hood/glass ribbons; `corner[19] == 0` intact.
- **Wave 2A (Active — `track1-wave2a-pbr-optics-sol-1`)**:
  - **Shared Polyphony-style PBR**: Dual-lobe GGX BRDF (`F0 = 0.04` dielectric coat `r~0.045–0.075`, `(1-coatF)` energy attenuation, view flop), shared OEM Material Preset Table (physically valid dark trim/liner/rubber/chrome/glass — zero hand-brightening, zero `53°–57°` clamps, zero `0.39` Fresnel cap, zero 80% sky desaturation), real `sky-lut.ts` (`skyView` + L2 SH) IBL eliminating neon baby-blue daylight chrome (**D3**). Verify noon, fog, sunset, night, and saturated paint (`navy`/red) for zero lilac shift.
  - **D2 (Optics & Badges)**: Ref-6 headlight (thin amber top louver brow, twin white hex U-DRLs, dual metallic projectors, night beam), crimson rear L-blades, crisp silver Richter CNC roundel + sans-serif `8VXL415` plate.
  - **D1 Border Cleanup**: Stronger tangential Taubin polyline fairing along 2-layer rocker/diffuser/window borders (`<= 28K` tris / `<= 750 KB`).
- **Wave 2B (Queued — Track B Destruction)**:
  - **D5**: Hide/clip jagged black voxel-staircase rim poking along surviving body cut edge in `trackb-sliced-engine.png`.
  - **D6**: Keep `trackb-wreck-*` upright (no turtle-flip), eliminate white road confetti, darken ejected panel inner steel face.

## Local Paths & Checks (`knz-omarchy`)
- **GLB / Refs**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb` | `/home/pasha_knz/.village/engine/asset-bench/richter-refs/`
- **Known Traps**: Keep `corner[19] == 0` untouched for post-8.0 `partId`; `CUT_CORE` never samples exterior atlas; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); keep `antigravity_antigravity_api <= 1` concurrent; never `archive` finished threads.
