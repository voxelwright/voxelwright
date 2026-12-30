---
title: Perf Lab
description: Command-line and MCP tools that say where frame time and memory go, what a change could gain, and whether it gained it.
---

Perf Lab (`engine/perf/`) is built for agents: each tool takes files or flags and prints a report, with `--json` for a program to read. Player-facing smoothness claims still come from `node engine/test/play-gate.mjs`.

## Workflow

1. **Rank** what is left with `ceilings`.
2. **Look closer** at the top item: `isa` for a shader, `frame` for a GPU pass, `autopsy` for late frames, `mem` for memory, `tape` for the physics worker.
3. **Prove** the change with `ab`. A gain that `ab` does not ship is not a gain.

## Command line

```sh
npm --prefix engine run -s perf -- <subcommand> [args...]   # -s keeps --json output clean
node engine/perf/cli.mjs <subcommand> --help
```

Relative paths are read from the folder you ran the command in. Each subcommand runs one script in `engine/perf/`, with the same flags. The examples below call that script directly.

| Subcommand | Script | Answers | Needs |
| --- | --- | --- | --- |
| `isa` | `shader-isa.mjs` | How many registers and how much local memory a shader takes | `naga`, a C++ compiler and Vulkan; no browser |
| `frame` | `frame-lab.mjs` | What a GPU pass costs on one frozen frame, and what a variant saves | built SF release, the GPU |
| `autopsy` | `autopsy.mjs` | What ran before the late frames that does not run before smooth ones | a `play-gate.mjs --trace` run |
| `symbols` | `wasm-symbols.mjs` | Which Rust function a `wasm-function[N]` is | an unstripped build of the same core |
| `mem` | `mem-ledger.mjs` | Which allocations make the memory peak | the GPU for `run`; a saved timeline for `analyze` |
| `tape` | `tape.mjs` | Whether a core build returns the same results, and how fast | Node only; a built SF release to `record` |
| `ab` | `ab.mjs` | Whether the candidate build is better than the base | two builds, an idle GPU |
| `ceilings` | `ceilings.mjs` | What could be gained, largest first | reports from the tools above |

Build the SF release with `node engine/sf/build.mjs --fast --out <dir>`. A linked worktree's shared `engine/dist-sf` may be older than your change: `engine/sf/build.mjs` refuses to build into that link, and `play-gate.mjs --built` and `demolition-memory.mjs` warn when it is stale.

## Shader statistics: `isa`

```sh
node engine/perf/shader-isa.mjs --pass all --json
node engine/perf/shader-isa.mjs --diff before.wgsl after.wgsl
```

It compiles WGSL, a `.vxshader` file or an engine pass with `naga` and reads the driver's `VK_KHR_pipeline_executable_properties`. The default device is the discrete NVIDIA card. Read the numbers as A/B deltas:

- Chrome compiles with Tint, so its binary differs from this one.
- On the RTX 4090 the instruction count is estimated from binary size and printed with `~`.
- NVIDIA reports local memory per thread, which includes indexed private arrays. It does not say how much of that is spill. Intel Mesa reports a spill count.
- Occupancy is an upper bound from registers alone.

## One frozen frame: `frame`

```sh
node engine/perf/frame-lab.mjs list --view clay-wide
node engine/perf/frame-lab.mjs bench --pass march-shade --replace 'old=new' --diff-png diff.png
node engine/perf/frame-lab.mjs ablate --pass march-shade --preset shade-flags --json
```

It captures one frame of the running city, then replays the chosen pass with base and variant in ABBA order under GPU timestamps. Positive saved milliseconds mean faster. The pixel oracle reports `bitExact`, the number of differing pixels and the largest colour difference (delta E), so a saving that changes the picture is visible. A warning means warmup was unstable or the baseline moved more than 10% between variants: run it again before believing it.

## Late frames: `autopsy`

```sh
node engine/core/build.mjs --symbols          # engine/page/core.wasm and core.symbols.json
node engine/test/play-gate.mjs ... --trace <dir> --json capture.json
node engine/perf/autopsy.mjs <dir> --symbols engine/page/core.symbols.json --json
```

It compares what ran before each late frame (the onset) with what ran in a smooth stretch nearby (the control), and blames the difference. The diagnosis is one of `cpu-on-frame`, `cpu-prev-carryover`, `off-tick-async`, `gc-stall`, `gpu-bound`, `unattributed` or `no-misses`.

Shipped wasm carries no names. `--symbols` keeps them in a sidecar file, and names from a different build are refused. For an unstripped module you already have, use `node engine/perf/wasm-symbols.mjs extract <unstripped.wasm> --out <file> --verify engine/page/core.wasm`.

