// Unit & shipping-gate tests for the decoupled reusable WHL1 wheel asset library (#1094):
//   1. WHL1 binary encode/decode roundtrip (3 LODs, uint16/uint32, bounds & corruption checks).
//   2. Strict in-game wheel ID validation (zero real-world vehicle or wheel brand tokens).
//   3. Full audit of every shipped pack under engine/page/wheels/*.bin (outward CCW winding, zero degenerates,
//      LOD1/LOD2 triangle/vertex budgets, filename-to-header ID match).
//   4. WheelLibrary cache + hot-swap inside wheels() (decoupled reusable wheel sharing & swapping across vehicles).
//   5. huskWheelVehicle forwards HSK1 header.wheelId into WheelLook.wheelId.
//
// Run with: node --test engine/test/wheel-pack.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { here } from './kit.mjs'
import { huskCandidate } from '../page/husk-candidate.ts'

globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
globalThis.GPUBufferUsage ??= { VERTEX: 0x0020, INDEX: 0x0010, COPY_DST: 0x0008, UNIFORM: 0x0040 }
globalThis.GPUTextureUsage ??= { TEXTURE_BINDING: 0x0004 }

const {
  WHEEL_PACK_MAGIC,
  WHEEL_VERT_FLOATS,
  assertValidWheelId,
  clearWheelPackCache,
  decodeWheelPack,
  encodeWheelPack,
  getCachedWheelPack,
  isValidWheelId,
  onWheelPackLoaded,
  registerWheelPack,
  wheelPackUrls,
} = await import('../page/wheel-pack.ts')
const { buildWheelMeshIndexed, wheels } = await import('../page/wheels.ts')
const { huskWheelVehicle } = await import('../page/husk-view.ts')
const { assemblerPython, inspectWheelPackFile, packWheelFromCrop } = await import('../sf/wheel-pack.mjs')
const { writePng } = await import('../sf/detail.mjs')
const { HERO_VEHICLES } = await import('../sf/hero-vehicles.mjs')

const EXPECTED_SHIPPED = [
  'adler_v8',
  'caliber_hawk',
  'kensho_pious',
  'kensho_rove',
  'marconi_polygon',
  'richter_k3',
  'steiner_990',
  'toro_furia',
]

test('wheel ID validator allows strictly in-game IDs and rejects real-world brand tokens', () => {
  for (const ok of [...EXPECTED_SHIPPED, 'valor_duelist', 'marconi_3', 'custom_wheel_01', 'spoke-5-dark']) {
    assert.equal(isValidWheelId(ok), true, `expected valid in-game wheel ID: ${ok}`)
    assert.equal(assertValidWheelId(ok), ok)
  }
  // Encode disallowed real-world brand tokens in base64 so zero literal brand strings appear in the repo.
  const b64 = (s) => Buffer.from(s, 'base64').toString('utf8')
  const badIds = [
    '',
    'UpperCase',
    '../escape',
    'has spaces',
    `${b64('Ym13')}_wheel`,
    `${b64('cG9yc2NoZQ==')}_turbo`,
    `${b64('bWljaGVsaW4=')}_sport`,
    `${b64('YmJz')}_mesh`,
    `${b64('YnJlbWJv')}_caliper`,
    `${b64('dG95b3Rh')}_${b64('cmF2NA==')}`,
    `${b64('bWVyY2VkZXM=')}_gt`,
    `${b64('bGFtYm9yZ2hpbmk=')}_sv`,
    `${b64('YXN0b25tYXJ0aW4=')}_gt`,
  ]
  for (const bad of badIds) {
    assert.equal(isValidWheelId(bad), false, `must reject invalid/brand-tainted wheel ID: ${bad}`)
    assert.throws(() => assertValidWheelId(bad), /wheel ID|brand/)
  }
})

