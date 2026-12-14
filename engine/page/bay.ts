import { place } from '../runtime/utm.ts'
export { place } from '../runtime/utm.ts'
// The Bay Area from data (#373): `?bay=1` makes the world the real place in place of the town, from the packs the
// page server holds (`/bay/<square>.bay`, baked by engine/bay/bake.py; the core's bay.rs reads them). Every core
// that makes or asks about the world (this page's, each maker of sectors, the mover) must hold the same packs
// before it is asked anything, so each opens its core through `open`.
import { createVelocityTracker, detectQualityTier, lookahead, parseTier, perfProfile, readTier, type BudgetTier, type Lookahead, type LookaheadParams, type PerfMode, type QualityTier, type VelocityTracker } from './perf-mode.ts'
import { isTouchOnlyInput, memoryTierOf, memoryTierToBudgetTier, type MemoryTier } from './auto-detect.ts'
import { releaseCredits } from './release-credits.ts'
import { LOCAL } from './local.ts'
import type { StreamHint } from './road-stream.ts'
import { streamPackName } from './stream-packs.ts'
import { PACKS_ENABLED, readPackedBytes, readPackedJson, setPackBudget, squarePackName } from './pack.ts'
import { installMarks, MAX_MARK_BYTES, releaseBuffer, wasmView } from './wasm.ts'
import { HELD, streamHeld } from './stream-probe.ts'
import { save } from './save.ts'
import { STYLE, STYLE_C } from './style.ts'
import { setBrotliIdleMs } from './brotli.ts'
import { sha256, tileStore } from './tile-store.ts'
import { readStored, saveStored, fetchStored, WIRE_HEADER } from './stored.ts'
import { keepCorridor, streamBusy, type Manifest as KeptManifest, type WireSizes } from './offline.ts'
import { BreadcrumbTrail, BREADCRUMB_TTL_MS } from './stream-traversal.ts'
import { PHONE_MAX_WHEEL_PACKS, setWheelPackCacheCap } from './wheel-pack.ts'

/** The squares baked first, whole: what `?bay=551.7_4183.5,550.7_4183.5` names, as the first slice was measured. */
const query = new URLSearchParams(globalThis.location?.search ?? '')
/** Analytic overhead catenary wires (#836): enabled by default; `?catenary=0` restores legacy voxel wire rods for A/B. */
export const CATENARY_WIRES_ON = query.get('catenary') !== '0'
/** Street lamps, stop signs and poles in their true shapes (#1450, street-furniture.ts): `?furniture=0` leaves them cells. */
export const FURNITURE_ON = query.get('furniture') !== '0'

/**
 * What a world the page server keeps says of its ground (#526, serve.mjs `--release`): the release it holds (its
 * digest, sf/release.md), where the page reads its pointer, and where one arrives; or `release: null`, the generated
 * town. Its process (world.mjs) holds the same tiles as every core of a page in it, from the same pin.
 */
export interface Ground { core?: string; release: string | null; pointer: string | null; arrive: { at: [number, number, number]; yaw: number; pitch: number } | null }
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
/**
 * How this context reads what a release names (sf/release.md): `fetch` in a page. The world's process (world.mjs,
 * `hold`) reads files on disk and an address's copies kept on disk with the same calls, through this.
 */
let get: (url: string | URL, init?: RequestInit) => Promise<Response> = fetchStored
/** Told of each object of a release that came and passed its checks (the world's process keeps an address's on disk). */
let passed: (url: string, body: ArrayBuffer) => void = () => {}
/** Whether this context fetches its own tiles (a page, the world's process) or asks the page for them (a worker). */
let owns = typeof document !== 'undefined'
/** How often a tile that does not come is asked for again, how long is waited before the first time again (doubled each time), and how long one attempt may hang before aborting (ms). */
let tries = 3, wait = 1000, fetchTimeout = 12_000
/** Sets the per-attempt tile fetch timeout (ms), for checks. */
export const setFetchTimeout = (ms: number) => { fetchTimeout = ms }
/** Told that a core has taken a tile, by where it starts and how wide it is (the world's process has its solver make again what it kept of the cells there). */
let taken: (core: object, x0: number, z0: number, size: number) => void = () => {}
/** Registers a callback invoked when a core ingests a streamed Bay tile (`ground`), so callers (e.g. `mover.ts`) can regrow cached cells there (#398). */
export function setTaken(fn: (core: object, x0: number, z0: number, size: number) => void): void { taken = fn }
/** Told that a streamed Bay tile finished fetching on the page, so `World` can wake overlapping `lacking` columns immediately. */
let tileArrived: (level: number, x0: number, z0: number, size: number) => void = () => {}
/** Registers a callback invoked whenever a Bay tile finishes fetching and enters `bytesHeld` on the page. */
export function setTileArrived(fn: (level: number, x0: number, z0: number, size: number) => void): void { tileArrived = fn }
/** Where tiles that did not come are not asked for again until a while has passed (the world's process, `hold`): by `level/key`, until when (Infinity: still on its way after it was given up on). */
const resting = new Map<string, number>()
/** How long each tile that did not come rests next time: doubled each time it fails again, up to a minute. */
const restFor = new Map<string, number>()
let rest = 0
/**
 * The most tiles a core may hold beyond its own ground (`owning`; the world's process, `hold`): past it the least
 * lately wanted that nothing waits on and that is nobody's own is let go, or what is asked is refused.
 */
let most = Infinity
/** The finest tiles each core holds as someone's own ground (the world's process: where people are, and the arrival): never counted against `most`, never let go. */
const own = new WeakMap<object, Set<string>>()
/** Says which finest tiles are a core's own ground from now on: the tiles boxes of cells ([x0, z0, x1, z1]) need. */
export function owning(core: object, boxes: number[][]): void {
  const size = (toldLevels[0] ?? LEVELS[0]).size, keys = new Set<string>()
  for (const b of boxes) for (const { key } of keysOf(b[0], b[1], b[2], b[3], 0, size)) keys.add(key)
  own.set(core, keys)
}
/** Whether every finest tile a box needs is a core's own ground. */
export function owned(core: object, x0: number, z0: number, x1: number, z1: number): boolean {
  const keys = own.get(core), size = (toldLevels[0] ?? LEVELS[0]).size
  return !!keys && keysOf(x0, z0, x1, z1, 0, size).every(({ key }) => keys.has(key))
}
/** Why the ground was not had: on its way too long, resting after it failed, failed now, or more than a core may hold. */
export type Unheld = 'slow' | 'resting' | 'failed' | 'full'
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
  parts.push(`style=${STYLE}`)
  parts.push('wasm=1')
  return `?${parts.join('&')}`
})()
/** Query string for standalone fine-core workers (`streetfaces.ts`, `robotaxi-maker.ts`) receiving the page's compiled Wasm module. */
export const WASM_SHARED_QUERY = '?wasm=1'

/** `&ll=latitude,longitude`: where on Earth the page starts; the Bay where it does not say. */
const there = STREAM && asked_ll ? place(asked_ll[0], asked_ll[1]) : null
/** The frame this page's cells are counted in, and where it starts in it (the Bay's own start where null). */
export const FRAME = LOCAL?.release ? '10n4250' : (there?.frame ?? '10n4250')
export const START: [number, number] | null = there ? [there.x, there.z] : WORLD?.release && WORLD.arrive ? [WORLD.arrive.at[0], WORLD.arrive.at[2]] : null
/** `?bay=earth`: nothing baked from lidar is used, only what is made from the planet's data. */
const BAKED = asked === '1' && FRAME === '10n4250'

import type { CoreSubset } from './core-abi.d.ts'

type Core = CoreSubset<
  | 'bay_room' | 'bay_load' | 'bay_load_staged' | 'bay_marks' | 'bay_begin'
  | 'bay_drop' | 'bay_hero' | 'bay_landmarks' | 'bay_style',
  'bay_cook' | 'bay_cooked' | 'bay_kerbs' | 'bay_bridges' | 'bay_trim_lean'
  | 'world_landmark_load' | 'world_tunnel_load' | 'world_rules_load'
>

/** A level of the tiles: `size` cells a side, with a ground sample every `gstep`. */
export interface Level { size: number; gstep: number }
// Nothing baked on this machine: every tile is the planet's.
const LEVELS: Level[] = [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }]

// ── Where the tiles come from (#450) ───────────────────────────────────────
// One owner for it: the page. Workers never fetch a tile; they ask the page (`ask` below), which fetches each tile
// once and hands its bytes to every core that wants it. Before this each core fetched its own: 3.2 requests for
// every tile before the park was whole.
//
// Two places tiles come from:
//   - a release (sf/release.md): a realm run alone names its pointer (`release` in its record). The page reads the
//     pointer once, checks the manifest against the pointer's hash, and from then on asks only for what that one
//     manifest lists, until it is loaded again. A key in its `sea` list, or one it does not list, is open water and
//     takes no request. A listed tile that does not come is a load error, never water.
//   - the page server (`?bay=1` under serve.mjs): the baked tiles its index lists, else the planet's tile, made on
//     asking (bay/earth.py). A 404 there is a place nobody made, and sea.
/** A tile's record in a release manifest. */
interface Record { path: string; bytes: number; sha256: string }
interface Manifest { version: number; frame: string; far?: object; levels: (Level & { level: number; tiles: { [key: string]: Record }; sea: string[] })[]; names: { [square: string]: Record }; credits: string[] }
/** What the page knows of where tiles are: their levels, how to find one, the squares' names and whose data it is. */
export interface Source {
  levels: Level[]
  /** A tile's address and what it must be, or null where it is water and nothing is asked. */
  find(level: number, key: string): { url: string; level?: number; pack?: string; member?: string; bytes?: number; sha256?: string; listed: boolean } | null
  names: { square: string; url: string; bytes?: number; sha256?: string }[]
  credits: string[] | null
  /** The release this page is pinned to, and its manifest's address (far.ts reads its `far` from it), or null under the page server. */
  release: string | null
  manifest: string | null
  /** Whether the release holds a far model (its manifest's `far`). */
  far: boolean
  /** Parsed `manifest.far` listing from the release manifest so `far.ts` skips a duplicate 800 KB fetch/parse. */
  farListing: unknown | null
  /** Whether the manifest's hash was checked (crypto.subtle is only in secure contexts: https and localhost). */
  checked: boolean
  /** Whether the release lists a tile (its level, `tx_tz`): land it holds, not sea and not past its edge. Under the page server, never. */
  lists(level: number, key: string): boolean
  /** An object the release lists anywhere in its manifest (a tile, names, the far model's, street life's), by its path there: where it is and what it must be. Null for anything it does not list. */
  record(path: string): { url: string; bytes: number; sha256: string; listed: true } | null
}
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((v) => v.toString(16).padStart(2, '0')).join('')
const digest = async (b: ArrayBuffer): Promise<string | null> => (globalThis.crypto?.subtle ? hex(await crypto.subtle.digest('SHA-256', b)) : null)

/**
 * A fetch and the read of its body under one time limit (#330): `fetchTimed`'s ends when the headers come, and a body
 * that then stalls held whatever waited on it for good (`share`'s metadata, so a worker never got its tiles' port).
 */
async function readTimed<T>(url: string | URL, read: (r: Response) => Promise<T> | T, ms = fetchTimeout, request = fetchStored): Promise<T> {
  if (!(ms > 0 && Number.isFinite(ms)) || typeof AbortController !== 'function') return read(await request(url))
  const ac = new AbortController()
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { const err = new Error('fetch timeout'); ac.abort(err); reject(err) }, ms)
    request(url, { signal: ac.signal }).then(read).then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

async function readReleasedBytes(url: URL, init?: RequestInit): Promise<ArrayBuffer> {
  for (let again = 0; ; again++) {
    const ac = typeof AbortController === 'function' ? new AbortController() : null
    let timedOut = false
    let onAbort: (() => void) | null = null
    const timer = ac && fetchTimeout > 0 && Number.isFinite(fetchTimeout)
      ? setTimeout(() => { timedOut = true; ac.abort(new Error('release fetch timeout')) }, fetchTimeout)
      : null
    let answer: Response | null = null
    try {
      const req = get(url, ac ? { ...init, signal: ac.signal } : init)
      answer = await (ac
        ? Promise.race([req, new Promise<never>((_, rej) => { onAbort = () => rej(new Error('release fetch timeout')); ac.signal.addEventListener('abort', onAbort, { once: true }) })])
        : req)
      if (answer?.ok) {
        const read = answer.arrayBuffer()
        return await (ac
          ? Promise.race([read, new Promise<never>((_, rej) => { if (ac.signal.aborted) rej(new Error('release fetch timeout')); else ac.signal.addEventListener('abort', () => rej(new Error('release fetch timeout')), { once: true }) })])
          : read)
      }
      if (answer && answer.status >= 400 && answer.status < 500 && answer.status !== 408 && answer.status !== 429) {
        throw new Error(`${url.pathname}: ${answer.status}`)
      }
    } catch (e) {
      if (answer && answer.status >= 400 && answer.status < 500 && answer.status !== 408 && answer.status !== 429) throw e
      if (again >= tries) throw (timedOut ? new Error(`${url.pathname}: timeout`) : e instanceof Error ? e : new Error(String(e)))
    } finally {
      if (timer !== null) clearTimeout(timer)
      if (ac && onAbort) ac.signal.removeEventListener('abort', onAbort)
    }
    if (again >= tries) throw new Error(`${url.pathname}: ${timedOut ? 'timeout' : answer ? answer.status : 'no answer'}`)
    await pause(wait * 2 ** again)
  }
}

/** The verified release this page reads, for keeping a race's corridor (offline.ts). */
let kept: { manifest: KeptManifest; release: string; base: URL } | null = null
let wireSizes: Promise<WireSizes | null> | null = null
/**
 * Keeps every object a lap along `line` (x, z cells) can ask for in the content-addressed store (#1623), so the laps
 * make no requests: resolves when terrain and the coarse far model are kept, the countdown's wait, and keeps the finer
 * far bands near the line after. Resolves with how many came over the network; nothing to do (no
 * verified release, no store) resolves with 0. A failure is the caller's: the race still runs from the network.
 */
export async function keepRaceCorridor(line: ArrayLike<number>, signal?: AbortSignal): Promise<{ fetched: number; objects: number; wireBytes: number }> {
  await where().catch(() => null)
  const at = kept
  if (!at || !tileStore.enabled || get !== fetchStored) return { fetched: 0, objects: 0, wireBytes: 0 }
  const wire = await (wireSizes ??= fetch(new URL('wire.json', at.base)).then(r => r.ok ? r.json() as Promise<WireSizes> : null).catch(() => null))
  const done = await keepCorridor(at.manifest, at.release, at.base, offlineTier(), line, { signal, wire: wire?.version === 1 ? wire : null })
  // The far model's finer bands near the line follow while the race runs, behind play's own requests.
  done.detail.catch(() => {})
  return { fetched: done.fetched, objects: done.plan.objects.length, wireBytes: done.plan.wireBytes }
}
async function released(pointer: URL, inlined?: { version: number; release: string; manifest: string } | null): Promise<Source> {
  // Use build-inlined release pointer when present to save a full RTT before fetching manifest.json;
  // still revalidate current.json lazily in the background so the service worker prunes old releases.
  let at: { version: number; release: string; manifest: string }
  if (inlined && inlined.version === 1 && /^[0-9a-f]{64}$/.test(inlined.release) && typeof inlined.manifest === 'string') {
    at = inlined
    if (typeof document !== 'undefined') {
      setTimeout(() => { void get(pointer, { cache: 'no-cache' }).catch(() => {}) }, 2500)
    }
  } else {
    // Asked once a page load, past any cache: the pointer is the one file that changes between releases.
    const pBytes = await readReleasedBytes(pointer, { cache: 'no-cache' })
    at = JSON.parse(new TextDecoder().decode(pBytes)) as { version: number; release: string; manifest: string }
  }
  if (at.version !== 1 || !/^[0-9a-f]{64}$/.test(at.release)) throw new Error(`${pointer.pathname} is not a release pointer this page reads`)
  const where = new URL(at.manifest, pointer), bytes = await readReleasedBytes(where), sum = await digest(bytes)
  if (sum !== null && sum !== at.release) throw new Error(`the manifest is not release ${at.release.slice(0, 12)}`)
  if (sum !== null) passed(where.href, bytes)
  const manifest = JSON.parse(new TextDecoder().decode(bytes)) as Manifest
  if (manifest.version !== 1) throw new Error(`manifest version ${manifest.version}: this page reads 1`)
  if (manifest.frame !== FRAME) throw new Error(`the release is in frame ${manifest.frame}, the page in ${FRAME}`)
  const levels = [...manifest.levels].sort((a, b) => a.level - b.level), sea = levels.map((l) => new Set(l.sea)), listed = records(manifest)
  if (sum) kept = { manifest: manifest as unknown as KeptManifest, release: sum, base: where }
  if (sum && tileStore.enabled && get === fetchStored) {
    setTimeout(() => void tileStore.remember(sum, [
      ...Array.from(listed.values(), r => r.sha256), ...Object.values(LOCAL?.packs?.hashes ?? {}),
    ], pinned === sum), 1500)
  }
  return {
    levels: levels.map(({ size, gstep }) => ({ size, gstep })),
    // Water, in the sea list or past what the release holds: nothing is asked.
    lists: (level, key) => !!levels[level]?.tiles[key],
    find: (level, key) => {
      const r = levels[level]?.tiles[key]
      if (!r) {
        if (sea[level]?.has(key)) seaKeys++
        else unlisted++
        return null
      }
      const packs = LOCAL?.packs
      let pack: string | undefined
      if (level === 0 && PACKS_ENABLED && packs?.bay0 && get === fetchStored) {
        const [x, z] = key.split('_').map(Number)
        pack = new URL((packs.dir ?? 'packs/') + streamPackName('bay0', x, z, packs.bay0), where).href
      }
      return { level, pack, member: r.path, url: new URL(r.path, where).href, bytes: r.bytes, sha256: r.sha256, listed: true }
    },
    names: Object.entries(manifest.names).map(([square, r]) => ({ square, url: new URL(r.path, where).href, bytes: r.bytes, sha256: r.sha256 })),
    credits: releaseCredits(at.release, manifest.credits),
    release: at.release,
    manifest: where.href,
    far: !!manifest.far,
    farListing: manifest.far ?? null,
    checked: sum !== null,
    record: (path) => { const r = listed.get(path); return r ? { url: new URL(r.path, where).href, bytes: r.bytes, sha256: r.sha256, listed: true } : null },
  }
}
/** Every object record in a manifest, wherever it is (sf/release.md: each has a relative `path`, its `bytes` and `sha256`), by path. */
function records(of: unknown, into = new Map<string, Record>()): Map<string, Record> {
  if (Array.isArray(of)) for (const v of of) records(v, into)
  else if (of && typeof of === 'object') {
    const r = of as Partial<Record>
    if (typeof r.path === 'string' && typeof r.bytes === 'number' && typeof r.sha256 === 'string') into.set(r.path, r as Record)
    else for (const v of Object.values(of)) records(v, into)
  }
  return into
}
async function served(): Promise<Source> {
  const i = await readTimed(`${BASE}tiles/index.json`, (r) => (r.ok ? r.json() : { levels: LEVELS, tiles: [[], [], []], squares: [] })) as { levels: Level[]; tiles: [number, number][][]; squares: string[]; hashes?: { [key: string]: string }[] }
  const has = i.tiles.map((l) => new Set(BAKED ? l.map(([x, z]) => `${x}_${z}`) : []))
  const hashes = Array.isArray(i.hashes) ? i.hashes : null
  const sha = (level: number, key: string): string | undefined => {
    const h = hashes?.[level]?.[key]
    return typeof h === 'string' && /^[a-f0-9]{64}$/.test(h) ? h : undefined
  }
  return {
    levels: i.levels,
    lists: () => false,
    find: (level, key) => {
      const baked = has[level]?.has(key)
      const h = baked ? sha(level, key) : undefined
      return {
        level,
        url: baked ? `${BASE}tiles/${level}/${key}.bay` : `${BASE}earth/${FRAME}/${level}/${key}.bay`,
        ...(h ? { sha256: h } : {}),
        listed: false,
      }
    },
    names: (BAKED ? i.squares : []).map((square) => ({ square, url: `${BASE}${square}.json` })),
    credits: null,
    release: null,
    manifest: null,
    far: false,
    farListing: null,
    checked: Boolean(hashes && globalThis.crypto?.subtle),
    record: () => null,
  }
}
let source: Promise<Source> | null = null
/** Water keys asked for: in the release's sea list, and past what it lists. */
let seaKeys = 0, unlisted = 0
export const water = () => ({ sea: seaKeys, unlisted })
/** Where the tiles come from, read once: in the page only (a worker is told what it needs by the page). Clears on failure so callers can retry (#330). */
/** The release pointer this page reads its Place from (a world's, else the realm's own), or null under the page server. */
export const releasePointer = (): URL | null =>
  WORLD?.pointer ? new URL(WORLD.pointer, location.href) : LOCAL?.release ? new URL(LOCAL.release, location.href) : null
/** The tier a Place is kept for on this device (offline.ts): a phone's leaves out the finest far band. */
export const offlineTier = (): 'phone' | 'desktop' => DEVICE === 'phone' ? 'phone' : 'desktop'
export const where = (): Promise<Source> => {
  if (!source) {
    const p = WORLD?.pointer ? released(new URL(WORLD.pointer, location.href)) : LOCAL?.release ? released(new URL(LOCAL.release, location.href), LOCAL.pinned ?? null) : served()
    source = p
    p.catch(() => { if (source === p) source = null })
  }
  return source
}

/**
 * How much a device may hold (#450, #81): a phone's tab is killed long before a laptop's, and a tablet's (a touch
 * screen under 900 points on its short side, or a touch device that says it has 4 GB or less) in between. Read from
 * what the browser says: a worker, which has no screen, says desktop, and is told what to hold by its page.
 */
