---
name: game-studio
description: How Voxelwright agents and developers use the native in-game T3 Studio IDE and `voxelwright-game` Game-Use MCP server (#98) during local development to inspect, drive, reproduce, and verify the WebGPU engine. Load before opening ad-hoc browser scripts for engine QA, adding a StudioExtension, or debugging local gameplay/rendering bugs.
---

# Voxelwright Studio & Game-Use MCP

Every Voxelwright checkout registers the **`voxelwright-game`** (`node engine/studio/mcp.mjs`) and **`voxelwright-audio`** (`node engine/sound/workbench/mcp.mjs`) MCP servers across Claude Code (`.mcp.json` + `.claude/settings.json`), Antigravity's standalone app (`.agents/plugins/voxelwright-game/mcp_config.json` and `.agents/plugins/voxelwright-audio/mcp_config.json`), and Codex (`.codex/config.toml`). Claude Code and Codex also get **`voxelwright-factory`** (`node engine/factory/mcp.mjs`), the Car Factory's `factory_*` tools for adding cars ([engine/factory/README.md](../../../engine/factory/README.md)). The stdio servers have zero startup npm dependencies and `voxelwright-game` resolves Playwright from the main checkout in bare git worktrees.

Under T3 Code's Antigravity ACP harness (`agy acp --gemini-dir ~/.t3/userdata/providers/antigravity/<hash> --app-data-dir antigravity-acp`), `.agents/plugins/*/mcp_config.json` is never loaded; instead, T3's Antigravity sessions read `<gemini-dir>/config/mcp_config.json`, which is per machine and outside the repository. Dedicated Voxelwright hosts (knz-omarchy, the ROG Ally) register both servers there once in the plain form with `node scripts/antigravity-mcp.mjs`, and a machine that also holds other projects uses `node scripts/antigravity-mcp.mjs --guarded` so the servers only exec inside a Voxelwright checkout (verify either form with `--check`). Both forms use relative paths so each session starts its own worktree's server; Neon reaches the tools lazily through `call_mcp_tool`, and a session started before the file was written does not have them.

## When to use `voxelwright-game` MCP

Prefer `voxelwright-game` MCP tools over hand-rolled Playwright scripts whenever you need to inspect a camera view, verify a visual or gameplay fix, inspect raymarch heatmaps / voxel picks, read the 30 s flight recorder, or drive a live or headless game session:

1. **Check active sessions first**: call `game_session_list`.
   - If a live developer tab is connected, read-only tools (`game_status`, `game_snapshot`, `game_frame`, `game_pick`, `game_perf`, `game_flight_recorder`, `game_assert`) work immediately without interrupting play. Note: `game_assert` with `noPageErrors`, `noConsoleErrors`, or `noHttpErrors` returns `passed: false` with `unsupported` on a live tab (only headless sessions capture browser-level error streams — spawn a headless session to assert those).
   - Mutating tools (`game_camera`, `game_act`, `game_world`, `game_debug`, `game_eval`, and `game_worktree_verify` when hot-swapping the core wasm binary) require `act` access — if a human is controlling the live tab, they return a control error instead of acting under the player. Ask the human to click **Let Agent Drive**, or spawn an isolated headless Chrome session with `game_session_spawn`.
2. **Spawn a headless WebGPU Chrome session**: call `game_session_spawn` (pass `realm: "workbench"` for the bare Asset Workbench stage without traffic/HUD, `worktreePath`, `at`, `look`, `hour`, `weather`, or `url`). When `worktreePath` and `url` are omitted over stdio MCP, `game_session_spawn` defaults `worktreePath` to the MCP server's own checkout and reports `servedFrom`. If you pass `realm: "sf"` from a worktree that has no `engine/dist-sf`, `game_session_spawn` throws instead of silently serving main's `dist-sf` — run `node engine/sf/build.mjs` (or `node engine/sf/build.mjs --fast --out /tmp/sf-qa`) first, or pass `url` explicitly. If no Studio Bridge is running locally, `mcp.mjs` boots an embedded Bridge and private `serve.mjs` automatically and acquires a GPU turn from `engine/test/kit.mjs`. Headless Chrome launches through `launchChrome` in `engine/test/kit.mjs`, which automatically gives Chrome a short private `TMPDIR` (removed on browser close) when the harness `TMPDIR` exceeds 60 bytes, so `TMPDIR=/tmp` workarounds are not needed for `game_session_spawn` or `kit.mjs`-backed checks.
3. **Inspect & verify**:
   - `game_snapshot(includeImage: true, save: true)` captures a full-size PNG and structured state (pose, crosshair 3D pick, nearby vehicles, HUD controls, anomalies, GPU faults). Open saved PNGs at full size before reporting.
   - `game_frame(mode: "color" | "heat" | "farIds" | "beauty" | "role" | "material" | "atlas" | "normal" | "deform")` captures normal color, raymarch step heatmap, far-model building/face IDs, or false-color fine-piece debug shader modes.
   - `game_pick(u, v)` ray-picks 10 cm world cells, material, colour, street/tile geo metadata, far building ID, and (on workbench assets) `assetPick` with fine-voxel coordinates, smooth normal, detail atlas texel, and bake provenance (`rawRgb`, `metal`, `rough`, `classified`, `rule`, `neighbors3x3`).
   - `game_ext_workbench_*` (`load`, `env`, `mask_patch`, `debug_view`, `camera`, `lighting`, `action`, `pick`, `status`) drives the generalized Asset Workbench (`engine/page/workbench.ts`, `engine/page/workbench-lights.ts`, `engine/page/tube-lights.ts`) on the default pure **Studio Podium** (`engine/core/src/podium.rs`, `env=podium|city`) with analytical LED light-tube rigs (`nfs-white`, `nfs-neon`, `nfs-cyber`, `zebra-tunnel`, `sunlight`, `golden-hour`, `overcast`, `street-night`) across generic `'piece'` assets and `'vehicle'` specializations (`engine/page/workbench-vehicle.ts`), backed by loopback `/workbench/*` routes and 5-view semantic part masks (`engine/sf/asset-masks.mjs`); HSK1 cars are built in Car Factory (`engine/factory/`). For batch/CLI asset iteration against one warm Chrome, use `node engine/sf/workbench.mjs serve|load|shot|light|env|pick|state|mask|batch|stop`.
   - `game_perf(benchmark: true)` measures paced GPU frame timings and per-pass WebGPU breakdown.
   - `game_flight_recorder()` reads the 30 s `engine.recorder` trace, events, edits, and passive anomalies.
   - `game_assert(noGpuFaults: true, noCriticalAnomalies: true, maxFrameMs: ...)` validates invariants.
   - `game_worktree_verify(worktreePath)` hot-swaps the built core WebAssembly binary via `engine.recore()` (using `act` access, waiting for workers to settle or revert, and reporting `coreReverted` / `moverRecored: false`) when only non-bodies `engine/core/` changed, reloads plugins when only `engine/plugins/` changed on the repo root, or rebuilds the core wasm binary (when any `engine/core/` file changed, including `bodies*`) and boots/reuses a worktree preview server.
4. **Idle sessions pause automatically, and always close when done**: a headless session with no tool call for 90 s (`VW_STUDIO_TURN_IDLE_MS`) pauses rendering (`engine.pause(true)`), drains in-flight GPU work, and gives its GPU turn back (falling back to closing the session if the page cannot be paused safely; a session with a recording running is not paused). The next tool call waits in line for a turn (after 9 min without one it fails and the session stays paused), resumes the page automatically, and includes `sessionResumed` (`pausedMs`, `turnWaitMs`, `message`) in the tool result (`game_session_list` reports `turnPaused: true` without waking it). Still call `game_session_close(sessionId)` when done so its browser and turn are released immediately.

## Local interactive development

```sh
npm run dev          # from repo root (runs engine/serve.mjs --studio on :5740 + Studio Bridge on :5764)
```

Opening `http://127.0.0.1:5740/city` loads the native in-game T3 Studio IDE automatically (no query/hash parameters needed) and auto-connects to your local T3 Code server (`127.0.0.1:3773`):

- `F2` / `Cmd+Shift+I`: toggle the Studio IDE drawer
- `F9`: Bug in View (annotate frame + 3D ray-pick -> fire isolated T3 worktree fix thread)
- `F10`: What Just Happened? (30 s flight recorder trace + rolling clip -> T3 fix thread)
- `Esc`: collapse Studio or immediately take human control back from a driving agent

## Extending Studio from engine plugins

Plugins (`engine/plugins/*/page.ts`) may call `engine.studio?.registerExtension({ id, panels, collectors, gameTools, actions })` to add IDE Lab panels, extra `F9`/`F10` context records, and live `game_ext_<ext>_<tool>` MCP tools.

## Boundaries

- Public static builds (`engine/sf/build.mjs`, `./world`, `voxels.world`) never bundle Studio (`!LOCAL` + computed dynamic import).
- Automated checks (`engine/test/all.mjs`, `npm run check`) run `serve.mjs` without `--studio`, so Studio DOM never interferes with HUD or gameplay tests.
