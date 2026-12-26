// Live SF rules need the game controller and a built core. Run with node games/voxels-world/test/sf-live-rules.mjs.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { placeRulesBin } from '../../../engine/sf/place-rules.mjs'

const wasm = new WebAssembly.Module(readFileSync(new URL('../../../engine/page/core.wasm', import.meta.url)))
const core = new WebAssembly.Instance(wasm, {}).exports

// Exercise the live controller without starting a renderer. The copies for new
// cores, makers/pager, tile worker and mover must all follow main-core acceptance.
globalThis.location = new URL('http://localhost/page/tools-api.ts?bay=0')
const { createLiveRules } = await import('../places/sf/main/tools-api.ts')
const { encodeHouses, SIDES } = await import('../../../engine/sf/houses.mjs')
const { streamedRules } = await import('../../../engine/page/bay.ts')
const lotAt = x => encodeHouses([{
  replaces: [x, 200, x + 200, 410], corner: [x, 200], toward: [x + 200, 200], depth: 210, foot: 160,
  style: 'BrickCommercial', trade: 'grocery', floors: 3, streets: ['front', 'right'], groundPattern: 'shop_stair',
  ground: Object.fromEntries(SIDES.map(side => [side, Array(9).fill(0)])),
}])
const lot = lotAt(100)
const city = placeRulesBin()
const ordinary = Buffer.concat([city, lot])
const fitted = Buffer.concat([ordinary, Buffer.from('HSU1\x03\x02\x01\x01'), lot.subarray(8, 120), lot.subarray(128)])
const sent = []
const worker = name => () => ({ postMessage: ({ rules }) => sent.push([name, Buffer.from(rules)]) })
const controller = () => createLiveRules({
  getInner: () => core, getMoverWorker: worker('mover'), getTileWorker: worker('tile'), resetTaa() {},
}, () => ({ reloadRules: bytes => sent.push(['world', Buffer.from(bytes)]) }), () => {})
const live = controller()
for (const bytes of [fitted, ordinary]) {
  const res = await live.reloadRules(bytes)
  assert.equal(res.houses, 1)
  assert.deepEqual(sent.splice(0), [['world', bytes], ['tile', bytes], ['mover', bytes]])
  const tuning = live.getHouseTuning()
  await assert.rejects(live.reloadRules(fitted.subarray(0, -1)), /core rejected/)
  if (bytes === fitted) await assert.rejects(live.setHouseTuning({ groundScale: 0.75 }), /core rejected/)
  assert.deepEqual(live.getHouseTuning(), tuning)
  assert.deepEqual(Buffer.from(await live.getRulesBytes()), bytes)
  assert.deepEqual(Buffer.from(await streamedRules()), bytes)
  assert.deepEqual(sent, [])
  if (bytes === fitted) {
    // A successful tuning change must still use the last accepted corner.
    const tuned = await live.setHouseTuning({ groundScale: 1.125 })
    assert.equal(tuned.tuning.groundScale, 1.125)
    const packed = Buffer.from(await streamedRules())
    assert.deepEqual(packed.subarray(0, -64), fitted)
    assert.deepEqual(sent.splice(0), [['world', packed], ['tile', packed], ['mover', packed]])
    await live.resetHouseTuning()
    assert.deepEqual(live.getHouseTuning(), tuning)
    assert.deepEqual(sent.splice(0), [['world', bytes], ['tile', bytes], ['mover', bytes]])
  }
}
console.log('  ok  live rules commit and forward only accepted packs and tuning')

