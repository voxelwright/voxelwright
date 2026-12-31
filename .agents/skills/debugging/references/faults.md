# Faults by class: recipes

Every quote is from a page listed in [../sources.md](../sources.md). Lines marked **Not verified** are recipes
from the sources that nobody has run in this repo yet; run one before relying on it, and move it out of that
section when it works.

## Timing faults and heisenbugs

- **Signs.** It goes away under a debugger, with logging, alone, or on a quiet machine; it appears only under
  load, after a background tab, on a phone, or one run in N.
- **Ties.** Two values compared that move separately each frame (TAA jitter against a fixed face, case 3). Find
  the comparison; give it a margin from the quantity's own precision (`fwidth`), not a magic epsilon.
- **Two writers.** One shared value set by two owners in one frame oscillates (case 5). Log every write with its
  caller for a few frames.
- **Clocks.** Watchdogs on `performance.now()` that do not know the tab was hidden (case 9). Anything that
  compares wall time across a pause.
- **Races between messages.** An `async onmessage` with no queue lets a second message overtake the first (#330).
  Log message order on both sides with a sequence number.
- **Making it fail.** Load the machine on purpose, shorten timeouts, or pause a worker; O'Callahan's chaos mode
  starves a few threads because "many of our intermittent test failures depend on CPU starvation". Count
  failures over N runs before and after a fix; one green run proves nothing.
- **Not on this machine during soaks.** Extra load shows up as `frame_stall` in whoever is recording. Use an
  isolated machine for load experiments.
- **Perf Lab attribution.** For `frame_stall` hitches, capture with `node engine/test/play-gate.mjs --trace <dir>` and diagnose with `autopsy <dir> --symbols <symbols> --dist <dist> --onsets --drill <fn>` (`engine/perf/autopsy.mjs`). For compile or `cold_draw` hitches, run `node engine/perf/readiness.mjs run --dist <dist>`. When the wait is on another thread, `npm --prefix engine run -s perf -- timeline --autopsy <dir>` shows the path across workers and GPU. Prove timing fixes with paired `ab run --verbose` (`guide/perf-lab.md`).

## WebGPU

- **What you get.** "an error message that shows up in the console that has no associated line number" (Jones).
  Ours goes `uncapturederror` → `gpu.faults` → `gpu_fault` anomaly, and console errors matching WebGPU words
  become critical `console_error`.
- **Check the shader without a GPU.** `npm --prefix engine run -s perf -- shader-lint --pass all --validate` compiles every engine pass offline and flags struct layouts and unguarded NaN sources.
- **Attribute it.** Wrap the suspect encoder or pass in `device.pushErrorScope('validation')` (or
  `'out-of-memory'`, `'internal'`); `popErrorScope()` resolves to "the first error captured in the scope, or null".
  Push and pop in the same synchronous stretch: across an `await`, scopes pop "effectively at random". Bisect by
  moving the scope. Only two tests use scopes today; add them in the hunt, not in the frame loop.
- **Labels.** Give every buffer, texture and pipeline a `label`, and wrap passes in `pushDebugGroup`/`popDebugGroup`.
  These reach the error text and native tools; Jones says to keep them in release builds. PR #284 labelled the
  timestamp readback buffers for this reason.
- **Device loss.** `info.reason` is only `'destroyed'` or `'unknown'`; "You should not try parsing the message
  string". Chrome's GPU watchdog kills the process when the driver takes "10 seconds or so". A device can come back
  already lost: "calling adapter.requestDevice() on an adapter that was consumed or expired will return a lost
  device", so request a fresh adapter first. We do not recreate the device; `main.ts` stops drawing and shows a
  card.
- **Our device losses so far.** A test-rig tmpfs quota crashed Chromium's GPU process (case 6, read the coredump);
  timestamp queries on ReSTIR's passes on a busy Mac (case 7, trigger removed, cause unknown). Read the GPU
  process's crash before blaming the page.
- **Testing loss handling.** `device.destroy()` (but it "unmaps mapped buffers, while a real device loss will
  not"), or open `about:gpucrash` in another tab in Chrome.
- **Is WebGPU even on?** `chrome://gpu` should say "WebGPU: Hardware accelerated". On Linux, Chrome needs
  `#enable-unsafe-webgpu` and `#enable-vulkan`. Software rendering changes timing and memory faults.
- **Wrong pictures.** Use `game_frame` `heat` (march step count) and `farIds`; switch passes off with `engine.off`
  one at a time; pin resolution with `?scale=`; turn off TAA (`?taa=0`) to separate a temporal fault from a
  spatial one; the march's `PLAIN` bit gives a slow reference. Compare at full size, same camera, before and after.
- **Slow passes & register pressure.** Use `node engine/perf/frame-lab.mjs bench --view clay-wide --pass march-shade --passes` (and `ablate` / `inspect --passes`) for frozen-frame subpass GPU costs and pixel oracles, `node engine/perf/shader-isa.mjs --pass marchShade` (`--const`, `--replace`, `--matrix`) for offline Vulkan register/local-memory deltas, and `node engine/perf/readiness.mjs run --dist <dist>` for in-play compile stalls.

## Wasm

- **Panics.** "Without console_error_panic_hook you just get something like RuntimeError: Unreachable executed."
  A hook set with `std::panic::set_hook` gets "the payload passed to panic! and the source code location", and "will
  run with both the aborting and unwinding runtimes". Workers catch the trap and are re-hired; `mover.ts`'s comment
  assumes the cause is memory. Count `worker_lost` before believing that.
- **Memory views.** "Every call to grow will detach any references to the old buffer, even for grow(0)!"; a
  detached buffer has `byteLength` zero. Our convention: call the export that may grow first, then make a fresh
  view, and copy out what must outlive the call. Arguments evaluate left to right, so
  `new Float32Array(core.memory.buffer, core.room(n), n)` reads the buffer *before* `room` grows it.
- **Wrong type over the right bytes.** `told.ts` reads one word buffer through `Int32`/`Uint32` and `Float32`
  views; using the wrong one gives tiny denormals for small integers (case 2) or huge integers for floats. Decode
  every record field with the writer's type, and test the decode with known values.
- **After a trap.** The instance's state may be half-written. On the main thread nothing reinstantiates it, so
  any reading after a trap is suspect.
- **Core profiling & physics cause attribution.** Build with `node engine/core/build.ts --release --symbols` so `engine/perf/autopsy.mjs` resolves `wasm-function[N]` frames to Rust symbols (`engine/perf/wasm-symbols.mjs`). For fast CPU-only demolition, support-reopening, `paged_stall`, and `asleep_unsupported` diagnosis, run `npm --prefix engine run -s perf -- sim-lab --scenario all --causes` and `npm --prefix engine run -s perf -- sim-gate` (pre-GPU CPU gate), inspect `bodies_anomalies_*` via `engine/page/anomalies.ts`, and verify end-to-end hit latency and causes with `npm --prefix engine run -s perf -- damage run --scene drive --dist <dist> --impacts --transitions --causes`.
- **Not verified.** A panic hook for our core. `engine/core` has no dependencies and the page instantiates it
  with an empty import object (`bay.ts`: `instantiateStreaming(fetch(url), {})`), so `console_error_panic_hook`,
  which logs through JS, does not fit as is. A hook that writes the message and location into a static buffer
  read through an export would. Also unverified here: DWARF debugging of our wasm in Chrome. DevTools can step
  through source with DWARF info and "C/C++ DevTools Support (DWARF)" extension; whether that works for our
  Rust build, and at what size, is untested.

## Phones

- **The limit.** The iPhone tab's WebContent process dies at 2048 MB, with WebGPU memory counted in it
  (`webkit-footprint`). Nothing is thrown; the page reloads.
- **What survives.** The crash breadcrumb (`vw.crashbox.v1`), every 2 s and on notable events; the next boot
  reports `unclean_exit` with memory, counts and the last 20 events (#296).
- **Reproduce in desktop Chrome.** `node engine/perf/mem-ledger.mjs run --profile phone --route tower --dist <dist>` attributes peak JS/Wasm/GPU memory and leaks against phone/iOS caps; `engine/test/phone-memory.mjs`, `drive-soak.mjs`, `chaos-soak.mjs` (seeded), and `replay-session.mjs` cover soak/breadcrumb repro; prove phone memory fixes with paired `ab run --preset phone-tower --verbose` (`guide/perf-lab.md`). The old scripted test passed while the phone died; prefer the plain drive.
- **Which phones, since when.** `npm --prefix engine run -s perf -- mobile-telemetry aggregate --group-by device` and `npm --prefix engine run -s perf -- mobile-telemetry regress` read the triaged reports; `npm --prefix engine run -s perf -- mobile-telemetry playbook` says how to record memory on a real iPhone.
- **Phone-only timing.** iOS waits on the swapchain inside `getCurrentTexture()`/`submit()` (case 4), and its
  `timestamp-query` is not trusted (`raw-webgpu`). Read `presentWaitMs`, not `cpuMs`, for that wait.
- **Blind spots.** `performance.memory` is absent on Safari (though `memory_pressure` still watches `crashState` WASM + GPU ledger budgets). Desktop emulation does not reproduce jetsam; the owner's
  phone is the final check, so batch that ask.

## Multiplayer desync

- **Our model.** One world process (`engine/world.ts`) decides; clients apply frames. `STATE` frames may be
  skipped when a reader is over 1 MiB behind; `LOG` frames are reliable. Body motion is not bit-identical across
  machines (`bodies.rs` header), which is fine because state is sent.
- **What desync means for us.** A client showing something the world did not decide: a page deciding gameplay
  from its own simulation, a dropped `LOG` record, a decode error, or extrapolation that never converges.
- **Hunting it.** Fiedler: "you'll spend a lot of time tracking down sources of extrapolation divergence and
  pops". Riot logged hierarchical state "only on frames where the value changes" and diffed to the first
  divergence, because "the game state will quickly diverge into chaos after a single divergence". Supreme
  Commander hashed the whole state once a second, and a desync was found by "a binary search of printf-ing the
  current memory hash as the state is walked". For us: log, per frame, the records the client applied and the
  records the world sent, with sequence numbers; diff; start at the first difference.
- **Common causes from those studios.** Uninitialised values (Riot's 1-in-5,000 game bug went to 100% repro once
  the uninitialised floats were set to `FLT_MAX`; Forrest Smith: "one of the most common cases is an uninitialized
  variable"); dangling pointers reused by the allocator; randomness inside the solver (Fiedler's example: the
  Open Dynamics Engine "uses a random number generator inside its solver to randomize the order of constraint
  processing"). In Rust, uninitialised memory needs `unsafe`; look there and at JS-side buffers
  reused without clearing.
- **Debuggers time out connections.** Factorio: "placing a breakpoint stops the game, messes up the timers and
  usually times out the connection." Log; do not break.
- **Missing.** No checksum exists between client and world (re-check grep in [tools.md](tools.md)).

## Determinism, briefly

`simulation-numerics` owns this. For debugging: Dawson, "If your code diverges when running the same binary on
identical processors then, unless you've got a suspicious printer driver, you might want to look for bugs
elsewhere in your code instead of always blaming IEEE-754." Two runs of the same build on the same machine that
differ point to time, order or uninitialised state, not to floats.
