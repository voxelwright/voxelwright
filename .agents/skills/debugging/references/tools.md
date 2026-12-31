# Our debugging tools, as they are

Read against `main` on 2026-12-01 (#360). Symbols, not line numbers: the files move daily. The code wins over this
page; if they disagree, fix this page in the same pull request.

## The flight recorder (`engine/page/recorder.ts`)

Always on: `main.ts` calls `createRecorder` and exposes it as `engine.recorder`. It costs a few small rings and
throttled watchers, never a soak.

- **Rings.** `KEYFRAMES_MAX = 150` keyframes every `KEYFRAME_MS = 200` (5 Hz, 30 s), `EVENTS_MAX = 300` events,
  `EDITS_MAX = 100` replayable edits, `ANOMALIES_MAX = 120` anomalies, `GAPS_MAX = 600` frame gaps.
- **A keyframe** holds the clock, mode (`flying`, `foot`, `riding`), pose in **metres**, held keys and the touch
  stick, the ridden car (speed, gear, slip, surface, dents), perf (`frameMs`, `gpuMs`, `cpuMs`, `workCpuMs`,
  `presentWaitMs`, `scale`, pool use, body counts), up to 24 nearby cars in **cells**, and `streetRng`.
- **24 anomaly kinds** (`AnomalyKind`): `runtime_error`, `gpu_fault`, `worker_lost`, `nan_state`,
  `player_stuck`, `fell_under_ground`, `inside_solid`, `vehicle_overlap`, `vehicle_stuck`, `vehicle_in_solid`,
  `vehicle_flipped`, `vehicle_ground_glitch`, `physics_explosion`, `pool_exhausted`, `tile_load_failure`,
  `frame_stall`, `console_error`, `hud_overlap`, `hud_safe_area`, `pedestrian_glitch`, `input_lockup`,
  `memory_pressure`, `asleep_unsupported`, `unclean_exit`. Each has a threshold and a per-key cooldown in `checkAnomalies`,
  `checkVehiclesFast` (10 Hz), `detectPedestrianGlitches` (1 Hz), `auditHudLayout` (0.5 Hz) or `checkMemory`
  (0.2 Hz). Examples: `frame_stall` is a gap over `STALL_MS = 150`; `physics_explosion` is a ridden car above
  1100 cells/s or jumping over 200 cells at more than 2000 cells/s (> 720 km/h, `isExplosionJump`). Callers also record `invisible_hit`, `late_sector_in_frustum` and `paged_stall` directly. `paged_stall` covers a paged world write left unanswered, a worker that was lost and reopened, or a world that halted (`recordPaged`, #1658/#1924). The matching `diagnostics.paged` (`World.pagedHealth()`) shows what the paged worker holds and is waiting on. `noteUnreplayableEdit` counts edits replay cannot reconstruct (`lay`, `carveCells`, `echo`) into `summary().unreplayableEdits`.
- **An anomaly is a symptom detector, not a diagnosis.** `frame_stall` fires for our bug and for a busy machine
  alike: other load on the same machine shows up as `frame_stall`.
- **Holds.** Harnesses suppress stalls they cause with `beginHold(reason)`/`endHold` and `hold(ms)`. A check that
  stalls on purpose and does not hold will be reported as a fault.
- **Crash black box.** A breadcrumb in `localStorage` (`CRASH_STORAGE_KEY = 'vw.crashbox.v1'`) every
  `CRASH_HEARTBEAT_MS = 2000`, at most 8 KB and 20 notable events, marked clean only on `pagehide` (unless
  `deviceLost` fired, which keeps `clean: false` with `lost`). On `visibilitychange` hidden, the breadcrumb keeps
  `clean: false` with `hidden: true`, so an iPhone tab killed by jetsam while in view *or* in the background
  becomes a critical `unclean_exit` on the next boot (#296, #395). Each live tab holds a per-session Web Lock
  (`vw.tab.<sessionId>`) that the browser releases immediately on tab crash/close, so a second live tab never
  falsely reports the first tab as an `unclean_exit`.
- **Where traces go.** `flush` posts a `SessionTrace` to `/api/session` (unload beacons measure UTF-8 bytes via
  `fitBeaconPayload` and trim keyframes, events, edits, stacks and details to <= 60 KB, recording `beacon_dropped`
  if `sendBeacon` returns `false`); `report` (F8, `/bug`) posts a `FeedbackPayload` with a JPEG of the canvas
  through `recorder.submitFeedback` to `${endpointBase}/api/feedback` (logging the `feedback` event only on submit,
  not on preview/cancel). When no endpoint is configured or delivery fails, `/bug` opens the F8 dialog with the
  captured bundle and a Download button rather than discarding it. `engine/inbox.ts` keeps them under
  `~/.village/engine/inbox/` and deduplicates `crashes` by `previousSessionId`. Static `LOCAL` builds send nothing
  unless `?telemetry=1`.
- **Memory pressure on all browsers.** `checkMemory` reads Chromium `performance.memory` when available *and*
  checks combined `crashState` WASM + GPU ledger bytes against a per-tier budget (`phone` 1200 MiB matching
  `phone-memory.mjs` `BUDGET.total`, `tablet` 1600 MiB, `desktop` 2560 MiB), so Safari and iPhone report
  `memory_pressure` (`wasm_gpu_budget`, `wasm_gpu_growth`, `wasm_gpu_reset_leak`) even without `performance.memory` (#395). Lifetime anomaly counters and a pinned first
  critical anomaly ensure ring eviction (`ANOMALIES_MAX = 120`) never hides criticals from `summary()` or
  `game_assert`.

## Clustering and replay (`engine/scan.ts`, `engine/replay.ts`)

- `scan.ts` reads the inbox (`--since 24h` by file mtime, `--json`, `--brief <clusterId>`), signs each anomaly by
  kind (messages with digits replaced by `#`; places bucketed to 100 to 200 cells), hashes the signature to a
  10-hex cluster id, and ranks clusters by severity, count, sessions and whether a person reported it. Sessions
  tagged `fault-injection` (`recorder.tag`, or `?fault-injection=1`) are skipped unless
  `--include-fault-injection`: a test that breaks things on purpose must tag itself, or its faults pollute the
  clusters (#367).
- `replay.mjs <bundle.json> [--out DIR] [--url URL] [--dist dist-sf] [--inspect]` boots the bundle's place in
  headless Chrome, checks `meta.release` against `servedRelease` (flagging `releaseMismatch`), applies recorded edits (preserving in-window `reset` edits at their timestamp), teleports to the camera with the recorder paused, screenshots, re-picks (`viewRestored`), drives the last 8 s of keyframes via `replayKeyframes` (handling keyboard `held`, touch `stick`, and `riding` mode while counting `failedSteps`/`firstError`), and for traffic faults polls past the `vehicle_stuck` thresholds (13.5 s, or 46.5 s for `obstruction-no-bypass`) across all five vehicle anomaly kinds. `reproduced` is `true` only when a targeted physics or traffic anomaly actually re-fires (`viewRestored` is reported separately).
- **Replay is not deterministic.** Inputs are 5 Hz, timing is wall clock, page modules call `Math.random()`
  unseeded, no state hash is compared, and `scan.ts --brief` describes it as best-effort rather than deterministic. A replay that does not reproduce proves nothing.
  A replay that does is a lead, not a minimal case.

## Rewind (`engine/page/rewind.ts`)

A play mechanic (hold T), not a state debugger. It logs poses of moving loose pieces at `RATE = 30` Hz within
`MOST = 64e6` bytes. Pieces that broke or came to rest as cells cannot come back, edits are never undone
(`onUndoEdits` is not wired), and in a shared world it still records and replays poses but never hands them back
to the mover (`onResumePose` is gated on `!far`). Useful for looking again at the last seconds of a
collision; useless for reproducing a solver fault.

## Seeds and scenarios

- `?scenario=<name>&seed=<n>` (`engine/page/scenarios.ts`, `mulberry32`) and `street.rng` (reset to
  `0x2545f491`) make traffic and scenario choices repeatable.
- `engine/test/chaos-soak.mjs` is a seeded bot, deterministic per seed in its plan (`--dry-run` prints it), not in
  its physics.
- `engine/test/drive-soak.mjs --seed <n>` replaces the page's `Math.random` with a seeded generator, seeds
  `street.rng`, and drives on fixed 20 Hz simulated ticks (`STEP_S = 0.05`). Since #367 three runs of seed 1 drove
  the same start and first 11 road segments, but not the same distance (2.18, 2.50, 1.86 km): the mover's clamped
  `owed` and per-tick `dt` under GPU contention still vary. Closer, not exact.
- Core worldgen hashes are integer-only (`engine/core/src/hash.rs`), the same on every machine. Body motion is
  not: the `bodies.rs` header says so. Determinism levels and their traps are in `simulation-numerics`.

## The game tools (`engine/studio/`, `voxelwright-game` MCP)

How to drive them is in `game-studio`. For debugging:

- `game_flight_recorder`: the recorder's snapshot (up to 150 keyframes by default — 30 s at 5 Hz — last 80 events, anomalies, last 40 edits).
- `game_debug`: pause, `stepFrames` (1 to 120 frames, restoring the previous pause state), render flag bits (`shadows` 1,
  `mirrors` 2, `heat` 4), `recoreUrl` to hot-swap `core.wasm`, and `coreReverted` / `moverRecored` reporting.
- **"Settled" checks world streaming and blasts.** `game_wait_for {settled}`, `game_assert {settled}`, `game_status.settled`, and `goToLandmark` use `isWorldSettled()` (`world.stats.wanted === 0 && stale === 0 && ready > 0 && !engine.settling`), matching `test/kit.mjs` `still()`.
- **Verify what a tool says it did.** `game_world` `ignite`/`place` route through `engine.replayEdit` at `at`, record the edit in `engine.recorder`, and reject calls without `at`; `game_frame` `heat` redraws even when paused; Voxel Inspector converts metres↔cells for `engine.ground` and reports `topKind`; throwing extension collectors emit `collector-error` records; `core_reverted` / `engine.coreReverted` surfaces dropped `recore` builds; `game_worktree_verify` uses a bridge-lifetime scoped wasm token with `act` access, waits for workers to exercise the hot-swapped core before reporting `coreReverted`, routes `bodies*` (rebuilding `core.wasm`) and non-root plugin worktrees to their own preview server, and reports `moverRecored: false` on recore; `game_session_spawn` defaults `worktreePath` to the MCP checkout, refuses to silently serve main's `dist-sf` for a worktree without `engine/dist-sf`, and reports `servedFrom`, `settled`, and `settleError`; live-tab `game_assert` returns `passed: false` with `unsupported` when headless-only error flags are requested.
- `game_frame` with `mode: 'heat'` (march step count) or `'farIds'` (far building and face ids in false colour).
- `game_eval`: any JS on a headless session; only dotted paths and comparisons on a live tab.
- `game_record_start` / `game_record_stop`: WebM of the canvas, 5 to 60 fps.
- `game_assert`: no GPU faults, no critical anomalies, frame time, HUD clear of the body, no page, console or HTTP
  errors.
- In a live tab: F9 "Bug in View" (freeze, annotate, pick) and F10 "What Just Happened?" (30 s trace and a
  rolling 15 s clip).

## Switches that cut the picture into parts

- `engine.off` is a set of subsystem names checked each frame: `lights`, `taa`, `gi`, `restir`, `dynShadows`,
  `volClouds`, `froxelFog`, `water`, `grass`, `avbd`, `crumbs`, `billows`, `puffs`, `flames`, `postfx`,
  `people`, `pieces` and more. Add and remove names with `game_eval` to bisect a wrong picture or a stall by
  subsystem without a reload.
- URL flags do the same at boot: `?taa=0`, `?gi=0`, `?restir=0`, `?shadows=0`, `?mirrors=0`, `?heat=1`,
  `?flat=1`, `?scale=<n>` (locks dynamic resolution), `?ahead=0` (no pose extrapolation), `?people=0`,
  `?street=0`, `?fire=0`, `?ragdolls=0`, `?sound=0`, `?workers=<n>`, `?pool=<MiB>`, `?debug=1` (the corner HUD
  on `LOCAL` builds). The march's `PLAIN` bit turns off empty-air skipping, giving a slow reference picture.
- **Missing:** there is no 3D debug draw: no wireframes, colliders, contact points, normals, nav meshes or AABBs
  drawn over the game. Diagnose geometry with picks, `game_eval` reads and numbers until one exists.

## Perf Lab & causal anomaly ring (`guide/perf-lab.md`)

Run unified Perf Lab subcommands with `npm --prefix engine run -s perf -- <subcommand>` (see `engine/perf/cli.mjs` and `guide/perf-lab.md` for full flags):

- **Late-frame attribution (`engine/perf/autopsy.mjs`):** captures from `node engine/test/play-gate.mjs --trace <dir>` can be diagnosed offline with `autopsy <dir> --symbols <symbols> --dist <dist> --onsets --drill <fn>` (symbolicates Wasm frames via `engine/perf/wasm-symbols.mjs` / `engine/core/build.ts --symbols` and shows minified JS snippets from `--dist`).
- **Cross-thread stalls (`engine/perf/timeline.ts`):** `npm --prefix engine run -s perf -- timeline --autopsy <dir> --top 10 --out <trace.json>` puts the main thread, mover and paged workers and the GPU on one clock and ranks the longest paths between them; `--damage` and `--census` add captures of the same run.
- **In-play compile & cold-draw readiness (`engine/perf/readiness.mjs`):** `node engine/perf/readiness.mjs run --dist <dist>` sweeps weather/hour × drive cameras for `playCompilesStarted`, late compiles, and `cold_draw` gaps.
- **Shader variants & hygiene, no GPU (`engine/perf/shader-audit.ts`, `engine/perf/shader-lint.ts`):** `npm --prefix engine run -s perf -- shader-audit --pass all --bench-compile` finds redundant, unwarmed and slow-compiling pipelines (`--readiness <report.json>` names the cold ones); `npm --prefix engine run -s perf -- shader-lint --pass all --validate` checks struct layout, spill and NaN hazards, and that the WGSL compiles.
- **Unified JS/Wasm/GPU memory (`engine/perf/mem-ledger.mjs`):** `node engine/perf/mem-ledger.mjs run --profile phone --route tower --dist <dist>` attributes peak memory, drops, and leaks against phone and iOS budgets.
- **Field phones (`engine/perf/mobile-telemetry.ts`):** `npm --prefix engine run -s perf -- mobile-telemetry aggregate --group-by device` groups the reports that triage saved by tab kills, lost devices and memory, `regress` compares two commits, and `inspect-ios <file>` reads a Safari memory recording.
- **Demolition, physics & causal anomaly ring (`engine/perf/sim-lab.ts`, `engine/perf/sim-gate.ts`, `engine/perf/damage-latency.mjs`, `engine/page/anomalies.ts`):** `npm --prefix engine run -s perf -- sim-lab --scenario all --causes` runs the real native Rust `Bodies` + `Ground` + `Fire` + `Support` + `Far` loop on CPU with no browser or GPU and prints Pareto cause attribution; `npm --prefix engine run -s perf -- sim-gate` runs the <15 s CPU-only pre-GPU gate (Rust tests, native scenarios, `sleep-watch`, and `paged-turns`); `npm --prefix engine run -s perf -- damage run --scene drive --dist <dist> --impacts --transitions --causes` breaks down rocket hit-to-screen hops, post-impact support transitions, and Pareto causes; and enabling `bodies_anomalies_enable(1)` (`bodies_anomalies_count`, `bodies_anomalies_ptr`, decoded by `readAnomalies` in `engine/page/anomalies.ts`) records exact cause tags (`BLAST`, `POST_SOLVE_CRUSH`, `FIRE_BURN`, `RELEASE_TREE`, `FAR_RELEASE`, `SLEEP_CHECK`, etc.) for support reopenings, large solves, forced flushes, and `asleep_unsupported`.
- **GPU passes & shader ISA (`engine/perf/frame-lab.mjs`, `engine/perf/shader-isa.mjs`):** `node engine/perf/frame-lab.mjs bench --view clay-wide --pass march-shade --passes` (plus `ablate`/`inspect --passes`) isolates per-subpass GPU costs and pixel diffs on a frozen frame; `node engine/perf/shader-isa.mjs --pass marchShade` (with `--const`, `--replace`, `--matrix`) inspects Vulkan register/local-memory usage offline; `--from-frame <frame.json> --analyze-ir` does it for the shaders a frame ran, and counts spills. `npm --prefix engine run -s perf -- frame stats` and `npm --prefix engine run -s perf -- frame heatmap --kind steps --out <file.png>` show where the work is; `bench --cand-overlay` compares this checkout with a build. `npm --prefix engine run -s perf -- roofline --census <play.json>` scores each pass against bandwidth and budget.
- **Pixels & looks (`engine/perf/look-dev.ts`, `engine/perf/shader-qa.ts`):** `npm --prefix engine run -s perf -- frame pixel --view clay-wide --at-px X,Y` decodes one pixel's material, face, distance and shade class; `npm --prefix engine run -s perf -- look-dev capture --dist <dist> --out <dir>` then `npm --prefix engine run -s perf -- look-dev compare --base <dir> --cand <dir> --contact-sheet <sheet.png>` gates seven fixed shots; `npm --prefix engine run -s perf -- shader-qa run --dist <dist> --out <dir>` checks energy, exposure, shimmer and seams.
- **Shader hot-swap:** with `npm run dev` and a Studio page, saving a marcher shader swaps it live and keeps the old one if it fails to compile. `/__dev/shader-status` says whether the server is watching.
- **Paired A/B proof (`engine/perf/ab.mjs`):** `ab run --preset <preset> --base <base-dist> --cand <cand-dist> --pairs 3 --verbose` proves performance or memory fixes with statistical `SHIP`/`REJECT`/`INCONCLUSIVE` verdicts.

## Errors, panics and lost devices

- **JS errors.** The recorder listens to `error` and `unhandledrejection` and wraps `console.error`
  (`ensureConsoleErrorHook`, preserving `Error` stacks in `formatConsoleArg`; WebGPU-looking messages become
  critical). `frame()` calls `recorder.error(err, 'frame')` on every catch so each distinct frame error reaches the
  trace as a critical `runtime_error` with its stack (throttled per message), and keeps drawing; headless sessions
  also collect `pageerror`, console errors and failed requests.
- **Workers.** Sector makers and the mover are terminated and re-hired on `onerror`, on a `{ failed, stack }` reply
  (stacks capped at 2 KB), or when silent/stalled past their watchdog (`bay.ts` `share` pings each worker every
  second). `World.stats.lastFailure` records `{ cause, message, stack?, level?, sx?, sz? }`; shadow mover and
  street-face smoother losses are also counted in `mended()` with their last reason and emitted as `worker_lost`.
  `fineCoreStatus()` exposes `{ mode: 'wasm' | 'ts', error }` in trace diagnostics.
  A worker that dies over and over is a fault hidden by recovery: count `worker_lost`.
- **Wasm panics.** `engine/core/Cargo.toml` sets `panic = "abort"` and there is no panic hook anywhere in
  `engine/core`. A Rust panic reaches JS as `RuntimeError: unreachable` with no message, file or line. Workers
  catch it and are replaced; on the main thread `frame()` catches it and the instance carries on with whatever
  state the panic left half-written.
- **WebGPU.** `probe/gpu.ts` `openGpu` deduplicates repeated `uncapturederror` messages with `(xN)` repeat counts
  (capped at 64 unique entries) and `recorder.ts` emits `gpu_fault` events under the anomaly cooldown so a per-frame
  error cannot flood the 300-event ring. On `device.lost`, `main.ts` calls `recorder.deviceLost(info)`, which pushes
  a critical `gpu_fault`, leaves the crash breadcrumb marked `clean: false` with `lost` across Reload (`pagehide`),
  and flushes where an endpoint exists. Error scopes (`pushErrorScope`/`popErrorScope`) appear only in two tests
  (`deform.mjs`, `volumetric-bitmasks.mjs`), so a validation error at run time arrives later and names no pass.
- **Wasm memory views.** No view over `memory.buffer` is cached; each call site calls the growing export first
  and then makes a fresh view. `test/iphone-perf-fixes.mjs` checks that order in `tellCore` by reading the
  source. The rule and its traps are in `performance` (rule 9) and `rust-wasm-core`.

## Multiplayer

`engine/world.ts` runs one authoritative core and streams frames (`frames.ts`: `LOG`, `STATE`, `BODIES`, ...);
inside them `told.ts` records (`EDIT`, `BORN`, `GONE`, `MOVES`, `LIVE`, ...). `STATE` frames can be skipped when a
reader is over 1 MiB behind. **There is no state checksum** comparing a client with the world process; the only
join check compares the SF release string. A desync today is found by eye.

## Checks

- `npm run check` (`scripts/check.ts`, manifest `scripts/checks.ts`): repo-level checks; `--only`, `--ci`,
  `--webgl`, `--list`. It does not run the engine's checks.
- `cd engine && npm run check` (`engine/test/all.mjs`): `cargo test`, `tsc`, and the `test/*.mjs` list;
  `--changed` picks checks from `engine/test/changed.mjs` `RULES`; `--only a,b`. Drawing checks take a machine-wide
  GPU turn (`kit.mjs` `turn`); a drawing check that fails is run once more alone (the log says `again, alone: <name>`)
  and only the second result counts, so a flake shows only as that line. `npm run sf` and `npm run lobby` are separate suites.
- A new regression check is `engine/test/<slug>.mjs` registered in `all.mjs` `checks` (and in `changed.mjs` so
  `--changed` finds it). Good models: `crash-blackbox.mjs` (kills the renderer with CDP `Page.crash`, then checks
  what survived), `client-security.mjs` (decodes `told.ts` records and fails on the #215 value), `sf-look.mjs
  --only steady` (counts flickering pixels at night, #320).
- `engine/test/core-time.mjs` is a timing script with no assertions and is not in `all.mjs`; it guards nothing.

## Units when you read a trace

`engine.pose` and keyframe poses are metres; core, recorder vehicles, picks, rewind and `world.ts` are cells
(10 cm, `M = 10`). `G = 98.0` cells/s², `STEP = 1/120` s (`bodies.rs`). San Francisco's arrival is
`[516466.6, 859.8, 664022.6]` cells (`engine/sf/realm.json`), where an `f32` world coordinate moves in steps of
1/32 cell in x and 1/16 in z; bodies count from a floating `Origin` kept within `NEAR = 512` cells of what is
awake (#321, #331).

## Absences, as of 2026-12-01, and how to re-check them

What is missing cannot be bound to the code, so check it again before you rely on it. Each command prints
nothing while the absence still holds.

```sh
# A Rust panic hook
grep -rnE "set_hook|panic_hook" engine/core/src
# WebGPU error scopes at run time (two tests use them; the page and probe should not appear)
grep -rln pushErrorScope engine/page engine/probe
# A state checksum between client and world
grep -rniE "checksum|state_?hash" engine/world.ts engine/page/link.ts engine/page/told.ts
# 3D debug draw (wireframes, colliders, contacts)
grep -rniE "debug_?draw|wireframe|drawLine" engine/page --include=*.ts
# memory_pressure on Safari: main.ts gives the recorder no memory sampler
sed -n '/createRecorder({/,/^  })/p' games/voxels-world/places/sf/main.ts | grep -nE '^\s*memory\s*[:,(]'
```
