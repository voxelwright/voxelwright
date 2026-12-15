---
name: game-ux
description: The player's UI and UX in Voxelwright beyond where controls sit over play - the first minutes, keyboard, touch and gamepad and switching between them, bindings, remapping and input glyphs, menus and focus, feedback, errors and recovery, waiting, legibility over a moving 3D picture, text size, contrast, colour vision, motion comfort, captions, and creation by talking as the player meets it - with the bug chains each rule prevents and a review rubric. Load before changing or reviewing anything the player sees or touches in engine/page (menus, panels, dialogs, prompts, the Make bar, the phone, the radio, the map, loading and failure cards, input.ts, gamepad.ts, keys.ts) or the kit's controls as players meet them.
---

# Game UX and UI

Version 1, 2026-12-01 (#359, part of #304). A discipline skill: the judgment behind the player's experience,
not a style guide. Every number below comes from a page that was opened and is listed in
[sources.md](sources.md). Lines marked *(recall)* are book knowledge not re-read: direction, never a constant.

**Neighbours, so nothing is said twice.**

| Question | Owner |
|---|---|
| Where a control sits over play, the body box, the wheel, thumb keys, 44 px, safe areas | `game-hud` (rules cited here as HUD 1–24) |
| How the kit's keys are built, lit, pressed and sound | [engine/kit/SPEC.md](../../../engine/kit/SPEC.md), `DESIGN.md` |
| Screenshot, score, fix, re-score | `ui-craft` |
| The website | `site-craft` |
| What the game is, its verbs and loops, what a Make can do | the game-design lane (#304) |
| Sculpting and gadget tools | `sdf-sculpting` |
| Frame time, memory, GPU loss causes | `performance`, `raw-webgpu`, `webkit-footprint` |
| Finding a fault, device loss and recovery as engineering, the recorder | `debugging` |
| Error messages and APIs for developers and creators | `developer-experience` |

Depth lives in `references/`. Read only the file the task needs:

- [references/facts.md](references/facts.md): what the engine does today, with symbols. **Read first.**
- [references/input.md](references/input.md): devices, bindings, glyphs, pointer lock, gamepad, remapping.
- [references/access.md](references/access.md): text, contrast, colour, motion, flashes, captions, presets.
- [references/feedback.md](references/feedback.md): response time, errors, recovery, first minutes, making by talking.

## Not a rulebook

The guidelines here were written for consoles, PCs and websites. Voxelwright is a browser game on WebGPU, on
desks and phones, with three input families live at once, a world that people change by talking, and a code base
written mostly by agents. Each rule says when it does not apply. Challenge a rule with a measurement or a
playtest, not a preference; the arithmetic (contrast ratios, f32 precision, the 0.1/1/10 s limits as stated by
their source) is not up for challenge.

## Voxelwright's facts (short form; details and symbols in references/facts.md)

- **Units the UI meets.** Layout is CSS px; canvases cap device pixel ratio (`main.ts` at 2). The kit's grain is
  `--vx` (4 px default, 2 px slim HUD keys, 3 px Settings). The world is cells: 1 cell = 10 cm, so a speed of
  `v` cells/s is `v * 0.36` km/h (`living.ts`, `updateDriveHud`); San Francisco sits near x 516,000 and
  z 664,000 cells.
- **Devices.** Keyboard and mouse with pointer lock, touch, and the W3C standard gamepad (`gamepad.ts`), all
  live together: `input.ts` ORs keys with pad buttons and merges stick sources. Layout density follows
  `@media (pointer: coarse)`. Prompts follow the device used last (`input.device`, `<html data-input>`: keys,
  mouse, touch or pad), so a pad sees D-pad ↓, A, LB and D-pad ←, and keys it has no button for are not named.
  A pad steers menus (`input.ts` `nav`): the d-pad moves focus, A presses, B backs out, and Menu opens Settings
  or takes up a question that came by itself. No remapping (#440, #459, #469).
- **Bindings.** Play keys use `KeyboardEvent.code`; dialogs and text use `.key`. `keys.ts` owns letter-key
  ownership (`OWN`, `YIELDED`, `FREE`) and `test/keys.mjs` enforces it; non-letter keys and pad buttons are
  hard-coded across about ten modules.
- **Menus.** The wheel (`radial.ts`) and native `<dialog>`s are keyboard-complete; Enter and Space on a focused
  control press it and go no further, and no `always` key runs inside an open dialog (#433). Settings
  (`#realm-sky`), the phone, the map, feedback, Workshop and the Make bar each manage focus differently, and
  several do not move focus in or give it back.
- **Feedback and failure.** Loading tracks seven weighted stages through map or street handoff. The progress bar names current work and shows an ETA when measurable. Only local builds offer Skip during shader warmup (#1799). `failCard` speaks plainly
  for no WebGPU, a failed load and a lost GPU; a lost GPU shows its card as a modal dialog over everything, with
  the pointer released (#463). A Make shows world-anchored progress cues and says `Not made: <why>`; a
  bring-your-own-AI Make can be stopped, and a helper Make can be stopped too (#441); undo is a typed word only.
- **Comfort.** `prefers-reduced-motion` is honoured widely (camera shake, FOV kick, blur, rumble, dives), but
  there is no in-game switch for any of it, no text size, no colour-vision option and no captions.
- **Checks that exist.** `test/sf-hud.mjs` (three sizes with real safe insets: body box, overlaps, 4.5:1 quiet
  keys), `test/drive-touch.mjs` (four screens, every scheme), `test/keys.mjs`, the kit's `engine/kit/tools/feel.mjs` and
  `engine/kit/tools/select.mjs`, and the flight recorder's `hud_overlap` / `hud_safe_area` anomalies (`recorder.ts`).

## Rules

Each rule: why, the chain it prevents, how to spot the root mistake, and when it does not apply.

### Input and devices (depth: references/input.md)

1. **One table of actions, many bindings.** Code asks "is *jump* held", never "is `Space` or pad 0 held". Steam
   Input requires "in-game actions … instead of keys or buttons". *Chain:* scattered key checks → remapping
   impossible → prompts that name the wrong key after any change (XAG 107: a remap must show "across any hints,
   tips, tutorials") → a key two modes both claim. *Spot:* a literal `'Key…'` or pad index outside the binding
   table; a prompt string with a key name typed into it (the `[B] Fly` cue names a keyboard key that pad B does something else with).
   *Not for us when:* a code path is a debug shortcut that no player is told about.
2. **Positions by `code`, words by `key`.** MDN: `code` "isn't altered by keyboard layout"; AZERTY's A arrives as
   `KeyQ`. Movement and slots bind by `code`; a prompt shows the label the player's layout prints, and text
   fields read `key`. *Chain:* `key` for WASD → French players walk with ZQSD dead; `code` in a text field →
   typed letters fire game actions. *Spot:* a `key ===` letter test in a play mode, or a prompt that prints
   `KeyW`. *Not for us when:* the input is a word the player types (`/bug`, a Make), which is `key`'s.
3. **The last device used decides the prompts, per moment, not per page.** Steam Input asks for
   "controller-specific glyphs" and "any mix of mouse, keyboard, or gamepad input simultaneously". *Chain:*
   pointer-media decided once → a tablet with a pad keeps thumb keys over the picture and says "Tap"; a laptop
   with a touch screen never shows touch help. *Spot:* `matchMedia('(pointer: coarse)')` deciding a prompt's
   words. *Not for us when:* deciding layout density, where the media query is the right signal.
4. **Every menu works with each device alone.** XAG 112: "fully navigable by keyboard and controller digital
   input alone". *Chain:* a pad player opens the map with View and cannot pan, pick or leave it without
   reaching for a mouse. *Spot:* a menu whose only exits are a pointer event and `Escape`; a pad that only sends synthetic key codes to
   play modes, never a click or a focus move (fixed for the first view and DOM menus in #440). *Not for us
   when:* owner-only tools (the Workshop) that no player reaches.
5. **Pointer lock is a gesture the browser can refuse.** MDN: re-requesting right after the user's Escape
   "will fail"; request lock before fullscreen; listen for `pointerlockerror`. *Chain:* an unhandled refusal →
   mouse look silently dead, and the player thinks the game froze. *Spot:* `requestPointerLock()` with no
   rejection or error path, or a re-lock on the same Escape. *Not for us when:* phones, which have no pointer lock and
   turn the head by touch.
6. **Remapping and assists are features, not polish.** GAG calls remapping "one of the best value
   accessibility features"; XAG 107 asks for single, non-simultaneous presses in menus. Hold-to-confirm needs a
   tap route (HUD 6; XAG 115 says not to require holds to confirm destructive actions). *Chain:* no remap → a
   player with one usable hand or a dead key cannot play at all. *Spot:* a timer threshold with no tap route; a
   binding that is not stored per player. *Not for us when:* rule 1's table does not exist yet: a remap screen
   over scattered checks shows bindings the code does not obey. Build the table first.

### Menus, focus and state

7. **Focus goes in, stays visible, and comes back.** On open, focus the first useful control; on close, return
   it to what opened it. WCAG 2.4.7 (visible), 2.4.11 (not obscured), 2.1.2 (no trap). The kit draws the ring
   round the whole solid (SPEC §10). *Chain:* focus left on the canvas → Space both presses a menu key and
   jumps; a re-render with `replaceChildren()` drops focus to `body` and the next key goes to the world.
   *Spot:* an overlay with `role="dialog"` that is a `div` with no `focus()` in its open path; a list rebuilt
   wholesale on each state tick; a global key handler that runs while a button has focus (fixed for `hud.ts`'s
   `always('Enter')` in #433). *Not for us when:* the pointer-locked picture, which
   owns the keys by design while nothing is open.
8. **Every overlay has one obvious way out on every device.** NN/g heuristic 3: "a clearly marked emergency
   exit". Escape, a back control, and the pad's B/Circle. *Chain:* a panel opened by mistake with no visible way
   back → on a pad nothing closes it → reload, losing what was made. *Spot:* a panel toggled only by its own chip.
   *Not for us when:* the first view's still picture, which is a place, not an overlay.
9. **Context changes only when the player started it, or the game says why.** XAG 114. *Chain:* a phone
   toast steals focus mid-drive → the next key press goes to the phone. *Spot:* `focus()`, `show()` or
   `showModal()` called from a timer, a network message or a world event rather than from the player's input.
   *Not for us when:* a failure that must interrupt (a lost GPU), as Apple's Feedback page says for data loss.
10. **State is never colour alone.** WCAG 1.4.1; GAG: red/green deficiency affects "around 8-10% of males". Pair
    hue with shape, position, fill, text or the kit's travel and lit fitting (SPEC §4: an unlit fitting shows
    where the light will come from). *Spot:* a class that only changes `background`/`color` to show on/off,
    danger, team, or unread. Today: RPM bands, boost against burn, DoorSmash's hazard cells and unread dot, the radio's live dot. *Chain:* a
    colour-blind player cannot tell a hot rev band or a hazard cell from a normal one, so the game seems to
    punish them at random. *Not for us when:* decoration and case lighting, which SPEC §4 keeps off state.
11. **Non-text parts need 3:1.** WCAG 1.4.11 and XAG 102 (also 3:1 for inactive text). Over the city, measure
    against the brightest and darkest backdrops the element meets, not one screenshot. *Chain:* a focus ring or a
    slider thumb that vanishes over sky → a keyboard player loses their place in the menu. *Spot:* a ring or
    outline colour with alpha below 1, or chosen against one background. *Not for us when:* parts that carry no
    state or action.

### Legibility over a moving picture (depth: references/access.md)

12. **Text sits on its own plate, never on the bare picture.** HUD 24 gives 18 px and 4.5:1; the picture moves,
    so the backdrop is the worst frame, not the average. *Chain:* text-shadow only → readable at dusk, lost on a
    white facade at noon or in fog. *Spot:* `text-shadow` as the only contrast device; a plate whose alpha was
    tuned on one screenshot. *Not for us when:* text that is part of the world (signs, boards), which the kit keeps
    as DOM text for readers (SPEC §10).
13. **Text scales to 200%, and nothing breaks.** WCAG 1.4.4; XAG 101 includes glyphs. A phone's text in px must
    grow with a setting, and layouts must survive it. *Chain:* px offsets computed from another element's
    assumed height (PR #351 moved `.drive-util` from `+72px` to `+88px` to clear `drive-hud`) → any text size
    change reopens the overlap. *Spot:* `top: calc(safe + Npx)` that encodes a sibling's height. *Not for us
    when:* the thumb keys, whose sizes are `game-hud`'s and checked by `drive-touch.mjs`.
14. **Do not block zoom, and keep inputs at 16 px or more.** The W3C ACT rule for WCAG 1.4.4 fails
    `user-scalable=no` and `maximum-scale` under 2; MDN notes iOS 10+ ignores both by default, so the setting
    mostly hurts browsers other than iOS Safari. iOS Safari zooms into an input of 15 px or less on focus
    (CSS-Tricks; no Apple source found). *Not for us when:* play itself, where pinch is a game gesture; then
    offer text size in Settings instead.

### Feedback, waiting and recovery (depth: references/feedback.md)

15. **Answer every action within 0.1 s, keep flow under 1 s, hold attention under 10 s.** NN/g's three limits.
    No spinner under 1 s; a looped indicator for 2–10 s; past 10 s, progress with a share done, and let the
    player do something else. *Spot:* a Make cue that says nothing new for tens of seconds; a press with no
    press state while the world catches up. *Chain:* no press state within 0.1 s → the player presses again →
    two submits, two Makes. *Not for us when:* the world's physical answer (how a car picks up speed), which is
    feel, not interface.
16. **A failure is said in words, says what to do, and keeps the player's work.** NN/g heuristic 9: "plain
    language (no error codes) … constructively suggest a solution"; WCAG 3.3.1. Match the interruption to the
    stakes (Apple HIG Feedback). *Chain:* a 7 s notice the player missed → they wait for something that will
    never come. *Spot:* a failure path that only sets a CSS class, or a timeout that hides the only record.
    *Not for us when:* a failure the game recovered from with nothing lost, which may stay a passive notice.
17. **A failed or interrupted action never becomes success, and is never replayed blindly** (AGENTS.md). The UI
    must show the true state after a worker restart, a dropped server or a lost GPU. *Chain:* an optimistic result
    kept after a refusal → the player builds on a thing the server never accepted → a later desync that looks like
    a different bug. *Spot:* an optimistic "made" that is not rolled back on a refusal; a cancel message written
    before the cancel is confirmed (page half fixed in #441: shows "Stopping…" until the outcome; `maker.mjs` `best`
    fallback tracked separately). *Not for
    us when:* local cosmetic effects that never touch shared state.
18. **Anything slow can be stopped; anything made can be undone, visibly.** HAX G8 "efficient dismissal", G9
    "efficient correction"; XAG 115 "review, confirm, and undo". *Chain:* no Stop → the player waits out a
    stuck helper; undo as a hidden typed word → players think a bad Make is permanent and stop experimenting
    (NN/g: getting out of trouble "encourages exploration"). *Spot:* an `AbortController` on one route of a
    feature and not its twin; a destructive key with no confirm or undo (Backspace reset confirmation added in #443).
    *Not for us when:* actions that end within a second, which need undo but not Stop.

### First minutes and load

19. **Teach by doing, one thing at a time, in a safe place.** Hodent: working memory "is very limited", "avoid
    punishing states during onboarding"; Apple: people learn by performing the task; XAG 109: a static
    controls screen "should not be considered a tutorial". Cues retire once used (HUD 8). *Spot:* two new
    controls introduced in the same breath; a cue counter that resets on every reload, so veterans are taught
    forever (today `play-hud.ts` `did` is in memory only). *Chain:* cues repeated on every visit → players learn
    to ignore cues → the one that matters is ignored too. *Not for us when:* pacing: no opened source gives
    timings; playtest them.
20. **Accessibility settings are reachable before the first thing that needs them.** XAG 112 suggests offering
    them on the first screen; GAG asks captions be settable "before the first relevant sound". In Voxelwright the
    gear is shown on the first view, which counts, if its sections hold those settings. *Chain:* the setting
    lives behind play → the player who needs less motion is sick before they find it. *Spot:* an option reachable
    only in play, or only as a URL parameter (`?fov=`). *Not for us when:* a setting that matters only while
    driving, which belongs on the driving controls sheet.
21. **Settings persist, and a broken store fails soft.** GAG: remember settings so setup "only has to be carried
    out once". Every `localStorage` access in a `try`, including the getter itself (today all but `stunts.ts`).
    *Chain:* the getter throws where storage is blocked → a module fails at start → the page does not open.
    *Spot:* `localStorage` named outside a `try`. *Not for us when:* drafts and other state meant to last only
    this visit.

### Comfort and senses (depth: references/access.md)

22. **The OS preference is a default, not the only switch.** XAG 117: offer switches for shake, bob and blur,
    and adjustable field of view; GAG ties FOV to simulation sickness. Today reduced motion is all-or-nothing
    and FOV is a URL parameter. *Chain:* one switch for everything → a player turns off all motion to stop camera
    shake and loses the press motion that explains state. *Spot:* a camera effect gated only by
    `prefers-reduced-motion`. *Not for us when:* motion that carries information (a shake that says the car was
    hit) — turning it off needs a non-motion twin, not nothing.
23. **Flashes stay under three a second.** WCAG 2.3.1; XAG 118 counts a 10% luminance change over about 20% of
    the screen, and saturated red `R/(R+G+B) >= 0.8`. Explosions, lightning and exhaust flashes are in scope.
    *Chain:* a full-screen strobe above 3 Hz can bring on a seizure. *Spot:* a light whose intensity flips every
    frame or follows a fast sine or a per-frame random. *Not for us when:* small flashes under XAG 118's area —
    but measure the area, don't guess it.
24. **What sound tells, something else tells too.** XAG 103 and 104: speech gets captions with the speaker
    named; important sounds get a visual or haptic cue. *Not for us when:* music and ambience. Phones: iOS Safari
    has no `navigator.vibrate`, and iOS has no gamepad haptics (MDN compatibility data), so never rely on
    vibration alone. *Chain:* a horn or siren behind the player that only sounds → a deaf player is hit without
    warning. *Spot:* a sound trigger with no matching visual or haptic event.

### Creation by talking, as the player meets it

25. **Say what a Make can and cannot do, show it working, and make it safe to try.** HAX G1, G2, G10, G11; PAIR:
    AI "will probably give an incorrect or unexpected output", so "provide paths forward". Every Make has a
    visible stage, a Stop, an undo that is a control (not only a word), and a failure that names a next try.
    What a Make may do is the game-design lane's; how it feels to wait, fail and take back is this skill's.
    *Chain:* a failure shown only at the Make's place off-screen → the player waits for nothing (#386). *Spot:* a
    result path that writes only to the world-anchored cue. *Not for us when:* the owner's dev helper, which is not
    in the shipped realm.

## Review rubric

**This rubric is a floor, not the list of what to look for.** In #304's batch 1, reviewers handed a list found
less than reviewers who read the code freely (#304, the 2026-12-01 sports-module test). Read the change as a player on each device first, then check:

- [ ] Every new action goes through the binding table, binds by `code`, and its prompt reads the binding.
- [ ] The change works by keyboard alone, by touch alone and by gamepad alone, or says which is missing.
- [ ] Prompts follow the device last used; nothing names a key that does not do it.
- [ ] Every overlay: focus in, focus visible, focus back, Escape and a visible way out; no `replaceChildren()`
      that drops focus.
- [ ] No state shown by colour alone; text 4.5:1 and parts 3:1 against the worst backdrop they meet.
- [ ] No layout offset that encodes another element's height; text at 200% does not overlap.
- [ ] Waits: answer in 0.1 s, a stage past 1 s, progress past 10 s; long work can be stopped.
- [ ] Failure: plain words, a next step, true state after interruption, nothing replayed blindly.
- [ ] New motion, shake, FOV change or flash: honours reduced motion and has (or files) a switch; under 3 flashes/s.
- [ ] Sound that carries meaning has a visual twin; speech has captions.
- [ ] Persisted settings are wrapped and survive a throwing store.
- [ ] A new check fails on the old output when a fault the owner found is fixed (AGENTS.md, Quality).

## Refresh when

- the owner changes a direction in `game-hud` or `DESIGN.md`;
- gamepad navigation, remapping, text size or captions land (facts.md changes most);
- a real-device run contradicts a rule here.
