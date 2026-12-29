// Keeping a Place on this device (#1623): the whole Place for offline play, a race's corridor before its countdown,
// and the update from one release to the next.
//
// What is kept is what the readers consult before the network: the content-addressed store (tile-store.ts) keyed by
// each object's sha256 in the release manifest. bay.ts reads a terrain tile's stored copy before its pack or its own
// address, and far-fetch.ts reads a far tile's before its pack. The copies are the Brotli bytes as they came (a few
// hundred megabytes for San Francisco), never the decoded city (about 6 GB). Cooked tiles stay in the store's own
// bounded cache.
//
// A release bump changes the manifest's hashes only where tiles changed: an update fetches the hashes the store does
// not hold, and only once they are all there does the Place's kept set move to the new release, which removes the old
// release's orphans. An interrupted update leaves the old release whole.
//
// Yield to near terrain before each foreground object or the handoff to the browser’s transfer scheduler.
import { BUILDING_INPUTS, boundFiles, inputsWhole, type Buildings } from './building-inputs.ts'
import { FINEST_BAND, FINEST_BAND_MAX, PHONE_DETAIL_MAX } from './far-stream.ts'
import { backgroundPlace, discardTransfer } from './background-place.ts'
import { fetchWireCopy, readStored } from './stored.ts'
import { sha256, tileStore, type InstalledCity, type PlaceRecord, type TileStore } from './tile-store.ts'

/** One object to keep: its digest, where it is, its decoded size and (where the build listed it) its wire size. */
export interface PlanObject { hash: string; url: string; bytes: number; wire?: number }
/** What keeping a release costs on this tier. `exact` when every object's wire size is listed (the build's wire.json). */
export interface Plan { city?: InstalledCity; release: string; tier: OfflineTier; objects: PlanObject[]; wireBytes: number; decodedBytes: number; exact: boolean }
export type OfflineTier = 'phone' | 'desktop'

interface Rec { path: string; bytes: number; sha256: string; wire?: number }
interface Library { index: Rec; objects: Record<string, Rec> }
interface Inventory { objects: Rec[]; manifestBytes: number; wire: number }
/** The parts of a release manifest (sf/release.md) a plan reads. */
export interface Manifest {
  buildings?: Partial<Buildings>
  houses?: Rec
  names?: Record<string, Rec>
  life?: Library
  cars?: Library
  offline?: Inventory
  levels: { level: number; size: number; tiles: Record<string, Rec> }[]
  far?: { size: number; tiles: Record<string, (Rec | null)[]>; landing?: { tiles?: Record<string, Rec> } }
}
/** The release's wire sizes (sf/build.mjs writes `wire.json` beside the manifest): sha256 to the bytes sent. */
export interface WireSizes { version: 1; sizes: Record<string, number> }

/** Brotli's measured ratio over San Francisco's tiles (731 MB sent for 6,025 MB decoded): sizes a release with no wire.json. */
const WIRE_RATIO = 0.122

function plan(release: string, tier: OfflineTier, base: URL, recs: Iterable<Rec>, wire?: WireSizes | null): Plan {
  const seen = new Map<string, PlanObject>()
  for (const r of recs) {
    if (!/^[a-f0-9]{64}$/.test(r.sha256) || !Number.isSafeInteger(r.bytes) || r.bytes <= 0) throw new Error('Invalid release object')
    if (seen.has(r.sha256)) continue
    seen.set(r.sha256, { hash: r.sha256, url: new URL(r.path, base).href, bytes: r.bytes, wire: r.wire ?? wire?.sizes[r.sha256] })
  }
  const objects = [...seen.values()]
  const exact = objects.every(o => o.wire !== undefined)
  const decodedBytes = objects.reduce((n, o) => n + o.bytes, 0)
  const wireBytes = objects.reduce((n, o) => n + (o.wire ?? Math.round(o.bytes * WIRE_RATIO)), 0)
  return { release, tier, objects, wireBytes, decodedBytes, exact }
}

/** Runtime files, including aliases of the same content. VXPK packs are optional transport:
 * keep their members once so a change to one square never downloads its neighbours. */
