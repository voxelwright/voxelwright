---
title: The kit
description: Voxelmorphism, the UI kit where every control is a small solid object built from voxels.
---

Voxelmorphism is the design language of every Voxelwright interface: each control is a small solid object built from voxels, such as a keycap on a ring of light, a knob in a bezelled slot or a lamp in a collar. The `voxelmorphism` package in `engine/kit` implements it. Plain HTML and CSS carry the interface and must work alone. Where a renderer is available, the kit draws each control as cubes behind its content.

The detailed rules live in [SPEC.md](https://github.com/voxelwright/voxelwright/blob/main/engine/kit/SPEC.md), the part-by-part design choices in [BUILDING.md](https://github.com/voxelwright/voxelwright/blob/main/engine/kit/BUILDING.md), and how renderer and fonts work in [Blocks and the Vox fonts](/blocks-and-fonts). Read [DESIGN.md](https://github.com/voxelwright/voxelwright/blob/main/DESIGN.md) before you build UI.

## The model in one picture

```mermaid
flowchart LR
  H["HTML control + voxelmorphism.css"] -->|"works alone: the plain version"| U[person]
  H -->|"adopt()"| S["stage: measures each element"]
  S -->|"part.build(live, model)"| M["model: cubes tagged with materials"]
  M -->|"renderer.draw(frame, canvas)"| C["canvas behind the content"]
  C --> U
```

Three layers, each with one job:

| Layer | Owns | Where |
| --- | --- | --- |
| HTML | Names, roles, states, focus, keyboard. The control is real: `button`, `input`, `dialog`, `details`, a popover. | The page |
| CSS | The plain version: layout, sizes in voxels, flat faces, focus rings. It looks finished with no script. | `engine/kit/css/` |
| Voxels | The solid: depth, light, shadow, press, build and break. Drawn over the real control and never focusable. | `engine/kit/src/` |

A part becomes voxels when the stage marks it `data-vx-live`; its painted CSS faces then step aside. Take the voxels away and everything still works.

## The physical model

Every part answers the same physics, so the kit reads as one set of objects.

- **The voxel is the unit.** `--vx` is one voxel, 4 CSS pixels by default. Sizes are whole voxels. Set `--vx` on any element to scale what is inside it.
- **A fixed projection, not a camera.** Axes are x right, y down, z toward the viewer, with z = 0 the page. A voxel of height is drawn half a voxel right and down, so you see each solid's top and left side. The face that carries a label lands exactly on the element's box, so text stays sharp and the hit box never moves.
- **One light, real shadows.** Light comes from the top left and a little toward the viewer (`LIGHTS` in `engine/kit/src/core/materials.js`). Shadows are cast from a depth map, never painted.
- **Height says what you can do.** Proud means press me. A well means type here. Level means it holds content. Each look sets the heights (`BASE` in `engine/kit/src/core/look.js`, `defineLook('lit', …)` in `engine/kit/src/looks/lit.js`):

| Depth | Default look | Lit look |
| --- | --- | --- |
| A key stands (`rise`) | 4 | 6 |
| A press pushes it down (`travel`) | 3 | 4 |
| A card or panel (`slab`) | 2 | 5 |
| A menu, toast or popover (`float`) | 4 | 6 |
| A dialog (`dialog`) | 6 | 7 |
| A field's well (`well`) | 2 below | 4 below |
| A groove (`groove`) | 1 below | 1 below |

- **Materials have jobs.** A material is what a cube is made of and says what it is for: `enamel` for the one main action, `signal` and `light` for what is on, `chalk` for surfaces that carry content, `slate` for trays and tracks, `steel` for hardware and anything switched off, `brick` and `light-stop` for destructive or failed, `leaf` and `light-go` for done. Each has a day and a night colour (`MATERIALS`, `defineMaterial`). Dark mode is night, not an inversion: lights glow and throw halos.
- **Motion is springs.** Anything a hand touches moves on a spring and can be interrupted: `PRESS`, `RELEASE`, `SLIDE`, `CALM` and critically damped `PANEL` (for large enclosures) in `engine/kit/src/core/motion.js`, plus `rubberBand` and `projectMomentum` for 2-phase direct manipulation. The stylesheet carries the same springs as CSS `linear()` curves (`--vx-panel-*`, `--vx-sheet-ease`), so a plain key moves like a voxel one. High-frequency overlays take `data-vx-instant` to skip enter/exit assembly.
- **Slim HUD & hardware v2 finishes.** `applySlimFinish('alloy' | 'walnut' | 'smoke' | 'opal')` and `[data-vx-finish]` in `engine/kit/css/hardware-v2.css` share dark anodized alloy, oiled walnut, smoked polycarbonate, and frosted opal finishes across the 3D `slim` look and its zero-shift CSS fallback (`.vx-deck`, `.vx-led-meter`, `.vx-oled`, `.vx-swatch`, `.vx-hold`, `.vx-hit-44`, `.vx-fade-y`), honouring `prefers-reduced-transparency` and `prefers-contrast`.
- **Studio hardware builds.** Mark a hardware root with `data-vx-surface="hardware"` and call `applyHardwareBuild(root)` to fit the saved `vw.hwBuild`. `HARDWARE_PRESETS` supplies seven choices, with Obsidian & Walnut as the default. The enclosure, cap material, lighting mode, color, brightness, metal finish, mat, mat matching and switch sound can each be edited. Forest Weave can follow the Jade enclosure or be saved as an independent mat choice. A nested BayOS or World Map surface can set `data-vx-surface="software"` to keep its own styling. Studio's `/studio/ui-kit` page previews the control markup live. The hosted Car Podium (`engine/page/podium-ui.ts`, #1359) is the first page to wear the build: it marks each of its fixed surfaces as a hardware root, applies the saved build to each, offers the seven presets as keys, and re-applies when another tab writes `vw.hwBuild`.
- **One light.** Every hardware part takes its shadow and glow from `css/hardware-light.css`, the CSS twin of the WebGPU pass's light. The part states its height, its press and how hard its lamp is driven. The blog, Studio and the game therefore shade a key the same way. Each part has its own sheet, `css/hardware-<part>.css`, and `node services/deploy/parts-bench.mjs --out <dir>` draws them all in every finish, CSS beside WebGPU. The table of sheets is in [SPEC.md](https://github.com/voxelwright/voxelwright/blob/main/engine/kit/SPEC.md).
- **Physical controls.** A key’s groove stays visible when its light is off. The hardware pass measures the groove inside the key and directs the reflected light onto the nearest socket wall. An active key keeps its light when released and rises back to its resting height. Settings and the UI Kit use the same seven-segment clock face and keep a text reading for assistive technology.
- **Things are built, and they break.** A new object assembles from bricks and a removed one crumbles. Nothing else animates for show, and nothing moves while someone reads.

The lit look (`data-vx-look="lit"` on a region) is the hardware look the kit's showcase and the site's pages use: thicker panels, keycaps on rings of light, lamps in steel collars. `theme('bay' | 'rose' | 'dusk')` changes its accent. `fitInstrument` picks an enclosure, cap set and profile; a page can instead name them in markup (`<html data-shell="walnut" data-caps="field">`).

## Tokens

Tokens are CSS custom properties on `:root` in `engine/kit/css/_kit.css`, redefined for `prefers-color-scheme: dark` and for `data-theme="dark"` or `"light"` on the root. The lit look overrides the colours inside `[data-vx-look="lit"]`.

| Group | Tokens |
| --- | --- |
| Size and type | `--vx`, `--vx-font`, `--vx-mono`, `--vx-serif`, `--vx-key-font`, `--vx-key-size` |
| Surfaces | `--vx-ground`, `--vx-ink`, `--vx-ink-quiet`, `--vx-shadow`, `--vx-focus`, `--vx-link` |
| Materials | `--vx-enamel`, `--vx-signal`, `--vx-chalk`, `--vx-slate`, `--vx-steel`, `--vx-walnut`, `--vx-leaf`, `--vx-brick`, some with `-top` and `-side` shades, and `--vx-on-*` text colours |
| Motion | `--vx-press-time`, `--vx-release-time`, `--vx-slide-time`, `--vx-panel-time`, their `-ease` curves, `--vx-sheet-ease` |
| State | `--vx-theme` (`day` or `night`) and `--vx-look`, which the script reads so CSS decides both |
| Hardware (UI v1, `css/hardware-v2.css`) | `--vx-vermilion` (`#FF4F24`, the one action accent) and its `-glow`, `-led`, `-track`, `-cap` shades; `--vx-nav-teal` (navigation and N2O only); per finish `--vx-hw-glass`, `--vx-hw-glass-blur`, `--vx-hw-trim`, `--vx-hw-focus`; `--vx-hud-edge` and its four safe-area sides; `--vx-mach-chamfer`, `--vx-banner-h` |

`engine/kit/voxelmorphism.css` is generated by `engine/kit/tools/css.mjs` from `css/_kit.css` and the per-part sheets beside it. Edit those, never the generated file.

## The parts

`components` in `engine/kit/src/index.js` lists every registered part. Most draw voxels; the ones marked *behaviour* add keyboard and open-close wiring to plain markup and draw nothing themselves.

| Group | Parts |
| --- | --- |
| Keys and controls | button, lamp key, toggle (switch), slider, rotary, checkbox, radio, select, stepper (*behaviour*), toggle button, toggle group, code input (*behaviour*) |
| Surfaces and fittings | backplane, card, block, groove, recess, lamp, cursor (the voxel pointer), field (the well), validation (*behaviour*) |
| Reading | lettering (voxel headings that break and mend), list, list group, table, kbd, avatar, callout, prose quote, skeleton, spinner, meter, chart, trace |
| Overlays | menu, dialog, sheet, drawer, popover, hover card, tooltip, toast, context menu (*behaviour*), accordion (*behaviour*), collapsible (*behaviour*) |
| Navigation | tabs, navs, navbar (*behaviour*), sidebar, navigation menu and its float, menubar, command palette, combobox, pagination, scroll area, scroll spy (*behaviour*) |
| Heavy | calendar (*behaviour*), date picker (*behaviour*), carousel, data table (*behaviour*), resizable, theme picker |
| Conversation | bubble, message scroller (*behaviour*), attachment, questionnaire (*behaviour*) |

Some parts are CSS only, with a sheet in `engine/kit/css/` and no script: badge, breadcrumb, code block, figure, item, label, separator, empty state and others. Live part previews are in Studio at `/studio/ui-kit`, and a part's script opens with a comment describing it, usually with its markup.

## Using it on a page

```html
<link rel="stylesheet" href="kit/voxelmorphism.css">
<button class="vx-button">Plant a seed</button>
<script type="module">
  import { adopt, ready } from './kit/src/index.js';
  adopt();                      // every part under document; remembered until a renderer arrives
  const stage = await ready();  // the stage, or null if the page stays plain
</script>
```

- The stylesheet alone is the plain version. `adopt()` adds the voxels.
- `adopt(root)` turns every part under `root` into voxels. Call it again after adding markup. `release(root)` gives them back to plain CSS.
- By default the kit asks for the engine's WebGPU renderer on first `adopt()`. A GPU device takes a moment, so every page starts plain and nothing moves when the voxels arrive. Without WebGPU, the kit's own WebGL2 renderer draws instead. `data-vx-plain` on the root asks for no GPU at all.
- `use(renderer)` hands the kit another renderer before the first `adopt()`; `use(null)` keeps the page plain.
- Give the page `overflow-x: clip`. A part's canvas is larger than its box on each side (its `pad`, up to 16 voxels), to hold its shadow and pieces in flight.
- A part's canvas is at most 8192 px on a side, and on a screen past two device pixels a CSS pixel it holds at most as many pixels as the window has at two. A larger part (a panel that fills a phone's screen at 3x) is drawn at a lower density, never under two (`core/stage.js` `layout`). A part inside a CSS `zoom` (the game's HUD scale) takes that zoom into its density too, so it stays sharp drawn larger, and every part is laid out again when the page fires `vx-zoom` on `window`. Each pixel is drawn through four samples of colour and depth, so a 1280 by 2304 px panel cost 100 MB of GPU memory while it was open.
- Values set from code (`input.checked = true`) are drawn at once with no sound. For any other change a part is drawn from (its text, its children), call `refresh(el)`.
- At rest nothing runs: no frame loop, no timers. A part is drawn again only when its state changes, and parts off screen wait until they come near. Theme and look `MutationObserver` checks (`core/stage.js`) are scoped to live widgets inside mutated subtrees and deferred (`needsRetint`) for hidden/off-screen parts until they become visible.

| Export | What it does |
| --- | --- |
| `adopt(root?)`, `release(root?)` | Turn parts into voxels, or give them back to CSS |
| `use(renderer)`, `ready()`, `plain()`, `getStage()` | Choose the renderer, know when the page is live, ask whether it is plain |
| `live(el)`, `refresh(el)` | The live model behind an element; redraw it after an unheard change |
| `define(def)`, `components` | Register a part of your own; the registered list |
| `theme(t)`, `THEMES`, `fitInstrument(choice)` | The lit look's accent; the enclosure and caps |
| `SLIM_FINISHES`, `applySlimFinish(name)`, `slimFinish()` | Switch the live 3D `slim` HUD look and `[data-vx-finish]` CSS tokens (`alloy`, `walnut`, `smoke`, `opal`) |
| `toast(text, opts)`, `closeDialog(el, value)` | A toast that works plain too; close a dialog with its lowering motion |
| `sound(on)`, `soundVolume(scale)`, `cue(name, opts)` | Turn sound on from a user gesture (suspending on hidden tabs); scale UI click volume (`0..1`); play a cue |
| `loadHardwareBuild()`, `saveHardwareBuild(build)`, `applyHardwareBuild(root, build)` | Read, save and apply hardware settings. Applying an explicit build previews it without saving |
| `auditionSwitchSound(id)`, `mountStereoVu(host)`, `bindHardwareRange(input)` | Audition the selected mechanical switch, mount a stereo dBFS meter, or bind a native range to a hardware control |
| `Model`, `Part`, `Spring`, `assemble`, `crumble`, `PRESS`, `RELEASE`, `SLIDE`, `CALM`, `PANEL`, `MOMENTUM_DECAY`, `projectMomentum`, `rubberBand` | What parts are built and moved with (plus 2-phase direct-manipulation helpers) |
| `MATERIALS`, `defineMaterial`, `LIGHTS`, `LOOKS`, `defineLook` | Materials, the light and looks |
| `ring`, `cap`, `bezel`, `hole`, `halo`, `byTheme`, `warmth`, `lightName`, `kindOf` | Helpers for building lit parts (`engine/kit/src/core/light.js`) |
| `FONTS`, `registerFont`, `makeFont`, `layoutText`, `measureText` | The voxel glyph sets |
| `plant`, `pot`, `STAGES`, `stageOf` | The plant generator |

## The WebGPU hardware pass

WebGPU draws the hardware by default on supported devices. Use `?hwui=0` in the game for CSS or `?hwui=1` for WebGPU. Add `?hw=atomic-jade` to preview a build for one visit. Studio saves its Lite setting in `vw.studioLite`. The game also reads that preference at startup.

The GPU draws key banks as recessed sockets, with separate raised caps and light grooves. Unlit meter lenses still reflect the key light. The tachometer has a hollow metal rim, leaving the needle and scale visible through the centre. In translucent builds, the edge lighting follows the selected brightness and mode.

A keycap is one solid in both renderers: a truncated pyramid with four mitred faces round a dished top, standing in a dark bore. The light comes from the top left, so the top face is the brightest and the foot the deepest. Pressed, the cap slides down behind the lower lip of its bore and takes its legend along; the GPU reads that travel from the live CSS transition. Hover lifts the light on the cap and `disabled` takes it away. Set `data-cap` and `--cap` on a `.vx-craft-key` to mould the cap in its own opaque colour: the stylesheet picks dark or white ink from that colour. Add `data-vx-low` to a keycap for the shallow shoulder used on the Settings tabs. A selected tab has a lighter face even with the LEDs off. The taller switches keep their deeper skirt as they travel, with a narrow specular outer lip, subtle machined undercut, darker satin dish and smoked unlit lens. Translucent primary keys glow through the bottom-centre lower edge in the colour of their resin while keeping a dark smoked gasket across the top and sides with no even outer halo. The light at the bottom of a clear skirt comes from the polished lip. The stem and socket underneath remain visible when the lamp goes dark. On clear cases, the wall bends the light from the scene and the frosted back shows the circuit traces and warm brass inserts. Run `node services/deploy/studio-optics.mjs` to check these materials under controlled light. It samples across a lit lens at a fractional pixel position to catch dark lines between the lens and its glow when the HUD scales. On a clear bank the light crosses the joint to the next key’s facing bevel while keeping saturated resin around the lamp; the face above that bevel stays darker. The check also verifies directional bottom-centre primary glow against dark top and side gaskets, narrow lip specular contrast, retained brass fastener warmth, power-off extinction, reversed drawing order, clipped light and solid keys.

Settings is drawn into the game's own canvas, like the rest of the hardware (#2436): while it is open its deck is the only hardware the pass draws, and the HUD under it keeps its CSS. The report console keeps the CSS hardware (`adapter.setActive(false)` while it is open), so its picture is of the scene and not of the console. Neither needs a second full-screen WebGPU canvas and its extra swapchain memory (#1613). When the finish changes, the old one stays drawn until the new one's materials have compiled (`themeReady` in `engine/page/hw-ui/gpu.ts`). The Studio instruments share this renderer. The UI Kit uses the street image under its touch controls as the source for refraction. A Studio instrument without a street scene uses a fixed light field.

Studio draws the panel at the display’s native pixel density up to the device texture limit. The two meter rows use their dBFS zone colours even when the accent cycles through the spectrum. Each lens reads its own `data-on` state.

For a pixel check, run `node scripts/ui-compare.mjs REFERENCE CAPTURE` on local images of the same size, state and finish. Add `x,y,width,height` to check a fixed region such as a key bank. The command fails on any different pixel or a size mismatch. It also reports the mean absolute error across red, green and blue channels on a 0–255 scale so you can compare two lighting passes even when every pixel differs. Alpha differences still count against the exact match. Keep the references private. A moving scene, browser chrome or a later change to the design can also cause differences, so identify the region and state when reporting a comparison.

The weapon wheel and the emote wheel are drawn by the pass (#2414), over the HUD plates, which stay on the canvas beside them. `encodeWheel` (`gpu.ts`) records one more pass after the HUD's, with one pipeline of its own (`wgsl/wheel.ts`), so the baked plates are left alone. Each pane bends the picture behind it at its ground edge and draws it larger through its face, frosts it, and lets a light brighter than the display bloom in it. The picture round the wheel is softened and dimmed by the tone map itself (`glow.ts` `setVeil`), with no second canvas. The page keeps the silhouettes, names, pointers and accessible names; its own disc, veil and backdrop blur step aside while `data-vx-wheel-gpu` is on the wheel. Both renderers read their measurements from `wheel-shape.ts`, so a name cannot land on a wall that moved in one of them. On the lowest graphics tier, with reduced transparency or forced colours, without WebGPU and after a lost device, the page's own SVG and CSS wheel is drawn, in the same place.

The light of the pass leans toward the sun, or the moon at night (`key-light.ts`, #2414): straight up is the middle, and it swings at most 65° to the side the sun is on, never below. Indoors, in Studio and wherever there is no sky to see, it goes back to its rest, above and a little to the left, which is where the stylesheet's light always is. Only edges show the difference. A flat face keeps its level whichever way the light stands, so a part drawn by CSS and one drawn by the GPU still match side by side. Baked HUD plates turn their highlights in steps of 6° and hold still between them.

It has two layers:

- **The renderer** (`primitives.ts`, `theme.ts`, `wgsl.ts`, `gpu.ts`, `retained.ts`) uses no DOM. It takes a list of primitives (`panel`, `cavity`, `keycap`, `grooveLed`, `pinholeLed`, `knob`, `metalToggle`, `fader`, `roller`, `paintChip`, `aperture`, `sceneWindow`, `touchGlass`, and the `wheel`, which has a pass to itself), the active #1351 build and the scene's HDR picture before tone mapping. It draws over the finished frame. Cavities have walls and a shadowed floor. Keycaps sink into their sockets when pressed. LEDs in milled grooves and pinholes light the walls around them. Knobs are spun metal and paint chips have lacquered finishes. A toggle is an opaque collar with a bat sized as the CSS draws it, lit only by the studio light, so a bright light beside it never shows through it or in it. Its bezel stays dark when off and glows emerald only when on. A studio light in front of the screen sets a lower limit on the light the hardware gets. It is set against the display's white rather than the scene, so over a dark street or a dark neon podium a Vermilion key stays vivid and Jade or Purple resin keeps its colour from the light it scatters back. At the engine's usual exposures this studio key sets the level in most frames, daylight included. Only a scene whose mean light is brighter than it takes over. The studio key also puts a highlight on bevels and on each cap's top edge, so a row of dark caps reads as separate caps. Translucent builds (Prism Poly, Atomic Jade, Atomic Purple) refract the world through their bevels using Snell's law, with IOR 1.49 for the resins and 1.52 for smoked glass. Colour separates only on steep rims, never across a flat face. Light is absorbed with thickness by Beer–Lambert, with coefficients taken from the CSS resin colours. A circuit board with brass standoffs sits inside the resin. Smoked apertures (OLED wells, readouts) stay dark over any scene so their legends read. The radial wheel's hub is smoked too, but clear enough to make out the street behind it. Scene windows present the picture and touch glass refracts and frosts that same picture over the window. On the pedals a narrow polished edge catches overhead light. The tint at the heel spreads across the face under pressure. Every surface reflects the scene just beyond the edge it faces, so a streetlamp or a siren next to a panel lights that panel's rim. Direct rendering uses the picture’s exposure and display transform (`glow.ts` `DISPLAY_TRANSFORM_WGSL`). With nothing to draw it records no pass. Separate pipelines shade panels, wells, keys, lamps and other controls. Consecutive instances of each kind draw together in their original paint order. A powered guide sends light into a quarter-resolution texture. Each receiving material samples it before tone mapping, so a gasket can block it and a bevel can concentrate it.
  - Stable hardware keeps two full-resolution textures, one for surface colour and coverage and one for refraction direction and transmission, a transient `depth16unorm` Early-Z occlusion attachment (`hw-ui-occlude`) discarded at the end of `hw-ui-bake`, plus an `rg11b10ufloat` (when renderable, else `rgba16float`) incident light-guide target (#1613, #1673). Together they take about 20 MiB at 1080p. A size, case or material change rebuilds the surface; adding or removing controls inside an unchanged case diffs order-preservingly with lamp-centred guide bounds and skips `hw-ui-guides` when no emitter changed, while non-overlapping controls batch by material family in exact painter's order. `BAKE` WGSL `override` specialisation strips unused live scene/pyramid probes and dead-ends shadow margins during retained bakes. Exposure changes affect only the live light. A moving switch updates the area around both its old and new positions, including nearby edges that receive light. Steady HUD plates composite straight onto the main swapchain via scissored premultiplied blending (`fsCover`, using continuous half-pixel-offset bilinear frosted diffuse probes and zero secondary WebGPU canvas), while the report console yields to CSS (`adapter.setActive(false)`) and stays out of F8 captures, with `coverLayout` and `coverBlendLayout` bind groups cached by `GPUTextureView` (#1493, #1613). The map and status plates have separate bounds. The Settings rail keeps its sockets fixed through handoff, selection and presses. The frosted surface softens the street, while the polished rim reflects it sharply. In daylight the live light displaces some of the studio fill. The blend approximates linear light.
  - Scene windows, spectrum lighting, spun bezels, the glass of the pieces up in play (`data-vx-glass`) and controls with moving metal reflections use the direct path. Only this path allocates the scene pyramid. It builds up to six levels of a quarter-size mip pyramid and shades the controls from the current frame.
- **The adapter** (`dom.ts`, `mount.ts`) finds parts inside `data-vx-surface="hardware"` roots that set `data-vx-gpu-ready`. A part is either an element with `data-vx-hw="<role>"` or an element with one of the kit's classes: `.vx-craft-key`, `.vx-hw-key`, `.vx-machined`, `.vx-craft-led`, `.vx-craft-module`, `.vx-craft-well`, `.vx-fader`, `.paint-swatch` and the others in `CRAFT_ROLES`. A module and its well take their colours and height from the kit's own tokens, so the pass draws the same plate, screws and pocket as the CSS. Dialogs, the glass window with its walnut cheeks, and `.vx-craft-swatch` chips stay CSS: a dialog lies above the canvas, and the others hold pictures the pass cannot see. `data-vx-hw="none"` leaves a part to the CSS. Layout rects, overflow clip chains, and live state (`:active`, `aria-pressed`, `aria-selected`, `aria-checked`, `aria-current`, range values and scroll) are retained across frames and invalidated only by `ResizeObserver`, hardware-scoped `MutationObserver`, scroll, resize, the HUD scale event, and pointer/input/key transitions, performing zero per-frame `getComputedStyle`, `currentCSSZoom` or layout-rect reads during steady play (#1493, #1880). A root's parts are read the first time a layout pass finds it visible, so a closed panel costs nothing, and a text swap or an attribute written with the value it already had re-reads no parts. A root is drawn only when the canvas holds all of it, so a rail beside the canvas or cut by its edge keeps its CSS whole. A part moved off the canvas, such as a closed drawer, is skipped. A part is cut by every box above it that clips: the paint selector's sideways swatch grid (`.paint-chips[data-paint-grid]`) and family keys, `.vx-scroll`, and any ancestor whose computed overflow clips. A swatch scrolled wholly out of view is not drawn. The adapter then sets `data-vx-gpu="1"` on each root it draws. `css/hardware-gpu.css` then removes that root's painted fills, borders, shadows and blur, and nothing else. Text, inputs, focus and layout stay in the DOM.

The pieces up in play (`data-vx-glass`: minimap housing, health, stars, weapon strip, mission strips and the tachometer's face) are smoked glass over the live street, so a list that holds one skips those retained textures and is drawn straight from the scene's pyramid every frame. That costs about 0.03 ms at 1080p on an RTX 4090 (`engine/test/hw-ui-budget.mjs`, `play-hud-glass`), and `engine/test/hud-glass.mjs` reads the frames back.

The CSS hardware is always the first paint and the fallback. Crawlers, browsers without WebGPU and visits before the engine starts all see it. The pass never mounts or compiles pipelines under `prefers-reduced-transparency: reduce`, under forced colours or on the lowest graphics tier (`min`), and in browsers `mountHwUi` defaults to lazy per-variant compilation (0 pipelines at init, compiling only needed active theme/material pipelines sequentially 1-at-a-time while keeping the CSS fallback active until ready, #1573). On the SF page it is mounted behind the loader as the `hw-ui` warm-up provider and `prewarm()` compiles every variant the current theme can ask for on either path (retained bake and direct), so no hardware-UI pipeline compiles in play (#1736). Prewarm and the lazy queue share one build per pipeline, prewarm waits for every build to settle before it reports a failure, and a mount whose device was lost while it compiled is never published: on an iPhone the lazy ones took 22 to 939 ms each, at the times of its 242 ms and 2140 ms stalls. A tier raised to `med` in play still compiles lazily. It also removes `data-vx-gpu` when its pipeline fails or the device is lost. BayOS and the full-screen World Map (`data-vx-surface="software"`), and everything inside them, are never drawn by it. The pass aims to cost no more than 0.6 ms a frame at 1080p. Selected frosted keys reflect more ambient light than their neighbours, even with the lighting switched off. Run `node engine/test/hw-ui-budget.mjs` on a GPU host with `timestamp-query` support to verify the 0.60 ms p95 budget across idle composition, active key/fader interactions, Settings tab transitions, full-panel opens and the open weapon wheel (whose picture pyramid, own pass and softened background it also times apart) alongside zero idle rebakes, bit-for-bit partial round-trip parity, resize recovery and `device.lost` recovery (#1673), or `node scripts/ui-gpu-budget.mjs PATH_TO_SF_BUILD` against a full SF build. `node engine/test/hw-ui-gpu.mjs` checks the rest without a GPU: the primitive layout against the WGSL, the uniforms, every #1351 option's material against the CSS tokens, the WGSL itself with naga when it is installed, the renderer (including lazy per-variant compilation, `BAKE` specialisation, Early-Z occlusion, order-preserving retained diffing and material batching) on a stand-in device, `main.ts` tier gating, and the adapter on a stand-in DOM.

## Workbench specimens

Interact with the shared hardware specimens in Studio. Each one updates in place when you change the hardware finish. In **Mobile** view, the touch lenses come first, followed by **Compact Tachometer & HUD** and **Mobile Switches & LEDs**. To save a build, open **Themes** and choose **Finish & Fittings**. [UI Kit](https://voxels.world/studio/ui-kit)

### Keycaps and hardware LEDs

**Start** and **Drive out** are action keycaps. **Radio** is a latching key with its static legend above a green emitter. Its milled socket remains visible when the emitter is off. The **Monitor** pushbutton uses a round glass lens and **Headlamps** uses a machined bat-handle switch.

### Tachometer and telemetry

The shared driving tachometer covers 0–9 thousand revs per minute with a spring-damped needle, cyan N₂O crown, redline and recessed gear and speed readouts. The telemetry tray has ten health segments, a five-star Wanted pod and a 2:1 map using the game's street data.

### Curated paint matrix

Choose a paint family, then a shade and one of six finishes. The workbench uses the same catalogue, shade chips and finish selector as the garage. In WebGPU mode, the hardware pass draws the recessed trays, the catalogue colours and the themed keycaps together. The **Factory** reset belongs to surfaces with a car’s stock finish, so the workbench omits it.

### Faders and rotaries

Move the slotted **Time of day** fader or turn the stopped **Time offset** dial to change the OLED clock. The **Scroll** roller adjusts the street preview. It responds to arrow keys, drag and the mouse wheel when focused.

### Mobile capacitive glass

WebGPU draws a waterfront with a suspension bridge and piers in Desktop UI. Mobile UI looks down a residential street lined with bay windows, with two cable cars on its tracks. Use the roller or steering buttons to move the camera. The same scene feeds the glass refraction and frosted blur. CSS Lite places the lenses over a street capture. Press **Boost**, the steering arrows, **Drift**, **Brake** or **Gas** to try their press states and see the gauge react.

### Overlays and menus

Choose **Overlays & Menus** in the desktop rail, or search for the menu. The specimen opens a native dialog with keyboard focus and closes from **Close** or **Escape**.

## The accessibility floor

Every part must meet these, plain and live:

- A real HTML control underneath, so it works with a keyboard, a screen reader and no script. Names, roles, states and keys come from the HTML. The WAI-ARIA practices are the reference for keys and roles.
- Every state lives in the markup or the control (`aria-*`, `disabled`, `checked`), never only in script.
- The canvas is `aria-hidden`, takes no pointer events and is never focusable.
- Focus is visible: a 2 px `:focus-visible` outline, and a live key's ring frames its whole solid.
- Contrast: body text 7:1, quiet text and legends 4.5:1.
- Hit targets are at least 11 voxels (44 px) tall.
- With `prefers-reduced-motion`, nothing travels: builds and breaks become a short change of scale in place, and keyboard-driven changes never animate.
- At 390 px wide nothing is cut and nothing scrolls sideways. A long Ukrainian label must fit or wrap.
- A native select fills the box it is given and ends a long choice in an ellipsis; it never widens a grid cell or a phone-wide column, in WebKit either.
- On a slim page (`data-vx-look="slim"`) tab seats share the tray's width, and each legend sits above the seat's indicator strip, clear of its descenders.
- Voxel lettering keeps its words in the DOM, selectable and findable like any heading.

## Building a part

A part is a definition object passed to `define`, or added to `components`. `engine/kit/src/components/kbd.js` is a short complete example; the checkbox (`checkbox.js`, `css/checkbox.css`) is the one to hold a new part beside.

```js
export const thing = {
  name: 'thing',
  selector: '.vx-thing',   // the element becomes voxels; its box is the model's box
  pad: 7,                  // voxels of canvas round the element, for height, shadow and halo
  build(live, m) {},       // make the model from the element as it is now
  pose(live) {},           // before each drawing: move parts from springs
  step(live, dt) {},       // each frame while moving; return true to keep going
  bind(live) {},           // once: listeners; return a function that removes them
  plain(el, on) {},        // the same behaviour with no voxels
};
```

Omit `build` for a part that only adds behaviour. Inside `build`, `m.part(name)` gives a `Part` with `box`, `slab`, `carve`, `plot` and `text`; take every depth from `live.look` (`rise`, `travel`, `well`, `slab`, `float`, `dialog`, `groove`), never a number; use only the kit's materials, so a theme can recolour them.

Before writing one, decide what real object it is. BUILDING.md has the five tools (key, surface, groove, well and float, plus "none") and a settled table of which tool each part uses. The short version:

1. Reach for "none" first. A part that is only words gets no voxels.
2. Only what can be pressed stands up. One main action per group.
3. Light means something: accent for acts or on, warm for structure, green for done, red for failed.
4. One mechanism everywhere: something pressed is the keycap (`cap()` on `ring()`), something that slides is a knob in a bezelled slot.
5. Write the plain HTML and CSS first, then the voxels.

A new part owns its script in `engine/kit/src/components/`, its sheet in `engine/kit/css/`, and, if it has behaviour, a check in `engine/kit/tools/parts/`. Then:

```sh
cd engine/kit
node tools/css.mjs                       # rebuild voxelmorphism.css after a change in css/
PORT=5989 node tools/part.mjs thing      # shoot the part's page every way; read shots/parts/thing/sheet.png
PORT=5989 node tools/parts.mjs thing     # the harness and the part's own check
```

## The package and the site

`engine/kit/package.json` names the package `voxelmorphism` (MPL-2.0) and exports:

| Export | What it is |
| --- | --- |
| `.` | `browser/kit/src/index.js`, the browser modules |
| `./browser` | `browser.mjs`, whose `copyModules(out)` writes the kit, the engine renderer modules and the showcase desk into a folder, with types stripped from `.ts` files |
| `./voxelmorphism.css` | The plain stylesheet |
| `./fonts/*` | IBM Plex and the Vox faces, each with its `OFL.txt` |
| `voxelmorphism/trim-css` | `engine/kit/tools/trim-css.mjs`: `trimHardwareCss()` cuts the hardware sheets down to the rules one page's markup uses, for a page that carries its CSS itself (zahynailo.dev's front page) |
| `voxelmorphism/hardware-theme` | The hardware finishes and options (`src/core/hardware-theme.js`), for code that runs without a page. `linkWithFinish` puts the saved finish on a link to another site, and `takeFinish` keeps the one a page was opened with. |

`npm pack` in `engine/kit` runs `browser.mjs` (the `prepare` script) and packs the same modules as plain JavaScript.

The site depends on the kit as `"voxelmorphism": "file:../../engine/kit"` in `services/site/package.json`. `buildKit` in `services/site/generator/kit.mjs` builds only what the site uses:

1. `copyModules` writes the kit into a temporary folder.
2. `PARTS` lists each part the site uses, keyed by its exported name, with its script in `src/components` and its sheet in `css/` (either may be `null`). The build rewrites the kit's `components` list to those names, drops the other component imports, and fails if a listed part is missing from the kit.
3. esbuild bundles and minifies the kit and the renderer into `vendor/village/` with shared chunks. The kit's showcase desk is left out.
4. The stylesheet is rebuilt from `_kit.css` plus the sheets the chosen parts need and the always-needed `SHEETS`. Only the IBM Plex Latin, Vox Text and inlined font faces are kept, and each font file is copied with its licence.

`services/site/test/kit.test.mjs` fails when a page uses a `vx-` class that the tailored stylesheet does not style. The fix is to add the part to `PARTS`.

## Check a change

```sh
cd engine/kit
PORT=5989 node tools/serve.mjs          # the showcase at http://127.0.0.1:5989/kit/showcase/
PORT=5989 node tools/links.mjs          # every showcase page loads
PORT=5989 node tools/default.mjs        # which renderer draws in each case
```

[HILL.md](https://github.com/voxelwright/voxelwright/blob/main/engine/kit/HILL.md) lists the full set of gates and how a change to the look is judged. Run `npm test` in `services/site/` for the tailored build. Visual changes follow [DESIGN.md](https://github.com/voxelwright/voxelwright/blob/main/DESIGN.md).
