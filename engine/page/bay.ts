// The Bay Area from data (#373): `?bay=1` makes the world the real place in place of the town, from the packs the
// page server holds (`/bay/<square>.bay`, baked by engine/bay/bake.py; the core's bay.rs reads them). Every core
// that makes or asks about the world (this page's, each maker of sectors, the mover) must hold the same packs
// before it is asked anything, so each opens its core through `open`.

import { place } from '../runtime/utm.ts'
export { place } from '../runtime/utm.ts'
import { createVelocityTracker, detectQualityTier, lookahead, parseTier, perfProfile, readTier, type BudgetTier, type Lookahead, type LookaheadParams, type PerfMode, type QualityTier, type VelocityTracker } from './perf-mode.ts'
import { isTouchOnlyInput, memoryTierOf, memoryTierToBudgetTier, type MemoryTier } from './auto-detect.ts'
import { LOCAL } from './local.ts'
import { setPackBudget } from './pack.ts'
import { save } from './save.ts'
import { setBrotliIdleMs } from './brotli.ts'
import { tileStore } from './tile-store.ts'
import { PHONE_MAX_WHEEL_PACKS, setWheelPackCacheCap } from './wheel-pack.ts'
import { BUDGETS, isIntegratedGpu, type Budget, type TierHints } from './bay/budgets.ts'
import { buildOf, createCoreCache } from './bay/compile.ts'
import { digest, type Core, type Ground, type Landmark, type StreamContext } from './bay/context.ts'
import { createManifestSource, type Source } from './bay/manifest.ts'
import { createNamesCache } from './bay/names.ts'
import { createStaticPacks } from './bay/packs.ts'
import { createPreparation } from './bay/prepare.ts'
import { createRequests } from './bay/requests.ts'
import { createResidency } from './bay/residency.ts'
import { createTally } from './bay/telemetry.ts'
import { createTiles } from './bay/tiles.ts'
import { createWorkerPort } from './bay/worker-port.ts'
import { createWorkers } from './bay/workers.ts'

export { BUDGETS, capCanvasSize, isIntegratedGpu, tierOf, type Budget, type TierHints } from './bay/budgets.ts'
export { untilCancelled, type Ground, type Landmark, type Level } from './bay/context.ts'
export { peelCollinearWireDuplicates, stripWireFixtures } from './bay/fixtures.ts'
export type { Source } from './bay/manifest.ts'
export { nearBox, type Names } from './bay/names.ts'
export { createPackReleaseGuard, type PackReleaseGuard, type StaticPackKind } from './bay/pack-release.ts'
export { streamLandmarksInto } from './bay/prepare.ts'
export { unpin, type Unheld } from './bay/residency.ts'

/** The squares baked first, whole: what `?bay=551.7_4183.5,550.7_4183.5` names, as the first slice was measured. */
const query = new URLSearchParams(globalThis.location?.search ?? '')
/** Analytic overhead catenary wires (#836): enabled by default; `?catenary=0` restores legacy voxel wire rods for A/B. */
export const CATENARY_WIRES_ON = query.get('catenary') !== '0'
/** Street lamps, stop signs and poles in their true shapes (#1450, street-furniture.ts): `?furniture=0` leaves them cells. */
export const FURNITURE_ON = query.get('furniture') !== '0'
/** Awnings, shop signs and ironwork as shapes and not cells (#2647): enabled by default; `?fittings=0` restores legacy cells for A/B. */
export const FITTINGS_ON = query.get('fittings') !== '0'
/** Realistic PBR street trees, palms, branches and concrete wells (#2647): enabled by default; `?treeMesh=0` restores voxel crowns for A/B. */
export const TREE_MESH_ON = query.get('treeMesh') !== '0'

/**
 * The ground of the world this page is a view of (`?shared=1`, `?realm=`): written into the page by the server that
 * keeps it, read before anything is made, so that the page draws the world its process walks in. Null where the
 * page is in no such world. A server that says nothing of its ground keeps the town.
 */
