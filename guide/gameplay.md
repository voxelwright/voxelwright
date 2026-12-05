---
title: Playing San Francisco
description: Everything a player does in the San Francisco realm, from the first view to driving, the map, the gamepad, the sky and the eggs.
---

The San Francisco realm is the engine's own page (`engine/page/main.ts`) run with the realm's record, `engine/sf/realm.json`. The still picture of the skyline is the first view, and it is zahynailo.dev's front page now: a slim bundle of the same page that draws it, its signs, eggs, radio and settings and nothing of the game, where the PLAY / FREE ROAM sign opens voxelwright.world in a new tab ([the site](/site#the-realms-first-view-at-)). voxelwright.world opens straight on the interactive 3D map with a scenic default spot pre-selected (North Beach, Columbus Ave framing the Transamerica Pyramid). A visitor presses **Play here** to dive straight into sunlit 10 cm streets or picks a different starting spot first, then walks, flies and drives through the city. Every control, every address option and the code behind each are below.

```mermaid
stateDiagram-v2
  [*] --> FirstView
  FirstView --> OnFoot: PLAY sign → Map → Start
  OnFoot --> Flying: B
  Flying --> OnFoot: B
  OnFoot --> Driving: E beside a car
  Driving --> OnFoot: E
  OnFoot --> FirstView: Backquote, or Back to the view
  Flying --> FirstView: Backquote, or Back to the view
```

## Controls

The letter keys the page owns are listed in `engine/page/keys.ts`, and `node test/keys.mjs` (in `engine/`) fails on a key the page listens for that is not listed there. A dash means the action has no control on that device.

