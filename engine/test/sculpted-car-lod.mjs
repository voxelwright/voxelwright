// Unit & mock-GPU lifecycle checks for 5-tier sculpted vehicle VLOD1 streaming,
// timer-driven complementary dither cross-fades, hysteresis, L0 far-hold eviction,
// cascade-grouped shadow batching, realm.sculpted auto-activation, and Car Podium/Valet display (#2161).
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import {
  createSculptedHiStreamTracker,
  hystereticSculptedTierFor,
  SCULPTED_HI_EVICT_HOLD_SEC,
  SCULPTED_HI_RETRY_HERO_SEC,
  SCULPTED_HI_RETRY_SEC,
  SCULPTED_LOD_FADE_SEC,
  SCULPTED_LOD_MAX_L0_CARS,
  SculptedLodController,
  sculptedShadowTierFor,
  stepSculptedHiStream,
} from '../page/sculpted-car-lod.ts'
import {
  decodeSculptedVlod,
  SCULPTED_BONE_COUNT,
  SCULPTED_MATERIAL_FLOATS,
  SCULPTED_VERTEX_STRIDE,
} from '../page/sculpted-car-decode.ts'
import {
  activeSculptedCarIds,
  defaultSculptedCarManifest,
  getSculptedCarManifest,
  resolveSculptedCarAssets,
  sculptedCarFit,
  VALOR_DUELIST_MANIFEST,
} from '../page/sculpted-car-manifest.ts'
import { streetSculptIds, withReleaseAssets } from '../page/sculpted-car-release.ts'
import { huskStreetModels } from '../page/husk-car.ts'
import { createHuskStreet } from '../page/husk-street.ts'
import { createSculptedView } from '../page/sculpted-view.ts'

if (!globalThis.GPUShaderStage) globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
if (!globalThis.GPUBufferUsage) globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
if (!globalThis.GPUTextureUsage) globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

const sha256Hex = (buf) => createHash('sha256').update(Buffer.from(buf)).digest('hex')

