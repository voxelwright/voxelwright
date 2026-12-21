import { STYLE_C } from '../style.ts'
import { sha256, tileStore } from '../tile-store.ts'
import type { CoreCache } from './compile.ts'
import type { TileBuffer } from './context.ts'
import type { Fixtures } from './fixtures.ts'
import type { StaticPacks } from './packs.ts'

const MAGIC_BAYC = 0x43594142
export const isCookedBay = (body: TileBuffer): boolean =>
  body.byteLength >= 4 && new DataView(body, 0, 4).getUint32(0, true) === MAGIC_BAYC

export function createTileStorage(fixtures: Fixtures, { surveyedBridges }: StaticPacks, cache: CoreCache) {
  // BAYC v2 depends on the wall style, wire policy and bridge survey. Bump the recipe when
  // cooking changes even if the Rust binary layout stays compatible.
  let bridgeHash: Promise<string> | undefined
  async function cookFormat(level: number, strip: boolean) {
    const survey = level ? 'coarse' : await (bridgeHash ??= surveyedBridges().then(b =>
      b ? sha256(new Uint8Array(b).slice().buffer) : 'none').catch(() => 'none'))
    const build = await cache.cookDigest
    return survey && build ? `bayc2-2-${+STYLE_C}-${+strip}-${survey}-${build}` : ''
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
    const snapshot = fixtures.snapshot(tile, hash)
    if (snapshot === undefined) return
    const payload = new Blob([new Uint32Array([cooked.byteLength]), cooked, snapshot])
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
      fixtures.restore(tile, hash, decoder.decode(new Uint8Array(bytes, end)))
      return bytes.slice(68, end)
    } catch { return null }
  }

  return { cookFormat, getLocalValidator, setLocalValidator, deleteLocalValidator, readCooked, saveCooked }
}

export type TileStorage = ReturnType<typeof createTileStorage>
