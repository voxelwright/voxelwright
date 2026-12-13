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
Built-in primitives: `saturate`, `invert`, `clamp`, `smoothstep`, `step`, `mix`, `min`, `max`, `abs`, `floor`, `fract`, `sqrt`, `pow`, `dot`, `length`, `normalize`, `luminance`, `color`, `srgb`, `vec2`, `vec3`, `vec4`.

## Examples

Two domain-independent example shaders live in `engine/shader/examples/`:

1. **`body-coat.vxshader`** — expresses masked body paint tinting (`paint_tint`) and view-angle metallic colour flop (`view_flop`), matching `huskApplyPaintTint` and `huskMetallicFlop` in `engine/page/husk-materials.ts`.
2. **`wet-surface.vxshader`** — expresses wet porous surface darkening (`wet_absorption`) and grazing sky sheen (`wet_sheen`) while strictly preserving dry areas and painted markings, using pure helper functions (`wet_coverage`, `grazing_curve`) and multi-channel outputs (`albedo`, `roughness`).

## Authoring, running, and reviewing one change

1. **Edit a single `param` or `layer`** in a `.vxshader` file (for example, adjusting `grazing_color` inside `layer view_flop` in `engine/shader/examples/body-coat.vxshader`).
2. **Compile and check types/diagnostics offline:**
   ```bash
   npm --prefix engine run check -- --only shader-compiler
   npm --prefix engine run typecheck
   ```
   A comment-only edit produces byte-identical WGSL; an edit inside one layer changes only that layer's block in the generated WGSL while updating source spans in the IR (`compileShader(source)`).
3. **Verify WebGPU output parity and paired warm cost:**
   ```bash
   node engine/test/shader-gpu-parity.mjs
   ```
   This compiles the shader offline, dispatches generated WGSL alongside the hand-written reference on the same WebGPU adapter and controlled input grid (mask boundaries, oblique angles, dark/light colours), checks actual readback pixels, confirms a deliberate broken control fails the check, verifies scoped edits leave unrelated pixels bit-identical, and compares warm execution time in alternating paired rounds separately from cold compile time.
4. **Capture mistakes as replayable regressions:** whenever a human or agent hits a recurring mistake or awkward edit, add a case to `NEGATIVE_CASES` in `engine/shader/examples/regressions.ts` with its expected diagnostic code and line so future compiler revisions are measured against real failures.
