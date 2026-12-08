import { HERO_SOOT, patrolPulseMask } from './hero-constants.ts'
import type { HeroFrame, HeroRenderer } from './hero-mesh.ts'
import type { HeroPosed, VehicleHero } from './hero-vehicle.ts'
import type { StreetMeshCar } from './street-mesh.ts'
// The engine's page (#140): a generated city of 10 cm cells, flown through. Raw WebGPU, the
// core as wasm in workers, nothing else.
//
//   ?grid=16,8,16  sectors a side of every box      ?levels=9   how many boxes, each twice as far
//   ?pool=256      MB of trees the GPU keeps        ?scale=1    pixels drawn for each pixel shown, each way
//   ?at=x,y,z      where to start, metres           ?look=yaw,pitch  degrees
//   ?fly=1 (on by default at the address /): the flight that measures this device and posts what it found; ?seconds=40 how long it flies
//   ?shadows=0  ?mirrors=0  ?heat=1 (show how many steps each pixel took)  ?detail=1 (pixels a thing must be wide to be drawn as itself)
import { FAR, NEAR, offscreen, openGpu, pace, readMappedTimestampBuffer, viewProjection, type Offscreen } from '../probe/gpu.ts'
import { createInkGate, fxLive, glow, postFx, type BlastFlashState, type GlowSource } from './glow.ts'
import type { Cleave, CleaveCut } from './cleave.ts'
import type { Rewind } from './rewind.ts'
import type { Grass } from './grass.ts'
import type { AvbdRubble } from './avbd-rubble.ts'
import { activeHudMode, ADS_ZOOM_FACTOR, isShooterWeaponName, loadExperimentalTools, loadShooterPrefs, saveShooterPrefs, scopeZoomFactor, scopeZoomFovDeg, weaponHasScope, type ShooterTelemetry, type ZoomStage } from './hud-shell.ts'
import type { CableAnchor, CombatTools, RayHit, ToolName, WeaponHolder } from './combat-tools.ts'
import type { SportsWasm } from './sports-court.ts'
import type { RagdollLiveController, RagdollMoverCallbacks, HitOrBlast, HitOptions, ShotWeapon } from './ragdoll-live.ts'
import type { CombatSound } from './sound/combat.ts'
import {
  jitterPhaseCount,
  upscaleJitter,
  UPSCALE_MODES,
  UPSCALE_PRESETS,
  type UpscaleMode,
  type UpscalePreset,
} from './taa-config.ts'
import type { TaaPass } from './taa.ts'
import type { DynamicShadows } from './dynamic-shadows.ts'
import type { SkyLut } from './sky-lut.ts'
import type { VolumetricClouds } from './volumetric-clouds.ts'
import type { FroxelFogPass } from './froxel-fog.ts'
import type { VoxelGIPass } from './gi.ts'
import type { RestirDIPass } from './restir.ts'
import { isEnvProbeSize, type EnvProbeSize } from './env-probe.ts'
import { COUNT, DEFAULT_SKY_EXPOSURE, FINE_ASKED, FLAT, HEAT, MAX_LEVELS, MIRRORS, PICK, PLAIN, SHADOWS, SUN_TILES_A_FRAME, WHOLE_MOON, bounded, marcher, materials, palette, type Marcher, type Moon, type OverlayTemporal, type View } from './march.ts'
import { LIGHT_EXTRA, type LocalLightSink } from './lights.ts'
import type { Heavens } from './almanac.ts'
import type { WindowEffect } from './eggs-pictures.ts'
import type { crumbs as crumbsFn } from './crumbs.ts'
import type { flowing as flowingFn } from './water.ts'
import type { space as spaceFn } from './space.ts'
import type { link as linkFn } from './link.ts'
import type { Pose } from './realms.ts'
import type { wheel as wheelFn } from './wheel.ts'
import type { Making, Thing } from './living.ts'
import type { puffs as puffsFn } from './puffs.ts'
import type { Edit } from './edits.ts'
import type { people as peopleFn, Person } from './people.ts'
import type { Street } from './street.ts'
import type { RobotaxiModel } from './robotaxi.ts'
import type { Neighborhood, PlacesPayload } from './neighborhood.ts'
import type { pieces as piecesFn, Piece } from './pieces.ts'
import type { under as underFn } from './under.ts'
import type { tracks as tracksFn } from './tracks.ts'
import type { CatenaryWires } from './catenary-wires.ts'
import type { wheels as wheelsFn, WheelVehicle } from './wheels.ts'
import { fineCoreStatus, useFineCore } from './fine-core.ts'
import { crashFieldStatus, crashSettings, setCrashMode, setCrashTier } from './crash-field.ts'
import { releaseBuffer, wasmView, writeCoreEdits } from './wasm.ts'
import type { Shock } from './residents.ts'
import type { Answer, Ask, Combat } from './mover.ts'
import type { Born } from './told.ts'
import type { wand as wandFn, Target as Aim } from './wand.ts'
import { passes as pluginPasses } from './plugins.ts'
import type { ScenarioEngine } from './scenarios.ts'
import type { Spell } from './spells.ts'
import { SIDE, World } from './world.ts'
import { far as farOf, samePath } from './far.ts'
import { unseen } from './landing-view.ts'
import type { fog as fogFn } from './fog.ts'
import type { eggSky as eggSkyFn } from './eggs-sky.ts'
import { BAY, BUDGET, budgetTierFor, capCanvasSize, CATENARY_WIRES_ON, compileCore, DEVICE, HOLD, setBudgetTier, TIER, TOUCH_ONLY, trackEye, holds, heroes as landmarksOf, mapData, overheadWires, overheadWiresRevision, place as placeOf, placesData, releasePlacesData, names as streets, nameRoad, ON as BAY_ON, START as BAY_START, STREAM, TIER_CODE, WASM_SHARED_QUERY, dropped, end, lists, marks as roadMarks, bayFile, memory, near, need, open, share, shareCore, silent, setTaken, setTileArrived, streetLamps, surveyReady, tally, underfoot, warm, water as seaAsked, where, whereabouts, WORLD } from './bay.ts'
import type { AutoSettlerSample, GpuRates, MemoryTier } from './auto-detect.ts'
import { createAutoDetectController, resolveBootAutoDetect, type AutoDetectController } from './auto-detect-runtime.ts'
import { probeGpuCapacity } from './gpu-probe.ts'
import { LOCAL, MAKING, MASTER, MASTER_NAMED, RULES } from './local.ts'
import type { EngineSound } from './realm-ui.ts'
import { firstView } from './first.ts'
import { embedded, hear, tell } from './host.ts'
import { cadence, describe, environment, reporter } from '../probe/tell.ts'
import { input, type Mode } from './input.ts'
import { hud } from './hud.ts'
import { loading } from './loading.ts'
import type { sound as soundFn } from './sound/sound.ts'
import type { hearing as rawHearingFn } from './sound/world.ts'
import type { Patch } from './sound/patch.ts'
import type { MapSystem } from './minimap.ts'
import { DROP_SOUND, homecoming, veil } from './homecoming.ts'
import type { Recorder } from './recorder.ts'
import { createFrameClock, stepFrameClock } from './steer.ts'
import { QUALITY_STEPS, type QualityStep } from './res-governor.ts'
import { QUALITY_SPECS, QUALITY_TIERS, detectQualityTier, parseQualityTier, parseSetup, parseTier, qualityFeaturesOf, readResolutionPrefs, type FpsLimit, type GraphicsSetup, type QualityFeatures, type QualityTier } from './perf-mode.ts'
import { createGraphicsSetup, featuresShed } from './graphics-setup.ts'
import { setSunSide } from './sun.ts'
import { lightBudgetFor, setLightBudget } from './light-budget.ts'
import type { FeedbackUi } from './feedback.ts'
import { initPwa } from './pwa.ts'
import type { SocialCandidate, SocialController } from './social.ts'
import type { PhoneOS } from './phone.ts'
import type { InteriorSystem } from './interiors.ts'
import type { WalkInManager } from './walkin-interiors.ts'
import { emptyFrame, FeatureRegistry, type DrivingFrame } from './feature-registry.ts'
import { paceClockWords, paceOn, paceProbe, paceRan, PACE_CLOCK_PHASE, PACE_GPU_PIECES_HERO, PACE_GPU_POST_FX } from './pace-probe.ts'
import { HELD, streamHeld, streamOn, streamProbe } from './stream-probe.ts'
import { mergeRows } from './tidy.ts'
import type { RefitPiece } from './refit-look.ts'
import type { StudioExtension } from './studio/types.ts'
import { carplayFeature } from './features/carplay.ts'
import { pacingFeature } from './features/pacing.ts'
import { racingMixFeature } from './features/racing-mix.ts'
import { tireRubberFeature } from './features/tire-rubber.ts'
import type { DeliveryFeature } from './features/delivery.ts'
import type { GaragesFeature } from './features/garages.ts'
import type { PoliceFeature } from './features/police.ts'
import type { RaceTunerFeature } from './features/race-tuner.ts'
import type { RacingFeature } from './features/racing.ts'
import { isPoliceSeed } from './police.ts'
import type { PillarsLoop } from './pillars-loop.ts'
import type { LookThemeId } from './looks.ts'
import type { PodiumReflection } from './podium-refl.ts'
import type { ShaderProbeBreakdown, ShaderProbeGpu } from './shader-probe.ts'
import { save, type CarKind } from './save.ts'
import type { Respray } from './paint.ts'

// The landing (#708, landing.ts): this page as zahynailo.dev's front page, the realm's first view and nothing of the
// game. `globalThis.VW_LANDING` is a constant in each bundle (sf/build.mjs `define`: true in the landing's, false in the
// realm's), so a branch on it leaves the game's code out of the landing's bundle altogether. It is written out in full
// at every use: esbuild folds the global where it stands, not a const that holds it. Unbundled (serve.mjs) it is read
// at run time, set by landing.ts.
declare global { var VW_LANDING: boolean | undefined }
const query = new URLSearchParams(location.search)
const numbers = (name: string, fallback: number[]) => query.get(name)?.split(',').map(Number) ?? fallback
const canvas = document.querySelector('canvas')!
// The canvas's size on the page (CSS pixels), kept as the page lays it out (#73). Asked of the canvas in the middle of
// every frame, after the HUD had written to the page, it had the page laid out there and then: the largest single
// self time on the page's thread in San Francisco (0.6 to 1.1 s of a 20 to 28 s drive, in Chrome's samples).
const laid = { w: canvas.clientWidth, h: canvas.clientHeight }
let onCanvasResize: ((w: number, h: number) => void) | null = null
new ResizeObserver(() => {
  laid.w = canvas.clientWidth; laid.h = canvas.clientHeight
  onCanvasResize?.(laid.w, laid.h)
}).observe(canvas)
// One device class for the whole page (bay.ts `DEVICE`): what it draws and what it holds.
const phone = DEVICE === 'phone'
// A crashed car's shape (#584): the 10 cm crash field by default, half resolution and no wrinkle noise on a phone.
setCrashTier(phone)
// A hero car's per-pixel paint/trim mask (#584): capped at 1024 on a phone, and off for an A/B with `?surfaceMask=0`.
let heroSurfaceMaskOn = query.get('surfaceMask') !== '0'
let heroMeshMod: typeof import('./hero-mesh.ts') | null = null
let heroVehicleMod: typeof import('./hero-vehicle.ts') | null = null
const applyHeroSurfaceMask = (on: boolean) => {
  heroSurfaceMaskOn = on
  heroMeshMod?.setHeroSurfaceMask(on)
}
const headingQuat = (front: number, heading: number): [number, number, number, number] => {
  const own = [0, Math.PI, -Math.PI / 2, Math.PI / 2][front] ?? 0
  return [0, Math.sin((own - heading) * 0.5), 0, Math.cos((own - heading) * 0.5)]
}
const POLISHED_BIT = 128
// Sleeping street cars of a mesh model draw their hero mesh by default on all devices (#584, street-mesh.ts; `?streetMesh=0` opts out).
// Unconstrained desktops draw them out to 160 m (`STREET_MESH_DIST`); constrained iOS/iPadOS/mobile devices draw them out to 100 m (`STREET_MESH_CONSTRAINED_DIST`).
let streetMeshFlag = query.get('streetMesh') !== '0'
let streetMeshMod: typeof import('./street-mesh.ts') | null = null
const streetMeshOn = () => (streetMeshMod ? streetMeshMod.streetMeshOn() : streetMeshFlag)
const setStreetMesh = (on: boolean) => { streetMeshFlag = on; streetMeshMod?.setStreetMesh(on) }
const nearestPosed = <T extends { pos: readonly number[] }>(posed: readonly T[], eye: readonly number[]): T | undefined => {
  let best: T | undefined, bestD = Infinity
  for (const p of posed) {
    const d = (p.pos[0] - eye[0]) ** 2 + (p.pos[1] - eye[1]) ** 2 + (p.pos[2] - eye[2]) ** 2
    if (d < bestD) { bestD = d; best = p }
  }
  return best
}
/** With `streetMesh` on, how many hero cars nearest the eye keep see-through glass (`?heroGlassMax=`; 3 on constrained iOS/iPadOS/mobile, 6 on desktop). */
const HERO_GLASS_MAX = Math.max(0, Number(query.get('heroGlassMax') ?? (phone ? 3 : 6)) || 0)
// An unknown `?crashMode=` keeps the default rather than stopping the page.
try { if (query.has('crashMode')) setCrashMode(query.get('crashMode') ?? 'field') } catch (error) { console.warn(String(error)) }
/** The world's pool of cells on the GPU (MiB) and its makers of sectors are sized inside `main()` after hardware/preset auto-detect (#81, #811). */
/** Keys, pointer and touch (input.ts), and what is shown over the picture (hud.ts): the one owner of each. */
const controls = input(canvas, { phone: TOUCH_ONLY, useButton: document.querySelector('#boom') })
const over = hud(controls)
const pwa = initPwa({ notice: (text, ms) => over.notice(text, ms), deferSw: true })

/** Cells in a metre. */
const M = 10
/** `?fine=1` or `2` (#259, an experiment): the world's finest cells are 5 or 2.5 cm, in one or two more boxes round the eye that hold the core's cells written out finer. Only the march knows: nothing else drawn or done is scaled. */
const FINE = 1 << FINE_ASKED
const { report, post: send } = reporter('city-4')
/** A realm this page runs alone (local.ts) has no page server to send what was measured to. */
const post: typeof send = LOCAL ? async () => false : send
if (query.get('status') === '1') document.body.classList.add('status')
/** The hosted Car Podium (podium/build.mjs, page/podium.ts): its page runs the workbench stage and names the workbench's modules, so a bundle reaches them. */
const podiumHost = (globalThis as unknown as { vwPodium?: import('./podium.ts').PodiumHost }).vwPodium
const stageWorkbench = !LOCAL && (query.get('stage') === 'workbench' || !!podiumHost)
let podiumActive = stageWorkbench && query.get('env') !== 'city'
const headlessSession = query.get('headless') === '1'
if (stageWorkbench) document.documentElement.classList.add('workbench')
const flying = !LOCAL && !stageWorkbench && (query.get('fly') ?? (location.pathname === '/' ? '1' : '0')) === '1'

/**
 * The host's `explore` (host.ts), heard from the moment this script runs: said before there is anyone to take it (the
 * GPU, the core and the first tiles are waited for first), it is kept for whoever does.
 */
let explores: (() => void) | null = null, explored = false
/** The GPU device is gone (`onLost`): no frame is drawn again. */
let lost = false
/** Why the device was lost (`reason: message`), for `burst` and the ledger (#704). */
let lostWhy = ''
if (embedded) hear((m) => { if (m.type === 'explore') { if (explores) explores(); else explored = true } })

/**
 * A card in the middle of the page that says why the realm is not shown and what to do (#81): over the loader's
 * dimmed view (loading.html styles `.vw-fail`), or over the last picture where the GPU was lost after it opened.
 * One at a time; the realm's own controls are hidden under it.
 */
function failCard(o: { title: string; lines: (string | HTMLElement)[]; keys: { label: string; main?: boolean; run: (key: HTMLButtonElement) => void }[]; links?: { label: string; href: string }[] }): void {
  document.documentElement.dataset.failed = '1'
  // The landing has the plain front page under it (deploy/landing.mjs): `data-failed` shows that, not a card.
  if (globalThis.VW_LANDING) return
  document.querySelector('.vw-fail')?.remove()
  document.querySelector<HTMLElement>('#boom')?.style.setProperty('display', 'none')
  // (A modal dialog, in the top layer: no dialog open on the page (the drive controls, Your AI, a report) covers it, and
  // what is under it cannot be reached. Escape does not put it away: it is the only way on. #385)
  const card = document.createElement('dialog'), h = document.createElement('h2'), keys = document.createElement('div')
  card.className = 'vw-fail'; card.setAttribute('role', 'alertdialog'); card.setAttribute('aria-labelledby', 'vw-fail-h')
  card.addEventListener('cancel', (e) => e.preventDefault())
  h.id = 'vw-fail-h'; h.textContent = o.title
  card.append(h, ...o.lines.map((l) => { if (typeof l !== 'string') return l; const p = document.createElement('p'); p.textContent = l; return p }))
  keys.className = 'keys'
  for (const k of o.keys) { const b = document.createElement('button'); b.type = 'button'; b.textContent = k.label; if (k.main) b.className = 'main'; b.addEventListener('click', () => k.run(b)); keys.append(b) }
  card.append(keys)
  if (o.links?.length) {
    const links = document.createElement('p')
    links.className = 'links'
    for (const l of o.links) { const a = document.createElement('a'); a.href = l.href; a.textContent = l.label; a.rel = 'noopener'; links.append(a) }
    card.append(links)
  }
  document.body.append(card)
  try { card.showModal() } catch { card.setAttribute('open', '') }
  keys.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
}
/** Whether the page is in an app's own browser (X, Instagram, Facebook and the like), which most often leave WebGPU out. */
const inApp = () => /\b(FBAN|FBAV|Instagram|Twitter|TwitterAndroid|LinkedInApp|Line\/|Snapchat|TikTok|musical_ly|GSA\/)|; wv\)/i.test(navigator.userAgent)
/** Copies this page's address, and says so on the key only if it was copied (an app's browser often has no clipboard). */
const copyLink = async (key: HTMLButtonElement) => {
  const was = key.textContent
  let copied = false
  try { await navigator.clipboard.writeText(location.href); copied = true } catch { /* no clipboard here */ }
  key.textContent = copied ? 'Copied' : 'Copy it from the address bar'
  setTimeout(() => { key.textContent = was }, 2200)
}

async function main() {
  report.env = environment()
  // `?delivery=1` (#711) opens on South Van Ness, where the K3's delivery starts (garages.ts `DELIVERY_START`).
  if (query.get('delivery') === '1' && !query.has('at')) {
    const { DELIVERY_START } = await import('./garages.ts')
    query.set('at', `${DELIVERY_START.x},8,${DELIVERY_START.z}`); query.set('look', '0,-8')
  }
  // `?intro=1` (#712) opens on the Bay Bridge where the chase starts (intro/chase.ts `START_M`, or `?from=<metres>`).
  if (query.get('intro') === '1' && !query.has('at')) {
    const { Route, START_M } = await import('./intro/chase.ts')
    const p = new Route().spot(Number(query.get('from') ?? START_M) * 10)
    query.set('at', `${(p.x / 10).toFixed(1)},70,${(p.z / 10).toFixed(1)}`); query.set('look', `${((Math.atan2(p.dx, -p.dz) * 180) / Math.PI).toFixed(0)},-8`)
  }
  // A lobby (#526): a world on someone else's machine, joined through its door (door.ts) before anything is made; a join that fails says why and the page goes on alone.
  // Only where the realm's rule allows (local.ts `MASTER`): a link alone takes nobody into a stranger's server. The way
  // in is the server list (lobbies.ts), which loads the page again with the lobby chosen in this tab's ticket, taken and
  // forgotten here; an address names one only in a realm's preview (`?lobby=`, for the checks and the console).
  /**
   * Where a request to the master would go, read as the browser reads it (against this page: `//host` and a bare path
   * are addresses too), or null where it is no address and nothing can be sent. The question shows its host only, so
   * nothing a link's author wrote reaches the question but a host name.
   */
  const masterAt = (() => { try { const u = new URL(MASTER ?? '', location.href); return /^https?:$/.test(u.protocol) ? u : null } catch { return null } })()
  /**
   * Whether the visitor agrees to a master the address named (local.ts `MASTER_NAMED`): asked once a tab for that
   * master, before anything is sent to it. One this site's realm names, one on this site, or the engine's own page,
   * needs no asking.
   */
  /** Whether the visitor answered the question yes in this load: a join they chose, as the list's own is (`ticket`). */
  let askedYes = false
  const agreed = (what: 'join' | 'list'): boolean => {
    if (!MASTER_NAMED || !masterAt || masterAt.origin === location.origin) return true
    const masterHost = masterAt.host
    const kept = 'village.master.agreed'
    try { if (sessionStorage.getItem(kept) === MASTER) return true } catch { /* nothing kept: asked each time */ }
    // The browser's own question: it is asked before the page has drawn anything of its own to ask on (the bar and its
    // cards are hidden in the first view, hud.ts), and where a browser will not show it the answer is no.
    const yes = globalThis.confirm(what === 'join'
      ? `This link wants to take you into a server found through ${masterHost}.\n\nThat is not this site. Servers run on players' own machines: the host will see your address and what you do there.\n\nJoin it?`
      : `The link you followed names a server list at ${masterHost}.\n\nThat is not this site: it, and any server you join from it, will see your address.\n\nShow it?`)
    if (!yes) return false
    askedYes = true
    try { sessionStorage.setItem(kept, MASTER!) } catch { /* asked again next time */ }
    return true
  }
  const ticket = (() => { try { const t = sessionStorage.getItem('village.join'); sessionStorage.removeItem('village.join'); const v = t ? JSON.parse(t) : null; return MASTER && v && v.master === MASTER && typeof v.lobby === 'string' && Math.abs(Date.now() - v.at) < 60_000 ? { lobby: String(v.lobby), name: typeof v.name === 'string' ? v.name : null, label: String(v.label ?? '') } : null } catch { return null } })()
  const joined = ticket ? await import('./lobbies.ts').then((l) => l.arrive({ master: MASTER!, ...ticket, hud: over, input: controls }))
    // (In a realm a link is not a choice: found on the live preview on November 25, a link with a master and a lobby
    // had the page ask that master and join that server with no click. It asks first now, and says whose it is;
    // until the visitor agrees nothing is sent to either, and the door's code is not fetched.)
    : query.has('lobby') && MASTER && RULES.lobbies === 'preview' && agreed('join') ? await import('./door.ts').then((d) => d.enter({ master: MASTER!, lobby: query.get('lobby')!, name: query.get('name') }).then((door) => { door.ongone = d.notice; door.ontold = (t) => over.notice(`The server says: ${t}`, 6000); return door }, (e: Error) => { d.notice(e.message); return null })) : null
  type Core = { memory: WebAssembly.Memory; town_shop_front(x: number, z: number, shop: number): number; hero_night(sort: number, which: number): number; hero_reach(sort: number, which: number): number; ground_at(x: number, z: number): number; top_at(x: number, z: number): number; feet_at(x: number, z: number): number; bay_bridge_y?(x: number, z: number, layer: number): number; bay_tunnel_y?(x: number, z: number): number; world_edit(after: number): void; world_forget(): void; world_podium?(on: number): void; world_memory_budget?(keeps: number): void; world_budget?(tier: number, keeps: number, maxBodies: number, maxFires: number): void; world_regrow?(x0: number, z0: number, x1: number, z1: number): void; core_mem_stat?(which: number): number; paving_at(x: number, z: number): number; world_kind(x: number, y: number, z: number): number; world_solid?(x: number, y: number, z: number): number; world_solid_box?(ox: number, oy: number, oz: number, step: number, nx: number, ny: number, nz: number): number; world_under?(x: number, y: number, z: number, depth: number): number; rubble_tile?(x0: number, z0: number, step: number, n: number, fromY: number, depth: number, up: number): number; edits_room(words: number): number; merge_rows(lod: number, x0: number, x1: number, z0: number, z1: number): number; merged_words(): number; fine_cells(on: number): void; fine_refused(): number; make_sector(sx: number, sy: number, sz: number, lod: number): number }
  // Open GPU and the page's WASM core in parallel so core compilation overlaps adapter/device creation (#83).
  // Defer awaiting kerbs.bin + bridges.bin so GPU pipelines, worker spin-up, and initial tiles overlap survey downloads.
  const [gpu, innerInit] = await Promise.all([openGpu(), open<Core>(new URL('./core.wasm', import.meta.url).href, { deferSurvey: true })])
  useFineCore(innerInit)
  let telemetry: Recorder | null = null
  let pageUnloading = false
  let dismissArrivalCover: (() => void) | null = null
  let silenceAudio: (() => void) | null = null
  if (typeof addEventListener === 'function') {
    addEventListener('pagehide', () => { pageUnloading = true })
    addEventListener('pageshow', () => { pageUnloading = false })
  }
  // The device lost (#81: a GPU reset, a phone short of memory, a long while in the background): the frames stop and
  // the visitor is told, with a key that opens the realm again, rather than a picture that silently stands still.
  // WebKit/iOS tears down RemoteGPU on app switch or IPC timeout with `reason: 'destroyed'` (main.ts never calls
  // `device.destroy()` itself), so only skip the card when the page itself is unloading (`pagehide`).
  gpu.onLost((info) => {
    lost = true
    lostWhy = `${info.reason}: ${info.message}`
    telemetry?.deviceLost(info)
    report.notes.push(`device lost: ${info.reason}`)
    if (pageUnloading) return
    document.documentElement.classList.remove('arriving', 'entry-going')
    dismissArrivalCover?.()
    silenceAudio?.()
    podiumHost?.failed(info.message)
    // The mouse is given back and the keys are the card's (#385): with the pointer held, the card could be read but not
    // pressed, and keys went on to a world that had stopped.
    try { document.exitPointerLock?.() } catch { /* nothing held */ }
    controls.push({ name: 'lost', solid: true, text: true, terminal: true })
    const name = LOCAL?.name ?? 'The world'
    if (!LOCAL) { over.status(`The GPU was lost (${info.reason}). Reload to go on.`); return }
    loading.fail()
    tell('error', { message: 'the GPU was lost', fatal: true })
    failCard({ title: `${name} stopped drawing`, lines: ['The graphics processor was reset. This happens when a phone runs short of memory, or a tab was in the background for a long time.'], keys: [{ label: `Reload ${name}`, main: true, run: () => location.reload() }] })
  })
  loading.step('gpu')
  const { device } = gpu
  void describe(gpu).then((info) => { report.env.gpu = info }, () => {})
  report.faults = gpu.faults
  const context = canvas.getContext('webgpu')!
  let portalAlpha = false
  const setPortal = (on: boolean) => {
    if (portalAlpha === on) return
    portalAlpha = on
    context.configure({ device, format: gpu.format, alphaMode: on ? 'premultiplied' : 'opaque' })
  }
  context.configure({ device, format: gpu.format, alphaMode: 'opaque' })

  // The page's own core, behind a handle that stays the same when the core is built again and swapped in (#264,
  // `recore` below): whoever was handed `core`, or one of its functions, goes on using the one that is in.
  // Fixed-arity dispatch avoids per-call rest-args array allocations and dynamic `inner[k]` lookups on hot Wasm queries.
  let inner = innerInit
  const rebindCore: (() => void)[] = []
  const CORE_ARITY: Record<string, number> = {
    world_forget: 0, merged_words: 0, fine_refused: 0,
    edits_room: 1, world_edit: 1, world_podium: 1, world_memory_budget: 1, core_mem_stat: 1, fine_cells: 1,
    ground_at: 2, top_at: 2, feet_at: 2, paving_at: 2, bay_tunnel_y: 2, hero_night: 2, hero_reach: 2,
    world_kind: 3, world_solid: 3, town_shop_front: 3, bay_bridge_y: 3,
    world_under: 4, world_budget: 4, world_regrow: 4, make_sector: 4,
  }
  const core = Object.defineProperties({}, Object.fromEntries(Object.keys(inner).map((k) => {
    const raw = (inner as unknown as Record<string, unknown>)[k]
    if (typeof raw !== 'function') return [k, { get: () => (inner as unknown as Record<string, unknown>)[k] }]
    let fn = raw as (...a: number[]) => number
    rebindCore.push(() => { fn = (inner as unknown as Record<string, (...a: number[]) => number>)[k] })
    const arity = CORE_ARITY[k]
    const value = arity === 0 ? () => (fn as () => number)()
      : arity === 1 ? (a: number) => (fn as (a: number) => number)(a)
      : arity === 2 ? (a: number, b: number) => (fn as (a: number, b: number) => number)(a, b)
      : arity === 3 ? (a: number, b: number, c: number) => (fn as (a: number, b: number, c: number) => number)(a, b, c)
      : arity === 4 ? (a: number, b: number, c: number, d: number) => (fn as (a: number, b: number, c: number, d: number) => number)(a, b, c, d)
      : (...a: number[]) => fn(...a)
    return [k, { value }]
  }))) as Core
  // Resolve hardware memory ceiling, GPU/display auto-detect tier, and saved/URL overrides before allocating World, workers, SunMaps, or GPU passes (#704, #811).
  const adapterInfo = (gpu.adapter as GPUAdapter & { info?: GPUAdapterInfo }).info
  const adapterFallback = (gpu.adapter as GPUAdapter & { isFallbackAdapter?: boolean }).isFallbackAdapter
  const hasCompute = typeof device.createComputePipelineAsync === 'function'
  const adapterHints = {
    vendor: adapterInfo?.vendor,
    architecture: adapterInfo?.architecture,
    device: adapterInfo?.device,
    description: adapterInfo?.description,
    isFallbackAdapter: adapterFallback,
    hasCompute,
    canF16: gpu.canF16,
    maxTextureDimension2D: gpu.adapter.limits.maxTextureDimension2D,
    maxBufferSize: gpu.adapter.limits.maxBufferSize,
    maxStorageBufferBindingSize: gpu.adapter.limits.maxStorageBufferBindingSize,
  }
  const initDpr = Math.min(devicePixelRatio || 1, 2)
  const bootDisplay = {
    cssWidth: laid.w || innerWidth || 1280,
    cssHeight: laid.h || innerHeight || 720,
    dpr: initDpr,
    refreshHz: 60,
  }
  const bootAuto = await resolveBootAutoDetect({
    gpu,
    adapterHints,
    memoryEnv: {
      touch: navigator.maxTouchPoints ?? 0,
      shortSide: Math.min(globalThis.screen?.width ?? 1e4, globalThis.screen?.height ?? 1e4),
      ua: navigator.userAgent ?? '',
      hasUaData: 'userAgentData' in navigator,
      deviceMemory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
      hardwareConcurrency: navigator.hardwareConcurrency,
      maxBufferSize: gpu.adapter.limits.maxBufferSize,
      override: query.get('tier'),
    },
    display: bootDisplay,
    storage: save.prefs,
    query,
    isWebdriver: Boolean(navigator.webdriver),
    isHidden: document.hidden,
    isLost: () => lost,
    probe: probeGpuCapacity,
  })
  const explicitTierOverride = query.get('tier')
  const hasExplicitTier = Boolean(explicitTierOverride && explicitTierOverride !== 'auto')
  const savedTierChoice = save.prefs.getItem('vw.tier')
  const hasSavedTier = Boolean(!hasExplicitTier && explicitTierOverride !== 'auto' && savedTierChoice && savedTierChoice !== 'auto')
  const legacyBudgetTier = budgetTierFor(TIER, { adapterInfo, limits: gpu.adapter.limits, isFallbackAdapter: adapterFallback })
  const budgetTier = hasExplicitTier || hasSavedTier
    ? legacyBudgetTier
    : bootAuto.memoryTier === 'constrained'
      ? 'phone'
      : bootAuto.qualityTier === 'min'
        ? 'igpu'
        : bootAuto.budgetTier
  setBudgetTier(budgetTier)
  let autoTier: QualityTier = hasExplicitTier || hasSavedTier ? detectQualityTier(budgetTier) : bootAuto.qualityTier
  const legacyPresetOf = (s: string | null): QualityTier | null =>
    s === 'low' ? 'min' : s === 'medium' ? 'med' : s === 'high' ? 'high' : parseQualityTier(s)
  const legacyFeaturesOf = (s: string | null): Partial<QualityFeatures> | undefined =>
    s === 'low'
      ? { shadows: false, mirrors: false, volumetrics: false, gi: false }
      : s === 'medium'
        ? { shadows: true, mirrors: false, volumetrics: true, gi: false }
        : s === 'high'
          ? { shadows: true, mirrors: true, volumetrics: true, gi: true }
          : undefined
  let savedResPrefs: ReturnType<typeof readResolutionPrefs> = null
  let savedLegacyGfx: string | null = null
  let savedUpPrefs: { mode?: unknown; sharpness?: unknown } | null = null
  let savedBlurPref: string | null = null
  if (LOCAL || podiumHost) {
    try {
      savedLegacyGfx = save.prefs.getItem('village.graphics')
      savedUpPrefs = JSON.parse(save.prefs.getItem('village.upscaler') ?? 'null') as { mode?: unknown; sharpness?: unknown } | null
      savedResPrefs = readResolutionPrefs(JSON.parse(save.prefs.getItem('village.resolution') ?? 'null'))
      savedBlurPref = save.prefs.getItem('vw.motionblur')
    } catch { /* storage may be unavailable */ }
  }
  const urlQuality = parseQualityTier(query.get('quality'))
  const tierPinned = (() => {
    const t = parseTier(query.get('tier'))
    return t !== null && t !== 'auto'
  })()
  let bootTier: QualityTier = autoTier
  let bootFeatures: QualityFeatures = qualityFeaturesOf(autoTier)
  if (urlQuality) {
    bootTier = urlQuality
    bootFeatures = qualityFeaturesOf(urlQuality)
  } else if (tierPinned) {
    bootTier = autoTier
    bootFeatures = qualityFeaturesOf(autoTier)
  } else if (savedResPrefs?.setup === 'custom') {
    bootTier = savedResPrefs.base ?? autoTier
    bootFeatures = { ...qualityFeaturesOf(bootTier), ...legacyFeaturesOf(savedLegacyGfx), ...savedResPrefs.features }
  } else if (savedResPrefs && savedResPrefs.autoDetect === false && parseQualityTier(savedResPrefs.setup)) {
    bootTier = savedResPrefs.setup as QualityTier
    bootFeatures = qualityFeaturesOf(bootTier)
  }
  const bootSpec = QUALITY_SPECS[bootTier]
  setSunSide(phone ? 512 : bootSpec.sunSide)
  const POOL_MB = globalThis.VW_LANDING ? Math.min(BUDGET.pool, 160) : BUDGET.pool
  const WORKERS = phone ? BUDGET.workers : Math.max(2, Math.min(BUDGET.workers, (navigator.hardwareConcurrency || 4) - 2))

  // Bound main-thread and mover WASM sector caches and play caps explicitly by device tier (#255).
  const MAIN_KEEPS = BUDGET.mainKeeps
  const MOVER_KEEPS = BUDGET.moverKeeps
  const MAIN_BUDGET = { tier: TIER_CODE, keeps: MAIN_KEEPS, maxBodies: BUDGET.maxBodies, maxFires: BUDGET.maxFires }
  const MOVER_BUDGET = { tier: TIER_CODE, keeps: MOVER_KEEPS, maxBodies: BUDGET.maxBodies, maxFires: BUDGET.maxFires }
  const applyMainBudget = () => {
    if (typeof inner.world_budget === 'function') inner.world_budget(MAIN_BUDGET.tier, MAIN_BUDGET.keeps, MAIN_BUDGET.maxBodies, MAIN_BUDGET.maxFires)
    else inner.world_memory_budget?.(MAIN_BUDGET.keeps)
  }
  applyMainBudget()
  if (podiumActive) inner.world_podium?.(1)
  // A Bay tile this page's core takes after it was asked about the place (#398 box 4): its paths and anything its
  // solver kept there are made again from the tile, as in the mover (mover.ts) and the world's process (world.mjs).
  setTaken((c, x0, z0, size) => (c as Core).world_regrow?.(x0 - 96, z0 - 96, x0 + size + 96, z0 + size + 96))
  // On phones, keep main-thread Bay tiles within `pageKeep` (L0 ±100 m = at most 4 tiles, L1 ±200 m, no L2) so
  // `wasmPage` never holds 9+ simultaneous downtown packs in linear memory (#255).
  // A phone keeps to the eye's own tiles (its whole budget is the 4 round it), whatever its speed; a bigger device is
  // also given the place ahead of a fast eye (`velocity`, cells a second).
  const nearMain = (c: object, x: number, z: number, velocity?: readonly [number, number]): Promise<boolean> =>
    TIER_CODE === 2
      ? Promise.all([need(c, x - 1000, z - 1000, x + 1000, z + 1000, 1), need(c, x - 2000, z - 2000, x + 2000, z + 2000, 16)]).then((w) => w.every(Boolean))
      : near(c, x, z, undefined, velocity)
  // Start on land, a little above a street — resolve arrival coordinates early so tile & release fetches overlap GPU pipeline creation (#83).
  const upright = innerHeight > innerWidth && !query.has('look') ? LOCAL?.upright : undefined
  const directLL = query.has('ll') && !!BAY_START
  const arrive = !query.has('at') && !directLL && LOCAL?.arrive?.at.length === 3 ? { ...LOCAL.arrive, ...(upright?.yaw !== undefined ? { yaw: upright.yaw } : {}), ...(upright?.pitch !== undefined ? { pitch: upright.pitch } : {}) } : null
  let startX = arrive ? arrive.at[0] : podiumActive ? 0 : BAY_START ? BAY_START[0] : BAY_ON ? 519_500 : 700, startZ = arrive ? arrive.at[2]! : podiumActive ? 0 : BAY_START ? BAY_START[1] : BAY_ON ? 661_150 : 4070
  // Before `seen.near`, fetch only the single L0 tile under the eye for `ground_at`/`feet_at` (full `nearMain` defers to `nearPicture`, #840).
  const underfootPromise = STREAM && !podiumActive ? need(inner, startX - 250, startZ - 250, startX + 250, startZ + 250, 1) : Promise.resolve(true)
  const releasedPromise = LOCAL?.release ? where().catch(() => null) : Promise.resolve(null)

  const room = Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize)
  const poolMb = Math.min(bounded(query.get('pool'), POOL_MB, 16, 2048, true), Math.floor(room / (1 << 20)))
  // (Three whole sizes from 2 to 32 sectors, #81, or the device's own: a link cannot ask for a box past the GPU.)
  const gridAsked = numbers('grid', []), grid = (gridAsked.length === 3 && gridAsked.every((n) => Number.isFinite(n)) ? gridAsked.map((n) => bounded(String(n), 8, 2, 32, true)) : phone ? [8, 8, 8] : [16, 8, 16]) as [number, number, number]
  /** Edits, one after another, as one edit of rows a column of sectors reads the same after their balls and blasts (the core's `merge_rows`). */
  const merge = (edits: readonly Edit[], lod: number, x0: number, x1: number, z0: number, z1: number): Edit => mergeRows(core, edits, lod, x0, x1, z0, z1)
  const world = new World(device, {
    merge,
    surveyedWalls: BAY_ON,
    grid,
    levels: bounded(query.get('levels'), (phone ? 8 : 9) + FINE_ASKED, 1, MAX_LEVELS, true),
    poolWords: (poolMb << 20) / 4,
    fine: FINE_ASKED,
    // Cells may hold finer cells (#259): a made thing may be of cells of 2.5 or 1.25 cm (#372). `?bricks=1` from the
    // start, `?bricks=0` never; otherwise from the moment this world first holds such a thing, so that a world
    // without one pays nothing (world.ts `bricksLater`).
    bricks: query.get('bricks') === '1' || (BAY_ON && query.get('bricks') !== '0'),
    fineSun: query.get('bricks') === '1' && query.get('finesun') !== '0',
    // Shadows at the thing's own grain are dear where a fine thing fills the view (#372: 47% of the frame against 30% without, a car 5 m off and a house front), so they are for `?finesun=1`; without, a fine thing shades as its cells of 10 cm.
    bricksLater: !BAY_ON && query.get('bricks') === null ? { fineSun: query.get('finesun') === '1' } : undefined,
    // Each maker holds its own core and the tiles round what it makes (bay.ts `HOLD`): a phone has two (#450).
    workers: bounded(query.get('workers'), WORKERS, 1, 8, true),
    podium: podiumActive,
  })
  // Start sector workers immediately so tile fetches and near-sector builds overlap WebGPU shader compilation (#840 Phase 2B).
  const farAsked = query.get('far') === '' ? '' : query.has('far') ? samePath(query.get('far')) : null
  if (query.has('far') && farAsked === null) console.warn('?far= names no path of this site: the realm\'s own far model is drawn')
  const earlyFarReach = bounded(query.get('farreach'), 500, 0, 20_000)
  const expectFar = farAsked !== '' && (farAsked !== null || !!LOCAL?.far || !!LOCAL?.release) && earlyFarReach > 0
  if (expectFar) {
    world.farFrom = world.levels.filter((l) => l.index === 0 || ((l.grid[0] * SIDE) << (l.index - 1)) / 2 < earlyFarReach * M).length
  }
  // A column's edits merged by a maker, not in `World.update` (#704); `?tidyhere=1` merges them on this thread as before.
  // Phones keep the old way: a column's first ask would go out unmerged, against #544's bound on a maker's edits.
  world.tidyOnMakers = query.get('tidyhere') !== '1' && !phone
  // Keep workers fed as they answer on unconstrained desktops (where tidy runs off-thread) and lead asks along travel velocity
  // so buildings stay at full detail ahead of the player at driving/flying speeds (`?asknow=0` / `?nearlead=0` opt out).
  const askNowDefault = query.has('asknow') ? query.get('asknow') === '1' : world.tidyOnMakers
  world.leadAsks = query.get('nearlead') !== '0'
  // Keep workers fed immediately on answer while booting before `seen.near` (no edits yet, zero tidy cost); restored once `seen.near` clears.
  world.askOnAnswer = true
  // Wake any `lacking` columns immediately as soon as their Bay tile finishes fetching on the page.
  setTileArrived((_lvl, x0, z0, size) => world.wakeLacking(x0, z0, x0 + size, z0 + size))
  while (!BAY_ON && !podiumActive && core.ground_at(startX, startZ) < 120 && startX < 400_000) startX += 1280
  const earlyAt = arrive
    ? arrive.at.map((c) => c / M)
    : stageWorkbench && !query.has('at')
      ? (podiumActive ? [5.8, Math.max(0, core.ground_at(0, 0) / M) + 2.1, 5.0] : [83.5, Math.max(-2, core.ground_at(760, 4074) / M) + 2.4, 412.9])
      : numbers('at', [startX / M, Math.max(core.ground_at(startX, startZ), 0) / M + 12, startZ / M])
  const earlyLook = arrive && !query.has('look')
    ? [(arrive.yaw * 180) / Math.PI, (arrive.pitch * 180) / Math.PI]
    : stageWorkbench && !query.has('look')
      ? (podiumActive ? [-131, -8.5] : [-53.75, -8.56])
      : numbers('look', directLL ? [0, -10] : BAY_ON ? [64, 4] : [20, -8])
  const earlyFov = Number(query.get('fov') ?? (arrive && upright?.fov) ?? (directLL ? undefined : LOCAL?.fov) ?? 70)
  const earlyYaw = (earlyLook[0] * Math.PI) / 180
  const earlyPitch = (Math.max(-90, Math.min(90, earlyLook[1])) * Math.PI) / 180
  const earlyEye: readonly [number, number, number] = [earlyAt[0] * M * FINE, earlyAt[1] * M * FINE, earlyAt[2] * M * FINE]
  const applyOpeningFrustum = (eye: readonly [number, number, number], yaw: number, pitch: number, fovDeg: number) => {
    if (podiumActive) return
    const cp = Math.cos(pitch), aspect = (laid.w || innerWidth || 1280) / Math.max(1, laid.h || innerHeight || 720)
    world.setFrustum({
      eye,
      forward: [Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp],
      right: [Math.cos(yaw), 0, Math.sin(yaw)],
      tanHalfX: Math.tan((fovDeg * Math.PI) / 360) * Math.max(0.25, aspect),
    }, true)
  }
  if (!globalThis.VW_LANDING) {
    applyOpeningFrustum(earlyEye, earlyYaw, earlyPitch, earlyFov)
    world.update(earlyEye)
  } else {
    // Landing ships only the 24 wedge tiles: wait for `manifest.json`'s wedge before dispatching worker fetches.
    void releasedPromise.then((r) => {
      const w = (r?.farListing as { wedge?: Parameters<typeof unseen>[0] } | undefined)?.wedge
      if (w && !world.unseen) world.unseen = (x0, z0, x1, z1) => unseen(w, x0, z0, x1, z1)
      applyOpeningFrustum(earlyEye, earlyYaw, earlyPitch, earlyFov)
      world.update(earlyEye)
    })
  }
  // Build ONLY the critical Frame-1 GPU pipelines in one concurrent Promise.all (#83, #840 Phase 2B);
  // non-Frame-1 passes warm asynchronously after `firstPicture` unless explicitly forced by query flags.
  let activeMaxCanvasPixels = Math.min(BUDGET.maxCanvasPixels, bootFeatures.fastShade ? QUALITY_SPECS.min.maxCanvasPixels : Infinity)
  const initMax: [number, number] = capCanvasSize(
    (laid.w || innerWidth || 1280) * initDpr,
    (laid.h || innerHeight || 720) * initDpr,
    activeMaxCanvasPixels,
  )
  const initRenderScale = query.has('scale') ? bounded(query.get('scale'), BUDGET.maxRenderScale, 0.25, 1.5) : BUDGET.maxRenderScale
  const renderMax: [number, number] = [
    Math.max(1, Math.round(initMax[0] * initRenderScale)),
    Math.max(1, Math.round(initMax[1] * initRenderScale)),
  ]
  const savedUpMode = typeof savedUpPrefs?.mode === 'string' && (UPSCALE_MODES as readonly string[]).includes(savedUpPrefs.mode)
    ? (savedUpPrefs.mode as UpscaleMode)
    : null
  const savedSharpness = typeof savedUpPrefs?.sharpness === 'number' && Number.isFinite(savedUpPrefs.sharpness)
    ? Math.round(Math.max(0, Math.min(1, savedUpPrefs.sharpness)) * 100) / 100
    : null
  const taaAsked = query.has('taa') ? query.get('taa') !== '0' : (savedUpMode !== null ? savedUpMode !== 'off' : bootSpec.upscale !== 'off')
  const upscalePinned = query.has('taa')
  let upscaleMode: UpscaleMode = hasCompute && taaAsked ? (savedUpMode && savedUpMode !== 'off' && !upscalePinned ? savedUpMode : 'tsr') : 'off'
  /** The governor's range for an upscaler and quality tier: Performance goes below the tier's minimum only with TSR (#704). */
  const scaleRangeFor = (mode: UpscaleMode, tier: QualityTier = bootTier, fastShade = bootFeatures.fastShade) => {
    const ultraFloor = tier === 'ultra' && !fastShade
    const min = ultraFloor ? Math.max(BUDGET.minRenderScale, QUALITY_SPECS[tier].minRenderScale) : BUDGET.minRenderScale
    return {
      min,
      max: BUDGET.maxRenderScale,
      quality: BUDGET.qualityRenderScale,
      driveMin: !ultraFloor && mode === 'tsr' ? BUDGET.driveMinRenderScale : min,
    }
  }
  let taaEnabled = upscaleMode !== 'off' && hasCompute
  const sharpPinned = query.has('taa_sharp')
  let taaSharpness = sharpPinned ? bounded(query.get('taa_sharp'), 0.34, 0, 1) : (savedSharpness ?? (bootSpec.taaSharp && !bootFeatures.fastShade ? 0.34 : 0))
  let userSetUpscale = savedUpMode !== null || upscalePinned
  let userSetSharpness = savedSharpness !== null || sharpPinned
  let userSetMotionBlur = savedBlurPref !== null
  const clusterLightsAsked = query.get('cluster_lights') !== '0'
  const dynShadowsParam = query.get('dyn_shadows')
  const dynShadowsAsked = dynShadowsParam !== null ? dynShadowsParam !== '0' : (bootFeatures.shadows && !bootFeatures.fastShade && bootSpec.dynShadows)
  const skyLutAsked = query.get('sky_lut') !== '0'
  const volCloudsParam = query.get('vol_clouds')
  const volCloudsAsked = volCloudsParam !== null ? volCloudsParam !== '0' : (bootFeatures.volumetrics && !bootFeatures.fastShade && bootSpec.volClouds)
  const froxelFogParam = query.get('froxel_fog')
  const froxelFogAsked = froxelFogParam !== null ? froxelFogParam !== '0' : (bootFeatures.volumetrics && !bootFeatures.fastShade && bootSpec.froxelFog)
  const giParam = query.get('gi')
  const restirParam = query.get('restir')
  const gtaoParam = query.get('gtao')
  const fastShadeParam = query.get('fast_shade')
  const autotileParam = query.get('autotile')
  const splitReflParam = query.get('split_refl')
  const bootGi = bootFeatures.gi && !bootFeatures.fastShade
  const giAlloc = giParam === '1' || (giParam !== '0' && bootGi)
  const restirAlloc = restirParam === '1' || (restirParam !== '0' && bootGi && budgetTier !== 'xr')
  const gtaoAlloc = gtaoParam === '1' || (gtaoParam !== '0' && bootFeatures.volumetrics && !bootFeatures.fastShade)
  const sparseVisAlloc = bootGi && !phone
  const splitReflAlloc = splitReflParam !== '0' && sparseVisAlloc && bootFeatures.mirrors
  const bootFastShade = fastShadeParam === '1' ? true : fastShadeParam === '0' ? false : bootFeatures.fastShade
  const bootAutotile = autotileParam === '1' ? true : autotileParam === '0' ? false : !bootFastShade
  let giOverride: boolean | null = giParam === '1' ? true : giParam === '0' ? false : null
  let restirOverride: boolean | null = restirParam === '1' ? true : restirParam === '0' ? false : null
  const halfInitMax: [number, number] = [Math.max(1, (renderMax[0] + 1) >> 1), Math.max(1, (renderMax[1] + 1) >> 1)]
  let clusterLightsEnabled = clusterLightsAsked && hasCompute
  let dynShadowsEnabled = dynShadowsAsked
  let skyLutEnabled = skyLutAsked && hasCompute
  let volCloudsEnabled = volCloudsAsked && hasCompute
  let froxelFogEnabled = froxelFogAsked && hasCompute
  // Env-probe cubemap face size by tier (capped by device class: phone 64, tablet/xr 128); `?probeSize=64|128|256` overrides (#584).
  const probeSizeAsked = Number(query.get('probeSize'))
  const probeSizeFor = (tier: QualityTier): EnvProbeSize => {
    const s = QUALITY_SPECS[tier].envProbeSize
    if (phone) return 64
    if (budgetTier === 'tablet' || budgetTier === 'xr') return (s > 128 ? 128 : s) as EnvProbeSize
    return s
  }
  const envProbeSize: EnvProbeSize = isEnvProbeSize(probeSizeAsked) ? probeSizeAsked : probeSizeFor(bootTier)
  // Keep deterministic test paths waiting cleanly when explicitly requested by query flags or workbench mode.
  const eagerAll = stageWorkbench
  const eagerTaa = eagerAll || (query.has('taa') && taaAsked)
  const eagerDynShadows = eagerAll || (query.has('shadows') && query.get('shadows') !== '0') || (dynShadowsParam !== null && dynShadowsParam !== '0')
  const eagerSkyLut = eagerAll || query.get('sky_lut') === '1'
  const eagerVolClouds = eagerAll || volCloudsParam === '1'
  const eagerFroxelFog = eagerAll || froxelFogParam === '1'
  const eagerGi = giParam === '1'
  const eagerRestir = restirParam === '1'
  const eagerCluster = eagerAll || query.get('cluster_lights') === '1' || eagerRestir || eagerGi
  const eagerGtao = gtaoParam === '1'
  const eagerFog = eagerAll || (query.has('fog') && Number(query.get('fog')) > 0)
  const eagerSpace = earlyAt[1] > 6_000
  const eagerNight = (() => {
    const h = query.get('hour')
    if (h === null) return false
    const n = Number(h)
    return Number.isFinite(n) && (n < 7 || n > 17.5)
  })()
  const deferPass = { defer: !eagerAll }
  let marchRef: Marcher | null = null
  const marchPromise = marcher(device, gpu.sceneFormat, world, false, !!LOCAL?.release, renderMax, {
    envProbeSize,
    fastShade: bootFastShade,
    autotile: bootAutotile,
    gtao: gtaoAlloc,
    gi: giAlloc,
    sparseVis: sparseVisAlloc,
    splitRefl: splitReflAlloc,
    taaMeta: bootSpec.taaMeta && !bootFastShade,
    deferNonCritical: !eagerAll,
    podium: podiumActive,
    eagerGtao,
    eagerGi,
    eagerRestir,
    eagerNight,
  }).then((m) => {
    marchRef = m
    loading.step('engine')
    return m
  })
  const farPromise = releasedPromise.then((rel) =>
    farOf(
      device,
      gpu.sceneFormat,
      () => marchRef!,
      farAsked ?? (rel?.far ? rel.manifest : LOCAL?.far ? new URL(LOCAL.far, location.href).href : null),
      farAsked === null && rel?.far ? rel.farListing : undefined,
    ),
  )
  const [
    march,
    blit,
    farModel,
    initTaa,
    initDynShadows,
    initSkyLut,
    initVolClouds,
    initFroxelFog,
    initGi,
    initPlanet,
    initCatenaryWires,
    initRestir,
    initDebris,
    initSmoke,
    initWater,
    initShade,
    initRoadTracks,
    released,
  ] = await Promise.all([
    marchPromise,
    glow(gpu),
    farPromise,
    eagerTaa && taaAsked && hasCompute ? import('./taa.ts').then(({ createTaa }) => createTaa(device, initMax, { depthHistory: bootSpec.taaMeta && !bootFastShade, prepared: BUDGET.taaMeta && query.get('tsr') !== 'legacy' })) : Promise.resolve<TaaPass | null>(null),
    eagerDynShadows && dynShadowsAsked ? import('./dynamic-shadows.ts').then(({ createDynamicShadows }) => createDynamicShadows(device, bootSpec.dynShadowSize)).catch((e) => { console.warn('dynShadows init failed:', e); return null }) : Promise.resolve<DynamicShadows | null>(null),
    eagerSkyLut && skyLutAsked && hasCompute ? import('./sky-lut.ts').then(({ createSkyLut }) => createSkyLut(device)).catch((e) => { console.warn('skyLut init failed:', e); return null }) : Promise.resolve<SkyLut | null>(null),
    eagerVolClouds && volCloudsAsked && hasCompute ? import('./volumetric-clouds.ts').then(({ createVolumetricClouds }) => createVolumetricClouds(device, renderMax)).catch((e) => { console.warn('volClouds init failed:', e); return null }) : Promise.resolve<VolumetricClouds | null>(null),
    // On phones and the landing (#708), defer FroxelFog 3D volume allocation until fog/rain/overcast weather actually activates (#255).
    eagerFroxelFog && froxelFogAsked && hasCompute && !phone && !globalThis.VW_LANDING ? import('./froxel-fog.ts').then(({ createFroxelFog }) => createFroxelFog(device, bootSpec.froxelDims)).catch((e) => { console.warn('froxelFog init failed:', e); return null }) : Promise.resolve<FroxelFogPass | null>(null),
    eagerGi && giAlloc && hasCompute ? import('./gi.ts').then(({ createVoxelGI }) => createVoxelGI(device, { maxSize: halfInitMax })).catch((e) => { console.warn('gi init failed:', e); return null }) : Promise.resolve<VoxelGIPass | null>(null),
    eagerSpace ? import('./space.ts').then(({ space }) => space(device, gpu.sceneFormat)) : Promise.resolve<Awaited<ReturnType<typeof spaceFn>> | null>(null),
    eagerAll && BAY_ON && CATENARY_WIRES_ON ? import('./catenary-wires.ts').then(({ createCatenaryWires }) => createCatenaryWires(device, gpu.sceneFormat, { shadowResolution: phone ? 512 : 1024 })).catch((e) => { console.warn('catenaryWires init failed:', e); return null }) : Promise.resolve<CatenaryWires | null>(null),
    eagerRestir && restirAlloc && hasCompute
      ? Promise.all([marchPromise, import('./restir.ts')]).then(([m, { createRestirDI }]) => createRestirDI(device, {
          maxSize: halfInitMax,
          evalMode: 'scene',
          occlusionWgsl: m.restirOcclusionWgsl,
          occlusionBindGroupLayout: m.worldBindGroupLayout,
        }).catch((e) => { console.warn('restir init failed:', e); return null }))
      : Promise.resolve<RestirDIPass | null>(null),
    eagerAll ? import('./crumbs.ts').then(({ crumbs }) => crumbs(device, gpu.sceneFormat, deferPass)) : Promise.resolve<Awaited<ReturnType<typeof crumbsFn>> | null>(null),
    eagerAll ? import('./puffs.ts').then(({ puffs }) => puffs(device, gpu.sceneFormat, undefined, deferPass)) : Promise.resolve<Awaited<ReturnType<typeof puffsFn>> | null>(null),
    eagerAll ? import('./water.ts').then(({ flowing }) => flowing(device, gpu.sceneFormat, undefined, deferPass)) : Promise.resolve<Awaited<ReturnType<typeof flowingFn>> | null>(null),
    eagerAll ? import('./under.ts').then(({ under }) => under(device, gpu.sceneFormat, deferPass)) : Promise.resolve<Awaited<ReturnType<typeof underFn>> | null>(null),
    eagerAll ? import('./tracks.ts').then(({ tracks }) => tracks(device, gpu.sceneFormat, deferPass)) : Promise.resolve<Awaited<ReturnType<typeof tracksFn>> | null>(null),
    releasedPromise,
    eagerCluster && clusterLightsEnabled
      ? marchPromise.then((m) => m.localLights.initClustered().catch((e) => { console.warn('clusterLights init failed:', e); clusterLightsEnabled = false; return null }))
      : Promise.resolve(null),
  ])
  // Eagerly construct march-dependent overlay passes only when workbench (`eagerAll`) or `?fog=` (`eagerFog`) requires them before Frame 1.
  const [initFalling, initMarine, initFolk, initStaff, initCarWheels] = await Promise.all([
    eagerAll ? import('./pieces.ts').then(({ pieces }) => pieces(device, gpu.sceneFormat, march, deferPass)) : Promise.resolve<Awaited<ReturnType<typeof piecesFn>> | null>(null),
    eagerFog ? import('./fog.ts').then(({ fog }) => fog(device, gpu.sceneFormat, march, { defer: false })) : Promise.resolve<Awaited<ReturnType<typeof fogFn>> | null>(null),
    eagerAll ? import('./people.ts').then(({ people }) => people(device, gpu.sceneFormat, march, deferPass)) : Promise.resolve<Awaited<ReturnType<typeof peopleFn>> | null>(null),
    eagerAll ? import('./wand.ts').then(({ wand }) => wand(device, gpu.sceneFormat, march, core, controls, over, deferPass)) : Promise.resolve<Awaited<ReturnType<typeof wandFn>> | null>(null),
    eagerAll ? import('./wheels.ts').then(({ wheels }) => wheels(device, gpu.sceneFormat, march.localLights.buffer, march.tubeLights.buffer, deferPass)) : Promise.resolve<Awaited<ReturnType<typeof wheelsFn>> | null>(null),
  ])
  let debrisRef = initDebris
  let smokeRef = initSmoke
  let waterRef = initWater
  let shadeRef = initShade
  let roadTracksRef = initRoadTracks
  let fallingRef = initFalling
  let marineRef = initMarine
  let folkRef = initFolk
  let staffRef = initStaff
  let carWheelsRef = initCarWheels
  let ragdollsRef: RagdollLiveController | null = null
  // Shared mutable sim fields read by `frame()` before Tier 2 gameplay modules finish loading.
  const spoiled: Pick<Edit, 'box'>[] = []
  let grassNeedsRefresh = false
  let ticking = false, tickSentAt = 0, bodies = 0
  let flames = new Float32Array(0)
  interface PlayHooks {
    readonly alive: ReturnType<typeof import('./living.ts').living>
    readonly me: ReturnType<typeof import('./person.ts').person>
    readonly stuntHud: ReturnType<typeof import('./stunts.ts').stunts>
    readonly gathering: ReturnType<typeof import('./gather.ts').gather>
    readonly grip: ReturnType<typeof import('./hands.ts').hands>
    readonly moving: Map<number, Piece>
    readonly shades: () => readonly { at: readonly [number, number, number]; yaw: number; half: readonly [number, number]; high: number; lift: number; scorch?: number }[]
    readonly wheelVehicles: () => WheelVehicle[]
    readonly groundUnder: (x: number, y: number, z: number) => number
    readonly groundSample: (x: number, z: number) => { y: number; kind: number }
    readonly drawAhead: (now: number) => void
    readonly fallOn: (dt: number) => void
    readonly stepSpells: (dt: number) => void
    readonly stepFight: (dt: number, v: View, rate: number) => void
    readonly drawSpells: (enc: GPUCommandEncoder, to: Offscreen, v: View, t: number) => ReturnType<typeof postFx> | null
    readonly syncWeapon: (dt: number, v: View, rate: number) => void
    readonly ownHold: (v: View) => void
    readonly worldPace: () => number
    readonly getMagic: () => { step(dt: number): void } | null
    readonly getMade: () => ReturnType<typeof import('./things.ts').things>
    readonly getWishes: () => { readonly busy: number }
    readonly getFar: () => ReturnType<typeof linkFn> | null
    readonly getOthers: () => { where(by: string): readonly [number, number, number] | null } | null
  }
  let playHooks: PlayHooks | null = null
  let planet: Awaited<ReturnType<typeof spaceFn>> | null = initPlanet
  let planetOpening: Promise<void> | null = null
  const ensurePlanet = () => {
    if (planet || planetOpening) return
    planetOpening = import('./space.ts').then(({ space }) => space(device, gpu.sceneFormat)).then(
      (p) => { planet = p },
      (e: unknown) => { console.warn('space lazy init failed:', e) },
    ).finally(() => { planetOpening = null })
  }
  let skyEggs: Awaited<ReturnType<typeof eggSkyFn>> | null = null
  let skyEggsOpening: Promise<void> | null = null
  const ensureSkyEggs = () => {
    if (skyEggs || skyEggsOpening) return
    skyEggsOpening = import('./eggs-sky.ts').then(({ eggSky }) => eggSky(device, gpu.sceneFormat, march)).then(
      (p) => { skyEggs = p },
      (e: unknown) => { console.warn('eggSky lazy init failed:', e) },
    ).finally(() => { skyEggsOpening = null })
  }
  let catenaryWires: CatenaryWires | null = initCatenaryWires
  let catenaryOpening: Promise<void> | null = null
  let catenaryEnabled = Boolean(BAY_ON && CATENARY_WIRES_ON)
  let catenaryShadowsEnabled = query.get('wire_shadows') !== '0'
  const ensureCatenaryWires = () => {
    if (!BAY_ON || !CATENARY_WIRES_ON || catenaryWires || catenaryOpening) return
    catenaryOpening = import('./catenary-wires.ts').then(({ createCatenaryWires }) => createCatenaryWires(device, gpu.sceneFormat, { shadowResolution: phone ? 512 : 1024 })).then(
      (p) => { catenaryWires = p; march.setExternalPasses({ catenaryWires: p }) },
      (e: unknown) => { console.warn('catenaryWires lazy init failed:', e); catenaryEnabled = false },
    ).finally(() => { catenaryOpening = null })
  }
  let skyLut: SkyLut | null = initSkyLut
  let skyLutOpening: Promise<void> | null = null
  const ensureSkyLut = () => {
    if (!skyLutEnabled || !hasCompute || skyLut || skyLutOpening) return
    skyLutOpening = import('./sky-lut.ts').then(({ createSkyLut }) => createSkyLut(device)).then(
      (pass) => { skyLut = pass; march.setExternalPasses({ skyLut: pass }) },
      (e: unknown) => { console.warn('skyLut lazy init failed:', e); skyLutEnabled = false },
    ).finally(() => { skyLutOpening = null })
  }
  let clusterOpening: Promise<void> | null = null
  const ensureClusterLights = () => {
    if (!clusterLightsEnabled || !hasCompute || march.localLights.clustered || clusterOpening) return
    clusterOpening = march.localLights.initClustered().then(
      () => {},
      (e: unknown) => { console.warn('clusterLights lazy init failed:', e); clusterLightsEnabled = false },
    ).finally(() => { clusterOpening = null })
  }
  let lastWireRev = -1, lastWireX = NaN, lastWireZ = NaN, lastCatenaryActive = false, lastCatenaryShadowActive = false
  // Quenched fire's steam comes as dust of kind WATER (#414): it rises from the smoke, not as cubes from the debris.
  if (debrisRef && smokeRef) { const s = smokeRef; debrisRef.steam = (at, amount) => s.steam(at, amount) }
  let taaPass: TaaPass | null = initTaa
  let taaOpening: Promise<void> | null = null
  let taaFailed = false
  let pendingUpscaleMode: UpscaleMode = upscaleMode
  const ensureTaa = (want: UpscaleMode) => {
    pendingUpscaleMode = want
    if (taaPass || taaOpening || taaFailed || !hasCompute) return
    const targetSize: [number, number] = [Math.max(initMax[0], canvas.width || 1280), Math.max(initMax[1], canvas.height || 720)]
    taaOpening = import('./taa.ts').then(({ createTaa }) => createTaa(device, targetSize, { depthHistory: QUALITY_SPECS[activeTier].taaMeta && !activeFeatures.fastShade, prepared: BUDGET.taaMeta && query.get('tsr') !== 'legacy' })).then(
      (pass) => {
        taaPass = pass
        march.setExternalPasses({ taa: pass })
        upscaleMode = pendingUpscaleMode
        taaEnabled = upscaleMode !== 'off'
        resetTaa()
      },
      (e: unknown) => { console.warn('taa lazy init failed:', e); taaFailed = true; upscaleMode = 'off'; taaEnabled = false },
    ).finally(() => { taaOpening = null })
  }
  let dynShadows: DynamicShadows | null = initDynShadows
  let dynShadowsSize = initDynShadows ? bootSpec.dynShadowSize : 0
  let dynShadowsOpening: Promise<void> | null = null
  const ensureDynShadows = (size = QUALITY_SPECS[activeTier].dynShadowSize) => {
    if (!dynShadowsEnabled || dynShadowsOpening) return
    if (dynShadows && dynShadowsSize === size) return
    dynShadowsOpening = import('./dynamic-shadows.ts').then(({ createDynamicShadows }) => createDynamicShadows(device, size)).then(
      (pass) => {
        const prev = dynShadows
        dynShadows = pass
        dynShadowsSize = size
        march.setExternalPasses({ dynShadows: pass })
        prev?.destroy()
      },
      (e: unknown) => { console.warn('dynShadows lazy init failed:', e); dynShadowsEnabled = false },
    ).finally(() => { dynShadowsOpening = null })
  }
  let giPass: VoxelGIPass | null = initGi
  let giOpening: Promise<void> | null = null
  const currentHalfSize = (): [number, number] => [
    Math.max(1, (Math.max(1, Math.round((canvas.width || initMax[0]) * scale)) + 1) >> 1),
    Math.max(1, (Math.max(1, Math.round((canvas.height || initMax[1]) * scale)) + 1) >> 1),
  ]
  const ensureGiPass = () => {
    if (giPass || giOpening || !hasCompute) return
    giOpening = import('./gi.ts').then(({ createVoxelGI }) => createVoxelGI(device, { maxSize: currentHalfSize() })).then(
      (pass) => { giPass = pass; march.setExternalPasses({ gi: pass }); resetGi() },
      (e: unknown) => { console.warn('gi lazy init failed:', e) },
    ).finally(() => { giOpening = null })
  }
  let froxelFog: FroxelFogPass | null = initFroxelFog
  let froxelFogOpening: Promise<void> | null = null
  const ensureFroxelFog = (dims: readonly [number, number, number] = QUALITY_SPECS[activeTier].froxelDims) => {
    if (froxelFogOpening || !froxelFogEnabled || !hasCompute) return
    if (froxelFog && froxelFog.dims[0] === dims[0] && froxelFog.dims[1] === dims[1] && froxelFog.dims[2] === dims[2]) return
    froxelFogOpening = import('./froxel-fog.ts').then(({ createFroxelFog }) => createFroxelFog(device, dims)).then(
      (pass) => {
        const prev = froxelFog
        froxelFog = pass
        froxelFogNeedsReset = true
        march.setExternalPasses({ froxelFog: pass })
        prev?.destroy()
      },
      (e: unknown) => { console.warn('froxelFog lazy init failed:', e); froxelFogEnabled = false },
    ).finally(() => { froxelFogOpening = null })
  }
  march.setExternalPasses({ dynShadows, catenaryWires, skyLut, gi: giPass, glow: blit, taa: taaPass, froxelFog })
  let volClouds: VolumetricClouds | null = initVolClouds
  let volCloudsMax: [number, number] = [renderMax[0], renderMax[1]]
  let volCloudsGrowing: Promise<void> | null = null
  const ensureVolClouds = () => {
    if (volClouds || volCloudsGrowing || !volCloudsEnabled || !hasCompute) return
    const needW = Math.max(renderMax[0], Math.round((canvas.width || 1280) * scale))
    const needH = Math.max(renderMax[1], Math.round((canvas.height || 720) * scale))
    volCloudsGrowing = import('./volumetric-clouds.ts').then(({ createVolumetricClouds }) => createVolumetricClouds(device, [needW, needH])).then(
      (pass) => { volClouds = pass; volCloudsMax = [needW, needH]; volCloudsNeedsReset = true },
      (e: unknown) => { console.warn('volClouds lazy init failed:', e); volCloudsEnabled = false },
    ).finally(() => { volCloudsGrowing = null })
  }
  const ensureVolCloudsSize = (needW: number, needH: number) => {
    if (!volCloudsEnabled || !hasCompute || volCloudsGrowing || (needW <= volCloudsMax[0] && needH <= volCloudsMax[1])) return
    const nextMax: [number, number] = [Math.max(volCloudsMax[0], needW), Math.max(volCloudsMax[1], needH)]
    volCloudsGrowing = import('./volumetric-clouds.ts').then(({ createVolumetricClouds }) => createVolumetricClouds(device, nextMax)).then(
      (nextPass) => {
        volClouds?.destroy()
        volClouds = nextPass
        volCloudsMax = nextMax
      },
      (e: unknown) => { console.warn('volClouds resize failed:', e) },
    ).finally(() => { volCloudsGrowing = null })
  }
  let resetInProgress = false, resetWarmFrames = 0
  let resetGen = 0, setDownGen = 0
  let resetTeardown: Promise<void> | null = null
  // TAA / TSR-lite & Wave 3D-1/3D-2 temporal/timing state (declared before hour/realm hooks and rAF loop to avoid TDZ).
  let taaFrame = 0, taaNeedsReset = true, taaWasActive = false, taaMs = 0, gtaoMs = 0
  let clusterLightsMs = 0, dynShadowsMs = 0, volCloudsMs = 0, froxelFogMs = 0
  let giMs = 0, giCascadeMs = 0, giTraceMs = 0, giSvgfMs = 0
  let lastClusterActive = false, lastDynShadowActive = false, lastSkyLutActive = false, lastVolCloudsActive = false, lastFroxelFogActive = false
  /** The hero piece the env probe last traced around (#584): a different one re-warms all 6 faces. */
  let lastProbeHero: object | undefined
  let lastProbePosX = NaN, lastProbePosY = NaN, lastProbePosZ = NaN
  let lastGiActive = false, lastRestirActive = false
  let clusterHadLights = false, volCloudsNeedsReset = true, froxelFogNeedsReset = true
  /** Frames the froxel fog's volume was carried without a refresh (quality step `fogHalfRate`), and the time they spanned. */
  let fogCarried = 0, fogCarriedDt = 0
  let giNeedsReset = true, giSvgfReset = false, giForceFullFrames = 8, giEditPending = false, giSunPending = false, restirNeedsReset = true, restirFrame = 0
  let taaPrevEye: readonly [number, number, number] | null = null
  let taaPrevFwd: readonly [number, number, number] | null = null
  let taaPrevTanHalf: number | null = null
  let taaPrevFlags = -1, taaPrevMaps = true, taaPrevUnder = false
  const prevOverlayEye: [number, number, number] = [0, 0, 0]
  const prevOverlayFwd: [number, number, number] = [0, 0, 1]
  const prevOverlayRight: [number, number, number] = [1, 0, 0]
  const prevOverlayUp: [number, number, number] = [0, 1, 0]
  const prevOverlayView: View = {
    eye: prevOverlayEye,
    forward: prevOverlayFwd,
    right: prevOverlayRight,
    up: prevOverlayUp,
    tanHalf: 1,
  }
  let prevOverlayValid = false
  let prevOverlayAspect = 1
  let restirPass: RestirDIPass | null = null
  const resetGi = () => { giNeedsReset = true; giForceFullFrames = 2; giPass?.reset() }
  const resetRestir = () => { restirNeedsReset = true; restirPass?.reset() }
  const resetVolumetrics = () => {
    volCloudsNeedsReset = true
    froxelFogNeedsReset = true
    volClouds?.reset()
    froxelFog?.reset()
    resetGi()
    resetRestir()
  }
  const resetTaa = () => { taaNeedsReset = true; prevOverlayValid = false; taaPass?.reset(); resetVolumetrics() }
  const taaGlowSrc: { texture: GPUTexture; color: GPUTextureView; size: [number, number]; allocSize: [number, number]; bloomSize: [number, number]; bloomAllocSize: [number, number] } = {
    texture: null as unknown as GPUTexture,
    color: null as unknown as GPUTextureView,
    size: [1, 1],
    allocSize: [1, 1],
    bloomSize: [1, 1],
    bloomAllocSize: [1, 1],
  }
  // A world that comes to hold finer cells is drawn by a shader that looks into them: made again behind the frames, the old one drawing until it is ready.
  world.onFine = () => { core.fine_cells(1); void march.reshade((wgsl) => wgsl) }
  // In a world whose process holds a release (#526), this page's core holds finer cells from the start, as that process
  // and this page's makers of sectors do: else what it says is underfoot is grass a cell lower than what they have.
  if (world.options.bricks && (WORLD?.release || joined?.pin)) core.fine_cells(1)
  /** From this high (metres) the planet is drawn in place of the boxes of cells. The widest box is 13 km tall with the
   * eye at its middle, so the ground is out of it when the eye is 6.5 km up: from 8 km there was a blue square in haze. */
  const SPACE = 6_000
  restirPass = initRestir
  if (restirPass) march.setExternalPasses({ restir: restirPass })
  let restirOpening: Promise<void> | null = null
  const ensureRestirPass = () => {
    if (restirPass || restirOpening || !hasCompute) return
    restirOpening = import('./restir.ts').then(({ createRestirDI }) => createRestirDI(device, {
      maxSize: currentHalfSize(),
      evalMode: 'scene',
      occlusionWgsl: march.restirOcclusionWgsl,
      occlusionBindGroupLayout: march.worldBindGroupLayout,
    })).then(
      (pass) => { restirPass = pass; march.setExternalPasses({ restir: pass }); resetRestir() },
      (e: unknown) => { console.warn('restir lazy init failed:', e) },
    ).finally(() => { restirOpening = null })
  }
  // Lazy planar wet-floor reflection pass for glossy Studio Podium mode (#630): zero allocations outside podium.
  let heroRenderer: HeroRenderer | undefined
  let heroLoading: Promise<HeroRenderer> | undefined
  const loadHeroRenderer = () => heroLoading ??= Promise.all([import('./hero-mesh.ts'), import('./hero-vehicle.ts')]).then(([hm, hv]) => {
    heroMeshMod = hm
    heroVehicleMod = hv
    hm.setHeroSurfaceMaskTier(phone)
    hm.setHeroSurfaceMask(heroSurfaceMaskOn)
    return hm.createHeroRenderer(device, fetch, gpu.sceneFormat)
  }).then(renderer => heroRenderer = renderer)
  const heroCopies: { texture: GPUTexture; view: GPUTextureView }[][] = [[], []]
  void device.lost.then(() => { for (const pool of heroCopies) for (const copy of pool) copy.texture.destroy() })
  const heroSceneCopy = (encoder: GPUCommandEncoder, to: Offscreen, mirrored: boolean, index: number) => {
    const pool = heroCopies[Number(mirrored)]
    let copy = pool[index]
    const [width, height] = to.size
    if (!copy || copy.texture.width < width || copy.texture.height < height) {
      const old = copy
      if (old) void device.queue.onSubmittedWorkDone().then(() => old.texture.destroy(), () => old.texture.destroy())
      const texture = device.createTexture({ label: 'hero-behind-glass', size: [width, height], format: to.format,
        usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING })
      pool[index] = copy = { texture, view: texture.createView() }
    }
    encoder.copyTextureToTexture({ texture: to.texture }, { texture: copy.texture }, [width, height])
    return copy.view
  }
  let podiumRefl: PodiumReflection | null = null
  const ensurePodiumRefl = () => {
    if (!podiumActive || podiumRefl) return
    void import('./podium-refl.ts').then(({ createPodiumReflection }) => {
      if (!podiumRefl) podiumRefl = createPodiumReflection(gpu, gpu.sceneFormat)
    })
  }
  if (podiumActive) ensurePodiumRefl()
  // Small Magic (#226) and the live tools (#166): made off the first frame (`spellsReady`), null until they are there.
  let cleave: Cleave | null = null, rewind: Rewind | null = null, grass: Grass | null = null, rubble: AvbdRubble | null = null, combat: CombatTools | null = null
  /** The eye was moved by a jump, not gone there (an arrival, a trip on the map, a place the world gives, an interior's
   * door, a reset): whatever the Cleave had under way where it was, aimed, drawn or struck, is over (#332). Told here
   * where the eye is moved, not guessed from how far it went: flying goes as far. */
  const jumped = () => cleave?.clear()
  /** Puts the eye somewhere else at once: every jump of it in this file is made here. */
  const jumpEye = (to: Partial<typeof pose>) => { cleave?.clear(); Object.assign(pose, to) }
  // The spells' pass is warmed after `firstPicture` alongside other secondary GPU passes.
  // Smoke that meets walls (#166, smoke-grid.ts): its 32³ grid knows what is solid via batched `world_solid_box`
  // so recentering never allocates 512 KB `Ground::kept` sectors or thrashes phone caches. `?smokegrid=0` leaves it out.
  const bindSmokeSolidSampler = (s: Awaited<ReturnType<typeof puffsFn>>) => {
    if (query.get('smokegrid') === '0') return
    const solidBox = typeof core.world_solid_box === 'function'
      ? (ox: number, oy: number, oz: number, step: number, nx: number, ny: number, nz: number, out: Uint8Array) => {
          const ptr = core.world_solid_box!(ox, oy, oz, step, nx, ny, nz)
          const n = nx * ny * nz
          if (ptr && n > 0) out.set(wasmView(Uint8Array, core.memory, ptr, n))
        }
      : undefined
    const solidOne = typeof core.world_solid === 'function'
      ? (x: number, y: number, z: number) => core.world_solid!(Math.floor(x), Math.floor(y), Math.floor(z)) !== 0
      : (x: number, y: number, z: number) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)) !== 0
    s.setSolidSampler(solidOne, solidBox)
  }
  if (smokeRef) bindSmokeSolidSampler(smokeRef)
  /** Whether the billows of a blast and the tongues of its fire are drawn (#226, billows.ts): `?billows=0`, or `engine.off.add('billows')`, leaves them out. */
  const billowsAsked = query.get('billows') !== '0'
  // Show the place once its near boxes and skyline are ready. Coarser fallback cells have lower fetch priority.
  const nearLevels = farModel.listing && farModel.reach > 0
    ? world.levels.filter((l) => l.index === 0 || ((l.grid[0] * SIDE) << (l.index - 1)) / 2 < farModel.reach * M)
    : world.levels
  const farFromChanged = world.farFrom !== nearLevels.length
  world.farFrom = nearLevels.length
  world.farCovered = (x0, z0, x1, z1) => farModel.covers(x0, z0, x1, z1)
  // The landing's eye stands still (#708): what its view never sees is never made (landing-view.ts).
  const wedge = globalThis.VW_LANDING ? farModel.listing?.wedge : undefined
  if (wedge) world.unseen = (x0, z0, x1, z1) => unseen(wedge, x0, z0, x1, z1)
  if (farFromChanged && !podiumActive) {
    world.setFrustum(null, false)
    applyOpeningFrustum(earlyEye, earlyYaw, earlyPitch, earlyFov)
  }
  // Its folder holds the far model's landing cut and none of its bands: the cut is the far model there on every lens.
  farModel.cutAlone = !!globalThis.VW_LANDING
  farModel.onFallback = (x0, z0, x1, z1) => world.refreshFar(x0, z0, x1, z1)
  loading.step('skyline')
  const colours = palette(), stuff = materials()
  // What is heard (#247): `?sound=0` leaves it out. Deferred until after the first picture is drawn (#83) so
  // AudioContext creation (~250-350 ms) never blocks first paint or control.
  let firstDrawn = false, nearPainted = false
  let firstPictured = () => {}, nearPictured = () => {}
  const firstPicture = new Promise<void>((r) => { firstPictured = () => { firstDrawn = true; r() } })
  // Background-warm all deferred non-Frame-1 GPU pipelines in small macrotask slices right after the initial
  // picture is ready (`nearPicture` on static SF realms so dynamic chunks never compete with near tiles/landing.pack,
  // `firstPicture` elsewhere) so shader compilation runs off the critical path without creating long tasks (TBT).
  const startSecondaryWarmup = () => {
    const slices: readonly (() => void)[] = [
      () => { march.warmSecondary(); farModel.warmSecondary?.() },
      () => {
        if (skyLutEnabled && !skyLut) ensureSkyLut()
        if (upscaleMode !== 'off' && !taaPass && hasCompute) ensureTaa(upscaleMode)
      },
      () => {
        if (dynShadowsEnabled && !dynShadows) ensureDynShadows(QUALITY_SPECS[activeTier].dynShadowSize)
        if (clusterLightsEnabled && !march.localLights.clustered) ensureClusterLights()
      },
      () => {
        if (volCloudsEnabled && !volClouds) ensureVolClouds()
        if (froxelFogEnabled && !froxelFog && !phone && !globalThis.VW_LANDING) ensureFroxelFog(QUALITY_SPECS[activeTier].froxelDims)
      },
      () => {
        const wantGiNow = activeFeatures.gi && !activeFeatures.fastShade
        if ((giOverride ?? wantGiNow) && !giPass && hasCompute && giParam !== '0') ensureGiPass()
        if ((restirOverride ?? (wantGiNow && budgetTier !== 'xr')) && !restirPass && hasCompute && restirParam !== '0') ensureRestirPass()
      },
      () => {
        void fallingRef?.warm?.()
        void folkRef?.warm?.()
        void carWheelsRef?.warm?.()
        void shadeRef?.warm?.()
        void roadTracksRef?.warm?.()
      },
      () => {
        void debrisRef?.warm?.()
        void smokeRef?.warm?.()
        void waterRef?.warm?.()
        void marineRef?.warm?.()
        void staffRef?.warm?.()
      },
      () => {
        if (BAY_ON && CATENARY_WIRES_ON && !catenaryWires) ensureCatenaryWires()
        ensurePlanet()
        ensureSkyEggs()
        void blit.warmFx()
      },
      () => {
        if (!phone) void blit.warmLook()
      },
    ]
    let i = 0
    const next = () => {
      if (lost || i >= slices.length) return
      slices[i++]()
      if (i < slices.length) setTimeout(next, 0)
    }
    setTimeout(next, 0)
  }
  let podiumPicturePending: 'hero' | 'pieces' | null = null
  const nearPicture = new Promise<void>((r) => { nearPictured = r })
  let loaderFinished!: () => void
  const loaderDone = new Promise<void>((r) => { loaderFinished = r })
  let loaderDismissed = false
  const finishLoading = () => {
    if (loaderDismissed) return
    loaderDismissed = true
    loading.done()
    loaderFinished()
  }
  /** Yields one frame + 50 ms past `nearPicture` on static SF realms so `firstPicture` paints and `loading.done()` starts dissolving before Tier 2 chunks & warmup fetch. */
  const afterNearPaint = LOCAL ? nearPicture.then(() => new Promise<void>((r) => requestAnimationFrame(() => setTimeout(() => { nearPainted = true; r() }, 50)))) : nearPicture.then(() => { nearPainted = true })
  void (LOCAL && !stageWorkbench ? afterNearPaint : firstPicture).then(startSecondaryWarmup)
  /** Resolves after the loader's 950 ms dissolve clears (`loading.done()`), keeping heavy background fetches off the dissolve animation and off arrival map downloads (#840). */
  const afterDissolve = LOCAL ? loaderDone.then(() => new Promise<void>((r) => setTimeout(r, 1000))) : nearPicture
  let dissolved = !LOCAL
  void afterDissolve.then(() => { dissolved = true })
  const vehicleAcoustics = query.get('acoustics') !== '0'
  // Settings → Engine sound (#715): the shared engine beds, or each combustion car's own simulated engine.
  // `?engines=sim` starts on Simulated for this visit; a choice made in Settings is kept.
  const ENGINE_SOUNDS: readonly EngineSound[] = ['shared', 'sim']
  let engineSound: EngineSound = (() => {
    if (query.get('engines') === 'sim') return 'sim'
    try { return save.prefs.getItem('vw.engineSound') === 'sim' ? 'sim' : 'shared' } catch { return 'shared' }
  })()
  let soundVoice: Awaited<ReturnType<typeof soundFn>> | null = null
  const setEngineSound = (m: EngineSound) => {
    if (!ENGINE_SOUNDS.includes(m)) return
    engineSound = m
    try { save.prefs.setItem('vw.engineSound', m) } catch { /* this visit only */ }
    if (soundVoice?.ai) soundVoice.ai.simEngines = m === 'sim'
  }
  const soundEnabled = query.get('sound') !== '0'
  const soundQuery = new URLSearchParams(query)
  if (podiumHost) soundQuery.set('radio_providers', 'fm')
  let ears: ReturnType<typeof rawHearingFn> | null = null
  let pillars: PillarsLoop | null = null
  let pillarsResetHook: (() => void) | null = null
  let portalToggle: (() => void) | null = null
  let syncRadioTriggers: ((st: import('./sound/radio.ts').RadioState) => void) | null = null
  // Waymo-style radio & connected music picker (radio-ui.ts): loaded lazily on first open; works on landing, on foot, and driving.
  let radioPickerPromise: Promise<import('./radio-ui.ts').RadioPicker> | null = null
  let soundPromise: Promise<ReturnType<typeof rawHearingFn> | null> | null = null
  const startSound = (): Promise<ReturnType<typeof rawHearingFn> | null> => {
    if (!soundEnabled) return Promise.resolve(null)
    if (soundPromise) return soundPromise
    soundPromise = Promise.all([import('./sound/sound.ts'), import('./sound/world.ts')]).then(async ([{ sound }, { hearing: rawHearing }]) => {
      const voice = await sound({ vehicleAcoustics, simEngines: engineSound === 'sim' })
      soundVoice = voice
      silenceAudio = () => voice.silence?.()
      if (lost) voice.silence?.()
      const cabinSeal = () => {
        const aliveNow = playHooks?.alive
        const car = aliveNow?.riding
        if (!aliveNow?.inside || !car?.cabin?.enclosed) return 0
        const glass = aliveNow.damage(car)?.glassCrack
        return glass ? 1 - Math.max(...glass) : 1
      }
      const driveNearby: [number, number, number][] = []
      const driveSnap = { at: [0, 0, 0] as readonly [number, number, number], yaw: 0, kmh: 0, nearby: driveNearby, carId: 0, ambient: false }
      ears = rawHearing(voice, { acoustics: pillars?.acoustics ?? null, ground: core.ground_at, paving: core.paving_at, rain: () => march.rain, under: () => march.under, flames: () => flames, bodies: () => bodies, hour: () => hour ?? 12, making: () => (playHooks?.getWishes().busy ?? 0) > 0, kind: core.world_kind, riding: () => !!playHooks?.alive.riding, inside: () => !!playHooks?.alive.inside, cabinSeal, person: (id) => id !== 0 && id === playHooks?.me.id, driving: () => { const aliveNow = playHooks?.alive; const r = aliveNow?.riding; if (!aliveNow || !r || (r.controls ?? 'drive') !== 'drive') return null; const w = aliveNow.where(r); if (!w) return null; driveNearby.length = 0; for (let i = 0; i < aliveNow.things.length; i++) { const t = aliveNow.things[i]; if (t === r || !t.alive) continue; const tw = aliveNow.where(t); if (tw) driveNearby.push(tw.at) } driveSnap.at = w.at; driveSnap.yaw = Math.atan2(w.front[0], -w.front[2]); driveSnap.kmh = aliveNow.telemetry?.kmh ?? 0; driveSnap.carId = r.id; driveSnap.ambient = !!r.ambient; return driveSnap }, seam: () => ({ things: playHooks!.getMade(), hud: over, input: controls }), who: (id) => { const f = playHooks?.getFar(); if (f && id === f.me) return 'here'; const o = playHooks?.getOthers()?.where(id); if (o) return [o[0], o[1] + 12, o[2]]; const aliveNow = playHooks?.alive; const t = aliveNow?.things.find((t) => t.alive && t.ref === id), w = t && aliveNow?.where(t); return w ? w.at : null } }, { music: query.get('music') === '1', query: soundQuery, defaultStation: podiumHost ? 'baydrive' : undefined })
      ears.radio.onOpenPicker((tab) => openRadioPicker(tab))
      ears.radio.subscribe((st) => {
        first?.syncRadio(st)
        syncRadioTriggers?.(st)
      })
      first?.syncRadio(ears.radio.state)
      syncRadioTriggers?.(ears.radio.state)
      pwa.bindRadio(ears.radio)
      pillars?.onSoundReady(ears)
      return ears
    }).catch(() => { soundPromise = null; return null })
    return soundPromise
  }
  const openRadioPicker = (tab?: import('./sound/radio.ts').ProviderId) => {
    if (!soundEnabled) return
    const run = (h: ReturnType<typeof rawHearingFn> | null) => {
      if (!h) return
      const radio = h.radio
      void (radioPickerPromise ??= import('./radio-ui.ts').then(({ createRadioPicker }) => createRadioPicker({ radio, input: controls }), (e) => { radioPickerPromise = null; throw e })).then((p) => p.open(tab)).catch(() => {})
    }
    if (ears) run(ears)
    else void startSound().then(run)
  }
  // (The landing starts it when the radio is asked for, #708: its first view needs none of the city's sound.
  // In a static realm, wait until `afterDissolve` so the 40+ AI audio MP3 prefetches never compete with initial world tiles or the loader dissolve.)
  if (soundEnabled && !globalThis.VW_LANDING) void (LOCAL ? afterDissolve : firstPicture).then(() => setTimeout(() => { void startSound() }, 0))
  march.detail = Number(query.get('detail') ?? (bootFeatures.fastShade ? QUALITY_SPECS.min.marchDetail : BUDGET.marchDetail))
  march.maps = podiumActive ? false : query.get('maps') !== '0'

  // Where the Bay comes in tiles, the ones round the start and round where the page was told to stand come first.
  // When `arrive` already gives exact opening coordinates, keep `underfootPromise` + `surveyReady(inner)` overlapping
  // Frame 1 (and gate `seen.near` on them) so `firstFrame` and `farModel`'s `landing.pack` fetch start immediately.
  let mainSurveyReady = false
  const street = { x: startX / M, y: 0, z: startZ / M }
  if (STREAM && !podiumActive) {
    const there = query.get('at')?.split(',').map(Number)
    if (arrive && !there) {
      void Promise.all([underfootPromise, surveyReady(inner)]).then(
        () => { street.y = core.ground_at(startX, startZ) / M },
        () => {},
      ).finally(() => { mainSurveyReady = true })
      void afterDissolve.then(() => { if (!arrivalAsked) void nearMain(inner, startX, startZ) })
    } else {
      await Promise.all([underfootPromise, surveyReady(inner)])
      mainSurveyReady = true
      if (there?.length === 3) await nearMain(inner, Math.round(there[0] * M), Math.round(there[2] * M))
      else void afterDissolve.then(() => { void nearMain(inner, startX, startZ) })
    }
  } else {
    await surveyReady(inner)
    mainSurveyReady = true
  }
  loading.step('streets')
  // A place given by latitude and longitude may be a roof: the eye starts over what stands there, not inside it.
  const at = arrive ? earlyAt : stageWorkbench && !query.has('at') ? (podiumActive ? [5.8, Math.max(0, core.ground_at(0, 0) / M) + 2.1, 5.0] : [83.5, Math.max(-2, core.ground_at(760, 4074) / M) + 2.4, 412.9]) : numbers('at', [startX / M, Math.max(core.ground_at(startX, startZ), BAY_START ? core.feet_at(startX, startZ) : 0) / M + 12, startZ / M])
  const look = earlyLook
  /** The eye's angle from top to bottom, degrees. */
  let fov = earlyFov
  /** How far the picture is turned about the look, clockwise as the eye sees, radians: a photograph's camera has it (#423). */
  const roll = (Number(query.get('roll') ?? (directLL ? 0 : LOCAL?.roll) ?? 0) * Math.PI) / 180
  /** Dynamic driving camera offsets set each frame by living.ts (0 whenever not driving). */
  let driveFov = 0, driveRoll = 0, driveEnergy = 0, driveDrift = 0
  /** The strobe mask every lens and light source draws instead of the clock's (`engine.setLampPhases`, #584: a capture pins its strobes); null follows the clock. */
  let lampPhaseOverride: number | null = null
  // The loader's pictures are of the arrival as the realm frames it (sf/loading.mjs): which one this eye is, or none.
  // The arrival (#711) opens on the map, not the first view: the loader is told it has no picture of where the page opens.
  const arrivalWanted = !globalThis.VW_LANDING && query.get('arrival') !== '0' && query.get('first') !== '1' && query.get('intro') !== '1'
  const pictured = !!arrive && !['look', 'fov', 'roll'].some((k) => query.has(k)) && !arrivalWanted
  loading.view(pictured ? (upright ? 'upright' : 'wide') : null)
  const pose: { x: number; y: number; z: number; yaw: number; pitch: number; tilt?: [number, number, number, number] } = { x: at[0], y: at[1], z: at[2], yaw: (look[0] * Math.PI) / 180, pitch: (Math.max(-90, Math.min(90, look[1])) * Math.PI) / 180 }
  // Refresh frustum and worker queue with the refined opening pose (workers already launched right after `new World`).
  const openEye: readonly [number, number, number] = [pose.x * M * FINE, pose.y * M * FINE, pose.z * M * FINE]
  applyOpeningFrustum(openEye, pose.yaw, pose.pitch, fov)
  world.update(openEye)
  // The landing's view stands still (#708): its makers rest once the world is whole (world.ts `restsWhenWhole`).
  // While they rest its pool's buffer keeps only what it holds (world.ts `fit`), and the march binds the new one.
  world.restsWhenWhole = !!globalThis.VW_LANDING
  world.onPoolBuffer = () => march.rebind()
  if (mainSurveyReady) street.y = core.ground_at(startX, startZ) / M
  let speed = 12
  // A realm the page runs alone opens on its picture (#450, first.ts): its controls come when the visitor engages.
  // Not after a join the visitor chose (#526: the list's ticket, or the question answered yes in this load): they asked
  // to be in that world, and are. An address alone never skips it, nor does a join that failed.
  const chosen = !!joined && (!!ticket || askedYes)
  const scenarioAsked = query.get('scenario')?.trim() || ''
  // The K3's delivery (#711, features/garages.ts): `?delivery=1` starts it in the K3 down the street from the garage
  // until the intro (#712) hands it over; the settings' "Play the intro" asks for it. Every garage in the city is open
  // (#733) unless `?garages=0` (the landing has none).
  const deliveryAsked = query.get('delivery') === '1'
  // The intro's chase (#712, features/intro.ts): `?intro=1` plays it from the Bay Bridge, then hands over to the delivery.
  const introAsked = query.get('intro') === '1' && !deliveryAsked && !globalThis.VW_LANDING
  const garagesWanted = !globalThis.VW_LANDING && (deliveryAsked || introAsked || query.get('garages') !== '0')
  let garagesOpen: string[] = []
  let beforeDoorFn: typeof import('./garages.ts').beforeDoor | null = null
  const isBeforeGarageDoor = (xM: number, zM: number, reach?: number, width?: number) =>
    Boolean(garagesOpen.length && beforeDoorFn && beforeDoorFn(garagesOpen, xM, zM, reach, width))
  const first = LOCAL ? firstView(!chosen && !directLL && !scenarioAsked && !deliveryAsked && !introAsked && query.get('first') !== '0' && query.get('boards') !== 'edit', { ...(soundEnabled ? { onRadio: () => openRadioPicker() } : {}), deferKit: afterNearPaint }) : null
  // The line of numbers is for whoever measures: a realm the page runs alone shows it only when asked (`?debug=1`; first.ts hides it).
  if (LOCAL && query.get('debug') !== '1') document.documentElement.classList.add('plain')
  if (BAY_ON) void whereabouts(() => [Math.round(pose.x * M), Math.round(pose.z * M)], farModel.listing?.credit ? [farModel.listing.credit] : [], first ? (credits) => first.credits(credits) : undefined, afterDissolve)

  // ── Moving ──────────────────────────────────────────────────────────────
  // The page's own mode, under any a lane adds (input.ts): the keys and the look move the eye, a click uses the
  // tool picked. `own.keys` and `own.use` are filled in below, where the things they do are made.
  const handleRadioKey = (code: string, e?: KeyboardEvent): boolean => {
    if (!soundEnabled || e?.repeat || e?.metaKey || e?.ctrlKey || e?.altKey) return false
    if (code === 'KeyN') {
      if (e?.shiftKey) openRadioPicker()
      else void startSound().then((h) => h?.radio.cycle(1))
      return true
    }
    if (code === 'Period' && ears?.radio.state.active) { void ears.radio.nextTrack(); return true }
    if (code === 'Comma' && ears?.radio.state.active) { void ears.radio.prevTrack(); return true }
    return false
  }
  const own = { use: (): boolean | void => {}, keys: new Map<string, () => void>() }
  controls.push({ name: 'moving', use: () => own.use(), key: (code, e) => { if (handleRadioKey(code, e)) return true; const act = own.keys.get(code); act?.(); return !!act }, wheel: (deltaY) => { speed = Math.max(1, Math.min(400, speed * (deltaY < 0 ? 1.25 : 0.8))); return true } })
  // A realm's first view is a still picture (first.ts): until the visitor is in the realm a mode lies over the page's
  // own that takes every key and leaves the pointer free. Nothing done by chance moves the eye (radio keys still work).
  first?.during(() => controls.push({ name: 'landing', solid: true, still: true, key: (code, e) => handleRadioKey(code, e) }))
  // The way in (#450, explore.ts): where the world's boxes are made round in place of the eye (the roof a flight is on
  // its way to), and who places the eye after the page's own movers have.
  let ahead: readonly [number, number, number] | null = null
  let shot: { before?(): void; after(dt: number): void } | null = null
  // Its EXPLORE board asked twice, or the host's `explore`, which is meant: kept if it comes before the flow has
  // (it is fetched once the park is shown), or before this (it is heard from the script's first line). Where nothing leads in (a realm with no such board,
  // `?boards=0`, boards or a flow that could not be had) the first view ends as it used to, on a key or a click on
  // the picture: nobody is left before a still picture with no way past it.
  let way: import('./explore.ts').Explore | null = null, meant = false, askedAct = false, openly = false
  // On the landing (#708) the way in is the realm itself, in a tab of its own: the page's `data-play`, else voxelwright.world.
  const enter = (host: boolean) => { if (globalThis.VW_LANDING) { if (!host) globalThis.open(document.documentElement.dataset.play || 'https://voxelwright.world/', '_blank', 'noopener'); return } if (!first || first.engaged) return; if (way) { if (host) void way.go(); else way.act() } else if (openly) first.engage(); else if (host) meant = true; else askedAct = true }
  const noWayIn = () => {
    if (!first || first.engaged || openly) return
    openly = true
    if (meant) return first.engage()
    addEventListener('keydown', (e) => { if (!['Shift', 'Control', 'Alt', 'Meta', 'Tab'].includes(e.key)) first.engage() }, true)
    canvas.addEventListener('click', () => first.engage())
  }
  explores = () => enter(true)
  // voxelwright.world opens on the map, as if PLAY had been pressed (#708: the first view is zahynailo.dev's landing now):
  // its published page says so (`data-opens="map"`, deploy/assemble.mjs). `?first=1` keeps the first view there.
  // The arrival (#711, homecoming.ts; on unless `?arrival=0`): once the realm is ready the map opens over downtown and
  // comes down onto the player where they last were, their last car beside them, instead of the picker. Not for the
  // K3's delivery, the intro's chase, a scenario, a place given by the address or a world joined.
  const arrivalAsked = arrivalWanted && !!first && !first.engaged && !explored && !deliveryAsked && !introAsked && !scenarioAsked && !directLL && !joined
  // While `#loading` owns the cover for `arrivalAsked`, hold the veil with no premature 25 s auto-drop so a slow mobile
  // load never exposes the zahynailo.dev first-view landscape before the 3D arrival map is ready.
  const unveil = arrivalAsked ? veil(document, 0) : null
  dismissArrivalCover = () => { unveil?.() }
  if (!arrivalAsked && !globalThis.VW_LANDING && first && !first.engaged && document.documentElement.dataset.opens === 'map' && query.get('first') !== '1') enter(false)
  // A phone turned while its first view is up is framed for how it is held now (local.ts `upright`): turned upright
  // after it opened wide, the board that leads in would be off its picture. Asked once, the ask leans from the new
  // framing (explore.ts `reframed`); once the flight has begun the first view is over, and nothing is framed again
  // until the way back comes to it (explore.ts `back`), framed for how the phone is held then.
  // (The banner's round stays the one it was given as the page opened: boards.ts chooses it once.)
  const opened = { at: [pose.x, pose.y, pose.z], yaw: pose.yaw, pitch: pose.pitch, fov }, reframes = !!(first && arrive && LOCAL?.upright && !query.has('look') && !query.has('fov'))
  let tallNow = !!upright
  /** The first view's eye as the page opens it, framed for how the phone is held now. */
  const firstEye = () => {
    if (!reframes) return opened
    tallNow = innerHeight > innerWidth
    const tall: { yaw?: number; pitch?: number; fov?: number } = tallNow ? LOCAL!.upright! : {}
    return { at: opened.at, yaw: tall.yaw ?? LOCAL!.arrive!.yaw, pitch: tall.pitch ?? LOCAL!.arrive!.pitch, fov: tall.fov ?? LOCAL!.fov ?? opened.fov }
  }
  if (reframes) addEventListener('resize', () => {
    // (Only while the eye is where it arrived: flown to a board, it looks at that board, however the phone is held.)
    if (innerHeight > innerWidth === tallNow || first!.engaged || (way && way.state !== 'idle' && way.state !== 'armed') || Math.hypot(pose.x * M - arrive!.at[0], pose.y * M - arrive!.at[1], pose.z * M - arrive!.at[2]!) > 1) return
    const eye = firstEye()
    Object.assign(pose, { yaw: eye.yaw, pitch: eye.pitch })
    fov = eye.fov
    loading.view(pictured ? (tallNow ? 'upright' : 'wide') : null)
    way?.reframed()
  })
  if (explored) enter(true)
  // A click that is to do nothing more than its press has done (explore.ts: the press that cut a flight short), stopped
  // before the boards or the picture hear it: the click of the press that was down then, however long it is held (it
  // comes with the press's end, or a moment after it), and no other.
  let deaf = false, deafUntil = 0
  addEventListener('pointerdown', () => { deaf = false; deafUntil = 0 }, true)
  for (const type of ['pointerup', 'pointercancel']) addEventListener(type, () => { if (deaf) { deaf = false; deafUntil = performance.now() + 400 } }, true)
  addEventListener('click', (e) => { if (deaf || performance.now() < deafUntil) { deaf = false; deafUntil = 0; e.stopImmediatePropagation(); e.preventDefault() } }, true)

  /** What the Cleave does to the eye (#226): degrees added to the view, and its blows (pitch, yaw, roll). */
  let spellFov = 0, spellJolt: readonly [number, number, number] = [0, 0, 0]
  /** Shooter scope zoom magnification (1 = hipfire, 2.2 / 4.5 = AWP) and recoil viewkick (pitch, yaw rad). */
  let shooterZoomBlend = 1, recoilKickRad: [number, number] = [0, 0]
  /** Scales a 10 cm world-cell position to the octree's fine cells (`FINE = 1 << FINE_ASKED`, #397). */
  const eyeFine = (at: readonly [number, number, number]): readonly [number, number, number] =>
    FINE === 1 ? at : [at[0] * FINE, at[1] * FINE, at[2] * FINE]
  const view = (): View => {
    const pitch = pose.pitch + spellJolt[0] + recoilKickRad[0], yaw = pose.yaw + spellJolt[1] + recoilKickRad[1]
    const cp = Math.cos(pitch), forward = [Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp] as const
    const level = [Math.cos(yaw), 0, Math.sin(yaw)] as const
    const plumb = [level[1] * forward[2] - level[2] * forward[1], level[2] * forward[0] - level[0] * forward[2], level[0] * forward[1] - level[1] * forward[0]] as const
    const curRoll = roll + driveRoll + spellJolt[2]
    // A photographic lens (such as SF's 25.05° landing cut) can be narrower than the driving camera's 40° floor.
    const baseCurFov = (driveFov === 0 && fov > 0 && fov < 180 ? fov
      : Math.min(115, Math.max(40, (Number.isFinite(fov) ? fov : 70) + driveFov))) + spellFov
    const curFov = scopeZoomFovDeg(baseCurFov, shooterZoomBlend)
    // On a narrow podium keep the shot's horizontal coverage as the controls or orientation change.
    const tanHalf = Math.tan((curFov * Math.PI) / 360) * (podiumHost ? Math.max(1, 1.3 * laid.h / Math.max(1, laid.w)) : 1)
    const cr = Math.cos(curRoll), sr = Math.sin(curRoll)
    const right = curRoll ? ([level[0] * cr + plumb[0] * sr, level[1] * cr + plumb[1] * sr, level[2] * cr + plumb[2] * sr] as const) : level
    const up = curRoll ? ([plumb[0] * cr - level[0] * sr, plumb[1] * cr - level[1] * sr, plumb[2] * cr - level[2] * sr] as const) : plumb
    const eye: readonly [number, number, number] = [pose.x * M, pose.y * M, pose.z * M]
    // Someone whose down is not the world's (person.ts): the eye's whole frame is turned with them.
    if (pose.tilt) { const q = pose.tilt, t = (v: readonly number[]) => { const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]); return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)] as const }; return { eye, eyeFine: eyeFine(eye), forward: t(forward), right: t(right), up: t(up), tanHalf } }
    // Under the sea: under its top, where the ground by itself lies under it too (not in a pit dug on land).
    march.under = pose.y < 0 && core.ground_at(Math.round(pose.x * M), Math.round(pose.z * M)) < -1
    return { eye, eyeFine: eyeFine(eye), forward, right, up, tanHalf }
  }
  /** Base player aim direction (without visual camera viewkick) so 1:1 firearm recoil never double-counts (#863). */
  const baseAimForward = (): readonly [number, number, number] => {
    const pitch = pose.pitch + spellJolt[0], yaw = pose.yaw + spellJolt[1]
    const cp = Math.cos(pitch), forward = [Math.sin(yaw) * cp, Math.sin(pitch), -Math.cos(yaw) * cp] as const
    if (pose.tilt) {
      const q = pose.tilt
      const [x, y, z, w] = q
      const tx = 2 * (y * forward[2] - z * forward[1]), ty = 2 * (z * forward[0] - x * forward[2]), tz = 2 * (x * forward[1] - y * forward[0])
      return [forward[0] + w * tx + (y * tz - z * ty), forward[1] + w * ty + (z * tx - x * tz), forward[2] + w * tz + (x * ty - y * tx)] as const
    }
    return forward
  }
  /** Where a place in the world is on the screen (CSS pixels), or null behind the eye: for what the hud keeps beside a thing. */
  const project = (at: readonly [number, number, number]): [number, number] | null => {
    const v = view(), d = [at[0] - v.eye[0], at[1] - v.eye[1], at[2] - v.eye[2]], dot = (a: readonly number[]) => a[0] * d[0] + a[1] * d[1] + a[2] * d[2]
    const z = dot(v.forward)
    if (z <= 1) return null
    const w = laid.w, h = laid.h
    return [w / 2 + (dot(v.right) / z / v.tanHalf) * (h / 2), h / 2 - (dot(v.up) / z / v.tanHalf) * (h / 2)]
  }
  const walk = (dt: number) => {
    // Only while nothing solid is over this mode: typing, the keys are letters; mounted, they are the vehicle's.
    if (!controls.live('moving')) return
    const [right, up] = controls.turn(), held = controls.held, stick = controls.stick
    pose.yaw += right
    // Keep a registered overhead view vertical until the player tilts it.
    if (up) pose.pitch = Math.max(-1.5, Math.min(1.5, pose.pitch + up))
    const v = view(), fast = held('ShiftLeft') || held('ShiftRight') ? 5 : 1
    const ahead = (held('KeyW') ? 1 : 0) - (held('KeyS') ? 1 : 0) - stick[1] * 2, side = (held('KeyD') ? 1 : 0) - (held('KeyA') ? 1 : 0) + stick[0] * 2
    const rise = (held('Space') ? 1 : 0) - (held('KeyC') || held('ControlLeft') ? 1 : 0)
    // The higher the eye, the faster it goes: at 12 m/s the way up to space would take hours.
    const step = speed * fast * dt * Math.max(1, (pose.y - core.ground_at(Math.round(pose.x * M), Math.round(pose.z * M)) / M) / 400)
    pose.x += (v.forward[0] * ahead + v.right[0] * side) * step
    pose.y += (v.forward[1] * ahead + rise) * step
    pose.z += (v.forward[2] * ahead + v.right[2] * side) * step
  }

  // ── Drawing ─────────────────────────────────────────────────────────────
  // How many pixels are marched for each pixel shown, each way. Unless the address fixes it (`?scale=`, which pins the
  // governor) or the Settings pin it, pacing's dynamic resolution governor (res-governor.ts, #704) sets it each frame:
  // fewer pixels when a view is dear, so the frame rate holds, and all of them when it is cheap.
  const fixed = query.has('scale')
  let scale = bounded(query.get('scale'), phone ? 0.5 : 0.75, 0.25, 1.5)
  // A phone's GPU clock is not to be believed: the iPhone's read 0.01 to 10 ms for the same work from one second to the next.
  // Without it the governor steers on late intervals alone.
  const clocked = gpu.canTime && navigator.maxTouchPoints === 0
  /** The output-size passes the clock timed (TAA, froxel fog, dynamic shadows, clouds), ms: the part of the GPU's cost a scale does not change. */
  /** What the pace probe records of the frame's resolution (one object, rewritten: the recorder allocates nothing). */
  const drawnScale = { renderScale: 1, shed: 0 }
  const fixedGpuMs = () => (taaEnabled && taaPass ? taaMs : 0) + (lastFroxelFogActive ? froxelFogMs * (shedding('fogHalfRate') ? 0.5 : 1) : 0) + (lastDynShadowActive ? dynShadowsMs : 0) + (lastVolCloudsActive ? volCloudsMs : 0)
  const steer = (budget: number, gap: number, calm = false) => {
    const governor = pacing.governor, prevShed = governor.shed, was = scale
    const changed = governor.frame({ budgetMs: budget, intervalMs: gap, workCpuMs, calm })
    scale = governor.scale
    if (changed && (Math.abs(scale - was) >= 0.045 || governor.shed !== prevShed)) telemetry?.event('scale_changed', { scale: Math.round(scale * 100) / 100, auto: true, shed: governor.shed })
  }
  /** Whether a quality step is shed (res-governor.ts `QUALITY_STEPS`) by the governor or by the active graphics tier/features (`featuresShed`): the hooks below apply each. (`shedAll` in `engine.off` sheds them all, and a step's own name sheds that one, for costing them: scripts/frame-ledger.mjs.) */
  const shedding = (step: QualityStep) => pacing.governor.shed > QUALITY_STEPS.indexOf(step) || featuresShed(activeFeatures, activeTier, step) || off.has('shedAll') || off.has(step)
  let target: Offscreen | null = null
  const fit = () => {
    // (At most two device pixels a CSS pixel, #81: a phone's three draws 2.25 times the pixels for little to see.
    // On `min` / `igpu`, `activeMaxCanvasPixels` caps the backing store so the display compositor upscales for free, #811.)
    const dpr = Math.min(devicePixelRatio || 1, 2)
    const [w, h] = capCanvasSize(laid.w * dpr, laid.h * dpr, Math.min(BUDGET.maxCanvasPixels, activeMaxCanvasPixels))
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h }
    const size: [number, number] = [Math.max(1, Math.round(w * scale)), Math.max(1, Math.round(h * scale))]
    const capScale = Math.max(BUDGET.maxRenderScale, scale)
    const capW = Math.max(size[0], Math.round(w * capScale)), capH = Math.max(size[1], Math.round(h * capScale))
    if (!target) {
      // Pre-allocate the Linear HDR target at the tier's max render scale so dynamic resolution (`steer`) updates only the active viewport with zero GPU texture reallocations (#255).
      target = offscreen(gpu, [capW, capH], gpu.sceneFormat)
      target.resize(size)
    } else {
      if (size[0] > target.allocSize[0] || size[1] > target.allocSize[1]) target.resize([Math.max(size[0], target.allocSize[0]), Math.max(size[1], target.allocSize[1])])
      target.resize(size)
    }
    return target
  }
  // ── The hour ────────────────────────────────────────────────────────────
  // Unasked, the sun stands where it always has. `?hour=18.4` or the [ and ] keys set the time of day: the sun goes
  // from the east at six over the south to the sea in the west at eighteen, and the moon lights the night.
  let hour: number | null = null
  // Who stands in the world for the residents to go round (#371): said once the person's own body and the others are there.
  let inTheWay: () => readonly (readonly [number, number, number])[] = () => []
  // The town's residents (#218): by rule from place and from the clock every page of a world shares. `?people=0` leaves them out.
  // On solo pages this clock advances with sim time (`worldRate` / `rewind.clock`), so stopping, slowing or rewinding time freezes street life too (#379).
  const soloClockEpoch = Date.now() / 1000
  let soloSimTime = 0
  let rewindPrevClock: number | null = null
  const folkClock = { now: () => soloClockEpoch + soloSimTime }
  const shocks: Shock[] = []
  /** Where the cutter cut (street life closes the roads it broke, as a blast's). */
  const cuts: { at: [number, number, number]; radius: number }[] = []
  /** Residents a rule of the world has taken as its actors: the town's rule leaves them out (presence.ts). */
  const takenOff = new Set<number>()
  // A realm with street life (#450, street.ts) has its own people, on its own pavements: made below, once there are living things to get into.
  let streetLife: Street | null = null
  /** Sleeping street cars drawn as their hero mesh this frame (street-mesh.ts, #584). */
  let streetMeshCars: readonly StreetMeshCar[] = []
  let neighborhood: Neighborhood | null = null
  let social: SocialController | null = null
  /** The people seen in the last frame, by their seed (#166): who a vehicle or a blow can knock down. */
  const folkSeen = new Map<number, Person>()
  /** Whoever has gone limp is drawn as their ragdoll lies (ragdoll-live.ts), until they are up again. */
  interface LimpEntry { age: number; ko: boolean; token: number; at: [number, number, number] }
  const limp = new Map<number, LimpEntry>()
  const shotFolkSeeds = new Set<number>()
  let limpToken = 0
  /** How long a non-KO ragdoll may lie before it is retired if unable to get up (s, sim clock), and how far away a KO'd ragdoll must be before retiring (cells). */
  const LIMP_LONGEST = 25
  const KO_RETIRE_DIST = 600
  let phoneOs: PhoneOS | null = null
  let interiorSys: InteriorSystem | null = null
  let walkInSys: WalkInManager | null = null
  // The optional features (#661, features/index.ts): started where they used to be made, ticked at one point of the frame.
  // One frame object, rewritten in place each frame (feature-registry.ts `EngineFrame`); the profile is pacing's.
  const FEATURE_ORDER = ['pacing', 'delivery', 'intro', 'garages', 'police', 'carplay', 'tireRubber', 'racing', 'racingMix', 'raceTuner'] as const
  const BOOT_FEATURES = [pacingFeature, carplayFeature, tireRubberFeature, racingMixFeature] as const
  const engineFrame = emptyFrame()
  const features: FeatureRegistry<typeof BOOT_FEATURES> = new FeatureRegistry(BOOT_FEATURES, { frame: engineFrame, get perf() { return features.get('pacing') } }, FEATURE_ORDER)
  const tireRubber = features.get('tireRubber'), racingMix = features.get('racingMix')
  let delivery: DeliveryFeature | null = null
  let garagesFeat: GaragesFeature | null = null
  let policeFeat: PoliceFeature | null = null
  let playerSiren: { at: readonly [number, number, number]; intensity: number; yelp: boolean } | null = null
  let raceTuner: RaceTunerFeature | null = null
  let racing: RacingFeature | null = null
  // The frame rate and motion blur (#659, features/pacing.ts) on the tier the hardware (or `?tier=`, or the saved
  // choice) gives: it locks drawing at the Settings' Frame rate (`resolve` below sets it), runs the fixed sim step and
  // sets the blur, which the Motion blur strength scales.
  const pacing = features.start('pacing', {
    tier: budgetTier,
    scaleRange: scaleRangeFor(upscaleMode),
    blur: (strength, maxPx) => march.setMotionBlur(strength, maxPx),
    reducedMotion: () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches,
  })
  if (!userSetMotionBlur && !bootSpec.motionBlur) pacing.setMotionBlur(0, false)
  // `?scale=` pins the governor for the visit; otherwise the page opens at the governor's scale.
  if (fixed) pacing.governor.pin(scale); else scale = pacing.governor.scale
  /** The eye's ground velocity (cells a second) for streaming ahead of it (#651): bay `near`, the mover and street life read it. */
  const eyeTrack = trackEye()
  const drivingNow: DrivingFrame = { kmh: 0, slip: 0, drifting: false }
  /** Studio tools a feature offers before the Studio has booted (or when it never does): registered once it is up. */
  const studioWaiting: StudioExtension[] = []
  const registerStudio = (ext: StudioExtension) => {
    const studio = (globalThis as unknown as { engine?: { studio?: { registerExtension(e: StudioExtension): () => void } } }).engine?.studio
    if (studio) return studio.registerExtension(ext)
    studioWaiting.push(ext)
  }
  let cachedPlaces: PlacesPayload | null = null
  const EMPTY_PEOPLE: readonly Person[] = []
  const observeNpcFolk = (src: (v: View, s: number) => readonly Person[], outdoorOnly = false) => (v: View, s: number) => {
    if (outdoorOnly && interiorSys?.active) return EMPTY_PEOPLE
    const list = src(v, s)
    social?.observeLocal(list)
    for (let i = 0; i < list.length; i++) { const p = list[i]; folkSeen.set(p.seed, p) }
    if (!ragdollsRef || (!limp.size && !ragdollsRef.activeCount && !shotFolkSeeds.size)) return list
    const r = ragdollsRef
    return list.map((p) => {
      const ragdollPose = r.poseFor(p.seed)
      const shot = shotFolkSeeds.has(p.seed)
      if (!ragdollPose && !shot) return p
      return { ...p, ...(ragdollPose ? { ragdollPose } : {}), ...(shot || ragdollPose ? { filming: 0, says: undefined } : {}) }
    })
  }
  const lively = !!LOCAL?.street && query.get('street') !== '0'
  /** How much colour and how much contrast the last pass gives the picture (glow.ts): the day's, until an hour is set. */
  let grade: [number, number] = [0.9, 0.1]
  /** By the sun wherever it is (towards it, a unit direction): how much of the day it is, how low it is, and where the light comes from: by day the sun, never from under the ground; by night the moon, from a fixed place. */
  const sunlight = (at: readonly number[]) => {
    const ease = (lo: number, hi: number, v: number) => { const t = Math.max(0, Math.min(1, (v - lo) / (hi - lo))); return t * t * (3 - 2 * t) }
    const len = Math.hypot(at[0], at[1], at[2]) || 1
    const rawSun: [number, number, number] = [at[0] / len, at[1] / len, at[2] / len]
    const day = ease(-0.1, 0.1, rawSun[1]), low = 1 - ease(0.02, 0.5, rawSun[1])
    const sun: [number, number, number] = day === 0 ? [0.45, 0.7, -0.55] : [rawSun[0], Math.max(rawSun[1], 0.06), rawSun[2]]
    return { sun, rawSun, day, low }
  }
  /** How much of the sun's own light is left as it nears the horizon: the march holds its direction at y >= 0.06 (#407). */
  const directOf = (y: number) => { const t = Math.max(0, Math.min(1, y / 0.06)); return t * t * (3 - 2 * t) }
  /** Moon state for twilight and night: no disc or light while any day is left, fading in smoothly over rawSun.y -0.10..-0.18 (#407). */
  const moonFor = (day: number, rawSunY: number, moon: Moon = WHOLE_MOON): Moon => {
    const nightT = Math.max(0, Math.min(1, (-rawSunY - 0.1) / 0.08))
    const moonFade = day > 0 ? 0 : nightT * nightT * (3 - 2 * nightT)
    if (day > 0 || moonFade === 0) return { sun: moon.sun, disc: -1, light: 0, fade: 0 }
    return moonFade < 1 ? { sun: moon.sun, disc: moon.disc, light: moon.light * moonFade, fade: moonFade } : moon
  }
  /** Where the light comes from at an hour, how much of the day it is and how low the sun: null is the sun where it always stood. */
  const sunOf = (h: number | null) => {
    if (h === null) {
      const s: [number, number, number] = [0.52, 0.62, 0.59]
      const l = Math.hypot(s[0], s[1], s[2]) || 1
      return { sun: s, rawSun: [s[0] / l, s[1] / l, s[2] / l] as [number, number, number], day: 1, low: 0 }
    }
    // From the east at six over the south to the sea in the west at eighteen.
    const a = ((((h % 24) + 24) % 24 - 6) / 12) * Math.PI, east = [0.8, 0, 0.6], top = [-0.27, 0.9, 0.36]
    return sunlight(east.map((e, i) => Math.cos(a) * e + Math.sin(a) * top[i]))
  }
  /** What the portal draws each frame, once there is one (#264, portal.ts). */
  let portalDraw: ((encoder: GPUCommandEncoder, to: Offscreen, v: View, time: number, timing?: GPURenderPassTimestampWrites) => boolean) | null = null
  /** The passes the engine's plugins add to a frame (plugins.ts). */
  const pluginDraws = pluginPasses()
  /** Lights everything from `sun` (towards it): the march, its moon, and what is drawn beside it; the grade the hour's unless told. */
  let shown = { sun: [0.52, 0.62, 0.59] as readonly number[], rawSun: [0.5197, 0.6197, 0.5897] as readonly [number, number, number], day: 1, low: 0, direct: 1 }
  const lightBy = (sun: readonly [number, number, number], day: number, low: number, moon: Moon = WHOLE_MOON, own?: [number, number], rawSun?: readonly [number, number, number]) => {
    const rsLen = rawSun ? (Math.hypot(rawSun[0], rawSun[1], rawSun[2]) || 1) : (Math.hypot(sun[0], sun[1], sun[2]) || 1)
    const rs: [number, number, number] = rawSun ? [rawSun[0] / rsLen, rawSun[1] / rsLen, rawSun[2] / rsLen] : [sun[0] / rsLen, sun[1] / rsLen, sun[2] / rsLen]
    // One sun (#407): the march holds the sun's direction at y >= 0.06 for its shadow maps, so the sun's own light fades
    // to nothing as the sky's sun goes from 0.06 to the horizon (`direct`), while `day` (the sky, exposure, stars, lamps)
    // keeps its own pace through twilight. The moon lights along the same one direction, so it has none while any of
    // the day is left, and comes in once the day is gone (rawSun.y -0.10 to -0.18).
    const direct = directOf(rs[1])
    const effMoon = moonFor(day, rs[1], moon)
    shown = { sun, rawSun: rs, day, low, direct }
    march.light(sun, day, low, direct)
    march.moon = effMoon
    // Full day is 1, dusk and night 0. Keep night saturation natural (1.05) and contrast gentler (0.22 vs 0.35) so dark car paint stays readable without oversaturating red cars.
    const noon = day * (1 - low)
    grade = own ?? [1.05, 0.22]
    smokeRef?.light(sun, day)
    debrisRef?.light(sun, day, direct)
    waterRef?.light(sun, day)
    carWheelsRef?.light(sun, day, direct)
    grass?.light(sun, day)
    rubble?.light(sun, day)
  }
  const setHour = (h: number | null) => {
    const next = h === null ? null : ((h % 24) + 24) % 24
    if (next !== hour) resetTaa()
    hour = next
    const { sun, rawSun, day, low } = sunOf(hour)
    lightBy(sun, day, low, WHOLE_MOON, undefined, rawSun)
  }
  const setSunAngles = (azimuthDeg: number, elevationDeg: number) => {
    const az = (azimuthDeg * Math.PI) / 180
    const el = (Math.max(-35, Math.min(89, elevationDeg)) * Math.PI) / 180
    const ce = Math.cos(el)
    const lit = sunlight([ce * Math.sin(az), Math.sin(el), ce * Math.cos(az)])
    hour = null
    resetTaa()
    lightBy(lit.sun, lit.day, lit.low, WHOLE_MOON, undefined, lit.rawSun)
  }
  /**
   * Lights the page as a real sky is (#524, almanac.ts: San Francisco's now): the hour its clocks say, its sun where it
   * stands, and by night its moon where it stands and as much of it lit as is. A moon down leaves the night's own
   * light from its fixed place, dimmer, and no disc; a moon up but thin gives less light than a full one.
   *
   * `ease`: how far of the way from the light as it is now to that sky's (1: all of it). Called again each frame, the
   * light comes round to it instead of jumping (a mode chosen, the moon taking over from the sun at dusk). Says
   * whether it is there.
   */
  const setSky = (h: number, sky: Heavens, ease = 1) => {
    hour = ((h % 24) + 24) % 24
    const lit = sunlight(sky.sun), byMoon = lit.day === 0 && sky.moon[1] > 0.06
    const to = byMoon ? { sun: sky.moon, rawSun: lit.rawSun, day: 0, low: 1 } : lit, toward = to.sun.map((v) => v / Math.hypot(...to.sun))
    // A short way (a minute's move) at once, a long way eased.
    const apart = Math.hypot(...shown.sun.map((v, i) => v - toward[i])) + Math.abs(shown.day - to.day) + Math.abs(shown.low - to.low)
    const k = apart < 0.02 ? 1 : Math.max(0, Math.min(1, ease))
    const dir = shown.sun.map((v, i) => v + (toward[i] - v) * k), length = Math.hypot(dir[0], dir[1], dir[2]) || 1
    const sun: [number, number, number] = [dir[0] / length, dir[1] / length, dir[2] / length]
    const rDir: [number, number, number] = [shown.rawSun[0] + (to.rawSun[0] - shown.rawSun[0]) * k, shown.rawSun[1] + (to.rawSun[1] - shown.rawSun[1]) * k, shown.rawSun[2] + (to.rawSun[2] - shown.rawSun[2]) * k]
    const rLen = Math.hypot(rDir[0], rDir[1], rDir[2]) || 1
    const rawSun: [number, number, number] = [rDir[0] / rLen, rDir[1] / rLen, rDir[2] / rLen]
    const day = shown.day + (to.day - shown.day) * k, low = shown.low + (to.low - shown.low) * k
    const off = Math.hypot(sun[0] - toward[0], sun[1] - toward[1], sun[2] - toward[2])
    // The moon's disc is drawn where the light comes from: shown once the light is the moon's, not sliding there.
    if (k === 1 && apart > 0.05) resetTaa()
    lightBy(sun, day, low, byMoon && off < 0.01 ? { sun: sky.sun, disc: 1, light: 0.55 + 0.45 * sky.lit } : { sun: sky.sun, disc: -1, light: byMoon ? 0.55 + 0.45 * sky.lit : 0.55 }, undefined, rawSun)
    return off < 0.003 && Math.abs(day - to.day) < 0.002 && Math.abs(low - to.low) < 0.002
  }
  // A local realm's own air (#450): its haze, cloud and sky, and the sun and grade of the afternoon it is seen in, until an hour is set.
  /** The realm's own light (#450): the sun and grade of the afternoon it is seen in, the hour unset (the eggs give it back, eggs.ts). */
  const ownLight = () => {
    resetTaa()
    if (!LOCAL?.air?.sun) return setHour(null)
    hour = null
    lightBy(LOCAL.air.sun, 1, 0, WHOLE_MOON, LOCAL.air.grade ? [LOCAL.air.grade[0], LOCAL.air.grade[1]] : grade, LOCAL.air.sun)
  }
  // The landmarks as the night knows them (#450, heroes.rs `night`): where each stands, and its rule's numbers from the core.
  if (BAY_ON) void landmarksOf().then((list) => {
    march.beacons = list.flatMap((h) => {
      const night = Array.from({ length: 12 }, (_, i) => core.hero_night(h.sort, i)), box = Array.from({ length: 6 }, (_, i) => core.hero_reach(h.sort, i)), at = placeOf(h.at[0], h.at[1])
      return night.some(Number.isNaN) ? [] : [{ at: [at.x, h.foot * 10, at.z] as const, night, reach: Math.hypot(Math.max(-box[0], box[3]), Math.max(-box[2], box[5])) }]
    })
  })
  if (LOCAL?.air) {
    march.air = { haze: Number(query.get('haze') ?? LOCAL.air.haze ?? 1), clouds: Number(query.get('clouds') ?? LOCAL.air.clouds ?? 1), sky: LOCAL.air.sky }
    if (LOCAL.air.sun && !query.has('hour') && LOCAL.look?.hour === undefined) ownLight()
  }
  if (query.has('hour')) setHour(Number(query.get('hour')))
  else if (LOCAL?.look?.hour !== undefined) setHour(LOCAL.look.hour)
  else if (stageWorkbench) setHour(12.5)
  // `?rain=1` or the R key: rain.
  march.rain = Number(query.get('rain') ?? LOCAL?.look?.rain ?? 0)
  // A realm's own look (#264, realms.ts): its hour and rain are set as the keys would set them; its grade stands in
  // place of the hour's and its tint multiplies the finished picture (glow.ts), until the page is in another realm.
  const ownLook = { hour, rain: march.rain }
  const realmLook: { grade: [number, number] | null; tint: [number, number, number] } = { grade: null, tint: [1, 1, 1] }
  /**
   * An egg's mood (eggs.ts): a grade and a tint that come over the picture, not at once. The hour an egg goes to is
   * glided to in about a second, and its mood set in one frame was a night's green laid over a day's sky: a frame or
   * two washed pale green (#450). It comes over two seconds, the first half of one held back for the dark, and goes in half of one, before the day is back.
   */
  const mood: { of: { grade: [number, number] | null; tint: [number, number, number] } | null; on: boolean; t: number } = { of: null, on: false, t: 0 }
  const easeMood = (dt: number, own: readonly [number, number]) => {
    if (!mood.of) return
    mood.t = mood.on ? Math.min(1, mood.t + dt / 2) : Math.max(0, mood.t - dt / 0.5)
    const k = Math.max(0, Math.min(1, (mood.t - 0.25) / 0.75)), mix = k * k * (3 - 2 * k), of = mood.of
    realmLook.tint = [1 + (of.tint[0] - 1) * mix, 1 + (of.tint[1] - 1) * mix, 1 + (of.tint[2] - 1) * mix]
    realmLook.grade = of.grade && mix > 0 ? [own[0] + (of.grade[0] - own[0]) * mix, own[1] + (of.grade[1] - own[1]) * mix] : null
    if (!mood.on && mood.t === 0) mood.of = null
  }
  /** In a shared world, the hour the town's residents are out by: the realm's own, else eleven, as the world's process has it (world.mjs `hourNow`), whatever hour this page shows. Null where the world is the page's own. */
  let worldHour: (() => number) | null = null
  let flags = ((bootFeatures.shadows && query.get('shadows') !== '0') ? SHADOWS : 0) | ((query.has('mirrors') ? query.get('mirrors') !== '0' : bootFeatures.mirrors) ? MIRRORS : 0) | (query.get('heat') === '1' ? HEAT : 0) | (query.get('flat') === '1' ? FLAT : 0)
  let playedHud: import('./play-hud.ts').PlayHud | null = null
  let activeTier: QualityTier = bootTier
  let activeFeatures: QualityFeatures = bootFeatures
  const RATES = [30, 60, 0] as const
  // (graphics-setup.ts holds the choice; `steered` and `scale` are read by what it keeps, so it is made below.)
  let choice: ReturnType<typeof createGraphicsSetup>
  const WINDOW_EFFECTS: readonly WindowEffect[] = ['ambilight', 'equalizer', 'off']
  let windowEffect: WindowEffect = 'ambilight'
  const setWindowEffect = (mode: WindowEffect, keep = true) => {
    if (!WINDOW_EFFECTS.includes(mode)) return
    windowEffect = mode
    if (keep) try { save.prefs.setItem('village.windowEffect', mode) } catch { /* this visit only */ }
    ;(globalThis as unknown as { engine: { eggs?: { wakeAudio?(): void } } }).engine?.eggs?.wakeAudio?.()
  }
  const steered = () => !fixed && !pacing.governor.pinned
  // (`v: 4` stores unified quality tiers `min | med | high | ultra | custom`, `autoDetect`, and Custom toggles.)
  const keepResolution = () => { try { save.prefs.setItem('village.resolution', JSON.stringify({ ...choice.kept(), auto: steered(), scale })) } catch { /* this visit only */ } }
  const keepUpscaler = () => { try { save.prefs.setItem('village.upscaler', JSON.stringify({ mode: upscaleMode, sharpness: taaSharpness })) } catch { /* this visit only */ } }
  let settingsApplying = false
  let pendingSettingsApply = false
  let settingsApplyGen = 0
  let settingsNoticeClear: (() => void) | void = undefined
  const applyingListeners = new Set<(busy: boolean) => void>()
  const setSettingsApplying = (busy: boolean) => {
    if (settingsApplying === busy) return
    settingsApplying = busy
    if (!busy) {
      settingsNoticeClear?.()
      settingsNoticeClear = undefined
    } else if (!realmUiRef?.settingsOpen) {
      settingsNoticeClear?.()
      settingsNoticeClear = over.notice('Applying graphics settings, please wait…', 15_000)
    }
    for (const fn of applyingListeners) {
      try { fn(busy) } catch { /* ignore listener errors */ }
    }
  }
  const waitForPaint = () => new Promise<void>((resolve) => {
    let done = false
    const finish = () => { if (done) return; done = true; resolve() }
    const timer = setTimeout(finish, 80)
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => setTimeout(() => { clearTimeout(timer); finish() }, 0))
    }
  })
  const finishSettingsApply = async (gen: number, startedAt: number, extra: readonly (Promise<unknown> | null)[] = []) => {
    const deadline = startedAt + 15_000
    const withTimeout = <T>(p: Promise<T>): Promise<T | void> => {
      const left = Math.max(0, deadline - performance.now())
      if (!left) return Promise.resolve()
      return Promise.race([p, new Promise<void>((r) => setTimeout(r, left))])
    }
    const pending: Promise<unknown>[] = [
      march.whenWarm(),
      ...extra.filter((p): p is Promise<unknown> => p !== null),
    ]
    for (const p of [dynShadowsOpening, volCloudsGrowing, froxelFogOpening, giOpening, restirOpening, taaOpening, skyLutOpening, clusterOpening]) {
      if (p) pending.push(p)
    }
    if (pending.length) await withTimeout(Promise.allSettled(pending))
    if (gen !== settingsApplyGen) return
    // Let one rendered frame submit with the newly warmed pipelines and wait for the GPU queue to drain.
    await withTimeout(waitForPaint())
    if (gen !== settingsApplyGen) return
    if (typeof device.queue.onSubmittedWorkDone === 'function') {
      await withTimeout(device.queue.onSubmittedWorkDone().catch(() => {}))
    }
    if (gen !== settingsApplyGen) return
    const minWait = 220 - (performance.now() - startedAt)
    if (minWait > 0) await new Promise<void>((r) => setTimeout(r, minWait))
    if (gen !== settingsApplyGen) return
    setSettingsApplying(false)
  }
  const setUpscaleMode = (next: UpscaleMode, keep = true) => {
    if (keep) userSetUpscale = true
    if (!(UPSCALE_MODES as readonly string[]).includes(next)) return
    if (next !== 'off' && !taaPass && hasCompute) {
      upscaleMode = next
      pendingUpscaleMode = next
      taaEnabled = false
      const canWarmTaa = (LOCAL && !stageWorkbench ? nearPainted : firstDrawn) || eagerAll
      const canDeferTaa = (LOCAL && !stageWorkbench ? nearPainted : firstDrawn) && !bootingGraphics
      if (canWarmTaa) {
        if (canDeferTaa) {
          const gen = ++settingsApplyGen
          const startedAt = performance.now()
          pendingSettingsApply = true
          setSettingsApplying(true)
          void waitForPaint().then(async () => {
            if (gen !== settingsApplyGen) return
            pendingSettingsApply = false
            ensureTaa(next)
            await finishSettingsApply(gen, startedAt)
          })
        } else {
          ensureTaa(next)
        }
      }
      if (keep) keepUpscaler()
      return
    }
    const actual: UpscaleMode = next !== 'off' && !taaPass ? 'off' : next
    const prev = upscaleMode
    upscaleMode = actual
    pendingUpscaleMode = actual
    taaEnabled = actual !== 'off' && !!taaPass
    if (prev !== actual) {
      resetTaa()
      pacing.governor.setRange(scaleRangeFor(actual, activeTier, activeFeatures.fastShade))
      telemetry?.event('upscaler_changed', { from: prev, to: actual })
    }
    if (keep) keepUpscaler()
  }
  const setUpscaleSharpness = (v: number, keep = true) => {
    if (keep) userSetSharpness = true
    const clamped = Math.round(Math.max(0, Math.min(1, Number(v) || 0)) * 100) / 100
    taaSharpness = clamped
    if (keep) keepUpscaler()
  }
  const currentUpscalePreset = (): UpscalePreset | 'custom' => {
    if (steered()) return 'auto'
    for (const p of UPSCALE_PRESETS) {
      if (p.scale !== null && Math.abs(scale - p.scale) < 0.015) return p.id
    }
    return 'custom'
  }
  const setUpscalePreset = (id: UpscalePreset, keep = true) => {
    const spec = UPSCALE_PRESETS.find((p) => p.id === id)
    if (!spec) return
    if (spec.auto) resolve({ auto: true }, keep)
    else if (spec.scale !== null) resolve({ auto: false, scale: spec.scale }, keep)
  }
  let bootingGraphics = false
  let pendingBootTier: { tier: QualityTier; features: QualityFeatures } | null = null
  const applyTier = (tier: QualityTier, features: QualityFeatures, keep = true) => {
    if (bootingGraphics) {
      activeTier = tier
      activeFeatures = features
      pendingBootTier = { tier, features }
      return
    }
    const prev = activeTier
    activeTier = tier
    activeFeatures = features
    const spec = QUALITY_SPECS[tier]
    const painted = LOCAL && !stageWorkbench ? nearPainted : firstDrawn
    const canWarmNow = painted || eagerAll
    activeMaxCanvasPixels = Math.min(BUDGET.maxCanvasPixels, features.fastShade ? QUALITY_SPECS.min.maxCanvasPixels : Infinity)
    const wantShadows = features.shadows && query.get('shadows') !== '0'
    const wantMirrors = features.mirrors && query.get('mirrors') !== '0'
    flags = (flags & ~(SHADOWS | MIRRORS)) | (wantShadows ? SHADOWS : 0) | (wantMirrors ? MIRRORS : 0)
    const wantVol = features.volumetrics && !features.fastShade
    const wantGi = features.gi && !features.fastShade
    dynShadowsEnabled = dynShadowsParam !== null ? dynShadowsParam !== '0' : (features.shadows && !features.fastShade && spec.dynShadows)
    volCloudsEnabled = hasCompute && (volCloudsParam !== null ? volCloudsParam !== '0' : (wantVol && spec.volClouds))
    froxelFogEnabled = hasCompute && (froxelFogParam !== null ? froxelFogParam !== '0' : (wantVol && spec.froxelFog))
    if (!sharpPinned && !userSetSharpness) taaSharpness = spec.taaSharp && !features.fastShade ? 0.34 : 0
    pacing.governor.setRange(scaleRangeFor(upscaleMode, tier, features.fastShade))
    if (prev !== tier) telemetry?.event('graphics_changed', { from: prev, to: tier })
    if (keep) try { save.prefs.setItem('village.graphics', tier) } catch { /* this visit only */ }

    const nextFastShade = fastShadeParam === null ? features.fastShade : march.fastShade
    const nextAutotile = autotileParam === null ? !features.fastShade : march.autotile
    const nextGtao = gtaoParam === null ? wantVol : march.gtao
    const nextSparseVis = wantGi && !phone
    const nextSplitRefl = splitReflParam !== '0' ? (wantGi && features.mirrors && !phone) : march.splitRefl
    const nextGi = (giOverride ?? wantGi) && hasCompute && giParam !== '0'
    const nextRestir = (restirOverride ?? (wantGi && budgetTier !== 'xr')) && hasCompute && restirParam !== '0'
    const needsGpuWork = painted && (
      nextFastShade !== march.fastShade
      || nextAutotile !== march.autotile
      || nextGtao !== march.gtao
      || nextSparseVis !== march.sparseVis
      || nextSplitRefl !== march.splitRefl
      || (dynShadowsEnabled && (!dynShadows || dynShadowsSize !== spec.dynShadowSize))
      || (volCloudsEnabled && !volClouds)
      || (froxelFogEnabled && !phone && !globalThis.VW_LANDING && (!froxelFog || froxelFog.dims[0] !== spec.froxelDims[0] || froxelFog.dims[1] !== spec.froxelDims[1] || froxelFog.dims[2] !== spec.froxelDims[2]))
      || (nextGi && !giPass)
      || (nextRestir && !restirPass)
      || (!isEnvProbeSize(probeSizeAsked) && march.envProbeStats?.size !== probeSizeFor(tier))
    )

    const applyGpu = (): Promise<unknown> | null => {
      if (!query.has('detail')) march.detail = features.fastShade ? QUALITY_SPECS.min.marchDetail : 1
      if (fastShadeParam === null) march.fastShade = features.fastShade
      if (autotileParam === null) march.autotile = !features.fastShade
      if (gtaoParam === null) march.gtao = wantVol
      march.taaMeta = spec.taaMeta && !features.fastShade
      march.sparseVis = wantGi && !phone
      if (splitReflParam !== '0') march.splitRefl = wantGi && features.mirrors && !phone
      if (dynShadowsEnabled && canWarmNow) ensureDynShadows(spec.dynShadowSize)
      if (volCloudsEnabled && !volClouds && canWarmNow) ensureVolClouds()
      if (froxelFogEnabled && !phone && !globalThis.VW_LANDING && canWarmNow) ensureFroxelFog(spec.froxelDims)
      if (nextGi && !giPass && canWarmNow) ensureGiPass()
      if (nextRestir && !restirPass && canWarmNow) ensureRestirPass()
      return !isEnvProbeSize(probeSizeAsked) ? march.setEnvProbeSize(probeSizeFor(tier)) : null
    }

    if (needsGpuWork) {
      // Show the notice and yield one paint before mutating shader/pass state so the browser renders it
      // immediately even if driver shader compilation stalls the thread.
      const gen = ++settingsApplyGen
      const startedAt = performance.now()
      pendingSettingsApply = true
      setSettingsApplying(true)
      void waitForPaint().then(async () => {
        if (gen !== settingsApplyGen) return
        pendingSettingsApply = false
        const envResize = applyGpu()
        await finishSettingsApply(gen, startedAt, [envResize])
      })
    } else {
      void applyGpu()
    }
  }
  choice = createGraphicsSetup({
    pacing,
    detect: () => autoTier,
    applyTier: (tier, features, keep) => applyTier(tier, features, keep),
    changed: (setup, meta) => telemetry?.event('graphics_preset', { setup, ...(meta?.autoDetect !== undefined ? { autoDetect: meta.autoDetect } : {}) }),
  }, () => keepResolution(), bootTier)
  /** Graphics preset and Screen controls: `setup` picks the tier/custom, `autoDetect` re-runs hardware detection, `features` updates Custom graphics toggles, `limit` sets FPS limit, `auto`/`scale` control dynamic/manual resolution. */
  const resolve = (to: { scale?: number; auto?: boolean; target?: number; setup?: GraphicsSetup; autoDetect?: boolean; features?: Partial<QualityFeatures>; limit?: FpsLimit }, keep = true) => {
    const prevScale = scale, prevAuto = steered(), prevRate = pacing.rate
    if (to.autoDetect) choice.autoDetect(keep)
    if (to.setup !== undefined && parseSetup(to.setup)) choice.choose(to.setup, keep)
    if (to.features !== undefined) choice.setFeatures(to.features, keep)
    if (to.target !== undefined && (RATES as readonly number[]).includes(to.target)) choice.setEngineerRate(to.target as 0 | 30 | 60)
    if (to.limit !== undefined) choice.setLimit(to.limit, keep)
    if (!fixed) {
      if (to.auto === true) { pacing.governor.unpin(); scale = pacing.governor.scale }
      else if (to.auto === false || to.scale !== undefined) { scale = Math.round(Math.max(0.3, Math.min(1, to.scale ?? scale)) * 100) / 100; pacing.governor.pin(scale) }
    }
    if (scale !== prevScale || steered() !== prevAuto || pacing.rate !== prevRate) {
      telemetry?.event('scale_changed', { scale: Math.round(scale * 100) / 100, auto: steered(), target: pacing.rate, manual: true })
    }
    if (keep) keepResolution()
  }
  // (Taken up again only where the Sky panel is, which can change it: the realm's page, below.)
  const keptGraphics = () => {
    try {
      const keptFx = save.prefs.getItem('village.windowEffect')
      if (keptFx && (WINDOW_EFFECTS as readonly string[]).includes(keptFx)) setWindowEffect(keptFx as WindowEffect, false)
      const prefs = savedResPrefs
      if (savedUpPrefs && typeof savedUpPrefs === 'object') {
        if (!upscalePinned && typeof savedUpPrefs.mode === 'string' && (UPSCALE_MODES as readonly string[]).includes(savedUpPrefs.mode)) {
          setUpscaleMode(savedUpPrefs.mode as UpscaleMode, false)
        }
        if (!sharpPinned && typeof savedUpPrefs.sharpness === 'number' && Number.isFinite(savedUpPrefs.sharpness)) {
          setUpscaleSharpness(savedUpPrefs.sharpness, false)
        }
      }
      if (prefs && (prefs.auto !== undefined || prefs.scale !== undefined)) {
        const next: { scale?: number; auto?: boolean } = {}
        if (prefs.auto !== undefined) next.auto = prefs.auto
        if (prefs.scale !== undefined) next.scale = prefs.scale
        resolve(next, false)
      }
      const migratedPrefs = prefs?.setup === 'custom' && !prefs.features && savedLegacyGfx
        ? { ...prefs, features: legacyFeaturesOf(savedLegacyGfx) }
        : prefs
      choice.load(migratedPrefs)
    } catch { /* storage may be unavailable */ }
  }
  // Apply the landing defaults and saved choices before the first frame is queued, coalescing `keptGraphics()`
  // and `choice.address(query)` so `?quality=high` never bounces `high -> min -> high` on boot.
  bootingGraphics = true
  if (podiumHost) setUpscalePreset('quality', false)
  if (LOCAL || podiumHost) keptGraphics()
  // (`?quality=min|med|high|ultra` overrides for this visit; `?mode=quality|performance` and `?fps=max` remain for benchmarks.)
  choice.address(query)
  bootingGraphics = false
  if (pendingBootTier) {
    const { tier, features } = pendingBootTier
    pendingBootTier = null
    applyTier(tier, features, false)
  }
  const currentDisplayHints = () => ({
    cssWidth: laid.w || innerWidth || 1280,
    cssHeight: laid.h || innerHeight || 720,
    dpr: Math.min(devicePixelRatio || 1, 2),
    refreshHz: pacing.refreshKnown ? pacing.refreshHz : 60,
    xr: budgetTier === 'xr',
    budgetMaxCanvasPixels: BUDGET.maxCanvasPixels,
    budgetMaxRenderScale: BUDGET.maxRenderScale,
  })
  const autoDetectCtrl: AutoDetectController = createAutoDetectController({
    gpu,
    adapterHints,
    memoryTier: bootAuto.memoryTier,
    fingerprint: bootAuto.fingerprint,
    initialRates: bootAuto.rates,
    initialDisplay: bootDisplay,
    storage: save.prefs,
    probe: probeGpuCapacity,
    getDisplay: currentDisplayHints,
    isAutoDetected: () => choice.autoDetected && choice.setup !== 'custom' && !hasExplicitTier && !hasSavedTier && !fixed && !query.has('quality'),
    isHidden: () => document.hidden,
    isLost: () => lost,
    setPaused: (p) => { paused = p },
    applyAutoTier: (tier, reason) => {
      autoTier = tier
      if (reason !== 'manual-probe') {
        const spec = QUALITY_SPECS[tier]
        if (!userSetUpscale && !upscalePinned) setUpscaleMode(hasCompute ? spec.upscale : 'off', false)
        if (!userSetSharpness && !sharpPinned) taaSharpness = spec.taaSharp && !spec.fastShade ? 0.30 : 0
        if (!userSetMotionBlur) pacing.setMotionBlur(spec.motionBlur ? 1 : 0, false)
      }
      if (!choice.autoDetected || choice.setup === 'custom') return
      choice.autoDetect(reason === 'manual-probe')
    },
    notify: (msg) => over.notice(msg, 4500),
    telemetry: (event, data) => telemetry?.event(event, data),
  })
  onCanvasResize = () => { autoDetectCtrl.onViewportChanged(currentDisplayHints()) }
  type AutoDetectApi = (() => QualityTier) & {
    run(): Promise<QualityTier>
    readonly testing: boolean
    readonly tier: QualityTier
    readonly rates: GpuRates
    readonly memoryTier: MemoryTier
    readonly probed: boolean
  }
  const autoDetectApi = (() => choice.autoDetect()) as AutoDetectApi
  autoDetectApi.run = () => {
    if (!choice.autoDetected) choice.autoDetect(true)
    return autoDetectCtrl.runManualAutoDetect()
  }
  Object.defineProperties(autoDetectApi, {
    testing: { enumerable: true, get: () => autoDetectCtrl.testing },
    tier: { enumerable: true, get: () => autoTier },
    rates: { enumerable: true, get: () => autoDetectCtrl.rates },
    memoryTier: { enumerable: true, get: () => bootAuto.memoryTier },
    probed: { enumerable: true, get: () => bootAuto.probed },
  })
  const graphics = {
    presets: QUALITY_TIERS,
    get: () => activeTier,
    set: (p: string) => {
      if (p === 'custom') { choice.choose('custom'); return }
      const q = legacyPresetOf(p)
      if (q) choice.choose(q)
    },
    get applying() { return settingsApplying },
    onApplying: (fn: (applying: boolean) => void) => { applyingListeners.add(fn); return () => { applyingListeners.delete(fn) } },
    autoDetect: autoDetectApi,
    resolution: {
      get: () => ({
        scale,
        auto: steered(),
        setup: choice.setup,
        autoDetected: choice.autoDetected,
        detected: autoTier,
        base: choice.base,
        features: choice.features,
        limit: choice.limit,
        target: pacing.rate,
        fixed,
        lockedFps: pacing.lockedFps,
        refreshHz: pacing.refreshHz,
      }),
      set: resolve,
    },
    motionBlur: { get: () => pacing.motionBlur, set: (strength: number) => { userSetMotionBlur = true; pacing.setMotionBlur(strength) } },
    upscaler: {
      modes: UPSCALE_MODES,
      presets: UPSCALE_PRESETS,
      get: () => ({ mode: upscaleMode, preset: currentUpscalePreset(), sharpness: taaSharpness, available: !!taaPass || (hasCompute && !taaFailed) }),
      setMode: (m: UpscaleMode) => { userSetUpscale = true; setUpscaleMode(m) },
      setPreset: (p: UpscalePreset) => { setUpscalePreset(p) },
      setSharpness: (s: number) => { userSetSharpness = true; setUpscaleSharpness(s) },
    },
  }
  own.keys.set('KeyH', () => { flags ^= HEAT })
  own.keys.set('KeyR', () => { march.rain = march.rain > 0 ? 0 : 1 })
  own.keys.set('BracketRight', () => setHour((hour ?? 14) + 0.5))
  own.keys.set('BracketLeft', () => setHour((hour ?? 14) - 0.5))
  own.keys.set('KeyL', () => { flags ^= SHADOWS })
  own.keys.set('KeyK', () => { march.maps = !march.maps })

  // The GPU's own time for the march, where the device can say: the page's own march, and the march of the world
  // seen through an open window (#367). The picture's size is steered by their sum: by the page's own alone, a window
  // open cost a second march the steer knew nothing of, and the page ran at 30 frames a second beside it.
  // With the frame-pace probe on (`?pace=1`, #704) the clock is also the probe's: a fifth phase (pace-probe.ts
  // `PACE_CLOCK_PHASE`), taken on every other frame it times, whose pairs time the probe's GPU buckets. The probe
  // stamps nothing itself (its own query sets lost the device on Metal). Off, the clock is as it was.
  paceProbe.start({ on: query.get('pace') === '1', frames: Number(query.get('pace-frames')) || undefined, targetMs: () => pacing.interval, refreshMs: () => pacing.refreshMs, clocked: gpu.canTime })
  streamProbe.start({ on: query.get('stream') === '1', frames: Number(query.get('pace-frames')) || undefined })
  const clock = gpu.canTime ? {
    set: device.createQuerySet({ type: 'timestamp', count: 18 }),
    resolved: device.createBuffer({ label: 'frame-clock-resolved', size: 144, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }),
    read: device.createBuffer({ label: 'frame-clock-read', size: 144, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }),
    busy: false,
    phase: 0,
    /** Whether the next frame timed is the pace phase's (only with the probe on). */
    paceTurn: false,
  } : null
  // ── The sun's maps and the frame (#73) ──
  // A tile of the sun's maps is 4,096 rays through everything up-sun of them (sun.ts). Eight were drawn in any frame
  // that had eight to draw, and whenever the eye moves there are. What a tile takes of the GPU depends on the place and
  // the hour: 0.4 ms in San Francisco at midday, 3.5 ms there with the sun low, 2.5 to 3 ms in the town, whose far
  // boxes hold land. In the town, on a GPU other work was drawing on, eight a frame made one frame in twelve late at any
  // speed from 60 km/h, and none with the tiles held back, in the same session (test/drive-smooth.mjs `--curve
  // --sun-most 8,own`); in San Francisco at midday neither way was a frame more late. So while the eye moves the tiles
  // have a share of the frame's time on the GPU, a twelfth of it, counted in what a tile was last measured to take there.
  // What a frame does not use is kept, up to one tile's worth: a tile dearer than the share is drawn every few frames.
  // The picture is right meanwhile: a place whose tile is not drawn is answered from the next coarser box's map.
  // An eye that stands has eight a frame as before: nothing passes for a late frame to be seen in, and the first
  // picture's shadows are traced ray by ray until its tiles are drawn.
  /** Estimated GPU frames still awaiting completion, used to shed optional shadow-tile refreshes before queue depth builds latency. Uses `clock.busy` directly (zero IPC) when timestamps exist, or a single non-overlapping `onSubmittedWorkDone` fence otherwise. */
  let gpuInFlight = 0
  let gpuFenceArmed = false
  let gpuSubmitSeq = 0
  const sunRoom = { tileMs: 1, share: 0, owed: 0, most: 0, drew: 0, moving: false, /** `?suntiles=n`: so many tiles a frame whatever they cost (8: as it was before #73), for measuring what the share is worth. */ fixed: query.has('suntiles') ? bounded(query.get('suntiles'), 8, 0, 64, true) : null as number | null }
  const SUN_SHARE = 1 / 12
  /** How many tiles this frame has room for: `budget` is the frame's time (ms), `moving` whether the eye moved. */
  const sunMost = (budget: number, moving: boolean): number => {
    if (sunRoom.fixed !== null) return sunRoom.fixed
    if (off.has('sun')) return 0
    if (!moving) { sunRoom.owed = 0; return gpuInFlight >= 3 ? Math.min(2, SUN_TILES_A_FRAME) : SUN_TILES_A_FRAME }
    // When 2+ submitted frames are already queued on the GPU, pause optional sun-tile ray work so queue latency drains.
    if (gpuInFlight >= 2) return 0
    // Quality step `sunTilesHalfShare` (res-governor.ts): half the share while the governor sheds it.
    const share = sunRoom.share = SUN_SHARE * budget * (shedding('sunTilesHalfShare') ? 0.5 : 1)
    sunRoom.owed = Math.min(sunRoom.owed + share, Math.max(share, sunRoom.tileMs))
    return Math.min(SUN_TILES_A_FRAME, Math.floor(sunRoom.owed / sunRoom.tileMs))
  }
  let eyeWas: readonly [number, number, number] | null = null
  let gpuMs = 0, marchMs = 0, windowMs = 0, frames = 0, started = performance.now()
  const frameClock = createFrameClock(started)
  let frameMs = frameClock.frameMs, screenMs = frameClock.screenMs, fastestMs = frameClock.fastestMs

  // The first view left alone (nobody has pressed, moved the pointer or a key for two seconds, the eye where it arrived,
  // the fog gone) is drawn 30 times a second, not at the screen's rate: steered to six tenths of every frame, the
  // landing kept the GPU two thirds busy (9.8 ms a frame at 69 fps) for a picture that only drifts. `?rest=0` keeps the
  // screen's rate, for checks that time frames there.
  const REST_MS = 1000 / 30
  let rests = query.get('rest') !== '0', stirred = 0, resting = false
  for (const type of ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchstart']) addEventListener(type, () => { stirred = performance.now() }, { capture: true, passive: true })
  /** Whether the eye is where the first view arrives. */
  const atArrival = () => !arrive || Math.hypot(pose.x * M - arrive.at[0], pose.y * M - arrive.at[1], pose.z * M - arrive.at[2]!) <= 1
  /** Whether the first view is up and still: as is the eggs' `still` below, and its picture is in. */
  const firstStill = () => !!first && !first.engaged && (!way || way.state === 'idle' || way.state === 'armed') && atArrival()
  // The first view as it was left needs only its own picture (#523): the far model keeps to the landing's cut of the
  // view, which from that eye draws the skyline every band does (a hundredth of the faces), and street life sleeps,
  // none of it in sight from there. Far model unlocks when the map opens; street life ticks once diving/in-world.
  let landing = true
  const leaveLanding = () => {
    if (!landing || !seen.near || (first && !first.engaged && (!way || way.state === 'idle' || way.state === 'picking') && !!arrive && atArrival())) return
    landing = false
    farModel.left()
    if (streetLife && !podiumActive) streetLife.enabled = true
    if (neighborhood && !podiumActive) neighborhood.enabled = true
  }
  // An eye that turned, or a window screen that is up (an egg playing, eggs.ts), stirs it as a hand does.
  let lookYaw = NaN, lookPitch = NaN, lookFov = NaN
  const restful = (now: number) => {
    if (pose.yaw !== lookYaw || pose.pitch !== lookPitch || fov !== lookFov || march.screen.up > 0) {
      lookYaw = pose.yaw; lookPitch = pose.pitch; lookFov = fov; stirred = now
    }
    return rests && seen.near > 0 && now - seen.near > 4000 && now - stirred > 2000 && firstStill()
  }
  // Reusable per-frame scratch containers to keep `frame()` allocation-free.
  const frustumScratch: { eye: readonly [number, number, number]; forward: readonly [number, number, number]; right: readonly [number, number, number]; tanHalfX: number } = { eye: [0, 0, 0], forward: [0, 0, -1], right: [1, 0, 0], tanHalfX: 1 }
  const ndcJitterScratch: [number, number] = [0, 0]
  const overlayTemporalScratch: { ndcJitter: readonly [number, number]; prevView: View | null; prevAspect: number; writeVelocity: boolean } = { ndcJitter: ndcJitterScratch, prevView: null, prevAspect: 1, writeVelocity: false }
  const groundAtFloor = (x: number, z: number) => core.ground_at(Math.floor(x), Math.floor(z))
  const clockWordsScratch = new BigUint64Array(18)
  const heroGlassSkinSet = new Set<object>()
  const heroGlassSides = [1, 2] as const
  const heroPiecesScratch: Piece[] = []
  const heroPosedScratch: HeroPosed[] = []
  const EMPTY_FLAMES = new Float32Array(0)
  const livingIdsScratch = new Set<number>()

  const watchers = new Set<(gap: number) => void>()
  let mapSys: MapSystem | null = null
  const carplay = features.get('carplay')
  let feedback: FeedbackUi | null = null
  let realmUiRef: { root: HTMLElement; readonly kit: { adopt(root?: Element): void; refresh?(el: Element): void } | null; fold(on: boolean): void; readonly settingsOpen: boolean; syncShooterPrefs?(prefs: { readonly combatHitmarkers: boolean }): void } | null = null
  let paused = false, saying = '', wasMenuPaused = false
  const MENU_MODES = new Set(['settings', 'race-menu', 'lobbies', 'feedback', 'connect', 'radio-picker'])
  const isMenuPaused = () => !joined && (!first || first.engaged) && (Boolean(realmUiRef?.settingsOpen) || MENU_MODES.has(controls.top))
  /** Parts of a frame left out, by name, for finding what a slow frame is spent on: pieces, crumbs, puffs, flames, spoil. */
  const off = new Set<string>()
  // (The march's own parts, `shade` and `refl`, are left out by the same names: scripts/frame-ledger.mjs, #704.)
  march.ablate = off
  const OVERLAY_STAGES = ['under', 'tracks', 'wheels', 'pieces', 'signs', 'people', 'crumbs'] as const
  /** Last frame's merged TBDR overlay render pass stats (#165): `passes` (0 or 1), `merged` sub-passes recorded into it, and active stage names. */
  const overlayPasses = {
    passes: 0,
    merged: 0,
    mask: 0,
    get stages() {
      const out: string[] = []
      for (let i = 0; i < OVERLAY_STAGES.length; i++) if (this.mask & (1 << i)) out.push(OVERLAY_STAGES[i])
      return out
    },
  }
  /** How fast the world goes (#264): 1 as it does. What this page moves and its dust and smoke go by it; in a shared world the world's process says it. */
  const tempo = { rate: 1 }
  /** What a frame costs this thread, smoothed, in ms; split into real JS/encode work vs swapchain/submit wait (#155). `heard` is the mover's answers, summed. */
  let cpuMs = 0, workCpuMs = 0, presentWaitMs = 0, mark = 0
  const spent: Record<string, number> = { heard: 0 }
  /** The same parts for the frame now being drawn, or the last one drawn, each as it was and not smoothed: one long frame shows here and hardly at all in `spent` (#367). */
  const laps: Record<string, number> = {}
  const lap = (name: string) => { const t = performance.now(); laps[name] = t - mark; spent[name] = (spent[name] ?? 0) * 0.95 + (t - mark) * 0.05; mark = t }
  // How far one is in a room (#163), for the daylight a room is lit by (march.ts shade): something over one's head within
  // 8 m, something standing within 8 m on three of its four sides, and a metre each way either a wall or more cover.
  // Leaves and water are not counted. The last test is what keeps an awning out: under one on the pavement the
  // metre towards the street is open (swept over the start street at 1.5 to 2.5 m: none of the open air counted).
  // Eased over a quarter of a second or so, as eyes take to a room; 0 or 1 once settled.
  let roomed = 0
  let roomX = NaN, roomY = NaN, roomZ = NaN, roomAt = -1e9, roomCached = false
  const stands = (x: number, y: number, z: number) => { const k = core.world_kind(x, y, z) & 15; return k !== 0 && k !== 5 && k !== 13 }
  const covered = (x: number, y: number, z: number) => { for (let k = 1; k <= 80; k++) if (stands(x, y + k, z)) return true; return false }
  const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]]
  const inRoom = (): boolean => {
    // Asked at one's own head when afoot: the eye behind it is often still in the doorway.
    const f = playHooks?.me.feet ?? null, x = Math.floor(f ? f.at[0] : pose.x * M), y = Math.floor(f ? f.at[1] + 16.5 : pose.y * M), z = Math.floor(f ? f.at[2] : pose.z * M)
    const now = performance.now()
    if (x === roomX && y === roomY && z === roomZ && now - roomAt < 500) return roomCached
    // Moving slowly still throttles to ~12 Hz (roomed eases over ~250 ms anyway).
    if (Math.abs(x - roomX) <= 2 && Math.abs(y - roomY) <= 2 && Math.abs(z - roomZ) <= 2 && now - roomAt < 80) return roomCached
    roomX = x; roomY = y; roomZ = z; roomAt = now
    if (!covered(x, y, z)) return (roomCached = false)
    // A side stands if a wall is met along it, straight out or a metre to either hand: so a doorway and a window
    // across from it in line with one do not open the room.
    const side = (dx: number, dz: number) => { for (const o of [0, 10, -10]) for (let k = 1; k <= 80; k++) if (stands(x + dx * k - dz * o, y, z + dz * k + dx * o)) return true; return false }
    let sides = 0
    for (const [dx, dz] of SIDES) if (side(dx, dz)) sides++
    if (sides < 3) return (roomCached = false)
    for (const [dx, dz] of SIDES) {
      let k = 1
      while (k <= 10 && !stands(x + dx * k, y, z + dz * k)) k++
      if (k > 10 && !covered(x + dx * 10, y, z + dz * 10)) return (roomCached = false)
    }
    return (roomCached = true)
  }
  // Not asked of an eye going faster than anyone runs (#73): each cell asked about is asked of the page's own core,
  // which makes the whole sector round it the first time, on this thread. With the eye alone at 180 km/h down Geary
  // Boulevard that was 570 ms of a 12 s pass, 17 to 19 ms in single frames (test/drive-smooth.mjs --sf --profile), to
  // learn that nobody at that speed is in a room: a room has walls on three sides within 8 m. (A car's tracks, wheels
  // and camera ask the core about the ground under it all the same, `groundUnder`: those sectors are still made here.)
  const ROOM_SPEED = 15
  const roomedBy = (dt: number, speed: number) => {
    const to = pose.y < SPACE && speed < ROOM_SPEED && inRoom() ? 1 : 0
    roomed += (to - roomed) * Math.min(1, dt * 4)
    if (Math.abs(to - roomed) < 0.01) roomed = to
    return roomed
  }
  /** Placed world LAMP (material 15) voxel edits tracked so player-built glowing blocks cast real local light. */
  const placedLamps: { x: number; y: number; z: number; r: number; g: number; b: number; range: number }[] = []
  let worldPal: Float32Array | null = null
  const trackLampEdit = (edit: Edit) => {
    const w = edit.words
    if (!w.length) return
    const op = w[0]
    if (op === 0 && w.length >= 6) {
      const cx = w[1], cy = w[2], cz = w[3], radius = w[4], kind = w[5]
      if (kind === 0) {
        // Blast / clear: remove any placed lamps destroyed inside the blast reach.
        const r = Math.ceil((radius * 44) / 16) + 2, r2 = r * r
        for (let i = placedLamps.length - 1; i >= 0; i--) {
          const l = placedLamps[i], dx = l.x - cx, dy = l.y - cy, dz = l.z - cz
          if (dx * dx + dy * dy + dz * dz <= r2) placedLamps.splice(i, 1)
        }
      } else if ((kind & 15) === 15) {
        const ci = (kind >>> 8) & 255
        let r = 1.0, g = 0.78, b = 0.48
        if (ci !== 0 && ci !== 46) {
          const pal = (worldPal ??= palette())
          const o = ci * 4, peak = Math.max(pal[o], pal[o + 1], pal[o + 2], 0.001)
          r = pal[o] / peak; g = pal[o + 1] / peak; b = pal[o + 2] / peak
        }
        const range = Math.min(220, Math.max(95, 75 + radius * 18))
        // Merge with an existing nearby placed lamp rather than duplicating on repeated clicks.
        for (let i = 0; i < placedLamps.length; i++) {
          const l = placedLamps[i], dx = l.x - cx, dy = l.y - cy, dz = l.z - cz
          if (dx * dx + dy * dy + dz * dz < 225) { l.x = cx; l.y = cy; l.z = cz; l.r = r; l.g = g; l.b = b; l.range = Math.max(l.range, range); return }
        }
        if (placedLamps.length >= 64) placedLamps.shift()
        placedLamps.push({ x: cx, y: cy, z: cz, r, g, b, range })
      }
    } else if ((op === 1 || op === 3 || op === 4) && w.length >= 7) {
      const count = w[1], scale = op === 4 ? 0.125 : op === 3 ? 0.25 : 1
      let sx = 0, sy = 0, sz = 0, area = 0, lastCi = 0
      for (let i = 0, o = 2; i < count && o + 4 < w.length; i++, o += 5) {
        const kind = w[o + 4]
        if ((kind & 15) !== 15) continue
        const len = Math.max(1, w[o + 1] - w[o])
        sx += (w[o] + w[o + 1]) * 0.5 * scale * len
        sy += w[o + 2] * scale * len
        sz += w[o + 3] * scale * len
        area += len
        lastCi = (kind >>> 8) & 255
      }
      if (area > 0) {
        const cx = sx / area, cy = sy / area, cz = sz / area
        let r = 1.0, g = 0.78, b = 0.48
        if (lastCi !== 0 && lastCi !== 46) {
          const pal = (worldPal ??= palette())
          const o = lastCi * 4, peak = Math.max(pal[o], pal[o + 1], pal[o + 2], 0.001)
          r = pal[o] / peak; g = pal[o + 1] / peak; b = pal[o + 2] / peak
        }
        if (placedLamps.length >= 64) placedLamps.shift()
        placedLamps.push({ x: cx, y: cy, z: cz, r, g, b, range: Math.min(200, Math.max(95, 75 + Math.sqrt(area) * scale * 16)) })
      }
    } else if (op === 5 && w.length >= 9 && placedLamps.length) {
      const count = w[1]
      for (let i = 0, o = 2; i < count && o + 6 < w.length; i++, o += 7) {
        if (w[o + 6] !== 0) continue
        const x0 = w[o], x1 = w[o + 1], y0 = w[o + 2], y1 = w[o + 3], z0 = w[o + 4], z1 = w[o + 5]
        for (let j = placedLamps.length - 1; j >= 0; j--) {
          const l = placedLamps[j]
          if (l.x >= x0 && l.x < x1 && l.y >= y0 && l.y < y1 && l.z >= z0 && l.z < z1) placedLamps.splice(j, 1)
        }
      }
    }
  }
  const emitPlacedLamps = (sink: LocalLightSink) => {
    if (!placedLamps.length) return
    const scale = 1.85 * (0.45 + 0.55 * Math.min(1, sink.dark * 1.4))
    for (let i = 0; i < placedLamps.length; i++) {
      const l = placedLamps[i]
      sink.addPoint(l.x, l.y, l.z, l.r * scale, l.g * scale, l.b * scale, l.range, l.range * 0.34, 1.05, 85, LIGHT_EXTRA)
    }
  }
  // Overhead linear LED & emergency EXIT lights inside the 583.8 m Broadway Tunnel (#352).
  // Runs both day and night when the eye is within 140 m of the corridor (zero allocation, zero cost elsewhere in SF).
  const BW_PX = 518304.0, BW_PZ = 665182.6, BW_UX = -0.9859887, BW_UZ = 0.1668122, BW_VX = 0.1668122, BW_VZ = 0.9859887, BW_LEN = 5838.302
  const bwHermite = (t: number, y0: number, y1: number, m0: number, m1: number, span: number) => {
    const t2 = t * t, t3 = t2 * t
    return (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * (m0 * span) + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * (m1 * span)
  }
  const bwFloorY = (d: number) => {
    if (d <= 0) return 395.0
    if (d < 550) return bwHermite(d / 550, 395.0, 393.0, 0, 0, 550)
    if (d < 1100) return bwHermite((d - 550) / 550, 393.0, 405.0, 0, 0.0315, 550)
    if (d < 5250) return 405.0 + (d - 1100) * 0.0315
    if (d < BW_LEN) return bwHermite((d - 5250) / (BW_LEN - 5250), 535.725, 545.0, 0.0315, 0, BW_LEN - 5250)
    return 545.0
  }
  const emitTunnelLights = (sink: LocalLightSink, v: View) => {
    if (!BAY_ON) return
    const ex = v.eye[0], ey = v.eye[1], ez = v.eye[2]
    const ed = (ex - BW_PX) * BW_UX + (ez - BW_PZ) * BW_UZ
    const ew = (ex - BW_PX) * BW_VX + (ez - BW_PZ) * BW_VZ
    if (ed < -1400 || ed > BW_LEN + 1400 || Math.abs(ew) > 1400) return
    const fx = v.forward[0], fy = v.forward[1], fz = v.forward[2]
    const inBore = ed >= 0 && ed <= BW_LEN && Math.abs(ew) <= 96 && ey <= bwFloorY(ed) + 64
    const dayBoost = Math.max(0, 1 - march.lights * 2)
    const addBay = (d: number, threshold: boolean) => {
      if (Math.abs(d - ed) > 1650) return
      const t = d / BW_LEN
      const boreOff = 48 - 1 * t
      // Omnidirectional point light at 3.95 m (75 cm beneath the 4.7 m flat ventilation ceiling) illuminates
      // ceiling undersides, coved haunches, beams, cream tile walls, and roadway evenly with zero dark ceiling stipple.
      const py = bwFloorY(d) + 39.5
      const power = threshold ? 2.2 + 1.1 * dayBoost : 2.1 + 0.4 * dayBoost
      const cr = 1.0 * power, cg = 0.90 * power, cb = 0.72 * power
      for (let s = -1; s <= 1; s += 2) {
        const w = s * boreOff
        const px = BW_PX + d * BW_UX + w * BW_VX
        const pz = BW_PZ + d * BW_UZ + w * BW_VZ
        const dx = px - ex, dy = py - ey, dz = pz - ez
        const ahead = dx * fx + dy * fy + dz * fz
        if (ahead < -260) continue
        const dist = Math.hypot(dx, dy, dz)
        const sameBore = inBore && ((ew < 0 && s < 0) || (ew > 0 && s > 0)) ? 45 : 0
        const prio = sameBore + (95 / (1 + dist * 0.005)) * (ahead > -30 ? 1.0 : 0.45)
        sink.addPoint(px, py, pz, cr, cg, cb, 200, 82, 0.85, prio, LIGHT_EXTRA)
      }
    }
    for (let d = 24; d <= 348; d += 60) addBay(d, true)
    for (let d = 408; d <= 5448; d += 120) addBay(d, false)
    for (let d = 5514; d <= 5814; d += 60) addBay(d, true)
    for (let d = 900; d <= 5400; d += 900) {
      if (Math.abs(d - ed) > 700) continue
      const pierEdge = 9.5
      const py = bwFloorY(d) + 26.5
      for (let s = -1; s <= 1; s += 2) {
        const w = s * pierEdge
        const px = BW_PX + d * BW_UX + w * BW_VX
        const pz = BW_PZ + d * BW_UZ + w * BW_VZ
        sink.addPoint(px, py, pz, 0.14, 1.15, 0.36, 42, 16, 0.9, 75, LIGHT_EXTRA)
      }
    }
  }
  let portalLights: ((sink: LocalLightSink) => void) | null = null
  let workbenchLights: ((sink: LocalLightSink, phases: number) => void) | null = null
  let shaderProbeGpu: ShaderProbeGpu | null = null
  let probeSrgbCanvas: OffscreenCanvas | null = null
  /** The march's first draws with a shade pipeline already told to the recorder (#707). */
  let coldShadeSeen = 0
  let lastColdShadeDrawAt = 0
  // Pre-allocated mutable sample for `autoDetectCtrl.tickSettler` (zero per-frame GC allocation).
  const settlerSample: {
    dtMs: number; eligible: boolean; tier: QualityTier; driving: boolean
    scale: number; floor: number; shed: number; clocked: boolean
    totalGpuMs: number; budgetMs: number; lateShare: number; workCpuMs: number
  } = {
    dtMs: 0, eligible: false, tier: activeTier, driving: false,
    scale: 1, floor: 0.5, shed: 0, clocked: false,
    totalGpuMs: 0, budgetMs: 16.67, lateShare: 0, workCpuMs: 0,
  }
  let pendingShaderProbe: {
    uvs: readonly (readonly [number, number])[]
    resolve: (v: ShaderProbeBreakdown[]) => void
    reject: (e: unknown) => void
  } | null = null
  let shaderProbeLoading: Promise<ShaderProbeGpu> | null = null
  /** What drew each of `uvs` (0..1 of the target) on the next frame, and its shading terms (shader-probe.ts). */
  const probePixels = (uvs: readonly (readonly [number, number])[]) => new Promise<ShaderProbeBreakdown[]>((resolveProbe, rejectProbe) => {
    if (lost) { rejectProbe(new Error('WebGPU device lost')); return }
    const enqueue = () => {
      if (pendingShaderProbe) pendingShaderProbe.reject(new Error('superseded by newer shader probe'))
      pendingShaderProbe = { uvs, resolve: resolveProbe, reject: rejectProbe }
    }
    if (shaderProbeGpu) { enqueue(); return }
    shaderProbeLoading ??= import('./shader-probe.ts').then(({ createShaderProbeGpu }) => {
      shaderProbeGpu = createShaderProbeGpu(device)
      return shaderProbeGpu
    })
    void shaderProbeLoading.then(enqueue, rejectProbe)
  })
  const applyKnobsToSubsystems = () => {
    const kv = march.knobs.values
    march.tubeLights.setKnobOverrides(kv.tubeIntensity, kv.floorGloss)
    if (smokeRef) {
      smokeRef.smokeGain = kv.smokeGain
      smokeRef.flameGain = kv.flameGain
    }
    blit.setExposureScale(kv.exposure)
  }
  const updateLocalLights = (v: View, phases: number) => {
    if (pose.y > SPACE || off.has('lights')) { march.localLights.clear(); return }
    const ancX = Math.floor(v.eye[0] / SIDE) * SIDE
    const ancY = Math.floor(v.eye[1] / SIDE) * SIDE
    const ancZ = Math.floor(v.eye[2] / SIDE) * SIDE
    const lightQuality = activeFeatures.fastShade ? 'low' : activeFeatures.gi ? 'high' : 'medium'
    march.localLights.beginFrame(v, ancX, ancY, ancZ, lightQuality, march.lights, march.rain)
    if (interiorSys?.active) {
      // Indoors at y = 420 m: only interior room lights (ceiling lamps, pizza oven glow) affect the room.
      if (!podiumActive) features.lights(march.localLights)
      march.localLights.finishFrame()
      return
    }
    const ph = playHooks
    ph?.alive.lights(march.localLights)
    streetLife?.lights(march.localLights)
    fallingRef?.emitLights(march.localLights)
    smokeRef?.lights(march.localLights)
    portalLights?.(march.localLights)
    workbenchLights?.(march.localLights, phases)
    if (!podiumActive) features.lights(march.localLights)
    emitPlacedLamps(march.localLights)
    emitTunnelLights(march.localLights, v)
    // Localized flickering amber-orange firelight tightly centered in the burning wreck's front engine bay (#584):
    // scaled cleanly by daylight & tight 2.8m falloff so flames light the charred hood/engine without washing rear tires,
    // gutted cargo interiors, or window rims bright orange in noon sunlight!
    if (ph) {
      const tSec = (performance.now() - started) * 0.001
      const flicker = 0.84 + 0.16 * Math.sin(tSec * 19.3) * Math.cos(tSec * 11.7)
      const dayMul = 0.55 + 0.45 * march.lights
      for (const ch of ph.alive.chunks()) {
        if (ch.cutKind !== 4) continue
        const p = ph.moving.get(ch.id)
        if (!p) continue
        const axis = (ch.hulkWheels?.motor.front ?? 0) & 3
        const fLocal: [number, number, number] = axis === 0 ? [1, 0, 0] : axis === 1 ? [-1, 0, 0] : axis === 2 ? [0, 0, 1] : [0, 0, -1]
        const [qx, qy, qz, qw] = p.rot
        const tx = 2 * (qy * fLocal[2] - qz * fLocal[1])
        const ty = 2 * (qz * fLocal[0] - qx * fLocal[2])
        const tz = 2 * (qx * fLocal[1] - qy * fLocal[0])
        const fwdX = fLocal[0] + qw * tx + (qy * tz - qz * ty)
        const fwdY = fLocal[1] + qw * ty + (qz * tx - qx * tz)
        const fwdZ = fLocal[2] + qw * tz + (qx * ty - qy * tx)
        const fx = p.pos[0] + fwdX * 15, fy = p.pos[1] + fwdY * 15 + 4.8, fz = p.pos[2] + fwdZ * 15
        const pwr = dayMul * flicker
        march.localLights.addPoint(fx, fy, fz, 6.5 * pwr, 2.2 * pwr, 0.35 * pwr, 28, 6.5, 0.85, 130, LIGHT_EXTRA)
      }
    }
    if (BAY_ON && march.lights > 0.02) {
      const useClust = clusterLightsEnabled && march.localLights.clustered !== null && !off.has('clusterLights')
      const lampRadius = useClust
        ? (lightQuality === 'high' ? 3200 : lightQuality === 'medium' ? 2200 : 1200)
        : (lightQuality === 'high' ? 1450 : lightQuality === 'medium' ? 1050 : 650)
      march.localLights.addStreetLamps(streetLamps(v.eye[0], v.eye[2], lampRadius))
    }
    pillars?.syncLocalLights()
    march.localLights.finishFrame()
  }
  let frameErrored = false, lastFrameError = '', frameErrorNotes = 0, frameRan = 0
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return
      const now = performance.now()
      frameClock.resumed = true
      frameClock.last = now
      world.resetWatchdog(now)
      if (ticking && tickSentAt > 0) tickSentAt = now
      // WebKit/iOS can invalidate the WebGPU canvas swapchain while backgrounded even when the device survives.
      if (!lost) {
        try { context.configure({ device, format: gpu.format, alphaMode: portalAlpha ? 'premultiplied' : 'opaque' }) } catch { /* handled on draw or device.lost */ }
      }
    })
  }
  let rainTime = 0
  /** Whether `burst` is drawing frames back to back: a frame it draws asks for no next one. */
  let bursting = false
  const frame = (now: number, inBurst?: boolean) => {
    if (lost) return
    // (While a burst draws, the screen's own frames wait: the burst's frames are all the GPU is given.)
    if (bursting && inBurst !== true) { requestAnimationFrame(frame); return }
    streamProbe.raf(now)
    try {
    // At rest, a screen frame that comes too soon after the last one drawn is let go by, unseen by the watchers too: what
    // they are handed is the time since the last frame drawn. (Two milliseconds short still counts, so 60 Hz gives 30.)
    const wasResting = resting
    resting = restful(now)
    if (resting && now - frameClock.last < REST_MS - 2) return
    // Quality mode's lock (features/pacing.ts): a refresh between two locked frames is let go by, as the rest above is.
    if (!pacing.due(now)) return
    paceProbe.frameStart(now)
    streamProbe.frameStart(now, world.stats)
    const began = mark = performance.now()
    const rawGap = Math.max(0, now - frameClock.last)
    // A frame's time is when it was scheduled, which can be before a long task held the thread (#330): the gap is also
    // measured from when the last frame ran, or the watchdogs take a 3 s stall for a stalled worker.
    const ranGap = frameRan > 0 ? began - frameRan : 0
    frameRan = began
    if (rawGap > 1000 || ranGap > 1000) {
      world.resetWatchdog(began)
      if (ticking && tickSentAt > 0) tickSentAt = began
    }
    if (paused || pendingSettingsApply) {
      ears?.setPaused(true)
      const dtPaused = Math.min(0.1, rawGap / 1000)
      for (const each of watchers) each(rawGap)
      telemetry?.frame(dtPaused, rawGap, now)
      frameClock.last = now
      return
    }
    if (mapSys?.opaque) {
      ears?.setPaused(true)
      const dtMap = Math.min(0.1, rawGap / 1000)
      // A pad still steers the map's keys (#382: input.ts's menu layer); what its stick turned is the map's, not the eye's.
      if (!headlessSession) controls.poll?.(dtMap)
      controls.turn()
      for (const each of watchers) each(rawGap)
      telemetry?.frame(dtMap, rawGap, now)
      // While the fullscreen entry map is open, keep background WASM sector workers building the chosen landing spot!
      if (ahead) world.update(eyeFine(ahead))
      carplay.unit?.frame(now, (now - started) / 1000)
      frameClock.last = now
      return
    }
    const { gap, dt, discontinuity } = stepFrameClock(frameClock, now, resting, wasResting)
    if (discontinuity) pacing.resetClock()
    pacing.advance(gap, engineFrame)
    frameMs = frameClock.frameMs; screenMs = frameClock.screenMs; fastestMs = frameClock.fastestMs
    for (const each of watchers) each(gap)
    telemetry?.frame(dt, gap, now)
    // Riding a thing, the eye goes where it goes; otherwise where the keys take it.
    const ph = playHooks
    if (!headlessSession) controls.poll?.(dt)
    const menuPaused = isMenuPaused()
    ears?.setPaused(menuPaused)
    if (wasMenuPaused && !menuPaused && ticking && tickSentAt > 0) tickSentAt = began
    wasMenuPaused = menuPaused
    const budget = pacing.interval ? Math.max(pacing.interval, screenMs) : fastestMs
    if (!menuPaused) {
      shot?.before?.()
      ph?.drawAhead(now)
      if (!resetInProgress && !interiorSys?.frame(dt) && !(ph?.alive.frame(dt) ?? false) && !(ph?.me.frame(dt) ?? false)) walk(dt)
      ph?.stuntHud.frame(dt)
      phoneOs?.frame(dt)
      shot?.after(dt)
      if (!discontinuity) steer(budget, gap, resting)
      // The spells first (#226), by the wall's clock: how fast the world goes this frame, and what they do to the eye.
      ph?.stepSpells(dt)
    } else {
      controls.turn()
    }
    /** How fast the world goes this frame (`worldPace`). */
    const worldRate = menuPaused ? 0 : (ph ? ph.worldPace() : tempo.rate)
    // The features' frame (feature-registry.ts): written in place, then each feature's fixed steps and tick.
    {
      const f = engineFrame, tel = ph?.alive.telemetry ?? null
      f.now = now; f.seconds = (now - started) / 1000; f.dt = dt; f.worldRate = worldRate
      f.eye[0] = pose.x * M; f.eye[1] = pose.y * M; f.eye[2] = pose.z * M
      const ev = discontinuity ? (eyeTrack.reset(), eyeTrack.update(f.eye[0], f.eye[2], now)) : eyeTrack.update(f.eye[0], f.eye[2], now)
      f.eyeVelocity[0] = ev[0]; f.eyeVelocity[1] = ev[1]
      if (tel) { drivingNow.kmh = tel.kmh; drivingNow.slip = tel.slip; drivingNow.drifting = tel.drifting; f.driving = drivingNow } else f.driving = null
      f.rain = march.rain; f.dark = march.lights; f.indoors = Boolean(interiorSys?.active)
      // The darkroom podium stage holds the page's features (the delivery shift, racing) still, as it did before the registry (#584).
      if (!podiumActive && !menuPaused) features.tick()
    }
    if (rewind) {
      if (rewindPrevClock !== null) soloSimTime += rewind.clock - rewindPrevClock
      rewindPrevClock = rewind.clock
    } else {
      soloSimTime += dt * worldRate
    }
    rainTime += dt * worldRate
    smokeRef?.setRate(worldRate)
    const v = view(), to = fit()
    // How fast the eye goes, metres a second.
    const eyeSpeed = eyeWas ? Math.hypot(v.eye[0] - eyeWas[0], v.eye[1] - eyeWas[1], v.eye[2] - eyeWas[2]) / M / Math.max(dt, 1e-3) : 0
    eyeWas = v.eye
    march.roofed = roomedBy(dt, eyeSpeed)
    staffRef?.frame(v)
    ears?.frame(v.eye, pose.yaw, menuPaused ? 0 : dt)
    if (!menuPaused) {
      ph?.getMagic()?.step(dt)
      ph?.grip.frame()
      ph?.ownHold(v)
    }
    lap('steer')
    const indoors = Boolean(interiorSys?.active)
    // (Never last frame's: their skins may have been released since.)
    streetMeshCars = []
    if (!resetInProgress) {
      if (!menuPaused) ph?.fallOn(dt)
      lap('fallOn')
      if (!indoors) {
        if (resetWarmFrames > 0) {
          // Stagger post-reset world cut, street repopulation, and neighborhood hydration across frames (#255).
          if (resetWarmFrames <= 2) streetLife?.frame(dt * worldRate, v)
          if (resetWarmFrames <= 1) neighborhood?.frame(v)
          resetWarmFrames--
        } else {
          streetLife?.frame(dt * worldRate, v)
          neighborhood?.frame(v)
        }
        // Posed now, so the wheels stepped below and the meshes drawn this frame agree.
        streetMeshCars = streetLife ? streetLife.meshCars(v) : []
      }
      lap('street')
    } else {
      lap('fallOn')
      lap('street')
    }
    const worldEye = eyeFine(interiorSys?.streetAnchor ?? ahead ?? v.eye)
    if (!podiumActive) {
      // Keep frustum-first column prioritization active after `seen.near` (`only = false`) so buildings in view always
      // stream ahead of back-hemisphere columns while still streaming the full box around the camera.
      frustumScratch.eye = worldEye; frustumScratch.forward = v.forward; frustumScratch.right = v.right
      frustumScratch.tanHalfX = v.tanHalf * (to.size[0] / Math.max(1, to.size[1]))
      world.setFrustum(frustumScratch, !seen.near)
    }
    world.update(worldEye)
    lap('update')
    // While the opaque loading overlay covers the canvas before `seen.near`, keep feeding sector workers every rAF
    // but throttle invisible WebGPU raymarching to ~4 Hz so the GPU & compositor stay free for the podium video and
    // sector uploads; draw immediately as soon as the opening frustum is ready or `landing.pack` finishes (#840).
    if (seen.first > 0 && !seen.near && !podiumActive && document.getElementById('loading')) {
      const fp = world.frustumProgress(nearLevels)
      loading.progress(fp.share)
      const nearReady = mainSurveyReady && world.stats.stale === 0 && world.stats.made > 0 && fp.done
      const farNeedsTick = !farModel.ready && pose.y <= SPACE && farModel.stats.coming === 0
      if (!nearReady && !farNeedsTick && now - lastCoveredDraw < 250) return
      lastCoveredDraw = now
    }
    if (giEditPending && world.stats.stale === 0) { giEditPending = false; giForceFullFrames = Math.max(giForceFullFrames, 2); giSvgfReset = true }
    if (spoiled.length && !off.has('spoil') && world.stats.stale === 0 && world.stats.wanted === 0) { for (const edit of spoiled) march.sun.spoil(edit); spoiled.length = 0; giSunPending = true; giForceFullFrames = Math.max(giForceFullFrames, 2) }
    lap('spoil')
    const encoder = device.createCommandEncoder()
    const timed = clock && !clock.busy
    // Round-robin strictly matched (begin, end) timestamp pairs across 4 phases on the 18-slot query set
    // so every Metal command buffer stays strictly non-nested and well under Apple Silicon's attachment cap.
    const timedPhase = timed ? (clock.paceTurn ? PACE_CLOCK_PHASE : clock.phase) : -1
    const timedBase = timed && timedPhase === 0
    // The pace phase (probe on only): slots 0 to 5 as every phase, and the GI, TAA and froxel pairs on the slots phases
    // 0 and 1 give them (pace-probe.ts `PACE_CLOCK_BUCKET_SLOTS`, which says why the other buckets have none).
    const timedPace = timed && timedPhase === PACE_CLOCK_PHASE
    const paceFrame = timed ? paceProbe.frame() : 0
    // Whether a window's world was marched this frame: a query nothing wrote keeps what it last read, so the window's
    // time is counted only then (counted always, a window long closed went on costing the picture its size).
    let windowed = false, gtaoRan = false, taaRan = false
    let clusterRan = false, dynShadowRan = false, volCloudsRan = false, froxelFogRan = false
    let deferredFroxelSkyWeight: number | null = null
    let giRan = false, restirRan = false
    if (!indoors) {
      debrisRef?.step(dt * worldRate, groundAtFloor)
      ph?.gathering.step(dt * worldRate)
      smokeRef?.step(dt * worldRate)
      if (rewind && smokeRef) smokeRef.setClock(rewind.clock)
      roadTracksRef?.step(dt * worldRate)
      if (!off.has('wheels') && carWheelsRef && ph) carWheelsRef.step(dt * worldRate, ph.wheelVehicles(), ph.groundUnder)
    }
    lap('step')
    for (const level of world.moved) march.sun.age(level)
    // (Moving: more than a metre a second.)
    const moving = eyeSpeed > 1
    sunRoom.moving = moving
    sunRoom.most = sunMost(budget, moving)
    const sunDrew = sunRoom.drew = indoors ? 0 : march.tend(encoder, v, world.wholeFrom(), sunRoom.most, timed ? { querySet: clock.set, begin: 4, end: 5 } : undefined)
    if (!indoors && giSunPending && sunDrew === 0) { giSunPending = false; giForceFullFrames = Math.max(giForceFullFrames, 2); giSvgfReset = true }
    if (moving) sunRoom.owed -= sunDrew * sunRoom.tileMs
    lap('tend')
    const eyeJumpM = taaPrevEye ? Math.hypot(v.eye[0] - taaPrevEye[0], v.eye[1] - taaPrevEye[1], v.eye[2] - taaPrevEye[2]) / M : 0
    const fwdDot = taaPrevFwd ? v.forward[0] * taaPrevFwd[0] + v.forward[1] * taaPrevFwd[1] + v.forward[2] * taaPrevFwd[2] : 1
    const fovJump = taaPrevTanHalf !== null ? Math.abs(v.tanHalf - taaPrevTanHalf) : 0
    const stateChanged = flags !== taaPrevFlags || march.maps !== taaPrevMaps || march.under !== taaPrevUnder
    const cameraCut = eyeJumpM > 5 || fwdDot < 0.7 || fovJump > 0.15 || stateChanged
    const extView = indoors ? (interiorSys?.exteriorView(v, 1) ?? v) : v
    const upscaleActive = Boolean(!indoors && taaPass && taaEnabled && upscaleMode !== 'off' && !off.has('taa') && pose.y <= SPACE && (flags & (PICK | COUNT | HEAT | PLAIN)) === 0)
    const taaActive = upscaleActive && upscaleMode === 'tsr'
    let taaReset = false
    let jitter: readonly [number, number] = [0, 0]
    if (taaActive) {
      taaReset = taaNeedsReset || !taaWasActive || cameraCut
      jitter = upscaleJitter(taaFrame, to.size[0], canvas.width)
    } else if (taaWasActive) {
      resetTaa()
    }
    ndcJitterScratch[0] = taaActive ? (2 * jitter[0]) / to.size[0] : 0
    ndcJitterScratch[1] = taaActive ? -(2 * jitter[1]) / to.size[1] : 0
    overlayTemporalScratch.prevView = taaActive && !taaReset && prevOverlayValid ? prevOverlayView : null
    overlayTemporalScratch.prevAspect = prevOverlayAspect
    overlayTemporalScratch.writeVelocity = taaActive
    const overlayTemporal: OverlayTemporal = overlayTemporalScratch
    let drewPieces = false
    let heroFrame: HeroFrame | undefined
    let activeProbe: {
      uvs: readonly (readonly [number, number])[]
      scissor: [number, number, number, number]
      resolve: (v: ShaderProbeBreakdown[]) => void
      reject: (e: unknown) => void
    } | null = null
    if (pose.y > SPACE) {
      if (pendingShaderProbe) {
        const dropped = pendingShaderProbe
        pendingShaderProbe = null
        dropped.resolve([])
      }
      march.localLights.clear()
      lastClusterActive = false; lastDynShadowActive = false; lastSkyLutActive = false; lastVolCloudsActive = false; lastFroxelFogActive = false
      lastGiActive = false; lastRestirActive = false; lastCatenaryActive = false
      giMs = 0; giCascadeMs = 0; giTraceMs = 0; giSvgfMs = 0
      overlayPasses.passes = 0; overlayPasses.merged = 0; overlayPasses.mask = 0
      // Where the page starts is the land's middle (land.rs HOME), 70 m east and 407 m south of the world's corner.
      if (planet) planet.draw(encoder, to, v, pose.y / 1000, [(pose.x - 70) / 1000, (pose.z - 407) / 1000], march.sun.s, march.day, (now - started) / 1000, timed ? { querySet: clock.set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } : undefined)
      else ensurePlanet()
    } else {
      const seconds = (now - started) / 1000
      if (pendingShaderProbe && shaderProbeGpu && !lost) {
        const req = pendingShaderProbe
        pendingShaderProbe = null
        try {
          const pxCoords: [number, number][] = req.uvs.map(([u, vv]) => [
            Math.max(0, Math.min(to.size[0] - 1, Math.floor(Math.max(0, Math.min(1, u)) * to.size[0]))),
            Math.max(0, Math.min(to.size[1] - 1, Math.floor(Math.max(0, Math.min(1, vv)) * to.size[1]))),
          ])
          const scissor = shaderProbeGpu.prepare(pxCoords, to.size)
          activeProbe = { uvs: req.uvs, scissor, resolve: req.resolve, reject: req.reject }
        } catch (err) {
          req.reject(err)
        }
      }
      const aspect = to.size[0] / Math.max(1, to.size[1])
      const isDebugOrPlain = (flags & (PICK | COUNT | HEAT | PLAIN)) !== 0 || march.under
      const fogLvl = Math.max(march.fog, marineRef?.strength ?? 0)
      const overcast = Math.max(march.rain, march.cloud, 0.72 * fogLvl)
      const physSun = shown.rawSun
      // Keep physical sky LUT, clouds, aerial perspective, and fog ambient lit through civil twilight (rawSun.y in [-0.1, 0.1]) even after direct sunlight fades at the horizon (#407).
      const twT = Math.max(0, Math.min(1, (physSun[1] + 0.1) / 0.2))
      const twilight = Math.max(march.day, twT * twT * (3 - 2 * twT))
      const dayT = Math.max(0, Math.min(1, twilight / 0.22))
      const dayFade = dayT * dayT * (3 - 2 * dayT)
      const camAltKm = Math.max(0.005, (extView.eye[1] / M) * 0.001)
      // Clear-day golden-hour atmospheric Mie haze (#810): desktop/tablet only when sun is low so
      // sunlit street canyons and distant landmarks get shadowed golden depth without midday froxel cost.
      const goldenHaze = !phone && !globalThis.VW_LANDING
        ? march.day * shown.direct * Math.max(0, Math.min(1, (shown.low - 0.14) / 0.56)) * Math.max(0, 1 - Math.max(fogLvl, march.rain, march.cloud))
        : 0
      const weatherFogActive = fogLvl >= 0.02 || march.rain >= 0.02 || march.cloud >= 0.15 || goldenHaze >= 0.04

      const podiumDarkroom = podiumActive && march.tubeLights.darkBackdrop > 0.5
      const clusterActive = Boolean(clusterLightsEnabled && march.localLights.clustered && !off.has('lights') && !off.has('clusterLights'))
      const dynShadowActive = Boolean(!indoors && !podiumDarkroom && dynShadowsEnabled && dynShadows && activeFeatures.shadows && !activeFeatures.fastShade && (flags & SHADOWS) !== 0 && !isDebugOrPlain && !off.has('dynShadows') && march.day > 0.05 && shown.direct > 0.01 && march.sun.s[1] > 0.04)
      const skyLutActive = Boolean(skyLutEnabled && skyLut && !isDebugOrPlain && !off.has('skyLut'))
      const volCloudsActive = Boolean(!indoors && !podiumDarkroom && volCloudsEnabled && volClouds && activeFeatures.volumetrics && !activeFeatures.fastShade && !isDebugOrPlain && !off.has('volClouds') && march.air.clouds > 0.01 && dayFade >= 0.12)
      if (!indoors && !podiumDarkroom && froxelFogEnabled && !froxelFog && activeFeatures.volumetrics && !activeFeatures.fastShade && !isDebugOrPlain && !off.has('froxelFog') && pose.y <= 2500 && weatherFogActive) ensureFroxelFog()
      const froxelFogActive = Boolean(!indoors && !podiumDarkroom && froxelFogEnabled && froxelFog && activeFeatures.volumetrics && !activeFeatures.fastShade && !isDebugOrPlain && !off.has('froxelFog') && pose.y <= 2500 && weatherFogActive)
      const giWanted = giOverride !== null ? giOverride : (activeFeatures.gi && !activeFeatures.fastShade)
      // Quality steps `giFarLean`, `lightsBudget`, `restirOff`, `giOff` (res-governor.ts): the lighting budget this frame draws with.
      const lit = lightBudgetFor({ giFarLean: shedding('giFarLean'), lightsBudget: shedding('lightsBudget'), restirOff: shedding('restirOff'), giOff: shedding('giOff') }); setLightBudget(lit)
      const giActive = Boolean(!podiumActive && giPass && giWanted && lit.gi && !off.has('gi') && !isDebugOrPlain && (flags & (SHADOWS | FLAT)) === SHADOWS)
      if (!volCloudsActive) volCloudsNeedsReset = true
      if (!froxelFogActive) froxelFogNeedsReset = true
      if (!giActive) { giNeedsReset = true; giMs = 0; giCascadeMs = 0; giTraceMs = 0; giSvgfMs = 0 }
      lastClusterActive = clusterActive
      lastDynShadowActive = dynShadowActive
      lastSkyLutActive = skyLutActive
      lastVolCloudsActive = volCloudsActive
      lastFroxelFogActive = froxelFogActive

      // 1. Unified local lights + 512-light GPU compute 3D frustum clustering.
      const lampPhases = lampPhaseOverride ?? patrolPulseMask(seconds)
      updateLocalLights(v, lampPhases)
      const restirWanted = restirOverride !== null ? restirOverride : (activeFeatures.gi && !activeFeatures.fastShade && budgetTier !== 'xr')
      const restirActive = Boolean(!podiumActive && restirPass && restirWanted && clusterActive && march.localLights.clusterCount > 0 && lit.restir && !off.has('restir') && !isDebugOrPlain)
      if (!restirActive) restirNeedsReset = true
      if (clusterActive && (march.localLights.clusterCount > 0 || clusterHadLights)) {
        march.localLights.dispatchCluster(
          encoder,
          v,
          aspect,
          undefined,
          undefined,
          timedBase ? {
            cull: { querySet: clock.set, beginningOfPassWriteIndex: 10, endOfPassWriteIndex: 11 },
          } : undefined,
        )
        clusterHadLights = march.localLights.clusterCount > 0
        clusterRan = true
      }

      // 2. Physically based Sky & Atmosphere LUTs (dirty-tracked; ~0.03 ms cached noop).
      let skyExposure = DEFAULT_SKY_EXPOSURE
      let aerialStrength = 0
      if (skyLutActive && skyLut) {
        const altQuantKm = Math.round(Math.max(0.01, camAltKm) * 100) / 100
        // Cap warm Mie haze during fog so foreground glass reflects cool misty coastal slate-blue sky.
        const atmoHaze = Math.max(0.65, Math.min(2.6, (march.air.haze ?? 1.0) * (1.0 + Math.min(0.35, fogLvl * 0.35) + march.rain * 0.55 + march.cloud * 0.30)))
        skyLut.update(encoder, {
          sunDir: physSun,
          haze: atmoHaze,
          cameraAltitudeKm: altQuantKm,
          cameraForward: extView.forward,
          cameraRight: extView.right,
          cameraUp: extView.up,
          cameraTanHalfFovY: extView.tanHalf,
          cameraAspect: aspect,
        })
        // Calibrate physical Hillaire radiance to vibrant California clear-day blue (~1.12) and a gentle
        // golden-hour boost (~1.26 max) so sunset stays rich amber without clipping or bleaching downtown.
        skyExposure = (DEFAULT_SKY_EXPOSURE + 0.14 * shown.low) * (1.0 - 0.18 * overcast)
        aerialStrength = Math.exp(-Math.max(camAltKm - 1.0, 0) * 0.65) * dayFade * (1.0 - Math.min(1, fogLvl * 0.85)) * (1.0 - 0.38 * shown.low) * (1.0 - 0.35 * (froxelFogActive ? goldenHaze : 0))
      }

      // 3. Quarter-res 4x4 temporally amortized Volumetric 3D Clouds (faded cleanly off at night).
      if (volCloudsActive && volClouds) {
        if (to.size[0] > volCloudsMax[0] || to.size[1] > volCloudsMax[1]) {
          ensureVolCloudsSize(to.size[0], to.size[1])
        }
        const airCloud = Math.max(0, Math.min(1, march.air.clouds))
        let cov = airCloud <= 0 ? 0 : 0.49 + 0.07 * airCloud
        let dens = 7.4
        let cType = 0.78
        let erosion = 0.36
        if (march.cloud > 0) {
          cov = Math.max(cov, 0.58 + march.cloud * 0.32)
          dens = Math.max(dens, 7.2 + march.cloud * 2.0)
          cType = Math.min(cType, 0.78 - march.cloud * 0.46)
          erosion = Math.min(erosion, 0.36 - march.cloud * 0.12)
        }
        if (fogLvl > 0) {
          cov = Math.max(cov, 0.60 + fogLvl * 0.26)
          dens = Math.max(dens, 6.2 + fogLvl * 1.8)
          cType = Math.min(cType, 0.35)
          erosion = Math.min(erosion, 0.24)
        }
        if (march.rain > 0) {
          cov = Math.max(cov, 0.66 + march.rain * 0.28)
          dens = Math.max(dens, 6.4 + march.rain * 2.8)
          cType = Math.min(cType, 0.22)
          erosion = Math.min(erosion, 0.20)
        }
        cov = Math.min(0.94, cov)
        const twilightFade = Math.min(1, Math.max(0, (dayFade - 0.12) / 0.26))
        const cloudStrength = twilightFade * (0.86 + 0.14 * Math.max(airCloud, march.cloud, fogLvl, march.rain))
        const sunAtten = (1.0 - march.rain * 0.45 - march.cloud * 0.28 - fogLvl * 0.30) * (1.0 - 0.34 * shown.low)
        const cloudSunDir: [number, number, number] = [physSun[0], physSun[1], physSun[2]]
        const cloudSunCol: [number, number, number] = [3.55 * sunAtten, 3.40 * sunAtten, 3.22 * sunAtten]
        const cloudSilverG = (0.72 - 0.18 * shown.low) * (1.0 - 0.35 * fogLvl)
        const fogAmbBoost = fogLvl > 0.05 || march.cloud > 0.1 ? Math.max(fogLvl, march.cloud) : 0
        const ambSkyCol: [number, number, number] = fogAmbBoost > 0
          ? [0.34 + 0.20 * fogAmbBoost, 0.42 + 0.18 * fogAmbBoost, 0.54 + 0.14 * fogAmbBoost]
          : [0.30 + 0.08 * shown.low, 0.44 - 0.12 * shown.low, 0.68 - 0.26 * shown.low]
        const ambGndCol: [number, number, number] = fogAmbBoost > 0
          ? [0.22 + 0.14 * fogAmbBoost, 0.25 + 0.15 * fogAmbBoost, 0.30 + 0.16 * fogAmbBoost]
          : [0.15 + 0.08 * shown.low, 0.17 - 0.02 * shown.low, 0.22 - 0.06 * shown.low]
        volClouds.update(encoder, {
          renderSize: to.size,
          cameraPosKm: [pose.x * 0.001, camAltKm, pose.z * 0.001],
          cameraForward: v.forward,
          cameraRight: v.right,
          cameraUp: v.up,
          tanHalfFovY: v.tanHalf,
          aspect,
          sunDir: cloudSunDir,
          sunColor: cloudSunCol,
          applySunTransmittance: true,
          ambientSky: ambSkyCol,
          ambientGround: ambGndCol,
          silverLiningG: cloudSilverG,
          coverage: cov,
          densityScale: dens,
          cloudType: cType,
          detailErosion: erosion,
          time: seconds,
          strength: cloudStrength,
          reset: taaReset || volCloudsNeedsReset,
          timestampWrites: timedBase
            ? {
                trace: { querySet: clock.set, beginningOfPassWriteIndex: 14 },
                reproject: { querySet: clock.set, endOfPassWriteIndex: 15 },
              }
            : undefined,
        })
        volCloudsNeedsReset = false
        volCloudsRan = true
      }

      // 4. Sync character weapon pose, prepare people (populating `me.handR`), then step combat weapons
      //    using this frame's exact right-hand transform so blades/muzzles stay locked to the figure with zero lag.
      ph?.syncWeapon(dt, v, worldRate)
      folkSeen.clear()
      const drawPeople = Boolean(folkRef && (seen.first > 0 || eagerAll) && !off.has('people') && folkRef.prepare(to, v, seconds, dynShadowActive, overlayTemporal))
      ph?.stepFight(dt, v, worldRate)

      // 5. Dynamic-object 2-cascade directional shadow maps (cars/pieces + people -> sampled in march-shade.ts).
      if (dynShadowActive && dynShadows) {
        dynShadows.beginFrame()
        dynShadows.updateView(v.eye, march.sun.s)
        const hasShadowMeshes = Boolean(fallingRef && !off.has('pieces') && fallingRef.castShadows(dynShadows, v))
        if (drawPeople && folkRef) folkRef.castShadows(dynShadows)
        const dynTiming: readonly (GPURenderPassTimestampWrites | undefined)[] | undefined = timedBase
          ? [{ querySet: clock.set, beginningOfPassWriteIndex: 12 }, { querySet: clock.set, endOfPassWriteIndex: 13 }]
          : undefined
        dynShadows.render(
          encoder,
          hasShadowMeshes && fallingRef ? (shadowPass, cascade) => fallingRef!.recordShadowMeshes(shadowPass, cascade) : undefined,
          dynTiming,
        )
        if (dynShadows.stats().active) dynShadowRan = true
      }

      // 5b. Analytic overhead catenary wire span sync + 2-cascade light-space soft shadow map (`rg16float`, sampled in march-shade.ts).
      const catenaryWanted = Boolean(catenaryWires && catenaryEnabled && !podiumActive && !indoors && march.tubeLights.darkBackdrop <= 0.01 && !isDebugOrPlain && !off.has('catenary'))
      if (catenaryWires) {
        if (catenaryWanted) {
          const wRev = overheadWiresRevision()
          if (wRev !== lastWireRev || !Number.isFinite(lastWireX) || Math.hypot(v.eye[0] - lastWireX, v.eye[2] - lastWireZ) > 320) {
            const wireRadius = phone ? 2800 : 4400
            const spans = overheadWires(v.eye[0], v.eye[2], wireRadius)
            const wAnchor: [number, number, number] = [Math.floor(v.eye[0] / 64) * 64, Math.floor(v.eye[1] / 64) * 64, Math.floor(v.eye[2] / 64) * 64]
            catenaryWires.setSpans(spans, wAnchor)
            lastWireRev = wRev
            lastWireX = v.eye[0]
            lastWireZ = v.eye[2]
          }
        }
        const marchAnchor: [number, number, number] = [Math.floor(extView.eye[0] / 64) * 64, Math.floor(extView.eye[1] / 64) * 64, Math.floor(extView.eye[2] / 64) * 64]
        const wireShadowStrength =
          catenaryWanted &&
          catenaryShadowsEnabled &&
          activeFeatures.shadows &&
          !activeFeatures.fastShade &&
          (flags & SHADOWS) !== 0 &&
          march.day > 0.05 &&
          shown.direct > 0.02 &&
          march.sun.s[1] > 0.04
            ? Math.max(0, Math.min(1, shown.direct * march.day * (1 - overcast * 0.85)))
            : 0
        lastCatenaryShadowActive = catenaryWires.renderShadows(encoder, extView.eye, march.sun.s, marchAnchor, wireShadowStrength)
      } else {
        lastCatenaryShadowActive = false
      }

      // GI's clipmap is world-space and both SVGF and ReSTIR reproject across dynamic render-scale steps via prevRenderInfo (#407).
      const giDoReset = giNeedsReset || cameraCut
      const giDoForceFull = giForceFullFrames > 0 || giDoReset
      const restirDoReset = restirNeedsReset || cameraCut
      const pillarsFrame = pillars?.beforeDraw(dt, extView, seconds, giActive, froxelFogActive)
      march.draw(
        encoder,
        to,
        extView,
        flags,
        seconds,
        timed ? { querySet: clock.set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 } : undefined,
        undefined,
        undefined,
        {
          dt,
          podiumActive,
          waterCausticsPool: pillarsFrame?.waterCausticsPool ?? null,
          jitter,
          resetHistory: taaReset || cameraCut,
          gtaoFrame: taaActive ? taaFrame : 0,
          gtaoTiming: timedBase ? { prefilter0: { querySet: clock.set, beginningOfPassWriteIndex: 6 }, denoise: { querySet: clock.set, endOfPassWriteIndex: 7 } } : undefined,
          // Blend physical sky LUT smoothly back to calibrated legacy navy night sky as dayFade -> 0.
          skyLutBlend: skyLutActive ? dayFade : 0.0,
          skySunDir: physSun,
          skyExposure,
          skyOvercast: overcast,
          aerialStrength,
          camAltKm,
          dayFade,
          volCloudsActive,
          dynShadowActive: dynShadowActive && (dynShadows?.stats().active ?? false),
          clusterActive,
          skipLocalLights: indoors,
          froxelFogActive,
          giActive,
          giReset: giDoReset,
          giSvgfReset,
          giForceFull: giDoForceFull,
          // Quality step `giHalfRate` (res-governor.ts): the cascades re-traced over 16 frames, not 8.
          giAmortizeStride: shedding('giHalfRate') ? 16 : 8,
          giFlames: flames,
          giTiming: timedPhase === 1 || timedPace
            ? {
                cascadeBegin: { querySet: clock!.set, beginningOfPassWriteIndex: 6 },
                svgfEnd: { querySet: clock!.set, endOfPassWriteIndex: 7 },
              }
            : timedPhase === 2
              ? {
                  cascadeBegin: { querySet: clock!.set, beginningOfPassWriteIndex: 6 },
                  cascadeEnd: { querySet: clock!.set, endOfPassWriteIndex: 7 },
                }
              : timedPhase === 3
                ? {
                    trace: { querySet: clock!.set, beginningOfPassWriteIndex: 6, endOfPassWriteIndex: 7 },
                    svgfBegin: { querySet: clock!.set, beginningOfPassWriteIndex: 8 },
                    svgfEnd: { querySet: clock!.set, endOfPassWriteIndex: 9 },
                  }
                : undefined,
          restirActive,
          restirReset: restirDoReset,
          restirFrame,
          restirDt: dt,
          // (ReSTIR is not timed, #255: with timestamps written on its passes, a Mac busy with other work lost the
          // device in the first frames with a lamp in view, about one boot in ten. Metal failed the frame's command buffer
          // as "Insufficient Memory", though almost nothing was held. test/sf-device-loss.mjs counts it.)
        },
      )
      gtaoRan = march.gtaoRan
      giRan = march.giRan
      restirRan = march.restirRan
      lastGiActive = giRan
      lastRestirActive = restirRan
      if (giRan) {
        giNeedsReset = false
        giSvgfReset = false
        if (giForceFullFrames > 0) giForceFullFrames--
      }
      if (restirRan) {
        restirNeedsReset = false
        restirFrame++
      }
      if (activeProbe && shaderProbeGpu) {
        march.probeShade(encoder, to, shaderProbeGpu.queryBuffer, shaderProbeGpu.worldTexView, activeProbe.scissor)
        shaderProbeGpu.copyWorldToOut(encoder)
      }
      windowed = portalDraw?.(encoder, to, v, seconds, timed ? { querySet: clock.set, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 } : undefined) === true
      const studioDarkBackdrop = march.tubeLights.darkBackdrop > 0.01
      if (!march.under) {
        if (!podiumActive && !studioDarkBackdrop && !off.has('far')) farModel.draw(encoder, to, extView)
        // Composite volumetric 3D clouds strictly behind marched geometry, farModel skyscrapers, and glass panes.
        if (!indoors && !studioDarkBackdrop && volCloudsActive && volClouds) {
          volClouds.compositeSky(encoder, {
            target: to.color,
            format: gpu.sceneFormat,
            depth: to.depth,
            farDepth: farModel.depth,
            panes: march.panes(to.allocSize ?? to.size),
            viewportSize: to.size,
            camAltKm,
            cameraForward: v.forward,
            cameraRight: v.right,
            cameraUp: v.up,
            tanHalfFovY: v.tanHalf,
            aspect,
          })
        }
        if (skyEggs && !indoors && !studioDarkBackdrop && !podiumDarkroom) skyEggs.draw(encoder, to, farModel.depth, v, seconds, farModel.portalMask)
        if (marineRef && !froxelFogActive && !studioDarkBackdrop && !podiumDarkroom) marineRef.draw(encoder, to, farModel.depth, extView, seconds)
      }
      if (waterRef && !podiumActive && !off.has('water')) waterRef.draw(encoder, to, extView, seconds)
      // Draw loose rubble before patching velocity so its depth writes get marked (2.0, 2.0), then patch far/portal/eggs/rubble BEFORE tracked dynamic overlays.
      if (rubble && !indoors && !off.has('avbd') && rubble.count > 0) { rubble.step(encoder, Math.min(dt * worldRate, 1 / 30)); rubble.drawTo(encoder, to, v) }
      if (taaActive) march.patchVelocity(encoder, to, farModel.depth)
      // Grass over the ground (#226): depth-tested into the picture with per-blade wind velocity and Halton jitter.
      if (grass && ph && !podiumActive && !indoors && !off.has('grass')) {
        grass.update(v.eye, ph.groundSample, { dt: dt * worldRate, pushPos: ph.me.feet?.at ?? null, forceRefresh: grassNeedsRefresh })
        grassNeedsRefresh = false
        grass.draw(encoder, to, v, undefined, taaActive ? march.velocityView : null, overlayTemporal)
      }
      if (!indoors && !off.has('carplay')) carplay.unit?.frame(now, seconds, v.eye)
      heroPiecesScratch.length = 0
      if (heroRenderer && fallingRef && !off.has('pieces') && !off.has('hero') && !indoors) {
        const list = fallingRef.list()
        for (let i = 0; i < list.length; i++) {
          const p = list[i]
          if (p.hero && p.cell > 0) heroPiecesScratch.push(p)
        }
      }
      const heroPieces = heroPiecesScratch
      // Awake cars' worn pieces and sleeping street cars' poses, drawn by one path (#584).
      let heroPosed: HeroPosed[] = heroPieces
      if (heroRenderer && !off.has('pieces') && !indoors && streetMeshCars.length) {
        heroPosedScratch.length = 0
        for (let i = 0; i < heroPieces.length; i++) heroPosedScratch.push(heroPieces[i])
        for (let i = 0; i < streetMeshCars.length; i++) heroPosedScratch.push(streetMeshCars[i])
        heroPosed = heroPosedScratch
      }
      // Update the tiered (64/128/256) HDR city environment reflection cubemap around the active hero vehicle (+1.2 m).
      // Skipped completely in darkroom Studio Podium mode; rolls faces while driving and warms all 6 on the first
      // frame, a cut, a weather change, a podium turntable swap, or a large probe origin jump (> 60 m). Switching
      // between adjacent street cars lets the rolling schedule re-center without a 6-face cubemap frame spike.
      let probeHero: HeroPosed | undefined
      if (podiumHost && heroPieces.length > 1) {
        probeHero = heroPieces[0]
        let bestAbs = Math.abs(probeHero.pos[0])
        for (let i = 1; i < heroPieces.length; i++) {
          const ax = Math.abs(heroPieces[i].pos[0])
          if (ax < bestAbs) { bestAbs = ax; probeHero = heroPieces[i] }
        }
      } else {
        probeHero = heroPieces[0] ?? nearestPosed(streetMeshCars, v.eye)
      }
      let probeHeroJumped = false
      if (probeHero !== undefined) {
        const px = probeHero.pos[0], py = probeHero.pos[1], pz = probeHero.pos[2]
        if (probeHero !== lastProbeHero) {
          if (podiumHost || !Number.isFinite(lastProbePosX)) {
            probeHeroJumped = true
          } else {
            const dx = px - lastProbePosX, dy = py - lastProbePosY, dz = pz - lastProbePosZ
            probeHeroJumped = dx * dx + dy * dy + dz * dz > 600 * 600
          }
          lastProbeHero = probeHero
        }
        lastProbePosX = px; lastProbePosY = py; lastProbePosZ = pz
      }
      const envProbeNow = probeHero !== undefined && !podiumDarkroom && !isDebugOrPlain && !off.has('envProbe')
        ? march.updateEnvProbe(encoder, probeHero.pos, {
            cameraCut: cameraCut || taaReset || probeHeroJumped,
            fog: fogLvl,
            shadows: (flags & SHADOWS) !== 0,
            podiumDarkroom,
          })
        : null
      const prepareHero = (target: Offscreen, camera: View, temporal?: OverlayTemporal, reflected = false) => {
        if (!heroRenderer || !heroVehicleMod || !heroPosed.length) return undefined
        const { heroEyeDist, heroInstance, heroSubMeshInstances } = heroVehicleMod
        const ox = Math.floor(camera.eye[0] / 64) * 64
        const oy = Math.floor(camera.eye[1] / 64) * 64
        const oz = Math.floor(camera.eye[2] / 64) * 64
        const origin: [number, number, number] = [ox, oy, oz]
        const local: View = {
          eye: [camera.eye[0] - ox, camera.eye[1] - oy, camera.eye[2] - oz],
          forward: camera.forward, right: camera.right, up: camera.up, tanHalf: camera.tanHalf,
        }
        const aspect = target.size[0] / target.size[1]
        const tanY = camera.tanHalf, tanX = tanY * aspect
        const fx = camera.forward[0], fy = camera.forward[1], fz = camera.forward[2]
        const ux = camera.up[0], uy = camera.up[1], uz = camera.up[2]
        const rx = camera.right[0], ry = camera.right[1], rz = camera.right[2]
        const ex = camera.eye[0], ey = camera.eye[1], ez = camera.eye[2]
        // The rider's own car shows its cabin assemblies from inside regardless of distance LOD (#584).
        const riddenAt = ph?.alive.inside && ph.alive.riding !== null ? ph.alive.where(ph.alive.riding)?.at : undefined
        type Inst = NonNullable<ReturnType<typeof heroInstance>>
        const entries: { instance: Inst; depth: number; dist: number }[] = []
        for (let i = 0; i < heroPosed.length; i++) {
          const p = heroPosed[i]
          const bs = p.born.size
          const radius = Math.hypot(bs[0], bs[1], bs[2]) * p.cell
          const dx = p.pos[0] - ex, dy = p.pos[1] - ey, dz = p.pos[2] - ez
          const depth = dx * fx + dy * fy + dz * fz
          const posDepth = depth > 0 ? depth : 0
          const pad = radius * 2
          if (depth + radius < NEAR || depth - radius > FAR
              || Math.abs(dx * ux + dy * uy + dz * uz) > posDepth * tanY + pad
              || Math.abs(dx * rx + dy * ry + dz * rz) > posDepth * tanX + pad) continue
          // An intact car seen from outside at HERO_LOD1_DIST or more draws its coarse far exterior alone (#584);
          // both calls get the same distance so the exterior and its sub-meshes agree.
          const insideCabin = riddenAt !== undefined && Math.hypot(p.pos[0] - riddenAt[0], p.pos[1] - riddenAt[1], p.pos[2] - riddenAt[2]) < radius
          const cameraDistCells = heroEyeDist(p, camera.eye)
          const instance = heroInstance(p, origin, { cameraDistCells, insideCabin })
          if (!instance) continue
          entries.push({ instance, depth, dist: cameraDistCells })
          // Independent sub-mesh buffers (cockpit, engine bay, bolt-ons) ride the same pose and depth (#584).
          const subs = heroSubMeshInstances(p, origin, { eye: camera.eye, cameraDistCells, insideCabin })
          for (let j = 0; j < subs.length; j++) entries.push({ instance: subs[j], depth, dist: cameraDistCells })
        }
        if (!entries.length) return undefined
        entries.sort((a, b) => b.depth - a.depth)
        // Each hero with see-through glass costs two copies of the target and two passes (`recordHeroGlass`): with the
        // street's cars drawn as meshes, only the nearest `heroGlassMax` keep it and the rest draw dark smoked panes.
        // The same rule for an awake car and a sleeping one, so waking changes nothing (#584).
        if (streetMeshOn()) {
          let glassyCount = 0
          for (let i = 0; i < entries.length; i++) if (!entries[i].instance.opaqueGlass) glassyCount++
          if (glassyCount > HERO_GLASS_MAX) {
            const glassy: { instance: Inst; dist: number }[] = []
            for (let i = 0; i < entries.length; i++) if (!entries[i].instance.opaqueGlass) glassy.push(entries[i])
            glassy.sort((a, b) => a.dist - b.dist)
            heroGlassSkinSet.clear()
            for (let i = 0; i < HERO_GLASS_MAX; i++) heroGlassSkinSet.add(glassy[i].instance.skin as unknown as object)
            for (let i = 0; i < entries.length; i++) {
              const inst = entries[i].instance
              if (!inst.opaqueGlass && !heroGlassSkinSet.has(inst.skin as unknown as object)) {
                entries[i].instance = { ...inst, opaqueGlass: true }
              }
            }
          }
        }
        const flatInstances: Inst[] = new Array(entries.length)
        const glassSkins: Inst['skin'][] = []
        for (let i = 0; i < entries.length; i++) {
          const inst = entries[i].instance
          flatInstances[i] = inst
          if (!inst.opaqueGlass) glassSkins.push(inst.skin)
        }
        const prevView = temporal?.prevView
        const prevLocal: View | undefined = prevView
          ? { eye: [prevView.eye[0] - ox, prevView.eye[1] - oy, prevView.eye[2] - oz], forward: prevView.forward, right: prevView.right, up: prevView.up, tanHalf: prevView.tanHalf }
          : undefined
        const frame = heroRenderer.prepare({
          vp: viewProjection(local, aspect, NEAR, FAR), eye: local.eye, origin,
          sun: [march.sun.s[0], march.sun.s[1], march.sun.s[2], reflected ? 0 : 1], sunColour: march.overlaySun, ambient: march.overlayAmbient,
          lampPhases, localLightOffset: [ox - Math.floor(v.eye[0]/SIDE)*SIDE, oy - Math.floor(v.eye[1]/SIDE)*SIDE, oz - Math.floor(v.eye[2]/SIDE)*SIDE],
          lighting: { globals: march.globals, sunMap: march.sun.all, localLights: march.localLights.buffer, reflected },
          sky: skyLutActive && skyLut ? { lut: skyLut, sun: physSun, exposure: skyExposure, blend: dayFade * (1 - .90 * overcast) } : undefined,
          envProbe: envProbeNow ? { texture: envProbeNow.texture, sampler: envProbeNow.sampler, weight: 1, maxMip: envProbeNow.maxMip, exposureScale: 1, softboxGain: 1 } : undefined,
          clipBelowY: reflected ? march.tubeLights.stageCenter[1] - oy : undefined,
          tubeAnchor: [0, 0, 0], tubeLights: march.tubeLights.buffer, knobs: march.knobs.buffer,
        }, { width: target.size[0], height: target.size[1], format: target.format }, {
          ndcJitter: temporal?.ndcJitter ?? [0, 0], writeVelocity: temporal?.writeVelocity ?? false,
          prevVP: prevLocal ? viewProjection(prevLocal, temporal!.prevAspect, NEAR, FAR) : undefined,
          previousOrigin: origin, cameraCut: taaReset, main: !reflected,
        }, flatInstances, fallingRef?.debugView ?? 'beauty')
        // Coarse far skins draw opaque glass (`opaqueGlass`): no behind-pane copy and no hero-glass pass for them.
        return { frame, glassSkins }
      }
      const recordHeroGlass = (enc: GPUCommandEncoder, target: Offscreen, prepared: NonNullable<ReturnType<typeof prepareHero>>, reflected: boolean) => {
        for (let index = 0; index < prepared.glassSkins.length; index++) {
          const skin = prepared.glassSkins[index]
          heroGlassSkinSet.clear()
          heroGlassSkinSet.add(skin)
          for (let si = 0; si < 2; si++) {
            const side = heroGlassSides[si]
            const copy = heroSceneCopy(enc, target, reflected, !reflected && activeProbe ? 2 * index + side - 1 : 0)
            const colours: GPURenderPassColorAttachment[] = !reflected && taaActive
              ? [{ view: target.color, loadOp: 'load', storeOp: 'store' }, { view: march.velocityView, loadOp: 'load', storeOp: 'store' }]
              : [{ view: target.color, loadOp: 'load', storeOp: 'store' }]
            const pass = enc.beginRenderPass({ label: 'hero-glass', colorAttachments: colours,
              depthStencilAttachment: { view: target.depth, depthLoadOp: 'load', depthStoreOp: 'store' } })
            pass.setViewport(0, 0, target.size[0], target.size[1], 0, 1)
            prepared.frame.recordGlass(pass, copy, heroGlassSkinSet as unknown as ReadonlySet<typeof skin>, side)
            pass.end()
          }
        }
      }
      // Real-time planar wet-floor Studio Podium reflection (#630): render reflected vehicle (pieces + wheels) into a
      // half-res HDR target with an exact det=+1 Y-mirrored camera BEFORE main overlay prepare(), then composite onto
      // the wet concrete floor inside overlay-tbdr so the real car occludes its reflection cleanly.
      let drawPodiumRefl = false
      if (podiumActive && podiumRefl && fallingRef && carWheelsRef && !indoors && !off.has('pieces') && march.tubeLights.floorGloss > 0.2 && (fallingRef.count > 0 || carWheelsRef.count > 0 || heroPieces.length > 0)) {
        const floorY = march.tubeLights.stageCenter[1]
        if (v.eye[1] > floorY + 0.5) {
          const reflView = podiumRefl.mirrorView(v, floorY)
          const reflTarget = podiumRefl.acquireTarget(to.size, heroPieces.length > 0)
          const rAx = Math.floor(reflView.eye[0] / 64) * 64
          const rAy = Math.floor(reflView.eye[1] / 64) * 64
          const rAz = Math.floor(reflView.eye[2] / 64) * 64
          march.tubeLights.upload(rAx, rAy, rAz)
          const rw = !off.has('wheels') && carWheelsRef.prepare(reflTarget, reflView, undefined, false)
          const rp = fallingRef.prepare(reflTarget, reflView, march.sun.s, (flags & MIRRORS) !== 0, undefined, undefined, undefined, false)
          const reflected = prepareHero(reflTarget, reflView, undefined, true)
          if (rw || rp || reflected) {
            const reflEnc = device.createCommandEncoder({ label: 'podium-refl' })
            const rpass = reflEnc.beginRenderPass({
              label: 'podium-refl-scene',
              colorAttachments: [{ view: reflTarget.color, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
              depthStencilAttachment: { view: reflTarget.depth, depthLoadOp: 'clear', depthClearValue: 1, depthStoreOp: 'store' },
            })
            rpass.setViewport(0, 0, reflTarget.size[0], reflTarget.size[1], 0, 1)
            rpass.setScissorRect(0, 0, reflTarget.size[0], reflTarget.size[1])
            if (rw) carWheelsRef.record(rpass)
            if (rp) fallingRef.record(rpass)
            reflected?.frame.recordOpaque(rpass)
            if (rp) fallingRef.recordGlass(rpass)
            rpass.end()
            if (reflected) recordHeroGlass(reflEnc, reflTarget, reflected, true)
            device.queue.submit([reflEnc.finish()])
            reflected?.frame.submitted()
            drawPodiumRefl = podiumRefl.prepareComposite(
              to.size,
              v,
              march.tubeLights.stageCenter,
              march.tubeLights.fadeRadius,
              march.tubeLights.floorGloss,
              march.tubeLights.darkBackdrop,
              overlayTemporal,
              march.knobs.values.podiumReflGain,
              march.knobs.values.podiumReflBlur,
            )
          }
          // Restore main camera's anchor-relative tube lights before the main encoder submits.
          march.tubeLights.upload(Math.floor(v.eye[0] / 64) * 64, Math.floor(v.eye[1] / 64) * 64, Math.floor(v.eye[2] / 64) * 64)
        }
      }
      // Shared TBDR overlay pass (#165): run all CPU prep, queue.writeBuffer uploads, and crumbs-compute BEFORE
      // beginning ONE shared GPURenderPassEncoder over (to.color, to.depth) (plus velocityView when TSR is active).
      const shadeLight = Math.max(march.day, march.tubeLights.active ? 0.94 : 0.52)
      const drawShade = Boolean(shadeRef && ph && !indoors && !off.has('under') && (ph.alive.things.length > 0 || ph.alive.chunks().length > 0) && shadeRef.prepare(to, v, ph.shades(), ph.groundUnder, shadeLight, march.sun.s, overlayTemporal, march.knobs.values.contactShadowStrength, march.knobs.values.scorchGain))
      const drawTracks = Boolean(roadTracksRef && ph && !indoors && !off.has('under') && roadTracksRef.prepare(to, v, ph.groundUnder, overlayTemporal))
      const drawWheels = Boolean(carWheelsRef && !indoors && !off.has('wheels') && carWheelsRef.prepare(to, v, overlayTemporal))
      const drawPieces = Boolean(fallingRef && !off.has('pieces') && fallingRef.prepare(to, v, march.sun.s, (flags & MIRRORS) !== 0, undefined, indoors ? 3800 : undefined, overlayTemporal))
      const mainHero = prepareHero(to, v, overlayTemporal)
      heroFrame = mainHero?.frame
      const drawCarplay = () => carplay.unit?.draw(encoder, to, v, seconds, march.day, Math.max(march.rain, march.cloud, 0.2 * march.fog), farModel.depth, taaActive ? march.velocityView : null, overlayTemporal)
      const drawSigns = !podiumActive && !indoors && !off.has('signs') && (neighborhood?.prepareSigns(to, v, march.sun.s, march.day, Math.max(march.rain, march.cloud, 0.2 * march.fog), farModel.depth, overlayTemporal) ?? false)
      const drawWalkInSigns = !podiumActive && !indoors && !off.has('signs') && (walkInSys?.prepareSigns(to, v, march.sun.s, march.day, Math.max(march.rain, march.cloud, 0.2 * march.fog), overlayTemporal) ?? false)
      const drawInteriorSigns = !podiumActive && !off.has('signs') && (interiorSys?.prepareSigns(to, v, march.sun.s, march.day, Math.max(march.rain, march.cloud, 0.2 * march.fog), overlayTemporal) ?? false)
      let drawCrumbs = false
      if (debrisRef && (seen.first > 0 || eagerAll) && !indoors && !off.has('crumbs')) {
        // (crumbs and sparks bounce off what the picture shows, #166)
        debrisRef.setDepthSource(off.has('crumbdepth') ? null : to.depth)
        debrisRef.defer(overlayTemporal)
        debrisRef.draw(encoder, to, v, overlayTemporal)
        drawCrumbs = debrisRef.ready
      }
      const drawTubes = !indoors && march.tubeLights.prepare(to.size, v, overlayTemporal)
      // A race's checkpoint beacons (#704): added light, depth-tested against the world, no depth written.
      const drawBeacons = !indoors && !off.has('beacons') && (racing?.prepareBeacons(to, v, overlayTemporal) ?? false)
      // Analytic overhead catenary wires (#836): thin screen-space AA ribbons in linear HDR before froxel fog & TAA.
      let drawWires = false
      if (catenaryWanted && catenaryWires && catenaryWires.count > 0) {
        const sunC = march.overlaySun
        const ambC = march.overlayAmbient
        const horC = march.overlayHorizon
        const fogC = march.overlayFogTint
        const fogMix = Math.min(1, fogLvl * 1.15 + march.rain * 0.55 + march.cloud * 0.35)
        const gMix = goldenHaze * (1 - fogMix)
        // Ground distant wire haze in shaded ambient + damped horizon/fog so wires never glow brighter than shadowed streets behind them (`froxelFog` also runs after `overlay-tbdr`).
        const hScale = 0.24 + 0.20 * fogMix
        const hazeColor: [number, number, number] = [
          ambC[0] * 0.32 + (horC[0] + (fogC[0] - horC[0]) * fogMix) * hScale + gMix * 0.14,
          ambC[1] * 0.32 + (horC[1] + (fogC[1] - horC[1]) * fogMix) * hScale + gMix * 0.07,
          ambC[2] * 0.32 + (horC[2] + (fogC[2] - horC[2]) * fogMix) * hScale - gMix * 0.03,
        ]
        const hazeNear = fogLvl > 0.45 ? 240 : 360
        const hazeDensity = 0.00007 * aerialStrength + gMix * 0.00010 + fogLvl * 0.00042 + march.rain * 0.00022
        drawWires = catenaryWires.prepare(to, v, {
          sunDir: march.sun.s,
          sunColor: [sunC[0], sunC[1], sunC[2]],
          ambientColor: [ambC[0], ambC[1], ambC[2]],
          hazeColor,
          hazeDensity,
          hazeNear,
          day: march.day,
          goldenLow: shown.low * march.day * shown.direct * (1 - fogMix * 0.85),
          fadeStart: phone ? 1100 : 1500,
          maxDist: phone ? 1900 : 2750,
        }, farModel.depth, overlayTemporal)
      }
      lastCatenaryActive = drawWires
      const overlayMask = (drawShade ? 1 : 0) | (drawTracks ? 2 : 0) | (drawWheels ? 4 : 0) | (drawPieces ? 8 : 0) | ((drawSigns || drawWalkInSigns || drawInteriorSigns) ? 16 : 0) | (drawPeople ? 32 : 0) | (drawCrumbs ? 64 : 0) | (drawTubes ? 128 : 0) | (drawPodiumRefl ? 256 : 0) | (mainHero ? 512 : 0) | (drawBeacons ? 1024 : 0) | (drawWires ? 2048 : 0)
      overlayPasses.mask = overlayMask
      overlayPasses.merged = (drawShade ? 1 : 0) + (drawTracks ? 1 : 0) + (drawWheels ? 1 : 0) + (drawPieces ? 1 : 0) + ((drawSigns || drawWalkInSigns || drawInteriorSigns) ? 1 : 0) + (drawPeople ? 1 : 0) + (drawCrumbs ? 1 : 0) + (drawTubes ? 1 : 0) + (drawPodiumRefl ? 1 : 0) + (drawBeacons ? 1 : 0) + (drawWires ? 1 : 0)
      overlayPasses.passes = (overlayMask ? 1 : 0) + 2 * (mainHero?.glassSkins.length ?? 0) + (mainHero && drawPieces ? 1 : 0) + (mainHero && taaActive ? 1 : 0)
      if (overlayMask) {
        if (indoors) {
          // Clear street-level world glass panes so exterior buildings never tint interior walls or NPCs via behindPane().
          encoder.beginRenderPass({
            label: 'clear-world-panes-indoors',
            colorAttachments: [{ view: march.panes(to.allocSize ?? to.size), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
          }).end()
        }
        paceRan(PACE_GPU_PIECES_HERO)
        const pass = encoder.beginRenderPass({
          label: 'overlay-tbdr',
          colorAttachments: taaActive
            ? [{ view: to.color, loadOp: 'load', storeOp: 'store' }, { view: march.velocityView, loadOp: 'load', storeOp: 'store' }]
            : [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
          // Indoors, the exterior street backdrop was rendered at ground level into to.color; clear depth so the room
          // geometry at y = 420 m always renders cleanly over it and reveals the street only through storefront glass.
          depthStencilAttachment: { view: to.depth, depthLoadOp: indoors ? 'clear' : 'load', depthClearValue: 1, depthStoreOp: 'store' },
        })
        pass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
        pass.setScissorRect(0, 0, to.size[0], to.size[1])
        if (drawPodiumRefl && podiumRefl) podiumRefl.recordComposite(pass)
        if (drawShade && shadeRef) shadeRef.record(pass)
        if (drawTracks && roadTracksRef) roadTracksRef.record(pass)
        if (drawWheels && carWheelsRef) carWheelsRef.record(pass)
        if (drawPieces && fallingRef) { fallingRef.record(pass); drewPieces = true }
        heroFrame?.recordOpaque(pass)
        if (drawSigns) neighborhood!.recordSigns(pass)
        if (drawWalkInSigns) walkInSys!.recordSigns(pass)
        if (drawInteriorSigns) interiorSys!.recordSigns(pass)
        if (drawPeople && folkRef) folkRef.record(pass)
        if (drawWires) catenaryWires!.record(pass)
        if (drawCrumbs && debrisRef) debrisRef.record(pass)
        if (drawTubes) march.tubeLights.record(pass)
        if (drawBeacons) racing?.recordBeacons(pass)
        // The glass last of all: it lays its nearest pane's depth, and whoever is behind it (the driver) is seen through it.
        if (!mainHero && drawPieces && fallingRef) fallingRef.recordGlass(pass)
        pass.end()
        if (mainHero) {
          if (!off.has('carplay')) drawCarplay()
          recordHeroGlass(encoder, to, mainHero, false)
          if (drawPieces && fallingRef) {
            const glass = encoder.beginRenderPass({ label: 'overlay-voxel-glass',
              colorAttachments: taaActive
                ? [{ view: to.color, loadOp: 'load', storeOp: 'store' }, { view: march.velocityView, loadOp: 'load', storeOp: 'store' }]
                : [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
              depthStencilAttachment: { view: to.depth, depthLoadOp: 'load', depthStoreOp: 'store' } })
            glass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
            fallingRef.recordGlass(glass)
            glass.end()
          }
          if (taaActive) {
            const aux = encoder.beginRenderPass({ label: 'hero-surface-aux',
              colorAttachments: [{ view: march.surfaceAuxView, loadOp: 'load', storeOp: 'store' }],
              depthStencilAttachment: { view: to.depth, depthReadOnly: true } })
            aux.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
            mainHero.frame.recordAux(aux)
            aux.end()
          }
        }
        // On-demand scissored workbench shader probe pass reading final `to.depth` explicitly so occluded interior faces
        // can never overwrite frontmost visible surface samples regardless of driver early-Z behavior (#584).
        if (activeProbe && shaderProbeGpu && (drawShade || drawPieces || heroFrame)) {
          const probePass = encoder.beginRenderPass({
            label: 'workbench-shader-probe',
            colorAttachments: [{ view: to.color, loadOp: 'load', storeOp: 'store' }],
          })
          probePass.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
          probePass.setScissorRect(activeProbe.scissor[0], activeProbe.scissor[1], activeProbe.scissor[2], activeProbe.scissor[3])
          if (drawShade && shadeRef) shadeRef.probe(probePass, shaderProbeGpu.queryBuffer, shaderProbeGpu.outBuffer, to.depth)
          if (drawPieces && fallingRef) {
            fallingRef.probeSolid(probePass, shaderProbeGpu.queryBuffer, shaderProbeGpu.outBuffer, to.depth)
            fallingRef.probeGlass(probePass, shaderProbeGpu.queryBuffer, shaderProbeGpu.outBuffer, to.depth)
          }
          probePass.end()
          if (heroFrame) {
            const heroProbe = encoder.beginRenderPass({ label: 'hero-shader-probe',
              colorAttachments: [{ view: march.surfaceAuxView, loadOp: 'load', storeOp: 'store' }] })
            heroProbe.setViewport(0, 0, to.size[0], to.size[1], 0, 1)
            heroFrame.recordProbe(heroProbe, shaderProbeGpu, to.depth, activeProbe.scissor)
            heroProbe.end()
          }
        }
      }
      if (!mainHero && !indoors && !off.has('pieces') && !off.has('carplay')) drawCarplay()
      if (smokeRef) {
        smokeRef.billowsEnabled = billowsAsked && !off.has('billows')
        // Smoke, steam and flames are effects, not surfaces: the material, normal and other debug views leave them out (#584).
        if (!indoors && !off.has('puffs') && (fallingRef?.debugView ?? 'beauty') === 'beauty') smokeRef.draw(encoder, to, v, taaActive ? march.velocityView : null, overlayTemporal)
      }
      if (combat && !off.has('combat')) combat.draw(encoder, to, v, seconds)

      // 6. 3D Froxel Volumetric Fog & Clear-Day Golden-Hour Haze (composited onto linear HDR BEFORE TAA & bloom).
      if (froxelFogActive && froxelFog && !studioDarkBackdrop) {
        march.localLights.feedFroxel(froxelFog, 64)
        const cloudMist = Math.max(0, march.cloud - 0.15)
        const weatherBlend = Math.min(1, fogLvl * 2.5 + march.rain * 2.0 + cloudMist * 2.0)
        const clearGolden = goldenHaze * (1 - weatherBlend)
        const baseDens = fogLvl * (0.00095 + 0.00145 * fogLvl) + march.rain * 0.00075 + cloudMist * 0.00025 + clearGolden * 0.000032
        const heightDens = fogLvl * (0.0049 + 0.0048 * fogLvl) + march.rain * 0.0014 + cloudMist * 0.00045 + clearGolden * 0.00014
        // Push fog onset past the immediate foreground (13 m in dense coastal fog, 19 m in light mist, 16 m in golden haze) so the
        // hero vehicle stays razor-crisp while mid-ground SF city blocks dissolve smoothly into atmospheric depth.
        const nearDist = fogLvl > 0.45 ? Math.round(190 - 65 * Math.min(1, (fogLvl - 0.45) / 0.45)) : (fogLvl > 0.05 ? 190 : (clearGolden > 0.04 ? 160 : 110))
        const wNoise = fogLvl > 0.05 ? 0.65 : (march.rain > 0.05 ? 0.52 : (weatherBlend > 0.05 ? 0.32 : 0.12))
        // froxel-fog.ts multiplies ambientSky/ambientGround by INV_4PI (1 / 12.566): the day's ambient is scaled by 4*PI
        // for cool coastal mist, while night fog stays moody, dark navy (unscaled). Day and night were switched at
        // day = 0.03, a step of about x17 (#407): they are now blended through twilight, the ambient geometrically so
        // that each moment of dawn is the same small ratio brighter than the one before.
        const FOUR_PI = 12.5663706
        const fogDayT = Math.max(0, Math.min(1, twilight / 0.5))
        const fogDayBlend = fogDayT * fogDayT * (3 - 2 * fogDayT)
        const geo = (night: number, dayLevel: number) => night * Math.pow(Math.max(dayLevel, 1e-6) / night, fogDayT)
        const sunVis = Math.max(0, (1.0 - fogLvl * 0.85) * (1.0 - march.rain * 0.55) * (1.0 - march.cloud * 0.35))
        const sunAniso = (0.65 - 0.12 * clearGolden) * (1.0 - fogLvl) + 0.25 * fogLvl
        const sunMul = march.day * shown.direct * (1.0 - fogLvl * 0.65) * (1.0 - march.rain * 0.45) * (1.0 - march.cloud * 0.30)
        const lowMix = shown.low * (1.0 - fogLvl * 0.85)
        const daySunR = ((3.4 + 1.55 * lowMix) * (1.0 - fogLvl) + 2.2 * 0.84 * fogLvl) * sunMul
        const daySunG = ((3.4 - 0.55 * lowMix) * (1.0 - fogLvl) + 2.2 * 0.88 * fogLvl) * sunMul
        const daySunB = ((3.4 - 1.85 * lowMix) * (1.0 - fogLvl) + 2.2 * 0.95 * fogLvl) * sunMul
        const nightSunR = 0.055 * march.moon.light
        const nightSunG = 0.075 * march.moon.light
        const nightSunB = 0.13 * march.moon.light
        const fSunCol: [number, number, number] = [
          nightSunR + (daySunR - nightSunR) * fogDayBlend,
          nightSunG + (daySunG - nightSunG) * fogDayBlend,
          nightSunB + (daySunB - nightSunB) * fogDayBlend,
        ]
        const dayLit = 0.16 + 0.84 * twilight
        const rainDim = 1.0 - 0.24 * march.rain
        // Clear golden-hour air ambient in-scatter stays warm-neutral (B/R <= 1.0) so distant shaded roads
        // never accumulate a blue haze cast when looking away from the low sun (#810).
        const coolSkyR = (0.66 * (1.0 - fogLvl) + 0.84 * fogLvl) * dayLit * rainDim * FOUR_PI * (1 - 0.16 * clearGolden)
        const coolSkyG = (0.72 * (1.0 - fogLvl) + 0.88 * fogLvl) * dayLit * rainDim * FOUR_PI * (1 - 0.24 * clearGolden)
        const coolSkyB = (0.80 * (1.0 - fogLvl) + 0.95 * fogLvl) * dayLit * rainDim * FOUR_PI * (1 - 0.34 * clearGolden)
        const fAmbSky: [number, number, number] = [geo(0.09, coolSkyR), geo(0.12, coolSkyG), geo(0.21, coolSkyB)]
        const fAmbGnd: [number, number, number] = [
          geo(0.08, coolSkyR * (0.78 + 0.35 * clearGolden)),
          geo(0.09, coolSkyG * (0.79 + 0.18 * clearGolden)),
          geo(0.13, coolSkyB * (0.81 - 0.14 * clearGolden)),
        ]
        const fAlbedo: [number, number, number] = [
          0.92 + 0.08 * clearGolden,
          0.94 - 0.02 * clearGolden,
          0.97 - 0.18 * clearGolden,
        ]
        const fogSkyWeight = Math.min(1, Math.max(0, fogLvl * 1.15 + march.rain * 0.65 + cloudMist * 0.45))
        // Quality step `fogHalfRate` (res-governor.ts): the volume is refreshed every other frame and composited every
        // frame; its temporal blend carries the frame between (a reset always refreshes).
        const fogRefresh = froxelFogNeedsReset || taaReset || !shedding('fogHalfRate') || fogCarried >= 1
        if (!fogRefresh) { fogCarried++; fogCarriedDt += dt }
        if (fogRefresh) march.updateFroxelFog(encoder, {
          view: v,
          aspect,
          time: seconds,
          nearDist,
          maxDist: 6000,
          baseDensity: baseDens,
          heightDensity: heightDens,
          heightBase: 0,
          heightTop: fogLvl < 0.05 && clearGolden > 0.04 ? 1050 : 1200,
          heightFalloff: fogLvl < 0.05 && clearGolden > 0.04 ? 300 : 360,
          noiseAmount: wNoise,
          albedo: fAlbedo,
          extinctionScale: 1.0,
          sunDir: march.sun.s,
          sunColor: fSunCol,
          sunAnisotropy: sunAniso,
          sunVisibility: sunVis,
          ambientSky: fAmbSky,
          ambientGround: fAmbGnd,
          temporalAlpha: 0.10,
          dt: dt + fogCarriedDt,
          temporalJitter: true,
          reset: taaReset || froxelFogNeedsReset,
          injectTimestampWrites: timedBase || timedPace ? { querySet: clock.set, beginningOfPassWriteIndex: 16 } : undefined,
          integrateTimestampWrites: timedBase || timedPace ? { querySet: clock.set, endOfPassWriteIndex: 17 } : undefined,
        })
        if (fogRefresh) { froxelFogNeedsReset = false; fogCarried = 0; fogCarriedDt = 0 }
        // In 1:1 TSR Native with depth history + surfaceAux, composite froxel fog onto TSR's post-remodulate output
        // so TSR accumulates clean albedo-demodulated irradiance even while volumetric fog is active.
        const deferFroxelAfterTaa = upscaleActive && !!taaPass && upscaleMode === 'tsr' && to.size[0] === canvas.width && to.size[1] === canvas.height && Boolean(march.vis0View && march.vis1View && march.surfaceAuxView) && taaPass.stats().depthHistory && !activeProbe
        if (deferFroxelAfterTaa) {
          deferredFroxelSkyWeight = fogSkyWeight
        } else {
          froxelFog.apply(encoder, {
            target: to.color,
            format: gpu.sceneFormat,
            depth: to.depth,
            farDepth: farModel.depth,
            viewportSize: to.size,
            skyWeight: fogSkyWeight,
          })
        }
        // (Timed only when refreshed: a carried frame writes no froxel stamps.)
        froxelFogRan = fogRefresh
      }

      // What the engine's plugins draw (plugins.ts `passes`): after the world and whoever is in it, before the wand's marker.
      if (!podiumActive) pluginDraws.draw(encoder, to, v, seconds)
      staffRef?.draw(encoder, to, v, seconds)
      if (activeProbe && shaderProbeGpu) {
        shaderProbeGpu.captureHdr(encoder, to.color)
        shaderProbeGpu.copyForReadback(encoder)
      }
    }
    // The Cleave's seam and point and time's motes, over everything; then what they do to the whole picture (glow.ts).
    const fxNow = ph ? ph.drawSpells(encoder, to, v, (now - started) / 1000) : null
    let blitSrc: GlowSource = to
    if (upscaleActive && taaPass) {
      paceRan(PACE_GPU_POST_FX)
      const resolvedView = taaPass.resolve(
        encoder,
        {
          color: to.color,
          depth: to.depth,
          velocity: march.velocityView,
          vis0: march.vis0View,
          vis1: march.vis1View,
          surfaceAux: march.surfaceAuxView,
          disableDemod: lastFroxelFogActive && deferredFroxelSkyWeight === null,
          renderSize: to.size,
          allocSize: to.allocSize,
          outputSize: [canvas.width, canvas.height],
          jitter,
          reset: taaReset,
          dt,
          sharpness: taaSharpness,
          mode: upscaleMode === 'easu' ? 'easu' : 'tsr',
        },
        timedBase || timedPace ? { querySet: clock.set, beginningOfPassWriteIndex: 8, endOfPassWriteIndex: 9 } : undefined,
      )
      if (deferredFroxelSkyWeight !== null && froxelFog) {
        froxelFog.apply(encoder, {
          target: resolvedView,
          format: 'rgba16float',
          depth: to.depth,
          farDepth: farModel.depth,
          viewportSize: [canvas.width, canvas.height],
          skyWeight: deferredFroxelSkyWeight,
        })
      }
      const cap = taaPass.stats().capacity
      taaGlowSrc.texture = taaPass.texture
      taaGlowSrc.color = resolvedView
      taaGlowSrc.size[0] = canvas.width; taaGlowSrc.size[1] = canvas.height
      taaGlowSrc.allocSize[0] = cap[0]; taaGlowSrc.allocSize[1] = cap[1]
      taaGlowSrc.bloomSize[0] = to.size[0]; taaGlowSrc.bloomSize[1] = to.size[1]
      taaGlowSrc.bloomAllocSize[0] = to.allocSize[0]; taaGlowSrc.bloomAllocSize[1] = to.allocSize[1]
      blitSrc = pillars ? pillars.applyFrameInterp(encoder, taaGlowSrc, to.size, to.allocSize, [canvas.width, canvas.height], taaReset) : taaGlowSrc
      taaRan = true
      if (taaActive) taaFrame++
      taaNeedsReset = false
    } else {
      taaMs = 0
    }
    taaWasActive = taaActive
    taaPrevEye = v.eye; taaPrevFwd = v.forward; taaPrevTanHalf = v.tanHalf
    taaPrevFlags = flags; taaPrevMaps = march.maps; taaPrevUnder = march.under
    if (indoors || pose.y > SPACE) {
      prevOverlayValid = false
    } else {
      prevOverlayEye[0] = v.eye[0]; prevOverlayEye[1] = v.eye[1]; prevOverlayEye[2] = v.eye[2]
      prevOverlayFwd[0] = v.forward[0]; prevOverlayFwd[1] = v.forward[1]; prevOverlayFwd[2] = v.forward[2]
      prevOverlayRight[0] = v.right[0]; prevOverlayRight[1] = v.right[1]; prevOverlayRight[2] = v.right[2]
      prevOverlayUp[0] = v.up[0]; prevOverlayUp[1] = v.up[1]; prevOverlayUp[2] = v.up[2]
      prevOverlayView.tanHalf = v.tanHalf
      prevOverlayAspect = to.size[0] / Math.max(1, to.size[1])
      prevOverlayValid = true
    }
    easeMood(Math.min(resting ? gap : frameMs, 100) / 1000, grade)
    const texBegan = performance.now()
    let backbufferView: GPUTextureView
    try {
      backbufferView = context.getCurrentTexture().createView()
    } catch {
      context.configure({ device, format: gpu.format, alphaMode: portalAlpha ? 'premultiplied' : 'opaque' })
      backbufferView = context.getCurrentTexture().createView()
    }
    const texMs = performance.now() - texBegan
    const portalMask = portalAlpha && march.screen.portal && march.screen.up > 0 && farModel.portalMask
      ? {
          view: farModel.portalMask,
          uvMax: [to.size[0] / to.allocSize[0], to.size[1] / to.allocSize[1]] as const,
          uvClamp: [Math.max(0.5 / to.allocSize[0], (to.size[0] - 0.5) / to.allocSize[0]), Math.max(0.5 / to.allocSize[1], (to.size[1] - 0.5) / to.allocSize[1])] as const,
        }
      : null
    if (!off.has('glow')) blit(encoder, blitSrc, backbufferView, indoors || march.under || pose.y > SPACE ? 0 : march.rain * (0.35 + 0.65 * march.day) * (ph?.alive.inside ? 0.45 : 1), rainTime, march.under ? [1.25, 0.35] : realmLook.grade ?? grade, march.under || pose.y > SPACE ? 0 : 1 - march.day, realmLook.tint, driveEnergy, driveDrift, fxNow, fxNow ? to.depth : null, portalMask, pillars?.glowLookForFrame((now - started) / 1000) ?? null, march.day, worldRate, shown.low)
    if (timed) { encoder.resolveQuerySet(clock.set, 0, 18, clock.resolved, 0); encoder.copyBufferToBuffer(clock.resolved, 0, clock.read, 0, 144) }
    const subBegan = performance.now()
    device.queue.submit([encoder.finish()])
    if (clock) {
      // Piggyback on the existing timestamp-readback `mapAsync` fence with zero extra `onSubmittedWorkDone` IPC overhead.
      gpuInFlight = clock.busy ? Math.min(4, gpuInFlight + 1) : 1
    } else if (typeof device.queue.onSubmittedWorkDone === 'function') {
      const seq = ++gpuSubmitSeq
      if (!gpuFenceArmed && (frameMs > budget * 0.85 || (seq & 3) === 0)) {
        gpuFenceArmed = true
        void device.queue.onSubmittedWorkDone().then(
          () => { gpuFenceArmed = false; gpuInFlight = Math.max(0, gpuSubmitSeq - seq) },
          () => { gpuFenceArmed = false; gpuInFlight = 0 },
        )
      } else if (gpuFenceArmed) {
        gpuInFlight = Math.min(4, gpuInFlight + 1)
      }
    } else {
      gpuInFlight = 0
    }
    heroFrame?.submitted()
    if (podiumPicturePending === 'hero' && heroFrame || podiumPicturePending === 'pieces' && drewPieces) {
      podiumPicturePending = null
      void device.queue.onSubmittedWorkDone().then(() => podiumHost?.pictured(), (e) => podiumHost?.failed(e))
    }
    if (activeProbe && shaderProbeGpu) {
      const doneProbe = activeProbe
      const srgbSamples: [number, number, number][] = []
      try {
        const cw = Math.max(1, canvas.width), ch = Math.max(1, canvas.height)
        if (!probeSrgbCanvas || probeSrgbCanvas.width !== cw || probeSrgbCanvas.height !== ch) {
          probeSrgbCanvas = new OffscreenCanvas(cw, ch)
        }
        const ctx2d = probeSrgbCanvas.getContext('2d', { willReadFrequently: true })
        if (ctx2d) {
          ctx2d.drawImage(canvas, 0, 0)
          for (let i = 0; i < doneProbe.uvs.length; i++) {
            const [u, vv] = doneProbe.uvs[i]
            const sx = Math.max(0, Math.min(cw - 1, Math.floor(Math.max(0, Math.min(1, u)) * cw)))
            const sy = Math.max(0, Math.min(ch - 1, Math.floor(Math.max(0, Math.min(1, vv)) * ch)))
            const px = ctx2d.getImageData(sx, sy, 1, 1).data
            srgbSamples.push([px[0], px[1], px[2]])
          }
        }
      } catch { /* fallback zeros if canvas readback unavailable */ }
      void shaderProbeGpu.readback(doneProbe.uvs.length, srgbSamples).then(doneProbe.resolve, doneProbe.reject)
    }
    if (pose.y <= SPACE && !indoors) pillars?.afterSubmit(now, v, flags, (now - started) / 1000)
    const presentMs = texMs + (performance.now() - subBegan)
    laps.present = presentMs
    spent.present = (spent.present ?? 0) * 0.95 + presentMs * 0.05
    telemetry?.onPresented(canvas)
    // A first draw with a `march-shade` pipeline: on WebKit its Metal compiles now, on the GPU's serial queue, and can
    // hold the page for seconds; the crash box writes it at once so a tab that dies in it says so (#707).
    if (march.coldShadeDraws !== coldShadeSeen) { coldShadeSeen = march.coldShadeDraws; lastColdShadeDrawAt = now; telemetry?.event('cold_draw', { n: coldShadeSeen }) }
    lap('draw')
    over.frame(project, playedHud?.parts())
    interiorSys?.projectOverlay(project)
    walkInSys?.projectOverlay(project)
    social?.frame()
    if (timed) {
      clock.busy = true
      const sampledPhase = timedPhase
      /** The scale this frame was drawn at: the governor reads its march time per pixel, not as now. */
      const sampledScale = scale
      // The pace phase comes between two of the clock's own (probe on only); they keep their order.
      if (timedPace) clock.paceTurn = false
      else { clock.phase = giRan ? ((clock.phase + 1) & 3) : 0; clock.paceTurn = paceOn() }
      void readMappedTimestampBuffer({
        buffer: clock.read,
        device,
        isLost: () => lost,
        faults: gpu.faults,
        into: clockWordsScratch,
        onDone: () => { clock.busy = false; gpuInFlight = 0 },
        onWords: (words) => {
          if (paceFrame) paceClockWords(paceFrame, sampledPhase, words)
          const [a, b, c, d, e, f, g0, g1, t0, t1, cl0, cl1, ds0, ds1, vc0, vc1, ff0, ff1] = words
          // What a tile of the sun's maps took, from the first of this frame's beginning to the last one's end (a query
          // nothing wrote keeps what it last read: counted only where tiles were drawn). Held to what a tile can be, so
          // one wild reading (a phone's clock gives them, raw-webgpu) neither stops the maps nor floods the frame.
          if (sunDrew > 0 && f > e) sunRoom.tileMs += (Math.max(0.05, Math.min(8, Number(f - e) / 1e6 / sunDrew)) - sunRoom.tileMs) * 0.2
          if (sampledPhase === 0) {
            if (gtaoRan && g1 > g0) { const ms = Number(g1 - g0) / 1e6; gtaoMs = gtaoMs ? gtaoMs + (ms - gtaoMs) * 0.2 : ms }
            if (taaRan && t1 > t0) { const ms = Number(t1 - t0) / 1e6; taaMs = taaMs ? taaMs + (ms - taaMs) * 0.2 : ms }
            if (clusterRan && cl1 > cl0) { const ms = Number(cl1 - cl0) / 1e6; clusterLightsMs = clusterLightsMs ? clusterLightsMs + (ms - clusterLightsMs) * 0.2 : ms }
            if (dynShadowRan && ds1 > ds0) { const ms = Number(ds1 - ds0) / 1e6; dynShadowsMs = dynShadowsMs ? dynShadowsMs + (ms - dynShadowsMs) * 0.2 : ms }
            if (volCloudsRan && vc1 > vc0) { const ms = Number(vc1 - vc0) / 1e6; volCloudsMs = volCloudsMs ? volCloudsMs + (ms - volCloudsMs) * 0.2 : ms }
            if (froxelFogRan && ff1 > ff0) { const ms = Number(ff1 - ff0) / 1e6; froxelFogMs = froxelFogMs ? froxelFogMs + (ms - froxelFogMs) * 0.2 : ms }
          } else if (sampledPhase === 1) {
            if (giRan && g1 > g0) { const ms = Number(g1 - g0) / 1e6; giMs = giMs ? giMs + (ms - giMs) * 0.2 : ms }
          } else if (sampledPhase === 2) {
            if (giRan && g1 > g0) { const ms = Number(g1 - g0) / 1e6; giCascadeMs = giCascadeMs ? giCascadeMs + (ms - giCascadeMs) * 0.2 : ms }
          } else if (sampledPhase === 3) {
            if (giRan) {
              if (g1 > g0) { const ms = Number(g1 - g0) / 1e6; giTraceMs = giTraceMs ? giTraceMs + (ms - giTraceMs) * 0.2 : ms }
              if (t1 > t0) { const ms = Number(t1 - t0) / 1e6; giSvgfMs = giSvgfMs ? giSvgfMs + (ms - giSvgfMs) * 0.2 : ms }
            }
          }
          const through = windowed && d > c ? Number(d - c) / 1e6 : 0
          windowMs += (through - windowMs) * 0.1
          // (The last one as it was is kept beside the smoothed: late frames are answered by what the march took just now.)
          // Both marches as one stretch of the GPU's time, from where the page's own began to where the window's ended: added
          // up, the two overlapped and were counted for more than they took.
          if (b > a) {
            marchMs = windowed && d > a ? Number(d - a) / 1e6 : Number(b - a) / 1e6; gpuMs += (marchMs - gpuMs) * 0.1
            // The governor's GPU sample: the march's own span (it grows with the pixels) and the timed output-size passes.
            if (clocked) pacing.governor.sample(sampledScale, marchMs, fixedGpuMs())
          }
        },
      })
    }
    if (++frames % 15 === 0) {
      const s = world.stats
      over.status(`${saying ? `${saying} · ` : ''}${(1000 / frameMs).toFixed(0)} fps · march ${gpuMs.toFixed(1)} ms at ${to.size[0]} x ${to.size[1]} · ${s.wanted ? `making ${s.wanted} sectors` : 'world made'} · ${(s.poolUsed / 262144).toFixed(0)} of ${(s.poolWords / 262144).toFixed(0)} MB${s.full ? ` · ${s.full} did not fit` : ''} · ${pose.x.toFixed(0)}, ${pose.y.toFixed(0)}, ${pose.z.toFixed(0)} m · ${speed.toFixed(0)} m/s`)
    }
    // For whoever measures (test/sf.mjs): the first picture handed to the GPU, and the first with every box of the world made.
    if (!seen.first) { seen.first = performance.now(); firstPictured() }
    // The picture with the place in it (as player/stage.ts counts it): every box whole across its middle half.
    // And the far model's share of it (far.ts `ready`): at the landing, the faces seen from there of every far tile in the
    // view, so that the skyline is in the first picture; then what the view needs past the cut, and once the visitor leaves the first view the rest (leaveLanding).
    // The loader's last stage (loading.ts): frustum-first readiness of the opening view's near sectors + skyline (`farModel.ready`),
    // then immediately un-gating back-hemisphere & coarse sectors to stream while the loader dissolves (#840).
    if (!seen.near) {
      const fp = world.frustumProgress(nearLevels)
      loading.progress(arrivalAsked ? fp.share * 0.82 : fp.share)
      if (mainSurveyReady && world.stats.stale === 0 && world.stats.made > 0 && (farModel.ready || pose.y > SPACE) && fp.done) {
        seen.near = performance.now()
        world.askOnAnswer = askNowDefault
        // Time-budget incoming worker column `take()` uploads once the opening view is up so bursts of completions
        // spread across frames instead of stalling one frame for 6-8 ms while leaving initial load unthrottled.
        world.takeBudgetMs = 2.0
        world.setFrustum(
          !podiumActive
            ? { eye: worldEye, forward: v.forward, right: v.right, tanHalfX: v.tanHalf * (to.size[0] / Math.max(1, to.size[1])) }
            : null,
          false,
        )
        void afterDissolve.then(() => farModel.shown())
        nearPictured()
      }
    }
    leaveLanding()
    if (!seen.whole && world.stats.wanted === 0 && world.stats.stale === 0 && world.stats.made > 0) seen.whole = performance.now()
    features.overlay()
    const frameCpuMs = performance.now() - began
    const workMs = Math.max(0, frameCpuMs - presentMs)
    cpuMs += (frameCpuMs - cpuMs) * 0.05
    workCpuMs += (workMs - workCpuMs) * 0.05
    presentWaitMs += (presentMs - presentWaitMs) * 0.05
    drawnScale.renderScale = to.size[0] / Math.max(1, canvas.width); drawnScale.shed = pacing.governor.shed
    if (pacing.refreshKnown) autoDetectCtrl.onRefreshKnown(pacing.refreshHz)
    {
      const g = pacing.governor
      const settlerBudget = pacing.interval > 0 ? pacing.interval : pacing.refreshMs
      settlerSample.dtMs = gap
      settlerSample.eligible = Boolean(
        choice.setup !== 'custom' && !hasExplicitTier && !hasSavedTier && !fixed && !query.has('quality')
        && !navigator.webdriver && !document.hidden
        && (!first || first.engaged) && !mapSys?.opaque && !globalThis.VW_LANDING && !podiumActive
        && !interiorSys?.active && !paused && !menuPaused && !resetInProgress && resetWarmFrames === 0
        && seen.near > 0 && world.stats.stale === 0 && (now - lastColdShadeDrawAt > 4000),
      )
      settlerSample.tier = activeTier
      settlerSample.driving = g.role === 'drive'
      settlerSample.scale = g.scale
      settlerSample.floor = g.floor
      settlerSample.shed = g.shed
      settlerSample.clocked = g.clocked
      settlerSample.totalGpuMs = gpuMs + fixedGpuMs()
      settlerSample.budgetMs = settlerBudget
      settlerSample.lateShare = g.lateShare
      settlerSample.workCpuMs = workCpuMs
      autoDetectCtrl.tickSettler(settlerSample as AutoSettlerSample)
    }
    paceProbe.frameEnd(laps, engineFrame, drawnScale)
    streamProbe.frameEnd(device.queue, engineFrame.eye, sunRoom.drew)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      telemetry?.error(err, 'frame')
      // A note for each new error, ten at most (#330): a fault that throws every frame would add sixty a second, for good.
      if (msg !== lastFrameError && frameErrorNotes < 10) { frameErrorNotes++; report.notes.push(`frame error: ${msg}`) }
      lastFrameError = msg
      if (!frameErrored) {
        frameErrored = true
        console.error('frame error:', err)
        over.notice(`A frame error occurred: ${msg.slice(0, 140)}`, 6000)
      }
    } finally {
      if (!lost && !bursting) requestAnimationFrame(frame)
    }
  }
  /**
   * Debug only (#704, scripts/frame-ledger.mjs): `n` whole frames drawn back to back, with no screen refresh waited for,
   * and what each took, ms: `ms` until the GPU had done them all (the frame's cost at the device's own pace, the GPU's
   * where it is the slower), `cpuMs` on this thread. Chrome on a Mac cannot be made to draw past the refresh rate, so
   * a frame under a refresh long is timed this way or not at all. The screen's own frames wait meanwhile, and what was
   * handed to the GPU before is done first, so the burst's frames are all it has; each is drawn in a task of its own,
   * as a frame is, so its commands go to the GPU while the next is encoded. The world's time moves by what they took.
   */
  const burst = async (n = 24) => {
    // A lost device draws nothing, and its frames return at once: say so instead of timing them as 0 ms (#704).
    if (lost) return { frames: 0, ms: NaN, cpuMs: NaN, lost: lostWhy || 'lost' }
    const turn = new MessageChannel()
    const nextTask = () => new Promise<void>((done) => { turn.port1.onmessage = () => done(); turn.port2.postMessage(0) })
    bursting = true
    try {
      await device.queue.onSubmittedWorkDone()
      const t0 = performance.now()
      let cpu = 0
      for (let i = 0; i < n; i++) { const t = performance.now(); frame(t, true); cpu += performance.now() - t; await nextTask() }
      await device.queue.onSubmittedWorkDone()
      return { frames: n, ms: lost ? NaN : (performance.now() - t0) / n, cpuMs: cpu / n, lost: lost ? lostWhy || 'lost' : null }
    } finally { bursting = false; turn.port1.close() }
  }
  /** When the first picture was drawn and when the world round the eye was first whole: ms since the page was asked for. */
  const seen = { first: 0, near: 0, whole: 0 }
  let lastCoveredDraw = 0
  // The road's paint and rails (#450): lines the march draws over the asphalt (marks.ts), asked for once the place is
  // shown round the eye, so the first picture waits on none of their bytes. Until then a road is bare asphalt.
  // One that fails is asked for again, four times at most, 15 s apart.
  let marksAsked = false
  const markRoads = (tries: number): void => {
    marksAsked = true
    void roadMarks().then((bytes) => {
      if (bytes) { if (march.marks(bytes) < 0) console.error('marks.bin is not marks') } else if (tries > 1) setTimeout(() => markRoads(tries - 1), 15_000)
    })
  }
  if (BAY_ON) void afterDissolve.then(() => { if (!marksAsked) markRoads(4) })
  requestAnimationFrame(frame)
  if (LOCAL) {
    // Expose boot-shell handle early so `load-metrics.mjs` and first-view listeners can observe `seen.near` and
    // dismiss `#loading` immediately without waiting for Tier 2 gameplay/overlay modules or `boards(...)` (Deliverable 4).
    Object.assign(globalThis, {
      engine: {
        world, pose, gpu, input: controls, hud: over, march, view, seen, off, first,
        get scale() { return scale },
        set scale(v: number) { scale = v; pacing.governor.pin(v) },
      },
    })
    void nearPicture.then(() => {
      // On `arrivalAsked` (voxels.world), keep `#loading` up until the 3D arrival map is drawn (arriveHome `shown`),
      // instead of dissolving onto the blue veil or the zahynailo.dev first-view landscape before Tier 2 & map.bin load.
      if (arrivalAsked) loading.progress(0.86)
      else finishLoading()
      void afterDissolve.then(() => pwa.registerSw())
    })
  }
  // Tier 2 post-picture split (#840): on normal static SF visits, yield past `nearPicture` so zero non-Frame-1
  // overlay/gameplay JS chunks fetch or parse ahead of `firstPictureMs`. When `arrivalAsked` is true, resume
  // immediately on `nearPicture` (skipping the extra `afterNearPaint` delay) so arrival drops in without stalling.
  const deferTier2 = Boolean(
    LOCAL && !eagerAll && !deliveryAsked && !introAsked && !scenarioAsked && query.get('boards') !== 'edit'
    && !joined && !query.has('realm') && !query.has('shared'),
  )
  if (deferTier2) await (arrivalAsked ? nearPicture : afterNearPaint)
  const [
    { crumbs },
    { engineOut, engineVent, engineVentRest, puffs },
    { flowing },
    { under },
    { tracks },
    { detailImage, pieces },
    { fog },
    { people, townsfolk },
    { wand },
    { rollsOnCarWheels, wheels },
    { RagdollLiveController, raycastFolkBones, resolveShotImpact },
    { BONE, RAGDOLL_MODE },
    { traceWorldRay, resolvePoliceRadioTarget },
    { strikePedestrians },
    { realms },
    { adoptFineCarLook, car, FINE_CAR_SPEC, fineCar, living, setFineCarLoader, wornLooks },
    { stunts },
    { behindAt, person },
    { shots },
    { ball, boxes: boxEdit, clusterBoxes, fineRows, rows, splitWideRemovals, stream },
    { NAMED },
    { restedRows, rowsOf, thing },
    { lent, sharedLent },
    { presence, seedOf },
    { rehireDelay },
    { createToldScratch, extrapolatePose, read, readInto },
    { hands },
    { before: beforeEye, block, inHand: carried },
    { making },
    { kept },
    { signs },
    { gather },
    { things },
    { asker, later },
    { GT_COUPE },
    { carColors, carModels, createCarSummon, defaultCar },
    { fleetModels, meshFleet },
    { footing },
    { refitLook },
    { introPlant },
    { coatOf, paintName },
    { forgetPlace, introAddress, remember, replayIntro },
  ] = await Promise.all([
    import('./crumbs.ts'),
    import('./puffs.ts'),
    import('./water.ts'),
    import('./under.ts'),
    import('./tracks.ts'),
    import('./pieces.ts'),
    import('./fog.ts'),
    import('./people.ts'),
    import('./wand.ts'),
    import('./wheels.ts'),
    import('./ragdoll-live.ts'),
    import('./ragdoll-bridge.ts'),
    import('./ray-hit.ts'),
    import('./vehicle-pedestrian.ts'),
    import('./realms.ts'),
    import('./living.ts'),
    import('./stunts.ts'),
    import('./person.ts'),
    import('./shots.ts'),
    import('./edits.ts'),
    import('./moves.ts'),
    import('./fine.ts'),
    import('./lent.ts'),
    import('./presence.ts'),
    import('./worker-recovery.ts'),
    import('./told.ts'),
    import('./hands.ts'),
    import('./held.ts'),
    import('./making.ts'),
    import('./kept.ts'),
    import('./signs.ts'),
    import('./gather.ts'),
    import('./things.ts'),
    import('./ask.ts'),
    import('./car-sculpt.ts'),
    import('./summon.ts'),
    import('./valet-models.ts'),
    import('./arrival.ts'),
    import('./refit-look.ts'),
    import('./intro/plant.ts'),
    import('./paint.ts'),
    import('./remember.ts'),
  ])
  const [debris, smoke, water, shade, roadTracks, falling, marine, folk, staff, carWheels] = await Promise.all([
    debrisRef ? Promise.resolve(debrisRef) : crumbs(device, gpu.sceneFormat, deferPass),
    smokeRef ? Promise.resolve(smokeRef) : puffs(device, gpu.sceneFormat, undefined, deferPass),
    waterRef ? Promise.resolve(waterRef) : flowing(device, gpu.sceneFormat, undefined, deferPass),
    shadeRef ? Promise.resolve(shadeRef) : under(device, gpu.sceneFormat, deferPass),
    roadTracksRef ? Promise.resolve(roadTracksRef) : tracks(device, gpu.sceneFormat, deferPass),
    fallingRef ? Promise.resolve(fallingRef) : pieces(device, gpu.sceneFormat, march, deferPass),
    marineRef ? Promise.resolve(marineRef) : fog(device, gpu.sceneFormat, march, { defer: !eagerFog }),
    folkRef ? Promise.resolve(folkRef) : people(device, gpu.sceneFormat, march, deferPass),
    staffRef ? Promise.resolve(staffRef) : wand(device, gpu.sceneFormat, march, core, controls, over, deferPass),
    carWheelsRef ? Promise.resolve(carWheelsRef) : wheels(device, gpu.sceneFormat, march.localLights.buffer, march.tubeLights.buffer, deferPass),
  ])
  debrisRef = debris; smokeRef = smoke; waterRef = water; shadeRef = shade; roadTracksRef = roadTracks
  fallingRef = falling; marineRef = marine; folkRef = folk; staffRef = staff; carWheelsRef = carWheels
  debris.steam = (at, amount) => smoke.steam(at, amount)
  bindSmokeSolidSampler(smoke)
  smoke.smokeGain = march.knobs.values.smokeGain
  smoke.flameGain = march.knobs.values.flameGain
  const sunNow: readonly [number, number, number] = [shown.sun[0], shown.sun[1], shown.sun[2]]
  smoke.light(sunNow, shown.day)
  debris.light(sunNow, shown.day, shown.direct)
  water.light(sunNow, shown.day)
  carWheels.light(sunNow, shown.day, shown.direct)
  const ragdolls = new RagdollLiveController({ autoStandUpDelayMs: 3000, nowMs: () => soloSimTime * 1000 })
  ragdollsRef = ragdolls
  if (!stageWorkbench && query.get('people') !== '0' && !LOCAL?.street && !WORLD?.release) {
    folk.from.push(observeNpcFolk(townsfolk(core, () => (worldHour ? worldHour() : hour ?? 11), () => march.rain, () => folkClock.now(), shocks, takenOff, () => inTheWay()), true))
  }
  if (!eagerAll) {
    // Warm the lazy-loaded overlay GPU passes in two tiny macrotask slices so they never bunch into a long task.
    setTimeout(() => {
      if (lost) return
      void falling.warm?.(); void folk.warm?.(); void carWheels.warm?.(); void shade.warm?.(); void roadTracks.warm?.()
      setTimeout(() => {
        if (lost) return
        void debris.warm?.(); void smoke.warm?.(); void water.warm?.(); void marine.warm?.(); void staff.warm?.()
      }, 0)
    }, 0)
  }

  // ── Breaking ────────────────────────────────────────────────────────────
  // The sun's maps are spoiled where the world changed, once the sectors that reached have been made again.
  // Retain only each edit's 6-number `box` (never `edit.words`) so pruned edits are not pinned across long drives (#544).
  /** Whether blasts set things alight: `?fire=0` for checks that need a blast to be only a blast. */
  const sparks = query.has('fire') ? query.get('fire') !== '0' : !stageWorkbench
  /** How big a blast is, in cells: keys 1, 2 and 3 pick a hammer blow, a charge, a big one. */
  const force = 12

  // ── What comes loose ────────────────────────────────────────────────────
  // After a blast a worker says what is no longer held (the core's support rule) and moves it: each piece is a
  // body that falls, turns and strikes things, drawn as faces while it moves, and cells of the world again where
  // it comes to rest (bodies.rs). The worker makes edits of its own (cells out, cells back); they are applied here
  // in the order it made them, and it is told how many of them a blast came after.
  // `?shared=1`: the world is the one the page server keeps for everyone (world.mjs), and this page is a view of
  // it. It applies nothing of its own: what it asks comes back in the world's stream, in the world's order, with
  // what everyone else asked.
  // `?realm=id`: another realm that the server keeps (#264), in place of home.
  const far: ReturnType<typeof linkFn> | null = joined
    ? (await import('./link.ts')).link('/world', joined)
    : query.has('realm')
      ? (await import('./link.ts')).link(`/realm/${encodeURIComponent(query.get('realm')!)}/world`)
      : query.has('shared')
        ? (await import('./link.ts')).link()
        : null
  // The worker that moves things, hired again if it fails (#450): it ends without a word when a tab runs out of
  // memory, so one that answers none of the page's pings for a while is taken for gone too (`moverLost`, below).
  const heed: { message: ((e: MessageEvent<Answer>) => void) | null; error: ((e: ErrorEvent) => void) | null } = { message: null, error: null }
  let moverWorker: Worker | null = null, moverLost = () => {}, moverWasmBytes = 0
  /** How long the mover may say nothing, not even to the page's pings (bay.ts `share`), before it is taken for gone, ms. */
  let moverPatience = 10_000
  /** How many times the world was put back (`reset`): an answer about the world before the last is not this world's. */
  let moverAge = 0
  let lastMoverFailure: { cause: string; message: string; stack?: string } | null = null
  const hireMover = () => {
    const w = share(new Worker(new URL(`./mover.ts${BAY}`, import.meta.url), { type: 'module' }))
    w.postMessage({ budget: MOVER_BUDGET })
    if (podiumActive) w.postMessage({ podium: true })
    w.onmessage = (e: MessageEvent<Answer | { wasmOnly: number }>) => {
      if (e.data && 'wasmOnly' in e.data) { moverWasmBytes = e.data.wasmOnly; return }
      heed.message?.(e as MessageEvent<Answer>)
    }
    w.onerror = (e) => { e.preventDefault(); heed.error?.(e); loseMover(w, { cause: 'error', message: (e.message || 'mover error').slice(0, 400) }) }
    return w
  }
  /** Movers lost one after another with no clean step between (#398, #392): the next is hired at once, then 1, 2, 4 s ... 30 s later (worker-recovery.ts), as a shadow is. */
  let moverLosses = 0
  const loseMover = (w: Worker | null, failure?: { cause: string; message: string; stack?: string }) => {
    if (!w || w !== moverWorker) return
    if (failure) lastMoverFailure = failure
    moverWasmBytes = 0
    w.terminate()
    moverWorker = null
    // The new one knows nothing: once it is there it is told the world again (`moverLost`), never before.
    const rehire = () => { if (moverWorker || lost) return; moverWorker = hireMover(); moverLost() }
    const wait = rehireDelay(++moverLosses)
    if (wait > 0) setTimeout(rehire, wait)
    else rehire()
  }
  // (The landing moves nothing, #708: no mover, and what is asked of it is let go, as while one is rehired.)
  if (!far && !globalThis.VW_LANDING) moverWorker = hireMover()
  const repositioned = new Set<number>()
  const mover: { postMessage(ask: Ask): void; onmessage: ((e: MessageEvent<Answer>) => void) | null; onerror: ((e: ErrorEvent) => void) | null } = far ? (far as never) : {
    // While a lost mover waits for the next (#398) there is nobody to ask: what is asked meanwhile is let go, as the next
    // is told the world afresh (`moverLost`); a step let go is not waited for, so the stall watchdog does not fire on it.
    postMessage: (ask: Ask) => {
      if (moverWorker) {
        const placement = ask.place ?? ask.pose
        if (placement) repositioned.add(placement.id)
        moverWorker.postMessage({ ...ask, age: moverAge })
      } else if (ask.tick !== undefined) { ticking = false; tickSentAt = 0 }
    },
    get onmessage() { return heed.message }, set onmessage(f) { heed.message = f },
    get onerror() { return heed.error }, set onerror(f) { heed.error = f },
  }
  /** In a shared world: whose ask each answer that is still to come answers, in order (true for this page's own). */
  const asked: boolean[] = []
  // The Bay in tiles (#373): this page's core and the one that moves things hold what is round the eye, asked again as it moves.
  // Moving fast, the tiles ahead are asked for too (#651, bay.ts `near`): the eye's velocity goes with it (not while
  // flying to a place: `ahead` is already where it is going).
  if (STREAM) {
    const eagerNear = deliveryAsked || scenarioAsked || query.has('at') || directLL
    const tell = () => {
      if (!dissolved && !eagerNear) return
      const x = Math.round(ahead ? ahead[0] : pose.x * M), z = Math.round(ahead ? ahead[2] : pose.z * M), vel: [number, number] | undefined = ahead ? undefined : [engineFrame.eyeVelocity[0], engineFrame.eyeVelocity[1]]
      void nearMain(inner, x, z, vel); mover.postMessage({ bay: [x, z], ...(vel ? { vel } : {}) } as never)
    }
    tell()
    if (!eagerNear) void afterDissolve.then(tell)
    setInterval(tell, 500)
  }
  const moving = new Map<number, Piece>()
  // ── Where a moving thing is drawn (#73) ──
  // The mover is asked once a frame to move things on by the time the last frame took, and what it answers is what the
  // next frame draws: a thing is drawn where it was a frame ago. With every frame on time nobody can tell. But a frame
  // that comes late shows it going half as fast and then twice as fast, and an answer that comes after the next frame
  // has begun shows it standing still for a frame and then jumping (0.9 m at 200 km/h), with the eye that rides it:
  // the faster it goes, the further. So a thing the last step moved is drawn on from where that step left it, the way
  // it went in that step, to the time of the frame being drawn (a tenth of a second at most; not a thing that went
  // faster than anything goes, which was set down somewhere else). A thing the last step did not move lies where it
  // was said to. `?ahead=0`, or `engine.ahead = false`, draws things as they are said: for measuring.
  interface Went {
    hasFrom: boolean
    fromPos: [number, number, number]
    fromRot: [number, number, number, number]
    toPos: [number, number, number]
    toRot: [number, number, number, number]
    drawPosA: [number, number, number]
    drawPosB: [number, number, number]
    drawRotA: [number, number, number, number]
    drawRotB: [number, number, number, number]
    flip: boolean
    at: number
    took: number
    step: number
  }
  /** A moving thing's last two places as the mover said them, with double-buffered draw tuples for zero-alloc extrapolation (#330). */
  const went = new WeakMap<Piece, Went>()
  const makeWent = (pos: readonly [number, number, number], rot: readonly [number, number, number, number]): Went => ({
    hasFrom: false,
    fromPos: [pos[0], pos[1], pos[2]],
    fromRot: [rot[0], rot[1], rot[2], rot[3]],
    toPos: [pos[0], pos[1], pos[2]],
    toRot: [rot[0], rot[1], rot[2], rot[3]],
    drawPosA: [pos[0], pos[1], pos[2]],
    drawPosB: [pos[0], pos[1], pos[2]],
    drawRotA: [rot[0], rot[1], rot[2], rot[3]],
    drawRotB: [rot[0], rot[1], rot[2], rot[3]],
    flip: false,
    at: 0,
    took: 0,
    step: -1,
  })
  const writePiecePose = (piece: Piece, w: Went, px: number, py: number, pz: number, qx: number, qy: number, qz: number, qw: number) => {
    w.flip = !w.flip
    const dp = w.flip ? w.drawPosA : w.drawPosB
    const dr = w.flip ? w.drawRotA : w.drawRotB
    dp[0] = px; dp[1] = py; dp[2] = pz
    dr[0] = qx; dr[1] = qy; dr[2] = qz; dr[3] = qw
    piece.pos = dp
    piece.rot = dr
  }
  let aheadOn = query.get('ahead') !== '0', frameAt = 0, tickAt = 0, tickTook = 0, tickWorldDt = 0, stepped = 0
  // A car must be driven throughout this solver step. Placing it starts a new path at its destination.
  let drivingStep = 0
  /** Draws each thing the last step moved on to the time of this frame. */
  const drawAhead = (now: number) => {
    frameAt = now
    if (!aheadOn) return
    for (const piece of moving.values()) {
      const w = went.get(piece)
      if (!w || w.step !== stepped || !w.hasFrom) continue
      const nextFlip = !w.flip
      const dp = nextFlip ? w.drawPosA : w.drawPosB
      const dr = nextFlip ? w.drawRotA : w.drawRotB
      if (!extrapolatePose(w.fromPos, w.fromRot, w.toPos, w.toRot, (now - w.at) / 1000, w.took, dp, dr)) continue
      w.flip = nextFlip
      piece.pos = dp
      piece.rot = dr
    }
  }
  /** Bodies that are cells again, drawn where they lay until those cells are in the picture. */
  let lying: { piece: Piece; shown: number }[] = []
  let heard = 0, waiting = 0, owed = 0, burning = 0
  /** Whether water is flowing, or may be: after anything is broken the mover is asked once, and says. */
  let running = false
  /** While a step is taken into a world whose sectors are already held (#264, the portal): they were made with these very edits. */
  let adopted = false
  // This thread's own core is told of every edit too: it is asked what a cell is made of at once, where the mover could
  // only answer a frame on (what is heard underfoot, and the eye behind a person, which must not be in a wall).
  // Call `edits_room` BEFORE reading `core.memory.buffer`: growing WASM linear memory detaches the previous ArrayBuffer.
  const tellCore = (words: Int32Array) => writeCoreEdits(core, words)
  /** `farToo` false: the far model keeps the tile (#450, the billboards: laid in every world, they are no reason to draw their whole tiles as cells from far off). */
  const change = (edit: Edit, farToo = true) => { if (!adopted) world.edit(edit); trackLampEdit(edit); spoiled.push({ box: edit.box }); giEditPending = true; if (farToo) farModel.edited(edit.box); tellCore(edit.words); staff.changed(edit, true); me.edit(edit.words); rubble?.refresh(edit.box) }
  /** Cells that bodies have become, waiting to be put in the world together. */
  let putting: { runs: Int32Array<ArrayBuffer>; box: Edit["box"] }[] = [], putSince = 0
  const clearPutting = () => { for (const p of putting) releaseBuffer(p.runs.buffer); putting = [] }
  const put = () => {
    if (!putting.length) return
    // Spatially cluster settled rubble edits so distant debris does not union into one city-spanning AABB (#330).
    const batch = putting
    putting = []
    for (const cluster of clusterBoxes(batch)) {
      const box = cluster.box
      const rowEdits = cluster.items.map((p) => rows(p.runs, p.box))
      let all: Edit
      try {
        all = merge(rowEdits, 0, box[0], box[3], box[2], box[5])
      } finally {
        for (const r of rowEdits) releaseBuffer(r.words.buffer)
        for (const p of cluster.items) releaseBuffer(p.runs.buffer)
      }
      change(all)
    }
  }
  /** How far over the biggest body is, in degrees from upright: for a picture taken as a tall thing goes over. */
  const leaning = () => {
    let most = 0, lean = 0
    for (const { born, rot: [x, , z] } of moving.values()) if (born.cells > most) { most = born.cells; lean = Math.acos(Math.max(-1, Math.min(1, 1 - 2 * (x * x + z * z)))) * 180 / Math.PI }
    return lean
  }
  const fell = { asks: 0, pieces: 0, cells: 0, dust: 0, ms: 0, stepMs: 0, worstMs: 0, tried: 0, most: 0, bursts: 0 }
  const hue = (kind: number) => (kind >> 8 ? colours.subarray((kind >> 8) * 4, (kind >> 8) * 4 + 3) : stuff.subarray((kind & 15) * 8, (kind & 15) * 8 + 3))
  const stale = { answers: 0 }
  const moverTold = createToldScratch()
  const ballCarHits = new WeakMap<Piece, Map<number, number>>()
  mover.onmessage = (e: MessageEvent<Answer>) => {
    const answer = e.data, t0 = performance.now()
    let countHeard = false
    try {
    if (typeof answer.wasmBytes === 'number') moverWasmBytes = answer.wasmBytes
    // An answer about the world as it was before it was put back, or arriving mid-reset teardown: never apply to the new world.
    if (!far && (resetInProgress || answer.age !== moverAge)) { stale.answers++; return }
    // A ragdoll made (#166): its id, and nothing else.
    // A ragdoll that failed (#330: out of memory, a trap) is answered 0 and then handled as any failure: the mover is lost.
    if (answer.ragdoll !== undefined) { ragdollMade.shift()?.(answer.ragdoll); if (!answer.failed) { bodies = Math.max(bodies, answer.bodies); return } }
    countHeard = true
    // Explicit `step` flag distinguishes real `fallOn` step replies from ball/ignite/figure/spawn/edit replies (#330).
    const step = !far && ticking && !!answer.step
    if (far) { if (answer.released && asked.shift()) waiting-- }
    else if (answer.released) {
      waiting--
      // The mover just completed a queued blast/release: refresh the step watchdog so a busy blast queue never false-triggers `loseMover`.
      if (ticking && !answer.failed) tickSentAt = performance.now()
    }
    else if (answer.step) { ticking = false; tickSentAt = 0 }
    if (answer.failed) {
      report.notes.push(`moving failed: ${answer.failed}`)
      if (!far) {
        // A birth that failed says 0 (#398): whoever waits for it is answered, in order, before the mover is let go.
        if (answer.spawned !== undefined || answer.figure !== undefined) { const none = readInto(answer.words, moverTold); alive.heard(answer, none); me.heard(answer, none) }
        // Every failure lets the mover go (#398): its core trapped, it has closed itself, and a kept one answered nothing more.
        loseMover(moverWorker, { cause: 'failed', message: String(answer.failed).slice(0, 400), ...(answer.stack ? { stack: String(answer.stack).slice(0, 2048) } : {}) })
      }
      return
    }
    // Only a step the world took counts as a mover that works: a new one answers the births it is told again (`moverLost`)
    // cleanly, and a world that traps on its first step after them would otherwise hire one every round trip (#398).
    if (!far && answer.step) moverLosses = 0
    if (!far && answer.hanging !== undefined) moverHanging = answer.hanging
    if (!far && answer.asleepUnsupported) asleepUnsupported = answer.asleepUnsupported
    const told = readInto(answer.words, moverTold)
    const lapLiving = streamOn() ? performance.now() : 0
    alive.heard(answer, told)
    if (lapLiving) streamHeld(HELD['mover living'], performance.now() - lapLiving)
    // What goes fast is seen in flight (shots.ts), once this page is up to date with its world.
    if (!far || far.live) streaks.heard(told, far ? undefined : step ? tickWorldDt : 0)
    if (!far) me.heard(answer, told)
    const lapEdits = told.edits.length && streamOn() ? performance.now() : 0
    for (const { runs, box, boxes: isBoxes } of told.edits) {
      heard++
      if (isBoxes) {
        if (runs.length < 7) { releaseBuffer(runs.buffer); continue }
        const be = boxEdit(runs, box)
        releaseBuffer(runs.buffer)
        put()
        change(be)
        continue
      }
      if (runs.length < 5) { releaseBuffer(runs.buffer); continue }
      // Cells put back wait a moment for others near them: a heap comes down as hundreds of bodies, and the town
      // is made again once for many of them. Cells taken out go at once, after whatever was waiting.
      if (runs[4] !== 0) { if (!putting.length) putSince = performance.now(); putting.push({ runs, box }); continue }
      const split = splitWideRemovals(runs, box)
      releaseBuffer(runs.buffer)
      put()
      for (const edit of split) change(edit)
    }
    if (lapEdits) streamHeld(HELD['mover edits'], performance.now() - lapEdits)
    const lapBorn = told.born.length && streamOn() ? performance.now() : 0
    // Born first: a shard may be born and break again within the one answer. One born again under an id that is already
    // drawn (a body cut, or charred by its fire, #332) replaces what was drawn: the old piece is let go, not left frozen.
    for (const born of told.born) {
      const was = moving.get(born.id), piece = falling.add(born)
      if (was) {
        // The way it was going goes on with it: a body charred by its fire is born again up to ten times a second, and
        // without it was drawn a step behind each time (#332). Its places are moved by as far as its middle moved in
        // it (weighed again, or cut), so the next step's way is not one of a jump.
        const w = went.get(was)
        if (w) {
          const k = piece.cell, q = w.toRot
          const d = [0, 1, 2].map((a) => ((born.low[a] + born.com[a]) - (was.born.low[a] + was.born.com[a])) * k)
          // (d turned by q: v + 2w(u×v) + 2u×(u×v), u the quaternion's vector part)
          const tx = 2 * (q[1] * d[2] - q[2] * d[1]), ty = 2 * (q[2] * d[0] - q[0] * d[2]), tz = 2 * (q[0] * d[1] - q[1] * d[0])
          const s = [d[0] + q[3] * tx + q[1] * tz - q[2] * ty, d[1] + q[3] * ty + q[2] * tx - q[0] * tz, d[2] + q[3] * tz + q[0] * ty - q[1] * tx]
          for (let a = 0; a < 3; a++) { w.fromPos[a] += s[a]; w.toPos[a] += s[a] }
          went.set(piece, w)
          piece.pos = [w.toPos[0], w.toPos[1], w.toPos[2]]; piece.rot = [q[0], q[1], q[2], q[3]]
        }
        was.destroy()
      } else { fell.pieces++; fell.cells += born.cells }
      moving.set(born.id, piece)
    }
    if (lapBorn) streamHeld(HELD['mover born'], performance.now() - lapBorn)
    // How much a cut cut, for how hard it lands (cleave.ts `stats.much`), and whoever waits for it (`engine.cut`): all
    // it freed, though a wide building or a tower comes loose over later answers.
    if (answer.cleft) { if (cleave) cleave.stats.much = Math.min(1, Math.max(answer.cleftCells ?? 0, told.born.reduce((n, b) => n + b.cells, 0)) / 20000); for (const done of cleftWaiters.splice(0)) done() }
    if (told.poses.length) ragdolls.ingestPoses(told.poses)
    for (const l of told.live) if (l.detachedWheels) wheelsOff.set(l.id, l.detachedWheels); else wheelsOff.delete(l.id)
    if (!far || far.live) ears?.told(told, moving)
    for (const id of told.broke) { moving.get(id)?.destroy(); moving.delete(id) }
    // Something went up of itself: the cells it emptied came as edits, and this is its fire, smoke and shock.
    if (!far || far.live) for (const b of told.bursts) { smoke.blast(b.at, b.radius); shocks.push({ at: b.at, radius: b.radius, t: folkClock.now() }); pillars?.onBlast(b.at, b.radius); fell.bursts++ }
    // What the last step moved and this one did not lies where that step left it, not where it was drawn on to.
    if (step) {
      stepped++
      for (const piece of moving.values()) {
        const w = went.get(piece)
        if (w && w.step === stepped - 1) writePiecePose(piece, w, w.toPos[0], w.toPos[1], w.toPos[2], w.toRot[0], w.toRot[1], w.toRot[2], w.toRot[3])
      }
    }
    // Where each thing a step moved was before it and is now, for drawing it on (`drawAhead`). Moved by anything else
    // (set down, a blast), it has no way it went, and is drawn as said until two steps have moved it again.
    for (let i = 0; i < told.moves.length; i++) {
      const at = told.moves[i], piece = moving.get(at.id)
      if (!piece) continue
      let w = went.get(piece)
      if (!w) { w = makeWent(at.pos, at.rot); went.set(piece, w) }
      writePiecePose(piece, w, at.pos[0], at.pos[1], at.pos[2], at.rot[0], at.rot[1], at.rot[2], at.rot[3])
      if (!step) {
        w.hasFrom = false; w.step = -1
        w.toPos[0] = at.pos[0]; w.toPos[1] = at.pos[1]; w.toPos[2] = at.pos[2]
        w.toRot[0] = at.rot[0]; w.toRot[1] = at.rot[1]; w.toRot[2] = at.rot[2]; w.toRot[3] = at.rot[3]
      } else {
        // Told twice in one answer (a cut in the step, then the step's own word): the later place, the way kept.
        if (w.step !== stepped) {
          if (w.step === stepped - 1) {
            w.hasFrom = true
            w.fromPos[0] = w.toPos[0]; w.fromPos[1] = w.toPos[1]; w.fromPos[2] = w.toPos[2]
            w.fromRot[0] = w.toRot[0]; w.fromRot[1] = w.toRot[1]; w.fromRot[2] = w.toRot[2]; w.fromRot[3] = w.toRot[3]
          } else {
            w.hasFrom = false
          }
        }
        w.toPos[0] = at.pos[0]; w.toPos[1] = at.pos[1]; w.toPos[2] = at.pos[2]
        w.toRot[0] = at.rot[0]; w.toRot[1] = at.rot[1]; w.toRot[2] = at.rot[2]; w.toRot[3] = at.rot[3]
        w.at = tickAt; w.took = tickTook; w.step = stepped
      }
    }
    const rider = alive.riding
    if (step && rider && rider.id === drivingStep && folkSeen.size && localRagdolls) {
      const piece = moving.get(rider.id), motion = piece && went.get(piece)
      if (piece && motion?.hasFrom && motion.step === stepped) {
        strikePedestrians(piece.born, motion, answer.steppedSeconds ?? tickWorldDt, folkSeen.values(), knockByVehicle)
      }
    }
    const stepDt = answer.steppedSeconds ?? tickWorldDt
    if (step && streetLife && stepDt > 0) {
      const minStepSq = (150 * stepDt) ** 2
      const nowMs = performance.now()
      livingIdsScratch.clear()
      for (let i = 0; i < alive.things.length; i++) livingIdsScratch.add(alive.things[i].id)
      for (const [id, piece] of moving) {
        if (piece.born.cells > 512 || livingIdsScratch.has(id)) continue
        const motion = went.get(piece)
        if (!motion?.hasFrom || motion.step !== stepped) continue
        const dx = motion.toPos[0] - motion.fromPos[0]
        const dy = motion.toPos[1] - motion.fromPos[1]
        const dz = motion.toPos[2] - motion.fromPos[2]
        const distSq = dx * dx + dy * dy + dz * dz
        if (distSq <= minStepSq || distSq >= 60 * 60) continue
        const dist = Math.sqrt(distSq)
        const dir: V3 = [dx / dist, dy / dist, dz / dist]
        const ballR = Math.max(2, Math.min(6, piece.born.size[0] * (piece.cell || 1) * 0.5))
        const carHit = streetLife.raycast(motion.fromPos, dir, dist + ballR)
        if (!carHit) continue
        let hitMap = ballCarHits.get(piece)
        if (!hitMap) ballCarHits.set(piece, hitMap = new Map())
        if (nowMs - (hitMap.get(carHit.id) ?? -9999) < 350) continue
        hitMap.set(carHit.id, nowMs)
        streetLife.hitCar(carHit.id, carHit.pos, dir, 'cannon', carHit.normal)
        policeFeat?.onVehicleHit(carHit.id, carHit.emergency === 'police', 'cannon', carHit.pos)
        debris.spark(carHit.pos, 14, { dir: carHit.normal, speed: 95, spread: 0.65, lasts: 0.4, size: 0.16 })
        smoke.paint(carHit.pos, [carHit.normal[0] * 14, carHit.normal[1] * 14 + 5, carHit.normal[2] * 14], [0.48, 0.46, 0.44], true)
        const vn = dir[0] * carHit.normal[0] + dir[1] * carHit.normal[1] + dir[2] * carHit.normal[2]
        if (vn < 0 && !far) {
          const speed = dist / stepDt
          const bounceSpeed = Math.min(220, speed * 0.45)
          const rx = dir[0] - 2 * vn * carHit.normal[0]
          const ry = dir[1] - 2 * vn * carHit.normal[1]
          const rz = dir[2] - 2 * vn * carHit.normal[2]
          const bouncePos: V3 = [
            carHit.pos[0] + carHit.normal[0] * (ballR + 0.5),
            carHit.pos[1] + carHit.normal[1] * (ballR + 0.5),
            carHit.pos[2] + carHit.normal[2] * (ballR + 0.5),
          ]
          const bounceVel: V3 = [rx * bounceSpeed, ry * bounceSpeed + 18, rz * bounceSpeed]
          piece.pos = bouncePos
          motion.hasFrom = false
          motion.toPos[0] = bouncePos[0]; motion.toPos[1] = bouncePos[1]; motion.toPos[2] = bouncePos[2]
          mover.postMessage({ pose: { id, pos: bouncePos, rot: [piece.rot[0], piece.rot[1], piece.rot[2], piece.rot[3]], vel: bounceVel, spin: [0, 0, 0] } } satisfies Ask)
        }
      }
    }
    for (let i = 0; i < told.gone.length; i++) {
      const at = told.gone[i], piece = moving.get(at.id)
      if (piece) { piece.pos = at.pos; piece.rot = at.rot }
    }
    for (const { id } of told.gone) {
      const piece = moving.get(id)
      if (!piece) continue
      moving.delete(id)
      lying.push({ piece, shown: 0 })
      // Dust of what it is made of, where it came to rest.
      const c = hue(piece.born.faces[1] >> 16), size = piece.born.size
      // Paler than the stuff itself, and as the screen shows it.
      if (piece.born.cells > 20) {
        smoke.dust(piece.pos, (size[0] + size[2]) / 4, Math.min(8, 2 + Math.round(piece.born.cells / 120)), [0.35 + 0.5 * c[0] ** 0.45, 0.35 + 0.5 * c[1] ** 0.45, 0.35 + 0.5 * c[2] ** 0.45])
        // And small bits of it, scattered round where it lies. They are for the eye only, and lie for most of a minute.
        debris.burst(piece.pos, (size[0] + size[2]) / 4, Math.min(10, 1 + Math.round(piece.born.cells / 70)), [c[0], c[1], c[2]], 0.9, 40, 0.45)
      }
    }
    if ((!far || far.live) && told.dust.length) {
      const hulks = alive.chunks().filter(chunk => chunk.cutKind === 4)
      let impactPuffs = 0
      let steelSparks = 0
      for (const d of told.dust) {
        const mat = d.kind & 15
        if (d.kind === (5 | (1 << 8))) {
          debris.dust(d.at, d.kind, d.amount, [0.88, 0.9, 0.92])
        } else if (mat === 11) {
          const nearHulk = hulks.some(chunk => {
            const at = moving.get(chunk.id)?.pos
            const radius = Math.max(...chunk.size) / chunk.per * .8
            return at && Math.hypot(d.at[0] - at[0], d.at[1] - at[1], d.at[2] - at[2]) < radius
          })
          const c = hue(d.kind)
          const glassCol: [number, number, number] = nearHulk
            ? [0.14, 0.19, 0.22]
            : [0.55 + c[0] * 0.45, 0.65 + c[1] * 0.35, 0.72 + c[2] * 0.28]
          debris.burst(d.at, 1.4, Math.min(48, Math.max(10, d.amount * 3)), glassCol, 0.14, 1.8, 0.72, true)
        } else if (mat === 15) {
          debris.burst(d.at, 1.2, Math.min(28, Math.max(8, d.amount * 3)), [0.95, 0.90, 0.72], 0.12, 1.5, 0.7, true)
          if (steelSparks < 8) {
            steelSparks++
            debris.spark(d.at, Math.min(12, Math.max(4, d.amount * 2)), { speed: 75, lasts: 0.35, size: 0.14 })
          }
        } else {
          const nearHulk = hulks.some(chunk => {
            const at = moving.get(chunk.id)?.pos
            const radius = Math.max(...chunk.size) / chunk.per * .8
            return at && Math.hypot(d.at[0] - at[0], d.at[1] - at[1], d.at[2] - at[2]) < radius
          })
          const c = hue(d.kind)
          const col: [number, number, number] = nearHulk ? [HERO_SOOT[0], HERO_SOOT[1], HERO_SOOT[2]] : [c[0], c[1], c[2]]
          if (mat === 10) {
            debris.burst(d.at, 1.3, Math.min(32, Math.max(6, d.amount * 3)), col, 0.24, 2.2, 0.55, 'splinter')
            if (impactPuffs < 6 && d.amount >= 2) {
              impactPuffs++
              smoke.paint(d.at, [0, 4, 0], [0.45 + 0.45 * col[0], 0.42 + 0.45 * col[1], 0.36 + 0.45 * col[2]], true)
            }
          } else if (mat === 12) {
            debris.dust(d.at, d.kind, Math.max(3, d.amount), col)
            if (!nearHulk && steelSparks < 8) {
              steelSparks++
              debris.spark(d.at, Math.min(16, Math.max(6, d.amount * 3)), { speed: 95, lasts: 0.40, size: 0.15 })
            }
          } else if (mat === 2 || mat === 6 || mat === 7 || mat === 8 || mat === 9) {
            debris.dust(d.at, d.kind, Math.max(3, d.amount), col)
            if (impactPuffs < 6) {
              impactPuffs++
              smoke.paint(d.at, [0, 3.5, 0], [0.42 + 0.45 * col[0] ** 0.5, 0.42 + 0.45 * col[1] ** 0.5, 0.42 + 0.45 * col[2] ** 0.5], true)
            }
          } else {
            debris.dust(d.at, d.kind, d.amount, col)
          }
        }
        fell.dust += d.amount
      }
    }
    bodies = answer.bodies
    burning = answer.burning
    running = answer.flowing || answer.released
    if (told.water) water.set(told.water)
    if (told.fire) flames = told.fire
    if (!burning && flames.length) flames = EMPTY_FLAMES
    fell.most = Math.max(fell.most, bodies)
    if (answer.released) {
      fell.ms = answer.ms
      // Broken by hand, a device says so too: what came loose and how the frames are.
      if (!flying) { report.hand = { ...fell, fps: Math.round(1000 / frameMs), scale }; void post('hand') }
    } else {
      fell.stepMs = answer.ms
      fell.worstMs = Math.max(fell.worstMs, answer.ms)
      fell.tried = answer.tried
    }
    } finally {
      const elapsed = performance.now() - t0
      if (countHeard) spent.heard += elapsed
      if (answer.words?.buffer) releaseBuffer(answer.words.buffer)
      streamHeld(HELD.mover, elapsed)
    }
  }
  // A world that refuses this page's ask says why, as text: a thing of someone else's in a lobby, or ground that has not come (#526).
  mover.onerror = (e) => { waiting = 0; ticking = false; tickSentAt = 0; report.notes.push(`mover: ${e.message}`); if (joined && e.message.startsWith('the world refused: ')) over.notice(`Not done: ${e.message.slice(19, 219)}`, 6000) }
  // Things that live (#245): bodies that are kept, and driven by whoever rides them. In a shared world the world's
  // own process moves them, and this page says only what a rider asks.
  const streaks = shots(smoke, debris)
  // A living thing's look, its faces made once for each part's cells (a car's are 4.8 million cells and half a second
  // to make): a page fetches each part once (living.ts), so a second car of a kind shares them and makes nothing.
  // (By the cells and by their size: the same cells may be a part of another shape.)
  const lookFaces = new WeakMap<Uint16Array, Map<string, ReturnType<typeof thing>>>()
  // A look made on the page's thread is made square (fine.ts `thing`), and its smooth faces (#38) off it, by a worker
  // of the street's kind (streetfaces.ts): several times the cost, a hitch as someone gets in. Until they come, the
  // pieces wearing it are drawn square; then they are given them (pieces.ts `refit`), and so is every later one.
  const smoothing = new Map<Born, Piece[]>()
  let smoother: Worker | null = null
  type FaceAnswer = { key: number; faces?: Uint32Array<ArrayBuffer>; smooth?: Uint32Array<ArrayBuffer>; cells?: Uint16Array; size?: [number, number, number]; coarseKinds?: Uint16Array; coarseSize?: [number, number, number]; filled?: number; robotaxis?: RobotaxiModel[]; error?: string }
  type PendingSmooth = { resolve: (ans: FaceAnswer) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  const smoothPending = new Map<number, PendingSmooth>()
  let smootherLosses = 0
  let lastSmootherReason = ''
  const resetSmoother = (reason: string) => {
    smootherLosses++
    lastSmootherReason = reason
    smoother = null
    smootherLent.end()
    const err = new Error(reason)
    for (const [k, p] of smoothPending) {
      clearTimeout(p.timer)
      smoothPending.delete(k)
      p.reject(err)
    }
    const dropped = [...smoothKeys.values()]
    for (const entry of dropped) clearTimeout(entry.timer)
    smoothKeys.clear()
    smoothing.clear()
    for (const entry of dropped) entry.onDrop?.()
  }
  // Had only while something is owed (lent.ts): the sculpt of the player's car left its core holding 168 MB.
  // On phones, share one `streetfaces.ts` worker with `street.ts` so two Wasm instances never coexist (#255).
  const facePool = DEVICE === 'phone' ? sharedLent(() => shareCore(new Worker(new URL(`./streetfaces.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' })), 350) : null
  const heardSmooth = (e: MessageEvent<FaceAnswer>) => {
    const t0 = streamOn() ? performance.now() : 0
    try { heardSmoothNow(e) } finally { if (t0) streamHeld(HELD.smoother, performance.now() - t0) }
  }
  const heardSmoothNow = (e: MessageEvent<FaceAnswer>) => {
    if (typeof e.data?.key !== 'number') return
    const pending = smoothPending.get(e.data.key)
    if (pending) {
      clearTimeout(pending.timer)
      smoothPending.delete(e.data.key)
      if (e.data.error) pending.reject(new Error(e.data.error))
      else pending.resolve(e.data)
      return
    }
    const entry = smoothKeys.get(e.data.key)
    smoothKeys.delete(e.data.key)
    if (entry) clearTimeout(entry.timer)
    const born = entry?.born
    if (!born || !e.data.faces || !e.data.smooth) {
      if (born) smoothing.delete(born)
      entry?.onDrop?.()
      return
    }
    const expectedKinds = entry?.kinds
    born.faces = e.data.faces
    born.smooth = e.data.smooth
    for (const piece of smoothing.get(born) ?? []) {
      if (expectedKinds && piece.skin && piece.skin !== expectedKinds) continue
      falling.refit(piece, e.data.faces, e.data.smooth)
    }
    smoothing.delete(born)
  }
  const smootherLent = facePool
    ? facePool.attach({
        busy: () => smoothPending.size > 0 || smoothKeys.size > 0,
        onMessage: heardSmooth,
        onError: resetSmoother,
      })
    : lent(() => {
        const w = shareCore(new Worker(new URL(`./streetfaces.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' }))
        smoother = w
        w.onmessage = (e: MessageEvent<FaceAnswer>) => { if (w !== smoother) return; heardSmooth(e); smootherLent.rest() }
        w.onerror = (e) => {
          e.preventDefault?.()
          if (w === smoother) resetSmoother(`streetfaces worker error: ${e.message || 'unknown'}`)
        }
        w.onmessageerror = () => {
          if (w === smoother) resetSmoother('streetfaces worker messageerror')
        }
        return w
      }, () => smoothPending.size > 0 || smoothKeys.size > 0)
  const ensureSmoother = () => smootherLent.get()
  // The worker is given up on only once it has said nothing, to anyone who shares it, for `SMOOTHER_HUNG` while owed
  // something (#330). An ask's own time is when that is first looked at: on a phone the robotaxis and the coupe wait
  // behind a core still loading and the street's faces, and a worker answering others in turn is slow, not hung. A tab
  // put away stops the worker with its timers, so the quiet is counted again from its return. Given up, a worker
  // shared with the street is ended through the pool, which tells the street to ask again (lent.ts `fail`).
  const SMOOTHER_HUNG = 20_000
  /** How long one ask is waited for while the worker answers others: then it alone is given up, the worker kept. */
  const SMOOTH_ASK_CAP = 60_000
  let smootherBack = 0
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (!document.hidden) smootherBack = performance.now() })
  const giveUpSmoother = (reason: string) => { if (facePool) smootherLent.fail(reason); else resetSmoother(reason) }
  const watchSmooth = (owed: () => boolean, timeoutMs: number, dropOne: (reason: string) => void, setTimer: (t: ReturnType<typeof setTimeout>) => void) => {
    const asked = performance.now()
    const look = () => {
      if (!owed()) return
      const now = performance.now()
      if (typeof document !== 'undefined' && document.hidden) { setTimer(setTimeout(look, 1000)); return }
      const quiet = Math.min(smootherLent.live ? smootherLent.quiet() : Infinity, now - smootherBack)
      if (quiet >= SMOOTHER_HUNG) { giveUpSmoother(`streetfaces worker said nothing for ${Math.round(Math.min(quiet, 1e9))} ms`); return }
      if (now - asked >= SMOOTH_ASK_CAP) { dropOne(`streetfaces ask not answered in ${SMOOTH_ASK_CAP} ms`); smootherLent.rest(); return }
      setTimer(setTimeout(look, Math.max(500, Math.min(SMOOTHER_HUNG - quiet, SMOOTH_ASK_CAP - (now - asked)))))
    }
    return setTimeout(look, timeoutMs)
  }
  const askSmoother = (msg: Record<string, unknown>, timeoutMs = 15_000, transfer?: Transferable[]): Promise<FaceAnswer> => new Promise((resolve, reject) => {
    const key = ++smoothAsked
    const pending: PendingSmooth = { resolve, reject, timer: undefined as unknown as ReturnType<typeof setTimeout> }
    pending.timer = watchSmooth(() => smoothPending.get(key) === pending, timeoutMs, (reason) => { smoothPending.delete(key); reject(new Error(reason)) }, (t) => { pending.timer = t })
    smoothPending.set(key, pending)
    try {
      ensureSmoother().postMessage({ key, ...msg }, transfer ?? [])
    } catch (err) {
      clearTimeout(pending.timer)
      smoothPending.delete(key)
      smootherLent.rest()
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
  /** Builds a fine look's faces (and optional smooth normals) off the page thread and registers them in `lookFaces` (#129). */
  const prebakeLook = async (kinds: Uint16Array, size: readonly [number, number, number], smooth: boolean, surface?: string): Promise<Born> => {
    const key = size.join()
    let by = lookFaces.get(kinds); if (!by) lookFaces.set(kinds, by = new Map())
    const existing = by.get(key)
    if (existing) return existing
    const raw = kinds.slice()
    const ans = await askSmoother({ raw, size: [size[0], size[1], size[2]], ...(smooth ? { reach: 5 } : {}), ...(surface ? { surface } : {}) }, 15_000, [raw.buffer])
    if (!ans.faces) throw new Error('streetfaces returned no faces')
    const born: Born = { id: 0, cells: ans.filled ?? 0, low: [0, 0, 0], size: [size[0], size[1], size[2]], com: [size[0] / 2, size[1] / 2, size[2] / 2], faces: ans.faces, ...(ans.smooth ? { smooth: ans.smooth } : {}) }
    by.set(key, born)
    return born
  }
  const smoothen = (kinds: Uint16Array, size: readonly [number, number, number], born: Born, timeoutMs = 15_000, surface?: Uint32Array, onDrop?: () => void) => {
    smoothing.set(born, [])
    const key = ++smoothAsked
    const entry = { born, kinds, onDrop, timer: undefined as unknown as ReturnType<typeof setTimeout> }
    entry.timer = watchSmooth(() => smoothKeys.get(key) === entry, timeoutMs, () => { smoothKeys.delete(key); smoothing.delete(born); onDrop?.() }, (t) => { entry.timer = t })
    smoothKeys.set(key, entry)
    const raw = kinds.slice()
    const surf = surface?.length ? surface.slice() : undefined
    const xfer: Transferable[] = surf ? [raw.buffer, surf.buffer] : [raw.buffer]
    try {
      ensureSmoother().postMessage({ key, raw, size: [size[0], size[1], size[2]], reach: 5, ...(surf ? { surface: surf } : {}) }, xfer)
    } catch {
      clearTimeout(entry.timer)
      smoothKeys.delete(key)
      smoothing.delete(born)
      smootherLent.rest()
      onDrop?.()
    }
  }
  let smoothAsked = 0
  /** `?refitnow=1`: a damaged look's square faces made on this thread at once, as before #704 (refit-look.ts). */
  const refitNow = query.get('refitnow') === '1'
  const smoothKeys = new Map<number, { born: Born; kinds?: Uint16Array; onDrop?: () => void; timer: ReturnType<typeof setTimeout> }>()
  let fineCarPromise: Promise<{ cells: Uint16Array; size: [number, number, number] }> | null = null
  /** Sculpts and pre-meshes the default `fineCar` coupe off the main thread in `streetfaces.ts` (#255). */
  const bakeFineCar = () => (fineCarPromise ??= askSmoother({ sculptCoupe: FINE_CAR_SPEC, coarserBy: 4, reach: 5 }, 10_000).then((ans) => {
    const cells = ans.cells, size = ans.size
    if (!cells || !size) throw new Error('streetfaces returned no coupe cells')
    if (ans.faces) {
      const born: Born = {
        id: 0, cells: ans.filled ?? 0, low: [0, 0, 0],
        size: [size[0], size[1], size[2]],
        com: [size[0] / 2, size[1] / 2, size[2] / 2],
        faces: ans.faces,
        ...(ans.smooth ? { smooth: ans.smooth } : {}),
      }
      let by = lookFaces.get(cells); if (!by) lookFaces.set(cells, by = new Map())
      by.set(size.join(), born)
    }
    adoptFineCarLook(cells, size)
    return { cells, size }
  }, (err) => {
    fineCarPromise = null
    throw err
  }))
  setFineCarLoader(bakeFineCar)
  void firstPicture.then(() => { setTimeout(() => void bakeFineCar().catch(() => {}), 250) })
  const alive = living({
    heroRenderer: loadHeroRenderer,
    body: () => { const f = me.feet; return f ? [f.at[0], f.at[1] + 10, f.at[2]] : null },
    person: (id) => id !== 0 && id === me.id,
    kind: (x, y, z) => core.world_kind(x, y, z),
    send: (ask) => { if (!far) mover.postMessage(ask) },
    wake: () => { bodies = Math.max(bodies, 1) },
    piece: (id) => moving.get(id),
    look: (kinds, size, opts) => {
      const key = size.join()
      let by = lookFaces.get(kinds); if (!by) lookFaces.set(kinds, by = new Map())
      let born = by.get(key)
      if (!born) {
        // When wheel-well carving creates a new array from a street car's uncarved cells, reuse the pre-built smooth
        // Born immediately (avoiding a 20-100ms main-thread `thing()` stall on crash/wake) and refit once the worker finishes.
        const pre = opts?.fallback ? lookFaces.get(opts.fallback)?.get(key) : undefined
        if (pre) {
          born = { ...pre, com: [...pre.com], low: [...pre.low] }
          by.set(key, born)
          if (opts?.smooth !== false) smoothen(kinds, size, born, 15_000, opts?.surface)
        } else {
          born = thing(kinds, size)
          by.set(key, born)
          if (!born.smooth && opts?.smooth !== false) smoothen(kinds, size, born, 15_000, opts?.surface)
        }
      }
      const piece = falling.add({ ...born, com: [...born.com], low: [...born.low] })
      if (opts?.smooth !== false) piece.skin = kinds
      smoothing.get(born)?.push(piece)
      return piece
    },
    // A damaged look's faces come from the smoother; the piece keeps its own until then (refit-look.ts, #704).
    refitLook: (piece, kinds, size, surface) => {
      refitLook(piece, kinds, size, surface, {
        cached: (k, sz) => lookFaces.get(k)?.get(sz.join()),
        refit: (p, faces, smooth) => falling.refit(p as Piece, faces, smooth),
        thing,
        smoothen: (k, sz, born, surf, onDrop) => { smoothen(k, sz, born, 15_000, surf, onDrop); const waiting = smoothing.get(born); return waiting ? { waiting: waiting as RefitPiece[] } : null },
        now: refitNow,
      })
    },
    input: controls, hud: over, pose,
    ground: (x, z) => core.ground_at(Math.round(x * M), Math.round(z * M)) / M,
    world: far, made: () => made,
    ridden: (on) => {
      if (on) {
        wasAfoot = me.on
        if (wasAfoot) me.walk(false)
        const r = alive.riding
        const stolen = r ? streetLife?.carOf(r) : null
        if (r && stolen && !takenStreetCars.has(r)) {
          takenStreetCars.add(r)
          const w = alive.where(r)
          if (w) policeFeat?.reportCrime('carjack', [w.at[0], w.at[1], w.at[2]], { policeWitness: stolen.emergency === 'police' })
        }
      } else if (wasAfoot) {
        wasAfoot = false
        me.walk(true)
      }
    },
    dropped: (id) => moving.delete(id),
    // (The seat view is off unless asked for, #255: see living.ts `seat`.)
    seat: query.get('seat') !== '0',
    lens: (fovAdd, rollAdd, energy, driftBlur = 0) => { driveFov = fovAdd; driveRoll = rollAdd; driveEnergy = energy; driveDrift = driftBlur },
    rate: () => worldPace(),
    fx: {
      smoke: (at, vel, intensity, colour) => smoke.tireSmoke(at, vel, intensity, colour),
      exhaust: (at, dir, pop, boost) => smoke.exhaust(at, dir, pop, boost),
      track: (wheel, at, strength, colour) => roadTracks.mark(wheel, [at[0], groundUnder(at[0], at[1] + 6, at[2]), at[2]], strength, colour),
      lift: (wheel) => roadTracks.lift(wheel),
      rubber: (wheel, at, slip) => tireRubber.lay(wheel, [at[0], groundUnder(at[0], at[1] + 6, at[2]), at[2]], slip),
      rubberLift: (wheel) => tireRubber.lift(wheel),
      sparks: (at, strength) => { debris.spark(at, Math.round(8 + strength * 14), { speed: 65 + strength * 55, lasts: 0.45 + strength * 0.2, size: 0.16 + strength * 0.05 }); smoke.glint(at, 4.5 + strength * 5.5); pillars?.onVehicleSkid([at[0] - 2, at[1], at[2] - 2], [at[0] + 2, at[1], at[2] + 2], [0, 1, 0], Math.min(1, 0.35 + strength * 0.5)) },
      // A hard crash (#37, #62): road dust, tight wreck cluster of painted body chips, dark bumper trim pieces, and glinting glass shards near the impact.
      crash: (at, strength, kind, glass, panel) => {
        racingMix.crash(strength)
        racing?.crash(strength)
        const c = hue(kind)
        smoke.crash(at, strength)
        if (panel) debris.dust(at, kind, Math.round(6 + strength * 6), [c[0], c[1], c[2]], panel)
        else debris.burst(at, 1.1, Math.round(2 + strength * 2), [c[0] * 0.92, c[1] * 0.92, c[2] * 0.92], 0.26, 15, 0.08 + strength * 0.06, true)
        debris.burst(at, 1.1, Math.round(1 + strength * 2), [0.06, 0.06, 0.07], 0.30, 15, 0.07 + strength * 0.05, true)
        if (glass) debris.burst([at[0], at[1] + 0.8, at[2]], 1.0, Math.round(2 + strength * 3), [0.48, 0.55, 0.60], 0.20, 14, 0.09 + strength * 0.06, true)
      },
      shatterGlass: (at, strength) => {
        debris.burst(at, 1.4, Math.round(14 + strength * 18), [0.16, 0.21, 0.24], 0.11, 2.2, 0.48 + strength * 0.25, true)
      },
      engine: (at, level, dt, source) => {
        // (A car coming into a garage, and held in its bay while it is mended, lets off no steam: none hangs over the
        // mechanic at its nose, nor drifts after it through the door.)
        if (garagesFeat && (['arriving', 'repair'].includes(garagesFeat.phase) || isBeforeGarageDoor(at[0] / M, at[2] / M, 20, 14))) return
        const hero = source?.hero
        const thermal = source && hero ? { field: hero.skin.heat, mirror: hero.lod1?.heat, rest: engineVentRest(source, at, source.texOffset ?? [0, 0, 0]),
          bodyLength: Math.max(hero.original.size[0], hero.original.size[2]) } : undefined
        // A burned-out hulk burns from its engine bay (the bonnet point over it), not from the nose face a crash vents through.
        if (source) smoke.engine((source.charred ?? 0) >= 0.9 ? at : engineVent(source, at), level, dt, engineOut(source), thermal)
        else smoke.engine(at, level, dt)
      },
      rain: () => march.rain,
      day: () => march.day,
      surface: (x, z) => core.top_at(x, z) & 15,
    },
    audio: {
      drive: (v) => ears?.drive(v),
      event: (kind, force, powertrain) => ears?.carEvent(kind, force, powertrain),
      horn: (on, powertrain) => ears?.horn(on, powertrain),
      siren: (info) => {
        playerSiren = info
        if (info) ears?.policeSiren(info)
        else ears?.policeSiren(null)
      },
      radio: (action, car) => { if (action === 'cycle') ears?.radio.cycle(1); else if (action === 'next') void ears?.radio.nextTrack(); else if (action === 'prev') void ears?.radio.prevTrack(); else if (action === 'open') openRadioPicker(); else ears?.radio.setDriving(action === 'enter', car) },
    },
  })
  // No stunts while the intro's chase (#712) is on: it is set up after this (startIntro), so it is read when asked.
  const stuntHud = stunts({ alive, hud: over, sound: () => ears?.voice ?? null, quiet: () => { const s = (globalThis as unknown as { engine?: { intro?: { state?: string } } }).engine?.intro?.state; return !introPlant('stunts') && (s === 'pursuit' || s === 'chase') } })
  /** Where under each living thing & destroyed vehicle chunk the ground is darkened (under.ts): footprint contact shadow + blast scorch stain under charred wrecks (#584). */
  const shades = () => {
    const out: { at: readonly [number, number, number]; yaw: number; half: readonly [number, number]; high: number; lift: number; scorch?: number }[] = []
    for (const t of alive.things) {
      const w = alive.where(t)
      if (!w) continue
      const top = groundUnder(w.at[0], w.at[1], w.at[2]), q = w.rot
      out.push({ at: w.at, yaw: Math.atan2(-2 * (q[0] * q[2] - q[1] * q[3]), 1 - 2 * (q[1] * q[1] + q[2] * q[2])), half: [t.size[0] / 2, t.size[2] / 2] as const, high: t.size[1], lift: Math.max(0, w.at[1] - t.size[1] / 2 - top) })
    }
    for (const ch of alive.chunks()) {
      const p = ch.piece
      if (!p?.pos) continue
      const q = p.rot
      const cell = p.cell > 0 ? p.cell : 1 / Math.max(1, ch.per)
      const hx = (ch.size[0] * cell) * 0.5, hy = (ch.size[1] * cell) * 0.5, hz = (ch.size[2] * cell) * 0.5
      // World-space OBB center = p.pos + rot * ((boxCenter - born.com) * cell).
      const lx = (ch.size[0] * 0.5 - p.born.com[0]) * cell
      const ly = (ch.size[1] * 0.5 - p.born.com[1]) * cell
      const lz = (ch.size[2] * 0.5 - p.born.com[2]) * cell
      const [qx, qy, qz, qw] = q
      const r00 = 1 - 2 * (qy * qy + qz * qz), r01 = 2 * (qx * qy - qz * qw), r02 = 2 * (qx * qz + qy * qw)
      const r10 = 2 * (qx * qy + qz * qw), r11 = 1 - 2 * (qx * qx + qz * qz), r12 = 2 * (qy * qz - qx * qw)
      const r20 = 2 * (qx * qz - qy * qw), r21 = 2 * (qy * qz + qx * qw), r22 = 1 - 2 * (qx * qx + qy * qy)
      const cx = p.pos[0] + r00 * lx + r01 * ly + r02 * lz
      const cy = p.pos[1] + r10 * lx + r11 * ly + r12 * lz
      const cz = p.pos[2] + r20 * lx + r21 * ly + r22 * lz
      const halfY = Math.abs(r10) * hx + Math.abs(r11) * hy + Math.abs(r12) * hz
      const top = groundUnder(cx, cy + 4, cz)
      const lift = Math.max(0, cy - halfY - top)
      const yaw = Math.atan2(-r20, r00)
      const isHulk = ch.cutKind === 4
      const flatHalfX = Math.max(2.5, Math.abs(r00) * hx + Math.abs(r01) * hy + Math.abs(r02) * hz)
      const flatHalfZ = Math.max(2.5, Math.abs(r20) * hx + Math.abs(r21) * hy + Math.abs(r22) * hz)
      if (isHulk) {
        // Deep radial soot & blast-scorch stain beneath an exploded charred wreck hulk (#584).
        out.push({ at: [cx, cy, cz], yaw, half: [hx * 1.42, hz * 1.42] as const, high: halfY * 2, lift, scorch: 0.92 })
        out.push({ at: [cx, cy, cz], yaw, half: [hx, hz] as const, high: halfY * 2, lift })
      } else if (ch.cutKind === 2) {
        out.push({ at: [cx, cy, cz], yaw, half: [hx, hz] as const, high: halfY * 2, lift })
      } else {
        // Detached breakaway panel (hood, door, bumper): grounded contact shadow directly beneath the world-axis OBB footprint.
        out.push({ at: [cx, cy, cz], yaw: 0, half: [flatHalfX * 0.96, flatHalfZ * 0.96] as const, high: Math.max(2, halfY * 2), lift })
      }
    }
    return out
  }
  /** Active drivable wheeled vehicles fed to the 3D wheel pass (wheels.ts). */
  const wheelVehicles = (): WheelVehicle[] => {
    const out: WheelVehicle[] = []
    const drive = alive.wheelDrive
    for (const t of alive.things) {
      if (!t.alive || t.lookHeld || !rollsOnCarWheels(t.motor, t.controls)) continue
      const piece = moving.get(t.id)
      if (!piece) continue
      const active = drive && drive.id === t.id ? drive : null
      const st = !active && t.state ? t.state : null
      const stBrake = st && ((st.go < -0.1 && st.speed > 8) || (st.go > 0.1 && st.speed < -8)) ? Math.min(1, Math.abs(st.go)) : 0
      const deform = alive.damage(t)
      const look0 = deform && deform.dentCount > 0 ? (t.fine?.[0] ?? t.kept?.[0]) : undefined
      out.push({
        id: t.id, pos: piece.pos, rot: piece.rot, size: t.size, low: t.low, ridden: t === alive.riding,
        bornLow: piece.born.low, bornCom: piece.born.com,
        front: t.motor.front, steerLimit: t.motor.steer, topSpeed: t.motor.top, detachedWheels: wheelsOff.get(t.id) ?? 0,
        feet: t.motor.feet, look: t.motor.wheels, hasFine: !!(t.fine?.length || t.kept?.length), profile: t.wheelProfile,
        ...(look0 && deform ? { deform, fineLow: look0.low, finePer: look0.per } : {}),
        ...(active ? { steerInput: active.steer, throttle: active.throttle, brake: active.brake, handbrake: active.handbrake, fwdSpeed: active.fwdSpeed, latSpeed: active.latSpeed, slip: active.slip, drifting: active.drifting, burnout: active.burnout, pinned: active.pinned, decel: active.decel } : st ? { steerInput: st.turn, throttle: st.go, brake: stBrake, handbrake: st.rise > 0.1, fwdSpeed: st.speed } : {}),
      })
    }
    // Charred wreck hulks (`cutKind === 4`) keep fire-scorched blackened wheels seated cleanly in their wheel wells (#584).
    const burntLook = {
      rim: [0.045, 0.044, 0.046] as [number, number, number],
      caliper: [0.038, 0.036, 0.036] as [number, number, number],
      cap: [0.032, 0.032, 0.034] as [number, number, number],
    }
    for (const ch of alive.chunks()) {
      if (ch.cutKind !== 4 || !ch.hulkWheels) continue
      const hw = ch.hulkWheels
      if (!rollsOnCarWheels(hw.motor, 'drive')) continue
      const piece = moving.get(ch.id)
      if (!piece) continue
      out.push({
        id: ch.id,
        pos: piece.pos,
        rot: piece.rot,
        size: hw.size,
        low: hw.low,
        bornLow: hw.bornLow,
        bornCom: piece.born.com,
        front: hw.motor.front,
        steerLimit: hw.motor.steer,
        topSpeed: hw.motor.top,
        detachedWheels: 0,
        feet: hw.motor.feet,
        look: { ...(hw.motor.wheels ?? {}), ...burntLook },
        hasFine: true,
        profile: hw.wheelProfile,
        wrecked: true,
        steerInput: 0,
        fwdSpeed: 0,
      })
    }
    // Sleeping street cars drawn as their mesh have their wheels drawn as a living car's are (#584).
    for (const w of streetLife ? streetLife.meshWheels() : []) out.push(w)
    return out
  }
  /** The top of what is under a place, looked for down from `y` (cells): a kerb, a roof, a bridge as well as the ground. */
  const groundUnder = (x: number, y: number, z: number) => {
    const ix = Math.floor(x), iz = Math.floor(z), iy = Math.floor(y)
    if (core.world_under) {
      const hit = core.world_under(ix, iy, iz, 40)
      if (hit !== -2147483648) return hit
      return core.ground_at(Math.round(x), Math.round(z))
    }
    for (let at = iy, end = at - 40; at > end; at--) if (core.world_kind(ix, at, iz)) return at + 1
    return core.ground_at(Math.round(x), Math.round(z))
  }
  /** Whether the person was on foot when they got on what they ride: they are set down on foot again. */
  let wasAfoot = false
  const takenStreetCars = new WeakSet<Thing>()
  /** How many bodies are on their way down: every body but the living, which are bodies for as long as they live. */
  const loose = () => moving.size - alive.things.reduce((n, t) => n + (moving.has(t.id) ? 1 : 0), 0)
  /** Moves what is loose on by `dt` seconds: the worker is asked once a frame, and not again until it has answered. */
  const fallOn = (dt: number) => {
    owed = Math.min(owed + dt, 0.1)
    if (putting.length && (performance.now() - putSince > 180 || bodies === 0)) put()
    // (Time stopped or wound back, the mover is not stepped: where things are is time's, rewind.ts. What the Cleave
    // holds up is moved on by the wall's clock with the step, `hang`.)
    const timeRuns = !rewind || rewind.state === 'live'
    // The sea and the rain that loose bodies meet (#166, `bodies_set_env`): told again when the rain changes, or the mover is new.
    const env = `${moverAge}:${Math.round(march.rain * 20)}`
    if (env !== envTold) { envTold = env; const msg = { env: { sea: 0, rain: Math.round(march.rain * 20) / 20 } } satisfies Ask; if (!far) mover.postMessage(msg); shadow?.postMessage(msg) }
    if (!far && timeRuns && (bodies > 0 || burning > 0 || running || hangOwed > 0) && !ticking) {
      const rider = alive.riding
      drivingStep = rider && !repositioned.has(rider.id) && (rider.controls ?? 'drive') === 'drive' ? rider.id : 0
      repositioned.clear()
      ticking = true; tickSentAt = performance.now(); tickAt = frameAt; tickTook = owed; tickWorldDt = owed * worldPace()
      mover.postMessage({ tick: tickWorldDt, ...(hangOwed > 0 ? { hang: Math.min(hangOwed, 0.1) } : {}) } satisfies Ask)
      owed = 0; hangOwed = 0
    }
    if (!far && (silent(moverWorker) > moverPatience || (ticking && tickSentAt > 0 && performance.now() - tickSentAt > moverPatience))) {
      const stalled = ticking && silent(moverWorker) <= moverPatience
      const ms = stalled ? Math.round(performance.now() - tickSentAt) : silent(moverWorker)
      if (stalled) report.notes.push(`mover stalled on step (${ms} ms)`)
      loseMover(moverWorker, { cause: stalled ? 'stalled' : 'silent', message: stalled ? `mover stalled on step (${ms} ms)` : `mover silent (${ms} ms)` })
    }
    if (shadow && silent(shadow) > moverPatience) loseShadow(shadow, `shadow silent (${silent(shadow)} ms)`)
    if (bodies === 0 && burning === 0 && !running) owed = 0
    const worldDt = dt * worldPace()
    if (worldDt > 0) {
      if (!off.has('flames')) for (let i = 0; i < flames.length; i += 3) smoke.flame([flames[i], flames[i + 1], flames[i + 2]], worldDt)
      if (running) for (const at of water.landings) smoke.spray(at, worldDt)
    }
    // A body that is cells again is drawn until edited sectors (`stale`) finish rebuilding, without waiting on
    // distant unstreamed sectors (`wanted`) and with a hard frame cap so settled pieces never leak GPU buffers.
    const made = world.stats.stale === 0
    lying = lying.filter((l) => { if ((++l.shown > 2 && made) || l.shown > 90) { l.piece.destroy(); return false } return true })
  }

  /** Breaks what is straight ahead. What it is made of decides how far the break goes (the core's kinds), and what that leaves unheld falls. Returns where, or null for sky. */
  const blast = async (radius = force, spark = sparks) => {
    if (resetInProgress) return null
    const age = moverAge, v = view(), hit = await march.pick(v)
    if (!hit || resetInProgress || moverAge !== age) return null
    // A little inside the face, so a wall is broken through and not grazed.
    const at = v.eye.map((e, a) => Math.round(e + v.forward[a] * (hit.t + radius * 0.3))) as [number, number, number]
    strike(at, radius, spark)
    const colour = hit.colour ? colours.subarray(hit.colour * 4, hit.colour * 4 + 3) : stuff.subarray(hit.material * 8, hit.material * 8 + 3)
    // Glass goes in many small pieces, the rest in fewer lumps; dust of the same stuff either way.
    const glass = hit.material === 11
    debris.burst(at, radius * (glass ? 2 : 1), Math.min(900, radius * radius * (glass ? 9 : 4)), [colour[0], colour[1], colour[2]], glass ? 0.5 : 1.1)
    return { at, ...hit }
  }
  let shieldToldAt = -Infinity
  const blockIfShielded = (): boolean => {
    if (!(globalThis as unknown as { engine?: { eggs?: { shielded?(): boolean } } }).engine?.eggs?.shielded?.()) return false
    const now = performance.now()
    if (now - shieldToldAt > 1500) {
      shieldToldAt = now
      over.notice('IDDQD: the city cannot be broken. Say iddqd again to let it.', 3000)
    }
    return true
  }
  /** A blast at a place (the world's finest cells), whatever is or is not there. */
  const strike = (at: readonly [number, number, number], radius = force, spark = sparks) => {
    if (resetInProgress || blockIfShielded()) return
    telemetry?.edit({ op: 'strike', at: [at[0], at[1], at[2]], radius, spark })
    fell.asks++
    waiting++
    // In local single-player (`!far`), apply blasts in FIFO arrival order (`after: -1`) so rapid clicking never
    // rewinds before earlier solver edits and triggers `blast_stream_overlap` cache invalidation.
    mover.postMessage({ blast: [at[0], at[1], at[2]], radius, after: far ? heard : -1, spark } satisfies Ask)
    // In a shared world the blast is made when the world says so (its echo), for everyone at once.
    if (!far) struck(at, radius)
  }
  /** A blast as it is made in the world this page draws: the cells it empties, its fire and smoke. */
  const struck = (at: readonly [number, number, number], radius: number, seen = true) => {
    put()
    change(ball(at[0], at[1], at[2], radius, 0))
    if (seen) { smoke.blast(at, radius); shocks.push({ at, radius, t: folkClock.now() }); ears?.blast(at, radius); blasted(at, radius) }
  }
  // Others in a shared world: each person and agent is drawn as the one figure, their name over it (presence.ts).
  // On foot a person is where their feet are, facing the way their body does; flying, where their eye is.
  const others = far ? presence(far, folk, over, () => { const f = me.feet; return f ? { at: [f.at[0], f.at[1] + 16.5, f.at[2]], yaw: f.yaw, frame: f.frame } : { at: [pose.x * M, pose.y * M, pose.z * M], yaw: pose.yaw } }, takenOff) : null
  const remoteActors = new Map<string, SocialCandidate>()
  if (far) {
    const prevHere = far.onhere
    far.onhere = (who) => {
      prevHere?.(who)
      if (who.gone) { remoteActors.delete(who.by); return }
      if (who.by.includes('/')) {
        remoteActors.set(who.by, { id: who.by, name: who.name || who.by.split('/').pop() || 'Resident', at: who.at, remote: true, seed: who.was ?? seedOf(who.name || who.by) })
      }
    }
  }
  // A person's own body (#264, person.ts): B gets down onto the feet and back up to fly; `?walk=1` starts on foot.
  // This page moves it: in the core that moves everything else here, or in a shared world in a core of its own that
  // is told every edit, so that the body walks on the world as it is.
  let shadow: Worker | null = null
  let shadowAge = 0, recoreUrl: string | null = null, recoreModule: WebAssembly.Module | null = null, shadowLosses = 0, shadowCoreReverted = false
  world.onCoreReverted = (info) => {
    report.notes.push(`core reverted (maker): ${info.url} after ${info.failures} failures (${info.message.slice(0, 120)})`)
    telemetry?.event('core_reverted', { which: 'maker', url: info.url, failures: info.failures, message: info.message.slice(0, 200) })
  }
  const hireShadow = () => {
    const w = share(new Worker(new URL(`./mover.ts${BAY}`, import.meta.url), { type: 'module' }))
    w.postMessage({ budget: MAIN_BUDGET })
    if (recoreUrl) w.postMessage(recoreModule ? { core: recoreUrl, module: recoreModule } : { core: recoreUrl })
    w.postMessage({ env: { sea: 0, rain: Math.round(march.rain * 20) / 20 } } satisfies Ask)
    w.onmessage = (e: MessageEvent<Answer | { wasmOnly: number }>) => {
      if (e.data && 'wasmOnly' in e.data) return
      const ans = e.data as Answer
      if (ans.age !== undefined && ans.age !== shadowAge) return
      if (ans.failed) {
        report.notes.push(`shadow failed: ${ans.failed}`)
        // Every failure lets the shadow go (#398): its core trapped and it closed itself. Hired again later each time.
        if (ans.figure !== undefined) me.heard(ans, read(ans.words))
        loseShadow(w, `failed: ${ans.failed}`)
        return
      }
      // As for the mover (#398): only a clean step resets the back-off, not the figure a new shadow makes first.
      const t0 = streamOn() ? performance.now() : 0
      if (ans.words) { if (ans.step) shadowLosses = 0; me.heard(ans, read(ans.words)) }
      if (t0) streamHeld(HELD.shadow, performance.now() - t0)
    }
    w.onerror = (e) => { e.preventDefault(); report.notes.push(`shadow: ${e.message}`); loseShadow(w, `error: ${e.message || 'worker error'}`) }
    return w
  }
  // One lost after another, until one answers, is hired again later each time, 30 s apart at most (#330), and a core
  // from Studio that three in a row failed on is let go, as world.ts lets its makers' go: a shadow that fails every
  // time was a worker, its core and the Bay's tiles made anew every 2 s for as long as the page lived.
  let shadowLossesTotal = 0
  let lastShadowReason = ''
  const loseShadow = (w: Worker | null, reason = 'lost') => {
    if (!w || w !== shadow) return
    shadowLossesTotal++
    lastShadowReason = reason.slice(0, 300)
    const wasOn = me.on
    w.terminate()
    shadow = null
    shadowAge++
    if (wasOn) me.walk(false)
    if (++shadowLosses >= 3 && recoreUrl) {
      const droppedUrl = recoreUrl
      recoreUrl = null
      recoreModule = null
      shadowCoreReverted = true
      report.notes.push(`core reverted (shadow): ${droppedUrl} after ${shadowLosses} losses`)
      telemetry?.event('core_reverted', { which: 'shadow', url: droppedUrl, failures: shadowLosses })
    }
    setTimeout(() => {
      if (shadow || lost) return
      const hired = shadow = hireShadow()
      if (STREAM) hired.postMessage({ bay: [Math.round(pose.x * M), Math.round(pose.z * M)] } as never)
      const done = world.done()
      if (done.length) hired.postMessage({ edit: stream(done), after: -1, age: shadowAge } satisfies Ask)
      if (wasOn) me.walk(true)
    }, rehireDelay(shadowLosses))
  }
  if (far) shadow = hireShadow()
  const me = person({ kind: (x, y, z) => core.world_kind(x, y, z), send: (ask) => far ? shadow?.postMessage({ ...ask, age: shadowAge }) : mover.postMessage(ask), wake: () => { if (!far) bodies = Math.max(bodies, 1) }, own: !!far, input: controls, hud: over, pose, folk, seed: seedOf(others?.name ?? 'me'), name: others?.name })
  // The residents go round this person's own body when it is on its feet, and round everyone else who is here.
  const waysFull: (readonly [number, number, number])[] = []
  inTheWay = () => { waysFull.length = 0; const f = me.feet; if (f) waysFull.push(f.at); if (others) for (const at of others.standing()) waysFull.push(at); return waysFull }
  // In the Bay in tiles the body's own core holds the ground round the eye too, asked again as it moves: without it a
  // person who got down in a shared world fell through a world their core did not have (#526).
  if (STREAM && far) { const tell = () => shadow?.postMessage({ bay: [Math.round(pose.x * M), Math.round(pose.z * M)] } as never); tell(); setInterval(tell, 500) }
  // In a lobby (#526, arrival.ts): whoever joins is set down on their feet in a place of their own, round where the
  // host's world says one arrives if this page finds something to stand on there, else round the realm's meeting place
  // (local.ts `meet`), once the tiles there have come and the visitor is past the first view, if it is up (an address's
  // join): nothing moves under the still picture. Until then the keys move nothing; if the eye is moved from where the
  // page opened it anyway (the console, a check), it is left where it was put. `engine.arrival` says how it went.
  const arrival: { state: 'waiting' | 'standing' | 'eye' | 'moved'; round?: 'host' | 'own'; at?: number[]; yaw?: number } = { state: 'waiting' }
  // (An address that says where the eye is, `?at=`, is kept as realms.ts keeps it: nothing is set down.)
  let arriving = joined && !query.has('at') ? controls.push({ name: 'arriving', solid: true }) : null
  const arrived = (state: typeof arrival.state) => { if (arrival.state === 'waiting') arrival.state = state; arriving?.(); arriving = null }
  // (A world that never says where one arrives, in a minute: the keys are given back, and the eye stays.)
  let settling = false
  if (joined) setTimeout(() => { if (!settling) arrived('eye') }, query.has('at') ? 0 : 60_000)
  // (Any move counts: nothing of the page's own moves the eye while the keys are held still, and a check may put it a metre off.)
  const openedAt = [pose.x, pose.y, pose.z], moved = () => Math.hypot(pose.x - openedAt[0], pose.y - openedAt[1], pose.z - openedAt[2]) > 0.05
  const settle = async (told: unknown) => {
    settling = true
    const [{ LENS, said, stand }, within] = await Promise.all([import('./arrival.ts'), lists()])
    const host = said(told), own = said(LOCAL?.meet ?? LOCAL?.arrive)
    if (!own) return arrived('eye')
    // A host that names no place sends the realm's own arrival (serve.mjs `groundWord`): the first view's eye, no place to stand.
    const landing = LOCAL?.arrive ? said(LOCAL.arrive) : null
    const named = host && within(host.x, host.z) && !(landing && Math.hypot(host.x - landing.x, host.z - landing.z) < 1) ? host : null
    const middles = named ? [named, own] : [own]
    for (const m of middles) { mover.postMessage({ bay: [m.x, m.z] } as never); shadow?.postMessage({ bay: [m.x, m.z] } as never) }
    await Promise.race([Promise.all(middles.map((m) => nearMain(inner, m.x, m.z))), new Promise((r) => setTimeout(r, 20_000))])
    // A moment for where everyone already here stands to be heard; and the first view, if it is up, left.
    await new Promise((r) => setTimeout(r, 800))
    while (first && !first.engaged && arrival.state === 'waiting') await new Promise((r) => setTimeout(r, 200))
    if (arrival.state !== 'waiting') return
    if (moved()) return arrived('moved')
    const found = stand({ host: named, own, spot: joined!.spot, others: others?.standing() ?? [], ground: { within, feet: (x, z) => core.feet_at(Math.round(x), Math.round(z)), kind: (x, y, z) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)) } })
    if (!found) return arrived('eye')
    const [x, f, z] = found.at
    shadow?.postMessage({ bay: [x, z] } as never)
    jumpEye({ x: x / M, y: (f + 18.5) / M, z: z / M, yaw: found.yaw, pitch: found.pitch })
    // The realm's own lens, not the first view's long one: whoever stands beside is in the picture.
    fov = canvas.clientHeight > canvas.clientWidth ? LENS.upright : LENS.wide
    me.view = 'behind'
    me.walk(true)
    // Its feet, once its core has said: where it was set down, or it is taken up and left an eye over that place.
    const stood = () => !!me.feet && Math.abs(me.feet.at[1] - f) <= 10 && Math.hypot(me.feet.at[0] - x, me.feet.at[2] - z) <= 10
    for (const until = performance.now() + 8000; performance.now() < until && !stood();) await new Promise((r) => setTimeout(r, 100))
    if (!stood()) { me.walk(false); jumpEye({ x: x / M, y: (f + 16.5) / M, z: z / M }); return arrived('eye') }
    // The look from where the eye rides (behind and over the body; higher and further back on a phone held upright):
    // at the ground 10 m ahead of the feet, so that a wish made at once is made there and not down the hill beyond.
    // Where it rides turns on the look itself (person.ts `behindAt`), so the two are found together, from the feet;
    // not from where the eye is this frame, which may be on its way there still (the look then fell 10.4 or 11.4 m
    // ahead by which frame it was).
    const ax = x + Math.sin(found.yaw) * 100, az = z - Math.cos(found.yaw) * 100, ay = core.feet_at(Math.round(ax), Math.round(az))
    if (Number.isFinite(ay)) {
      let pitch = found.pitch
      for (let i = 0; i < 8; i++) { const eye = behindAt([x, f, z], found.yaw, pitch); pitch = Math.max(-0.6, Math.min(0.05, Math.atan2(ay - eye[1], Math.hypot(ax - eye[0], az - eye[2])))) }
      pose.pitch = pitch
    }
    Object.assign(arrival, { round: found.round, at: found.at, yaw: found.yaw })
    arrived('standing')
  }
  // Whoever rides from this page is seen in their seat (#367): from behind, the kart went up the street with nobody in it.
  // The page places its own rider each frame where the thing is, so they are not the tenth of a second behind that others see them.
  const seated: Person = { at: [0, 0, 0], yaw: 0, seed: seedOf(others?.name ?? 'me'), move: { move: NAMED.drive, t: 10 }, own: true }
  folk.from.push((_view, seconds) => {
    const r = alive.rider
    if (!r || alive.inside) return []
    const [qx, qy, qz, qw] = r.frame
    const headOff = r.enclosed && r.cabinHeight ? Math.max(6, r.cabinHeight - 1.5) : 12
    // Rotate the head offset by the vehicle's frame so the near-camera hide check matches the inverted cabin.
    const hx = 2 * (qx * qy - qw * qz) * headOff, hy = (1 - 2 * (qx * qx + qz * qz)) * headOff, hz = 2 * (qy * qz + qw * qx) * headOff
    /* With the eye brought right in over them (a wall behind), their own figure is not drawn in its way: as on foot. */
    if (Math.hypot(pose.x * M - (r.at[0] + hx), pose.y * M - (r.at[1] + hy), pose.z * M - (r.at[2] + hz)) < 9) return []
    seated.at = r.at; seated.yaw = r.localYaw; seated.frame = r.frame; seated.time = seconds
    seated.inCar = r.enclosed
    seated.cabinHeight = r.cabinHeight
    seated.cabinHalfW = r.cabinHalfW
    seated.move = { move: r.enclosed ? NAMED.drive : NAMED.sit, t: 10 }
    seated.look = me.carry ? { ...(me.limbs.look ?? {}), carry: me.carry } : me.limbs.look
    return [seated]
  })
  controls.always('KeyB', () => { if (resetInProgress) return true; me.walk(!me.on); return true })
  // ── 3D Minimap, Full-Screen Map & GPS Navigation ────────────────────────
  let mapLastX = pose.x, mapLastZ = pose.z, mapLastT = performance.now(), mapSpeed = 0
  let townCenter: [number, number] | null = null
  let entryCtrl: import('./entry.ts').EntryController | null = null
  /** Trips from the map under way (`onVisit`): the Cleave is held over while any is (#332). */
  let visiting = 0
  let sfMapPromise: Promise<boolean> | null = null
  let sfPlacesPromise: Promise<PlacesPayload | null> | null = null
  const ensurePlacesPayload = (): Promise<PlacesPayload | null> => {
    if (!BAY_ON) return Promise.resolve(null)
    return (sfPlacesPromise ??= placesData().then((buf) => {
      if (!buf) { sfPlacesPromise = null; return null }
      try {
        const parsed = JSON.parse(new TextDecoder().decode(buf)) as PlacesPayload
        if (!parsed || !Array.isArray(parsed.shops) || !Array.isArray(parsed.plazas)) { sfPlacesPromise = null; return null }
        cachedPlaces = parsed
        mapSys?.setPlacesData(parsed)
        releasePlacesData()
        return parsed
      } catch {
        sfPlacesPromise = null
        return null
      }
    }).catch(() => { sfPlacesPromise = null; return null }))
  }
  let navDataMod: typeof import('./nav-data.ts') | null = null
  let mapSysPromise: Promise<MapSystem | null> | null = null
  const ensureMapSystem = (): Promise<MapSystem | null> => {
    if (mapSys) return Promise.resolve(mapSys)
    return (mapSysPromise ??= Promise.all([import('./minimap.ts'), import('./nav-data.ts')]).then(([{ createMapSystem }, navMod]) => {
      navDataMod = navMod
      mapSys = createMapSystem({
        device, format: gpu.format, input: controls, hud: over,
        layer: (ctx, map) => { racing?.mapLayer(ctx, map); policeFeat?.mapLayer(ctx, map) },
        markers: () => garagesFeat?.markers() ?? [],
        day: () => march.day,
        engaged: () => first?.engaged ?? true,
        paused: () => paused,
        player: () => {
          const r = alive.rider, f = me.feet
          const x = r ? r.at[0] / M : f ? f.at[0] / M : pose.x
          const y = r ? r.at[1] / M : f ? f.at[1] / M : pose.y
          const z = r ? r.at[2] / M : f ? f.at[2] / M : pose.z
          // Heading: use rider yaw when driving, camera yaw when walking/flying so minimap rotates responsively with look!
          const yaw = r ? r.yaw : pose.yaw
          const now = performance.now(), dt = Math.max(0.016, (now - mapLastT) / 1000)
          if (dt > 0.04) {
            const inst = Math.hypot(x - mapLastX, z - mapLastZ) / dt
            mapSpeed += (Math.min(120, inst) - mapSpeed) * 0.25
            mapLastX = x; mapLastZ = z; mapLastT = now
          }
          const tel = alive.telemetry
          const liveSpeed = tel ? tel.kmh / 3.6 : mapSpeed
          return { x, y, z, yaw, speed: liveSpeed, driving: !!r, flying: !r && !me.on, drifting: tel?.drifting ?? false, slip: tel?.slip ?? 0 }
        },
        onEngage: () => { void ensureMap() },
        onOpen: () => { entryCtrl?.cancelDive() },
        onVisit: async (x, z, name, cam) => {
          // The trip is asked for: the Cleave is over, and held so until the eye is there (`stepSpells`, #332). The mover's
          // world goes ahead to where it ends at once, and the eye follows seconds later (a dive, a still, a plain wait).
          cleave?.clear()
          visiting++
          try {
            if (resetTeardown) await resetTeardown
            telemetry?.noteTeleport({ reason: 'visit' })
            if (entryCtrl) await entryCtrl.visit(x, z, name, cam)
            else await classicVisit(x, z, name)
          } finally { visiting-- }
        },
        interior: () => interiorSys?.indoorMapState() ?? walkInSys?.indoorMapState() ?? null,
      })
      if (cachedPlaces) mapSys.setPlacesData(cachedPlaces)
      return mapSys
    }).catch((e: unknown) => { mapSysPromise = null; console.warn('minimap init failed:', e); return null }))
  }
  const loadSfMap = (tries: number): Promise<boolean> => Promise.all([ensureMapSystem(), mapData()]).then(([ms, bytes]) => {
    const parsed = bytes && navDataMod ? navDataMod.parseMap(bytes, LOCAL?.name ?? 'San Francisco') : null
    if (parsed && ms) {
      ms.setMapData(parsed)
      if (arrivalAsked && !loaderDismissed) loading.progress(0.96)
      if (seen.near) void ensurePlacesPayload()
      return true
    }
    if (tries > 1) return new Promise<boolean>((r) => setTimeout(() => void loadSfMap(tries - 1).then(r), 8000))
    return false
  })
  const ensureMap = (): Promise<boolean> => {
    if (mapSys?.ready) { if (seen.near) void ensurePlacesPayload(); return Promise.resolve(true) }
    if (!BAY_ON) return ensureMapSystem().then((ms) => { if (!ms || !navDataMod) return false; townCenter = [pose.x, pose.z]; ms.setMapData(navDataMod.buildTownMap(core, pose.x, pose.z)); return true })
    return (sfMapPromise ??= loadSfMap(3).then((ok) => { if (!ok) sfMapPromise = null; return ok }))
  }
  const classicVisit = async (x: number, z: number, name: string) => {
    if (resetTeardown) await resetTeardown
    const gen = resetGen
    const gx = Math.round(x * M), gz = Math.round(z * M)
    over.notice(`Going to ${name}…`, 2500)
    if (alive.riding) alive.mount(null)
    if (me.on) me.walk(false)
    if (STREAM) {
      mover.postMessage({ bay: [gx, gz] } as never)
      shadow?.postMessage({ bay: [gx, gz] } as never)
      await Promise.race([underfoot(inner, gx, gz), new Promise((r) => setTimeout(r, 6000))])
      if (resetGen !== gen) return
      void nearMain(inner, gx, gz)
    }
    const floor = Math.max(core.ground_at(gx, gz), core.feet_at(gx, gz)) / M
    jumpEye({ x, y: Math.max(12, floor + 22), z, pitch: -0.22 })
    over.notice(`Arrived at ${name}`, 3000)
  }
  if (!LOCAL) await ensureMapSystem()
  // The arrival opens on the map (#711): defer minimap + map.bin until after `nearPicture` so it overlaps the loader dissolve instead of stalling cold boot (#840).
  else if (!globalThis.VW_LANDING) void nearPicture.then(() => { setTimeout(() => { void (arrivalAsked ? ensureMap() : ensureMapSystem()) }, 0) })
  const startCarplay = () => {
    if (features.started('carplay')) return
    features.start('carplay', {
      device, format: gpu.sceneFormat, living: alive,
      minimap: () => mapSys,
      radio: () => ears?.radio.state ?? null,
      hour: () => hour ?? 12,
      district: () => document.querySelector('#where > div')?.textContent?.trim() ?? '',
      cameraFeed: (id: string) => pillars?.cameraFeed(id) ?? null,
    })
  }
  if (!LOCAL || stageWorkbench) startCarplay()
  else if (!globalThis.VW_LANDING) void afterDissolve.then(startCarplay)
  watchers.add((gap) => {
    mapSys?.frame(gap / 1000)
    if (!BAY_ON && townCenter && navDataMod && Math.hypot(pose.x - townCenter[0], pose.z - townCenter[1]) > 650) {
      townCenter = [pose.x, pose.z]
      mapSys?.setMapData(navDataMod.buildTownMap(core, pose.x, pose.z))
    }
  })
  controls.always('KeyM', (e) => {
    if (resetInProgress) return true
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return false
    if (e.shiftKey) { flags ^= MIRRORS; return true }
    if (first && !first.engaged) return false
    if (mapSys) mapSys.toggle()
    else void ensureMapSystem().then((ms) => ms?.toggle())
    return true
  })
  // What a rule says this person's body can do, and how fast the world goes (rules/bodies.mjs): the world's clock is
  // everyone's but those a rule spares, who move as they always did while all else slows.
  // A blow on this page's own person (rules/blows.mjs): thrown the way it went, or put on the ground.
  if (far) far.onblow = (b) => { if (b.push) me.push(b.push); if (b.down !== undefined) me.down(b.down) }
  if (far) far.onbodies = (b) => { tempo.rate = b.clock.rate; me.clock = b.clock.spare.includes(far.me) ? 1 : b.clock.rate; me.can = b.can[far.me] ?? {}; me.limbs = b.figure?.[far.me] ?? {}; const to = b.seat?.[far.me] ?? null; if (to !== seatedOn) { seatedOn = to; const thing = to ? alive.things.find((t) => t.ref === to) : null; if (thing) alive.mount(thing); else if (alive.riding) alive.mount(null) } }
  /** The living thing a rule has seated this page's person on (its record's id), as last told. */
  let seatedOn: string | null = null
  if (query.get('walk') === '1') me.walk(true)
  if (far) folkClock.now = far.clock
  if (far) worldHour = () => far.realm.look?.hour ?? 11
  /** How this page has a thing made (ask.ts): the ask bar, the wand and the checks all ask through this. */
  /** Where this page's eye is and looks, in whole cells: what an ask is asked from. */
  const gaze = (): { eye: [number, number, number]; toward: [number, number, number]; feet?: [number, number, number] } => { const v = view(), f = me.on ? me.feet : null; return { eye: [Math.round(v.eye[0]), Math.round(v.eye[1]), Math.round(v.eye[2])], toward: [v.forward[0], v.forward[1], v.forward[2]], ...(f ? { feet: [Math.round(f.at[0]), Math.round(f.at[1]), Math.round(f.at[2])] as [number, number, number] } : {}) } }
  // A realm the page runs alone, whose rules allow it (local.ts `making`): things are made in the page itself, by the
  // engine's own maker (page/maker.ts), fetched once the bar is first used in the realm. Elsewhere: the helper.
  // In a lobby joined through a door (#526) the same: the maker asks the world on the host's machine, as this page's person.
  const makesHere = MAKING && (!far || !!joined)
  /** The model the maker asks (`engine.making.model`: { system, prompt, pictures } to { text }): the visitor's own, through page/connect.ts, set below; null: none, and the bar says so. */
  const makingSeam: { model: import('./maker.ts').Model | null } = { model: null }
  const wishes = makesHere ? later(() => import('./maker.ts').then(({ pageMaker }) => pageMaker({
      core, made, alive, eye: gaze, by: () => joined?.you ?? 'visitor', hud: over, ...(joined ? { lobby: { fetch: joined.fetch, may: () => joined.may() } } : {}), shelf: new URL('shelf/', location.href).href, core_url: new URL('./core.wasm', import.meta.url).href, hold: (x, z) => underfoot(inner, x, z), model: () => makingSeam.model,
      // As the page lays its own: finer cells only where every box of the world they reach takes them (`taken`).
      lay: (edit, at) => { if (resetInProgress) return false; telemetry?.noteUnreplayableEdit('lay'); if (edit.words[0] < 3) { make(edit, at); return true } put(); if (!taken(edit)) return false; waiting++; mover.postMessage({ edit: edit.words, after: heard, release: at } satisfies Ask); return true },
    }))) : asker(gaze, () => others?.name ?? 'someone')
  /** The things made in this world, as the world tells of them (things.ts). Without a shared world there are none. */
  const made = things()
  /** What becomes of a wish: asked, and shown at its place as it goes (making.ts). */
  /** How one steps into a realm that was just made: a portal to it, once there is one (set below); until then the page is opened there. */
  let enterRealm = (id: string) => { const to = new URLSearchParams(location.search); to.set('realm', id); to.delete('shared'); location.assign(`${location.pathname}?${to}`) }
  /** The line to type on, opened with a new realm's words begun and the caret after them: from the wheel, and again when a realm was asked for with nothing said of it. */
  const beginRealm = () => { over.line.show(); const line = document.querySelector<HTMLInputElement>('#line'); if (line) { line.value = 'Create a realm called '; line.dispatchEvent(new Event('input', { bubbles: true })); line.focus(); line.setSelectionRange(line.value.length, line.value.length) } }
  // Words that say only that a realm is wanted are not sent to be made: the line stays, in the same turn of the keys, so that what is typed next is its idea.
  over.line.take((ask, dry) => {
    if (ask.picture || ask.link || !/\brealm\b/i.test(ask.wish ?? '') || (ask.wish ?? '').replace(/\b(please|create|make|new|start|open|build|imagine|a|an|the|realm|called|named|me|us)\b/gi, '').replace(/[^\p{L}\p{N}]+/gu, '')) return false
    if (dry) return true
    over.notice('Say what the realm is: a name, a place, what happens there', 6000)
    queueMicrotask(beginRealm)
    return true
  })
  const wish = making(over, wishes, gaze, (id) => enterRealm(id), () => setTimeout(beginRealm, 0))
  // The visitor's own AI (#526, page/connect.ts): asked for what nothing kept answers, fetched the first time it is needed.
  let connected: Promise<import('./connect.ts').Connect> | null = null
  let asking: import('./ask.ts').Ask | null = null
  if (makesHere) wish.on((stage, ask) => { if (stage.stage === 'asking') asking = ask; else if (stage.stage === 'done' && ask === asking) asking = null })
  const connecting = () => (connected ??= import('./connect.ts').then(({ connect }) => connect({ hud: over, input: controls, wish, asking: () => asking }), (e) => { connected = null; throw e }))
  if (makesHere) {
    const model: import('./maker.ts').Model = (q, tell) => connecting().then((c) => c.ask(q, tell))
    model.ready = (ask) => connecting().then((c) => c.ready(ask))
    makingSeam.model = model
  }
  /** What is seen at the place meanwhile: the world's loose cells gathering there (gather.ts). */
  const gathering = gather(debris, smoke, wish, made)
  // What is kept, shown as a ghost where it would stand while its words are typed (#220).
  const ghost = kept(over, wishes, falling, wish)
  over.line.starters = ['a market stall with a striped awning', 'a red telephone box', 'a park bench under a lamp', 'a fountain']
  // What the bar says Enter will do is what making will do with the words (making.ts `says`).
  over.line.means = (text) => wish.says(text)
  // A realm whose rules allow no models has no bar to type a wish on (local.ts): spells from the kept library are cast with the wand.
  // One that makes things in the page has it once the visitor is in the realm, starting from what is kept.
  const askBar = document.querySelector<HTMLElement>('#ask')
  if (!RULES.models && !makesHere) askBar?.style.setProperty('display', 'none')
  if (makesHere) { over.line.starters = []; first?.during(() => { askBar?.style.setProperty('display', 'none'); return () => askBar?.style.removeProperty('display') }) }
  over.line.onask = (ask) => {
    if (makesHere) return void wish(ask)
    if (!RULES.models) return over.notice('Nothing is made from words in this realm', 5000)
    // Things are made in a world that is kept and shared; and by a helper on the asker's own machine.
    if (!far) return over.notice('Things are made in a shared world: open this page with ?shared=1', 7000)
    if (!wishes.known) return over.notice('To make things, run node helper.mjs on your machine and open the address it prints', 9000)
    void wish(ask)
  }
  // ── Realms (#264) ───────────────────────────────────────────────────────
  // Stepping from the world this page is in to another that the server keeps, with no loading (realms.ts). `leave`
  // is everything this file holds of a world: bodies on their way and lying, cells waiting to be put, fire and
  // water, the made things' records, the edits the sectors and this thread's core were told of.
  const began: Pose = { ...pose }
  let afoot = false, heldKeys: string[] = []
  const realm = far ? realms({
    far, began, ...(joined ? { land: (a: unknown) => void settle(a) } : {}),
    leave: (trade) => {
      resetTaa()
      // On foot, the body is taken up first: its own core is about to forget the world it stands on, and it is set down again on arriving.
      afoot = me.on
      // Taking the body up lets go of every key (input.ts `push`): those held to move are held still when it is set down.
      heldKeys = afoot ? ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'ShiftRight'].filter((code) => controls.held(code)) : []
      if (afoot) me.walk(false)
      shadow?.postMessage({ forget: true })
      for (const piece of moving.values()) piece.destroy()
      for (const l of lying) l.piece.destroy()
      moving.clear(); lying = []; clearPutting(); asked.length = 0; shocks.length = 0; cuts.length = 0; placedLamps.length = 0
      roadTracks.clear(); carWheels.clear(); cleave?.clear(); rewind?.end(); rewind?.forget(); rubble?.clear(); smoke.clear(); debris.clear(); grass?.clear(); grassNeedsRefresh = true; lastBlast = null
      heard = 0; waiting = 0; bodies = 0; burning = 0; running = false; flames = new Float32Array(0)
      for (const id of [...made.all.keys()]) made.heard({ by: '', gone: id }, false)
      // The sun's maps are drawn again where the old world's edits were, once those sectors have been made again.
      if (trade) { trade(); adopted = true } else for (const e of world.swap([])) spoiled.push({ box: e.box })
      core.world_forget()
    },
    came: () => { adopted = false },
    // On foot the body is set down where it is to be, and the eye put back where it rides: it stays there until the body is made.
    place: (to, body) => { jumpEye(body ?? to); if (afoot) { afoot = false; me.walk(true); for (const code of heldKeys) dispatchEvent(new KeyboardEvent('keydown', { code })) } jumpEye(to) },
    arrival: (a) => ({ x: a.at[0] / M, y: (a.at.length === 3 ? a.at[1] : core.feet_at(a.at[0], a.at[a.at.length - 1])) / M + 1.65, z: a.at[a.at.length - 1] / M, yaw: a.yaw, pitch: a.pitch }),
    look: (l) => { setHour(l?.hour !== undefined ? l.hour : ownLook.hour); march.rain = l?.rain ?? ownLook.rain; realmLook.grade = l?.grade ?? null; realmLook.tint = l?.tint ?? [1, 1, 1] },
    made: () => ({ shown: far.live && world.levels.every((l) => l.whole.high.every((h, a) => h - l.whole.low[a] >= l.grid[a] / 2)), near: far.live && world.levels.slice(0, 3).every((l) => l.whole.high.every((h, a) => h - l.whole.low[a] === l.grid[a])) && world.stats.stale === 0, whole: far.live && world.stats.wanted === 0 && world.stats.stale === 0, sectors: world.stats.made, edits: world.done().length }),
  }) : null
  if (far) far.onecho = (echo, live) => {
    if (echo.blast || echo.edit) asked.push(echo.by === far.me)
    made.heard(echo, live)
    if (echo.blast) struck(echo.blast, echo.radius ?? force, live)
    else if (echo.edit && echo.box) { telemetry?.noteUnreplayableEdit('echo'); put(); change({ words: Int32Array.from(echo.edit), box: echo.box }) }
  }

  /** Sets alight what can burn round what is straight ahead. Returns where, or null for sky. */
  const ignite = async (radius = 4) => {
    if (resetInProgress || blockIfShielded()) return null
    const age = moverAge, v = view(), hit = await march.pick(v)
    if (!hit || resetInProgress || moverAge !== age) return null
    const at = v.eye.map((e, a) => Math.round(e + v.forward[a] * (hit.t + 1))) as [number, number, number]
    telemetry?.edit({ op: 'ignite', at, radius })
    // The answer says how many cells burn, which is what keeps the mover asked from then on.
    mover.postMessage({ ignite: at, radius, tick: 0 } satisfies Ask)
    return { at, ...hit }
  }

  let lastPoliceRadioClock = -100
  /** Acoustic/visual gunfire shock for nearby crowds and traffic (distinct from cratering blast shocks, #859). */
  const emitGunshotShock = (at: readonly number[], radius: number) => {
    if (far || resetInProgress) return
    const t = folkClock.now()
    for (let i = shocks.length - 1; i >= Math.max(0, shocks.length - 8); i--) {
      const prev = shocks[i]
      if (prev.kind !== 'gunshot') continue
      const dtShock = t - prev.t
      if (dtShock >= 0 && dtShock < 0.35 && Math.hypot(prev.at[0] - at[0], prev.at[1] - at[1], prev.at[2] - at[2]) < 60) return
    }
    shocks.push({ at: [at[0], at[1], at[2]], radius, t, kind: 'gunshot' })
    policeFeat?.reportCrime('gunfire', [at[0], at[1], at[2]])
    if (ears && (t - lastPoliceRadioClock >= 10 || t < lastPoliceRadioClock)) {
      const copAt = streetLife ? resolvePoliceRadioTarget(at, streetLife.snapshot(at[0], at[2], 1200)) : null
      if (copAt && ears.combat.policeShotsFired({ at: copAt, after: 0.35 })) lastPoliceRadioClock = t
    }
  }

  /** A cannon's shot: a steel ball 80 cm across, sent the way the eye looks at 42 m a second. What it strikes breaks. */
  const shoot = () => {
    if (resetInProgress || blockIfShielded()) return
    const v = view()
    const h = weaponHolder()
    let from: [number, number, number]
    let vel: [number, number, number]
    let aimDir: [number, number, number]
    let cannonHit: RayHit | null = null
    let cannonReach = 1200
    if (h) {
      const d = v.forward
      const minAhead = Math.max(0, (h.feet[0] - v.eye[0]) * d[0] + (h.feet[1] + 13 - v.eye[1]) * d[1] + (h.feet[2] - v.eye[2]) * d[2] + 8)
      let hit = rayHit(v.eye, d, 1200)
      if (hit && hit.dist < minAhead) hit = rayHit([v.eye[0] + d[0] * minAhead, v.eye[1] + d[1] * minAhead, v.eye[2] + d[2] * minAhead], d, 1200 - minAhead)
      cannonHit = hit
      const target: V3 = hit ? [hit.pos[0], hit.pos[1], hit.pos[2]] : [v.eye[0] + d[0] * 1200, v.eye[1] + d[1] * 1200, v.eye[2] + d[2] * 1200]
      from = [h.feet[0] + d[0] * 10, h.feet[1] + 13 + d[1] * 10, h.feet[2] + d[2] * 10]
      const toTarget = [target[0] - from[0], target[1] - from[1], target[2] - from[2]]
      cannonReach = hit ? Math.hypot(toTarget[0], toTarget[1], toTarget[2]) : 1200
      aimDir = unitV(toTarget)
      vel = [aimDir[0] * 420, aimDir[1] * 420, aimDir[2] * 420]
    } else {
      from = [v.eye[0] + v.forward[0] * 14, v.eye[1] + v.forward[1] * 14, v.eye[2] + v.forward[2] * 14]
      aimDir = unitV(v.forward)
      cannonHit = rayHit(from, aimDir, 1200)
      cannonReach = cannonHit?.dist ?? 1200
      vel = [aimDir[0] * 420, aimDir[1] * 420, aimDir[2] * 420]
    }
    const muzzle: V3 = [from[0] - aimDir[0] * 2.5, from[1] - aimDir[1] * 2.5, from[2] - aimDir[2] * 2.5]
    smoke.glint(muzzle, 3.4)
    smoke.exhaust(muzzle, aimDir, true, false)
    smoke.paint(
      [muzzle[0] + aimDir[0] * 2.5, muzzle[1] + aimDir[1] * 2.5, muzzle[2] + aimDir[2] * 2.5],
      [aimDir[0] * 36, aimDir[1] * 36 + 6, aimDir[2] * 36],
      [0.46, 0.45, 0.44],
      true,
    )
    smoke.paint(muzzle, [aimDir[0] * 16, aimDir[1] * 16 + 8, aimDir[2] * 16], [0.34, 0.34, 0.36], true)
    debris.spark(muzzle, 16, { dir: aimDir, speed: 125, spread: 0.42, lasts: 0.36, size: 0.16 })
    telemetry?.edit({ op: 'shoot', from, speed: vel, radius: 4 })
    mover.postMessage({ ball: { from, speed: vel, radius: 4, kind: 12 | (5 << 8) } } satisfies Ask)
    emitGunshotShock(from, 34)
    const folkReach = cannonHit?.npcSeed !== undefined ? cannonReach + 4 : cannonReach
    const folkHit = shootFolk(from, aimDir, folkReach, 'cannon')
    if (folkHit) {
      debris.spark(folkHit.pos, 10, { dir: [-aimDir[0], -aimDir[1], -aimDir[2]], speed: 70, spread: 0.7, lasts: 0.3, size: 0.14 })
      smoke.paint(folkHit.pos, [aimDir[0] * 18, aimDir[1] * 18 + 6, aimDir[2] * 18], [0.55, 0.52, 0.48], true)
      knock(folkHit.pos, 14, 18)
    }
    if (cannonHit?.car && cannonHit.dist < 18) hitVehicleBody(cannonHit, aimDir, 'cannon')
    // Until the answer says how many bodies there are, there is at least this one to move.
    bodies = Math.max(bodies, 1)
  }

  /** An edit of the page's own making, told to the mover, which is then asked what it left unheld round `at`. */
  const make = (edit: Edit, at: [number, number, number]) => {
    if (resetInProgress) return
    waiting++
    mover.postMessage({ edit: edit.words, after: heard, release: at } satisfies Ask)
    if (far) return
    put()
    change(edit)
  }

  /** Puts a ball of brick a metre across against what is ahead. With nothing under it, it falls. */
  const place = async () => {
    if (resetInProgress) return null
    const age = moverAge, v = view(), hit = await march.pick(v)
    if (!hit || resetInProgress || moverAge !== age) return null
    const at = v.eye.map((e, a) => Math.round(e + v.forward[a] * (hit.t - 6))) as [number, number, number]
    telemetry?.edit({ op: 'place', at, radius: 5, kind: 8 | (30 << 8) })
    make(ball(at[0], at[1], at[2], 5, 8 | (30 << 8)), at)
    return { at, ...hit }
  }

  // ── Small Magic (#226) and the live tools (#166) ──────────────────────────
  // The Cleave (tool 6), time stopped and wound back (T), grass, thrown rubble, and the weapons after the first
  // seven tools. Each is made off the first frame and does nothing until it is there.
  type V3 = [number, number, number]
  /** How far off a cut looks for what it was drawn across (cells): 102 m, the core's most. What it finds it cuts through
   * whole (bodies.rs `cleave_targets`); the ground under the stroke is cut only to 45 m. */
  const CLEAVE_REACH = 1024
  /** How fast the world goes for the spells this frame (the Cleave's slowing times time's stopping), and the wall's seconds owed to what the Cleave holds up. */
  let spellRate = 1, hangOwed = 0, moverHanging = 0, envTold = ''
  /**
   * How fast the world goes: its own pace (a shared world's), times the spells', times a race's Zone (features/racing.ts
   * `timeScale`). The one product every clock of the world reads; the racing mix hears the Zone from it alone.
   */
  const worldPace = () => (isMenuPaused() ? 0 : tempo.rate * spellRate * (racing?.timeScale ?? 1))
  /** Bodies asleep with nothing under them, as the mover last counted them (#370): for the flight recorder. */
  let asleepUnsupported: NonNullable<Answer['asleepUnsupported']> | null = null
  /** T went down for time while the hands held nothing to throw (hands.ts takes T then): held, time is wound back. */
  let timeKey = false
  /** Wheels a living thing has lost (#166, told.ts `live`), for the wheels drawn on it. */
  const wheelsOff = new Map<number, number>()
  /** Whoever waits for a ragdoll's id, and for a cut's answer, in the order asked. */
  const ragdollMade: ((id: number) => void)[] = [], cleftWaiters: (() => void)[] = []
  /** What the spells and blasts do to the whole picture, filled anew each frame (glow.ts). */
  const fx = postFx()
  /** Its plain numbers as they are with nothing on, put back each frame before the spells fill theirs. */
  const fxNone = (({ view: _v, depthUv: _d, line: _l, rings: _r, seam: _s, shock: _k, hole: _h, doomTint: _t, ...plain }) => plain)(postFx())
  /** The last blast seen, for its frame of ink and its ring in the air. */
  let lastBlast: BlastFlashState | null = null
  const inkGate = createInkGate()
  const reducedMotion = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null
  const unitV = (a: readonly number[]): V3 => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l] }
  const turnV = (q: readonly number[], v: readonly number[]): V3 => { const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0]); return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)] }

  /** The first solid cell, loose piece OBB, NPC capsule, or street-vehicle OBB along `(from, dir)` within `reach` cells. */
  const rayHit = (from: readonly number[], dir: readonly number[], reach: number): RayHit | null => traceWorldRay(from, dir, reach, {
    worldKind: (x, y, z) => core.world_kind(x, y, z),
    moving,
    people: folkSeen.values(),
    streetRaycast: streetLife ? (o, d, max) => streetLife!.raycast(o, d, max) : undefined,
    isVehicleBody: (id) => alive.things.some((t) => t.id === id && (t.controls ?? 'drive') === 'drive'),
    streetCarOfBody: streetLife ? (id) => streetLife!.carOfThing(id) : undefined,
    ignoreBodyId: alive.riding?.id,
  })
  let combatHitmarkers = loadShooterPrefs().combatHitmarkers
  let lastLaserHitmarkerAt = 0
  const triggerHitmarker = (headshot = false) => {
    if (!combatHitmarkers) return
    playedHud?.flashHitmarker(headshot)
  }
  const livingLaserAt = new WeakMap<Thing, number>()
  const hitVehicleBody = (hit: RayHit, dir: readonly number[], weapon: 'rifle' | 'rocket' | 'laser' | 'cannon') => {
    if (hit.car) {
      const isPoliceCar = hit.car.emergency === 'police' || (streetLife?.snapshot(hit.pos[0], hit.pos[2], 90).some((c) => c.id === hit.car!.id && c.emergency === 'police') ?? false)
      streetLife?.hitCar(hit.car.id, hit.pos, dir, weapon, hit.normal)
      policeFeat?.onVehicleHit(hit.car.id, isPoliceCar, weapon, hit.pos)
      if (weapon !== 'laser' || performance.now() - lastLaserHitmarkerAt > 360) {
        lastLaserHitmarkerAt = performance.now()
        triggerHitmarker(false)
      }
      return
    }
    if (!hit.bodyId) return
    const th = alive.things.find((t) => t.id === hit.bodyId)
    if (!th || (th.controls ?? 'drive') !== 'drive') return
    if (weapon === 'laser') {
      const tNow = performance.now()
      if (tNow - (livingLaserAt.get(th) ?? -9999) < 160) return
      livingLaserAt.set(th, tNow)
      if (tNow - lastLaserHitmarkerAt > 360) { lastLaserHitmarkerAt = tNow; triggerHitmarker(false) }
    } else {
      triggerHitmarker(false)
    }
    const speed = weapon === 'rocket' ? 115 : weapon === 'cannon' ? 105 : weapon === 'rifle' ? 38 : 32
    const push = weapon === 'rocket' ? 11000 : weapon === 'cannon' ? 9500 : weapon === 'rifle' ? 2400 : 1800
    alive.hit(th, hit.pos, hit.normal, speed, push)
  }
  /** A weapon's work, told to the mover and answered as a blast is. */
  const fight = (c: Combat) => { if (far || resetInProgress || blockIfShielded()) return; waiting++; mover.postMessage({ combat: c } satisfies Ask); bodies = Math.max(bodies, 1) }
  /** Emptied cells (x, y, z each, as the melee arena tells them), as one edit of the world. */
  const carveCells = (cells: Int32Array) => {
    if (far || resetInProgress || blockIfShielded() || cells.length < 3) return
    const runs: number[] = [], box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
    for (let i = 0; i + 2 < cells.length; i += 3) {
      const x = cells[i], y = cells[i + 1], z = cells[i + 2]
      if (!core.world_kind(x, y, z)) continue
      runs.push(x, x + 1, y, z, 0)
      box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.min(box[2], z); box[3] = Math.max(box[3], x + 1); box[4] = Math.max(box[4], y + 1); box[5] = Math.max(box[5], z + 1)
    }
    if (runs.length) { telemetry?.noteUnreplayableEdit('carveCells'); make(rows(Int32Array.from(runs), box as [number, number, number, number, number, number]), [cells[0], cells[1], cells[2]]) }
  }
  /** What a person is told when they go limp (ragdoll-live.ts): made, struck, and reflex-driven on the mover worker (#166, #859). */
  const limbs: RagdollMoverCallbacks = {
    ragdollSpawn: (feet) => far || resetInProgress ? 0 : new Promise<number>((done) => { ragdollMade.push(done); mover.postMessage({ ragdoll: [feet[0], feet[1], feet[2]] } satisfies Ask); bodies = Math.max(bodies, 1) }),
    ragdollHit: (id, bone, impulse, cut) => { if (resetInProgress) return false; mover.postMessage({ ragdollHit: { id, bone, impulse: [impulse[0], impulse[1], impulse[2]], cut } } satisfies Ask); bodies = Math.max(bodies, 1); return true },
    ragdollEnableReflexes: (id) => { if (far || resetInProgress) return false; mover.postMessage({ ragdollEnableReflexes: id } satisfies Ask); bodies = Math.max(bodies, 1); return true },
    ragdollBlastCover: (id, blastPos, intensity) => { if (far || resetInProgress) return false; mover.postMessage({ ragdollBlastCover: { id, blastPos: [blastPos[0], blastPos[1], blastPos[2]], intensity } } satisfies Ask); bodies = Math.max(bodies, 1); return true },
    ragdollGrab: (id, hand, anchorPos) => { if (far || resetInProgress) return false; mover.postMessage({ ragdollGrab: { id, hand, anchorPos: [anchorPos[0], anchorPos[1], anchorPos[2]] } } satisfies Ask); bodies = Math.max(bodies, 1); return true },
    ragdollReleaseGrab: (id, hand) => { if (far || resetInProgress) return false; mover.postMessage({ ragdollReleaseGrab: { id, hand } } satisfies Ask); bodies = Math.max(bodies, 1); return true },
    ragdollStandUp: (id) => { if (far || resetInProgress) return false; mover.postMessage({ ragdollStandUp: id } satisfies Ask); bodies = Math.max(bodies, 1); return true },
    onSettled: (npc) => { limp.delete(npc) },
    combatAudio: { bluntHit: (o) => ears?.combat.bluntHit(o) ?? false, bladeStab: (o) => ears?.combat.bladeStab(o) ?? false, shockwaveBoom: (o) => ears?.combat.shockwaveBoom(o) ?? false, npcVocal: (o) => ears?.combat.npcVocal(o) ?? false },
  }
  let pillarsPromise: Promise<PillarsLoop | null> | null = null
  const startPillars = () => (pillarsPromise ??= import('./pillars-loop.ts').then(({ createPillarsLoop }) => {
    pillars = createPillarsLoop({
      gpu, world, march, core: core as never, hud: over, staff, alive, moving, smoke, debris, water,
      ragdolls, limbs, folkSeen, pose, tempo, query, phone, bayOn: BAY_ON, far, view,
      canvasSize: () => [canvas.width, canvas.height],
      getEars: () => ears,
      getCarPlay: () => carplay.unit,
      getFlames: () => flames,
      getPortalToggle: () => portalToggle,
      jumpEye,
      make,
      applySnapshotEdits: (edits) => {
        if (resetInProgress) return
        put()
        for (const e of edits) {
          change(e)
          mover.postMessage({ edit: e.words, after: heard } satisfies Ask)
        }
        grassNeedsRefresh = true
      },
      flagsNow: () => flags,
      resetTemporal: resetTaa,
      onReset: (fn) => { pillarsResetHook = fn },
    })
    if (rewind) pillars.attachRewind(rewind)
    if (ears) pillars.onSoundReady(ears)
    void firstPicture.then(() => { void pillars?.restoreHashSnapshot() })
    return pillars
  }).catch((e: unknown) => { console.warn('pillars init failed:', e); return null }))
  if (!LOCAL || stageWorkbench) await startPillars()
  else if (!globalThis.VW_LANDING) void afterDissolve.then(startPillars)
  /** The most people down at once. */
  const LIMP_MOST = 12
  const localRagdolls = !far && query.get('ragdolls') !== '0'
  /** Ensures a slot is free for `seed`, evicting the oldest/farthest KO'd ragdoll if at cap (`LIMP_MOST`). */
  const ensureLimpSlot = (seed: number): boolean => {
    if (limp.has(seed) || limp.size < LIMP_MOST) return true
    const eye = view().eye
    let evictSeed: number | null = null
    let evictScore = -Infinity
    for (const [s, e] of limp) {
      if (!e.ko && e.age <= LIMP_LONGEST) continue
      const d = Math.hypot(e.at[0] - eye[0], e.at[2] - eye[2])
      const score = (d > 200 ? 10_000 : 0) + e.age * 10 + d
      if (score > evictScore) { evictScore = score; evictSeed = s }
    }
    if (evictSeed === null) return false
    limp.delete(evictSeed)
    ragdolls.forget(evictSeed)
    return true
  }
  const knockPerson = (p: Person, impulse: V3, hit: HitOrBlast, opts?: HitOptions) => {
    const seed = p.seed, token = ++limpToken
    const existing = limp.get(seed)
    const pose = ragdolls.poseFor(seed)
    // If a KO'd ragdoll sat unhit past `bodies/mod.rs::RAGDOLL_RETIRE` (30 s), drop its stale id so a follow-up shot respawns where it lies.
    if (existing && existing.age >= 29) ragdolls.forget(seed)
    const spawnAt: V3 = pose ? [pose.feetPos[0], pose.feetPos[1], pose.feetPos[2]] : [p.at[0], p.at[1], p.at[2]]
    const entry: LimpEntry = { age: 0, ko: Boolean(opts?.ko || existing?.ko || ragdolls.isKnockedOut(seed)), token, at: pose ? [pose.pelvisPos[0], pose.pelvisPos[1], pose.pelvisPos[2]] : [p.at[0], p.at[1] + 9, p.at[2]] }
    limp.set(seed, entry)
    const failed = () => { if (limp.get(seed)?.token === token && !ragdolls.poseFor(seed)) limp.delete(seed) }
    void ragdolls.onHitOrBlast(seed, spawnAt, impulse, hit, limbs, opts).then((done) => {
      if (!done) { failed(); return }
      const cur = limp.get(seed)
      if (cur && ragdolls.isKnockedOut(seed)) cur.ko = true
    }, failed)
  }
  const knockByVehicle = (p: Person, impulse: V3) => {
    if (!limp.has(p.seed) && !blockIfShielded() && ensureLimpSlot(p.seed)) {
      knockPerson(p, impulse, BONE.Pelvis)
      if (isPoliceSeed(p.seed)) policeFeat?.onOfficerHit(p.seed, 90, true)
      else policeFeat?.reportCrime('assault_civilian', [p.at[0], p.at[1], p.at[2]])
    }
  }
  /** People within `radius` of a place go limp, thrown out from it (`power`: their speed, cells a second); with `cut`, a blade's. */
  const knock = (at: readonly number[], radius: number, power: number, cut = 0) => {
    if (!localRagdolls || blockIfShielded()) return
    for (const p of folkSeen.values()) {
      const pose = ragdolls.poseFor(p.seed)
      const cx = pose ? pose.pelvisPos[0] : p.at[0], cy = pose ? pose.pelvisPos[1] : p.at[1] + 9, cz = pose ? pose.pelvisPos[2] : p.at[2]
      const o = [cx - at[0], cy - at[1], cz - at[2]], d = Math.hypot(o[0], o[1], o[2])
      if (d > radius) continue
      if (!ensureLimpSlot(p.seed)) return
      const k = power * 70 * (1 - d / radius) ** 0.5, w = unitV([o[0], Math.abs(o[1]) + d * 0.6 + 1, o[2]])
      knockPerson(p, [w[0] * k, w[1] * k, w[2] * k], cut > 0 ? { bone: BONE.Chest, cutEnergy: cut } : { radius: radius / M })
      if (isPoliceSeed(p.seed)) policeFeat?.onOfficerHit(p.seed, cut > 0 ? 120 : Math.round(power * 2), cut > 0 || power >= 35)
    }
  }
  /** Resolves per-bone capsule hits along a weapon ray (including already-downed ragdolls) and applies directional bone-scaled impulse (#859). */
  const shootFolk = (from: readonly [number, number, number], dir: readonly [number, number, number], reach: number, weapon: ShotWeapon, opts?: { caliber?: number; dt?: number }) => {
    if (!localRagdolls || blockIfShielded()) return null
    const hit = raycastFolkBones(from, dir, reach, folkSeen.values(), (seed) => ragdolls.poseFor(seed))
    if (!hit || !ensureLimpSlot(hit.person.seed)) return null
    shotFolkSeeds.add(hit.person.seed)
    const pose = ragdolls.poseFor(hit.person.seed)
    const alreadyDowned = hit.alreadyRagdoll && (pose?.mode === RAGDOLL_MODE.FullRagdoll || ragdolls.isKnockedOut(hit.person.seed))
    const impact = resolveShotImpact(hit.bone, dir, weapon, {
      caliber: opts?.caliber,
      dt: opts?.dt,
      alreadyDowned,
      prevDamage: ragdolls.damageOf(hit.person.seed),
    })
    const target: HitOrBlast = impact.cutEnergy > 0 ? { bone: impact.bone, cutEnergy: impact.cutEnergy } : impact.bone
    knockPerson(hit.person, impact.impulse, target, { damage: impact.damage, ko: impact.fatal, enableReflexes: false, suppressBlunt: weapon === 'rifle' })
    if (isPoliceSeed(hit.person.seed)) {
      policeFeat?.onOfficerHit(hit.person.seed, Math.max(25, Math.round(impact.damage * 100)), impact.fatal || hit.bone === BONE.Head)
    } else {
      policeFeat?.reportCrime('assault_civilian', hit.pos)
    }
    if (weapon === 'rifle') {
      const impactCal = opts?.caliber === 5 ? 0 : opts?.caliber === 6 ? 2 : opts?.caliber
      ears?.combat.bulletImpact(hit.bone === BONE.Head ? 'headshot' : 'flesh', { at: hit.pos, dist: hit.dist, caliber: impactCal })
    }
    if (weapon !== 'laser' || performance.now() - lastLaserHitmarkerAt > 360) {
      lastLaserHitmarkerAt = performance.now()
      triggerHitmarker(hit.bone === BONE.Head)
    }
    if (hit.dist > 80) emitGunshotShock(hit.pos, weapon === 'cannon' ? 28 : weapon === 'laser' ? 14 : 20)
    return hit
  }
  /** A blast's marks beyond the cells it empties (#226, #166): the grass laid flat and burnt, rubble thrown, the smoke's walls looked at again, its frame of ink, and whoever stood near it. */
  const blasted = (at: readonly [number, number, number], radius: number) => {
    grass?.setShock(at, radius * 4, Math.min(2, radius / 8)); grass?.scorch(at, radius * 1.4); grass?.flatten(at, radius * 2.5)
    if (rubble && radius >= 10 && !off.has('avbd')) rubble.spawnBurst(at, radius, Math.min(256, Math.round(radius * 6)), core.ground_at(Math.round(at[0]), Math.round(at[2])), [0.42, 0.38, 0.34], { emberHeat: 0.6 })
    const r = radius * 2 + 16
    smoke.refreshSmokeSolids({ minX: at[0] - r, minY: at[1] - r, minZ: at[2] - r, maxX: at[0] + r, maxY: at[1] + r, maxZ: at[2] + r })
    if (radius >= 10) {
      lastBlast = { at: [at[0], at[1], at[2]], radius, t: 0, ink: false }
    }
    knock(at, radius * 3 + 20, 40 + radius * 4)
    if (radius >= 10) policeFeat?.reportCrime('explosion', [at[0], at[1], at[2]])
    pillars?.onBlast(at, radius)
  }

  /** The cut made (cleave.ts `onCut`): told to the mover, and its marks on the world beside it. */
  const cleft = (cut: CleaveCut) => {
    if (far || resetInProgress || blockIfShielded()) return
    waiting++
    mover.postMessage({ cleave: cut } satisfies Ask)
    // Where it struck in the middle of the stroke: the road there is closed, the grass laid flat, rubble thrown and people cut down.
    const h = cut.theta / 2, mid = unitV([cut.e1[0] * Math.cos(h) + cut.e2[0] * Math.sin(h), cut.e1[1] * Math.cos(h) + cut.e2[1] * Math.sin(h), cut.e1[2] * Math.cos(h) + cut.e2[2] * Math.sin(h)])
    const hit = rayHit(cut.eye, mid, cut.reach), d = hit?.dist ?? cut.reach * 0.6, at: V3 = [Math.round(cut.eye[0] + mid[0] * d), Math.round(cut.eye[1] + mid[1] * d), Math.round(cut.eye[2] + mid[2] * d)]
    telemetry?.edit({ op: 'cut', at, radius: 44 })
    cuts.push({ at, radius: 44 })
    policeFeat?.reportCrime('explosion', [at[0], at[1], at[2]], { scale: 1.15 })
    grass?.setShock(at, 600, 1.4)
    if (rubble && !off.has('avbd')) rubble.spawnBurst(at, 30, 96, core.ground_at(at[0], at[2]), [0.55, 0.5, 0.42], { emberHeat: 0.9, speedScale: 1.4 })
    // (whoever the sheet passed through: within a metre and a half of it, within 45 m)
    for (const p of folkSeen.values()) {
      const o = [p.at[0] - cut.eye[0], p.at[1] + 9 - cut.eye[1], p.at[2] - cut.eye[2]], off = Math.abs(o[0] * cut.normal[0] + o[1] * cut.normal[1] + o[2] * cut.normal[2])
      if (off < 15 && Math.hypot(o[0], o[1], o[2]) < Math.min(cut.reach, 450)) knock([p.at[0], p.at[1] + 9 - cut.normal[1] * 4, p.at[2]], 6, 30, 400)
    }
  }
  /** A cut through what is ahead, or through `at` (cells), as a player would draw it: a level stroke across the way to it. Resolves with where once the mover has made it. */
  const cut = async (at?: readonly number[], radius = 44) => {
    if (resetInProgress) return null
    const age = moverAge
    if (!cleave) await spellsReady
    if (!cleave || resetInProgress || moverAge !== age) return null
    const v = view()
    let target: V3, hit: Awaited<ReturnType<typeof march.pick>> | null = null
    if (at) target = [Math.round(at[0]), Math.round(at[1]), Math.round(at[2])]
    else { hit = await march.pick(v); if (!hit || resetInProgress || moverAge !== age) return null; target = v.eye.map((e, a) => Math.round(e + v.forward[a] * (hit!.t + 2))) as V3 }
    const dist = Math.hypot(target[0] - v.eye[0], target[1] - v.eye[1], target[2] - v.eye[2]), way = dist < 1 ? unitV(v.forward) : unitV([target[0] - v.eye[0], target[1] - v.eye[1], target[2] - v.eye[2]])
    const across = unitV([-way[2], 0, way[0]]), spread = Math.tan(Math.min(0.9, Math.max(0.2, Math.atan2(radius, Math.max(1, dist)))))
    const from = unitV([way[0] - across[0] * spread, way[1], way[2] - across[2] * spread]), to = unitV([way[0] + across[0] * spread, way[1], way[2] + across[2] * spread])
    const done = new Promise<void>((r) => { cleftWaiters.push(r); setTimeout(r, 4000) })
    cleave.strike(v.eye, from, to)
    cuts.push({ at: target, radius })
    await done
    return { at: target, ...(hit ?? {}) }
  }

  /** The ground under a column for the grass (grass.ts): the height of its surface (the cell over its top), and what its top is made of (rule-only `top_at`, never building sectors on the main thread). */
  const groundSample = (x: number, z: number) => { const ix = Math.round(x), iz = Math.round(z), top = core.ground_at(ix, iz); return { y: top + 1, kind: walkInSys?.containsCellXZ(ix, iz) ? 0 : core.top_at(ix, iz) } }
  /** What is heard of the weapons (sound/combat.ts), once there is sound. */
  const combatEars = new Proxy({} as Partial<CombatSound>, { get: (_, name) => (...a: unknown[]) => (ears?.combat as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined> | undefined)?.[name as string]?.(...a) })
  /** Third-person character holding the equipped weapon when visible; null in first-person, flying or mounted views. */
  const weaponHolder = (): WeaponHolder | null => {
    if (off.has('people') || alive.riding || !me.visible) return null
    const f = me.feet, h = me.handR
    if (!f || !h) return null
    return {
      feet: f.at,
      handPos: [h[9], h[10], h[11]],
      handRight: [h[0], h[1], h[2]],
      handUp: [h[3], h[4], h[5]],
      handBack: [h[6], h[7], h[8]],
      yaw: f.yaw,
    }
  }
  let weaponEquipTool: ToolName | null = null, weaponHeldFor = 0
  let weaponPoseFn: typeof import('./weapon-pose.ts').weaponPose | null = null
  /** Keeps the third-person character's carried weapon model and upper-body aim/swing/recoil pose in sync with `combat`. */
  const syncWeapon = (dt: number, v: View, rate: number) => {
    const act = combat?.action(dt * rate) ?? null
    const f = me.feet
    if (!act?.tool || !f || !me.on || me.view === 'head' || !!f.frame || !!alive.riding || !weaponPoseFn) {
      weaponEquipTool = null
      weaponHeldFor = 0
      me.weapon = null
      return
    }
    if (act.tool !== weaponEquipTool) {
      weaponEquipTool = act.tool
      weaponHeldFor = 0
    }
    weaponHeldFor += dt
    const d = v.forward
    let aimTarget: V3 = [v.eye[0] + d[0] * 240, v.eye[1] + d[1] * 240, v.eye[2] + d[2] * 240]
    if (act.tool !== 'saber' && act.tool !== 'tennis') {
      const minAhead = Math.max(0, (f.at[0] - v.eye[0]) * d[0] + (f.at[1] + 13 - v.eye[1]) * d[1] + (f.at[2] - v.eye[2]) * d[2] + 8)
      let hit = rayHit(v.eye, d, 240)
      if (hit && hit.dist < minAhead && minAhead < 240) {
        hit = rayHit([v.eye[0] + d[0] * minAhead, v.eye[1] + d[1] * minAhead, v.eye[2] + d[2] * minAhead], d, 240 - minAhead)
      }
      if (hit) aimTarget = [hit.pos[0], hit.pos[1], hit.pos[2]]
    }
    me.weapon = weaponPoseFn(act, f.at, f.yaw, d, aimTarget, weaponHeldFor)
  }

  /** Where each grappled anchor sits on its body, in the body's own frame, so that the cable is drawn to it as the body moves. */
  const anchored = new WeakMap<CableAnchor, V3>()
  let jointHandle = 0, litAt = 0
  const spellsReady = (eagerAll ? Promise.resolve() : (LOCAL ? afterDissolve : firstPicture).then(() => new Promise<void>((r) => setTimeout(r, 0)))).then(() => Promise.all([
    import('./cleave.ts').then(({ createCleave }) => createCleave(gpu, gpu.sceneFormat, { reach: CLEAVE_REACH, onCut: cleft, onCue: (what, much) => ears?.cleave(what, much), probe: (eye, dir, reach) => rayHit(eye, dir, reach)?.dist ?? null })).then((made) => {
      cleave = made
      if (tools[tool]?.name === 'Cleave') pickTool(tool)
    }),
    import('./rewind.ts').then(({ createRewind }) => createRewind(gpu, gpu.sceneFormat, { ground: (x, z) => core.ground_at(Math.round(x), Math.round(z)), onCue: (what) => ears?.rewind(what === 'back' ? 'rewinding' : what === 'go' ? 'live' : 'frozen') })).then((made) => {
      rewind = made
      pillars?.attachRewind(made)
      made.onPose = (id, pos, rot) => { const p = moving.get(id); if (!p) return; p.pos = [pos[0], pos[1], pos[2]]; p.rot = [rot[0], rot[1], rot[2], rot[3]]; went.delete(p) }
      // Let go after it was wound back: each piece goes on from where it was put, as it was going then.
      made.onResumePose = (id, pos, rot, vel, spin) => { if (!far && moving.has(id)) mover.postMessage({ pose: { id, pos: [pos[0], pos[1], pos[2]], rot: [rot[0], rot[1], rot[2], rot[3]], vel: [vel[0], vel[1], vel[2]], spin: [spin[0], spin[1], spin[2]] } } satisfies Ask) }
    }),
    query.get('grass') === '0' || off.has('grass') ? null : import('./grass.ts').then(({ createGrass }) => createGrass(device, gpu.sceneFormat, march)).then((made) => { grass = made; made.light(shown.sun, shown.day) }),
    query.get('avbd') === '0' || off.has('avbd') || !hasCompute ? null : import('./avbd-rubble.ts').then(({ createAvbdRubble }) => createAvbdRubble(device, gpu.sceneFormat, march, core.rubble_tile ? { fillTile: (x0, z0, step, n, fromY, out) => { const ptr = core.rubble_tile!(x0, z0, step, n, fromY, 96, 64); out.set(wasmView(Float32Array, core.memory, ptr, n * n)) } } : groundUnder)).then((made) => { rubble = made; made.light(shown.sun, shown.day) }),
    Promise.all([import('./combat-tools.ts'), import('./weapon-pose.ts'), import('./sports-court.ts')]).then(([{ createCombatTools, hasMeleeExports }, { weaponPose }, { SportsWasm }]) => {
      weaponPoseFn = weaponPose
      return createCombatTools(device, gpu.sceneFormat, {
        holder: weaponHolder,
        melee: hasMeleeExports(core) ? core : null,
        sports: (() => {
          try { return new SportsWasm(core as never) } catch { return null }
        })(),
        combatAudio: combatEars,
        emitSparks: (at, dir, count, colour) => smoke.emitMoltenSparks(at, count, dir, colour),
        raycast: rayHit,
        groundAt: (x, z) => core.ground_at(Math.round(x), Math.round(z)),
        carveCells,
        // The blade through loose pieces it passes (the world's cells come as the arena's kerf).
        carveCapsule: (a, b, radius) => {
          for (const [id, p] of moving) {
            // (a thing wearing its fine look has its own piece hidden, `cell` 0, by living.ts: its cells are still the world's size)
            const r = Math.hypot(p.born.size[0], p.born.size[1], p.born.size[2]) * (p.cell || 1) * 0.5 + radius, ab = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], ap = [p.pos[0] - a[0], p.pos[1] - a[1], p.pos[2] - a[2]]
            const k = Math.max(0, Math.min(1, (ap[0] * ab[0] + ap[1] * ab[1] + ap[2] * ab[2]) / Math.max(1e-6, ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2])))
            if (Math.hypot(ap[0] - ab[0] * k, ap[1] - ab[1] * k, ap[2] - ab[2] * k) < r) fight({ op: 'carveCapsule', body: id, a: [a[0], a[1], a[2]], b: [b[0], b[1], b[2]], radius })
          }
          knock(b, 10, 20, 300)
        },
        igniteCell: (cell) => { const now = performance.now(); if (far || resetInProgress || blockIfShielded() || now - litAt < 200) return; litAt = now; mover.postMessage({ ignite: [cell[0], cell[1], cell[2]], radius: 2, tick: 0 } satisfies Ask) },
        ballisticsFire: (caliber, from, dir) => {
          fight({ op: 'ballistics', caliber, from: [from[0], from[1], from[2]], dir: [dir[0], dir[1], dir[2]] })
          const impactCal = caliber === 5 ? 0 : caliber === 6 ? 2 : caliber
          emitGunshotShock(from, impactCal >= 2 ? 28 : impactCal === 0 ? 18 : 22)
          const rh = rayHit(from, dir, 4000)
          const folkHit = shootFolk(from, dir, rh?.npcSeed !== undefined ? rh.dist + 4 : (rh?.dist ?? 4000), 'rifle', { caliber })
          if (!folkHit && rh && rh.dist > 80) emitGunshotShock(rh.pos, 16)
          if (rh) {
            hitVehicleBody(rh, dir, 'rifle')
            if (!folkHit && !rh.car && rh.bodyId) triggerHitmarker(false)
            if (rh.bodyId === 0 && !rh.car && rh.npcSeed === undefined) {
              pillars?.onBulletHit(rh.pos, rh.normal, rh.material, impactCal)
            }
          }
          return 0
        },
        shockwaveBlast: (at, radius, pressure, shrapnel) => { fight({ op: 'shockwave', at: [at[0], at[1], at[2]], radius, pressure, shrapnel }); strike([Math.round(at[0]), Math.round(at[1]), Math.round(at[2])], Math.min(16, Math.round(radius * 0.3)), true); return 1 },
        onRocketHit: (hit, dir) => {
          hitVehicleBody(hit, dir, 'rocket')
          if (hit.bodyId === 0 && !hit.car && hit.npcSeed === undefined) {
            pillars?.onRocketHit(hit.pos, hit.normal, 12)
          }
        },
        beamsFire: (from, dir, power, dt) => {
          fight({ op: 'beams', from: [from[0], from[1], from[2]], dir: [dir[0], dir[1], dir[2]], power, dt })
          emitGunshotShock(from, 16)
          let o: V3 = [from[0], from[1], from[2]]
          let d = unitV(dir)
          let left = 512
          for (let bounce = 0; bounce <= 6 && left > 0.5; bounce++) {
            const bh = rayHit(o, d, left)
            const folkHit = shootFolk(o, d, bh?.npcSeed !== undefined ? bh.dist + 4 : (bh?.dist ?? left), 'laser', { dt })
            if (!bh) break
            if (bounce === 0 && !folkHit && bh.dist > 80) emitGunshotShock(bh.pos, 14)
            if (bh.bodyId === 0 && !bh.car && bh.npcSeed === undefined) {
              pillars?.onLaserHit(o, bh.pos, bh.normal)
            }
            hitVehicleBody(bh, d, 'laser')
            left -= bh.dist
            if (!bh.mirror) break
            const dn = d[0] * bh.normal[0] + d[1] * bh.normal[1] + d[2] * bh.normal[2]
            d = unitV([d[0] - 2 * dn * bh.normal[0], d[1] - 2 * dn * bh.normal[1], d[2] - 2 * dn * bh.normal[2]])
            o = [bh.pos[0] + bh.normal[0] * 0.05, bh.pos[1] + bh.normal[1] * 0.05, bh.pos[2] + bh.normal[2] * 0.05]
          }
        },
        jointsAddRope: (a, b, length, breaks) => {
          if (far || resetInProgress) return 0
          for (const end of [a, b]) { const p = end.bodyId ? moving.get(end.bodyId) : undefined; if (p) anchored.set(end, turnV([-p.rot[0], -p.rot[1], -p.rot[2], p.rot[3]], [end.pos[0] - p.pos[0], end.pos[1] - p.pos[1], end.pos[2] - p.pos[2]])) }
          const handle = ++jointHandle
          mover.postMessage({ joint: { handle, op: 'rope', a: a.bodyId, b: b.bodyId, at: [a.pos[0], a.pos[1], a.pos[2]], to: [b.pos[0], b.pos[1], b.pos[2]], length, breaks } } satisfies Ask)
          bodies = Math.max(bodies, 1)
          return handle
        },
        jointsSetWinch: (handle, speed) => { if (far || resetInProgress) return false; mover.postMessage({ winch: { handle, speed } } satisfies Ask); bodies = Math.max(bodies, 1); return true },
        // A rope let go (#412): an evicted grapple cable leaves the live solver too, not only the picture.
        jointsRemove: (handle) => { if (far || resetInProgress) return false; mover.postMessage({ removeJoint: handle } satisfies Ask); bodies = Math.max(bodies, 1); return true },
        anchorAt: (end) => { if (!end.bodyId) return end.pos; const p = moving.get(end.bodyId), local = anchored.get(end); if (!p || !local) return null; const w = turnV(p.rot, local); return [p.pos[0] + w[0], p.pos[1] + w[1], p.pos[2] + w[2]] },
      }, { cellScale: 1 })
    }).then((made) => { combat = made; pickTool(tool) }),
  ])).catch((e) => { console.warn('spells: not all could be made', e); report.notes.push(`spells: ${e}`) })

  /** Reusable scratch array + pooled entries for `rewind.record()` so parked/moving bodies allocate nothing per frame (#330). */
  const rewindBuf: { id: number; pos: [number, number, number]; rot: [number, number, number, number] }[] = []
  const rewindPool: { id: number; pos: [number, number, number]; rot: [number, number, number, number] }[] = []
  /** Shooter HUD, dynamic crosshair spread, AWP 2-stage scope zoom, and smooth recoil viewkick (#863, #865). */
  const EMPTY_SHOOTER: ShooterTelemetry = {
    weaponName: '',
    active: false,
    spreadRad: 0.002,
    moveSpeed: 0,
    accurateThreshold: 15.5,
    accurate: true,
    recoilPitchDeg: 0,
    recoilYawDeg: 0,
    mag: null,
    magSize: null,
    reserve: null,
    reloading: false,
    hasScope: false,
    zoomStage: 0,
    zoomFactor: 1,
    ads: false,
    fovDeg: 70,
  }
  let lastShooterTelemetry: ShooterTelemetry = EMPTY_SHOOTER
  let manualZoomStage: ZoomStage = 0
  let adsZoom = false
  let fallbackRifleShots = 0
  let fallbackBloomRad = 0
  let fallbackKickPitchDeg = 0
  let fallbackKickYawDeg = 0

  const stepShooter = (dt: number) => {
    const toolName = tools[tool]?.name ?? ''
    const engagedNow = !first || first.engaged
    const active = engagedNow && isShooterWeaponName(toolName) && !alive.riding && !interiorSys?.active && !podiumActive
    const reduce = (reducedMotion?.matches ?? false) || document.documentElement.dataset.vxMotion === 'reduce'
    const baseFov = (driveFov === 0 && fov > 0 && fov < 180 ? fov : Math.min(115, Math.max(40, (Number.isFinite(fov) ? fov : 70) + driveFov))) + spellFov

    combat?.setMovement({
      speed: me.on ? me.moveSpeed : 0,
      airborne: me.on && me.aloft,
      crouching: me.on && me.crouching,
    })

    const ext = combat?.telemetry() ?? null
    const st = combat?.state() ?? null
    const rifleShots = st?.rifle.shots ?? 0
    if (rifleShots > fallbackRifleShots) {
      const fired = rifleShots - fallbackRifleShots
      fallbackRifleShots = rifleShots
      if (active && !ext) {
        fallbackBloomRad = Math.min(0.055, fallbackBloomRad + 0.015 * fired)
        fallbackKickPitchDeg = Math.min(7.5, fallbackKickPitchDeg + 1.15 * fired)
        const side = rifleShots % 2 === 0 ? 1 : -1
        fallbackKickYawDeg = Math.max(-2.2, Math.min(2.2, fallbackKickYawDeg + side * 0.25))
      }
    } else if (rifleShots < fallbackRifleShots) {
      fallbackRifleShots = rifleShots
    }
    const bloomDecay = Math.exp(-dt / 0.16)
    const kickDecay = Math.exp(-dt / 0.14)
    fallbackBloomRad *= bloomDecay
    fallbackKickPitchDeg *= kickDecay
    fallbackKickYawDeg *= kickDecay
    if (fallbackBloomRad < 1e-4) fallbackBloomRad = 0
    if (Math.abs(fallbackKickPitchDeg) < 1e-3) fallbackKickPitchDeg = 0
    if (Math.abs(fallbackKickYawDeg) < 1e-3) fallbackKickYawDeg = 0

    if (!active) {
      manualZoomStage = 0
      adsZoom = false
      me.weaponSpeed = null
      const targetFactor = 1
      shooterZoomBlend = reduce ? targetFactor : shooterZoomBlend + (targetFactor - shooterZoomBlend) * (1 - Math.exp(-dt / 0.04))
      if (Math.abs(shooterZoomBlend - 1) < 1e-3) shooterZoomBlend = 1
      recoilKickRad[0] = 0
      recoilKickRad[1] = 0
      controls.setZoomFov?.(null, baseFov)
      if (lastShooterTelemetry.active) {
        lastShooterTelemetry = { ...EMPTY_SHOOTER, fovDeg: baseFov }
        playedHud?.setShooter(lastShooterTelemetry)
      }
      return
    }

    me.weaponSpeed = ext?.maxMoveSpeed ?? null
    const moveSpeed = ext?.moveSpeed ?? (me.on ? me.moveSpeed : 0)
    const accurateThreshold = ext?.accurateThreshold ?? 15.5
    const airborne = me.on && me.aloft
    const movePenalty = airborne ? 0.045 : moveSpeed > accurateThreshold ? Math.min(0.05, ((moveSpeed - accurateThreshold) / 30) * 0.036) : 0
    const spreadRad = ext?.spreadRad ?? (0.002 + movePenalty + fallbackBloomRad)
    const accurate = ext?.accurate ?? (!airborne && moveSpeed <= accurateThreshold && fallbackBloomRad < 0.005)

    const targetPitchDeg = ext ? ext.recoilPitchDeg : fallbackKickPitchDeg
    const targetYawDeg = ext ? ext.recoilYawDeg : fallbackKickYawDeg
    if (reduce) {
      recoilKickRad[0] = 0
      recoilKickRad[1] = 0
    } else {
      const targetP = (targetPitchDeg * Math.PI) / 180
      const targetY = (targetYawDeg * Math.PI) / 180
      const attackP = Math.abs(targetP) > Math.abs(recoilKickRad[0]) ? 0.022 : 0.065
      const attackY = Math.abs(targetY) > Math.abs(recoilKickRad[1]) ? 0.022 : 0.065
      recoilKickRad[0] += (targetP - recoilKickRad[0]) * (1 - Math.exp(-dt / attackP))
      recoilKickRad[1] += (targetY - recoilKickRad[1]) * (1 - Math.exp(-dt / attackY))
      if (Math.abs(recoilKickRad[0]) < 1e-5 && targetP === 0) recoilKickRad[0] = 0
      if (Math.abs(recoilKickRad[1]) < 1e-5 && targetY === 0) recoilKickRad[1] = 0
    }

    const hasScope = ext?.hasScope ?? weaponHasScope(ext?.weaponId ?? toolName)
    if (hasScope || ext?.reloading) adsZoom = false
    const zoomStage: ZoomStage = hasScope
      ? (ext?.zoomStage === 2 ? 2 : ext?.zoomStage === 1 ? 1 : ext?.zoomStage === 0 ? 0 : manualZoomStage)
      : 0
    const zoomFactor = hasScope ? scopeZoomFactor(zoomStage) : (adsZoom ? ADS_ZOOM_FACTOR : 1)
    const ads = hasScope ? zoomStage > 0 : adsZoom
    shooterZoomBlend = reduce ? zoomFactor : shooterZoomBlend + (zoomFactor - shooterZoomBlend) * (1 - Math.exp(-dt / 0.035))
    if (Math.abs(shooterZoomBlend - zoomFactor) < 1e-3) shooterZoomBlend = zoomFactor
    const scopedFov = scopeZoomFovDeg(baseFov, zoomFactor)
    controls.setZoomFov?.(zoomFactor > 1 ? scopedFov : null, baseFov)

    lastShooterTelemetry = {
      weaponName: ext?.weaponName ?? toolName,
      weaponId: ext?.weaponId ?? combat?.tool ?? undefined,
      active: true,
      spreadRad,
      moveSpeed,
      accurateThreshold,
      accurate,
      recoilPitchDeg: targetPitchDeg,
      recoilYawDeg: targetYawDeg,
      recoilIndex: ext?.recoilIndex,
      mag: ext?.mag ?? null,
      magSize: ext?.magSize ?? null,
      reserve: ext?.reserve ?? null,
      reloading: Boolean(ext?.reloading),
      reloadProgress: ext?.reloadProgress,
      hasScope,
      zoomStage,
      zoomFactor,
      ads,
      fovDeg: scopeZoomFovDeg(baseFov, shooterZoomBlend),
    }
    playedHud?.setShooter(lastShooterTelemetry)
  }

  /** The spells, each frame, before the eye is placed: the Cleave's slowing and its hold on the view, and time's key. */
  const stepSpells = (dt: number) => {
    let rate = 1
    spellFov = 0; spellJolt = [0, 0, 0]
    stepShooter(dt)
    if (cleave) {
      // On a trip (the way in's dive or still, a plain visit): the mover's world has gone ahead to where it ends, and
      // the eye has not, so nothing is struck or cut until it is there (#332).
      if (visiting > 0) cleave.clear()
      const s = cleave.step(dt, view(), canvas.width / Math.max(1, canvas.height))
      rate *= s.timeScale; spellFov = s.fovDelta; spellJolt = s.jolt
      // (and for as long as the mover still holds something in the air, or has yet to lift what a cut freed: a
      // building is gathered over many steps, and on a slow phone that outlasts the cut's own beat, #254)
      if (s.hanging || moverHanging > 0) hangOwed += dt
    }
    if (rewind) {
      if (!controls.held('KeyT')) timeKey = false
      const was = rewind.state, r = rewind.step(dt, timeKey, view())
      rate *= r.rate
      // (time stopped: what moves stands where it is drawn, and is not drawn on ahead of the last step)
      if (was === 'live' && r.state !== 'live') for (const p of moving.values()) went.delete(p)
      // (time let go after rewind: drop blasts, flame sites, and puffs born after the rewind point so they never replay)
      if (was !== 'live' && r.state === 'live') smoke.pruneAfter(rewind.clock)
      // While time runs, record solver poses (`went.get(p)?.toPos ?? p.pos`) rather than `drawAhead` extrapolated poses (#330).
      // Record even when `moving.size === 0` so `rewind.clock` keeps advancing for billows and flame sites (`note` writes 0 bytes when quiet).
      if (r.state === 'live') {
        let ri = 0
        for (const [id, p] of moving) {
          const w = went.get(p)
          const sp = w && w.step >= 0 ? w.toPos : p.pos
          const sr = w && w.step >= 0 ? w.toRot : p.rot
          let entry = rewindPool[ri]
          if (!entry) rewindPool[ri] = entry = { id, pos: [0, 0, 0], rot: [0, 0, 0, 1] }
          entry.id = id
          entry.pos[0] = sp[0]; entry.pos[1] = sp[1]; entry.pos[2] = sp[2]
          entry.rot[0] = sr[0]; entry.rot[1] = sr[1]; entry.rot[2] = sr[2]; entry.rot[3] = sr[3]
          rewindBuf[ri++] = entry
        }
        rewindBuf.length = ri
        rewind.record(dt * tempo.rate * rate, rewindBuf, heard)
      }
    }
    if (lastBlast) { lastBlast.t += dt; if (lastBlast.t > 0.7) lastBlast = null }
    if (limp.size) {
      const simStep = dt * tempo.rate * rate
      const eye = view().eye
      for (const [seed, entry] of limp) {
        if (simStep > 0) entry.age += simStep
        if (ragdolls.isKnockedOut(seed)) entry.ko = true
        const pose = ragdolls.poseFor(seed)
        if (pose) { entry.at[0] = pose.pelvisPos[0]; entry.at[1] = pose.pelvisPos[1]; entry.at[2] = pose.pelvisPos[2] }
        if (entry.age <= LIMP_LONGEST) continue
        if (entry.ko && Math.hypot(entry.at[0] - eye[0], entry.at[2] - eye[2]) <= KO_RETIRE_DIST) continue
        limp.delete(seed)
        ragdolls.forget(seed)
      }
    }
    spellRate = rate
  }
  /** The weapons moved on, by the world's time, with the eye where it is. */
  const stepFight = (dt: number, v: View, rate: number) => { combat?.update(dt * rate, v.eye, baseAimForward()) }
  /** The Cleave's seam and time's motes drawn into the picture, and what the last pass is told of them and of the last blast: null when it is told nothing. */
  const drawSpells = (encoder: GPUCommandEncoder, to: Offscreen, v: View, t: number) => {
    if (cleave) cleave.draw(encoder, to, v, t)
    if (rewind) rewind.draw(encoder, to, v, t)
    if (off.has('postfx')) return null
    Object.assign(fx, fxNone)
    fx.view = v; fx.aspect = to.size[0] / Math.max(1, to.size[1]); fx.depthUv[0] = to.size[0] / to.allocSize[0]; fx.depthUv[1] = to.size[1] / to.allocSize[1]
    fx.seam.glow = 0; fx.rings.age = 0; fx.shock.power = 0; fx.hole.power = 0
    cleave?.postFx(fx)
    rewind?.postFx(fx)
    policeFeat?.postFx(fx)
    const nowSec = performance.now() / 1000, reduced = reducedMotion?.matches ?? false
    inkGate.gateRewind(fx, nowSec, reduced)
    if (lastBlast) inkGate.applyBlast(fx, lastBlast, reduced)
    return fxLive(fx) ? fx : null
  }

  // ── Tools ───────────────────────────────────────────────────────────────
  // Reorganized weapon wheel slots:
  // 1. Pistols (Six-Seven Pistol, Deagle .50)
  // 2. SMGs (Mac-10)
  // 3. Assault Rifles (AK47, AWP)
  // 4. Melee (Lightsaber)
  // 5. Explosives (Rocket, Charge, Big charge)
  // 6. Spells (Fireball, Cleave)
  // 7. Experimental (Tennis, Grapple, Wand, Torch) — opt-in in Settings
  let experimentalTools = loadExperimentalTools()
  const FIGHTS: Readonly<Record<string, ToolName>> = {
    'Six-Seven Pistol': 'sixSeven',
    'Deagle .50': 'deagle',
    'Mac-10': 'mac10',
    AK47: 'ak47',
    AWP: 'awp',
    Lightsaber: 'saber',
    Rocket: 'rocket',
    Tennis: 'tennis',
    Grapple: 'grapple',
  }
  const EXPERIMENTAL_NAMES = new Set(['Tennis', 'Grapple', 'Torch'])
  const FIREARM_TOOLS = new Set<ToolName>(['rifle', 'sixSeven', 'deagle', 'mac10', 'ak47', 'awp'])
  const LOCAL_ONLY_WEAPONS = new Set<ToolName>(['saber', 'rifle', 'sixSeven', 'deagle', 'mac10', 'ak47', 'awp', 'laser', 'grapple'])
  let toldLocalWeapon = false
  const noteLocalWeapon = (weapon: ToolName | null) => {
    if (!far || toldLocalWeapon || !weapon || !LOCAL_ONLY_WEAPONS.has(weapon)) return
    toldLocalWeapon = true
    over.notice('This weapon is only a look here: the world keeps its own shape.', 4500)
  }
  /** A weapon used once (a tap, a check): pressed and let go. */
  const fire = () => { noteLocalWeapon(combat?.tool ?? null); const v = view(), aim = baseAimForward(); combat?.primary(v.eye, aim, true); combat?.primary(v.eye, aim, false); return null }
  const castFireball = () => {
    const v = view()
    void march.pick(v).then(async (hit) => {
      if (!hit) { over.notice('Aim at something first'); return }
      const { mod } = await ensureSpellsMod()
      const to: [number, number, number] = [v.eye[0] + v.forward[0] * hit.t, v.eye[1] + v.forward[1] * hit.t, v.eye[2] + v.forward[2] * hit.t]
      spell(mod.LIBRARY[0], { how: 'point', at: to, cell: null, normal: [0, 1, 0] })
    })
    return null
  }
  const tools: { name: string; use: () => unknown }[] = [
    // 1. Pistols
    { name: 'Six-Seven Pistol', use: fire },
    { name: 'Deagle .50', use: fire },
    // 2. SMGs
    { name: 'Mac-10', use: fire },
    // 3. Assault Rifles
    { name: 'AK47', use: fire },
    { name: 'AWP', use: fire },
    // 4. Melee
    { name: 'Lightsaber', use: fire },
    // 5. Explosives
    { name: 'Rocket', use: fire },
    { name: 'Charge', use: () => blast(12) },
    { name: 'Big charge', use: () => blast(32) },
    // 6. Spells
    { name: 'Fireball', use: castFireball },
    { name: 'Cleave', use: () => { cleave?.tap(); return null } },
    // 7. Experimental (opt-in)
    { name: 'Tennis', use: fire },
    { name: 'Grapple', use: fire },
    { name: 'Torch', use: () => ignite(4) },
  ]
  /** While a weapon is in hand the picture's button is its: held, full-auto firearms & lasers fire continuously, R reloads, and right click scopes/toggles. */
  const fighting: Mode = {
    name: 'fighting',
    pointerDown: () => { noteLocalWeapon(combat?.tool ?? null); const v = view(); combat?.primary(v.eye, baseAimForward(), true); return true },
    pointerUp: () => { const v = view(); combat?.primary(v.eye, baseAimForward(), false); return true },
    rightClick: () => {
      const v = view()
      const combatTel = combat?.telemetry()
      const hasScope = combatTel?.hasScope ?? weaponHasScope(tools[tool]?.name)
      combat?.secondary(v.eye, baseAimForward())
      if (hasScope) {
        if (combatTel?.zoomStage === undefined) {
          manualZoomStage = ((manualZoomStage + 1) % 3) as ZoomStage
        }
      } else if (isShooterWeaponName(tools[tool]?.name)) {
        adsZoom = !adsZoom
      }
      return true
    },
    key: (code) => {
      if (code === 'KeyR' && combat?.tool && FIREARM_TOOLS.has(combat.tool)) {
        combat.reload()
        return true
      }
      return false
    },
    wheel: (deltaY) => { if (combat?.tool !== 'grapple') return false; combat.reel(deltaY < 0 ? 1 : -1); return true },
    use: () => { fire(); return true },
  }
  let tool = 0, putCleaveAway: (() => void) | null = null, putWeaponAway: (() => void) | null = null
  const bar = over.tools(tools.map((t) => t.name), (i) => pickTool(i))
  const pickTool = (i: number) => {
    tool = i; bar.picked(i)
    manualZoomStage = 0
    adsZoom = false
    const name = tools[i]?.name ?? ''
    // The Cleave's gesture is the picture's while it is in hand; put away, whatever was begun comes to nothing.
    if (name === 'Cleave' && cleave) { putCleaveAway ??= controls.push(cleave.mode()) } else { cleave?.cancel(); putCleaveAway?.(); putCleaveAway = null }
    const weapon = FIGHTS[name] ?? null
    noteLocalWeapon(weapon)
    combat?.select(weapon)
    if (!weapon) { weaponEquipTool = null; weaponHeldFor = 0; me.weapon = null }
    if (weapon && combat) { putWeaponAway ??= controls.push(fighting) } else { putWeaponAway?.(); putWeaponAway = null }
  }
  pickTool(tool)
  const TOOL_HOTKEYS = ['Digit1', 'Digit2', 'Digit3', 'Digit4', 'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9', 'Digit0', 'Minus', 'Equal'] as const
  tools.forEach((t, i) => { if (i < TOOL_HOTKEYS.length) own.keys.set(TOOL_HOTKEYS[i], () => { if (!experimentalTools && EXPERIMENTAL_NAMES.has(t.name)) return; pickTool(i) }) })
  own.keys.set('KeyF', () => void ignite())
  // Time (#226): T with nothing in the hands to throw (hands.ts has it then). Tapped it stops, held it winds back.
  own.keys.set('KeyT', () => { timeKey = true })
  own.use = () => { const { name, use } = tools[tool]; void Promise.resolve(use()).then((hit) => { telemetry?.event('tool', { name, ...(hit && typeof hit === 'object' ? { at: (hit as { at?: number[] }).at, material: (hit as { material?: number }).material } : {}) }); ears?.used(name, hit as Parameters<NonNullable<typeof ears>['used']>[1]) }); return true }

  /** What is ahead when the head is turned a little (radians right and up) from where it looks: for the checks. */
  const pick = async (right = 0, up = 0, plain = false) => {
    pose.yaw += right; pose.pitch += up
    const v = view()
    pose.yaw -= right; pose.pitch -= up
    return march.pick(v, plain)
  }

  /**
   * How many steps the rays of a picture from here take (with the flags given): the mean for a pixel and the most. Time on the GPU is steps times what a step costs: this says which
   * of the two a change moved. For the bench and for finding what is slow.
   */
  const steps = async (withFlags = flags) => {
    // At the size the page draws at: what is drawn as one block goes by how big a pixel is.
    const size: [number, number] = [canvas.width, canvas.height], v = view(), row = Math.ceil((size[0] * 4) / 256) * 256
    const to = offscreen(gpu, size, 'rgba8unorm'), read = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const encoder = device.createCommandEncoder()
    paused = true
    march.draw(encoder, to, v, (withFlags & ~HEAT) | COUNT, 0)
    encoder.copyTextureToBuffer({ texture: to.texture }, { buffer: read, bytesPerRow: row }, size)
    device.queue.submit([encoder.finish()])
    await read.mapAsync(GPUMapMode.READ)
    const bytes = new Uint8Array(read.getMappedRange().slice(0))
    read.unmap(); read.destroy(); to.destroy()
    paused = false
    let sum = 0, most = 0
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = y * row + x * 4
      const n = bytes[i] + bytes[i + 1] * 256; sum += n; most = Math.max(most, n)
    }
    return { mean: sum / (size[0] * size[1]), most }
  }

  /**
   * Debug (#704): the rays of the picture from here counted as a frame traces them (`march.countAsDrawn`: the beam's
   * head start, the sparse visibility's flat fill, the look through glass), at the size the march draws at, and sorted
   * by how far off what each met is. `filled` is the share of pixels the flat fill answered without a ray (they count
   * one step); `stepShare` is a band's share of every step taken, which is where the trace's time goes. `asDrawn`
   * false counts one plain ray a pixel, as `steps` does. A still view only: it draws two pictures of its own.
   */
  const stepsBy = async (asDrawn = true, withFlags = flags) => {
    const size: [number, number] = [Math.max(32, Math.round(canvas.width * scale)), Math.max(32, Math.round(canvas.height * scale))], v = view(), row = Math.ceil((size[0] * 4) / 256) * 256
    const shot = async (f: number) => {
      const to = offscreen(gpu, size, 'rgba8unorm'), read = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const encoder = device.createCommandEncoder()
      march.draw(encoder, to, v, f, 0)
      encoder.copyTextureToBuffer({ texture: to.texture }, { buffer: read, bytesPerRow: row }, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const bytes = new Uint8Array(read.getMappedRange().slice(0))
      read.unmap(); read.destroy(); to.destroy()
      return bytes
    }
    paused = true
    let counts: Uint8Array, picks: Uint8Array
    try {
      march.countAsDrawn = asDrawn
      counts = await shot((withFlags & ~(HEAT | PICK)) | COUNT)
      march.countAsDrawn = false
      picks = await shot((withFlags & ~(HEAT | COUNT)) | PICK)
    } finally { march.countAsDrawn = false; paused = false }
    // Bands by distance, metres (a cell is 10 cm; a pick's distance is in eighths of a cell): the last is the sky.
    const ENDS = [10, 30, 100, 300, 1000, Infinity], bands = [...ENDS, -1].map((to) => ({ to, pixels: 0, steps: 0, filled: 0 }))
    const hist = new Uint32Array(1025)
    let sum = 0, most = 0, filled = 0
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = y * row + x * 4, n = counts[i] + counts[i + 1] * 256
      const pick = (picks[i] | (picks[i + 1] << 8) | (picks[i + 2] << 16) | (picks[i + 3] << 24)) >>> 0
      const m = (pick & 0xfffff) / 80
      const band = bands[pick === 0 ? ENDS.length : ENDS.findIndex((end) => m < end)]
      band.pixels++; band.steps += n; sum += n; most = Math.max(most, n); hist[Math.min(n, 1024)]++
      if (n === 1) { band.filled++; filled++ }
    }
    const all = size[0] * size[1]
    let seen = 0, p95 = 0
    for (let n = 0; n <= 1024 && seen < all * 0.95; n++) { seen += hist[n]; p95 = n }
    const r = (x: number) => Math.round(x * 1000) / 1000
    return { size, asDrawn, mean: r(sum / all), p95, most, filled: r(filled / all), bands: bands.map((b) => ({ to: b.to < 0 ? 'sky' : b.to, share: r(b.pixels / all), mean: r(b.pixels ? b.steps / b.pixels : 0), stepShare: r(sum ? b.steps / sum : 0), filled: r(b.pixels ? b.filled / b.pixels : 0) })) }
  }

  /**
   * Debug (#704, test/march-cuts.mjs): the march alone from here, one picture of 640 x 360 with shadows and no mirrors,
   * no jitter, no local lights and none of a frame's histories (GTAO starts afresh; one full-size ray a pixel, not the
   * sparse fill, so two shots trace alike whatever has compiled), as bytes. Hold the sun's tiles still meanwhile
   * (`engine.off.add('sun')`): a tile drawn again between two shots moves a shadow's edge. With a shot taken before, how the two differ: the share
   * of pixels with any channel more than 2 in 255 apart, and the most any is apart. A cut that changes what a frame
   * costs and not what it shows is held to this. With `mirrors` the glass and the traced reflections are in it,
   * whose noise moves from shot to shot: two such shots of one view differ a little, and say by how much.
   */
  const marchShot = async (against?: Uint8Array, mirrors = false) => {
    const size: [number, number] = [640, 360], v = view(), row = Math.ceil((size[0] * 4) / 256) * 256, sparse = march.sparseVis
    const shot = async () => {
      const hdr = offscreen(gpu, size, gpu.sceneFormat), ldr = offscreen(gpu, size, gpu.format)
      const read = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const encoder = device.createCommandEncoder()
      // (No local lights: a passing car's headlamps would make two shots of one view two pictures.)
      march.draw(encoder, hdr, v, SHADOWS | (mirrors ? MIRRORS : 0), 0, undefined, undefined, undefined, { resetHistory: true, skipLocalLights: true })
      blit(encoder, hdr, ldr.color, 0, 0, [1, 0], 0)
      encoder.copyTextureToBuffer({ texture: ldr.texture }, { buffer: read, bytesPerRow: row }, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const bytes = new Uint8Array(read.getMappedRange().slice(0))
      read.unmap(); read.destroy(); ldr.destroy(); hdr.destroy()
      return bytes
    }
    paused = true
    let bytes: Uint8Array
    try {
      march.sparseVis = false
      bytes = await shot()
      // (A shading variant still compiling is stood in for by another: wait for the one meant.)
      for (let tries = 0; tries < 60 && (!march.shadeDrawn.wanted || !march.glassReady); tries++) { await new Promise((done) => setTimeout(done, 100)); bytes = await shot() }
    } finally { march.sparseVis = sparse; paused = false }
    if (!against) return { bytes, differ: 0, most: 0 }
    let differ = 0, most = 0
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = y * row + x * 4, d = Math.max(Math.abs(bytes[i] - against[i]), Math.abs(bytes[i + 1] - against[i + 1]), Math.abs(bytes[i + 2] - against[i + 2]))
      if (d > 2) differ++
      most = Math.max(most, d)
    }
    return { bytes, differ: differ / (size[0] * size[1]), most }
  }

  /**
   * How much of the picture from here differs between shadows from the sun's maps and shadows traced: the share
   * of pixels (of a small picture) that differ by more than a tenth of the range in any colour. For the checks.
   */
  const shadowsDiffer = async () => {
    const size: [number, number] = [640, 360], v = view(), was = march.maps, row = Math.ceil((size[0] * 4) / 256) * 256
    const shot = async (maps: boolean) => {
      march.maps = maps
      const hdr = offscreen(gpu, size, gpu.sceneFormat), ldr = offscreen(gpu, size, gpu.format)
      const read = device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const encoder = device.createCommandEncoder()
      march.draw(encoder, hdr, v, SHADOWS, 0)
      blit(encoder, hdr, ldr.color, 0, 0, [1, 0], 0)
      encoder.copyTextureToBuffer({ texture: ldr.texture }, { buffer: read, bytesPerRow: row }, size)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const bytes = new Uint8Array(read.getMappedRange().slice(0))
      read.unmap(); read.destroy(); ldr.destroy(); hdr.destroy()
      return bytes
    }
    paused = true
    const a = await shot(true), b = await shot(false)
    paused = false
    march.maps = was
    let differ = 0
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = y * row + x * 4
      if (Math.abs(a[i] - b[i]) > 24 || Math.abs(a[i + 1] - b[i + 1]) > 24 || Math.abs(a[i + 2] - b[i + 2]) > 24) differ++
    }
    return differ / (size[0] * size[1])
  }

  /** The march from here at the device's own pace, ms a frame at the canvas's full size: for comparing two settings fairly. */
  const paced = async (withFlags = flags, withPeople = false, withWand = false, withPieces = false, withPasses = false, withUnder = false) => {
    const to = offscreen(gpu, [canvas.width, canvas.height], gpu.sceneFormat), v = view()
    paused = true
    // With the people in sight drawn over it too, if asked: what they cost the GPU is the difference.
    const p = await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, withFlags, 0); if (withPeople) folk.draw(encoder, target, v, 0); if (withWand) staff.draw(encoder, target, v, 0); if (withUnder) shade.draw(encoder, target, v, shades(), groundUnder, march.day, march.sun.s); if (withPieces) falling.draw(encoder, target, v, march.sun.s, undefined, (withFlags & MIRRORS) !== 0); if (withPasses) pluginDraws.draw(encoder, target, v, 0) }, 100)
    paused = false
    to.destroy()
    return p.ms
  }

  /**
   * The GPU's own time for the march and for the bodies drawn over it, each pass by its own clock, at the canvas's full
   * size: the least and the middle of `times` frames, ms. On a GPU other threads share, the wall clock of `paced` says
   * how busy they are; a pass's own least time says more nearly what the pass costs (#259).
   */
  const passes = async (withFlags = flags, times = 40) => {
    if (!gpu.canTime) return null
    const to = offscreen(gpu, [canvas.width, canvas.height], gpu.sceneFormat), v = view()
    const set = device.createQuerySet({ type: 'timestamp', count: 4 }), resolved = device.createBuffer({ size: 32, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC }), read = device.createBuffer({ size: 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
    const march_: number[] = [], bodies_: number[] = []
    paused = true
    for (let i = 0; i < times; i++) {
      const encoder = device.createCommandEncoder()
      march.draw(encoder, to, v, withFlags, 0, { querySet: set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 })
      falling.draw(encoder, to, v, march.sun.s, { querySet: set, beginningOfPassWriteIndex: 2, endOfPassWriteIndex: 3 }, (withFlags & MIRRORS) !== 0)
      encoder.resolveQuerySet(set, 0, 4, resolved, 0)
      encoder.copyBufferToBuffer(resolved, 0, read, 0, 32)
      device.queue.submit([encoder.finish()])
      await read.mapAsync(GPUMapMode.READ)
      const [a, b, c, d] = new BigUint64Array(read.getMappedRange().slice(0))
      read.unmap()
      march_.push(Number(b - a) / 1e6)
      if (falling.count) bodies_.push(Number(d - c) / 1e6)
    }
    paused = false
    to.destroy(); set.destroy(); resolved.destroy(); read.destroy()
    const sum = (xs: number[]) => { const s = [...xs].sort((x, y) => x - y); return s.length ? { least: s[0], middle: s[s.length >> 1] } : null }
    return { march: sum(march_), bodies: sum(bodies_) }
  }

  /**
   * A fixed piece of work that is none of the engine's (four layers of lit pixels at the canvas's size) at the device's
   * own pace, ms a frame: how busy the GPU is with other things, so that a timing taken beside it can be trusted or not.
   */
  let filler: ReturnType<typeof import('../probe/fill.ts').fill> | null = null
  const quiet = async () => {
    const { fill } = await import('../probe/fill.ts')
    const to = offscreen(gpu, [canvas.width, canvas.height]), draw = (await (filler ??= fill(gpu))).draw(4)
    paused = true
    const p = await pace(gpu, to, draw, 60)
    paused = false
    to.destroy()
    return p.ms
  }

  // ── Spells (#246) ───────────────────────────────────────────────────────
  // A known spell is done at once from the kept library (spells.ts). Loaded lazily on first use in SF realms,
  // or eagerly in synthetic city / dev sessions so `engine.magic` and `engine.spell()` are synchronous.
  let spellsMod: typeof import('./spells.ts') | null = null
  let magic: ReturnType<typeof import('./spells.ts').caster> | null = null
  let inHand: Spell | null = null
  const ensureSpellsMod = async () => {
    if (spellsMod && magic) return { mod: spellsMod, magic }
    const mod = await import('./spells.ts')
    spellsMod = mod
    if (!magic) {
      magic = mod.caster({
        kind: staff.kind, feet: (x, z) => core.feet_at(x, z), make, strike,
        light: (at, radius) => { if (resetInProgress || blockIfShielded()) return; mover.postMessage({ ignite: at, radius, tick: 0 } satisfies Ask) },
        ball: smoke.ball, flash: smoke.glint,
      })
      inHand ??= mod.LIBRARY[0]
      casts()
    }
    return { mod, magic }
  }
  // What a realm's rules offer to do (hands.ts): keys and buttons, and the aimed ones entries of the wand's wheel
  // beside the spell in hand.
  const grip = hands(far, controls, over, () => { const v = view(); return { from: v.eye, to: v.forward } }, made, async () => {
    // The first cell the eye meets: the marcher says how far, and the cell is a little past that along the look.
    const v = view(), hit = await march.pick(v)
    if (!hit) return null
    const cell = v.eye.map((e, a) => Math.floor(e + v.forward[a] * (hit.t + 0.3))) as [number, number, number]
    // How far off it is, is from the person: on foot the eye may be three metres behind them, and what lay at their feet was out of reach (#366).
    const feet = me.on ? me.feet?.at : null
    return { cell, far: feet ? Math.hypot(cell[0] - feet[0], cell[1] - (feet[1] + 10), cell[2] - feet[2]) : hit.t }
  })
  const casts = () => { staff.powers = [{ name: inHand?.name ?? 'Fireball' }, ...grip.offered.filter((o) => o.aim).map((o) => ({ name: o.word, offer: o }))] }
  grip.onchange = casts
  casts()
  if (!LOCAL) await ensureSpellsMod()
  else if (!globalThis.VW_LANDING) void afterDissolve.then(() => { void ensureSpellsMod() })
  /** Casts a spell at a target, and says why not if it could not be. */
  const spell = (which: Spell, target: Aim | null) => { if (!magic) return 'spells loading'; const why = magic.cast(which, target, view()); if (why) over.notice(why); return why }
  staff.oncast = (target) => {
    const offer = (staff.powers[staff.power] as { offer?: (typeof grip.offered)[number] } | undefined)?.offer
    if (!offer) {
      if (inHand && magic) spell(inHand, target)
      else void ensureSpellsMod().then(({ mod }) => { inHand ??= mod.LIBRARY[0]; spell(inHand, target) })
      return
    }
    grip.do(offer)
    if (offer.hold) grip.do(offer, 'up')
  }
  // Words alone that call a known spell are taken before they are a wish; anything else is the making lane's wish.
  over.line.take((ask, dry) => {
    if (!staff.held) return false
    const called = ask.wish && !ask.picture && !ask.link && spellsMod ? spellsMod.known(ask.wish) : null
    if (!called || dry) return !!called
    inHand = called
    casts()
    staff.power = 0
    staff.cast()
    return true
  }, 'Cast')

  /** Rebuilds the env-probe cubemap at 64, 128 or 256 px a face (#584); rejects anything else. */
  const setEnvProbeSize = (size: number): Promise<EnvProbeSize | null> => {
    const n = Number(size)
    if (!isEnvProbeSize(n)) return Promise.reject(new Error(`setEnvProbeSize: size must be 64, 128 or 256 (got ${String(size)})`))
    return march.setEnvProbeSize(n)
  }

  // For the checks, and for looking round from the console.
  // Public console & test surface for graphics presets, auto-detection, features, and resolution (#704).
  const engineGraphics = {
    get presets() { return graphics.presets },
    get preset() { return activeTier },
    set preset(p: string) { graphics.set(p) },
    autoDetect: graphics.autoDetect,
    get autoDetected() { return choice.autoDetected },
    get features() { return choice.features },
    set features(patch: Partial<QualityFeatures>) { choice.setFeatures(patch) },
    /** The resolution and preset: { scale, auto, setup, autoDetect, features, limit, target, fixed }; set with any of scale, auto, setup, autoDetect, features, limit and target, as the panel does. */
    get resolution() { return graphics.resolution.get() },
    set resolution(to: { scale?: number; auto?: boolean; target?: number; setup?: GraphicsSetup; autoDetect?: boolean; features?: Partial<QualityFeatures>; limit?: FpsLimit }) { resolve(to) },
    /** The screen's own frame, ms, as a target of 0 aims at. */
    get screenMs() { return fastestMs },
    /** Whether the scale is pinned (manual resolution, the address, a check), not the GPU's to steer. */
    get pinned() { return fixed || pacing.governor.pinned },
  }
  Object.assign(globalThis, { engine: { world, pose, gpu, input: controls, hud: over, things: made, asker: wishes, ask: wishes.ask, wish, gathering, march, wand: staff, view, alive, stunts: stuntHud, car, fineCar, me, tempo, shots: streaks, wheels: carWheels, feet: (x: number, z: number) => core.feet_at(x, z), /** What the ground's top is made of at a column, by the land's rule (cells). */ top: (x: number, z: number) => core.top_at(Math.round(x), Math.round(z)), /** What a cell is made of as this page has it (0: nothing), for the checks: whether the eye is in something. */ kind: (x: number, y: number, z: number) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)), folk, folkClock, paced, burst, steps, stepsBy, marchShot, quiet, blast, strike, ignite, shoot, cut, place, set: (at: [number, number, number], radius: number, kind: number) => make(ball(at[0], at[1], at[2], radius, kind), at), pickTool, get tool() { return tools[tool].name }, ground: (x: number, z: number) => core.ground_at(Math.round(x * M), Math.round(z * M)) / M, pick, debris, smoke, get burning() { return burning }, get flowing() { return running }, water, get others() { return others?.count ?? 0 }, say: (text: string) => others?.say(text), shadowsDiffer, fell, get dropping() { return loose() + lying.length + putting.length }, get bodies() { return bodies }, get leaning() { return leaning() }, get hour() { return hour }, set hour(h: number | null) { setHour(h) }, get rain() { return march.rain }, set rain(v: number) { march.rain = v }, get settling() { return waiting > 0 }, /** Whether the page has stopped drawing (#367): set while another page on the same GPU is being timed (test/paired.mjs). */ get resting() { return paused }, set resting(on: boolean) { paused = on }, get gpuMs() { return gpuMs }, get windowMs() { return windowMs }, get cpuMs() { return cpuMs }, off, overlayPasses, spent, laps, get frameMs() { return frameMs }, get scale() { return scale }, set scale(v: number) { scale = v; pacing.governor.pin(v) }, /** The dynamic resolution governor (res-governor.ts): role, scale, shed quality steps, its cost model. */ get governor() { const g = pacing.governor; return { role: g.role, scale: g.scale, floor: g.floor, shed: g.shed, steps: QUALITY_STEPS.slice(0, g.shed), clocked: g.clocked, lateShare: g.lateShare, costPerScale2: g.costPerScale2, fixedMs: g.fixedMs, range: g.range } }, graphics: engineGraphics, get flags() { return flags }, set flags(v: number) { flags = v }, taa: { get enabled() { return taaEnabled }, set enabled(v: boolean) { setUpscaleMode(v ? 'tsr' : 'off', false) }, get sharpness() { return taaSharpness }, set sharpness(v: number) { setUpscaleSharpness(v, false) }, reset: resetTaa, stats: () => taaPass?.stats() ?? null, get ms() { return taaMs } }, upscaler: { get modes() { return UPSCALE_MODES }, get presets() { return UPSCALE_PRESETS }, get mode() { return upscaleMode }, set mode(m: UpscaleMode) { setUpscaleMode(m) }, get preset() { return currentUpscalePreset() }, set preset(p: UpscalePreset | 'custom') { if (p !== 'custom') setUpscalePreset(p) }, get sharpness() { return taaSharpness }, set sharpness(v: number) { setUpscaleSharpness(v) }, get phaseCount() { const rw = taaPass?.stats().renderSize[0] || Math.max(1, Math.round(canvas.width * scale)); return jitterPhaseCount(rw, canvas.width) }, get ms() { return taaMs }, reset: resetTaa, stats: () => taaPass?.stats() ?? null }, gtao: { stats: () => march.gtaoStats, get ms() { return gtaoMs } }, sunCompute: { stats: () => march.sunComputeStats }, clusterLights: { get enabled() { return clusterLightsEnabled }, set enabled(v: boolean) { clusterLightsEnabled = !!v && hasCompute; if (clusterLightsEnabled && !march.localLights.clustered) ensureClusterLights() }, get active() { return lastClusterActive }, get count() { return march.localLights.clusterCount }, stats: () => march.localLights.clustered?.stats() ?? null, get ms() { return clusterLightsMs } }, dynShadows: { get enabled() { return dynShadowsEnabled }, set enabled(v: boolean) { dynShadowsEnabled = !!v; if (dynShadowsEnabled && !dynShadows) ensureDynShadows() }, get active() { return lastDynShadowActive }, stats: () => dynShadows?.stats() ?? null, get ms() { return dynShadowsMs } }, skyLut: { get enabled() { return skyLutEnabled }, set enabled(v: boolean) { skyLutEnabled = !!v && hasCompute; if (skyLutEnabled && !skyLut) ensureSkyLut() }, get active() { return lastSkyLutActive }, invalidate: () => skyLut?.invalidate(), stats: () => skyLut?.stats() ?? null }, envProbe: { stats: () => march.envProbeStats, invalidate: () => march.invalidateEnvProbe(), setSize: (size: number) => setEnvProbeSize(size) }, setEnvProbeSize, /** `legacy` (six analytic dents) or `field` (the 10 cm crash field, #584). */ setCrashMode, /** Draw hero exteriors with their per-pixel paint/trim mask or without it (#584). */ setSurfaceMask: applyHeroSurfaceMask, /** Pins the patrol's strobes to a 4-bit mask (bits 0-1 red, 2-3 blue) or, with null, frees them to the clock; returns the mask in force (#584). */ setLampPhases: (mask: number | null) => (lampPhaseOverride = mask === null ? null : mask & 15), /** The camera a capture was taken with, and the screen it was taken on (#584): the eye, its angles, the lens and the viewport, pixel ratio and canvas that must not change a shot. */ shotCamera: () => ({ x: pose.x, y: pose.y, z: pose.z, yaw: pose.yaw, pitch: pose.pitch, tilt: pose.tilt ? [...pose.tilt] : null, fov, driveFov, lampPhases: lampPhaseOverride, viewport: [innerWidth, innerHeight], dpr: devicePixelRatio || 1, canvas: [canvas.width, canvas.height] }), crash: { get settings() { return crashSettings() }, status: crashFieldStatus }, volClouds: { get enabled() { return volCloudsEnabled }, set enabled(v: boolean) { volCloudsEnabled = !!v && hasCompute; if (volCloudsEnabled && !volClouds) ensureVolClouds(); resetVolumetrics() }, get active() { return lastVolCloudsActive }, reset: () => { volCloudsNeedsReset = true; volClouds?.reset() }, stats: () => volClouds?.stats() ?? null, get ms() { return volCloudsMs } }, froxelFog: { get enabled() { return froxelFogEnabled }, set enabled(v: boolean) { froxelFogEnabled = !!v && hasCompute; if (froxelFogEnabled && !froxelFog) ensureFroxelFog(); resetVolumetrics() }, get active() { return lastFroxelFogActive }, reset: () => { froxelFogNeedsReset = true; froxelFog?.reset() }, stats: () => froxelFog?.stats() ?? null, get ms() { return froxelFogMs } }, gi: { get enabled() { return giOverride !== null ? giOverride : (activeFeatures.gi && !activeFeatures.fastShade) }, set enabled(v: boolean) { giOverride = !!v; if (v && !giPass && hasCompute) ensureGiPass(); resetGi() }, get active() { return lastGiActive }, get ms() { return giMs }, get cascadeMs() { return giCascadeMs }, get traceMs() { return giTraceMs }, get svgfMs() { return giSvgfMs }, get resets() { return giPass?.stats().resets ?? 0 }, reset: resetGi, stats: () => giPass?.stats() ?? null }, restir: { get enabled() { return restirOverride !== null ? restirOverride : (activeFeatures.gi && !activeFeatures.fastShade && budgetTier !== 'xr') }, set enabled(v: boolean) { restirOverride = !!v; if (v && !restirPass && hasCompute) ensureRestirPass(); resetRestir() }, get active() { return lastRestirActive }, get lights() { return lastRestirActive ? march.localLights.clusterCount : 0 }, get resets() { return restirPass?.stats().resets ?? 0 }, reset: resetRestir, stats: () => restirPass?.stats() ?? null } } })
  Object.defineProperty((globalThis as unknown as { engine: object }).engine, 'ears', { get: () => ears })
  Object.defineProperty((globalThis as unknown as { engine: object }).engine, 'pillars', { get: () => pillars, configurable: true, enumerable: true })
  Object.assign((globalThis as unknown as { engine: object }).engine, {
    captureBuffers: () => (pillars ? pillars.captureBuffers() : Promise.resolve(null)),
  })
  if (joined) Object.assign((globalThis as unknown as { engine: object }).engine, { lobby: joined.lobby, arrival })
  // In a lobby: whose server this is in the corner, who is here, what it says, the way out (lobbies.ts).
  if (joined) void import('./lobbies.ts').then((l) => l.inside({ master: MASTER!, hud: over, input: controls, door: joined }))
  Object.assign((globalThis as unknown as { engine: object }).engine, { kept: ghost })
  // The last thing made in this page, taken out again (page/maker.ts; "undo" on the bar does the same).
  if (makesHere) Object.assign((globalThis as unknown as { engine: object }).engine, { unmake: () => wishes.rule('', { undo: true }), making: makingSeam })
  // A voice for what people say (#264: being tried, off unless asked for): others' words, not this page's own.
  if (far && query.has('voices')) { const shown = far.onsaid; far.onsaid = (v) => { shown?.(v); if (v.by !== far.me) ears?.spoke(v, query.get('voices')) } }
  // The core built again and taken while the page runs (#264): this thread's own, then the workers', and every
  // sector is made again behind the picture. A person on foot is taken up, the core their body walks in (`shadow`)
  // takes the new build and is told the world's edits again, and they are set down where they stood, keys held
  // still held. Answers how long this thread's part took. Not carried across, alone: whatever is loose (the mover's core).
  const recore = async (url: string) => {
    const began = performance.now()
    const prev = inner
    const mod = await compileCore(url)
    const next = await open<Core>(url, { module: mod })
    inner = next
    for (let i = 0; i < rebindCore.length; i++) rebindCore[i]()
    dropped(prev)
    useFineCore(inner)
    applyMainBudget()
  if (podiumActive) inner.world_podium?.(1)
    if (world.options.bricks) inner.fine_cells(1)
    for (const e of world.done()) tellCore(e.words)
    if (STREAM) {
      const bx = Math.round(ahead ? ahead[0] : pose.x * M), bz = Math.round(ahead ? ahead[2] : pose.z * M)
      await nearMain(inner, bx, bz)
    }
    recoreUrl = url
    recoreModule = mod
    shadowLosses = 0
    shadowCoreReverted = false
    world.recore(url, mod)
    if (shadow) {
      const on = me.on, held = on ? ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ShiftLeft', 'ShiftRight'].filter((code) => controls.held(code)) : []
      if (on) me.walk(false)
      shadow.postMessage({ core: url, module: mod } as never)
      shadow.postMessage({ env: { sea: 0, rain: Math.round(march.rain * 20) / 20 } } satisfies Ask)
      if (STREAM) shadow.postMessage({ bay: [Math.round(pose.x * M), Math.round(pose.z * M)] } as never)
      const done = world.done()
      if (done.length) shadow.postMessage({ edit: stream(done), after: -1, age: shadowAge } satisfies Ask)
      if (on) { me.walk(true); for (const code of held) dispatchEvent(new KeyboardEvent('keydown', { code })) }
    }
    return performance.now() - began
  }
  Object.defineProperties((globalThis as unknown as { engine: object }).engine, Object.getOwnPropertyDescriptors({
    recore,
    get coreReverted() { return world.coreReverted || shadowCoreReverted },
  }))
  // The workshop (#264, workshop.ts): what the engine could not do yet, and sending it to a development session.
  if (RULES.models) {
    const { workshop } = await import('./workshop.ts')
    Object.assign((globalThis as unknown as { engine: object }).engine, { workshop: workshop(over, wishes) })
  }
  // The engine's plugins (#264, plugins.ts): page sides the world says to have, imported as it says so; and what they draw with.
  Object.assign((globalThis as unknown as { engine: object }).engine, { draws: pluginDraws })
  if (far) {
    const { plugins } = await import('./plugins.ts')
    Object.assign((globalThis as unknown as { engine: object }).engine, { plugins: plugins(far) })
  }
  // People (#218): which residents a rule of the world has taken off their rounds.
  Object.assign((globalThis as unknown as { engine: object }).engine, { takenOff })
  // The wand's spells, on a line of their own (#246).
  Object.defineProperty((globalThis as unknown as { engine: object }).engine, 'magic', { get: () => magic, configurable: true, enumerable: true })
  Object.assign((globalThis as unknown as { engine: object }).engine, { hands: grip, spell: (words: string, target: Aim | null = staff.target) => { const s = spellsMod?.known(words); return s ? spell(s, target) : 'not a known spell' } })

  // What this page's person holds, as they see it themselves (#246, held.ts). With a figure of their own in view
  // (the eye behind), the figure carries it as everyone's does. With the eye in the head, or flying as an eye with
  // no body, the thing itself is drawn before the eye: low and to the right, pointing where they look.
  let inView: { id: string; piece: Piece; size: [number, number, number]; grain: number } | null = null
  const ownHold = (v: View) => {
    const h = grip.holding
    if (h?.id !== inView?.id || (h && !me.carry)) {
      inView?.piece.destroy()
      inView = null
      // A thing of finer cells (#372) is carried and seen at its own grain.
      me.carry = h ? carried(h.cells, h.grain ?? 1) : undefined
      if (h) { const b = block(h.cells), born = thing(b.kinds, b.size); born.com = [b.size[0] / 2, b.size[1] / 2, b.size[2] / 2]; inView = { id: h.id, piece: falling.add(born), size: b.size, grain: h.grain ?? 1 } }
    }
    if (!inView) return
    // Behind one's own figure it is in the figure's hand: the thing before the eye is put out of sight (no cell of it has any size).
    const own = me.feet !== null && me.view === 'behind'
    Object.assign(inView.piece, own ? { cell: 0 } : beforeEye(v, inView.size, inView.grain))
  }
  Object.assign((globalThis as unknown as { engine: object }).engine, { held: { get shown() { return inView && inView.piece.cell > 0 ? { id: inView.id, pos: inView.piece.pos, rot: inView.piece.rot, cell: inView.piece.cell } : null } } })
  // Wire the live Tier 2 simulation hooks into `frame()`, `updateLocalLights()`, and `startSound()`.
  playHooks = {
    alive,
    me,
    stuntHud,
    gathering,
    grip,
    moving,
    shades,
    wheelVehicles,
    groundUnder,
    groundSample,
    drawAhead,
    fallOn,
    stepSpells,
    stepFight,
    drawSpells,
    syncWeapon,
    ownHold,
    worldPace,
    getMagic: () => magic,
    getMade: () => made,
    getWishes: () => wishes,
    getFar: () => far,
    getOthers: () => others,
  }

  // A thing of finer cells stood beside the world (#259, fine.ts): cells as base64 of 16-bit kinds, its size, where
  // the middle of its foot is (the world's cells), how many of its cells make one of the world's, a turn about y.
  const fine = (cells: string, size: [number, number, number], at: [number, number, number], per = 4, turn: number | [number, number, number, number] = 0) => {
    const kinds = new Uint16Array(Uint8Array.from(atob(cells), (c) => c.charCodeAt(0)).buffer)
    const piece = falling.add(thing(kinds, size))
    Object.assign(piece, { pos: at, rot: typeof turn === 'number' ? [0, Math.sin(turn / 2), 0, Math.cos(turn / 2)] : turn, cell: 1 / per })
    beside.set(piece, { kinds, size, per })
    return piece
  }
  // The handover (#259, `?bricks=1`): such a thing, where it lies and as it is turned, becomes finer cells of the
  // world, and is no longer drawn beside it. One edit of rows, known to this page's picture only.
  const beside = new Map<object, { kinds: Uint16Array; size: [number, number, number]; per: number }>()
  // An edit of finer cells is taken whole or not at all. Each sector of the finest box it reaches is made with it
  // here first, on the page's own core, after the edits already there: if one refuses it (the switch is off, or the
  // sector would hold more blocks or words than it may: the core's scratch.rs `FINE_BLOCKS`, `TREE_WORDS`) it is not
  // made part of the world, and the caller is told. A sector that has refused an edit from elsewhere refuses these too.
  const taken = (edit: Edit) => {
    core.fine_cells(world.options.bricks ? 1 : 0)
    const lo = [0, 1, 2].map((a) => Math.floor(edit.box[a] / 64)), hi = [3, 4, 5].map((a) => Math.floor((edit.box[a] - 1) / 64))
    for (let sz = lo[2]; sz <= hi[2]; sz++) for (let sx = lo[0]; sx <= hi[0]; sx++) {
      const words = stream([...world.reaching(sx, sz), edit]), room = core.edits_room(words.length)
      wasmView(Int32Array, core.memory, room, words.length).set(words)
      for (let sy = lo[1]; sy <= hi[1]; sy++) {
        core.make_sector(sx, sy, sz, 0)
        if (core.fine_refused()) { console.warn(`an edit of finer cells was refused: ${world.options.bricks ? `sector ${sx} ${sy} ${sz} would hold too much` : 'cells hold no finer cells here (bricks=1)'}`); return false }
      }
    }
    change(edit)
    return true
  }
  const fineRest = (grain = 4) => {
    let rows = 0, cells = 0, refused = 0
    for (const [piece, t] of beside) {
      const p = piece as { born: { com: [number, number, number] }; pos: [number, number, number]; rot: [number, number, number, number]; destroy(): void }
      const r = restedRows(t.kinds, t.size, p.born.com, p.pos, p.rot, t.per, grain)
      put()
      // One the world refuses stays as it was, beside the world.
      if (!taken(fineRows(r.runs, r.box, grain))) { refused++; continue }
      p.destroy()
      beside.delete(piece)
      rows += r.runs.length / 5; cells += r.cells
    }
    return { rows, cells, refused }
  }
  // The same thing as cells of the world itself, a quarter or an eighth the size (#259, `?bricks=1`): one edit of rows, known to
  // this page's picture only (the solver, a shared world and other pages are not told). Returns how many rows it was: 0
  // when the world refused it.
  const fineEdit = (cells: string, size: [number, number, number], at: [number, number, number], quarters = 0, grain = 4) => {
    const { runs, box } = rowsOf(new Uint16Array(Uint8Array.from(atob(cells), (c) => c.charCodeAt(0)).buffer), size, at, quarters, grain)
    put()
    return taken(fineRows(runs, box, grain)) ? runs.length / 5 : 0
  }
  /**
   * The far model (#450) as measured: each pixel's building over the whole picture at `size`, four bytes a pixel, rows
   * from the top. A face of the far model gives its building's number (three bytes) and which way it looks (the fourth,
   * 1 to 5); a cell the march met gives number 1 and way 6; sky and sea give nothing (all four 0).
   */
  const farIds = async (size: [number, number]) => {
    const v = view(), to = offscreen(gpu, size, 'rgba8unorm'), row = Math.ceil((size[0] * 4) / 256) * 256
    const read = [0, 1].map(() => device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }))
    paused = true
    const encoder = device.createCommandEncoder()
    march.draw(encoder, to, v, PICK, 0)
    encoder.copyTextureToBuffer({ texture: to.texture }, { buffer: read[0], bytesPerRow: row }, size)
    farModel.drawIds(encoder, to.color, to.depth, size, v)
    encoder.copyTextureToBuffer({ texture: to.texture }, { buffer: read[1], bytesPerRow: row }, size)
    device.queue.submit([encoder.finish()])
    await Promise.all(read.map((r) => r.mapAsync(GPUMapMode.READ)))
    const [cells, faces] = read.map((r) => new Uint8Array(r.getMappedRange().slice(0)))
    read.forEach((r) => { r.unmap(); r.destroy() }); to.destroy()
    paused = false
    const out = new Uint8Array(size[0] * size[1] * 4)
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = y * row + x * 4, o = (y * size[0] + x) * 4
      if (faces[i] | faces[i + 1] | faces[i + 2] | faces[i + 3]) { out[o] = faces[i]; out[o + 1] = faces[i + 1]; out[o + 2] = faces[i + 2]; out[o + 3] = faces[i + 3] }
      else if (cells[i] | cells[i + 1] | cells[i + 2] | cells[i + 3]) { out[o] = 1; out[o + 3] = 6 }
    }
    return out
  }
  /**
   * The windows of the far model the eye sees now, as the eggs' lockers know them (#450, lockers.ts `Key`): for each,
   * its key and style, how many pixels of a picture `size` big its bay covers and how many of them are its glass, the
   * box they lie in (pixels from the top left), and where its glass is (cells: the middle of the points of it). Only
   * walls with windows, and only windows with at least `least` pixels of glass. For sf/lockers.mjs, which places them.
   */
  const lockerWindows = async (size: [number, number], least = 4) => {
    const v = view(), to = offscreen(gpu, size, 'rgba8unorm'), row = Math.ceil((size[0] * 16) / 256) * 256
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC
    const keys = device.createTexture({ size, format: 'rgba32uint', usage }), at = device.createTexture({ size, format: 'rgba32float', usage })
    const read = [0, 1].map(() => device.createBuffer({ size: row * size[1], usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ }))
    paused = true
    const encoder = device.createCommandEncoder()
    march.draw(encoder, to, v, PICK, 0)
    await farModel.drawKeys(encoder, keys.createView(), at.createView(), to.depth, size, v)
    encoder.copyTextureToBuffer({ texture: keys }, { buffer: read[0], bytesPerRow: row }, size)
    encoder.copyTextureToBuffer({ texture: at }, { buffer: read[1], bytesPerRow: row }, size)
    device.queue.submit([encoder.finish()])
    await Promise.all(read.map((r) => r.mapAsync(GPUMapMode.READ)))
    const k = new Uint32Array(read[0].getMappedRange()), p = new Float32Array(read[1].getMappedRange())
    const seen = new Map<string, { key: [number, number, number, number]; style: number; bay: number; glass: number; sum: [number, number, number]; box: [number, number, number, number] }>()
    for (let y = 0; y < size[1]; y++) for (let x = 0; x < size[0]; x++) {
      const i = (y * row) / 4 + x * 4, w = k[i], flags = w >>> 28
      if (!(flags & 1)) continue
      const key: [number, number, number, number] = [w & 0xffffff, (w >>> 24) & 7, k[i + 1] | 0, k[i + 2] | 0], name = key.join()
      let f = seen.get(name)
      if (!f) seen.set(name, (f = { key, style: k[i + 3], bay: 0, glass: 0, sum: [0, 0, 0], box: [x, y, x, y] }))
      f.bay++
      f.box = [Math.min(f.box[0], x), Math.min(f.box[1], y), Math.max(f.box[2], x), Math.max(f.box[3], y)]
      if (flags & 2) { f.glass++; f.sum[0] += p[i]; f.sum[1] += p[i + 1]; f.sum[2] += p[i + 2] }
    }
    read.forEach((r) => { r.unmap(); r.destroy() }); keys.destroy(); at.destroy(); to.destroy()
    paused = false
    return [...seen.values()].filter((f) => f.glass >= least).map(({ key, style, bay, glass, sum, box }) => ({ key, style, bay, glass, box, at: sum.map((s, a) => Math.round((v.eye[a] + s / glass) * 10) / 10) }))
  }
  /**
   * What the far model costs the GPU here, at the canvas's full size and the device's own pace: the march alone and
   * the march with the far model, turn about, the middle of `rounds` each, ms a frame (a pass's own clock says the
   * march's time on this GPU, not the pass's: #423).
   */
  const farPasses = async (rounds = 5) => {
    const to = offscreen(gpu, [canvas.width, canvas.height], gpu.sceneFormat), v = view(), alone: number[] = [], both: number[] = [], fogged: number[] = []
    paused = true
    for (let i = 0; i < rounds; i++) {
      alone.push((await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, flags, 0) }, 100)).ms)
      both.push((await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, flags, 0); farModel.draw(encoder, target, v) }, 100)).ms)
      // And the marine layer over both, where it is on (fog.ts).
      if (marine.strength > 0) fogged.push((await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, flags, 0); farModel.draw(encoder, target, v); marine.draw(encoder, target, farModel.depth, v, 0) }, 100)).ms)
    }
    paused = false
    to.destroy()
    const middle = (xs: number[]) => [...xs].sort((x, y) => x - y)[xs.length >> 1]
    return { march: middle(alone), withFar: middle(both), withFog: fogged.length ? middle(fogged) : null, size: [canvas.width, canvas.height], ...farModel.stats }
  }
  Object.assign((globalThis as unknown as { engine: object }).engine, { fine, fineEdit, fineRest, falling, passes, far: farModel, farIds, lockerWindows, farPasses, pause: (on: boolean) => { paused = on }, get menuPaused() { return isMenuPaused() } })
  // How thick the marine layer is, 0 to 1 (fog.ts): a property, as the hour and the rain are.
  Object.defineProperty((globalThis as unknown as { engine: object }).engine, 'fog', { get: () => marine.strength, set: (v: number) => { marine.strength = Math.max(0, Math.min(1, v)) } })

  // `?living=car` (or `?living=finecar`): a fine-look car to drive stands in the street ahead of where the page starts, with no console needed (#61).
  if (query.get('living') === 'car' || query.get('living') === 'finecar') void (async () => {
    if (far) while (!far.live) await new Promise((done) => setTimeout(done, 100))
    // In a shared world one is enough: whoever comes later finds the one that is there.
    if (far && [...made.all.values()].some((t) => t.name === 'car')) return
    const x = Math.round(pose.x * M) + 60, z = Math.round(pose.z * M) + 4
    await alive.spawn(car([x, core.ground_at(x, z) + 5, z]))
  })()
  // ── A realm run alone (#450, local.ts) ─────────────────────────────────
  // Its living things come from a kept library: each a plain file beside the page (sf/kept.mjs), set down where the
  // realm says. Nothing is made: a visitor drives what was kept.
  /** A kept thing as sf/kept.mjs writes it: its body's cells and each part of its look as a palette and runs. */
  type Runs = { palette: number[]; runs: string; roles?: string[] }
  type KeptLook = Runs & { size: [number, number, number]; per: number; low: [number, number, number]; surface?: string }
  type Kept = Omit<Making, 'low' | 'cells' | 'fine'> & { body: Runs; detail?: { png: string }; fine?: KeptLook[]; looks?: KeptLook[]; heroMesh?: VehicleHero['descriptor']; heroCharts?: VehicleHero['charts']; mechanical?: unknown; heroWheels?: unknown; heroSubMeshes?: unknown; heroCockpit?: unknown; heroLod1?: VehicleHero['lod1']; heroLod1Charts?: VehicleHero['lod1Charts'] }
  /** Runs (a count and which of the palette, each unsigned LEB128, in base64) as `n` cells; throws where they do not fill exactly `n`. */
  const unrun = <T extends Int32Array | Uint16Array>(r: Runs, n: number, As: { new (n: number): T }): T => {
    const bytes = Uint8Array.from(atob(r.runs), (c) => c.charCodeAt(0)), out = new As(n)
    let at = 0, i = 0
    const leb = () => { let v = 0, shift = 1, b; do { b = bytes[i++]; v += (b & 127) * shift; shift *= 128 } while (b & 128 && i < bytes.length); return v }
    while (i < bytes.length) { const count = leb(), kind = r.palette[leb()]; if (at + count > n || kind === undefined) throw new Error('a kept thing whose runs do not fit'); out.fill(kind, at, at + count); at += count }
    if (at !== n) throw new Error('a kept thing whose runs do not fill it')
    return out
  }
  const decodeKept = async (file: string, m: Kept, paint?: number, matte = false): Promise<Omit<Making, 'low'>> => {
    // Paint takes `paint`'s colour, and shines unless a garage sprayed it a matte finish (#711, paint.ts `coatOf`).
    const palette = (r: Runs) => r.palette.map((kind, i) => {
      if (!kind || r.roles?.[i] !== 'paint') return kind
      return ((paint ?? kind) & 0xff00) | (kind & 0xff & ~POLISHED_BIT) | (matte ? 0 : POLISHED_BIT)
    })
    const body = paint === undefined && !matte ? m.body : { ...m.body, palette: palette(m.body) }
    const cells = unrun(body, m.size[0] * m.size[1] * m.size[2], Int32Array)
    const detailId = m.detail?.png ? await detailImage(m.detail.png).then((img) => falling.detail(file, img), () => 0) : 0
    const keptLooks = m.fine ?? (m.heroMesh ? (m.looks ? wornLooks(m.looks) : undefined) : undefined)
    const fine = keptLooks ? await Promise.all(keptLooks.map(async (f, idx) => {
      const polished = f.roles ? palette(f) : f.palette
      // Decode high-res fine vehicle cells & faces off the main thread so boot/landing never stalls (#129).
      const decoded = await askSmoother({ runs: f.runs, kinds: polished, size: f.size, cells: true }).catch(() => ({ key: 0 } as FaceAnswer))
      const fineCells = decoded.cells ?? unrun({ palette: polished, runs: f.runs }, f.size[0] * f.size[1] * f.size[2], Uint16Array)
      await prebakeLook(fineCells, f.size, Boolean(f.surface) || !(idx > 0 && f.per > 4), f.surface).catch(() => null)
      return { size: f.size, per: f.per, low: f.low, cells: fineCells, ...(detailId && idx === 0 ? { detail: detailId } : {}), ...(f.surface ? { surface: f.surface } : {}) }
    })) : undefined
    let hero: VehicleHero | undefined
    // A paint laid over its roles (the Valet's) is none of its variants: the car's livery comes off.
    if (m.heroMesh) {
      const hv = heroVehicleMod ?? (heroVehicleMod = await import('./hero-vehicle.ts'))
      try { hero = hv.vehicleHero(m, file, paint === undefined ? undefined : {}, fine?.[0]?.cells) }
      catch (error) { console.warn(`${file}: ${String(error)}`) }
    }
    return { ...m, cells, fine, hero }
  }
  const keptFiles = new Map<string, Promise<Omit<Making, 'low'> | null>>()
  /**
   * Where a thing `size` cells big (its length along x) may stand at a kerb near (x, z), as a parked car does: on
   * asphalt, its near side a few cells off a pavement, nothing standing in its box (a tree's crown, a pole) or in
   * the 30 m of road ahead of it. It
   * looks along the streets of the squares (bay.ts `names`) that run along x (the kept thing turns in no other way
   * yet), nearest first, within 300 m. Null where there is none; the street graph (#450, the data lane) will name
   * parking edges in its place.
   */
  const parked = new Map<string, [number, number, number] | null>()
  const parkedPending = new Map<string, Promise<[number, number, number] | null>>()
  const kerbside = async (x: number, z: number, size: readonly [number, number, number]): Promise<[number, number, number] | null> => {
    const road = (px: number, pz: number) => (core.top_at(Math.round(px), Math.round(pz)) & 15) === 6
    const clear = (px: number, pz: number) => {
      const g = core.ground_at(Math.round(px), Math.round(pz))
      if (g <= -25) return false
      for (let y = 2; y <= size[1] + 6; y += 2) if (core.world_kind(Math.round(px), g + y, Math.round(pz))) return false
      return true
    }
    const half = size[0] / 2 + 4, wide = size[2] / 2 + 3, candidates: { at: [number, number]; far: number }[] = []
    for (const square of await streets([x, z], 3200).catch(() => [])) for (const way of square.ways) for (let i = 1; i < way.line.length; i++) {
      const [ax, az] = way.line[i - 1], [bx, bz] = way.line[i], length = Math.hypot(bx - ax, bz - az)
      if (!length || Math.abs(bz - az) / length > 0.25) continue
      for (let d = 0; d <= length; d += 20) { const px = ax + ((bx - ax) * d) / length, pz = az + ((bz - az) * d) / length, far = Math.hypot(px - x, pz - z); if (far < 3000) candidates.push({ at: [px, pz], far }) }
    }
    candidates.sort((a, b) => a.far - b.far)
    // Time-slice kerb probing across frames (<= 4 ms/frame) so `setDown()` / `reset()` never stall on 300 m of `world_kind` checks (#255).
    let deadline = performance.now() + 4
    const ahead = Array.from({ length: 15 }, (_, i) => half + 20 * (i + 1))
    for (const { at: [px, pz] } of candidates) {
      if (performance.now() >= deadline) {
        await nextFrame()
        deadline = performance.now() + 4
      }
      for (const side of [1, -1]) {
        // Out from the middle of the road to where the asphalt ends: the kerb.
        let out = 0
        while (out < 160 && road(px, pz + side * (out + 2))) out += 2
        if (out < wide * 2 || out >= 160) continue
        const cz = pz + side * (out - wide), corners = [[-half, -wide], [half, -wide], [-half, wide], [half, wide], [0, 0]]
        // On a gentle grade (under 1 in 12 along it): the body stands level, and on a steep street one end would be in the hill.
        const grounds = corners.map(([dx, dz]) => core.ground_at(Math.round(px + dx), Math.round(cz + dz)))
        if (Math.min(...grounds) <= -25) continue
        if (Math.max(...grounds) - Math.min(...grounds) > (half * 2) / 12) continue
        if (streetLife?.inTrack?.(px, cz, wide)) continue
        if (corners.every(([dx, dz]) => road(px + dx, cz + dz) && clear(px + dx, cz + dz)) && ahead.every((d) => road(px + d, cz) && clear(px + d, cz))) return [Math.round(px), Math.max(...grounds), Math.round(cz)]
      }
    }
    return null
  }
  const kerbSpotOf = (k: { file: string; at: readonly [number, number, number] }, size: readonly [number, number, number]): Promise<[number, number, number] | null> => {
    if (parked.has(k.file)) return Promise.resolve(parked.get(k.file)!)
    const inflight = parkedPending.get(k.file)
    if (inflight) return inflight
    const run = kerbside(k.at[0], k.at[2], size).then((spot) => {
      if (spot !== null || core.ground_at(Math.round(k.at[0]), Math.round(k.at[2])) > -25) parked.set(k.file, spot)
      return spot
    }).finally(() => { parkedPending.delete(k.file) })
    parkedPending.set(k.file, run)
    return run
  }
  let resettingNow: Promise<void> | null = null
  let resetQueued: Promise<void> | null = null
  let resetAgain = false
  let resetWantAfoot: boolean | null = null
  let releaseResetInput: (() => void) | null = null
  const nextFrame = () => new Promise<void>((done) => {
    let settled = false
    const finish = () => { if (!settled) { settled = true; done() } }
    requestAnimationFrame(finish)
    setTimeout(finish, 34)
  })
  /** What each car made again from the save, or set down as the realm's kept car, is (`carKindOf`, #711). */
  const carKinds = new WeakMap<Thing, CarKind>()
  const setDown = async (gen = ++setDownGen) => {
    const list = LOCAL?.kept ?? []
    const out: (Awaited<ReturnType<typeof alive.spawn>> | null)[] = []
    for (let i = 0; i < list.length; i += 2) {
      if (gen !== setDownGen) return out
      const batch = list.slice(i, i + 2)
      const spawned = await Promise.all(batch.map(async (k) => {
        if (!keptFiles.has(k.file)) keptFiles.set(k.file, fetch(new URL(k.file, location.href)).then((r) => (r.ok ? r.json() : null)).then(async (m: Kept | null) => {
          if (!m) return null
          return decodeKept(k.file, m)
        }, () => null))
        const making = await keptFiles.get(k.file)
        if (!making || gen !== setDownGen) return null
        // Over the ground where it stands (bay.ts has the tiles there by now: the realm begins beside it), or at the
        // kerb of a street near there.
        const spot = k.kerb ? await kerbSpotOf(k, making.size) : null
        if (gen !== setDownGen) return null
        // A kerb's spot says the highest ground under it.
        const [x, , z] = spot ?? k.at, low: [number, number, number] = [Math.round(x - making.size[0] / 2), Math.max(k.at[1], (spot ? spot[1] : core.ground_at(x, z)) + 2), Math.round(z - making.size[2] / 2)]
        const thing = await alive.spawn({ ...making, low })
        if (gen !== setDownGen && thing.alive) { alive.vanish(thing); return null }
        // The realm's kept car is a garage model too where its file says so (kept/saloon.json): made again as one (#711).
        const model = /([a-z0-9-]+)\.json$/.exec(k.file)?.[1]
        if (model && Object.hasOwn(fleetModels, model)) carKinds.set(thing, { from: 'street', model, paint: -1, name: (thing.name || making.name || model).slice(0, 128) })
        return thing
      }))
      if (gen !== setDownGen) return out
      out.push(...spawned)
      if (i + 2 < list.length) await nextFrame()
    }
    return out
  }
  // Defer kept-car spawn (`setDown`) until after `seen.near` so `fine.ts` `thing()` never stalls boot or first control (#83).
  if (LOCAL?.street && lively && !far && !globalThis.VW_LANDING) {
    const streetCfg = LOCAL.street
    const nearMissWhoosh: Patch = { how: 'struck', hard: 0.1, rough: 1, shape: 'lump', pitch: 95, ring: 0.04, damp: 0.95, air: { from: 1800, to: 220, for: 0.28, gain: 0.9, q: 1.1 }, gain: 0.55 }
    // Load street life and sculpt robotaxis dynamically after the loader dissolve so street.ts (~170 KB) stays out of initial boot (#840).
    void afterDissolve.then(() => Promise.all([import('./street.ts'), import('./robotaxi.ts'), import('./street-mesh.ts')])).then(([{ street: streetOf }, { adoptRobotaxiModels, buildRobotaxiModel, ROBOTAXI_SERVICES }, sm]) => {
      streetMeshMod = sm
      sm.setStreetMesh(streetMeshFlag)
      // On phones (`facePool`), reuse the single shared lent `streetfaces.ts` Wasm worker instead of spawning a
      // second concurrent fine-core instance (`-100 MB` peak Wasm at first view, #255).
      const robotaxis: Promise<readonly RobotaxiModel[]> = facePool
        ? askSmoother({ buildRobotaxis: true }, 20_000).then((ans) => {
            const models = ans.robotaxis ?? ROBOTAXI_SERVICES.map(buildRobotaxiModel)
            adoptRobotaxiModels(models)
            return models
          }, () => ROBOTAXI_SERVICES.map(buildRobotaxiModel))
        : new Promise<readonly RobotaxiModel[]>((resolve) => {
            const w = shareCore(new Worker(new URL(`./robotaxi-maker.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' }))
            w.onmessage = (e: MessageEvent<RobotaxiModel[]>) => { w.terminate(); adoptRobotaxiModels(e.data); resolve(e.data) }
            w.onerror = () => { w.terminate(); resolve(ROBOTAXI_SERVICES.map(buildRobotaxiModel)) }
          })
      const junctionsFile = streetCfg.junctions
      const life = streetOf({
        life: new URL(streetCfg.life, location.href), cars: new URL(streetCfg.cars, location.href), land: core,
        noParking: garagesWanted ? (x, z) => isBeforeGarageDoor(x / M, z / M) : undefined,
        fine: (x, z) => !STREAM || holds(inner, x - 40, z - 40, x + 40, z + 40, 1), hour: () => hour ?? 11, rain: () => march.rain, lights: () => march.lights, clock: () => folkClock.now(), shocks, taken: takenOff, injured: (seed) => shotFolkSeeds.has(seed) || limp.has(seed), cuts, bodies: () => inTheWay(), settled: () => neighborhood?.settled() ?? EMPTY_PEOPLE, feet: () => me.feet?.at ?? null, pieces: falling, alive, vehicleRagdolls: localRagdolls, hud: over, input: controls,
        faces: (kinds, size, born) => { let by = lookFaces.get(kinds); if (!by) lookFaces.set(kinds, by = new Map()); by.set(size.join(), born) },
        facePool,
        heroRenderer: loadHeroRenderer,
        ...(query.get('streetModel') ? { onlyModel: query.get('streetModel')! } : {}),
        robotaxis,
        // Street life loads and keeps the squares ahead of a fast eye too (#651), and routes the cars the game steers on
        // the city's junction graph (#669, guide/macro-routing.md), which the build folds from the release's street graphs
        // (sf/build.mjs, `bay/junctions.bin`). Only a race asks for it (`macro.load`): free roam never fetches it.
        velocity: () => engineFrame.eyeVelocity,
        // Read and measured in junction-maker.ts, off this thread: the page only adopts the router's tables.
        junctions: junctionsFile ? (opts) => import('./junction-graph.ts').then(({ loadJunctionRouter }) => loadJunctionRouter(bayFile(junctionsFile), opts, () => new Worker(new URL('./junction-maker.ts', import.meta.url), { type: 'module' }))) : undefined,
        onNearMiss: (info) => {
          const intensity = Math.min(1, Math.max(0.35, (info.speedKmh - 55) / 110) * (1.2 - info.clearance * 0.25))
          ears?.voice.play(nearMissWhoosh, { at: info.at, force: intensity, size: 1.15, reach: 16, travels: false })
          window.dispatchEvent(new CustomEvent('voxelwright:nearmiss', { detail: info }))
          racing?.nearMiss()
        },
        onCrash: (info) => {
          debris.spark(info.at, Math.round(12 + info.force * 20), { speed: 80 + info.force * 65, lasts: 0.55 + info.force * 0.35, size: 0.18 + info.force * 0.06 })
          smoke.glint(info.at, 4 + info.force * 6)
          ears?.carCrash(info.at, info.force, info.speed)
          window.dispatchEvent(new CustomEvent('voxelwright:crash', { detail: info }))
          if (info.ridden && info.force >= 0.22) {
            if (info.emergency === 'police' && info.carId !== undefined) {
              policeFeat?.onVehicleHit(info.carId, true, 'crash', [info.at[0], info.at[1], info.at[2]])
            } else if (info.force >= 0.35) {
              const hitCop = streetLife?.snapshot(info.at[0], info.at[2], 70).find((c) => c.emergency === 'police')
              if (hitCop) policeFeat?.onVehicleHit(hitCop.id, true, 'crash', [info.at[0], info.at[1], info.at[2]])
              else policeFeat?.reportCrime('reckless_crash', [info.at[0], info.at[1], info.at[2]])
            }
          }
        },
        onHorn: (info) => {
          ears?.trafficHorn(info.at, info.annoyed)
        },
        onShout: (info) => {
          window.dispatchEvent(new CustomEvent('voxelwright:robotaxi-shout', { detail: info }))
        },
        onRobotaxiAudio: (info) => {
          ears?.robotaxiEvent(info.kind, info.at)
        },
        onWaymoNear: (info) => {
          ears?.waymoNear(info)
        },
      })
      streetLife = life
      life.enabled = !((landing && first && !first.engaged) || podiumActive)
      if (!stageWorkbench && query.get('people') !== '0') folk.from.push(observeNpcFolk((view) => life.folk(view, soloSimTime), true))
    }).catch((e: unknown) => { console.warn('street life init failed:', e) })
  }
  let neighborhoodReady: Promise<void> = Promise.resolve()
  if (BAY_ON && !far && query.get('neighborhood') !== '0' && !globalThis.VW_LANDING) {
    // (after the near picture, #412: places.json is not part of the first view's load, as bay.ts fetches it lazily)
    neighborhoodReady = (arrivalAsked ? nearPicture : afterNearPaint).then(() => import('./neighborhood.ts')).then(({ createNeighborhood }) => createNeighborhood({
      device, format: gpu.sceneFormat, pieces: falling, land: core,
      hour: () => hour ?? 11, rain: () => march.rain, clock: () => folkClock.now(), shocks,
      load: placesData,
      loadPayload: ensurePlacesPayload,
      keepClear: garagesWanted ? (x, z) => isBeforeGarageDoor(x, z) : undefined,
    })).then((n) => {
      neighborhood = n
      if ((landing && first && !first.engaged) || podiumActive) n.enabled = false
      if (!stageWorkbench && query.get('people') !== '0') folk.from.push(observeNpcFolk(n.folk, true))
    }).catch((e: unknown) => { console.warn(`no neighborhood places: ${e instanceof Error ? e.message : String(e)}`) })
  }
  // The realm's billboards and the banner its plane tows (#450, boards.ts): decoupled from `loading.done()` so the
  // loader clears as soon as `nearPicture` is ready and boards + their screens/letterlight shaders load cleanly right after.
  // `?boards=0` leaves them out, `?boards=edit` opens their editor (sf/boards.mjs) immediately.
  type Signboards = Awaited<ReturnType<typeof import('./boards.ts').boards>>
  let signboards: Signboards | null = null
  const boardsWanted = Boolean(LOCAL?.signs && !far && query.get('boards') !== '0')
  const boardsEdit = query.get('boards') === 'edit'
  const loadSignboards = (): Promise<Signboards | null> => {
    if (!boardsWanted) return Promise.resolve(null)
    return import('./boards.ts').then(({ boards }) => boards({
      file: LOCAL!.signs!, device, format: gpu.sceneFormat, passes: pluginDraws, pieces: falling,
      lay: (edit) => { telemetry?.noteUnreplayableEdit('lay'); put(); change(edit, false); mover.postMessage({ edit: edit.words, after: heard } satisfies Ask); grassNeedsRefresh = true },
      // Their letters are cells: the far model's wedge, which takes over from 100 m, leaves their box to them.
      kept: (box) => farModel.keep(box),
      lights: () => march.lights, letters: (data) => march.letters(data), neonLights: (data) => { march.neonLights = data },
      reach: () => farModel.reach * M, handover: (x, z) => (farModel.reach > 0 ? farModel.handover(x, z) : Infinity),
      cell: (x, y, z) => { const p = eyeFine([x, y, z]); for (const l of world.levels) { const size = SIDE << l.index; if (p.every((v, a) => v >= l.origin[a] * size && v < (l.origin[a] + l.grid[a]) * size)) return (1 << l.index) / FINE } return Infinity },
      done: () => world.done().length,
      edits: () => world.done(),
      kind: (x, y, z) => core.world_kind(x, y, z), feet: (x, z) => core.feet_at(x, z), ground: (x, z) => core.ground_at(x, z), top: (x, z) => core.top_at(x, z),
      pose, began, view, canvas, input: controls, hud: over, day: () => march.day, dull: () => Math.max(march.rain, march.cloud, 0.2 * march.fog), faced: () => farModel.depth, pick: () => march.pick(view()),
      aloft: () => { if (me.on) me.walk(false) }, edit: boardsEdit,
      does: (b) => { if (b.does !== 'explore' || !first || first.engaged) return false; enter(false); return true },
      home: firstEye, fov: () => fov, setFov: (v) => { fov = v },
      back: () => { if (way?.state !== 'in') return false; void way.back(); return true },
    })).then((b) => {
      signboards = b
      const plane = b?.plane
      if (first && plane) first.during(() => { plane.call(true); return () => plane.call(false) })
      if (seen.near > 0) for (const p of b?.planes ?? []) p.begin()
      return b
    }).catch((e: unknown) => { console.warn(`no billboards: ${e instanceof Error ? e.message : String(e)}`); return null })
  }
  // On `arrivalAsked`, defer Ina Coolbrith Park billboards past `afterDissolve` so their shader/screen loads never
  // compete with `map.bin` and the 3D arrival drop.
  const boardsPromise: Promise<Signboards | null> = boardsWanted
    ? (boardsEdit ? loadSignboards() : (arrivalAsked ? afterDissolve : afterNearPaint).then(loadSignboards))
    : Promise.resolve(null)
  Object.defineProperty((globalThis as unknown as { engine: object }).engine, 'boards', { get: () => signboards, configurable: true, enumerable: true })
  Object.assign((globalThis as unknown as { engine: object }).engine, { first })
  // `loading.done()` already fired immediately on `nearPicture` before Tier 2 loaded; notify an embedding host with
  // the full board/sign manifest once `boardsPromise` settles, and start board planes + kept-car spawn.
  if (LOCAL) void Promise.all([nearPicture, boardsPromise]).then(([, b]) => {
    for (const p of b?.planes ?? []) p.begin()
    tell('ready', { boards: b?.listed() ?? [], signs: signs.list().map((s) => ({ id: s.id, kind: s.kind, accepts: s.accepts })) })
    if (LOCAL?.kept?.length && !far && !globalThis.VW_LANDING) {
      const bootGen = setDownGen
      setTimeout(() => { if (setDownGen === bootGen && !resettingNow) void setDown(bootGen) }, 0)
    }
  })
  /**
   * What the signs' screens cost the GPU here (#450): the march and the far model alone, and with the pass that draws
   * the screens, turn about, the middle of `rounds` each, ms a frame at the canvas's full size and the device's own pace.
   */
  const signPasses = async (rounds = 5) => {
    const to = offscreen(gpu, [canvas.width, canvas.height], gpu.sceneFormat), v = view(), alone: number[] = [], both: number[] = []
    paused = true
    for (let i = 0; i < rounds; i++) {
      alone.push((await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, flags, 0); farModel.draw(encoder, target, v) }, 100)).ms)
      both.push((await pace(gpu, to, (encoder, target) => { march.draw(encoder, target, v, flags, 0); farModel.draw(encoder, target, v); pluginDraws.draw(encoder, target, v, 0) }, 100)).ms)
    }
    paused = false
    to.destroy()
    const middle = (xs: number[]) => [...xs].sort((x, y) => x - y)[xs.length >> 1]
    return { world: middle(alone), withSigns: middle(both), size: [canvas.width, canvas.height] }
  }
  Object.assign((globalThis as unknown as { engine: object }).engine, { signPasses })
  /**
   * The world as the realm has it again (#450): what was broken, burnt, flooded and thrown is forgotten, and so is
   * every living thing and loose body. The world is the tiles as they came plus the edits made since (world.ts, every
   * core): letting go of the edits is the whole of it, and nothing is sent anywhere. The eye goes back to where the
   * realm begins, on foot if it was, and the kept things are set down again.
   */
  /** What else is put back with the world (the eggs, eggs.ts). */
  const resetting = new Set<() => void>()
  const reset = (): Promise<void> => {
    if (far) { over.notice('A shared world is put back by its keeper, not by one page', 5000); return Promise.resolve() }
    if (resettingNow) {
      // A second reset during an active reset (including its setDown() tail) must never falsely resolve with the
      // earlier reset's promise while leaving post-teardown edits behind: abort any running setDown() and queue a
      // fresh reset pass (#255).
      resetAgain = true
      setDownGen++
      const next = () => {
        resetQueued = null
        resetAgain = false
        return reset()
      }
      return (resetQueued ??= resettingNow.then(next, next))
    }
    let finishTeardown!: () => void
    const teardownDone = new Promise<void>((r) => { finishTeardown = r })
    resetTeardown = teardownDone
    resettingNow = (async () => {
      resetInProgress = true
      const myResetGen = ++resetGen
      setDownGen++
      try {
        // Spread teardown and rebuild across frames so Night + Rain + GI resets stay under 33 ms per frame (#255).
        const afoot = resetWantAfoot ?? me.on
        resetWantAfoot = afoot
        entryCtrl?.cancelDive()
        for (const each of resetting) each()
        alive.forget()
        roadTracks.clear()
        carWheels.clear()
        if (me.on) me.walk(false)
        // Keep mover forget, moverAge bump, world swap, farModel forget, and core.world_forget in one atomic turn
        // so no strike/make/set/answer can land between them and desync mover vs world/core (#255).
        mover.postMessage({ forget: true } satisfies Ask)
        moverAge++
        // What the spells and weapons held of the world before (#226, #166) is let go with it.
        cleave?.clear(); rewind?.end(); rewind?.forget(); rubble?.clear(); combat?.clear(); magic?.clear(); smoke.clear(); debris.clear(); grass?.clear(); grassNeedsRefresh = true; lastBlast = null; combat?.select(null); ragdolls.clear(); limp.clear(); folkSeen.clear(); wheelsOff.clear(); hangOwed = 0; moverHanging = 0; asleepUnsupported = null
        for (const done of ragdollMade.splice(0)) done(0)
        pickTool(tool)
        // Push solid input block after pickTool() so movement/tools are blocked during frames 0-3 while Backspace still queues.
        releaseResetInput ??= controls.push({ name: 'resetting', solid: true, key: (code) => { if (code === 'Backspace') { void reset(); return true } return true } })
        for (const piece of moving.values()) piece.destroy()
        for (const l of lying) l.piece.destroy()
        moving.clear(); lying = []; clearPutting(); asked.length = 0; shocks.length = 0; cuts.length = 0; placedLamps.length = 0; shotFolkSeeds.clear(); lastPoliceRadioClock = -100
        heard = 0; waiting = 0; bodies = 0; burning = 0; running = false; ticking = false; tickSentAt = 0; owed = 0; flames = new Float32Array(0)
        for (const e of world.swap([])) spoiled.push({ box: e.box })
        farModel.forget()
        core.world_forget()
        await nextFrame()
        streetLife?.reset()
        await nextFrame()
        neighborhood?.reset()
        await nextFrame()
        jumpEye(began)
        resetTaa()
        resetWarmFrames = 4
        resetInProgress = false
        releaseResetInput?.(); releaseResetInput = null
        finishTeardown()
        if (resetTeardown === teardownDone) resetTeardown = null
        if (resetAgain) return
        await nextFrame()
        if (resetAgain) return
        if (afoot) me.walk(true)
        resetWantAfoot = null
        await nextFrame()
        if (resetAgain) return
        signboards?.relay()
        await nextFrame()
        if (resetAgain) return
        const sdGen = ++setDownGen
        await setDown(sdGen)
        if (resetAgain || resetGen !== myResetGen) return
        over.notice('The world is as it was', 3000)
      } finally {
        resetInProgress = false
        releaseResetInput?.(); releaseResetInput = null
        finishTeardown()
        if (resetTeardown === teardownDone) resetTeardown = null
        if (!resetAgain) resetWantAfoot = null
        resettingNow = null
      }
    })()
    return resettingNow
  }
  /**
   * The mover was lost and another hired (#450, `loseMover`): it knows nothing, so it is told every edit the world
   * has, and what was moving (loose pieces, living things, someone's body) is let go and set down again, as reset
   * does, but nothing broken is mended.
   */
  let moversLost = 0
  moverLost = () => {
    moversLost++
    moverAge++
    setDownGen++
    const afoot = me.on
    alive.forget()
    roadTracks.clear()
    carWheels.clear()
    if (afoot) me.walk(false)
    // The cables and the stunt run held bodies of the lost mover (#412): let go, as reset does. The new mover holds no
    // joints, so there is none to remove from it.
    combat?.clear(); stuntHud.reset()
    ragdolls.clear(); limp.clear(); wheelsOff.clear(); hangOwed = 0; moverHanging = 0; asleepUnsupported = null
    for (const done of ragdollMade.splice(0)) done(0)
    for (const done of cleftWaiters.splice(0)) done()
    for (const piece of moving.values()) piece.destroy()
    for (const l of lying) l.piece.destroy()
    moving.clear(); lying = []; clearPutting(); asked.length = 0
    heard = 0; waiting = 0; bodies = 0; burning = 0; running = false; ticking = false; tickSentAt = 0; owed = 0; flames = new Float32Array(0)
    if (STREAM) mover.postMessage({ bay: [Math.round(ahead ? ahead[0] : pose.x * M), Math.round(ahead ? ahead[2] : pose.z * M)] } as never)
    const done = world.done().filter((e) => !(e.words.length === 2 && e.words[0] === 2 && e.words[1] === 0))
    if (done.length) mover.postMessage({ edit: stream(done), after: -1 } satisfies Ask)
    if (!resetInProgress) {
      if (afoot) me.walk(true)
      void setDown(setDownGen)
    }
    over.notice('Something went wrong with what moves: it was set down again', 4000)
  }
  // Defined, not assigned: Object.assign would copy what a getter says once, and drop a setter.
  Object.defineProperties((globalThis as unknown as { engine: object }).engine, Object.getOwnPropertyDescriptors({
    /** For the checks (#450): ends a worker without a word, as a tab out of memory would, to see the page carry on. */
    kill: (which: 'mover' | 'maker') => end(which === 'mover' ? moverWorker : (world as unknown as { workers: { worker: Worker }[] }).workers[0]?.worker),
    get mended() { return { movers: moversLost, makers: world.stats.crashed, shadows: shadowLossesTotal, smoothers: smootherLosses, staleAnswers: stale.answers } },
    set patience(ms: number) { moverPatience = ms; world.patience = ms },
  }))
  // Putting the world back loses every Make and every break (#385): a player is asked first, by the key and by
  // Settings' Reset world alike, and keeping the world is the first and plain answer. (A check or Studio calls `reset`
  // itself.) One question at a time.
  let askingReset = false
  const askReset = async () => {
    if (askingReset || resettingNow) return
    askingReset = true
    try { if (await over.choose('Put the world back as it was? Everything made or broken here goes.', ['Keep playing', 'Reset the world']) === 1) await reset() } finally { askingReset = false }
  }
  if (LOCAL) {
    const localCfg = LOCAL
    own.keys.set('Backspace', () => void askReset())
    // Sync mobile status bar & desktop PWA titlebar theme-color to the live sky zenith, and hold Screen Wake Lock in play.
    watchers.add(() => pwa.theme.update({ day: march.day, cloud: march.cloud, fog: march.fog, rain: march.rain, ownSky: march.air.sky?.zenith ?? null }))
    if (first) first.during(() => { pwa.wakeLock.release(); return () => pwa.wakeLock.engage() })
    if (!first || first.engaged) pwa.wakeLock.engage()
    Object.defineProperties((globalThis as unknown as { engine: object }).engine, Object.getOwnPropertyDescriptors({
      pwa,
      graphics: engineGraphics,
      get realmControls() { return realmUiRef },
      get playHud() { return playedHud },
      get windowEffect() { return windowEffect },
      set windowEffect(m: WindowEffect) { setWindowEffect(m) },
    }))
    Object.defineProperty((globalThis as unknown as { engine: object }).engine, 'engineSound', {
      configurable: true,
      enumerable: true,
      get: () => ({ setting: engineSound, playing: soundVoice?.ai ? (soundVoice.ai.simEngines ? 'sim' : 'shared') : null, simEngine: soundVoice?.ai?.simEngine ?? null }),
      set: (m: EngineSound) => { setEngineSound(m) },
    })
    // The landing's easter eggs (#450, eggs.ts): on the city's windows, its sky and the banner its plane tows
    // (signs.ts, boards.ts). Fetched once the park is shown, so that nothing of them is in the bytes before it.
    let hushed: AudioContext | null = null, said: { open(): void } | null = null
    // The eggs' line in the first view, where no key means what it means in the realm: Enter or the slash opens it and
    // does nothing else. Not from a key, a link or a field in focus (Enter on the board's button is the button's: it
    // asks for the way in), nor a key held until it repeats. What is typed is the line's, and its Enter shuts it.
    if (first && !first.engaged) addEventListener('keydown', (e) => {
      if (first.engaged || mapSys?.open || !said || e.repeat || e.metaKey || e.ctrlKey || e.altKey || !['Enter', 'NumpadEnter', 'Slash'].includes(e.code)) return
      if (e.target instanceof Element && e.target.closest('button, a, input, textarea, select, [contenteditable]')) return
      e.preventDefault()
      way?.disarm()
      said.open()
    })
    if (!boardsWanted && !arrivalAsked) noWayIn()
    // Launch the entry/arrival controller immediately once Tier 2 is ready — never gated behind `boardsPromise`
    // (billboards are unused by `entry.ts`) or `realm-ui.ts`, so `voxels.world` drops straight onto the 3D map.
    if (first && !first.engaged && !globalThis.VW_LANDING && (arrivalAsked || boardsWanted)) {
      void Promise.all([import('./entry.ts'), lists(), ensureMapSystem(), neighborhoodReady]).then(([{ createEntry }, within, readyMap]) => {
        let sharedWarmed = false
        entryCtrl = createEntry({
          first, input: controls, canvas, pose, view, me,
          get ui() { return realmUiRef },
          home: firstEye, alight: () => { if (alive.riding) alive.mount(null) }, jumped,
          fov: () => fov, setFov: (v) => { fov = v },
          feet: (x, z) => core.feet_at(x, z),
          // Round the destination: this page's own core and the mover hold it, and the finest tiles the makers of sectors
          // will want there are fetched ahead of them (as far out as the boxes of cells up to 80 cm reach: bay.ts `need`).
          near: (x, z) => { mover.postMessage({ bay: [x, z] } as never); shadow?.postMessage({ bay: [x, z] } as never); return Promise.all([nearMain(inner, x, z), warm(x, z, (grid[0] * SIDE * 8) / 2 + 96)]).then(([had]) => had) },
          focus: (at) => { ahead = at }, whole: () => world.stats.wanted === 0 && world.stats.stale === 0 && farModel.whole,
          shot: (by) => { shot = by }, watch: (each) => { watchers.add(each); return () => void watchers.delete(each) },
          hush: () => { deaf = true },
          map: readyMap,
          ensureMap,
          leaveFar: () => farModel.left(),
          prewarmShared: () => {
            if (sharedWarmed) return
            sharedWarmed = true
            farModel.left()
            if (BAY_ON && !marksAsked) markRoads(4)
            streetLife?.prewarm()
            carSummon.prewarm()
          },
          prewarmSpot: (xM, zM) => {
            streetLife?.warmAt(Math.round(xM * M), Math.round(zM * M))
          },
          ground: { within, feet: (x, z) => core.feet_at(Math.round(x), Math.round(z)), kind: (x, y, z) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)) },
          terrainAt: (x, z) => core.ground_at(Math.round(x), Math.round(z)),
          hold: (x, z) => { mover.postMessage({ bay: [x, z] } as never); shadow?.postMessage({ bay: [x, z] } as never); return STREAM ? underfoot(inner, x, z) : Promise.resolve(true) },
          day: () => march.day,
        })
        way = entryCtrl.explore
        Object.assign((globalThis as unknown as { engine: object }).engine, { explore: way, entry: entryCtrl })
        if (meant) void way.go()
        else if (askedAct) { askedAct = false; way.act() }
        else if (arrivalAsked) { loading.progress(0.92); arriveHome(entryCtrl, within) }
      }).catch((e) => { console.error('entry init failed:', e); finishLoading(); unveil?.(); noWayIn() })
    }
    // Load realm-ui.ts, play-hud.ts (and the Voxelmorphism kit CSS/JS they adopt) right after `nearPicture` so the
    // loader reveals the city immediately without pulling ~155 KB JS + 157 KB kit ahead of the first picture.
    const windowEffectSetting = { modes: WINDOW_EFFECTS, get: () => windowEffect, set: (m: WindowEffect) => setWindowEffect(m) }
    const engineSoundSetting = { modes: ENGINE_SOUNDS, get: () => engineSound, set: (m: EngineSound) => setEngineSound(m) }
    void afterNearPaint.then(() => Promise.all([
      import('./realm-ui.ts'),
      import('./play-hud.ts'),
    ])).then(([{ realmControls }, { playHud }]) => {
      const realmUi = realmControls({ march, controls, hour: () => hour, setHour, east: () => pose.x * M, tools: tools.map((t) => t.name), tool: () => tool, pickTool, reset: askReset, watch: (each) => void watchers.add(each), graphics, windowEffect: windowEffectSetting, engineSound: engineSoundSetting, report: () => void ensureTelemetry().then(() => feedback?.open()), driveControls: () => alive.touch.open(), install: pwa.install, onSettings: (open) => {
  telemetry?.event(open ? 'settings_opened' : 'settings_closed')
  if (!open && settingsApplying && !settingsNoticeClear) {
    settingsNoticeClear = over.notice('Applying graphics settings, please wait…', 15_000)
  } else if (open && settingsNoticeClear) {
    settingsNoticeClear()
    settingsNoticeClear = undefined
  }
}, onShooterPrefs: (p) => { combatHitmarkers = p.combatHitmarkers; playedHud?.setHitmarkers(p.combatHitmarkers) }, onExperimentalTools: (enabled) => { experimentalTools = enabled; playedHud?.setExperimental(enabled); if (!enabled) { if (staff.held) staff.held = false; if (EXPERIMENTAL_NAMES.has(tools[tool]?.name ?? '')) pickTool(0) } }, say: () => (globalThis as unknown as { engine: { eggs?: { open(): void } } }).engine.eggs?.open(),
        ...(!globalThis.VW_LANDING ? {
          onLookTheme: (theme: LookThemeId) => {
            if (pillars) pillars.realmLookOptions.onLookTheme?.(theme)
            else {
              march.setLookTheme(theme, true)
              void startPillars()
            }
          },
          get dof() { return pillars?.realmLookOptions.dof ?? false },
          get frameInterp() { return pillars?.realmLookOptions.frameInterp ?? march.frameInterp },
          onDof: (on: boolean) => {
            if (pillars) pillars.realmLookOptions.onDof?.(on)
            else void startPillars().then((p) => p?.realmLookOptions.onDof?.(on))
          },
          onFrameInterp: (on: boolean) => {
            if (pillars) pillars.realmLookOptions.onFrameInterp?.(on)
            else {
              march.setFrameInterp(on)
              void startPillars()
            }
          },
          photo: () => { void startPillars().then((p) => p?.realmLookOptions.photo?.()) },
          snapshot: () => { void startPillars().then((p) => p?.realmLookOptions.snapshot?.()) },
        } : {}),
        // Light, Dark or San Francisco now (#524): only where the realm is lit as San Francisco is (its own light is the photograph's).
        modes: localCfg.air?.sun ? { setSky, claim: () => (globalThis as unknown as { engine: { eggs?: { letSkyGo(): void } } }).engine.eggs?.letSkyGo(), weather: new URL('/weather', location.href).href, pinned: query.has('hour') || query.has('rain') || localCfg.look?.hour !== undefined || localCfg.look?.rain !== undefined } : undefined, ...(makesHere ? { ai: () => void connecting().then((c) => c.open()) } : {}), ...(query.get('sound') !== '0' ? { radio: () => openRadioPicker() } : {}),
        // The servers (#526, lobbies.ts): where the realm's rule allows lobbies and a master is known, out of any lobby; fetched when first pressed.
        saved: { forget: () => savedGame.forget(), playIntro: () => savedGame.playIntro() },
        ...(MASTER && !joined ? { servers: () => { if (agreed('list')) void import('./lobbies.ts').then((l) => l.open({ master: MASTER!, hud: over, input: controls, door: null })) } } : {}) })
      realmUiRef = realmUi
      first?.during(() => { realmUi.fold(true); return () => { if (!joined) realmUi.rest() } })
      if (joined || directLL || deliveryAsked || introAsked || entryCtrl?.state === 'going' || entryCtrl?.state === 'in') realmUi.fold(true)
      entryCtrl?.syncUi()
      const played = playHud({ ui: realmUi, me, input: controls, project, fine: 1, tools: tools.map((t) => t.name), tool: () => tool, pickTool, watch: (each) => void watchers.add(each), engaged: () => first?.engaged ?? true, wand: staff, vehicle: () => alive.riding ? (alive.inside ? [] : alive.corners(alive.riding) ?? []) : null, experimental: experimentalTools })
      playedHud = played
      played.setHitmarkers(combatHitmarkers)
      // The kept sky, once the park is shown: the loader clears onto the day it was pictured in, and the clock goes on from there.
      realmUi.modes?.start()
      if (!arrivalAsked) {
        void boardsPromise.then((sb) => {
          const leads = sb?.records.find((b) => b.does === 'explore')
          if (!leads) noWayIn()
        })
      }
      void import('./eggs.ts').then(({ eggs }) => {
        if (lost) return
        let savedScale: { scale: number; pinned: boolean } | null = null
        Object.assign((globalThis as unknown as { engine: object }).engine, { signs, eggs: said = eggs({
          device, march, controls, makes: makesHere, sky: realmUi.sky, ui: realmUi.root, hour: () => hour, setHour, ownLight, view, pose, signs,
          // (In the first view its plane is kept in the picture whatever an egg says: what starts and ends them is tapped there, eggs-first.ts.)
          callPlane: (on) => { const plane = signboards?.plane; if (plane) { plane.call(on || !!(first && !first.engaged)); plane.loud = on } }, planeSeen: () => { const plane = signboards?.plane; return plane ? plane.readable && (!plane.loud || plane.come >= 1) : true },
          mood: (m) => { if (m) mood.of = { grade: m.grade ? [m.grade[0], m.grade[1]] : null, tint: m.tint ? [m.tint[0], m.tint[1], m.tint[2]] : [1, 1, 1] }; mood.on = !!m },
          notice: (text, ms) => over.notice(text, ms), aspect: () => laid.w / Math.max(1, laid.h),
          watch: (each) => void watchers.add(each), onReset: (each) => void resetting.add(each), base: location.href,
          canvas, plane: () => signboards?.plane ?? null, planes: () => signboards?.planes ?? [], onPlaneClick: (fn) => { if (signboards) signboards.onPlaneClick = fn }, calm: () => way?.disarm(), darkBoards: (on) => { if (signboards) signboards.dark = on }, still: firstStill,
          pieces: falling, smoke, debris, hud: over, fov: () => fov, setFov: (v) => { fov = v },
          overrideScale: (next) => {
            if (next !== null) {
              if (!savedScale) savedScale = { scale, pinned: pacing.governor.pinned }
              scale = next
              pacing.governor.pin(next)
            } else if (savedScale) {
              scale = savedScale.scale
              if (savedScale.pinned) pacing.governor.pin(scale); else { pacing.governor.unpin(); scale = pacing.governor.scale }
              savedScale = null
            }
          },
          feet: () => me.feet?.at ?? null, ground: (x, z) => core.feet_at(Math.round(x), Math.round(z)), far: farModel, windowEffect: () => windowEffect, setPortal,
          // The city's sound steps aside for an egg's: taken off the speakers, and put back.
          hush: (on) => {
            const voice = ears?.voice
            if (!voice) return
            if (on && !hushed) { try { voice.out.disconnect(voice.context.destination); hushed = voice.context } catch { /* not connected */ } }
            else if (!on && hushed) { voice.out.connect(hushed.destination); hushed = null }
          },
        }) })
      }).catch((e: unknown) => { console.warn('eggs init failed:', e) })
      }).catch((e: unknown) => { console.warn('realm UI init failed:', e); if (!arrivalAsked) noWayIn() })
  }
  // Small Magic (#226) and the live tools (#166), for the checks and the Studio: each null until it is made.
  const shooterApi = {
    get active() { return lastShooterTelemetry.active },
    get hudMode() {
      return activeHudMode({
        interior: !!interiorSys?.active,
        garage: document.documentElement.classList.contains('garage-work'),
        racing: document.documentElement.classList.contains('racing'),
        driving: !!alive.riding,
        flying: !me.on && !alive.riding,
        building: !!staff?.held,
        shooter: lastShooterTelemetry.active,
        multiplayer: Boolean(document.getElementById('lobby-tag')),
      }).id
    },
    get telemetry() { return lastShooterTelemetry },
    get zoomStage() { return lastShooterTelemetry.zoomStage },
    setZoomStage(stage: ZoomStage) { manualZoomStage = stage === 2 ? 2 : stage === 1 ? 1 : 0 },
    get ads() { return Boolean(lastShooterTelemetry.ads || lastShooterTelemetry.zoomStage > 0) },
    setAds(on: boolean) { adsZoom = Boolean(on) },
    get viewkickRad() { return [recoilKickRad[0], recoilKickRad[1]] as const },
    get hitmarkers() { return combatHitmarkers },
    setHitmarkers(on: boolean) {
      combatHitmarkers = Boolean(on)
      saveShooterPrefs({ combatHitmarkers })
      realmUiRef?.syncShooterPrefs?.({ combatHitmarkers })
      playedHud?.setHitmarkers(combatHitmarkers)
    },
    flashHitmarker(headshot = false) { triggerHitmarker(headshot) },
  }
  Object.defineProperties((globalThis as unknown as { engine: object }).engine, Object.getOwnPropertyDescriptors({ get cleave() { return cleave }, get rewind() { return rewind }, get grass() { return grass }, get avbd() { return rubble }, get billows() { return smoke.billows }, get combat() { return combat }, shooter: shooterApi, ragdolls, get limp() { return limp.size }, spells: spellsReady, get spellRate() { return spellRate }, catenaryWires: { get enabled() { return catenaryEnabled }, set enabled(v: boolean) { catenaryEnabled = !!v && BAY_ON && CATENARY_WIRES_ON; if (catenaryEnabled && !catenaryWires) ensureCatenaryWires() }, get shadowsEnabled() { return catenaryShadowsEnabled }, set shadowsEnabled(v: boolean) { catenaryShadowsEnabled = !!v }, get active() { return lastCatenaryActive }, get shadowActive() { return lastCatenaryShadowActive }, get count() { return catenaryWires?.count ?? 0 }, stats: () => catenaryWires?.stats() ?? null } }))
  Object.defineProperties((globalThis as unknown as { engine: object }).engine, Object.getOwnPropertyDescriptors({ tiles: { tally, memory, water: seaAsked, where, device: DEVICE, hold: HOLD }, /** Dynamic local lights stats (vehicles, SF street lamps, systemic emissives; active preset budget). */ get localLights() { return march.localLights.stats }, /** The sun's maps' share of a frame (#73): what a tile was last measured to take on the GPU (`tileMs`), the share of a moving frame (`share`, ms), whether the eye moved in the last frame, and how many tiles it had room for and drew. */ sunRoom, /** Whether a thing the last step moved is drawn on to the time of the frame (#73, `drawAhead`; `?ahead=0` turns it off). */ get ahead() { return aheadOn }, set ahead(on: boolean) { aheadOn = on }, reset, local: LOCAL, rules: RULES, setDown, /** Where a place in the world (cells) is drawn on the screen (CSS pixels), by the lens drawn with, or null behind the eye. */ project, get street() { return streetLife }, /** Sleeping street cars of a mesh model draw their hero mesh (#584, `?streetMesh=1`). */ get streetMesh() { return streetMeshOn() }, set streetMesh(on: boolean) { setStreetMesh(on) }, /** How many sleeping street cars drew their mesh this frame. */ get streetMeshCount() { return streetMeshCars.length }, /** The hero renderer's GPU assets, one per mesh hash (`heroCacheStats`): refs and bytes. */ get heroCache() { return heroRenderer && heroMeshMod ? heroMeshMod.heroCacheStats(device) : [] }, /** What drew each of `uvs` on the next frame (shader-probe.ts): 'hero-solid' is a hero mesh, 'piece-solid' a voxel look. */ probePixels, get neighborhood() { return neighborhood }, seen, get fov() { return fov }, set fov(v: number) { fov = v }, /** Whether the first view left alone is drawn 30 times a second (`?rest=0` turns it off), and whether it is now. */ get rests() { return rests }, set rests(on: boolean) { rests = on }, get idling() { return resting }, watch: (each: (gap: number) => void) => { watchers.add(each); return () => watchers.delete(each) } }))
  // Realms (#264), on a line of their own.
  Object.assign((globalThis as unknown as { engine: object }).engine, { realms: realm, pieces: () => moving.size, look: () => ({ hour, rain: march.rain, ...realmLook }) })
  const carSummon = createCarSummon({
    land: core, alive, hud: over,
    origin: () => { const f = me.feet; return f ? { x: f.at[0], z: f.at[2], yaw: f.yaw } : { x: pose.x * M, z: pose.z * M, yaw: pose.yaw } },
    street: () => streetLife,
    ways: BAY_ON ? (at, r) => streets(at, r) : undefined,
    loadFleetCar: async (id, paint, matte) => {
      // A mesh car (#584) comes from the release's cars folder, beside its mesh files; the page's copy is its voxel look.
      const releaseCars = meshFleet.includes(id) && LOCAL?.street?.cars ? new URL(LOCAL.street.cars, location.href) : null
      const url = releaseCars ? new URL(`${id}.json`, releaseCars) : new URL(`../page/valet/${id}.json`, import.meta.url)
      const response = await fetch(url)
      if (!response.ok) throw new Error(`Could not load Valet vehicle ${id} (${response.status})`)
      return decodeKept(url.href, await response.json() as Kept, paint, matte)
    },
    bakeCar: async (model, paint) => {
      const sculpt = model === 'kart' ? { kartPaint: paint } : { sculptCoupe: { ...GT_COUPE, paint } }
      const ans = await askSmoother({ ...sculpt, coarserBy: 4, reach: 5 })
      return {
        cells: ans.cells!, size: ans.size!,
        coarseKinds: ans.coarseKinds!, coarseSize: ans.coarseSize!,
        faces: ans.faces, smooth: ans.smooth, filled: ans.filled,
      }
    },
    onPrewarm: (data, prebaked) => {
      const f0 = data.fine?.[0]
      if (prebaked?.faces && f0 && f0.cells instanceof Uint16Array) {
        const born: Born = {
          id: 0, cells: prebaked.filled ?? 0, low: [0, 0, 0],
          size: [f0.size[0], f0.size[1], f0.size[2]],
          com: [f0.size[0] / 2, f0.size[1] / 2, f0.size[2] / 2],
          faces: prebaked.faces,
          ...(prebaked.smooth ? { smooth: prebaked.smooth } : {}),
        }
        let by = lookFaces.get(f0.cells); if (!by) lookFaces.set(f0.cells, by = new Map())
        by.set(f0.size.join(), born)
        return
      }
      (data.fine ?? []).forEach((f, i) => {
        if (!(f.cells instanceof Uint16Array)) return
        void prebakeLook(f.cells, f.size, !(i > 0 && f.per > 4)).catch(() => {})
      })
    },
  })
  const garageChoice = { ...defaultCar }
  const summonCarNow = () => { telemetry?.event('summon'); return carSummon.summon(garageChoice) }
  /**
   * What a car is, for the save (#711): the garage's car in its choice, a car made again from the save as it was, a
   * street car (or the realm's kept car) by its model and paint, else a name only.
   */
  const carKindOf = (r: Thing): CarKind => carKinds.get(r)
    ?? (r === carSummon.car ? { from: 'summon', model: garageChoice.model, color: garageChoice.color } : null)
    ?? (() => { const c = streetLife?.carOf(r); return c ? { from: 'street' as const, ...c } : null })()
    ?? { from: 'other', name: (r.name || 'car').slice(0, 128) }
  // What the game remembers of where the player was (#709, remember.ts): the place on foot, the last car and where it
  // was left, the visits. Not in a shared world, a scenario, or the first view (the intro, #712, and the arrival, #711, hold it too).
  const remembering = remember({
    save,
    pinned: () => ({ realm: LOCAL?.id ?? null, release: released?.release ?? null }),
    feet: () => { const f = me.on && !alive.riding ? me.feet : null; return f ? { x: f.at[0], y: f.at[1], z: f.at[2], yaw: f.yaw } : null },
    riding: () => { const r = alive.riding; return r ? { thing: r, car: carKindOf(r) } : null },
    where: (t) => { const w = t.alive ? alive.where(t) : null; return w ? { x: w.at[0], y: w.at[1], z: w.at[2], yaw: Math.atan2(w.front[0], -w.front[2]) } : null },
  })
  if (far) remembering.hold('shared', true)
  if (scenarioAsked) remembering.hold('scenario', true)
  if (globalThis.VW_LANDING) remembering.hold('landing', true)
  else remembering.visit()
  watchers.add(() => { remembering.hold('first', !!first && !first.engaged); remembering.tick() })
  /**
   * The arrival (#711, homecoming.ts): from the save, to entry.ts's camera. Nothing is remembered while it plays; the
   * last car is made again beside where the player lands, and kept as what it was.
   */
  /** How to make a car of this kind again (summon.ts `Remade`), in a garage's respray (#711), or null for one that cannot be. */
  const remadeOf = (kind: CarKind, paint: Respray | null): import('./summon.ts').Remade | null => {
    const respray = paint ? { respray: coatOf(paint) } : {}
    if (kind.from === 'summon') return Object.hasOwn(carModels, kind.model) && Object.hasOwn(carColors, kind.color) ? { model: kind.model as keyof typeof carModels, color: kind.color as keyof typeof carColors, ...respray } : null
    if (kind.from === 'street') return Object.hasOwn(fleetModels, kind.model) ? { model: kind.model as keyof typeof fleetModels, coat: kind.coat, ...respray } : null
    return null
  }
  const arriveHome = (ctrl: import('./entry.ts').EntryController, within: (x: number, z: number) => boolean) => {
    const ground = { within, feet: (x: number, z: number) => core.feet_at(Math.round(x), Math.round(z)), kind: (x: number, y: number, z: number) => core.world_kind(Math.floor(x), Math.floor(y), Math.floor(z)) }
    const home = homecoming({
      place: save.get('place'), car: save.get('car'), realm: LOCAL?.id ?? null, inside: within,
      footing: (x, z) => footing(ground, x, z),
      spots: (xM, zM, r) => neighborhood?.spots(xM, zM, r) ?? [],
      claim: (at) => neighborhood?.claim(at),
      hold: (at) => neighborhood?.hold(at),
      settled: () => neighborhood?.built ?? true,
      restore: async ({ kind, left }, by) => {
        const ask = remadeOf(kind, kind.respray ?? null)
        if (!ask) return null
        const thing = await carSummon.restore(ask, by, left)
        if (thing) carKinds.set(thing, kind)
        if (thing && 'color' in ask) Object.assign(garageChoice, { model: ask.model, color: ask.color })
        return thing
      },
      sit: (on) => { me.limbs = on ? { ...me.limbs, move: { n: 7110, name: 'sit' } } : { ...me.limbs, move: undefined } },
      phone: (on) => { me.phoneReading = on },
      moving: () => !me.on || !!alive.riding || (me.feet?.speed ?? 0) > 3,
      watch: (each) => { watchers.add(each); return () => void watchers.delete(each) },
      drop: () => { const v = view(); ears?.voice.play(DROP_SOUND, { at: v.eye, force: 0.6, size: 1, reach: 40, travels: false }) },
      shown: () => { finishLoading(); unveil?.() },
      pointOut: () => {
        const car = carSummon.car, k = car ? carKindOf(car) : null
        // (In the colour it wears: a garage's respray, by its swatch's name, over the colour it was made in, #752.)
        const sprayed = k && k.from !== 'other' ? paintName(k.respray) : null
        const name = k?.from === 'summon' ? `${(sprayed ?? k.color).toLowerCase()} ${(carModels[k.model as keyof typeof carModels] ?? 'car').toLowerCase()}` : k?.from === 'street' ? (sprayed ? `${sprayed.toLowerCase()} ${k.name}` : k.name) : 'car'
        over.notice(`Your ${name} is parked nearby`, 5000)
      },
    })
    Object.assign((globalThis as unknown as { engine: object }).engine, { homecoming: home.arrived, carSummon })
    remembering.hold('arrival', true)
    void ctrl.arrive(home.arrival).finally(() => remembering.hold('arrival', false))
  }
  // The settings' Saved game row: forgetting also holds what is remembered for the rest of this page.
  // "Play the intro" (#707): marks it unseen and plays it now. Until the chase (#712) lands, the intro is its last part,
  // the K3's delivery to the garage (`?delivery=1`).
  const savedGame = { forget: () => { forgetPlace(save); remembering.hold('reset', true) }, playIntro: () => { replayIntro(save); location.assign(introAddress(location.href)) } }
  Object.assign((globalThis as unknown as { engine: object }).engine, { save, remembering, savedGame })
  watchers.add(() => carSummon.sync())
  own.keys.set('KeyG', () => { if (!alive.riding && !(first && !first.engaged) && !far) void summonCarNow() })
  // Mobile touch trigger for Summon Car (G): sleek 44x44 slim voxel key beside ✦ Make at bottom-left (play-hud.ts).
  const summonPanel = over.panel('summon')
  const summonBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button' })
  summonBtn.dataset.vxIcon = 'car'
  summonBtn.setAttribute('data-vx-icon-only', '')
  summonBtn.setAttribute('aria-label', 'Summon car')
  summonBtn.title = 'Summon car (G)'
  summonBtn.addEventListener('click', () => { if (!alive.riding && !(first && !first.engaged) && !far) void summonCarNow() })
  summonPanel.append(summonBtn)
  // On-foot & desktop HUD trigger for Radio (slim voxel key beside Phone & Settings; touch driving uses `.drive-util`).
  if (soundEnabled) {
    const radioPanel = over.panel('radio-trigger')
    const radioTrig = Object.assign(document.createElement('button'), { type: 'button', className: 'vx-button rt-trig' })
    radioTrig.setAttribute('aria-haspopup', 'dialog')
    radioTrig.setAttribute('aria-label', 'Open Radio (N)')
    radioTrig.title = 'Radio (N to tune, Shift+N for playlists)'
    radioTrig.innerHTML = '<svg class="rt-trig-ic" viewBox="0 0 20 20" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="7" width="14" height="9" rx="1.5"/><path d="M6 7l7-3.5"/><circle cx="7.5" cy="11.5" r="2"/><path d="M12 10h2.5M12 13h2.5"/></svg><span class="rt-trig-lbl">Radio</span><span class="rt-trig-kbd">N</span><span class="rt-trig-dot" hidden></span>'
    const radioLabel = radioTrig.querySelector<HTMLElement>('.rt-trig-lbl')!
    if (podiumHost) radioTrig.querySelector('.rt-trig-kbd')?.remove()
    const radioDot = radioTrig.querySelector<HTMLElement>('.rt-trig-dot')!
    radioTrig.addEventListener('pointerdown', (e) => e.stopPropagation())
    radioTrig.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openRadioPicker() })
    radioPanel.append(radioTrig)
    if (podiumHost) { radioPanel.classList.add('podium-radio'); document.body.append(radioPanel) }
    syncRadioTriggers = (st) => {
      radioTrig.style.setProperty('--radio-accent', st.station.accent)
      radioTrig.classList.toggle('playing', st.playing)
      radioDot.hidden = !st.playing
      if (podiumHost) radioLabel.textContent = st.playing ? st.station.name : 'Radio'
      radioTrig.title = podiumHost ? 'Choose a radio station' : st.playing ? `Radio · ${st.station.name} (N to tune, Shift+N for playlists)` : 'Radio (N to tune, Shift+N for playlists)'
      radioTrig.setAttribute('aria-label', st.playing ? `Radio: ${st.station.name}` : podiumHost ? 'Open radio' : 'Open Radio (N)')
    }
    if (ears) syncRadioTriggers(ears.radio.state)
  }
  // Client-side RDR2/GTA 6 social interaction, Smartphone OS, Modular Store Interiors, DoorSmash & Garages.
  // Loaded lazily on first interaction / after dissolve in static SF realms; eagerly in synthetic city / explicit delivery/intro.
  let wasAfootBeforeInterior = false
  /** Cells put in the world for a room (the walk-ins, the garages' bays): kept in this page's edits, told to the solver; which edit it is, and whether it still is. */
  const layCells = (edit: Edit) => { telemetry?.noteUnreplayableEdit('lay'); put(); change(edit, false); mover.postMessage({ edit: edit.words, after: heard } satisfies Ask); grassNeedsRefresh = true; return world.done().length - 1 }
  const laidStill = (index: number) => (world.done()[index]?.words.length ?? 0) > 2
  let playFeaturesPromise: Promise<void> | null = null
  const ensurePlayFeatures = (): Promise<void> => (playFeaturesPromise ??= Promise.all([
    import('./social.ts'),
    import('./phone.ts'),
    import('./interiors.ts'),
    import('./walkin-interiors.ts'),
    import('./garage.ts'),
    import('./features/delivery.ts'),
    garagesWanted ? import('./garages.ts') : Promise.resolve(null),
    garagesWanted && !far ? import('./features/garages.ts') : Promise.resolve(null),
    !far && BAY_ON && lively && query.get('police') !== '0' ? import('./features/police.ts') : Promise.resolve(null),
  ]).then(([{ createSocial }, { createPhone }, { createInteriorSystem }, { createWalkInManager }, { createGarageApp }, { deliveryFeature }, garagesMod, garagesFeatMod, policeFeatMod]) => {
    if (garagesMod) {
      beforeDoorFn = garagesMod.beforeDoor
      garagesOpen = garagesMod.openGarages()
    }
    social = createSocial({
      hud: over,
      input: controls,
      world: far ? { base: far.base, me: far.me, name: () => others?.name ?? 'player', fetch: far.fetch } : null,
      observer: () => {
        const f = me.feet
        const v = view()
        return f ? { at: f.at, forward: v.forward, yaw: f.yaw } : { at: [pose.x * M, pose.y * M, pose.z * M], forward: v.forward, yaw: pose.yaw }
      },
      candidates: () => [...remoteActors.values()],
      disabled: () => Boolean((first && !first.engaged) || alive.riding || over.line.open || mapSys?.open || playedHud?.choosing),
      suppressKey: (code) => (code === 'KeyG' && Boolean(grip.holding || grip.reach)) || grip.offered.some((o) => o.code === code),
      avoidBoxes: () => playedHud?.parts() ?? null,
      weather: () => march.rain > 0.25 ? 'rain' : marine.strength > 0.35 ? 'fog' : march.day < 0.25 ? 'night' : 'clear',
      district: () => document.querySelector('#where > div')?.textContent?.trim() ?? '',
      canTalk: () => Boolean(far && over.line.onsubmit),
      openTalk: () => { if (far && over.line.onsubmit) over.line.show() },
    })
    phoneOs = createPhone({
      hud: over,
      input: controls,
      hour: () => hour ?? 12,
      engaged: () => first?.engaged ?? true,
      driving: () => Boolean(alive.riding && (alive.riding.controls ?? 'drive') === 'drive'),
      blocked: () => Boolean(mapSys?.open || playedHud?.choosing || over.line.open || document.documentElement.classList.contains('drawer')),
      sound: () => ears?.voice ?? null,
      telemetry: () => alive.telemetry ? { kmh: alive.telemetry.kmh, slip: alive.telemetry.slip, drifting: alive.telemetry.drifting } : null,
      car: () => (alive.riding ? playedHud?.body() ?? null : null),
      onOpenChange: (isOpen, driving) => {
        me.phoneReading = isOpen && me.on && !driving
      },
    })
    interiorSys = createInteriorSystem({
      device,
      format: gpu.sceneFormat,
      pieces: falling,
      hud: over,
      input: controls,
      pose,
      land: core,
      onSfx: (k) => { void import('./delivery-sound.ts').then((m) => m.playDeliverySfx(ears?.voice, k)) },
      onEnterChanged: (inside) => {
        jumped()
        if (inside) {
          wasAfootBeforeInterior = me.on
          if (me.on) me.walk(false)
        } else if (wasAfootBeforeInterior) {
          wasAfootBeforeInterior = false
          me.walk(true)
        }
      },
    })
    walkInSys = !far ? createWalkInManager({
      device,
      format: gpu.sceneFormat,
      pieces: falling,
      hud: over,
      input: controls,
      land: { ground_at: core.ground_at, top_at: core.top_at, world_kind: core.world_kind, feet_at: BAY_ON ? core.feet_at : undefined },
      terrainReady: p => holds(inner, Math.floor(p.x * M) - 260, Math.floor(p.z * M) - 260, Math.ceil(p.x * M) + 260, Math.ceil(p.z * M) + 260, 1),
      lay: layCells,
      shellRetained: laidStill,
      blueprintFor: (place, q) => interiorSys!.blueprintFor(place, q),
      pushPlayer: (vx, vz) => { if (me.on && !alive.riding) me.push([vx, 0, vz]) },
      onSfx: (k) => { void import('./delivery-sound.ts').then((m) => m.playDeliverySfx(ears?.voice, k)) },
    }) : null
    const del = features.registerAndStart(deliveryFeature, {
      townFront: BAY_ON ? undefined : (x, z, shop) => {
        const ptr = core.town_shop_front(Math.round(x * M), Math.round(z * M), shop)
        if (!ptr) return null
        const [cx, cz, nz, width, depth, floorYCells] = wasmView(Int32Array, core.memory, ptr, 6)
        return { x: cx / M, z: cz / M, nx: 0, nz, widthM: width / M, lot: { depthM: depth / M, floorYCells } }
      },
      land: core,
      alive,
      hud: over,
      pieces: falling,
      phone: phoneOs,
      interiors: interiorSys,
      walkIn: walkInSys ?? undefined,
      map: () => mapSys,
      street: () => streetLife,
      places: () => cachedPlaces,
      input: controls,
      view,
      player: () => {
        const r = alive.rider, f = me.feet
        return {
          x: r ? r.at[0] / M : f ? f.at[0] / M : pose.x,
          y: r ? r.at[1] / M : f ? f.at[1] / M : pose.y,
          z: r ? r.at[2] / M : f ? f.at[2] / M : pose.z,
          yaw: r ? r.yaw : f ? f.yaw : pose.yaw,
          driving: !!alive.riding,
          onFoot: me.on && !alive.riding,
        }
      },
      engaged: () => first?.engaged ?? true,
      sound: () => ears?.voice ?? null,
      hour: () => hour ?? 12,
      onVehiclePrebake: (kinds, size) => { void prebakeLook(kinds, size, true).catch(() => {}) },
    })
    delivery = del
    phoneOs.registerApp(createGarageApp(garageChoice, summonCarNow, () => far ? 'Available in solo play' : alive.riding ? 'Summon on foot' : null))
    const deliveryCtrl = del.ctrl!
    phoneOs.registerApp(del.phoneApp())
    if (!stageWorkbench && query.get('people') !== '0') folk.from.push(observeNpcFolk(deliveryCtrl.folk))
    if (garagesFeatMod && !far && garagesOpen.length) {
      const g = features.registerAndStart(garagesFeatMod.garagesFeature, {
        land: { ground_at: core.ground_at, top_at: core.top_at, world_kind: core.world_kind, feet_at: BAY_ON ? core.feet_at : undefined },
        open: garagesOpen,
        places: ensurePlacesPayload,
        ready: (x, z) => holds(inner, Math.floor(x * M) - 260, Math.floor(z * M) - 260, Math.ceil(x * M) + 260, Math.ceil(z * M) + 260, 1),
        lay: layCells,
        retained: laidStill,
        riding: () => alive.riding,
        where: (t) => (t.alive ? alive.where(t) : null),
        speed: () => (alive.telemetry?.kmh ?? 0) / 3.6,
        hold: (on) => { alive.race.hold = on; if (on && alive.riding) carWheels.cool(alive.riding.id) },
        repair: (t) => alive.repair(t),
        remake: async (t, at, paint) => {
          const kind = carKindOf(t), ask = remadeOf(kind, paint)
          const thing = ask ? await carSummon.remake(ask, at, t) : null
          if (!thing) return null
          carKinds.set(thing, kind.from === 'other' ? kind : { ...kind, respray: paint ?? undefined })
          alive.mount(thing)
          return thing
        },
        paint: (t) => { const k = carKindOf(t); return k.from === 'other' ? null : k.respray ?? null },
        done: () => { telemetry?.event('garage'); policeFeat?.onGarageRespray() },
        phase: (phase) => telemetry?.event('garage_phase', { phase }),
        shot: (by) => { shot = by },
        eye: () => ({ at: [pose.x * M, pose.y * M, pose.z * M], yaw: pose.yaw, pitch: pose.pitch }),
        tall: () => laid.h > laid.w,
        setEye: (at, yaw, pitch) => jumpEye({ x: at[0] / M, y: at[1] / M, z: at[2] / M, yaw, pitch }),
        fov: () => fov,
        setFov: (v) => { fov = v },
        sound: (patch, at, force = 0.7) => ears?.voice.play(patch, { at: [at[0], at[1], at[2]], force, size: 1, reach: 40, travels: false }),
        sparks: (at) => smoke.emitMoltenSparks([at[0], at[1], at[2]], 3, [0, 0.6, 0], [1, 0.92, 0.76]),
        mist: (at, colour) => smoke.paint([at[0], at[1], at[2]], [0, 0, 0], colour, true),
        jet: (at, toward, colour) => smoke.paint([at[0], at[1], at[2]], [toward[0], toward[1], toward[2]], colour),
        route: (x, z, name) => ensureMap().then((ok) => !!ok && !!mapSys?.setDestination(x, z, name)),
        unroute: () => mapSys?.clearDestination(),
        openMap: () => mapSys?.toggle(true),
      })
      garagesFeat = g
      resetting.add(() => g.reset())
      if (!stageWorkbench && query.get('people') !== '0') folk.from.push(observeNpcFolk((_view, seconds) => g.folk(seconds)))
    }
    if (policeFeatMod && !far && BAY_ON && lively) {
      const p = features.registerAndStart(policeFeatMod.policeFeature, {
        mount: over.panel('police'),
        street: () => streetLife,
        groundAt: (x, z) => core.ground_at(Math.round(x), Math.round(z)),
        hasLos: (from, to) => {
          const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2]
          const dist = Math.hypot(dx, dy, dz)
          if (dist < 2) return true
          const hit = traceWorldRay(from, [dx / dist, dy / dist, dz / dist], dist - 2, {
            worldKind: (x, y, z) => core.world_kind(x, y, z),
          })
          return hit === null
        },
        player: () => {
          const r = alive.riding, f = me.feet
          if (r && r.alive) {
            const w = alive.where(r)
            const k = carKindOf(r)
            const paintTag = k.from === 'other' ? '' : (k.respray?.colour ?? '')
            if (w) {
              return {
                x: w.at[0], y: w.at[1], z: w.at[2],
                yaw: Math.atan2(w.front[0], -w.front[2]),
                speed: ((alive.telemetry?.kmh ?? 0) / 3.6) * M,
                driving: true,
                vehicleKey: `${r.id}:${paintTag}`,
                indoors: false,
              }
            }
          }
          const indoors = Boolean(interiorSys?.active || (f && walkInSys?.containsCellXZ(Math.round(f.at[0]), Math.round(f.at[2]))))
          if (f) {
            return {
              x: f.at[0], y: f.at[1], z: f.at[2],
              yaw: f.yaw, speed: me.moveSpeed, driving: false, vehicleKey: null, indoors,
            }
          }
          return {
            x: pose.x * M, y: pose.y * M, z: pose.z * M,
            yaw: pose.yaw, speed: 0, driving: false, vehicleKey: null, indoors,
          }
        },
        suspended: () => {
          const introSt = (globalThis as unknown as { engine?: { intro?: { state?: string } } }).engine?.intro?.state
          return Boolean(
            far ||
            podiumActive ||
            (first && !first.engaged) ||
            (racing && racing.state !== 'idle') ||
            introSt === 'pursuit' ||
            introSt === 'chase'
          )
        },
        civiliansNear: (at, radius) => {
          let count = 0
          for (const person of folkSeen.values()) {
            if (person.own || isPoliceSeed(person.seed) || shotFolkSeeds.has(person.seed) || limp.has(person.seed)) continue
            if (Math.hypot(person.at[0] - at[0], person.at[2] - at[2]) <= radius) count++
          }
          if (count === 0 && streetLife) {
            for (const c of streetLife.snapshot(at[0], at[2], radius)) {
              if (c.kind === 'traffic' && c.emergency !== 'police') { count++; break }
            }
          }
          return count
        },
        onOfficerShot: (shot) => {
          smoke.glint(shot.from, 3.0)
          combat?.addTracer(shot.from, shot.to, { speed: shot.role === 'patrol' ? 5800 : 7600 })
          const weaponId = shot.role === 'patrol' ? 'sixSeven' : 'ak47'
          ears?.combat.gunshot(weaponId, { at: shot.from, force: 0.72, crack: true, shell: false })
          if (shot.hitPlayer) {
            if (shot.inVehicle && alive.riding?.alive) {
              const dir = unitV([shot.to[0] - shot.from[0], shot.to[1] - shot.from[1], shot.to[2] - shot.from[2]])
              alive.hit(alive.riding, [shot.to[0], shot.to[1], shot.to[2]], [-dir[0], 0.1, -dir[2]], 22, 950)
              debris.spark(shot.to, 6, { dir: [-dir[0], 0.25, -dir[2]], speed: 55, spread: 0.7, lasts: 0.25, size: 0.12 })
              ears?.combat.bulletImpact('metal', { at: shot.to, dist: 15, caliber: 1 })
            } else {
              ears?.combat.bulletImpact('flesh', { at: shot.to, dist: 5, caliber: 1 })
              ears?.combat.bulletCrack({ at: shot.to, force: 0.75 })
            }
          } else {
            const dir = unitV([shot.to[0] - shot.from[0], shot.to[1] - shot.from[1], shot.to[2] - shot.from[2]])
            debris.spark(shot.to, 5, { dir: [-dir[0], 0.4, -dir[2]], speed: 45, spread: 0.65, lasts: 0.24, size: 0.1 })
            ears?.combat.bulletCrack({ at: shot.to, force: 0.55 })
          }
        },
        onRadioChatter: (at) => {
          ears?.combat.policeShotsFired({ at, after: 0.25 })
        },
        onSiren: (info) => {
          ears?.policeSiren(playerSiren ?? info)
        },
        onRelease: (kind) => {
          if (alive.riding) alive.mount(null)
          if (!me.on) me.walk(true)
          const f = me.feet
          if (f) {
            const gx = Math.round(f.at[0]), gz = Math.round(f.at[2])
            const gy = core.ground_at(gx, gz)
            jumpEye({ x: gx / M, y: gy / M + 1.7, z: gz / M, yaw: f.yaw, pitch: 0 })
          }
          over.notice(kind === 'busted' ? 'Released by SFPD — wanted level cleared.' : 'Recovered — wanted level cleared.', 3200)
        },
        routeTo: (xM, zM, name) => ensureMap().then((ok) => !!ok && !!mapSys?.setDestination(xM, zM, name)),
        notice: (text, ms) => over.notice(text, ms),
      })
      policeFeat = p
      phoneOs.registerApp(p.phoneApp())
      resetting.add(() => p.reset())
      if (!stageWorkbench && query.get('people') !== '0') folk.from.push(observeNpcFolk(() => p.folk(), true))
    }
  }).catch((e: unknown) => { playFeaturesPromise = null; console.warn('play features init failed:', e) }))
  Object.defineProperties((globalThis as unknown as { engine: object }).engine, Object.getOwnPropertyDescriptors({
    get phone() { return phoneOs },
    get delivery() { return delivery?.ctrl ?? null },
    get interiors() { return interiorSys },
    get walkIn() { return walkInSys },
    get garages() { return garagesFeat },
    get police() { return policeFeat },
    carSummon,
  }))
  if (!LOCAL || deliveryAsked || introAsked) await ensurePlayFeatures()
  else if (!globalThis.VW_LANDING) void afterDissolve.then(() => { void ensurePlayFeatures() })
  /**
   * `?delivery=1` (#711): the K3 on South Van Ness, dented from the chase, the player at the wheel and the goal set,
   * which is what the intro (#712) hands over as the chase is escaped (it calls `garages.deliver()`).
   */
  const startDelivery = async () => {
    await ensurePlayFeatures()
    if (!garagesFeat) return
    const { DELIVERY_START } = await import('./garages.ts')
    const gx = Math.round(DELIVERY_START.x * M), gz = Math.round(DELIVERY_START.z * M)
    me.walk(false)
    mover.postMessage({ bay: [gx, gz] } as never)
    shadow?.postMessage({ bay: [gx, gz] } as never)
    if (STREAM) await Promise.all([underfoot(inner, gx, gz), nearMain(inner, gx, gz)])
    streetLife?.warmAt(gx, gz)
    const thing = await carSummon.remake({ model: 'suv' }, { x: gx, y: core.ground_at(gx, gz), z: gz, yaw: DELIVERY_START.yaw })
    if (!thing) { over.notice('The K3 could not be brought out. Reload to try again.', 6000); return }
    carKinds.set(thing, { from: 'street', model: 'suv', paint: -1, name: fleetModels.suv })
    alive.mount(thing)
    // The chase left its mark: the tail rammed, the nose and a flank pushed in, hard enough to see from behind the
    // wheel and in the bay (a hit from 120 cells a second is a crash's full strength, living.ts `hit`).
    const w = alive.where(thing)
    if (w) {
      const [fx, , fz] = w.front, rx = -fz, rz = fx
      alive.hit(thing, [w.at[0] - fx * 22 + rx * 6, w.at[1] + 1, w.at[2] - fz * 22 + rz * 6], [-fx, 0.1, -fz], 130, 16000)
      alive.hit(thing, [w.at[0] + fx * 21 - rx * 6, w.at[1] + 2, w.at[2] + fz * 21 - rz * 6], [fx, 0.1, fz], 120, 15000)
      alive.hit(thing, [w.at[0] + rx * 9 - fx * 6, w.at[1] + 2, w.at[2] + rz * 9 - fz * 6], [rx, 0.05, rz], 110, 14000)
    }
    garagesFeat.deliver()
  }
  if (garagesWanted && !far && deliveryAsked) void firstPicture.then(startDelivery)
  /**
   * `?intro=1` (#712): the chase. The K3 is made black on the Bay Bridge with the player at its wheel and driven for
   * them by the core until the handover; the police are the Caliber Interceptor (`?police=` names another model, for a
   * check that must fail on it). Escaping calls the delivery.
   */
  const startIntro = async () => {
    await ensurePlayFeatures()
    if (!garagesFeat) return
    const [{ introFeature }, { HANDOVER_M, START_M }] = await Promise.all([import('./features/intro.ts'), import('./intro/chase.ts')])
    me.walk(false)
    const solid = (x: number, y: number, z: number) => { const k = core.world_kind(x, y, z) & 15; return k !== 0 && k !== 5 }
    // The world round a place for the page's core and the physics' (the mover's and its shadow's), as a car put there needs.
    const reach = async (x: number, z: number) => {
      const gx = Math.round(x), gz = Math.round(z)
      mover.postMessage({ bay: [gx, gz] } as never)
      shadow?.postMessage({ bay: [gx, gz] } as never)
      if (STREAM) await Promise.all([underfoot(inner, gx, gz), nearMain(inner, gx, gz)])
    }
    // (The drive check's plant of the old phone layout: the minimap at its desk size over the speed.)
    if (introPlant('hud')) document.documentElement.style.setProperty('--mm-w', '244px')
    const intro = features.registerAndStart(introFeature, {
      road: nameRoad,
      police: query.get('police') || 'patrol',
      from: Number(query.get('from') ?? START_M),
      handover: Number(query.get('handover') ?? HANDOVER_M),
      street: () => streetLife,
      ready: (x, z) => holds(inner, Math.floor(x) - 260, Math.floor(z) - 260, Math.ceil(x) + 260, Math.ceil(z) + 260, 1),
      roadTop: (x, z, layer) => {
        const deck = layer >= 1 ? core.bay_bridge_y?.(x, z, layer) ?? -1e9 : -1e9
        const guess = deck > -1e8 ? deck : core.ground_at(x, z)
        for (let y = guess + 25; y >= guess - 40; y--) if (solid(x, y, z)) return y + 1
        return guess
      },
      solid,
      reach,
      makeK3: async (at) => {
        const gx = Math.round(at.x), gz = Math.round(at.z)
        await reach(gx, gz)
        // Black: the darkest grey on its paint (decodeKept takes the colour from the coat's high byte).
        const coat = 15 << 8
        const thing = await carSummon.remake({ model: 'suv', coat }, { x: gx, y: at.y, z: gz, yaw: at.yaw })
        if (!thing) return null
        carKinds.set(thing, { from: 'street', model: 'suv', paint: -1, name: fleetModels.suv, coat })
        alive.mount(thing)
        return thing
      },
      alive: {
        pilot: (t, line, offset, speed, follow) => alive.pilot(t, line, offset, speed, follow),
        unpilot: (t) => alive.unpilot(t),
        where: (t) => (t.alive ? alive.where(t) : null),
        place: (t, at, heading) => alive.place(t, at, headingQuat(t.motor.front, heading)),
        kick: (t, speed) => alive.kick(t, speed),
        refit: (t, wear) => alive.refit(t, wear),
        race: alive.race,
      },
      lay: layCells,
      deliver: () => garagesFeat?.deliver(),
      notice: (text, ms) => over.notice(text, ms),
    })
    Object.assign((globalThis as unknown as { engine: object }).engine, { intro })
  }
  // Once the place round the start is drawn and the loader is told so (`loading.done`): not under the loader.
  if (garagesWanted && !far && introAsked) void nearPicture.then(() => { void startIntro() })
  if (!far) {
    controls.always('KeyP', (e) => {
      if (resetInProgress) return true
      if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return false
      if (first && !first.engaged) return false
      if (phoneOs) phoneOs.toggle()
      else void ensurePlayFeatures().then(() => phoneOs?.toggle())
      return true
    })
  }
  resetting.add(() => { stuntHud.reset(); carSummon.clear(); if (interiorSys?.active) interiorSys.exit(); walkInSys?.reset(); pillarsResetHook?.(); telemetry?.edit({ op: 'reset' }) })
  // Black-box gameplay flight recorder & passive anomaly watchers + F8 / /bug feedback UI (#64).
  let telemetryPromise: Promise<void> | null = null
  const ensureTelemetry = (): Promise<void> => (telemetryPromise ??= Promise.all([import('./recorder.ts'), import('./feedback.ts')]).then(([{ createRecorder }, { feedbackUi }]) => {
    telemetry = createRecorder({
      build: LOCAL?.commit ? `city-4@${LOCAL.commit}` : 'city-4',
      localRealm: LOCAL?.id ?? null,
      bay: BAY_ON,
      env: () => report.env,
      release: () => (BAY_ON ? where().then((s) => s.release, () => null) : Promise.resolve(null)),
      gpuFaults: () => gpu.faults,
      input: controls,
      pose,
      fov: () => fov,
      view,
      march,
      me,
      alive,
      street: () => streetLife,
      worldStats: () => world.stats,
      mended: () => ({
        movers: moversLost,
        makers: world.stats.crashed,
        shadows: shadowLossesTotal,
        smoothers: smootherLosses,
        makerFailure: world.stats.lastFailure,
        moverFailure: lastMoverFailure,
        ...(lastShadowReason ? { shadowReason: lastShadowReason } : {}),
        ...(lastSmootherReason ? { smootherReason: lastSmootherReason } : {}),
      }),
      tileFails: () => tally.failed,
      tileLastError: () => tally.lastError,
      perf: () => ({ frameMs, gpuMs, cpuMs, workCpuMs, presentWaitMs, scale, bodies, loose: loose(), burning, resting, paused: paused || isMenuPaused(), mapOpen: !!mapSys?.opaque, firstStill: firstStill(), asleepUnsupported }),
      settings: () => ({ hour, rain: march.rain, fog: marine.strength, graphics: activeTier, hud: (globalThis as unknown as { engine?: { playHud?: { mode: string | null } } }).engine?.playHud?.mode ?? null }),
      clock: () => folkClock.now(),
      groundAt: (x, z) => core.ground_at(x, z),
      tunnelY: (x, z) => core.bay_tunnel_y?.(Math.round(x), Math.round(z)) ?? -1_000_000_000,
      topAt: (x, z) => core.top_at(x, z),
      worldKind: (x, y, z) => core.world_kind(x, y, z),
      whereLabel: () => document.querySelector('#where > div')?.textContent?.trim() ?? '',
      diagnostics: () => ({
        tiles: { ...tally },
        mover: { ticking, waitMs: ticking && tickSentAt > 0 ? Math.round(performance.now() - tickSentAt) : 0, bodies, waiting, wasmBytes: moverWasmBytes },
        workers: { ...world.workerHealth(), crashed: world.stats.crashed, lacking: world.stats.lacking, lastFailure: world.stats.lastFailure },
        gpu: gpu.ledger.snapshot(),
        fineCore: fineCoreStatus(),
        spent: Object.fromEntries(Object.entries(spent).map(([k, v]) => [k, Math.round(v * 10) / 10])),
        notes: report.notes.slice(-20),
      }),
      crashState: () => {
        const g = gpu.ledger.snapshot()
        return {
          settingsOpen: realmUiRef?.settingsOpen ?? false,
          feedbackOpen: feedback?.isOpen ?? false,
          debris: debris.live,
          smokeGrids: smoke.smokeGrid ? 1 : 0,
          smokeCells: smoke.smokeGrid?.activeCount ?? 0,
          pageWasm: core.memory.buffer.byteLength,
          moverWasm: moverWasmBytes,
          makerWasm: world.workerHealth().wasmBytes,
          gpu: {
            bufferBytes: g.bufferBytes,
            textureBytes: g.textureBytes,
            totalBytes: g.totalBytes,
            buffers: g.buffers,
            textures: g.textures,
            peakBytes: g.peakBytes,
          },
        }
      },
      onUncleanExit: ({ reported }) => {
        // (How to send one, said where it is: F8 on a keyboard, Settings' Report… anywhere. #385)
        const how = matchMedia('(pointer: coarse)').matches ? 'Settings → Report…' : 'F8, or Settings → Report…'
        const msg = reported
          ? 'The last session ended suddenly — we sent a note so we can fix it.'
          : `The last session ended suddenly — a note is ready if you send a report (${how}).`
        if (first && !first.engaged) {
          let shown = false
          first.during(() => () => { if (!shown) { shown = true; over.notice(msg, 6000) } })
        }
        over.notice(msg, 6000)
      },
      endpointBase: !LOCAL || query.get('telemetry') === '1' ? '' : null,
      feedbackEndpoint: query.get('telemetry') === '0' ? null : (typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:') ? '/api/feedback' : null),
    })
    feedback = feedbackUi({ hud: over, input: controls, recorder: telemetry })
  }).catch((e: unknown) => { telemetryPromise = null; console.warn('telemetry init failed:', e) }))
  if (!LOCAL || query.get('telemetry') === '1') await ensureTelemetry()
  else if (!globalThis.VW_LANDING) void afterDissolve.then(() => { void ensureTelemetry() })
  // Living things, on a line of their own: every lane adds to the line above.
  Object.defineProperties((globalThis as unknown as { engine: object }).engine, Object.getOwnPropertyDescriptors({
    get social() { return social },
    get recorder() { return telemetry },
    get feedback() { return feedback },
    get map() { return mapSys },
  }))
  Object.assign((globalThis as unknown as { engine: object }).engine, { alive, stunts: stuntHud, car, fineCar, me, tempo, shots: streaks, summonCar: summonCarNow, wheels: carWheels, smoothing: () => smoothing.size, gpuLedger: () => gpu.ledger.snapshot(), coreMem: () => typeof inner.core_mem_stat === 'function' ? { packs: inner.core_mem_stat(0), packsBytes: inner.core_mem_stat(1), editsScratchBytes: inner.core_mem_stat(2), groundEditsBytes: inner.core_mem_stat(3), groundBitsSectors: inner.core_mem_stat(4), groundKeptCells: inner.core_mem_stat(5), groundTotalSectors: inner.core_mem_stat(6), fineBufBytes: inner.core_mem_stat(7), wasmBytes: inner.memory.buffer.byteLength } : null, bridgeY: (x: number, z: number, layer = 1) => core.bay_bridge_y?.(Math.round(x), Math.round(z), layer) ?? -1_000_000_000, tunnelY: (x: number, z: number) => core.bay_tunnel_y?.(Math.round(x), Math.round(z)) ?? -1_000_000_000, set: (at: [number, number, number], radius: number, kind: number) => { if (resetInProgress) return; telemetry?.edit({ op: 'set', at, radius, kind }); make(ball(at[0], at[1], at[2], radius, kind), at) }, replayEdit: (e: { op: string; at?: [number, number, number]; radius?: number; spark?: boolean; kind?: number; from?: [number, number, number]; speed?: [number, number, number] }) => { if (resetInProgress) return; if (e.op === 'strike' && e.at) strike(e.at, e.radius ?? force, e.spark ?? sparks); else if (e.op === 'ignite' && e.at) { mover.postMessage({ ignite: e.at, radius: e.radius ?? 4, tick: 0 } satisfies Ask) } else if (e.op === 'shoot' && e.from && e.speed) { mover.postMessage({ ball: { from: e.from, speed: e.speed, radius: e.radius ?? 4, kind: 12 | (5 << 8) } } satisfies Ask); bodies = Math.max(bodies, 1) } else if (e.op === 'cut' && e.at) void cut(e.at, e.radius ?? 44); else if (e.op === 'place' && e.at) make(ball(e.at[0], e.at[1], e.at[2], e.radius ?? 5, e.kind ?? (8 | (30 << 8))), e.at); else if (e.op === 'set' && e.at) make(ball(e.at[0], e.at[1], e.at[2], e.radius ?? 5, e.kind ?? 0), e.at); else if (e.op === 'reset') void reset() } })
  Object.defineProperty((globalThis as unknown as { engine: object }).engine, 'carplay', { get: () => carplay.unit?.state ?? null, enumerable: true })
  let scenariosApiLoaded: ReturnType<typeof import('./scenarios.ts').createScenarios> | null = null
  let scenariosApiPromise: Promise<ReturnType<typeof import('./scenarios.ts').createScenarios>> | null = null
  const loadScenarios = () => (scenariosApiPromise ??= import('./scenarios.ts').then(({ createScenarios }) => (scenariosApiLoaded = createScenarios((globalThis as unknown as { engine: ScenarioEngine }).engine))))
  const scenariosFacade = {
    get names() { return scenariosApiLoaded?.names ?? [] },
    get specs() { return scenariosApiLoaded?.specs ?? [] },
    setup: (name: string, opts?: { seed?: number }) => loadScenarios().then((s) => s.setup(name, opts)),
    capture: () => scenariosApiLoaded?.capture() ?? null,
    restore: (state: import('./scenarios.ts').ScenarioState) => loadScenarios().then((s) => s.restore(state)),
  }
  Object.assign((globalThis as unknown as { engine: object }).engine, { scenarios: scenariosFacade })
  if (scenarioAsked) {
    const scenarioSeed = Number(query.get('seed') ?? '1') || 1
    void firstPicture.then(async () => {
      try {
        const res = await (await loadScenarios()).setup(scenarioAsked, { seed: scenarioSeed })
        over.notice(`Scenario: ${res.name} (seed ${res.seed})`, 5000)
      } catch (err) {
        console.warn(`scenario "${scenarioAsked}":`, err)
        over.notice(`Unknown scenario: ${scenarioAsked}`, 5000)
      }
    })
  }
  // Native in-game T3 Studio & Asset Workbench (#98, #630): local dev only; computed URLs keep them out of static sf/build.mjs deploys.
  const studioWanted = !podiumHost && query.get('studio') !== '0' && (query.get('studio') === '1' || /(?:^|#|&)studio=/.test(location.hash) || (!navigator.webdriver && !!document.querySelector('meta[name="vw-studio"]')))
  // Racing (features/): rubber that lasts lap after lap where the driven car slides, what the race does to the mix,
  // and the Race Tuner (F9), each knob reaching the engine.
  features.start('tireRubber', { stamp: (st) => pillars?.onTireSkid(st) })
  features.start('racingMix', { mixer: () => ears?.mixer, pursuit: () => (streetLife?.trafficAiStats().activeEmergency ?? 0) > 0 || Boolean(policeFeat?.active) })
  let raceTunerPromise: Promise<RaceTunerFeature> | null = null
  const ensureRaceTuner = () => (raceTunerPromise ??= import('./features/race-tuner.ts').then(({ raceTunerFeature }) => {
    const rt = features.registerAndStart(raceTunerFeature, {
      apply: {
        tireGrip: (v) => { alive.tune.tireGrip = v },
        driftBias: (v) => { alive.tune.driftBias = v },
        steerCurve: (v) => { alive.tune.steerCurve = v },
        chaseSpring: (v) => { alive.tune.chaseSpring = v },
        chaseFov: (v) => { alive.tune.chaseFov = v },
        chaseDistance: (v) => { alive.tune.chaseDistance = v },
        chaseHeight: (v) => { alive.tune.chaseHeight = v },
        chasePitch: (v) => { alive.tune.chasePitch = v },
        // (The player's Motion blur strength at 0, off, wins over the knob.)
        motionBlur: (v) => march.setMotionBlur(pacing.motionBlur > 0 ? v : 0),
        neonIntensity: (v) => { march.neonGain = v },
        duckGain: (v) => { racingMix.duckScale = v },
      },
      register: registerStudio,
    })
    raceTuner = rt
    return rt
  }))
  if (!LOCAL || studioWanted) await ensureRaceTuner()
  controls.always('F9', (e) => {
    if (e.repeat || studioWanted) return false
    if (raceTuner) raceTuner.toggle()
    else void ensureRaceTuner().then((rt) => rt.toggle())
    return true
  })
  // Races (#704, features/racing.ts): San Francisco's courses, on a page that runs its world alone. F6 opens the Quick
  // Race menu; while a race runs R restarts it (before rain or the radio hear R), X fires the special ability and the
  // finish card takes R, N and F. A key the race does not want goes on to the page as before.
  if (BAY_ON && !far) {
    let menuMode: (() => void) | null = null
    const grid = async (xM: number, zM: number, heading: number): Promise<boolean> => {
      const x = Math.round(xM * M), z = Math.round(zM * M)
      streetLife?.warmAt(x, z)
      // The eye goes over the start first, so the ground there is made (the car follows it once it is placed).
      if (!alive.riding) { me.walk(false); pose.x = xM; pose.z = zM; pose.y = Math.max(pose.y, core.ground_at(x, z) / M + 30) }
      const ridden = alive.riding && (alive.riding.controls ?? 'drive') === 'drive' ? alive.riding : null
      // Driving already (F6 from a car, or the finish card's next race), the eye rides with the car and cannot go
      // ahead of it: the start's land is fetched, the car goes there, and the world is made round it before the grid.
      // (Before, the countdown began over the old place and the start was made round the car as it counted.)
      if (ridden) {
        mover.postMessage({ bay: [x, z] } as never); shadow?.postMessage({ bay: [x, z] } as never)
        await Promise.race([nearMain(inner, x, z), new Promise((r) => setTimeout(r, 8000))])
        const g0 = core.ground_at(x, z)
        if (!(g0 > -25) || !ridden.alive) return false
        alive.place(ridden, [x, g0 + 8, z], headingQuat(ridden.motor.front, heading - Math.PI / 2))
        alive.kick(ridden, [0, 0, 0])
        for (const until = performance.now() + 8000; performance.now() < until && Math.hypot(pose.x - xM, pose.z - zM) > 40;) await new Promise((r) => setTimeout(r, 50))
        // (The eye never came: the count would run over the old place. Better said than raced there.)
        if (Math.hypot(pose.x - xM, pose.z - zM) > 40) return false
      }
      const t0 = performance.now()
      let g = core.ground_at(x, z)
      while (performance.now() - t0 < 8000) {
        g = core.ground_at(x, z)
        if (g > -25 && world.stats.stale === 0 && performance.now() - t0 > 400) break
        await new Promise((r) => setTimeout(r, 150))
      }
      if (!(g > -25)) return false
      const car = ridden ?? await alive.spawn(fineCar([x, g + 5, z]))
      if (!car?.alive) return false
      // (`heading` is clockwise from north, as the courses have it; headingQuat takes the angle of (dx, dz) from +x.)
      alive.place(car, [x, g + 8, z], headingQuat(car.motor.front, heading - Math.PI / 2))
      alive.kick(car, [0, 0, 0])
      if (alive.riding !== car) alive.mount(car)
      return true
    }
    let racingPromise: Promise<RacingFeature> | null = null
    const ensureRacing = () => (racingPromise ??= import('./features/racing.ts').then(({ racingFeature }) => {
      const r = features.registerAndStart(racingFeature, {
        courses: () => fetch(new URL('races/sf-courses.json', location.href)).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`sf-courses.json: ${r.status}`)))),
        mount: over.panel('race'),
        kit: { adopt: (root) => { void import(/* @vite-ignore */ new URL('../kit/src/index.js', import.meta.url).href).then((k: { adopt(root?: Element): void }) => k.adopt(root)).catch(() => {}) } },
        ground: (xM, zM) => { const g = core.ground_at(Math.round(xM * M), Math.round(zM * M)); return g > -25 ? g / M : null },
        bore: (xM, zM) => { const y = core.bay_tunnel_y?.(Math.round(xM * M), Math.round(zM * M)) ?? -1_000_000_000; return y > -1_000_000 ? y / M : null },
        car: () => {
          const r = alive.riding
          if (!r || (r.controls ?? 'drive') !== 'drive') return null
          const w = alive.where(r), tel = alive.telemetry
          if (!w) return null
          return { x: w.at[0], y: w.at[1], z: w.at[2], yaw: Math.atan2(w.front[0], -w.front[2]), kmh: tel?.kmh ?? 0, rpm: tel?.rpm ?? 0, drifting: tel?.drifting ?? false }
        },
        grid,
        drive: alive.race,
        wrecked: () => !!alive.riding?.state?.wrecked,
        // A wreck's (or R's) reset (#704): the car it drives, else one made for someone on foot, put down on the course
        // facing the race's way, still, and refitted leaving `wear` of its crumple reserve spent; its fire goes out.
        reset: async (xM, zM, heading, yM, wear) => {
          const x = Math.round(xM * M), z = Math.round(zM * M)
          const g = yM !== null ? yM * M : core.ground_at(x, z)
          if (!(g > -25)) return false
          const ridden = alive.riding && (alive.riding.controls ?? 'drive') === 'drive' ? alive.riding : null
          const car = ridden ?? await alive.spawn(fineCar([x, g + 5, z]))
          if (!car?.alive) return false
          alive.place(car, [x, g + 8, z], headingQuat(car.motor.front, heading - Math.PI / 2))
          alive.kick(car, [0, 0, 0])
          if (alive.riding !== car) alive.mount(car)
          alive.refit(car, wear)
          return true
        },
        mend: () => { const r = alive.riding; if (r && (r.controls ?? 'drive') === 'drive') alive.repair(r) },
        throttle: () => controls.held('KeyW') || controls.held('ArrowUp'),
        nitroKey: () => controls.held('ShiftLeft') || controls.held('ShiftRight'),
        look: (config) => {
          const was = { hour, rain: march.rain, fog: marine.strength }
          setHour(config.timeOfDay.hour); march.rain = config.weather.rain; marine.strength = config.timeOfDay.fog
          return () => { setHour(was.hour); march.rain = was.rain; marine.strength = was.fog }
        },
        modal: (open) => {
          menuMode?.(); menuMode = null
          if (open) { document.exitPointerLock?.(); menuMode = controls.push({ name: 'race-menu', solid: true, key: () => false }) }
        },
        shared: () => !!far,
        street: () => streetLife,
        breakers: () => fetch(new URL('races/breakers.json', location.href)).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`breakers.json: ${r.status}`)))),
        edit: (data, box) => make(boxEdit(data, box), [Math.round((box[0] + box[3]) / 2), Math.round((box[1] + box[4]) / 2), Math.round((box[2] + box[5]) / 2)]),
        mixer: () => ears?.mixer ?? null,
        notice: (text, ms) => { over.notice(text, ms) },
        beacons: () => import('./racing/checkpoints.ts').then(({ checkpointBeacons }) => checkpointBeacons(device, gpu.sceneFormat)),
      })
      racing = r
      return r
    }))
    if (!LOCAL) await ensureRacing()
    // (`always` keeps one act a key: the menu takes its Enter and Escape on its own dialog, so the race claims no key
    // another part of the page has, such as Enter for the Make bar, hud.ts. test/racing-feature.mjs holds this.)
    const raceKey = (e: KeyboardEvent) => {
      if (racing) return racing.key(e)
      if (e.code === 'F6' && !e.repeat) {
        void ensureRacing().then((r) => r.key(e))
        return true
      }
      return false
    }
    for (const code of ['F6', 'KeyR', 'KeyX', 'KeyN', 'KeyF']) controls.always(code, raceKey)
  }
  Object.defineProperty((globalThis as unknown as { engine: object }).engine, 'raceTuner', { get: () => raceTuner, configurable: true, enumerable: true })
  Object.assign((globalThis as unknown as { engine: object }).engine, {
    features,
    perf: {
      get tier() { return pacing.tier }, get mode() { return pacing.mode }, set mode(m: 'quality' | 'performance') { pacing.setMode(m) }, get profile() { return pacing.profile },
      get rate() { return pacing.rate }, set rate(fps: number) { graphics.resolution.set({ target: fps }) }, get lockedFps() { return pacing.lockedFps }, get refreshHz() { return pacing.refreshHz }, get interval() { return pacing.interval },
      get motionBlur() { return pacing.motionBlur }, set motionBlur(strength: number) { pacing.setMotionBlur(strength) },
    },
    rubber: { get stamped() { return tireRubber.stamped } },
  })
  if (!LOCAL && (stageWorkbench || studioWanted)) {
    const wbMod = ['./workbench', 'ts'].join('.')
    const wbVehMod = ['./workbench-vehicle', 'ts'].join('.')
    const wbReady = Promise.all([
      (podiumHost ? podiumHost.workbench() : import(wbMod)) as Promise<typeof import('./workbench.ts')>,
      (podiumHost ? podiumHost.vehicle() : import(wbVehMod)) as Promise<typeof import('./workbench-vehicle.ts')>,
    ]).then(([wb, wbVeh]) => {
      const setWorkbenchEnvironment = async (env: 'podium' | 'city') => {
        const wantPodium = env === 'podium'
        if (wantPodium === podiumActive) return
        podiumActive = wantPodium
        if (streetLife) {
          streetLife.enabled = !podiumActive
          if (podiumActive) streetLife.reset()
        }
        if (neighborhood) neighborhood.enabled = !podiumActive
        inner.world_podium?.(wantPodium ? 1 : 0)
        march.maps = wantPodium ? false : query.get('maps') !== '0'
        march.sun.spoilAll()
        world.setPodium(wantPodium)
        if (moverWorker) moverWorker.postMessage({ podium: wantPodium })
        if (wantPodium) {
          ensurePodiumRefl()
          pose.x = 5.8
          pose.y = core.ground_at(0, 0) / M + 2.1
          pose.z = 5.0
          pose.yaw = (-131 * Math.PI) / 180
          pose.pitch = (-8.5 * Math.PI) / 180
        } else {
          if (STREAM) {
            await underfoot(inner, 740, 4060)
            await nearMain(inner, 740, 4060)
            if (moverWorker) moverWorker.postMessage({ bay: [740, 4060] })
          }
          pose.x = 81.5
          pose.y = Math.max(-2, core.ground_at(740, 4060) / M) + 2.4
          pose.z = 411.5
          pose.yaw = (-53.75 * Math.PI) / 180
          pose.pitch = (-8.56 * Math.PI) / 180
        }
        grassNeedsRefresh = true
        world.update([pose.x * M * FINE, pose.y * M * FINE, pose.z * M * FINE])
        resetTaa()
        skyLut?.invalidate()
        march.invalidateEnvProbe()
        await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
        const checkLevels = wantPodium
          ? world.levels.slice(0, Math.min(3, world.levels.length))
          : nearLevels
        const levelsReady = () =>
          world.stats.stale === 0 &&
          world.stats.made > 0 &&
          checkLevels.every((l) => l.whole.high.every((h, a) => h - l.whole.low[a] >= l.grid[a] / 2))
        const waitEnd = performance.now() + (wantPodium ? 6000 : 15_000)
        while (performance.now() < waitEnd && !levelsReady()) {
          await new Promise<void>((r) => requestAnimationFrame(() => r()))
        }
        resetTaa()
        await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
      }
      const workbench = wb.createAssetWorkbench({
        pieces: falling,
        pose,
        canvas,
        view,
        groundAt: (x, z) => core.ground_at(Math.round(x), Math.round(z)),
        setHour,
        getHour: () => hour,
        setSunAngles,
        setCloud: (v) => { march.cloud = Math.max(0, Math.min(1, v)); march.invalidateEnvProbe(); resetTaa() },
        getCloud: () => march.cloud,
        setRain: (v) => { march.rain = v; march.invalidateEnvProbe() },
        getRain: () => march.rain,
        setFog: (v) => { marine.strength = Math.max(0, Math.min(1, v)); march.invalidateEnvProbe() },
        getFog: () => marine.strength,
        setWeather: (w) => {
          const sky = (globalThis as unknown as { engine: { realmControls?: { sky?: { set?(s: string): void } } } }).engine?.realmControls?.sky
          sky?.set?.(w)
        },
        setFov: (v) => { fov = Math.max(20, Math.min(120, v)) },
        getFov: () => fov,
        tubeLights: march.tubeLights,
        knobs: march.knobs,
        onKnobsChange: () => { applyKnobsToSubsystems(); resetTaa() },
        probePixels: (uvs) => probePixels(uvs),
        setWorkbenchLights: (fn) => { workbenchLights = fn },
        setEnvironment: setWorkbenchEnvironment,
        getEnvironment: () => (podiumActive ? 'podium' : 'city'),
        clearStage: async () => {
          const hasDirt = alive.chunks().length > 0 || bodies > 0 || burning > 0 || moving.size > 0 || world.done().length > 0
          if (!hasDirt) return
          for (const t of [...alive.things]) alive.vanish(t)
          for (const piece of moving.values()) piece.destroy()
          for (const l of lying) l.piece.destroy()
          moving.clear(); lying = []; clearPutting(); asked.length = 0; shocks.length = 0; cuts.length = 0; shotFolkSeeds.clear(); lastPoliceRadioClock = -100
          roadTracks.clear(); carWheels.clear(); cleave?.clear(); rubble?.clear(); smoke.clear(); debris.clear(); lastBlast = null
          bodies = 0; burning = 0; running = false; flames = new Float32Array(0)
          if (moverWorker) moverWorker.postMessage({ forget: true })
          for (const e of world.swap([])) spoiled.push({ box: e.box })
          core.world_forget()
          inner.world_podium?.(podiumActive ? 1 : 0)
          world.setPodium(podiumActive)
          if (moverWorker) moverWorker.postMessage({ podium: podiumActive })
          world.update([pose.x * M * FINE, pose.y * M * FINE, pose.z * M * FINE])
          resetTaa()
          await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
        },
        resetTaa,
        smoothen,
      })
      workbench.registerAdapter(wbVeh.createVehicleWorkbenchAdapter({
        alive,
        previewPaint: !!podiumHost,
        send: (ask) => { if (!far) mover.postMessage(ask) },
        wake: () => { bodies = Math.max(bodies, 1) },
      }))
      Object.assign((globalThis as unknown as { engine: object }).engine, { workbench })
      // A person at the podium orbits with the mouse; headless capture sessions keep the plain pose.
      if (podiumHost) podiumHost.attachCamera(canvas, workbench, controls, pose, () => fov, (v) => { fov = v }, (frame) => { watchers.add(frame) })
      else if (stageWorkbench && query.get('headless') !== '1' && query.get('orbit') !== '0') wb.attachOrbitControls(canvas, workbench)
      // Diff oracle (#696): the dev-only raw-GLB renderer, imported by a joined name only when a workbench page asks.
      if (stageWorkbench) {
        const oracleMod = ['./oracle-glb', 'ts'].join('.')
        let oracle: Promise<import('./oracle-glb.ts').DiffOracle> | null = null
        Object.assign((globalThis as unknown as { engine: object }).engine, {
          oracle: () => oracle ??= (import(oracleMod) as Promise<typeof import('./oracle-glb.ts')>).then((m) => m.createDiffOracle({
            device, renderer: loadHeroRenderer, heroes: () => falling.list().filter((p) => p.hero && p.cell > 0), view,
            size: () => [canvas.width, canvas.height], tubeLights: () => march.tubeLights.buffer, knobs: () => march.knobs.buffer,
          })),
        })
      }
      const lightAsked = query.get('light')?.trim() as import('./workbench-lights.ts').StudioLightPresetId | undefined
      const defaultLightPreset = lightAsked || (podiumHost ? 'nfs-cyber' : stageWorkbench && podiumActive && !query.has('hour') ? 'nfs-white' : undefined)
      const assetAsked = podiumHost?.asset ?? query.get('asset')?.trim()
      if (stageWorkbench && (assetAsked || defaultLightPreset)) {
        void firstPicture.then(async () => {
          if (assetAsked) {
            podiumHost?.loadingCar()
            await workbench.load({
              url: assetAsked,
              // A hosted podium ships no bake provenance (pick and provenance are the workshop's).
              ...(podiumHost ? { provenanceUrl: '' } : {}),
              ...(query.get('assetType') ? { type: query.get('assetType')! } : {}),
              ...(query.get('variant') ? { variant: query.get('variant')! } : {}),
            })
            if (!query.has('at') && !query.has('look')) {
              try { await workbench.setCamera('three-quarter') } catch {}
            }
          }
          if (defaultLightPreset) {
            await workbench.setLighting({ preset: defaultLightPreset })
          }
          await podiumHost?.ready(workbench, graphics)
          if (podiumHost) {
            const asset = workbench.status().asset as { heroMesh?: unknown }
            podiumPicturePending = asset.heroMesh ? 'hero' : 'pieces'
          }
        }).catch((e: unknown) => { podiumHost?.failed(e); console.warn(`workbench boot: ${e instanceof Error ? e.message : String(e)}`) })
      }
      return workbench
    }).catch((e: unknown) => { podiumHost?.failed(e); console.warn(`workbench: ${e instanceof Error ? e.message : String(e)}`) })
    if (studioWanted) {
      const studioEntry = ['./studio', 'index.ts'].join('/')
      void wbReady.then(() => import(studioEntry)).then((m: { bootStudio: (o: { engine: unknown; canvas: HTMLCanvasElement }) => Promise<unknown> }) =>
        m.bootStudio({ engine: (globalThis as unknown as { engine: unknown }).engine, canvas }),
      ).then(() => { for (const ext of studioWaiting.splice(0)) registerStudio(ext) })
        .catch((e: unknown) => console.warn(`studio: ${e instanceof Error ? e.message : String(e)}`))
    }
  }
  // The portal (#264, portal.ts), an experiment: a second world like this one, marched into a window.
  // Made last, and the page goes on without it if it cannot be: nothing else waits on it.
  const gate = far && realm ? await import('./portal.ts').then(({ portal }) => portal({
    gpu, far, realms: realm, world, march, pose, began,
    make: () => {
      const w = new World(device, { ...world.options, workers: bounded(query.get('portalworkers'), world.options.workers, 1, 8, true) })
      if (FINE !== 1) { const up = w.update.bind(w); w.update = (e) => up(eyeFine(e)) }
      return w
    },
    // The other world's own marcher: made again, as this one's is, when that world comes to hold finer cells (#372).
    marcher: async (w) => { const m = await marcher(device, gpu.sceneFormat, w, true); w.onFine = () => void m.reshade((wgsl) => wgsl); return m },
    people: (m) => people(device, gpu.sceneFormat, m),
    residents: (look, taken) => query.get('people') === '0' ? () => [] : townsfolk(core, () => look()?.hour ?? 11, () => look()?.rain ?? 0, () => folkClock.now(), [], taken),
    light: (m, l) => { const s = sunOf(l?.hour !== undefined ? l.hour : ownLook.hour); m.light(s.sun, s.day, s.low, directOf(s.rawSun[1])); m.moon = moonFor(s.day, s.rawSun[1]) },
    pause: (on) => { paused = on },
    feet: () => me.feet,
    riding: (to) => { if (to) me.view = to; return me.view },
    kind: (x, y, z) => core.world_kind(x, y, z),
    ground: (x, z) => core.feet_at(x, z),
    notice: (text) => over.notice(text, 5000),
  })).catch((e: unknown) => { console.warn(`no portal: ${e instanceof Error ? e.message : String(e)}`); return null }) : null
  // P opens a window to the selected realm (from a realm: to home) and closes it; on a phone, a button.
  if (gate) {
    const { wheel } = await import('./wheel.ts')
    portalToggle = () => { void gate.toggle() }
    controls.always('KeyP', () => { void gate.toggle(); return true })
    const buttons = over.panel('realms')
    buttons.style.cssText = 'position:absolute;right:16px;top:64px;display:flex;flex-direction:column;gap:10px;pointer-events:auto'
    const button = document.createElement('button')
    button.type = 'button'; button.textContent = 'Portal'; button.title = 'Open or close a portal (P)'
    button.style.cssText = 'font:600 14px system-ui;padding:10px 14px;border-radius:999px;border:0;background:rgba(20,22,28,.72);color:#fff'
    button.onclick = () => void gate.toggle()
    // Shift+Tab shows the wheel of realms: picking one selects it and opens a window to it; its last entry makes a new realm from words.
    const ring = wheel({
      hud: over, input: controls, realms: realm!, canvas,
      lead: (id) => void gate.lead(id),
      create: beginRealm,
    })
    // Stepping in leaves the person free to walk: the line they typed the realm on is put away.
    enterRealm = (id) => { over.line.hide(); realm!.selected = id; void gate.lead(id) }
    // (Shift+Tab: Tab alone is the tool wheel's, play-hud.ts.)
    controls.always('Tab', (e) => { if (!e.shiftKey) return false; e.preventDefault(); void ring.toggle(); return true })
    const realmsButton = button.cloneNode() as HTMLButtonElement
    realmsButton.textContent = 'Realms'; realmsButton.title = 'Pick or make a realm (Shift+Tab)'
    realmsButton.onclick = () => void ring.toggle()
    // Shown on a desktop too, small in the corner: they say that there are keys for these. Not in a lobby (#526): a
    // door keeps realms for its admins (door.mjs `ROUTES`), who have the keys, and a visitor is shown nothing they
    // would only be refused; on a phone the two lay over the Charge key there.
    if (!joined) buttons.append(button, realmsButton)
    Object.assign((globalThis as unknown as { engine: object }).engine, { wheel: ring, enterRealm: (id: string) => enterRealm(id) })
  }
  portalDraw = gate ? (encoder, to, v, time, timing) => { gate.walk(); return gate.draw(encoder, to, v, flags, time, timing) } : null
  portalLights = gate ? (sink) => gate.emitLights(sink) : null
  Object.assign((globalThis as unknown as { engine: object }).engine, { portal: gate })

  if (flying) {
    // The flight is long and nobody touches the screen: ask that it stay on.
    try { await (navigator as Navigator & { wakeLock?: { request(kind: 'screen'): Promise<unknown> } }).wakeLock?.request('screen') } catch { report.notes.push('no wake lock') }
    if (!('wakeLock' in navigator)) report.notes.push('no wake lock here')
    report.base = await cadence()
    report.env.canvas = [canvas.width, canvas.height]
    await post('start')
    const { flight } = await import('./flight.ts')
    await flight({
      gpu: { ...gpu, format: gpu.sceneFormat }, world, march, pose, view, street, report, post,
      canvas: () => [canvas.width, canvas.height],
      pause: (on) => { paused = on },
      now: () => ({ frameMs, gpuMs, scale }),
      watch: (each) => { watchers.add(each); return () => watchers.delete(each) },
      say: (text) => { saying = text },
      // The flight measures breaking by itself, as it did before there was fire.
      blast: (radius) => blast(radius, false),
      falling: () => ({ settling: waiting > 0, dropping: loose() + lying.length + putting.length, pieces: fell.pieces, cells: fell.cells, ms: fell.ms, stepMs: fell.worstMs, most: fell.most }),
      breaks: query.get('breaks') !== '0',
      seconds: Number(query.get('seconds') ?? 40),
    })
    saying = 'Measured and sent. Fly where you like'
  }
}

main().catch(async (e: unknown) => {
  podiumHost?.failed(e)
  loading.fail()
  const text = e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)
  over.status(`This did not work here: ${text.split('\n')[0]}`)
  // A visitor to a realm run alone (#450) is told plainly, in the middle of the page, with what to do next (#81).
  if (LOCAL) {
    tell('error', { message: text.split('\n')[0] })
    const name = LOCAL.name
    if (/webgpu/i.test(text)) {
      const touch = navigator.maxTouchPoints > 0
      failCard({
        title: `${name} needs WebGPU`,
        lines: [
          `This browser doesn't offer WebGPU here, so ${name} can't be drawn.`,
          inApp() || touch ? 'Open this link in Safari or Chrome. Browsers inside apps, like X\'s, often leave WebGPU out.' : 'It opens in a recent Chrome, Edge or Safari.',
        ],
        keys: [{ label: 'Copy link', main: true, run: (k) => void copyLink(k) }],
        links: [{ label: 'zahynailo.dev', href: 'https://zahynailo.dev' }, { label: 'Voxelwright on GitHub', href: 'https://github.com/voxelwright/voxelwright' }],
      })
    } else {
      failCard({ title: `${name} couldn't open`, lines: ['Something went wrong while it was loading. Reloading often helps.'], keys: [{ label: 'Reload', main: true, run: () => location.reload() }] })
    }
  } else document.documentElement.dataset.failed = '1'
  console.error(e)
  report.notes.push(`failed: ${text}`)
  await post('error')
})
