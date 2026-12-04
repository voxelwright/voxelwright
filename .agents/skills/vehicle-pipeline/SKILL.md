---
name: vehicle-pipeline
description: "Load before building, polishing, baking, or reviewing any hero vehicle in engine/sf/ (cars/*-cuts.mjs, hero-grille.mjs, hero-engine-bay.mjs, hero-cabin.mjs, hero-bake.mjs, hero-atlas.mjs, workbench.mjs, workbench-suites.mjs) or engine/page/hero-mesh.ts. Codifies Voxelwright's 5-stage scalable vehicle pipeline: Reference Pack -> Curve-Sliced Multi-Part HMS1 + Parametric Builders -> Programmatic Gates -> Warm Workbench Capture (--crops --refs) -> Fresh Unanchored 10-Zone Visual Critic."
---

# Scalable Hero Vehicle Pipeline

Version 2, 2026-12-04 (#584). One shared recipe for Richter K3 and Cars #2-#11 so every vehicle ships with studio-grade fascia, optics, breakaway destruction, and repeatable checks instead of one-off hacks.

## Stage 0: Synthetic Studio Orthos -> Clean 5-Component GLB (`generate-car-glb.mjs` & Local Blender 4.2)

Every new vehicle's clean source GLB is produced from consistent synthetic studio orthographic/3Q views (`image-generator`, never personal user photos):
- **GLB generation & inspection (`engine/sf/generate-car-glb.mjs`)**: submits studio views to fal.ai queue endpoints (`hunyuan3d-pro` via `fal-ai/hunyuan-3d/v3.1/pro/image-to-3d`, `rodin-v2` via `fal-ai/hyper3d/rodin/v2`, or `tripo-h31` via `tripo3d/h3.1/multiview-to-3d`) with `X-Fal-Store-IO: 0` and cross-session OS keyring `village-fal` (`FAL_KEY`), normalizes GLB textures to 8-bit RGBA PNG (`KHR_texture_webp` lifted), and emits `--inspect` topology/bounds reports plus 5-view color & normal sheets.
- **Local headless Blender 4.2 auto-axle wheel-arch carve & 5-component split (`--split-wheels` & `tools/vehicle-colab/split_wheels_glb.py`)**: default path runs local user-space Blender 4.2 LTS (`~/.local/opt/blender/blender`, symlinked at `~/.local/bin/blender`, or `blender` on `PATH`; Colab scripts in `tools/vehicle-colab/` remain an optional fallback). `split_wheels_glb.py` auto-detects the longitudinal axis, 4 ground-contact wheel lobes, track width, tire radii, and 12-o'clock/radial fender-lip clearance directly from any car GLB (with optional JSON overrides), runs stepped D-arch Exact Booleans, cleans the hull to a single watertight body manifold (`0` invalid/collapsed edges, `0` degenerate tris), emits 4 watertight wheel components, and splices original 4K PNG PBR textures verbatim so `generate-car-glb.mjs --split-wheels <in.glb> --out <dir>` produces `heroReady5Comp: true` in ~20s.

## Stage 1: Reference Pack (`manifest.json`)

Every vehicle starts with a local reference pack outside the repository (`~/.village/engine/asset-bench/<vehicle>-refs/`) containing:
- `web/`: licensed real-world photos (front 3/4, rear 3/4, close optics, cockpit) plus `web/credits.json`.
- `generated/`: clean studio orthographic/front-fascia and side-profile renders (Nano Banana / fal).
- `manifest.json`: maps canonical workbench shot names and 4x ROI crop names (`podium-white-front`, `grille`, `headlight-l`, `taillight-l`, `podium-white-side`, `podium-white-3q`, `podium-white-rear`, `driver-seat`, badges) to relative paths (`"rel.jpg"` or `{ "primary": "...", "secondary": "..." }`).

**Privacy invariant:** Never read or copy personal user attachments from `.user_uploaded/` or `attachments/`; use only the curated `~/.village/engine/asset-bench/<vehicle>-refs/` directory.

## Stage 2: Curve-Sliced Multi-Part `HMS1` & Parametric Builders

Do not write bespoke surface-fitter code per vehicle. `engine/sf/hero-bake.mjs` loads `engine/sf/masks/<id>/mask.json` for any vehicle `id` (verifying `sourceSha256`, `pose`, and all 5 `maskSha256` digests), calls `detectVehicleLandmarks()` in `engine/sf/hero-landmarks.mjs` once per bake (`rearAxleX`, `frontAxleX`, `windshieldFootX`, `beltlineY`, `midZ`, `roofY`, `sillY`, `frontX`, `rearX`, `wheelRadius`), and derives base panel shut-line cuts (`parts 0..=15`), `wheelArchLiners`, and `engineBay` via `deriveGenericVehicleCuts(landmarks, overrides)`. Per-car files in `engine/sf/cars/<vehicle>-cuts.mjs` only declare car-specific semantic refinements, grille, exhaust tips, badges, and undertray clips; new vehicle ids with reviewed masks fall back to `deriveGenericVehicleCuts(landmarks)` automatically. `engine/page/hero-mesh.ts` WGSL intake/radiator bands use normalized `in.rest / vec3f(textureDimensions(baseline))` ratios so shading scales cleanly to any car size.

1. **Pre-QEM & QEM (`hero_preqem.rs` + `hero_qem.rs`)**:
   - Semantic island despeckling (`minIslandTris`), undertray flap clipping (`undertrayClips`), smooth-SDF semantic borders (`semanticPasses`), declarative 2D/3D panel shut-line & semantic contour cuts (`cuts`), subtle 1.4 mm panel recesses (`panelRecessCells`), bilateral normal fairing (`fairing`, hard-clamped `<= 0.45` cells), and `(label, partId)`-preserving QEM reduction (`reduceTarget`, tuned so final packed `HMS1` stays under caps).
2. **Parametric Reusable Builders** (shared across all vehicles, tagged with explicit `HERO_PART_ID`):
   - `engine/sf/hero-grille.mjs`: declarative 3D grille surround, beveled slats, radiator backing (`HERO_PART_ID.FRONT_BUMPER`), plus `recessGrilleCavity` to push old mushy GLB grille triangles behind the backing plate with zero z-fighting. `kidneyApertureLoop(spec, grow)` gives the surround's exact outline so the reviewed mask and the aperture label cut follow it (a rectangular aperture left a dark halo past the chrome corners).
   - `engine/sf/hero-engine-bay.mjs`: recessed dark finned radiator core, twin fan shroud rings behind it, inline engine block, strut towers, subframe (`HERO_PART_ID.ENGINE_BAY`), and rubberized inner wheel-arch liners (`flags = 4`). Bay parts carry sub-roles that `hero-mesh.ts` shades (`BAY_COVER` satin graphite, `BAY_CAP` yellow service caps, `BAY_FRAME` primer-grey firewall and rails, `BAY_TANK` translucent reservoirs; 0 stays undercoat black); sub-role ranges need non-degenerate UVs, so the builder projects them and drops zero-area slivers. `buildHeroExhaustTips` lays symmetric procedural chrome tips (sleeve, lip, dark bore) over source rings that a label cut darkens, and `mergeHeroExtras` joins them with the grille into one extra.
   - `engine/sf/hero-cabin.mjs`: airtight glass socket returns, pillar joins, A-pillar sill baffles, and interior D-pillar trim baffles (`HERO_PART_ID.COCKPIT`).
   - **Panel rim flanges (`hero_panel_rims` in `hero_preqem.rs`, `buildHeroPanelRims` in `hero-mesh.mjs`)**: after `exteriorClean`, every border edge of an opening/breakaway panel (`HERO_RIM_PART_MASK`: bumpers, hood, tailgate, four doors, front fenders; twin half-edge on another part or none) gets an inward return flange from `inset` 0.08 to `depth` 0.55 fine cells along smoothed per-part normals, ring vertices shared per (vertex, part). It is a separate `TRIM_MATTE`, `flags = 4` extra (`appendExtra(panelRims, 4)`), so exterior topology, euler and silhouette never change. On by default in `deriveGenericVehicleCuts` (`panelRims: false` turns it off). Richter K3: 4,262 rim tris, 51,410 total, 48,882 packed verts.
3. **Procedural Shader Optics (`engine/page/hero-mesh.ts`)**:
   - Procedural `LAMP` subroles (`1..4`) and front intakes (`TRIM_MATTE sub == 9`) NEVER sample `detailAtlas` (prevents blurry AI-GLB ghosting).
   - Front headlights use deep gloss-black smoked housings (`vec3f(0.008, 0.010, 0.014)`), tangent-space view-dependent parallax for recessed projectors & chrome shelves, crisp DRL blades, and smooth continuous amber eyebrows.
   - `makeCaps` caps exterior body shells only (skips `ENGINE_BAY` and `flags & 4` wheel liners).

**Hard Budgets & Invariants:**
- Packed `HMS1`: `<= 60,000` triangles, `<= 2,000,000` raw and immutable bytes per buffer (u16 indices: `<= 65,536` vertices after UV chart splitting; `reduceTarget` is tuned so exterior + rims stay `<= 63,000` packed vertices), `partId in 0..=31`. Ids `0..=15` are the exterior/body parts; `16..=23` (`BOLT_MIRROR_L/R`, `BOLT_SPOILER`, `BOLT_ROOF_RAIL_L/R`, `BOLT_ANTENNA`, `BOLT_EXHAUST`, `BOLT_BADGE`) are tiny exterior bolt-ons only, and `24..=31` stay free.
- **Independent sub-mesh buffers (`heroSubMeshes`)**: big assemblies (cockpit, engine bay, seats) never pack into the exterior buffer. `bakeHeroSubMesh(glb, { slot, id, box, mirrorZ, rotateY, targetTris, visibility, maxDistCells })` in `engine/sf/hero-modules.mjs` places any GLB into a fine-cell box of the parent rest grid (mirrorZ flips winding for the opposite seat), classifies layers 0..4 from material names or base/metal-rough textures, reduces by QEM when closed and manifold or by deterministic vertex-grid clustering otherwise, and packs its own HMS1 (own 65,535-vertex space). `writeBakedCar(..., { heroSubMeshes })` writes each `<sha256>.hms` beside `<id>.json` and publishes `record.heroSubMeshes`; `vehicleHero` validates and resolves them. `living.ts` loads them beside the exterior with the parent baseline, forks one per piece with the exterior skin, and releases them together (`releaseWornHero`). `heroSubMeshInstances` gives the parent pose (times optional `transform`), planes, dents and paint with every part shown; `computeHeroSubMeshVisible`: `engineBay` only with the hood gone or sliced/wrecked, `cabin` inside, doors open or within `maxDistCells ?? 90`, else within `maxDistCells`. A detached panel carries no sub-meshes. Bake sub-meshes in parent rest coordinates so cleave planes line up.
- **Placing a module GLB**: prefer `anchor: { from: [GLB point], to: [fine cell] }` with `scale` (cells per GLB unit, a number or per-axis `[sx, sy, sz]`), `rotateY` then `rotateZ` (a positive tilt tips +y toward +x), and an optional `warp: [{ axis, points: [[from, to], ...], where?: { axis, from, to, fade } }]` that bends the rigidly placed points piecewise-linearly in car cells (the K3 dash compresses its cowl, stretches its ends to the doors and drops the console foot to the floor). Bakes from a path cache in `~/.village/engine/bake-cache` keyed by the module source, the GLB's sha256 and the options (`stats.cache` hit/miss; `cacheDir: null` disables); a warm pack loads in about 1 ms.
- **True-colour albedo atlas (`HERO_FLAG_ALBEDO_ATLAS`)**: a sub-mesh from a GLB with a base-colour texture defaults to flags 5 (albedo + double-sided). Its 128x128 atlas is not the detail look-up: every reduced triangle pair owns a 2x2 texel block of sRGB albedo with roughness in alpha, corner UVs on texel centres, sampled with `textureSampleGrad` at zero gradients so the blend is per-vertex and never leaks into another block (4,096 blocks; the bake retries at 0.88x triangles when full). The renderer treats a mesh as albedo-atlas only when **every** vertex carries bit 1 (`MeshData.hasAlbedoAtlas`, instance mode bit 64), because the exterior already sets bit 1 on crease vertices: never test that bit per vertex in WGSL. Cluster-decimated sources (the K3 steering wheel) come out blotchy; prefer QEM-able, welded sources.
- **Richter K3 module pack**: `richterK3Modules()` in `engine/sf/cars/richter-k3-cuts.mjs` reads `~/.village/engine/asset-bench/richter-k3-v2/modules/out/*.glb` (dash, steering wheel, sport seat mirrored for the passenger, I6 engine, rim) and returns null when they are absent, so fresh checkouts and CI bake the procedural cockpit and bay. `resolveHeroModules(id, dir)` (null forces procedural) feeds `bakeReviewedHero(..., modules)` and `cabinOf(..., { modularCockpit })`, which then drops the voxel wheel, screens, dash, front seats and console. A modular `engineBay` replaces `buildHeroEngineBay`; `hasHeroEngineBay(hero)` keeps the support and back-wall rules working for it. The pack also publishes `record.heroCockpit` (CarPlay screen, cluster and hub quads on the GLB's own display glass, in body cells) and the bake refuses a pack whose quads fail `cockpitScreenClearance` from the driver's eye (any ray buried within 2 fine cells, or under 80 % backed).
- **Hero rim centre (`WheelLook.rimMesh`)**: `bakeHeroRimCenter(glb)` turns one alloy rim GLB into `{ count, dataB64 }` in the wheels.ts 15-float layout (thinnest axis is the axle, radius 0.72, face z -0.18..0.44, sampled PBR, MACHINED or PLAIN). `buildWheelMesh` keeps the tyre, lip, barrel, rotor, caliper and hub and drops only the procedural spokes; one rim instances on all four wheels, cached by `rimMesh` identity.
- `covered()` in `hero-mesh.ts` exempts `ENGINE_BAY`, `COCKPIT`, modular `>= 16`, grille backing (`TRIM_MATTE` sub 9) and `flags & 4` liners from exterior voxel occupancy culling; `partMask` and clip planes still hide them.
- Work in small waves: 1-3 items and 1-3 targeted crops per iteration; run the full 22-shot suite only at milestone sign-off.
- Never emit reserved voxel kind `1292` (`k(STEEL, grey(4))`).
- `CUT_CORE` stays bare sheared steel; strictly erasable TS; no backticks in WGSL template strings.

## Stage 3: Programmatic Regression Gates

Before trusting any render, run and report exact commands + pass counts:
1. **Non-bypassable 5-view silhouette fidelity gate** (`engine/test/hero-mesh.mjs`): `maxSilhouetteErr <= 0.5` fine cells against source views; `deformedSurface <= 0.5`.
2. **Front/Rear Left-Right Material Symmetry Gate** (`engine/test/hero-mesh.mjs`): left-vs-right face area across `MID` for `CHROME_METAL`, `TRIM_MATTE`, and `LAMP` on front (`x > 0.78 * w`) and rear (`x < 0.22 * w`) faces must have `<= 8%` relative imbalance.
3. **Procedural Optics Clean-Housing Gate** (`engine/test/hero-render.mjs`): WGSL never blends `detailAtlas` over `LAMP` subroles `1..4`; rendered front-headlight smoked housing stays `< 0.12` luma while DRL blades shine `> 0.70` luma.
4. **Cabin & Vehicle Suites**: `234/234` CarPlay ray clearances, `8/8` panes clear, `enclosed = true`, plus `car-chassis.mjs`, `car-destruction.mjs`, `carplay.mjs`, `crash-opening.mjs`, `deform.mjs --cpu-only`, `bake-mesh.mjs`, `asset-workbench.mjs`, `workbench-tooling.mjs`, and `npm --prefix engine run typecheck`.

## Stage 4: Warm Workbench Capture (`--crops --refs`)

Use `engine/sf/workbench.mjs` to capture the full suite with zero console, page, HTTP, or GPU errors:
```bash
node engine/sf/workbench.mjs run <suite|spec.json> \
  --out .voxelwright/workbench/renders/<tag> \
  --crops --refs ~/.village/engine/asset-bench/<vehicle>-refs
```
- Canonical 4x ROI crops (`engine/sf/workbench-suites.mjs`) always include `headlight-l`, `headlight-l-3q`, `grille`, `taillight-l`, un-sliced `front-bumper`, badges, cabin sightlines, and all Track B damage crops (`b-crash`, `b-slice`, `b-wfront`, `b-wrear`).
- `--refs <dir>` automatically emits a 2-column `crops/ref-compare.png` (`REFERENCE | RENDERED`, aspect-preserved) for direct side-by-side inspection.
- The daemon restarts itself when `serve.mjs` or `workbench*.mjs` is newer than it, and reloads the page when any page source (ts, mjs, js, wasm, html or css file) under `engine/page/` is newer (`--no-reload` skips both).
- Stop daemons (`node engine/sf/workbench.mjs stop`) and verify `pgrep -af "workbench.mjs|serve.mjs"` is empty before handoff.

## Stage 5: Mandatory Fresh Unanchored 10-Zone Visual Critic

Per `AGENTS.md` (Quality) and `.agents/skills/agentic-development/SKILL.md`:
- Open `crops/ref-compare.png`, key 4x crops (`headlight-l.png`, `grille.png`, `taillight-l.png`, `b-crash.png`, `b-slice.png`, `b-wfront.png`), and full-size frames before scoring.
- Hand only the frames and reference pack to a fresh reviewer (never the builder's reasoning or suspected causes) to audit all 10 zones: front fascia/grille, headlights, lower intakes, side profile/DLO, rear/taillights, wheels/brakes, badges/plates, interior cockpit, crash/cleave deformation, and charred wreck hulk.
- Any visible defect blocks acceptance and becomes a programmatic gate that fails on the old output.