function* cityFiles(manifest: Manifest, release: string, base: URL): Generator<Rec> {
  yield* Object.values(manifest.names ?? {})
  // The generated buildings, which no tile of such a city can be made without (#2844).
  if (manifest.houses) yield manifest.houses
  for (const lib of [manifest.life, manifest.cars]) if (lib) {
    yield lib.index
    yield* Object.values(lib.objects)
  }
  const extra = manifest.offline
  if (!extra) return
  yield { path: base.href, bytes: extra.manifestBytes, sha256: release, wire: extra.wire }
  // The static build has sf/current.json and bay/ beside sf/. Deploy flattens sf/ into /.
  const root = new URL('../../', base)
  for (const r of extra.objects) {
    if (!/^(bay|characters|page\/valet|races|kept|wheels|husk|sculpted)\/[a-zA-Z0-9_.-]+$/.test(r.path)) throw new Error('Invalid city path')
    const at = new URL(r.path, /^(bay|characters|page)\//.test(r.path) ? new URL('../', root) : root)
    // Separate changed assets from stale-while-revalidate responses at the same address.
    at.searchParams.set('offline', r.sha256)
    yield { ...r, path: at.href }
    // The bundled wheel reader tries its module-relative address first.
    if (r.path.startsWith('wheels/')) yield { ...r, path: new URL('../assets/' + r.path, root).href }
  }
}

function installedRules(manifest: Manifest, base: URL, files: Record<string, string>) {
  if (manifest.buildings === undefined) return null
  const hash = manifest.buildings?.rulesSha256
  if (manifest.buildings?.version !== 1 || !hash || !/^[a-f0-9]{64}$/.test(hash) ||
      files[new URL(`../../../bay/rules-${hash}.bin`, base).pathname] !== hash) {
    throw new Error('City inventory is missing the required building rules')
  }
  const { inputs } = manifest.buildings
  if (!inputsWhole(inputs)) throw new Error('City release does not name the files its buildings are bound to')
  const named: Record<string, string | undefined> = { ...inputs, 'places.json': manifest.buildings.placesSha256 }
  for (const name of [...BUILDING_INPUTS, 'places.json']) if (!named[name] || files[new URL(`../../../bay/${name}`, base).pathname] !== named[name]) throw new Error(`City inventory is missing the bound ${name}`)
  // The same files, not kept twice, where the page asks first (page/bay/packs.ts `at`).
  for (const [name, sha256] of Object.entries(boundFiles(manifest.buildings as Buildings))) files[new URL(`bay/${name}`, base).pathname] = sha256
  return hash
}

// Older, unbound cities can have both a compatibility palette and the
// release's full rules (including shop exclusions). Only use a versioned
// file if the installed inventory agrees with its name unambiguously.
function installedPalette(base: URL, files: Record<string, string>) {
  const dir = new URL('../../../bay/', base).pathname
  const hashes = Object.entries(files).filter(([path, hash]) =>
    /^[a-f0-9]{64}$/.test(hash) && path === `${dir}rules-${hash}.bin`)
  return hashes.length === 1 ? hashes[0][1] : undefined
}

export function planPlace(manifest: Manifest, release: string, base: URL, tier: OfflineTier, wire?: WireSizes | null): Plan {
  const files: Record<string, string> = {}
  const result = plan(release, tier, base, (function* () {
    for (const r of cityFiles(manifest, release, base)) {
      const at = new URL(r.path, base)
      if (at.origin !== base.origin) throw new Error('External city asset')
      files[at.pathname] = r.sha256
      yield r
    }
    for (const l of manifest.levels) yield* Object.values(l.tiles)
    for (const bands of Object.values(manifest.far?.tiles ?? {})) {
      for (let k = 0; k < bands.length; k++) if (bands[k] && (tier === 'desktop' || k < FINEST_BAND)) yield bands[k]!
    }
    yield* Object.values(manifest.far?.landing?.tiles ?? {})
  })(), wire)
  if (manifest.offline) result.city = { manifest: base.pathname, files, buildingRules: installedRules(manifest, base, files) }
  return result
}

/**
 * How far either side of a race's line (cells) each kind of object is kept: terrain by level (the voxel world's reach
 * with a margin; coarser levels reach further, the coarsest to the 16 km horizon, since the world asks for it wherever
 * the far model has no ground: a race fetched tiles 13 km off its route, #1661), and the far model by band, from the distances far.ts asks for each
 * (far-stream.ts: the coarse band to the horizon, detail to a phone's limit, the finest band to its own).
 */
export const CORRIDOR_REACH = {
  levels: [5_000, 15_000, 160_000],
  // A desktop asks for the first detail band while distance × pixels < 4 × focal × 10 (far-stream.ts): about 5 km for a
  // 1080-line picture at 60° with High's 0.75 pixels. A phone stops at its own limit.
  far: { phone: [160_000, PHONE_DETAIL_MAX + 2_500], desktop: [160_000, 52_000, FINEST_BAND_MAX + 2_500] },
} as const

/** What the countdown may wait for, in bytes sent (#1661: the cold countdown goal is 20–40 MB). */
export const COUNTDOWN_BYTES = 40_000_000

/**
 * Every object a lap along `line` (x, z cells, closed or open) can ask for. `core` is terrain at every level and the far
 * model's coarse band, which the countdown and then the car need (`splitCountdown`). `detail` is the far model's finer
 * bands near the line, kept while the race runs. `reached`, when given, is filled with how far along the line (cells)
 * each object, by digest, first comes within reach.
 */
export function planCorridor(manifest: Manifest, release: string, base: URL, tier: OfflineTier, line: ArrayLike<number>, wire?: WireSizes | null, part: 'core' | 'detail' | 'all' = 'all', reached?: Map<string, number>): Plan {
  const near = (size: number, reach: number) => {
    // Each row holds sorted, disjoint inclusive intervals. Emit gaps as we visit each sample:
    // sorting the whole union afterwards would move requests ahead of the start of the race.
    const rows = new Map<number, { lo: number; hi: number }[]>()
    const keys: string[] = [], ats: number[] = []
    const mark = (x: number, z: number, at: number) => {
      const add = (i: number, j: number) => { keys.push(`${i}_${j}`); ats.push(at) }
      const lo = Math.floor((x - reach) / size), hi = Math.floor((x + reach) / size)
      const last = Math.floor((z + reach) / size)
      for (let j = Math.floor((z - reach) / size); j <= last; j++) {
        let row = rows.get(j)
        if (!row) { row = []; rows.set(j, row) }
        let first = 0
        while (first < row.length && row[first].hi < lo - 1) first++
        const span = row[first]
        if (span && span.lo <= lo && span.hi >= hi) continue
        let i = lo, end = first
        while (end < row.length && row[end].lo <= hi + 1) {
          const covered = row[end++]
          for (; i < covered.lo; i++) add(i, j)
          i = covered.hi + 1
        }
        for (; i <= hi; i++) add(i, j)
        if (first === end) row.splice(first, 0, { lo, hi })
        else {
          span.lo = Math.min(lo, span.lo)
          span.hi = Math.max(hi, row[end - 1].hi)
          if (end > first + 1) row.splice(first + 1, end - first - 1)
        }
      }
    }
    let along = 0
    for (let p = 0; p + 1 < line.length; p += 2) {
      const x = line[p], z = line[p + 1]
      const nx = p + 3 < line.length ? line[p + 2] : x, nz = p + 3 < line.length ? line[p + 3] : z
      // Samples every half tile (at most 200 m) so a diagonal never skips a tile it crosses.
      const length = Math.hypot(nx - x, nz - z)
      const n = Math.max(1, Math.ceil(length / Math.min(size / 2, 2_000)))
      for (let k = 0; k < n; k++) mark(x + (nx - x) * k / n, z + (nz - z) * k / n, along + length * k / n)
      along += length
    }
    return { keys, ats }
  }
  function* within(size: number, reach: number, find: (key: string) => Rec | null | undefined): Generator<Rec> {
    const { keys, ats } = near(size, reach)
    for (let n = 0; n < keys.length; n++) {
      const r = find(keys[n])
      if (!r) continue
      if (reached) reached.set(r.sha256, Math.min(ats[n], reached.get(r.sha256) ?? Infinity))
      yield r
    }
  }
  return plan(release, tier, base, (function* () {
    if (part !== 'detail') for (const l of manifest.levels) {
      const reach = CORRIDOR_REACH.levels[Math.min(l.level, CORRIDOR_REACH.levels.length - 1)]
      yield* within(l.size, reach, key => l.tiles[key])
    }
    const far = manifest.far
    const reach = CORRIDOR_REACH.far[tier]
    if (far) for (let k = part === 'detail' ? 1 : 0; k < (part === 'core' ? 1 : reach.length); k++) {
      yield* within(far.size, reach[k], key => far.tiles[key]?.[k])
    }
  })(), wire)
}

/** Some of a plan's objects, with their totals. */
function subset(of: Plan, objects: PlanObject[]): Plan {
  return { ...of, objects, decodedBytes: objects.reduce((n, o) => n + o.bytes, 0),
    wireBytes: objects.reduce((n, o) => n + (o.wire ?? Math.round(o.bytes * WIRE_RATIO)), 0) }
}

/**
 * Splits a course's core into what the countdown waits for and what follows in the background. The wait is what the car
 * needs first along the line, up to `budget` bytes sent, kept in the plan's order. What the start itself needs is never
 * cut, so a release too big for the budget waits longer (and fails the budget check) instead. What follows is in the order the car
 * needs it, so the download stays ahead for as long as the link allows. Only real wire sizes are trusted: a release
 * without them waits for its whole core, as does a core inside the budget.
 */
export function splitCountdown(core: Plan, reached: ReadonlyMap<string, number>, budget = COUNTDOWN_BYTES): { wait: Plan; follow: Plan } {
  if (!core.exact || core.wireBytes <= budget) return { wait: core, follow: subset(core, []) }
  // The sort is stable: what is needed at the same point keeps the plan's order.
  const order = core.objects.toSorted((a, b) => reached.get(a.hash)! - reached.get(b.hash)!)
  let sum = 0, cut = 0
  while (cut < order.length && (reached.get(order[cut].hash) === 0 || sum + order[cut].wire! <= budget)) sum += order[cut++].wire!
  const first = new Set(order.slice(0, cut))
  return { wait: subset(core, core.objects.filter(o => first.has(o))), follow: subset(core, order.slice(cut)) }
}

// ── Yielding to play ──

/** Near terrain on the wire right now (bay.ts counts its high-priority fetches): downloads wait while it is above zero. */
export const streamBusy = { high: 0 }
const quiet = async (signal?: AbortSignal) => {
  while (streamBusy.high > 0) {
    signal?.throwIfAborted()
    await new Promise(r => setTimeout(r, 120))
  }
}

export interface Progress { checking?: boolean; done: number; total: number; wireBytes: number; totalWire: number; fetched: number }
export interface DownloadOptions {
  store?: TileStore
  signal?: AbortSignal
  concurrency?: number
  valid?: () => boolean
  onProgress?(p: Progress): void | Promise<void>
  /** Fetches one object's wire copy (stored.ts `fetchWireCopy`; the checks count requests through a stand-in). */
  fetchCopy?: typeof fetchWireCopy
}
/** The result of a download: how many objects came over the network, and how many the store already held. */
export interface Downloaded { fetched: number; held: number; wireBytes: number }

export class StorageFullError extends Error { constructor() { super('There is not enough room on this device.') } }

/** Use the same held hashes for the progress bar, the repair decision and the download queue. */
function coverage(objects: readonly PlanObject[], held: Map<string, number>) {
  const missing = objects.filter(x => !held.has(x.hash))
  const totalWire = objects.reduce((n, x) => n + (x.wire ?? held.get(x.hash) ?? Math.round(x.bytes * WIRE_RATIO)), 0)
  const wireBytes = objects.reduce((n, x) => n + (held.has(x.hash) ? (x.wire ?? held.get(x.hash)!) : 0), 0)
  const progress: Progress = { done: objects.length - missing.length, total: objects.length, wireBytes, totalWire, fetched: 0 }
  return { missing, progress }
}

/**
 * Fetches each object the store does not hold, checks it against its digest and keeps its wire copy, a few at a time,
 * written in batches (one index write a batch). Resolves when all are kept; rejects on an abort, a full store, or an
 * object that failed three times (what came before stays kept, so a retry resumes).
 */
export async function downloadObjects(objects: readonly PlanObject[], o: DownloadOptions = {}): Promise<Downloaded> {
  return downloadMissing(objects, await (o.store ?? tileStore).held('wire'), o)
}

async function downloadMissing(objects: readonly PlanObject[], held: Map<string, number>, o: DownloadOptions): Promise<Downloaded> {
  const store = o.store ?? tileStore, fetchCopy = o.fetchCopy ?? fetchWireCopy
  const { missing: todo, progress } = coverage(objects, held)
  await o.onProgress?.({ ...progress })
  let batch: { hash: string; data: Blob; wire: number }[] = [], batchBytes = 0
  let flushing: Promise<void> = Promise.resolve()
  const flush = () => {
    const items = batch
    batch = []; batchBytes = 0
    const run = flushing.then(async () => {
      if (!items.length || o.signal?.reason === LET_GO || o.valid?.() === false) return
      const kept = await store.putMany('wire', items, o.valid)
      if (kept.size < items.length) throw new StorageFullError()
      progress.done += items.length
      progress.wireBytes += items.reduce((n, i) => n + i.wire, 0)
      await o.onProgress?.({ ...progress })
    })
    flushing = run.catch(() => {})
    return run
  }
  const pending = new Set<Promise<void>>()
  let failure: unknown = null
  let next = 0
  const worker = async () => {
    while (next < todo.length && !failure) {
      const item = todo[next++]
      for (let attempt = 0; ; attempt++) {
        try {
          await quiet(o.signal)
          o.signal?.throwIfAborted()
          const copy = await fetchCopy(item.url, item.hash, { signal: o.signal, priority: 'low' })
          progress.fetched++
          batch.push({ hash: item.hash, data: copy.data, wire: copy.wire })
          batchBytes += copy.data.size
          if (batch.length >= 24 || batchBytes >= 6 * 1024 * 1024) {
            const p = flush()
            pending.add(p)
            p.then(() => pending.delete(p), e => { failure ??= e })
            // Backpressure: never more than one batch waiting to be written.
            await p.catch(() => {})
          }
          break
        } catch (e) {
          if (o.signal?.aborted || attempt >= 2) { failure ??= e; return }
          await new Promise(r => setTimeout(r, 400 * 2 ** attempt))
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, o.concurrency ?? 4) }, worker))
  // Keep a partial batch on pause or failure. Cancel and Clear discard it.
  await flush().catch(e => { failure ??= e })
  if (failure) throw failure
  return { fetched: progress.fetched, held: objects.length - todo.length, wireBytes: progress.wireBytes }
}

// ── When background work may run ──

interface Env {
  navigator?: { connection?: { saveData?: boolean; type?: string; effectiveType?: string; metered?: boolean }; maxTouchPoints?: number; standalone?: boolean; userAgent?: string }
  matchMedia?(q: string): { matches: boolean }
}
const standaloneIn = (env: Env) => !!env.navigator?.standalone || !!env.matchMedia?.('(display-mode: standalone)').matches || !!env.matchMedia?.('(display-mode: fullscreen)').matches
const touchIn = (env: Env) => (env.navigator?.maxTouchPoints ?? 0) > 0 && !!env.matchMedia?.('(pointer: coarse)').matches

/**
 * Background downloads need reported Wi-Fi on a desktop or in the installed app. Installation alone
 * says nothing about the cost of the link (iOS has no `navigator.connection`).
 */
export function trickleAllowed(env: Env = globalThis as unknown as Env): boolean {
  const c = env.navigator?.connection
  if (c?.type !== 'wifi' || c.saveData || c.metered) return false
  if (c.effectiveType && /(^|-)2g$|^3g$/.test(c.effectiveType)) return false
  return standaloneIn(env) || !touchIn(env)
}

/** An iPhone or iPad Safari tab, not the Home Screen app: Safari clears a site's storage after seven days without a visit. */
export function iosTab(env: Env = globalThis as unknown as Env): boolean {
  const ua = env.navigator?.userAgent ?? ''
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (env.navigator?.maxTouchPoints ?? 0) > 1)
  return ios && !standaloneIn(env)
}

