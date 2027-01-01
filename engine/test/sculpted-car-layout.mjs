// ABI, layout, 28-bone rig, semantic part/pane ranges, 5-tier coarse LOD, and modular WGSL
// composer verification for sculpted cars (#2163).
// Runs headlessly in CI with zero `.cache` dependency using synthetic glTF 2.0 `.glb` payloads,
// and additionally validates the real W0.2a rebinned Valor GLB (`v2-rebinned/near/car.glb`) when present.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { readSource } from './lib/page-source.ts'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HERO_PART_ID } from '../page/hero-limits.ts'
import {
  decodeSculptedGlb,
  SCULPTED_BONE,
  SCULPTED_BONE_COUNT,
  SCULPTED_CORE_BONE_COUNT,
  SCULPTED_LOD_COUNT,
  SCULPTED_MATERIAL_FLOATS,
  SCULPTED_MATERIAL_LAYOUT,
  SCULPTED_PANE_ID,
  SCULPTED_PART_ID,
  SCULPTED_VERTEX_STRIDE,
  sculptedPaneZone,
} from '../page/sculpted-car-decode.ts'
import {
  registerSculptedCar,
  resolveSculptedCarAssets,
  validateSculptedCarManifest,
  VALOR_DUELIST_MANIFEST,
} from '../page/sculpted-car-manifest.ts'
import {
  fillSculptedRig,
  SCULPTED_POSE_LAYOUT,
  SCULPTED_POSE_WORDS,
  sculptedVisiblePartRanges,
  writeSculptedDamageScalars,
  writeSculptedLodDither,
  writeSculptedPaintOverride,
  writeSculptedStrobe,
} from '../page/sculpted-car-rig.ts'
import {
  createSculptedCarRuntime,
  SCULPTED_MAX_INSTANCES,
} from '../page/sculpted-car-runtime.ts'
import {
  SCULPTED_BINDINGS,
  SCULPTED_CAR_COLOR_WGSL,
  SCULPTED_CAR_SHADOW_WGSL,
} from '../page/sculpted-car-shader.ts'
import { initPipelineRegistry } from '../page/pipeline-registry.ts'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'
import { VEHICLE_DAMAGE_VERTEX_WGSL, VEHICLE_DAMAGE_WGSL } from '../page/vehicle-damage-wgsl.ts'
import { VEHICLE_PBR_GLASS_WGSL } from '../page/vehicle-pbr-glass.ts'
import { VEHICLE_PBR_INTERIOR_WGSL } from '../page/vehicle-pbr-interior.ts'
import { VEHICLE_PBR_LIGHTS_WGSL } from '../page/vehicle-pbr-lights.ts'
import { VEHICLE_PBR_PAINT_WGSL } from '../page/vehicle-pbr-paint.ts'
import { VEHICLE_PBR_WHEELS_WGSL } from '../page/vehicle-pbr-wheels.ts'

const ok = (name) => console.log(`  ok   ${name}`)

// Minimal WGSL struct layout parser (storage address space rules for mat4x4f, vec4f, and fixed arrays).
function parseWgslStructLayout(wgsl, structName) {
  const re = new RegExp(`struct\\s+${structName}\\s*\\{([^}]*)\\}`, 'm')
  const match = re.exec(wgsl)
  assert.ok(match, `WGSL missing struct ${structName}`)
  const body = match[1].replace(/\/\/[^\n]*/g, '')
  const entries = []
  let depth = 0
  let start = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '<') depth++
    else if (ch === '>') depth--
    else if (ch === ',' && depth === 0) {
      const part = body.slice(start, i).trim()
      if (part) entries.push(part)
      start = i + 1
    }
  }
  const tail = body.slice(start).trim()
  if (tail) entries.push(tail)

  const fields = new Map()
  let byteOffset = 0
  let maxAlign = 4
  for (const entry of entries) {
    const fm = /^([A-Za-z_]\w*)\s*:\s*(.+)$/.exec(entry)
    assert.ok(fm, `unparseable field "${entry}" in struct ${structName}`)
    const [, name, rawType] = fm
    const ty = rawType.replace(/\s+/g, '')
    let align = 0
    let size = 0
    if (ty === 'vec4f' || ty === 'vec4u' || ty === 'vec4i') {
      align = 16
      size = 16
    } else if (ty === 'mat4x4f') {
      align = 16
      size = 64
    } else if (ty === 'f32' || ty === 'u32' || ty === 'i32') {
      align = 4
      size = 4
    } else {
      const am = /^array<([^,]+),(\d+)>$/.exec(ty)
      assert.ok(am, `unsupported WGSL type "${ty}" in struct ${structName}`)
      const [, elemTy, countStr] = am
      const count = Number(countStr)
      if (elemTy === 'mat4x4f') {
        align = 16
        size = 64 * count
      } else if (elemTy === 'vec4f') {
        align = 16
        size = 16 * count
      } else {
        throw new Error(`unsupported array element "${elemTy}"`)
      }
    }
    maxAlign = Math.max(maxAlign, align)
    byteOffset = Math.ceil(byteOffset / align) * align
    fields.set(name, { byteOffset, floatOffset: byteOffset / 4, byteSize: size, floatSize: size / 4, type: ty })
    byteOffset += size
  }
  const totalBytes = Math.ceil(byteOffset / maxAlign) * maxAlign
  return { fields, totalBytes, totalFloats: totalBytes / 4, maxAlign }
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

function buildTestGlb({
  splitRotors = true,
  includeInterior = true,
  includeGlass = true,
  includeDoors = true,
  includeWheels = true,
  includePanels = true,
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

  const posBv = pushView(new Float32Array([0, 0, 0, 0.3, 0, 0, 0, 0.3, 0]))
  const norBv = pushView(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]))
  const uvBv = pushView(new Float32Array([0, 0, 1, 0, 0, 1]))
  const idxBv = pushView(new Uint16Array([0, 1, 2]))

  const accessors = [
    { bufferView: posBv, componentType: 5126, count: 3, type: 'VEC3' },
    { bufferView: norBv, componentType: 5126, count: 3, type: 'VEC3' },
    { bufferView: uvBv, componentType: 5126, count: 3, type: 'VEC2' },
    { bufferView: idxBv, componentType: 5123, count: 3, type: 'SCALAR' },
  ]
  const prim = (material) => ({
    attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
    indices: 3,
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
      name: 'BodyPaint',
      extras: { paint: true, pbrExtra0: [0.5, 0.25, 0.75, 1.0], pbrExtra1: [0.1, 0.2, 0.3, 0.4] },
      pbrMetallicRoughness: { baseColorFactor: [0.8, 0.2, 0.1, 1], roughnessFactor: 0.2, metallicFactor: 0.7 },
    },
    {
      name: 'GlassPane',
      extras: { opticalRole: 'solar_glass' },
      pbrMetallicRoughness: { baseColorFactor: [0.1, 0.15, 0.2, 1], roughnessFactor: 0.05, metallicFactor: 0 },
      extensions: { KHR_materials_transmission: { transmissionFactor: 0.9 } },
    },
    {
      name: 'CabinTrim',
      extras: { cabin: true },
      pbrMetallicRoughness: { baseColorFactor: [0.15, 0.15, 0.16, 1], roughnessFactor: 0.8, metallicFactor: 0 },
    },
    {
      name: 'WheelAlloy',
      pbrMetallicRoughness: { baseColorFactor: [0.6, 0.6, 0.62, 1], roughnessFactor: 0.35, metallicFactor: 0.85 },
    },
  ]

  const nodes = []
  const addNode = (n) => { const id = nodes.length; nodes.push(n); return id }

  const extChildren = [
    addNode({ name: 'Paint_BODY', mesh: 0, extras: { partId: SCULPTED_PART_ID.BODY } }),
  ]
  if (includePanels) {
    // Deliberately interleave partIds out of numeric order to prove decoder sorts into contiguous partRanges.
    extChildren.push(
      addNode({ name: 'Paint_TAILGATE', mesh: 0, extras: { partId: SCULPTED_PART_ID.TAILGATE } }),
      addNode({ name: 'Paint_HOOD', mesh: 0, extras: { partId: SCULPTED_PART_ID.HOOD } }),
      addNode({ name: 'Trim_HOOD', mesh: 0, extras: { partId: SCULPTED_PART_ID.HOOD } }),
      addNode({ name: 'Paint_FRONT_BUMPER', mesh: 0, extras: { partId: SCULPTED_PART_ID.FRONT_BUMPER } }),
      addNode({ name: 'Grille_FRONT', mesh: 0, extras: { partId: SCULPTED_PART_ID.FRONT_BUMPER, subpart: 'grille', separable: true } }),
      addNode({ name: 'Paint_REAR_BUMPER', mesh: 0, extras: { partId: SCULPTED_PART_ID.REAR_BUMPER } }),
      addNode({ name: 'Paint_FENDER_FL', mesh: 0, extras: { partId: SCULPTED_PART_ID.FENDER_FL } }),
      addNode({ name: 'Light_head_L', mesh: 0, extras: { partId: SCULPTED_PART_ID.LAMPS_FRONT } }),
      addNode({ name: 'Light_tail_L', mesh: 0, extras: { partId: SCULPTED_PART_ID.LAMPS_REAR } }),
    )
  }
  if (includeDoors) {
    const flChildren = [addNode({ name: 'Paint_FL', mesh: 0, extras: { partId: SCULPTED_PART_ID.DOOR_FL } })]
    const frChildren = [addNode({ name: 'Paint_FR', mesh: 0, extras: { partId: SCULPTED_PART_ID.DOOR_FR } })]
    if (includeGlass) {
      flChildren.push(addNode({ name: 'Glass_Door_FL', mesh: 1, extras: { partId: SCULPTED_PART_ID.DOOR_FL, pane: 'Door_FL' } }))
      frChildren.push(addNode({ name: 'Glass_Door_FR', mesh: 1, extras: { partId: SCULPTED_PART_ID.DOOR_FR, pane: 'Door_FR' } }))
    }
    extChildren.push(
      addNode({ name: 'Door_FL', translation: [0.85, 0.62, -0.92], extras: { anim: 'DOOR_FL', partId: SCULPTED_PART_ID.DOOR_FL, openDegrees: -62 }, children: flChildren }),
      addNode({ name: 'Door_FR', translation: [0.85, 0.62, 0.92], extras: { anim: 'DOOR_FR', partId: SCULPTED_PART_ID.DOOR_FR, openDegrees: 62 }, children: frChildren }),
    )
  }
  if (includeGlass) {
    extChildren.push(
      addNode({ name: 'Glass_Windshield', mesh: 1, extras: { partId: SCULPTED_PART_ID.GLASS_FIXED, pane: 'Windshield' } }),
      addNode({ name: 'Glass_Backlight', mesh: 1, extras: { partId: SCULPTED_PART_ID.GLASS_FIXED, pane: 'Backlight' } }),
      addNode({ name: 'Glass_Quarter_L', mesh: 1, extras: { partId: SCULPTED_PART_ID.GLASS_FIXED, pane: 'Quarter_L' } }),
      addNode({ name: 'Glass_Quarter_R', mesh: 1, extras: { partId: SCULPTED_PART_ID.GLASS_FIXED, pane: 'Quarter_R' } }),
    )
  }

  const rootNodes = [addNode({ name: 'Exterior', children: extChildren })]

  if (includeWheels) {
    const wheelChildren = []
    const wheelDefs = [
      ['FL', [1.554, 0.36, -0.81]],
      ['FR', [1.554, 0.36, 0.81]],
      ['RL', [-1.397, 0.36, -0.81]],
      ['RR', [-1.397, 0.36, 0.81]],
    ]
    for (const [c, t] of wheelDefs) {
      const tire = addNode({ name: `${c} | Tire`, mesh: 3, extras: { role: 'tire', spins: true } })
      const rim = addNode({ name: `${c} | Forging`, mesh: 3, extras: { role: 'alloy', spins: true } })
      const brake = addNode({ name: `${c} | Brake`, mesh: 3, extras: { role: 'fixed', spins: false } })
      const fixedGroup = addNode({ name: `${c}_Fixed`, children: [brake], extras: { detachableWithWheel: false } })
      if (splitRotors) {
        const rollGroup = addNode({ name: `${c}_Roll`, children: [rim, tire], extras: { detachableWithWheel: true } })
        const rotorMesh = addNode({ name: `${c} | Rotor`, mesh: 3, extras: { role: 'rotor', spins: true, detachableWithWheel: false } })
        const rotorGroup = addNode({ name: `${c}_Rotor`, children: [rotorMesh], extras: { role: 'rotor_hub', spins: true, detachableWithWheel: false } })
        wheelChildren.push(addNode({ name: `Wheel_${c}`, translation: t, children: [rollGroup, fixedGroup, rotorGroup], extras: { corner: c } }))
      } else {
        const rotorMesh = addNode({ name: `${c} | Rotor`, mesh: 3, extras: { role: 'rotor', spins: true } })
        const rollGroup = addNode({ name: `${c}_Roll`, children: [rim, tire, rotorMesh] })
        wheelChildren.push(addNode({ name: `Wheel_${c}`, translation: t, children: [rollGroup, fixedGroup], extras: { corner: c } }))
      }
    }
    rootNodes.push(addNode({ name: 'Wheels', children: wheelChildren }))
  }

  if (includeInterior) {
    const intChildren = [
      addNode({ name: 'Cabin.Fixed', mesh: 2 }),
      addNode({ name: 'Cabin.Door.L', mesh: 2, extras: { partId: SCULPTED_PART_ID.DOOR_FL } }),
      addNode({ name: 'Cabin.Door.R', mesh: 2, extras: { partId: SCULPTED_PART_ID.DOOR_FR } }),
      addNode({ name: 'Cabin.Steering', translation: [0.27, 0.88, -0.4], extras: { axis: [0.93, 0.36, 0] }, mesh: 2 }),
      addNode({ name: 'Cabin.Tach', translation: [0.6, 0.88, -0.48], extras: { axis: [1, 0, 0] }, mesh: 2 }),
      addNode({ name: 'Cabin.Speed', translation: [0.6, 0.88, -0.28], extras: { axis: [1, 0, 0] }, mesh: 2 }),
      addNode({ name: 'Cabin.Pedal.Accelerator', translation: [0.8, 0.55, -0.25], extras: { axis: [0, 0, 1] }, mesh: 2 }),
      addNode({ name: 'Cabin.Pedal.Brake', translation: [0.76, 0.58, -0.4], extras: { axis: [0, 0, 1] }, mesh: 2 }),
    ]
    rootNodes.push(addNode({ name: 'Interior', children: intChildren }))
  }

  const binBytes = new Uint8Array(byteOffset)
  let off = 0
  for (const c of chunks) { binBytes.set(c, off); off += c.length }

  return packGlb({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ name: 'LayoutTestVehicle', nodes: rootNodes }],
    buffers: [{ byteLength: binBytes.byteLength }],
    bufferViews,
    accessors,
    meshes,
    materials,
    nodes,
  }, binBytes)
}

