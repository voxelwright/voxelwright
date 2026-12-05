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
- `render/render.cpp` (`engine-sim-render`): holds an engine at an rpm and
  throttle on the dynamometer and writes float WAV, offline, on one thread,
  the same file from the same arguments. The synthesizer gained an offline
  path with no automatic levelling. Files are written at a -12 dBFS peak
  (the simulator's units reach millions and would clip to a full-scale
  square wave); `--raw` writes raw samples for tools that level them, and the
  printed peak and rms are always raw.
- Fixes: each exhaust channel filters its own air noise; piranha's path no
  longer leaks or reads freed memory; the renderer starts the crank turning
  the engine's way (the dyno holds whichever way it already turns).
- `engines/voxelwright/`: the engines Voxelwright's cars play, written for
  the game, and `profiles.json`, which car plays which.

## Build and render

```sh
uvx cmake -S tools/engine-sim -B tools/engine-sim/build
uvx cmake --build tools/engine-sim/build -j 16
tools/engine-sim/build/engine-sim-render tools/engine-sim/assets/engines/atg-video-2/03_2jz.mr \
  --out /tmp/2jz --points 1000:0,3000:1 --seconds 3
```

Needs a C++17 compiler, flex and bison; CMake comes from `uvx`. A six at
10 kHz simulates about 1.7x faster than real time on one core.

## Into the game

`node engine/sound/engine-loops.mjs` renders every profile in
`engines/voxelwright/profiles.json` and cuts the renders into the loops the
game plays (`engine/page/sound/ai/engines/`); `node engine/test/engine-loops.mjs`
checks them. See the Sound guide, "A car's own engine".
