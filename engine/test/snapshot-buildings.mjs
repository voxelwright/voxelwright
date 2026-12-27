// Saved edits belong to one city (#2580). A snapshot of a world with rebuilt buildings names its release, and every
// path that takes or restores one compares it before anything changes. Synthetic data, no core.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'

const sha = data => createHash('sha256').update(data).digest('hex')
const origin = 'https://example.test/'
const rules = Uint8Array.of(42), CORE = 'the core it was built with', BUILT = '/assets/core-1.wasm'
const survey = sha('survey'), other = sha('another selection')
const manifest = JSON.stringify({ version: 1, frame: '10n4250', credits: [], names: {}, levels: [],
  buildings: { version: 1, source: survey, rulesSha256: sha(rules), coreSha256: sha(CORE) } })
const release = sha(manifest)
const plainPin = { version: 1, release: survey, manifest: 'survey.json', rulesSha256: sha('palette') }
const builtPin = { version: 1, release, manifest: 'manifest.json', rulesSha256: sha(rules), buildings: 1 }

// Written by the encoder that shipped before a snapshot could name a city.
const OLD = 'v1.H4sIAAAAAAAA_z2MwQqDMBiD3yXnH6liYesb7OxReiha5o9dK211iPjuwyIjBEISvgMuhBkKo9lBWKY98ZCgDryj2Tjv3WCchaoJ0abMec0cPJSoJCHzx967qORJiKuzCao_MLMfocpj7IYQLQjss42bcYW2BPY5QTWnJtiRr9z3gi41VN8SxYIemvq2JPnfWpKleWpN-Bo3v3w3WecuUK3PH_1AYA3aAAAA'
const base = { look: 'day', physics: { gravityScale: 1, restitution: 0.5, timeScale: 0.5 }, rules: [{ kind: 'timedScore', interval: 1, points: 2 }] }
const wire = [[0, 0, 0, 2, 1, 1, 1, 1, 0, 1, 0, 0, 8], [4, 0, 0, 5, 1, 1, 1, 1, 4, 5, 0, 0, 9]]
const pack = (version, data) => `${version}.${gzipSync(JSON.stringify(data)).toString('base64url')}`
const unpack = payload => gunzipSync(Buffer.from(payload.slice(3), 'base64url')).toString()

// The dialog on a document of plain objects: enough to press its buttons and read what it says.
const elements = []
const element = tag => {
  const heard = {}
  const el = { tagName: tag, textContent: '', value: '', hidden: false, open: false, dataset: {}, style: {}, children: [], heard,
    classList: { add() {}, remove() {}, toggle() {} },
    append(...cs) { this.children.push(...cs) }, remove() {}, replaceChildren(...cs) { this.children = cs },
    setAttribute() {}, removeAttribute() {}, select() {}, removeEventListener() {},
    addEventListener(kind, fn) { heard[kind] = fn },
    showModal() { this.open = true }, close() { this.open = false } }
  elements.push(el)
  return el
}
globalThis.location = new URL(`${origin}?bay=1`)
globalThis.document = { body: element('body'), head: element('head'), createElement: element,
  getElementById: id => id === 'realm' ? { textContent: JSON.stringify({ release: 'current.json', pinned: plainPin }) } : null,
  querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
Object.defineProperty(globalThis, 'history', { configurable: true, value: { replaceState(_, __, url) { location.hash = url } } })
let clipboard = ''
Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async t => { clipboard = t }, readText: async () => clipboard } })
let served = null
const reads = []
globalThis.fetch = async url => {
  const file = new URL(url, origin).pathname.slice(1)
  reads.push(file)
  if (`/${file}` === BUILT) return new Response(CORE)
  if (file === 'assets/core-2.wasm') return new Response('a newer core')
  if (file === 'world.json') return new Response(JSON.stringify(builtPin))
  return file === 'manifest.json' && served ? new Response(served) : new Response(null, { status: 404 })
}

const { decodeWorldSnapshot, encodeWorldSnapshot, readSnapshotPortal, requireSameBuildings, snapshotPortal } = await import('../page/realms.ts')
const { parseSnapshotUrl, snapshotUrl } = await import('../page/pillars-ui.ts')
const { LOCAL } = await import('../page/local.ts')
const { buildingRelease, runsOn, setRulesPack, streamedRules } = await import('../page/bay.ts')
const { createLiveRules, createRecore } = await import('../../games/voxels-world/places/sf/main/tools-api.ts')
const { createPillarsLoop } = await import('../page/pillars-loop.ts')