export function tierOf(d: { touch: number; short: number; memory?: number }): 'phone' | 'tablet' | 'desktop' {
  if (!(d.touch > 0)) return 'desktop'
  if (d.short < 600) return 'phone'
  return d.short < 900 || (d.memory !== undefined && d.memory <= 4) ? 'tablet' : 'desktop'
}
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
/**
 * Fixed per-tier memory map (#255, #450, #81): every major GPU, Wasm, JS cache, streaming, and play cap is owned
 * here in one place per device class (`phone`, `tablet`, `desktop`, plus `ultra` for an RTX 4090-class GPU and `xr` for a headset; `budgetTierFor` picks them). Distances (`streetRadius`) are in 0.1 m world
 * cells (`4_500 = 450 m`, covering the 360 m drawn radius with 90 m lookahead so at most 4 squares overlap the eye).
 */
export const BUDGETS = {
  phone: {
    keep: [2, 1, 1],
    pageKeep: [4, 1, 0],
    bytes: 16 << 20,
    packCache: 8,
    packBytes: 16 << 20,
    audioCacheBytes: 16 << 20,
    pool: 96,
    workers: 2,
    faces: 1_500_000,
    // The dynamic resolution governor's range (res-governor.ts, #704, #1598), per axis:
    // Crisp Resolution First: phones render sharp ~2x Retina (~1.3-1.6M px via dpr=2 + PHONE_MED_MAX_CANVAS_PIXELS) + RCAS
    // and shed optional passes first before scaling down to 0.90-0.95x — never blurry 0.5x mush.
    // Keep maxRenderScale === qualityRenderScale so idle settling never grows render targets past baseline (#544).
    maxRenderScale: 1.0,
    minRenderScale: 0.9,
    driveMinRenderScale: 0.9,
    qualityRenderScale: 1.0,
    // Cap phone backing canvas + render target allocation to 1.60M px (~2x Retina on 3x DPR phones, ~23% under 1080p)
    // so phone high/ultra stays inside the ~1.3-1.6M px sharp envelope and WebKit's jetsam budget (#544, #1598).
    maxCanvasPixels: 1_600_000,
    sunSide: 512,
    dynShadowSize: 512,
    gi: false,
    restir: false,
    gtao: true,
    volClouds: false,
    froxelFog: false,
    dynShadows: false,
    mirrors: true,
    taa: true,
    fastShade: false,
    marchDetail: 1,
    froxelDims: [80, 48, 32] as readonly [number, number, number],
    taaSharp: true,
    taaMeta: false,
    taaPrepared: false,
    sparseVis: true,
    splitRefl: false,
    signSlot: [256, 64] as readonly [number, number],
    peopleSignSlots: [2, 8] as readonly [number, number],
    mapBldgMinH: 12,
    mapBldgBoxBelow: 48,
    mapRasterDiv: 2,
    mainKeeps: 4,
    moverKeeps: 10,
    maxLiving: 6,
    maxBodies: 48,
    maxFires: 1_200,
    maxFineKept: 2,
    maxStreetFaces: 20,
    streetRadius: 4_500,
    maxStreetSquares: 6,
    namesKept: 8,
    eyes: 1,
    taaHistory: 0.92,
    lookaheadSeconds: 5,
    lookaheadMaxM: 150,
    lighting: { indirect: 'lite', bounce: 0.5, mood: 1, hemisphere: true },
  },
  tablet: {
    keep: [16, 6, 4],
    pageKeep: [10, 4, 4],
    bytes: 36 << 20,
    packCache: 8,
    packBytes: 32 << 20,
    audioCacheBytes: 48 << 20,
    pool: 160,
    workers: 3,
    faces: 5_000_000,
    maxRenderScale: 0.85,
    minRenderScale: 0.8,
    driveMinRenderScale: 0.8,
    qualityRenderScale: 0.8,
    maxCanvasPixels: Infinity,
    sunSide: 1024,
    dynShadowSize: 1024,
    gi: true,
    restir: true,
    gtao: true,
    volClouds: true,
    froxelFog: true,
    dynShadows: true,
    mirrors: true,
    taa: true,
    fastShade: false,
    marchDetail: 1,
    froxelDims: [120, 68, 48] as readonly [number, number, number],
    taaSharp: true,
    taaMeta: true,
    taaPrepared: true,
    sparseVis: true,
    splitRefl: true,
    signSlot: [512, 128] as readonly [number, number],
    peopleSignSlots: [4, 8] as readonly [number, number],
    mapBldgMinH: 0,
    mapBldgBoxBelow: 10,
    mapRasterDiv: 1,
    mainKeeps: 24,
    moverKeeps: 48,
    maxLiving: 16,
    maxBodies: 240,
    maxFires: 12_000,
    maxFineKept: 4,
    maxStreetFaces: 48,
    streetRadius: 12_000,
    maxStreetSquares: 12,
    namesKept: 16,
    eyes: 1,
    taaHistory: 0.9,
    lookaheadSeconds: 5,
    lookaheadMaxM: 300,
    lighting: { indirect: 'full', bounce: 0.85, mood: 1, hemisphere: true },
  },
  /**
   * An integrated desktop GPU (e.g. Intel UHD Graphics 770 / gen-12lp, Iris Xe, Vega 3–8, #811): plenty of system RAM
   * for city streaming, but low ALU & shared-memory bandwidth. Caps the backing canvas to 720p pixel count (921,600 px:
   * 1484x622 on 21:9 3440x1440, 1280x720 on 16:9, compositor-upscaled for free), disables bandwidth-heavy GI/ReSTIR/
   * GTAO/TSR/mirrors/sparseVis, and enables `fastShade` + coarser octree LOD so the game holds 30+ fps out of the box.
   */
  igpu: {
    keep: [16, 8, 6],
    pageKeep: [16, 8, 6],
    bytes: 64 << 20,
    packCache: 16,
    packBytes: 64 << 20,
    audioCacheBytes: 96 << 20,
    pool: 192,
    workers: 4,
    faces: 6_000_000,
    maxRenderScale: 1.0,
    minRenderScale: 0.8,
    // Crisp Resolution First (#1598): igpu caps backing canvas to 720p (921,600 px) / min to 480k px and sheds passes
    // first rather than dropping internal scale to blurry 0.35-0.50x mush.
    driveMinRenderScale: 0.8,
    qualityRenderScale: 0.80,
    maxCanvasPixels: 921_600,
    sunSide: 512,
    dynShadowSize: 512,
    gi: false,
    restir: false,
    gtao: false,
    volClouds: false,
    froxelFog: false,
    dynShadows: false,
    mirrors: true,
    taa: false,
    fastShade: true,
    marchDetail: 1.75,
    froxelDims: [80, 48, 32] as readonly [number, number, number],
    taaSharp: false,
    taaMeta: false,
    // The upscaler's prepared resolve (taa.ts, #704): its two render-size textures are 30 MB at this tier's 720p
    // cap, and it is what keeps the output-size pass small on a GPU that is short of exactly that (#957).
    taaPrepared: true,
    sparseVis: false,
    splitRefl: false,
    signSlot: [512, 128] as readonly [number, number],
    peopleSignSlots: [4, 8] as readonly [number, number],
    mapBldgMinH: 0,
    mapBldgBoxBelow: 10,
    mapRasterDiv: 1,
    mainKeeps: 24,
    moverKeeps: 48,
    maxLiving: 20,
    maxBodies: 160,
    maxFires: 12_000,
    maxFineKept: 6,
    maxStreetFaces: 96,
    streetRadius: 12_000,
    maxStreetSquares: 16,
    namesKept: 16,
    eyes: 1,
    taaHistory: 0.9,
    lookaheadSeconds: 5,
    lookaheadMaxM: 300,
    lighting: { indirect: 'lite', bounce: 0.55, mood: 1, hemisphere: true },
  },
  desktop: {
    keep: [28, 12, 8],
    pageKeep: [28, 12, 8],
    bytes: 96 << 20,
    packCache: 24,
    packBytes: 128 << 20,
    audioCacheBytes: 192 << 20,
    pool: 256,
    workers: 6,
    faces: 12_000_000,
    maxRenderScale: 1.0,
    minRenderScale: 0.8,
    // Crisp Resolution First (#1598): shed optional passes first and clamp desktop scale >= 0.80x (never 0.35-0.50x mush).
    driveMinRenderScale: 0.8,
    qualityRenderScale: 0.85,
    maxCanvasPixels: Infinity,
    sunSide: 1024,
    dynShadowSize: 1024,
    gi: true,
    restir: true,
    gtao: true,
    volClouds: true,
    froxelFog: true,
    dynShadows: true,
    mirrors: true,
    taa: true,
    fastShade: false,
    marchDetail: 1,
    froxelDims: [160, 90, 64] as readonly [number, number, number],
    taaSharp: true,
    taaMeta: true,
    taaPrepared: true,
    sparseVis: true,
    splitRefl: true,
    signSlot: [512, 128] as readonly [number, number],
    peopleSignSlots: [4, 8] as readonly [number, number],
    mapBldgMinH: 0,
    mapBldgBoxBelow: 0,
    mapRasterDiv: 1,
    mainKeeps: 32,
    moverKeeps: 64,
    maxLiving: Infinity,
    maxBodies: 320,
    maxFires: 60_000,
    maxFineKept: 8,
    maxStreetFaces: 192,
    streetRadius: 15_000,
    maxStreetSquares: Infinity,
    namesKept: 32,
    eyes: 1,
    taaHistory: 0.9,
    lookaheadSeconds: 6,
    lookaheadMaxM: 500,
    lighting: { indirect: 'full', bounce: 1, mood: 1, hemisphere: true },
  },
  /** An RTX 4090-class desktop (24 GB, `ultraGpu`): 2048 shadow maps, twice the desktop's faces and street, the finest froxels, and a 1.0 render scale (supersampling stays opt-in: a 4K display must not draw 5K). */
  ultra: {
    keep: [48, 20, 14],
    pageKeep: [48, 20, 14],
    bytes: 256 << 20,
    packCache: 48,
    packBytes: 256 << 20,
    audioCacheBytes: 256 << 20,
    pool: 512,
    workers: 12,
    faces: 24_000_000,
    maxRenderScale: 1.0,
    minRenderScale: 0.8,
    // Crisp Resolution First (#1598): shed optional passes first and clamp desktop scale >= 0.80x (never 0.35-0.50x mush).
    driveMinRenderScale: 0.8,
    qualityRenderScale: 0.85,
    maxCanvasPixels: Infinity,
    sunSide: 2048,
    dynShadowSize: 2048,
    gi: true,
    restir: true,
    gtao: true,
    volClouds: true,
    froxelFog: true,
    dynShadows: true,
    mirrors: true,
    taa: true,
    fastShade: false,
    marchDetail: 1,
    froxelDims: [240, 135, 96] as readonly [number, number, number],
    taaSharp: true,
    taaMeta: true,
    taaPrepared: true,
    sparseVis: true,
    splitRefl: true,
    signSlot: [512, 128] as readonly [number, number],
    peopleSignSlots: [4, 8] as readonly [number, number],
    mapBldgMinH: 0,
    mapBldgBoxBelow: 0,
    mapRasterDiv: 1,
    mainKeeps: 64,
    moverKeeps: 128,
    maxLiving: Infinity,
    maxBodies: 640,
    maxFires: 120_000,
    maxFineKept: 16,
    maxStreetFaces: 384,
    streetRadius: 24_000,
    maxStreetSquares: Infinity,
    namesKept: 64,
    eyes: 1,
    taaHistory: 0.88,
    lookaheadSeconds: 7,
    lookaheadMaxM: 500,
    lighting: { indirect: 'full', bounce: 1, mood: 1, hemisphere: true },
  },
  /**
   * A headset (WebXR immersive session): two eyes drawn, so the per-eye cost is kept below the desktop's (no ReSTIR,
   * the tablet's froxels, 1024 shadow maps) and the freed time buys a crisp 1.0 scale and a stereo floor of 72 fps
   * (`PACE.xr`). Temporal history is short (`taaHistory` 0.75): a head turns fast and ghosting reads as lag.
   */
  xr: {
    keep: [20, 8, 6],
    pageKeep: [20, 8, 6],
    bytes: 64 << 20,
    packCache: 12,
    packBytes: 64 << 20,
    audioCacheBytes: 96 << 20,
    pool: 192,
    workers: 4,
    faces: 8_000_000,
    maxRenderScale: 1.0,
    minRenderScale: 0.8,
    driveMinRenderScale: 0.8,
    qualityRenderScale: 1.0,
    maxCanvasPixels: Infinity,
    sunSide: 1024,
    dynShadowSize: 1024,
    gi: true,
    restir: false,
    gtao: true,
    volClouds: true,
    froxelFog: true,
    dynShadows: true,
    mirrors: true,
    taa: true,
    fastShade: false,
    marchDetail: 1,
    froxelDims: [120, 68, 48] as readonly [number, number, number],
    taaSharp: true,
    taaMeta: false,
    taaPrepared: false,
    sparseVis: true,
    splitRefl: true,
    signSlot: [512, 128] as readonly [number, number],
    peopleSignSlots: [4, 8] as readonly [number, number],
    mapBldgMinH: 0,
    mapBldgBoxBelow: 10,
    mapRasterDiv: 1,
    mainKeeps: 24,
    moverKeeps: 48,
    maxLiving: 24,
    maxBodies: 240,
    maxFires: 24_000,
    maxFineKept: 6,
    maxStreetFaces: 96,
    streetRadius: 12_000,
    maxStreetSquares: 16,
    namesKept: 16,
    eyes: 2,
    taaHistory: 0.75,
    lookaheadSeconds: 5.5,
    lookaheadMaxM: 400,
    lighting: { indirect: 'full', bounce: 0.8, mood: 1, hemisphere: true },
  },
} as const
export type Budget = (typeof BUDGETS)[BudgetTier]
export let BUDGET: Budget = BUDGETS[TIER]
export type { BudgetTier, MemoryTier, PerfMode, QualityTier }
export { detectQualityTier, memoryTierOf, memoryTierToBudgetTier }
/** `?tier=` (QA and tests): `phone`, `tablet`, `igpu`, `desktop`, `ultra`, `xr` or `auto`. */
export const TIER_OVERRIDE: string | null = query.get('tier')
/** What a page knows of its hardware, from the adapter (`adapter.info`, `adapter.limits`) and the XR session. */
export interface TierHints {
  /** `?tier=`: wins over everything. Defaults to the page's own `TIER_OVERRIDE`. `auto` (or anything else) is no override. */
  override?: string | null
  /** The player's saved choice (`readTier(save.prefs)`); `auto` leaves it to the hardware. Defaults to the stored one. */
  saved?: string | null
  xr?: boolean
  /** `adapter.info` (`GPUAdapterInfo`): the description or device names the card. */
  adapterInfo?: { vendor?: string; architecture?: string; device?: string; description?: string }
  /** `adapter.limits`: a card that cannot make a 16384 texture is not an `ultra`. */
  limits?: { maxTextureDimension2D?: number }
  /** True when WebGPU gave a software fallback adapter (`adapter.isFallbackAdapter`). */
  isFallbackAdapter?: boolean
  /** The adapter's description when `adapterInfo` is not to hand. */
  gpu?: string
  vramGiB?: number
}
/**
 * True when `adapter.info` or `gpu` identifies a low-throughput integrated or software GPU (Intel Gen9/11/12LP
 * UHD/HD/Iris Xe, AMD Vega 3–8, or a software fallback adapter). Discrete Intel Arc (`xe-hpg`/`xe2-hpg`) and
 * Apple Silicon stay on `desktop` (#811).
 */
export function isIntegratedGpu(hints: TierHints): boolean {
  if (hints.isFallbackAdapter) return true
  const vendor = (hints.adapterInfo?.vendor ?? '').toLowerCase()
  const arch = (hints.adapterInfo?.architecture ?? '').toLowerCase()
  const name = [hints.adapterInfo?.description, hints.adapterInfo?.device, hints.gpu].filter(Boolean).join(' ')
  if (vendor === 'intel' && /^(gen-(9|11|12lp)|xe-?lpg?)$/.test(arch)) return true
  if (/\bintel\b/i.test(name) && /\b(uhd|hd\s+graphics|iris|integrated)\b/i.test(name) && !/\barc\b/i.test(name)) return true
  if (/\b(uhd\s+graphics|hd\s+graphics|iris\s+(?:plus|xe)|radeon\s+vega\s+[3678]\b|llvmpipe|swiftshader)\b/i.test(name)) return true
  return false
}
/** Caps canvas backing dimensions to `maxPixels` while preserving aspect ratio (even pixel counts, #811). */
export function capCanvasSize(w: number, h: number, maxPixels: number): [number, number] {
  const cw = Math.max(1, Math.round(w)), ch = Math.max(1, Math.round(h))
  if (!(maxPixels > 0) || !Number.isFinite(maxPixels) || cw * ch <= maxPixels) return [cw, ch]
  const s = Math.sqrt(maxPixels / (cw * ch))
  return [Math.max(2, Math.round((cw * s) / 2) * 2), Math.max(2, Math.round((ch * s) / 2) * 2)]
}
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
  // Cooked tiles' own cap in the content-addressed store (#1623): a phone's lower.
  tileStore.setCookedLimit((tier === 'phone' ? 128 : 192) * 1024 * 1024)
  HOLD.keep = [...BUDGET.keep]
  HOLD.pageKeep = [...BUDGET.pageKeep]
  HOLD.bytes = BUDGET.bytes
  toldKeep = clampWorkerKeep(BUDGET.keep)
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
export const HOLD: { keep: number[]; pageKeep: number[]; bytes: number } = { keep: [...BUDGET.keep], pageKeep: [...BUDGET.pageKeep], bytes: BUDGET.bytes }

type TileBuffer = ArrayBuffer | SharedArrayBuffer
const canShareBuffer = (): boolean =>
  globalThis.crossOriginIsolated === true && typeof SharedArrayBuffer === 'function'
/** Moves an immutable `ArrayBuffer` into a `SharedArrayBuffer` when `crossOriginIsolated` so workers read it zero-copy. */
function toShared(buf: ArrayBuffer | null): TileBuffer | null {
  if (!buf || !buf.byteLength || !canShareBuffer()) return buf
  const sab = new SharedArrayBuffer(buf.byteLength)
  new Uint8Array(sab).set(new Uint8Array(buf))
  releaseBuffer(buf)
  return sab
}
/** On phones (1 maker worker), keep streamed tiles as plain detachable `ArrayBuffer`s so eviction frees native backing immediately via `releaseBuffer` instead of piling up un-detachable `SharedArrayBuffer`s in `jsPageBacking` (#544). */
function toStreamTileBuffer(buf: ArrayBuffer | null): TileBuffer | null {
  return DEVICE === 'phone' ? buf : toShared(buf)
}

interface HeldTile {
  /** In-flight fetch or cold-decompression promise; cleared once settled so cold demotion frees raw bytes. */
  pending: Promise<TileBuffer | null> | null
  /** Hot uncompressed tile bytes (null while fetching, for water, or while demoted to `packed`). */
  raw: TileBuffer | null
  /** Cold deflate-raw compressed tile bytes (counted honestly in `heldTotal`). */
  packed: ArrayBuffer | null
  /** Bytes currently counted in `heldTotal` (`raw.byteLength` or `packed.byteLength`). */
  size: number
  used: number
  hits: number
  readers: number
  evicted: boolean
  pinned: boolean
  packing?: boolean
}
/** The tiles the page holds for its cores: each fetched once, the last wanted kept up to `HOLD.bytes`. */
const bytesHeld = new Map<string, HeldTile>()
let heldTotal = 0, heldClock = 0
let lastAdded: HeldTile | null = null
let packingLoop: Promise<void> | null = null
let packDirty = false
const canPackTiles = () => DEVICE !== 'phone' && HOLD.bytes > 0
  && typeof CompressionStream === 'function'
  && typeof DecompressionStream === 'function'
  && typeof Blob === 'function'
