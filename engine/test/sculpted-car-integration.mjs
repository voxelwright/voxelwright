// Wave 4 · W4.1 (#2189): Full Cross-Track Integration & Pole-Impact Hero Proof.
// Proves Track A Material Fidelity + Track B Physical Destruction + #2160 Wet Reflections + 5-Tier LOD
// working together end-to-end across real `engine/page/core.wasm`, `husk-street.ts`, `sculpted-car-runtime.ts`,
// `sculpted-car-rig.ts`, `vehicle-damage-{map,bridge,wgsl,panels,glass,wheels,understructure,tires}.ts`,
// and `cockpit.ts` — both in CI-safe CPU/Wasm mode and real Dawn WebGPU mode (`--gpu`).
//
//   node engine/test/sculpted-car-integration.mjs
//   node engine/heavy.mjs gpu -- node engine/test/sculpted-car-integration.mjs --gpu

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { readSource } from './lib/page-source.mjs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import { buildCrashField, VehicleDeformation } from '../page/crash-field.ts'
import { useFineCore } from '../page/fine-core.ts'
import { FINE_LOOK_PER, HERO_ALL_PARTS } from '../page/hero-limits.mjs'
import { createHuskStreet } from '../page/husk-street.ts'
import {
  decodeSculptedGlb,
  SCULPTED_BONE,
  SCULPTED_PANE_ID,
  SCULPTED_PART_ID,
  SCULPTED_VERTEX_STRIDE,
} from '../page/sculpted-car-decode.ts'
import {
  registerSculptedCar,
  resolveSculptedCarAssets,
  sculptedCarFit,
  VALOR_DUELIST_MANIFEST,
} from '../page/sculpted-car-manifest.ts'
import { withReleaseAssets } from '../page/sculpted-car-release.ts'
import { wheels as createWheels } from '../page/wheels.ts'
import {
  SCULPTED_POSE_LAYOUT,
  SCULPTED_POSE_WORDS,
} from '../page/sculpted-car-rig.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import {
  LIVING_DAMAGE_WORDS,
  unpackPhysicalDamage,
} from '../page/vehicle-damage.ts'
import {
  emitGlassShatterShards,
  evaluateVehicleGlassDamage,
  syncCockpitWindshieldDamage,
} from '../page/vehicle-damage-glass.ts'
import { extractSculptedPaneGeometry } from '../page/sculpted-car-measure.ts'
import {
  computeSculptedHiddenMask,
  glbMetersToCrashFineCell,
  SCULPTED_GLASS_SHATTER_THRESHOLD,
  SCULPTED_PANEL_INDEX,
  sculptedCrashRestBox,
} from '../page/vehicle-damage-map.ts'
import {
  applyShreddedTiresToPartMask,
  handleVehicleBulletTireHit,
  packTireDamageScalars,
  TIRE_SCALAR_FLAT,
  TIRE_SCALAR_SHREDDED,
  tireCornerIndex,
  tireFootMaskToCornerMask,
} from '../page/vehicle-damage-tires.ts'
import {
  computeOccupantSurvivalEnvelope,
  computeUnderstructureEffectAnchors,
  computeUnderstructureRevealMask,
  resolveUnderstructurePipelineMode,
  UNDERSTRUCTURE_REVEAL_BIT,
  verifyCabinCoherence,
} from '../page/vehicle-damage-understructure.ts'
import { VEHICLE_DAMAGE_SPEC, VEHICLE_DAMAGE_VERTEX_WGSL, VEHICLE_DAMAGE_WGSL } from '../page/vehicle-damage-wgsl.ts'
import { createLab, DT, loadCar, openCore, PAD_Y, rotate, WIDE_PAD } from './lib/drive-lab.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const ok = (msg) => console.log(`  ok   ${msg}`)
const RUN_GPU = process.argv.includes('--gpu')

function extractFnBody(wgsl, fnName) {
  const idx = wgsl.indexOf(`fn ${fnName}(`)
  assert.ok(idx >= 0, `missing WGSL function "${fnName}"`)
  const open = wgsl.indexOf('{', idx)
  let depth = 0
  for (let i = open; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}' && --depth === 0) return wgsl.slice(open, i + 1)
  }
  throw new Error(`unclosed function body for "${fnName}"`)
}

// ── Synthetic binary GLB builders (5-tier exterior + 8-zone under-structure) ──
function packGlb(json, binBytes) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json))
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4
  const binPad = (4 - (binBytes.byteLength % 4)) % 4
  const jsonChunkLen = jsonBytes.length + jsonPad
  const binChunkLen = binBytes.byteLength + binPad
  const totalLen = 12 + 8 + jsonChunkLen + 8 + binChunkLen
  const out = new ArrayBuffer(totalLen)
  const dv = new DataView(out)
  const u8 = new Uint8Array(out)
  dv.setUint32(0, 0x46546c67, true)
  dv.setUint32(4, 2, true)
  dv.setUint32(8, totalLen, true)
  let off = 12
  dv.setUint32(off, jsonChunkLen, true); off += 4
  dv.setUint32(off, 0x4e4f534a, true); off += 4
  u8.set(jsonBytes, off); off += jsonBytes.length
  for (let i = 0; i < jsonPad; i++) u8[off++] = 0x20
  dv.setUint32(off, binChunkLen, true); off += 4
  dv.setUint32(off, 0x004e4942, true); off += 4
  u8.set(new Uint8Array(binBytes.buffer, binBytes.byteOffset, binBytes.byteLength), off)
  return out
}

function buildIntegrationCarGlb({ tierLabel = 'L0', opaqueGlass = false, includeInterior = true, frontX = 1.554, rearX = -1.397, halfW = 0.84, radius = 0.36 } = {}) {
  const chunks = []
  let byteOffset = 0
  const bufferViews = []
  const accessors = []
  const pushBuf = (typed, target, componentType, type, count, min, max) => {
    const pad = (4 - (byteOffset % 4)) % 4
    if (pad) { chunks.push(new Uint8Array(pad)); byteOffset += pad }
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength)
    chunks.push(bytes)
    const bv = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength, target })
    byteOffset += bytes.byteLength
    const acc = accessors.length
    accessors.push({ bufferView: bv, componentType, count, type, ...(min ? { min, max } : {}) })
    return acc
  }
  const makeQuadMesh = (pts, norm, matIdx) => {
    // Orient quad CCW when viewed from +norm so front-facing back-face culling always renders it cleanly.
    const e1 = [pts[1][0] - pts[0][0], pts[1][1] - pts[0][1], pts[1][2] - pts[0][2]]
    const e2 = [pts[2][0] - pts[0][0], pts[2][1] - pts[0][1], pts[2][2] - pts[0][2]]
    const cx = e1[1] * e2[2] - e1[2] * e2[1]
    const cy = e1[2] * e2[0] - e1[0] * e2[2]
    const cz = e1[0] * e2[1] - e1[1] * e2[0]
    const flip = (cx * norm[0] + cy * norm[1] + cz * norm[2]) < 0
    const pos = new Float32Array(pts.flat())
    const nrm = new Float32Array([...norm, ...norm, ...norm, ...norm])
    const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])
    const idx = flip ? new Uint16Array([0, 2, 1, 0, 3, 2]) : new Uint16Array([0, 1, 2, 0, 2, 3])
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
    for (const p of pts) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], p[a]); max[a] = Math.max(max[a], p[a]) }
    return {
      primitives: [{
        attributes: {
          POSITION: pushBuf(pos, 34962, 5126, 'VEC3', 4, min, max),
          NORMAL: pushBuf(nrm, 34962, 5126, 'VEC3', 4),
          TEXCOORD_0: pushBuf(uv, 34962, 5126, 'VEC2', 4),
        },
        indices: pushBuf(idx, 34963, 5123, 'SCALAR', 6),
        material: matIdx,
      }],
    }
  }

  const materials = [
    { name: 'Body_Paint_Urethane', pbrMetallicRoughness: { baseColorFactor: [0.95, 0.78, 0.06, 1], metallicFactor: 0.72, roughnessFactor: 0.24 } },
    { name: opaqueGlass ? 'Glass_Tint_Opaque' : 'Glass_Windshield', alphaMode: opaqueGlass ? 'OPAQUE' : 'BLEND', pbrMetallicRoughness: { baseColorFactor: [0.18, 0.36, 0.54, opaqueGlass ? 1 : 0.55], metallicFactor: 0.0, roughnessFactor: 0.05 } },
    { name: 'Tire_Rubber', pbrMetallicRoughness: { baseColorFactor: [0.05, 0.05, 0.05, 1], metallicFactor: 0.0, roughnessFactor: 0.78 } },
    { name: 'Alloy_Forging', pbrMetallicRoughness: { baseColorFactor: [0.76, 0.78, 0.82, 1], metallicFactor: 0.92, roughnessFactor: 0.22 } },
    { name: 'Brake_Rotor', pbrMetallicRoughness: { baseColorFactor: [0.46, 0.48, 0.52, 1], metallicFactor: 0.88, roughnessFactor: 0.34 } },
    { name: 'Glass_Ceramic_Frit', pbrMetallicRoughness: { baseColorFactor: [0.08, 0.08, 0.09, 1], metallicFactor: 0.0, roughnessFactor: 0.20 } },
    { name: 'Headlamp_Lens', emissiveFactor: [1, 1, 1], pbrMetallicRoughness: { baseColorFactor: [0.95, 0.96, 1.0, 1], metallicFactor: 0.1, roughnessFactor: 0.08 } },
    { name: 'Cabin_Leather', pbrMetallicRoughness: { baseColorFactor: [0.10, 0.10, 0.11, 1], metallicFactor: 0.0, roughnessFactor: 0.65 } },
  ]

  const meshes = []
  const nodes = []
  const rootNodes = []
  const addNode = (name, pts, norm, matIdx, parentChildren = null, translation = null) => {
    const meshIdx = meshes.length
    meshes.push(makeQuadMesh(pts, norm, matIdx))
    const nodeIdx = nodes.length
    nodes.push({ name, mesh: meshIdx, ...(translation ? { translation } : {}) })
    if (parentChildren) parentChildren.push(nodeIdx)
    else rootNodes.push(nodeIdx)
    return nodeIdx
  }

  addNode('Body_Shell', [[-2.1, 0.35, -0.9], [2.1, 0.35, -0.9], [2.1, 0.76, 0.9], [-2.1, 0.76, 0.9]], [0, 1, 0], 0)
  addNode('Front_Bumper', [[2.15, 0.20, -0.88], [2.36, 0.20, 0.88], [2.36, 0.64, 0.88], [2.15, 0.64, -0.88]], [1, 0, 0], 0)
  addNode('Grille_Front', [[2.26, 0.26, -0.45], [2.37, 0.26, 0.45], [2.37, 0.54, 0.45], [2.26, 0.54, -0.45]], [1, 0, 0], 0)
  addNode('Hood', [[0.85, 0.88, -0.78], [2.20, 0.72, -0.78], [2.20, 0.72, 0.78], [0.85, 0.88, 0.78]], [0, 1, 0], 0)
  addNode('Rear_Bumper', [[-2.30, 0.22, -0.88], [-2.10, 0.22, 0.88], [-2.10, 0.65, 0.88], [-2.30, 0.65, -0.88]], [-1, 0, 0], 0)
  addNode('Trunk_Lid', [[-2.05, 0.90, -0.68], [-1.30, 0.96, -0.68], [-1.30, 0.96, 0.68], [-2.05, 0.90, 0.68]], [0, 1, 0], 0)
  addNode('Headlamp_L', [[2.18, 0.54, -0.80], [2.32, 0.54, -0.50], [2.32, 0.68, -0.50], [2.18, 0.68, -0.80]], [1, 0, 0], 6)
  addNode('Headlamp_R', [[2.18, 0.54, 0.50], [2.32, 0.54, 0.80], [2.32, 0.68, 0.80], [2.18, 0.68, 0.50]], [1, 0, 0], 6)
  // Windshield clear pane + opaque 4-strip ceramic-frit perimeter border ring (center stays open on shatter!)
  addNode('Glass_Windshield', [[0.92, 0.88, -0.66], [0.92, 0.88, 0.66], [0.22, 1.24, 0.56], [0.22, 1.24, -0.56]], [0.6, 0.8, 0], 1)
  addNode('Windshield_Frit_Border_Bottom', [[0.96, 0.86, -0.70], [0.96, 0.86, 0.70], [0.86, 0.91, 0.68], [0.86, 0.91, -0.68]], [0.6, 0.8, 0], 5)
  addNode('Windshield_Frit_Border_Top', [[0.30, 1.20, -0.58], [0.30, 1.20, 0.58], [0.18, 1.26, 0.60], [0.18, 1.26, -0.60]], [0.6, 0.8, 0], 5)
  addNode('Windshield_Frit_Border_Left', [[0.95, 0.86, -0.70], [0.95, 0.86, -0.60], [0.18, 1.26, -0.50], [0.18, 1.26, -0.60]], [0.6, 0.8, 0], 5)
  addNode('Windshield_Frit_Border_Right', [[0.95, 0.86, 0.60], [0.95, 0.86, 0.70], [0.18, 1.26, 0.60], [0.18, 1.26, 0.50]], [0.6, 0.8, 0], 5)
  addNode('Glass_Backlight', [[-0.95, 1.22, -0.55], [-0.95, 1.22, 0.55], [-1.62, 0.92, 0.62], [-1.62, 0.92, -0.62]], [-0.6, 0.8, 0], 1)

  const doorFLChildren = []
  addNode('Door_FL_Skin', [[0.82, 0.34, -0.92], [-0.45, 0.34, -0.92], [-0.45, 0.88, -0.92], [0.82, 0.88, -0.92]], [0, 0, -1], 0, doorFLChildren)
  addNode('Glass_Door_FL', [[0.62, 0.88, -0.86], [-0.32, 0.88, -0.86], [-0.32, 1.20, -0.72], [0.42, 1.20, -0.72]], [0, 0.2, -0.98], 1, doorFLChildren)
  const doorFL = nodes.length; nodes.push({ name: 'Door_FL', children: doorFLChildren }); rootNodes.push(doorFL)

  const doorFRChildren = []
  addNode('Door_FR_Skin', [[0.82, 0.34, 0.92], [-0.45, 0.34, 0.92], [-0.45, 0.88, 0.92], [0.82, 0.88, 0.92]], [0, 0, 1], 0, doorFRChildren)
  addNode('Glass_Door_FR', [[0.62, 0.88, 0.86], [-0.32, 0.88, 0.86], [-0.32, 1.20, 0.72], [0.42, 1.20, 0.72]], [0, 0.2, 0.98], 1, doorFRChildren)
  const doorFR = nodes.length; nodes.push({ name: 'Door_FR', children: doorFRChildren }); rootNodes.push(doorFR)

  if (includeInterior) {
    addNode('Cabin_Seats', [[-0.55, 0.32, -0.60], [0.25, 0.32, -0.60], [0.25, 0.72, 0.60], [-0.55, 0.72, 0.60]], [0, 1, 0], 7)
    addNode('Cabin.Steering', [[0.32, 0.72, -0.42], [0.32, 0.72, -0.22], [0.24, 0.92, -0.22], [0.24, 0.92, -0.42]], [-1, 0, 0], 7)
    addNode('Cabin.Tach', [[0.56, 0.78, -0.35], [0.58, 0.78, -0.31], [0.58, 0.84, -0.31], [0.56, 0.84, -0.35]], [-1, 0, 0], 7)
    addNode('Cabin.Speed', [[0.56, 0.78, -0.27], [0.58, 0.78, -0.23], [0.58, 0.84, -0.23], [0.56, 0.84, -0.27]], [-1, 0, 0], 7)
    addNode('Cabin.Pedal.Accelerator', [[0.68, 0.30, -0.22], [0.72, 0.30, -0.18], [0.72, 0.42, -0.18], [0.68, 0.42, -0.22]], [-1, 0, 0], 7)
    addNode('Cabin.Pedal.Brake', [[0.68, 0.30, -0.34], [0.72, 0.30, -0.28], [0.72, 0.42, -0.28], [0.68, 0.42, -0.34]], [-1, 0, 0], 7)
  }

  const corners = [
    ['FL', frontX, -halfW],
    ['FR', frontX, halfW],
    ['RL', rearX, -halfW],
    ['RR', rearX, halfW],
  ]
  for (const [tag, cx, cz] of corners) {
    const signZ = cz < 0 ? -1 : 1
    const rollChildren = []
    addNode(`${tag}_Tire`, [
      [-radius, -radius, signZ * 0.12],
      [radius, -radius, signZ * 0.12],
      [radius, radius, signZ * 0.12],
      [-radius, radius, signZ * 0.12],
    ], [0, 0, signZ], 2, rollChildren)
    addNode(`${tag}_Forging`, [
      [-radius * 0.55, -radius * 0.55, signZ * 0.10],
      [radius * 0.55, -radius * 0.55, signZ * 0.10],
      [radius * 0.55, radius * 0.55, signZ * 0.10],
      [-radius * 0.55, radius * 0.55, signZ * 0.10],
    ], [0, 0, signZ], 3, rollChildren)
    const rollNode = nodes.length; nodes.push({ name: `${tag}_Roll`, children: rollChildren })
    const rotorNode = addNode(`${tag}_Rotor`, [
      [-0.18, -0.18, -signZ * 0.04],
      [0.18, -0.18, -signZ * 0.04],
      [0.18, 0.18, -signZ * 0.04],
      [-0.18, 0.18, -signZ * 0.04],
    ], [0, 0, signZ], 4, [])
    const caliperNode = addNode(`${tag}_Caliper`, [
      [-0.08, -0.08, -signZ * 0.06],
      [0.08, -0.08, -signZ * 0.06],
      [0.08, 0.08, -signZ * 0.06],
      [-0.08, 0.08, -signZ * 0.06],
    ], [0, 0, signZ], 4, [])
    const wheelNode = nodes.length
    nodes.push({ name: `Wheel_${tag}`, translation: [cx, radius, cz], children: [rollNode, rotorNode, caliperNode] })
    rootNodes.push(wheelNode)
  }

  const binBytes = new Uint8Array(byteOffset)
  let writeOff = 0
  for (const c of chunks) { binBytes.set(c, writeOff); writeOff += c.byteLength }
  return packGlb({
    asset: { version: '2.0', generator: `integration-${tierLabel}` },
    scene: 0,
    scenes: [{ name: `Integration_${tierLabel}`, nodes: rootNodes }],
    buffers: [{ byteLength: binBytes.byteLength }],
    bufferViews,
    accessors,
    meshes,
    materials,
    nodes,
  }, binBytes)
}

