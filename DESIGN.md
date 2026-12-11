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

- **UI v1 hardware builds (#1351).** Studio and hardware menus use the kit's composable build.
  A fixed top plate and its lip hide the lower skirt as a cap descends. A latched key rises back
  to rest while its own fitting stays lit. Show the dark fitting on every inactive tab, list
  row, switch and VU pinhole. Light stays in the fitting and on its immediate walls.
- Match the optics to the material. Opaque caps keep light at the socket or shine-through legend.
  Frosted caps diffuse internal light across a faint stem silhouette. Clear caps show the switch
  inside with the emitter at the north or south edge, clear of the white legend. Glazed plates
  catch a brighter reflection and matte plates absorb it at the lip. VU lamps always use
  emerald, amber and Vermilion for signal level.
- Keep scroll content behind fixed aperture lips. Seat the scrollbar thumb and roller in their
  own slots and keep the mixer scrub strip dark underneath its segments, including on ceramic.
  Shortcut labels sit on raised caps.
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
  than chunky voxel hardware. BayOS and the full-screen World Map stay outside the hardware build
  scope, including when mounted inside a hardware wrapper.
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

- **UI v1 hardware language: machined smoked glass (owner, December 10, 2026).** Small HUD and console
  chrome moves from chunky 3–4 px stair-stepped voxel borders to thin anodized-graphite housings: a 1 px
  rim, fine 45° chamfers (`clip-path`, so the "no `border-radius`" rule is relaxed for machined housings
  only), recessed corner bolts, micro-vents, milled horizontal grooves between sections instead of nested
  cards, physical press travel, and crisp voxel or pixel icons inside the controls. All four finishes
  (`alloy`, `opal`, `walnut` with brass trim, `smoke`) carry it. The primitives and tokens live in
  `engine/kit/css/hardware-v2.css` ([kit spec](engine/kit/SPEC.md#machined-smoked-glass-look-ui-v1)).
  <!-- 2026-12-10: #1328 foundation for #1329–#1335. -->

- **One accent: Golden Gate Vermilion `#FF4F24`.** Primary keys (Resume, Spray), active LEDs and tabs,
  fader fills, the redline, wanted stars and mission headlines use `--vx-vermilion`. Mint-teal and ice-cyan
  (`--vx-nav-teal`) are kept for navigation only (GPS turn tiles) and N2O boost, so an action never looks
  like a direction. Focus rings are the finish's own ink (`--vx-hw-focus`), never an accent.

- **Contextual HUD: show a thing only while it matters.** Peaceful on-foot play shows the minimap and
  nothing else. Health appears on a hit, stays while below full, and hides 10 s after the last of those
  (`createHealthVisibility` in `engine/page/hud-shell.ts`). Wanted stars show only while wanted. The weapon
  pod hides when holstered and carries no `ACC` label (the crosshair shows spread). Mission, dispatch and
  stunt notices share one slim top-centre `slot:event` banner (`eventBannerView`, `.vx-event-banner`),
  amber-Vermilion for missions and dispatch, green-teal for stunts, with a progress or timer fill along
  its bottom. The speedometer reads `vw.speedUnit` (`mph` by default, or `kmh`) and hides with
  `vw.showSpeedo`; saving either fires `HUD_PREFS_EVENT` so the HUD changes while Settings is open.

- **Snug edges.** HUD pieces sit `--vx-hud-edge` (9 px of HUD layout, `HUD_EDGE_PX`) from the screen's
  edges, about half the old 14–18 px: ~13 px at 1080p once `--hud-scale` zooms it, and never inside a
  phone's `env(safe-area-inset-*)` (`--vx-hud-edge-top`, `-right`, `-bottom` and `-left`).

- **The radial wheel has eight slots** in four arcs (heavy primaries on top, sidearms right, close quarters
  at the bottom, utility and toys left), numbered `1`–`8` for direct equip. While it is open the world
  behind it blurs and a single-player simulation slows to about 0.15×; every exit path (close, `Esc`,
  window blur, pause, death) restores 1×, and a shared session never slows.

- **Unanchored design briefs.** When exploring a new UI direction with a design tool or reviewer, give
  the problem, constraints, and real current-head screenshots — never prescribe the layout upfront.
  <!-- 2026-12-06: “restart, re-roll now” on over-constrained brief; “these are also incredibly old screenshots”. -->

## The player's experience

Everything else the player meets (the first minutes, keyboard, touch and gamepad and switching between them,
menus and focus, waiting, errors and recovery, text size, contrast, colour, motion comfort, captions, and making
by talking) follows the [game UX skill](.agents/skills/game-ux/SKILL.md). Read it with the HUD skill before
changing a menu, a panel, a prompt or an input path.
