// A far tile's bytes, read off the page's thread (#974). The page's planner (far.ts) says what it wants: the tile's
// own address, and the release pack and member that may hold it. The unpack worker (far-unpack.ts) fetches the pack or
// the tile, keeps the far packs in its own bounded cache (pack.ts, the tier's `packCache` and `packBytes`), unpacks the
// tile and transfers its faces back. No far response body is received on the page's thread: a Chrome trace of a night
// chase on the Ally had 39 ms a second of `ResponseBodyLoader::DidFinishLoadingBody` there, up to 14 ms in one frame.

import { brotliDecoder } from './brotli.ts'
import { farFaces, farHeader } from './far-faces.ts'
import { isPackCached, readPackedBytes } from './pack.ts'
import { tileStore } from './tile-store.ts'
import { fetchStored, readStored } from './stored.ts'
import { releaseBuffer } from './wasm.ts'

/** What the page asks for: absolute URLs, because a worker resolves relative ones against its own script. */
export interface FarAsk {
  /** The tile's own `.far` object, fetched when it is not in a pack. */
  url: string
  /** The release pack that may hold it, and its member path there; null when packs are off or have no such pack. */
  packHash?: string
  hash?: string
  pack: string | null
  member: string | null
  /** The listed byte size (-1 when unlisted): a pack member of another size is not trusted, and the `.far` is fetched. */
  size: number
  priority?: RequestPriority
}
/** A tile as the worker hands it over: its header, its faces as interleaved 20-byte vertices, and its bytes on the wire. */
export interface FarRead<H> { head: H; buf: ArrayBuffer; offset: number; length: number; wire: number }
/** A request to the worker: an ask, and the pack cache bound for the device's tier. */
export interface FarJob extends FarAsk { id: number; packs: number; packBytes: number }
/** The worker's reply: a tile or an error, and the pack URLs its cache holds or is fetching now. */
export interface FarReply<H> { id: number; head?: H; buf?: ArrayBuffer; offset?: number; length?: number; wire?: number; error?: string; hot: string[] }

const aborted = (signal: AbortSignal) => signal.reason ?? new DOMException('far read aborted', 'AbortError')

/** Decodes a `.far` header and transposes grouped 20-byte face columns into interleaved vertices (#83). Takes `buf`. */
export async function unpackFar<H extends { grouped?: boolean }>(buf: ArrayBuffer): Promise<Omit<FarRead<H>, 'wire'>> {
  const { head, offset } = farHeader<H>(new Uint8Array(buf))
  const raw = new Uint8Array(buf, offset)
  if (!head.grouped) return { head, buf, offset, length: raw.byteLength }
  const flat = farFaces(raw, head.delta ? await brotliDecoder() : undefined)
  // The grouped input is dead once transposed: free it now rather than at the next GC (#544).
  releaseBuffer(buf)
  return { head, buf: flat.buffer, offset: 0, length: flat.byteLength }
}

/**
 * Reads one far tile: from its pack when the pack holds a member of the listed size, else from its own address; a
 * missing pack falls back to the `.far` as before (#82). An abort stops the tile's own fetch; a pack fetch other tiles
 * share is never cut, and its copy is dropped. A status that is not ok throws with the status, as the page did.
 */
export async function readFar<H extends { grouped?: boolean }>(ask: FarAsk, signal: AbortSignal | null): Promise<FarRead<H>> {
  let buf: ArrayBuffer | null = null
  // A tile kept by its digest (a kept Place or a race's corridor, offline.ts) comes before its pack: no request at all.
  if (ask.hash && tileStore.enabled) {
    const hit = await readStored(ask.hash)
    if (hit && (ask.size < 0 || hit.byteLength === ask.size)) buf = hit
  }
  if (!buf && ask.pack && ask.member) {
    // `readPackedBytes` copies the member, so its buffer is ours alone: transfer it, never the cached pack (#544).
    const bytes = await readPackedBytes(ask.pack, ask.member, ask.priority, ask.packHash)
    if (bytes && (ask.size < 0 || bytes.byteLength === ask.size)) buf = bytes.buffer
    else if (bytes) releaseBuffer(bytes.buffer)
  }
  if (signal?.aborted) { releaseBuffer(buf); throw aborted(signal) }
  if (!buf) {
    const answer = await fetchStored(ask.url, { signal, priority: ask.priority }, ask.hash)
    if (!answer.ok) throw new Error(`${answer.status}`)
    buf = await answer.arrayBuffer()
  }
  const wire = buf.byteLength
  return { ...await unpackFar<H>(buf), wire }
}

