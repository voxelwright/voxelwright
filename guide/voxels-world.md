---
title: Voxels.World and 3-layer architecture
description: How Voxelwright separates its reusable engine, opt-in kits, Voxels.World places, standalone games, and services — enforced in CI.
---

Voxelwright is organized as a strict **3-layer monorepo** with one-way dependencies enforced by CI (`node scripts/arch-lint.mjs`):

| Layer | Folders | Responsibility | Allowed imports |
| --- | --- | --- | --- |
| **Layer 1: Engine** | `engine/{core,render,runtime,studio,build,shader}/` | Reusable 10 cm voxel engine, WebGPU renderer (including declarative `RenderGraph` and per-pass GPU timestamp profiling via `createFrameCost` / `classifyGpuPassLabel` / `GPU_PASS_KEYS`, #1596), `createEngine`/`PlaceManifest` runtime, Studio bridge, standalone bundler, and shader compiler. | `engine/` only (never `kits/` or `games/`) |
| **Layer 2: Kits** | `kits/{vehicles,characters,combat,open-world,weather,geo-bake}/` | Opt-in reusable gameplay and baking kits wired through `engine.use(...)`. | `engine/` and sibling `kits/` (never `games/`) |
| **Layer 3: Games** | `games/voxels-world/`, `games/sandbox/` | Concrete games built on the engine and kits. | `engine/`, `kits/`, and own game modules (`games/voxels-world/src/` never imports `places/*`) |
| **Services** | `services/{master,deploy,site}/` | Lobby master server (Rust), Cloudflare Workers deploy pipeline, and the personal site/blog generator. | Service and engine assets |

## Gameplay at startup

The browser starts in `games/voxels-world/src/client.ts`. It passes a loader to the engine so the first frame can draw before `gameplay.ts` loads. That module supplies the vehicle controller and drive cameras from `kits/vehicles`, the avatar controller and animation graph from `kits/characters`, player health from `kits/combat` and the sky calendar from `kits/open-world`. Street simulation and combat tools each load on demand.

The engine defines the interfaces its renderer, Studio and network code consume. The server and browser share the engine’s vehicle wire formats. Tests that exercise kit implementations live in `kits/test/` and run through the engine’s existing check names.

## Voxels.World layout

`games/voxels-world/` separates shared game logic from individual Places:

- [games/voxels-world/src/](https://github.com/voxelwright/voxelwright/tree/main/games/voxels-world/src) — Place-agnostic runtime (`bootVoxelsWorldPlace`) and road-grid traffic simulator (`createPlaceRoadGridSim`). Never imports from `places/*` and carries zero hardcoded Place branches.
- [games/voxels-world/catalog/](https://github.com/voxelwright/voxelwright/tree/main/games/voxels-world/catalog) — Shared in-game vehicle fleet catalog filtered dynamically by each Place's `activityProfile`.
- [games/voxels-world/biomes/](https://github.com/voxelwright/voxelwright/tree/main/games/voxels-world/biomes) — Natural and built biome registry resolved from `PlaceManifest` identifiers.
- [games/voxels-world/places/sf/](https://github.com/voxelwright/voxelwright/tree/main/games/voxels-world/places/sf) — **Place #1 (San Francisco)**: `place.json` manifest anchored at local `[0, 0, 0]`, right-hand driving, `mph`, `America/Los_Angeles`, and `/weather` HTTP observation adapter.
- [games/voxels-world/places/synthetic-left/](https://github.com/voxelwright/voxelwright/tree/main/games/voxels-world/places/synthetic-left) — **Synthetic 2nd-Place CI fixture**: 1-block road grid with `drivingSide: "left"`, `speedUnit: "kmh"`, local `[0, 0, 0]` origin, `Asia/Tokyo` timezone, custom weather adapter, and `policePresence: 0`.

## Decoupling canaries and CI lint

Every pull request verifies both decoupling boundaries automatically:

- **One-way architectural import lint** (`npm run lint:arch`, with negative tests in `scripts/arch-lint.test.mjs`): parses every JS/TS file in `engine/`, `kits/`, and `games/` with the TypeScript compiler AST and fails immediately on any reverse-layer import.
- **Canary 1 — Standalone game** (`games/sandbox/`, run via `npm run test:canaries`): a small destructible 10 cm voxel courtyard with 1 drivable car built on `engine/runtime/` and `kits/vehicles/` with optional [rain on clay paving](/shader-language#rain-on-two-surfaces) from `kits/weather/` and bundled via `engine/build/` with zero imports from `games/voxels-world/` or `kits/open-world/`.
- **Canary 2 — Synthetic 2nd Place** (`games/voxels-world/second-place.test.mjs`, run via `npm run test:canaries` and `npm --prefix engine run sf -- --only second-place`): boots `synthetic-left` and `sf` through the same `games/voxels-world/src/` runtime and asserts left-hand lane offset, `km/h` HUD formatting, custom timezone/weather resolution, and zero SF leakage.
