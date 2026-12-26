// JS <-> Rust Wasm round-trip tests for the `ARC1` compositional building-traits trailer (#2580).
// Verifies:
//   1. `buildingKey` bit-for-bit parity with Rust `houses::record::key(low, high)`.
//   2. Empty `encodeBuildingTraits([])` emits 0 bytes (default `rules-<sha>.bin` unchanged).
//   3. `encodeBuildingTraits` / `decodeBuildingTraits` round-trip, sorting, validation, and
//      `readBuildingTraits` on both JSON (`[...]` and `{ traits: [...] }`) and binary `.bin` files.
//   4. Live `core.wasm` `world_rules_load` accepts `WRL1 + ARC1`, `WRL1 + HSE1 + ARC1`, and
//      `WRL1 + ARC1 + HSE1`, and rejects malformed `ARC1` trailers without trapping.
//
//   node engine/test/place-rules-arc1.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ARC1_RECORD_BYTES,
  BAY_FORMS,
  GROUND_STYLES,
  MAGIC_ARC1,
  ROOF_EDGES,
  TRAIT_SOCKETS,
  WINDOW_STYLES,
  buildingKey,
  decodeBuildingTraits,
  encodeBuildingTraits,
  placeRulesBin,
  readBuildingTraits,
} from '../sf/place-rules.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ENGINE = dirname(HERE)

let passed = 0
const check = (name, fn) => {
  fn()
  passed++
  console.log(`  ok  ${name}`)
}

check('buildingKey matches Rust houses::record::key bit-for-bit including clamping', () => {
  // Hand-computed against `corner(v) = clamp(v + 2^20, 0, 2^21 - 1)`, `size(a,b) = clamp(b - a, 0, 2047)`:
  const low = [520_100, 665_200]
  const high = [520_260, 665_300]
  const expected =
    (BigInt(520_100 + (1 << 20)) << 43n) |
    (BigInt(665_200 + (1 << 20)) << 22n) |
    (160n << 11n) |
    100n
  assert.equal(buildingKey(low, high), expected)
  assert.equal(buildingKey([...low, ...high]), expected)

  // Negative corners and > 2047 span clamp cleanly.
  const neg = buildingKey([-50, -100], [5000, 3000])
  const negExpected =
    (BigInt(-50 + (1 << 20)) << 43n) |
    (BigInt(-100 + (1 << 20)) << 22n) |
    (2047n << 11n) |
    2047n
  assert.equal(neg, negExpected)
})

check('empty traits emit zero bytes so default rules-<sha>.bin stays bit-for-bit identical', () => {
  assert.equal(encodeBuildingTraits([]).byteLength, 0)
  assert.equal(encodeBuildingTraits(null).byteLength, 0)
  assert.deepEqual(decodeBuildingTraits(new Uint8Array(0)), [])
})

check('encodeBuildingTraits / decodeBuildingTraits sorts, round-trips, and rejects invalid inputs', () => {
  const recA = {
    bounds: [520_200, 665_200, 520_360, 665_300],
    wall: 256 * 23 + 3,
    trim: 256 * 47 + 4,
    floors: 3,
    bayForm: 'recessed',
    bayCount: 4,
    ground: 'shop',
    roofEdge: 'parapet',
    sockets: ['sockets_authoritative', 'fire_escape'],
    baseKind: 256 * 45 + 4,
    windowStyle: 'sash',
  }
  const recB = {
    low: [520_000, 665_100],
    high: [520_180, 665_210],
    wall: 256 * 163 + 4,
    trim: 256 * 3 + 4,
    floors: 6,
    bay_form: BAY_FORMS.canted,
    bay_count: 3,
    ground: GROUND_STYLES.lobby_portal,
    roof_edge: ROOF_EDGES.cornice,
    sockets: TRAIT_SOCKETS.central_portal | TRAIT_SOCKETS.garages | TRAIT_SOCKETS.two_fire_escapes | TRAIT_SOCKETS.dark_base,
    base_kind: 256 * 13 + 4,
    window_style: 'arched',
  }

  // Pass intentionally unsorted [recA, recB]; encoder must sort ascending by key.
  const bytes = encodeBuildingTraits([recA, recB])
  assert.equal(bytes.byteLength, 8 + 2 * ARC1_RECORD_BYTES)
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  assert.equal(dv.getUint32(0, true), MAGIC_ARC1)
  assert.equal(dv.getUint32(4, true), 2)

  const decoded = decodeBuildingTraits(bytes)
  assert.equal(decoded.length, 2)
  assert.ok(decoded[0].key < decoded[1].key, 'records must be sorted ascending by key')
  assert.equal(decoded[0].key, buildingKey(recB.low, recB.high))
  assert.equal(decoded[0].floors, 6)
  assert.equal(decoded[0].bayForm, BAY_FORMS.canted)
  assert.equal(decoded[0].bayCount, 3)
  assert.equal(decoded[0].ground, GROUND_STYLES.lobby_portal)
  assert.equal(decoded[0].roofEdge, ROOF_EDGES.cornice)
  assert.equal(decoded[0].windowStyle, WINDOW_STYLES.arched)
  assert.equal(decoded[1].key, buildingKey(recA.bounds))
  assert.equal(decoded[1].bayForm, BAY_FORMS.recessed)
  assert.equal(decoded[1].bayCount, 4)
  assert.equal(decoded[1].sockets, TRAIT_SOCKETS.authoritative | TRAIT_SOCKETS.fire_escape)

  // Duplicate keys and invalid enum values throw RangeError.
  assert.throws(() => encodeBuildingTraits([recA, recA]), RangeError)
  assert.throws(() => encodeBuildingTraits([{ ...recA, bayForm: 7 }]), RangeError)
  assert.throws(() => encodeBuildingTraits([{ ...recA, ground: 8 }]), RangeError)
  assert.throws(() => encodeBuildingTraits([{ ...recA, roofEdge: 6 }]), RangeError)
  assert.throws(() => encodeBuildingTraits([{ ...recA, windowStyle: 6 }]), RangeError)
  assert.throws(() => encodeBuildingTraits([{ ...recA, sockets: 0x80 }]), RangeError)

  // Corrupt binary fails decode cleanly.
  assert.throws(() => decodeBuildingTraits(bytes.subarray(0, bytes.byteLength - 4)), RangeError)
  const badMagic = bytes.slice()
  badMagic[0] ^= 0xff
  assert.throws(() => decodeBuildingTraits(badMagic), RangeError)
})

