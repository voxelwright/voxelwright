// Which checks cover a change (#450), for iterating: `npm run check -- --changed` and `npm run sf -- --changed` run
// only those. The change is what the branch changed against origin/main (`--base <ref>` for a branch stacked on
// another), with what is not committed yet (new files too). The whole suite stays the rule on the head that is reported.
//
// Each file goes by the first rule it matches. A file no rule matches runs everything, as does any rule that is not
// sure: every module of the page comes in through the SF entry, so a change to one can break any check that opens it.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const here = new URL('..', import.meta.url).pathname
export const EVERY = '*'
/** The SF realm as `npm run sf` checks it, and the scripts that check one part of it more closely. */
const REALM = ['sf', 'sf-junctions', 'sf-grid', 'sf-golden-gate', 'sf-anthropic-hq', 'sf-saved-seat', 'sf-recovery', 'sf-look', 'sf-memory', 'sf-webkit', 'sbv-hit', 'sf-dive', 'sf-drive', 'sf-chaos', 'sf-scenarios', 'sf-play', 'sf-loader', 'sf-storefronts', 'sf-terraces']
/** The checks that call the core's navigation and crowd (`nav_*`, `crowd_*`), by themselves or through the street. */
const NAV = ['core', 'types', 'ffi-abi', 'nav-rvo', 'eqs-perception', 'crowd-wiring', 'walk-work', 'npc-avoid-physics', 'ped-stuck-sunk', 'ped-yield-car', 'folk-rise', 'folk-off-car', 'traffic-ai', 'street', 'street-between-steps', 'feedback-anomalies', 'pool-and-reach-bounds', 'phone-streaming-lifecycle', 'wasm-core-memory-soak', 'mover-memory-soak', 'phase4c-gpu', 'sf-residents', 'about']
/** The checks that step the core's bodies (`bodies_*`, `living_*`), and those that look at what falls, breaks and drives. */
const BODIES = ['core', 'types', 'ffi-abi', 'wasm-pillars-ffi', 'perf-tape', 'perf-sim-lab-unit', 'perf-sim-gate', 'joints-fine-sectors',
  'blast', 'blast-core', 'blast-mover', 'blast-reach', 'blast-latency', 'shop-front-blast', 'falls', 'rubble-ground', 'rubble-color', 'building-damage', 'trim-not-solid', 'city-demolition', 'cleave-clock', 'effects-clock', 'regrow-and-warm', 'fold-mends', 'server-mends', 'shop-front', 'prop-breakage', 'goods-breakage', 'planter-breakage',
  'sleep-watch', 'step-stats', 'mover-pace', 'frame-worker-fixes', 'worker-recovery', 'worker-resilience', 'mover-memory-soak', 'wasm-core-memory-soak', 'pool-and-reach-bounds', 'phase4c-gpu', 'dynamic-sbv-abi', 'dynamic-sbv-gpu', 'brickmap-phase4b', 'paged-turns', 'paged-watchdog', 'world-fold',
  'living', 'driven', 'drivable', 'drives', 'even-car', 'timed-cars', 'timed-people', 'drive-pace', 'drive-lab', 'drive-feedback', 'fleet-handling', 'riding', 'turns', 'valet-hill', 'water', 'rotorcraft-worker', 'wrecker-worker', 'flight',
  'deform', 'car-collision-entry', 'car-destruction', 'crash-stack', 'crash-burst', 'crash-cpu', 'crash-visible', 'rocket-first-hit', 'traffic-impact', 'vehicle-pedestrian', 'vehicle-damage-snapshot', 'vehicle-damage-panels', 'vehicle-damage-tires', 'sculpted-wreck', 'sculpted-car-damage-continuity', 'sculpted-car-living-continuity', 'racing-breakers', 'sf-pursuit-breakers', 'drawn-cars', 'street', 'street-soa',
  'person', 'person-camera', 'person-camera-course', 'foot-late', 'run-round', 'traverse', 'swim', 'shoves', 'ghost', 'passive', 'car-bailout', 'folk-rise', 'roll-people', 'crowd-wiring', 'ragdoll-live', 'combat-bone-panic', 'bullet-carve-decals', 'wire-compat', 'shared', 'host-env', 'host-timing']
