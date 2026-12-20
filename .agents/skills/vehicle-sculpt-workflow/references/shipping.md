# Ship a sculpted car into the game

Use this step after the 5-tier sculpted package (`L0`–`L4`) passes sign-off under [lods.md](lods.md) and the companion `vehicle-lod` skill. Never put real-world vehicle brand or model names, or other commercial game names, anywhere in code, metadata, filenames, skills, docs, issues, or PRs; use strictly in-game names (`valor_duelist`, `marconi_3`, `hoshi_wrt`, `caliber_hawk`).

## 1. Required package inputs

Place one checked package folder per vehicle `<id>` (for example `<pkg>/<id>/`):

| File | Required | What it holds and what the shipper verifies |
| --- | --- | --- |
| `<id>_base.vlod` | Yes | `VLOD1` binary container with tiers `L1`–`L4`, shared rig, deduplicated PBR materials, and shared PNG textures. Must be `<= 25 MiB` for release deploys (`sf/vlod-read.mjs`). |
| `<id>_hi.glb` | Yes | glTF 2.0 binary holding `L0` hero exterior, wheels, and cabin, streamed on demand when within `24 m` or selected in garage/podium. Must be `<= 25 MiB`. Preserve `partId`, `separable`, `detachableWithWheel`, and `*_Rotor` hub-spinning nodes (`#2164`). |
| `<id>_understructure.glb` | Optional | glTF 2.0 binary holding mechanical under-structure (`revealZone`, `deformWithCrashGrid`, `#2165`), `<= 25 MiB`. |
| `<id>.json` (or `car-core.json`) | Yes | Fitted 10 cm coarse collision core (`size`, `body.runs`, `motor`, `eye`, `seats`, `wheelProfile`). Road-level cells are cleared automatically on import (`clearRoad`). |
| `vlod-manifest.json` | Recommended | SHA-256 hashes for `base`, `hi`, and optional `understructure`, plus scale `fit`. When present, `addSculptedCar` fails closed on any hash mismatch. |
| `car-meta.json` | Optional | Display `title` and `id` check (`meta.id === id`). |

## 2. One-time roster and gameplay metadata

Confirm these entries exist for the active roster id before shipping a new vehicle:

- **Kerb weight & traits:** `CURB` in `engine/page/living/motor.ts` (required — `addSculptedCar` refuses a car with no mass).
- **Brand emblem:** `BRAND_IDS` / `brandForCar` in `engine/page/brands.ts` (maps prefix `valor`, `marconi`, `hoshi`, `caliber` to shipped icons and metallic badges in `engine/page/brands/`).
- **Starter bay, stores, delivery & far fallback** (when the car joins those surfaces):
  - Starter choices: `STARTERS` in `engine/page/driver.ts` (`hoshi_wrt`, `valor_duelist`, `marconi_3` / `saloon`).
  - Auto Store lineup: `STORE_CARS` in `games/voxels-world/places/sf/auto-stores.ts`.
  - Delivery cargo grid: `engine/page/delivery-vehicles.ts`.
  - Preloaded LOD2 fallback colour: `engine/page/fleet-lod2.ts`.
- **Unified sculpted-car runtime (`#2162`/`#2163`):** `sf/build.mjs` writes `realm.sculpted` into `sf/index.html` and copies validated `<id>_base.vlod`, `<id>_hi.glb`, and optional `<id>_understructure.glb` into `sf/sculpted/`. Street/traffic spawning, player driving, starter bay, and garage selection read those entries through the shared sculpted-car loader (`engine/page/sculpted-car-manifest.ts` + `husk-street.ts`).

## 3. Surface 1 — Gameplay & San Francisco release

### Local `--fast` verification before pinning

Test the sculpted package in a throwaway local SF build first (never write `--fast` into `engine/dist-sf`):

```sh
node engine/sf/build.mjs --fast --out /tmp/vw-sf-sculpted --sculpted-dir <pkg-root>
```

Verify that `/tmp/vw-sf-sculpted/sf/sculpted/` holds `<id>_base.vlod` and `<id>_hi.glb` (plus `<id>_understructure.glb` if present) and that `realm.sculpted` in `/tmp/vw-sf-sculpted/sf/index.html` lists the SHA-256 digests. Serve with `node engine/player/serve.mjs --dir /tmp/vw-sf-sculpted` and verify on GPU (`node engine/heavy.mjs gpu`):

- Starter bay / garage selection shows the car cleanly with no stand-in voxel body.
- Player driving, steering, door swings, cabin eye height, and coarse collision core behave cleanly.
- Street/traffic spawning streams `L1`–`L4` from `_base.vlod` at boot, promotes up to `MAX_L0_CARS = 2` nearby cars to `_hi.glb` (`hold-L1` while fetching), and evicts `_hi.glb` after `4.0 s` beyond `40 m`.
- `node engine/test/play-gate.mjs` stays green at target play settings.

### Restock, pin, build, and bundle the SF release

One command imports the sculpted package, restocks the pinned release, refreshes Valet, photographs portraits, pins the release, regenerates the intro chase route, runs the release build (populating the quality-11 Brotli cache), and packs `services/deploy/data.json`:

```sh
flock ~/.village/heavy.lock node engine/sf/ship-cars.mjs --add <id> --sculpted-dir <pkg-root> --pin
```

What each step does:

