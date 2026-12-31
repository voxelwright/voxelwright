---
name: debugging
description: "Reproducing, bisecting, flight-recorder traces, WebGPU device loss, and regression checks. Load before chasing engine bugs or writing tests."
---

# Debugging

Method and engineering judgment tied to Voxelwright's actual diagnostic tools. Related skills own driving sessions (`game-studio`), float/NaN determinism (`simulation-numerics`), WebGPU device/timing traps (`raw-webgpu`), memory & hot loops (`performance`, `rust-wasm-core`), check runners (`developer-experience`), and agent workflows (`agentic-development`).

Depth and opened primary sources live in [sources.md](sources.md) and `references/` (read only what the task needs):
- [references/tools.md](references/tools.md): recorder, scanner, replay, rewind, Studio MCP tools, switches, error paths, and gaps.
- [references/cases.md](references/cases.md): historical faults from this repo and their root causes.
- [references/method.md](references/method.md): scientific debugging, delta reduction, `git bisect run`, record/replay.
- [references/faults.md](references/faults.md): recipes by fault class (GPU, Wasm, phone, desync, timing).

Non-negotiables: never declare a fix without re-running the original failure; every regression check must be observed failing on the broken code before passing on the fix.

## Ground truth

- **Units in traces:** `engine.pose` and keyframe poses are metres; core, recorder vehicles, picks, rewind, and `engine/world.ts` are cells (`1 cell = 10 cm`, `M = 10`, `G = 98.0 cells/s²`, `STEP = 1/120 s` in `engine/core/src/bodies/mod.rs`). SF arrival sits near `x ≈ 516,467, z ≈ 664,023` (`f32` `ULP = 0.0625 cells` in `z`); bodies simulate relative to a floating `Origin`.
- **What watches:** The flight recorder (`engine/page/recorder.ts`) is always active: 30 s of 5 Hz keyframes (`KEYFRAME_MS`, `KEYFRAMES_MAX`, `STALL_MS`), events, edits, passive `AnomalyKind` detectors, and a `localStorage` crash breadcrumb (`CRASH_STORAGE_KEY`, `CRASH_HEARTBEAT_MS`) that survives tab kills and reports `unclean_exit` on next boot.
- **Known blind spots:** Replay is not bit-deterministic (5 Hz inputs, wall sleeps, unseeded `Math.random()` in page modules). Rust panics trap as `RuntimeError: unreachable` with no stack (`panic = "abort"`), though late-frame CPU/Wasm stalls can now be symbolicated via `autopsy` (`--symbols` from `engine/core/build.ts --symbols`, `--dist`, `--onsets`) and physics support/sleep causes can be traced via the opt-in core anomaly ring `bodies_anomalies_*` (`engine/page/anomalies.ts`). WebGPU errors arrive on `uncapturederror` (`engine/probe/gpu.ts`) without pass attribution unless scoped. On Safari, `performance.memory` is absent (though `memory_pressure` still watches `crashState` WASM + GPU ledger budgets).
- **Live isolation switches:** `engine.off` (`taa`, `gi`, `restir`, `puffs`, `people`, etc.), URL switches (`?taa=0`, `?heat=1`, `?scale=`, `?ahead=0`, `?scenario=&seed=`), and `voxelwright-game` MCP (`game_flight_recorder`, `game_debug`, `game_frame`, `game_eval`, `game_record_start`).
- **Check runner:** `npm --prefix engine run check` (`engine/test/all.mjs`, `--changed`, `--only`) runs engine checks (root `npm run check` runs docs/hygiene only). A failing visual check reruns once alone (`again, alone`).

## Symptom → Perf Lab tool (`guide/perf-lab.md`)

Run Perf Lab subcommands via `npm --prefix engine run -s perf -- <subcommand>` (or the script paths directly):

| Symptom | Tool & flags |
|---|---|
| Stutter / hitch (`frame_stall`) | `node engine/test/play-gate.mjs --trace <dir>` then `autopsy <dir> --symbols <symbols> --dist <dist> --onsets --drill <fn>` |
| Stall that crosses threads (`paged_stall`, `worker_lost`) | `node engine/test/play-gate.mjs --trace <dir>` then `npm --prefix engine run -s perf -- timeline --autopsy <dir> --top 10` |
| Compile hitch / `cold_draw` / late compiles | `node engine/perf/readiness.mjs run --dist <dist> --out <dir>` then `npm --prefix engine run -s perf -- shader-audit --pass all --bench-compile --readiness <dir>/report.json` |
| Shader error (`gpu_fault` that kept the device) | `npm --prefix engine run -s perf -- shader-lint --pass all --validate` |
| OOM / `memory_pressure` / `unclean_exit` | `node engine/perf/mem-ledger.mjs run --profile phone --route tower --dist <dist>` |
| Phone tab killed / `device_lost` in the field | `npm --prefix engine run -s perf -- mobile-telemetry aggregate --group-by device` and `npm --prefix engine run -s perf -- mobile-telemetry regress` |
| Demolition / physics lag / `asleep_unsupported` / `paged_stall` | `npm --prefix engine run -s perf -- sim-lab --scenario all --causes`, `npm --prefix engine run -s perf -- sim-gate`, and `npm --prefix engine run -s perf -- damage run --scene drive --dist <dist> --impacts --transitions --causes` (backed by `bodies_anomalies_*` in `engine/page/anomalies.ts`) |
| GPU / shader slowness (`low_frame_rate`) | `node engine/perf/frame-lab.mjs bench --view clay-wide --pass march-shade --passes` and `node engine/perf/shader-isa.mjs --pass marchShade`; `npm --prefix engine run -s perf -- roofline --census <play.json>` ranks the passes |
| Wrong pixel, shimmer, seam, or a changed look | `npm --prefix engine run -s perf -- frame pixel --view clay-wide --at-px X,Y`, `npm --prefix engine run -s perf -- shader-qa run --dist <dist> --out <dir>`, `npm --prefix engine run -s perf -- look-dev compare --base <dir> --cand <dir> --contact-sheet <sheet.png>` |
| Proving a perf fix (paired A/B) | `ab run --preset <preset> --base <base-dist> --cand <cand-dist> --pairs 3 --verbose` |

