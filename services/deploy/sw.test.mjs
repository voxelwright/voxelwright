import assert from 'node:assert/strict'
import test from 'node:test'
import { loadSw } from './sw-fixture.mjs'

test('game service worker leaves Studio navigation and Audio requests to the network', async () => {
  const sw = loadSw({ fetchImpl: () => { throw new Error('Studio must bypass this worker') } })
  for (const path of ['/studio?from=game', '/studio/podium/', '/studio/audio/api/status']) {
    assert.equal((await sw.dispatchFetch(`https://voxels.world${path}`, {}, { mode: 'navigate' })).handled, false)
  }
})

test('install precaches shell files and activate prunes older shell caches without touching releases', async () => {
  const fetched = []
  const sw = loadSw({
    version: '111111222222',
    precache: ['/', '/manifest.webmanifest', '/page/core.wasm'],
    fetchImpl: async (req) => {
      const u = typeof req === 'string' ? req : req.url
      fetched.push(u)
      return new Response(`body:${u}`, { status: 200 })
    },
  })
  await sw.caches.open('vw-shell-old000000000')
  await sw.caches.open('vw-release-keepme123456')

  await sw.dispatchLifecycle('install')
  await sw.dispatchLifecycle('activate')

  assert.equal(sw.state().skipped, true)
  assert.equal(sw.state().claimed, true)
  assert.deepEqual(fetched, ['/', '/manifest.webmanifest', '/page/core.wasm'])
  assert.equal(sw.stores.has('vw-shell-111111222222'), true)
  assert.equal(sw.stores.has('vw-shell-old000000000'), false, 'old shell cache pruned')
  assert.equal(sw.stores.has('vw-release-keepme123456'), true, 'release tile cache survives shell updates')
})

test('navigate uses network-first and falls back to cached shell offline', async () => {
  let online = true
  const sw = loadSw({
    fetchImpl: async (req) => {
      if (!online) throw new Error('offline')
      return new Response(`<html>fresh:${new URL(req.url).search}</html>`, { status: 200, headers: { 'Content-Type': 'text/html' } })
    },
  })
  const first = await sw.dispatchFetch('https://voxels.world/', {}, { mode: 'navigate' })
  assert.equal(first.handled, true)
  assert.equal(await first.response.text(), '<html>fresh:</html>')

  online = false
  const offlineNav = await sw.dispatchFetch('https://voxels.world/?hour=21.5', {}, { mode: 'navigate' })
  assert.equal(offlineNav.handled, true)
  assert.equal(offlineNav.response.status, 200)
  assert.equal(await offlineNav.response.text(), '<html>fresh:</html>')
})

test('/current.json updates cache and prunes older release caches while keeping the active pin', async () => {
  let online = true
  const pinA = 'aaaaaaaaaaaa999999999999'
  const pinB = 'bbbbbbbbbbbb888888888888'
  let active = pinA
  const sw = loadSw({
    fetchImpl: async () => {
      if (!online) throw new Error('offline')
      return Response.json({ version: 1, release: active, manifest: `releases/${active}/manifest.json` })
    },
  })
  await sw.caches.open(`vw-release-${pinA.slice(0, 12)}`)
  await sw.caches.open(`vw-release-${pinB.slice(0, 12)}`)

  active = pinB
  const res = await sw.dispatchFetch('https://voxels.world/current.json')
  assert.equal((await res.response.json()).release, pinB)
  assert.equal(sw.stores.has(`vw-release-${pinA.slice(0, 12)}`), false, 'superseded release cache pruned')
  assert.equal(sw.stores.has(`vw-release-${pinB.slice(0, 12)}`), true, 'active release cache kept')

  online = false
  const cached = await sw.dispatchFetch('https://voxels.world/current.json')
  assert.equal((await cached.response.json()).release, pinB)
})

test('/releases/* serves cache-first and enforces bounded LRU byte budget while keeping manifest.json', async () => {
  let hits = 0
  // Small quota (1 MiB -> 35% budget ~358 KiB) so LRU eviction triggers with just a few 100 KiB tiles.
  const sw = loadSw({
    quota: 1024 * 1024,
    fetchImpl: async (req) => {
      hits++
      const pathname = new URL(req.url).pathname
      const size = pathname.endsWith('manifest.json') ? 1024 : 120 * 1024
      return new Response(new Uint8Array(size), { status: 200, headers: { 'Content-Length': String(size) } })
    },
  })
  const base = 'https://voxels.world/releases/abcdef0123456789/'
  await sw.dispatchFetch(`${base}manifest.json`)
  await sw.dispatchFetch(`${base}objects/0_0.bin`)
  // Second fetch of the same tile must come from cache without hitting network.
  const before = hits
  const hitRes = await sw.dispatchFetch(`${base}objects/0_0.bin`)
  assert.equal(hitRes.response.status, 200)
  assert.equal(hits, before, 'cached release tile does not hit network/Worker')

  // Load more tiles past the ~358 KiB budget to trigger eviction.
  await sw.dispatchFetch(`${base}objects/1_0.bin`)
  await sw.dispatchFetch(`${base}objects/2_0.bin`)
  await sw.dispatchFetch(`${base}objects/3_0.bin`)

  const bucket = sw.stores.get('vw-release-abcdef012345')
  assert.ok(bucket.has(`${base}manifest.json`), 'manifest.json is pinned against tile LRU eviction')
  assert.ok(bucket.size < 5, `LRU evicted oldest tiles (remaining: ${bucket.size})`)
})

