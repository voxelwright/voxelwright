---
title: Visual shaders & GPU compute
description: "Decision rules, GPU cost tiers, and the four-wave Track C roadmap (#1569) for realistic voxel architecture, layered surfaces, characters, combat, racing, ambient air, ground trails, and GPU compute."
---

Voxelwright builds visual richness on top of a 10 cm destructible voxel world and WebGPU compute/render pipelines without trading away physical destruction, frame rate, or `Public Release 1` focus. This page captures the engineering decision rules, existing building blocks, GPU frame-budget tiers, and the phased **Track C** plan tracked in `#1569` (`#1557`–`#1568`).

## When to use a shader vs data vs geometry

Every visual effect sits in one of four owners. Picking the right layer keeps pipeline counts low and destruction honest:

| Owner | Use it for | Avoid it for |
| --- | --- | --- |
| **Material data parameters** (~90% of surfaces) | Paint colours, roughness, metallic, clearcoat weight, dye/wear palette shifts on a shared PBR ubershader — zero pipeline switches or batch breaks. | New optical lighting models or multi-pass effects. |
| **Custom shaders & `.vxshader`** (`engine/shader/`) | Genuinely new optical or spatial math: clearcoat/flake/pearlescent lobes, skin subsurface scattering, cloth fuzz, parallax depth, animated ripples, toroidal ambient air, ray-warped canopy sway, and screen-space post optics. Parameter-only `.vxshader` edits compile down to data. | Physical hitboxes, collision truth, or close-up silhouettes that must stay destructible. |
| **Geometry & voxels** | Physical structure, breakable shop interiors (`#1443`), close-up silhouettes, curbs, and structural deformation. | Sub-centimetre micro-detail (mortar grain, rain ripples, brake heat glow, dust motes). |
| **Rust/Wasm core** (`engine/core/`) | Deterministic gameplay physics, vehicle handling, destruction topology, and current 32–64 ray voxel acoustics (`engine/page/sound/acoustics.ts`). | Purely visual high-density simulations (thousands of visual debris shards, rain runoff, shallow-water ripples, canopy sway). |

**Canonical example — glowing brake rotors (`engine/page/wheels.ts`):** CPU physics tracks one scalar thermal float (`0..1`) per wheel from braking energy and cooling. The wheel fragment shader reads that float, masks strictly to the metallic rotor disc, and maps temperature through a blackbody glow ramp (dark red → orange → bright yellow) into linear HDR bloom. Zero extra meshes, zero texture swaps, zero draw calls — and the exact same pattern drives heat-blued exhausts and scorch (`heatGrid` in `engine/page/hero-mesh.ts`).

## GPU frame budget & quality tiers

