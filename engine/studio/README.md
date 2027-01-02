# Voxelwright Studio & Game-Use Control Plane

Native in-game T3 Code IDE, one-gesture bug-to-thread capture, live worktree verification, extensible Game-Dev IDE (`StudioExtension`), and native Game-Use MCP server (`voxelwright-game`) for both live user browser tabs and headless Chrome sessions (#98).

Public `voxels.world` static builds (`sf/build.ts`, `services/deploy/`) never include Studio code or UI.

## Run it

```sh
# Single-command local dev (page server on :5740 + Studio Bridge & MCP on :5764):
npm run dev       # from repo root (or `cd engine && npm run dev`)
# Then open http://127.0.0.1:5740/city — Studio loads and connects automatically via /studio/bootstrap.

# Or run the page server and Studio Bridge in separate terminals:
cd engine
npm run serve    # game page server on http://127.0.0.1:5740
npm run studio   # Studio Bridge + MCP HTTP endpoint on http://127.0.0.1:5764
```

`npm run studio` also prints a ready-to-open link containing a per-launch secret in the hash (`#studio=...&secret=...`). On boot, `engine/page/studio/index.ts` stores the session secret in `sessionStorage` and immediately strips it from `location.hash`, or discovers a live local bridge via loopback-only `GET /studio/bootstrap`.

`node studio/bridge.ts` accepts:

| Flag | Default | What it sets |
| --- | --- | --- |
| `--port` | `5764` | Loopback port on `127.0.0.1` |
| `--game` | `http://127.0.0.1:5740` | Default game page URL for the printed link and headless spawns |
| `--secret` | random 24-char token | Required `X-Studio-Secret` header / `?secret=` WebSocket token |
| `--no-auto-t3` | off | Skip automatic local T3 Code discovery and CLI pairing |

## In-game hotkeys

| Key | Action |
| --- | --- |
| `F2` or `Cmd/Ctrl+Shift+I` | Toggle the dockable Studio IDE drawer (Drawer / Wide / Bottom) |
| `F9` | **Bug in View** — freeze frame, annotate with Pin/Box/Pen, 3D ray-pick voxel/building/street, and fire a T3 fix thread |
| `F10` | **What Just Happened?** — attach the last 30 s `engine.recorder` trace, anomalies, and rolling WebM video clip to a T3 fix thread |
| `Esc` | Close the Studio drawer or immediately take human control back from a driving AI agent |

## Native T3 Code protocol

`studio/t3-client.ts` and `page/studio/transport.ts` speak T3 Code's wire protocol directly (both via the local Bridge and directly from standalone browsers via WebCrypto ES256 DPoP):

- Local server discovery (`~/.t3/userdata/server-runtime.json`) and one-click local CLI pairing (`t3 auth pairing create --json`), plus multi-environment pairing by URL or code persisted in `~/.village/engine/studio/environments.json`.
- RFC 9449 ES256 DPoP keypair & proof signing (`studio/dpop.ts`) across `/oauth/token`, `/api/auth/websocket-ticket/rpc`, HTTP APIs, and WebSocket upgrade.
- Effect RPC JSON over `/ws?orchestrationProtocol=2&frameParts=1` with `\u001e` multi-part frame reassembly, stream `Ack`, heartbeat `Ping`/`Pong`, and automatic reconnect.
- Structured `UnknownContextRecord` attachments (`game-frame`, `game-pick`, `game-timeline`, `game-perf`, plus custom extension collectors) alongside uploaded PNG/WebM attachments and CORP-safe `/studio/api/t3/asset` proxying under COEP.

## Game-Use MCP (`voxelwright-game`)

The repository enables `voxelwright-game` (`node engine/studio/mcp.ts`) by default across Claude Code (`.mcp.json` + `.claude/settings.json`), Antigravity (`.agents/plugins/voxelwright-game/mcp_config.json`), and Codex (`.codex/config.toml`). It runs over stdio (proxying to an active Studio Bridge or booting an embedded one automatically) and over Streamable HTTP at `POST http://127.0.0.1:5764/mcp`.

Core tools exposed to AI agents:

- Sessions: `game_session_list`, `game_session_spawn` (`realm: "city" | "workbench" | "sf"` or `<id>`; headless WebGPU Chrome; defaults `worktreePath` to the MCP server's checkout when omitted and reports `servedFrom`, `settled`, and `settleError`; spawning `realm: "sf"` from a worktree without an SF build of its own — `engine/dist-sf` is missing, or is the link `scripts/worktree-link.ts` makes — lays the worktree's page code and built core over the shared build, unless `overlay: false` or `distDir` is given; `distRelease` and `distBuiltAt` name the build served, and `distWarning` says when it is older than the checkout's last commit to SF's inputs, with the command that builds a current one; when every GPU turn is busy, a spawn fails after `turnWaitMs` — 90 s (`VW_STUDIO_SPAWN_TURN_WAIT_MS`) or `timeoutMs`, whichever is less — and names who holds them, before the calling program's own limit cuts it off; `timeoutMs` covers that wait and the page's start together and leaves the page at least half (so a `timeoutMs` below 180 s may run to one and a half times itself after a long wait), or with `turnWaitMs` given covers the page alone; cancelling the request with `notifications/cancelled` stops the spawn wherever it is, closes what it had started, gives the GPU turn back and sends no reply; in both answers `extensionTools` lists tool names only, as the MCP tool list itself has their full schemas), `game_session_close`
- Observe: `game_status`, `game_snapshot` (the answer starts with `screenshotPath`, `imageKind` and `imageSize` when there is a picture; by default it has the 5 newest anomalies without their raw `detail` and `where`, marked `anomaliesCompacted` when anything was left out, with the full count in `anomaliesTotal` when some were dropped; the 6 nearest vehicles, with the full count in `nearbyVehiclesTotal`; and the 3 newest entries of each `diagnostics.recent` list, local URLs cut to their path, marked `diagnosticsCompacted`; `verbose: true` returns all three whole, and `game_flight_recorder` has the full anomaly records too; above 6 KB the JSON comes without indentation, so a busy street stays under the 10 KB or so at which agents' programs move an answer to a file), `game_frame` (`color`, `heat`, `farIds`, plus false-color fine-piece modes `beauty`, `role`, `material`, `atlas`, `normal`, `deform`; it and `game_snapshot` wait 60 s for the page, or `timeoutMs`; for a full-size picture pass both `save: true` and `includeImage: false` — the default on `game_snapshot`, not on `game_frame` — and open `screenshotPath`, as 1–2 MB of inline base64 overflows an agent's tool output), `game_pick` (includes `assetPick` + bake provenance when picking a workbench asset), `game_perf`, `game_flight_recorder` (default 150 keyframes / 30 s, 23 anomaly detectors), `game_assert` (fails with `passed: false` and `unsupported` when headless-only flags `noPageErrors`/`noConsoleErrors`/`noHttpErrors` are requested on a live tab — spawn a headless session to assert those)
- Local Perf Lab tools run in the server’s checkout without a game session. Use `game_perf_isa` for shader statistics, `game_perf_frame_bench` for frozen GPU frames, `game_perf_autopsy` for late frames, `game_perf_mem_ledger` for allocation budgets, `game_perf_tape` for Wasm replay, `game_perf_ab` for paired benchmark plans and verdicts and `game_perf_ceilings` to rank what is left to gain across those reports. [Perf Lab](../../guide/perf-lab.md) is the reference.
- Act & debug: `game_camera`, `game_act`, `game_world`, `game_debug` (pause/step/flags/`recoreUrl` with `coreReverted` & `moverRecored`), `game_wait_for`, `game_record_start`, `game_record_stop` (on headless NVIDIA Vulkan a WebGPU canvas records solid black: spawn the session with `mirror: true`, which copies each frame to a 2D canvas that is recorded instead, and check for `source: "mirror"` in the answer to `game_record_start`; without it, or where the mirror gave no frame within 2 s, that answer has `source: "canvas"` and a `warning`. The copy costs a GPU readback every frame, so leave `mirror` off, as it is by default, for perf and timing runs), `game_eval` (optional `timeoutMs`; a headless session sets no limit without it), `game_worktree_verify` (uses bridge-lifetime worktree-scoped wasm tokens, requires `act` access to hot-swap a live tab — if a human holds control, ask them to click **Let Agent Drive** or spawn a headless session via `game_session_spawn`; routes `bodies*` and non-root plugin worktrees through a worktree preview server and rebuilds the core wasm binary whenever `engine/core/` changed; waits for workers after `recore` to report `coreReverted`)
- Dynamic extension tools: any `gameTools` registered on `engine.studio.registerExtension(...)` are advertised live as `game_ext_<ext>_<tool>` with an optional `sessionId` parameter.

`studio/session-control.ts` enforces shared human/agent control on live tabs: agents may always `observe` while a person plays, while mutating actions require the human to release control (`Let Agent Drive`). Any live keyboard/pointer input or `Esc` immediately returns control to the human and invalidates in-flight agent epochs.

## Extending Studio (`StudioExtension`)

Built-in extensions (`voxel-inspector`, `render-lab`, `city-tiles`, `sound-lab`, `workshop-plus`, `workbench`) and engine plugins (`engine/plugins/*/page.ts`) register panels, context collectors, dynamic MCP tools, and quick-launch playbooks via `engine.studio?.registerExtension(...)`.

The **Asset Workbench** (`?stage=workbench`, `engine/core/src/podium.rs`, `engine/page/tube-lights.ts`, `engine/page/workbench.ts`, `engine/page/workbench-lights.ts`, `engine/page/workbench-vehicle.ts`, `engine/page/studio/workbench-ext.ts`, loopback `/workbench/*` routes in `serve.ts`) defaults to a pure Studio Podium (`env=podium|city`) with analytical linear LED light-tube rigs (`nfs-white`, `nfs-neon`, `nfs-cyber`, `zebra-tunnel`, `sunlight`, `golden-hour`, `overcast`, `street-night`), hot-swap loading (`piece` + `vehicle` adapters), 6 shader debug views, 3D DDA voxel picking, 5-view semantic part masks (`engine/sf/asset-masks.ts`), and the warm CLI daemon (`node sf/workbench.ts`). Legacy Gen 2 `/workbench/bake` and `/workbench/oracle/pack` routes were retired in #1601; new cars are sculpted directly in Blender (`engine/factory/sculpt/`) and load into the workbench as 5-tier sculpted `VLOD1` packages (`#2161`); the HSK1 pack path and the Shader Studio car target were retired (#2239).

## Security

- Studio Bridge binds strictly to `127.0.0.1`, refuses foreign `Host` and `Origin` headers (`403`), and requires `X-Studio-Secret` (`401`).
- `/studio/api/worktree/core.wasm` serves built core WebAssembly binaries only from registered `git worktree list` paths of this repository.
- Loopback `/workbench/*` routes (`serve.ts --studio` or `--workbench`) enforce host + socket loopback checks and block path traversal (`403`) outside `--workbench-dir`.
- `games/voxels-world/places/sf/main.ts` imports Studio and Workbench lazily with computed specifiers gated by `!LOCAL`, so `sf/build.ts` bundles zero Studio/Workbench bytes into public deployments.

## Check

```sh
cd engine
npm run typecheck
node ../games/voxels-world/test/studio.mjs
node test/workbench-tooling.mjs
```

## Motion Lab

Run from the repository root with Node, ImageMagick 7 and the Liberation Sans font. The four `voxelwright-game` MCP operations accept the same JSON as the CLI. No city, browser or GPU is needed. Stdio uses its own checkout. HTTP uses the bridge checkout. Build the core in each checkout before recording.

```sh
npm --prefix engine run core
lab=scripts/motion-lab.ts
a=$(node "$lab" motion_replay '{"scenario":"wall","fps":30,"seed":1405}' | jq -r .run)
b=$(node "$lab" motion_replay '{"scenario":"wall","fps":60,"seed":1405}' | jq -r .run)
node "$lab" motion_diagnose "{\"run\":\"$b\"}"
node "$lab" motion_compare "{\"baseline\":\"$a\",\"candidate\":\"$b\",\"focus\":\"feet\",\"time\":1.2}"
xdg-open "$(node "$lab" motion_play "{\"baseline\":\"$a\",\"candidate\":\"$b\"}" | jq -r .html)"
node "$lab" motion_replay '{"rig":"npc-s06-bodega-clerk","donor":"style-c","scenario":"fuzz","seed":1430,"fps":120}'
```

- **Replay** returns a run ID, trace path, hashes, source takes and counts for observed gait transitions. Choose `stride` (walk and stop, default), `stroll` (straight slow steps), `reverse`, `wall` (glancing slide), `late` (up to 100 ms between replies) or `fuzz` (30 seconds of interrupted movement). The seed controls the fuzzer. Fixed scripts ignore it. Defaults are 60 Hz and seed 1405. Rates are 30, 60 and 120. Choose any shipped pack as `rig`. Native clips win. Omit `donor` for the street's donor order or name one pack to restrict borrowing. The trace records zero-based frames, seconds, input, speed in cells per second, world placement in 10 cm cells, clip clocks, blend and inertializer state, and left then right shoe measurements. The commit identifies HEAD. A true `dirty` flag means local changes were present. Run the same request twice on a clean commit and compare `digest`.
- **Doctor** reads a saved `run`. Inspect `firstStage` and each finding's first frame, joint, value, limit, unit and peak. Stage order takes priority over clock order. Checks cover loose walking wrists (45° sweep or 65° offset), borrowed arm turns (20° from donor), knees behind the hip-to-ankle line on the straight stroll, fitted wrists (20° from rest), gait changes lasting at most 1/30 second under unchanged input, penetration over 1.5 cm and stops where neither shoe stays within 5 cm. Doctor also flags both shoes over 5 cm high for 100 ms outside a run, and loaded tread moving over 5 cm and 60% of body travel in 1/15 second. For a low shuffle the same bounds apply to lateral travel over 100 ms. Treat a moving support as a hypothesis, especially on a pivot or with batched physics replies. A quiet result covers only the sampled movements and checks. Ground fitting occurs both before and after inertialization. A contact finding alone cannot prove which pass caused it. To correlate a Just Add Z check, include e.g. `"motion_check":{"pack":"style-c","take":"Walk","verdict":"clean"}` with the run. Optional `problems`, `notes`, `look_at` and `picture` travel with the matching findings. Inspect the original picture separately.
- **Compare** accepts saved `baseline` and `candidate` IDs for the same scenario and seed. Record A before changing the checkout, then record B. Each run saves the mesh and final joint matrices under `~/.cache/voxelwright/motion-lab`. Keep the directory while comparing. The PNG path is in `png`. Five columns follow the baseline root at common sample times. If the faster clock alone sampled the target, an extra column shows that pose and marks the missing sample. The camera and scale are shared by both rows. By default the strip targets the first candidate finding, then the baseline finding, then the midpoint. Set `time` in seconds, `yaw` in degrees from front, or `focus` to `body`, `arms` or `feet`. The floor line and dots show the lowest point of each shoe. Red means deeper than the tread allowance. The labels give signed heights. Slip labels mark the first detection. The wall example selects 1.2 seconds to inspect the slide. Omit the time to inspect the first symptom, which can occur during push-off. The CPU render omits normal maps and city lighting.
- **Play** takes the same two IDs and writes one HTML file (path in `html`) that needs no server, network or GPU. It shows each run from the front, three-quarter and side (0°, 45° and 90° from where the run starts, fixed in the world) at 1× or ¼×. It opens at the candidate's earliest finding, else the baseline's, else the start. Space plays and pauses, the arrows step one tick of the faster clock, 1 and 4 set the speed, F goes to the first finding and M marks the moment shown. Mark what looks wrong even when Doctor is quiet: each mark keeps a note in that browser and has the one command that opens the moment again from the saved runs. Paused at a time that only one run sampled, the other side says it has no sample. While playing, a separate label gives the timestamp of a held picture. Use the saved IDs with `motion_play` to reopen exact poses. The fresh-run commands use the current checkout and omit injected changes. Both cameras follow the baseline's root, in a straight line between its samples, so a shifted body stays shifted. The marks on the road stand still in the world, 10 cm apart, so a planted shoe that moves along them is sliding. The file draws the whole run up to about 360 poses of both runs together, else that much around the opening moment. `seconds` changes how much, `time` where it opens and `focus` the camera. A reversal at 30 and 60 Hz takes about 12 seconds. The display may skip samples of a 120 Hz run at 1×, so step through a short fault. Keep the page local, like the runs.
- **Turn diagnosis** compares a reversal with the same stick direction written a full turn away (−180° for 180°). Run `node kits/test/motion/turn-diagnosis.ts '{"rig":"player-one","fps":60}'` and use the printed `play` command to watch both. Omit `fps` for all three rates. `rig`, `donor` and `seed` work as in Replay. Supply `segments` as `[seconds, strength, yaw]` rows to try another moment or angle. Each reading shows the turn frame, take, take time, lower shoe, toe reach, pivot choice and `furtherDegrees` (extra rotation relative to the other way).
  - `rounding chose the way` requires opposite pivots and opposite turns. `opposite facing` means the turns differ without evidence of opposite pivots. `facing jumped` identifies which recording exceeded locomotion's 14 rad/s bound. The supporting foot can legitimately favour a longer turn. Watch at full speed before judging how it looks.
  - The command measures the pack fallback. At 60 Hz the two inputs diverged on frame 102 of the player's Run take. The separate `motion-lab` test also loads `player.mot` and compares each frame's joint palette across the same input pair at 30, 60 and 120 Hz. The fitted player uses a different controller path.

Run `node kits/test/motion-lab.mjs` for the four injected defects, the turn diagnosis with its controls, control runs, cast sweep, playback, malformed runs and MCP round trip. The bridge accepts one Motion Lab job at a time. Run cast batches sequentially.