export const WORLD: Ground | null = typeof document === 'undefined' || !(query.has('shared') || query.has('realm')) ? null : (() => {
  const said = document.getElementById('ground')?.textContent
  return said ? (JSON.parse(said) as Ground) : { release: null, pointer: null, arrive: null }
})()
/** The release this page is pinned to itself (`?release=<digest>`), where it is one; else it takes the world's. */
const pinned = query.get('release')
/**
 * Why this page does not join the world (#526): its own pin is not the world's ground, and it would draw one city
 * and walk in another. In plain words, or null where it may join. The stream says the world's ground again first of
 * all (link.ts `GROUND`), in case it changed since the page was served.
 */
export const refusal = (world: Ground, mine: string | null): string | null => !mine || mine === world.release ? null
  : world.release ? `This page is pinned to San Francisco release ${mine.slice(0, 12)}, and this world holds release ${world.release.slice(0, 12)}. It has not joined: it would draw one city and walk in another. Open it without ?release= to take the world's.`
    : `This page is pinned to San Francisco release ${mine.slice(0, 12)}, and this world is the generated town, not a release. It has not joined: it would draw one place and walk in another.`
if (WORLD) {
  const why = refusal(WORLD, pinned && /^[0-9a-f]{64}$/.test(pinned) ? pinned : null)
  if (why) {
    const say = document.createElement('div')
    say.id = 'refused'
    say.style.cssText = 'position:fixed;inset:0;display:grid;place-items:center;padding:24px;font:500 17px/1.5 system-ui,sans-serif;color:#e8ecf1;background:#10141a;text-align:center;z-index:99'
    say.textContent = why
    document.body.append(say)
    throw new Error(why)
  }
}
// A world the page server keeps is the town, or the release its process holds: the world says which, never the
// address. A realm this page runs alone (local.ts) says which world it is in itself, where the address does not.
let asked = WORLD ? (WORLD.release ? '1' : null) : query.get('bay') ?? LOCAL?.world?.bay ?? null
/**
 * Where the packs are: beside the page's own folder (`/bay/` under the page server, `<site>/bay/` in a static
 * folder, #450), the same for the page and its workers, whose modules are all in page/.
 */
export const BASE = new URL('../bay/', import.meta.url).href
/** A file the build writes beside the packs (sf/build.mjs: marks.bin, junctions.bin), by name. */
export const bayFile = (name: string) => `${BASE}${name}`

/** Whether this context fetches its own tiles (a page, the world's process) or asks the page for them (a worker). */
let owns = typeof document !== 'undefined'

/**
 * `?bay=1`: the world comes in tiles as the eye moves (bay/tiles.py), so that it has no edge the page must hold:
 * each core holds the few tiles round what it is asked about and lets the rest go.
 */
export let STREAM = asked === '1' || asked === 'earth'
/** The squares this page's world is made from where they are held whole (`?bay=a,b`). */
export const SQUARES: readonly string[] = !asked || asked === '0' || STREAM ? [] : asked.split(',').filter((name) => /^[0-9._]+$/.test(name))
/** Whether this page's world is the Bay's at all. */
export let ON = STREAM || SQUARES.length > 0
/** Where on Earth the address says the page starts (`&ll=`): never in a world the server keeps, whose frame is its release's. */
const ll = WORLD ? null : query.get('ll')
/** `&ll=latitude,longitude` as two finite numbers on Earth, or null (#81: nothing else of the address reaches a worker's). */
export const llAsked = (said: string | null): [number, number] | null => {
  const v = said?.split(',').map((p) => (p.trim() === '' ? NaN : Number(p)))
  return v?.length === 2 && v.every(Number.isFinite) && Math.abs(v[0]) <= 90 && Math.abs(v[1]) <= 180 ? [v[0], v[1]] : null
}
const asked_ll = llAsked(ll)
/** Whether this worker was spawned by `share()` / `shareCore()` and expects the page's compiled `WebAssembly.Module`. */
const SHARED_WASM = query.get('wasm') === '1'
/** What a worker's address ends in, so that it opens its core as this page does and receives the page's compiled Wasm module. */
export const BAY = (() => {
  const parts: string[] = []
  if (STREAM) {
    parts.push(`bay=${encodeURIComponent(asked!)}`)
    if (asked_ll) parts.push(`ll=${encodeURIComponent(asked_ll.join(','))}`)
  } else if (SQUARES.length) {
    parts.push(`bay=${SQUARES.map(encodeURIComponent).join(',')}`)
  }
  if (ON && query.get('heroes') === '0') parts.push('heroes=0')
  parts.push('wasm=1')
  return `?${parts.join('&')}`
})()
/** Query string for standalone fine-core workers (`streetfaces.ts`) receiving the page's compiled Wasm module. */
export const WASM_SHARED_QUERY = '?wasm=1'

