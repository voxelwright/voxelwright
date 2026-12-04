# Richter K3 (`suv`) Polish & Architecture Reset State

- **Branch / HEAD**: `t3/9a3d34b1` @ merge `f0424669` (Synced with `origin/main` @ `5efc8734`: `#676` racing systems + `FeatureRegistry` v2 (`engineFrame`, `pacing`, `tireRubber`, `racingMix`, `raceTuner`) + `#679` test prunes; `origin/main` has since moved to `2ce07bcb` (`#691` motion blur slider), not yet merged).
- **Reset Wave 2A–3B (`330a7468`..`f62f9efa`, LANDED & VERIFIED)**: Local Blender 4.2.23 auto-axle split, multi-car `hero-bake`, landmark cuts, independent `heroSubMeshes` (`dash 16K`, `wheel 12K`, `engine 12K`, `seats 7.5K`, `rim 3.2K`) via normalized-frame Rust QEM with `256×256` albedo atlas, `4×` instanced 699M rims, square-pixel `heroCockpit` CarPlay/cluster/hub, `hasHeroCockpit` full-width firewall suppression, visibly blackened charred wreck bay/cabin.
- **Sync Wave (`2261dc9d`, LANDED)**: Merged `origin/main` (`b39143de`); ported all 16 `#584` `bodies.rs` hunks into `engine/core/src/bodies/*`, adopted `FeatureRegistry`, `cargo test` `714/714`.
- **Reset Wave 4A (`baa2ce29` + `02acb770`, LANDED)**: Coarse `heroLod1` exterior slot, `heroEyeDist` center-based 260-cell switch, `car-detail` 256×256 badge fix.
- **Reset Wave 4A-Fix (`31d678fc` + `0fe4ce9e`, SETTLED)**: `heroLod1` = `8,978` tris (`354,416` B, 264 chrome); continuous chrome kidney grille + dark opaque smoked glass (`OPAQUE_GLASS = 1 << 7`) with preserved glass cracks; no 26 m switch pop (`hero-render` `68/68`, `--profile=car` `1/1`, `--ci --webgl` `20/20`).
- **Main Sync 2 (`f0424669`)**: 5 conflicts resolved. `lights.ts`: player beams use `#676` `PLAYER_LOW/HIGH_BEAM_RANGE`, other cars keep `#584` 540/380 reach, all cars `#584` spread/pitch (`0.195` low-beam pitch is steeper than `#676`'s `0.145`; check lane-paint reach at the next GPU gate). `main.ts`: `features.lights` + `features.tick()` gated by `!podiumActive`, crash keeps `panel` + `racingMix.crash`, racing `features.start` before the workbench/studio block, studio boot flushes `studioWaiting`. `living.ts`: detached-wheel skip also calls `rubberLift`. `guide/stamps.json` 3-way merged in `9ce0212d` (restamp at PR time). Podium gate now also freezes `racingMix`/`tireRubber` ticks (zone/duck sync, rubber clock): harmless on the still stage, revisit if the podium drives.
- **5 Modular GLBs (`/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/modules/out/`)**: `cockpit-dash.glb`, `steering-wheel.glb`, `sport-seat.glb`, `engine-i6.glb`, `rim-699m.glb`.

## Fast-Loop Check Policy (STRICT)
- `engine/test/kit.mjs` holds a machine-wide GPU `turn()` lock; it caused 25-min waits behind other sessions on `knz-omarchy`.
- **Intermediate waves run ONLY CPU checks (< 25 s)**: `npm --prefix engine run core` (fast-wasm, only if Rust changed), `npm --prefix engine run typecheck`, `node engine/test/hero-mesh.mjs`, `node engine/test/hero-modules.mjs`; plus warm `workbench.mjs` (`bake` ~10 s, `shot` ~3 s/shot, bypasses the `kit.mjs` lock) for looks.
- **Milestones / pre-PR gates only**: `wgsl-dawn-check.mjs`, `hero-render.mjs`, `npm --prefix engine run check -- --profile=car`, `TMPDIR=/tmp npm run check -- --ci --webgl`.
- Never run unscoped `npm --prefix engine run check` or `--changed` on `knz-omarchy` (integrated UHD GPU).

## Model Routing
- **Claude-only**: Antigravity credits low -> **Opus 5.5** for 3D / Rust geometry / architecture / look; **Sonnet 5.5** for tight mechanical/tooling tasks; **Fable 5.2** for complex passes and cold visual reviews.

## Fable Sequenced Roadmap
1. **Zebra-Stripe Kill Test (ACTIVE)**: 322K source GLB vs baked shell in `zebra-tunnel` + 4x crops + fresh Fable 5.2 verdict. In parallel, independent **Rolling Probe Schedule** (`env-probe.ts`, 1-2 faces/frame, tier 64/128/256) -> `voxel-bvh.ts` -> traced clear coat.
2. **2K High-to-Low Surface Bake** if Zebra passes (else Tripo 3.5 / source smoothing first).
3. **Auto-Parametric Grille + 1-Lamp K3 Headlight Card** kill test, then **Track B Core-Owned Fields**: 10 cm Crash Displacement Grid kill test first, then inner-skin rims / module cut caps + heat burn table.
- **Later**: Nano Banana flat-color semantic auto-masks + Car #2 proof (`saloon` / Marconi 3); full 22-shot K3 suite + cold review (`>= 8.0/10`, target `>= 9.0/10`) -> merge to `main`.

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/manifest.json` | **GLB**: `/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/out/richter-k3-lci.glb`
- **Caps**: `HMS1 <= 60,000` tris / `<= 2,000,000` raw/immutable bytes per buffer (`u16 <= 65,536` verts); `heroLod1 <= 10,000` tris | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; strictly erasable TS; never emit `k(STEEL, grey(4))` (`1292`); never `archive` threads; NEVER ingest personal user photos/IDs into refs or repo.