function buildSyntheticUnderstructureGlb({ radAnchor = [2.12, 0.44, 0.0], engAnchor = [1.54, 0.72, 0.0] } = {}) {
  const zones = [
    ['Front_Radiator_Core', 'front', [[1.95, 0.25, -0.52], [2.15, 0.25, 0.52], [2.15, 0.68, 0.52], [1.95, 0.68, -0.52]]],
    ['Engine_Block', 'front', [[1.10, 0.34, -0.44], [1.85, 0.34, 0.44], [1.85, 0.78, 0.44], [1.10, 0.78, -0.44]]],
    ['Rear_Crash_Beam', 'rear', [[-2.18, 0.28, -0.68], [-2.02, 0.28, 0.68], [-2.02, 0.52, 0.68], [-2.18, 0.52, -0.68]]],
    ['Door_Sill_L', 'door_L', [[-0.45, 0.24, -0.82], [0.78, 0.24, -0.82], [0.78, 0.46, -0.82], [-0.45, 0.46, -0.82]]],
    ['Door_Sill_R', 'door_R', [[-0.45, 0.24, 0.82], [0.78, 0.24, 0.82], [0.78, 0.46, 0.82], [-0.45, 0.46, 0.82]]],
    ['Wheelwell_FL', 'wheel_FL', [[1.15, 0.32, -0.80], [1.85, 0.32, -0.80], [1.85, 0.74, -0.80], [1.15, 0.74, -0.80]]],
    ['Wheelwell_FR', 'wheel_FR', [[1.15, 0.32, 0.80], [1.85, 0.32, 0.80], [1.85, 0.74, 0.80], [1.15, 0.74, 0.80]]],
    ['Wheelwell_RL', 'wheel_RL', [[-1.75, 0.32, -0.80], [-1.05, 0.32, -0.80], [-1.05, 0.74, -0.80], [-1.75, 0.74, -0.80]]],
    ['Wheelwell_RR', 'wheel_RR', [[-1.75, 0.32, 0.80], [-1.05, 0.32, 0.80], [-1.05, 0.74, 0.80], [-1.75, 0.74, 0.80]]],
  ]
  const chunks = []
  let byteOffset = 0
  const bufferViews = []
  const accessors = []
  const pushBuf = (typed, target, componentType, type, count, min, max) => {
    const pad = (4 - (byteOffset % 4)) % 4
    if (pad) { chunks.push(new Uint8Array(pad)); byteOffset += pad }
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength)
    chunks.push(bytes)
    const bv = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: bytes.byteLength, target })
    byteOffset += bytes.byteLength
    const acc = accessors.length
    accessors.push({ bufferView: bv, componentType, count, type, ...(min ? { min, max } : {}) })
    return acc
  }
  const meshes = []
  const nodes = []
  const rootNodes = []
  for (let i = 0; i < zones.length; i++) {
    const [name, revealZone, pts] = zones[i]
    const pos = new Float32Array(pts.flat())
    const nrm = new Float32Array([1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0])
    const uv = new Float32Array([0, 0, 1, 0, 1, 1, 0, 1])
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3])
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity]
    for (const p of pts) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], p[a]); max[a] = Math.max(max[a], p[a]) }
    const meshIdx = meshes.length
    meshes.push({
      primitives: [{
        attributes: {
          POSITION: pushBuf(pos, 34962, 5126, 'VEC3', 4, min, max),
          NORMAL: pushBuf(nrm, 34962, 5126, 'VEC3', 4),
          TEXCOORD_0: pushBuf(uv, 34962, 5126, 'VEC2', 4),
        },
        indices: pushBuf(idx, 34963, 5123, 'SCALAR', 6),
        material: 0,
      }],
    })
    const extras = {
      revealZone,
      deformWithCrashGrid: true,
      ...(name === 'Front_Radiator_Core' ? { radiatorAnchor: radAnchor } : {}),
      ...(name === 'Engine_Block' ? { engineBaySteamAnchor: engAnchor } : {}),
    }
    const nodeIdx = nodes.length
    nodes.push({ name, mesh: meshIdx, extras })
    rootNodes.push(nodeIdx)
  }
  const binBytes = new Uint8Array(byteOffset)
  let writeOff = 0
  for (const c of chunks) { binBytes.set(c, writeOff); writeOff += c.byteLength }
  return packGlb({
    asset: { version: '2.0', generator: 'integration-understructure' },
    scene: 0,
    scenes: [{ name: 'Understructure', nodes: rootNodes }],
    buffers: [{ byteLength: binBytes.byteLength }],
    bufferViews,
    accessors,
    meshes,
    materials: [{ name: 'Steel_Structural', pbrMetallicRoughness: { baseColorFactor: [0.22, 0.23, 0.25, 1], metallicFactor: 0.78, roughnessFactor: 0.44 } }],
    nodes,
  }, binBytes)
}

function makeMockGpu() {
  if (!('GPUShaderStage' in globalThis)) globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 }
  if (!('GPUBufferUsage' in globalThis)) globalThis.GPUBufferUsage = { MAP_READ: 1, MAP_WRITE: 2, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64, STORAGE: 128, INDIRECT: 256, QUERY_RESOLVE: 512 }
  if (!('GPUTextureUsage' in globalThis)) globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 }

  const poseUploads = new Map()
  const shadowUploads = new Map()
  const drawCalls = []
  let activePipeline = ''
  const device = {
    limits: { minStorageBufferOffsetAlignment: 256 },
    queue: {
      writeBuffer(buf, _dstOff, data, dataOff = 0, byteLen) {
        if (buf.label.startsWith('sculpted-poses-') || buf.label.startsWith('sculpted-shadow-poses-')) {
          const ab = data instanceof ArrayBuffer ? data : data.buffer
          const baseOff = data instanceof ArrayBuffer ? dataOff : data.byteOffset + dataOff
          const len = byteLen ?? (data.byteLength - dataOff)
          const copy = new Float32Array(ab.slice(baseOff, baseOff + len))
          if (buf.label.startsWith('sculpted-shadow-poses-')) shadowUploads.set(buf.label, copy)
          else poseUploads.set(buf.label, copy)
        }
      },
      writeTexture() {},
      onSubmittedWorkDone: () => Promise.resolve(),
    },
    createBuffer: ({ label = '', size = 4 }) => ({
      label, size,
      getMappedRange: (off = 0, len = size - off) => new ArrayBuffer(len),
      unmap() {},
      destroy() {},
    }),
    createTexture: ({ label = '', size = [1, 1], format = 'rgba8unorm', mipLevelCount = 1, dimension = '2d', usage = 0 }) => ({
      label,
      width: Array.isArray(size) ? size[0] : size.width,
      height: Array.isArray(size) ? size[1] : size.height,
      depthOrArrayLayers: Array.isArray(size) ? (size[2] ?? 1) : (size.depthOrArrayLayers ?? 1),
      format, mipLevelCount, dimension, usage,
      createView: () => ({ label: `${label}-view` }),
      destroy() {},
    }),
    createSampler: () => ({}),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createShaderModule: ({ label }) => ({ label, getCompilationInfo: async () => ({ messages: [] }) }),
    createRenderPipeline: (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
    createRenderPipelineAsync: async (d) => ({ label: d.label, getBindGroupLayout: () => ({}) }),
    createComputePipeline: (d) => ({ label: d.label }),
    createComputePipelineAsync: async (d) => ({ label: d.label }),
  }
  const pass = {
    setPipeline(p) { activePipeline = p?.label ?? '' },
    setBindGroup() {},
    setVertexBuffer() {},
    setIndexBuffer() {},
    drawIndexed(indexCount, instanceCount, firstIndex, baseVertex, firstInstance) {
      drawCalls.push({ pipeline: activePipeline, indexCount, instanceCount, firstIndex, baseVertex, firstInstance })
    },
    drawIndexedIndirect() {},
  }
  return { device, pass, poseUploads, shadowUploads, drawCalls }
}

// ── 1. Cross-track static, WGSL & pipeline-registry hygiene ──────────────────
{
  const checkedModules = [
    'engine/page/sculpted-car-decode.ts',
    'engine/page/sculpted-car-measure.ts',
    'engine/page/sculpted-car-rig.ts',
    'engine/page/sculpted-car-runtime.ts',
    'engine/page/vehicle-damage-wgsl.ts',
    'engine/page/vehicle-pbr-compose.ts',
  ]
  const bannedTokens = ['Valor Duelist', 'valor_duelist', 'Marconi', 'marconi_3', 'VLR', 'VD.I', 'vs_valor', 'fs_valor']
  for (const rel of checkedModules) {
    const src = readSource(join(here, '../..', rel), 'utf8')
    for (const tok of bannedTokens) {
      assert.equal(src.includes(tok), false, `${rel} must remain vehicle-agnostic (found "${tok}")`)
    }
    const violations = lintSource(rel, src)
    assert.equal(violations.length, 0, `${rel} must have 0 pipeline-registry-lint violations`)
  }
  const tireFn = extractFnBody(VEHICLE_DAMAGE_VERTEX_WGSL, 'vehicleDamageTireSquash')
  assert.equal((tireFn.match(/\breturn\b/g) ?? []).length, 1, 'vehicleDamageTireSquash must be single-exit')
  assert.equal(tireFn.includes('crashGrid') || tireFn.includes('sculptedCrashMeta'), false, 'tire squash must perform 0 crashGrid/meta reads')
  assert.ok(tireFn.includes(String(VEHICLE_DAMAGE_SPEC.tireMaxSquashM)), 'tire max squash constant matches VEHICLE_DAMAGE_SPEC')
  assert.ok(tireFn.includes(String(VEHICLE_DAMAGE_SPEC.tireMaxBulgeM)), 'tire max bulge constant matches VEHICLE_DAMAGE_SPEC')
  for (const word of ['patch', 'half', 'far', 'filter', 'sample', 'cast', 'pass', 'from', 'meta']) {
    const declRe = new RegExp(`\\b(?:let|var)\\s+${word}\\b|\\b${word}\\s*:`)
    assert.equal(declRe.test(VEHICLE_DAMAGE_WGSL), false, `WGSL must not declare reserved word "${word}"`)
  }
  const streetKeptSrc = readFileSync(join(here, '../../games/voxels-world/places/sf/main/street-kept.ts'), 'utf8')
  assert.ok(
    streetKeptSrc.includes("isSculptedCarId(m.modelId, activeSculpted)") &&
      streetKeptSrc.includes("streetSculptIds(") &&
      streetKeptSrc.includes("(!husk && isSculpted)"),
    'street-kept.ts decodeKept must populate m.husk & m.husk.paint for sculpted cars lacking legacy HSK1 husk metadata (including before huskStreet mounts)',
  )
  // B1: Shipped 5-tier release manifest MUST carry `understructure` URL & SHA-256 through `withReleaseAssets` -> `resolveSculptedCarAssets`!
  const shippedWithUnder = [{
    id: VALOR_DUELIST_MANIFEST.id,
    hi: { url: '/r/near.glb', sha256: '11'.repeat(32) },
    lods: [
      { url: '/r/l1.glb', sha256: '22'.repeat(32) },
      { url: '/r/l2.glb', sha256: '33'.repeat(32) },
      { url: '/r/l3.glb', sha256: '44'.repeat(32) },
      { url: '/r/l4.glb', sha256: '55'.repeat(32) },
    ],
    understructure: { url: '/r/understructure.glb', sha256: '66'.repeat(32) },
  }]
  const releasedManifest = withReleaseAssets(VALOR_DUELIST_MANIFEST, shippedWithUnder)
  const resolvedReleased = resolveSculptedCarAssets(releasedManifest)
  assert.deepEqual(resolvedReleased.understructure, { urls: ['/r/understructure.glb'], sha256: '66'.repeat(32) }, 'withReleaseAssets carries understructure URL & sha256 into shipped manifest')
  const shippedNoUnder = [{ ...shippedWithUnder[0], understructure: undefined }]
  assert.equal(resolveSculptedCarAssets(withReleaseAssets(VALOR_DUELIST_MANIFEST, shippedNoUnder)).understructure, null, 'withReleaseAssets omits understructure when absent on shipped record')
  // M5: Restored sculpted cars seed `shatteredPaneMask` so follow-up hits never double-shatter an already-broken windshield!
  const restoredSeed = evaluateVehicleGlassDamage({ glassCrack: [0.95, 0, 0, 0], shatteredGlass: 1 }, 0, null)
  assert.ok((restoredSeed.shatteredPaneMask & (1 << SCULPTED_PANE_ID.WINDSHIELD)) !== 0, 'restored car seeds windshield pane mask bit')
  const followUpSame = evaluateVehicleGlassDamage({ glassCrack: [0.98, 0, 0, 0], shatteredGlass: 1 }, 0, restoredSeed.shatteredPaneMask)
  assert.equal(followUpSame.newlyShattered.length, 0, 'restored car emits 0 duplicate windshield shatter bursts on follow-up hit')
  const followUpNewPane = evaluateVehicleGlassDamage({ glassCrack: [0.98, 0, 0.82, 0], shatteredGlass: 1 }, 0, restoredSeed.shatteredPaneMask)
  assert.ok(followUpNewPane.newlyShattered.some((p) => p.pane.paneId === SCULPTED_PANE_ID.DOOR_FL), 'freshly broken door pane still shatters after restore seeding')
  ok('cross-track vehicle-agnostic hygiene, shipped understructure manifest (B1), restored glass seeding (M5), single-exit tire squash WGSL & 0 pipeline-registry-lint violations')
}