/** `&ll=latitude,longitude`: where on Earth the page starts; the Bay where it does not say. */
const there = STREAM && asked_ll ? place(asked_ll[0], asked_ll[1]) : null
/** The frame this page's cells are counted in, and where it starts in it (the Bay's own start where null). */
export const FRAME = LOCAL?.release ? '10n4250' : (there?.frame ?? '10n4250')
export const START: [number, number] | null = there ? [there.x, there.z] : WORLD?.release && WORLD.arrive ? [WORLD.arrive.at[0], WORLD.arrive.at[2]] : null
/** `?bay=earth`: nothing baked from lidar is used, only what is made from the planet's data. */
const BAKED = asked === '1' && FRAME === '10n4250'

/**
 * OS memory & streaming ceiling (`constrained | standard | large`, auto-detect.ts): unifies iOS and iPadOS WebKit
 * (both face the 2048 MB `WebContent` jetsam wall), Android phones / Playwright `PHONE_CONTEXT`, and `<= 4 GB`
 * devices under `'constrained'`, honoring `?tier=` at module load so import-time caches stay aligned.
 */
export const MEMORY_TIER: MemoryTier = typeof navigator === 'undefined'
  ? 'standard'
  : memoryTierOf({
      touch: navigator.maxTouchPoints ?? 0,
      shortSide: Math.min(globalThis.screen?.width ?? 1e4, globalThis.screen?.height ?? 1e4),
      ua: navigator.userAgent ?? '',
      hasUaData: 'userAgentData' in navigator,
      deviceMemory: (navigator as Navigator & { deviceMemory?: number }).deviceMemory,
      hardwareConcurrency: navigator.hardwareConcurrency,
      override: query.get('tier'),
    })
/** True only on touch-only phone screens without a fine pointer (keeps mouse/pointer-lock working on 4 GB laptops and iPad trackpads). */
export const TOUCH_ONLY: boolean = typeof navigator === 'undefined'
  ? false
  : isTouchOnlyInput({
      touch: navigator.maxTouchPoints ?? 0,
      shortSide: Math.min(globalThis.screen?.width ?? 1e4, globalThis.screen?.height ?? 1e4),
      finePointer: typeof matchMedia === 'function' ? matchMedia('(any-pointer: fine)').matches : false,
    })
