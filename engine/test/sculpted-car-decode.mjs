// Unit & integration checks for the vehicle-agnostic sculpted-car GLB loader, manifest registry,
// 16-bone rig evaluator, WGSL shader contract, and unified `husk-street.ts` reflection integration (#2162).
// Runs in CI with zero `.cache` dependency using synthetic in-memory glTF 2.0 `.glb` payloads,
// and additionally validates the cached Valor GLB and staged transit records when present on disk.
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { readSource } from './lib/page-source.mjs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { createWorkbenchHandler } from '../serve/workbench.mjs'
import {
  getSculptedCarManifest,
  hasSculptedCarManifest,
  listSculptedCarManifests,
  registerSculptedCar,
  resolveSculptedCarAssets,
  sculptedCarFit,
  sculptedCarsParam,
  validateSculptedCarManifest,
  VALOR_DUELIST_MANIFEST,
} from '../page/sculpted-car-manifest.ts'
import {
  decodeSculptedGlb,
  decodeSculptedVlod,
  SCULPTED_BONE,
  SCULPTED_BONE_COUNT,
  SCULPTED_MATERIAL_FLOATS,
  SCULPTED_VERTEX_STRIDE,
} from '../page/sculpted-car-decode.ts'
import {
  fillSculptedRig,
  pivotBoneMatrix,
  SCULPTED_MODEL_PARAMS_WORDS,
  SCULPTED_POSE_LAYOUT,
  SCULPTED_POSE_WORDS,
  sculptedDriverCabin,
  sculptedDriverDoor,
  sculptedRearDoor,
  sculptedSeatPlaces,
  sculptedSteeringGripLocal,
  writeSculptedModelParams,
} from '../page/sculpted-car-rig.ts'
import { rearDoorEdges } from '../page/sculpted-car-measure.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import { answerDecodeAsk } from '../page/sculpted-car-worker.ts'
import { huskStreetModels } from '../page/husk-car.ts'
import { createHuskStreet } from '../page/husk-street.ts'
import { seatsOf } from '../rules/car-seats.mjs'
import { fetchCarsAhead } from '../page/sculpted-car-runtime/fetch-ahead.ts'

const ok = (name) => console.log(`  ok   ${name}`)

// Minimal CRC-32 for building valid in-memory PNG fixtures without external packages.
const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  CRC_TABLE[i] = c >>> 0
}
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const out = new Uint8Array(12 + data.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}
function makePng(width, height, rgbaBytes, includeAlpha = true) {
  const channels = includeAlpha ? 4 : 3
  const raw = new Uint8Array(height * (1 + width * channels))
  for (let y = 0; y < height; y++) {
    const rowOff = y * (1 + width * channels)
    raw[rowOff] = 0
    for (let x = 0; x < width; x++) {
      const src = (y * width + x) * 4
      const dst = rowOff + 1 + x * channels
      raw[dst] = rgbaBytes[src]
      raw[dst + 1] = rgbaBytes[src + 1]
      raw[dst + 2] = rgbaBytes[src + 2]
      if (includeAlpha) raw[dst + 3] = rgbaBytes[src + 3]
    }
  }
  const ihdr = new Uint8Array(13)
  const iv = new DataView(ihdr.buffer)
  iv.setUint32(0, width)
  iv.setUint32(4, height)
  ihdr[8] = 8
  ihdr[9] = includeAlpha ? 6 : 2
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const parts = [sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', new Uint8Array(0))]
  const total = parts.reduce((a, b) => a + b.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) { out.set(p, off); off += p.length }
  return out
}

function packGlb(gltfJson, binBytes) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson))
  const jsonPad = (4 - (jsonBytes.length & 3)) & 3
  const binPad = (4 - (binBytes.length & 3)) & 3
  const jsonLen = jsonBytes.length + jsonPad
  const binLen = binBytes.length + binPad
  const total = 12 + 8 + jsonLen + 8 + binLen
  const out = new ArrayBuffer(total)
  const view = new DataView(out)
  const u8 = new Uint8Array(out)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, total, true)
  view.setUint32(12, jsonLen, true)
  view.setUint32(16, 0x4e4f534a, true)
  u8.set(jsonBytes, 20)
  for (let i = 0; i < jsonPad; i++) u8[20 + jsonBytes.length + i] = 0x20
  const binStart = 20 + jsonLen
  view.setUint32(binStart, binLen, true)
  view.setUint32(binStart + 4, 0x004e4942, true)
  u8.set(binBytes, binStart + 8)
  return out
}