// ── 2. Pole-Impact Hero Scenario on real core.wasm + husk-street + sculpted-car-runtime ──
const wasmModule = openCore()
const VALOR_CAR = loadCar('valor_duelist')
// Build road deck + rigid vertical steel pole slightly left-of-center ahead of Valor Duelist's nose!
const POLE_X = 720
const POLE_Z = 4500
const POLE_BOXES = [
  ...WIDE_PAD,
  [POLE_X, POLE_X + 5, PAD_Y, PAD_Y + 34, POLE_Z - 9, POLE_Z - 5, 2],
]

const lab = createLab(wasmModule, POLE_BOXES)
lab.core.fine_cells(1)
useFineCore(lab.core)

const carId = lab.spawn(VALOR_CAR, [620, PAD_Y + 4, POLE_Z - Math.floor(VALOR_CAR.size[2] / 2)])
lab.settle(carId, 0.8)
const initState = lab.get(carId)
const initSpec = lab.spec(carId)
assert.ok(initState && initSpec, 'Valor Duelist spawned and settled in real core.wasm')

const readPhys = (id) => {
  const n = lab.core.living_damage_get(id)
  assert.equal(n, LIVING_DAMAGE_WORDS)
  const words = new Uint32Array(lab.core.memory.buffer, lab.core.living_damage_ptr(), n).slice()
  const phys = unpackPhysicalDamage(words)
  assert.ok(phys)
  return phys
}

const findCornerFoot = (motor, wantCorner) => {
  for (let i = 0; i < Math.min(4, motor.feet.length); i++) {
    if (tireCornerIndex(i, motor.feet, motor.front) === wantCorner) return i
  }
  throw new Error(`corner ${wantCorner} not found`)
}

// Register dedicated 5-tier + understructure test slot using Valor Duelist's manifest dimensions.
const HERO_MODEL_ID = 'test_w4_pole_hero'
const CACHE_BASE = join(homedir(), '.cache', 'vw-astra-blender-valor-runtime')
const REAL_UNDER_PATH = join(CACHE_BASE, 'v2-understructure', 'understructure.glb')
const realUnderBuf = existsSync(REAL_UNDER_PATH) ? readFileSync(REAL_UNDER_PATH) : null

const TIER_GLBS = {
  'l0.glb': buildIntegrationCarGlb({ tierLabel: 'L0', opaqueGlass: false, includeInterior: true }),
  'l1.glb': buildIntegrationCarGlb({ tierLabel: 'L1', opaqueGlass: false, includeInterior: true }),
  'l2.glb': buildIntegrationCarGlb({ tierLabel: 'L2', opaqueGlass: true, includeInterior: false }),
  'l3.glb': buildIntegrationCarGlb({ tierLabel: 'L3', opaqueGlass: true, includeInterior: false }),
  'l4.glb': buildIntegrationCarGlb({ tierLabel: 'L4', opaqueGlass: true, includeInterior: false }),
  'understructure.glb': realUnderBuf
    ? realUnderBuf.buffer.slice(realUnderBuf.byteOffset, realUnderBuf.byteOffset + realUnderBuf.byteLength)
    : buildSyntheticUnderstructureGlb(),
}

registerSculptedCar({
  ...VALOR_DUELIST_MANIFEST,
  id: HERO_MODEL_ID,
  assets: {
    near: { urls: [`sculpted/${HERO_MODEL_ID}/l0.glb`] },
    traffic: { urls: [`sculpted/${HERO_MODEL_ID}/l1.glb`] },
    understructure: { urls: [`sculpted/${HERO_MODEL_ID}/understructure.glb`] },
    coarse: [
      { urls: [`sculpted/${HERO_MODEL_ID}/l2.glb`] },
      { urls: [`sculpted/${HERO_MODEL_ID}/l3.glb`] },
      { urls: [`sculpted/${HERO_MODEL_ID}/l4.glb`] },
    ],
  },
})

const decodedL0 = await decodeSculptedGlb(TIER_GLBS['l0.glb'], {
  materials: VALOR_DUELIST_MANIFEST.materials,
  rig: VALOR_DUELIST_MANIFEST.rig,
  display: VALOR_DUELIST_MANIFEST.display,
  strictRig: true,
})
const paneGeometry = extractSculptedPaneGeometry(decodedL0)
assert.ok(paneGeometry.windshieldCornersMeters, 'measured 4-corner windshield aperture extracted from L0 GLB')

const decodedUnder = await decodeSculptedGlb(TIER_GLBS['understructure.glb'], {
  understructure: true,
  tierKind: 'coarse',
  strictRig: false,
})
assert.ok(decodedUnder.batches.some((b) => (b.understructureRanges?.length ?? 0) > 0), 'under-structure GLB carries reveal-zone ranges')

const mock = makeMockGpu()
const dummyBuf = mock.device.createBuffer({ label: 'dummy', size: 256 })
const dummyTex = mock.device.createTexture({ label: 'dummy', size: [1, 1] })
const origFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  const s = String(url)
  for (const [name, buf] of Object.entries(TIER_GLBS)) {
    if (s.endsWith(`/${name}`)) return { ok: true, status: 200, arrayBuffer: async () => buf.slice(0) }
  }
  return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
}

const deformMgr = new VehicleDeformation()
const restBox = sculptedCrashRestBox(VALOR_CAR.size)
const survivalEnv = computeOccupantSurvivalEnvelope({
  manifest: VALOR_DUELIST_MANIFEST,
  coarseSize: VALOR_CAR.size,
  per: restBox.per,
  low: restBox.low,
  fineSize: restBox.size,
})

let poleCrashGrid = null
let poleDeformState = null