/** Builds a valid minimal 1x1 RGBA PNG in pure JS (no native image dependencies). */
function makeMinimalPng(r = 220, g = 180, b = 40, a = 255) {
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (bytes) => {
    let c = 0xffffffff
    for (let i = 0; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 4, 'ascii')
    data.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(1, 0)
  ihdr.writeUInt32BE(1, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const scanline = Buffer.from([0, r, g, b, a])
  const idat = deflateSync(scanline)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/** Builds a valid synthetic VLOD1 container (L1..L4) with 24-float or 32-float materials and a real PNG. */
function buildSyntheticVlod({ materialFloats = 24, name = 'Synthetic VLOD' } = {}) {
  const png = makeMinimalPng(235, 190, 30, 255)
  const matBytes = 2 * materialFloats * 4
  const mats = new Float32Array(2 * materialFloats)
  // Material 0: paint
  mats[0] = 0.9; mats[1] = 0.7; mats[2] = 0.1; mats[3] = 1
  mats[4] = 0.22; mats[5] = 0.15; mats[6] = 1.0; mats[7] = 0.08
  mats[12] = 0.04; mats[13] = 0
  mats[20] = 1; mats[21] = 0; mats[22] = 0; mats[23] = 0
  // Material 1: solar glass
  const o1 = materialFloats
  mats[o1 + 0] = 0.08; mats[o1 + 1] = 0.12; mats[o1 + 2] = 0.14; mats[o1 + 3] = 0.45
  mats[o1 + 4] = 0.06; mats[o1 + 5] = 0; mats[o1 + 6] = 0; mats[o1 + 7] = 0.05
  mats[o1 + 12] = 0.04; mats[o1 + 13] = 0.65
  mats[o1 + 20] = 0; mats[o1 + 21] = 0; mats[o1 + 22] = 0; mats[o1 + 23] = 1

  const rig = Array.from({ length: 16 }, (_, i) => ({
    name: i === 0 ? 'Body' : `Bone_${i}`,
    pivot: [0, 0.4, 0],
    ...(i === 3 ? { steerLimitRad: 0 } : i === 5 ? { steerLimitRad: 0.42 } : {}),
    axis: [0, 1, 0],
    present: true,
  }))

  const tierRawChunks = []
  const tiers = []
  let cursor = matBytes
  for (const level of [1, 2, 3, 4]) {
    const vertsCount = 6 * (5 - level)
    const trisCount = 2 * (5 - level)
    const geoBytes = vertsCount * SCULPTED_VERTEX_STRIDE
    const idxBytes = trisCount * 3 * 4
    const vbuf = Buffer.alloc(geoBytes)
    const ibuf = Buffer.alloc(idxBytes)
    const idxView = new Uint32Array(ibuf.buffer, ibuf.byteOffset, trisCount * 3)
    for (let i = 0; i < trisCount * 3; i++) idxView[i] = i % vertsCount
    const solidCount = Math.max(3, Math.floor(trisCount / 2) * 3)
    const glassCount = trisCount * 3 - solidCount
    const batches = [{ glass: false, cabin: false, tex: [0, -1, -1, -1, -1, -1], first: 0, count: solidCount }]
    if (glassCount > 0 && level <= 2) {
      batches.push({ glass: true, cabin: false, tex: [-1, -1, -1, -1, -1, -1], first: solidCount, count: glassCount })
    } else if (glassCount > 0) {
      batches[0].count += glassCount
    }
    tiers.push({
      level,
      vertices: vertsCount,
      triangles: trisCount,
      shadowCount: solidCount,
      batches,
      geoOffset: cursor,
      geoBytes,
      idxOffset: cursor + geoBytes,
      idxBytes,
    })
    tierRawChunks.push(vbuf, ibuf)
    cursor += geoBytes + idxBytes
  }

  const rawGeo = Buffer.concat([Buffer.from(mats.buffer), ...tierRawChunks])
  const deflatedGeo = deflateSync(rawGeo)
  const payload = Buffer.concat([png, deflatedGeo])
  const headerObj = {
    name,
    format: 'VLOD1',
    rig,
    materialCount: 2,
    materialBytes: matBytes,
    images: [{ name: 'albedo', kind: 'srgb', nearest: false, clamp: false, byteOffset: 0, byteLength: png.byteLength }],
    pngBytes: png.byteLength,
    geoRawBytes: rawGeo.byteLength,
    geoDeflateOffset: png.byteLength,
    geoDeflateBytes: deflatedGeo.byteLength,
    tiers,
  }
  const jsonRaw = Buffer.from(JSON.stringify(headerObj), 'utf8')
  const jsonPad = Math.ceil(jsonRaw.length / 4) * 4
  const jsonBuf = Buffer.alloc(jsonPad, 0x20)
  jsonRaw.copy(jsonBuf)
  const head = Buffer.alloc(20)
  head.write('VLOD', 0, 4, 'ascii')
  head.writeUInt32LE(1, 4)
  head.writeUInt32LE(20 + jsonPad + payload.byteLength, 8)
  head.writeUInt32LE(jsonPad, 12)
  head.writeUInt32LE(payload.byteLength, 16)
  const full = Buffer.concat([head, jsonBuf, payload])
  return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength)
}

/** Builds a minimal valid glTF 2.0 binary GLB with full 16-bone Valor-compatible rig for mock-GPU tests. */
function buildSyntheticHeroGlb() {
  const pos = new Float32Array([0, 0.2, 0, 1.0, 0.2, 0, 0.5, 1.0, 0.4, 0, 0.5, 0.2, 1.0, 0.5, 0.2, 0.5, 1.1, 0.2])
  const nrm = new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0])
  const uv = new Float32Array([0, 0, 1, 0, 0.5, 1, 0, 0, 1, 0, 0.5, 1])
  const idx = new Uint16Array([0, 1, 2, 3, 4, 5])
  const pad4 = (b) => {
    const rem = b.byteLength % 4
    return rem === 0 ? b : Buffer.concat([b, Buffer.alloc(4 - rem)])
  }
  const chunks = [
    pad4(Buffer.from(pos.buffer)),
    pad4(Buffer.from(nrm.buffer)),
    pad4(Buffer.from(uv.buffer)),
    pad4(Buffer.from(idx.buffer)),
  ]
  const offsets = []
  let off = 0
  for (const c of chunks) { offsets.push(off); off += c.byteLength }
  const bin = Buffer.concat(chunks)

  const rigNodeNames = [
    'Body',
    'Door_FL', 'Door_FR',
    'Wheel_FL', 'Wheel_FL_Roll', 'Wheel_FR', 'Wheel_FR_Roll',
    'Wheel_RL', 'Wheel_RL_Roll', 'Wheel_RR', 'Wheel_RR_Roll',
    'Cabin.Steering', 'Cabin.Tach', 'Cabin.Speed', 'Cabin.Pedal.Accelerator', 'Cabin.Pedal.Brake',
  ]
  const childOfWheel = new Set(['Wheel_FL_Roll', 'Wheel_FR_Roll', 'Wheel_RL_Roll', 'Wheel_RR_Roll'])
  const nodes = rigNodeNames.map((name, i) => ({
    name,
    ...(i === 0 ? { mesh: 0 } : {}),
    ...(name === 'Wheel_FL' ? { children: [4] }
      : name === 'Wheel_FR' ? { children: [6] }
        : name === 'Wheel_RL' ? { children: [8] }
          : name === 'Wheel_RR' ? { children: [10] } : {}),
    translation:
      name === 'Wheel_FL' ? [1.554, 0.35, -0.82]
        : name === 'Wheel_FR' ? [1.554, 0.35, 0.82]
          : name === 'Wheel_RL' ? [-1.397, 0.35, -0.82]
            : name === 'Wheel_RR' ? [-1.397, 0.35, 0.82]
              : childOfWheel.has(name) ? [0, 0, 0]
                : [0, 0.4, 0],
  }))
  const rootNodeIndices = rigNodeNames.map((n, i) => (childOfWheel.has(n) ? -1 : i)).filter((i) => i >= 0)
  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ name: 'Valor Mock L0', nodes: rootNodeIndices }],
    nodes,
    materials: [
      { name: 'VLR urethane yellow', pbrMetallicRoughness: { baseColorFactor: [0.9, 0.7, 0.1, 1], roughnessFactor: 0.2, metallicFactor: 0.1 } },
      { name: 'Solar glass front', pbrMetallicRoughness: { baseColorFactor: [0.08, 0.12, 0.14, 1], roughnessFactor: 0.05 }, extensions: { KHR_materials_transmission: { transmissionFactor: 0.7 } } },
    ],
    meshes: [{
      name: 'CarMesh',
      primitives: [
        { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 },
        { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 4, material: 1 },
      ],
    }],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: offsets[0], byteLength: pos.byteLength },
      { buffer: 0, byteOffset: offsets[1], byteLength: nrm.byteLength },
      { buffer: 0, byteOffset: offsets[2], byteLength: uv.byteLength },
      { buffer: 0, byteOffset: offsets[3], byteLength: idx.byteLength },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 6, type: 'VEC3', min: [0, 0.2, 0], max: [1, 1.1, 0.4] },
      { bufferView: 1, componentType: 5126, count: 6, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 6, type: 'VEC2' },
      { bufferView: 3, byteOffset: 0, componentType: 5123, count: 3, type: 'SCALAR' },
      { bufferView: 3, byteOffset: 6, componentType: 5123, count: 3, type: 'SCALAR' },
    ],
  }
  const jsonRaw = Buffer.from(JSON.stringify(gltf), 'utf8')
  const jsonPad = Math.ceil(jsonRaw.length / 4) * 4
  const jsonChunk = Buffer.alloc(8 + jsonPad, 0x20)
  jsonChunk.writeUInt32LE(jsonPad, 0)
  jsonChunk.writeUInt32LE(0x4e4f534a, 4)
  jsonRaw.copy(jsonChunk, 8)
  const binChunk = Buffer.alloc(8 + bin.byteLength)
  binChunk.writeUInt32LE(bin.byteLength, 0)
  binChunk.writeUInt32LE(0x004e4942, 4)
  bin.copy(binChunk, 8)
  const total = 12 + jsonChunk.length + binChunk.length
  const head = Buffer.alloc(12)
  head.writeUInt32LE(0x46546c67, 0)
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(total, 8)
  const full = Buffer.concat([head, jsonChunk, binChunk])
  return full.buffer.slice(full.byteOffset, full.byteOffset + full.byteLength)
}