function assertPartRangesValid(decoded, label) {
  const u8 = new Uint8Array(decoded.geo)
  const indices = decoded.indices
  let totalRangeIndices = 0
  for (const batch of decoded.batches) {
    assert.ok(batch.partRanges.length > 0, `${label}: batch at ${batch.first} must have non-empty partRanges`)
    let cursor = batch.first
    const seenPairs = new Set()
    for (const r of batch.partRanges) {
      assert.equal(r.first, cursor, `${label}: partRange gap/overlap at ${cursor} vs ${r.first}`)
      assert.ok(r.count > 0 && r.count % 3 === 0, `${label}: partRange count must be a positive multiple of 3`)
      const pairKey = `${r.partId}:${r.paneId}`
      assert.equal(seenPairs.has(pairKey), false, `${label}: fragmented duplicate (${pairKey}) inside one batch`)
      seenPairs.add(pairKey)
      // Spot-check first, middle, and last vertex ids.w (byte 43) against range.partId.
      const samples = [r.first, r.first + ((r.count >> 1) - ((r.count >> 1) % 3)), r.first + r.count - 1]
      for (const idxPos of samples) {
        const vertIdx = indices[idxPos]
        const vertPartId = u8[vertIdx * SCULPTED_VERTEX_STRIDE + 43]
        assert.equal(vertPartId, r.partId, `${label}: vertex ${vertIdx} ids.w=${vertPartId} != range.partId=${r.partId}`)
      }
      cursor += r.count
      totalRangeIndices += r.count
    }
    assert.equal(cursor, batch.first + batch.count, `${label}: partRanges must span exact batch end`)
  }
  assert.equal(totalRangeIndices, decoded.indices.length, `${label}: partRanges must cover 100% of indices`)
}

// ── 1. Frozen 28-bone SculptedPose ABI parity between TypeScript & WGSL ──────
{
  assert.equal(SCULPTED_BONE_COUNT, 28)
  assert.equal(SCULPTED_CORE_BONE_COUNT, 16)
  assert.equal(SCULPTED_LOD_COUNT, 5)
  assert.equal(SCULPTED_MAX_INSTANCES, 256)
  assert.equal(SCULPTED_POSE_WORDS, SCULPTED_POSE_LAYOUT.TOTAL_WORDS)
  assert.equal(SCULPTED_POSE_LAYOUT.BONE_FLOATS, 28 * 16)
  assert.equal(SCULPTED_POSE_LAYOUT.TOTAL_WORDS, 944)
  assert.equal((SCULPTED_POSE_LAYOUT.TOTAL_WORDS * 4) % 16, 0, 'SculptedPose stride must be 16-byte aligned')

  for (const [label, wgsl] of [['COLOR', SCULPTED_CAR_COLOR_WGSL], ['SHADOW', SCULPTED_CAR_SHADOW_WGSL]]) {
    const pose = parseWgslStructLayout(wgsl, 'SculptedPose')
    const f = pose.fields
    assert.equal(f.get('bone')?.floatOffset, 0, `${label}: bone offset`)
    assert.equal(f.get('bone')?.floatSize, SCULPTED_POSE_LAYOUT.BONE_FLOATS, `${label}: bone float size`)
    assert.equal(f.get('last')?.floatOffset, SCULPTED_POSE_LAYOUT.PREV_OFFSET, `${label}: last offset`)
    assert.equal(f.get('last')?.floatSize, SCULPTED_POSE_LAYOUT.BONE_FLOATS, `${label}: last float size`)
    assert.equal(f.get('bulbs')?.floatOffset, SCULPTED_POSE_LAYOUT.BULBS_OFFSET, `${label}: bulbs offset`)
    assert.equal(f.get('surface')?.floatOffset, SCULPTED_POSE_LAYOUT.SURFACE_OFFSET, `${label}: surface offset`)
    assert.equal(f.get('rotor')?.floatOffset, SCULPTED_POSE_LAYOUT.ROTOR_OFFSET, `${label}: rotor offset`)
    assert.equal(f.get('dash')?.floatOffset, SCULPTED_POSE_LAYOUT.DASH_OFFSET, `${label}: dash offset`)
    assert.equal(f.get('paintColor')?.floatOffset, SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET, `${label}: paintColor offset`)
    assert.equal(f.get('paintFinish')?.floatOffset, SCULPTED_POSE_LAYOUT.PAINT_FINISH_OFFSET, `${label}: paintFinish offset`)
    assert.equal(f.get('glassCrack')?.floatOffset, SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET, `${label}: glassCrack offset`)
    assert.equal(f.get('lampDamage')?.floatOffset, SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET, `${label}: lampDamage offset`)
    assert.equal(f.get('tireDamage')?.floatOffset, SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET, `${label}: tireDamage offset`)
    assert.equal(f.get('lodDither')?.floatOffset, SCULPTED_POSE_LAYOUT.LOD_DITHER_OFFSET, `${label}: lodDither offset`)
    assert.equal(f.get('plate')?.floatOffset, SCULPTED_POSE_LAYOUT.PLATE_OFFSET, `${label}: plate offset`)
    assert.equal(f.get('strobe')?.floatOffset, SCULPTED_POSE_LAYOUT.STROBE_OFFSET, `${label}: strobe offset`)
    assert.equal(pose.totalFloats, SCULPTED_POSE_LAYOUT.TOTAL_WORDS, `${label}: total float count`)
    assert.equal(pose.totalBytes, SCULPTED_POSE_LAYOUT.TOTAL_WORDS * 4, `${label}: total byte size`)
  }

  // Zero hardcoded legacy 16-bone pose offsets left in rig or runtime.
  const rigSrc = readFileSync(new URL('../page/sculpted-car-rig.ts', import.meta.url), 'utf8')
  const runtimeSrc = readSource(new URL('../page/sculpted-car-runtime.ts', import.meta.url), 'utf8')
  for (const legacy of ['offset + 512', 'offset + 515', 'offset + 516', 'offset + 520', 'offset + 524', 'o + 256', 'o + 512']) {
    assert.equal(rigSrc.includes(legacy), false, `sculpted-car-rig.ts must not hardcode "${legacy}"`)
    assert.equal(runtimeSrc.includes(legacy), false, `sculpted-car-runtime.ts must not hardcode "${legacy}"`)
  }

  // Verify scalar writers hit exact layout offsets cleanly without clobbering neighbors.
  const poseBuf = new Float32Array(SCULPTED_POSE_WORDS)
  writeSculptedPaintOverride(poseBuf, 0, { color: [0.1, 0.5, 0.9], weight: 0.8, finish: { roughness: 0.22, metallic: 0.7, clearcoat: 1.0, flake: 0.6, pearl: true } })
  writeSculptedDamageScalars(poseBuf, 0, { glassCrack: [0.2, 0.4, 0.6, 0.8], lampDamage: [1, 0, 0.5, 0.25], tireDamage: [0.1, 0.2, 0.9, 1.0] })
  writeSculptedLodDither(poseBuf, 0, 0.35, -1, 17, 2)
  writeSculptedStrobe(poseBuf, 0, [0.9, 0.08], false)
  assert.ok(Math.abs(poseBuf[SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET + 2] - 0.9) < 1e-5)
  assert.ok(Math.abs(poseBuf[SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET + 3] - 0.8) < 1e-5)
  assert.ok(Math.abs(poseBuf[SCULPTED_POSE_LAYOUT.PAINT_FINISH_OFFSET + 3] - 3.6) < 1e-5)
  assert.ok(Math.abs(poseBuf[SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET + 3] - 0.8) < 1e-5)
  assert.ok(Math.abs(poseBuf[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 0] - 1.0) < 1e-5)
  assert.ok(Math.abs(poseBuf[SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET + 3] - 1.0) < 1e-5)
  assert.ok(Math.abs(poseBuf[SCULPTED_POSE_LAYOUT.LOD_DITHER_OFFSET + 0] - 0.35) < 1e-5)
  assert.equal(poseBuf[SCULPTED_POSE_LAYOUT.LOD_DITHER_OFFSET + 1], -1)
  assert.equal(poseBuf[SCULPTED_POSE_LAYOUT.LOD_DITHER_OFFSET + 2], 17)
  assert.equal(poseBuf[SCULPTED_POSE_LAYOUT.LOD_DITHER_OFFSET + 3], 2)
  assert.ok(Math.abs(poseBuf[SCULPTED_POSE_LAYOUT.STROBE_OFFSET + 0] - 0.9) < 1e-5)
  assert.ok(Math.abs(poseBuf[SCULPTED_POSE_LAYOUT.STROBE_OFFSET + 1] - 0.08) < 1e-5)
  writeSculptedStrobe(poseBuf, 0, [1, 1], true)
  assert.equal(poseBuf[SCULPTED_POSE_LAYOUT.STROBE_OFFSET + 0], 0)
  assert.equal(poseBuf[SCULPTED_POSE_LAYOUT.STROBE_OFFSET + 1], 0)
  ok('SCULPTED_POSE_LAYOUT 28-bone ABI matches WGSL SculptedPose across COLOR & SHADOW')
}

