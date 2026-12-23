---
title: Walk San Francisco
description: Walk San Francisco in voxels on your own machine with one command.
---

`./world` builds the engine, fetches the pinned city and serves it on your machine. It is the same San Francisco that runs at [voxels.world](https://voxels.world).

## Run it

Install Node.js 25 or newer and stable Rust with Cargo. Add the Wasm target once with `rustup target add wasm32-unknown-unknown`. Open the world in a WebGPU-capable browser such as Chrome.

From the repository root on macOS or Linux, run:

```sh
./world
```

It runs three steps and prints the time of each:

1. **Core build.** Builds the Rust core to WebAssembly. A later run with the same committed core and compiler reuses that build from `~/.village/engine/core-cache`.
2. **Data fetch and verification.** Downloads the city data bundle named by the pin (about 800 MB), printing MB received, checks it is for that pin and that every file is the one packed, and records that in a stamp in the checkout's own data folder. A later run whose stamp, manifest and files still match skips the download. Run `HOME=.voxelwright node services/deploy/data.mjs fetch --force` to download it again.
3. **Realm build.** Builds the static realm into `engine/dist-sf`.

Then it serves the realm on port 5760 and prints the address to open, ending in `/sf/index.html`. Set `PORT` for another port, as in `PORT=8080 ./world`. If the port is taken, `./world` says so before it builds anything. Keep the terminal open while you play and press Ctrl-C there to stop.

On a first visit the map opens over downtown and drops you onto a street in **North Beach**. Later visits bring you back to where you were. To see the front page's view from Ina Coolbrith Park with its rooftop signs instead, add `?arrival=0&boards=1` to the address.

## What to try

- Walk with WASD and look with the mouse. A jetpack is hidden in the city. Find it and it is yours: B lights it from then on ([how it flies](/gameplay#on-foot-and-flying)).
- Walk up to a car, look at it and press F (Y or Triangle on a pad), or on a phone tap the steering-wheel key, to get in and drive (R while driving repairs it). Listen to the radio on the landing view, on foot, or behind the wheel: press N to cycle FM stations, Shift+N on foot (or Q while driving) to open the Radio picker, or tap the Radio button (and it resumes your last station where you stopped).
- Press M for the map. Click a place on it to get a route.
- Open the realm settings (`Esc` or the corner gear) for the 6-tab console: **World & Sky** (hour, weather, look theme), **Graphics** (quality presets, Auto-detect, Custom feature toggles), **Screen** (dynamic resolution, upscaling, sharpness, motion blur, FPS limit), **Controls** (live key rebinding), **Comfort** (`alloy`/`walnut`/`smoke`/`opal` hardware finish, scale, colour vision, reduced motion/transparency), and **Audio & Sys** (radio, AI, servers, hold-to-confirm reset).

Every key, the gamepad and the touch controls are on [gameplay](/gameplay).

## Make something

Exploring needs no account or key. To make something new, open the realm settings, choose **Your AI…**, select your provider and paste your own API key. The browser sends requests directly to that provider. The page keeps the key for this tab only, so it is gone when you close the tab. Tick **Remember key in this browser** before you connect to keep it for later visits. Use **Forget this key** in the same panel to remove the saved key.

## The city's data

The data bundle is a release asset in [the project repository](https://github.com/voxelwright/voxelwright). Each map layer keeps its [data licence](https://github.com/voxelwright/voxelwright/blob/main/DATA-LICENSES.md).

To fetch it from a mirror instead, set `VOXELWRIGHT_DATA_URL`. [The data bundle](/deploy#the-data-bundle) says what a mirror serves and how to make one.

## In a Dev Container

The repository's Dev Container has Node.js with npm and npx, and Rust with the Wasm target. It forwards port 5760. Run `./world` in its terminal and open the forwarded port at `/sf/index.html`. Each part’s `npm test` works there too. Never run `npm ci` in a linked worktree. To change a package, update the manifest and lockfile, then rerun `node scripts/worktree-link.mjs` from the repository root.