test('WHL1 binary container roundtrips 3 indexed LODs and rejects corrupt buffers', () => {
  const lods = [
    buildWheelMeshIndexed({ spokes: 5, paired: true, size: 0.70 }, 0),
    buildWheelMeshIndexed({ spokes: 5, paired: true, size: 0.70 }, 1),
    buildWheelMeshIndexed({ spokes: 5, paired: true, size: 0.70 }, 2),
  ]
  const bytes = encodeWheelPack({
    id: 'test_wheel_01',
    source: 'procedural',
    rimShare: 0.70,
    spokeCount: 5,
    style: 'two-tone-machined',
    tread: 'rib',
    shoulder: 0.35,
    lettering: true,
    caliper: [0.65, 0.08, 0.06],
    cap: [0.08, 0.09, 0.11],
    finish: { color: [0.62, 0.64, 0.68], metallic: 0.88, roughness: 0.20, clearcoat: 0.80 },
  }, lods)
  assert.equal(String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]), WHEEL_PACK_MAGIC)

  const decoded = decodeWheelPack(bytes)
  assert.equal(decoded.header.id, 'test_wheel_01')
  assert.equal(decoded.header.rimShare, 0.70)
  assert.equal(decoded.lods.length, 3)
  for (let i = 0; i < 3; i++) {
    assert.equal(decoded.lods[i].vertexCount, lods[i].vertexCount)
    assert.equal(decoded.lods[i].indexCount, lods[i].indexCount)
    assert.equal(decoded.lods[i].indexFormat, lods[i].indexFormat)
    assert.equal(decoded.lods[i].vertices.length, lods[i].vertexCount * WHEEL_VERT_FLOATS)
    assert.deepEqual(decoded.lods[i].indices, lods[i].indices)
  }

  // Corrupt magic must throw
  const badMagic = bytes.slice()
  badMagic[0] = 0x58
  assert.throws(() => decodeWheelPack(badMagic), /WHL1/)
  // Truncated buffer must throw
  assert.throws(() => decodeWheelPack(bytes.subarray(0, 64)), /truncated|too short|out of bounds/)
  // Missing or out-of-range rimShare must throw at decode boundary
  const badRim = encodeWheelPack({
    id: 'test_wheel_02',
    source: 'procedural',
    rimShare: Number.NaN,
    tread: 'rib',
    shoulder: 0.35,
    lettering: true,
    caliper: [0.65, 0.08, 0.06],
    cap: [0.08, 0.09, 0.11],
    finish: { color: [0.62, 0.64, 0.68], metallic: 0.88, roughness: 0.20, clearcoat: 0.80 },
  }, lods)
  assert.throws(() => decodeWheelPack(badRim), /rimShare/)
})

test('every shipped wheel pack in engine/page/wheels/*.bin passes full geometry, winding, LOD, and brand hygiene audit', () => {
  const dir = join(here, 'page', 'wheels')
  const files = readdirSync(dir).filter((f) => f.endsWith('.bin')).sort()
  assert.ok(files.length >= EXPECTED_SHIPPED.length, `expected at least ${EXPECTED_SHIPPED.length} shipped wheel packs, found ${files.length}`)
  const ids = new Set()
  for (const file of files) {
    const bytes = readFileSync(join(dir, file))
    const info = inspectWheelPackFile(file, bytes)
    ids.add(info.id)
    assert.equal(info.audit.lods.length, 3)
    for (const lod of info.audit.lods) {
      assert.equal(lod.inward, 0, `${file} L${lod.lod}: zero inward triangles`)
      assert.equal(lod.degenerate, 0, `${file} L${lod.lod}: zero degenerate triangles`)
    }
    assert.ok(info.audit.lods[0].triangles >= 2000, `${file} L0 must have rich bespoke geometry`)
    assert.ok(info.audit.lods[1].triangles <= Math.max(1400, info.audit.lods[0].triangles * 0.45), `${file} L1 fits the middle budget`)
    assert.ok(info.audit.lods[2].triangles <= 120 && info.audit.lods[2].vertices <= 80, `${file} L2 fits far budget`)
  }
  for (const req of EXPECTED_SHIPPED) {
    assert.ok(ids.has(req), `missing shipped wheel pack ${req}.bin`)
  }
  // Every registered hero vehicle binds a valid wheelId whose pack exists in engine/page/wheels/
  // and whose authored rimShare matches the car's valet tyre spec within <= 0.03 (staggered axles rescaled on upload).
  const packRimShare = new Map()
  for (const file of files) {
    const info = inspectWheelPackFile(file, readFileSync(join(dir, file)))
    packRimShare.set(info.id, info.header.rimShare)
  }
  for (const car of Object.values(HERO_VEHICLES)) {
    const wid = car.wheels?.wheelId
    assert.ok(wid && isValidWheelId(wid), `hero car ${car.id} must bind a valid in-game wheelId (got ${wid})`)
    assert.ok(ids.has(wid), `hero car ${car.id} binds wheelId ${wid} which is missing from engine/page/wheels/`)
  }
  const valetDir = join(here, 'page', 'valet')
  for (const valetFile of readdirSync(valetDir).filter((f) => f.endsWith('.json'))) {
    const rec = JSON.parse(readFileSync(join(valetDir, valetFile), 'utf8'))
    const wid = rec.motor?.wheels?.wheelId
    // The scooter's own mesh carries its two wheels.
    if (valetFile === 'scooter.json') { assert.equal(wid, undefined); continue }
    assert.ok(wid && isValidWheelId(wid), `valet ${valetFile} must bind a wheelId (got ${wid})`)
    // A Factory car's wheel ships beside its packs in the release, where the build reads it (factory-car.mjs).
    if (!packRimShare.has(wid)) continue
    const frontSize = rec.motor?.wheels?.size
    const rearSize = rec.motor?.wheels?.rear?.size ?? frontSize
    if (typeof frontSize === 'number') {
      const target = 0.5 * (frontSize + rearSize)
      const actual = packRimShare.get(wid)
      assert.ok(Math.abs(actual - target) <= 0.03, `valet ${valetFile} (${wid}) rimShare ${actual} diverges from car spec ${target.toFixed(3)}`)
    }
  }
})

