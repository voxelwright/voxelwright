# Richter K3 (`suv`) Polish & Architecture Reset State

- **Branch / HEAD**: `t3/9a3d34b1` @ `1a4e028f` (Reset Waves 1, 2A & 2B landed; independent `heroSubMeshes`, 4× instanced rims, Rust `hero_panel_rims`).
- **Reset Wave 2A (`330a7468`, LANDED)**: Installed headless Blender `4.2.23 LTS` at `~/.local/opt/blender`; `split_wheels_glb.py` auto-detects 4 wheel axles & arch radii (`19.5s` local proof, `heroReady5Comp: true`); unlocked `hero-bake.mjs` from `'suv'`/single SHA; normalized `hero-mesh.ts` WGSL coords via `size`; added `hero-landmarks.mjs` shrinking `richter-k3-cuts.mjs`.
- **Reset Wave 2B (`1a4e028f`, LANDED)**: Independent `HMS1` `heroSubMeshes` buffers + LOD (`cockpit`, `engineBay`, `boltOn`), `WheelLook.rimMesh` 4× instanced hero rim center, Rust `hero_panel_rims` panel rim-flange thickening; Richter K3 at `51,410` tris / `48,882` packed verts / `1,355,178` immutable bytes (`234/234` cabin rays, `maxSilhouetteErr = 0.125`).
- **5 Modular GLBs Ready (`/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/modules/out/`)**: `cockpit-dash.glb` (`499,366` tris), `steering-wheel.glb` (`500,012` tris), `sport-seat.glb` (`499,896` tris), `engine-i6.glb` (`498,694` tris), `rim-699m.glb` (`500,000` tris); studio views in `/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/modules/views/`.

## Architecture & Model Routing
- **Model Routing (Claude-only)**: Antigravity subscription & API credits low -> run all remaining waves on **`claudeAgent`** (**Opus 5.5** for 3D / Rust geometry / architecture / visual look; **Sonnet 5.5** for tight mechanical/tooling tasks; **Fable 5.2** for complex passes & Cold Visual Review #10). Max 1-3 items & 1-3 targeted crops per wave; full 22-shot suite only at milestone sign-off.
- **Reset Wave 3 (Opus 5.5 — ACTIVE)**: True-color `HERO_FLAG_ALBEDO_ATLAS = 1` sub-mesh shading, wire all 5 real modular GLBs (`cockpit-dash`, `steering-wheel`, `sport-seat`, `engine-i6`, `rim-699m`) into `suv` `heroSubMeshes` & `wheels.ts`, close runtime seams (`hasHeroEngineBay`, `living.ts` blast charring on `subs`, truthful `insideCabin`).
- **Reset Wave 4 (Opus/Sonnet)**: Nano Banana image-edited flat-color semantic masks + auto-symmetry, end-to-end Car #2 proof, then full milestone 22-shot capture + Cold Visual Review #10 (`>= 8.0/10`, target `>= 9.0/10`).

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/manifest.json` | **GLB**: `/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/out/richter-k3-lci.glb`
- **Caps**: `HMS1 <= 60,000` tris / `<= 2,000,000` raw/immutable bytes per buffer (`u16 <= 65,536` verts) | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; strictly erasable TS; never emit `k(STEEL, grey(4))` (`1292`); never `archive` threads; NEVER ingest personal user photos/IDs into refs or repo.