export const TIER: 'phone' | 'tablet' | 'desktop' = MEMORY_TIER === 'constrained' ? 'phone' : 'desktop'
/** Numeric tier code passed to Rust `world_budget` (`0` desktop, `1` tablet, `2` phone/constrained, #255). */
export let TIER_CODE: 0 | 1 | 2 = TIER === 'phone' ? 2 : 0
/** Memory-safety device class (`'phone'` = 2 GB jetsam-safe ceilings for both iPhones and iPads; `'desktop'` = unconstrained). */
export let DEVICE: 'phone' | 'desktop' = TIER === 'phone' ? 'phone' : 'desktop'
export let BUDGET: Budget = BUDGETS[TIER]
export type { BudgetTier, MemoryTier, PerfMode, QualityTier }
export { detectQualityTier, memoryTierOf, memoryTierToBudgetTier }
/** `?tier=` (QA and tests): `phone`, `tablet`, `igpu`, `desktop`, `ultra`, `xr` or `auto`. */
export const TIER_OVERRIDE: string | null = query.get('tier')
/**
 * The budget a page runs on, in this order: the `?tier=` override (QA and tests), then the player's saved tier
 * (`readTier`, `writeTier`), then the hardware: the browser's class (`TIER`), lifted to `xr` inside an immersive session,
 * lifted to `ultra` on a desktop whose adapter is an RTX 4090-class card (named by `adapterInfo` or `gpu`, or `vramGiB` of
 * 20 or more; refused when `limits` says it cannot make a 16384 texture), or lowered to `igpu` on an integrated/software
 * desktop GPU (`isIntegratedGpu`), never on a phone or tablet. An explicit choice is taken as given, whatever the hardware.
 * A worker, or a page that has not asked the adapter yet, stays on its class.
 */
export function budgetTierFor(base: 'phone' | 'tablet' | 'desktop', hints: TierHints = {}): BudgetTier {
  const asked = parseTier(hints.override === undefined ? TIER_OVERRIDE : hints.override)
  if (asked && asked !== 'auto') return asked
  if (asked !== 'auto') {
    const kept = hints.saved === undefined ? readTier(save.prefs) : parseTier(hints.saved)
    if (kept && kept !== 'auto') return kept
  }
  if (hints.xr) return 'xr'
  if (base !== 'desktop') return base
  const name = [hints.adapterInfo?.description, hints.adapterInfo?.device, hints.gpu].filter(Boolean).join(' ')
  const capable = (hints.limits?.maxTextureDimension2D ?? 16384) >= 16384
  const big = /\brtx\s*(4090|5090|5080)\b|\b7900\s*xtx\b/i.test(name) || (hints.vramGiB ?? 0) >= 20
  if (big && capable) return 'ultra'
  if (isIntegratedGpu(hints)) return 'igpu'
  return 'desktop'
}
/** Updates the live `BUDGET` binding, `HOLD` caps, `TIER_CODE`/`DEVICE`, and pack cache budget once `budgetTierFor` resolves (#811).
 * Pass `keepMode = 'page'` in `mover.ts` so phone mover clamps its worker-side Bay LRU to `pageKeep` (`[4, 1, 0]`, #544). */
let workerKeepMode: 'worker' | 'page' = 'worker'
const clampWorkerKeep = (base: readonly number[]): number[] =>
  workerKeepMode === 'page' ? base.map((v, i) => Math.min(v, BUDGET.pageKeep[i] ?? v)) : [...base]
export function setBudgetTier(tier: BudgetTier, keepMode?: 'worker' | 'page'): Budget {
  BUDGET = BUDGETS[tier]
  TIER_CODE = tier === 'phone' ? 2 : tier === 'tablet' ? 1 : 0
  DEVICE = tier === 'phone' ? 'phone' : 'desktop'
  if (keepMode) workerKeepMode = keepMode
  setPackBudget(BUDGET.packCache, BUDGET.packBytes)
  setWheelPackCacheCap(tier === 'phone' ? PHONE_MAX_WHEEL_PACKS : Infinity)
  setBrotliIdleMs(tier === 'phone' ? 3000 : 0)
  // Cooked tiles' own cap and in-flight OPFS write queue cap (#1623, #2855): a phone's lower.
  tileStore.setCookedLimit((tier === 'phone' ? 128 : 192) * 1024 * 1024)
  tileStore.setPendingLimit((tier === 'phone' ? 16 : 64) * 1024 * 1024)
  HOLD.keep = [...BUDGET.keep]
  HOLD.pageKeep = [...BUDGET.pageKeep]
  HOLD.bytes = BUDGET.bytes
  worker.setKeep(BUDGET.keep)
  return BUDGET
}
/** What a tier's lookahead is asked for: the tier's seconds of travel, capped by its metres. */
export const lookaheadOf = (tier: BudgetTier): LookaheadParams => ({ seconds: BUDGETS[tier].lookaheadSeconds, maxM: BUDGETS[tier].lookaheadMaxM })
/**
 * The eye's prefetch centre for a moving eye (#651): shifted forward along the velocity (cells a second), so a car at 150 mph
 * streams the 400 m ahead of it and not the 400 m behind it. Standing or walking, it is the eye.
 */
