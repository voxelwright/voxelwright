// Live SF rules need the game controller and a built core. Run with node games/voxels-world/test/sf-live-rules.mjs.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { overlay } from '../../../engine/test/sf-overlay.mjs'
import { placeRulesBin } from '../../../engine/sf/place-rules.mjs'

const wasm = new WebAssembly.Module(readFileSync(new URL('../../../engine/page/core.wasm', import.meta.url)))
const core = new WebAssembly.Instance(wasm, {}).exports

// Exercise the live controller without starting a renderer. The copies for new
// cores, makers/pager, tile worker and mover must all follow main-core acceptance.
globalThis.location = new URL('http://localhost/page/tools-api.ts?bay=0')
const { createLiveRules } = await import('../places/sf/main/tools-api.ts')
const { encodeHouses, readHouses, SIDES } = await import('../../../engine/sf/houses.mjs')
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

// The same house file goes through the offline build and the live server.
const dist = mkdtempSync(join(tmpdir(), 'sf-live-'))
try {
  mkdirSync(join(dist, 'sf'))
  writeFileSync(join(dist, 'sf/index.html'), '<body></body>')
  const houses = join(dist, 'shops.hse1')
  const ordered = fitted.subarray(ordinary.length - lot.length)
  const order = ordered.subarray(lot.length)
  const change = (bytes, i) => {
    const copy = Buffer.from(bytes)
    copy[i] ^= 1
    return copy
  }
  writeFileSync(houses, ordered)
  assert.deepEqual(encodeHouses(readHouses(houses)), ordered)
  const bare = lot.subarray(0, 120)
  const legacy = Buffer.concat([bare, Buffer.from('HSX1\x01\0\0\0'), Buffer.alloc(8)])
  for (const bytes of [bare, legacy, lot]) assert.deepEqual(encodeHouses(bytes), bytes)
  const two = Buffer.concat([Buffer.from('HSE1\x02\0\0\0'), ...Array(2).fill(lot.subarray(8, 120)),
    Buffer.from('HSX2\x02\0\0\0'), ...Array(2).fill(lot.subarray(128)), order])
  const stale = change(ordered, 32) // width in cm, even when the decoded width rounds to the same value
  const wrongPlan = change(change(ordered, 134), lot.length + 126) // exact extras, no ShopStair
  for (const bad of [
    ordered.subarray(0, -1), Buffer.concat([ordered, order]), Buffer.concat([ordered, Buffer.from([0])]),
    change(ordered, 124), change(ordered, lot.length + 4), change(ordered, lot.length + 6),
    stale, change(ordered, 129), wrongPlan, two,
  ]) assert.throws(() => encodeHouses(bad))
  console.log('  ok  only an exact, unique and buildable corner order passes the house reader')

  const serve = () => overlay(dist, new URL('../../../engine', import.meta.url).pathname, { houses, liveReload: true })
  writeFileSync(houses, stale)
  await assert.rejects(serve(), /HSU1/)
  writeFileSync(houses, ordered)
  const site = await serve()
  try {
    const post = (path, body = {}) => fetch(site.url + '/__vw-live/' + path, { method: 'POST', body: JSON.stringify(body) })
    const get = async path => Buffer.from(await (await fetch(site.url + path)).arrayBuffer())
    assert.deepEqual(await get('/bay/rules-' + 'a'.repeat(64) + '.bin'), fitted)
    assert.equal((await post('reload-rules')).status, 200)
    for (const bad of [stale, lot, ordered.subarray(0, -1)]) {
      writeFileSync(houses, bad)
      assert.equal((await post('reload-rules')).status, 400)
      assert.deepEqual(await get('/__vw-live/rules.bin'), fitted)
    }
    assert.equal((await post('set-files', { houses: houses + '.missing' })).status, 400)
    const status = await (await fetch(site.url + '/__vw-live/status')).json()
    assert.equal(status.houses, houses)
    assert.equal(status.version, 1)
    writeFileSync(houses, ordered)
    assert.equal((await post('reload-rules')).status, 200)
    assert.deepEqual(await get('/bay/rules.bin'), fitted)
    const plain = join(dist, 'ordinary.hse1')
    writeFileSync(plain, lot)
    assert.equal((await post('set-files', { houses: plain })).status, 200)
    assert.deepEqual(await get('/__vw-live/rules.bin'), ordinary)
    console.log('  ok  cold and live rules preserve orders, reject failed replacements and allow explicit removal')
  } finally { await site.stop() }

  // Exercise live-dev's directory watcher. An atomic replacement can preserve size and mtime.
  const swap = bytes => {
    writeFileSync(houses + '.tmp', bytes)
    utimesSync(houses + '.tmp', 100, 100)
    renameSync(houses + '.tmp', houses)
  }
  swap(ordered)
  const dev = spawn(process.execPath, [
    new URL('../../../engine/sf/live-dev.mjs', import.meta.url).pathname,
    '--no-watch-ts', '--port', '0', '--dist', dist, '--houses', houses,
  ], { timeout: 15000 })
  const exit = once(dev, 'exit')
  const line = async (input, pattern) => {
    for await (const text of createInterface({ input })) if (pattern.test(text)) return text.match(pattern)[0]
    assert.fail(`live-dev exited before ${pattern}`)
  }
  try {
    const url = await line(dev.stdout, /http:\/\/127\.0\.0\.1:\d+/)
    const events = await fetch(url + '/__vw-live/events', { signal: AbortSignal.timeout(10000) })
    const failed = line(dev.stderr, /rules reload failed/)
    swap(stale)
    await failed
    const revised = Buffer.from(ordered)
    revised.set([1, 2, 1], lot.length + 5)
    swap(revised)
    const message = JSON.parse((await line(Readable.fromWeb(events.body), /^data: .*"kind":"rules".*/)).slice(6))
    assert.equal(message.version, 1)
    assert.equal(message.note, 'shops.hse1')
    const response = await fetch(url + '/__vw-live/rules.bin?v=1')
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.concat([placeRulesBin(), revised]))
    console.log('  ok  watched replacements announce only the corrected order')
  } finally {
    dev.kill()
    await exit
  }
} finally { rmSync(dist, { recursive: true, force: true }) }
