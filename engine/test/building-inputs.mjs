// A city with rebuilt buildings is made of the files its release names and no others (#2580): on the page, in its
// workers, in a server's hold of a release, on the landing's cut and in an offline copy. Each file is taken away, changed,
// and left stale in a cache. So with the core a page plays on and the list its garages are cut by. An ordinary city takes
// what it finds, as before. Synthetic files and a core that writes down
// what it is given: no built core, no city. The server's own start is test/world-packs.mjs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { BUILDING_INPUTS } from '../page/building-inputs.ts'
import { boundTo, placesFile, sideFiles } from './lib/bound-city.mjs'

const sha = data => createHash('sha256').update(data).digest('hex')
const origin = 'https://example.test/', rules = Buffer.from('this city\'s rules')
/** Those a core is made with. The marks a page draws are no cells: `marks` below. */
const CELLS = BUILDING_INPUTS.filter(name => name !== 'marks.bin')
const cityOf = buildings => {
  const manifest = JSON.stringify({ version: 1, frame: '10n4250', credits: [], names: {}, levels: [], buildings })
  return { manifest, pin: { version: 1, release: sha(manifest), manifest: 'manifest.json', rulesSha256: sha(rules), ...(buildings && { buildings: 1 }) } }
}
const buildings = { version: 1, source: sha('survey'), rulesSha256: sha(rules), coreSha256: sha('core'), ...boundTo() }
const BUILT = cityOf(buildings), PLAIN = cityOf(undefined)

globalThis.location = new URL(`${origin}?bay=1`)
const page = { getElementById: id => id === 'realm' ? { textContent: JSON.stringify({ release: 'current.json', pinned: PLAIN.pin }) } : null }
globalThis.document = page
let city = BUILT, host = {}, asked = [], paths = []
globalThis.fetch = async url => {
  // (The page's `/bay/` is beside its own modules, here on disk.)
  const at = new URL(url, origin), name = at.pathname.split('/').pop(), path = at.protocol === 'file:' ? `/bay/${name}` : at.pathname
  if (name.endsWith('.br')) return new Response(null, { status: 404 })
  asked.push(name + at.search); paths.push(path)
  if (name === 'manifest.json') return new Response(city.manifest)
  const bytes = name.startsWith('rules') ? host[path] ?? rules : host[path] ?? host[name + at.search] ?? host[name]
  return bytes ? new Response(bytes) : new Response(null, { status: 404 })
}
const { LOCAL } = await import('../page/local.ts')
let copies = 0
/** The streaming modules of a page (or worker) of its own on this city, and what its host has. */
async function opened(on, has, search = '') {
  city = on; host = { ...has }; asked = []; paths = []; LOCAL.pinned = on.pin
  globalThis.location.search = `?bay=1${search}`
  return import(`../page/bay.ts?inputs-${copies++}`)
}
/** A core that says what it was given, by the file's name. */
function core(change = {}) {
  const memory = new WebAssembly.Memory({ initial: 1 }), got = {}
  let size = 0
  const takes = name => () => { got[name] = Buffer.from(new Uint8Array(memory.buffer, 8, size)).toString(); return 0 }
  return { got, core: { memory, bay_begin() {}, bay_room: n => { size = n; return 8 }, bay_hero(sort) { (got.heroes ??= []).push(sort) }, bay_landmarks() {},
    world_rules_load: takes('rules'), world_tunnel_load: takes('tunnels.bin'), world_landmark_load: takes('landmarks.bin'),
    bay_marks: takes('marks-squares.bin'), bay_kerbs: takes('kerbs.bin'), bay_bridges: takes('bridges.bin'), ...change } }
}
const packs = CELLS.filter(name => name !== 'heroes.json')
const own = got => { assert.equal(got.rules, String(rules)); for (const name of packs) assert.equal(got[name], String(sideFiles[name]), name) }
/** `console` kept quiet while `run` does: what a page says of a file that is not there is not this check's. */
async function quietly(run) {
  const { error, warn } = console, said = []
  console.error = console.warn = (...what) => said.push(what.join(' '))
  try { return [await run(), said] } finally { Object.assign(console, { error, warn }) }
}
const HERO = { sort: 7, at: [551000, 4180000], toward: [551010, 4180000], foot: 3 }
const without = name => Object.fromEntries(Object.entries(sideFiles).filter(([is]) => is !== name))

