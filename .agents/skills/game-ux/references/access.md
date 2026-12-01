# Access: text, contrast, colour, motion, flashes, captions

Depth for rules 10–14 and 20–24 of [SKILL.md](../SKILL.md). Sources in [sources.md](../sources.md). `game-hud`
already sets HUD text at 18 px and 4.5:1 (its rule 24), targets at 44 px (16), and less motion for cues (23).

## Numbers, with where they come from

| What | Number | Source |
|---|---|---|
| Text contrast | 4.5:1; large text 3:1 | WCAG 2.2 SC 1.4.3 |
| Parts and states (keys, rings, meters, icons) | 3:1 against adjacent colours | WCAG 1.4.11 |
| Inactive text | 3:1 | XAG 102 |
| Text resize | to 200% "without loss of content or functionality" | WCAG 1.4.4; XAG 101 includes glyphs |
| Text on PC | 18 px at 1080p (in `game-hud`) | XAG 101 |
| Text on a console | 26 px at 1080p, 52 px at 4K | XAG 101 |
| Text on mobile and streaming | 18 px at 100 DPI, 36 at 200, 72 at 400 | XAG 101 |
| 10-foot text | 28 px at 1080p, a minimum not a target | GAG (citing Amazon's TV guidance) |
| Captions | ≥ 46 px at 1080p, on a solid or semi-opaque plate, ≤ 40 characters a line, ≤ 2 lines | GAG |
| Pointer target, desktop | 24 × 24 CSS px, or 24 px spacing | WCAG 2.5.8 |
| Secondary touch controls | 28 × 28 pt | Apple HIG game controls |
| Flashes | no more than 3 in any second | WCAG 2.3.1 |
| What counts as a flash | 10% luminance change, about 20% of the screen; red when `R/(R+G+B) >= 0.8` | XAG 118 |
| Flashing sequences | longer than 5 s, or 3+/s over 25%+ of the screen, or patterns over 40% | GAG |
| Red/green colour deficiency | "around 8-10% of males" | GAG |
| Reading age below 11 | 14% of adults in the USA and UK | GAG |

The CSS px numbers mean CSS px. A phone at device pixel ratio 3 draws 18 CSS px as 54 device pixels; XAG's DPI
table is the same idea in physical units. Measure in CSS px in `sf-hud.mjs`-style checks.

## Legibility over a moving 3D picture

The HUD lies over a city that goes from fog to noon sun to night neon, and the camera moves. Contrast measured
on one screenshot is a sample of one.

- **A plate, not a shadow.** Text gets its own smoked plate (the kit's slim chalk, `#cues p` at 0.88 alpha with
  blur); a `text-shadow` alone (`#where > div` pairs one with a 0.48 plate) depends on the frame behind it.
- **Worst case, not average.** Check against a white facade and the night sky; `sf-hud.mjs` already checks the
  quiet thumb keys at 4.5:1 over pure white, which is the right shape for more checks.
- **Respect what the OS says.** `prefers-reduced-transparency` (only `explore.ts`, which is not loaded, asks for
  it; no MDN page was opened for it this version), `prefers-contrast: more` and `forced-colors: active` (the kit returns its own outline in forced colours). MDN: `prefers-contrast`
  `custom` matches the palette of `forced-colors: active`.

**Chain.** Alpha tuned on a dusk capture → unreadable at noon on a white wall → the owner reports it → someone
raises alpha for that frame → the plate is a dark slab at night. The root is checking one backdrop.

## Text size

Neither `engine/page` nor the kit has a text-size setting; only the driving keys have a size (Small 0.85,
Medium 1, Large 1.2). A text-size setting is cheap only if layout is not built from fixed px offsets between
siblings. PR #351 is the example: the portrait `.drive-util` row moved from `safe-top + 72px` to `+ 88px`
because `drive-hud` was taller than the offset assumed. Prefer flow (a column, a grid, `gap`) or a measured
offset over a guessed one; then 200% is a test, not a redesign.

`user-scalable=no` in `index.html` blocks the browser's own zoom where it is honoured (the W3C ACT rule
"Meta viewport allows for zoom" fails it; MDN says iOS 10+ ignores it by default). Where pinch is a game
gesture, give text size in Settings instead; on any page that is not play, leave zoom alone. An input of 15 px
or less makes iOS Safari zoom on focus (CSS-Tricks, secondary; today: `delivery-ui.ts` chat at 11.5 px,
`feedback.ts` at 15 px).

## Colour

WCAG 1.4.1: colour "is not used as the only visual means". GAG: "use colour as a back-up for another means …
text or a symbol, pattern or shape". The kit already has the second channel built in: travel (a pressed key is
lower), the unlit fitting that shows where a light will be, and position. Use them. Game UI Database offers
protanopia, deuteranopia, tritanopia and greyscale viewers for comparing shipped games.

## Motion and comfort

- GAG lists "weapon bob/walk bob, motion blur, chromatic abberation, mouse smoothing, camera shakes or tilting,
  or changing where the character is looking without the player's input" as sickness triggers, and says FOV
  matters because players cannot always change viewing distance.
- XAG 117: avoid camera shake, bobbing, motion blur "or provide an option to turn off these behaviors";
  "provide adjustable field of view settings".
- Apple, Reduce Motion: reduce "automatic and repetitive animations, including zooming, scaling, and peripheral
  motion"; "tightening animation springs".
- WCAG 2.3.3 (AAA): motion from interaction can be disabled unless essential.

Voxelwright honours `prefers-reduced-motion` broadly (`drive-cam.ts` sets shake, FOV kick, roll and drift blur
to 0; `cockpit.ts`; rumble; map dives become fades). The gap is a switch in the game: people who get sick from
one camera's shake but want UI motion, or the reverse, have no choice, and FOV is only `?fov=`.

**When it does not apply.** SPEC §10 says springs still give press feedback under reduced motion because "that
explains a state". The live key does not do that today: `button.js` `bind` snaps the press (`press.snap`) when
`reducedMotion()` is set. Either the SPEC or the key is wrong; the principle (feedback that explains is not
decoration) stands.

## Sound, captions and haptics

- XAG 103: visual content critical to play is "expressed by using at least one other sensory method", and the
  reverse for sound.
- XAG 104: "identify the speaker", indicate direction when unclear, captions on by default or settable before
  play, scalable to 200%. Can I Play That?: subtitles on by default, because most players keep the default.
- Today: chat shows in `#said`, NPC barks as speech pills with `aria-live="polite"`, and radio has track toasts.
  Radio hosts and spoken lines have no captions; horns, sirens and crashes have no visual twin.
- Haptics are a third channel, not a replacement: `navigator.vibrate` does nothing on iOS Safari and was removed
  from Firefox 129; `vibrationActuator` is absent on iOS Safari and Firefox (MDN compatibility data).

## Presets

The Last of Us Part II shipped "60+ settings" and "three accessibility presets … for vision, hearing, and motor
accessibility" (PlayStation Blog). Can I Play That? praises God of War Ragnarök for one accessibility menu with
presets. The lesson for a small game: group the few settings there are, and offer them before play.
