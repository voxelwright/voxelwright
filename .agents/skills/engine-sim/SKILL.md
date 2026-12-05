---
name: engine-sim
description: Ange Yaghi's engine-sim (MIT), kept in tools/engine-sim and used to render each combustion car's engine sound (#715). Versions, the headless Linux build, engine-sim-render and its traps (the dyno holds whichever way the crank turns), what we changed in the simulator so it sounds like an engine (burns that differ, the tailpipe sound model, soft and free loads) and how that was measured against recordings, writing a .mr engine, how renders become the game's loops (engine/sound/engine-loops.mjs, engine/page/sound/sim-engine.ts) and how they are checked. Load before changing tools/engine-sim, writing or tuning a car's engine, rebuilding the engine loops, or porting the simulator.
---

# engine-sim

Version 2, December 5, 2026 (#715). Verified on knz-omarchy (Arch, GCC, x86-64).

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

`build/engine-sim-render <engine.mr> --out <dir> --points rpm:throttle,... [--seconds s] [--warmup s] [--settle s] [--load soft|free|hold] [--sweep rpm0:rpm1:throttle] [--seed n] [--gain g] [--frequency hz] [--input-lowpass hz] [--trace] [--probe s] [--raw]`

- **Load** (`--load`, #715): what keeps the engine at its speed while it is recorded.
  - `soft` (default): the engine drives a car that keeps its speed, through a driveline that twists (a spring and damper at 6 Hz, damping 0.5, on the dyno's new torque control). The mean speed holds; the crank speeds up at each firing and gives with each burn (B58 at 4,500 rpm: cycles 4,491 to 4,510).
  - `free`: the engine idles by itself. Under the clamp the renderer first opens the throttle until the clamp carries no torque, then lets go and a slow governor trims the throttle (gain 1.5, rate 0.5 a second, on the log of the opening). Needs `--warmup 8`. An engine whose shut plate still passes too much air keeps the brake it leaned on at hand-over.
  - `hold`: upstream's rigid clamp at exactly `rpm`; sweeps always use it. Every cycle then starts at the same crank speed, which no engine does.
- **Beside each WAV** it writes `<name>.json`: the mean rpm it turned at, the slowest and fastest cycle, burns, partial burns, misfires, the mean work of a burn and its coefficient of variation, and `marks`, the audio sample at which each 720-degree cycle began. `--trace` adds one CSV row a spark; `--probe s` every step of the first `s` seconds (pressures and flows along the exhaust).

- **Output level**: WAVs are scaled to a -12 dBFS peak unless `--raw`; the printed peak and rms are always raw. Raw units reach millions, and a raw float WAV played as it is clips to a full-scale square wave: one handed to the owner to listen to nearly deafened him on earphones (#715). Only tools that level the file themselves pass `--raw` (`engine-loops.mjs` does). Measure any audio file before handing it to a person (`ffmpeg -af volumedetect`); `engine-loops.mjs` checks the renderer's default level.

- The `.mr` must define a public node named `main` that calls `set_engine(...)` and optionally `set_vehicle(...)` and `set_transmission(...)`; the renderer writes a wrapper that imports it and calls `main()`. Search paths: `es/`, the file's own folder, `assets/`.
- Each point: a fresh `Simulator`, crank seeded at the target speed, dyno enabled with hold at that rpm for the warm-up (then the load above takes over, a `--settle` second before recording), ignition on, `setSpeedControl(throttle)`, frames of exactly `frequency/100` steps (`Simulator::startFixedFrame`), audio rendered on the same thread (`Synthesizer::renderOffline`) with no leveller. Writes mono float32 44.1 kHz, prints peak and rms.
- **Deterministic**: same arguments, same bytes (checked with `cmp` at idle, 1,500 and 4,500 rpm). The burns and the hiss draw from generators of their own (`include/seeded_random.h`, splitmix64, no libm), seeded from `--seed` and the cylinder or exhaust, so one part's draws never shift another's; `rand()` is still seeded per point for upstream's noise.
- **Speed**: a six at its 10 kHz simulation frequency renders about 1.7x real time on one core; `engine-loops.mjs` runs one process per point, so a whole car (about 20 loops) takes about 6 s on 32 cores.
- **Trap, fixed (found by a profile agent)**: `dynamometer.cpp` holds whichever way the crank already spins, and engines run with `v_theta < 0`. Started from rest the dyno held `+rpm`: the engine ran backwards, a closed throttle pumped exhaust into the intake at 8 atm and was 12x louder than wide open. The renderer now seeds every crankshaft at `-rpm` first. Any new driver of the simulator must do the same.
- Levels are raw simulator units (rms 1e3 to 1e6); only ratios between points of one engine mean anything. The upstream app hides this with an automatic leveller.
- **Trap, fixed**: the compiled `Engine` keeps its gas (plenum, runners, exhaust) from one simulator to the next, so a second point in one run started from the first one's pressures. A multi-point run now re-runs itself once per point (`/proc/self/exe`); `3000:1,1000:0` gives the same `1000:0` file byte for byte as `1000:0` alone.
- **Warmup**: a closed throttle at 1000 rpm or below needs about 4 s to pump the plenum down (0.2 to 0.5 atm); `engine-loops.mjs` warms those points 4.5 s, the rest 1.5 s.
- 2JZ at 3000 rpm after the fix: wide open 24 dB over throttle 0, both steady. Firing peaks land exactly at rpm/60 x cylinders/2.

## What makes it sound like an engine (#715, measured December 5, 2026)

The owner's verdict on the first renders: right as a simulation, not even close to a real engine. What the measurements showed, and what we changed in the simulator itself.

**The yardstick.** Three numbers, from a recording or a render: (a) normalised autocorrelation at lags of 1, 2, 3, N (one cycle of an N-cylinder), 2N and 4N firings; (b) energy on the harmonics of the cycle against halfway between them, by band (40 to 300 Hz, 300 Hz to 1 kHz, 1 to 4 kHz); (c) octave-band levels against the whole.

- Check a reference before aiming at it. The first clip handed over as "a real idle" was an engine slowing down (710 to 661 rpm, 12 dB quieter over the window); its 0.51 one cycle later was mostly drift. A 3% drift put on our own render gave 0.43.
- Steady real idles (three public-domain recordings, exhaust side): one cycle later 0.82 to 0.93, two cycles 0.70 to 0.88, four cycles 0.44 to 0.82; cycle speed wanders 0.5 to 1%; harmonics over gaps 0 to 23 dB overall and 0 to 9 dB from 300 Hz to 1 kHz (nearly noise there); 2 kHz band -24 to -28 dB of the whole, 4 kHz -28 to -35, 8 kHz -32 to -39.
- What moves (a): scatter in the pulses' size barely does (20% gave 0.94, flat with lag); a 1% wander in speed gives the fall with lag; added noise gives a flat drop, which is hiss, not life.
- There is no steady recording of a loaded engine here. Four recordings of revving engines differ by 25 dB among themselves above 2 kHz (2 kHz band -12 to -37 dB), so on-load points are judged by octave bands inside that spread, and stay unreferenced for (a) and (b).

**Before** (upstream's sound path, rigid hold): idle 0.96 to 0.99 at every lag, harmonics 26 to 29 dB over the gaps (26 dB from 300 Hz to 1 kHz); and the B58's "idle" was not burning (below).

**Burns that differ** (`CombustionChamber::ignite`, constants in `combustion_chamber.h`). Each spark draws, from the chamber's own generator: the flame speed (log-normal, deviation 0.02 for a clean charge to 0.04 at the dilution limit), a wait before the kernel takes (mean 0.02 to 0.15 ms), a partial burn (the flame quenches at 25 to 85% burned) and a misfire, all scaled by how much burned gas is in the charge and by the fuel's `cyclic_variation` and `misfire`. A tenth of upstream's own efficiency draw is kept (alone it scattered idle work by a quarter).
- In this simulator the burned-gas share is 0.5 to 0.6 at idle and 0.01 at full throttle, so "instability" runs from 0 at 0.10 to 1 at 0.80.
- Result: work of a burn varies 5.3% at idle and 1.3 to 2.3% under load (Heywood 9.4: 5 to 15%, 1 to 3%); a free idle turns within 1% of its mean and measures 0.87 to 0.91 one cycle later over six seeds. Half as much scatter again (0.06, 0.2 ms, a quarter) wandered 2% and measured 0.65 to 0.76: too rough.
- One misfire at idle costs about 7% of the speed for a second. A healthy engine's chances are set so it stumbles about twice a minute at idle and never under load.

**Sparks no longer lost** (`IgnitionModule::update`). Upstream tested whether the spark's angle lay between the last step's crank angle and this one's; the advance moves with speed, so the angle could step back across the boundary and never fire: about one burn in 330 at 4,500 rpm once the crank is free to vary (a 2% dip and a thump every second or so; never under the rigid hold, which is why nobody saw it). Each plug now tracks how far the crank is past its own angle and fires when that wraps.

**The sound a tailpipe radiates** (`PistonEngineSimulator::writeTailpipeToSynthesizer`, engine input `tailpipe` above 0). Upstream's path (1600 x header pressure, `hf_gain`, `noise`, `jitter`) differentiates the header pressure, which at a firing idle is step-to-step chatter: hash. The new path is in pascals a metre from the pipe:
- the collector's outflow as a simple source, rho / (2 pi d) x dQ/dt (Jones 1978): the low, smooth part;
- each exhaust valve's own flow reaching the pipe's end as a wave, delayed by its header and less `silencer_loss` dB (default 15): the edge under load. A lumped collector loses 6 dB an octave for ever, a real silencer a bounded amount; without this term 4,500 rpm was nearly a sine (1 kHz band -41 dB; with it -18);
- the valve jets' broadband noise (Lighthill, efficiency 1e-4 x Mach^5, Mach capped at 1.4), times `flow_noise` (default 0.5), made in the synthesizer at the audio rate from its own generator, in a burst each firing. Idle hiss is weak and full-throttle hiss strong because the jet is slow at idle and supersonic under load.
- `hf_gain`, `noise` and `jitter` are unused when `tailpipe` is above 0. `tailpipe: 0` (the default) is upstream's path, which seven engines still use.
- The exhaust's impulse response colours the hiss: `minimal_muffling_03` lifts the 4 kHz band about 6 dB over 2 kHz and drops 8 kHz about 13 dB under 4 kHz. The top octave is still about 7 dB under the recordings.
- The 1.9 kHz input low-pass stays: the recordings' harmonics are resolved only to about 2 kHz, and the hiss is added after it.

**B58 after** (decoded loops, as the game plays them; before in brackets): idle one cycle later 0.85 (0.98), two cycles 0.63 (0.98), four 0.40 (0.98); harmonics 16 dB over the gaps overall (25) and -3 dB from 300 Hz to 1 kHz (26); above 2 kHz -29 dB (-19). On load (a) stays flat (0.96 to 0.99 at 1,326 and 1,682 rpm; 0.90 to 0.97 at 4,352) and the harmonics come down a little (29 to 21 dB, 32 to 31, 36 to 33); the change on load is in the bands: the 1 kHz hole and 4 kHz hash of upstream's path are gone.

**Traps met.**
- The B58's idle never fired: engine-sim's idle circuit (`idle_flow_rate` with the plate shut) feeds a mixture outside the range `ignite()` accepts, so the shipped idle and off-load loops were a motored engine. Idle air must come past the plate (`idle_throttle_plate_position` just under 1, `idle_flow_rate: k_carb(0.0)`). Check `burns` and `workJ` in the sidecar.
- Six of the other seven engines idle fast with the plate shut (their leak passes too much air: the kart 2,487 rpm for 1,600), the moped's free idle stalls with the hand-over brake, and the kart does no work at full throttle and 1,600 rpm under the soft load. They stay on `hold` until each is tuned.
- The scratch folder is a tmpfs with a quota shared by every session; renders fill it. When it is full the renderer writes empty files and reports that the `.mr` "set no engine". Keep renders short and delete them.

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

- `tools/engine-sim/engines/voxelwright/profiles.json`: per engine `id`, `cars`, `match` (regex on the car's lower-case name), `mr`, `cylinders`, `stroke`, `idle`, `redline`, optional `off` (off-load throttle, default 0) and `gain`; optional `load` (`soft`; default `hold`) and `free_idle` (the off-load loop at idle is the engine idling by itself); `fallback` for made cars. Only the B58 has `load: soft` and `free_idle` so far.
- `node engine/sound/engine-loops.mjs [--only id] [--keep dir] [--profiles f --pack dir]`: rpm ladder with rungs at most 1.28x apart, on and off load; loops of whole 720-degree cycles near 1.2 s (4 s for a free idle: seven cycles of a wandering idle come round as a pattern), cut on the renderer's crank marks so they hold whole cycles though the speed moves, with a 30 ms equal-power fold; each point rendered with its own seed, and again with another when a working engine's recording holds a partial burn or a misfire (a stumble in a loop comes round as a tick); a point that turned more than 2% off its rpm, or a free idle that does no work, stops the build; designed loudness (-27 dB idle to -17 dB redline RMS on load; off load 4 dB less at idle, 8 at redline); each loop tiled twice in one 80 kbps mono MP3 per engine, the loop window starting half a loop in so an MP3 decoder's offset cannot break the seam. Writes `manifest.json` `engines` (with `renderLoad` and `freeIdle`) and `engineFallback`. The free idle is rendered for 12 s and its loop taken from the stretch nearest the middle whose cycles stay within 2% of a cycle of an even grid (`DRIFT_MAX`): the player reads every rung from one engine phase, so a loop that strays further is out of step with the rung above for a moment, and the stretch that strays least (0.8%) no longer wanders (0.95 one cycle later). The B58's file grew from 520 to 583 KB with the 4 s idle loop.
- Player: `engine/page/sound/sim-engine.ts` cuts each loop window from the decoded file and posts them to `dsp.ts` `EngineLoops` (worklet `village-engine`). Every rung reads at `((phase + shift) mod cycles) * samplesPerCycle` from one engine phase, so pitch is exact at any rpm and nothing drifts; rungs are crossfaded by amplitude (`1 - t`, `t` on log rpm); on/off load equal power by throttle (`throttleOf`: game load 0.12 to 0.5), eased 60 ms. `load()` finds each rung's `shift` by circular cross-correlation of 512-point mean-cycle templates with the rung below (off load anchored to on load), in the page, so an MP3 decoder's offset cannot misalign rungs. **Why**: independent loops at random phases cancelled by up to 17.5 dB where two rungs overlap, different every drive (independent listen, #715); equal power on aligned rungs overshoots +3 dB. Off unless the page has `?engines=sim` (`sound({ simEngines })`; owner, December 5, 2026: right as a simulation, far from a real engine). `ai.ts` owns it (`engineCar(name)`, `simEngine`), and while it is live the shared `engine`/`engine_high` beds and the synth engine are silent.
- The synth's output per exhaust is `hf_gain * d(pressure)/dt + (1 - hf_gain) * pressure * noise_mix`, with the derivative scaled by the sample rate. At `hf_gain` 0.005 the derivative is about 6x the pressure term at 200 Hz, so `noise` is inaudible and `hf_gain` only scales level; lower `hf_gain` (0.0005 to 0.002) to let the noisy pressure term through.
- `node engine/test/engine-loops.mjs [--node-only]`: each loop puts at least 6 dB more on the harmonics of its own cycle (rpm/120 for a four-stroke) than halfway between them, and 6 dB more than the same comb a semitone off (`comb()`; real loops 10 to 33 dB, a semitone off 5 dB or less). The firing frequency itself is no test: a single at idle fires at 13 Hz and is heard by its harmonics, and an unequal-header boxer leads on half orders. Also no seam click (second difference at the junction under 3x the loop's 99.9th percentile), the window periodic (under -12 dB), levels and ordering; then in Chrome the page's own output at two rpm per car. Then the player (`EngineLoops` itself, in Node) between every pair of rungs at three random start phases: level within 3 dB of the rungs' own (measured -2.2 to +0.1), and a negative control that scrambles the shifts must fail (-5 to -14 dB). Eight engines, 156 loops, 3.7 MB: seams 0.0 to 0.7x, wraps -17 to -59 dB. A loop must turn within 2% of the rpm it is played as (`cycles / length`). For an engine with `freeIdle`, the idle loop is held to 0.6 to 0.93 like itself one cycle later (`cycleLater`; the old held idle measures 0.98 and fails) in place of the comb, which assumes one crank speed: a 1% wander moves the 48th harmonic half a tooth, and the real idles score 0 to 23 dB on it. Between a free idle and the rung above the level may dip 4 dB instead of 3 (`RIPPLE_IDLE_DB`): a firing idle and a driven engine with its throttle shut are different sounds, and unlike loops crossfaded by amplitude lose 3 dB at the midpoint (measured -3.5 at worst over 300 start phases; the B58's other pairs are within 0.8). A rebuilt `van_v6` fails the semitone test at 1,602 rpm off load by 0.2 dB (30.0 against 24.2 dB; shipped 31 against 24) since burns differ; only the B58's file has been rebuilt.

## Not built, not verified

- Nothing is simulated live: the loops are fixed renders. A live engine (a Rust/Wasm port in the AudioWorklet) is the next step if the loops prove too static; see #715 for the review's cost measurements.
- No transients: no rev-up flare, no shift cut beyond the game's own shift sound; turbo whoosh and blow-off are the existing `turbo` bed and pops.
- Stumbles are kept out of the loops, so the idle never misses a beat; a one-shot stumble layer is not built.
- No intake or mechanical sound (valvetrain, injectors, belt): the recordings have them, the simulator's sound is the exhaust alone.
- Seven engines still use upstream's sound path and the rigid hold.
- Nobody here has listened to the result. Owner judges by ear beside recordings of the real engines.

## Refresh when

The upstream or community edition is re-synced, the renderer's control changes, `engine-loops.mjs` changes its ladder, loop or level rules, or a listening session overturns a choice here.