## Memory: `mem`

```sh
node engine/perf/mem-ledger.mjs run --profile phone --route tower --out <dir>
node engine/perf/mem-ledger.mjs analyze <dir>/timeline.json --json
```

`run` tags JavaScript, wasm and WebGPU allocations in the page and reads each worker's heap and wasm memory over the browser's debugging protocol. With `--out`, it writes the timeline and the report to that folder. The report ranks the tags that account for the drop from peak to trough, says how much is left unattributed, fits steady growth, and judges the peak against the campaign, phone and iOS limits. The phone profile is desktop emulation, so it is not a reading from a phone.

## Physics replay: `tape`

```sh
node engine/perf/tape.mjs record --out <stem> --route clay --seconds 30 --dist <dir>
node engine/perf/tape.mjs verify <stem> --wasm engine/page/core.wasm
node engine/perf/tape.mjs diff <stem> --base old.wasm --cand new.wasm --json
```

A tape is the mover's calls into the core, recorded in the city and replayed in Node with no browser. `verify` fails on the first call whose return value or output differs. `bench` and `diff` report times per export, with the two builds in alternating order. With `--audio-cand`, sound events are matched by id: an added or dropped event fails, and so does an onset that moves past `--max-audio-shift-ms` or `--max-audio-p99-ms`.

## The gate: `ab`

```sh
node engine/perf/ab.mjs presets
node engine/perf/ab.mjs run --base <dist|url> --cand <dist|url> --preset clay-calm --out <dir>
node engine/perf/ab.mjs judge <dir>/matched.json
```

A preset fixes the drive or scene, the metric and what makes a run count. Each capture is its own exclusive job in the GPU queue, so do not wrap `ab` in `engine/heavy.mjs`: the captures would wait for the job that waits for them. `--dry-run` prints the jobs without starting them.

Build the core with `node engine/core/build.mjs --release` before each folder. `run` exits 64 when a folder's core is not a release build. `--allow-dev-wasm` measures it anyway.

| Verdict | Exit | Meaning |
| --- | --- | --- |
| `SHIP` | 0 | The paired gain clears the threshold, enough pairs win and no guardrail got worse |
| `REJECT` | 1 | A guardrail regressed, the metric got worse, or a shader saving is under 0.4 ms |
| `INCONCLUSIVE` | 2 | Too few valid pairs, or the result is inside the noise |

Bad usage exits 64. With `--out`, the scoreboard keeps every excluded run and the reason.

## What is left: `ceilings`

```sh
node engine/perf/ceilings.mjs scan --isa --frame-vis --frame-shade --out <dir>
node engine/perf/ceilings.mjs fuse --autopsy autopsy.json --mem report.json --tape tape.json
```

`scan` runs the chosen tools and then fuses their reports. `fuse` only reads saved `--json` reports. Both rank opportunities against the frame, memory and worker targets, which `--targets` overrides. Each entry has a confidence, a caveat and a `nextCommand`. A ceiling is the most that one item could give: ablations overlap, so do not add them up. Items too small to keep are listed apart, and `diagnosticGaps` names what could not be attributed. With `--out`, `scan` saves each raw report as it finishes, and a later failure prints the `fuse` command that resumes from them.

## MCP tools

The `voxelwright-game` server offers the same work without a game session. Calls run in the server's checkout by default, or in an optional `worktreePath` checkout, in a child process of their own.

| Tool | Actions and limits |
| --- | --- |
| `game_perf_isa` | One of `wgsl`, `vxshader`, `pass` or `diff` |
| `game_perf_frame_bench` | `list`, `bench`, `ablate`; patches and matrices are `.json` files only |
| `game_perf_autopsy` | Uses the checkout's `core.symbols.json` when it exists; `symbols: false` keeps numbers |
| `game_perf_mem_ledger` | `analyze`, `run` |
| `game_perf_tape` | `bench`, `verify`, `diff`; record from the command line |
| `game_perf_ab` | `presets`, `judge`, `plan` (a dry run; start captures from the command line) |
| `game_perf_ceilings` | `fuse`, `scan`; `isa` is a report path for `fuse` and `true` for `scan` |

A call that runs longer than 11 minutes is stopped. Run long captures from the command line.

## Checks

```sh
npm --prefix engine run check -- --only perf-ab,perf-autopsy,perf-tape,perf-mcp,perf-frame-unit,perf-mem-unit,perf-isa-unit,perf-ceilings-unit
```

`perf-mcp` and the `-unit` checks leave out the live proofs. Run those on a machine with the GPU by calling the same test file without `--unit`, for example `node engine/perf/frame-lab.test.mjs`.
