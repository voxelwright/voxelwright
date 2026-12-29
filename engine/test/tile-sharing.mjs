// Workers and the page can all request the same new tile before the manifest promise resumes.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { HOLD, hold, memory, tally, tile } from '../page/bay.ts'
import { BAYC_HEADER_BYTES, BAYC_VERSION, MAGIC_BAYC, createTileStorage } from '../page/bay/storage.ts'
import { tileStore } from '../page/tile-store.ts'
import { makeBayPack } from './bay-pack.mjs'
import { opfsFixture } from './lib/opfs.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const body = Uint8Array.of(1, 2, 3)
const path = 'tiles/0/1_2.bay'
const makeTile = (seed) => {
  const b = new Uint8Array(128 * 1024)
  for (let i = 0; i < b.length; i += 32) b[i] = (seed * 31 + (i >> 5)) & 255
  return b
}
const makeIncompressibleTile = (seed) => {
  const b = new Uint8Array(128 * 1024)
  let x = (seed * 2654435761) >>> 0 || 1
  for (let i = 0; i < b.length; i++) {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5
    b[i] = x & 255
  }
  return b
}
const extraBodies = new Map()
const level0Tiles = { '1_2': { path, bytes: body.length, sha256: sha(body) } }
const level2Tiles = {}
for (let i = 0; i < 8; i++) {
  const k = `${10 + i}_0`, p = `tiles/0/${k}.bay`, b = makeTile(i + 1)
  extraBodies.set('/' + p, b)
  level0Tiles[k] = { path: p, bytes: b.length, sha256: sha(b) }
}
for (let i = 0; i < 4; i++) {
  const k = `${10 + i}_0`, p = `tiles/2/${k}.bay`, b = makeTile(100 + i)
  extraBodies.set('/' + p, b)
  level2Tiles[k] = { path: p, bytes: b.length, sha256: sha(b) }
}
const burstBodies = new Map()
for (let i = 0; i < 6; i++) {
  const k = `${30 + i}_0`, p = `tiles/0/${k}.bay`, b = i === 0 ? makeIncompressibleTile(7) : makeTile(200 + i)
  burstBodies.set('/' + p, b)
  level0Tiles[k] = { path: p, bytes: b.length, sha256: sha(b) }
}
const manifest = JSON.stringify({
  version: 1, frame: '10n4250', names: {}, credits: [],
  levels: [
    { level: 0, size: 2500, gstep: 10, sea: [], tiles: level0Tiles },
    { level: 1, size: 10000, gstep: 20, sea: [], tiles: {} },
    { level: 2, size: 40000, gstep: 160, sea: [], tiles: level2Tiles },
  ],
})
const pointer = { version: 1, release: sha(manifest), manifest: 'manifest.json' }
// A cooked BAYC may be valid in two builds while carrying different inferred
// wall flags. The old and new consumers coexist during preload and rollback.
{
  const bay = await import('../page/bay.ts?tile-build')
  const raw = new Uint8Array(96)
  raw.set([66, 65, 89, 49]) // BAY1
  const index = JSON.parse(manifest)
  index.levels[0].tiles['1_2'] = { path, bytes: raw.length, sha256: sha(raw) }
  const data = JSON.stringify(index)
  let reads = 0, cooks = 0
  await bay.hold({
    pointer: 'http://localhost/current.json', heroes: [], squares: null,
    read: async url => {
      const name = new URL(url).pathname
      if (name === '/current.json') return Response.json({ ...pointer, release: sha(data) })
      if (name === '/manifest.json') return new Response(data)
      assert.equal(name, '/' + path)
      reads++
      return new Response(raw)
    },
  })
  bay.HOLD.bytes = 4096
  const old = { Worker: globalThis.Worker, fetch: globalThis.fetch, instantiate: WebAssembly.instantiate }
  const boot = 'a'.repeat(64), next = 'b'.repeat(64)
  const url = build => '/page/core.wasm?v=' + build
  globalThis.fetch = async () => new Response(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0), { headers: { 'Content-Type': 'application/wasm' } })
  globalThis.Worker = class {
    constructor(url) {
      assert.equal(url.href, new URL('../page/bay-cook.ts?wasm=1', import.meta.url).href)
    }
    postMessage({ id, buf }) {
      if (!buf) return
      cooks++
      const cooked = new Uint32Array(BAYC_HEADER_BYTES / 4)
      cooked[0] = MAGIC_BAYC
      cooked[1] = BAYC_VERSION
      queueMicrotask(() => this.onmessage({ data: { id, cooked: cooked.buffer } }))
    }
    terminate() {}
  }
  WebAssembly.instantiate = async () => ({ exports: {
    memory: new WebAssembly.Memory({ initial: 1 }), bay_begin() {}, bay_room: () => 0,
    bay_load() { this.kind = new TextDecoder().decode(new Uint8Array(this.memory.buffer, 0, 4)); return 1 },
  } })
  const channel = Promise.withResolvers()
  const worker = { postMessage(m) { if (m.tiles) channel.resolve(m.tiles) }, terminate() {} }
  try {
    const read = async build => {
      const module = await bay.compileCore(url(build))
      const core = await bay.open(url(build), { module })
      assert.equal(await bay.need(core, 2600, 5100, 2620, 5120, 1), true)
      return core.kind
    }
    assert.equal(await read(boot), 'BAYC')
    assert.equal(await read(next), 'BAY1', 'replacement must infer its own wall flags')
    bay.share(worker)
    const port = await channel.promise
    const ask = consumer => new Promise(resolve => {
      port.onmessage = ({ data }) => { if (data.id) resolve(new TextDecoder().decode(new Uint8Array(data.body, 0, 4))) }
      port.postMessage({ id: 1, level: 0, key: '1_2', consumer })
    })
    assert.equal(await ask(next), 'BAY1')
    assert.equal(await ask(boot), 'BAYC')
    assert.equal(await read(boot), 'BAYC')
    assert.deepEqual([reads, cooks], [2, 1], 'the boot and raw entries stay independently reusable')
    port.close()
  } finally {
    worker.terminate()
    if (old.Worker) globalThis.Worker = old.Worker
    else delete globalThis.Worker
    globalThis.fetch = old.fetch
    WebAssembly.instantiate = old.instantiate
  }
}
// A cancelled swap gives up its own pending ingest without aborting the
// shared request or starving the live core of the same terrain.
{
  const bay = await import('../page/bay.ts?cancel-tiles')
  const started = Promise.withResolvers(), response = Promise.withResolvers()
  let reads = 0
  await bay.hold({
    pointer: 'http://localhost/current.json', heroes: [], squares: null,
    read: async url => {
      const name = new URL(url).pathname
      if (name === '/current.json') return Response.json(pointer)
      if (name === '/manifest.json') return new Response(manifest)
      assert.equal(name, '/' + path)
      reads++
      started.resolve()
      return response.promise
    },
  })
  const reader = () => ({
    memory: new WebAssembly.Memory({ initial: 1 }), loads: 0,
    bay_room: () => 0, bay_load() { return ++this.loads },
  })
  const discard = reader(), live = reader()
  const read = core => bay.need(core, 2600, 5100, 2620, 5120, 1)
  const pending = read(discard), current = read(live)
  await started.promise
  bay.dropped(discard)
  response.resolve(new Response(body))
  assert.equal(await current, true)
  assert.equal(await pending, false)
  assert.deepEqual(bay.holding(discard), [0, 0, 0])
  assert.equal(await read(discard), false)
  assert.deepEqual([reads, discard.loads, live.loads], [1, 0, 1])
  live.bay_drop = () => { throw Error('trapped retired module') }
  bay.dropped(live)
  assert.deepEqual(bay.holding(live), [0, 0, 0])
}
// The server and replacement worlds get both files. Exercise the real
// decoder to distinguish installed contact segments from coverage alone.
{
  const bay = await import('../page/bay.ts?server-marks')
  const wasm = await WebAssembly.compile(readFileSync(new URL('../page/core.wasm', import.meta.url)))
  const coverage = new Int32Array([0x4b52414d, 1, 0, 0, 0, 2500, 2500]).buffer
  const full = new Uint8Array(new Int32Array([0x4b52414d, 1, 1, 0, 0, 2500, 2500, 0, 0, 200, 0, 1]).buffer)
  const start = async (squares, roadMarks, expected, refuseFull = false) => {
    await bay.hold({
      pointer: 'http://localhost/current.json', heroes: [], squares,
      read: async url => new URL(url).pathname === '/current.json' ? Response.json(pointer) : new Response(manifest),
    })
    for (let i = 0; i < 2; i++) {
      const { exports: core } = await WebAssembly.instantiate(wasm, {})
      const decoded = []
      const staged = []
      const room = n => {
        staged.push(n)
        assert.ok(n <= full.byteLength, 'oversize marks must never reach Wasm')
        if (refuseFull && n === full.byteLength) return 0
        return core.bay_marks_room(n)
      }
      await bay.prepare({
        ...core, bay_marks_room: room,
        bay_marks() { const n = core.bay_marks(); decoded.push(n); return n },
      }, { roadMarks })
      assert.deepEqual(decoded, expected, 'initial and replacement cores take full marks or fall back to coverage')
      if (refuseFull) assert.deepEqual(staged, [full.byteLength, coverage.byteLength])
    }
  }
  await start(coverage, full.subarray(0, 16), [-1, 0])
  await start(coverage, full, [1])
  await start(coverage, full, [0], true)
  await start(coverage, { byteLength: (128 << 20) + 4 }, [0])
  // A valid manifest with a corrupt tile resolves ground() to 'failed'.
  // Preparing a swap must reject it before the server discards the old core.
  const { exports: next } = await WebAssembly.instantiate(wasm, {})
  await bay.preloadGround(next, [])
  await assert.rejects(bay.preloadGround(next, [[2600, 5100, 2620, 5120]]), /terrain preload failed/)
  bay.dropped(next)
  const before = (await bay.memory()).page
  await assert.rejects(start(coverage.slice(0, 8), full.subarray(0, 15)), /marks this core does not read/)
  assert.equal((await bay.memory()).page, before, 'a rejected survey does not retain its candidate core')

  // Real core.wasm bay_cook() output must round-trip through storage.ts (BAYC v3) and load cleanly back into core.wasm.
  const { exports: cooker } = await WebAssembly.instantiate(wasm, {})
  const rawPack = makeBayPack({ gx0: 0, gz0: 0, gstep: 10, gw: 5, tstep: 5, tw: 9, buildingsCount: 1 })
  const roomAt = cooker.bay_room(rawPack.byteLength)
  new Uint8Array(cooker.memory.buffer, roomAt, rawPack.byteLength).set(rawPack)
  const cookedLen = cooker.bay_cook(1)
  assert.ok(cookedLen >= BAYC_HEADER_BYTES, `bay_cook produced valid BAYC (${cookedLen} B)`)
  const cookedBytes = new Uint8Array(cooker.memory.buffer, cooker.bay_cooked(), cookedLen).slice().buffer
  const cookedView = new DataView(cookedBytes)
  assert.equal(cookedView.getUint32(0, true), MAGIC_BAYC, 'real bay_cook emits MAGIC_BAYC')
  assert.equal(cookedView.getUint32(4, true), BAYC_VERSION, 'real bay_cook version matches storage.ts BAYC_VERSION')
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevBackend = tileStore.backend
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: async (_n, fn) => fn() } },
  })
  tileStore.backend = opfsFixture(1 << 20).storage
  try {
    let restored = 0
    const fixtures = { snapshot: () => '{}', restore: () => { restored++ } }
    const storage = createTileStorage(fixtures, { surveyedBridges: async () => null, rulesName: async () => 'none' }, { cookDigest: Promise.resolve(sha(readFileSync(new URL('../page/core.wasm', import.meta.url)))) })
    const format = await storage.cookFormat(0, true)
    assert.ok(format.startsWith(`bayc${BAYC_VERSION}-`), `cookFormat uses BAYC v${BAYC_VERSION} key: ${format}`)
    const rawHash = sha(rawPack)
    await storage.saveCooked(rawHash, format, '0/0_0', cookedBytes)
    const hit = await storage.readCooked(rawHash, format, '0/0_0')
    assert.ok(hit instanceof ArrayBuffer, 'readCooked restores real bay_cook output')
    assert.deepEqual(new Uint8Array(hit), new Uint8Array(cookedBytes), 'restored cooked tile matches bay_cook output byte-for-byte')
    assert.equal(restored, 1, 'readCooked restores fixtures on cache hit')
    const loadAt = cooker.bay_room(hit.byteLength)
    new Uint8Array(cooker.memory.buffer, loadAt, hit.byteLength).set(new Uint8Array(hit))
    assert.equal(cooker.bay_load(), 1, 'core.wasm accepts restored BAYC v3 buffer')
  } finally {
    tileStore.backend = prevBackend
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav)
    else delete globalThis.navigator
  }
}
let requests = 0, available = false
const extraRequests = new Map()
await hold({
  pointer: 'http://localhost/current.json', heroes: [], squares: null,
  read: async url => {
    const pathname = new URL(url).pathname
    switch (pathname) {
      case '/current.json': return Response.json(pointer)
      case '/manifest.json': return new Response(manifest)
      case '/' + path:
        requests++
        return available ? new Response(body) : new Response(null, { status: 503 })
      default: {
        const b = extraBodies.get(pathname) ?? burstBodies.get(pathname)
        if (!b) throw Error(`Unexpected object ${url}`)
        if (extraBodies.has(pathname)) extraRequests.set(pathname, (extraRequests.get(pathname) ?? 0) + 1)
        return new Response(b)
      }
    }
  },
})

