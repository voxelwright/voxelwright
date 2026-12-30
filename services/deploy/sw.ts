// Voxelwright PWA Service Worker (voxels.world):
// - Precaches the engine shell (HTML, core.wasm, fonts, loader images, icons) keyed by assembly build hash.
// - Caches release metadata until /current.json advances. The engine owns tile and pack storage across pins.
// - Serves /bay/* stale-while-revalidate and /weather network-first with cached offline fallback.
// - Skips large egg media (.mp4/.m4a), range requests, non-GET requests and cross-origin requests.
//
// deploy/assemble.ts replaces the placeholders below with the assembled build's hash and shell list.

interface ExtendableEvent extends Event { waitUntil(work: Promise<unknown>): void }
interface FetchEvent extends ExtendableEvent { request: Request; preloadResponse?: Promise<Response | undefined>; respondWith(response: Response | Promise<Response>): void }
/** What the page posts. Each field is checked before it is used. */
interface PageMessage { readonly type?: unknown; readonly url?: unknown; readonly sha256?: unknown }
interface MessageFromPage extends ExtendableEvent { data: PageMessage | null | undefined }
interface PlaceFetch { id: string; matchAll(): Promise<{ request: Request; responseReady: Promise<Response | undefined> }[]> }
interface PlaceFetchEvent extends ExtendableEvent { registration: PlaceFetch }
/** The part of a service worker's global that this file uses. Exported so that this file has a scope of its own for `self`. */
export interface WorkerSelf {
  location: { origin: string }
  navigator?: { storage?: Pick<StorageManager, 'estimate'> }
  registration?: { navigationPreload?: { enable(): Promise<void> } }
  clients: { claim(): Promise<void> }
  skipWaiting(): Promise<void>
  addEventListener(type: 'install' | 'activate', listener: (event: ExtendableEvent) => void): void
  addEventListener(type: 'message', listener: (event: MessageFromPage) => void): void
  addEventListener(type: 'fetch', listener: (event: FetchEvent) => void): void
  addEventListener(type: 'backgroundfetchsuccess' | 'backgroundfetchfail', listener: (event: PlaceFetchEvent) => void): void
}
// tsconfig.browser.json gives `self` a window's type, and the WebWorker library cannot be loaded beside the DOM one:
// here `self` is the service worker's global.
declare const self: WorkerSelf

const SHELL_VERSION = /*SHELL_VERSION*/'dev'
const PRECACHE = /*PRECACHE*/['/', '/manifest.webmanifest', '/icons/favicon.png']

const SHELL_CACHE = `vw-shell-${SHELL_VERSION}`
const BAY_CACHE = 'vw-bay-v1'
const WEATHER_CACHE = 'vw-weather-v1'
const RELEASE_PREFIX = 'vw-release-'

// Cache Storage holds decoded (uncompressed) responses, so cap cached release metadata tightly to stay well inside
// mobile and desktop storage quotas (~180 MiB or 35% of available quota, and at most 600 entries).
const MAX_TILE_BYTES = 180 * 1024 * 1024
const MAX_TILE_ENTRIES = 600
const RELEASE_FETCH_TIMEOUT_MS = 12_000

async function fetchWithTimeout(request: Request, timeoutMs = RELEASE_FETCH_TIMEOUT_MS) {
  if (typeof AbortController !== 'function' || typeof setTimeout !== 'function' || !(timeoutMs > 0)) {
    return fetch(request)
  }
  const ac = new AbortController()
  let onAbort: (() => void) | null = null
  const timer = setTimeout(() => ac.abort(new Error('sw fetch timeout')), timeoutMs)
  try {
    const req = fetch(request, { signal: ac.signal })
    return await Promise.race([
      req,
      new Promise<never>((_, rej) => {
        onAbort = () => rej(new Error('sw fetch timeout'))
        ac.signal.addEventListener('abort', onAbort, { once: true })
      }),
    ])
  } finally {
    clearTimeout(timer)
    if (onAbort) ac.signal.removeEventListener('abort', onAbort)
  }
}

