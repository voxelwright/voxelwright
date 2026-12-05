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

`build/engine-sim-render <engine.mr> --out <dir> --points rpm:throttle,... [--seconds s] [--warmup s] [--sweep rpm0:rpm1:throttle] [--seed n] [--gain g] [--frequency hz] [--raw]`

- **Output level**: WAVs are scaled to a -12 dBFS peak unless `--raw`; the printed peak and rms are always raw. Raw units reach millions, and a raw float WAV played as it is clips to a full-scale square wave: one handed to the owner to listen to nearly deafened him on earphones (#715). Only tools that level the file themselves pass `--raw` (`engine-loops.mjs` does). Measure any audio file before handing it to a person (`ffmpeg -af volumedetect`); `engine-loops.mjs` checks the renderer's default level.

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

- Timbre comes from the exhaust impulse response, the pipe layout and how freely the primaries flow. `hf_gain` only scales level and `noise` did nothing audible at the hf_gain they used (see the synth formula below); `jitter` (0.2 to 0.3) is the roughness and brightness knob.
- The impulse responses in `es/sound-library` swing 10 to 15 dB within an octave, so loudness against rpm follows the response more than the engine. The loop builder sets each loop's level by design, so dips in raw level do not reach the game.
- Bank-to-bank differences make burble: unequal primary lengths (the boxer's left bank 0.7 m longer) or a different pipe per bank (the big-block) put energy on half orders; identical banks and a shared bright response (the flat-plane V8) cancel into a clean firing order.
- Runner and passage volume set how quiet the overrun is: with a 150 mm passage to the B58's turbine, overrun at 5000 rpm was as loud as full load.
- `off` other than 0 makes idle almost as loud as wide open (0.01 throttle was 1.6 dB under at 650 rpm); all eight engines use 0.
- No boost and no CVT: engine-sim has no turbo model and the gearbox is a list of gears (the dyno holds rpm, so it does not matter for loops).
- Second tuning lane (moped, coupe, truck): the silencer's volume changes nothing (4 L to 0.8 L gave identical numbers; the sound is taken from the runners and primaries); `hf_gain` past about 0.002 adds under 1 dB of treble; the noise that low `hf_gain` lets through is strongest at idle, where the harmonics check's semitone-off test is tightest (a V8's idle harmonics are 7.5 Hz apart), so a noisier engine fails at idle first. Shorter primaries and a less muffled impulse response brightened the moped by about 20 dB above 300 Hz.
- Community engines are at catalog.engine-sim.parts (`/api/parts/<id>` serves the `.mr`). None states a licence; use them for cross-checking numbers only and credit what was looked at.

## From renders to the game

- `tools/engine-sim/engines/voxelwright/profiles.json`: per engine `id`, `cars`, `match` (regex on the car's lower-case name), `mr`, `cylinders`, `stroke`, `idle`, `redline`, optional `off` (off-load throttle, default 0) and `gain`; `fallback` for made cars.
- `node engine/sound/engine-loops.mjs [--only id] [--keep dir] [--profiles f --pack dir]`: rpm ladder with rungs at most 1.28x apart, on and off load; loops of whole 720-degree cycles near 1.2 s with a 30 ms equal-power fold; designed loudness (-27 dB idle to -17 dB redline RMS on load; off load 4 dB less at idle, 8 at redline); each loop tiled twice in one 80 kbps mono MP3 per engine, the loop window starting half a loop in so an MP3 decoder's offset cannot break the seam. Writes `manifest.json` `engines` and `engineFallback`.
- Player: `engine/page/sound/sim-engine.ts` cuts each loop window from the decoded file and posts them to `dsp.ts` `EngineLoops` (worklet `village-engine`). Every rung reads at `((phase + shift) mod cycles) * samplesPerCycle` from one engine phase, so pitch is exact at any rpm and nothing drifts; rungs are crossfaded by amplitude (`1 - t`, `t` on log rpm); on/off load equal power by throttle (`throttleOf`: game load 0.12 to 0.5), eased 60 ms. `load()` finds each rung's `shift` by circular cross-correlation of 512-point mean-cycle templates with the rung below (off load anchored to on load), in the page, so an MP3 decoder's offset cannot misalign rungs. **Why**: independent loops at random phases cancelled by up to 17.5 dB where two rungs overlap, different every drive (independent listen, #715); equal power on aligned rungs overshoots +3 dB. Off unless the page has `?engines=sim` (`sound({ simEngines })`; owner, December 5, 2026: right as a simulation, far from a real engine). `ai.ts` owns it (`engineCar(name)`, `simEngine`), and while it is live the shared `engine`/`engine_high` beds and the synth engine are silent.
- The synth's output per exhaust is `hf_gain * d(pressure)/dt + (1 - hf_gain) * pressure * noise_mix`, with the derivative scaled by the sample rate. At `hf_gain` 0.005 the derivative is about 6x the pressure term at 200 Hz, so `noise` is inaudible and `hf_gain` only scales level; lower `hf_gain` (0.0005 to 0.002) to let the noisy pressure term through.
- `node engine/test/engine-loops.mjs [--node-only]`: each loop puts at least 6 dB more on the harmonics of its own cycle (rpm/120 for a four-stroke) than halfway between them, and 6 dB more than the same comb a semitone off (`comb()`; real loops 10 to 33 dB, a semitone off 5 dB or less). The firing frequency itself is no test: a single at idle fires at 13 Hz and is heard by its harmonics, and an unequal-header boxer leads on half orders. Also no seam click (second difference at the junction under 3x the loop's 99.9th percentile), the window periodic (under -12 dB), levels and ordering; then in Chrome the page's own output at two rpm per car. Then the player (`EngineLoops` itself, in Node) between every pair of rungs at three random start phases: level within 3 dB of the rungs' own (measured -2.2 to +0.1), and a negative control that scrambles the shifts must fail (-5 to -14 dB). Eight engines, 156 loops, 3.6 MB: seams 0.0 to 0.6x, wraps -17 to -59 dB.

## Not built, not verified

- Nothing is simulated live: the loops are fixed renders. A live engine (a Rust/Wasm port in the AudioWorklet) is the next step if the loops prove too static; see #715 for the review's cost measurements.
- No transients: no rev-up flare, no shift cut beyond the game's own shift sound; turbo whoosh and blow-off are the existing `turbo` bed and pops.
- Nobody here has listened to the result. Owner judges by ear beside recordings of the real engines.

## Refresh when

The upstream or community edition is re-synced, the renderer's control changes, `engine-loops.mjs` changes its ladder, loop or level rules, or a listening session overturns a choice here.
