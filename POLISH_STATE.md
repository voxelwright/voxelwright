# Richter K3 (`suv`) Polish & Architecture Reset State

- **Branch / HEAD**: `t3/9a3d34b1` @ `2261dc9d` (Synced with `origin/main` @ `b39143de`; `#584` modular hero stack + `#661` `bodies/` split & `FeatureRegistry` + `#664` FFI locks + `#673` fast check profiles).
- **Reset Wave 2A–3B (`330a7468`..`f62f9efa`, LANDED & VERIFIED)**: Local Blender 4.2.23 auto-axle split, multi-car `hero-bake`, landmark cuts, independent `heroSubMeshes` (`dash 16K`, `wheel 12K`, `engine 12K`, `seats 7.5K`, `rim 3.2K`) via normalized-frame Rust QEM with `256×256` albedo atlas, `4×` instanced 699M rims, square-pixel `heroCockpit` CarPlay/cluster/hub, `hasHeroCockpit` full-width firewall suppression, visibly blackened charred wreck bay/cabin.
- **Sync Wave (`2261dc9d`, LANDED)**: Merged `origin/main` (`b39143de`); ported all 16 `#584` `bodies.rs` hunks cleanly into `engine/core/src/bodies/*`, adopted `FeatureRegistry`, verified `cargo test` `714/714` (`83 s`), `core` fast-wasm (`10 s`), `typecheck` (`11 s`), `wgsl-dawn-check` `9/9` (`1 s`), `ffi-abi` `60/60`, `wasm-parity` `100`, `hero-mesh` `14/14`, `hero-modules` `17/17`, `hero-render` `65/65`, `--profile=fast` `6/6` (`2 s`), `--ci --webgl` `20/20` (`15 s`), `--profile=car` `13/14` (only pre-existing `car-detail` `128×128` vs `256×256` `richter.png`).
- **5 Modular GLBs (`/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/modules/out/`)**: `cockpit-dash.glb`, `steering-wheel.glb`, `sport-seat.glb`, `engine-i6.glb`, `rim-699m.glb`.

## Architecture, Check Guardrail & Roadmap
- **Strict iGPU Check Guardrail**: NEVER run unscoped `npm --prefix engine run check -- --changed` in any builder wave on `knz-omarchy` (25+ min timeout on integrated UHD GPU). ALWAYS use `npm --prefix engine run core` (default `--fast`), `wgsl-dawn-check.mjs`, `npm run check -- --profile=fast`, `npm run check -- --profile=car`, targeted test files, and `TMPDIR=/tmp npm run check -- --ci --webgl`.
- **Model Routing (Claude-only)**: Antigravity subscription & API credits low -> run all remaining waves on **`claudeAgent`** (**Opus 5.5** for 3D / Rust geometry / architecture / visual look; **Sonnet 5.5** for tight mechanical/tooling tasks; **Fable 5.2** for complex passes & Cold Visual Review #10).
- **Reset Wave 4A (Opus 5.5 — ACTIVE)**: Coarse `lod1` exterior `HMS1` slot (`<= 10,000` tris, exterior shell only — no interior/engineBay/rim flanges) in `hero-bake` / `VehicleHero` / `living.ts` / `main.ts` + fix `car-detail` 256×256 badge expectation so `--profile=car` hits `14/14`.
- **Reset Wave 4B (NEXT)**: Nano Banana flat-color semantic auto-masks + auto-symmetry & end-to-end Car #2 proof (`saloon` / Marconi 3).
- **Reset Wave 4C (MILESTONE)**: Full 22-shot Richter K3 suite + fresh unanchored Cold Visual Review #10 (`claude-fable-5-2`, `>= 8.0/10`, target `>= 9.0/10`) -> merge to `main` for `voxel-bvh.ts -> env-probe.ts` + SF street neon `tube-lights.ts`.

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/manifest.json` | **GLB**: `/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/out/richter-k3-lci.glb`
- **Caps**: `HMS1 <= 60,000` tris / `<= 2,000,000` raw/immutable bytes per buffer (`u16 <= 65,536` verts); `heroLod1 <= 10,000` tris | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; strictly erasable TS; never emit `k(STEEL, grey(4))` (`1292`); never `archive` threads; NEVER ingest personal user photos/IDs into refs or repo.
