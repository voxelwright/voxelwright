// A release or bay file read from its stored Brotli copy (#1113). sf/build.mjs writes a quality-11 `<file>.br` beside
// each file under releases/ and bay/ that Brotli makes smaller. The plain address runs the Worker (deploy/worker.mjs),
// which sends that copy with `Content-Encoding: br`: one billed request per file, about 220 for a new visit. The `.br`
// address itself is a static asset (deploy/cloudflare.config.ts leaves it out of runWorkerFirst), free and unlimited,
// but sent as plain bytes. This asks for the `.br` and decodes it: in a stream where the browser decodes Brotli itself
// (`DecompressionStream('brotli')`: Safari 18.4+, Firefox 147+, Node), else with the wasm decoder (brotli.ts: Chromium),
// fetched the first time it is needed. When the `.br` is not there (a file Brotli did not shrink, the page server, a
// release built without copies), will not decode, or the decoder will not load, it asks the plain address as before.
import { sha256, tileStore } from './tile-store.ts'
import { decodeBrotli, NOT_BROTLI } from './brotli.ts'
import { releaseBuffer } from './wasm.ts'

const FORMAT = 'brotli' as CompressionFormat

/** Whether this context decodes Brotli in a stream. */
export const decodesBrotli = (() => {
  try { new DecompressionStream(FORMAT); return true } catch { return false }
})()

/** How this context decodes: in a stream, with the wasm decoder, or not at all (the plain address every time). */
// The landing on zahynailo.dev reads its copies the same way (#2288, sf/landing.mjs): its workers are the realm's.
let decoder: 'stream' | 'wasm' | 'none' = decodesBrotli ? 'stream' : typeof WebAssembly === 'object' ? 'wasm' : 'none'
/** For the checks: decode with the wasm decoder even where a stream would do. */
export const useWasmDecoder = () => { decoder = 'wasm' }

/** Files under these folders have stored copies (sf/build.mjs `--br-only releases/,bay/`). */
const STORED = /\/(?:releases|bay)\//

// A host with no copies at all (the page server) answers 404 to every `.br` and 200 to the plain address: after a few
// of those in a row, stop asking. A miss whose plain address is missing too is no sign either way, and once a copy has
// come this host has them (a file Brotli did not shrink has none), so then it never stops.
const GIVE_UP = 3
let missedInARow = 0, copiesCame = false

/** The header on a decoded answer naming the address that came over the wire (the service worker keeps that one). */
export const WIRE_HEADER = 'X-VW-Wire'

