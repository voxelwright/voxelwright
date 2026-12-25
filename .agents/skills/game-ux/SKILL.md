---
name: game-ux
description: "Player UI/UX: onboarding, keyboard/touch/gamepad switching, menus, contrast, and Make bar. Load before changing player-facing panels or inputs."
---

# Game UX and UI

Discipline skill for player experience across keyboard/mouse, touch, and gamepad: onboarding, menus, focus, accessibility, error recovery, and creation by talking.

Related skills own neighbouring scopes:
- Live play HUD overlays, radial wheel, touch sticks/lenses, safe areas -> `game-hud`
- Hardware craft, lighting, fittings, colour contract -> `DESIGN.md`, `engine/kit/SPEC.md`
- Game verbs, loops, Make-bar rules -> `game-design`
- Frame time, memory, GPU faults, diagnostics -> `performance`, `raw-webgpu`, `debugging`
- Developer/CLI ergonomics & check runners -> `developer-experience`

Depth and opened primary sources live in [sources.md](sources.md) and `references/` (read only what the task needs):
- [references/facts.md](references/facts.md): current engine facts and symbols. **Read first.**
- [references/input.md](references/input.md): devices, bindings, glyphs, pointer lock, gamepad, remapping.
- [references/access.md](references/access.md): text, contrast, colour, motion, flashes, captions, presets.
- [references/feedback.md](references/feedback.md): response latency, errors, recovery, onboarding, creation by talking.

## Ground truth

- **Devices & glyphs:** Keyboard + mouse (pointer lock), touch, and W3C standard gamepad (`engine/page/gamepad.ts`) are active simultaneously; `input.ts` merges inputs and sets `<html data-input>` (`keys`, `mouse`, `touch`, `pad`) from the last device used so prompts always match the active device. Layout density follows `@media (pointer: coarse)`. Gamepad navigates menus (`input.ts` `nav`: D-pad focus, A activate, B back, Menu opens Settings).
- **Bindings:** Play actions bind by physical `KeyboardEvent.code` (`engine/page/keys.ts` owns `OWN`/`YIELDED`/`FREE`, guarded by `engine/test/keys.mjs`); text inputs and dialogs read `.key`.
- **Menus & loading:** `radial.ts` and native `<dialog>`s are keyboard-complete (`Enter`/`Space` activate focused controls; global `always` hotkeys yield inside dialogs). Loading (`engine/page/loading.ts`) tracks weighted stages with measured `%`, live elapsed clock, ETA, and current task (Reload only on failure; local builds offer Skip during shader warmup, `#1799`). `failCard` handles unsupported WebGPU, load failures, and GPU loss (modal over everything, pointer released).
- **Make bar (`engine/page/ask.ts`, `maker.ts`):** Shows world-anchored progress cues, reports `Not made: <why>`, supports stopping in-flight Makes, and supports undo.
- **Comfort & checks:** `prefers-reduced-motion` is honoured across camera shake, FOV kick, blur, rumble, and dives. Automated guards: `engine/test/sf-hud.mjs`, `hud-glass.mjs`, `drive-touch.mjs`, `keys.mjs`, `engine/kit/tools/feel.mjs`, `select.mjs`, and `recorder.ts` (`hud_overlap`, `hud_safe_area`).

## Rules

### Input & devices

1. **One action table, many bindings.** Gameplay queries logical actions ("jump"), never scattered `'Key...'` or pad indices, so prompts stay truthful and remapping stays possible (Steam Input / XAG 107).
2. **Positional keys by `code`, text by `key`.** Bind WASD/slots by `KeyboardEvent.code` so AZERTY/Dvorak layouts work, show layout-appropriate glyph labels, and read `.key` inside text inputs.
3. **Last-used device drives prompts, per moment.** Never use `matchMedia('(pointer: coarse)')` to pick prompt labels (it fails tablets with controllers and touch laptops); use `input.device` for prompts and `pointer: coarse` strictly for layout density.
4. **Every player menu works with each device alone** (keyboard, touch, gamepad — XAG 112). Owner-only Studio tools are exempt.
5. **Handle pointer-lock refusal cleanly.** Request pointer lock before fullscreen, expect refusal immediately after `Esc`, and handle `pointerlockerror` / rejected promises so mouse look never silently dies (MDN).
6. **Offer tap alternatives to holds and persist remaps/assists.** Provide non-hold routes for destructive confirmations and menus (XAG 107 / XAG 115 / GAG).

