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
  `cyclic_variation` and `misfire` scale it). With an engine's `tailpipe`
  input above 0 the sound is what the tailpipe radiates, in pascals at a
  metre: the collector's outflow as a simple source, each exhaust valve's
  flow passing the silencers as a wave (`silencer_loss`), and the valve
  jets' hiss (`flow_noise`); `tailpipe: 0` is upstream's path. The
  dynamometer can command a torque, which the soft and free loads use.
- The engine's own noise (#715), for an engine with `body_noise` or
  `intake_noise` above 0. Behind a car you also hear the engine itself:
  pistons slapping across their bores (from the side force the solver
  already computes, Ungar and Ross's impact energy), valves seating, the
  rubbing of pistons and crank, and the throttle's jet through the
  manifold's wall. A small share of that power is radiated to the listener
  at `engine_distance`, less `bay_loss`, as noise through the block's
  resonances (`combustion_chamber`, `piston_engine_simulator`,
  `synthesizer`). `cylinder_spread` makes the cylinders breathe a few
  percent differently, as cast ports do, so one firing is not the next.
  All of it is off unless the engine asks, and an engine that does not
  renders the same bytes as before.
- Fixes: each exhaust channel filters its own air noise; piranha's path no
  longer leaks or reads freed memory; the renderer starts the crank turning
  the engine's way (the dyno holds whichever way it already turns); the
  ignition module no longer loses a spark when the timing advance moves its
  angle back across a step (about one burn in 330 at 4,500 rpm on a crank
  free to vary).
- `engines/voxelwright/`: the engines Voxelwright's cars play, written for
  the game, and `profiles.json`, which car plays which.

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
