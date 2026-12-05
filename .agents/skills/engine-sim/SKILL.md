---
name: engine-sim
description: Ange Yaghi's engine-sim (MIT), kept in tools/engine-sim and used to render each combustion car's engine sound (#715). Versions, the headless Linux build, engine-sim-render and its traps (the dyno holds whichever way the crank turns), writing a .mr engine, how renders become the game's loops (engine/sound/engine-loops.mjs, engine/page/sound/sim-engine.ts) and how they are checked. Load before changing tools/engine-sim, writing or tuning a car's engine, rebuilding the engine loops, or porting the simulator.
---

# engine-sim

Version 1, December 5, 2026 (#715). Verified on knz-omarchy (Arch, GCC, x86-64).

## What we have

- **Upstream**: github.com/ange-yaghi/engine-sim at `85f7c3b` (2023-01-22), MIT, Copyright 2022 AngeTheGreat. Submodules kept: csv-io `2112c55`, simple-2d-constraint-solver `e009f4f`, piranha `432f0b1` (GitHub says MIT; ships no LICENSE file). Dropped: delta-studio, direct-to-video, Discord, the Windows UI, the art folder, `assets/sound-library` (unused by the scripts; `es/sound-library` is the one the `.mr` files load).
- The author calls this public version older than an already old release. The newer community edition (github.com/Engine-Simulator/engine-sim-community-edition) has no licence in its API metadata; do not copy from it without one.
- Commit `1712ba9c` is upstream unchanged; every later change under `tools/engine-sim` is ours. `tools/engine-sim/README.md` lists them and credits him. CREDITS.md and NOTICE carry the credit.

## Build (measured)

```sh
uvx cmake -S tools/engine-sim -B tools/engine-sim/build
uvx cmake --build tools/engine-sim/build -j 24
```

Needs GCC (C++17), flex and bison; no Boost. About 40 s cold on 32 cores. Our port changes: `__forceinline` defined for GCC, in-class template specialisations turned into `if constexpr`, `extern constexpr` into `inline constexpr`, `__int64` into `long long`, backslash includes, `GasSystem::Mix` moved to namespace scope (`GasMix`) so `const Mix &mix = {}` defaults compile, `-Wno-changes-meaning` for members named like their types.

## engine-sim-render

`build/engine-sim-render <engine.mr> --out <dir> --points rpm:throttle,... [--seconds s] [--warmup s] [--sweep rpm0:rpm1:throttle] [--seed n] [--gain g] [--frequency hz]`

- The `.mr` must define a public node named `main` that calls `set_engine(...)` and optionally `set_vehicle(...)` and `set_transmission(...)`; the renderer writes a wrapper that imports it and calls `main()`. Search paths: `es/`, the file's own folder, `assets/`.
- Each point: a fresh `Simulator`, crank seeded at the target speed, dyno enabled with hold at that rpm, ignition on, `setSpeedControl(throttle)`, frames of exactly `frequency/100` steps (`Simulator::startFixedFrame`), audio rendered on the same thread (`Synthesizer::renderOffline`) with no leveller. Writes mono float32 44.1 kHz, prints peak and rms.
- **Deterministic**: same arguments, same bytes (checked with `cmp`). `rand()` is seeded per point.
- **Speed**: a six at its 10 kHz simulation frequency renders about 1.7x real time on one core; `engine-loops.mjs` runs one process per point, so a whole car (about 20 loops) takes about 6 s on 32 cores.
- **Trap, fixed (found by a profile agent)**: `dynamometer.cpp` holds whichever way the crank already spins, and engines run with `v_theta < 0`. Started from rest the dyno held `+rpm`: the engine ran backwards, a closed throttle pumped exhaust into the intake at 8 atm and was 12x louder than wide open. The renderer now seeds every crankshaft at `-rpm` first. Any new driver of the simulator must do the same.
- Levels are raw simulator units (rms 1e3 to 1e6); only ratios between points of one engine mean anything. The upstream app hides this with an automatic leveller.
- **Trap, fixed**: the compiled `Engine` keeps its gas (plenum, runners, exhaust) from one simulator to the next, so a second point in one run started from the first one's pressures. A multi-point run now re-runs itself once per point (`/proc/self/exe`); `3000:1,1000:0` gives the same `1000:0` file byte for byte as `1000:0` alone.
- **Warmup**: a closed throttle at 1000 rpm or below needs about 4 s to pump the plenum down (0.2 to 0.5 atm); `engine-loops.mjs` warms those points 4.5 s, the rest 1.5 s.
- 2JZ at 3000 rpm after the fix: wide open 24 dB over throttle 0, both steady. Firing peaks land exactly at rpm/60 x cylinders/2.

## Writing an engine (what the three profile lanes measured, December 5, 2026)

- Timbre comes from the exhaust impulse response, the pipe layout and how freely the primaries flow. `hf_gain` only scales level; `noise` did nothing audible; `jitter` (0.2 to 0.3) is the roughness and brightness knob.
- The impulse responses in `es/sound-library` swing 10 to 15 dB within an octave, so loudness against rpm follows the response more than the engine. The loop builder sets each loop's level by design, so dips in raw level do not reach the game.
- Bank-to-bank differences make burble: unequal primary lengths (the boxer's left bank 0.7 m longer) or a different pipe per bank (the big-block) put energy on half orders; identical banks and a shared bright response (the flat-plane V8) cancel into a clean firing order.
- Runner and passage volume set how quiet the overrun is: with a 150 mm passage to the B58's turbine, overrun at 5000 rpm was as loud as full load.
- `off` other than 0 makes idle almost as loud as wide open (0.01 throttle was 1.6 dB under at 650 rpm); all eight engines use 0.
- No boost and no CVT: engine-sim has no turbo model and the gearbox is a list of gears (the dyno holds rpm, so it does not matter for loops).
- Community engines are at catalog.engine-sim.parts (`/api/parts/<id>` serves the `.mr`). None states a licence; use them for cross-checking numbers only and credit what was looked at.

## From renders to the game

- `tools/engine-sim/engines/voxelwright/profiles.json`: per engine `id`, `cars`, `match` (regex on the car's lower-case name), `mr`, `cylinders`, `stroke`, `idle`, `redline`, optional `off` (off-load throttle, default 0) and `gain`; `fallback` for made cars.
- `node engine/sound/engine-loops.mjs [--only id] [--keep dir] [--profiles f --pack dir]`: rpm ladder with rungs at most 1.28x apart, on and off load; loops of whole 720-degree cycles near 1.2 s with a 30 ms equal-power fold; designed loudness (-27 dB idle to -17 dB redline RMS on load, 8 dB less off load); each loop tiled twice in one 80 kbps mono MP3 per engine, the loop window starting half a loop in so an MP3 decoder's offset cannot break the seam. Writes `manifest.json` `engines` and `engineFallback`.
- `engine/page/sound/sim-engine.ts`: all loops of the chosen engine run from the start at gain 0; the two rungs either side of the rpm sound, bent by at most about 13%, weighted equal-power by log rpm; on/off load crossfaded by the game's load (0.12 to 0.5). `ai.ts` owns it (`engineCar(name)`, `simEngine`), and while it is live the shared `engine`/`engine_high` beds and the synth engine are silent.
- `node engine/test/engine-loops.mjs [--node-only]`: each loop puts at least 6 dB more on the harmonics of its own cycle (rpm/120 for a four-stroke) than halfway between them, and 6 dB more than the same comb a semitone off (`comb()`; real loops 10 to 33 dB, a semitone off 5 dB or less). The firing frequency itself is no test: a single at idle fires at 13 Hz and is heard by its harmonics, and an unequal-header boxer leads on half orders. Also no seam click (second difference at the junction under 3x the loop's 99.9th percentile), the window periodic (under -12 dB), levels and ordering; then in Chrome the page's own output at two rpm per car. Eight engines, 156 loops, 3.6 MB: seams 0.0 to 0.6x, wraps -17 to -59 dB.

## Not built, not verified

- Nothing is simulated live: the loops are fixed renders. A live engine (a Rust/Wasm port in the AudioWorklet) is the next step if the loops prove too static; see #715 for the review's cost measurements.
- No transients: no rev-up flare, no shift cut beyond the game's own shift sound; turbo whoosh and blow-off are the existing `turbo` bed and pops.
- Nobody here has listened to the result. Owner judges by ear beside recordings of the real engines.

## Refresh when

The upstream or community edition is re-synced, the renderer's control changes, `engine-loops.mjs` changes its ladder, loop or level rules, or a listening session overturns a choice here.
