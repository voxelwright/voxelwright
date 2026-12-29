---
title: The San Francisco release
description: "The contract a realm loads: a pointer, a manifest named by its own hash, and the BAY1 tiles, far faces and street files it lists."
---

A release is San Francisco as a folder of static files that any HTTPS host can serve. One small pointer names a manifest by its SHA-256, and the manifest lists every other file with its length and hash. A realm pinned to a release always draws the same city; a new city is a new release, never an edit to an old one.

[The city pipeline](/city-pipeline) describes how the files are built. [Worlds as cells](/cells) describes how the core turns a tile into cells.

San Francisco's Place #1 manifest lives at `games/voxels-world/places/sf/place.json` (`PlaceManifest` schema v1, anchored at local `[0, 0, 0]`). It declares the geo origin, timezone, `/weather` observation adapter, `drivingSide: "right"`, `speedUnit: "mph"`, `activityProfile`, spawns, intro config, and place-agnostic capability extensions (`arrival`, `atmosphere`, `routes`), alongside pointers to streamed voxel tiles, far faces, road graph, and sidecar packs (`/bay/landmarks.bin`, `/bay/tunnels.bin`, `/bay/rules.bin`, `/bay/kerbs.bin`, `/bay/bridges.bin`). `engine/sf/build.mjs` validates and copies `place.json` into the built realm, inlines `<script type="application/json" id="place-manifest">` into `index.html`, and `engine/serve.mjs` serves `/places/<slug>/place.json`.

## The shape of a release

```mermaid
flowchart LR
  Pointer["current.json<br/>the pointer"] -- "manifest, release" --> Manifest["releases/&lt;sha256&gt;/manifest.json"]
  Manifest --> Tiles["tiles/&lt;level&gt;/&lt;x&gt;_&lt;z&gt;.bay<br/>BAY1"]
  Manifest --> Names["names/&lt;square&gt;.json"]
  Manifest --> Graph["graph/&lt;square&gt;.json<br/>street graph"]
  Manifest --> Houses["houses/city.hse<br/>the generated buildings"]
  Manifest --> Life["life/ and cars/<br/>index.json + objects"]
  Manifest --> Far["far/&lt;band&gt;/&lt;x&gt;_&lt;z&gt;.far<br/>far/landing/&lt;x&gt;_&lt;z&gt;.far<br/>FAR1"]
```

```text
current.json                                 the pointer: the only file that changes
releases/<sha256>/manifest.json              the manifest; its SHA-256 is the release's name
releases/<sha256>/tiles/<level>/<x>_<z>.bay  ground, buildings and trees (BAY1)
releases/<sha256>/names/<square>.json        street names and addresses for one square
releases/<sha256>/graph/<square>.json        the street graph for one square
releases/<sha256>/houses/city.hse            every ordinary building of the city, generated (HSE1)
releases/<sha256>/life/, cars/               street life and vehicles, each with its index.json
releases/<sha256>/far/<band>/<x>_<z>.far     the far model's faces (FAR1)
releases/<sha256>/far/landing/<x>_<z>.far    the faces seen from the first view's eye (FAR1)
```

`engine/sf/release.py` writes this layout, and `engine/bay/ground_stage.py` stages a copy with street ground re-laid. A square is a 1 km square of UTM zone 10N named by the kilometres of its south-west corner (for example `551.7_4183.5`).

## The pointer

```json
{ "version": 1, "release": "<64 lowercase hex>", "manifest": "releases/<64 hex>/manifest.json" }
```

`manifest` is relative to the pointer's URL. `release` is the SHA-256 of the manifest's exact bytes, including its final newline. `release.py` writes the manifest as JSON with sorted keys, no spaces, and a trailing newline so identical content always produces the same hash.

There are two pointers:

| Pointer | Who moves it | What reads it |
| --- | --- | --- |
| `<out>/current.json` in a staging folder | `release.py --panel`, after the visual panel passes (also carries `panelSha256`) | `release.py`, `build.mjs --staged` |
| [engine/sf/pilot/current.json](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/pilot/current.json), committed | A person, in a commit | `engine/sf/build.mjs`, `services/deploy/data.mjs` |

The committed pin is what ships. Beside it, `engine/sf/pilot/releases/<sha256>/manifest.json` keeps the active manifest and manifests referenced by tests or config. Tiles are never committed to git.

`engine/sf/build.mjs` and `services/deploy/data.mjs pack` read the pinned release from `~/.village/engine/bay/450-city-paint/sf/releases/<sha256>/`, so a release must be staged or restored there via `node services/deploy/data.mjs fetch` before building or shipping. Non-`--fast` `build.mjs` runs default to bundling the slim `--no-default-features` browser core Wasm without overwriting a local full-feature build (pass `--full-core` to opt out, or `--browser-core` to enable it with `--fast`). If `engine/page/sound/ai/manifest.json` exists, `build.mjs` copies `engine/page/sound/ai/` into the build and rewrites the manifest URL.

## The manifest

