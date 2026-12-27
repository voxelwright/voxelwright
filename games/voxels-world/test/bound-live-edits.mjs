// Live rules and live cores on a city with rebuilt buildings (#2580): its saved edits belong to its release, so nothing
// may put other buildings under them. Synthetic data, no built core. What a snapshot itself takes is
// engine/test/snapshot-buildings.mjs.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { boundTo } from '../../../engine/test/lib/bound-city.mjs'

const sha = data => createHash('sha256').update(data).digest('hex')
const origin = 'https://example.test/', rules = Uint8Array.of(42), CORE = 'the core it was built with', BUILT = '/assets/core-1.wasm'
const manifest = JSON.stringify({ version: 1, frame: '10n4250', credits: [], names: {}, levels: [],
  buildings: { version: 1, source: sha('survey'), rulesSha256: sha(rules), coreSha256: sha(CORE), ...boundTo() } })
const release = sha(manifest)
const plainPin = { version: 1, release: sha('survey'), manifest: 'survey.json', rulesSha256: sha('palette') }
const builtPin = { version: 1, release, manifest: 'manifest.json', rulesSha256: sha(rules), buildings: 1 }

globalThis.location = new URL(`${origin}?bay=1`)
globalThis.document = { getElementById: id => id === 'realm' ? { textContent: JSON.stringify({ release: 'current.json', pinned: plainPin }) } : null,
  querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} }
const files = { [BUILT]: CORE, '/assets/core-2.wasm': 'a newer core', '/manifest.json': manifest }
const reads = []
globalThis.fetch = async url => {
  const file = new URL(url, origin).pathname
  reads.push(file)
  if (file.endsWith(`rules-${sha(rules)}.bin`)) return new Response(rules)
  return file in files ? new Response(files[file]) : new Response(null, { status: 404 })
}

const { LOCAL } = await import('../../../engine/page/local.ts')
const { buildingRelease, runsOn, streamedRules } = await import('../../../engine/page/bay.ts')
const { createLiveRules, createRecore } = await import('../places/sf/main/tools-api.ts')
runsOn(BUILT)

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
  const { live, got } = trial()
  const cached = () => streamedRules().then(b => [...new Uint8Array(b)])
  assert.deepEqual(await cached(), [42])
  for (const bad of [Uint8Array.of(41), Uint8Array.of(42, 0), Uint8Array.of(41).buffer]) await assert.rejects(live.reloadRules(bad), /rules cannot be replaced/)
  const before = live.getHouseTuning()
  await assert.rejects(live.setHouseTuning({ groundScale: 1.125 }), /rules cannot be replaced/)
  assert.deepEqual([got, await cached(), live.getHouseTuning()], [[], [42], before])
  // The same bytes again rebuild the same city, and its edits still belong to it.
  assert.equal((await live.reloadRules(rules)).ok, true)
  assert.deepEqual([got, await cached(), await buildingRelease()], [everywhere(42), [42], release])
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
  assert.ok(reads.includes('/assets/core-2.wasm'))
})

test('live rules on the original city reach everything in the same turn, as before', async () => {
  LOCAL.pinned = plainPin
  const { live, got } = trial(), reloaded = live.reloadRules(Uint8Array.of(41))
  assert.deepEqual(got, everywhere(41))
  await reloaded
  assert.equal(await buildingRelease(), null)
})
