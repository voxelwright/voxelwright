---
title: Shader language
description: "Voxelwright's purpose-built textual shader language and WGSL compiler: semantic types, guarded layers, deterministic codegen, scoped edits, and WebGPU parity checks."
---

Voxelwright's shader language (`engine/shader/`) compiles concise, reviewable surface shaders into deterministic, single-exit WGSL with explicit host-shareable buffer layouts and a dataflow graph projection. It runs offline with zero external dependencies and no runtime model inference or per-frame compilation.

## Mental model

A `.vxshader` program separates **what data enters**, **what knobs an author or graph can tune**, **what channels leave**, and **ordered masked layers** that transform those channels:

```mermaid
flowchart LR
  IN["input surface"] --> L1["layer 1 (when mask)"]
  P["param (typed + bounded)"] --> L1
  L1 --> L2["layer 2 (when mask)"]
  P --> L2
  L2 --> OUT["output channels"]
```

- **No raw GPU plumbing:** `@group`, `@binding`, `struct`, `vec3f`, and `f32` are rejected at parse time with actionable hints. The compiler computes WGSL std140/storage alignment (`computeStructLayout`) once and provides `packParams`, `packInputs`, and `unpackOutputs` so CPU and GPU offsets never drift.
- **Semantic domain types:** `color` (linear RGB) and `vec3` (geometric vector) are distinct types; `unit` represents a normalized `[0, 1]` scalar (`mix` blend weights require `unit`, `smoothstep(lo, hi, x)` rejects reversed literal bounds `lo >= hi`, and `pow(unit, positive)` preserves `unit` when the exponent is a positive constant or a `param` with `in min..max` where `min > 0`).
- **Pass-through outputs & guarded layers:** Any `output` channel with the same name and type as an `input` initializes from that input. Guarded `layer <name> when (...)` blocks modify only matching pixels so unmasked regions (such as trim, glass, dry stone, or painted road markings) pass through unchanged.
- **Single-exit WGSL:** Generated functions emit one `return` at the end, avoiding WebKit Metal AGX multi-exit compile cliffs, and automatically suffix identifiers that collide with WGSL reserved words (`filter`, `sample`, `far`, `pass`, `from`, `cast`).

## Language summary

| Construct | Purpose | Example |
|---|---|---|
| `input [group] { ... }` | Read-only per-sample surface inputs | `albedo: color`, `paint_mask: unit`, `ndotv: unit` |
| `param { ... }` | Uniform parameters with compile-time defaults and optional `in lo..hi` bounds | `flop_power: float in 0.25..4.0 = 1.65` |
| `output { ... }` | Mutable output channels (pass-through when matching an input) | `albedo: color`, `roughness: unit` |
| `fn name(...) -> T` | Pure helper functions (no implicit reads of shader fields, single exit) | `fn grazing_curve(ndotv: unit, power: float) -> unit` |
| `layer name [when cond]` | Ordered processing stages that map directly to graph nodes | `layer paint_tint when (tint_weight > 0.001 && paint_mask > 0.5)` |
| `if cond then a else b` | Pure conditional expression (lowers to WGSL `select(b, a, cond)`) | `if ref_luminance <= 0.001 then 0.35 else ref_luminance` |

Built-in types: `float`, `unit`, `bool`, `color`, `vec2`, `vec3`, `vec4`.
Built-in primitives: `saturate`, `invert`, `clamp`, `smoothstep`, `step`, `mix`, `min`, `max`, `abs`, `floor`, `fract`, `sqrt`, `pow`, `dot`, `length`, `normalize`, `luminance`, `color`, `srgb`, `vec2`, `vec3`, `vec4`, `sample`, `sample_level`.

## Examples

Three surface examples and a two-pass image filter live in `engine/shader/examples/`.

1. **`body-coat.vxshader`** — expresses masked body paint tinting (`paint_tint`) and view-angle metallic colour flop (`view_flop`), matching `huskApplyPaintTint` and `huskMetallicFlop` in `engine/page/husk-materials.ts`.
2. **`wet-surface.vxshader`** — expresses wet porous surface darkening (`wet_absorption`) and grazing sky sheen (`wet_sheen`) while strictly preserving dry areas and painted markings, using pure helper functions (`wet_coverage`, `grazing_curve`) and multi-channel outputs (`albedo`, `roughness`).
3. **`printed-tile.vxshader`** prints a colour map on a slab through a numeric stencil.

## Preview a two-pass blur