// ── A Place kept on this device ──

/** The abort reason of a cancel or clear, which takes the Place's claim back (a pause keeps it). */
const LET_GO = 'let-go'

export type OfflineState = 'unknown' | 'none' | 'downloading' | 'paused' | 'kept' | 'update' | 'error' | 'unavailable'
export interface OfflineStatus {
  state: OfflineState
  /** What keeping the current release costs on this tier, and whether that figure is exact. */
  plan: { wireBytes: number; exact: boolean; objects: number } | null
  progress: Progress | null
  /** What the store holds now. */
  usage: { offline: number; cache: number; cooked: number }
  /** Whether the browser agreed to keep the store through storage pressure. */
  persisted: boolean | null
  message: string
}

export interface PlaceSource {
  /** The Place's id (place.json `id`) and name. */
  id: string
  name: string
  /** The Place's release pointer (`current.json`). */
  pointer: URL
}
interface Deps {
  store?: TileStore
  fetchCopy?: typeof fetchWireCopy
  fetch?: typeof fetch
  storage?: { persist?(): Promise<boolean>; persisted?(): Promise<boolean>; estimate?(): Promise<StorageEstimate> }
  tier: OfflineTier
}

/** Reads a release pointer, its manifest (checked against the pointer's digest) and its wire sizes. */
export async function readRelease(pointer: URL, get: typeof fetch = fetch): Promise<{ release: string; base: URL; manifest: Manifest; wire: WireSizes | null }> {
  const at = await (await get(pointer, { cache: 'no-cache' })).json() as { version: number; release: string; manifest: string; offline?: Inventory }
  if (at.version !== 1 || !/^[a-f0-9]{64}$/.test(at.release)) throw new Error('not a release pointer')
  const base = new URL(at.manifest, pointer)
  const answer = await get(base, { cache: 'no-cache' })
  if (!answer.ok) throw new Error(`manifest: ${answer.status}`)
  const bytes = await answer.arrayBuffer()
  if (await sha256(bytes) !== at.release) throw new Error('the manifest is not its release')
  const manifest = JSON.parse(new TextDecoder().decode(bytes)) as Manifest
  if (at.offline && at.offline.manifestBytes !== bytes.byteLength) throw new Error('Invalid city inventory')
  manifest.offline = at.offline
  const wire = await get(new URL('wire.json', base)).then(r => r.ok ? r.json() as Promise<WireSizes> : null).catch(() => null)
  return { release: at.release, base, manifest, wire: wire?.version === 1 && wire.sizes ? wire : null }
}

