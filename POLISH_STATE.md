# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` @ `7acce259` (Wave 4A + 4B-R + 4C settled; curated synthetic/CC `richter-refs/manifest.json` ready).
- **Goal**: Clear `>= 8.0/10` (`>= 9.0/10` bar) on Track A & Track B for Richter K3 with a scalable photo/GLB -> multi-part `HMS1` pipeline for Cars #2-#11.
- **Wave 4B-R Decision (Option 1 — VERIFIED)**: Retired global B-spline exterior fitting (`richter-k3.mjs` / `hero-multipart.mjs`); kept `bmw-views2-colour.glb` sculpted 330K G01 M-Sport geometry + Rust/Wasm curve-sliced multi-part pipeline.

## Active Wave 4 Roadmap
- **Wave 4A (`657a0f9e`, PASS)**: `64x64x6` city env cubemap (`319.5 KiB` VRAM, `0.255 ms/frame`), studio softboxes, EPFL RGL `oem.wgsl`, badge/plate/floor/camera/fog fixes.
- **Wave 4B-R (`4a4318b8`, PASS)**: Kept 330K sculpted G01 X3 GLB + `hero_preqem.rs` + `(label, partId)` QEM + `richter-k3-cuts.mjs` + `hero-engine-bay.mjs` + airtight `hero-cabin.mjs` + real-GLB badges + variant isolation.
- **Wave 4C (`7acce259`, PASS w/ 4 crop follow-ups -> 4D)**: Mesh-native Track B (`partMask` breakaway debris & hulk culling without voxel troughs, voxel `mechanical` bricks suppressed over 3D `ENGINE_BAY`, `crashed-fl` mirror black cube fixed & reframed off water tower, soot-blackened wreck wheels, daylight firelight + billowing smoke) + Track A micro-polishes (rear wiper spike, left diffuser notch, windshield header corners, softer `0.055` panel seams). `26,086` tris, `730,628 B` raw, `0.1768` silhouette err, `0.4026` deform err, `234/234` CarPlay rays, 22/22 `track1-v5` shots captured (0 errors).
- **Wave 4D (Active — Gemini 4 Neon)**: BMW G01 LCI Adaptive LED headlights (kill `DETAIL_ATLAS` ghosting, deep gloss-black smoked housing, dual wide angular L/U DRL blades + tangent-space parallax projectors + continuous amber brow under ribbed visor) + reusable parametric 3D twin-kidney grille (`engine/sf/hero-grille.mjs`: connected brushed pearl-chrome surround + 7 beveled chrome-edged/gloss-black-cheeked vertical slats/side over recessed dark radiator core + clean lower M-Sport intakes) + 4 `track1-v5` crop fixes (dark finned wreck radiator core, `makeCaps` exterior-only + matte arch apron, `crashed-fl` wheel camber & directional scrape streaks, rear-quarter window sliver) + Permanent Process Upgrade (`--refs` side-by-side `ref-compare.png`, mandatory `headlight-l`/`grille`/`taillight-l` 4x crops, 3 programmatic regression gates, `.agents/skills/vehicle-pipeline/SKILL.md`) -> unified 22-shot `track1-v6` + mandatory fresh unanchored 10-Zone Visual Critic (Cold Review #9).

## History & Baseline
- **Track 2 Auto-Kill (`9ead36c4`, unmerged)**: `10.03-32.02 ms` @ 720p, `43 mm` ripples — DO NOT RE-OPEN.
- **Review #8 (`review8-track1-v4-cold-opus-1`)**: Track A `5.0/10`, Track B `3.5/10`. Fast Inner Loop (`3d2dd854`), GT7 SDR (`61caecef`), LCI taillights (`244ab62b`) active.

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/manifest.json` | **Source GLB**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb`
- **Caps**: `HMS1 <= 28,000` tris / `<= 750,000` raw/immutable bytes | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads; NEVER ingest personal user photos/IDs into refs or repo.
