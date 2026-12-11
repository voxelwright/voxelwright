# engine-sim, as Voxelwright keeps it

This is **engine-sim by Ange Yaghi (AngeTheGreat)**, a physically based
combustion-engine simulator that makes an engine's sound from its simulated
exhaust. All of the simulator, its `.mr` engine language and the engines in
`assets/engines/` are his work, released under the MIT licence in
[LICENSE](LICENSE) (Copyright 2022 AngeTheGreat). Thank you, Ange.

- Upstream: <https://github.com/ange-yaghi/engine-sim> at
  `85f7c3b959a908ed5232ede4f1a4ac7eafe6b630` (January 22, 2023). His own
  README is kept as [README.upstream.md](README.upstream.md); the newer
  community edition is <https://github.com/Engine-Simulator/engine-sim-community-edition>.
- His submodules, also MIT and also his:
  [csv-io](https://github.com/ange-yaghi/csv-io) `2112c55`,
  [simple-2d-constraint-solver](https://github.com/ange-yaghi/simple-2d-constraint-solver) `e009f4f`,
  [piranha](https://github.com/ange-yaghi/piranha) `432f0b1`
  (in `dependencies/submodules/`, each with its licence where upstream ships one).
- He describes this public version as older than an already old release, and
  well behind what he is building now. We took it as it is and own our copy:
  the history here starts with his code unchanged (commit `1712ba9c`), and
  every change after that is ours.

## What we changed

- Headless build on Linux with GCC (`CMakeLists.txt`): no Windows UI, no
  delta-studio, no DirectX, no Discord, no Boost (piranha's paths use
  `std::filesystem`). MSVC-only C++ was made standard.
- `render/render.cpp` (`engine-sim-render`): brings an engine to an rpm and
  throttle and writes float WAV, offline, on one thread, the same file from
  the same arguments. The synthesizer gained an offline path with no
  automatic levelling. Files are written at a -12 dBFS peak (the simulator's
  units reach millions and would clip to a full-scale square wave); `--raw`
  writes raw samples for tools that level them, and the printed peak and rms
  are always raw. `--load` says what keeps the engine at its speed: `soft`
  (default) is a car on a driveline that gives, `free` the engine idling by
  itself on a governor, `hold` upstream's rigid clamp. Beside each WAV it
  writes a `.json` with the speed it turned at, its burns and the sample at
  which each crank cycle began.
- The sound of a real engine (#715). Upstream repeats one cycle exactly and
  makes its sound from the header pressure with noise and jitter knobs.
  Here each burn draws its own flame speed, kernel wait and, rarely, a
  partial burn or a misfire, from a seeded generator, more so the more burned
  gas is in the charge (`combustion_chamber`, `seeded_random.h`; the fuel's
  `cyclic_variation` and `misfire` scale it) alongside small per-cylinder
  port variance (`cylinder_spread`). With an engine's `tailpipe` input above
  0 the sound combines five physical radiation paths: (1) smooth linear
  acoustic tailpipe outflow (`exhaust_system.cpp` `m_acousticFlow`, free of
  the $\sqrt{|\Delta P|}$ orifice singularity), (2) each exhaust valve's
  outward blowdown pulse delayed by its primary header (`silencer_loss`,
  preserving unequal headers without collector comb cancellation), (3)
  RPM- and Mach-scaled valve-jet exhaust turbulence (`flow_noise`) through a
  physically parameterized cavity/pipe formant and silencer chain (replacing
  the notched legacy WAV impulse responses), (4) intake airbox induction
  pulses (`intake_sound`), and (5) engine-block low-end combustion thrust
  plus a displacement-scaled steady engine-bay mechanical/throttle-jet bed
  (`block_sound`, `mechanical_sound`); `tailpipe: 0` keeps upstream's path.
  The dynamometer can command a torque, which the soft and free loads use
  (with effective driveline inertia floored at 0.08 kg·m² so light
  single-cylinder engines hold target speed smoothly under soft load).
- Fixes: each exhaust channel filters its own air noise; piranha's path no
  longer leaks or reads freed memory; the renderer writes its temporary `.mr`
  wrapper inside `--out` (immune to full `/tmp`) and lifts the anti-aliasing
  low-pass when `tailpipe > 0`; the renderer starts the crank turning the
  engine's way (the dyno holds whichever way it already turns); the ignition
  module no longer loses a spark when the timing advance moves its angle back
  across a step (about one burn in 330 at 4,500 rpm on a crank free to vary).
- `engines/voxelwright/`: the eight combustion engines Voxelwright's cars
  play (all moved to `tailpipe: 1.0`, `simulation_frequency: 22050`, soft
  load and free idle), and `profiles.json`, which car plays which.

## Build and render

```sh
uvx cmake -S tools/engine-sim -B tools/engine-sim/build
uvx cmake --build tools/engine-sim/build -j 16
tools/engine-sim/build/engine-sim-render tools/engine-sim/assets/engines/atg-video-2/03_2jz.mr \
  --out /tmp/2jz --points 1000:0,3000:1 --seconds 3
tools/engine-sim/build/engine-sim-render tools/engine-sim/engines/voxelwright/b58.mr \
  --out /tmp/b58 --points 650:0 --seconds 8 --warmup 8 --load free
```

Needs a C++17 compiler, flex and bison; CMake comes from `uvx`. A six at
10 kHz simulates about 1.7x faster than real time on one core.

## Into the game

`node engine/sound/engine-loops.mjs` renders every profile in
`engines/voxelwright/profiles.json` and cuts the renders into the loops the
game plays (`engine/page/sound/ai/engines/`); `node engine/test/engine-loops.mjs`
checks them. See the Sound guide, "A car's own engine".
