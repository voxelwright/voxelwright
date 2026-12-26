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
const lot = encodeHouses([{
  replaces: [100, 200, 300, 410], corner: [100, 200], toward: [300, 200], depth: 210, foot: 160,
  style: 'BrickCommercial', trade: 'grocery', floors: 3, streets: ['front', 'right'], groundPattern: 'shop_stair',
  ground: Object.fromEntries(SIDES.map(side => [side, Array(9).fill(0)])),
}])
const ordinary = Buffer.concat([placeRulesBin(), lot])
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
