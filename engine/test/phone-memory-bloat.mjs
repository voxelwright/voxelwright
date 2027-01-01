// Regression checks for iPhone jetsam OOM fixes (#2509):
// 1. Compact landmark bricks & spatial on-demand landmark loading in Wasm (zero visual compromise).
// 2. Real GPU eviction of far sculpted cars via `evictModel` (keeping `demoteToLod2 === false` intact).
// 3. Hardware ASTC 4x4 / BC7 compression for sculpted car textures (4x VRAM reduction).
// 4. Releasing disabled GPU pass targets (`releaseSplitRefl`, `releaseRestirPacked`, `releaseHalfGbuf`).
// 5. Right-sized phone `pagedBudget` default (80 MiB vs 112 MiB).
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import {
  LANDMARK_STUB_STEP,
  boxesOverlap,
  computeLandmarkBoxes,
  createLandmarkDemandStore,
  wantedLandmarkStep,
} from '../page/bay/landmark-demand.ts'
import { streamLandmarksInto } from '../page/bay/prepare.ts'
import { createHuskResidency, NEED_RIDDEN } from '../page/husk-residency.ts'
import { createHuskStreet } from '../page/husk-street.ts'
import { createHuskGpu } from '../page/husk-view.ts'
import { releaseHalfGbuf, releaseRestirPacked, releaseSplitRefl } from '../page/march/resources.ts'
import { BrickPages, pagedBudget, PHONE_DEFAULT_POOL_MIB, PHONE_MIN_POOL_MIB } from '../page/paged-bricks.ts'
import { SectorUploadRing } from '../page/sector-upload.ts'
import { defaultSculptedCarManifest } from '../page/sculpted-car-manifest.ts'
import { createModelSlots } from '../page/sculpted-car-runtime/slots.ts'
import { createTierStorage } from '../page/sculpted-car-runtime/upload.ts'
import { measureSculpted } from '../page/sculpted-car-measure.ts'
import { createVehicleDamageBridge } from '../page/vehicle-damage-bridge.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ENGINE_DIR = path.resolve(__dirname, '..')

let passed = 0
const check = async (name, fn) => {
  await fn()
  passed++
  console.log(`ok ${name}`)
}

// ── WebGPU constants needed in Node ──
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32,
  UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512,
}
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16,
}
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }

