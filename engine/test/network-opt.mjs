// Network optimization checks (#82): verifies VXPK pack encoding/decoding & bounds validation, built release pack
// integrity (byte-for-byte + SHA-256 against the untouched manifest pin), embedded Bay metadata, content-hashed
// immutable JS/WASM/CSS bundles with zero unresolved asset tokens, and deploy/_headers immutable + CSP rules.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { carsPackFetch, carsPackUrlFor, readPackedJson, setPackBudget, squarePackName, unpack } from '../page/pack.ts'
import { installWebKitResponse } from './webkit-response.mjs'

const here = dirname(dirname(fileURLToPath(import.meta.url)))
const repo = dirname(here)
const sha = (buf) => createHash('sha256').update(buf).digest('hex')

let passed = 0
const check = async (name, fn) => { await fn(); console.log(`  ok  ${name}`); passed++ }

// 1. VXPK pack reader unit checks
await check('pack.ts unpack round-trips valid VXPK buffers and isolates member slices', () => {
  const a = Buffer.from('hello world'), b = Buffer.from([1, 2, 3, 4, 5])
  const head = Buffer.from(JSON.stringify({ 'a.txt': [0, a.length], 'b.bin': [a.length, b.length] }))
  const lead = Buffer.alloc(8)
  lead.write('VXPK', 0, 'latin1')
  lead.writeUInt32LE(head.length, 4)
  const buf = Buffer.concat([lead, head, a, b])
  const map = unpack(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
  assert.equal(map.size, 2)
  assert.equal(Buffer.from(map.get('a.txt')).toString('utf8'), 'hello world')
  assert.deepEqual([...map.get('b.bin')], [1, 2, 3, 4, 5])
})

await check('pack.ts unpack rejects bad magic, truncated header, and out-of-range member offsets', () => {
  assert.throws(() => unpack(new Uint8Array([0, 1, 2, 3, 0, 0, 0, 0])), /not a VXPK pack/)
  const trunc = Buffer.alloc(8)
  trunc.write('VXPK', 0, 'latin1')
  trunc.writeUInt32LE(999, 4)
  assert.throws(() => unpack(new Uint8Array(trunc)), /truncated/)
  const badHead = Buffer.from(JSON.stringify({ 'x': [0, 50] }))
  const badLead = Buffer.alloc(8)
  badLead.write('VXPK', 0, 'latin1')
  badLead.writeUInt32LE(badHead.length, 4)
  const oob = Buffer.concat([badLead, badHead, Buffer.from('short')])
  assert.throws(() => unpack(new Uint8Array(oob)), /out of range/)
})

await check('pack.ts squarePackName maps UTM squares into 4 km buckets cleanly', () => {
  assert.equal(squarePackName('life', '551.7_4183.5', 4), 'life-137_1045.pack')
  assert.equal(squarePackName('names', '552.0_4184.0', 4), 'names-138_1046.pack')
  assert.equal(squarePackName('life', 'bad', 4), null)
})

const buildVxpk = (entries) => {
  const dir = {}
  let at = 0
  for (const [name, bytes] of entries) { dir[name] = [at, bytes.length]; at += bytes.length }
  const head = Buffer.from(JSON.stringify(dir)), lead = Buffer.alloc(8)
  lead.write('VXPK', 0, 'latin1')
  lead.writeUInt32LE(head.length, 4)
  return Buffer.concat([lead, head, ...entries.map(([, b]) => b)])
}

await check('pack.ts carsPackFetch serves packed .hms/.png/.json without re-fetching, isolates aborts, and keeps active packs under tight budgets', async () => {
  const carsBase = 'https://example.test/releases/abc123/cars/'
  const packs = { dir: 'packs/', cars: 'packs/cars.pack' }
  const expectedPackUrl = 'https://example.test/releases/abc123/packs/cars.pack'
  assert.equal(carsPackUrlFor(carsBase, packs), expectedPackUrl)
  assert.equal(carsPackUrlFor(carsBase, null), null)

  const hmsBytes = Buffer.from('HMS1-fake-mesh-payload')
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])
  const jsonBytes = Buffer.from(JSON.stringify({ id: 'patrol', heroMesh: { url: 'a.hms' } }))
  const carsPack = buildVxpk([
    ['cars/a.hms', hmsBytes],
    ['cars/b.png', pngBytes],
    ['cars/patrol.json', jsonBytes],
  ])
  const otherPack = buildVxpk([['life/index.json', Buffer.from('{}')]])

  const origFetch = globalThis.fetch
  const fetched = []
  let releaseCarsPack
  const carsPackGate = new Promise((r) => { releaseCarsPack = r })
  globalThis.fetch = async (url) => {
    const href = String(url)
    fetched.push(href)
    if (href === expectedPackUrl) {
      await carsPackGate
      return new Response(carsPack, { status: 200 })
    }
    if (href === 'https://example.test/releases/abc123/packs/other.pack') {
      return new Response(otherPack, { status: 200 })
    }
    return new Response(null, { status: 404 })
  }

  const fallbackCalls = []
  const fallback = async (url) => {
    fallbackCalls.push(String(url))
    return new Response('fallback-body', { status: 200 })
  }

  // Read as an iPhone reads them: WebKit's Response keeps the member's bytes rather than copying them, so a member
  // whose bytes are detached once the Response is made comes back empty there (2026-12-11, webkit-response.mjs).
  const restoreResponse = installWebKitResponse()
  try {
    // Budget of 2 packs: first verify packed reads, abort isolation, and Valet reuse stay cached.
    setPackBudget(2, 1 << 20)
    const getCar = carsPackFetch(carsBase, packs, fallback)

    const aborted = new AbortController()
    const abortedReq = getCar(`${carsBase}a.hms`, { signal: aborted.signal })
    const hmsReq = getCar(`${carsBase}a.hms`)
    const pngReq = getCar(`${carsBase}b.png`)
    const jsonReq = readPackedJson(expectedPackUrl, 'cars/patrol.json')
    const otherReq = readPackedJson('https://example.test/releases/abc123/packs/other.pack', 'life/index.json')

    aborted.abort(new DOMException('cancelled', 'AbortError'))
    await assert.rejects(abortedReq, /cancelled|AbortError/)

    releaseCarsPack()
    const [hmsRes, pngRes, jsonDoc, otherDoc] = await Promise.all([hmsReq, pngReq, jsonReq, otherReq])
    assert.equal(hmsRes.ok, true)
    assert.equal(hmsRes.headers.get('content-type'), 'application/octet-stream')
    assert.deepEqual(Buffer.from(await hmsRes.arrayBuffer()), hmsBytes)
    assert.equal(pngRes.headers.get('content-type'), 'image/png')
    assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), pngBytes)
    assert.equal(jsonDoc?.id, 'patrol')
    assert.deepEqual(otherDoc, {})

    // Late abort after cached read resolves must reject with AbortError, never return an empty 200 Response.
    const lateAbort = new AbortController()
    const lateReq = getCar(`${carsBase}a.hms`, { signal: lateAbort.signal })
    lateAbort.abort(new DOMException('late-cancel', 'AbortError'))
    await assert.rejects(lateReq, /late-cancel|AbortError/)

    // Second read of packed JSON through carsPackFetch reuses the cached pack with zero extra fetches.
    const valetRes = await getCar(`${carsBase}patrol.json`)
    assert.equal(valetRes.headers.get('content-type'), 'application/json')
    assert.equal((await valetRes.json()).id, 'patrol')

    // Exactly one plain fetch of cars.pack (no duplicate pack fetches, zero fallback calls for packed members).
    const packFetches = fetched.filter((u) => u === expectedPackUrl || u === `${expectedPackUrl}.br`)
    assert.equal(packFetches.filter((u) => u === expectedPackUrl).length, 1, `cars.pack fetched once (${JSON.stringify(packFetches)})`)
    assert.equal(fallbackCalls.length, 0, 'packed car members never hit fallback')

    // Missing member, external folder, query string, and non-GET fall back cleanly.
    await getCar(`${carsBase}missing.hms`)
    await getCar('https://example.test/sf/kept/saloon.json')
    await getCar(`${carsBase}a.hms?v=2`)
    await getCar(`${carsBase}a.hms`, { method: 'HEAD' })
    assert.deepEqual(fallbackCalls, [
      `${carsBase}missing.hms`,
      'https://example.test/sf/kept/saloon.json',
      `${carsBase}a.hms?v=2`,
      `${carsBase}a.hms`,
    ])
  } finally {
    restoreResponse()
    globalThis.fetch = origFetch
    setPackBudget(24, 128 << 20)
  }
})