/** Builds a valid synthetic glTF 2.0 `.glb` containing PBR extensions, embedded PNGs, and optional full 16-bone rig. */
function buildSyntheticCarGlb({
  fullRig = true,
  sceneName = 'Synthetic Prototype',
  customRotation = false,
  omitRollNodes = false,
  prefixedRollNames = false,
  nestedScaleRotate = false,
  frontWheelX = 1.4,
  rearWheelX = -1.4,
  extensionsRequired = undefined,
  badIndex = false,
} = {}) {
  const chunks = []
  const bufferViews = []
  let byteOffset = 0
  const pushView = (bytes) => {
    const pad = (4 - (byteOffset & 3)) & 3
    if (pad) { chunks.push(new Uint8Array(pad)); byteOffset += pad }
    const idx = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength })
    chunks.push(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength))
    byteOffset += bytes.byteLength
    return idx
  }

  const posData = new Float32Array([0, 0, 0, 0.2, 0, 0, 0, 0.2, 0])
  const norData = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1])
  const tanData = new Float32Array([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1])
  const uvData = new Float32Array([0, 0, 1, 0, 0, 1])
  const idxData = new Uint16Array(badIndex ? [0, 1, 99] : [0, 1, 2])

  const posBv = pushView(posData)
  const norBv = pushView(norData)
  const tanBv = pushView(tanData)
  const uvBv = pushView(uvData)
  const idxBv = pushView(idxData)

  const albedoPng = makePng(2, 2, new Uint8Array([
    220, 40, 30, 200, 220, 40, 30, 200,
    220, 40, 30, 200, 220, 40, 30, 200,
  ]), true)
  const normalPng = makePng(2, 2, new Uint8Array([
    128, 128, 255, 255, 128, 128, 255, 255,
    128, 128, 255, 255, 128, 128, 255, 255,
  ]), false)
  const mrPng = makePng(2, 2, new Uint8Array([
    255, 80, 200, 255, 255, 80, 200, 255,
    255, 80, 200, 255, 255, 80, 200, 255,
  ]), true)

  const albedoBv = pushView(albedoPng)
  const normalBv = pushView(normalPng)
  const mrBv = pushView(mrPng)

  const accessors = [
    { bufferView: posBv, componentType: 5126, count: 3, type: 'VEC3' },
    { bufferView: norBv, componentType: 5126, count: 3, type: 'VEC3' },
    { bufferView: tanBv, componentType: 5126, count: 3, type: 'VEC4' },
    { bufferView: uvBv, componentType: 5126, count: 3, type: 'VEC2' },
    { bufferView: idxBv, componentType: 5123, count: 3, type: 'SCALAR' },
  ]
  const prim = (material) => ({
    attributes: { POSITION: 0, NORMAL: 1, TANGENT: 2, TEXCOORD_0: 3 },
    indices: 4,
    material,
  })
  const meshes = [
    { name: 'BodyMesh', primitives: [prim(0)] },
    { name: 'GlassMesh', primitives: [prim(1)] },
    { name: 'CabinMesh', primitives: [prim(2)] },
    { name: 'WheelMesh', primitives: [prim(3)] },
  ]
  const materials = [
    {
      name: 'Synth Paint',
      extras: { paint: true },
      pbrMetallicRoughness: {
        baseColorFactor: [0.9, 0.1, 0.1, 1],
        baseColorTexture: { index: 0 },
        roughnessFactor: 0.25,
        metallicFactor: 0.85,
        metallicRoughnessTexture: { index: 2 },
      },
      normalTexture: { index: 1, scale: 1 },
      extensions: {
        KHR_materials_clearcoat: { clearcoatFactor: 1.0, clearcoatRoughnessFactor: 0.08, clearcoatTexture: { index: 2 } },
        KHR_materials_specular: { specularFactor: 0.9, specularTexture: { index: 0 } },
        KHR_materials_ior: { ior: 1.52 },
      },
    },
    {
      name: 'Synth Glass',
      extras: { opticalRole: 'solar_glass' },
      pbrMetallicRoughness: { baseColorFactor: [0.1, 0.15, 0.2, 1], roughnessFactor: 0.05, metallicFactor: 0 },
      extensions: { KHR_materials_transmission: { transmissionFactor: 0.92 }, KHR_materials_ior: { ior: 1.5 } },
    },
    {
      name: 'Synth Cabin',
      extras: { cabin: true },
      pbrMetallicRoughness: { baseColorFactor: [0.12, 0.12, 0.14, 1], roughnessFactor: 0.85, metallicFactor: 0 },
      emissiveFactor: [0.5, 0.4, 0.1],
      extensions: {
        KHR_materials_sheen: { sheenColorFactor: [0.2, 0.2, 0.22], sheenRoughnessFactor: 0.6 },
        KHR_materials_emissive_strength: { emissiveStrength: 2.0 },
      },
    },
    {
      name: 'Synth Alloy',
      pbrMetallicRoughness: { baseColorFactor: [0.7, 0.72, 0.75, 1], roughnessFactor: 0.3, metallicFactor: 0.9 },
    },
  ]

  const nodes = []
  const addNode = (n) => { const id = nodes.length; nodes.push(n); return id }

  let bodyId
  if (nestedScaleRotate) {
    // Parent scale [2, 1, 1] wrapping child 90° Z rotation (tests exact glTF affine mat4 composition).
    const childId = addNode({
      name: 'Body_Shell',
      mesh: 0,
      rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2],
    })
    bodyId = addNode({
      name: 'Scaled_Parent',
      scale: [2, 1, 1],
      children: [childId],
    })
  } else {
    bodyId = addNode({
      name: 'Body_Shell',
      mesh: 0,
      ...(customRotation ? { rotation: [0, Math.SQRT1_2, 0, Math.SQRT1_2], translation: [1, 0.5, 0] } : {}),
    })
  }
  const glassId = addNode({ name: 'Windshield', mesh: 1 })
  const headId = addNode({ name: 'Light_head_L', mesh: 0 })
  const tailId = addNode({ name: 'Light_tail_L', mesh: 0 })
  const markerId = addNode({ name: 'Light_marker_L', mesh: 0 })

  const extChildren = [bodyId, glassId, headId, tailId, markerId]
  const wheelChildren = []
  const intChildren = [addNode({ name: 'Cabin.Fixed', mesh: 2 })]

  if (fullRig) {
    extChildren.push(
      addNode({ name: 'Door_FL', translation: [0.8, 0.6, -0.9], extras: { anim: 'DOOR_FL', openDegrees: -60 }, mesh: 0 }),
      addNode({ name: 'Door_FR', translation: [0.8, 0.6, 0.9], extras: { anim: 'DOOR_FR', openDegrees: 60 }, mesh: 0 }),
    )
    const wheelDefs = [
      ['FL', [frontWheelX, 0.35, -0.8], undefined],
      ['FR', [frontWheelX, 0.35, 0.8], [0, 1, 0, 0]],
      ['RL', [rearWheelX, 0.35, -0.8], undefined],
      ['RR', [rearWheelX, 0.35, 0.8], [0, 1, 0, 0]],
    ]
    for (const [c, t, r] of wheelDefs) {
      const cal = addNode({ name: `${c} | Brake`, mesh: 3, extras: { role: 'fixed', spins: false } })
      const children = [cal]
      if (!omitRollNodes) {
        const tire = addNode({ name: `${c} | Tire`, mesh: 3, extras: { role: 'tire', spins: true } })
        const rotor = addNode({ name: `${c} | Rotor`, mesh: 3, extras: { role: 'rotor', spins: true } })
        const rollName = prefixedRollNames ? `Wheel_${c}_Roll` : `${c}_Roll`
        const roll = addNode({ name: rollName, children: [tire, rotor] })
        children.unshift(roll)
      }
      const root = addNode({ name: `Wheel_${c}`, translation: t, ...(r ? { rotation: r } : {}), children, extras: { corner: c } })
      wheelChildren.push(root)
    }
    intChildren.push(
      addNode({ name: 'Cabin.Door.L', mesh: 2 }),
      addNode({ name: 'Cabin.Door.R', mesh: 2 }),
      addNode({ name: 'Cabin.Steering', translation: [0.25, 0.85, -0.38], extras: { axis: [0.93, 0.36, 0] }, mesh: 2 }),
      addNode({ name: 'Cabin.Tach', translation: [0.6, 0.88, -0.48], extras: { axis: [1, 0, 0] }, mesh: 2 }),
      addNode({ name: 'Cabin.Speed', translation: [0.6, 0.88, -0.28], extras: { axis: [1, 0, 0] }, mesh: 2 }),
      addNode({ name: 'Cabin.Pedal.Accelerator', translation: [0.8, 0.55, -0.25], extras: { axis: [0, 0, 1] }, mesh: 2 }),
      addNode({ name: 'Cabin.Pedal.Brake', translation: [0.76, 0.58, -0.40], extras: { axis: [0, 0, 1] }, mesh: 2 }),
    )
  }

  const extRoot = addNode({ name: 'Exterior', children: extChildren })
  const wheelRoot = addNode({ name: 'Wheels', children: wheelChildren })
  const intRoot = addNode({ name: 'Interior', children: intChildren })

  const binBytes = new Uint8Array(byteOffset)
  let off = 0
  for (const c of chunks) { binBytes.set(c, off); off += c.length }

  const gltf = {
    asset: { version: '2.0' },
    ...(extensionsRequired ? { extensionsRequired } : {}),
    scene: 0,
    scenes: [{ name: sceneName, nodes: [extRoot, wheelRoot, intRoot] }],
    buffers: [{ byteLength: binBytes.byteLength }],
    bufferViews,
    accessors,
    meshes,
    materials,
    textures: [
      { source: 0, sampler: 0 },
      { source: 1, sampler: 0 },
      { source: 2, sampler: 1 },
    ],
    images: [
      { name: 'albedo', mimeType: 'image/png', bufferView: albedoBv },
      { name: 'normal', mimeType: 'image/png', bufferView: normalBv },
      { name: 'mr', mimeType: 'image/png', bufferView: mrBv },
    ],
    samplers: [
      { minFilter: 9987, wrapS: 10497 },
      { minFilter: 9728, wrapS: 33071 },
    ],
    nodes,
  }
  return packGlb(gltf, binBytes)
}

