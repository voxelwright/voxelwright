// A release or bay file read from its stored Brotli copy (#1113). sf/build.mjs writes a quality-11 `<file>.br` beside
// each file under releases/ and bay/ that Brotli makes smaller. The plain address runs the Worker (deploy/worker.mjs),
// which sends that copy with `Content-Encoding: br`: one billed request per file, about 220 for a new visit. The `.br`
// address itself is a static asset (deploy/cloudflare.config.ts leaves it out of runWorkerFirst), free and unlimited,
// but sent as plain bytes. Where the browser can decode Brotli itself (`DecompressionStream('brotli')`: Safari 18.4+,
// Firefox 147+, Node; not Chromium yet), this asks for the `.br` and decodes it here. Anywhere else, or when the `.br`
// is not there (a file Brotli did not shrink, the page server, a release built without copies), it asks the plain
// address as before.

const FORMAT = 'brotli' as CompressionFormat

/** Whether this context decodes Brotli in a stream. */
export const decodesBrotli = (() => {
  try { new DecompressionStream(FORMAT); return true } catch { return false }
})()

/** Files under these folders have stored copies (sf/build.mjs `--br-only releases/,bay/`). */
const STORED = /\/(?:releases|bay)\//

// A host with no copies at all (the page server) answers 404 to every `.br`: after a few in a row, stop asking.
const GIVE_UP = 3
let missedInARow = 0

const TYPES: Record<string, string> = { '.json': 'application/json', '.txt': 'text/plain; charset=utf-8' }
const typeOf = (path: string) => TYPES[path.slice(path.lastIndexOf('.'))] ?? 'application/octet-stream'

/** What `stored` does, for the checks and sf-live: files decoded here, and plain asks. */
export const storedTally = { decoded: 0, plain: 0 }

/**
 * Fetches a release or bay file, from its stored Brotli copy when this context can decode it. Answers as `fetch` would
 * for the plain address: the decoded bytes, the copy's status and caching headers, and no Content-Length (the copy's
 * is the compressed length). A copy that is not there, will not decode, or fails to come falls back to the plain address.
 */
export async function fetchStored(url: string | URL, init?: RequestInit): Promise<Response> {
  const href = String(url)
  const at = new URL(href, typeof location !== 'undefined' ? location.href : undefined)
  if (!decodesBrotli || missedInARow >= GIVE_UP || !STORED.test(at.pathname) || at.pathname.endsWith('.br') || (init?.method && init.method !== 'GET')) {
    storedTally.plain++
    return fetch(url, init)
  }
  const copy = new URL(at)
  copy.pathname = `${at.pathname}.br`
  let answer: Response | null = null
  try {
    answer = await fetch(copy, init)
  } catch (e) {
    // An abort is the caller's: pass it on, never turn it into a second request.
    if (init?.signal?.aborted) throw e
  }
  if (answer?.ok && answer.body) {
    missedInARow = 0
    // Decoded here, whole, so a copy cut short or corrupt (on the wire or in the service worker's cache) falls back to
    // the plain address instead of failing in the caller's read of the body on every visit.
    let body: ArrayBuffer | null = null
    try {
      body = await new Response(answer.body.pipeThrough(new DecompressionStream(FORMAT))).arrayBuffer()
    } catch (e) {
      if (init?.signal?.aborted) throw e
      try { globalThis.navigator?.serviceWorker?.controller?.postMessage({ type: 'EVICT_RELEASE_ASSET', url: copy.href }) } catch {}
    }
    if (body) {
      storedTally.decoded++
      const headers = new Headers(answer.headers)
      headers.delete('content-length')
      headers.delete('content-encoding')
      headers.set('content-type', typeOf(at.pathname))
      return new Response(body, { status: answer.status, statusText: answer.statusText, headers })
    }
  }
  if (answer?.status === 404) missedInARow++
  storedTally.plain++
  return fetch(url, init)
}