await check('pack.ts evictPacks keeps a pack with active readers in cache when another pack exceeds maxCachedPacks', async () => {
  const carsBase = 'https://example.test/releases/active1/cars/'
  const packs = { dir: 'packs/', cars: 'packs/cars.pack' }
  const carsPackUrl = 'https://example.test/releases/active1/packs/cars.pack'
  const otherPackUrl = 'https://example.test/releases/active1/packs/other.pack'
  const carsPack = buildVxpk([['cars/a.hms', Buffer.from('active-reader-mesh')]])
  const otherPack = buildVxpk([['life/index.json', Buffer.from('{"ok":true}')]])
  const origFetch = globalThis.fetch
  const fetched = []
  let releaseCars
  const carsGate = new Promise((r) => { releaseCars = r })
  globalThis.fetch = async (url) => {
    const href = String(url)
    fetched.push(href)
    if (href === carsPackUrl) {
      await carsGate
      return new Response(carsPack, { status: 200 })
    }
    if (href === otherPackUrl) return new Response(otherPack, { status: 200 })
    return new Response(null, { status: 404 })
  }
  const fallback = async () => { throw new Error('unexpected fallback') }
  try {
    // Pack count cap of 1 forces evictPacks() as soon as otherPack enters while carsPack has readers > 0.
    setPackBudget(1, 1 << 20)
    const getCar = carsPackFetch(carsBase, packs, fallback)
    const activeRead = getCar(`${carsBase}a.hms`)
    const otherDoc = await readPackedJson(otherPackUrl, 'life/index.json')
    assert.equal(otherDoc?.ok, true)
    // cars.pack must still be cached (not evicted mid-read), so a second concurrent reader reuses the same fetch.
    const secondRead = getCar(`${carsBase}a.hms`)
    releaseCars()
    const [r1, r2] = await Promise.all([activeRead, secondRead])
    assert.equal(await r1.text(), 'active-reader-mesh')
    assert.equal(await r2.text(), 'active-reader-mesh')
    assert.equal(fetched.filter((u) => u === carsPackUrl).length, 1, 'active cars.pack was not evicted mid-read')
  } finally {
    globalThis.fetch = origFetch
    setPackBudget(24, 128 << 20)
  }
})