function makeMockGpuDevice() {
  const pipelinesCreated = []
  const destroyedResources = []
  const drawCalls = []
  const fakeTexture = (desc) => ({
    label: desc?.label ?? '',
    destroyed: false,
    createView() { return { label: `${desc?.label ?? ''}-view` } },
    destroy() { this.destroyed = true; destroyedResources.push(this.label) },
  })
  const fakeBuffer = (desc) => {
    const size = desc?.size ?? 4
    const backing = new ArrayBuffer(size)
    return {
      label: desc?.label ?? '',
      size,
      destroyed: false,
      getMappedRange(off = 0, len = size - off) { return backing.slice(off, off + len) },
      unmap() {},
      destroy() { this.destroyed = true; destroyedResources.push(this.label) },
    }
  }
  let workDoneResolvers = []
  let holdWorkDone = false
  const device = {
    createBuffer: fakeBuffer,
    createTexture: fakeTexture,
    createSampler: (desc) => ({ label: desc?.label ?? 'sampler' }),
    createBindGroupLayout: (desc) => ({ label: desc?.label ?? 'bgl' }),
    createPipelineLayout: (desc) => ({ label: desc?.label ?? 'pl' }),
    createBindGroup: (desc) => ({ label: desc?.label ?? 'bg', entries: desc?.entries ?? [] }),
    createShaderModule: (desc) => ({
      label: desc?.label ?? 'shader',
      async getCompilationInfo() { return { messages: [] } },
    }),
    createRenderPipeline: (desc) => {
      pipelinesCreated.push(desc?.label ?? '')
      return { label: desc?.label ?? '', getBindGroupLayout() { return { label: 'auto-bgl' } } }
    },
    createRenderPipelineAsync: async (desc) => {
      pipelinesCreated.push(desc?.label ?? '')
      return { label: desc?.label ?? '', getBindGroupLayout() { return { label: 'auto-bgl' } } }
    },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      onSubmittedWorkDone() {
        if (!holdWorkDone) return Promise.resolve()
        return new Promise((resolve) => { workDoneResolvers.push(resolve) })
      },
    },
  }
  const flushWorkDone = async () => {
    const pending = workDoneResolvers.splice(0)
    for (const r of pending) r()
    await Promise.resolve()
    await Promise.resolve()
  }
  const setHoldWorkDone = (v) => { holdWorkDone = v }
  const pass = {
    pipeline: null,
    setPipeline(p) { this.pipeline = p?.label ?? '' },
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    drawIndexed(indexCount, instanceCount = 1, firstIndex = 0, _baseVertex = 0, firstInstance = 0) {
      drawCalls.push({ pipeline: this.pipeline, indexCount, instanceCount, firstIndex, firstInstance })
    },
    drawIndexedIndirect() {},
  }
  return { device, pass, pipelinesCreated, destroyedResources, drawCalls, flushWorkDone, setHoldWorkDone }
}

// ── 1. Pure LOD controller: hysteresis, timer fades, camera cut, L0 cap, hold-L1 ──
{
  // Zero oscillation across every hysteresis dead-band (`hystereticSculptedTierFor(distM, prev)`).
  assert.equal(hystereticSculptedTierFor(16.5, 0), 0, 'stays L0 inside 15..18 m dead-band')
  assert.equal(hystereticSculptedTierFor(16.5, 1), 1, 'stays L1 inside 15..18 m dead-band')
  assert.equal(hystereticSculptedTierFor(18.1, 0), 1, 'demotes L0 -> L1 past 18 m')
  assert.equal(hystereticSculptedTierFor(14.9, 1), 0, 'promotes L1 -> L0 under 15 m')
  assert.equal(hystereticSculptedTierFor(33.0, 1), 1, 'stays L1 inside 30..36 m dead-band')
  assert.equal(hystereticSculptedTierFor(33.0, 2), 2, 'stays L2 inside 30..36 m dead-band')
  assert.equal(hystereticSculptedTierFor(70.0, 2), 2, 'stays L2 inside 65..78 m dead-band')
  assert.equal(hystereticSculptedTierFor(145.0, 3), 3, 'stays L3 inside 135..160 m dead-band')
  assert.equal(hystereticSculptedTierFor(480.0, 4), 4, 'stays L4 inside 450..510 m dead-band')
  assert.equal(hystereticSculptedTierFor(520.0, 4), 5, 'culls past 510 m')
  assert.equal(hystereticSculptedTierFor(440.0, 5), 4, 're-enters L4 under 450 m')

  // Shadow cascade tiering (`cascade 0: L2 < 25m / L3 < 90m / L4 >= 90m`, `cascade 1: L3 < 90m / L4 >= 90m`).
  assert.equal(sculptedShadowTierFor(10, 0), 2)
  assert.equal(sculptedShadowTierFor(50, 0), 3)
  assert.equal(sculptedShadowTierFor(95, 0), 4)
  assert.equal(sculptedShadowTierFor(20, 1), 3)
  assert.equal(sculptedShadowTierFor(95, 1), 4)

  // Timer-driven fade, reversal, L0 cap, hold-L1, and camera-cut snap.
  const lod = new SculptedLodController({ fadeSec: SCULPTED_LOD_FADE_SEC, maxL0: SCULPTED_LOD_MAX_L0_CARS })
  // Initial spawn at 8 m with hiReady = false -> holds L1 safely.
  const s0 = lod.step([{ key: 1, distM: 8, visible: true, isHero: true }], { dtSec: 0.016, hiReady: false, cameraCut: false })
  assert.equal(s0.l0HeldAtL1, 1)
  assert.equal(s0.settled.length, 1)
  assert.equal(s0.settled[0].tier, 1)
  assert.equal(s0.fading.length, 0)

  // Once L0 finishes streaming, smoothly fades L1 -> L0 with complementary modes (-1 / +1).
  const s1 = lod.step([{ key: 1, distM: 8, visible: true, isHero: true }], { dtSec: 0.1, hiReady: true, cameraCut: false })
  assert.equal(s1.activeTransitions, 1)
  assert.equal(s1.fading.length, 2)
  assert.equal(s1.fading[0].mode, -1)
  assert.equal(s1.fading[0].tier, 1)
  assert.equal(s1.fading[1].mode, 1)
  assert.equal(s1.fading[1].tier, 0)
  assert.ok(s1.fading[0].cut > 0 && s1.fading[0].cut < 1)
  assert.equal(s1.fading[0].cut, s1.fading[1].cut, 'outgoing and incoming share identical cut threshold')

  // Mid-fade reversal (suddenly moves to 25 m -> target L1) flips progress cleanly without snapping.
  const sRev = lod.step([{ key: 1, distM: 25, visible: true, isHero: false }], { dtSec: 0.05, hiReady: true, cameraCut: false })
  assert.equal(sRev.activeTransitions, 1)
  assert.equal(sRev.fading[0].tier, 0)
  assert.equal(sRev.fading[1].tier, 1)

  // Finishing fade over subsequent frames returns to settled (0 dither draws).
  lod.step([{ key: 1, distM: 25, visible: true, isHero: false }], { dtSec: 0.1, hiReady: true, cameraCut: false })
  const sDone = lod.step([{ key: 1, distM: 25, visible: true, isHero: false }], { dtSec: 0.1, hiReady: true, cameraCut: false })
  assert.equal(sDone.activeTransitions, 0)
  assert.equal(sDone.fading.length, 0)
  assert.equal(sDone.settled[0].tier, 1)

  // Camera cut snaps directly with 0 fading pairs.
  const sCut = lod.step([{ key: 1, distM: 80, visible: true, isHero: false }], { dtSec: 0.016, hiReady: true, cameraCut: true })
  assert.equal(sCut.activeTransitions, 0)
  assert.equal(sCut.settled[0].tier, 3)

  // MAX_L0_CARS = 2 cap with 5 cars at close range (hero + closest non-hero win L0; rest stay L1).
  const capLod = new SculptedLodController({ fadeSec: 0, maxL0: 2 })
  const sCap = capLod.step(
    [
      { key: 10, distM: 12, visible: true, isHero: true },
      { key: 11, distM: 5, visible: true, isHero: false },
      { key: 12, distM: 7, visible: true, isHero: false },
      { key: 13, distM: 9, visible: true, isHero: false },
      { key: 14, distM: 11, visible: true, isHero: false },
    ],
    { dtSec: 0.016, hiReady: true, cameraCut: false },
  )
  const l0Keys = sCap.settled.filter((e) => e.tier === 0).map((e) => e.key).sort((a, b) => a - b)
  assert.deepEqual(l0Keys, [10, 11], 'player car + closest other car receive L0; remaining 3 stay L1')
  assert.equal(sCap.byTier[0], 2)
  assert.equal(sCap.byTier[1], 3)

  // Off-screen L0 holder keeps L0 while room remains under maxL0, avoiding a redundant L1->L0 re-fade on look-back.
  const lodOff = new SculptedLodController({ fadeSec: SCULPTED_LOD_FADE_SEC, maxL0: SCULPTED_LOD_MAX_L0_CARS })
  lodOff.step([{ key: 50, distM: 5, visible: true, isHero: false }], { hiReady: true, dtSec: 0.016 })
  const offFrame = lodOff.step([{ key: 50, distM: 5, visible: false, isHero: false }], { hiReady: true, dtSec: 0.016 })
  assert.equal(offFrame.settled.length, 0, 'off-screen car is not drawn')
  assert.equal(lodOff.states.get(50)?.tier, 0, 'off-screen car keeps L0 state while cap allows')
  const backFrame = lodOff.step([{ key: 50, distM: 5, visible: true, isHero: false }], { hiReady: true, dtSec: 0.016 })
  assert.equal(backFrame.fading.length, 0, 'turning back to a nearby car does not trigger a redundant L1->L0 re-fade')
  assert.equal(backFrame.settled[0].tier, 0)
  console.log('  ok   SculptedLodController hysteresis, timer cross-fades, reversal, camera cut, L0 cap, off-screen hold, and hold-L1')
}

