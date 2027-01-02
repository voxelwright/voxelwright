---
title: Playing San Francisco
description: Everything a player does in the San Francisco realm, from arrival and free roam to driving, combat, the HUD, the map, DoorSmash, police, and saves.
---

The San Francisco realm is the Voxels.World game page (`games/voxels-world/places/sf/main.ts`) running `engine/sf/realm.json` exclusively on the unified `4³` [paged bricks](/cells#paged-sf-bricks) engine under the **Plaster & Chrome** art direction.

- **Arrival & Clay St:** `voxels.world` opens straight into free roam — returning players land at their saved place beside their last car, and new players arrive on the interactive 3D map (North Beach default) or at **Clay St** (`?start=clay`: wet blue hour downhill toward the Transamerica Pyramid, red Toro Furia at the kerb, normal traffic). The optional three-act intro is off on first visit (`OPENING_ON_FIRST_VISIT = false`) and playable anytime from **Settings**.
- **Solo & friends multiplayer:** Solo visits run completely offline-capable with no server required. Playing with friends is live via the server list and 3-word join links (`voxels.world/<phrase>`, [multiplayer](/multiplayer)) with shared sky, cars, passengers, blasts, Valet, chosen bodies, map markers, and PvP (unless in ghosted passive mode).
- **Production scope:** Public v1 hides unfinished prototypes and cut modes (Street Races). All 17 launch vehicles render as 5-tier sculpted `VLOD1` polygon meshes (zero voxel vehicles), and all characters render as planar 3D skinned meshes using real skeletal clips (zero voxel characters).

```mermaid
stateDiagram-v2
  [*] --> FirstView
  FirstView --> OnFoot: PLAY sign → Map → Start
  OnFoot --> Flying: B, with the jetpack
  Flying --> OnFoot: set it down, or B
  OnFoot --> Driving: F beside a car
  Driving --> OnFoot: F
  OnFoot --> FirstView: Backquote, or Back to the view
  Flying --> FirstView: Backquote, or Back to the view
```

## Controls

Every letter key the page listens for is registered in `engine/page/keys.ts` (`node engine/test/keys.mjs`). **Settings → Controls** (`engine/page/actions.ts`) remaps gameplay, vehicle, HUD, and sandbox bindings live and persists them under `vw.keybinds.v1`. A dash means no control on that device.

| Action | Keyboard & mouse | Touch | Gamepad |
| --- | --- | --- | --- |
| **On foot** | | | |
| Move / sprint | `W A S D`; hold `Shift` to sprint | Left-half stick (push edge to sprint) | Left stick; `L3` sprint |
| Look | Mouse (pointer lock, `m_yaw = 0.022°`; free orbit unarmed/lowered; clicking **Play here** or hurrying arrival captures the mouse when allowed, and unlocked desktop play shows a **Click to look around** cue until the first look, and again until you next look after `Esc` lets the mouse go or the phone took it and did not take it back; that click only takes the mouse, it never fires) | Right-half drag | Right stick |
| Crouch / slide | Hold `C` or `Left Ctrl` (at sprint = slide) | - | `B` / Circle |
| Jump, vault, mantle, climb | `Space` (hold to climb; `S + Space` wall push-off) | Jump key | `A` / Cross |
| Open canopy (drop `>= 3 m`) | `Space` | Jump / Chute key | `A` / Cross |
| Jetpack (once found) | `B` toggle; `Space` / `C` up/down; `Shift` boost | Jetpack / Up / Down / Walk keys | D-pad down; `A`/`B`; `L3` boost |
| Camera behind / first-person | `V` | - | `R3` |
| Enter car (driver / passenger) | `F` within 2 m of a car, whichever way you look (hold `F` for passenger in empty car) | Steering-wheel button | `Y` / Triangle |
| Summon Valet vehicle | `G` (when not facing an NPC, nor within half a second of one) | Phone → Valet | - |
| Social prompts (within 6 m) | `G` Greet, `H` Antagonize, `F` Defuse / Intercept witness | Contextual pill buttons | - |
| Interact (doors, stores, eggs, prompts) | `E` | Tap cue | `Y` / Triangle (away from cars) |
| **Tools & combat** | | | |
| Weapon wheel (0.15× solo slow-mo) | Hold `Tab`, flick and release. Use `Q` or `E` (the keys for **Equip wand** and **Interact**, as bound) to turn pages | Flick the tool key toward a bay, or tap it and tap the hub to turn pages | `LB` / `L1` and D-pad to turn pages |
| Holster / draw / quick-pick | Tap `Tab`; `1`–`8` direct bay (tap again for page 2) | Tap bay | - |
| Emote wheel (standing) | Hold `J` (tap to latch) | Emotes key | - |
| Fire / use / reload | Left click / hold; `R` reload; `L` thermal/breach optic | Shoot / Use; Reload | `RT` / `RB`; `X` reload |
| Aim / scope zoom | Hold right click; mouse wheel zooms (`1.2×`/`1.5×` shoulder, `2.2×`/`4.5×` AWP) | Tap Aim | Hold `LT`; D-pad up/down |
| Time stop / rewind (empty hands) | `T` tap to freeze, hold to rewind, tap to resume | - | D-pad left |
| Ignite ahead / Wand | `;` ignite; `Q` wand (Experimental) | Wand on wheel | - |
| **Driving** | | | |
| Throttle / brake / reverse | `W`, `S` | Gas & Brake (or Auto gas) | `RT`, `LT` (analog) |
| Steer / handbrake (drift) / boost | `A`, `D`; hold `Space` drift; hold `Shift` boost | Arrows / Wheel / Slide / Tilt; Drift; Boost | Left stick; `A` drift; `B` boost |
| Burnout launch | Hold `W + Space` stopped, release `Space` | Hold Gas + Drift, release Drift | `RT + A`, release `A` |
| Camera / look back | `C` next camera; hold `X` look back | `Cam` utility icon | `RB` or D-pad down; hold `LB` |
| Headlights / horn (siren in cruiser) | `L` lights; `H` horn / siren | `Horn` utility icon | `L3` horn |
| Repair car / exit car | `R` repair; `F` get out (or hold `F` to flip) | `Repair` (when damaged); `Exit` | D-pad right repair; `Y` exit |
| Radio next station / picker | `N` next; `Shift+N` on foot / `Q` driving picker | `Radio` button / station toast | `X` driving picker; D-pad left |
| **Map, Phone & system** | | | |
| Map / POI search / Fast Travel | `M` toggle; `/` search; click pin to route; `Space` Fast Travel | Tap minimap; search bar; tap pin | View / Share (`B` closes) |
| BayOS Smartphone | `Up Arrow` or `P` (solo) | Phone key | D-pad up |
| Quick Menu / Passive mode | `K` (Quick Menu → Passive in shared worlds) | Settings → Comfort → Passive | D-pad right (on foot) |
| Settings / Report bug / Reset | `Esc`; `F8` or `/bug <note>`; `Backspace` then `2` | Settings gear | Menu / Options |
| Ask bar (Make) / Eggs line | `Enter` ask bar; `/` eggs line; `Esc` ends egg | Ask bar (first view) | - |
| Time / Mirrors / Studio (dev) | `[` `]` ±30 min; `Shift+M` mirrors; `Cmd/Ctrl+Shift+I` Studio | Settings → World & Sky | - |

While driving, the car owns a solid input mode (`engine/page/input.ts`): global keys (`Enter`, `/`, `O`, `M`, `Shift+M`) pass through, `F` exits, and `R` repairs the vehicle instead of reloading. Browser pinch/double-tap zoom is suppressed during play so touch controls stay fixed.

The weapon wheel opens on **Arsenal**. With more than one page, the middle of the wheel shows which key goes back and which goes on, either side of the page's name: the keys you have bound, or the D-pad's left and right while you use a gamepad (`pageKeys` in `engine/page/play-hud/weapons.ts`). It shows none with one page, or by touch, where you tap the middle. On a touch screen with a gamepad or keyboard the keys take the place of the weapon's type. The emote wheel does the same where a bay holds several emotes. Extra tools appear on **More**, after **Experimental** if that page is enabled. With the default bindings, wait for the wheel to open and keep holding `Tab`. Press `Q` once to go straight to the last page. Press the number beside the tool before releasing `Tab`. In solo SF development builds with `?poweredStrike=1`, choose **Strike** on **More** with `1` or, if Experimental is on, `2`. The equipped tool reads **Powered Strike**. At a run with the strike held at full charge you keep your own line: nothing steers you round furniture or vaults it for you, unless you press `Space`. Add `&rupture=1` and the light walls you run through tear open round you, with slabs of them left lying behind. Every break throws dust and sounds like what it was made of. You run and see as you do without it. `?rupture=1` by itself does nothing.

**Weapon wheel roster (`engine/page/weapon-roster.ts`):** Page 1 holds the 8 finished `.glb` weapons (one tap or flick each, clockwise from 12 o'clock): **1** `AK47`, **2** `AWP`, **3** `Deagle .50`, **4** `6.7 Pistol`, **5** Fists, **6** `Laser`, **7** `Mac-10`, **8** `Rocket` (upgraded to the **Golden RPG** once all 102 AI billboards are destroyed; press `8` again for the standard launcher). Enabling **Settings → Controls → Experimental → Experimental weapons & tools** adds Page 2 (`Lightsaber`, `Cleave`, `Fireball`, `Torch`, Fists, `Charge`, `Wand`, `Big charge`) and the opt-in **Behind-the-wheel camera**.

**Emote wheel (`engine/page/play-hud/emote-wheel.ts`):** Lists clips from the loaded animation pack (`engine/page/emotes.ts`, `engine/sf/characters/clip-sources.json`). Choosing an emote holsters weapons, syncs in multiplayer, and cancels immediately on movement, damage, phone open, or car entry.

**Other vehicles:** The **Kestrel** spawns on the Marina Green pad in solo SF (`W/S` pitch, `A/D` strafe, `Space/C` altitude, `J/L` yaw; Fremont rooftop pad is clear for landing). Non-car mounts (`SCHEMES` in `engine/page/living.ts`) use `W/S/A/D`, `Space/C`, and `Q` to roll over hover craft.

## Opening the city

From the first byte until handoff, the realm displays a **postcards-only loader** (`engine/page/loading.html`, generated by `engine/sf/loading-postcards.ts` — 7 real in-game moments framed separately for widescreen and portrait phones) with a compact hardware progress strip off the postcard art:

- **Honest boot gate (`games/voxels-world/places/sf/main/boot-gate.ts`):** Holds the cover until surrounding blocks and collision (~280 m desktop / ~180 m phone), preloaded LOD2 vehicle fleet meshes, UI/audio, and `'boot'` + `'first5m'` shaders plus 2 hidden warmup frames finish before camera handoff. `100%` is reserved for handoff; the elapsed clock ticks every second through stalls alongside an adaptive ETA and current stage, offering Reload only on failure.
- **Reduced motion & Save-Data:** Reduced motion disables postcard panning and uses cross-fades; Save-Data loads only the first postcard.

## The first view and the PLAY sign

The first view is the still panorama from Ina Coolbrith Park (`engine/page/first.ts`), shown on zahynailo.dev's front page where the **PLAY / FREE ROAM** neon sign on 555 California St opens `voxels.world`. On `voxels.world` (`data-opens="map"`), visitors go straight into the interactive 3D map or saved arrival (`?first=1` keeps the still view; `Backquote` returns when **Experimental settings** is enabled).

- **PLAY → 3D Map → Optical Dive (`engine/page/entry.ts`):** Opening the map preloads location-independent assets (MAP1, far model, marks, fleet) and the selected spot's 10 cm sectors. Pressing **Play here** performs a continuous 3D Map-to-Reality Optical Dive locked pixel-for-pixel into the live street (skippable after 420 ms once ground is ready; reduced motion cross-fades).
- **Window lockers & YouTube skyline (`engine/page/youtube-skyline.ts`):** In the first view, lit tower windows hold interactive eggs plus a YouTube slot (single videos up to 15 min transcode via `services/deploy/yt-egg-server/` for full Ambilight, Skyline EQ, and sky-gap drones; longer/live streams use the IFrame portal).

### The arrival

After loading completes, visits without `?at=`, `?ll=`, `?intro=1`, or a scenario run the arrival sequence (`engine/page/homecoming.ts`, `engine/page/entry.ts`):

- **Hidden readiness under `#loading` (`behind-loader.ts`):** The loader waits until ground, nearby sectors, street life, saved car, preset shaders, and subsystems are ready (bounded by stall detection, max 45 s) so players land smoothly at full frame rate rather than mid-stream.
- **Landing spot:**
  - Saved on-foot `place` (if clear), else saved `car` location, else **Columbus Ave in North Beach**.
  - **`?start=clay`:** Arrives on Clay St below Powell at 18:24 in the rain facing the Transamerica Pyramid with a red Toro Furia at the kerb (`?hour=`/`?rain=` override; leaves saved place and car untouched; defined in `STARTS` in `homecoming.ts`).
- **Context & saved car:** If a plaza bench or café table is within 50 m (unblocked by parasols), you arrive seated checking your phone; within 30 m of a shopfront, standing at the door, facing it. A first visit stands at the same spot but looks down Columbus Ave, a little up, with the whole Transamerica Pyramid under the place's name (`FIRST_SIGHT` in `homecoming.ts`). Your last driven car spawns at a clear kerb ahead in its saved respray (`<= 4 km` away).
- **Fast Travel:** Selecting **Fast Travel** on the full-screen map (`M`) runs the same multi-drop descent onto clear street beside the destination.
- **Checks:** `node engine/test/homecoming.mjs`, `node games/voxels-world/test/behind-loader.mjs`, `node engine/test/arrival-ready.mjs`, and `node engine/test/sf-arrival.mjs`.

## On foot and flying

On-foot movement (`engine/page/person.ts`) uses planar 3D skinned characters animated with recorded skeletal clips (`kits/characters/`). After a heavy landing on level pavement, each shoe settles on its side of a kerb. On hills the usual slope animation handles foot placement.

- **Paces & obstacle steering:** Stroll 1.5 m/s, jog 3.7 m/s, sprint 7 m/s (with sprint wind-up, wide turn radius, and latched reversal pivots), jump 0.74 m (with coyote hops that keep traction, prompt launch frames, and velocity-scaled landings that stay light after gentle canopy or jetpack descents). Stationary camera orbits past ~72°–135° step into place after a short settle (leaving rear/front inspection still), while head, neck, and unarmed spine track the camera. Footsteps plant cleanly across turns and stops with slope-aligned ankle pitch; at a jog or sprint the character climbs steep stepped slopes, grazes angled walls, and steps around small posts, hydrants, planters, crates, and car corners (`engine/page/step-round.ts`), while `Space` vaults over them.
- **Parkour & traversal (`engine/page/traverse.ts`):** Context-sensitive `Space` steps onto `<= 0.75 m` ledges automatically, vaults `<= 1.3 m × 0.9 m` obstacles, hip-slides over `<= 2.2 m` bonnets at a sprint, pulls onto `<= 2 m` walls, wall-runs up to `3.2 m`, and grabs higher ledges/cornices/sills/awnings (11 s wall stamina, 3× faster rest on ledges, `S + Space` wall jump). Sprint + `C` slides downhill up to 12.5 m/s; running landings roll off drops up to 6.7 m (24 m is lethal).
- **Vehicles as dynamic decks (`engine/page/decks.ts`):** Walk, vault, and ride atop parked or moving cars, streetcars, and cable cars, inheriting their momentum on jumps.
- **Canopy & soft foliage:** Pressing `Space` on a `>= 3 m` drop deploys a 3.6 m twelve-panel parachute (4 m/s sink, 7.5 m/s steering, folds on landing). Hedges and crowns give way (`gives_way` in `engine/core/src/kinds.rs`) — wade through bushes at half speed and drop through tree crowns while trunks remain solid.
- **Camera springs (`engine/page/eye.ts`, `spring.ts`):** Frame-rate-independent springs widen FOV in sprints, step around thin poles (`< 0.9 m`), pull ahead of rear walls, and shift cleanly over the shoulder while aiming.
- **Swimming (`engine/page/swim.ts`):** Out-of-depth swimming (`2 m/s`, `3.2 m/s` sprint, `Space`/`C` vertical, 30 s breath, climbing onto quays `<= 3.2 m`) is implemented in the core/page; solo SF currently returns players to shore when falling into the Bay ([Getting back to dry ground](#getting-back-to-dry-ground)).
- **The Jetpack (`engine/page/jetpack.ts`, `games/voxels-world/places/sf/features/jetpack-find.ts`):** Found in an open flashing case on the Golden Gate Bridge north tower bay-side balcony (saved permanently in `village.sf.jetpack`; Mack hints after 12 min and pins the map after 2 h; `?jetpack=1` grants it for one visit). `B` hovers (`12 m/s`), forward cruises prone at `57 m/s` (128 mph, infinite fuel, 1,200 m ceiling), and `Shift` boosts to `78 m/s` (175 mph) for 4 s (6 s recharge, shown on 5 back LEDs). High-speed wall hits cut thrust briefly without killing outright. Verify with `node engine/test/jetpack.mjs` and `node engine/test/jetpack-flight.mjs --dist <SF build>`.
- **Free-eye noclip (Studio/filming):** `?noclip=1` or typing `noclip` (`noclip off`) in the Enter bar toggles free camera flight (`1–400 m/s` via scroll wheel, `5×` Shift; pins a touch button on phones).

## Driving

### Getting in

- **Targeting & entry (`engine/page/hud-enter.ts`, `engine/page/car-entry.ts`):** Stand within 2 m of any car and press `F` (or touch steering-wheel button / gamepad `Y`), whichever way you look. Between two cars the one you look at comes first, and a car right behind you comes last. A thing or a person you face keeps the key you share with them: a car you do not face gives way to a door, a cue, an offer of the realm's rules or a witness (on a pad only to what answers `E`, since a witness has no button there). Facing a bus or a car that drives past, with a car you could take behind you, the key says why and gets you into neither; at your side that car is still yours to take. The line that names `F` and the steering-wheel button come once you stop or slow down beside a car, stay while it is the one you would get into, and never come for a car behind you, so they do not blink along a parked row. A car that drives past (2.5 m/s or more) and a bus, trolleybus, streetcar or cable car cannot be taken; press the key and one line says so. Your character walks to the nearest unblocked front door, opens it, and climbs in (~2 s driver side, ~2.6 s passenger climb-over; tapping `F` or pushing forward speeds entry by 1/3). Occupied cars/cruisers always enter via the driver door, pulling the occupant out onto the pavement. Empty cars and stopped PayMo robotaxis skip the pull. A street car you get out of stays where you left it, driven or not, until you are far away (540 m on desktop, 260 m where the number of living cars is limited); its old parking place stays empty. Up to 4 nearby parked cars within 16 m wake seamlessly onto their settled suspension stance (`planParkedWakes` in `kits/open-world/street/index.ts`) with zero jump, rendering identically as 5-tier sculpted `VLOD1` meshes asleep or awake.
- **Exiting (`car-entry-runtime.ts`):** At a stop, `F` opens the door and steps out (climbing across if blocked). Rolling up to ~30 km/h (`EXIT_STOP_SPEED`), `F` brakes to a stop before stepping out (press `F` again to bail immediately; holding `Shift + W` sprints right out of the door).
- **High-speed bailout (`car-bailout.ts`, `Ragdoll::bailing`):** Above ~30 km/h, `F` dives out at the car's velocity (including sideways slide) into a physical ragdoll tumble/slide while the empty car pulls its handbrake. Holding a move key rises once slowed (1.2–1.6 s); clean slides cost 0 health, hard hits up to 35 HP, and the jump alone never kills. If the ground goes from under them as they get up, they fall again, as street people do (`folk-rise.ts`).
- **Passengers (shared worlds):** Ride in any open seat via `F` at that door; see [Riding together](/multiplayer#riding-together).
- **Valet summoning (`engine/page/summon.ts`):** Press `G` on foot (or **Phone → Valet → Request vehicle**) to spawn your selected sculpted car (red Marconi 3 by default; owned Auto Store cars wear their bought paint) on clear street within 60 m (~5.5 m away when possible, aligned to hills up to 42%). Only one summoned car stands at a time. For 20 seconds the notice says which way that very car is: *Your Marconi 3 is straight ahead* with it in the middle of the picture and up to some 25 m from the camera, only *ahead* there when it is further or out of the picture, and else *ahead, to the left*, *on your right* or *behind you*. Once `F` is for that car, it says that it is yours and which key gets you in. The key is named only then, since beside another car `F` is for that one. It ends when you get in, when the car is lost or driven off, or at a new one. Any other notice takes its line, and it comes back after that only within its 20 seconds.

### How a car drives

Vehicle physics runs at 120 Hz in `engine/core/src/bodies/living/`. Controls (`living_drive`, `living_drive_aux`) send throttle/brake, steering, handbrake, and boost; global rain wetness (`bodies_set_env`) applies uniformly across player and street vehicles.

- **Drivetrain, braking & friction circle:** Continuous torque curve fading to aerodynamic drag at `top` speed (reverse ~1/3 `top`), closed-throttle engine braking (~0.3 g, lighter on `heavy` cars), standstill hill-hold, and a shared combined-slip friction ellipse per tyre (`(J_long / long_cap)^2 + (J_lat / lat_cap)^2 <= 1`) so hard braking mid-corner widens the turn.
- **Steering & handbrake slides:** Speed-sensitive steering keeps tight parking lock and steady highway tracking with counter-steer assist on tail slides. Holding `Space` (handbrake) cuts rear grip; on throttle, counter-steer catches pulls up to ~1 s so you can hold controlled power slides (Valor Duelist swings widest) and unwind cleanly.
- **Hills, load transfer & roll-over:** Uncapped 3D road-plane hill gravity, physical suspension pitch/roll load transfer (anti-pitch, roll centers, anti-roll bars), upright two-wheeler balance for `scooter`, and roll-over recovery by holding `A`/`D` (or throttle > 1.2 s) once settled.
- **Surfaces & rain (`rollingOn` in `engine/page/living.ts`):** Live per-wheel cell grip (`1.0` dry paving/bridges, `0.64` grass/earth/sand, `0.55` water); rain scales grip down to ~0.82 at low speed and ~0.40 hydroplaning at 130 km/h.
- **Damage, breaching & shootable tires:** Grazing walls under 30° scrapes with sparks along the continuous wall plane; high-energy hits smash through thin wood fences, panes, plaster, and 1-cell walls (`bodies/breach.rs`). Heavy hits deform both the 3D crash field and collision hull, shear wheels/panels, and wreck the car above `1.2 × tough` (leaving a burnt, smoking hulk with detached panels). Shooting a rubber tire sidewall/tread punctures and deflates that corner (~9 cm drop, pull, wobble), shredding to bare-rim sparks above 30 km/h (`vehicle-damage-tires.ts`). `R` repairs hull, glass, crash-lost wheels, and all four tires (Cleave cuts stay gone).

**Launch fleet handling (`HANDLING` in `engine/sf/fleet.ts`, `engine/sf/hero-vehicles.ts`):**

The launch pin ships **17 five-tier sculpted `VLOD1` vehicles** (4 intro/starters, 9 road/service/police, 4 transit; `node scripts/fleet-factory.ts` audits hashes and formats; `1 cell/s = 0.36 km/h`):

| ID | Vehicle | Top speed | Power | Grip | Steer | Tough | Sport | Heavy | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `toro_furia_60` | Toro Furia 6.0 | 675 (243 km/h) | 190 | 1.66 | 0.56 | 380 | 1.00 | 0.05 | Mid-engine showcase (40% front weight, 3,800 kg·m² yaw) |
| `hoshi_wrt` | Hoshi WRT | 590 (212 km/h) | 142 | 1.24 | 0.62 | 420 | 0.90 | 0.00 | Starter AWD rally sedan |
| `valor_duelist` | Valor Duelist | 565 (203 km/h) | 145 | 1.12 | 0.57 | 460 | 0.58 | 0.76 | Starter heavy throttle-slide muscle coupe |
| `saloon` | Marconi 3 | 475 (171 km/h) | 112 | 1.38 | 0.58 | 380 | 0.45 | 0.00 | Starter electric sedan (default Valet) |
| `caliber_hawk` | Caliber Hawk | 605 (218 km/h) | 164 | 1.44 | 0.60 | 460 | 0.75 | 0.12 | Civilian coupe; `caliber_hawk_patrol` is marked police only |
| `steiner` | Steiner 990 Turbo | 580 (209 km/h) | 160 | 1.52 | 0.62 | 400 | 0.95 | 0.00 | Rear-engine coupe |
| `polygon` | Marconi Polygon | 500 (180 km/h) | 150 | 1.25 | 0.48 | 620 | 0.30 | 0.70 | Heavy electric wedge truck |
| `jager_t_pose` | Jäger T-Pose / PayMo | 440 (158 km/h) | 108 | 1.52 | 0.58 | 400 | 0.25 | 0.10 | Consumer EV & `paymo` robotaxi variant |
| `suv` | Richter K3 | 420 (151 km/h) | 96 | 1.48 | 0.54 | 460 | 0.15 | 0.25 | SUV |
| `pious` | Kensho Pious | 380 (137 km/h) | 72 | 1.30 | 0.56 | 380 | 0.10 | 0.00 | Compact hybrid |
| `scooter` | Delivery Scooter | 165 (59 km/h) | 72 | 0.88 | 0.68 | 320 | 0.00 | 0.00 | 2-wheel centerline RWD, free in Valet (`engine/page/delivery-vehicles.ts`) |
| `bus`, `trolley`, `streetcar`, `cable-car` | SF Transit | 150–265 | — | — | — | — | — | — | Route bodies + drivable `drive` motor; keep authored liveries |

Live wires energizing shallow water can stall rolling vehicles for 0.15–8 s (cutting drive/boost while momentum carries the chassis).

### Boost and launch

- **Nitrous (`Shift` / `B` / Boost):** Adds 40% thrust (22% tyre drive + 18% direct rear plasma thrust) and 24% top speed for ~2.8 s (needs 8% to restart), firing cyan-amber tailpipe jets, widening FOV by 5.5°, and adding turbo whine. Refills from drifts, upright air landings (`>= 0.25 s`), clean high-speed cruising (`> 45%` top), and rolling. Upshifts, launches, and drift entries emit orange-gold exhaust backfires.
- **Burnout launch:** Below 6.5 km/h with throttle and handbrake `> 50%`, front brakes lock while rear wheels spin and smoke (including AWD), charging the N₂O crown orange in 1.15 s; releasing handbrake launches with +45% thrust fading over 0.8 s.
- **Multiplayer sync:** Boost and rain sync through `POST /world/drive` and `bodies_set_env` (`engine/test/driven.mjs`).

### Cameras

`kits/vehicles/drive-cam.ts` provides six modes (`DRIVE_CAM_MODES`): **Close** (default), **Far**, **Hood**, **Bumper**, **Seat** (opt-in via Experimental), and **Cinema**. `C` cycles modes; `X` / `LB` looks back 180°.

- **Close & Far chase:** Ride low over the roofline, pull back on boost, lean in on braking, swing outward on drifts, elevate ~2 m over tyre smoke clouds, pivot cleanly down steep SF hills (keeping the skyline visible), and step laterally 0.5–1.7 m out from low storefront awnings (`STEP_OUT`) while clamping smoothly out of walls. Dynamic rear occluders (`engine/page/camera-occluders.ts`: nearby street/living vehicles, felled street lamp posts/poles, and broken rigid-body chunks) resolve cleanly within `< 0.5 s` without snapping—elevating smoothly over low blockers with pitch compensation when overhead clearance is open, or pulling in ahead of tall vehicles and under low ceilings.
- **Air cam & Cinema:** Pulls wide after 0.35 s airborne; Cinema cuts every 4.5 s (6.5 s with reduced motion) between hero, fender, flyby, and heli angles, cutting early if occluded by static walls or dynamic vehicles/poles.
- **Field of view (`vw.fov.v1`, `engine/page/fov.ts`):** **Settings → Screen → Field of view** adjusts vertical FOV from 50° to 90° (`1°` steps), clamping ultra-wide horizontal FOV to `<= 95°` (`node engine/test/fov.mjs`). Speed streaks and tangential drift blur engage above ~30–38 km/h (off under reduced motion).
- **Behind-the-wheel (`Seat`):** Landscape-only when **Settings → Controls → Experimental → Behind-the-wheel camera** is on (`?seat=1`). `V` toggles straight in/out. Head springs (`engine/page/cockpit.ts`) react to acceleration, cornering, bumps, and shifts; windshields bead rain with speed-scaled wipers, and interior audio muffles outside noise ([sound](/sound#in-a-car)). Checked by `node kits/test/seat-view.mjs`.

### Radio

Radio (`engine/page/sound/radio.ts`, `radio-ui.ts`) runs continuously across the first view, on foot, and driving — remembering station, track, and timestamp across visits. `N` cycles stations (**Radio Off**, **Bay Drive FM**, **Twin Peaks Chill**, **Fillmore Funk**, custom stations), `,`/`.` skip tracks, and `Shift+N` on foot / `Q` driving opens the **Quick Radio picker** (including FM, YouTube streams, playlists, and the live **City Scanner** event feed).

### Wheels, lamps, skidmarks & ground trails

- **Wheels (`engine/page/wheels.ts`):** Up to 256 instanced 3-tier LOD wheels (`WHL1` reusable packs) across 64 cars, with per-spoke TAA rotational motion vectors (`node engine/test/temporal-velocity.mjs`), visible counter-steer lock (`node engine/test/wheel-steer-shown.mjs`), bounded suspension droop, crash-bent hubs, and glowing front-biased brake discs under sustained braking.
- **Lamps (`engine/page/pieces.ts`):** Moving traffic, rail vehicles, and the driven car light active brake, reverse, and auto/low/high/off headlights (`L`); parked cars stay dark.
- **Skidmarks & trails (`engine/page/tracks.ts`, `engine/page/ground-trails.ts`):** Core tyre slip above ~13 km/h lays split-step skidmarks (1,024 segments, 18 s fade; ABS stays mark-free); a camera-centered 64 m × 64 m toroidal trail map stamps footprints, tyre ruts, and drying wet/mud/combat stains (`?trails=0` disables).

### Traffic & street life

Traffic, parked cars, transit, and pedestrians (`kits/open-world/street/index.ts`, `engine/page/traffic-ai.ts`) run within 260 m of the camera on the simulation clock (obeying time stop, slow-mo, and rewind):

- **Placement & routing:** Cars obey signals, stop signs, turn order, and time-of-day density (`TRAFFIC`), never spawn on pavements, overhanging kerbs (`standsOverKerb`), or raised transit boarding platforms (`isPlatformCell` / `overlapsPlatformFootprint`), separate vertically across stacked freeway decks (`bay_bridge_y`) and twin Broadway Tunnel bores (`bay_tunnel_y`), offset clear of streetcar rails, and clear 4.8 m skybridges. Cable cars coordinate phase cycles and halt behind obstacles; F-line streetcars scan 40 m ahead along rails.
- **Crashes & pileups:** Hitting a street car wakes it into the physics solver (up to 6 live crash cars, predictive wake above 65 km/h), spraying HDR sparks and firing `voxelwright:crash`. Woken cars thrown above 22 km/h chain-wake struck cars.
- **Breakable poles, signs, tables & storefronts:**
  - Street lamps (15 kJ, ~17 km/h), stop signs (nudge), and wooden poles (160 kJ, ~54 km/h) break as single felled pieces, arcing sparks and dropping looped live lines at night; steel trolley poles stop cars.
  - Café tables, chairs, parasols, sidewalk produce/goods (`games/voxels-world/src/street-goods.ts`), and steel kerb planters scatter physically on impact (`prop-breakage.ts`, `planter-breakage`) and reset once you move 160 m away; brick planters crumble where struck.
  - Commercial corridors and civic plazas stream from `/bay/places.json` (`games/voxels-world/src/neighborhood.ts`, `?neighborhood=0` disables) with slot-verified fascias, Chinatown enamel cabinet signs (`cabinet-signs.ts`), parody brand names (`engine/sf/brands.json`), trade-matched window interiors, plazas (`engine/sf/plazas.json`), and signs that drop when their backing wall breaks.
- **Pedestrians, horn & PayMo:** Hitting pedestrians launches them directly from their live skeletal pose into physical 3D ragdolls (never voxel figures) that collide with traffic/parked cars and rise once clear unless KO'd. Holding `H` scatters pedestrians within 14 m and honks at traffic (toggles siren/yelp in police cars). **PayMo** robotaxis (`jager_t_pose`) charge at Stockton St (`PayMo Station`), occasionally stall with flashing hazards, and can be taken with `F`.

### The Golden Gate

Drivable end-to-end from the SF Toll Plaza across the smooth deck and curved approaches to the Marin turnaround bay (`ROAD CLOSED`), with walkable tower-leg balconies, night roadway amber lamps, tower floodlights, red beacons, and water reflections.

### Stunts

`engine/page/stunts.ts` scores **Drift** (`>= 22 km/h`), **Air** (`>= 0.35 s` upright, `>= 4 m` landing), **Spin** (`> 150°` J-turn / `> 320°` spin), **Near miss** (`< 2 m` above 65 km/h), **Speed** (`> 130 km/h` sustained), and **Smash** (striped boards, fences, posts, scaffolds — also refills boost). Distinct chained stunts build a combo up to `5×` (banking after 2.8 s grace or exit; busting on `> 4.5 m/s` hard impacts or flipping). Saved under `voxelwright.stunts.v1`.

### Street dares

In solo SF free roam (off-job), six landmark dares appear on the minimap (`games/voxels-world/places/sf/free-roam.ts`). Follow the orange dashed shortcut line (turns mint when broken open) or press `E` / touch **Line up** / gamepad D-pad down to start (`Esc` cancels; `PB` gold marker replays your personal best):

| Landmark | Approach | Dare |
| --- | --- | --- |
| Civic Center | City Hall side toward McAllister St | Jump 6 m |
| Marina Green | East across grass toward Marina Blvd | Jump 12 m |
| Pier 39 | East along The Embarcadero | Speed trap 72 km/h |
| Ocean Beach | South on Great Highway | Speed trap 96 km/h |
| Palace of Fine Arts | South on Palace Dr | Drift 8 m |
| Music Concourse | Northeast through Golden Gate Park | Drift 14 m |

Broken shortcut boards stay open; knocking down roadside scaffolds delays pursuing police. Big stunts trigger bystander callouts and local FM radio reports.

### Garages

Orange wrench pins mark 79 repair and body shops in San Francisco. Their indoor bays open in solo play unless you set `?garages=0`. The garage fitter in `games/voxels-world/places/sf/garages.ts` first tries the full door width. If every full-width approach is blocked, the opening can shift to one side and narrow to fit. Each opening must be at least 3.6 m wide with space for both jambs and the full driving lane. The area in front stays clear of props and parked cars. A garage cannot cut through a building’s own planned rooms.

1. **Drive in (`< 10 km/h`):** Shelters you from police and automatically repairs body damage, glass, wheels, and tires.
2. **Respray (`games/voxels-world/places/sf/garage-ui.ts`):** Shared `engine/page/paint.ts` module in your active hardware finish: **REC** + 9 colour families (18 curated named shades each, 2×7 chip tray, **FACTORY** reset) and 6 real finishes (**Matte**, **Gloss**, **Metallic**, **Pearl**, **Satin**, **Brushed**) with live mesh preview. `Enter` (**Spray**) commits and saves to your `car` record; `V` cycles bay camera angles; `Tab` hides/shows the desktop rail.
3. **Drive out (`Esc`):** Clears all wanted heat and returns you facing the street.

**Deliver the K3 (`?delivery=1`):** Starts in a dented Richter K3 90 m south of Avenue Body Shop on South Van Ness to test garage entry, repair, and respray. Verified by `games/voxels-world/test/garage-craft.mjs`, `garages.mjs`, `sf-garage-doors.mjs`, and `engine/test/sf-garage.mjs`.

### Auto Stores

Four real dealership storefronts (`games/voxels-world/places/sf/auto-stores.ts`, teal price-tag pins, `?stores=0` disables) — **Marconi Van Ness** (901 Van Ness Ave, Marconi models only), **Valencia Auto Store** (412 Valencia St), **Mission Auto Store** (3146 Mission St), and **Bayview Auto Store** (5501 3rd St):

- Pull up within 9 m (`< 13 km/h`) or walk to the door to stage the showroom car under the [Car Podium](/studio)'s **Palm Split** lighting (`engine/page/showroom-light.ts`).
- Browse available sculpted models (from `$600` to `$15,000`; excludes scooter, robotaxi, and patrol car) with full colour/finish preview.
- **Buy** with unified in-game money (marks the car **Owned** in Valet with its bought paint) or **Test Drive** any car for free with no timer (`Esc` leaves). Closed during chases, jobs, or intro. Checked by `games/voxels-world/test/auto-stores.mjs` and `auto-stores-card.mjs`.

### The Marconi heist

In solo SF (`?heist=0` disables), Marconi Van Ness features a walk-in glass showroom (`games/voxels-world/places/sf/showroom.ts`) housing a gold Marconi 3. Linger nearby for 3 s to receive a call in Messages: accept (**I'm in**), smash out through the glass front (triggering an alarm and police if witnessed), and deliver the gold car to Mack at Avenue Body Shop for `$1,200` (minus damage and `$150` if hot). Wrecking, arrest, or abandoning the car resets the offer; the gold car is never permanently saved. Checked by `games/voxels-world/test/heist.mjs`, `sf-showroom.mjs`, and `sf-heist.mjs`.

## The HUD

`engine/page/hud.ts`, `engine/page/play-hud.ts`, and `engine/page/hud-shell.ts` keep the screen unobstructed in machined smoked glass (`DESIGN.md`), rendered by the WebGPU [hardware pass](/kit#the-webgpu-hardware-pass) on `med`+ tiers with a matching CSS fallback on `min` or reduced transparency. Golden Gate Vermilion (`#FF4F24`) is the sole action accent; every housing inherits the player's **Finish & Fittings** theme (`vw.hwBuild`).

### Desktop HUD

- **Minimal at rest:** Peaceful on-foot shows only the `2:1` bottom-left minimap (with integrated street/cross-street/turn header bar); driving adds only the bottom-right round tachometer with an Ice Cyan **N₂O** LED crown (`mph` default; `km/h` and **Show speedometer** toggle in Settings), leaving `> 95%` of the frame clear.
- **Contextual strips:** The 10-LED green health pod appears only within 10 s of damage or below 50% HP; the top-right weapon strip (`28 / ∞ · AK47`) appears only while armed; Vermilion wanted stars appear only while wanted; neighbourhood district toasts fade after 2.6 s; stunt combos and mission notices share one slim top-center strip.
- **Weapon wheel (`?hud=wheel`, default):** Holding `Tab` (180 ms) opens the octagonal 8-bay smoked-glass chassis with real `.glb` silhouettes (`engine/sf/weapons/silhouettes.ts`), milled rim LEDs, and `0.15×` solo slow-motion (`engine/page/radial.ts`).
- **Shooter mode:** Equipping a firearm adds a subtle center white dot, switches to a dynamic 4-pip spread crosshair and clockwise reload ring during aim/fire, supports `1.2×`/`1.5×` shoulder zoom and `2.2×`/`4.5×` AWP scope optics, and optional **Hitmarkers** (`vw.shooterPrefs.v1`, off by default).
- **Scaling & ultrawide:** Desktop HUD scales smoothly with window height (`730 px` baseline up to `3×`) multiplied by **UI scale** (`85%–135%`), with an optional **16:9 HUD** clamp in **Settings → Comfort** for ultrawide monitors.

### Touch HUD & touch driving

On phones, every button is a `>= 44 px` frosted octagonal lens kept inside safe-area insets (`engine/test/mobile-hud-craft.mjs`, `hud-popups.mjs`):

- **On foot:** Left half floating move stick; right half look + thumb arc (Shoot/Use, Jump/Chute, weapon wheel flick key, Aim/Reload when armed, steering wheel once you stop by a car); top-left `2:1` minimap + contextual health; top-right Radio, Phone, Settings rail.
- **Driving (`engine/page/drive-touch.ts`, saved in `vw.drive-touch.v1`):** Compact tachometer docks beside the minimap; Settings → **Controls…** configures **Steer with** (`Arrows` default, `Wheel`, `Slide`, or `Tilt` via `deviceorientation`), **Gas** (`Pedals` default or `Auto`), handedness (`Right`/`Left`), **Key size** (`Small`/`Medium`/`Large`), **Key opacity** (`30%–100%`), and **Steering sensitivity** (`50%–200%`). Clusters act as continuous rockable pads and release cleanly on blur or overlay open.
- **Contextual cues & social pills (`engine/page/social.ts`):** Interaction cues (`#cues`), Time Stop banner, flipped-car prompt (`Hold F to flip back` / **Flip back**, `engine/page/flip-back.ts`), and 6 m NPC social pills (`Greet`, `Antagonize`, `Defuse`/`Intercept`) stay clear of the character and HUD edges. A `G` pressed within half a second of a greeting going still greets that person and orders no car; the next press orders one at once. Somebody gone by then, over 9 m off, on another floor, down or riding gets no greeting, and that one press does nothing.

### Settings console & bug reporting

- **Settings console (`Esc` or gear, `engine/page/realm-ui.ts`, `settings-console.ts`):** Six machined tabs wearing your active Finish & Fittings enclosure (plus a live **Studio** `S` key wired through the [app shell](/engine-page#the-app-shell) and a **Hold to reset world** footer key):
  - **World & Sky:** Sky mode (`Light`, `Dark`, `SF now`), `00:00–24:00` LED hour fader, weather, [Look themes](/engine-looks), Window glow (`Ambient`, `EQ`, `Off`), Cinema photo & snapshots.
  - **Graphics:** Live presets (`Min`, `Med`, `High`, `Ultra`, `Custom`) + **Auto-detect** GPU probe without reload (`Shadows`, `Reflections`, `Clouds, fog & AO`, `Global illumination`, `Fast mode (720p)`).
  - **Screen:** Dynamic resolution / scale presets (`Native`/`Quality`/`Balanced`/`Perf`), Upscaling (`TSR`/`Spatial`/`Off`), Sharpness, Motion blur, **Field of view** (`50°–90°`), FPS limit (`Match display`, `30`, `60`, `120`, or custom `20–360`), Speed units (`MPH`/`KM/H`), Show speedometer.
  - **Controls:** Key rebinding, mouse/zoom sensitivity, Hitmarkers, Touch driving sheet, and **Experimental** (`Experimental settings`, `Experimental weapons & tools`, `Behind-the-wheel camera`).
  - **Comfort:** 7 **Hardware finish** builds (`Obsidian & Walnut`, `Prism Poly`, `Bay Mist Horizon`, `Carbon Low-Pro`, `Glossy White Ceramic`, `Atomic Jade`, `Atomic Purple`) + **Fittings…**, character chooser (`engine/page/face-chooser.ts`), UI scale, 16:9 HUD, colour-vision assist, captions, reduced motion, solid panels, switch clicks, and Passive mode (in shared worlds).
  - **Audio & Sys:** Master/SFX/Music volumes, Radio, Offline play, Your AI, Servers (when Experimental is on), Report bug, Blog, Saved place & car (**Play the intro**, **Reset saved place & car**).
- **Pause rule:** Opening Settings or a modal pauses simulation and animations in solo play; in shared worlds the server keeps running.
- **Bug report console (`F8` / `/bug <note>`, `engine/page/feedback.ts`):** Captures the live canvas and last 30 s flight-recorder trace, lets you place a Vermilion spot pin, pick a category (`This spot looks wrong`, `Bug / glitch`, `Request a place / feature`), add an optional note (`>= 16 px` input, keyboard-aware mobile layout), and submit via `Enter` / `Cmd/Ctrl+Enter` (`node engine/test/feedback-phone.mjs`, `feedback-craft.mjs`).

## The minimap, the map and GPS

- **Minimap (`engine/page/minimap.ts`, `map-gpu.ts`):** WebGPU 3D extruded map turning with heading, widening from ~132 m on foot up to 1.85× with 52 m look-ahead at 180 km/h, showing your parked car, police cones, active route distance, and upcoming turns (`< 500 ft`) in the integrated top header bar. The route's first 20 m is read against the car's own heading, so a short piece of up to about 14 m from the car to the road (or along a cross street) is not called as a turn (#3303).
- **BayOS World Map (`M`, `world-map-ui.ts`, `map-search.ts`):** Full-screen frosted-obsidian 2D/3D map (`MAP1` from `/bay/map.bin` + `/bay/places.json`). Clicking any pin, a place's name anywhere along it, a landmark chip, or a street immediately sets an A* GPS route (`engine/page/gps.ts`, reroutes past 48 m off-course) with one-click **Fast Travel**. `/` searches every SF business, park, plaza, garage, landmark, and street (plus a dynamic `DoorSmash` chip on shift). What is under the pointer is one answer for hover and click (`minimap/pick.ts`, from what the map drew that frame): players and your own car first, then a pin over a name, then the name on top; just beside things, the nearest edge; a finger gets 7 px round a name, and empty map sets a free point. Pointing at a thing never moves its area or its name, and nothing of an earlier view can be picked (`node engine/test/map-names.ts`, #3160).
- **Notable map spots:** **OpenAI HQ** (Mission Bay — Astra 6.3 & miniature city), **Anthropic HQ** (pier off Marina Green — public reading room, The Spark, roof garden), **The Saved Seat** (Tank Hill bench overlooking the city), and the **Jetpack** case (Golden Gate north tower bay-side balcony).

## Gamepad

`engine/page/gamepad.ts` supports any W3C standard controller (Xbox, DualSense) with zero polling until connected: `0.12` stick deadzone (cubic steering curve), `0.04` trigger deadzone, dual-rumble feedback (revs, slip, rough ground, single-pulse speed-loss impacts, continuous wall scrapes; off under reduced motion), and full menu navigation (`nav` in `engine/page/input.ts`) that dynamically updates all HUD prompts (`<html data-input>`).

## Sky, sun and weather

Three sky modes (`engine/page/modes.ts`): **Light** (17:15 clear), **Dark** (21:30 clear), and **SF now** (live San Francisco clock, sun/moon position via `almanac.ts`, and National Weather Service SFO `/weather` observations every 10 min via `services/deploy/worker.ts` mapped to **clear**, **overcast**, **fog**, or **rain**). Local fog rolls east for 12 seconds (`weather.ts`). The bank slows near the starting viewpoint, crossing it at six seconds even if you move. The sky changes as the bank approaches you. The Golden Gate has its own diurnal strait fog (`gateFog`). Showers form downhill runoff puddles on desktop High/Ultra while wet grip applies city-wide. In multiplayer, the server owns the sky.

## Signs, banner planes, AI billboards & eggs

- **Landing boards (`engine/sf/boards.json`, `engine/page/boards.ts`):** Rooftop **BLOG** lettering, **PLAY / FREE ROAM** neon sign, and company logos belong to `zahynailo.dev`'s landing (`?boards=1` locally). Public game builds keep only the three **tow-banner planes** (`banner-fleet.ts`, `banner-eggs.ts`) flying SF-isms with clickable sky/stunt Easter eggs (`Esc` ends any effect).
- **AI billboards (`games/voxels-world/places/sf/ad-boards/`):** 102 destructible voxel billboards (60 bulletins, 22 rooftop, 20 kerb posters; 180 real SF ads from private media with procedural typographic fallback, `?ads=0` disables). Destroying 15% of a bulletin panel (or its column) or 50% of a poster brings it down and marks it vacant permanently in `vw.ad-boards.v1`. Taking down all 102 unlocks the **Golden RPG** across solo and shared worlds (`node games/voxels-world/test/ad-boards.mjs`).
- **Easter eggs (`engine/page/eggs-said.ts`, `eggs-things.ts`, `eggs-lockers.ts`, `eggs-sky.ts`):** Triggered via `/` phrases (e.g. `"wake up neo"`, `"do a barrel roll"`, `"p doom"`, `"shoot the moon"`, `"iddqd"`, `"help"`), interactive rooftop/park objects (`E`), first-view window lockers (`village.sf.lockers`), and video eggs rendered across skyscraper windows and sky-gap GPU drone swarms with configurable **Window glow** (`Ambient`, `EQ`, `Off`). Public builds include procedural eggs; private video/audio egg media ships via `services/deploy/ship.ts`.

## The tools

Active firearms and sandbox tools live in `games/voxels-world/places/sf/main/tools-api.ts` and `kits/combat/combat-tools.ts`:

- **Ballistic firearms (`WEAPONS` registry):**
  - **6.7 Pistol:** 20-round 5.7 mm AP semi-auto (~400 RPM), tight moving accuracy, quick recovery.
  - **Deagle .50:** 7-round `.50` hand cannon (~267 RPM), pinpoint stationary shot, heavy kick.
  - **Mac-10:** 30-round 800 RPM full-auto SMG, tight close-range moving spread.
  - **AK47:** 30-round 600 RPM rifle, deterministic `(pitchDeg, yawDeg)` spray pattern, 1-tap headshot, counter-strafe accuracy (~80–120 ms).
  - **AWP:** 5-round `.338` bolt-action sniper (1.45 s cycle), `2.2×`/`4.5×` scope, instant torso knockdown.
- **Heavy & energy tools:** **Rocket** (shoulder-launched shockwave explosive; golden shower with Golden RPG) and **Laser** (multi-bounce thermal beam reflecting off glass and polished steel).
- **Ballistics, impacts & ragdolls:** Shots trace from the live weapon muzzle (`engine/page/ray-hit.ts`), ricochet off metal/concrete at grazing angles, wake/dent/shatter street cars, stamp persistent world decals (`pillars-loop.ts`), resolve per-bone capsule hits on NPCs (`ragdoll-live.ts`: limb stagger, torso knockdown, headshot/AWP/burst KO; the core has a body of somebody only while they are drawn as it, and it is taken out as they walk on), and emit non-cratering gunshot panics. Blasts flatten grass (`grass.ts`), launch GPU rubble (`avbd-rubble.ts`), and roll volumetric fire/smoke billows (`billows.ts`).
- **Experimental tools (Page 2):**
  - **Lightsaber:** Dynamic 240 Hz melee plasma blade slicing cells and bodies.
  - **Cleave (`engine/page/cleave.ts`):** 0.05× slow-mo planar cut up to 102 m (45 m ground) that detaches and hangs building tops before sliding them off (`engine.cut()`).
  - **Time (`engine/page/rewind.ts`):** `T` freezes loose bodies/fire/smoke and holds to rewind them.
  - **Wand (`engine/page/wand.ts`, `spells.ts`):** Point/Area/Thing selector (`1`/`2`/`3`) casting Fireball, colour/material swaps, and scaling via click or Enter bar.
  - **Clay, snapshots & look themes:** Union/carve primitives, **Share snapshot…** / **Paste & Fork** links (validated by `readSnapshotEdits`, and opened only in [the city they were saved in](/sf-release#saved-edits-and-rebuilt-buildings)), and [Look themes](/engine-looks) + **Cinema photo…** in Settings.

## Smartphone OS & DoorSmash food delivery

Press `Up Arrow` (or `P` solo / touch Phone key / gamepad D-pad up) to open **BayOS** (`engine/page/phone.ts`) — a brushed-titanium smartphone with Vermilion accents, live weather clock, Dynamic Island notifications, and apps (**DoorSmash**, **Valet**, **Fixer**, **Radio**, **Map**, **Messages**). Desktop shows a handset (docking lower-right while driving); phones adapt into a swipeable bottom sheet (portrait), right drawer (landscape), or compact driving dock/strip. While open, clicks never bleed through to the 3D world (`node engine/test/phone-input-overlay.mjs`). With no hour set, its clock and the car screen's say 1:30, as the time slider in Settings does (`clockHour`, `engine/page/weather.ts`).

Until you have opened the phone once, a small line at the top left names its key while you are on foot with a mouse and keyboard: **↑ Open phone**, or the key you bound instead. It stands for 20 seconds, comes back after the next ride, menu or map, and is gone for good once you open the phone. Beside a car you have yet to learn to get into, the car's line takes its place; with a message unread, the phone's own key shows instead and names the key itself (`node engine/test/phone-hint.ts`).

The tool wheel's key is named the same way, left of the strip that shows the tool in your hand (top right): **Hold Tab Tools**, or the key you bound instead (**LB Tools** with a pad). It stands on foot while you have a tool in hand, until you have opened the wheel once, and then never again. A tap of the key only puts the tool away or takes it back, so it does not count. It waits for the phone's line, a car's line and every other prompt, notice and mission line, and it is not shown by touch, where the tools have a key of their own (`engine/page/play-hud/wheel-cue.ts`, `node engine/test/wheel-cue.ts`).

- **Opt-in shifts (`games/voxels-world/places/sf/delivery.ts`):** Players start **off shift** with zero unasked offers. Open DoorSmash, pick **Citywide**, **Food**, or **Markets**, and tap **Sign Up & Start Shift** (`Sign Off` anytime).
- **Multi-order routing & walk-in pickups:** Stack up to 4 orders from real SF restaurants/markets (`places.json`), reorder multi-stop GPS waypoints (`computeMultiStopRoute`), walk through physical shop doors to grab aisle items (`E` at pink shelf markers → green checkout beacon), and deliver to curb-verified sidewalk drop-offs (`findSidewalkDropoff`).
- **Spatial cargo stacking & crash damage (`engine/page/delivery-cargo.ts`):** Pack orders onto your vehicle's cargo grid — vertical pizzas ruin, unsealed soups/drinks slosh on sharp turns and crashes into adjacent slots, heavy bags crush fragile items underneath, and impacts read hit zone and force from `voxelwright:crash`.
- **Live customer chat, style & rewards:** Reply to mid-delivery texts for bonuses (or eat cargo / taunt at your rating's peril), earn double-parking bonuses with 4-way hazards, build a 5-star rating and **Likes (`👍`)**, hang out with NPC couriers (`E`), and spend unified in-game money (`engine/page/money.ts`) on per-vehicle **Upgrades** (Cargo Rack, Thermal Pizza Deck, Gimbal Liquid Mount, Fragile Shock Mounts, delivery lighting) or Auto Stores.

### North Beach pizza run

Available anytime once signed up (or directly via **Phone → DoorSmash → North Beach → Start at Grant Ave**): pick up June's pizza and soup (seal the soup in Cargo), take the streets around Washington Square or smash the reusable striped-fence ramp shortcut, and deliver within 10 m on Columbus Ave for `$65` + tip (unlocking **Sea Glass** pearl in Valet for a hot intact delivery, **Fit shocks** upgrades, ghost replay via **Run again**, and bronze wheels for landing a 6 m square jump or 8 m Union St drift). Getting out calls the order off; whoever took it on foot is stood beside the car (`seatForPickup` in `main/play-features.ts`), and a pickup that falls through puts them back where they were. Checked by `games/voxels-world/test/north-beach.mjs` without a GPU and `games/voxels-world/test/sf-north-beach.mjs` in the city (`--foot` for getting out).

## Free-roam police, wanted levels, chases & shootouts

In solo SF (`games/voxels-world/src/police.ts`, `police-ui.ts`, `?police=0` disables; suspended during Act 0, shared worlds, and podium), SFPD responds dynamically to witnessed crimes:

- **Non-omniscient 5★ escalation:** Unseen/unheard crimes draw no heat. Civilian witnesses trigger a 1.6 s call-in window (interceptable with `F`); police witnesses escalate immediately from **1★** (1–2 patrol cruisers) through **2★–3★** (armed officers disembarking with pistols/rifles, flanking interceptors) to **4★–5★** (up to 6 marked **Caliber Hawk** cruisers + 8 SWAT officers).
- **Pursuits, shootouts & arrest:** Cruisers route via the macro junction graph, flash strobes, project yielding siren cones, and show vision cones + dashed search perimeters on the minimap. Vehicles reduce bullet damage by 60%. Staying `< 5 km/h` within 14 m of a sighting officer/cruiser for 3.5 s triggers **Busted** (returning you at the nearest police station with stars cleared).
- **Clearing heat:** (1) Outrun and break line of sight (`2×` faster cooldown hiding inside a walk-in shop); (2) Drive through any **Garage** for service/respray; (3) Switch vehicles unseen (`60%` recognition range, `2.5×` cooldown); or (4) Call the **Fixer** app (`1★–4★`, 45 s cooldown) or surrender. Verified by `games/voxels-world/test/police.mjs` and `combat-aim-rig.mjs`.

## Health and recovery

You have 100 HP on foot and in vehicles (regenerating 6 s after the last hit). Seated crashes scale by velocity lost with a 0.85 s cooldown and per-hit cap so ordinary collisions never instant-kill a healthy driver. In multiplayer, PvP is on unless either player enables **Passive mode** ([Who can hurt whom](/multiplayer#who-can-hurt-whom)).

At 0 HP, **Wasted** clears wanted stars and respawns you on foot at full health on open sidewalk/street frontage at the nearest hospital, with horizontal player clearance (`>= 1.2 m`), `>= 8 m` of clear walkable street ahead, and an unobstructed follow-camera sightline (`>= 2 m` clear behind, never wedged between walls; in shared cities you lie knocked out up to 45 s unless you press Jump / **Give up**).

## Getting back to dry ground

- **Bay falls:** Entering the Bay splashes with water rings and briefly fades to black in solo play, returning you (and your car, if clear room exists) to the nearest shore facing away from the water.
- **Flipped car:** Resting upside-down/sideways for 1.5 s offers `Hold F to flip back` (touch **Flip back**; `engine/page/flip-back.ts`) or steering roll-over recovery.
- **Unstuck:** Press `Backslash` (remappable) or **Pause → Unstuck** to relocate yourself (and current car) onto nearby flat street-connected ground. Wading through hedges never triggers stuck detection.

Verified by `games/voxels-world/test/sf-recovery.mjs`.

## Act 0 on the Bay Bridge

The three-act intro is **off on first visit** (`OPENING_ON_FIRST_VISIT = false` in `games/voxels-world/places/sf/intro/opening.ts`) and playable anytime from **Settings → Saved game → Play the intro** (or `?intro=1`) without overwriting saved progress, cars, or money:

1. **Bridge & downtown chase:** Opens westbound on the Bay Bridge upper deck at dawn in a pearl-orange **Toro Furia 6.0** pursued by marked **Caliber Hawk** cruisers (`pressure.ts`, `director.ts`), weaving past barricades, taking the Downtown Fremont St exit, using optional destructible shortcuts (scaffold drop, Natoma St boards, Mission St ramp), breaking police vision cones for 8 s, and driving into Mack's **Bay 2** on South Van Ness (beat-level retries on wreck/box-in; **Skip** exits cleanly to free roam).
2. **Act 1 — Mack's garage:** Uncover the Blueprint Core, create a local Citizen ID alias and portrait at the terminal, inspect the three sculpted starters full-size in Bay 2 (**Hoshi WRT**, **Valor Duelist**, or **Marconi 3**), and claim one for Valet.
3. **Act 2 — Street handoff:** Drive out onto South Van Ness, receive Mack's BayOS message after ~3 s, install **Valet**, and take control in North Beach with zero active delivery orders.

**Checks & highway survey:** `games/voxels-world/test/sf-act-zero.mjs --drive`, `sf-intro-play.mjs --dist <built SF>`, `intro-chase.mjs`, `intro-pacing.mjs`, `intro-set-pieces.mjs`, `bridge-road.mjs`, and the legacy US-101 highway route survey (`?intro=1&route=101`, `games/voxels-world/places/sf/intro/chase-route.ts`, `engine/sf/intro/route.ts`, `games/voxels-world/test/intro-route.mjs`, `sf-intro-route.mjs`).

## Interface and hardware finishes

All game controls share **Voxelmorphism 2.0** (`DESIGN.md`, `engine/kit/css/hardware-v2.css`): 7 unified **Finish & Fittings** themes (`vw.hwBuild`) driving the settings console, slim HUD (`alloy`/`walnut`/`smoke`/`opal`), weapon wheel, bug console, garage respray, Studio, and blog links, while BayOS Phone and the World Map stay frosted-obsidian software. Opening the phone automatically stows Settings so overlays never collide.

## What the game remembers

One `localStorage` entry (`voxelwright.save`, owned by `engine/page/save.ts`) stores per-browser state (use `/save-transfer/` to export/import across hostnames; multiplayer identity is per-origin):

| Record | Contents | Owner |
| --- | --- | --- |
| `place` | Last on-foot coordinates, facing, realm, release | `remember.ts` (1 Hz when moved) |
| `car` | Last driven car model, paint, respray colour/finish, parked position | `remember.ts` |
| `visit` | First/last visit timestamps and count | `remember.ts` |
| `intro`, `driver` | Intro progress/completion, local Citizen ID alias, character, awarded starter | intro / `driver.ts` |
| `money`, `owned` | Unified in-game balance (`balance`, `earned`, `spent`) and owned Auto Store vehicles | `money.ts`, `auto-stores.ts` |
| `loader` | Chosen loading sequence | loading page |
| `pref:<key>` | All persisted settings & progress (`vw.ad-boards.v1`, `vw.unlocks.v1`, `village.sf.jetpack`, `village.sf.lockers`, `vw.hwBuild`, `vw.keybinds.v1`, `vw.fov.v1`, `vw.speedUnit`, `vw.showSpeedo`, `vw.drive-touch.v1`, `voxelwright.stunts.v1`, `voxelwright.race.best.v1`, DoorSmash/North Beach records, graphics/screen/audio/comfort prefs) | `PREFS` in `save.ts` |

- `place` and `car` are not written in multiplayer, scenarios, the first view, or during intro/arrival.
- Corrupt records are backed up to `voxelwright.save.aside`; multiple tabs merge per-record without losing purchases or finished intro state; private/blocked storage plays normally in memory.
- **Outside the save:** Secrets/tokens (`models.ts`, `connect.ts`, `ask.ts`, `sound/radio-providers.ts`), shared blog theme keys (`vx-sky`, `vx-theme`), snapshot thumbnails (`village.realm.shot.*`), crash black box (`vw.crashbox.v1`), and per-tab `sessionStorage` (`village.me`, `village.join`, `village.master.agreed`).

## Query parameters

Common URL flags for the San Francisco realm (`./world`) and local page server (`engine/serve.ts`, `/city`). Out-of-range numbers clamp; invalid values are ignored ([what the page refuses](/engine-page#what-the-page-refuses)).

| Parameter | Scope | Effect |
| --- | --- | --- |
| `start=clay` | Realm | Wet blue-hour Clay St free-roam start with red Toro Furia (leaves save untouched) |
| `at=x,y,z`, `look=yaw,pitch`, `ll=lat,lon`, `fov`, `roll` | Both | Explicit spawn coordinates/earth lat-lon, orientation, lens (`fov` overrides saved FOV) |
| `first=0\|1`, `arrival=0`, `walk=1` | Realm / Both | Toggle first view, open map picker directly, or force on-foot start |
| `intro=1\|0`, `delivery=1` | Realm | Launch/skip optional intro (`&route=101` for highway test); start K3 garage delivery |
| `garages=0`, `stores=0`, `heist=0`, `police=0`, `ads=0`, `neighborhood=0` | Realm | Disable individual SF free-roam features |
| `hour=0..24`, `rain=0..1`, `haze`, `clouds`, `gatefog=0..1.5` | Both / SF | Pin time of day, weather, haze, clouds, or Golden Gate fog |
| `quality=min\|med\|high\|ultra`, `tier=phone\|tablet\|igpu\|desktop\|ultra\|xr\|auto` | Both | Force graphics preset or device budget class |
| `bench=0\|1`, `pace=1`, `debug=1`, `fps=max`, `scale`, `detail`, `targetcap=0.5`, `rest=0`, `suntiles`, `ahead=0` | Both | GPU probe, frame-pace recorder, debug overlay, resolution/render diagnostics |
| `shadows=0`, `mirrors=0`, `maps=0`, `gi=0\|1`, `restir=0\|1`, `sky_lut=0`, `vol_clouds=0`, `froxel_fog=0`, `ambient_air=0`, `dyn_shadows=0`, `cluster_lights=0`, `tsr=legacy`, `grass=0`, `avbd=0`, `billows=0`, `ragdolls=0`, `trails=0`, `fire=0` | Both | Individual pass and VFX diagnostic toggles |
| `hud=wheel\|context\|quiet`, `hw=<preset>`, `seat=0\|1`, `appshell=0`, `status=1`, `kit=plain` | Realm / Both | HUD mode, hardware finish preview, opt-in driver seat camera, app-shell toggle |
| `poweredStrike=1`, `rupture=1` | SF, solo development builds | Add the **Powered Strike** tool; with it, `rupture=1` makes walls tear open round a powered runner, with the dust and sound of it ([how to try it](https://github.com/voxelwright/voxelwright/blob/main/kits/test/motion/powered-strike.md#local-sf-playtest)) |
| `jetpack=1`, `noclip=1` | SF | Grant jetpack for the visit; enable free-eye flight on `B` |
| `street=0`, `people=0`, `heroes=0`, `streetModel=<id>`, `sculptedCar=0`, `huskHold=1`, `huskVariant=phone\|desktop` | Realm / Both | Traffic, pedestrians, landmarks, and sculpted-vehicle streaming diagnostics |
| `avatar=<slug>`, `npcAvatar=<slug>` | Both | Equip a local packed `.chr` character on the player (`player-one` default) or NPCs |
| `sound=0`, `music=1`, `audio=synth`, `radio=0\|1\|baydrive\|twinpeaks\|fillmore` | Both | Audio, music, synth fallback, and starting radio station |
| `shared=1`, `realm=id`, `name=`, `lobbies=1`, `master=`, `lobby=`, `release=digest`, `voices=babble\|speech` | Server / Both | Multiplayer server/lobby connection and voice synthesis |
| `stage=workbench`, `env=podium\|city`, `light=`, `asset=`, `assetType=`, `variant=`, `studio=0\|1`, `headless=1` | Server | Studio Podium / Asset Workbench stage, lighting presets, and T3 Studio IDE toggle |
| `scenario=<name>`, `seed=N`, `boards=0\|1\|edit`, `telemetry=0\|1`, `packs=0`, `far*`, `making=1` | Local / Realm | Deterministic QA scenarios, landing boards editor, telemetry, far-stream and making flags |

## Where it lives and how it is checked

### Compare two runs at a wall

Build the core with `npm --prefix engine run core`. From the repository root, compare the same sprint on the offline traversal course at 30, 60 or 120 Hz.

```sh
runs=$(mktemp -d)
for shot in glass offset brick; do
  node kits/test/motion/breach.ts "$shot" 60 > "$runs/$shot.json"
  node scripts/gameplay-lab.ts "$runs/$shot.json" --text
done
node scripts/gameplay-lab.ts "$runs/glass.json" "$runs/offset.json" --text
```

The runner sprints toward decreasing Z. Just after the 1,000 ms sample, a blast clears the target cell. A direct hit on glass should let the runner through. Moving the strike 5.4 m sideways leaves glass in the way. The brick run follows the runner for four seconds. Loose bricks can slow them down, but they should reach two metres past the wall on the same line without jumping. This control places the blast one cell into the wall. A rocket hitting the outside face can leave a different opening and needs a separate run in the game.

In each capture, `firstImpact` marks the first controller step after the blast with a reported push against the sprint. The solver skips standing-world contacts with closing speed below 0.8 m/s (`STRUCK_FROM`) and retains at most eight hits per answer. An earlier soft touch can go unreported. The capture shows the strongest reported opposing hit in that step, or `null` if none was reported during the run. Use `step` and `t` (elapsed ms at step end) to find the matching keyframe. The exact substep is unknown.

- `otherId` is zero for the standing world or the ID of the body hit. The solver supplies the contact point `at` and `material`, marked `unknown` if unresolved. For a standing hit, `candidateCell` names a solid only if `world_stops` finds one at that point at step end. Body hits always have a null candidate. The solver does not expose the exact voxel.
- `runner` gives the controller box size, centre, rotation and grounded foot count at step end. `speedLost` compares forward speeds across the whole step. `took` measures the individual hit along its push direction, whose Z component is `pushZ`. The displayed foot speed can lag behind.

Gameplay Lab prints the first opposing hit beside the crossing and final speed. Inspect `approach.firstImpact` in its JSON for the keyframe index and the new speeds in metres per second. To inspect the surrounding frames, use `--t-ms` with `stepEndMs`. An older capture without the probe has unknown impact evidence. Comparing one with a newer run reports incomplete data.

For a slowdown, compare three moments in `approach.solver`. All its speeds are in metres per second.

- `firstHit` gives the closing speed along the contact normal. For a known fragment, check its cell count, low corner at birth, birth step and last earlier reported hit against the world. A world hit can be a bounce. It cannot establish ongoing support. Negative `forwardMps` means the fragment moved toward the start between the last two pre-contact positions. Missing samples give `null`.
- `largestLoss` gives the step with the largest drop in the runner's forward speed after the blast. Check every opposing body ID there against the first hit. A step can lose speed without a reported hit. Simultaneous reports do not establish which impact caused the loss.
- `crossing` pairs the solver speed with the eased foot speed at the first sample beyond the far face. Both can be much lower than the final speed. No crossing gives `null`.

The raw `solverSteps` start with the sample just before the edit and continue through every remaining controller step. Older captures have no solver history. Compare two new captures to detect the first change in speed or reported contacts. Mixing old and new gives an incomplete comparison.

Raw positions and sizes use 10 cm cells, speeds use cells per second and the camera uses metres. This injected blast has no projectile flight, rendered frames or audio. Neither the cleared cell nor a foot crossing establishes full body clearance or what the opening looks like in the street.

### Check a round trip in a real storefront

Use `kits/test/motion/breach-approach.ts` with a local SF release and the expected core digest. The setup and flags are in `kits/test/motion/breach-approach.md`. The runner fires once on approach, crosses two metres into the shop, then backs up one metre outside. The report checks the pre-shot wall against each actual path. A detour through a doorway fails even if the runner travels far enough.

Check `entry` and `exit` separately. Each records the slowest speed within a metre of the wall and the contacts when the runner first drops below 4 m/s or 1 m/s. A round trip can include a complete stop. The final snapshot may include settled debris, so use the solver samples to investigate what happened on arrival.

### Separate moving fragments from settled rubble

Use a second offline control to see why a straight sprint slows down. It uses the same supported floor, a 30 cm wall and the rocket pressure wave. It traces a ray at one second and immediately applies the impact. There is no projectile flight. Start with one material and rate. Omit both filters to run brick, plaster, wood, glass, steel and concrete at 30, 60 and 120 Hz.

```sh
node kits/test/motion/breach-debris.ts --material brick --fps 60
node kits/test/motion/breach-debris.ts --material brick --fps 60 --struck
runs=$(mktemp -d)
node kits/test/motion/breach-debris.ts --json > "$runs/debris.json"
```

Each group shoots from both sides with two aim offsets. The default rounds the face position like the SF weapon. The experimental `--struck` option puts the voxel blast in the first solid cell. Both keep the pressure wave at the face. Compare these three runs within each shot.

- `normal` records what the solver does on its own.
- `dust-at-rest` marks the initial fragments as passing. They can still hit the runner, then disappear on settling. This flag also affects how other bodies pile up.
- `remove-at-birth` cuts away those same fragments immediately. The initial rubble and surviving wall remain. This gives a control for how much the loose bodies affect entry.

The last two runs are diagnostic interventions. Both verify the starting panel, the initial fragments and the opening before movement resumes. A change can also wake neighbours or affect subsequent contacts. Keep the ordinary run as the gameplay result.

Read `firstLoss` from three metres before the near face. It records the first forward speed below 4 m/s, foot height, lateral drift, grounded feet and opposing contacts. Compare with the previous sample in `speedBeforeMps`. The time in `recoveredMs` runs from this first loss until forward speed first returns to 4 m/s. It is `null` without a loss or a recovery. Body zero means the standing world. A cell count identifies a fragment from the initial blast. The solver reports only the strongest contacts, so an empty list cannot rule out a collision.

Check `slowest` from one metre before the near face to one metre beyond the far face. The sustained count requires 4 m/s throughout that window as well as a fast crossing. `stalledMs` adds up the samples below 1 m/s in the window. A runner can stall, regain speed and still post an excellent crossing speed.

When the runner reaches two metres inside, reverse for up to two seconds. `returnMs` measures the time to get one metre clear on the starting side. A missing entry or a failed return gives `null`. Check `maxDriftM` and `returnDriftM` separately. On a real facade, verify both crossings against the wall before the shot so a detour through a doorway cannot pass.

The first count requires the feet to reach two metres beyond the wall within five seconds from the start. The second also requires at least 4 m/s of solver speed at the first far-face crossing. Use `--json` to check shot placement, lateral drift, speeds and the number of cells that filled in again (`refilled`). That count samples a fixed strip two seconds from the start. It covers the central 40 cm, from 30 cm to 1.7 m above the floor, through the wall and 30 cm beyond each face. It counts standing cells that were clear immediately after the blast. A moving body can still be in the way when that count is zero.

### Check the opening above a window sill

Run `node games/voxels-world/test/house-rooms.mjs` and `node kits/test/motion/window-entry.test.ts` for the generated café and the smaller traversal fixtures. Breaking the lower pane alone leaves a rail across the opening. Breaking the middle rail too lets the walker clear the remaining inner lip by raising the feet one cell while keeping the hands on the original sill. The probe reports the higher path in `crossingY`. A shoulder against the stone divider still blocks entry.

An `open` result checks the current static opening and the landing. Check again after an edit or a collapse. The test does not play a climb or sweep the walker against moving fragments.

### Check the last instant of a running punch

Run `node kits/test/motion/powered-strike.test.ts` for the offline strike. Compare the same approach at 30, 60 and 120 Hz. A wall that enters reach 145 ms after release should take one hit. At 30 Hz the next frame ends at 166.7 ms, so the strike samples the runner’s position at the 160 ms deadline between the last two measured positions. A contact at 161 ms must miss. The ray uses the current facing, so a turn away or a cancellation can still prevent a hit.

Use `node kits/test/motion/powered-strike.ts chain 60` to see the runner cross two glass walls and stop against steel. This course tests contact and passage with the local solver. It covers neither the live controls nor how the runner is drawn. `kits/test/motion/powered-strike.md` has the sustained run, the live tool and what ends a hold.

### Checks by area

Run checks from the repository root (or `npm --prefix engine run check -- --only <name>`):

| Area | Primary source | Checks |
| --- | --- | --- |
| Input, keys & modes | `engine/page/input.ts`, `keys.ts`, `actions.ts` | `engine/test/keys.mjs`, `keys-stay.mjs`, `games/voxels-world/test/input-stack.mjs` |
| Arrival, entry & boot | `engine/page/first.ts`, `entry.ts`, `homecoming.ts`, `games/voxels-world/places/sf/main/boot-gate.ts` | `engine/test/homecoming.mjs`, `sf-entry.mjs`, `sf-arrival.mjs`, `arrival-ready.mjs`, `games/voxels-world/test/boot-honest-gate.mjs` |
| Characters, motion & parkour | `engine/page/person.ts`, `traverse.ts`, `decks.ts`, `swim.ts`, `kits/characters/` | `engine/test/person.mjs`, `character-look.mjs`, `character-shadow.mjs`, `kits/test/traverse.mjs`, `motion-set.mjs`, `character-skin.mjs`, `weapon-clearance.mjs` |
| Jetpack | `engine/page/jetpack.ts`, `games/voxels-world/places/sf/features/jetpack-find.ts` | `engine/test/jetpack.mjs`, `jetpack-flight.mjs`, `games/voxels-world/test/jetpack-find.mjs` |
| Driving, entry, bailout & wheels | `engine/page/living.ts`, `car-entry.ts`, `wheels.ts`, `summon.ts`, `kits/vehicles/drive-cam.ts` | `engine/test/living.mjs`, `kits/test/drive-feedback.mjs`, `drive-cam.mjs`, `seat-view.mjs`, `zero-voxel-cars.mjs`, `games/voxels-world/test/car-entry.mjs` |
| Traffic, stunts, dares, garages, stores, heist | `kits/open-world/street/index.ts`, `engine/page/stunts.ts`, `games/voxels-world/places/sf/{free-roam,garages,auto-stores,showroom}.ts` | `engine/test/street.mjs`, `stunts.mjs`, `sf-garage.mjs`, `games/voxels-world/test/{free-roam,garages,sf-garage-doors,auto-stores,heist}.mjs` |
| HUD, radial wheel, settings, feedback | `engine/page/{hud,play-hud,hud-shell,radial,tachometer,realm-ui,feedback}.ts` | `engine/test/{driving-hud,mobile-hud-craft,onfoot-radial-craft,weapon-wheel,wheel-glass,settings-console,settings-craft,feedback-phone,feedback-craft}.mjs`, `games/voxels-world/test/ui-gates.mjs` |
| Map, GPS, gamepad, sky, radio | `engine/page/{minimap,map-search,gps,gamepad,modes,weather}.ts`, `engine/page/sound/radio.ts` | `engine/test/{sf-map,gamepad,radio,radio-ui}.mjs`, `games/voxels-world/test/{map-search,almanac,sf-modes}.mjs` |
| Combat, tools, police & recovery | `kits/combat/combat-tools.ts`, `engine/page/{cleave,rewind,wand,ragdoll-live}.ts`, `games/voxels-world/src/police.ts` | `engine/test/{tools,wand,spells,ragdoll-live}.mjs`, `kits/test/{combat-tools,weapon-roster-recoil,combat-bone-panic}.mjs`, `games/voxels-world/test/{police,combat-aim-rig,sf-recovery}.mjs` |
| BayOS Phone, DoorSmash & North Beach | `engine/page/{phone,delivery-cargo,delivery-vehicles,money}.ts`, `games/voxels-world/places/sf/{delivery,north-beach}.ts` | `games/voxels-world/test/{bayos,delivery,doorsmash-ui,north-beach,sf-north-beach}.mjs`, `engine/test/{phone-keyboard,phone-input-overlay}.mjs` |
| Optional intro & highway survey | `games/voxels-world/places/sf/intro/`, `features/intro.ts` | `games/voxels-world/test/{act-zero,mack,sf-act-zero,sf-intro-play,intro-chase,intro-route}.mjs` |
| Saves, billboards, signs, eggs, Studio | `engine/page/{save,boards,eggs,recorder}.ts`, `games/voxels-world/places/sf/ad-boards/`, `engine/studio/` | `engine/test/{save,save-page,sf-boards,sf-eggs,sf-lockers,youtube-skyline,scenarios}.mjs`, `games/voxels-world/test/{ad-boards,telemetry,studio}.mjs` |
| PBR street trees, palms, branches & concrete wells (`?treeMesh=0` for voxel A/B, #2647) | `engine/page/{street-tree-atlas,street-tree-mesh,street-trees,street-tree-view,tree-veil,fallen-trees}.ts` | `engine/test/{street-tree-atlas,street-tree-mesh,street-trees,street-tree-view,tree-veil,street-tree-look}.mjs` |

Sign and egg authoring tools (run from `engine/`):

```sh
cd engine
node sf/boards.ts edit
node sf/boards.ts check
node sf/boards.ts seat linkedin --roof --pixel 755,300
node sf/add-egg.ts <youtube link> --says "phrase one, phrase two" --title "Short Title" --id short-id
node sf/lockers.ts
```
