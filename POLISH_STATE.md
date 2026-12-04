# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` @ `efb3a1b5` (Waves 4A-4D & Cold Review #9 settled; awaiting owner Persevere/Pivot call before Wave 5).
- **Goal**: Clear `>= 8.0/10` (`>= 9.0/10` bar) on Track A & Track B for Richter K3 with a scalable photo/GLB -> multi-part `HMS1` pipeline for Cars #2-#11.
- **Wave 4B-R Decision (Option 1 — VERIFIED)**: Retired global B-spline exterior fitting (`richter-k3.mjs` / `hero-multipart.mjs`); kept sculpted `HMS1` + Rust/Wasm curve-sliced multi-part pipeline.

## Cold Review #9 & Next Step (Awaiting Owner Decision)
- **Cold Review #9 (`review9-track1-v6-cold-opus-1`, Opus 5.5, unanchored 10-zone audit)**: **Track A `5.8/10`** (was `5.0/10`), **Track B `4.8/10`** (was `3.5/10`) — **DOES NOT CLEAR RELEASE BAR**.
  - Top 5 verified blockers: (1) `bmw-views2-colour.glb` front fascia reads as X5 (wide hexagonal crumpled intakes) rather than X3 LCI + heavy dark center grille block; (2) grille `+` crosshairs, uneven slats/gunmetal surround, torn hood-to-grille edge (`podium-badge-front.png`), ragged splitter & pink-chrome chin; (3) wavy door reflections (`city-noon-black-3q.png`), false door/fender shading steps, crumpled-foil taillight lens (`taillight-l.png`), jagged cockpit hood; (4) bare black box dashboard, massive slab A-pillar & generic steering wheel (`driver-seat.png`); (5) Track B crash lacks 3D crumple, sliced cut is a hollow outlined shell, burned wreck squashes silhouette into a different small crossover & loose panels look blocky/spiky.
- **Wave 4D (`efb3a1b5`, LANDED)**: G01 LCI smoked headlights, `hero-grille.mjs`, `--refs` `ref-compare.png`, `vehicle-pipeline` skill, 14 suites green (`26,040` tris, `737,588 B` raw, `234/234` CarPlay rays, L/R symmetry `<= 5.74%`).
- **Next (Awaiting Owner Decision — Option 1 Recommended)**:
  - **Option 1**: Fresh clean G01 LCI source GLB from clean orthos + Wave 5 (Class-A normal fairing, grille/intakes, optics, cockpit, wheels, Track B overhaul) to prove scalable Cars #2-#11 pipeline to `>= 8.5-9/10`.
  - **Option 2**: Run Wave 5 immediately on current `bmw-views2-colour.glb` (parametric intake rebuild + Class-A normal transfer + cockpit/wheels/Track B fixes).

## History & Baseline
- **Track 2 Auto-Kill (`9ead36c4`, unmerged)**: `10.03-32.02 ms` @ 720p, `43 mm` ripples — DO NOT RE-OPEN.
- **Review #8 (`review8-track1-v4-cold-opus-1`)**: Track A `5.0/10`, Track B `3.5/10`. Fast Inner Loop (`3d2dd854`), GT7 SDR (`61caecef`), LCI taillights (`244ab62b`) active.

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/manifest.json` | **Source GLB**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb`
- **Caps**: `HMS1 <= 28,000` tris / `<= 750,000` raw/immutable bytes | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads; NEVER ingest personal user photos/IDs into refs or repo.