/** A tile on the page: its header and its faces, viewed in the buffer the worker transferred. */
export interface FarTile<H> { head: H; faces: Uint8Array<ArrayBuffer>; wire: number }
export interface FarFetcher<H> {
  /** Asks for a tile; rejects with the fetch's status or error, or with the signal's reason when it is aborted. */
  read(ask: FarAsk, signal?: AbortSignal): Promise<FarTile<H>>
  /** Whether a pack is held or being fetched (the planner batches tiles of a hot pack together, #544). */
  hot(packUrl: string): boolean
  /** Terminates the unpack worker and rejects pending tile reads on teardown (#1495). */
  destroy?(): void
}

/**
 * The page's side: one worker for fetching and unpacking (phones keep one Wasm instance and few workers, #255), a
 * promise per request, an abort message per cancelled one, and a mirror of the worker's hot packs for the planner.
 * Without workers (Node) it reads on this thread against the page's own pack cache.
 */
export function farFetcher<H extends { grouped?: boolean }>(budget: () => { packCache: number; packBytes: number }): FarFetcher<H> {
  if (typeof Worker === 'undefined') {
    return {
      read: async (ask, signal) => {
        const r = await readFar<H>(ask, signal ?? null)
        return { head: r.head, faces: new Uint8Array(r.buf, r.offset, r.length), wire: r.wire }
      },
      hot: isPackCached,
    }
  }
  let worker: Worker | null = null
  let seq = 0
  const jobs = new Map<number, { resolve: (t: FarTile<H>) => void; reject: (e: unknown) => void }>()
  const hot = new Set<string>()
  const start = (): Worker => {
    const w = new Worker(new URL('./far-unpack.ts', import.meta.url), { type: 'module' })
    w.onmessage = (e: MessageEvent<FarReply<H>>) => {
      const m = e.data
      hot.clear()
      for (const url of m.hot) hot.add(url)
      const job = jobs.get(m.id)
      // Aborted on this side already: the faces are nobody's.
      if (!job) { releaseBuffer(m.buf); return }
      jobs.delete(m.id)
      if (m.error !== undefined || m.head === undefined || !m.buf) job.reject(new Error(m.error ?? 'far read failed'))
      else job.resolve({ head: m.head, faces: new Uint8Array(m.buf, m.offset ?? 0, m.length), wire: m.wire ?? m.buf.byteLength })
    }
    w.onerror = () => {
      for (const job of jobs.values()) job.reject(new Error('far unpack worker failed'))
      jobs.clear()
      hot.clear()
      w.terminate()
      if (worker === w) worker = null
    }
    return w
  }
  return {
    read: (ask, signal) => new Promise<FarTile<H>>((resolve, reject) => {
      if (signal?.aborted) { reject(aborted(signal)); return }
      const w = worker ??= start()
      const id = ++seq
      jobs.set(id, { resolve, reject })
      if (ask.pack) hot.add(ask.pack)
      const { packCache, packBytes } = budget()
      w.postMessage({ ...ask, id, packs: packCache, packBytes } satisfies FarJob)
      signal?.addEventListener('abort', () => {
        if (!jobs.delete(id)) return
        w.postMessage({ id, abort: true })
        reject(aborted(signal))
      }, { once: true })
    }),
    hot: (packUrl) => hot.has(packUrl),
    destroy() {
      for (const job of jobs.values()) job.reject(new Error('far fetcher destroyed'))
      jobs.clear()
      hot.clear()
      if (worker) {
        worker.terminate()
        worker = null
      }
    },
  }
}