// ── 1. Manifest registry, validation & opt-in query switches ─────────────────
{
  assert.equal(hasSculptedCarManifest('valor_duelist'), true)
  const valor = getSculptedCarManifest('valor_duelist')
  assert.ok(valor)
  assert.deepEqual(validateSculptedCarManifest(valor), [])

  const polygon = getSculptedCarManifest('polygon')
  assert.deepEqual(validateSculptedCarManifest(polygon), [])
  assert.equal(sculptedCarFit(polygon).fineCellsPerMeter, 40)
  const pin = JSON.parse(readFileSync(new URL('../sf/pilot/current.json', import.meta.url)))
  const release = JSON.parse(readFileSync(new URL('../sf/pilot/' + pin.manifest, import.meta.url)))
  const digest = polygon.assets.near.sha256
  assert.ok(release.cars.objects[digest + '.glb'], 'Polygon near asset must be present in the pin')
  assert.deepEqual(polygon.assets.near.urls, ['sculpted/polygon_hi.glb?v=' + digest.slice(0, 12)])
  assert.deepEqual(polygon.lamps.exhaustTipsMeters, [])
  const lamp = name => polygon.materials.lampNodes.find(rule => new RegExp(rule.pattern).test(name))?.role
  for (const name of ['Signature • diffuser', 'L.Headlamp • tile 6', 'R.Headlamp • diode array', 'L.Headlamp • flute band']) {
    assert.equal(lamp(name), 'head')
  }
  for (const name of ['Stop • lightpipe', 'Stop • core']) assert.equal(lamp(name), 'tail')
  for (const name of ['L.Headlamp • shroud', 'Signature • collector', 'Stop • end R polished rim']) assert.equal(lamp(name), undefined)
  assert.deepEqual(polygon.rig.cabinControls.slice(1, 3), [null, null])
  assert.equal(polygon.rig.strictRig, true)
  assert.deepEqual([polygon.rig.doorNodes.rl, polygon.rig.doorNodes.rr], ['Door_RL', 'Door_RR'])
  ok('Polygon registry, scale, pinned hero mesh, lamps and digital cluster')

  for (const id of ['toro_furia_60', 'trolley', 'streetcar']) {
    const model = getSculptedCarManifest(id)
    assert.deepEqual(validateSculptedCarManifest(model), [])
    assert.equal(model.rig.strictRig, id === 'toro_furia_60')
    const { near, traffic, coarse } = model.assets
    assert.equal(coarse.length, 3)
    for (const asset of [near, traffic, ...coarse]) {
      assert.ok(release.cars.objects[asset.sha256 + '.glb'], id + ' GLB missing from the pin')
    }
  }
  ok('Toro Furia 6.0, Trolleybus and Streetcar rigs and pinned GLBs')

  // The route body stays in service. Only the player's copy gets a motor.
  const cars = join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', pin.release, 'cars')
  for (const id of ['trolley', 'streetcar']) {
    const file = join(cars, id + '.json')
    if (!existsSync(file)) continue
    const { sculpted, drive, motor, husk } = JSON.parse(readFileSync(file))
    assert.ok(drive?.motor && !motor && !husk && !drive.husk, id + ' must keep its route and a separate drive body')
    const model = getSculptedCarManifest(id)
    assert.deepEqual([sculpted.hi, ...sculpted.lods].map(asset => asset.sha256),
      [model.assets.near, model.assets.traffic, ...model.assets.coarse].map(asset => asset.sha256))
    if (id !== 'streetcar') continue

    // All four packed tiers share one rig. Desktop decodes each GLB separately.
    const read = asset => new Uint8Array(readFileSync(join(cars, asset.url))).buffer
    const packed = await decodeSculptedVlod(read(sculpted.base), { expectedSha256: sculpted.base.sha256 })
    assert.deepEqual(packed.tiers.map(t => t.level), [1, 2, 3, 4])
    const { WHEEL_FL, WHEEL_FR, WHEEL_RL, WHEEL_RR } = SCULPTED_BONE
    const checkHubs = (rig, label) => {
      for (const hub of [WHEEL_FL, WHEEL_FR, WHEEL_RL, WHEEL_RR]) {
        assert.ok(rig[hub].present && rig[hub + 1].present, label + ' missing rail wheel')
        assert.equal(rig[hub].steerLimitRad, 0, label + ' unlocked rail wheel')
      }
    }
    checkHubs(packed.rig, 'Streetcar VLOD1')
    for (const [level, asset] of [sculpted.hi, ...sculpted.lods].entries()) {
      const decoded = await decodeSculptedGlb(read(asset), {
        expectedSha256: asset.sha256, rig: model.rig, materials: model.materials,
        tierKind: level === 0 ? 'hero' : level === 1 ? 'traffic' : 'coarse',
      })
      checkHubs(decoded.rig, 'Streetcar L' + level)
    }
    ok('Streetcar rail wheels roll with zero steering on desktop and phone')
  }

  // Plugging in a second sculpted vehicle (e.g., marconi_3) requires only a manifest entry (zero WGSL edits).
  const marconi = {
    id: 'marconi_3',
    displayName: 'Marconi 3',
    lengthMm: 4520,
    authoredLengthMeters: 4.52,
    wheelbaseMeters: 2.68,
    paintFallbackRgb: [0.72, 0.08, 0.08],
    cabinFrac: 0.36,
    assets: { near: { urls: ['/workbench/asset/sculpted/marconi_3/near.glb'], sha256: null } },
    materials: { paintPatterns: [{ pattern: '^Marconi\\b.*paint' }] },
    door: { lengthMeters: 1.32, topMeters: 0.91, outerMeters: [1.18, 0.01, 0.05], innerMeters: [0.68, 0.2, 0.12] },
    cabin: { seatOffsetMeters: [0, 0.35, -0.36], floorYMeters: 0.35, ceilHeightCells: 8.8, halfWidthCells: 3.1 },
    lamps: { headMeters: [2.18, 0.62, 0.66], tailMeters: [-2.2, 0.75, 0.56], exhaustTipsMeters: [[-2.15, 0.16, -0.52], [-2.15, 0.16, 0.52]] },
  }
  assert.deepEqual(validateSculptedCarManifest(marconi), [])
  registerSculptedCar(marconi)
  assert.ok(listSculptedCarManifests().some((m) => m.id === 'marconi_3'))
  const valorParams = writeSculptedModelParams(new Float32Array(SCULPTED_MODEL_PARAMS_WORDS), valor)
  const marconiParams = writeSculptedModelParams(new Float32Array(SCULPTED_MODEL_PARAMS_WORDS), marconi)
  assert.ok(Math.abs(valorParams[0] - 40 * (4.7 / 5.018)) < 1e-4)
  assert.ok(Math.abs(marconiParams[0] - 40) < 1e-4)
  assert.equal(valorParams[15], 1, 'Valor enables manifest-driven digital dash display')
  assert.equal(marconiParams[15], 0, 'Marconi without display config disables dash overlay cleanly')

  // Reject malformed manifests cleanly.
  const badErrors = validateSculptedCarManifest({
    ...marconi,
    id: '../escape',
    lengthMm: -10,
    assets: { near: { urls: ['https://evil.example/car.glb'], sha256: 'not-a-sha' } },
    materials: { paintPatterns: [{ pattern: '[unterminated' }] },
  })
  assert.ok(badErrors.length >= 4, `expected >= 4 validation errors, got: ${badErrors.join('; ')}`)

  // Opt-in query parsing (`?sculptedCar=<id>`) leaves stock HSK1 untouched when absent.
  assert.deepEqual(sculptedCarsParam(new URLSearchParams('')), [])
  assert.deepEqual(sculptedCarsParam(new URLSearchParams('sculptedCar=0')), [])
  assert.deepEqual(sculptedCarsParam(new URLSearchParams('sculptedCar=false')), [])
  assert.deepEqual(sculptedCarsParam(new URLSearchParams('sculptedCar=valor_duelist,marconi_3,valor_duelist,../bad')), ['valor_duelist', 'marconi_3'])

  assert.deepEqual(huskStreetModels(new URLSearchParams('')), [], 'default SF query untouched')
  assert.deepEqual(
    huskStreetModels(new URLSearchParams('sculptedCar=valor_duelist')),
    [{ id: 'valor_duelist', pack: 'valor_duelist', enabled: true }],
    'opted-in sculptedCar activates its street model slot',
  )
  assert.deepEqual(huskStreetModels(new URLSearchParams('huskCars=0&sculptedCar=valor_duelist')), [], 'huskCars=0 stays authoritative')

  // Asset resolution works without any 127.0.0.1 host lock and rejects unsafe / cross-origin backslash overrides.
  const resolved = resolveSculptedCarAssets(valor, new URLSearchParams(''), 'https://voxels.world/sf/')
  assert.ok(resolved.near.urls[0].startsWith('https://voxels.world/workbench/asset/sculpted/valor_duelist/near.glb'))
  assert.ok(resolved.near.urls[1].startsWith('https://voxels.world/sf/sculpted/valor_duelist/near.glb'))
  assert.throws(() => resolveSculptedCarAssets(valor, new URLSearchParams('sculptedCarUrl=http://evil.invalid/a.glb')))
  assert.throws(() => resolveSculptedCarAssets(valor, new URLSearchParams('sculptedCarUrl=/\\evil.invalid/a.glb'), 'https://voxels.world/sf/'))
  assert.throws(() => resolveSculptedCarAssets(valor, new URLSearchParams('sculptedCarUrl=\\\\evil.invalid/a.glb'), 'https://voxels.world/sf/'))
  assert.throws(() => resolveSculptedCarAssets(valor, new URLSearchParams('sculptedCarTrafficUrl=/\\evil.invalid/t.glb'), 'https://voxels.world/sf/'))
  assert.throws(() => resolveSculptedCarAssets(valor, new URLSearchParams('sculptedCarSha=abc')))
  // Multi-car scoped overrides isolate per-vehicle URLs cleanly.
  const multiQ = new URLSearchParams('sculptedCar=valor_duelist,marconi_3&sculptedCarUrl.marconi_3=/workbench/asset/sculpted/marconi_3/custom.glb')
  const multiMarconi = resolveSculptedCarAssets(marconi, multiQ, 'https://voxels.world/sf/')
  assert.equal(multiMarconi.near.urls[0], 'https://voxels.world/workbench/asset/sculpted/marconi_3/custom.glb')

  // Verify the actual dev workbench router serves `.glb` on the registered path and rejects bad extensions/traversal.
  const tmpWb = mkdtempSync(join(tmpdir(), 'vw-sculpted-wb-'))
  try {
    const stagedDir = join(tmpWb, 'sculpted', 'valor_duelist')
    mkdirSync(stagedDir, { recursive: true })
    const synthGlb = new Uint8Array(buildSyntheticCarGlb({ fullRig: true }))
    writeFileSync(join(stagedDir, 'near.glb'), synthGlb)
    const responses = []
    const wb = createWorkbenchHandler({
      root: tmpWb,
      workbenchDir: tmpWb,
      studioOn: true,
      workbenchOn: true,
      send: (_res, code, body, type) => responses.push({ code, body, type }),
      readJsonBody: async () => ({}),
      isLoopbackReq: () => true,
    })
    const handledOk = await wb.handleWorkbenchRoute(
      { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      {},
      new URL('http://127.0.0.1:5740/workbench/asset/sculpted/valor_duelist/near.glb'),
    )
    assert.equal(handledOk, true)
    assert.equal(responses[0].code, 200)
    assert.equal(responses[0].type, 'model/gltf-binary')
    assert.equal(responses[0].body.byteLength, synthGlb.byteLength)

    await wb.handleWorkbenchRoute(
      { method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } },
      {},
      new URL('http://127.0.0.1:5740/workbench/asset/sculpted/valor_duelist/secret.txt'),
    )
    assert.equal(responses[1].code, 403, 'unsupported extension remains blocked')
  } finally {
    rmSync(tmpWb, { recursive: true, force: true })
  }
  ok('manifest registry, validation, multi-vehicle params, workbench .glb router & opt-in query switches')
}