// ── 2. 32-float SculptedMaterial layout & HERO_PART_ID parity ───────────────
{
  assert.equal(SCULPTED_MATERIAL_FLOATS, 32)
  assert.equal(SCULPTED_MATERIAL_LAYOUT.TOTAL_FLOATS, 32)
  const matLayout = parseWgslStructLayout(SCULPTED_CAR_COLOR_WGSL, 'SculptedMaterial')
  assert.equal(matLayout.totalFloats, 32)
  assert.equal(matLayout.totalBytes, 128)
  const expectedMatFields = [
    ['albedo', SCULPTED_MATERIAL_LAYOUT.ALBEDO_OFFSET],
    ['mr', SCULPTED_MATERIAL_LAYOUT.MR_OFFSET],
    ['emission', SCULPTED_MATERIAL_LAYOUT.EMISSION_OFFSET],
    ['optics', SCULPTED_MATERIAL_LAYOUT.OPTICS_OFFSET],
    ['pile', SCULPTED_MATERIAL_LAYOUT.PILE_OFFSET],
    ['flags', SCULPTED_MATERIAL_LAYOUT.FLAGS_OFFSET],
    ['extra0', SCULPTED_MATERIAL_LAYOUT.EXTRA0_OFFSET],
    ['extra1', SCULPTED_MATERIAL_LAYOUT.EXTRA1_OFFSET],
  ]
  for (const [name, offset] of expectedMatFields) {
    assert.equal(matLayout.fields.get(name)?.floatOffset, offset, `SculptedMaterial.${name} offset mismatch`)
  }
  // Verify SCULPTED_PART_ID 0..23 stays aligned 1:1 with canonical HERO_PART_ID.
  for (const [key, val] of Object.entries(HERO_PART_ID)) {
    assert.equal(SCULPTED_PART_ID[key], val, `SCULPTED_PART_ID.${key} drifted from HERO_PART_ID.${key}`)
  }
  assert.equal(sculptedPaneZone(SCULPTED_PANE_ID.WINDSHIELD), 0)
  assert.equal(sculptedPaneZone(SCULPTED_PANE_ID.BACKLIGHT), 1)
  assert.equal(sculptedPaneZone(SCULPTED_PANE_ID.DOOR_FL), 2)
  assert.equal(sculptedPaneZone(SCULPTED_PANE_ID.QUARTER_L), 2)
  assert.equal(sculptedPaneZone(SCULPTED_PANE_ID.DOOR_FR), 3)
  assert.equal(sculptedPaneZone(SCULPTED_PANE_ID.QUARTER_R), 3)
  assert.equal(sculptedPaneZone(SCULPTED_PANE_ID.NONE), -1)
  ok('32-float SculptedMaterial WGSL parity & canonical HERO_PART_ID / pane-zone alignment')
}

// ── 3. Modular WGSL composer, partId/car separation, zero-discard Early-Z & shared deform contract ──
{
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('@location(5) @interpolate(flat) ids: vec4u'), 'SculptedV keeps ids at location(5)')
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('@location(9) @interpolate(flat) car: u32'), 'SculptedV separates car at location(9)')
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('@location(10) strain: f32'), 'SculptedV carries vertex deform strain to fragment')
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('vec4u(boneIdx, ids.y, ids.z, ids.w)'), 'vs_sculpted preserves ids.w (partId)')
  assert.equal(SCULPTED_CAR_COLOR_WGSL.includes('sculptedPose[in.ids.w]'), false, 'fragment shader must index sculptedPose[in.car], never in.ids.w')
  assert.ok(SCULPTED_CAR_SHADOW_WGSL.includes('var<storage, read> sculptedPose: array<SculptedPose>'), 'SHADOW shares exact sculptedPose name with COLOR')
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('bodyPose: mat4x4f'), 'vehicleDamageVertex receives unspun bodyPose for tire squash')
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes('bonePose: mat4x4f'), 'vehicleDamageVertex receives spinning bonePose for tire squash')

  // Verify settled Early-Z entry points contain ZERO `discard` keywords in their function bodies.
  const fnBody = (wgsl, fnName) => {
    const idx = wgsl.indexOf(`fn ${fnName}(`)
    assert.ok(idx >= 0, `missing WGSL entry point ${fnName}`)
    const open = wgsl.indexOf('{', idx)
    let depth = 0
    for (let i = open; i < wgsl.length; i++) {
      if (wgsl[i] === '{') depth++
      else if (wgsl[i] === '}' && --depth === 0) return wgsl.slice(open, i + 1)
    }
    throw new Error(`unclosed body for ${fnName}`)
  }
  for (const fn of ['fs_sculpted', 'fs_sculpted_vel', 'fs_sculpted_glass', 'fs_sculpted_glass_vel', 'fs_sculpted_aux']) {
    assert.equal(fnBody(SCULPTED_CAR_COLOR_WGSL, fn).includes('discard'), false, `settled entry point ${fn} must contain zero discard`)
  }
  for (const fn of ['fs_sculpted_dither', 'fs_sculpted_vel_dither', 'fs_sculpted_glass_dither', 'fs_sculpted_glass_vel_dither', 'fs_sculpted_aux_dither']) {
    assert.equal(fnBody(SCULPTED_CAR_COLOR_WGSL, fn).includes('discard'), true, `dither entry point ${fn} must contain discard`)
  }

  const requiredHooks = [
    'fn vehicleDamageVertex(',
    'fn vehicleDamagePaintWear(',
    'fn vehicleDamageGlassCrack(',
    'fn vehiclePbrPaintNormalSlope(',
    'fn vehiclePbrPaintSurface(',
    'fn vehiclePbrPaintRadiance(',
    'fn vehiclePbrInteriorSurface(',
    'fn vehiclePbrCabinShelter(',
    'fn vehiclePbrCabinOcclusion(',
    'fn vehiclePbrInteriorSheen(',
    'fn vehiclePbrIsWheelBone(',
    'fn vehiclePbrWheelCorner(',
    'fn vehiclePbrWheelSurface(',
    'fn vehiclePbrRotorEmissive(',
    'fn vehiclePbrWeatherNormalSlope(',
    'fn vehiclePbrLampEmissive(',
    'fn vehiclePbrGlassShade(',
  ]
  for (const hook of requiredHooks) {
    assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(hook), `composed COLOR WGSL missing hook "${hook}"`)
  }
  assert.ok(SCULPTED_CAR_SHADOW_WGSL.includes('fn vehicleDamageVertex('), 'composed SHADOW WGSL includes vertex deformation hook')

  // Verify modular composer actually injects each subsystem module cleanly.
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_PBR_PAINT_WGSL))
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_PBR_INTERIOR_WGSL))
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_PBR_GLASS_WGSL))
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_PBR_WHEELS_WGSL))
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_PBR_LIGHTS_WGSL))
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_DAMAGE_WGSL))
  assert.ok(SCULPTED_CAR_SHADOW_WGSL.includes(VEHICLE_DAMAGE_VERTEX_WGSL))

  const custom = composeSculptedCarShaders({ paint: VEHICLE_PBR_PAINT_WGSL + '\n// custom-paint-probe\n' })
  assert.ok(custom.color.includes('// custom-paint-probe'))
  assert.equal(custom.shadow.includes('// custom-paint-probe'), false)

  // Reserved bind-group slots stay unique and collision-free.
  const colorGroup0Bindings = [
    SCULPTED_BINDINGS.UNIFORM,
    SCULPTED_BINDINGS.ALBEDO_TEX,
    SCULPTED_BINDINGS.ALBEDO_SAMPLER,
    SCULPTED_BINDINGS.TUBE_LIGHTS,
    SCULPTED_BINDINGS.KNOBS,
    SCULPTED_BINDINGS.NORMAL_TEX,
    SCULPTED_BINDINGS.MATERIAL_TEX,
    SCULPTED_BINDINGS.CRASH_GRID_TEX,
    SCULPTED_BINDINGS.CRASH_SAMPLER,
    SCULPTED_BINDINGS.POSE_STORAGE,
    SCULPTED_BINDINGS.MATERIAL_STORAGE,
    SCULPTED_BINDINGS.EMISSIVE_TEX,
    SCULPTED_BINDINGS.COAT_ROUGH_TEX,
    SCULPTED_BINDINGS.SHEEN_TEX,
    SCULPTED_BINDINGS.PALETTE_SAMPLER,
    SCULPTED_BINDINGS.MODEL_PARAMS,
    SCULPTED_BINDINGS.SCENE_COLOR_TEX,
    SCULPTED_BINDINGS.SCENE_DEPTH_TEX,
    SCULPTED_BINDINGS.CRASH_META_STORAGE,
    SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX,
  ]
  assert.equal(new Set(colorGroup0Bindings).size, colorGroup0Bindings.length, 'group(0) bindings must have zero collisions')

  // Vehicle-agnostic hygiene across all modular WGSL & layout files.
  const genericFiles = [
    '../page/vehicle-pbr-compose.ts',
    '../page/vehicle-pbr-paint.ts',
    '../page/vehicle-pbr-interior.ts',
    '../page/vehicle-pbr-glass.ts',
    '../page/vehicle-pbr-wheels.ts',
    '../page/vehicle-pbr-lights.ts',
    '../page/vehicle-damage-wgsl.ts',
    '../page/vehicle-damage-bridge.ts',
    '../page/sculpted-car-decode.ts',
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
  ok('modular WGSL composer, partId/car separation, reserved bindings & zero per-car hygiene')
}

