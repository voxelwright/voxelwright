import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { readFileSync, existsSync } from 'node:fs'
import { RoadGraphStreamPredictor, corridorWeight } from '../page/road-stream.ts'
import { parseMap } from '../page/nav-data.ts'
import { boundTo, sideFiles } from './lib/bound-city.ts'
import { opfsFixture } from './lib/opfs.ts'
import { sha256, TileStore, tileStore } from '../page/tile-store.ts'
import { BAYC_HEADER_BYTES, BAYC_VERSION, MAGIC_BAYC, createTileStorage, isCookedBay } from '../page/bay/storage.ts'
import { columnAskRank } from '../page/world.ts'

const input = { x: 10, z: 0, vx: 67, vz: 0, lookX: 1, lookZ: 0, steer: 0, yawRate: 0, brake: 0, handbrake: false }
// Straight through node 1. The south alley returns to node 2, the north fork dead-ends.
const map = {
  nodes: new Float32Array([0,0, 65,0, 125,0, 450,0, 65,60, 65,-125]),
  edgeA: [0], edgeB: [1], edgeName: [0], names: ['Main'],
  roadGrid: { cell: 500, gx0: 0, gz0: 0, nx: 1, nz: 1, off: [0,1], list: [0] },
  adjOff: [0,1,5,8,9,11,12], adjTo: [1, 0,2,4,5, 1,3,4, 2, 1,2, 1],
}
test('250–400 m primary, side streets, steering, camera, yaw, braking and roadblock escape', () => {
  const p = new RoadGraphStreamPredictor()
  const weight = (changes, x, z) => corridorWeight(p.predict(map, { ...input, ...changes }), x, z, 1)
  assert.equal(weight({}, 405, 0), 1)
  assert.equal(weight({}, 430, 0), 0)
  assert.equal(weight({}, 65, -95), 0.6)
  for (const intent of [{ steer: -1 }, { lookZ: -1 }, { yawRate: -2 }, { handbrake: true }, { brake: 1 }, { roadblocks: [95, 1] }]) {
    assert.equal(weight(intent, 65, -95), 0.75)
  }
  assert.equal(weight({ brake: 1 }, 400, 0), 0)
  assert.equal(weight({ brake: 1, line: new Float64Array([0, 0, 4500, 0]) }, 400, 0), 0)
  assert.equal(weight({ roadblocks: [-10, 0] }, 65, -95), 0.6)
})
test('scripted rejoin and spline around a hairpin, with no map fallback', () => {
  const p = new RoadGraphStreamPredictor()
  const line = new Float64Array([0,0, 3000,0, 3000,1000, 0,1000])
  const hint = p.predict(map, { ...input, line })
  assert.equal(corridorWeight(hint, 65, 50, 1), 0.75)
  assert.equal(corridorWeight(hint, 65, -50, 1), 0.6)
  assert.equal(corridorWeight(hint, 175, 100, 1), 1)
  assert.equal(corridorWeight(p.predict(null, input), 320, 0, 1), 1)
})
test('closed course wraps past the finish, braking recentres away from junctions', () => {
  const p = new RoadGraphStreamPredictor()
  const line = new Float64Array([0,0, 2000,0, 2000,2000, 0,2000, 0,0])
  const h = p.predict(null, { ...input, line, x: 0, z: 50 })
  assert.equal(corridorWeight(h, 100, 0, 1), 1)
  const key = h.signature
  assert.equal(p.predict(null, { ...input, line, x: 0, z: 49.99 }).signature, key)
  assert.equal(p.predict(null, { ...input, brake: 1 }).braking, true)
})
test('rear skirt and telegraphed fork outrank unexposed interiors, edits still win', () => {
  const rank = opts => columnAskRank({ far: 5, levelIndex: 0, farFrom: 4, movingFast: true, ...opts })
  assert.ok(rank({ corridor: 0.75 }) < rank({ corridor: 0.6 }))
  assert.ok(rank({ skirt: true }) < rank({ interior: true }))
  assert.ok(rank({ stale: true }) < rank({ corridor: 1 }))
})
test('predictor on the packaged SF graph', t => {
  const file = new URL('../dist-sf/bay/map.bin', import.meta.url)
  if (!existsSync(file)) return t.skip('requires SF build')
  const data = parseMap(readFileSync(file).buffer)
  const p = new RoadGraphStreamPredictor(), drive = { ...input, vx: 11, vz: 66 }
  let branches = 0
  const run = n => {
    for (let i = 0; i < n; i++) {
      drive.x = 52008 + i % 350 * 0.18; drive.z = 67056 + i % 350
      const h = p.predict(data, drive)
      if (h.end > 6) branches++
    }
  }
  run(2000)
  const start = performance.now()
  run(10000)
  const mean = (performance.now() - start) / 10000
  console.log('SF prediction mean', mean, 'ms')
  assert.ok(branches > 10000)
  assert.ok(mean < 0.05)
})

