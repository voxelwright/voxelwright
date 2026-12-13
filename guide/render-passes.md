---
title: Drawing from a page plugin
description: Add and remove a render pass from a page plugin, with a runnable example.
---

A render pass belongs to the plugin that installed it. Add it to `page.engine.draws` when the plugin opens. Use a name specific to that plugin. Adding a pass with the same name replaces the previous callback. Remove it from the plugin's `close` hook so reloading the plugin leaves one drawing in each frame.

The frame loop calls each pass with the command encoder, render target, view and time. A pass can draw into the same scene as the world. The callback can also read the target's unified infinite reversed-Z `depth32float` depth (`NEAR / d`, `1` at near, `0` at sky/infinity, `depthCompare: 'greater'`) to place the drawing behind nearer objects. Before the primary march pass, the 3D wind & shockwave compute pass (`wind-field-update` in `engine/page/wind-field.ts`, `#1561`, `?wind=0` opt-out) updates a camera-centered 32×16×32 `rgba16float` velocity volume from SF Bay gusts, fast-moving vehicle slipstreams, and explosion pressure waves, feeding Pass 1 ray-warped L0 foliage (`engine/page/march-trace.ts`, gated behind WGSL `override USE_FOLIAGE_WARP` and packed into `vis1.z` with zero extra fragment bindings and exact unwarped `PICK` parity), `engine/page/grass.ts`, `engine/page/ambient-air.ts`, and the Desktop/Deck High GPU spring-mass compute passes for overhead catenary wires (`engine/page/catenary-wires.ts`) and cloth street banners (`engine/page/cloth-banners.ts`, `?banners=0` opt-out). Also before the primary march pass, the rolling toroidal ground-trail pass (`ground-trails-update` in `engine/page/ground-trails.ts`, `#1559`) stamps active character footprints, combat stains, and wheel ruts into a 64 m × 64 m `rgba16float` surface buffer (skipped at `0 ms` when idle; `march-shade.ts` samples it behind WGSL `override USE_GROUND_TRAILS` inside the 16-sampled-texture WebGPU limit by packing ReSTIR diffuse + specular into a 2-layer `texture_2d_array`), and the incremental brick-surface compute pass (`brick-surface-stream-scan`/`brick-surface-stream-bake`/`brick-surface-dirty-bake` in `engine/page/brick-surface.ts`, `#1560`, skipped at `0 ms` when idle and `?bricksurf=0` opt-out) bakes 3×3×3 smooth/bent occupancy normals, directional crevice AO, and one-shot on-stream facade weathering into a single sparse toroidal `brickSurf` storage buffer (sampled behind WGSL `override USE_BRICK_SURFACE` within the 8-storage / 12-uniform WebGPU core limits by reading `skySh` as a uniform and inlining volumetric cloud composite params into `ShadeExtra`). On phones and `fastShade` tiers (`#1594`), `windField`, `groundTrails`, `brickSurface`, `clothBanners`, `ambientAir`, `grass`, and detailed `roadWeather` are skipped at `0 ms`, their matching WGSL `override` constants (`USE_FOLIAGE_WARP`, `USE_BRICK_SURFACE`, `USE_GROUND_TRAILS`, `USE_FOLIAGE_SHADE`, `USE_LAYERED_ASPHALT`) compile to `0`, and on desktop all lazy Track C pipelines compile inside individual paced secondary slices (`runPacedSlices`) so WebKit's serial Metal queue never jams at boot. During primary visibility (`march-trace.ts`) and deferred shading (`march-shade.ts`), sealed upper-story tower glass (`GLASS` colour indices `242..=247`, strictly excluding `#1443` street-level storefronts and walk-in rooms) packs its surveyed `(u, v, wallYaw)` and `(buildingId, floor, bay)` seed into `vis1.yz` (`WALL_PLANE = 10` in `wall-surface.ts` / `wall_planes.rs`, zero extra GPU bindings) so `upperRoomParallax` (`engine/page/upper-window.ts`, `#1562`, `?upperparallax=0` opt-out) shades 3D parallax interiors behind Fresnel glass and lazily materializes the matching breakable voxel room on impact or breach. After opaque overlays (vehicles, characters, pieces) write to `to.depth`, the overlay render graph runs a multiplicative screen-space micro contact-shadow pass (`post-contact-shadows` in `engine/page/gtao.ts`, desktop/high presets only) before translucent effects, while the Hi-Z pyramid (`engine/page/hiz-cull.ts`) and HDR bloom pyramid (`engine/page/glow.ts`) generate their mip chains with shared-memory Single-Pass Downsampler (SPD) compute passes (`#1557`).

This example runs against the engine's pass registry during the documentation check. It exercises replacement and cleanup without a GPU.

```js
const draws = passes()
const calls = []
draws.add('trail', () => calls.push('old'))
draws.add('trail', () => calls.push('new'))
draws.draw()
assert.deepEqual(calls, ['new'])
draws.remove('trail')
draws.draw()
assert.deepEqual(calls, ['new'])
```