test('the page makes a core of the very files its release names', async () => {
  const bay = await opened(BUILT, sideFiles), { got, core: made } = core()
  await bay.prepare(made); own(got)
  assert.deepEqual(asked.filter(name => name.includes('?v=')), [])
  bay.runsOn(`/page/core.wasm?v=${sha('core')}`); assert.equal(await bay.buildingRelease(), BUILT.pin.release)
})

for (const how of ['missing', 'changed']) test(`a ${how} file is no city, whichever it is`, () => quietly(async () => {
  for (const name of CELLS) {
    const bay = await opened(BUILT, how === 'missing' ? without(name) : { ...sideFiles, [name]: Buffer.from(name === 'heroes.json' ? JSON.stringify([HERO]) : 'another') })
    await assert.rejects(bay.prepare(core().core), new RegExp(`${name.replace('.', '\\.')} is ${how === 'missing' ? 'missing' : 'not the one'}`), name)
    // Put right on the host, the same page can go on: a failure is not remembered.
    host = { ...sideFiles }
    const { got, core: made } = core()
    await bay.prepare(made); own(got)
  }
}))

test('an older copy in a cache is asked for again by its digest', async () => {
  const stale = Object.fromEntries(CELLS.flatMap(name => [[name, Buffer.from(name === 'heroes.json' ? JSON.stringify([HERO]) : 'an older one')], [`${name}?v=${sha(sideFiles[name])}`, sideFiles[name]]]))
  const bay = await opened(BUILT, stale), { got, core: made } = core()
  await bay.prepare(made); own(got); assert.equal(got.heroes, undefined, 'the older list named a landmark')
})

test('a core that cannot take one of them, or refuses it, is refused', async () => {
  const bay = await opened(BUILT, sideFiles)
  for (const [take, name] of [['bay_kerbs', 'kerbs'], ['bay_bridges', 'bridges'], ['world_tunnel_load', 'tunnels'], ['world_landmark_load', 'landmarks'], ['bay_marks', 'marks']]) for (const is of [undefined, () => -1]) {
    await quietly(() => assert.rejects(bay.prepare(core({ [take]: is }).core), new RegExp(name), `${take} ${is ? 'refuses' : 'is not there'}`))
  }
  for (const take of ['world_tunnel_load', 'world_landmark_load']) for (const is of [undefined, () => -1]) await assert.rejects(bay.applyPlacePacks(core({ [take]: is }).core), /this city is bound to/)
  const { got, core: made } = core(); await bay.applyPlacePacks(made); assert.equal(got['landmarks.bin'], String(sideFiles['landmarks.bin']))
  const bare = await opened(BUILT, sideFiles, '&heroes=0'); await assert.rejects(bare.prepare(core().core), /leaves landmarks out/)
})

test('the marks a page draws are the release\'s own or none', async () => {
  let bay = await opened(BUILT, sideFiles); assert.equal(Buffer.from(await bay.marks()).toString(), String(sideFiles['marks.bin']))
  for (const files of [without('marks.bin'), { ...sideFiles, 'marks.bin': Buffer.from('another') }]) {
    bay = await opened(BUILT, files)
    const [drawn, said] = await quietly(() => bay.marks())
    assert.equal(drawn, null); assert.match(said.join('\n'), /marks\.bin/)
  }
})