// Reopening a saved pack must keep its embedded proportions across later edits.
const { attachHouseTuning, HOUSE_TUNING_DEFAULTS } = await import('../../../engine/page/house-tuning.ts')
const savedTuning = { ...HOUSE_TUNING_DEFAULTS, groundScale: 1.125 }
const saved = Buffer.from(attachHouseTuning(fitted, savedTuning))
await live.reloadRules(saved)
assert.deepEqual(live.getHouseTuning(), savedTuning)
assert.deepEqual(Buffer.from(await live.getRulesBytes()), fitted)
assert.deepEqual(sent.splice(0), [['world', saved], ['tile', saved], ['mover', saved]])
const late = controller()
assert.deepEqual(Buffer.from(await late.getRulesBytes()), fitted)
assert.deepEqual(late.getHouseTuning(), savedTuning)
await assert.rejects(live.reloadRules(fitted.subarray(0, -1), { preserveTuning: false }), /core rejected/)
assert.deepEqual(live.getHouseTuning(), savedTuning)
assert.deepEqual(sent, [])
await live.setHouseTuning({ bayWScale: 1.25 })
const updated = Buffer.from(attachHouseTuning(fitted, { ...savedTuning, bayWScale: 1.25 }))
assert.deepEqual(Buffer.from(await streamedRules()), updated)
await live.reloadRules(ordinary, { preserveTuning: false })
assert.deepEqual(live.getHouseTuning(), HOUSE_TUNING_DEFAULTS)
await live.reloadRules(fitted)
assert.deepEqual(Buffer.from(await streamedRules()), fitted)
const starting = controller()
const pending = starting.getRulesBytes()
await starting.reloadRules(ordinary)
assert.deepEqual(Buffer.from(await pending), ordinary)
assert.deepEqual(Buffer.from(await starting.getRulesBytes()), ordinary)
console.log('  ok  saved shop tuning survives edits and clears on an explicit reset')

// Stream actual directory shops, signs and pavement props against two synthetic
// lots with a stub device and flat ground against a straight wall.
const { createNeighborhood } = await import('../src/neighborhood.ts')
const { device } = await import('./lib/struck.mjs')
const { RUN, RUN_FLOATS } = await import('../../../engine/page/shop-joinery.ts')
// C's drawn frontage must remain present while the other lots change.
const memory = new WebAssembly.Memory({ initial: 1 })
const street = {
  memory, bay_street_face_count: () => 1,
  bay_street_faces_local(x, z) {
    const run = new Float32Array(memory.buffer, 0, RUN_FLOATS)
    for (const [k, v] of Object.entries({ x: 800 - x, z: 200 - z, ground: 180, width: 60, nz: 1, height: 35 })) run[RUN[k]] = v
    return 0
  },
}
const shop = (n, x) => ({ n, x, z: 20, c: 'grocery', nx: 0, nz: 1, w: 10, sw: 3, h: 8, p: 'grocery', s: 0, bl: 0, po: 1 })
let scans = 0
const shops = [shop('A', 20), shop('B', 50), shop('C', 80), { ...shop('D', 900), get x() { scans++; return 900 } }]
const pieces = new Set()
const view = { eye: [500, 197, 260] }
const open = (loadPayload, sliceMs, faces) => createNeighborhood({
  device, format: 'rgba16float', hour: () => 12, rain: () => 0, clock: () => 0, shocks: [], loadPayload, sliceMs,
  pieces: { add() {
    const piece = { destroy() { assert.ok(pieces.delete(piece)) } }
    pieces.add(piece)
    return piece
  } },
  land: { ...faces, whole_house: pageCore.whole_house, ground_at: () => 180, top_at: () => 7, world_kind: (x, y, z) => z <= 200 ? 8 : 0 },
})
let hood = null, pageCore = core
const rules = createLiveRules({ getInner: () => pageCore, getNeighborhood: () => hood, resetTaa() {} }, () => ({ reloadRules() {} }), () => {})
const moved = Buffer.concat([city, lotAt(400)])
const active = () => hood.inspect().shops.map(s => s.name).sort()
const check = expected => {
  assert.deepEqual(hood.spots(50, 20, 70).filter(s => s.kind === 'shop').map(s => s.name).sort(), expected)
  assert.deepEqual(active(), expected)
  assert.deepEqual(hood.visibleSigns().map(s => s.title).sort(), expected)
  assert.deepEqual(hood.near(50, 20, 70).shops.map(s => s.name).sort(), expected)
  assert.equal(hood.stats.totalShops, expected.length + 1)
  assert.equal(hood.stats.parodyShops, expected.length + 1)
}
await rules.reloadRules(city)
const payload = { shops, plazas: [] }
hood = await open(async () => payload, 1, street)
hood.frame(view)
await Promise.resolve()
check(['A', 'B', 'C'])
const at = x => [...pieces].filter(p => Math.abs(p.pos[0] - x * 10) < 100)
assert.equal(hood.goods().fronts, 1)
const adjacent = at(80)
assert.ok(adjacent.length && at(20).length)
const visitors = () => hood.settled().map(person => Math.round(person.at[0] / 100))
hood.folk(view, 0)
assert.deepEqual(visitors().sort(), [2, 5, 8])
await rules.reloadRules(ordinary)
assert.deepEqual(active(), ['B', 'C'], 'a covered shop retires before the next frame')
assert.deepEqual(at(20), [])
assert.equal(hood.goods().fronts, 1)
assert.deepEqual(visitors().sort(), [5, 8])
assert.deepEqual(hood.visibleSigns().map(s => s.title).sort(), ['B', 'C'])
check(['B', 'C'])
scans = 0
await rules.reloadRules(fitted)
await assert.rejects(rules.reloadRules(fitted.subarray(0, -1)), /core rejected/)
assert.equal(scans, 0, 'same lots and rejected packs leave the directory alone')
assert.ok(hood.built)
check(['B', 'C'])
const visitor = hood.settled().find(person => person.at[0] > 700)
hood.claim({ x: visitor.at[0], z: visitor.at[2] })
await rules.reloadRules(moved)
assert.deepEqual(active(), ['A', 'C'])
check(['A', 'C'])
hood.folk(view, 0)
assert.deepEqual(visitors(), [2], 'the player still has the spot at C')
await rules.reloadRules(city)
hood.frame(view)
assert.deepEqual(active(), ['A', 'B', 'C'], 'rollback refreshes even at a stationary eye')
check(['A', 'B', 'C'])
assert.ok(adjacent.every(p => pieces.has(p)), 'the unaffected display stays put')
hood.reset()
assert.equal(hood.settled().length, 0)
assert.equal(pieces.size, 0)