The [blur example](https://github.com/voxelwright/voxelwright/blob/main/engine/shader/examples/blur.vxshader) defines one function for both directions. Each invocation receives a linear RGBA texel and a signed offset in pixels. The kernel sums the returned contributions from `-radius` through `radius`, clamping coordinates at the edges. The box filter gives every texel equal weight.

Declare the two kernels in [blur.json](https://github.com/voxelwright/voxelwright/blob/main/engine/shader/examples/blur.json). The intermediate name `rows` makes the vertical pass depend on the horizontal pass even when it appears first.

```json
{
  "shader": "blur.vxshader",
  "format": "rgba8unorm",
  "input": "scene",
  "output": "soft",
  "kernels": [
    { "name": "vertical", "axis": "y", "read": "rows", "write": "soft" },
    { "name": "horizontal", "axis": "x", "read": "scene", "write": "rows" }
  ]
}
```

Use `createEffectPreview` from `engine/shader/effect.ts` in an isolated preview. Load the JSON as `definition` and the shader text as `source`. For a wider blur, change just `radius: float in 1..16 = 2` to `radius: float in 1..16 = 3` and apply again. The edit changes packed data and reuses both pipelines.

```ts
const preview = createEffectPreview(device)
const files = new Map([[definition.shader, source]])
await preview.apply(files, definition)

// Each frame, after graph.beginFrame() and importing the images
const result = preview.schedule(graph, sceneHandle, softHandle, enabled)
// Read result in the next pass. The host executes and submits the graph.
```

- Import two distinct, equally sized, single-sample 2D `rgba8unorm` textures with one mip and default views. The source can also use `rgba8unorm-srgb` for automatic decoding on load. The source needs `TEXTURE_BINDING` and the destination needs `STORAGE_BINDING`. Reimport after a resize. The graph owns the intermediate through the second pass and can reuse its storage afterward.
- The compiler checks the shared shader at compute stage. The adapter supplies integer texel loads, stores, bindings and 8 × 8 workgroups. The radius must be an integer within a declared range inside 1–16. Fragment sampling, reversed dependencies, cycles and in-place writes fail validation.
- Apply only on edits. A rejected promise leaves the last successful revision active. A superseded build returns `false`. With no accepted program or when disabled, scheduling returns the input handle without adding any work. Call `preview.destroy()` after the last submission. The host retains the graph and imported images.
- Run `SHADER_FRAMES=/tmp/blur node engine/test/shader-effect.mjs` for matched images, the horizontal-only control, an independent square convolution, and alternating warm timings for both radii. The fixture measures pipeline creation separately.

## Share a curve between materials

Paint and wet stone use the same view-angle response. In `curves.vxshader` the helper takes both inputs explicitly.

```text
module curves {
  fn grazing_curve(ndotv: unit, power: float) -> unit {
    let fresnel: float = pow(saturate(1.0 - ndotv), power)
    return saturate(fresnel)
  }
}
```

Inside each `shader` block, declare `import grazing_curve from "curves.vxshader"`. Paint calls `grazing_curve(ndotv, flop_power)`. Wet stone passes `sheen_power` instead. To narrow both highlights, change the exponent to `power * 1.2` in one place. Each material keeps its own controls.

Give `shaderBundle` from `engine/shader/index.ts` a map of approved paths to source strings. With the example files loaded into strings, build the coat offline.

```ts
const files = new Map([
  ['body-coat.vxshader', coatSource],
  ['curves.vxshader', curvesSource],
])
const bundle = shaderBundle(files)
const result = bundle.compile('body-coat.vxshader')
if (result.ok) {
  const curve = result.graph.nodes.find(n => n.id === 'fn:grazing_curve')
  console.log(curve?.span, result.dependencies)
  const editor = openShaderEditor(result.standalone)
} else {
  for (const d of result.diagnostics) console.log(formatDiagnostic(files, d))
}
```

- Use canonical bundle keys with forward slashes. Resolve imports relative to the declaring file. A parent step (`..`) must stay inside the bundle. The compiler only reads map entries. It rejects URLs, absolute paths, escapes and backslashes.
- A module can declare pure functions and named imports. Each file must import its own dependencies. Only functions defined in that file can be imported from it. Keep names unique among linked functions. Recursive calls and cyclic module dependencies fail at the offending call or import.
- The compiler follows calls from layers. It checks syntax in each reached file and links only the functions it needs. Unused imports add no files to `dependencies`. Update the same map and compile again. Each entry and stage reuses its last successful result while the exact text of all reached files stays unchanged.
- Function nodes carry declaration spans. Each call edge has a `callSite` span on the caller's identifier. Use `span.file` and the half-open offsets in that file, or its one-based line and column.
- Use `result.standalone` for single-document editing and saving. This snapshot includes the selected functions and has no remaining imports. It stays fixed until you build a new snapshot. `loadExampleShader` supplies this form to the example tools. Existing single-file sources still use `compileShader(source)`.

## Character surfaces

The character shader imports dye, Charlie cloth sheen and a strand highlight from `engine/shader/character/fibres.vxshader`. Edit `surface.vxshader` beside it to change how cloth wears, picks up dust at the hem or darkens in rain. Rebuild the checked-in WGSL from the repository root.

```sh
node engine/shader/character/build.mjs
node kits/test/character-skin.mjs
node kits/test/character-gpu.mjs
```

The renderer supplies the pixel footprint for the weave and a position on the undeformed mesh so stripes and dust follow a moving sleeve or leg. Joint weights and measured cuff heights protect exposed skin on the painted packs. The material keeps each pack's painted eye centres in the same coordinates. Check those landmarks when replacing a pack. Closed eyes, opaque glasses and unrecognised faces skip the cornea highlight. Authored materials with their own roughness maps keep those maps.

One shared 64-sample lookup integrates the red, green and blue skin response across the edge of a shadow. A resident's seed sets dye and wear in the instance buffer. Player choices and work uniforms keep their original palette. Umbrellas, street shelter flags and car cabins block wetting. The player carries the same shelter flag: `engine/page/rain-cover.ts` asks the column above the player's head (8 m, leaves and water not counted, the rule SF's screen rain uses) when the head moves to another cell, so clothes stay dry under an awning with character GI off too (`node engine/test/rain-cover.mjs`). With character GI enabled, the upward probe also estimates cover above untagged people.

To compare against an earlier renderer, run `CHARACTER_BASE=<revision> node kits/test/character-gpu.mjs` with a local commit that predates the change. The GPU must support timestamp queries. The test rotates the order of three passes on the same 96 animated bodies, discards four warm-up cycles and checks the median paired cost across twenty cycles. It includes the dispatch in the compute path. Separate pixel checks cover motion, dry fabric, the quality switch, LOD transitions and eight seed variations.

## Vehicle finishes

The hero and traffic shaders share the pure curves in `engine/shader/vehicle/finishes.vxshader`. The importing `swatch.vxshader` declares their inputs and outputs. The fragment shaders supply the pixel footprint and the panel coordinates, plus the nearest flake site, light direction and car state. The player uses the generated functions without loading the compiler.

After editing the curves, rebuild them and run the GPU and Workbench checks from the repository root.

```sh
node engine/shader/vehicle/build.mjs
node engine/test/shader-gpu-parity.mjs
node engine/test/shader-preview.mjs
```

The parity check recompiles the bundle, verifies the checked-in WGSL and samples clearcoat and sparkle twice at 4,096 positions. The preview checks that the same pearl finish repeats exactly and leaves glass, trim and the neighbouring car alone.

With a hero vehicle loaded in Workbench, hold the camera still and compare a wet panel at rest and at speed.

```js
const bench = engine.workbench
await bench.action('setPaint', { material: 1, colour: [0.035, 0.19, 0.48] })
await bench.action('setSurface', { rain: 1, speedKmh: 0 })
await bench.action('setSurface', { rain: 1, speedKmh: 120 })
await bench.action('setSurface', { reset: true })
```

Use material 0 for fine metallic flake and 1 for tinted pearl. A fleet paint override can select `HUSK_PAINT_FINISHES.pearlFlake`. The optional `heat`, `grime` and `rain` controls take values from 0 to 1. Omit rain to follow the weather. Reset returns the car to live motion and weather.

## Sample a colour map through a mask

In `printed-tile.vxshader`, the ink blends between texels and the stencil keeps a sharp edge. A zero stencil leaves the incoming colour and roughness untouched.

```text
texture ink: color linear
texture stencil: unit nearest

layer print {
  let coverage = sample(stencil, uv)
  when coverage > 0.0 {
    albedo = sample_level(ink, uv, level)
    roughness = coverage
  }
}
```

| Result type | Required 2D texture | Returned value |
|---|---|---|
| `color` | `rgba8unorm-srgb` | Linear RGB after hardware sRGB decoding. Alpha is ignored. |
| `unit` | `r8unorm` | Red byte divided by 255. A mask byte of 128 gives about 0.502. |

The last word chooses `nearest` or `linear` filtering for minification, magnification and mip selection. Both clamp to the edge. Supply normalized `vec2` coordinates. The host supplies the mip chain. `sample_level` takes a scalar level, with zero selecting the base image.

Both operations belong in fragment layers. `compileShader(source)` defaults to the fragment stage. Passing `'vertex'` or `'compute'` as the second argument rejects texture declarations, as does the compute harness. Pass sampled values into pure helpers.

`sample` uses implicit derivatives. Every pixel in a derivative group must reach the call. Move it before a varying `when`, or choose `sample_level` inside the branch. The same rule covers guarded layers and the right side of `&&` and `||`. Guards built from constants and uniform parameters are safe. The checker conservatively treats locals and output channels as varying. A conditional expression evaluates both arms.

Use the compiled metadata to bind textures by name. For example, with a successful compilation and the offscreen fixture below, prepare the draw once.

```ts
const maps = await bindTextures(device, program.ir.textures, { stencil, ink })
const draw = await fixture.compile(fragmentShader(program), packParams(program.ir), maps)
```

The compiler assigns up to 16 texture and sampler pairs in declaration order in group 1. Each texture graph node carries the same binding record and connects to the layers that read it. Textures stay out of packed input and parameter buffers. The host checks names, format, shape and sampling usage before drawing. Keep the supplied textures alive through the last draw. Shaders without textures use only the original buffer group.

## Editing a revision

A masked assignment such as `layer bright when (mask > 0.5) { value = 1.0 }` depends on the old `value` wherever the mask is false. The graph connects the previous writer (or the matching input) to `bright`, including for nested `when` blocks. An unconditional constant assignment cuts that dependency.

Use `openShaderEditor` from `engine/shader/index.ts` to edit a compiled source string. For example, on the body coat, protect the tint layer and change one expression in the other layer.

```ts
const editor = openShaderEditor(source, [{ kind: 'layer', name: 'paint_tint' }])
if (editor.ok) {
  const base = editor.current
  const result = editor.apply({
    base,
    target: { kind: 'expression', layer: 'view_flop', name: 'grazing_color' },
    replacement: 'albedo * (flop_color * color(1.15, 0.95, 0.80))',
  })
  if (result.ok) editor.undo(result.revision)
  else console.log(formatDiagnostic(base.source, result.diagnostics[0]))
}
```

Keep the revision object from selection time. Each successful edit gives all views one new `source`, `ir`, `graph` and `wgsl` from the same compilation. Applying or undoing against a different revision fails. Undo restores the exact previous object. An invalid edit leaves history untouched and reports locations in the current source.

| Target | Replacement |
|---|---|
| `{ kind: 'param', name: 'flake_gain' }` | A default expression within the declared bounds |
| `{ kind: 'expression', layer: 'view_flop', name: 'albedo' }` | The right side of a unique assignment or local binding, including inside nested guards |
| `{ kind: 'guard', layer: 'paint_tint' }` | The existing layer condition |
| `{ kind: 'layer', name: 'view_flop' }` | One complete layer with the same name |

Supply just the replacement, without surrounding whitespace. Retain any comments inside it in order. Everything outside the selected span stays byte-identical. The optional list of protected targets locks their source regions, including against replacements of a containing layer. These locks protect text. Use pixel checks separately to verify the effect of changing upstream inputs.

## Authoring, running, and reviewing one change

1. **Edit a single `param` or `layer`** in a `.vxshader` file (for example, adjusting `grazing_color` inside `layer view_flop` in `engine/shader/examples/body-coat.vxshader`).
2. **Compile and check types/diagnostics offline:**
   ```bash
   npm --prefix engine run check -- --only shader-compiler
   npm --prefix engine run typecheck
   ```
   A comment-only edit produces byte-identical WGSL; an edit inside one layer changes only that layer's block in the generated WGSL while updating source spans in the IR.
3. **Verify WebGPU output parity and paired warm cost:**
   ```bash
   node engine/test/shader-gpu-parity.mjs
   ```
   This compiles the shader offline, dispatches generated WGSL alongside the hand-written reference on the same WebGPU adapter and controlled input grid (mask boundaries, oblique angles, dark/light colours), checks actual readback pixels, confirms a deliberate broken control fails the check, verifies scoped edits leave unrelated pixels bit-identical, and compares warm execution time in alternating paired rounds separately from cold compile time.
4. **Capture mistakes as replayable regressions:** whenever a human or agent hits a recurring mistake or awkward edit, add a case to `NEGATIVE_CASES` in `engine/shader/examples/regressions.ts` with its expected diagnostic code and line so future compiler revisions are measured against real failures.

## Compare the same material on a lit surface

Run the fragment check from the repository root. Set `SHADER_FRAMES` to save the full 896 × 512 PNGs for inspection.

```bash
SHADER_FRAMES=/tmp/shader-frames node engine/test/shader-fragment.mjs
```

Each view has an untreated frame, a hand-written reference and the generated result. The camera stays fixed as a triangle strip forms a curved panel or a tilted stone slab. A second slab pose brings the view close to grazing. Each comparison uses the same pose, illumination and procedural inputs, without starting the game.

| Pixel | Expected result |
|---|---|
| Paint mask below 0.5 | Trim keeps its original colour. |
| Paint mask exactly 0.5 | Tint is off. Metallic darkening is active and visible toward grazing angles. |
| Paint mask above 0.5 | Tint ramps to full strength at 0.65. |
| Wet mask at most 0.05 or marking mask at least 0.5 | Colour and roughness stay unchanged. |
| Fully wet, unmarked stone | Roughness drops from 0.82 to 0.14. The stone darkens and picks up sky colour at grazing angles. |

The tile check draws a 2 × 2 ink map and stencil with coordinates extending past all four edges. It compares nearest and linear filtering at level zero and a separate 1 × 1 mip against arithmetic on independently decoded texels. The control applies sRGB decoding twice and must fail the comparison.

For another comparison, pass the successful compiler result to `fragmentShader` in `engine/shader/fragment.ts`. The adapter supports the three example input and output layouts. Use `createFixture(device)` in `engine/shader/offscreen.ts` to compile the WGSL with the bytes from `packParams`, set the tilt and light with `pose`, then await `capture`. Read the three four-channel arrays in row order from the top left.

- `material` holds linear RGB and roughness as 32-bit floats.
- `masks` holds paint or wet coverage, marking coverage, the normal–view dot product and a surface-presence flag as half-float bits.
- `lit` holds opaque sRGB bytes. The check requires exact protected material values and allows one display step for rounding.

Await each capture or measurement before starting another, then call `destroy()`. The test reports first shader-module and pipeline creation separately from 16 alternating pairs of warm render passes after four warm-up pairs. It uses GPU timestamps when available and queue completion wall time otherwise. The timings include geometry, lighting and all three attachments. Compare them on the same adapter.

## Replay an authoring attempt offline

The v1 benchmark pairs five tasks in each language. Create a rim, narrow it, then reduce its peak without losing the approved width. Two independent wet stone tasks cover markings and a type repair. Each follow-up starts from a fixed approved answer so a failed first turn cannot change the next comparison. The baseline commit identifies the compiler and surface fixture. The revision hashes the synthetic task input. Tests pin both sets including reference answers.

From the repository root, try a first answer that does nothing followed by a repair.

```sh
runner=engine/test/fixtures/shader/run.mjs
node "$runner" list | node --input-type=module -e '
  import { readFileSync } from "node:fs"
  const { revision, source } = JSON.parse(readFileSync(0)).find(t => t.id === "shrink")
  console.log(JSON.stringify({ revision, attempts: [{ source }, { source: source.replace("2.0", "6.0") }] }))
' | node "$runner" score > /tmp/shader-trial.json
npm --prefix engine run check -- --only shader-authoring
```

Give the author only the current task's request, context and source. Later turns reveal earlier answers. Keep `list reserved` out of tuning and pass `"split":"reserved"` when scoring those variations. The split is public and intended for fresh sessions without repository access.

Submit complete sources in order or `{"timeout":true}` for a missed deadline. Include per-attempt `elapsedMs`, provider-reported `tokens` and observed human `reviewMs` only when measured. Missing values remain null. The runner keeps the first answer separate from repairs and compares each against the original single-line selection. A reference match means exact source equality. Other in-scope changes remain unverified unless rejected by the compiler. Handwritten WGSL diagnostics await WebGPU.

For GPU replay use the saved input pose with `fixture.pose(tilt, light)` and each non-null replay with `fixture.compile(replay.code, Uint8Array.from(replay.params).buffer)`. Compare target pixels against the saved reference and protected pixels against the untreated surface. Keep pipeline diagnostics, maximum target error, exact protected drift, cold compilation and paired warm timings unknown until measured. The offline runner accepts no candidate-supplied GPU verdict.

### Matched Astra trials (#1545)

Run `node engine/test/shader-trials.mjs` to replay the saved answers without a model. The [trial file](https://github.com/voxelwright/voxelwright/blob/main/engine/test/fixtures/shader/matched.json) records complete sources by v1 reserved revision in dispatch order. The [GPU scorer](https://github.com/voxelwright/voxelwright/blob/main/engine/test/fixtures/shader/gpu.mjs) accepts an array of the same offline submissions. Use trusted local shaders only. It rebuilds programs and scores each attempt independently against the handwritten reference and the untreated surface.

On December 13, 2026, ten fresh GPT-6.3 Astra medium sessions received only their language, frozen context, request and source. Each had the same instruction to return complete edited source without fences, with a 60 second and 256 output token budget. These were prompted limits. Provider token counts, hard enforcement and per-answer elapsed times are unknown. No tools, repository lookup, paid API or private data were used by the authors. The first language alternated by task, starting with VXShader. Each failed offline scope check got one same-session retry under the same limits, asking to preserve every original newline and space outside the selection.

| Reserved task | VXShader first | WGSL first | VXShader compile / pass (ms) | WGSL compile / pass (ms) |
| --- | --- | --- | --- | --- |
| Create white rim | scope | scope | 6.410 / 0.1236 | 3.270 / 0.1239 |
| Narrow to power 9 | scope | pass | 3.365 / 0.1234 | 3.955 / 0.1234 |
| Fade peak from 0.5 to 0.42 | pass | pass | 2.815 / 0.1233 | 2.765 / 0.1236 |
| Darken wet RGB by 0.72 | scope | scope | 2.885 / 0.1156 | 2.650 / 0.1157 |
| Replace vector roughness with 0.26 | pass | pass | 3.830 / 0.1155 | 3.905 / 0.1156 |

First attempts passed 2/5 and 3/5 respectively. Both reached 5/5 after repairs. All five failures collapsed the file into one line. The frozen “One line only” hint conflicts with returning a whole file. A fresh Astra medium reviewer compared requests and original sources with all attempts, without answer keys or GPU results. Wall time from printing each batch through writing findings was 6.230 s for WGSL then 4.236 s for VXShader. The reviewer identified the same five scope failures. Order, one reviewer and one run per task limit inference. Human effort and smaller-model transfer remain unmeasured. These results establish no language advantage.

Chrome reported non-fallback AMD RDNA 3 on an Ally RC71L. Steam Deck and other adapters remain unverified. The table gives first-attempt cold module and pipeline creation wall time on one device before repairs or references, without clearing driver caches. The first rim compile can include device initialization. Repairs may reuse cached programs. Without timestamp queries the runner labels queue-inclusive wall time separately. Warm pass time uses GPU timestamps after four warmups and 16 alternating pairs against handwritten WGSL, excluding readback. Across all 15 answers the median paired ratios ranged from 0.996 to 1.009. None exceeded the parity benchmark's 1.5× threshold. These measurements cover isolated passes only.

At tilt 0.94 the rim covered 217,718 target and 44,602 protected pixels, stone 168,784 and 83,172. All 15 compiled. Maximum linear RGB, roughness and lit byte errors and protected drift were zero. The check allows 2e-6 material error and one lit byte on targets, exact preservation elsewhere. A second readback at 0.5 catches dropped gain or amount multipliers that the frozen default of 1 hides. Controls reject unchanged source, a compiling guard removal that changes trim, a wrong exponent and invalid WGSL.

### Ask for one replacement (#1546)

For an offline edit, give the author the current source and ask for only the selected text. Returning `9.0` for `2.0` changes one exponent. The host keeps the approved rim and all line breaks. This also works with handwritten WGSL and broken source that cannot yet open in the typed editor.

```js
import { shaderSelection } from './engine/shader/selection.ts'
import { inputs, run } from './engine/test/fixtures/shader/run.mjs'

const task = inputs().find(t => t.language === 'vxshader' && t.id === 'shrink')
const selection = shaderSelection(task)
console.log(selection.prompt)
const source = selection.candidate(task.source, '6.0')
console.log(run({ revision: task.revision, attempts: [{ source }] }).first.status)
```

Select a unique, nonempty piece of one line. Pass the current source and the literal answer, including spaces. Reselect if the file changed. Retry empty or multiline answers against the unchanged source. A candidate is only text. Review it, compile and check pixels before accepting it. Keep using the revision editor for Studio locks and undo. Existing shaders need no migration.

Run `node engine/test/shader-trials.mjs` for both workflows. Fourteen fresh Astra medium sessions used the same prompted budgets and no tools. The first ten repeated the reserved tasks in the original order. The last four used new requests on the practice sources at tilt 0.3, asking for triple the exponent and 35 percent less wet RGB in each language. These held out the wording and arithmetic, reusing the existing pixel references.

| Workflow | First pass | Scope failures | Repairs | Model review | Warm ratio to handwritten |
| --- | --- | --- | --- | --- | --- |
| Full source replay | 5/10 | 5 | 5 | 5.111 s | 0.992–1.005× |
| Selected text | 10/10 | 0 | 0 | 4.907 s | 0.994–1.005× |
| Relative requests | 3/4 | 0 | 1 | 4.639 s | 0.995–1.001× |

Both languages reached 5/5 first passes on the matched edits. All ten files exactly matched the final baseline files. First replies totalled 253 bytes instead of 2,941. A fresh Astra medium reviewer read selections first, full sources second and relative requests last, timing each batch through writing findings without keys or GPU results. Reviewing just the changed expression made a missing multiplier visible. One ordered run cannot establish a speedup or a language advantage. Human review and smaller models remain unmeasured.

The relative WGSL answer `mix(albedo, vec3f(0.0), 0.35)` passed at full strength but lost `amount`. At half strength the maximum linear error reached 0.207. After seeing the error the same session returned `mix(albedo * amount, vec3f(0.0), 0.35)`. All final edits passed both settings with zero protected drift, at most 2.99e-8 linear error and one lit byte of error.

On the same Ally model and non-fallback AMD RDNA 3 adapter class, first module and pipeline creation took 2.195–4.790 ms across batches. Driver caches were retained. The table uses the paired timestamp method above, including repairs. The matched outputs were identical, so there was no reason to change shader syntax or emission. Steam Deck and other adapters remain unverified.

For the next mistake, save the split, revision and literal answers in order as in [replacements.json](https://github.com/voxelwright/voxelwright/blob/main/engine/test/fixtures/shader/replacements.json). Include the exact request if it differed. Verify the capture against the session before updating its pinned hash. Add a failing assertion to `shader-authoring` for text or `shader-trials` for pixels. Keep the original first reply and the independent reference.

## Save a reusable material

Import `materialLibrary` from `engine/shader/material.ts`. Give it localStorage and a set of paths available in the offline package. Each material has one shader source and named instances. Pass an instance's overrides to `packParams` with the compiled source to get all its controls, including inherited defaults.

```ts
const library = materialLibrary(localStorage, new Set(['mask.png']))
const coat = library.create('coat', {
  source,
  instances: { left: {}, right: {} },
  protectedTargets: [{ kind: 'layer', name: 'paint_tint' }],
  resources: { mask: 'mask.png' },
})
const draft = coat.draft(coat.revision, {
  scope: 'instance', instance: 'left', param: 'flake_gain', value: 0.2,
})
// Compare draft.before and draft.after before accepting the change.
await coat.save(draft.apply())
const reopened = library.reopen('coat')
reopened.undo(reopened.revision)
await reopened.save(reopened.revision)
```

The right panel keeps 0.75. Set an override to `null` to return to the shared default. A protected parameter also blocks local overrides. To edit the source for every instance, draft `{ scope: 'shared', target: { kind: 'param', name: 'flake_gain' }, replacement: '0.4' }`. Existing overrides still win.

Keep the revision from selection for draft, undo, redo and save. Applying after undo replaces the redo branch. Each save uses Web Locks and one localStorage write. If another tab saved first, reopen or save a `coat.fork('alternate')` with its own history. A failed write leaves the previous save available.

Use `coat.serialize()` and `library.import('copy', json)` to move a versioned document with undo and redo. Supply a resource path for each declared texture by name. Include referenced files separately at their relative paths. Reopening validates the resource list and replays accepted edits offline. Run `npm --prefix engine run check -- --only shader-material` for both examples and recovery checks.

## Preview one instance on a Workbench car

Open the local [Asset Workbench](/studio) with a mesh pack selected. In the page, pass the Workbench a snapshot from the material library. For example, use the body coat source and the `left` instance from the previous example.

```ts
const wb = engine.workbench
const material = coat.current
const result = await wb.previewMaterial({ material, instance: 'left', revision: coat.revision })
if (result.status === 'error') {
  console.log(formatDiagnostic(material.source, result.diagnostics[0]))
}
```

The mesh supplies `uv: vec2`, linear `albedo: color` and four `unit` inputs named `paint_mask`, `ndotv`, `metallic` and `roughness`. Declare the ones you use. The shader supplies albedo or roughness or both. It takes over the view-angle paint response on pixels where it changes the albedo. Unchanged pixels keep the stock metallic response. The normal for `ndotv` comes from the mesh. Guard paint edits with the mask to preserve glass, wheels and trim.

For textures, pass `assets` alongside `material`. Each package path maps to `{ width, height, data }` with tightly packed `Uint8Array` bytes, four per colour texel or one per mask texel. The preview accepts one mip level and up to 32 MiB of texels per edit. Keep the same assets object for parameter changes. Supply a new object to replace a map.

A newer request supersedes any pending build. Call `wb.cancelMaterial()` to abandon a pending edit or `wb.cancelMaterial(true)` to return to the original mesh. `wb.materialRevision()` reports the last applied revision or null. A rejected edit leaves that revision visible. Device recovery reloads the selected local mesh pack and rebuilds the accepted material from memory. Saving remains a separate step.

Run `SHADER_FRAMES=/tmp/shader-preview node engine/test/shader-preview.mjs` from the repository root. Compare the left car against its paint mask and the unchanged car on the right. The deliberately broken version also colours the windows and wheels. The check reports first module and pipeline creation separately from warm GPU timestamps for the whole two-car pass.

## Edit body paint in Shader Studio

Open the local Asset Workbench with a mesh pack in its `husk` directory and `?stage=workbench&studio=1&husk=<name>`. Show the mesh with **Husk car**. In **IDE Lab → Shader Studio**, choose **Select body**. The first selection starts from the bundled body coat. No agent connection is needed for edits.

- Choose **Paint tint** or **View flop**. **Controls** shows the parameters that layer reads. Drag a range or focus it and use the arrow keys. **Reset** removes that instance's override.
- **Graph** shows contributors and the next consumer. **Bypass** wraps the layer guard in a false condition. **Enable** unwraps it. **Apply guard** checks a replacement condition.
- **Source** edits the selected named layer. Keep its name and existing comments. For example, change `tint_color * detail` to `color(0.03, 0.62, 0.94) * detail` and choose **Apply source**. The graph and controls drop the unused tint colour. **Inspect program** shows the full shared source. Layer and guard changes affect every instance of that material.
- **Pick pixel** samples the opaque mesh under the pointer. **Inspect centre** uses the middle of the view. Compare the paint mask, view cosine and colour before and after the shader. This sample excludes scene lighting, separate glass and post-processing.
- **Undo** and **Redo** follow accepted edits across views. **Save** writes the material and history to this browser under the mesh name. **Reopen** replaces the draft with that save. A missing save leaves the preview in place. If a saved document is unreadable on selection, the editor opens a separate recovery copy and preserves the original. **Clear preview** restores stock paint and keeps the draft for reselection.

Run `SHADER_FRAMES=/tmp/coat node engine/test/shader-editor.mjs` for the interactive drawer at 1280 × 800 and 1600 × 1000. The check uses the local Studio Bridge and a synthetic mesh, with temporal jitter off for exact fragment comparisons.

## Compare paint variations

Select an existing agent conversation in **Threads** on the same local Bridge. In **Tools**, choose **Let Agent Drive** if you want to grant the agent control of the session. Taking control back cancels an outstanding proposal. Manual editing and saved materials still work offline.

1. In Shader Studio, select the body and **Paint tint → Compare**. The curved panel shows the current shader and instance controls under a fixed light. Its camera stays still and the panel has no animation.
2. Drag a box across the centre to protect those samples. Trim is always protected. Optionally choose a synthetic PNG or JPEG up to 4 MiB. Choose **Remove** to continue without it. **Compare looks** sends the selected shader and brief to the current thread with a PNG copy of the reference at up to 512 pixels on its longest side.
3. Try “Fade to teal at grazing angles. Keep the centre.” Each proposal replaces only the selected layer’s albedo expression. The editor checks the trim and box against the previous panel’s linear output before lighting. It rejects a changed protected pixel or two visually identical results. The box protects samples on the panel. It does not paint a spatial mask onto the mesh.
4. Choose A or B. Try “Halve the edge intensity” and **Refine**. Both new options start from the chosen source. **Apply** previews your final choice on the mesh and records the whole refinement as one undo step. **Discard** leaves the mesh unchanged. **Save** and **Reopen** restore accepted edits offline. The box stays with the open document until cleared or reopened.

Each card reports module and pipeline build time separately from the median of three warm 896 × 512 panel draws. GPU time uses timestamp queries when available. Wall time includes queue waiting. Pixel counts cover displayed colours that differ by more than two byte levels in any channel.

## Set a GPU budget

In the local Workbench, select the body and open **Budget** for paint or **Blur** for the two-pass filter. Enter a limit in milliseconds for the selected operation on the 896 × 512 panel. The game keeps its resolution and graphics settings.

- For paint, drag a box on **Compare** first to lock a region. Return to **Budget**. With a connected Studio thread and agent control, try “Fade to teal at the edges. Preserve the centre.” **Ask Studio** requests just the selected layer’s albedo expression. Expand the proposal to inspect the replacement.
- **Blur** filters the same lit panel. Try “Soften the paint with an eight pixel radius.” Only the integer radius can change. After applying 8 px, **Try 4 px** halves the radius locally. That takes each pass from 17 samples per pixel to nine. The crease and the edge of the highlight become sharper. The smallest supported radius is one pixel.
- Compare **Front**, **Tilt** and **Relight**. The last two share an angle so you can isolate the change in lighting. Each view counts pixels that move by more than two display levels in any channel and reports the largest change. Blur only samples fully painted pixels. Both tabs protect trim. The box applies to paint edits in every view. Any change to protected material values or display bytes rejects the proposal.
- **Apply** accepts the proposal. Paint updates the mesh. Blur runs in the panel only and has its own shared local history. **Undo**, **Redo**, **Save** and **Reopen** act on the displayed document. **Discard** keeps the approved version. An unreadable local save stays intact while the editor works in a recovery copy. Reopening a save in the loaded editor works offline. A fresh installation needs the editor and bundled examples.

Cold build measures initial setup in each fresh preview with browser and driver caches retained. For paint it covers the GPU module and pipeline. For blur it includes the compiler, both pipelines and controls. Warm GPU time is the median of 16 front-view pairs after four warmup pairs, reversing order each round. Timestamps span one panel draw or both filter passes, excluding readback and display compositing. This does not measure gameplay frame time.

The proposed median must fit the budget. A creative edit can fit without saving time. The local half-radius option also has to win at least 12 pairs and reduce the median by at least 5%. If it misses, inspect the measured cost before changing the limit. A fallback adapter, missing timestamps or an invalid sample cannot verify a budget.

### Apple M1 Pro, WebKit, mobile and live model checks (#1672)

Verified on December 14, 2026 on an Apple M1 Pro (macOS, Metal-3 hardware WebGPU in Playwright Chromium and the system `WKWebView` WebKit host, `timestamp-query` present) using synthetic inputs only:

| Surface / check | Resolution / workload | Chromium cold / warm GPU | WebKit cold / warm GPU | Budget |
| --- | --- | --- | --- | --- |
| `shader-gpu-parity` (`body-coat` vs reference) | 2,097,152 evals/sample (16 pairs) | `3.11 ms` / `0.479 ms` (`1.003×`) | `155 ms` / `0.714 ms` (`0.991×`) | `<= 1.5×` |
| Studio paint budget (`896 × 512`) | Front + Tilt + Relight (16 pairs) | `101.5 / 24.0 ms` / `0.067 / 0.069 ms` | `23 / 21 ms` / `0.110 / 0.109 ms` | `0.50 ms` default |
| Studio two-pass blur (`8 → 4 px`, `896 × 512`) | Two compute passes (16 pairs) | `2.60 / 0.59 ms` / `0.308 → 0.171 ms` (`16/16`) | `3 / 1 ms` (first uncached `1,217 ms`) / `0.307 → 0.216 ms` (`15/16`) | `0.50 ms`, `>= 12/16`, `<= 0.95×` |
| `road-runoff` (`engine/page/road-runoff.ts`) | `96 × 96` (48 m window) | `9.29 ms` / `0.039 ms` (`0.027 ms` 1st dispatch) | `547 ms` / `0.072 ms` (`0.073 ms` 1st dispatch) | `<= 0.45 ms` |

- **Pixel and float parity:** Chromium and WebKit matched identically on `body-coat` (`maxAbsDiff <= 5.96e-8`, `0` unmasked drift), all five WGSL grammar/namespace probes, `road-runoff` (paint wear, covered dry pavement, parked canopy, moving window seam `0`, downhill flow, sun drying), and Studio Compare/Budget/Blur pixel counts (`133,207` paint changed / `64,342` locked intact; `28,058` blur changed / `58,600` locked intact).
- **Mobile and missing timestamps:** Tested at `390 × 844` (Chromium mobile emulation with real touch, DPR 3) and `440 × 755` (WebKit phone viewport, DPR 3). All six Shader Studio tabs fit with zero horizontal overflow, `pointercancel` clears any partial drag rectangle without locking or throwing, and masking `timestamp-query` disables `Apply` in Budget/Blur (`Warm GPU unavailable`) while labelling Compare timings as `wall`.
- **Live model runs (separate from mocked checks):** Three synthetic Shader Studio requests (`wet_surface` creation, `body_coat` two-candidate Compare with centre lock, `blur` integer radius `2 → 6`) were run against already-authorized `claude-sonnet-5-5` (`low`) and `gpt-6.3-astra` (`low`) sessions with no tools or private data, then checked through the authenticated MCP `shaderRequests` bridge and real Chromium + WebKit WebGPU readbacks. Both models passed creation (`0` protected drift), blur radius (`16,888` pixels changed, `0` protected drift), and Front-pose Compare lock; multi-pose `inspectBudget` caught Astra's tilted-pose drift on locked pixels identically on Chromium and WebKit because the prompt only carried the front-view `ndotv` hint.
- **Not yet measured here:** Steam Deck hardware wet-road and Shader Studio GPU timing remain open.

## Ask a Studio agent for a shader

A trusted local Studio host can offer one selected material to an existing conversation with the `voxelwright-game` MCP tools. The host and the agent must use the same Bridge. Start with its `createStudioBridge` return value, the selected session's `control`, a material library and a checked standalone surface template such as `loadExampleShader('wetSurface')`.

```js
const selection = {
  control, asset: 'rain-stone',
  guard: '(wet_mask > 0.05 && marking_mask < 0.5)',
}
const turn = bridge.shaders.request({
  ...selection, library, template,
  brief: 'Darken wet stone and add violet grazing highlights in a separate reflection layer.',
})
// Send only the request handle to the chosen Studio conversation.
try {
  await bridge.t3.get(environmentId).dispatchMessage({ threadId, text: turn.prompt })
} catch (error) {
  turn.cancel()
  throw error
}
const proposal = await turn.result
```

The connected agent calls `game_shader_inspect` with the request ID. It receives the brief, surface contract, selected source, locks, target and attempt number. It returns text through `game_shader_propose` with that ID, `attempt` and `answer`. Creation takes a complete program without helper functions. The host fixes the name, input and output order, texture declarations and local resource paths. For textured templates pass the host's `resources` mapping with the request. The agent sees texture names and types only. A supplied guard must match every layer exactly and stays locked on the new document.

Review `proposal.attempts` in order. Each contains the answer and elapsed time since the request began. Compiler locations refer to the submitted program for creation and to the selected source for edits. The agent may repair once within the same deadline. A successful proposal includes the resulting source and a diff with a one-based line, removed lines and added lines.

Only after reviewing a `proposed` result, call `const document = turn.approve()`. This creates or updates the in-memory document. Save separately with `await document.save(document.revision)`. For the follow-up, send the next prompt through the same conversation.

```js
const next = bridge.shaders.request({
  ...selection, document, revision: document.revision,
  target: { kind: 'expression', layer: 'reflection', name: 'albedo' },
  brief: 'Halve the peak of the wet highlights. Keep the width and colour.',
})
```

A revision takes just the replacement text. A new request on that lease supersedes the previous one. Call `turn.cancel()` on deselection or rejection. Human takeover, a revision change or expiry also invalidates approval. The default deadline including review is two minutes, configurable up to five with `timeoutMs`. Briefs are limited to 2,048 UTF-8 bytes. Shaders are limited to 8,192 bytes, 1,023 tokens, 64 levels of nesting, eight layers and 16 parameters.

Run `npm --prefix engine run check -- --only shader-studio` to replay the captured Astra conversation offline. The second answer changes one reflection weight from 0.44 to 0.22. The check verifies source, guarded pass-through outputs, save, reload and undo. Pixel comparisons belong to the fragment checks.

## Pass 2 deferred voxel surfaces

In `?brickmap=paged` mode (`#1767`), Pass 2 deferred surface shading consumes unpacked 32-bit `SurfaceAttr` inputs through [deferred.vxshader](https://github.com/voxelwright/voxelwright/blob/main/engine/shader/surface/deferred.vxshader) and its shared helper module [detail.vxshader](https://github.com/voxelwright/voxelwright/blob/main/engine/shader/surface/detail.vxshader). Guarded layers (`brick_masonry`, `stucco_plaster`, `stone_grain`, `wet_asphalt`, `glass_optics`, `weathering`, `recess_contrast`, `emissive_preserve`) scale one material source across `min` → `med` → `high` → `ultra` and constrained phone tiers using compiler-validated `packParams` uniform words (`48` bytes packed into `ShadeExtra`) with zero duplicate WGSL variants. Edit the `.vxshader` sources, then regenerate and verify from the repository root:

```sh
node engine/shader/surface/build.mjs
node engine/test/phase5-surfaces-gpu.mjs
```

## Asphalt and rain

The SF player includes [asphalt.vxshader](https://github.com/voxelwright/voxelwright/blob/main/engine/shader/road/asphalt.vxshader) in the normal road pass. It imports the grazing curve from the shared examples and the paint and glint functions from [relief.vxshader](https://github.com/voxelwright/voxelwright/blob/main/engine/shader/road/relief.vxshader). Edit those sources, then regenerate and check the linked material from the repository root.

```sh
node engine/shader/road/build.mjs
node games/voxels-world/test/road-runoff.mjs
```

The renderer wraps the integer road cell before adding its local fraction, so moving the camera anchor keeps the same stones under the paint. The wetness input is the film remaining on the exposed surface. Current rainfall controls impacts separately. The material darkens bare binder and changes its roughness before lighting. The reflection pass uses the same film and pool edges without applying absorption a second time. Paint retains its own gloss. Cuts through the asphalt expose gravel that takes up water even where there are no road marks. See [asphalt and wet roads](/visual-shaders-compute) for the moving water grid.

## Rain on two surfaces

The [rain material](https://github.com/voxelwright/voxelwright/blob/main/kits/weather/rain.vxshader) combines rain, surface retention and view angle. An inlaid marking or a dry pore keeps both original channels. The kit opens the published document, checks the surface inputs and packs the selected instance once. The shared grazing curve is already in the document. No Studio connection or model is needed.

From the repository root, republish after changing the source or shared curve. Each publication gets a new revision.

```sh
node kits/weather/publish.mjs > kits/weather/rain.json
SHADER_FRAMES=/tmp/rain node scripts/shader-weather.mjs
```

Run `npm run dev` and open `/games/sandbox/?rain=1` on the local server with WebGPU. Drive across the courtyard. A sixteen-second shower wets and dries the clay under a moving light. The camera follows the car. The porous instance uses a rougher film than the road. Without the switch the original fixed Canvas 2D view stays in use.

For a local SF build, supply the trusted game binding at build time. This requires the staged city data and a built engine core.

```sh
node --input-type=module -e "import {roadMaterial} from './games/voxels-world/src/road-material.ts'; console.log(roadMaterial)" > /tmp/road.wgsl
node engine/sf/build.mjs --fast --out /tmp/rain-city --road-material /tmp/road.wgsl
SHADER_FRAMES=/tmp/rain npm run test:road-material -- /tmp/rain-city
```

On the static realm, open `/sf/index.html?roadMaterial=1&rain=1&fast_shade=0`. Change the rain and hour in World & Sky. The dense instance reads rain exposure, the world’s puddle pattern, wheel tracks, surface finishes and angle before lighting. Bare asphalt takes the stronger of the existing wet treatment and the authored absorption, both evaluated against the dry binder. The existing renderer still controls roughness and reflections. Wheel grip is unchanged. The courtyard uses both colour and roughness. Fast shading skips the asphalt detail pass. Without the build input or the URL switch the shader omits the additional film.
