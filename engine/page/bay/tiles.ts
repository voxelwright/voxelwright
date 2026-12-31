import type { StreamHint } from '../road-stream.ts'
import { tileStore } from '../tile-store.ts'
import type { CoreCache } from './compile.ts'
import { digest, LEVELS, pause, type StreamContext, type TileBuffer } from './context.ts'
import { createCookWorker } from './cook.ts'
import { createTileFetch } from './fetch.ts'
import { stripWireFixtures, createFixtures } from './fixtures.ts'
import type { ManifestSource } from './manifest.ts'
import type { Requests } from './requests.ts'
import { isCookedBay, createTileStorage } from './storage.ts'
import type { Tally } from './telemetry.ts'
import { createTileCache } from './tile-cache.ts'
import type { StaticPacks } from './packs.ts'
import type { WorkerPort } from './worker-port.ts'

export function createTiles(
  env: StreamContext, requests: Requests, manifest: ManifestSource, worker: WorkerPort,
  cache: CoreCache, packs: StaticPacks, tally: Tally,
  streamCentre: (x: number, z: number, vx: number, vz: number) => { x: number; z: number },
) {
  const { CATENARY_WIRES_ON } = env
  const { where } = manifest
  const { levels } = worker
  const tileCache = createTileCache(env, worker, tally)
  const { tiles, corridorTiles, toStreamTileBuffer } = tileCache
  const fixtures = createFixtures(tiles)
  const { fit } = fixtures
  const storage = createTileStorage(fixtures, packs, cache)
  const { cookFormat, readCooked, saveCooked } = storage
  const { cookTile, digestBuffer } = createCookWorker(env, cache, packs, tally)
  const { fetchTile, fetchLocalTile, listed, clearVerified } = createTileFetch(env, requests, manifest, storage, tally, digestBuffer)

  /** Told that a streamed Bay tile finished fetching on the page, so `World` can wake overlapping `lacking` columns immediately. */
  let tileArrived: (level: number, x0: number, z0: number, size: number) => void = () => {}
  /** Registers a callback invoked whenever a Bay tile finishes fetching and enters `bytesHeld` on the page. */
  function setTileArrived(fn: (level: number, x0: number, z0: number, size: number) => void): void { tileArrived = fn }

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
    if (env.DEVICE !== 'phone' || !env.owns) return fn()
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

  /**
   * Internal refcounted tile lookup for `share()` and `ground()`: keeps the cached `ArrayBuffer` alive while
   * any caller is cloning or ingesting it, and detaches evicted tile buffers immediately once readers finish (#544).
   */
  async function acquireTile(level: number, key: string, pin = false, consumer?: string): Promise<{ body: TileBuffer | null; release: () => void }> {
    const source = await where()
    // Publish the in-flight request in the same turn as the lookup, even when several workers arrive together.
    // The cook worker always uses the first compiled module. Even when the
    // BAYC version matches, other builds must infer their own wall flags from
    // BAY1. Both forms share the byte budget and street fixture index.
    const rawOnly = !cache.cookBuild || (consumer !== undefined && consumer !== cache.cookBuild)
    const tile = `${level}/${key}`
    const name = rawOnly ? 'raw:' + tile : tile
    if (tiles.has(name)) return tiles.acquire(name, () => Promise.resolve(null), pin)
    const found = source.find(level, key)
    if (!found) { tally.water++; return { body: null, release: () => {} } }
    const load = () => runBoundedPhoneTile(level, async () => {
      const canStore = !rawOnly && requests.usesStore && tileStore.enabled
      const stripWires = level === 0 && CATENARY_WIRES_ON
      const format = canStore ? await cookFormat(level, stripWires) : ''
      // Rules that changed while the tile was on its way (a live edit) made it: it is not what the name says.
      const keep = (hash: string, cooked: ArrayBuffer) => cookFormat(level, stripWires)
        .then((now) => { if (now === format) return saveCooked(hash, format, tile, cooked) }).catch(() => {})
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
        if (local.sha256 && isCookedBay(cooked)) void keep(local.sha256, cooked)
        return toStreamTileBuffer(cooked)
      }
      const raw = await fetchTile(found)
      if (!raw) return null
      const saveHash = manifestHash && !found.listed
        ? (await digest(raw) ?? undefined)
        : manifestHash
      if (level === 0) fit(tile, raw, saveHash)
      const cooked = rawOnly ? (stripWires ? stripWireFixtures(raw) : raw) : await cookTile(raw, stripWires)
      if (saveHash && format && isCookedBay(cooked)) void keep(saveHash, cooked)
      return toStreamTileBuffer(cooked)
    })
    return tiles.acquire(name, load, pin, () => {
      const parts = key.split('_')
      const tx = Number(parts[0]), tz = Number(parts[1]), sz = source.levels[level]?.size ?? 0
      if (sz > 0 && Number.isFinite(tx) && Number.isFinite(tz)) tileArrived(level, tx * sz, tz * sz, sz)
    })
  }

  /** A tile's bytes, fetched once however many cores want it. Null for water. Throws where a tile that should come does not. */
  async function tile(level: number, key: string): Promise<ArrayBufferLike | null> {
    const { body, release } = await acquireTile(level, key, true)
    release()
    return body
  }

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

  function clearCorridor() { corridorTiles.clear() }
  /**
   * Has the page fetch the finest tiles within `reach` cells of a place, for whichever core asks for them next (`tile`
   * keeps them): what the makers of sectors will want once the world's boxes are round it (#450: the roof a flight is
   * on its way to). No core is made to hold them. Resolves when they have come, whether or not each did. Given a `velocity`
   * (cells a second) the tiles are those ahead of a fast eye, not round it (`streamCentre`).
   */
  async function warm(x: number, z: number, reach: number, velocity?: readonly [number, number], hint?: StreamHint, corners?: readonly { at: readonly number[] }[]): Promise<void> {
    if (!env.STREAM) return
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
        if (tiles.get(key)?.raw) return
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

  return { tileCache, fixtures, listed, clearVerified, setTileArrived, tile, acquireTile, whole, warm, clearCorridor }
}

export type Tiles = ReturnType<typeof createTiles>
