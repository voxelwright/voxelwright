---
name: game-hud
description: "Controls over 3D play (tools, prompts, auto-hide, touch sticks, keeping character clear). Load before editing play-hud, realm-ui, or input."
---

# Game HUD

Scope: controls over 3D third-person play in a browser on desktop (keyboard, mouse, pointer lock, gamepad) and phone (touch, portrait and landscape). Menus, landing view, and hardware kit craft live in `DESIGN.md`, `engine/kit/SPEC.md`, and `game-ux/SKILL.md`.

## Current HUD contract (UI v1 machined smoked glass)

- **One glass family (`#1328`, `#2414`, `#2437`):** Every live HUD piece uses the kit's machined smoked-glass housing (`.vx-machined` with `data-vx-glass`, `engine/kit/css/hardware-v2.css` + `engine/page/hw-ui/`), rendered on WebGPU on `med`+ tiers with a zero-shift pure-CSS fallback on `min` or `prefers-reduced-transparency` (emulated phones detect as `min`; pass `?quality=med` to inspect GPU glass). All live HUD bezels inherit the 7 `Finish & Fittings` themes; internal OLED apertures stay dark smoked glass.
  - Practical traps: never add a per-pod `border-radius`, `clip-path`, or custom border (the pass reads `--_c` chamfer); put the piece's own class before `vx-machined sm` (`ph-health vx-machined sm`); set strip touch-key height via `--strip-key-h` (`44 px`); judge contrast from rendered pixels over the canvas (`engine/test/hud-glass.mjs`), not CSS alone.