const deflateTile = async (raw: TileBuffer): Promise<ArrayBuffer> => {
  if (raw instanceof SharedArrayBuffer) {
    // Blob rejects SharedArrayBuffer views; stage a temporary copy for cold deflation and free it immediately.
    const copy = new Uint8Array(raw.byteLength)
    copy.set(new Uint8Array(raw))
    try {
      return await new Response(new Blob([copy]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer()
    } finally {
      releaseBuffer(copy.buffer)
    }
  }
  return new Response(new Blob([raw]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer()
}
const inflateTile = async (packed: ArrayBuffer): Promise<TileBuffer> =>
  toStreamTileBuffer(await new Response(new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer())!
/** Breadcrumb trail of recently traversed Bay tiles (10-15 s TTL) tagged as low eviction priority for 180-deg J-turns (#1617). */
const breadcrumbTiles = new BreadcrumbTrail<string>(BREADCRUMB_TTL_MS, 256)
/** Tags the L0 and L1 Bay tiles under world cell `(x, z)` as recently traversed breadcrumbs (#1617). */
export function recordBreadcrumb(x: number, z: number, now = performance.now()): void {
  const lvls = toldLevels
  const s0 = lvls[0]?.size ?? LEVELS[0].size
  if (s0 > 0) breadcrumbTiles.mark(`0/${Math.floor(x / s0)}_${Math.floor(z / s0)}`, now)
  const s1 = lvls[1]?.size ?? LEVELS[1].size
  if (s1 > 0) breadcrumbTiles.mark(`1/${Math.floor(x / s1)}_${Math.floor(z / s1)}`, now)
}
/** True when `tileKey` (`level/tx_tz` or `raw:level/tx_tz`) was traversed within the breadcrumb hysteresis window (#1617). */
export function isBreadcrumbTile(tileKey: string, now = performance.now()): boolean {
  const key = tileKey.startsWith('raw:') ? tileKey.slice(4) : tileKey
  return breadcrumbTiles.has(key, now)
}
/** Clears recorded tile breadcrumbs (for tests & realm resets, #1617). */
export function clearBreadcrumbs(): void { breadcrumbTiles.clear() }

const BREADCRUMB_SCORE_BONUS = 1_000_000
const corridorTiles = new Set<string>()
const tileScore = (k: string, e: HeldTile, now: number) =>
  (corridorTiles.has(k) ? 1e6 : 0) + e.used + Math.min(e.hits, 12) * 24 + (isBreadcrumbTile(k, now) ? BREADCRUMB_SCORE_BONUS : 0)
function tryReleaseTile(e: HeldTile) {
  if (!e.evicted || e.packing || e.pending) return
  if (e.packed) {
    const p = e.packed
    e.packed = null
    releaseBuffer(p)
  }
  if (e.pinned || e.readers > 0) return
  if (e.raw) {
    const buf = e.raw
    e.raw = null
    releaseBuffer(buf)
  }
}
function dropHeld(k: string, e: HeldTile) {
  bytesHeld.delete(k)
  heldTotal -= e.size
  e.evicted = true
  tryReleaseTile(e)
}
function schedulePack() {
  packDirty = true
  if (!packingLoop) {
    let run: Promise<void> | null = null
    run = (async () => {
      // Yield once so `packingLoop = run` is visible before `finally` can run even on a synchronous exit.
      await Promise.resolve()
      try {
        while (packDirty) {
          packDirty = false
          await drainPack()
        }
      } finally {
        if (packingLoop === run) packingLoop = null
      }
    })()
    packingLoop = run
  }
}
async function drainPack(): Promise<void> {
  while (heldTotal > HOLD.bytes) {
    const now = performance.now()
    let victimK: string | null = null, victimE: HeldTile | null = null, bestScore = Infinity
    for (const [k, e] of bytesHeld) {
      if (!e.raw || e.pending || e.packing || e.readers > 0 || e === lastAdded) continue
      const s = tileScore(k, e, now)
      if (s < bestScore) { bestScore = s; victimK = k; victimE = e }
    }
    if (!victimK || !victimE) {
      let coldK: string | null = null, coldE: HeldTile | null = null, coldScore = Infinity
      for (const [k, e] of bytesHeld) {
        if (!e.packed || e.pending || e.readers > 0 || e === lastAdded) continue
        const s = tileScore(k, e, now)
        if (s < coldScore) { coldScore = s; coldK = k; coldE = e }
      }
      if (!coldK || !coldE) break
      dropHeld(coldK, coldE)
      tally.held = heldTotal
      continue
    }
    const raw = victimE.raw!, usedAt = victimE.used
    victimE.packing = true
    let packed: ArrayBuffer | null = null
    try { packed = await deflateTile(raw) } catch { packed = null }
    victimE.packing = false
    if (bytesHeld.get(victimK) !== victimE || victimE.raw !== raw || victimE.pending) {
      if (packed) releaseBuffer(packed)
      tryReleaseTile(victimE)
      continue
    }
    if (victimE.used !== usedAt || victimE.readers > 0) {
      if (packed) releaseBuffer(packed)
      continue
    }
    if (packed && packed.byteLength < raw.byteLength) {
      victimE.raw = null
      victimE.packed = packed
      heldTotal -= victimE.size - packed.byteLength
      victimE.size = packed.byteLength
      tally.held = heldTotal
      if (!victimE.pinned) releaseBuffer(raw)
    } else {
      if (packed) releaseBuffer(packed)
      dropHeld(victimK, victimE)
      tally.held = heldTotal
    }
  }
}
function trimHeld(keep: HeldTile) {
  lastAdded = keep
  if (heldTotal <= HOLD.bytes) { tally.held = heldTotal; return }
  const now = performance.now()
  if (!canPackTiles()) {
    for (const [k, e] of [...bytesHeld].sort((a, b) => tileScore(a[0], a[1], now) - tileScore(b[0], b[1], now))) {
      if (heldTotal <= HOLD.bytes) break
      if (e === keep || !e.size || e.pending || e.packing) continue
      dropHeld(k, e)
    }
    tally.held = heldTotal
    return
  }
  let coldBytes = 0
  for (const e of bytesHeld.values()) if (e.packed && !e.raw) coldBytes += e.size
  const maxCold = HOLD.bytes >> 1
  if (coldBytes > maxCold) {
    for (const [k, e] of [...bytesHeld].filter(([, e]) => e.packed && !e.raw && !e.pending && !e.packing && e !== keep).sort((a, b) => tileScore(a[0], a[1], now) - tileScore(b[0], b[1], now))) {
      if (coldBytes <= maxCold) break
      coldBytes -= e.size
      dropHeld(k, e)
    }
  }
  const burstCap = HOLD.bytes + Math.min(8 << 20, Math.max(HOLD.bytes >> 2, 1 << 20))
  if (heldTotal > burstCap) {
    for (const [k, e] of [...bytesHeld].sort((a, b) => tileScore(a[0], a[1], now) - tileScore(b[0], b[1], now))) {
      if (heldTotal <= burstCap) break
      if (e === keep || !e.size || e.pending || e.packing) continue
      dropHeld(k, e)
    }
  }
  tally.held = heldTotal
  if (heldTotal > HOLD.bytes) schedulePack()
}
/**
 * The tiles whose lamps and lines are known, the first read first. They outlive the tile's bytes: those go when the page
 * holds too many of them, and the street they were of is still drawn, so its wires went out of the sky over it (#1450).
 */
const fitted = new Set<string>()
const fixtureHash = new Map<string, string>()
const FITTED = 400
function fit(name: string, body: ArrayBuffer | null, contentHash?: string) {
  if (!body) return
  if (contentHash && fixtureHash.get(name) === contentHash) { rememberFixtures(name); return }
  // Always replace stale fixtures when a tile is refetched with new or unhashed bytes (#1655).
  evictLamps(name)
  evictWires(name)
  extractLamps(name, body)
  extractWires(name, body)
  if (contentHash) fixtureHash.set(name, contentHash)
  else fixtureHash.delete(name)
  rememberFixtures(name)
}
function rememberFixtures(name: string) {
  fitted.delete(name)
  fitted.add(name)
  if (fitted.size <= FITTED) return
  for (const old of fitted) {
    if (old === name || bytesHeld.has(old) || bytesHeld.has('raw:' + old)) continue
    fitted.delete(old)
    fixtureHash.delete(old)
    evictLamps(old)
    evictWires(old)
    if (fitted.size <= FITTED) break
  }
}
/** Street-lamp head positions `[x, y, z, ...]` (world cells) bucketed into 125 m spatial cells for O(9) lookup. */
const LAMP_CELL = 1250
const lampTiles = new Map<string, string[]>()
const lampBuckets = new Map<string, Map<string, Float32Array>>()
const LAMP_KIND = 15 | (46 << 8)
function evictLamps(name: string) {
  const keys = lampTiles.get(name)
  if (!keys) return
  lampTiles.delete(name)
  for (let i = 0; i < keys.length; i++) {
    const b = lampBuckets.get(keys[i])
    if (b) { b.delete(name); if (b.size === 0) lampBuckets.delete(keys[i]) }
  }
}
function extractLamps(name: string, body: TileBuffer | null) {
  if (!body || body.byteLength < 72 || lampTiles.has(name)) return
  const view = new DataView(body)
  if (view.getInt32(0, true) !== 0x31594142) return
  const gw = view.getInt32(20, true), tstep = view.getInt32(32, true), tw = tstep > 0 ? view.getInt32(36, true) : 0
  const nb = view.getInt32(48, true), nv = view.getInt32(52, true), nt = view.getInt32(56, true)
  const flags = view.getInt32(60, true)
  if (gw <= 1 || gw > 8192 || tw < 0 || tw > 8192 || nb < 0 || nv < 0 || nt < 0) return
  const samples = tw * tw, topBytes = samples * 2
  let from = 64 + gw * gw * 2 + topBytes + samples + samples + ((flags & 1) === 1 ? topBytes : 0) + nb * 24 + nv * 12 + nt * 16
  if (from + 8 > body.byteLength) return
  const b = new Uint8Array(body)
  if (b[from] !== 0x53 || b[from + 1] !== 0x46 || b[from + 2] !== 0x53 || b[from + 3] !== 0x54) return
  const n = view.getUint32(from + 4, true)
  if (from + 8 + n * 32 > body.byteLength) return
  const perCell = new Map<string, number[]>()
  for (let i = 0, o = from + 8; i < n; i++, o += 32) {
    if (view.getInt32(o + 28, true) !== LAMP_KIND) continue
    const x = (view.getInt32(o, true) + view.getInt32(o + 12, true)) * 0.5
    const y = (view.getInt32(o + 4, true) + view.getInt32(o + 16, true)) * 0.5
    const z = (view.getInt32(o + 8, true) + view.getInt32(o + 20, true)) * 0.5
    const ck = `${Math.floor(x / LAMP_CELL)}_${Math.floor(z / LAMP_CELL)}`
    let list = perCell.get(ck)
    if (!list) { list = []; perCell.set(ck, list) }
    list.push(x, y, z)
  }
  storeLampBuckets(name, perCell)
}
function storeLampBuckets(name: string, perCell: Map<string, number[]>) {
  if (!perCell.size) return
  const touched: string[] = []
  for (const [ck, pts] of perCell) {
    touched.push(ck)
    let bucket = lampBuckets.get(ck)
    if (!bucket) { bucket = new Map(); lampBuckets.set(ck, bucket) }
    bucket.set(name, new Float32Array(pts))
  }
  lampTiles.set(name, touched)
}
const lampScratch: number[] = []
/** Nearby San Francisco street-lamp head positions `[x, y, z, ...]` (world cells) within `radius` of `(x, z)`. */
export function streetLamps(x: number, z: number, radius: number): readonly number[] {
  lampScratch.length = 0
  if (!lampBuckets.size) return lampScratch
  const r2 = radius * radius
  const gx0 = Math.floor((x - radius) / LAMP_CELL), gx1 = Math.floor((x + radius) / LAMP_CELL)
  const gz0 = Math.floor((z - radius) / LAMP_CELL), gz1 = Math.floor((z + radius) / LAMP_CELL)
  for (let gz = gz0; gz <= gz1; gz++) {
    for (let gx = gx0; gx <= gx1; gx++) {
      const bucket = lampBuckets.get(`${gx}_${gz}`)
      if (!bucket) continue
      for (const a of bucket.values()) {
        for (let i = 0; i < a.length; i += 3) {
          const lx = a[i], lz = a[i + 2]
          const dx = lx - x, dz = lz - z
          if (dx * dx + dz * dz > r2) continue
          let dup = false
          for (let j = 0; j < lampScratch.length; j += 3) {
            const ux = lampScratch[j] - lx, uz = lampScratch[j + 2] - lz
            if (ux * ux + uz * uz < 400) { dup = true; break }
          }
          if (!dup) lampScratch.push(lx, a[i + 1], lz)
        }
      }
    }
  }
  return lampScratch
}

/** Overhead catenary wire spans `[ax, ay, az, bx, by, bz, sagCells, radiusCells]` (world cells) bucketed into 125 m spatial cells (#836). */
const WIRE_CELL = 1250
const WIRE_DARK_KIND = 12 | (14 << 8)
const WIRE_MAX_RADIUS = 3
const WIRE_MIN_CLEARANCE = 45
const WIRE_MAGIC = 0x52574653 // 'SFWR'
const WIRE_VERSION = 1
const WIRE_RECORD_BYTES = 28
const WIRE_FLOATS = 8
const wireTiles = new Map<string, string[]>()
const wireBuckets = new Map<string, Map<string, Float64Array>>()
let wireRevision = 0
// The poles as the bake has them, four numbers each (`tieWires`): the core may have stood one elsewhere.
const wireMasts = new Map<string, number[]>()

function evictWires(name: string) {
  wireMasts.delete(name)
  const keys = wireTiles.get(name)
  if (!keys) return
  wireTiles.delete(name)
  for (let i = 0; i < keys.length; i++) {
    const b = wireBuckets.get(keys[i])
    if (b) { b.delete(name); if (b.size === 0) wireBuckets.delete(keys[i]) }
  }
  wireRevision++
}

function storeWireBuckets(name: string, perCell: Map<string, number[]>) {
  if (!perCell.size) return
  const touched: string[] = []
  for (const [ck, spans] of perCell) {
    touched.push(ck)
    let bucket = wireBuckets.get(ck)
    if (!bucket) { bucket = new Map(); wireBuckets.set(ck, bucket) }
    bucket.set(name, new Float64Array(spans))
  }
  wireTiles.set(name, touched)
  wireRevision++
}

/** Parses compact `SFWR` catenary wire binary metadata into spatial buckets (for wire-free future tiles or standalone tests). */
export function loadWireSpans(name: string, body: ArrayBuffer | null): number {
  if (!body || body.byteLength < 12) return 0
  if (wireTiles.has(name)) evictWires(name)
  const view = new DataView(body)
  if (view.getUint32(0, true) !== WIRE_MAGIC || view.getUint32(4, true) !== WIRE_VERSION) return 0
  const count = view.getUint32(8, true)
  if (12 + count * WIRE_RECORD_BYTES > body.byteLength) return 0
  const perCell = new Map<string, number[]>()
  for (let i = 0, o = 12; i < count; i++, o += WIRE_RECORD_BYTES) {
    const ax = view.getInt32(o, true), ay = view.getInt32(o + 4, true), az = view.getInt32(o + 8, true)
    const bx = view.getInt32(o + 12, true), by = view.getInt32(o + 16, true), bz = view.getInt32(o + 20, true)
    const sagCells = view.getUint16(o + 24, true) * 0.01
    const flags = view.getUint16(o + 26, true)
    const radiusMm = (flags >> 4) & 0xff
    const radiusCells = (radiusMm > 0 ? radiusMm : 15) * 0.01
    const mx = (ax + bx) * 0.5, mz = (az + bz) * 0.5
    const ck = `${Math.floor(mx / WIRE_CELL)}_${Math.floor(mz / WIRE_CELL)}`
    let list = perCell.get(ck)
    if (!list) { list = []; perCell.set(ck, list) }
    list.push(ax, ay, az, bx, by, bz, sagCells, radiusCells)
  }
  storeWireBuckets(name, perCell)
  return count
}

/**
 * Strips voxelized overhead cable segments (`r <= 3 && mat === DARK`) from a `.bay` tile's `SFST` trailer while
 * keeping all poles, crossarms, lamps, signs, hydrants, and any trailing `SFPT` wall paint intact (#836).
 */
export function stripWireFixtures(body: ArrayBuffer): ArrayBuffer {
  if (body.byteLength < 72) return body
  const view = new DataView(body)
  if (view.getInt32(0, true) !== 0x31594142) return body
  const gw = view.getInt32(20, true), tstep = view.getInt32(32, true), tw = tstep > 0 ? view.getInt32(36, true) : 0
  const nb = view.getInt32(48, true), nv = view.getInt32(52, true), nt = view.getInt32(56, true)
  const flags = view.getInt32(60, true)
  if (gw <= 1 || gw > 8192 || tw < 0 || tw > 8192 || nb < 0 || nv < 0 || nt < 0) return body
  const samples = tw * tw, topBytes = samples * 2
  const from = 64 + gw * gw * 2 + topBytes + samples + samples + ((flags & 1) === 1 ? topBytes : 0) + nb * 24 + nv * 12 + nt * 16
  if (from + 8 > body.byteLength) return body
  const src = new Uint8Array(body)
  if (src[from] !== 0x53 || src[from + 1] !== 0x46 || src[from + 2] !== 0x53 || src[from + 3] !== 0x54) return body
  const n = view.getUint32(from + 4, true)
  const sfstEnd = from + 8 + n * 32
  if (sfstEnd > body.byteLength) return body
  let kept = 0
  for (let i = 0, o = from + 8; i < n; i++, o += 32) {
    const r = view.getInt32(o + 24, true)
    const mat = view.getInt32(o + 28, true)
    if (!(r <= WIRE_MAX_RADIUS && mat === WIRE_DARK_KIND)) kept++
  }
  if (kept === n) return body
  const tailBytes = body.byteLength - sfstEnd
  const newSfstBytes = kept > 0 ? 8 + kept * 32 : 0
  const out = new ArrayBuffer(from + newSfstBytes + tailBytes)
  const dst = new Uint8Array(out)
  dst.set(src.subarray(0, from), 0)
  if (kept > 0) {
    dst[from] = 0x53; dst[from + 1] = 0x46; dst[from + 2] = 0x53; dst[from + 3] = 0x54
    new DataView(out).setUint32(from + 4, kept, true)
    let w = from + 8
    for (let i = 0, o = from + 8; i < n; i++, o += 32) {
      const r = view.getInt32(o + 24, true)
      const mat = view.getInt32(o + 28, true)
      if (r <= WIRE_MAX_RADIUS && mat === WIRE_DARK_KIND) continue
      dst.set(src.subarray(o, o + 32), w)
      w += 32
    }
  }
  if (tailBytes > 0) dst.set(src.subarray(sfstEnd), from + newSfstBytes)
  return out
}

function extractWires(name: string, body: ArrayBuffer | null) {
  if (!body || body.byteLength < 72 || wireTiles.has(name)) return
  const view = new DataView(body)
  if (view.getInt32(0, true) !== 0x31594142) return
  const gstep = view.getInt32(16, true), gw = view.getInt32(20, true)
  const gx0 = view.getInt32(24, true), gz0 = view.getInt32(28, true)
  const tstep = view.getInt32(32, true), tw = tstep > 0 ? view.getInt32(36, true) : 0
  const nb = view.getInt32(48, true), nv = view.getInt32(52, true), nt = view.getInt32(56, true)
  const flags = view.getInt32(60, true)
  if (gw <= 1 || gw > 8192 || gstep <= 0 || tw < 0 || tw > 8192 || nb < 0 || nv < 0 || nt < 0) return
  const samples = tw * tw, topBytes = samples * 2
  let from = 64 + gw * gw * 2 + topBytes + samples + samples + ((flags & 1) === 1 ? topBytes : 0) + nb * 24 + nv * 12 + nt * 16
  if (from + 8 > body.byteLength) return
  const b = new Uint8Array(body)

  // Check optional SFST trailer for inline cable segments (existing SF releases).
  const raw: number[][] = [], masts: number[] = []
  if (b[from] === 0x53 && b[from + 1] === 0x46 && b[from + 2] === 0x53 && b[from + 3] === 0x54) {
    const n = view.getUint32(from + 4, true)
    const sfstEnd = from + 8 + n * 32
    if (sfstEnd > body.byteLength) return
    for (let i = 0, o = from + 8; i < n; i++, o += 32) {
      const r = view.getInt32(o + 24, true)
      const mat = view.getInt32(o + 28, true)
      if (r === 14 || r === 16) {
        const x = view.getInt32(o, true), y = view.getInt32(o + 4, true), z = view.getInt32(o + 8, true), high = view.getInt32(o + 16, true) - y
        if (high >= 40 && x === view.getInt32(o + 12, true) && z === view.getInt32(o + 20, true)) masts.push(x, y, z, high)
      }
      if (r > WIRE_MAX_RADIUS || mat !== WIRE_DARK_KIND) continue
      const ax = view.getInt32(o, true), ay = view.getInt32(o + 4, true), az = view.getInt32(o + 8, true)
      const bx = view.getInt32(o + 12, true), by = view.getInt32(o + 16, true), bz = view.getInt32(o + 20, true)
      if (ax === bx && ay === by && az === bz) continue
      raw.push([ax, ay, az, bx, by, bz])
    }
    from = sfstEnd
  }
  if (masts.length) wireMasts.set(name, masts)

  // Also support future tiles carrying an explicit SFWR trailer directly after SFST.
  if (raw.length === 0 && from + 12 <= body.byteLength && view.getUint32(from, true) === WIRE_MAGIC) {
    loadWireSpans(name, body.slice(from))
    return
  }
  if (!raw.length) return

  const groundAt = (x: number, z: number) => {
    const i = Math.max(0, Math.min(gw - 1, Math.round((x - gx0) / gstep)))
    const j = Math.max(0, Math.min(gw - 1, Math.round((z - gz0) / gstep)))
    return view.getInt16(64 + (j * gw + i) * 2, true)
  }

  const adj = new Map<string, [number, number, number, number][]>()
  for (let i = 0; i < raw.length; i++) {
    const s = raw[i]
    const ka = `${s[0]},${s[1]},${s[2]}`, kb = `${s[3]},${s[4]},${s[5]}`
    let la = adj.get(ka); if (!la) { la = []; adj.set(ka, la) }
    la.push([i, s[3], s[4], s[5]])
    let lb = adj.get(kb); if (!lb) { lb = []; adj.set(kb, lb) }
    lb.push([i, s[0], s[1], s[2]])
  }

  const used = new Uint8Array(raw.length)
  const perCell = new Map<string, number[]>()
  const emit = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, sagCells: number, radiusCells: number) => {
    const len = Math.hypot(bx - ax, bz - az)
    if (len < 1) return
    const ga = groundAt(ax, az), gb = groundAt(bx, bz), gm = groundAt((ax + bx) * 0.5, (az + bz) * 0.5)
    if (Math.min(ay - ga, by - gb) < WIRE_MIN_CLEARANCE - 10) return
    const midY = (ay + by) * 0.5
    const maxSag = Math.max(0.1, midY - (gm + WIRE_MIN_CLEARANCE))
    const clampedSag = Math.min(sagCells, maxSag)
    let x0 = ax, y0 = ay, z0 = az, x1 = bx, y1 = by, z1 = bz
    if (x1 < x0 || (x1 === x0 && (z1 < z0 || (z1 === z0 && y1 < y0)))) {
      x0 = bx; y0 = by; z0 = bz; x1 = ax; y1 = ay; z1 = az
    }
    const ck = `${Math.floor(((x0 + x1) * 0.5) / WIRE_CELL)}_${Math.floor(((z0 + z1) * 0.5) / WIRE_CELL)}`
    let list = perCell.get(ck)
    if (!list) { list = []; perCell.set(ck, list) }
    list.push(x0, y0, z0, x1, y1, z1, clampedSag, radiusCells)
  }

  // Collapse V-midpoint lidar spans into smooth pole-to-pole catenary curves.
  for (const [k, links] of adj) {
    if (links.length !== 2) continue
    const [i0, ax, ay, az] = links[0]
    const [i1, bx, by, bz] = links[1]
    if (used[i0] || used[i1] || (ax === bx && ay === by && az === bz)) continue
    const parts = k.split(',')
    const mx = Number(parts[0]), my = Number(parts[1]), mz = Number(parts[2])
    const ex = 0.5 * (ax + bx), ey = 0.5 * (ay + by), ez = 0.5 * (az + bz)
    if (Math.abs(mx - ex) <= 2.5 && Math.abs(mz - ez) <= 2.5 && my < ey - 2.0 && Math.hypot(bx - ax, bz - az) >= 20) {
      used[i0] = 1; used[i1] = 1
      emit(ax, ay, az, bx, by, bz, ey - my, 0.16)
    }
  }

  for (let i = 0; i < raw.length; i++) {
    if (used[i]) continue
    const s = raw[i]
    const len = Math.hypot(s[3] - s[0], s[5] - s[2])
    const sagCells = Math.max(0.12, Math.min(3.2, len * len * 0.000025))
    emit(s[0], s[1], s[2], s[3], s[4], s[5], sagCells, 0.15)
  }

  storeWireBuckets(name, perCell)
}

const wireScratch: number[] = []
const wireSeen = new Set<string>()

/**
 * Peels overlapping collinear duplicate wire chains from their free (`degree <= 1`) ends (#836).
 * Overlapping OSM trolleybus relations often emit two slightly longitudinally shifted 12 m chains
 * along the exact same 3D cable (`< 0.25 m` lateral/vertical offset), creating dangling stubs and
 * double-vision forks where one chain starts mid-block. Peeling only from `degree <= 1` endpoints
 * removes the duplicate chain cleanly while never breaking continuous wires or merging real `0.6 m`
 * parallel twin trolley wires. Mutates and returns `flat`.
 */
export function peelCollinearWireDuplicates(flat: number[]): number[] {
  const n = (flat.length / WIRE_FLOATS) | 0
  if (n < 2) return flat
  const ux = new Float64Array(n), uy = new Float64Array(n), uz = new Float64Array(n), lens = new Float64Array(n)
  const alive = new Uint8Array(n)
  const aKeys = new Array<string>(n), bKeys = new Array<string>(n)
  const deg = new Map<string, number>()
  const grid = new Map<string, number[]>()
  const CELL = 256 // 25.6 m spatial bucket for O(1) neighbor checks
  for (let i = 0; i < n; i++) {
    const o = i * WIRE_FLOATS
    const ax = flat[o], ay = flat[o + 1], az = flat[o + 2]
    const bx = flat[o + 3], by = flat[o + 4], bz = flat[o + 5]
    const dx = bx - ax, dy = by - ay, dz = bz - az
    const len = Math.hypot(dx, dy, dz) || 1
    ux[i] = dx / len; uy[i] = dy / len; uz[i] = dz / len; lens[i] = len
    alive[i] = 1
    const ak = `${Math.round(ax)},${Math.round(ay)},${Math.round(az)}`
    const bk = `${Math.round(bx)},${Math.round(by)},${Math.round(bz)}`
    aKeys[i] = ak; bKeys[i] = bk
    deg.set(ak, (deg.get(ak) ?? 0) + 1)
    deg.set(bk, (deg.get(bk) ?? 0) + 1)
    const gx0 = Math.floor(Math.min(ax, bx) / CELL), gx1 = Math.floor(Math.max(ax, bx) / CELL)
    const gz0 = Math.floor(Math.min(az, bz) / CELL), gz1 = Math.floor(Math.max(az, bz) / CELL)
    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const gk = `${gx}_${gz}`
        let list = grid.get(gk)
        if (!list) { list = []; grid.set(gk, list) }
        list.push(i)
      }
    }
  }
  const perpMax2 = 2.5 * 2.5 // 0.25 m lateral/vertical tolerance (twin trolley wires are ~0.6 m apart)
  let droppedAny = false
  for (let pass = 0; pass < 24; pass++) {
    let droppedPass = 0
    for (let i = 0; i < n; i++) {
      if (!alive[i]) continue
      const da = deg.get(aKeys[i]) ?? 0
      const db = deg.get(bKeys[i]) ?? 0
      if (da > 1 && db > 1) continue
      const oi = i * WIRE_FLOATS
      const ax = flat[oi], ay = flat[oi + 1], az = flat[oi + 2]
      const bx = flat[oi + 3], by = flat[oi + 4], bz = flat[oi + 5]
      const mx = (ax + bx) * 0.5, mz = (az + bz) * 0.5
      const candidates = grid.get(`${Math.floor(mx / CELL)}_${Math.floor(mz / CELL)}`)
      if (!candidates) continue
      let dup = false
      for (let c = 0; c < candidates.length; c++) {
        const j = candidates[c]
        if (j === i || !alive[j]) continue
        const dot = ux[i] * ux[j] + uy[i] * uy[j] + uz[i] * uz[j]
        if (Math.abs(dot) < 0.992) continue
        const oj = j * WIRE_FLOATS
        const jx = flat[oj], jy = flat[oj + 1], jz = flat[oj + 2]
        const rx = ax - jx, ry = ay - jy, rz = az - jz
        const ta = rx * ux[j] + ry * uy[j] + rz * uz[j]
        const px = rx - ta * ux[j], py = ry - ta * uy[j], pz = rz - ta * uz[j]
        if (px * px + py * py + pz * pz > perpMax2) continue
        const tb = (bx - jx) * ux[j] + (by - jy) * uy[j] + (bz - jz) * uz[j]
        const lo = Math.min(ta, tb), hi = Math.max(ta, tb)
        const overlap = Math.min(hi, lens[j]) - Math.max(lo, 0)
        if (overlap > 0.45 * Math.min(lens[i], lens[j])) { dup = true; break }
      }
      if (dup) {
        alive[i] = 0
        deg.set(aKeys[i], da - 1)
        deg.set(bKeys[i], db - 1)
        droppedPass++
        droppedAny = true
      }
    }
    if (!droppedPass) break
  }
  if (!droppedAny) return flat
  let w = 0
  for (let i = 0; i < n; i++) {
    if (!alive[i]) continue
    const o = i * WIRE_FLOATS
    if (w !== o) {
      for (let k = 0; k < WIRE_FLOATS; k++) flat[w + k] = flat[o + k]
    }
    w += WIRE_FLOATS
  }
  flat.length = w
  return flat
}

/** Monotonic revision incremented whenever streamed L0 wire spans are extracted or evicted. */
export function overheadWiresRevision(): number { return wireRevision }
/**
 * Deduplicated nearby San Francisco overhead catenary wire spans within `radius` cells of `(x, z)`.
 * Flat stride-8 tuple list: `[ax, ay, az, bx, by, bz, sagCells, radiusCells, ...]`.
 */
export function overheadWires(x: number, z: number, radius: number): readonly number[] {
  wireScratch.length = 0
  if (!wireBuckets.size) return wireScratch
  wireSeen.clear()
  const r2 = radius * radius
  const gx0 = Math.floor((x - radius) / WIRE_CELL), gx1 = Math.floor((x + radius) / WIRE_CELL)
  const gz0 = Math.floor((z - radius) / WIRE_CELL), gz1 = Math.floor((z + radius) / WIRE_CELL)
  for (let gz = gz0; gz <= gz1; gz++) {
    for (let gx = gx0; gx <= gx1; gx++) {
      const bucket = wireBuckets.get(`${gx}_${gz}`)
      if (!bucket) continue
      for (const a of bucket.values()) {
        for (let i = 0; i < a.length; i += WIRE_FLOATS) {
          const ax = a[i], ay = a[i + 1], az = a[i + 2]
          const bx = a[i + 3], by = a[i + 4], bz = a[i + 5]
          const mx = (ax + bx) * 0.5 - x, mz = (az + bz) * 0.5 - z
          if (mx * mx + mz * mz > r2) continue
          const key = `${ax},${ay},${az}|${bx},${by},${bz}`
          if (wireSeen.has(key)) continue
          wireSeen.add(key)
          wireScratch.push(ax, ay, az, bx, by, bz, a[i + 6], a[i + 7])
        }
      }
    }
  }
  return peelCollinearWireDuplicates(wireScratch)
}
/** The poles within `radius` of `(x, z)` where the bake put them, four numbers each: their foot, and how high they are. */
export function overheadMasts(x: number, z: number, radius: number): number[] {
  const out: number[] = [], seen = new Set<string>()
  for (const m of wireMasts.values()) for (let i = 0; i < m.length; i += 4) {
    if (Math.abs(m[i] - x) > radius || Math.abs(m[i + 2] - z) > radius || seen.has(`${m[i]},${m[i + 2]}`)) continue
    seen.add(`${m[i]},${m[i + 2]}`)
    out.push(m[i], m[i + 1], m[i + 2], m[i + 3])
  }
  return out
}
/** What the page has done for its tiles, for the checks: requests, failures, retries, timeouts, cooks, and how many asks were answered from what it held. */
export const tally = { cookedHits: 0, cooks: 0, wireHits: 0, localRevalidated: 0, fetched: 0, failed: 0, retried: 0, timedOut: 0, shared: 0, water: 0, held: 0, bytes: 0, digests: 0, verifiedHits: 0, lastError: '' }
const MAX_VERIFIED_KEYS = 4096
const verifiedTiles = new Set<string>()
// The service worker keeps what came over the wire: the stored `.br` copy when stored.ts read one (its `X-VW-Wire`), else
// the plain address (#1113).
const wireOf = (answer: Response | null, url: string) => answer?.headers?.get(WIRE_HEADER) ?? url
function markVerified(url: string, bytes: number, sha256: string, wire = url) {
  if (verifiedTiles.size >= MAX_VERIFIED_KEYS) verifiedTiles.clear()
  verifiedTiles.add(`${url}\0${bytes}\0${sha256}`)
  try { globalThis.navigator?.serviceWorker?.controller?.postMessage({ type: 'MARK_VERIFIED', url: wire, bytes, sha256 }) } catch {}
}
function evictCorruptAsset(wire: string) {
  try { globalThis.navigator?.serviceWorker?.controller?.postMessage({ type: 'EVICT_RELEASE_ASSET', url: wire }) } catch {}
}
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * An object the pinned release lists, by its path in the manifest, checked as a tile is (its length and SHA-256) and so
 * kept on disk by whoever reads an address's release (`hold`): null for anything the release does not list.
 */
export async function listed(path: string): Promise<ArrayBuffer | null> {
  const found = (await where()).record(path)
  return found ? fetchTile(found) : null
}

// ── Off-thread once-per-tile Bay pre-cooking (`BAY1` -> `BAYC`) ──
const MAGIC_BAYC = 0x43594142
const isCookedBay = (body: TileBuffer): boolean =>
  body.byteLength >= 4 && new DataView(body, 0, 4).getUint32(0, true) === MAGIC_BAYC

// BAYC v2 depends on the wall style, wire policy and bridge survey. Bump the recipe when
// cooking changes even if the Rust binary layout stays compatible.
let bridgeHash: Promise<string> | undefined
async function cookFormat(level: number, strip: boolean) {
  const survey = level ? 'coarse' : await (bridgeHash ??= surveyedBridges().then(b =>
    b ? sha256(new Uint8Array(b).slice().buffer) : 'none').catch(() => 'none'))
  const build = await cookDigest
  return survey && build ? `bayc2-1-${+STYLE_C}-${+strip}-${survey}-${build}` : ''
}

// ── Local unhashed tile validator + content-hash OPFS reuse (#1655) ──
interface LocalTileValidator { etag?: string; lastModified?: string; wireUrl?: string; sha256: string }
const LOCAL_VALIDATOR_STORAGE_KEY = 'vw.localTileValidators.v1'
const LOCAL_VALIDATOR_CAP = 512
let localValidators: Map<string, LocalTileValidator> | null = null

function loadLocalValidators(): Map<string, LocalTileValidator> {
  if (localValidators) return localValidators
  const map = new Map<string, LocalTileValidator>()
  try {
    const raw = globalThis.localStorage?.getItem(LOCAL_VALIDATOR_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string') continue
          const v = item[1] as Partial<LocalTileValidator> | null
          if (!v || typeof v.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(v.sha256)) continue
          map.set(item[0], {
            sha256: v.sha256,
            ...(typeof v.etag === 'string' && v.etag ? { etag: v.etag } : {}),
            ...(typeof v.lastModified === 'string' && v.lastModified ? { lastModified: v.lastModified } : {}),
            ...(typeof v.wireUrl === 'string' && v.wireUrl ? { wireUrl: v.wireUrl } : {}),
          })
        }
      }
    }
  } catch {}
  localValidators = map
  return map
}

