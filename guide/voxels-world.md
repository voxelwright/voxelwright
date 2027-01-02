---
title: Voxels.World and 3-layer architecture
description: How Voxelwright separates its reusable engine, opt-in kits, Voxels.World places, standalone games, and services — enforced in CI.
---

Voxelwright is organized as a strict **3-layer monorepo** with one-way dependencies enforced by CI (`node scripts/arch-lint.ts`):

| Layer | Folders | Responsibility | Allowed imports |
| --- | --- | --- | --- |
| **Layer 1: Engine** | `engine/{core,render,runtime,studio,build,shader}/` | Reusable 10 cm voxel engine, WebGPU renderer (including declarative `RenderGraph` and per-pass GPU timestamp profiling via `createFrameCost` / `classifyGpuPassLabel` / `GPU_PASS_KEYS`, #1596), `createEngine`/`PlaceManifest` runtime, Studio bridge, standalone bundler, and shader compiler. | `engine/` only (never `kits/` or `games/`) |
| **Layer 2: Kits** | `kits/{vehicles,characters,combat,open-world,weather,geo-bake}/` | Opt-in reusable gameplay and baking kits wired through `engine.use(...)`. | `engine/` and sibling `kits/` (never `games/`) |
| **Layer 3: Games** | `games/voxels-world/`, `games/sandbox/` | Concrete games built on the engine and kits. | `engine/`, `kits/`, and own game modules (`games/voxels-world/src/` never imports `places/*`) |
| **Services** | `services/{master,deploy,site}/` | Lobby master server (Rust), Cloudflare Workers deploy pipeline, and the personal site/blog generator. | Service and engine assets |

## Gameplay at startup

The browser enters through `games/voxels-world/places/sf/client.ts`. The SF page passes its document, query and local realm to `bootVoxelsWorldRuntime` in `games/voxels-world/src/runtime.ts`. The runtime validates the Place manifest, resolves weather and boots one engine with the page's clock, services and plugins. The static build embeds the manifest in the page. A query such as `?place=synthetic-left` takes precedence. The procedural town still works without a manifest.

The SF page owns the opening drive, deliveries, garages, stores, sky calendar and address labels. The game shares neighborhood and police logic across places. After the first picture, `gameplay.ts` loads the vehicle, character and combat controllers. Street simulation, combat tools, and secondary character renderers (portals via `loadCharacters`) load on demand. Cold Studio waits for Play before booting the world.

The headless canary uses the same runtime with a road grid and a manually stepped clock. Its simulator stays out of the browser bundle. Game integration checks live in `games/voxels-world/test/` and keep their engine runner names.

## Voxels.World layout

`games/voxels-world/` separates shared game logic from individual Places:

- [games/voxels-world/src/](https://github.com/voxelwright/voxelwright/tree/main/games/voxels-world/src) — Place-agnostic runtime (`bootVoxelsWorldPlace`) and road-grid traffic simulator (`createPlaceRoadGridSim`). Never imports from `places/*` and carries zero hardcoded Place branches.
- [games/voxels-world/catalog/](https://github.com/voxelwright/voxelwright/tree/main/games/voxels-world/catalog) — Shared in-game vehicle fleet catalog filtered dynamically by each Place's `activityProfile`.
- [games/voxels-world/biomes/](https://github.com/voxelwright/voxelwright/tree/main/games/voxels-world/biomes) — Natural and built biome registry resolved from `PlaceManifest` identifiers.
- [games/voxels-world/places/sf/](https://github.com/voxelwright/voxelwright/tree/main/games/voxels-world/places/sf) — **Place #1 (San Francisco)**: `place.json` manifest anchored at local `[0, 0, 0]`, right-hand driving, `mph`, `America/Los_Angeles`, `/weather` HTTP observation adapter, and high-speed chase-corridor pursuit-breaker set pieces (`pursuit-breakers.ts` + `features/pursuit-breakers.ts`).
- [games/voxels-world/places/synthetic-left/](https://github.com/voxelwright/voxelwright/tree/main/games/voxels-world/places/synthetic-left) — **Synthetic 2nd-Place CI fixture**: 1-block road grid with `drivingSide: "left"`, `speedUnit: "kmh"`, local `[0, 0, 0]` origin, `Asia/Tokyo` timezone, custom weather adapter, and `policePresence: 0`.

## Decoupling canaries and CI lint

Every pull request verifies both decoupling boundaries automatically:

- **One-way architectural import lint** (`npm run lint:arch`, with negative tests in `scripts/arch-lint.test.mjs`): parses every JS/TS file in `engine/`, `kits/`, and `games/` with the TypeScript compiler AST and fails immediately on any reverse-layer import.
- **Canary 1 — Standalone game** (`games/sandbox/`, run via `npm run test:canaries`): a small destructible 10 cm voxel courtyard with 1 drivable car built on `engine/runtime/` and `kits/vehicles/` with optional [rain on clay paving](/shader-language#rain-on-two-surfaces) from `kits/weather/` and bundled via `engine/build/` with zero imports from `games/voxels-world/` or `kits/open-world/`.
- **Canary 2 — Synthetic 2nd Place** (`games/voxels-world/second-place.test.mjs`, run via `npm run test:canaries` and `npm --prefix engine run sf -- --only second-place`): boots `synthetic-left` and `sf` through the same `games/voxels-world/src/` runtime and asserts left-hand lane offset, `km/h` HUD formatting, custom timezone/weather resolution, and zero SF leakage.

## Licensing

Layer 1 (`engine/`), Layer 2 (`kits/`), and `services/` code are licensed under **MPL-2.0** (`LICENSE`). Layer 3 `games/voxels-world/` — original game code, worlds, authored vehicles, characters, audio, and branding — is **all rights reserved** (`games/voxels-world/NOTICE`). Third-party assets and baked geodata layers retain their source licences in `CREDITS.md`, `DATA-LICENSES.md`, and `NOTICE`.
