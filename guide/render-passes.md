---
title: Drawing from a page plugin
description: Add and remove a render pass from a page plugin, with a runnable example.
---

A render pass belongs to the plugin that installed it. Add it to `page.engine.draws` when the plugin opens. Use a name specific to that plugin. Adding a pass with the same name replaces the previous callback. Remove it from the plugin's `close` hook so reloading the plugin leaves one drawing in each frame.

The frame loop calls each pass with the command encoder, render target, view and time. A pass can draw into the same scene as the world. The callback can also read the target's unified infinite reversed-Z `depth32float` depth (`NEAR / d`, `1` at near, `0` at sky/infinity, `depthCompare: 'greater'`) to place the drawing behind nearer objects. Before the primary march pass, the 3D wind & shockwave compute pass (`wind-field-update` in `engine/page/wind-field.ts`, `#1561`, `?wind=0` opt-out) updates a camera-centered 32×16×32 `rgba16float` velocity volume from SF Bay gusts, fast-moving vehicle slipstreams, and explosion pressure waves, feeding Pass 1 ray-warped L0 foliage (`engine/page/march-trace.ts`, packed into `vis1.z` with zero extra fragment bindings and exact unwarped `PICK` parity), `engine/page/grass.ts`, `engine/page/ambient-air.ts`, and the Desktop/Deck High GPU spring-mass compute passes for overhead catenary wires (`engine/page/catenary-wires.ts`) and cloth street banners (`engine/page/cloth-banners.ts`, `?banners=0` opt-out; both skipped at `0 ms` on Mobile/Low). Also before the primary march pass, the rolling toroidal ground-trail pass (`ground-trails-update` in `engine/page/ground-trails.ts`, `#1559`) stamps active character footprints, combat stains, and wheel ruts into a 64 m × 64 m `rgba16float` surface buffer (skipped at `0 ms` when idle; `march-shade.ts` samples it inside the 16-sampled-texture WebGPU limit by packing ReSTIR diffuse + specular into a 2-layer `texture_2d_array`), and the incremental brick-surface compute pass (`brick-surface-stream-scan`/`brick-surface-stream-bake`/`brick-surface-dirty-bake` in `engine/page/brick-surface.ts`, `#1560`, skipped at `0 ms` when idle and `?bricksurf=0` opt-out) bakes 3×3×3 smooth/bent occupancy normals, directional crevice AO, and one-shot on-stream facade weathering into a single sparse toroidal `brickSurf` storage buffer (bound within the 8-storage / 12-uniform WebGPU core limits by reading `skySh` as a uniform and inlining volumetric cloud composite params into `ShadeExtra`). After opaque overlays (vehicles, characters, pieces) write to `to.depth`, the overlay render graph runs a multiplicative screen-space micro contact-shadow pass (`post-contact-shadows` in `engine/page/gtao.ts`, desktop/high presets only) before translucent effects, while the Hi-Z pyramid (`engine/page/hiz-cull.ts`) and HDR bloom pyramid (`engine/page/glow.ts`) generate their mip chains with shared-memory Single-Pass Downsampler (SPD) compute passes (`#1557`).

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

1. `post-puffs` (`engine/page/puffs.ts`): depth-faded smoke, steam, and fire billboards.
2. `post-ambient-air` (`engine/page/ambient-air.ts`, `#1558`): camera-wrapped toroidal GPU ambient-life volumes (sunlit dust motes, night streetlamp moths, 2-triangle flapping butterflies/gnats and coastal seagulls, wind-blown leaves/petals, and street-level manhole steam wisps), toggled off with `?ambient_air=0` or `engine.off.add('ambientAir')`.
3. `post-combat` (`engine/page/combat-tools.ts`): velocity-stretched combat primitives when active.
4. `post-froxel` (`engine/page/froxel-fog.ts`): 3D froxel volumetric fog composite.

Adjacent passes sharing `(scene-color, taa-reactive)` attachments auto-merge into a single TBDR render pass with zero extra attachment load/store. Each pass samples unified reversed-Z `to.depth` (`NEAR / d`) for soft depth occlusion without binding a depth-stencil attachment, blends in linear HDR premultiplied alpha, and max-blends continuous reactive weights into `taa-reactive` (`r8unorm`) so fast-moving particles and wisps remain ghost-free under TSR/TAA.
