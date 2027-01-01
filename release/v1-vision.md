# Voxels.World vision and roadmap

Voxels.World is one evolving sandbox. Explore San Francisco at `voxels.world` in solo free roam or play with friends on the project's own server.

> **North star.** Getting across San Francisco is fun in its own right. Drive the long way in a car you love, race over the rooftops or make a shortcut through a building and see where you come out. A friend can follow the route you left behind.

[#3057](https://github.com/voxelwright/voxelwright/issues/3057) maps the whole sandbox. [#2959](https://github.com/voxelwright/voxelwright/issues/2959) links the first playable route across an SF block. Work on either can advance as soon as its prerequisites are met. Choose the next change by what players can try and what it opens up for them.

- **Product requirements.** This page describes the game we are building. Git history records decisions. The [rubric](rubric.json) tracks evidence, automated checks, watched paths and commit-stamped sign-offs for each pillar.
- **Work in progress.** Milestone [Voxels.World roadmap](https://github.com/voxelwright/voxelwright/milestone/14) (`#14`) tracks work under `area:*` labels. Keep unfinished features opt-in and preserve ordinary play.
- **Scorecard and queue.** Run `node scripts/release-status.ts` for progress, `--html` for the dashboard or `--snapshot` to record it. Use `--next` with optional `--label area:perf` or `--lane headless` to find available work. The [lane configuration](lanes.json) sets dispatch limits.
- **No legacy debt.** Delete superseded code paths, obsolete labels, and dead compatibility toggles outright. Keep one live architecture, one art direction, and one naming convention.

---

## Ways across the same block (`#2504`, `#2590`, `#2959`, `#3093`)

**The first ten minutes.** A newcomer arrives in San Francisco with no assigned objective. Within ten minutes they have done something unexpected, discovered somewhere interesting and formed an idea for what to try next. A punch through a wall might reveal a shortcut to another street. A missed rooftop jump might turn into a last-second catch and a new way down. A drive through a storefront might end with the player leaving the car behind and using a power to carry on. All three can happen on the same block. Leave the choice to the player.

**Ordinary free roam.** The first 30–60 seconds on **Clay St** (`?start=clay`, wet blue hour downhill toward the Pyramid, red Toro Furia at the kerb, normal traffic) must look and feel great. Run, jump, aim, shoot, take a car, crash through café tables and a real voxel storefront, get out and carry on. A glancing hit on a structural pier still feels heavy. Ordinary walking, jumping and driving stay useful alongside powers.

**Make a route.** A wall between you and your destination is a choice. Fire through a door, sprint through the opening, follow a hallway you have never seen and break into a café where people are eating. Head out the front door and take the car outside. On a steep block the upper floor may lead straight to the next street. The surprise comes from how rooms, people, hills and traffic fit together.

**Take the high route.** Parkour is a reason to explore the city in its own right. Look up from the pavement, pick a line across the bay windows and roof ridges and see how far you can get. A newcomer can reach the first roof without powers. A practiced runner can cross a neighborhood without touching the street. The moment to look for is a player reaching their destination, turning around and trying a different way back.

**Two immediate playtests.** Sprint through a real storefront and come straight back out (`#2965`). In parallel, make the first live strike playable on an ordinary street in an opt-in build (`#2969`). Equip the strike. Tap to chip a wall, release a charged punch or sprint into a shoulder strike. Carry speed through two light partitions and feel the stop at a column. Compare the same intact storefront with the power off. Keep ordinary melee immediate. Give the owner the build, starting location and controls as soon as the strike is playable.

**First linked route.** In about 30 seconds, sprint up to a building, punch through the façade, cross a furnished apartment, charge a jump through two ceilings, catch an outside ledge, smash inward through a window, leap back out, crater the street on landing and drive away. Watch one continuous take from the player's camera. Repeat on unfamiliar buildings and slopes, miss a jump and recover, change the route and let a friend follow. The test describes what a player can do freely. There are no scripted holes or required checkpoints.

- **Nothing staged.** Use normal controls, camera, and city traffic. The intro mission is off by default on first visit (`OPENING_ON_FIRST_VISIT = false`) and stays playable from Settings. No unasked DoorSmash offers until the player signs up in the app. Returning players keep their place and car.
- **Desktop target on Clay St.** Aim for **165 fps** on the owner's desktop (`RTX 4090`, `3384×1289`, Ultra). The first target is a steady **82 fps**. Any visible trade-off such as lower internal resolution or upscaling requires owner frame sign-off first.

### A permanent rooftop playtest (`#3093`)

Keep **Castro Street to Duboce Avenue** alongside the Clay Street run (`#3038`). Climb the projecting bay windows, move around a corner, pull over the cornice and run past the rooftop machinery. Vault a parapet, cross a pitched roof and jump for the opposite eave. Come up short, catch it, swing a leg over and run on. Choose a way down. The architecture supplies the footholds and choices. No authored grips, checkpoints or prescribed path.

Keep a repeatable start and input trace for the crossing, a save near the limit of reach and a genuine miss. Watch an uninterrupted run at game speed from the player's camera before reading measurements. Can a fresh viewer tell where the player is headed, what carries their weight and when they can steer again? Compare the same approach across builds, then take an alternate route and try an unfamiliar block. Count a second run chosen for fun separately from retries made because the player got stuck.

### How work advances

Test free exploration alongside the Clay Street run (`#3038`). Give a newcomer ordinary controls and watch what they choose after the first surprise or setback. Record what drew them onward, where they got stuck and whether they chose to return. Separate retries caused by friction from voluntary repeats. A short or guided attempt leaves the rest of the experience untested.

New features wait for one free session. In it a newcomer links driving, destruction, exploring on foot and powers in one uninterrupted stretch in the city, in any order and by their own choice, and then goes on to something more while free to quit. Until then, obstacles seen in existing play are fixed first and polish waits. The player gets no route, no task and no scripted retries, and what else they discover is kept. Whether a person enjoys it is for people to say, and is not read from an agent's run.

The powered sprint through walls (`#2969`) is the one exception. One held action carries a powered runner through several light walls in a row, plaster included, without stopping, and something strong, such as a structural column, stops them. What the runner breaks stays broken, and the holes can be walked back through. It is proven on a test course first, then in a furnished, lived-in San Francisco building that opens onto the street, in an opt-in solo session. Nothing is scripted or cut in advance. Once one held sprint reliably carries a player through the furnished café and out onto Valencia Street in live play, with speed, steering and a way back they can walk, how that passage feels comes before anything is added to it: weight at each contact and in the next stride, debris that clears and shows the path they broke, and rooms with people in them who react to what actually happened. The player stays in control and picks the next move.

Clay Street becomes a regression test once a player can reliably fire once, sprint in and back out through the same opening in wet and dry traffic, keep momentum and stay visible and in control. Keep the speed and frame-time checks. Defer remaining polish that leaves those outcomes intact and prioritize combinations that make players want another ten minutes.

Play the smallest useful change on a real block. If it fails, keep the comparison and name the condition for trying again. Advance another playable goal while that dependency is blocked. Distinguish offline evidence, local play, merged code, deployment and owner review. Test ordinary and powered play as the city changes.

Preserve the measured city, Perf Lab baseline and comparison runs (`#2883`, `#2855`). Define independent acceptance criteria, keep shader checks and CI active, and give timed runs exclusive use of the machine. Perf Lab A/B captures already use `engine/heavy.ts gpu --alone`. Keep two CPU slots on `knz-omarchy`. Check gameplay and motion offline between runs and verify the result in the city.

### How each mechanic improves the next one

1. Build the smallest playable move. Watch it in the city at normal speed beside a good reference before reading scores. Mark the first moment it looks or feels wrong, even when every check passes.
2. Replay the same inputs, build and starting state. Inspect full-size frames, slow motion and a second angle. Trace the fault from the source take through the final skin, contact, world change, sound, camera and return of control. Distinguish a measured cause from a guess.
3. When the tools miss a visible defect, improve the diagnostic. Keep the failing example, a clean control and a check against an independent bound where measurable. For a judgment of weight, timing or surprise, save the comparison and the review criterion.
4. Fix the earliest responsible stage and compare the two builds in sync. Try another body, building or approach. Record the rerun command, time to verdict and the lesson in the relevant workflow. A green suite still needs a convincing playthrough.

Gameplay Lab shares scenario IDs and timing across report replay, Motion Lab and [Perf Lab](../guide/perf-lab.md). A saved comparison works offline (`#2960`–`#2962`). The live view connects impact, sound and camera to the first visible break (`#2963`), then shows which solid blocked the player, when the opening became passable and how much speed survived (`#2964`). Keep private recordings local.

---

## Pillar 1 — Performance, Streaming & Engine (`area:perf`)

- **Sole renderer (`#1759`).** Use the unified `4³` Sparse Brick Volume (SBV) renderer with off-main-thread Rust authority and one tier-invariant physics policy. Fail loudly if `pagedCore` is missing. Full architecture and `min`–`ultra` matrix live in [`guide/engine-architecture.md`](../guide/engine-architecture.md). Phase 6 GI stays opt-in behind `?gi_phase6=1` with no VRAM or compile cost on the default path.
- **True GPU cuts (`#2646`):** Never close shader work with TypeScript-only file splits that re-concatenate into one uber-shader. Enforce honest pass attribution (`marchSpan` for combined spans, `null` for unmeasured passes) and keep GPU perf changes only when they hit `>= 0.4 ms` verified savings on RTX 4090 Ultra.
- **Hardware targets & sole dev host:** Player targets are Apple Silicon MacBook, ROG Ally, and flagship iPhone (**sustained locked 60 fps** p50 and p95; **30 fps floor** on Minimal settings on integrated iGPU). `knz-omarchy` (RTX 4090 + Intel UHD 770 iGPU, 31 GiB RAM) is the sole dev and verification host; physical MacBook, Ally, and iPhone checks are owner-device-only.
- **Crisp resolution first (`#1598`):** Never use blurry `0.5x` dynamic resolution as a crutch. Strictly honor Dynamic Resolution OFF; when ON, shed optional passes first and clamp the floor high (`>= 0.78–0.80x` desktop; sharp ~2x Retina + RCAS on 3x DPR phones).
- **Phone memory decoupled from GPU tier (`#1573`, `#1613`):** Keep the `< 1.3 GB` peak / `2048 MiB` iOS WebKit jetsam ceiling (`96–112 MiB` phone pool) independent of GPU shading tier so flagship phones select the highest tier they hold smoothly at 60 fps.
- **Zero stutter & zero late compiles (`#1610`, `#1611`):** Route all pipelines through the central registry (CI bans raw `create*Pipeline*`), prewarm shaders before loader dismiss, allow zero mid-play compiles, and pass `node engine/test/play-gate.mjs` plus 1–2 minute gameplay-slice playtests (`0` stalls `> 150 ms` min, `> 50 ms` med/high, `> 25 ms` ultra).
- **Honest loading (`#1799`, `#1808`, `#2330`):** Postcards-only loading screen (`npm --prefix engine run postcards`); no loading minigame. A compact hardware progress strip off the postcard art shows measured `%` (`100%` reserved for handoff), a live elapsed clock that ticks through stalls, updating ETA, current task, and Reload only on failure. Hold handoff until 2–3 blocks (`~250–300 m`) of geometry, collision, LOD2 fleet, shaders, HUD, and audio are ready (zero `> 50 ms` frames in the first 10 s).
- **High-speed traversal & bandwidth (`#1616`–`#1623`):** At 60–180 mph through unscripted alleys and 180° turns: zero LOD collapse or horizon snapping, `p99 <= 16.6 ms` desktop / `33.3 ms` phone, `<= 25 ms` max hitch, `wholeAhead(L0) >= 40 m`, complete 20/40 cm architecture for 100–150 m in all directions, visual-before-collision lockstep, and smooth LOD cross-fades. A 6 km cold cross-city drive stays `<= 45 MB` / `<= 75` requests on phone (`<= 65 MB` / `<= 110` on desktop; `0` warm requests), with near-field `bay` L0/L1 fetches always outranking `far/*`. Key OPFS caches by content `sha256` across releases and offer optional per-Place offline pre-download.

---

## Pillar 2 — Cars & Streets (`area:cars`)

- **Fleet & lighting bar:** Every vehicle must be instantly recognizable and consistent across the fleet and across itself (shape, paint, glass, cabin, wheels, lighting) whether parked, in traffic, or driven, on desktop and phone. Lighting does the heavy lifting: OEM clearcoat + IBL reflections (attenuated by local voxel sky/horizon cover in alleys and tower canyons) and animated headlights/taillights/LEDs visibly lighting car paint, asphalt, nearby vehicles, and smoke. Parked and traffic street cars wear subtle deterministic baseline road grime (`0.12–0.30`); the player's own cars start clean and accumulate road dirt only from driving (commandeered street cars retain their street baseline with no pop on entry or exit).
- **Driving & collision feel (`#1406`, `#1816`, `#2017`, `#1924`):** Physically grounded arcade driving on the 120 Hz solver: responsive, planted ordinary turns, real weight transfer over hills and braking, deliberate handbrake/throttle slides caught by unwinding steering, distinct feel per car (explosive Toro Furia 6.0, planted AWD Hoshi WRT, heavy throttle-slide Valor Duelist, immediate Marconi 3, stable Caliber Hawk), and readable, rewarding collisions (glancing blows remain drivable; heavy hits carry weight). Judged by live driving, never headless checks alone.
- **Zero voxel cars & unified PBR/destruction (`#1141`, `#1612`, `#2161`, `#2239`).** Every vehicle renders as a 5-tier sculpted `VLOD1` polygon mesh (`L0`–`L4`, preloaded LOD2/L3 so cars never fall back to voxels) over a ~26 KiB 10 cm coarse voxel core (`Body.cells`) for systemic carving, fire, and rubble. One vehicle-agnostic pipeline handles OEM paint, tinted/refracting glass, fitted cabins with independently swinging doors, decoupled Blender-sculpted reusable wheels/brakes (`WHL1`), unique authentic California rear plates (`#2326`), and full physical destruction (panel crumple, scratches to bare steel, shattering glass, broken lamps, breakaway parts, shootable/deflatable tires `#2168`, exposed mechanical under-structure, intact cabin survival envelope).
- **Direct 3-artist Blender sculpt workflow (`#2153`, `#2234`):** Model directly in Blender from cleared manufacturer dimensions and private reference packs (stored in Google Drive, never in git) using static templated prompts (`engine/factory/sculpt/`), zero paid 3D mesh APIs, and strict **in-game naming only** (never put real car brand/model names in code, filenames, issues, or metadata; ask the owner for reference photos before building a new vehicle).
- **Sculpted car sign-off (`#1081`):** Prepare all five LODs (`L0`–`L4`) before sign-off and review in-game from cabin out to distant traffic in daylight and rainy night, checking starter-bay reflections, clear glass, clean panel edges, lamp/emblem alignment, exhaust-matched boost flames, cold approach, and cold Ultra startup.
- **Core fleet (17 / 17, `#2239`).**
  - *Intro & 3 starters:* `toro_furia_60` (mid-engine wedge showcase), `hoshi_wrt` (blue AWD rally sedan), `valor_duelist` (yellow muscle coupe with black stripes), `saloon` (red Marconi 3 electric sedan).
  - *Road, service & police:* `polygon`, `pious`, `caliber_hawk` (civilian), `caliber_hawk_patrol` (marked police only — livery, light bar, strobes; unmarked never stands in), `jager_t_pose` (white electric robotaxi operated by PayMo, fleet ID `paymo`), `suv`, `scooter` (unified pipeline; no bespoke delivery-only vehicles), `steiner`.
  - *Transit (stays in service when summoned via Valet):* `cable-car`, `bus`, `trolley`, `streetcar`.
  - *Additional vehicles.* `adler`, `rove`, `kart`, `toro_furia_classic`.
- **Streets, sidewalks & physical props (`#1418`, `#1420`, `#1430`, `#1450`, `#2418`):** Continuous city-wide pavement over destructible voxels generated algorithmically from city survey data (coherent streets beat noisy raw data; no block-by-block hacks), progressive grip across dry/damp/pooled/paint/rails, authentic SF markings and asphalt wear, sidewalks graded along the street from curb to frontage with fitted concrete slabs, continuous returns and flush crossing landings at pedestrian eye height, clear doorways and steep hillside park routes, breakable SF poles/lamps/signs (downed electrical posts spark and light the street), and soft foliage (`#1447` — wade, drive, and tear through hedges and crowns; trunks stay solid).

---

## Pillar 3 — Plaster & Chrome Art Direction & Truthful SF (`area:art`)

- **Plaster & Chrome 5-tier contract (`#2648`):** One realistic-stylized material, geometry, and colour contract across the whole world:
  1. *Voxel city:* honest 10 cm chamfered blocks with matte, chalky, textureless surfaces (no photo-scanned PBR textures on voxels) and quiet real SF tones (`C <= 0.055` typical, `0.07` normal ceiling; photographed accents/murals up to `0.15`).
  2. *Vehicles:* smooth sculpted shells with deep OEM clearcoat — the sole owners of sharp daytime mirror highlights outside glass and water.
  3. *Characters:* clean planar matte-satin 3D (never voxelized).
  4. *Vegetation:* realistic PBR urban street trees, palms, and hedges matching the PBR lighting of the cars (never cube crowns or faceted blobs) — location-accurate real SF species (fan and feather palms, London plane, ficus, eucalyptus, Monterey cypress), tapered curved recursively branched trunks with rough normal-mapped bark, dense alpha-clipped botanical leaf cards with spherical vertex normals, subtle per-instance green hue variation, warm backlit translucency, wind sway, wind-synced dappled leaf shadows on sidewalks, and recessed concrete tree wells with dirt, scattered leaves, and dark root AO.
  5. *Fittings & murals:* true-thickness instanced awnings, signs, ironwork, and wall-integrated murals.
- **Time-of-day, weather & neighbourhood invariance (hard rule):** Plaster & Chrome is a material, geometry, and colour contract — never a weather or time-of-day preset. It must look cohesive and intentional across every hour (noon, golden hour, dusk, night), every weather state (clear sun, overcast, coastal fog, rain), and every SF neighbourhood (Noe/Sunset stucco, Nob Hill brick, vibrant Mission murals, Chinatown signs) with no "weak mode."
- **Three cohesion rules:** (1) *One sun, one sky, one rain, one wind* across all 5 tiers — shared Lagarde porosity wetness across road, paving, kerbs, walls, awnings, and foliage; (2) *gloss belongs to cars, glass, water, and enamel* — walls earn craft from form, chamfers, subtle unit variation, specular AA, and honest lighting contrast (no artificial AO floors, real shopfront emitters, glass and shopfronts in GI/GTAO); (3) *detail fades by screen size, not by tier*.
- **Colour & cladding truth:** Never artificially boost pale wall chroma (`paint.rs`) or apply asymmetric daytime greying; never infer wall cladding from paint hue; keep unknown walls neutral-heavy; preserve vibrant real SF hues and murals strictly where photographed.
- **Voxel vs. mesh boundary (`#2647`):** Architecture, walk-in interiors, terrain, and load-bearing/enclosing/diggable mass stay 10 cm voxels. People, cars, realistic PBR urban street trees, palms, and hedges (branched bark trunks, botanical leaf cards, tree wells, and wind-synced dappled leaf shadows), cloth awnings, shop signs/lettering, railings, and fire escapes render as clean instanced/analytic meshes backed by core cells and physics.
- **Truthful San Francisco — Option A & 3-tier building hierarchy (`#2580`, `#1443`, `#2318`):**
  - Never ship fictional storefronts or invented landmark corners. Verify ordinary building changes side-by-side against calibrated street photos at the same camera (`house_render_judge.ts`) and on untouched holdout blocks.
  - *Tier 1 — Bespoke `LND1` landmarks (`engine/sf/landmark-baker/`):* civic and architectural icons (City Hall, bridges, museums, major towers, churches, libraries — never procedural, never overlaid with generated shops).
  - *Tier 2 — Real-photo & mural overrides:* photographed high-character fronts and architectural murals (architecture, not ads).
  - *Tier 3 — Everyday SF fabric (~180K buildings):* 6-axis compositional Rust grammar + local VLM (zero API spend) + DataSF/lidar priors, starting at Clay & Powell.
  - *One building system, no old buildings:* one generator makes every ordinary building in the city, from a cottage to the tallest tower. A tower is a building of another size and style, so it can have its own branches inside the generator but never a separate system. Players never see an old generated building. When a lot, height or shape does not fit, the generator is upgraded until it does. Leaving the old building in place is a failed build.
  - *Style first:* a style designs the whole building, from the entrance to the roof. The city scan measures lots, slopes, heights and setbacks. It never draws the shape. Check tall buildings against their own photographic evidence.
  - *Citywide replacement:* reach every building before polishing individual houses. Preserve authored landmarks and photographed fronts.
  - *Interiors on demand:* a building has one stable plan from the entrance to the roof. The engine can generate and draw the parts players need without keeping every storey in memory. A distant view, a return visit and a new player joining the world must agree on the building and its damage.
  - *Exploration (`#2967`).* Furnish the rooms a player can reach from any direction, including cafés, apartments and individual offices. Let a shaft of daylight, a voice through a wall or a view across a stairwell suggest the next route. Check entry through the side and roof as well as the street door.
  - *Whole buildings:* every interior belongs to the building's plan. The same plan places the rooms, floors, stairs, entrances, windows, shopfronts, sides and roof. What players see through a window is what they find inside. Walking through a door or breaking through a wall takes them into that same space. Room sizes are parametric, so houses of one style can have different layouts. A car can break in wherever it could in real life.
  - *Business signs and interiors:* a real business name follows the same rule. Its sign identifies a specific entrance and premises within the building. The layout, fittings and stock match the business. A sign over a painted display or an unrelated room fails this requirement.
  - *Real voxel shopfronts (`#1443`, `#2504`):* recessed doors, breakable glass panes, and destructible tenant stock extending into walk-in interiors (deep enough to crash through; no fake parallax swaps on street-level or enterable shops).
  - *Real advertising faces (`#1867`, `#2450`, `#2475`):* keep real SF billboard and shelter frames with stable IDs and separately stored swappable artwork (private media only; destroying all AI billboards unlocks a golden RPG).
- **Temporal clarity (`#1844`):** Analytical TSR keeps thin wires, lettering, and markings sharp in motion and clears stale history promptly on reveals and lighting shifts.

---

## Pillar 4 — Characters & Animation (`area:chars`)

- **Carry the body's weight (`#3095`).** A planted foot drives the runner up the wall. Fingers catch a lip, shoulders take the load, hips swing in and a knee clears the edge. A light landing leads straight into a stride. A harder one spends momentum in a bend or roll. Read the push, catch and recovery on the dressed character, including a second body and a different approach.
- **Power presets have distinct forms (`#2984`).** Each preset gets a striking, beautifully finished character model. A friend across the street can tell them apart by silhouette alone. Up close, give each form its own tailoring, materials and signature details. Players can keep a favorite appearance with a custom combination of powers.
- **Transform without missing a step.** A swap gives immediate control of the new powers. Each form arrives with a swift, distinctive movement and a crisp sound that lands as the final detail clicks into place. Keep the player's stride, grip, aim and momentum through the change. Watch a sprint, a midair swap and a rapid reversal from both players' cameras. The change should feel satisfying even on the hundredth switch.
- **No voxel characters ever (`#1097`, `#3252`):** Voxelwright renders all player and NPC characters exclusively with rigged skinned models — never legacy blocky voxel figures at any distance, crowd count, loading state, fetch failure, hit state, or ragdoll, and with no voxel internals. Use mesh LODs/culling with seeded height variety and staggered clip phases; while rigs load or recover, unclaimed characters stay hidden rather than falling back to voxel boxes, and resident rosters retry and fall back to shipped rigged packs.
- **Modern open-world bar (`#1423`, `#2498`):** Crossing the city on foot should feel as good as driving. Sculpted planar hair and cloth, readable faces, natural joint posture, distinct statures, swappable modeled bodies/clothes, and full world-light integration (shadows, AO, GI, matte wet skin).
- **Real skeletal clips only (`#1083`, `#1405`, `#1812`):** Never hand-code full-body procedural poses or quaternion animations in TypeScript (`character-anim.ts` is strictly limited to micro-layering: slope pitch, look-at, phase stagger, slight recoil, and bounded contact fitting). Source takes via optical mocap, local generators (HY-Motion / Kimodo), or hand-authored Blender rigs; validate with Just Add Z `motion_check` and Motion Lab (`#1811`); and retarget across the cast via `character-borrow.ts`.
- **Grounded street & vehicle motion (`#1405`):** Weight-carrying walks, runs, sprints, pivots, stops, jumps, and uneven-ground foot/knee tracking ("empty street test"); believable car entry/exit and occupied-car pulls with bounded contact fitting (replace the take rather than stretching limbs); physical high-speed bailouts with deliberate push-off, momentum slide/tumble, and quick recovery (the jump alone never kills).

---

## Pillar 5 — On-Foot Combat (`area:combat`)

- **A usable breach (`#2965`).** A well-placed rocket opens an ordinary wall in time to run through without releasing forward or jumping over the sill. Material, thickness and angle matter. Heavy supports visibly yield to repeated hits. Thin frames lose support with the wall. Preserve the difference between a window sash and a load-bearing beam.
- **Readable destruction (`#2966`).** Chips, dust, sparks and larger fragments match the struck material and room lighting. Debris settles on the right floor and falls through new holes. Small fragments clear the route. A player can see where to go and trust the collision there.
- **Core feel:** Competent, responsive cover, aiming, and immediate visual/audio/physical hit feedback on NPCs, cars, and destructible voxel cover.
- **Third-person aim (`#1421`, `#1427`):** Natural sidearm/longarm carry with free orbit and white center dot; firing raises the weapon and shows the crosshair; hold RMB/L2 for two adjustable shoulder zoom levels; dedicated sniper scope with adjustable magnification and optical edge treatment.
- **Arsenal (`#1084`, `#2407`):** Real 3D `.glb` weapon models (no placeholders). Page 1 of the 8-bay radial wheel holds the finished arsenal (1 weapon per bay, 1 tap/flick): Fists, 6.7 Pistol, Deagle .50, Mac-10, AK47, AWP, Rocket, Laser. Experimental tools (Lightsaber, Cleave, Fireball, charges, Torch, Wand) live on page 2 behind Experimental settings.

---

## Pillar 6 — Sound (`area:sound`)

- **Recorded world audio (`#648`, `#1206`).** Ship suitable Sonniss and Nox recordings for city/crowd/park/pier ambience, passing vehicles, impacts, glass, gravel skids, weather, and vehicle foley (surface-matched footsteps and activity-driven beds). Synthesized stand-ins do not satisfy the audio audit outside explicit unrecorded gaps (asphalt squeal, turbo/EV alerts, specialized chimes, underwater, modern gunshots/shells, per-material breaks).
- **Hygiene:** Master/SFX/Music sliders + quick mute, clean tab-blur mute, zero clipping or stuck loops, and reliable iOS Safari and desktop audio unlock.

---

## Pillar 7 — Controls, HUD & Hardware UI (`area:ux`)

- **Compatible powers work together (`#2959`).** A player with super speed and super strength can sprint straight into a powerful punch. Loadouts save favorite combinations. A shortcut slot decides what a button does, never which unrelated abilities the player loses. If two actions compete for the same input, try remapping or switching just that action. Reserve separate classes for kits that playtesting shows cannot be controlled comfortably together.
- **Swap in motion (`#2983`).** Tap a remappable hotkey to switch back to the last loadout. Hold it to flick to another favorite in a selector with stable positions. A player can launch in one setup, swap in midair and land ready to use another. Momentum carries through and a held action keeps its original meaning until release. Sandbox players can chain swaps freely, with no cooldown, cost or requirement to land first. Balance rules belong to future competitive modes.
- **Ergonomic open-world controls & input parity:** Intuitive third-person driving and on-foot controls with accurate glyphs across **keyboard + mouse**, **gamepad**, and **touch (iPhone)**, clean pointer-lock recovery, zero browser/pinch zoom during play, and reliable flipped-car and stuck/Unstuck prompts.
- **Hardware UI craft:** Governed by [`DESIGN.md`](../DESIGN.md) — machined smoked-glass housings, 7 `Finish & Fittings` themes, Golden Gate Vermilion `#FF4F24` sole action accent (mint-teal for GPS/N₂O), `<= 0.6 ms` WebGPU hardware pass at 1080p on `med`+ with pure-CSS fallback on `min` or reduced transparency; BayOS Phone and full-screen World Map stay frosted-obsidian software.
- **Minimal contextual HUD:** Desktop HUD scales with screen height (TV-readable; optional 16:9 ultrawide bounds). Peaceful on-foot shows only the `2:1` minimap; health appears only within 10 s of damage or `< 50%`; wanted stars only while wanted; weapon pod only while armed. Driving shows the minimap and bottom-right N₂O-crowned tachometer (`mph` default; km/h and hide toggle in Settings). The 8-bay radial wheel slows single-player time to `0.15×`; the Quick Radio deck drops in without pausing; Settings switches finishes in-place and gates incomplete modes behind **Experimental settings**.

---

## Pillar 8 — NPC & Police AI (`area:ai`)

- **Witnesses (`#2971`).** A diner looks up at a thump overhead, then scrambles away when the ceiling breaks. Perception, distance and danger shape the response. Bystanders, traffic and pursuers adapt to changed paths and resume ordinary life once it is safe.
- Reasonable pedestrian, traffic, and police reactions to driving, collisions, combat, pursuits, sight-line breaks, and escape, with zero severe gridlock or zombie states. Use plain words (`cops`, `police`, `units`, `cruisers`) — `"Hawk"` is strictly the car model name.

---

## Pillar 9 — Optional Intro Mission (`area:intro`)

Disabled on first visit (players start in free roam) and playable anytime from Settings (**"Play the intro"**) without overwriting saved progress, cars, or money.

- **Three acts (`#1086`, `#1456`, `#1972`):** Act 0 opens westbound on the Bay Bridge at dawn in a pearl-orange Toro Furia 6.0 chased by marked Caliber Hawk cruisers (escalating bridge beats, downtown destruction shortcuts, beat-level retries, voiced and scored) into Mack's Bay 2; Act 1 uncovers the Blueprint Core, sets a local Citizen ID alias/character, and awards one ready starter (`hoshi_wrt`, `valor_duelist`, or `saloon`); Act 2 drives into North Beach, installs the working Valet app via Mack's BayOS message, and hands off to free roam. Verified by real cold-start play with normal traffic.

---

## Pillar 10 — Free-Roam Loops, Traversal & Recovery (`area:loop`)

- **Connected parkour (`#3093`).** Direction, speed and the timing of jump and crouch carry the player from a sprint to a vault, wall push, lateral transfer, ledge catch and running landing. Use the same small set of actions on keyboard, controller and touch. Leave room to change course, hang, drop deliberately or save a short jump. A deliberate release stays released. A parachute opens on purpose. Carry speed where the line is clear and let the player feel what a brake, climb or impact costs (`#3094`).
- **See the next move (`#3096`).** Show the landing before takeoff, follow the catch past the near roof and keep the player oriented during a fall. A wall can block the view. Recover the view of the body and the way out as soon as space opens up.
- **Change the line (`#3097`).** Strength lets you dig a foothold into a wall. Speed carries you along it. A super jump clears the alley and a grapple can save a miss. Punch through a window halfway up, land through a roof or knock a pole across a gap for a friend. In a chase the runner can break a hold behind them. The next player can catch what remains, find another route or fall. Both players see the same damage.
- **Vertical traversal.** The same impact rules apply to a person, a projectile and a moving car. Preserve momentum where the opening is clear. Let a player recover from a resisted strike or a missed landing without getting stuck inside the building.
  - *Climb and enter (`#2968`).* Catch a ledge, climb past a window and choose to break inward onto that floor. Keep the landing visible and the player in control.
  - *Punch and shoulder charge (`#2969`).* Tap to leave a small crater. Charge a punch or sprint into a shoulder strike to break through a partition. The body, sound, camera and wall respond at contact.
  - *Jump and land (`#2970`).* Hold longer to launch higher. Each ceiling costs momentum. A powerful landing can break through another floor or leave a real crater in asphalt. Ordinary steps and hops leave the street intact.
- **Active loops:** Police chases and shootouts; Garage respray and customization; opt-in DoorSmash deliveries (unified scooter in Valet, upgrades, shared money, North Beach pizza run with reusable breakable shortcuts and ghosts); unjobbed street dares, stunts, and personal records; destructible AI billboards (`#2450`); findable Blender-modeled Jetpack on the Golden Gate's north tower (`#2451`, keeping free camera for Studio/filming); and Auto Stores (reusing Car Podium with preset palm lighting, buy with in-game money plus free **Test Drive**; **Buy button hover note:** *"More ways to earn money coming soon — feel free to drive it off the lot, this one's on us."*).
- **Recovery (`games/voxels-world/test/sf-recovery.mjs`):** Death → **Wasted**, clear stars, nearest hospital; Bay fall → quick shore fade-to-black; flipped car → flip prompt; stuck → auto prompt + Pause **Unstuck**; busted → nearest PD. Every recovery arrives facing `>= 8 m` of clear street (away from water).
- **Production hygiene.** Hide unfinished prototypes and modes (including Street Races), dev banners and test boards in public builds.

---

## Pillar 11 — Public Access, Multiplayer & Deploy (`area:public`)

- **Shared shortcuts (`#2972`).** Another player can see the impact, follow the trail and use the same openings until the city repairs them. The server resolves damage once, including on reconnect. Respect protected builds and passive play. Repairs must leave occupants and vehicles safe.
- **Playing with friends (`#2386`, `#2447`, `#2473`):** Server list and 3-word join links (`voxels.world/<phrase>`) for the project's own invite-gated server, while solo visits work with no server up. Everything fun alone works together: shared sky, cars, passengers with opening doors, unprotected blasts, Valet, chosen bodies, map/minimap, PvP always on unless in ghosted passive mode (zero kill counters), and a self-mending damage timer.
- **Compatibility & branding:** Friendly WebGPU fallback card for unsupported browsers and in-app social webviews; graceful device-loss, background/resume, and private-browsing handling; voxel-globe mark/favicon, Vox Zakon `voxels.world` wordmark, `/og.png`, visible `CREDITS.md` and `DATA-LICENSES.md`, and the `F8` bug report console.
- **Same-origin routing (`#1354`):** `https://voxels.world/` (game) and `/studio/*` (`/studio`, `/studio/podium`, `/studio/audio`, `/studio/finish`, `/studio/ui-kit`) with zero-reload `pushState` transitions and clean GPU/RAM teardown; staging mirrors at `dev.voxels.world`; old domains `301`-redirect while preserving Worker `/mcp`, `/api/*`, `/auth/*`, and `/audio/*`.
- **Viral cost protection & deploy split:** $0-revenue hobby project — maximize CDN edge caching and minimize uncached Worker/R2/D1 calls. Auto-deploy `main` to `dev.voxels.world`; production `voxels.world` deploy and release notes run via manual `workflow_dispatch`.

---

## Powers, vehicles and shared adventures (`#3057`)

- **Choose your powers.** Build on quick swaps and transformations (`#2983`, `#2984`). Use one power or combine compatible powers without class restrictions. Keep a favorite form or transform in a flash halfway through a jump. Tune and save each power independently. Double your jump height and still choose between a gentle landing and a deliberate slam (`#3058`).
- **Race up a tower.** Outrun cars, sprint up the side of a building and skim across the water, leaving a wake (`#3059`). Leap over a skyscraper or punch through a whole building (`#3060`). Change the direction of gravity for yourself or a small area so you can walk up a wall and stop on the ceiling (`#3064`).
- **Put the city to work.** Lift and throw a car, shield yourself with its door or carve a slab out of the road for a ramp (`#3061`). Swing around a corner on a cable. A column holds where a thin ledge tears away. Use the same cable to winch a car out of trouble (`#3062`). Absorb a fall or collision and spend the force on a punch, a launch or a boost for your car (`#3063`).
- **Rebuild on the move.** Use telekinesis to pull falling masonry away from a friend and freeze it in midair (`#3065`). Point at the damage and watch thousands of pieces fly back into place. Rebuild a staircase under your feet, mend a bridge or put a moving wreck back together without undoing anyone's newer edits (`#3066`).
- **Multiplayer & heists.** Player-hosted public server listings, open stranger servers (moderation/griefing), Cops & Robbers gold-car heist (`#2463`), Marconi Van Ness CEO heist (Xelon Muxx) and AI-company HQ heists, city director.
  - *Follow the trail.* A friend arriving late can piece together what happened on the block from the holes through the floors, the diners ducking for cover and the crater in the street (`#2971`, `#2972`). Visible repair crews gradually mend the damage once people and vehicles are clear (`#2473`).
- **Rocket jumps and wall driving (`#2981`, `#2979`).** Launch over traffic, aim the car in midair, roll the tires toward a façade and use the boosters to press them into contact. Carry speed along the wall, climb onto the roof or jump across the alley to catch the opposite wall. A nose-first hit is still a crash.
- **Tire marks.** A friend on the street can see where each wheel touched down. Rolling leaves faint tread in dust or water. Braking, wheelspin and sliding lay down darker rubber that follows the turn. Blow out the wall and the tracks end at the gap as the car carries its momentum into open air.
- **More ways through the city.** Mounted rockets and reinforced rams open car-sized paths. Spikes, mines and rolling bombs add pursuit options (`#2973`, `#1142`). A drill car can steer up or down while cutting through solid ground and buildings, then burst back into open air (`#2544`). Directional charges, cutting tools, throwable debris and reactive props give players finer control over an opening (`#2974`).
- **Larger modes and equipment.** Underground resource digging beyond landing craters (`#2540`), roadwork crews and stealable wrecking ball (`#2541`), surface/underwater swimming and motor boats (`#2372`, `#2542`), flyable helicopters (`#2543`), voxel-power racing (`#2544`), tactical voxel warfare (`#2545`), Street Races and systemic car field-engineering (`#1142`).
  - *Make a game with friends.* Set your own rules for a rooftop race. Touch the street and you're out (`#3067`). Turn the whole block into a battle and chase a friend through the hole they just punched in a tower (`#3068`).
  - *Ask your companion (`#2366`, `#3069`).* “Give us a race to the tallest roof on this block.” Your companion picks the finish, explains the rules and gets everyone playing. Change the adventure as you talk. “Let us use cars this time.”

## Engineering and creative tools

- **Shaders, lighting & R&D:** Track C shader and GPU compute roadmap (`#1569`, [`guide/visual-shaders-compute.md`](../guide/visual-shaders-compute.md)), `.vxshader` create-by-talking authoring (`#1525`), Phase 6 GI, decorative set pieces (`W-05`, `NR-05`, Chinatown lanterns), articulated car sub-parts (pop-up headlights, active spoilers, opening hoods), Studio "Ad & Marketing Dept." billboard manager, and Neural Voxel R&D (paired render→photo training from the private archive).
- **Platform & Places:** Baking non-SF Places (`#1507` — 3-layer engine/kits/games architecture and CI canaries stay active per [`guide/project.md`](../guide/project.md)) and the native desktop frontier engine (`#1759`, [`guide/engine-architecture.md`](../guide/engine-architecture.md#future-expansion-path-native-desktop-frontier-application-out-of-scope)).