// In-memory LRU accounting for the active SW lifecycle; falls back cleanly to Cache.keys() insertion order after restarts.
const tileSizes = new Map<string, number>()
const tileTouched = new Map<string, number>()
const VERIFIED_INDEX_PATH = '/__vw_verified__'
const verifiedByCache = new Map<string, Promise<Map<string, string>>>()
const persistChain = new Map<string, Promise<void>>()

async function getVerifiedMap(cache: Cache, cacheName: string) {
  let p = verifiedByCache.get(cacheName)
  if (!p) {
    p = (async () => {
      const map = new Map<string, string>()
      try {
        const res = await cache.match(VERIFIED_INDEX_PATH)
        if (res?.ok) {
          const obj = await res.json()
          if (obj && typeof obj === 'object') {
            for (const [k, v] of Object.entries(obj)) if (typeof v === 'string') map.set(k, v)
          }
        }
      } catch { /* ignore unreadable index */ }
      return map
    })()
    verifiedByCache.set(cacheName, p)
  }
  return p
}

function persistVerifiedMap(cache: Cache, cacheName: string, map: Map<string, string>) {
  const prev = persistChain.get(cacheName) ?? Promise.resolve()
  const next = prev.then(async () => {
    try {
      const body = JSON.stringify(Object.fromEntries(map))
      await cache.put(VERIFIED_INDEX_PATH, new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }))
    } catch { /* quota errors must never break tile delivery */ }
  })
  persistChain.set(cacheName, next)
  return next
}

const OFFLINE_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="theme-color" content="#10141a"><title>Offline · Voxelwright</title><style>html,body{margin:0;min-height:100%;background:#10141a;color:#e8ebf2;font:400 1rem/1.5 system-ui,-apple-system,sans-serif;display:grid;place-items:center;padding:16px;box-sizing:border-box}main{max-width:28rem;padding:24px;background:#1a2029;border-inline-start:8px solid #fff600;box-shadow:4px 5px 0 rgb(0 0 0/.45)}h1{margin:0 0 10px;font-size:1.35rem}p{margin:0;color:#b4bccb}button{margin-top:18px;padding:10px 16px;border:0;background:#fff600;color:#0a0f3d;font:650 0.95rem system-ui,sans-serif;cursor:pointer}</style></head><body><main><h1>You’re offline</h1><p>Voxelwright needs one online visit to cache San Francisco on this device. Reconnect and try again.</p><button type="button" onclick="location.reload()">Try again</button></main></body></html>`

// A file or its stored Brotli copy (`.br`, which engine/page/stored.ts asks for where the browser decodes it, #1113).
// These large payloads have their own cross-release OPFS budget. Bypass both storage and
// the verified-URL index, including requests for their stored Brotli copies.
const isStreamPayload = (pathname: string) => /\.(?:bay|pack|far)(?:\.br)?$/.test(pathname)
const isPinnedReleaseMeta = (pathname: string) => /\/(?:manifest|far)\.json(?:\.br)?$|\/names\/|\/packs\/landing\.pack(?:\.br)?$|\/__vw_verified__$/.test(pathname)

function releasePinFromPath(pathname: string) {
  const m = /^\/releases\/([0-9a-zA-Z_-]+)\//.exec(pathname)
  return m ? m[1].slice(0, 12) : null
}

async function pruneOldReleases(activePin: string) {
  const keep = `${RELEASE_PREFIX}${activePin.slice(0, 12)}`
  const names = await caches.keys()
  await Promise.all(names.filter((n) => n.startsWith(RELEASE_PREFIX) && n !== keep).map((n) => {
    verifiedByCache.delete(n)
    persistChain.delete(n)
    return caches.delete(n)
  }))
}

async function responseSize(res: Response) {
  const header = Number(res.headers.get('content-length'))
  if (Number.isFinite(header) && header > 0) return header
  try { return (await res.clone().arrayBuffer()).byteLength } catch { return 128 * 1024 }
}

async function tileByteBudget() {
  try {
    if (self.navigator?.storage?.estimate) {
      const est = await self.navigator.storage.estimate()
      if (typeof est.quota === 'number' && est.quota > 0) {
        return Math.min(MAX_TILE_BYTES, Math.floor(est.quota * 0.35))
      }
    }
  } catch { /* ignore */ }
  return MAX_TILE_BYTES
}

async function enforceTileBudget(cacheName: string) {
  const cache = await caches.open(cacheName)
  const keys = await cache.keys()
  if (keys.length === 0) return
  const budget = await tileByteBudget()

  let totalBytes = 0
  const evictable: { req: Request; url: string; size: number; touched: number }[] = []
  for (let i = 0; i < keys.length; i++) {
    const req = keys[i]
    const url = req.url
    const size = tileSizes.get(url) ?? 128 * 1024
    totalBytes += size
    const pathname = new URL(url).pathname
    if (!isPinnedReleaseMeta(pathname)) {
      evictable.push({ req, url, size, touched: tileTouched.get(url) ?? i })
    }
  }

  if (keys.length <= MAX_TILE_ENTRIES && totalBytes <= budget) return

  // Oldest touched first; drop until safely under both entry and byte caps (with 15% headroom to avoid thrashing).
  evictable.sort((a, b) => a.touched - b.touched)
  const targetBytes = Math.floor(budget * 0.85)
  const targetEntries = Math.floor(MAX_TILE_ENTRIES * 0.9)
  let count = keys.length

  for (const item of evictable) {
    if (count <= targetEntries && totalBytes <= targetBytes) break
    await cache.delete(item.req)
    tileSizes.delete(item.url)
    tileTouched.delete(item.url)
    totalBytes -= item.size
    count--
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE)
    // Precache individually so one missing optional file never aborts installation.
    await Promise.all(PRECACHE.map(async (url) => {
      try {
        const res = await fetch(url, { cache: 'reload' })
        if (res.ok) await cache.put(url, res)
      } catch { /* retry lazily on first fetch */ }
    }))
    await self.skipWaiting()
  })())
})

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    if (self.registration?.navigationPreload) {
      await self.registration.navigationPreload.enable().catch(() => {})
    }
    const names = await caches.keys()
    await Promise.all(
      names
        .filter((name) => name.startsWith('vw-shell-') && name !== SHELL_CACHE)
        .map((name) => caches.delete(name)),
    )
    await self.clients.claim()
  })())
})