| Field | Meaning |
| --- | --- |
| `version` | `1`. Any other value is refused. |
| `frame` | `"10n4250"`: UTM zone 10N, origin 500,000 m east and 4,250,000 m north. `x` runs east and `z` south, in 10 cm cells. |
| `credits` | Attribution lines shown beside the street name. |
| `levels` | Three levels of tiles, finest first. |
| `names` | Square name to object record for `names/<square>.json`. |
| `graph` | Optional. Square name to object record for `graph/<square>.json` ([street graph](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/streets.md)). |
| `houses` | Optional. The [generated city](#the-generated-city): an object record with `whole`, `houses`, `buildings` and `survey`. |
| `life`, `cars` | Optional. Each is `{index, objects}`: a record for `index.json` and a record per object. |
| `far` | Optional. The far model's listing. |

Every file is named by an **object record**: `{"path", "bytes", "sha256"}`. `path` is relative to the manifest. `bytes` and `sha256` describe the decoded file so hosts can serve Brotli-compressed copies transparently.

Each level declares `level`, `size` (tile side in cells), `gstep` (ground sample step in cells), `tiles` (key to record), and `sea` (keys verified as open water). A tile's key is `floor(x / size)_floor(z / size)`, including negative keys.

| Level | Tile side | Ground step | Used for cells up to |
| --- | --- | --- | --- |
| 0 | 250 m (`size` 2500) | 1 m (`gstep` 10) | 0.8 m |
| 1 | 1 km (10000) | 2 m (20) | 1.6 m |
| 2 | 4 km (40000) | 16 m (160) | coarser |

Both core and page select a level with `least_step` in [bay/mod.rs](https://github.com/voxelwright/voxelwright/blob/main/engine/core/src/bay/mod.rs), matching `LEVELS` in [earth.py](https://github.com/voxelwright/voxelwright/blob/main/engine/bay/earth.py).

### Street life and vehicles

- `life.index` is `life.py`'s `index.json`: `{version: 1, frame, life: {square: record}, transit}`. `release.py` verifies the frame and exact square match with `names`. Objects include one file per square plus `transit` (streetcar, cable car, bus, and trolleybus routes).
- `cars.index` lists vehicles by ID; each object is `<id>.json` alongside its content-verified sculpted `VLOD1` / `.glb` assets. Every object must match the byte length and SHA-256 in its index. Formats are documented in [streets.md](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/streets.md) and [life.py](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/life.py).

### The far model

`far` is the listing written by [pack.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/far/pack.mjs) and read by [far.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/far.ts) as `Listing`:

| Field | Meaning |
| --- | --- |
| `version` | `1` |
| `size` | `5000` (500 m on the frame grid). |
| `bands` | `[4, 1, 0]`: band 0 holds faces `>= 4 m`, band 1 holds `1–4 m`, band 2 holds finer faces. |
| `lods` | `[16, 8, 4, 2, 1, 0.5, 0.25]`: face size thresholds in metres per run. |
| `tiles` | Key to three records or `null`, one per band at `far/<band>/<key>.far`. |
| `credit` | Attribution line merged into manifest `credits`. |
| `wedge` | Optional photographed wedge: apex `at`, bearings `from`/`to`, reach `far` (m). |
| `light` | Optional `fill` and `gain` under which the wedge was fitted. |
| `ground` | Optional tiles fully covered by surveyed footprints that replace coarse terrain once required bands arrive. |
| `landmarks` | Optional tiles supplying only landmark faces drawn over coarse terrain. |
| `landing` | Optional first-view cut: `eye` in cells, `tiles` at `far/landing/<key>.far`, and camera parameters (`fov`, `size`, `yaw`, `pitch`, `heights`). |

`release.py` validates `version === 1`, `size === 5000`, `bands === [4, 1, 0]`, every object's path/length/hash, and that landing keys exist in `tiles`.

**The Bay horizon.** The voxel ray march intersects the sea only inside its level boxes. The far pass fills unresolved background pixels with a sea-level plane and a smooth 500 m terrain backdrop mesh from cached Mapterhorn elevation (East Bay shoreline, foothills, and distant Marin relief), depth-tested against streamed far faces and sharing the realm's sunlight, sky reflection, and air with zero extra release requests. Past 16 km the sea and the hills take on more and more of the sky they stand before, as it is drawn, and all of it at the horizon (`farAir`; `node engine/test/far-jitter.mjs` holds the two to each other by day and by night). Where the far tiles bring the city's own ground, the backdrop lies 100 m lower: one height for each 500 m cut through the hills and showed as flat olive triangles. Verify horizon rays with `node engine/test/far-bay-horizon.mjs` (add `--gpu --dist PATH --shots DIR` on a GPU host).

## What a reader checks

`released` in [bay/manifest.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/bay/manifest.ts) validates a release in four steps:

1. Use the build-inlined `pinned` pointer in `#realm` when present (`engine/sf/build.mjs` embeds `{ version, release, manifest }` and the 12-hex `commit` wired into telemetry as `city-4@<commit>` alongside `<head>` preloads for Wasm and `manifest.json`), and revalidate `current.json` in the background so the service worker prunes old caches. Otherwise fetch the pointer with `cache: 'no-cache'` and reject non-v1 or malformed hashes.
2. Fetch the manifest once, check its SHA-256 against `release`, verify `version === 1` and `frame === "10n4250"`, and hand its parsed `far` listing (`Source.farListing`) to [far.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/far.ts) so it is never parsed twice.
3. Request only what the manifest lists. A key in `sea` or absent from a level is open water and costs no request.
4. For every listed tile, verify exact byte length and SHA-256 (in secure contexts; non-HTTPS/localhost checks length only with `Source.checked = false`). Retry on failure, then raise a load error — a missing listed tile is never treated as water.

## Loading metrics and caching

**Streaming and pack scheduling:**
- Nearby `L0` and `L1` terrain fetches always outrank `far/*`. `L0` reads from 500 m 4-tile packs (`bay0-*.pack`); `far/1` reads from 1 km 4-mesh packs (`far1-*.pack`). Missing packs or `?packs=0` fall back to individual files. Each reader copies its member before eviction, and phones release oversized packs immediately after the last reader finishes.
- Horizon packs bundle sparse coastal coarse tiles up to 5 MiB each. At most two low-priority detail reads run concurrently, admitting only visible tiles beyond 92% of voxel reach. Phones require `>= 1.2 px` projected detail and stop at 2.2 km; only desktop High/Ultra request band 2 (`far/2`) between the voxel handover and 1.2 km.
- At speeds `>= 10 m/s`, each detail layer admits one new pack per 90 s aimed 1 km ahead along the view heading. A sustained `> 120°` reversal (heading held within 10° for 300 ms) grants an immediate pack along the new heading at most once every 20 s (`DriveDetail.turned` in `engine/page/far-stream.ts`). Verify pacing and reversal response with `node engine/test/far-turn.mjs` (pass `--release <directory>` for a staged release).

**OPFS content cache and cooked tiles:**
- Fetched wire objects and cooked `BAYC` v3 tiles are keyed in OPFS by decoded-byte SHA-256, surviving release bumps whenever a tile's content hash is unchanged. Cooked entries also key on the `BAYC` format version (`bayc3-*`), recipe, wire policy, bridge survey, place rules with their generated buildings, and Wasm digest (including lamp/wire indices under a SHA-256 envelope), rejecting stale v2 entries and mismatched core/survey caches so matching tiles skip decompression and cooking. Browsers without OPFS/Web Locks use the regular fetch path.
- Storage is capped at `min(1 GiB, 35% of origin quota)`, reserving 10% free headroom; cooked tiles have a sub-cap of 192 MiB on desktop and 128 MiB on phones. Eviction is LRU, never touching pinned offline Places. Manifest maintenance prunes hashes absent from pinned and two recent manifests. Verify cache reuse across visits with `node engine/test/stream-r3-cache.mjs`.

**Honest boot gate and deferred startup:**
- Playable San Francisco boots behind `#loading` (`games/voxels-world/places/sf/main/boot-gate.ts`) through three stages (**World & collision**, **Fleet meshes**, **Shaders & warmup**) until: (1) `L0/L1/L2` (and inner `L3 < farFrom`) sectors, `street-furniture` views, and `mover` collision tiles within ~280 m (180 m phone, plus the 300 m Bay Bridge runway on `?intro=1`) upload; (2) sculpted vehicle pipelines and nearby cars are resident on GPU; (3) `play-hud`, `realm-ui`, and audio initialize; and (4) `'boot'`/`'first5m'` shaders and `ShaderWarmupProvider`s compile followed by 2 hidden warmup frames (`runHiddenWarmupFrames(2)`) and `onSubmittedWorkDone()`, sealing `gpu.pipelines` (`markShadersReadyFinal()`). Required failures offer in-place **Try again** recovery; optional subsystems degrade playably (`games/voxels-world/test/boot-honest-gate.mjs`).
- `far.ts` fetches only `landing.pack` (in `far-unpack.ts`) before first view; `/sw.js` waits for loader dismiss (`engine/page/pwa.ts`). `services/deploy/assemble.mjs` emits Cloudflare 103 Early Hints (`rel=modulepreload`) for `/assets/main-<hash>.js` and marks hashed assets immutable; `services/deploy/sw.js` serves loader postcards cache-first with Navigation Preload.
- Measure transfer budgets with `node engine/test/load-metrics.mjs --dir <dist-sf> [--compare <baseline.json>] [--check] [--details]` and `node engine/test/cold-drive.mjs`.

### Keeping a Place on the device

**Settings → Audio & Sys → Offline play** (`engine/page/offline.ts`, `offline-ui.ts`) downloads any release-backed Place to OPFS for offline play, showing exact tier wire size, progress, Pause/Resume/Cancel, storage used, and Clear local cache. It requests persistent storage and notes the iOS Safari Home Screen rule against seven-day eviction.

- **Transfer & storage:** When exact wire sizes (wire.json plus the `offline` inventory embedded in built `current.json`) are present and the browser supports Background Fetch, downloads transfer in the background and verify every digest before committing to OPFS; otherwise the same resumable flow runs in the foreground. Stored objects keep Brotli bytes plus a one-byte format flag keyed by decoded SHA-256 and are immune to LRU cache eviction.
- **Included assets:** Verified manifest, all terrain levels, landing cut, device-tier far bands (phones omit band 2), street names, life index/squares and transit, vehicles and sculpted/wheel packs, characters, GPS map, places, junctions, marks, kerbs, bridges, wires, landmarks, tunnels, and rules. Public builds omit experimental race files from the inventory.
- **Updates & idle resume:** Release updates fetch only new hashes while keeping the previous release intact until the new one completes, then prune orphans. Desktop/installed apps may auto-resume interrupted transfers ~20 s after settle on unmetered Wi-Fi. Foreground downloads always yield to nearby terrain fetches.
- **Corridor prefetch:** Experimental course runs can prefetch a bounded 20–40 MB countdown corridor in route order (`node engine/test/stream-r5.mjs`, add `--budget` with a linked SF build). Verify full browser offline installs and updates with `node engine/test/lib/offline-release.mjs <previous-build> <current-build>`.

## BAY1: a tile

A tile (or baked square pack) is little-endian binary read by `read` in [bay/mod.rs](https://github.com/voxelwright/voxelwright/blob/main/engine/core/src/bay/mod.rs) and written by [bake.py](https://github.com/voxelwright/voxelwright/blob/main/engine/bay/bake.py), [earth.py](https://github.com/voxelwright/voxelwright/blob/main/engine/bay/earth.py), and [tiles.py](https://github.com/voxelwright/voxelwright/blob/main/engine/bay/tiles.py). The reader checks every length exactly and refuses corrupt packs (`bay_load` returns `-1`).

**Header (16 `int32` words, 64 bytes):**

| Offset | Word | Meaning |
| --- | --- | --- |
| 0 | 0 | `0x31594142` (`BAY1`) |
| 4 | 1, 2 | Square corner `x`, `z` in cells |
| 12 | 3 | Square side in cells |
| 16 | 4 | `gstep`: ground sample step in cells (`> 0`) |
| 20 | 5 | `gw`: ground samples per side (`> 1`) |
| 24 | 6, 7 | First ground sample `x`, `z` |
| 32 | 8 | `tstep`: top sample step (`0` means no top arrays) |
| 36 | 9 | `tw`: top samples per side |
| 40 | 10, 11 | First top sample `x`, `z` |
| 48 | 12, 13, 14 | Counts: buildings, outline vertices, trunks |
| 60 | 15 | Flags. Bit 0: `walls` array follows `tint`. Bit 1: the samples of a coarse tile were made from the [generated buildings](#the-generated-city). |

**Body (starts at byte 64):**

| Array | Size | Meaning |
| --- | --- | --- |
| `ground` | `gw²` × `i16` | Ground height in cells |
| `top` | `tw²` × `i16` | Structure/canopy top height (`-32768` = empty) |
| `class` | `tw²` × `u8` | Bits 0–2: road (0), pavement (1), grass (2), earth (3), sand (4), water (5), yard (6), rock (7). Bit 3 (8): canopy. Bit 4 (16): coarse building (or planted tree on 0.5 m grid with bit 3). On road: 32 = paint, 64 = rail. On pavement: 32 = flush crossing, 64 = steps (20 cm level treads), 128 = kerb. |
| `tint` | `tw²` × `u8` | Top palette colour |
| `walls` | `tw²` × `u16` | Present when flag bit 0 is set: coarse wall kind |
| `buildings` | count × 6 `i32` | First vertex, vertex count, wall kind, trim kind (bits 16+ hold photographic wall `Evidence`), style word, base height |
| `vertices` | count × 3 `i32` | `x`, `z`, and edge flags: 1 open air, 2 street, 4 ends ring, 128 eave height in bits 8–23, facade cues in bits 24–29 |
| `trunks` | count × 4 `i32` | `x`, `z`, crown top, packed word (bits 0–7 trunk radius, 8–15 crown radius, 16 palm, 17 known form, 18 fan palm, 19–21 broadleaf form, 22 planted) |

The building `style` word packs cells per storey (bits 0–7), cells per bay (8–15), home flag (16), special form (17–18: 1 Coit Tower, 2 Transamerica Pyramid, 3 tall lobby/arcade), triple-storey flag (19), ground-floor use (20–22), and seed (24–31).

**Plaster & Chrome facades, repairs, and place rules:**
- Under the **Plaster & Chrome** contract, ordinary walls use quiet, truthful SF tones without artificial chroma boosting. Shop displays and canopies step along sloped streets in level sections keyed to each section's ground height and surveyed eaves; fitted walk-in entrances always take precedence over decorative displays, reserving door approaches and glazing widths.
- On fine-tile load, the core repairs edge lidar dropouts, smooths isolated roof spikes, reconstructs missing street eaves inward (0.6 m / 1.2 m) without smearing `> 2.0 m` vertical setbacks, and leaves cleared lots open (`>= 80%` of `>= 16` interior 0.5 m samples within 50 cm of ground with no roof `>= 2.2 m`, keeping row indices intact with eave `-32768`).
- The streamed `WRL1` place rules pack (`engine/sf/place-rules.mjs`, content-hashed at `bay/rules-<sha256>.bin`) loads before any tile and applies reviewed facade colour/material overrides, cross-seam Mission Bay cleared-lot decisions (bound to covering tile SHA-256 digests), buildings stripped of unevidenced shop fronts (`engine/bay/shop_evidence.py` → `engine/sf/no-shops.bin`), and optional trailing `HSE1` / `ARC1` sections parsed in an order-independent trailer loop. When `engine/sf/build.mjs` receives `--traits <json-or-bin>` (baked offline by `engine/bay/bake_traits.py` in `priors-only` or `calibrated` mode), it appends sorted 20-byte `ARC1` compositional building-trait records (emitting zero bytes when omitted so default builds stay unchanged), applied on both raw `BAY1` and cooked `BAYC` v3 tile ingest.
- Compare the generated sectors with individual cell queries on stepped roofs and ground-floor plinths. Run `cargo test --locked --manifest-path engine/core/Cargo.toml --lib -- a_setback_has_the_same_windows deep_wall_columns_keep`. This covers three levels of detail and a partial column rebuild after an edit.
- Verify walk-in entrances, storefront trims, and landmark exclusion with `npm --prefix engine run sf -- --only sf-storefronts --dist dist-sf`, and Mission Bay seam lots with `npm run check -- --only sf-mission-bay` (or `node engine/sf/check-mission-bay.mjs --dist DIR`).

**Optional trailers (after `trunks`, strictly ordered; unknown trailing bytes are rejected):**

- **`SFST` (street fixtures):** `4B` magic `SFST`, `u32` count, then `count × 8 i32` (`x0, y0, z0, x1, y1, z1` in cells, radius `1..100` cm, material kind `1..65535`). Standing lamps/poles landing on asphalt relocate onto the nearest street-grade pavement/verge (re-aiming lamp arms over the carriageway) and stay visible through `L3`; overhead cables (`radius <= 3 cm`) rasterize one subcell thick across `L0–L2` with `>= 4.5 m` ground clearance (`CABLE_CLEAR`).
- **`SFPT` (wall paint, level 0 only):** `4B` magic `SFPT`, `u32` count (`<= vertex count`), then per record: `u32` directed edge vertex index, `i32` base height in cells, `u16` width, `u16` height, and `width × height` row-major palette bytes (`0` keeps procedural wall).

### Measured towers and world identity

An ordinary survey building can have a measured podium, shafts and roof decks. The optional `TWR1`
section holds one set of outlines in world cells per building. The core matches the original foundation,
ordered outline and courtyard cuts on each tile. Both the cells a player sees up close and single cell
queries use the same vertical bands. A taller shaft extends the sector bounds. Dropping the section
restores the original survey. A building cannot also be replaced by an `HSE1` lot. A tall building with
sloped roofs can have a `CRN1` crown instead of tiers ([city pipeline](/city-pipeline#writing-sloped-tower-roofs)).
A building in both sections is refused.

A `BPL1` section can open the building and fit a stair through the podium into a taller shaft. At street level the door, landing, floors and walls are part of the 10 cm city. A broken window opens into the existing room. Clearing a voxel records the cut alone. A plan does not allocate a grid for each floor. Distant views keep the shell.

The page's older walk-in shops, real shopfronts, garages and showroom keep out of these buildings
(`engine/core/src/bay/room_guard.rs`). A business pinned to the front of a selected building therefore
opens no separate room, so its plan has to supply the shop. Choosing a building that holds one of the
page's garages closes that garage and removes its map pin. If it is the garage of a delivery under way, the
delivery ends, and the opening lets the player out into the city. A closed showroom takes its cars with it. The
heist is not offered while the showroom or its delivery garage is known to be closed. Leave both buildings out of
a selection to keep those stories. A missing tile closes nothing. The room is laid once the tile is in. A closed one
opens again if the building goes.

The guard covers new cuts. It cannot remove a shell already recorded in a saved
world or one sent by a client that lacks it. Verify with `npm --prefix engine run check -- --only room-guard,garages,heist,intro-chase`.

A [whole building](#whole-buildings) does take these rooms. The fit measures its street floor under its own first ceiling and stays on its lot. The storefront, showroom and garage checks load the release's `houses` pack with its rules, as the page does, so they judge the city a player sees.

Both the showroom and garage driving checks load the installed selection before fitting a bay. Run `node games/voxels-world/test/sf-garage-doors.mjs --dist "$OUT"` and `node games/voxels-world/test/sf-showroom.mjs --dist "$OUT"` against the candidate. A missing rules file on a selected release stops both checks.

The showroom check drives the gold car at the middle pane five times, each in a fresh city. The page takes the whole sheet out before the car touches it. Left to the core, the car still goes through, because [`breach.rs`](https://github.com/voxelwright/voxelwright/blob/main/engine/core/src/bodies/breach.rs) breaks a pane it has the energy for (#2017). Speed alone does not pass that drive: the car must strike glass, and the core must report every cell of it in the car's way gone by the time the nose is past. Three controls keep this honest. With `living_breaks` off, the car stops at the glass even though the crash can still damage it. Steel in the same cells stops the car too. A simulated drive through an unbroken sheet fails the glass check.

Use the native writers in `engine/core/examples/building_rules.rs` and `crown_rules.rs` for private input. To stage a separate
world, pass `--buildings "$SELECTION"` and `--placed-things games/voxels-world/places/sf/placed-things.mjs` to `node engine/sf/build.mjs` with its own `--out`. Set `SELECTION` to the private selection file. Set `version` to 1 and `source` to the original survey release digest. Supply any of `towers`, `crowns` and `plans`, which join the rules in that order. The build refuses a name it does not know.
Each object has a `file` relative to the selection and the `sha256` of those bytes. The ship core must accept the entire
rules pack. The build loads tunnel reservations and authored landmarks into the full offline core before checking each fine tile against its digest.
That is the checkout's own full core, even when the build ships the browser one. Run `npm --prefix engine run core` first: a `--buildings` build stops when that core is missing or is itself a browser one.
It refuses missing keys and any copy whose final boundary, after neighbour placement, no longer
matches. For plans, the fitted stair, floor heights and entrance have to agree on every copy, even where the building occupies a different row in its tile. The comparison uses local wall numbers and checks the entrance materials. It allows a change in the tint picked from neighbouring buildings. A floor plan is fitted under one roof, so fit `plans` after `crowns` is chosen: a plan made under the survey's roof can lose its headroom under a crown, and that stops the build. The production core carries no verification history. Coarser tiles retain the original
survey except for occupied cells inside a tower, outside authored landmarks and bridges.
Private source records and imagery stay out of the build.

The build also asks whether everything placed by hand at a height of its own still stands (`engine/sf/placed-things.mjs`): the billboards made of cells, the things a player can use and the helicopter pads.
The place lists them in `games/voxels-world/places/sf/placed-things.mjs`. Add to it whatever else is put in the city at a fixed height. Whoever starts the build names that file with `--placed-things`: it is code that runs, so a selection or a release cannot name one. A build with new buildings stops before it clears its output if the file is missing, broken or lists nothing.
The pinned release brings its own buildings. For it the same flag asks each thing by itself: it has to stand on something, and no building may fill a quarter of its room. The deploy passes the flag; pass it when you build a new release, before you pin it.
Move what it names: a thing's height is in `engine/page/eggs-things.ts`, a pad's in `flight/pads.ts`, and `ad-boards/place.mjs --settle` places the billboards again.
For a selection it loads the tiles round each into the full core twice, without the selection and with it, and applies the rule the game applies to that record.
It refuses a selection that takes away what one stands on or builds into the room of a board or a thing, and names each. Being near a changed building is no reason. What a private trial's own `--houses` or `--traits` change is in both cities, so it is not judged, and the build says so.
It says how many it asked, and names those it could not judge: the ones with no survey tile, and the ones that stood on nothing in the survey. The latter are refused if the selection puts something under them.
Leave that building out, or place the thing again first. The far model's signs and lit windows are measured in the first view, whose far tiles no selection may change.
The check does not say whether a taller neighbour now hides a board from the street. Test the check itself with `npm --prefix engine run check -- --only placed-things,sf-placed-things`.

To rehearse a release build from a packed copy of the selection, use `services/deploy/buildings.mjs` and `SF_BUILDINGS` ([Deploy](/deploy#rebuilt-buildings)). No deploy takes a rebuilt city yet.

A release with measured towers or crowns needs a `far` object with the `file` and `sha256` of a far model delta, made by
`engine/sf/far/towers.py` from the same `TWR1` and `CRN1` bytes ([far README](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/far/README.md#the-skyline-of-measured-towers)).
The build then replaces those far bands in its own copy and records the delta's digest as `buildings.farSha256`.
It refuses a delta made for another release, other towers or other crowns, so a selection that gains crowns needs its delta baked again. `plans` can change without that. Photographed tiles, the first view and landmarks
keep their faces. Only a `--fast` trial can select a measured roof without the matching skyline, or one listed in the delta’s `kept` keys.
For a release, omit those keys and bake again. A selection of floor plans alone keeps the survey skyline.

The new manifest binds everything the city's cells are made of, each by SHA-256:

| In `buildings` | What it names |
|---|---|
| `source` | The original survey release |
| `rulesSha256` | The rules pack with the selected sections |
| `coreSha256` | The core file the built pages load: the browser core in a full build |
| `serverCoreSha256` | The checkout's own full core, which checked every tile. A server of this city must run it ([hosting](/hosting#rebuilt-buildings)) |
| `inputs` | The seven files written beside the release: `heroes.json`, `marks-squares.bin`, `marks.bin`, `kerbs.bin`, `bridges.bin`, `landmarks.bin` and `tunnels.bin` |
| `placesSha256` | `<out>/bay/places.json`, the shops and plazas, which the game fits its walk-in garages to |
| `farSha256` | The far model delta, if there is one |

The build names the release only after those files are written. A page, its workers, a server and an offline install
take exactly these files. The build keeps each one twice: in `<out>/bay/`, which the next build replaces, and in `releases/<release>/bay/`,
which never changes. A deploy carries the second on with the last release's tiles, for 24 hours. A page that was built with the city asks there
first, so a tab left open through an update still finds its own rules, landmarks, road marks, shops and garages. A page on a server
asks `/bay/` first and there next. A worker that starts again is told the same place, and an offline copy answers for both addresses with one download.
If no address has the right bytes, the city does not load. It never falls back to the engine's own landmarks or to bare streets. The painted
road lines are an exception on a page: they are no cells, so without its own `marks.bin` a page draws none and logs an error.
So is the places file, which a page asks for after its first view: without the city's own there are no shops, plazas or walk-in garages until
a later ask gets it. A server reads it only when a page asks for it, and does not need it to start.
On a phone, where each landmark's detail loads as someone comes near, a tile under one waits for it. If the detail does not load, or the core
refuses it, that ground is not made and is asked for again. An ordinary release draws the ground without the landmark, as before.
A page also hashes the core it compiled and stops before it makes a world if that is neither of the two cores named here.
The landing’s `current.json` names the rebuilt manifest and rules that its page uses. It omits the offline download list because the landing carries only part of the city.
The landing shows a cut of the city, so its page record has a digest for each file as cut (`bay.cut`). It has them only in its own `bay/`, so a landing tab left open through an update can stop rather than show another cut. An ordinary
release names none of this and loads as before.

A change of geometry gives the world a new release digest, even when every survey tile stays the same. So does any
change to either core or to one of those files, whether or not it moves a wall: edits saved before it stay with the build they were made in. A required rules file that goes
missing, changes bytes or fails core validation blocks loading. The old palette fallback is only for
releases without that requirement. An offline install checks that the inventory includes the exact rules
file, the seven others and the places file. When the player reopens an older install, the page reads the rule requirement from the saved
manifest after checking its digest. If that install was built with another core than the page's own (`core` in its page record), the page opens its
own city instead, which needs the network until the download is updated. The storefront and garage checks verify the survey pin, manifest
and rules together for a measured trial. To roll back, select the earlier complete world and its save.
Verify with `npm --prefix engine run check -- --only building-release,building-damage,building-skyline,walk-stairs,stream-packs` and
`cargo test --manifest-path engine/core/Cargo.toml --lib -- bay::tests::towers bay::tests::crowns bay::tests::occupied` before a city trial.
Check real routes in the built world before promoting a selection. A successful build proves that each
tile accepts its plans. It cannot prove the player can climb the stair or reach the front from across the street.

### The generated city

Every ordinary building of the city is generated (#2580, #2844). The release holds them as one object, `releases/<sha256>/houses/city.hse`. The manifest's `houses` names it by `path`, `bytes` (28,336,732) and `sha256`, says with `whole` that they are the whole city's, counts its `houses` (189,733) and the `buildings` they were made for (183,456), and gives as `survey` the release they were baked from.

`whole` says that no surveyed building is left standing beside them. A building of several wings is several `houses`.

- **The buildings stay an object of their own.** `bay/rules-<sha256>.bin` holds only the place's rules, some 70 KB that change with the engine. The page, the server (`engine/ground.mjs`) and the build each put the two together (`withHouses` in `engine/page/building-inputs.ts`), and a core takes them in one call, before the first tile. So a new build of the engine, a rollback or a visit to a shared world finds the 12.6 MB in the browser's store, and only a new city downloads them again.
- **Everyone checks them against the manifest.** That covers the page, an installed copy, a guest whose rules come from a world's host, the server and the deploy (`services/deploy/buildings.mjs`). The manifest is named by its own digest, so none of them can end up with old buildings near and new ones far off. The page gives a slow download as long as it keeps coming, asks up to three times, and stops with an error if it still has no whole copy.
- **Every core holds all of them**, 36 MB of its memory with their index: the page's, the mover's, the paged picture's, the cook's and each sector worker's. That is why a phone keeps few of the buildings built (`houses/store.rs`). A worker lets go of the bytes once its core has them (`releaseWorkerPacks` in `engine/page/bay/packs.ts`), and a core that takes that one's place asks the page for them again.
- **The landing has a cut.** Its rules file ends in the buildings that its one view can show (`rulesSeen` in `engine/sf/landing.mjs`). Its page record says which bytes those are and which city they were cut from (`of`).
- **A trial is marked.** `build.mjs --houses` and `--traits`, and the live tools, put other buildings in on purpose, all of them in the rules file. Their pointer says `trial`, the page then skips the check, and nothing with that mark can be deployed.
- **The coarse tiles are made from them too**, and say so (bit 1 of the [flags](#bay1-a-tile)). Up to 1.6 m a cell a building stands from its own rules, and the samples it covers are taken off as a tile loads. In bigger cells those samples are the building.
- **Where a landmark and a building meet, the landmark answers**, in whatever order the two were loaded.
- **The survey stays.** `survey` names the release the city was baked from. Its level-0 tiles are in the new release unchanged, and the next bake [starts from it again](/city-pipeline#generating-every-building-of-the-city).

Saved edits belong to the release as before: a new city keeps them at the same cells, whatever stands there now.

### Whole buildings

Whole buildings are generated inside and out from a single rule plan (rooms, stairs, shopfront, sides, roof) so what the street shows is what a player walks or crashes into. A `HSE1` section appended to `bay/rules-<sha256>.bin` lists whole-building records (112 bytes each; layout in `engine/core/src/houses/record.rs`, written by `engine/sf/houses.mjs`, tested with `node engine/sf/build.mjs --houses <records>` or `cargo run --release --example house` in `engine/core/`).

- The core builds each house on rules load (~1 ms, 100–260 KB), keeping rooms open in the two finest cell levels and solid at coarser levels.
- In a private residential trial, append `--measured-gables` to `node engine/sf/select-homes.mjs <built city> <census.json> <records.json> <summary.json> <new folder> [core.wasm]`. The run needs a core built with offline tools. It keeps the same properties and directory checks. It uses only single-unit modern homes with a garage, one upper flat and one street front. The midpoint tile must have one matching outline and a centered front gable supported by the scan at the front, middle and both ends. A missing or disputed fit leaves the existing roof choice in place. A bad tile digest stops the run.
- For these roofs `HSE1.eave2dm` gives the surveyed eave above the foundation. `HSX2` byte 0 is `GablePeak` (1) and byte 14 is `gableRiseDm`, 10–30 decimetres above that eave. The single-home bit of byte 15 stays zero on a measured gable. A zero rise retains the old roof rules. Earlier clients reject a nonzero rise. Do not mix a new trial file with an older core. Rust keeps the usual garage height where it fits and allows at least 2.4 m of clear structural height under the slab. It can adjust the eave by one 20 cm increment while keeping the ridge at its packed height. The stair ends in the dwelling. The light court stays open through the hollow roof and through the solid roof used at coarser resolutions. Both JSON and binary house packs with a measured rise must load in the core before the build accepts them. An incompatible explicit request also fails before a live rules change.
- Append `--single-homes` to the same command to try one private household over a garage or stoop. This option can run with `--measured-gables` on different houses. Start with a fresh bake and census. A single building on an unambiguous parcel needs positive agreement from both unit sources. The selector keeps all existing exclusions. It requests the layout only on a single wing with one upper floor. The supported Edwardian and stucco plans need a straight central stair, enough room on both sides and daylight in the bedrooms. The selector reports the number fitted in `inputs.singleHomes.fitted`. A missing count or unsuitable plan keeps the previous layout.
- In JSON, `singleHome: true` requests this layout. In `HSX2`, the lowest bit of byte 15 is 1 for one household or 0 for the original plan. Older readers reject 1. The loader checks geometry and wing ownership with the incoming tuning before publishing any explicit plan. A malformed request leaves the active city and its fittings intact. The wire carries a layout request only. Keep the census and selection report with the trial so the source evidence can be verified.
- In the data-driven styles, each street parking room under flats uses one slab. A front vehicle door needs a 2.2 m opening within 10 cm of that slab across the packed profile, plus a straight 2 m by 4.7 m lane with 1.8 m headroom. The plan can shift or narrow the opening, keep furniture behind the car, or omit a shallow store. Rooms without a suitable front opening get windows and a workbench unless a side bay still serves them. The hall connects at its own level before the steps into each room. This rule leaves single-storey buildings, legacy houses, courtyards and party fronts alone. Packed heights cannot establish a usable approach across a sidewalk or steps.
- An `HSX2` side-garage request needs a parking room against that street wall. A stair, party wall or side seam blocks the vehicle opening. Where the stair hall touches the street, a high window can light its entrance. A front seam alone does not close a usable side. The door can shift or narrow to fit ahead of rear storage, clear of steps and the wheel stop, with 4.7 m across the room and packed grade within 10 cm of its slab. The plan reserves the first 2.8 m at the corner and omits vehicle doors on lots shallower than 6.5 m. A garage or store can get windows or a walk-in door instead.
- On corners up to three storeys, the baker requests side windows for lobbies unless the side is reserved for a plain wall. Each exposed wall lights its own room. Reception windows stop before the elevator, waiting room windows clear the wall art, and office windows flank the bookcase behind the partition. On slopes a window can shift toward either end of its share of the wall to clear the pavement. Where only the stair hall meets the street, a high window can light the vestibule ahead of the first tread.
- New corner stoops request windows. Older garage requests beside parlors, shops or lobbies can give those rooms daylight without changing their use. A raised entrance alongside real parking still allows a side vehicle door.
- The recessed strip in front of a house can lower an earth bank and pave unused ground inside the old footprint. Existing road and sidewalk grades, street markings and surveyed kerbs take precedence over that strip. Check the walk from the street to the door in both directions on slopes.
- Recessed single doors in modern and alcove entries swing open opposite the first stair flight. Short garage halls can use two smaller leaves to clear the turn beside the stair. Where a recessed entrance fits between two garages, glass panels beside the open double doors give a view into the shared stair hall. The wide jambs stay within the lot. In a short hall the letter boxes fit between the glass and the passage to the garage. A raised stoop meets the lobby floor at the back of the landing.
- In a shallow residential hall, a tall street storey can need more steps than fit in a straight run. Where there is room for two turns and headroom between flights, the stair climbs away from the street, returns on the other side of the hall, then climbs to the usual first-floor landing. The first step stays beyond the foyer doors. Plans with fewer than 27 street steps or insufficient landing space keep the straight layout, which can still fall short of a walkable landing.
- Blasts, bullets, and vehicles carve cells like the rest of the city; orphaned thin trim (`> 2` cells from solid support) drops automatically on sector edit (`Scratch::drop_thin`).
- Awnings and shop signs emit `Fitting` records rendered as meshes by default (`?fittings=0` disables for A/B), collapsing when half their backing rail breaks. Evening room lights match city window warmth (`engine/page/landmark-lamps.ts`).

Buildings that are more than a plain lot add an `HSV1` section after `HSX2` (`engine/core/src/houses/form.rs`). Each entry names its house and gives the true outline with its courts, the ground at every corner, how high a neighbour stands against each wall, which walls are on a street, and up to 24 upright masses with their tops. Storey heights, bay width, glass, frame and accent colours are optional, and 0 leaves them to the style. The loader checks every form with its house before it accepts the pack. `engine/sf/houses.mjs` passes a pack with forms on unread, because only the core reads them.

In `HSX2`, the upper four bits of byte 4 mark the sides of a lot that look on a yard, which get windows although no street is there. Byte 15 holds the single-home request in its lowest bit and how light the roof is seen from above in the other seven.

Where a new lot meets an existing building, the fit keeps projecting bays and exposed wall ends in place when a blank section of the shared wall can close the gap. Check for skewed bay sides and for gaps where a long facade meets a second lot. Inspect both ends after installation and after removing the new lot.

The core places generated buildings after existing authored landmarks in ascending order of the unsigned 64-bit survey key. Wings sharing a key stay in file order. The same order governs adjustments to neighboring survey walls. Public building indices (`whole_house`), extras and shop requests still refer to the original records.

Whole-cell queries consider the first two placements whose reach covers the column, including any cleared margins. Among them the first available tread and the first solid cell win. The separate quarter-cell pass can apply fine trim from both placements.

A live `HSE1` addition, move or removal updates resident raw and cooked tiles when the core accepts the rules. The core restores the affected survey rows, wall edges and terrain samples before applying the new lots in the same key and wing order. It refreshes sidewalk and bridge repairs and city fittings without reloading tiles or discarding player edits. A late curb survey can update the sidewalk beneath a bridge, and an isolated tile recomputes bridge spans when a replacement changes its walls. Changing only the shop order or reordering independent sites skips that work. Reviewed vacancies, shop exclusions and `ARC1` building traits still take effect at tile ingest.

For repeated city trim, the Rust registry prefers the complete placement and support record from the tile behind the fixing line. Ties and missing local records use fine tile order (smallest ground step, then tile origin X and Z, then survey order). An authored fitting has priority on a shared handle. Removing it reveals any resident city record. City damage follows the survey bounds, base, seed, vertex count, edge index and full part slot through lot changes and tile eviction until the Bay is cleared. These fields cannot distinguish every possible polygon. The wire and page fall history still use one 32-bit handle, so a collision can hide a part or alias a later event.

#### Explicit corner fit-out

Each fitted salon or boutique owns its entrance, displays, sign and staff room. Where the hem can clear the recorded grade by 2.2 m, two or three independently supported canvas sections shade that shop’s openings. The rail ends before the next room. This replaces the optional per-window awnings for fitted rooms only. Tall downhill bays can admit light above the awning. On short storeys the sign stands clear of the trim below the apartments.

On an exposed side street, the corner room and the staff room get separate windows where the grade allows. The partition and the corner pier stay intact. A high sill guards a drop, and the worktop goes under a low staff window when one fits. These windows do not create a second shop entrance.

A caller can supply one anonymous three-shop order in a complete `WRL1` blob to `world_rules_load` or live `engine.reloadRules(bytes)`. Use Rust `houses::record::encode_shop_uses` with the original 112-byte house record, its extras and three uses in increasing order along the original front. The optional 136-byte `HSU1` section contains the magic, one count byte (`3`), three category bytes (`1` salon, `2` boutique), then the exact `HSE1` and `HSX2` record bodies without their headers. The ordinary baker does not infer or add an order.

For both `engine/sf/build.mjs` and `engine/sf/live-dev.mjs`, pass one binary `--houses shops.hse1` containing `HSE1`, its matching `HSX2` and exactly one final `HSU1`. Build the core with `npm --prefix engine run core`. Assemble and check the file offline before replacing the watched copy atomically.

```sh
cat lots.hse1 order.hsu1 > candidate.hse1 &&
node engine/sf/houses.mjs write shops.hse1.tmp candidate.hse1 && mv shops.hse1.tmp shops.hse1
```

The reader asks the Rust rules loader to accept the order at default proportions. The live server uses the checkout's own core. Cold startup fails on malformed or missing inputs. Bake any requested `--houses` and `--traits` files before starting the watcher. A rejected watched update or manual `POST /__vw-live/reload-rules` leaves the last accepted bytes available without announcing a reload. This includes replacing an ordered file with ordinary houses at the same path. To remove the order deliberately, restart with a plain house file. For manual testing, `POST /__vw-live/set-files` can switch to a different file. Only the original command-line paths are watched, so use `reload-rules` for further edits to the new file.

The survey key and front corner must identify one wing. Two keys cannot claim the same front corner and orientation. The complete record pair must still match and the brick ShopStair plan must fit under the incoming tuning. A failed request rejects the entire load before replacing any houses. Older cores reject the section as unknown. Supply the same rules bytes to each core before loading tiles. For live tuning, put `HSU1` before the final `HTUN`. To change or remove an order, start with the original pack. Loading a complete rules pack without the section directly restores ordinary construction. No category is inferred and the section carries no tenant identity.

Live reload reads a saved pack's trailing `HTUN` before applying later edits. A rejected load leaves the previous settings and rules in place. To clear earlier tuning when restoring an ordinary pack, omit `HTUN` and pass `{ preserveTuning: false }` to `engine.reloadRules`.

### Local frontage trial

Private level-0 tiles can append an `SFF1` trailer after `SFST`/`SFPT` (copied by the cooker into `BAYC`, never pinned in a public release) to test explicit frontage intervals: `4B` magic `SFF1`, positive `u32` count, and `count × 12 i32` sorted non-overlapping records (`edge`, `parent`, `lo`, `hi`, `entrance`, `grade`, `use`, `category`, `year`, `land`, `height`, `confidence`). Both raw and cooked readers enforce strict bounds, valid codes, and a total fitting-work cap (`surface grid cells + vertex count`), fitting proposed displays against eaves, repaired sidewalks, stoops, piers, and garages. Verify with `cargo test --manifest-path engine/core/Cargo.toml --lib bay::tests::period`.

## FAR1: far faces

A `.far` file holds one band of one far tile or one first-view landing tile. [pack.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/far/pack.mjs) and [landing.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/far/landing.mjs) write it; `readFar` in [far-fetch.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/far-fetch.ts) decodes it inside the `far-unpack.ts` worker for [far.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/far.ts).

| Offset | Type | Meaning |
| --- | --- | --- |
| 0 | 4 bytes | `FAR1` |
| 4 | `u32` | JSON header length `L`, space-padded to a multiple of 4 |
| 8 | `L` bytes | JSON: `version`, `sections`, `styles`, `sun`, `grouped`, optional `delta` |
| `8 + L` | `n × 20` bytes | Faces. With `grouped`, byte `j` of face `i` sits at `j * n + i` for better Brotli compression. |

Each section specifies its frame (`pos`, `cell`, `c0`, `c2`), `start`, `count`, world bounds `lo`/`hi`, directional `runs` (1 up, 2–5 walls), and cumulative `lods` counts. Each face is five `u32` words:

| Word | Bits | Meaning |
| --- | --- | --- |
| 0 | 0–10, 11–21, 22–31 | `x`, `z`, and length along first section axis (section cells) |
| 1 | 0–15, 16–31 | Low and high `y` (10 cm cells) |
| 2 | 0–9, 10–11, 12, 13–28, 29 | Second-axis length; axis (0 top, 1–2 walls); side bit; shade; bit 29 = surveyed Transamerica Pyramid cladding |
| 3 | 0–23, 24–31 | 8-bit RGB colour (red highest) and window style |
| 4 | 0–31 | Building ID |

### First-detail tile encoding

`far/1` tiles support `grouped` + `delta: 1` encoding (~42% Brotli wire reduction over plain grouped tiles). Within each directional LOD slice, faces are sorted by building ID then 22-bit `(x, z)` Morton code, and delta-encoded across words 0 (Morton), 1 (low `y` delta + height span), and 4 (building ID delta). `far-unpack.ts` reverses the transform in 8,192-face chunks via `engine/page/brotli.wasm`, leaving GPU face words identical. Plain Brotli without custom dictionaries is used across all tiles and packs. Verify delta decoding and the 25% savings floor with `npm --prefix engine run core && node engine/test/far-delta.mjs` (append `--release <directory> --wire` to benchmark a release).

## Beside the release

`engine/sf/build.mjs` writes runtime assets alongside the page into `<out>` (`engine/dist-sf` by default), outside the release hash:

- **Bundles & packs:** Content-hashed modules, workers, AudioWorklet, Voxelmorphism kit, the compiled Wasm core, and `engine/page/brotli.wasm` (`engine/page/brotli-worker.ts`) under `<out>/assets/` (`--no-bundle` disables bundling); `VXPK` packs (`landing.pack`, `far0-*`, `horizon-*`, `far1-*`, `bay0-*`, `cars.pack`, `life-meta.pack`, `life-*`, `names-*`) under `<out>/sf/releases/<pin>/packs/` (`--no-packs` disables); `heroes.json` and `marks-squares.bin` inlined into `#realm`. Bundles replace `Math.hypot` with a non-boxing helper (`engine/sf/lengths.mjs`, excluding AudioWorklet).
- **Wasm & tile cooking (`engine/page/bay.ts`):** The main thread compiles the Wasm core once (`WebAssembly.compileStreaming`) and shares the `WebAssembly.Module` across sector, mover, tile-cook (`engine/page/bay-cook.ts`), and fine-core workers. Each `BAY1` tile cooks once off-thread into a flat `BAYC` pack (stripping wires and folding `SFPT` paint; `L2` omits `lows`/`highs`) for `< 0.6 ms` ingestion via `bay_load()`. Under `crossOriginIsolated`, immutable packs share zero-copy via `SharedArrayBuffer`; non-isolated phones serialize worker handoffs, cap raw fetches/cooks to 2 L0-first, and detach static buffers once idle. Non-core workers (`far-unpack.ts`, `sign-words.ts`) must be listed as `engine/sf/bundle.mjs` entries or the build fails.
- **Survey-derived graphs & Frame-1 shaders:** Complete cities (`transportVersion: 1` or `ground: 1`, 155 squares) take kerbs and marks from release graphs (check viaducts with `node engine/sf/check-highway-grades.mjs --dist <build>`, add `--require-footbridge` for layer-1 footbridges). Startup awaits only Frame-1 pipelines (`march-vis`, `march-shade`, `march-sun-compute`, `glow` core, `far` depth/opaque/seed) and warms secondary passes asynchronously after first picture.

| File | Format | Read by |
| --- | --- | --- |
| `<out>/page/valet/*.json` | Drivable vehicle specs from the pinned sculpted fleet plus `scooter` (excludes `onlyPolice`). Generated by `engine/sf/valet-fleet.mjs` (`--portraits`, `--strict`) and `engine/sf/ship-cars.mjs`. | Valet on-demand vehicle spawning |
| `<out>/page/valet/*.webp` | 600 × 273 three-quarter podium portraits per model and colour swatch (`node engine/sf/valet-podium.mjs`, verified by `node engine/test/valet-portraits.mjs` against `engine/test/fixtures/valet-roles/`). `build.mjs` fails if any portrait or role fixture is missing. | BayOS Valet app (transit keeps authored liveries) |
| `<out>/bay/marks.bin` | `MARK` (`0x4b52414d`) squares and style-encoded road/crossing/rail/wear segments | `bay/mod.rs` and `engine/page/marks.ts` |
| `<out>/bay/marks-squares.bin` | Same header with no segments | Every core before building sectors |
| `<out>/bay/junctions.bin` | `VJG1` junction graph folded from street graphs (`engine/bay/junction_graph.py`) | `junction-graph.ts` / `junction-maker.ts` ([macro routing](/macro-routing)) |
| `<out>/bay/kerbs.bin` | `KERB` (`0x4252454b`) oriented quarter-cell polylines. Optional sections in order are crossing ends and driveways (`CW01`), gutter elevations at tile seams (`SG01`) and sidewalk widths (`SW01`). Rebuild with the current terrain and core when the grade estimator changes. | `engine/sf/kerbs.mjs` → `bay_kerbs` |
| `<out>/bay/bridges.bin` | `BRDG` (`0x47445242`) elevated highway viaducts, ramps, barriers, and piers (`engine/sf/bridges.mjs` from `bridges-survey.json.br`) | `bay/mod.rs` / `bridges.rs` (`bay_bridges`, `bay_bridge_y`) |
| `<out>/bay/wires.bin` | `SFWR` (`0x52574653`) pole-to-pole catenary wire spans exported from `SFST` (`engine/sf/wires.mjs`) | `engine/page/catenary-wires.ts` / `engine/page/bay.ts` |
| `<out>/bay/map.bin` | `MAP1` (`0x3150414d`) v1/v2 street map (`engine/sf/map.mjs`) | `parseMap` in `engine/page/nav-data.ts` (minimap & GPS) |
| `<out>/bay/places.json` | Brotli-served street-snapped storefronts (`sf/brands.json`) and plazas (`sf/plazas.json`) written by `engine/sf/places.mjs` | `games/voxels-world/src/neighborhood.ts` |
| `<out>/bay/heroes.json` | Landmark placements paired with `/bay/landmarks.bin` (`LNDB` baked by `engine/sf/landmark-baker/src/heroes.rs`, loaded by `engine/core/src/landmarks.rs`) | Landmark & facade rendering |
| `<out>/bay/far-<sort>-<hash>.far` | `FAR1` bespoke far tile for landmarks with `far: "own"` (`engine/sf/far/own.mjs`, listed in `realm.bay.far`) | `engine/page/far-own.ts` (yields to voxel cells past 8 edits) |
| `<out>/sf/sculpted/<id>_base.vlod`, `<id>_hi.glb` | 5-tier sculpted vehicle packages (`VLOD1` L1–L4 base + glTF 2.0 L0 hero + optional `<id>_understructure.glb`, `engine/sf/vlod-read.mjs`, `engine/sf/factory-car.mjs`) | `engine/sf/build.mjs` (`LOCAL.sculpted`, 25 MiB static cap); served Brotli-only via `services/deploy/assemble.mjs` and `services/deploy/worker.mjs` |
| `<out>/sf/wheels/<id>.bin` | `WHL1` 3-LOD reusable wheel packs (`engine/sf/wheel-pack.mjs`, `engine/page/wheel-pack.ts`) | `engine/sf/build.mjs` (`realm.wheels`) |

### Checking a replacement car

Run `node scripts/fleet-factory.mjs` to list target IDs, then `node scripts/fleet-factory.mjs --compare <target> <car-core.json>` before restocking to catch lost seats, drivetrain changes, or missing role flags against the pinned driving record. Always inspect seat and wheel alignment on the actual mesh and test entry and driving in play.

### Sculpted street cars

The launch fleet ships **17 five-tier sculpted vehicles** (`VLOD1` + L0 hero GLB; zero voxel vehicle fallback):

- **Desktop:** Loads all five GLBs (`_hi`, `_traffic`, `_L2`–`_L4`) when shipped together, or loads the verified `VLOD1` base and streams `_hi.glb` on approach, verifying release digests.
- **Phones:** Load only `<id>_base.vlod` (L1–L4). Automatic street loading requires `vlodStreetReady` in the car manifest. Use `?sculptedCar=0` only for diagnostics.
- **Fleet specifics:** Car Podium and Valet display the L0 hero model. Transit vehicles (`bus`, `trolley`, `streetcar`, `cable-car`) keep route bodies while carrying player controls in `drive` and aligning wheelsets to rails. `caliber_hawk_patrol` is restricted to police and Car Podium (excluded from civilian traffic and Valet). `pious` (`Kensho Pious`) and `saloon` (`Marconi 3`) preserve their save keys. Verify Marconi 3 wheel-arch clearance and headlamps with `node engine/test/marconi-3.mjs`.

## How a release stays fixed

<Warning>
Never edit a staged release. Always stage a new release, which receives a new SHA-256 name.

- A release's name is the SHA-256 of its manifest, and every object is verified against its record when staged.
- `release.py --restock` refuses to overwrite an existing digest and never edits the pinned release or `current.json`.
- `release.py --panel` advances a staging pointer only with a receipt matching candidate, predecessor, tested Wasm, and panel spec, with no score below the previous pin or `engine/bay/panel-floors.json`.
- `engine/sf/build.mjs` builds only the release pinned in `engine/sf/pilot/current.json` by default and fails if it is missing from staging.
- `services/deploy/data.mjs pack` refuses a staged manifest whose SHA-256 does not match the pin.
- `services/deploy/data.mjs fetch` verifies the pin, index digest, and every restored file's length and SHA-256 (pass `--force` to redownload or pass a local `data.tar`).
</Warning>

### The data bundle

Machines without `~/.village` (CI and fresh clones running `./world`) fetch the pinned release from the GitHub Release asset managed by `services/deploy/data.mjs`. See [Deploy](/deploy#the-data-bundle) for commands and checks.

## Cut a new release

<Steps>
<Step title="Stage">
Run `release.py ROOT OUT` on a finished `full_run.py` output, or `release.py --restock` to replace only street life, vehicles, far tiles, the landing cut (`--landing`) or the generated buildings (`--houses`). See the [operator procedure](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/release.md).
</Step>
<Step title="Check geometry and spots">
For testing an external car record without touching staging, pass `--fast --extra-car <record.json>` to `engine/sf/build.mjs` and open with `?streetModel=<id>`.

For new tiles, build the candidate (`node engine/sf/build.mjs --from ROOT --fast --out DIR`) and run:
- `node engine/sf/check-carriageway.mjs --dist DIR` (`--strict-lanes` fails on pavement over OSM through lanes)
- `node engine/sf/check-steps.mjs --dist DIR` (verifies stair continuity, e.g. Greenwich St)
- `node engine/sf/check-streets.mjs --dist DIR` (kerbs, asphalt, slopes, markings; `--only e` checks risers and diagonal kerbs)
- `node engine/sf/check-street-mounds.mjs --dist DIR` (`--strict` fails on `>= 30 cm` road/pavement lumps)
- `node engine/sf/roof-profile-check.mjs --dist DIR --check` (flat facets, parapets, crane booms/pillars; add `--far --check` for distant faces or `--roofs` alone)
- `node engine/sf/check-spots.mjs --dist DIR` (sinkholes, disconnected foliage, `> 2.0 m` setback curtains, sloped awnings, missing sidewalks)
- `node games/voxels-world/places/sf/ad-boards/place.mjs --dist DIR --check` (every AI billboard stands cleanly; `--settle` re-grounds shifted boards)
</Step>
<Step title="Promote">
For new tiles, score the 16 panel places at street level and 100 m, then rerun with `--panel RECEIPT`. Restocks keep tiles and skip the panel.
</Step>
<Step title="Pin">
Ensure the release exists under `~/.village/engine/bay/450-city-paint/sf/releases/<digest>/`. Copy its manifest to `engine/sf/pilot/releases/<digest>/manifest.json` and update `engine/sf/pilot/current.json`.
</Step>
<Step title="Build and bundle">
Run `node engine/sf/build.mjs` (fills the quality-11 Brotli cache), then `node services/deploy/data.mjs pack`.
</Step>
<Step title="Commit">
Commit the pin, its manifest copy, and `services/deploy/data.json` together.
</Step>
</Steps>

### Saved edits and rebuilt buildings

An edit is saved as plain cells. Replayed in a city with other buildings, a sealed room can cover a real one and a hole can cut a solid wall. A world snapshot (link or portal, `engine/page/realms.ts`) therefore names the release when its manifest has `buildings`. That digest covers the survey, the rules, the skyline, both cores and the files beside the release.

| Snapshot | Original city | Same rebuilt release | Another rebuilt release |
| --- | --- | --- | --- |
| `v1`, no release | Opens | Refused | Refused |
| `v2`, `buildingRelease` | Refused | Opens | Refused |

- `buildingRelease()` in `bay.ts` answers for the page, or for the shared world it joined. `requireSameBuildings` compares before the first edit, look, clock or game rule changes. A refusal says which city the link came from and leaves the link in the address bar.
- Worlds without `buildings` still write and read `v1`, byte for byte. Older pages refuse `v2`.
- Capture and restore also stop if the release cannot be read, or if the page has run a core other than the pinned one. That happens in a world `serve.mjs` hosts with a full core while the city's pages load the browser one. That city still plays, since its release names both cores.
- **Live changes.** On a rebuilt release, `engine.reloadRules` and the house tuning sliders refuse any rules but the release's own, before the main core, the cache or a worker has them. Reloading the same bytes works. `engine.recore` and Studio's core swap refuse every core. Try other rules or cores on the original city, where both work as before.
- **Older trials.** A rebuilt release staged before the cores and files were pinned lacks `coreSha256`, `serverCoreSha256` or `inputs`. Pages, servers and the gameplay checks refuse it, and nothing converts it. Build it again from the same selection. That gives it a new digest, so its old snapshots and world files are refused and left as they are. They still open with the older checkout and the older build together.
- A server runs a rebuilt release only with the core and files it names, and binds each world's file to that release and core. [Hosting](/hosting#rebuilt-buildings) has the new file, the backup and the way back.
- **Not covered:** a trial staged with `--houses` alone, or rules reloaded onto the original city, changes buildings without changing the release. Nor does the digest cover the build's other files: the overhead wires, the map, the junction graph, and the far tiles of landmarks that ship with the page.

Check with `npm --prefix engine run check -- --only building-release,building-inputs,snapshot-buildings,bound-live-edits,stream-packs,world-packs,landing-folder`.

## What breaks if a format changes

- **Manifest field:** Update `release.py`, `released` in `bay/manifest.ts`, and counts in `build.mjs`. Existing releases keep their bytes, so the pin moves.
- **BAY1 field or array:** Update `read` in `bay/mod.rs`, writers (`bake.py`, `earth.py`, `tiles.py`), and parsers (`appearance.py`, `body_length` in `full_run.py`, trailer code in `street_furniture.py`, `paint_tile.py`, `compact_store.py`, and `sf/map.mjs`), then restage all tiles.
- **FAR1 face words:** Update writers (`landing/ina/matte.py`, `sf/far/bake.py`, `sf/far/heroes.mjs`), readers (`pack.mjs`, `landing.mjs`, `strike.mjs`, vertex shader in `far.ts`), and bump `PACKED` in `pack.mjs` so every far tile repacks.