/** The game's own loop over a world that writes down whatever is done to it. */
function page(hash = '') {
  location.hash = hash
  elements.length = 0
  const done = [], notices = [], tempo = { rate: 1 }
  const edits = [{ box: [8, 0, 0, 9, 1, 1], words: Int32Array.of(1, 1, 8, 9, 0, 0, 7) }]
  const nothing = () => {}
  const march = new Proxy({ lookTheme: 'natural', motionBlur: 0, setLookTheme: t => { done.push(`look ${t}`); return t } },
    { get: (o, k) => k in o ? o[k] : /^set|^push/.test(String(k)) ? nothing : null })
  const loop = createPillarsLoop({
    gpu: { device: {}, format: 'bgra8unorm' }, march, tempo, moving: new Map(), folkSeen: new Map(), limbs: {}, limp: new Set(),
    world: { done: () => edits, editsFromSnapshot: e => e, onPillarEvents: null },
    core: { world_kind: () => 0, ground_at: () => 0 }, hud: { notice: text => notices.push(text) },
    staff: { held: false, gun: null }, alive: { riding: null, inside: false, where: () => null },
    smoke: { smokeGrid: null }, debris: {}, water: { poolBounds: { active: false }, columns: 0 }, ragdolls: {},
    pose: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, query: new URLSearchParams(), phone: false, bayOn: true,
    far: { minigame: async () => { done.push('rules') } },
    view: () => ({ eye: [0, 0, 0], forward: [0, 0, -1] }), canvasSize: () => [1, 1],
    getEars: () => null, getCarPlay: () => null, getFlames: () => new Float32Array(0), getPortalToggle: () => null,
    jumpEye: nothing, make: nothing, flagsNow: () => 0, onReset: nothing,
    applySnapshotEdits: e => done.push(`${e.length} edits`), resetTemporal: () => done.push('picture'),
  })
  loop.openSnapshots()
  const press = label => elements.find(e => e.tagName === 'button' && e.textContent === label).heard.click()
  const field = elements.find(e => e.placeholder === 'Paste snapshot link')
  const said = elements.filter(e => e.tagName === 'output')[0]
  return { loop, done, notices, tempo, said, copy: async () => { clipboard = ''; await press('Copy link'); return clipboard },
    fork: async link => { field.value = link; await press('Paste & Fork') }, drop: () => press('Drop snapshot portal') }
}
const link = payload => `${origin}#snap=${payload}`
const RESTORED = ['2 edits', 'look noir', 'rules', 'picture']
/** Both ways in take it whole. */
async function opens(payload) {
  const visit = page(`#snap=${payload}`)
  assert.equal(await visit.loop.restoreHashSnapshot(), true)
  assert.deepEqual([visit.done, visit.tempo.rate, visit.notices], [RESTORED, 0.5, ['World snapshot restored.']])
  const forked = page()
  await forked.fork(link(payload))
  assert.deepEqual([forked.done, forked.tempo.rate, forked.notices], [RESTORED, 0.5, ['World snapshot forked.']])
}
/** Both ways in refuse it in words, change nothing, and leave the link where it was. */
async function refuses(payload, why) {
  const visit = page(`#snap=${payload}`)
  assert.equal(await visit.loop.restoreHashSnapshot(), false)
  assert.deepEqual([visit.done, visit.tempo.rate], [[], 1])
  assert.equal(visit.notices.length, 1)
  assert.match(visit.notices[0], why)
  assert.equal(location.hash, `#snap=${payload}`)
  const forked = page()
  await forked.fork(link(payload))
  assert.deepEqual([forked.done, forked.tempo.rate, forked.notices], [[], 1, []])
  assert.match(forked.said.textContent, why)
}
const plain = pack('v1', { ...base, look: 'noir', edits: wire })
const built = pack('v2', { ...base, look: 'noir', edits: wire, buildingRelease: release })
const elsewhere = pack('v2', { ...base, look: 'noir', edits: wire, buildingRelease: other })
const MISMATCH = /different city.*Nothing was changed.*Keep the link/

test('an unchanged world keeps the original snapshot format', async () => {
  const snapshot = await decodeWorldSnapshot(OLD)
  assert.deepEqual(snapshot.edits.map(e => [...e.box, ...e.words]), wire)
  assert.deepEqual(snapshot.edits.map(e => !!e.walkInShell), [false, true])
  assert.equal(snapshot.buildingRelease, null)
  const again = await encodeWorldSnapshot(snapshot)
  assert.match(again, /^v1\./)
  assert.equal(unpack(again), JSON.stringify({ look: base.look, physics: base.physics, rules: base.rules, edits: wire, walkInShells: [1] }))
  assert.equal(unpack(again), unpack(OLD))
})