await check('pack.ts carsPackFetch falls back to single-member fetch once a pack is evicted under phone budget instead of re-fetching the pack', async () => {
  const carsBase = 'https://example.test/releases/phone1/cars/'
  const packs = { dir: 'packs/', cars: 'packs/cars.pack' }
  const carsPackUrl = 'https://example.test/releases/phone1/packs/cars.pack'
  const lifePackUrl = 'https://example.test/releases/phone1/packs/life-0_0.pack'
  const bigCars = buildVxpk([
    ['cars/index.json', Buffer.from(JSON.stringify({ cars: [{ id: 'patrol' }] }))],
    ['cars/c.hms', Buffer.alloc(900 * 1024, 0x42)],
  ])
  const bigLife = buildVxpk([['life/index.json', Buffer.alloc(600 * 1024, 0x20)]])
  const origFetch = globalThis.fetch
  const fetched = []
  globalThis.fetch = async (url) => {
    const href = String(url)
    fetched.push(href)
    if (href === carsPackUrl) return new Response(bigCars, { status: 200 })
    if (href === lifePackUrl) return new Response(bigLife, { status: 200 })
    return new Response(null, { status: 404 })
  }
  const fallbackCalls = []
  const fallback = async (url) => {
    fallbackCalls.push(String(url))
    return new Response(Buffer.from('single-hms'), { status: 200 })
  }
  try {
    // 1 MiB cap: bigCars (~900 KiB) + bigLife (~600 KiB) exceeds budget, evicting cars.pack once idle.
    setPackBudget(8, 1 << 20)
    const getCar = carsPackFetch(carsBase, packs, fallback)
    const idx = await readPackedJson(carsPackUrl, 'cars/index.json')
    assert.equal(idx?.cars?.[0]?.id, 'patrol')
    // Load life pack, pushing total over 1 MiB and evicting idle cars.pack.
    await readPackedJson(lifePackUrl, 'life/index.json')
    // Lazy mesh fetch after eviction must NOT re-download cars.pack; it falls back to fetching only c.hms.
    const lazyRes = await getCar(`${carsBase}c.hms`)
    assert.equal(await lazyRes.text(), 'single-hms')
    assert.equal(fetched.filter((u) => u === carsPackUrl).length, 1, 'cars.pack is never re-downloaded after eviction')
    assert.deepEqual(fallbackCalls, [`${carsBase}c.hms`])
  } finally {
    globalThis.fetch = origFetch
    setPackBudget(24, 128 << 20)
  }
})

