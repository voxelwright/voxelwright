// VXPK release pack reader (#82): fetches a packed bundle once, decodes its JSON directory, and hands out member
// slices. Callers fall back to fetching individual release objects whenever packing is disabled (`?packs=0`),
// unconfigured, or a pack cannot be read.
//
// Binary layout ("VXPK"):
//   [0..4]    "VXPK" (4 ASCII bytes)
//   [4..8]    u32 little-endian: byte length L of the UTF-8 JSON directory
//   [8..8+L]  JSON object mapping relative member path -> [byteOffset, byteLength]
//   [8+L..]   concatenated raw member payloads

import { LOCAL } from './local.ts'
import { storedBytes } from './stored-bytes.ts'
import { fetchStored } from './stored.ts'
import { releaseBuffer } from './wasm.ts'

export interface PackConfig {
  hashes?: Record<string, string>
  /** Base folder relative to the release manifest (default "packs/"). */
  dir?: string
  /** Single pack holding all landing cut .far tiles (e.g. "packs/landing.pack"). */
  landing?: string
  /** Band-0 far tiles grouped in squares x squares tiles (e.g. 4 = 2 km). */
  far0?: number
  horizon?: Record<string, string>
  far1?: number
  bay0?: number
  /** Single pack holding cars/index.json and all cars/<id>.json objects. */
  cars?: string
  /** Single pack holding life/index.json and life/transit.json. */
  lifeMeta?: string
  /** Street life squares grouped in km x km UTM squares (e.g. 4 = 4 km). */
  life?: number
  /** Street names squares grouped in km x km UTM squares (e.g. 4 = 4 km). */
  names?: number
}

const query = new URLSearchParams(globalThis.location?.search ?? '')
/** `?packs=0` disables reading release packs so callers fetch individual objects directly. */
export const PACKS_ENABLED = query.get('packs') !== '0'

const decoder = new TextDecoder()
interface CachedPack {
  promise: Promise<Map<string, Uint8Array<ArrayBuffer>> | null>
  bytes: number
  buf: ArrayBuffer | null
  map: Map<string, Uint8Array<ArrayBuffer>> | null
  readers: number
  evicted: boolean
  pinned: boolean
}
const packCache = new Map<string, CachedPack>()
/** Pack URLs previously downloaded and later evicted by `evictPacks()` due to device memory limits. */
const evictedPacks = new Set<string>()
let maxCachedPacks = 24
let maxCachedBytes = 128 << 20
let cachedBytes = 0

function tryReleasePack(entry: CachedPack): void {
  if (!entry.evicted || entry.pinned || entry.readers > 0 || !entry.buf) return
  const buf = entry.buf
  entry.buf = null
  entry.map?.clear()
  entry.map = null
  releaseBuffer(buf)
}

/** Whether a VXPK pack URL is currently cached or in flight in `packCache` (used by `far.ts` for pack-local batching, #544). */
export function isPackCached(url: string): boolean {
  return packCache.has(url)
}

/** The pack URLs cached or in flight, oldest first (the far worker reports them to the page's planner, #974). */
export function cachedPacks(): string[] {
  return [...packCache.keys()]
}

/** Sets the LRU count and byte ceiling for cached VXPK release packs (called from bay.ts per device tier, #255). */
export function setPackBudget(packs: number, bytes: number): void {
  maxCachedPacks = Math.max(1, packs | 0)
  maxCachedBytes = Math.max(1 << 20, bytes | 0)
  evictPacks()
}

function evictPacks(): void {
  while (packCache.size > maxCachedPacks || cachedBytes > maxCachedBytes) {
    let victim: [string, CachedPack] | null = null
    for (const pair of packCache) {
      const entry = pair[1]
      if (entry.pinned) continue
      if (entry.readers === 0) { victim = pair; break }
      // Let an older member finish parsing before dropping a newer pack just for count.
      // Never defer byte pressure or wait on an unfinished network request.
      if (entry.buf && cachedBytes <= maxCachedBytes) break
    }
    if (!victim) break
    const [url, entry] = victim
    cachedBytes -= entry.bytes
    packCache.delete(url)
    evictedPacks.add(url)
    entry.evicted = true
    tryReleasePack(entry)
  }
}

/** Decodes a VXPK binary buffer into a map of member path -> byte view. Throws on malformed input. */
export function unpack(bytes: Uint8Array<ArrayBuffer>): Map<string, Uint8Array<ArrayBuffer>> {
  if (bytes.byteLength < 8 || bytes[0] !== 0x56 || bytes[1] !== 0x58 || bytes[2] !== 0x50 || bytes[3] !== 0x4b) {
    throw new Error('not a VXPK pack')
  }
  const headLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true)
  const from = 8 + headLen
  if (from > bytes.byteLength) throw new Error('VXPK header truncated')
  const dir = JSON.parse(decoder.decode(bytes.subarray(8, from))) as Record<string, [number, number]>
  const out = new Map<string, Uint8Array<ArrayBuffer>>()
  for (const [name, entry] of Object.entries(dir)) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [offset, length] = entry
    if (offset < 0 || length < 0 || from + offset + length > bytes.byteLength) throw new Error(`VXPK member out of range: ${name}`)
    out.set(name, bytes.subarray(from + offset, from + offset + length))
  }
  return out
}

