---
title: The San Francisco release
description: "The contract a realm loads: a pointer, a manifest named by its own hash, and the BAY1 tiles, far faces and street files it lists."
---

A release is San Francisco as a folder of static files that any HTTPS host can serve. One small pointer names a manifest by its SHA-256, and the manifest lists every other file with its length and hash. A realm pinned to a release always draws the same city, and a new city is a new release, never an edit to an old one.

[The city pipeline](/city-pipeline) says how the files are made. [Worlds as cells](/cells) says how the core turns a tile into cells. San Francisco's Place #1 manifest lives at `games/voxels-world/places/sf/place.json` (`PlaceManifest` schema v1, anchored at local `[0, 0, 0]`, #1505/#1506): it declares SF's geo origin, timezone, `/weather` HTTP observation adapter, `drivingSide: "right"`, `speedUnit: "mph"`, `activityProfile`, spawns, intro config, and place-agnostic capability extensions (`arrival`, `atmosphere`, `routes`), alongside pointers to the streamed voxel tiles, far faces, road graph, and sidecar packs (`/bay/landmarks.bin` from `engine/sf/landmark-baker`, `/bay/tunnels.bin` from `engine/sf/tunnels.mjs`, `/bay/rules.bin` from `engine/sf/place-rules.mjs`, `/bay/kerbs.bin`, `/bay/bridges.bin`). `engine/sf/build.mjs` validates and copies `games/voxels-world/places/sf/place.json` into the built realm's `place.json` and inlines `<script type="application/json" id="place-manifest">` into its `index.html`, and `engine/serve.mjs` also serves `/places/<slug>/place.json`.

## The shape of a release

```mermaid
flowchart LR
  Pointer["current.json<br/>the pointer"] -- "manifest, release" --> Manifest["releases/&lt;sha256&gt;/manifest.json"]
  Manifest --> Tiles["tiles/&lt;level&gt;/&lt;x&gt;_&lt;z&gt;.bay<br/>BAY1"]
  Manifest --> Names["names/&lt;square&gt;.json"]
  Manifest --> Graph["graph/&lt;square&gt;.json<br/>street graph"]
  Manifest --> Life["life/ and cars/<br/>index.json + objects"]
  Manifest --> Far["far/&lt;band&gt;/&lt;x&gt;_&lt;z&gt;.far<br/>far/landing/&lt;x&gt;_&lt;z&gt;.far<br/>FAR1"]
```

```text
current.json                                 the pointer: the only file that changes
releases/<sha256>/manifest.json              the manifest; its SHA-256 is the release's name
releases/<sha256>/tiles/<level>/<x>_<z>.bay  ground, buildings and trees (BAY1)
releases/<sha256>/names/<square>.json        street names and addresses for one square
releases/<sha256>/graph/<square>.json        the street graph for one square
releases/<sha256>/life/, cars/               street life and vehicles, each with its index.json
releases/<sha256>/far/<band>/<x>_<z>.far     the far model's faces (FAR1)
releases/<sha256>/far/landing/<x>_<z>.far    the faces seen from the first view's eye (FAR1)
```

