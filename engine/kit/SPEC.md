# Voxelmorphism

Skeuomorphism painted controls to look like real materials. Voxelmorphism builds them: every
control is a small solid made of voxels, lit by one light.

This file is the rule book, for anyone building or changing a part: the exact sizes, colours,
heights, timings and behaviours every part obeys. The overview is in the guide
([The kit](../../guide/kit.md)); how to build a part is in [BUILDING.md](BUILDING.md). Paths and
commands here start in `engine/kit`. `voxelmorphism.css` and `src/` implement it. Preview live
examples in Studio at `/studio/ui-kit` (`npm --prefix engine run dev`).

## Hardware look

Set `data-vx-look="lit"` on a region to use the hardware look (previewed live in Studio at `/studio/ui-kit`).
The following dimensions apply to this look.

- A full enclosure has fourteen courses, from its inset foot through the casting and gasket
  to the removable cover. A cover wider than 100 voxels and at least 46 voxels tall
  carries four slotted steel screws. The top lip occupies a shared inset in the case.
  Tabs can sit on the cover with the words clear of its lip.
  Narrow enclosures have eight courses and a clear cover. Small plates use five.
  A steel bezel captures the slide paddle, and a steel socket seats each pilot lamp.
- Keys stand on light. Close is a seven-by-five thumb plate, one course thick, in a steel socket.
  It travels one course and keeps a 44 px hit target. An ordinary key rises six courses. The
  main key rises eight, with blue enamel and 2.6 times the local light.
- Follow seats four courses down. Follow, tabs, single-choice key banks and page buttons
  uncover the same fixed diffuser behind a sliding shutter. The end lamps dim with travel
  and go dark when the shutter closes. The slot stays inside its seat and has at least four
  clear pixel rows below the legend at the default scale. Inline keyboard shortcuts use miniature keycaps. Give each cap a visible
  top for its legend and a sidewall above the support. Its silhouette identifies the physical key.
  Keep the native `<kbd>` inline and outside the tab order.
- The kit supplies an optional finish per material to renderers that support it. Ordinary
  cubes use full chamfer and zero gloss. Steel and enamel catch direct light. The well
  floor is matte. The ground filter spans one voxel at the default four-pixel scale.
- One warm tube lights the header groove. The idle well walls emit no light. The deploy log has a passive warm reflection on its lower inside edge. Set `?log=quiet` on the demo for the unlined well. A pale slide paddle reveals a green slit. Pilot lamps light their socket locally.
- Two dark cells separate each pair of meter lamps. A warning uses amber in the daytime.
  A destructive menu row carries a red tracking light when selected.
- The chart opens at the reading in its table and animates a subsequent change.

## Slim HUD look

Set `--vx-look: slim` on a region (`src/looks/slim.js`, inheriting from `lit`) for a compact,
low-profile hardware tier suited to live gameplay HUDs over a 3D scene:

- Keys rise 3 courses (1.5-course travel) with no outer collar, using `--vx: 2px` so cabinet
  overhang stays within a few CSS pixels while chamfered octagonal silhouettes and backlit
  under-rings remain legible. A bank of keys (toggle group) keeps its caps and legends in one line:
  the chosen key shows its lamp and lit legend and stays up (`latch: 0`), and long keys have no
  raised shoulders (`shoulders: false`), which at this cap height read as dark brackets.
- Smoked translucent polycarbonate (`chalk`, `key`, `transmission: 0.14–0.15`) lets the world
  breathe through with physical Fresnel edge gleam while holding contrast over both bright sky and
  dark streets; primary/active keys use deep cobalt enamel (`transmission: 0.06`) with an optional
  top status LED bar.
- Small cue cards use 2 courses with a 1-voxel left accent edge; larger panels (such as the
  Settings drawer at `--vx: 3px`, in the first view and in play) use 4 courses with no top bolt shoulder.
