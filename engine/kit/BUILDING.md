# Building a part

How to add a part to the kit, for a person or an agent. It says what the lit look is made of,
which tool each kind of part uses, how a part's files fit together, and what every part must do.
Read it once before your first part. Run commands from `engine/kit` with the showcase server up
(`PORT=5989 node tools/serve.mjs`), and open the parts at `http://127.0.0.1:5989/kit/showcase/parts/`.
The overview is in the guide: [The kit](../../guide/kit.md). The rules every part obeys are in [SPEC.md](SPEC.md).

## 1. What this is

Voxelmorphism turns plain HTML controls into small solids of voxels, lit by one light. The page
works with no script; the voxels arrive on top and nothing moves when they do.

The look is **lit**: one system of depth and light (`defineLook('lit', …)` in `src/looks/lit.js`).
It follows from a few choices, each with its reason:

- **One surface per region, not a card per block.** A page where every block has its own raised
  card reads as overused cards. Separate content on one surface with grooves and wells instead.
- **Keys are backlit.** What you press stands on a ring of light that flares when it goes down.
- **Only what is destroyed shatters**: a toast dismissed, an attachment removed, and voxel
  headings, which are there for play.
- **Skeuomorphism on voxels, not minimal voxels.** A part is a real object: a keycap, a slide
  switch in a bezel, a row of lamps in a slot, a panel bolted down. Section 2a says how.

## 2. The five tools, and "none"

| Tool | What it is | Use it for | How |
|---|---|---|---|
| **Key** | A cap standing on a ring of light. The light lies on the surface round its foot and flares when the key goes down. | What you press to make something happen. | `ring()` under a cap; see `key` in `src/looks/lit.js` |
| **Surface** | One slab. | One per region (a window, a panel, a dialog). Never one per block of content. | `.vx-card` |
| **Groove** | A thin channel cut into the surface, with light in it. | Parting what is on one surface: header from body, a sidebar, a quote's rule, the mark of the current row. A few per screen. | `.vx-groove` |
| **Well** | A hole a level below the surface, lit from its rim. | What you put something into (fields), and at most one thing per screen that is read as set apart (a log, code). Tracks and trenches things slide or fill in. | `hole()`; `.vx-recess` |
| **Float** | A slab above everything, on a light that says what it is. | What appears for a moment: a menu, a notice, a popover. | see `notice` in `src/looks/lit.js` |
| **None** | Words and pictures on the surface. | Most of what a page holds. | plain HTML and CSS |

Rules that follow, each with its reason:

1. **Reach for "none" first.** A part that is only words (a breadcrumb, a label, a table) gets no
   voxels. A box round every block is the fault to avoid.
2. **Only what can be pressed stands up.** Height says "press me". Keep badges and passive tiles flat. An inline
   keyboard legend depicts the physical key it names and stays out of the tab order.
3. **Light means something.** Accent (`light`): this acts, or this is on. Warm (`light-warm`): the
   room's own light, structure only. Green (`light-go`): done, live. Red (`light-stop`): failed,
   destructive. Never a light for decoration, never a new colour.
4. **One main action per group** (`data-vx-kind="main"`: the accent cap). Everything else is an
   ordinary key. `data-vx-kind="danger"` is an ordinary cap on a red light.
5. **Keys depress. Nothing shatters unless it is being destroyed or is there for play.** Use
   `live.play('crumble')`.
6. **Words are words.** Body text is the text face (`--vx-font`). Only legends on keys use the
   key face (`--vx-key-font`). Never set reading text in a pixel face.
7. **The cubes show.** Every face is visibly made of cubes; that is the material. Do not add any
   other texture, and do not hide the cubes.