function acquirePack(url: string, pin: boolean, priority?: RequestPriority, hash = LOCAL?.packs?.hashes?.[url.slice(url.lastIndexOf('/') + 1)]): CachedPack | null {
  if (!PACKS_ENABLED) return null
  const existing = packCache.get(url)
  if (existing) {
    // Refresh LRU order.
    packCache.delete(url)
    packCache.set(url, existing)
    if (pin) existing.pinned = true
    else existing.readers++
    return existing
  }
  const entry: CachedPack = {
    promise: Promise.resolve(null),
    bytes: 0,
    buf: null,
    map: null,
    readers: pin ? 0 : 1,
    evicted: false,
    pinned: pin,
  }
  const p = storedBytes({ url, priority, hash }).then((buf) => {
    if (!buf) return null
    const bytes = new Uint8Array(buf)
    let map: Map<string, Uint8Array<ArrayBuffer>>
    try {
      map = unpack(bytes)
    } catch {
      releaseBuffer(buf)
      return null
    }
    entry.buf = buf
    entry.map = map
    if (packCache.get(url) === entry) {
      entry.bytes = bytes.byteLength
      cachedBytes += entry.bytes
      evictPacks()
    } else {
      entry.evicted = true
      tryReleasePack(entry)
    }
    return map
  }).catch(() => null)
  entry.promise = p
  evictedPacks.delete(url)
  packCache.set(url, entry)
  p.then((m) => {
    if (!m && packCache.get(url) === entry) {
      cachedBytes -= entry.bytes
      packCache.delete(url)
      entry.evicted = true
      tryReleasePack(entry)
    }
  })
  evictPacks()
  return entry
}

/** Fetches and caches a pack by URL (bounded LRU by count and bytes; hashed packs can be reopened from OPFS). Returns null on error. */
export function fetchPack(url: string): Promise<Map<string, Uint8Array<ArrayBuffer>> | null> {
  const entry = acquirePack(url, true)
  return entry ? entry.promise : Promise.resolve(null)
}

/** Reads one member's bytes (copied so callers can transfer/mutate safely) from a pack URL, or null on miss/failure. */
export async function readPackedBytes(packUrl: string, member: string, priority?: RequestPriority, hash?: string): Promise<Uint8Array<ArrayBuffer> | null> {
  const entry = acquirePack(packUrl, false, priority, hash)
  if (!entry) return null
  try {
    const m = await entry.promise
    const slice = m?.get(member)
    return slice ? slice.slice() : null
  } finally {
    entry.readers--
    tryReleasePack(entry)
    if (entry.readers === 0 && !entry.evicted) evictPacks()
  }
}

