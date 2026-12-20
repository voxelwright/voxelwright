# Ship a sculpted car into the game

Use this step after the 5-tier sculpted package (`L0`–`L4`) passes sign-off under [vehicle-lod](../vehicle-lod/SKILL.md). Never put real-world vehicle brand or model names, or other commercial game names, anywhere in code, metadata, filenames, skills, docs, issues, or PRs; use strictly in-game names (`valor_duelist`, `marconi_3`, `hoshi_wrt`, `caliber_hawk`).

## 1. Required package inputs

Place one checked package folder per vehicle `<id>` under `<pkg>/<id>/` (generic names `base.vlod` / `hi.glb` / `vlod-manifest.json` are accepted inside `<pkg>/<id>/`; at a shared root `<pkg>/`, files must be id-prefixed as `<id>_base.vlod` and `<id>_hi.glb`):

| File | Required | What it holds and what the shipper verifies |
| --- | --- | --- |
| `<id>_base.vlod` | Yes | `VLOD1` binary container with tiers `L1`–`L4`, shared rig, deduplicated PBR materials, and shared PNG textures. `sf/vlod-read.mjs` inflates the geometry payload, checks per-tier vertex/index byte bounds, and enforces `<= 25 MiB` for release deploys. |
| `<id>_hi.glb` | Yes | glTF 2.0 binary holding `L0` hero exterior, wheels, and cabin. Must be `<= 25 MiB`. Preserve `partId`, `separable`, `detachableWithWheel`, and `*_Rotor` hub-spinning nodes (`#2164`). |
| `<id>_understructure.glb` | Optional | glTF 2.0 binary holding mechanical under-structure (`revealZone`, `deformWithCrashGrid`, `#2165`), `<= 25 MiB`. |
| `<id>.json` (or `car-core.json`) | Yes | Fitted 10 cm coarse collision core (`size`, `body.runs`, `motor`, `eye`, `seats`, `wheelProfile`). Road-level cells are cleared automatically on import (`clearRoad`). |
| `vlod-manifest.json` | Recommended | SHA-256 hashes for `base`, `hi`, and optional `understructure`, plus scale `fit`. When present, `addSculptedCar` fails closed on any hash mismatch. |
| `car-meta.json` | Optional | Display `title` and `id` check (`meta.id === id`). |

## 2. One-time roster and runtime manifest metadata

Confirm these entries exist for the active roster id before shipping a new vehicle:

- **Runtime manifest (`#2162`):** Register a `SculptedCarManifest` in `engine/page/sculpted-car-manifest.ts` (modeled on `VALOR_DUELIST_MANIFEST`, covering `lengthMm`, `authoredLengthMeters`, `wheelbaseMeters`, `materials`, `rig`, `door`, `cabin`, optional `display`, `lamps`, and `assets.near` / `assets.traffic`). On `main` today, the unified sculpted-car GLB runtime (`sculpted-car-runtime.ts` + `husk-street.ts`) activates opt-in via `?sculptedCar=<id>` reading `sculpted/<id>/near.glb` and `traffic.glb`; full `VLOD1` streaming from `realm.sculpted` and `setSculptedDisplay` land in `#2163` (W0.1b).
- **Kerb weight & traits:** `CURB` in `engine/page/living/motor.ts` (required — `addSculptedCar` refuses a car with no mass).
- **Brand emblem:** `BRAND_IDS` / `brandForCar` in `engine/page/brands.ts` (maps prefix `valor`, `marconi`, `hoshi`, `caliber` to shipped icons and metallic badges in `engine/page/brands/`).
- **Starter bay, stores, delivery & far fallback** (when the car joins those surfaces):
  - Starter choices: `STARTERS` in `engine/page/driver.ts` (`hoshi_wrt`, `valor_duelist`, `saloon` displayed as Marconi 3).
  - Auto Store lineup: `STORE_CARS` in `games/voxels-world/places/sf/auto-stores.ts`.
  - Delivery cargo grid: `engine/page/delivery-vehicles.ts`.
  - Preloaded LOD2 fallback colour: `engine/page/fleet-lod2.ts`.

## 3. Surface 1 — Gameplay & San Francisco release

### Local `--fast` verification before pinning

Test the sculpted package in a throwaway local SF build first (never write `--fast` into `engine/dist-sf`). Local `--sculpted-dir` entries override any pinned sculpted package for the same id:

```sh
node engine/sf/build.mjs --fast --out /tmp/vw-sf-sculpted --sculpted-dir <pkg-root>
```

Verify that `/tmp/vw-sf-sculpted/sf/sculpted/` holds `<id>_base.vlod` and `<id>_hi.glb` (plus `<id>_understructure.glb` if present) and that `realm.sculpted` in `/tmp/vw-sf-sculpted/sf/index.html` lists the cache-busted URLs (`?v=<sha12>`) and SHA-256 digests. Serve with `node engine/player/serve.mjs --dir /tmp/vw-sf-sculpted` and verify on GPU (`node engine/heavy.mjs gpu`):

- With `#2162`'s GLB runtime (`?sculptedCar=<id>`), verify starter bay / garage selection, driving, door swings, cabin eye height, wet-road reflections (`#2160`), and coarse collision core.
- Once `#2163` wires `VLOD1` streaming in `husk-street.ts`, also verify 5-tier `L0`–`L4` streaming from `realm.sculpted` and `node engine/test/play-gate.mjs` at target play settings.

### Restock, pin, build, and bundle the SF release

