---
title: Perf Lab
description: Command-line and MCP tools that say where frame time and memory go, whether shaders are sound and look right, what a change could gain, and whether it gained it.
---

Perf Lab (`engine/perf/`) is built for agents: each tool takes files or flags and prints a report, with `--json` for a program to read. Player-facing smoothness claims still come from `node engine/test/play-gate.mjs`.

## Workflow

1. **Rank** what is left with `ceilings`.
2. **Look closer** at the top item: `roofline` for the pass furthest from its budget, `isa` for a shader, `frame` for a GPU pass, `autopsy` for late frames, `timeline` for a stall that crosses threads, `mem` for memory, `tape` for the physics worker.
3. **Gate** a change before any GPU run. `sim-gate` checks the physics and the demolition code in about 15 seconds once built. `shader-lint` and `shader-audit` check the shaders. None of them needs a GPU.
4. **Look** at what a rendering change did to the picture with `look-dev` and `shader-qa`.
5. **Prove** the change with `ab`. A gain that `ab` does not ship is not a gain.

Frame times do not show everything a player feels. `damage` times a hit until it is on screen, `audio-track` finds sounds that moved or went missing, and `readiness` finds pipelines that compile or draws that are not ready during play. `mobile-telemetry` groups what players' phones reported.

## Command line

```sh
npm --prefix engine run -s perf -- <subcommand> [args...]   # -s keeps --json output clean
node engine/perf/cli.mjs <subcommand> --help
```

Relative paths (such as `--symbols engine/page/core.symbols.json`, `--dist`, or `--out`) are read from the folder you ran the command in (`INIT_CWD` is preserved under `npm --prefix engine run -s perf --`). Each subcommand runs one script in `engine/perf/`, with the same flags, and `--help` prints them. The examples below call that script directly.

| Subcommand | Script | Answers | Needs |
| --- | --- | --- | --- |
| `isa` | `shader-isa.mjs` | How many registers and how much local memory a shader takes, and where it spills | `naga`, a C++ compiler and Vulkan; no browser |
| `liveness` | `spirv-liveness.ts` | Where live scalar counts peak and which WGSL definitions contribute | `naga` and SPIRV-Tools, or saved disassembly |
| `frame` | `frame-lab.mjs` | What a GPU pass costs on one frozen frame, what a variant saves, and what is behind one pixel | built SF release and the GPU; a saved report for `inspect` |
| `autopsy` | `autopsy.mjs` | What ran before the late frames that does not run before smooth ones | a `play-gate.mjs --trace` run |
| `symbols` | `wasm-symbols.mjs` | Which Rust function a `wasm-function[N]` is | an unstripped build of the same core |
| `mem` | `mem-ledger.mjs` | Which allocations make the memory peak | the GPU for `run`; a saved timeline for `analyze` |
| `tape` | `tape.mjs` | Whether a core build returns the same results, and how fast | Node only; a built SF release to `record` |
| `ab` | `ab.mjs` | Whether the candidate build is better than the base | two builds, an idle GPU |
| `ceilings` | `ceilings.mjs` | What could be gained, largest first | reports from the tools above |
| `damage` | `damage-latency.mjs` | How long a rocket hit takes to show, and whether the physics backlog drains | built SF release and the GPU for `run`, one saved run for `analyze` or two or more for `compare` |
| `sim-lab` | `sim-lab.ts` | How fast the native core simulates a demolition, whether it recovers, and what opened its queues | Rust toolchain; no browser, wasm or GPU |
| `sim-gate` | `sim-gate.ts` | Whether the simulation still holds, before a GPU run | Rust toolchain; `engine/page/core.wasm` for one of its checks |
| `audio-track` | `audio-track.mjs` | Whether a change moved, added or dropped a sound | built SF release and the GPU for `record`; two saved tracks for `compare` |
| `readiness` | `readiness.mjs` | Whether weather or camera changes compile pipelines or meet cold draws | built SF release and the GPU for `run`; a saved report for `judge` |
| `timeline` | `timeline.ts` | Which thread or GPU pass a stall came from, on one shared clock | saved captures of one run |
| `gpu-counters` | `gpu-counters.ts` | What a CUDA kernel waits for. It does not read WebGPU passes | `ncu` for `run`; a saved CSV for `parse` |
| `look-dev` | `look-dev.ts` | Whether two builds look the same in seven fixed shots, and how they compare with photos | built SF release and the GPU for `capture`; saved PNGs for the rest |
| `shader-audit` | `shader-audit.ts` | How many shader variants there are, which are redundant or cold, and what they cost to compile | `naga` for `--bench-compile` |
| `mobile-telemetry` | `mobile-telemetry.ts` | Which device or commit loses memory, the tab or the GPU device | reports saved by `scripts/report-triage.ts` |
| `shader-lint` | `shader-lint.ts` | Whether the WGSL has layout, spill, NaN or complexity hazards | `naga` for `--validate` |
| `roofline` | `roofline.ts` | How far each pass is from memory bandwidth, its budget and the shader limits | saved reports from the tools above |
| `shader-qa` | `shader-qa.ts` | Whether materials conserve energy, exposure is sane, and the picture shimmers or shows seams | built SF release and the GPU for `run`; saved captures for `analyze` |

Build the SF release with `node engine/sf/build.ts --fast --out <dir>`. A linked worktree's shared `engine/dist-sf` may be older than your change: `engine/sf/build.ts` refuses to build into that link, and warns on stderr when `--fast` bundles a non-release `engine/page/core.wasm` (which `ab` refuses). These warn about it and still run, so read the warnings:

- `frame` warns when the linked `engine/dist-sf` lags `engine/sf/` or `engine/bay/` (only when neither `--dist` nor `ENGINE_SF_DIST` names a folder), and when `engine/page/core.wasm` lags `engine/core/`.
- `damage`, `audio-track` and `readiness` warn when the folder they use is a link built before the last commit to `engine/sf/` or `engine/bay/`.
- `play-gate.mjs --built` and `demolition-memory.mjs`, which `ab` runs, warn when the linked folder lags any source the city is built from.

## Output layout and serving mode

`<dir>`, `<file>` and `<stem>` stand for the path you give. Every subcommand except `symbols` also takes `--json`, which prints to stdout, so `--json > file.json` works where the table says stdout only.

