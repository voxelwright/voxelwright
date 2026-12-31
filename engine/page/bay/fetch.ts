import { streamBusy } from '../offline.ts'
import { readPackedBytes } from '../pack.ts'
import { fetchStored, readStored, saveStored, saveStoredBlob, takeVerifiedStoredBody, WIRE_HEADER } from '../stored.ts'
import { tileStore } from '../tile-store.ts'
import { releaseBuffer } from '../wasm.ts'
import { digest, pause, type StreamContext } from './context.ts'
import type { DigestBuffer } from './cook.ts'
import type { ManifestSource, Source } from './manifest.ts'
import type { Requests } from './requests.ts'
import type { TileStorage } from './storage.ts'
import type { Tally } from './telemetry.ts'

export function createTileFetch(
  env: StreamContext,
  requests: Requests,
  { where }: ManifestSource,
  storage: TileStorage,
  tally: Tally,
  digestBuffer?: DigestBuffer,
) {
  const { readCooked, getLocalValidator, setLocalValidator, deleteLocalValidator } = storage
  const MAX_VERIFIED_KEYS = 4096
  const verifiedTiles = new Set<string>()
  // The service worker keeps what came over the wire: the stored `.br` copy when stored.ts read one (its `X-VW-Wire`), else
  // the plain address (#1113).
  const wireOf = (answer: Response | null, url: string) => answer?.headers?.get(WIRE_HEADER) ?? url
  function markVerified(url: string, bytes: number, sha256: string, wire = url) {
    if (verifiedTiles.size >= MAX_VERIFIED_KEYS) verifiedTiles.clear()
    verifiedTiles.add(`${url}\0${bytes}\0${sha256}`)
    try { globalThis.navigator?.serviceWorker?.controller?.postMessage({ type: 'MARK_VERIFIED', url: wire, bytes, sha256 }) } catch {}
  }
  function evictCorruptAsset(wire: string) {
    try { globalThis.navigator?.serviceWorker?.controller?.postMessage({ type: 'EVICT_RELEASE_ASSET', url: wire }) } catch {}
  }

  /**
   * An object the pinned release lists, by its path in the manifest, checked as a tile is (its length and SHA-256) and so
   * kept on disk by whoever reads an address's release (`hold`): null for anything the release does not list.
   */
  async function listed(path: string): Promise<ArrayBuffer | null> {
    const found = (await where()).record(path)
    return found ? fetchTile(found) : null
  }
  /**
   * Fetches a locally served unhashed tile with HTTP conditional revalidation (`If-None-Match`/`If-Modified-Since` ->
   * `304 Not Modified`) and content-hash (`sha256(raw)`) OPFS cooked lookup (#1655). Automatically invalidates when
   * tile bytes on disk or `cookFormat` (`core.wasm`, `bridges.bin`, wire policy) change.
   */
  async function fetchLocalTile(
    found: NonNullable<ReturnType<Source['find']>>,
    format: string,
    tile: string,
  ): Promise<{ cooked: ArrayBuffer | null; raw: ArrayBuffer | null; sha256?: string }> {
    const saved = getLocalValidator(found.url)
    if (saved && (saved.etag || saved.lastModified)) {
      // Revalidate against the exact resource URL that issued the validator (e.g. `.br` wire copy vs plain `.bay`, #1655).
      const checkUrl = saved.wireUrl || found.url
      const isPlain = checkUrl === found.url
      const headers: { [key: string]: string } = {}
      if (saved.etag) headers['If-None-Match'] = saved.etag
      if (saved.lastModified) headers['If-Modified-Since'] = saved.lastModified
      const ac = typeof AbortController === 'function' ? new AbortController() : null
      let onAbort: (() => void) | null = null
      const timer = ac && requests.fetchTimeout > 0 && Number.isFinite(requests.fetchTimeout)
        ? setTimeout(() => ac.abort(new Error('tile fetch timeout')), requests.fetchTimeout)
        : null
      let busy = false
      try {
        const priority = (found.level ?? 2) < 2 ? 'high' : 'auto'
        if (priority === 'high') { streamBusy.high++; busy = true }
        tally.fetched++
        const req = fetch(checkUrl, { headers, cache: 'no-cache', signal: ac?.signal, priority } as RequestInit)
        const answer = await (ac
          ? Promise.race([req, new Promise<never>((_, rej) => { onAbort = () => rej(new Error('tile fetch timeout')); ac.signal.addEventListener('abort', onAbort, { once: true }) })])
          : req)
        if (answer.status === 304) {
          tally.localRevalidated++
          const hit = await readCooked(saved.sha256, format, tile)
          if (hit) { tally.cookedHits++; return { cooked: hit, raw: null, sha256: saved.sha256 } }
          const wire = await readStored(saved.sha256)
          if (wire) { tally.wireHits++; return { cooked: null, raw: wire, sha256: saved.sha256 } }
          deleteLocalValidator(found.url)
        } else if (answer.status === 404 || answer.status === 204) {
          // Never turn a conditional 404 into cached water directly (a host may serve `.br`-only or switch plain/`.br`):
          // drop the stale validator and let `fetchTile` (`fetchStored`) check `.br` and plain cleanly.
          deleteLocalValidator(found.url)
        } else if (answer.ok) {
          if (isPlain) {
            const read = answer.arrayBuffer()
            const body = await (ac
              ? Promise.race([read, new Promise<never>((_, rej) => { if (ac.signal.aborted) rej(new Error('tile fetch timeout')); else ac.signal.addEventListener('abort', () => rej(new Error('tile fetch timeout')), { once: true }) })])
              : read)
            if (!body.byteLength) { deleteLocalValidator(found.url); return { cooked: null, raw: null } }
            tally.bytes += body.byteLength
            return resolveLocalTileBody(found.url, body, answer.headers.get('etag'), answer.headers.get('last-modified'), found.url, format, tile)
          }
          // A stored `.br` copy changed on disk: drop the stale validator and let `fetchTile` (`fetchStored`) decode it.
          deleteLocalValidator(found.url)
          void answer.body?.cancel?.().catch(() => {})
        }
      } catch {
        // Fall back to standard retried fetchTile below.
      } finally {
        if (busy) streamBusy.high--
        if (timer !== null) clearTimeout(timer)
        if (ac && onAbort) ac.signal.removeEventListener('abort', onAbort)
      }
    }
    const meta: { etag?: string | null; lastModified?: string | null; wireUrl?: string | null } = {}
    const body = await fetchTile(found, meta)
    if (!body) return { cooked: null, raw: null }
    return resolveLocalTileBody(found.url, body, meta.etag ?? null, meta.lastModified ?? null, meta.wireUrl ?? found.url, format, tile)
  }

  async function resolveLocalTileBody(
    url: string,
    body: ArrayBuffer,
    etag: string | null,
    lastModified: string | null,
    wireUrl: string,
    format: string,
    tile: string,
  ): Promise<{ cooked: ArrayBuffer | null; raw: ArrayBuffer | null; sha256?: string }> {
    tally.digests++
    const wantWireBlob = env.DEVICE !== 'phone' && Boolean(etag || lastModified) && tileStore.canQueue(1 + body.byteLength)
    let contentHash: string | null
    let wireBlob: Blob | undefined
    if (digestBuffer) {
      const res = await digestBuffer(body, { makeWireBlob: wantWireBlob })
      body = res.buf
      contentHash = res.sum
      wireBlob = res.wireBlob
    } else {
      contentHash = await digest(body)
    }
    if (!contentHash) return { cooked: null, raw: body }
    if (etag || lastModified) {
      setLocalValidator(url, {
        sha256: contentHash,
        ...(etag ? { etag } : {}),
        ...(lastModified ? { lastModified } : {}),
        ...(wireUrl && wireUrl !== url ? { wireUrl } : {}),
      })
    }
    const hit = await readCooked(contentHash, format, tile)
    if (hit) { releaseBuffer(body); tally.cookedHits++; return { cooked: hit, raw: null, sha256: contentHash } }
    if (env.DEVICE !== 'phone' && (etag || lastModified)) {
      void (wireBlob ? saveStoredBlob(contentHash, wireBlob) : saveStored(contentHash, body))
    }
    return { cooked: null, raw: body, sha256: contentHash }
  }

  async function fetchTile(
    found: NonNullable<ReturnType<Source['find']>>,
    meta?: { etag?: string | null; lastModified?: string | null; wireUrl?: string | null },
  ): Promise<ArrayBuffer | null> {
    const hash = requests.usesStore && tileStore.enabled && found.level !== undefined ? found.sha256 : undefined
    if (hash) {
      const hit = await readStored(hash)
      if (hit && hit.byteLength === found.bytes) { tally.wireHits++; return hit }
      if (hit) releaseBuffer(hit)
    }
    for (let again = 0; ; again++) {
      tally.fetched++
      const ac = typeof AbortController === 'function' ? new AbortController() : null
      let timedOut = false
      let onAbort: (() => void) | null = null
      const timer = ac && requests.fetchTimeout > 0 && Number.isFinite(requests.fetchTimeout)
        ? setTimeout(() => { timedOut = true; ac.abort(new Error('tile fetch timeout')) }, requests.fetchTimeout)
        : null
      let answer: Response | null = null
      let mismatch = ''
      let busy = false
      try {
        const priority = (found.level ?? 2) < 2 ? 'high' : 'auto'
        // Near terrain on the wire: a kept Place's download waits for it (offline.ts).
        if (priority === 'high') { streamBusy.high++; busy = true }
        // A corrupt member retries loose and still passes through the release digest check below.
        let fromPack = false
        let packBody: ArrayBuffer | null = null
        const loose = () => hash ? fetchStored(found.url, { signal: ac?.signal, priority }, hash) : requests.read(found.url, { signal: ac?.signal, priority })
        const req = again === 0 && found.pack && found.member
          ? readPackedBytes(found.pack, found.member, priority).then(bytes => {
            if (ac?.signal.aborted) {
              if (bytes) releaseBuffer(bytes.buffer)
              ac.signal.throwIfAborted()
            }
            if (!bytes || bytes.byteLength !== found.bytes) {
              if (bytes) releaseBuffer(bytes.buffer)
              return loose()
            }
            fromPack = true
            packBody = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
              ? bytes.buffer
              : bytes.slice().buffer
            return null
          })
          : loose()
        answer = await (ac
          ? Promise.race([req, new Promise<never>((_, rej) => { onAbort = () => rej(new Error('tile fetch timeout')); ac.signal.addEventListener('abort', onAbort, { once: true }) })])
          : req)
        // Under the page server a 404 or 204 is a place nobody made: sea. In a release a listed tile is never water.
        if (answer && !found.listed && (answer.status === 404 || answer.status === 204)) return null
        if (packBody || answer?.ok) {
          const verifiedStored = !packBody && answer && found.sha256 ? takeVerifiedStoredBody(answer, found.sha256) : null
          let body = packBody ?? verifiedStored ?? await (() => {
            const read = answer!.arrayBuffer()
            return ac
              ? Promise.race([read, new Promise<never>((_, rej) => { if (ac.signal.aborted) rej(new Error('tile fetch timeout')); else ac.signal.addEventListener('abort', () => rej(new Error('tile fetch timeout')), { once: true }) })])
              : read
          })()
          if (!found.listed && !body.byteLength) { releaseBuffer(body); return null }
          if (meta) {
            meta.etag = answer?.headers?.get('etag') ?? null
            meta.lastModified = answer?.headers?.get('last-modified') ?? null
            meta.wireUrl = wireOf(answer, found.url)
          }
          // What the manifest says it is: a host that sends Brotli without saying so, or a file cut short, is caught here.
          if (found.bytes === undefined) { tally.bytes += body.byteLength; return body }
          if (body.byteLength !== found.bytes) {
            mismatch = `size mismatch (got ${body.byteLength}, expected ${found.bytes})`
            releaseBuffer(body)
            if (!fromPack) evictCorruptAsset(wireOf(answer, found.url))
          } else if (!found.sha256) {
            tally.bytes += body.byteLength
            return body
          } else if (verifiedStored) {
            // `fetchStored` already computed full SHA-256 over these exact bytes and matched `found.sha256` (#2855).
            tally.bytes += body.byteLength
            tally.digests++
            markVerified(found.url, found.bytes, found.sha256, wireOf(answer, found.url))
            requests.passed(found.url, body)
            return body
          } else {
            // Skip redundant SHA-256 on already-verified SW-immutable cache hits or in-session immutable cache hits
            // (exact byteLength was just checked above); network-fetched tiles always run full SHA-256 verification.
            const swActive = !!globalThis.navigator?.serviceWorker?.controller
            const swVerified = swActive && answer?.headers?.get('x-vw-verified') === found.sha256
            const immutableHit = verifiedTiles.has(`${found.url}\0${found.bytes}\0${found.sha256}`)
              && /\bimmutable\b/i.test(answer?.headers?.get('cache-control') ?? '')
            if (swVerified || immutableHit) {
              tally.bytes += body.byteLength
              tally.verifiedHits++
              return body
            }
            tally.digests++
            const wantWireBlob = Boolean(fromPack && hash && tileStore.canQueue(1 + body.byteLength))
            let sum: string | null
            let wireBlob: Blob | undefined
            if (digestBuffer) {
              const res = await digestBuffer(body, { expectedHash: found.sha256, makeWireBlob: wantWireBlob })
              body = res.buf
              sum = res.sum
              wireBlob = res.wireBlob
            } else {
              sum = await digest(body)
            }
            if (ac?.signal.aborted) {
              releaseBuffer(body)
              ac.signal.throwIfAborted()
            }
            if ((sum ?? found.sha256) === found.sha256) {
              tally.bytes += body.byteLength
              if (sum) {
                if (fromPack && hash) void (wireBlob ? saveStoredBlob(hash, wireBlob) : saveStored(hash, body))
                if (!fromPack) markVerified(found.url, found.bytes, found.sha256, wireOf(answer, found.url))
                requests.passed(found.url, body)
              }
              return body
            }
            mismatch = `sha256 mismatch (got ${String(sum).slice(0, 12)}, expected ${found.sha256.slice(0, 12)})`
            releaseBuffer(body)
            if (!fromPack) evictCorruptAsset(wireOf(answer, found.url))
          }
        }
      } catch {
        if (timedOut) tally.timedOut++
      } finally {
        if (busy) streamBusy.high--
        if (timer !== null) clearTimeout(timer)
        if (ac && onAbort) ac.signal.removeEventListener('abort', onAbort)
      }
      if (again >= requests.tries) {
        const errMsg = `${new URL(found.url).pathname}: ${timedOut ? 'timeout' : mismatch || (answer ? answer.status : 'no answer')}`
        tally.failed++
        tally.lastError = errMsg
        throw new Error(errMsg)
      }
      tally.retried++
      await pause(requests.wait * 2 ** again)
    }
  }

  return { listed, fetchTile, fetchLocalTile, clearVerified: () => verifiedTiles.clear() }
}
