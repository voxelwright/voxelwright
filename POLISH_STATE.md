# Richter K3 (`suv`) Polish & Architecture Reset State

- **Branch / HEAD**: `t3/9a3d34b1` @ `02acb770` (Synced with `origin/main` @ `b39143de`; `#584` modular hero stack + `heroLod1` + `#661` `bodies/` split & `FeatureRegistry` + `#664` FFI locks + `#673` fast check profiles).
- **Reset Wave 2A–3B (`330a7468`..`f62f9efa`, LANDED & VERIFIED)**: Local Blender 4.2.23 auto-axle split, multi-car `hero-bake`, landmark cuts, independent `heroSubMeshes` (`dash 16K`, `wheel 12K`, `engine 12K`, `seats 7.5K`, `rim 3.2K`) via normalized-frame Rust QEM with `256×256` albedo atlas, `4×` instanced 699M rims, square-pixel `heroCockpit` CarPlay/cluster/hub, `hasHeroCockpit` full-width firewall suppression, visibly blackened charred wreck bay/cabin.
- **Sync Wave (`2261dc9d`, LANDED)**: Merged `origin/main` (`b39143de`); ported all 16 `#584` `bodies.rs` hunks into `engine/core/src/bodies/*`, adopted `FeatureRegistry`, `cargo test` `714/714`.
- **Reset Wave 4A (`baa2ce29` + `02acb770`, LANDED)**: Coarse `heroLod1` exterior slot (`8,500` tris / `10,892` verts / `334 KB`), `heroEyeDist` center-based 260-cell switch, `car-detail` 256×256 badge fix (`--profile=car` passing, `hero-render` `67/67`, `hero-modules` `19/19`).
- **5 Modular GLBs (`/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/modules/out/`)**: `cockpit-dash.glb`, `steering-wheel.glb`, `sport-seat.glb`, `engine-i6.glb`, `rim-699m.glb`.

## Architecture, Check Guardrail & Roadmap
- **Strict iGPU Check Guardrail**: NEVER run unscoped `npm --prefix engine run check -- --changed` in any builder wave on `knz-omarchy` (25+ min timeout on integrated UHD GPU). ALWAYS use `npm --prefix engine run core` (default `--fast`), `wgsl-dawn-check.mjs`, `npm run check -- --profile=fast`, `npm run check -- --profile=car`, targeted test files, and `TMPDIR=/tmp npm run check -- --ci --webgl`.
- **Model Routing (Claude-only)**: Antigravity subscription & API credits low -> run all remaining waves on **`claudeAgent`** (**Opus 5.5** for 3D / Rust geometry / architecture / visual look; **Sonnet 5.5** for tight mechanical/tooling tasks; **Fable 5.2** for complex passes & Cold Visual Review #10).
- **Reset Wave 4A-Fix (Opus 5.5 — ACTIVE)**: Eliminate both 26 m LOD1 switch pops — keep procedural `grille` + cavity recess in LOD1 (`~9,170 <= 10,000` tris, keeping chrome kidneys continuous) and add `OPAQUE_GLASS = 1 << 7` (`HeroInstance.opaqueGlass`) on LOD1 so distant rivals draw dark smoked reflective glass in the opaque pass with zero street see-through pop and zero full-screen `heroSceneCopy` glass passes.
- **Reset Wave 4B (NEXT)**: Nano Banana flat-color semantic auto-masks + auto-symmetry & end-to-end Car #2 proof (`saloon` / Marconi 3).
- **Reset Wave 4C (MILESTONE)**: Full 22-shot Richter K3 suite + fresh unanchored Cold Visual Review #10 (`claude-fable-5-2`, `>= 8.0/10`, target `>= 9.0/10`) -> merge to `main` for `voxel-bvh.ts -> env-probe.ts` + SF street neon `tube-lights.ts`.

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/manifest.json` | **GLB**: `/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/out/richter-k3-lci.glb`
- **Caps**: `HMS1 <= 60,000` tris / `<= 2,000,000` raw/immutable bytes per buffer (`u16 <= 65,536` verts); `heroLod1 <= 10,000` tris | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; strictly erasable TS; never emit `k(STEEL, grey(4))` (`1292`); never `archive` threads; NEVER ingest personal user photos/IDs into refs or repo.