// ── 4. Part ranges, ids.w, split *_Rotor bones (16..19), fallback & panel bones (20..24) ──
{
  const splitGlb = buildTestGlb({ splitRotors: true })
  const decoded = await decodeSculptedGlb(splitGlb, { strictRig: true, tierKind: 'hero' })

  assert.equal(decoded.rig.length, SCULPTED_BONE_COUNT)
  assert.equal(decoded.mats.length, decoded.materials.length * 32)
  assert.equal(decoded.mats[SCULPTED_MATERIAL_LAYOUT.EXTRA0_OFFSET], 0.5)
  assert.ok(Math.abs(decoded.mats[SCULPTED_MATERIAL_LAYOUT.EXTRA1_OFFSET + 3] - 0.4) < 1e-6)
  assert.equal(decoded.info.hasSeparateRotors, true)
  assert.equal(decoded.info.hasInterior, true)
  assert.equal(decoded.info.hasGlass, true)
  assert.equal(decoded.info.hasCabinControls, true)
  assert.equal((decoded.info.rigPresentMask & 0xfffff) >>> 0, 0xfffff, 'core 0..15 + rotor 16..19 bones all present')

  assertPartRangesValid(decoded, 'synthetic-split')

  // Verify rotor bones 16..19 vs tire/rim *_Roll bones 4,6,8,10 vs fixed caliper bones 3,5,7,9.
  const corners = ['FL', 'FR', 'RL', 'RR']
  for (let i = 0; i < 4; i++) {
    const c = corners[i]
    const rotorPart = decoded.parts.find((p) => p.name === `${c} | Rotor`)
    const tirePart = decoded.parts.find((p) => p.name === `${c} | Tire`)
    const rimPart = decoded.parts.find((p) => p.name === `${c} | Forging`)
    const brakePart = decoded.parts.find((p) => p.name === `${c} | Brake`)
    assert.equal(rotorPart?.bone, SCULPTED_BONE.ROTOR_FL + i, `${c} rotor binds to bone ${16 + i}`)
    assert.equal(rotorPart?.role, 4)
    assert.equal(rotorPart?.partId, SCULPTED_PART_ID.HUB_FL + i, `${c} rotor gets non-detachable HUB_${c} partId`)
    assert.equal(tirePart?.bone, SCULPTED_BONE.WHEEL_FL_ROLL + i * 2)
    assert.equal(tirePart?.partId, SCULPTED_PART_ID.TIRE_FL + i)
    assert.equal(rimPart?.bone, SCULPTED_BONE.WHEEL_FL_ROLL + i * 2)
    assert.equal(rimPart?.partId, SCULPTED_PART_ID.WHEEL_FL + i)
    assert.equal(brakePart?.bone, SCULPTED_BONE.WHEEL_FL + i * 2)
    assert.equal(brakePart?.partId, SCULPTED_PART_ID.HUB_FL + i, `${c} brake caliper gets non-detachable HUB_${c} partId`)
  }

  // Verify glass batch preserves authored first-seen pane draw order (Door_FL, Door_FR, Windshield, Backlight, Quarter_L, Quarter_R).
  const glassBatchOrder = decoded.batches.find((b) => b.glass)
  assert.deepEqual(
    glassBatchOrder?.partRanges.map((r) => r.paneId),
    [
      SCULPTED_PANE_ID.DOOR_FL,
      SCULPTED_PANE_ID.DOOR_FR,
      SCULPTED_PANE_ID.WINDSHIELD,
      SCULPTED_PANE_ID.BACKLIGHT,
      SCULPTED_PANE_ID.QUARTER_L,
      SCULPTED_PANE_ID.QUARTER_R,
    ],
    'alpha-blended glass batch preserves authored first-seen draw order',
  )

  // Verify breakaway panel bones 20..24.
  assert.equal(decoded.parts.find((p) => p.name === 'Paint_FRONT_BUMPER')?.bone, SCULPTED_BONE.PANEL_FRONT_BUMPER)
  assert.equal(decoded.parts.find((p) => p.name === 'Paint_REAR_BUMPER')?.bone, SCULPTED_BONE.PANEL_REAR_BUMPER)
  assert.equal(decoded.parts.find((p) => p.name === 'Paint_HOOD')?.bone, SCULPTED_BONE.PANEL_HOOD)
  assert.equal(decoded.parts.find((p) => p.name === 'Trim_HOOD')?.bone, SCULPTED_BONE.PANEL_HOOD)
  assert.equal(decoded.parts.find((p) => p.name === 'Paint_TAILGATE')?.bone, SCULPTED_BONE.PANEL_TAILGATE)
  assert.equal(decoded.parts.find((p) => p.name === 'Grille_FRONT')?.bone, SCULPTED_BONE.PANEL_GRILLE_FRONT)
  assert.equal(decoded.parts.find((p) => p.name === 'Grille_FRONT')?.partId, SCULPTED_PART_ID.FRONT_BUMPER)

  // Verify all 6 glass panes exist in glass batch partRanges.
  const glassBatch = decoded.batches.find((b) => b.glass)
  assert.ok(glassBatch)
  const paneIds = new Set(glassBatch.partRanges.map((r) => r.paneId))
  for (const pid of [
    SCULPTED_PANE_ID.WINDSHIELD,
    SCULPTED_PANE_ID.BACKLIGHT,
    SCULPTED_PANE_ID.DOOR_FL,
    SCULPTED_PANE_ID.DOOR_FR,
    SCULPTED_PANE_ID.QUARTER_L,
    SCULPTED_PANE_ID.QUARTER_R,
  ]) {
    assert.equal(paneIds.has(pid), true, `missing paneId ${pid} in glass batch partRanges`)
  }

  // Verify split-rotor wheel detachment blanks ONLY *_Roll (bone 10), keeping caliper (9) and hub rotor (19) alive,
  // rotors steer around the knuckle fixedBone.pivot even when offset along the axle, and car.paint / glassCrack feed through!
  const pose = new Float32Array(SCULPTED_POSE_WORDS)
  const car = {
    key: 7,
    pos: [50, 10, 20],
    rot: [0, 0, 0, 1],
    off: [24, 0, 10.5],
    size: [48, 14, 21],
    hide: [{ deform: { glassCrack: [0.3, 0.1, 0.5, 0.2] } }],
    paint: { color: [0.2, 0.6, 0.9], weight: 0.75, finish: { roughness: 0.2, metallic: 0.8, clearcoat: 1.0, flake: 0.5 } },
    lamps: [0, 0, 0, 1],
  }
  const wheels = new Map([[7, {
    steer: 0.4,
    surface: { speedKmh: 0, heat: 0, grime: 0 },
    wheels: [
      { steer: 0.6, roll: 0.5, susp: 0, heat: 0.2, detached: false },
      { steer: 0.6, roll: 0.5, susp: 0, heat: 0.2, detached: false },
      { steer: 0, roll: 0.5, susp: 0, heat: 0.2, detached: false },
      { steer: 0, roll: 0.5, susp: 0, heat: 0.9, detached: true },
    ],
  }]])
  // Offset FL_Rotor pivot 5 cm along Z to prove fillSculptedRig steers it around knuckle fixedBone.pivot.
  const offsetRig = decoded.rig.map((b) =>
    b.index === SCULPTED_BONE.ROTOR_FL ? { ...b, pivot: [b.pivot[0], b.pivot[1], b.pivot[2] + 0.05] } : b,
  )
  fillSculptedRig(pose, 0, car, [0, 0, 0], offsetRig, VALOR_DUELIST_MANIFEST, wheels, 0)
  const isZeroMat = (boneIdx) => pose.subarray(boneIdx * 16, (boneIdx + 1) * 16).every((v) => v === 0)
  assert.equal(isZeroMat(SCULPTED_BONE.WHEEL_RR_ROLL), true, 'detached RR *_Roll tire+rim bone zeroes out')
  assert.equal(isZeroMat(SCULPTED_BONE.WHEEL_RR), false, 'detached RR fixed caliper bone stays on hub')
  assert.equal(isZeroMat(SCULPTED_BONE.ROTOR_RR), false, 'detached RR hub-mounted rotor bone stays on hub')
  for (let k = 0; k < 16; k++) {
    assert.ok(
      Math.abs(pose[SCULPTED_BONE.ROTOR_FL * 16 + k] - pose[SCULPTED_BONE.WHEEL_FL_ROLL * 16 + k]) < 1e-6,
      'FL rotor steers around knuckle fixedBone.pivot identically to FL_Roll',
    )
  }
  assert.ok(Math.abs(pose[SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET + 2] - 0.9) < 1e-5, 'car.paint flows into paintColor')
  assert.ok(Math.abs(pose[SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET + 3] - 0.75) < 1e-5, 'car.paint weight flows through')
  assert.ok(Math.abs(pose[SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET + 2] - 0.5) < 1e-5, 'car.hide[].deform.glassCrack flows through')
  // Panel bones 20..27 match body root bone 0 at rest.
  for (let b = SCULPTED_BONE.PANEL_FRONT_BUMPER; b < SCULPTED_BONE_COUNT; b++) {
    for (let k = 0; k < 16; k++) {
      assert.equal(pose[b * 16 + k], pose[k], `panel/reserved bone ${b} must equal body root at rest`)
    }
  }

  // Fallback asset WITHOUT separate *_Rotor nodes: rotors stay on *_Roll bones (4,6,8,10), strictRig still passes.
  const fallbackGlb = buildTestGlb({ splitRotors: false })
  const fbDecoded = await decodeSculptedGlb(fallbackGlb, { strictRig: true, tierKind: 'hero' })
  assert.equal(fbDecoded.info.hasSeparateRotors, false)
  assert.equal(fbDecoded.rig[SCULPTED_BONE.ROTOR_FL].present, false)
  assert.equal(fbDecoded.parts.find((p) => p.name === 'FL | Rotor')?.bone, SCULPTED_BONE.WHEEL_FL_ROLL)
  assert.equal(fbDecoded.parts.find((p) => p.name === 'RR | Rotor')?.bone, SCULPTED_BONE.WHEEL_RR_ROLL)
  assertPartRangesValid(fbDecoded, 'synthetic-fallback')

  // Range skipping helper skips detached HOOD (partId=3) and shattered Windshield (zone=0) with coalescing.
  const extBatch = decoded.batches.find((b) => !b.glass && !b.cabin)
  const intactSpans = sculptedVisiblePartRanges(extBatch.partRanges, 0xffffffff, 0, false)
  assert.equal(intactSpans.length, 1, 'intact batch coalesces to a single contiguous draw span')
  assert.equal(intactSpans[0].count, extBatch.count)
  const noHoodMask = (0xffffffff & ~(1 << SCULPTED_PART_ID.HOOD)) >>> 0
  const noHoodSpans = sculptedVisiblePartRanges(extBatch.partRanges, noHoodMask, 0, false)
  const noHoodIdx = noHoodSpans.reduce((s, r) => s + r.count, 0)
  const hoodIdx = extBatch.partRanges.filter((r) => r.partId === SCULPTED_PART_ID.HOOD).reduce((s, r) => s + r.count, 0)
  assert.ok(hoodIdx > 0 && noHoodIdx === extBatch.count - hoodIdx, 'detached hood skipped cleanly from exterior spans')

  const noWindshieldSpans = sculptedVisiblePartRanges(glassBatch.partRanges, 0xffffffff, 1 << 0, true)
  const windshieldIdx = glassBatch.partRanges.filter((r) => r.paneId === SCULPTED_PANE_ID.WINDSHIELD).reduce((s, r) => s + r.count, 0)
  assert.equal(
    noWindshieldSpans.reduce((s, r) => s + r.count, 0),
    glassBatch.count - windshieldIdx,
    'shattered windshield pane skipped cleanly from glass spans',
  )
  // Wreck glass rule: clearing GLASS_FIXED hides ALL glass panes (including Door_FL/Door_FR panes) while keeping solid doors!
  const noGlassMask = (0xffffffff & ~(1 << SCULPTED_PART_ID.GLASS_FIXED)) >>> 0
  assert.deepEqual(
    sculptedVisiblePartRanges(glassBatch.partRanges, noGlassMask, 0, true),
    [],
    'clearing GLASS_FIXED hides fixed AND door glass panes on wrecked cars',
  )
  assert.equal(
    sculptedVisiblePartRanges(extBatch.partRanges, noGlassMask, 0, false).reduce((s, r) => s + r.count, 0),
    extBatch.count,
    'clearing GLASS_FIXED keeps solid door & exterior panels intact',
  )
  ok('partRanges, ids.w preservation, split *_Rotor bones, fallback & zero-discard range skipping')
}

