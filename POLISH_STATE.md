# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` @ `4a4318b8` (Wave 4A + Wave 4B-R Option 1 scalable curve-sliced multi-part GLB->HMS1 verified & settled).
- **Goal**: Clear `>= 8.0/10` (`>= 9.0/10` bar) on Track A & Track B for Richter K3 with a scalable photo/GLB -> multi-part `HMS1` pipeline for Cars #2-#11.
- **Wave 4B-R Decision (Option 1 — VERIFIED)**: Retired global B-spline exterior fitting (`richter-k3.mjs` / `hero-multipart.mjs`); kept `bmw-views2-colour.glb` sculpted 330K G01 M-Sport geometry + Rust/Wasm curve-sliced multi-part pipeline.

## Active Wave 4 Roadmap
- **Wave 4A (`657a0f9e`, PASS)**: `64x64x6` city env cubemap (`319.5 KiB` VRAM, `0.255 ms/frame`), studio softboxes, EPFL RGL `oem.wgsl`, badge/plate/floor/camera/fog fixes.
- **Wave 4B-R (`4a4318b8`, PASS)**: Kept 330K sculpted G01 X3 GLB + `hero_preqem.rs` (`hero_despeckle`, `hero_clip_undertray`, `hero_slice_semantic`, `hero_slice_cuts`, `hero_bilateral_fair`) + `(label, partId)` QEM + `richter-k3-cuts.mjs` + `hero-engine-bay.mjs` + airtight `hero-cabin.mjs` + real-GLB badges + variant isolation. Metrics: `25,900` tris (`<= 28K`), `730,312 B` raw / `733,526 B` immutable (`<= 750K`), `1,962,924 B` GPU, `0.177` max silhouette err, `0.403` max deform err, `234/234` CarPlay rays, `partId 0..=15` populated, `709/709` Rust + `0` TS + `hero-mesh 11/11`, `hero-render 55/55`, `asset-workbench 40/40`, `carplay 31/31`. Visually verified `track1-v5c` restores full BMW G01 LCI X3 M-Sport sculpting.
- **Wave 4C (Active — Gemini 4 Neon)**: Mesh-native Track B (`partMask` breakaway debris & hulk culling without voxel blobs, suppress voxel `mechanical` cubes over 3D `ENGINE_BAY`, dual-sided `CUT_CORE` sheared-steel cleave bulkheads, fix `crashed-fl` glass-neighbor black mirror cube + water-tower camera + 3D corner buckling, soot-blackened wreck wheels, lit billowing volumetric fire/smoke + daylight firelight) + 4 Track A micro-polishes (rear wiper white spike, left rear diffuser notch & softer `0.055`-cell panel recess, upper windshield corners & front bumper center facet, side window upper arch & rear quarter C-pillar fin) + unified 22-shot `track1-v5` capture -> Cold Review #9 on Opus 5.5.

## History & Baseline
- **Track 2 Auto-Kill (`9ead36c4`, unmerged)**: `10.03-32.02 ms` @ 720p, `43 mm` ripples — DO NOT RE-OPEN.
- **Review #8 (`review8-track1-v4-cold-opus-1`)**: Track A `5.0/10`, Track B `3.5/10`. Fast Inner Loop (`3d2dd854`), GT7 SDR (`61caecef`), LCI taillights (`244ab62b`) active.

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/` | **Source GLB**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb`
- **Caps**: `HMS1 <= 28,000` tris / `<= 750,000` raw/immutable bytes | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads.