// A quota smaller than two records, denied access and interrupted closes are
// deterministic here. The browser check exercises the real filesystem and Wasm cook.
const a = 'a'.repeat(64), b = 'b'.repeat(64), c = 'c'.repeat(64), d = 'd'.repeat(64)
const blob = n => new Blob([new Uint8Array(n)])
test('quota, separate cook recipes, recency and orphan removal across restarts', async () => {
  const { storage } = opfsFixture()
  const store = new TileStore(storage)
  await store.remember(a, [a], true)
  await store.put(a, 'wire', blob(120))
  await store.put(b, 'wire', blob(120))
  await new Promise(r => setTimeout(r, 5))
  assert.equal((await store.read(a, 'wire')).byteLength, 120)
  await store.put(c, 'bayc2', blob(120))
  assert.equal(await store.read(b, 'wire'), null)
  assert.equal(await store.read(c, 'bayc3'), null)
  await store.put(b, 'wire', blob(351))
  assert.equal(await store.read(b, 'wire'), null)
  const next = new TileStore(storage)
  await next.remember(c, [c])
  await new Promise(r => setTimeout(r, 5))
  await next.remember(d, [d])
  assert.ok(await next.read(c, 'bayc2'))
  await next.remember(b, [b])
  assert.equal(await next.read(c, 'bayc2'), null)
  assert.ok(await next.read(a, 'wire'))
})
test('damaged metadata is rebuilt before another quota reservation', async () => {
  const { files, storage } = opfsFixture()
  const store = new TileStore(storage)
  await store.put(a, 'wire', blob(250))
  files.set('index', new Blob(['{']))
  files.set('places', new Blob(['{']))
  await store.put(b, 'wire', blob(150))
  assert.equal(await store.read(a, 'wire'), null)
  assert.ok(await store.read(b, 'wire'))
  await store.remember(c, [c])
  assert.equal(await store.read(b, 'wire'), null)
})
test('OPFS unavailable and denied both return misses without breaking delivery', async () => {
  for (const storage of [{}, { getDirectory: async () => { throw new Error('denied') } }]) {
    const store = new TileStore(storage)
    await store.put(a, 'wire', blob(100))
    assert.equal(await store.read(a, 'wire'), null)
  }
})