// ── 2. Two-file L0 stream tracker: stream-in, far-hold eviction, and pin protection ──
{
  const tr = createSculptedHiStreamTracker()
  assert.equal(stepSculptedHiStream(tr, 50, false, 0.5, 1), 'none')
  assert.equal(tr.state, 'unloaded')
  assert.equal(stepSculptedHiStream(tr, 20, false, 0.5, 2), 'load')
  assert.equal(tr.state, 'loading')
  assert.equal(tr.loads, 1)
  assert.equal(stepSculptedHiStream(tr, 20, false, 0.5, 3), 'none', 'does not double-load while in flight')

  tr.state = 'resident'
  assert.equal(tr.state, 'resident')

  // Far-hold eviction after SCULPTED_HI_EVICT_HOLD_SEC (including Infinity when 0 cars visible).
  assert.equal(stepSculptedHiStream(tr, 55, false, 2.0, 42), 'none')
  assert.equal(tr.farSeconds, 2.0)
  // Re-entering <= 40 m resets timer.
  assert.equal(stepSculptedHiStream(tr, 35, false, 1.0, 43), 'none')
  assert.equal(tr.farSeconds, 0)
  // Staying beyond 40 m (or Infinity) evicts after 4.0 s.
  assert.equal(stepSculptedHiStream(tr, Infinity, false, SCULPTED_HI_EVICT_HOLD_SEC - 0.1, 47), 'none')
  assert.equal(stepSculptedHiStream(tr, Infinity, false, 0.2, 48), 'evict')
  assert.equal(tr.state, 'unloaded')
  assert.equal(tr.evictions, 1)

  // Pinned / hero model never evicts.
  assert.equal(stepSculptedHiStream(tr, 100, true, 0.1, 49), 'load')
  tr.state = 'resident'
  assert.equal(stepSculptedHiStream(tr, Infinity, true, 20.0, 70), 'none')
  assert.equal(tr.state, 'resident')

  // Transient error backoff: hero/pinned retries after SCULPTED_HI_RETRY_HERO_SEC; ambient traffic retries after SCULPTED_HI_RETRY_SEC.
  const trHeroErr = createSculptedHiStreamTracker()
  trHeroErr.state = 'error'
  assert.equal(stepSculptedHiStream(trHeroErr, 10, true, SCULPTED_HI_RETRY_HERO_SEC - 0.5, 100), 'none')
  assert.equal(trHeroErr.state, 'error')
  assert.equal(stepSculptedHiStream(trHeroErr, 10, true, 0.6, 101), 'load', 'pinned/hero retries L0 after hero backoff')
  assert.equal(trHeroErr.state, 'loading')

  const trAmbErr = createSculptedHiStreamTracker()
  trAmbErr.state = 'error'
  assert.equal(stepSculptedHiStream(trAmbErr, 10, false, SCULPTED_HI_RETRY_SEC - 1.0, 200), 'none')
  assert.equal(trAmbErr.state, 'error')
  assert.equal(stepSculptedHiStream(trAmbErr, 10, false, 1.5, 202), 'load', 'ambient traffic retries L0 after standard backoff')
  assert.equal(trAmbErr.state, 'loading')
  console.log('  ok   stepSculptedHiStream stream-in, far-hold eviction, error backoff retry, and pin protection')
}