const burst = () => Array.from({ length: 8 }, () => tile(0, '1_2'))
const failed = await Promise.allSettled(burst())
assert(failed.every(result => result.status === 'rejected'))
assert.equal(requests, 1, 'all callers share even a failed transfer')
assert.equal(tally.held, 0, 'a failed transfer retains no bytes')
available = true
const loaded = await Promise.all(burst())
assert(loaded.every(result => result === loaded[0]))
assert.deepEqual(new Uint8Array(loaded[0]), body)
assert.equal(requests, 2, 'a retry fetches one validated copy for all callers')
assert.equal(tally.held, body.byteLength, 'the cache counts the shared tile only once')

// Cold-tier compression under a tight HOLD.bytes budget: 12 compressible 128 KB tiles (1.5 MiB raw)
// stay within a 512 KiB cap and serve repeated + concurrent L2/L0 hits without re-fetching from the host.
HOLD.bytes = 512 << 10
for (let i = 0; i < 4; i++) await tile(2, `${10 + i}_0`)
for (let i = 0; i < 8; i++) await tile(0, `${10 + i}_0`)
const memAfterLoad = await memory()
assert(memAfterLoad.tiles <= HOLD.bytes, `cold demotion keeps held bytes (${memAfterLoad.tiles}) <= HOLD.bytes (${HOLD.bytes})`)
const l2Concurrent = await Promise.all(Array.from({ length: 4 }, () => tile(2, '10_0')))
assert(l2Concurrent.every(buf => buf === l2Concurrent[0]), 'concurrent callers share one cold decompression')
assert.deepEqual(new Uint8Array(l2Concurrent[0]), extraBodies.get('/tiles/2/10_0.bay'), 'cold decompression is lossless')
for (let i = 1; i < 4; i++) {
  const buf = await tile(2, `${10 + i}_0`)
  assert.deepEqual(new Uint8Array(buf), extraBodies.get(`/tiles/2/${10 + i}_0.bay`))
}
for (let i = 0; i < 8; i++) {
  const buf = await tile(0, `${10 + i}_0`)
  assert.deepEqual(new Uint8Array(buf), extraBodies.get(`/tiles/0/${10 + i}_0.bay`))
}
const memAfterRevisit = await memory()
assert(memAfterRevisit.tiles <= HOLD.bytes, `revisited tiles stay within HOLD.bytes (${memAfterRevisit.tiles} <= ${HOLD.bytes})`)
const totalExtraFetches = [...extraRequests.values()].reduce((a, b) => a + b, 0)
assert.equal(totalExtraFetches, 12, `each of the 12 tiles was fetched once (got ${totalExtraFetches})`)