Adding every planned effect at once would cost roughly **1.5–3.0 ms** on Desktop / Steam Deck High if budgeted together. Track C enforces strict per-pass ceilings and three scaling tiers (pairing with Track B's cost-aware shader variations in `#1547`):

1. **Tier 1 — Nearly free ALU (always on, including Phones / Low):** smooth/bent normals, micro-bevels, layered asphalt wear, clearcoat/flake/pearlescent paint, 1D-LUT skin SSS, per-NPC shader palette variation, camera-near blue-noise dither fade, clamped HDR exposure, and lightweight toroidal dust/leaf air volumes.
2. **Tier 2 — Moderate (Desktop / Steam Deck High; halved or simplified on Low):** screen-space micro contact shadows, rolling 2D ground trails (lower texel density on Low), ray-warped tree canopy sway, rain ripples, combat forward-scattering smoke, and half-res ADS bokeh.
3. **Tier 3 — Heavy compute & post (Desktop / Deck High; opt-in or gated on Low; 0 ms when idle):** 2D downhill rain runoff, shallow-water puddle/bay wakes, GPU 3D buoyant smoke advection, velocity-buffer motion blur, spring-mass overhead wire physics, and 120 fps GPU SDF sculpting.

## Owner invariants

- **Real breakable shop displays (`#1443`):** Never put fake parallax window shaders on street-level storefronts or enterable walk-in interiors (`engine/page/shop-display.ts`, `engine/page/walkin-interiors.ts`). Parallax depth is permitted strictly on sealed upper-story tower windows where shooting or breaching materializes the exact matching breakable voxel room from the same deterministic `(buildingId, floor, bay)` seed (`#1562`).
- **No voxel characters ever (`#1097`):** Player characters and NPCs remain pure skeletal meshes (`engine/page/characters.ts`) at every distance and state.
- **Vibrant SF daylight palette (`#1407`):** Weathering, contact shadows, and compute auto-exposure must preserve the locked tone curve and vibrant San Francisco daylight calibration.
- **Naming hygiene:** Never put real-world vehicle brand names or commercial game titles in code, shaders, issues, or docs.

## Complete shader & GPU compute catalogue

### 1. Destructible voxel buildings & skyline
- **Already on `main`:** `engine/page/wall-surface.ts` (`#1440`) projects intact off-grid stepped voxel walls onto exact architectural planes while keeping holes, windows, glass, and rubble as real voxels; `engine/page/shop-display.ts` and `engine/page/walkin-interiors.ts` (`#1443`) stream real breakable voxel interiors; `engine/page/brick-surface.ts` + `engine/page/brick-surface-wgsl.ts` (`#1560`) run a zero-steady-state-cost GPU compute cache over streamed and blast-mutated L0 4×4×4 bricks (`brickSurf` bound at `@group(3) @binding(14)`, 49,152-brick / ~16.2 MiB desktop pool and 16,384-brick / ~5.1 MiB phone pool with 2-hop lookup, outer-sector fade, window-exit sector pruning, and atomic slot detachment; fits within the 16-texture / 8-storage / 12-uniform WebGPU core limits — leaving zero spare texture/storage binding headroom — by switching `skySh` to a uniform and inlining `volClouds` composite params into `ShadeExtra`) to bake 7+7-bit octahedral 3×3×3 smooth/bent occupancy normals, directional crevice AO (soft-min composed with GTAO and orthogonal to `#1557` screen-space contact shadows so seams never double-darken), and one-shot deterministic weathering (40–80 cm smooth rain streaks beneath sills/cornices, sidewalk-base damp/moss, and SW directional sun-fade, preserving intact wall weathering on nearby blasts while keeping newly exposed fractures clean and excluding sloped sidewalk paving `0x0607`), paired in `engine/page/march-shade.ts` with material-aware footprint-faded micro-bevels (`microBevelNormal`) and f32-safe `& 2047`-wrapped sub-cm triplanar PBR surface detail (`archTriplanarDetail`, all gated together by `?bricksurf=0`, verified by `node engine/test/brick-surface.mjs` at `0.031 ms/blast` and `<= 0.35 ms/frame`).
- **Track C (`#1562`):** `#1443`-compliant seeded lazy materialization for sealed upper-story skyscraper windows.

### 2. Asphalt & wet roads
San Francisco’s [asphalt material](/shader-language#asphalt-and-rain) shares a stone height between low-sun glints and chipped paint. Wheel paths polish the surface. Tar outlines utility cuts and seals cracks. A blast removes the paint and reveals lighter aggregate with depth. The live voxel column still decides where a hole begins. Intact roads keep the continuous depth and slope from the surveyed spline (#1406).

In rain, exposed asphalt darkens. Low spots and wheel paths reflect the sky and lights. A thin oil film shifts colour near stop lines, crossings and parked cars. The surface checks the sky directly above it and the footprints of nearby parked vehicles. Rings stop when the rain ends. The road and pavement retain a film as they dry. From under an overpass, the composite uses scene depth to hide nearby streaks and show rain farther down the street.

The [runoff pass](https://github.com/voxelwright/voxelwright/blob/main/engine/page/road-runoff.ts) samples the same spline on a 96 × 96 grid at half-metre spacing. Every tenth of a second, each cell sends a bounded fraction of its water downhill. Gutters drain more slowly. The sun shadow map controls evaporation. The window follows the camera in whole cells and fades into the surrounding weather at its edges. It keeps no history for distant streets and never changes wheel grip. Mobile and Low use a simple wet finish and skip runoff and ripples.

### 3. Hero & traffic vehicles
Paint and trim (#1564) use [shared finish functions](/shader-language#vehicle-finishes). On a sunlit panel, the broad pigment reflection sits under a tighter clearcoat highlight. A small normal variation breaks up the reflection. Metallic flakes catch direct sun and fade as the pixel footprint grows. Pearl shifts from blue-green to violet at glancing angles. The low exterior trim on a hero car uses alternating carbon strands. Machined rims brush radially under the clearcoat.

A car carries one float each for exhaust temperature, speed relative to 120 km/h, accumulated road dirt and rain. The wheel update estimates exhaust heat from throttle and speed, with slower cooling after lift-off. The brake rotors retain their own heat per wheel. Tagged exhausts take the heat tint directly. Older packs use low rear metal or projecting centre lips with curved pipe walls on the rear bumper as an estimate. Road spray builds near the wheel arches with distance travelled. Drops lengthen into trails with speed, anchored to the panel even as the car moves.

Scrapes and cut rims expose pigment, grey primer and scratched steel. The hero heat grid raises blisters in burned paint. Projectors and reflector bowls move at different depths behind lamp covers. Measured hero windscreens have a fading ceramic dot border. Cracks turn reflected light along the fracture.

### 4. Third-person combat & tactical optics
- **Already on `main` (`#1557`, `#1566`):**
  - Temporally stable screen-space blue-noise camera-near dither fade (`#1557`, `CAMERA_NEAR_DITHER_WGSL` in `engine/page/husk-materials.ts`, wired into `characters.ts`, `hero-mesh/`, `oracle-glb.ts`, and `husk-street.ts` while preserving Early-Z zero-discard solid pipelines on mid/far traffic).
  - **Ballistics & muzzle response (`engine/page/combat-tools.ts`, `engine/page/main/local-lights.ts`):** HDR velocity-stretched comet bullet tracers, swirling heat-refraction wakes, sustained-fire barrel heat shimmer, and a time-enveloped ~2-frame (36 ms) dynamic muzzle-flash bounce light illuminating nearby walls and the shooter. Rapid auto-fire holds one continuous low-ripple glow instead of > 3 Hz discrete flashing, and muzzle bounce lights and trigger-gated hit pulses enforce WCAG 2.3.1 flash-rate bounds and disable cleanly under reduced-flash / `prefers-reduced-motion` settings.
  - **Material-aware impacts & combat atmosphere (`engine/page/decals.ts`, `engine/page/puffs.ts`, `engine/page/pillars-loop.ts`):** dedicated decal classes for concrete/brick spall (`concreteSpall` with seamless periodic radial fracture cracks and world-locked 10 cm fresh-fracture voxel edge contrast), metal bullet impacts (`metalSlag` with monotonically cooling physical blackbody molten slag glow and heat-blued temper rim), and splintered wood (`woodSplinter` with grain-aligned jagged fibers and exposed heartwood), paired with C1-smooth depth-faded forward-scattering impact dust and smoke clouds (`evalSoftDepthFade` + Henyey-Greenstein phase in `puffs.ts`).
  - **Tactical optics & Render Graph post-processing (`engine/page/combat-optics.ts`, `engine/page/glow.ts`, `engine/page/main/combat-spells.ts`):** lazy-initialized `RenderGraph` pass (`0` passes, `0` transients, and `0 ms` when idle, releasing lazily allocated GPU targets after 60 consecutive idle frames; `<= 0.5 ms` during active firefights and worst-case 64-emitter thermal/breach mode at 1280×720 via 8×8 workgroup tile-culling, verified by `node engine/test/combat-v4-optics.mjs`) delivering depth-gated two-pass half-res separable ADS depth-of-field bokeh (pooled `rgba16float` Render Graph transients), world-surface-conforming projected laser/reticle bending over 3D cover steps without doubling onto foreground cover, exposure-calibrated dark-alley ambient character rim lighting, non-obstructive outer-edge directional hit/suppression pulses (wired to live player damage and nearby blasts), and an ironbow-style thermal / breach-scanner optic (cycled with `L` while holding a firearm) reading recency-decayed `HeroHeat` (`heatGrid`), warm vehicle engines, glowing brake rotors, and character heat signatures.

### 5. High-speed driving & street racing
- **Already on `main`:** `engine/page/glow.ts` (including `#1557` 64-bin compute HDR log-luminance histogram auto-exposure with `[10%, 90%]` trimmed mean and a daylight neutral deadband locked to `#1407`, `?adapt=0` opt-out, plus shared-memory 4-mip Bloom SPD), `engine/page/froxel-fog.ts`, `engine/page/gpu-particles.ts`.
- **Track C (`#1567`, gated on `#1543` and `#1563`):** Per-object velocity-buffer motion blur (environment/wheels streak while player car stays crisp), >160 km/h airflow condensation vortices, subtle boost chromatic fringe, anamorphic headlight/taillight streaks, stretched wet-road light ribbons, taillight-lit volumetric drift smoke, Mach-diamond nitrous/shift flames, rain tire rooster-tails, and post-v1 asphalt-conforming dynamic braking-zone ribbons + volumetric checkpoint light gates.

### 6. Player characters & NPCs (`#1097`)
The player and pedestrians stay skeletal at every distance. The [character surfaces](/shader-language#character-surfaces) soften light across skin, pick out strands and eyes and add cloth sheen, weave, wear and rain. These use the existing light probes, glass attenuation and current and previous poses for temporal antialiasing.

Close detail fades out from 18 to 25 m. Phones and minimum quality skip the weave and finish that fade at 12 m. From 38 to 50 m a simpler diffuse response replaces the full specular model on painted crowds. The material transitions are independent of mesh and animation LOD.

Vertex skinning is the default. On desktop, `?charCompute=1` batches 32 or more bodies by mesh before drawing. The colour and temporal passes reuse the skinned vertices. Small crowds, minimum quality and batches exceeding the 32 MiB cache budget use the vertex path.

### 7. Atmosphere, coastal weather & "spacious air"
- **Already on `main`:** `engine/page/froxel-fog.ts` (`#165` marine fog + local light cones), `engine/page/volumetric-clouds.ts` (`#165` quarter-res 3D cumulus/stratus), `engine/page/water.ts` (Beer-Lambert absorption, shoreline foam, GGX sun glints), and `engine/page/ambient-air.ts` (`#1558` camera-wrapped toroidal GPU ambient-life volumes: f64-wrapped toroidal boxes with zero per-frame CPU particle updates and 1 indexed draw call per active class — `SUNLIT` shadow-map-sampled sunlit dust/pollen motes culled in deep shadow, night-only orbital streetlamp moths anchored to active `LocalLights` streetlamps, pure vertex-shader 2-triangle flapping park butterflies/alley gnats and high-altitude coastal seagulls, and wind/weather-driven tumbling leaves, blossom petals, and sparse manhole steam wisps; depth-tested against unified reversed-Z `to.depth`, writing continuous `r8unorm` weights into `taa-reactive` inside the merged post-overlay pass at < 0.1 ms GPU cost on Desktop High, smoothly scaled down on Medium/Min/Phone).
- **Track C (`#1568`):** advected coastal marine-layer drift, rolling volumetric cloud ground shadows, coloured neon/taillight fog bleed, night light-pollution dome, distant rain curtains, asphalt heat mirage, underwater caustics, and sea-spray mist.

### 8. Footsteps & rolling 2D ground trails
- **Already on `main` (`#1559`):** `engine/page/ground-trails.ts` maintains a camera-centered toroidal 64 m × 64 m `rgba16float` surface-trail render target (`2048 × 2048` at `3.125 cm/texel` on Desktop/High/Med, halved to `1024 × 1024` at `6.25 cm/texel` on Mobile/Low; `?trails=0` opt-out; zero GPU passes when idle; verified by `node engine/test/ground-trails.mjs` at `0.053 ms` active). Channels encode soft-ground indentation (`R`), wetness (`G`), mud/combat-blood stain (`B`, signed positive/negative via split `max`/`min` blend pipelines), and epoch-relative timestamp (`A`, sampled via `textureGather(3)` so bilinear edge filtering never ages fresh rims), with a 2 MB rolling 1/16-band decay purge that zeroes individually expired channels so later overlapping prints never resurrect old stains. `GROUND_TRAIL_WGSL` in `engine/page/march-shade-wgsl.ts` (bound within the 16-texture fragment ceiling by packing ReSTIR diffuse + specular into one 2-layer `texture_2d_array` in `engine/page/march.ts`) evaluates finite-difference inward pit-wall normals, 1-step parallax recess, cavity darkening, snow micro-crystal sparkle suppression inside compressed footprints/ruts, and step-fading & drying wet, muddy, and blood prints and wheel tracks across sidewalks and roads.

### 9. GPU compute world simulations
- **Already on `main`:** GPU Hi-Z culling with shared-memory Single-Pass Downsampler (`engine/page/hiz-cull.ts`, `#1557` 3-dispatch SPD with exact bit-for-bit parity across all 10 mips), 64-bin compute HDR log-luminance auto-exposure & shared-memory 4-mip Bloom SPD (`engine/page/glow.ts`, `#1557`), screen-space micro contact shadows (`engine/page/gtao.ts` unified `createContactShadowPass` over refined reversed-Z scene + overlay depth `to.depth`, disabled on Mobile/Low presets, `?contact=0/1`, `#1557`, verified by `node engine/test/visual-v1-core.mjs`), incremental brickmap smooth/bent normals, crevice AO & one-shot on-stream block weathering (`engine/page/brick-surface.ts`, `#1560`, `?bricksurf=0` opt-out, zero GPU compute passes when idle, `0.031 ms/blast` dirty-brick rebuild, verified by `node engine/test/brick-surface.mjs`), GPU compute particles (`engine/page/gpu-particles.ts`), brickmap GPU destruction spike (`#1498`), and Rust/Wasm 32–64 ray voxel acoustics (`engine/page/sound/acoustics.ts`).
- **Track C (`#1561`, `#1568`):**
  - **3D wind/shockwave field + ray-warped swaying soft voxel trees** (warping ray samples inside foliage bricks at sub-millimetre precision with leaf translucency, dappled cluster normals, and canopy leaf-shedding — soft, living trees with 100% voxel destruction) + **GPU spring-mass overhead trolley wires/awnings/banners** extending `engine/page/catenary-wires.ts` and `engine/page/grass.ts` (`#1561`).
  - **2D shallow-water puddle/bay wakes, depth/voxel-colliding GPU visual debris shards, GPU 3D buoyant smoke/fire advection** (upgrading `engine/page/smoke-grid.ts`), and **120 fps GPU SDF sculpting** upgrading `engine/page/sdf-sculpt.ts` (`#1568`). *(A GPU compute acoustics port stays deferred until `brickmap-v1` supersedes the CPU world tree.)*

## Wave schedule & integration with Track B (`#1532`)

```mermaid
flowchart LR
  V1["Wave V1: Core GPU & Air (#1557–#1559)"] --> V2["Wave V2: Living Voxels & Skyline (#1560–#1562)"]
  TB["Track B: Shader S2–S4 (#1538, #1542, #1543, #1544)"] --> V3["Wave V3: .vxshader Surfaces (#1563–#1565)"]
  V1 --> V3
  V2 --> V4["Wave V4: Combat, Racing & GPU Fluids (#1566–#1568)"]
  TB --> V4
  V3 --> V4
```

- **Wave V1 (`#1557`, `#1558`, `#1559`)** has zero dependencies on Track B (`#1532`) and can start immediately on idle `knz-omarchy` and MacBook Pro GPU slots while Steam Deck runs Track B.
- **Wave V2 (`#1560`, `#1561`, `#1562`)** chains cleanly off V1 on `knz-omarchy` / MacBook Pro without blocking or colliding with Track B.
- **Wave V3 (`#1563`, `#1564`, `#1565`)** waits automatically via native GitHub `blocked_by` links on Track B's `#1538`, `#1542`, and `#1544` so surface packs author cleanly in `.vxshader`.
- **Wave V4 (`#1566`, `#1567`, `#1568`)** waits automatically on Track B's `#1543` (two-pass Render Graph) and V1–V3 prerequisites.
- All Track C coordination, machine slots, candidate queries, and cross-provider review routing live in `#1569`.