/** A five-spoke wheel drawn square on a light backdrop, its tyre `d` px across. */
function drawnWheel(size, d) {
  const data = new Uint8Array(size * size * 4)
  const c = (size - 1) / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const r = Math.hypot(x - c, y - c) / (d / 2)
      const spoke = Math.cos(5 * Math.atan2(y - c, x - c)) > 0.6
      const v = r > 1 ? 225 : r > 0.74 ? 28 : r > 0.68 ? 205 : r < 0.2 || spoke ? 190 : 45
      data.set([v, v, v, 255], (y * size + x) * 4)
    }
  }
  return writePng(size, size, data)
}

test('a standalone single-view wheel crop of 175 px or more packs into WHL1 (#2097)', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vw-crop-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const at = (name, size, d) => {
    const p = join(dir, name)
    writeFileSync(p, drawnWheel(size, d))
    return p
  }
  assert.throws(() => packWheelFromCrop(at('small.png', 160, 140), { id: 'crop_wheel' }), /at least 175 px/)
  if (!existsSync(assemblerPython())) return t.skip(`no assembler Python at ${assemblerPython()} (engine/sf/assemble/README.md)`)
  const { bytes, audit, meta } = packWheelFromCrop(at('wheel.png', 240, 204), { id: 'crop_wheel' })
  const info = inspectWheelPackFile('crop_wheel.bin', bytes)
  assert.equal(info.audit.lods.length, 3)
  for (const lod of audit.lods) assert.equal(lod.degenerate + lod.inward, 0, `L${lod.lod} mesh is clean`)
  assert.equal(meta.ok, true)
  assert.ok(Math.abs(meta.rim_share - 0.72) < 0.06, `the rim share ${meta.rim_share} is read off the whole tyre (drawn about 0.72)`)
  // A big canvas round a small tyre passes the size gate and is refused on the tyre itself.
  assert.throws(() => packWheelFromCrop(at('far.png', 240, 120), { id: 'crop_wheel' }), /under 175 px/)
})

test('only an explicit local candidate can replace a preloaded starter wheel', () => {
  const url = 'http://127.0.0.1:8080/sf/?husk=trial&huskAs=hoshi_wrt&huskWheel=richter_k3'
  const local = huskCandidate(url)
  assert.equal(local.id, 'hoshi_wrt')
  assert.equal(local.core, '/workbench/asset/trial.json')
  assert.equal(local.pack('phone'), '/workbench/asset/husk/trial.phone.bin')
  assert.deepEqual(wheelPackUrls('richter_k3', url), ['/workbench/asset/wheels/richter_k3.bin'])
  for (const other of [url.replace('127.0.0.1', 'example.org'), url.replace('trial', '..%2Ftrial'),
    url.replace('hoshi_wrt', 'x%2Fy'), url + '&huskCars=0', url + '&stage=workbench']) {
    assert.equal(huskCandidate(other), null)
    assert.ok(wheelPackUrls('richter_k3', other)[0].includes('/page/wheels/'))
  }
  assert.ok(wheelPackUrls('richter_k3', url.split('&huskWheel')[0])[0].includes('/page/wheels/'))
})