// ── 5. Coarse L2..L4 optional-interior/glass/controls decoding & manifest coarse tiers ──
{
  const coarseGlb = buildTestGlb({
    splitRotors: false,
    includeInterior: false,
    includeGlass: false,
    includeDoors: false,
    includeWheels: false,
    includePanels: true,
  })
  // L0/L1 strict validation still rejects missing doors/wheels/cabin controls.
  await assert.rejects(() => decodeSculptedGlb(coarseGlb, { tierKind: 'hero', strictRig: true }), /missing required rig bones/)
  await assert.rejects(() => decodeSculptedGlb(coarseGlb, { tierKind: 'traffic', strictRig: true }), /missing required rig bones/)

  // L2..L4 coarse tier decodes cleanly even when manifest.rig.strictRig is true!
  const coarseDecoded = await decodeSculptedGlb(coarseGlb, {
    tierKind: 'coarse',
    rig: VALOR_DUELIST_MANIFEST.rig,
    materials: VALOR_DUELIST_MANIFEST.materials,
  })
  assert.equal(coarseDecoded.info.tierKind, 'coarse')
  assert.equal(coarseDecoded.info.hasInterior, false)
  assert.equal(coarseDecoded.info.hasGlass, false)
  assert.equal(coarseDecoded.info.hasCabinControls, false)
  assert.deepEqual(coarseDecoded.info.missingBones, [])
  assert.equal(coarseDecoded.rig.length, SCULPTED_BONE_COUNT)
  assertPartRangesValid(coarseDecoded, 'coarse-l3-l4')

  const coarsePose = new Float32Array(SCULPTED_POSE_WORDS)
  fillSculptedRig(
    coarsePose,
    0,
    { key: 5, pos: [10, 0, 10], rot: [0, 0, 0, 1], off: [24, 0, 10.5], size: [48, 14, 21], hide: [], lamps: [0.5, 0, 1, 1] },
    [0, 0, 0],
    coarseDecoded.rig,
    VALOR_DUELIST_MANIFEST,
    undefined,
    0,
    null,
    { carKey: 5, rpm: 0.7, kmh: 120, gear: 3, throttle: 1 },
    'coarse',
  )
  assert.equal(coarsePose.every(Number.isFinite), true, 'coarse pose matrices stay finite')
  assert.equal(coarsePose[SCULPTED_POSE_LAYOUT.BULBS_OFFSET + 3], 0, 'coarse tier suppresses digital dash readout')
  assert.equal(coarsePose[SCULPTED_POSE_LAYOUT.DASH_OFFSET], 0, 'coarse tier suppresses dash gear indicator')

  // Coarse tier WITH door bones keeps doors open (never pops open doors shut at L1->L2 handover).
  const coarseWithDoors = await decodeSculptedGlb(
    buildTestGlb({ splitRotors: false, includeInterior: false, includeGlass: false, includeDoors: true, includeWheels: false }),
    { tierKind: 'coarse', rig: VALOR_DUELIST_MANIFEST.rig },
  )
  const coarseDoorPose = new Float32Array(SCULPTED_POSE_WORDS)
  fillSculptedRig(
    coarseDoorPose,
    0,
    { key: 6, pos: [10, 0, 10], rot: [0, 0, 0, 1], off: [24, 0, 10.5], size: [48, 14, 21], hide: [], doorFL: 0.7 },
    [0, 0, 0],
    coarseWithDoors.rig,
    VALOR_DUELIST_MANIFEST,
    undefined,
    0,
    null,
    undefined,
    'coarse',
  )
  assert.ok(
    Math.abs(coarseDoorPose[SCULPTED_BONE.DOOR_FL * 16] - coarseDoorPose[0]) > 0.1,
    'coarse tier with present door bones preserves open door swing angle',
  )

  // Manifest validation & resolution for optional 5-tier assets.coarse (L2..L4).
  const fiveTierManifest = {
    ...VALOR_DUELIST_MANIFEST,
    id: 'test_five_tier',
    assets: {
      near: { urls: ['sculpted/test_five_tier/l0.glb'] },
      traffic: { urls: ['sculpted/test_five_tier/l1.glb'] },
      coarse: [
        { urls: ['sculpted/test_five_tier/l2.glb'] },
        { urls: ['sculpted/test_five_tier/l3.glb'] },
        { urls: ['sculpted/test_five_tier/l4.glb'] },
      ],
    },
  }
  assert.deepEqual(validateSculptedCarManifest(fiveTierManifest), [])
  const resolved = resolveSculptedCarAssets(fiveTierManifest, new URLSearchParams(''), 'https://voxels.world/sf/')
  assert.equal(resolved.coarse.length, 3)
  assert.ok(validateSculptedCarManifest({
    ...fiveTierManifest,
    assets: { ...fiveTierManifest.assets, coarse: [...fiveTierManifest.assets.coarse, { urls: ['sculpted/x/l5.glb'] }] },
  }).some((e) => e.includes('assets.coarse')))
  ok('coarse L2-L4 optional-interior/glass/controls decode, strict L0/L1 retention & 5-tier manifest')
}