// As on the landing, adapt only requests for known static files. Read through the same
// verified decoder as terrain. A local 204 declines stored.ts's optional .br probe, so
// no unverified compressed body ever reaches a JSON reader. Updates bypass this view.
function installedFetch(network: typeof fetch, files: Record<string, string>): typeof fetch {
  return async (input, init) => {
    const req = input instanceof Request ? input : null
    const url = new URL(req ? req.url : String(input), location.href)
    const path = url.pathname.replace(/\.br$/, '')
    const hash = files[path]
    if (!hash || url.origin !== location.origin || (init?.method ?? req?.method ?? 'GET') !== 'GET'
      || url.searchParams.has('offline') || (init?.cache ?? req?.cache) === 'no-cache') return network(input, init)
    const signal = init?.signal ?? req?.signal
    signal?.throwIfAborted()
    if (url.pathname !== path) return new Response(null, { status: 204 })
    const hit = await readStored(hash)
    signal?.throwIfAborted()
    if (!hit) return network(input, init)
    return new Response(hit, { headers: { 'Content-Type': path.endsWith('.json') ? 'application/json' : 'application/octet-stream' } })
  }
}

type InstalledCityScope = typeof globalThis & {
  __vwInstalledCityFiles?: Record<string, string> | null
  __vwUseInstalledFiles?: (files?: Record<string, string> | null) => void
}