function saveLocalValidators(map: Map<string, LocalTileValidator>): void {
  try {
    globalThis.localStorage?.setItem(LOCAL_VALIDATOR_STORAGE_KEY, JSON.stringify([...map.entries()]))
  } catch {}
}

function getLocalValidator(url: string): LocalTileValidator | undefined {
  return loadLocalValidators().get(url)
}

function setLocalValidator(url: string, validator: LocalTileValidator): void {
  const map = loadLocalValidators()
  map.delete(url)
  map.set(url, validator)
  while (map.size > LOCAL_VALIDATOR_CAP) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
  saveLocalValidators(map)
}

function deleteLocalValidator(url: string): void {
  const map = loadLocalValidators()
  if (map.delete(url)) saveLocalValidators(map)
}

// Keep the small lamp and wire indices alongside the cooked payload. They come from BAY1
// before the cook strips the wire rods. A digest covers both, including the split offset.
async function saveCooked(hash: string, format: string, tile: string, cooked: ArrayBuffer) {
  const lamps = lampTiles.get(tile)?.map(k => [k, Array.from(lampBuckets.get(k)!.get(tile)!)])
  const wires = wireTiles.get(tile)?.map(k => [k, Array.from(wireBuckets.get(k)!.get(tile)!)])
  const payload = new Blob([new Uint32Array([cooked.byteLength]), cooked, JSON.stringify({ lamps, wires, masts: wireMasts.get(tile) })])
  const sum = await sha256(await payload.arrayBuffer())
  await tileStore.put(hash, format, new Blob([sum, payload]))
}
async function readCooked(hash: string, format: string, tile: string) {
  const bytes = await tileStore.read(hash, format)
  if (!bytes || bytes.byteLength < 76) return null
  try {
    const decoder = new TextDecoder()
    if (await sha256(bytes.slice(64)) !== decoder.decode(new Uint8Array(bytes, 0, 64))) return null
    const view = new DataView(bytes), end = 68 + view.getUint32(64, true)
    if (end > bytes.byteLength || view.getUint32(68, true) !== MAGIC_BAYC || view.getUint32(72, true) !== 2) return null
    const { lamps, wires, masts } = JSON.parse(decoder.decode(new Uint8Array(bytes, end)))
    if (fixtureHash.get(tile) !== hash) {
      evictLamps(tile)
      evictWires(tile)
      if (lamps) storeLampBuckets(tile, new Map(lamps))
      if (wires) storeWireBuckets(tile, new Map(wires))
      if (masts) wireMasts.set(tile, masts)
      fixtureHash.set(tile, hash)
    }
    if (tile.startsWith('0/')) rememberFixtures(tile)
    return bytes.slice(68, end)
  } catch { return null }
}

let cookWorker: Worker | null = null
let cookBridgesSent = false
let cookSeq = 0
let cookFailures = 0
let cookIdleTimer: ReturnType<typeof setTimeout> | null = null
const cooking = new Map<number, { resolve: (out: ArrayBuffer) => void; reject: (err: Error) => void }>()

function clearCookIdle() {
  if (cookIdleTimer !== null) { clearTimeout(cookIdleTimer); cookIdleTimer = null }
}
function scheduleCookIdle() {
  if (DEVICE !== 'phone' || cooking.size > 0 || !cookWorker) return
  clearCookIdle()
  cookIdleTimer = setTimeout(() => {
    cookIdleTimer = null
    if (cooking.size === 0 && cookWorker) {
      cookWorker.terminate()
      cookWorker = null
      cookBridgesSent = false
    }
  }, 1200)
}
function stopCookWorker(reason: string) {
  clearCookIdle()
  const w = cookWorker
  cookWorker = null
  cookBridgesSent = false
  if (w) { try { w.terminate() } catch {} }
  const err = new Error(reason)
  for (const job of cooking.values()) job.reject(err)
  cooking.clear()
}
function ensureCookWorker(): Worker | null {
  if (!owns || typeof Worker !== 'function' || cookFailures >= 3) return null
  clearCookIdle()
  if (cookWorker) return cookWorker
  try {
    const w = shareCore(new Worker(new URL(`./bay-cook.ts${WASM_SHARED_QUERY}`, import.meta.url), { type: 'module' }))
    w.onmessage = (e: MessageEvent<{ id: number; cooked?: ArrayBuffer; invalid?: boolean; error?: string; buf?: ArrayBuffer }>) => {
      const job = cooking.get(e.data.id)
      if (!job) return
      cooking.delete(e.data.id)
      scheduleCookIdle()
      if (e.data.cooked) {
        cookFailures = 0
        job.resolve(e.data.cooked)
      } else if (e.data.invalid && e.data.buf) {
        job.resolve(e.data.buf)
      } else {
        cookFailures++
        if (e.data.buf) job.resolve(e.data.buf)
        else job.reject(new Error(e.data.error ?? 'bay cook failed'))
      }
    }
    w.onerror = () => {
      cookFailures++
      stopCookWorker('bay cook worker failed')
    }
    cookWorker = w
    cookBridgesSent = false
    return w
  } catch {
    cookFailures = 3
    return null
  }
}
/** True only for fine L0 `BAY1` packs (`gstep == 10 && tstep == 5`) where `level_street_mounds` runs (#1115). */
function isFineBay1(b: TileBuffer | null): boolean {
  if (!b || b.byteLength < 64) return false
  const dv = new DataView(b, 0, 36)
  return dv.getUint32(0, true) === 0x31594142 && dv.getInt32(16, true) === 10 && dv.getInt32(32, true) === 5
}

/**
 * Pre-cooks a raw `BAY1` tile into a flat `BAYC` pack once on the cook worker so main, mover, and sector cores
 * ingest it in < 0.5 ms. Falls back cleanly to raw `BAY1` (with `stripWireFixtures` on L0) when workers are absent
 * (Node tests) or if the cook worker fails.
 */
async function cookTile(raw: ArrayBuffer, stripWires: boolean): Promise<ArrayBuffer> {
  if (raw.byteLength < 64 || new DataView(raw, 0, 4).getUint32(0, true) !== 0x31594142) return raw
  const needsBridges = isFineBay1(raw)
  // Only fine L0 tiles run `level_street_mounds` and need `bridges.bin` installed before cooking; coarse L1/L2
  // tiles must never wait on the bridge download (#1115).
  const bridges = needsBridges ? await surveyedBridges().catch(() => null) : null
  const w = ensureCookWorker()
  if (!w) return stripWires ? stripWireFixtures(raw) : raw
  const id = ++cookSeq
  return new Promise<ArrayBuffer>((resolve, reject) => {
    cooking.set(id, { resolve, reject })
    try {
      if (needsBridges && !cookBridgesSent) {
        if (bridges && bridges.byteLength > 0) {
          // Copy into a fresh transferable ArrayBuffer (surveyedBridges may return SharedArrayBuffer on isolated pages).
          const copy = new Uint8Array(bridges.byteLength)
          copy.set(new Uint8Array(bridges))
          w.postMessage({ bridges: copy.buffer }, [copy.buffer])
        }
        cookBridgesSent = true
      }
      tally.cooks++
      w.postMessage({ id, buf: raw, stripWires, style: STYLE_C }, [raw])
    } catch (err) {
      cooking.delete(id)
      cookFailures++
      stopCookWorker(String((err as Error)?.message ?? err))
      resolve(stripWires ? stripWireFixtures(raw) : raw)
    }
  })
}

/**
 * Internal refcounted tile lookup for `share()` and `ground()`: keeps the cached `ArrayBuffer` alive while
 * any caller is cloning or ingesting it, and detaches evicted tile buffers immediately once readers finish (#544).
 */
/**
 * Bounds concurrent in-flight raw tile fetches + `bay-cook` jobs on phones (#1659): during boot, 30+ tiles
 * arriving together queue ~50 MB of raw `BAY1` ArrayBuffers behind the single serial cook worker before
 * `trimHeld()` can evict anything. Keeping 2 in-flight (1 fetching while 1 cooks, L0 prioritized) keeps
 * serial `bay-cook` saturated while capping in-flight raw tile RAM to ~3 MB.
 */
const MAX_PHONE_INFLIGHT_TILES = 2
let phoneInFlightTiles = 0
const phoneTileQueue: { priority: number; run: () => void }[] = []
function runBoundedPhoneTile<T>(level: number, fn: () => Promise<T>): Promise<T> {
  if (DEVICE !== 'phone' || !owns) return fn()
  const start = (): Promise<T> => {
    phoneInFlightTiles++
    return fn().finally(() => {
      phoneInFlightTiles--
      if (phoneTileQueue.length > 0 && phoneInFlightTiles < MAX_PHONE_INFLIGHT_TILES) {
        let best = 0
        for (let i = 1; i < phoneTileQueue.length; i++) {
          if (phoneTileQueue[i].priority < phoneTileQueue[best].priority) best = i
        }
        const next = phoneTileQueue.splice(best, 1)[0]
        next.run()
      }
    })
  }
  if (phoneInFlightTiles < MAX_PHONE_INFLIGHT_TILES) return start()
  return new Promise<T>((resolve, reject) => {
    phoneTileQueue.push({ priority: level, run: () => { start().then(resolve, reject) } })
  })
}