| Subcommand | Output flag | Writes | Code it measures |
| --- | --- | --- | --- |
| `isa` | `--out <file>` | `<file>`, the `--json` payload | Offline: this checkout's shaders, or the file you name. `--from-frame`: the capture's own source, or this checkout's when it has none |
| `liveness` | `--out <file>` | The printed table or the JSON with `--json` | Offline from an engine pass, WGSL or saved SPIR-V disassembly |
| `frame` | `pixel`, `stats` and `heatmap --out <file>`; `bench --diff-png <file>` | `pixel` and `stats`: the JSON in `<file>`; `heatmap` and `--diff-png`: the picture in `<file>`; the other actions print to stdout only | Live overlay. `bench --cand-overlay` and `--cand-dist`: static base, `--dist` as built. Offline for `inspect` |
| `autopsy` | none | stdout only | Offline: a saved trace (`--dist <dir>` adds minified JS bundle snippets, `--inclusive` and `--drill` the whole run's cost, `--onsets` each late-frame onset) |
| `symbols` | `extract --out <file>` | `<file>` | Offline: wasm files |
| `mem` | `run --out <dir>` | `<dir>/report.json`, `<dir>/report.txt`, `<dir>/timeline.json` | Live overlay; static with `--built`, or when `engine/page/core.wasm` is missing |
| `tape` | `record --out <stem>` | `<stem>.vwtape.json`, `<stem>.vwtape.bin`; the other actions print to stdout only | Live overlay for `record`; offline for the rest |
| `ab` | `run --out <dir>`, `judge --out <dir>` | `<dir>/scoreboard.json`, `<dir>/scoreboard.md`; `run` adds `<dir>/matched.json` and a capture per run, such as `<dir>/01-base.json` | Static: `--base` and `--cand` as built, or a URL |
| `ceilings` | `scan --out <dir>`, `fuse --out <dir>` | `<dir>/ceilings.json`, `<dir>/ceilings.md`; `scan` adds a raw report per tool it ran: `<dir>/raw-isa.json`, `<dir>/raw-frame-vis.json`, `<dir>/raw-frame-shade.json`, `<dir>/raw-autopsy.json`, `<dir>/raw-mem.json`, `<dir>/raw-tape.json` | Offline for `fuse`; `scan --frame-vis` and `--frame-shade` run `frame` |
| `damage` | `run --out <file>`, `run --report <file>`, `analyze --report <file>` | `--out`: the raw events; `--report`: the analyzed report | Live overlay for `run`, offline for `analyze` and `compare` |
| `sim-lab` | `--out <file.json>` | `<file.json>`, the `--json` payload | Offline: a native build of this checkout's core (`--no-build` reuses the last one) |
| `sim-gate` | `--out <file.json>` | `<file.json>`, the `--json` payload | Offline: the same native build, the core's Rust tests, and Node checks |
| `audio-track` | `record --out <file>` | `<file>`, and the bare events in `<file>.events.json` | Live overlay for `record`; offline for `compare` |
| `readiness` | `run --out <dir>` | `<dir>/report.json` | Live overlay for `run`; offline for `judge` |
| `timeline` | `--out <file>` | `<file>`, a Chrome trace. `--json` prints the summary | Offline: saved captures |
| `gpu-counters` | `parse --out <file>`, `run --out <file>` | `<file>`, always JSON | Offline for `status` and `parse`; `run` starts the CUDA command you give |
| `look-dev` | `capture --out <dir>`, `compare --out <file>`, `reference --out <file>` | `capture`: `<dir>/manifest.json` and a picture per shot, such as `<dir>/clay-noon.png`; `compare`: the JSON report; `reference`: the contact sheet | Static for `capture`; live overlay with `--overlay`; offline for the rest |
| `shader-audit` | `--out <file>` | `<file>`, JSON, or Markdown with `--md` | Offline: this checkout's shaders |
| `mobile-telemetry` | `--out <file>` | `<file>`, the `--json` payload | Offline: saved reports |
| `shader-lint` | `--out <file>` | `<file>`, JSON; Markdown with `--md` when its name ends in `.md` | Offline: this checkout's shaders, or the file you name |
| `roofline` | `--out <file>` | `<file>`: `.json` as JSON, `.md` as Markdown, any other as printed | Offline: saved reports |
| `shader-qa` | `run --out <dir>`, `analyze --out <file>` | `run`: `<dir>/report.json` (`<dir>/report.md` with `--md`) and the captures, in `shader-qa-out` without the flag; `analyze`: the report | Static for `run`; live overlay with `--overlay`; offline for `analyze` |

- **Live overlay** (`engine/test/sf-overlay.mjs`) serves this checkout's `engine/page/`, `engine/page/core.wasm` included, over the city assets in `--dist`. A page edit is measured without a new SF build. Build the core with `node engine/core/build.ts --release` before you quote times.
- **Static** serves the folder exactly as it was built. An edit is not measured until you build that folder again. `play-gate.mjs` does this with `--built`, and uses the overlay for `--dist` without it. `look-dev capture` and `shader-qa run` are the other way round: static, unless you add `--overlay`.
- **Offline** starts no browser. `isa` still asks the Vulkan driver, except with `--compare-compilers`.

The files feed `ceilings fuse` directly. `<dir>/isa.json` is from `isa --pass all --out <dir>/isa.json`, the two frame reports from `ceilings scan --frame-vis --frame-shade --out <dir>/scan`, and `<dir>/mem/report.json` from `mem run --out <dir>/mem`:

```sh
node engine/perf/ceilings.mjs fuse --isa <dir>/isa.json --frame <dir>/scan/raw-frame-vis.json --frame <dir>/scan/raw-frame-shade.json --mem <dir>/mem/report.json --out <dir>/fused
```

## Live shader values with `liveness`

```sh
node engine/perf/spirv-liveness.ts --pass taa --pipeline taa-accumulate --top 8
node engine/perf/spirv-liveness.ts --wgsl shader.wgsl --entry main --const SCALE=2 --json
node engine/perf/spirv-liveness.ts --disasm saved.txt --entry main --wgsl shader.wgsl --contributors 5
```

Each row shows the most live scalar components at a WGSL line in optimized SPIR-V. Use the contributor lines to find values held across that peak. Span is the distance between source lines, and line 0 means the debug location is missing. Hardware scheduling and register allocation can change the pressure. For offline analysis without compiler tools, save the output of `spirv-dis --no-color --raw-id` and supply the matching WGSL for source excerpts. If the listing declares several entry points, choose one with `--entry`. The report covers only that function, so inline helpers before saving the listing to include their work.

## Shader statistics: `isa`

```sh
node engine/perf/shader-isa.mjs --pass all --out isa.json   # saves the JSON and prints the summary
node engine/perf/shader-isa.mjs --pass marchShade --pipeline day --const CLASS=1 --const CLASS_EXACT=true
node engine/perf/shader-isa.mjs --pass marchShade --pipeline day --replace 'old=new' --matrix variants.json
node engine/perf/shader-isa.mjs --diff before.wgsl after.wgsl
node engine/perf/shader-isa.mjs --from-frame frame.json --pipeline march-shade --analyze-ir
node engine/perf/shader-isa.mjs --pass marchShade --compiler tint
node engine/perf/shader-isa.mjs --pass marchShade --compare-compilers   # no GPU
node engine/perf/shader-isa.mjs --pass marchShadeTiled --jobs 6
node engine/perf/shader-isa.mjs --pass marchRefl --dump-wgsl <dir>       # no GPU
node engine/perf/shader-isa.mjs --pass marchRefl --pipeline "march-refl-trace night" --ablate-fns reflMarch,surfaceWet+reflLitHit
```

It compiles WGSL, a `.vxshader` file or an engine pass with `naga` and reads the driver's `VK_KHR_pipeline_executable_properties`. The default device is the discrete NVIDIA card. `--pass` takes one of these names, also in kebab case (`froxel-fog`), or `all`, which is `marchVis`, `marchShade`, `taa` and `puffs`:

- `marchVis` reports the six pipelines the desktop city runs (`cs_vis_coarse`, `cs_vis_edges`, `cs_vis_edges:panes`, `cs_vis_flat`, `cs_vis_walls`, `cs_vis_near`), with the constants `engine/page/march/pipelines.ts` sets for them, and the fallback `cs_vis`. `--entry` picks one entry point.
- `marchShade` reports the `day`, `night` and `live-sun` variants. `--pipeline` picks one.
- `marchShadeTiled` reports what the live city shades with: the six tile buckets (`fallback`, `sky`, `ground`, `wall`, `soft`, `surveyed`) by day and by night, with the constants the page gives them on the `high` tier. `--pipeline` takes `day`, `night`, a bucket or both (`night:wall`), and `--entry vsTile` the vertex stage. Ask for it by name: `all`, Studio, `shader-lint` and `shader-audit` leave it out, as its source is that of `marchShade`.
- `taa` and `puffs` report the pipelines the page makes. `--pipeline` picks one by its label.
- `marchRefl`, `far`, `gi`, `gtao`, `froxelFog`, `glow` and `pagedCascadeMips` do too, and also take `--entry`. `marchRefl` includes the shade tile lists, the day's lamp tiles and the environment probe, `far` the culling and the depth pyramid, `gtao` the contact shadows. A name that matches nothing exits with 2 and lists what there is.

The summary shows registers, local memory, instructions, binary size and occupancy for each pipeline. `bin=187.0KiB` is the binary, to hold against the GPU's instruction cache; `--json` has it as `binarySizeBytes`.

`--jobs <N>` compiles up to N shaders at once, from 1 to 16. The default is 1, and for `--matrix` and `--ablate-fns` it is 6, or the number of cores if that is smaller. The statistics are the same for any N. The milliseconds are not: compiles that run side by side slow each other down, and the total adds them up. Compare compile times with `--jobs 1`.

Variant and matrix flags match `frame-lab.mjs`:

- `--const <NAME=VALUE>` (repeatable alias for `--override`) layers numeric or boolean WGSL override values on top of any extracted pass defaults without mutating cached specs; works on `--wgsl`, `--vxshader`, `--pass` (including `--pass all`) and non-`.spv` `--diff` targets, and fails fast with exit 2 on `--spv`, `.spv` `--diff` operands, `--list-devices` or out-of-range scalar values.
- `--replace '<old>=<new>'` (repeatable) applies literal global WGSL string replacements split on the first `=` on `--wgsl`, `--vxshader`, `--pass` (including `--pass all`) and non-`.spv` `--diff` targets, failing fast with exit 2 if `<old>` is empty, unchanged, missing from the shader or combined with `.spv`/`--list-devices`.
- `--matrix <variants.json>` works on `--wgsl`, `--vxshader`, single `--pass` targets and one pipeline of `--from-frame` (not `--pass all`, `--diff`, `--spv` or `--list-devices`). It reads a JSON array of `{ name, constants?, overrides?, replace? }` objects (the same shape `frame-lab.mjs ablate --matrix` uses), validates the file and preflights every variant's replacements and overrides upfront (exit 2 on errors before touching `naga` or Vulkan), and layers each variant on top of base pass defaults plus any CLI `--const`/`--override`/`--replace` flags. When `--pass` matches multiple base pipelines, each row is labeled `<base>:<variant>` and diffed against its own pipeline's first variant; pass `--pipeline` or `--entry` to select one base pipeline. The summary table shows `Regs`, `LocalMem`, `Instr`, `BinSize` (KB), `Occ<=` and deltas vs the first variant, and `--json` / `--out <file>` emit the full structured matrix report.

`--dump-wgsl <dir>` saves the WGSL of a `--wgsl`, `--vxshader`, `--pass` or `--from-frame` target and stops there: it needs no compiler and no GPU. Each pipeline becomes `<dir>/<label>.wgsl`, with `--replace` made and all constants written in, so `--wgsl` on that file gives the numbers of the pipeline. The file is the whole module, and most of ours have several entry points: pass the `entryPoint` of its manifest row as `--entry`, and its `stage` as `--stage` if you want that checked too. `<dir>/manifest.json` lists `label`, `stage`, `entryPoint`, `overrides`, `file`, `lines` and `bytes`; `--json` prints it and `--out` saves another copy. Files of an earlier dump stay in the folder unless they have the same name, so go by the manifest. It does not write over an input file.

`--ablate-fns [fn1,fn2+fn3,...]` shows which functions a shader's registers, local memory and binary size come from. It takes the same targets, narrowed to one pipeline. It compiles the shader as it is, then once for each entry with its function body (or bodies) replaced by stubs that return zero, and ranks the variants twice: by local memory and registers, and by binary size.

- Without names it tries every function the entry point reaches. `--min-lines <N>` leaves out the shorter ones. A large shader takes seconds for each function: the 201 functions of five or more lines in `night:surveyed` took 4.6 minutes on the RTX 4090 with 6 jobs. There, name the functions or raise `--min-lines`.
- Join function names with `+` (such as `--ablate-fns reflMarch,surfaceWet+reflLitHit`) to stub all listed functions together in a single variant. Use `+` groups when two helpers hold overlapping register peaks so stubbing either alone leaves VGPRs unchanged while stubbing both drops them. A group's `lines` is the sum of its unique members' body lines, and its `--json` entry adds `members: string[]` while single-function entries stay unchanged.
- Deltas are the stubbed shader less the whole one, so a negative number is a saving. In the JSON (`mode: 'ablate-fns'`), `functions` is in the order of the first table.
- A stub also takes away what only that function called, and the driver drops the work whose result only that function used. So a small function at the end of a chain can show the cost of the whole chain. Savings overlap and do not add up, and a function can even show a rise.
- A function or group whose stub does not compile is listed with its error, and the others go on. Any missing, empty, unreachable, or entry-point function name (including inside a `+` group) exits with 2.

`--from-frame <file>` inspects the pipelines that a saved capture drew with, each with the constants of that draw. It reads the JSON of `frame-lab.mjs list`, `bench` or `ablate` with `--json`, and the `raw-frame-*.json` files of `ceilings scan`:

- `--pipeline` keeps the pipelines of the frame pass with exactly that label, such as `march-shade`. If there is no such pass, it keeps the pipelines with that text in their label. `--entry` and `--stage` pick another stage than the default, which is compute or fragment.
- If the capture holds the source (`pipelines[].stages[].code`), that source is compiled.
- If it holds only labels, entry points and constants, the source comes from this checkout's engine pass with that label and entry point. The report says so. It also names the captured constants that this source does not declare, which it ignores: they mean the capture came from another version of the shader, so check out that version for its exact numbers. Constants of all stages are saved in one map, so for a vertex stage a constant that both stages set has the fragment's value.
- A selected pipeline that has no source in either place exits with 2 and lists the frame passes that do have it. A whole-city frame has several, such as the cars and trees, so name a pass with `--pipeline`.

`--analyze-ir` reads the driver's internal representation of every shader the command compiles. For NVIDIA assembly it counts loads and stores of local memory, separates fixed stack slots (spills) from arrays indexed at run time, sorts the instructions by kind, and names the blocks where the spills gather. From the WGSL it estimates which functions grow most by inlining and which variables are likely to spill. The counts are of instructions in the binary, not of instructions executed. If the driver returns no text, or only GLASM (`!!NVfp5.0`, written before registers are allocated), the analysis says it is not available and why; that does not mean there are no spills. NVIDIA's own Vulkan driver (such as `620.85.02`) can return 0 texts, neither SASS nor GLASM; `isa --analyze-ir` then still reports what the driver measured (`VGPRs`, `Lmem`, `Binary Size` and `Occupancy`) beside the `wgslRisk` it reads from the source. The same analysis runs offline on saved text, or on the JSON of `--dump-ir --json`:

```sh
node engine/perf/sass-analyze.ts dump-ir.json --wgsl shader.wgsl --entry fs
```

`--compiler` picks the WGSL compiler: `naga` (the default), `tint`, which is the one in Chrome, or `auto`, which takes Tint when there is one. Tint is looked for in `TINT_BIN`, `~/.local/bin`, `~/.cargo/bin` and `PATH`. With `tint` and no Tint it exits with 2, and the message says how to build it. Reports name the compiler that ran. `--compare-compilers` compiles a target with both and compares the SPIR-V: instructions, blocks, variables and bytes.

Read the numbers as A/B deltas:

- Chrome compiles with Tint, so its binary differs from a `naga` one. `--compiler tint` comes closer, but without the workarounds Chrome picks for one driver.
- On the RTX 4090 the instruction count is estimated from binary size and printed with `~`.
- NVIDIA reports local memory per thread, which includes indexed private arrays. It does not say how much of that is spill; `--analyze-ir` counts it. Intel Mesa reports a spill count.
- Occupancy is an upper bound from registers alone.

## One frozen frame: `frame`

```sh
node engine/perf/frame-lab.mjs list --view clay-wide
node engine/perf/frame-lab.mjs bench --pass march-shade --replace 'old=new' --diff-png diff.png
node engine/perf/frame-lab.mjs ablate --pass march-shade --preset shade-flags --passes --json
node engine/perf/frame-lab.mjs inspect <dir>/raw-frame-vis.json --passes
node engine/perf/frame-lab.mjs bench --pass march-shade --cand-overlay --dist <dir>        # this checkout against a build
node engine/perf/frame-lab.mjs bench --pass march-shade --cand-dist <cand> --dist <base>   # one build against another
```

It captures one frame of the running city, then replays the chosen pass with base and variant in ABBA order under GPU timestamps. The canvas size follows the view: `3384x1289` for `clay-wide`, `1920x1080` for `clay-calm` (the default view) and `tower`. `--size WxH` overrides it. Positive saved milliseconds mean faster. The pixel oracle reports `bitExact`, the number of differing pixels and the largest colour difference (delta E), so a saving that changes the picture is visible. A warning means warmup was unstable or the baseline moved more than 10% between variants: run it again before believing it.

Pass `--passes` to `bench`, `ablate` or `inspect` to append a per-subpass timing table for each variant that recorded `passTimings` (such as `march-vis-coarse` and `march-vis-edges`). `inspect <report.json> [--passes] [--json]` reads a saved `ablate`, `bench` or `ceilings scan` `raw-frame-*.json` file offline without launching a browser or touching the GPU.

For small buffer outputs (`<= 256` bytes, 4-byte aligned) and indirect-args / work-list buffers whose label ends in `args`, `count`, `counts` or `indirect` (including `march-vis-edge-args` and `march-shade-tile-args`), `bench`, `ablate` and `inspect` automatically decode up to 32 little-endian `u32` words into `baseU32`, `candU32` and `deltaU32` on each buffer output (with `totalWords` and `truncated: true` when longer than 32 words) and print a `Work-list / indirect args` summary with per-word deltas.

Note the `--json` top-level shape difference: `bench --json` spreads the single variant row at top level (so `outputs`, `baseMs` and `candMs` live at top level), whereas `ablate --json` and `inspect --json` put each variant's `outputs` inside `rows[]` (`rows[i].outputs`).

`--cand-overlay` takes the candidate's shaders from this checkout, and `--cand-dist` takes them from a second build. Both run on the same frozen frame, with the shaders of `--dist` as built for the base, so you need not write the change as a `--replace`. `--const` can go on top. They do not combine with each other or with `--wgsl`, `--replace` or `--patch`.

`list --json` also saves the source of each stage (`pipelines[].stages[].code`), which `isa --from-frame` compiles.

Three more actions look inside the same frozen frame:

```sh
node engine/perf/frame-lab.mjs pixel --view clay-wide --at-px 1692,644
node engine/perf/frame-lab.mjs pixel --view clay-wide --worst-diff --replace 'old=new'
node engine/perf/frame-lab.mjs stats --view clay-wide --json
node engine/perf/frame-lab.mjs heatmap --view clay-wide --kind steps --out steps.png
```

- `pixel` decodes what the frame knows about one pixel: the material, face and distance, the shade class and the bucket of its 16×16 tile. With an edit it compares base and candidate there. `--worst-diff` finds the pixel that an edit changed most, so it needs one.
- `stats` reads the work lists the GPU made for itself, such as edges and reflections, and how many shade tiles each bucket got.
- `heatmap` colours the picture by `bucket`, `steps`, `overdraw` or `diff`, and prints a legend. `--max` fixes the top of the scale, so two pictures compare. `overdraw` is an estimate of the shading work per pixel, not a hardware count of overlapping triangles. `diff` needs an edit.

## Late frames: `autopsy`

```sh
node engine/core/build.ts --release --symbols   # engine/page/core.wasm and core.symbols.json
node engine/test/play-gate.mjs ... --trace <dir> --json capture.json
node engine/perf/autopsy.mjs <dir> --symbols engine/page/core.symbols.json --dist <distDir> --json
```

It compares what ran before each late frame (the onset) with what ran in a smooth stretch nearby (the control), and blames the difference. The diagnosis is one of `cpu-on-frame`, `cpu-prev-carryover`, `off-tick-async`, `gc-stall`, `gpu-bound`, `unattributed` or `no-misses`.

Shipped wasm carries no names. `--symbols` keeps them in a sidecar file, and names from a different build are refused. Pass `--release` with it for a timed profile: `--symbols` alone builds the local `fast-wasm` profile. For an unstripped module you already have, use `node engine/perf/wasm-symbols.mjs extract <unstripped.wasm> --out <file> --verify engine/page/core.wasm`. Pass `--dist <dir>` when profiling a built bundle so minified JS culprits carry a snippet of the bundle (and sourcemap location when a `.map` sidecar exists beside the chunk). V8 gives the place where a function starts, marked `▸`, so a quarter of the snippet is the text before it and the rest is the function's own body. `--snippet-chars <N>` sets its length, from 40 to 2000 characters (default `240`); try `500` to read further into a function.

The diagnosis compares late frames with smooth ones, so work that every frame does cancels out. For a steady cost, look at the whole run:

```sh
node engine/perf/autopsy.mjs <dir> --symbols engine/page/core.symbols.json --dist <distDir> --inclusive --drill "c-street|c-recorder"
```

- `--inclusive` adds the `Top Inclusive` and `Top Self` tables (`profileSummary` in the JSON). Inclusive time is all the time a function was on the stack, counted once even when it calls itself; self time is when it was the innermost. Idle time is reported apart, and percentages are of active time.
- `--drill <pattern>` adds the callers and direct children of each function it finds (`drill` in the JSON). The pattern is a regular expression, in any case, tried on the name, the file and line, and the `--dist` snippet. It shows the 5 largest matches, or as many as `--top` says. Repeatable: multiple `--drill` flags combine with `|` (or join patterns in one flag with `|`), and name one minified function in one file as `"^m .*c-recorder"`. A longer `--snippet-chars` gives it more text to search, neighbouring functions included.
- `--drill-only` prints the drill and any warnings and leaves out the diagnosis and the tables, for a second look at a trace you have already read. It needs `--drill`, and `--json` still holds the whole report.
- `--onsets` prints a per-onset table of compared late frames (frame index, `atMs`, `gapMs`, diagnosis class, and signed onset-less-control `ms` deltas — `onFrame` is weighted by `stampPhase`, so it is `0` on start-stamped traces — plus `gpu` when per-frame GPU passes are recorded). Shows up to `--top` rows; when truncated, selects the worst `--top` onsets by `gapMs` and displays them in frame order. Works on normal runs and alongside `--drill-only`; `--json` already includes `onsets`.

Both count the whole profile, less the recorder's clock marks. A sample lasts until the next one, so a stretch where the profiler was held goes to the function sampled before it.

## Memory: `mem`

```sh
node engine/perf/mem-ledger.mjs run --profile phone --route tower --out <dir>
node engine/perf/mem-ledger.mjs analyze <dir>/timeline.json --json
```

`run --route tower` and `--route shops` stand still and fire 50 rockets, counted by the engine, then recover for 30 seconds. A volley that falls short marks the totals `INCOMPLETE`. `--route clay` drives for 25 seconds and recovers for 15. `--seconds`, `--rockets` and `--recovery` override these. `run` exits 1 on a page error and 2 on bad usage. A budget that fails is in the report, not in the exit code.

`run` tags JavaScript, wasm and WebGPU allocations in the page and reads each worker's heap and wasm memory over the browser's debugging protocol. With `--out`, it writes the timeline and the report to that folder. The report ranks the tags that account for the drop from peak to trough, says how much is left unattributed, fits steady growth, and judges the peak against the campaign, phone and iOS limits. The phone profile is desktop emulation, so it is not a reading from a phone.

## Physics replay: `tape`

```sh
node engine/perf/tape.mjs record --out <stem> --route clay --seconds 30 --dist <dir>
node engine/perf/tape.mjs verify <stem> --wasm engine/page/core.wasm
node engine/perf/tape.mjs verify <stem> --wasm engine/page/core.wasm --quiet
node engine/perf/tape.mjs diff <stem> --base old.wasm --cand new.wasm --json
```

A tape is the mover's calls into the core, recorded in the city and replayed in Node with no browser. `verify` fails on the first call whose return value or output differs. `bench` and `diff` report times per export, with the two builds in alternating order. Pass `--quiet` (`-q`) for a single-line summary on `record` or `PASS` while still printing full diagnostics on failure (`--json` always emits full JSON). With `--audio-cand`, sound events are matched by id: an added or dropped event fails, and so does an onset that moves past `--max-audio-shift-ms` or `--max-audio-p99-ms`.

## The gate: `ab`

```sh
node engine/perf/ab.mjs presets
node engine/perf/ab.mjs presets --verbose clay-fire
node engine/perf/ab.mjs run --base <dist|url> --cand <dist|url> --preset clay-calm --out <dir>
node engine/perf/ab.mjs judge <dir> --verbose
```

A preset fixes the drive or scene, the metric and what makes a run count. There are ten: eight frame-time runs of `play-gate.mjs`, and `phone-tower` and `phone-shops`, which judge peak memory with `demolition-memory.mjs` from built folders. `presets --verbose` (`-v`), optionally followed by one or more preset names, prints each preset's validity rules and the exact single-capture runner command (`engine/test/play-gate.mjs` or `engine/test/demolition-memory.mjs` with its flags) that `ab run` executes inside `engine/heavy.ts gpu --alone`. Each capture is its own exclusive job in the GPU queue, so do not wrap `ab` in `engine/heavy.ts`: the captures would wait for the job that waits for them. `--dry-run` prints the jobs without starting them.

Build the core with `node engine/core/build.ts --release` before each folder. `run` exits 64 when a folder's core is not a release build. `--allow-dev-wasm` measures it anyway. A capture that `play-gate.mjs` voids is excluded with its reason.

| Verdict | Exit | Meaning |
| --- | --- | --- |
| `SHIP` | 0 | The paired gain clears the threshold, enough pairs win and no guardrail got worse |
| `REJECT` | 1 | A guardrail regressed, the metric got worse, or a shader saving is under 0.4 ms |
| `INCONCLUSIVE` | 2 | Too few valid pairs, or the result is inside the noise |

Bad usage exits 64. With `--out`, the scoreboard keeps every excluded run and the reason.

`judge` takes the series folder or its `matched.json`, and writes files only with `--out`. To see why a side slowed down, add `--verbose` (`-v`) to `run` or `judge`. It prints the scoreboard after the summary, with five more columns for each capture: duration, `Scale / shed`, demolition impact wall time, peak JS heap, and the alerts that fired with their counts. With `--out`, the saved `<dir>/scoreboard.md` has those columns too; with `--json`, the output gains a `captures` array. `<dir>/scoreboard.json` always has the numbers, under `diagnostics` and `work.durationS`. None of them changes the verdict.

`Scale / shed` is the lowest render scale and the most quality steps the adaptive governor shed during the capture: `0.875 / 10` against `1 / 2` means the first build drew fewer pixels and less detail to hold its frame rate. Read it before the GPU median. When the base gave up more than the candidate, the paired median understates what the candidate saves. A dash means the capture has no governor reading.

## What is left: `ceilings`

```sh
node engine/perf/ceilings.mjs scan --isa --frame-vis --frame-shade --out <dir>
node engine/perf/ceilings.mjs fuse --autopsy autopsy.json --mem report.json --tape tape.json
```

`scan` runs the chosen tools and then fuses their reports. With `--frame-vis` or `--frame-shade`, `--size WxH` and `--dist <dir>` go to `frame`, and its stale-build warnings are listed in the report's `warnings`. `fuse` only reads saved `--json` reports. Both rank opportunities against the frame, memory and worker targets, which `--targets` overrides. `scan --isa-pass` takes `all` or any pass name of [`isa`](#shader-statistics-isa). Each entry has a confidence, a caveat and a `nextCommand`. A ceiling is the most that one item could give: ablations overlap, so do not add them up. Items too small to keep are listed apart, and `diagnosticGaps` names what could not be attributed. `--out <dir>` requires a directory path (not a `.json`/`.md`/`.txt` file path or an existing file) and fails fast with exit 2 before running any scan work; with `--out`, `scan` saves each raw report as it finishes, and a later failure prints the `fuse` command that resumes from them.

## Hit to screen: `damage`

`run` serves the checkout's `engine/page/core.wasm` over the city assets selected by `--dist`. Changing only `--dist` leaves the engine unchanged. Before firing, the tool reads the browser's startup response and records the first 12 hex digits of its SHA-256 as `coreBuild.sha256` in both the raw capture and the report. The text summary shows this ID too.

When comparing builds, keep the city folder fixed. Pass `--expect-core` with the ID printed by each intended core build. A mismatch stops the run before the first shot. `analyze` checks the ID saved in the capture. Older recordings still work without `--expect-core`. If any capture has an ID, `compare` shows each run's core beside its label and marks missing IDs as `unknown`.

```sh
node engine/perf/damage-latency.mjs run --scene drive --out raw.json --report report.json
node engine/perf/damage-latency.mjs analyze raw.json --json
node engine/perf/damage-latency.mjs analyze raw.json --impacts --top 8   # the 8 slowest hits, hop by hop
node engine/perf/damage-latency.mjs analyze raw.json --timeline timeline.json --top 5
node engine/perf/damage-latency.mjs analyze raw.json --transitions       # post-impact support transitions
node engine/perf/cli.mjs damage compare base.json cand.json
node engine/perf/damage-latency.mjs run --scene tower --causes --out raw.json   # what opened the queues
```

`run` fires 50 rockets and follows each hit to the first frame that shows it, predicted or confirmed. `--scene` is `drive` (the default, along Clay St), `tower` or `shops`. `--recovery` is the least time watched after the last hit, 30 seconds by default. A frame counts as shown at the first animation frame after it is submitted, which is an estimate and not the screen's own scanout.

`--out` keeps the raw events, which `analyze` can judge again, and `--report` keeps the judged report. The report includes `recoveryBreakdown` (`dominantChannel`, `supportDrainMs`, `owedSimDrainMs`, post-impact peaks, `forcedFlushesPostImpact`, `supportReopenings`, `supportTransitionCount`, `supportTransitionsDropped` and `supportTransitions` — keeping the first 12 and last 12 when more than 24 occur) so you can see whether `supportDepth` or `owedSimMs` kept recovery open. Without `--json` the terminal shows a short summary, including a one-line breakdown (with `reopenings` when non-zero) whenever recovery debt occurred.

`compare` reads two or more raw `--out` files and uses the first run as the base. Deltas are `candidate - base` (negative means faster or fewer). Check `unconf` before interpreting a lower p95 because confirmed timings exclude unconfirmed hits. Compare step gaps during and after the volley alongside hit times and worker costs. Each gap counts where it ends. Use `--labels base,trial` to give the runs unique names or `--json` for all measurements, deltas and verdict reasons. A valid comparison exits 0 even if a run failed its gate.

The `stages` line splits the way to the confirmed picture into hops, each with its own p95 and worst in milliseconds. The p95 of one hop can come from a different hit than the next, so they do not add up to the total.

| Hop | Report field | From, to |
| --- | --- | --- |
| `post` | `impactToWorkerPostMs` | the hit, the message to the world worker |
| `qWait` | `workerQueueWaitMs` | that message, the worker taking it up |
| `wTurn` | `workerTurnMs` | the worker taking it up, its reply |
| `ret` | `returnToPageMs` | its reply, the page receiving it |
| `apply` | `pageApplyMs` | the page receiving it, the change applied |
| `toSub` | `applyToSubmitMs` | the change applied, the canvas submit that draws it |
| `raf` | `submitToPresentMs` | that submit, the next animation frame |

- `--impacts` adds a table of the slowest hits by confirmed latency, with these hops and the total for each. `--top` says how many, 10 by default. A hit that was never confirmed comes first. `t(s)` is the page clock, as in the raw file. With `--json` or `--report`, the same rows are saved as `impactRows`.
- `--timeline <timeline.json>` on `analyze` correlates selected impacts with overlapping trace events from a saved `timeline.ts` trace, aligning clocks via `metadata.originUs` (required finite number; missing or invalid exits with 2). It selects the `--top` slowest impacts (default `5` with `--timeline`), or specific intent IDs via repeatable / comma-separated `--impact <ID[,ID]>`, and gathers timed events overlapping `[impactMs - pad, endWindowMs]` where `--window-pad-ms` defaults to `5` ms (excluding untimed `mean` / `timed: false` entries). Terminal output prints each impact's hops alongside up to 25 overlapping events unless `--all-events` is passed; `--json` and `--report` attach `impactTimelines` (plus `warnings` if timeline impact markers fail to align within 1 ms or `--impact` names unknown IDs).
- `--transitions` affects terminal output only (`--json` and `--report` already include `recoveryBreakdown.supportTransitions`): it prints an aligned table of `supportTransitions` (`dt(ms)`, `depth`, `owed`, `flush`, `action`, plus `bodies`, `burning`, and compact causal `stepStats` when present). During `run`, active worker steps and actions sparsely record non-zero `StepStats` counters (`supportJobs`, `supportDone`, `solveCells`, `born`, `fractures`, `farLeft`, `farReleases`, `breakBuilds`) on each sample as `stepStats`, leaving idle zero steps untouched. Each transition row reports the `StepStats` of that single step or action (not cumulative since the previous transition; `supportJobs` is the queue depth at call start, `solveCells` is the largest job solved in that call, and `farLeft` is the end-of-call queue depth).
- The `work` line (`reactionWorkMs`) reports elapsed time per phase. Alongside `prepare`, `mutation` and `effects`, newer captures report earlier turns (`priorTurns`), preceding commands and scheduling (`beforeImpact`), survey wait (`survey`), arena retries (`retry`) and shared upload packing (`pack`). The per-hit table also shows rooms reached and patch size in 32-bit words.
- The `asleep` line (`asleepUnsupported`) counts the physics worker's reports of bodies asleep with nothing under them, and shows the first: how many bodies, and the id and place of one. The worker repeats a report while a body floats, so this is not a number of bodies. The first 32 reports are kept.
- `burning peak X / end Y` on the breakdown line (`burningPeakPostImpact`, `burningAtEnd`) is how many cells were alight after the last hit.
- `--causes` on `run` switches on the core's ring of causes in the physics worker, and prints the table described under [What opened the queues](#what-opened-the-queues). It covers the whole run from the first shot. The raw file keeps the records (`causalAnomalies`, the first 20,000, and `causalAnomaliesDropped`) and the report gains `causalBreakdown`. `analyze --causes` needs a raw file recorded with the flag, and says so when it has none. A core built before the ring existed records nothing, and the report says that too.

Raw files saved before these were recorded still analyze, without the `work`, `asleep`, `burning` and `stepStats` parts.

A run passes when both the first and the confirmed picture have p95 at most 50 ms and worst at most 100 ms, and the support and simulation backlog drains within 2000 ms and stays empty. Exit 0 is `PASS`, 1 `FAIL`, and 2 `INCOMPLETE` (missing evidence, a short volley, a page or GPU error) or bad usage.

## Native CPU demolition loop: `sim-lab`

```sh
node engine/perf/sim-lab.ts --scenario all --rockets 50 --recovery 30
node engine/perf/sim-lab.ts --scenario tower --hz 25 --tier phone --no-build --json
node engine/perf/sim-lab.ts --scenario clay --bay <tile.bayc> --out sim-report.json
node engine/perf/sim-lab.ts --scenario shops --tier phone --causes   # what opened the queues
```

`sim-lab.ts` builds (via `--profile sim-lab` with `offline-tools`, capping `CARGO_BUILD_JOBS`) and runs the native Rust `sim-lab` binary (`engine/core/src/bin/sim_lab.rs`) directly against the real `Bodies` + `Ground` + `Fire` + `Support` + `Far` loop without Wasm-opt, SF bundles, Chrome, or WebGPU. Pass `--no-build` to re-run an already-compiled binary in seconds.

Three synthetic SF Bay scenarios (`clay`, `tower`, `shops`, or `all`) fire 50 rockets at 4/s followed by a 30 s simulated recovery tail at 60 Hz (`--hz 25` for stressed cadence, `--tier desktop|phone` for budgets; `--tier phone` enforces tighter sector/body/fire caps and can surface higher recovery latency or reopenings than desktop), or target real buildings inside an optional `--bay <file>` cooked (`BAYC`) / raw (`BAY1`) pack. Each scenario reports wall time, simulated time, `sim_realtime_ratio`, per-blast and per-step latency (`p50`, `p95`, `max`), `recovery_ms` and `first_drain_ms`, post-drain `reopenings`, `forced_flushes`, `max_support_depth`, `max_solve_cells`, `asleep_unsupported` (end and peak), body counts, and burning cells. By default a scenario passes when `sim_realtime_ratio >= 1.0`, `recovery_ms <= 2000`, `reopenings == 0`, `forced_flushes == 0`, and `asleep_unsupported == 0` (override with `--min-realtime`, `--max-recovery-ms`, and optional `--max-step-ms`). Exit 0 is `PASS`, 1 `FAIL`, and 2 usage or build error.

`max_solve_cells` is the volume of the largest support box solved, `nx × ny × nz`, with the air in it. It is not the number of solid cells, so a tall, mostly empty box reads large.

### What opened the queues

The core can record why it did support work: a ring of events, each with its cause, the material and body, and the size of the box (`bodies_anomalies_*`, see [Engine core](/engine-core)). It is off unless a tool switches it on. With `--causes`, `sim-lab`, `sim-gate` and `damage` group the records by event, cause and material, and print them with the most frequent first:

| Column | Meaning |
| --- | --- |
| `EVENT` | `SUPPORT_REOPENED`, `SOLVE_CELLS_LARGE` (a box over 50,000 cells), `FORCED_FLUSH`, `ASLEEP_UNSUPPORTED` or `FAR_ENQUEUED` (a wide or tower box queued) |
| `CAUSE`, `MATERIAL` | The innermost thing being answered (`BLAST`, `FIRE_BURN`, `RELEASE_TREE` and so on) and the material it concerned |
| `COUNT`, `SHARE`, `CUM` | Events in the group, their share of the total, and the running share |
| `CELLS`, `MAX_CELLS` | Box cells summed over the group, and the largest box |
| `TICKS`, `BODY` | First and last step seen, and an example body |

- `ASLEEP_UNSUPPORTED` counts sightings. Every look that finds the same floating body adds one, so it is not a number of bodies.
- The ring holds 256 records. The tools empty it after every step, or with every worker message for `damage`. What still did not fit is counted as dropped and printed with the table, and then the shares cover only what was kept.
- Recording costs a little time. Compare speeds from runs without `--causes`.
- Without the flag, the output and the JSON are what they were before.

## Before the GPU: `sim-gate`

```sh
node engine/perf/sim-gate.ts                                  # all three scenarios, 50 rockets each
node engine/perf/sim-gate.ts --scenarios shops --tier phone --causes
CARGO_BUILD_JOBS=6 node engine/perf/sim-gate.ts --out gate.json
```

It builds what is out of date, then runs these checks. The aim is 15 seconds for the checks, builds not counted. Going over prints a note and fails nothing.

1. The core's own Rust tests of causes, scenarios, releases, sleep and fire. A module name that matches no test is a failure, so a rename cannot empty the gate.
2. The `sim-lab` scenarios, with the pass limits above, and beside them two Node checks: `sleep-watch`, and `paged-turns`, which needs `engine/page/core.wasm`. Without that file `paged-turns` is a `SKIP`, and the gate can still pass. The gate never builds wasm; when the file is older than the core's source, it says so.

`CARGO_BUILD_JOBS` (3 by default) limits the build and how many checks run at once. The scenarios share the CPU, so take speeds from `sim-lab` on its own. `--skip-rust`, `--skip-js` and `--no-build` leave parts out.

Exit 0 is `PASS`, 1 `FAIL`, and 2 bad usage or a stage that could not run. A pass says the simulation holds. It does not say the game is smooth or looks right: that is still `play-gate.mjs` and `ab`.

## Sounds: `audio-track`

```sh
node engine/perf/audio-track.mjs record --out base.json --demolition drive --dist <dir>
node engine/perf/audio-track.mjs compare --base base.json --cand cand.json
```

`record` drives a route (`--route clay|columbus`) for 30 seconds (`--seconds`) and writes every sound the page schedules, on the audio clock, along with a `meta` provenance object (`route`, `demolition`, `seconds`, `fired`, `reachedM`, `recordedAt`). `--demolition drive` fires while it drives. It also writes the bare list of events beside the track, under the same name with `.events.json` added, for `tape verify --audio-base` or `--audio-cand`.

`compare` fails on any added or dropped sound, and when a shift passes `--max-shift-ms` or the p99 shift passes `--max-p99-ms` (10 ms each by default). It computes a per-kind count breakdown (`byKind`, sorted by largest delta) and prints a compact summary with the top differing kinds and capped ID previews (full JSON with `--json`). A missing sound shifts the numbering of later ones of its kind, so read the shifts only when nothing was added or dropped. Live wall-clock SF demolition runs can drift in chaotic debris `hit_*` counts when frame pacing changes: inspect `byKind` to separate debris churn from missing weapon/engine cues, and use `tape verify` (return values and output hashes) for deterministic core parity; its `--audio-base` / `--audio-cand` flags apply this same comparison to the recorded tracks. Exit 0 is a match, 1 a mismatch, 2 an error.

## Ready before play: `readiness`

```sh
node engine/perf/readiness.mjs list
node engine/perf/readiness.mjs run --out <dir> --dist <dir>
node engine/perf/readiness.mjs judge <dir>/report.json
```

`run` drives Clay St and steps through six weather and hour states by six camera views, 24 frames each. It counts pipeline compiles started in play, late compiles and cold draws, and keeps each view's worst frame gap. A pipeline made without a label is named by its shader module and entry point, such as `(unlabeled-compute:fog:cs_main)`. The terminal table is rounded; `<dir>/report.json` is not. `--phases` and `--cameras` take the first N of each for a short run, which can fail but not pass.

`PASS` needs all 36 views with all three counts at zero. Exit 0 is `PASS`, 1 `FAIL`, and 2 `INCOMPLETE` or bad usage.

## Frame by frame, without a trace: `--frames-out`

```sh
node engine/test/play-gate.mjs ... --frames-out frames.json
```

`--trace` slows the frames it explains. `--frames-out <file>` writes what every run already gathers, after the window closes, so it adds no work to the frames and does not void the run. It works with or without `--json`, and whenever the measurement finished, a failed or void verdict included. Nothing is rounded.

- `gaps` is the time between drawn frames in ms, and `gapAt` is when each ended.
- `ticks` is when each frame was read. `frameGpu` (GPU ms), `queued` (GPU work in flight, `-1` when unknown) and `laps` have one entry per tick. `laps` is flat: lap `names[i]` of tick `n` is `laps[n * names.length + i]`, in ms of the page thread. Laps and GPU times are the latest the page had at that tick, so they can belong to the frame before. These four stop after 40,000 ticks; `gaps` and `gapAt` do not.
- `timelines` is what the recorder's frame timelines still held when the window closed, in ms by name: `laps` for the page thread, and `steerParts`, `drawParts` and `overlayParts` for what was inside a long lap. `fromMs` and `toMs` are the window on the page's clock. It is read once, after the window closes, with `engine.recorder.readTimelines(fromMs, toMs)`, and is `null` when the page has none.
- `openedPageMs` and `openedWallMs` are the moment the window opened on the page's clock and on the wall clock, and `windowMs` is how long it stayed open. `gapAt` and `ticks` use the page's clock: add `openedWallMs - openedPageMs` for wall time.

`gaps` and `ticks` can differ in length, so match them by time, not by index.

`timelines` covers the end of the window, not all of it. Each timeline keeps its last 128 spans, and a frame has about a dozen laps, so `laps` holds roughly the last ten frames. Parts are kept only for a frame whose lap was long (`draw` over 10 ms, `overlay` over 5 ms, `steer` over 15 ms), so those maps can reach further back, or be empty.

A page script that wants a breakdown per frame or per second can call `engine.recorder.readTimelines(fromMs, toMs)` itself instead of wrapping `engine.recorder.frame`. A read changes nothing, but it allocates. For a whole second of `laps`, read every few frames and add up spans that do not overlap, because one read a second finds only the newest frames.

## Across threads: `timeline`

```sh
node engine/test/play-gate.mjs ... --trace <dir> --json capture.json
node engine/perf/timeline.ts --autopsy <dir> --top 10 --out trace.json
node engine/perf/timeline.ts --damage raw.json
```

`autopsy` explains late frames of the page thread. `timeline` puts the main thread, the mover and paged workers and the GPU on one clock, and ranks the longest paths that cross from one to another. It reads a trace folder of `play-gate.mjs` (`--autopsy`, or `--cpuprofile` with `--frames`), the raw file of `damage run` (`--damage`), a `play-gate.mjs --census` report (`--census`) and a Chrome trace (`--chrome-trace`).

For a damage capture, the timeline places preparation after earlier turns, preceding commands and the survey wait. It leaves a gap for any arena retry before mutation. Older captures omit these offsets, so the timeline estimates preparation at the start of the worker turn.

Combine only captures of the same run: it cannot tell that two files come from different ones. A Chrome trace has a clock of its own, which `--offset-ms` shifts. `--out` saves a Chrome trace that `ui.perfetto.dev` and `chrome://tracing` open. Exit 2 is a bad option or input.

## Pass budgets: `roofline`

```sh
node engine/test/play-gate.mjs --dist <dir> --census --json play.json
node engine/perf/roofline.ts --census play.json --isa isa.json --strict
node engine/perf/roofline.ts --census play.json --frame frame.json --target 1080p-120 --md
node engine/perf/roofline.ts --catalog
```

A pass must move its textures through memory, and at the card's peak bandwidth that takes a time that can be computed: the floor. `roofline` compares each pass's measured time with that floor and with the pass's share of the frame budget, and its shader with limits on registers, local memory and binary size. A pass near its floor needs fewer or smaller textures. A pass far above it spends its time in the shader.

- `--frame`, `--census`, `--isa` and `--counters` take saved reports, and at least one is required. The times come from a census of `play-gate.mjs`, or from `frame bench` and `ablate` for the pass they ran. `frame list` has picture sizes and no times.
- `--profile` is `rtx4090` or `phone`. `--target` is `ultrawide-82` (3384×1289 at 82 fps), `1080p-120` or `phone-60`. A run at a lowered render scale or with quality shed never passes: its rows read `GOVERNED`.
- An efficiency above 100% means that caches or compression served part of the traffic, or that the pass drew only part of the screen.
- `PARTIAL` means a pass was timed only in part. With `--strict` that exits with 1, as a violation does.

## Hardware counters: `gpu-counters`

```sh
node engine/perf/gpu-counters.ts status
node engine/perf/gpu-counters.ts parse ncu.csv --top 10 --json
node engine/perf/gpu-counters.ts run --kernel <name> --out counters.json -- <CUDA command>
```

It runs Nsight Compute (`ncu`), or reads its CSV, and says what limits each kernel. `ncu` counts CUDA kernels only, so this does not measure the page's WebGPU passes: port a shader to a kernel first, or use `frame` and `isa`. `status` says what is installed and whether the driver keeps the counters for administrators. `NCU_BIN` and `NSYS_BIN` name the binaries when they are not on `PATH`. `roofline --counters` reads the JSON when the kernels are named after passes.

## Shader variants: `shader-audit`

```sh
node engine/perf/shader-audit.ts --pass all --bench-compile
node engine/perf/shader-audit.ts --readiness <dir>/report.json --strict
```

It lists every pipeline the engine's passes make, without a browser. The pipelines come from the page's own code. It counts modules, override constants and pipelines, and names the ones that are the same twice, that no warm-up prepares or that a real run drew cold. Here `--pass all` (the default) is all eleven passes, and `core` is the four that `isa --pass all` takes.

- `--bench-compile` times the WGSL compiler on each pipeline. That is the front end alone. The driver's part is far longer, and only a live capture has it.
- `--readiness` reads the report of [`readiness`](#ready-before-play-readiness), and counts its cold draws and compiles in play as violations. `--chrome-trace` adds the compile times of a Chrome trace.
- `--max-overrides`, `--max-psos-per-pass` and `--max-compile-ms` set the limits. Violations exit with 1 only with `--strict`.

## Shader hygiene: `shader-lint`

```sh
node engine/perf/shader-lint.ts --all --validate --baseline engine/perf/shader-lint-baseline.json --strict
node engine/perf/shader-lint.ts --all --validate --update-baseline engine/perf/shader-lint-baseline.json --strict
node engine/perf/shader-lint.ts --pass marchShade --validate --md
node engine/perf/shader-lint.ts --wgsl shader.wgsl --abi-map layout.json --strict
```

It reads the WGSL of the engine's passes (`--pass`), of the `.vxshader` files (`--vxshader`) or of a file (`--wgsl`), and reports:

- `struct-abi`: struct sizes and offsets that differ from what the CPU writes, and padding that wastes space.
- `spill-hazard`: large arrays inside functions and other things that push registers to memory.
- `nan-hazard`: `normalize`, `pow` and divisions that nothing guards against zero. The engine has many of these that never meet a zero, so they are warnings.
- `complexity`: too many overrides, or functions too long or too deeply nested.
- `compiler-validate`: what `naga` says, and Tint when there is one. It runs with `--validate`.

`--baseline` accepts either a compact per-shader count baseline (`schemaVersion: 1`, such as `engine/perf/shader-lint-baseline.json`, written with `--update-baseline [file]`) or a full report saved earlier with `--json`. Under a count baseline with `--strict`, any error, any `struct-abi` or `spill-hazard` warning (zero-tolerance), or any per-shader increase in `nan-hazard` or `complexity` exits with 1. Errors always exit with 1, and warnings too with `--strict`.

## The look: `look-dev`

```sh
node engine/perf/look-dev.ts capture --dist <base> --out <dir>/base
node engine/perf/look-dev.ts capture --dist <base> --overlay --out <dir>/cand
node engine/perf/look-dev.ts compare --base <dir>/base --cand <dir>/cand --contact-sheet <dir>/sheet.png
node engine/perf/look-dev.ts reference --renders <dir>/cand --photos <photos> --out <dir>/reference.png
```

`list` prints the seven shots and their limits: Clay St at noon, golden hour, night, in rain and with headlights, the bay under water, and a downtown corner that a blast has just brought down.

`capture` lets go of one frame at a time and waits for the GPU and the physics worker before the next, so every picture is the same frame of the same moment. If a frame, the GPU or the worker does not answer in 10 to 20 seconds, the shot fails. It takes under four minutes for all seven on an RTX 4090. For the rubble it waits until nothing moves, no shadow map is out of date and the count of loose pieces stands still. That count does not go back to zero, because pieces that sleep on the heap stay in it. A shot that fails is named in the message, with the step it was in and the engine's counters:

```text
look-dev: tower-rubble: waiting for the rubble to rest: Timeout 90000ms exceeded (engine {"settling":0,"dropping":14,"bodies":3,…})
```

Two captures of one build still differ a little: leaves blow about, stones come to lie elsewhere, and thin edges keep some noise. `compare` fails a shot when 5% of its pixels differ by more than its limit in Lab colour (ΔE76, where about 2.3 is the smallest difference an eye sees), or when its structural similarity (SSIM) is under its limit. Each limit is about 1.3 times the worst difference between eight captures of one build on an RTX 4090:

| Shot | Worst p95 ΔE | Limit | Worst SSIM | Limit |
| --- | --- | --- | --- | --- |
| `clay-noon` | 1.69 | 2.2 | 0.984 | 0.979 |
| `clay-golden` | 2.04 | 2.6 | 0.985 | 0.98 |
| `clay-night` | 2.11 | 2.7 | 0.989 | 0.986 |
| `clay-rain` | 3.06 | 4 | 0.982 | 0.976 |
| `clay-headlights` | 2.26 | 2.9 | 0.987 | 0.983 |
| `bay-underwater` | 0 | 0.5 | 1 | 0.999 |
| `tower-rubble` | 3.34 | 4.3 | 0.971 | 0.962 |

`--max-err` and `--min-ssim` replace the limits of every shot, and `--max-delta-e` also caps the worst pixel. A PNG with any other name is held to 2.3 and 0.99. Exit 0 is a pass, 1 a change, 2 an error. A change smaller than the noise, or one that touches less than 5% of the picture, can pass: the sheet shows where the two differ most.

A pass means that nothing changed, not that it looks good. For that, open the sheet at full size beside a photo. `reference` puts renders next to photos, and `compare --reference` does the same with both builds and adds their brightness and tone. Match a photo to a shot by its name, such as `clay-noon.png`. Keep photos out of the repository.

## Shading that behaves: `shader-qa`

```sh
node engine/perf/shader-qa.ts run --dist <dir> --out <captures> --strict
node engine/perf/shader-qa.ts run --dist <dir> --overlay --checks temporal,seams --out <captures>
node engine/perf/shader-qa.ts analyze --dir <captures> --md
node engine/perf/shader-qa.ts analyze --analytical-furnace   # no captures and no GPU
```

| Check | What it measures |
| --- | --- |
| `furnace` | Whether a material in even white light sends back more light than it got, or far too little, and any NaN, infinite or negative result |
| `exposure` | The brightness of the street at noon, at golden hour, under cloud, in rain and at night: the median, the range, and how much is clipped white or crushed black |
| `temporal` | How much a still picture boils, how edges shimmer in a slow pan, and the trail behind a moving edge |
| `seams` | Jumps in brightness or colour where two ways of drawing meet |

A check that a capture cannot support is reported as `not-measured`, which is not a pass: a PNG has no HDR values, and a frame without a near to far boundary says nothing about that seam. Without `--strict` a failed check still exits with 0.

## Players' phones: `mobile-telemetry`

```sh
node scripts/report-triage.ts ingest
node engine/perf/mobile-telemetry.ts aggregate --group-by device --mobile-only
node engine/perf/mobile-telemetry.ts regress
node engine/perf/mobile-telemetry.ts inspect-ios capture.json
```

It reads the reports that `scripts/report-triage.ts` saved, or the folders you name with `--dir`. `aggregate` groups memory, tab kills and lost GPU devices by commit, device, graphics setting or day. `regress` compares the two latest commits, and needs at least 3 reports (`--min-samples`) from each. The rates are shares of the reports, not of the players. Many reports do not say which device they came from, and `--mobile-only` leaves those out.

`inspect-ios` reads a Safari memory recording or a recorder snapshot against the 1640 MiB budget and the 2048 MiB limit at which iOS kills the tab. `playbook` prints how to make one on an iPhone, and `probe-device` which USB tools are installed. Exit 1 is a regression or a failed budget, 2 a bad input.

## Edit a shader in the running game

`npm run dev` watches the shader sources. In a Studio page on this machine (`?studio=1`), saving a file of the marcher swaps the new shader into the running game, with no reload and the camera where it was. The new pipelines are compiled first. If one fails, the old ones stay and the error is shown.

The marcher's three families (`march-shade`, `march-vis` and `march-refl`) swap live. For any other pass the page says to reload. `/__dev/shader-events` is the event stream the page listens to, and `/__dev/shader-status` says whether the server is watching and how many pages listen. Both answer only this machine, and neither is in a build. Quote times from `frame` or `ab`, not from a swapped page.

## MCP tools

The `voxelwright-game` server offers much the same work without a game session. Calls run in the server's checkout by default, or in an optional `worktreePath` checkout, in a child process of their own. With `worktreePath`, arguments are checked against that checkout's tool schemas. `damage`, `sim-lab`, `sim-gate`, `audio-track`, `readiness`, `timeline`, `gpu-counters`, `look-dev`, `shader-audit`, `mobile-telemetry`, `shader-lint`, `roofline`, `shader-qa` and `liveness` have no MCP tool. A session that lists `game_perf` but none of the tools below is connected to a server started from an older checkout: use the command line.

| Tool | Actions and limits |
| --- | --- |
| `game_perf_isa` | One of `wgsl`, `vxshader`, `pass` or `diff`; `pass` is `all` or any of the eleven names |
| `game_perf_frame_bench` | `list`, `bench`, `ablate`; the other actions are on the command line; `size` overrides the view's canvas size; patches and matrices are `.json` files only |
| `game_perf_autopsy` | Uses the checkout's `core.symbols.json` when it exists; `symbols: false` keeps numbers |
| `game_perf_mem_ledger` | `analyze`, `run` |
| `game_perf_tape` | `bench`, `verify`, `diff`; record from the command line |
| `game_perf_ab` | `presets`, `judge`, `plan` (a dry run; start captures from the command line) |
| `game_perf_ceilings` | `fuse`, `scan`; `isa` is a report path for `fuse` and `true` for `scan`; `size` and `dist` go with `frameVis` or `frameShade` |

A call that runs longer than 11 minutes is stopped. Run long captures from the command line.

## Checks

Run the three offline gates together with `npm --prefix engine run check -- --only perf-shader-lint,perf-shader-audit,perf-sim-gate`.

- For page and shader edits, `--changed` selects both shader gates. CI runs them in `engine-types` without a shader compiler. Lint runs strictly against `engine/perf/shader-lint-baseline.json` (zero tolerance for `struct-abi` and `spill-hazard`, and zero per-shader increases in `nan-hazard` or `complexity`). The strict audit also fails on missing warm phases and on automatic layouts outside Studio. It models a daytime desktop start, with night and moving sunlight warmed as upgrades.
- For changes under `engine/core/src/bodies/`, `--changed` selects `perf-sim-gate`. CI runs it in `engine-core-build` with the cached Cargo target. Both use `--skip-rust` because the core suite covers the Rust unit tests. The native scenarios still run. A clean CI checkout skips `paged-turns` because it has no built Wasm.

To check the tools themselves, run both commands below.

```sh
npm --prefix engine run check -- --only perf-ab,perf-autopsy,perf-tape,perf-mcp,perf-frame-unit,perf-mem-unit,perf-isa-unit,perf-ceilings-unit,perf-damage-unit,perf-sim-lab-unit,perf-sim-gate-unit,perf-audio-unit,perf-readiness-unit
npm --prefix engine run check -- --only perf-timeline-unit,perf-gpu-counters-unit,perf-look-dev-unit,perf-shader-audit-unit,perf-mobile-telemetry-unit,perf-shader-lint-unit,perf-roofline-unit,perf-shader-qa-unit,perf-shader-hotswap-unit,perf-sass-analyze-unit,perf-frame-debug-unit,perf-liveness-unit
```

The second line is offline throughout and needs no built core. `--changed` picks the checks of the tool you edited. `perf-isa-unit`, `perf-shader-audit-unit` and `perf-shader-lint-unit` need `naga`.

`perf-mcp` and the `-unit` checks leave out the live proofs. On a machine with the GPU, `frame-lab.test.mjs`, `mem-ledger.test.mjs`, `shader-isa.test.mjs`, `ceilings.test.mjs` and `mcp-perf.test.mjs` run theirs when called without `--unit`, for example `node engine/perf/frame-lab.test.mjs`. In a CPU slot of the queue (`heavy.ts cpu`, which sets `VW_HEAVY_CLASS=cpu`) they skip those proofs and say so. `isa` refuses to compile on the NVIDIA driver there, with exit code 2, unless `VK_DRIVER_FILES` or `VK_ICD_FILENAMES` names only other drivers, such as Intel Mesa or Lavapipe. The `perf-damage-unit`, `perf-audio-unit` and `perf-readiness-unit` suites are offline only: for a live GPU run of those, use `damage`, `audio-track` or `readiness` itself. `sim-lab.test.ts` and `sim-gate.test.ts` run the native binary when called without `--unit`, which needs Rust and no GPU.
