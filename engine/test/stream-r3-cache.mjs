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
  await city.route(/\/(current\.json|releases\/|bay\/|page\/valet\/|races\/)/, route => {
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
        for (let i = 0; i < 100; i++) {
          let complete = 0
          for await (const [name, handle] of root.entries()) {
            if (name.includes('.bayc') && (await handle.getFile().catch(() => null))?.size > 76) complete++
          }
          if (complete >= expected) {
            await (await import('/page/tile-store.ts')).tileStore.settled()
            break
          }
          await new Promise(r => setTimeout(r, 50))
        }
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
} catch (err) { failures.push(String(err)) }
finally { rmSync(out, { recursive: true, force: true }) }
await finish('stream-r3-cache')