// Concurrent burst + incompressible tile: packDirty/drainPack drains back under HOLD.bytes without stranding.
await Promise.all(Array.from({ length: 6 }, (_, i) => tile(0, `${30 + i}_0`)))
const memAfterBurst = await memory()
assert(memAfterBurst.tiles <= HOLD.bytes, `concurrent burst + incompressible tile drained to ${memAfterBurst.tiles} <= ${HOLD.bytes}`)

// ── SharedArrayBuffer zero-copy sharing (when crossOriginIsolated) & safe ArrayBuffer fallback ──
{
  const origIso = Object.getOwnPropertyDescriptor(globalThis, 'crossOriginIsolated')
  const setIso = (v) => Object.defineProperty(globalThis, 'crossOriginIsolated', { configurable: true, value: v })
  try {
    setIso(false)
    const bayPlain = await import(`../page/bay.ts?sab=off&t=${Date.now()}`)
    const sample = makeTile(77)
    const sampleSha = sha(sample)
    const mf = JSON.stringify({
      version: 1, frame: '10n4250', names: {}, credits: [],
      levels: [
        { level: 0, size: 2500, gstep: 10, sea: [], tiles: { '0_0': { path: 'tiles/0/0_0.bay', bytes: sample.byteLength, sha256: sampleSha }, '1_0': { path: 'tiles/0/1_0.bay', bytes: sample.byteLength, sha256: sampleSha } } },
        { level: 1, size: 10000, gstep: 20, sea: [], tiles: {} },
        { level: 2, size: 40000, gstep: 160, sea: [], tiles: {} },
      ],
    })
    const ptr = { version: 1, release: sha(mf), manifest: 'manifest.json' }
    await bayPlain.hold({
      pointer: 'http://localhost/current.json', heroes: [], squares: null,
      read: async (url) => {
        const p = new URL(url).pathname
        if (p === '/current.json') return Response.json(ptr)
        if (p === '/manifest.json') return new Response(mf)
        return new Response(sample)
      },
    })
    const nonIsoBuf = await bayPlain.tile(0, '0_0')
    assert(nonIsoBuf instanceof ArrayBuffer, 'non-isolated context keeps plain ArrayBuffer fallback')

    setIso(true)
    const baySab = await import(`../page/bay.ts?sab=on&t=${Date.now()}`)
    await baySab.hold({
      pointer: 'http://localhost/current.json', heroes: [], squares: null,
      read: async (url) => {
        const p = new URL(url).pathname
        if (p === '/current.json') return Response.json(ptr)
        if (p === '/manifest.json') return new Response(mf)
        return new Response(sample)
      },
    })
    baySab.HOLD.bytes = 128 << 10
    const sab0 = await baySab.tile(0, '0_0')
    assert(sab0 instanceof SharedArrayBuffer, 'crossOriginIsolated context shares tile bytes via SharedArrayBuffer')
    assert.deepEqual(new Uint8Array(sab0), sample, 'SharedArrayBuffer tile bytes match source')
    // Trigger cold deflation of a SharedArrayBuffer tile (must copy out of SAB for Blob) and lossless re-inflation to SAB.
    const sab1 = await baySab.tile(0, '1_0')
    assert(sab1 instanceof SharedArrayBuffer, 'second tile also stored as SharedArrayBuffer')
    await baySab.memory()
    const sab0Again = await baySab.tile(0, '0_0')
    assert(sab0Again instanceof SharedArrayBuffer, 're-inflated tile returns SharedArrayBuffer')
    assert.deepEqual(new Uint8Array(sab0Again), sample, 'SAB cold deflate/inflate roundtrip is lossless')
  } finally {
    if (origIso) Object.defineProperty(globalThis, 'crossOriginIsolated', origIso)
    else delete globalThis.crossOriginIsolated
  }
}