export function streamCentre(x: number, z: number, vx: number, vz: number, tier: BudgetTier = DEVICE === 'phone' ? 'phone' : TIER): { x: number; z: number; ahead: Lookahead } {
  const ahead = lookahead(vx, vz, lookaheadOf(tier))
  return { x: x + ahead.dx, z: z + ahead.dz, ahead }
}
/** A velocity estimate for an eye (perf-mode.ts `createVelocityTracker`): feed it each frame, read the biased centre with `streamCentre`. */
export const trackEye = (): VelocityTracker => createVelocityTracker()
/** The quality/performance profile for a tier (`quality`: locked 30 fps and a calibrated shutter; `performance`: 60+ fps). */
export const profileOf = (tier: BudgetTier, mode: PerfMode) => perfProfile(tier, mode)
setPackBudget(BUDGET.packCache, BUDGET.packBytes)
setWheelPackCacheCap(DEVICE === 'phone' ? PHONE_MAX_WHEEL_PACKS : Infinity)
tileStore.setCookedLimit((DEVICE === 'phone' ? 128 : 192) * 1024 * 1024)
tileStore.setPendingLimit((DEVICE === 'phone' ? 16 : 64) * 1024 * 1024)
export const HOLD: { keep: number[]; pageKeep: number[]; bytes: number } = { keep: [...BUDGET.keep], pageKeep: [...BUDGET.pageKeep], bytes: BUDGET.bytes }

/** How many squares' names `whereabouts` keeps (#81, #255): tier-budgeted so a drive across the city does not hold all 155. */
export const NAMES_KEPT = BUDGET.namesKept

/** The exact module used for a shared page and its initial workers. The stream
 * confirms this snapshot on join, or advertises a newer one if a swap raced boot. */
export let bootCoreURL: string | undefined
export let bootCoreModule: WebAssembly.Module | undefined

// Each page, worker, or server import gets independent queues, caches and promises.
// Read the live bindings through getters so a later hold() or tier change reaches every consumer.
const env: StreamContext = {
  BASE, FRAME, HOLD, WORLD, SQUARES, CATENARY_WIRES_ON, WASM_SHARED_QUERY,
  get owns() { return owns },
  get ON() { return ON },
  get STREAM() { return STREAM },
  get DEVICE() { return DEVICE },
}
/** The cores this context opened: what they hold is reported to the page (`memory`). */
const opened: Core[] = []
const bridgesWait = new WeakMap<object, Promise<void>>()
/** Resolves once deferred `bridges.bin` installation has settled for `core`, independent of `kerbs.bin` (#1115). */
const bridgesReady = (core: object): Promise<void> => bridgesWait.get(core) ?? Promise.resolve()
const requests = createRequests()
const { readTimed } = requests
const manifest = createManifestSource(env, requests, pinned, BAKED)
const worker = createWorkerPort(env, opened, clampWorkerKeep)
const cache = createCoreCache(env, requests, () => packs.mayRequire())
const packs = createStaticPacks(env, requests, worker, manifest.where)
export const tally = createTally()
const tiles = createTiles(env, requests, manifest, worker, cache, packs, tally, streamCentre)
const { tileCache, fixtures } = tiles
const residency = createResidency(env, manifest, worker, cache, tiles, tally, opened, bridgesReady, packs)
const preparation = createPreparation(env, packs, residency, tiles, opened, bridgesWait, query)
const workers = createWorkers(env, cache, manifest, packs, tiles, opened, {
  get url() { return bootCoreURL },
  get module() { return bootCoreModule },
})