/** SF's bundled entry runs this before the page reads its inline realm. Keep playing the
 * installed release until Update commits. Settings independently checks current.json. */
export async function openInstalledCity() {
  ;(globalThis as InstalledCityScope).__vwInstalledCityFiles = null
  const tag = document.getElementById('realm')
  if (!tag?.textContent || !tileStore.enabled) return
  let realm: { id?: string; core?: string; release?: string; pinned?: unknown; street?: { life?: string; cars?: string }; bay?: { far?: { file?: string }[] }; packs?: unknown }
  try { realm = JSON.parse(tag.textContent) } catch { return }
  if (!realm?.id || !realm.release || !realm.pinned) return
  const record = await tileStore.place(realm.id)
  const city = record?.city
  if (!record?.complete || !city || record.pointer !== new URL(realm.release, location.href).pathname) return
  const base = new URL(city.manifest, location.href)
  if (base.origin !== location.origin || !record.release || city.files[base.pathname] !== record.release) return
  // The current page may carry a different release. Upgrade old install
  // records only from their own digest-checked copy of the manifest. Rebuilt
  // buildings are always read there: this page may have come with another core
  // than theirs, and then it opens its own city, since it could not play that one.
  let hash = city.buildingRules
  if (hash !== null) {
    const bytes = await readStored(record.release)
    if (!bytes) return
    try {
      const manifest = JSON.parse(new TextDecoder().decode(bytes)) as Manifest
      hash = installedRules(manifest, base, city.files)
      if (hash && manifest.buildings?.coreSha256 !== realm.core) {
        console.warn('The downloaded city was built with another engine core than this page has, so the page opens its own. Update the download to play offline.')
        return
      }
    } catch { return }
  }
  realm.pinned = { version: 1, release: record.release, manifest: base.pathname,
    rulesSha256: hash ?? installedPalette(base, city.files), ...(hash ? { buildings: 1 } : {}) }
  if (realm.street) {
    realm.street.life = new URL('life/', base).pathname
    realm.street.cars = new URL('cars/', base).pathname
  }
  // Inline survey metadata and pack layouts belong to the page's build. The installed
  // release has its own loose survey files, car sidecars and individual pack members.
  // A landmark's own far tile (far-own.ts) stays where the installed city has the very file.
  const far = realm.bay?.far?.filter((r) => Object.keys(city.files).some((path) => path.endsWith(`/bay/${r?.file}`)))
  if (far?.length) realm.bay = { far }
  else delete realm.bay
  delete realm.packs
  tag.textContent = JSON.stringify(realm)
  ;(globalThis as InstalledCityScope).__vwInstalledCityFiles = city.files
  globalThis.fetch = installedFetch(globalThis.fetch.bind(globalThis), city.files)
}