test('WheelLibrary cache & wheels() share and hot-swap reusable WHL1 packs across vehicles', async () => {
  clearWheelPackCache()
  const urls = wheelPackUrls('richter_k3')
  assert.ok(urls.some((u) => u.includes('wheels/richter_k3.bin')), 'URL resolver targets wheels/<id>.bin')

  const raw = readFileSync(join(here, 'page', 'wheels', 'richter_k3.bin'))
  const decoded = decodeWheelPack(raw)
  let notified = null
  const unsub = onWheelPackLoaded((id) => { notified = id })
  registerWheelPack(raw)
  unsub()
  assert.equal(notified, 'richter_k3')
  assert.equal(getCachedWheelPack('richter_k3')?.header.id, 'richter_k3')

  // Verify wheels() binds the registered WHL1 LOD0 indexCount and batches two cars wearing the same wheelId into 1 draw call
  const drawCalls = []
  const device = {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createTexture: () => ({ createView: () => ({}) }),
    createSampler: () => ({}),
    createBuffer: (d) => ({ label: d.label ?? '', size: d.size, usage: d.usage }),
    createRenderPipeline: (d) => ({ label: d.label ?? '' }),
    createRenderPipelineAsync: async (d) => ({ label: d.label ?? '' }),
    queue: { writeBuffer() {} },
  }
  const sys = await wheels(device, 'bgra8unorm', device.createBuffer({ size: 64, usage: 0 }))
  const feet = [
    { at: [37, 3.5, 3.5], reach: 5.5, steers: true, drives: false },
    { at: [37, 3.5, 19.0], reach: 5.5, steers: true, drives: false },
    { at: [10, 3.5, 3.5], reach: 5.5, steers: false, drives: true },
    { at: [10, 3.5, 19.0], reach: 5.5, steers: false, drives: true },
  ]
  const carA = { id: 1, pos: [0, 8, 60], rot: [0, 0, 0, 1], size: [47, 18, 23], low: [0, 0, 0], bornLow: [0, 0, 0], bornCom: [23.5, 9, 11.5], front: 0, steerLimit: 0.5, topSpeed: 400, feet, look: { wheelId: 'richter_k3' }, hasFine: true, fwdSpeed: 0 }
  const carB = { ...carA, id: 2, pos: [28, 8, 60], look: { wheelId: 'richter_k3' } }
  sys.step(1 / 60, [carA, carB], () => 0)
  const target = { color: {}, depth: {}, size: [1280, 720], format: 'bgra8unorm' }
  const view = { eye: [0, 14, 0], forward: [0, 0, 1], right: [1, 0, 0], up: [0, 1, 0], tanHalf: 0.5 }
  assert.equal(sys.prepare(target, view), true)
  sys.record({
    setPipeline() {}, setBindGroup() {}, setVertexBuffer() {}, setIndexBuffer() {},
    drawIndexed(indexCount, instanceCount) { drawCalls.push({ indexCount, instanceCount }) },
  })
  assert.equal(drawCalls.length, 1, 'two cars sharing wheelId richter_k3 batch into 1 instanced drawIndexed call')
  assert.equal(drawCalls[0].instanceCount, 8, 'all 8 wheels drawn in one instanced batch')
  assert.equal(drawCalls[0].indexCount, decoded.lods[0].indexCount, 'uses bespoke WHL1 LOD0 geometry')

  // Verify huskWheelVehicle forwards HSK1 header.wheelId
  const v = huskWheelVehicle({
    parts: [],
    lengthMm: 4600,
    wheelId: 'toro_furia',
    wheels: [
      { name: 'front_left', axle: 'front', centre: [60, 14, -36], radius: 14, width: 10 },
      { name: 'front_right', axle: 'front', centre: [60, 14, 36], radius: 14, width: 10 },
      { name: 'rear_left', axle: 'rear', centre: [-60, 14, -36], radius: 14, width: 10 },
      { name: 'rear_right', axle: 'rear', centre: [-60, 14, 36], radius: 14, width: 10 },
    ],
  }, [0, 0, 0], [0, 0, 0, 1])
  assert.equal(v.look?.wheelId, 'toro_furia', 'huskWheelVehicle forwards HSK1 header.wheelId')
})
