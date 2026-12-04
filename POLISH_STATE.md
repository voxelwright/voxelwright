# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` @ `657a0f9e` (Wave 4A verified & settled).
- **Goal**: Clear `>= 8.0/10` (`>= 9.0/10` bar) on Track A & Track B for Richter K3 before scaling to Cars #2–#11.
- **Wave 4 Decision (Owner)**: **Split (Option A #1 + Option B Clean Multi-Part Source + Mesh-Native Track B)** — no shader mask workaround on single-blob AI GLB.

## Active Wave 4 Roadmap
- **Wave 4A (`657a0f9e`, PASS)**: `64x64x6` `rgba16float` city env cubemap (`319.5 KiB` VRAM, `0.610 ms` 6-face warmup / `0.255 ms` 1-face steady-state), studio softboxes, EPFL RGL dual-lobe GGX `oem.wgsl`, un-mirrored Richter badge + CNC rings, removed stray red plate bar, flat wet studio floor (zero lightning squiggles), tighter studio framing, misty `city-fog-3q`. Checks: `typecheck` 0, `hero-render 53/53`, `workbench-tooling 14/14`, `sky-lut 22/22`, `postfx-themes 14/14`, 0 faults.
- **Wave 4B (Active — Claude Opus 5.5)**: Unlock `corner[19]` `partId` (`0..=31`) + `partMask` in `HMS1`; replace single-blob AI GLB with clean multi-part Class-A Richter K3 mesh (`<= 28K` tris / `<= 750 KB` raw) with separate body/bumpers/hood/tailgate/4 doors/glass/lamps/engine bay/cockpit.
- **Wave 4C (Next — Gemini 4 Neon)**: Mesh-native Track B (`partId` breakaway debris via `partMask`, dual-sided cleave bulkhead + low-poly engine bay suppressing voxel engine cubes, buckled FL crash + camera off water tower, charred wreck wheels + lit volumetric smoke).

## History & Baseline
- **Track 2 Auto-Kill (`9ead36c4`, unmerged)**: `10.03–32.02 ms` @ 720p, `43 mm` ripples — DO NOT RE-OPEN.
- **Review #8 (`review8-track1-v4-cold-opus-1`)**: Track A `5.0/10`, Track B `3.5/10`. Fast Inner Loop (`3d2dd854`), GT7 SDR (`61caecef`), LCI taillights (`244ab62b`) active.

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/` | **Old GLB (retiring)**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb`
- **Caps**: `HMS1 <= 28,000` tris / `<= 750,000` raw/immutable bytes | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads.