check('readBuildingTraits reads JSON array, JSON { traits }, and binary ARC1 files identically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-arc1-'))
  try {
    const sample = [
      {
        bounds: [200, 200, 360, 300],
        wall: 1024,
        trim: 512,
        floors: 3,
        bayForm: 'recessed',
        bayCount: 4,
        ground: 'shop',
        roofEdge: 'parapet',
        sockets: ['authoritative', 'fire_escape'],
        baseKind: 768,
        windowStyle: 'grouped',
      },
    ]
    const expected = encodeBuildingTraits(sample)
    const jsonArrPath = join(dir, 'arr.json')
    const jsonObjPath = join(dir, 'obj.json')
    const binPath = join(dir, 'traits.bin')
    writeFileSync(jsonArrPath, JSON.stringify(sample))
    writeFileSync(jsonObjPath, JSON.stringify({ traits: sample }))
    writeFileSync(binPath, expected)

    assert.deepEqual(readBuildingTraits(jsonArrPath), expected)
    assert.deepEqual(readBuildingTraits(jsonObjPath), expected)
    assert.deepEqual(readBuildingTraits(binPath), expected)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// Live Wasm check against `engine/page/core.wasm`.
const wasmBytes = readFileSync(join(ENGINE, 'page', 'core.wasm'))
const mod = await WebAssembly.compile(wasmBytes)
const core = new WebAssembly.Instance(mod, {}).exports

const stageAndLoadRules = (bytes) => {
  const ptr = core.bay_room(bytes.byteLength)
  new Uint8Array(core.memory.buffer, ptr, bytes.byteLength).set(bytes)
  return core.world_rules_load()
}

check('core.wasm world_rules_load accepts WRL1+ARC1, WRL1+HSE1+ARC1, and WRL1+ARC1+HSE1, rejecting malformed ARC1', () => {
  const wrl1 = placeRulesBin()
  const arc1 = encodeBuildingTraits([
    {
      bounds: [200, 200, 360, 300],
      wall: 3 | (23 << 8),
      trim: 4 | (47 << 8),
      floors: 3,
      bayForm: 'recessed',
      bayCount: 4,
      ground: 'shop',
      roofEdge: 'parapet',
      sockets: ['authoritative', 'fire_escape'],
      baseKind: 4 | (45 << 8),
      windowStyle: 'sash',
    },
  ])
  // Minimal valid 0-house HSE1 section (`'HSE1'` + `count = 0`).
  const hse1 = new Uint8Array([0x48, 0x53, 0x45, 0x31, 0, 0, 0, 0])

  const concat = (...parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
    let off = 0
    for (const p of parts) {
      out.set(p, off)
      off += p.byteLength
    }
    return out
  }

  assert.ok(stageAndLoadRules(wrl1) >= 1, 'plain WRL1 must load')
  assert.ok(stageAndLoadRules(concat(wrl1, arc1)) >= 1, 'WRL1 + ARC1 must load')
  assert.ok(stageAndLoadRules(concat(wrl1, hse1, arc1)) >= 1, 'WRL1 + HSE1 + ARC1 must load')
  assert.ok(stageAndLoadRules(concat(wrl1, arc1, hse1)) >= 1, 'WRL1 + ARC1 + HSE1 must load')

  // Duplicate ARC1 and truncated ARC1 must return -1 without trapping.
  assert.equal(stageAndLoadRules(concat(wrl1, arc1, arc1)), -1, 'duplicate ARC1 must be rejected')
  assert.equal(stageAndLoadRules(concat(wrl1, arc1.subarray(0, arc1.byteLength - 4))), -1, 'truncated ARC1 must be rejected')
})

// Exercise the live controller without starting a renderer. The copies for new
// cores, makers/pager, tile worker and mover must all follow main-core acceptance.
globalThis.location = new URL('http://localhost/page/tools-api.ts?bay=0')
const { createLiveRules } = await import('../../games/voxels-world/places/sf/main/tools-api.ts')
const { encodeHouses, SIDES } = await import('../sf/houses.mjs')
const { streamedRules } = await import('../page/bay.ts')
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
passed++
console.log('  ok  live rules commit and forward only accepted packs and tuning')

// Reopening a saved pack must keep its embedded proportions across later edits.
const { attachHouseTuning, HOUSE_TUNING_DEFAULTS } = await import('../page/house-tuning.ts')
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
passed++
console.log('  ok  saved shop tuning survives edits and clears on an explicit reset')

console.log(`place-rules-arc1 OK: ${passed}/${passed} checks passed`)
