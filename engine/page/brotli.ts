// Brotli in wasm (#1113, core/brotli): for stored.ts where the browser has no DecompressionStream('brotli') (Chromium).
// 216 KB of wasm, 59 KB on the wire, fetched the first time a context needs it. About 330 MB/s of output on a
// macbook, 1.4x native zlib; the largest release file took 8 ms. A worker decodes on its own thread; the page hands its
// files to one decode worker (brotli-worker.ts), so none of it runs on the page's thread.

interface Exports {
  memory: WebAssembly.Memory
  input(n: number): number
  decode(n: number): number
  output(): number
}

let loading: Promise<Exports> | null = null
/** The error a stream that is not valid Brotli rejects with (any other is the decoder failing to load or run). */
export const NOT_BROTLI = 'not a valid Brotli stream'

/** The decoder's bytes: small enough to read whole, whatever type the host gives `.wasm`. */
async function fetchBrotliWasm(): Promise<ArrayBuffer> {
  const r = await fetch(new URL('./brotli.wasm', import.meta.url))
  if (!r.ok) throw new Error(`brotli.wasm: ${r.status}`)
  return r.arrayBuffer()
}

/** This context's decoder, fetched and compiled once (the checks pass the bytes). A failed load is tried again next time. */
export function brotliDecoder(from: BufferSource | null = null): Promise<Exports> {
  return (loading ??= (async () => (await WebAssembly.instantiate(from ?? await fetchBrotliWasm(), {})).instance.exports as unknown as Exports)()
    .catch((e) => { loading = null; throw e }))
}

/** Decodes a whole Brotli stream on this thread. Throws on a stream that is not valid Brotli. */
export function decodeWith(x: Exports, compressed: Uint8Array): Uint8Array<ArrayBuffer> {
  // `input` may grow the memory, so the view is taken after it.
  const at = x.input(compressed.byteLength)
  new Uint8Array(x.memory.buffer, at, compressed.byteLength).set(compressed)
  const n = x.decode(compressed.byteLength)
  if (n < 0) throw new Error(NOT_BROTLI)
  // Copied out: the decoder's buffer is reused, and its memory may grow under a view on the next call.
  return new Uint8Array(x.memory.buffer, x.output(), n).slice()
}

// ── The page's decode worker ──
let worker: Worker | null = null, asks = 0
const waiting = new Map<number, { resolve: (b: ArrayBuffer) => void; reject: (e: Error) => void }>()
function decodeWorker(): Worker {
  if (worker) return worker
  const w = new Worker(new URL('./brotli-worker.ts', import.meta.url), { type: 'module' })
  w.onmessage = (e: MessageEvent<{ id: number; buf?: ArrayBuffer; error?: string }>) => {
    const p = waiting.get(e.data.id)
    waiting.delete(e.data.id)
    if (e.data.buf) p?.resolve(e.data.buf)
    else p?.reject(new Error(e.data.error ?? 'brotli worker failed'))
  }
  w.onerror = (ev) => {
    ev.preventDefault?.()
    // A worker that cannot start fails everything it holds; the next ask starts a new one.
    for (const p of waiting.values()) p.reject(new Error('brotli worker failed'))
    waiting.clear()
    worker = null
  }
  return (worker = w)
}

/**
 * Decodes a whole Brotli stream with the wasm decoder: on this thread in a worker, in the decode worker on the page.
 * Takes `compressed` (on the page it is transferred). Rejects on a stream that is not valid Brotli or a decoder that
 * will not load.
 */
export async function decodeBrotli(compressed: ArrayBuffer): Promise<ArrayBuffer> {
  if (typeof document === 'undefined' || typeof Worker === 'undefined') return decodeWith(await brotliDecoder(), new Uint8Array(compressed)).buffer
  const id = ++asks
  return new Promise<ArrayBuffer>((resolve, reject) => {
    waiting.set(id, { resolve, reject })
    decodeWorker().postMessage({ id, buf: compressed }, [compressed])
  })
}
