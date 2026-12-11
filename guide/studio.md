---
title: Studio & Game-Use IDE
description: Native in-game T3 Code client, one-gesture bug-to-thread capture, live worktree verification, extensible IDE panels, and Game-Use MCP for AI agents.
---

Voxelwright Studio (`engine/studio/` and `engine/page/studio/`) embeds a native T3 Code client, an extensible Game-Dev IDE, and a Game-Use MCP control plane (`voxelwright-game`) directly inside local development sessions. Public `voxelwright.world` static builds carry zero bytes of Studio code.

## Architecture

```mermaid
flowchart LR
  Player["Game Page<br/>engine/page/studio"] <-->|Loopback WS + Secret| Bridge["Studio Bridge<br/>127.0.0.1:5764"]
  Bridge <-->|ES256 DPoP + Effect RPC /ws| T3["T3 Code Server(s)"]
  Agent["AI Agent / MCP Client"] <-->|MCP stdio or /mcp| Bridge
  Bridge <-->|Game-Use WS| Headless["Headless WebGPU Chrome<br/>(game_session_spawn)"]
```

- **Studio Bridge (`engine/studio/bridge.mjs`)**: loopback-only local daemon (`127.0.0.1:5764`) with per-launch `X-Studio-Secret` auth (plus bridge-lifetime worktree-scoped tokens for `/studio/api/worktree/core.wasm` so workers re-hired later in a session still load the hot-swapped build), foreign-origin rejection, CORP-safe T3 asset proxying (`/studio/api/t3/asset` for COEP pages), voice transcription, binary attachment upload, worktree WebAssembly hot-swap, regression check export preserving the bookmark's path/realm/bay, and Streamable HTTP `/mcp`.
- **T3 Protocol Client (`engine/studio/t3-client.mjs`, `engine/studio/dpop.mjs`, `engine/page/studio/transport.ts`)**: speaks T3 Code's wire protocol natively — local server discovery (`~/.t3/userdata/server-runtime.json`), CLI pairing, RFC 9449 ES256 DPoP token exchange, `/api/auth/websocket-ticket/rpc`, and Effect RPC JSON over `/ws?orchestrationProtocol=2&frameParts=1` (including `\u001e` multi-part frame reassembly). Also supports direct browser-to-T3 mode over WebCrypto when no local bridge is running.
- **Game-Use Control Plane (`engine/studio/game-hub.mjs`, `engine/studio/session-control.mjs`, `engine/studio/mcp.mjs`)**: exposes 19 core `game_*` MCP tools plus dynamic extension tools over both live user browser tabs and spawned headless WebGPU Chrome sessions.

## Start Studio locally

```sh
npm run dev      # runs engine/serve.mjs --studio (:5740) + Studio Bridge & MCP (:5764)
```

Open `http://127.0.0.1:5740/city`. The page loads Studio automatically and discovers the loopback bridge via `GET /studio/bootstrap` (or you can run `npm --prefix engine run serve` and `npm --prefix engine run studio` in separate terminals and open `/city?studio=1`). When opened with `#studio=...&secret=...`, the page stores the session secret in `sessionStorage` and strips it from `location.hash` immediately.

## One-gesture bug capture & fast QA loop

- **`F9` — Bug in View**: freezes the live WebGPU frame into an annotation canvas (Pin + 3D ray-pick, Box, Freehand Pen, optional Raymarch Heatmap), attaches structured T3 `UnknownContextRecord`s (`game-frame`, `game-pick`, `game-timeline`, plus extension collectors) and PNG uploads, and launches an isolated worktree thread in T3 Code.
- **`F10` — What Just Happened?**: captures the last 30 s `engine.recorder` flight-recorder trace, passive anomalies, and optional rolling 15 s WebM clip into a T3 fix thread.
- **Auto-Catch Faults & Playtest Mode**: watches WebGPU faults and high/critical `engine.recorder` anomalies to offer a one-click fix toast; Playtest Mode records voice-dictated bookmarks, toggles 3D spatial thread pins via `hud.cue()`, and dispatches fixes without leaving the game.
- **Verify Fix Here**: in **Review & Verify**, hot-swaps a fix worktree's built core WebAssembly binary live via `engine.recore()` (or opens its preview server), displays an interactive **Before / After** split-wipe and blink comparator, and generates a runnable `engine/test/<slug>.mjs` regression check.