const shaHex = data => createHash('sha256').update(data).digest('hex')
const makeBayc = (version = BAYC_VERSION, bytes = BAYC_HEADER_BYTES + 32, magic = MAGIC_BAYC) => {
  const buf = new ArrayBuffer(bytes)
  const dv = new DataView(buf)
  if (bytes >= 4) dv.setUint32(0, magic, true)
  if (bytes >= 8) dv.setUint32(4, version, true)
  for (let i = 8; i < bytes; i++) dv.setUint8(i, (i * 37 + version) & 255)
  return buf
}
const makeStreetBay1 = (seed) => {
  const x = seed * 2500 + 1000, z = 1000
  const words = [0x31594142, 0, 0, 0, 10, 2, seed * 2500, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  const rods = [
    [x, 0, z, x, 96, z, 16, (46 << 8) | 6],
    [x, 89, z, x + 300, 89, z, 3, (14 << 8) | 12],
    [x + 50, 85, z, x + 55, 85, z, 12, (46 << 8) | 15],
  ]
  return new Uint8Array(new Int32Array([...words, 0, 0, 0x54534653, rods.length, ...rods.flat()]).buffer)
}

test('BAYC format constants in storage.ts stay pinned to core/src/bay/pack.rs', () => {
  const rust = readFileSync(new URL('../core/src/bay/pack.rs', import.meta.url), 'utf8')
  const magicMatch = rust.match(/const MAGIC_BAYC:\s*u32\s*=\s*0x([0-9a-fA-F_]+)/)
  const versionMatch = rust.match(/const BAYC_VERSION:\s*u32\s*=\s*(\d+)/)
  const headerWordsMatch = rust.match(/let head:\s*\[u32;\s*(\d+)\]/)
  assert.ok(magicMatch && versionMatch && headerWordsMatch, 'pack.rs must declare MAGIC_BAYC, BAYC_VERSION, and BAYC header words')
  assert.equal(MAGIC_BAYC, Number.parseInt(magicMatch[1].replaceAll('_', ''), 16))
  assert.equal(BAYC_VERSION, Number(versionMatch[1]))
  assert.equal(BAYC_HEADER_BYTES, Number(headerWordsMatch[1]) * 4)
  assert.equal(isCookedBay(makeBayc(BAYC_VERSION)), true)
  assert.equal(isCookedBay(makeBayc(2)), false, 'stale BAYC v2 must not pass isCookedBay')
  assert.equal(isCookedBay(makeBayc(BAYC_VERSION + 1)), false, 'future BAYC version must not pass isCookedBay')
  assert.equal(isCookedBay(makeBayc(BAYC_VERSION, 8)), false, 'truncated BAYC header must not pass isCookedBay')
  assert.equal(isCookedBay(makeBayc(BAYC_VERSION, BAYC_HEADER_BYTES, 0x31594142)), false, 'BAY1 magic must not pass isCookedBay')
})

test('cooked tile storage uses bayc3 keys, restores v3 with fixtures, and rejects stale v2, tampered, or foreign-build caches', async () => {
  const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevBackend = tileStore.backend
  const fx = opfsFixture(4 << 20)
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: async (_n, fn) => fn() } },
  })
  tileStore.backend = fx.storage
  try {
    const coreA = '1'.repeat(64), coreB = '2'.repeat(64)
    const tileHash = '3'.repeat(64)
    const bridgeA = Uint8Array.of(1, 2, 3, 4).buffer
    const bridgeB = Uint8Array.of(5, 6, 7, 8).buffer
    const restored = []
    let snapshotValue = JSON.stringify({ lamps: [['0_0', [10, 80, 10]]], wires: [], masts: [10, 0, 10, 96] })
    const fixtures = {
      snapshot: () => snapshotValue,
      restore: (tile, hash, json) => {
        const parsed = JSON.parse(json)
        if (!parsed || typeof parsed !== 'object') throw new TypeError('bad fixture json')
        restored.push([tile, hash, parsed])
      },
    }
    const mkStorage = (bridges, cookDigest, rules = 'rules') => createTileStorage(
      fixtures,
      { surveyedBridges: async () => bridges, rulesName: async () => rules },
      { cookDigest },
    )

    const sA = mkStorage(bridgeA, Promise.resolve(coreA))
    const fmtL0Strip = await sA.cookFormat(0, true)
    const fmtL0Keep = await sA.cookFormat(0, false)
    const fmtL1 = await sA.cookFormat(1, false)
    assert.ok(fmtL0Strip.startsWith(`bayc${BAYC_VERSION}-2-1-`) && fmtL0Strip.endsWith(`-${coreA}`), fmtL0Strip)
    assert.ok(fmtL0Keep.startsWith(`bayc${BAYC_VERSION}-2-0-`) && fmtL0Keep !== fmtL0Strip)
    assert.equal(fmtL1, `bayc${BAYC_VERSION}-2-0-coarse-rules-${coreA}`)

    // Unverified or missing cooker identity disables caching completely.
    for (const badDigest of [undefined, Promise.resolve(null), Promise.resolve(''), Promise.resolve('stock'), Promise.resolve('other')]) {
      assert.equal(await mkStorage(bridgeA, badDigest).cookFormat(0, true), '')
    }
    // What the place's rules leave of a tile is kept with it: other rules are another name, and none could be told is none.
    assert.notEqual(await mkStorage(bridgeA, Promise.resolve(coreA), 'others').cookFormat(1, false), fmtL1)
    assert.equal(await mkStorage(bridgeA, Promise.resolve(coreA), '').cookFormat(1, false), '')
    // Empty bridges buffer hashes identically to absent bridges.
    const fmtNone = await mkStorage(null, Promise.resolve(coreA)).cookFormat(0, true)
    const fmtEmpty = await mkStorage(new ArrayBuffer(0), Promise.resolve(coreA)).cookFormat(0, true)
    assert.equal(fmtEmpty, fmtNone)
    assert.notEqual(fmtNone, fmtL0Strip)

    const v3 = makeBayc(BAYC_VERSION, BAYC_HEADER_BYTES + 48)
    // Legacy bayc2-3-* entries in OPFS are never read by bayc3-* formats.
    const legacyKey = `bayc2-3-1-${await sha256(bridgeA)}-${coreA}`
    const packEnvelope = async (cooked, snap = snapshotValue) => {
      const payload = new Blob([new Uint32Array([cooked.byteLength]), cooked, snap])
      const sum = await sha256(await payload.arrayBuffer())
      return new Blob([sum, payload])
    }
    await tileStore.put(tileHash, legacyKey, await packEnvelope(makeBayc(2, BAYC_HEADER_BYTES + 48)))
    assert.equal(await sA.readCooked(tileHash, fmtL0Strip, '0/0_0'), null, 'stale bayc2 store key must miss')
    assert.equal(restored.length, 0)

    // saveCooked refuses stale v2, truncated payloads, empty format, or unowned fixture snapshots.
    await sA.saveCooked(tileHash, fmtL0Strip, '0/0_0', makeBayc(2))
    await sA.saveCooked(tileHash, fmtL0Strip, '0/0_0', makeBayc(BAYC_VERSION, 16))
    await sA.saveCooked(tileHash, '', '0/0_0', v3)
    snapshotValue = undefined
    await sA.saveCooked(tileHash, fmtL0Strip, '0/0_0', v3)
    assert.equal(await sA.readCooked(tileHash, fmtL0Strip, '0/0_0'), null)

    // Valid BAYC v3 save + restore round-trips exact bytes and fixtures, and detaches the OPFS read buffer (#2855).
    snapshotValue = JSON.stringify({ lamps: [['0_0', [10, 80, 10]]], wires: [], masts: [10, 0, 10, 96] })
    await sA.saveCooked(tileHash, fmtL0Strip, '0/0_0', v3)
    const origRead = tileStore.read.bind(tileStore)
    let readBuf = null
    tileStore.read = async (...args) => { readBuf = await origRead(...args); return readBuf }
    let hit
    try {
      hit = await sA.readCooked(tileHash, fmtL0Strip, '0/0_0')
    } finally {
      tileStore.read = origRead
    }
    assert.ok(hit instanceof ArrayBuffer)
    assert.equal(readBuf?.byteLength, 0, 'readCooked must detach its temporary OPFS read ArrayBuffer (#2855)')
    assert.deepEqual(new Uint8Array(hit), new Uint8Array(v3))
    assert.equal(restored.length, 1)
    assert.equal(restored[0][0], '0/0_0')
    assert.equal(restored[0][1], tileHash)

    // tileStore.setPendingLimit gates saveCooked / saveStored / saveStoredBlob before allocating Blobs (#2855).
    const { saveStoredBlob, takeVerifiedStoredBody } = await import('../page/stored.ts')
    const prevPendingLimit = tileStore.caps.pendingLimit
    try {
      tileStore.setPendingLimit(16)
      assert.equal(tileStore.canQueue(32), false)
      const gatedHash = shaHex('pending-gated')
      await sA.saveCooked(gatedHash, fmtL0Strip, '0/0_0', v3)
      assert.equal(await sA.readCooked(gatedHash, fmtL0Strip, '0/0_0'), null, 'saveCooked skips writes past pendingLimit')
      assert.equal(await saveStoredBlob(gatedHash, new Blob([new Uint8Array(64)])), false, 'saveStoredBlob respects pendingLimit')
      assert.equal(takeVerifiedStoredBody(new Response(new Uint8Array(4)), gatedHash), null, 'unregistered Response returns null from takeVerifiedStoredBody')
    } finally {
      tileStore.setPendingLimit(prevPendingLimit)
    }

    // Changing core.wasm, bridges.bin (L0), or stripWires invalidates the lookup.
    const sCoreB = mkStorage(bridgeA, Promise.resolve(coreB))
    const sBridgeB = mkStorage(bridgeB, Promise.resolve(coreA))
    assert.equal(await sCoreB.readCooked(tileHash, await sCoreB.cookFormat(0, true), '0/0_0'), null, 'different core digest must miss')
    assert.equal(await sBridgeB.readCooked(tileHash, await sBridgeB.cookFormat(0, true), '0/0_0'), null, 'different L0 bridges must miss')
    assert.equal(await sA.readCooked(tileHash, fmtL0Keep, '0/0_0'), null, 'different strip policy must miss')
    // Coarse L1/L2 ignores L0 bridge survey changes while staying bound to core.wasm digest.
    await sA.saveCooked(tileHash, fmtL1, '1/0_0', v3)
    assert.ok(await sBridgeB.readCooked(tileHash, await sBridgeB.cookFormat(1, false), '1/0_0'))
    assert.equal(await sCoreB.readCooked(tileHash, await sCoreB.cookFormat(1, false), '1/0_0'), null)

    // Even a validly SHA-256-signed BAYC v2, v4, wrong-magic, truncated, or corrupt-JSON entry under the v3 key is rejected.
    const restoredBefore = restored.length
    const badEntries = [
      ['v2', await packEnvelope(makeBayc(2, BAYC_HEADER_BYTES + 16))],
      ['v4', await packEnvelope(makeBayc(BAYC_VERSION + 1, BAYC_HEADER_BYTES + 16))],
      ['bay1', await packEnvelope(makeBayc(BAYC_VERSION, BAYC_HEADER_BYTES + 16, 0x31594142))],
      ['short', await packEnvelope(makeBayc(BAYC_VERSION, 16))],
      ['bad-json', await packEnvelope(v3, '{')],
    ]
    for (const [label, entry] of badEntries) {
      const h = shaHex(`bad-${label}`)
      await tileStore.put(h, fmtL0Strip, entry)
      assert.equal(await sA.readCooked(h, fmtL0Strip, '0/0_0'), null, `readCooked must reject ${label}`)
    }
    // Tampering with one byte inside a stored BAYC v3 entry trips the SHA-256 envelope guard.
    const rawStored = await tileStore.read(tileHash, fmtL0Strip)
    const tampered = new Uint8Array(rawStored.slice(0))
    tampered[tampered.length - 1] ^= 1
    const tamperHash = shaHex('tampered')
    await tileStore.put(tamperHash, fmtL0Strip, new Blob([tampered]))
    assert.equal(await sA.readCooked(tamperHash, fmtL0Strip, '0/0_0'), null, 'tampered envelope must be rejected')
    assert.equal(restored.length, restoredBefore, 'rejected entries must never restore fixtures')
  } finally {
    tileStore.backend = prevBackend
    if (origNav) Object.defineProperty(globalThis, 'navigator', origNav)
    else delete globalThis.navigator
  }
})