function makeTrackingGpuDevice(features = []) {
  const buffers = []
  const textures = []
  const featureSet = new Set(features)
  const makeBuf = (d) => {
    const ab = new ArrayBuffer(d.size)
    const entry = {
      label: d.label, size: d.size, destroyed: false,
      getMappedRange: () => ab,
      unmap() {},
      destroy() { entry.destroyed = true },
    }
    buffers.push(entry)
    return entry
  }
  const makeTex = (d) => {
    const entry = {
      label: d.label, format: d.format, size: d.size, mipLevelCount: d.mipLevelCount ?? 1, destroyed: false,
      createView: () => ({ label: `${d.label}-view` }),
      destroy() { entry.destroyed = true },
    }
    textures.push(entry)
    return entry
  }
  const device = {
    features: featureSet,
    limits: { minStorageBufferOffsetAlignment: 256 },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      submit() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
    createBuffer: makeBuf,
    createTexture: makeTex,
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createShaderModule: ({ label }) => ({ label, getCompilationInfo: async () => ({ messages: [] }) }),
    createRenderPipeline: (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
    createRenderPipelineAsync: async (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
    createComputePipeline: (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
    createComputePipelineAsync: async (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
    createCommandEncoder: () => ({
      beginComputePass: () => ({ setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} }),
      copyBufferToTexture() {},
      finish: () => ({}),
    }),
  }
  return { device, buffers, textures }
}

await check('compact landmarks + spatial on-demand stubs cut Wasm boot memory from ~44.6 MB to < 6 MB', async () => {
  const lndPath = path.join(ENGINE_DIR, 'sf/landmarks/landmarks.bin.br')
  const heroesPath = path.join(ENGINE_DIR, 'sf/heroes.json')
  const wasmPath = path.join(ENGINE_DIR, 'page/core.wasm')
  const raw = zlib.brotliDecompressSync(fs.readFileSync(lndPath))
  const copy = new Uint8Array(raw.byteLength)
  copy.set(raw)
  const store = createLandmarkDemandStore(copy.buffer)
  assert.ok(store, 'splitLandmarkBundle parses SF landmarks.bin')
  await store.ready()

  assert.ok(store.stubBundle.byteLength < 1024 * 1024, `stub bundle ${store.stubBundle.byteLength} bytes < 1 MiB`)
  assert.ok(store.storedBytes() < 10 * 1024 * 1024, `compressed JS store ${store.storedBytes()} bytes < 10 MiB`)

  const heroes = JSON.parse(fs.readFileSync(heroesPath, 'utf8'))
  const boxes = computeLandmarkBoxes(heroes, store.meta)
  assert.ok(boxes.length >= 20, `computed ${boxes.length} landmark world boxes`)
  for (const b of boxes) {
    assert.ok(b.maxX > b.minX && b.maxZ > b.minZ, `valid box for landmark ${b.id}`)
    assert.equal(wantedLandmarkStep(b, 1), 1, `fine range always requests full step=1 for ${b.id}`)
    assert.equal(wantedLandmarkStep(b, 8), 1, `L0 tile range always requests full step=1 for ${b.id}`)
    const coarse = wantedLandmarkStep(b, 16)
    assert.ok(coarse >= 1 && coarse <= 16, `coarse step ${coarse} within [1..16] for ${b.id}`)
    assert.equal(boxesOverlap(b.minX, b.minZ, b.minX + 1, b.minZ + 1, b), true)
    assert.equal(boxesOverlap(b.maxX + 100, b.maxZ + 100, b.maxX + 200, b.maxZ + 200, b), false)
  }

  const wasm = fs.readFileSync(wasmPath)
  // 1) Stub boot in core.wasm
  const { instance: stubInst } = await WebAssembly.instantiate(wasm, {})
  const stubCore = stubInst.exports
  streamLandmarksInto(stubCore, store.stubBundle, LANDMARK_STUB_STEP)
  stubCore.bay_room(0)
  const stubMem = stubCore.memory.buffer.byteLength
  assert.ok(stubMem < 6 * 1024 * 1024, `stub boot Wasm ${stubMem} bytes < 6 MiB (was 44.63 MiB)`)
  for (const m of store.meta) {
    assert.equal(stubCore.world_landmark_min_step(m.id), LANDMARK_STUB_STEP, `landmark ${m.id} starts as stub`)
    assert.ok(Number.isFinite(stubCore.hero_reach(m.id, 0)), `landmark ${m.id} reach registered from stub`)
  }

  // 2) On-demand coarse load -> full upgrade -> eviction back to stub
  const target = store.meta.find((m) => m.steps.includes(1) && m.steps.length >= 2) ?? store.meta[0]
  const coarseStep = target.steps[target.steps.length - 1]
  const coarseBuf = await store.getPack(target.id, coarseStep)
  assert.ok(coarseBuf && coarseBuf.byteLength > 0)
  streamLandmarksInto(stubCore, coarseBuf, coarseStep)
  assert.equal(stubCore.world_landmark_min_step(target.id), coarseStep)

  const fullBuf = await store.getPack(target.id, 1)
  assert.ok(fullBuf && fullBuf.byteLength >= coarseBuf.byteLength)
  streamLandmarksInto(stubCore, fullBuf, 1)
  assert.equal(stubCore.world_landmark_min_step(target.id), 1)

  assert.equal(stubCore.world_landmark_evict(target.id), 1)
  assert.equal(stubCore.world_landmark_evict(target.id), 0)
  assert.equal(stubCore.world_landmark_min_step(target.id), LANDMARK_STUB_STEP)
  assert.ok(Number.isFinite(stubCore.hero_reach(target.id, 0)), 'eviction preserves reach metadata')

  // 3) Full compact load of all 23 landmarks is < 34 MiB (down from 44.63 MiB)
  const { instance: fullInst } = await WebAssembly.instantiate(wasm, {})
  const fullCore = fullInst.exports
  const rawCopy = new Uint8Array(raw.byteLength)
  rawCopy.set(raw)
  streamLandmarksInto(fullCore, rawCopy.buffer, 1)
  const fullMem = fullCore.memory.buffer.byteLength
  assert.ok(fullMem < 34 * 1024 * 1024, `full compact Wasm ${fullMem} bytes < 34 MiB (was 44.63 MiB)`)
})

await check('sculpted car textures compress 4x with ASTC 4x4 on Apple GPU and BC7 on desktop', async () => {
  const manifest = defaultSculptedCarManifest('valor_duelist')
  const decoded = {
    info: {
      sha256: '0'.repeat(64), sceneName: 'test', tierKind: 'hero', bytes: 1024,
      vertices: 3, triangles: 1, counts: { body: 1, interior: 0, glass: 0, wheel: 0, aux: 0, total: 1 },
      shadowTriangles: 1, batches: 1, primitives: 1, nodes: 1, materials: 1, textures: 1,
      rigPresentMask: 0, missingBones: [], hasInterior: false, hasGlass: false,
      hasCabinControls: false, hasSeparateRotors: false, wheelbaseMeters: null, geometryMs: 0, decodeMs: 0,
    },
    images: [{
      name: 'body-albedo',
      levels: [new Uint8Array(64 * 64 * 4).fill(180)],
      width: 64,
      height: 64,
      srgb: true,
      nearest: false,
      kind: 'albedo',
      clamp: false,
    }],
    geo: new ArrayBuffer(3 * 48),
    indices: new Uint32Array([0, 1, 2]),
    mats: new Float32Array(20),
    materials: [{ name: 'paint' }],
    rig: [],
    batches: [],
    shadowCount: 3,
  }

  for (const [features, expectedFmt, expectedBytes] of [
    [['texture-compression-astc'], 'astc-4x4-unorm-srgb', 4096 + 4],
    [['texture-compression-bc'], 'bc7-rgba-unorm-srgb', 4096 + 4],
    [[], 'rgba8unorm-srgb', 16384 + 4],
  ]) {
    const mock = makeTrackingGpuDevice(features)
    const gpu = createHuskGpu(mock.device)
    const bridge = createVehicleDamageBridge(mock.device)
    const { slots } = createModelSlots(mock.device, [manifest], new Map(), {}, bridge, () => ({}))
    const storage = createTierStorage(mock.device, gpu)
    const mesh = await storage.uploadTier(slots[0], measureSculpted(decoded), 0, 0, 'test.glb', 0)
    const albedoTex = mock.textures.find((t) => t.label.endsWith('body-albedo'))
    assert.ok(albedoTex, `created body-albedo texture for features=${features.join(',')}`)
    assert.equal(albedoTex.format, expectedFmt)
    assert.equal(mesh.timing.textureBytes, expectedBytes)
    storage.destroyTier(mesh)
    assert.equal(albedoTex.destroyed, true)
    bridge.destroy()
  }
})

await check('husk-residency uses evictModel and sculpted street destroys evicted GPU tiers', async () => {
  const evictedCalls = []
  const demotedCalls = []
  const held = new Set()
  let min = false
  const r = createHuskResidency({
    variant: 'phone',
    phoneMin: () => min,
    urls: new Map(['car_a', 'car_b', 'car_c'].map((id) => [id, []])),
    demand: (out) => {
      out.set('car_a', NEED_RIDDEN)
      out.set('car_b', 10)
      out.set('car_c', 50)
    },
    host: {
      async loadModel(id) { held.add(id); return { id } },
      demoteToLod2(id) { demotedCalls.push(id); return false },
      evictModel(id) { evictedCalls.push(id); return held.delete(id) },
      whenModelReady: async () => {},
    },
  })
  await r.tick(0); await r.tick(1); await r.tick(2)
  assert.equal(held.size, 3)
  min = true
  await r.tick(3)
  assert.deepEqual(demotedCalls, [], 'evictModel replaces no-op demoteToLod2 when provided')
  assert.deepEqual(evictedCalls, ['car_c'])
  assert.equal(held.size, 2)

  // Verify real createHuskStreet.evictModel destroys uploaded GPU buffers/textures while demoteToLod2 stays false.
  const mock = makeTrackingGpuDevice()
  const manifest = defaultSculptedCarManifest('valor_duelist')
  const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
  const nrm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1])
  const idx = new Uint16Array([0, 1, 2])
  const bin = new Uint8Array(80)
  bin.set(new Uint8Array(pos.buffer), 0)
  bin.set(new Uint8Array(nrm.buffer), 36)
  bin.set(new Uint8Array(idx.buffer), 72)
  const nodes = [
    { name: 'body', mesh: 0 },
    { name: 'Door_FL', translation: [0, 0.35, 0] },
    { name: 'Door_FR', translation: [0, 0.35, 0] },
    { name: 'Wheel_FL', translation: [1.5, 0.35, 0.8], children: [4] },
    { name: 'Wheel_FL_Roll', mesh: 0 },
    { name: 'Wheel_FR', translation: [1.5, 0.35, -0.8], children: [6] },
    { name: 'Wheel_FR_Roll', mesh: 0 },
    { name: 'Wheel_RL', translation: [-1.4, 0.35, 0.8], children: [8] },
    { name: 'Wheel_RL_Roll', mesh: 0 },
    { name: 'Wheel_RR', translation: [-1.4, 0.35, -0.8], children: [10] },
    { name: 'Wheel_RR_Roll', mesh: 0 },
    { name: 'Cabin.Steering', translation: [0.2, 0.8, 0.3] },
    { name: 'Cabin.Tach', translation: [0.4, 0.85, 0.3] },
    { name: 'Cabin.Speed', translation: [0.4, 0.85, 0.25] },
    { name: 'Cabin.Pedal.Accelerator', translation: [0.5, 0.3, 0.25] },
    { name: 'Cabin.Pedal.Brake', translation: [0.5, 0.3, 0.3] },
  ]
  const jsonBytes = new TextEncoder().encode(JSON.stringify({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0, 1, 2, 3, 5, 7, 9, 11, 12, 13, 14, 15] }],
    nodes,
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [{ name: 'paint', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.1, 0.1, 1] } }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 36, byteLength: 36, target: 34962 },
      { buffer: 0, byteOffset: 72, byteLength: 6, target: 34963 },
    ],
    buffers: [{ byteLength: bin.byteLength }],
  }))
  const jsonPad = (jsonBytes.byteLength + 3) & ~3
  const glb = new Uint8Array(12 + 8 + jsonPad + 8 + bin.byteLength)
  const gdv = new DataView(glb.buffer)
  gdv.setUint32(0, 0x46546c67, true)
  gdv.setUint32(4, 2, true)
  gdv.setUint32(8, glb.byteLength, true)
  gdv.setUint32(12, jsonPad, true)
  gdv.setUint32(16, 0x4e4f534a, true)
  glb.set(jsonBytes, 20)
  for (let i = jsonBytes.byteLength; i < jsonPad; i++) glb[20 + i] = 0x20
  const binOff = 20 + jsonPad
  gdv.setUint32(binOff, bin.byteLength, true)
  gdv.setUint32(binOff + 4, 0x004e4942, true)
  glb.set(bin, binOff + 8)

  const origFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => glb.slice().buffer })
  try {
    const street = createHuskStreet(mock.device, [manifest.id], {
      indirect: false, warmShadows: false, warmVelocity: false, sculptedCars: [manifest.id],
    })
    await street.loadModel(manifest.id, [])
    assert.equal(street.hasFullPackReady(manifest.id), true)
    assert.equal(street.demoteToLod2(manifest.id), false)
    const tierBufsBefore = mock.buffers.filter((b) => b.label?.startsWith(`sculpted-${manifest.id}-`) && !b.destroyed)
    assert.ok(tierBufsBefore.length >= 3, 'uploaded vertex/index/material buffers')

    assert.equal(street.evictModel(manifest.id), true)
    assert.equal(street.hasFullPackReady(manifest.id), false)
    await Promise.resolve()
    await Promise.resolve()
    const destroyedAfter = tierBufsBefore.filter((b) => b.destroyed)
    assert.equal(destroyedAfter.length, tierBufsBefore.length, 'evictModel destroys all uploaded tier GPU buffers')
    street.unload()
  } finally {
    globalThis.fetch = origFetch
  }
})

