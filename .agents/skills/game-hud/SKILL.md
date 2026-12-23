---
name: game-hud
description: "Controls over 3D play (tools, prompts, auto-hide, touch sticks, keeping character clear). Load before editing play-hud, realm-ui, or input."
---

# Game HUD

Version 9, 2026-12-22 (#2437: one glass family in play; version 8, 2026-12-22, #2407: one weapon to a bay; version 7, 2026-11-27, #140: touch driving schemes; version 6, 2026-11-26, #75: the Make bar dismissible, no Back or Seat key over play, Settings in sections, the first view slim; version 5 the slim Voxelmorphism v1 in-play HUD; version 3 2026-11-24 the pie wheel; version 2 2026-11-22 for #450, version 1 read 2026-11-21). Scope: the controls over a third-person realm in a
browser, on a desk (keyboard and mouse, pointer lock) and on a phone (touch, upright and on its side). It does not
cover menus (the Sky panel open is one: what it covers is measured and said, not failed), the first view or the
kit's own look (`engine/kit/SPEC.md`, `DESIGN.md`).

**Direction (owner, November 26):** the in-play HUD stays voxelmorphic — built from real lit WebGPU voxels rather
than flat CSS glass — by refining the kit itself into a compact, low-profile hardware tier (`slim` look,
`engine/kit/src/looks/slim.js`): `--vx: 2px` on HUD keys and `--vx: 3px` on the Settings enclosure, 3-course floating
keycaps with 1.5-voxel press travel, translucent smoked polycarbonate (`transmission: 0.14–0.15`) with Fresnel rim
gleam, deep cobalt enamel (`transmission: 0.06`) on primary/active actions, and a hollow stepped octagonal voxel
thumbstick gimbal with backlit compass ticks and a sculpted concave voxel cap. Layout stays lean and contextual: Credits
moves out of HUD corners (both first view and play) into the Settings panel's keys, and Mapillary attribution moves out of the HUD and minimap into the Credits card; the Make composer expands into a centered composer only when opened (the earlier Nov 26 bottom-left `✦` Make mobile trigger and Car key were superseded on Dec 10–11 by #1333, which permanently removes `Make`, `Car`, and `Fly` from mobile on-foot HUD); mobile puts the minimap top-left, the hollow voxel thumbstick under the left thumb, compact
icon-led thumb controls bottom-right, and suppresses the redundant floating `Fly` banner.

**Cross-lane slots (November 26):**
- **Popups by touch (#1276):** nothing in the middle half across by the middle third down. Upright, `#notices`, the
  stunt panel and the phone toast share a left column from `safe-top + 134px`; on its side, the top band (a notice goes
  to the bottom edge while a toast or stunt score is up at the wheel). A new popup takes one of these and joins
  `test/hud-popups.mjs`.
- **Get in (#1277, `engine/page/hud-enter.ts`, `.act .drive`):** a `56×56` steering-wheel key in a second column left of
  the thumb keys, shown only within 2 m of a vehicle that is looked at. No pill or label floats over a vehicle. At a desk
  or with a pad there is only F / Triangle, plus one top-left line until the player has got in once
  (`test/enter-vehicle.mjs`, `test/hud-thumb-keys.mjs`).
- **On-foot bottom-left mobile zone (#1333 — supersedes Nov 26 `summon` / `Make` keys):** keep bottom-left completely unobstructed for the floating hollow movement thumbstick. `Make`, `Car`, and `Fly` are permanently removed from the mobile on-foot HUD; vehicle entry and world interactions use a single conditional right-arc octagonal lens (steering wheel near a vehicle, hand near an interactable, hidden at rest).
- **Touch driving schemes (#140, `engine/page/drive-touch.ts`, `.dt-cluster` in `[data-panel="living"]`):** one way to
  steer and one way to drive, never two at once (#75's stick steered and, with no pedal held, drove too). The left half of
  the picture turns the head while driving (`input.stickSide = null`), except with Slide, where it is a slide that steers
  across only. Settings → `Controls…` (touch only) opens the sheet (`#drive-controls`): Steer with Arrows (default) /
  Wheel / Slide / Tilt, Gas Pedals (default) / Auto, Driving keys Right (default) / Left, Key size, Key opacity, Steering
  sensitivity, Center tilt. `layout()` places every key from the bottom corners. Boost works only while the car is told
  to go, so it is never under the thumb that holds Gas: with Pedals it is the steering thumb's (above the arrows, wheel
  or tilt's Brake, or in the slide's corner), and Gas stands the cluster's whole height (`80×174` at Medium on its side)
  with Brake and Drift beside it; with auto gas it spans Brake and Drift in the driving cluster. Arrows `84×84`; the wheel a `150` px
  voxel wheel (`.vx-recess[data-vx-ring]`: rim, three spokes, hub, lit top stripe) turned as a whole. Keys shrink to fit: the clusters stay
  `>= 24px` apart, the driving cluster stays in the lower half at Medium (lower at Small, higher at Large), no key goes under 44 px (`test/drive-touch.mjs` checks
  every scheme, hand and size on four phone screens). A cluster is one pad: a thumb sliding from key to key holds the
  key it is on. Everything is let go on touch end or cancel, blur, the page hidden, or anything opened over the keys.
- **Top-right utility rail (`.drive-util`, #1333 refs 54/55):** `44×44` octagonal lenses, icon only: `Horn`, `Radio`
  (the waveform), `Cam`, `Exit` (a door and arrow), beside the phone key and Settings. On its side one row of six
  (Horn, Radio, Cam, Exit, Phone, Settings); upright two rows right of the docked tachometer (Exit, Phone, Settings
  over Horn, Radio, Cam: four abreast do not fit beside the minimap and the dial on a 390 px screen). `Repair` stays
  hidden while undamaged (Rule 8) and appears under the rail only when the car takes damage. No `Seat` key (#74).
  Drift is not lit at rest (#255); held, it shows pressed. `test/mobile-hud-craft.mjs` holds the rows.
- **The emote wheel (#1968, `engine/page/play-hud/emote-wheel.ts`):** a second wheel on the same hardware (`radial.ts`),
  held on J at a desk. By touch its `44×44` lens ends the top row on foot, left of Radio, and is there only while the
  body is free to do an emote (rule 8): standing, so not while the thumb stick is pushed. An open wheel closes when the body stops being free (walking, a knockdown, death). It and the weapon wheel put each other away. No pad button opens it yet.
- **Touch lenses (#1333):** every touch key is a clear box the size of its hit area with a `.hud-lens` child painted
  as the octagon (clip-path, backdrop blur, a hairline rim of gradients), never a clip-path on the key, so corners
  still take a thumb. No opacity under 1 on a key or its ancestors (it cuts the backdrop blur off): dim the key's
  children. Per-key chamfer and accent tokens (`--lens-c`, `--lens-accent`, `--lens-accent-on`) default inside
  `:where()`, so a key's own rule wins without an id in its selector.
- **The seat view (#255):** not offered unless the page is opened with `?seat=1`, and never on an upright screen (no
  `Seat` key, Cam and C skip it, V does nothing; turning the phone upright in the seat goes back behind). Upright its
  tall lens showed the dashboard over 60% of the picture; on a desk and on its side the car's flat gauge hood filled
  the lower picture and its A-pillar drew as loose cubes. `sf-hud.mjs` fails a Seat key or an eye put in the seat.
- **The phone opened while driving (#255, `phone.ts` `computeMobileDriveDock`):** by touch it keeps clear of the thumbs'
  keys, the keys along the top, the car's box and 48 px of road over it (`ROAD_AHEAD`): upright full width under the top
  keys, on its side the minimap's corner (minimap, speed, street name and YouTube player step aside) or the right, whichever is
  bigger. Docked low in the middle for the seat view, it covered the car from behind. `sf-hud.mjs` opens it at each size.
- **The phone key (#255):** a slim voxel key beside the gear (`play-hud.ts` adopts it when it is first seen), not a flat
  rounded one.
- **quiet at rest (#255):** the thumb keys rest only as faint as keeps their words 4.5:1 over white (rule 24; slate 0.74,
  Use's cobalt 0.93: at 0.22 Jump and Use vanished over a crosswalk), and the wand's key goes with ✦ and the car key.
  On a desk the tools' bank is in the HUD's face at 14 px on 3 px voxels, ending above Make.
- **Riding a thing not driven, on its side (#255):** its keys are a block two rows high from the right edge, Up over Down.
- **Cues by touch (#255):** a cue's key shows the touch key's picture, not its name (`[Chute] Parachute` said it twice).
- **YouTube mini-player (`[data-panel="radio-yt"]`) by touch:** the bottom corners are the thumbs', so it stands at the
  top left (in the minimap's place on its side, the minimap hidden meanwhile; below it upright), and the keys of that
  corner fit under it (`layout()`'s `below`: the steering keys, with Boost over short arrows or beside a smaller wheel
  and the slide's mark beside Boost, or when left-handed a driving cluster only as tall as two short rows). `sf-hud.mjs` counts it among the controls that must not meet; `sf-drive-touch.mjs` shows it over
  each scheme in both hands.
- **Desk size (#1184, refined #1376):** the HUD is laid out for a window 730 px tall and zoomed by `--hud-scale`
  (`hud-shell.ts`). The minimap uses a strict `2:1` aspect ratio with base height ~16% of 730 px (e.g. `234 × 117`
  or `220 × 110`, keeping height between 1/7 and 1/5 in `test/hud-scale.mjs`). Resize the whole HUD through the scale,
  never one panel by viewport units.
- **16:9 HUD (#1184, off by default):** on a wider screen `--hud-inset` brings the corner pieces to the edges of a
  16:9 band. It is a margin on each piece (the two lists beside the zoom rule in `play-hud.ts`), never on a root, so
  marks on the world and the crosshair stay put. A new piece anchored to a side joins its list.
- **A narrow desk window (#712, refined #1376):** with a fine pointer the minimap stays bottom left and the tachometer
  bottom right, so the minimap narrows with the window while preserving its `2:1` aspect ratio (e.g. `140 × 70` at
  390 px wide) to keep clear of the right-corner driving cluster; the street header sits inside the top of the frame.
  A browser check sized like a phone without touch emulation gets this layout, not the phone's (`test/intro-hud.mjs`
  checks the two apart in the intro's chase).

**Direction (owner, November 26, #75):** the Make bar opened must always have a way out by touch: a × key before the
line, a press anywhere on the picture (its click is swallowed, so it does nothing else), or Escape; each gives the keys
back to the world and brings the keys of play straight back. No Back (`<`) or Servers key over play: both live in the
Settings panel, shown only with **Experimental settings** on (owner, #2436); Backquote always goes back. The first view uses the same slim look as play (credits and lockers keys, the gear, the
panel, the EXPLORE hint as a smoked plate with the cobalt edge). The Settings panel is in sections that are always all
shown (tests press its controls by place): Time & weather, Graphics (with the resolution), and the keys that act; two
columns at a desk in play, one on an upright phone, columns on a phone on its side. `sf-hud.mjs` fails a section
missing, two panel controls meeting, a Back key in the HUD, a Seat key while driving, a Make bar that does not close, and a
first-view key not built slim. It switches street life off: a stopped car beside the body offers E over it.

**Direction (owner, November 22):** the wheel, as the lead recommended. It is what the page has with no switch;
`?hud=context` and `?hud=quiet` stay to compare. The wand is a tool: it is the wheel's last choice, and has no key of
its own with the wheel. (`?hud=classic`, the realm's keys as they were, was removed in #255 by the lead's decision: nobody
kept it up and its keys lay on one another. Asked for, the page has the wheel, and `sf-hud.mjs` checks that.)

**Direction (owner, November 24):** the wheel is a pie over the middle of the picture, as a game's buy wheel is
(`engine/page/radial.ts`): a dark disc of wedges, each with a white picture and a name, a ring round the middle, an
accent arc on the rim over the wedge pointed at. A click on the held key (or by touch a tap on the tool key) leaves it
open until a wedge is clicked; held, letting go picks the wedge pointed at, and a click while held picks too. It is
the same pie on a phone.

**Direction (owner, December 1):** the wheel is on Tab, always, as RDR2's is: hold Tab, point, let go. On a desk kin
tools share a slot (the owner's pick: Hammer, Charge, Big charge and Brick; Cannon and Rocket; Rifle and Laser; the rest alone), and Q / E or the mouse's wheel go through it while it is pointed at; a tap of Tab swaps back to
the tool held before, and a right click on a slot pins its tool so the tap swaps only among the pinned. E is the
world's (doors, cars, things) and never opens the wheel. A pad's LB opens it and picks. By touch the pie keeps one
tool a wedge (no Q, E or mouse wheel there). The realms' wheel moved to Shift+Tab. While it is open it is over the body: rules 1 and 2 hold for everything
else, and `sf-hud` reports the wheel as a menu.

**Direction (owner, December 10, #1328):** UI v1. HUD chrome is machined smoked glass (thin anodized housings, fine
chamfers, recessed bolts, milled grooves: `css/hardware-v2.css`, kit SPEC "Machined smoked-glass look") with one action
accent, Golden Gate Vermilion `#FF4F24`; mint-teal is for navigation and N2O only. Pieces stand `--vx-hud-edge` from the
edges (9 px of HUD layout, about half the old 14–18 px, ~13 px at 1080p), never inside the safe area. A piece shows
only while it matters (rule 8): health only when damaged within the last `10 s` or below `50%` (`createHealthVisibility`, refined Dec 11 below), wanted stars
while wanted, the weapon pod while armed (no `[TAB]`, no `ACC`). Missions, dispatch and stunts share the top-centre
`slot:event` banner (`eventBannerView`, `renderEventBanner`, `.vx-event-banner`). The speedometer reads `vw.speedUnit`
(`mph` by default) and `vw.showSpeedo` through `loadSpeedUnit` / `loadShowSpeedo`. The wheel grows to eight numbered
slots with the world blurred and single-player time slowed while it is open. `test/ui-gates.mjs` holds the tokens and
helpers.

**Direction (owner, December 11, #1333, #1376, #1378, #1383):** Wave 2 HUD hardware craft parity.
- **Health visibility refined:** show the razor-slim 10-segment health strip (`+` glyph on left, matching the exact height of the single-line weapon strip) **only when damaged within the last `10 s` OR health `< 50%`** (not `< 100%`).
- **Unified `2:1` minimap & clear driving corners:** Desktop, Mobile Portrait and Mobile Landscape share one uniform-border `2:1` minimap with the general street or cross-street header seated **inside** the top of the frame (never specific building numbers; `< 500 ft` GPS next-turn prompt while driving; zero `M` keycap). Desktop driving keeps top-left and top-right clear at rest (>95% open world); mobile driving docks the compact N₂O-crowned circular tachometer top-center-left beside the minimap so bottom touch pads stay clear.
- **Opacity tiers & theme propagation:** ~72% smoked polycarbonate for corner telemetry (`minimap`, `health`/`weapon`/`wanted`, `N₂O-crowned tachometer`), ~84% for momentary decks (`8-slot Radial Wheel` with visibly present unlit milled LED grooves on all 8 bays + dark smoked-glass center OLED, and `Quick Radio Head Unit` with static etched `⏻ RADIO` emerald LED keycap), and ~55% frosted smoked glass with zero opaque backing plate for chamfered octagonal mobile touch lenses. All live HUD bezels inherit the active 7-theme `Finish & Fittings` build (#1351 / #1360).
- **Mobile touch & Quick Radio:** keep `Make`, `Car` and `Fly` permanently removed; keep bottom-left open for the floating hollow stick; show one conditional steering-wheel/hand octagonal lens on the right thumb arc only when in range; wire the top-right live-animated `Radio` waveform (`|||`) octagon to tap-toggle power and press-and-hold to drop the Quick Radio deck (mirroring PC `Q` in-car / `N` on-foot and Gamepad D-pad Left tap / double-tap / hold).

**Direction (owner, December 22, #2407):** one weapon to a bay; this replaces December 1's kin sharing a slot, its Q / E
through them, and the pins. The wheel opens on the finished arsenal, in places that never move (`engine/page/weapon-roster.ts`).
Experimental things are a second page, only with their setting on. Never hide a finished weapon behind another. By touch a flick
from the tool key picks by direction, so aim new bays at the up-left arc first, where a right thumb goes. 3 and 9 o'clock
are the narrow bays: give them short things. `test/weapon-wheel.mjs` holds it.

**Direction (owner, December 22, #2414):** every graphics tier but Min gets the GPU-drawn HUD, the wheel included; Min keeps the
CSS. A wheel too heavy for Med is made simpler there, never sent back to CSS. So the wheel is drawn twice, by the hardware pass
(`hw-ui/wgsl/wheel.ts`) and by the page (`radial.ts`): a wall that moves goes in `hw-ui/wheel-shape.ts`, which both read, and a
change to the look needs both looked at. An emulated phone detects as Min: add `?quality=med` to see the glass on one.
`test/wheel-glass.mjs` holds the glass.

**One glass family (December 22, #2437, after the owner's "same polish pass" as the wheel):** every piece up in play is the kit's
`.vx-machined` housing with `data-vx-glass`; `DESIGN.md` has the rule. Practical traps:
- A pod's own radius, `clip-path` or border breaks it: the pass reads the chamfer from the kit's `--_c`, and drew square corners without it.
- Name the piece's own class before `vx-machined sm` (`ph-health vx-machined sm`): the checks and the field recorder name a piece by its first class.
- Touch keys in a strip take their 44 px from `--strip-key-h`. A `min-height` on the class beats one on `button`.
- Upright, mission strips, the stunt score and the dial's tags share one column. `test/mobile-hud-craft.mjs` puts them all up
  together, wanted: a new popup joins it.
- Over the canvas, judge contrast from the frame, not from CSS: `test/hud-glass.mjs` reads the pixels under each word.

Each rule says where it comes from. **Fetched** means the page was opened and the fact is from its text.
**Snippet** means it came from a search summary or a secondary outlet. **Unverified** means nobody opened a
source for it. Don't treat an unverified claim as a rule. Measure it in the realm.

## Rules

### The body comes first

1. **Nothing is laid over the character's box, in any state.** That covers standing, falling with arms out,
   under the canopy (choosing a tool is the exception, by the owner's direction of November 24). The box is `engine.playHud.body()`, a projection of the figure's
   corners. `engine/test/sf-hud.mjs` fails if any seen element meets it, kit canvases included. Kit canvases
   draw a key's solid up and to the left of its DOM box, so measure the canvas, not the button.
   *Source:* Apple HIG, Game controls: "reduce the amount of virtual controls that overlap your game content"
   (fetched,
   [game-controls](https://developer.apple.com/design/human-interface-guidelines/game-controls)). No source gives
   a clear fraction of the screen centre, so the box is measured, not guessed.
2. **Corners and edges hold the controls. The middle is the world's.** In the realm's third-person view the
   body touches the bottom edge in the middle at 1280 x 720, and sits left of centre on an upright phone. The
   bottom centre is never free. *Source:* tvOS layout insets content 60 pt top and bottom and 80 pt at the
   sides (fetched, Apple HIG layout JSON). The 90% title-safe and 93% action-safe figures are unverified.

### Choosing a tool

3. **Seven tools fit a wheel.** A radial menu holds about 3 to 12 items. Callahan et al. (1988) found pie
   menus 15% faster with fewer errors than linear menus, because each slice is big and near the pointer and
   direction is remembered by the hand (fetched, Wikipedia
   [Pie menu](https://en.wikipedia.org/wiki/Pie_menu), secondary to the paper). GTA V picks weapons from one
   (same page).
4. **Number keys stay.** A hotbar of slots picked by number or by touch is the PC norm (fetched,
   [Minecraft wiki, Hotbar](https://minecraft.wiki/w/Hotbar): "tapping on a hotbar slot with touch controls
   selects the item"). Apple: "Prioritize single-key commands" and use "the number keys for inventory
   categories" (fetched, game-controls).
5. **A wheel needs a route without aiming.** XAG 107 asks for any directional input to be available "through
   other means… (such as from a menu)" (fetched,
   [XAG 107](https://learn.microsoft.com/en-us/gaming/accessibility/xbox-accessibility-guidelines/107)). In
   Voxelwright: the numbers, the arrows and Enter, a click or a tap on a slot, and Escape to leave unchanged.
6. **Hold to open, and offer a tap that latches.** Holding and releasing is how console wheels work (RDR2:
   hold to open, snippet). GAG asks to "avoid / provide alternatives to requiring buttons to be held down"
   (fetched, [GAG full list](https://gameaccessibilityguidelines.com/full-list/)). In Voxelwright Tab held 180 ms
   opens the wheel and letting go picks the wedge pointed at (pointed at nothing, it goes as it was); a tap of Tab
   is the quick swap, so the latched route is the held tool's key (a click, or Enter on it), the tool key by touch,
   and a pad's LB, each of which leaves the wheel open.
7. **Time slowing while a wheel is open is reported, not confirmed.** For GTA V the evidence is a mod page that
   removes the slowdown. Ratchet & Clank comes from snippets, and Tears of the Kingdom is unverified (see
   [sources.md](sources.md)). Voxelwright stops the body (a solid input mode) but not the world.

### Prompts and auto-hiding

8. **Show a control only while it can do something.** Apple: "hide controls when an action isn't available or
   relevant" (fetched). In Voxelwright the parachute cue shows on a drop of a storey or more, the fly cue while standing and never
   flown, and the walk cue just after taking off. A cue goes once it has been used a few times. Riding (#11) is the
   plainest case: the keys of one on foot, the tool's key, the tools and the cues step aside (`html.riding`, set by
   `living.ts`), and by touch the thing's own keys (Down, Up, what it does once, Get off) stand where the
   thumb's keys stood, a kit key each. By touch the card of keyboard keys is not shown. While riding, the thing
   ridden is the body that nothing may cover (`parts()`), and `sf-hud.mjs` measures it riding a car and a
   hovering thing (`--ride-only` runs just that).
9. **A cue stands beside the thing it is about.** XAG 101 shows Fenyx's "Y Collect" over the character, outlined
   (fetched,
   [XAG 101](https://learn.microsoft.com/en-us/gaming/accessibility/xbox-accessibility-guidelines/101)). No
   source compares this with a fixed corner. Voxelwright puts cues beside the body's box, on the side with more
   room.
10. **Fold variants of one action into one key.** Apple: "Combine functionality into a single control… walking
    or sprinting… a single control" (fetched). The thumb's rising key is Jump on the ground, Chute in the air
    and Up when flying.
11. **Prefer a world signal to a HUD element where one exists.** Ghost of Tsushima has no waypoint marker or
    minimap on screen: "how can we keep people immersed in this world instead of just more compasses and
    mini-maps on the screen" (confirmed, the creative director interviewed by
    [Android Central](https://www.androidcentral.com/ghost-tsushima-creative-director-interview)).
12. **A minimal mode is a setting, not a loss.** Breath of the Wild and Tears of the Kingdom ship a Pro HUD that
    can be switched any time (snippet, Kotaku). RDR2 lets each HUD piece be switched (snippet). GAG: "Provide an
    option to turn off / hide all non interactive elements" (fetched).
13. **No source gives fade timings.** Voxelwright's quiet mode hides while the picture holds the pointer and five
    seconds after the last touch (`play-hud.ts` `idle()`, #459). These are numbers to tune by playing, not rules.

### Touch

14. **The stick is not drawn until a thumb is down, and comes where the thumb lands.** Apple: "consider hiding
    movement controls until a player touches the screen" and "show a virtual thumbstick wherever the player
    lands their thumb… use direct touch to pan the camera" (fetched). Call of Duty Mobile floats its stick by
    default, and locking it in place is a setting (confirmed, Activision blog). In Voxelwright the well is not drawn
    while it meets the body. A thumb on the body steers unseen: the thumb is the mark, and the body stays in view.
15. **Frequent keys near the right thumb, outside the move and look circles. Secondary keys at the top.**
    Apple: "Place frequently used buttons near a player's thumb, avoiding the circular regions where players
    expect movement and camera input to happen. Place secondary controls, like menus, at the top" (fetched).
16. **Sizes.** Apple: 44 x 44 pt for frequent controls and 28 x 28 pt at the least (fetched). Android: 48 x 48 dp,
    8 dp apart ([Android accessibility](https://support.google.com/accessibility/android/answer/7101858),
    fetched). XAG 107: 15 mm on a phone (fetched). Voxelwright's thumb keys are 44 px to hit (64 by 44), Use 52 (50 landscape), Shoot 58 (60 landscape, set left and higher in the thumb arc when a weapon is equipped, replacing Use alongside a 44 px Reload and 46 px Aim/ADS key),
    and `sf-hud.mjs` fails a key under 44 or larger than it needs (Use/Shoot 64, the others 48 tall).
17. **Press feedback that shows past the thumb.** Apple: "a visual press state effect, such as a glow, that they
    can see even when their finger is covering the control" (fetched). The kit's keys travel and their light
    changes on pointer down.
18. **Keep off the Home indicator and the Dynamic Island.** Apple, game-controls (fetched). Use `viewport-fit=cover`
    and `env(safe-area-inset-*)`. Headless Chrome gives `env()` as 0. `sf-hud.mjs` sets real insets with CDP
    `Emulation.setSafeAreaInsetsOverride` (works in Chrome 158).
19. **Let players move the keys, later.** COD Mobile's Custom Layout is "a mock HUD where you can drag, drop, and
    change the size and opacity of everything on-screen" ([Activision blog,
    2019](https://blog.activision.com/call-of-duty/2019-10/Getting-a-Grip-on-the-Call-of-Duty-Mobile-Controls),
    fetched). Fortnite's HUD Layout Tool is snippet. Not built in Voxelwright yet.
20. **Floating or fixed stick is contested.** Fireproof says "no floating d-pads". Others point to the lack of
    feel on any screen stick (snippet, pocketgamer.biz). Apple recommends floating. Voxelwright floats, so try it on
    a real phone.
21. **Most phones are held in one hand.** Hoober observed 780 people: 49% one-handed, 36% cradled, 15% two-handed
    ([UXmatters 2013](https://www.uxmatters.com/mt/archives/2013/02/how-do-users-really-hold-mobile-devices.php),
    fetched). That was browsing, not play, so don't stretch it.

### Access

22. **Everything by keyboard alone, and remappable.** XAG 107 and GAG (fetched). The wheel takes focus order,
    `aria-keyshortcuts` and an `aria-label` on its dialog.
23. **Less motion: the controls still come and go, without travel.** Apple: replace movement with fades under
    Reduce Motion (fetched). Voxelwright honours `prefers-reduced-motion` by dropping translations.
24. **Text over the picture.** XAG 101: at least 18 px at 1080p on PC (fetched). XAG 102: 4.5:1 contrast for
    standard text (fetched). Cues sit on a kit card, not on the bare picture.

## Found in Voxelwright (measured, November 21)

These come from `engine/test/sf-hud.mjs` and its pictures in `~/.village/engine/sf/hud` (the `boxes/` copies have the
boxes drawn on).

- **Measure a kit key by its solid, not its canvas.** The kit's canvas is the key's box plus 6 voxels of mostly
  empty pad all round. The solid stands up and to the left of the face by half its height (`--vx-face-z` × 0.5
  voxel). Counting the canvas flagged empty corners; counting the button alone missed the solid.
- **Measure the body in parts, turned as it faces.** A box square to the world was 1.7 times the figure standing
  and 3 times it in a fall. Under a canopy one box round the dome and the figure covers the empty space beside
  the lines, so the check uses three parts: figure, lines and dome.
- **Upright phone, third person: from behind the shoulder the body was where the left thumb rests.** Standing, it
  covered about x 64 to 171 and y 450 to 750 of 390 x 844, and the only clear place for a stick was above it
  (y ≈ 390). By touch the eye now stands further back and higher, over the body's middle (person.ts `BEHIND`:
  4.8 m back, 1 m up, 0.1 m left): standing, x 174 to 237 and y 478 to 680, between the thumbs, and the stick has
  room low on the left. On its side (844 x 390) the body is in the middle, x 407 to 452.
- **(Before November 24) Upright phone: no ring of seven keys fits.** Above the body it runs into the top keys, and beside it there is
  less than 200 px. The touch form of the wheel is a column that hangs from where the tool's key is (the key is not
  shown meanwhile, so the tool is not said twice), its names' left edges in one line, picked by sliding down. The
  thumb's keys step aside while it is open, so eight fit in one column. On its side it is a grid, two columns of four.
- **A tap's click lands where the column has just come.** Opened by a press on the tool's key, the first tool is
  under the finger, and the tap's click went to it and picked it. A tool is picked by a click only where it was pressed.
- **(Before November 24) Eight round a circle tight enough to read as one thing lay on one another.** On a desk the wheel is an ellipse
  1.9 times as wide as it is tall (115 px up and down).
- **The thumb's keys go in one column at the right edge.** A fall's arms-out box reaches 240 px from the left, so
  an arc round Use met it.
- **`env()` needs one CDP session.** `Emulation.setSafeAreaInsetsOverride` set on one session was 0 on the page
  once a second session was opened.
- **(Before November 24, when the wheel was keys beside the body) A plate under the desk wheel read as a dialog over the city.** A tight ring (radius 135 px) reads as one thing.
- **Put the stick away with a margin either way.** Deciding at the edge every frame made it flicker as the body
  bobbed there. Deciding once per touch left it over a body that walked under a still thumb. It is put away when
  the well meets the body and comes back once it is 16 px clear.
- **Measure controls against each other, not only against the body.** A cue placed beside the body landed on the
  phone's Fly key, and the body-and-safe-area measures could not see it.
- **Place with `translate`, and keep it under less motion.** A less-motion rule that reset `translate` would have
  pinned every cue and slot to the corner.

## Patterns by game (what was checked)

A second pass on the game-specific claims is recorded in [sources.md](sources.md) with each verdict.
Read it before quoting a game as precedent.

## Refresh when

- the owner changes the direction (record which, and why);
- a real iPhone run contradicts a touch rule;
- the kit changes how keys are drawn past their box (the check's measurement depends on it).