self.addEventListener('message', (event) => {
  const msg = event.data
  if (!msg || typeof msg !== 'object') return
  if (msg.type === 'SKIP_WAITING') void self.skipWaiting()
  if (msg.type === 'CLEAR_TILE_CACHE') {
    event.waitUntil((async () => {
      const names = await caches.keys()
      await Promise.all(names.filter((n) => n.startsWith(RELEASE_PREFIX)).map((n) => caches.delete(n)))
      tileSizes.clear()
      tileTouched.clear()
      verifiedByCache.clear()
      persistChain.clear()
    })())
  }
  if (msg.type === 'MARK_VERIFIED' && typeof msg.url === 'string' && typeof msg.sha256 === 'string' && /^[0-9a-f]{64}$/.test(msg.sha256)) {
    event.waitUntil((async () => {
      try {
        // Checked above: the compiler does not carry that check into this function.
        const u = new URL(msg.url as string)
        if (u.origin !== self.location.origin) return
        if (isStreamPayload(u.pathname)) return
        const pin = releasePinFromPath(u.pathname)
        if (!pin) return
        const cacheName = `${RELEASE_PREFIX}${pin}`
        const cache = await caches.open(cacheName)
        const map = await getVerifiedMap(cache, cacheName)
        if (map.get(u.href) === msg.sha256) return
        map.set(u.href, msg.sha256 as string) // checked above, too
        await persistVerifiedMap(cache, cacheName, map)
      } catch { /* ignore invalid url */ }
    })())
  }
  if (msg.type === 'EVICT_RELEASE_ASSET' && typeof msg.url === 'string') {
    event.waitUntil((async () => {
      try {
        const u = new URL(msg.url as string) // checked above
        if (u.origin !== self.location.origin) return
        const pin = releasePinFromPath(u.pathname)
        if (!pin) return
        const cacheName = `${RELEASE_PREFIX}${pin}`
        const cache = await caches.open(cacheName)
        await cache.delete(u.href)
        tileSizes.delete(u.href)
        tileTouched.delete(u.href)
        const map = await getVerifiedMap(cache, cacheName)
        if (map.delete(u.href)) await persistVerifiedMap(cache, cacheName, map)
      } catch { /* ignore invalid url */ }
    })())
  }
})