1. `engine/sf/factory-car.mjs` (`addSculptedCar`) validates `VLOD1` (tiers `L1`–`L4`), `GLB2`, optional `understructure.glb`, `<= 25 MiB` release caps, manifest SHA-256s, kerb weight, and road clearance, then writes `<sha256>.vlod`, `<sha256>.glb`, `<id>.json`, and `index.json`.
2. `engine/sf/release.py --restock --cars` records every `.vlod` and `.glb` sidecar in `manifest.json` (`hero_sidecars`) and prints the new release digest.
3. `engine/sf/valet-fleet.mjs` updates `engine/page/valet/<id>.json` and `engine/page/valet-models.ts` (including `<id>` in `meshFleet`).
4. `engine/sf/valet-podium.mjs` photographs all palette portraits and the role fixture, then `engine/test/valet-portraits.mjs` verifies them.
5. `engine/sf/pilot/current.json` and `engine/sf/pilot/releases/<digest>/manifest.json` are written, `engine/sf/intro/route.mjs` refreshes `chase-route.ts`, `engine/sf/build.mjs` builds `engine/dist-sf`, and `services/deploy/data.mjs pack` uploads the data bundle and writes `services/deploy/data.json`.

`services/deploy/assemble.mjs` and `services/deploy/worker.mjs` serve `releases/<pin>/cars/*.vlod` and `*.glb` as Brotli-compressed release objects (`application/octet-stream` and `model/gltf-binary`) and `sculpted/*` as static assets under `BAY_CACHE`.

## 4. Surface 2 — Hosted Car Podium (`voxels.world/studio/podium`)

Build and check the hosted Car Podium from the restocked release's `cars/` folder:

```sh
npm --prefix engine run core -- --release
node engine/podium/build.mjs \
  --car "$cars/valor_duelist.json" \
  --car "$cars/hoshi_wrt.json" \
  --car "$cars/marconi_3.json" \
  --car "$cars/caliber_hawk.json" \
  --out engine/dist-podium
```

- `engine/podium/build.mjs` copies each car's JSON and every content-addressed sidecar (`.vlod`, `.glb`, `.bin`, `.hms`, `.png`), verifies each file's SHA-256 against its filename, validates `VLOD1`/`GLB2` structure and `<= 25 MiB` asset caps, and writes `PodiumCar.sculpted` into `<script id="podium">` and `build.json`.
- `engine/page/podium.ts` and `engine/page/podium-ui.ts` resolve the sculpted sidecar URLs (`podiumHost.sculpted` / `podiumHost.sculptedOf`), reset paint/finish state when switching models, and drive `workbench.setSculptedDisplay`.
- Run CPU check: `node engine/test/podium.mjs`.
- Run GPU visit check on a served build (`node engine/heavy.mjs gpu`): `node engine/test/podium-visit.mjs <build-url> <shots-dir>` and inspect full-size shots of the car across model switching, Paint & Finish, and studio light rigs.
- Publish to `voxels.world/studio/podium` once verified:

```sh
node services/deploy/studio.mjs publish --car "$cars/valor_duelist.json" --car "$cars/hoshi_wrt.json" --car "$cars/marconi_3.json" --car "$cars/caliber_hawk.json"
```

## 5. Surface 3 — Valet fleet & portraits

`ship-cars.mjs` runs the Valet pipeline automatically. To run or re-shoot Valet separately for a sculpted car:

```sh
# 1. Refresh engine/page/valet/<id>.json + engine/page/valet-models.ts and shoot missing portraits
node engine/sf/valet-fleet.mjs "$cars" --sculpted-dir <pkg-root> --portraits --strict

# 2. Or photograph and check one sculpted car directly on the workbench podium
node engine/sf/valet-podium.mjs --assets "$cars" --sculpted-dir <pkg-root> --check <id>
```

Outputs committed to the repo:

- `engine/page/valet-models.ts` (`fleetModels` + `meshFleet` entry for `<id>`)
- `engine/page/valet/<id>.json` (coarse body + handling core for solo/offline fallback)
- `engine/page/valet/<id>-{Red,Blue,White,Silver,Green}.webp` (`600 x 273` three-quarter podium portraits in each `carColors` tint)
- `engine/test/fixtures/valet-roles/<id>.png` (`600 x 273` flat-role mask for paint, glass, and lamps)

Verify with:

```sh
node engine/test/valet-portraits.mjs --ids <id>
node engine/test/valet-pipeline.mjs
```

`valet-portraits.mjs` requires every palette colour to be `600 x 273`, at least `60%` of paint pixels to carry the requested colour, at most `25%` of glass or lamp pixels to bleed paint colour (and darker glass on White/Silver), and at least `4%` of lamp pixels lit. Note that photographing a pure `VLOD1` car on the workbench requires the unified sculpted-car `setSculptedDisplay` runtime hook (`#2162`/`#2163`) with `role` debug view and paint tinting enabled.

## 6. Checks and commit checklist

Run every check covering the touched surfaces before opening the shipping PR:

```sh
node engine/test/ship-cars.mjs
node engine/test/podium.mjs
node engine/test/valet-pipeline.mjs
node engine/test/valet-portraits.mjs
npm --prefix services/deploy test
npm run check -- --ci --webgl
```

Commit together on one branch:

- `engine/sf/pilot/current.json` and `engine/sf/pilot/releases/<digest>/manifest.json`
- `services/deploy/data.json`
- `games/voxels-world/places/sf/intro/chase-route.ts`
- `engine/page/valet-models.ts`, `engine/page/valet/<id>.json`, `engine/page/valet/<id>-*.webp`, and `engine/test/fixtures/valet-roles/<id>.png`
- Any one-time roster metadata updates (`motor.ts`, `driver.ts`, `auto-stores.ts`, `delivery-vehicles.ts`, `fleet-lod2.ts`)

Acceptance requires an independent cold look at full-size captures across all three surfaces (San Francisco gameplay daylight + rainy night, hosted Car Podium, and Valet portraits) with zero visible defects and zero WebGPU/console errors.