await check('march resource releasers destroy splitRefl, restirPacked, and halfGbuf targets', async () => {
  const mock = makeTrackingGpuDevice()
  const t = (label) => mock.device.createTexture({ label, format: 'rgba16float', size: [64, 64] })
  const b = (label) => mock.device.createBuffer({ label, size: 1024 })
  const st = {
    device: mock.device,
    vis0View: null, vis1View: null,
    zeroHalfArrayView: { label: 'zero-array' },
    reflFallbackView: { label: 'refl-fallback' },
    boundRestirView: { label: 'restir-live' },
    reflHistTex: [t('refl-h0'), t('refl-h1')],
    reflHistView: [{}, {}],
    reflMetaTex: [t('refl-m0'), t('refl-m1')],
    reflMetaView: [{}, {}],
    reflListBuf: b('refl-list'),
    reflAllocW: 64, reflAllocH: 64, reflListCap: 256, reflNeedsReset: false,
    reflClassifyBind1: {}, reflTraceBind1: {}, reflDenoiseBind1: {},
    restirPackedTex: t('restir-packed'),
    restirPackedView: { label: 'restir-live' },
    restirPackedW: 64, restirPackedH: 64,
    halfDepthTex: t('half-depth'),
    halfVelTex: t('half-vel'),
    halfMatTex: t('half-mat'),
    halfAlbedoTex: t('half-albedo'),
    halfGeomView: {},
    halfAllocW: 32, halfAllocH: 32,
  }
  const allTex = [...st.reflHistTex, ...st.reflMetaTex, st.restirPackedTex, st.halfDepthTex, st.halfVelTex, st.halfMatTex, st.halfAlbedoTex]
  const listBuf = st.reflListBuf

  releaseSplitRefl(st)
  releaseRestirPacked(st)
  releaseHalfGbuf(st)
  await Promise.resolve()
  await Promise.resolve()

  assert.equal(st.reflHistTex, null)
  assert.equal(st.restirPackedTex, null)
  assert.equal(st.boundRestirView, st.zeroHalfArrayView)
  assert.equal(st.halfDepthTex, null)
  assert.equal(listBuf.destroyed, true)
  for (const tex of allTex) assert.equal(tex.destroyed, true, `${tex.label} destroyed`)
})