- The realm's first view uses this look too (`#first`, the settings key and panel), so that the
  landing and play read as one device (#75).
- A floating touch thumbstick recess (`.vx-recess.float`) builds a hollow stepped octagonal gimbal
  ring with backlit cardinal ticks so the world shows through its interior, paired with a sculpted
  concave voxel thumbstick cap (`[data-vx-stick-cap]`).
- Its icon set (`SLIM_ICONS`, for `data-vx-icon`) adds a media player's: `play`, `pause`, `stop`, `next`, `sound`,
  `muted`, `minimize` and `playing` (level bars), drawn 7 to 9 cells tall to sit crisp at 2 px a cell.
- A touch steering wheel (`.vx-recess[data-vx-ring]`, `engine/page/drive-touch.ts`) builds a thick rim, three
  spokes to a hub and a lit stripe at the top of the rim. The page turns the whole element as the wheel turns.

## Machined smoked-glass look (UI v1)

The Public Release 1 HUD, radial wheel, Settings console, Garage and Podium share one hardware
language (#1328, owner, December 10, 2026). The primitives are plain CSS in `css/hardware-v2.css` and
work with any finish (`data-vx-finish="alloy|opal|walnut|smoke"`); a live renderer can take over a
housing with `data-vx-live` and the painted faces step aside with no layout shift.

- **Housing** (`.vx-machined`, `.sm` for small pods): smoked glass (`--vx-hw-glass`, blurred by
  `--vx-hw-glass-blur`) inside a 1 px anodized rim (`--vx-mach-rim`), cut with 6 px chamfers (3 px
  small) by `clip-path`. Machined housings are the one place the kit cuts corners instead of stepping
  them; they never use `border-radius` pills.
- **Glass in play** (`data-vx-glass` on a housing, #2437): the hardware pass draws it as a smoked pane over the live
  street in a thin rim of the finish, and glazes a dial's bezel (`data-vx-ring`) the same way. Its inks are light in
  every finish; an element whose text lies over a glass child, not in it, takes `.vx-on-glass`. These housings carry no
  bolts. Glass is drawn every frame, so it is for the few pieces up in play, not for a console.
- **Fittings:** `.vx-bolt` is a hex-socket fastener sunk in a corner (`.tl`, `.tr`, `.bl` or `.br`),
  coloured by the finish's `--vx-hw-trim` (steel, brass on walnut). `.vx-groove` is a milled horizontal
  groove parting the sections of one deck, so there are no nested cards. `.vx-vents` are micro-vents,
  decoration only.
- **Accent:** Golden Gate Vermilion, `--vx-vermilion: #ff4f24`, with `-hi`, `-lo`, `-ink`, `-glow`,
  `-bounce` (warm light it casts on a bevel), `-led` / `-led-off` (a lit and an unlit pip), `-track`
  (a fader's fill) and `-cap` (the sculpted primary keycap, whose legend is the dark `-ink`: 5.8:1, where
  near-white would be 3:1). Text in an accent uses the finish's own `--vx-hw-accent-ink` and
  `--vx-hw-stunt-ink`, which are darker on opal so every finish keeps 4.5:1 on its opaque glass. It marks the primary key, active LEDs and
  tabs, fader fills, the redline, wanted stars and mission headlines. `--vx-nav-teal` is for navigation
  and N2O only. The older `--vx-hw-cyan` tokens stay for surfaces not yet moved.
- **Instrument colours (#1378):** `--vx-n2o-ice` (`#4be8ff`, with `--vx-n2o-ice-glow`) lights the driving
  tachometer's N₂O crown, `--vx-bone` (`#f4f1ea`) is the warm white of its figures and speed, and
  `--vx-signal-emerald` (`#2ee578`) lights health's LEDs. None of them is an action accent.
- **Controls:** `.vx-led-pip` (dark socket, lit Vermilion under `[data-on]` or a checked, selected or
  pressed parent); `.vx-fader` with `--vx-fader-fill` (0–1), a recessed track, ticks and a notched
  `.vx-fader-thumb`; `.vx-slide-toggle` (`role="switch"`, `aria-checked`) whose paddle slides to the
  right and lights its pip when on, beside visible `ON` / `OFF` words: position and lamp always agree,
  so colour is never the only sign; `.vx-rail-key` for a tab rail key that presses in and lights a
  Vermilion bar along its bottom; `.vx-hw-key[data-vx-kind="main"]` is the one Vermilion keycap on a
  surface.
- **Event banner** (`.vx-event-banner` on a `.vx-machined` strip, `slot:event`): 30 px tall at most
  420 px wide, `data-tone="mission"` (amber-Vermilion headline) or `"stunt"` (green-teal), and a fill
  along its bottom edge scaled by `--vx-banner-fill` when `data-fill` is set. `engine/page/hud-shell.ts`
  (`eventBannerView`, `renderEventBanner`) owns what it shows. A mission's whole headline is in the
  accent; a stunt's name is in ink with its score in green.
- **Edges:** `--vx-hud-edge` (9 px of HUD layout, ~13 px at 1080p after `--hud-scale`) and
  `--vx-hud-edge-top`, `-right`, `-bottom` and `-left`, which never come inside the safe-area inset.
- **Accessibility:** `prefers-reduced-transparency: reduce` solidifies every housing (no blur, an opaque
  glass colour per finish), as does the Comfort switch (`html[data-vx-solid="1"]`), and still never floods a hollow thumbstick ring; `prefers-contrast: more`
  draws a light rim on housings, toggles and faders; `prefers-reduced-motion: reduce` makes pips and
  paddles change in place. No rule uses `transition: all`. `games/voxels-world/test/ui-gates.mjs` holds all of this.

## Studio hardware craft (UI v1)

Studio and hardware menus can fit seven builds over the machined foundation. Obsidian & Walnut
is the default, with Prism Poly, Bay Mist Horizon, Carbon Low-Pro, Glossy White Ceramic, Atomic
Jade and Atomic Purple in `HARDWARE_PRESETS`.

Mark the root `data-vx-surface="hardware"` and call `applyHardwareBuild(root)` to use the
saved build. Pass a build explicitly for a preview. `saveHardwareBuild(build)` writes
`vw.hwBuild` and returns the normalized choices for applying to any mounted surfaces.
Copy the current build when editing one axis. Each choice has its own `data-vx-*` attribute.
A picker that saves in the page should then dispatch `vw:hw-build` on `window`, because `storage`
only reaches other tabs: the Esc Settings console re-applies the build on that event, on
`storage`, `focus` and `visibilitychange`, and each time it opens.

| Axis | Attribute |
| --- | --- |
| Enclosure | `data-vx-enclosure` |
| Keycap material | `data-vx-keycap-material` |
| Lighting mode (off, steady, spectrum) | `data-vx-lighting-mode` |
| Lighting color (six-digit hex) | `data-vx-lighting-color` |
| Lighting brightness (0–1) | `data-vx-lighting-brightness` |
| Hardware finish | `data-vx-hardware-finish` |
| Desk mat | `data-vx-desk-mat` |
| Match mat to enclosure | `data-vx-sync-mat-to-enclosure` |
| Switch sound | `data-vx-switch-sound` |

The effective `data-vx-mat` is derived. Matching a mat preserves the stored choice for when
matching is turned off. Atomic Jade's matched mat is forest-tinted dark weave. Mark any software
subtree inside a hardware root `data-vx-surface="software"`. BayOS and the full-screen World Map
use software styling. The hardware build does not set the shared HUD or software palette.

Each part has a sheet of its own in `css/`, and `HARDWARE_CSS_FILES` in `tools/css.mjs` is their order:

| Sheet | Parts |
| --- | --- |
| `hardware-light.css` | The one light: what a height, a press and a driven lamp look like |
| `hardware-craft.css`, `hardware-case.css` | What each enclosure, cap and mat is made of |
| `hardware-key.css` | The keycap `.vx-craft-key` and its etched `.vx-craft-corner`, which has a column of its own so a long shortcut never meets the legend. A key that opened a panel (`aria-expanded`, a `<summary>`) stays down |
| `hardware-segments.css` | Banks `.vx-craft-strip` > `.vx-craft-seg` and rail keys `.vx-craft-link`, a link with `aria-current` or a button with `aria-pressed` |
| `hardware-lamp.css` | Domes, states, meters and the LED |
| `hardware-dial.css`, `hardware-slide.css` | The knob, and the toggle, fader and roller. `.vx-craft-scale` engraves `--vx-craft-ticks` steps either side of a fader's slot |
| `hardware-octagon.css` | The phone's thumb key |
| `hardware-module.css`, `hardware-window.css`, `hardware-display.css`, `hardware-swatch.css` | Screwed plates and wells, the glass window (`--vx-craft-cheek` sizes its walnut), readouts and their seven-segment figures `.vx-craft-digits` (`src/core/seven-segment.js`), swatches |
| `hardware-page.css` | `.vx-rack`: a whole page as the instrument. Pages only, so it is not in the game's CSS |

The light is the CSS twin of the WebGPU pass's. A part states `--vx-depth` (how high it stands or
how deep it is cut), `--vx-press` (0 to 1), `--vx-lamp` (its emitter's color) and `--vx-on` (0 to 1).
It takes `--vx-raised`, `--vx-seated`, `--vx-sunk` or `--vx-bore` as its shadow, `--vx-face` as the
border colors of a bevel, and `--vx-lens` with `--vx-glow` for a lamp. It paints no shadow of its own:
`engine/test/hardware-light.mjs` fails one that does, and fails a glow without a dark lens.

A page that shows a few parts before the kit's stylesheet can load carries only their rules:
`hardwareCssFor(['vx-craft-key', ...], ownCss)` in `tools/css.mjs`. The SF loader does.

To look at a part, run `node services/deploy/parts-bench.mjs --out <dir> --part key,lamp`. It writes one
picture a part and finish, with the CSS on the left and the WebGPU pass on the right. It also measures
every legend against the pixels drawn under it (`tools/drawn-contrast.mjs`) and exits 1 below 4.5:1.
Add a new part or state to its `PARTS`.

What stands on dark glass (`.vx-code`, `.vx-craft-display`, `.vx-craft-window`) takes the dark case's
light even in a pale case, so a key's bore has no white lip there.

- Assemble `.vx-craft-mat`, `.vx-craft-deck` and `.vx-craft-plate` in that order. Use
  `.vx-craft-display` for the smoked glass readout on any enclosure, including ceramic.
- Use a native button with `.vx-craft-key` and a `.vx-craft-cap` holding `.vx-craft-legend`. Etch a
  shortcut on the same cap with `.vx-craft-corner`, before the legend. A key that latches also has
  a `.vx-craft-led` sibling, always present and dark when off. A key that never lights has none. The cap descends behind the fixed plate lip
  only during a press. `aria-pressed` or `aria-selected` latches the groove at full cap height.
  The cap setting controls skirt depth and optics. The clear cap shows the switch housing and
  defaults to a north-facing emitter. `data-vx-emitter="south"` seats it at the opposite edge.
  In a `.vx-craft-tabs` bank with equal seats, set `data-caps="field"`, the
  `--vx-craft-tab-count`, and each seat's `--vx-craft-tab-position` from `0%` to `100%`
  to register the continuous Ridgeline print. Call `adopt(root)` for tab behavior.
- Give list rows and the native checkbox in `.vx-craft-toggle` their own smoked fitting.
  The same `.vx-craft-led` marks a row via `aria-current="true"` or `aria-selected="true"`
  and stands beside the toggle's nut, lit when the bat is thrown right. Use `aria-hidden="true"` for a lens whose
  state is already available through its control.
- `mountStereoVu(host)` fills a `.vx-craft-vu` host with two accessible meter rows.
  The returned updater takes left and right dBFS. The pinholes are spaced every 2 dB
  from −24 to 0, with amber starting at −8 and Vermilion at −2. Pass `-Infinity` for silence.
  The signal colors work even with the build's accent lighting off.
- `bindHardwareRange(input)` drives the painted mechanism of a labeled range input.
  Use `.vx-craft-dial` for a rotary with angular or vertical drag, a
  `.vx-craft-track` with a `.vx-craft-fader-thumb` for a fader, and `.vx-craft-roller` for the
  knurled roller. A track paints the lamps along its slot itself. Add `.vx-craft-segments` only
  when the page needs to light them one by one. Put `aria-orientation="vertical"` on the input to
  stand a fader or roller up. Call its `sync()` after changing a value
  or bounds from code and `dispose()` on teardown. The aperture uses the kit's
  `.vx-scroll.vx-craft-aperture` and `.vx-scroll-bar[data-vx-fader]` with `adopt(root)`.
  Its fixed lips frame native wheel, touch and keyboard scrolling. `kbd.vx-craft-kbd` is
  the raised cap for a shortcut named in running text, never one inside a key.
- `<span class="vx-craft-picker"><select class="vx-craft-well">` seats a browser's own list in a well and
  draws its chevron. The page sets only its size. The pass draws the well.
- With UI clicks enabled, `adopt(root)` connects hardware keys and toggles to the selected
  synthesized press and release sounds.
  Call `auditionSwitchSound(id)` from an explicit gesture to hear both strokes at the current
  sound volume, independently of the UI click setting.

The live Studio UI Kit (`/studio/ui-kit`) shows the hardware-craft markup and wiring with
each preset. The headless hardware-craft gate checks the presets, DOM, stylesheet and synthesis.

The engine draws these parts with WebGPU by default on supported devices (#1360, `engine/page/hw-ui/`).
Use `?hwui=0` for CSS Lite. Forced colours, reduced transparency and the lowest graphics tier
also keep the CSS. A measured modal layer shares the scene's viewport even when the HUD is zoomed.
Its adapter reads the craft and machined classes above, or an explicit `data-vx-hw="<role>"`, inside
roots that opt in with `data-vx-gpu-ready`, and sets `data-vx-gpu="1"` on each root it draws. `css/hardware-gpu.css` then removes only the painted
fills, borders, shadows and blur inside that root, so the markup, text and layout stay the same
with or without the pass. A part that must stay CSS takes `data-vx-hw="none"`. The pass draws
`.vx-craft-module` with its corner screws, `.vx-craft-well` and `.vx-craft-display`. It leaves a
`dialog`, `.vx-craft-window` with its `.vx-craft-cheeks`, and `.vx-craft-swatch` to the CSS. A
`data-vx-surface="software"` boundary stops both the pass and the strip rules.

## 1. Principles

1. **The voxel is the unit.** Size every part in whole voxels. Build the cap, mount and light
   fittings from cells in the shared model. Highlights can soften a face, and a spring can move it between grid
   positions. Magnifying a stationary control must still reveal the blocks that make up its shape.
2. **The front face sits on the pixel grid.** The view is a fixed projection, not a camera, so text
   stays sharp and a control is where its box says it is.
3. **Height says what you can do.** Proud means press me. A well means type here. Low means off.
4. **A control keeps its purpose across finishes.** Its shape and travel explain the action. Its finish determines how it catches or transmits light.
5. **One light, real shadows.** Light comes from the top left. Shadows are cast, never painted.
6. **Things are built, and they break.** Making and unmaking are shown. Nothing else is animated
   for show.
7. **The HTML is the interface.** Voxels are drawn over real controls. Take the voxels away and
   everything still works.

## 2. Grid and scale

- One voxel is `--vx`, 4 px by default. Set `--vx` on any element to scale everything inside it.
  Useful values: 2 px (dense tools), 3 px, 4 px (default), 6 px and 8 px (display, touch-first).
- Keep `--vx` times the device pixel ratio a whole number where you can, so faces are crisp.
- Sizes in voxels:

| Thing | Voxels | At 4 px |
|---|---|---|
| Smallest hit target (button, tab, list row, field) | 11 tall | 44 px |
| Switch | 16 by 8 | 64 by 32 px |
| Slider | 11 tall (the thumb is 9), thumb 5 wide | 44 px |
| Gap between tiles in a tray | 1 | 4 px |
| Button side padding | 5 | 20 px |
| Card padding | 5 by 6 | 20 by 24 px |
| Corner step | 1 (controls), 2 (slabs that hold content) | |

- An element whose size is not a whole number of voxels (a button sized by its text) gets a model
  of the whole voxels that fit, centred. The leftover is under one voxel.
- Corners are stepped, never rounded. `border-radius` is always 0.

## 3. Projection

- Axes: x right, y down, z toward the viewer. `z = 0` is the page. A solid surface hides
  what passes behind it. An opening reveals the interior. In a text field the floor sits two
  voxels down and its far walls are visible through the opening. The recessed field casts no
  shadow on the surrounding page.
- **Seat a recessed control in a fixed opening.** Build the lip and inner walls from plate
  voxels. At rest and at full travel the moving part must clear them, and the lip must hide
  the portion behind it. If the mount carries a lamp, keep its emitter fixed and check which
  surfaces receive its light as the control moves. This fit makes the travel legible. An
  exposed low-profile key can instead stand above a solid plate on a visible mount.
- Cabinet projection: a point at height `z` is drawn `z / 2` voxels to the right and `z / 2` down.
  The viewer stands up and to the left, so you see the top and the left side of everything.
- The face that carries a label lands exactly on the element's box when the control is at rest.
  When that face moves (a press), its label moves with it by the same shift.
- Where labels must share a baseline (tabs), move the block under the label, not the label.

## 4. Materials

**Give each light a source and each material an optical response.** Clear plastic can reveal
the emitter, frost spreads its light, and an opaque cap can pass it through a translucent legend.
Apply the same reasoning to validation lights. Check where the bright core sits and how its
light falls across the field housing when the material changes.

The base palette (`src/core/materials.js`) gives each material a day and night color, grain and
emission. The lit look replaces several of these colours (`src/looks/lit.js`).

| Material | Day | Night | Job |
|---|---|---|---|
| Enamel | `#0e22ff` | `#2b3dff` | Things you act on: the main button, a picked menu item, a slider thumb, a focused rim |
| Signal | `#fff600` | `#fff600`, glows | Where you are and what is on: the chosen tab, a lit track, the current row |
| Chalk | `#fbfcff` | `#3a4692` | Surfaces that carry content: cards, dialogs, menus, the floor of a field |
| Slate | `#c3c9de` | `#222963` | Trays, tracks and rims |
| Steel | `#aab1c9` | `#33375a` | Housings, and anything switched off |
| Ivory | `#fbfcff` | `#ccd1f2` | The knob of a switch, and icons on enamel: it stays light at night so it can be found |
| Walnut | `#7c4a29` | `#5a3520` | Structure that carries other things: shelves, frames |
| Leaf | `#23a84b` | `#2ec25c` | Growth, progress, "it went well" |
| Brick | `#d42c18` | `#ff5340` | Destructive actions, failure, pots |
| Ink | `#0a0f3d` | `#eceefb` | Lettering and icons in voxels |
| Soil, stem, petal, lamp | | | The garden and light sources |

- Text on enamel and brick is white. Text on signal is ink `#0a0f3d` in both themes. Text on chalk
  is `--vx-ink`. Body text contrast is 7:1 or better; quiet text is 4.5:1 or better.
- One enamel thing per group: enamel marks the main action. Secondary buttons are chalk.
- Reserve signal lights for state. Put decorative case lighting on its own control so changing the
  case color preserves the meaning of selection, success and error.
- **Give every dedicated status LED a visible unlit fitting.** Put a lens or slot where the light
  originates, then illuminate that same fitting in place. A user can see where the signal will
  come from before selecting a row.
- At night, order by lightness is ground, slate, steel, chalk: a disabled control (steel) is
  always duller than a live one beside it.
- Register a palette material with `defineMaterial(name, { day, night, jitter, glow })`.

## 5. Light

- One light, from the top left and a little toward the viewer: direction `(-0.5, -0.7, 0.6)`.
- Tones on a material: the top face is lightest (about 18% toward white), the front is the true
  colour, the left side is darkest (about 78%), faces in shadow lean cool.
- Each voxel edge carries a seam one device pixel wide, 5% darker (8% at night), so the grid can
  be counted. Each voxel varies in lightness by the material's grain. Keep both quiet: the surface
  pattern must never be louder than the shape. Shape is what says "block".
- Corners where voxels meet are darkened (ambient occlusion, three steps), so wells and joints read.
- Shadows come from a depth map drawn from the light, with a penumbra of about a fifth of a voxel:
  hard enough to read as cast by a block, never a soft glow. A shadow travels 0.83 voxels right and 1.17 down per voxel
  of height. Page shadow colour: deep blue at 30% by day, near black at 55% by night.
- **Night.** Dark mode is night, not an inversion. Materials keep their identity, the light drops,
  and signal and lamp voxels glow: they keep half their shading, so their sides still read, and
  throw a faint halo of about 2.4 voxels. Chalk, slate and steel stay well clear of the ground
  colour at night; a control that cannot be seen is not dark mode, it is broken.

## 6. Depth and press

| State | Height of the face | Meaning |
|---|---|---|
| Rest | 4 voxels | Can be pressed |
| Hover (mouse only) | 4.5 | You are on it |
| Pressed | 1 | Is being pressed |
| Disabled | 1, in steel | Cannot be pressed |
| Card, list tile | 2 | Holds content, is not pressed |
| Menu, toast | 4 | Floats over the page for a moment |
| Dialog | 6 | In front of everything, over a scrim of ink at 50% |
| Well (field) | floor 2 below the page | Takes input |

These are the default look's heights (`BASE` in `src/core/look.js`). The lit look stands a key 6
high with 4 of travel, a card 5, a menu 6, a dialog 7, and cuts a well 4 deep.

- A button is a keycap: a body, and a top one voxel smaller all round. The step is what makes it
  read as a block at arm's length. Shadow length follows height, so the scale above is visible.
- A trigger stays down while what it opened is open, and carries a chevron in voxels.
- Press responds on pointer down, in the same frame. The press spring settles in about 110 ms
  (`k = 1500, c = 76`). A released small key shares a damping ratio of 0.51 (`RELEASE`, ~14% carry,
  settling within 0.05 voxel of rest in ~167–267 ms). **Scale damping with size:** large panels,
  settings consoles, and sheets default to critically damped motion (`PANEL`, `k = 520`, damping ratio
  `1.0`, 300 ms settle, zero overshoot) so big enclosures feel machined rather than bouncy. Reversing a press, latch,
  or lift always starts from its current height and velocity.
- Direct manipulation (sliders, rotary encoders, touch thumbstick, swipe-to-stow sheets): while the
  pointer is down, the control tracks 1:1 with preserved grab offset — zero easing, zero spring, zero
  transition — with rubber-banding past bounds (`rubberBand`). On release, seed the spring with actual
  release velocity and project flick momentum (`projectMomentum`, decay `0.998`).
- Switches and tabs slide on a spring with a little carry (`k = 420, c = 30`, about 220 ms).
- Hover lift is half a voxel and only for a mouse. Touch never hovers.
- **The plain version moves by the same springs.** The stylesheet carries PRESS and RELEASE as
  `linear()` curves sampled from `src/core/motion.js` (`--vx-press-*`, `--vx-release-*`,
  `--vx-slide-*`, `springCurve`), so a plain key goes down in about 170 ms at contact and comes back in about
  270 ms with the same 14% carry past rest. Its side is a registered length (`--_lift`), so the
  body follows the face. A mouse resting on a plain key raises it half a voxel: the body grows up
  and to the left and the face stays under the pointer, so the hit box never moves. A plain switch
  slides on SLIDE the same way. With less motion a plain key or switch changes state at once. `PORT=5989 node tools/feel.mjs` checks all of it.

## 7. Motion: building and breaking

Decide by how often it happens (from the site-craft rules):

| How often | Example | Motion |
|---|---|---|
| Many times a minute / keyboard-initiated | Focus, arrow keys in tabs or lists, `Tab` tool wheel, `Enter` Make bar, number swaps, adjacent tooltips after first hover | None (`0 ms`). Set `data-vx-instant` on high-frequency overlays so states swap immediately. |
| Many times a visit | Press, hover, radio switch, rotary detent | Press spring (`PRESS`/`RELEASE`); interruptible CSS transitions (`< 300 ms`, never `@keyframes` on rapidly repeated events). |
| Occasionally | Opening a rare modal dialog (`Esc`), a toast, removing an item | One entrance per container (no inner double-stagger); `PANEL` critically damped or block assembly (200–340 ms) that never blocks input; exits shorter and simultaneous. |
| Rarely | The sign, first-visit bloom | Delight lives here |

- **Destructive hold-to-confirm** (`Reset world`, deleting drafts) uses a `linear` `clip-path` fill
  while held (honest progress of time) and a snappy `200 ms var(--vx-ease-out)` snap-back on cancel.
- **Toast / event stacks** release exiting items from layout immediately (`popLayout` pattern) so
  remaining siblings glide into the gap simultaneously instead of waiting for fade-out.
- **Local emissive lighting** (`engine/blocks/pass.ts`): glowing groove and LED voxels automatically
  cast local colored bounce light onto adjacent keycap sidewalls and sockets. Descending a cap into an
  illuminated groove increases its sidewall bounce naturally via inverse-square falloff.

- **Assembly** marks making a new object. A note can rise out of the page in bricks of two
  to seven voxels laid in a running bond. Each brick rises through the surface, overshoots
  by about 8% and settles. The page hides the courses still below it.
- **Assemble newly added objects and disassemble removed objects in blocks.** This includes
  toasts and dialogs. Seeing the blocks come together distinguishes making an object from
  changing its state or scrolling it into view. Keep each control usable during the transition.
  With reduced motion, keep the overlay in place and fade it.
- **Crumble** marks removal: the thing breaks into the same bricks, which fall down the page
  turning as they go and shrink away at the end. 270 to 340 ms, always shorter than the build.
  Content fades out in 80 ms first, so text is never seen breaking.
- Never build or break in single voxels. A cloud of single voxels reads as static, not as blocks.
- **Never** assemble something because it scrolled into view, and never on page load except one
  orchestrated moment the page chooses. Nothing moves while someone reads.
- **Break and mend** (the sign): a poke knocks the lettering under the pointer loose. It breaks
  into single voxels, the one place single voxels fly. They fly for 0.5 to 1.15 s, then are pulled
  home by a critically damped spring. It can be poked again
  at any time; nothing is a keyframe.
- **Brush.** While the pointer stays down the lettering keeps breaking under it, so it can be
  brushed: whatever rests between where the pointer was and where it is comes loose once a
  frame, and whatever is already loose there stays loose until the pointer has moved on. A kick
  sets a speed and never adds to one, so holding still throws nothing further. The letters mend
  behind the brush. `vx-poke` fires once for each press that breaks, however long it is held.
- **Growth.** A plant's voxels each have a birth between 0 and 1. Showing the plant at `g` shows
  every voxel born by then; each takes 140 ms to appear once its moment has come, however fast the
  value moves. The value itself follows a calm spring (`k = 170, c = 26`).
- Everything a hand can touch is a spring or a per-frame effect, so it can be interrupted and
  retargeted. Input is never blocked while something plays.

## 8. Sound

- Off by default. Nothing sounds, and no audio context exists, until the page calls `sound(true)`
  from a click or a key press.
- **Design a key’s downstroke and return as distinct events.** Audition both a quick tap and a
  held press. Check that the cap travels to its stop and the recorded impacts land with contact
  and return. Their timing gives a virtual switch its tactile feel.
- A key plays two short local recordings of a Cherry MX Brown switch under a PBT cap. The downstroke
  lands on press and the lighter return lands on release. The enclosure voices both through a
  high shelf. Walnut softens the treble and alloy lifts it. Other cues use Web Audio synthesis.
- **No two strokes sound alike.** Each press and release gets its own voice (`voice()` in
  `src/core/sound.js`): up to 2.5% of pitch and 12% of level at random, never within a hair of
  the stroke before. The cap the hand touched sets the register: a 44 px key is the recording
  as made, a small cap rings up to 7% higher and a wide one up to 10% lower and a little louder.
  A dial's detent is always a small, light stop. `cue('press', { mass })` names the mass (square
  voxels) where no hand touched anything.
- Cues: `press`, `release`, `slide`, `tick` (a slider step), `build`, `break`, `poke`, `done`,
  `failed`. The picture changes first; the sound follows in the same frame.
- A hidden tab is silent.

## 9. Light and dark

- `--vx-theme` is `day` or `night`. It follows `prefers-color-scheme`, and `data-theme="light"` or
  `"dark"` on the root overrides it. The script reads the variable, so CSS decides the theme.
- Both are designed. Day: overcast ground `#e4e8f4`, ink `#0a0f3d`. Night: ground `#080b28`, ink
  `#eceefb`. No pure black, no pure white for text.
- A world with a time of day (the landing page) can set `data-theme` from its clock.

## 10. Accessibility

- Every part is a real control: `button`, `input type="checkbox" role="switch"`, `input
  type="range"`, `input`, `textarea`, `dialog`, a popover with `role="menu"`, `role="tablist"`,
  `progress`. Names, roles, states and keyboard behaviour come from the HTML.
- The canvas is `aria-hidden`, takes no pointer events and is never focusable.
- Focus is a 2 px outline with an offset, in enamel by day and signal by night, on every focusable
  part, using `:focus-visible`. A focused field also changes its walls to enamel.
- A live key's ring frames its whole solid, not its face alone: it reaches half the key's height
  (`--vx-face-z`, set as the part is built) up and to the left of the face, where the projection
  draws the body, and a voxel and a half past the face on the other sides. In forced colours the
  key's own outline returns. A plain key's ring frames its side band the same way.
- Keyboard-driven changes do not animate: arrow keys in tabs and menus move at once.
- Hit targets are at least 11 voxels (44 px) tall.
- Lettering in voxels (the sign, and headings set with `data-vx-board="none"`) keeps its text in
  the DOM for readers, wraps to fit its column and balances its lines.
- **Lettering is text first.** With voxels its words sit in a transparent box of the same
  glyphs, laid over the voxel letters line for line, so they can be selected, copied and found
  on the page like any heading. Every gesture a device already uses to select text still
  selects; play takes what is left.
  - Mouse: a drag, a double click, a triple click and a Shift-click select. A click breaks.
    Press and hold (200 ms without moving) and it brushes until it is let go.
  - Touch: a resting thumb selects and a thumb moving up or down scrolls, and neither breaks
    anything. A tap breaks. A thumb moved sideways brushes.
  - A board is an object more than a line of text, so on a board every mouse press is play: it
    breaks on the press and brushes at once, and its text is selected by dragging in from
    outside it. `data-vx-press="text"` on a board, or `"play"` on a heading, swaps this.
  - `PORT=5989 node tools/select.mjs` checks all of it with real pointer input, in two browsers.
- A dialog may be modal (`showModal()`) or not (`show()`, when the page behind must stay usable
  while a setting changes). Both assemble on entry and break down on exit; only a modal one has a backdrop.
- A value set from code (`input.value = 3`, `input.checked = true`) is drawn at once, with no
  sound and no slide: the hand did not move it. `vx-change` fires only when a person chooses.
- Toasts are `role="status"`, or `role="alert"` for a failure. Their clock stops on hover and
  while the tab is hidden.
- **Less transparency & higher contrast:** live surfaces honour `@media (prefers-reduced-transparency: reduce)`
  (solidifying translucent polycarbonate and frosted sheets while keeping hollow thumbstick interiors open)
  and `@media (prefers-contrast: more)`. Text inputs stay at least `16 px` unconditionally so mobile
  browsers never auto-zoom on focus. Pages that are read never disable pinch-zoom (`user-scalable=no`);
  the game's page does (`engine/page/page-zoom.ts`), because a magnified page pushes the HUD off screen.
- **Less motion** (`prefers-reduced-motion: reduce`): the voxels stay; travel goes. Builds and
  breaks become a 160 ms change of scale in place, the sign does not break (lettering is then
  plain text to every gesture). A press still shows, because that explains a state: the key sits
  down, and comes back up, at once (`press.snap`), with no spring's travel or bounce. Every
  control does this the same way (button, toggle, checkbox, select, slider).

## 11. The plain version

- `voxelmorphism.css` alone is a complete interface: flat faces, two borders for the top and the
  side of a button, hard offset shadows. It is what shows with no script, with neither WebGPU
  nor WebGL2, or with `data-vx-plain` on the root.
- A part becomes voxels when the script gives it `data-vx-live`; its painted faces then step aside.
  `release()` gives it back.
- The plain version uses the same tokens, sizes and focus rules, so switching changes the surface
  and nothing else.

- If the renderer loses its device and can get no other, it says so (`onfail`) and every part
  goes back to plain CSS at once, with its behaviour. Nothing is ever left live without a face.
- **A plain key looks like its voxel one.** The Ridgeline print is drawn plain from the same
  horizon the voxels sample (`ridgeline` in `src/looks/fittings.js`), as a low range along the
  foot inside the cap's lip, clear of the legend. A link made a key keeps the key's legend colour
  whatever the page says about links.
- **A plain slide switch in the lit look is the voxel one.** A steel-edged slate bezel round a dark slot whose far
  walls catch the light, and a seven-voxel ivory paddle with a raised crest and a grip line. It
  travels seven voxels on the SLIDE spring (`--vx-slide-*`), and when it is on the trench behind
  it is full of light. An instrument's hardware colours (`hardware` in `src/looks/fittings.js`)
  are the voxels' and the plain version's alike (`--vx-hw-*`).
- **Behaviour without voxels.** Tabs, a dialog's `data-vx-close` buttons and a menu need script
  to behave. `adopt()` wires that behaviour when the page is plain too (it draws nothing), so a
  plain page needs no handlers of its own. With no script at all, tabs are buttons that do
  nothing: put the first panel's content where it can be read.
- A trigger whose panel is open (`aria-expanded="true"`) stays pressed, plain or live.

## 12. How it is drawn

- Each part has its own small canvas, which sits behind the part's content. So parts layer
  correctly inside dialogs and popovers and scroll with the page for free.
- **The Voxelwright engine's renderer draws them** (WebGPU, `src/engine.js`), straight into each
  part's canvas. It is the default: a page calls `adopt()` and nothing else. A WebGPU device
  takes a moment to arrive, so every page starts plain and becomes voxels when it does, and
  nothing moves when that happens. `src/engine.js` re-exports the renderer from
  `../blocks/renderer.ts` in the same Voxelwright checkout.
- **Where there is no WebGPU** the kit's own WebGL2 renderer (`src/core/gl.js`) still stands in,
  drawing into one hidden canvas and copying. It draws the same picture. It goes when the plain
  version looks right; a browser without WebGPU then gets the plain page.
- A page that is plain by choice (`data-vx-plain` on the root) asks for no GPU device.
  `PORT=5989 node tools/default.mjs` checks who draws in each case.
- At rest nothing runs: no frame loop, no timers. A part is redrawn only when its state changes.
  Parts off screen are not drawn until they come near.
- Voxels are instanced cubes with per-voxel colour, corner occlusion and a seam; one extra pass
  draws depth from the light. How the engine's renderer does it is in the guide
  ([Blocks and the Vox fonts](../../guide/blocks-and-fonts.md)).
- **Bleed.** A part's canvas is larger than its box by its `pad` (up to 16 voxels a side), for its shadow and
  for pieces in flight. Give the page `overflow-x: clip` so bleed never widens it, and do not put a
  part inside `overflow: hidden` unless you mean to cut its shadow.
- The renderer is behind one call, `draw(frame, target)`. The target is the part's 2D context,
  or the part's canvas itself for a renderer that says `ownsCanvas: true` and draws into each
  canvas with its own context. In Safari that is several times faster than copying from one
  shared canvas, which makes the page's thread wait for the GPU. `use(renderer)` hands the kit another
  backend without touching a part, and `use(null)` says none: the page stays plain. It takes a
  renderer or a promise for one: until it settles the page is plain,
  `adopt()` and `release()` are remembered in order, and `ready()` resolves to the stage, or to
  null if no renderer came. A part is never marked live before something can draw it.

## 13. Writing a part

A part is a selector and a function that fills a model with boxes.

```js
import { define, adopt } from 'voxelmorphism';

define({
  name: 'plinth',
  selector: '.my-plinth',
  build(live, model) {
    const { W, H } = live;                          // the element's size, in voxels
    model.part('base').slab(0, 0, 0, W, H, 2, 'walnut', 1);
    const cap = model.part('cap');
    cap.grounded = false;                           // it rests on the base, not the page
    cap.slab(1, 1, 2, W - 2, H - 2, 2, 'chalk', 1);
    live.faceZ = 4;                                 // the face that lands on the element's box
  },
  pose(live) { live.model.byName.cap.tz = live.spring('press').x; },
  bind(live) { /* add listeners; return a function that removes them */ },
});
adopt();
```

- `part.box`, `part.slab` (stepped corners), `part.carve`, `part.text(str, x, y, z, depth, material, scale, font)` (lettering),
  `part.plot(x, y, z, material, birth)`.
- `live.spring(name)` gives a spring; `live.play('assemble' | 'crumble', parts, opts)` returns a
  promise; `live.label(node, () => z)` keeps a DOM node on a moving face.
- A part must look finished in the plain version first. Write its CSS, then its voxels.

## 14. Rehearse

Looking at one screenshot misses motion. Before a motion is done, film it and read every frame.

```sh
PORT=5989 node tools/film.mjs                 # every scene
PORT=5989 node tools/film.mjs dialog-open --dark
```

- Time is stepped by hand (`stage.manual = true`, `stage.advance(1 / 60)`), so the film is the same
  on any machine. Each scene becomes a contact sheet, with the time on every frame, in the `film` folder of
  the kit's uncommitted `shots` output.
- The report reads the voxels themselves and prints, per scene: how long it took to settle against
  the range this spec gives, and any `no response` (nothing changed on the frame of the input),
  `pop` (voxels that appear at over a third of their size in one frame), `snap` (a voxel that moves
  far more in one frame than in the frames around it) or `empty frame`.
- `rehearsal passed` is necessary, not sufficient. Then read the sheet: does the first frame answer
  the input, does anything arrive before the thing that carries it, is any frame just noise?
- Do not clear a line by hiding what it points at. The one exception is marked in code: voxels that
  appear inside another solid (`part.covered`), such as a lit track under its knob.

The idea of filming your own work and gating on it comes from Benji Taylor's Stageshow skill
(MIT). Its own scripts film a React stage; this tool is ours because it has to read a canvas.

## 15. Type

There are two kinds of type, and they do not mix: lettering built from voxels, and text set in a
text face on top of them.

- **Lettering** is for the sign and for headings. The glyph set is **Vox Block**: capitals eleven
  cells tall (the height of a button) with a two-cell stroke, drawn so every counter stays open at
  one voxel per cell. It is never enlarged to make it fit: a heading is one voxel per cell, a
  board may go to two. Where a column is too narrow for it (a board on a phone) the part falls
  back to **Vox Sign**, five cells by seven. Lettering is capitals only.
- Spacing, kerning and line gaps are in whole cells and belong to the glyph set. Depth follows
  scale: one voxel deep at one voxel per cell. At two or more voxels per cell diagonals are
  redrawn as stairs of single voxels, not enlarged.
- **The plain version of lettering is the same glyphs as a flat font** (inlined, about 2 KB a
  set), sized ten voxels to the em and trimmed to the cap line and baseline. A heading therefore
  has the same box with and without voxels, and nothing moves when they arrive. A board cannot
  ask the script which glyph set fits, so a page that knows its own word sets the steps with a
  container query (see the showcase). `PORT=5989 node tools/shift.mjs <page>` measures what moves.
- **Text** is IBM Plex Sans, with IBM Plex Mono for code: sturdy at 14 to 20 px, level in its
  box, with a 1 that has a foot. Weights 400 to 700 only; nothing is faux bold. Everything you
  read or type is text.
- **Legends**, the words on keys (buttons, tabs, menu items), are set in **Vox Text**: the voxel
  glyphs laid flat as a font, so what is written on a key is cut from the same cells as the key.
  Five voxels to the em (`--vx-key-size`), so one cell is half a voxel and every edge lands on a
  pixel. Two weights, 400 and 700. A page that wants one voice instead sets
  `--vx-key-font: var(--vx-font)`.
- Gaps and line heights are whole voxels wherever the page can manage it. That, more than the
  face, is what keeps both kinds of type sharp on a 1x display.
- **Ukrainian** is drawn in all three glyph sets (33 letters; shapes shared with Latin are
  aliases, not copies) and in Vox Text. Plex's Cyrillic is a separate file behind
  `unicode-range`, fetched only by a page that has Cyrillic in it.
- Lowercase in lettering exists as a set (Vox Sentence) and is not used: headings are capitals.
  The same set, laid flat, is Vox Text.
- How the fonts are built is in the guide ([Blocks and the Vox fonts](../../guide/blocks-and-fonts.md)).

## 16. The kit

Every registered part is in `components` in `src/index.js`, grouped in the guide
([The kit](../../guide/kit.md#the-parts)); which tool each uses is in [BUILDING.md](BUILDING.md).
A part's file in `src/components/` opens with a comment describing it, usually with its markup.
Live part previews are in Studio at `/studio/ui-kit`. Button icons are in `src/core/icons.js`.