`engine/sf/release.py` writes this layout, and `engine/bay/ground_stage.py` a copy of a release with its street ground laid again (#2418). A square is a 1 km square of UTM zone 10N named by the kilometres of its south-west corner, for example `551.7_4183.5`.

## The pointer

```json
{ "version": 1, "release": "<64 lowercase hex>", "manifest": "releases/<64 hex>/manifest.json" }
```

`manifest` is relative to the pointer's URL. `release` is the SHA-256 of the manifest's exact bytes, including its final newline. `release.py` writes the manifest as JSON with sorted keys, no spaces and a final newline, so the same content always has the same name.

There are two pointers:

| Pointer | Who moves it | What reads it |
| --- | --- | --- |
| `<out>/current.json` in a staging folder | `release.py --panel`, after the visual panel passes. It also carries `panelSha256`, the hash of the receipt saved beside the release. | `release.py` (the previous pin for the next promotion), `build.mjs --staged` |
| [engine/sf/pilot/current.json](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/pilot/current.json), committed | A person, by editing it in a commit | `engine/sf/build.mjs`, `deploy/data.mjs` |

The committed pin is what ships. Beside it, `engine/sf/pilot/releases/<sha256>/manifest.json` keeps the current manifest and older manifests referenced by code, tests or configuration. Git history holds the other manifests. The tiles are never in git.

`build.mjs` (by default) and `deploy/data.mjs pack` (always) read the pinned release from `~/.village/engine/bay/450-city-paint/sf/releases/<sha256>/`, so a release must be staged, copied, or restored there with `node services/deploy/data.mjs fetch` before it can build, restock, or ship. Non-`--fast` `build.mjs` runs default to bundling the slim `--no-default-features` browser core Wasm without overwriting a local full-feature build used by offline tools and tests (pass `--full-core` to opt out, or `--browser-core` to enable it with `--fast`). When a pre-generated AI audio pack exists at `engine/page/sound/ai/manifest.json`, `build.mjs` also copies `engine/page/sound/ai/` into the static build and rewrites the bundled manifest URL to point to it.

## The manifest

| Field | Meaning |
| --- | --- |
| `version` | `1`. A reader refuses any other. |
| `frame` | `"10n4250"`: UTM zone 10N, origin 500,000 m east and 4,250,000 m north. x runs east and z south, in 10 cm cells. A reader refuses another frame. |
| `credits` | Lines to show the visitor. The page shows them with the street name. |
| `levels` | Three levels of tiles, finest first. |
| `names` | Square name to a record for `names/<square>.json`. |
| `graph` | Optional. Square name to a record for `graph/<square>.json` ([street graph](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/streets.md)). |
| `life`, `cars` | Optional. Each is `{index, objects}`: a record for the producer's `index.json` and a record per object. |
| `far` | Optional. The far model's listing. |

Every file is named by an **object record**: `{"path", "bytes", "sha256"}`. `path` is relative to the manifest. `bytes` and `sha256` describe the decoded file, so a host may send it Brotli-compressed.

Each level has `level` (its index), `size` (a tile's side in cells), `gstep` (the ground sample step in cells), `tiles` (key to record) and `sea` (keys verified to be open water). A tile's key is `floor(x / size)_floor(z / size)`, negative keys included.

| Level | Tile side | Ground step | Used for cells up to |
| --- | --- | --- | --- |
| 0 | 250 m (`size` 2500) | 1 m (`gstep` 10) | 0.8 m |
| 1 | 1 km (10000) | 2 m (20) | 1.6 m |
| 2 | 4 km (40000) | 16 m (160) | coarser |

The core and the page choose a level by the same rule, `least_step` in [bay/mod.rs](https://github.com/voxelwright/voxelwright/blob/main/engine/core/src/bay/mod.rs). The sizes come from `LEVELS` in [earth.py](https://github.com/voxelwright/voxelwright/blob/main/engine/bay/earth.py).

### Street life and vehicles

`life.index` is `life.py`'s `index.json`: `{version: 1, frame, life: {square: record}, transit}`. `release.py` refuses a life index whose frame differs or whose squares are not exactly the release's `names`. Its objects are one per square plus `transit`, the streetcar, cable car, bus and trolleybus routes. `cars.index` lists the vehicles by id, and each object is `<id>.json`. A hero car (one baked from a photo-made model, such as the Caliber Interceptor `patrol`) also draws from sidecars its record names by content, `<sha256>.hms` and `<sha256>.png` beside it; each is an object of the release too, and `release.py` refuses one whose name is not its own hash. Every object must match the length and hash its index gives. The formats are in [streets.md](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/streets.md) and the docstring of [life.py](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/life.py).

### The far model

`far` is the listing [pack.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/far/pack.mjs) writes, read by `far.ts` as `Listing`:

| Field | Meaning |
| --- | --- |
| `version` | `1` |
| `size` | `5000`: a far tile is 500 m on the frame's grid. |
| `bands` | `[4, 1, 0]`: band 0 holds faces 4 m and larger, band 1 faces 1 to 4 m, band 2 the rest. |
| `lods` | `[16, 8, 4, 2, 1, 0.5, 0.25]`: the face sizes, in metres, each run counts down to. |
| `tiles` | Key to an array of three records or `null`, one per band at `far/<band>/<key>.far`. An unlisted key has no far coverage. |
| `credit` | One line, added to the manifest's `credits`. Partial tile replacements combine the previous and incoming credits. |
| `wedge` | Optional. The finer photographed wedge: apex `at` in cells, bearings `from` and `to`, reach `far` in metres. |
| `light` | Optional. `fill` and `gain`, the light the wedge's colours were fitted under. |
| `ground` | Optional. Tiles entirely covered by the surveyed square footprints. A tile can take over from the coarse terrain once its required bands arrive. An older listing without this field keeps the coarse terrain. |
| `landmarks` | Optional. Tiles that supply only landmark faces. They draw over the coarse terrain. |
| `landing` | Optional. The faces seen from the first view's eye: `eye` in cells, `tiles` as one record per key at `far/landing/<key>.far`, and the camera it was cut for, such as `fov`, `size`, `yaw`, `pitch` and `heights`. |

`release.py` refuses a far listing unless `version` is 1, `size` is 5000 and `bands` is `[4, 1, 0]`, and it checks each object's path, length and hash. A first-view cut's tiles must be keys the far listing has.

**The Bay horizon.** The ray march intersects the sea only inside its level boxes. The far pass fills the missing view with a sea-level plane and a smooth 500 m terrain mesh from the Bay bake's cached Mapterhorn elevation data. The mesh includes the East Bay shoreline and foothills, and the backdrop also provides relief wherever Marin extends beyond the level boxes. Both surfaces fill unresolved background pixels and are depth-tested against streamed far faces. They share the realm's sunlight, sky reflection and haze. The backdrop needs no release objects or additional tile requests.

The distant mesh describes broad relief. Marin's streamed terrain resolution and the lidar tree shapes on Twin Peaks come from the release assets. Improving Twin Peaks for a postcard requires rebaking the affected crown and terrain data and restocking the far tiles. The full Bay bake is needed only if the upstream near-tree representation changes across the city.

Run `node engine/test/far-bay-horizon.mjs` to check the terrain rays without a GPU. On a GPU host, run `node engine/test/far-bay-horizon.mjs --gpu --dist PATH --shots DIR` against a current SF build. The frame check uses 8 levels and an 8 × 8 × 8 grid to reproduce the sea cutoff. It waits for the SF loading overlay to dismiss, hides DOM HUD overlays, and reads the open-Bay water and East Bay shore at noon, midnight, and fog (`0.55`) from (52600, 400, 61500) metres, yaw 53°, pitch −5°, roll 0°, and vertical field of view 22°. Point `--dist` at a build from before the change to check the regression detector.

## What a reader checks

`released` in [bay/manifest.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/bay/manifest.ts) reads a release this way:

1. Use the build-inlined `pinned` pointer in `#realm` when present (`engine/sf/build.mjs` embeds `{ version, release, manifest }` and the 12-hex build `commit` — wired into `main.ts` telemetry/feedback `build` as `city-4@<commit>` — alongside low-priority `<head>` preloads for the Wasm core and `manifest.json`), and revalidate `current.json` in the background so the service worker prunes superseded release caches. Otherwise fetch the pointer once per page load with `cache: 'no-cache'`. Refuse a `version` other than 1 or a `release` that is not 64 hex digits.
2. Fetch the manifest once, compare its SHA-256 with `release`, and hand its parsed `far` listing (`Source.farListing`) to [far.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/far.ts) so the manifest is never fetched or parsed twice. Refuse a mismatch, a manifest `version` other than 1, or another `frame`.
3. From then on, ask only for what that manifest lists. A key in `sea`, or a key no level lists, is water and costs no request.
4. For a listed tile, check the length and the SHA-256 against its record. Retry, then fail. A listed tile that does not arrive is a load error, never water.

## Loading metrics and caching

The page requests nearby L0 and L1 terrain at high priority. It reads L0 from 500 m squares of four tiles and the first layer of distant detail from 1 km squares of four meshes. Missing packs and `?packs=0` use the original files. Each reader copies its member before the pack can be evicted. The phone cache drops even a single oversized pack after the last reader finishes.

The coarse horizon keeps its full range. Small coastal groups share horizon packs with up to 5 MiB of tile data each. Up to two low-priority detail reads run together. Only visible tiles beyond the inner 92% of voxel reach qualify. Phones require at least 1.2 pixels of projected detail and stop at 2.2 km. Only desktop High and Ultra request the finest layer, between the voxel handover and 1.2 km. At 10 m/s and above each detail layer admits one new object per 90 seconds. The first detail layer favours the pack one kilometre beyond the handover in the direction of view. Other tiles in that pack remain eligible and normal loading resumes when the camera slows. A reversal (the view more than about 120° from the heading the current pack was chosen for) lets each detail layer start one new object instead of waiting out the 90 seconds. The grant waits until the heading has held within 10° for 300 ms, so the new pack is aimed along the settled heading and never along one mid-turn. Reversals open the pace at most once every 20 seconds, so a drive that keeps turning still pays for few packs (`DriveDetail.turned` in `engine/page/far-stream.ts`, #1663).

`node engine/test/far-turn.mjs` replays a cold 60 mph drive with a fast 180 through the same visibility, wants, ordering, pack aim and pace. It models one link (25 Mbit/s for desktop, 12 Mbit/s for phone, 40 ms latency), the planner's 12 or 6 objects in flight and at most two detail reads. With no options it uses a synthetic grid sized to the pin's mean band sizes (CI). It fails unless visible first detail beyond the handover returns within 10 seconds of the turn on both tiers, including with the coarse band already held. It also fails if the same drive without the reversal grant meets that bound, if a detail start after the turn is aimed more than 10° from the settled heading, or if the turn adds more than one detail start. `--release <directory>` replays the staged release with each object's quality-11 copy. A pack is counted as the sum of its members' copies, and the far0 horizon bundles are not modelled. This replay is a simulation: it has no GPU, uploads, eviction or real network.

| Pin `97b6418b9d4b`, replay from 24th and Castro eastbound, 180 at 40 s | Desktop High | Phone Medium |
| --- | ---: | ---: |
| First drive: first visible detail beyond the handover | 4.3 s | 4.8 s |
| After the 180, before #1663 | 53.3 s | 53.8 s |
| After the 180, with the reversal grant | 3.4 s | 7.1 s |
| Bytes in 100 s, straight / with the 180 (before #1663) / with the 180 | 15.24 / 23.44 / 24.42 MB | 7.33 / 15.72 / 16.70 MB |
| Share of the visible skyline beyond the handover holding detail, 5–20 s after the 180 (before #1663: none) | 8–19% | 65–73% |

The reversal costs one extra 1 km detail pack (0.98 MB) on each tier. Most bytes after a turn come from the coarse band of the new view, which is loaded before any detail. Desktop's wider view still shows mostly the coarse skyline, because the pace admits one pack and a pack covers a 1 km square. A drive that keeps reversing can start a detail pack every 20 seconds instead of every 90. `cold-drive.mjs` keeps its budgets only because its route never reverses. Production runs code from before #1620, with neither the pace nor this grant. Both exist on main and the dev site only.

A verified manifest identifies tiles by SHA-256 of their decoded bytes. New builds also publish hashes for transport packs. The browser can reuse stored wire bytes across release paths and can skip decompression and cooking entirely for a matching cooked BAYC recipe. The recipe includes the Wasm digest, format, style, wire policy and bridge survey. Lamp and wire indices travel with the cooked data. Devices without OPFS or Web Locks continue through the regular fetch path.

The store caps the cache of fetched copies and cooked tiles at the smaller of 1 GiB and 35% of the browser quota. Cooked tiles have their own cap within it: 192 MiB on a desktop and 128 MiB on a phone. Each batch reserves room under both caps and leaves 10% of the origin quota free, accounting for other storage on the origin. Offline pins take priority. A replacement reserves the larger of the old and new sizes until the file closes. If the close fails the old copy stays indexed. Writes evict the least recently used payloads to fit. Manifest maintenance removes hashes absent from pinned and two recent manifests. `node engine/test/stream-r3-cache.mjs` exercises four browser visits with twenty real tiles, one changed tile hash and a change to the cooker alone.

### Keeping a Place on the device

Settings → Audio & Sys → Offline play downloads the current Place for offline play (`engine/page/offline.ts`, `offline-ui.ts`). It works for any Place whose page reads a release pointer, by its `place.json` id and name. The section shows the exact download size for the device's tier, a progress bar, Pause, Resume, Cancel, what the store holds and Clear local cache. On an iPhone or iPad Safari tab it notes that adding the game to the Home Screen stops Safari's seven-day storage wipe. A download asks the browser to persist the store.

On a supporting browser, an explicit download with exact wire sizes uses Background Fetch for the missing objects. The browser can show progress and continue transferring while the game is suspended. The service worker stages responses until the game resumes and checks each digest before committing to OPFS. The Place becomes available once that check finishes. If registration is unavailable or refused, the same resumable download runs in the foreground.

A kept Place stores each object once under the SHA-256 of its decoded bytes. It stores the Brotli copy when available and adds a one-byte format flag per object. Cooked tiles stay in their bounded cache. The cache and cooked tiles never evict a kept Place’s copies.

| Runtime request | What the install keeps |
| --- | --- |
| Release and terrain | The verified manifest, every terrain level, the landing cut and every far band the device uses. Phones skip the finest band. |
| Streets and traffic | Each names square, the life index, its squares and transit routes. |
| Cars and people | The vehicle index, models and sidecars, loose fleet models, parked car, shipped mesh and wheel packs, character manifest and skins. The distant fleet is generated by the game code. |
| Routing and surroundings | The GPS map, places, junctions, race courses and obstacles, marks, kerbs, bridges, wires, landmarks, tunnels and rules. The build folds the source graphs into the runtime graphs before deployment. |
| Transport packs | Individual members by digest. An installed city opens the loose members directly so a single changed street does not require the whole pack again. |

The SF build adds an `offline` inventory to its copy of `current.json`. It lists the manifest size and each file outside the release with its path, SHA-256, decoded size and stored size. The immutable manifest still identifies the release. Beside it, wire.json gives the stored sizes of release objects after compression. Without those sizes Settings estimates the download and counts files as they arrive. The service worker handles the application shell separately.

On the full SF build of release `97b6418b9d4b`, a phone keeps 5,988 objects with 797,755,207 payload bytes. A desktop adds 32 finer far objects for 817,605,303 payload bytes in total. With one flag per file the stored payloads occupy 797,761,195 and 817,611,323 bytes respectively, excluding filesystem and index overhead. Public assembly omits both race files from the inventory and the download (17,029 bytes on this build).

With exact sizes, the meter follows bytes during transfer and then shows checking progress while importing a native download. The storage total counts committed payloads, including any part of a failed batch that made it to disk. When the manifest is available, Settings checks the index against the actual filenames and confirms that the store holds and protects every hash this device needs before promising offline play. A desktop opening a phone copy can Resume to add the missing detail. A phone can use a complete desktop copy as it stands. Resume also repairs missing objects in the same release. If the release pointer is unreachable at startup, Settings uses the last recorded completion.

When the pointer names a newer release, the update fetches only the hashes the store lacks. The kept set includes the old and new releases until the new one is complete. It then switches to the new release alone, which prunes the old release's orphans. Interrupting an update leaves the old release complete.

About 20 seconds after the page settles, a desktop or installed app can resume a previous visit’s unfinished download or update one object at a time. This requires reported Wi-Fi without metering, Save-Data or a 2G/3G speed rating. Unknown links wait for Resume or Update. The game checks the connection again at idle and before each request. Pause stops automatic work for this visit. Pause lets the current batch finish. Cancel and Clear local cache revoke earlier writes, including a batch that finishes after Pause. A new download gets its own claim. Foreground downloads wait for nearby terrain before each object. A background download waits for nearby terrain before submitting low-priority requests. Once submitted, the browser schedules the transfer and it can compete with play for bandwidth.

Starting a race keeps its corridor in the store. The corridor holds terrain within 500 m of the line at the finest level, 1.5 km at the middle one and 16 km at the coarsest, the far model's coarse band and the finer far bands near the line. The coarsest level reaches the horizon because the world asks for it wherever the far model has no ground. The planner merges overlapping intervals within each tile row in first-visit order. The countdown waits for at most 40 MB of it, measured from the release's listed wire sizes: the terrain and coarse band the car needs first along the line. What the start itself needs is never left out, even past 40 MB. The rest of the terrain follows in the order the car needs it, then the finer far bands. A release without those sizes waits for all terrain and the coarse band, since sizes would be guesses. Ending the race or choosing another course stops the download. What came stays in the store.

The far reader checks the store before a pack, so a kept tile makes no request. A corridor is ordinary cache under the cache's cap. After each stage the downloader checks the index and makes one repair pass for earlier hits evicted while writing that stage. If new writes have already disappeared, or the background displaced what the countdown waited for, it reports failure. The race can still stream missing tiles on demand.

The cold countdown target remains 20–40 MB. `node engine/test/stream-r5.mjs` checks every course's split: nothing lost or asked twice, everything a car on the start can ask for inside the wait, and the rest in route order. With a linked SF build, `node engine/test/stream-r5.mjs --budget` also sizes each object by its Brotli copy (or plain file), fails if a countdown exceeds 40 MB, and prints planner medians. Each digest counts once and transport headers are left out. On release `28814519bec3`, either tier (Neon Alley uses the race's gate fallback on this graph):

| Course | Countdown (bytes) | Terrain after it (bytes) | Phone detail (bytes) | Desktop detail (bytes) |
| --- | ---: | ---: | ---: | ---: |
| Bay to Broadway | 39,996,561 | 6,324,736 | 59,650,593 | 168,134,711 |
| Neon Alley Circuit | 39,097,512 | 0 | 52,043,666 | 159,134,952 |
| Hillcrest Free-For-All | 39,852,556 | 27,240,046 | 94,465,205 | 185,661,919 |

The following terrain arrives before a car driving 200 km/h needs it on a link of 2 Mbit/s or more. That figure is arithmetic over these sizes, allowing for one 6 MB write batch. It ignores latency and the game's own requests.

`node engine/test/stream-r5.mjs` checks this without a browser. It uses the real store, downloader, planner and the readers' first step against a counted network and in-memory OPFS. A release bump that changes 10 of 200 terrain tiles fetches those 10 and prunes the old hashes. An interrupted update keeps the old release and resumes. Three laps after the corridor is kept make no request. The same laps without it do. The kept copies are the compressed bytes, cooked tiles stay under their cap and cache pressure never evicts a kept Place. It does not drive a real lap through the renderer. Its lap asks for what the corridor's reach and `wantsFarDetail` allow at 1080 lines and 0.75 pixels.

For a full transfer on loopback, run `node engine/test/lib/offline-release.mjs <previous-build> <current-build>` with two directories made by `node engine/sf/build.mjs --out <absolute-directory> --br-only releases/,bay/`. Supply the previous staged release with `--staged` when building the first directory. This needs Chromium with Background Fetch and WebGPU. The test checks both tier plans against the files, runs the desktop installer through Settings controls in a temporary browser profile, and compares response body sizes to the files in origin-private storage. It exercises quota exhaustion, clear, pause across reload, a release update, wrong content, native repair and a new game tab with the network disabled. The application shell gets one online launch before disconnection.

`node engine/test/stream-r3-cache.mjs` also checks the bundled startup and routing worker in Chromium on a staged SF square. It clears Cache Storage and blocks city requests before each fresh visit, during an interrupted update and after resume. It reads street names, ingests roads and transit, routes a vehicle and loads a car and its mesh. The test supplies the shell and leaves the renderer off.

Run `node engine/test/cold-drive.mjs` against a linked SF release. The 6.04 km test samples a forward-facing phone in portrait at Medium and a desktop in landscape at High, both at 60 mph with a fixed eye elevation of 50 m and a 500 m handover. It charges entire Brotli objects, rebuilding missing packs in temporary storage on older releases. The test requires a visible first-detail tile extending past the handover at three quarters of the samples. It replays the trace through the bounded pack readers and service worker with simulated origin-private storage and warm L0 hits. Both passes start with empty in-memory pack caches. It does not measure network latency, GPU residency, browser eviction, device memory or picture quality.

`deploy/assemble.mjs` adds a Cloudflare 103 Early Hints `Link` header (`rel=modulepreload`) on `/` for `/assets/main-<hash>.js`, marks `/assets/*`, `/loading-*.webp`, `/loader-*`, and `/kit/voxelmorphism-*.css` immutable for a year, keeps the PWA precache shell lean (core UI fonts only; optional fonts cache lazily), and `deploy/sw.js` serves the loader's content-hashed postcards (`/loader-*.webp`) cache-first with Navigation Preload enabled. On cold visits, `engine/page/pwa.ts` defers `/sw.js` registration until the first near view is ready so install precaching never competes with initial boot bandwidth. On zahynailo.dev's `/`, a still of the view paints first and `services/site/static/home/home.js` imports the live view after it. That view reads its city's stored Brotli copies through `engine/page/stored.ts`, as the realm does, on the page and in its workers (#2288).

Before the opening near view (`seen.near` / `loading.done()`) resolves, the page bounds pre-interactive transfer to what is needed to draw frame 1:

- **Honest 'Ready Before Camera Handoff' boot gate (`games/voxels-world/places/sf/main/boot-gate.ts`, `engine/page/world.ts`, `engine/page/mover.ts`, `games/voxels-world/places/sf/main/frame-loop.ts`, #1611, #1669):** zahynailo.dev's still view makes only the cells its frustum meets (`places/sf/landing/view.ts`). Playable San Francisco boots launch Tier 2 immediately behind the opaque `#loading` cover and hold the cover through three honest stages (**World & collision**, **Fleet meshes**, **Shaders & warmup**) until: (1) all `L0/L1/L2` (and inner `L3 < farFrom`) sectors (`World.spawnRadiusProgress`), `street-furniture` GPU views, and `mover` collision tiles (`waitMoverCollision`) within ~280 m of spawn (180 m on phones, plus the 300 m forward Bay Bridge runway corridor on `?intro=1`) are uploaded; (2) the `husk-street` and sculpted car pipelines and nearby street cars are ready in GPU memory; (3) `play-hud`, `realm-ui`, and audio are initialized; and (4) all `'boot'` + `'first5m'` shaders, Tier 2 overlays, and registered `ShaderWarmupProvider`s finish compiling followed by 2 hidden full-scene warmup frames (`runHiddenWarmupFrames(2)`) and `device.queue.onSubmittedWorkDone()`, sealing `gpu.pipelines` (`markShadersReadyFinal()`) before dismiss. Optional failures (`street-furniture`, `mover-collision`, partial world sectors, `husk-warm`, `street-life`, `play-hud`, `realm-ui`, `audio`, external shader providers, warmup frames, GPU drain) degrade playably with structured `diagnostics` and selective `retry()` recovery, while required failures (`main-tiles`, `survey`, empty/errored `world-sectors`, failed/incomplete `shaders`) transition to `stage: 'failed'` with `ready: false`, refuse `markDismissed()`, signal `loading.fail()`, and offer in-place **Try again** recovery (`games/voxels-world/test/boot-honest-gate.mjs` with `--gpu`, `--matrix`, and `--webkit`).
- **Deferred packs, map, and street life (`games/voxels-world/places/sf/main.ts`, `engine/page/far.ts`, `engine/page/bay.ts`, `engine/page/entry.ts`):** `far.ts` asks for only `landing.pack` (no `far0-*.pack`, both fetched in the `far-unpack.ts` worker) before `shown()` at the landing viewpoint and admits all landing-cut slices in one pass (paced by `withUploadSlot`); `<out>/bay/map.bin` and `<out>/bay/places.json` load decoupled from `boards.ts` so arrival completes even if `boards.ts` is slow or fails; on default arrival, `#loading` stays up until both `bootGate.ready` (shifted automatically to the resolved arrival goal) and the 3D arrival map are ready (no premature dismissal onto `#arrival-veil` or the first view); `/sw.js` registration still waits until the loader dismisses (`loaderDone`).
The loader fades its postcard and progress strip together. This keeps a bright picture from flashing through the strip during the handoff to play.

Measure cold desktop, cold mobile, and warm repeat loading metrics (TTFB, FCP, LCP, TBT, CLS, boot stages, Brotli wire bytes, deferred-asset leakage, and duplicate fetches) against any built SF folder with `node engine/test/load-metrics.mjs --dir <dist-sf> [--compare <baseline.json>] [--check] [--details]`.

The page hashes with `crypto.subtle`, which exists only in a secure context (HTTPS or localhost). Elsewhere it checks tile lengths only, and `Source.checked` is false. Names and far objects are fetched by the paths their records give, and street life and vehicles by the paths their indexes give, all without a length or hash check.

## BAY1: a tile

A tile (or a baked square, called a pack) is little-endian binary. `read` in [bay/mod.rs](https://github.com/voxelwright/voxelwright/blob/main/engine/core/src/bay/mod.rs) is the reader. [bake.py](https://github.com/voxelwright/voxelwright/blob/main/engine/bay/bake.py) and [earth.py](https://github.com/voxelwright/voxelwright/blob/main/engine/bay/earth.py) write it, and [tiles.py](https://github.com/voxelwright/voxelwright/blob/main/engine/bay/tiles.py) cuts squares into tiles. The reader checks every length and refuses a pack whole if anything is out of range, and `bay_load` returns -1.

The header is 16 `int32` words:

| Offset | Word | Meaning |
| --- | --- | --- |
| 0 | 0 | `0x31594142`, the bytes `BAY1` |
| 4 | 1, 2 | The square's corner x and z, in cells |
| 12 | 3 | The square's side, in cells |
| 16 | 4 | `gstep`: ground sample step, cells. Must be above 0. |
| 20 | 5 | `gw`: ground samples a side. Must be above 1. |
| 24 | 6, 7 | First ground sample's x and z |
| 32 | 8 | `tstep`: top sample step. 0 means there are no top arrays. |
| 36 | 9 | `tw`: top samples a side |
| 40 | 10, 11 | First top sample's x and z |
| 48 | 12, 13, 14 | Counts: buildings, outline vertices, trunks |
| 60 | 15 | Flags. Bit 0: a walls array follows the tint. |

The body follows at byte 64, in this order:

| Array | Size | Meaning |
| --- | --- | --- |
| ground | `gw²` × `i16` | Ground height, cells |
| top | `tw²` × `i16` | Height of what stands (a roof, a crown). `-32768` means nothing stands there. |
| class | `tw²` × `u8` | The low three bits identify road (0), pavement (1), grass (2), earth (3), sand (4), water (5), yard (6) or rock (7). Flag 8 means canopy. In coarse packs flag 16 means a building. On a half-metre grid, flags 8 and 16 together mark a canopy sample raised by a planted tree. The loader strips flag 16 before terrain repair and excludes those samples from survey cleanup. On a road 32 is paint and 64 a rail; on pavement 32 is a flush crossing, 64 a flight of steps (drawn unramped in level treads of two cells, 20 cm, where steps lie all round and no road within a metre; nothing short grows on it) and 128 a kerb. |
| tint | `tw²` × `u8` | A palette colour for the top |
| walls | `tw²` × `u16` | Only with flag bit 0: the wall kind over each sample, in coarse packs |
| buildings | count × 6 `int32` | First vertex, vertex count, wall kind, trim kind (bits 16 and up carry what photographs showed of the walls, `Evidence` in `bay/mod.rs`), style bits, base height |
| vertices | count × 3 `int32` | x, z, and flags for the side starting here: 1 open air, 2 street, 4 ends a ring, 128 an eave height in bits 8 to 23, facade cues in bits 24 to 29 |
| trunks | count × 4 `int32` | x, z, crown top, packed trunk word. Bits 0–7 give trunk radius and 8–15 give crown radius in cells. Bit 16 marks palms, 17 a known form, 18 a fan palm, 19–21 the broadleaf form and 22 an explicitly planted tree. |

The building's style word packs cells per storey (bits 0 to 7), cells per bay (8 to 15), a home flag (16), a special form (17 and 18: 1 Coit Tower, 2 the Transamerica Pyramid, 3 a tall lobby or arcade), a triple-storey flag (19), the ground floor's use (20 to 22) and a seed (24 to 31).

Style C is the default on a normal launch and with `?style=c`. Reload with `?style=default` to compare the previous street. In Style C, ordinary shop displays and canopies step along the street in level sections. Each section takes its own ground height and checks the eaves above it. A low return can rule out one section while its taller neighbour keeps its canopy. The core uses the existing ground samples, wall edges, facade flags and ground-floor use in the fine tile. Both fresh tiles and cached packs extend the height bounds into the pavement block for projecting bays and awnings. The upper bound includes the highest surveyed street eave even when the longest edge is lower. Where the eave is unknown, the bound also covers the roof samples used by projections. The near view uses those same tiles to fit canvas and joinery. In the shop window experiment a matched fascia selects fabric for the pitch, lining, hem and both ends together. The existing canopy flag still decides whether a shop has an awning. Fitted walk-in entrances take precedence over decorative displays. The fit reserves both the approach to the door and the width of the glazing. The tile format is unchanged.

From the repository root, run the following command to check every walk-in shop entrance in the default SF build.

```sh
npm --prefix engine run sf -- --only sf-storefronts --style-c --dist dist-sf
```

The storefront test resolves relative `--dist` paths from `engine/`, so `dist-sf` selects `engine/dist-sf`. For a build elsewhere, pass its absolute path. It fails if a drawn panel crosses the opening of any fitted room or if a registered landmark carries trim from the building it replaced (#2318). The Union fixture streams the block and checks that the shop beside a residential entrance keeps its stock and sign within the available span. A bare shelf fails the merchandise check. Even an edit that writes air into the reserved entry fails this check. The fixture also checks that the original door trim survives. The Columbus road fixture traces the sightline from the street through real glass to stock, checks light and sign placement, chips the pane and walks the player through the narrow door. Removing a header must turn off its light. The Columbus deli fixture checks the street revision across two identical queries, the downhill edge of a shop, the gap between separate cuts and both distant canopies. The test also saves and restores a room beside an ordinary edit and checks that only the room keeps its fitted trim. The deli check breaks the front pane and then a bottle behind it. It checks the neighbouring bottle and canopy after each hit and walks the player in and out. Fresh copies take hits at the bottle base, shelf, jar tier and top of the pane. These must leave the canopy and upper storey in place. The Grant fixture checks that a cut in the mural marks it there and nowhere else, a cut out in front leaves it as it was and an edit on the opposite pier leaves the blade sign intact. It makes three separate cuts at the lower edge of a projecting sign, its tip and its upper bracket. After each cut it checks that the sign and both brackets disappear and the shop fascia stays in place.

SF staging carries three reviewed residential footprints into the near tiles. At Haight and Ashbury a warm cream wall replaces a pink tint. On Valencia Street a slate blue-grey replaces ochre. One Russian Hill apartment has a smooth wall finish. Each field comes from multiple photographs and a separate street view of the same outline. A colour sets bit 16 of the trim word. A material-only record changes the material nibble. Previously painted buildings and known cladding keep their appearance. The operator can supply another credited survey in the same frame with `release.py --facades FILE`.

A cleared lot can still have an old building outline. On a fine tile the core leaves it open when the outline and its projections fit inside the tile, it has no usable roof or surveyed eave, and at least 80% of its half-metre samples lie within 50 cm of the ground. The test needs at least 16 sample positions inside the outline. The bake fills narrow gaps from neighbouring samples before the core sees them. Only values still missing in the baked tile count against coverage. A roof section at least 2.2 m above the ground keeps the building. The cooked tile keeps the original row with an eave of `-32768`, so the other buildings retain their indices.

A footprint can cross a tile edge, or be too small for the half-metre grid to distinguish a roof from overhanging leaves. For three Mission Bay outlines the original 25 cm survey and aerial imagery settle the question. The large outline has ground returns on both sides of the seam. The two smaller ones have low vegetation or multiple returns along the edge of a tree canopy. The SF build and the server fallback for a pinned release without a rules pack require matching SHA-256 digests for every fine tile covering each outline. A change to either side of the seam withdraws the decision on both sides. Check the source again before updating the digests in `engine/sf/place-rules.mjs`.

The SF shell and release pointer name the current `bay/rules-<sha256>.bin` by its content digest. A cached shell from before this change still gets its original palette and facade data from `<out>/bay/rules.bin`. Workers keep the small pack across core swaps. If a later deploy has removed the named file, a 404 falls back to the original palette and facade data without the reviewed lots. A remote world server verifies the new pack against the pointer. When building new tiles, check the count of withdrawn decisions in the build output and rerun the Mission Bay probes.

The `WRL1` place rules load before the tiles. The high byte of the word at offset 24 counts reviewed outlines. Each adds four signed 32-bit coordinates after the wall overrides, giving the exact west, north, east and south bounds of the original footprint. Older packs have a zero count. Each worker applies the decisions to fine tiles on arrival, including those cooked without the rules.

The high half of the word at offset 28 counts buildings whose baked shop fronts have no evidence (#2319). Their records follow the reviewed outlines, sorted, four words each: the west and north bounds, the width and depth as two unsigned 16-bit halves, and the use that takes the shop's place (0 plain, 2 garage, 3 loading, 4 lobby), with 16 added for a home whose main front also has room for a garage. `engine/bay/shop_evidence.py` writes them to `engine/sf/no-shops.bin` from a built city. A record applies only to a building with the same bounds that the tile marks as a shop, so a changed survey keeps its own bake. A new bake already follows the same rule and needs no records. Run the script again after changing the place catalogue or the land-use inputs, because an old record would still remove a shop that has since gained its evidence. The original `rules.bin` leaves the list out, since older cores refuse it.

After building the release core, run `npm run check -- --only sf-mission-bay` with the pinned release in `engine/dist-sf`. For a private build run `node engine/sf/check-mission-bay.mjs --dist DIR`. It checks the full outline and measured roofs across the seam in both tile orders and after reload, then follows the mapped roads through 4th and 16th and around the service loop. It runs on both raw and cooked tiles.

On loading a fine tile, the core samples the roof inside each ordinary building's footprint to fill low or missing lidar returns along its edge. It also smooths isolated roof spikes, reconstructs missing street eaves in memory (checking 0.6 m and 1.2 m inward so shallow ground-floor awnings or canopies do not pull a taller facade's eave down while preserving pitched roof slopes), and blends perimeter lidar dropouts into the neighbouring eave height without smearing > 2.0 m vertical setbacks into diagonal staircase ramps. Previously pinned BAY1 tiles receive these repairs when loaded by the updated core. At Vallejo by Prescott Court, the upper wall exposed above the lower wing has a neutral plaster finish. That override lives in the streamed `WRL1` rules pack (`engine/sf/place-rules.mjs`, written to `<out>/bay/rules-<sha256>.bin`), which the page loads before any tile; the storefront geometry check loads the same pack (or the repository's own, for a build older than the pack) and samples this location in both palette modes. It and `sf-garage-doors.mjs` print the release they read beside the pin in `engine/sf/pilot/current.json`, so a failure against an old linked build names the mismatch and the rebuild.

Published packs allow two optional trailers after the trunks, in the following order. Only private level-0 copies can add the [local frontage trial](#local-frontage-trial) at the end. The reader rejects all other trailing bytes.

**`SFST`, street fixtures.** Lamps, poles, signs, wires. When loading a tile, `bay/mod.rs` relocates standing fixtures (lamps, stop signs, hydrants, utility and sensed poles) whose base falls on asphalt onto the nearest street-grade pavement or verge clear of buildings—re-aiming relocated lamp arms back over the carriageway—and drops any with no off-road spot within reach. Standing lamp masts and poles stay visible through L3 (`size <= 8`) so fast-driving views keep solid obstacles visible ahead of the bumper, while overhead aerial cables (`radius <= 3 cm`) rasterize one subcell thick across L0–L2 (`2.5 cm` at L0/L1, `5 cm` at L2, whole at any slant) so wires stay slender and continue down the street past the L0 boundary on pinned tiles too, and are never drawn under 4.5 m over the ground beneath them (`CABLE_CLEAR`).

| Offset | Type | Meaning |
| --- | --- | --- |
| 0 | 4 bytes | `SFST` |
| 4 | `u32` | Segment count |
| 8 | count × 8 `int32` | Start x, y, z and end x, y, z in cells; radius in centimetres (1 to 100); material kind (1 to 65535) |

**`SFPT`, wall paint.** Only a pack with `gstep` 10 (level 0) may carry it.

| Offset | Type | Meaning |
| --- | --- | --- |
| 0 | 4 bytes | `SFPT` |
| 4 | `u32` | Record count, at most the vertex count |
| then, per record | `u32` | The wall's vertex index (its directed edge). Each edge appears once. |
| | `int32` | The wall's base height, cells |
| | `u16`, `u16` | Width and height in texels |
| | width × height bytes | Palette indices, row-major from the bottom. 0 leaves the procedural wall. |

### Architecture

A build made with `--architecture` puts one more section behind the place rules in `bay/rules-<sha256>.bin` (#2580). It says what kind of building stands on every outline, so each neighbourhood has its own architecture. The tiles are not baked again: a core gives each building its form and colours when it reads a tile. A build without the switch looks as it did.

`ARC1` is little-endian. After the magic come three words: how many colour schemes, how many buildings, and 0. A scheme is eight 16-bit kinds: body, base, trim, accent, sash, door, roof and 0. Then comes one 64-bit key for each building, ascending: the west and north bounds of its outline plus 2<sup>20</sup> (21 bits each), then its width and depth (11 bits each), all in cells. One 32-bit word for each building follows, in the same order:

| Bits | What |
| --- | --- |
| 0–5 | The form, by its place in `engine/sf/architecture/forms.json` |
| 6–15 | The colour scheme, by its place in `schemes.json` |
| 16–20 | What the street storey is for, by its place in `programmes` in `forms.json` |
| 21–22 | How weathered it is |
| 23–26 | A variant, so that neighbours of one form differ |

A core takes the section whole or not at all. A building whose bounds are not listed keeps its ordinary front. A coarse tile has no outlines, so each of its samples takes the body colour of the nearest listed one.

`engine/bay/architecture.py` makes the records from a built city, the parcels' use and year, and the neighbourhood outlines. Which types stand where is data, in `engine/sf/architecture/streets.json`. A wall whose real colour was measured takes the scheme nearest to it.

To add or change a building type, edit its file in `engine/core/src/bay/forms/`. `node engine/sf/facade-bench.mjs --form Italianate` draws a street of it on the processor in a few seconds, and with `--dist` and `--at` it draws a real street. `node engine/test/facade-forms.mjs` holds every form to the same rules, on the flat and on a hill: a shop's front keeps its shape, nothing floats or hangs low over the pavement, every storey has windows, and what is drawn is what is solid.

#### Whole buildings

`HSE1` comes after `ARC1` and lists the buildings that are made whole, with rooms, stairs, a back and a roof (#2580). A record is 112 bytes: which outline it stands in for, its lot, its style and trade, a seed, and how the pavement climbs along each side. `engine/core/src/houses/record.rs` has the layout. The records are written by hand in `engine/sf/architecture/whole.json`, and `node engine/sf/houses.mjs measure <built city>` fills in the pavement heights.

The style is a set of rules, so two lots of one style get two buildings that are plainly by the same builder. The core makes a building when it reads the rules pack, in about a millisecond, and holds 100 to 260 KB for it. Its rooms are open in the two finest cell sizes and solid from there on. A test holds each 6.4 m sector to 16,384 cells drawn in quarters.

- **It breaks like the rest of the city.** Blasts, bullets and cars take cells out of it and the damage stays. Whether a car gets in depends on its speed and weight, the opening, and how high the floor is over the pavement.
- **Trim goes with its wall.** A moulding or a sash is thinner than a cell, so nothing that breaks a wall hits it. Quarter cells more than two cells from a cell that is still there are dropped once a sector has been edited (`Scratch::drop_thin`).
- **Awnings and names are meshes.** They are drawn with `?fittings=1`. The building hangs `Fitting` records on its walls and keeps a level soffit inside each awning. An awning falls when half of the rail behind it is gone.
- **Somebody lives there.** The rules say whose lamps are on of an evening: a flat with nobody in is dark, and a bedroom often has only the lamp by the bed on. Seen from the street a lit room is as amber as the city's other windows (`engine/page/landmark-lamps.ts`).
- **Its neighbours keep its line.** The survey traced buildings with their cornices and bays, over a metre past their lots, and the wall between two of them to about a metre. When a tile loads, a building beside a whole one is drawn back to the same street line and up to the side they share (`Pack::line_up`). What the survey had of the replaced building outside the new lot becomes open ground (`Pack::clear_outline`).

`cargo run --release --example house` in `engine/core/` draws a building on the processor from a records file. `node engine/sf/facade-photos.mjs --dist <built city> --places <file> --query "<page options>"` photographs one in the game. `engine/sf/build.mjs --architecture --no-houses` builds the same city without them, to measure what they cost.

### Local frontage trial

A private level-0 tile can opt into the experiment by appending `SFF1` after any fixtures and paint. The cook copies this tail to the end of `BAYC` and fits it again on load. Cleared lots keep their edge numbers but receive no shop or entrance. Omitting the trailer keeps the published layout and the existing generator. Never repin a published release for this comparison.

The four magic bytes precede a positive little-endian `u32` count. Each record contains twelve little-endian `i32` words in the order below. Records sort by edge and start offset. Touching intervals are valid. The reader rejects overlaps, off-edge offsets, invalid codes, inconsistent parent keys, truncation and extra bytes. Before fitting a building, the cooked reader also checks its stored wall lengths against the outline. A proposed display longer than the ground grid’s diagonal cannot be checked and gets no new shop.

Both readers limit the total fitting work before accepting the trailer. Count the parent’s vertices once per located home or garage and once per shop with nonzero confidence. For each such shop, add twice the span in 10 cm cells plus two endpoints. Use the full wall length rounded up on a one-section wall, where a display can expand to fill it. A building newly eligible for near trim also costs one outline scan and its window module count per eligible street edge, even for a gap. If the sum exceeds the number of surface grid cells plus the tile’s vertex count, the reader rejects the tile. This bounds repeated outline scans even when each proposal fits on its wall.

| Words in order | Meaning |
| --- | --- |
| edge, parent | Absolute starting vertex in this tile and a positive building key shared across copies |
| lo, hi, entrance, grade | Half-open interval along the directed edge, an entrance offset from the same origin or −1, and absolute ground Y. Distances use 10 cm cells. |
| use, category | 0 keeps ordinary generation, 1 proposes a shop. Codes 2 through 5 reserve a garage, loading bay, lobby or home entry respectively. Category is the local catalogue code from 1 to 22 or 0 when unknown. |
| year, land, height, confidence | Construction year, land use, height in cells above base and tenant confidence. Zero means unknown. Land codes 1 through 5 mean residential, mixed, commercial, industrial and civic. Confidence 1 means inferred and 2 means existing evidence. |

Style C fits each proposed shop against the eaves, pavement, actual stoop and garage spans, including a usable last-bay carriage door. A point in a protected entry cannot move that entry. A new display must clear the ordinary home door even when a recessed stoop cannot fit. A shop door needs seven cells on either side of its centre to clear the piers. A point closer to a pier leaves the ordinary display layout in place. Every wall column under a proposed display must clear the pavement, including peaks inside diagonal grid crossings. A retained entrance shares one threshold across its width, checked at the actual door centre. The home entry keeps its grade where its jamb overlaps a garage. Existing commercial bays keep a usable remainder at the original section grade, even on short isolated walls. Both readers fit canopies against the repaired sidewalk. An unknown tenant does not erase a surveyed construction year.

Run `cargo test --manifest-path engine/core/Cargo.toml --lib bay::tests::period` to check emitted cells and faces. For paired bakes, use the same core for both sides and pass the absolute path to each private build to the storefront command above.

## FAR1: far faces

A `.far` file holds one band of one far tile, or one tile of the first-view cut. [pack.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/far/pack.mjs) and [landing.mjs](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/far/landing.mjs) write it, and `readFar` in [far-fetch.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/far-fetch.ts) reads it in the `far-unpack.ts` worker for `load` in [far.ts](https://github.com/voxelwright/voxelwright/blob/main/engine/page/far.ts), so no far tile or pack body is received on the page's thread (#974).

| Offset | Type | Meaning |
| --- | --- | --- |
| 0 | 4 bytes | `FAR1` |
| 4 | `u32` | Length L of the JSON head, padded with spaces to a multiple of 4 |
| 8 | L bytes | JSON: `version`, `sections`, `styles`, `sun`, `grouped`, optional `delta` |
| 8 + L | n × 20 bytes | The faces. With `grouped`, byte j of face i is at `j * n + i`, which Brotli packs better. |

Each section places a run of faces: its frame (`pos`, `cell`, the axes `c0` and `c2`), `start` and `count`, bounds `lo` and `hi` in world cells, and `runs` by which way the faces look (1 up, 2 to 5 the walls), ordered by decreasing size threshold. The cumulative counts in `lods` give the number of faces reaching each threshold.

A face is five `u32` words, as the vertex shader in `far.ts` reads them:

| Word | Bits | Meaning |
| --- | --- | --- |
| 0 | 0 to 10, 11 to 21, 22 to 31 | x, z, and length along the section's first axis, in section cells |
| 1 | 0 to 15, 16 to 31 | Low and high y, in 10 cm cells |
| 2 | 0 to 9 | Length along the second axis |
| | 10 and 11 | Axis: 0 a top, 1 and 2 a wall facing either section axis |
| | 12 | Which side of the cell the wall is on |
| | 13 to 28 | Shade |
| | 29 | Surveyed Transamerica Pyramid cladding. The realm lights quartz and the aluminium spire under its sky. The fitted Ina colour fades in near the calibrated eye and lens in fair weather. |
| 3 | 0 to 23, 24 to 31 | Colour as 8-bit red, green, blue (red highest), and a window style |
| 4 | all | The building's id |

### First-detail tile encoding

New `far/1` tiles set `grouped` and `delta: 1`. The packer splits each direction run at its cumulative LOD counts, including the final slice through `count`. It stably sorts each slice by unsigned building ID, then by the 22-bit Morton code of x and z (x in the even bits). Every drawable prefix keeps the same faces. The order within a slice can change.

Before grouping the bytes, the writer replaces the low 22 bits of word 0 with the difference from the previous Morton code. Word 1 holds the difference from the previous low y, then the current high y minus the current low y. Word 4 holds the difference from the previous building ID. Fields wrap independently at 22, 16, 16 and 32 bits. Predictors start at zero once per tile and continue across runs and sections. All other bits stay unchanged.

The far worker reverses the transform in 8,192-face chunks using the Rust codec in `engine/page/brotli.wasm`. Browsers with native Brotli keep using native decompression and load the module on the first delta tile. Older interleaved and grouped tiles, the other bands and the landing cut need no delta decoder. The GPU still receives the five words above. Restock the release with newly packed tiles to get the savings. Existing pins and their cached objects stay immutable.

The savings have not shipped (checked December 14, 2026, #1663). voxels.world serves `current.json` pin `97b6418b9d4b`, and the served manifest's SHA-256 is that digest. None of its 596 `far/1` tiles carries `delta`. Every served `far/1/*.far.br` copy has the same size as the local quality-11 copy, 276,698,179 bytes in all. The site's last production deploy (`deploy.yml` dispatched from `93f84832` on December 12, with its release job) predates #1635. Its far worker has no delta decoder, and it serves no `far1-*.pack`. Re-encoding the pinned tiles with the delta layout gives 158,886,600 bytes as loose tiles (−42.58%) and 277,538,923 to 158,335,490 bytes as 173 packs (−42.95%). Shipping the savings needs a production deploy of the decoder together with a `--far` restock and a new pin.

Run `npm --prefix engine run core` and `node engine/test/far-delta.mjs` to compare the worker output with independently ordered vertices and check the 25% wire savings floor. Append `--release <directory>` for every band-1 tile in a pre-delta release containing `manifest.json`. Add `--wire` to compress both versions of the tiles and their 1 km packs at quality 11, window 24, with the input size hint used by the release builder.

### Shared dictionary experiment

On December 13, 2026, the SF release pinned at `97b6418b9d4b` showed no wire savings from a shared Brotli dictionary. For each family we sampled 24 evenly spaced groups in filename order, using the first tile per group for bay L0 and whole packs for far. We trained a separate 96 KiB dictionary on the first 16 objects by ranking aligned 64-byte strings by the number of distinct objects containing them, excluding strings with fewer than four distinct bytes. The remaining eight objects per family were held out. Both encodes used Brotli quality 11 and window 24.

| Held-out objects | Plain Brotli bytes | With dictionary, excluding dictionary download | Native stream / Wasm / dictionary Wasm, decoded MB/s |
| --- | ---: | ---: | ---: |
| 8 bay L0 tiles | 1,012,976 | 1,013,853 | 313 / 396 / 394 |
| 8 delta far packs | 5,520,807 | 5,527,418 | 278 / 315 / 313 |

The prototype used the pinned Rust decoder’s `new_with_custom_dict` and verified decoded bytes against the originals. Rates are medians of seven warm passes in a Node 25 worker on the Mac while compression ran, excluding download and compilation. They do not predict iPhone performance. Both samples grew before paying for a dictionary, so the release keeps ordinary Brotli and native stream support. No dictionary field or custom decoder is required for decompression.

## Beside the release

`engine/sf/build.mjs` writes these into its output folder (`<out>`, `engine/dist-sf` by default) next to the page, outside the release and its hash. The marks come from the city run's street graphs, the map from the release's tiles and the graphs, and the landmarks are a copy of `engine/sf/heroes.json`. `build.mjs` also embeds `heroes.json` and `marks-squares.bin` inside `<script id="realm">` (`LOCAL.bay`) so cold and warm visits spend zero extra Worker requests on them, bundles the page, workers, AudioWorklet, Voxelmorphism kit, the compiled WebAssembly core and the page's Brotli decoder (`engine/page/brotli.wasm` and `engine/page/brotli-worker.ts`, #1113; `build.mjs` fails without them, both made by `npm --prefix engine run core`) into content-hashed immutable files under `<out>/assets/` (with `--no-bundle` to emit unbundled stripped modules), and writes `VXPK` packs under `<out>/sf/releases/<pin>/packs/` (`landing.pack`, 2 km `far0-<gx>_<gz>.pack`, sparse `horizon-<n>.pack`, 1 km `far1-<gx>_<gz>.pack`, 500 m `bay0-<gx>_<gz>.pack`, `cars.pack`, `life-meta.pack`, 4 km `life-<gx>_<gz>.pack` and `names-<gx>_<gz>.pack`; `--no-packs` disables, and `manifest.json` stays untouched so the release pin never changes).

For a complete city with `transportVersion: 1`, or `ground: 1` from `engine/bay/ground_stage.py` (#2418), the SF builder and local server take surveyed kerbs and street marks from the release graphs. The six-square pilot and older releases use the separate city graph cache. A tagged city needs all 155 squares. Run `node engine/sf/check-highway-grades.mjs --dist <build>` against the candidate with the offline core before promoting a highway rebake. This checks the full Hwy 101 corridor, the bridge pack and local street controls. The 22nd Street approaches are checked separately from the elevated span. When rebuilding the bridge pack, add `--require-footbridge` to fail on a missing layer-one deck or a step above 20 cm across either carriageway. The pinned pack still lacks that span.

The bundles put a function of their own in the place of `Math.hypot` (`engine/sf/lengths.mjs`, #2590): the browser boxes every number handed to the built-in one, and that was a quarter of the garbage of a minute on Clay St. Source code keeps saying `Math.hypot`. The sound worklet is left as it is.

At runtime (`engine/page/bay.ts`), the main thread compiles the Wasm core once via `WebAssembly.compileStreaming` (with `WebAssembly.compile` fallback) and shares the compiled `WebAssembly.Module` with sector, mover, tile-cook (`engine/page/bay-cook.ts`, bundled by `engine/sf/bundle.mjs`), and fine-core workers (`share`, `shareCore`, and `recore` hot-swaps) so workers instantiate via `WebAssembly.instantiate(module, {})` with zero re-fetch and zero re-compile. Each fetched `BAY1` tile is pre-cooked once off the main thread via `bay-cook.ts` (`bay_cook` / `bay_cooked` -> flat `BAYC` packs, stripping catenary wire fixtures and folding `SFPT` wall paint into building records, and the boosted Style C wall colours unless `?style=default` is set, since the page passes its style flag with each tile, #1057; coarse L2 packs omit `lows`/`highs` and recompute them on load) so main, mover, and sector cores all ingest cooked packs in `< 0.6 ms` via `bay_load()` without repeating terrain/roof/canopy/sidewalk repair per worker. Main-thread boot overlaps `kerbs.bin` and `bridges.bin` fetches with GPU pipeline creation and worker spin-up (`deferSurvey` / `surveyReady`). When `crossOriginIsolated` (`SharedArrayBuffer`) is active, immutable `kerbs.bin`, `bridges.bin`, `marks-squares.bin`, and cached cooked `.bay` tile bytes are shared zero-copy across workers (falling back to structured-clone `ArrayBuffer` when not isolated; on non-isolated phones, `bay.ts` serializes static-pack worker handoffs one worker at a time, bounds concurrent raw tile fetches/cooks to 2 L0-first, and detaches static-pack `ArrayBuffer` copies once idle via `createPackReleaseGuard` to cap WebKit boot peaks, #1659). Not every worker holds the core: `engine/sf/bundle.mjs` also builds `far-unpack.ts` (far tiles fetched and unpacked), `sign-words.ts` (signs' words painted, #958) as entries of their own, and none loads the core. A module a page starts by `new URL('<relative>.ts', import.meta.url)` that is not one of `bundle.mjs`'s entries fails the build, since it would ship as a worker that never starts. In a browser without `DecompressionStream('brotli')` (Chromium), `far-unpack.ts` loads the small Brotli decoder to read the release's stored `.br` copies (`engine/page/stored.ts`). Every network-fetched release tile runs full byte-length and SHA-256 verification; already-verified Service Worker cache hits (`X-VW-Verified` under an active SW controller) and in-session immutable cache hits skip redundant SHA-256 while still enforcing exact byte length and evicting corrupt entries on mismatch.

During page startup (`games/voxels-world/places/sf/main.ts`, `engine/page/march.ts`, `engine/page/far.ts`, `engine/page/glow.ts`, `engine/probe/gpu.ts`), `world.update()` starts sector workers with the opening pose and frustum immediately after `World` creation so tile downloads and near-sector builds overlap with WebGPU compilation. Boot awaits a single `Promise.all` holding only the critical Frame-1 pipelines (`march-vis` plain, `march-shade` plain, `march-sun-compute`, `glow` core blit/bloom, and `far` `fs` / `fsOpaque` / `fsSeed` + `far depth`), starting `create*PipelineAsync` concurrently with `getCompilationInfo()` (`withShader`). When GTAO is enabled for the active tier, `march-shade` keeps `USE_GTAO = 1` bound to its `1.0` fallback texture while the GTAO pass warms asynchronously so the shader compiler dead-code-eliminates the legacy `openness()` loop and avoids a later recompile. Saved graphics preferences and `?quality=` query overrides are coalesced before the first frame, and secondary passes (mirrors, sparse-vis, GTAO, voxelizer, sky LUT, TAA, dynamic shadows, volumetric clouds, froxel fog, GI, ReSTIR, clustered lights, `far` `fsPortal` / `fsOpaquePortal` / `fsSeedPortal`, overlays, spells, and `map-gpu`) warm via `create*PipelineAsync` in staggered macrotask slices after `firstPicture` (with `visPodium` limited to podium scenes, night reflection/env-probe pipelines deferred until dusk/night, and explicit test query flags such as `?taa=`, `?gi=1`, `?restir=1`, `?shadows=`, and `?stage=workbench` awaited eagerly).

| File | Format | Read by |
| --- | --- | --- |
| `<out>/page/valet/*.json` | Drivable bodies with their paint roles, detailed looks and handling. `engine/sf/valet-fleet.mjs` takes the street models from the pinned fleet (release records, with 5-tier sculpted VLOD1 found via `--sculpted-dir` / release `sculpted` records; models with no sculpted package stay listed because the opening and the Auto Stores name them, though they no longer draw a mesh, #2239) and includes the free Delivery Scooter (`scooter`). A car only the police drive (`onlyPolice`) is left out. With `--portraits`, it photographs any missing mesh/sculpted portraits (`sf/valet-podium.mjs`) and draws any remaining cell portraits (`sf/valet-portraits.mjs`); `--strict` fails if any are missing. `engine/sf/ship-cars.mjs` runs this and `valet-podium.mjs` automatically when adding or pinning cars. | Valet loads the selected model on request, including in solo towns without street traffic. |
| `<out>/page/valet/*.webp` | WebP portraits, 600 x 273, one per model and Valet colour. A car with a 5-tier sculpted package (VLOD1 `<id>_base.vlod` + `<id>_hi.glb`; HMS1 and HSK1 targets are refused since #2239) is photographed on the workbench podium in its three-quarter shot, in the tint it spawns with (`node engine/sf/valet-podium.mjs`, reading release assets by default or `--assets` / `--sculpted-dir` / `--sculpted` (the `--husk`, `--husk-dir` and `--wheel` flags were retired), and auto-starting a workbench daemon if needed); `node engine/test/valet-portraits.mjs` decodes each in Chromium, as the page does, and checks it shows its lamps and glass where the podium's role frame (`engine/test/fixtures/valet-roles/`) has them. `engine/sf/build.mjs` refuses to build if any `carModels` portrait or `meshFleet` role fixture is missing. A car with no mesh is drawn from its vehicle cells from a low front three-quarter camera (`node engine/sf/valet-portraits.mjs`, via ImageMagick or `ffmpeg`). | The phone’s Valet app loads the portrait for the current selection. The City Bus, Trolleybus, Streetcar and Cable Car keep their authored liveries in every swatch. The portrait check verifies their two-tone panels, windows and lights, and checks that both trolley poles fit inside the picture. It also checks that glare leaves the Steiner’s hood badge visible. |
| `<out>/bay/marks.bin` | `int32` words: `MARK` (`0x4b52414d`), square count, segment count, each square as x0, z0, x1, z1, each segment as x0, z0, x1, z1, style | `bay/mod.rs` `marks` and `page/marks.ts`: lane lines, crossings, rails, coloured lanes, stencils, wear, repairs and iron. The low byte carries the style, bits 8 through 23 the deck ceiling, and the high byte the style-specific payload. Crossings store the final fitted endpoints directly. |
| `<out>/bay/marks-squares.bin` | The same with no segments | Every core, before it makes a sector |
| `<out>/bay/junctions.bin` | `VJG1` junction graph folded from the release's street graphs (layout at the top of `engine/bay/junction_graph.py`) | `junction-graph.ts` `loadJunctionRouter` (read and measured in `junction-maker.ts`, a worker), asked for when a race starts: the routes of rivals and police ([macro routing](/macro-routing)) |
| `<out>/bay/kerbs.bin` | `KERB` (`0x4252454b`), version 1, polyline and vertex counts, quarter-cell int16-delta oriented kerb polylines | `bay/mod.rs` `kerbs` (`bay_kerbs`): straight block edges and smooth rounded corners at 1.25 cm sub-cell precision. A kerb lays no road on a pavement sample with no road sample within a metre (a paper street's kerbs). If an arc runs inside a lot or into a wall separated from the road by pavement, the underlying walk survives. Written by `sf/kerbs.mjs`. An optional `SW01` trailer adds one byte per vertex for the outgoing sidewalk width in 10 cm units. Zero means unknown. Publish it with the updated core, since older readers reject the trailer. Rebuild the fine tiles for George Sterling Park to include the graded walks and retaining wall. |
| `<out>/bay/bridges.bin` | `BRDG` (`0x47445242`), version 1, span count, vertex count, pier count, span records, quarter-cell vertices with asymmetric widths and barrier-suppression flags, and pier records | `bay/mod.rs` / `bridges.rs` (`bay_bridges`, `bay_bridge_y`): elevated highway viaducts, flyover ramps and bridges with smooth decks, lane markings, Jersey barriers, box-girder soffits and concrete piers. Compiled from `sf/bridges-survey.json.br` by `sf/bridges.mjs`. |
| `<out>/bay/wires.bin` | `SFWR` (`0x52574653`), version 1, span count, 28-byte records (`int32` endpoints A/B in 10 cm cells, `uint16` catenary sag in mm, `uint16` kind/radius flags) | `page/catenary-wires.ts` / `page/bay.ts` (`loadWireSpans`, `overheadWires`): compact pole-to-pole overhead catenary wire metadata exported from release L0 `SFST` trailers by `sf/wires.mjs` (`engine/bay/street_furniture.py` format). |
| `<out>/bay/map.bin` | `MAP1` (`0x3150414d`), version 1 or 2 | `parseMap` in `page/nav-data.ts`: the minimap and GPS. Written by `sf/map.mjs`. |
| `<out>/bay/places.json` | JSON (served Brotli-compressed via `worker.mjs`) | `games/voxels-world/src/neighborhood.ts`: street-snapped storefronts (with configurable parody brands from `sf/brands.json`) and civic plazas (`sf/plazas.json`). Written by `sf/places.mjs`. |
| `<out>/bay/heroes.json` | JSON | Landmark placements loaded alongside streamed `LNDB` geometry (`/bay/landmarks.bin`, baked offline from `engine/sf/landmark-baker/src/heroes.rs` and loaded by `engine/core/src/landmarks.rs`, sharing 10 cm Victorian moldings, dentil cornices, stained transoms, and 3D window interiors with ordinary residential facades via `engine/core/src/arch.rs`; `engine/page/march.ts` preserves painted `PLASTER` trim hues in `AUTOTILE` and renders overlapping shingle courses on `ROOFING`). |
| `<out>/bay/far-<sort>-<hash>.far` | `FAR1` | The far tile of a landmark that ships its own (`far: "own"` in `sf/heroes.json`, #2325), baked by `engine/sf/far/own.mjs` into `engine/sf/landmarks/` and listed in the page record as `realm.bay.far`. `page/far-own.ts` leaves the release's faces of the same landmark out of every tile but the landing's cut. `far.json` holds the box its faces fill, which the page plans by before it has any of them. Past eight edits a changed 500 m tile is left to the cells, and the landmark's 200 m sections that reach it go with it, as far as cells show a landmark. The build stops where the tile was not baked from the landmark that ships. |
| `<out>/sf/sculpted/<id>_base.vlod`, `<id>_hi.glb` | 5-tier sculpted vehicle packages (`VLOD1` L1–L4 base + glTF 2.0 L0 hero + optional `<id>_understructure.glb`, `engine/sf/vlod-read.mjs`, `engine/sf/factory-car.mjs`, #2161) | Copied by `engine/sf/build.mjs` from pinned release `cars/` records or `--sculpted-dir <dir>` and recorded in `#realm` (`LOCAL.sculpted`). `inspectVlodFile` and `inspectSculptedGlbFile` enforce `VLOD1` L1–L4 framing, `GLB2` framing, SHA-256 digests, and the 25 MiB static-asset cap on release builds. `deploy/assemble.mjs` serves `/sculpted/*` statically under `BAY_CACHE` and keeps release `.vlod`/`.glb` blobs Brotli-only via `deploy/worker.mjs`. |
| `<out>/sf/wheels/<id>.bin` | `WHL1` 3-LOD reusable wheel packs (`engine/sf/wheel-pack.mjs`, `engine/page/wheel-pack.ts`, #1094) | Copied by `engine/sf/build.mjs` from `engine/page/wheels/` plus optional `--wheel <file>` / `--wheels-dir <dir>` flags and listed in `#realm` (`realm.wheels`). `inspectWheelPackFile` enforces strictly in-game wheel IDs, outward CCW winding, zero degenerates, zero mixed-finish-kind triangles, and LOD1/LOD2 budgets. |

### Checking a replacement car

Run `node scripts/fleet-factory.mjs` to find the target name, then `node scripts/fleet-factory.mjs --compare <target> <car-core.json>` before restocking. A freshly fitted car can pass both pack checks while losing seats, all-wheel drive or its robotaxi role. The comparison reports those changes against the pinned driving record. Check the new seat and wheel positions on the actual mesh and exercise entry and driving in play.

### Sculpted street cars

Desktop streets load all five GLBs together when a registered car ships `<id>_hi.glb`, `<id>_traffic.glb` and `<id>_L2.glb` through `<id>_L4.glb`. Otherwise desktop loads a verified VLOD1 base and streams the high-detail GLB on approach. The loader checks each file against its release digest.

Phones load only `<id>_base.vlod` (L1–L4), even when all five GLBs ship alongside it. Automatic base loading requires `vlodStreetReady` in the car manifest on both platforms. The Kensho Pious keeps its `pious` id in the Auto Store, Valet, traffic and saved cars. Its packed base uses the same 28-slot rig as the desktop GLBs. Marconi Polygon has paint on all four packed tiers. Both cars and the Steiner 990 Turbo are available on desktop and phone. HSK1 street packs were retired in #2239. Use `?sculptedCar=0` to disable sculpted street cars.

The pin holds 17 five-tier sculpted vehicles. Car Podium and Valet show the high-detail model. The Richter K3 (`suv`) keeps its red taillight guides on the rear face and a separate reflector on each side. Its doors, arches and liftgate use the same body sections at the two closest detail levels. The game fits a generated plate to the liftgate. The Toro Furia 6.0 uses a two-door rig. The Marconi Polygon has polished panels, dark roof glass and a smoked rear light bar. The four transit records keep their route bodies and carry the fitted player controls separately in `drive`. The Streetcar and Cable Car wheelsets stay aligned with the rails on desktop and phone. A player can recolour Paymo’s body or the Delivery Scooter’s frame while their equipment keeps its own finish. The scooter portraits use overhead lighting to keep the rear wheel visible. The portrait test requires more than 1,250 paint pixels for its narrow frame and more than 5,000 for cars. All five colours are checked. Caliber Hawk Patrol is available to police and on Car Podium. Civilian traffic and Valet exclude it.

Marconi 3 keeps the `saloon` save key and wears a slim MARCONI³ badge between the rear lights. Its four wheel openings follow the original hubs. The visible suspension can compress 50 mm before the tyres reach the rolled edges. The clear headlamp covers stay reflective while the projectors and running lights shine through. Run `node engine/test/marconi-3.mjs` to check the staged car, or pass a folder of unpacked release cars to check a candidate before pinning it.

## How a release stays fixed

<Warning>
Never edit a staged release. Stage a new one, which gets a new name. The code holds this at each step:

- A release's name is the SHA-256 of its manifest, and every object is checked against its record when it is staged.
- `release.py --restock` refuses to write a release whose digest already exists, and never touches the pinned release or `current.json`.
- `release.py --panel` moves a staging pointer only with a receipt naming this candidate, the current predecessor, the tested core's Wasm and the panel spec, with no score below the previous pin or `engine/bay/panel-floors.json`.
- `build.mjs` by default builds only the release `engine/sf/pilot/current.json` pins, and fails when the staging folder does not hold it.
- `deploy/data.mjs pack` refuses a staged manifest whose SHA-256 is not the pin.
- `deploy/data.mjs fetch` checks the pin, the index digest and each restored file's length and SHA-256. Later fetches reuse the restore when its stamp, manifest digest and file sizes match. Pass `--force` to download again, or pass a local `data.tar` to verify and restore it from disk.
</Warning>

### The data bundle

Machines without `~/.village` (CI and a fresh clone running `./world`) get the pinned release from a GitHub Release asset that `deploy/data.mjs` packs and fetches. [Deploy](/deploy#the-data-bundle) is where its commands and checks are described.

## Cut a new release

<Steps>
<Step title="Stage">
Run `release.py ROOT OUT` on a finished `full_run.py` output, or `release.py --restock` to replace only street life, vehicles, far tiles or the first-view cut (`--landing`) of an existing release. Both print the new digest. The [operator procedure](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/release.md) has the commands.
</Step>
<Step title="Check the carriageway, steps, roof integrity, and spot geometry">
For a car baked outside the repository, `node engine/sf/build.mjs --fast --out DIR --extra-car <record.json>` (repeatable, `--fast` only) copies the record into DIR's own cars folder beside the release's cars and adds it to DIR's `index.json` and cars pack, never writing into the staged release; open it with `?streetModel=<id>`, which parks it in place of every street car (#961).

For new tiles, build the candidate (`node engine/sf/build.mjs --from ROOT --fast --out DIR`, which stages it and points DIR at it before any panel) and run `node engine/sf/check-carriageway.mjs --dist DIR`, `node engine/sf/check-steps.mjs --dist DIR`, `node engine/sf/check-streets.mjs --dist DIR` (kerbs, asphalt incl. `OWN`, slopes, and carriageway/sidewalk/median/lane-mark proportions over a citywide sample of tiles, #1114; `--only e` also checks L0/L1 graded-lane risers and L1/L2 diagonal kerbs), `node engine/sf/check-street-mounds.mjs --dist DIR` (lumps of 30 cm or more left on roads and pavements, #1115; `--strict` fails on any), `node engine/sf/roof-profile-check.mjs --dist DIR --check` (verifies fitted flat facets hold one height and that each parapet is there, level and on the building outline; then looks at fourteen roofs by place, whatever kind they were fitted as, for a crane’s boom drawn as a wall or a pillar left where its tip was (over the whole building, across tiles), broken decks, changes of more than 3 m at two tower edges sampled every 10 cm, and any structure over 2 m² drawn a metre or more from the scan, which `--roofs` runs alone, #1825. Add `--far --check` when rebuilding the distant faces to catch a crane left 20 m or more above the nearby roof; in a separate run without `--check`, `--dense 40 --compare` reports fitted/fallback census and decode times, #1108), `node engine/sf/check-spots.mjs --dist DIR`, and `node games/voxels-world/places/sf/ad-boards/place.mjs --dist DIR --check` (every AI billboard still stands on open ground, a roof or pavement; `--settle` sets the feet of those whose ground rose or sank and finds a new place for those that cannot stay, #2475). The first fails where steep asphalt lies off any OSM drivable road (#364), where Market Street at 3rd (#580) or the northbound Embarcadero at Course 1's start (#704) is not asphalt, and lists where pavement lies across an OSM through street's lanes (`--strict-lanes` fails on them); the second fails where the steps on Greenwich Street stagger across the street (#425). `sf/check-spots.mjs` checks hotspot tiles for enclosed road/plaza DEM sinkholes, disconnected `WOOD`/`LEAVES` palm/tree clusters, `> 2.0 m` vertical `ROOFING` setback curtains, sloped-street diagonal storefront awnings, and missing sidewalks along unkerbed wide streets (e.g. 7th St at 30 7th St, #901).
</Step>
<Step title="Promote">
For new tiles, score the 16 places at street level and at 100 m, then rerun with `--panel RECEIPT`. A restock keeps the tiles, so it skips the panel.
</Step>
<Step title="Pin">
Make sure the release is under `~/.village/engine/bay/450-city-paint/sf/releases/<digest>/`. Copy its manifest to `engine/sf/pilot/releases/<digest>/manifest.json` and name it in `engine/sf/pilot/current.json`.
</Step>
<Step title="Build and bundle">
Run `node engine/sf/build.mjs` (it fills the quality-11 Brotli cache), then `node services/deploy/data.mjs pack`.
</Step>
<Step title="Commit">
Commit the pin, its manifest copy and `deploy/data.json` together.
</Step>
</Steps>

## What breaks if a format changes

- A manifest field: change `release.py`, `released` in `bay/manifest.ts`, and the counts in `build.mjs`. Every existing release keeps its old bytes, so the pin moves.
- A BAY1 field or array: change `read` in `bay/mod.rs`, the writers (`bake.py`, `earth.py`, `tiles.py`) and every other parser (among them `appearance.py`, `body_length` in `full_run.py`, the trailer code in `street_furniture.py`, `paint_tile.py` and `compact_store.py`, and `sf/map.mjs`), then restage every tile. Old tiles are refused, not misread, because the reader checks lengths exactly.
- The FAR1 face words: change the face writers (`landing/ina/matte.py`, `sf/far/bake.py`, `sf/far/heroes.mjs`), the readers (`pack.mjs`, `landing.mjs`, `strike.mjs` and the vertex shader in `far.ts`), and raise `PACKED` in `pack.mjs` so every far tile is packed again.