/** The junction worker owns its own fetch context and only reads the stored graph when the page adopted that city. */
export function installJunctionReader() {
  const network = globalThis.fetch.bind(globalThis)
  ;(globalThis as InstalledCityScope).__vwUseInstalledFiles = (files) => {
    globalThis.fetch = files ? installedFetch(network, files) : network
  }
}

/**
 * One Place's offline copy: its plan for this tier, its download (pause, resume, cancel), its update to a newer
 * release, and clearing the store. `onChange` hears every status change.
 */
export class OfflinePlace {
  readonly source: PlaceSource
  private deps: Deps
  private store: TileStore
  private current: Plan | null = null
  private run: AbortController | null = null
  private action = 0
  private writer = 0
  private inspection = 0
  /** The one startup trickle may resume a previous visit, never override a choice on this visit. */
  get canTrickle() { return this.action === 0 }
  private status: OfflineStatus = { state: 'unknown', plan: null, progress: null, usage: { offline: 0, cache: 0, cooked: 0 }, persisted: null, message: '' }
  private listeners = new Set<(s: OfflineStatus) => void>()
  /** The Place's name, and whether this is an iPhone or iPad Safari tab (the Settings section's note). */
  get name() { return this.source.name }
  readonly iosTab = iosTab()
  constructor(source: PlaceSource, deps: Deps) {
    this.source = source
    this.deps = deps
    this.store = deps.store ?? tileStore
  }
  get snapshot(): OfflineStatus { return { ...this.status } }
  onChange(fn: (s: OfflineStatus) => void): () => void { this.listeners.add(fn); return () => this.listeners.delete(fn) }
  private set(patch: Partial<OfflineStatus>) {
    this.status = { ...this.status, ...patch }
    for (const fn of this.listeners) fn(this.snapshot)
  }
  private async usage() {
    const u = await this.store.usage()
    return { offline: u.offline, cache: u.cache, cooked: u.cooked }
  }

  /** Reads the release and what is kept, and says where the Place stands. */
  async refresh(): Promise<OfflineStatus> {
    // A running download owns its plan and progress until it stops.
    return this.run ? this.snapshot : this.inspect()
  }
  private async inspect(): Promise<OfflineStatus> {
    if (!this.store.enabled) { this.set({ state: 'unavailable', message: 'This browser cannot keep places on this device.' }); return this.snapshot }
    const action = this.action, inspection = ++this.inspection
    const stale = () => action !== this.action || inspection !== this.inspection
    let p: Plan | null = null
    try {
      const r = await readRelease(this.source.pointer, this.deps.fetch)
      p = planPlace(r.manifest, r.release, r.base, this.deps.tier, r.wire)
    } catch { /* Disconnected startup can still use the last completed release. */ }
    const record = await this.store.place(this.source.id)
    const persisted = await this.deps.storage?.persisted?.().catch(() => null) ?? null
    if (stale()) return this.snapshot
    if (p && !this.run) await discardTransfer(this.source.id, p)
    const plan = p ? { wireBytes: p.wireBytes, exact: p.exact, objects: p.objects.length } : null
    let state: OfflineState = 'none'
    if (this.run) state = 'downloading'
    else if (record?.offline) {
      state = !record.complete ? 'paused' : p && record.release !== p.release ? 'update' : 'kept'
    }
    let progress: Progress | null = null
    if (record?.offline && p && !this.run) {
      try { await this.store.reconcileWire() }
      catch {
        if (!stale()) this.set({ state: 'error', message: 'Could not check storage on this device.' })
        return this.snapshot
      }
      const checked = coverage(p.objects, await this.store.held('wire'))
      progress = checked.progress
      // A phone claim omits desktop detail. Even cached detail needs a claim to survive eviction.
      if (state === 'kept') {
        const claimed = new Set(record.hashes)
        if (checked.missing.length || p.objects.some(o => !claimed.has(o.hash))) state = 'paused'
        // The rule requirement is derived from the manifest. Adding its
        // cached value to the record does not change the installed files.
        if (p.city && (!record.city || p.city.manifest !== record.city.manifest ||
          JSON.stringify(p.city.files) !== JSON.stringify(record.city.files))) state = record.city ? 'update' : 'paused'
      }
      if (state === 'update' && plan) plan.wireBytes = checked.missing.reduce((n, o) => n + (o.wire ?? Math.round(o.bytes * WIRE_RATIO)), 0)
    }
    const usage = await this.usage()
    if (stale()) return this.snapshot
    this.current = p
    this.set({ state, plan, progress, persisted, usage, message: p ? '' : 'The place’s release could not be read. Check the connection.' })
    return this.snapshot
  }