// ── 2. Vehicle-agnostic module hygiene (ZERO Valor-specific shaders/decoders/globals) ──
{
  const genericFiles = [
    '../page/sculpted-car-decode.ts',
    '../page/sculpted-car-measure.ts',
    '../page/sculpted-car-worker.ts',
    '../page/sculpted-car-rig.ts',
    '../page/sculpted-car-shader.ts',
    '../page/sculpted-car-runtime.ts',
  ]
  const banned = ['Valor Duelist', 'valor_duelist', 'globalThis.valor', 'VD.I', 'VLR', '37.46512555', 'vs_valor', 'fs_valor']
  for (const rel of genericFiles) {
    const src = readSource(new URL(rel, import.meta.url), 'utf8')
    for (const token of banned) {
      assert.equal(src.includes(token), false, `${rel} must remain vehicle-agnostic (found "${token}")`)
    }
  }
  for (const fn of ['vs_sculpted', 'fs_sculpted', 'fs_sculpted_vel', 'fs_sculpted_glass', 'fs_sculpted_glass_vel', 'fs_sculpted_aux']) {
    assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(`fn ${fn}(`), `missing color WGSL entry point ${fn}`)
  }
  assert.ok(SCULPTED_CAR_SHADOW_WGSL.includes('fn vs_sculpted_shadow('), 'missing shadow WGSL entry point')
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('struct SculptedModelParams'), 'missing SculptedModelParams uniform struct')
  ok('vehicle-agnostic source hygiene & WGSL entry-point contract')
}

// ── 3. Synthetic in-memory glTF 2.0 decode tests ─────────────────────────────
{
  const fullGlb = buildSyntheticCarGlb({ fullRig: true, sceneName: 'Marconi Prototype' })
  const expectedSha = createHash('sha256').update(new Uint8Array(fullGlb)).digest('hex')
  const decoded = await decodeSculptedGlb(fullGlb, { expectedSha256: expectedSha, strictRig: true })

  assert.equal(decoded.info.sha256, expectedSha)
  assert.equal(decoded.info.sceneName, 'Marconi Prototype')
  assert.equal(decoded.rig.length, SCULPTED_BONE_COUNT)
  assert.equal(decoded.info.rigPresentMask, 0xffff)
  assert.deepEqual(decoded.info.missingBones, [])
  assert.equal(decoded.geo.byteLength, decoded.info.vertices * SCULPTED_VERTEX_STRIDE)
  assert.equal(decoded.mats.length, decoded.materials.length * SCULPTED_MATERIAL_FLOATS)
  assert.equal(decoded.images.length, 3)
  const albedoImg = decoded.images[decoded.materials[0].tex[0]]
  const mrImg = decoded.images[decoded.materials[0].tex[1]]
  const normalImg = decoded.images[decoded.materials[0].tex[2]]
  assert.equal(albedoImg.name, 'albedo')
  assert.equal(albedoImg.levels.length, 2, '2x2 sRGB texture builds 2 mip levels')
  assert.equal(albedoImg.levels[0][3], 200, 'alpha channel preserved without premultiplication')
  assert.equal(mrImg.name, 'mr')
  assert.equal(mrImg.levels.length, 1, 'nearest-filtered texture skips mip generation')
  assert.equal(normalImg.name, 'normal')
  assert.equal(normalImg.levels.length, 2, '2x2 normal texture builds 2 mip levels')
  assert.ok(decoded.shadowCount > 0 && decoded.shadowCount < decoded.indices.length, 'shadowCount covers exterior+wheels only (excludes cabin+glass)')

  // Verify material flags from glTF extras (paint, opticalRole, cabin, emissive strength).
  assert.equal(decoded.materials[0].paint, true)
  assert.equal(decoded.materials[1].glass, true)
  assert.equal(decoded.materials[1].opticalRole, 1)
  assert.equal(decoded.materials[2].cabin, true)
  assert.ok(Math.abs(decoded.mats[2 * SCULPTED_MATERIAL_FLOATS + 8] - 1.0) < 1e-5, 'emissiveStrength scales emissiveFactor')

  // Verify wheel bone assignments: FR caliper stays on hub bone (5), FR tire & rotor step to roll bone (6).
  const frBrake = decoded.parts.find((p) => p.name === 'FR | Brake')
  const frTire = decoded.parts.find((p) => p.name === 'FR | Tire')
  const frRotor = decoded.parts.find((p) => p.name === 'FR | Rotor')
  assert.equal(frBrake?.bone, 5)
  assert.equal(frBrake?.role, 5)
  assert.equal(frTire?.bone, 6)
  assert.equal(frRotor?.bone, 6)
  assert.equal(frRotor?.role, 4)

  // Verify checksum mismatch and corrupted header fail cleanly.
  await assert.rejects(() => decodeSculptedGlb(fullGlb, { expectedSha256: '0'.repeat(64) }), /checksum mismatch/)
  await assert.rejects(() => decodeSculptedGlb(new ArrayBuffer(16)), /truncated GLB/)

  // Arbitrary 90-deg Y rotation transforms vertices & normals cleanly.
  const rotGlb = buildSyntheticCarGlb({ fullRig: false, customRotation: true })
  const rotDecoded = await decodeSculptedGlb(rotGlb, { strictRig: false })
  const f32 = new Float32Array(rotDecoded.geo)
  // Vertex 1 was local [0.2, 0, 0], rotated +90° around Y -> [0, 0, -0.2], translated by [1, 0.5, 0] -> [1, 0.5, -0.2].
  assert.ok(Math.abs(f32[11] - 1.0) < 1e-4 && Math.abs(f32[12] - 0.5) < 1e-4 && Math.abs(f32[13] - (-0.2)) < 1e-4, 'arbitrary node quaternion rotation applied')
  // Partial rig rejects when strictRig: true.
  await assert.rejects(() => decodeSculptedGlb(rotGlb, { strictRig: true }), /missing required rig bones/)

  // Nested non-uniform parent scale [2,1,1] + child 90° Z rotation preserves exact glTF affine order.
  const nestedGlb = buildSyntheticCarGlb({ fullRig: false, nestedScaleRotate: true })
  const nestedDecoded = await decodeSculptedGlb(nestedGlb, { strictRig: false })
  const nf = new Float32Array(nestedDecoded.geo)
  // Local vertex 1 = [0.2, 0, 0] -> Rz(+90°) -> [0, 0.2, 0] -> S(2,1,1) -> [0, 0.2, 0].
  // Local vertex 2 = [0, 0.2, 0] -> Rz(+90°) -> [-0.2, 0, 0] -> S(2,1,1) -> [-0.4, 0, 0].
  assert.ok(Math.abs(nf[11] - 0) < 1e-4 && Math.abs(nf[12] - 0.2) < 1e-4, 'nested S*R vertex 1 exact')
  assert.ok(Math.abs(nf[22] - (-0.4)) < 1e-4 && Math.abs(nf[23] - 0) < 1e-4, 'nested S*R vertex 2 exact (X scaled after Z rot)')

  // Strict rig rejects missing wheel-roll nodes (hubs present, zero roll bones).
  const noRollGlb = buildSyntheticCarGlb({ fullRig: true, omitRollNodes: true })
  await assert.rejects(() => decodeSculptedGlb(noRollGlb, { strictRig: true }), /missing required rig bones/)
  // Prefixed roll node names (`Wheel_FL_Roll`) are recognized cleanly too.
  const prefixedRollGlb = buildSyntheticCarGlb({ fullRig: true, prefixedRollNames: true })
  const prefixedDecoded = await decodeSculptedGlb(prefixedRollGlb, { strictRig: true })
  assert.equal(prefixedDecoded.info.rigPresentMask, 0xffff)

  // Wheelbase validation, out-of-bounds index rejection, and unsupported extensionsRequired rejection.
  assert.ok(Math.abs(decoded.info.wheelbaseMeters - 2.8) < 1e-4)
  await assert.rejects(
    () => decodeSculptedGlb(fullGlb, { expectedWheelbaseMeters: 4.5 }),
    /wheelbase mismatch/,
  )
  const badIdxGlb = buildSyntheticCarGlb({ fullRig: false, badIndex: true })
  await assert.rejects(() => decodeSculptedGlb(badIdxGlb), /out of vertex bounds/)
  const dracoGlb = buildSyntheticCarGlb({ fullRig: false, extensionsRequired: ['KHR_draco_mesh_compression'] })
  await assert.rejects(() => decodeSculptedGlb(dracoGlb), /unsupported required glTF extension/)
  ok('synthetic in-memory glTF 2.0 decode, affine S*R, strict roll rig, wheelbase & bounds checks')
}