/** A module with nothing in it, told from another by its bytes alone. */
const wasm = name => Buffer.concat([Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, 0, name.length + 1, name.length]), Buffer.from(name)])
const cored = cityOf({ ...buildings, coreSha256: sha(wasm('page')), serverCoreSha256: sha(wasm('server')) })
/** Boots a page's core as the game does, on what its host gives at the one address, and counts the cores made of it. */
async function booted(on, bytes, headers = {}) {
  const bay = await opened(on, sideFiles), files = globalThis.fetch, { instantiate } = WebAssembly, { got, core: made } = core()
  let cores = 0
  globalThis.fetch = async url => String(url).endsWith('/core.wasm') ? new Response(bytes, { headers }) : files(url)
  WebAssembly.instantiate = async () => { cores++; return { exports: made } }
  try { return { opened: await bay.openPageCore(`${origin}assets/core.wasm`).then(() => true, e => e.message), cores, got } } finally { globalThis.fetch = files; WebAssembly.instantiate = instantiate }
}

test('a page plays a rebuilt city only on a core its release names, by the bytes it runs', () => quietly(async () => {
  // Compiled as they stream in, or, where the host does not say what they are, once they are all there.
  for (const headers of [{ 'content-type': 'application/wasm' }, {}]) {
    for (const name of ['page', 'server']) { const is = await booted(cored, wasm(name), headers); assert.equal(is.opened, true); assert.equal(is.cores, 1); own(is.got) }
    const other = await booted(cored, wasm('newer'), headers)
    assert.match(other.opened, /built with engine core .* this page has/); assert.equal(other.cores, 0, 'no world was made on it')
    assert.equal((await booted(PLAIN, wasm('newer'), headers)).opened, true, 'an ordinary city plays on any')
  }
  // Where a page cannot tell what it runs, it does not play it either.
  const { crypto } = globalThis
  Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true })
  try { assert.equal((await booted(cored, wasm('page'))).cores, 0) } finally { Object.defineProperty(globalThis, 'crypto', { value: crypto, configurable: true }) }
}))

test('the shops and plazas a page asks for are the release\'s own or none', async () => {
  const name = 'places.json', fresh = `${name}?v=${sha(placesFile)}`, text = bytes => bytes && Buffer.from(bytes).toString()
  let bay = await opened(BUILT, { ...sideFiles, [name]: placesFile })
  await bay.prepare(core().core); assert.ok(!asked.some(file => file.startsWith(name)), 'no core waits for them')
  assert.equal(text(await bay.placesData()), String(placesFile)); assert.ok(!asked.includes(fresh))
  bay = await opened(BUILT, { [name]: Buffer.from('an older one'), [fresh]: placesFile })
  assert.equal(text(await bay.placesData()), String(placesFile), 'an older copy in a cache')
  bay = await opened(BUILT, { [name]: Buffer.from('another') })
  const [got, said] = await quietly(() => bay.placesData())
  assert.equal(got, null); assert.match(said.join('\n'), /places\.json is not the one/)
  host = { [name]: placesFile }; assert.equal(text(await bay.placesData()), String(placesFile), 'a refusal is not remembered')
  bay = await opened(PLAIN, { [name]: Buffer.from('any') })
  assert.equal(text(await bay.placesData()), 'any'); assert.deepEqual(asked, [name])
})

/** A city as a site has it: its manifest under its release, and there too, on this build's shelf, everything it is bound to. */
const placed = on => ({ ...on, pin: { ...on.pin, manifest: `releases/${on.pin.release}/manifest.json` } })
const shelfOf = on => Object.fromEntries(Object.entries({ ...sideFiles, 'places.json': placesFile, [`rules-${sha(rules)}.bin`]: rules }).map(([name, bytes]) => [`/releases/${on.pin.release}/bay/${name}`, bytes]))
/** What the next build put at `/bay/`: other bytes under every name, and none of the rules this city had. */
const next = Object.fromEntries([...BUILDING_INPUTS, 'places.json'].map(name => [`/bay/${name}`, Buffer.from(name === 'heroes.json' ? JSON.stringify([HERO]) : `the next city's ${name}`)]))