try {
  const street = createHuskStreet(mock.device, [HERO_MODEL_ID], {
    indirect: false,
    warmShadows: true,
    warmVelocity: false,
    sculptedCars: [HERO_MODEL_ID],
  })
  await street.warm('rgba16float')
  await street.loadModel(HERO_MODEL_ID, ['unused.bin'])

  const makeView = (eye, target) => {
    const dx = target[0] - eye[0], dy = target[1] - eye[1], dz = target[2] - eye[2]
    const l = Math.hypot(dx, dy, dz) || 1
    const fwd = [dx / l, dy / l, dz / l]
    const rx = fwd[2], rz = -fwd[0]
    const rl = Math.hypot(rx, rz) || 1
    const right = [rx / rl, 0, rz / rl]
    const up = [
      right[1] * fwd[2] - right[2] * fwd[1],
      right[2] * fwd[0] - right[0] * fwd[2],
      right[0] * fwd[1] - right[1] * fwd[0],
    ]
    return { eye, forward: fwd, right, up, tanHalf: 0.58 }
  }

  const cockpitMock = {
    windshieldMask: null,
    windshieldShattered: false,
    setWindshieldMask(poly) { this.windshieldMask = poly },
    setWindshieldShattered(s) { this.windshieldShattered = s },
  }

  const fallbackPiece = { meshDrawn: false, deform: undefined }
  const buildCarPose = (overrides = {}) => {
    const st = lab.get(carId)
    const phys = readPhys(carId)
    const feet = VALOR_CAR.motor.feet
    const front = VALOR_CAR.motor.front
    const wheelHealth = [1, 1, 1, 1]
    const tirePressure = [1, 1, 1, 1]
    for (let fi = 0; fi < Math.min(4, feet.length); fi++) {
      const c = tireCornerIndex(fi, feet, front)
      wheelHealth[c] = phys.wheel_health[fi]
      tirePressure[c] = phys.tire_pressure[fi]
    }
    const detachedWheels = tireFootMaskToCornerMask(phys.detached_wheels, feet, front)
    const tireShredded = tireFootMaskToCornerMask(phys.tire_shredded, feet, front)
    const partMask = applyShreddedTiresToPartMask(
      computeSculptedHiddenMask({
        detached_panels: phys.detached_panels,
        detached_wheels: detachedWheels,
        glassCrack: fallbackPiece.deform?.glassCrack,
        shatteredGlass: overrides.shatteredGlass ?? 0,
      }).partMask,
      tireShredded,
    )
    return {
      key: carId,
      pos: st.pos,
      rot: st.rot,
      off: [initSpec.comX, initSpec.comY, initSpec.comZ],
      size: VALOR_CAR.size,
      hide: [fallbackPiece],
      lamps: [0, 0, 1.0, 1],
      partMask,
      panelHealth: phys.panel_health,
      detachedPanels: phys.detached_panels,
      wheelHealth,
      detachedWheels,
      tirePressure,
      tireShredded,
      hullCrush: phys.hull_crush,
      front,
      speedMps: Math.hypot(st.vel[0], st.vel[2]) * 0.1,
      grounded: st.feet > 0,
      ...overrides,
    }
  }

  const runFrame = (carPose, cam, extraInput = {}) => {
    mock.drawCalls.length = 0
    street.collectAll((id, out) => (id === HERO_MODEL_ID ? [carPose] : out), cam, 1280, 720)
    const ready = street.prepare({
      width: 1280, height: 720, format: 'rgba16float',
      view: cam, prevView: cam, prevAspect: 1280 / 720,
      ndcJitter: [0, 0], temporal: false, writeVelocity: false, cameraCut: false,
      sun: [0.3, 0.85, 0.4, 1], sunColour: [1, 0.96, 0.92, 1], ambient: [0.22, 0.25, 0.30, 1],
      tubeLights: dummyBuf, knobs: dummyBuf,
      world: { globals: dummyBuf, sunMap: dummyTex.createView(), localLights: dummyBuf },
      simTimeSec: 12.5,
      dtSec: DT,
      ...extraInput,
    })
    assert.equal(ready, true)
    street.record(mock.pass)
    street.recordGlass(mock.pass)
    street.recordAux(mock.pass)
    return mock.poseUploads.get(`sculpted-poses-${HERO_MODEL_ID}`)
  }

  // 2a. Intact baseline + #2160 wet reflections of repainted sculpted cars (both car.paint & setCarPaint).
  const intactPose = buildCarPose({ paint: { color: [0.88, 0.12, 0.08], finish: 0, metallic: 0.7, roughness: 0.2, coat: 1 } })
  const nearCam = makeView([intactPose.pos[0] + 65, intactPose.pos[1] + 18, intactPose.pos[2] + 42], intactPose.pos)
  const intactGpuPose = runFrame(intactPose, nearCam)
  assert.equal(fallbackPiece.meshDrawn, true, 'intact sculpted car hides voxel fallback piece')
  const reflFromCarPaint = []
  assert.equal(street.collectReflectionBodies(reflFromCarPaint, intactPose.pos), 1)
  assert.deepEqual(reflFromCarPaint[0].paint, [0.88, 0.12, 0.08], 'car.paint reflects live repaint color on wet asphalt (#2160)')
  assert.ok(Math.abs(intactGpuPose[SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET] - 0.88) < 1e-4, 'sculpted GPU pose carries matching paint override RGB')
  street.setCarPaint(carId, { color: [0.06, 0.82, 0.32], finish: 1, metallic: 0.2, roughness: 0.35, coat: 0.8 })
  const reflFromOverride = []
  street.collectReflectionBodies(reflFromOverride, intactPose.pos)
  assert.deepEqual(reflFromOverride[0].paint, [0.06, 0.82, 0.32], 'setCarPaint overrides wet reflection color cleanly')
  street.setCarPaint(carId, null)
  assert.equal(computeUnderstructureRevealMask({ panelHealth: intactPose.panelHealth, detachedPanels: 0, detachedWheels: 0 }), 0, 'intact under-structure reveal mask is 0')
  assert.equal(street.stats().understructureDraws, 0, 'intact sculpted car issues 0 under-structure draws')
  assert.equal(street.stats().detachedWheelDraws, 0, 'intact sculpted car issues 0 detached wheel draws')
  assert.equal(street.wheelSparks().length, 0, 'intact car emits 0 wheel sparks')
  // Intact 1st-person cockpit windshield projection.
  const seatEye = [intactPose.pos[0] - 2, intactPose.pos[1] + 4, intactPose.pos[2] - 3.5]
  const seatView = makeView(seatEye, [seatEye[0] + 50, seatEye[1], seatEye[2]])
  const intactCockpit = syncCockpitWindshieldDamage(cockpitMock, {
    inside: true,
    damage: { glassCrack: [0, 0, 0, 0], shatteredGlass: 0 },
    view: seatView,
    aspect: 16 / 9,
    pose: { at: [intactPose.pos[0], intactPose.pos[1] - initSpec.comY, intactPose.pos[2]], rot: intactPose.rot, size: VALOR_CAR.size, manifest: VALOR_DUELIST_MANIFEST, paneGeometry, originMode: 'bottom-center' },
  })
  assert.equal(intactCockpit.shattered, false)
  assert.equal(intactCockpit.maskApplied, true)
  assert.equal(cockpitMock.windshieldShattered, false)
  ok('intact baseline: 0 understructure reveals, 0 sparks, live cockpit rain mask & #2160 repainted wet reflections')

  // 2b. Phase A — High-speed Pole Impact on real core.wasm (ZERO hand-forged damage fields!).
  const feedRealPoleStruck = (told, bucket) => {
    for (const s of told.struck) {
      if (s.a !== carId && s.b !== carId) continue
      const st = lab.get(carId)
      const comW = rotate(st.rot, [initSpec.comX, initSpec.comY, initSpec.comZ])
      const desc = {
        pos: [st.pos[0] - comW[0], st.pos[1] - comW[1], st.pos[2] - comW[2]],
        rot: st.rot,
        cell: 1 / restBox.per,
        born: { com: [0, 0, 0], size: restBox.size },
        front: 0,
      }
      const nrm = s.a === carId ? [-s.way[0], -s.way[1], -s.way[2]] : s.way
      deformMgr.recordImpact(carId, desc, s.at, nrm, s.speed, s.push, survivalEnv.cabinBox)
      bucket.push({ s, pos: [...st.pos], rot: [...st.rot] })
    }
  }

  // Pass 1: single real left-of-center pole strike -> front bumper detaches, hood unlatches,
  // FL corner crushes harder than FR corner (asymmetric headlights), and windshield cracks (< 0.72)!
  lab.core.living_kick(carId, 390, 0, 0)
  const struckEvents = []
  for (let step = 0; step < 30; step++) {
    lab.drive(carId, 1.0, 0, 0)
    feedRealPoleStruck(lab.advance(), struckEvents)
  }
  assert.ok(struckEvents.length > 0, 'Valor Duelist physically struck the rigid vertical pole in core.wasm')
  const pass1Phys = readPhys(carId)
  assert.equal(pass1Phys.panel_health[SCULPTED_PANEL_INDEX.FRONT_BUMPER], 0, 'real pole strike detached front bumper in core.wasm')
  assert.ok((pass1Phys.detached_panels & (1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER)) !== 0, 'core.wasm set FRONT_BUMPER detached bit')
  assert.ok(pass1Phys.panel_health[SCULPTED_PANEL_INDEX.HOOD] > 0.05 && pass1Phys.panel_health[SCULPTED_PANEL_INDEX.HOOD] < 0.95, `real pole strike partially damaged & unlatched hood (health=${pass1Phys.panel_health[SCULPTED_PANEL_INDEX.HOOD].toFixed(2)})`)
  assert.ok(pass1Phys.hull_crush[3] > 0.5, `real pole strike crushed front nose hull (${pass1Phys.hull_crush[3].toFixed(2)} cells)`)
  const deform = deformMgr.get(carId)
  assert.ok(deform && deform.impactCount >= 1, 'VehicleDeformation recorded real core.wasm pole strike(s)')
  assert.ok(deform.cornerDamage[0] >= 0.72, `real left-of-center pole strike crushed FL corner (${deform.cornerDamage[0].toFixed(2)})`)
  assert.ok(deform.cornerDamage[1] < 0.45, `real left-of-center pole strike kept FR corner lighter (${deform.cornerDamage[1].toFixed(2)})`)
  assert.ok(deform.glassCrack[0] > 0.05 && deform.glassCrack[0] < SCULPTED_GLASS_SHATTER_THRESHOLD, `Pass 1 cracked windshield below shatter threshold (${deform.glassCrack[0].toFixed(2)})`)
  fallbackPiece.deform = deform

  // Pass 1 frame: hood bone 22 visibly unlatches & pitches, FL headlight dead while FR survives,
  // and cracked (< 0.72) windshield keeps 1st-person cockpit rain active with 0 shatter bursts!
  const burstCalls = []
  const crumbsMock = { burst: (...args) => burstCalls.push(args) }
  const pass1Pose = buildCarPose({ shatteredGlass: 0 })
  const poleCam = makeView([pass1Pose.pos[0] + 65, pass1Pose.pos[1] + 18, pass1Pose.pos[2] + 42], pass1Pose.pos)
  const pass1GpuPose = runFrame(pass1Pose, poleCam, { crumbs: crumbsMock })
  assert.equal(fallbackPiece.meshDrawn, true, 'pole-damaged car stays on sculpted mesh (zero voxel pop-back)')
  assert.equal(pass1GpuPose[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 0], 1, 'real FL pole hit shattered/killed FL headlight (lampDamage[0] == 1)')
  assert.ok(pass1GpuPose[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 1] < 0.45, `real FR headlight stays alive (lampDamage[1]=${pass1GpuPose[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 1].toFixed(2)})`)
  let hoodDiff = 0
  for (let k = 0; k < 16; k++) {
    hoodDiff = Math.max(hoodDiff, Math.abs(pass1GpuPose[SCULPTED_BONE.PANEL_HOOD * 16 + k] - pass1GpuPose[k]))
  }
  assert.ok(hoodDiff > 0.01, `hood bone 22 unlatched & pitched from real core.wasm panel_health (max mat diff=${hoodDiff.toFixed(4)})`)
  assert.equal(burstCalls.length, 0, 'cracked windshield (< 0.72) emits 0 shatter shard bursts')
  const crackedEval = evaluateVehicleGlassDamage({ glassCrack: deform.glassCrack }, pass1Phys.detached_panels, 0)
  assert.equal(crackedEval.windshieldShattered, false)
  syncCockpitWindshieldDamage(cockpitMock, { inside: true, damage: crackedEval })
  assert.equal(cockpitMock.windshieldShattered, false, 'cracked windshield (< 0.72) keeps cockpit rain active')

  // Pass 2: follow-through real pole strike in core.wasm -> windshield crosses 0.72 shatter threshold,
  // emitting single-fire shard bursts, disabling cockpit rain, revealing under-structure & reaching engine fire!
  lab.core.living_place(carId, 650, PAD_Y + 7.5, POLE_Z, 0, 0, 0, 1)
  for (let i = 0; i < 6; i++) lab.advance()
  lab.core.living_kick(carId, 440, 0, 0)
  for (let step = 0; step < 28; step++) {
    lab.drive(carId, 1.0, 0, 0)
    feedRealPoleStruck(lab.advance(), struckEvents)
  }
  const pass2Phys = readPhys(carId)
  assert.ok(deform.glassCrack[0] >= SCULPTED_GLASS_SHATTER_THRESHOLD, `Pass 2 naturally shattered windshield in real core.wasm (${deform.glassCrack[0].toFixed(2)} >= ${SCULPTED_GLASS_SHATTER_THRESHOLD})`)
  assert.ok(deform.health <= 0.25, `Pass 2 reduced vehicle health to fire stage (${deform.health.toFixed(2)})`)
  poleDeformState = deform

  // Build real core.wasm 3D crash field and prove 0.0 mm occupant cabin intrusion via verifyCabinCoherence!
  const builtField = buildCrashField(deform, false)
  assert.ok(builtField && builtField.view.length > 0, 'real core.wasm buildCrashField succeeded on pole impact')
  poleCrashGrid = { dims: [...builtField.dims], texel: builtField.texel, f16: builtField.view.slice() }
  const coherenceImpacts = []
  for (let i = 0; i < deform.impactCount; i++) {
    const o = i * 8
    coherenceImpacts.push({
      point: [deform.impacts[o], deform.impacts[o + 1], deform.impacts[o + 2]],
      inward: [deform.impacts[o + 3], deform.impacts[o + 4], deform.impacts[o + 5]],
      closingSpeed: deform.impacts[o + 6],
      impulse: deform.impacts[o + 7],
    })
  }
  const cabinReport = verifyCabinCoherence(
    lab.core,
    survivalEnv.cabinBox,
    coherenceImpacts,
    survivalEnv.referencePoints.map((rp) => ({ name: rp.name, fine: rp.fine, role: 'interior' })),
    { coarseSize: VALOR_CAR.size, per: restBox.per, scaleFit: VALOR_DUELIST_MANIFEST },
  )
  assert.equal(cabinReport.ok, true, `occupant survival envelope must stay coherent (failed: ${cabinReport.failedPoints.map((p) => p.name).join(',')})`)
  assert.equal(cabinReport.maxInteriorDisplacementMm, 0, `occupant cabin intrusion must be 0.0 mm, got ${cabinReport.maxInteriorDisplacementMm}`)
  assert.equal(cabinReport.maxGridExteriorIntrusionMm, 0, `whole-grid exterior intrusion into survival box must be 0.0 mm, got ${cabinReport.maxGridExteriorIntrusionMm}`)
  assert.ok(cabinReport.maxGridDisplacementMm > 40, `pole impact crushed nose > 40 mm (${cabinReport.maxGridDisplacementMm.toFixed(1)} mm)`)

  const poleShatterEval = evaluateVehicleGlassDamage({ glassCrack: deform.glassCrack }, pass2Phys.detached_panels, 0)
  assert.equal(poleShatterEval.windshieldShattered, true)
  const polePose = buildCarPose({ shatteredGlass: poleShatterEval.shatteredZoneMask })
  const poleCam2 = makeView([polePose.pos[0] + 65, polePose.pos[1] + 18, polePose.pos[2] + 42], polePose.pos)
  runFrame(polePose, poleCam2, { crumbs: crumbsMock })
  assert.equal(fallbackPiece.meshDrawn, true, 'Pass 2 pole-damaged car stays on sculpted mesh (zero voxel pop-back)')
  // Single-fire shard burst on shatter, 0 duplicate bursts on next frame!
  const shardsFrame1 = burstCalls.length
  assert.ok(shardsFrame1 >= 2, `windshield shatter emitted primary + dice shard bursts (${shardsFrame1} calls)`)
  runFrame(polePose, poleCam2, { crumbs: crumbsMock })
  assert.equal(burstCalls.length, shardsFrame1, 'next frame emits 0 duplicate glass shatter bursts')
  // Ceramic-frit rim stays visible while clear windshield pane is skipped!
  const clearWindshieldHidden = computeSculptedHiddenMask({ glassCrack: deform.glassCrack, detached_panels: pass2Phys.detached_panels })
  assert.ok((clearWindshieldHidden.hiddenPaneMask & (1 << SCULPTED_PANE_ID.WINDSHIELD)) !== 0)
  assert.equal((clearWindshieldHidden.partMask >>> SCULPTED_PART_ID.BODY) & 1, 1, 'opaque body / ceramic-frit rim stays visible')
  // Live cockpit rain-clip disables immediately on windshield shatter!
  const shatteredCockpit = syncCockpitWindshieldDamage(cockpitMock, { inside: true, damage: poleShatterEval })
  assert.equal(shatteredCockpit.shattered, true)
  assert.equal(cockpitMock.windshieldShattered, true, 'shattered windshield disables 1st-person cockpit rain mask')

  // Under-structure reveal (`front`), shared crashGrid mode, and radiator steam -> smoke -> fire anchors.
  const underMask = computeUnderstructureRevealMask({
    panelHealth: pass2Phys.panel_health,
    detachedPanels: pass2Phys.detached_panels,
    hoodDamage: deform.hoodDamage,
    hullCrush: pass2Phys.hull_crush,
    front: 0,
    deform,
  })
  assert.ok((underMask & UNDERSTRUCTURE_REVEAL_BIT.FRONT) !== 0, 'under-structure reveals front/engine-bay zone on pole impact')
  assert.equal(underMask & UNDERSTRUCTURE_REVEAL_BIT.REAR, 0, 'undamaged rear zone stays culled')
  const synthUnderDecoded = await decodeSculptedGlb(buildSyntheticUnderstructureGlb(), { understructure: true, tierKind: 'coarse', strictRig: false })
  assert.ok(synthUnderDecoded.understructureAnchors?.radiatorAnchor && synthUnderDecoded.understructureAnchors?.engineBaySteamAnchor)
  assert.ok((street.stats().understructureDraws ?? 0) > 0, `pole crash revealed mechanical under-structure draws (${street.stats().understructureDraws})`)
  assert.ok((street.stats().damagedDraws ?? 0) > 0, `pole crash routed through damaged crashGrid pipeline (${street.stats().damagedDraws} draws)`)
  assert.equal(resolveUnderstructurePipelineMode(underMask, true), 'crash_deformed', 'under-structure deforms with shared crashGrid')
  const underAnchors = street.understructureAnchorsFor?.(HERO_MODEL_ID) ?? null
  const fireAnchors = computeUnderstructureEffectAnchors({
    manifest: VALOR_DUELIST_MANIFEST,
    scaleFit: VALOR_DUELIST_MANIFEST,
    anchors: underAnchors,
    pose: { pos: polePose.pos, rot: polePose.rot, size: VALOR_CAR.size, off: polePose.off },
    hoodDamage: deform.hoodDamage,
    health: deform.health,
    crashGrid: cabinReport.grid,
    coarseSize: VALOR_CAR.size,
    per: restBox.per,
  })
  assert.equal(fireAnchors.active, true)
  assert.equal(fireAnchors.stage, 'fire', `heavy pole crash reaches engine-bay fire stage (got ${fireAnchors.stage}, level=${fireAnchors.level.toFixed(2)})`)
  assert.ok(Math.abs(Math.hypot(fireAnchors.outDir[0], fireAnchors.outDir[2]) - 1) < 1e-5, 'outDir is unit horizontal vector')
  assert.ok(fireAnchors.primaryEmitWorld.every(Number.isFinite))
  const steamAnchors = computeUnderstructureEffectAnchors({
    manifest: VALOR_DUELIST_MANIFEST,
    scaleFit: VALOR_DUELIST_MANIFEST,
    anchors: underAnchors,
    pose: { pos: polePose.pos, rot: polePose.rot, size: VALOR_CAR.size, off: polePose.off },
    hoodDamage: 0.38,
    health: 0.85,
  })
  assert.equal(steamAnchors.stage, 'steam', 'moderate hood damage starts at radiator steam stage')
  ok(`real core.wasm pole-impact hero (0 hand-forged fields): hood unlatch, bumper detach, asymmetric headlight, 0.0 mm cabin intrusion (${cabinReport.maxGridDisplacementMm.toFixed(1)} mm nose crush), windshield crack->shatter & understructure steam->fire`)

  // 2c. Phase B — Real shoot-to-flat -> live wheels.ts ground-contact proof (M1) -> drive-to-shred bare rim ->
  // real core.wasm lateral wheel shear-off + moving->lying->repair orphanLive->despawn lifecycle (M6)!
  const wheelSys = await createWheels(mock.device, 'rgba16float', dummyBuf, undefined, { defer: true })
  const measureFlGroundContactCm = (id, curLab, curSpec) => {
    const st = curLab.get(id)
    const phys = readPhys(id)
    for (let k = 0; k < 40; k++) {
      wheelSys.step(0.016, [{
        id,
        pos: st.pos,
        rot: st.rot,
        low: [0, 0, 0],
        bornLow: [0, 0, 0],
        bornCom: [curSpec.comX, curSpec.comY, curSpec.comZ],
        size: VALOR_CAR.size,
        front: VALOR_CAR.motor.front,
        feet: VALOR_CAR.motor.feet,
        steer: st.steerRad,
        tirePressure: phys.tire_pressure,
        tireShredded: phys.tire_shredded,
        hidden: true,
      }], () => PAD_Y)
    }
    const flState = wheelSys.state.get(id).wheels[0]
    const flBotOff = rotate(st.rot, [15.54 - (curSpec.comX - VALOR_CAR.size[0] / 2), -curSpec.comY, -8.13 - (curSpec.comZ - VALOR_CAR.size[2] / 2)])
    const rawBotCells = st.pos[1] + flBotOff[1] - PAD_Y + flState.susp
    const shredded = (phys.tire_shredded & 1) !== 0
    // Flat tire contact patch lifts +0.85 cells in vehicleDamageTireSquash; shredded hides tire exposing rim minY = 0.919 cells!
    const contactCells = shredded ? rawBotCells + 0.919 : rawBotCells + (1 - phys.tire_pressure[0]) * 0.85
    return { susp: flState.susp, tireDropCells: flState.tireDropCells, surfaceCm: contactCells * 10 }
  }

  // Move car onto clear road ahead of pole for tire-shooting, M1 ground contact & driving-to-shred proof.
  lab.core.living_repair(carId)
  lab.core.living_place(carId, 1200, PAD_Y + 8, POLE_Z, 0, 0, 0, 1)
  lab.settle(carId, 0.8)
  const intactContact = measureFlGroundContactCm(carId, lab, initSpec)
  const stBeforeShot = lab.get(carId)
  const flFootIdx = findCornerFoot(VALOR_CAR.motor, 0)
  const flFoot = VALOR_CAR.motor.feet[flFootIdx]
  const flHubOff = rotate(stBeforeShot.rot, [flFoot.at[0] - initSpec.comX, flFoot.at[1] - initSpec.comY, flFoot.at[2] - initSpec.comZ])
  const flHubWorld = [stBeforeShot.pos[0] + flHubOff[0], stBeforeShot.pos[1] + flHubOff[1], stBeforeShot.pos[2] + flHubOff[2]]
  const rOuter = Math.max(1.8, Math.min(6.0, flFoot.reach * 0.6))
  let deflateSfxCount = 0
  let deflatePuffCount = 0
  const shotHit = handleVehicleBulletTireHit(
    {
      pos: stBeforeShot.pos,
      rot: stBeforeShot.rot,
      com: [initSpec.comX, initSpec.comY, initSpec.comZ],
      front: VALOR_CAR.motor.front,
      feet: VALOR_CAR.motor.feet,
      steerRad: stBeforeShot.steerRad,
    },
    carId,
    [flHubWorld[0] + rOuter * 0.78, flHubWorld[1], flHubWorld[2] - 0.4],
    {
      punctureTire: (bodyId, fi) => lab.core.living_puncture_tire(bodyId, fi) === 1,
      playTireDeflate: () => { deflateSfxCount++ },
      emitAirPuff: () => { deflatePuffCount++ },
    },
  )
  assert.ok(shotHit && shotHit.corner === 0, 'bullet punctured FL rubber tire annulus')
  assert.equal(deflateSfxCount, 1)
  assert.equal(deflatePuffCount, 1)

  // Step ~1.2 s so FL tire deflates 1.0 -> 0.0 and car visibly tilts toward FL!
  for (let i = 0; i < 90; i++) lab.step(carId, 0, 0, 0)
  const flatPhys = readPhys(carId)
  assert.ok(flatPhys.tire_pressure[flFootIdx] < 0.05, `shot FL tire deflated to flat (pressure=${flatPhys.tire_pressure[flFootIdx].toFixed(3)})`)
  const flatContact = measureFlGroundContactCm(carId, lab, initSpec)
  assert.ok(flatContact.tireDropCells >= 0.80, `wheels.ts applied flat tire drop (${flatContact.tireDropCells.toFixed(3)} cells)`)
  assert.ok(
    Math.abs(flatContact.surfaceCm - intactContact.surfaceCm) < 1.5,
    `M1: flat FL tire stays flush with asphalt (intact=${intactContact.surfaceCm.toFixed(2)} cm, flat=${flatContact.surfaceCm.toFixed(2)} cm; was +9 cm float before fix)`,
  )
  const flatPose = buildCarPose({ shatteredGlass: poleShatterEval.shatteredZoneMask })
  const flatGpuPose = runFrame(flatPose, makeView([flatPose.pos[0] + 65, flatPose.pos[1] + 18, flatPose.pos[2] + 42], flatPose.pos), { wheels: wheelSys.state })
  assert.ok(flatGpuPose[SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET + 0] >= 0.95 && flatGpuPose[SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET + 0] <= 1.01, `flat FL tireDamage scalar=${flatGpuPose[SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET + 0].toFixed(3)}`)
  assert.equal(flatGpuPose[SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET + 1], 0, 'intact FR tire stays 0')

  // Drive > 30 km/h on flat FL tire until rubber shreds off onto bare alloy rim (~4-7 s)!
  for (let i = 0; i < 520; i++) {
    lab.step(carId, 1.0, 0.22, 0)
    if ((readPhys(carId).tire_shredded & (1 << flFootIdx)) !== 0) break
  }
  const shredPhys = readPhys(carId)
  assert.ok((shredPhys.tire_shredded & (1 << flFootIdx)) !== 0, 'driving on flat FL tire shredded rubber in core.wasm')
  for (let i = 0; i < 90; i++) lab.step(carId, 0, 0, 0)
  const shredContact = measureFlGroundContactCm(carId, lab, initSpec)
  assert.ok(shredContact.tireDropCells >= 0.80, `wheels.ts applied shredded rim drop (${shredContact.tireDropCells.toFixed(3)} cells)`)
  assert.ok(
    Math.abs(shredContact.surfaceCm - intactContact.surfaceCm) < 1.5,
    `M1: shredded FL alloy rim stays flush with asphalt (intact=${intactContact.surfaceCm.toFixed(2)} cm, rim=${shredContact.surfaceCm.toFixed(2)} cm; was +12 cm float before fix)`,
  )

  // Real core.wasm lateral wheel shear-off (M6): slam FR wheel into a rigid wheel-height bollard to shear off a REAL
  // detached wheel rigid body (`detached_wheels === 1 << 1`) and track it through moving -> lying -> repair -> despawn!
  // (0.6 m high, under the car's middle: what stands as high as that pushes the whole side and not the wheel, #2677.)
  const shearLab = createLab(wasmModule, [
    ...WIDE_PAD,
    [620 + 35, 620 + 43, PAD_Y, PAD_Y + 6, POLE_Z + 22, POLE_Z + 28, 2],
  ])
  const shearId = shearLab.spawn(VALOR_CAR, [620, PAD_Y + 4, POLE_Z])
  shearLab.settle(shearId, 0.5)
  const shearSpec = shearLab.spec(shearId)
  shearLab.core.living_kick(shearId, 0, 0, 720)
  const realBornById = new Map()
  for (let i = 0; i < 40; i++) {
    const told = shearLab.advance()
    for (const b of told.born) {
      if (b.id !== shearId) realBornById.set(b.id, b)
    }
    const nCheck = shearLab.core.living_damage_get(shearId)
    const pCheck = unpackPhysicalDamage(new Uint32Array(shearLab.core.memory.buffer, shearLab.core.living_damage_ptr(), nCheck).slice())
    if (pCheck.detached_wheels !== 0 && realBornById.size > 0) break
  }
  const readShearPhys = () => {
    const n = shearLab.core.living_damage_get(shearId)
    return unpackPhysicalDamage(new Uint32Array(shearLab.core.memory.buffer, shearLab.core.living_damage_ptr(), n).slice())
  }
  const shearPhys = readShearPhys()
  const shearDetachedCornerMask = tireFootMaskToCornerMask(shearPhys.detached_wheels, VALOR_CAR.motor.feet, VALOR_CAR.motor.front)
  assert.equal(shearDetachedCornerMask, 1 << 1, `real core.wasm bollard impact sheared off FR wheel (mask=${shearDetachedCornerMask})`)
  assert.ok(realBornById.size > 0, 'real core.wasm spawned detached tumbling debris bodies including wheel')
  const realDetachedPieces = []
  const realLiveById = new Map()
  for (const [bid, born] of realBornById) {
    const stB = shearLab.get(bid)
    if (!stB) continue
    const piece = { born: { id: bid, size: born.size }, pos: stB.pos, rot: stB.rot, meshDrawn: false }
    realDetachedPieces.push(piece)
    realLiveById.set(bid, piece)
  }
  assert.ok(realDetachedPieces.length > 0, 'real detached bodies have live core poses')

  // Build combined pose from real `shearLab` car + real shredded FL tire (from `lab`) + real pole deform:
  // FR wheel is genuinely sheared off by `core.wasm`, FL tire is genuinely shredded by `core.wasm`, RL is buckled!
  const shearSt = shearLab.get(shearId)
  const combinedPose = {
    key: shearId,
    pos: shearSt.pos,
    rot: shearSt.rot,
    off: [shearSpec.comX, shearSpec.comY, shearSpec.comZ],
    size: VALOR_CAR.size,
    hide: [fallbackPiece],
    lamps: [0, 0, 1.0, 1],
    partMask: applyShreddedTiresToPartMask(
      computeSculptedHiddenMask({
        detached_panels: pass2Phys.detached_panels,
        detached_wheels: shearDetachedCornerMask,
        glassCrack: deform.glassCrack,
        shatteredGlass: poleShatterEval.shatteredZoneMask,
      }).partMask,
      1 << 0,
    ),
    panelHealth: pass2Phys.panel_health,
    detachedPanels: pass2Phys.detached_panels,
    wheelHealth: [1.0, 0.0, 0.25, 1.0],
    detachedWheels: shearDetachedCornerMask,
    tirePressure: [0.0, 1.0, 1.0, 1.0],
    tireShredded: 1 << 0,
    hullCrush: pass2Phys.hull_crush,
    front: VALOR_CAR.motor.front,
    speedMps: 18.0,
    grounded: true,
  }
  assert.equal((combinedPose.partMask >>> SCULPTED_PART_ID.TIRE_FL) & 1, 0, 'shredded FL hides TIRE_FL rubber')
  assert.equal((combinedPose.partMask >>> SCULPTED_PART_ID.WHEEL_FL) & 1, 1, 'shredded FL keeps WHEEL_FL forged rim visible')
  const combinedCam = makeView([combinedPose.pos[0] + 50, combinedPose.pos[1] + 18, combinedPose.pos[2] + 32], combinedPose.pos)
  const combinedGpuPose = runFrame(combinedPose, combinedCam, {
    detachedPieces: realDetachedPieces,
    livePieceById: (bid) => realLiveById.get(bid),
  })
  assert.equal(combinedGpuPose[SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET + 0], TIRE_SCALAR_SHREDDED, 'shredded FL writes TIRE_SCALAR_SHREDDED=2.0 to GPU')
  const claimedWheelPiece = realDetachedPieces.find((p) => p.meshDrawn)
  assert.ok(claimedWheelPiece, 'DetachedWheelTracker matched & suppressed real core.wasm detached FR wheel body')
  assert.ok((street.stats().detachedWheelDraws ?? 0) > 0, `detached rolling FR GLB wheel emitted solid draws (${street.stats().detachedWheelDraws})`)
  // Detached FR keeps caliper (bone 5) & brake rotor (bone 17) mounted while zeroing FR_Roll (bone 6).
  const boneNorm = (buf, b) => {
    let s = 0
    for (let k = 0; k < 16; k++) s += Math.abs(buf[b * 16 + k])
    return s
  }
  assert.ok(boneNorm(combinedGpuPose, SCULPTED_BONE.WHEEL_FR) > 0.5, 'detached FR caliper (bone 5) remains mounted')
  assert.equal(boneNorm(combinedGpuPose, SCULPTED_BONE.WHEEL_FR_ROLL), 0, 'detached FR_Roll (bone 6) zeroed on car body')
  assert.ok(boneNorm(combinedGpuPose, SCULPTED_BONE.ROTOR_FR) > 0.5, 'detached FR_Rotor (bone 17) remains mounted')
  // Wheel sparks emitted for shredded FL bare rim + detached FR hub + buckled RL wheel!
  const sparksMoving = street.wheelSparks()
  const sparkCorners = new Set(sparksMoving.map((s) => s.cornerIdx))
  assert.ok(sparkCorners.has(0), 'shredded FL bare rim emits asphalt sparks')
  assert.ok(sparkCorners.has(1), 'detached FR hub emits asphalt sparks')
  assert.ok(sparkCorners.has(2), 'buckled RL wheel emits asphalt sparks')
  // Stationary car emits 0 sparks.
  runFrame({ ...combinedPose, speedMps: 0 }, combinedCam, {
    detachedPieces: realDetachedPieces,
    livePieceById: (bid) => realLiveById.get(bid),
  })
  assert.equal(street.wheelSparks().length, 0, 'stopped car emits 0 wheel/rim sparks')
  // M6 resting-wheel transition (`moving -> lying`): piece leaves `detachedPieces` (`ph.moving`) while remaining
  // reachable via `livePieceById` (`ph.getLying`) — MUST keep `meshDrawn === true` and `detachedWheelDraws > 0`!
  runFrame(combinedPose, combinedCam, {
    detachedPieces: undefined,
    livePieceById: (bid) => realLiveById.get(bid),
  })
  assert.equal(claimedWheelPiece.meshDrawn, true, 'M6: resting detached wheel in lying keeps voxel mesh suppressed')
  assert.ok((street.stats().detachedWheelDraws ?? 0) > 0, 'M6: resting detached wheel continues rendering as sculpted GLB')
  // Cascade 0 shadows cast detached rolling FR wheel too!
  const castsShadow = street.castShadows({
    uniformBuffer: dummyBuf,
    stats: () => ({
      sunDir: [0.3, 0.85, 0.4],
      snappedOrigins: [[combinedPose.pos[0], combinedPose.pos[1], combinedPose.pos[2]], [combinedPose.pos[0], combinedPose.pos[1], combinedPose.pos[2]]],
      cascadeRadii: [200, 600],
      cascade0Alone: 180,
    }),
  })
  assert.equal(castsShadow, true)
  const preShadowDraws = mock.drawCalls.length
  street.recordShadow(mock.pass, 0)
  assert.ok(mock.drawCalls.length > preShadowDraws, 'pole-damaged car + detached rolling wheel cast Cascade 0 shadows')
  ok(`shot FL tire -> flat/shredded flush on asphalt (M1: delta ${(flatContact.surfaceCm - intactContact.surfaceCm).toFixed(2)}/${(shredContact.surfaceCm - intactContact.surfaceCm).toFixed(2)} cm) + real core.wasm wheel shear-off & moving->lying GLB retention (M6)`)

  // 2d. Phase C — 5-Tier LOD sweep explicitly verifying `byLevel` selects L0 -> L1 -> L2 -> L3 -> L4 -> L0 (M4)
  // while preserving all damage with zero regrowth & zero voxel pop-back!
  const lodSweep = [
    { dist: 50, tier: 0, expectByLevel: [1, 0, 0, 0, 0] },
    { dist: 130, tier: 1, expectByLevel: [0, 1, 0, 0, 0] },
    { dist: 320, tier: 2, expectByLevel: [0, 0, 1, 0, 0] },
    { dist: 950, tier: 3, expectByLevel: [0, 0, 0, 1, 0] },
    { dist: 2800, tier: 4, expectByLevel: [0, 0, 0, 0, 1] },
    { dist: 50, tier: 0, expectByLevel: [1, 0, 0, 0, 0] },
  ]
  for (const { dist, tier, expectByLevel } of lodSweep) {
    const lodCam = makeView([combinedPose.pos[0] + dist, combinedPose.pos[1] + 15, combinedPose.pos[2]], combinedPose.pos)
    const lodGpuPose = runFrame(combinedPose, lodCam, {
      detachedPieces: undefined,
      livePieceById: (bid) => realLiveById.get(bid),
    })
    assert.deepEqual(
      [...street.stats().byLevel],
      expectByLevel,
      `M4: LOD dist=${dist} selected exact tier L${tier} (byLevel=${JSON.stringify(street.stats().byLevel)})`,
    )
    assert.equal(fallbackPiece.meshDrawn, true, `LOD L${tier}: zero voxel pop-back`)
    assert.equal(lodGpuPose[SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET + 0], TIRE_SCALAR_SHREDDED, `LOD L${tier}: shredded FL scalar preserved`)
    assert.equal(lodGpuPose[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 0], 1, `LOD L${tier}: shattered FL lamp preserved (damage=1)`)
    assert.ok(lodGpuPose[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 1] < 0.45, `LOD L${tier}: surviving FR lamp preserved`)
    assert.equal(boneNorm(lodGpuPose, SCULPTED_BONE.WHEEL_FR_ROLL), 0, `LOD L${tier}: detached FR wheel has zero regrowth`)
  }
  ok('5-tier LOD sweep explicitly verified byLevel [L0 -> L1 -> L2 -> L3 -> L4 -> L0] (M4) with zero damage regrowth')

  // 2e. Phase D — Full repair restores 100% intact car while keeping any still-live loose wheel orphaned as GLB
  // (M6: zero voxel pop-back on repair!), then cleanly retiring once despawned!
  lab.core.living_repair(carId)
  shearLab.core.living_repair(shearId)
  deformMgr.repairVehicle(carId)
  fallbackPiece.deform = undefined
  street.repairSculptedVehicle(shearId)
  const repairedPhys = readPhys(carId)
  const repairedShearPhys = readShearPhys()
  assert.deepEqual([...repairedPhys.panel_health], [1, 1, 1, 1, 1, 1])
  assert.deepEqual([...repairedPhys.tire_pressure], [1, 1, 1, 1])
  assert.equal(repairedPhys.tire_shredded, 0)
  assert.equal(repairedPhys.detached_panels, 0)
  assert.equal(repairedShearPhys.detached_wheels, 0)
  const repairedPose = {
    ...buildCarPose({ shatteredGlass: 0 }),
    key: shearId,
    pos: shearLab.get(shearId).pos,
    rot: shearLab.get(shearId).rot,
    detachedWheels: 0,
    wheelHealth: [1, 1, 1, 1],
    tirePressure: [1, 1, 1, 1],
    tireShredded: 0,
    partMask: HERO_ALL_PARTS,
    panelHealth: [1, 1, 1, 1, 1, 1],
    detachedPanels: 0,
    hullCrush: [0, 0, 0, 0, 0, 0],
  }
  // While the old loose wheel rigid body is still lying on the road after repair, it MUST stay sculpted (meshDrawn=true, no voxel flash)!
  const repairedWhileOrphanLive = runFrame(repairedPose, combinedCam, {
    detachedPieces: undefined,
    livePieceById: (bid) => realLiveById.get(bid),
  })
  assert.equal(claimedWheelPiece.meshDrawn, true, 'M6: post-repair still-live orphaned wheel stays sculpted (zero voxel pop-back)')
  assert.ok((street.stats().detachedWheelDraws ?? 0) > 0, 'M6: orphaned wheel continues GLB rendering until despawned')
  assert.ok(boneNorm(repairedWhileOrphanLive, SCULPTED_BONE.WHEEL_FR_ROLL) > 0.5, 'repaired car regains its own FR_Roll wheel immediately')
  // Once the loose wheel despawns from both moving and lying, orphaned tracking retires cleanly to 0 draws!
  realLiveById.clear()
  const repairedGpuPose = runFrame(repairedPose, combinedCam, {
    detachedPieces: undefined,
    livePieceById: (bid) => realLiveById.get(bid),
  })
  assert.equal(fallbackPiece.meshDrawn, true, 'repaired sculpted car stays on mesh with zero voxel pop-back')
  assert.equal(repairedGpuPose[SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET + 0], 0)
  assert.equal(repairedGpuPose[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 0], 0, 'repaired FL lamp damage restored to 0')
  assert.equal(street.wheelSparks().length, 0)
  assert.equal(street.stats().understructureDraws, 0, 'repaired car restores 0 under-structure draws')
  assert.equal(street.stats().detachedWheelDraws, 0, 'despawned orphaned wheel retires cleanly to 0 detached wheel draws')
  assert.equal(computeUnderstructureRevealMask({ panelHealth: repairedPose.panelHealth, detachedPanels: 0, detachedWheels: 0 }), 0)
  const repairedCockpit = syncCockpitWindshieldDamage(cockpitMock, { inside: true, damage: { glassCrack: [0, 0, 0, 0], shatteredGlass: 0 } })
  assert.equal(repairedCockpit.shattered, false)
  assert.equal(cockpitMock.windshieldShattered, false, 'repair restores 1st-person cockpit windshield rain')
  ok('full repair restored 100% intact car, kept orphaned detached wheel sculpted until despawn (M6) & 0 voxel pop-back')

  street.unload()
} finally {
  globalThis.fetch = origFetch
}

