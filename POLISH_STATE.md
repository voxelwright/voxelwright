# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` @ `9eba6496` (Wave 4A + Wave 4B verified & settled).
- **Goal**: Clear `>= 8.0/10` (`>= 9.0/10` bar) on Track A & Track B for Richter K3 before scaling to Cars #2–#11.
- **Wave 4 Decision (Owner)**: **Split (Option A #1 + Option B Clean Multi-Part Source + Mesh-Native Track B)** — no shader mask workaround on single-blob AI GLB.

## Active Wave 4 Roadmap
- **Wave 4A (`657a0f9e`, PASS)**: `64x64x6` city env cubemap (`319.5 KiB` VRAM, `0.255 ms/frame`), studio softboxes, EPFL RGL `oem.wgsl`, badge/plate/floor/camera/fog fixes.
- **Wave 4B (`9eba6496`, PASS)**: Clean Class-A B-spline multi-part Richter K3 (`23,786` tris, `565,524 B` raw / `568,605 B` immutable, `1,798,072 B` GPU, `corner[19]` `partId` `0..13`, `--hero-only` `2.4–2.6 s`, `0.3171` deform err, `234/234` CarPlay rays, 9 test suites green, 19/19 renders 0 faults). Remaining micro-fixes folded into 4C: `driver-seat` lower-left strip/slit, `badge-front` inner UV smoothness, rear exhaust inner cap + spoiler tuck.
- **Wave 4C (Active — Gemini 4 Neon)**: Mesh-native Track B (`partMask` breakaway debris, dual-sided cleave bulkhead + suppress voxel engine cubes over 3D `ENGINE_BAY`, 3D geometric FL crash buckling + reframed camera off water tower, charred blackened wreck wheels, lit billowing volumetric fire/smoke) + 4 Track A micro-fixes + unified 22-shot `track1-v5` capture (ready for Cold Review #9 on Opus 5.5).

## History & Baseline
- **Track 2 Auto-Kill (`9ead36c4`, unmerged)**: `10.03–32.02 ms` @ 720p, `43 mm` ripples — DO NOT RE-OPEN.
- **Review #8 (`review8-track1-v4-cold-opus-1`)**: Track A `5.0/10`, Track B `3.5/10`. Fast Inner Loop (`3d2dd854`), GT7 SDR (`61caecef`), LCI taillights (`244ab62b`) active.

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/` | **Old GLB (retiring)**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb`
- **Caps**: `HMS1 <= 28,000` tris / `<= 750,000` raw/immutable bytes | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads.