### Menus, focus, and legibility

7. **Focus enters, stays visible, and returns on close.** Focus the first useful control on open, restore focus to the trigger on close, keep `:focus-visible` unobstructed (WCAG 2.4.7, 2.4.11, 2.1.2), and never call wholesale `replaceChildren()` on live ticks in ways that drop focus to `body`.
8. **Every overlay has an obvious exit on every device** (`Esc`, visible close/back control, gamepad B/Circle — NN/g).
9. **Never steal context/focus uninvited.** Only user input opens modals or moves focus, except critical data-loss/device-loss failures (XAG 114).
10. **Never convey state by colour alone.** Pair hue with shape, position, label, or physical fitting/travel (WCAG 1.4.1, GAG: 8–10% of males have red/green deficiency).
11. **Enforce contrast over the worst live frame.** Text `>= 4.5:1` (`>= 18 px` desktop 1080p), non-text UI components and focus rings `>= 3:1` (WCAG 1.4.3, 1.4.11; XAG 101, 102). Sit text on dark smoked plates, never bare `text-shadow` over sunlit streets.
12. **Support text scaling and mobile inputs cleanly.** Avoid brittle `calc(safe + Npx)` offsets encoding sibling heights that break at 200% text scale (WCAG 1.4.4). Keep input `font-size >= 16 px` to prevent iOS Safari focus zoom, and pin keyboard-open mobile sheets to `window.visualViewport`.

### Feedback, onboarding, comfort, and Make-by-talking

13. **Respect the 0.1 / 1 / 10 s latency tiers (NN/g).** Press state within `0.1 s`; stage label past `1 s` (no spinner under `1 s`); determinate progress + cancel past `10 s`.
14. **Plain-language errors that preserve user work and true state.** State what failed and what to do next in plain words (NN/g, WCAG 3.3.1), never mask failed/interrupted work as success, and roll back optimistic UI on rejection.
15. **Anything slow can stop; anything made can undo visibly** (HAX G8/G9, XAG 115). Pair every Make flow with visible progress, a Stop action, an explicit Undo control, and off-screen-safe failure reporting (never only a world-anchored cue).
16. **Teach by doing, one thing at a time, in a safe context** (Hodent, Apple HIG, XAG 109). Retire cues once performed and persist cue completion so veterans are not re-taught every visit.
17. **Make accessibility settings reachable early and persist soft.** Expose comfort settings from the first screen (Settings gear, XAG 112 / GAG) and wrap every `localStorage` read/write in `try/catch` so blocked storage never breaks boot.
18. **Comfort, photosensitivity, and multi-sensory redundancy.** Treat `prefers-reduced-motion` as a default alongside granular toggles (shake, bob, blur, FOV — XAG 117), keep full-screen/large flashes `< 3/s` and avoid saturated red strobes (WCAG 2.3.1, XAG 118), and pair meaningful sounds with visual cues plus speaker-labelled captions (XAG 103/104 — iOS Safari lacks `navigator.vibrate` and gamepad haptics).

## Review checklist

Test the change as a player on desktop, touch, and gamepad first, then verify:
- [ ] Actions go through the binding table (`code` for play), and prompts follow the last-used device.
- [ ] Every overlay manages focus in/visible/return, exits cleanly on all devices, and survives live updates without losing focus.
- [ ] Zero colour-only state; `>= 4.5:1` text and `>= 3:1` UI contrast over bright/dark live frames; no sibling-height pixel hacks.
- [ ] Latency feedback (`0.1 / 1 / 10 s`), Stop + Undo on Make/slow flows, plain errors, and true state after failure/interruption.
- [ ] Reduced motion, `< 3/s` flash ceiling, visual twins for meaningful audio, `try`-wrapped storage, and a regression test that fails before the fix.