8. **State is shown one way everywhere:** on = full of the accent's light; current = an accent
   groove beside it or a key level with the surface in a trench; focus = the part's own light
   brighter (a well's rim turns to the accent) plus the browser's focus ring where there is no
   light to brighten.

## 2a. A part is an object

Ask what real thing this control is, and build that thing out of cubes. Not a picture of it: the
thing, at the scale of a hand, with the thickness, the edges and the mechanism it would have.

| What it is | The device | How |
|---|---|---|
| What you press | A keycap: a body and a top one voxel smaller all round, on its light | `cap()` on `ring()`. Every cap in the kit is drawn by `cap()`; never draw one with `slab()` |
| What slides | A knob in a slot, the slot in a bezel that stands a voxel proud; ridges on the knob to grip | `bezel()` round `hole()`; see the switch in `src/looks/lit.js` |
| What fills | A row of lamps in a slot, each two voxels of light, a voxel apart; one that is not lit is a dark stud | see `bar` in `src/looks/lit.js` |
| What shows a state | A lamp in a collar | `.vx-lamp` |
| What you type or read in | A window cut into the panel, lit from its rim | `hole()` with a light for its wall |
| A region | A thick panel, bolted down at its corners | `.vx-card` (bolts come by themselves on a large one) |
| What appears for a moment | A plate above everything, on its light. A plate, not a keycap: its top has no step | `ring()` and `slab()` |

Rules for objects:

1. **One mechanism, used everywhere.** If your part has something you press, it is the keycap.
   If something slides, it is the knob in a bezelled slot. Do not invent a second kind of key.
2. **Steel is for hardware:** bezels, bolts, collars, studs, and anything switched off. It never
   carries words.
3. **A bezel only where something moves in a slot.** A window you type in has no bezel; its edge
   is the panel's own.
4. **Thickness is part of the object.** Take every depth from `live.look` (`rise`, `travel`,
   `well`, `groove`, `slab`, `float`, `dialog`), never a number: the look sets how thick things
   are, and it changes.
5. **Words stay words.** An object's legend is still real text laid on its face, and a part that
   is only words (rule 1 of section 2) still has no object at all.

## 3. Which tool each part uses

Use the [parts catalog](showcase/parts/index.html) to find the working example for each
part. Open its HTML for the control and its states. The [deploy panel](showcase/lit.html)
shows the core parts together, including the switch, field, tabs, meter and pointer.
The [lettering specimen](showcase/parts/lettering.html) also shows the material blocks.

Use logical properties so parts follow the reading direction. In the [direction specimen](showcase/parts/direction.html),
compare the two layouts and record any part that still fails to mirror.

When adding a specimen, link it in the appropriate family list in the catalog.
Run `python3 tools/specimen-index.py` to check the index from a fresh checkout.

## 4. How a part is made

A part is these files:

```
src/components/<name>.js     the part
css/<name>.css               its CSS: layout and the plain version (tools/css.mjs puts it in the kit's one stylesheet)
showcase/parts/<name>.html   its own page
tools/parts/<name>.mjs       (if it has behaviour) a check with real input
```

Copy the checkbox: `src/components/checkbox.js`, `css/checkbox.css`, `showcase/parts/checkbox.html`.
It is the example to hold yours beside. Read `src/looks/lit.js` for a key, a well, a trench that
fills, a switch, a float, and `src/core/light.js` for the helpers.

A part with "none" as its tool has no `.js` file unless it needs behaviour. For behaviour without
voxels, omit `build`: such a part gets no canvas and no model, and it may sit on the same element
as a part that draws (a context menu on a recess). Put its wiring in `plain(el, on)`, and supply
`bind(live)` too when it needs the stage.

The kit's one stylesheet, `voxelmorphism.css`, is made from the files in `css/` by
`node tools/css.mjs`. **Never edit it by hand.** Run the tool after you change a file in `css/`;
a page then needs only the kit's stylesheet. A part that is not yet in `components` in
`src/index.js` is registered by its own page (`show(part)` in `showcase/parts/parts.js`).

Things that exist and should be used, not written again: `.vx-aloud` (words for a screen reader
only); `place`, `anchored` and `slabOnLight` in `src/components/popover.js` (anything that floats
by a trigger); the kit's own parts (`.vx-button`, `.vx-well`, `.vx-groove`, `.vx-lamp`,
`.vx-recess`, `.vx-tabs`, `.vx-check`, the menu, the dialog, the popover). Read
`showcase/parts/index.html` for the whole list; each part's file opens with a comment that
describes it, usually with its markup.

```js
export const thing = {
  name: 'thing',              // unique
  selector: '.vx-thing',      // the element that becomes voxels; it is measured, its box is the model's box
  pad: 7,                     // voxels of canvas round the element: room for height, shadow and halo
  glowRadius: 3, glowStrength: halo(0.05),   // only if something in it glows
  build(live, m) {},          // make the model from the element as it is now
  pose(live) {},              // before each drawing: move parts from springs
  step(live, dt) {},          // each frame while moving; return true to keep going
  bind(live) {},              // once: listeners; return a function that removes them
  plain(el, on) {},           // the same behaviour with no voxels: on(target, type, fn), on.watch(...)
};
```

