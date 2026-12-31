---
title: Perf Lab
description: Command-line and MCP tools that say where frame time and memory go, what a change could gain, and whether it gained it.
---

Perf Lab (`engine/perf/`) is built for agents: each tool takes files or flags and prints a report, with `--json` for a program to read. Player-facing smoothness claims still come from `node engine/test/play-gate.mjs`.

## Workflow

1. **Rank** what is left with `ceilings`.
2. **Look closer** at the top item: `isa` for a shader, `frame` for a GPU pass, `autopsy` for late frames, `mem` for memory, `tape` for the physics worker.
3. **Gate** a change to the physics or the demolition code with `sim-gate` before any GPU run. It takes about 15 seconds once built, and needs no GPU.
4. **Prove** the change with `ab`. A gain that `ab` does not ship is not a gain.

Frame times do not show everything a player feels. `damage` times a hit until it is on screen, `audio-track` finds sounds that moved or went missing, and `readiness` finds pipelines that compile or draws that are not ready during play.

## Command line

```sh
npm --prefix engine run -s perf -- <subcommand> [args...]   # -s keeps --json output clean
node engine/perf/cli.mjs <subcommand> --help
```

Relative paths (such as `--symbols engine/page/core.symbols.json`, `--dist`, or `--out`) are read from the folder you ran the command in (`INIT_CWD` is preserved under `npm --prefix engine run -s perf --`). Each subcommand runs one script in `engine/perf/`, with the same flags, and `--help` prints them. The examples below call that script directly.

| Subcommand | Script | Answers | Needs |
| --- | --- | --- | --- |
| `isa` | `shader-isa.mjs` | How many registers and how much local memory a shader takes, and where it spills | `naga`, a C++ compiler and Vulkan; no browser |
| `frame` | `frame-lab.mjs` | What a GPU pass costs on one frozen frame, and what a variant saves | built SF release and the GPU for `list`/`bench`/`ablate`; a saved report for `inspect` |
| `autopsy` | `autopsy.mjs` | What ran before the late frames that does not run before smooth ones | a `play-gate.mjs --trace` run |
| `symbols` | `wasm-symbols.mjs` | Which Rust function a `wasm-function[N]` is | an unstripped build of the same core |
| `mem` | `mem-ledger.mjs` | Which allocations make the memory peak | the GPU for `run`; a saved timeline for `analyze` |
| `tape` | `tape.mjs` | Whether a core build returns the same results, and how fast | Node only; a built SF release to `record` |
| `ab` | `ab.mjs` | Whether the candidate build is better than the base | two builds, an idle GPU |
| `ceilings` | `ceilings.mjs` | What could be gained, largest first | reports from the tools above |
| `damage` | `damage-latency.mjs` | How long a rocket hit takes to show, and whether the physics backlog drains | built SF release and the GPU for `run`; a saved run for `analyze` |
| `sim-lab` | `sim-lab.ts` | How fast the native core simulates a demolition, whether it recovers, and what opened its queues | Rust toolchain; no browser, wasm or GPU |
| `sim-gate` | `sim-gate.ts` | Whether the simulation still holds, before a GPU run | Rust toolchain; `engine/page/core.wasm` for one of its checks |
| `audio-track` | `audio-track.mjs` | Whether a change moved, added or dropped a sound | built SF release and the GPU for `record`; two saved tracks for `compare` |
| `readiness` | `readiness.mjs` | Whether weather or camera changes compile pipelines or meet cold draws | built SF release and the GPU for `run`; a saved report for `judge` |

Build the SF release with `node engine/sf/build.ts --fast --out <dir>`. A linked worktree's shared `engine/dist-sf` may be older than your change: `engine/sf/build.ts` refuses to build into that link, and warns on stderr when `--fast` bundles a non-release `engine/page/core.wasm` (which `ab` refuses). These warn about it and still run, so read the warnings:

- `frame` warns when the linked `engine/dist-sf` lags `engine/sf/` or `engine/bay/` (only when neither `--dist` nor `ENGINE_SF_DIST` names a folder), and when `engine/page/core.wasm` lags `engine/core/`.
- `damage`, `audio-track` and `readiness` warn when the folder they use is a link built before the last commit to `engine/sf/` or `engine/bay/`.
- `play-gate.mjs --built` and `demolition-memory.mjs`, which `ab` runs, warn when the linked folder lags any source the city is built from.

