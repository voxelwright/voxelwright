// Exercise the release writer and both production readers with a synthetic immutable release.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { bundleHorizon, makePack, streamPacks } from '../sf/stream-packs.mjs'
import { boundTo, placesFile, sideFiles } from './lib/bound-city.mjs'
import { DRIVE_REVERSE_GAP, DRIVE_STEADY_MS, DriveDetail, detailWithin, wantsFarDetail } from '../page/far-stream.ts'
import { streamGroups } from '../page/stream-packs.ts'

const malformed = { levels: [], far: { tiles: { '0_0': [{ path: 'bad.far' }] } } }
assert.throws(() => bundleHorizon(streamPacks(malformed), malformed), /Invalid horizon size/)

const loose = process.argv.includes('--loose')
const origin = 'https://example.test/'
globalThis.location = new URL(origin + (loose ? '?packs=0' : ''))
const realm = { release: 'current.json', packs: streamGroups }
globalThis.document = { getElementById: id => id === 'realm' ? { textContent: JSON.stringify(realm) } : null }
const sha = data => createHash('sha256').update(data).digest('hex')
const files = new Map(), calls = []
function record(path, data) {
  files.set(path, data)
  return { path, bytes: data.length, sha256: sha(data) }
}
const levels = [0, 1].map(level => ({ level, sea: [], size: level ? 10000 : 2500, gstep: level ? 20 : 10,
  tiles: Object.fromEntries(['-2_1', '-1_1', '2_1'].map(key => [key, record(`tiles/${level}/${key}.bay`, Buffer.from(key))])) }))
const far = Buffer.alloc(10)
far.writeUInt32LE(2, 4)
far.write('{}', 8)
const rec = record('far/1/-2_1.far', far)
const manifest = { version: 1, frame: '10n4250', credits: [], names: {}, levels, far: { tiles: { '-2_1': [null, rec] } } }
const json = JSON.stringify(manifest)
files.set('manifest.json', json)
files.set('current.json', JSON.stringify({ version: 1, release: sha(json), manifest: 'manifest.json' }))
for (const [name, paths] of streamPacks(manifest)) {
  if (name !== 'bay0-1_0.pack') files.set('packs/' + name, makePack(paths.map(p => [p, files.get(p)])))
}
globalThis.fetch = async (url, init) => {
  const path = new URL(url).pathname.slice(1)
  calls.push([path, init?.priority])
  return files.has(path) ? new Response(files.get(path)) : new Response(null, { status: 404 })
}
const { tile } = await import('../page/bay.ts')
const { readFar } = await import('../page/far-fetch.ts')
const { setPackBudget, isPackCached, readPackedBytes } = await import('../page/pack.ts')
for (const [i, bytes] of (await Promise.all(['-2_1', '-1_1', '2_1'].map(k => tile(0, k)))).entries())
  assert.equal(Buffer.from(bytes).toString(), ['-2_1', '-1_1', '2_1'][i])