// ── SHA-256 skip on verified SW-immutable and in-session immutable hits without weakening integrity ──
{
  const bayVer = await import(`../page/bay.ts?ver=${Date.now()}`)
  const good = Uint8Array.of(10, 20, 30, 40, 50)
  const goodSha = sha(good)
  const mf = JSON.stringify({
    version: 1, frame: '10n4250', names: {}, credits: [],
    levels: [
      {
        level: 0, size: 2500, gstep: 10, sea: [],
        tiles: {
          '0_0': { path: 'tiles/0/0_0.bay', bytes: good.byteLength, sha256: goodSha },
          '1_0': { path: 'tiles/0/1_0.bay', bytes: good.byteLength, sha256: goodSha },
          '2_0': { path: 'tiles/0/2_0.bay', bytes: good.byteLength, sha256: goodSha },
        },
      },
      { level: 1, size: 10000, gstep: 20, sea: [], tiles: {} },
      { level: 2, size: 40000, gstep: 160, sea: [], tiles: {} },
    ],
  })
  const ptr = { version: 1, release: sha(mf), manifest: 'manifest.json' }
  const swMessages = []
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  let swActive = false
  let mode = 'plain'
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      get serviceWorker() {
        return swActive ? { controller: { postMessage: (m) => swMessages.push(m) } } : {}
      },
    },
  })
  try {
    await bayVer.hold({
      pointer: 'http://localhost/current.json', heroes: [], squares: null,
      read: async (url) => {
        const p = new URL(url).pathname
        if (p === '/current.json') return Response.json(ptr)
        if (p === '/manifest.json') return new Response(mf)
        if (p === '/tiles/0/0_0.bay') {
          if (mode === 'immutable') return new Response(good, { headers: { 'Cache-Control': 'public, max-age=31536000, immutable' } })
          return new Response(good)
        }
        if (p === '/tiles/0/1_0.bay') {
          // Claims x-vw-verified; only trusted when SW controller is active!
          return new Response(good, { headers: { 'X-VW-Cache': 'hit', 'X-VW-Verified': goodSha } })
        }
        if (p === '/tiles/0/2_0.bay') {
          // Truncated body must ALWAYS fail even with x-vw-verified!
          return new Response(Uint8Array.of(10, 20), { headers: { 'X-VW-Cache': 'hit', 'X-VW-Verified': goodSha } })
        }
        throw Error(`Unexpected ${url}`)
      },
    })
    // HOLD.bytes = 0 (set by hold) evicts immediately after release, so each tile() exercises fetchTile().
    // 1. Plain network fetch runs SHA-256 and records verified URL.
    await bayVer.tile(0, '0_0')
    assert.equal(bayVer.tally.digests, 1, 'initial network fetch runs SHA-256')
    assert.equal(bayVer.tally.verifiedHits, 0)
    // 2. x-vw-verified WITHOUT active SW controller is ignored (still runs full SHA-256); also evicts 0_0 since HOLD.bytes === 0.
    swActive = false
    await bayVer.tile(0, '1_0')
    assert.equal(bayVer.tally.digests, 2, 'x-vw-verified without active SW still runs SHA-256')
    // 3. Re-fetching evicted 0_0 with immutable Cache-Control skips redundant SHA-256 (also evicts 1_0).
    mode = 'immutable'
    await bayVer.tile(0, '0_0')
    assert.equal(bayVer.tally.digests, 2, 'in-session immutable re-fetch skips redundant SHA-256')
    assert.equal(bayVer.tally.verifiedHits, 1)
    // 4. Re-fetching evicted 1_0 with active SW controller + matching x-vw-verified skips redundant SHA-256.
    swActive = true
    await bayVer.tile(0, '1_0')
    assert.equal(bayVer.tally.digests, 2, 'verified SW cache hit skips redundant SHA-256')
    assert.equal(bayVer.tally.verifiedHits, 2)
    // 5. Size mismatch still fails even when x-vw-verified is present and notifies SW to evict.
    await assert.rejects(bayVer.tile(0, '2_0'), /size mismatch/)
    assert(swMessages.some((m) => m.type === 'EVICT_RELEASE_ASSET' && m.url.endsWith('/tiles/0/2_0.bay')), 'corrupt asset triggers SW eviction')
  } finally {
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav)
    else delete globalThis.navigator
  }
}

