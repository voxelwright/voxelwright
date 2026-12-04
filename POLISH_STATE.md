# Richter K3 (`suv`) Polish & Architecture Reset State

- **Branch / HEAD**: `t3/9a3d34b1` @ `2d0b5eed` (Reset Waves 1, 2A, 2B & 3 landed; all 5 modular GLBs wired live into `suv` with true-color albedo atlas, `heroCockpit`, 4× instanced 699M rims).
- **Reset Wave 2A (`330a7468`, LANDED)**: Installed headless Blender `4.2.23 LTS` at `~/.local/opt/blender`; `split_wheels_glb.py` auto-detects 4 wheel axles & arch radii (`19.5s` local proof, `heroReady5Comp: true`); unlocked `hero-bake.mjs` from `'suv'`/single SHA; normalized `hero-mesh.ts` WGSL coords via `size`; added `hero-landmarks.mjs` shrinking `richter-k3-cuts.mjs`.
- **Reset Wave 2B (`1a4e028f`, LANDED)**: Independent `HMS1` `heroSubMeshes` buffers + LOD (`cockpit`, `engineBay`, `boltOn`), `WheelLook.rimMesh` 4× instanced hero rim center, Rust `hero_panel_rims` panel rim-flange thickening; Richter K3 at `51,410` tris / `48,882` packed verts / `1,355,178` immutable bytes.
- **Reset Wave 3 (`2d0b5eed`, LANDED)**: Wired all 5 modular GLBs (`cockpit-dash`, `steering-wheel`, `sport-seat` ×2, `engine-i6`, `rim-699m`) live via `heroSubMeshes` + `heroCockpit` live CarPlay/cluster/hub anchors + true-color albedo block atlas + runtime seams closed. Exterior modular buffer `49,834` tris / `47,632` verts / `1,320,658` bytes.
- **5 Modular GLBs (`/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/modules/out/`)**: `cockpit-dash.glb`, `steering-wheel.glb`, `sport-seat.glb`, `engine-i6.glb`, `rim-699m.glb`.

## Architecture & Model Routing
- **Model Routing (Claude-only)**: Antigravity subscription & API credits low -> run all remaining waves on **`claudeAgent`** (**Opus 5.5** for 3D / Rust geometry / architecture / visual look; **Sonnet 5.5** for tight mechanical/tooling tasks; **Fable 5.2** for complex passes & Cold Visual Review #10). Max 1-3 items & 1-3 targeted crops per wave; full 22-shot suite only at milestone sign-off.
- **Reset Wave 3B (Opus 5.5 — ACTIVE)**: Fix all 4 open Reset Wave 3 defects before Reset Wave 4 — normalized-scale QEM (fixes `dropDegenerate` manifold pinholes causing blotchy `clusterDecimate` wheel spokes), `256×256` `HMS1` albedo atlas for higher-density smooth dash/wheel/bay/rims, `hasHeroCockpit` full-width firewall suppression (removes both knee-height magenta slabs), unstretched `~3.3:1` CarPlay canvas aspect, and explicit charring/cockpit regression tests.
- **Reset Wave 4 (Opus/Sonnet)**: Nano Banana image-edited flat-color semantic masks + auto-symmetry, end-to-end Car #2 proof, then full milestone 22-shot capture + Cold Visual Review #10 (`>= 8.0/10`, target `>= 9.0/10`).

## Local Paths & Hard Invariants
- **Refs**: `/home/pasha_knz/.village/engine/asset-bench/richter-refs/manifest.json` | **GLB**: `/home/pasha_knz/.village/engine/asset-bench/richter-k3-v2/out/richter-k3-lci.glb`
- **Caps**: `HMS1 <= 60,000` tris / `<= 2,000,000` raw/immutable bytes per buffer (`u16 <= 65,536` verts) | `POLISH_STATE.md <= 60` lines.
- **Traps**: Keep LCI twin-pincer taillights; `CUT_CORE` bare sheared steel only; no `glow.ts` edits; no backticks in WGSL strings; strictly erasable TS; never emit `k(STEEL, grey(4))` (`1292`); never `archive` threads; NEVER ingest personal user photos/IDs into refs or repo.
