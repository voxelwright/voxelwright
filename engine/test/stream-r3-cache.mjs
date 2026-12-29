// Two different release URLs on one real Chrome origin. Count actual tile requests, including
// Brotli copies. Each reload loses every in-memory table, the cook worker and its Wasm instance.
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, constants } from 'node:zlib'
import { bundlePage } from '../sf/bundle.mjs'
import { junctionsFor } from '../sf/junctions.mjs'
import { pilotDirectory } from '../serve/studio.mjs'
import { here, start } from './kit.mjs'

const dir = pilotDirectory(here, 'tiles')
const source = JSON.parse(readFileSync(join(dir, 'manifest.json')))
const records = Object.entries(source.levels[0].tiles).slice(0, 21)
const bodies = new Map(records.map(([,r]) => [r.path, brotliCompressSync(readFileSync(join(dir, r.path)), { params: { [constants.BROTLI_PARAM_QUALITY]: 2 } })]))
const { url, page, check, failures, finish } = await start()
const out = mkdtempSync(join(tmpdir(), 'vw-offline-'))
try {
  const p = await page()
  let downloads = 0, cooks = 0, current, json, entries
  p.on('worker', w => { if (w.url().includes('bay-cook')) cooks++ })
  await p.route('**/cache-test', r => r.fulfill({ contentType: 'text/html', body:
    '<script type="application/json" id="realm">' + JSON.stringify({ release: '/current.json', world: { bay: '1' } }) + '</script>' }))
  await p.route('**/current.json', r => r.fulfill({ json: current }))
  await p.route('**/releases/**', r => {
    const path = new URL(r.request().url()).pathname.split('/').slice(3).join('/')
    if (path === 'manifest.json.br') return r.fulfill({ body: brotliCompressSync(json) })
    if (path === 'manifest.json') return r.fulfill({ body: json })
    downloads++
    const body = bodies.get(path.replace(/\.br$/, ''))
    if (!body) return r.fulfill({ status: 404 })
    return r.fulfill({ body: path.endsWith('.br') ? body : readFileSync(join(dir, path)) })
  })
  for (const visit of [0, 1, 2, 3]) {
    // A valid empty custom section changes the cooker identity without touching a tile.
    if (visit === 3) await p.route('**/page/core.wasm', route => route.fulfill({
      contentType: 'application/wasm',
      body: Buffer.concat([readFileSync(join(here, 'page/core.wasm')), Buffer.from([0, 3, 2, 82, 51])]),
    }))
    downloads = cooks = 0
    entries = records.slice(visit ? 1 : 0, visit ? 21 : 20)
    json = JSON.stringify({ version: 1, frame: source.frame, names: {}, credits: [], levels: [
      { ...source.levels[0], tiles: Object.fromEntries(entries), sea: [] },
    ] })
    const release = createHash('sha256').update(json).digest('hex')
    current = { version: 1, release, manifest: '/releases/' + release + '/manifest.json' }
    await p.goto(url + '/cache-test')
    const tally = await p.evaluate(async ({ keys, expected }) => {
      const b = await import('/page/bay.ts')
      await b.compileCore(location.origin + '/page/core.wasm')
      for (const k of keys) {
        const bytes = await b.tile(0, k)
        if (new DataView(bytes).getUint32(0, true) !== 0x43594142) throw new Error('uncooked ' + k)
      }
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('vw-tiles-v1', { create: true })
      for (let i = 0; i < 100; i++) {
        let complete = 0
        for await (const [name, handle] of root.entries()) {
          if (name.includes('.bayc') && (await handle.getFile().catch(() => null))?.size > 76) complete++
        }
        if (complete >= expected) {
          await (await import('/page/tile-store.ts')).tileStore.settled()
          return b.tally
        }
        await new Promise(r => setTimeout(r, 50))
      }
      throw new Error('cooked writes did not settle')
    }, { keys: entries.map(([k]) => k), expected: [20, 21, 21, 41][visit] })
    console.log({ visit, downloads, cooks, cookedHits: tally.cookedHits })
    check(downloads === [20,1,0,0][visit], 'only changed hashes downloaded on visit ' + visit)
    check(tally.cookedHits === [0,19,20,0][visit], 'cooked tile hits on visit ' + visit)
    if (visit === 3) check(cooks > 0, 'changed Wasm recooks from cached wire bytes')
    if (visit === 2) check(!cooks, 'warm session never started bay-cook')
  }
  // A real square, transit routes, a mesh car and the folded city graph. Only the release
  // and Bay asset servers go away. Each visit gets a fresh page, JS heap and empty Cache Storage.
  const city = await page()
  const bundle = await bundlePage({ root: here, out, extra: { offline: 'page/offline.ts' }, fail: why => { throw new Error(why) } })
  // Run the shipped entry and junction worker. Substitute only the renderer at the point
  // it would start the game, then drive the readers directly without a GPU.
  await city.route('**/assets/*', route => {
    const file = new URL(route.request().url()).pathname.split('/').pop()
    if (file === bundle.entryFiles.main) return route.fulfill({ contentType: 'text/javascript', body: 'globalThis.started = true' })
    return route.fulfill({ path: join(out, 'assets', file) })
  })
  const square = '551.7_4183.5'
  const hash = data => createHash('sha256').update(data).digest('hex')
  const graph = junctionsFor(dir).bytes
  function release(street) {
    const files = new Map(), sizes = {}
    const put = (path, bytes) => {
      const sha256 = hash(bytes)
      const wire = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 2 } })
      files.set(path, wire)
      sizes[sha256] = wire.length
      return { path, sha256, bytes: bytes.length }
    }
    const library = (folder, names) => {
      const index = JSON.parse(readFileSync(join(dir, folder, 'index.json')))
      if (folder === 'life') index.life = { [square]: index.life[square] }
      else index.cars = index.cars.filter(car => car.id === 'patrol')
      return {
        index: put(folder + '/index.json', Buffer.from(JSON.stringify(index))),
        objects: Object.fromEntries(names.map(name => {
          const path = folder + '/' + name
          return [name, put(path, readFileSync(join(dir, path)))]
        })),
      }
    }
    const names = JSON.parse(readFileSync(join(dir, source.names[square].path)))
    names.names[0] = street
    const car = JSON.parse(readFileSync(join(dir, 'cars/patrol.json')))
    const manifest = { version: 1, frame: source.frame, credits: [], levels: [], names: {
      [square]: put(source.names[square].path, Buffer.from(JSON.stringify(names))),
    }, life: library('life', [square + '.json', 'transit.json']), cars: library('cars', ['patrol.json', car.heroMesh.url]) }
    const json = Buffer.from(JSON.stringify(manifest))
    const pin = put('manifest.json', json)
    const junctions = put('bay/junctions.bin', graph)
    const objects = [{ ...junctions, wire: sizes[junctions.sha256] }]
    for (const [path, file] of [['page/valet/scooter.json', 'page/valet/scooter.json'], ['races/sf-courses.json', 'sf/races/sf-courses.json']]) {
      const bytes = readFileSync(join(here, file))
      files.set(path, bytes)
      objects.push({ path, sha256: hash(bytes), bytes: bytes.length, wire: bytes.length })
    }
    const offline = { manifestBytes: json.length, wire: sizes[pin.sha256], objects }
    const pointer = { version: 1, release: pin.sha256, manifest: 'releases/' + pin.sha256 + '/manifest.json', offline }
    return { pointer, files, json, wire: { version: 1, sizes } }
  }
  const one = release('First St'), two = release('Second St')
  let active = one, offline = false
  const calls = []
  await city.route('**/city-test', route => route.fulfill({ contentType: 'text/html', body:
    '<script type="application/json" id="realm">' + JSON.stringify({ id: 'sf', world: { bay: '1' }, release: '/current.json',
      pinned: active.pointer, street: {}, packs: { cars: 'packs/cars.pack', names: 4, life: 4 } }) + '</script>' }))
  // Only the city data origin goes offline. The test still serves the page's code, including /page/bay/*.ts.
  await city.route(u => /^\/(current\.json$|releases\/|bay\/|page\/valet\/|races\/)/.test(u.pathname), route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/(releases\/[a-f0-9]+\/)?/, '')
    if (offline) { if (path !== 'current.json') calls.push(path); return route.abort() }
    if (path === 'current.json') return route.fulfill({ json: active.pointer })
    if (path === 'manifest.json') return route.fulfill({ body: active.json })
    if (path === 'wire.json') return route.fulfill({ json: active.wire })
    calls.push(path)
    const body = active.files.get(path.replace(/\.br$/, ''))
    return body ? route.fulfill({ body }) : route.fulfill({ status: 404 })
  })
  const install = async pause => {
    offline = false
    await city.goto(url + '/city-test')
    calls.length = 0
    return city.evaluate(async pause => {
      const { OfflinePlace } = await import('/page/offline.ts')
      const { fetchWireCopy } = await import('/page/stored.ts')
      const staged = Promise.withResolvers()
      const place = new OfflinePlace({ id: 'sf', name: 'SF', pointer: new URL('/current.json', location.href) }, {
        tier: 'phone', fetchCopy: async (...args) => {
          if (pause && String(args[0]).endsWith('manifest.json')) {
            await staged.promise
            place.pause()
            throw new Error('interrupted')
          }
          try { return await fetchWireCopy(...args) } finally { staged.resolve() }
        },
      })
      await place.download()
      return place.snapshot
    }, pause)
  }
  const visit = async (expected, street) => {
    await city.evaluate(async () => Promise.all((await caches.keys()).map(k => caches.delete(k))))
    offline = true
    calls.length = 0
    await city.goto(url + '/city-test')
    const got = await city.evaluate(async ({ start, worker }) => {
      await import(start)
      if (!globalThis.started) throw new Error('city entry did not run')
      const bay = await import('/page/bay.ts')
      const { LOCAL } = await import('/page/local.ts')
      const { createWalkGraph } = await import('/sf-walks.mjs')
      const { carsPackFetch } = await import('/page/pack.ts')
      const { fetchStored } = await import('/page/stored.ts')
      const { loadJunctionRouter } = await import('/page/junction-graph.ts')
      const source = await bay.where()
      const n = source.names[0]
      const names = await bay.loadNames(n.url, n.square, source.manifest)
      const life = async file => (await fetchStored(new URL(file, new URL(LOCAL.street.life, location.href)))).json()
      const index = await life('index.json')
      const traffic = await life(index.life[n.square].path)
      const transit = await life(index.transit.path)
      const graph = createWalkGraph()
      graph.addSquare(n.square, traffic)
      const car = carsPackFetch(LOCAL.street.cars, LOCAL.packs)
      const asset = file => car(new URL(file, new URL(LOCAL.street.cars, location.href)).href)
      const fleet = await (await asset('index.json')).json()
      const model = await (await asset(fleet.cars[0].path)).json()
      const mesh = await (await asset(model.heroMesh.url)).arrayBuffer()
      const { valetAsset } = await import('/page/valet-assets.ts')
      const scooter = await (await fetch(valetAsset('scooter.json'))).json()
      const races = await (await fetch('/races/sf-courses.json')).json()
      let fromWorker = false
      const router = await loadJunctionRouter(bay.bayFile('junctions.bin'), { landmarks: 0 }, () => {
        const w = new Worker(worker, { type: 'module' })
        w.addEventListener('message', () => { fromWorker = true })
        return w
      })
      const g = router.graph
      const core = g.edgeFrom.filter((_, e) => router.inCore(e))
      const route = router.route(core[0], core[Math.floor(core.length / 2)], 'commuter', new Int32Array(512))
      return { release: source.release, name: names?.names[0], roads: traffic.roads.length, residents: graph.residentCount,
        transit: transit.routes.length, fleet: fleet.cars.length, mesh: mesh.byteLength, route, fromWorker, scooter: scooter.name, races: Object.keys(races).length }
    }, { start: bundle.mainScriptHref, worker: '/assets/' + bundle.entryFiles['junction-maker'] })
    console.log('disconnected', got)
    check(got.release === expected.pointer.release && got.name === street, 'the installed street name survives a new shell')
    check(got.roads > 0 && got.residents > 0 && got.transit > 0 && got.fromWorker && got.route > 1 && got.fleet > 0 && got.mesh > 0 && got.scooter && got.races > 0, 'life, routing, cars and mesh load from OPFS')
    check(!calls.length, 'no city asset requests after cache purge: ' + calls.join(', '))
  }
  const first = await install(false)
  console.log('city install', first.progress, first.usage)
  check(first.state === 'kept' && first.usage.offline === first.plan.wireBytes + first.plan.objects, 'exact wire bytes plus one flag per file')
  await visit(one, 'First St')
  active = two
  check((await install(true)).state === 'paused', 'interrupted update')
  check(calls.length === 1 && calls[0].startsWith('names/'), 'only the changed square was staged ' + calls.join())
  await visit(one, 'First St')
  const resumed = await install(false)
  check(resumed.state === 'kept' && calls.join() === 'manifest.json.br', 'resume only fetches the missing manifest ' + calls.join())
  await visit(two, 'Second St')

  // Local-built tiles without manifest hashes (#1655): verify ETag 304 revalidation, content-hash cooked reuse
  // without ETag, single-tile invalidation on disk change, and Wasm-change recook from OPFS wire bytes.
  const localPage = await page()
  const localRecords = records.slice(0, 6)
  const localRaw = new Map(localRecords.map(([k, r]) => [k, Buffer.from(readFileSync(join(dir, r.path)))]))
  const localIndex = {
    levels: source.levels.map(({ size, gstep }) => ({ size, gstep })),
    tiles: [localRecords.map(([k]) => k.split('_').map(Number)), [], []],
    squares: [],
  }
  let local200 = 0, local304 = 0, localBytes = 0, localCooks = 0, sendEtag = true
  localPage.on('worker', w => { if (w.url().includes('bay-cook')) localCooks++ })
  await localPage.route('**/local-cache-test*', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' }))
  await localPage.route('**/bay/tiles/**', r => {
    const pathname = new URL(r.request().url()).pathname
    if (pathname.endsWith('/index.json')) return r.fulfill({ json: localIndex })
    const m = /\/tiles\/0\/(-?\d+_-?\d+)\.bay$/.exec(pathname)
    const buf = m && localRaw.get(m[1])
    if (!buf) return r.fulfill({ status: 404 })
    const etag = '"' + createHash('sha256').update(buf).digest('hex').slice(0, 16) + '"'
    if (sendEtag && r.request().headers()['if-none-match'] === etag) {
      local304++
      return r.fulfill({ status: 304, headers: { ETag: etag } })
    }
    local200++
    localBytes += buf.length
    return r.fulfill({ status: 200, headers: sendEtag ? { ETag: etag } : {}, body: buf })
  })
  const runLocalVisit = async (label, keys, expectedCookedFiles) => {
    local200 = local304 = localBytes = localCooks = 0
    await localPage.goto(url + '/local-cache-test?bay=1')
    const tally = await localPage.evaluate(async ({ keys, expected }) => {
      const b = await import('/page/bay.ts')
      await b.compileCore(location.origin + '/page/core.wasm')
      for (const k of keys) {
        const bytes = await b.tile(0, k)
        if (new DataView(bytes).getUint32(0, true) !== 0x43594142) throw new Error('uncooked local ' + k)
      }
      if (expected > 0) {
        const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('vw-tiles-v1', { create: true })
        let settled = false, lastComplete = 0
        for (let i = 0; i < 100; i++) {
          let complete = 0
          for await (const [name, handle] of root.entries()) {
            if (name.includes('.bayc') && (await handle.getFile().catch(() => null))?.size > 76) complete++
          }
          lastComplete = complete
          if (complete >= expected) {
            await (await import('/page/tile-store.ts')).tileStore.settled()
            settled = true
            break
          }
          await new Promise(r => setTimeout(r, 50))
        }
        if (!settled) throw new Error(`local cooked writes did not settle (${lastComplete} < ${expected})`)
      }
      return { ...b.tally }
    }, { keys, expected: expectedCookedFiles })
    console.log('local', { label, local200, local304, localBytes, localCooks, cookedHits: tally.cookedHits, cooks: tally.cooks, wireHits: tally.wireHits, localRevalidated: tally.localRevalidated })
    return { tally, local200, local304, localBytes, localCooks }
  }
  const localKeys = localRecords.map(([k]) => k)
  // Clear OPFS + localStorage on this context before testing local visits cleanly.
  await localPage.goto(url + '/local-cache-test?bay=1')
  await localPage.evaluate(async () => {
    localStorage.removeItem('vw.localTileValidators.v1')
    const root = await navigator.storage.getDirectory()
    await root.removeEntry('vw-tiles-v1', { recursive: true }).catch(() => {})
  })
  // 0: Cold local visit with ETag
  const lv0 = await runLocalVisit('cold-etag', localKeys, 6)
  check(lv0.local200 === 6 && lv0.local304 === 0 && lv0.tally.cooks === 6 && lv0.tally.cookedHits === 0, 'local cold visit fetches and cooks all 6 tiles')
  // 1: Warm reload with ETag -> 304 Not Modified, 0 wire bytes, 0 cooks, 6 cookedHits
  const lv1 = await runLocalVisit('warm-etag-304', localKeys, 6)
  check(lv1.local200 === 0 && lv1.local304 === 6 && lv1.localBytes === 0 && lv1.localCooks === 0 && lv1.tally.cooks === 0 && lv1.tally.cookedHits === 6 && lv1.tally.localRevalidated === 6, 'local warm reload serves 6 cooked OPFS hits via 304 with 0 bytes and 0 bay-cook spawns')
  // 2: Warm reload WITHOUT ETag (stock local dev server) -> content-hash OPFS hit with 0 cooks
  sendEtag = false
  await localPage.evaluate(() => localStorage.removeItem('vw.localTileValidators.v1'))
  const lv2 = await runLocalVisit('warm-no-etag-sha256', localKeys, 6)
  check(lv2.local200 === 6 && lv2.localCooks === 0 && lv2.tally.cooks === 0 && lv2.tally.cookedHits === 6, 'local warm reload without ETag skips bay-cook via content-hash OPFS lookup')
  // 3: Restore ETag validators, then mutate 1 tile on disk -> invalidates only that 1 tile
  sendEtag = true
  await runLocalVisit('reseed-etag', localKeys, 6)
  const mutatedKey = localKeys[0]
  // Replace tile 0 with a different valid BAY1 tile's bytes so ETag + SHA-256 change cleanly while staying valid BAY1.
  localRaw.set(mutatedKey, Buffer.from(readFileSync(join(dir, records[6][1].path))))
  const lv3 = await runLocalVisit('tile-changed', localKeys, 7)
  check(lv3.local200 === 1 && lv3.local304 === 5 && lv3.tally.cookedHits === 5 && lv3.tally.cooks === 1, 'mutating 1 local tile invalidates and recooks only that 1 tile')
  // 4: Change core.wasm -> all 6 tiles return 304 and recook from cached OPFS wire bytes (0 wire downloads)
  await localPage.route('**/page/core.wasm', route => route.fulfill({
    contentType: 'application/wasm',
    body: Buffer.concat([readFileSync(join(here, 'page/core.wasm')), Buffer.from([0, 3, 2, 82, 51])]),
  }))
  const lv4 = await runLocalVisit('wasm-changed', localKeys, 13)
  check(lv4.local200 === 0 && lv4.local304 === 6 && lv4.localBytes === 0 && lv4.tally.cookedHits === 0 && lv4.tally.wireHits === 6 && lv4.tally.cooks === 6, 'changing core.wasm invalidates local cooked cache and recooks from OPFS wire bytes with 0 bytes downloaded')
  await localPage.close()

  // 5 (#1655 review): Same-session tile edit after bytesHeld eviction must replace stale fixture metadata
  // AND persist the new tile's lamp/wire fixtures under the new content hash in OPFS.
  const lampCountOf = (buf) => {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
    if (buf.byteLength < 72 || view.getInt32(0, true) !== 0x31594142) return { count: 0, cx: 0, cz: 0 }
    const gw = view.getInt32(20, true), tstep = view.getInt32(32, true), tw = tstep > 0 ? view.getInt32(36, true) : 0
    const nb = view.getInt32(48, true), nv = view.getInt32(52, true), nt = view.getInt32(56, true), flags = view.getInt32(60, true)
    const samples = tw * tw, topBytes = samples * 2
    const from = 64 + gw * gw * 2 + topBytes + samples + samples + ((flags & 1) === 1 ? topBytes : 0) + nb * 24 + nv * 12 + nt * 16
    if (from + 8 > buf.byteLength || buf[from] !== 0x53 || buf[from + 1] !== 0x46 || buf[from + 2] !== 0x53 || buf[from + 3] !== 0x54) return { count: 0, cx: 0, cz: 0 }
    const n = view.getUint32(from + 4, true)
    const LAMP_KIND = 15 | (46 << 8)
    let count = 0, sx = 0, sz = 0
    for (let i = 0, o = from + 8; i < n && o + 32 <= buf.byteLength; i++, o += 32) {
      if (view.getInt32(o + 28, true) !== LAMP_KIND) continue
      count++
      sx += (view.getInt32(o, true) + view.getInt32(o + 12, true)) * 0.5
      sz += (view.getInt32(o + 8, true) + view.getInt32(o + 20, true)) * 0.5
    }
    return { count, cx: count ? sx / count : 0, cz: count ? sz / count : 0 }
  }
  const allL0 = Object.entries(source.levels[0].tiles)
  let lampTileA = null, lampTileB = null, lampTileC = null
  for (const [k, r] of allL0) {
    const buf = Buffer.from(readFileSync(join(dir, r.path)))
    const info = lampCountOf(buf)
    if (info.count >= 4) {
      if (!lampTileA) lampTileA = { key: k, buf, ...info }
      else if (!lampTileB && Math.hypot(info.cx - lampTileA.cx, info.cz - lampTileA.cz) > 6000) lampTileB = { key: k, buf, ...info }
      else if (lampTileB && Math.hypot(info.cx - lampTileA.cx, info.cz - lampTileA.cz) > 6000 && Math.hypot(info.cx - lampTileB.cx, info.cz - lampTileB.cz) > 6000) {
        lampTileC = { key: k, buf, ...info }
        break
      }
    }
  }
  check(Boolean(lampTileA && lampTileB && lampTileC), 'found three distant SF tiles with street lamps for fixture invalidation check')
  if (lampTileA && lampTileB && lampTileC) {
    const fixPage = await page()
    const fixRaw = new Map([[lampTileA.key, lampTileA.buf], [lampTileB.key, lampTileB.buf]])
    const fixIndex = {
      levels: source.levels.map(({ size, gstep }) => ({ size, gstep })),
      tiles: [[lampTileA.key.split('_').map(Number), lampTileB.key.split('_').map(Number)], [], []],
      squares: [],
    }
    await fixPage.route('**/fixture-cache-test*', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' }))
    await fixPage.route('**/bay/tiles/**', r => {
      const pathname = new URL(r.request().url()).pathname
      if (pathname.endsWith('/index.json')) return r.fulfill({ json: fixIndex })
      const m = /\/tiles\/0\/(-?\d+_-?\d+)\.bay$/.exec(pathname)
      const buf = m && fixRaw.get(m[1])
      if (!buf) return r.fulfill({ status: 404 })
      const etag = '"' + createHash('sha256').update(buf).digest('hex').slice(0, 16) + '"'
      if (r.request().headers()['if-none-match'] === etag) return r.fulfill({ status: 304, headers: { ETag: etag } })
      return r.fulfill({ status: 200, headers: { ETag: etag }, body: buf })
    })
    await fixPage.goto(url + '/fixture-cache-test?bay=1')
    await fixPage.evaluate(async () => {
      localStorage.removeItem('vw.localTileValidators.v1')
      const root = await navigator.storage.getDirectory()
      await root.removeEntry('vw-tiles-v1', { recursive: true }).catch(() => {})
    })
    await fixPage.goto(url + '/fixture-cache-test?bay=1')
    // Load tile A at keyA, then load tile B at keyB under tiny HOLD.bytes so keyA evicts from bytesHeld while staying in fitted!
    const beforeSwap = await fixPage.evaluate(async ({ keyA, keyB, ax, az, bx, bz }) => {
      const b = await import('/page/bay.ts')
      b.HOLD.bytes = 1
      await b.compileCore(location.origin + '/page/core.wasm')
      await b.tile(0, keyA)
      const lampsAtA = b.streetLamps(ax, az, 3000).length / 3
      await b.tile(0, keyB)
      return { lampsAtA, lampsAtB: b.streetLamps(bx, bz, 3000).length / 3 }
    }, { keyA: lampTileA.key, keyB: lampTileB.key, ax: lampTileA.cx, az: lampTileA.cz, bx: lampTileB.cx, bz: lampTileB.cz })
    check(beforeSwap.lampsAtA >= 4 && beforeSwap.lampsAtB >= 4, 'initial fixture lamps extracted for both tiles')
    // Edit keyA on the server to brand-new unseen tile C's bytes so refetch MUST run fit() + cookTile() + saveCooked() under a new content hash!
    fixRaw.set(lampTileA.key, lampTileC.buf)
    const afterSwap = await fixPage.evaluate(async ({ keyA, ax, az, cx, cz }) => {
      const b = await import('/page/bay.ts')
      const cooksBefore = b.tally.cooks
      await b.tile(0, keyA)
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('vw-tiles-v1', { create: true })
      let settled = false
      for (let i = 0; i < 100; i++) {
        let complete = 0
        for await (const [name, handle] of root.entries()) {
          if (name.includes('.bayc') && (await handle.getFile().catch(() => null))?.size > 76) complete++
        }
        if (complete >= 3) { await (await import('/page/tile-store.ts')).tileStore.settled(); settled = true; break }
        await new Promise(r => setTimeout(r, 50))
      }
      if (!settled) throw new Error('fixture cooked writes did not settle')
      return {
        cookedNew: b.tally.cooks - cooksBefore,
        lampsAtA: b.streetLamps(ax, az, 3000).length / 3,
        lampsAtC: b.streetLamps(cx, cz, 3000).length / 3,
      }
    }, { keyA: lampTileA.key, ax: lampTileA.cx, az: lampTileA.cz, cx: lampTileC.cx, cz: lampTileC.cz })
    check(afterSwap.cookedNew === 1 && afterSwap.lampsAtA === 0 && afterSwap.lampsAtC >= 4, `same-session tile edit ran fit()+saveCooked() and replaced stale lamps (cooks=${afterSwap.cookedNew}, atA=${afterSwap.lampsAtA}, atC=${afterSwap.lampsAtC})`)
    // Reload page and load ONLY keyA from OPFS cooked cache: must restore tile C's lamps (not stale tile A lamps)!
    await fixPage.goto(url + '/fixture-cache-test?bay=1')
    const afterReload = await fixPage.evaluate(async ({ keyA, ax, az, cx, cz }) => {
      const b = await import('/page/bay.ts')
      await b.compileCore(location.origin + '/page/core.wasm')
      await b.tile(0, keyA)
      return {
        cookedHits: b.tally.cookedHits,
        cooks: b.tally.cooks,
        lampsAtA: b.streetLamps(ax, az, 3000).length / 3,
        lampsAtC: b.streetLamps(cx, cz, 3000).length / 3,
      }
    }, { keyA: lampTileA.key, ax: lampTileA.cx, az: lampTileA.cz, cx: lampTileC.cx, cz: lampTileC.cz })
    check(afterReload.cookedHits === 1 && afterReload.cooks === 0 && afterReload.lampsAtA === 0 && afterReload.lampsAtC >= 4, 'OPFS cooked cache persisted updated fixtures under new content hash')
    await fixPage.close()
  }

  // 6 (#1655 review): Brotli-only local host (*.bay.br with ETag, plain *.bay returns 404) must revalidate the `.br`
  // wire URL cleanly without turning a plain 404 into cached water, and must decode updated `.br` copies on change.
  const brPage = await page()
  const brRecords = records.slice(0, 2)
  const brKeys = brRecords.map(([k]) => k)
  const brStore = new Map(brRecords.map(([k, r]) => {
    const raw = Buffer.from(readFileSync(join(dir, r.path)))
    return [k, brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 2 } })]
  }))
  const brIndex = {
    levels: source.levels.map(({ size, gstep }) => ({ size, gstep })),
    tiles: [brKeys.map(k => k.split('_').map(Number)), [], []],
    squares: [],
  }
  let brPlain404 = 0, br200 = 0, br304 = 0, brBytes = 0
  await brPage.route('**/br-local-test*', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">' }))
  // (Rules this page server has only plain would be one more sign, before the first tile, of a host with no `.br` at all.)
  await brPage.route('**/bay/rules*', r => r.fulfill({ status: 404 }))
  await brPage.route('**/bay/tiles/**', r => {
    const pathname = new URL(r.request().url()).pathname
    if (pathname.endsWith('/index.json')) return r.fulfill({ json: brIndex })
    const mBr = /\/tiles\/0\/(-?\d+_-?\d+)\.bay\.br$/.exec(pathname)
    if (mBr) {
      const wire = brStore.get(mBr[1])
      if (!wire) return r.fulfill({ status: 404 })
      const etag = '"' + createHash('sha256').update(wire).digest('hex').slice(0, 16) + '"'
      if (r.request().headers()['if-none-match'] === etag) {
        br304++
        return r.fulfill({ status: 304, headers: { ETag: etag } })
      }
      br200++
      brBytes += wire.length
      return r.fulfill({ status: 200, headers: { ETag: etag }, body: wire })
    }
    if (pathname.endsWith('.bay')) brPlain404++
    return r.fulfill({ status: 404 })
  })
  await brPage.goto(url + '/br-local-test?bay=1')
  await brPage.evaluate(async () => {
    localStorage.removeItem('vw.localTileValidators.v1')
    const root = await navigator.storage.getDirectory()
    await root.removeEntry('vw-tiles-v1', { recursive: true }).catch(() => {})
  })
  const runBrVisit = async (label, expectedCooked) => {
    brPlain404 = br200 = br304 = brBytes = 0
    await brPage.goto(url + '/br-local-test?bay=1')
    const tally = await brPage.evaluate(async ({ keys, expected }) => {
      const b = await import('/page/bay.ts')
      await b.compileCore(location.origin + '/page/core.wasm')
      for (const k of keys) {
        const bytes = await b.tile(0, k)
        if (!bytes || new DataView(bytes).getUint32(0, true) !== 0x43594142) throw new Error('bad br local tile ' + k)
      }
      const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('vw-tiles-v1', { create: true })
      let settled = false, lastComplete = 0
      for (let i = 0; i < 100; i++) {
        let complete = 0
        for await (const [name, handle] of root.entries()) {
          if (name.includes('.bayc') && (await handle.getFile().catch(() => null))?.size > 76) complete++
        }
        lastComplete = complete
        if (complete >= expected) { await (await import('/page/tile-store.ts')).tileStore.settled(); settled = true; break }
        await new Promise(r => setTimeout(r, 50))
      }
      if (!settled) throw new Error(`br local cooked writes did not settle (${lastComplete} < ${expected})`)
      return { ...b.tally }
    }, { keys: brKeys, expected: expectedCooked })
    console.log('br-local', { label, brPlain404, br200, br304, brBytes, cookedHits: tally.cookedHits, cooks: tally.cooks, localRevalidated: tally.localRevalidated })
    return { tally, brPlain404, br200, br304, brBytes }
  }
  const bv0 = await runBrVisit('br-cold', 2)
  check(bv0.br200 === 2 && bv0.brPlain404 === 0 && bv0.tally.cooks === 2, 'br-only cold visit decodes and cooks both .bay.br tiles')
  const bv1 = await runBrVisit('br-warm-304', 2)
  check(bv1.br304 === 2 && bv1.br200 === 0 && bv1.brPlain404 === 0 && bv1.brBytes === 0 && bv1.tally.cookedHits === 2 && bv1.tally.cooks === 0, 'br-only warm reload revalidates .bay.br with 304 (0 plain 404s, 0 bytes, 0 cooks)')
  // Change tile 0's .br payload on disk -> revalidation sees 200 on .br and decodes the updated .br copy cleanly!
  brStore.set(brKeys[0], brotliCompressSync(Buffer.from(readFileSync(join(dir, records[7][1].path))), { params: { [constants.BROTLI_PARAM_QUALITY]: 2 } }))
  const bv2 = await runBrVisit('br-changed', 3)
  check(bv2.br304 === 1 && bv2.br200 >= 1 && bv2.brPlain404 === 0 && bv2.tally.cookedHits === 1 && bv2.tally.cooks === 1, 'br-only changed tile decodes new .br body and recooks only that tile')
  const bv3 = await runBrVisit('br-warm-after-change', 3)
  check(bv3.br304 === 2 && bv3.br200 === 0 && bv3.brPlain404 === 0 && bv3.tally.cookedHits === 2 && bv3.tally.cooks === 0, 'br-only warm reload after change hits 304 on both updated .bay.br tiles')
  await brPage.close()
} catch (err) { failures.push(String(err)) }
finally { rmSync(out, { recursive: true, force: true }) }
await finish('stream-r3-cache')
