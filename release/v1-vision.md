# Voxelwright — Public Release 1 Vision & Requirements

Canonical product spec and launch bar for **Public Release 1** (single-player San Francisco baseline at `voxels.world`).

- **Git owns WHAT & HOW WE PROVE IT:** this document (`release/v1-vision.md`) holds every product requirement, design decision, and cutline; [`release/rubric.json`](rubric.json) binds each pillar to automated gates, watched paths, and commit-stamped sign-offs.
- **GitHub owns WORK IN FLIGHT:** Milestone [**Public Release 1**](https://github.com/voxelwright/voxelwright/milestone/14) (`#14`) tracks all launch-blocking issues using `v1:*` pillar labels.
- **Live scorecard & next unblocked queue:** run `node scripts/release-status.mjs` (or `--html` / `--snapshot`) for the full scorecard, and `node scripts/release-status.mjs --next` (optional `--label v1:<pillar>` and/or `--lane <gpu|headless>`) to list unclaimed, unblocked `Public Release 1` tasks (`-is:blocked -linked:pr -label:in-progress -label:needs-owner`). Hardware lanes and multi-machine dispatch slot caps live in [`release/lanes.json`](lanes.json). Use GitHub's native `blocked_by` relationships for hard dependencies, label claimed tickets `in-progress`, and label tickets waiting on owner input/reference photos `needs-owner`.

> **Goal:** Consistency and an enjoyable baseline experience across the whole vertical slice. The game does not need to be feature-complete for Launch 1, but every visible system must feel intentional, cohesive, and free of glaring rough edges or soft-locks.

---

## Pillar 1 — Performance & Loading (`v1:perf`)

- **Target hardware:** MacBook (Apple Silicon), ROG Ally, iPhone, and integrated iGPU desktop (e.g. Intel UHD 770).
- **Framerate & smoothness:**
  - Playable without major bugs, crashes, or severe performance issues.
  - Stable framerate on MacBook, ROG Ally, and iPhone; **stable 30 fps floor on Minimal settings on integrated iGPU**, even if visual features are toned back significantly.
  - **Zero gameplay stutter:** must pass `node engine/test/play-gate.mjs` on target hardware/profiles with settings a player actually gets.
- **Cold & warm loading:**
  - Loading (cold and warm) is stable and preloads all required world chunks, cars, people, and shaders **before** dismissing the loader.
  - The camera hands off to third-person on the player's character **only when the game is fully ready** — zero post-landing stutter or hitches allowed (e.g. zero >50 ms frames in the first 10 s after handoff).
  - Cold-load download weight and throttled-network arrival remain reasonable with an honest progress indicator.

---

## Pillar 2 — Cars (`v1:cars`)

Owner bar (verbatim):
> "As long as cars are instantly recognizable, owners of the cars can really feel them, the quality is consistent across the board (across car fleet, and across one car's qualities — e.g. good shape, poor material look, or good looking paint, and simplistic wheels) — we are good. Cars should not contrast with themselves and each other. The shape, consistency, material work and most importantly — the lighting — will do the work, even if we have less triangles given our constraints (but given that we have our bespoke engine that we shape into anything we need we have fewer constraints than many). Lighting is the most important — how it plays with the paint and coat, how taillights illuminate (both the animation and how it plays with its own car paint, asphalt, other cars and environment like smoke, same for front lights and other LEDs)."

- **Road feel (#1406, December 11):** Running and driving should follow continuous pavement, including on steep streets. Preserve destructible voxel structure underneath and let cuts, craters and real curbs interrupt the surface. Give each tire progressive traction across dry, damp and pooled water, paint and rails, with small distinct bumps at visible lane separators. Aim for responsive simcade handling.
- **Street character and destruction (#1418, December 11)** Give streets their local markings, including transit lanes, bike crossings, legends and stop bars. Let headlights pick out reflective paint and raised markers. Worn wheel paths, patched asphalt, metal covers and drainage should change what drivers and runners see and feel. Keep large craters affordable by cutting the supporting voxel structure at coarse resolution and dropping surface detail wherever support is gone.
- **San Francisco sidewalks (#1430, December 11)** Bring the space between roads and buildings to life across the city. Match the supplied street art and the character of real SF blocks, from hillside homes to busy shop corners. Look along the sidewalk and across it from the car in daylight and wet weather. Use public city data for sidewalk widths across San Francisco. Check the route a person can actually walk separately from the total width. Keep the route to the crossing and the shop door open. At hillside parks, use street photos and measured grades to keep the bank, trees and retaining walls behind a continuous walk around the corner (Hyde and Lombard, December 12).
- **Street lamps, stop signs and poles (#1450, December 12)** Build them beautifully from the real San Francisco ones, and keep them physical: a car breaks into them and they fall down. An electrical post that a car can realistically knock down falls with good-looking sparks that light the world round it.
- **Citywide roads (#1420, December 11)** Aim for the same realism across San Francisco that we reached at Mission and 17th. Derive markings, wear and contact from each street’s layout and condition, so a player can leave the showcase intersection and keep seeing and feeling the character of each block. Hold skewed junctions, divided roads and streetcar crossings to that same standard. Leave turning space clear and keep walking and cycling routes legible (#1428).
- **Soft vegetation (#1447, December 12)** Leaves and plants must not feel as heavy and hard as concrete, wood or metal. People wade through hedges and bushes, cars push through them, and fast cars tear gaps. Falling things drop through crowns, and no one stands on a canopy. Trunks still stop what hits them.
- Every car goes through one Car Factory workflow and meets the same quality bar, whether parked, moving in traffic or driven by the player. For v1, judge interiors through the windows and open doors from the third-person entry camera. Seats, controls, the footwell and the inner door panel must fit that body and stay convincing as the door swings. The steering wheel carries the car brand’s badge. Upholstery material and colour vary between cars and stay with each car through entry and repainting. First-person interiors are outside v1.
- **Fleet & intra-car consistency:** Every launch car uses the unified mesh car pipeline with matching material, wheel, glass, and reflection standards — verified in a side-by-side fleet lineup in both daylight and rainy night.
- **Car architecture (Option A-Lean, `#1141`):** Keep the ~26 KiB **10 cm coarse voxel core** (`Body.cells`) as the authoritative structural substrate for systemic carving, Cleave, 6-connected CCA splitting, fire, and rubble settling, and **delete the 2.5 cm fine voxel layer for mesh cars** completely. Unify HMS1 + HSK1 mesh damage rendering (never swapping damaged cars back to voxel `pieces.ts`), move car dynamic shadows onto LOD2/L3 mesh casters, and split Early-Z intact/crumpled rendering (zero `discard`, zero occupancy fetches) from actively carved/cleaved cars.
- **Bespoke reference-matched reusable wheels (decoupled so new cars & wheels run in parallel):** Upgrade the car pipeline (`#1094`) to generate bespoke wheels directly from each car's reference image and store them as decoupled, reusable wheel assets referenced by wheel ID (ready for future vehicle customization across other cars). Because uncut car bodies already keep open wheel wells + arch metadata, new car body work (`#1080`, `#1081`, `#1087`) proceeds in parallel and simply saves a wheel reference crop, then binds its bespoke wheel ID once `#1094` lands — zero body re-generation. Wheels must be rendered on par with the rest of the car in materials, shading, clearcoat/metallic alloy response, tire rubber, and lighting — never simplistic stand-in wheels that contrast with the body.
- **Lighting priority:** Clearcoat + OEM paint response to sky/envProbe IBL; crisp animated taillights, brake lights, headlights, and LEDs that visibly cast bounce/glow onto car paint, asphalt, nearby cars, and smoke.
- **Naming & IP hygiene (strict):** Never put real-world vehicle brand or model names in GitHub tickets, asset filenames, mesh IDs, or shipped JSON metadata — stick strictly to in-game names (`toro_furia_60`, `toro_furia_classic`, `hoshi_wrt`, `valor_duelist`, `marconi_3`, `caliber_hawk`, etc.) everywhere in the repo. Describe vehicles by silhouette and archetype in specs/tickets, keep real-world reference photos only in private folders/docs, and **always ask the owner for reference photos before building** a new vehicle or wheel.
- **Launch roster requirements:**
  - **Intro showcase car:** **Toro Furia 6.0** (`toro_furia_60`) — early-2000s Italian mid-engine wedge supercar with flush fixed glass-covered headlights and twin round taillights (fitting cleanly into the uncut single-mesh + glass-lens headlight pipeline). The existing pop-up headlight model in code is renamed **Toro Furia Classic** (`toro_furia_classic`) and held for a post-launch release once articulated pop-up headlights ship.
  - **Starter cars (3 SF / Bay Area choices awarded after intro — ask owner for reference photos before building):**
    1. **Hoshi WRT** (`hoshi_wrt`) — new brand *Hoshi*, compact AWD rally sedan with hood scoop, flared fenders, and rear wing (popular in SF). Default color: **Blue**.
    2. **Valor Duelist** (`valor_duelist`) — modern retro-styled 2-door American muscle coupe in **Yellow**, with quad round headlights, hood scoop, two black hood stripes, and black side-skirt stripes (modernized to blend cleanly with the roster).
    3. **Marconi 3** (`marconi_3`) — sleek minimalist electric 4-door SF commuter sedan. Default color: **Red**.
  - **Pre-release rename:** Rename `patrol` / `interceptor` to a pedestrian-friendly name: **Caliber Hawk** (`caliber_hawk`).
  - **Delivery scooter:** Regenerate scooter using the same unified car pipeline; remove other bespoke delivery-only vehicles.

---

## Pillar 3 — Artstyle C Cohesion Floor (`v1:art`)

Reference: **Style C Art Bible** (`voxelwright-style-c-artbook`, Hyper-Color 90s SEGA Arcade × Clean Sculpted Low-Poly Planar 3D) and tracker `#1039`.

- **Launch 1 Bar ("Cohesion Floor" = `#1039` Phase 2 + Tier 1/2/3 alignment + artbook road surfaces):**
  1. **Three-tier material hierarchy holds everywhere the player goes:**
     - Tier 1 (Environment): electric cobalt day sky, rich cobalt-indigo night sky (never crushed flat black), saturated non-muddy 10 cm voxel facades (`2D`), balanced surface values with no blown/iridescent artifacts (`2C`), wet-night reflections (`2B`), and **improved road surface rendering matching the Style C artbook** (clean asphalt texture/value, crisp markings, convincing wet/specular response under day sun and night neon/taillights).
     - Tier 2 (Characters): clean planar matte-satin 3D (zero 2D outlines) lit by the same sun, shadows, AO, GI, and neon as the world.
     - Tier 3 (Hero Vehicles): sole mirror-gloss clearcoat surfaces in the world.
  2. **Cold review bar:** Across all 7 Style C anchor cameras (hill street day, skyline day, pier day, golden hour, coastal fog dawn, Chinatown night, rain night), an unanchored reviewer sees one intentional art style with zero glaring "broken/legacy" eyesores.
  3. **Everyday SF buildings** (owner, December 11, #1407) must match the three supplied street references from the car and on foot. The downhill daylight view sets the standard for painted houses, projecting angled bays, tall inset sash windows, bracketed cornices and stepped entrances. The intersection view sets the scale of corner shops, striped awnings, glazed doors and fire escapes. In the wet night view, warm rooms and shop displays stand out against dark panes and cool walls. Each building must be recognisable as the real one: fix its shape where our data is wrong, and tune its colour within its hue family to fit a vibrant palette (owner, December 12). Judge the same ordinary blocks in daylight and wet night, including the view along the sidewalk. The owner set the acceptance bar at 9/10 or better in independent visual review against the three references. Most restaurants, cafés and stores can be entered on deliveries. Keep their actual doors, windows and approaches clear throughout the exterior work. The owner requires real, varied voxel displays behind shop windows (#1443). Shooting a bottle should break it and leave the rest of the shop in place. The room must match on entry. Upper windows must show the same room a hit exposes.
     - **Mixed streets** (owner, December 12, #1438, #1439). A single roof can cover several shops, a garage and an upstairs apartment with its own stoop. Fit entrances to individual sections of the street wall and the ground at each door. Preserve neighbouring entrances and continuous buildings unless roof measurements support a break. Use construction year, land use and height to distinguish Victorian bays, Edwardian flats, stucco homes with garages, commercial brick or concrete and modern glass or stone. Smooth the wall planes, vary the occupied windows and ground the projections with contact shadows (#1440).
     - **Shop windows** (#1441, #1443). Give each visible shop a shallow 0.8–1.5 m display of breakable voxel goods appropriate to the tenant. On approach or breach, extend that same seeded layout into the walk-in room. The stock and any damage stay in place. From the road on Columbus, the new displays must read more clearly than the painted ones. Use warm interior light and contrast against the back wall to keep the goods visible through the glass by day and on wet nights. Keep the experiment opt-in until a drive past multiple shops demonstrates block-scale streaming within the player budgets, including zero desktop stalls over 150 ms.
     - **Before a city bake** (#1458). Test a mixed-use block and a residential hill with manual photo notes off. After the changes land on main, capture the five anchors and two streets withheld from tuning in daylight and on a wet night, all from the same build. A different model judges the full-size frames without seeing earlier scores. Reviewers list visible defects first. Require improvement on both unseen streets, no lost neighbouring access, no blocking regressions and at least 8.5/10 to review the final format and proceed to the city and distance bakes. Below that checkpoint, diagnose the missed rule on the withheld streets and test again on fresh streets. Final acceptance stays at 9/10.
  4. **San Francisco vegetation** (owner, December 12, #1433). Start with trees. Give existing street trees, palms and lower planting beautiful, locally recognizable shapes. Make the same plants easy to add anywhere in the city. Sidewalk placement is a separate effort.
- **Deferred to Post-Launch (`#1039` Phases 3–4):** Bespoke set pieces (rooftop turntable garage `W-05`, harbor container yard `NR-05`), Chinatown lantern strings, full pixel-art signage pass, racing curbs everywhere.

---

## Pillar 4 — Character Models & Animation (`v1:chars`)

- **No voxel characters ever (hard rule):** Player characters and NPCs — just like cars — must **never** appear as voxels at any distance, crowd count, hit state, or ragdoll. Unlike cars (which keep a 10 cm coarse voxel core underneath their mesh, `#1141`), characters have **no voxel internals either**. Remove the 45 m / >64-NPC voxel fallback (`#1097`) and keep every visible character as a Style C mesh (using mesh LODs / distance culling instead of voxel figures).
- **Character finish and proportions (#1423, December 11)** Match the owner’s daylight pier and rainy night street concepts at a contemporary console level of detail. Keep the sculpted planes in hair and cloth, readable eyes and facial profiles, and distinct skin, fabric and satin highlights through sun, shade and coloured night light. Check the original models against gameplay from the front, side and behind. Shoulders, neck, elbows and wrists must look natural at rest and in motion. The player and crowd need believable scale beside doors and cars, with distinctly different statures across the cast. Check the posed bodies with feet planted and hands on the objects they touch.
- **Look & world integration:** Character models match Style C planar sculpted design (clean facets, matte-satin roughness) and sit convincingly in the world's lighting (real cast/received dynamic sun shadows, AO, GI, and matching materials — `#1065`, `#1066`, `#1078`).
- **Animations & crowd feel** (#1083, #1405). Player and NPC motion should feel as polished and absorbing as a high-end open-world action game. Running, sprinting, turning, strafing, backing up, shooting, getting into cars and stepping out must carry the character's weight through the whole action. The supporting foot should stay planted and the knees should track smoothly through foot lift and landing, including on uneven pavement and curbs. Face the driver’s door nearly square and lead with the left hand so the arm never reaches across the chest. For a low handle, let the reaching shoulder, hips and knees share the movement. Keep the head up and the free arm relaxed. Keep the hand on the moving door and let the hips settle into the seat. The door and its glass must clear both bodies. Taking an occupied car should feel like a struggle between two people. The player braces, grips the driver with both hands and steps back to pull them through the opening. The driver plants a foot, falls and pushes up from the pavement while the player climbs in. In a tight space the driver can stumble clear instead. Keep both people in view and leave the camera under player control. Check every rig for twists, sliding and abrupt changes at gameplay speed. Crowds keep seeded height variety and staggered clip phases (#1097).
- **Real skeletal clips only (hard rule, 2026-12-10):** Never hand-code full-body procedural poses or quaternion animations in TypeScript (`character-anim.ts` procedural layering is strictly limited to micro-adjustments on top of real clips: slope pitch, aim/head look-at, idle timing/phase stagger, slight recoil). Source clips via Mixamo optical mocap (Tier 1, using autonomous browser/desktop only on non-MacBook machines) or Tencent HY-Motion 1.0 on Colab GPU (Tier 2), validate with Just Add Z `motion_check`, and pack once into the `style-c.chr` donor rig so `character-borrow.ts` retargets them across the entire cast.
  - **Vehicle contact fitting (#1405).** The take supplies the reach, step, fall and recovery. After blending, correct only the distance to a moving grip or support and release the correction with the contact. Preserve the captured swing and knee bend. If the take lacks the action or needs stretched limbs to reach, change the take.

---

## Pillar 5 — On-Foot Combat (`v1:combat`)

- **Baseline feel:** Competent and generally enjoyable — no major bugs, not frustrating.
- **Core verbs:** Player can take cover, defend themselves, and use their arsenal reliably.
- **Third-person aim (#1421, #1427, owner 2026-12-11).** Drawing leaves a sidearm low beside the leg with the fingers closed around it, or a longarm in both hands. The player can orbit freely while walking with a white center dot. Firing toward the dot raises the weapon and shows the crosshair for the shot or burst. Hold RMB or L2 for a slightly closer shoulder view. Wheel or D-pad up and down move between two distances with the character and crosshair visible throughout. Only a dedicated scope replaces that view. Its adjustable magnification keeps the center and reticle crisp, softens objects away from the focus plane and adds subtle distortion, color fringing and light falloff near the rim. Release to ease back into carry.
- **Hit feedback:** Shots produce immediate, expected visual/audio/physical feedback when hitting NPCs, cars, and destructible voxel surfaces.
- **3D weapon assets (#1084, owner 2026-12-10):** Replace procedural placeholder weapon meshes with real CC0/CC-BY `.glb` models normalized via `engine/sf/sketchfab-fetch.mjs` into `engine/sf/weapons/` (covering the active 8-weapon roster: 6.7 Pistol, Deagle .50, Mac-10, AK47, AWP, Rocket, Laser, and Lightsaber hilt with HDR plasma blade shader). Grapple and Tennis are removed from the player-facing arsenal for now.

---

## Pillar 6 — Sound (`v1:sound`)

- **Action coverage:** Every player and world action has at least one passable audio effect (driving, boost, collisions, footsteps, combat/weapons, impacts, police sirens, UI/phone/garage interactions).
- **Recorded world sound (#648, #1206):** ship the suitable Sonniss and Nox recordings in the game players get. City day and night, crowd and playground chatter, idling boat engines at the piers, passing vehicles (cars, trams, trains, freight trucks), gravel skids, dog barks, thunder, concrete and steel impacts, broken glass, and vehicle foley (doors, ignition, engine stop, handbrake, electric windows, seat belt, trunk, wipers) use the supplied Sonniss and Nox takes. Footsteps and landings follow their surfaces, and park/playground ambience, pier boats, crowds, water and voices follow activity in the realm. A synthesized stand-in does not satisfy the launch sound audit. Remaining explicit coverage gaps where neither pack has a fit (staying generated or synthesized): tyre squeal on asphalt, turbo whine and electric-car pedestrian alert, specialized vehicle chimes, tennis and other sport effects, underwater ambience, distinct break sounds per material, intelligible dialogue, and modern gunshots and shell drops.
- **Audio hygiene & settings:**
  - Master, SFX, and Music volume sliders + quick mute toggle in settings.
  - Clean mute/pause on tab blur/backgrounding.
  - No audio clipping, distortion, or stuck/runaway looping sounds.
  - Reliable audio autoplay unlock on iOS Safari and desktop browsers.

---

## Pillar 7 — Controls & HUD (`v1:ux`)

- **Style:** Ergonomic **GTA Online / FiveM-style** controls and HUD.
- **Input parity:** Clean, comfortable controls and accurate glyphs across **keyboard + mouse**, **gamepad**, and **touch** (iPhone).
- **Contextual prompts & recovery UX:**
  - Car-flip HUD prompt appears reliably whenever the player's car flips.
  - Stuck-in-geometry detection displays a recovery key prompt; Pause/Menu includes an **"Unstuck"** button.
  - Clean pointer-lock Esc / re-entry without losing input or freezing.
- **HUD scales with the screen (owner, December 9, 2026):** the desktop HUD (minimap, wanted stars, weapon and ammo, prompts) is sized from the screen's height, not in fixed pixels; at 1080p and above the minimap is roughly a seventh to a fifth of the screen's height, never "comically small". It reads from a couch on a **TV**. On very wide screens it can stay inside a 16:9 frame (a setting). Phones keep their own layouts.
- **Machined smoked-glass hardware, one Vermilion accent (owner, December 10, 2026, #1328):** every HUD piece, the radial wheel, Settings, Garage and Podium share thin anodized-graphite housings with fine chamfers, recessed bolts, micro-vents and milled grooves, in all four finishes (`alloy`, `opal`, `walnut`, `smoke`). **Golden Gate Vermilion `#FF4F24`** is the only action accent (primary keys, active LEDs and tabs, fader fills, redline, wanted glow); mint-teal is reserved for navigation (GPS turn tiles) and N2O boost.
- **One game and Studio origin (#1354):** Game at `https://voxels.world/` and Studio Hub, Car Podium, Audio Studio and Finish & Fittings at `voxels.world/studio/*`. Staging mirrors these paths on `dev.voxels.world`. The shared origin supports in-engine navigation without a page reload and shared hardware-theme storage. Direct Studio visits load Studio assets. Old hostnames redirect permanently with paths and queries preserved.
- **Studio and menu hardware craft (#1351):** seven composable builds share the same controls. Obsidian & Walnut is the default, alongside Prism Poly, Bay Mist Horizon, Carbon Low-Pro, Glossy White Ceramic, Atomic Jade and Atomic Purple. Players can combine enclosure, cap material, lighting mode, color and brightness, metal finish, desk mat, mat matching and switch sound. BayOS and the full-screen World Map retain their in-world software styling.
- **WebGPU visual fidelity (owner, December 11, 2026, #1404)** requires a 1:1 pixel match to the latest approved screen for each surface and orientation, including later written corrections. Check the same build and state at the reference size. Also check the effects in motion as light and scenery change. Treat the keys and case as a physical device. Etch shortcut marks into the key they operate, including S on Studio. Match the outlines, corner radii, recessed sockets, cap shoulders and skirt depth at the scale of the drawing. Light from a powered guide travels through the clear case to the facing edge of the next unlit key. Check the scene reflections, thickness-dependent refraction and absorption, internal hardware visible through resin, contact shadows and key travel back to full height.

- **WebGPU hardware pass budget (#1360, owner, December 11, 2026):** the hardware UI pass costs at most **0.6 ms a frame** at 1080p. It keeps legends sharp and shows no drift between the DOM and the GPU drawing on resize or sheet scroll. The pure-CSS hardware stays the zero-JS, crawler and first-paint fallback, and it shows whenever WebGPU is missing or reduced transparency is asked for.
- **Physical fittings (#1351):** caps descend into fixed sockets and return to full height after release. Dark LED grooves and lenses remain visible at rest and light their immediate walls. Cap optics follow the material, with offset emitters on clear caps. Studio controls include semantic emerald/amber/Vermilion stereo meters, rotary encoders, a smoked segmented scrub fader, a knurled roller, a clipped scroll aperture with a vertical metal fader and etched shortcuts on keycaps. Tactile Brown, Linear Red, Clicky Blue and Silent Thock are available to audition.
- **Contextual HUD (owner, December 10–11, 2026, #1329, #1333, #1376, #1378):** peaceful on-foot play shows only the uniform-border `2:1` minimap (general street or cross-street seated inside the top of the frame, no building numbers; `< 500 ft` GPS turn prompt while driving; zero `M` keycap). Health (`+` + 10 recessed emerald LED segments, matching the exact razor-slim height of the single-line weapon strip) appears **only when damaged within the last `10 s` OR health `< 50%`** (not `< 100%`); wanted stars only while wanted; the single-line weapon pod only while armed (no `TAB`, no `ACC`); district name is an auto-fading arrival toast. Mission, dispatch and stunt notices share one slim top-centre banner with a progress or timer fill, hidden under a sniper scope.
- **Snug edges (owner, December 10, 2026):** HUD margins are about half the old ones, ~12–16 px at 1080p, scaling with the HUD scale and never inside a phone's safe-area inset.
- **Speed units (owner, December 10, 2026):** the speedometer reads **mph by default**, with km/h and a show/hide speedometer switch in Settings, both remembered.
- **Driving HUD & N₂O-crowned circular tachometer (owner, December 10–11, 2026, #1332, #1333, #1378):** on desktop, driving at rest keeps top-left and top-right completely clear (>95% open world; no car/controls pill, no permanent Phone/Settings buttons — only Wanted stars when wanted and transient BayOS software toasts), showing only the unified `2:1` minimap and bottom-right circular N₂O-crowned tachometer (`0–9 ×1000 r/min`, clean uninterrupted circular bottom edge, upper 8:30→1:30 discrete segmented Ice Cyan N₂O crown with unlit grooves, matte pivot cap + counterweight stub + Vermilion pointer blade, `7.0–7.5` diagonal hatch + `7.5–9.0` solid redline, lower-right stepped digital gear + `mph` default; electric cars, including the Marconi 3, sweep the same dial). Mobile driving docks the compact tachometer top-center-left beside the minimap and uses zero-backing-plate ~55% frosted octagonal `Boost`/`‹`/`›`/`Drift`/`Brake`/`Gas` pads plus top-right octagonal utilities (`Horn`, live-animated `Radio` waveform `|||`, `Camera`, door+arrow `Exit Car`, `Phone`, `Settings`).
- **Mobile On-Foot HUD (#1333):** chamfered octagonal ~55% frosted smoked-glass capacitive lenses unified with the radial wheel; `Make`, `Car` and `Fly` permanently removed; bottom-left open for the floating hollow thumbstick; one conditional steering-wheel/hand octagonal lens on the right thumb arc only when near a car or interactable; top-right live-animated `Radio` waveform (`|||`), `Phone` and `Settings` octagons above the slim single-line weapon strip and Wanted pod.
- **Eight-slot radial wheel (owner, December 10–11, 2026, #1330, #1376):** ~84% smoked machined polycarbonate octagon housing 8 numbered weapon bays (`1`–`8`) in modeled cavities with **visibly present dark unlit milled LED grooves on all 8 bays at rest**, active theme-accent LED illumination + cavity wall bounce, and a dark recessed smoked-glass center OLED hub (`< 1/2 >` variant cycling). The world blurs and single-player time slows to about 0.15× while open; every exit path restores 1×.
- **Quick Radio Head-Unit Tuner (owner, December 11, 2026, #1383):** ~84% smoked-polycarbonate head unit dropping into the upper-center dash without pausing gameplay (both in-car and on-foot), while full volume and YouTube/streaming browsing stay in the BayOS Phone Radio app (#1336). Static etched `⏻ RADIO` keycap (Signal Emerald LED ON / unlit groove OFF), dark PBT + recessed LED lenses on `FM`/`YOUTUBE` (`FM`/`YT` mobile), real station art carousel, and glowing frequency scrubber rail. PC: Tap `Q` (in-car) / `N` (on-foot) toggles power, Hold opens deck (mouse click or scroll wheel), `,`/`.` step prev/next (desktop carved legends match real bindings). Gamepad: D-pad Left tap / double-tap / hold + Right Stick + X/A + touchpad swipe where exposed. Mobile: tap/hold the live-animated `Radio` waveform octagon.
- **Shared Curated Paint-Family & 6-Finish Hardware Module (#1359, #1379):** Car Podium (`Podium-01`) and in-game Garage (`AVENUE BODY SHOP`) share one mechanical family tab strip (`REC`, `RED`, `BLACK`, `GRAY`, `WHITE`, `BLUE`...), named shade + `FACTORY` stock reset key, 2×7 recessed enameled paint chips, and 2×3 Finish Matrix of six real finishes (`Matte`, `Gloss`, `Metallic`, `Pearl`, `Satin`, `Brushed` — `Factory` dropped from finish list) with always-present unlit milled LED grooves.
- **Hardware Consoles & Engine-First WebGPU UI Library (#1352, #1353, #1360, #1371, #1372, #1380, #1385):** Studio Hub (`VWS-01`), Car Podium (`Podium-01`), Audio Studio (`Audio-03`), Finish & Fittings (`FF-03`), the Living Hardware UI Kit Workbench (`/studio/ui-kit`, #1385, with playable live components, 7-theme switcher, horizontal brushed-metal bat-handle toggles, pre-milled sidebar & mobile nav LED grooves, `⌘K` search, and `Docs ↗` links), Escape Settings (`Esc`, with slotted `TIME OF DAY` fader, embedded `Hold to reset world` progress groove, clickable theme badge, and desktop `S` / mobile header `Studio` jump), and Bug Report (`F8`, with slimmed PBT switches and iOS `visualViewport` keyboard-docked portrait/landscape toolbars) all run on **one unified WebGPU Hardware UI Library** (real cavities, local groove bounce, pre-tonemap HDR Snell refraction + Beer–Lambert thickness + internal PCB/standoffs on translucent builds, scene-light Fresnel grazing on opaque builds) backed by one semantic HTML + pure-CSS Lite fallback (toggled by the frosted `WebGPU` pushbutton on `VWS-01`). All 7 `Finish & Fittings` themes propagate across Studio, menus, live HUD bezels, tachometer, radio deck, and radial wheel; only BayOS Phone (#1336) and Full-Screen World Map (#1340) stay clean frosted-obsidian in-world software.
- **Driving HUD instrument detail (owner, December 11, 2026, #1378):** bezel ~160–184 px across at 1080p over ~72% smoked polycarbonate (`#121214`) with a 1 px specular top rim; the crown's **Ice Cyan `#4BE8FF`** segments drain right to left and pulse brighter while boosting, ending in an angled `N₂O` tab; the redline and the gear numeral brighten at the shift point; the needle springs and bounces off the rev limiter; the speed is **Warm Bone `#F4F1EA`**; driving on a desk, health is a **Signal Emerald `#2EE578`** strip tucked under the minimap at its width. The tachometer's bezel and crown, the minimap frame, the health strip and the wanted pod wear the four Settings finishes and the seven Finish & Fittings enclosures; dial markings, needle and read-outs stay the same in all of them.

---

## Pillar 8 — NPC & Police AI (`v1:ai`)

- **Baseline reactions:** Pedestrians, traffic, and police exhibit basic, reasonable reactions to player actions (driving near/onto sidewalks, collisions, gunfire/combat, police pursuit, sight-line break & escape).
- **No severe gridlock or zombie states** during normal free-roam and intro chases.

---

## Pillar 9 — First Intro Mission (`v1:intro`)

Serves as both the **vertical-slice hook** (puts the player straight into high-energy action, leaving a great first impression and thirst for more) and the **organic tutorial** (gradually introducing driving, steering, boost, evading police, and using the garage).

### Final script, Act 0 (#1456, December 12)

Open in motion at dawn, westbound on the Bay Bridge. Give the player the wheel at 95 mph in a pearl-orange Toro Furia 6.0 with two Caliber Hawks behind. Dispatch and Unit 14 reveal the flagged Oakland Core as the player steers past a breakable barricade. Take the downtown exit to Fremont Street. This supersedes the chase down 101 South.

On the streets, a third Hawk cuts in. Mack calls about boost, Unit 22 reacts, and the player can break sight in side streets. After a clean escape, guide the Toro into Mack’s Bay 2. End Act 0 there. Recovery lines accompany a quick retry after a wreck or containment. Returning players go straight to free roam. The garage story, identity and starter selection belong to later acts.

Use the owner’s concept art for lighting, framing and mood. Frame the orange car between two distinct cruisers against a warm skyline and a cool dawn sky. Carry the contrast through blue-white exhaust downtown, moving light across a quiet side street and the glow beneath Bay 2’s partly raised shutter. Follow the final script for the time, route, vehicles and action when the illustrations differ.

### After Bay 2 (#1086, December 12)

Continue the approved script in Acts 1 and 2. The shutter closes, Mack takes the Blueprint Core from the Toro, and the workbench terminal becomes the name and character picker. Choose one of the three starters below, drive it out and install Valet from Mack’s phone message. Hand control to free roam with North Beach available. Remember the player, car and installation on the next visit.

### Beat Sheet
1. **Cold open chase:** Player is already driving the high-performance **Toro Furia 6.0**, pursued by SFPD (**Caliber Hawk** cruisers). Gradual on-screen prompts introduce steering, driving, and boost.
2. **Escape & delivery:** Player breaks sight / hides from the police and delivers the Furia to the designated garage.
3. **Garage contact & identity setup:**
   - The mechanic/contact who ordered the Furia is impressed by the player's driving:
     > *"Hah, they didn't lie about you, what's your name again? I might need someone with skills like yours."*
   - Player enters their **name** and chooses their **player character model** (selectable from the full cast built so far).
4. **Starter car reward (1 of 3):**
   - Contact responds:
     > *"Nice to meet you, {player}. Here, you'll need this — had a customer for it, but they will not be picking it up."*
   - Player chooses **1 of 3 starter cars** (**Hoshi WRT** blue, **Valor Duelist** yellow w/ black hood & skirt stripes, or **Marconi 3** red).
   - Chosen car is persisted as the player's owned starter vehicle: it spawns with them on future loads and can be summoned via Valet.
   - Contact explains the garage heat-clearing loop:
     > *"You can come into the shop anytime and I'll help you lose the heat, just make sure you're not followed."*
5. **Valet app unlock on exit:**
   - As the player drives/walks out of the garage, a phone message arrives from the mechanic:
     > *"Sent you this app, this is on us — so you don't get stuck anywhere, consider this company benefits."*
   - Clicking the message installs the **Valet app** on the player's phone.
6. **Edge cases & persistence:**
   - Wrecking, getting busted, or reloading mid-intro recovers cleanly without soft-locking.
   - Returning players (save has `introCompleted`) skip the intro and spawn with their saved name, character model, Valet app, and starter car (with an option to replay intro if desired).

---

## Pillar 10 — Post-Intro Loop, Economy & Recovery (`v1:loop`)

### Driving without a job (December 12)

Make free roam rewarding across San Francisco, independent of the intro. Give landmarks readable jumps, breakable shortcuts that stay open and pursuit breakers. Offer short street dares on approach, one-button retries, personal bests and minimap ghosts. Let creative collisions with roadside props feed boost and combos, and let bystanders and local FM respond to nearby stunts and wrecks.

### North Beach in free roam (#1455, December 12)

Give someone fifteen minutes in North Beach and a reason to try the hill again. Make the pizza run available from free roam. Keep the trip independent of Act 0 and the later garage story.

- Keep the pizza flat and the soup in its cup, or risk a quicker way through a breakable fence. A gap the player opens stays useful. Let the city's destructible materials, a ramp and the car's actual landing decide what happens.
- Reward exploring on the way to work or driving for its own sake. Keep personal street and landmark records for jumps, drifts and clean combos. Let a driver retry quickly and see their best run as a ghost.
- Let regular customers remember a delivery. Give the mechanic and local radio something specific to say about how the player drove. Leave room for chance encounters between orders.
- Make a useful first upgrade attainable within ten minutes. Show the driver's collection, award special paint and wheel customization, and keep discoveries, trophies and local reputation across visits. Keep free test drives.
- In a first-play session with five people, watch who chooses to keep playing after fifteen minutes, invents a solution or comes away with a story. Automated checks can verify the trip and its rewards. Only players can answer whether it was fun.

### Active Minutes 5–30 Loops (IN for Launch 1)
1. **Police chases & shootouts** + **Garage / respray** (lose heat when unfollowed, respray/customize cars).
2. **Deliveries (integrated with core game):**
   - Regenerate delivery scooter through the unified car pipeline; remove other bespoke delivery-specific vehicles.
   - Delivery vehicle is added as a free vehicle in the player's Valet.
   - Delivery app lets the player purchase **delivery-specific upgrades** for their vehicles.
   - Completing deliveries adds to the player's **overall in-game money**.
3. **Auto Stores (buying & free test drives):**
   - Drive/walk into an Auto Store matching real SF dealerships → **reuse existing Car Podium** UI/scene with **preset palm lighting** and no dev controls.
   - Browse vehicle models, choose color and paint finish/polish, and buy with in-game money.
   - **Test Drive button:** lets the player drive the car off the lot for free with zero punishment.
   - **Buy button hover note:** *"More ways to earn money coming soon — feel free to drive it off the lot, this one's on us."*

### Failure & Soft-Lock Recovery
- **Death:** Every fatal outcome shows **Wasted**, clears all wanted stars, and respawns the player at the nearest hospital on the SF map.
- **Driving / falling into the Bay:** Fade to black and quickly relocate the player to the nearest shore (no swimming in v1).
- **Flipped car:** Flip controls work reliably and show the HUD prompt on how to flip.
- **Stuck in geometry / models:** Automatic stuck detection shows a key prompt to recover; Pause/Menu also has an **"Unstuck"** button that moves the player (and current car if inside one) to the nearest flat ground.
- **Arrested / busted by police:** Respawn at the nearest Police Department (PD).
- **Arrival heading (#1219):** Every recovery (hospital, PD, shore, Unstuck) arrives facing open ground — at least 8 m of clear street ahead, never a wall — and a car pulled from the Bay faces away from the water. Gated by `engine/test/sf-recovery.mjs`.

### Scope Pruning
- Hide or disable half-finished prototypes, dev-only controls, and cut modes (street races, multiplayer) in public production builds.

---

## Pillar 11 — Public Launch Readiness & Infrastructure (`v1:public`)

- **Single-player launch:** Multiplayer is explicitly out of scope and hidden/disabled for v1.
- **Browser & WebGPU compatibility:**
  - Warm, clear fallback card for unsupported browsers and in-app webviews (X, Reddit, Discord, Instagram) explaining how to open in a WebGPU-capable browser.
  - Graceful handling of WebGPU device loss, tab backgrounding/resume, private browsing / blocked `localStorage`.
- **Branding & social sharing:**
  - Polished Open Graph share image (`/og.png`) for social media previews plus updated `voxels.world` logo and favicon.
  - Use the approved voxel globe for the standalone mark, thumbnail and favicon. Set the full `voxels.world` wordmark in Vox Zakon with the globe between the words.
  - Visible credits and data attributions (`CREDITS.md` / `DATA-LICENSES.md`).
  - No dev banners, test rooftop boards, or debug overlays leaking into production.
- **Cloudflare, CDN & Viral Cost Protection (CRITICAL):**
  - Audit package and asset delivery strategy, Cloudflare Worker routing, Cache-Control / edge caching, Brotli/chunking, R2/Worker invocation counts, and cold-load latency.
  - **Hard constraint:** This is a free, owner-funded hobby project with $0 revenue. Architecture must survive a viral traffic spike without runaway Cloudflare Worker, R2, or egress bills (maximize static/CDN edge caching, minimize uncached Worker hits, cap/protect paid bindings like D1/R2/AI).
- **Release & Deploy Process:**
  - Split CI deploy before public announcement: auto-deploy `main` to a **staging/dev environment** (e.g. `dev.voxels.world`) for fast agent & owner verification, while **production `voxels.world` deploy + GitHub Release notes** becomes an explicit **manual `workflow_dispatch`** (triggerable by the owner or an agent on request).
- **Same-origin `voxels.world` routing & zero-reload Game ↔ Studio transitions (owner, December 11, 2026, #1354, #1355, #1367, #1371, #1385):**
  - Canonical same-origin URLs: `https://voxels.world/` (game), `/studio` (`VWS-01` Hub with live SF map hero bay, sole Vermilion `Start` (`P`), frosted `WebGPU`/`Audio` pushbuttons + spun-brass `Light` dial, 3 unbadged preview bays with Bay 3 pairing `3 Customize hardware` and `4 UI Kit` side-by-side, mobile Bento layout), `/studio/podium` (`Podium-01`), `/studio/audio` (`Audio-03`), `/studio/finish` (`FF-03`), and `/studio/ui-kit` (Living Hardware UI Kit Workbench, #1385). `301`-redirect browser pages on `studio.voxels.world/*`, `studio.voxelwright.*/*`, `audio.voxelwright.*/*`, `voxelwright.com`, and `voxelwright.world` while **preserving live Audio Worker `/mcp`, `/api/*`, `/auth/*`, and `/audio/*` endpoints** at their current Worker paths (avoiding POST-to-GET breakage for remote MCP/API clients); remove `/voxelmorphism/` and its links from `zahynailo.dev` (#1355).
  - Native in-engine Game ↔ Studio transitions use `history.pushState()` / `popstate` with zero page reload, delta chunk/pack streaming, explicit GPU/RAM teardown (mobile WebKit jetsam safe), bare-minimum cold boot on `/studio/*` for page performance metrics, map-zoom `Start` (`P`) entry into SF, and a sleek compact player-facing progress strip with a sculpted `Cancel` (`ESC`) keycap (VRAM/delta telemetry hidden behind Debug).
- **Public feedback intake:** Easy in-game bug report button (extending F8 / `#828`, upgraded to hardware field-diagnostic console `#1338` / `#1380`) attaching device, GPU, FPS, and flight-recorder context.

---

## Explicitly Deferred to Post-Launch (v1 Cutline)

Keep these **out** of Milestone `Public Release 1`:
- **Multiplayer** (shared worlds, lobbies, `master/`, WebRTC sync, griefing controls).
- **Street Races** (needs dedicated polish pass; cut/hidden for v1).
- **Places Content Expansion (Parked / Not Currently Planned):** Baking real non-SF maps (Odesa, Paris, Big Sur / Highway 1, Marin Headlands, Stelvio Pass, Carmel), global corridor geo-bake, and multi-biome pack libraries (`#1507`). *(Architectural readiness — 3-layer boundaries, `PlaceManifest` contract, `VoxelWorldSource`, `createEngine()`, and lightweight CI canaries `#1505`, `#1506`, `#1508`, `#1509` — stays on the active engine architecture track so adding a second place or game later is plug-and-play.)*
- **Neural Voxel R&D** (Colab teacher/student pipeline, Steps 1–3).
- **Style C Phase 3–4 Decorative Set Pieces** (rooftop turntable garage `W-05`, container yard `NR-05`, Chinatown lantern strings, racing curbs everywhere).
- **Articulated car sub-parts & Toro Furia Classic** (pop-up headlights for the 1991 Furia Classic, active spoilers, opening doors/hoods).
- **Systemic car gameplay modes & field engineering (`#1142`)** (whittle-down & keep driving modes like Half-Car Derby, moving-vehicle plasma breaching, direct 10 cm voxel welding/modding onto car chassis, and AI-invented systemic car rules).
- **Swimming** (replaced by fade-to-black shore recovery in v1).
- **Expanded Economy / Jobs** (addressed via free Test Drive in Auto Stores for v1).

---

## Decision Log

- **2026-12-13 (Owner, #1525) — Shader authoring.** Match or exceed the best commercial engines in shader capability and ease of use. Give Voxelwright its own shader language that makes efficient code easy to write and changes easy to review. The engine handles resource binding, compilation and scheduling. Authors can see what an effect costs on the GPU.
  - **Create and refine by talking.** Select a surface, describe a look or supply a reference, then compare variations in the running scene. Conversation, graph and source edits change the same reusable program. “Soften the reflections on wet asphalt” should preserve the road markings and the dry road. Keep each change easy to inspect and undo. Saved shaders run without a model.
  - **Improve the language through use.** Turn recurring mistakes and awkward edits from the owner and agents into examples for the next revision. Replay the same tasks and compare correct first attempts, review time, rendered results and GPU cost. Aim for smaller models to handle everyday edits reliably and for the same model to build more complex effects within the same budget.

- **2026-12-12 (Owner, #1505–#1509):** Approved the **Voxelwright (reusable engine) + Voxels.World (flagship game) + 3-Layer Architecture Readiness** direction, with an explicit split between **active architectural readiness** (Waves 3A–4, sequenced after Wave 2 without disrupting SF Public Release 1) and **parked Places content expansion**:
  - **Active architecture track vs parked Places expansion:** Do not spend waves building speculative GIS/content expansion (global multi-biome corridor geo-bake `#1507` or baking real non-SF maps like Big Sur or Odesa). DO build the clean architectural seams, contracts, 3-layer boundaries, and lightweight CI decoupling proofs so adding a second place or second game later is plug-and-play.
  - **Product split & 3-layer layout (`#1508`, Wave 4):** Separate the repository into three layers — the reusable Voxelwright engine (`engine/` covering core, render, runtime, studio, and build with zero game or place knowledge), opt-in reusable engine kits (vehicles, characters, combat, open-world, and geo-bake), and the place-agnostic Voxels.World game (shared fleet catalog, biome hooks, and place packs where San Francisco is Place #1), alongside services (master, deploy, site) and split Engine vs Voxels.World docs in `guide/`.
  - **`VoxelWorldSource` & zero hardcoded landmarks in Rust core (`#1505`, Wave 3C):** Extract SF-specific `engine/core/src/bay/mod.rs` and `engine/sf/landmark-baker/src/heroes.rs` logic out of the runtime Wasm core so terrain/curb rules and landmarks stream as data packs referenced by each Place's manifest, anchored around a local `(0, 0, 0)` origin per Place (removing UTM-scale baseline offsets while preserving camera-relative coordinates on the GPU and floating-origin physics across long corridors).
  - **Inverted `createEngine(config)` + `PlaceManifest` (`#1506`, Wave 3A contracts -> Wave 3C SF wiring):** Build standalone runtime HSM/SimClock modules in Wave 2 (`#1493`), define `PlaceManifest` + `createEngine(config)` / `engine.use(...)` contracts up front in Wave 3A, and invert `engine/page/main.ts` in Wave 3C (retiring the 30-slot callback bag and `globalThis.engine`). `PlaceManifest` keeps the forward-compatible `bbox` and `corridor` shape fields, local `(0, 0, 0)` origin, timezone + global weather adapter, right/left driving side, `mph`/`kmh` units, composable natural + built biome IDs, and `activityProfile` scaling traffic, crowds, police, and gameplay loops across cities, small towns, and scenic highways.
  - **Parked expansion (`#1507`):** Global corridor geo-bake (OSM + DEM/LiDAR + ESA WorldCover 10 m + Sentinel-2/NAIP + street imagery, ~100–300 m playable roadside ribbon into 30–80 km multi-ring `engine/page/far.ts` vistas) and multi-biome content libraries are parked until the owner explicitly schedules new places.
  - **Enforced boundaries & lightweight CI canaries (`#1508`, `#1509`, Wave 4):** Enforce one-way import lint in CI (engine never imports kits or games; kits never import games; Voxels.World runtime never imports individual place packs), proven continuously by Canary 1 (a ~200-LOC standalone destructible-courtyard sandbox game) and Canary 2 (a tiny synthetic 2nd-Place manifest fixture with left-hand drive, `kmh`, and custom local origin running with zero SF-specific branches).

- **2026-12-12 (Owner, #1435)** The full Style C look ships by default. This brings the Gate 3 switch forward. The seven-camera review still applies. Use `?style=default` for comparisons.

- **2026-12-11 (Owner, #1405)** raised the animation bar for the player and NPCs. The everyday motions and the transitions between them should make the world feel alive enough to keep playing. Judge the rig in motion, including a run into a shot and a complete trip through the driver's door. In the owner’s footage the driver is still recovering as the player takes the seat. The two actions should overlap.

- **2026-12-11 (Owner, #1378):** The issue's Vermilion `#FF4726` is read as the existing `--vx-vermilion` (`#FF4F24`) token, not a second accent; Ice Cyan, Warm Bone and Signal Emerald join the kit as `--vx-n2o-ice`, `--vx-bone` and `--vx-signal-emerald`.
- **2026-12-11 (Owner):** Locked **Wave 2 Hardware Craft, Engine-First WebGPU UI Library, Same-Origin Studio Routing & Complete v1 UI/HUD Spec** (`#1351`–`#1355`, `#1359`, `#1360`, `#1367`, `#1371`, `#1372`, `#1376`, `#1378`, `#1379`, `#1380`, `#1383`, `#1385`; private visual archive `~/.village/ui-refs/v1-hud/01`–`67`):
  - **One Engine-First WebGPU Hardware UI Library (`#1360`) + CSS Lite Fallback (`#1351`) + Living UI Kit Workbench (`#1385`):** Game and Studio share one WebGPU hardware UI renderer (real cavities, always-present dark unlit LED grooves, brushed-metal bat-handle toggles, pre-tonemap HDR Snell refraction + Beer–Lambert thickness + internal PCB/standoffs on translucent builds, scene-light Fresnel specular grazing on opaque builds) with one semantic pure-CSS fallback toggled via `VWS-01`'s frosted `WebGPU` pushbutton. All 7 `Finish & Fittings` builds propagate across Studio, menus, live HUD bezels, tachometer, quick radio deck, and radial wheel; internal OLED wells stay dark smoked glass; BayOS Phone (`#1336`) and Full-Screen World Map (`#1340`) stay clean frosted-obsidian in-world software. `/studio/ui-kit` exposes every primitive live across all 7 themes with `Docs ↗` links.
  - **Same-Origin `voxels.world/studio/*` & Zero-Reload Transitions (`#1354`, `#1367`, `#1371`, `#1385`):** Consolidate all game & Studio URLs under `voxels.world` (`/`, `/studio` `VWS-01` keeping the 3-bay preview deck with Bay 3 pairing `3 Customize hardware` + `4 UI Kit`, `/studio/podium` `Podium-01`, `/studio/audio` `Audio-03`, `/studio/finish` `FF-03`, `/studio/ui-kit`), `301`-redirecting legacy browser pages while preserving live Audio Worker `/mcp`, `/api/*`, `/auth/*`, and `/audio/*` endpoints and removing `/voxelmorphism/` from `zahynailo.dev` (`#1355`). Enable zero-reload `history.pushState()` transitions with delta pack loading, explicit GPU/RAM teardown, bare-minimum Studio cold boot, `Start` (`P`) map-zoom entry, and `Studio` (`S`) keycap in Escape Settings (`#1372`).
  - **Locked HUD, Paint & Radio Craft:** Refined global health bar rule to **damaged within `10 s` OR health `< 50%`** (`#1333`, `#1376`, `#1378`); exact slim parity between health & single-line weapon strips; uniform inside-frame `2:1` minimap (no building numbers, `< 500 ft` driving turns); N₂O-crowned circular tachometer (top-center beside minimap on mobile; clear desktop top corners); zero-backing-plate ~55% frosted octagonal mobile lenses (`FLY`/`Make`/`Car` removed, single right-arc conditional steering-wheel/hand lens, live-animated `Radio` waveform octagon); shared Curated Paint-Family & 6-finish (`Matte`–`Brushed`, no `Factory` finish) module across `Podium-01` and Garage (`#1359`, `#1379`); slimmed Bug Report (`F8`) field-diagnostic console (`#1380`); and ~84% smoked Quick Radio Head-Unit Tuner with static `⏻ RADIO` emerald LED keycap and PC/Gamepad/Mobile tap-vs-hold controls (`#1383`).
- **2026-12-10 (Owner):** Locked the **UI v1 hardware language** (`#1328`): machined smoked-glass housings over chunky voxel borders on small HUD chrome, **Golden Gate Vermilion `#FF4F24`** as the single action accent (mint-teal only for navigation and N2O), contextual HUD visibility (damage-only health, wanted-only stars, holstered weapon pod hidden, no `ACC` label), ~50% tighter screen-edge margins, `mph` as the default speed unit with a speedometer switch, and the 8-slot radial wheel with backdrop blur and slow motion. Surfaces follow in `#1329`–`#1335`.
- **2026-12-10 (Owner):** Locked **real skeletal clips only** for character animation (`#1083`): never hand-code full-body procedural poses or quaternion animations in TypeScript (`character-anim.ts` is strictly limited to micro-adjustments over real clips). Source clips via Mixamo optical mocap (autonomous browser/desktop approved only on non-MacBook machines — never use owner's MacBook browser/desktop) or Colab HY-Motion 1.0 (`tools/animation-colab/generate_motion.mjs`), validate via Just Add Z `motion_check`, and pack into `style-c.chr` as the single donor rig for runtime retargeting (`character-borrow.ts`).

- **2026-12-09 (Owner):** Locked **Option A-Lean car architecture** for Public Release 1 (`#1141`): keep the ~26 KiB 10 cm coarse voxel core for systemic vehicle destruction, delete the 2.5 cm fine voxel layer for mesh cars, unify HMS1 + HSK1 mesh damage (no voxel pop-back), cast car dynamic shadows from LOD2/L3 meshes, and split Early-Z intact/crumpled cars from carved cars. Deferred systemic car modes & field engineering (whittle-down survival, car voxel welding/modding, Half-Car Derby, breaching, make-by-talking car rules) to the post-v1 backlog (`#1142`), and filed all uncovered car physics/damage/pipeline bugs into Public Release 1 (`#1144`–`#1151`).
- **2026-12-09 (Owner):** Locked **no voxel characters ever** rule: neither player characters nor NPCs may appear as voxels at any distance/state, and unlike cars, characters have no voxel internals either (`#1097`).
- **2026-12-09 (Owner):** Enforced strict IP/naming hygiene: never put real-world car brand/model names in GitHub tickets, asset filenames, mesh IDs, or shipped JSON metadata (use strictly in-game names like `toro_furia_60`, `hoshi_wrt`, `valor_duelist`, `marconi_3`, `caliber_hawk`); describe vehicles by silhouette/archetype and ask owner for reference photos before building.
- **2026-12-09 (Owner):** Added **bespoke reference-matched reusable wheels** (`#1094`, rendered on par with car body materials & lighting), decoupled via wheel-ID binding so new v1 car bodies and bespoke wheels build in parallel without blocking each other.
- **2026-12-09 (Owner):** Locked intro showcase car to **Toro Furia 6.0** (fixed-headlight wedge supercar nose); renamed the existing pop-up model in code to **Toro Furia Classic** and deferred it to post-launch.
- **2026-12-12 (Owner, #1450):** Street lamps, stop signs and road signs are modelled on San Francisco's own and stay breakable by car. Electrical posts fall only where a car realistically could bring them down, and their sparks give off light.
- **2026-12-12 (Owner, #1443):** No fake shop displays. What a player sees through a shop window must be real voxel things that break when shot and stay the same when they walk in. The parallax displays swapped for a different room the moment a shot opened the wall, and they clashed with the thousands of real walk-in interiors. Window dressings need to be varied and good-looking, generated from voxels.
- **2026-12-12 (Owner, #1407):** The game's look is vibrant and pleasant and avoids everyday greyness. A building's colour may depart from the surveyed or photographed one to fit the palette: raise its saturation, lift or lower its value and shift it within its hue family. Keep the family, so a blue building never becomes pink. For building wall colours this replaces the #1039 lock on boosting `PAINTED`/`HOLDS`; the tone mapper and global grade stay locked.
- **2026-12-12 (Owner, #1407):** Everyday SF buildings should be recognisable as the real buildings they stand for, not just plausible. Shape fixes are allowed where our footprints, heights or bays are wrong. Real business names on storefronts are a feature and are not filtered. The owner agreed the ten changes for moving SF streets from the independent 7/10 to 9/10: separate houses per lot, houses stepping with the hill, wall finishes at the right scale on smooth planes, detail kept in the middle distance, varied lived-in windows, shops varied by tenant, palette and contact shadow, rooflines and finished side walls, raised entrances, and open ironwork with the remaining #1414 review cases.
- **2026-12-12 (Owner, #1443)** Shop displays must be made of breakable things. A shot through a window must never swap a shader display for a different interior.
- **2026-12-11 (Owner)** Apply the same street quality to complex intersections, including split and skewed approaches (#1428).
- **2026-12-11 (Owner)** Extended the quality bar at Mission and 17th to streets citywide (#1420).
- **2026-12-11 (Owner)** Added authentic local markings, headlight return, pavement wear and coarse destruction for large road cuts (#1418).
- **2026-12-11 (Owner)** Extended the road bar to continuous pavement over destructible voxels, running, tire feedback and variable grip (#1406).
- **2026-12-09 (Owner):** Added **improved road surfaces rendering matching the Style C artbook** to the Launch 1 Artstyle C cohesion floor.
- **2026-12-09 (Owner):** Locked Public Release 1 as single-player launch; cut Street Races from v1; confirmed Toro Furia as intro showcase car; selected 3 SF starter cars (Hoshi WRT blue, Valor Duelist yellow w/ black stripes, Marconi 3 red); renamed `patrol`/`interceptor` → Caliber Hawk; defined integrated Deliveries + Auto Stores podium w/ free Test Drive; specified all 5 failure/recovery behaviors (hospital, shore fade, flip prompt, stuck detection + Unstuck, PD respawn); mandated Cloudflare viral cost-protection audit and staging vs manual prod deploy split.