```sh
flock ~/.village/heavy.lock node engine/sf/ship-cars.mjs --add <id> --sculpted-dir <pkg-root> [--pin]
```

What each step does:

1. `engine/sf/factory-car.mjs` (`addSculptedCar`) validates `VLOD1` (inflated geometry, tiers `L1`–`L4`), `GLB2`, optional `understructure.glb`, `<= 25 MiB` release caps, manifest SHA-256s, kerb weight, and road clearance, then writes `<sha256>.vlod`, `<sha256>.glb`, `<id>.json`, and `index.json`. While `#2163` is landing, `addSculptedCar` preserves an existing live car's `husk` pack alongside `sculpted` so traffic (`ownsDetailedExterior`), Valet, and Car Podium stay playable; `ship-cars.mjs --pin` refuses pure sculpted-only records (no fallback `husk`) until the VLOD1 runtime and workbench `setSculptedDisplay` hook land.
2. `engine/sf/release.py --restock --cars` records every `.vlod` and `.glb` sidecar in `manifest.json` (`hero_sidecars`) and prints the new release digest.
3. `engine/sf/valet-fleet.mjs` updates `engine/page/valet/<id>.json` and `engine/page/valet-models.ts` (including `<id>` in `meshFleet`).
4. `engine/sf/valet-podium.mjs` photographs all palette portraits and the role fixture, then `engine/test/valet-portraits.mjs` verifies them.
5. With `--pin`: `engine/sf/pilot/current.json` and `engine/sf/pilot/releases/<digest>/manifest.json` are written, `engine/sf/intro/route.mjs` refreshes `chase-route.ts`, `engine/sf/build.mjs` builds `engine/dist-sf` (including `sculpted/` in offline inventory, accepted by `engine/page/offline.ts` `planPlace`), and `services/deploy/data.mjs pack` uploads the data bundle and writes `services/deploy/data.json`.

`services/deploy/assemble.mjs` and `services/deploy/worker.mjs` serve `releases/<pin>/cars/*.vlod` and `*.glb` as Brotli-compressed release objects (`application/octet-stream` and `model/gltf-binary`) and `/sculpted/*` as static assets under `BAY_CACHE`.

## 4. Surface 2 — Hosted Car Podium (`voxels.world/studio/podium`)

Build and check the hosted Car Podium from the restocked release's `cars/` folder (note the pinned release names Marconi 3 as `saloon.json` until a dedicated `marconi_3.json` ships):

```sh
npm --prefix engine run core -- --release
node engine/podium/build.mjs \
  --car "$cars/valor_duelist.json" \
  --car "$cars/hoshi_wrt.json" \
  --car "$cars/saloon.json" \
  --car "$cars/caliber_hawk.json" \
  --out engine/dist-podium
```

- `engine/podium/build.mjs` copies each car's JSON and every content-addressed sidecar (`.vlod`, `.glb`, `.bin`, `.hms`, `.png`), verifies each file's SHA-256 against its filename, validates `VLOD1`/`GLB2` framing and `<= 25 MiB` asset caps, and writes `PodiumCar.sculpted` into `<script id="podium">` and `build.json`.
- `engine/page/podium.ts` and `engine/page/podium-ui.ts` resolve the sculpted sidecar URLs (`podiumHost.sculpted` / `podiumHost.sculptedOf`), reset paint/finish state when switching models, drive `workbench.setSculptedDisplay` once wired (`#2163`), and fail loudly rather than silently drawing a coarse voxel body if a sculpted-only car is opened before `setSculptedDisplay` exists.
- Run CPU check: `node engine/test/podium.mjs`.
- Run GPU visit check on a served build (`node engine/heavy.mjs gpu`): `node engine/test/podium-visit.mjs <build-url> <shots-dir>` and inspect full-size shots across model switching, Paint & Finish, and studio light rigs.
- Publish to `voxels.world/studio/podium` once verified:

```sh
node services/deploy/studio.mjs publish --car "$cars/valor_duelist.json" --car "$cars/hoshi_wrt.json" --car "$cars/saloon.json" --car "$cars/caliber_hawk.json"
```

## 5. Surface 3 — Valet fleet & portraits

`ship-cars.mjs` runs the Valet pipeline automatically. To run or re-shoot Valet separately:

```sh
# 1. Refresh engine/page/valet/<id>.json + engine/page/valet-models.ts and shoot missing portraits
node engine/sf/valet-fleet.mjs "$cars" --sculpted-dir <pkg-root> --portraits --strict

# 2. Or photograph and check one car directly on the workbench podium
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

`valet-portraits.mjs` requires every palette colour to be `600 x 273`, at least `60%` of paint pixels to carry the requested colour, at most `25%` of glass or lamp pixels to bleed paint colour (and darker glass on White/Silver), and at least `4%` of lamp pixels lit. Co-hosted transition records (`sculpted` + `husk`) default to the working `husk` workbench path until `#2163` wires `setSculptedDisplay` with `role` debug view and paint tinting; passing `--sculpted` or `--sculpted-dir` targets the `VLOD1` workbench load path directly.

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
- Any one-time roster metadata updates (`sculpted-car-manifest.ts`, `motor.ts`, `driver.ts`, `auto-stores.ts`, `delivery-vehicles.ts`, `fleet-lod2.ts`)

Acceptance requires an independent cold look at full-size captures across all three surfaces (San Francisco gameplay daylight + rainy night, hosted Car Podium, and Valet portraits) with zero visible defects and zero WebGPU/console errors.