await check('phone pagedBudget defaults to 64 MiB on min/med and 80 MiB on high/ultra while preserving 112 MiB cap', () => {
  const limits = {
    maxBufferSize: 256 * 1024 * 1024,
    maxStorageBufferBindingSize: 256 * 1024 * 1024,
    maxStorageBuffersPerShaderStage: 8,
  }
  assert.equal(PHONE_DEFAULT_POOL_MIB, 80)
  assert.equal(PHONE_MIN_POOL_MIB, 64)
  assert.equal(pagedBudget(limits, 'high', true), 80)
  assert.equal(pagedBudget(limits, 'med', true), 64)
  assert.equal(pagedBudget(limits, 'min', true), 64)
  assert.equal(pagedBudget(limits, 'min', true, PHONE_MIN_POOL_MIB), 64)
  assert.equal(pagedBudget(limits, 'high', true, 2048), 112)
})

await check('phone sculpted slots cap pose buffers at 48 instances (saving ~53 MB GPU+JS across 17 models)', () => {
  const mock = makeTrackingGpuDevice()
  const manifest = defaultSculptedCarManifest('valor_duelist')
  const bridge = createVehicleDamageBridge(mock.device)
  const phoneSlots = createModelSlots(mock.device, [manifest], new Map(), { maxL0: 0 }, bridge, () => ({}))
  const deskSlots = createModelSlots(mock.device, [manifest], new Map(), {}, bridge, () => ({}))
  assert.equal(phoneSlots.slots[0].dynamicCap, 48)
  assert.equal(deskSlots.slots[0].dynamicCap, 256)
  bridge.destroy()
})