- **Colour & opacity tiers:** **Golden Gate Vermilion `#FF4F24`** (`--vx-vermilion`) is the sole action/active/wanted/mission accent; mint-teal/ice-cyan is reserved for navigation and N₂O; Signal Emerald `#2EE578` for health and active radio power; Warm Bone `#F4F1EA` for readouts. Opacity tiers: **~72%** smoked polycarbonate for corner telemetry (`2:1` minimap, health/weapon/wanted strips, N₂O-crowned tachometer); **~84%** for momentary decks (`8-bay Radial Wheel`, `Quick Radio` deck with static etched `⏻ RADIO` emerald LED); **~55%** frosted smoked glass with zero opaque backing plate for octagonal mobile touch lenses.
- **Layout & scaling:** Desktop HUD lays out for a 730 px height scaled via `--hud-scale` (`engine/page/hud-shell.ts`, `engine/test/hud-scale.mjs`), snug at `--vx-hud-edge` (`9 px` layout, never inside `env(safe-area-inset-*)`). Optional 16:9 ultrawide inset (`--hud-inset`) applies as per-piece margin so world markers and crosshair stay anchored. Narrow desktop windows with a fine pointer shrink the `2:1` minimap proportionally (`140×70` at 390 px wide) while keeping bottom-left minimap and bottom-right tachometer (`engine/test/intro-hud.mjs`).
- **Contextual visibility:** Peaceful on-foot shows only the uniform-border `2:1` minimap (street/cross-street header inside the top frame, never building numbers; `< 500 ft` GPS turn prompt while driving; no `M` keycap). Health (`+` + 10 recessed LED segments, matching weapon-strip height) shows **only when damaged within `10 s` OR `< 50%`** (`createHealthVisibility`). Wanted stars show only while wanted; weapon pod shows only while armed (no `[TAB]`/`ACC` labels). Driving keeps desktop top corners clear (>95% open world), shows the bottom-right N₂O-crowned tachometer (`vw.speedUnit` `mph` default, `vw.showSpeedo`), and docks the mobile tachometer top-center-left beside the minimap. Missions, dispatch, and quiet stunts share the top-centre `slot:event` banner (`eventBannerView`, `.vx-event-banner`). No Back or Servers key floats over play (both live in Settings under **Experimental settings**).
- **8-bay Radial Wheel (`#2407`, `#2414`):** `engine/page/radial.ts` + `engine/page/weapon-roster.ts` + `engine/page/hw-ui/wgsl/wheel.ts` + shared geometry in `engine/page/hw-ui/wheel-shape.ts` (any visual change must be verified in both GPU and CSS paths, guarded by `engine/test/weapon-wheel.mjs` and `engine/test/wheel-glass.mjs`). **One weapon per bay**, numbered `1`–`8`: Page 1 holds the finished arsenal in fixed slots; experimental items live on Page 2 only when Experimental settings is enabled. The hub names what turns the page (`pageKeys`: the `wand` and `interact` binds, or a pad's D-pad; none by touch or with one page). Open with `Tab` (hold `180 ms`, point, release; tap `Tab` quick-swaps), gamepad `LB`, or touch tool key (flick picks by direction — place frequent bays on the up-left arc, short names at 3/9 o'clock). While open, the background blurs and **single-player simulation slows to `0.15×`** (never slows multiplayer; every exit — close, `Esc`, blur, pause, death — restores `1×`). Realms wheel is `Shift+Tab`.
- **Emote wheel (`engine/page/play-hud/emote-wheel.ts`):** Reuses `radial.ts`; held on `J` on desktop, or a `44×44` top-row touch lens left of Radio shown only while standing/free (closes on movement, knockdown, or death; mutually exclusive with weapon wheel).
- **Mobile touch layout (`#1333`, `#140`):**
  - **On foot:** `Make`, `Car`, and `Fly` are permanently removed from the mobile on-foot HUD. Keep bottom-left completely open for the floating hollow movement thumbstick. Vehicle entry and world interactions share one conditional right-arc octagonal lens (steering wheel once the player stops within 2 m of a vehicle that is not behind them, hand near interactables, hidden at rest; `engine/page/hud-enter.ts`, `engine/test/hud-thumb-keys.mjs`). When a weapon is equipped, `Shoot` (`58–60 px`), `Reload` (`44 px`), and `Aim/ADS` (`46 px`) take the right thumb arc.
  - **Touch lenses:** Every touch key is a full rectangular hit box (`>= 44×44 px`) containing a `.hud-lens` octagonal child (`clip-path` + backdrop blur + gradient hairline). Never put `clip-path` or `opacity < 1` on the key or its ancestors (cuts off backdrop blur or trims corner hits); default `--lens-c`/`--lens-accent` inside `:where()`.
  - **Touch driving (`engine/page/drive-touch.ts`, `engine/test/drive-touch.mjs`):** One steering mode and one throttle mode at a time, configured in Settings → `Controls…`: Arrows (default) / Wheel (`150 px` rotary wheel) / Slide / Tilt, Gas Pedals (default) / Auto, Right/Left hand, size, opacity, sensitivity, tilt center. Boost never shares a thumb with Gas; clusters stay `>= 24 px` apart and `>= 44 px` per key; sliding across a cluster switches held key; all keys release on cancel/blur/hidden/modal.
  - **Top-right utility rail (`.drive-util`, `engine/test/mobile-hud-craft.mjs`):** `44×44` icon-only octagonal lenses: `Horn`, `Radio` (animated waveform `|||`; tap toggles power, hold drops Quick Radio deck — mirroring desktop `Q`/`N` and gamepad D-pad Left), `Cam`, `Exit`, `Phone`, `Settings` (1 row of 6 in landscape; 2 rows beside tachometer in portrait). `Repair` appears under the rail only when damaged. No `Seat` view unless `?seat=1` and never in portrait.
  - **Overlays, popups & Make bar:** Popups stay out of the middle half × middle third (`engine/test/hud-popups.mjs`; portrait stacks notices/stunts/toasts in one left column from `safe-top + 134px`). YouTube mini-player (`[data-panel="radio-yt"]`) docks top-left. Opened Phone while driving (`computeMobileDriveDock`) clears thumb keys, top rail, car box, and `48 px` of road ahead. An opened Make bar always dismisses by touch (`×`, tapping canvas, or `Esc`).

## Rules

### Body & screen space

