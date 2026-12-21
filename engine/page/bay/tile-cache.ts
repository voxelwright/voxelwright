import { createTileHold, type HeldTile, type TileHold } from '../bay-tiles.ts'
import { BreadcrumbTrail, BREADCRUMB_TTL_MS } from '../stream-traversal.ts'
import { releaseBuffer } from '../wasm.ts'
import { LEVELS, toShared, type StreamContext, type TileBuffer } from './context.ts'
import type { WorkerPort } from './worker-port.ts'
import type { Tally } from './telemetry.ts'

export function createTileCache(env: StreamContext, { levels }: WorkerPort, tally: Tally) {
  const { HOLD } = env
  /** On phones (1 maker worker), keep streamed tiles as plain detachable `ArrayBuffer`s so eviction frees native backing immediately via `releaseBuffer` instead of piling up un-detachable `SharedArrayBuffer`s in `jsPageBacking` (#544). */
  function toStreamTileBuffer(buf: ArrayBuffer | null): TileBuffer | null {
    return env.DEVICE === 'phone' ? buf : toShared(buf)
  }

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
  function recordBreadcrumb(x: number, z: number, now = performance.now()): void {
    const lvls = levels()
    const s0 = lvls[0]?.size ?? LEVELS[0].size
    if (s0 > 0) breadcrumbTiles.mark(`0/${Math.floor(x / s0)}_${Math.floor(z / s0)}`, now)
    const s1 = lvls[1]?.size ?? LEVELS[1].size
    if (s1 > 0) breadcrumbTiles.mark(`1/${Math.floor(x / s1)}_${Math.floor(z / s1)}`, now)
  }
  /** True when `tileKey` (`level/tx_tz` or `raw:level/tx_tz`) was traversed within the breadcrumb hysteresis window (#1617). */
  function isBreadcrumbTile(tileKey: string, now = performance.now()): boolean {
    const key = tileKey.startsWith('raw:') ? tileKey.slice(4) : tileKey
    return breadcrumbTiles.has(key, now)
  }
  /** Clears recorded tile breadcrumbs (for tests & realm resets, #1617). */
  function clearBreadcrumbs(): void { breadcrumbTiles.clear() }

  const BREADCRUMB_SCORE_BONUS = 1_000_000
  const corridorTiles = new Set<string>()
  const tileScore = (k: string, e: HeldTile, now: number) =>
    (corridorTiles.has(k) ? 1e6 : 0) + e.used + Math.min(e.hits, 12) * 24 + (isBreadcrumbTile(k, now) ? BREADCRUMB_SCORE_BONUS : 0)
  /** The tiles the page holds for its cores: each fetched once, the last wanted kept up to `HOLD.bytes` (bay-tiles.ts). */
  const tiles: TileHold = createTileHold({
    budget: () => HOLD.bytes,
    canPack: () => env.DEVICE !== 'phone'
      && typeof CompressionStream === 'function'
      && typeof DecompressionStream === 'function'
      && typeof Blob === 'function',
    release: releaseBuffer,
    score: tileScore,
    deflate: deflateTile,
    inflate: inflateTile,
    onTotal: (bytes) => { tally.held = bytes },
    onShared: () => { tally.shared++ },
  })

  return {
    tiles, toStreamTileBuffer, corridorTiles, recordBreadcrumb, isBreadcrumbTile, clearBreadcrumbs,
  }
}