// ── Single-compile WebAssembly.Module sharing & non-blocking deferSurvey on page open() ──
{
  const { readFileSync } = await import('node:fs')
  const wasmBytes = readFileSync(new URL('../page/core.wasm', import.meta.url))
  const origDoc = globalThis.document
  const origLoc = globalThis.location
  const origFetch = globalThis.fetch
  let wasmFetches = 0
  let releaseKerbs = null
  let kerbsLoaded = 0
  let bridgesLoaded = 0
  const emptyMarks = new Uint8Array(Int32Array.of(0x4b52414d, 0, 0).buffer)
  const emptyKerbs = new Uint8Array(Int32Array.of(0x4252454b, 1, 0, 0).buffer)
  const emptyBridges = new Uint8Array(Int32Array.of(0x47445242, 1, 0, 0, 0, 0).buffer)
  globalThis.document = { getElementById: () => null }
  globalThis.location = new URL('http://localhost/city?bay=1')
  globalThis.fetch = async (url) => {
    const s = String(url)
    if (s.endsWith('core.wasm')) {
      wasmFetches++
      return new Response(wasmBytes, { status: 200, headers: { 'Content-Type': 'application/wasm' } })
    }
    if (s.endsWith('heroes.json')) return Response.json([])
    if (s.endsWith('marks-squares.bin')) return new Response(emptyMarks, { status: 200 })
    if (s.endsWith('kerbs.bin')) {
      return new Promise((resolve) => {
        releaseKerbs = () => resolve(new Response(emptyKerbs, { status: 200 }))
      })
    }
    if (s.endsWith('bridges.bin')) return new Response(emptyBridges, { status: 200 })
    if (s.endsWith('tiles/index.json')) {
      return Response.json({ levels: [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }], tiles: [[], [], []], squares: [] })
    }
    return new Response(null, { status: 404 })
  }
  try {
    const bayMod = await import(`../page/bay.ts?compile=${Date.now()}`)
    const core = await Promise.race([
      bayMod.open('http://localhost/page/core.wasm', { deferSurvey: true }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('deferSurvey blocked on kerbs.bin')), 2000)),
    ])
    assert.equal(wasmFetches, 1, 'core.wasm fetched and compiled exactly once')
    assert.ok(core && typeof core.ground_at === 'function', 'open({ deferSurvey: true }) returns working core before kerbs.bin finishes')
    const posted = []
    const fakeWorker = {
      postMessage(msg) { posted.push(msg); if (msg?.tiles) msg.tiles.close() },
      terminate() {},
    }
    bayMod.share(fakeWorker)
    await new Promise((r) => setTimeout(r, 20))
    const wasmMsg = posted.find((m) => m?.wasm instanceof WebAssembly.Module)
    assert.ok(wasmMsg, 'share() sends pre-compiled WebAssembly.Module immediately while kerbs.bin is still pending')
    assert.equal(posted.some((m) => m?.tiles), false, 'tiles port waits for survey metadata before transferring')
    releaseKerbs?.()
    await bayMod.surveyReady(core)
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(posted.some((m) => m?.tiles), true, 'tiles port transfers once survey metadata resolves')
    assert.equal(wasmFetches, 1, 'sharing core module to workers triggers zero extra core.wasm fetches')
    fakeWorker.terminate()
  } finally {
    globalThis.document = origDoc
    globalThis.location = origLoc
    globalThis.fetch = origFetch
  }
}

