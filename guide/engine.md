---
title: The engine
description: The engine at a glance. Its parts, how a frame is made and where a shared world runs.
---

The engine in `engine/` is Layer 1 of the [3-layer monorepo](/voxels-world): it stores a world as cells and draws it in the browser with zero game or place knowledge. Its core is Rust compiled to WebAssembly (`engine/core`), its place-agnostic runtime lives in `engine/runtime`, its rendering surface in `engine/render` and `engine/page`, its standalone bundler in `engine/build`, its Studio bridge in `engine/studio`, and its shader compiler in `engine/shader`. A world can also run in a world server (`serve.mjs --world`, with modular routers under `engine/serve/`) that many pages share. People and models change a running world through rules and plugins. What a player does in Voxels.World (controls, driving, the map, the sky) is on [gameplay](/gameplay). For the long-term 2026 WebGPU SOTA north star (unified `4³` Sparse Brick Volumes, 3-plane decoupling, GPU destruction with Rust reconciliation, scalable `min`–`ultra` tiers, research citations, and the out-of-scope native frontier path), see [Target engine architecture](/engine-architecture).

## Concepts

- **Cell.** The world's unit of space: 10 cm a side in the finest copy of the world. A cell holds one **kind**, a 16-bit number. Kind 0 is air. See [the core](/engine-core).
- **Sector.** A cube of 64 × 64 × 64 cells, stored as a tree of 32-bit words. Sectors are what the core makes, what the page keeps on the GPU and what the ray marcher reads. See [worlds as cells](/cells).
- **Level.** A copy of the world whose cells are 2^level times larger. Level 0 holds the finest cells. The page keeps one box of sectors per level around the eye.
- **Edit.** Something done to the world, written as whole numbers: a ball of one kind, a blast, or rows of cells. Every core applies the same edits in the same order and gets the same cells.
- **Pass.** A drawing step in the frame. A plugin can add its own; see [page plugin types](/plugin-types).
- **Rule.** A script that a person or their model wrote, run in a sandbox beside a shared world. **Plugin.** Engine code from the checkout that gives rules something new to hear or do. See [plugins and rules](/engine-plugins).
- **Realm.** A world with its own record: its name, where people arrive, its sky and what a visitor may do. San Francisco is a static realm, a built folder whose record is `realm.json`, that the page runs alone. A server can also keep several realms, each with its own file and people. See [plugins, rules and realms](/engine-plugins).

## Parts

```mermaid
flowchart LR
  Core["engine/core<br/>Rust, built to page/core.wasm"]
  subgraph Browser["The page (engine/page)"]
    Main["main.ts + main/<br/>entry &amp; frame loop"]
    World["world.ts<br/>boxes of sectors, tree pool"]
    Worker["worker.ts<br/>makes sectors"]
    Mover["mover.ts<br/>moves loose bodies"]
    March["march.ts<br/>ray marcher in WGSL"]
  end
  subgraph Server["World server (engine/serve.mjs --world)"]
    Proc["world.mjs<br/>world process"]
    Rules["rules/<br/>one QuickJS thread per rule"]
    Plugins["plugins/&lt;name&gt;/world.mjs"]
  end
  Core --> Worker
  Core --> Mover
  Core --> Main
  Core --> Proc
  World -- "Ask / Answer" --> Worker
  World -- "trees and boxes buffers" --> March
  Main --> World
  Main --> March
  Proc -- "stream of frames" --> Main
  Proc --> Rules
  Plugins --> Proc
```