// ── 4. Rig matrix math (doors, wheel susp/steer/roll/detach, cabin controls & anchors) ──
{
  const fullGlb = buildSyntheticCarGlb({ fullRig: true })
  const decoded = await decodeSculptedGlb(fullGlb)
  const manifest = getSculptedCarManifest('valor_duelist')
  const { cellsPerMeter } = sculptedCarFit(manifest)

  const buf = new Float32Array(SCULPTED_POSE_WORDS)
  const car = {
    key: 42,
    pos: [100, 10, 50],
    rot: [0, 0, 0, 1],
    off: [24, 0, 10.5],
    size: [48, 14, 21],
    hide: [],
    lamps: [0.8, 0.25, 1.5, 1],
    doorFL: 0.6,
    doorFR: 0,
  }
  const wheelState = new Map([[42, {
    steer: 0.2,
    surface: { speedKmh: 96.56064, wet: 0.4, dirt: 0.1, spray: 0.2 },
    wheels: [
      { steer: 0.2, roll: 1.1, susp: 0.5, heat: 0.7, detached: false },
      { steer: 0.2, roll: 1.1, susp: -0.25, heat: 0.6, detached: false },
      { steer: 0, roll: 1.1, susp: 0, heat: 0.3, detached: false },
      { steer: 0, roll: 1.1, susp: 0, heat: 0.2, detached: true },
    ],
  }]])
  fillSculptedRig(buf, 0, car, [64, 0, 0], decoded.rig, manifest, wheelState, 0.3, null, {
    carKey: 42, rpm: 0.6, kmh: 96.56064, gear: 3, throttle: 0.75,
  })

  // Helper to transform authored meter point `p` by bone `b`.
  const xform = (boneIdx, p) => {
    const o = boneIdx * 16
    return [
      buf[o] * p[0] + buf[o + 4] * p[1] + buf[o + 8] * p[2] + buf[o + 12],
      buf[o + 1] * p[0] + buf[o + 5] * p[1] + buf[o + 9] * p[2] + buf[o + 13],
      buf[o + 2] * p[0] + buf[o + 6] * p[1] + buf[o + 10] * p[2] + buf[o + 14],
    ]
  }

  // Body origin lands at (pos - origin) + (size/2 - off) = [100-64, 10, 50] + [0, 0, 0] = [36, 10, 50].
  const bodyOrigin = xform(0, [0, 0, 0])
  assert.ok(Math.hypot(bodyOrigin[0] - 36, bodyOrigin[1] - 10, bodyOrigin[2] - 50) < 1e-4)

  // Door FL hinge stays fixed while trailing door edge swings outward (-Z).
  const flPivot = decoded.rig[1].pivot
  const bodyAtHinge = xform(0, flPivot)
  const doorAtHinge = xform(1, flPivot)
  assert.ok(Math.hypot(bodyAtHinge[0] - doorAtHinge[0], bodyAtHinge[1] - doorAtHinge[1], bodyAtHinge[2] - doorAtHinge[2]) < 1e-4, 'door pivot stays invariant')
  const closedEdge = xform(0, [flPivot[0] - 1.0, flPivot[1], flPivot[2]])
  const openEdge = xform(1, [flPivot[0] - 1.0, flPivot[1], flPivot[2]])
  assert.ok(openEdge[2] < closedEdge[2] - 2.0, 'left door swings outward to -Z')

  // FL wheel hub lifts by exactly +0.5 world cells along Y.
  const flHub = decoded.rig[3].pivot
  const bodyAtFlHub = xform(0, flHub)
  const wheelAtFlHub = xform(3, flHub)
  const rollAtFlHub = xform(4, flHub)
  assert.ok(Math.abs((wheelAtFlHub[1] - bodyAtFlHub[1]) - 0.5) < 1e-4, 'FL suspension lift exact')
  assert.ok(Math.abs((rollAtFlHub[1] - bodyAtFlHub[1]) - 0.5) < 1e-4, 'FL roll hub matches susp lift')

  // Detached RR wheel (bones 9 & 10) zeroes out cleanly.
  assert.equal(buf.subarray(9 * 16, 11 * 16).every((v) => v === 0), true, 'detached wheel bones zeroed')

  // Lamps, rotor heat, speed (60 mph), and gear (3 = Drive) written to exact SCULPTED_POSE_LAYOUT slots.
  const L = SCULPTED_POSE_LAYOUT
  assert.ok(Math.abs(buf[L.BULBS_OFFSET] - 1.5) < 1e-5 && Math.abs(buf[L.BULBS_OFFSET + 1] - 0.8) < 1e-5 && Math.abs(buf[L.BULBS_OFFSET + 2] - 0.25) < 1e-5)
  assert.equal(buf[L.BULBS_OFFSET + 3], 60, '96.56064 km/h -> 60 mph')
  assert.ok(Math.abs(buf[L.ROTOR_OFFSET] - 0.7) < 1e-5, 'FL rotor heat packed')
  assert.equal(buf[L.DASH_OFFSET], 3, 'forward gear -> Drive (3)')

  // Door, cabin, and steering grip anchor helpers.
  const doorSpec = sculptedDriverDoor(decoded.rig[1], manifest)
  assert.ok(Math.abs(doorSpec.hinge[0] - flPivot[0] * cellsPerMeter) < 1e-4)
  assert.ok(Math.abs(doorSpec.openRadians - (60 * Math.PI) / 180) < 1e-4)
  const cabin = sculptedDriverCabin([48, 14, 21], { seat: [0, 0, 0], floorY: 0, ceilY: 0, halfW: 0 }, manifest)
  assert.ok(cabin.floorY > 3 && cabin.ceilY > cabin.floorY)
  const grips = sculptedSteeringGripLocal([48, 14, 21], 0.1, manifest)
  assert.ok(grips && grips.left[2] < grips.right[2])

  // Direct `pivotBoneMatrix` sanity check: 90° around Y maps +X to -Z.
  const m = new Float32Array(16)
  const ident = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])
  pivotBoneMatrix(m, 0, ident, [0, 0, 0], [0, 1, 0], Math.PI / 2)
  assert.ok(Math.abs(m[0]) < 1e-5 && Math.abs(m[2] - (-1)) < 1e-5)
  // Reversing driven vehicle alongside a stationary second instance: keyed driver telemetry affects only the driven car.
  const twoCarBuf = new Float32Array(SCULPTED_POSE_WORDS * 2)
  const parkedCar = { ...car, key: 99, lamps: [0, 0, 0, 1] }
  const revDriver = { carKey: 42, rpm: 0.4, kmh: -24, gear: -1, throttle: 0.5 }
  fillSculptedRig(twoCarBuf, 0, car, [64, 0, 0], decoded.rig, manifest, wheelState, 0, null, revDriver)
  fillSculptedRig(twoCarBuf, SCULPTED_POSE_WORDS, parkedCar, [64, 0, 0], decoded.rig, manifest, undefined, 0, null, undefined)
  assert.equal(twoCarBuf[L.DASH_OFFSET], 1, 'reversing driven car selects Reverse gear (1)')
  assert.equal(twoCarBuf[SCULPTED_POSE_WORDS + L.DASH_OFFSET], 0, 'stationary second car stays in Park (0)')
  assert.ok(twoCarBuf[L.BULBS_OFFSET + 3] > 0 && twoCarBuf[SCULPTED_POSE_WORDS + L.BULBS_OFFSET + 3] === 0, 'digital speed applies only to driven car')
  ok('28-bone rig matrix math, door/wheel/cabin kinematics, keyed telemetry & anchor helpers')
}