1. **Nothing covers the character's box in any state** (standing, falling, under canopy, or riding a vehicle — the open radial wheel is the sole exception). Project the body/vehicle in tight parts (`engine.playHud.body()`, `parts()`); `engine/test/sf-hud.mjs` fails any overlap with visible controls or kit solids.
2. **Corners and edges hold controls; the middle belongs to the world.** Bottom-centre is occupied by the third-person character; keep desktop on-foot >= 94% unobstructed and mobile >= 89% unobstructed (Apple HIG Game Controls).

### Choosing tools & weapons

3. **Eight bays fit the wheel.** Radial menus give fast directional selection with low error (Callahan et al. 1988). One weapon per bay keeps every finished weapon one tap/flick away (`engine/test/weapon-wheel.mjs`).
4. **Number keys stay.** `1`–`8` direct-select slots on desktop (Apple HIG: single-key commands and number keys for categories).
5. **Offer a non-aiming route.** XAG 107 requires directional input alternatives: `1`–`8`, arrow keys + `Enter`, direct click/tap on a bay, and `Esc` to cancel.
6. **Hold to open, plus a latched tap alternative.** Support hold-point-release (`Tab` 180 ms) alongside a latched open route (tool key click/tap, gamepad `LB`) to satisfy Game Accessibility Guidelines (avoid requiring sustained holds).
7. **Slow single-player time to `0.15×` while the wheel is open.** Never slow shared multiplayer sessions; restore `1×` on every exit path.

### Prompts & auto-hiding

8. **Show a control only while it can act** (Apple HIG). Hide on-foot controls while driving (`html.riding`); hide Repair when undamaged, Emote when moving, Health when full and unhit for 10 s, Weapon when holstered, Wanted when clear.
9. **Place contextual cues beside the actor** (XAG 101), on the side with more room, showing the matching input glyph (keyboard/pad/touch) without repeating the action name.
10. **Fold variants of one action into one key** (Apple HIG): e.g. the rising thumb key is Jump on ground, Chute in air, Up while riding/flying.
11. **Prefer world signals and optional minimal modes** (Game Accessibility Guidelines): keep speedo and HUD clutter toggleable in Settings rather than adding decorative telemetry.

### Touch & accessibility

12. **Float the movement stick where the left thumb lands** (Apple HIG), hidden at rest. Hide the stick well when it meets the body box, with a `16 px` clear hysteresis margin so it never flickers on idle bob.
13. **Frequent keys at the right thumb; secondary utilities at the top** (Apple HIG). Keep touch hit targets `>= 44×44 px` (Apple 44 pt / Android 48 dp, `>= 8 dp` apart), visual press glow visible past the covering finger, and clear of Home indicator / Dynamic Island (`viewport-fit=cover`, `env(safe-area-inset-*)`; in headless tests use one CDP session for `Emulation.setSafeAreaInsetsOverride`).
14. **Full keyboard, reduced motion, and contrast.** Give the wheel ARIA dialog semantics and focus order (XAG 107 / GAG). Honour `prefers-reduced-motion` by dropping travel animations while keeping positioning `translate`s intact. Enforce `>= 18 px` legible labels at 1080p desktop (XAG 101) and `>= 4.5:1` contrast measured directly against rendered canvas pixels (XAG 102, `engine/test/hud-glass.mjs`).

## Verification & refresh

- Checks: `engine/test/sf-hud.mjs`, `engine/test/hud-glass.mjs`, `engine/test/hud-scale.mjs`, `engine/test/hud-popups.mjs`, `engine/test/hud-thumb-keys.mjs`, `engine/test/mobile-hud-craft.mjs`, `engine/test/drive-touch.mjs`, `engine/test/weapon-wheel.mjs`, `engine/test/wheel-glass.mjs`, `games/voxels-world/test/ui-gates.mjs`, `engine/test/enter-vehicle.mjs`, `engine/test/intro-hud.mjs`.
- Refresh when HUD direction in `DESIGN.md` changes, a real iPhone test contradicts a touch rule, or kit geometry/glass bounds change.
