import { sha256, tileStore } from '../tile-store.ts'
import { releaseBuffer } from '../wasm.ts'
import type { CoreCache } from './compile.ts'
import type { TileBuffer } from './context.ts'
import type { Fixtures } from './fixtures.ts'
import type { StaticPacks } from './packs.ts'

export const MAGIC_BAYC = 0x43594142
/** Matches `BAYC_VERSION` in `engine/core/src/bay/pack.rs` (pinned by `engine/test/stream-r3.mjs`). */
export const BAYC_VERSION = 3
/** Fixed 32-word `BAYC` header size (`[u32; 32]` in `engine/core/src/bay/pack.rs`). */
export const BAYC_HEADER_BYTES = 128
const COOK_RECIPE = 2
const HEX64 = /^[a-f0-9]{64}$/

const isCookedBayHeader = (view: DataView, offset: number, length: number): boolean =>
  length >= BAYC_HEADER_BYTES &&
  offset + 8 <= view.byteLength &&
  view.getUint32(offset, true) === MAGIC_BAYC &&
  view.getUint32(offset + 4, true) === BAYC_VERSION

export const isCookedBay = (body: TileBuffer): boolean =>
  body.byteLength >= BAYC_HEADER_BYTES && isCookedBayHeader(new DataView(body, 0, 8), 0, body.byteLength)

export function createTileStorage(fixtures: Fixtures, { surveyedBridges, rulesName }: StaticPacks, cache: CoreCache) {
  // BAYC v3 depends on the wire policy, bridge survey, place rules (with a generated city's buildings) and cooker build. Bump COOK_RECIPE when
  // cooking changes even if the Rust binary layout stays compatible.
  let bridgeHash: Promise<string> | undefined
  async function cookFormat(level: number, strip: boolean) {
    const survey = level ? 'coarse' : await (bridgeHash ??= surveyedBridges().then(b =>
      b && b.byteLength ? sha256(new Uint8Array(b).slice().buffer) : 'none').catch(() => 'none'))
    const [rules, build] = await Promise.all([rulesName(), cache.cookDigest])
    return survey && rules && typeof build === 'string' && HEX64.test(build)
      ? `bayc${BAYC_VERSION}-${COOK_RECIPE}-${+strip}-${survey}-${rules}-${build}`
      : ''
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
            if (!v || typeof v.sha256 !== 'string' || !HEX64.test(v.sha256)) continue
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
  // In browsers, schedule the ~5 ms SHA-256 + Blob + OPFS write on `requestIdleCallback` so
  // background cooked-tile persistence never steals time from an active driving frame (#2855).
  const MAX_DEFERRED_COOKED_SAVES = 4
  const deferredCookedQueue: { hash: string; format: string; buf: ArrayBuffer }[] = []
  let deferredCookedRunning = false
  const scheduleIdle = (fn: () => void) => {
    const ric = (globalThis as { requestIdleCallback?: (cb: (d: { timeRemaining: () => number; didTimeout: boolean }) => void, opts?: { timeout: number }) => number }).requestIdleCallback
    if (typeof ric === 'function') {
      ric((deadline) => {
        if (!deadline.didTimeout && deadline.timeRemaining() < 6) {
          scheduleIdle(fn)
          return
        }
        fn()
      }, { timeout: 3000 })
    } else {
      fn()
    }
  }
  const persistCookedBuf = async (hash: string, format: string, buf: ArrayBuffer) => {
    const u8 = new Uint8Array(buf)
    let blob: Blob
    try {
      const sum = await sha256(u8.subarray(64))
      for (let i = 0; i < 64; i++) u8[i] = sum.charCodeAt(i)
      blob = new Blob([buf])
    } finally {
      releaseBuffer(buf)
    }
    await tileStore.put(hash, format, blob)
  }
  const drainDeferredCooked = () => {
    if (deferredCookedRunning) return
    const next = deferredCookedQueue.shift()
    if (!next) return
    deferredCookedRunning = true
    void persistCookedBuf(next.hash, next.format, next.buf)
      .catch(() => {})
      .finally(() => {
        deferredCookedRunning = false
        if (deferredCookedQueue.length > 0) scheduleIdle(drainDeferredCooked)
      })
  }
  async function saveCooked(hash: string, format: string, tile: string, cooked: ArrayBuffer) {
    if (!format || !isCookedBay(cooked)) return
    const snapshot = fixtures.snapshot(tile, hash)
    if (snapshot === undefined) return
    const snapBytes = new TextEncoder().encode(snapshot)
    const total = 68 + cooked.byteLength + snapBytes.byteLength
    if (!tileStore.canQueue(total)) return
    const buf = new ArrayBuffer(total)
    const u8 = new Uint8Array(buf)
    new DataView(buf).setUint32(64, cooked.byteLength, true)
    u8.set(new Uint8Array(cooked), 68)
    u8.set(snapBytes, 68 + cooked.byteLength)
    const hasRic = typeof (globalThis as { requestIdleCallback?: unknown }).requestIdleCallback === 'function'
    if (!hasRic) {
      await persistCookedBuf(hash, format, buf)
      return
    }
    while (deferredCookedQueue.length >= MAX_DEFERRED_COOKED_SAVES) {
      const dropped = deferredCookedQueue.shift()
      if (dropped) releaseBuffer(dropped.buf)
    }
    deferredCookedQueue.push({ hash, format, buf })
    if (!deferredCookedRunning) scheduleIdle(drainDeferredCooked)
  }
  async function readCooked(hash: string, format: string, tile: string) {
    if (!format) return null
    const bytes = await tileStore.read(hash, format)
    if (!bytes) return null
    try {
      if (bytes.byteLength < 68 + BAYC_HEADER_BYTES) return null
      const decoder = new TextDecoder()
      if (await sha256(new Uint8Array(bytes, 64)) !== decoder.decode(new Uint8Array(bytes, 0, 64))) return null
      const view = new DataView(bytes)
      const cookedLen = view.getUint32(64, true)
      const end = 68 + cookedLen
      if (end > bytes.byteLength || !isCookedBayHeader(view, 68, cookedLen)) return null
      fixtures.restore(tile, hash, decoder.decode(new Uint8Array(bytes, end)))
      return bytes.slice(68, end)
    } catch { return null }
    finally { releaseBuffer(bytes) }
  }

  return { cookFormat, getLocalValidator, setLocalValidator, deleteLocalValidator, readCooked, saveCooked }
}

export type TileStorage = ReturnType<typeof createTileStorage>