// ── A tile's lamps and overhead lines outlast its bytes (#1450) ──
// They went with the bytes when the page held too many, and the wires went out of the sky over a street still drawn.
{
  const bay = await import(`../page/bay.ts?fitted=${Date.now()}`)
  const streetTile = (n) => {
    const [x, z] = [n * 2500 + 1000, 1000], words = [0x31594142, 0, 0, 0, 2500, 2, n * 2500, 0, 0, 0, 0, 0, 0, 0, 0, 0]
    const rods = [
      [x, 0, z, x, 96, z, 16, 46 << 8 | 6], // a pole
      [x, 89, z, x + 300, 89, z, 3, 14 << 8 | 12], // and its line
      [x + 50, 85, z, x + 55, 85, z, 12, 46 << 8 | 15], // a lamp's head
    ]
    const ints = [...words, 0, 0, 0x54534653, rods.length, ...rods.flat()]
    return new Uint8Array(new Int32Array(ints).buffer)
  }
  const COUNT = 405, tiles = {}
  for (let n = 0; n < COUNT; n++) { const b = streetTile(n); tiles[`${n}_0`] = { path: `tiles/0/${n}_0.bay`, bytes: b.length, sha256: sha(b) } }
  const mf = JSON.stringify({
    version: 1, frame: '10n4250', names: {}, credits: [],
    levels: [{ level: 0, size: 2500, gstep: 10, sea: [], tiles }, { level: 1, size: 10000, gstep: 20, sea: [], tiles: {} }, { level: 2, size: 40000, gstep: 160, sea: [], tiles: {} }],
  })
  await bay.hold({
    pointer: 'http://localhost/current.json', heroes: [], squares: null,
    read: async (url) => {
      const p = new URL(url).pathname
      if (p === '/current.json') return Response.json({ version: 1, release: sha(mf), manifest: 'manifest.json' })
      if (p === '/manifest.json') return new Response(mf)
      return new Response(streetTile(Number(p.match(/(\d+)_0/)[1])))
    },
  })
  bay.HOLD.bytes = 600
  const there = (n) => [bay.overheadWires(n * 2500 + 1000, 1000, 500).length / 8, bay.overheadMasts(n * 2500 + 1000, 1000, 500).length / 4, bay.streetLamps(n * 2500 + 1000, 1000, 500).length / 3]
  await bay.tile(0, '0_0')
  assert.deepEqual(there(0), [1, 1, 1])
  for (let n = 1; n < 40; n++) await bay.tile(0, `${n}_0`)
  assert((await bay.memory()).tiles <= bay.HOLD.bytes, 'most of their bytes are gone')
  assert.deepEqual(there(0), [1, 1, 1], "a tile's bytes took its lamps and lines with them")
  for (let n = 40; n < COUNT; n++) await bay.tile(0, `${n}_0`)
  assert.deepEqual(there(0), [0, 0, 0], 'the first of more than 400 are let go')
  assert.deepEqual(there(COUNT - 1), [1, 1, 1])
}