await tile(1, '-1_1')
assert.equal(calls.filter(([p]) => p === 'packs/bay0--1_0.pack').length, loose ? 0 : 1)
assert.equal(calls.filter(([p]) => p.startsWith('tiles/')).length, loose ? 4 : 2)
assert.ok(calls.filter(([p]) => !p.endsWith('.json')).every(([, priority]) => priority === 'high'))
const ask = { url: origin + rec.path, pack: origin + 'packs/far1--1_0.pack', member: rec.path, size: far.length, priority: 'low' }
await readFar(ask, null)
assert.deepEqual(calls.at(-1), [loose ? rec.path : 'packs/far1--1_0.pack', 'low'])
await readFar({ ...ask, pack: origin + 'missing.pack' }, null)
assert.deepEqual(calls.at(-1), [rec.path, 'low'])
if (loose) {
  assert.ok(!calls.some(([p]) => p.endsWith('.pack')))
} else {
  setPackBudget(8, 1 << 20)
  files.set('large.pack', makePack([['a', Buffer.alloc(1 << 20)], ['b', Buffer.from('ok')]]))
  const copy = await readPackedBytes(origin + 'large.pack', 'b')
  assert.equal(isPackCached(origin + 'large.pack'), false)
  assert.equal(Buffer.from(copy).toString(), 'ok')
  const child = spawnSync(process.execPath, [import.meta.filename, '--loose'], { stdio: 'inherit' })
  assert.equal(child.status, 0)
}
const wants = (k, phone, fine, visible, d, corner) => wantsFarDetail(k, phone, fine, visible, d, corner ** 2, 5000, 0.75, k === 1 ? 2400 : 1000)
assert.ok(!wants(1, true, false, true, 0, 4500))
assert.ok(wants(1, true, false, true, 0, 5000))
assert.ok(!wants(1, true, false, true, 20500, 25000))
assert.ok(!wants(2, true, true, true, 6000, 11000))
assert.ok(!wants(2, false, false, true, 6000, 11000))
assert.ok(!wants(2, false, true, false, 6000, 11000))
assert.ok(!wants(2, false, true, true, 3000, 9000))
assert.ok(wants(2, false, true, true, 6000, 11000))
assert.ok(!wants(2, false, true, true, 12500, 17500))
{
  // Detail for more tiles than the far model may hold goes to the nearest ones, whatever came in first (#2580). A look
  // at the tallest tower from a kilometre off, over a budget the small tiles behind it had filled, left it to coarse cells.
  const { farBandReserve, planFarFetches, planVisibleFinerReclaim } = await import('../page/far.ts')
  const budget = 6_000_000, near = { d: 8000, faces: 900_000 }
  const tiles = [near, ...Array.from({ length: 40 }, (_, i) => ({ d: 12_000 + i * 400, faces: 280_000 }))]
  /** The tiles whose detail is held once nothing more is asked for, from a view that had filled the budget with far ones. */
  const settle = nearestFirst => {
    const held = new Set(tiles.slice(-21))
    let out = Infinity
    for (let frame = 0; frame < 60; frame++) {
      const has = [...held].reduce((sum, t) => sum + t.faces, 0)
      const want = tiles.filter(t => t.d < out && !held.has(t)).map(t => ({ t, band: 1, seen: 1, bytes: t.faces * 20 / 3 }))
      const spare = [...held].filter(t => t.d >= out).map(t => ({ t, tier: 1, band: 1, dist: t.d, used: 0, faces: t.faces }))
      for (const e of planVisibleFinerReclaim(want, spare, has, 0, 0, budget)) held.delete(e.t)
      const left = [...held].reduce((sum, t) => sum + t.faces, 0)
      for (const w of planFarFetches(want, left, 0, 0, budget, false, false, farBandReserve(1, near.faces * 20 / 3)).admit) held.add(w.t)
      if (nearestFirst) out = detailWithin(Float64Array.from(tiles, t => t.d), Float64Array.from(tiles, t => t.faces), tiles.length, budget)
    }
    return held
  }
  assert.ok(!settle(false).has(near), 'the scenario: with every tile asking, the big near one never fits')
  const held = settle(true), kept = [...held].map(t => t.d).sort((a, b) => a - b)
  assert.ok(held.has(near), 'the nearest tile has its detail')
  assert.deepEqual(kept, tiles.slice(0, kept.length).map(t => t.d), 'what is held is the nearest, with none left out between')
  assert.ok([...held].reduce((sum, t) => sum + t.faces, 0) <= budget)
  assert.equal(detailWithin(Float64Array.of(5, 6), Float64Array.of(10, 10), 2, 20), Infinity, 'all of it, where all of it fits')
}
const pace = new DriveDetail()
pace.start(1, 'a', 0)
assert.ok(pace.allowed(1, 'a', 100, true))
assert.ok(!pace.allowed(1, 'b', 100, true))
assert.ok(pace.allowed(1, 'b', 100, false))
// A reversal opens the pace once (#1663): not for a corner, not mid-turn, once the 180 has settled, then not again
// within DRIVE_REVERSE_GAP.
const turning = new DriveDetail()
turning.start(1, 'a', 0, 1, 0)
assert.ok(!turning.turned(0, 1, 1000) && !turning.turned(0, 1, 1000 + DRIVE_STEADY_MS) && !turning.allowed(1, 'b', 1400, true), 'a 90 degree corner keeps the pace')
assert.ok(!turning.turned(-1, 0.1, 2000) && !turning.allowed(1, 'b', 2000, true), 'a heading still swinging is not granted')
assert.ok(!turning.turned(-1, 0, 2000 + DRIVE_STEADY_MS - 1))
assert.ok(turning.turned(-1, 0, 2000 + DRIVE_STEADY_MS) && turning.allowed(1, 'b', 2000 + DRIVE_STEADY_MS, true), 'a settled 180 lets one new object start')
const g = 2000 + DRIVE_STEADY_MS
turning.start(1, 'b', g, -1, 0)
assert.ok(!turning.allowed(1, 'c', g + 100, true), 'the grant is spent by one start')
turning.turned(1, 0, g + 1000)
assert.ok(!turning.turned(1, 0, g + DRIVE_REVERSE_GAP - 1) && !turning.allowed(1, 'c', g + DRIVE_REVERSE_GAP - 1, true), 'reversals are spaced')
assert.ok(turning.turned(1, 0, g + DRIVE_REVERSE_GAP) && turning.allowed(1, 'c', g + DRIVE_REVERSE_GAP, true))
assert.ok(!new DriveDetail().turned(-1, 0, 0), 'nothing to reverse before a first start')
// A page caught between deploys can still load the original palette. A worker
// replacing its core must keep the page's exact rules even if the host changed.
const { LOCAL } = await import('../page/local.ts')
const rules = Uint8Array.of(42)
LOCAL.pinned = { ...JSON.parse(files.get('current.json')), rulesSha256: sha(rules) }
globalThis.location.search = '?bay=1'
const requests = []
globalThis.fetch = async url => {
  const file = new URL(url).pathname.split('/').pop()
  if (file.startsWith('rules') && file.endsWith('.bin')) requests.push(file)
  if (file === 'manifest.json') return new Response(json)
  return file === 'rules.bin' ? new Response(Uint8Array.of(7)) : new Response(null, { status: 404 })
}
const loaded = []
const core = () => {
  const memory = new WebAssembly.Memory({ initial: 1 })
  return { memory, bay_begin() {}, bay_room: () => 0,
    world_tunnel_load: () => 0, world_landmark_load: () => 0,
    world_rules_load() { loaded.push(new Uint8Array(memory.buffer)[0]); return 0 } }
}
if (loose) {
  const page = await import('../page/bay.ts?old-shell')
  await page.applyPlacePacks(core())
  assert.deepEqual(requests, [`rules-${sha(rules)}.bin`, 'rules.bin'])
  assert.deepEqual(loaded, [7])
  // A measured release uses the rules for collision. It may never fall
  // back to the old geometry, even if the legacy file is still present.
  const bound = JSON.stringify({ ...manifest, buildings: { version: 1, source: sha(json), rulesSha256: sha(rules), coreSha256: sha('core'), ...boundTo() } })
  LOCAL.pinned = { ...LOCAL.pinned, buildings: 1, release: sha(bound) }
  // One staged before the core was pinned does not load: it is built again.
  const before = JSON.stringify({ ...manifest, buildings: { version: 1, source: sha(json), rulesSha256: sha(rules) } })
  const answer = globalThis.fetch, pin = LOCAL.pinned
  globalThis.fetch = async url => new URL(url).pathname.endsWith('manifest.json') ? new Response(before) : new Response(null, { status: 404 })
  LOCAL.pinned = { ...pin, release: sha(before) }
  await assert.rejects((await import('../page/bay.ts?unpinned-core')).where(), /before its core was pinned/)
  globalThis.fetch = answer; LOCAL.pinned = pin
  let blob = null
  requests.length = 0
  globalThis.fetch = async url => {
    const file = new URL(url).pathname.split('/').pop()
    if (file.endsWith('.br')) return new Response(null, { status: 404 })
    if (file === 'manifest.json') return new Response(bound)
    if (file.startsWith('rules')) requests.push(file)
    if (file === 'rules.bin') return new Response(Uint8Array.of(7))
    if (file in sideFiles) return new Response(sideFiles[file])
    return file.startsWith('rules-') && blob ? new Response(blob) : new Response(null, { status: 404 })
  }
  const missing = await import('../page/bay.ts?bound-missing')
  await assert.rejects(missing.applyPlacePacks(core()), /required building rules/)
  assert.deepEqual([...new Set(requests)], [`rules-${sha(rules)}.bin`])
  blob = Uint8Array.of(41)
  await assert.rejects(missing.applyPlacePacks(core()), /do not match/)
  blob = rules
  const live = missing
  await assert.rejects(live.applyPlacePacks({ ...core(), world_rules_load: () => -1 }), /rejected the place rules/)
  await live.applyPlacePacks(core())
  assert.deepEqual(loaded, [7, 42])
  LOCAL.pinned = { ...LOCAL.pinned, rulesSha256: sha('wrong') }
  const wrong = await import('../page/bay.ts?bound-wrong')
  await assert.rejects(wrong.applyPlacePacks(core()), /do not match/)
  // (What else that call asked for goes by the same pin, and fails a moment later.)
  await new Promise(done => setTimeout(done, 100))
  LOCAL.pinned = { ...LOCAL.pinned, rulesSha256: sha(rules) }
  await wrong.applyPlacePacks(core())
  assert.deepEqual(loaded, [7, 42, 42])

  // Reopening a completed download can pin a different city from the one
  // in today's page. Recover the rules from that installation, even when
  // the record predates measured buildings.
  const { openInstalledCity, planPlace } = await import('../page/offline.ts')
  const { tileStore } = await import('../page/tile-store.ts')
  const base = new URL(`releases/${sha(bound)}/manifest.json`, origin)
  const versioned = `rules-${sha(rules)}.bin`
  const offline = { manifestBytes: bound.length, wire: bound.length, objects: [
    { path: 'bay/' + versioned, sha256: sha(rules), bytes: rules.length, wire: rules.length },
    ...Object.entries({ ...sideFiles, 'places.json': placesFile }).map(([name, bytes]) => ({ path: `bay/${name}`, sha256: sha(bytes), bytes: bytes.length, wire: bytes.length })),
  ] }
  const download = () => planPlace({ ...JSON.parse(bound), offline }, sha(bound), base, 'desktop')
  const installed = download().city
  const wire = new Map([[sha(bound), Buffer.from(bound)], [sha(rules), rules], ...Object.values(sideFiles).map(bytes => [sha(bytes), bytes])])
  Object.defineProperty(tileStore, 'enabled', { value: true })
  tileStore.read = async hash => wire.has(hash) ? Uint8Array.of(0, ...wire.get(hash)).buffer : null
  tileStore.remember = async () => {}
  for (const [label, city] of [['old', { manifest: installed.manifest, files: installed.files }], ['new', installed]]) {
    const tag = { textContent: JSON.stringify({ ...realm, id: 'sf', core: sha('core'), pinned: JSON.parse(files.get('current.json')) }) }
    globalThis.document = { getElementById: id => id === 'realm' ? tag : null }
    tileStore.place = async () => ({ complete: true, pointer: '/current.json', release: sha(bound), city })
    const reads = []
    globalThis.fetch = async url => {
      const path = new URL(url).pathname
      if (path.endsWith('.br')) return new Response(null, { status: 404 })
      if (path.endsWith('.bin') && path.includes('rules')) {
        reads.push(path.split('/').at(-1))
        return new Response(path.endsWith(versioned) ? rules : Uint8Array.of(7))
      }
      if (sideFiles[path.split('/').at(-1)]) return new Response(sideFiles[path.split('/').at(-1)])
      if (path.endsWith('/tiles/0/-2_1.bay')) return new Response(files.get('tiles/0/-2_1.bay'))
      return new Response(null, { status: 404 })
    }
    await openInstalledCity()
    const fromStore = await fetch(new URL('bay/' + versioned, origin))
    assert.deepEqual(new Uint8Array(await fromStore.arrayBuffer()), rules)
    assert.deepEqual(reads, [], 'the installed copy answered without the network')
    LOCAL.pinned = JSON.parse(tag.textContent).pinned
    assert.deepEqual(LOCAL.pinned, { version: 1, release: sha(bound), manifest: base.pathname, buildings: 1, rulesSha256: sha(rules) })
    const reopened = await import(`../page/bay.ts?installed-${label}`)
    await reopened.applyPlacePacks(core())
    assert.deepEqual(reads, [], 'the page asks where the installed copy answers')
    assert.equal(loaded.at(-1), 42)
    reopened.runsOn(`/page/core.wasm?v=${sha('core')}`)
    assert.equal(await reopened.buildingRelease(), sha(bound), 'its saved edits belong to the installed city')
    // A core that took the place of the first: its edits have no release.
    reopened.runsOn(`/page/core.wasm?v=${sha('newer core')}`)
    await assert.rejects(reopened.buildingRelease(), /engine core this city was built with/)
    assert.equal(Buffer.from(await reopened.tile(0, '-2_1')).toString(), '-2_1')
    // Today's page can come with a newer core than an older install was built with. It cannot play that city, so it keeps its own.
    const { warn } = console, today = { ...realm, id: 'sf', core: sha('newer core'), pinned: JSON.parse(files.get('current.json')) }
    let said = ''
    console.warn = what => { said = what }
    for (const is of [today, { ...today, core: undefined }]) {
      tag.textContent = JSON.stringify(is)
      await openInstalledCity()
      assert.deepEqual(JSON.parse(tag.textContent), JSON.parse(JSON.stringify(is))); assert.match(said, /another engine core/); said = ''
    }
    console.warn = warn
  }
  // An ordinary installed survey also carries a versioned rules file.
  // Its legacy alias is intentionally smaller and lacks shop exclusions.
  const ordinary = new URL(`releases/${sha(json)}/manifest.json`, origin)
  const plain = planPlace({ ...manifest, offline: { ...offline, manifestBytes: json.length } },
    sha(json), ordinary, 'desktop').city
  wire.set(sha(json), Buffer.from(json))
  for (const [label, city] of [['old', { manifest: plain.manifest, files: plain.files }], ['new', plain]]) {
    const tag = { textContent: JSON.stringify({ ...realm, id: 'sf', pinned: { ...LOCAL.pinned, rulesSha256: sha('other') } }) }
    globalThis.document = { getElementById: id => id === 'realm' ? tag : null }
    tileStore.place = async () => ({ complete: true, pointer: '/current.json', release: sha(json), city })
    await openInstalledCity()
    LOCAL.pinned = JSON.parse(tag.textContent).pinned
    assert.deepEqual(LOCAL.pinned, { version: 1, release: sha(json), manifest: ordinary.pathname, rulesSha256: sha(rules) })
    const reopened = await import(`../page/bay.ts?ordinary-${label}`)
    await reopened.applyPlacePacks(core())
    assert.equal(loaded.at(-1), 42)
    assert.equal(await reopened.buildingRelease(), null)
  }
  offline.objects[0].sha256 = sha('stale')
  assert.throws(download, /building rules/)

  // A release with generated buildings (#2844): they are an object of it, put behind the place's rules here, or there is
  // no city. Without them a core would raise the survey's old buildings under the new far model, and nothing would say so.
  const place = Uint8Array.of(9, 9), pack = Buffer.from('HSE1 a house for every building'), other = Buffer.from('HSE1 a house for other building'), few = Buffer.from('HSE1 three houses')
  const city = JSON.stringify({ ...manifest, houses: { path: 'houses/city.hse', bytes: pack.length, sha256: sha(pack), whole: true, houses: 9, buildings: 8, survey: sha(json) } })
  const pointer = { version: 1, release: sha(city), manifest: 'manifest.json', rulesSha256: sha('named') }
  let turn = 0
  /** The rules a core is given by a page of that city, or by one with other `local`, whose files `answer` has by name, and how often it asked for the pack. */
  const visit = async (answer, { local = {}, takes = true } = {}) => {
    LOCAL.bay = undefined
    Object.assign(LOCAL, { pinned: pointer }, local)
    let asked = 0
    globalThis.fetch = async url => {
      const file = new URL(url).pathname.split('/').pop()
      if (file === 'city.hse') asked++
      const body = file === 'manifest.json' ? city : answer(file)
      return body ? new Response(body) : new Response(null, { status: 404 })
    }
    const memory = new WebAssembly.Memory({ initial: 1 }), page = await import(`../page/bay.ts?city-${turn++}`)
    let given = null, size = 0
    page.setFetchTimeout(PIECE)
    await page.applyPlacePacks({ memory, bay_begin() {}, bay_room: bytes => { size = bytes; return 0 }, world_tunnel_load: () => 0, world_landmark_load: () => 0,
      world_rules_load: () => { given = Buffer.from(new Uint8Array(memory.buffer).slice(0, size)); return takes ? 0 : -1 } })
    names.push(await page.rulesName())
    assert.equal(page.generatedCity(), !LOCAL.pinned.trial, 'the page knows whether its city is of generated buildings')
    return { given, asked }
  }
  /** What each visit named its rules, for the tiles kept with what they leave of them. */
  const names = []
  /** How long a piece may take, ms. The wait before another try is cut out. */
  const PIECE = 300, timer = globalThis.setTimeout
  globalThis.setTimeout = (run, ms, ...more) => timer(run, ms === 1000 ? 0 : ms, ...more)
  const site = (sent, rules = place) => file => (file === `rules-${sha('named')}.bin` ? rules : file === 'city.hse' ? sent() : null)
  const both = Buffer.concat([place, pack]), without = /buildings of this city's release/
  assert.deepEqual(await visit(site(() => pack)), { given: both, asked: 1 })
  /** `bytes` a few at a time, far longer altogether than one piece may take, or for ever if it `stalls`. */
  const drip = (bytes, stalls) => () => new ReadableStream({ async start(out) {
    for (let at = 0; at < bytes.length; at += 4) { out.enqueue(new Uint8Array(bytes.subarray(at, at + 4))); await new Promise(next => timer(next, PIECE / 5)); if (stalls) return }
    out.close()
  } })
  assert.deepEqual(await visit(site(drip(pack))), { given: both, asked: 1 }, 'a slow link is waited for')
  await assert.rejects(visit(site(drip(pack, true))), without, 'one that stopped is not')
  let sent = 0
  assert.deepEqual(await visit(site(() => (++sent < 3 ? other : pack))), { given: both, asked: 3 }, 'a bad copy is asked for again')
  await assert.rejects(visit(site(() => other)), without, 'other houses of the same length')
  await assert.rejects(visit(site(() => null)), without, 'none at all')
  await assert.rejects(visit(() => null), without, 'a site without the rules')
  await assert.rejects(visit(site(() => pack), { takes: false }), /rejected the place rules/, 'a core that cannot build them')
  wire.set(sha(pack), pack)
  assert.deepEqual(await visit(site(() => null)), { given: both, asked: 0 }, 'the kept copy, whatever site this is')
  wire.delete(sha(pack))
  // A trial's rules hold others on purpose (sf/build.mjs --houses), and the landing's the few its view can show (sf/landing.mjs).
  const trial = Buffer.concat([place, other]), seen = Buffer.concat([place, few]), local = { bay: { houses: { bytes: few.length, sha256: sha(few), of: sha(pack) } } }
  assert.deepEqual(await visit(site(() => pack, trial), { local: { pinned: { ...pointer, trial: 1 } } }), { given: trial, asked: 0 })
  assert.deepEqual(await visit(site(() => pack, seen), { local }), { given: seen, asked: 0 })
  await assert.rejects(visit(site(() => pack), { local }), without, 'a landing with the rules of the whole city')
  // A kept tile holds what these rules and these houses leave of it: the same are one name however they came, and any other is another.
  const named = names.splice(0), cityName = sha(place).slice(0, 12) + sha(pack).slice(0, 12)
  assert.deepEqual(named.slice(0, 4), Array(4).fill(cityName))
  assert.deepEqual(named.slice(4), [sha(trial).slice(0, 12), sha(place).slice(0, 12) + sha(few).slice(0, 12)])
  await visit(site(() => pack, Uint8Array.of(9, 8)))
  assert.notEqual(names[0], cityName, 'other rules before the same houses')
  globalThis.setTimeout = timer
} else {
  // A real page and its worker, whose `postMessage` copies as a browser's does.
  const page = await import('../page/bay.ts?worker-swap-page')
  page.setRulesPack(rules.slice().buffer)
  delete globalThis.document
  const hand = globalThis.self = new EventTarget(), given = []
  const worker = await import('../page/bay.ts?worker-swap')
  const seat = page.share({ terminate() {}, postMessage(message, transfer) {
    const data = structuredClone(message, { transfer })
    if (data.rules) given.push(data.rules)
    hand.dispatchEvent(new MessageEvent('message', { data }))
  } })
  // A core replaced while the first one opened reads the same buffer, and either may be done first.
  await Promise.all([worker.prepare(core()), worker.prepare(core())])
  assert.deepEqual(loaded, [42, 42])
  // A generated city's rules are 28 MB, which the core now holds: the worker keeps no copy beside it (#2844).
  // One that takes the place of the first asks its page, which has the rules of today and not a file by their name.
  await worker.prepare(core())
  assert.equal(given.length, 1)
  assert.equal(given[0].byteLength, 1, 'read by two at once, it is left to be collected')
  page.setRulesPack(Uint8Array.of(43).buffer)
  await worker.prepare(core())
  assert.deepEqual(loaded, [42, 42, 42, 43])
  // One that fails after its page answered leaves none of the answer behind: the next has the rules the page has by then.
  await assert.rejects(worker.prepare({ ...core(), world_rules_load() { throw new Error('no room') } }), /no room/)
  page.setRulesPack(Uint8Array.of(44).buffer)
  await worker.prepare(core())
  assert.deepEqual(loaded, [42, 42, 42, 43, 44])
  assert.deepEqual(requests, [])
  seat.terminate()
  globalThis.self = new EventTarget()
  const alone = await import('../page/bay.ts?worker-alone'), own = rules.slice().buffer
  self.dispatchEvent(new MessageEvent('message', { data: { tiles: {}, heroes: [], squares: null,
    landmarks: null, tunnels: null, bridges: null, kerbs: null, rules: own } }))
  await alone.prepare(core())
  assert.equal(own.byteLength, 0, 'once a core has them, the worker lets its copy of the rules go')
  globalThis.self = new EventTarget()
  const bad = await import('../page/bay.ts?bad-swap')
  self.dispatchEvent(new MessageEvent('message', { data: { tiles: {}, heroes: [], squares: null,
    landmarks: null, tunnels: null, bridges: null, kerbs: null, buildingRules: sha(rules), rules: null } }))
  await assert.rejects(bad.prepare(core()), /worker missing required/)
  // The workers of a generated city (#2844): no release digest says so to them, the page does.
  for (const [rules, takes, said] of [[null, true, /worker missing required/], [Uint8Array.of(9).buffer, false, /rejected required/]]) {
    globalThis.self = new EventTarget()
    const city = await import(`../page/bay.ts?city-worker-${takes}`)
    self.dispatchEvent(new MessageEvent('message', { data: { tiles: {}, heroes: [], squares: null,
      landmarks: null, tunnels: null, bridges: null, kerbs: null, generated: true, rules } }))
    await assert.rejects(city.prepare({ ...core(), world_rules_load: () => (takes ? 0 : -1) }), said)
  }
}
console.log('ok stream packs, priorities, fallback, detail policy', loose ? 'packs off' : 'packs on')