async function handleNavigate(request: Request, event: FetchEvent) {
  const cache = await caches.open(SHELL_CACHE)
  try {
    const preloaded = event?.preloadResponse ? await event.preloadResponse : null
    const res = preloaded ?? await fetch(request)
    if (res.ok && new URL(request.url).pathname === '/') {
      void cache.put('/', res.clone())
    }
    return res
  } catch {
    return (await cache.match('/')) ?? (await cache.match('/index.html')) ?? new Response(OFFLINE_HTML, {
      status: 503,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    })
  }
}

async function handleCurrentJson(request: Request, event: FetchEvent) {
  const cache = await caches.open(SHELL_CACHE)
  try {
    const res = await fetch(request)
    if (res.ok) {
      const copy = res.clone()
      event.waitUntil((async () => {
        await cache.put('/current.json', copy.clone())
        try {
          const pointer = await copy.json()
          if (typeof pointer?.release === 'string' && pointer.release.length >= 12) {
            await pruneOldReleases(pointer.release)
          }
        } catch { /* ignore malformed pointer */ }
      })())
    }
    return res
  } catch {
    const cached = await cache.match('/current.json')
    if (cached) return cached
    throw new Error('offline and no cached current.json')
  }
}

async function handleReleaseAsset(request: Request, pathname: string, event: FetchEvent) {
  const pin = releasePinFromPath(pathname)
  const cacheName = `${RELEASE_PREFIX}${pin ?? 'default'}`
  const cache = await caches.open(cacheName)
  const hit = await cache.match(request)
  if (hit) {
    tileTouched.set(request.url, Date.now())
    const verified = await getVerifiedMap(cache, cacheName)
    const sha = verified.get(request.url)
    if (sha) {
      const headers = new Headers(hit.headers)
      headers.set('X-VW-Cache', 'hit')
      headers.set('X-VW-Verified', sha)
      return new Response(hit.body, { status: hit.status, statusText: hit.statusText, headers })
    }
    return hit
  }
  const res = await fetchWithTimeout(request, RELEASE_FETCH_TIMEOUT_MS)
  if (res.ok) {
    const copy = res.clone()
    event.waitUntil((async () => {
      try {
        const header = Number(copy.headers.get('content-length'))
        let size = Number.isFinite(header) && header > 0 ? header : 0
        if (size > 0) {
          await cache.put(request, copy)
        } else {
          // Buffer once instead of double-cloning the response stream (avoids WebKit stream backpressure stalls).
          const buf = await copy.arrayBuffer()
          size = buf.byteLength
          await cache.put(request, new Response(buf, { status: copy.status, statusText: copy.statusText, headers: copy.headers }))
        }
        tileSizes.set(request.url, size)
        tileTouched.set(request.url, Date.now())
        await enforceTileBudget(cacheName)
      } catch { /* quota or aborted cache write must never stall tile delivery */ }
    })())
  }
  return res
}

async function handleStaleWhileRevalidate(request: Request, cacheName: string, event: FetchEvent) {
  const cache = await caches.open(cacheName)
  const hit = await cache.match(request)
  const refresh = fetch(request).then((res) => {
    if (res.ok) void cache.put(request, res.clone())
    return res
  })
  if (hit) {
    event.waitUntil(refresh.catch(() => {}))
    return hit
  }
  return refresh
}