const TYPES: Record<string, string> = { '.json': 'application/json', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png' }
const typeOf = (path: string) => TYPES[path.slice(path.lastIndexOf('.'))] ?? 'application/octet-stream'

/** What `stored` does, for the checks and sf-live: files decoded here, and plain asks. */
export const storedTally = { decoded: 0, plain: 0 }

/** Already-verified decoded bodies attached to `fetchStored` responses so `fetchTile` skips a second 3 MB `arrayBuffer()` copy and SHA-256 (#2855). */
const verifiedStoredBodies = new WeakMap<Response, { body: ArrayBuffer; sha256: string }>()

/** Claims the pre-verified `ArrayBuffer` attached to a `fetchStored` response when its hash matches `expectedHash`. */
export function takeVerifiedStoredBody(response: Response, expectedHash: string): ArrayBuffer | null {
  const entry = verifiedStoredBodies.get(response)
  if (!entry || entry.sha256 !== expectedHash) return null
  verifiedStoredBodies.delete(response)
  return entry.body
}

/**
 * Fetches a release or bay file, from its stored Brotli copy when this context can decode it. Answers as `fetch` would
 * for the plain address: the decoded bytes, the copy's status and caching headers, and no Content-Length (the copy's
 * is the compressed length). A copy that is not there, will not decode, or fails to come falls back to the plain address.
 * `came` is told of every piece that comes over the wire (page/bay/requests.ts `readSteady`).
 */
export async function fetchStored(url: string | URL, init?: RequestInit, hash?: string, came?: () => void): Promise<Response> {
  if (hash && tileStore.enabled) {
    const hit = await readStored(hash)
    if (hit) {
      const res = new Response(hit)
      verifiedStoredBodies.set(res, { body: hit, sha256: hash })
      return res
    }
    let wire: ArrayBuffer | undefined
    const response = await fetchWire(url, init, bytes => { wire = bytes.byteLength ? bytes : undefined }, undefined, came)
    if (!response.ok) return response
    const body = await response.arrayBuffer()
    if (await sha256(body) !== hash) {
      releaseBuffer(body)
      if (wire) releaseBuffer(wire)
      throw new Error('release object sha256 mismatch')
    }
    void saveStored(hash, body, wire)
    if (wire) releaseBuffer(wire)
    const res = new Response(body, { headers: response.headers })
    verifiedStoredBodies.set(res, { body, sha256: hash })
    return res
  }
  return fetchWire(url, init, undefined, undefined, came)
}

/** A release file by its address, with its content hash where it has one. */
export interface StoredFile { readonly url: string; readonly priority?: RequestPriority; readonly hash?: string }

/** All of a release file's bytes. Null where the host does not have it. */
export async function readStoredFile({ url, priority, hash }: StoredFile): Promise<ArrayBuffer | null> {
  const answer = await fetchStored(url, { priority }, hash)
  return answer.ok ? answer.arrayBuffer() : null
}

// The key authenticates the decoded bytes. A damaged copy always falls through to a fresh request.
export async function readStored(hash: string): Promise<ArrayBuffer | null> {
  const data = await tileStore.read(hash, 'wire')
  if (!data) return null
  let decoded: ArrayBuffer | null = null
  try {
    const plain = new Uint8Array(data)[0] === 0
    if (plain) {
      decoded = data.slice(1)
    } else if (decoder === 'stream') {
      decoded = await new Response(new Blob([new Uint8Array(data, 1)]).stream().pipeThrough(new DecompressionStream(FORMAT))).arrayBuffer()
    } else {
      const sliced = data.slice(1)
      try { decoded = await decodeBrotli(sliced) } finally { releaseBuffer(sliced) }
    }
    if (await sha256(decoded) === hash) {
      const ok = decoded
      decoded = null
      return ok
    }
    return null
  } catch { return null }
  finally {
    if (decoded) releaseBuffer(decoded)
    releaseBuffer(data)
  }
}

const wireCopy = (body: ArrayBuffer, wire?: ArrayBuffer) => new Blob([new Uint8Array([wire ? 1 : 0]), wire ?? body])
export function saveStored(hash: string, body: ArrayBuffer, wire?: ArrayBuffer) {
  const bytes = 1 + (wire ?? body).byteLength
  if (!tileStore.canQueue(bytes)) return Promise.resolve(false)
  return tileStore.put(hash, 'wire', wireCopy(body, wire))
}
export function saveStoredBlob(hash: string, data: Blob) {
  if (!tileStore.canQueue(data.size)) return Promise.resolve(false)
  return tileStore.put(hash, 'wire', data)
}

/**
 * Fetches one release object for keeping (#1623, offline.ts): its stored Brotli copy where there is one, checked
 * against `hash` after decoding, and returned as the wire copy the store keeps (never the decoded bytes when a
 * compressed copy came). Throws on a failed answer or a digest that does not match; an abort is passed on.
 */
export async function fetchWireCopy(url: string | URL, hash: string, init?: RequestInit, staged?: Cache): Promise<{ data: Blob; wire: number }> {
  let wire: ArrayBuffer | undefined
  const response = await fetchWire(url, init, bytes => { wire = bytes.byteLength ? bytes : undefined }, staged)
  if (!response.ok) throw new Error(`${response.status}`)
  const body = await response.arrayBuffer()
  if (await sha256(body) !== hash) throw new Error('release object sha256 mismatch')
  return { data: wireCopy(body, wire), wire: (wire ?? body).byteLength }
}

/** The same answer, telling `came` of its headers and of each piece of its body. */
function telling(answer: Response, came: () => void): Response {
  came()
  if (!answer.body) return answer
  const told = new TransformStream<Uint8Array, Uint8Array>({ transform(piece, out) { came(); out.enqueue(piece) } })
  return new Response(answer.body.pipeThrough(told), { status: answer.status, statusText: answer.statusText, headers: answer.headers })
}

async function fetchWire(url: string | URL, init?: RequestInit, capture?: (bytes: ArrayBuffer) => void, staged?: Cache, came?: () => void): Promise<Response> {
  const read = async (at: URL) => {
    if (staged) {
      const hit = await staged.match(at.href).catch(() => undefined)
      if (hit) {
        await staged.delete(at.href).catch(() => {})
        return hit
      }
    }
    const answer = await fetch(at, init)
    return came && answer.ok ? telling(answer, came) : answer
  }
  const href = String(url)
  const at = new URL(href, typeof location !== 'undefined' ? location.href : undefined)
  if (decoder === 'none' || missedInARow >= GIVE_UP || !STORED.test(at.pathname) || at.pathname.endsWith('.br') || (init?.method && init.method !== 'GET')) {
    storedTally.plain++
    return read(at)
  }
  const copy = new URL(at)
  copy.pathname = `${at.pathname}.br`
  let answer: Response | null = null
  try {
    answer = await read(copy)
  } catch (e) {
    // An abort is the caller's: pass it on, never turn it into a second request.
    if (init?.signal?.aborted) throw e
  }
  if (answer?.ok && answer.body) {
    missedInARow = 0
    copiesCame = true
    // Decoded here, whole, so a copy cut short or corrupt (on the wire or in the service worker's cache) falls back to
    // the plain address instead of failing in the caller's read of the body on every visit.
    let body: ArrayBuffer | null = null, brokenDecoder = false
    try {
      if (capture) {
        const bytes = await answer.arrayBuffer()
        capture(bytes)
        body = decoder === 'stream'
          ? await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream(FORMAT))).arrayBuffer()
          : await decodeBrotli(bytes.slice(0))
      } else body = decoder === 'stream'
        ? await new Response(answer.body.pipeThrough(new DecompressionStream(FORMAT))).arrayBuffer()
        : await answer.arrayBuffer().then((compressed) => {
          if (init?.signal?.aborted) throw init.signal.reason ?? new DOMException('aborted', 'AbortError')
          return decodeBrotli(compressed).catch((e: Error) => {
            // A decoder that will not load (brotli.wasm missing, no worker) is given up on; a bad copy is evicted below.
            if (e.message !== NOT_BROTLI) { decoder = 'none'; brokenDecoder = true }
            throw e
          })
        })
    } catch (e) {
      if (init?.signal?.aborted) throw e
      // Only a copy that is itself bad leaves the service worker's cache: not one a decoder that failed to load never read.
      if (!brokenDecoder) try { globalThis.navigator?.serviceWorker?.controller?.postMessage({ type: 'EVICT_RELEASE_ASSET', url: copy.href }) } catch {}
    }
    if (body) {
      storedTally.decoded++
      const headers = new Headers(answer.headers)
      headers.delete('content-length')
      headers.delete('content-encoding')
      headers.set('content-type', typeOf(at.pathname))
      headers.set(WIRE_HEADER, copy.href)
      // `body` is not detached here: WebKit's Response keeps the buffer instead of copying it, so detaching it emptied
      // every decoded file on iPhones and the loader never got past "Drawing the view" (2026-12-11). It goes with the
      // Response once read.
      return new Response(body, { status: answer.status, statusText: answer.statusText, headers })
    }
  }
  storedTally.plain++
  capture?.(new ArrayBuffer(0))
  const plain = await read(at)
  if (answer?.status === 404 && plain.ok && !copiesCame) missedInARow++
  return plain
}
