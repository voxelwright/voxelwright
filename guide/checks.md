---
title: Repository checks
description: Every check the root runner knows, whether CI runs it, and what it needs.
---

Use a name with `npm run check -- --only NAME`. The default CI run excludes local and skipped checks. A file prerequisite must exist even for a named run.

| Name | Default run | Required file |
| --- | --- | --- |
| `babble` | ci |  |
| `build-addroom` | local |  |
| `build-plan` | local |  |
| `docs` | ci |  |
| `docs-coverage` | ci |  |
| `docs-mentions` | ci |  |
| `docs-site` | ci |  |
| `engine-no-page` | ci |  |
| `entries` | local |  |
| `home-build` | ci |  |
| `home-typecheck` | ci |  |
| `host-approval` | ci |  |
| `host-daily-home` | local |  |
| `host-elder-home` | local |  |
| `host-file-lock` | ci |  |
| `host-physics-prompt` | ci |  |
| `host-plans` | ci |  |
| `host-promote` | local |  |
| `host-regressions` | skip |  |
| `host-reminders` | ci |  |
| `host-stop` | local |  |
| `host-typecheck` | ci |  |
| `host-village` | local |  |
| `host-villager` | ci |  |
| `invent` | local |  |
| `kernel` | local |  |
| `music` | local |  |
| `navigation` | local |  |
| `notebook` | local |  |
| `physics` | local |  |
| `physics-fire` | local |  |
| `physics-game` | local |  |
| `physics-touch` | local |  |
| `physics-toys` | local |  |
| `place` | local |  |
| `plan-history` | ci |  |
| `prop-sandbox` | local |  |
| `reminders` | local |  |
| `route-inside` | ci |  |
| `sketch` | local |  |
| `sound` | local |  |
| `sound-lab` | local | `home/.sound-lab/manifest.json` |
| `street-agent` | local |  |
| `street-block` | local |  |
| `street-cells` | local |  |
| `street-clear` | local |  |
| `street-door` | local |  |
| `street-look` | local |  |
| `street-make` | local |  |
| `street-problem` | local |  |
| `street-problems` | local |  |
| `street-touch` | local |  |
| `street-two` | local |  |
| `street-typecheck` | local |  |
| `tactile` | local |  |
| `talk-input` | local |  |
| `talk-notebook` | local |  |
| `talk-npc` | local |  |
| `theme-ask` | local |  |
| `themes` | skip |  |
| `villager` | local |  |
| `villager-gen` | local |  |
| `villager-motion` | local |  |
| `voxels` | ci |  |

## QA mega-sweep (`engine/qa-sweep.mjs`)

Run the native collect-all release QA sweep across desktop and mobile viewports:

```bash
cd engine && node qa-sweep.mjs \
  --target city \
  --viewports desktop,iphone-portrait,iphone-landscape \
  --out /tmp/qa-sweep \
  --soak-s 4
```

Options:
- `--target world|sf|city` (default `city`): dev city page, prebuilt SF realm, or assembled world build.
- `--dist <dir>`: optional prebuilt static folder for `sf` or `world` (e.g. `deploy/dist-world` or `engine/dist-sf`).
- `--viewports desktop,iphone-portrait,iphone-landscape` (default `desktop`): applies exact iPhone safe-area insets on phone profiles via CDP.
- `--out <dir>`: writes `qa-report.json`, `summary.md`, composite milestone & anomaly PNGs (`shots/`), and labeled 4-column contact sheets (`contact-sheet-<viewport>.png`).
- `--soak-s <seconds>`: reset & JS heap memory soak duration in scenario 10 (default `4`).

The sweep cooperates with `engine/test/kit.mjs` GPU turn arbitration (`turn()`, `quiet()`, `chrome()`, `serve()`, `realmShot()`, `timed()`) and executes all 10 scenarios without aborting early:
1. Cold boot / FTUE / Alpha notice & safe-area check
2. HUD & responsive controls audit
3. All 14 tools/weapons & AI wish placement
4. Destruction, Cleave, blasts & Time Stop
5. Vehicles, traffic & touch driving
6. Highways, viaducts & bridges
7. DoorSmash & 3D building interiors
8. Living city & pedestrians
9. Water & buoyancy
10. Night / Rain / GI lighting + Reset & memory soak check

Global invariants checked on every scenario: zero HTTP `>= 400` or failed network requests, zero `console.error` / `pageerror`, zero WebGPU faults or device loss, non-blank / non-frozen composite frames, and zero critical telemetry anomalies.

## Passive telemetry detectors (`engine/page/recorder.ts`, `engine/scan.mjs`)

`engine/page/recorder.ts` runs throttled always-on passive detectors and clusters them in `node engine/scan.mjs --since all`:
- Controllable vehicle filtering: `nearbyVehicles` only emits living bodies whose `controls` is in `['drive', 'ride', 'fly', 'hover']`, excluding handheld weapons/props.
- `console_error`: captures page `console.error` calls and WebGPU validation/device-lost messages.
- `hud_overlap` (0.5 Hz): detects overlapping visible HUD controls and center reticle collisions.
- `hud_safe_area` (0.5 Hz): detects HUD elements clipped outside the viewport or violating live `env(safe-area-inset-*)` margins.
- `pedestrian_glitch` (1 Hz): passively observes `engine.folk.from` for NaN, subsurface-sunk, teleporting, walking-in-place stuck, and persistently overlapping pedestrians.
- `input_lockup`: detects sustained movement input with zero pose change when active/unpaused, stationary stuck touch thumbs, and movement keys held while unfocused.
- `memory_pressure` (0.2 Hz + on world reset): tracks Chromium `performance.memory` for near-limit utilization, single-interval spikes, sustained monotonic growth, and leaks across world resets.