async function acquireTile(level: number, key: string, pin = false, consumer?: string): Promise<{ body: TileBuffer | null; release: () => void }> {
  const source = await where()
  // Publish the in-flight request in the same turn as the lookup, even when several workers arrive together.
  // The cook worker always uses the first compiled module. Even when the
  // BAYC version matches, other builds must infer their own wall flags from
  // BAY1. Both forms share the byte budget and street fixture index.
  const rawOnly = !cookBuild || (consumer !== undefined && consumer !== cookBuild)
  const tile = `${level}/${key}`
  const name = rawOnly ? 'raw:' + tile : tile, had = bytesHeld.get(name)
  const makeRelease = (e: HeldTile) => {
    let released = false
    return () => {
      if (released) return
      released = true
      e.readers--
      tryReleaseTile(e)
      if (!e.evicted && e.readers === 0 && heldTotal > HOLD.bytes && canPackTiles()) schedulePack()
    }
  }
  if (had) {
    had.used = ++heldClock
    had.hits++
    if (pin) had.pinned = true
    had.readers++
    tally.shared++
    const release = makeRelease(had)
    if (had.pending) {
      try {
        const body = await had.pending
        return { body, release }
      } catch (err) {
        release()
        throw err
      }
    }
    if (had.packed) {
      const packed = had.packed
      const inflating = inflateTile(packed).then((body) => {
        if (bytesHeld.get(name) === had && had.pending === inflating) {
          had.pending = null
          had.raw = body
          had.packed = null
          releaseBuffer(packed)
          heldTotal += body.byteLength - had.size
          had.size = body.byteLength
          trimHeld(had)
        }
        return body
      }, (err) => {
        if (bytesHeld.get(name) === had && had.pending === inflating) {
          had.pending = null
          dropHeld(name, had)
          tally.held = heldTotal
        }
        throw err
      })
      had.pending = inflating
      try {
        const body = await inflating
        return { body, release }
      } catch (err) {
        release()
        throw err
      }
    }
    return { body: had.raw, release }
  }
  const found = source.find(level, key)
  if (!found) { tally.water++; return { body: null, release: () => {} } }
  const req = runBoundedPhoneTile(level, async () => {
    const canStore = !rawOnly && get === fetchStored && tileStore.enabled
    const stripWires = level === 0 && CATENARY_WIRES_ON
    const format = canStore ? await cookFormat(level, stripWires) : ''
    const manifestHash = canStore && source.checked ? found.sha256 : undefined
    if (manifestHash && format) {
      const hit = await readCooked(manifestHash, format, tile)
      if (hit) { tally.cookedHits++; return toStreamTileBuffer(hit) }
    }
    if (canStore && !manifestHash && format) {
      const local = await fetchLocalTile(found, format, tile)
      if (local.cooked) return toStreamTileBuffer(local.cooked)
      if (!local.raw) return null
      if (level === 0) fit(tile, local.raw, local.sha256)
      const cooked = await cookTile(local.raw, stripWires)
      if (local.sha256 && isCookedBay(cooked)) void saveCooked(local.sha256, format, tile, cooked).catch(() => {})
      return toStreamTileBuffer(cooked)
    }
    const raw = await fetchTile(found)
    if (!raw) return null
    const saveHash = manifestHash && !found.listed
      ? (await digest(raw) ?? undefined)
      : manifestHash
    if (level === 0) fit(tile, raw, saveHash)
    const cooked = rawOnly ? (stripWires ? stripWireFixtures(raw) : raw) : await cookTile(raw, stripWires)
    if (saveHash && format && isCookedBay(cooked)) void saveCooked(saveHash, format, tile, cooked).catch(() => {})
    return toStreamTileBuffer(cooked)
  })
  const entry: HeldTile = { pending: req, raw: null, packed: null, size: 0, used: ++heldClock, hits: 1, readers: 1, evicted: false, pinned: pin }
  bytesHeld.set(name, entry)
  const release = makeRelease(entry)
  try {
    const body = await req
    entry.pending = null
    entry.raw = body
    entry.size = body?.byteLength ?? 0
    heldTotal += entry.size
    trimHeld(entry)
    const parts = key.split('_')
    const tx = Number(parts[0]), tz = Number(parts[1]), sz = source.levels[level]?.size ?? 0
    if (sz > 0 && Number.isFinite(tx) && Number.isFinite(tz)) tileArrived(level, tx * sz, tz * sz, sz)
    return { body, release }
  } catch (e) {
    // Not kept: the next core to want it asks again.
    entry.pending = null
    if (bytesHeld.get(name) === entry) bytesHeld.delete(name)
    entry.evicted = true
    release()
    throw e
  }
}

/** A tile's bytes, fetched once however many cores want it. Null for water. Throws where a tile that should come does not. */
export async function tile(level: number, key: string): Promise<ArrayBufferLike | null> {
  const { body, release } = await acquireTile(level, key, true)
  release()
  return body
}
/**
 * Fetches a locally served unhashed tile with HTTP conditional revalidation (`If-None-Match`/`If-Modified-Since` ->
 * `304 Not Modified`) and content-hash (`sha256(raw)`) OPFS cooked lookup (#1655). Automatically invalidates when
 * tile bytes on disk or `cookFormat` (`core.wasm`, `bridges.bin`, `STYLE_C`, wire policy) change.
 */
async function fetchLocalTile(
  found: NonNullable<ReturnType<Source['find']>>,
  format: string,
  tile: string,
): Promise<{ cooked: ArrayBuffer | null; raw: ArrayBuffer | null; sha256?: string }> {
  const saved = getLocalValidator(found.url)
  if (saved && (saved.etag || saved.lastModified)) {
    // Revalidate against the exact resource URL that issued the validator (e.g. `.br` wire copy vs plain `.bay`, #1655).
    const checkUrl = saved.wireUrl || found.url
    const isPlain = checkUrl === found.url
    const headers: { [key: string]: string } = {}
    if (saved.etag) headers['If-None-Match'] = saved.etag
    if (saved.lastModified) headers['If-Modified-Since'] = saved.lastModified
    const ac = typeof AbortController === 'function' ? new AbortController() : null
    let onAbort: (() => void) | null = null
    const timer = ac && fetchTimeout > 0 && Number.isFinite(fetchTimeout)
      ? setTimeout(() => ac.abort(new Error('tile fetch timeout')), fetchTimeout)
      : null
    let busy = false
    try {
      const priority = (found.level ?? 2) < 2 ? 'high' : 'auto'
      if (priority === 'high') { streamBusy.high++; busy = true }
      tally.fetched++
      const req = fetch(checkUrl, { headers, cache: 'no-cache', signal: ac?.signal, priority } as RequestInit)
      const answer = await (ac
        ? Promise.race([req, new Promise<never>((_, rej) => { onAbort = () => rej(new Error('tile fetch timeout')); ac.signal.addEventListener('abort', onAbort, { once: true }) })])
        : req)
      if (answer.status === 304) {
        tally.localRevalidated++
        const hit = await readCooked(saved.sha256, format, tile)
        if (hit) { tally.cookedHits++; return { cooked: hit, raw: null, sha256: saved.sha256 } }
        const wire = await readStored(saved.sha256)
        if (wire) { tally.wireHits++; return { cooked: null, raw: wire, sha256: saved.sha256 } }
        deleteLocalValidator(found.url)
      } else if (answer.status === 404 || answer.status === 204) {
        // Never turn a conditional 404 into cached water directly (a host may serve `.br`-only or switch plain/`.br`):
        // drop the stale validator and let `fetchTile` (`fetchStored`) check `.br` and plain cleanly.
        deleteLocalValidator(found.url)
      } else if (answer.ok) {
        if (isPlain) {
          const read = answer.arrayBuffer()
          const body = await (ac
            ? Promise.race([read, new Promise<never>((_, rej) => { if (ac.signal.aborted) rej(new Error('tile fetch timeout')); else ac.signal.addEventListener('abort', () => rej(new Error('tile fetch timeout')), { once: true }) })])
            : read)
          if (!body.byteLength) { deleteLocalValidator(found.url); return { cooked: null, raw: null } }
          tally.bytes += body.byteLength
          return resolveLocalTileBody(found.url, body, answer.headers.get('etag'), answer.headers.get('last-modified'), found.url, format, tile)
        }
        // A stored `.br` copy changed on disk: drop the stale validator and let `fetchTile` (`fetchStored`) decode it.
        deleteLocalValidator(found.url)
        void answer.body?.cancel?.().catch(() => {})
      }
    } catch {
      // Fall back to standard retried fetchTile below.
    } finally {
      if (busy) streamBusy.high--
      if (timer !== null) clearTimeout(timer)
      if (ac && onAbort) ac.signal.removeEventListener('abort', onAbort)
    }
  }
  const meta: { etag?: string | null; lastModified?: string | null; wireUrl?: string | null } = {}
  const body = await fetchTile(found, meta)
  if (!body) return { cooked: null, raw: null }
  return resolveLocalTileBody(found.url, body, meta.etag ?? null, meta.lastModified ?? null, meta.wireUrl ?? found.url, format, tile)
}

async function resolveLocalTileBody(
  url: string,
  body: ArrayBuffer,
  etag: string | null,
  lastModified: string | null,
  wireUrl: string,
  format: string,
  tile: string,
): Promise<{ cooked: ArrayBuffer | null; raw: ArrayBuffer | null; sha256?: string }> {
  tally.digests++
  const contentHash = await digest(body)
  if (!contentHash) return { cooked: null, raw: body }
  if (etag || lastModified) {
    setLocalValidator(url, {
      sha256: contentHash,
      ...(etag ? { etag } : {}),
      ...(lastModified ? { lastModified } : {}),
      ...(wireUrl && wireUrl !== url ? { wireUrl } : {}),
    })
  }
  const hit = await readCooked(contentHash, format, tile)
  if (hit) { tally.cookedHits++; return { cooked: hit, raw: null, sha256: contentHash } }
  if (DEVICE !== 'phone' && (etag || lastModified)) {
    void saveStored(contentHash, body.slice(0))
  }
  return { cooked: null, raw: body, sha256: contentHash }
}

async function fetchTile(
  found: NonNullable<ReturnType<Source['find']>>,
  meta?: { etag?: string | null; lastModified?: string | null; wireUrl?: string | null },
): Promise<ArrayBuffer | null> {
  const hash = get === fetchStored && tileStore.enabled && found.level !== undefined ? found.sha256 : undefined
  if (hash) {
    const hit = await readStored(hash)
    if (hit && hit.byteLength === found.bytes) { tally.wireHits++; return hit }
  }
  for (let again = 0; ; again++) {
    tally.fetched++
    const ac = typeof AbortController === 'function' ? new AbortController() : null
    let timedOut = false
    let onAbort: (() => void) | null = null
    const timer = ac && fetchTimeout > 0 && Number.isFinite(fetchTimeout)
      ? setTimeout(() => { timedOut = true; ac.abort(new Error('tile fetch timeout')) }, fetchTimeout)
      : null
    let answer: Response | null = null
    let mismatch = ''
    let busy = false
    try {
      const priority = (found.level ?? 2) < 2 ? 'high' : 'auto'
      // Near terrain on the wire: a kept Place's download waits for it (offline.ts).
      if (priority === 'high') { streamBusy.high++; busy = true }
      // A corrupt member retries loose and still passes through the release digest check below.
      let fromPack = false
      const loose = () => hash ? fetchStored(found.url, { signal: ac?.signal, priority }, hash) : get(found.url, { signal: ac?.signal, priority })
      const req = again === 0 && found.pack && found.member
        ? readPackedBytes(found.pack, found.member, priority).then(bytes => {
          ac?.signal.throwIfAborted()
          if (!bytes || bytes.byteLength !== found.bytes) return loose()
          fromPack = true
          return new Response(bytes)
        })
        : loose()
      answer = await (ac
        ? Promise.race([req, new Promise<never>((_, rej) => { onAbort = () => rej(new Error('tile fetch timeout')); ac.signal.addEventListener('abort', onAbort, { once: true }) })])
        : req)
      // Under the page server a 404 or 204 is a place nobody made: sea. In a release a listed tile is never water.
      if (answer && !found.listed && (answer.status === 404 || answer.status === 204)) return null
      if (answer?.ok) {
        const read = answer.arrayBuffer()
        const body = await (ac
          ? Promise.race([read, new Promise<never>((_, rej) => { if (ac.signal.aborted) rej(new Error('tile fetch timeout')); else ac.signal.addEventListener('abort', () => rej(new Error('tile fetch timeout')), { once: true }) })])
          : read)
        if (!found.listed && !body.byteLength) return null
        if (meta) {
          meta.etag = answer.headers?.get('etag') ?? null
          meta.lastModified = answer.headers?.get('last-modified') ?? null
          meta.wireUrl = wireOf(answer, found.url)
        }
        // What the manifest says it is: a host that sends Brotli without saying so, or a file cut short, is caught here.
        if (found.bytes === undefined) { tally.bytes += body.byteLength; return body }
        if (body.byteLength !== found.bytes) {
          mismatch = `size mismatch (got ${body.byteLength}, expected ${found.bytes})`
          if (!fromPack) evictCorruptAsset(wireOf(answer, found.url))
        } else if (!found.sha256) {
          tally.bytes += body.byteLength
          return body
        } else {
          // Skip redundant SHA-256 on already-verified SW-immutable cache hits or in-session immutable cache hits
          // (exact byteLength was just checked above); network-fetched tiles always run full SHA-256 verification.
          const swActive = !!globalThis.navigator?.serviceWorker?.controller
          const swVerified = swActive && answer.headers?.get('x-vw-verified') === found.sha256
          const immutableHit = verifiedTiles.has(`${found.url}\0${found.bytes}\0${found.sha256}`)
            && /\bimmutable\b/i.test(answer.headers?.get('cache-control') ?? '')
          if (swVerified || immutableHit) {
            tally.bytes += body.byteLength
            tally.verifiedHits++
            return body
          }
          tally.digests++
          const sum = await digest(body)
          if ((sum ?? found.sha256) === found.sha256) {
            tally.bytes += body.byteLength
            if (sum) {
              if (fromPack && hash) void saveStored(hash, body)
              if (!fromPack) markVerified(found.url, found.bytes, found.sha256, wireOf(answer, found.url))
              passed(found.url, body)
            }
            return body
          }
          mismatch = `sha256 mismatch (got ${String(sum).slice(0, 12)}, expected ${found.sha256.slice(0, 12)})`
          if (!fromPack) evictCorruptAsset(wireOf(answer, found.url))
        }
      }
    } catch {
      if (timedOut) tally.timedOut++
    } finally {
      if (busy) streamBusy.high--
      if (timer !== null) clearTimeout(timer)
      if (ac && onAbort) ac.signal.removeEventListener('abort', onAbort)
    }
    if (again >= tries) {
      const errMsg = `${new URL(found.url).pathname}: ${timedOut ? 'timeout' : mismatch || (answer ? answer.status : 'no answer')}`
      tally.failed++
      tally.lastError = errMsg
      throw new Error(errMsg)
    }
    tally.retried++
    await pause(wait * 2 ** again)
  }
}

// ── A worker's side: it asks the page for tiles over a port the page gives it (`share`) ──
type Said = { id: number; body?: TileBuffer | null; error?: string }
let port: MessagePort | null = null, portCame: (p: MessagePort) => void = () => {}
const portReady = new Promise<MessagePort>((r) => (portCame = r))
let wasmCame: (m: WebAssembly.Module | null) => void = () => {}
const wasmReady = new Promise<WebAssembly.Module | null>((r) => (wasmCame = r))
let wasmResolved = false, initialBuild = 'stock', openGeneration = 0
const deliverWasm = (m: WebAssembly.Module | null) => { if (!wasmResolved) { wasmResolved = true; wasmCame(m) } }
let toldLevels: Level[] = LEVELS, toldKeep = HOLD.keep
/** The sizes of tile this world is cut in, the finest first. */
export const levels = (): readonly Level[] => toldLevels
let toldHeroes: Landmark[] | undefined, toldSquares: TileBuffer | null | undefined, toldKerbs: TileBuffer | null | undefined, toldBridges: TileBuffer | null | undefined
let toldLandmarks: TileBuffer | null | undefined, toldTunnels: TileBuffer | null | undefined, toldRules: TileBuffer | null | undefined
let toldAckPacks = false
const waiting = new Map<number, (s: Said) => void>()
let asks = 0
/** The cores this context opened: what they hold is reported to the page (`memory`). */
const opened: Core[] = []
if (typeof document === 'undefined' && typeof self !== 'undefined') {
  // The page's first messages to a worker that streams the Bay (`{ wasm }` then `{ tiles, ... }`).
  // These belong to this module alone: the worker's own handler (worker.ts, mover.ts) never sees them,
  // since this listener was added first, when this module was evaluated.
  self.addEventListener('message', (e: MessageEvent) => {
    const told = e.data as { wasm?: WebAssembly.Module | null; build?: string; tiles?: MessagePort; ackPacks?: boolean; levels?: Level[]; keep?: number[]; heroes?: Landmark[]; squares?: TileBuffer | null; kerbs?: TileBuffer | null; bridges?: TileBuffer | null; landmarks?: TileBuffer | null; tunnels?: TileBuffer | null; rules?: TileBuffer | null } | null
    if (!told) return
    if ('wasm' in told && !told.tiles) {
      e.stopImmediatePropagation()
      initialBuild = told.build ?? 'stock'
      deliverWasm(told.wasm ?? null)
      return
    }
    if (!told.tiles) return
    e.stopImmediatePropagation()
    if ('wasm' in told) deliverWasm(told.wasm ?? null)
    port = told.tiles; toldAckPacks = Boolean(told.ackPacks); toldLevels = told.levels ?? LEVELS; toldKeep = clampWorkerKeep(told.keep ?? HOLD.keep)
    toldHeroes = told.heroes; toldSquares = told.squares; toldKerbs = told.kerbs; toldBridges = told.bridges
    toldLandmarks = told.landmarks; toldTunnels = told.tunnels; toldRules = told.rules
    port.onmessage = (m: MessageEvent<Said | { memory: true } | { ping: number }>) => {
      // Answered at once, whatever this worker is waiting on: the page knows it is there (`silent`).
      if ('ping' in m.data) return port!.postMessage({ pong: m.data.ping })
      if ('memory' in m.data) return port!.postMessage({ memory: opened.reduce((n, c) => n + c.memory.buffer.byteLength, 0) })
      const s = m.data as Said
      waiting.get(s.id)?.(s); waiting.delete(s.id)
    }
    portCame(port)
  })
}
/** A tile's bytes in a worker: asked of the page. */
async function fromPage(level: number, key: string, consumer?: string): Promise<TileBuffer | null> {
  const p = await portReady, id = ++asks
  const s = await new Promise<Said>((r) => { waiting.set(id, r); p.postMessage({ id, level, key, consumer }) })
  if (s.error) throw new Error(s.error)
  return s.body ?? null
}

// ── Compiled WebAssembly.Module cache on the page (compile once, instantiate in every worker) ──
const compiledModules = new Map<string, Promise<WebAssembly.Module>>()
let defaultCoreModule: Promise<WebAssembly.Module> | null = null
let cookDigest: Promise<string | null> | undefined
let cookModule: WebAssembly.Module | undefined, cookBuild: string | undefined
const tileBuild = new WeakMap<object, string>()

async function fetchAndCompile(url: string): Promise<WebAssembly.Module> {
  // Bound both the original realm pin and a retry on a refreshed pin.
  // compileCore evicts the rejected promise so the same digest can retry.
  if (buildOf(url) !== 'other') return readTimed(url, async response => {
    if (!response.ok) throw new Error(`${url}: ${response.status}`)
    if (typeof WebAssembly.compileStreaming === 'function' && response.headers.get('content-type') === 'application/wasm') {
      return WebAssembly.compileStreaming(response)
    }
    return WebAssembly.compile(await response.arrayBuffer())
  }, fetchTimeout, fetch)
  // Static builds also serve the stock module at an unversioned URL. Hash the
  // same response that gets compiled. Never reuse a cook under the name "stock".
  const req = fetch(url)
  if (!defaultCoreModule && tileStore.enabled) {
    cookDigest = req.then(r => r.clone().arrayBuffer()).then(sha256).catch(() => null)
  }
  if (typeof WebAssembly.compileStreaming === 'function') {
    try {
      return await WebAssembly.compileStreaming(req)
    } catch (err) {
      const res = await req.catch(() => null)
      if (!res || !res.ok) throw err
      if (res.bodyUsed) {
        const retry = await fetch(url)
        if (!retry.ok) throw new Error(`${url}: ${retry.status}`)
        return WebAssembly.compile(await retry.arrayBuffer())
      }
      return WebAssembly.compile(await res.arrayBuffer())
    }
  }
  const res = await req
  if (!res.ok) throw new Error(`${url}: ${res.status}`)
  return WebAssembly.compile(await res.arrayBuffer())
}

/** Compiles `core.wasm` once per URL via `compileStreaming` (with `compile(arrayBuffer)` fallback) and caches the module. */
export function compileCore(url: string): Promise<WebAssembly.Module> {
  let p = compiledModules.get(url)
  if (!p) {
    p = fetchAndCompile(url)
    compiledModules.set(url, p)
    p.catch(() => {
      if (compiledModules.get(url) === p) compiledModules.delete(url)
      if (defaultCoreModule === p) defaultCoreModule = null
    })
  }
  if (!defaultCoreModule) {
    defaultCoreModule = p
    void p.then(module => {
      cookModule = module
      const build = buildOf(url)
      cookBuild = build === 'other' ? 'stock' : build
      if (build !== 'other') cookDigest = Promise.resolve(build)
    }, () => {})
  }
  return p
}

/** The exact module used for a shared page and its initial workers. The stream
 * confirms this snapshot on join, or advertises a newer one if a swap raced boot. */
export let bootCoreURL: string | undefined
export let bootCoreModule: WebAssembly.Module | undefined
let stockURL: string | undefined
type WorkerModule = { wasm: WebAssembly.Module; build: string }
let stockModule: Promise<WorkerModule> | undefined
const buildOf = (url: string) => /^\/page\/core\.wasm\?v=([a-f0-9]{64})$/.exec(url)?.[1] ?? 'other'