// ── 3. VLOD1 binary decoder (24-float v1 + 32-float extended + tamper rejection + real valor_base.vlod) ──
{
  const buf24 = buildSyntheticVlod({ materialFloats: 24, name: 'V1 Test' })
  const sha24 = sha256Hex(buf24)
  const dec24 = await decodeSculptedVlod(buf24, { expectedSha256: sha24 })
  assert.equal(dec24.info.name, 'V1 Test')
  assert.equal(dec24.info.sha256, sha24)
  assert.equal(dec24.tiers.length, 4)
  assert.deepEqual(dec24.tiers.map((t) => t.level), [1, 2, 3, 4])
  assert.equal(dec24.rig.length, SCULPTED_BONE_COUNT)
  assert.equal(dec24.rig[3].steerLimitRad, 0, 'a locked axle must remain locked when the base pack is decoded')
  assert.equal(dec24.rig[5].steerLimitRad, 0.42)
  assert.equal(dec24.rig[7].steerLimitRad, undefined)
  assert.equal(dec24.mats.length, 2 * SCULPTED_MATERIAL_FLOATS, '24-float v1 materials upgrade cleanly to 32 floats')
  assert.equal(dec24.mats[20], 1, 'paint flag preserved across 24->32 upgrade')
  assert.equal(dec24.mats[SCULPTED_MATERIAL_FLOATS + 23], 1, 'opticalRole preserved across 24->32 upgrade')
  assert.equal(dec24.images.length, 1)
  assert.equal(dec24.images[0].width, 1)

  const buf32 = buildSyntheticVlod({ materialFloats: 32, name: 'V2 Test' })
  const dec32 = await decodeSculptedVlod(buf32)
  assert.equal(dec32.mats.length, 2 * SCULPTED_MATERIAL_FLOATS)

  await assert.rejects(() => decodeSculptedVlod(buf24, { expectedSha256: '0'.repeat(64) }), /checksum mismatch/)
  const corrupt = buf24.slice(0)
  new Uint8Array(corrupt)[0] = 0x58
  await assert.rejects(() => decodeSculptedVlod(corrupt), /invalid VLOD1 header/)

  const realVlodPaths = [
    join(homedir(), '.cache/vw-ship-valor/valor_duelist/valor_duelist_base.vlod'),
    join(homedir(), '.cache/vw-astra-blender-valor-runtime/game/lod-experiment/inputs/valor_base.vlod'),
  ]
  const realVlodPath = realVlodPaths.find((p) => existsSync(p))
  if (realVlodPath) {
    const realRaw = readFileSync(realVlodPath)
    const realBuf = realRaw.buffer.slice(realRaw.byteOffset, realRaw.byteOffset + realRaw.byteLength)
    const realDec = await decodeSculptedVlod(realBuf, { expectedSha256: sha256Hex(realRaw) })
    assert.deepEqual(realDec.tiers.map((t) => t.level), [1, 2, 3, 4])
    assert.equal(realDec.rig.length, SCULPTED_BONE_COUNT)
    assert.equal(realDec.mats.length % SCULPTED_MATERIAL_FLOATS, 0)
    assert.ok(realDec.tiers[0].triangles > realDec.tiers[3].triangles, 'L1 has more triangles than L4')
    // Paint-parity guard: every L1-L4 tier in a repainted VLOD1 car must reference at least one paint-flagged material.
    const paintMats = new Set()
    for (let m = 0; m * SCULPTED_MATERIAL_FLOATS < realDec.mats.length; m++) {
      if (realDec.mats[m * SCULPTED_MATERIAL_FLOATS + 20] > 0.5) paintMats.add(m)
    }
    assert.ok(paintMats.size > 0, 'real VLOD1 material table must include at least one paint material')
    for (const tier of realDec.tiers) {
      const geoBytes = new Uint8Array(tier.geo)
      let paintVerts = 0
      for (let v = 0; v < tier.vertices; v++) {
        if (paintMats.has(geoBytes[v * SCULPTED_VERTEX_STRIDE + 41])) paintVerts++
      }
      assert.ok(paintVerts > 0, `real VLOD1 tier L${tier.level} must include paint-flagged vertices`)
    }
  }
  console.log('  ok   decodeSculptedVlod 24->32 upgrade, 32-float pass-through, SHA-256 verification, paint parity, and tamper rejection')
}

// ── 4. realm.sculpted auto-activation, streetSculptIds gating, huskStreetModels, and asset resolution ──
const readyWithLods = [
  'jager_t_pose', 'suv', 'paymo', 'caliber_hawk_patrol', 'scooter', 'steiner', 'cable-car', 'bus', 'polygon', 'pious',
  'toro_furia_60', 'trolley', 'streetcar',
]
const allNames = ['valor_duelist', 'hoshi_wrt', 'saloon', 'caliber_hawk', ...readyWithLods]
const fleet = allNames.map(id => {
  const asset = suffix => ({ url: '/sf/sculpted/' + id + suffix, sha256: sha256Hex(id + suffix) })
  const pkg = { id, format: 'vlod1', base: asset('_base.vlod'), hi: asset('_hi.glb') }
  if (readyWithLods.includes(id)) {
    pkg.lods = ['_traffic.glb', '_L2.glb', '_L3.glb', '_L4.glb'].map(asset)
  }
  return pkg
})
{
  const shipped = [{
    id: 'valor_duelist',
    format: 'vlod1',
    base: { url: 'sculpted/valor_duelist_base.vlod', sha256: 'a'.repeat(64) },
    hi: { url: 'sculpted/valor_duelist_hi.glb', sha256: 'b'.repeat(64) },
    understructure: { url: 'sculpted/valor_duelist_understructure.glb', sha256: 'c'.repeat(64) },
    fit: 0.9366,
  }]
  const twoFile = fleet.map(({ lods, ...car }) => car)
  for (const variant of ['desktop', 'phone']) {
    assert.deepEqual(streetSculptIds(null, variant, allNames, fleet), allNames, variant + ' accepts all shipped formats')
    assert.deepEqual(streetSculptIds(null, variant, allNames, twoFile), allNames, variant + ' accepts verified base packs')
  }
  assert.deepEqual(streetSculptIds(new URLSearchParams('sculptedCar=polygon'), 'desktop', allNames, shipped),
    ['valor_duelist', 'polygon'], 'explicit opt-in still works for inspecting a model outside the release')
  assert.deepEqual(streetSculptIds(new URLSearchParams('sculptedCar=0'), 'desktop', allNames, fleet), [])
  const desktopStreet = createHuskStreet(makeMockGpuDevice().device, allNames, { shippedSculpted: fleet })
  assert.deepEqual(desktopStreet.sculptedModels, allNames)
  for (const pkg of fleet.filter(s => s.lods)) {
    assert.equal(desktopStreet.sculptedStreamStats(pkg.id).vlodMode, false, pkg.id + ' keeps desktop GLBs')
    const manifest = withReleaseAssets(getSculptedCarManifest(pkg.id), fleet)
    const desktopAssets = resolveSculptedCarAssets(manifest)
    assert.equal(desktopAssets.vlodBase, null)
    assert.deepEqual([desktopAssets.near, desktopAssets.traffic, ...desktopAssets.coarse],
      [pkg.hi, ...pkg.lods].map(a => ({ urls: [a.url], sha256: a.sha256 })))
    const phoneAssets = resolveSculptedCarAssets(manifest, null, undefined, pkg, true)
    assert.deepEqual(phoneAssets.vlodBase, { urls: [pkg.base.url], sha256: pkg.base.sha256 })
    assert.equal(phoneAssets.traffic, null)
    assert.deepEqual(phoneAssets.coarse, [])
  }
  desktopStreet.unload()
  const suv = fleet.find(pkg => pkg.id === 'suv')
  assert.deepEqual(streetSculptIds(null, 'phone', allNames, [{ ...suv, base: undefined }]), [],
    'a GLB set alone cannot activate a phone model')
  const partial = { ...suv, lods: suv.lods.slice(0, 2) }
  assert.deepEqual(streetSculptIds(null, 'desktop', allNames, [partial]), ['suv'],
    'an incomplete desktop GLB set can still activate through a verified base')
  assert.deepEqual(streetSculptIds(null, 'desktop', allNames, [{ ...partial, base: undefined }]), [],
    'incomplete GLBs alone cannot activate')
  const partialStreet = createHuskStreet(makeMockGpuDevice().device, allNames, { shippedSculpted: [partial] })
  assert.equal(partialStreet.sculptedStreamStats(suv.id).vlodMode, true, 'incomplete desktop GLBs use the verified base')
  partialStreet.unload()
  assert.deepEqual(activeSculptedCarIds(new URLSearchParams(''), shipped), ['valor_duelist'])
  assert.deepEqual(activeSculptedCarIds(new URLSearchParams('sculptedCar=0'), shipped), [], 'sculptedCar=0 disables shipped sculpted cars')
  assert.deepEqual(activeSculptedCarIds(new URLSearchParams('sculptedCar=false'), shipped), [])
  assert.deepEqual(activeSculptedCarIds(new URLSearchParams('sculptedCar=unregistered_id'), shipped), ['valor_duelist'], 'unregistered bare query id stays ignored')
  assert.deepEqual(
    activeSculptedCarIds(new URLSearchParams(''), [
      ...shipped,
      { id: 'marconi_3', format: 'vlod1', base: { url: 'sculpted/marconi_3_base.vlod', sha256: 'd'.repeat(64) }, hi: { url: 'sculpted/marconi_3_hi.glb', sha256: 'e'.repeat(64) } },
    ]),
    ['valor_duelist', 'marconi_3'],
    'shipped VLOD1 packages auto-activate even before static manifest registration',
  )
  assert.ok(huskStreetModels(new URLSearchParams(''), [], shipped).some((m) => m.id === 'valor_duelist'))
  assert.deepEqual(huskStreetModels(new URLSearchParams('huskCars=0'), [], shipped), [])

  const resolved = resolveSculptedCarAssets(VALOR_DUELIST_MANIFEST, new URLSearchParams(''), 'https://voxels.world/sf/', shipped[0])
  assert.equal(resolved.vlodBase?.urls[0], 'https://voxels.world/sf/sculpted/valor_duelist_base.vlod')
  assert.equal(resolved.vlodBase?.sha256, 'a'.repeat(64))
  assert.equal(resolved.near.urls[0], 'https://voxels.world/sf/sculpted/valor_duelist_hi.glb')
  assert.equal(resolved.near.sha256, 'b'.repeat(64))
  assert.equal(resolved.understructure?.urls[0], 'https://voxels.world/sf/sculpted/valor_duelist_understructure.glb')
  assert.throws(
    () => resolveSculptedCarAssets(VALOR_DUELIST_MANIFEST, new URLSearchParams('sculptedBaseUrl=https://evil.invalid/x.vlod'), 'https://voxels.world/sf/'),
    /Invalid sculptedBaseUrl/,
  )

  const fallback = defaultSculptedCarManifest('marconi_3', 0.94)
  assert.ok(Math.abs(sculptedCarFit(fallback).fit - 0.94) < 0.002)
  console.log('  ok   realm.sculpted auto-activation, huskStreetModels, and safe VLOD1 asset resolution')
}