test('a world with rebuilt buildings names its release in links and portals, in a version older pages refuse', async () => {
  const snapshot = { ...await decodeWorldSnapshot(OLD), buildingRelease: release }
  const payload = await encodeWorldSnapshot(snapshot)
  assert.match(payload, /^v2\./)
  assert.equal(JSON.parse(unpack(payload)).buildingRelease, release)
  assert.deepEqual(await decodeWorldSnapshot(payload), snapshot)
  assert.deepEqual(await parseSnapshotUrl(await snapshotUrl(origin, snapshot)), snapshot)
  assert.deepEqual(await readSnapshotPortal(await snapshotPortal(snapshot)), snapshot)
})

test('a malformed identity is neither read nor written', async () => {
  const bad = [undefined, null, '', release.slice(1), release.toUpperCase(), `${release}\n`, [release], { release }, 1]
  for (const buildingRelease of bad) {
    await assert.rejects(decodeWorldSnapshot(pack('v2', { ...base, edits: wire, buildingRelease })), /building release/, String(buildingRelease))
    if (buildingRelease != null) await assert.rejects(encodeWorldSnapshot({ ...base, edits: [], buildingRelease }), /building release/)
  }
  // The version and the identity come together or not at all.
  for (const buildingRelease of [release, null]) await assert.rejects(decodeWorldSnapshot(pack('v1', { ...base, edits: wire, buildingRelease })), /building release/)
  await assert.rejects(decodeWorldSnapshot(pack('v3', { ...base, edits: wire, buildingRelease: release })), /payload or version/)
})

test('only the same city matches', () => {
  for (const here of [null, release]) for (const from of [null, release, other]) {
    const check = () => requireSameBuildings({ ...base, edits: [], buildingRelease: from }, here)
    if (from === here) check()
    else assert.throws(check, MISMATCH)
  }
})