## Rules

1. **Reproduce first, then minimize.** Summon the exact failure before editing code (pin `?at`, `?look`, `?hour`, `?scale`, `?scenario=&seed=`, `street.rng`), then shrink duration and area. For inspection-only faults, write a minimal probe that reproduces the arithmetic.
2. **Look before theorizing.** Read `game_flight_recorder` keyframes/events and inspect full-size frames before forming a fix hypothesis. Know common fingerprints (e.g. `5.6e-45` = small integer read as `f32`; frame-alternating values = two writers or a tie).
3. **One hypothesis, one falsifiable prediction, one change at a time.** State what you expect to change before editing; never stack speculative "just in case" changes into one commit.
4. **Verify what a metric actually measures.** Before tuning from a timer or detector, confirm what sits inside its bracket (e.g. `cpuMs` previously included iOS swapchain wait, fixed by splitting `presentWaitMs`; `frame_stall` can fire from host load).
5. **Divide and conquer: history, inputs, subsystems.** Use `git bisect run` (exit `0` good, `1–127` except `125` bad, `125` skip — never `exit(-1)`/`255`), halve inputs via delta debugging, or bisect subsystems with `engine.off` before guessing from a large diff.
6. **Check the rig and environment before blaming the game.** On shared machines and throwaway Chrome profiles, rule out harness/quota/GPU-lease issues (`again, alone`, full tmpfs) first — then assume our code is at fault.
7. **Flaky or observer-sensitive bugs are races, ties, or clocks.** Reproduce under load, log event ordering, guard watchdogs with `visibilitychange`, and wait on explicit events — never fixed `sleep`s.
8. **Fix the root cause and audit sibling sites.** Trace backwards from failure to defect (`simulation-numerics` `Origin` bugs hit every world-coord subsystem); grep for siblings after fixing. If only a trigger workaround is possible (e.g. a driver bug), label it explicitly as a trigger removal.
9. **Recovery must count and surface; never hide.** Worker rehires, `frame()` catches, and retries must record counters/anomalies and use exponential backoff — silent `catch {}` loops turn permanent faults into mysterious stutters.
10. **Turn every confirmed fault into a regression check.** Reproduce the reported geometry, verify the test **fails before** and **passes after**, place thresholds cleanly between old and new measurements, and register it in `engine/test/all.mjs` and `changed.mjs`.
11. **GPU faults: label resources, scope suspects, read `device.lost.reason`.** Label every buffer/texture/pass; wrap suspect passes in `pushErrorScope('validation')` popped synchronously (never across `await`). Branch on `reason` (`'destroyed'` vs `'unknown'`), never message strings. Guard `getMappedRange()` on lost WebKit `RemoteGPU` (15 s Metal compile timeout -> use `readMappedTimestampBuffer` in `engine/probe/gpu.ts`). Test recovery via `device.destroy()` or `about:gpucrash`.
12. **Wasm faults: guard views across `grow()` and treat traps as fatal.** Every `memory.grow()` detaches existing `ArrayBuffer` views; always read `core.memory.buffer` *after* allocating exports and verify typed-array element types match the writer. After a Wasm trap, discard and recreate the instance.
13. **Phone faults: reproduce the 2048 MiB budget.** Run `phone-memory.mjs`, `drive-soak`, and `chaos-soak` under phone tier caps (`engine/page/bay/budgets.ts`) rather than trusting desktop RAM headroom, and never interpret silent Safari `memory_pressure` as health.
14. **Multiplayer desync: diff client vs `world.ts` to the first divergence.** Because Voxelwright syncs authoritative state from `engine/world.ts`, only the first divergence matters; log sent vs applied state per frame and flag any client-only simulation leaking into gameplay.
15. **Avoid the three agent debugging traps.** Never confirm only your own hypothesis, never claim a fix without rerunning the original failure, and never loosen a test threshold without before/after evidence. Keep a concise command/observation trail on the issue.
16. **Keep diagnostic tools truthful.** Tool descriptions, detector counts (`engine/studio/mcp.ts`), and state flags (`isWorldSettled` vs `engine.settling`) must match their implementation; always read back effects before reporting `ok`.

## Review rubric

Read the changed error/tooling paths whole, then audit:
1. Every `catch`, `onerror`, `.catch(`, `lost.then`, and `{ failed }` path: counted, surfaced, and backed off? (Rule 9)
2. Every retry/recovery and message protocol: no silent spin loops, no ambiguous message shapes, matching typed-array views? (Rules 7, 9, 12)
3. Every timer, detector, and test: honest metric boundaries, event-driven waits (no `sleep`), verified fail-before/pass-after? (Rules 4, 6, 7, 10)
4. GPU & Wasm safety: labels, sync error scopes, `reason` checks, `memory.buffer` after growing exports, truthful tool docs? (Rules 11, 12, 16)

Report each finding with `file:symbol`, class (`bug`, `blind spot`, `design choice`), rule number, evidence, impact, smallest fix, and confidence.