async function handleWeather(request: Request, event: FetchEvent) {
  const cache = await caches.open(WEATHER_CACHE)
  try {
    const res = await fetch(request)
    if (res.ok) {
      event.waitUntil(cache.put('/weather', res.clone()))
      return res
    }
    return (await cache.match('/weather')) ?? res
  } catch {
    return (await cache.match('/weather')) ?? new Response(JSON.stringify({ error: 'offline' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    })
  }
}

// Transient 5xx / network errors on cold Cloudflare Workers Static Assets bursts (dozens of parallel
// ES module chunks right after a deploy) would poison the page's module map if returned directly.
const ASSET_RETRY_DELAYS_MS = [200, 600]

async function fetchAssetWithRetry(request: Request) {
  let lastRes: Response | null = null
  let lastErr: unknown = null
  for (let attempt = 0; attempt <= ASSET_RETRY_DELAYS_MS.length; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, ASSET_RETRY_DELAYS_MS[attempt - 1]))
    }
    try {
      const res = await fetch(request)
      if (res.status < 500) return res
      lastRes = res
    } catch (err) {
      lastErr = err
    }
  }
  if (lastRes) return lastRes
  throw lastErr
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  if (request.headers.has('range')) return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return

  const { pathname } = url
  // Studio has its own deploy and offline behavior. Never replace a Studio visit with the cached game.
  if (pathname === '/studio' || pathname.startsWith('/studio/')) return
  // Never intercept or cache the service worker itself, nor large media clips.
  if (pathname === '/sw.js' || /\.(?:mp4|m4a)$/i.test(pathname)) return

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigate(request, event))
    return
  }
  if (pathname === '/current.json') {
    event.respondWith(handleCurrentJson(request, event))
    return
  }
  if (pathname.startsWith('/releases/')) {
    if (isStreamPayload(pathname)) return
    event.respondWith(handleReleaseAsset(request, pathname, event))
    return
  }
  if (pathname.startsWith('/bay/')) {
    event.respondWith(handleStaleWhileRevalidate(request, BAY_CACHE, event))
    return
  }
  if (pathname === '/weather') {
    event.respondWith(handleWeather(request, event))
    return
  }
  // The loader's postcards (and earlier builds' pictures), named by their content, bundled JS/WASM chunks and hashed kit stylesheet: cache-first.
  if (/^\/(?:loading|loader)-[^/]+\.webp$/.test(pathname) || pathname.startsWith('/assets/') || /^\/kit\/voxelmorphism-[0-9a-f]+\.css$/.test(pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(SHELL_CACHE)
      const hit = await cache.match(request)
      if (hit) return hit
      const res = await fetchAssetWithRetry(request)
      if (res.ok) event.waitUntil(cache.put(request, res.clone()))
      return res
    })())
    return
  }
  // Engine modules, WASM, Voxelmorphism kit, fonts, shelf items, icons, manifest.
  if (
    pathname.startsWith('/page/') ||
    pathname.startsWith('/kit/') ||
    pathname.startsWith('/blocks/') ||
    pathname.startsWith('/shelf/') ||
    pathname.startsWith('/icons/') ||
    pathname === '/logo.png' ||
    pathname === '/manifest.webmanifest' ||
    pathname === '/CREDITS.txt' ||
    pathname.startsWith('/eggs/')
  ) {
    event.respondWith(handleStaleWhileRevalidate(request, SHELL_CACHE, event))
  }
})

// A Background Fetch record can only be read during its completion event. Stage the wire copies in
// bounded batches for the page's existing Brotli, SHA-256 and OPFS path, including partial failures.
async function stagePlace(registration: PlaceFetch) {
  // The page creates this cache before registering. A late event after Cancel must not recreate it.
  if (!(await caches.has(registration.id))) return
  const cache = await caches.open(registration.id)
  const records = await registration.matchAll()
  for (let i = 0; i < records.length; i += 6) {
    await Promise.allSettled(records.slice(i, i + 6).map(async (record) => {
      const response = await record.responseReady
      if (response?.ok) await cache.put(record.request, response)
    }))
  }
  await cache.put('/.vw-place-result', new Response('ready'))
}
// An abort has no handoff. The live registration reports cancellation and a later resume starts fresh.
for (const type of ['backgroundfetchsuccess', 'backgroundfetchfail'] as const) {
  self.addEventListener(type, event => {
    if (!/^vw-place-v1-[^:]+:[a-f0-9]{64}-(phone|desktop)$/.test(event.registration.id)) return
    event.waitUntil(stagePlace(event.registration))
  })
}