| Part | Path | What it owns |
| --- | --- | --- |
| Core | `engine/core/src` | Cells, sectors as trees, the generated town, edits, loose bodies, fire and water. One build serves every caller. |
| Page | `engine/page` | The frame loop, the boxes of sectors, the ray marcher and everything drawn over the world. |
| Sector makers | `engine/page/worker.ts` | A pool of workers. Each holds its own core instance and turns an ask for a column of sectors into trees. |
| Paged world | `engine/page/paged-worker.ts` | The [local SF comparison](/cells#paged-sf-bricks) uses one Rust worker per world to apply edits, prepare reactions and send changed ranges to the page. |
| Mover | `engine/page/mover.ts` | One worker with one core that moves what has come loose, when the page is not in a shared world. |
| World process | `engine/world.mjs` | A Node worker thread started by `engine/serve.mjs` with `--world`. It runs the core for everyone in a shared world (loading San Francisco packs and sidecars like `kerbs.bin` and `bridges.bin` via `engine/ground.mjs`) and decides the order of every change. |
| Rules | `engine/rules` | Run each rule in a thread and a QuickJS interpreter of its own. |
| Plugins | `engine/plugins` | Folders of trusted engine code that a running world loads while it runs. |
| Car assembler | `engine/sf/assemble` | Runs offline on a workstation, not in the game. It turns two faired meshes of one generated car into the game car (`car.glb` with `outside`, `cabin` and `pane_*` nodes, its manifest and gates). It is a node list with one runner: `node engine/sf/assemble/run.mjs --body <glb> --glass <glb> --views <dir> --length-mm <mm> --out <dir>`. The reference views may sit on any flat backdrop: the first node makes it white, and the wheels are found from each tyre's outline, with no hub badge needed. The `reduce` node makes the game-weight outside and cabin in about 27 s from a 5M-triangle source (meshoptimizer, open3d's quadric decimation, xatlas and a ray-cast transfer, `npm --prefix engine ci` first); `--reduce blender` runs the old 2-minute Blender stage instead. Its [README](https://github.com/voxelwright/voxelwright/blob/main/engine/sf/assemble/README.md) lists what it writes and what is not built. |

A shared page boots with its realm’s version of `page/core.wasm`. The server supplies the build hash so a newer file on disk can wait for [a live update](/engine-plugins#loading-while-the-world-runs). The page compiles it once with no imports (`compileCore` / `open` in `engine/page/bay.ts`) and shares the compiled `WebAssembly.Module` to its workers (`share` / `shareCore`), so each worker can instantiate it without fetching or compiling it again. If the terrain or on-foot workers repeatedly fail on that build, they can load the stock file separately. The server tracks their reported builds independently of the page installation.

## How a frame is made

`frame` in `games/voxels-world/places/sf/main/frame-loop.ts` runs once per animation frame. It skips the frame while the page is paused or the full-screen map covers the picture.

1. Step the spells by the wall's clock (`stepSpells`): the Cleave (`cleave.ts`) and time stopped or wound back (`rewind.ts`) say how fast the world goes this frame, and the Cleave widens and shakes the eye. Everything the world moves (the mover's step, crumbs, smoke, skidmarks, wheels, the weapons) goes at `tempo.rate` times that, with `Bodies::advance` as the single owner of the simulation step cap (`bodies_flush` emits poses and events when `dt` is 0 without pumping queues). While time is stopped or wound back the mover is not stepped; what the Cleave holds up is moved on by real time with each step (`hang`).
2. Move the eye and step what the page simulates itself: an active walkable store interior (`interiors.ts`), the car or body you control (or the free eye), stunts, the handheld smartphone OS and DoorSmash delivery loop (`phone.ts`, `delivery.ts`), the wand, sound and (when outdoors) street life and neighborhood streaming.
3. `world.update` decides which sectors each box needs around the eye (staying anchored to the street outside while indoors). It sends asks to the sector workers and uploads finished trees into the GPU pool.
4. One command encoder records the drawing, in this order: single-dispatch compute sun-map tiles (`march.tend`), 512-light GPU 3D frustum clustering (`localLights.dispatchCluster`, `?cluster_lights=0` falls back to 48-light uniform path), dirty-tracked physically based Sky & Aerial Perspective LUTs (`sky-lut.ts`, `?sky_lut=0`), quarter-res temporally amortized volumetric 3D cloud trace/reproject (`volumetric-clouds.ts`, `?vol_clouds=0`), 2-cascade dynamic-object directional shadow maps for cars, pieces, and people (`dynamic-shadows.ts`, `?dyn_shadows=0`), `march.draw` (beam pre-pass, visibility pass, half-res vis-direct compute GTAO reading `vis0`/`vis1` directly, shared half-res G-Buffer + High-preset 3-cascade voxel clipmap GI + SVGF (`gi-world.ts`, `gi.ts`, `?gi=0`/`?gi=1`) + High-preset ReSTIR-DI 64-tree shadowed local lights (`restir.ts`, `?restir=0`/`?restir=1`, skipped when 0 local lights are active), and deferred PBR shading sampling bilateral-upsampled GI/ReSTIR, clustered lights, analytical LED tube lights (`tube-lights.ts` when active on the Studio Podium), dynamic shadows, Sky LUTs, and folded volumetric cloud sky compositing behind `override USE_VOL_CLOUDS`), a portal's window into another world (writing the `(2, 2)` no-history velocity sentinel under TAA), the far model of distant tiles (with Early-Z opaque + boundary depth-prepass/equal-colour split and folded camera-reprojected velocity MRT), sky eggs, legacy sea fog (when `?froxel_fog=0` or Low preset), water, grass (`grass.ts`) and GPU rubble (`avbd-rubble.ts`), the merged `overlay-tbdr` pass (shade under things, skidmarks and light on the road, vehicle wheels, falling pieces, glowing 3D LED light-tube bars right before glass so bars behind an asset refract through tinted panes, storefront, plaza and interior signs, people, crumbs), solid billows (`billows.ts`), the merged `post-overlays-color` pass (smoke puffs, weapons `combat-tools.ts`, and 3D froxel volumetric fog `froxel-fog.ts`, `?froxel_fog=0`; with 1:1 irradiance demodulation at native resolution the froxel fog is left out of this pass and applied after TAA resolves), every plugin pass (`pluginDraws.draw`), the wand's marker, the Cleave's seam and time's motes, then [temporal super-resolution](/engine-page) (`taa.ts`). `prepareResolve` in `frame-scratch.ts` supplies both cameras, the active render size and the display exposure. The resolve returns native-resolution linear HDR. A scale change keeps history and a camera cut clears it. While an interior is active at `y = 420 m`, outdoor-only passes (sun tiling, dynamic shadows, volumetric clouds, froxel fog, far model, water, grass, rubble, marine, sky eggs, outdoor lights, outdoor signs/particles, smoke, outdoor folk, and street-level pieces below `3800` cells) are skipped; when a Studio Podium dark-void lighting preset (`darkBackdrop > 0`) is active, outdoor sky layers (far model, volumetric clouds, sky eggs, sea fog, and froxel fog) are likewise skipped.
5. `glow.ts` extracts and blurs bloom from the resolved linear HDR target in offscreen passes, then one swapchain pass onto the canvas adds that bloom, optionally applies folded 5-tap perceptual RCAS (`override RCAS`), calibrated GT7 tonemapping by default, grading, and folded rain streaks (`override RAIN`), and `device.queue.submit` sends it. When a spell or a blast is on the picture (`PostFx`: the Cleave's lens, beats, rings and cooling seam, time's silver and its wind back, and a blast's shockwave ring in the air), the spells' pass draws instead, reading the scene's depth. Full-screen `ink` inversions are reserved for time rewind (`createInkGate().gateRewind` enforces a 0.5 s wall-clock cooldown and skips under `prefers-reduced-motion`); blasts no longer trigger full-screen `ink` or `blaze` flashes. `blit.warmFx` warms it asynchronously after the first frame (`firstPicture`).

Falling pieces include vehicles and other things built in finer cells. A curved panel in 2.5 cm cells is a staircase, and lit by each face's square normal it showed every step as bands, like a 3D print. Those things carry four extra words per face, one for each corner (`Born.smooth`, from `fine.ts` `facesWithSmooth`): a normal fitted to the shape round the corner, and how open the corner is to light. Faces that meet at a corner share it, and a face blends its corners across itself, so a curve has no steps in its light. Narrow seams such as door gaps are filled for the normals, so panels either side read as one surface, but still darken. The outside air is found by a flood fill, so a car's cabin counts as solid and its panels' normals point outward. Faces in the cabin keep their square normals, so the inside stays sharp from the driver's seat. `pieces.ts` lights a face by its smooth normals, darkens its hollows, and gives polished paint a clear coat and smooth glass true reflections of the sky, horizon and street. A face keeps its smooth normal until it is seen almost edge-on: blended back to its square normal from 17 degrees off grazing, the risers of a roof seen from the chase camera mirrored the street and speckled it dark red (#255). From outside a car, only the pane nearest the eye is drawn at a pixel. A curved pane in finer cells is jagged across the car as well as stepped, and each step's faces, and the far windows seen through the near one, would otherwise each tint the picture and add their mirror again. A vehicle's glass is tinted grey-green: dark from outside, so a cabin through a rear window is dark as in a photograph, and light from the seat. `node engine/test/car-speckle.mjs` checks the fine car from the chase camera for specks on its roof, flecks on its rear window and how dark its cabin is through the glass. Bodies the core makes have no smooth words and draw as before. Turn smooth words off from the console with `engine.falling.smooth = false` to compare.

Lighting alone left the outline a staircase: a roof's edge against the sky still showed every cell. So a smooth word also says how far its corner is from the surface the cells were cut from, and `pieces.ts` moves the corner there along its normal (#257). The measure is how much of the shape lies in the box round the corner that its slope is measured in (ten cells across for cells of 2.5 cm, fewer for a coarser look, so a far car is not drawn smaller than a near one): half on a flat face, less at the lip of a step and more at its foot. Moved by that difference, the treads of a stair tilt and its risers close, and the stair becomes the slope it stood for. A hood sloping one in ten is drawn within a fiftieth of a cell of that slope, and a dome of thirty cells within a twentieth of one sphere. A tight curve is drawn in by up to a cell and a half (about 4 cm), and a square edge is eased round. A thin part keeps its corners (a mirror's stalk, a roof rail, a wheel arch's lip), or it would close to nothing, and a corner is moved no more than half a cell further than its neighbours, so a held lip does not stand proud of the panel beside it. A small thing, such as a wing mirror eight cells across, lies wholly inside that box, so its corners are measured in a box of its own size (four cells) and it is drawn rounded instead of drawn in to nothing. Each corner's normal and openness are then evened with its neighbours' six times over, because glass mirrors the street and a windscreen whose normals wavered by a degree from step to step showed a band at every step. Faces that meet at a corner share its normal and its move, and only rows of unmoved corners are merged into one long face, so nothing cracks. Turn it off with `engine.falling.shaped = false` to see the stairs again.

A kept car can carry a detail atlas (`Pieces.detail`, from `engine/sf/detail.mjs`): the five-view sheet the car was made from, laid over its outside look at four texels to a 2.5 cm cell and projected back onto it by the way each face's smooth normal looks. Paint stays the engine's own, so a repaint changes it and its clear coat mirrors the street; the picture only darkens it along seams. Lamps, grilles, badges, handles and trim are the picture's. The atlas also maps where lamps are, so a lit lamp has the shape of its lens and shines as the picture draws it: a tail lamp where it is red. The picture draws a black band round each pane, as the edge of a car's glass has, on the cells that are not glass and on the glass itself, so a window's outline and the band's inner edge are both the picture's and the stair where glass meets body lies hidden under it. Each view is laid only on what that view sees: the atlas keeps how deep each view's first cell lies, so the mirror's picture does not also land on the door behind the mirror. A red lamp the picture draws shines at a fifth of the strength of a lamp of cells (two fifths when braking), because a whole lens at full strength was toned to white. The inside of a painted skin (a painted cell's face with no smooth words) is drawn as dark lining.

A car's glass is drawn unculled. Seen from outside, its panes are its smooth faces, from whichever side they are seen: the near window from the front and the far one from behind. Seen from the seat, they are its inner faces, which let light through evenly and mirror nothing, since each mirrored by its own square normal and the windscreen was bars. Before this a pane seen at a shallow angle dropped every other step of its stair and showed as slats. A sliver of a smooth pane that lies the other way from the skin round it (the shut riser of a step) is not drawn, or it tinted twice and showed as a dot at every step.

Above a fixed height the planet view replaces the march. To measure what one drawing step costs, turn it off from the browser console, for example `engine.off.add('people')`. The names are `water`, `under` (shade under things, skidmarks and light on the road), `wheels` (driven cars' wheels, which also stops stepping them), `pieces`, `signs`, `people`, `crumbs`, `puffs`, `flames`, `lights`, `clusterLights`, `dynShadows`, `skyLut`, `volClouds`, `froxelFog`, `gi`, `restir`, `taa`, `spoil`, `grass`, `avbd`, `billows`, `combat`, `crumbdepth` (crumbs no longer bounce off the picture's depth), `postfx`, `beacons`, `carplay`, `far` (the far model), `hero` (hero cars' meshes, and with them the reflection probe), `fine`, `fineFar`, `streetCars`, `heroGlass`, `heroAux` and `pieceShadows` (each one of the costs `pieces` leaves out together, [the night chase's split](/engine-page#what-the-realm-holds-in-memory-on-a-phone); `engine.overlayPasses.census` counts the cars, draws, triangles and faces they come to), `envProbe`, `sun` (no tile of the sun's maps is drawn), `shedAll` (the governor's three quality steps are all shed), and the march's own `shade` (its shading pass draws nothing) and `refl` (no split reflection passes). The last seven are for [the frame-cost ledger](/engine-page#the-frame-cost-ledger), which leaves each part out in turn and times the frame; `engine.burst(n)` draws `n` whole frames back to back and says what each took. The ledger's `march` experiment adds names that freeze a pass of the march on a still view (it is not run, and what it last wrote stays bound, so later passes do the work they did): `beam`, `visCoarse`, `visFlat`, `visEdges`, `vis`, `gtao`, and `glow` for the last pass. `engine.stepsBy()` counts the visibility rays' steps as a frame traces them, by how far off what they met is, and `engine.marchShot()` draws the march alone with no jitter and no histories, to compare two shader variants to the byte (`engine/test/march-cuts.mjs`).

## Glass

A released city's first frames can show opaque glass while the GPU compiles the reflection pipeline. Once it is ready, the march looks through glass. A look that meets a pane goes on and shows what is behind it, tinted by the glass and by how much glass it crosses. A pane also keeps a little mirror, most of it at a glancing angle.

- Only the first pane is looked through (`PANES` in `engine/page/march.ts`). The pane behind it, a pane too far off for its cells to be two pixels wide (`THROUGH`), and glass in the coarser boxes show what is likely there instead: a dim room, or from inside, the day. The look fades into that over a band, so a wall of windows has no seam.
- At night a window with someone home (`litWindow`) shows a lit blind instead of the room.
- The march writes how far off the first pane is and what it lets through (`march.panes`). The wand's ring, people and loose bodies read it, so they are tinted behind glass. Crumbs, smoke and water are drawn over it untinted.
- Mirrors off (Shift+M, or `?mirrors=0`) is a pipeline of its own with no glass in it: a pane is a pale face again.

`node test/glass.mjs` (in `engine/`) checks a lamp seen through glass from outside and inside, and hidden with mirrors off.

## A shared world

`node serve.mjs --world FILE` (in `engine/`) keeps one world in a file and runs `world.mjs` behind the server. Pages open it with `/city?shared=1`. The page then uses `engine/page/link.ts` in place of the mover. The world process applies each ask, then sends the result down `GET /world/stream` as binary frames. Each frame has a 12-byte header (kind, number, length). The kinds are the constants in `engine/page/frames.ts`. A page applies only what the stream says, in the stream's order. What the solver tells of how things are now (`PASSING` in `engine/page/told.ts`: places, speeds, tyres, scrapes, blows, fire and water) is sent on and forgotten. The rest is kept in the world's file and told again to whoever joins. Living vehicles also persist compact durable damage snapshots (`controls.damage`: revisioned pose-independent `impacts`, `partMask`, `wheel_health`, `charred`, `glassCrack`, `planes`, physical hull crush/wear/panel state, and structural `cuts`) and portable HMS1/HSK1 mesh descriptors (`controls.hero`, `controls.husk`) in their echoed world records so slow/late clients, sleep/wake cycles, and full server restarts rebuild identical visual and physical state without falling back to coarse or fine voxel references (`kits/test/vehicle-damage-snapshot.mjs`, `engine/test/shared-sf-slow.mjs`).

### Anchor zones

A world server can heal what people do to a world, except inside zones that someone keeps. It is off unless the server starts with `--anchor-regen-ttl`:

```sh
cd engine
node serve.mjs --world /tmp/world.log --anchor-regen-ttl 600
```

| Flag | Default | What it sets |
| --- | --- | --- |
| `--anchor-regen-ttl` | none: nothing heals | Seconds a changed cell outside every zone is left alone before it is healed. A number over 0. |
| `--anchor-regen-cells` | 256 | The most cells one step, once a second, puts back in each world |
| `--anchor-compact-interval` | 60 | The fewest seconds between compactions of a world's file |

A zone is a sphere of 10 cm cells with an id, a name, an owner, a `center` and a `radius`. `engine/anchor-zones.mjs` holds the rules, `engine/world.mjs` applies them and `engine/serve.mjs` keeps what they remember.

- A cell changed inside a zone stays. A cell changed outside every zone is remembered with what it was before its first change. Each later change restarts its wait.
- Healing puts back the lowest cells first, as an ordinary edit by `the world` that every page receives. No cell becomes solid where someone stands or a living thing is. It waits.
- Some changes always stay: cells that a made thing is put into, taken from or held out of, what rules build, cells finer than 10 cm, and an edit too large to heal (more than one blast of radius 40, or rows over `CELLS_MOST` cells).
- Adding a zone keeps what is waiting inside it as it is now. Taking a zone out does not heal what already stood there: only later changes do.
- After heals, the server compacts the world's file: rows that a later heal made worthless are cut. Zones and pending cells are kept beside it in `<world file>.anchors.json`.
- A server started without `--anchor-regen-ttl` keeps the zones in that file and forgets the pending cells. If the file cannot be read, nothing heals in that world.
- A world keeps at most 64 zones of radius 1 to 2000 cells, and remembers at most 500,000 cells to heal. Changes past that stay.
- `--release` and `--anchor-regen-ttl` cannot be combined yet, and the [dedicated server](/hosting) does not take the anchor flags.

| Request | Answer |
| --- | --- |
| `GET /world/anchors` | `{enabled, anchors, ephemeralCells, healedTotal, untrackedCells, policy}`. With healing off: `enabled: false`, no zones and zero counts. |
| `POST /world/anchors` with `{by, id, name, center: [x, y, z], radius}` | 201 `{anchor, promoted}`. A zone with the same id is replaced. `promoted` counts the waiting cells it now keeps. |
| `DELETE /world/anchors/<id>` | `{removed: true}`, or 404 for an unknown id |

An `id` is up to 40 lower-case letters, digits and dashes, and `center` and `radius` are whole cells. A bad zone gets 400. A 65th zone, or a change with healing off, gets 409. Another realm answers the same under `/realm/<id>/world/anchors`. The door does not pass these routes, so a lobby's visitors cannot reach them.

`node test/anchor-zones.mjs` (in `engine/`) checks the rules alone and then a real server.

## Check a change

Never run `npm ci` in a linked worktree. To change a package, update the manifest and lockfile, then rerun `node scripts/worktree-link.mjs` from the repository root.

```sh
cd engine
npm ci  # unlinked checkout only
npm run core        # build the core to page/core.wasm
npm run check                 # cargo test, tsc, then page checks in Chrome
node test/all.mjs --changed   # only the checks that cover your branch's changes
node test/all.mjs --no-draw --ci  # pure-Node checks eligible for GPU-free CI
```

`node test/bench.mjs` (in `engine/`) measures frame cost. Run it before and after a change to the march or the frame. When `core` fails solely on wall-clock timing assertions in `--lib`, `test/all.mjs` reruns those failed timing tests once alone with `--test-threads=1` (pinned to P-cores on hybrid Linux CPUs), then runs `--test '*'` and `--doc`, and notes the flake in the summary; any non-timing or logic failure stays red.

Checks that draw share the machine's GPU through a renewable turn lease (`engine/test/kit.mjs`, `ENGINE_TURNS` default 4, checked by `node test/turns.mjs` in `engine/`; `engine/heavy.mjs` schedules up to 3 GPU + 2 CPU heavy jobs with live VRAM headroom gating while leaving 1 turn for interactive checks and keeping `quiet()` exclusive for timing gates; `--exclusive` keeps other jobs of the same class out, `--alone` every other job, for a timed run). A holder renews its lease on a heartbeat (`ENGINE_TURN_LEASE`, default 120 s) and is bounded by a maximum turn length (`ENGINE_TURN_MAX`, default 3600 s; long checks such as `street` declare a longer `maxMs`). Idle headless Studio MCP sessions (`engine/studio/game-hub.mjs`) pause rendering and release their GPU turn after 90 s without a tool call (`VW_STUDIO_TURN_IDLE_MS`; not while a recording runs), re-acquiring a turn and resuming transparently on the next call (which fails, leaving the session paused, if no turn comes in 9 min) so idle sessions do not occupy the interactive turn or starve `quiet()` timing gates. If a holder stops renewing or runs past its maximum, the next waiter atomically reclaims the turn, logs who held it, for how long and why, optionally signals the stale holder's child test browser (`ENGINE_TURN_KILL_BROWSER=0` disables), and the stale holder's own next lock call fails loudly (`assertTurn()`) rather than drawing concurrently. On Linux, `launchChrome` (and `chrome()` when it joins a shared browser) first has a blank page on `127.0.0.1` ask for the GPU (`warmAdapter`): with NVIDIA's driver a fresh headless Chromium answers its first `navigator.gpu.requestAdapter()` with null and every later one with the card, and the game asks once.

### Collect-all QA mega-sweep (`engine/qa-sweep.mjs`)

Run `node engine/qa-sweep.mjs --target city --viewports desktop,iphone-portrait,iphone-landscape --out /tmp/qa-sweep --soak-s 4` to execute all 10 end-to-end QA scenarios in collect-all mode across desktop and mobile viewports (with CDP safe-area insets). It cooperates with `engine/test/kit.mjs` GPU turn arbitration (`turn()`, `quiet()`, `chrome()`, `serve()`, `realmShot()`, `timed()`), enforces network/console/WebGPU/frame-liveness/telemetry invariants per scenario, and writes a structured JSON report, Markdown triage summary, composite milestone/anomaly PNGs, and labeled 4-column contact sheets into the output directory. Pass `--target world|sf --dist <dir>` to sweep a prebuilt static folder (`deploy/dist-world` or an engine SF dist folder).

On the `sf` and `world` targets four checks read the world's own canvas, without the HUD, resampled so that a phone and a desktop measure alike (`worldPixels`). They are from #255:

- **The Pyramid is one tone** (scenario 8). From a fixed flying eye 60 m over Columbus Ave, in the realm's own afternoon light, at most 1.8% of the pixels in a box on the Transamerica Pyramid's north-west face may stand out from the median of the 7 by 7 round them by more than 14 levels (`speckleShare`). Stripes, dashes and blotches all count; a soft shadow across the face does not. The hour is left alone there: once one is set, a realm's own light cannot be put back from a check. That light shows the stripes on a phone held wide and hardly on a desktop, so scenario 10, last of the sweep and with the hour set already, measures the same box at 14:00 and at 15:30, where they are strong on every viewport. The scenarios save the view as their `pyramid` and `pyramid-afternoon` pictures.
- **No patch of pure black by day** (scenarios 6 and 10). The largest patch of joined pixels with no channel over 8 may be at most 0.2% of the picture from the viaduct and after the resets (`blackIsland`).
- **A picture is of a settled world** (scenario 6). A second after the viaduct's picture the world asks for no more sectors. After the eye is moved, `still` passes at once, before the world has asked for the new place; `arrive` waits for it to ask first. After the resets nothing is left to make; a thing still counted as falling there is a warning.
- **The body is opaque by night in rain** (scenario 10). The middle of the player's back is its coat's own brown: its mean red is at least 1.25 times its blue, where a wet street seen through it is under 1.1.

The expanded flight recorder (`engine/page/recorder.ts`) feeds passive anomalies into `node engine/scan.mjs --since all`, which clusters vehicle overlaps (`drive`, `ride`, `fly`, `hover` only) plus `console_error`, `hud_overlap`, `hud_safe_area`, `pedestrian_glitch`, `input_lockup`, and `memory_pressure`.