export const { setFetchTimeout } = requests
export const { where, water, lists, keepRaceCorridor, releasePointer, offlineTier } = manifest
export const { levels } = worker
export const { compileCore, compiledCore, shareCore } = cache
export const { heroes, marks, mapData, placesData, releasePlacesData, setRulesPack, ownRules, streamedRules, rulesName } = packs
/** Whether this city's buildings are generated, which its rules tell as they come: every core then holds them all (28 MB). */
export const generatedCity = (): boolean => packs.generated
export const { recordBreadcrumb, isBreadcrumbTile, clearBreadcrumbs } = tileCache
export const { streetLamps, loadWireSpans, overheadWiresRevision, overheadWires, overheadMasts } = fixtures
export const { listed, setTileArrived, tile, warm, clearCorridor } = tiles
export const {
  setTaken, owning, owned, need, ground, preloadGround, withGroundAt, releaseMakerTiles,
  holds, forget, shares, holding, dropped,
} = residency
export const { prepare, surveyReady, applyPlacePacks } = preparation
export const { share, end, workerBuilds, workerBuild, silent, memory } = workers
export const { loadNames, forgetNames, forgetFar } = createNamesCache(requests, NAMES_KEPT)

/** Every core this page has run its world on, by address, and the digest of each once asked for. */
const ran = new Map<string, Promise<string | null> | null>()
/** Says the page's world runs on the core at `url` from here on: at boot, and when a live one takes its place (tools-api.ts `createRecore`). */
export const runsOn = (url: string) => { if (!ran.has(url)) ran.set(url, null) }
/** What the core at an address is: its name where the server names it so, else its bytes read again (an immutable file on a built site). */
const coreDigest = (url: string): Promise<string | null> => {
  const named = buildOf(url)
  if (named !== 'other') return Promise.resolve(named)
  const asked = ran.get(url) ?? readTimed(url, async r => { if (!r.ok) throw new Error(`${url}: ${r.status}`); return digest(await r.arrayBuffer()) }, requests.fetchTimeout, fetch)
  ran.set(url, asked)
  asked.catch(() => ran.set(url, null))
  return asked
}
/**
 * The release saved edits belong to (packs.ts `buildingRelease`), or null. Its digest names the core as well, so it
 * rejects where this page's world has ever run on another one: a server's own, a live reload's, or a newer page's over
 * an older installed city.
 */
export async function buildingRelease(): Promise<string | null> {
  const release = await packs.buildingRelease()
  if (release === null) return null
  const { buildingCore } = await where()
  const cores = await Promise.all([...ran.keys()].map(coreDigest))
  if (!cores.length || cores.some(c => c !== buildingCore)) throw new Error('This page does not run the engine core this city was built with, so its edits belong to no release. Open the city from its own build to use snapshots.')
  return release
}
/** Refuses to put another core under a page whose buildings are bound to a release. Nothing is asked of an ordinary city. */
export function keepsCore(): undefined | Promise<void> {
  if (!packs.mayRequire()) return
  return where().then(({ buildingCore }) => {
    if (buildingCore) throw new Error("This city's buildings are bound to its release, so its engine core cannot be replaced. Nothing was changed. Build the city again with the new core.")
  })
}

/**
 * A city with rebuilt buildings is played on a core its release names, or not at all (#2580): the one its own pages came
 * with, or its servers'. Told by the bytes that were compiled, whatever their address says, before a core is made of
 * them. An ordinary city is not asked.
 */