// Load the independent stock URL only on recovery. The file can contain the
// very same failing bytes. In that case leave the worker on its retry backoff.
function recoveryModule(failed: string): Promise<WorkerModule> {
  stockModule ??= readTimed(stockURL!, async r => {
    if (!r.ok) throw new Error('Stock core unavailable')
    const bytes = await r.arrayBuffer()
    return { wasm: await WebAssembly.compile(bytes), build: await digest(bytes) ?? 'stock' }
  })
  const loading = stockModule
  return loading.then(result => {
    if (result.build === buildOf(failed)) throw new Error('Stock core matches the rejected build')
    return result
  }).catch(err => {
    if (stockModule === loading) stockModule = undefined
    throw err
  })
}

export async function openPageCore<T>(stock: string): Promise<T> {
  if (!WORLD?.core) return open<T>(stock, { deferSurvey: true })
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
  const instance = await open<T>(url, { deferSurvey: true })
  stockURL = stock
  bootCoreModule = await compileCore(url)
  bootCoreURL = url
  return instance
}

/** Returns the cached compiled `WebAssembly.Module` promise for `url` (or the default core), if any. */
export const compiledCore = (url?: string): Promise<WebAssembly.Module> | null =>
  url ? (compiledModules.get(url) ?? null) : defaultCoreModule

/** Sends the page's compiled `WebAssembly.Module` to a standalone fine-core worker (`streetfaces.ts`, `robotaxi-maker.ts`). */
export function shareCore(worker: Worker): Worker {
  const modPromise = defaultCoreModule
  if (modPromise) {
    void modPromise.then(
      (wasm) => { try { worker.postMessage({ wasm }) } catch {} },
      () => { try { worker.postMessage({ wasm: null }) } catch {} },
    )
  } else {
    try { worker.postMessage({ wasm: null }) } catch {}
  }
  return worker
}

export type StaticPackKind = 'landmarks' | 'kerbs'
export interface PackReleaseGuard {
  beginPrepare(): void
  endPrepare(applied: boolean): void
  beginHandoff(): void
  endHandoff(): void
  track(kind: StaticPackKind, buf: ArrayBuffer): void
  clear(): void
  readonly activePrepares: number
  readonly activeHandoffs: number
  readonly applied: boolean
  readonly scheduled: boolean
  readonly releasedCount: number
}
/**
 * Guards main-thread static-pack (`landmarks.bin` + `kerbs.bin`) ArrayBuffer reclamation on non-isolated phones
 * (#1659): never releases while any page prepare or worker handoff is active, detaches buffers cleanly once idle,
 * and clears cached promises so a later recycled worker re-fetches intact buffers instead of reading detached ones.
 */
export function createPackReleaseGuard(opts: {
  canRelease: () => boolean
  onRelease: (kind: StaticPackKind, buf: ArrayBuffer) => void
  delayMs?: number
}): PackReleaseGuard {
  const delayMs = opts.delayMs ?? 300
  const tracked: { landmarks: ArrayBuffer | null; kerbs: ArrayBuffer | null } = { landmarks: null, kerbs: null }
  let activePrepares = 0
  let activeHandoffs = 0
  let applied = false
  let releasedCount = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  const clear = () => {
    if (timer !== null) { clearTimeout(timer); timer = null }
  }
  const canRunNow = () => opts.canRelease() && applied && activePrepares === 0 && activeHandoffs === 0
  const schedule = () => {
    if (!canRunNow()) return
    clear()
    timer = setTimeout(() => {
      timer = null
      if (!canRunNow()) return
      for (const kind of ['landmarks', 'kerbs'] as const) {
        const buf = tracked[kind]
        if (!buf) continue
        tracked[kind] = null
        releasedCount++
        opts.onRelease(kind, buf)
      }
    }, delayMs)
  }
  return {
    beginPrepare() { activePrepares++; clear() },
    endPrepare(ok: boolean) {
      activePrepares = Math.max(0, activePrepares - 1)
      if (ok) applied = true
      if (activePrepares === 0) schedule()
    },
    beginHandoff() { activeHandoffs++; clear() },
    endHandoff() {
      activeHandoffs = Math.max(0, activeHandoffs - 1)
      if (activeHandoffs === 0) schedule()
    },
    track(kind, buf) { tracked[kind] = buf },
    clear,
    get activePrepares() { return activePrepares },
    get activeHandoffs() { return activeHandoffs },
    get applied() { return applied },
    get scheduled() { return timer !== null },
    get releasedCount() { return releasedCount },
  }
}

let phoneShareChain: Promise<void> = Promise.resolve()
const mainPackReleaseGuard = createPackReleaseGuard({
  canRelease: () => owns && DEVICE === 'phone' && !canShareBuffer(),
  onRelease: (kind, buf) => {
    if (kind === 'landmarks') landmarksPack = null
    else kerbing = null
    releaseBuffer(buf)
  },
  delayMs: 300,
})

/**
 * The page's side: gives a worker the compiled Wasm module immediately, then a port to ask for tiles on (where it
 * streams the Bay), answers it, and asks it every second whether it is there: a worker ended without a word (a tab
 * out of memory) is known by its silence.
 */
export function share(worker: Worker, roadContacts = false, source?: {
  rejected?: string; url: string | null; module: WebAssembly.Module | null
}): Worker {
  if (roadContacts) {
    movers.add(worker)
    if (contactMarks) worker.postMessage({ roadMarks: contactMarks })
  }
  const { port1, port2 } = new MessageChannel()
  const entry = { port: port1, build: 'pending', memory: { bytes: 0 }, owed: false, missed: 0 }
  let ping: ReturnType<typeof setInterval> | null = null
  let terminated = false
  let ackPacks: (() => void) | null = null
  let packsAcked = false
  const resolvePacks = () => {
    if (packsAcked) return
    packsAcked = true
    const fn = ackPacks
    ackPacks = null
    fn?.()
  }
  // Hand down the page's compiled WebAssembly.Module right away when available so workers instantiate immediately
  // with zero re-fetch and zero re-compile, without waiting for kerbs.bin / bridges.bin / manifest.json.
  let sentWasm = false
  const rejected = source?.rejected
  const active = source?.module ?? bootCoreModule
  const activeURL = source?.module ? source.url : bootCoreURL
  const modPromise = active ? Promise.resolve(active) : defaultCoreModule
  if (rejected && stockURL) {
    sentWasm = true
    void recoveryModule(rejected).then(
      result => { if (!terminated) worker.postMessage(result) },
      err => { if (!terminated) worker.dispatchEvent(new ErrorEvent('error', { message: String(err) })) },
    )
  } else if (modPromise) {
    sentWasm = true
    void modPromise.then(
      (wasm) => { if (!terminated) worker.postMessage({ wasm, build: activeURL ? buildOf(activeURL) : 'stock' }) },
      () => { if (!terminated) worker.postMessage({ wasm: null }) },
    )
  }
  port1.onmessage = async (m: MessageEvent<{ id: number; level: number; key: string; consumer?: string } | { build: string } | { memory: number } | { pong: number } | { packsApplied: true }>) => {
    entry.owed = false; entry.missed = 0
    if ('packsApplied' in m.data) { resolvePacks(); return }
    if ('build' in m.data) { entry.build = m.data.build; workersChanged(); return }
    if ('pong' in m.data) return
    if ('memory' in m.data) { entry.memory.bytes = m.data.memory; return }
    const { id, level, key } = m.data
    try {
      const { body, release } = await acquireTile(level, key, false, m.data.consumer)
      try { port1.postMessage({ id, body } satisfies Said) } finally { release() }
    } catch (e) { port1.postMessage({ id, error: String((e as Error).message ?? e) } satisfies Said) }
  }
  const give = (levels: Level[], h: Landmark[], sq: TileBuffer | null, kb: TileBuffer | null, br: TileBuffer | null, lm: TileBuffer | null, tn: TileBuffer | null, rl: TileBuffer | null, ackPacks: boolean) =>
    worker.postMessage({ tiles: port2, ...(ackPacks ? { ackPacks: true } : {}), ...(sentWasm ? {} : { wasm: null }), levels, keep: HOLD.keep, heroes: h, squares: sq, kerbs: kb, bridges: br, landmarks: lm, tunnels: tn, rules: rl }, [port2])
  // Hand levels, landmarks, marked squares, surveyed kerbs, bridges, streamed landmark/tunnel/rule packs once from the page so workers never duplicate /bay/ fetches (#82, #228, #1505).
  // Start the 1 Hz ping watchdog only after `port2` is transferred so slow bootstrap or metadata fetches never kill healthy workers (#330).
  // On non-isolated phones (`!canShareBuffer()`), serialize the 26 MB static-pack structured-clone handoff one worker
  // at a time so 3 workers never clone `landmarks.bin` simultaneously onto the boot peak (#1659).
  const serializePhoneHandoff = owns && DEVICE === 'phone' && !canShareBuffer() && typeof document !== 'undefined'
  mainPackReleaseGuard.beginHandoff()
  const runHandoff = async () => {
    try {
      const [levels, h, sq, kb, br, lm, tn, rl] = await Promise.all([
        STREAM ? where().then((s) => s.levels, () => LEVELS) : Promise.resolve(LEVELS),
        ON ? heroes() : Promise.resolve([]),
        ON && FRAME === '10n4250' ? markedSquares() : Promise.resolve(null),
        ON && FRAME === '10n4250' ? surveyedKerbs() : Promise.resolve(null),
        ON && FRAME === '10n4250' ? surveyedBridges() : Promise.resolve(null),
        ON && FRAME === '10n4250' ? streamedLandmarks() : Promise.resolve(null),
        ON && FRAME === '10n4250' ? streamedTunnels() : Promise.resolve(null),
        ON && FRAME === '10n4250' ? streamedRules() : Promise.resolve(null),
      ])
      if (terminated) return
      give(levels, h, sq, kb, br, lm, tn, rl, serializePhoneHandoff)
      // Silence is counted in pings gone unanswered, a second apart, not in time: a page whose timers slept (a tab in the
      // background) or whose own thread stalled sends none meanwhile, so it does not take its workers for gone.
      ping = setInterval(() => { if (entry.owed) entry.missed++; entry.owed = true; port1.postMessage({ ping: 1 }) }, 1000)
      if (serializePhoneHandoff && !packsAcked && !terminated && lm && lm.byteLength > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => { ackPacks = null; resolve() }, 1500)
          ackPacks = () => { clearTimeout(timer); resolve() }
        })
      }
    } finally {
      mainPackReleaseGuard.endHandoff()
    }
  }
  if (serializePhoneHandoff) {
    const next = phoneShareChain.then(runHandoff, runHandoff)
    phoneShareChain = next.catch(() => {})
  } else {
    void runHandoff()
  }
  sharing.set(worker, entry)
  workersChanged()
  // Let go of with the worker.
  const end = worker.terminate.bind(worker)
  ending.set(worker, end)
  worker.terminate = () => { terminated = true; resolvePacks(); if (ping !== null) { clearInterval(ping); ping = null } sharing.delete(worker); movers.delete(worker); port1.close(); end(); workersChanged() }
  return worker
}
const ending = new WeakMap<Worker, () => void>()
/** For the checks: ends a worker as a tab out of memory would, without a word and still watched, so the page must find it gone. */
export const end = (worker: Worker | null | undefined) => { if (worker) ending.get(worker)?.() }
const sharing = new Map<Worker, { port: MessagePort; build: string; memory: { bytes: number }; owed: boolean; missed: number }>()
// Defer until the caller has installed or removed the worker in its pool.
export const workerBuilds = new EventTarget()
let queuedBuildNotice = false
function workersChanged() {
  if (queuedBuildNotice || !WORLD) return
  queuedBuildNotice = true
  queueMicrotask(() => { queuedBuildNotice = false; workerBuilds.dispatchEvent(new Event('change')) })
}
export const workerBuild = (worker: Worker | null) => worker ? sharing.get(worker)?.build ?? 'pending' : 'idle'

/** How long a worker given a port (`share`) has said nothing, ms: a second for each ping it has let pass. */
export const silent = (worker: Worker | null): number => { const e = worker && sharing.get(worker); return e ? e.missed * 1000 : 0 }
/** What every core holds, in bytes of its memory (#450): the page's own and each worker's, as each last said. */
export async function memory(): Promise<{ page: number; workers: number[]; tiles: number }> {
  for (const s of sharing.values()) s.port.postMessage({ memory: true })
  await pause(150)
  while (packingLoop) await packingLoop
  return { page: opened.reduce((n, c) => n + c.memory.buffer.byteLength, 0), workers: [...sharing.values()].map((s) => s.memory.bytes), tiles: heldTotal }
}

/** Detach just this caller, leaving a shared compile or tile fetch alive. */
export function untilCancelled<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    if (signal.aborted) stop()
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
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

async function instantiateFromUrl(url: string): Promise<Core> {
  if (owns) {
    const mod = await compileCore(url)
    return (await WebAssembly.instantiate(mod, {})).exports as unknown as Core
  }
  if (typeof WebAssembly.instantiateStreaming === 'function') {
    try {
      return (await WebAssembly.instantiateStreaming(fetch(url), {})).instance.exports as unknown as Core
    } catch (err) {
      if (err instanceof TypeError || /mime|wasm|streaming/i.test(String(err))) {
        const res = await fetch(url)
        if (!res.ok) throw new Error(`${url}: ${res.status}`)
        return (await WebAssembly.instantiate(await res.arrayBuffer(), {})).instance.exports as unknown as Core
      }
      throw err
    }
  }
  const res = await fetch(url)
  if (!res.ok) throw new Error(`${url}: ${res.status}`)
  return (await WebAssembly.instantiate(await res.arrayBuffer(), {})).instance.exports as unknown as Core
}

