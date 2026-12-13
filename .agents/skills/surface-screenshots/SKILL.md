---
name: surface-screenshots
description: "Capture, compress, and package a fresh desktop + mobile screenshot pack across every Voxelwright Game and Studio surface (SF HUD, Phone apps, Settings tabs, World Map, Garage bay, Racing HUD, Landing page, in-game T3 Studio + Lab extensions, Asset Workbench, Hosted Car Podium, Audio Studio AW-02, and Car Factory). Load before capturing a multi-surface designer screenshot pack or updating surface screenshot automation."
---

# Surface screenshots & designer packs

Version 1, 2026-12-10 (#1312). Captures a complete, visually verified pack of desktop (`1280x720`), mobile portrait (`390x844` @3x with iPhone safe areas `{top: 59, bottom: 34, left: 0, right: 0}`), and mobile landscape (`844x390` @3x `{top: 0, bottom: 21, left: 59, right: 59}`) surfaces across Voxelwright Game and Studio, plus a filterable HTML contact sheet and a `<50 MB` WebP zip archive.

## Quick start (one-command pack)

```sh
# 1. Prepare workspace & static bundles outside git (keeps the worktree clean)
node scripts/worktree-link.mjs
npm --prefix engine run core
node engine/sf/build.mjs --fast --no-bundle --out /tmp/sf-qa-cur
node engine/player/build.mjs --out /tmp/vw-player-qa
# Optional for Hosted Car Podium (uses local baked hero cars if present):
node engine/podium/build.mjs \
  --car ~/.village/engine/workbench/assets/suv.json \
  --car ~/.village/engine/workbench/assets/furia.json \
  --car ~/.village/engine/workbench/assets/adler.json \
  --out /tmp/vw-podium-qa

# 2. Run the unified capture + WebP Q92 compressor + HTML gallery + zip builder
node .agents/skills/surface-screenshots/scripts/capture-pack.mjs \
  --out /tmp/vw-surface-pack \
  --sf-dist /tmp/sf-qa-cur \
  --podium-dist /tmp/vw-podium-qa \
  --player-dist /tmp/vw-player-qa
```

- Pass `--only game` or `--only studio`, or `--viewports desktop` (comma-separated from `desktop,mobile-portrait,mobile-landscape`), to refresh a subset quickly.
- Pass `--no-zip` to retain WebP Q92 conversion and the WebP HTML gallery while skipping `.zip` creation; pass `--no-compress` to keep only raw lossless PNGs (`~105 MB` across ~126–129 shots) and skip both conversion and archiving. With default compression (requires `magick`, `python3` with stdlib `zipfile`, and `unzip` for `-tq` integrity checks), a fresh **126-shot** pack (`76` Game + `50` Studio when all optional inputs exist) samples around **~17 MB** (`WebP quality 92`, full native resolution), verified against a `50 MiB` archive cap.

## Viewport matrix

| Profile | CSS viewport | `deviceScaleFactor` | Safe-area insets (`top/bottom/left/right`) | Coverage |
|---|---|---:|---|---|
| `desktop` | `1280x720` | `1` | `0/0/0/0` | All Game + Studio + Creator tools |
| `mobile-portrait` | `390x844` | `3` (`1170x2532` PNG) | `59/34/0/0` | All Game + Studio + Creator tools |
| `mobile-landscape` | `844x390` | `3` (`2532x1170` PNG) | `0/21/59/59` | First view, HUD foot/radial/driving/wheel/phone dock, Workbench, Podium |

Use Chrome DevTools Protocol `Emulation.setSafeAreaInsetsOverride` on touch contexts so `env(safe-area-inset-*)` matches iPhone notch/home-indicator insets (`engine/test/sf-hud.mjs`).

## Hard-won traps (why single-pass scripts fail without them)

1. **Single-GPU lock (`quiet()`):** `engine/test/kit.mjs` serializes WebGPU usage across threads via `quiet()`. Never launch the Game and Studio browser captures in parallel on the same machine; run one process holding one `quiet()` lock.
2. **Desktop pointer-lock split (`engine/page/input.ts`):**
   - UI buttons (`#realm .fold`, Settings tabs, Make bar, Connect AI) do not receive synthetic clicks reliably if pointer lock is active or a canvas click arms/fires a weapon. Call `document.exitPointerLock?.()` and trigger DOM `.click()` inside `page.evaluate(...)`.
   - Conversely, `fighting.rightClick()` gates secondary weapon optics (such as AWP `2.2x` scope) on `document.pointerLockElement === canvas`. Equip AWP with `globalThis.engine.pickTool(4)`, click canvas center once to acquire pointer lock, confirm `locked`, then right-click (`{ button: 'right' }`) and wait for `document.documentElement.classList.contains('scoped')`.
   - On touch viewports, equip `pickTool(4)` and `touchscreen.tap` `#realm .act .aim`.
3. **Sticky Phone overlay:** Opening Phone apps (`doorsmash`, `garage`, `fixer`, `radio`) leaves the phone on screen across Settings, Connect AI, Flying, and Racing unless explicitly dismissed via `globalThis.engine.phone?.closePhone?.()`.
4. **`#first button` ambiguity:** Do not click `#first button` generically — the first button inside `#first` is the standalone Radio modal trigger (`24b-radio-modal`). To test the `#first` radio modal, click `[data-panel="radio-trigger"] button` or open it intentionally; do not confuse it with Explore entry (`engine.explore.go()`).
5. **`F9` dual-hotkey collision:** Pressing a synthetic `KeyboardEvent('F9')` triggers both T3 Studio Bug-in-View and `race-tuner`. Click Studio's header `[data-panel="studio"] button[title*="Bug in View"]` instead.
6. **Mobile flight controls:** `KeyB` does not toggle flight on touch viewports. Tap `#realm .act .walks` (`Fly`) and dispatch a touch hold (`touchstart` -> sleep -> `touchend`) on `#realm .act .up`.
7. **Live Racing countdown (`35-racing-live-hud`):** Pressing Start Race (`dialog.race-menu button[data-vx-kind="main"]`) starts a multi-second countdown (`3, 2, 1`). Wait `~4.5 s` after `.racing` appears so the live `"GO!"` + position/speedometer HUD is captured.
8. **Garage Bay (`?delivery=1`):** Passing `?delivery=1` skips `#first` / `engine.explore`; wait on `engine.alive?.riding && engine.garages` instead of `engine.explore`. Then drive the Avenue Body Shop route (`games/voxels-world/test/garage.mjs` coordinates) and wait for `#garage-card[data-phase="paint"]:not([hidden])`.
9. **`Car Factory` port `0` logging trap:** `engine/factory/server.mjs` logs the passed `--port` string verbatim (`http://127.0.0.1:0` if passed `0`). Bind an ephemeral port in Node first (`net.createServer().listen(0)`), close it, and pass `--port <port>` explicitly alongside `--offline`.
10. **Hosted Car Podium closed drawer:** `engine/page/podium-ui.ts` starts with `#podium-panel` hidden (`19-car-podium-hero`). Click `#podium-gear` and wait for `#podium-panel:not([hidden])` before shooting `20-car-podium-panel`.
11. **Privacy in Studio captures:** Always pair `createStudioBridge` against a local synthetic mock T3 HTTP + WebSocket server (`projects`, `threads`, `prs`, `issues`, `scheduledTasks`, `preview`, `device`) so real local workspace threads and personal repository state never appear in screenshots.

## Compression & verification rules

- **Format choice for `<50 MiB` packs:** Prefer `magick <in.png> -strip -quality 92 -define webp:method=6 -define webp:use-sharp-yuv=1 <out.webp>` over 256-color quantized PNGs (`PNG8`). `use-sharp-yuv=1` keeps HUD borders and crisp pixel text legible without gradients banding in sky/bloom passes, shrinking `129` sampled full-resolution PNGs from `~105.9 MB` to `~17.1 MB` (`~16%`).
- **Verify every pass with eyes before handoff:** Never assume a filename matches what appeared on screen. Spot-check the rendered PNG/WebP files across every surface group (`09-awp-scope`, `28-hud-flying`, `34-garage-bay-respray`, `35-racing-live-hud`, Studio tabs, Workbench, Podium, Audio Studio, Car Factory), verify `unzip -tq <zip>`, and confirm `git status --short` is clean before finishing.
