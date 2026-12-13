---
title: Drawing from a page plugin
description: Add and remove a render pass from a page plugin, with a runnable example.
---

A render pass belongs to the plugin that installed it. Add it to `page.engine.draws` when the plugin opens. Use a name specific to that plugin. Adding a pass with the same name replaces the previous callback. Remove it from the plugin's `close` hook so reloading the plugin leaves one drawing in each frame.

The frame loop calls each pass with the command encoder, render target, view and time. A pass can draw into the same scene as the world. The callback can also read the target's unified infinite reversed-Z `depth32float` depth (`NEAR / d`, `1` at near, `0` at sky/infinity, `depthCompare: 'greater'`) to place the drawing behind nearer objects. Before the primary march pass, the rolling toroidal ground-trail pass (`ground-trails-update` in `engine/page/ground-trails.ts`, `#1559`) stamps active character footprints, combat stains, and wheel ruts into a 64 m × 64 m `rgba16float` surface buffer (skipped at `0 ms` when idle; `march-shade.ts` samples it inside the 16-sampled-texture WebGPU limit by packing ReSTIR diffuse + specular into a 2-layer `texture_2d_array`). After opaque overlays (vehicles, characters, pieces) write to `to.depth`, the overlay render graph runs a multiplicative screen-space micro contact-shadow pass (`post-contact-shadows` in `engine/page/gtao.ts`, desktop/high presets only) before translucent effects, while the Hi-Z pyramid (`engine/page/hiz-cull.ts`) and HDR bloom pyramid (`engine/page/glow.ts`) generate their mip chains with shared-memory Single-Pass Downsampler (SPD) compute passes (`#1557`).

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