async function readPackedBytesForSignal(packUrl: string, member: string, signal?: AbortSignal | null): Promise<Uint8Array<ArrayBuffer> | null> {
  if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError')
  const pending = readPackedBytes(packUrl, member)
  if (!signal) return pending
  let onAbort: (() => void) | null = null
  let settled = false
  try {
    return await new Promise<Uint8Array<ArrayBuffer> | null>((resolve, reject) => {
      onAbort = () => {
        if (settled) return
        settled = true
        void pending.then((bytes) => { if (bytes) releaseBuffer(bytes.buffer) }, () => {})
        reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      pending.then((bytes) => {
        if (settled) return
        settled = true
        if (onAbort) signal.removeEventListener('abort', onAbort)
        if (signal.aborted) {
          if (bytes) releaseBuffer(bytes.buffer)
          reject(signal.reason ?? new DOMException('aborted', 'AbortError'))
        } else {
          resolve(bytes)
        }
      }, (err) => {
        if (settled) return
        settled = true
        if (onAbort) signal.removeEventListener('abort', onAbort)
        reject(err)
      })
    })
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

const PACK_CONTENT_TYPES: Record<string, string> = {
  '.json': 'application/json',
  '.png': 'image/png',
}
const packContentType = (member: string): string => {
  const dot = member.lastIndexOf('.')
  return dot >= 0 ? (PACK_CONTENT_TYPES[member.slice(dot)] ?? 'application/octet-stream') : 'application/octet-stream'
}

/** Resolves `packs/cars.pack` beside a release's `cars/` folder, or null when packing is disabled or unconfigured. */
export function carsPackUrlFor(carsFolder: string | URL | null | undefined, packs: PackConfig | null | undefined): string | null {
  if (!PACKS_ENABLED || !carsFolder || !packs?.cars) return null
  const base = new URL(String(carsFolder), typeof location !== 'undefined' ? location.href : undefined)
  return new URL(packs.cars, new URL('../', base)).href
}

/**
 * Returns a `fetch`-compatible reader that serves plain GETs directly under `folderUrl` from `packUrl`
 * (`<memberPrefix>/<file>`) whenever packing is enabled and the member is present, falling back to `fallback`
 * (`fetchStored`) otherwise (#1112). Aborting `init.signal` rejects this caller without aborting the shared pack fetch.
 */
export function createPackFetch(
  packUrl: string | null,
  folderUrl: string | URL | null | undefined,
  memberPrefix: string,
  fallback: (url: string, init?: RequestInit) => Promise<Response> = fetchStored,
): (url: string, init?: RequestInit) => Promise<Response> {
  if (!PACKS_ENABLED || !packUrl || !folderUrl) return fallback
  const base = new URL(String(folderUrl), typeof location !== 'undefined' ? location.href : undefined)
  const basePath = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`
  const prefix = memberPrefix.endsWith('/') ? memberPrefix : `${memberPrefix}/`
  return async (url: string, init?: RequestInit): Promise<Response> => {
    if (init?.method && init.method !== 'GET') return fallback(url, init)
    const signal = init?.signal
    if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError')
    const resolved = new URL(url, typeof location !== 'undefined' ? location.href : undefined)
    if (resolved.origin === base.origin && !resolved.search && resolved.pathname.startsWith(basePath)) {
      const rel = resolved.pathname.slice(basePath.length)
      if (rel && !rel.includes('/') && !rel.includes('..')) {
        // If this pack was already downloaded and later evicted under a tight device memory budget (phone/tablet),
        // fall back to fetching the single small member instead of re-fetching/re-decoding the whole pack (#1112).
        if (!packCache.has(packUrl) && evictedPacks.has(packUrl)) {
          return fallback(url, init)
        }
        const member = `${prefix}${rel}`
        const bytes = await readPackedBytesForSignal(packUrl, member, signal)
        if (signal?.aborted) {
          if (bytes) releaseBuffer(bytes.buffer)
          throw signal.reason ?? new DOMException('aborted', 'AbortError')
        }
        // `bytes` is not detached once the Response holds it: WebKit's Response keeps the buffer rather than copying
        // it, so detaching it served iPhones an empty member (2026-12-11).
        if (bytes) {
          return new Response(bytes, {
            status: 200,
            statusText: 'OK',
            headers: { 'content-type': packContentType(member) },
          })
        }
      }
    }
    if (signal?.aborted) throw signal.reason ?? new DOMException('aborted', 'AbortError')
    return fallback(url, init)
  }
}

/**
 * A `fetch`-compatible reader for a release's `cars/` assets (JSONs, `.hms` meshes, `.png` surface masks):
 * reads from `packs/cars.pack` whenever packing is enabled and the member is packed, falling back to `fallback`
 * (`fetchStored`) otherwise (#1112).
 */
export function carsPackFetch(
  carsFolder: string | URL | null | undefined,
  packs: PackConfig | null | undefined,
  fallback: (url: string, init?: RequestInit) => Promise<Response> = fetchStored,
): (url: string, init?: RequestInit) => Promise<Response> {
  return createPackFetch(carsPackUrlFor(carsFolder, packs), carsFolder, 'cars', fallback)
}

const parseQueue: (() => void)[] = []
let parseScheduled = false
let lastParseAt = -1000

/** Yields a macrotask between large JSON decodes from shared VXPK packs so concurrent readers never stack into one frame (#255). */
function scheduleParse(): Promise<void> {
  const now = typeof performance !== 'undefined' ? performance.now() : 0
  if (!parseScheduled && parseQueue.length === 0 && now - lastParseAt >= 12) {
    lastParseAt = now
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    parseQueue.push(resolve)
    if (!parseScheduled) {
      parseScheduled = true
      const pump = () => {
        const next = parseQueue.shift()
        if (!next) { parseScheduled = false; return }
        lastParseAt = typeof performance !== 'undefined' ? performance.now() : 0
        next()
        if (parseQueue.length) setTimeout(pump, 0)
        else parseScheduled = false
      }
      setTimeout(pump, 0)
    }
  })
}

/** Reads and parses one JSON member from a pack URL, or null on miss/failure. */
export async function readPackedJson<T>(packUrl: string, member: string): Promise<T | null> {
  const entry = acquirePack(packUrl, false)
  if (!entry) return null
  try {
    const m = await entry.promise
    const slice = m?.get(member)
    if (!slice) return null
    if (slice.byteLength >= 32_768) await scheduleParse()
    try { return JSON.parse(decoder.decode(slice)) as T } catch { return null }
  } finally {
    entry.readers--
    tryReleasePack(entry)
    if (entry.readers === 0 && !entry.evicted) evictPacks()
  }
}

/** UTM square pack name (`<prefix>-<gx>_<gz>.pack`) for a `<e>_<n>` square grouped into `km` km squares. */
export function squarePackName(prefix: string, square: string, km: number): string | null {
  const parts = square.split('_')
  if (parts.length !== 2) return null
  const e = Number(parts[0]), n = Number(parts[1])
  if (!Number.isFinite(e) || !Number.isFinite(n)) return null
  return `${prefix}-${Math.floor(e / km)}_${Math.floor(n / km)}.pack`
}