## T3 Code iOS parity inside the game

Press `F2` or `Cmd/Ctrl+Shift+I` to toggle the dockable Studio IDE drawer (Right Drawer, Wide Split, or Bottom Dock) with six views:

1. **Threads**: Active, Inbox, Pinned, Settled, and Archived threads, live search, `+ New Task` (project, worktree, runtime & interaction modes), streaming messages & command output, clickable `game-*` bookmark teleport chips, message queue controls, voice dictation, and interactive Approval / User-Input / Secret request cards.
2. **Review & Verify**: Live worktree verification, Before/After comparator, regression test generator, unified thread diffs, workspace file browser, and Git/VCS controls.
3. **PRs & Issues**: Open PR list, AI Review Guide, approve/merge actions, and issue list with one-click task creation.
4. **Playtest & Tools**: Playtest session controls, shared human/agent control lease, live PTY terminal, preview tabs, mobile simulators, and connected Game-Use sessions.
5. **IDE Lab**: Dynamic host for registered `StudioExtension` panels and quick-launch playbooks (`Voxel Pick`, `Render Lab`, `City & Tiles`, `Sound Lab`, `Workshop`).
6. **Envs & Ops**: Multi-environment auto-connect and pairing, workflows, scheduled cron tasks, and usage summary.

## Game-Use MCP (`voxelwright-game`)

`voxelwright-game` (`node engine/studio/mcp.mjs`) is registered for agent sessions across Claude Code (`.mcp.json` + `.claude/settings.json`), Antigravity's own desktop app (`.agents/plugins/voxelwright-game/mcp_config.json`), and Codex (`.codex/config.toml`). The stdio entrypoint has zero startup npm dependencies so it boots cleanly in fresh git worktrees before `npm install`; when `game_session_spawn` runs in a bare worktree without its own `engine/node_modules`, `engine/studio/game-hub.mjs` lazy-loads Playwright and the GPU-turn arbiter from the main checkout via `git rev-parse --git-common-dir`. Under T3 Code's Antigravity ACP harness (`agy acp --gemini-dir ~/.t3/userdata/providers/antigravity/<hash>`), `.agents/plugins/*/mcp_config.json` is not read; T3's Neon sessions read `<gemini-dir>/config/mcp_config.json` (per machine, outside the repository) and reach `voxelwright-game` and `voxelwright-audio` lazily through `call_mcp_tool` (a session started before the file was written does not have them). Dedicated Voxelwright hosts (knz-omarchy, the ROG Ally) register the plain form once with `node scripts/antigravity-mcp.mjs`, and machines with other projects (the Mac) use `node scripts/antigravity-mcp.mjs --guarded`; verify either form with `--check`. Any MCP-capable agent (including agents spawned by T3 Code) can drive either a freshly spawned headless WebGPU Chrome session or a live user tab once the player clicks **Let Agent Drive**:

- **Live safety (`SessionControl`)**: read-only tools (`game_status`, `game_snapshot`, `game_frame`, `game_pick`, `game_perf`, `game_flight_recorder`, `game_assert`) never interrupt play. Mutating tools (`game_camera`, `game_act`, `game_world`, `game_debug`, `game_eval`, and `game_worktree_verify` when hot-swapping the core wasm binary) require `act` access and are blocked whenever a human controls a live tab (ask the human to click **Let Agent Drive**, or spawn a headless session with `game_session_spawn`); any live key press or `Esc` instantly takes control back and invalidates in-flight agent turns. `settled` checks world streaming (`wanted === 0 && stale === 0 && ready > 0`) as well as pending blasts (`!engine.settling`), `game_debug` and `game_worktree_verify` report `coreReverted` when a hot-swapped core is dropped (waiting for workers to exercise the new core after recore), and throwing extension collectors emit `collector-error` context records instead of vanishing.
- **Extensible tools**: plugins calling `engine.studio?.registerExtension({ id, panels, collectors, gameTools, actions })` automatically expose new panels in **IDE Lab**, extra context records on `F9`/`F10`, and live `game_ext_<ext>_<tool>` MCP tools.

### Sessions for release QA

`game_session_spawn` takes the page to test and the screen to test it on:

- **`realm`**: `"city"` (the default) opens the page server's `/city`. `"workbench"` opens the pure **Studio Podium** (`?stage=workbench`, infinite flat floor + 13 m flush turntable, zero buildings/roads/clutter, configurable tuning-garage analytical LED light-tube rigs & direct sunlight presets, toggleable to `env=city`) with the generalized **Asset Workbench** loaded. `"sf"` serves an assembled San Francisco build at `/sf/index.html` from a host of plain files (`engine/player/serve.mjs`), as a static site would. A release build carries no Studio code and its page never loads Studio, so the hub answers `/__vw-studio/` with this checkout's `engine/page/studio` modules and boots them into the page itself. With `url` as well, `"sf"` opens that address as it is (an SF page from `serve.mjs --release`, which loads Studio on its own). Any other value is a server realm, passed as `?realm=<id>`.
- **`distDir` and `overlay`**: the SF build to serve. Without `distDir`, the hub takes `engine/dist-sf` in the checkout (or `ENGINE_SF_DIST` / main checkout's `engine/dist-sf`). When `overlay: true` is passed—or when a worktree has no local `engine/dist-sf` and a shared SF release exists—the hub serves the static tiles overlaid with live TypeScript-stripped `engine/page/*.ts` modules and the worktree's built core WebAssembly binary (`engine/test/sf-overlay.mjs`, reporting `servedCommit` and failing clearly if the built core WebAssembly binary is missing). SF opens in its first view, so `realm: "sf"` waits up to 180 s for the page to connect. Then use `game_wait_for` with `expression: "engine.explore"`, and `game_act` with `action: "explore"` to walk in.
- **`device`**: `desktop` is 1280×720 at 1×. `iphone-portrait` is 390×844 at 3× with touch, with a 59 px top and 34 px bottom safe area. `iphone-landscape` is 844×390 at 3×, with 59 px sides and a 21 px bottom. The safe area is set with CDP `Emulation.setSafeAreaInsetsOverride`, so CSS `env(safe-area-inset-*)` reads it, as in `engine/test/sf-hud.mjs`. `viewport` still overrides the size.
- **`url` and `path`**: an explicit `url` keeps its own path and query. `path` replaces both and may carry a query of its own.

A headless session holds one of the machine's two GPU turns (`engine/test/kit.mjs`) until it is closed. Close it with `game_session_close` when you are done (`closeSession` bounds browser and server teardown—5 s `browser.close()` with `SIGKILL` fallback—and releases the GPU turn in `finally` so a hung teardown cannot leak a turn). A headless session that nothing has asked anything of for 10 minutes is closed anyway (`VW_STUDIO_IDLE_MS`; `0` disables the idle timeout), and a headless session whose browser disconnects or whose page crashes/closes is reaped immediately (including if poked via `invoke`, without refreshing `lastUsedAt`), so a forgotten or dead session cannot hold a GPU turn.

What a session reports:

- **`game_snapshot`** on a headless session saves or returns the composite viewport: the HTML HUD over the WebGPU frame, at CSS-pixel size, as a person sees it (`imageKind: "composite"`). `canvasOnly: true` gives the bare canvas, and so does a live tab, which has no browser of the hub's (`imageKind: "canvas"`).
- **Diagnostics**: each headless session records console errors, uncaught page errors, and requests that answered 400 or more or failed. `game_status`, `game_snapshot` and `game_session_close` include the counts and the latest entries. `game_assert` fails on them with `noPageErrors`, `noConsoleErrors` and `noHttpErrors`. On a live tab those three flags cannot be verified, so passing any of them returns `passed: false` with `unsupported` and a failure message pointing to `game_session_spawn`; a live tab counts its own uncaught errors in `game_status.pageErrors`.
- **`game_assert` `hudClearOfBody`**: checks every visible gameplay HUD control against the body's parts (`engine.playHud.parts()`) and against the viewport and safe area. The controls are the tool pills, prompts, buttons, bars, notices, touch sticks and the Studio pill. It names each element that overlaps, and returns the boxes it measured. A fault is measured again after `settleMs` (600 ms by default), because the HUD can stand anywhere for a moment as it is laid out (right after `explore`, for one). Only a fault that is still there fails; one that was gone by then is listed in `hud.transient`.
- **`game_perf` & `game_assert` smoothness invariants**: `game_perf` includes the always-on structural smoothness window (`engine/page/pace-probe.ts`, zero allocations with `?pace=1` off) and `engine.shaders` warmup telemetry (`ready`, `compiled`/`total`, `syncAfterReady`, `peakInFlightPostBoot`). `game_assert` accepts `resetPaceWindow`, `noSyncPipelines`, `maxInFlightPostBoot`, `maxLayoutReadsPerSec`, `maxStorageWritesPerSec`, `maxMoverStepMs`, `maxMoverStepsPeak`, `maxWindowStalls`, and `maxWindowWorstGapMs`, all evaluated through `analyseStructuralPace()`. Layout reads and storage writes are counted only after `installStructuralHooks()` wraps the DOM's layout reads and `Storage.setItem`/`removeItem`: with `?pace=1`, `engine.pace.hook()`, or the `pace` extension's `hook` tool. A normal session never installs them. Until then `structural.hooked` is `false`, the four layout/storage fields are `null`, and a budget on them fails. The first `game_assert` with such a budget fails, installs the hooks, and says so in `structuralHooks`. The next assert measures from that moment, and once hooked the Studio's own layout reads count too. The probe does not count JS-to-Wasm calls. Frame time catches call storms, and so do harness-side export wrappers such as the ones in `engine/test/drive-smooth.mjs`. In **Review & Verify**, the **Frame Guard & Shaders** card displays the same live counters with a **Reset Window** button, and `+ Frame` / `+ 30s Trace` / `+ Perf` attachments include the `structural` and `shaders` snapshots.

`game_act` actions for play on any device:

- `pickTool` takes a 0-based index or a tool's name, in any case (`"torch"`, `"big charge"`). An unknown name or index fails with the tool list, rather than picking the first tool.
- `tap` (at `at: [u, v]`, `px: [x, y]` or a `selector`'s centre) and `touchDrag` (from `at` to `to` over `durationMs`). On a headless phone session these are real CDP touch events; on desktop they use the mouse, and on a live tab they are synthetic touch pointer events.
- `explore` walks from the SF first view onto the roof (`back: true` returns). `openPhone` (optional `appId`) and `closePhone` drive the in-game phone.

`teleport_landmark` (in **City & Tiles**) frames San Francisco landmarks from verified world coordinates (UTM 10N metres). Those are the Ina Coolbrith arrival view, the Salesforce Tower, the Transamerica Pyramid, the Ferry Building, both bridges, the Sutro Tower, City Hall, the Palace of Fine Arts, the Painted Ladies, Coit Tower, and a few street corners. Each entry keeps its landmark's `target`, and the camera stands at a distance and height that frames it. Once the area has loaded, the teleport lifts the camera out of anything solid it landed in, and reports `raisedM`.

The regression check that **Review & Verify** generates (`engine/test/<slug>.mjs`) is an ordinary engine check built on `engine/test/kit.mjs` (`start`, `still`, `timed`, `realmShot`). It opens the bookmarked view and waits for the world to settle. Then it fails on WebGPU faults, critical recorder anomalies, page errors, console errors, or a median frame time over its bound, and keeps a composite picture of the view in `~/.village/engine/studio/regressions/` (or `--shots <dir>`).

### Fast SF builds for local QA

```sh
cd engine
node sf/build.mjs --fast --out /tmp/sf-qa          # about 20 s, about 170 MB written
node sf/build.mjs --fast --reuse dist-sf --out /tmp/sf-qa
```

`--fast` links the release's objects (tiles, far model, names, graphs and street life: 6,000 files, 5.9 GB) from the staged release, rather than cloning them. With `--reuse <dist>` it links them from an earlier build of the same release instead, which also has their `.br` copies. It writes only the page, the modules, the realm's packs and its own files, and compresses nothing. A host of plain files then sends the plain bytes. It is for local QA and Studio sessions only, and it needs an `--out` of its own. It refuses `engine/dist-sf`, which `deploy/assemble.mjs` ships as it finds it. A release uses the default build.

## Cutaway review helpers

`engine/page/studio/cutaway.ts` (#226) holds the parts of a four-view review of a made thing. Neither the Studio panels nor any shader uses them yet.

- `computeReviewCameras` frames a box from a three-quarter view, the front, the side and from above into a horizontal cutaway. The cut is 14 cells above the box's base, or half way up a box no taller than that.
- `createCutawayController` holds the cut plane's state, and `CUTAWAY_WGSL` has the clip and back-face shading functions for a shader to include.
- `composeContactSheet` lays four equal RGBA frames out two by two with captions.

## Asset Workbench (`?stage=workbench`)

The generalized **Asset Workbench** (`engine/page/workbench.ts`, `engine/page/workbench-lights.ts`, `engine/page/tube-lights.ts`, `engine/page/studio/workbench-ext.ts`, plus the `vehicle` specialization in `engine/page/workbench-vehicle.ts`) speeds up sculpting, surfacing, and reflection verification on fine-voxel / smooth / detail-atlas assets:

- **Pure Studio Podium (`env=podium` default, `env=city` optional)**: `engine/core/src/podium.rs` generates a flat infinite studio floor (`y = 255`, top `25.6 m` exact power-of-2 across LOD 0..8) with a flush 13 m brushed-steel turntable and zero buildings, roads, trees, or poles. Interactive `?stage=workbench` auto-opens the Studio Workbench lighting deck without locking 3D viewport navigation.
- **Viewing in a browser**: open `/city?seat=1&scale=1&stage=workbench&studio=1&fly=0&people=0&fire=0&asset=/workbench/asset/suv.json` on a server started with `--workbench --studio`. Left-drag (or one finger) orbits the car, the wheel (or a pinch) zooms, and Shift+drag falls back to free look; `orbit=0` turns this off, and headless sessions never attach it. The **Paint** card sets a custom colour and a finish (solid gloss, metallic flake, pearl, satin wrap, brushed alloy) live through the vehicle adapter's `setPaint` action without re-baking, and has sliders for exposure, sun, ambient, light brightness, paint roughness, clearcoat, metallic and reflections (double-click resets one).
- **Tuning-garage analytical LED light-tube rigs & configurable studio lighting**: `engine/page/tube-lights.ts` evaluates Karis (UE4) representative-point linear tube specular ribbons and 3-tap diffuse fill across clearcoat paint, glass panes, metallic rims, and mottled glossy epoxy floor, plus renders depth-tested 3D glowing HDR LED bars with anodized end-caps (drawn before glass so bars refract through tinted windows). Presets include `nfs-white` (Night Garage), `nfs-neon` (Heat Neon), `nfs-cyber` (Palm Split), `zebra-tunnel` (Class-A surfacing defect inspector), `sunlight`, `golden-hour`, `overcast`, and `street-night`, with live 360° rig rotation, sun azimuth/elevation, floor gloss, dark void backdrop, and per-light on/off, color, intensity, and add/remove controls.
- **Shader debug views**: `game_frame` adds `beauty`, `role`, `material`, `atlas`, `normal`, and `deform` false-color modes (`engine/page/pieces.ts`) alongside `heat` and `farIds`.
- **Pixel-to-Source 3D DDA pick & provenance**: `game_pick` returns `assetPick` (voxel cell, smooth normal, detail atlas view/texel/RGBA) joined against optional `.prov.json` / `.prov.bin` bake provenance sidecars written by `engine/sf/bake-mesh.mjs`.
- **Cached Stage-1 GLB bake & 5-view semantic masks**: `engine/sf/bake-mesh.mjs` caches slow mesh voxelization & 5-view rasterization in `~/.village/engine/bake-cache` (`useCache: true`), while `engine/sf/asset-masks.mjs` exports and patches locked 5-view semantic override masks (`rect`, `circle`, `polygon`, `flood`).
- **Warm CLI daemon & fast car shots**: `node engine/sf/workbench.mjs serve|bake|load|shot|light|env|pick|state|mask|batch|stop` holds one headless WebGPU session for sub-second hot-swap, studio lighting sweeps, camera presets, destruction staging, and false-color captures; `node engine/sf/car-shots.mjs` adds `--baked`, `--debug`, and `--fast`. `load` accepts both baked HMS1 records (`.json`) and unified HSK1 packs (`.bin`, staging into the workbench husk directory alongside `--core` or a pack-sized core). A shot that names a paint (`--variant`) fails unless the car wears it when the frame is taken, and fails as well when the car has no such paint (no variants, or an index past them); switching between podium and city keeps the chosen paint. `--paint r,g,b` (or `paint` on a run spec's shot) tints a hero or HSK1 car over its staged paint, in linear 0..1, as a Valet car's paint is (#938, #1260), and `--lamps head[,brake]` sets headlamp/brake intensities; every other shot of a hero or HSK1 car puts its own paint back. A workbench bake of a new asset id in a hero's style (`style: "suv"`) starts from that hero's proportions, cabin and paints (`bakeDefaults` in `engine/sf/hero-vehicles.mjs`) without becoming that hero. Each hero car's suites and 4x crops come from its entry in `engine/sf/hero-vehicles.mjs`: `richter-*` for the Richter K3; `patrol-livery` and `patrol-all` capture the Caliber Interceptor in its patrol livery and in pearl white on the podium and the noon street, with crop boxes read off its own frames. `--crops` on a single shot needs `--id <hero>`, since a framing lands on different parts of different cars. A car whose `lamps` in its entry draw no amber (no brow, white side lenses) fails the run when a headlamp crop shows lit amber (`engine/sf/lamp-look.mjs`); the crop is written first, to look at. Every run's `manifest.json` records the commit and whether the tree had changes (`git: { sha, dirty }`). A shot depends on the car and its spec alone, on any host (#584): every shot pins the patrol's strobes (`strobe`: `off` by default, `red`, `blue` or `both`; the page draws that mask, `engine.setLampPhases`, instead of the clock's) and the manifest records the phase, the paint and the camera the frame was taken with (`camera`: the eye, its angles, the car's tilt, the lens, and the viewport, pixel ratio and canvas that must not change it). The seat shot takes its own lens (70°, never the last shot's), waits for the eye to stop moving, and fails if the seat view is not offered (an upright viewport, or `?seat=0`). `node engine/sf/pose-diff.mjs <manifestA> <manifestB> [shot]` compares a shot's camera in two runs, such as one on each host; `engine/sf/capture-pins.mjs` fails a run whose manifest lacks the pins; `node engine/test/workbench-determinism.mjs` holds both, with no GPU.
- **City reflection probe**: in `env=city` a hero car reflects an HDR cubemap traced around it (`engine/page/env-probe.ts`), 64 px a face on phones, 128 on tablets and XR, 256 on desktops (`?probeSize=64|128|256` overrides; `engine.setEnvProbeSize(n)` rebuilds it live). While driving it re-traces one face a frame from the car's current position; only the first frame, a camera cut, a weather change or a different car re-trace all six. `workbench.mjs shot --probe-size <n>` (or `probeSize` on a run spec's shot) sets the size and records the page's probe stats with the shot.
- **Extensible MCP tools**: `game_ext_workbench_load`, `env`, `bake`, `mask_patch`, `debug_view`, `camera`, `lighting`, `action`, `pick`, and `status`.

## The hosted Car Podium (studio.voxelwright.world)

The same stage, for visitors, at [studio.voxelwright.world](https://studio.voxelwright.world/) (live once the owner turns it on). The landing page has two doors: **Car Podium** and **Audio Studio** (a link to [audio.voxelwright.world](https://audio.voxelwright.world/)).

- **One commit, one folder.** `node engine/podium/build.mjs --car <baked car json>` bundles this checkout's page (`engine/sf/bundle.mjs`, shared with the realm's build) with `engine/page/podium.ts` in front of `main.ts`, and copies each selected car's JSON and the content-named sidecars it names into the folder's car directory, each checked against its hash. Repeat `--car` to include another model. The first opens by default. The podium prepares the full lineup on the opening screen so the Model selector can switch cars in place. The page carries a `#podium` record (commit, branch, cars) and no realm record, so `main.ts` runs the workbench stage, loads the car, and never boots the workshop's Studio. The realm's build never starts at `podium.ts`, so the workbench stays out of voxelwright.world.
- The opening screen fades after the GPU draws the selected car under Palm Split. The Interceptor’s red and blue strobes light nearby paint in time with their lenses. The floor mirror shows the same flash. The Scene menu uses the Studio IDE’s lighting presets, with the same rig, sun and backdrop controls. The game’s FM radio starts on Bay Drive FM when the browser permits audio. The Radio button opens its station, playback and volume controls.
- Pick a factory paint or use the domed paint swatches and latching finish bank for a live respray (`engine/page/podium-ui.ts`). Drag, swipe or hold A/D to orbit. Scroll or pinch to zoom. The slim bottom camera preset rail (`Corner`, `Front`, `Rear`, `Side`, `Wheel`, `Seat`, plus `+` for `Top`, `Close`, `Badge`) glides to each angle; switch to **Free cam** on the **Car** tab to fly.
- The collapsible right-hand Voxelmorphism 2.0 configurator (`296 px` on desktop, bottom sheet on narrow mobile) organizes controls into four latching tabs (**Car**, **Scene**, **Lights**, **Optics**), including a live hardware finish switcher (`alloy`, `walnut`, `smoke`, `opal`), spun-brass LED-pipped rotary encoders for exposure/sun/clearcoat/metal flake, and graphics quality/upscaler/resolution controls (opening in TSR Quality on a fresh visit).
- Press `Escape` or the corner button to collapse the panel and give the car the full screen. The showroom always opens the latest published fleet.
- **Publishing** is `node deploy/studio.mjs publish --car <worktree>/.voxelwright/workbench/assets/suv.json`, run on the machine with the bake after the commit is pushed (see [Deploy](/deploy#studio)).

## Check

```sh
cd engine
npm run typecheck
node test/studio.mjs            # add --shots <dir> to keep the UI and phone snapshots
node test/asset-workbench.mjs   # Stage-1 cache, semantic masks, false-color modes & hot-swap
node test/maker-qa.mjs          # the cutaway cameras and contact sheet, with the maker's probes
node test/podium.mjs            # the hosted podium's build, its car sidecars, camera transitions and scene names
```