test('/weather falls back to cached observation when offline or upstream returns 502', async () => {
  let mode = 'ok'
  const sw = loadSw({
    fetchImpl: async () => {
      if (mode === 'offline') throw new Error('offline')
      if (mode === '502') return Response.json({ error: 'upstream' }, { status: 502 })
      return Response.json({ observed: { time: '2026-11-27T09:00:00Z', clouds: ['FEW'] } })
    },
  })
  const ok = await sw.dispatchFetch('https://voxels.world/weather')
  assert.equal((await ok.response.json()).observed.clouds[0], 'FEW')

  mode = '502'
  const fallback502 = await sw.dispatchFetch('https://voxels.world/weather')
  assert.equal(fallback502.response.status, 200)
  assert.equal((await fallback502.response.json()).observed.clouds[0], 'FEW')

  mode = 'offline'
  const fallbackOffline = await sw.dispatchFetch('https://voxels.world/weather')
  assert.equal(fallbackOffline.response.status, 200)
  assert.equal((await fallbackOffline.response.json()).observed.clouds[0], 'FEW')
})

test('service worker ignores cross-origin requests, range requests, sw.js itself and egg videos', async () => {
  const sw = loadSw({ fetchImpl: async () => new Response('ok') })
  assert.equal((await sw.dispatchFetch('https://www.youtube.com/iframe_api')).handled, false)
  assert.equal((await sw.dispatchFetch('https://voxels.world/sw.js')).handled, false)
  assert.equal((await sw.dispatchFetch('https://voxels.world/eggs/rick.mp4')).handled, false)
  assert.equal((await sw.dispatchFetch('https://voxels.world/bay/map.bin', { headers: { Range: 'bytes=0-100' } })).handled, false)
  assert.equal((await sw.dispatchFetch('https://voxels.world/weather', { method: 'POST' })).handled, false)
})

test('content-hashed /assets/* chunks are served cache-first without hitting network again', async () => {
  let fetches = 0
  const sw = loadSw({
    fetchImpl: async () => {
      fetches++
      return new Response('export const x = 1;', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
    },
  })
  const first = await sw.dispatchFetch('https://voxels.world/assets/main-deadbeef.js')
  assert.equal(first.handled, true)
  assert.equal(fetches, 1)
  const second = await sw.dispatchFetch('https://voxels.world/assets/main-deadbeef.js')
  assert.equal(second.handled, true)
  assert.equal(fetches, 1, 'cached immutable asset chunk served without revalidation')

  // Content-hashed /loader-*.webp posters & postcards also serve cache-first.
  const poster1 = await sw.dispatchFetch('https://voxels.world/loader-podium-wide-poster-0123456789ab.webp')
  assert.equal(poster1.handled, true)
  assert.equal(fetches, 2)
  const poster2 = await sw.dispatchFetch('https://voxels.world/loader-podium-wide-poster-0123456789ab.webp')
  assert.equal(poster2.handled, true)
  assert.equal(fetches, 2, 'cached immutable loader poster served without revalidation')
})

test('/releases/* aborts stalled upstream fetches instead of hanging forever', async () => {
  let aborted = false
  const sw = loadSw({
    fetchTimeoutMs: 60,
    fetchImpl: (_req, init) => new Promise((_, rej) => {
      init?.signal?.addEventListener('abort', () => { aborted = true; rej(new Error('aborted')) }, { once: true })
    }),
  })
  const t0 = Date.now()
  await assert.rejects(
    sw.dispatchFetch('https://voxels.world/releases/abcdef0123456789/objects/206_263.bin'),
    /timeout|aborted/i,
  )
  assert.equal(aborted, true, 'AbortController signal fired on timeout')
  assert.ok(Date.now() - t0 < 1000, 'stalled release fetch rejected promptly')
})

test('/releases/* without Content-Length caches cleanly and survives cache quota errors', async () => {
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])
  const sw = loadSw({
    fetchImpl: async () => new Response(payload, { status: 200 }),
  })
  const url = 'https://voxels.world/releases/abcdef0123456789/objects/207_264.bin'
  const first = await sw.dispatchFetch(url)
  assert.equal(first.response.status, 200)
  assert.deepEqual(new Uint8Array(await first.response.arrayBuffer()), payload)
  const bucket = sw.stores.get('vw-release-abcdef012345')
  assert.ok(bucket?.has(url), 'headerless release tile was cached cleanly')

  // Simulate Safari QuotaExceededError during cache.put — response must still succeed.
  const origOpen = sw.caches.open
  sw.caches.open = async (name) => {
    const c = await origOpen(name)
    return { ...c, put: async () => { throw new Error('QuotaExceededError') } }
  }
  const second = await sw.dispatchFetch('https://voxels.world/releases/abcdef0123456789/objects/208_264.bin')
  assert.equal(second.response.status, 200)
  assert.deepEqual(new Uint8Array(await second.response.arrayBuffer()), payload)
})