await check('BrickPages.flush detaches transferred worker data/ranges/roots buffers immediately after staging (#2855)', () => {
  const mock = makeTrackingGpuDevice()
  const ring = new SectorUploadRing(mock.device, true)
  const pool = mock.device.createBuffer({ label: 'pool', size: 1024 })
  const data = new Uint32Array([1, 2, 3, 4])
  const ranges = new Uint32Array([0, 4])
  const roots = new Int32Array(0)
  const fake = Object.assign(Object.create(BrickPages.prototype), {
    stopped: false,
    lastFlushAt: 0,
    busy: true,
    busyMs: 0,
    openingTurn: false,
    stagedEdits: 0,
    stallMs: 0,
    stallReported: false,
    lastBudget: 0,
    sentAt: 0,
    lastTurnMs: 0,
    turns: 0,
    blockedCount: 0,
    remaining: 0,
    needsAdvance: false,
    needsReclaim: false,
    status: new Array(22).fill(0),
    bytes: 0,
    deltaBytes: 0,
    lastDelta: 0,
    deltas: 0,
    uploaded: 0,
    levels: [],
    held: [],
    commands: [],
    edits: new Set(),
    debris: new Set(),
    rooms: new Set(),
    receivers: new Map(),
    samples: [],
    prediction: { confirmedRev: 0, reconcileDelta: () => ({ status: 'ok' }) },
    reply: {
      data, ranges, roots, rejected: [], reactions: [], floors: [], samples: [],
      stats: new Array(22).fill(0), remaining: 0, floorsDue: false, blocked: false,
      bytes: 0, deltaBytes: 0, lastDelta: 0, deltas: 0,
    },
    send() {},
  })
  const staged = BrickPages.prototype.flush.call(fake, ring, pool, 1024, {
    confirm() {}, commit() {}, made() {}, rejected() {}, reclaim: () => true, failed() {},
  })
  assert.equal(staged, 16)
  assert.equal(data.buffer.byteLength, 0, 'r.data.buffer detached immediately after ring.stage')
  assert.equal(ranges.buffer.byteLength, 0, 'r.ranges.buffer detached immediately after ring.stage')
  assert.equal(roots.buffer.byteLength, 0, 'r.roots.buffer detached immediately after publishing roots')
  ring.destroy()
})

console.log(`${passed} phone memory bloat regression checks passed`)
