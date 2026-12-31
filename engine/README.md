# The engine

Voxelwright's own engine: a world of 10 cm cells, drawn in the browser with raw WebGPU by marching rays. The core is Rust built to WebAssembly, the page is TypeScript with no framework, and a shared world runs in a world server (`serve.ts --world`) beside it. How a frame is made and how the parts fit: [the engine](../guide/engine.md). Live `4³` Sparse Brick Volume (SBV) WebGPU architecture, research citations, `min`–`ultra` scaling matrix, and out-of-scope native frontier path: [engine architecture](../guide/engine-architecture.md).

## Run it

Never run `npm ci` in a linked worktree. To change a package, update the manifest and lockfile, then rerun `node scripts/worktree-link.ts` from the repository root.

```sh
rustup target add wasm32-unknown-unknown   # once
cd engine
npm ci  # unlinked checkout only
npx playwright install chromium   # once on Linux, for page checks
npm run core     # build core/ to page/core.wasm, fast profile (about 5 s a rebuild); a clean, committed core/ is copied from a cache instead
npm run core -- --release   # the production build: full LTO, one codegen unit (about 35 s); CI and every deploy use it
npm run core:browser        # slim browser release build (--no-default-features, omitting offline-tools and test-ffi)
npm run serve    # the page server on http://127.0.0.1:5740
npm run dev      # page server + native in-game T3 Studio Bridge + MCP (auto-loads Studio on /city)
npm run audio    # Audio Workbench dev app + voxelwright-audio MCP on http://127.0.0.1:5750
npm run character -- --latest  # import & optimize newest Just Add Z .glb into ~/.village/characters/<slug>.chr (or pass <file.glb>)
npm run studio   # standalone Studio Bridge + Game-Use MCP on http://127.0.0.1:5764
npm run postcards  # take the loading screen's postcards again after a car, the light or the city changed (services/deploy/README.md)
npm run pre-push:shaders  # fast GPU pre-push check: 3-camera GPU pass diff vs perf-baseline.json + First-5-Min zero-late-compile burst
npm run perf -- --help    # unified Perf & QA Lab CLI (isa, frame, autopsy, symbols, mem, tape, ab, ceilings)
```

Install `uv` (`https://docs.astral.sh/uv/`) for the sound judge (`test/judged.mjs`) and the drawn-sheet builder (`make/drawn.ts`).

To play San Francisco, run `./world` from the repository root instead. It builds the core, fetches the pinned city, builds the realm into `engine/dist-sf` and serves it on port 5760 ([quickstart](../guide/quickstart.md)).

| Address on the page server | What it is |
| --- | --- |
| `/city` | The generated town, flown through |
| `/` | The same page, which runs the measuring flight first and reports the device |
| `/probe` | A bare page that reports what the device can draw |
| `/city?shared=1` | The shared world, when the server runs with `--world` |
| `/city?realm=<id>` | A realm the server keeps beside it |
| `/world/` | Plain text saying how any program can act in the shared world |

The controls and every address option are on [gameplay](../guide/gameplay.md).

`node serve.ts` takes these flags:

| Flag | Default | What it sets |
| --- | --- | --- |
| `--port` | 5740 | The port, on 127.0.0.1 only |
| `--studio` | off | Start the loopback Studio Bridge alongside the page server and load Studio automatically on `/city` |
| `--studio-port` | 5764 | Port for the Studio Bridge when `--studio` is enabled |
| `--workbench` | off | Enable loopback asset loading and mask editing without `--studio`. Sculpt new cars in Blender with [sculpt tools](factory/sculpt/README.md). |
| `--workbench-dir` | system temp (`vw-workbench`) | Directory served and written by the Asset Workbench routes. |
| `--reports` | `~/.village/engine/reports.jsonl` | Where device reports from pages are kept |
| `--inbox` | `~/.village/engine/inbox` | Where in-game feedback (`/api/feedback`), play-session traces (`/api/session`) and inbox summaries (`/api/inbox`) are kept |
| `--world` | none | A file that keeps one shared world across restarts |
| `--realms` | beside the world file | A folder of realms, each a world with its own process |
| `--separate-building-worlds` | off | With `--world`: a [world of its own](../guide/hosting.md#a-world-for-each-rebuilt-city) for each release with rebuilt buildings and each core. Not with `--realms`. |
| `--idle` | 300 | Seconds before a realm nobody uses is stopped |
| `--release` | none | Stand every world on a pinned San Francisco release (a folder, or the address of a `current.json`) |
| `--release-cache` | `~/.village/engine/world/releases` | Where a fetched release is kept |
| `--arrive` | the realm's | Where people arrive: `x,y,z,yaw` |
| `--most`, `--tiles-most`, `--ground-wait` | 8, 16, 3000 | How many people and spare tiles a released world holds, and how long a change waits for ground (ms) |
| `--sky` | none | JSON: give the world one hour and weather for everyone (`true`, or any of `hour`, `day`, `weather` to start it at). `server.ts` always does ([one sky](../guide/multiplayer.md#one-sky-for-everyone)). |
| `--valet-left`, `--valet-idle`, `--valet-minute` | 120, 900, 6 | How long a player's car stays after they have left and one nobody touches stays (s), and how many a player may have brought in a minute |
| `--plugins` | `plugins/` | The engine plugins folder |
| `--mends` | 12 | Minutes after which a hole in a shared world closes, once nobody is near ([how](../guide/multiplayer.md#the-city-mends-itself)). 0 for never, which it is with `--anchor-regen-ttl`. |
| `--anchor-regen-ttl` | none | Turn on [anchor zones](../guide/engine.md#anchor-zones): seconds a change outside every zone is left alone before it is healed. In place of `--mends`, and not with `--release`. |
| `--anchor-regen-cells` | 256 | The most cells one healing step, once a second, puts back in a world |
| `--anchor-compact-interval` | 60 | The fewest seconds between compactions of a healing world's file |

## The folder

| Path | What is in it |
| --- | --- |
| [core/](core/) | Rust: cells, paged `4³` Sparse Brick Volumes, the generated town, edits, loose bodies, vehicles, fire and water. `core/build.ts` builds it. |
| [page/](page/) | The page: the frame loop (`main.ts`), the ray marcher, the world's boxes of sectors, the HUD, driving, the map and everything drawn over the world |
| [page/sound/](page/sound/README.md) | The synthesiser, the music and how the world sounds |
| [sf/](sf/) | The San Francisco realm: its record (`realm.json`), signs, eggs, lockers and the static build (`sf/build.ts`) |
| [sf/far/](sf/far/README.md) | The far view of the city, baked as faces |
| [factory/sculpt/](factory/sculpt/README.md) | Local reference workbook and Blender sculpt inspection tools for direct 3-artist vehicle sculpting (`node factory/sculpt/inspect.ts`) |
| [bay/](bay/README.md) | The Bay Area from open data: the Python pipeline that makes the city's tiles |
| [kit/](kit/README.md) | The Voxelmorphism UI kit and its fonts |
| [blocks/](blocks/README.md) | The kit drawn by the engine as cubes |
| [make/](make/) | Making: a wish turned into a thing of the world's cells, by a model or from what is kept |
| [draw/](draw/README.md) | Python that carves and paints cells from a model's drawn views |
| [mind/](mind/README.md) | The people of a world who answer when spoken to |
| [rules/](rules/) | Rules: each in a thread and a QuickJS sandbox of its own, beside a shared world |
| [plugins/](plugins/) | Engine plugins: trusted folders a running world picks up |
| [workshop/](workshop/README.md) | Turns what a rule could not do into a session that builds the missing plugin |
| [studio/](studio/README.md) | Native in-game T3 Code Studio Bridge, DPoP/Effect-RPC client, worktree hot-swap, and `voxelwright-game` Game-Use MCP server (#98) |
| [player/](player/README.md) | One scene from static files, with no server, for an iframe on a site. `npm run player` builds it. |
| [landing/ina/](landing/ina/README.md) | The Ina Coolbrith Park skyline and far-city baking pipeline used by `sf/far/` and `test/style-c-walls.mjs`. |
| [ears/](ears/README.md) | The sound judge: benchmark clips scored with nobody listening |
| [probe/](probe/) | The device probe page |
| [test/](test/) | Every check, and the tools for measuring |

The servers and tools at the top level:

| File | What it does |
| --- | --- |
| `serve.ts` | The page server: serves the page's TypeScript with types stripped and keeps device reports. Run with `--world`, it is also the world server, which keeps shared worlds and realms. |
| `world.ts` | The world process: one core in a thread behind the world server, which orders every change |
| `ground.ts` | What a shared world stands on: the generated town or a pinned San Francisco release |
| `anchor-zones.ts` | The rules of [anchor zones](../guide/engine.md#anchor-zones): which cells are kept, which heal, and what a world's history no longer needs |
| `server.ts`, `door.ts` | The dedicated server (a world server and its door in one process) and the door strangers' pages reach it through |
| `guard.ts` | Who may ask a server on this machine for anything |
| `helper.ts` | The helper on a person's own machine, which runs their model to make things |
| `make.ts` | Make a thing in a shared world from the command line |
| `voice.ts`, `instrument.ts` | Ask a model for a thing's sounds; stand a kept instrument in a world |
| `plugins.ts`, `plug.ts` | Load engine plugins; have a running world pick them up again |
| `about.ts` | How a body the world moves finds its way round things |
| `text.ts` | The one rule for showing text people or models wrote |
| `inbox.ts` | Same-origin `/api/feedback` (JSON or `multipart/form-data` with gzipped trace), `/api/session` and `/api/inbox` storage: writes feedback bundles, sibling canvas/anomaly screenshots, session tags and session traces under `~/.village/engine/inbox` |
| `scan.ts` | Scans recent feedback and play sessions in the local inbox (skipping `fault-injection`-tagged test sessions unless `--include-fault-injection` is passed), clusters anomalies by root signature and prints prompt-injection-hardened agent briefs (`--brief <id>`) |
| `replay.ts` | Replays a saved feedback or session bundle in Chrome with WebGPU, restoring world edits, exact camera pose, foot/driving inputs, traffic PRNG, and `unclean_exit` crash breadcrumbs (`replayKeyframes`, `replayUncleanExit`) |
| `live.ts` | Serves main from a checkout of its own after each merge |

## Checks and tools

```sh
cd engine
npm run check                     # every check: cargo test, tsc, then each check of the real page in Chrome
npm run check -- --changed        # only the checks that cover what the branch changed against origin/main
npm run check -- --changed --list # which checks cover the change, and why, without running them
npm run check -- --no-draw --ci   # pure-Node checks eligible for GPU-free CI (skips Chrome, uv, and multi-minute checks)
node test/all.mjs --only falls,blast
npm run sf                        # the San Francisco realm from static files, its look, phone memory soaks and its loader
npm run lobby                     # every check of playing in someone else's server
npm run typecheck
# A worktree's shortcuts (the root's scripts):
npm --prefix .. run check -- --profile=car    # a named slice of these checks (car, render, ai, audio; --profile=fast is the root's static checks); none runs city, blast or falls
node ../scripts/worktree-link.ts    # share the main SF build and link read-only packages by lockfile hash
# Heavy jobs, one machine-wide VRAM-aware queue (#584): up to 3 GPU + 2 CPU jobs by default (RTX 4090), each in a fresh process of this worktree
node heavy.ts submit capture <capture arguments>  # also bake, fair, split, cpu, gpu, ml (--ram <mb>, --vram <mb>: what it needs; for what is timed, --exclusive: no other job of its class, --alone: no other job at all)
node heavy.ts wait <job id> --max 540          # the job's exit code, or 124 while it is still queued or running
node heavy.ts status                           # running, waiting, free VRAM and main memory, lanes still on flock, GPU turn holders (4 turns default), last jobs
node heavy.ts stats --since 1h                 # wait/run times and gaps with GPU work waiting, including time spent beside active CPU jobs
node heavy.ts config [overlap on|off | gpu-slots <n> | cpu-slots <n> | vram-headroom <mb> | ram-headroom <mb>]
node test/core-time.mjs --paged    # release Wasm on a resident SF tile, separating generation, packet encoding and copies
node test/core-time.mjs --paged --wasm /path/to/previous.wasm  # alternate builds and require identical sector sizes and output bytes
node test/bench.mjs               # how fast the march is against test/baseline.json
node test/drive-smooth.mjs --curve    # what going at 0, 60, 120 and 180 km/h costs a frame (--sf <folder> for San Francisco)
node test/drive-soak.mjs --dist dist-sf --seed 1 --capture-anomalies   # seeded simulated-time downtown drive soak; files full anomalies to inbox (--guard for budget)
node test/drive-soak.mjs --telemetry --tier phone --fps 60 --out /tmp/drive   # a seeded route for 60 s (the soak's driver, without its deliberate rams and pile-ups, --rams puts the rams back; the path driven still varies a little with frame timing) as one JSON report: frame-time p50/p95/p99, hitches over 1.5x the budget, streaming stall, peak GPU bytes, four keyframe PNGs (--tier desktop|ultra, --fps 30, --replay <bundle>, --dry-run checks the schema with no browser)
node test/chaos-soak.mjs --dist dist-sf --seeds 3 --minutes 4 --guard  # seeded worst-case chaos soak (--from <scenario>, --minutes 20 for nightly, files to inbox)
node test/scenarios.mjs --all --dist dist-sf          # 7 pre-seeded downtown SF worst-case scenarios (--run <name> --seed N, files to inbox)
node test/play-gate.mjs --url https://voxels.world/ --prefs ultra      # the deployed realm played in the owner's desktop window at his setting: a night chase, judged against the frame rate it aims at (--profile phone, --prefs auto for a first visit, --dist DIR for a build)
node test/play-gate.mjs --route clay --profile desktop --prefs ultra --hour 18 --rain 0.4 --json /tmp/clay.json   # a named street driven from rest with held keys, the game's camera and its own traffic (--route columbus: the control; --record film.webm: what filming costs, a void run)
node test/play-gate.mjs --dist DIR --prefs med --trace /tmp/trace       # why it was not smooth: the functions that held the late frames by name and line (--ablate: what each part of the frame costs the GPU, `--ablate frag:far,nodraw:far --burst` a single pass's fragments and draws by frames drawn back to back; --census: its draw calls, vertices, loads, stores and buffer writes by pass; --query "a=1": a page switch; --chrome-trace FILE: every process)
node test/play-verdict.mjs --report report.json                        # the same verdict on a player's report (its context JSON); with no flag, the check that the owner's reported sessions all fail
node test/replay-session.mjs --all --dist dist-sf --guard              # replay anonymized Report JSON & crash fixtures on phone tier
node ../scripts/audit-course.ts bay-to-broadway --no-images   # a race course's corridor: dead ends, floating buildings, breaker clips, kerb seams (--dist DIR adds frames, a contact sheet and the marking checks)
node test/audit-course.mjs        # that auditor's detectors on planted defects and clean controls
node sf/intro/route.ts           # the intro chase's road (Bay Bridge, I-80 West, US-101 South) from the pinned release into page/intro/chase-route.ts (--check compares)
node ../games/voxels-world/test/sf-intro-route.mjs --dist <a folder sf/build.ts wrote> --shots   # that road surveyed cell by cell and driven at 160 km/h by a real car: holes, lips, obstructions, missing barriers, impacts, stalls (--survey or --drive alone, --traffic, --guard, --size 640x360 for a drive near real time on a slow GPU)
node ../games/voxels-world/test/intro-route.mjs         # the route file's own shape, and each of that run's detectors on a planted defect and a clean control
node ../games/voxels-world/test/intro-chase.mjs         # the chase's rules without a GPU: its places on the route, lanes, the pack's pace, the escape clock, the roadblock's cells; and the opening over a stand-in street (test/intro-sim.mjs): a driver who never reacts is boxed in, one who answers late is not, a wreck goes back to its own beat
node ../games/voxels-world/test/intro-pacing.mjs        # Act 0's pace in the same scripted runs: never over 10 s with nothing for the player to decide, from the wheel to the escape
node ../games/voxels-world/test/intro-set-pieces.mjs   # the opening's set pieces on Fremont Street, over the built SF tiles and in the real core: where each stands, and real car bodies driven through them
node ../games/voxels-world/test/sf-intro-chase.mjs --dist <a folder sf/build.ts wrote> --shots   # ?intro=1 played: the police pack keeps up to the handover, the roadblock wrecks a car driven into it, an exit loses the police and starts the delivery (--police suv must fail; --only pack,roadblock,exit)
node test/paired.mjs --b 'bricks=1'   # what a change costs the march, A and B measured turn about
node test/look.mjs --out file.png --at 0,40,0 --look 20,-8   # one picture with given settings
node test/style-c-anchors.mjs --dist /tmp/sf-qa2 --prefs ultra --repeat 3   # 9 fixed SF anchor cameras, patch metrics, run-to-run spread (--query, --only, --plates, --self-check)
node test/style-c-surface.mjs --pier <pier-day.png> --hill <hill-day-car.png> --far-hill <hill-day-car.png> --fog <fog-dawn.png>  # SF pier roof, Bay water, far water, distant hillside & foliage detector (--self-check)
node test/read.mjs                # the device reports the server kept
node scan.ts --since 24h         # cluster recent feedback & session anomalies (--include-fault-injection, --brief <id>)
node replay.ts <bundle.json>     # deterministically replay a saved feedback or session bundle
```

Iterate with `--changed`, then run everything once on the head you report. `test/changed.mjs` maps files to checks. Every module of the page comes in through `games/voxels-world/places/sf/main.ts`, so a change there or in the core runs everything. When `core` (`cargo test --release`) fails solely on wall-clock timing assertions in `--lib`, the runner reruns only those failed timing tests once alone with `--test-threads=1` (pinned to P-cores on hybrid Linux CPUs), then runs `--test '*'` and `--doc`, and notes the flake in its summary; any non-timing or logic failure stays red immediately.

Checks that draw share the machine's one GPU through a renewable lease (`turn` and `quiet` in `test/kit.mjs`, tested by `test/turns.mjs`): holders renew a heartbeat (`ENGINE_TURN_LEASE`, 120 s default) up to a maximum hold (`ENGINE_TURN_MAX`, 3600 s default; long runs like `street` declare a longer `maxMs`). A stale or over-limit turn is reclaimed atomically with a log of who held it, for how long and why, its child test browser is signalled (`ENGINE_TURN_KILL_BROWSER=0` disables), and the old holder fails loudly on its next lock call rather than drawing concurrently. The page checks run two at a time, so the times they print are not for quoting. Use `test/bench.mjs` or `test/paired.mjs` to measure. Page checks drive the real page in the installed Chrome. `test/make.mjs` puts kept replies in a model's place, so it proves the plumbing, not a model.

## Where to read more

| Topic | Read |
| --- | --- |
| The parts and how a frame is made | [the engine](../guide/engine.md), [the core](../guide/engine-core.md), [the page](../guide/engine-page.md), [worlds as cells](../guide/cells.md) |
| Playing: controls, driving, map, sky, eggs | [gameplay](../guide/gameplay.md) |
| Drawing from a plugin | [render passes](../guide/render-passes.md), [plugin types](../guide/plugin-types.md) |
| Making things from words | [making](../guide/making.md) |
| Living things, bodies and people who answer | [living](../guide/living.md) |
| One scene from static files, for an iframe | [player/](player/README.md) |
| Rules, realms and engine plugins | [engine plugins](../guide/engine-plugins.md), [workshop/](workshop/README.md) |
| Moving between the game and the Studio without a page load (default on, cold `/studio/*` boot, SF teardown) | [the app shell](../guide/engine-page.md#the-app-shell) |
| Native in-game T3 Studio & Game-Use MCP | [Studio & Game-Use IDE](../guide/studio.md), [studio/](studio/README.md) |
| Sound and music | [sound](../guide/sound.md), [page/sound/](page/sound/README.md) |
| Shared worlds, dedicated servers and lobbies | [multiplayer](../guide/multiplayer.md), [hosting](../guide/hosting.md) |
| The city from data and its releases | [city pipeline](../guide/city-pipeline.md), [San Francisco release](../guide/sf-release.md), [bay/](bay/README.md) |
| Publishing the realm | [deploy](../guide/deploy.md), [site](../guide/site.md) |
| The kit's blocks and fonts | [blocks and fonts](../guide/blocks-and-fonts.md), [blocks/](blocks/README.md), [kit/](kit/README.md) |
| The checks | [checks](../guide/checks.md), [check runner](../guide/check-cli.md) |
| What the engine is, costs and lacks | [cell-engine skill](../.agents/skills/cell-engine/SKILL.md) |
