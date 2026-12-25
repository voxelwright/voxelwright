---
name: shader-language
description: "Bespoke .vxshader language, deterministic WGSL compiler, host struct packing, and GPU parity. Load before editing engine/shader/ or .vxshader."
---

# Voxelwright shader language

Zero-dependency strict TypeScript compiler under `engine/shader/`, executed directly by Node's native TS stripper (`Node >= 24`) and checked by `engine/tsconfig.json` (`strict`, `erasableSyntaxOnly`, `verbatimModuleSyntax`). Primary references: the WGSL specification (struct alignment §13.3.1, reserved words §15.2), `engine/page/husk-materials.ts`, `raw-webgpu`, and `code-craft`.

## Compiler modules (one owner per stage)

- `engine/shader/types.ts` — `Span`, `Diagnostic`, `ShaderType`, AST, `ShaderIr`, `ShaderGraph`, `StructLayout`, `CompileResult`.
- `engine/shader/lexer.ts` — deterministic tokenizer with exact line/col/offset spans; explicitly rejects `@group`/`@binding` (`E004`) and WGSL numeric suffixes like `1.0f` (`E003`).
- `engine/shader/parser.ts` — recursive-descent parser for `shader`, `input`, `param`, `output`, `fn`, `layer ... [when ...]`, `when`, `let`, output assignment, `if ... then ... else ...`; rejects raw WGSL top-level declarations (`struct`, `var`, `override`, `E109`) and hints on raw WGSL types (`f32`, `vec3f`, `E103`).
- `engine/shader/check.ts` — static type & semantic domain checker, definite-initialization checker, WGSL std140/storage layout planner (`computeStructLayout`), and dataflow graph builder (`toGraph`).
- `engine/shader/emit-wgsl.ts` — deterministic single-exit WGSL emitter (`emitWgsl`), compute benchmark/parity wrapper (`emitComputeHarness`), and layout-driven CPU buffer packers (`packParams`, `packInputs`, `unpackOutputs`).
- `engine/shader/compile.ts` — one compilation path for all views. `engine/shader/edit.ts` exposes `openShaderEditor(source, protectedTargets)`: capture `editor.current` at selection time as the base for `apply({ base, target, replacement })` or `undo(base)`. Target a param default, named layer, guard, or unique layer expression; preserve comment order and report failed edits against unchanged source.
- `engine/shader/index.ts` — public API (`compileShader`, `formatDiagnostic`, packing & emission exports).
- `engine/shader/examples/` — `body-coat.vxshader` (automotive paint tint + metallic flop), `wet-surface.vxshader` (non-car wet darkening + sheen preserving markings), `printed-tile.vxshader` (sampled ink and stencil), `blur.vxshader`/`blur.json`, `curves.vxshader`, and `regressions.ts` (`NEGATIVE_CASES` replay corpus).
- `engine/shader/material.ts` — `materialLibrary(storage, assets)` stores a versioned seed, scoped edits, and history cursor per material. Replay checks protected targets through `openShaderEditor` and controls through `packParams`. Verify with `npm --prefix engine run check -- --only shader-material`.

## Offline function imports (`#1542`)

- Use `shaderBundle(files).compile(entry, stage)` for named imports. Keep the bundle and update its map of canonical paths to source strings between builds; never resolve shader-supplied paths on disk or via network. `engine/shader/bundle.ts` follows calls from layers and checks visibility per file before combining helpers.
- Inspect `dependencies`, function node spans, and edge `callSite` spans on that build; pass the map to `formatDiagnostic`. Use the checked `standalone` snapshot (with its own single-file offsets) to seed the editor, Studio, and saved material.
- Verify with `node --test --test-name-pattern=bundle engine/test/shader-compiler.mjs` (test stage changes, deletions, transitive edits, and graph locations separately from WGSL equality).

## Load-bearing language & WGSL rules

1. **Zero-cost semantic types:**
   - `color` (`.r`, `.g`, `.b`) and `vec3` (`.x`, `.y`, `.z`) both lower to `vec3f` and cannot mix without explicit conversion (`E211`).
   - `unit` lowers to `f32`, assigns to `float`, and is required by `mix(..., weight)` and `invert(u)` (`E210`). `saturate`, `smoothstep`, `step`, `unit * unit`, and `pow(unit, positive)` produce `unit`.
   - `smoothstep(lo, hi, x)` rejects constant `lo >= hi` (`E209`) because WGSL `smoothstep` is undefined when `edge0 >= edge1`.
   - `if cond then a else b` lowers to WGSL `select(b, a, cond)`, preventing the reversed-argument `select` footgun (`E219`).