| What | Keyboard and mouse | Touch | Gamepad |
| --- | --- | --- | --- |
| **On foot** | | | |
| Move | W A S D | Drag on the left half of the screen | Left stick |
| Look | Mouse, after a click locks the pointer | Drag on the right half | Right stick |
| Run | Hold Shift, including while passing pickup and vehicle prompts (walking is a third of running pace) | - | Hold LB or L3 |
| Jump, or open the canopy in the air | Space | Jump key (Chute in the air) | A / Cross |
| Switch between walking and flying | B | Fly / Walk key | D-pad down |
| Camera behind you or in your head | V | - | R3 or D-pad up |
| Get in a car, use an egg's thing | E, beside it | Tap its cue | Y / Triangle |
| Summon a sports coupe | G (not in a shared world, when not facing an NPC) | - | - |
| Greet, antagonize, defuse or intercept an NPC (within 6 m ahead) | G (Greet), H (Antagonize), F (Defuse after antagonism, or Intercept an active witness) | Tap the contextual prompt buttons | - |
| **Flying** | | | |
| Move along the view | W A S D | Left half | Left stick |
| Up and down | Space, and C or Left Ctrl | Up and Down keys | A / Cross, and B / Circle or LT |
| Faster | Hold Shift (5 times); the wheel sets the speed | - | Hold LB or L3 |
| **Tools** | | | |
| Open the tool wheel | Hold Tab, point at a slot and let go to pick | Tool key | LB / L1 (press again to pick) |
| Go through the tools in a slot | While holding Tab, point at the slot and use Q / E or the mouse wheel | - | - |
| Swap back to the previous tool | Tap Tab (only among pinned tools once any are pinned) | - | - |
| Pin a tool for the quick swap | Right click its slot in the wheel (again to unpin) | - | - |
| Pick a tool | 1 to 9 (in the open wheel, its slots), or a wedge of the wheel | A wedge of the wheel | - |
| Use the tool | Click | Use key | RT, X / Square or RB |
| Draw a Cleave (tool 6) | Click to take the point out, then press, drag and let go; right click or Esc puts it away | Use key three times: point, begin, let go | - |
| Stop time, wind it back | T (when nothing is held): tap to stop, hold to wind back, tap again to let go | - | - |
| Set what is ahead alight | F | - | - |
| Take the wand | Q | Wand on the wheel | - |
| **Driving** | | | |
| Throttle, brake and reverse | W, S | Gas and Brake (under the right thumb), or Brake alone with auto gas ([touch schemes](#touch-driving)) | RT, LT (analog) |
| Steer | A, D | Arrows (the default), a wheel, a slide or tilting the phone, under the left thumb ([touch schemes](#touch-driving)) | Left stick |
| Drift (handbrake) | Hold Space | Hold Drift (beside Gas) | A / Cross (analog) |
| Boost | Hold Shift | Hold Boost (above Gas) | B / Circle |
| Burnout, then launch | Hold W and Space at a standstill, then let go of Space | Hold Gas and Drift at a standstill, then let go of Drift | RT and A, then let go of A |
| Change how touch drives | - | Settings, Controls… | - |
| Next camera | C | Cam (top-right utility rail) | RB or D-pad down |
| Look back | Hold X | - | Hold LB |
| Headlights | L | - | - |
| Horn | Hold H | Hold Horn (top-right utility rail) | L3 |
| Next FM station | N | Radio key (landing corner, top-right on foot/driving) | - |
| Open the radio picker | Shift+N (R while driving) | Radio key, Radio in Settings, or tap the station toast | - |
| Repair car | F | Repair (appears in top-right rail when damaged) | D-pad right |
| Straight into the seat, and back (landscape) | V | Seat (hover things); while driving, Cam goes round to the seat. Never on an upright phone | R3 or D-pad up |
| Get out | E | Exit (top-right utility rail) | Y / Triangle |
| **Map** | | | |
| Open and close | M (once in the city), Esc closes | Tap the minimap | View / Share |
| Quick POI search | `/` focuses search, Enter commits, Esc clears | Tap search bar or category pill | - |
| Route to a place | Click it, a pin, a search result or a chip | Tap it | - |
| Clear the route | Backspace, Delete or a right-click | - | - |
| Zoom | Wheel, = and - | Pinch | - |
| Pan | Drag, W A S D or the arrows | Drag | - |
| Turn and tilt | Right-drag or Shift-drag | - | - |
| 2D or 3D | 2, 3 | 2D / 3D button | - |
| **Anywhere** | | | |
| Make something from words ([making](/making)) | Enter opens the ask bar (where the realm does not make things, Enter opens the eggs' line). Put away with Esc, its close key or a press off it, it keeps what was typed, and its picture or link, until they are sent | Ask bar | - |
| Type an egg's phrase | / (and Enter in the first view) | - | - |
| End an egg | Esc | Tap the banner (first view) | - |
| Open the billboard ahead | O | Tap the board | - |
| Pull up or stow the smartphone (DoorSmash & apps) | Up Arrow, or P (solo) | Tap the Phone button | - |
| Enter a store or restaurant, grab aisle item, or deliver | E, at the shelf or drop-off, or within 3.5 m of a store's front while looking at its door (the cue shows only then) | Tap its cue | - |
| Back to the first view | Backquote (under Esc) | Back to the view, in settings | - |
| Hour back or forward 30 minutes | [ and ] | Hour fader, in settings | - |
| Rain on or off | R | Rain, in settings | - |
| Reset the world (asks first: Keep playing, or Reset the world; clears smoke, billows, smoke grid, crumbs, grass marks and blast flash, as does switching realms) | Backspace, then 2 | Reset world, in settings | Menu, then Reset world |
| Report an issue (canvas + last 30 s trace) | F8, `/bug <note>` on the ask bar, or Report in settings | Report, in settings | - |
| Quick Race in San Francisco: open the menu (Enter starts), end a race; restart while one runs (R wins over rain and the radio then); the special ability; on the finish card race again, next course or free roam ([racing](/racing)) | F6; R; X; R, N, F | - | - |
| Race Tuner: grip, drift bias, steering curve, chase camera spring and FOV, motion blur, street neon, audio ducking (kept in the browser; Export Preset JSON) | F7 | - | - |
| Toggle Studio IDE (local dev only) | Cmd/Ctrl+Shift+I | - | - |
| Mirrors, shadows, traced shadows, heat view | Shift+M, L, K, H (on foot) | - | - |
| In a [shared world](/multiplayer): pick up, throw, portal, realm wheel | G, T, P, Shift+Tab | - | - |

While you drive, the car's mode is solid. Keys the page hears before any mode still work (Enter, `/`, O, M and Shift+M among them), but the hour, rain, reset, K, G and Backquote wait until you are out; F repairs the car you are driving instead of lighting a fire. In solo play it also restores the collision hull and any wheels knocked off in a crash. Parts cut off with Cleave stay gone.

In a race, F6, R, X and the finish card's keys are the race's, and the race holds the car through the countdown and owns its boost ([racing](/racing)).

Riding something other than a car (a flying or hovering thing, or one that jumps) uses the schemes in `SCHEMES` in `engine/page/living.ts`: W and S, A and D, then Space and C to rise and sink, Q to roll over (hover) or Space to jump (ride). The wand ignores Q while `mounted` is live (`engine/page/wand.ts`), so on a hover vehicle Q rolls it over (and the touch key **Roll over** works too). The ray marcher draws mirrors, shadows and glass; [the engine](/engine#glass) explains how.

## Opening the city

From its first byte until it is ready, the realm's page shows a loader (`engine/page/loading.html`) over a card with the city's name, five cells for its stages (the graphics card, the engine, the skyline, the streets, the view) and a bar. It has three ways to load, chosen under **Loading screen** in realm settings (kept in the game's save, `engine/page/save.ts` record `loader`, and shown the next time the city opens) or for one visit by `?loader=podium`, `?loader=postcards` or `?loader=fog`:

- **Podium**, unless you choose otherwise: the newest Richter K3 in black on the [Car Podium](/studio#the-hosted-car-podium-studio-voxelwright-world) under its Heat Neon rig (`nfs-neon`). The engine films the podium build itself, gliding between the podium's own camera presets in five slow moves (a push in from the corner, across the nose, down to the wheel, round the tail, a crane up), drawn at twice the size and shrunk so edges stay smooth, and cut into a 20-second loop with fades through black and one light flash (`engine/sf/loading-podium.mjs`). It is a video, so it plays smoothly while the engine starts; its first frame is shown before it.
- **Postcards**: the city at five of its best angles (Alamo Square with the skyline behind at sunset, the Golden Gate from Crissy Field at sunset, downtown lit at night, Russian Hill above the bay in the morning, and over the city to the bay at golden hour), painted by the engine in its look themes. Each pans slowly and dissolves into the next (`engine/sf/loading-postcards.mjs`).
- **Fog**: the first view under Karl the Fog, which sinks and burns off as each stage ends and clears over the live picture.

The podium and the postcards dissolve into the live picture when the city is ready. With reduced motion they hold still and cross-fade; on a link that asks to save data the podium shows its stills rather than the film. A phone held upright gets the podium's upright film and the postcards' own pans. Where the build carries nothing for the one chosen, the fog loads instead.

## The first view and the PLAY sign

The first view is a still picture from Ina Coolbrith Park (`engine/page/first.ts`). It is what zahynailo.dev shows at `/` (`engine/page/landing.ts`), where PLAY opens voxelwright.world in a new tab. voxelwright.world itself opens on the map as if PLAY had been pressed (its page carries `data-opens="map"`, `deploy/assemble.mjs`); `?first=1` keeps the first view there, and Esc or **Back** on the map returns to it. No key moves the eye, no drag activates a sign or locker, and no click takes the pointer. Only the settings gear (time, weather, graphics, window glow/equalizer and Credits), the lockers count and the signs answer. The lockers' grid ends with one square for any YouTube video: choosing it shows a link field under the grid, with the videos watched lately (`engine/page/youtube-skyline.ts`). Enter, NumpadEnter and `/` open the eggs' line (which also accepts any YouTube link directly). Single YouTube videos up to 15 minutes are prepared on demand into the same compact MP4 format as built-in eggs (`deploy/yt-egg-server/`) so Ambilight, the live Skyline Equalizer, and native sky-gap drones + fog all work; playlists, livestreams, and longer videos fall back seamlessly to the official YouTube IFrame portal with window and drone cutouts. `?first=0` skips the first view. The realm hides the line of numbers (frame time, memory, position) unless the address has `?debug=1`.

The way in is a neon sign on the corner of 555 California St, the tallest thing in the first view: a theatre blade that reads FREE ROAM down its length, under a big arched arrow that says PLAY and points down at it (`engine/page/neon.ts`, the board `explore` in `engine/sf/boards.json`). Its letters run the Castro Theatre's chase: cyan edges alone, the words red twice, then red letter by letter from the top. The arrow's word lights a letter at a time and its bulbs run towards the blade. Hovering or focusing it lights every letter. Clicking it opens the map (`engine/page/entry.ts`). `engine.explore.state` moves through `idle`, `picking`, `going`, `in` and `leaving`:

1. **Click, tap, or press Enter on the PLAY sign**: immediately opens the full-screen 3D WebGPU map of San Francisco (`engine/page/minimap.ts`) with an iconic default scenic spot selected (**North Beach**, Columbus Ave facing the Transamerica Pyramid). As soon as the map opens, location-independent resources (MAP1, citywide far model, road marks, off-thread vehicle smooth faces via `streetLife.prewarm()`, and the sculpted sports coupe via `carSummon.prewarm()`) and the selected spot's tiles, 10 cm voxel sectors and street graph begin preloading in the background. Pick a different starting spot by clicking the map, choosing a landmark or park along the bottom, or searching for a place. Preloading follows your selection. Press Esc or **Back** to return to the first view.
2. **Play here** starts at the selected spot. On a wide desktop window the button is centered below the initial spawn pin. Press Enter when the button has focus. This runs the 3D Map-to-Reality Optical Dive straight from the current map camera with zero jump, locking the live voxel and far-model camera pixel-for-pixel behind it, optically dissolving the stylized map into 10 cm streets, and swinging behind your body on foot. Any key or tap after 420 ms skips to the end once tiles arrive. With `prefers-reduced-motion` the picture holds a still frame with a stage cue (`Heading to …`) while tiles arrive, then cross-fades straight onto the street.
3. **Back to the view** (Backquote, or the button at the foot of the settings panel) arcs smoothly back to the park. You get off any vehicle first. The world is not reloaded: what you broke stays broken.

### The arrival

With `?arrival=1` (until it becomes the default) the game skips the map picker. Until the map has drawn, a cover in the map's sea colour sits under the loader, so the loader fades onto the map and never onto the first view. Once the realm is ready, the map opens over downtown from the north-west: the Transamerica Pyramid, 555 California and the Salesforce Tower stand out of the Financial District, with the Bay Bridge beyond. Its pin names where you are (**You · Washington Square**). Then it comes down onto you in swift, eased drops, each with a soft whoosh and a short pause; the map never turns. There are three drops, or four when you were across the city. The map stays a map until the last, slower drop, which waits until the street where you are is drawn up close and then melts the map into the 10 cm streets. The camera then swoops down an arc from above and behind you, kept on you all the way, and settles behind you on foot. The game's controls stay hidden until you are down. The title says where you are (**Welcome back · Washington Square**) (`engine/page/homecoming.ts` decides, and `engine/page/entry.ts` `arrive` flies the camera).

- **Where:** your saved place on foot (the `place` record), stood on exactly when there is room for a body there. Without one, it is where you left your last car. Without either, it is Columbus Ave in North Beach, facing the Transamerica Pyramid.
- **What you are doing:** if a bench in a square or a café's table is within 50 m (a square's benches line its paths), you are sitting at it reading your phone, and nobody else sits at that bench or table. Otherwise, if a shop front is within 30 m, you stand at its door looking at your phone. Otherwise you stand where you were. You get up and put the phone away as soon as you walk, fly or drive.
- **Your car:** the last car you drove (the `car` record) is made again and parked at the nearest kerb, one in front of you rather than behind, so it is in the view you arrive to, and a notice says it is yours (**Your blue sports coupe is parked nearby**), in the colour a garage resprayed it if it did (**Your teal sports coupe…**). That is the garage's car in its model and colour, or a street car such as the Richter K3 in its paint. It is parked where you left it if that is still clear street within 25 m, else at the nearest kerb a few metres away. A made thing, or a car left more than 4 km away, is not brought.
- **Skipping:** any key or tap after 420 ms skips to the end once the tiles round the place have arrived.
- **Reduced motion:** two still pictures of the map, the first over downtown and the second over your place, then the street fades in. The camera does not move.
- Nothing is remembered while the arrival plays. **Settings → Choose a place** opens the map, and its **Visit** dives anywhere.

`node engine/test/homecoming.mjs` checks the rules without a page. `node engine/test/sf-arrival.mjs` runs the arrival in San Francisco on a desk and a phone, from a save, from no save and with reduced motion.

A realm with no sign that leads in (`?boards=0`) enters on any key or click on the picture. Wishes made without an explicit wand target (`engine/page/maker.ts`) check overhead clearance and afternoon sunlight so a first wish made on a rooftop (such as the arrival roof of 555 California St, beside the PLAY sign) steps clear of sign legs, panels, and shadows into open sunlit space in view.

## On foot and flying

Your body (`engine/page/person.ts`) runs at 4.5 m/s with Shift and walks at a third of that. It jumps 0.74 m (`AS_IT_IS`). Space in the air opens a canopy when there are 3 m clear below. It sinks at 4 m/s, steers at 7.5 m/s with the walking keys, and folds when your feet touch something (`CANOPY`). It is a round dome 3.6 m across, sewn of twelve panels in orange and cream courses, on twelve lines down to the risers in your hands, and it fills from folded over its first half second (`CHUTE` in `engine/page/people.ts`). A long coat's skirt is two panels that swing with the thighs (`SKIRT_SWING`), and meadow grass grows ankle to shin high (`BLADE_TALLEST` in `engine/page/grass.ts`); `engine/test/world-art.mjs` measures all three.

B leaves the body and flies the eye free (`walk` in `engine/page/main.ts`). It starts at 12 m/s. The mouse wheel multiplies the speed by 1.25 or 0.8, between 1 and 400 m/s, and Shift multiplies it by 5. Above 400 m the eye also speeds up with height, so space is reachable.

## Driving

### Getting in

Stand within 4.5 m of a parked car (or 3.5 m of a charging depot robotaxi) and the cue says `E  drive the` or `E  Take the` and its paint-aware name (for example `white saloon` or `yellow taxi`). Press E or tap the cue. The three nearest parked cars within 12 m of your feet are woken so they can be entered, at most four at a time (`engine/page/street.ts`). Each drawn parked car is settled onto its four-wheel spring equilibrium stance (matching the physics solver's pitch, roll and suspension sag, and re-settled once its finest terrain tile arrives) and placed directly without an upward hop, while animated wheels reset their suspension state on teleport from the spawn sky (`engine/page/wheels.ts`), so waking causes no visible jump. A stopped live traffic car within 2.8 m on the same level shows `F  Take the` on the desktop play HUD so nearby traffic never steals E from getting into a parked car (tap the cue on touch). Getting off sets you down beside the car. If the car breaks, you are put down where it broke and a HUD notice tells you it is wrecked.

**Summoning a car.** On foot, G delivers a sports coupe (`engine/page/summon.ts`) to clear asphalt within 60 m, about 5.5 m away when it can. The spot must be at street level (not under a roof), more than 5.5 m from any other living thing, clear above, and on a grade under about 18%. The coupe parks beside the road and faces along it. Only one summoned car stands at a time: G again replaces it unless you are in it, and Reset world removes it. G does nothing in the first view or in a shared world, where it picks things up. `engine.summonCar()` does the same from the console.

### How a car drives

The physics runs in the core (`engine/core/src/bodies/living.rs`), as it does for every [living thing](/living). The page sends three numbers: go (throttle or brake), turn, and rise (the handbrake) via `living_drive` (which clears `boost_ask`), followed for cars by whether boost is held via `living_drive_aux` in the [core](/engine-core). Rain wetness is owned once by the core's `bodies_set_env` (`rain_intensity`) so player, resident, and traffic vehicles share the same wet grip. Controls resend when they change and every 0.25 s while held. A car told nothing for 1 s (`QUIET`) goes to sleep.

Each car has a **motor**: `grip`, `power`, `top` speed, `steer` angle and `tough`ness, with its wheels as feet that steer or drive (`Motor` in `engine/page/living.ts`). A motor may say how its drawn wheels look (`wheels`): the kept Marconi 3 drives on silver swept ten-spoke turbine wheels with red calipers and the Richter K3 on silver double-spoke ones with blue calipers and crimson centre caps, the Caliber Interceptor on matte-black split five-spoke ones with red calipers, and the Steiner 990 Turbo (a rear-engine coupe, off by default like the Interceptor) on graphite ten-spoke ones with yellow calipers. The street cars carry their motors in the kept car library. `?living=car` (and `?living=finecar`) puts the hand-written sculpted test car in front of you (4.2 m long, top speed 20 m/s, with a cabin in 2.5 cm cells).

- **Throttle** drives through a continuous longitudinal model: drive torque is strongest from a standstill and fades to meet rolling resistance and quadratic aerodynamic drag at `top`, while speed above `top` (after boost ends or going downhill) bleeds back toward it. Reverse tops out at about a third of `top`.
- **Brake and hold**: pressing against the direction of travel brakes every wheel monotonically with brake input, and holding handbrake together with service braking takes the stronger rear brake rather than weakening it. Each tyre shares one combined-slip friction ellipse (`(J_long / long_cap)^2 + (J_lat / lat_cap)^2 <= 1`), so slamming full brakes mid-corner genuinely trades lateral cornering grip for braking (widening turn radius vs coasting) rather than achieving `sqrt(2) * mu * N`. Lifting off the throttle applies moderate closed-throttle engine braking (~0.3 g, lighter on vehicles with higher explicit `heavy` trait) independent of engine power, and a normal-load standstill/hill-start hold keeps the car from rolling back on steep streets while releasing smoothly in the commanded direction with no low-throttle cliff (#307).
- **Handbrake (Space)** cuts rear grip so the tail slides. With throttle it powers a drift without buzzing at standstill; power-oversteer rear grip cut applies only to driven rear wheels of cars (not upright single-track two-wheelers). Without throttle, it locks the rear wheels. Counter-steer assist reads rear-axle slip and ramps in smoothly over speed, and drawn 3D front wheels follow the core's reported steering angle directly (`engine/page/wheels.ts`).
- **Hills** pull the car along the 3D road plane under its feet — both steep San Francisco grades (uncapped above 15%) and lateral cross-slopes — proportional to vertical spring load without double-counting gravity. Launch squat, braking dive, and cornering roll emerge directly from physical suspension load transfer (anti-pitch and roll-center force heights plus spring-coupled left/right anti-roll bars, with no scripted lean injected into spin). Upright two-wheelers (scooters and mopeds) stand on two centerline feet, hold roll upright to the road plane while leaving grounded pitch free for natural static weight equilibrium (and without damping yaw), and use Gershgorin-bounded coupled rotational+linear effective mass in the lateral solver so narrow frames never diverge. Drift, yaw-settle, and airborne-tumble assists run only on actively driven cars outside post-impact cooldown so parked cars and collision rebounds spin freely.
- **Roll-over recovery.** Suspension rays skip when the body's local down no longer points downward, so an overturned car beside a wall or under a bridge never counts as grounded. Once a tumble settles (and yielding to any fresh impact), holding A/D (or holding throttle/reverse for over 1.2 s) rolls the car away from the side it lies on and back onto its wheels via bounded roll/lift impulses while keeping the seated driver rotated with the chassis. The driver you see from the chase camera sits leant back in a low seat (`moves.ts` `drive`), so even the tallest figure's head stays under the coupe's roof; `engine/test/driver-headroom.mjs` checks every build a figure can have. Inside, the coupe's skin is a dark liner wherever it faces the cabin (`car-sculpt.ts` and its Rust twin in `engine/core/src/fine.rs`), so through the glass you see a dark headliner, not the roof's painted underside (`engine/test/coupe-liner.mjs`).
- **The ground** sets each wheel's grip from the live cell its suspension ray hits (honoring world edits and split-mu across wheels). Dry paving and elevated built decks (bridges, rooftops) grip at 1.0; grass, earth, sand and leaves grip at 0.64 and water at 0.55, and off-road surfaces add rolling drag. Rain (from core `rain_intensity`, applied to live ground and explicit surface overrides alike) cuts grip modestly at low speed (~0.82 on paving in heavy rain) and drops further with speed toward hydroplaning at highway speeds (~0.40 at 130 km/h). Less grip lets a slide run wider. The sound, dust, skidmarks and rumble read the ground similarly (`rollingOn` in `engine/page/living.ts`): a bridge over a park sounds and marks as road, water as wet road, and any rain at all as wet.
- **Archetypes.** Each motor carries explicit `sport` and `heavy` handling traits (`0..1`, defaulting to `0`, decoupled from `top` speed and wheelbase). Higher `sport` sharpens steering turn-in and power-oversteer balance; higher `heavy` stiffens the physical anti-roll bar and reduces closed-throttle engine braking. Retuning `top` alone never silently changes handling traits.
- A car crumples under heavy hits and breaks when its speed changes in one step by more than `1.2 × tough` (or repeated severe impacts exhaust its chassis), or a blast reaches it. Wrecked vehicle shards tumble with extinguished lamps and clear into dust on rest instead of baking permanently into the road.
- In a race the player's car does not break: the core keeps it (`living_keep`), and a blow that would break it marks it wrecked instead (LIVE flag 32). The race holds it for 1.5 s and puts it back on the racing line, repaired with half its crumple reserve still spent (`living_wear`); see [Races](/racing#wrecks-and-resets).

The HUD shows km/h, a gear (R, N, 1 to 6), a 12-bar rev meter, a DRIFT tag and a thin boost bar. The six-speed gearbox only drives the rev meter, the sound, exhaust pops and gamepad rumble. The core never reads the gear.

The street's kept cars get their motors from `HANDLING` in `engine/sf/fleet.mjs`, which `engine/sf/cars.mjs` applies when it writes the car library. A hero car's row (`suv`, `patrol`, `steiner`) is its entry's `handling` in `engine/sf/hero-vehicles.mjs`, the one table a hero car is added in. A top speed in cells a second times 0.36 is km/h.

| Class | Cars | Top speed | Power | Grip | Steer | Tough | Sport | Heavy |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `coupe` | sports coupe | 590 (212 km/h) | 142 | 1.24 | 0.62 | 420 | 0.90 | 0.00 |
| `saloon` | Marconi 3 | 475 (171 km/h) | 112 | 1.38 | 0.58 | 380 | 0.45 | 0.00 |
| `hatch` | blue saloon, taxi | 445 (160 km/h) | 100 | 1.42 | 0.60 | 360 | 0.35 | 0.00 |
| `suv` | Richter K3 | 420 (151 km/h) | 96 | 1.48 | 0.54 | 460 | 0.15 | 0.25 |
| `patrol` | Caliber Interceptor (rear-drive V8 coupe) | 600 (216 km/h) | 150 | 1.30 | 0.58 | 460 | 0.85 | 0.10 |
| `steiner` | Steiner 990 Turbo (rear-engine coupe) | 580 (209 km/h) | 160 | 1.52 | 0.62 | 400 | 0.95 | 0.00 |
| `robotaxi` | PayMo (Waymo Ojai) | 440 (158 km/h) | 108 | 1.52 | 0.58 | 400 | 0.25 | 0.10 |
| `van` | delivery van | 345 (124 km/h) | 84 | 1.32 | 0.48 | 520 | 0.00 | 0.50 |
| `truck` | box truck | 295 (106 km/h) | 76 | 1.28 | 0.42 | 620 | 0.00 | 0.85 |

`HANDLING` also has a `bus` row, which nothing uses: buses and trolleybuses are driven by the street, not by a motor.

DoorSmash delivery vehicles (`buildDeliveryVehicle` in `engine/page/delivery-vehicles.ts`) follow a monotonic grip hierarchy (`scooter < moped < prius < turbo`), realistic `0–100 km/h` and `100–0 km/h` (`>= 35 m` road-tyre floor) figures, explicit `sport`/`heavy` traits, and two centered single-track feet for the scooter and moped (`engine/test/fleet-handling.mjs`):

| Vehicle | Feet | Drive | Top speed | Power | Grip | Steer | Upright | Tough | Sport | Heavy |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `scooter` (VoltZip E-Scooter) | 2 (centerline) | RWD | 165 (59 km/h) | 72 | 0.88 | 0.68 | 16 | 320 | 0.00 | 0.00 |
| `moped` (FogRunner 150 Moped) | 2 (centerline) | RWD | 265 (95 km/h) | 76 | 0.95 | 0.64 | 13 | 360 | 0.00 | 0.00 |
| `prius` (Pious Hybrid) | 4 | AWD | 435 (156 km/h) | 58 | 1.06 | 0.60 | 0 | 440 | 0.25 | 0.00 |
| `turbo` (Apex Courier RS) | 4 | AWD | 540 (194 km/h) | 84 | 1.11 | 0.62 | 0 | 510 | 0.85 | 0.00 |

A live wire can energize connected shallow water. An electrical hit can stall a rolling vehicle for 0.15 to 8 seconds. Drive torque and boost cut out during the stall, while momentum and suspension still carry the car.

### Boost and launch

Hold Shift (Boost on touch, B on a pad) with the throttle on for nitrous: 40% more thrust (22% more engine drive within tyre grip plus 18% direct rear plasma-jet thrust on the chassis, so traction-limited rear-wheel-drive cars still surge) and 24% more top speed while it lasts. A full reserve burns in about 2.8 s and needs 8% to start again. It refills while you drift, when you land upright after a quarter second in the air (even if boost is still held or one wheel touches first; time spent upside down does not count), faster while you cruise cleanly above 45% of top speed, and slowly whenever you roll. The boost bar shows the reserve. Boosting fires multi-stage blue-white and amber-tipped plasma jets from the rear tailpipes, lights the road behind in cyan, widens the lens by 5.5 degrees (not with reduced motion), and adds a turbo whine to the engine. Upshifts, launches, high-RPM throttle lift-offs and aggressive drift entries fire fiery orange-gold exhaust backfire flames with a brief warm asphalt light flash from dual rear diffuser tips on sports coupes or the lower-right tailpipe on sedans and SUVs.

A **burnout** builds a launch. Below 6.5 km/h with the throttle and the handbrake both over half, the front brakes lock the steering wheels while only the rear wheels spin, smoke and leave skidmarks (including on AWD cars). The charge fills in 1.15 s and the boost bar turns orange to show it. Let go of the handbrake with the throttle still on and the car launches with up to 45% more thrust, fading over 0.8 s.

In a shared world, boost (on and off) is forwarded to the world process (`POST /world/drive` → `living_drive_aux`) while the world's `rain_intensity` (`bodies_set_env`) applies rain grip to every vehicle equally, matching local driving. Getting on asks the world for a seat (`POST /world/drive {on: true}`, `link.ts` `ride`): the page gets on at once, and if the world answers that no seat is left (someone else is driving it), that the thing is gone, or that the world has stopped, the page sets you down again and says why (`engine/test/driven.mjs`).

### Cameras

`engine/page/drive-cam.ts` has six views, `DRIVE_CAM_MODES`: Close (the default), Far, Hood, Bumper, Seat and Cinema. C (the touch Cam key, a pad's RB) goes round them all, the seat only where it is offered, and a toast names the new one. Getting out leaves the seat for the view before it; the other views survive getting out and back in.

- **Close chase**: rides low just above the roofline and tight behind the rear bumper with a nearly level sightline over the roof down the street, pulling back smoothly under hard acceleration and boost, leaning in on braking, and swinging toward the outside rear-quarter with a lateral shoulder offset during hard drifts so the car's flank, tire smoke and the turn ahead stay framed. While the rear tyres smoke (a handbrake slide, a J-turn, a burnout), both chase views swing up along the rear arc and pitch down, about 2 m higher over 0.4 s, so the car's roof line is seen over the cloud it lays instead of the eye riding inside it; the eye settles back over about two seconds, as long as a puff lasts. On downhill slopes, hill crests and downward descents, both chase views pivot up along the rear arc and pitch down to match the car's tilt, downward velocity and terrain drop ahead, keeping the road visible over the roofline instead of letting the car body block it. Portrait phone viewports scale back and elevate cleanly to clear the bottom-right touch keypad. Screens wider than 16:9, such as a phone on its side, bring the close and far chase in (by up to 20%) so the car keeps the same share of the width as on a 16:9 desktop.
- **Hood and Bumper** are fixed to the car and face where it faces, at any frame rate. Going from the hood to the bumper the eye glides out past the nose and then down, and back the other way round, never through the bonnet.
- **Look back** (hold X or LB) turns the view 180 degrees and eases back on release. From the hood or bumper it cuts round to the rear of the car and cuts back.
- **Air cam**: after 0.35 s airborne at speed, the close, far and cinema views pull wider, fading out the skyward tilt once the car starts descending so the landing road stays in view.
- **Cinema** cuts between low rear-quarter hero, fender, flyby and helicopter shots every 4.5 s, and cuts away early when a shot is blocked. Going into it, the eye glides from the chase to the first shot and is kept out of walls on the way.
- **Kept out of walls**: in the chase views a wall straight behind or just beside the line to the eye brings it in at once; one at the edge of the picture, or one the eye will reach a third of a second on (at any speed up to about 100 km/h), brings it in over that third of a second.
- **Speed and drift lens**: the field of view widens with speed, while `engine/page/glow.ts` adds subtle peripheral radial speed streaks above ~38 km/h (`32–38 km/h` by camera mode) plus speed-gated tangential rotational motion blur above 30 km/h during hard drifts that streaks city buildings and streetlights while keeping the lower-center car silhouette, vanishing point and low-speed city cruising crisp.
- **Seat** puts the eye in the driver’s seat in landscape. V switches between the seat and the previous view. C cycles through the views. Opening the page with `?seat=0` skips the seat. Turning the phone upright returns the camera to chase view.

Reduced motion makes camera changes instant, turns off the speed/drift lens streaks and holds each cinema shot 6.5 s. It keeps the rise over tyre smoke, since that is about seeing the car, but eases it in more slowly (0.7 s).

### From the seat

In landscape, every car is seen out of from its seat. Its glass is seen through on every graphics preset: with mirrors off (Low and Medium) a car's glass is tinted and mirrors nothing, where it used to be an opaque face that turned a car's every window black from inside. Where a car's recorded eye has its own seat back, roof or dash within a head's room (35 cm) ahead of it, `living.ts` `clearEye` moves it, once, as its look is worn, to the nearest place that sees out: the street's blue saloon's eye sat 3 cm over its own seat's back and goes 20 cm forward. `node engine/test/seat-view.mjs` (which opens the page with `?seat=1`) checks the camera's round and every car (the hand-written one, the street's kept cars and the realm's parked saloon as this checkout makes them), mirrors on and off.

In the seat, `engine/page/cockpit.ts` moves your head with the car. Springs push it back on a launch, forward under braking, against the turn in a corner and down over a bump, with a jolt for a hit, a landing or a gear change and a buzz that grows with speed and rough ground. Reduced motion holds the head still.

In a car it also draws on the glass, and only when there is something to draw:

- **Rain** above 0.1 beads on the windshield. Drops run down at low speed and blow up and out at speed. Two wipers sweep together, from a 1.15 s sweep with a 1.85 s pause in light rain to a 0.73 s sweep with no pause in the heaviest. With reduced motion the wipers stay parked.
- **At night** a dark brow and a faint blue dash light frame the view.

Inside, the picture's rain effect is at 45% and the outside sounds dull ([sound](/sound#in-a-car)).

### Radio

Open the radio picker to read the **City Scanner**. Each bulletin shows the headline, the district and how many witness hops the account has travelled.

Radio works everywhere: on the main landing page, on foot, and while driving. N cycles through Radio Off, Bay Drive FM, Twin Peaks Chill, Fillmore Funk, and any custom stations; `,` and `.` skip tracks. Tap the Radio button (bottom-left/top-left on the landing page, top-right beside Phone on foot, top-right rail while driving), Radio in Settings, the station toast during its 2.5-second display, or press Shift+N (R while driving) to open the picker. Choose FM, a curated YouTube stream or a saved playlist. Playback continues seamlessly between the landing page, walking, and driving, and the page remembers the station you used last along with the exact track and timestamp where you stopped so Play, switching back, or reloading resumes from that moment. A browser driven by a check (`navigator.webdriver`) starts with it off, and `?radio=` picks the station. Each station is composed as it plays or backed by AI tracks; [sound](/sound#in-a-car) explains how, and the pass-by whooshes heard at speed.

### Wheels

Every living car with two or more wheels gets drawn wheels (`engine/page/wheels.ts`, the `wheels` pass of the [frame](/engine#how-a-frame-is-made), at most 64 wheels). Something the core keeps upright, the scooter and the moped among them, is not a car: it keeps its whole look and its own sculpted wheels (`rollsOnCarWheels`). With more than 64 wheels to draw, the car you ride has its wheels first and the nearest the eye next, each car all its wheels or none (`wheelsFirst`). The wheels baked into a car's fine look are carved out (`carveWheelWells`, preserving painted fenders and lining recessed wheel wells dark) so the drawn ones can move. Front wheels steer with your input and counter-steer into a slide. Each wheel rides its own suspension over kerbs and shifts and tilts inward with a crushed corner (`deformPointCpu` in `engine/page/deform.ts`). Driven wheels spin in a burnout, rear wheels lock under the handbrake, and brake discs glow orange-red after hard braking and cool as you drive on. Reduced motion softens the steering and the spin.

### Lamps, skidmarks and light on the road

Only active moving traffic, rail vehicles and the car you ride light up their lamp cells (material 15, `engine/page/pieces.ts`); parked and unmounted cars stay dark until driven.

| Lamp | Lights when |
| --- | --- |
| Brake | You brake, pull the handbrake, or hold S almost stopped |
| Reverse | The gear is R |
| Headlights | They start on auto (on after dusk). L then cycles low, high and off (from auto after dusk it goes straight to high). |

`engine/page/tracks.ts` draws onto the ground after the world's cells. Rear wheels that slide lay **skidmarks**, dark on asphalt and brown off-road. It keeps the last 1024 segments (`MAX_SEGS`), each fading out by 18 s (`LIFE`). A segment that crosses one of a road's one-cell steps is drawn in two, each half on its own tread, split where the ground says the riser is, so a mark up a hill is neither cut into dashes nor floating a cell over the lower tread. No taillight, exhaust or headlight glow is laid on the road: the light pools `tracks.ts` once had were never called and are gone (#414).

### Traffic

Traffic cars are drawn and steered by the page, not simulated as bodies (`engine/page/street.ts`). They drive within 260 m of the eye at speeds set by the street's size, follow the car ahead, slow for turns and obey signals (`CYCLE`, `GREEN`, `AMBER`), stop signs and turn order. How many there are follows the hour (`TRAFFIC`). They stop for a few seconds after a blast nearby. Street life—traffic, walkers, cable cars, robotaxis, and signal cycles—runs on the realm's simulation clock, so stopping time (`T`), slow motion, and rewind freeze, scale, or unwind the streets along with the rest of the world.

The F Market & Wharves streetcars use a representative 12-minute interval in each direction. Only departures near the player enter the traffic simulation. Once there, a streetcar follows the rails and waits at lights or behind an obstruction. [SFMTA F-line service frequencies](https://www.sfmta.com/routes/f-market-wharves)

No vehicle is set down on another. A car, a bus or a streetcar is placed only where its outline is clear of every vehicle on the same level (`taken` and `isLaneClear` in `engine/page/traffic-ai.ts` separate vehicles more than 2.5 m apart vertically so stacked freeway decks and streets underneath never block one another or trigger false cross-level lane changes). Elevated highways, bridges and hero suspension spans query `bay_bridge_y` for each road's OSM layer so traffic drives smoothly across viaducts, ramps, and the Golden Gate and Bay Bridges while lower streets and ground-level parked cars (`inLane` skips elevated viaducts and underground tunnels) run clear underneath; the excavated twin-bore Broadway Tunnel (`bay_tunnel_y`) splits westbound and eastbound traffic into its North and South bores while unexcavated tunnels and steep cross-slope highway embankments (>28% lateral slope, or parked roll >0.22 rad) remain excluded; at tunnel approaches (`isClosedTunnelApproach`), traffic prefers open exits when available and otherwise cruises smoothly into and retires at closed tunnel portals instead of piling up at the mouth. Opposing traffic lanes beside parallel streetcar tracks are offset right in `engine/sf/life.py` (`clear_opposing_streetcar_rails`, with a runtime `railShiftOf` fallback in `engine/page/street.ts`) so oncoming vehicles pass at least 2.8 m clear of streetcar rails. Road openings (`open`) also reject cliff-grade paper roads steeper than 38% (such as unnavigable Telegraph Hill stairways/bluffs), and any stalled or queued traffic car left overlapping another for more than 1.2 s is recycled cleanly. Cable car lines share a cycle-aligned 120 s departure period (`CABLE_EVERY`) with phases coordinated across all lines (`coordinateCablePhases`) so routes sharing tracks or crossings stay clear of one another through every light cycle, and live `cableCars` yield and halt behind living or traffic vehicles on the tracks instead of ghosting through them. A streetcar's path is its rails, which turn across the traffic's lanes. So it looks for whatever drives or lives along its rails using live post-step vehicle positions every 1.2 m for 40 m (`railGap`) with a hard OBB step guard, whichever way that vehicle heads, and stops short of it. A car takes another car coming the other way to keep to its own lane. A streetcar, cable car or bus is in a car's way by where its sides are (`inPath` and `stepDeepensOverlap`), whichever way it heads and wherever its middle is. Elevated pedestrian skybridges spanning roads (such as Pier 39 across The Embarcadero) stay clear underneath up to 4.8 m (`SKYBRIDGE_CLEAR`) so cars and streetcars pass underneath.

They react to you:

- **Crashes.** Hit a car and it wakes as a real drivable body with its interior, is knocked ahead by the impact, and both vehicles dent immediately, at most 6 at a time (`MAX_CRASH_LIVING`). Pedestrians nearby are startled and traffic close by stops briefly. Cable cars, trams and buses bounce you off and dent your car. Car scrapes and crashes spray linear HDR glowing sparks (`debris.spark` in `engine/page/crumbs.ts`) that bloom at night, and each hit fires a `voxelwright:crash` event that plays debris and glass ([sound](/sound)).
- **Pileups.** Waking a car takes a few frames, and at 150 km/h a car covers 0.7 m a frame. So above 65 km/h the street looks for the touch as far ahead as the quickest of the last four wakings took (`wakeLag`, 20 to 150 ms), and the car wakes as it is reached. Under 22 km/h it looks one frame ahead, so a car you nudge does not jump before you touch it. If the striker is in its place by then, the solver puts the woken car clear ahead of it and shoves on the row it lands in ([the core](/engine-core)). A car thrown by a crash or a blast wakes the drawn cars it reaches in its turn at 22 km/h or more (`ROLLS`) and loses to each what it gives. Slower, the drawn car stops it and stays asleep. When six already live, one that has come to rest is sent away to make room, the furthest and oldest first. The blow lifts the struck car 7 cm at most, never a car's height.
- **Pedestrians.** In solo play, driving into someone knocks them into a ragdoll in the direction the car is moving. Reversing and sliding sideways can knock them down too.
- **Horn.** Holding H makes pedestrians within 14 m flinch or step aside, nudges slow traffic ahead to move on, and makes one nearby car honk back.
- **Near misses.** Passing within 2 m of a car above 65 km/h fires `voxelwright:nearmiss`, once per car every 3 s.
- **PayMo robotaxis.** Open the map, select **PayMo Station** and choose **Visit** to reach the six charging bays on Stockton Street between Beach and North Point. More PayMos drive nearby as cars leave and return to the depot. Look for the short nose, white roof and wide sensor bar above the Ojai’s windshield. A PayMo occasionally stalls at an intersection or on a narrow street. Its amber hazards flash, drivers behind it honk, and pedestrians stop at the curb to yell or hold up phones to film. When the car clears, they resume their walk. Press **E** beside a stopped car to drive it.
- **Neighborhood storefronts, town squares and gathering crowds.** Commercial corridors and neighborhood squares across San Francisco stream from `/bay/places.json` (`engine/page/neighborhood.ts`, `?neighborhood=0` to disable). Storefronts wear fascia signboards, projecting blade signs (including backlit medical-cross urgent care signs) and category-matched sidewalk life (café patio umbrellas, flower stands, bookstore racks, produce crates, A-frame menu boards); signs verify intact backing wall voxels and drop immediately when the wall behind them is blasted or cut away. Every sign has a slot of its own on its wall (`engine/page/sign-slots.ts`): a blade sign hangs in a band of its own over its fascia (or under it, above the awning, where the wall is low) so from along the street it never covers the fascia's lettering, and where neighbouring fascias would touch, `engine/sf/places.mjs` narrows them to keep a gap or leaves a crowding blade off. `engine/test/storefront-slots.mjs` lays out every storefront in the city and fails if two signs share a slot, and QA sweep #05 runs the same check on the signs placed around the car. Big trademarked chains use configurable GTA-style parody names and sign themes from `engine/sf/brands.json` (for example, Whole Moods Market, Bullseye Mart, Starbuxx, Wallgreens, Carbonic Health, GoWell Urgent Care). Community squares and civic plazas (`engine/sf/plazas.json`, such as Noe Valley Town Square, Patricia's Green, Jane Warner Plaza and Washington Square) feature timber pergola pavilions, 5 cm-resolution catenary overhead string lights, plaza entrance archways, benches at real OSM coordinates, Little Free Libraries, daytime farmers-market stalls, and seated/chatting crowds that follow the hour and weather.

### Stunts

`engine/page/stunts.ts` scores driving. Five kinds: **drift**, **air**, **spin**, **near miss** and **speed**.

| Stunt | Scores when |
| --- | --- |
| Drift | Sliding with two wheels down at 22 km/h or more. Points grow with speed and slip angle: Drift, Great Drift (450), Ultimate Drift (1200). |
| Air | 0.35 s upright (`up > 0.3`) with no wheels down, landed upright on its wheels after 4 m or 0.45 s. A body that has touched something with no wheel down for 0.15 s (`HULL_REST`) is lying on its hull, not flying: a car beached on rubble earns no air, and a jump that comes down on its hull ends with no award, while a scrape on a wall in mid-air does not end the jump. Great Air at 10 m, Big Air at 20 m. |
| Spin | Turning fast while sliding: a J-turn past 150 degrees, a spin past 320. |
| Near miss | Traffic's near-miss event, worth more the faster and closer. |
| Speed | Above 130 km/h for 2.5 s, repeating every 3 s while sustained until you drop below 118. |

Stunts in a row make a **combo**. A stunt of a different kind from the last raises the multiplier by one, up to 5 (`MAX_MULTIPLIER`). The combo banks when 2.8 s pass with no new stunt (`GRACE_SECONDS`, paused while drifting, airborne, or sustaining Speed Demon) or when you get out. A hard impact (over 4.5 m/s), a ridden-vehicle crash event, staying overturned past 0.5 s, or landing on your roof busts it and loses the points; Reset world (`Backspace`) discards any live run without banking it, and also clears live grapple cables, in-flight rockets and fireballs. Records (best combo, longest drift, biggest jump, total banked) are kept in the save as `voxelwright.stunts.v1` ([What the game remembers](#what-the-game-remembers)).

### Garages

Garages mend and paint your car (`engine/page/garages.ts`, `engine/page/features/garages.ts`). Every repair and body shop in San Francisco's places data is one, under its own name (82 of them), wherever its building holds a bay a car can drive into. A garage's bay is cut into its own building as you come near: a concrete floor with yellow parking lines, strip lights, tool chests and a pegboard, and a roller door you drive through, square to the shop's front whatever way the street runs. The door is put where nothing stands before it, moved along the front past a tree or a lamp. Parts stores, shoe, watch and phone repair, and a gym called The Garage are not garages. A shop is left out when its building is too small for a car, its front has no clear way in, or another garage's bay already takes its room; `node engine/test/sf-garage-doors.mjs` lists them, and writes the list the page opens (`engine/page/garage-sites.ts`) with `--write`.

Nothing a shop sets out, such as a planter or an A-frame sign, stands on the pavement in front of an open garage's door (`keepClear` in `engine/page/neighborhood.ts`), and no car is parked at the kerb before it. Each garage has an orange wrench pin on the minimap and on the full-screen map, where the pin stands on a stem over its place so your own arrow does not hide it. On the full map the pins are drawn first and their names over them, each on a dark plate, to the right of its pin or to its left where the right runs off the screen, never across another name or pin; a pin that would cover a nearer one waits until you zoom in. The minimap keeps only the nearest garage off its edge, so the edge is not crowded with them. Every garage is open in a world you play alone (`?garages=0` closes them all, and a shared world and the landing have none); the delivery goes to Avenue Body Shop on South Van Ness, under the Central Freeway.

Roll in slowly (under about 10 km/h) until the whole car is through the door. The car is held, its brakes cool at once, and the camera moves up into a corner of the bay that looks at the car's nose. On a phone held upright, the camera stands behind the car in line with it, 8 m back from the car's middle (out in front of the door, never more than 6.4 m into the street) and below the door's top, with a wider lens, so the whole car fits the narrow picture through the doorway. A card at the side (a sheet at the foot of the screen on an upright phone) takes you through the work. **The mechanic is hidden for now** (`MECHANIC_SHOWN` in `engine/page/features/garages.ts`): the work goes on with no one in the bay, sparks off the car's flank and the paint's mist, and no spray-gun jet. Shown, the mechanic, in navy coveralls and a cap, stands by the car's front corner that is further to the right in the picture, towards the card, unless the bay's wall is too close on that side. No steam rises from the car as it comes up to the door or while it is in the bay. On an upright phone they stand beside its rear door instead, on the side where the bay is wider, far enough out that the car's tail never hides them. Either way they keep 1.7 m from the car's middle line, so a car still settling as it comes in does not knock them over. They wave you in, swing a wrench at the dents, sweep the spray gun along the car (a short jet of the paint flies from it onto the car), and wave you off:

1. **Fixing it up.** The car is mended with sparks and the sound of a wrench. Its dents, glass and wheels are repaired halfway through, as **F** does on the road.
2. **Respray.** Pick a colour from the swatches, or any colour from the colour well (striped until you pick one, as the car keeps the paint it has), and a finish: **Factory**, **Gloss**, **Metallic**, **Pearl**, **Satin** or **Brushed**. These are the Car Podium's controls (`engine/page/paint.ts`). **Spray** (Enter) sends the jet over the old paint first. A thin cloud of the colour then hangs down both sides of the car, does not drift, and clears within about a second of the spray ending. About a second in, the car is made again in the new paint where it stands, so the camera stays where it is. You can spray again as often as you like. Until you pick a colour or a finish, the colour's name reads **Factory colour**; once you have, a small **Factory colour** key goes back to the car's own paint.
3. **Drive out** (Esc). The car is turned to face the street and the camera goes back behind it.

A car drawn in cells takes the palette colour nearest the one you picked (each swatch is a palette colour exactly), and Satin and Brushed do not shine. The respray is saved with the car (`respray` in the `car` record), so the car made again on your next visit wears it.

**Deliver the K3.** With `?delivery=1` you start in a Richter K3 on South Van Ness, with its tail, nose and one side dented from the chase, 90 m south of Avenue Body Shop. The goal **Deliver the K3** is shown at the top of the screen (on an upright phone, under the car's keys along the top), and the map has a route to the garage. Driving it through the door completes the delivery: the goal and the route are cleared, the K3 is yours to keep, and the garage mends it and resprays it. When you drive out, a tip says that garages across the city do the same, and **Show on map** opens the map with their pins. The intro (#712) hands over this goal when you escape the chase, through `engine.garages.deliver()` (`garagesFeature.deliver()` in the page).

`node engine/test/garages.mjs` checks the rules without a page: the respray as the save keeps it, the swatches, the bay a building holds, a car's clear way through the door, and each step of the work with every way it can stop. `node engine/test/sf-garage-doors.mjs` fits every shop's bay in the release's tiles and checks that each door is drivable once its bay is cut, and that a block planted in each door is found. `node engine/test/sf-garage.mjs` drives the K3 through Avenue Body Shop's door on a desk and a phone, then sprays it and drives out; on a desk it then takes a map trip to Fix Auto Folsom (a front at 45° to the grid, in SoMa), drives the player's coupe in, and does the same work there, and checks the last paint again after a reload (`--video` records each run).

## The HUD

`engine/page/hud.ts` is the one layer of HTML over the picture: the status line, the ask bar, the last few lines people said, cues, the controls card and notices. `engine/page/play-hud.ts` lays out the play controls on top of it, in one of three styles chosen by `?hud=`:

- `wheel` (the default): holding Tab for 180 ms opens a pie over the middle of the picture (`engine/page/radial.ts`), and letting go picks the wedge pointed at; let go pointing at nothing, it closes unchanged. On a desk related tools share a slot (`KIN` in `play-hud.ts`: Hammer, Charge, Big charge and Brick; Cannon and Rocket; Rifle and Laser), and every other tool has a slot of its own. Each slot shows which of its tools it is on (`2/3`), and Q / E or the mouse wheel go through them while the slot is pointed at. A quick tap of Tab never opens the pie: it swaps back to the tool held before. Right clicking a slot pins the tool it shows, with a lit dot, and once any are pinned the tap swaps only among them (kept in the save as `vw.toolPins.v1`). While it is held open, a click, the arrows with Enter, or a number pick too, and Esc closes it unchanged. Keyboard focus stays in place while Tab is held. The held tool's key, clicked or with Enter, opens it latched for the keyboard. By touch the pie keeps one tool per wedge, as there is no Q, E or mouse wheel to go through a slot. A gamepad's LB opens it, the right stick or the d-pad marks a wedge, and LB again or A picks. When the wheel holds more than nine wedges (the phone's one-tool-a-wedge pie), each wedge shows its icon and number cleanly with the full name of the pointed or held tool in the centre ring. The tool in hand has a lit bar under its number.
- `context` and `quiet`: Tab and Shift+Tab step through the tools, and the mouse wheel cycles them on foot.

Any other value, including the old `classic` (removed in #255), gives the wheel.

No control is laid over the body. The aim's dot (`#aim`) is put away while it would sit on the body, as when a thumb on the body walks it back on a phone on its side and the eye comes in close. In `quiet` by touch the minimap is put away with the other controls five seconds after the last touch. The car key beside `✦` rests with `✦`: put away in `quiet`, dimmed with the wheel. In `quiet` the wand's key goes too, and the thumb keys rest only as faint as keeps their words 4.5:1 over a white street (the slate keys at `0.74`, Use's cobalt at `0.93`). On a desk in `context` and `quiet` the tools stand in a column at the right edge between Settings and Make, their words in the HUD's face at 14 px.

**Cues** appear beside your body when there is something to learn: "Open the parachute" while falling, "Take to the air" on the ground, and "Back on your feet" after flying, and interactive world cues (`#cues`, accented on touch with a bordered frosted pill and `Tap · ` affordance) remain visible above the canvas when the settings drawer is folded on desktop while shifting cleanly clear of `#realm .act`, `#minimap`, `#ask-row`, `[data-panel="summon"]`, and `[data-panel="phone-trigger"]` controls on mobile. Inside 3D interiors (`html.in-interior`), nearby real storefronts also open as seamless walk-in street-level shops (`walkin-interiors.ts` carves ground-floor cavities, flush open doorways, clear display windows, and fitted modular furniture/signs/lights/staff directly inside real buildings as you approach—with zero loading, zero teleport, and indoor grass suppression—while tiny or synthetic stores fall back cleanly to the 420 m room shell whose storefront glass reveals a grounded street-level exterior portal via `interiors.ts` `exteriorView()` aligned to the shop's facade normal on the open-air sidewalk, rendered into the color buffer by `march`, `farModel`, `water`, and `marine` before clearing depth for the indoor pass, with interior local lights and world glass-pane tinting isolated from the street backdrop), exterior flight/combat controls (held tool key, tool bar, touch action cluster, car-summon button), street-name banners (`#where`), and `[B] Fly`/`[B] Walk`/chute cues are hidden, worker speech bubbles omit duplicate counter-delay clutter over store wall signs, interior folk carry no name tags (their outfits say who they are), the DOORSMASH PICKUP banner hangs on the pickup rack's front face with the emerald pickup beacon at chest height beneath it, while delivery drivers wait mid-room and entrance carts park neatly beside the doorway aisle, and mobile notices (`#notices`) dock cleanly in the clear lower floor band above `Make` while upright portrait checklists sit above them so store signs, staff, and counter geometry remain unobstructed. On desktop, long controls cards (`#card`, such as driving bindings) start collapsed as a compact expandable pill so the road stays unobstructed, and Time Stop (`rewind.ts`) shows a top `TIME STOPPED · T to resume` pill on desktop or a tappable `TIME STOPPED · Tap to resume` button on touch devices while paused. The street's name (`#where`) shows for 4.5 s outdoors when it changes with a crisp dark drop shadow over sunlit facades (truncating cleanly with an ellipsis beside the driving utility rail on portrait phones) while `#entry-title` clears it in the top-center sky gap on landscape phones. Gameplay **notices** (`#notices`, capped to one active banner at a time and pushed below active toasts using untransformed layout bounds so same-tick toast entrance animations never collide), 2-line wrapping smartphone **Dynamic Island toasts** (`[data-panel="phone-toast"]`, showing the payout/tip inline in the title so addresses stay clean and unbroken), and the in-store shopping checklist (`[data-panel="store-checklist"]` when inside 3D interiors) occupy non-overlapping lanes across desktop, upright portrait, and landscape mobile viewports so active notifications never collide with stacked headers, interior checklists, driving overlays, or folded settings controls.

**Social interaction & living-city alerts (`engine/page/social.ts`).** On foot outside, facing any pedestrian, town resident or shared-world actor within 6 m (`60` cells) inside a 70° forward view cone reveals a compact contextual prompt pill: **G** Greet and **H** Antagonize, plus **F** Defuse after antagonizing someone or **F** Intercept when that actor is an active reporting witness. The prompt stays completely hidden at rest and automatically hides (clearing stale candidates and targets across teleports/resets) while flying, airborne, driving, typing, inside a 3D building interior, in the first view, or with the map or tool wheel open, docks cleanly in the open bottom lane on phones (or lifts above `#aim` / the avatar box on narrow portrait phones, strictly avoiding `avoidBoxes` so it never covers your character's feet or legs while shifting clear of `#minimap`, `#where`, `#tools`, `#ask`, touch `.act` buttons, and summon/phone buttons), and offers touch-friendly 44 px buttons on phones. In solo San Francisco, barks and 3-step Greet/Antagonize/Defuse exchanges resolve deterministically in 0 ms and appear directly over the pedestrian's head. In a [shared world](/multiplayer), actions sync with `POST /world/social`, reaching a 3rd greeting or high-tension confrontation surfaces a **Talk** (`Enter`) nudge to hand off to free-text conversation, and a subtle top-center status pill polls `GET /world/city` every 2.5 s to show Heat or an active Witness Alert only when `heat > 0` or a witness is reporting (staying invisible while the city is calm).

**Touch.** The left half of the screen is a move stick and the right half turns the head. Keys at the right edge (a column when the phone is upright, two by two when it is on its side, and riding a hovering thing its keys a block two rows high, with Up always placed above Down when flying and a distinct striding Walk icon) hold Up (Jump or Chute on foot), Down, Use, Fly / Walk and the tool key, which opens the pie; wheel-mode thumb keys keep a high resting opacity (`0.93`) and the top-right driving utilities are solid caps, for legibility over foliage and busy buildings. While driving a car, the foot keys step aside for the touch driving scheme (below) with labelled **Gas**, **Brake** (disc rotor icon), **Drift** and **Boost** keys scaled cleanly on landscape phones (`0.86` factor, `0.94` default opacity): the steering under one thumb and the pedals under the other, while `engine/page/drive-cam.ts` clamps immediate inner-shoulder frustum rays and transition blends out of nearby walls (`engine/test/drive-cam.mjs`). Quiet 44 px utility icons (Horn, Radio, Cam and Exit, plus Repair only when the car is damaged) sit along the top-right rail beside the phone key and Settings (Cam goes round the outside views; there is no Seat key). The phone key stays beside Settings, where it is on foot, and the speed moves over for it. Drift is not lit at rest; held, it shows pressed. Falling, the parachute cue shows the Chute key's picture by touch and Space on a desk.

### Touch driving

`engine/page/drive-touch.ts` owns how a phone drives a car. A scheme is one way of steering and one way of driving, never two at once: the left half of the picture turns the head while you drive, and never drives. Settings → **Controls…** (by touch only) opens a sheet that sets the scheme, and the keys behind it change as you choose:

| Setting | Choices | Default |
| --- | --- | --- |
| Steer with | **Arrows**: Left and Right under the steering thumb. **Wheel**: a wheel with spokes, turned round its middle, which comes back to the middle when let go. **Slide**: a slide that comes where the thumb goes down on its half of the picture, across only. **Tilt**: turn the phone like a wheel. | Arrows |
| Gas | **Pedals**: Gas and Brake. **Auto**: the car drives itself forward once a key or the picture is first touched; Brake slows it, and held at a stop backs up. | Pedals |
| Driving keys | Right or Left (the steering goes to the other side) | Right |
| Key size | Small, Medium, Large. The keys also shrink to fit the screen: the two clusters stay 24 px apart, the driving cluster stays in the lower half at Medium (a little lower at Small, a little higher at Large), and no key is under 44 px. | Medium |
| Key opacity | 30% to 100% | 94% |
| Steering sensitivity | 50% to 200%, for Wheel, Slide and Tilt. At 100% full lock is 110 degrees of the wheel (`WHEEL_LOCK`) or 24 degrees of tilt (`TILT_LOCK`). | 100% |

Boost works only while the car is told to go, so with Pedals it is under the steering thumb, apart from Gas: above the arrows or the wheel, in the corner under the slide's mark, or above tilt's Brake. The driving cluster then has Gas tall at the edge, with Brake and Drift beside it. With Tilt and Pedals, Brake moves under the other thumb too, so each thumb has a pedal, and Drift stands as tall as Gas. With auto gas the driving thumb has no pedal to hold, so Boost stays with it, spanning Brake and Drift from above. The keys of a cluster work as one pad. A thumb that slides from one key to the next lets go of the first and holds the second without lifting, so you can rock between Left and Right or Gas and Brake. Every key is let go when its touch ends or is cancelled, the page is hidden or loses focus, or Settings, the map, the radio, the ask bar or the sheet opens over the keys. Auto gas stops then too, and waits for the next touch. While it waits, the driving panel says `Tap to drive`.

**Tilt** reads the phone's angles (`deviceorientation`) only while it is the scheme and you are driving. It works out which way is up on the screen, so it works upright and on either side, and with the phone held up or leaned back. Of the screen's angle and its opposite it takes the one that puts up on the screen upward, so a browser that reports the angle's sign the other way round still steers the right way. Lying flat, the steering lets go. Center tilt in the sheet makes how you hold the phone straight ahead. Where the browser asks before a page may read the sensor (Safari on iOS), the first touch after getting in asks, and until then a **Tap to steer by tilt** key stands over the arrows (the driving panel says `Tap for tilt`), which steer meanwhile. If access is refused, the device has no sensor, or the page is not served over https, the arrows steer, the sheet says why, and its Tilt choice says `arrows for now`.

While the YouTube Music player shows, it stands at the top left (in the minimap's place on a phone on its side, where the minimap steps aside), and the keys in that corner shrink to fit under it: the steering keys (Boost above short arrows, or beside a smaller wheel), or with the driving keys on the left, a driving cluster only as tall as two short rows. The settings are kept in the save as `vw.drive-touch.v1`. Anything kept that is out of range is brought back in range, and anything unknown is the default. Desktop keys and a pad drive as before, and their axes add to the touch keys'.

The **ask bar** (Make) is a slim key in the corner until it is opened. Open, it has a × key before the line; Esc, or a press anywhere on the picture, also puts it away, and the keys of play come straight back. The gameplay HUD has no Back key of its own: Back to the view is in the settings panel, and Backquote on a keyboard.

The **settings panel** is in sections: Time & weather (Light, Dark, SF now, the hour fader, the weather, and **Engine sound**: **Shared**, the default, or **Simulated**, each combustion car's own simulated engine, switchable while driving and kept in the browser; see the sound page), Graphics (Low, Medium, High, Window glow when egg media is installed — **Ambient** default, **EQ**, or **Off** — the **Frame rate** (**30 FPS**, **60 FPS**, the default, or **Max FPS**), a **Motion blur** switch, Dynamic resolution or quality presets **Native** / **Quality** / **Balanced** / **Perf** with the resolution fader, plus **Upscaling** mode **TSR**, **Spatial**, or **Off**), and the keys that act: Credits (shown in both the first view and play: a card in the middle of the screen, the panel stepping aside while it is open, with one line for each source the build credits, its licence and a link, and the Mapillary mark at its foot; `engine/page/credits.ts` turns the release's and the far model's written credits into those lines) plus, in play, Back to the view, Say…, Your AI… and Reset world. On a desk in play the two sections stand side by side with the keys along the foot; on an upright phone they are one column; on a landscape phone the three sections stand across the top row with the action keys spanning the foot so the Frame rate and Dynamic resolution stay clear and unclipped. The first view's gear, its panel and its lockers key use the same slim look as the HUD in play. In that look a bank of keys stays in one line: the chosen key is lit, not latched down. The landing gear offers the same rendering controls on desktop and mobile. Scroll the panel on short screens. A fresh visit starts with TSR on Quality at 60 FPS. The Frame rate is what the picture is drawn at: 30 holds a steady 30 with a film-like 180° blur (and leaves the most time for each frame), 60 holds 60 on a faster screen too, Max draws every refresh the screen offers. With Dynamic resolution on, the resolution is steered to hold that rate. Motion blur is on by default; switched off, nothing moving is smeared, whatever the frame rate. Both choices are kept in the browser.

## The minimap, the map and GPS

The **minimap** (`engine/page/minimap.ts`) is a small 3D map drawn by the engine's own WebGPU device (`engine/page/map-gpu.ts`): extruded buildings, roads by class and a pink route ribbon, with active route distance (`0.78 mi`) framed in a dark rounded pill, the circular North `N` badge kept cleanly inside the rim margins, and the border-gliding destination pip routed clear of that corner pill. It sits bottom left on a desk, above the tool bar while the bar shows, and at the top on a phone and turns with your heading (your car's when driving). On foot it shows about 132 m. Flying widens it with speed. Driving, it zooms out to 1.85 times that by 180 km/h and centres up to 52 m ahead of the car, and your marker glows cyan above 45 km/h and pink in a drift (a still ring with reduced motion). `engine.map.stats` reports its `span`, `zoom` and `lookAhead`. It is hidden in the first view. Clicking it opens the full map.

The **full-screen map** opens with M. Both the in-game map and the starting map show curated landmark and park pins by default. Click a pin, a chip along the bottom, or any point on the in-game map to route there. Search or choose a category to reveal businesses and other places. A frosted-glass **quick search** bar (`/` on desktop, or tap the search bar) searches all San Francisco points of interest (`engine/page/map-search.ts` over `places.json` and `map.bin`): businesses, coffee shops, restaurants, fast food, barbershops, hospitals, urgent care clinics, parks, plazas, landmarks, neighborhoods and streets. Tap a category suggestion pill or type a category (such as `barbershop`) to plot all matching pins on the map with numbered clusters and a distance-ranked list (with **Nearest** / **In View** filters and a **Search here** pill after panning), or type a specific place (such as `hi way burger`) for location-ranked suggestions with street addresses. A card shows the distance and rough drive and walk times. **Visit** fast-travels via the same 3D Map-to-Reality Optical Dive straight from the current map camera onto a verified clear street beside the destination (pressing M mid-dive cancels the dive and re-opens the map). The world stops drawing while the map covers it.

**GPS** (`engine/page/gps.ts`) runs A* over the road graph. Both ends snap to a road within 700 m. Freeways and arterials cost less than side streets, and driving against a one-way costs more. When you stray more than 48 m from the route it routes again. Within 16 m of the destination it says you have arrived and clears the route. Distances are in feet and miles.

The road graph, places and landmarks come from `map.bin` (format `MAP1`), which `engine/sf/map.mjs` builds from the release during `node sf/build.mjs` (in `engine/`). The page fetches it once you are in the city, and `parseMap` in `engine/page/nav-data.ts` reads it. Away from the Bay, `buildTownMap` makes a map of the generated town instead.

## Gamepad

`engine/page/gamepad.ts` reads any pad with the W3C standard mapping, so Xbox and DualSense pads work alike. It does not tell them apart. Nothing is polled until a pad connects.

| Button | On foot | Driving |
| --- | --- | --- |
| Left stick | Move | Steer (curved) |
| Right stick | Look | Look |
| RT, LT | Use the tool, fly down (LT) | Throttle, brake and reverse |
| A / Cross | Jump, canopy, fly up | Handbrake (analog) |
| B / Circle | Fly down | Boost |
| X / Square | Use the tool | Q, which the wand takes first (see above) |
| Y / Triangle | E | E (get out) |
| LB | Run | Look back |
| RB | Use the tool | Next camera |
| L3 | Run | Horn |
| R3, D-pad up | V | V |
| D-pad down | Walk or fly (B) | Next camera |
| View / Share | Map | Map |
| D-pad left | Stop or start time (T) | Stop or start time (T) |
| Menu / Options | Settings, and again to put them away | Settings |

**Menus by pad alone** (`nav` in `engine/page/input.ts`). Where a menu is up, the pad steers it instead of play: an open dialog or popover, the map, Settings opened by Menu, the first view, or a key the pad itself put the focus on. There the d-pad moves the focus from key to key, A presses the focused key, and B backs out (it closes a dialog or popover, or is Escape to the panel). A button a menu takes does nothing in play until it is let go, so A in a menu never jumps or holds the handbrake. With the tool wheel open, the d-pad goes round the wedges, the right stick points at one (with or without the mouse held), and A or LB picks. Anywhere else the buttons are play's, as in the table. A phone open while driving leaves them so. A question (`hud.choose`, such as Reset world's) asked by a press of the player's is a pad's menu at once, its first answer in focus. One that comes by itself (a Make that needs a place) takes no focus and leaves A and B to play: the pad's Menu takes it up. Whichever device was used last (keys, mouse, touch or pad) is `input.device`, and `<html data-input>`. Prompts read it: the Fly and Walk cues say D-pad ↓, the Parachute cue A, the tool's key LB and the stopped-time pill D-pad ←, and keys a pad has no button for (the phone's ↑, a witness's F) are not named to it.

The left stick has a radial dead zone of 0.12 (`STICK_DEADZONE`), the triggers 0.04 (`TRIGGER_DEADZONE`). Steering follows a cubic curve for precision near the centre, and the triggers a gentle square curve. **Rumble** runs on pads that support dual-rumble: a continuous hum from revs, tyre slip and rough ground, and pulses for crashes, hard landings and gear shifts. Reduced motion turns it off.

## Sky, sun and weather

The settings gear ("Weather, time of day and graphics", `engine/page/realm-ui.ts`) holds the sky. Three modes (`engine/page/modes.ts`):

- **Light** and **Dark** set a clear sky at 17:15 and 21:30.
- **SF now** follows San Francisco's clock, sun and moon (`sfHour` and `heavens` in `engine/page/almanac.ts`), stepped every 60 s. At night the moon lights the city when it is up.

SF now also asks `/weather` every 10 minutes. On the public site a Worker answers it from the National Weather Service's latest SFO report (`deploy/worker.mjs`), and `weatherOf` turns the report into one of **clear**, **overcast**, **fog** or **rain**. A report older than 3 h is ignored. `./world` and the page server have no `/weather`, so there the sky keeps the weather it has.

`engine/page/weather.ts` eases between weathers: rain over 5 s, cloud over 6 s, fog over 12 s. Fog rolls in from the west as a bank whose top is 140 m up. Rain, fog and cloud turn more windows and lamps on.

The panel also has an hour fader, weather buttons, graphics presets (Low, Medium, High), the frame rate, a motion blur strength fader (0 is off, 100% is the film shutter for the frame rate), a dynamic resolution switch, Reset world, and a Report… key beside Credits that opens the F8 feedback dialog. Moving the fader, choosing a weather or pressing [ or ] takes the sky out of its mode. The choice is kept in the browser. `?hour=` or `?rain=` pins the sky instead. `?tier=phone|tablet|desktop|ultra|xr` (QA) forces the device class the page budgets for, over a saved choice and over detection; `?tier=auto` ignores the saved choice (`engine/page/bay.ts` `budgetTierFor`). `?mode=quality` sets the frame rate to 30 for the visit (72 in a headset) and `?mode=performance` to the screen's own rate, over the kept choice; the blur is 180° at 30, lighter above it and none on a phone (`engine/page/features/pacing.ts`). `engine.perf.rate`, `engine.perf.mode` and `engine.perf.motionBlur` (0 to 1) change them from the console. `?pace=1` turns on the frame-pace probe, which records every frame's interval, CPU buckets, the GPU passes that ran with times for some from the frame clock, and events for `scripts/frame-pace.mjs` ([the frame-pace probe](/engine-page#the-frame-pace-probe)).

## Signs and the banner planes

The site's navigation stands in the city as things you would see from the park (`engine/sf/boards.json`, read by `engine/page/boards.ts`):

- **Lettering boards** (BLOG) are cells of the world: panels and posts with lamp letters that strike and warm up one by one at dusk (`engine/page/letterlight.ts`). Every tool breaks them and reset lays them again. Beyond 400 m they are drawn as a picture of their own face so they stay readable.
- **Neon signs** (the PLAY / FREE ROAM sign) are pictures lit of themselves, painted in the page with tubes, bulbs and ornament (`engine/page/neon.ts`), so their detail holds from a kilometre off. They are not cells, so nothing breaks them. At night each neon sign washes nearby tower corners, facades and roofs in cyan light that reddens along the blade in sync with its letter chase and fades over tens of metres, sharing one `NEON_LIGHT` rule across the far model and marched cells (`engine/page/march.ts`, `engine/page/far.ts`); by day and while `boards.dark` is set, the wash switches off. Their text's first line is the arrow's word and its second the blade's. On an upright phone the sign stands taller (its record's `upright`). A click on the clear part of its picture goes to whatever is behind it.
- **Logos** are company signs on tower roofs (`engine/page/logos.ts`), lit at night. They are not cells, so nothing breaks them. X, LinkedIn and Twitch lead to the owner's pages there; GitHub, between Twitch and X, leads to [this repository](https://github.com/voxelwright/voxelwright).
- **Digital** boards are LED billboards that show words, an image or a video (`engine/page/screens.ts`). `boards.json` lists none.
- **The banner planes** (`banner`, `banner-2`, `banner-3`) are three small tow planes flying spaced rounds over the bay and skyline (`engine/page/banner-fleet.ts`). They rotate through twenty SF-isms without ever displaying the same message at the same time, swapping naturally to a fresh message as each plane turns around and its banner flips edge-on. Clicking any plane or banner runs a custom easter egg (`engine/page/banner-eggs.ts`, Esc ends any effect): by default (including `What are you building?` and `What's your moat?`) the plane performs a real 3D helical barrel roll with the cloth realistically curving and twisting along the corkscrew trail; `Pivot` reverses direction in a banked U-turn; `Hill climbing` climbs high into the sky; `Directionally very bad` dives toward a nearby skyscraper before swerving clear at the last moment; `P(doom)` counts `0% → 100%` on the banner with an apocalyptic amber-orange night sky and plays the pre-encoded doom clip (`pdoom.mp4` via `videoPicture()`, matching all original video eggs, with YouTube fallback on procedural builds; also available as a `P(doom)` window locker); `Demon time 😈` snaps to midnight with glowing red skyscraper beacons, a purple-crimson mood wash and the native doom clip; `Goblin mode` transforms the plane into a voxel Green Goblin on a bat-wing glider that swoops toward a skyscraper, hurls a glowing pumpkin bomb into its facade in a fiery blast and plays the pre-encoded Goblin clip (`goblin.mp4` from `0:41` via `videoPicture()`, with YouTube fallback on procedural builds); `Tokenmaxxing` rains glowing gold and green voxel tokens from the plane's tail alongside a live animated exponential token-usage graph; `SF is cooked` raises rooftop steam plumes under a scorched heatwave tint; `GPU-poor` drops render scale to `0.25` pixelation with a VRAM OOM notice before restoring; `Feel the AGI` sends a shimmering radial light wave outward from Salesforce Tower's crown across skyscraper windows; `Locked in` smoothly dollies FOV in with a focus vignette and supersonic exhaust boost; `Help, my pilot is a clanker` sputters smoke through a robotic square-cornered loop; `Claude-pilled` washes the skyline in a warm terracotta sunset; `Claude just killed your startup` cuts the engine into a smoking stall dive before a last-second pull-up; `How much have you raised?` and `Reaching PMF` flash `$420M Seed` / `ARR: $0 → $∞` with celebratory fireworks; `Founder mode` summons all three planes into a tight V-formation pass; and `Peptides` swells the plane to `1.65×` size with extra speed and golden shimmer.

Click or tap a board and the eye flies to it, then opens its link. A link to another site shows a card asking to open it in a new tab (`engine/page/leaving.ts`). O opens the board ahead. Every board is also a link in the page for keyboards and screen readers.

What a sign shows is set through `realm.signs` (`engine/page/signs.ts`): `realm.signs.set(id, content)` takes `{ text }`, `{ image }`, `{ video }`, or `null` for its own. Lettering and neon signs take text only. When the realm runs in a frame, `engine/page/host.ts` lists the messages it sends the host page (`ready`, `error`, `navigate`, `engaged`, `back`) and the ones it takes (`fly`, `open`, `signs.set`, `explore`). It hears and tells only a host on a trusted origin, and a sign's `{ image }` must be this site's, `https:` or a raster picture drawn in the page ([what the page refuses](/engine-page#what-the-page-refuses)).

The words are set in the kit's faces (`engine/page/typeface.ts`): `?face=zakon` (the default) or `?face=block`, each with a display and a compact set.

## The eggs

Eggs are surprises started by a phrase on the eggs' line (`/`), by a thing in the city, or from the first view. The phrases are `PHRASES` in `engine/page/eggs-said.ts`, and include "wake up neo" (the Matrix's code rain on every window), "do a barrel roll" (real helical barrel rolls by the tow-banner fleet), "p doom" / "pdoom" (apocalyptic `P(doom)` skyline video), "shoot the moon", "iddqd" (the city cannot be broken) and "help". The line is a field with "Type here, then Enter" in it until you type, with four phrases to try under it; it suggests phrases as you type. The Konami code gives +30 lives. Esc ends any egg.

- **Things in the city** (`SPOTS` in `engine/page/eggs-things.ts`): a jukebox, a toy plane and a coin viewer on the roof of 555 California St, a fruit cart on the plaza below, an arcade cabinet on the BLOG roof, and a ringing payphone, a golden shield and an old TV in the park. Walk up and press E, or tap the cue.
- **The first view** (`engine/page/eggs-first.ts`): between showings of its SF-isms, the primary banner shows a line for an egg. Tap it to start that egg.
- **Window lockers** (`engine/page/eggs-lockers.ts`, `engine/sf/lockers.json`): in the first view some of the city's windows each hold an egg (including the `P(doom)` skyline video locker). A new one flickers like a television, an opened one glows green, a locked one is dim red. The grid's last square (Watch YouTube) is counted with them but is in no window of the city: it is new until first chosen, and opens its link field in the same card. Without the far model (`?farreach=0`) there is no grid, and a link goes to the eggs' line. What you have opened is kept in the save as `village.sf.lockers`.
- **Sky-gap drone swarm, fog halo & lower-window effects** (`engine/page/eggs-sky.ts`, `engine/page/eggs-pictures.ts`): video eggs play uncropped across both the city's lit windows and any open sky gaps (such as the upper half of a portrait phone or spaces between towers). An instanced GPU drone swarm lifts off in staggered curved waves from behind the skyline with an atmospheric fog halo, and smoothly re-forms over ~1 s when the camera turns or rotates; each egg opts in via `sky` (The Matrix stays windows-only). While the drone swarm is active, the tow-banner airplanes climb to fly above the drones, descending back to their normal rounds once the drones finish landing. Unused windows below and beside the video band — especially the lower ~40% of portrait phone viewports — show a **Window glow** effect chosen in Settings (persisted under `village.windowEffect` and switchable live via `engine.windowEffect`): **Ambient** (default Ambilight skylight spill and wet-glass reflection that fades into the city's natural warm night lamps), **EQ** (a live audio-reactive skyline spectrum equalizer with peak-hold floor caps), or **Off** (dim framing).

A video egg (and the Matrix's music) brings up a player made of the HUD's slim voxel keys: the title, a link to the original, a fader with the time, and Pause, Sound, Next, Stop and Hide. It stands in a strip along the top or bottom edge and the video on the windows is fitted into the rest of the view (`videoRect` in `engine/page/eggs-pictures.ts`), so the two never meet. On a desk it sits bottom right in the first view and top left in play. On an upright phone it is a three-row card under the top keys. On a phone on its side it starts folded into its key in the first view, where the picture is short, and opens as a two-row card at the bottom right; in play it sits in the top row. Hide folds it into its one key where that key was, and the video takes back the room the player took. The key is cobalt while the video plays, and tapping it brings the player back. What the player already shows (tuning in, paused, muted) is said only to screen readers, not laid over the picture.

The public build has the procedural eggs only, including a silent code rain. The Rickroll, Bad Apple!!, the memes and the things that play them (jukebox, fruit cart, TV) appear only in a build with the private media. See [Private egg media](https://github.com/voxelwright/voxelwright/blob/main/deploy/README.md#private-egg-media).

## The tools

The bar holds thirteen tools (`engine/page/main.ts`). The first seven keep their keys: Hammer, Charge, Big charge, Cannon, Torch, Cleave and Brick. The six weapons follow on keys 8 and 9 and the wheel: Lightsaber, Rifle, Rocket, Laser, Grapple and Tennis (`engine/page/combat-tools.ts`).

- **Cleave** (`engine/page/cleave.ts`). The first click takes out a golden point and slows the world to a twentieth, holds the view and widens it by 14°. The mouse or stick steers the point. Press again and drag to draw the seam; let go and the flat sheet through the eye and both ends of the seam cuts what the seam was drawn across, within 102 m, all the way through, past the seam's ends. A building the seam crossed for at least 30% of its width, or under the seam's middle third, is cut whole. A building only touched by the seam's end is left standing, and so is anything hidden behind what was struck. The ground under the seam is cut only to 45 m. What lies above the cut hangs, then slides off along it. Right click or Esc puts the point away. `engine.cut()` draws a level stroke across what is ahead, for the checks and the Studio.
- **Time** (`engine/page/rewind.ts`). With nothing in the hands, T stops the world: pieces in the air, fire and smoke stand still and the colour drains to silver. Hold T to wind loose pieces and smoke back; let go and they stand again; tap T once more and they go on as they were going. Cells broken or built since are not put back.
- **Weapons.** In third-person on foot, the player's character carries each equipped weapon in its right hand (`engine/page/weapon-pose.ts`), faces the aim while strafing, and animates its arms and torso for ready stances, diagonal saber slashes, firearm recoil and tennis swings; switching to first-person (`V`) or flying falls back to eye-relative placement. The lightsaber swings from the character's hilt through the melee arena in the page's own core, cutting the cells and loose pieces it crosses. The rifle fires a ballistic round from the barrel toward the crosshair, the rocket launches from the shoulder tube with a shockwave blast, the laser emits a bouncing beam from the held cannon, the grapple hooks two points with its preview line anchored to the launcher (the wheel reels it), and Tennis sets a court underfoot around the character. People a blast, shot, beam, blade or Cleave reaches go limp as ragdolls and get up again when they can.
- Blasts flatten and burn grass (`engine/page/grass.ts`, with the blast and Cleave shockwave ring expanding outward at ~300 cells/s and springing back over ~1 s on the world's clock, and clearing on reset or realm switch), throw rubble on the GPU (`engine/page/avbd-rubble.ts`) that lands on the ground under it (hill, crater, low roof or the foot of a wall), wakes and drops when later edits open a crater beneath it, and sinks away after about 40 s and roll soft alpha-blended volumetric wrap-sun and sky-fill lit billows of fire and charcoal/ash smoke (`engine/page/billows.ts`, both transient blast plumes and continuous looping plumes rising above active fire sites) sorted back-to-front with distant haze blending. Full-screen blast ink flashes are capped to at most one every 0.5 s across blasts and rewind, skipped when off screen or over 120 m away, and fall back to a warm glow under `prefers-reduced-motion`. `?grass=0`, `?avbd=0`, `?billows=0` and `?ragdolls=0` leave each out.

### Creation tools and snapshots

With **Clay** selected, choose a sphere, box or capsule and set the brush to union or carve. Adjust the shape, then choose **Bake**. The scale gun changes size and Paint changes material. A time bubble can slow, freeze or rewind its area. The time clone has separate record, play and clear controls.

In realm settings, choose **Share snapshot…** to copy a link carrying the world's edits, rules, look and time scale. **Paste & Fork** applies a snapshot link. **Drop snapshot portal** places a portal to the current snapshot.

### Look themes and photos

Realm settings offer Natural, Spider-Verse, Ghibli, Noir, Blueprint, Retro 16-Bit and Retrowave. Depth of field and frame interpolation are switches here; motion blur is the one strength fader under Graphics, and reduced motion holds it at zero. Use **Cinema photo…** to capture the current view.

## The wand

Q, or the Wand on the tool wheel, takes the wand (`engine/page/wand.ts`). It aims at the middle of the picture in one of three ways, picked with 1, 2 or 3:

- **Point**: a ring on whatever is there. The wheel picks the spell a click casts.
- **Area**: a box on the ground, 40 cm to 25.6 m a side. The wheel sizes it, with Shift for height only and Alt for depth only.
- **Thing**: the cells of one thing, lit and outlined. X cycles Whole, Part (touching cells of one kind) and Side (faces looking the same way).

A click casts the spell in hand, Fireball at first. Typing a spell's words on the ask bar with the wand in hand casts it at once, with no model (`engine/page/spells.ts`): Fireball and Great fireball, a colour ("make it pink"), a material ("turn it to steel"), shiny, and twice, three times or half the size. A change of more than 3,276 rows of cells (`ROWS_MOST`) is sent as several edits. `engine.spell(words)` casts from the console.

## Tennis

The tennis mini-game pairs Voxelwright's 480 Hz sports physics core (`engine/core/src/sports.rs`, built into the core WebAssembly module) with a TypeScript court controller and multiplayer rollback bridge (`engine/page/sports-court.ts`) and modal tennis foley (`engine/page/sound/combat.ts`). A regulation tennis ball is 6.7 cm across (`0.335` cells radius, 57 g, hollow-sphere inertia `α = 2/3`), smaller than one 10 cm world cell, so every `1/120 s` outer physics tick runs four `480 Hz` micro-substeps with exact continuous Time-of-Impact (TOI) swept-sphere collision, coplanar voxel seam welding, Cross/Stepanek aerodynamic drag and Magnus spin, and Cross/Brody slip-to-roll bounce impulses.

### Court presets and ITF dimensions

`TennisCourtController` lays out an ITF-proportioned court in 10 cm cells (`237.7 × 82.3` cells singles, `109.7` cells doubles, service lines `64.0` cells from the net, net height `9.14` cells at the centre strap and `10.7` cells at the posts) inside a single shared `CourtFrame` that shifts all three axes by a whole-cell world origin (`sports_set_origin`) so the core WebAssembly module simulates near `(0, 0, 0)` with full `f32` precision at San Francisco coordinates (`z ≈ 664,000`) while adding the whole-cell origin back for voxel lookups. Non-10 cm `cellScale` values are rejected loudly because the sports core assumes 10 cm cells (`main.ts` keeps `View.eye` and combat callbacks in 10 cm world cells even under `?fine=1/2`). It switches between three surface presets:

| Surface | Normal restitution (`e_n`) | Sliding friction (`mu`) | Bounce feel & audio |
| --- | --- | --- | --- |
| `hard` | `0.75` | `0.65` | Balanced pace and medium bounce; crisp 268 Hz court thump (`tennisBounce`) |
| `clay` | `0.80` | `0.85` | High kick, slower forward skid, strong backspin check; warm 226 Hz thump |
| `grass` | `0.68` | `0.45` | Low skid that preserves forward pace on topspin; damped 192 Hz thump |

### Rackets, rallies and scoring

- **Unassisted & assisted swings**: Unassisted swings (`swingRacket(side, prevPose, currPose)`) submit a moving, rotating elliptic disk prism (`16 cm × 12.5 cm × 1.6 cm`, `1.6 × 1.25 × 0.08` cells) spanning one full `1/120 s` outer tick (`v = (curr - prev) * 120`), solved via Conservative Advancement so 200+ km/h serves never tunnel, with upward brush imparting heavy topspin (>200 rad/s). Assisted returns (`combat-tools.ts`) solve the outgoing velocity and topspin directly under Cross/Stepanek drag and Magnus lift with net clearance checked against the top-tape capsule and mesh slab from any near-side position (lifting over when too low and close for a flat shot, or choosing the nearest miss over the net when no legal shot exists), apply at most one hit per ball per tick deterministically via `hitBall` (`sports_ball_hit`) so rollback replays the exact shot without double hits, and anchor the visual-only racket at the ball on the hit tick before sweeping into follow-through along the shot.
- **Exact impacts, sweet-spot profile & foley**: Apparent restitution peaks at `0.45` in the stringbed centre and drops smoothly to `0.15` at the rim. The core WebAssembly module exposes every real per-tick `ImpactEvent` (`sports_impacts_ptr`, `sports_impacts_count`, plus `sports_impacts_dropped` if the 256-record cap overflows; resting/rolling micro-contacts below `0.5 cells/s` are suppressed at the source across court, voxel, and net contacts) with exact TOI position, normal, impact speed, velocity change, and elliptical sweet-spot offset, driving line calls, bounce/net/racket events (each distinct airborne net bounce fires once the ball separates from the tape/mesh while same-tick chatter and resting stay quiet), and `combatSound.tennisPop` / `tennisFrame` / `tennisBounce` / `tennisNet` without velocity-change heuristics.
- **Serves & scoring**: `serve()` launches across the net into the opponent's service box (configurable speed in km/h, topspin RPM, and placement). The controller tracks bounces, net tape/mesh hits, line calls, first/double faults, double-bounces, and standard ITF game scoring (`0`, `15`, `30`, `40`, `Deuce`, `Ad Near` / `Ad Far`, and `Game`, alternating server each game), and exposes accumulator-interpolated poses (`readInterpolatedBall(alpha)`) for smooth rendering across display refresh rates.

### Deterministic multiplayer rollback

`DeterministicRollbackClient` runs local client prediction at `120 Hz` in the same `CourtFrame` as `TennisCourtController`:

- **Stamped inputs**: `predictTick(localSwing, localHit)` and `advanceTime(dt, pendingSwing, pendingHit)` retain deferred swings and direct assisted hits across zero-tick frames, record every input of a tick in the rollback ring, and stamp outgoing swings and assisted hits with the exact prediction `tick`.
- **40-byte lossless wire snapshots**: `encodeBallSnapshot` / `decodeBallSnapshot` match `sports.rs`'s little-endian wire layout byte-for-byte in court-local coordinates: `tick` (`u32`, 4 B) plus lossless `pos`, `vel`, and `spin` (`9 × f32`, 36 B), eliminating post-correction quantization drift and repeat replays.
- **Late server reconciliation (`4–16` frames / `33–133 ms` RTT)**: `reconcile(snapshotBytes)` rejects non-finite/out-of-range, pre-spawn (`< spawnTick`), and stale (`<= last_server_tick`) snapshots, hard-snaps when the server jumps ahead after a hitch (deducting snapped ticks from the next `advanceTime` frame so hitches are not double-counted), and invokes `sports_rollback` inside the 16-slot rollback ring (`0` matched, `> 0` replayed ticks with refreshed `stateHistory` and `prevLocalState`, `-4` corrected at `latest_tick` with no replay) with a compare-before-replay single-ball fallback (`sports_ball_snap` / `sports_ball_replay_step`) that never resets a shared `SportsWasm` instance, converging client trajectory to the server bit-for-bit (`0` cells). `configureCourt` shifts the live ball, native ring, and local history whenever `cellOrigin` changes.

## Smartphone OS & DoorSmash food delivery

Press **Up Arrow** (or **P** in solo play, or tap the Phone key, a slim voxel key beside the Settings gear) to pull up your handheld smartphone (`engine/page/phone.ts`). The phone uses an extensible app registry (`engine.phone.registerApp(app)`) with Dynamic Island notifications and ships with **DoorSmash** (`engine/page/delivery.ts`, `engine/page/delivery-ui.ts`), a San Francisco food and grocery delivery game.

- **Shift sign-up, sign-off & shift-only notifications**: drivers start **off shift** with DoorSmash notifications silenced so exploring San Francisco stays quiet. Open DoorSmash to choose a focus (**Citywide**, **Food**, or **Markets**) and **Sign Up & Start Shift** to turn on incoming dispatch offers and notifications; tap **Sign Off** anytime to clear pending offers, silence notifications, and see your shift summary.
- **First-person view while driving & mobile dashboard dock**: opening the phone behind the wheel transitions smoothly into the first-person driver's seat (`alive.view(true)`) where the seat view is offered (landscape); elsewhere the camera stays as it was with the tilted phone docked in the lower-right cockpit hand on desktop while steering and throttle stay live. On touch phones, the phone switches into a compact dock (`computeMobileDriveDock`) that keeps clear of the driving keys, the keys along the top, the car seen from behind and 48 px of road just ahead of it (`ROAD_AHEAD`): upright it stands full width under the top keys and ends above the car; on its side it takes the minimap's corner (the minimap, the speed, the street's name and the YouTube player step aside until it is stowed) or the right side, whichever leaves it more room. Docked, its home screen keeps the apps whole above the **Apps**/**Stow ↓** foot: the widget shrinks to one line upright (its title alone on its side) and gives way before the apps do, and only the first empty slot (**More Apps**) is shown. It is placed once as it docks and again when the screen turns. Stowing the phone (`Esc`, `Down Arrow`, or **Stow ↓**) restores your previous driving camera.
- **Multi-order stacking, sidewalk drop-offs & reorderable GPS**: offers stream from San Francisco's real businesses (`places.json`, including parody chains and independent restaurants, pizzerias, cafes and supermarkets). Customer drop-offs prefer storefront doorsteps or offset laterally off the road centerline and curb-verify against loaded 10 cm terrain (`findSidewalkDropoff`) so customers wait on real sidewalks rather than in asphalt traffic lanes. Stack up to four active orders simultaneously and reorder your multi-stop GPS queue (`↑` / `↓`) in either DoorSmash's **GPS** tab or the full-screen map (`M`), powered by `computeMultiStopRoute` in `engine/page/gps.ts` and `setWaypoints` / `reorderWaypoints` in `engine/page/minimap.ts`.
- **Death Stranding–style cargo stacking & crash damage (`engine/page/delivery-cargo.ts`)**: pack picked-up items onto your vehicle's spatial cargo grid. Rotating a pizza vertical ruins it; soups and drinks arrive unsealed and must be sealed or they slosh on sharp turns and collisions, spilling into adjacent cells and ruining neighboring deliveries; heavy grocery bags crush fragile items stacked underneath. Collisions read impact force and local hit zone (`front`, `rear`, `left`, `right`, `bottom`) from `alive.struck` and `voxelwright:crash`.
- **Obnoxious restaurants, live customer chat & chaos**: busy/obnoxious kitchens delay orders while lines of NPC couriers wait outside and inside. Customers text mid-delivery with follow-up asks — reply for a responsiveness bonus, ignore them, **Eat Food** out of your cargo bay, or send **`🖕`** in chat (nuking tip and star rating). The reply line sits under the thread and keeps a half-typed reply for each customer while new messages arrive; docked on a touch phone while driving it gives way to the quick replies. On touch screens DoorSmash's action keys are 44 px targets and the reply text is 16 px.
- **Double-parking style, tips, Stars & Likes**: stopping in an active lane beside an open curb spot near a pickup or drop-off awards a double-parking style bonus and flashes 4-way amber hazards. Earnings combine flat rate, distance, speed bonus, food condition, responsiveness, style, and upfront or score-and-rating-based post-delivery tips, plus a rolling 5-star rating and Death Stranding–style **Likes (`👍`)**.
- **Delivery fleet & upgrades (`engine/page/delivery-vehicles.ts`)**: buy, paint, light up (roof beacon toppers and neon street underglow), and equip practical upgrades (**Cargo Rack Expansion**, **Thermal Pizza Deck**, **Gimbal Liquid Mount**, **Fragile Shock Mounts**) across the **VoltZip E-Scooter**, **FogRunner 150 Moped**, **Pious Hybrid (Prius)**, and **Apex Courier RS**, then spawn your customized vehicle to the curb.
- **Hangout spots & modular 3D interiors (`engine/page/interiors.ts`, `engine/page/interior-modules.ts`)**: courier hangout spots across San Francisco host clusters of NPC drivers in thermal backpacks beside parked mopeds (`E` to swap Likes and surge tips). DoorSmash's **GPS** tab lists four courier hangouts with a tip for each; it does not route to them yet. Walk through the street door of a restaurant or market to browse, collect an order, or shop for groceries. Walk back out through the same door. On shared realms, crossing the threshold opens the store’s modular interior. Each store uses its frontage, brand palette and category, complete with NPC workers, diners/shoppers, waiting courier lines, and **Supermarket Shop & Deliver** departments (sculpted produce farm-stands, artisan bakery bread displays, cereal/jar/bottle pantry aisles, chip/drink gondolas, and illuminated glass-door cold walls) paired with an in-store **HUD shopping checklist**, GTA 6–style floating pink shelf markers & `[E]` item prompts, glowing 3D beacons, and an **indoor store floorplan radar** in the minimap showing every needed item as a pink dot. Establishments can also register custom 1:1 or photo/video-derived layouts via `engine.interiors.registerOverride(key, blueprint)` and `importBlueprint(key, json)`.

## What the game remembers

The game keeps one save in this browser: a single `localStorage` entry, `voxelwright.save`, owned by `engine/page/save.ts`. Nothing leaves the browser, and another browser or device starts fresh.

| Record | What it holds | Written by |
| --- | --- | --- |
| `place` | Where you last stood on foot (cells and facing), with the realm and the release it belongs to | `remember.ts`, once a second, when you have walked more than 1 m or turned |
| `car` | The last car you drove, where it came to rest after you got out, and when. It is the garage car's model and colour, or a street car's (or the realm's kept car's) model, paint and name, or only the name of anything else that drives, with the respray a garage gave it (a colour and a finish). The arrival makes the first two again beside you, in their respray | `remember.ts`, while you drive it and as it rolls to a stop |
| `visit` | Your first and last visit, and how many visits (a return after half an hour counts again) | `remember.ts` |
| `intro` | Whether the first-visit intro is unseen, skipped or completed | the intro |
| `loader` | The loading sequence you chose | the loading page |
| `pref:<key>` | Each setting, kept as its owner always wrote it: graphics, window glow, resolution, upscaling, realm, your name, window lockers, look theme, map and YouTube recents, stunt records, the radio, race best times, touch driving, tier, DoorSmash, race tune, motion blur and pinned tools | each setting's own module (`PREFS` in `save.ts` lists them) |

`place`, `car` and the last-seen time are not written in a shared world or a lobby, in a scenario (`?scenario=`), in the first view, while the intro or the arrival plays, or after you reset them.

To reset:

- **Settings → Saved game → Reset saved place & car** forgets where you were and what you drove, and stops saving them until you reload.
- **Settings → Saved game → Play the intro** marks the intro unseen and plays it now. Until the chase (#712) lands, the intro is its last part, the K3's delivery (`?delivery=1`, `introAddress` in `engine/page/remember.ts`).
- Clearing the site's data in the browser forgets everything, settings included.

The save never loses what it cannot read. A save that does not parse, or a record that fails its check, is copied to `voxelwright.save.aside` (the last four) and the game starts from what it can read. A save written by a newer build is left untouched, and the page keeps its changes for that visit only. A browser that keeps nothing (a private window, blocked storage) plays normally and forgets on close. Two open tabs merge record by record, and the newer write wins. Settings from before the save (`village.graphics`, `vw.perfmode` and the others) are read once into it and left where they were.

Keys that stay outside the save, and why:

- Sign-in tokens, model keys and the helper's secret (`models.ts`, `connect.ts`, `ask.ts`, `sound/radio-providers.ts`, `studio/`). Secrets keep their own keys and lifetimes and are never written into the save.
- `vx-sky` and `vx-theme` (`modes.ts`). The blog's pages on the same site read and write them too.
- `village.realm.shot.<id>` (`wheel.ts`). These are picture thumbnails, a cache too large to rewrite with every save.
- `vw.crashbox.v1` (`recorder.ts`). The crash black box must be written at once and on its own when the page dies.
- `sessionStorage` (`village.me`, `village.join`, `village.master.agreed`). These belong to one tab and end with it.

## Query parameters

Add these to the page's address. "Realm" means the San Francisco realm, as `./world` serves it. "Server" means `/city` from the engine's page server, `engine/serve.mjs`. A number outside its range is kept to the nearest end of it, and one that is not a number is ignored ([what the page refuses](/engine-page#what-the-page-refuses)).

| Parameter | Where | Does |
| --- | --- | --- |
| `at=x,y,z` | Both | Start the eye there, in metres, instead of the arrival |
| `look=yaw,pitch` | Both | Start looking that way, in degrees |
| `fov`, `roll` | Both | Lens width and roll, in degrees |
| `ll=lat,lon` | Both | Start at that place on Earth in a Bay world (not in a shared world). Two finite numbers, or it is ignored |
| `first=0` | Realm | Skip the first view |
| `delivery=1` | Realm | Skip the first view and start in the dented K3 on South Van Ness with the goal **Deliver the K3** to Avenue Body Shop, until the intro hands it over (`engine/page/features/garages.ts`) |
| `garages=0` | Realm | Close every garage in the city (they are open by default; `engine/page/garages.ts`) |
| `arrival=1` | Realm | Open with the arrival: the map over downtown, then down onto your saved place beside your last car (`engine/page/homecoming.ts`) |
| `scenario=<name>`, `seed=N` | Realm | Skip the first view and pre-seed a deterministic downtown San Francisco scenario (`pileup-intersection`, `blasted-block`, `rush-hour-rain-night`, `freeway-chain`, `settings-mid-chaos`, `streaming-dash`, `tower-collapse`) via `engine/page/scenarios.ts` |
| `walk=1` | Both | Start on foot |
| `living=car`, `living=finecar` | Both | A test car in the street ahead |
| `hour=0..24`, `rain=0..1` | Both | Pin the hour and the rain |
| `haze`, `clouds` | Realm | Scale the realm's haze and clouds |
| `hud=wheel`, `context`, `quiet` | Realm | The style of play controls (anything else gives `wheel`) |
| `debug=1` | Realm | Show the line of numbers |
| `studio=1`, `studio=0` | Server | Load (`1`) or suppress (`0`, under `serve.mjs --studio`) the native in-game T3 Studio IDE and Game-Use runtime ([Studio & Game-Use IDE](/studio)); ignored on public static builds |
| `stage=workbench`, `env=podium\|city`, `light=`, `asset=`, `assetType=`, `variant=` | Server | Open the Asset Workbench stage with zero HUD/NPCs on the pure Studio Podium (flat floor + 13 m turntable, or `env=city` for the street), configurable garage/studio/outdoor lighting presets (`nfs-white`, `nfs-neon`, `nfs-cyber`, `zebra-tunnel`, `sunlight`, `golden-hour`, `overcast`, `street-night`), and optional auto-loaded asset by URL, adapter type (`piece` or `vehicle`), and variant ([Studio & Game-Use IDE](/studio)); ignored on the realm's static build. The hosted Car Podium (studio.voxelwright.world) runs this stage from its own page record instead |
| `headless=1` | Server | Disable live Studio overlay DOM and skip gamepad polling for automated headless Chrome agents |
| `telemetry=1` | Realm | Enable posting `/api/feedback` and `/api/session` traces on a local realm build |
| `status=1` | Both | Show the status line on a phone |
| `boards=0`, `boards=edit` | Realm | No signs, or the sign editor |
| `face=zakon`, `face=block` | Realm | The typeface for signs and keys |
| `letters=display`, `letters=compact` | Realm | Force a lettering size |
| `arms=0` | Realm | No lamps on arms over the letters |
| `kit=plain` | Both | Panels in plain HTML, without the kit's voxel styling |
| `street=0` | Realm | No street life (traffic, parked cars, pedestrians) |
| `people=0` | Both | No people |
| `heroes=0` | Both | No landmarks by rule, on a Bay world |
| `sound=0`, `music=1` | Both | No sound; turn the place's music on |
| `radio=0`, `radio=1`, `radio=baydrive`, `twinpeaks`, `fillmore` | Both | The car radio's first station: off, Bay Drive FM, or the one named |
| `fire=0` | Both | Blasts do not set things alight |
| `making=1` | Realm | Making, where the realm has it as a preview |
| `shared=1`, `realm=id`, `name=` | Server | Join the server's shared world or a realm, under a name |
| `voices=babble`, `voices=speech` | Server | Hear what others say in a shared world |
| `release=digest` | Server | Join only a world on that city release |
| `bay=1`, `bay=earth`, `bay=a,b` | Server | Stream the Bay's tiles, the same from planet data alone (no lidar), or only the named squares |
| `lobbies=1`, `master=`, `lobby=` | Both | Find and join lobbies through a master server |
| `fly=1`, `breaks=0`, `seconds=` | Server | The measuring flight (the default at `/`) and its settings |
| `shadows=0`, `mirrors=0`, `maps=0`, `heat=1`, `flat=1` | Both | Drawing switches, as the keys give |
| `sky_lut=0`, `vol_clouds=0`, `froxel_fog=0`, `dyn_shadows=0`, `cluster_lights=0` | Both | Diagnostic fallbacks disabling physical sky LUTs, volumetric 3D clouds, froxel volumetric fog, dynamic-object shadows, or 3D clustered local lights ([the page](/engine-page#concepts)) |
| `gi=0`, `gi=1`, `restir=0`, `restir=1` | Both | Disable (`0`) or force (`1`) live Voxel-Native 3D Clipmap GI + SVGF and ReSTIR-DI 64-tree shadowed local lights (default ON on High preset, off on Low/Medium; ReSTIR-DI is skipped at 0 ms whenever 0 local lights are active) |
| `scale`, `detail`, `rest=0`, `suntiles`, `ahead=0` | Both | Fixed resolution scale (0.25 to 1.5), march detail, no resting at 30 fps when still, a fixed number of sun-map tiles a frame ([the sun's share](/engine-page#the-suns-share-of-a-frame)), bodies drawn as the mover last said them ([where a moving thing is drawn](/engine-page#where-a-moving-thing-is-drawn)) |
| `bricks`, `finesun`, `fine`, `levels`, `pool`, `grid`, `workers` | Both | World size and finer cells, for measuring (`fine` 0 to 2, `workers` 1 to 8, `pool` 16 to 2048 MiB) |
| `panes`, `through`, `tries`, `fog`, `walk=loop` | Both | Glass, finer-cell and sea-fog settings, and a march variant, for measuring |
| `far`, `farreach`, `farnear`, `fardetail`, `farfaces`, `farlight`, `farcutfit`, `farthest`, `farlanding`, `farpacks`, `packs=0` | Both | The far model's source, packs and limits, for measuring. `far`, `farlanding` and `farpacks` must be paths on this site; `farfaces` is 100,000 to 20,000,000; `farthest` defaults to 16,000 m (6,000 m on `saveData` / `2g` / `3g`); `packs=0` disables reading `VXPK` release packs |
| `portalworkers`, `portalkeeps` | Server | Workers and keep time for a portal's world |

## Where it lives and how it is checked

Run one from `engine/` with `node test/<name>.mjs`.

| Part | Source | Check |
| --- | --- | --- |
| Keys and modes | `engine/page/input.ts`, `engine/page/keys.ts` | `engine/test/keys.mjs`, `engine/test/keys-stay.mjs`, `engine/test/input-stack.mjs` |
| First view, the PLAY sign & Map Dive | `engine/page/first.ts`, `engine/page/entry.ts`, `engine/page/explore.ts` | `engine/test/sf-entry.mjs`, `engine/test/sf-explore.mjs` |
| Body, canopy | `engine/page/person.ts` | `engine/test/person.mjs` |
| Driving, boost, grip | `engine/page/living.ts`, `engine/core/src/bodies/living.rs` | `engine/test/living.mjs`, `engine/test/fine-living.mjs`, the core's `cargo test` |
| Car classes | `engine/sf/fleet.mjs`, `engine/sf/cars.mjs` | - |
| Seat, wheels, summoning | `engine/page/cockpit.ts`, `engine/page/wheels.ts`, `engine/page/summon.ts` | `engine/test/seat-view.mjs` (the seat) |
| Radio, pass-by whooshes, radio picker | `engine/page/sound/radio.ts`, `engine/page/radio-ui.ts` | `engine/test/radio.mjs`, `engine/test/radio-ui.mjs` |
| Stunts | `engine/page/stunts.ts` | `engine/test/stunts.mjs` |
| The save, what the game remembers | `engine/page/save.ts`, `engine/page/remember.ts`, `engine/page/realm-ui.ts` (Saved game) | `engine/test/save.mjs`, `engine/test/save-page.mjs` |
| Traffic & robotaxis | `engine/page/street.ts`, `engine/page/robotaxi-services.ts`, `engine/page/ojai-sculpt.ts`, `engine/page/robotaxi.ts` | `engine/test/street.mjs`, `engine/test/crash-stack.mjs`, `engine/test/sf-robotaxi.mjs` |
| HUD | `engine/page/hud.ts`, `engine/page/play-hud.ts`, `engine/page/radial.ts` | `engine/test/sf-hud.mjs`, `engine/test/feedback-anomalies.mjs` |
| Map and GPS | `engine/page/minimap.ts`, `engine/page/map-search.ts`, `engine/page/gps.ts` | `engine/test/sf-map.mjs`, `engine/test/map-search.mjs` |
| Gamepad | `engine/page/gamepad.ts` | `engine/test/gamepad.mjs` |
| Sky and weather | `engine/page/modes.ts`, `engine/page/almanac.ts`, `engine/page/weather.ts` | `engine/test/almanac.mjs`, `engine/test/sf-modes.mjs` |
| Signs | `engine/page/boards.ts`, `engine/page/signs.ts` | `engine/test/sf-boards.mjs`, `engine/test/sf-leaving.mjs`, `engine/test/sf-type.mjs` |
| Eggs, lockers, YouTube skyline | `engine/page/eggs.ts`, `engine/page/lockers.ts`, `engine/page/youtube-skyline.ts` | `engine/test/sf-eggs.mjs`, `engine/test/sf-lockers.mjs`, `engine/test/youtube-skyline.mjs` |
| Tools, Cleave, time, weapons | `engine/page/main.ts`, `engine/page/cleave.ts`, `engine/page/rewind.ts`, `engine/page/combat-tools.ts`, `engine/page/ragdoll-live.ts` | `engine/test/tools.mjs`, `engine/test/combat-tools.mjs`, `engine/test/ragdoll-live.mjs` |
| Wand, spells | `engine/page/wand.ts`, `engine/page/spells.ts` | `engine/test/wand.mjs`, `engine/test/spells.mjs` |
| Feedback, telemetry, crash black box, replay & playtests | `engine/page/recorder.ts`, `engine/page/feedback.ts`, `engine/probe/gpu.ts`, `engine/inbox.mjs`, `engine/scan.mjs`, `engine/replay.mjs`, `engine/playtest.mjs` | `engine/test/telemetry.mjs`, `engine/test/crash-blackbox.mjs` |
| Downtown memory & QA scenarios | `engine/page/scenarios.ts`, `engine/test/scenarios.mjs` | `engine/test/scenarios.mjs --all` (`sf-scenarios`) |
| Native T3 Studio & Game-Use MCP | `engine/studio/*`, `engine/page/studio/*` | `engine/test/studio.mjs` |
| Tennis & rollback physics | `engine/page/sports-court.ts`, `engine/core/src/sports.rs`, `engine/page/sound/combat.ts` | `engine/test/sports-rollback.mjs` |
| Smartphone OS, DoorSmash delivery & modular interiors | `engine/page/phone.ts`, `engine/page/delivery.ts`, `engine/page/delivery-ui.ts`, `engine/page/delivery-cargo.ts`, `engine/page/delivery-vehicles.ts`, `engine/page/delivery-sound.ts`, `engine/page/interiors.ts`, `engine/page/interior-modules.ts` | `engine/test/delivery.mjs`, `engine/test/doorsmash-ui.mjs` |

One module owns every key, pointer and touch: `engine/page/input.ts`. It keeps a stack of **modes**. A key goes to the top mode first and on down until one takes it. A `solid` mode stops it there, which is how a car takes C, L, X, H and N from the page while it is driven. A `text` mode (the ask bar) swallows letters. The first view is a `still` mode that turns the page's keys and pointer lock off.

Camera modes other than the seat, skidmarks, lamps, traffic's reactions, the drawn wheels and summoning have no check of their own yet.

Signs and eggs have their own tools:

```sh
cd engine
node sf/boards.mjs edit      # serve the realm with the sign editor
node sf/boards.mjs check     # what is wrong with sf/boards.json, if anything
node sf/boards.mjs seat linkedin --roof --pixel 755,300   # stand a logo on the tower seen at that pixel of the first picture
node sf/add-egg.mjs <youtube link> --says "phrase one, phrase two" --title "Short Title" --id short-id
node sf/lockers.mjs          # give each new egg a window in the first view
```
