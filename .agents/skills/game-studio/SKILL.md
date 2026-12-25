---
name: game-studio
description: "In-game T3 Studio IDE and voxelwright-game MCP tools for local engine QA. Load before opening ad-hoc browser scripts or debugging rendering."
---

# Voxelwright Studio & Game-Use MCP

Every Voxelwright checkout registers the **`voxelwright-game`** (`node engine/studio/mcp.mjs`) and **`voxelwright-audio`** (`node engine/sound/workbench/mcp.mjs`) MCP servers across Claude Code (`.mcp.json` + `.claude/settings.json`), Antigravity's standalone app (`.agents/plugins/voxelwright-game/mcp_config.json`, `.agents/plugins/voxelwright-audio/mcp_config.json`), and Codex (`.codex/config.toml`). The stdio servers have zero startup npm dependencies, and `voxelwright-game` resolves Playwright from the main checkout in linked git worktrees.

Under T3 Code's Antigravity ACP harness (`agy acp --gemini-dir ~/.t3/userdata/providers/antigravity/<hash> --app-data-dir antigravity-acp`), `.agents/plugins/*/mcp_config.json` is not loaded; instead, sessions read `<gemini-dir>/config/mcp_config.json` (per machine, outside the repo). Register both servers once on `knz-omarchy` with `node scripts/antigravity-mcp.mjs` (or `--guarded` on machines shared with other projects; verify with `--check`). Both forms use relative paths so each session launches its own worktree's server.

## When to use `voxelwright-game` MCP

Prefer `voxelwright-game` MCP tools over hand-rolled Playwright scripts whenever you need to inspect a camera view, verify a visual or gameplay fix, inspect raymarch heatmaps / voxel picks, read the 30 s flight recorder, or drive a live or headless game session.

### 1. Check active sessions first

Call `game_session_list`:
- **Live developer tab:** read-only tools (`game_status`, `game_snapshot`, `game_frame`, `game_pick`, `game_perf`, `game_flight_recorder`, `game_assert`) work immediately without interrupting play. Note: `game_assert` flags `noPageErrors`, `noConsoleErrors`, and `noHttpErrors` return `passed: false` (`unsupported`) on a live tab — spawn a headless session to assert browser error streams.
- **Mutating tools** (`game_camera`, `game_act`, `game_world`, `game_debug`, `game_eval`, and `game_worktree_verify` when hot-swapping the core Wasm binary) require `act` access. If a human is driving the live tab, ask them to click **Let Agent Drive** or spawn an isolated headless Chrome session via `game_session_spawn`.

### 2. Spawn a headless WebGPU Chrome session

Call `game_session_spawn` (pass `realm: "workbench"` for the bare Asset Workbench without traffic/HUD, plus optional `worktreePath`, `at`, `look`, `hour`, `weather`, or `url`):
- Omitting `worktreePath` and `url` defaults `worktreePath` to the MCP server's own checkout and reports `servedFrom`.
- Passing `realm: "sf"` in a worktree without `engine/dist-sf` throws instead of silently serving main's build — link via `node scripts/worktree-link.mjs`, build with `node engine/sf/build.mjs` (or `--fast --out /tmp/sf-qa`), or pass `url` explicitly.
- If no Studio Bridge is running locally, `mcp.mjs` boots an embedded Bridge and private `serve.mjs`, acquires a GPU turn from `engine/test/kit.mjs`, and gives Chrome a short private `TMPDIR` automatically when the harness `TMPDIR` exceeds 60 bytes.

### 3. Inspect, drive, and verify

- `game_snapshot(includeImage: true, save: true)` — captures a full-size PNG and structured state (pose, crosshair 3D pick, nearby vehicles, HUD controls, anomalies, GPU faults). Always open saved PNGs at full size before reporting.
- `game_frame(mode: "color" | "heat" | "farIds" | "beauty" | "role" | "material" | "atlas" | "normal" | "deform")` — captures normal colour, raymarch step heatmap, far-model building/face IDs, or debug views.
- `game_pick(u, v)` — ray-picks 10 cm world cells, material, colour, street/tile geo metadata, far building ID, and (on workbench assets) `assetPick` surface/normal metadata.
- `game_ext_workbench_*` (`load`, `env`, `mask_patch`, `debug_view`, `camera`, `lighting`, `action`, `pick`, `status`) — drives the Asset Workbench (`engine/page/workbench.ts`, `workbench-lights.ts`, `tube-lights.ts`, `workbench-vehicle.ts`) on the default **Studio Podium** (`engine/core/src/podium.rs`, `env=podium|city`) with analytical LED light-tube presets (`nfs-white`, `nfs-neon`, `nfs-cyber`, `zebra-tunnel`, `sunlight`, `golden-hour`, `overcast`, `street-night`) and 5-view semantic part masks (`engine/sf/asset-masks.mjs`). Vehicles load as 5-tier Blender-sculpted `VLOD1` packages (`engine/factory/sculpt/`, `#2161`). For CLI batch iteration against one warm Chrome, use `node engine/sf/workbench.mjs serve|load|shot|light|env|pick|state|mask|batch|stop`.
- `game_perf(benchmark: true)` — measures paced GPU frame timings and per-pass WebGPU breakdown.
- `game_flight_recorder()` — reads the 30 s `engine.recorder` trace, events, edits, and passive anomalies.
- `game_assert(noGpuFaults: true, noCriticalAnomalies: true, maxFrameMs: ...)` — validates invariants.
- `game_worktree_verify(worktreePath)` — hot-swaps the built core Wasm binary via `engine.recore()` when non-bodies `engine/core/` changed, reloads plugins on root-only `engine/plugins/` edits, or rebuilds the core Wasm binary and boots/reuses a worktree preview server.

### 4. Idle pause & cleanup

Headless sessions idle for 90 s (`VW_STUDIO_TURN_IDLE_MS`) automatically pause rendering (`engine.pause(true)`), drain GPU work, and yield their GPU turn (unless recording); the next tool call reacquires a turn and resumes automatically (`sessionResumed`). Always call `game_session_close(sessionId)` when done so the browser and GPU turn are released immediately.

## Local interactive development

```sh
npm run dev          # from repo root (runs engine/serve.mjs --studio on :5740 + Studio Bridge on :5764)
```

Opening `http://127.0.0.1:5740/city` loads the native in-game T3 Studio IDE automatically and connects to your local T3 Code server (`127.0.0.1:3773`):
- `F2` / `Cmd+Shift+I`: toggle the Studio IDE drawer
- `F9`: Bug in View (annotate frame + 3D ray-pick -> isolated T3 worktree fix thread)
- `F10`: What Just Happened? (30 s flight recorder trace + rolling clip -> T3 fix thread)
- `Esc`: collapse Studio or immediately take human control back from a driving agent

## Extending Studio & boundaries

- Plugins (`engine/plugins/*/page.ts`) may call `engine.studio?.registerExtension({ id, panels, collectors, gameTools, actions })` to add IDE Lab panels, `F9`/`F10` context records, and `game_ext_<ext>_<tool>` MCP tools.
- Public static builds (`engine/sf/build.mjs`, `./world`, `voxels.world`) never bundle Studio (`!LOCAL` + computed dynamic import).
- Automated checks (`engine/test/all.mjs`, `npm run check`) run `serve.mjs` without `--studio`, so Studio DOM never interferes with HUD or gameplay tests.