// ── 6. Runtime 256-instance capacity, Early-Z vs LOD_DITHER pipelines & part-range draw skipping ──
{
  const hadShaderStage = 'GPUShaderStage' in globalThis
  const hadBufUsage = 'GPUBufferUsage' in globalThis
  const hadTexUsage = 'GPUTextureUsage' in globalThis
  if (!hadShaderStage) globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  if (!hadBufUsage) globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
  if (!hadTexUsage) globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

  const buffersCreated = []
  const pipelineDescs = new Map()
  const drawCalls = []
  const boundPipes = []

  const device = {
    limits: { minStorageBufferOffsetAlignment: 256 },
    queue: { writeBuffer() {}, writeTexture() {}, onSubmittedWorkDone: () => Promise.resolve() },
    createBuffer(desc) {
      buffersCreated.push(desc)
      return {
        label: desc.label ?? '',
        size: desc.size,
        getMappedRange: (off = 0, len = desc.size - off) => new ArrayBuffer(len),
        unmap() {},
        destroy() {},
      }
    },
    createTexture(desc) {
      return { label: desc.label ?? '', createView: () => ({}), destroy() {} }
    },
    createSampler: () => ({}),
    createBindGroupLayout: (d) => ({ kind: 'bgl', label: d?.label ?? '' }),
    createPipelineLayout: (d) => ({ kind: 'pl', label: d?.label ?? '', bindGroupLayouts: d?.bindGroupLayouts ?? [] }),
    createBindGroup: () => ({}),
    createShaderModule: ({ label }) => ({ label, getCompilationInfo: async () => ({ messages: [] }) }),
    createRenderPipeline: (d) => { pipelineDescs.set(d.label, d); return { label: d.label, getBindGroupLayout: () => ({}) } },
    createRenderPipelineAsync: async (d) => { pipelineDescs.set(d.label, d); return { label: d.label, getBindGroupLayout: () => ({}) } },
  }
  const cascadeBgl = { kind: 'husk-cascade-bgl' }
  const fakeGpu = {
    worldLayout: {},
    shadowCascadeLayout: () => cascadeBgl,
    warmShadowPipelineFor: async () => ({ getBindGroupLayout: () => { throw new Error('must use shadowCascadeLayout, not getBindGroupLayout') } }),
    destroy() {},
  }
  const pass = {
    setPipeline(p) { boundPipes.push(p.label) },
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
      drawCalls.push({ indexCount, instanceCount, firstIndex, baseVertex, firstInstance })
    },
  }

  const splitGlb = buildTestGlb({ splitRotors: true })
  const origFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, status: 200, arrayBuffer: async () => splitGlb.slice(0) })
  try {
    const uniformBuf = device.createBuffer({ label: 'u', size: 256 })
    const runtime = createSculptedCarRuntime(device, fakeGpu, uniformBuf, ['valor_duelist'])
    assert.ok(runtime)

    // Pose & shadow buffers pre-sized to 256 instances * 940 floats * 4 bytes = 962,560 bytes.
    const expectedPoseBytes = SCULPTED_MAX_INSTANCES * SCULPTED_POSE_WORDS * 4
    const poseBuf = buffersCreated.find((b) => b.label === 'sculpted-poses-valor_duelist')
    const shadowPoseBuf = buffersCreated.find((b) => b.label === 'sculpted-shadow-poses-valor_duelist')
    assert.equal(poseBuf?.size, expectedPoseBytes, 'dynamic pose buffer sized for 256 instances')
    assert.equal(shadowPoseBuf?.size, expectedPoseBytes, 'shadow pose buffer sized for 256 instances')

    // Default warm() prewarms all 12 zero-discard Early-Z color pipelines (6 intact + 6 damaged) + 2 shadow pipelines (intact + damaged).
    await runtime.warm('rgba16float', true, false)
    assert.equal(pipelineDescs.size, 14, 'default warm builds 6 intact + 6 damaged Early-Z + 2 shadow pipelines')
    for (const [k, entry] of [
      ['solid0', 'fs_sculpted'],
      ['solid1', 'fs_sculpted_vel'],
      ['glass0', 'fs_sculpted_glass'],
      ['glass1', 'fs_sculpted_glass_vel'],
      ['glass1React', 'fs_sculpted_glass_vel_react'],
      ['aux', 'fs_sculpted_aux'],
      ['solidDamaged0', 'fs_sculpted'],
      ['solidDamaged1', 'fs_sculpted_vel'],
      ['glassDamaged0', 'fs_sculpted_glass'],
      ['glassDamaged1', 'fs_sculpted_glass_vel'],
      ['glassDamaged1React', 'fs_sculpted_glass_vel_react'],
      ['auxDamaged', 'fs_sculpted_aux'],
    ]) {
      const desc = pipelineDescs.get(`sculpted-car-${k}`)
      assert.ok(desc, `missing settled Early-Z pipeline sculpted-car-${k}`)
      assert.equal(desc.fragment.entryPoint, entry, `settled pipeline ${k} uses zero-discard ${entry}`)
    }
    const glassVelTargets = pipelineDescs.get('sculpted-car-glass1').fragment.targets
    assert.equal(glassVelTargets.length, 2, 'glass1 binds color + velocity')
    assert.equal(glassVelTargets[1].blend?.color?.srcFactor, 'src-alpha', 'glass1 velocity gates writes via src-alpha')
    assert.equal(glassVelTargets[1].blend?.color?.dstFactor, 'one-minus-src-alpha', 'glass1 velocity preserves dst when velWeight=0')
    const glassReactTargets = pipelineDescs.get('sculpted-car-glass1React').fragment.targets
    assert.equal(glassReactTargets.length, 3, 'glass1React binds color + velocity + reactive')
    assert.equal(glassReactTargets[2].format, 'r8unorm', 'glass1React reactive target uses r8unorm')
    assert.equal(glassReactTargets[2].blend?.color?.operation, 'max', 'glass1React reactive target max-blends')
    assert.ok(runtime.glassReactiveReady(), 'runtime reports glassReactiveReady() once glass1React is warmed')
    assert.ok(pipelineDescs.has('sculpted-car-shadow'), 'missing intact shadow pipeline')
    assert.ok(pipelineDescs.has('sculpted-car-shadowDamaged'), 'missing damaged shadow pipeline')
    assert.equal(pipelineDescs.get('sculpted-car-shadow').layout.bindGroupLayouts[0], cascadeBgl, 'sculpted shadow pipeline reuses explicit husk cascade bind group layout for warm sweep (#2855)')

    // Behind San Francisco's loader the damaged and cross-fading sets are upgrades: `warm` returns with the intact cars, and
    // those stand in for the rest until it comes.
    {
      const arrived = new Set(), held = []
      const lateDevice = Object.create(device)
      lateDevice.createRenderPipelineAsync = (desc) => (/Damaged|Dither/.test(desc.label) && !/shadow/.test(desc.label)
        ? new Promise((resolve) => { held.push(() => resolve({ label: `${desc.label} ${desc.fragment.targets[0].format}`, getBindGroupLayout: () => ({}) })) })
        : device.createRenderPipelineAsync(desc).then((p) => { arrived.add(desc.label); return p }))
      initPipelineRegistry(lateDevice, { mode: 'play', maxConcurrentCompiles: 40, upgrades: true })
      const late = createSculptedCarRuntime(lateDevice, fakeGpu, uniformBuf, ['valor_duelist'])
      await late.warm('rgba16float', true, true)
      assert.equal(arrived.size, 8, 'the loader waits for 6 intact and 2 shadow pipelines')
      assert.equal(held.length, 18, 'the other 18 are on their way')
      await late.warm('rgba16float', true, true)
      assert.equal(held.length, 18, 'and are not asked for twice')
      await late.loadModel('valor_duelist')
      const dummy = device.createBuffer({ label: 'dummy', size: 64 })
      const input = { tubeLights: dummy, knobs: dummy, writeVelocity: false, cameraCut: false, rain: 0 }
      const hurt = { key: 1, pos: [0, 0, 0], rot: [0, 0, 0, 1], off: [24, 0, 10.5], size: [48, 14, 21], hide: [], lamps: [0, 0, 0, 1], partMask: (0xffffffff & ~(1 << SCULPTED_PART_ID.HOOD)) >>> 0 }
      const planned = { car: hurt, level: 0, d2: 10, px: 500, visible: true }
      late.resetFrame()
      late.beginPrepare(input, {})
      late.prepareModel('valor_duelist', [planned], input, [0, 0, 0], undefined, [{ planned: { ...planned, car: { ...hurt, key: 2, partMask: 0xffffffff } }, tier: 0, mode: 1, cut: 0.6 }])
      boundPipes.length = drawCalls.length = 0
      late.draw(pass, 'solid')
      assert.ok(drawCalls.length >= 2 && boundPipes.every((label) => label === 'sculpted-car-solid0'), `cars that need the late ones are drawn intact meanwhile (${boundPipes})`)
      // The colour format changes while they compile: the ones for the old format must never be drawn into the new.
      await late.warm('rg11b10ufloat', true, true)
      assert.equal(held.length, 36)
      const drawnAs = () => { boundPipes.length = 0; late.draw(pass, 'solid'); return [...boundPipes] }
      for (const open of held.splice(0, 18)) open()
      await new Promise((r) => setTimeout(r, 5))
      assert.ok(drawnAs().every((label) => label === 'sculpted-car-solid0'), 'late cars of the old format are dropped')
      for (const open of held.splice(0)) open()
      await new Promise((r) => setTimeout(r, 5))
      const now = drawnAs()
      assert.ok(now.includes('sculpted-car-solidDither0 rg11b10ufloat') && !now.some((label) => label.includes('rgba16float')), `and the new ones take over (${now})`)
      late.unload()
    }

    // Opt-in warmDither = true adds the 12 dedicated *_dither cross-fade pipelines (6 intact + 6 damaged) cleanly.
    await runtime.warm('rgba16float', true, true)
    assert.equal(pipelineDescs.size, 26, 'warmDither adds 6 intact + 6 damaged cross-fade pipelines')
    for (const [k, entry] of [
      ['solidDither0', 'fs_sculpted_dither'],
      ['solidDither1', 'fs_sculpted_vel_dither'],
      ['glassDither0', 'fs_sculpted_glass_dither'],
      ['glassDither1', 'fs_sculpted_glass_vel_dither'],
      ['glassDither1React', 'fs_sculpted_glass_vel_react_dither'],
      ['auxDither', 'fs_sculpted_aux_dither'],
      ['solidDamagedDither0', 'fs_sculpted_dither'],
      ['solidDamagedDither1', 'fs_sculpted_vel_dither'],
      ['glassDamagedDither0', 'fs_sculpted_glass_dither'],
      ['glassDamagedDither1', 'fs_sculpted_glass_vel_dither'],
      ['glassDamagedDither1React', 'fs_sculpted_glass_vel_react_dither'],
      ['auxDamagedDither', 'fs_sculpted_aux_dither'],
    ]) {
      const desc = pipelineDescs.get(`sculpted-car-${k}`)
      assert.ok(desc, `missing dither cross-fade pipeline sculpted-car-${k}`)
      assert.equal(desc.fragment.entryPoint, entry, `dither pipeline ${k} uses ${entry}`)
    }

    const loadedAsset = await runtime.loadModel('valor_duelist')
    assert.equal(loadedAsset.allTiers.length, 2, 'allTiers reports near + traffic loaded tiers')
    const dummyBuf = device.createBuffer({ label: 'dummy', size: 64 })
    const streetInput = { tubeLights: dummyBuf, knobs: dummyBuf, writeVelocity: false, cameraCut: false, rain: 0 }

    const baseCar = {
      key: 10,
      pos: [0, 0, 0],
      rot: [0, 0, 0, 1],
      off: [24, 0, 10.5],
      size: [48, 14, 21],
      hide: [],
      lamps: [0, 0, 0, 1],
    }
    const damagedCar = {
      ...baseCar,
      key: 11,
      partMask: (0xffffffff & ~(1 << SCULPTED_PART_ID.HOOD)) >>> 0,
      shatteredGlass: 1 << 0, // shattered windshield
    }

    // Frame 1: intact car
    runtime.resetFrame()
    runtime.beginPrepare(streetInput, {})
    const intactStats = runtime.prepareModel('valor_duelist', [{ car: baseCar, level: 0, d2: 10, px: 500, visible: true }], streetInput, [0, 0, 0])
    drawCalls.length = 0
    boundPipes.length = 0
    runtime.draw(pass, 'solid')
    runtime.draw(pass, 'glass')
    const intactIndicesDrawn = drawCalls.reduce((s, d) => s + d.indexCount * d.instanceCount, 0)
    assert.equal(boundPipes.every((p) => !p.includes('Dither')), true, 'settled cars stay strictly on Early-Z non-dither pipelines')

    // Frame 2: one settled car + one fading car drawn simultaneously in two tiers (L0 outgoing -1, L1 incoming +1).
    runtime.resetFrame()
    runtime.beginPrepare(streetInput, {})
    const fadePlanned = { car: { ...baseCar, key: 12 }, level: 0, d2: 20, px: 400, visible: true }
    runtime.prepareModel(
      'valor_duelist',
      [{ car: baseCar, level: 0, d2: 10, px: 500, visible: true }],
      streetInput,
      [0, 0, 0],
      undefined,
      [
        { planned: fadePlanned, tier: 0, mode: -1, cut: 0.6 },
        { planned: fadePlanned, tier: 1, mode: 1, cut: 0.6 },
      ],
    )
    drawCalls.length = 0
    boundPipes.length = 0
    runtime.draw(pass, 'solid')
    runtime.draw(pass, 'glass')
    assert.ok(boundPipes.includes('sculpted-car-solid0'), 'settled car draws on Early-Z solid0')
    assert.ok(boundPipes.includes('sculpted-car-solidDither0'), 'cross-fading car draws on solidDither0')
    assert.ok(boundPipes.includes('sculpted-car-glass0'), 'settled glass draws on glass0')
    assert.ok(boundPipes.includes('sculpted-car-glassDither0'), 'cross-fading glass draws on glassDither0')

    // Cars of people in passive mode (#2447): blended, each by itself and after all that is solid, so a caller can order them.
    {
      const ghosts = [[21, 400], [22, 10_000]].map(([key, d2]) => ({ car: { ...baseCar, key, ghost: 1 }, level: 0, d2, px: 400, visible: true }))
      const lit = { ...streetInput, format: 'rgba16float' }, frame = () => { runtime.resetFrame(); runtime.beginPrepare(lit, {}); runtime.prepareModel('valor_duelist', ghosts, lit, [0, 0, 0]); boundPipes.length = 0; runtime.draw(pass, 'solid') }
      frame(); await new Promise((r) => setTimeout(r, 0)); frame()
      assert.ok(!boundPipes.some((p) => /under|ghost/.test(p)), `they are not drawn among the solid ones (${boundPipes})`)
      const list = []; runtime.ghosts(list)
      assert.deepEqual(list.map((g) => g.far), [20, 100], 'each is one of its own, with how far it is')
      boundPipes.length = drawCalls.length = 0; list[1].draw(pass)
      assert.deepEqual([...new Set(boundPipes)], ['sculpted-car-under0', 'sculpted-car-ghost0'], 'its depth, then its nearest surface')
      assert.equal(new Set(drawCalls.map((d) => d.firstInstance)).size, 1, 'and of that car alone')
      // Where no car has levels the pattern's pipelines were never asked for: a ghost asks, or it would be solid until (and if ever) its own come.
      const { createCarPipelines } = await import('../page/sculpted-car-runtime/pipelines.ts')
      const plain = createCarPipelines({ device: { ...device, createRenderPipelineAsync: (d) => (/under|ghost/.test(d.label) ? Promise.reject(new Error('no')) : device.createRenderPipelineAsync(d)) }, unloaded: false }, fakeGpu, { colorLayout: {}, shadowModelLayout: {} }, false)
      const warn = console.warn; console.warn = () => {}
      await plain.warm('rgba16float', false)
      assert.equal(plain.pipes.solidDither0, undefined)
      assert.equal(plain.ghosts('rgba16float', 0), false)
      for (let i = 0; i < 20 && !plain.pipes.solidDither0; i++) await new Promise((r) => setTimeout(r, 1))
      console.warn = warn
      assert.ok(plain.pipes.solidDither0 && plain.pipes.solidDamagedDither0, 'the pattern is there for a ghost whose own pipelines are not')
    }

    // Frame 3: car with detached HOOD & shattered Windshield skips those partRanges cleanly!
    runtime.resetFrame()
    runtime.beginPrepare(streetInput, {})
    const dmgStats = runtime.prepareModel('valor_duelist', [{ car: damagedCar, level: 0, d2: 10, px: 500, visible: true }], streetInput, [0, 0, 0])
    drawCalls.length = 0
    boundPipes.length = 0
    runtime.draw(pass, 'solid')
    runtime.draw(pass, 'glass')
    const dmgIndicesDrawn = drawCalls.reduce((s, d) => s + d.indexCount * d.instanceCount, 0)
    assert.ok(dmgIndicesDrawn < intactIndicesDrawn, `damaged car must skip detached hood & shattered glass (${dmgIndicesDrawn} < ${intactIndicesDrawn})`)
    assert.ok(dmgStats.triangles < intactStats.triangles)
    assert.equal(boundPipes.every((p) => !p.includes('Dither')), true, 'part-range skipping stays on zero-discard Early-Z pipelines')

    // Shadow pass also skips detached hood cleanly.
    runtime.beginCastShadows()
    runtime.castShadow('valor_duelist', { car: baseCar, level: 0, d2: 10, px: 500, visible: true }, 1, [0, 0, 0])
    drawCalls.length = 0
    runtime.recordShadow(pass, 0, {})
    const intactShadowIdx = drawCalls.reduce((s, d) => s + d.indexCount, 0)

    runtime.beginCastShadows()
    runtime.castShadow('valor_duelist', { car: damagedCar, level: 0, d2: 10, px: 500, visible: true }, 1, [0, 0, 0])
    drawCalls.length = 0
    runtime.recordShadow(pass, 0, {})
    const dmgShadowIdx = drawCalls.reduce((s, d) => s + d.indexCount, 0)
    assert.ok(dmgShadowIdx < intactShadowIdx, 'shadow pass skips detached exterior partRanges cleanly')

    // Runtime staging propagates live car.strobe into GPU pose buffer and zeroes wrecked/off cars (#3222).
    {
      let stagedPose = null
      const origWrite = device.queue.writeBuffer
      device.queue.writeBuffer = (buf, _to, data, from = 0, size) => {
        if (buf.label === 'sculpted-poses-valor_duelist') {
          stagedPose = new Float32Array(data.slice(from, from + size))
        }
      }
      try {
        const strobeCars = [
          { car: { ...baseCar, key: 51, strobe: [1.0, 0.08] }, level: 0, d2: 10, px: 400, visible: true },
          { car: { ...baseCar, key: 52, strobe: [0, 0] }, level: 0, d2: 15, px: 380, visible: true },
          { car: { ...baseCar, key: 53, strobe: [1.0, 1.0], wrecked: true }, level: 0, d2: 20, px: 360, visible: true },
        ]
        runtime.resetFrame()
        runtime.beginPrepare(streetInput, {})
        runtime.prepareModel('valor_duelist', strobeCars, streetInput, [0, 0, 0])
      } finally {
        device.queue.writeBuffer = origWrite
      }
      assert.ok(stagedPose && stagedPose.length >= 3 * SCULPTED_POSE_WORDS, 'runtime uploaded 3 staged pose records')
      const sp = SCULPTED_POSE_LAYOUT.STROBE_OFFSET
      assert.ok(Math.abs(stagedPose[0 * SCULPTED_POSE_WORDS + sp] - 1.0) < 1e-5 && Math.abs(stagedPose[0 * SCULPTED_POSE_WORDS + sp + 1] - 0.08) < 1e-5, 'active patrol car uploads live [1.0, 0.08] strobe')
      assert.deepEqual([stagedPose[1 * SCULPTED_POSE_WORDS + sp], stagedPose[1 * SCULPTED_POSE_WORDS + sp + 1]], [0, 0], 'strobes-off car uploads [0, 0]')
      assert.deepEqual([stagedPose[2 * SCULPTED_POSE_WORDS + sp], stagedPose[2 * SCULPTED_POSE_WORDS + sp + 1]], [0, 0], 'wrecked patrol car uploads [0, 0]')
    }

    // One car, one bonnet (#2590): in a frame that casts its shadow and cross-fades it between two levels, all three show the
    // sprung bonnet at one angle, and the angle moves on once a frame.
    {
      const uploads = {}, write = device.queue.writeBuffer
      device.queue.writeBuffer = (buf, _to, data, from = 0, size) => {
        const which = /^sculpted-(shadow-)?poses-valor_duelist$/.exec(buf.label)
        if (which) uploads[which[1] ? 'shadow' : 'drawn'] = new Float32Array(data.slice(from, from + size))
      }
      const sprung = { ...baseCar, key: 31, hide: [{ deform: { panelLoose: Float32Array.of(0, 0, 0.6, 0, 0, 0), impactCount: 0 } }] }
      const planned = { car: sprung, level: 0, d2: 20, px: 400, visible: true }
      const lift = (pose, k) => { const b = k * SCULPTED_POSE_WORDS + SCULPTED_BONE.PANEL_HOOD * 16; return Math.atan2(pose[b + 1], pose[b]) }
      const wheel = { steer: 0, roll: 0, susp: 0, heat: 0, detached: false }
      // From standing to 90 km/h at once: the air takes the bonnet, and its spring needs many frames to follow.
      const wheels = (kmh) => new Map([[31, { steer: 0, surface: { speedKmh: kmh, heat: 0, grime: 0 }, wheels: [wheel, wheel, wheel, wheel] }]])
      const seen = []
      for (let f = 0; f < 8; f++) {
        const now = { ...streetInput, wheels: wheels(f < 2 ? 0 : 90), simTimeSec: 3 + f / 60, dtSec: 1 / 60 }
        runtime.resetFrame()
        runtime.beginCastShadows()
        runtime.castShadow('valor_duelist', planned, 1, [0, 0, 0])
        runtime.finishCast([0, 0, 0])
        runtime.beginPrepare(now, {})
        runtime.prepareModel('valor_duelist', [], now, [0, 0, 0], undefined, [{ planned, tier: 0, mode: -1, cut: 0.6 }, { planned, tier: 1, mode: 1, cut: 0.6 }])
        // The shadows know a speed one frame late, and the first frames settle the spring: judged from the jump on.
        if (f > 2) seen.push([lift(uploads.drawn, 0), lift(uploads.drawn, 1), lift(uploads.shadow, 0)])
      }
      device.queue.writeBuffer = write
      for (const [near, far, shadow] of seen) {
        assert.ok(near > 0.05, `the sprung bonnet is up: ${near.toFixed(3)} rad`)
        assert.ok(Math.abs(near - far) < 1e-4 && Math.abs(near - shadow) < 1e-4, `both levels and the shadow show the bonnet at one angle: ${near.toFixed(4)}, ${far.toFixed(4)}, shadow ${shadow.toFixed(4)} rad`)
      }
      assert.equal(new Set(seen.map(([near]) => near)).size, seen.length, 'and it moves on every frame')
    }

    runtime.unload()

    // Verify fixed L0..L4 tier slots & resilient optional coarse decode:
    // traffic returns 404, L2 coarse succeeds, L3 coarse returns corrupt bytes -> car still loads L0 + L2,
    // and missing L1 traffic resolves to L0 (never shifting L2 into slot 1!).
    const coarseGlbBytes = buildTestGlb({ splitRotors: false, includeInterior: false, includeGlass: false, includeDoors: false, includeWheels: false })
    registerSculptedCar({
      ...VALOR_DUELIST_MANIFEST,
      id: 'test_sparse_tiers',
      assets: {
        near: { urls: ['sculpted/test_sparse_tiers/l0.glb'] },
        traffic: { urls: ['sculpted/test_sparse_tiers/l1.glb'] },
        coarse: [
          { urls: ['sculpted/test_sparse_tiers/l2.glb'] },
          { urls: ['sculpted/test_sparse_tiers/l3_corrupt.glb'] },
        ],
      },
    })
    globalThis.fetch = async (url) => {
      const s = String(url)
      if (s.includes('l0.glb')) return { ok: true, status: 200, arrayBuffer: async () => splitGlb.slice(0) }
      if (s.includes('l1.glb')) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
      if (s.includes('l2.glb')) return { ok: true, status: 200, arrayBuffer: async () => coarseGlbBytes.slice(0) }
      if (s.includes('l3_corrupt.glb')) return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
      return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    const sparseRt = createSculptedCarRuntime(device, fakeGpu, uniformBuf, ['test_sparse_tiers'])
    assert.ok(sparseRt)
    const sparseAsset = await sparseRt.loadModel('test_sparse_tiers')
    assert.equal(sparseAsset.allTiers.length, 2, 'L0 + L2 loaded cleanly despite missing L1 & corrupt optional L3')
    assert.equal(sparseAsset.secondary, undefined, 'missing traffic tier stays undefined (L2 never shifted into slot 1)')
    assert.deepEqual(sparseAsset.loaded.levels.map((l) => l.level), [0, 2], 'fixed tier indices [0, 2] preserved')
    const sparsePlanned = { car: baseCar, level: 1, d2: 500 * 500, px: 50, visible: true }
    sparseRt.planCar('test_sparse_tiers', sparsePlanned)
    assert.equal(sparsePlanned.level, 0, 'missing traffic tier falls back to L0 instead of shifting to L2')
    sparseRt.unload()
  } finally {
    globalThis.fetch = origFetch
    if (!hadShaderStage) delete globalThis.GPUShaderStage
    if (!hadBufUsage) delete globalThis.GPUBufferUsage
    if (!hadTexUsage) delete globalThis.GPUTextureUsage
  }
  ok('256-instance runtime capacity, Early-Z vs LOD_DITHER pipelines & zero-discard partRange draw skipping')
}