  /**
   * Keeps the Place's current release: marks it kept (so what comes is never evicted for room), asks the browser to
   * keep the store, fetches what is missing, and marks it complete. Also the update: a kept Place whose release moved
   * keeps the old set alongside the new until the new one is whole.
   */
  async download(o: { gentle?: boolean; allowed?: () => boolean } = {}): Promise<void> {
    const allowed = o.allowed ?? trickleAllowed
    if (this.run || (o.gentle && (!this.canTrickle || !allowed()))) return
    // Claimed before any wait, so a second press or the trickle cannot start a second run.
    const action = ++this.action
    // A pause can still flush. Removal or a new run revokes every earlier write, even
    // after its controller was detached. Never undo a stale write by dropping a newer claim.
    this.writer = action
    const valid = () => this.writer === action
    const run = this.run = new AbortController()
    // Whether a pause, cancel or clear let this run go (and maybe a resume started the next one) during a wait.
    const stale = () => run.signal.aborted || this.run !== run
    const lastStop = () => run.signal.aborted && this.action === action + 1
    try {
      if (!this.current) await this.inspect()
      const p = this.current
      if (stale()) return
      if (!p) { this.run = null; this.set({ state: 'error', message: 'The place’s release could not be read. Check the connection.' }); return }
      const est = await this.deps.storage?.estimate?.().catch(() => null)
      await this.store.reconcileWire()
      const held = await this.store.held('wire')
      const { cache, cooked } = await this.store.usage()
      const old = await this.store.place(this.source.id)
      if (stale()) return
      if (o.gentle && (!old?.offline || !allowed())) {
        this.run = null
        if (!old?.offline) this.set({ state: 'none', progress: null })
        return
      }
      const previous = old?.offline && old.complete ? old : null
      // A cached pointer from before city inventories cannot replace a complete city.
      if (previous?.city && !p.city) throw new Error('Missing city inventory')
      const hashes = [...new Set([...(previous?.hashes ?? []), ...p.objects.map(o => o.hash)])]
      const need = p.objects.reduce((n, o) => n + (held.has(o.hash) ? 0 : o.wire ?? Math.round(o.bytes * WIRE_RATIO)), 0)
      // The cache and cooked tiles give way to a kept Place, so they count as free room here.
      if (est?.quota && est.quota * 0.9 - Math.max(0, (est.usage ?? 0) - cache - cooked) < need * 1.05) throw new StorageFullError()
      if (stale()) return
      const ok = await this.store.keepPlace(this.source.id, { hashes, city: previous?.city, release: previous?.release ?? p.release, tier: previous?.tier ?? p.tier, complete: !!previous, pointer: this.source.pointer.pathname }, valid)
      if (stale()) return
      if (!ok) throw new Error('This browser would not keep the place.')
      const persisted = await this.deps.storage?.persist?.().catch(() => false) ?? null
      if (stale()) return
      const usageAtStart = await this.usage()
      if (stale()) return
      this.set({ state: 'downloading', persisted, usage: usageAtStart, progress: coverage(p.objects, held).progress, message: '' })
      const onProgress = (progress: Progress) => { if (!stale()) this.set({ progress }) }
      await quiet(run.signal)
      if (stale()) return
      if (o.gentle && !allowed()) { this.pause(); return }
      const staged = this.deps.fetchCopy ? undefined : await backgroundPlace(p, held, this.source, run.signal, onProgress, !!o.gentle)
      if (stale()) return
      if (staged === 'paused') { this.pause(); return }
      try {
        const copy = staged?.fetchCopy ?? this.deps.fetchCopy ?? fetchWireCopy
        await downloadObjects(p.objects, {
          store: this.store, signal: run.signal, valid,
          fetchCopy: o.gentle ? (...args) => {
            if (!allowed()) this.pause()
            run.signal.throwIfAborted()
            return copy(...args)
          } : copy,
          concurrency: o.gentle ? 1 : 4,
          onProgress: async progress => {
            const usage = await this.usage()
            if (!stale()) this.set({ progress: staged ? { ...progress, checking: true } : progress, usage })
          },
        })
      } finally { await staged?.clear() }
      // Whole: the kept set becomes this release's alone, which removes the old release's orphans. A cancel that came
      // after the last object must not be undone by it.
      if (stale()) return
      await this.store.reconcileWire()
      const stored = await this.store.held('wire')
      if (stale()) return
      if (p.objects.some(o => !stored.has(o.hash))) throw new Error('The download is incomplete.')
      const swapped = await this.store.keepPlace(this.source.id, { hashes: p.objects.map(o => o.hash), city: p.city, release: p.release, tier: p.tier, complete: true, pointer: this.source.pointer.pathname }, valid)
      if (stale()) return
      if (!swapped) throw new Error('This browser would not keep the place.')
      const usage = await this.usage()
      if (stale()) return
      this.run = null
      this.set({ state: 'kept', message: '', usage })
    } catch (e) {
      // A pause or cancel already let this run go, and a resume may have started the next one: leave that alone.
      if (stale()) return
      // A failed batch can still have committed some files. Count only those on disk.
      const progress = this.current ? coverage(this.current.objects, await this.store.held('wire')).progress : null
      const usage = await this.usage()
      if (stale()) return
      this.run = null
      this.set({ state: 'error', progress, message: e instanceof StorageFullError ? e.message : 'The download stopped. Check the connection and try again.', usage })
    } finally {
      // The final partial batch can land after Pause. Recount it locally without using a changed link.
      if (lastStop() && run.signal.reason !== LET_GO && this.current) {
        const { progress } = coverage(this.current.objects, await this.store.held('wire'))
        const usage = await this.usage()
        if (lastStop()) this.set({ progress, usage })
      }
    }
  }
  /** Stops the download, keeping what came and the Place's claim on it. */
  pause() {
    if (!this.run && !this.canTrickle) return
    this.action++
    if (!this.run) return
    this.run.abort()
    this.run = null
    this.set({ state: 'paused' })
  }
  /** Stops the download and lets the Place go: what came becomes ordinary cache. */
  cancel() { return this.remove(false) }
  /** Removes every kept Place, the cache and cooked tiles from this device. */
  clear() { return this.remove(true) }
  private async remove(all: boolean) {
    const action = ++this.action
    this.writer = action
    this.run?.abort(LET_GO)
    this.run = null
    await Promise.all([all ? this.store.clear() : this.store.dropPlace(this.source.id), discardTransfer(all ? undefined : this.source.id)])
    if (action !== this.action) return
    this.set({ state: 'none', progress: null })
    await this.refresh()
  }
}