// ── 5. Unified `husk-street.ts` integration & `#2160` reflection inclusion ──
{
  const hadShaderStage = 'GPUShaderStage' in globalThis
  const hadBufUsage = 'GPUBufferUsage' in globalThis
  const hadTexUsage = 'GPUTextureUsage' in globalThis
  if (!hadShaderStage) globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  if (!hadBufUsage) globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
  if (!hadTexUsage) globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

  const makeMockGpuDevice = () => {
    const pipelinesCreated = []
    const drawCalls = []
    const makeBuffer = ({ label = '', size = 4 }) => ({
      label, size,
      getMappedRange: (off = 0, len = size - off) => new ArrayBuffer(len),
      unmap() {},
      destroy() {},
    })
    const makeTexture = ({ label = '', size = [1, 1], format = 'rgba8unorm', mipLevelCount = 1, dimension = '2d', usage = 0 }) => ({
      label,
      width: Array.isArray(size) ? size[0] : size.width,
      height: Array.isArray(size) ? size[1] : size.height,
      depthOrArrayLayers: Array.isArray(size) ? (size[2] ?? 1) : (size.depthOrArrayLayers ?? 1),
      format, mipLevelCount, dimension, usage,
      createView: () => ({ label: `${label}-view` }),
      destroy() {},
    })
    const device = {
      limits: { minStorageBufferOffsetAlignment: 256 },
      queue: {
        writeBuffer() {},
        writeTexture() {},
        onSubmittedWorkDone: () => Promise.resolve(),
      },
      createBuffer: makeBuffer,
      createTexture: makeTexture,
      createSampler: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createBindGroup: () => ({}),
      createShaderModule: ({ label }) => ({ label, getCompilationInfo: async () => ({ messages: [] }) }),
      createRenderPipeline: (d) => { pipelinesCreated.push(d.label); return { label: d.label, getBindGroupLayout: () => ({}) } },
      createRenderPipelineAsync: async (d) => { pipelinesCreated.push(d.label); return { label: d.label, getBindGroupLayout: () => ({}) } },
      createComputePipeline: (d) => ({ label: d.label }),
      createComputePipelineAsync: async (d) => ({ label: d.label }),
    }
    const pass = {
      setPipeline() {},
      setBindGroup() {},
      setVertexBuffer() {},
      setIndexBuffer() {},
      drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
        drawCalls.push({ indexCount, instanceCount, firstIndex, baseVertex, firstInstance })
      },
      drawIndexedIndirect() {},
    }
    return { device, pass, pipelinesCreated, drawCalls }
  }

  // Stock HSK1 street (no sculptedCar opt-in): zero sculpted pipelines created, sculptedModels === [].
  const stockMock = makeMockGpuDevice()
  const stockStreet = createHuskStreet(stockMock.device, ['rove'], {
    indirect: false, warmShadows: false, warmVelocity: false, sculptedCars: [],
  })
  await stockStreet.warm('rgba16float')
  assert.deepEqual(stockStreet.sculptedModels, [])
  assert.equal(stockMock.pipelinesCreated.some((l) => l.startsWith('sculpted-car-')), false, 'stock HSK1 warms zero sculpted pipelines')
  stockStreet.unload()

  // Opted-in sculpted car street: loads GLB, draws solid/glass/aux/shadow, ownsWheel, and feeds collectReflectionBodies!
  const glbBytes = buildSyntheticCarGlb({ fullRig: true, sceneName: 'Valor Mock', frontWheelX: 1.554, rearWheelX: -1.397 })
  const origFetch = globalThis.fetch
  globalThis.fetch = async (url) => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => glbBytes.slice(0),
  })
  try {
    // A complete shipped set selects the new renderer on desktop without URL flags.
    const sha256 = createHash('sha256').update(new Uint8Array(glbBytes)).digest('hex')
    const assets = Array.from({ length: 5 }, (_, i) => ({ url: 'sculpted/test-' + i + '.glb?v=abcd', sha256, bytes: glbBytes.byteLength }))
    const shipped = { id: 'valor_duelist', hi: assets[0], lods: assets.slice(1) }
    for (const options of [
      { variant: 'phone', shippedSculpts: [shipped] },
      { shippedSculpts: [{ ...shipped, lods: assets.slice(2) }] },
      { sculptedQuery: new URLSearchParams('sculptedCar=0'), shippedSculpts: [shipped] },
    ]) {
      const fallback = createHuskStreet(makeMockGpuDevice().device, [shipped.id], options)
      assert.deepEqual(fallback.sculptedModels, [])
      fallback.unload()
    }
    const release = createHuskStreet(makeMockGpuDevice().device, [shipped.id], { shippedSculpts: [shipped] })
    assert.deepEqual(release.sculptedModels, [shipped.id])
    const fetched = []
    const syntheticFetch = globalThis.fetch
    globalThis.fetch = async url => { fetched.push(url); return syntheticFetch(url) }
    await release.loadModel(shipped.id, ['unused-hsk.bin'])
    assert.deepEqual(fetched.sort(), assets.map(a => a.url).sort())
    release.unload()
    const tampered = createHuskStreet(makeMockGpuDevice().device, [shipped.id], {
      shippedSculpts: [{ ...shipped, lods: shipped.lods.map((a, i) => i === 3 ? { ...a, sha256: '0'.repeat(64) } : a) }],
    })
    await assert.rejects(tampered.loadModel(shipped.id, []), /checksum mismatch/)
    tampered.unload()
    // B1 (#2189): shipped release records with an `understructure` entry must preserve its URL and SHA-256 checksum!
    const uPos = new Float32Array([1.95, 0.25, -0.5, 2.15, 0.25, 0.5, 2.15, 0.68, 0.5])
    const uNrm = new Float32Array([1, 0, 0, 1, 0, 0, 1, 0, 0])
    const uIdx = new Uint16Array([0, 1, 2])
    const uBin = new Uint8Array(uPos.byteLength + uNrm.byteLength + 8)
    uBin.set(new Uint8Array(uPos.buffer), 0)
    uBin.set(new Uint8Array(uNrm.buffer), 36)
    uBin.set(new Uint8Array(uIdx.buffer), 72)
    const underGlbBytes = packGlb({
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      buffers: [{ byteLength: uBin.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36, target: 34962 },
        { buffer: 0, byteOffset: 36, byteLength: 36, target: 34962 },
        { buffer: 0, byteOffset: 72, byteLength: 6, target: 34963 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [1.95, 0.25, -0.5], max: [2.15, 0.68, 0.5] },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 2, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      materials: [{ name: 'Steel_Structural', pbrMetallicRoughness: { baseColorFactor: [0.22, 0.23, 0.25, 1], metallicFactor: 0.8, roughnessFactor: 0.45 } }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
      nodes: [{ name: 'Front_Radiator_Core', mesh: 0, extras: { revealZone: 'front', deformWithCrashGrid: true, radiatorAnchor: [2.1, 0.45, 0] } }],
    }, uBin)
    const underSha256 = createHash('sha256').update(new Uint8Array(underGlbBytes)).digest('hex')
    const underAsset = { url: 'sculpted/test-under.glb?v=abcd', sha256: underSha256, bytes: underGlbBytes.byteLength }
    const shippedWithUnder = { ...shipped, understructure: underAsset }
    const fetchedWithUnder = []
    globalThis.fetch = async url => {
      fetchedWithUnder.push(url)
      if (String(url) === underAsset.url) return { ok: true, status: 200, arrayBuffer: async () => underGlbBytes.slice(0) }
      return syntheticFetch(url)
    }
    const releaseUnder = createHuskStreet(makeMockGpuDevice().device, [shipped.id], { shippedSculpts: [shippedWithUnder] })
    await releaseUnder.loadModel(shipped.id, ['unused-hsk.bin'])
    assert.deepEqual(
      fetchedWithUnder.sort(),
      [...assets.map(a => a.url), underAsset.url].sort(),
      'shipped release record with understructure must fetch its understructure GLB',
    )
    assert.ok(releaseUnder.understructureAnchorsFor?.(shipped.id)?.radiatorAnchor, 'shipped understructure GLB decoded radiator anchor')
    releaseUnder.unload()
    const tamperedUnder = createHuskStreet(makeMockGpuDevice().device, [shipped.id], {
      shippedSculpts: [{ ...shipped, understructure: { ...underAsset, sha256: '0'.repeat(64) } }],
    })
    await assert.rejects(tamperedUnder.loadModel(shipped.id, []), /checksum mismatch/)
    tamperedUnder.unload()
    // #2385: files fetched before the street could use them are the ones it loads, each asked for once. One that failed early
    // is asked for again, and a second load of the car does not find bytes the decoder has already taken.
    const asks = new Map(), failFirst = assets[2].url
    globalThis.fetch = async (url, init) => {
      asks.set(url, [...(asks.get(url) ?? []), init?.priority ?? 'street'])
      if (url === failFirst && asks.get(url).length === 1) throw new Error('connection dropped')
      return String(url) === underAsset.url ? { ok: true, status: 200, arrayBuffer: async () => underGlbBytes.slice(0) } : syntheticFetch(url)
    }
    const everyUrl = [...assets.map(a => a.url), underAsset.url]
    await fetchCarsAhead([shipped.id, 'not_shipped'], { query: null, variant: 'desktop', shipped: [shippedWithUnder] })
    assert.deepEqual([...asks.keys()].sort(), [...everyUrl].sort(), 'every file the street loads is fetched ahead, and no other')
    const early = createHuskStreet(makeMockGpuDevice().device, [shipped.id], { shippedSculpts: [shippedWithUnder] })
    await early.loadModel(shipped.id, [])
    for (const url of everyUrl) assert.deepEqual(asks.get(url), url === failFirst ? ['low', 'street'] : ['low'], `${url} is asked for once, unless it failed`)
    await early.loadModel(shipped.id, [])
    for (const url of everyUrl) assert.equal(asks.get(url).at(-1), 'street', 'a second load fetches for itself')
    // #2269: a car decoded while another uploads is loaded from that, not fetched again; one let go is.
    const asked = () => everyUrl.reduce((n, url) => n + asks.get(url).length, 0)
    let before = asked(), starts = 0
    early.readAhead(shipped.id)
    const held = await early.loadModel(shipped.id, [], () => { starts++ })
    assert.equal(asked() - before, everyUrl.length, 'a car decoded ahead is fetched once')
    assert.equal(starts, 1, 'its upload start is told once')
    assert.ok(held.gpuBytes > 0 && early.hasFullPackReady(shipped.id, true), 'and it is whole on the GPU')
    before = asked()
    early.readAhead(shipped.id)
    early.readAhead(null)
    await early.loadModel(shipped.id, [])
    assert.equal(asked() - before, everyUrl.length * 2, 'a car let go is fetched for its own load')
    // A car dropped while it loads stops, and is not published after all.
    early.evictModel(shipped.id)
    await assert.rejects(early.loadModel(shipped.id, [], () => { early.evictModel(shipped.id) }), { name: 'AbortError' }, 'a load whose car was dropped')
    assert.ok(!early.hasFullPackReady(shipped.id, true), 'and nothing of it is on the street')
    const [older, newer] = await Promise.allSettled([early.loadModel(shipped.id, []), early.loadModel(shipped.id, [])])
    assert.deepEqual([older.status, older.reason?.name, newer.status], ['rejected', 'AbortError', 'fulfilled'], 'of two loads of one car the newer lands')
    early.unload()
    before = asked()
    await fetchCarsAhead([shipped.id], { query: new URLSearchParams('sculptedCar=0'), variant: 'desktop', shipped: [shipped] })
    await fetchCarsAhead([shipped.id], { query: null, variant: 'phone', shipped: [shipped] })
    assert.equal(asked(), before, 'a page that draws no such car fetches nothing for it')
    // #2590: in play the decode worker asks for a car's files itself. Fetched on the page's thread, their 5 to 25 MB held frames up.
    const inWorker = new AsyncLocalStorage(), askedBy = []
    const pageLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
    globalThis.Worker = class {
      postMessage(ask) {
        void inWorker.run(true, () => answerDecodeAsk(ask)).then(({ answer }) => this.onmessage({ data: answer }))
      }
      terminate() {}
    }
    Object.defineProperty(globalThis, 'location', { value: { href: 'https://voxels.test/play/?start=clay' }, configurable: true })
    globalThis.fetch = async (url, init) => {
      askedBy.push([url, inWorker.getStore() ? 'worker' : 'page', init.cache])
      const path = everyUrl.find(at => new URL(at, location.href).href === url)
      return path === underAsset.url ? { ok: true, status: 200, arrayBuffer: async () => underGlbBytes.slice(0) } : syntheticFetch(path)
    }
    try {
      const offThread = createHuskStreet(makeMockGpuDevice().device, [shipped.id], { shippedSculpts: [shippedWithUnder] })
      await offThread.loadModel(shipped.id, [])
      assert.ok(offThread.hasFullPackReady(shipped.id, true), 'a car whose files the worker fetched is whole on the GPU')
      offThread.unload()
      assert.deepEqual(askedBy.sort(), everyUrl.map(url => [new URL(url, location.href).href, 'worker', 'force-cache']).sort(),
        'the worker asks for each file of a car once, by its whole address, and the page for none')
      globalThis.fetch = async () => ({ ok: false, status: 503 })
      const cutOff = createHuskStreet(makeMockGpuDevice().device, [shipped.id], { shippedSculpts: [shippedWithUnder] })
      await assert.rejects(cutOff.loadModel(shipped.id, []), /failed to fetch .*HTTP 503/, 'a file no address gives is told as that')
      cutOff.unload()
    } finally {
      delete globalThis.Worker
      if (pageLocation) Object.defineProperty(globalThis, 'location', pageLocation)
      else delete globalThis.location
    }
    globalThis.fetch = syntheticFetch

    const mock = makeMockGpuDevice()
    const street = createHuskStreet(mock.device, ['valor_duelist'], {
      indirect: false, warmShadows: true, warmVelocity: false, sculptedCars: ['valor_duelist'],
    })
    assert.deepEqual(street.sculptedModels, ['valor_duelist'])
    await street.warm('rgba16float')
    const sculptedPipes = mock.pipelinesCreated.filter((l) => l.startsWith('sculpted-car-'))
    const variants = ['solid0', 'solid1', 'glass0', 'glass1', 'glass1React', 'aux', 'shadow',
      'solidDamaged0', 'solidDamaged1', 'glassDamaged0', 'glassDamaged1', 'glassDamaged1React', 'auxDamaged', 'shadowDamaged']
    assert.deepEqual(sculptedPipes.sort(), variants.map(name => 'sculpted-car-' + name).sort())

    const loadRes = await street.loadModel('valor_duelist', ['unused-hsk.bin'])
    assert.equal(loadRes.name, 'valor_duelist')
    assert.ok(loadRes.triangles > 0 && loadRes.gpuBytes > 0)
    assert.equal(street.demoteToLod2('valor_duelist'), false, 'active sculpted car is never demoted to fleet LOD2')

    const piece = { meshDrawn: false }
    const carPose = {
      key: 77,
      pos: [10, 0, 0],
      rot: [0, 0, 0, 1],
      off: [24, 0, 10.5],
      size: [48, 14, 21],
      hide: [piece],
      lamps: [0.4, 0, 1.2, 1],
    }
    const cam = { eye: [0, 5, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.6 }
    street.collectAll((id, out) => (id === 'valor_duelist' ? [carPose] : out), cam, 1280, 720)
    assert.equal(piece.meshDrawn, true, 'sculpted car hides voxel fallback piece')
    assert.equal(street.hasVisible, true)
    assert.equal(street.ownsWheel?.(77), true, 'ownsWheel suppresses duplicate stock wheels without globalThis')
    assert.equal(street.ownsWheel?.(999), false)

    // CRITICAL (#2160, #2177, #2189): shared reflection collector automatically includes sculpted cars
    // AND forwards live repainted color (`setCarPaint` / `car.paint`) to wet asphalt reflections!
    street.setCarPaint(77, { color: [0.05, 0.9, 0.1], finish: 0, metallic: 0, roughness: 0.2, coat: 1 })
    const reflBodies = []
    const added = street.collectReflectionBodies?.(reflBodies, [10, 0, 0]) ?? 0
    assert.equal(added, 1, 'sculpted car automatically collected for wet-road reflections (#2160)')
    assert.deepEqual(reflBodies[0].paint, [0.05, 0.9, 0.1], 'repainted sculpted car reflects live override color on wet asphalt')
    assert.equal(reflBodies[0].cabinFrac, VALOR_DUELIST_MANIFEST.cabinFrac)
    assert.equal(reflBodies[0].isPlayer, true)
    assert.ok(Math.abs(reflBodies[0].headLamp - 1.2) < 1e-5)
    // Clearing paint override falls back cleanly to manifest factory paint.
    street.setCarPaint(77, null)
    const fallbackRefl = []
    street.collectReflectionBodies?.(fallbackRefl, [10, 0, 0])
    assert.deepEqual(fallbackRefl[0].paint, VALOR_DUELIST_MANIFEST.paintFallbackRgb, 'cleared paint override falls back to factory paint')

    // Cabin & steering grip hooks exposed cleanly via HuskStreetPass (zero globalThis).
    const cabinAdj = street.driverCabinFor?.('valor_duelist', [48, 14, 21], { seat: [24, 2, 10.5], floorY: 2, ceilY: 11, halfW: 3 })
    assert.ok(cabinAdj && cabinAdj.halfW === VALOR_DUELIST_MANIFEST.cabin.halfWidthCells)
    const gripAdj = street.steeringGripLocalFor?.('valor_duelist', [48, 14, 21], 0.15)
    assert.ok(gripAdj && gripAdj.left[2] < gripAdj.right[2])

    // Prepare + draw solid/glass/aux + shadow passes cleanly.
    const dummyBuf = mock.device.createBuffer({ label: 'dummy', size: 256 })
    const dummyTex = mock.device.createTexture({ label: 'dummy', size: [1, 1] })
    const ready = street.prepare({
      width: 1280, height: 720, format: 'rgba16float',
      view: cam, prevView: cam, prevAspect: 1280 / 720,
      ndcJitter: [0, 0], temporal: false, writeVelocity: false, cameraCut: false,
      sun: [0.3, 0.8, 0.5, 1], sunColour: [1, 0.95, 0.9, 1], ambient: [0.2, 0.25, 0.3, 1],
      tubeLights: dummyBuf, knobs: dummyBuf,
      world: { globals: dummyBuf, sunMap: dummyTex.createView(), localLights: dummyBuf },
    })
    assert.equal(ready, true)
    street.record(mock.pass)
    street.recordGlass(mock.pass)
    street.recordAux(mock.pass)
    assert.ok(mock.drawCalls.length >= 3, `expected solid + glass + aux draws, got ${mock.drawCalls.length}`)
    const stats = street.stats()
    assert.equal(stats.visible, 1)
    assert.ok(stats.draws > 0 && stats.triangles > 0)

    const casts = street.castShadows({
      uniformBuffer: dummyBuf,
      stats: () => ({
        sunDir: [0.3, 0.8, 0.5],
        snappedOrigins: [[0, 0, 0], [0, 0, 0]],
        cascadeRadii: [200, 600],
        cascade0Alone: 180,
      }),
    })
    assert.equal(casts, true)
    const preShadowDraws = mock.drawCalls.length
    street.recordShadow(mock.pass, 0)
    assert.equal(mock.drawCalls.length, preShadowDraws + 1, 'sculpted car casts directional shadow')

    street.unload()
    assert.equal(piece.meshDrawn, false, 'unload restores hidden pieces cleanly')
    assert.equal(street.ownsWheel?.(77), false)
  } finally {
    globalThis.fetch = origFetch
    if (!hadShaderStage) delete globalThis.GPUShaderStage
    if (!hadBufUsage) delete globalThis.GPUBufferUsage
    if (!hadTexUsage) delete globalThis.GPUTextureUsage
  }
  ok('unified husk-street.ts integration, reflection collection (#2160), shadows & stock isolation')
}

// ── 5b. Rear doors and the other seats, measured (#2447) ─────────────────────
{
  const words = SCULPTED_VERTEX_STRIDE / 4, scale = sculptedCarFit(VALOR_DUELIST_MANIFEST).cellsPerMeter
  const panel = (bone, from, to) => {
    const geo = new ArrayBuffer(SCULPTED_VERTEX_STRIDE * 3), at = new Float32Array(geo), bones = new Uint8Array(geo)
    // Two corners of the panel, and a vertex of another part further back that must not count.
    ;[[from, bone], [to, bone], [to - 3, 0]].forEach(([x, b], v) => { at[v * words] = x; bones[v * SCULPTED_VERTEX_STRIDE + 40] = b })
    return geo
  }
  const bone = { present: true, pivot: [-0.2, 0.6, -0.8], openRadians: 1.1 }, i = SCULPTED_BONE.DOOR_RL
  const front = sculptedDriverDoor(bone, VALOR_DUELIST_MANIFEST), rear = sculptedRearDoor(bone, rearDoorEdges(panel(i, -0.2, -1.1)).left, VALOR_DUELIST_MANIFEST)
  assert.ok(Math.abs(rear.length - 0.9 * scale) < 1e-3, `a rear door is as long as its own panel (${rear.length})`)
  assert.ok(Math.abs((rear.length - rear.outer[0]) - (front.length - front.outer[0])) < 1e-6, 'its handle is as far from its free edge as the front one')
  assert.ok(rear.inner[0] > 0 && rear.inner[0] < rear.length, 'its rail is on the panel')
  assert.equal(sculptedRearDoor(bone, rearDoorEdges(panel(0, -0.2, -1.1)).left, VALOR_DUELIST_MANIFEST), undefined, 'no panel, no door')
  const size = [48, 13, 20], cabin = { ...VALOR_DUELIST_MANIFEST.cabin, seatOffsetMeters: [-0.1, 0.2, -0.4], seatsMeters: [[-0.1, 0.5, -0.4], [-0.1, 0.5, 0.4], [-1, 0.55, -0.35], [-1, 0.55, 0.35]] }
  const places = sculptedSeatPlaces(size, { ...VALOR_DUELIST_MANIFEST, cabin })
  assert.ok(Math.abs(places.front[2] - (size[2] / 2 + 0.4 * scale)) < 1e-3 && places.rearLeft[0] < places.front[0] && places.rearRight[2] > size[2] / 2)
  assert.deepEqual(Object.keys(sculptedSeatPlaces(size, { ...VALOR_DUELIST_MANIFEST, cabin: { ...cabin, seatsMeters: cabin.seatsMeters.slice(0, 2) } })), ['front'], 'a two-seater has no rear seats')
  // The city bus lists its back bench first. By their places in the list those were its front seat and its rear pair.
  const bus = getSculptedCarManifest('bus'), busSize = [122, 32, 26], all = sculptedSeatPlaces(busSize, bus)
  const named = seatsOf({ scheme: 'drive', size: busSize, motor: { front: 0 }, seats: bus.cabin.seatsMeters.map((p) => [busSize[0] / 2 + p[0] * 10, p[1] * 10, busSize[2] / 2 + p[2] * 10]) })
  for (const { seat, at } of named.slice(1)) assert.ok(Math.hypot(all[seat][0] - at[0], all[seat][2] - at[2]) < 2, `the bus: ${seat} is where the world has it (${all[seat]?.map((v) => v.toFixed(0))}, ${at.map((v) => v.toFixed(0))})`)
  assert.deepEqual(Object.keys(all).sort(), named.slice(1).map((s) => s.seat).sort())
  ok('rear doors take their length from their own panel, the other seats their place from the cabin (#2447)')
}

// ── 6. Optional real cached Valor GLB validation (skipped cleanly in CI) ─────
const CACHE_BASE = join(homedir(), '.cache', 'vw-astra-blender-valor-runtime')
const CACHED_VALOR_NEAR = join(CACHE_BASE, 'near', 'car.glb')
const CACHED_VALOR_TRAFFIC = join(CACHE_BASE, 'traffic', 'car.glb')
if (existsSync(CACHED_VALOR_NEAR)) {
  const bytes = readFileSync(CACHED_VALOR_NEAR)
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  const sha = createHash('sha256').update(bytes).digest('hex')
  const decoded = await decodeSculptedGlb(buf, {
    expectedSha256: sha,
    materials: VALOR_DUELIST_MANIFEST.materials,
    rig: VALOR_DUELIST_MANIFEST.rig,
    display: VALOR_DUELIST_MANIFEST.display,
    defaultDoorOpenDegrees: VALOR_DUELIST_MANIFEST.door.defaultOpenDegrees,
    expectedWheelbaseMeters: VALOR_DUELIST_MANIFEST.wheelbaseMeters,
    strictRig: true,
  })
  assert.equal((decoded.info.rigPresentMask & 0xffff) >>> 0, 0xffff, 'real Valor near GLB has all 16 core rig bones')
  assert.ok(decoded.info.counts.exterior > 100_000)
  assert.ok(decoded.info.counts.wheels > 50_000)
  assert.ok(decoded.info.counts.interior > 50_000)
  assert.ok(decoded.info.counts.glass > 1_000)
  assert.ok(decoded.shadowCount > 0)
  assert.equal(decoded.materials.filter((m) => m.paint).length, 1, 'manifest paint rule matches Valor urethane paint')
  assert.ok(decoded.materials.filter((m) => m.cabin).length >= 10, 'manifest cabin rule matches Valor interior materials')
  assert.ok(decoded.materials.filter((m) => m.opticalRole > 0).length >= 5, 'manifest optical rules match glass/lamps')
  // Confirm manifest-driven display vertex roles (6, 7, 8..11) tagged accurately without decoder hardcoding.
  const u8 = new Uint8Array(decoded.geo)
  const roleCounts = new Map()
  for (let v = 0; v < decoded.info.vertices; v++) {
    const r = u8[v * SCULPTED_VERTEX_STRIDE + 42]
    if (r >= 6) roleCounts.set(r, (roleCounts.get(r) ?? 0) + 1)
  }
  assert.ok((roleCounts.get(6) ?? 0) > 0, 'neutral-zero display vertices tagged from manifest')
  assert.ok((roleCounts.get(7) ?? 0) > 0, 'gear-frame display vertices tagged from manifest')
  assert.ok((roleCounts.get(8) ?? 0) > 0 && (roleCounts.get(11) ?? 0) > 0, 'P..D gear glyph vertices tagged from manifest')
  ok(`real cached Valor near GLB decoded (${decoded.info.triangles} tris, ${decoded.info.textures} textures, ${Math.round(decoded.info.decodeMs)} ms)`)

  if (existsSync(CACHED_VALOR_TRAFFIC)) {
    const tBytes = readFileSync(CACHED_VALOR_TRAFFIC)
    const tBuf = tBytes.buffer.slice(tBytes.byteOffset, tBytes.byteOffset + tBytes.byteLength)
    const tDecoded = await decodeSculptedGlb(tBuf, {
      materials: VALOR_DUELIST_MANIFEST.materials,
      rig: VALOR_DUELIST_MANIFEST.rig,
      display: VALOR_DUELIST_MANIFEST.display,
      defaultDoorOpenDegrees: VALOR_DUELIST_MANIFEST.door.defaultOpenDegrees,
      strictRig: true,
    })
    assert.equal((tDecoded.info.rigPresentMask & 0xffff) >>> 0, 0xffff)
    assert.ok(tDecoded.info.triangles < decoded.info.triangles)
    ok(`real cached Valor traffic GLB decoded (${tDecoded.info.triangles} tris, ${tDecoded.info.textures} textures)`)
  }
} else {
  console.log('  skip cached Valor GLB check (not present on disk; CI-safe synthetic suite passed)')
}

console.log('sculpted-car-decode ok')