// ── 7. Real W0.2a rebinned Valor GLB validation (skipped cleanly in CI when absent) ──
const V2_REBINNED_GLB = join(homedir(), '.cache', 'vw-astra-blender-valor-runtime', 'v2-rebinned', 'near', 'car.glb')
if (existsSync(V2_REBINNED_GLB)) {
  const bytes = readFileSync(V2_REBINNED_GLB)
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  const decoded = await decodeSculptedGlb(buf, {
    tierKind: 'hero',
    materials: VALOR_DUELIST_MANIFEST.materials,
    rig: VALOR_DUELIST_MANIFEST.rig,
    display: VALOR_DUELIST_MANIFEST.display,
    defaultDoorOpenDegrees: VALOR_DUELIST_MANIFEST.door.defaultOpenDegrees,
    expectedWheelbaseMeters: VALOR_DUELIST_MANIFEST.wheelbaseMeters,
    strictRig: true,
  })

  assert.equal(decoded.rig.length, SCULPTED_BONE_COUNT)
  assert.equal(decoded.info.hasSeparateRotors, true, 'v2-rebinned GLB has separate FL_Rotor..RR_Rotor hub bones')
  assert.equal((decoded.info.rigPresentMask & 0xfffff) >>> 0, 0xfffff, 'v2-rebinned GLB has bones 0..19 present')
  assert.deepEqual(decoded.info.missingBones, [])

  const corners = ['FL', 'FR', 'RL', 'RR']
  for (let i = 0; i < 4; i++) {
    const c = corners[i]
    const rotorParts = decoded.parts.filter((p) => p.name === `${c} | Rotor`)
    const tireParts = decoded.parts.filter((p) => p.name === `${c} | Tire`)
    const brakeParts = decoded.parts.filter((p) => p.name === `${c} | Brake`)
    assert.ok(rotorParts.length > 0 && rotorParts.every((p) => p.bone === SCULPTED_BONE.ROTOR_FL + i), `${c} | Rotor must bind to hub rotor bone ${16 + i}`)
    assert.ok(tireParts.length > 0 && tireParts.every((p) => p.bone === SCULPTED_BONE.WHEEL_FL_ROLL + i * 2 && p.partId === SCULPTED_PART_ID.TIRE_FL + i), `${c} | Tire binds to *_Roll bone with TIRE_${c} partId`)
    assert.ok(brakeParts.length > 0 && brakeParts.every((p) => p.bone === SCULPTED_BONE.WHEEL_FL + i * 2), `${c} | Brake stays on fixed caliper bone`)
  }

  // Verify W0.2a separable Grille_FRONT and HOOD assignments.
  const grilleParts = decoded.parts.filter((p) => p.name === 'Grille_FRONT')
  assert.ok(grilleParts.length > 0 && grilleParts.every((p) => p.bone === SCULPTED_BONE.PANEL_GRILLE_FRONT && p.partId === SCULPTED_PART_ID.FRONT_BUMPER))
  const hoodParts = decoded.parts.filter((p) => p.name === 'Paint_HOOD' || p.name === 'Trim_HOOD')
  assert.ok(hoodParts.length >= 2 && hoodParts.every((p) => p.bone === SCULPTED_BONE.PANEL_HOOD && p.partId === SCULPTED_PART_ID.HOOD))

  // Verify all 6 glass panes exist in glass batch partRanges.
  const glassPaneIds = new Set()
  for (const b of decoded.batches) {
    if (!b.glass) continue
    for (const r of b.partRanges) glassPaneIds.add(r.paneId)
  }
  for (const pid of [
    SCULPTED_PANE_ID.WINDSHIELD,
    SCULPTED_PANE_ID.BACKLIGHT,
    SCULPTED_PANE_ID.DOOR_FL,
    SCULPTED_PANE_ID.DOOR_FR,
    SCULPTED_PANE_ID.QUARTER_L,
    SCULPTED_PANE_ID.QUARTER_R,
  ]) {
    assert.equal(glassPaneIds.has(pid), true, `v2-rebinned glass batches missing paneId ${pid}`)
  }

  assertPartRangesValid(decoded, 'v2-rebinned/near/car.glb')
  ok(`real v2-rebinned/near/car.glb verified (${decoded.info.triangles} tris, 28-bone rotors 16..19 + panels 20..24 + partRanges)`)
} else {
  console.log('  skip real v2-rebinned/near/car.glb check (not present on disk; synthetic suite passed)')
}

console.log('sculpted-car-layout ok')