2. **Cache-stable, single-exit WGSL:**
   - Masked writes implicitly read the incoming channel; track path assignments so total overwrites cut this edge and later local reads do not revive it.
   - Never embed volatile source line numbers inside emitted WGSL comments; keep `Span`s on `ShaderIr` and `ShaderGraph` so comment edits produce byte-identical WGSL.
   - Keep generated `fn` helpers and `<name>_eval` single-exit (one trailing `return`) to avoid WebKit Metal AGX multi-exit compile cliffs (`raw-webgpu`).
   - Disjoint emitter prefixes (`l_`, `a_`, `fn_`, `out_`), `_v` suffixing on WGSL reserved words, and rejecting leading `__` (`E006`) prevent shadowing WGSL builtins, types, or harness globals.
   - Parenthesize mixed `&&`/`||`, chained relational/equality ops, and nested unary ops (`-(-x)`), and reduce vector/color `==`/`!=` with `all(...)`/`any(...)`.
3. **One owner of GPU struct layouts:**
   - `computeStructLayout` follows WGSL spec §13.3.1 (`offset = roundUp(align, prevEnd)`, `structSize = roundUp(maxAlign, end)`), encoding `bool` as `u32` (4 bytes). `packParams` enforces `unit` `[0, 1]` and declared `in min..max` bounds at the host boundary and pads uniforms to 16-byte multiples; `packInputs`/`unpackOutputs` use `layout.byteSize`.

## Parity, fragment, textures, effects & world materials

- **Compiler & compute parity:**
  - `npm --prefix engine run check -- --only shader-compiler` runs compiler unit tests, negative/domain regressions, grammar probes, graph dependencies, and revision edits.
  - `node engine/test/shader-gpu-parity.mjs` runs real WebGPU compute parity (`body-coat.vxshader` vs `HUSK_PBR_WGSL` across parameter profiles and mask boundaries, max error `<= 1` float32 ULP, zero unmasked drift), broken controls, scoped edits, and paired timing via the GPU turn queue (`engine/test/kit.mjs`). Always report cold pipeline compilation separately from warm paired execution.
- **Fragment parity & textures (`#1534`, `#1537`):**
  - `engine/shader/fragment.ts` adapts the example contracts (`huskApplyPaintTint`/`huskMetallicFlop` oracle; at `0.5` tint is absent and markings keep original colour/roughness); `engine/shader/offscreen.ts` reads back linear RGBA, half-float masks/angles, and sRGB bytes.
  - Declare `texture ink: color linear` (hardware-decoded sRGB) or `texture stencil: unit nearest` (linear mask); bind via `await bindTextures(device, ir.textures, { ink, stencil })` (`engine/shader/textures.ts`), keeping untextured paths free of texture groups.
  - Only fragment layers can sample: `sample(map, uv)` before varying guards and `sample_level(map, uv, level)` inside (including short-circuit operands and conditional expressions, since WGSL `select` evaluates both arms).
  - Verify with `SHADER_FRAMES=/tmp/shader-frames node engine/test/shader-fragment.mjs` (inspect untreated, generated, and reference frames; double-decode control must fail).
- **Two-pass image preview (`#1543`):** Use `compileEffect(files, definition)` and `createEffectPreview(device)` (`engine/shader/effect.ts`; see `examples/blur.json` and `blur.vxshader`). Preserve named intermediate edges, keep full-image imports distinct, and verify with `SHADER_FRAMES=/tmp/blur node engine/test/shader-effect.mjs` and `node games/voxels-world/test/render-graph.mjs`.
- **World materials (`#1544`):** Publish linked documents from `kits/weather/publish.mjs` (see `guide/shader-language.md#rain-on-two-surfaces`), keeping game uniforms/mask selection in the games and protecting partial paint coverage. Verify with `node scripts/shader-weather.mjs`.
- **Studio proposals, selection & budgets (`#1539`, `#1547`):**
  - Use `bridge.shaders.request` with the selected session control and either a checked template or an exact document revision and target; only the host approves and saves. Connected agents receive `game_shader_inspect` and `game_shader_propose`.
  - For one-line offline proposals, use `shaderSelection(input)` (`engine/shader/selection.ts`) and `candidate(currentSource, answer)` (keep original source for retry; verify with `npm --prefix engine run check -- --only shader-authoring` and `node engine/test/shader-trials.mjs`).
  - `engine/shader/budget.ts` (`budgetVerdict`, `pairedCost`) and Studio proposal replays are covered by `npm --prefix engine run check -- --only shader-studio`. Keep both compared variants on the same device and report the GPU model separately from host labels.

## Known limits & refresh triggers

- **Still outside the fixture:** general-purpose stage IO, full Studio graph drag-wiring UI, and live sculpted-car preview (`engine/page/sculpted-view.ts` follow-up).
- **Refresh when:** adding general-purpose stage IO, live sculpted-car preview integration, or Studio graph drag-wiring.
