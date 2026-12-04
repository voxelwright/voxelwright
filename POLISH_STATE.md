# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` @ `b9bd6e11` (post-Cold Review #8 pivot approved).
- **Goal**: Clear `>= 8.0/10` (`>= 9.0/10` bar) on Track A & Track B for Richter K3 before scaling to Cars #2–#11.
- **Wave 4 Decision (Owner)**: **Split (Option A #1 + Option B Clean Multi-Part Source + Mesh-Native Track B)** — explicitly NO fragment-shader mask workaround on the single-blob AI GLB (`bmw-views2-colour.glb`).

## Active Wave 4 Roadmap
- **Wave 4A (Active — Gemini 4 Neon)**: `64x64x6` `rgba16float` prefiltered city env cubemap (amortized 1 face/frame via coarse 64-tree march, 6-face warmup on cut/init, ~262 KB VRAM) + broad studio softbox IBL + upgraded EPFL RGL dual-lobe GGX (`tools/hms1/results/oem.wgsl`) + quick fixes (un-mirror badge `uv.x` & CNC rings, remove stray red plate bar, remove floor-normal zigzag ripple in `march-shade.ts`/`podium-refl.ts`, tighten studio framing, boost `city-fog-3q` fog density).
- **Wave 4B (Next)**: Clean multi-part Richter K3 mesh (`<= 28K` tris / `<= 750 KB` raw) baked into `HMS1` with `corner[19]` unlocked as `partId` (body shell, front/rear bumpers, hood, tailgate, 4 doors, glass panes, trim strips, clean cockpit with zero A-pillar/dash gaps, low-poly engine bay).
- **Wave 4C (Final pre-Review #9)**: Mesh-native Track B (`partId` breakaway debris via `partMask`, dual-sided solid cut bulkheads on cleave + low-poly engine bay, buckled FL crash crumple + camera reframed off water tower, charred wreck wheels + lit volumetric/billboard smoke).

## History & Baseline
- **Track 2 Auto-Kill (`9ead36c4`, unmerged)**: `10.03–32.02 ms` @ 720p, `43 mm` ripples — DO NOT RE-OPEN.
- **Review #8 (`review8-track1-v4-cold-opus-1`)**: Track A `5.0/10`, Track B `3.5/10` (`b9bd6e11`). Fast Inner Loop (`3d2dd854`, `2.88x` podium GPU) + GT7 SDR (`61caecef`) + 1:1 LCI taillights (`244ab62b`) active.

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/` | **Old GLB (retiring)**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb`
- **Caps**: `HMS1 <= 28,000` tris / `<= 750,000` raw bytes | `POLISH_STATE.md <= 60` lines.
- **Traps**: Unlock `corner[19]` `partId` only in Wave 4B; keep 1:1 G01 LCI twin-pincer taillights; `CUT_CORE` never samples exterior/detail atlas; no `glow.ts` edits; no backticks in WGSL template strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads.