// ── 3. Vehicle-agnostic second sculpted vehicle verification ─────────────────
{
  const secondManifest = {
    ...VALOR_DUELIST_MANIFEST,
    id: 'test_w4_agnostic_gt',
    lengthMm: 4320,
    authoredLengthMeters: 4.24,
    wheelbaseMeters: 2.62,
    cabin: { seatOffsetMeters: [-0.28, 0.34, -0.36], floorYMeters: 0.28, ceilHeightCells: 9.2, halfWidthCells: 2.8 },
    door: { defaultOpenDegrees: 54, sillMeters: 0.30, topMeters: 0.90, handleInsetMeters: 0.08, exteriorOffsetMeters: 0.08 },
    paintFallbackRgb: [0.65, 0.14, 0.12],
  }
  const env2 = computeOccupantSurvivalEnvelope({ manifest: secondManifest, coarseSize: [43, 13, 19], per: 4 })
  assert.ok(env2.cabinBox.max[0] > env2.cabinBox.min[0] && env2.referencePoints.length >= 6)
  const buf = new Float32Array(SCULPTED_POSE_WORDS)
  const packed = packTireDamageScalars(buf, 0, [0.4, 1.0, 0.0, 1.0], 1 << 2)
  assert.ok(Math.abs(packed[0] - 0.6) < 1e-6 && packed[1] === 0 && packed[2] === TIRE_SCALAR_SHREDDED && packed[3] === 0)
  const anchors2 = computeUnderstructureEffectAnchors({
    manifest: secondManifest,
    scaleFit: secondManifest,
    pose: { pos: [100, 10, 200], rot: [0, 0, 0, 1], size: [43, 13, 19], off: [21.5, 0, 9.5] },
    hoodDamage: 0.60,
    health: 0.45,
  })
  assert.equal(anchors2.radiatorSource, 'fallback')
  assert.equal(anchors2.stage, 'smoke')
  ok('vehicle-agnostic second sculpted vehicle manifest verified (envelope, tire scalars, fallback anchors)')
}