`live`: `el`, `W` and `H` (the element's size in voxels), `vx` (px a voxel, 4), `theme` ('day' or
'night'), `look`, `state` (yours), `spring(name, x, k, c)`, `label(node, () => z)` (keeps a DOM
node on a face as it moves), `faceZ` (the height of the face the element's box lies on),
`well` (set by `hole`), `play('assemble' | 'crumble', partNames, opts)`, `invalidate()` (draw
again), `rebuild()` (the element changed), `glowStrength` and `glowRadius` (set in `pose` to make
light answer).

`m.part('name')` gives a `Part`: `box(x, y, z, w, h, d, material)`, `slab(..., cornerStep)`,
`carve(x, y, z, w, h, d)`, `notch`, `text(str, x, y, z, depth, material, scale, font)`,
`plot(x, y, z, material, birth)` and `grow(amount, dt)` for things that fill, `tx ty tz` (its
pose, in voxels), `hidden`, `grounded = false` for a part that moves or does not rest on the page,
`sunk = true` for a part below the surface.

Space: x right, y down, z toward you; the surface is z = 0. A voxel of height shifts half a voxel
right and down on screen, so you see a solid's left and top sides, and its shadow falls right and
down. The light is upper left.

Depths come from `live.look` and are never written as numbers in a part. In the lit look a groove
is 1 down (`groove`), a well 4 down (`well`), a panel 5 thick (`slab`), a key stands 6 (`rise`)
and goes 4 down when pressed (`travel`), a float 6 (`float`), a dialog 7 (`dialog`). The default
look's values are `BASE` in `src/core/look.js`.

Materials: `chalk` (the surface), `key` (an ordinary cap), `enamel` (the main cap), `floor` (the
bottom of a well), `slate` (trays, trenches), `gasket` (cover joints and key sockets), `steel`
(hardware and switched-off controls), `ivory` (a knob), `lens` (an unlit lamp window), `ink`,
`light`, `light-warm`, `light-go`, `light-stop`. No new materials and no colours of your own:
a theme recolours these, and yours would be left behind.

Helpers (from `src/core/light.js`): `ring(part, x, y, z, w, h, material, cornerStep)`,
`cap(part, x, y, z, w, h, depth, material)` (a keycap), `bezel(m, x, y, w, h, { by, mat })`,
`hole(live, m, { x, y, w, h, depth, wall, floor })`, `halo(strength)`, `byTheme(live)`,
`warmth(live)`, `lightName(el, fallback)` (reads `data-vx-light`), `kindOf(el)` (reads
`data-vx-kind`). Motion (`src/core/motion.js`): springs `PRESS`, `RELEASE`, `SLIDE`, `CALM`.
Sound: `cue('press' | 'release' | 'tick' | 'slide' | 'done' | 'failed')`. Small glyphs:
`src/core/icons.js`; draw one of your own the same way, as rows of `#` and `.`.

CSS: sizes in voxels, `calc(var(--vx) * n)`, so every edge lands on the grid. A control you can
press is at least 11 voxels (44 px) in its target. Colours only from the tokens (the lit look's
block begins `[data-vx-look="lit"]` in `css/_kit.css`). The plain version
(`:not([data-vx-live])`) must be usable and take exactly the same box: it is what a browser with
no renderer, or a page with `data-vx-plain`, shows.

Shared files (`css/_kit.css`, `src/index.js`, `src/looks/lit.js`, `src/core/`, `src/engine.js`)
change every part at once. Change them on purpose, and run the gates in [HILL.md](HILL.md) after.

## 5. The floor: what every part must do

- A real HTML control underneath (`button`, `input`, `a`, `dialog`, `details`, `popover`), so it
  works with a keyboard, a screen reader and no script. Radix's and the WAI-ARIA practices' lists
  of keys and roles are the reference for what not to miss.
- Every state is in the markup or the control (`aria-*`, `disabled`, `checked`), never only in
  script. Changing it from code redraws the part.
- Focus can be seen. Contrast: text 7:1 on its surface, quiet text and legends 4.5:1.
- `prefers-reduced-motion`: nothing travels; states change at once.
- At 390 px wide nothing is cut and the page does not scroll sideways. A long word or a
  Ukrainian label ("Розгорнути на сервері") must fit or wrap.
- The first frame answers the hand. Nothing moves that was not asked to. At rest nothing runs.
- Use made-up names for people and sample content (harbor-api, fogline, Mina, Ada).

## 6. How to work

1. Read this, the checkbox's three files, and the parts of `src/looks/lit.js` nearest yours.
2. Write the part. Start with the plain HTML and CSS, then the voxels.
3. Its page shows it first **in use** (a few lines of a believable product), then **every state**.
4. Run `PORT=5989 node tools/part.mjs <name>` and open `shots/parts/<name>/sheet.png` yourself
   (`PORT=5989 node tools/parts.mjs <name> <name>` runs the harness and the checks of several).
   Fix what it prints, then what you see: the largest fault first. Hold it beside the checkbox's
   sheet.
5. Press it: write `tools/parts/<name>.mjs` (copy the shape of `tools/lit-hand.mjs`: a real mouse
   and real keys through Playwright, `ok` or `FAIL` per line, exit 1 on a failure) and run it.
6. If it has legends on keys, run `PORT=5989 node tools/crisp.mjs showcase/parts/<name>.html`.
7. Report what the tools printed on their last run, what is not done or not checked, and any
   change a shared file needs.