async function builtFor(url: string): Promise<void> {
  if (!packs.mayRequire()) return
  await compileCore(url)
  const { buildingCore, buildingServerCore } = await where()
  if (!buildingCore) return
  const runs = await cache.compiledFrom(url)
  if (!runs || (runs !== buildingCore && runs !== buildingServerCore)) throw new Error(`This city's buildings were built with engine core ${buildingCore.slice(0, 12)}, and this page has ${runs ? runs.slice(0, 12) : 'one it cannot check'}. Load the page again, or open the city from its own build.`)
}

export async function openPageCore<T>(stock: string): Promise<T> {
  packs.prefetch()
  if (!WORLD?.core) {
    // One dropped connection is no reason for the page to fail: tiles and packs are asked for again too.
    for (let left = 2; left > 0; left--) {
      try { await compileCore(stock); break } catch (err) {
        console.warn(`the engine core did not load, asking again: ${(err as Error).message}`)
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
    await builtFor(stock)
    runsOn(stock)
    return open<T>(stock, { deferSurvey: true })
  }
  let url = `/page/core.wasm?v=${WORLD.core}`
  try {
    await compileCore(url)
  } catch (err) {
    // The server can retire the build between serving the HTML and the Wasm.
    // Refresh the pin once, never falling through to the next file on disk.
    const realm = query.get('realm')
    const base = realm === null ? '/world' : `/realm/${encodeURIComponent(realm)}/world`
    const { core } = await readTimed(`${base}/ground`, async response => {
      if (!response.ok) throw err
      return await response.json() as Ground
    }).catch(() => { throw err })
    if (!core || core === WORLD.core || !/^[0-9a-f]{64}$/.test(core)) throw err
    url = `/page/core.wasm?v=${core}`
  }
  await builtFor(url)
  const instance = await open<T>(url, { deferSurvey: true })
  cache.setStockURL(stock)
  bootCoreModule = await compileCore(url)
  bootCoreURL = url
  runsOn(url)
  return instance
}

export interface OpenOptions {
  signal?: AbortSignal
  /** Pre-compiled module to instantiate directly (zero fetch, zero compile). */
  module?: WebAssembly.Module
  /** On the page, skip awaiting `kerbs.bin` and `bridges.bin` during `open()`; overlap them with GPU/worker boot and await `surveyReady(core)` before ground queries. */
  deferSurvey?: boolean
  /** Force fetching `url` on a worker (e.g. `{ core: url }` hot-swap without a pre-compiled module). */
  fresh?: boolean
}

let openGeneration = 0
const { portReady, wasmReady } = worker
const { instantiateFromUrl, tileBuild } = cache
/** A core from its address (or pre-compiled module), holding the Bay's packs where the page asked for the Bay. */
export async function open<T>(url: string, opts?: OpenOptions): Promise<T> {
  if (owns || !SHARED_WASM) return openInstance<T>(url, opts)
  // A receipt from the page only confirms dispatch. Report the module the
  // worker actually prepared, and ignore any superseded open still in flight.
  const generation = ++openGeneration
  let build = 'failed'
  try {
    const instance = await openInstance<T>(url, opts)
    build = opts?.module || opts?.fresh ? buildOf(url) : worker.initialBuild
    return instance
  } finally {
    void portReady.then(p => { if (generation === openGeneration) p.postMessage({ build }) })
  }
}

async function openInstance<T>(url: string, opts?: OpenOptions): Promise<T> {
  let core: Core
  if (opts?.module) {
    core = (await WebAssembly.instantiate(opts.module, {})).exports as unknown as Core
  } else if (!owns && SHARED_WASM && !opts?.fresh) {
    const mod = await wasmReady
    core = mod
      ? (await WebAssembly.instantiate(mod, {})).exports as unknown as Core
      : await instantiateFromUrl(url)
  } else {
    core = await instantiateFromUrl(url)
  }
  // Workers report the build of the specific instance requesting a tile,
  // since a candidate and the live core can both be reading the same port.
  let consumer = buildOf(url)
  if (!owns && SHARED_WASM && !opts?.module && !opts?.fresh) consumer = worker.initialBuild
  else if (owns && cache.cookBuild && cache.usesCookModule(url, opts?.module)) consumer = cache.cookBuild
  tileBuild.set(core, consumer)
  return prepare<T>(core, opts)
}

/**
 * The world's process holds San Francisco (#526): from here on this context reads the release at `pointer` itself,
 * through `read` (files on disk, or an address's copies kept on disk), as a page does, with every check a page makes;
 * holds no tile bytes beside its core's; and lets go by time (`forget`), not by count. `heroes` and `squares` are the
 * landmarks and the squares the road's marks cover, the same the server gives its pages.
 */
export async function hold(o: {
  pointer: string
  read: typeof requests.read
  passed?: (url: string, body: ArrayBuffer) => void
  heroes: Landmark[]
  /** Their file, which a release with rebuilt buildings names by digest, as it does every pack here. */
  heroesFile?: ArrayBuffer | null
  squares: ArrayBuffer | null
  kerbs?: ArrayBuffer | null
  bridges?: ArrayBuffer | null
  landmarks?: ArrayBuffer | null
  tunnels?: ArrayBuffer | null
  rules?: ArrayBuffer | null
  taken?: (core: object, x0: number, z0: number, size: number) => void
  most?: number
}): Promise<Source> {
  // A server asks for a tile once, then lets it rest after a miss (world.mjs).
  requests.useServer(o.read, o.passed)
  owns = true
  residency.useServer(o.taken, o.most)
  tiles.clearVerified()
  asked = '1'; STREAM = true; ON = true
  Object.assign(HOLD, { keep: [Infinity, Infinity, Infinity], pageKeep: [Infinity, Infinity, Infinity], bytes: 0 })
  const s = await manifest.useRelease(o.pointer)
  await packs.useServerPacks(o, s.buildingRules, s.buildingInputs)
  worker.setLevels(s.levels)
  return s
}

/** Has a core hold the finest tiles round someone, for what is asked of the ground underfoot: what the page needs before its first picture. */
export const underfoot = (core: object, x: number, z: number): Promise<boolean> => {
  // On phones, ±100 m (+9.6 m reach = 219.2 m < 250 m tile) guarantees <= 2x2 = 4 L0 tiles (never 3x3 = 9, #544).
  const r = DEVICE === 'phone' ? 1000 : 2000
  return need(core, x - r, z - r, x + r, z + r, 1)
}

const ahead = (x: number, z: number, velocity: readonly [number, number]): [number, number] => { const c = streamCentre(x, z, velocity[0], velocity[1]); return [c.x, c.z] }
/** Has a core that is asked about the world round someone hold it: every cell near, coarser the further out. With a `velocity` (cells a second) round the eye and, when it is fast, round the place it is heading for too (#651). */
export const near = (core: object, x: number, z: number, within?: number, velocity?: readonly [number, number]): Promise<boolean> =>
  velocity && streamCentre(x, z, velocity[0], velocity[1]).ahead.metres > 0
    ? Promise.all([near(core, x, z, within), near(core, ...ahead(x, z, velocity), within)]).then((w) => w.every(Boolean))
    : DEVICE === 'phone'
    ? Promise.all([need(core, x - 1000, z - 1000, x + 1000, z + 1000, 1, within), need(core, x - 1000, z - 1000, x + 1000, z + 1000, 16, within)]).then((w) => w.every(Boolean))
    : Promise.all([need(core, x - 2000, z - 2000, x + 2000, z + 2000, 1, within), need(core, x - 4000, z - 4000, x + 4000, z + 4000, 16, within), need(core, x - 8000, z - 8000, x + 8000, z + 8000, 32, within)]).then((w) => w.every(Boolean))