// ── 5. Mock-GPU two-file VLOD1 streaming lifecycle: base-only boot -> stream hi -> dither -> evict -> reload ──
{
  const vlodBuf = buildSyntheticVlod({ materialFloats: 24, name: 'Valor VLOD1' })
  const vlodSha = sha256Hex(vlodBuf)
  const hiBuf = buildSyntheticHeroGlb()
  const hiSha = sha256Hex(hiBuf)
  const fetchedUrls = []
  const fetchCaches = []
  let resolveHiFetch = null

  const origFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    fetchedUrls.push(u)
    fetchCaches.push(init?.cache ?? null)
    if (u.endsWith('_base.vlod')) {
      return { ok: true, status: 200, arrayBuffer: async () => vlodBuf.slice(0) }
    }
    if (u.endsWith('_hi.glb')) {
      if (resolveHiFetch) {
        const wait = new Promise((r) => { resolveHiFetch = r })
        await wait
      }
      return { ok: true, status: 200, arrayBuffer: async () => hiBuf.slice(0) }
    }
    return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
  }

  try {
    const mock = makeMockGpuDevice()
    const shipped = [{
      id: 'valor_duelist',
      format: 'vlod1',
      base: { url: '/sf/sculpted/valor_duelist_base.vlod', sha256: vlodSha },
      hi: { url: '/sf/sculpted/valor_duelist_hi.glb', sha256: hiSha },
      fit: 0.9366,
    }]
    const street = createHuskStreet(mock.device, ['valor_duelist'], {
      indirect: false,
      warmShadows: true,
      warmVelocity: false,
      shippedSculpted: shipped,
      vlodEvictHoldSec: 1.0,
    })
    assert.deepEqual(street.sculptedModels, ['valor_duelist'])
    await street.warm('rgba16float')
    const ditherPipes = mock.pipelinesCreated.filter((l) => l.startsWith('sculpted-car-') && l.includes('Dither'))
    assert.ok(ditherPipes.length >= 5, `VLOD1 models auto-warm dither pipelines (got ${ditherPipes.length})`)

    // Boot loads ONLY _base.vlod (zero _hi.glb fetches!).
    const loadRes = await street.loadModel('valor_duelist', ['unused.bin'])
    assert.equal(loadRes.name, 'valor_duelist')
    assert.deepEqual(fetchedUrls, ['/sf/sculpted/valor_duelist_base.vlod'], 'boot fetches ONLY _base.vlod')
    const stBoot = street.sculptedStreamStats?.('valor_duelist')
    assert.equal(stBoot?.vlodMode, true)
    assert.equal(stBoot?.hiState, 'unloaded')
    assert.equal(stBoot?.hiGpuBytes, 0)
    assert.ok((stBoot?.baseGpuBytes ?? 0) > 0)

    const makeCar = (key, distM) => ({
      key,
      pos: [distM * 10, 0, 0],
      rot: [0, 0, 0, 1],
      off: [24, 0, 10.5],
      size: [48, 14, 21],
      hide: [{ meshDrawn: false }],
      lamps: [0, 0, 0, 1],
    })
    const cam = { eye: [0, 5, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.6 }
    const worldStub = {
      globals: mock.device.createBuffer({ label: 'g', size: 256 }),
      sunMap: mock.device.createTexture({ label: 'sun' }).createView(),
      localLights: mock.device.createBuffer({ label: 'll', size: 256 }),
    }
    const prepInput = {
      width: 1280,
      height: 720,
      format: 'rgba16float',
      view: cam,
      ndcJitter: [0, 0],
      writeVelocity: false,
      cameraCut: false,
      sun: [0.3, 0.8, 0.5, 1],
      sunColour: [1, 1, 1, 1],
      ambient: [0.2, 0.25, 0.3, 1],
      tubeLights: mock.device.createBuffer({ label: 'tubes', size: 256 }),
      knobs: mock.device.createBuffer({ label: 'knobs', size: 256 }),
      world: worldStub,
      rain: 0,
      frameDtSec: 0.05,
    }

    // Far car at 50 m -> draws L2, never fetches _hi.glb, zero dither draws.
    street.collectAll((id, out) => (id === 'valor_duelist' ? [makeCar(1, 50)] : out), cam, 1280, 720)
    street.prepare(prepInput)
    street.record(mock.pass)
    assert.equal(fetchedUrls.length, 1, '50 m car does not fetch _hi.glb')
    assert.equal(street.sculptedStreamStats?.('valor_duelist')?.hiState, 'unloaded')
    assert.equal(street.sculptedStreamStats?.('valor_duelist')?.byTier[2], 1)
    assert.equal(street.sculptedStreamStats?.('valor_duelist')?.ditherDraws, 0)

    // Approach to 8 m while pausing hi fetch -> holds L1 safely while L0 loads in background.
    let releaseHi = () => {}
    resolveHiFetch = true
    const origFetch2 = globalThis.fetch
    let hiReadyPromise = null
    globalThis.fetch = async (url) => {
      const u = String(url)
      fetchedUrls.push(u)
      if (u.endsWith('_hi.glb')) {
        hiReadyPromise = new Promise((r) => { releaseHi = r })
        await hiReadyPromise
        return { ok: true, status: 200, arrayBuffer: async () => hiBuf.slice(0) }
      }
      return origFetch2(url)
    }

    street.collectAll((id, out) => (id === 'valor_duelist' ? [makeCar(1, 8)] : out), cam, 1280, 720)
    street.prepare({ ...prepInput, frameDtSec: 0.05 })
    street.record(mock.pass)
    const stLoading = street.sculptedStreamStats?.('valor_duelist')
    assert.equal(stLoading?.hiState, 'loading')
    assert.equal(stLoading?.l0HeldAtL1, 1, 'holds L1 while _hi.glb is in flight')

    // Release _hi.glb fetch and wait for async upload to settle.
    releaseHi()
    for (let i = 0; i < 40 && street.sculptedStreamStats?.('valor_duelist')?.hiState !== 'resident'; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    const stReady = street.sculptedStreamStats?.('valor_duelist')
    assert.equal(stReady?.hiState, 'resident')
    assert.ok((stReady?.hiGpuBytes ?? 0) > 0)

    // First frame after L0 resident cross-fades with complementary dither pipelines!
    mock.drawCalls.length = 0
    street.collectAll((id, out) => (id === 'valor_duelist' ? [makeCar(1, 8)] : out), cam, 1280, 720)
    street.prepare({ ...prepInput, frameDtSec: 0.05 })
    street.record(mock.pass)
    const stFade = street.sculptedStreamStats?.('valor_duelist')
    assert.ok((stFade?.activeTransitions ?? 0) >= 1, 'transitions into L0 with active dither fade')
    assert.ok((stFade?.ditherDraws ?? 0) > 0, 'binds *_dither pipeline during cross-fade')
    assert.ok(mock.drawCalls.some((d) => d.pipeline.includes('Dither')))

    // Advance past fade duration (0.25 s, dt clamped at 0.1 s per step) -> settles back to zero-discard Early-Z!
    for (let step = 0; step < 3; step++) {
      mock.drawCalls.length = 0
      street.collectAll((id, out) => (id === 'valor_duelist' ? [makeCar(1, 8)] : out), cam, 1280, 720)
      street.prepare({ ...prepInput, frameDtSec: 0.1 })
      street.record(mock.pass)
    }
    const stSettled = street.sculptedStreamStats?.('valor_duelist')
    assert.equal(stSettled?.activeTransitions, 0)
    assert.equal(stSettled?.byTier[0], 1)
    assert.equal(stSettled?.ditherDraws, 0)
    assert.equal(mock.drawCalls.some((d) => d.pipeline.includes('Dither')), false, 'settled L0 uses zero-discard Early-Z pipeline')

    // Cascade-grouped instanced shadows: 6 cars across distances emit grouped instanced draws (<= 3 draws per cascade).
    mock.drawCalls.length = 0
    const sixCars = [10, 15, 22, 45, 55, 95].map((d, i) => makeCar(100 + i, d))
    street.collectAll((id, out) => (id === 'valor_duelist' ? sixCars : out), cam, 1280, 720)
    street.prepare({ ...prepInput, frameDtSec: 0.016 })
    const shadowReady = street.castShadows({
      uniformBuffer: mock.device.createBuffer({ label: 'shadow-u', size: 256 }),
      stats: () => ({
        sunDir: [0.3, 0.8, 0.5],
        snappedOrigins: [[0, 0, 0], [0, 0, 0]],
        cascadeRadii: [1200, 2400],
        cascade0Alone: 1100,
      }),
    })
    assert.equal(shadowReady, true)
    street.recordShadow(mock.pass, 0)
    assert.ok(mock.drawCalls.length > 0 && mock.drawCalls.length <= 3, `6 intact cars group into <=3 instanced shadow draws (got ${mock.drawCalls.length})`)
    assert.ok(mock.drawCalls.some((d) => d.instanceCount >= 2), 'shadow pass batches contiguous same-tier instances')

    // An off-screen planned car 3 m behind the camera (0 visible) must NOT evict L0!
    const behindCam = { ...cam, forward: [0, 0, -1], right: [-1, 0, 0] }
    for (let s = 0; s < 15; s++) {
      street.collectAll((id, out) => (id === 'valor_duelist' ? [makeCar(1, 3)] : out), behindCam, 1280, 720)
      street.prepare({ ...prepInput, frameDtSec: 0.1 })
    }
    assert.equal(street.sculptedStreamStats?.('valor_duelist')?.hiState, 'resident', 'off-screen car 3 m behind camera keeps L0 resident')
    assert.ok(fetchCaches.every((c) => c === 'force-cache'), `SHA-256-pinned VLOD1/hi fetches use force-cache (got ${JSON.stringify(fetchCaches)})`)

    // Zero visible cars for > evictHoldSec (1.0 s) evicts L0 safely via onSubmittedWorkDone() without destroying base textures!
    mock.setHoldWorkDone(true)
    for (let s = 0; s < 5; s++) {
      street.collectAll((_id, out) => out, cam, 1280, 720)
      street.prepare({ ...prepInput, frameDtSec: 0.1 })
    }
    assert.equal(street.sculptedStreamStats?.('valor_duelist')?.hiState, 'resident')
    for (let s = 0; s < 6; s++) {
      street.collectAll((_id, out) => out, cam, 1280, 720)
      street.prepare({ ...prepInput, frameDtSec: 0.1 })
    }
    assert.equal(street.sculptedStreamStats?.('valor_duelist')?.hiState, 'unloaded')
    assert.equal(street.sculptedStreamStats?.('valor_duelist')?.hiEvictions, 1)
    assert.equal(street.sculptedStreamStats?.('valor_duelist')?.hiGpuBytes, 0)
    assert.equal(mock.destroyedResources.some((r) => r.startsWith('sculpted-valor_duelist-') && !r.includes('-vlod-')), false, 'waits for GPU work done before destroying L0 buffers')
    await mock.flushWorkDone()
    mock.setHoldWorkDone(false)
    assert.ok(mock.destroyedResources.some((r) => r.startsWith('sculpted-valor_duelist-') && !r.includes('-vlod-')), 'evicted L0 buffers destroyed after GPU work done')
    assert.equal(mock.destroyedResources.some((r) => r.includes('-vlod-')), false, 'shared VLOD1 base buffers/textures stay intact')

    // Re-approaching re-streams L0 cleanly (hiLoads === 2).
    globalThis.fetch = async (url) => {
      fetchedUrls.push(String(url))
      return { ok: true, status: 200, arrayBuffer: async () => hiBuf.slice(0) }
    }
    street.collectAll((id, out) => (id === 'valor_duelist' ? [makeCar(1, 8)] : out), cam, 1280, 720)
    street.prepare({ ...prepInput, frameDtSec: 0.05 })
    for (let i = 0; i < 40 && street.sculptedStreamStats?.('valor_duelist')?.hiState !== 'resident'; i++) {
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.equal(street.sculptedStreamStats?.('valor_duelist')?.hiState, 'resident')
    assert.equal(street.sculptedStreamStats?.('valor_duelist')?.hiLoads, 2)

    street.unload()
    console.log('  ok   two-file VLOD1 mock-GPU lifecycle: base-only boot -> stream hi -> dither -> Early-Z -> grouped shadows -> evict -> re-stream')

    // A phone must stay on the base even for a close car with all five GLBs in the release.
    globalThis.fetch = origFetch2
    resolveHiFetch = null
    const phoneFleet = fleet.map(pkg => ({ ...pkg, base: { ...pkg.base, sha256: vlodSha } }))
    const phone = createHuskStreet(mock.device, allNames, {
      variant: 'phone', shippedSculpted: phoneFleet,
      sculptedQuery: new URLSearchParams('sculptedCarUrl.suv=/hi.glb'),
    })
    assert.deepEqual(phone.sculptedModels, allNames)
    await phone.warm('rgba16float')
    for (const pkg of phoneFleet) {
      const start = fetchedUrls.length
      const loaded = await phone.loadModel(pkg.id, [])
      assert.equal(loaded.url, pkg.base.url)
      assert.equal(loaded.variant, 'phone')
      assert.equal(phone.stats().models[pkg.id].variant, 'phone')
      assert.equal(await phone.ensureSculptedHiLoaded(pkg.id), false)
      phone.setSculptedLodControls(pkg.id, { forceTier: 0, hiPinned: true })
      phone.collectAll((id, out) => id === pkg.id ? [makeCar(1, 8)] : out, cam, 1280, 720)
      phone.prepare(prepInput)
      phone.record(mock.pass)
      const stats = phone.sculptedStreamStats(pkg.id)
      assert.equal(stats.vlodMode, true)
      assert.equal(stats.hiState, 'unloaded')
      assert.equal(stats.hiGpuBytes, 0)
      assert.equal(stats.byTier[1], 1)
      assert.deepEqual(fetchedUrls.slice(start), [pkg.base.url], pkg.id + ' phone fetched only L1–L4')
    }
    phone.unload()
    console.log('  ok   phone fetches only verified VLOD1 bases, even at close range and with forced L0')
  } finally {
    globalThis.fetch = origFetch
  }
}

// ── 6. Car Podium / Workbench / Valet portrait display pass (createSculptedView) ──
{
  const hiBuf = buildSyntheticHeroGlb()
  const hiSha = sha256Hex(hiBuf)
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => hiBuf.slice(0) })
  try {
    const mock = makeMockGpuDevice()
    const worldStub = {
      globals: mock.device.createBuffer({ label: 'g', size: 256 }),
      sunMap: mock.device.createTexture({ label: 'sun' }).createView(),
      localLights: mock.device.createBuffer({ label: 'll', size: 256 }),
    }
    const tubes = mock.device.createBuffer({ label: 'tubes', size: 256 })
    const knobs = mock.device.createBuffer({ label: 'knobs', size: 256 })
    const view = createSculptedView(mock.device, () => worldStub, tubes, 'rgba16float')
    const loadInfo = await view.load({
      name: 'valor_duelist',
      base: '/podium/valor_base.vlod',
      hi: '/podium/valor_hi.glb',
      hiSha256: hiSha,
      fit: 0.9366,
    })
    assert.ok(loadInfo.triangles > 0 && loadInfo.batches === 3, "the car's two batches and its license plate")
    view.setDisplay(true)
    view.setPaint({ color: [0.85, 0.1, 0.1] })
    view.setLamps(1, 0.5, 0)
    assert.equal(view.setDoors(0.4, 0.2), true)
    assert.equal(view.active, true)
    assert.equal(view.bodyOnly, false)

    const baseInput = {
      width: 1280,
      height: 720,
      format: 'rgba16float',
      view: { eye: [5, 2, 5], forward: [-0.7, -0.2, -0.7], right: [0.7, 0, -0.7], up: [0, 1, 0], tanHalf: 0.5 },
      ndcJitter: [0, 0],
      writeVelocity: false,
      cameraCut: true,
      main: true,
      reflected: false,
      sun: [0.3, 0.8, 0.5, 1],
      sunColour: [1, 1, 1, 1],
      ambient: [0.2, 0.25, 0.3, 1],
      clipBelowY: -1e9,
      tubeLights: tubes,
      knobs,
      floorY: 0,
      debug: 'beauty',
    }
    // Reflected floor pass (slot 1, clipped) + main pass (slot 0, beauty) + role debug pass.
    assert.equal(view.prepare({ ...baseInput, main: false, reflected: true, clipBelowY: 0 }), true)
    view.record(mock.pass)
    view.recordGlass(mock.pass)
    assert.ok(mock.drawCalls.some((d) => d.pipeline === 'sculpted-view-solidClip'))
    assert.ok(mock.drawCalls.some((d) => d.pipeline === 'sculpted-view-glassClip'))

    mock.drawCalls.length = 0
    assert.equal(view.prepare(baseInput), true)
    view.record(mock.pass)
    view.recordGlass(mock.pass)
    assert.ok(mock.drawCalls.some((d) => d.pipeline === 'sculpted-view-solid0'))
    assert.ok(mock.drawCalls.some((d) => d.pipeline === 'sculpted-view-glass0'))
    assert.equal(view.stats().hiReady, true)

    mock.drawCalls.length = 0
    assert.equal(view.prepare({ ...baseInput, debug: 'role' }), true)
    view.record(mock.pass)
    view.recordGlass(mock.pass)
    assert.ok(mock.drawCalls.some((d) => d.pipeline === 'sculpted-view-role0'))
    assert.ok(mock.drawCalls.some((d) => d.pipeline === 'sculpted-view-roleGlass0'))

    view.unload()
    assert.equal(view.active, false)
    console.log('  ok   createSculptedView podium/workbench/Valet dual-slot, reflected clip, and role-debug passes')
  } finally {
    globalThis.fetch = origFetch
  }
}

console.log('sculpted-car-lod: all passed')
