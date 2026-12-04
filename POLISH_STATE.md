# Richter K3 (`suv`) Polish & Destruction State

- **Branch / Commit**: `t3/9a3d34b1` (`feature/262-auto-polish-main`) @ `79e4c086` + state commit (GT7 `origin/main` merge `61caecef` + Wave 3B `79e4c086` verified).
- **Goal**: Perfect ONLY Richter K3 (`suv`) via **Track 1** (`>= 8.0/10` proof, `>= 9.0/10` gate) before scaling to other cars.

## Track 2 Auto-Kill Log (DO NOT RE-OPEN)
- **Isolated `9ead36c4` (`engine/probe/sdf-car/`, unmerged)**: `10.03–32.02 ms` @ 720p Intel UHD 770 (`marchOnly 3.33–11.53 ms` vs `< 1.50 ms`); `409,570 B` forced `43 mm` spacing (rippled reflections, blocky 40 cm A-pillar).

## Track 1 Status (`track1-v4`: `719,424 B` raw, `25,022` tris, `1,952,036 B` GPU, `0.177` / `0.414` err, `corner[19] == 0`, `117/117` CarPlay rays, GT7 `podium-white-3q` `1,988 ms` / `87.6 s`)
- **Wave 2C–2D (`367dd84d`, `244ab62b`)**: 10-entry `OEM_MATERIALS` + 1:1 G01 LCI "Energy Sword / Twin-Pincer" taillights.
- **Fast Inner Visual Loop (`3d2dd854`)**: Analytic podium fast-path (`2.88×` GPU speedup), byte-identical `--hero-only`, batched `stageShot`, auto 4× `--crops`.
- **Wave 3A–3B (`2570eda3`, `61caecef`, `79e4c086`, PASS)**: A1–A5 + GT7 default SDR tone mapper + B1–B5; all automated checks green (`0` faults).
- **Cold Visual Review Trajectory**: Review #6 (`5.0 / 4.0`) -> Review #7 (`6.0 / 4.0`) -> **Review #8 (`review8-track1-v4-cold-opus-1`, settled): Track A `5.0/10`, Track B `3.5/10`** — **STALLED / NON-CONVERGING (raising pivot call per AGENTS.md)**.
  - Track A structural gaps: ragged paint/trim/window cuts following bumpy AI GLB tris + rocker speckles; no real env reflection (matte black/green/sunset paint, invisible straight-on side/rear glass); mirrored badge + dull rings; floor normal ripple lightning squiggles, stray red plate bar, `driver-seat` left blade & right gap, distant studio framing, weak fog.
  - Track B structural gaps: 10 cm voxel-clipped hollow clay debris touching nose/tail; blocky 2.5 cm voxel engine slab + constant slate-blue cut outline + missing front cut face; painted-on FL crash smudges + water-tower-aligned steam; flat black smoke bar + unlit fire + clean shiny wheels on burnt wreck.
- **Status — PAUSED AT PIVOT DECISION**: Awaiting owner choice before Wave 4 — **Option A (Recommended)**: architectural upgrades on `HMS1` (local `64×64` city reflection cubemap + studio softboxes + crisp mask-edge shading + mesh-native engine bay/breakaway parts) vs **Option B**: clean multi-part/CAD car mesh source replacing bumpy AI GLB. Post-gate: `4173c189` RGL catalog.

## Local Paths & Checks (`knz-omarchy`)
- **GLB / Refs**: `/home/pasha_knz/.village/engine/asset-bench/2026-11-28-kill-test/fal-out/bmw-views2-colour.glb` | `/home/pasha_knz/.village/engine/asset-bench/richter-refs/`
- **Known Traps**: Keep `corner[19] == 0` for `partId`; `CUT_CORE` never samples exterior/detail atlas; no `glow.ts` edits; no backticks in WGSL strings; never emit `k(STEEL, grey(4))` (`1292`); `antigravity_antigravity_api <= 1` concurrent; never `archive` threads.
