---
name: shader-language
description: "Voxelwright's bespoke textual shader language and deterministic WGSL compiler in engine/shader/ (#1527): semantic types (color vs vec3, unit 0..1), bounded params, guarded layers, single-exit WGSL codegen, host struct packing, regression corpus, and offscreen WebGPU parity/timing. Load before editing engine/shader/, authoring .vxshader examples, adding shader language diagnostics, or running shader-gpu-parity."
---

# Voxelwright shader language

Version 1, 2026-12-13 (#1527, vision #1525). Zero-dependency strict TypeScript compiler under `engine/shader/`, executed directly by Node's native TS stripper (`Node >= 24`, verified on Node 26.13.1) and checked by `engine/tsconfig.json` (`strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`). Primary references: the WGSL specification (struct alignment §13.3.1, reserved words §15.2), `engine/page/husk-materials.ts`, and `raw-webgpu` / `code-craft`.

## Compiler modules (one owner per stage)

- `engine/shader/types.ts` — `Span`, `Diagnostic`, `ShaderType`, AST, `ShaderIr`, `ShaderGraph`, `StructLayout`, `CompileResult`.
- `engine/shader/lexer.ts` — deterministic tokenizer with exact line/col/offset spans; explicitly rejects `@group`/`@binding` (`E004`) and WGSL numeric suffixes like `1.0f` (`E003`).
- `engine/shader/parser.ts` — recursive-descent parser for `shader`, `input`, `param`, `output`, `fn`, `layer ... [when ...]`, `when`, `let`, output assignment, `if ... then ... else ...`; rejects raw WGSL top-level declarations (`struct`, `var`, `override`, `E109`) and gives hints on raw WGSL types (`f32`, `vec3f`, `E103`).
- `engine/shader/check.ts` — static type & semantic domain checker, definite-initialization checker, WGSL std140/storage layout planner (`computeStructLayout`), and dataflow graph builder (`toGraph`).
- `engine/shader/emit-wgsl.ts` — deterministic single-exit WGSL emitter (`emitWgsl`), compute benchmark/parity wrapper (`emitComputeHarness`), and layout-driven CPU buffer packers (`packParams`, `packInputs`, `unpackOutputs`).
- `engine/shader/compile.ts` — one compilation path for all views. `engine/shader/edit.ts` exposes `openShaderEditor(source, protectedTargets)`. Capture `editor.current` at selection time as the base for `apply({ base, target, replacement })` or `undo(base)`. Target a param default, named layer, guard or unique layer expression. Keep embedded comments in order and report failed edits against the unchanged source. See the shader language guide for examples.
- `engine/shader/index.ts` — public API (`compileShader`, `formatDiagnostic`, packing & emission exports).
- `engine/shader/examples/` — `body-coat.vxshader` (automotive paint tint + metallic flop), `wet-surface.vxshader` (non-car wet darkening + sheen preserving markings), `printed-tile.vxshader` (sampled ink and stencil), and `regressions.ts` (`NEGATIVE_CASES` replay corpus).
- `engine/shader/material.ts` — `materialLibrary(storage, assets)` stores a versioned seed, scoped edits and history cursor per material. Replay checks protected targets through `openShaderEditor` and controls through `packParams`. Run `npm --prefix engine run check -- --only shader-material` for offline reload, competing writers and interrupted saves.

## Offline function imports (#1542)

- Use `shaderBundle(files).compile(entry, stage)` for named imports. Keep the bundle and update its map of canonical paths to source strings between builds. Never resolve shader-supplied paths on disk or via network. The linker in `engine/shader/bundle.ts` follows calls from layers and checks visibility separately in each file before combining helpers.
- Inspect `dependencies`, function node spans and edge `callSite` spans on that build. Pass the map to `formatDiagnostic`. Use the checked `standalone` snapshot to seed the editor, Studio and saved material. A snapshot has its own single-file offsets.
- Run `node --test --test-name-pattern=bundle engine/test/shader-compiler.mjs`. The paint and wet stone examples share `curves.vxshader`. Narrowing the response changes one generated line in each and reuses the printed tile. Test stage changes, deletions, transitive edits and graph locations separately from WGSL equality.

## Load-bearing language & WGSL rules

1. **Semantic types cost zero at runtime and catch real shader bugs at compile time:**
   - `color` and `vec3` both lower to `vec3f`, but cannot be mixed or combined without explicit conversion (`E211`). `color` exposes `.r`, `.g`, `.b`; `vec3` exposes `.x`, `.y`, `.z`.
   - `unit` lowers to `f32`, is assignable to `float`, and is required by `mix(..., weight)` and `invert(u)` (`E210`). `saturate`, `smoothstep`, `step`, `unit * unit`, and `pow(unit, positive)` produce `unit`.
   - `smoothstep(lo, hi, x)` rejects constant `lo >= hi` (`E209`) because WGSL `smoothstep` is undefined when `edge0 >= edge1`.
   - `if cond then a else b` lowers to WGSL `select(b, a, cond)`, eliminating the reversed-argument `select` footgun (`E219` redirects authors who write `select(...)`).
2. **Cache-stable, single-exit WGSL:**
   - A masked write implicitly reads the incoming channel. Track assignments along each path so a total overwrite cuts this edge and later local reads do not revive it.
   - Never embed volatile source line numbers inside emitted WGSL comments; keep `Span`s on `ShaderIr` and `ShaderGraph` so comment edits produce byte-identical WGSL.
   - Keep generated `fn` helpers and `<name>_eval` single-exit (one trailing `return`) to avoid WebKit Metal AGX multi-exit compile cliffs (`raw-webgpu`).
   - Disjoint emitter prefixes (`l_` locals, `a_` fn params, `fn_` helper functions, `out_` output vars) plus `_v` suffixing on struct fields colliding with WGSL reserved words and rejecting leading `__` (`E006`) prevent shadowing WGSL builtins (`dot`, `clamp`, `select`), types (`f32`, `vec3f`), or harness globals (`main`, `u_params`).
   - Parenthesize mixed `&&`/`||`, chained relational/equality ops, and nested unary ops (`-(-x)`), and reduce vector/color `==`/`!=` with `all(...)`/`any(...)` so every type-checked shader emits grammar-valid WGSL.
3. **One owner of GPU struct layouts:**
   - `computeStructLayout` follows WGSL spec §13.3.1 (`offset = roundUp(align, prevEnd)`, `structSize = roundUp(maxAlign, end)`), encoding `bool` as `u32` (`4` bytes). `packParams` enforces `unit` `[0, 1]` and declared `in min..max` range bounds at the host boundary and pads uniform buffers to a 16-byte multiple; `packInputs`/`unpackOutputs` use the exact storage array stride `layout.byteSize`.

## Verified probes & measurements (Steam Deck, 2026-12-13)

- **Checks:**
  - Pure Node compiler + 21 negative/domain regressions + grammar probes + graph dependencies and revision edits: `npm --prefix engine run check -- --only shader-compiler` (59/59 passing, ~0.1 s).
  - Real WebGPU parity + broken control + scoped edit + non-default flop params + 5 WGSL grammar/namespace probes + paired timing: `node engine/test/shader-gpu-parity.mjs` (24/24 passing; acquires GPU turn lease via `engine/test/kit.mjs`).
- **Hardware measured:** AMD Phoenix1 (`vendor=amd`, `architecture=rdna-3`, `fallback=false`, `timestampQuery=true`, Playwright Chromium 1.65 Vulkan).
- **Parity:** `body-coat.vxshader` vs verbatim `HUSK_PBR_WGSL` (`huskApplyPaintTint` + `huskMetallicFlop`) across 5 parameter profiles × 1,152 surface combinations (5,760 GPU evaluations covering mask boundaries `0.499/0.5/0.501/0.575/0.65`, oblique angles, dark/light albedos, `refLum` fallback): max abs error `1.192e-7` (1 float32 ULP), unmasked (`paint_mask < 0.5`) drift `0`.
- **Cold compile (separate from warm):** TS compiler `~3.4 ms`; WebGPU shader module + compute pipeline `~4.2 ms` (generated) vs `~3.8 ms` (reference).
- **Warm execution (16 alternating AB/BA paired rounds × 2,097,152 pixel evals/sample, 4 warmup):** GPU timestamp median `1.725 ms` (generated) vs `1.724 ms` (reference), ratio `1.001x` (paced wall median `2.287 ms` vs `2.283 ms`, `1.002x`). Note: this compute kernel is memory-bandwidth-bound, so `~1.00x` confirms generated WGSL adds no measurable overhead over hand-written WGSL on this workload rather than isolating ALU throughput.

## Fragment parity (#1534)

- `SHADER_FRAMES=/tmp/shader-frames node engine/test/shader-fragment.mjs` runs the offscreen raster fixture through the GPU turn queue. Inspect the matched untreated, generated and independent reference frames for each pose. The broken control drops only the metallic mask multiplier.
- `engine/shader/fragment.ts` adapts the three example contracts. Keep `huskApplyPaintTint` and `huskMetallicFlop` as the paint oracle. At exactly 0.5 tint must be absent, while the metallic response can darken grazing pixels. Markings at 0.5 retain their original colour and roughness.
- `engine/shader/offscreen.ts` reads back linear RGBA (roughness in A), half-float masks and angles, and sRGB bytes. Check protected linear values exactly. Measure the first pipeline creation separately from paired warm passes. Timestamp queries cover the whole pass, including lighting and attachments.

## Sampled fragment materials (#1537)

- Declare `texture ink: color linear` for hardware-decoded sRGB or `texture stencil: unit nearest` for a linear mask. The filter applies to magnification, minification and mips. The example uses both. Read the declaration from `ir.textures` or the graph node's `texture` field. Use `await bindTextures(device, ir.textures, { ink, stencil })` from `engine/shader/textures.ts` and pass the result as the third argument to fixture compilation. Keep untextured paths free of texture groups.
- Only fragment layers can sample. Use `sample(map, uv)` before a varying guard and `sample_level(map, uv, level)` inside. Check short-circuit operands as well as nested guards. The WGSL `select` behind conditional expressions evaluates both arms.
- Run `node engine/test/shader-fragment.mjs` for the 2 × 2 clamp, filter, mip and mask comparisons. Its analytic reference interpolates decoded texels without a sampler. The double-decode control must fail. Compare whole-pass timestamps separately from pipeline compilation.

## Live mesh preview (#1538)

- On a local Workbench mesh car use `engine.workbench.previewMaterial({ material: coat.current, revision: coat.revision, instance: 'left' })`. The adapter in `engine/page/workbench-material.ts` uses the existing overlay, reflection and auxiliary paths. Mesh and world occupy groups 0 and 1. The runtime in `engine/shader/preview.ts` binds packed controls at 2 and relocates sampled pairs to 3 in both emission and binding. Keep the assets dictionary immutable and replace it to change a texture.
- Run `SHADER_FRAMES=/tmp/shader-preview node engine/test/shader-preview.mjs`. Inspect the matched pair and broken control, check the sweep against actual device allocations, and verify a replacement device shows the last accepted paint. Preserve draft diagnostics on authored spans and keep every variant behind one successful swap.

## Studio proposals (#1539)

- Use `bridge.shaders.request` with the selected session control and a checked template or an exact document revision and target. See [the host example](../../../guide/shader-language.md#ask-a-studio-agent-for-a-shader). Only the host can approve and save. The connected agent gets `game_shader_inspect` and `game_shader_propose`. Send raw source or a replacement, and repair once only if offered.
- Run `npm --prefix engine run check -- --only shader-studio` for captured Astra answers and failure controls. Report live trials separately from replay. Keep the first answer and distinguish source guards from measured pixel drift.

## Known limits & refresh triggers

- **Still outside the fixture:** general-purpose stage IO, full Studio graph drag-wiring UI, and Steam Deck wet-road timing (Apple M1 Pro Chromium + WebKit Metal-3 and mobile `390 × 844` / `440 × 755` viewports were verified in #1672).
- **Apple M1 Pro Chromium + WebKit Metal-3 (2026-12-14, #1672):** `shader-gpu-parity.mjs` and `shader-editor.mjs` now also exercise the macOS `WKWebView` host automatically when `webkit.mjs` `available() === null` (skipping cleanly off macOS), plus mobile `390 × 844` layout fit, `selectRegion` `pointercancel` / uncaptured-pointer recovery, and interactive untimed-device Budget/Compare UI behavior. True cold WebKit Metal compile (with literal perturbation) measured `155 ms` (`body-coat` compute), `1,217 ms` (uncached 2-pass blur), and `547 ms` (`road-runoff`, confirming why `road-runoff` stays `warmPhase: 'lazy'`); warm WebKit GPU medians were `0.514–0.714 ms` (`0.991–1.014×` vs reference), `0.211–0.216 ms` (`4 px` blur, `15–16/16` wins vs `8 px`), and `0.069–0.095 ms` (`road-runoff`, inside the `0.45 ms` budget).
- **Refresh when:** adding texture/sampler types, fragment stage emission, live renderer integration, or measuring Steam Deck / new hardware or model edit benchmarks.

## Workbench editor (#1540)

- The local Workbench loads `engine/page/workbench-shader.ts` on demand. Keep compiler imports out of the release Studio module host. Use `doc.program` for graph and source spans. Instance drafts reuse the checked program. Pass one gesture symbol per slider drag so each accepted value is savable and one undo rolls back the whole drag. Preview `draft.after` with `draft.revision` before applying a change or `historyDraft`.
- Run `SHADER_FRAMES=/tmp/coat node engine/test/shader-editor.mjs` for the actual IDE Lab drawer. Keep temporal jitter off for pixel equality. The opaque body inspector replays the main mesh slot on demand before lighting. It does not sample the final composite.

## Compare and refine (#1541)

- In the editor, bind a comparison to the current document, layer, Studio session and selected conversation. Request two expressions together via the authenticated Bridge. For a comparison only, return both `answer` and `alternative` plus a short `explanation`. The browser validates both against its own document and checks the fixed panel before offering Apply.
- Run `SHADER_FRAMES=/tmp/coat node engine/test/shader-editor.mjs` for matched candidates, the lock-breaking control, ten edits, resource counts and offline restore. The fixture replays two Astra answers with a synthetic gradient. It substitutes thread dispatch. For a live trial use an existing connected conversation and deliberately selected synthetic data. Report build time and warm draws separately.

## Two-pass image preview (#1543)

- Use `compileEffect(files, definition)` and `createEffectPreview(device)` in `engine/shader/effect.ts`. See `engine/shader/examples/blur.json` and `engine/shader/examples/blur.vxshader`. Preserve the named intermediate edge and let the graph order the passes. Keep full-image imports distinct and use default views. Reapply after an edit, schedule each frame and use the returned handle for bypass.
- Run `SHADER_FRAMES=/tmp/blur node engine/test/shader-effect.mjs` and `node games/voxels-world/test/render-graph.mjs`. Inspect both radii against the square convolution and the horizontal-only control. Check GPU rejection and retry, idle commands, dispatch counts and transient bytes. Compare first pipeline creation separately from paired timestamps. Changes to the shared pipeline cache also need `npm --prefix engine run check -- --only shader-preview`.

## World materials (#1544)

- Follow the [rain example](../../../guide/shader-language.md#rain-on-two-surfaces). Publish the linked document from `kits/weather/publish.mjs` and keep game uniforms and mask selection in the games. Use the same instance controls for every tile. Reuse the rebased puddle phases and protect even partial paint coverage.
- Run `node scripts/shader-weather.mjs` and the packaged road test. Compare wet and dry poses with matching light. Measure pipeline setup separately from repeated draws.

For matched editing trials run `node engine/test/shader-trials.mjs`. Preserve v1 inputs and full answers, including whitespace. Compare each replay with the handwritten oracle and untreated pixels. See the shader language guide for the reserved trial protocol and timing limits.

For a one-line offline proposal use `shaderSelection(input)` from `engine/shader/selection.ts`. Give the author only `prompt` and call `candidate(currentSource, answer)` with literal replacement text. Keep the original source for a retry. This works before parsing and cannot enforce Studio locks. Compare raw captures in `replacements.json` against the unchanged v1 scorer. Run `npm --prefix engine run check -- --only shader-authoring` and `node engine/test/shader-trials.mjs`. The relative WGSL edit dropped the amount multiplier and only failed at half strength. Keep both readbacks.

## Studio GPU budgets (#1547)

- Follow [Set a GPU budget](../../../guide/shader-language.md#set-a-gpu-budget). Keep both variants on the same device and panel. Use `inspectBudget` for the three poses and `pairedCost` for the front-view timestamps. Never substitute wall time for missing GPU readings. The blur preview decodes sRGB at load, filters colour and paint coverage together in linear space and keeps the original display bytes on trim. A selection box belongs to the paint document only.
- Run `npm --prefix engine run check -- --only shader-studio` and `SHADER_FRAMES=/tmp/budget node engine/test/shader-editor.mjs`. Inspect the approved and proposed paint and blur frames at full size, including tilt and relight. The editor check substitutes thread dispatch with synthetic answers. Verify the negative budget, offline readbacks and a real adapter. Report the hardware model separately from the host label.