test('ordinary, rebuilt-rules, and local unhashed cities restore BAYC v3 caches and invalidate on tile or core changes', async () => {
  const orig = {
    document: globalThis.document,
    location: globalThis.location,
    fetch: globalThis.fetch,
    Worker: globalThis.Worker,
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    backend: tileStore.backend,
  }
  const fx = opfsFixture(8 << 20)
  const localMap = new Map()
  let cookSpawns = 0, cookJobs = 0, tileFetches = 0, local304s = 0
  const wasmA = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)
  const wasmB = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 0, 3, 2, 82, 51)
  const emptyBridges = new Uint8Array(Int32Array.of(0x47445242, 1, 0, 0, 0, 0).buffer)
  const survey = { ...sideFiles, 'bridges.bin': emptyBridges }
  const tileA = makeStreetBay1(1), tileB = makeStreetBay1(2), tileC = makeStreetBay1(3)
  const rulesBytes = Uint8Array.of(87, 82, 76, 49, 1, 0, 0, 0)
  const rulesHash = shaHex(rulesBytes)
  const waitSaved = async (hash) => {
    for (let i = 0; i < 50; i++) {
      if ([...fx.files.keys()].some(k => k.startsWith(`${hash}.bayc${BAYC_VERSION}-`))) break
      await new Promise(r => setTimeout(r, 5))
    }
    await tileStore.settled()
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { locks: { request: async (_n, fn) => fn() } },
  })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: k => localMap.get(k) ?? null,
      setItem: (k, v) => { localMap.set(k, String(v)) },
      removeItem: k => { localMap.delete(k) },
    },
  })
  tileStore.backend = fx.storage
  globalThis.Worker = class MockCookWorker {
    constructor() { cookSpawns++ }
    postMessage({ id, buf }) {
      if (!buf) return
      cookJobs++
      const cooked = makeBayc(BAYC_VERSION, BAYC_HEADER_BYTES + 24)
      // Tag the cooked payload with the first street-fixture x coord so tests verify exact tile identity.
      new DataView(cooked).setInt32(BAYC_HEADER_BYTES, new DataView(buf).getInt32(24, true), true)
      queueMicrotask(() => this.onmessage?.({ data: { id, cooked } }))
    }
    terminate() {}
  }

  try {
    const manifestOf = (tileBytes, buildings) => {
      const m = {
        version: 1, frame: '10n4250', names: {}, credits: [],
        levels: [
          { level: 0, size: 2500, gstep: 10, sea: [], tiles: { '1_0': { path: 'tiles/0/1_0.bay', bytes: tileBytes.byteLength, sha256: shaHex(tileBytes) } } },
          { level: 1, size: 10000, gstep: 20, sea: [], tiles: {} },
          { level: 2, size: 40000, gstep: 160, sea: [], tiles: {} },
        ],
        ...(buildings ? { buildings } : {}),
      }
      const json = JSON.stringify(m)
      const release = shaHex(json)
      return { json, release, pointer: { version: 1, release, manifest: `/releases/${release}/manifest.json`, ...(buildings ? { buildings: 1, rulesSha256: buildings.rulesSha256 } : {}) } }
    }
    const runReleasedVisit = async (tag, rel, tileBytes, wasmBytes, rulesBody = rulesBytes) => {
      cookSpawns = cookJobs = tileFetches = 0
      globalThis.location = new URL('http://localhost/?shared=1')
      const ground = { release: rel.release, pointer: '/current.json', arrive: null }
      globalThis.document = { getElementById: id => id === 'ground' ? { textContent: JSON.stringify(ground) } : null }
      globalThis.fetch = async (url) => {
        const u = new URL(String(url), 'http://localhost/')
        const p = u.pathname
        if (p.endsWith('/page/core.wasm')) return new Response(wasmBytes, { headers: { 'Content-Type': 'application/wasm' } })
        const input = survey[p.split('/').at(-1)]
        if (input) return new Response(input)
        if (p === '/current.json') return Response.json(rel.pointer)
        if (p === `/releases/${rel.release}/manifest.json`) return new Response(rel.json)
        if (p === `/releases/${rel.release}/tiles/0/1_0.bay`) { tileFetches++; return new Response(tileBytes) }
        if (p.endsWith('/bay/rules.bin') && u.searchParams.get('release') === rel.release) return new Response(rulesBody)
        return new Response(null, { status: 404 })
      }
      const bay = await import(`../page/bay.ts?cache-visit=${tag}`)
      await bay.compileCore('http://localhost/page/core.wasm')
      const got = await bay.tile(0, '1_0')
      await waitSaved(shaHex(tileBytes))
      return { bay, got, cookSpawns, cookJobs, tileFetches }
    }

    // 1. Ordinary city: cold cook persists BAYC v3 + fixtures; warm reload hits OPFS with 0 fetches and 0 cooks.
    const ordinary = manifestOf(tileA)
    const cold = await runReleasedVisit('ord-cold', ordinary, tileA, wasmA)
    assert.equal(isCookedBay(cold.got), true)
    assert.equal(cold.tileFetches, 1)
    assert.equal(cold.cookJobs, 1)
    assert.equal(cold.bay.tally.cookedHits, 0)
    assert.equal(cold.bay.streetLamps(3500, 1000, 500).length / 3, 1)

    const warm = await runReleasedVisit('ord-warm', ordinary, tileA, wasmA)
    assert.equal(isCookedBay(warm.got), true)
    assert.equal(warm.tileFetches, 0, 'warm ordinary visit skips tile download')
    assert.equal(warm.cookSpawns, 0, 'warm ordinary visit never spawns bay-cook')
    assert.equal(warm.bay.tally.cookedHits, 1)
    assert.equal(warm.bay.streetLamps(3500, 1000, 500).length / 3, 1, 'warm hit restores street lamps')

    // 2. Rebuilt city with required buildingRules: rules digest guard stays enforced while BAYC v3 restores cleanly,
    // and changing core.wasm or tile bytes invalidates the cooked cache.
    const rebuilt = (tile, core) => manifestOf(tile, {
      version: 1, source: ordinary.release, rulesSha256: rulesHash, coreSha256: shaHex(core), ...boundTo(survey, core),
    })
    const rebuiltSameTile = rebuilt(tileA, wasmA)
    const rebuiltHit = await runReleasedVisit('rebuilt-hit', rebuiltSameTile, tileA, wasmA)
    assert.equal(rebuiltHit.tileFetches, 0)
    assert.equal(rebuiltHit.cookSpawns, 0)
    assert.equal(rebuiltHit.bay.tally.cookedHits, 1)
    let rulesLoaded = 0
    const mockCore = () => ({
      memory: new WebAssembly.Memory({ initial: 1 }), bay_begin() {}, bay_room: () => 0,
      world_tunnel_load: () => 0, world_landmark_load: () => 0,
      world_rules_load() { rulesLoaded++; return 0 },
    })
    await rebuiltHit.bay.applyPlacePacks(mockCore())
    assert.equal(rulesLoaded, 1, 'rebuilt city still loads and verifies required building rules')

    const badRules = await runReleasedVisit('rebuilt-bad-rules', rebuiltSameTile, tileA, wasmA, Uint8Array.of(1, 2, 3))
    await assert.rejects(badRules.bay.applyPlacePacks(mockCore()), /do not match/, 'rebuilt city still rejects tampered rules')

    const rebuiltNewCore = await runReleasedVisit('rebuilt-new-core', rebuilt(tileA, wasmB), tileA, wasmB)
    assert.equal(rebuiltNewCore.bay.tally.cookedHits, 0, 'changed core.wasm invalidates cooked cache')
    assert.equal(rebuiltNewCore.cookJobs, 1, 'changed core.wasm recooks from cached wire bytes')
    assert.equal(rebuiltNewCore.tileFetches, 0, 'recook reuses OPFS wire bytes')

    const rebuiltNewTile = rebuilt(tileB, wasmB)
    const newTileRes = await runReleasedVisit('rebuilt-new-tile', rebuiltNewTile, tileB, wasmB)
    assert.equal(newTileRes.bay.tally.cookedHits, 0, 'changed tile hash never reuses another release tile cache')
    assert.equal(newTileRes.tileFetches, 1)
    assert.equal(newTileRes.cookJobs, 1)
    assert.equal(new DataView(newTileRes.got).getInt32(BAYC_HEADER_BYTES, true), 5000, 'restored bytes match rebuilt tile B')

    // 3. Local unhashed rebuilt city (?bay=1): 304 ETag revalidation hits BAYC v3; disk edit invalidates cleanly.
    let localTile = tileA
    const localIndex = { levels: [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 160 }], tiles: [[[1, 0]], [], []], squares: [] }
    const runLocalVisit = async (tag) => {
      cookSpawns = cookJobs = tileFetches = local304s = 0
      globalThis.location = new URL('http://localhost/?bay=1')
      globalThis.document = { getElementById: () => null }
      globalThis.fetch = async (url, init) => {
        const p = new URL(String(url), 'http://localhost/').pathname
        if (p.endsWith('/page/core.wasm')) return new Response(wasmB, { headers: { 'Content-Type': 'application/wasm' } })
        if (p.endsWith('/bay/bridges.bin')) return new Response(emptyBridges)
        if (p.endsWith('/bay/tiles/index.json')) return Response.json(localIndex)
        if (p.endsWith('/bay/tiles/0/1_0.bay')) {
          const etag = `"${shaHex(localTile).slice(0, 16)}"`
          if (init?.headers?.['If-None-Match'] === etag) { local304s++; return new Response(null, { status: 304, headers: { ETag: etag } }) }
          tileFetches++
          return new Response(localTile, { status: 200, headers: { ETag: etag } })
        }
        return new Response(null, { status: 404 })
      }
      const bay = await import(`../page/bay.ts?local-visit=${tag}`)
      await bay.compileCore('http://localhost/page/core.wasm')
      const got = await bay.tile(0, '1_0')
      await waitSaved(shaHex(localTile))
      return { bay, got, cookSpawns, cookJobs, tileFetches, local304s }
    }
    await tileStore.clear()
    localMap.clear()
    const lc0 = await runLocalVisit('local-cold')
    assert.equal(lc0.tileFetches, 1)
    assert.equal(lc0.cookJobs, 1)
    assert.equal(lc0.bay.tally.cookedHits, 0)

    const lc1 = await runLocalVisit('local-warm-304')
    assert.equal(lc1.local304s, 1)
    assert.equal(lc1.tileFetches, 0)
    assert.equal(lc1.cookSpawns, 0)
    assert.equal(lc1.bay.tally.cookedHits, 1)
    assert.equal(lc1.bay.tally.localRevalidated, 1)

    localTile = tileC
    const lc2 = await runLocalVisit('local-edited')
    assert.equal(lc2.tileFetches, 1)
    assert.equal(lc2.cookJobs, 1)
    assert.equal(lc2.bay.tally.cookedHits, 0)
    assert.equal(new DataView(lc2.got).getInt32(BAYC_HEADER_BYTES, true), 7500)
  } finally {
    tileStore.backend = orig.backend
    if (orig.document === undefined) delete globalThis.document; else globalThis.document = orig.document
    if (orig.location === undefined) delete globalThis.location; else globalThis.location = orig.location
    globalThis.fetch = orig.fetch
    if (orig.Worker === undefined) delete globalThis.Worker; else globalThis.Worker = orig.Worker
    if (orig.localStorage) Object.defineProperty(globalThis, 'localStorage', orig.localStorage)
    else delete globalThis.localStorage
    if (orig.navigator) Object.defineProperty(globalThis, 'navigator', orig.navigator)
    else delete globalThis.navigator
  }
})