test('a page still open on a city finds all of it after the next build replaced /bay/', () => quietly(async () => {
  const A = placed(BUILT), text = bytes => bytes && Buffer.from(bytes).toString()
  // Pinned in the page, or told by a server or a loose folder only once the pointer and the manifest are read.
  for (const pinned of [true, false]) {
    const bay = await opened(A, { ...next, ...shelfOf(A), 'current.json': Buffer.from(JSON.stringify(A.pin)) }), { got, core: made } = core()
    if (!pinned) LOCAL.pinned = undefined
    try {
      await bay.prepare(made); own(got); assert.equal(got.heroes, undefined, 'the next city\'s landmarks')
      assert.equal(text(await bay.marks()), String(sideFiles['marks.bin'])); assert.equal(text(await bay.placesData()), String(placesFile))
      if (pinned) assert.deepEqual(paths.filter(path => path.startsWith('/bay/')), [], 'nothing of the next city was even asked for')
    } finally { LOCAL.pinned = A.pin }
  }
  // With its own shelf gone as well (after the time a deploy carries it) there is no city, and never the next one's.
  const gone = await opened(A, next)
  await assert.rejects(gone.prepare(core().core), /not the one|missing/)
  assert.equal(await gone.marks(), null); assert.equal(await gone.placesData(), null)
  // What lies on the shelf is checked like anything else.
  await assert.rejects((await opened(A, { ...next, ...shelfOf(A), [`/releases/${A.pin.release}/bay/kerbs.bin`]: Buffer.from('another') })).prepare(core().core), /kerbs\.bin is not the one/)
  // An ordinary city has no shelf and asks for none.
  const plain = await opened(placed(PLAIN), next), { got, core: made } = core()
  await plain.prepare(made); assert.equal(got['kerbs.bin'], 'the next city\'s kerbs.bin'); await plain.marks(); await plain.placesData()
  assert.deepEqual(paths.filter(path => /\/releases\/.*\/bay\//.test(path)), [])
}))

test('a landmark whose detail does not load is no ground in a rebuilt city, and an ordinary one goes on', async () => {
  const { createResidency } = await import('../page/bay/residency.ts')
  const box = { id: 7, minX: 0, minZ: 0, maxX: 100, maxZ: 100, replacesLot: false, steps: [1] }
  const asks = async (buildingInputs, pack, takes = 0) => {
    const memory = new WebAssembly.Memory({ initial: 1 }), tally = { failed: 0 }
    let detail = pack, tiles = 0
    const made = { memory, bay_begin() {}, bay_room: () => 8, bay_load() { tiles++; return 0 }, bay_drop() {}, world_landmark_load: () => takes }
    const { ground } = createResidency({ STREAM: true, owns: true, DEVICE: 'phone', HOLD: { keep: [9, 9, 9], pageKeep: [9, 9, 9], bytes: 0 } },
      { where: async () => ({ levels: [{ size: 2500, gstep: 10 }, { size: 10000, gstep: 20 }, { size: 40000, gstep: 80 }] }) }, { levels: () => [], toldKeep: [9, 9, 9] }, { tileBuild: new WeakMap() },
      { acquireTile: async () => ({ body: new ArrayBuffer(64), release() {} }), tileCache: { isBreadcrumbTile: () => false } }, tally, [made], async () => {},
      { buildingInputs, landmarkDemandBoxes: async () => [box], getLandmarkPack: async () => detail && detail.slice(0) })
    const first = await ground(made, 200, 200, 300, 300, 1), before = tiles
    detail = new ArrayBuffer(8)
    return { first, before, tally, again: takes ? null : await ground(made, 200, 200, 300, 300, 1), tiles }
  }
  const lost = await asks(buildings.inputs, null)
  assert.equal(lost.first, 'failed'); assert.equal(lost.before, 0, 'no tile was made without it'); assert.match(lost.tally.lastError, /landmark 7 did not load/)
  assert.equal(lost.again, null, 'the next ask has it'); assert.equal(lost.tiles, 1)
  assert.equal((await asks(buildings.inputs, new ArrayBuffer(8), -1)).first, 'failed', 'one the core refuses')
  const { warn } = console; console.warn = () => {}
  try { for (const [pack, takes] of [[null, 0], [new ArrayBuffer(8), -1]]) { const is = await asks(undefined, pack, takes); assert.equal(is.first, null); assert.equal(is.before, 1) } } finally { console.warn = warn }
})

test('an ordinary city takes what it finds, or goes without, as before', async () => {
  let bay = await opened(PLAIN, { ...sideFiles, 'kerbs.bin': Buffer.from('any kerbs') }), { got, core: made } = core()
  await bay.prepare(made)
  assert.equal(got['kerbs.bin'], 'any kerbs'); assert.deepEqual(asked.filter(name => name.includes('?v=')), [])
  bay = await opened(PLAIN, {})
  const bare = core()
  await quietly(() => bay.prepare(bare.core)); assert.deepEqual(Object.keys(bare.got), ['rules'])
})

test('a release that does not name them all is refused before a tile of it is asked for', async () => {
  const { inputs, serverCoreSha256, ...rest } = buildings, short = { ...inputs }
  delete short['kerbs.bin']
  for (const said of [{ ...rest, serverCoreSha256 }, { ...rest, inputs }, { ...rest, serverCoreSha256, inputs: short }, { ...rest, serverCoreSha256, inputs: { ...inputs, 'kerbs.bin': 'no digest' } }, { ...rest, serverCoreSha256, inputs: { ...inputs, 'more.bin': sha('more') } }, { ...buildings, placesSha256: undefined }]) {
    const bay = await opened(cityOf(said), sideFiles)
    await assert.rejects(bay.where(), /does not name its server core and every file/); await assert.rejects(bay.prepare(core().core), /does not name/)
  }
})

test('the landing shows its own cut of the city, by the digests it was given', async () => {
  const cutFiles = { ...sideFiles, 'marks.bin': Buffer.from('a few marks'), 'kerbs.bin': Buffer.from('a few kerbs') }
  LOCAL.bay = { heroes: [], marksSquares: Buffer.from(cutFiles['marks-squares.bin']).toString('base64'), cut: boundTo(cutFiles).inputs }
  try {
    const bay = await opened(BUILT, cutFiles), { got, core: made } = core()
    await bay.prepare(made); assert.equal(got['kerbs.bin'], 'a few kerbs')
    await assert.rejects(bay.buildingRelease(), /shows a part of the city/)
    await quietly(async () => assert.rejects((await opened(BUILT, sideFiles)).prepare(core().core), /kerbs\.bin is not the one/))
    delete LOCAL.bay.cut['kerbs.bin']
    await assert.rejects((await opened(BUILT, cutFiles)).prepare(core().core), /what its city is cut to/)
    // Squares embedded in a page of the whole city are checked as well.
    LOCAL.bay = { marksSquares: Buffer.from('others').toString('base64') }
    await quietly(async () => assert.rejects((await opened(BUILT, { ...sideFiles, 'marks-squares.bin': Buffer.from('others') })).prepare(core().core), /marks-squares\.bin is not the one/))
  } finally { delete LOCAL.bay }
})

const buffers = files => Object.fromEntries(Object.entries({ squares: 'marks-squares.bin', kerbs: 'kerbs.bin', bridges: 'bridges.bin', landmarks: 'landmarks.bin', tunnels: 'tunnels.bin' }).map(([key, name]) => [key, files[name] ? new Uint8Array(files[name]).buffer : null]))

test('a server\'s process holds the release with its own files, and with no others', async () => {
  const held = files => ({ pointer: `${origin}current.json`, read: async url => new Response(String(url).endsWith('current.json') ? JSON.stringify(BUILT.pin) : BUILT.manifest),
    heroes: [HERO], heroesFile: files['heroes.json'] ? new Uint8Array(files['heroes.json']).buffer : null, rules: new Uint8Array(rules).buffer, ...buffers(files) })
  const bay = await opened(BUILT, {}), { got, core: made } = core()
  await bay.hold(held(sideFiles)); await bay.prepare(made); own(got)
  assert.equal(got.heroes, undefined, 'the list is read from the file that was checked, not from what is said beside it')
  for (const name of CELLS) {
    await assert.rejects((await opened(BUILT, {})).hold(held({ ...sideFiles, [name]: Buffer.from('another') })), new RegExp(name.replace('.', '\\.')), name)
    // Without one a release can be held, to read its tiles, but no core is made of it.
    const part = await opened(BUILT, {}); await part.hold(held(without(name)))
    await assert.rejects(part.prepare(core().core), /is missing|cannot load/, name)
  }
  assert.deepEqual(asked, [], 'nothing was asked of a host')
})

test('an offline copy is whole only with each of them, as the release names it', async () => {
  const { planPlace } = await import('../page/offline.ts')
  const base = new URL(`releases/${BUILT.pin.release}/manifest.json`, origin), objects = [[`rules-${sha(rules)}.bin`, rules], ...Object.entries(sideFiles), ['places.json', placesFile]].map(([name, bytes]) => ({ path: `bay/${name}`, sha256: sha(bytes), bytes: bytes.length, wire: bytes.length }))
  const plan = has => planPlace({ ...JSON.parse(BUILT.manifest), offline: { manifestBytes: 1, wire: 1, objects: has } }, BUILT.pin.release, base, 'desktop')
  assert.equal(plan(objects).city.buildingRules, sha(rules))
  // Where the page asks for them first, and downloaded once.
  for (const o of objects) assert.equal(plan(objects).city.files[`/releases/${BUILT.pin.release}/${o.path}`], o.sha256, o.path)
  assert.equal(new Set(plan(objects).objects.map(o => o.hash)).size, plan(objects).objects.length)
  for (const name of [...BUILDING_INPUTS, 'places.json']) {
    assert.throws(() => plan(objects.filter(o => o.path !== `bay/${name}`)), new RegExp(`missing the bound ${name}`))
    assert.throws(() => plan(objects.map(o => o.path === `bay/${name}` ? { ...o, sha256: sha('another') } : o)), new RegExp(`missing the bound ${name}`))
  }
})

// Last: from here on this is a worker, which has no document.
test('a worker makes its cores of what its page checked, and of nothing its page does not name', async () => {
  delete globalThis.document
  const told = { tiles: {}, heroes: [], ...buffers(sideFiles), rules: new Uint8Array(rules).buffer, buildingRules: sha(rules), buildingInputs: buildings.inputs }
  const worker = async (message, has = {}) => {
    globalThis.self = new EventTarget()
    const bay = await opened(BUILT, has)
    self.dispatchEvent(new MessageEvent('message', { data: structuredClone(message) }))
    return bay
  }
  let made = core()
  await (await worker(told)).prepare(made.core); own(made.got); assert.deepEqual(asked, [])
  for (const key of ['squares', 'kerbs', 'bridges', 'landmarks', 'tunnels']) await assert.rejects((await worker({ ...told, [key]: null })).prepare(core().core), /this city is bound to/, key)
  await assert.rejects((await worker({ ...told, buildingInputs: undefined })).prepare(core().core), /names no files/)
  // What the page did not hand over, the worker asks for itself, and checks.
  const { kerbs, ...rest } = told
  made = core(); await (await worker(rest, sideFiles)).prepare(made.core); own(made.got)
  await quietly(async () => assert.rejects((await worker(rest, { ...sideFiles, 'kerbs.bin': Buffer.from('another') })).prepare(core().core), /kerbs\.bin is not the one/))
  // One that starts again after the next build replaced it asks where its page says the city's own files stay.
  const A = placed(BUILT)
  made = core(); await (await worker({ ...rest, buildingShelf: `${origin}releases/${A.pin.release}/bay/` }, { ...next, ...shelfOf(A) })).prepare(made.core); own(made.got)
})

test('a worker outside the Bay can start without a city port', { timeout: 3000 }, async () => {
  delete globalThis.document
  globalThis.self = new EventTarget()
  globalThis.location.search = ''
  asked = []
  const bay = await import('../page/bay.ts?worker-without-city')
  assert.equal(bay.ON, false)
  await bay.prepare(core().core)
  assert.deepEqual(asked, [])
})