// ── 4. Real Dawn WebGPU Verification (--gpu) ─────────────────────────────────
if (RUN_GPU) {
  const { start } = await import('./kit.mjs')
  const { url, page: open, check, finish } = await start()
  try {
    const page = await open()
    const harnessUrl = `${url}/sculpted-car-integration-gpu.html`
    await page.route(harnessUrl, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><title>Sculpted Car Wave 4 Integration GPU Proof</title>',
    }))
    // Serve our synthetic 5-tier + understructure GLBs to the browser for real Dawn render passes (M3)!
    const gpuGlbBodies = Object.fromEntries(
      Object.entries(TIER_GLBS).map(([name, ab]) => [name, Buffer.from(ab)]),
    )
    await page.route('**/sculpted/test_w4_gpu_render/*.glb', (route) => {
      const file = route.request().url().split('/').pop()
      const body = file ? gpuGlbBodies[file] : undefined
      if (!body) return route.fulfill({ status: 404, body: '' })
      return route.fulfill({
        contentType: 'model/gltf-binary',
        headers: { 'Cross-Origin-Resource-Policy': 'same-origin' },
        body,
      })
    })
    await page.goto(harnessUrl)

    // Serialize real core.wasm pole-impact crash grid (already f16) & impacts into the browser page!
    assert.ok(poleCrashGrid && poleDeformState)
    const crashPayload = {
      dims: [...poleCrashGrid.dims],
      texel: poleCrashGrid.texel,
      f16: Array.from(poleCrashGrid.f16),
      coarseSize: [...VALOR_CAR.size],
      per: restBox.per,
      cabinBox: survivalEnv.cabinBox,
    }

    const report = await page.evaluate(async ({ crash }) => {
      const [
        { openGpu, DEPTH },
        { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL },
        { SCULPTED_CRASH_META_WGSL, SCULPTED_POSE_WGSL },
        { VEHICLE_DAMAGE_VERTEX_WGSL },
        { SCULPTED_CRASH_META_WORDS },
        { SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS },
        { registerSculptedCar, sculptedCarFit, VALOR_DUELIST_MANIFEST },
        { createHuskStreet },
        { VehicleDeformation },
        { useFineCore },
        { computeSculptedHiddenMask, SCULPTED_PANEL_INDEX, sculptedCrashRestBox },
        { GLOBALS_BYTES, VELOCITY_FORMAT, VIS_NORMAL_FORMAT },
        { LIGHTS_BYTES },
        { TUBE_LIGHTS_BYTES },
        { WORKBENCH_KNOBS_BYTES },
      ] = await Promise.all([
        import('/probe/gpu.ts'),
        import('/page/sculpted-car-shader.ts'),
        import('/page/vehicle-pbr-compose.ts'),
        import('/page/vehicle-damage-wgsl.ts'),
        import('/page/vehicle-damage-bridge.ts'),
        import('/page/sculpted-car-rig.ts'),
        import('/page/sculpted-car-manifest.ts'),
        import('/page/husk-street.ts'),
        import('/page/crash-field.ts'),
        import('/page/fine-core.ts'),
        import('/page/vehicle-damage-map.ts'),
        import('/page/march.ts'),
        import('/page/lights.ts'),
        import('/page/tube-lights.ts'),
        import('/page/workbench-knobs.ts'),
      ])

      const wasmResp = await fetch('/page/core.wasm')
      if (!wasmResp.ok) throw new Error(`HTTP ${wasmResp.status} fetching /page/core.wasm`)
      const browserCore = (await WebAssembly.instantiate(await wasmResp.arrayBuffer(), {})).instance.exports
      browserCore.fine_cells(1)
      useFineCore(browserCore)

      const { device } = await openGpu()
      device.pushErrorScope('validation')

      // 4a. Compile full composed SCULPTED_CAR_COLOR & SCULPTED_CAR_SHADOW on real Dawn WebGPU (0 errors!).
      const colorMod = device.createShaderModule({ label: 'w4-color', code: SCULPTED_CAR_COLOR_WGSL })
      const shadowMod = device.createShaderModule({ label: 'w4-shadow', code: SCULPTED_CAR_SHADOW_WGSL })
      const [cInfo, sInfo] = await Promise.all([colorMod.getCompilationInfo(), shadowMod.getCompilationInfo()])
      const compileErrors = [...cInfo.messages, ...sInfo.messages]
        .filter((m) => m.type === 'error')
        .map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)
      if (compileErrors.length) return { compileErrors }

      // 4b. Compute harness executing unmodified VEHICLE_DAMAGE_VERTEX_WGSL on BOTH:
      //   - Early-Z intact pipeline (`SCULPTED_CRASH_DEFORM = 0`): deflated FL tire squash across 3 spin angles!
      //   - Damaged pipeline (`SCULPTED_CRASH_DEFORM = 1`): real core.wasm pole-impact crash grid!
      const compWgsl = /* wgsl */ `
override SCULPTED_CRASH_DEFORM: bool = false;
${SCULPTED_POSE_WGSL}
${SCULPTED_CRASH_META_WGSL}
@group(0) @binding(0) var crashGrid: texture_3d<f32>;
@group(0) @binding(1) var crashSampler: sampler;
@group(0) @binding(2) var<storage, read> sculptedPose: array<SculptedPose>;
@group(0) @binding(3) var<storage, read> sculptedCrashMeta: array<SculptedCrashMeta>;
${VEHICLE_DAMAGE_VERTEX_WGSL}

struct TestCase {
  p: vec4f,
  n: vec4f,
  ids: vec4u,
  meta: vec4u, // x = carIdx
}
struct TestOut {
  pos: vec4f,    // xyz = deformed local pos, w = strain
  normal: vec4f, // xyz = deformed local normal, w = 0
}
@group(0) @binding(4) var<storage, read> cases: array<TestCase>;
@group(0) @binding(5) var<storage, read_write> results: array<TestOut>;

@compute @workgroup_size(1)
fn cs_eval(@builtin(global_invocation_id) gid: vec3u) {
  let i = gid.x;
  let c = cases[i];
  let car = c.meta.x;
  let bodyPose = sculptedPose[car].bone[0];
  let bonePose = sculptedPose[car].bone[c.ids.x];
  let td = sculptedPose[car].tireDamage;
  let d = vehicleDamageVertex(c.p.xyz, c.n.xyz, c.ids, car, bodyPose, bonePose, td);
  results[i] = TestOut(vec4f(d.pos, d.strain), vec4f(d.normal, 0.0));
}
`
      const compMod = device.createShaderModule({ label: 'w4-comp', code: compWgsl })
      const compInfo = await compMod.getCompilationInfo()
      const compErrors = compInfo.messages.filter((m) => m.type === 'error').map((m) => `${m.lineNum}:${m.linePos} ${m.message}`)
      if (compErrors.length) return { compileErrors: compErrors }

      const bgl = device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.COMPUTE, texture: { viewDimension: '3d' } },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, sampler: {} },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
          { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        ],
      })
      const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl] })
      const pipeIntact = await device.createComputePipelineAsync({
        layout,
        compute: { module: compMod, entryPoint: 'cs_eval', constants: { SCULPTED_CRASH_DEFORM: 0 } },
      })
      const pipeDamaged = await device.createComputePipelineAsync({
        layout,
        compute: { module: compMod, entryPoint: 'cs_eval', constants: { SCULPTED_CRASH_DEFORM: 1 } },
      })

      // Upload real core.wasm 3D pole-impact crashGrid as rgba16float!
      const [gx, gy, gz] = crash.dims
      const rowPixels = Math.ceil((gx * 8) / 256) * 32
      const texData = new Uint16Array(rowPixels * gy * gz * 4)
      for (let z = 0; z < gz; z++) {
        for (let y = 0; y < gy; y++) {
          for (let x = 0; x < gx; x++) {
            const src = ((z * gy + y) * gx + x) * 4
            const dst = ((z * gy + y) * rowPixels + x) * 4
            texData[dst] = crash.f16[src]
            texData[dst + 1] = crash.f16[src + 1]
            texData[dst + 2] = crash.f16[src + 2]
            texData[dst + 3] = crash.f16[src + 3]
          }
        }
      }
      const crashTex = device.createTexture({
        size: [gx, gy, gz],
        dimension: '3d',
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      })
      device.queue.writeTexture(
        { texture: crashTex },
        texData,
        { bytesPerRow: rowPixels * 8, rowsPerImage: gy },
        [gx, gy, gz],
      )
      const crashSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })

      // 5 car slots in sculptedPose:
      //   0: intact tires (tireDamage = 0)
      //   1: flat FL tire (tireDamage = [1,0,0,0], roll = 0 rad)
      //   2: flat FL tire (tireDamage = [1,0,0,0], roll = 1.2 rad)
      //   3: flat FL tire (tireDamage = [1,0,0,0], roll = 3.14159 rad)
      //   4: shredded FL tire (tireDamage = [2,0,0,0], roll = 0 rad)
      const NUM_CARS = 5
      const poseData = new Float32Array(SCULPTED_POSE_WORDS * NUM_CARS)
      const pivotFL = [1.554, 0.36, -0.84]
      const writeIdentityBone = (base, boneIdx) => {
        const o = base + boneIdx * 16
        poseData[o + 0] = 10; poseData[o + 5] = 10; poseData[o + 10] = 10; poseData[o + 15] = 1
      }
      const writeRolledWheelBone = (base, boneIdx, pivot, rollRad) => {
        // Column-major scaled (10 cells/m) rotation about Z around pivot: Rz(-roll) * (p - pivot) + pivot
        const c = Math.cos(-rollRad), s = Math.sin(-rollRad)
        const px = pivot[0], py = pivot[1], pz = pivot[2]
        const tx = px - (c * px - s * py)
        const ty = py - (s * px + c * py)
        const o = base + boneIdx * 16
        poseData[o + 0] = 10 * c; poseData[o + 1] = 10 * s; poseData[o + 2] = 0; poseData[o + 3] = 0
        poseData[o + 4] = -10 * s; poseData[o + 5] = 10 * c; poseData[o + 6] = 0; poseData[o + 7] = 0
        poseData[o + 8] = 0; poseData[o + 9] = 0; poseData[o + 10] = 10; poseData[o + 11] = 0
        poseData[o + 12] = 10 * tx; poseData[o + 13] = 10 * ty; poseData[o + 14] = 0; poseData[o + 15] = 1
      }
      const carRolls = [0, 0, 1.2, Math.PI, 0]
      const carTireDmg = [0, 1.0, 1.0, 1.0, 2.0]
      for (let ci = 0; ci < NUM_CARS; ci++) {
        const base = ci * SCULPTED_POSE_WORDS
        for (let b = 0; b < 28; b++) writeIdentityBone(base, b)
        writeRolledWheelBone(base, 4, pivotFL, carRolls[ci])
        poseData[base + SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET] = carTireDmg[ci]
      }
      const poseBuf = device.createBuffer({ size: poseData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(poseBuf, 0, poseData)

      const { fineCellsPerMeter } = sculptedCarFit(VALOR_DUELIST_MANIFEST)
      const metaData = new Float32Array(SCULPTED_CRASH_META_WORDS * NUM_CARS)
      for (let ci = 0; ci < NUM_CARS; ci++) {
        const mo = ci * SCULPTED_CRASH_META_WORDS
        metaData[mo + 0] = crash.coarseSize[0] * 0.5 * crash.per
        metaData[mo + 1] = 0
        metaData[mo + 2] = crash.coarseSize[2] * 0.5 * crash.per
        metaData[mo + 3] = fineCellsPerMeter
        metaData[mo + 4] = gx; metaData[mo + 5] = gy; metaData[mo + 6] = gz; metaData[mo + 7] = crash.texel
        metaData[mo + 8] = 1; metaData[mo + 9] = 1; metaData[mo + 10] = 0; metaData[mo + 11] = 0.5
        metaData[mo + 12] = 1; metaData[mo + 13] = 1; metaData[mo + 14] = 1; metaData[mo + 15] = 1
      }
      const metaBuf = device.createBuffer({ size: metaData.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(metaBuf, 0, metaData)

      // Helper: rest vertex positioned so that AFTER Rz(-roll) around pivotFL it lands at target unrolled world offset (dx, y, dz).
      const vertexLandingAtUnrolled = (rollRad, targetY, targetDz) => {
        const dx = 0
        const dy = targetY - pivotFL[1]
        const c = Math.cos(rollRad), s = Math.sin(rollRad)
        return [pivotFL[0] + c * dx - s * dy, pivotFL[1] + s * dx + c * dy, pivotFL[2] + targetDz]
      }

      // 11 GPU test cases:
      //  0: Intact FL tire bottom contact (car 0) -> 0 squash
      //  1: Flat FL tire bottom contact at roll=0 (car 1) -> upward +Y squash > 0.05 m
      //  2: Flat FL tire lower outer sidewall at roll=0 (car 1, y=0.08, n=[0,0,-1]) -> outward -Z bulge
      //  3: Flat FL tire top crown at roll=0 (car 1, y=0.72) -> ~0 squash
      //  4: Flat FL tire bottom contact at roll=1.2 rad (car 2) -> car-space upward squash > 0.05 m
      //  5: Flat FL tire bottom contact at roll=PI rad (car 3) -> car-space upward squash > 0.05 m
      //  6: Flat FL alloy rim (partId=28, car 1) -> rigid 0.000
      //  7: Shredded FL tire scalar=2.0 (car 4) -> 0.000
      //  8: Pole-impact nose bumper (partId=1, bone=20, car 0, damaged pipe) -> rearward crush dx < -0.02 m
      //  9: Pole-impact hood mid-span (partId=3, bone=22, car 0, damaged pipe) -> upward V-fold dy > +0.015 m
      // 10: Pole-impact cabin interior (partId=10, bone=0, car 0, damaged pipe) -> rigid 0.000
      const CASES = 11
      const cRaw = new ArrayBuffer(CASES * 64)
      const cF = new Float32Array(cRaw)
      const cU = new Uint32Array(cRaw)
      const setCase = (idx, p, n, ids, carIdx) => {
        const o = idx * 16
        cF[o] = p[0]; cF[o + 1] = p[1]; cF[o + 2] = p[2]; cF[o + 3] = 0
        cF[o + 4] = n[0]; cF[o + 5] = n[1]; cF[o + 6] = n[2]; cF[o + 7] = 0
        cU[o + 8] = ids[0]; cU[o + 9] = ids[1]; cU[o + 10] = ids[2]; cU[o + 11] = ids[3]
        cU[o + 12] = carIdx
      }
      setCase(0, vertexLandingAtUnrolled(0, 0.01, 0), [0, -1, 0], [4, 0, 0, 24], 0)
      setCase(1, vertexLandingAtUnrolled(0, 0.01, 0), [0, -1, 0], [4, 0, 0, 24], 1)
      setCase(2, vertexLandingAtUnrolled(0, 0.08, -0.12), [0, 0, -1], [4, 0, 0, 24], 1)
      setCase(3, vertexLandingAtUnrolled(0, 0.72, 0), [0, 1, 0], [4, 0, 0, 24], 1)
      setCase(4, vertexLandingAtUnrolled(1.2, 0.01, 0), [0, -1, 0], [4, 0, 0, 24], 2)
      setCase(5, vertexLandingAtUnrolled(Math.PI, 0.01, 0), [0, -1, 0], [4, 0, 0, 24], 3)
      setCase(6, vertexLandingAtUnrolled(0, 0.08, 0), [0, -1, 0], [4, 0, 0, 28], 1)
      setCase(7, vertexLandingAtUnrolled(0, 0.01, 0), [0, -1, 0], [4, 0, 0, 24], 4)
      setCase(8, [2.25, 0.42, -0.10], [1, 0, 0], [20, 0, 0, 1], 0)
      setCase(9, [1.55, 0.80, -0.10], [0, 1, 0], [22, 0, 0, 3], 0)
      setCase(10, [-0.25, 0.70, -0.35], [0, 1, 0], [0, 0, 0, 10], 0)

      const casesBuf = device.createBuffer({ size: cRaw.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST })
      device.queue.writeBuffer(casesBuf, 0, cRaw)
      const outIntact = device.createBuffer({ size: CASES * 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const outDamaged = device.createBuffer({ size: CASES * 32, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC })
      const readIntact = device.createBuffer({ size: CASES * 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const readDamaged = device.createBuffer({ size: CASES * 32, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })

      const makeBg = (outBuf) => device.createBindGroup({
        layout: bgl,
        entries: [
          { binding: 0, resource: crashTex.createView({ dimension: '3d' }) },
          { binding: 1, resource: crashSamp },
          { binding: 2, resource: { buffer: poseBuf } },
          { binding: 3, resource: { buffer: metaBuf } },
          { binding: 4, resource: { buffer: casesBuf } },
          { binding: 5, resource: { buffer: outBuf } },
        ],
      })
      const enc = device.createCommandEncoder()
      const cp1 = enc.beginComputePass()
      cp1.setPipeline(pipeIntact)
      cp1.setBindGroup(0, makeBg(outIntact))
      cp1.dispatchWorkgroups(CASES)
      cp1.end()
      const cp2 = enc.beginComputePass()
      cp2.setPipeline(pipeDamaged)
      cp2.setBindGroup(0, makeBg(outDamaged))
      cp2.dispatchWorkgroups(CASES)
      cp2.end()
      enc.copyBufferToBuffer(outIntact, 0, readIntact, 0, CASES * 32)
      enc.copyBufferToBuffer(outDamaged, 0, readDamaged, 0, CASES * 32)
      device.queue.submit([enc.finish()])

      await Promise.all([readIntact.mapAsync(GPUMapMode.READ), readDamaged.mapAsync(GPUMapMode.READ)])
      const intactVals = Array.from(new Float32Array(readIntact.getMappedRange()))
      const damagedVals = Array.from(new Float32Array(readDamaged.getMappedRange()))
      readIntact.unmap()
      readDamaged.unmap()

      crashTex.destroy(); poseBuf.destroy(); metaBuf.destroy(); casesBuf.destroy()
      outIntact.destroy(); outDamaged.destroy(); readIntact.destroy(); readDamaged.destroy()

      // 4c. Real Dawn WebGPU Offscreen Render Passes (`recordShadow`, `record`, `recordGlass`, `recordAux`) + RGBA16F
      //     pixel readbacks proving intact clearcoat vs damaged primer/bare-steel paint wear, under-structure & detached
      //     rolling wheel draws, AND ceramic-frit border retention after windshield shatter (M3)!
      const MODEL_GPU = 'test_w4_gpu_render'
      registerSculptedCar({
        ...VALOR_DUELIST_MANIFEST,
        id: MODEL_GPU,
        assets: {
          near: { urls: [`/sculpted/${MODEL_GPU}/l0.glb`] },
          traffic: { urls: [`/sculpted/${MODEL_GPU}/l1.glb`] },
          understructure: { urls: [`/sculpted/${MODEL_GPU}/understructure.glb`] },
          coarse: [
            { urls: [`/sculpted/${MODEL_GPU}/l2.glb`] },
            { urls: [`/sculpted/${MODEL_GPU}/l3.glb`] },
            { urls: [`/sculpted/${MODEL_GPU}/l4.glb`] },
          ],
        },
      })
      const rStreet = createHuskStreet(device, [MODEL_GPU], {
        indirect: false,
        warmShadows: true,
        warmVelocity: true,
        sculptedCars: [MODEL_GPU],
      })
      await rStreet.warm('rgba16float')
      await rStreet.loadModel(MODEL_GPU, ['unused.bin'])

      const W = 128, H = 128
      const makeUBuf = (label, sz) => device.createBuffer({ label, size: Math.max(256, sz), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST })
      const globalsBuf = makeUBuf('w4-globals', GLOBALS_BYTES)
      const lightsBuf = makeUBuf('w4-lights', LIGHTS_BYTES)
      const tubeBuf = makeUBuf('w4-tubes', TUBE_LIGHTS_BYTES)
      const knobsBuf = makeUBuf('w4-knobs', WORKBENCH_KNOBS_BYTES)
      const shadowUniBuf = makeUBuf('w4-shadow-u', 1024)
      const sunMapTex = device.createTexture({ label: 'w4-sunmap', size: [1, 1, 2], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
      const colorTex = device.createTexture({ label: 'w4-color', size: [W, H, 1], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
      const velTex = device.createTexture({ label: 'w4-vel', size: [W, H, 1], format: VELOCITY_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT })
      const auxTex = device.createTexture({ label: 'w4-aux', size: [W, H, 1], format: VIS_NORMAL_FORMAT, usage: GPUTextureUsage.RENDER_ATTACHMENT })
      const depthTex = device.createTexture({ label: 'w4-depth', size: [W, H, 1], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
      const shadowDepthTex = device.createTexture({ label: 'w4-sdepth', size: [W, H, 1], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT })
      const pixelReadBuf = device.createBuffer({ label: 'w4-read-px', size: W * H * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
      const sunMapView = sunMapTex.createView({ dimension: '2d-array' })

      const f16ToF32 = (h) => {
        const s = (h & 0x8000) ? -1 : 1
        const e = (h >> 10) & 0x1f
        const m = h & 0x3ff
        if (e === 0) return s * Math.pow(2, -14) * (m / 1024)
        if (e === 31) return m ? NaN : s * Infinity
        return s * Math.pow(2, e - 15) * (1 + m / 1024)
      }
      const makeCam = (eye, target, tanHalf = 0.5) => {
        const dx = target[0] - eye[0], dy = target[1] - eye[1], dz = target[2] - eye[2]
        const l = Math.hypot(dx, dy, dz) || 1
        const fwd = [dx / l, dy / l, dz / l]
        const rx = fwd[2], rz = -fwd[0]
        const rl = Math.hypot(rx, rz) || 1
        const right = [rx / rl, 0, rz / rl]
        const up = [
          right[1] * fwd[2] - right[2] * fwd[1],
          right[2] * fwd[0] - right[0] * fwd[2],
          right[0] * fwd[1] - right[1] * fwd[0],
        ]
        return { eye, forward: fwd, right, up, tanHalf }
      }
      const renderAndRead = async (carPose, cam, extra = {}) => {
        rStreet.collectAll((id, out) => (id === MODEL_GPU ? [carPose] : out), cam, W, H)
        const castOk = rStreet.castShadows({
          uniformBuffer: shadowUniBuf,
          stats: () => ({ sunDir: [0.3, 0.9, 0.3], snappedOrigins: [cam.eye, cam.eye], cascadeRadii: [600, 1800], cascade0Alone: 600 }),
        })
        const prepOk = rStreet.prepare({
          width: W, height: H, format: 'rgba16float',
          view: cam, prevView: cam, prevAspect: 1,
          ndcJitter: [0, 0], temporal: true, writeVelocity: true, cameraCut: true,
          sun: [0.3, 0.9, 0.3, 1], sunColour: [2.2, 2.1, 1.9, 1], ambient: [0.38, 0.42, 0.48, 1],
          tubeLights: tubeBuf, knobs: knobsBuf,
          world: { globals: globalsBuf, sunMap: sunMapView, localLights: lightsBuf },
          rain: 0,
          ...extra,
        })
        const enc = device.createCommandEncoder({ label: 'w4-render-frame' })
        const sp = enc.beginRenderPass({
          colorAttachments: [],
          depthStencilAttachment: { view: shadowDepthTex.createView(), depthLoadOp: 'clear', depthClearValue: 1.0, depthStoreOp: 'store' },
        })
        rStreet.recordShadow(sp, 0)
        sp.end()
        const shadowDraws = rStreet.stats().shadowDraws ?? 0
        const cp = enc.beginRenderPass({
          colorAttachments: [
            { view: colorTex.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: 'store' },
            { view: velTex.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' },
          ],
          depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'clear', depthClearValue: 0.0, depthStoreOp: 'store' },
        })
        rStreet.record(cp)
        rStreet.recordGlass(cp)
        cp.end()
        const ap = enc.beginRenderPass({
          colorAttachments: [{ view: auxTex.createView(), loadOp: 'clear', clearValue: { r: 0, g: 0, b: 0, a: 0 }, storeOp: 'store' }],
          depthStencilAttachment: { view: depthTex.createView(), depthLoadOp: 'load', depthStoreOp: 'store' },
        })
        rStreet.recordAux(ap)
        ap.end()
        enc.copyTextureToBuffer({ texture: colorTex }, { buffer: pixelReadBuf, bytesPerRow: W * 8 }, [W, H, 1])
        device.queue.submit([enc.finish()])
        await device.queue.onSubmittedWorkDone()
        await pixelReadBuf.mapAsync(GPUMapMode.READ)
        const raw = new Uint16Array(pixelReadBuf.getMappedRange()).slice()
        pixelReadBuf.unmap()
        const rgb = new Float32Array(W * H * 3)
        for (let i = 0; i < W * H; i++) {
          rgb[i * 3] = f16ToF32(raw[i * 4])
          rgb[i * 3 + 1] = f16ToF32(raw[i * 4 + 1])
          rgb[i * 3 + 2] = f16ToF32(raw[i * 4 + 2])
        }
        return { castOk, prepOk, shadowDraws, stats: rStreet.stats(), rgb }
      }
      const regionStats = (rgb, x0, y0, x1, y1) => {
        let lit = 0, rSum = 0, gSum = 0, bSum = 0, chromaSum = 0
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const o = (y * W + x) * 3
            const r = rgb[o], g = rgb[o + 1], b = rgb[o + 2]
            const lum = r * 0.299 + g * 0.587 + b * 0.114
            if (lum > 0.004) {
              lit++
              rSum += r; gSum += g; bSum += b
              const mx = Math.max(r, g, b, 1e-4)
              chromaSum += (r - b) / mx
            }
          }
        }
        return {
          lit,
          meanR: lit ? rSum / lit : 0,
          meanG: lit ? gSum / lit : 0,
          meanB: lit ? bSum / lit : 0,
          meanYellowChroma: lit ? chromaSum / lit : 0,
        }
      }

      // Build real browser-side core.wasm crash grid on the hood/nose (with cabinBox protection).
      const bDents = new VehicleDeformation()
      const bRest = sculptedCrashRestBox(crash.coarseSize)
      const bDesc = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1 / bRest.per, born: { com: [0, 0, 0], size: bRest.size }, front: 0 }
      // Record strong pole impacts directly into the nose/hood so strain > 0.5 triggers primer & bare-steel wear!
      bDents.recordImpact(501, bDesc, [46, 7.5, 10.5], [1, 0, 0], 420, 600000, crash.cabinBox)
      const bDmg = bDents.recordImpact(501, bDesc, [40, 8.0, 10.5], [0.8, -0.6, 0], 400, 550000, crash.cabinBox)

      const carOriginPos = [24, 0, 10.5]
      const intactRenderPose = {
        key: 500,
        pos: carOriginPos,
        rot: [0, 0, 0, 1],
        off: [24, 0, 10.5],
        size: crash.coarseSize,
        hide: [{ meshDrawn: false }],
        lamps: [0, 0, 1, 1],
      }
      const detWheelPiece = { born: { id: 9801, size: [6, 6, 2] }, pos: [39.5, 3.6, 18.9], rot: [0, 0, 0, 1], meshDrawn: false }
      const detLive = new Map([[detWheelPiece.born.id, detWheelPiece]])
      const detMask = 1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER
      const dmgHidden = computeSculptedHiddenMask({ detached_panels: detMask, detached_wheels: 1 << 1, glassCrack: [0.95, 0, 0, 0], shatteredGlass: 1 })
      const damagedRenderPose = {
        key: 501,
        pos: carOriginPos,
        rot: [0, 0, 0, 1],
        off: [24, 0, 10.5],
        size: crash.coarseSize,
        hide: [{ deform: bDmg, meshDrawn: false }],
        lamps: [0, 0, 1, 1],
        partMask: dmgHidden.partMask,
        panelHealth: [0, 1, 0.55, 1, 1, 1],
        detachedPanels: detMask,
        wheelHealth: [1, 0, 1, 1],
        detachedWheels: 1 << 1,
        hullCrush: [0, 0, 0, 2.2, 0, 0],
        front: 0,
      }

      // Camera 1: Front-upper close-up on hood/nose to verify intact yellow paint vs damaged primer/bare-steel paint wear!
      const hoodCam = makeCam([56, 26, 10.5], [39, 7.8, 10.5], 0.45)
      const rIntactHood = await renderAndRead(intactRenderPose, hoodCam)
      const rDamagedHood = await renderAndRead(damagedRenderPose, hoodCam, {
        detachedPieces: [detWheelPiece],
        livePieceById: (bid) => detLive.get(bid),
      })
      const intactHoodPx = regionStats(rIntactHood.rgb, 24, 24, 104, 104)
      const damagedHoodPx = regionStats(rDamagedHood.rgb, 24, 24, 104, 104)

      // Camera 2: Looking straight at windshield opening from front-upper so center sees glass/empty sky & edges see ceramic-frit border!
      const glassCam = makeCam([42, 16.5, 10.5], [29.7, 10.6, 10.5], 0.38)
      const rIntactGlass = await renderAndRead(intactRenderPose, glassCam)
      const rShatteredGlass = await renderAndRead(damagedRenderPose, glassCam, {
        detachedPieces: undefined,
        livePieceById: (bid) => detLive.get(bid),
      })
      const intactGlassCenter = regionStats(rIntactGlass.rgb, 52, 52, 76, 76)
      const shatteredGlassCenter = regionStats(rShatteredGlass.rgb, 52, 52, 76, 76)
      const shatteredFritAll = regionStats(rShatteredGlass.rgb, 8, 8, 120, 120)

      rStreet.unload()
      globalsBuf.destroy(); lightsBuf.destroy(); tubeBuf.destroy(); knobsBuf.destroy(); shadowUniBuf.destroy()
      sunMapTex.destroy(); colorTex.destroy(); velTex.destroy(); auxTex.destroy(); depthTex.destroy(); shadowDepthTex.destroy()
      pixelReadBuf.destroy()

      const valErr = await device.popErrorScope()
      return {
        compileErrors: [],
        validationError: valErr ? valErr.message : null,
        intactVals,
        damagedVals,
        inputs: Array.from(cF),
        carRolls,
        pivotFL,
        render: {
          intact: { castOk: rIntactHood.castOk, prepOk: rIntactHood.prepOk, shadowDraws: rIntactHood.shadowDraws, stats: rIntactHood.stats, hoodPx: intactHoodPx, glassCenter: intactGlassCenter },
          damaged: { castOk: rDamagedHood.castOk, prepOk: rDamagedHood.prepOk, shadowDraws: rDamagedHood.shadowDraws, stats: rDamagedHood.stats, hoodPx: damagedHoodPx, glassCenter: shatteredGlassCenter, fritAll: shatteredFritAll, wheelSuppressed: detWheelPiece.meshDrawn },
        },
      }
    }, { crash: crashPayload })

    assert.deepEqual(report.compileErrors, [], `Dawn WGSL compile errors: ${report.compileErrors.join('; ')}`)
    assert.equal(report.validationError, null, `Dawn WebGPU validation error: ${report.validationError}`)

    const getOut = (arr, i) => ({
      pos: [arr[i * 8], arr[i * 8 + 1], arr[i * 8 + 2]],
      strain: arr[i * 8 + 3],
      normal: [arr[i * 8 + 4], arr[i * 8 + 5], arr[i * 8 + 6]],
    })
    const getIn = (i) => [report.inputs[i * 16], report.inputs[i * 16 + 1], report.inputs[i * 16 + 2]]
    const toUnrolledY = (p, roll) => {
      const c = Math.cos(-roll), s = Math.sin(-roll)
      const dx = p[0] - report.pivotFL[0], dy = p[1] - report.pivotFL[1]
      return report.pivotFL[1] + s * dx + c * dy
    }

    // Tire squash GPU readbacks on Early-Z intact pipeline (`SCULPTED_CRASH_DEFORM = 0`):
    const c0 = getOut(report.intactVals, 0), in0 = getIn(0)
    assert.ok(Math.hypot(c0.pos[0] - in0[0], c0.pos[1] - in0[1], c0.pos[2] - in0[2]) < 1e-6, 'GPU: intact tire has 0.000 squash')
    const c1 = getOut(report.intactVals, 1), in1 = getIn(1)
    assert.ok(c1.pos[1] - in1[1] > 0.055, `GPU: flat FL tire bottom squashes upward +Y (${(c1.pos[1] - in1[1]).toFixed(4)} m)`)
    const c2 = getOut(report.intactVals, 2), in2 = getIn(2)
    assert.ok(c2.pos[2] - in2[2] < -0.015, `GPU: flat FL lower sidewall bulges outward -Z (${(c2.pos[2] - in2[2]).toFixed(4)} m)`)
    const c3 = getOut(report.intactVals, 3), in3 = getIn(3)
    assert.ok(Math.abs(c3.pos[1] - in3[1]) < 0.002, 'GPU: flat FL tire top crown stays un-squashed')
    // Spin-invariant contact patch across roll = 1.2 rad and PI rad!
    for (const [idx, roll] of [[4, 1.2], [5, Math.PI]]) {
      const ci = getOut(report.intactVals, idx), ini = getIn(idx)
      const dyCar = toUnrolledY(ci.pos, roll) - toUnrolledY(ini, roll)
      assert.ok(dyCar > 0.055, `GPU: flat FL contact patch stays locked at bottom at roll=${roll.toFixed(2)} (dyCar=${dyCar.toFixed(4)} m)`)
    }
    const c6 = getOut(report.intactVals, 6), in6 = getIn(6)
    assert.ok(Math.hypot(c6.pos[0] - in6[0], c6.pos[1] - in6[1], c6.pos[2] - in6[2]) < 1e-6, 'GPU: alloy rim (partId=28) stays rigid on flat tire')
    const c7 = getOut(report.intactVals, 7), in7 = getIn(7)
    assert.ok(Math.hypot(c7.pos[0] - in7[0], c7.pos[1] - in7[1], c7.pos[2] - in7[2]) < 1e-6, 'GPU: shredded tire (scalar=2.0) skips squash')

    // Pole-impact GPU readbacks on real core.wasm 3D crashGrid (`SCULPTED_CRASH_DEFORM = 1`):
    const c8 = getOut(report.damagedVals, 8), in8 = getIn(8)
    const c9 = getOut(report.damagedVals, 9), in9 = getIn(9)
    const c10 = getOut(report.damagedVals, 10), in10 = getIn(10)
    assert.ok(c8.pos[0] - in8[0] < -0.02, `GPU: pole-impact nose bumper crushes rearward (${(c8.pos[0] - in8[0]).toFixed(4)} m)`)
    assert.ok(c9.pos[1] - in9[1] > 0.01, `GPU: pole-impact hood V-folds upward (${(c9.pos[1] - in9[1]).toFixed(4)} m)`)
    assert.ok(Math.hypot(c10.pos[0] - in10[0], c10.pos[1] - in10[1], c10.pos[2] - in10[2]) < 1e-6, 'GPU: cockpit cabin stays 0.000 mm rigid')
    assert.equal(c10.strain, 0, 'GPU: cockpit cabin has 0 strain')

    // Real Dawn WebGPU offscreen render pass + RGBA16F pixel readbacks (M3):
    const rr = report.render
    assert.ok(rr.intact.castOk && rr.intact.prepOk && rr.intact.shadowDraws > 0, `GPU render: intact shadow & prepare succeeded (${rr.intact.shadowDraws} shadow draws)`)
    assert.equal(rr.intact.stats.understructureDraws, 0, 'GPU render: intact car issues 0 understructure draws')
    assert.equal(rr.intact.stats.detachedWheelDraws, 0, 'GPU render: intact car issues 0 detached wheel draws')
    assert.equal(rr.intact.stats.damagedDraws, 0, 'GPU render: intact car uses Early-Z intact pipeline (0 damaged draws)')
    assert.ok(rr.intact.hoodPx.lit > 500 && rr.intact.hoodPx.meanYellowChroma > 0.35, `GPU render: intact yellow hood rendered (${rr.intact.hoodPx.lit} px, chroma=${rr.intact.hoodPx.meanYellowChroma.toFixed(3)})`)
    assert.ok(rr.damaged.castOk && rr.damaged.prepOk && rr.damaged.shadowDraws > 0, `GPU render: damaged shadow & prepare succeeded (${rr.damaged.shadowDraws} shadow draws)`)
    assert.ok(rr.damaged.stats.damagedDraws > 0, `GPU render: damaged car drew via crashGrid pipeline (${rr.damaged.stats.damagedDraws} draws)`)
    assert.ok(rr.damaged.stats.understructureDraws > 0, `GPU render: pole damage drew mechanical understructure (${rr.damaged.stats.understructureDraws} draws)`)
    assert.ok(rr.damaged.stats.detachedWheelDraws > 0 && rr.damaged.wheelSuppressed, `GPU render: detached rolling GLB wheel rendered & suppressed voxel mesh (${rr.damaged.stats.detachedWheelDraws} draws)`)
    assert.ok(
      rr.damaged.hoodPx.lit > 200 && rr.damaged.hoodPx.meanYellowChroma < rr.intact.hoodPx.meanYellowChroma - 0.04,
      `GPU render: damaged paint wear exposed primer/bare-steel (yellow chroma ${rr.intact.hoodPx.meanYellowChroma.toFixed(3)} -> ${rr.damaged.hoodPx.meanYellowChroma.toFixed(3)})`,
    )
    assert.ok(rr.intact.glassCenter.lit > 100, `GPU render: intact translucent windshield rendered in center (${rr.intact.glassCenter.lit} px)`)
    assert.equal(rr.damaged.glassCenter.lit, 0, `GPU render: shattered clear windshield pane cleared center (got ${rr.damaged.glassCenter.lit} lit px)`)
    assert.ok(rr.damaged.fritAll.lit > 100, `GPU render: opaque ceramic-frit perimeter border retained after shatter (${rr.damaged.fritAll.lit} px)`)

    check(true, `real Dawn WebGPU: 0 compile/validation errors, real shadow/color/glass/aux passes, paint-wear chroma ${rr.intact.hoodPx.meanYellowChroma.toFixed(2)}->${rr.damaged.hoodPx.meanYellowChroma.toFixed(2)}, understructure(${rr.damaged.stats.understructureDraws}), detachedWheel(${rr.damaged.stats.detachedWheelDraws}), frit retained(${rr.damaged.fritAll.lit}px, center=0), tire squash (+${(c1.pos[1] - in1[1]).toFixed(3)} m) & 0.0 mm cabin`)
  } finally {
    await finish('sculpted-car-integration-gpu')
  }
}

console.log(`sculpted-car-integration${RUN_GPU ? ' (--gpu)' : ''} ok`)