test('MARK_VERIFIED tags /releases/* cache hits with X-VW-Verified and EVICT_RELEASE_ASSET purges corrupt entries', async () => {
  const payload = new Uint8Array([9, 8, 7, 6])
  const sha = 'a'.repeat(64)
  let fetches = 0
  const sw = loadSw({
    fetchImpl: async () => {
      fetches++
      return new Response(payload, { status: 200, headers: { 'Content-Length': String(payload.byteLength) } })
    },
  })
  const url = 'https://voxels.world/releases/abcdef0123456789/objects/209_264.bin'
  const first = await sw.dispatchFetch(url)
  assert.equal(first.response.headers.get('x-vw-verified'), null, 'initial network fetch is never pre-marked verified')
  assert.equal(fetches, 1)

  const unverifiedHit = await sw.dispatchFetch(url)
  assert.equal(unverifiedHit.response.headers.get('x-vw-verified'), null, 'unverified cache hit stays unmarked until client confirms SHA-256')
  assert.equal(fetches, 1)

  await sw.dispatchMessage({ type: 'MARK_VERIFIED', url, sha256: sha })
  const verifiedHit = await sw.dispatchFetch(url)
  assert.equal(verifiedHit.response.headers.get('x-vw-cache'), 'hit')
  assert.equal(verifiedHit.response.headers.get('x-vw-verified'), sha, 'verified cache hit carries confirmed SHA-256 header')
  assert.equal(fetches, 1)

  await sw.dispatchMessage({ type: 'EVICT_RELEASE_ASSET', url })
  const refetched = await sw.dispatchFetch(url)
  assert.equal(refetched.response.headers.get('x-vw-verified'), null, 'evicted asset re-fetches from network without verified header')
  assert.equal(fetches, 2)
})

test('stream payloads bypass URL storage and verification across release pins', async () => {
  const sw = loadSw({ fetchImpl: async () => { throw new Error('intercepted') } })
  for (const path of ['tiles/0/0_0.bay', 'tiles/1/1_1.bay.br', 'packs/landing.pack.br', 'packs/far.pack', 'far/a.far.br']) {
    const url = 'https://voxels.world/releases/abcdef0123456789/' + path
    assert.equal((await sw.dispatchFetch(url)).handled, false)
    await sw.dispatchMessage({ type: 'MARK_VERIFIED', url, sha256: 'a'.repeat(64) })
  }
  assert.equal(sw.stores.has('vw-release-abcdef012345'), false)
})

test('content-hashed /assets/* retries transient 5xx before caching 200, and does not retry 404', async () => {
  let chunkCalls = 0
  let missingCalls = 0
  const sw = loadSw({
    fetchImpl: async (req) => {
      const url = typeof req === 'string' ? req : req.url
      if (url.endsWith('/c-chunk-500.js')) {
        chunkCalls++
        if (chunkCalls < 3) return new Response('edge error', { status: 500 })
        return new Response('export const ok = 1;', { status: 200, headers: { 'Content-Type': 'text/javascript' } })
      }
      missingCalls++
      return new Response('not found', { status: 404 })
    },
  })
  const ok = await sw.dispatchFetch('https://voxels.world/assets/c-chunk-500.js')
  assert.equal(ok.response.status, 200)
  assert.equal(chunkCalls, 3, 'retried twice after two 500s and returned 200')
  const cached = await sw.dispatchFetch('https://voxels.world/assets/c-chunk-500.js')
  assert.equal(cached.response.status, 200)
  assert.equal(chunkCalls, 3, '200 response was cached after retry succeeded')

  const missing = await sw.dispatchFetch('https://voxels.world/assets/c-chunk-404.js')
  assert.equal(missing.response.status, 404)
  assert.equal(missingCalls, 1, '404 is not retried')
})