/** A core from its address (or pre-compiled module), holding the Bay's packs where the page asked for the Bay. */
export async function open<T>(url: string, opts?: OpenOptions): Promise<T> {
  if (owns || !SHARED_WASM) return openInstance<T>(url, opts)
  // A receipt from the page only confirms dispatch. Report the module the
  // worker actually prepared, and ignore any superseded open still in flight.
  const generation = ++openGeneration
  let build = 'failed'
  try {
    const instance = await openInstance<T>(url, opts)
    build = opts?.module || opts?.fresh ? buildOf(url) : initialBuild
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
  if (!owns && SHARED_WASM && !opts?.module && !opts?.fresh) consumer = initialBuild
  else if (owns && cookBuild && (opts?.module
    ? opts.module === cookModule
    : compiledModules.get(url) === defaultCoreModule)) consumer = cookBuild
  tileBuild.set(core, consumer)
  return prepare<T>(core, opts)
}

const surveyWait = new WeakMap<object, Promise<void>>()
const bridgesWait = new WeakMap<object, Promise<void>>()
/** Resolves once deferred `kerbs.bin` and `bridges.bin` have been ingested into `core` (no-op if already loaded). */
export const surveyReady = (core: object): Promise<void> => surveyWait.get(core) ?? Promise.resolve()
/** Resolves once deferred `bridges.bin` installation has settled for `core`, independent of `kerbs.bin` (#1115). */
const bridgesReady = (core: object): Promise<void> => bridgesWait.get(core) ?? Promise.resolve()

function applyKerbs(core: Core, kerbs: TileBuffer | null): void {
  if (!opened.includes(core) || !kerbs || !core.bay_kerbs) return
  const at = core.bay_room(kerbs.byteLength)
  wasmView(Uint8Array, core.memory, at, kerbs.byteLength).set(new Uint8Array(kerbs))
  if (core.bay_kerbs() < 0) throw new Error('kerbs this core does not read')
}

function applyBridges(core: Core, bridges: TileBuffer | null): void {
  if (!opened.includes(core) || !bridges || !core.bay_bridges) return
  const at = core.bay_room(bridges.byteLength)
  wasmView(Uint8Array, core.memory, at, bridges.byteLength).set(new Uint8Array(bridges))
  if (core.bay_bridges() < 0) throw new Error('bridges this core does not read')
}

const LNDB_MAGIC = 0x42444e4c
const LNDB_VERSION = 1
const LNDB_MAX_PACKS = 256

export function streamLandmarksInto(core: Pick<Core, 'memory' | 'bay_room' | 'world_landmark_load'>, bytes: TileBuffer | null): void {
  if (!bytes || !core.world_landmark_load) return
  const total = bytes.byteLength
  // Stream LNDB bundles one LND1 pack at a time, largest-first, so `bay_room` only ever stages one
  // pack (~7 MiB max) while decoded Rust structures grow, avoiding a 2x (~55 MiB) Wasm linear-memory peak (#1595).
  if (total >= 16) {
    const view = new DataView(bytes)
    const magic = view.getUint32(0, true)
    const version = view.getUint32(4, true)
    const count = view.getUint32(8, true)
    if (magic === LNDB_MAGIC && version === LNDB_VERSION && count > 1 && count <= LNDB_MAX_PACKS) {
      let cursor = 16
      const slices: { offset: number; len: number }[] = []
      let valid = true
      for (let i = 0; i < count; i++) {
        if (cursor + 4 > total) { valid = false; break }
        const len = view.getUint32(cursor, true)
        cursor += 4
        if (len === 0 || cursor + len > total) { valid = false; break }
        slices.push({ offset: cursor, len })
        cursor += len
      }
      if (valid && cursor === total) {
        slices.sort((a, b) => b.len - a.len)
        for (let i = 0; i < slices.length; i++) {
          const { offset, len } = slices[i]
          const at = core.bay_room(len)
          wasmView(Uint8Array, core.memory, at, len).set(new Uint8Array(bytes, offset, len))
          if (core.world_landmark_load() < 0) console.warn('streamed landmarks pack rejected by core')
        }
        return
      }
    }
  }
  const at = core.bay_room(total)
  wasmView(Uint8Array, core.memory, at, total).set(new Uint8Array(bytes))
  if (core.world_landmark_load() < 0) console.warn('streamed landmarks pack rejected by core')
}

function applyLandmarksPack(core: Core, bytes: TileBuffer | null): void {
  if (!opened.includes(core)) return
  streamLandmarksInto(core, bytes)
}

function applyTunnelsPack(core: Core, bytes: TileBuffer | null): void {
  if (!opened.includes(core) || !bytes || !core.world_tunnel_load) return
  const at = core.bay_room(bytes.byteLength)
  wasmView(Uint8Array, core.memory, at, bytes.byteLength).set(new Uint8Array(bytes))
  if (core.world_tunnel_load() < 0) console.warn('streamed tunnels pack rejected by core')
}

function applyRulesPack(core: Core, bytes: TileBuffer | null): void {
  if (!opened.includes(core) || !bytes || !core.world_rules_load) return
  const at = core.bay_room(bytes.byteLength)
  wasmView(Uint8Array, core.memory, at, bytes.byteLength).set(new Uint8Array(bytes))
  if (core.world_rules_load() < 0) console.warn('streamed place rules pack rejected by core')
}

function applySurvey(core: Core, kerbs: TileBuffer | null, bridges: TileBuffer | null): void {
  let kerbErr: unknown = null
  try {
    applyKerbs(core, kerbs)
  } catch (err) {
    kerbErr = err
  }
  applyBridges(core, bridges)
  if (kerbErr) throw kerbErr
}

/** Has a core just made hold what every core of this world holds before it is asked anything: the Bay begun, its landmarks, the squares its road's marks cover, any squares held whole. */
export async function prepare<T>(instance: object, opts?: PrepareOptions): Promise<T> {
  const core = instance as Core
  opts?.signal?.throwIfAborted()
  opened.push(core)
  try {
    await prepareRegistered(core, opts)
    return instance as T
  } catch (err) {
    dropped(core)
    throw err
  }
}

type PrepareOptions = { signal?: AbortSignal; deferSurvey?: boolean; roadMarks?: Uint8Array }

async function prepareRegistered(core: Core, opts?: PrepareOptions) {
  let prepareTracked = false
  let prepareHandedOff = false
  let prepareApplied = false
  if (owns) { mainPackReleaseGuard.beginPrepare(); prepareTracked = true }
  try {
  if (STREAM) core.bay_begin()
  // Landmarks by rule (#450, core/src/heroes.rs): every core is told where each stands before it makes a sector.
  // `?heroes=0` leaves them out (as the tiles have the place), for what they cost.
  if (query.get('heroes') === '0') core.bay_landmarks(0)
  // Visual style flag (#1042): set before packs/sectors load so workers and main core agree on Style C rules.
  core.bay_style(STYLE_C ? 1 : 0)
  // Start kerbs.bin + bridges.bin + streamed Place packs immediately so they overlap heroes/marks, GPU pipelines, and worker spin-up.
  const kerbsP = surveyedKerbs()
  const bridgesP = surveyedBridges()
  const landmarksP = streamedLandmarks()
  const tunnelsP = streamedTunnels()
  const rulesP = streamedRules()
  let kerbsReadyNow = false, kerbsNow: TileBuffer | null = null
  let bridgesReadyNow = false, bridgesNow: TileBuffer | null = null
  if (opts?.deferSurvey && owns) {
    void kerbsP.then((v) => { kerbsReadyNow = true; kerbsNow = v }, () => {})
    void bridgesP.then((v) => { bridgesReadyNow = true; bridgesNow = v }, () => {})
  }
  const [hList, lines, lndBytes, tunBytes, rulBytes] = await untilCancelled(
    Promise.all([heroes(), markedSquares(), landmarksP, tunnelsP, rulesP]),
    opts?.signal,
  )
  applyRulesPack(core, rulBytes)
  applyTunnelsPack(core, tunBytes)
  // Ingest smaller kerbs/bridges packs BEFORE the 24 MB landmarks bundle whenever already available:
  // avoids allocating kerbs/bridges on top of landmarks' ~7 MB `bay_room` staging Vec, saving ~4.1 MB
  // of permanent Wasm linear memory per core (~16.5 MB across page + 2 makers + mover, #1659).
  let kerbsAppliedEarly = false
  let bridgesAppliedEarly = false
  let workerKerbs: TileBuffer | null = null
  let workerBridges: TileBuffer | null = null
  if (opts?.deferSurvey && owns) {
    if (kerbsReadyNow) { applyKerbs(core, kerbsNow); kerbsAppliedEarly = true }
    if (bridgesReadyNow) { applyBridges(core, bridgesNow); bridgesAppliedEarly = true }
  } else {
    const [kerbs, bridges] = await untilCancelled(Promise.all([kerbsP, bridgesP]), opts?.signal)
    workerKerbs = kerbs
    workerBridges = bridges
    applySurvey(core, kerbs, bridges)
    kerbsAppliedEarly = true
    bridgesAppliedEarly = true
  }
  applyLandmarksPack(core, lndBytes)
  for (const h of hList) { if (h.only === 'night') continue; const at = place(h.at[0], h.at[1]), toward = place(h.toward[0], h.toward[1]); core.bay_hero(h.sort, Math.round(at.x), Math.round(at.z), Math.round(h.foot * 10), Math.round(Math.atan2(toward.z - at.z, toward.x - at.x) * 1e6)) }
  // A server has the full graph up front. If it is damaged, keep the
  // independent coverage file so the world can still start and swap cores.
  if (!opts?.roadMarks || !installMarks(core, opts.roadMarks)) {
    if (opts?.roadMarks) console.warn('Could not load road marks, continuing without tire contact markings')
    if (lines && !installMarks(core, new Uint8Array(lines), true)) throw new Error('marks this core does not read')
  }
  if (opts?.deferSurvey && owns) {
    const bDone = bridgesAppliedEarly
      ? Promise.resolve()
      : bridgesP
          .then((bridges) => { applyBridges(core, bridges) })
          .catch((err) => { console.error(`bridge survey ingest failed: ${err instanceof Error ? err.message : String(err)}`) })
    const kDone = kerbsAppliedEarly
      ? Promise.resolve()
      : kerbsP.then((kerbs) => { applyKerbs(core, kerbs) })
    prepareHandedOff = true
    const pending = Promise.all([kDone, bDone]).then(
      () => {
        try { core.bay_room(0); core.bay_trim_lean?.() } catch { /* ignore */ }
        mainPackReleaseGuard.endPrepare(true)
      },
      (err) => {
        mainPackReleaseGuard.endPrepare(false)
        throw err
      },
    )
    pending.catch(() => {})
    // Wait for the initial `bridges.bin` install attempt before ingesting raw fine `BAY1` fallback tiles;
    // `bay.rs` skips `level_street_mounds` whenever `bridges.bin` was missing or invalid, so a missing or
    // truncated survey safely disables repair without permanently blocking fine tile loads (#1115).
    bridgesWait.set(core, bDone)
    surveyWait.set(core, pending)
  } else {
    try { core.bay_room(0); core.bay_trim_lean?.() } catch { /* ignore */ }
    if (owns) {
      prepareApplied = true
    } else {
      // Workers do not need their structured-cloned 26 MB static pack ArrayBuffers after ingest (#1659):
      // detach and release them immediately (clearing worker caches so any later recore() re-fetches cleanly)
      // and notify the page so the next phone worker can begin its serialized handoff.
      const dropWorkerBuf = (buf: TileBuffer | null | undefined) => {
        if (buf instanceof ArrayBuffer) releaseBuffer(buf)
      }
      if (lndBytes === toldLandmarks) { toldLandmarks = undefined; landmarksPack = null; dropWorkerBuf(lndBytes) }
      if (workerKerbs === toldKerbs) { toldKerbs = undefined; kerbing = null; dropWorkerBuf(workerKerbs) }
      if (workerBridges === toldBridges) { toldBridges = undefined; bridging = null; dropWorkerBuf(workerBridges) }
      if (lines === toldSquares) { toldSquares = undefined; squaring = null; dropWorkerBuf(lines) }
      if (tunBytes === toldTunnels) { toldTunnels = undefined; tunnelsPack = null; dropWorkerBuf(tunBytes) }
      if (rulBytes === toldRules) { toldRules = undefined; rulesPack = null; dropWorkerBuf(rulBytes) }
      if (toldAckPacks) {
        toldAckPacks = false
        try { port?.postMessage({ packsApplied: true }) } catch { /* ignore */ }
      }
    }
  }
  for (const name of SQUARES) await take(core, await untilCancelled(whole(`${BASE}${name}.bay`), opts?.signal))
  } finally {
    if (prepareTracked && !prepareHandedOff) mainPackReleaseGuard.endPrepare(prepareApplied)
  }
}

const fromBase64 = (b64: string): ArrayBuffer => {
  const bin = atob(b64), out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}
/** The landmarks a Bay world has (sf/heroes.json, embedded in LOCAL.bay or copied beside the tiles as heroes.json): where each stands. */
export interface Landmark { name: string; sort: number; at: [number, number]; toward: [number, number]; foot: number; /** `night`: only its light by night is by rule (heroes.rs `night`); its shape is the map's building. */ only?: 'night' }
let landmarks: Promise<Landmark[]> | null = null
export const heroes = () => (landmarks ??= (
  !ON ? Promise.resolve([])
    : Array.isArray(LOCAL?.bay?.heroes) ? Promise.resolve(LOCAL.bay.heroes as Landmark[])
      : !owns ? portReady.then(() => toldHeroes ?? readTimed(`${BASE}heroes.json`, (r) => (r.ok ? (r.json() as Promise<Landmark[]>) : [])).catch(() => []))
        : readTimed(`${BASE}heroes.json`, (r) => (r.ok ? (r.json() as Promise<Landmark[]>) : [])).catch(() => [])
))

/**
 * A file of the road's marks a Bay world has beside its tiles (sf/marks.mjs), or null: San Francisco's alone (its cells
 * are counted in frame 10n4250), so a world in another frame asks for none. Where it is missing or cannot be had, what
 * the roads look like for it is said, not left to be noticed.
 */
const markFile = (name: string, without: string, timeoutMs = fetchTimeout, say: 'error' | 'warn' = 'error') => (ON && FRAME === '10n4250' ? readTimed(`${BASE}${name}`, (r) => {
  if (r.ok) return r.arrayBuffer()
  console[say](`no road marks (${BASE}${name}: ${r.status}): ${without}`)
  return null
}, timeoutMs).catch((e: Error) => { console[say](`no road marks (${BASE}${name}: ${e.message}): ${without}`); return null }) : Promise.resolve(null))
/** The squares the marks cover, and no segments (marks-squares.bin, 2.5 KB): what every core needs before it makes a sector. */
let squaring: Promise<TileBuffer | null> | null = null
// Asked three times, a second apart, before a core goes on without them: a core that missed them keeps the bake's paint
// under the page's lines in its own sectors.
const markedSquares = () => (squaring ??= (
  !(ON && FRAME === '10n4250') ? Promise.resolve(null)
    : typeof LOCAL?.bay?.marksSquares === 'string' ? Promise.resolve(toShared(fromBase64(LOCAL.bay.marksSquares)))
      : !owns ? portReady.then(() => (toldSquares !== undefined ? toldSquares : markFile('marks-squares.bin', "this core keeps the bake's 50 cm paint")))
        : (async () => {
          for (let tries = 3; ; tries--) {
            const bytes = await markFile('marks-squares.bin', tries > 1 ? 'asking again' : "this core keeps the bake's 50 cm paint")
            if (bytes || tries <= 1 || !(ON && FRAME === '10n4250')) return toShared(bytes)
            await new Promise((r) => setTimeout(r, 1000))
          }
        })()
))
/** Surveyed kerb polylines (kerbs.bin, sf/kerbs.mjs): loaded once on the page and shared with every core before it makes sectors (#150). */
let kerbing: Promise<TileBuffer | null> | null = null
const surveyedKerbs = () => (kerbing ??= (
  !(ON && FRAME === '10n4250') ? Promise.resolve(null)
    : !owns ? portReady.then(() => (toldKerbs !== undefined ? toldKerbs : markFile('kerbs.bin', "sidewalks keep the bake's 50 cm raster")))
      : (async () => {
        for (let tries = 3; ; tries--) {
          const bytes = await markFile('kerbs.bin', tries > 1 ? 'asking again' : "sidewalks keep the bake's 50 cm raster")
          if (bytes || tries <= 1 || !(ON && FRAME === '10n4250')) {
            const out = toShared(bytes)
            if (out instanceof ArrayBuffer) mainPackReleaseGuard.track('kerbs', out)
            return out
          }
          await new Promise((r) => setTimeout(r, 1000))
        }
      })()
))
/** Surveyed elevated bridges, viaducts, ramps and piers (bridges.bin, sf/bridges.mjs): loaded once on the page and shared with every core (#228). */
let bridging: Promise<TileBuffer | null> | null = null
const surveyedBridges = () => (bridging ??= (
  !(ON && FRAME === '10n4250') ? Promise.resolve(null)
    : !owns ? portReady.then(() => (toldBridges !== undefined ? toldBridges : markFile('bridges.bin', 'elevated highways keep bare-earth DEM')))
      : (async () => {
        for (let tries = 3; ; tries--) {
          const bytes = await markFile('bridges.bin', tries > 1 ? 'asking again' : 'elevated highways keep bare-earth DEM')
          if (bytes || tries <= 1 || !(ON && FRAME === '10n4250')) return toShared(bytes)
          await new Promise((r) => setTimeout(r, 1000))
        }
      })()
))
/**
 * Loads streamed Place packs (`rules.bin`, `tunnels.bin`, `landmarks.bin`) into a standalone core instance
 * (e.g. `maker.ts` validation cores not registered via `prepare`).
 */
export async function applyPlacePacks(core: unknown): Promise<void> {
  if (!ON || FRAME !== '10n4250') return
  const c = core as Partial<Core>
  if (!c.memory || !c.bay_room) return
  const [rulBytes, tunBytes, lndBytes] = await Promise.all([streamedRules(), streamedTunnels(), streamedLandmarks()])
  const stage = (bytes: TileBuffer | null, fn: (() => number) | undefined, label: string) => {
    if (!bytes || !fn) return
    const at = c.bay_room!(bytes.byteLength)
    wasmView(Uint8Array, c.memory!, at, bytes.byteLength).set(new Uint8Array(bytes))
    if (fn() < 0) console.warn(`streamed ${label} pack rejected by core`)
  }
  stage(rulBytes, c.world_rules_load, 'place rules')
  stage(tunBytes, c.world_tunnel_load, 'tunnels')
  streamLandmarksInto({ memory: c.memory, bay_room: c.bay_room, world_landmark_load: c.world_landmark_load }, lndBytes)
}

/** Streamed Place data pack (`landmarks.bin`, `tunnels.bin`, `rules.bin`, #1505). Retries 3× on transient errors, fast-null on 404. */
const placePackFileOnce = async (name: string, without: string): Promise<{ ok: boolean; missing?: boolean; buf: ArrayBuffer | null }> => {
  if (!(ON && FRAME === '10n4250')) return { ok: true, buf: null }
  try {
    return await readTimed(`${BASE}${name}`, async (r) => {
      if (r.ok) return { ok: true, buf: await r.arrayBuffer() }
      if (r.status === 404) return { ok: true, missing: true, buf: null }
      console.error(`streamed place pack failed (${BASE}${name}: ${r.status}): ${without}`)
      return { ok: false, buf: null }
    }, fetchTimeout)
  } catch (e) {
    console.error(`streamed place pack failed (${BASE}${name}: ${(e as Error).message}): ${without}`)
    return { ok: false, buf: null }
  }
}
const placePackFile = async (name: string, without: string, onTransientFail: () => void): Promise<TileBuffer | null> => {
  for (let tries = 3; ; tries--) {
    const res = await placePackFileOnce(name, tries > 1 ? 'retrying' : without)
    if (res.ok || !(ON && FRAME === '10n4250')) return toShared(res.buf)
    if (tries <= 1) {
      onTransientFail()
      return null
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
}
let landmarksPack: Promise<TileBuffer | null> | null = null
const streamedLandmarks = () => (landmarksPack ??= (
  !(ON && FRAME === '10n4250') ? Promise.resolve(null)
    : !owns ? portReady.then(() => (toldLandmarks !== undefined ? toldLandmarks : placePackFile('landmarks.bin', 'streamed landmarks are unavailable', () => { landmarksPack = null })))
      : placePackFile('landmarks.bin', 'streamed landmarks are unavailable', () => { landmarksPack = null }).then((out) => {
        if (out instanceof ArrayBuffer) mainPackReleaseGuard.track('landmarks', out)
        return out
      })
))
let tunnelsPack: Promise<TileBuffer | null> | null = null
const streamedTunnels = () => (tunnelsPack ??= (
  !(ON && FRAME === '10n4250') ? Promise.resolve(null)
    : !owns ? portReady.then(() => (toldTunnels !== undefined ? toldTunnels : placePackFile('tunnels.bin', 'streamed tunnels are unavailable', () => { tunnelsPack = null })))
      : placePackFile('tunnels.bin', 'streamed tunnels are unavailable', () => { tunnelsPack = null })
))
let rulesPack: Promise<TileBuffer | null> | null = null
const streamedRules = () => (rulesPack ??= (
  !(ON && FRAME === '10n4250') ? Promise.resolve(null)
    : !owns ? portReady.then(() => (toldRules !== undefined ? toldRules : placePackFile('rules.bin', 'streamed place rules are unavailable', () => { rulesPack = null })))
      : placePackFile('rules.bin', 'streamed place rules are unavailable', () => { rulesPack = null })
))
/**
 * The marks themselves (marks.bin, 1.5 MB, 0.4 MB as Brotli), for the march (marks.ts): asked for once the place is
 * shown round the eye (main.ts), not before, so they cost the first picture nothing. The cores have stopped drawing
 * the bake's paint by then, so until they come the roads are bare; one that failed is asked for again on the next call.
 */
const movers = new Set<Worker>()
let contactMarks: Uint8Array | null = null
export const marks = async () => {
  const bytes = await markFile('marks.bin', 'the roads are bare asphalt until they come')
  if (bytes && bytes.byteLength > MAX_MARK_BYTES) {
    console.warn('Road markings exceed the decoder limit')
    return null
  }
  if (bytes) {
    // The renderer releases its buffer. Keep one independent copy for a
    // replacement physics worker, without making sector workers index it.
    contactMarks = new Uint8Array(bytes).slice()
    for (const mover of movers) mover.postMessage({ roadMarks: contactMarks })
  }
  return bytes
}
/** The 3D minimap and road navigation graph (map.bin, sf/map.mjs): fetched lazily once the visitor engages so cold load stays lean. */
// Use a fresh cache key so an older map without featured markers or police stations cannot shadow the updated map:
// the service worker answers from the cache first, and recovery sends an arrest to a station the map must hold.
export const mapData = () => markFile('map.bin?featured=1&police=1', 'the 3D minimap and GPS map are unavailable until loaded', Math.max(fetchTimeout, 30_000))
/** Neighborhood storefronts, parody brands, and civic plazas (places.json, sf/places.mjs): fetched lazily once after first view. */
let placesCache: Promise<ArrayBuffer | null> | null = null
// Asked three times, a second apart, and only the last miss is an error (#1706): on a phone the opening zoom holds the
// page's thread for seconds, long enough for a 2.8 MB fetch's timer to fire with its bytes still queued behind it, and
// the next ask may get them from the cache. A miss that is asked again is a warning, not a fault someone must triage.
export const placesData = () => (placesCache ??= (async () => {
  for (let left = 3; ; left--) {
    const last = left <= 1
    const buf = await markFile('places.json', last ? 'neighborhood storefronts and plazas are unavailable until loaded' : 'asking again', fetchTimeout, last ? 'error' : 'warn')
    if (buf || last || !(ON && FRAME === '10n4250')) return buf
    await new Promise((r) => setTimeout(r, 1000))
  }
})().then((buf) => {
  if (!buf) placesCache = null
  return buf
}))
/** Releases the cached raw `places.json` ArrayBuffer once parsed into JS objects so phones do not pin 2.8 MB forever (#544). */
export const releasePlacesData = () => { placesCache = null }

/** A square held whole (`?bay=a,b`), from the page server. */
async function whole(url: string): Promise<ArrayBuffer | null> {
  let answer = await fetch(url)
  for (let again = 0; again < 3 && !answer.ok && answer.status !== 404; again++) { await pause(1500 * (again + 1)); answer = await fetch(url) }
  if (answer.status === 204 || answer.status === 404) return null
  if (!answer.ok) throw new Error(`${url}: ${answer.status}`)
  const body = await answer.arrayBuffer()
  fit(url, body)
  return CATENARY_WIRES_ON ? stripWireFixtures(body) : body
}

/** Has a core take a pack. False where there is none to take: a tile that is all sea. */
function take(core: Core, body: TileBuffer | null, mode?: 'staged'): boolean {
  if (!body || !body.byteLength) return false
  const bytes = new Uint8Array(body)
  // The core's memory moves when it grows: ask for the room first, then look at the memory.
  const at = core.bay_room(bytes.length)
  wasmView(Uint8Array, core.memory, at, bytes.length).set(bytes)
  const loaded = mode === 'staged' ? core.bay_load_staged() : core.bay_load()
  if (loaded < 0) throw new Error('a tile this core does not read')
  return true
}

/** Main-thread tile-ingest pacing queue: runs paced `bay_load()` calls in a post-frame macrotask with >= 16 ms spacing so tile decoding never stacks inside the rAF callback ahead of WebGPU submission. */
const MAIN_TAKE_MIN_GAP_MS = 16
const yieldAfterFrame = (): Promise<void> => new Promise<void>((r) => {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(r, 0))
  else setTimeout(r, 0)
})
let mainTakeChain: Promise<void> = Promise.resolve()
let lastMainTakeAt = -1e9
function scheduleMainTake(core: Core, body: TileBuffer | null, pace: boolean, stillWanted: () => boolean, mode?: 'staged'): Promise<boolean> {
  if (!pace || !body || !body.byteLength) return Promise.resolve(stillWanted() ? take(core, body, mode) : false)
  let out = false
  const next = mainTakeChain.then(async () => {
    if (!stillWanted()) return
    // Always yield past the current/next rAF callback so `bay_load()` executes after `frame()` submits GPU commands.
    await yieldAfterFrame()
    if (!stillWanted()) return
    // Cooked `BAYC` tiles ingest in < 0.5 ms so they need no 16 ms inter-tile throttle; keep spacing for raw `BAY1` fallback.
    if (!isCookedBay(body)) {
      const wait = MAIN_TAKE_MIN_GAP_MS - (performance.now() - lastMainTakeAt)
      if (wait > 0) await new Promise<void>((r) => setTimeout(r, Math.ceil(wait)))
      if (!stillWanted()) return
    }
    const t0 = performance.now()
    out = take(core, body, mode)
    lastMainTakeAt = performance.now()
    streamHeld(HELD['bay take'], lastMainTakeAt - t0)
  })
  mainTakeChain = next.catch(() => {})
  return next.then(() => out)
}

/** What each core holds: a tile by level and place, when it was last wanted, and its coming. */
interface Held { level: number; x0: number; z0: number; gstep: number; used: number; /** When it was last wanted, ms since 1970. */ seen: number; came: Promise<boolean>; failed?: boolean; /** Whether it has come (as a pack or as water). */ ready?: boolean; /** Whether `take` loaded a non-sea pack into the core. */ took?: boolean; /** How many asks wait on it now: such a tile is never let go. */ waiters?: number }
const held = new WeakMap<object, Map<string, Held>>()
let clock = 0

/**
 * Has a core hold the tiles that know the cells from (x0, z0) to (x1, z1), for making or asking in cells `cell`
 * wide (the core picks a pack by the same rule: bay.rs `least_step`), and lets go of those longest unwanted.
 * Until it resolves the core answers water there. A place no tile knows stays water. Resolves false where a tile
 * that should be there did not come: what was made from it is water there, and is to be made again later.
 */
export async function need(core: object, x0: number, z0: number, x1: number, z1: number, cell: number, within?: number, mode?: 'staged'): Promise<boolean> {
  return (await ground(core, x0, z0, x1, z1, cell, within, undefined, mode)) === null
}
/** The tiles a box of cells `cell` wide needs, by key, and where each starts. */
const keysOf = (x0: number, z0: number, x1: number, z1: number, level: number, size: number) => {
  // What stands just past a sector's edge shapes it: a crown's trunk, a bay window's wall.
  const reach = level ? 0 : 96, out: { key: string; tx: number; tz: number }[] = []
  for (let tz = Math.floor((z0 - reach) / size); tz <= Math.floor((z1 - 1 + reach) / size); tz++) for (let tx = Math.floor((x0 - reach) / size); tx <= Math.floor((x1 - 1 + reach) / size); tx++) out.push({ key: `${level}/${tx}_${tz}`, tx, tz })
  return out
}
/**
 * `need`, saying why not (`Unheld`) or null where the ground is had. `within` (ms) is the longest it waits: past it,
 * what is still on its way is given up on for now (it rests until it comes or fails), and it says `slow`. With `pins`,
 * every tile it waited on stays waited on (never let go) after it resolves, until `unpin`: what was asked is done on
 * the ground it waited for, however long it then waits its turn.
 */
export async function ground(core: object, x0: number, z0: number, x1: number, z1: number, cell: number, within?: number, pins?: object[], mode?: 'staged'): Promise<Unheld | null> {
  if (!STREAM) return null
  const levels = owns ? (await where()).levels : toldLevels, keep = owns ? HOLD.pageKeep : toldKeep
  if (retired.has(core)) return 'failed'
  const level = cell <= 8 ? 0 : cell <= 16 ? 1 : 2, { size, gstep } = levels[level]
  let mine = held.get(core)
  if (!mine) held.set(core, (mine = new Map()))
  const coming: Promise<boolean>[] = [], wanted: Held[] = [], stamp = ++clock
  let why: Unheld | null = null
  const reqKeys = keysOf(x0, z0, x1, z1, level, size)
  // Pre-evict oldest unwanted tiles of this level BEFORE loading incoming packs so Wasm linear memory
  // reuses freed Pack memory instead of growing to hold old + new packs simultaneously (#255).
  if (Number.isFinite(keep[level])) {
    const reqSet = new Set(reqKeys.map((k) => k.key))
    let neededNew = 0
    for (const { key } of reqKeys) if (!mine.has(key)) neededNew++
    if (neededNew > 0) {
      let curCount = 0
      for (const t of mine.values()) if (t.level === level) curCount++
      if (curCount + neededNew > keep[level]) {
        const nowPerf = performance.now()
        const dropCand = [...mine]
          .filter(([k, t]) => t.level === level && !reqSet.has(k) && free(core, k, t))
          .sort((a, b) => (Number(isBreadcrumbTile(a[0], nowPerf)) - Number(isBreadcrumbTile(b[0], nowPerf))) || (a[1].used - b[1].used))
        for (let over = curCount + neededNew - keep[level]; over > 0 && dropCand.length; over--) {
          const [k, t] = dropCand.shift()!
          evict(core, mine, k, t)
        }
      }
    }
  }
  for (const { key, tx, tz } of reqKeys) {
    let t = mine.get(key)
    // A tile that did not come a moment ago is not asked for again yet: whoever asks there hears so at once.
    if (!t && rest && (resting.get(key) ?? 0) > Date.now()) { why ??= 'resting'; continue }
    // One given up on while still on its way: nobody waits on it again until it has come.
    if (t && !t.ready && resting.get(key) === Infinity) { why ??= 'slow'; continue }
    // No more than a core may hold beyond its own ground: the least lately wanted that nothing waits on and that is
    // nobody's own makes room, or nothing is asked for.
    if (!t && !own.get(core)?.has(key) && spare(core, mine) >= most && !roomIn(core, mine, stamp)) { why ??= 'full'; continue }
    if (!t) {
      const consumer = tileBuild.get(core)
      const got = owns ? acquireTile(level, `${tx}_${tz}`, false, consumer)
        : fromPage(level, `${tx}_${tz}`, consumer).then((b) => ({ body: b, release: () => releaseBuffer(b) }))
      const entry: Held = { level, x0: tx * size, z0: tz * size, gstep, used: stamp, seen: 0, came: Promise.resolve(false), waiters: 0 }
      // Failed, it is let go of (the next ask tries again), and every ask that waited on it hears so: each column made
      // meanwhile is made again (world.ts `lacking`), not only the one that first asked.
      let fetchedOk = false
      entry.came = got.then(async ({ body: b, release }) => {
        try {
          fetchedOk = true
          if (mine!.get(key) !== entry) {
            if (!mine!.has(key) && resting.get(key) === Infinity) resting.delete(key)
            return false
          }
          // Raw fine L0 `BAY1` fallback tiles run `level_street_mounds` inside `bay_load`, so wait for `bridges.bin`
          // independently of `kerbs.bin`; coarse L1/L2 and cooked `BAYC` tiles ingest immediately (#1115).
          if (isFineBay1(b)) {
            await bridgesReady(core)
            if (mine!.get(key) !== entry) {
              if (!mine!.has(key) && resting.get(key) === Infinity) resting.delete(key)
              return false
            }
          }
          const pace = owns && mine!.size > 4
          const took = await scheduleMainTake(core as Core, b, pace, () => mine!.get(key) === entry, mode)
          if (mine!.get(key) !== entry) {
            if (!mine!.has(key) && resting.get(key) === Infinity) resting.delete(key)
            if (took && !retired.has(core) && !mine!.has(key)) (core as Core).bay_drop(entry.x0, entry.z0, gstep)
            return false
          }
          entry.took = took
          entry.ready = true; resting.delete(key); restFor.delete(key)
          // Only fine L0 packs refine collision/nav ground; coarse L1/L2 loads must not invoke `world_regrow`
          // (which passes `gstep = None` to `ground_came` and would wipe 1 km of fine sectors, nav tiles, and Far jobs, #544).
          if (took && level === 0) taken(core, entry.x0, entry.z0, size)
          return took
        } finally {
          // Release refcounted tile buffer (or worker-side cloned buffer) immediately after Wasm ingestion (#544).
          release()
        }
      }).catch((err) => {
        if (mine!.get(key) === entry) mine!.delete(key)
        entry.failed = true
        if (fetchedOk) {
          // Tile fetched cleanly but failed during WASM ingest (`bay_load` / OOM): tally & record so telemetry sees it (#392).
          tally.failed++
          tally.lastError = `${key}: ${err instanceof Error ? err.message : String(err)}`
        }
        if (rest && !mine!.has(key)) { const r = Math.min(60_000, restFor.get(key) ?? rest); restFor.set(key, r * 2); resting.set(key, Date.now() + r) }
        return false
      })
      mine.set(key, (t = entry))
    }
    t.used = stamp; t.seen = Date.now(); t.waiters = (t.waiters ?? 0) + 1
    coming.push(t.came)
    wanted.push(t)
  }
  let late = false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (within === undefined) await Promise.all(coming)
    else await Promise.race([Promise.all(coming), new Promise((r) => { timer = setTimeout(() => { late = true; r(null) }, within) })])
  } finally {
    clearTimeout(timer)
    if (pins) pins.push(...wanted); else unpin(wanted)
  }
  if (retired.has(core)) return 'failed'
  if (late) for (const { key } of keysOf(x0, z0, x1, z1, level, size)) { const t = mine.get(key); if (t && !t.ready && rest) resting.set(key, Infinity) }
  why ??= wanted.some((t) => t.failed) ? 'failed' : late && wanted.some((t) => !t.ready) ? 'slow' : null
  trimCoreTiles(core, mine, level, keep[level], stamp)
  return why
}

/** A swap needs every owned tile. The normal streaming path can report a
 * temporary miss as a value, which must abort a replacement core. */
export async function preloadGround(core: object, boxes: readonly (readonly number[])[]) {
  const loaded = await Promise.all(boxes.map(([x0, z0, x1, z1]) => ground(core, x0, z0, x1, z1, 1)))
  const why = loaded.find(reason => reason !== null)
  if (why) throw new Error('terrain preload ' + why)
}
/** Tiles `ground` was given `pins` for are waited on no longer. */
export const unpin = (pins: object[]) => { for (const t of pins as Held[]) t.waiters = (t.waiters ?? 1) - 1 }

/** Load and pin just the fine tiles a placement probe reads. Each place gets its own readiness result. */
export async function withGroundAt<T>(
  core: object, places: readonly { x: number; z: number }[], radius: number, within: number,
  read: (ready: readonly boolean[]) => T,
): Promise<T> {
  const pins: object[] = []
  try {
    const ready = await Promise.all(places.map(async ({ x, z }) => {
      try {
        return (await ground(core, x - radius, z - radius, x + radius + 1, z + radius + 1, 1, within, pins, 'staged')) === null
      } catch {
        return false
      }
    }))
    return read(ready)
  } finally {
    unpin(pins)
    const mine = held.get(core)
    if (mine && pins.length) {
      // Keep the placements' tiles through the caller's next ground queries. The next ordinary load may evict them.
      const oldestPin = Math.min(...(pins as Held[]).map((tile) => tile.used))
      trimCoreTiles(core, mine, 0, (owns ? HOLD.pageKeep : toldKeep)[0], oldestPin)
    }
  }
}

/** Drops every unpinned non-owned tile from a lean maker worker core when idle (#1613). */
export function releaseMakerTiles(core: object): number {
  const mine = held.get(core)
  if (!mine || !mine.size) return 0
  let droppedCount = 0
  for (const [key, tile] of [...mine]) {
    if (!free(core, key, tile)) continue
    evict(core, mine, key, tile)
    droppedCount++
  }
  return droppedCount
}

/** Let go of the oldest unpinned tiles over the budget (breadcrumb tiles evicted last, #1617). After an ordinary load, keep its own and newer tiles. */
function trimCoreTiles(core: object, mine: Map<string, Held>, level: number, keep: number, before = Infinity): void {
  let count = 0
  for (const t of mine.values()) if (t.level === level) count++
  if (count <= keep) return
  const nowPerf = performance.now()
  const oldest = [...mine]
    .filter(([k, t]) => t.level === level && t.used < before && free(core, k, t))
    .sort((a, b) => (Number(isBreadcrumbTile(a[0], nowPerf)) - Number(isBreadcrumbTile(b[0], nowPerf))) || (a[1].used - b[1].used))
  for (const [key, tile] of oldest.slice(0, count - keep)) evict(core, mine, key, tile)
}
/** How many tiles a core holds (or is waiting for) that are not its own ground. */
const spare = (core: object, mine: Map<string, Held>) => { const keys = own.get(core); let n = 0; for (const key of mine.keys()) if (!keys?.has(key)) n++; return n }
/**
 * Whether a tile may be let go: nothing waits on it and it is nobody's own ground. One still on its way that nothing
 * waits on was given up on (`within`), so it rests (`resting`, Infinity) and is not asked for again until it has come:
 * let go, it is dropped from the core as it comes, and no newer ask of the same tile can have taken it meanwhile.
 */
const free = (core: object, key: string, t: Held) => !t.waiters && !own.get(core)?.has(key)
/** Evicts a tile from `mine` and drops its WASM pack synchronously if ready, or deferred only if no newer entry reloaded `key` (#330, #398). */
const evict = (core: object, mine: Map<string, Held>, key: string, t: Held) => {
  mine.delete(key)
  if (resting.get(key) === Infinity) resting.delete(key)
  if (t.ready) { if (t.took) (core as Core).bay_drop(t.x0, t.z0, t.gstep) }
  else void t.came.then((took) => { if (took && !retired.has(core) && !mine.has(key)) (core as Core).bay_drop(t.x0, t.z0, t.gstep) })
}
/** Makes room for one more tile in a core that holds `most` beyond its own: lets go of the least lately wanted that has come, may be let go, and nobody wanted in the last two seconds (evicting non-breadcrumb tiles first, #1617). */
function roomIn(core: object, mine: Map<string, Held>, stamp: number): boolean {
  const now = Date.now(), nowPerf = performance.now()
  let oldest: [string, Held] | null = null
  let oldestCrumb = true
  for (const e of mine) {
    if (!free(core, e[0], e[1]) || e[1].used >= stamp || now - e[1].seen <= 2000) continue
    const crumb = isBreadcrumbTile(e[0], nowPerf)
    if (!oldest || (!crumb && oldestCrumb) || (crumb === oldestCrumb && e[1].seen < oldest[1].seen)) {
      oldest = e
      oldestCrumb = crumb
    }
  }
  if (!oldest) return false
  evict(core, mine, ...oldest)
  return true
}
/** Whether a core holds, now, every tile a box needs (has come, as a pack or as water): what is answered there is the place's. Counts as wanting them. */
export function holds(core: object, x0: number, z0: number, x1: number, z1: number, cell: number): boolean {
  if (!STREAM) return true
  const mine = held.get(core), level = cell <= 8 ? 0 : cell <= 16 ? 1 : 2, size = (toldLevels[level] ?? LEVELS[level]).size, now = Date.now()
  for (const { key } of keysOf(x0, z0, x1, z1, level, size)) { const t = mine?.get(key); if (!t?.ready || t.failed) return false; t.seen = now }
  return true
}

/**
 * Has the page fetch the finest tiles within `reach` cells of a place, for whichever core asks for them next (`tile`
 * keeps them): what the makers of sectors will want once the world's boxes are round it (#450: the roof a flight is
 * on its way to). No core is made to hold them. Resolves when they have come, whether or not each did. Given a `velocity`
 * (cells a second) the tiles are those ahead of a fast eye, not round it (`streamCentre`).
 */
export function clearCorridor() { corridorTiles.clear() }
export async function warm(x: number, z: number, reach: number, velocity?: readonly [number, number], hint?: StreamHint, corners?: readonly { at: readonly number[] }[]): Promise<void> {
  if (!STREAM) return
  if (hint) {
    // Collect synchronously before the predictor reuses its scratch. Sampling each
    // 40 m with 25 m shoulders covers both tiles at diagonal crossings.
    const size = levels()[0]?.size ?? LEVELS[0].size, a = hint.segments
    corridorTiles.clear()
    const mark = (x: number, z: number, r: number) => {
      for (let j = Math.floor((z - r) / size); j <= Math.floor((z + r) / size); j++)
        for (let i = Math.floor((x - r) / size); i <= Math.floor((x + r) / size); i++) corridorTiles.add(`0/${i}_${j}`)
    }
    mark(x, z, reach)
    for (const gate of corners ?? []) mark(gate.at[0] * 10, gate.at[1] * 10, 250)
    for (let i = 0; i < hint.end; i += 6) {
      const n = Math.max(1, Math.ceil(Math.hypot(a[i + 2], a[i + 3]) / 40))
      for (let k = 0; k <= n; k++) mark((a[i] + a[i + 2] * k / n) * 10, (a[i + 1] + a[i + 3] * k / n) * 10, 250)
    }
    await Promise.all(Array.from(corridorTiles, async key => {
      if (bytesHeld.get(key)?.raw) return
      const { release } = await acquireTile(0, key.slice(2))
      release()
    }))
    return
  }
  // A moving eye (#651) is warmed round the place it is heading for: the centre moves forward along `velocity` (cells a second).
  if (velocity) { const c = streamCentre(x, z, velocity[0], velocity[1]); x = c.x; z = c.z }
  const { size } = (await where()).levels[0], coming: Promise<unknown>[] = []
  for (let tz = Math.floor((z - reach) / size); tz <= Math.floor((z + reach) / size); tz++) for (let tx = Math.floor((x - reach) / size); tx <= Math.floor((x + reach) / size); tx++) coming.push(acquireTile(0, `${tx}_${tz}`).then(({ release }) => release(), () => null))
  await Promise.all(coming)
}
/** Has a core hold the finest tiles round someone, for what is asked of the ground underfoot: what the page needs before its first picture. */
export const underfoot = (core: object, x: number, z: number): Promise<boolean> => {
  // On phones, ±100 m (+9.6 m reach = 219.2 m < 250 m tile) guarantees <= 2x2 = 4 L0 tiles (never 3x3 = 9, #544).
  const r = DEVICE === 'phone' ? 1000 : 2000
  return need(core, x - r, z - r, x + r, z + r, 1)
}
/**
 * Lets go of every tile a core has not been made to hold (`need`) within the last `ms`: what the world's process
 * does in place of a count, since it holds what is round everyone in it at once (#526). Says how many it let go.
 */
export function forget(core: object, ms: number): number {
  const mine = held.get(core), before = Date.now() - ms
  let n = 0
  if (mine) for (const [key, t] of [...mine]) if (t.seen < before && free(core, key, t)) { evict(core, mine, key, t); n++ }
  return n
}
/** How many finest tiles are a core's own ground (`owning`), and how many it holds beyond them. */
export const shares = (core: object): { own: number; spare: number } => ({ own: own.get(core)?.size ?? 0, spare: spare(core, held.get(core) ?? new Map()) })
/** How many tiles a core holds (or is waiting for) at each level. */
export const holding = (core: object): number[] => { const n = [0, 0, 0]; for (const t of held.get(core)?.values() ?? []) n[t.level]++; return n }
/** A core that is no more (one swapped for another build): what it held is not counted again. */
const retired = new WeakSet<object>()
export function dropped(core: object) {
  const at = opened.indexOf(core as Core)
  if (at >= 0) opened.splice(at, 1)
  // Invalidate every queued ingest before the shared fetch can settle.
  // A late manifest must not create a fresh map for this instance.
  retired.add(core)
  const mine = held.get(core)
  if (mine) {
    // The module and all of its packs retire together. Calling bay_drop
    // on a trapped instance could interrupt publication of its replacement.
    for (const key of mine.keys()) if (resting.get(key) === Infinity) resting.delete(key)
    mine.clear()
    held.delete(core)
  }
}

/**
 * The world's process holds San Francisco (#526): from here on this context reads the release at `pointer` itself,
 * through `read` (files on disk, or an address's copies kept on disk), as a page does, with every check a page makes;
 * holds no tile bytes beside its core's; and lets go by time (`forget`), not by count. `heroes` and `squares` are the
 * landmarks and the squares the road's marks cover, the same the server gives its pages.
 */
export async function hold(o: { pointer: string; read: typeof get; passed?: (url: string, body: ArrayBuffer) => void; heroes: Landmark[]; squares: ArrayBuffer | null; kerbs?: ArrayBuffer | null; bridges?: ArrayBuffer | null; landmarks?: ArrayBuffer | null; tunnels?: ArrayBuffer | null; rules?: ArrayBuffer | null; taken?: (core: object, x0: number, z0: number, size: number) => void; most?: number }): Promise<Source> {
  get = o.read; passed = o.passed ?? passed; owns = true; taken = o.taken ?? taken; most = o.most ?? most
  verifiedTiles.clear()
  asked = '1'; STREAM = true; ON = true
  Object.assign(HOLD, { keep: [Infinity, Infinity, Infinity], pageKeep: [Infinity, Infinity, Infinity], bytes: 0 })
  // A tile is asked for once, and one that does not come rests before it is asked for again (longer each time): the
  // world answers nothing about that place meanwhile, and nobody waits on it (world.mjs).
  tries = 0; wait = 250; rest = 5000
  landmarks = Promise.resolve(o.heroes)
  squaring = Promise.resolve(o.squares)
  kerbing = Promise.resolve(o.kerbs ?? null)
  bridging = Promise.resolve(o.bridges ?? null)
  landmarksPack = Promise.resolve(o.landmarks ?? null)
  tunnelsPack = Promise.resolve(o.tunnels ?? null)
  rulesPack = Promise.resolve(o.rules ?? null)
  const p = released(new URL(o.pointer))
  source = p
  p.catch(() => { if (source === p) source = null })
  const s = await p
  toldLevels = s.levels
  return s
}

/** Whether the release lists the finest tile at a column (cells), for a place a stranger names (#526, arrival.ts): read once the release is. */
export async function lists(): Promise<(x: number, z: number) => boolean> {
  const s = await where(), size = s.levels[0].size
  return (x, z) => s.lists(0, `${Math.floor(x / size)}_${Math.floor(z / size)}`)
}

const ahead = (x: number, z: number, velocity: readonly [number, number]): [number, number] => { const c = streamCentre(x, z, velocity[0], velocity[1]); return [c.x, c.z] }
/** Has a core that is asked about the world round someone hold it: every cell near, coarser the further out. With a `velocity` (cells a second) round the eye and, when it is fast, round the place it is heading for too (#651). */
export const near = (core: object, x: number, z: number, within?: number, velocity?: readonly [number, number]): Promise<boolean> =>
  velocity && streamCentre(x, z, velocity[0], velocity[1]).ahead.metres > 0
    ? Promise.all([near(core, x, z, within), near(core, ...ahead(x, z, velocity), within)]).then((w) => w.every(Boolean))
    : DEVICE === 'phone'
    ? Promise.all([need(core, x - 1000, z - 1000, x + 1000, z + 1000, 1, within), need(core, x - 1000, z - 1000, x + 1000, z + 1000, 16, within)]).then((w) => w.every(Boolean))
    : Promise.all([need(core, x - 2000, z - 2000, x + 2000, z + 2000, 1, within), need(core, x - 4000, z - 4000, x + 4000, z + 4000, 16, within), need(core, x - 8000, z - 8000, x + 8000, z + 8000, 32, within)]).then((w) => w.every(Boolean))

/** What the page says of a square: its streets by name and its addresses, in cells. */
export interface Names { square: string; at: [number, number, number]; names: string[]; ways: { name: number; line: [number, number][] }[]; addresses: [number, number, number, string][]; credit: string }
export const nearBox = (box: readonly [number, number, number, number] | null, x: number, z: number, margin: number): boolean =>
  !box || (x >= box[0] - margin && x <= box[2] + margin && z >= box[1] - margin && z <= box[3] + margin)
const namedCache = new Map<string, Promise<Names | null>>()
export const loadNames = (url: string, square?: string, manifestUrl?: string | null): Promise<Names | null> => {
  let p = namedCache.get(url)
  if (!p) {
    const packKm = PACKS_ENABLED && manifestUrl ? LOCAL?.packs?.names : undefined
    const packName = packKm && square ? squarePackName('names', square, packKm) : null
    const packUrl = packName && manifestUrl ? new URL(`${LOCAL!.packs!.dir ?? 'packs/'}${packName}`, manifestUrl).href : null
    const req = (packUrl ? readPackedJson<Names>(packUrl, `names/${square}.json`) : Promise.resolve(null))
      // A body that fails to read (cut off, not JSON, too slow) is null too, so the square is asked for again (#330).
      .then((packed) => packed ?? readTimed(url, (r) => (r.ok ? (r.json() as Promise<Names>) : null)).catch(() => null))
      .then((res) => { if (!res && namedCache.get(url) === req) namedCache.delete(url); return res })
    p = req
    namedCache.set(url, p)
  }
  return p
}
export const forgetNames = (url: string) => namedCache.delete(url)

/** How many squares' names `whereabouts` keeps (#81, #255): tier-budgeted so a drive across the city does not hold all 155. */
export const NAMES_KEPT = BUDGET.namesKept
/**
 * Lets the squares furthest from (x, z) go once more than `NAMES_KEPT` are held, never one the eye is near (the
 * margin `whereabouts` fetches by): `gone` is told each one's square and address, to forget it was asked.
 */
export function forgetFar<T extends { box: readonly [number, number, number, number] | null }>(held: Map<string, T>, x: number, z: number, gone: (square: string, url: string) => void, entries: readonly { square: string; url: string }[], most = NAMES_KEPT): void {
  if (held.size <= most) return
  const far = (b: T['box']) => (b ? Math.hypot(Math.max(b[0] - x, 0, x - b[2]), Math.max(b[1] - z, 0, z - b[3])) : 0)
  const order = [...held].filter(([, v]) => !nearBox(v.box, x, z, 600)).sort((a, b) => far(b[1].box) - far(a[1].box))
  for (const [square] of order) {
    if (held.size <= most) break
    held.delete(square)
    gone(square, entries.find((e) => e.square === square)?.url ?? '')
  }
}