test('live World maintains >= 40 m L0 reach across box shifts at 150 mph', async () => {
  const { simulateStream } = await import('./stream-sim.mjs')
  const predictor = new RoadGraphStreamPredictor()
  const run = await simulateStream({ speed: 150 * 0.44704, fps: 60, seconds: 5, makeMs: [8],
    hintAt: (x,z,hx,hz) => predictor.predict(null, { ...input, x:x/10, z:z/10, vx:hx*67, vz:hz*67 }),
  })
  console.log('minimum L0 reach', run.ahead[0].minM, 'm; wasted', run.wastedPct, '%')
  assert.ok(run.ahead[0].minM >= 40)
  assert.ok(run.wastedPct < 5)
})

test('small phone boxes keep their forward bias when the predictor is active', async () => {
  const { simulateStream } = await import('./stream-sim.mjs')
  const predictor = new RoadGraphStreamPredictor()
  const options = { speed: 67, fps: 60, seconds: 4, grid: [8, 8, 8], workers: 2, makeMs: [4] }
  const base = await simulateStream(options)
  const predicted = await simulateStream({ ...options,
    hintAt: (x, z, hx, hz) => predictor.predict(null, { ...input, x: x / 10, z: z / 10, vx: hx * 67, vz: hz * 67 }),
  })
  for (const level of [0, 1]) {
    const before = base.ahead[level].p50M, after = predicted.ahead[level].p50M
    assert.ok(after >= before, `L${level} median reach fell from ${before} to ${after} m`)
  }
})