/**
 * Keeps a race's corridor (racing-boot.ts through bay.ts): resolves when the countdown's share of it is in the store
 * (`splitCountdown`); `background` resolves when the rest is. A corridor is cache, not a kept Place: it stays under the
 * cache's cap.
 */
export async function keepCorridor(manifest: Manifest, release: string, base: URL, tier: OfflineTier, line: ArrayLike<number>, o: DownloadOptions & { wire?: WireSizes | null; countdownBytes?: number } = {}): Promise<Downloaded & { plan: Plan; background: Promise<Downloaded & { plan: Plan }> }> {
  const reached = new Map<string, number>()
  const core = planCorridor(manifest, release, base, tier, line, o.wire, 'core', reached)
  const { wait, follow } = splitCountdown(core, reached, o.countdownBytes)
  const store = o.store ?? tileStore
  const keep = async (part: Plan, concurrency: number) => {
    const before = await store.held('wire')
    const options = { concurrency, ...o }
    const done = await downloadMissing(part.objects, before, options)
    // The cache can evict old hits to admit later batches. Reconcile once, in request order.
    // Losing a freshly written tile means even this pass didn't fit. Never loop or refetch it.
    let held = await store.held('wire')
    o.signal?.throwIfAborted()
    const holes = part.objects.filter(obj => !held.has(obj.hash))
    if (holes.length) {
      if (o.valid?.() === false || holes.some(obj => !before.has(obj.hash))) throw new StorageFullError()
      // Replace the progress credit for those old hits with the bytes actually sent.
      const repaired = await downloadMissing(holes, held, { ...options, onProgress: undefined })
      done.wireBytes += repaired.wireBytes - coverage(holes, before).progress.wireBytes
      done.fetched += repaired.fetched
      done.held -= repaired.fetched
      held = await store.held('wire')
      o.signal?.throwIfAborted()
      if (part.objects.some(obj => !held.has(obj.hash))) throw new StorageFullError()
    }
    if (part !== wait && wait.objects.some(obj => !held.has(obj.hash))) throw new StorageFullError()
    return { ...done, plan: part }
  }
  const done = await keep(wait, 6)
  // What the car needs next goes before the far model's finer bands.
  const detail = planCorridor(manifest, release, base, tier, line, o.wire, 'detail')
  const next = new Set(follow.objects.map(o => o.hash))
  const rest = [...follow.objects, ...detail.objects.filter(o => !next.has(o.hash))]
  const background = keep(subset({ ...detail, exact: core.exact && detail.exact }, rest), 3)
  return { ...done, background }
}

export type { PlaceRecord }

/**
 * A while after the page settles, resume an earlier visit's download or update on eligible Wi-Fi,
 * yielding to play's own requests. Elsewhere wait for the player's Resume or Update.
 */
export function trickle(place: OfflinePlace, o: { delayMs?: number; allowed?: () => boolean } = {}): () => void {
  let stopped = false
  const allowed = o.allowed ?? trickleAllowed
  const ready = () => !stopped && place.canTrickle && allowed()
  const pending = (s: OfflineStatus | null) => s?.plan && (s.state === 'paused' || s.state === 'update')
  const timer = setTimeout(async () => {
    if (!ready()) return
    const s = await place.refresh().catch(() => null)
    if (!ready() || !pending(s)) return
    const go = () => {
      if (ready() && pending(place.snapshot)) void place.download({ gentle: true, allowed })
    }
    if (typeof globalThis.requestIdleCallback === 'function') globalThis.requestIdleCallback(go, { timeout: 30_000 })
    else go()
  }, o.delayMs ?? 20_000)
  return () => { stopped = true; clearTimeout(timer) }
}