// These gates also cover inputs with a narrower rule of their own, including WGSL embedded in page modules.
const EXTRA_GATES = [
  [/^kits\/test\/motion\/breach-path(?:\.test)?\.ts$/, ['breach-path']],
  [/^kits\/test\/motion\/breach-approach(?:-report|\.test)?\.ts$/, ['breach-path']],
  [/^kits\/(?:characters\/(?:charged-jump|power-loadouts)\.ts|combat\/powered-strike\.ts|test\/motion\/(?:course\.mjs|power-loadouts\.test\.ts))$/, ['power-loadouts']],
  [/^(?:engine\/page\/(?:person|traverse|told|ray-hit)\.ts|kits\/test\/motion\/cast\.mjs)$/, ['window-entry', 'charged-jump', 'powered-strike', 'power-loadouts']],
  [/^kits\/(?:characters\/window-entry\.ts|test\/motion\/(?:course\.mjs|window-entry\.test\.ts))$/, ['window-entry']],
  [/^kits\/(?:characters\/charged-jump\.ts|test\/motion\/(?:course\.mjs|charged-jump(?:\.test)?\.ts))$/, ['charged-jump']],
  [/^engine\/(?:page\/.*\.(?:ts|mjs|js)|shader\/.*|perf\/shader-isa\.mjs)$|\.(?:wgsl|vxshader)$/, ['perf-shader-lint', 'perf-shader-audit']],
  [/^engine\/perf\/(?:sim-gate|sim-lab|causes)\.ts$/, ['perf-sim-gate']],
  [/^kits\/(?:combat\/powered-strike\.ts|test\/motion\/(?:course\.mjs|(?:powered-strike|sustained-run)(?:\.test)?\.ts))$/, ['powered-strike']],
  [/^(?:engine\/page\/(?:lights|lights-cluster|march\/globals)\.ts|games\/voxels-world\/places\/sf\/main\/local-lights\.ts|kits\/open-world\/street\/(?:models-render|traffic-system)\.ts|kits\/vehicles\/living\/[^/]+\.ts)$/, ['daylight-beams', 'light-budget']],
  [/^games\/voxels-world\/places\/sf\/main\/(?:local-strike|physics-bridge|deferred-sound)\.ts$/, ['powered-strike']],
  [/^engine\/page\/step-round\.ts$/, ['powered-strike']],
  [/^(?:engine\/page\/(?:puffs|crumbs|told)\.ts|games\/voxels-world\/places\/sf\/main\/physics-mover-effects\.ts)$/, ['impact-dust']],
  [/^kits\/open-world\/street\/(?:brake-lamp|models-render)\.ts$/, ['brake-lamps']],
  [/^games\/voxels-world\/places\/sf\/main\/realms-making\.ts$/, ['portal']],
]
/** [what a path matches, what it is, the checks that cover it: names, EVERY, or from the match]. In order. */
export const RULES = [
  [/^engine\/sf\/landing\.ts$/, "zahynailo.dev's landing folder: its code, stylesheets and stored copies (#708, #2288)", ['types', 'landing-folder', 'landing-home', 'city-release']],
  [/^engine\/page\/landing-view\.ts$|^games\/voxels-world\/places\/sf\/landing\/|^services\/site\/static\/home\/(?:sky\.ts|stills\/signs\.json)$/, "zahynailo.dev's live view and the still it has to match (#2288)", ['types', 'landing-folder', 'landing-home', 'landing-front']],
  [/^engine\/sf\/(?:release-files|build-aside)\.ts$/, "how the realm's build places the city's files and shares its work (#2423)", ['types', 'sf-release-files', 'landing-folder']],
  [/^(?:engine\/(?:sf\/placed-things\.ts|test\/placed-things\.mjs)|games\/voxels-world\/places\/sf\/placed-things\.ts)$/, 'what stands in the city at a height of its own (#2580)', ['placed-things', 'sf-placed-things']],
  [/^(?:kits\/test\/motion\/|scripts\/motion-lab\.ts$)/, 'offline street harness and motion diagnostics', ['motion-lab', 'landing-soles', 'traverse', 'weapon-clearance', 'character-street', 'character-turns', 'character-motion']],
  [/^(?:kits\/test\/weapon-clearance\.mjs|engine\/page\/weapon-(?:pose|mesh|roster)\.ts|engine\/sf\/weapons\/)/, 'how a weapon is held: how deep it goes into its bearer, the palms on it, where it points (#2590)', ['weapon-clearance']],
  [/(^|\/)[^/]+\.mdx?$|^docs\/|^\.agents\/|^\.claude\/|^CREDITS|^DESIGN/, 'words', []],
  [/^(?:engine|kits|games\/voxels-world)\/test\/(unit\/[\w./-]+|[\w./-]+\/[\w.-]+\.test)\.mjs$/, 'nested test script', (m) => m[1]],
  [/^games\/voxels-world\/test\/(get-in\.test|lib\/get-in-scene)\.ts$/, 'the key beside a car gets you in, or says why not (#3331)', ['types', 'get-in']],
  [/^kits\/test\/parked-car-stays\.test\.ts$/, 'a parked car got into and out of stays (#3181)', ['parked-car-stays']],
  [/^kits\/test\/brake-lamps\.test\.ts$/, "a street car's brake lamps (#3137)", ['brake-lamps']],
  [/^games\/voxels-world\/test\/intro-sim\.mjs$/, "the opening's stand-in street", ['intro-chase', 'intro-pacing']],
  [/^games\/voxels-world\/test\/(?:(?:powered-(?:strike|line|cue)|impact-sound-switch)\.test|lib\/powered-street)\.ts$/, 'SF powered strike integration', ['powered-strike']],
  [/^games\/voxels-world\/test\/(?:impact-dust\.test|lib\/impact-dust)\.ts$/, 'dust of a powered run (#2969)', ['types', 'impact-dust']],
  [/^kits\/test\/daylight-beams\.test\.ts$/, "street cars' automatic beams under a bright sky (#3120)", ['daylight-beams']],
  [/^games\/voxels-world\/test\/lib\/garage-city\.mjs$/, "the buildings the driving checks cut a garage and the showroom out of (#2580)", ['core', 'types', 'house-rooms', 'garages', 'heist', 'walkin-offframe', 'ffi-abi']],
  [/^(?:kits|games\/voxels-world)\/test\/([a-z0-9.-]+)\.mjs$/, 'gameplay integration check', (m) => m[1]],
  [/^games\/voxels-world\/test\/initial-character-preload\.ts$/, 'initial character preload before control handoff (#3286)', ['types', 'initial-character-preload']],
  [/^kits\/characters\//, 'skeletal animation and avatars', ['types', 'near-eye', 'near-eye-page', 'reflected-people', 'character-materials', 'character-skin', 'character-motion', 'weapon-clearance', 'character-street', 'character-turns', 'motion-lab', 'landing-soles', 'character-graph', 'character-dress', 'character-rise', 'character-fall', 'car-bailout', 'folk-rise', 'folk-off-car', 'car-entry-clips', 'car-entry', 'car-entry-pace', 'car-ways-in', 'character-gpu', 'character-shadow', 'character-look', 'people', 'phone-streaming-lifecycle', 'initial-character-preload', 'wgsl-dawn-check']],
  [/^engine\/(page\/living\/motor\.ts|test\/lib\/drive-lab\.ts)$/, 'how a car is told its motor and mass, and the lab that drives it (#2017)', ['types', 'drive-lab', 'fleet-handling', 'vehicle-damage-snapshot', 'riding', 'drive-feedback']],
  [/^engine\/page\/living\/tyres\.ts$/, 'what the tyres do, as the core tells it (#2017)', ['types', 'drive-feedback', 'drive-lab', 'riding', 'ffi-abi']],
  [/^kits\/vehicles\//, 'vehicle controller and cameras', ['types', 'drive-cam', 'drive-pace', 'flight-pilot', 'getting-out', 'get-in', 'seat-view', 'riding', 'drive-feedback', 'car-entry', 'car-entry-pace', 'car-ways-in', 'vehicle-damage-snapshot', 'sculpted-car-damage-continuity', 'sculpted-car-living-continuity', 'sculpted-wreck', 'rocket-first-hit', 'sculpted-car-integration', 'frame-worker-fixes', 'driving-hud']],
  [/^engine\/(page\/recoil-feel\.ts|test\/recoil-feel\.mjs)$/, 'the blow of a shot (#2590)', ['types', 'recoil-feel', 'combat-tools-headless']],
  [/^kits\/combat\//, 'combat and health', ['types', 'swim', 'player-hits', 'driver-hits', 'combat-tools', 'combat-aim-rig', 'combat-spells-regressions', 'player-recovery', 'police', 'weapon-roster-recoil', 'weapon-names']],
  [/^(games\/voxels-world\/places\/sf\/main\/tools-api\.ts|games\/voxels-world\/test\/weapon-names\.mjs)$/, 'the SF tool table naming each firearm (#1302)', ['types', 'weapon-names']],
  [/^kits\/open-world\//, 'street simulation and sky', ['types', 'place-boot', 'almanac', 'street-soa', 'street-between-steps', 'street-macro', 'lane-grid', 'street', 'traffic-ai', 'traffic-impact', 'rocket-first-hit', 'parked-car-stays', 'get-in', 'traffic-drivers', 'traffic-standstill', 'traffic-barrier', 'drawn-cars', 'crowd-wiring', 'ped-yield-car', 'folk-rise', 'folk-off-car', 'sf-life']],
  [/^games\/voxels-world\/src\/police/, 'police response and HUD', ['types', 'police', 'police-hud', 'hud-glass', 'onfoot-radial-craft', 'mobile-hud-craft']],
  [/^games\/voxels-world\/src\/(?:neighborhood|collider-grid|prop-breakage|street-goods)/, 'neighborhoods', ['types', 'neighborhood', 'pavement-push', 'prop-breakage', 'goods-breakage', 'planter-breakage', 'street-goods', 'street-slices', 'map-search', 'sf-neighborhood']],
  [/^(?:games\/voxels-world\/places\/sf\/intro\/(?:radio|score|clip-bus|clips)\.ts|games\/voxels-world\/sound\/intro-.*|engine\/page\/sound\/ai\/intro\/.*)$/, "the opening's voices and score (#1972)", ['types', 'intro-sound', 'act-zero', 'mack', 'north-beach', 'bay-bridge-intro-stalls']],
  [/^engine\/page\/sound\/scene-music\.ts$/, "whose music plays: a scene's score or the car's radio", ['types', 'intro-sound', 'radio']],
  [/^engine\/page\/sound\/(?:kept-paths|acoustics)\.ts$/, 'how sound reaches the ear through walls', ['types', 'acoustics', 'sound', 'sounded', 'follows']],
  [/^games\/voxels-world\/places\/sf\/intro\//, 'intro chase', ['types', 'intro-route', 'intro-hud-rules', 'intro-director', 'intro-chase', 'intro-pacing', 'intro-set-pieces', 'intro-sound', 'act-zero', 'mack']],
  [/^games\/voxels-world\/places\/sf\/features\/intro\.ts$/, 'the opening chase in the page', ['types', 'intro-hud-rules', 'intro-director', 'intro-chase', 'intro-pacing', 'intro-set-pieces', 'intro-sound', 'act-zero', 'mack', 'build-server-regressions', 'city', 'place-boot', 'main-structure', 'lazy-passes', 'racing-keys', ...REALM]],
  [/^games\/voxels-world\/places\/sf\/almanac\.ts$/, 'SF sky and time', ['types', 'almanac', 'place-boot']],
  [/^games\/voxels-world\/places\/sf\/flight\/(?:craft|pads|pilot)\.ts$/, 'SF helicopter and helipads', ['types', 'flight-pads', 'flight-pilot', 'sf-placed-things']],
  [/^games\/voxels-world\/places\/sf\/roadwork\/rig\.ts$/, 'SF wrecking-ball rig preset and multi-body spawn orchestration (#2541)', ['types', 'roadwork-rig']],
  [/^games\/voxels-world\/places\/sf\/main\/(?:play-features|living-wiring)\.ts$/, 'getting into the courier car and out of it on foot (#2061)', ['types', 'north-beach']],
  [/^games\/voxels-world\/places\/sf\/(?:delivery|north-beach)/, 'SF delivery', ['types', 'north-beach', 'stunts-delivery-regressions', 'sf-north-beach']],
  [/^(?:engine\/page|games\/voxels-world\/places\/sf)\/(garages|garage-sites|garage-ui|paint|features\/garages)\.ts$/, 'the garages and the paint a car wears (#711): the bays, the work, its card, the respray', (m) => ['types', 'city', 'garages', 'save', ...[PART[m[1].replace('features/', '')]].flat()]],
  [/^games\/voxels-world\/places\/sf\/(?:features\/)?(?:heist|heist-ui|showroom)\.ts$/, 'the Marconi heist (#2359): the job, its showroom, the page feature and the thread', ['types', 'city', 'heist', 'auto-stores', 'garages']],
  [/^games\/voxels-world\/places\/sf\/(?:ad-boards\/|features\/ad-boards\.ts$)|^engine\/page\/(?:ad-paint|unlocks)\.ts$/, 'the AI billboards (#2450): the ads, where they stand, the hunt, their pictures, and what it earns', ['types', 'city', 'ad-boards', 'ui-gates', 'sf-placed-things']],
  [/^engine\/(page\/unlocks\.ts|test\/together-unlocks\.mjs)$/, 'what a player has earned, in a shared city too (#2450)', ['types', 'together-unlocks']],
  [/^(?:engine\/page\/jetpack(?:-pack)?\.ts|engine\/sf\/gear\/|engine\/sf\/weapons\/jetpack.*\.glb|games\/voxels-world\/places\/sf\/(?:features\/jetpack(?:-find)?|jetpack-kept)\.ts)/, 'the jetpack (#2451): its flight, the pack, and where it is found', ['types', 'jetpack', 'jetpack-find', 'sf-jetpack-find', 'sf-jetpack-flight']],
  [/^games\/voxels-world\/places\/sf\/noclip\.ts$/, 'the Enter bar noclip toggle', ['types', 'noclip-command']],
  [/^games\/voxels-world\/places\/sf\/features\/saved-seat\.ts$/, 'the Saved Seat on Tank Hill (#2378)', ['types', 'saved-seat', 'emotes', 'sf-saved-seat']],
  [/^(?:engine\/page|games\/voxels-world\/places\/sf)\/(auto-stores|auto-store-ui|showroom-light|features\/auto-stores)\.ts$/, 'the Auto Stores (#1088): their sites, buying, the free test drive, the showroom lights and card', ['types', 'city', 'auto-stores', 'auto-stores-card', 'save', 'garages', 'heist']],
  [/^games\/voxels-world\/places\/sf\/main\/physics-bridge\.ts$/, 'loose bodies and cars as the page draws them', ['types', 'even-car', 'timed-cars', 'frame-worker-fixes', 'main-structure', 'host-env', 'build-server-regressions', 'city', 'place-boot', 'lazy-passes', 'overlay-pass', 'racing-keys', ...REALM]],
  [/^games\/voxels-world\/places\/sf\/main\/frame-scene\.ts$/, 'per-frame scene passes, far jitter handoff, and water draw ordering', ['types', 'far-jitter', 'far-jitter-handoff', 'flight-pilot', 'build-server-regressions', 'city', 'place-boot', 'main-structure', 'lazy-passes', 'overlay-pass', 'racing-keys', ...REALM]],
  [/^games\/voxels-world\/places\/sf\/client\.ts$/, 'SF entry point and static --no-bundle module graph root (#3004)', ['types', 'runners', 'flight-pilot', 'build-server-regressions', 'city', 'place-boot', 'main-structure', 'lazy-passes', 'overlay-pass', 'racing-keys', ...REALM]],
  [/^games\/voxels-world\/(?:places|src)\//, 'game composition', ['types', 'flight-pilot', 'build-server-regressions', 'city', 'place-boot', 'main-structure', 'lazy-passes', 'overlay-pass', 'racing-keys', ...REALM]],
  [/^games\/voxels-world\//, 'Voxels.World runtime, catalog, biomes, and Place manifests (#1508, #1509)', ['types', 'place-boot', 'second-place']],
  [/^tools\/sculpted-cars\/.*understructure.*\.json$/, 'sculpted-car mechanical under-structure manifest (#2188)', ['vehicle-damage-understructure']],
  [/^tools\/sculpted-cars\/marconi_3\//, 'Marconi 3 wheel arches, badge, lighting and driving position (#2332)', ['marconi-3']],
  [/^scripts\/report-triage\.ts$/, 'the report triage, whose lists and trace summary the phone telemetry reads (#2883)', ['types', 'perf-mobile-telemetry-unit']],
  [/^(?!engine\/)/, 'outside the engine', []],
  [/^engine\/test\/(kit|all|changed|sf-suite)\.mjs$/, "the checks' own kit", EVERY],
  [/^engine\/test\/plugkit\.mjs$/, "the plugins' checks' kit (plugins/*/check.ts, which plugged runs)", ['plugkit', 'plugins', 'plugged']],
  [/^engine\/(page\/valet\/[^/]+\.webp|sf\/valet-(podium|portraits|fleet)\.ts|test\/fixtures\/valet-roles\/[^/]+\.png)$/, "the Valet's portraits and fleet portrait pipeline (#938, #1260)", ['valet-pipeline', 'valet-portraits', 'garage']],
  [/^engine\/(test\/style-c-anchors\.mjs|bay\/north-beach-shots\.ts)$/, 'SF camera pairs and anchor measurements', ['style-c-anchors']],
  [/^engine\/test\/style-c-city\.mjs$/, "Style C's far-tower shader checks (its frame checks read a capture: --png)", ['style-c-city']],
  [/^engine\/(page\/wall-surface\.ts|core\/src\/bay\/wall_planes\.rs|test\/style-c-finish\.mjs)$/, 'the smooth walls drawn over the voxels, and the shade under their trim (#1440)', ['types', 'style-c-finish', 'style-c-walls', 'far-wall-surface', 'surface-class', 'plaster-chrome', 'contrast-tuning', ...REALM]],
  [/^engine\/page\/material\/surface-class\.ts$/, 'textureless finishes and filtered joint relief (#2648)', ['types', 'surface-class', 'plaster-chrome', 'style-c-walls']],
  [/^engine\/test\/style-c-walls\.mjs$/, "Style C's wall colours near and far (its frame checks read a capture: --png)", ['style-c-walls']],
  [/^engine\/test\/clay-tone\.mjs$/, 'Clay & Powell dusk/day reference tone judge (its frame checks read captures: --dusk/--day) (#2648)', ['clay-tone']],
  [/^engine\/(?:page\/(?:far-cull|hiz-cull)\.ts|test\/(?:far-cull|far-hiz-pyramid)\.mjs)$/, "the far city's faces tested on the GPU and unified Reversed-Z Hi-Z pyramid (#2590, #2646; picture check needs a build: far-cull --gpu --dist)", ['types', 'perf-roofline-unit', 'far-cull', 'far-jitter', 'far-hiz-pyramid', 'far-draws', 'far-upload', 'first-use-warmup', 'render-graph', 'pipeline-chokepoint']],
  [/^engine\/test\/far-jitter\.mjs$/, 'shared Halton ndcJitter, stationary velocity cancellation, and far-cull/horizon parity in far.ts and far-cull.ts', ['types', 'wgsl-dawn-check', 'far-jitter', 'far-cull', 'far-bay-horizon']],
  [/^engine\/(page\/(decals|world-marks)\.ts|test\/(decal-boxes|bullet-carve-decals)\.mjs)$/, 'what shots, blasts and tyres leave on the world (#2590)', ['types', 'decal-boxes', 'bullet-carve-decals', 'night-racing-shade', 'pipeline-chokepoint', 'combat-v4-optics', 'feature-registry']],
  [/^engine\/(page\/edit-reactions\.ts|test\/far-exclusion\.mjs)$/, 'what a change of the world reaches: lamps, leaves, the skyline (#2580)', ['types', 'far-exclusion', 'shop-front']],
  [/^engine\/test\/far-bay-horizon\.mjs$/, 'the Bay horizon geometry (its SF frame check needs a build; run it with --gpu)', ['far-bay-horizon']],
  [/^engine\/test\/(lib\/walker\.ts|walk-stairs\.mjs)$/, 'somebody walked through a building, floor by floor (#2580)', ['walk-stairs']],
  [/^engine\/test\/([a-z0-9.-]+)\.mjs$/, "a check's own script, or a helper of the checks that import it", (m) => script(m[1])],
  [/^engine\/test\/(.+)$/, "data a check reads", (m) => readers(m[1])],
  [/^engine\/(?:eggs-look\.ts|page\/eggs-look(?:-css)?\.(?:ts|css))$/, "the eggs' player, line, windows and link form as hardware (#2288)", ['types', 'eggs-look']],
  [/^engine\/page\/(boards|boards-edit|banner-fleet|banner-eggs|eggs|eggs-pictures|logos|neon|first|explore|entry|boards-gate)\.ts$/, 'a module only the SF realm runs (the city page imports it, so it must still come up)', (m) => ['types', 'city', ...REALM, ...[PART[m[1]]].flat()]],
  [/^engine\/sf\/bundle\.ts$/, "the page's bundler, which the realm and the podium share", ['types', 'build-server-regressions', 'podium', ...REALM]],
  [/^engine\/(sf\/check-highway-grades\.ts|bay\/sf-way-levels\.json)$/, 'highway survey and detector prerequisites', ['highway-grades-options', 'kerbs']],
  [/^engine\/sf\/junctions\.ts$/, 'the junction graph the SF build folds for races', ['sf-junctions']],
  [/^engine\/sf\/races\//, "the races' courses and breakers", ['racing-core', 'racing-feature', 'racing-rivals', 'racing-ui', 'racing-breakers', 'racing-line', 'sf-junctions', 'sf-grid']],
  [/^engine\/sf\/(?:kerbs\.ts|sidewalk-widths\.(?:ts|json))$/, 'surveyed kerbs and sidewalk widths', ['kerbs', 'street', ...REALM]],
  [/^engine\/sf\/marks\.ts$/, "the road's marks, which the page server makes", EVERY],
  [/^engine\/page\/driver\.ts$/, 'starter keys and opening checkpoints', ['types', 'mack', 'save', 'garage', 'auto-stores', 'player-look']],
  [/^engine\/page\/player-look\.ts$/, 'which body a player wears (#2447)', ['types', 'player-look', 'save', 'face-chooser', 'face-settings', 'server-screens', 'together-chooser']],
  [/^engine\/(page\/(face-chooser\.ts|faces\/.*|realm-ui\/comfort\.ts)|test\/(face-chooser|face-settings|together-chooser)\.mjs)$/, 'the character chooser and its portraits (#2447)', ['types', 'face-chooser', 'face-settings', 'server-screens', 'together-chooser']],
  [/^engine\/(sf|page)\/intro\//, 'the opening chase and garage handoff', ['types', 'act-zero', 'mack', 'intro-route', 'intro-hud-rules']],
  [/^engine\/sf\/(places|brands|plazas)/, "neighborhood storefronts, parody brands and plazas", ['types', 'neighborhood', 'map-search', 'auto-stores', ...REALM]],
  // The registry is what every gate's test reads (wheels, parts, limits): a car's entry moving a gate's reading must run them.
  [/^engine\/sf\/(coarse-core|core-gate|husk-read)\.ts$/, "direct 10 cm coarse-core builder and output gate (#1213)", ['coarse-core']],
  [/^engine\/sf\/hero-vehicles\.ts$/, "the mesh cars' registry, which the gates and wheel checks read (#584)", ['types', 'coarse-core', 'mesh-car-wheels', 'source-gate', 'ref-identity', 'gates-oracle', 'gates-geometry', 'gates-geometry-2', 'gates-lights', 'workbench-tooling', 'workbench-determinism', 'street', ...REALM]],
  [/^engine\/sf\/(ship-cars|factory-car|vlod-read)\.ts$/, "restocking and pinning mesh and 5-tier sculpted cars into an SF release (#584, #1214, #1260, #2161)", ['ship-cars', 'podium', 'valet-pipeline', 'valet-portraits', 'valet-drive', 'garage']],
  [/^engine\/page\/valet\/[^/]+\.json$/, 'what the Valet delivers and how it drives (#1861)', ['valet-pipeline', 'valet-drive', 'garage', 'drive-lab', 'fleet-handling']],
  [/^engine\/(sf\/release|bay\/(test_)?panel_gate)\.py$/, 'staging a release again with new parts, the generated city among them (#2844)', ['release-restock', 'ship-cars']],
  [/^engine\/sf\/street-(frame|shots)(\.test)?\.ts$/, 'the street shots: the camera asked for and the one drawn (#3024)', ['types', 'street-frame-unit', 'street', ...REALM]],
  [/^engine\/sf\/(boards|heroes|street|cars|life|pilot-life|far|landmark|roof-profile)/, "the SF realm's build and data", (m) => ['street', ...REALM, ...[PART[m[1]]].flat()]],
  [/^engine\/(page\/sliced-upload\.ts|page\/sculpted-car-runtime\/(upload|residency)\.ts|test\/sliced-upload\.mjs)$/, 'car tiers written over frames, not in one task (#2269)', ['types', 'sliced-upload', 'car-read-ahead', 'sculpted-car-integration', 'sculpted-car-decode']],
  [/^engine\/(page\/sculpted-car-runtime\/read-ahead\.ts|test\/car-read-ahead\.mjs)$/, 'the next car decoded while one uploads (#2269)', ['types', 'car-read-ahead', 'sculpted-car-decode']],
  [/^engine\/(page\/(idle-worker|(mip-pictures|stored-bytes)(-worker)?)\.ts|test\/idle-worker\.mjs)$/, "a person's textures and the city's packs, made ready in a worker (#2590)", ['types', 'idle-worker', 'stream-packs', 'character-skin', 'character-dress']],
  [/^engine\/(page\/husk-residency\.ts|test\/husk-residency\.mjs)$/, 'which full mesh cars stay on the GPU (#1861)', ['types', 'car-read-ahead', 'husk-residency', 'phone-memory-bloat', 'husk-car', 'zero-voxel-cars', 'valet-drive']],
  [/^engine\/(page\/bay\/landmark-demand\.ts|test\/phone-memory-bloat\.mjs)$/, 'compact/on-demand landmarks and phone GPU/Wasm bloat guards (#2509)', ['types', 'phone-memory-bloat', 'phone-refit-oom', 'husk-residency', 'sculpted-car-decode', 'brickmap-bmd2']],
  [/^games\/voxels-world\/test\/phone-refit-oom\.ts$/, 'phone med orientation refit drain and GPU/Wasm budget guards (#2641)', ['types', 'phone-refit-oom', 'phone-memory-bloat', 'graphics-setup', 'overlay-pass', 'vehicle-refraction-pass']],
  [/^(engine\/sf\/(patrol-livery\.ts|cars\/patrol-door\.png)|kits\/test\/patrol-car\.mjs)$/, 'the marked patrol car: its livery and light bar (#1972)', ['patrol-car']],
  [/^engine\/page\/(car-paint|husk-car|husk-materials|husk-street|husk-view|sculpted-view|scene-color-copy)\.ts$/, "street mesh car paint, pass, workbench views, and vehicle glass refraction snapshot (#961, #1612, #2181, #2239)", ['types', 'husk-car', 'sculpted-car-decode', 'sculpted-car-lod', 'sculpted-car-layout', 'vehicle-damage-bridge', 'vehicle-damage-understructure', 'sculpted-car-damage-continuity', 'sculpted-car-living-continuity', 'sculpted-car-integration', 'vehicle-refraction-pass', 'zero-voxel-cars', 'husk-materials', 'env-probe-calibration']],
  [/^engine\/(page\/(vehicle-plates|vehicle-plate-(atlas|mesh)|vehicle-pbr-plate|plate-atlas-data)\.ts|factory\/plates\/.*|test\/license-plates\.mjs)$/, "license plates: what each car wears, and the plate's lettering, mesh and surface (#2326)", ['types', 'license-plates', 'sculpted-car-layout', 'sculpted-car-lod', 'wgsl-dawn-check']],
  [/^engine\/(page\/(sculpted-car-(manifest|decode|measure|worker|lod|release|rig|shader|runtime(?:\/[^/]+)?)|sculpted-view|vehicle-pbr-(compose|paint|interior|glass|wheels|lights)|vehicle-damage-(wgsl|map|bridge|panels|wheels|glass|understructure|tires))\.ts|test\/(sculpted-car-(decode|lod|layout|damage-continuity|integration)|vehicle-pbr-(paint|interior|glass|wheels|lights)|vehicle-damage-(bridge|crumple|panels|wheels|glass|understructure|tires)|crash-visible|crumple-winding)\.mjs|test\/rear-panel-lamps\.ts|test\/lib\/crumple-mirror\.ts)$/, "vehicle-agnostic sculpted-car 28-bone GPU layout, VLOD1 two-file streaming & dithered LOD, GLB loader, rig, modular PBR/damage WGSL composer, automotive paint, interior, glass, wheel/brake, and lighting/displays/weather PBR, canonical damage map, per-car crash-grid 3D texture bridge, breakaway panel articulation/retargeting & lamp failure, wheel buckling/detached rolling wheels, under-structure reveal/anchors/cabin survival coherence, shootable/deflatable tires, and full cross-track integration (#2161, #2162, #2163, #2166, #2168, #2177, #2178, #2179, #2180, #2182, #2183, #2184, #2185, #2186, #2187, #2188, #2189)", ['types', 'sculpted-car-decode', 'rear-panel-lamps', 'sculpted-car-lod', 'sculpted-car-layout', 'vehicle-damage-bridge', 'vehicle-damage-bridge-gpu', 'vehicle-damage-crumple', 'vehicle-damage-crumple-gpu', 'vehicle-damage-panels', 'crash-visible', 'crumple-winding', 'vehicle-damage-wheels', 'vehicle-damage-understructure', 'vehicle-damage-tires', 'sculpted-car-damage-continuity', 'sculpted-car-living-continuity', 'sculpted-wreck', 'sculpted-car-integration', 'sculpted-car-integration-gpu', 'license-plates', 'marconi-3', 'vehicle-pbr-paint', 'vehicle-pbr-interior', 'vehicle-pbr-glass', 'vehicle-pbr-wheels', 'vehicle-pbr-lights', 'husk-car', 'env-probe-calibration', 'wgsl-dawn-check']],
  [/^engine\/page\/crash-field\.ts$/, "what a crash does to a car: the recorded blows, the dent and the loosened panels (#584, #2590)", ['types', 'ffi-abi', 'crash-visible', 'crumple-winding', 'sculpted-car-layout', 'crash-cpu', 'crash-burst', 'deform', 'husk-car', 'vehicle-damage-bridge', 'vehicle-damage-crumple', 'vehicle-damage-glass', 'vehicle-damage-panels', 'vehicle-damage-understructure', 'vehicle-damage-snapshot', 'vehicle-bullet-glass', 'sculpted-car-damage-continuity', 'sculpted-car-living-continuity', 'sculpted-wreck', 'sculpted-car-integration', 'car-destruction', 'look-arrival', 'skin-clip', 'engine-fire-attach', 'combat-vehicle-hits']],
  [/^engine\/page\/cockpit\.ts$/, "first-person driver cockpit head inertia, windshield rain/wiper clip mask, and mirror views (#33, #2182)", ['types', 'vehicle-pbr-glass', 'drive-feedback', 'sound-audit']],
  [/^(engine\/page\/flip-back\.ts|kits\/vehicles\/living\/(flip|controller)\.ts|engine\/test\/flip-back\.mjs|kits\/test\/flip-wiring\.mjs)$/, 'putting a flipped car back on its wheels (#1738)', ['types', 'flip-back', 'flip-wiring']],
  [/^(games\/voxels-world\/places\/sf\/main\/hw-ui-owner\.ts|games\/voxels-world\/test\/hw-ui-owner\.mjs)$/, 'the SF page mounting the hardware UI behind the loader (#1736)', ['types', 'hw-ui-owner']],
  [/^(kits\/open-world\/street\/(car-detail|models-render)\.ts|kits\/test\/street-car-detail\.mjs|engine\/sf\/pilot\/current\.json)$/, 'which street cars ship a detailed exterior, and what drew each near car (#1679)', ['types', 'street-car-detail', 'marconi-3', 'zero-voxel-cars', 'sculpted-car-damage-continuity', 'sculpted-car-living-continuity']],
  [/^engine\/(sf\/character-(pack|dress|graft|facets|render|ao)\.ts|page\/(character-format|character-followers|character-materials|character-lighting|character-renderer|character-anim|character-graph|character-borrow|character-ik|characters|avatar-ctrl|avatar-api|sf-resident-roster|car-entry)\.ts|page\/studio\/characters-ext\.ts)$/, 'skinned animated character importer, format, animation graph & runtime, car-entry state machine, WebGPU renderer and Studio panel', ['reflected-people', 'types', 'character-materials', 'character-skin', 'character-donor', 'character-dress', 'character-motion', 'weapon-clearance', 'character-street', 'character-turns', 'motion-lab', 'landing-soles', 'character-graph', 'character-rise', 'character-fall', 'car-bailout', 'folk-rise', 'folk-off-car', 'car-entry-clips', 'car-entry', 'car-entry-pace', 'car-ways-in', 'character-gpu', 'character-shadow', 'character-look', 'people', 'person', 'phone-streaming-lifecycle', 'initial-character-preload', 'wgsl-dawn-check']],
  [/^(engine\/sf\/motion\/|kits\/characters\/motion-set\.ts$|kits\/test\/motion-set\.mjs$)/, 'the motion set a motion-matching player searches, its build and its reader', ['types', 'motion-set']],
  [/^engine\/sf\/characters\//, 'shipped skinned character packs and manifest', ['reflected-people', 'character-skin', 'character-donor', 'character-dress', 'motion-set', 'character-motion', 'character-street', 'character-turns', 'motion-lab', 'landing-soles', 'character-graph', 'character-rise', 'character-fall', 'car-bailout', 'folk-rise', 'folk-off-car', 'car-entry-clips', 'car-entry', 'car-entry-pace', 'car-ways-in', 'character-gpu', 'character-shadow', 'character-look', 'people']],
  [/^engine\/(page\/normal-oct\.ts|test\/normal-oct\.mjs)$/, "a car's octahedral normal map: its pack section, GPU upload and the lit shader's decode (#976)", ['types', 'normal-oct', 'husk-car', 'husk-materials', 'oracle-diff', 'wgsl-dawn-check']],
  [/^engine\/(sf\/oracle-diff\.ts|page\/oracle-glb\.ts)$/, 'the workbench diff oracle (bake against its source GLB)', ['types', 'oracle-diff', 'gates-oracle', 'workbench-tooling']],
  [/^engine\/sf\/(ref-identity\.ts|ref_identity\.py)$/, "the reference-identity check (do a car's photos show that car, #584)", ['ref-identity']],
  [/^engine\/sf\/gates\//, "the output gates and the car's scorecard (#584)", ['coarse-core', 'gates-oracle', 'gates-geometry', 'gates-geometry-2', 'gates-lights', 'workbench-determinism']],
  [/^engine\/sf\/lamp-mirror\.ts$/, "the lamp mirror check (#584)", ['lamp-mirror']],
  [/^engine\/sf\/(asset-masks|workbench)\.ts$/, 'semantic masks and warm workbench CLI', ['mesh-car-wheels', 'studio', 'workbench-daemon', 'workbench-tooling', 'workbench-determinism']],
  [/^engine\/sf\/(workbench-shots|workbench-suites|capture-pins|pose-diff)\.ts$/, "the workbench's shots and suites, and the pins a capture's manifest must carry (#584)", ['workbench-tooling', 'workbench-determinism', 'gates-lights']],
  [/^engine\/test\/workbench-determinism\.mjs$/, "the check that a workbench shot depends on the car and its spec alone", ['workbench-determinism']],
  [/^engine\/(heavy\.ts|test\/heavy-queue\.mjs)$/, "the machine's heavy-job queue", ['heavy-queue']],
  [/^engine\/test\/workbench-daemon\.mjs$/, "the workbench daemon's life (orphans, second daemons, stale code)", ['workbench-daemon']],
  [/^engine\/factory\/people\//, 'people from pictures: what the pack they make must hold (#2498)', ['character-dress']],
  [/^engine\/(?:page\/gtao\.ts|test\/contact-shadow-sun\.mjs)$/, 'ambient occlusion and contact shadows', ['types', 'contact-shadow-sun', 'pipeline-registry', 'wgsl-dawn-check', 'visual-v1-core', 'character-look']],
  [/^engine\/factory\/(?:sculpt\/|reference-views\.md$)/, 'local Blender sculpt inspection & reference workbook tools (#2153, #2154, #2234)', ['sculpt-refs', 'sculpt-prompts']],
  [/^engine\/sf\/(sketchfab-fetch\.ts|weapons\/)/, 'Sketchfab weapon importer, normalizer, and normalized GLB weapon packs (#1084)', ['sketchfab-fetch']],
  [/^engine\/(?:sf\/(?:source-fair|fair-(?:native|shape|topology))|test\/lib\/source-fair)\.ts$/, "source fairing and hero gates", ['source-fair', 'source-gate', 'workbench-tooling']],
  [/^engine\/sf\/glb-read\.ts$/, 'shared binary GLB v2 reader (source-fair, wheel-rim)', ['source-fair', 'wheel-pack']],
  [/^engine\/sf\/standing-out\.ts$/, 'shared mirror protrusion scan (car-detail, sculpt-cars)', ['car-detail', 'sculpt-cars']],
  [/^engine\/sf\/wheel-rim\.ts$/, 'shared alloy rim centre baker and triangle-soup reduction (wheel-pack)', ['wheel-pack']],
  [/^engine\/sf\/(road-surface(-fetch)?\.ts|road-surface-data\.json|road-marks-test\.ts)$/, 'SF street markings, lane geometry and source data', ['road-marks', 'street', ...REALM]],
  [/^engine\/sf\/place-rules\.ts$/, 'streamed WRL1/ARC1 place rules and compositional building traits (#1505, #2580)', ['core', 'place-rules-arc1', 'core-decoupling', 'ffi-abi', 'city-release']],
  [/^(engine\/(page\/(bay|realms|pillars-loop)\.ts|page\/bay\/(packs|manifest)\.ts|test\/snapshot-buildings\.mjs)|games\/voxels-world\/(places\/sf\/main\/tools-api\.ts|test\/bound-live-edits\.mjs))$/, 'saved edits, live rules and live cores on rebuilt buildings (#2580)', ['types', 'snapshot-buildings', 'bound-live-edits', 'stream-packs', 'sf-live-rules', 'city-release']],
  [/^engine\/sf\/build\.ts$/, 'the build of the city and its release', ['runners', 'placed-things', 'sf-placed-things', 'stream-packs', 'city-release']],
  [/^engine\/(page\/bay\/(packs|prepare|manifest|workers|worker-port)\.ts|page\/(offline|building-inputs)\.ts|sf\/landing\.ts|ground\.ts|world\.ts|serve\.ts|test\/(building-inputs\.mjs|lib\/bound-city\.ts))$/, 'the files and cores a rebuilt city is made of, on the page, in a server and in the build (#2580)', ['types', 'building-inputs', 'snapshot-buildings', 'bound-live-edits', 'stream-packs', 'world-packs', 'landing-folder', 'city-release']],
  [/^engine\/(sf\/far\/(test_\w+|bake)\.py|sf\/far\/pack\.ts|landing\/ina\/(matte|looks)\.py)$/, 'the far bake (#2580)', ['far-bake', 'far-ground']],
  [/^engine\/sf\/far\/codec\.ts$/, "the far tiles' own format (#2580)", ['far-ground', 'far-ground-own', 'far-houses', 'far-trees', 'far-delta']],
  [/^engine\/sf\/select-homes\.ts$/, 'the offline residential trial and its source and listing checks', ['select-homes']],
  [/^engine\/sf\/houses\.ts$/, 'whole-building records, selection and the SF build', ['select-homes', 'street', ...REALM]],
  [/^engine\/sf\//, "the SF realm's build and data", ['street', ...REALM]],
  [/^engine\/player\//, 'the static host and player', ['types', 'runners', ...REALM]],
  [/^engine\/(?:blocks|kit\/src)\//, 'the Voxelmorphism kit source and its stage, which the static player and SF realm carry (#3004)', ['types', 'runners', 'blocks', ...REALM]],
  [/^engine\/kit\//, 'the Voxelmorphism kit assets and tools, which the SF realm carries', ['types', 'blocks', ...REALM]],
  [/^engine\/landing\//, 'the landing', ['types']],
  [/^engine\/perf\/(?:ab|dist-guard)\.mjs$/, 'the A/B runner, and what it and the play gate refuse to measure (#2872)', ['types', 'runners', 'perf-ab', 'perf-mcp', 'play-gate-crash', 'play-verdict']],
  [/^engine\/perf\/(shader-audit|shader-lint)\.ts$/, 'an offline shader gate (#2883)', (m) => ['types', 'perf-' + m[1], 'perf-' + m[1] + '-unit', 'perf-ceilings-unit']],
  // A Perf Lab tool that nothing else in the Lab reads, or only the ones named. perf-ceilings-unit asks cli.mjs for every tool's --help.
  [/^engine\/perf\/(timeline|gpu-counters|mobile-telemetry|roofline|shader-qa)\.ts$/, 'one tool of the Perf Lab (#2883)', (m) => ['types', `perf-${m[1]}-unit`, 'perf-ceilings-unit']],
  [/^engine\/perf\/look-dev\.ts$/, 'the look-dev captures, whose PNG and colour maths shader-qa reads with (#2883)', ['types', 'perf-look-dev-unit', 'perf-shader-qa-unit', 'perf-ceilings-unit']],
  [/^engine\/perf\/frame-debug\.ts$/, "frame-lab's pixels, worklists and heatmaps (#2883)", ['types', 'perf-frame-debug-unit', 'perf-frame-unit']],
  [/^engine\/perf\/spirv-liveness(\.test)?\.ts$/, 'offline SPIR-V scalar liveness (#3004)', (m) => ['types', 'perf-liveness-unit', ...(m[1] ? [] : ['perf-ceilings-unit'])]],
  [/^engine\/perf\/sass-analyze\.ts$/, 'spills and instruction kinds in the driver\'s IR, which the shader tools read with (#2883)', ['types', 'perf-sass-analyze-unit', 'perf-isa-unit', 'perf-shader-audit-unit', 'perf-shader-lint-unit', 'perf-mcp']],
  [/^engine\/perf\/(timeline|gpu-counters|look-dev|shader-audit|mobile-telemetry|shader-lint|roofline|shader-qa|shader-hotswap|sass-analyze|frame-debug)\.test\.ts$/, "one Perf Lab tool's own check (#2883)", (m) => ['types', `perf-${m[1]}-unit`]],
  [/^engine\/perf\//, 'the Perf Lab (#2862)', ['types', 'perf-ab', 'perf-autopsy', 'perf-tape', 'perf-mcp', 'perf-frame-unit', 'perf-mem-unit', 'perf-isa-unit', 'perf-liveness-unit', 'perf-ceilings-unit', 'perf-damage-unit', 'perf-audio-unit', 'perf-readiness-unit', 'perf-sim-lab-unit', 'perf-sim-gate-unit', 'perf-timeline-unit', 'perf-gpu-counters-unit', 'perf-look-dev-unit', 'perf-shader-audit-unit', 'perf-mobile-telemetry-unit', 'perf-shader-lint-unit', 'perf-roofline-unit', 'perf-shader-qa-unit', 'perf-shader-hotswap-unit', 'perf-sass-analyze-unit', 'perf-frame-debug-unit']],
  [/^engine\/(?:page\/shader-hotswap(?:-classify)?|serve\/shader-hotswap)\.ts$/, 'the shader hot-swap of the local dev server and Studio (#2883)', ['types', 'perf-shader-hotswap-unit', 'studio']],
  [/^engine\/studio\/perf\.ts$/, 'the Perf Lab MCP tools', ['types', 'perf-mcp']],
  [/^engine\/studio\//, 'the in-game T3 Studio Bridge & Game-Use MCP server', ['studio', 'shader-studio', 'build-server-regressions', 'buffer-qa', 'motion-lab', 'perf-mcp']],
  [/^engine\/(podium\/|page\/podium(-ui)?\.ts$)/, 'the hosted Car Podium (voxels.world/studio)', ['types', 'podium']],
  [/^engine\/page\/workbench(-vehicle|-camera)?\.ts$/, 'generalized Asset Workbench & vehicle adapter', ['types', 'studio', 'workbench-determinism']],
  [/^engine\/runtime\//, 'the standalone App/Input/Pause HSM, SimClock, PlaceManifest and createEngine runtime (#1493, #1506, #1508)', ['types', 'runtime-hsm-clock', 'place-manifest', 'create-engine', 'place-boot', 'app-shell', 'input-stack', 'second-place', ...REALM]],
  [/^engine\/(render|build)\//, 'the Layer-1 engine rendering and standalone bundling surfaces (#1508)', ['types']],
  [/^kits\//, 'reusable Layer-2 engine kits (#1508)', ['types', 'place-boot', 'second-place']],
  [/^games\/sandbox\//, 'standalone Sandbox canary game (#1509)', ['types']],
  [/^engine\/page\/(app-shell|key-gate|studio-modes)\.ts$/, 'the Game ↔ Studio app shell (#1367), live Studio modes and key gate', ['types', 'app-shell', 'runtime-hsm-clock', 'settings-craft']],
  [/^engine\/page\/studio\//, 'the in-game T3 Studio client runtime & IDE', ['types', 'studio']],
  [/^engine\/(page\/(person-track|body-track|lateness|presence)\.ts|rules\/sampled\.ts)$/, 'where everyone else and the cars of a shared world are drawn, and when they were there (#2387)', ['types', 'player-hits', 'driver-hits', 'timed-people', 'timed-cars', 'emotes', 'people', 'shared', 'wire-compat']],
  [/^engine\/rules\//, 'world rules and NPC simulation logic', ['timed-people', 'world-pillars', 'whole', 'ghost', 'shoves', 'sees', 'brings', 'tough', 'course', 'rules', 'host-timing', 'blows-swap', 'able', 'mind', 'keys', 'sculpt-cars', 'ai-statetree', 'living-city-hybrid', 'witness-dispatch', 'world-living-city', 'sf-residents', 'social-ui', 'server-security', 'shared']],
  [/^engine\/bay\/recon\//, 'building reconstruction: offline tools with their own tests beside them, see their README', []],
  [/^engine\/make\//, 'maker pipeline, cells, rules guide, and models', ['make', 'maker-qa', 'place', 'placed', 'director', 'words', 'models', 'rulewrite', 'rule-check', 'drawn', 'drivable', 'fine', 'helper', 'kept', 'kept-car', 'plugins', 'ai-statetree', 'living-city-hybrid', 'world-living-city']],
  [/^engine\/plugins(\.ts|\/)/, 'plugin loader and bundled plugins', ['plugins', 'plugged', 'workshop', 'server-security']],
  [/^engine\/((world|ground|serve|server|serve\/world-(host|file))\.ts|(server|test\/world-packs)\.mjs)$/, 'the world worker receives every release pack, and a world stays on the buildings it was made on', ['world-packs']],
  [/^engine\/world\.ts$/, 'world process and protocol', ['emotes', 'timed-people', 'world-pillars', 'pillars-live', 'whole', 'ghost', 'sees', 'brings', 'tough', 'course', 'rules', 'realms', 'arrival', 'about', 'host-env', 'blows-swap', 'host-timing', 'plugins', 'plugged', 'able', 'mind', 'portal', 'said', 'taken', 'moves', 'step', 'shared', 'server-security', 'build-server-regressions', 'sf-residents', 'world-living-city', 'vehicle-damage-snapshot', 'server-mends']],
  [/^engine\/serve\.ts$/, 'page server and websocket bridge', ['pillars-live', 'about', 'host-env', 'host-timing', 'realms', 'arrival', 'server-security', 'build-server-regressions', 'studio', 'telemetry', 'shared', 'plugins', 'plugged', 'portal', 'blocks', 'vehicle-damage-snapshot', 'server-mends']],
  [/^(engine\/(rules\/(hits|shots|harm|passive)\.ts|page\/(fired|presence|act|figure-told|person)\.ts|test\/together-hurt\.mjs)|kits\/combat\/player-health\.ts|games\/voxels-world\/(test\/(player-hits|driver-hits|knocked-out)\.mjs|places\/sf\/main\/(friends-hit|knocked-out|combat-shared)\.ts))$/, 'players hurt each other in a shared world (#2447)', ['types', 'player-hits', 'driver-hits', 'knocked-out', 'weapon-shots', 'honest-place', 'wire-compat', 'together-hurt']],
  [/^(engine\/(rules\/(shots|shooting)\.ts|page\/fired\.ts|test\/together-blasts\.mjs)|games\/voxels-world\/test\/weapon-shots\.mjs|games\/voxels-world\/places\/sf\/main\/combat-(shared|vehicle-hits)\.ts)$/, 'weapons in a shared world (#2447)', ['types', 'weapon-shots', 'blast-reach', 'wire-compat', 'together-blasts']],
  [/^engine\/((mends|put-back|spared)\.ts|cell-boxes\.ts|serve\/mended\.ts|test\/(server|together|fold)-mends\.mjs)$/, 'a shared world mends itself (#2447)', ['types', 'server-mends', 'fold-mends', 'world-fold', 'anchor-zones', 'wire-compat', 'realms', 'together-mends']],
  [/^engine\/(serve\/(blast-reach|world-host|protocol)\.ts|test\/blast-reach\.mjs)$/, "what a visitor's asks may do to a shared world (#2447)", ['blast-reach', 'server-security', 'server-mends', 'fold-mends', 'wire-compat', 'shared']],
  [/^engine\/(serve\/(fold|world-file|world-host|protocol)\.ts|core\/src\/(ffi\/)?fold\.rs|test\/world-(fold|file)\.mjs)$/, "a world much was done to, and how soon a page is in it (#2447)", ['types', 'world-fold', 'world-file', 'fold-mends', 'server-mends', 'wire-compat', 'shared']],
  [/^engine\/((door|ping|server)\.ts|server\.mjs)$/, "a dedicated server's door, its pings and its command line (#526, #2386)", ['arrival', 'door-address', 'ping', 'server-security', 'wire-compat', 'newest-pose', 'door-silent', 'phrase', 'lobby-suite']],
  [/^engine\/(page\/(lobbies[a-z-]*|latency|join-link)\.ts|test\/server-screens\.mjs)$/, "the servers' screens, a friend's link and coming back (#2386)", ['server-screens', 'phrase-links', 'lobby-suite']],
  [/^(engine\/(page\/car-(climb|doors|seat-actor|entry|told)\.ts|test\/(car|together)-doors\.mjs)|games\/voxels-world\/(places\/sf\/main\/car-entry-runtime\.ts|test\/car-(entry|entry-pace|ways-in)\.mjs))$/, 'getting into a car and out of it by any door (#1279, #2447)', ['types', 'car-entry', 'car-entry-pace', 'car-ways-in', 'car-entry-clips', 'car-bailout', 'getting-out', 'car-doors', 'together-doors']],
  [/^engine\/(page\/presence\.ts|test\/(together\.mjs|lib\/together\.ts))$/, 'what people see of each other in a shared city (#2447)', ['types', 'together']],
  [/^engine\/(page\/(presence|figure-told|act)\.ts|rules\/figure\.ts|test\/(figure|together-figures)\.mjs)$/, 'the body and the doings of everyone else in a shared city (#2447)', ['types', 'figure', 'together-figures']],
  [/^engine\/(rules\/honest-place\.ts|page\/link\.ts|world\.ts|door\.ts|serve\/world-host\.ts|test\/(together-)?honest(-place)?\.mjs)$/, "how far a stranger's word of where they are is taken (#2460)", ['types', 'honest-place', 'server-security', 'newest-pose', 'wire-compat', 'together-honest']],
  [/^engine\/page\/weather\.ts$/, 'a sky that changes smoothly, and stays as the visit opened it (#450, #2504)', ['types', 'world-sky', 'sky-frame', 'span-fog', 'auto-stores', 'clock-hour']],
  [/^engine\/(serve\/sky\.ts|page\/(world-sky|shared-sky)\.ts|test\/(world-sky|together-sky)\.mjs)$/, 'the one sky of a shared city (#2447)', ['types', 'world-sky', 'together-sky']],
  [/^(engine\/rules\/car-seats\.ts|kits\/(vehicles\/living\/seats\.ts|test\/car-boarding\.mjs)|engine\/test\/(car|together)-seats\.mjs)$/, 'who sits where in a car, and riding together (#2447)', ['types', 'car-seats', 'car-boarding', 'get-in', 'enter-vehicle', 'server-security', 'host-timing', 'together-seats']],
  [/^engine\/(rules\/valet\.ts|serve\/valet\.ts|page\/(summon|living\/(parked|rims))\.ts|test\/((shared|together)-valet|valet-hill)\.mjs)$/, 'the valet, alone and in a shared world (#2447, #2496)', ['types', 'shared-valet', 'valet-hill', 'together-valet', 'valet-drive']],
  [/^(engine\/(page\/minimap\/(people|friends)\.ts|rules\/player-colour\.ts|test\/together-map\.mjs)|games\/voxels-world\/(places\/sf\/main\/map-people\.ts|test\/map-people\.mjs))$/, 'other players and the player\'s own car on the maps (#2447)', ['types', 'map-people', 'map-names', 'together-map']],
  [/^engine\/(page\/minimap\/(pick|search|overlays|helpers|state|system|types)\.ts|test\/map-names\.ts)$/, 'the corner map and the full map: what is drawn, and what a press on it picks (#3160)', ['types', 'map-names', 'map-search', 'map-people', 'minimap-glyphs', 'map-card', 'ad-boards', 'hud-ui']],
  [/^engine\/(page\/play-hud\/quick-menu|test\/clock-hour)\.ts$/, 'the quick menu, and the hour every clock says with none set (#3160)', ['types', 'clock-hour', 'play-hud', 'hud-ui']],
  [/^engine\/test\/together-evening\.mjs$/, 'an evening in a shared car (#2447)', ['together-evening']],
  [/^(engine\/(rules\/(passive|harm|blows)\.ts|page\/(passive|ghost-look)\.ts|core\/src\/bodies\/living\/spared_tests\.rs|test\/(together-)?passive\.mjs)|games\/voxels-world\/places\/sf\/main\/passive-mode\.ts)$/, 'passive mode, and who may hurt whom (#2447)', ['core', 'types', 'passive', 'server-security', 'wire-compat', 'weapon-shots', 'together-passive']],
  [/^engine\/ground\.ts$/, "what a dedicated server stands on: a release read from a folder or an address, and what is kept of it (#526, #2386)", ['follow-release', 'arrival', 'server-security', 'lobby-suite']],
  [/^engine\/about\.ts$/, 'server status and metadata', ['about', 'server-security']],
  [/^engine\/(mind\/|make\/alive\.ts$)/, 'resident minds and living-city bridge', ['mind', 'said', 'able', 'ai-statetree', 'living-city-hybrid', 'witness-dispatch', 'world-living-city']],
  [/^engine\/bay\/entrance_check\.ts$/, 'entrance preservation across two near-tile bakes', ['entrance-check']],
  [/^engine\/bay\/junction_graph\.py$/, 'the junction graph races route on, folded by the SF build', ['junction-graph', 'street-macro', 'sf-junctions']],
  [/^engine\/bay\/((test_)?(bake_city|building_forms)|building_masses|tower_sites|house_census)\.py$/, 'a generated building for every building of the city (#2580)', ['generated-city']],
  [/^engine\/bay\/[^/]+\.py$/, "the Bay's bake, run outside the checks", []],
  [/^engine\/shader\/(effect\.ts|examples\/blur\.(vxshader|json))$/, 'two-pass image preview', ['types', 'render-graph', 'shader-effect']],
  [/^engine\/shader\/preview\.ts$/, 'shared preview cache', ['types', 'shader-effect']],
  [/^engine\/shader\/material\.ts$/, 'offline shader material history', ['types', 'shader-compiler', 'shader-studio', 'shader-material']],
  [/^engine\/(?:shader\/surface\/wetness\.vxshader|page\/material\/wetness\.ts)$/, 'unified Lagarde porosity wetness shader and CPU mirror (#2648)', ['types', 'wetness', 'shader-compiler']],
  [/^engine\/shader\/surface\//, 'Phase 5 Pass 2 deferred surface .vxshader layers (#1767)', ['types', 'shader-compiler', 'phase5-surfaces-gpu', 'brickmap-paged', 'wgsl-dawn-check']],
  [/^engine\/shader\//, 'the bespoke shader language compiler, examples, and regression corpus (#1527)', ['types', 'perf-shader-lint-unit', 'shader-compiler', 'shader-studio', 'shader-material', 'shader-authoring', 'shader-gpu-parity', 'shader-fragment', 'shader-trials', 'shader-effect']],
  [/^engine\/page\/(paged-(bricks|runtime|worker|schedule|effects)|world(-dispatch|-ingest)?)\.ts$/, 'the paged world worker: bounded turns, watchdog and recovery (#1658/#1924)', ['types', 'brickmap-bmd2', 'paged-turns', 'paged-watchdog']],
  [/^engine\/page\/(paged-cascade-mips(-wgsl)?|deferred-surface-material)\.ts$/, 'Phase 5 GPU directional SGGX cascade mips and compiled .vxshader Pass 2 deferred surface module (#1767)', ['types', 'phase5-surfaces-gpu', 'brickmap-bmd2', 'brickmap-paged', 'wgsl-dawn-check']],
  [/^engine\/page\/(secondary-accel(-wgsl)?|secondary-rays(-wgsl)?|sharc-gi(-wgsl)?|phase6-gi)\.ts$/, 'Phase 6 wavefront secondary-ray sorting, 6-axis NAADF acceleration, and 32-bit WebGPU SHaRC / Split Radiance Cascades (#1768)', ['types', 'phase6-restir-march', 'restir-reprojection', 'wgsl-dawn-check']],
  [/^engine\/page\/dynamic-sbv(-desc|-wgsl)?\.ts$/, 'raytraced tile-binned Dynamic SBV rendering, 2-pass Hi-Z culling, pool-pressure LOD fallback, and moving sun shadows (#1776)', ['types', 'dynamic-sbv-abi', 'dynamic-sbv-gpu', 'phase4c-gpu', 'sun-walls', 'wgsl-dawn-check']],
  [/^games\/voxels-world\/places\/sf\/main\/physics-sbv-bridge\.ts$/, 'slabs of the paged world drawn on between two mover answers (#2268)', ['types', 'sbv-draw-ahead']],
  [/^engine\/page\/debris-shards\.ts$/, 'cosmetic 3D instanced chipped GPU debris shards with SurfaceAttr, sun shadows, L0/paged bounce & sub-pixel cull (#1778)', ['types', 'phase4c-gpu', 'wgsl-dawn-check']],
  [/^engine\/page\/ambient-air\.ts$/, 'camera-wrapped toroidal GPU ambient-life volumes (#1558)', ['types', 'wgsl-dawn-check', 'ambient-air']],
  [/^engine\/(page\/car-reflections\.ts|test\/car-reflections-opt\.mjs)$/, 'multi-tier player and traffic car reflections pass, the people in it (#3140), and the work it skips (#2646)', ['types', 'wgsl-dawn-check', 'car-reflections-opt', 'reflected-people', 'car-reflections', 'person-reflections', 'overlay-pass', 'quality-tier-matrix', 'pipeline-registry', 'pipeline-chokepoint']],
  [/^engine\/page\/(wind-field(-wgsl)?|cloth-banners)\.ts$/, '3D wind/shockwave compute field, swaying voxel trees, and dynamic cloth/wire physics (#1561)', ['types', 'wgsl-dawn-check', 'wind-living-world', 'catenary-wires']],
  [/^engine\/page\/(driving-optics|driving-vfx|racing\/racing-line)\.ts$/, 'high-speed driving & street-racing shaders (#1567)', ['types', 'wgsl-dawn-check', 'driving-v4-shaders', 'racing-core']],
  [/^engine\/page\/(atmosphere-optics|sdf-sculpt|smoke-grid|water|gpu-particles)\.ts$/, 'GPU compute fluids, visual debris shards, coastal atmosphere & 120 fps GPU SDF sculpting (#1568, #1778)', ['types', 'wgsl-dawn-check', 'gpu-particles', 'fluids-debris-sculpt-v4', 'phase4c-gpu', 'smoke-grid']],
  [/^engine\/page\/(street-furniture(-mesh|-view)?|street-names|street-sparks|wire-ties)\.ts$/, 'street lamps, stop signs, poles, the names on the corners and the sparks of a fallen one (#1450; driven into in the realm: sf-knock)', ['types', 'street-furniture', 'catenary-wires', 'wgsl-dawn-check', 'sf-knock']],
  [/^engine\/(page\/(fittings(-mesh|-view)?|fitting-wire)\.ts|test\/fittings-look\.mjs)$/, 'architectural fittings: wire, tiles, templates, instanced renderer, and Clay St look gate (#2647)', ['types', 'fittings-mesh', 'fittings', 'fittings-look-unit', 'fittings-look', 'wgsl-dawn-check', 'pipeline-registry', 'pipeline-chokepoint']],
  [/^engine\/(page\/street-tree(s|-atlas|-mesh|-view)\.ts|test\/street-tree-(atlas|look)\.mjs)$/, 'SF PBR tree atlas, tiles, leaf-card canopies, branched stems, concrete wells, instanced renderer, and Clay St look gate (#2647)', ['types', 'street-tree-atlas', 'street-tree-mesh', 'street-trees', 'street-tree-view', 'street-tree-look-unit', 'street-tree-look', 'tree-veil', 'wgsl-dawn-check', 'pipeline-registry', 'pipeline-chokepoint']],
  [/^engine\/(page\/tree-veil\.ts|test\/tree-veil\.mjs)$/, "the columns whose leaves a look from the eye passes, for the tree meshes drawn there (#2647)", ['types', 'tree-veil', 'street-tree-view', 'wgsl-dawn-check']],
  [/^engine\/page\/(wheels|people)\.ts$/, 'wheels and people pass (held props, canopies, shadows, plates), with per-frame motion vectors (#1682)', ['types', 'wgsl-dawn-check', 'temporal-velocity', 'people', 'people-night', 'portal', 'label-smear-gpu', 'wheel-lod', 'wheel-materials', 'wheel', 'brake-heat', 'mesh-car-wheels', 'wheel-steer-shown', 'ragdoll-live', 'upright', 'driving-v4-shaders', 'env-probe-calibration']],
  [/^engine\/test\/gi\.mjs$/, 'voxel GI and its denoiser on small rooms and a street seen at a slant (#2837)', ['gi']],
  [/^engine\/test\/gi-ground\.mjs$/, 'ground a little over the floor of a GI voxel is no block (#2580)', ['gi-ground']],
  [/^engine\/page\/(gi-world|gi|gi\/(inject|filters|sample|trace))\.ts$/, 'GI world sampling, slice injection, tracing and its denoiser (#1867, #2646, #2648)', ['types', 'gi', 'half-depth-float', 'gi-ground', 'gi-cascade-stride', 'gi-mass', 'gi-pane', 'gi-demand', 'gi-stall', 'rooms-gi', 'past-gi-light', 'wgsl-dawn-check']],
  [/^engine\/test\/past-gi-light\.mjs$/, 'walls keep their light past the reach of the voxel GI (#2580)', ['past-gi-light']],
  [/^engine\/(page\/march\/span\.ts|test\/span-deck\.mjs)$/, "a bridge's roadway laid smooth over its cells, and the lines painted on it (#2325)", ['types', 'span-deck', 'span-deck-gpu', 'span-light', 'span-light-gpu', 'span-fog', 'span-fog-gpu', 'wgsl-dawn-check', ...REALM]],
  [/^engine\/(page\/bridge-surface\.ts|core\/src\/bridges\.rs|test\/bridge-deck-surface\.mjs)$/, 'elevated freeway decks: straight lane lines, edge lines and barriers at any bearing (#2839)', ['core', 'types', 'bridge-deck-surface', 'march-vis-opt', 'vis-later', 'ffi-abi', 'wgsl-dawn-check']],
  [/^engine\/(page\/(road-surface|sidewalks)\.ts|core\/src\/road\.rs|test\/ground-surface\.mjs)$/, 'surveyed roads, sidewalks, and hard ground laid smooth over 10 cm cells (#2841)', ['core', 'types', 'ground-surface', 'march-vis-opt', 'vis-later', 'surface-class', 'ffi-abi', 'wgsl-dawn-check']],
  [/^engine\/(page\/(march\/span-light|span-glow)\.ts|test\/span-light\.mjs)$/, "a bridge's lamps, floodlights and red beacons by night, and their glow (#2325)", ['types', 'span-light', 'span-light-gpu', 'wgsl-dawn-check', ...REALM]],
  [/^engine\/(page\/span-fog\.ts|test\/span-fog\.mjs)$/, "the sea's fog in the Golden Gate, and the lamps' glow through it (#2325)", ['types', 'span-fog', 'span-fog-gpu', 'span-light', 'wgsl-dawn-check', ...REALM]],
  [/^engine\/page\/froxel-fog\.ts$/, 'volumetric froxel fog inject, integrate, and composite passes (#2883)', ['types', 'froxel-seam', 'fog-water-rooms', 'span-fog', 'span-fog-gpu', 'volumetric-bitmasks', 'driving-v4-shaders', 'fluids-debris-sculpt-v4', 'night-racing-shade', 'env-probe', 'reversed-z-depth', 'main-lighting', 'pillars-renderer', 'overlay-pass', 'render-pass-perf', 'warm-sweep', 'pipeline-registry', 'pipeline-chokepoint', 'first-use-warmup', 'wgsl-dawn-check', 'sf', 'sf-look', 'froxel-fog']],
  [/^engine\/page\/road-runoff\.ts$/, 'downhill road-runoff water compute pass (#2883)', ['types', 'road-runoff', 'ios-webkit-trackc-perf', 'shader-gpu-parity', 'warm-sweep', 'pipeline-registry', 'pipeline-chokepoint', 'first-use-warmup', 'wgsl-dawn-check']],
  [/^engine\/page\/volumetric-clouds\.ts$/, 'volumetric cloud occupancy, shadow, and raymarch passes (#2883)', ['types', 'volumetric-clouds-look', 'volumetric-bitmasks', 'fluids-debris-sculpt-v4', 'span-fog', 'span-fog-gpu', 'reversed-z-depth', 'render-pass-perf', 'warm-sweep', 'pipeline-registry', 'pipeline-chokepoint', 'first-use-warmup', 'wgsl-dawn-check', 'sf', 'sf-look', 'volumetric-clouds']],
  [/^engine\/(page\/march-shade\/track-c\.ts|test\/shared-upsample\.mjs)$/, "GTAO, GI, ReSTIR and split reflections read from half size in the shade, and the weights they share (#2646)", ['types', 'shared-upsample', 'surface-class', 'wetness', 'pipeline-registry', 'pipeline-chokepoint', 'wgsl-dawn-check', 'split-shade', 'restir-reprojection', 'gi-demand', 'shader-isa', ...REALM]],
  [/^engine\/(page\/march-trace\/(?:vis|core|refl|common)\.ts|page\/march-shade\/trace\.ts|test\/box-edge-walk\.mjs)$/, 'no walk of the cells passes what stands behind a box\'s edge (#2580)', ['types', 'box-edge-walk']],
  [/^engine\/page\/march\/(?:draw|pipelines|resources|lifecycle)\.ts$/, 'the passes the first trace is split into, and what each leaves to the next (#2580)', ['types', 'march-vis-opt', 'vis-later']],
  [/^engine\/(page\/march-trace\/(?:vis|core)\.ts|test\/march-vis-opt\.mjs)$/, 'primary visibility march, tree-veil hoist, analytic/projective flat-fill, and Morton edge compaction (#2646)', ['types', 'march-vis-opt', 'vis-later', 'tree-veil', 'cs-surface-gbuf', 'shade-tile-lists', 'surface-class', 'pipeline-registry', 'pipeline-chokepoint', 'wgsl-dawn-check', 'split-shade', 'skips', 'stream-reach', 'stream-unmade-frame', ...REALM]],
  [/^engine\/(page\/march-trace\/(?:refl|gbuffer)\.ts|test\/cs-surface-gbuf\.mjs)$/, 'half-res reflection classification, env probe, and cs_surface half G-buffer encoding (#2646)', ['types', 'cs-surface-gbuf', 'shade-tile-lists', 'half-depth-float', 'env-probe', 'pipeline-registry', 'pipeline-chokepoint', 'phone-memory-bloat', 'wgsl-dawn-check']],
  [/^engine\/page\/(restir(-lights|-spatial-wgsl|-wgsl)?|march\/draw-lighting)\.ts$/, "ReSTIR-DI many-light sampling, its scene denoiser and the history each keeps, and the march's GI and ReSTIR passes that write the shade's light layers (#1681, #1768; restir.mjs is its standalone check)", ['types', 'half-depth-float', 'wgsl-dawn-check', 'restir-reprojection', 'phase6-restir-march', 'device-lost-recovery']],
  [/^engine\/(page\/march-shade\/(?:shade-class|tile-lists|lamp-tiles)\.ts|test\/shade-(?:class-(?:census|gates|parity|pipelines)|tile-lists)\.mjs|test\/shade-lamp-tiles\.ts)$/, 'the five shading classes of a pixel, 16x16 disjoint tile lists, tiled class pipelines, tiled indirect drawing parity, what each compiles out and how they share out its tiles (#2646)', ['types', 'perf-frame-debug-unit', 'shade-class', 'shade-class-gates', 'shade-tile-lists', 'shade-lamp-tiles', 'shade-class-pipelines', 'shade-class-parity', 'shade-class-parity-gpu', 'dappled-leaf-shadow', 'cs-surface-gbuf', 'shared-upsample', 'pipeline-registry', 'pipeline-chokepoint', 'wgsl-dawn-check', 'split-shade']],
  [/^engine\/(page\/march-shade\/(?:sun-sky|lit-primary)\.ts|test\/dappled-leaf-shadow\.mjs)$/, 'sun/sky shading, primary lighting, and wind-synced canopy dappled leaf shadows (#2647)', ['types', 'past-gi-light', 'dappled-leaf-shadow', 'shade-class', 'shade-class-gates', 'shade-tile-lists', 'shade-lamp-tiles', 'shade-class-pipelines', 'shade-class-parity', 'shade-class-parity-gpu', 'plaster-chrome', 'shared-upsample', 'pipeline-registry', 'pipeline-chokepoint', 'wgsl-dawn-check', 'shadows', 'split-shade', ...REALM]],
  [/^engine\/(page\/(cabinet-signs|sign-slots|sign-paint)\.ts|test\/cabinet-signs\.mjs)$/, "where the storefronts' signs hang, how they are painted, and Chinatown's tall cabinets (#2504)", ['types', 'wgsl-dawn-check', 'cabinet-signs', 'sign-light', 'sign-words', 'storefront-slots', 'shop-props', 'neighborhood']],
  [/^engine\/(page\/(shop-(front|props|stream)|walkin-interiors|storefront-layout)\.ts|test\/shop-(front|props)\.mjs)$/, "shopfronts made of cells for shops with no name in the directory, and the rooms of the shops that have one (#1443)", ['types', 'shop-front', 'shop-props', 'shopfront-ends', 'walkin-offframe', 'pool-and-reach-bounds', 'house-rooms']],
  [/^engine\/(core\/src\/houses\/.+\.rs|page\/(house-surface|whole-houses)\.ts|test\/house-surface\.mjs)$/, "the buildings made whole from a style's rules, and their mouldings drawn on their own grid (#2580)", ['core', 'types', 'house-surface', 'house-lamps', 'house-rooms', 'select-homes', 'ffi-abi', 'wgsl-dawn-check']],
  [/^engine\/(page\/landmark-lamps\.ts|test\/house-lamps\.mjs)$/, 'the lamps in the rooms of a whole building, and a landmark\'s own (#2580, #2356)', ['types', 'house-lamps', 'anthropic-hq', 'light-budget']],
  [/^engine\/(page\/(shop-(joinery|shading)|joinery-damage|street-trim)\.ts|test\/(shopfront-ends|shop-front-blast)\.mjs)$/, "the trim, glass and rooms drawn on Style C shopfronts, how far their ends go back, what a blast leaves of them, and the rain on them (#1407, #2504, #2590, #2648)", ['types', 'wgsl-dawn-check', 'wetness', 'shopfront-light', 'shopfront-ends', 'shop-front', 'shop-front-blast', 'shop-light', 'shop-props', 'cabinet-signs', 'sign-light', 'temporal-velocity', 'building-damage']],
  [/^(engine\/(page\/shop-light\.ts|test\/shop-light\.mjs)|games\/voxels-world\/test\/shop-light-frame\.mjs)$/, "the warm light lit storefront glass throws on the pavement (#2648)", ['types', 'shop-light', 'shop-light-frame', 'light-budget']],
  [/^(engine\/(page\/sign-light\.ts|test\/sign-light\.mjs)|games\/voxels-world\/test\/sign-light-frame\.mjs)$/, "the light the street's lit signs throw on the road (#2504)", ['types', 'sign-light', 'sign-light-frame', 'light-budget']],
  [/^engine\/(page\/storefront-signs\.ts|test\/shopfront-light\.mjs)$/, 'storefront lettering, depth-gated GTAO/GI shading, and wall-relative motion (#1844, #2648)', ['types', 'wgsl-dawn-check', 'shopfront-light', 'cabinet-signs', 'sign-light', 'sign-words', 'storefront-slots', 'temporal-velocity']],
  [/^engine\/(test\/shader-isa(-lib|-parse)?\.mjs|shader-isa-baseline\.json)$/, "the Intel shader statistics gate, its reader and its baseline (#1880)", ['shader-isa-parse', 'shader-isa']],
  [/^engine\/page\/taa(-[a-z-]+)?\.ts$/, 'temporal reconstruction, camera motion, reactive surfaces and scale changes (#1844)', ['types', 'wgsl-dawn-check', 'shader-isa', 'tsr-motion', 'temporal-velocity', 'label-smear-gpu', 'governor-upscaler-gpu', 'postfx-themes', 'sf-look']],
  [/^engine\/page\/offline(-ui)?\.ts$/, 'keeping a Place, a race corridor and release updates on the device (#1623)', ['types', 'stream-r5', 'stream-r3', 'settings-craft']],
  [/^engine\/(page\/build-skew\.ts|test\/build-skew\.mjs)$/, 'telling a player their build is no longer live when a lazy chunk will not load (#1732)', ['types', 'runners', 'build-skew']],
  [/^engine\/page\/(input|hud)\.ts$|^games\/voxels-world\/(places\/sf\/main\/(recovery|knocked-out)|test\/wasted-keys)\.ts$/, 'whatever is pressed while the player recovers, they walk on afterwards (#3322)', ['types', 'player-recovery', 'knocked-out', 'input-stack', 'wasted-keys']],
  [/^engine\/page\/(input|hud|entry|minimap\/world-map)\.ts$|^engine\/test\/look-on-arrival\.ts$/, 'mouse look on arrival, pointer capture cue, and the full map (#2061, #3160)', ['types', 'look-on-arrival', 'entry-explore', 'input-stack', 'hud-ui', 'map-names', 'map-card']],
  [/^engine\/page\/(emotes|moves|play-hud\/emote-wheel)\.ts$/, "the moves there are, the player's emotes and their wheel (#1968)", ['types', 'emotes', 'moves', 'character-motion', 'keys', 'ui-gates', ...REALM]],
  [/^engine\/page\/anomalies\.ts$/, "the names of the core's ring of causes (#2883)", ['types', 'ffi-abi', 'perf-damage-unit', 'perf-sim-lab-unit', 'perf-timeline-unit']],
  [/^engine\/page\/(mover|worker-messages|step-budget|step-stats)\.ts$/, 'the worker that moves what is loose, how much time a step of it takes and what it says it was slow at (#1924)', ['types', 'perf-timeline-unit', 'mover-pace', 'foot-late', 'city-demolition', 'step-stats', 'frame-worker-fixes', 'mover-memory-soak', 'worker-resilience', 'wrecker-worker', 'rotorcraft-worker', ...REALM]],
  [/^engine\/(page\/hw-ui\/wgsl\/(panel|bindings)\.ts|test\/(hud-glass\.mjs|lib\/glass-stage\.ts))$/, "the glass of the HUD in play on the hardware pass, and the live picture its checks and the wheel's stand on (#2437)", ['types', 'hud-glass', 'wheel-glass', 'hw-ui-gpu', 'hw-ui-budget', 'wgsl-dawn-check']],
  [/^engine\/(page\/(radial|hw-ui\/(wheel-shape|wgsl\/wheel))\.ts|test\/wheel-glass\.mjs)$/, "the radial wheel: its shape, its own SVG, and its glass on the hardware pass (#2414)", ['types', 'wheel-glass', 'weapon-wheel', 'onfoot-radial-craft', 'hw-ui-gpu', 'hw-ui-budget', 'emotes', 'ui-gates']],
  [/^(engine\/page\/swim\.ts|games\/voxels-world\/test\/swim\.mjs)$/, 'swimming, breath and climbing out of the sea (#2372)', ['types', 'swim', 'traverse', 'emotes', 'jetpack']],
  [/^engine\/page\/traverse\.ts$/, 'going over, up and across what stands in the way on foot (#2498)', ['types', 'swim', 'traverse', 'traverse-streets', 'traversal-clips', 'person-camera', 'person-camera-course', 'figure']],
  [/^engine\/(page\/told\.ts|test\/even-car\.mjs)$/, 'the records the core tells the page of, and how evenly a car is drawn from them (#2590)', ['types', 'even-car', 'ffi-abi', 'wire-compat', 'foot-late', 'person-camera', 'person-camera-course', 'shoves', 'timed-cars', 'frame-worker-fixes']],
  [/^(engine\/page\/ragdoll-(pedestrian|live)\.ts|games\/voxels-world\/(places\/sf\/main\/combat-knockback\.ts|test\/roll-people\.mjs)|kits\/test\/ragdoll-pedestrian\.mjs)$/, 'a thrown body among the people of a street (#2590)', ['types', 'ragdoll-pedestrian', 'roll-people', 'ragdoll-live', 'car-bailout', 'folk-rise', 'folk-off-car']],
  [/^engine\/(page\/step-round\.ts|test\/run-round\.mjs)$/, 'round something small in the way at a run (#2590)', ['types', 'run-round', 'person-pace', 'foot-late', 'traverse', 'cpu-steer-budget']],
  [/^engine\/page\/(person|eye)\.ts$/, 'a person on foot, the eye behind them and what keeps every eye out of walls (#1924)', ['types', 'near-eye', 'near-eye-page', 'swim', 'emotes', 'shoves', 'person-pace', 'person-slope', 'run-round', 'walk-stairs', 'traverse', 'jetpack', 'foot-late', 'person-camera', 'person-camera-course', 'person', 'drive-cam', 'getting-out', 'car-entry', 'car-entry-pace', 'car-ways-in', 'cpu-steer-budget', 'riding', ...REALM]],
  [/^engine\/page\//, 'the page, which every check that opens it runs', EVERY],
  [/^engine\/(package(-lock)?|tsconfig)\.json$/, "the engine's packages and settings", EVERY],
  // Parts of the core few things call (#2872). Each names `core` (every Rust test), the ABI, and the checks that call its
  // exports. What the rest of the core is built on (lib.rs, abi_check.rs, ffi/mod.rs, kinds, paged, bay) runs everything.
  [/^engine\/core\/src\/(?:ffi\/)?acoustics\.rs$/, 'how sound reaches the ear through walls, in the core', ['core', 'types', 'ffi-abi', 'acoustics', 'sound', 'sounded', 'follows', 'perf-tape', 'iphone-perf-fixes']],
  [/^engine\/core\/src\/(?:ffi\/nav\.rs|nav\/.+\.rs)$/, "the core's walkable tiles, paths, flow and crowd", NAV],
  [/^engine\/core\/src\/(?:bin\/sim_lab|bodies\/sim_scenarios)\.rs$/, "the native demolition scenarios (#2883): offline, nothing a page calls", ['core', 'types', 'perf-sim-lab-unit', 'perf-sim-gate-unit', 'perf-sim-gate']],
  [/^engine\/core\/src\/(?:bodies\/.+|ffi\/bodies|ffi\/living)\.rs$/, "the core's bodies: rubble, blasts, cars and people that move", BODIES],
  [/^engine\/core\//, 'the core, under everything', EVERY],
]
/** The scripts that check one part of the SF realm more closely, by what the part is called. Not part of `npm run sf`. */
const PART = { boards: ['sf-placed-things', 'sf-boards', 'sf-logos', 'banner-fleet', 'neon'], 'boards-gate': ['boards-gate', 'sf-boards-gate', 'sf-boards', 'sf-logos'], neon: ['neon', 'sf-boards', 'sf-explore'], 'boards-edit': 'sf-boards', 'banner-fleet': ['banner-fleet', 'sf-boards', 'sf-eggs'], 'banner-eggs': ['banner-fleet', 'sf-eggs'], eggs: 'sf-eggs', 'eggs-pictures': 'sf-eggs', logos: ['sf-boards', 'sf-logos'], first: ['sf-explore', 'sf-sky'], explore: ['entry-explore', 'sf-explore'], entry: ['entry-explore', 'sf-entry', 'sf-explore', 'sf-arrival', 'arrival-ready'], homecoming: ['homecoming', 'sf-arrival', 'arrival-ready'], garages: ['garages', 'sf-garage', 'sf-garage-doors'], 'garage-sites': 'sf-garage-doors', 'garage-ui': 'sf-garage', paint: ['garages', 'podium', 'sf-garage'], heroes: ['sf-towers', 'landmark-audit'], landmark: ['sf-towers', 'landmark-audit'], 'roof-profile': 'landmark-audit', far: ['sf-towers', 'far-ground', 'far-houses', 'far-coarse', 'far-trees', 'far-ground-own', 'city-release'], street: 'sf-life', cars: ['sf-life', 'sculpt-cars', 'smooth-cars', 'made-cars'], life: 'sf-life', 'pilot-life': 'sf-life' }

/**
 * Engine, kit and game test scripts intentionally outside all three runners, with a kind and reason for each.
 * runners.test.mjs checks the top-level scripts, nested unit scripts and other .test.mjs files against this list.
 * An entry is for a script of engine/test/ unless `dir` names its folder, and excuses no script of that name elsewhere.
 */
export const OUTSIDE_RUNNERS = {
  // Runners
  'all.mjs': { kind: 'runner', reason: 'engine check runner (npm --prefix engine run check)' },
  'changed.mjs': { kind: 'runner', reason: 'changed-file to check mapper imported by runners' },
  'sf-brick-fixture.mjs': { kind: 'helper', reason: 'surveyed SF test street shared by brickmap-paged, brickmap-predict, sf-dive and sbv-hit' },
  'sf-overlay.mjs': { kind: 'helper', reason: 'shared live TS-stripping SF overlay server imported by test/drive-smooth.mjs and studio/game-hub.ts' },
  'sf-suite.mjs': { kind: 'runner', reason: 'SF realm suite runner (npm --prefix engine run sf)' },
  'lobby-suite.mjs': { kind: 'runner', reason: 'lobby suite runner (npm --prefix engine run lobby)' },
  'cold-boot.mjs': { kind: 'runner', reason: 'first-visit timer run by hand on a built or deployed city (#2385); cold-boot.test.mjs checks its arithmetic' },
  // Helpers imported by checks
  'tooling-guards.test.mjs': { kind: 'helper', reason: 'the tooling guards of #2872, run by the `runners` check, which imports it' },
  'ears.mjs': { kind: 'helper', reason: 'audio measurement helper imported by sound checks' },
  'gpu-watch.mjs': { kind: 'helper', reason: 'WebGPU device-loss probe imported by SF checks' },
  'playtest-action-slice-lib.mjs': { kind: 'helper', reason: 'the Action Slice 1 telemetry analyzer (#1924), imported by playtest-action-slice.mjs and playtest-action-slice-unit.mjs' },
  'playtest-action-slice-page.mjs': { kind: 'helper', reason: 'what the Action Slice 1 runner (#1924) does in the page, imported by playtest-action-slice.mjs and playtest-action-slice-unit.mjs' },
  'playtest-virtual-clock.mjs': { kind: 'helper', reason: 'the made-up clock the in-page drivers of the playtests (#1924) run on in their unit tests' },
  'playtest-slice2-lib.mjs': { kind: 'helper', reason: 'the Gameplay Slice 2 telemetry analyzer (#1924), imported by playtest-slice2.mjs and playtest-slice2-unit.mjs' },
  'playtest-slice2-page.mjs': { kind: 'helper', reason: 'what the Gameplay Slice 2 runner (#1924) does in the page, imported by playtest-slice2.mjs and playtest-slice2-unit.mjs' },
    'shader-isa-lib.mjs': { kind: 'helper', reason: 'Mesa shader-statistics parser and gate imported by shader-isa.mjs and shader-isa-parse.mjs (#1880)' },
  'driveway.mjs': { dir: 'kits/test', kind: 'helper', reason: 'a headless stretch of street with a real core and one car, imported by ped-yield-car.mjs and folk-rise.mjs (#1405)' },
  'demolition-sites.mjs': { kind: 'helper', reason: 'generated SF rocket targets and firing driver shared by play-gate and demolition-core' },
  'demolition-memory.mjs': { kind: 'sf-closer', reason: 'phone memory during and 30 seconds after a 50-rocket volley in generated SF (#1924)' },
  'demolition-core.mjs': { kind: 'sf-closer', reason: 'fixed-clock 50-impact structural replay against generated SF and the release core (#1924)' },
  'bay-pack.mjs': { kind: 'helper', reason: 'the made-up Bay pack imported by mover-memory-soak.mjs and city-demolition.mjs' },
  'kit.mjs': { kind: 'helper', reason: 'shared server, browser, GPU turn lease, and CLI helper' },
  'webkit-response.mjs': { kind: 'helper', reason: "WebKit's buffer-keeping Response for Node checks, imported by network-opt.mjs and phone-streaming-lifecycle.mjs" },
  'stream-sim.mjs': { kind: 'helper', reason: 'the stream simulator (#704), imported by stream-at-speed.mjs and run by hand for speed sweeps' },
  'lobby.mjs': { kind: 'helper', reason: 'WebRTC lobby wire client helper imported by lobby checks' },
  'mind-cases.mjs': { kind: 'helper', reason: 'conversation fixtures imported by test/mind.mjs' },
  'young-bytes.mjs': { kind: 'helper', reason: 'young-generation byte counter and positive control imported by allocation probes' },
  'phone-memory.mjs': { kind: 'helper', reason: 'shared CDP memory sampler imported by SF soak checks' },
  'phrasings.mjs': { kind: 'helper', reason: 'phrasing fixtures imported by test/words.mjs' },
  'plugkit.mjs': { kind: 'helper', reason: 'plugin check harness imported by plugins/*/check.ts' },
  'providers.mjs': { kind: 'helper', reason: 'mocked model provider routes imported by test/models.mjs' },
  'rows.mjs': { kind: 'helper', reason: 'reference board fixtures imported by test/versus.mjs' },
  'sf-towers.mjs': { kind: 'helper', reason: 'SF tower projection helper imported by SF sign checks' },
  'smooth-shapes.mjs': { kind: 'helper', reason: 'synthetic voxel shapes imported by test/smooth-cars.mjs' },
  'soak-faults.mjs': { kind: 'helper', reason: 'shared soak anomaly fault gate imported by drive-soak, chaos-soak, and sleep-watch' },
  'intro-deck.mjs': { kind: 'helper', reason: "whether the intro's pack keeps to the ramp's deck, judged from samples, imported by test/sf-intro-chase.mjs (held without a GPU by test/intro-chase.mjs)" },
  'intro-sim.mjs': { dir: 'games/voxels-world/test', kind: 'helper', reason: 'the opening chase run with no GPU over a stand-in street, imported by games/voxels-world/test/intro-chase.mjs and intro-pacing.mjs' },
  'intro-hud.mjs': { kind: 'helper', reason: "the intro chase's HUD faults read from the live page, imported by test/sf-intro-chase.mjs (its judge: test/intro-hud-rules.mjs)" },
  'realm-ui-source.mjs': { kind: 'helper', reason: 'shared realm-ui source reader imported by settings, fov, hud-style-reads, driving-hud, hw-ui-gpu, and runtime-hsm-clock checks' },
  'webkit.mjs': { kind: 'helper', reason: 'macOS WebKit host wrapper imported by test/webkit-footprint.mjs' },
  // Closer SF realm checks (require built dist-sf or live deploy; run directly by name)
  'landing-front.mjs': { kind: 'sf-closer', reason: 'zahynailo.dev at / end to end: the live city against its still at three shapes, its links, requests, a chosen sky, a lost device, the plain fallbacks, the map-first realm (#708, #2288; needs a site build with the landing laid over it)' },
  'landing-weight.mjs': { kind: 'sf-closer', reason: 'first-view cost measurement: wire, heap, wasm and GPU memory of the realm (#708; needs a built folder)' },
  'load-metrics.mjs': { kind: 'sf-closer', reason: 'page and game loading metrics harness: Web Vitals, engine boot stages, wire bytes, duplicates, and warm repeat (needs a built SF folder)' },
  'crash-lab.mjs': { kind: 'sf-closer', reason: 'prints how much speed the launch cars keep along the walls of the real Clay St (#2590; needs a built SF folder); core/src/bodies/tests/knocks.rs is its check' },
  'car-lights.mjs': { kind: 'sf-closer', reason: 'standalone SF vehicle lighting WebGPU check (needs dist-sf)' },
  'far-handover.mjs': { kind: 'sf-closer', reason: 'the far handover from 110 m up is a cross-fade TAA blends, not a checker or a line, and costs under a frame (#1657; built SF, GPU, a few minutes)' },
  'march-cuts.mjs': { kind: 'sf-closer', reason: "the march's per-pixel cuts change what a frame costs and not what it shows: the same picture and fewer steps with each switched off through march.reshade (#704; needs a built SF folder of this checkout, GPU, a minute)" },
  'phone-street-evict.mjs': { kind: 'sf-closer', reason: 'standalone SF phone kerb-car eviction check (needs dist-sf)' },
  'sf-free-roam.mjs': { dir: 'games/voxels-world/test', kind: 'sf-closer', reason: 'street dares, timber, driving records and retries in a built solo SF realm' },
  'sf-north-beach.mjs': { dir: 'games/voxels-world/test', kind: 'sf-closer', reason: 'North Beach run through the real square with breakable boards, delivery, personal best, upgrade and replay, and with --foot getting out of the car on foot (built SF, WebGPU)' },
  'sf-act-zero.mjs': { dir: 'games/voxels-world/test', kind: 'sf-closer', reason: 'The whole intro in the loaded city, from the Bay Bridge to Mack, Valet and North Beach (built SF, WebGPU)' },
  'sf-intro-play.mjs': { dir: 'games/voxels-world/test', kind: 'sf-closer', reason: 'the opening played with the keyboard in normal traffic, with its prompts as the only guide: first run, a messy one and a replay (built SF, WebGPU, minutes)' },
  'sf-intro-chase.mjs': { dir: 'games/voxels-world/test', kind: 'sf-closer', reason: "the intro's chase driven in a built SF realm (GPU, minutes): the pack, the handover, the roadblock, the escape and the HUD over it (test/intro-hud.mjs)" },
  'sf-intro-route.mjs': { dir: 'games/voxels-world/test', kind: 'sf-closer', reason: "the intro chase's road surveyed and driven end to end in a built SF realm (GPU, minutes); its detectors are imported by test/intro-route.mjs" },
  'sf-knock.mjs': { kind: 'sf-closer', reason: 'a car against street lamps, a stop sign and wooden poles in a built SF realm (#1450): what falls, what stands, the arcs and their light (GPU, needs dist-sf, a few minutes)' },
  'sf-boards.mjs': { kind: 'sf-closer', reason: 'closer SF billboards and banner plane check (needs dist-sf)' },
  'sf-boards-gate.mjs': { kind: 'sf-closer', reason: 'the game draws no rooftop boards and no board code, ?boards=1 does (#1043; needs dist-sf, GPU)' },
  'day-street.mjs': { kind: 'sf-closer', reason: 'a street by day in real frames: the road in shade is not black and the distant towers are not burnt out (#2569, #2571; built SF, GPU, two minutes)' },
  'sf-connect.mjs': { kind: 'sf-closer', reason: 'closer SF visitor AI connection check (needs dist-sf)' },
  'sf-device-loss.mjs': { kind: 'sf-closer', reason: 'repeated SF boot stress check for WebGPU device loss (needs dist-sf)' },
  'sf-lost.mjs': { kind: 'sf-closer', reason: 'closer SF GPU device-loss modal dialog check (needs dist-sf)' },
  'sf-drive-touch.mjs': { kind: 'sf-closer', reason: 'closer SF touch driving schemes check (needs dist-sf)' },
  'sf-eggs.mjs': { kind: 'sf-closer', reason: 'closer SF easter eggs check (needs dist-sf)' },
  'sf-entry.mjs': { kind: 'sf-closer', reason: 'closer SF 3D map picker and optical dive check (needs dist-sf)' },
  'arrival-ready.mjs': { kind: 'sf-closer', reason: 'the arrival opened cold as a player opens it: the loader stays up until the game is playable, no stall over the drops or the first 5 s down, W answers within 1 s (needs dist-sf, GPU)' },
  'sf-arrival.mjs': { kind: 'sf-closer', reason: 'closer SF arrival check: the map over downtown, the drops, the seat and the last car (#711, needs dist-sf)' },
  'sf-garage.mjs': { kind: 'sf-closer', reason: 'closer SF garage check: the K3 delivered through the door, mended, resprayed, the paint saved and worn again after a reload, then a second garage driven into (#711, #733, needs dist-sf)' },
  'sf-garage-doors.mjs': { dir: 'games/voxels-world/test', kind: 'sf-closer', reason: 'every SF garage\'s bay fitted in the release tiles: each door drivable once cut, a planted block found, the list the page opens (#733, needs dist-sf)' },
  'sf-showroom.mjs': { dir: 'games/voxels-world/test', kind: 'sf-closer', reason: 'the Marconi showroom fitted in the release tiles and the gold car driven out through its glass by the core (#2359, needs dist-sf)' },
  'sf-heist.mjs': { dir: 'games/voxels-world/test', kind: 'sf-closer', reason: 'the Marconi heist played in the page with real keys, from the call to the pay (#2359, needs dist-sf, GPU)' },
  'sf-explore.mjs': { kind: 'sf-closer', reason: 'closer SF explore entry/return check (needs dist-sf)' },
  'sf-hud.mjs': { kind: 'sf-closer', reason: 'closer SF HUD layout and safe-area check across 3 viewports (needs dist-sf, exclusive GPU)' },
  'sf-race-hud.mjs': { kind: 'sf-closer', reason: 'closer SF race HUD check: the race plates against the free-roam HUD, and what Position and Lap say (needs dist-sf)' },
  'sf-leaving.mjs': { kind: 'sf-closer', reason: 'closer SF external logo leaving card check (needs dist-sf)' },
  'sf-life.mjs': { kind: 'sf-closer', reason: 'closer SF street life check (needs dist-sf)' },
  'sf-live.mjs': { kind: 'sf-closer', reason: 'post-deploy live check against voxels.world (needs network/live deploy)' },
  'sf-lockers.mjs': { kind: 'sf-closer', reason: 'closer SF egg lockers check (needs dist-sf)' },
  'sf-logos.mjs': { kind: 'sf-closer', reason: 'closer SF skyline logo readability check (needs dist-sf)' },
  'sf-make.mjs': { kind: 'sf-closer', reason: 'closer SF in-page making check (needs dist-sf)' },
  'sf-map.mjs': { kind: 'sf-closer', reason: 'closer SF 3D minimap and GPS navigation check (needs dist-sf)' },
  'sf-modes.mjs': { dir: 'games/voxels-world/test', kind: 'sf-closer', reason: 'closer SF sky modes check (needs dist-sf)' },
  'sf-neighborhood.mjs': { kind: 'sf-closer', reason: 'closer SF neighborhood character check (needs dist-sf)' },
  'sf-phone.mjs': { kind: 'sf-closer', reason: 'macOS Safari/WebKit phone check (macOS-only, needs dist-sf)' },
  'sf-sky.mjs': { kind: 'sf-closer', reason: 'closer SF settings gear and sky panel check (needs dist-sf)' },
  'sf-type.mjs': { kind: 'sf-closer', reason: 'closer SF typeface rendering check (needs dist-sf)' },
  'sf-window-fx.mjs': { kind: 'sf-closer', reason: 'closer SF drone window effects check (needs dist-sf)' },
  'shared-sf.mjs': { kind: 'sf-closer', reason: 'closer shared-world SF server check (needs dist-sf)' },
  'shared-sf-slow.mjs': { kind: 'sf-closer', reason: 'closer slow-host shared-world SF check (needs dist-sf)' },
  'youtube-skyline.mjs': { kind: 'sf-closer', reason: 'closer SF skyscraper YouTube player check (needs dist-sf)' },
  // Standalone GPU / static-player checks (run directly on a GPU host)
  'avbd-rubble.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU compute check for avbd-rubble.ts' },
  'dynamic-shadows.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU check for dynamic-shadows.ts' },
  'froxel-fog.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU check for froxel-fog.ts' },
  'gpu-particles.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU check for gpu-particles.ts' },
  'gtao.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU check for gtao.ts' },
  'hitch-fixes-page.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU hitch regression check' },
  'lights-cluster.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU check for lights-cluster.ts' },
  'lights-cluster-live.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU check for dual-backend lights.ts' },
  'podium-controls.mjs': { kind: 'gpu-standalone', reason: 'touch and keyboard controls in a packaged showroom, requires its URL' },
  'podium-lamps.mjs': { kind: 'gpu-standalone', reason: 'fixed-camera paint and mirror pixel checks on a packaged Interceptor podium' },
  'podium-visit.mjs': { kind: 'gpu-standalone', reason: 'preload and switch real cars in a packaged showroom, requires its URL' },
  'player.mjs': { kind: 'gpu-standalone', reason: 'standalone static player check (needs npm run player build)' },
  'pre-push-shader-gate.mjs': { kind: 'gpu-standalone', reason: 'fast local pre-push GPU shader timestamp diff & First-5-Min zero-late-compile gate (#1610, not run in GitHub CI)' },
  'restir.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU check for restir.ts' },
  'sky-lut.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU check for sky-lut.ts' },
  'stunts.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU driving stunt & combo check' },
  'sun-compute.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU check & A/B benchmark for sun-compute.ts' },
  'taa.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU check for taa.ts' },
  'volumetric-clouds.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU check for volumetric-clouds.ts' },
  'water-layers.mjs': { kind: 'gpu-standalone', reason: 'standalone WebGPU multi-layer water brick check' },
  // Tools, benchmarks, visual capture and model-backed scripts (not pass/fail suite checks)
  'bench.mjs': { kind: 'tool', reason: 'GPU frame-time benchmark (requires exclusive GPU)' },
  'clip.mjs': { kind: 'tool', reason: 'real-time video capture tool for visual inspection' },
  'bullet-glass-photo-measure.mjs': { dir: 'kits/test', kind: 'tool', reason: 're-measures the bullet-hole photo bounds from private reference photos (#2266): node kits/test/bullet-glass-photo-measure.mjs <photo-dir> [--write]' },
  'bullet-hole-measure.mjs': { dir: 'kits/test', kind: 'helper', reason: 'the one bullet-hole measurement (#2266), imported by vehicle-bullet-glass.mjs and bullet-glass-photo-measure.mjs' },
  'character-light.mjs': { kind: 'tool', reason: 'frames and luminance of two skinned characters in six lights (#1066), for before/after looks, failing when a body glows in the dark where the GI runs' },
  'core-time.mjs': { kind: 'tool', reason: 'wasm sector-generation benchmark' },
  'crash-perf.mjs': { kind: 'tool', reason: 'crash physics benchmark' },
  'door-join.mjs': { kind: 'tool', reason: 'join-payload byte measurement tool' },
  'far-edits.mjs': { kind: 'tool', reason: 'manual screenshot capture tool for far edits' },
  'finer.mjs': { kind: 'tool', reason: 'experimental fine-voxel capture tool (not a check)' },
  'lineup.mjs': { kind: 'tool', reason: 'character visual lineup screenshot tool' },
  'listen.mjs': { kind: 'tool', reason: 'audio and video clip recorder' },
  'look.mjs': { kind: 'tool', reason: 'ad-hoc camera screenshot tool' },
  'paired.mjs': { kind: 'tool', reason: 'paired A/B GPU march benchmark' },
  'street-cost.mjs': { dir: 'kits/test', kind: 'tool', reason: 'what a step of the traffic and the walkers takes on Clay St, and whether two checkouts do the same to the last bit (#2590; needs dist-sf): node kits/test/street-cost.mjs --against <checkout>' },
  'terrace-cost.mjs': { kind: 'tool', reason: 'paired GPU cost of the terrace sun probe, one build with ?terraceSun=0 against as shipped' },
  'quickstart.mjs': { kind: 'tool', reason: 'external smoke check against an already-running quickstart server' },
  'quiet.mjs': { kind: 'tool', reason: 'GPU contention measurement tool' },
  'read.mjs': { kind: 'tool', reason: 'report log viewer CLI' },
  'realm.mjs': { kind: 'tool', reason: 'live model-backed ask-bar capture tool (calls external LLM)' },
  'replay-session.mjs': { kind: 'tool', reason: 'session report replayer and memory profiler' },
  'shot.mjs': { kind: 'tool', reason: 'screenshot tool against a running shared world' },
  'sitting.mjs': { kind: 'tool', reason: 'long interactive playtest frame-time recorder' },
  'style-c-surface.mjs': { kind: 'tool', reason: 'Style C pier roof, Bay water and foliage plate-bounded checks on captured frames (#1159)' },
  'versus.mjs': { kind: 'tool', reason: 'manual visual reference comparison tool' },
  'wait.mjs': { kind: 'tool', reason: 'film recorder for making-wait UX' },
  'wish.mjs': { kind: 'tool', reason: 'live model-backed ask-bar capture tool (calls external LLM)' },
  'words-base.mjs': { kind: 'tool', reason: 'baseline phrasing snapshot generator' },
}

/** A test/ file that is a check or has to say why not: fixtures, declarations and libraries below the folder are not. */
export const isTestScript = (f) => /(?<!\.d)\.(mjs|ts)$/.test(f) && !f.startsWith('fixtures/') && (!f.includes('/') || f.startsWith('unit/') || /\.test\.(mjs|ts)$/.test(f))

const tests = join(here, 'test'), KIT = ['all.mjs', 'changed.mjs', 'sf-suite.mjs', 'lobby-suite.mjs']
const stem = (f) => f.replace(/\.(mjs|ts)$/, '')
/** Read each check once per dependency walk, even when a shared helper has many importers. */
const testSources = () => [tests, join(here, '../kits/test'), join(here, '../games/voxels-world/test')].flatMap(dir =>
  readdirSync(dir).filter(f => /\.(mjs|ts)$/.test(f) && !KIT.includes(f.replace(/ts$/, 'mjs')))
    .map(f => ({ name: stem(f), source: readFileSync(join(dir, f), 'utf8') })))

/** A script under test/: the check it is; and if other scripts there import it (a helper), their checks too. */
const script = (name, sources = testSources(), seen = new Set()) => {
  if (seen.has(name)) return []
  seen.add(name)
  const imports = ['mjs', 'ts'].flatMap((x) => [`'./${name}.${x}'`, `"./${name}.${x}"`, `../../engine/test/${name}.${x}`])
  const by = sources.filter((s) => !seen.has(s.name) && imports.some((text) => s.source.includes(text)))
  return [name, ...by.flatMap((s) => script(s.name, sources, seen))]
}
/** A file under test/ that is not a script there (made-cars/hatchback.json, mind-kept.json): the checks of the scripts that name it; everything if none does. */
const readers = (path) => {
  const sources = testSources()
  const by = sources.filter((s) => s.source.includes(path))
  return by.length ? [...new Set(by.flatMap((s) => script(s.name, sources)))] : EVERY
}

/** The folders of test scripts, from the repo's root. */
export const TEST_DIRS = ['engine/test', 'kits/test', 'games/voxels-world/test']
/** The OUTSIDE_RUNNERS entry for a script of `dir`: one for a script of the same name in another folder is not its. */
export const outsideRunner = (dir, rel) => {
  const entry = OUTSIDE_RUNNERS[rel]
  return (entry?.dir ?? 'engine/test') === dir ? entry : undefined
}

/** Source without its comments. What looks like a comment inside a string (`https://`) stays. */
export const withoutComments = (source) => source.replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (text) => (text.startsWith('/') ? ' ' : text))
/** What a runner's source starts, as paths from engine/: test scripts (`test/falls.mjs`, `../kits/test/lane-grid.mjs`) and Perf Lab tests (`perf/ab.test.mjs`). */
export const scanRunner = (source) => {
  const code = withoutComments(source), paths = (pattern) => new Set([...code.matchAll(pattern)].map((m) => m[1]))
  return {
    tests: paths(/['"]((?:\.\.\/(?:kits|games\/voxels-world)\/)?test\/[\w./-]+\.(?:mjs|ts))['"]/g),
    perf: paths(/['"](perf\/[\w.-]+\.test\.(?:mjs|ts))['"]/g),
  }
}
const readRunner = (runner) => readFileSync(join(tests, runner), 'utf8')
/** The checks a suite lists, one to a line in its source: [name, its script's name with no folder or extension]. */
const stepsIn = (source) =>
  [...withoutComments(source).matchAll(/^\s*\[['"]([\w-]+)['"], ['"](?:[\w./-]*\/)?([\w-]+)(?:\.(?:mjs|ts))?['"]/gm)].map((m) => [m[1], m[2]])
export const suiteSteps = (runner) => stepsIn(readRunner(runner))
/** What sf-suite.mjs starts. It lists its steps apart from the commands that run them, and a command runs only for a step still listed. */
export const scanSfSuite = (source) => {
  const { tests: commands, perf } = scanRunner(source), listed = new Set(stepsIn(source).map(([, script]) => script))
  return { tests: new Set([...commands].filter((path) => listed.has(stem(path.replace(/^.*\//, ''))))), perf }
}
/** What the three runners start between them. */
export const registeredScripts = () => {
  const found = [scanRunner(readRunner('all.mjs')), scanSfSuite(readRunner('sf-suite.mjs')), scanRunner(readRunner('lobby-suite.mjs'))]
  return { tests: new Set(found.flatMap((f) => [...f.tests])), perf: new Set(found.flatMap((f) => [...f.perf])) }
}

/**
 * What the runners have wrong about a changed test script (#3004), for runners.test.mjs to refuse here as it does in
 * CI: `unknown` where no runner and no OUTSIDE_RUNNERS entry names it, `stale` where the entry names a file that is
 * gone or still says `.mjs` for a script that is `.ts` now. `registered` reads the runners on demand.
 */
const misregistered = (file, registered, exists) => {
  const onDisk = (path) => exists(join(here, '..', path))
  const perf = /^engine\/(perf\/[^/]+\.test\.(?:mjs|ts))$/.exec(file)
  if (perf) return !registered().perf.has(perf[1]) ? 'unknown' : onDisk(file) ? null : 'stale'
  const dir = TEST_DIRS.find((d) => file.startsWith(d + '/')), rel = dir && file.slice(dir.length + 1)
  if (!rel || !isTestScript(rel)) return null
  const known = (f) => registered().tests.has((dir === 'engine/test' ? 'test/' : `../${dir}/`) + f) || Boolean(outsideRunner(dir, f))
  if (known(rel)) return onDisk(file) ? null : 'stale'
  if (!rel.endsWith('.ts') || !known(rel.replace(/ts$/, 'mjs'))) return 'unknown'
  // A `.ts` name beside a `.mjs` that is still there goes by the `.mjs` entry, as the rules do.
  return !onDisk(file) && onDisk(file.replace(/ts$/, 'mjs')) ? null : 'stale'
}

/** The files changed against `base`, committed or not, from the repo's root; null where git cannot say. */
export function changedFiles(base = 'origin/main') {
  if (typeof process.env.ENGINE_CHANGED_FILES === 'string') {
    return process.env.ENGINE_CHANGED_FILES.split('\n').map((s) => s.trim()).filter(Boolean).sort()
  }
  // (Paths as they are, not quoted where they are not ASCII.)
  const git = (...a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: here, encoding: 'utf8' })
  const root = git('rev-parse', '--show-toplevel').stdout.trim()
  // (Without rename detection, so that a file moved away is named where it was as well as where it went.)
  const asked = [['diff', '--name-only', '--no-renames', `${base}...HEAD`], ['diff', '--name-only', '--no-renames', 'HEAD'], ['ls-files', '--others', '--exclude-standard']].map((a) => spawnSync('git', ['-c', 'core.quotePath=false', ...a], { cwd: root, encoding: 'utf8' }))
  if (!root || asked.some((r) => r.status !== 0)) return null
  return [...new Set(asked.flatMap((r) => r.stdout.split('\n').filter(Boolean)))].sort()
}

/** For each file, the rule it went by and the checks it names; and every check named (EVERY among them if any file is unsure). `exists` says what is on disk, for tests. */
export function covering(files, { exists = existsSync } = {}) {
  // (A copy of this file without the runners beside it has no list to judge by.)
  const judged = existsSync(join(tests, 'all.mjs'))
  let read = null
  const registered = () => (read ??= registeredScripts())
  const why = files.map((file) => {
    // A module renamed to TypeScript (#2877) still goes by the rule that names it `.mjs` or `.js`.
    const names = file.endsWith('.ts') ? [file, file.replace(/ts$/, 'mjs'), file.replace(/ts$/, 'js')] : [file]
    for (const [pattern, what, checks] of RULES) {
      const m = names.reduce((found, name) => found ?? pattern.exec(name), null)
      if (!m) continue
      const selected = typeof checks === 'function' ? [checks(m)].flat().filter(Boolean) : checks === EVERY ? [EVERY] : checks
      if (selected.includes(EVERY)) return { file, what, checks: selected }
      const extra = EXTRA_GATES.flatMap(([pattern, gates]) => pattern.test(file) ? gates : [])
      const wrong = judged && misregistered(file, registered, exists)
      if (!wrong) return { file, what, checks: [...new Set([...selected, ...extra])] }
      // (No check is this script's own yet: one of its name is of another folder.)
      const own = wrong === 'unknown' ? stem(file.replace(/^.*?\/test\//, '')) : null
      return { file, what, checks: [...new Set([...selected.filter((n) => n !== own), ...extra, 'runners'])] }
    }
    return { file, what: 'no rule says', checks: [EVERY] }
  })
  return { why, names: new Set(why.flatMap((w) => w.checks)) }
}

/**
 * Which of a runner's checks to run for `--changed`, said as it goes: every file, its rule and its checks; then what
 * runs. `checks` are the runner's, each a name or [name, the test/ script it runs] where the two differ (all.mjs's
 * `phone` runs flight.mjs). Returns the names to run (all of them where unsure, or where git cannot say) and the
 * names of checks elsewhere that the change also concerns.
 */
export function pick(checks, base = 'origin/main', files = changedFiles(base)) {
  const pairs = checks.map((c) => (Array.isArray(c) ? c : [c, c])), names = pairs.map(([n]) => n)
  if (!files) { console.log(`--changed: git could not say what changed against ${base}; running everything`); return { run: names, elsewhere: [] } }
  const { why, names: wanted } = covering(files)
  console.log(`--changed: ${files.length} file${files.length === 1 ? '' : 's'} changed against ${base}, uncommitted ones included`)
  for (const w of why) console.log(`  ${w.file}: ${w.what} -> ${w.checks.includes(EVERY) ? 'everything' : w.checks.join(', ') || 'nothing'}`)
  const run = wanted.has(EVERY) ? names : pairs.filter(([n, s]) => wanted.has(n) || wanted.has(s)).map(([n]) => n)
  const elsewhere = [...wanted].filter((n) => n !== EVERY && !pairs.some(([name, s]) => n === name || n === s))
  console.log(`--changed: ${run.length === names.length ? `all ${run.length}` : `${run.length} of ${names.length}`} to run${run.length && run.length < names.length ? `: ${run.join(', ')}` : ''}. Run everything once on the head you report.`)
  return { run, elsewhere }
}
