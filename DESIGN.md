# Designing Voxelwright controls

## Interaction

- Choose a control by what the hand needs to do. Look for a familiar device with the same job.
  A key triggers an action, a dial makes a fine adjustment, and a fader shows its setting by position.
  Someone who knows the device should be able to predict the gesture and its result.
  <!-- 2026-11-18: “Is there an existing human interface design ... which does the same thing in principle.” -->

## Surfaces

- Let the case, cap material and profile, and lighting change independently. Keep the action,
  accessible name and current setting when swapping finishes. A low-profile floating key and a tall
  cap in a socket can both explain the same press. Give themes room for a matching desk mat or
  artwork that runs continuously across a bank of keys. This is how one instrument can feel personal
  in wood, metal or translucent plastic.
  <!-- 2026-11-18: “changing light scheme on LED keyboards and changing keycaps (materials and shape)” -->

- Prove one working specimen for every new physical control family. Verify its shape on the
  shared voxel renderer, then operate it beside its siblings at normal size. The close-up reveals
  how it is built. The bank reveals whether it belongs on the device.
  <!-- 2026-11-18: “one specimen for every new physical control family” -->

The [kit specification](engine/kit/SPEC.md) covers how light travels through materials, where indicators
sit when unlit, how shortcut caps stand above text, and how hardware moves and sounds. Use the
[UI Craft review](.agents/skills/ui-craft/SKILL.md) to judge the result under the hand.

## Game HUD

The controls laid over the realm's picture while someone plays follow their own rules, in the
[game HUD skill](.agents/skills/game-hud/SKILL.md). Nothing but the open tool wheel covers the character's box.
The corners and edges hold the controls, and tools are chosen from a wheel with the number keys as a
second route. Read it before changing `engine/page/realm-ui.ts`, `play-hud.ts`, `explore.ts` or
`input.ts`. `engine/test/sf-hud.mjs` fails a control that meets the character's box.

- **Every pixel on the desktop HUD must earn its place.** Never keep a permanent clickable button,
  bottom dock, or mode switcher on desktop for an action already owned by a shortcut or the momentary
  tool wheel (`Tab`). Do not invent filler telemetry (no decorative walk-speed readouts).
  <!-- 2026-12-06: “it shouldn't look at the hud and make the 'phone' on screen button pretty - it should ask itself like, why is this button even here (if we talk desktop hud)”, “that 'dock' on the bottom is ridiculous too”, “and 'walk speed' really?” -->

- **Stay slim on both desktop and mobile.** Hardware bezels are thin machined frames, not bulky slabs.
  Keep desktop On Foot at least 94% unobstructed (`1280×720`) and mobile touch at least 89% unobstructed
  (`844×390` and `390×844`). Visual touch keys stay compact (~33–38 px) with invisible `::before` hit
  areas at least `44×44 px`. Hollow thumbstick rings stay open inside even under
  `prefers-reduced-transparency: reduce` (solidify the rim stroke, never flood the center).
  <!-- 2026-12-07: “Mobile looks today bulky ... Yes better. Desktop shall also be less bulky.” -->

- **Physical hardware vs. in-world software exception.** Primary Voxelwright interfaces (gameplay HUD
  keys, corner minimap bezel, radial tool wheel, in-game `Esc` settings console, Car Podium, and Audio
  Studio `AW-02`) use machined voxel hardware (`alloy`, `walnut`, `smoke`, `opal` finishes) rendered in
  3D WebGPU with local emissive groove bounce and a zero-shift CSS fallback — never flat generic boxes
  or rounded glass pills. The **in-game smartphone OS, phone apps, and full-screen SF Map** are the
  intentional exception: clean, refined in-world software (warm charcoal/cream and dark slate) rather
  than chunky voxel hardware.
  <!-- 2026-12-06: Phone apps & full-screen map are clean software inside the world; hardware UI uses 3D voxel craft with local groove lighting. -->

- **Frequency-gated motion & direct manipulation.** Keyboard-initiated and high-frequency actions
  (`Tab` wheel, `Enter` Make bar, number swaps, tab switching, adjacent tooltips after first hover)
  respond with `0 ms` enter delay. Small keycaps rebound with crisp spring bounce; large panels and
  consoles are critically damped (`damping = 1.0`, one entrance per container, no inner double-stagger).
  Every draggable control (faders, rotary encoders, thumbstick, Phone swipe-to-stow, Map sheet) uses a
  strict 2-phase split: 1:1 pointer tracking with preserved grab offset and zero transition while held,
  and velocity-seeded spring / momentum projection on release. Destructive hold-to-confirm actions fill
  with a `linear` `clip-path` while held and snap back quickly (`200 ms`) on cancel.
  <!-- 2026-12-06: Adopted from emilkowalski/skills (`/animate`, `/choreograph`, `/gestures`, `/mobile-native`, `/animation-performance`, `/break-ui`, `/fix-layout-shift`). -->

- **Unanchored design briefs.** When exploring a new UI direction with a design tool or reviewer, give
  the problem, constraints, and real current-head screenshots — never prescribe the layout upfront.
  <!-- 2026-12-06: “restart, re-roll now” on over-constrained brief; “these are also incredibly old screenshots”. -->

## The player's experience

Everything else the player meets (the first minutes, keyboard, touch and gamepad and switching between them,
menus and focus, waiting, errors and recovery, text size, contrast, colour, motion comfort, captions, and making
by talking) follows the [game UX skill](.agents/skills/game-ux/SKILL.md). Read it with the HUD skill before
changing a menu, a panel, a prompt or an input path.
