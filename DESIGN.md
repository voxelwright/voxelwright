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
- **The $1,000 test (#2305, owner, December 21, 2026).** Judge every surface by three questions: does
  it look like a real, physical device, is it pleasant to use, and would someone who paid $1,000 for
  it be happy unboxing it? A part that is already built is not finished because it exists. Hold it
  beside the design renders and fix the part, in the kit, where it falls short.
- **One light for every part (#2305, owner, December 21, 2026).** The blog, Studio and the game share
  one light and one way of pressing. A part says how high it stands, how far it is pressed and how
  hard its lamp is driven. The light makes the shadow and the glow from that: `hardware-light.css` for
  CSS, `engine/page/hw-ui/wgsl/lighting.ts` for WebGPU. A part never paints a shadow of its own, and
  `engine/test/hardware-light.mjs` fails one that does. In the game the WebGPU light leans to the side the
  sun is on, or the moon at night (#2414): it swings at most 65° from straight up and never comes from
  below. CSS keeps the rest direction, above and a little to the left, as does WebGPU indoors and in
  Studio. Only edges tell the two apart, and flat faces keep their level, so a part drawn by either
  still belongs to the same set.
- **Physical fittings (#1351, owner, December 11, 2026):** caps descend into fixed sockets and return
  to full height after release (disclosure triggers are the sole exception per `engine/kit/SPEC.md`
  and stay seated while their panel is open). Dark LED grooves and lenses remain visible at rest on
  every inactive tab, list row, finish switch, radial weapon bay, radio control, health segment,
  wanted star, N₂O crown segment, sidebar item, mobile nav tab and VU pinhole — zero LEDs appearing
  out of nowhere. Anything that glows when it is on has its own dark lens when it is off, and a key
  that never lights has no LED at all (#2305). Light stays in the fitting and bounces softly off its immediate cavity walls.
  Two-state switches (such as `Headlamps`, `Play All Animations`, and mobile `Desktop/Mobile` mode)
  use horizontal or vertical machined brushed-metal bat-handle toggles with recessed LED dots for
  consistency across consoles and the UI Kit workbench (`#1385`).
- **Static etched legends & carved desktop dual-legends (owner, December 11, 2026):** etched hardware
  legends never rewrite themselves to show state — e.g. the radio power switch stays etched `⏻ RADIO`
  and expresses state solely through its recessed LED bar (Signal Emerald when ON, dark unlit groove
  when OFF). Primary desktop keycap shortcuts sit as subtle muted bone-white (`~65%` brightness)
  carved top-left legends directly on the keycap face (`P` on `Start`, `1`/`2`/`3`/`4` on Studio Hub
  bays — with Bay 3 pairing `3 Customize hardware` and `4 UI Kit` side-by-side — `S` on Escape
  Settings `Studio`, `Enter`/`Esc` on `Spray`/`Drive out` & `Send report`/`Cancel`, `ESC` on
  transition `Cancel`, `,`/`.` and `Q`/`N` and `↑`/`↓` on Quick Radio) — never as dangling side pills
  or bare unboxed etches, and **always omitted on touch/mobile**. One action is one cap: the call to
  action is its legend and the shortcut is etched in its top-left corner (`.vx-craft-corner`), never
  a second small keycap beside or inside it, whatever an older design shows (#2305). A `<kbd>` cap is
  only for a shortcut named in running text.
- **Curated hardware banks over raw pickers & zero decorative clutter (owner, December 11, 2026):**
  prefer curated color-family keycap strips (`REC`, `RED`, `BLACK`, `GRAY`, `WHITE`, `BLUE`...) with
  named shades, a dedicated `FACTORY` stock reset key, and recessed finish-aware enamel paint chips
  over freeform HSV pickers — shared identically across Car Podium (`Podium-01`) and in-game Garage
  (`#1359`, `#1379`). Never put `Factory` inside a finish matrix; use six real finishes (`Matte`,
  `Gloss`, `Metallic`, `Pearl`, `Satin`, `Brushed`). Strip developer codenames, status-dot noise,
  `EARLY BUILD` / `LIVE` pills, `ACC` labels, and developer VRAM stats from player-facing surfaces
  (keep only subtle tone-on-tone debossed chassis stamps like `VWS-01`, `Podium-01`, `Audio-03`, `FF-03`).
- **One engine-first WebGPU Hardware UI Library + protected dark OLED apertures (`#1360`):** both
  the game and Studio render through one WebGPU hardware UI renderer with real cavities, local groove
  bounce, pre-tonemap HDR Snell refraction + Beer–Lambert thickness + internal PCB/brass standoffs on
  translucent builds (`Atomic Purple`, `Atomic Jade`, `Prism Poly`), and scene-light Fresnel specular
  grazing on opaque builds — backed by one semantic HTML + pure-CSS Lite fallback (toggled by the
  frosted `WebGPU` pushbutton on `VWS-01`). All seven `Finish & Fittings` builds propagate across
  Studio, menus, live HUD bezels, tachometer and the 8-slot radial wheel, while internal recessed OLED
  wells (wheel center hub, time/station readouts, note input) stay dark smoked glass for universal
  legibility over sunlit streets.
- Match the optics to the material. Opaque caps keep light at the socket or shine-through legend.
  Frosted caps diffuse internal light across a faint stem silhouette. Clear caps show the switch
  inside with the emitter at the north or south edge, clear of the white legend. Glazed plates
  catch a brighter reflection and matte plates absorb it at the lip. VU lamps always use
  emerald, amber and Vermilion for signal level.
- Keep scroll content behind fixed aperture lips. Seat the scrollbar thumb and roller in their
  own slots and keep the mixer scrub strip dark underneath its segments, including on ceramic.
  <!-- 2026-12-11: Wave 2 Hardware Craft lock (#1351–#1383); visual refs archived privately on knz-omarchy. -->
- Prove one working specimen for every new physical control family. Verify its shape on the
  shared voxel renderer, then operate it beside its siblings at normal size. The close-up reveals
  how it is built. The bank reveals whether it belongs on the device.
  <!-- 2026-11-18: “one specimen for every new physical control family” -->

The [kit specification](engine/kit/SPEC.md) covers how light travels through materials, where indicators
sit when unlit, how shortcut caps stand above text, and how hardware moves and sounds. Inspect full-size renders beside references before sign-off.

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
  keys, corner minimap bezel, radial tool wheel, quick radio head unit, in-game `Esc` settings console,
  `F8` bug report console, Garage, Studio Hub `VWS-01`, Car Podium `Podium-01`, Audio Studio
  `Audio-03`, Finish & Fittings `FF-03`, and the Living UI Kit Workbench `/studio/ui-kit`) use
  machined hardware rendered in WebGPU with real cavities, local emissive groove bounce, and a
  zero-shift pure-CSS fallback — never flat generic boxes or stepped pixel borders. The **in-game
  BayOS smartphone OS, phone apps (including full Radio volume/YouTube browsing), and full-screen SF
  Map** are the intentional exception: clean, refined frosted-obsidian in-world software (`#1336`,
  `#1340`) rather than physical hardware controls. BayOS and the full-screen World Map stay outside the
  hardware build scope, including when mounted inside a hardware wrapper.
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
- **WebGPU hardware is the same markup (#1360).** The engine's hardware pass (`engine/page/hw-ui/`)
  draws hardware surfaces with real cavities, sinking keycaps, groove LEDs and refracting resin. It reads
  the same semantic HTML and #1351 build the CSS paints, and its `data-vx-gpu="1"` mark removes paint
  only, never layout. Author every screen once, as CSS hardware that is complete with no script. Never
  build a surface that only looks right with the pass. A root is drawn only once it sets
  `data-vx-gpu-ready`, which says its own chrome steps aside under the strip rules. The DOM sits over the
  canvas, so a root that keeps an opaque plate of its own would hide everything the pass draws.
  Compare the rendered pixels to the latest approved screen for that surface and viewport, including
  any later written changes. The target is a 1:1 match. Check the light in motion as well as at rest.
  A translucent edge must refract the actual picture behind it. Changing the HUD scale must never
  separate a painted key from its label.

- **One accent: Golden Gate Vermilion `#FF4F24`.** Primary keys (Resume, Spray), active LEDs and tabs,
  fader fills, the redline, wanted stars and mission headlines use `--vx-vermilion`. Mint-teal and ice-cyan
  (`--vx-nav-teal`) are kept for navigation only (GPS turn tiles) and N2O boost, so an action never looks
  like a direction. Focus rings are the finish's own ink (`--vx-hw-focus`), never an accent. Instruments add
  three locked colours (#1378): Ice Cyan `--vx-n2o-ice` (`#4BE8FF`) for the N₂O crown's LEDs, Warm Bone
  `--vx-bone` (`#F4F1EA`) for read-outs, and Signal Emerald `--vx-signal-emerald` (`#2EE578`) for health's LEDs.

- **Contextual HUD & opacity hierarchy (owner, December 10–11, 2026, #1328–#1383):**
  - **Opacity tiers by intrusion:** `100%` opaque machined hardware rails for full-focus tools
    (Studio, Escape Settings, Garage, Bug Report); **~84%** smoked polycarbonate for momentary
    gameplay decks (`8-slot Radial Wheel`, `Quick Radio Head Unit`); **~72%** smoked polycarbonate
    for corner telemetry (`2:1 Minimap`, slim health/weapon/wanted strips, `N₂O-crowned Tachometer`);
    **~55%** frosted smoked glass with **zero opaque backing plate** for mobile capacitive octagonal
    touch pads so the street stays readable behind every thumb target.
  - **Show a thing only while it matters:** peaceful on-foot play shows only the uniform-border `2:1`
    minimap (general street or cross-street seated inside the top of the frame, never specific building
    numbers; `< 500 ft` GPS turn prompt while driving; no `M` keycap). Desktop top-left health strip
    (`+` + 10 recessed emerald LED segments) matches the exact razor-slim height of the top-right
    single-line weapon strip and appears **only when damaged within the last `10 s` OR health
    `< 50%`** (never just `< 100%`; `createHealthVisibility` in `engine/page/hud-shell.ts`); driving on a
    desk it tucks under the minimap at its width instead (#1378). Wanted stars show only while wanted. The weapon pod hides when
    holstered and carries no `TAB` or `ACC` label. District names are brief auto-fading arrival toasts.
    Desktop driving keeps top-left and top-right clear at rest (>95% open world); mobile driving docks
    the compact N₂O-crowned tachometer top-center beside the minimap. Mobile on-foot drops `Make`,
    `Car` and `Fly` permanently, keeps bottom-left unobstructed for the floating hollow stick, puts one
    conditional steering-wheel/hand octagonal lens on the right arc only when in range, and gives the
    top-right `Radio` waveform (`|||`) octagon live music animation plus tap-to-toggle / hold-to-open
    quick tuner.
  - **Modals & iOS Safari guardrails:** every modal sets `data-vx-modal-open="1"` (hiding `#minimap`
    and live HUD behind backdrop blur), keeps `font-size: 16px` on inputs to prevent Safari auto-zoom,
    and pins keyboard-open mobile sheets to `window.visualViewport.height` + `offsetTop`. Studio side
    cheeks on mobile stay strictly inside the webpage viewport between the iOS status bar and URL bar.
  - Mission, dispatch and stunt notices share one slim top-centre `slot:event` banner (`eventBannerView`,
    `.vx-event-banner`), amber-Vermilion for missions and dispatch, with a progress or timer fill along
    its bottom. A stunt's is quieter (#2591): plain words in the pane's own ink, only as wide as they are,
    a hairline timer, no alarm colour and nothing struck through, and none at all for a lone small trick. The speedometer reads `vw.speedUnit` (`mph` by default, or
    `kmh`) and hides with `vw.showSpeedo`; saving either fires `HUD_PREFS_EVENT` so the HUD changes
    while Settings is open.

- **One glass family in play (#2437).** The minimap, health, stars, weapon strip, tachometer and mission strips
  are the same piece of hardware: the kit's `.vx-machined` housing with `data-vx-glass`, a dark pane that bends
  and tints the live street inside a thin rim of the chosen finish. No piece paints a housing of its own, adds
  screws, or puts a black box inside the glass; LEDs sit in it, each in its own dark socket. The pane is dark in
  every finish, so its ink is always light, and all it says stands 4.5:1 off it over a white street
  (`engine/test/hud-glass.mjs`). A status ring goes round a whole housing, never part of one. Mission strips use
  the kit's keys, with Vermilion on the one key that accepts.
- **Snug edges.** HUD pieces sit `--vx-hud-edge` (9 px of HUD layout, `HUD_EDGE_PX`) from the screen's
  edges, about half the old 14–18 px: ~13 px at 1080p once `--hud-scale` zooms it, and never inside a
  phone's `env(safe-area-inset-*)` (`--vx-hud-edge-top`, `-right`, `-bottom` and `-left`).

- **The radial wheel has eight bays with one weapon in each**, numbered `1`–`8` for direct equip. The first
  page is the finished arsenal, in places that never move. Anything experimental waits on a second page that
  only a setting adds. By touch, a flick from the tool key picks by direction. While it is open the world
  behind it blurs and a single-player simulation slows to about 0.15×; every exit path (close, `Esc`,
  window blur, pause, death) restores 1×, and a shared session never slows. Its glass bends the live
  street on every graphics tier but the lowest, which keeps the CSS wheel (owner, December 22, 2026, #2414).
  The display in the middle is smoked but clear enough to make out the street, as in the mocks, and
  every word on the wheel stands 4.5:1 off whatever is behind it.

- **Unanchored design briefs.** When exploring a new UI direction with a design tool or reviewer, give
  the problem, constraints, and real current-head screenshots — never prescribe the layout upfront.
  <!-- 2026-12-06: “restart, re-roll now” on over-constrained brief; “these are also incredibly old screenshots”. -->

## The player's experience

Everything else the player meets (the first minutes, keyboard, touch and gamepad and switching between them,
menus and focus, waiting, errors and recovery, text size, contrast, colour, motion comfort, captions, and making
by talking) follows the [game UX skill](.agents/skills/game-ux/SKILL.md). Read it with the HUD skill before
changing a menu, a panel, a prompt or an input path.