See the [page plugin types](/plugin-types) for callback signatures and the [paint plugin](https://github.com/voxelwright/voxelwright/blob/main/engine/plugins/paint/page.ts) for a working page module.

## Post-overlay translucent & ambient-air passes

Before plugin draws and TSR/TAA resolve, the engine schedules translucent scene effects in a declarative `RenderGraph` (`engine/page/main/frame-overlays.ts`):

1. `post-racing-line` (`engine/page/racing/racing-line.ts`, `#1567`): screen-space reversed-Z depth-projected asphalt-conforming dynamic braking-zone racing ribbon (green/amber/red by entry speed and wet grip, skipped at `0 ms` when no race is active).
2. `post-shallow-water` (`engine/page/water.ts`, `#1568`): 2D shallow-water camera-window wave wakes, tire puddle ripples, and shoreline breaking-wave foam & sea-spray mist (skipped at `0 ms` when idle or on Mobile/Low).
3. `post-puffs` (`engine/page/puffs.ts`): C1-smooth depth-faded forward-scattering combat smoke, steam, fire, and taillight-lit drift smoke billboards.
4. `post-gpu-smoke` (`engine/page/smoke-grid.ts`, `#1568`): hardware-trilinear 32³ GPU compute buoyant fire/smoke volumetric raymarcher curling around ceilings and broken windows (skipped at `0 ms` when idle or on Mobile/Low).
5. `post-rooster-tails` (`engine/page/gpu-particles.ts`, `#1567`): velocity-stretched GPU rain tire rooster-tail spray (skipped at `0 ms` when dry/idle).
6. `post-debris-shards` (`engine/page/gpu-particles.ts`, `#1568`): depth- and L0-voxel-colliding tumbling glass, brick, concrete, and metal blast shards plus HDR sparks with zero Wasm physics overhead (skipped at `0 ms` when idle).
7. `post-ambient-air` (`engine/page/ambient-air.ts`, `#1558`): camera-wrapped toroidal GPU ambient-life volumes (sunlit dust motes, night streetlamp moths, 2-triangle flapping butterflies/gnats and coastal seagulls, wind-blown leaves/petals, and street-level manhole steam wisps), toggled off with `?ambient_air=0` or `engine.off.add('ambientAir')`.
8. `post-combat` (`engine/page/combat-tools.ts`, `#1566`): HDR velocity-stretched tracers, swirling heat-wake ribbons, barrel shimmer, and combat primitives, writing continuous `r8unorm` weights into `taa-reactive` so it auto-merges into the shared post-overlay pass.
9. `post-driving-vfx` (`engine/page/driving-vfx.ts`, `#1567`): >160 km/h mirror/spoiler airflow condensation vortices (skipped on Mobile/Low and `reducedMotion`) and Mach-diamond nitrous/downshift exhaust backfire plumes, writing `taa-reactive` weights inside the merged post-overlay pass.
10. `post-sdf-preview` (`engine/page/sdf-sculpt.ts`, `#1568`): O(1)-per-step hardware-trilinear 64³ GPU SDF clay/terrain sculpting preview and live brush halo (skipped at `0 ms` when idle).
11. `post-froxel` (`engine/page/froxel-fog.ts`, `#165`, `#1568`): 3D froxel volumetric fog composite (advected coastal marine drift, rolling volumetric cloud shadow shafts, coloured neon/taillight fog bleed, night urban light-pollution dome, distant rain curtains, and additive `'smoke'` drift wakes).

Adjacent passes sharing `(scene-color, taa-reactive)` attachments auto-merge into a single TBDR render pass with zero extra attachment load/store. Each pass samples unified reversed-Z `to.depth` (`NEAR / d`) for soft depth occlusion without binding a depth-stencil attachment, blends in linear HDR premultiplied alpha, and max-blends continuous reactive weights into `taa-reactive` (`r8unorm`) so fast-moving particles, tracers, plumes, and wisps remain ghost-free under TSR/TAA.

## Pre-bloom driving, combat & atmosphere optics Render Graphs (`#1566`, `#1567`, `#1568`)

Before HDR auto-exposure and SPD bloom inside `engine/page/glow.ts`, three lazy-initialized `RenderGraph` stages compile their compute pipelines asynchronously (`createComputePipelineAsync`, cleanly passing the source through while pending so activation never stalls WebKit, `#1594`) and run only when their respective features are active (`0` passes / `0` transients / `0 ms` overhead when idle, releasing lazily allocated GPU targets after 60 consecutive idle frames):

- **Hot-asphalt heat mirage (`engine/page/atmosphere-optics.ts`, `#1568`):** `atmosphere-heat-mirage` full-res compute pass applying depth-validated rising thermal shimmer over sunlit dry distant road surfaces (skipped at `0 ms` when wet, overcast, at night, under `reducedMotion`, or on Mobile/Low).

- **Driving speed & night optics (`engine/page/driving-optics.ts`, `#1567`):** `driving-anamorphic-extract` → `driving-anamorphic-streak` (two pooled quarter-res `rgba16float` Render Graph transients for smooth horizontal anamorphic headlight/taillight flares at night/in rain, strictly `0` in dry `#1407` daylight) → `driving-optics-composite` (full-res compute combining anamorphic streaks with boost peripheral chromatic fringe outside `rNorm > 0.45`, gated by Settings comfort toggles `Off`/`Low`/`High` and `reducedMotion`).
- **Combat tactical optics (`engine/page/combat-optics.ts`, `#1566`, opt-out via `engine.off.add('combatOptics')`):**
  1. `combat-ads-bokeh-x` & `combat-ads-bokeh-y` (half-res compute, skipped when ADS bokeh is off): two-pass separable depth-gated ADS depth-of-field bokeh using pooled `rgba16float` Render Graph transients (`RG_TRANSIENT_RGBA16F_USAGE`) with a sharp central sight aperture and matched depth-gating on both X and Y passes.
  2. `combat-optics-composite` (full-res compute with 8×8 workgroup tile culling over up to 64 thermal/character emitters): applies world-space heat-refraction wakes and barrel shimmer, blends half-res ADS bokeh, adds exposure-calibrated dark-alley character silhouette rim light, projects the world-surface-conforming laser/reticle over 3D cover steps without doubling onto foreground cover, applies WCAG trigger-gated outer-edge directional hit/suppression pulses, and renders the ironbow-style thermal / breach-scanner optic over recency-decayed `HeroHeat` (`heatGrid`), warm engines, glowing brake rotors, and character signatures.