## Output layout and serving mode

`<dir>`, `<file>` and `<stem>` stand for the path you give. Every subcommand except `symbols` also takes `--json`, which prints to stdout, so `--json > file.json` works where the table says stdout only.

| Subcommand | Output flag | Writes | Code it measures |
| --- | --- | --- | --- |
| `isa` | `--out <file>` | `<file>`, the `--json` payload | Offline: this checkout's shaders, or the file you name. `--from-frame`: the capture's own source, or this checkout's when it has none |
| `frame` | none; `bench --diff-png <file>` | stdout only; the picture in `<file>` | Live overlay for `list`/`bench`/`ablate`; offline for `inspect` |
| `autopsy` | none | stdout only | Offline: a saved trace (`--dist <dir>` adds minified JS bundle snippets, `--inclusive` and `--drill` the whole run's cost, `--onsets` each late-frame onset) |
| `symbols` | `extract --out <file>` | `<file>` | Offline: wasm files |
| `mem` | `run --out <dir>` | `<dir>/report.json`, `<dir>/report.txt`, `<dir>/timeline.json` | Live overlay; static with `--built`, or when `engine/page/core.wasm` is missing |
| `tape` | `record --out <stem>` | `<stem>.vwtape.json`, `<stem>.vwtape.bin`; the other actions print to stdout only | Live overlay for `record`; offline for the rest |
| `ab` | `run --out <dir>`, `judge --out <dir>` | `<dir>/scoreboard.json`, `<dir>/scoreboard.md`; `run` adds `<dir>/matched.json` and a capture per run, such as `<dir>/01-base.json` | Static: `--base` and `--cand` as built, or a URL |
| `ceilings` | `scan --out <dir>`, `fuse --out <dir>` | `<dir>/ceilings.json`, `<dir>/ceilings.md`; `scan` adds a raw report per tool it ran: `<dir>/raw-isa.json`, `<dir>/raw-frame-vis.json`, `<dir>/raw-frame-shade.json`, `<dir>/raw-autopsy.json`, `<dir>/raw-mem.json`, `<dir>/raw-tape.json` | Offline for `fuse`; `scan --frame-vis` and `--frame-shade` run `frame` |
| `damage` | `run --out <file>`, `run --report <file>`, `analyze --report <file>` | `--out`: the raw events; `--report`: the analyzed report | Live overlay for `run`; offline for `analyze` |
| `sim-lab` | `--out <file.json>` | `<file.json>`, the `--json` payload | Offline: a native build of this checkout's core (`--no-build` reuses the last one) |
| `sim-gate` | `--out <file.json>` | `<file.json>`, the `--json` payload | Offline: the same native build, the core's Rust tests, and Node checks |
| `audio-track` | `record --out <file>` | `<file>`, and the bare events in `<file>.events.json` | Live overlay for `record`; offline for `compare` |
| `readiness` | `run --out <dir>` | `<dir>/report.json` | Live overlay for `run`; offline for `judge` |

- **Live overlay** (`engine/test/sf-overlay.mjs`) serves this checkout's `engine/page/`, `engine/page/core.wasm` included, over the city assets in `--dist`. A page edit is measured without a new SF build. Build the core with `node engine/core/build.ts --release` before you quote times.
- **Static** serves the folder exactly as it was built. An edit is not measured until you build that folder again. `play-gate.mjs` does this with `--built`, and uses the overlay for `--dist` without it.
- **Offline** starts no browser. `isa` still asks the Vulkan driver.

The files feed `ceilings fuse` directly. `<dir>/isa.json` is from `isa --pass all --out <dir>/isa.json`, the two frame reports from `ceilings scan --frame-vis --frame-shade --out <dir>/scan`, and `<dir>/mem/report.json` from `mem run --out <dir>/mem`:

```sh
node engine/perf/ceilings.mjs fuse --isa <dir>/isa.json --frame <dir>/scan/raw-frame-vis.json --frame <dir>/scan/raw-frame-shade.json --mem <dir>/mem/report.json --out <dir>/fused
```

## Shader statistics: `isa`

```sh
node engine/perf/shader-isa.mjs --pass all --out isa.json   # saves the JSON and prints the summary
node engine/perf/shader-isa.mjs --pass marchShade --pipeline day --const CLASS=1 --const CLASS_EXACT=true
node engine/perf/shader-isa.mjs --pass marchShade --pipeline day --replace 'old=new' --matrix variants.json
node engine/perf/shader-isa.mjs --diff before.wgsl after.wgsl
node engine/perf/shader-isa.mjs --from-frame frame.json --pipeline march-shade --analyze-ir
```

It compiles WGSL, a `.vxshader` file or an engine pass with `naga` and reads the driver's `VK_KHR_pipeline_executable_properties`. The default device is the discrete NVIDIA card. `--pass` takes one of these names, also in kebab case (`froxel-fog`), or `all`, which is `marchVis`, `marchShade`, `taa` and `puffs`:

- `marchVis` reports the six pipelines the desktop city runs (`cs_vis_coarse`, `cs_vis_edges`, `cs_vis_edges:panes`, `cs_vis_flat`, `cs_vis_walls`, `cs_vis_near`), with the constants `engine/page/march/pipelines.ts` sets for them, and the fallback `cs_vis`. `--entry` picks one entry point.
- `marchShade` reports the `day`, `night` and `live-sun` variants. `--pipeline` picks one.
- `taa` and `puffs` report the pipelines the page makes. `--pipeline` picks one by its label.
- `marchRefl`, `far`, `gi`, `gtao`, `froxelFog`, `glow` and `pagedCascadeMips` do too, and also take `--entry`. `marchRefl` includes the shade tile lists and the environment probe, `far` the culling and the depth pyramid, `gtao` the contact shadows. A name that matches nothing exits with 2 and lists what there is.

Variant and matrix flags match `frame-lab.mjs`:

- `--const <NAME=VALUE>` (repeatable alias for `--override`) layers numeric or boolean WGSL override values on top of any extracted pass defaults without mutating cached specs; works on `--wgsl`, `--vxshader`, `--pass` (including `--pass all`) and non-`.spv` `--diff` targets, and fails fast with exit 2 on `--spv`, `.spv` `--diff` operands, `--list-devices` or out-of-range scalar values.
- `--replace '<old>=<new>'` (repeatable) applies literal global WGSL string replacements split on the first `=` on `--wgsl`, `--vxshader`, `--pass` (including `--pass all`) and non-`.spv` `--diff` targets, failing fast with exit 2 if `<old>` is empty, unchanged, missing from the shader or combined with `.spv`/`--list-devices`.
- `--matrix <variants.json>` works on `--wgsl`, `--vxshader`, single `--pass` targets and one pipeline of `--from-frame` (not `--pass all`, `--diff`, `--spv` or `--list-devices`). It reads a JSON array of `{ name, constants?, overrides?, replace? }` objects (the same shape `frame-lab.mjs ablate --matrix` uses), validates the file and preflights every variant's replacements and overrides upfront (exit 2 on errors before touching `naga` or Vulkan), and layers each variant on top of base pass defaults plus any CLI `--const`/`--override`/`--replace` flags. When `--pass` matches multiple base pipelines, each row is labeled `<base>:<variant>` and diffed against its own pipeline's first variant; pass `--pipeline` or `--entry` to select one base pipeline. The summary table shows `Regs`, `LocalMem`, `Instr`, `BinSize` (KB), `Occ<=` and deltas vs the first variant, and `--json` / `--out <file>` emit the full structured matrix report.

`--from-frame <file>` inspects the pipelines that a saved capture drew with, each with the constants of that draw. It reads the JSON of `frame-lab.mjs list`, `bench` or `ablate` with `--json`, and the `raw-frame-*.json` files of `ceilings scan`:

- `--pipeline` keeps the pipelines of the frame pass with exactly that label, such as `march-shade`. If there is no such pass, it keeps the pipelines with that text in their label. `--entry` and `--stage` pick another stage than the default, which is compute or fragment.
- If the capture holds the source (`pipelines[].stages[].code`), that source is compiled.
- If it holds only labels, entry points and constants, the source comes from this checkout's engine pass with that label and entry point. The report says so. It also names the captured constants that this source does not declare, which it ignores: they mean the capture came from another version of the shader, so check out that version for its exact numbers. Constants of all stages are saved in one map, so for a vertex stage a constant that both stages set has the fragment's value.
- A selected pipeline that has no source in either place exits with 2 and lists the frame passes that do have it. A whole-city frame has several, such as the cars and trees, so name a pass with `--pipeline`.

`--analyze-ir` reads the driver's internal representation of every shader the command compiles. For NVIDIA assembly it counts loads and stores of local memory, separates fixed stack slots (spills) from arrays indexed at run time, sorts the instructions by kind, and names the blocks where the spills gather. From the WGSL it estimates which functions grow most by inlining and which variables are likely to spill. The counts are of instructions in the binary, not of instructions executed. If the driver returns no text, or only GLASM (`!!NVfp5.0`, written before registers are allocated), the analysis says it is not available and why; that does not mean there are no spills. The same analysis runs offline on saved text, or on the JSON of `--dump-ir --json`:

```sh
node engine/perf/sass-analyze.ts dump-ir.json --wgsl shader.wgsl --entry fs
```

Read the numbers as A/B deltas:

- Chrome compiles with Tint, so its binary differs from this one.
- On the RTX 4090 the instruction count is estimated from binary size and printed with `~`.
- NVIDIA reports local memory per thread, which includes indexed private arrays. It does not say how much of that is spill; `--analyze-ir` counts it. Intel Mesa reports a spill count.
- Occupancy is an upper bound from registers alone.

## One frozen frame: `frame`

```sh
node engine/perf/frame-lab.mjs list --view clay-wide
node engine/perf/frame-lab.mjs bench --pass march-shade --replace 'old=new' --diff-png diff.png
node engine/perf/frame-lab.mjs ablate --pass march-shade --preset shade-flags --passes --json
node engine/perf/frame-lab.mjs inspect <dir>/raw-frame-vis.json --passes
```

It captures one frame of the running city, then replays the chosen pass with base and variant in ABBA order under GPU timestamps. The canvas size follows the view: `3384x1289` for `clay-wide`, `1920x1080` for `clay-calm` (the default view) and `tower`. `--size WxH` overrides it. Positive saved milliseconds mean faster. The pixel oracle reports `bitExact`, the number of differing pixels and the largest colour difference (delta E), so a saving that changes the picture is visible. A warning means warmup was unstable or the baseline moved more than 10% between variants: run it again before believing it.

Pass `--passes` to `bench`, `ablate` or `inspect` to append a per-subpass timing table for each variant that recorded `passTimings` (such as `march-vis-coarse` and `march-vis-edges`). `inspect <report.json> [--passes] [--json]` reads a saved `ablate`, `bench` or `ceilings scan` `raw-frame-*.json` file offline without launching a browser or touching the GPU.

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

`scan` runs the chosen tools and then fuses their reports. With `--frame-vis` or `--frame-shade`, `--size WxH` and `--dist <dir>` go to `frame`, and its stale-build warnings are listed in the report's `warnings`. `fuse` only reads saved `--json` reports. Both rank opportunities against the frame, memory and worker targets, which `--targets` overrides. Each entry has a confidence, a caveat and a `nextCommand`. A ceiling is the most that one item could give: ablations overlap, so do not add them up. Items too small to keep are listed apart, and `diagnosticGaps` names what could not be attributed. `--out <dir>` requires a directory path (not a `.json`/`.md`/`.txt` file path or an existing file) and fails fast with exit 2 before running any scan work; with `--out`, `scan` saves each raw report as it finishes, and a later failure prints the `fuse` command that resumes from them.

## Hit to screen: `damage`

```sh
node engine/perf/damage-latency.mjs run --scene drive --out raw.json --report report.json
node engine/perf/damage-latency.mjs analyze raw.json --json
node engine/perf/damage-latency.mjs analyze raw.json --impacts --top 8   # the 8 slowest hits, hop by hop
node engine/perf/damage-latency.mjs analyze raw.json --transitions       # post-impact support transitions
node engine/perf/damage-latency.mjs run --scene tower --causes --out raw.json   # what opened the queues
```

`run` fires 50 rockets and follows each hit to the first frame that shows it, predicted or confirmed. `--scene` is `drive` (the default, along Clay St), `tower` or `shops`. `--recovery` is the least time watched after the last hit, 30 seconds by default. A frame counts as shown at the first animation frame after it is submitted, which is an estimate and not the screen's own scanout.

`--out` keeps the raw events, which `analyze` can judge again, and `--report` keeps the judged report. The report includes `recoveryBreakdown` (`dominantChannel`, `supportDrainMs`, `owedSimDrainMs`, post-impact peaks, `forcedFlushesPostImpact`, `supportReopenings`, `supportTransitionCount`, `supportTransitionsDropped` and `supportTransitions` — keeping the first 12 and last 12 when more than 24 occur) so you can see whether `supportDepth` or `owedSimMs` kept recovery open. Without `--json` the terminal shows a short summary, including a one-line breakdown (with `reopenings` when non-zero) whenever recovery debt occurred.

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
- `--transitions` affects terminal output only (`--json` and `--report` already include `recoveryBreakdown.supportTransitions`): it prints an aligned table of `supportTransitions` (`dt(ms)`, `depth`, `owed`, `flush`, `action`, plus `bodies`, `burning`, and compact causal `stepStats` when present). During `run`, active worker steps and actions sparsely record non-zero `StepStats` counters (`supportJobs`, `supportDone`, `solveCells`, `born`, `fractures`, `farLeft`, `farReleases`, `breakBuilds`) on each sample as `stepStats`, leaving idle zero steps untouched. Each transition row reports the `StepStats` of that single step or action (not cumulative since the previous transition; `supportJobs` is the queue depth at call start, `solveCells` is the largest job solved in that call, and `farLeft` is the end-of-call queue depth).
- The `work` line (`reactionWorkMs`) says what the worker spent on `prepare`, `mutation` and `effects`. The table adds them per hit, with the rooms the hit reached and the size of its patch in 32-bit words.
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

## MCP tools

The `voxelwright-game` server offers much the same work without a game session. Calls run in the server's checkout by default, or in an optional `worktreePath` checkout, in a child process of their own. With `worktreePath`, arguments are checked against that checkout's tool schemas. `damage`, `sim-lab`, `sim-gate`, `audio-track` and `readiness` have no MCP tool. A session that lists `game_perf` but none of the tools below is connected to a server started from an older checkout: use the command line.

| Tool | Actions and limits |
| --- | --- |
| `game_perf_isa` | One of `wgsl`, `vxshader`, `pass` or `diff` |
| `game_perf_frame_bench` | `list`, `bench`, `ablate`; `size` overrides the view's canvas size; patches and matrices are `.json` files only |
| `game_perf_autopsy` | Uses the checkout's `core.symbols.json` when it exists; `symbols: false` keeps numbers |
| `game_perf_mem_ledger` | `analyze`, `run` |
| `game_perf_tape` | `bench`, `verify`, `diff`; record from the command line |
| `game_perf_ab` | `presets`, `judge`, `plan` (a dry run; start captures from the command line) |
| `game_perf_ceilings` | `fuse`, `scan`; `isa` is a report path for `fuse` and `true` for `scan`; `size` and `dist` go with `frameVis` or `frameShade` |

A call that runs longer than 11 minutes is stopped. Run long captures from the command line.

## Checks

```sh
npm --prefix engine run check -- --only perf-ab,perf-autopsy,perf-tape,perf-mcp,perf-frame-unit,perf-mem-unit,perf-isa-unit,perf-ceilings-unit,perf-damage-unit,perf-sim-lab-unit,perf-sim-gate-unit,perf-audio-unit,perf-readiness-unit
```

`perf-mcp` and the `-unit` checks leave out the live proofs. On a machine with the GPU, `frame-lab.test.mjs`, `mem-ledger.test.mjs`, `shader-isa.test.mjs`, `ceilings.test.mjs` and `mcp-perf.test.mjs` run theirs when called without `--unit`, for example `node engine/perf/frame-lab.test.mjs`. The `perf-damage-unit`, `perf-audio-unit` and `perf-readiness-unit` suites are offline only: for a live GPU run of those, use `damage`, `audio-track` or `readiness` itself. `sim-lab.test.ts` and `sim-gate.test.ts` run the native binary when called without `--unit`, which needs Rust and no GPU.