// The controller predates this neighborhood. Its first payload is still in flight.
const loading = Promise.withResolvers()
hood = await open(() => loading.promise)
hood.frame(view)
// The land stub still points at the old page core. Use the one that accepted the pack.
pageCore = new WebAssembly.Instance(wasm, {}).exports
await rules.reloadRules(ordinary)
loading.resolve(payload)
await loading.promise
check(['B', 'C'])
await rules.reloadRules(city)
check(['A', 'B', 'C'])
hood.reset()
console.log('  ok  live directory follows accepted lot changes, relocation and rollback across neighborhood loads')

// Stop at the first yield after putting down a display, before the shop
// has joined activeShops. It must never finish using the previous grid.
hood = await open(async () => payload, 0)
hood.frame(view)
await Promise.resolve()
for (let i = 0; i < 100 && !pieces.size; i++) hood.frame(view)
assert.ok(at(50).length)
assert.deepEqual(active(), [])
await rules.reloadRules(moved)
assert.equal(at(50).length, 0)
check(['A', 'C'])
console.log('  ok  replacing a lot cancels its unfinished storefront and removes partial props')

// A café beside the lot can use both sides of its patio only while
// the neighboring door is absent. Its own wall never changes.
hood.reset()
const cafe = { ...shop('Patio', 37), c: 'coffee', p: 'patio', sw: 4 }
const door = { ...shop('Door', 40), p: 'none' }
hood = await open(async () => ({ shops: [cafe, door], plazas: [] }))
hood.frame(view)
await Promise.resolve()
const seats = () => hood.spots(37, 20, 12).filter(s => s.kind === 'patio').length
assert.equal(seats(), 4)
const inDoor = () => [...pieces].filter(p => Math.abs(p.pos[0] - 400) <= 12.5)
assert.ok(inDoor().length)
await rules.reloadRules(city)
assert.equal(seats(), 2, 'the returning doorway displaces the neighboring table')
assert.equal(inDoor().length, 0)
await rules.reloadRules(moved)
assert.equal(seats(), 4, 'covering the doorway frees the patio again')
console.log('  ok  changing lots restores doorway clearance on adjacent patios')