// 2. Built dist-sf verification (when built)
const dist = join(here, 'dist-sf')
if (existsSync(join(dist, 'sf', 'index.html'))) {
  const html = readFileSync(join(dist, 'sf', 'index.html'), 'utf8')
  const realmMatch = html.match(/<script type="application\/json" id="realm">([\s\S]*?)<\/script>/)
  assert.ok(realmMatch, 'realm JSON tag present in sf/index.html')
  const realm = JSON.parse(realmMatch[1])

  await check('sf/build.mjs embeds bay.heroes and bay.marksSquares in the page record', () => {
    assert.ok(Array.isArray(realm.bay?.heroes) && realm.bay.heroes.length > 0)
    assert.equal(typeof realm.bay?.marksSquares, 'string')
    const decoded = Buffer.from(realm.bay.marksSquares, 'base64')
    assert.equal(decoded.subarray(0, 4).toString('latin1'), 'MARK')
  })

  await check('sf/build.mjs emits content-hashed immutable bundles under assets/ with zero unresolved tokens', () => {
    const mainMatch = html.match(/src="\.\.\/assets\/(main-[0-9a-f]{8}\.js)"/)
    assert.ok(mainMatch, 'index.html loads content-hashed ../assets/main-<hash>.js')
    const assetDir = join(dist, 'assets')
    const files = readdirSync(assetDir)
    assert.ok(files.some((f) => /^core-[0-9a-f]{8}\.wasm$/.test(f)), 'hashed core.wasm present')
    assert.ok(files.some((f) => /^dsp-[0-9a-f]{8}\.js$/.test(f)), 'hashed AudioWorklet dsp bundle present')
    assert.ok(files.some((f) => /^worker-[0-9a-f]{8}\.js$/.test(f)), 'hashed worker bundle present')
    assert.ok(files.some((f) => /^mover-[0-9a-f]{8}\.js$/.test(f)), 'hashed mover bundle present')
    assert.ok(files.some((f) => /^kit-[0-9a-f]{8}\.js$/.test(f)), 'hashed kit bundle present')
    for (const f of files.filter((x) => x.endsWith('.js'))) {
      const text = readFileSync(join(assetDir, f), 'utf8')
      assert.equal(text.includes('__VW_ASSET_'), false, `${f} has no unresolved asset tokens`)
      assert.match(f, /^.+-[0-9a-f]{8}\.js$/, `${f} has an 8-hex content hash`)
      for (const [, ref] of text.matchAll(/["'`]\.\/([a-zA-Z0-9_.-]+-[0-9a-f]{8}\.(?:js|wasm))(?=["'`?$])/g)) {
        assert.ok(files.includes(ref), `${f} references existing asset ./${ref}`)
      }
    }
  })

  await check('sf/build.mjs writes verified VXPK release packs without mutating manifest.json', () => {
    const pointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
    const manifestPath = join(dist, 'sf', pointer.manifest)
    const manifestBytes = readFileSync(manifestPath)
    assert.equal(sha(manifestBytes), pointer.release, 'manifest SHA-256 still matches pinned release')
    const manifest = JSON.parse(manifestBytes.toString('utf8'))
    const relDir = dirname(manifestPath)
    assert.equal(realm.packs?.landing, 'packs/landing.pack')
    assert.equal(realm.packs?.far0, 4)
    const landingBuf = readFileSync(join(relDir, 'packs', 'landing.pack'))
    const landingMap = unpack(new Uint8Array(landingBuf.buffer, landingBuf.byteOffset, landingBuf.byteLength))
    const landingTiles = Object.values(manifest.far.landing.tiles)
    assert.equal(landingMap.size, landingTiles.length, 'landing.pack contains every landing tile')
    for (const rec of landingTiles) {
      const slice = landingMap.get(rec.path)
      assert.ok(slice, `landing.pack contains ${rec.path}`)
      assert.equal(slice.byteLength, rec.bytes)
      assert.equal(sha(slice), rec.sha256)
    }
    const carsBuf = readFileSync(join(relDir, 'packs', 'cars.pack'))
    const carsMap = unpack(new Uint8Array(carsBuf.buffer, carsBuf.byteOffset, carsBuf.byteLength))
    assert.ok(carsMap.has('cars/index.json'), 'cars.pack contains cars/index.json')
    for (const rec of Object.values(manifest.cars.objects)) {
      const streamed = /\.(bin|vlod|glb)$/.test(rec.path)
      if (streamed) assert.ok(!carsMap.has(rec.path), `${rec.path} streams separately from cars.pack`)
      const data = streamed ? readFileSync(join(relDir, rec.path)) : carsMap.get(rec.path)
      assert.ok(data && data.byteLength === rec.bytes && sha(data) === rec.sha256, `verified ${rec.path}`)
    }
  })

  if (realm.sculpted?.some(car => car.lods)) await check('sculpted L1-L4 URLs match the built files and offline inventory', () => {
    const { offline } = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
    for (const { id, lods } of realm.sculpted) {
      if (lods === undefined) continue
      assert.equal(lods.length, 4)
      for (const [i, label] of ['traffic', 'L2', 'L3', 'L4'].entries()) {
        const path = `sculpted/${id}_${label}.glb`
        const data = readFileSync(join(dist, 'sf', path))
        const sha256 = sha(data), bytes = data.length
        assert.deepEqual(lods[i], { url: `${path}?v=${sha256.slice(0, 12)}`, sha256, bytes })
        assert.ok(offline.objects.some(obj => obj.path === path && obj.sha256 === sha256 && obj.bytes === bytes), path)
      }
    }
  })
}

const distWorldHeaders = join(repo, 'services', 'deploy', 'dist-world', '_headers')
if (existsSync(distWorldHeaders)) {
  await check('deploy/dist-world/_headers sets immutable cache for /assets/* and strict SHA-256 CSP', () => {
    const h = readFileSync(distWorldHeaders, 'utf8')
    assert.match(h, /\/assets\/\*\n {2}Cache-Control: public, max-age=31536000, immutable/)
    assert.match(h, /\/kit\/voxelmorphism-\*\.css\n {2}Cache-Control: public, max-age=31536000, immutable/)
    const scriptSrc = h.match(/script-src [^;\n]+/)?.[0] ?? ''
    assert.ok(scriptSrc.includes("'sha256-"), 'script-src uses SHA-256 hashes')
    assert.equal(scriptSrc.includes('unsafe-inline'), false, 'script-src forbids unsafe-inline')
  })
}

console.log(`\n${passed} network optimization checks passed.`)