console.log('Eight callers shared one failed request and one retry, retaining one copy of the tile; 12 tiles compressed under HOLD.bytes served zero duplicate fetches; concurrent burst, SAB sharing, SHA-256 skip, and single-compile module sharing all verified')

// Do not wait for kerbs during startup. If present, send one independent
// copy to the cook worker before any of a burst of simultaneous fine tiles.
{
  const { createCookWorker } = await import('../page/bay/cook.ts')
  const { createPackReleaseGuard } = await import('../page/bay/pack-release.ts')
  const saved = globalThis.Worker
  const sent = []
  globalThis.Worker = class {
    postMessage(message, transfer) {
      const { survey, bytes, id, buf } = structuredClone(message, { transfer })
      if (survey) {
        sent.push([survey, ...new Uint8Array(bytes)])
        return
      }
      sent.push('tile')
      queueMicrotask(() => this.onmessage({ data: { id, cooked: buf } }))
    }
  }
  try {
    for (const late of [false, true]) {
      const kerbs = Promise.withResolvers(), source = Uint8Array.of(3, 1, 4)
      const guard = createPackReleaseGuard({ canRelease: () => false, onRelease() {} })
      const { cookTile } = createCookWorker({ owns: true }, { shareCore: w => w }, {
        surveyedBridgesOrWarn: async () => Uint8Array.of(8).buffer, surveyedKerbs: () => kerbs.promise,
        streamedRules: async () => null, generated: false, mainPackReleaseGuard: guard,
      }, { cooks: 0 })
      const raw = new Uint32Array(16)
      raw[0] = 0x31594142
      await cookTile(raw.slice().buffer, false)
      assert.deepEqual(sent.splice(0), ['tile'], 'a coarse tile never requests the street survey')
      raw[4] = 10
      raw[8] = 5
      if (!late) kerbs.resolve(source.buffer)
      await Promise.all([0, 1, 2].map(() => cookTile(raw.slice().buffer, false)))
      const survey = ['bay_kerbs', 3, 1, 4]
      assert.deepEqual(sent.splice(0), [['bay_bridges', 8], ...late ? [] : [survey], 'tile', 'tile', 'tile'])
      if (late) {
        assert.equal(guard.activeHandoffs, 1)
        kerbs.resolve(source.buffer)
      }
      await cookTile(raw.slice().buffer, false)
      assert.deepEqual(sent.splice(0), [...late ? [survey] : [], 'tile'])
      assert.equal(guard.activeHandoffs, 0)
      assert.equal(source.byteLength, 3)
    }

    // The rules go before the first tile, once, and again when others took their place (a live edit). What they leave of a
    // tile goes with it only when they were there, so a generated city's fine tiles wait for the kerbs as well (#2844).
    const kerbs = Promise.withResolvers()
    const first = Uint8Array.of(5, 5).buffer, shared = new SharedArrayBuffer(2)
    new Uint8Array(shared).set([6, 6])
    let rules = first, kerbsOf = () => kerbs.promise
    const { cookTile } = createCookWorker({ owns: true }, { shareCore: w => w }, {
      surveyedBridgesOrWarn: async () => Uint8Array.of(8).buffer, surveyedKerbs: () => kerbsOf(),
      streamedRules: async () => rules, generated: true,
      mainPackReleaseGuard: createPackReleaseGuard({ canRelease: () => false, onRelease() {} }),
    }, { cooks: 0 })
    const raw = new Uint32Array(16)
    raw[0] = 0x31594142
    await Promise.all([0, 1].map(() => cookTile(raw.slice().buffer, false)))
    assert.deepEqual(sent.splice(0), [['world_rules_load', 5, 5], 'tile', 'tile'], 'a coarse tile takes the rules and waits for no kerbs')
    assert.equal(first.byteLength, 2, 'the page keeps its own copy of the rules')
    raw[4] = 10
    raw[8] = 5
    const fine = cookTile(raw.slice().buffer, false)
    await new Promise(r => setTimeout(r, 5))
    assert.deepEqual(sent, [], 'a fine tile of a generated city waits for the kerbs')
    kerbs.resolve(Uint8Array.of(3).buffer)
    await fine
    assert.deepEqual(sent.splice(0), [['bay_bridges', 8], ['bay_kerbs', 3], 'tile'])
    // The page lets its own copy of the kerbs go once every worker has them. The next tile does not wait for it to come again.
    let asked = 0
    const again = kerbsOf
    kerbsOf = () => { asked++; return new Promise(() => {}) }
    await cookTile(raw.slice().buffer, false)
    assert.deepEqual([asked, sent.splice(0)], [0, ['tile']])
    kerbsOf = again
    // Two tiles at once, either side of an edit: each comes right behind its own rules.
    const before = cookTile(raw.slice().buffer, false)
    rules = Uint8Array.of(7, 7).buffer
    await Promise.all([before, cookTile(raw.slice().buffer, false)])
    assert.deepEqual(sent.splice(0), ['tile', ['world_rules_load', 7, 7], 'tile'])
    rules = shared
    await cookTile(raw.slice().buffer, false)
    await cookTile(raw.slice().buffer, false)
    assert.deepEqual(sent.splice(0), [['world_rules_load', 6, 6], 'tile', 'tile'], 'other rules are sent before the next tile')
  } finally {
    if (saved) globalThis.Worker = saved
    else delete globalThis.Worker
  }
}

console.log('Fine tiles share one kerb handoff, delayed kerbs leave the first tile unblocked, rules reach the cook worker before its tiles, and the current cooked format survives reload')