test('the original city takes and restores as before, and refuses a snapshot of rebuilt buildings', async () => {
  LOCAL.pinned = plainPin
  const here = page()
  assert.match(await here.copy(), /#snap=v1\./)
  await here.drop()
  assert.match(here.loop.lastSnapshotPortal.payload, /^v1\./)
  await opens(plain)
  assert.deepEqual(reads, [], 'and asks the network nothing')
  await refuses(built, MISMATCH)
})

test('with the release unreadable nothing is taken or restored', async () => {
  LOCAL.pinned = builtPin
  const here = page('#kept')
  assert.equal(await here.copy(), '')
  await here.drop()
  assert.match(here.said.textContent, /404/)
  assert.deepEqual([here.loop.lastSnapshotPortal, location.hash], [null, '#kept'])
  await refuses(built, /404/)
  await refuses(plain, /404/)
})

test('rebuilt buildings take only their own snapshots', async () => {
  LOCAL.pinned = builtPin
  served = manifest
  await assert.rejects(buildingRelease(), /engine core this city was built with/, 'a page that cannot say its core names no release')
  runsOn(BUILT)
  assert.equal(await buildingRelease(), release)
  const here = page()
  const copied = await here.copy()
  assert.equal((await parseSnapshotUrl(copied)).buildingRelease, release)
  await here.drop()
  assert.equal((await readSnapshotPortal(here.loop.lastSnapshotPortal)).buildingRelease, release)
  assert.match(location.hash, /^#snap=v2\./)
  await opens(built)
  await refuses(plain, MISMATCH)
  await refuses(elsewhere, MISMATCH)
  await refuses(pack('v2', { ...base, look: 'noir', edits: wire }), /building release/)
})

test('a page in a shared world takes the release the world stands on, not its own', async () => {
  LOCAL.pinned = plainPin
  const alone = globalThis.location, { getElementById } = document
  globalThis.location = new URL(`${origin}?shared=1`)
  document.getElementById = id => id === 'ground' ? { textContent: JSON.stringify({ release, pointer: '/world.json', arrive: null, core: sha(CORE) }) } : getElementById(id)
  const shared = await import('../page/bay.ts?shared')
  shared.runsOn(`/page/core.wasm?v=${sha(CORE)}`)
  assert.equal(await shared.buildingRelease(), release)
  // A server mostly runs its own build of the core: what is done there is not named as this release's.
  shared.runsOn(`/page/core.wasm?v=${sha('the server core')}`)
  await assert.rejects(shared.buildingRelease(), /engine core this city was built with/)
  globalThis.location = alone
  document.getElementById = getElementById
})

test('rolling back opens the old save again, and returning opens the new one', async () => {
  LOCAL.pinned = plainPin
  await opens(plain)
  await refuses(built, MISMATCH)
  LOCAL.pinned = builtPin
  await opens(built)
  await refuses(plain, MISMATCH)
})

/** The live rules controller over a core, workers and a world that write down what reaches them. */
function trial() {
  const got = [], memory = new WebAssembly.Memory({ initial: 1 }), worker = name => () => ({ postMessage: ({ rules }) => got.push([name, ...new Uint8Array(rules)]) })
  const inner = { memory, bay_room: () => 8, world_rules_load() { got.push(['core', new Uint8Array(memory.buffer)[8]]); return 0 }, whole_house: () => NaN }
  const live = createLiveRules({ getInner: () => inner, getMoverWorker: worker('mover'), getTileWorker: worker('tile'), resetTaa: () => got.push(['picture']) },
    () => ({ reloadRules: b => got.push(['world', ...b]) }), () => got.push(['sun']))
  return { live, got }
}
const everywhere = n => [['core', n], ['world', n], ['tile', n], ['mover', n], ['sun'], ['picture']]

test('live rules on rebuilt buildings: only the release\'s own, and nothing hears of others', async () => {
  LOCAL.pinned = builtPin
  const { live, got } = trial(), fetched = globalThis.fetch
  globalThis.fetch = async url => /rules-/.test(url) ? new Response(rules) : fetched(url)
  try {
    const cached = () => streamedRules().then(b => [...new Uint8Array(b)])
    assert.deepEqual(await cached(), [42])
    for (const bad of [Uint8Array.of(41), Uint8Array.of(42, 0), Uint8Array.of(41).buffer]) await assert.rejects(live.reloadRules(bad), /rules cannot be replaced/)
    const before = live.getHouseTuning()
    await assert.rejects(live.setHouseTuning({ groundScale: 1.125 }), /rules cannot be replaced/)
    assert.deepEqual([got, await cached(), live.getHouseTuning()], [[], [42], before])
    // The same bytes again rebuild the same city, and its edits still belong to it.
    assert.equal((await live.reloadRules(rules)).ok, true)
    assert.deepEqual([got, await cached(), await buildingRelease()], [everywhere(42), [42], release])
  } finally { globalThis.fetch = fetched }
})

test('a live core is refused on rebuilt buildings before it is fetched', async () => {
  LOCAL.pinned = builtPin
  const swaps = [], world = { options: {}, coreReverted: false, recore: () => swaps.push('world') }
  const recore = createRecore({ world, getInner: () => ({}), swapInner: () => swaps.push('core'), getShadowCoreReverted: () => false }, false)
  reads.length = 0
  await assert.rejects(recore('/assets/core-2.wasm'), /engine core cannot be replaced/)
  assert.deepEqual([swaps, reads.filter(r => /core/.test(r)), await buildingRelease()], [[], [], release])
  // On the original city it goes on to the download, as before.
  LOCAL.pinned = plainPin
  await assert.rejects(recore('/assets/core-2.wasm'), e => !/cannot be replaced/.test(e.message))
  assert.ok(reads.includes('assets/core-2.wasm'))
})

test('rules replaced on a live page leave the release, for good', async () => {
  LOCAL.pinned = builtPin
  setRulesPack(Uint8Array.of(41).buffer)
  setRulesPack(rules.buffer)
  const here = page()
  assert.equal(await here.copy(), '')
  assert.match(here.said.textContent, /rules were replaced/)
  await refuses(built, /rules were replaced/)
  // The original city never bound them, and its trials go on as they did, in the same turn.
  LOCAL.pinned = plainPin
  const { live, got } = trial(), reloaded = live.reloadRules(Uint8Array.of(41))
  assert.deepEqual(got, everywhere(41))
  await reloaded
  await opens(plain)
})

test('a page that has run another core names no release, for good', async () => {
  LOCAL.pinned = builtPin
  const page = await import('../page/bay.ts?newer')
  page.runsOn(BUILT)
  assert.equal(await page.buildingRelease(), release)
  page.runsOn('/assets/core-2.wasm'); page.runsOn(BUILT)
  await assert.rejects(page.buildingRelease(), /engine core this city was built with/)
  // The original city asks nothing of its cores.
  LOCAL.pinned = plainPin
  assert.equal(await page.buildingRelease(), null)
})
