// Automated verification for Wave 3.2 vehicle-agnostic window cracking, threshold pane shattering,
// ceramic-frit border retention, decoded pane geometry extraction, tumbling tempered-glass shard
// emission, door-pane inheritance, and live 1st-person cockpit windshield rain-clip sync (#2186).
//
// Default CPU mode (`node engine/test/vehicle-damage-glass.mjs`, < 1 s):
//   1. Verifies deterministic WGSL composition, single-exit `vehicleDamageGlassCrack` & helpers,
//      Dawn uniform-CF probe anchor, zero `discard`, zero backticks, zero WGSL reserved-word misuse,
//      zero vehicle-specific tokens, 0 `pipeline-registry-lint` violations, and direct WGSL pinning.
//   2. Verifies 6-pane -> 4-zone mapping (`Windshield`, `Backlight`, `Door_FL`, `Door_FR`, `Quarter_L`,
//      `Quarter_R` -> front, rear, left, right) across BOTH outward AND inward (inner-shell) normals
//      of two-sided panes, coupes/fastbacks, SUVs/vans, and horizontal glass roofs/sunroofs (B1, Minor 3).
//   3. Verifies WGSL `vehicleDamageGlassCrack` CPU mirror invariants: strict `crack <= 0.001` no-op,
//      ceramic-frit (`m.flags.w == 7.0` / `extra0.z`), lamp lens, mirror, cabin crystal & opaque exclusions,
//      monotonicity across `(0.001..1.0]`, spoke/ring/normal-slope presence up close, outer/inner shell
//      parity, curved 45-deg windshield zero-seam continuity (Minor 4), and distance-AA fading + jitter stability.
//   4. Verifies `evaluateVehicleGlassDamage`: threshold pane shattering (`0.72` canonical & `1.0`),
//      `prevShatteredMask = null` initial-seed zero-burst behavior for streamed-in wrecks (Minor 1),
//      door-detach pane inheritance (`doorL`/`doorR` -> `Door_FL`/`Door_FR` leaving `Quarter_L`/`Quarter_R`
//      intact), single-fire shatter transitions, repair & re-shatter cycles, and multi-vehicle agnosticism.
//   5. Verifies `emitGlassShatterShards` reusing `crumbs.ts` (`burst(..., shard = true)`), exact shard/dice
//      counts, dedicated `glassShatter`/`shatterGlass` hooks & single-capped `carCrash` fallback on multi-pane
//      wrecks (Minor 2), f64 SF city-scale world origins, and `reducedMotion` suppression.
//   6. Verifies ceramic-frit border retention on a REAL decoded GLB fixture (`decodeSculptedGlb`) whose
//      opaque `Ceramic | screen border` primitive shares `Glass_Windshield`'s `paneId` (B2): decodes to
//      `opticalRole = 7`, survives windshield shatter AND wreck via `sculptedVisiblePartRanges` &
//      `filterSculptedGlassRanges`, while clear transmissive glass is skipped with zero `discard` across L0-L4.
//   7. Verifies `extractSculptedPaneGeometry` (M1) against exact decoded GLB windshield/pane vertices and
//      wires measured aperture corners into `syncCockpitWindshieldDamage` with real `cockpit.ts` (projection,
//      rear-cull, shatter, repair, exit reset) plus fallback manifest derivation.
//
// Real Dawn WebGPU mode (`node engine/heavy.mjs gpu -- node engine/test/vehicle-damage-glass.mjs --gpu`):
//   Compiles `SCULPTED_CAR_COLOR_WGSL` & `SCULPTED_CAR_SHADOW_WGSL` on Dawn, executes real WebGPU fragment
//   readback directly invoking the UNMODIFIED `vehicleDamageGlassCrack` across 19 test cases (including
//   inward-normal inner-shell windshield & backlight parity for B1, intact, sub-epsilon, monotonic crack
//   progression, far-distance AA, all 6 pane zones, ceramic frit, projector lens, mirror, cabin crystal,
//   and half-pixel jitter stability), AND executes a real composed `vs_sculpted` + `fs_sculpted_glass`
//   render pass comparing intact vs cracked windshield RGBA16F output!
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import { cockpit } from '../page/cockpit.ts'
import {
  decodeSculptedGlb,
  SCULPTED_BONE,
  SCULPTED_PANE_ID,
  SCULPTED_PART_ID,
  SCULPTED_VERTEX_STRIDE,
} from '../page/sculpted-car-decode.ts'
import {
  SCULPTED_OPTICAL_ROLE_CODES,
  VALOR_DUELIST_MANIFEST,
} from '../page/sculpted-car-manifest.ts'
import { sculptedVisiblePartRanges } from '../page/sculpted-car-rig.ts'
import { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL } from '../page/sculpted-car-shader.ts'
import {
  deriveSculptedWindshieldCornersMeters,
  emitGlassShatterShards,
  evaluateVehicleGlassDamage,
  filterSculptedGlassRanges,
  isCeramicFritMaterial,
  paneLocalCenterCells,
  paneWorldCenterCells,
  SCULPTED_GLASS_PANES,
  SCULPTED_GLASS_SHATTER_THRESHOLD,
  SCULPTED_GLASS_ZONE,
  syncCockpitWindshieldDamage,
  VEHICLE_GLASS_FRIT_OPTICAL_ROLE,
  VEHICLE_GLASS_SHARD_SPEC,
  VEHICLE_GLASS_SHATTER_THRESHOLD,
} from '../page/vehicle-damage-glass.ts'
import { extractSculptedPaneGeometry } from '../page/sculpted-car-measure.ts'
import { SCULPTED_PANEL_INDEX } from '../page/vehicle-damage-map.ts'
import {
  VEHICLE_DAMAGE_VERTEX_WGSL,
  VEHICLE_DAMAGE_WGSL,
  VEHICLE_GLASS_CRACK_SPEC,
} from '../page/vehicle-damage-wgsl.ts'
import { composeSculptedCarShaders } from '../page/vehicle-pbr-compose.ts'

const ok = (msg) => console.log(`  ok   ${msg}`)
const RUN_GPU = process.argv.includes('--gpu')

const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x))
const mix = (a, b, t) => a + (b - a) * t
const fract = (x) => x - Math.floor(x)
const smoothstep = (e0, e1, x) => {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

function extractFnBody(wgsl, fnName) {
  const idx = wgsl.indexOf(`fn ${fnName}(`)
  assert.ok(idx >= 0, `missing WGSL function "${fnName}"`)
  const open = wgsl.indexOf('{', idx)
  assert.ok(open > idx, `missing opening brace for "${fnName}"`)
  let depth = 0
  for (let i = open; i < wgsl.length; i++) {
    if (wgsl[i] === '{') depth++
    else if (wgsl[i] === '}' && --depth === 0) return wgsl.slice(open, i + 1)
  }
  throw new Error(`unclosed function body for "${fnName}"`)
}

// ── Synthetic glTF 2.0 binary (.glb) builder for B2 & M1 decode verification ─

function buildGlassFixtureGlb() {
  // Real-proportioned windshield (bottom y=0.96, x=1.10, z in [-0.75, 0.75]; top y=1.38, x=0.27, z in [-0.62, 0.62]),
  // opaque ceramic-frit border sharing the `Glass_Windshield` node, opaque `Door_FL` with clear door glass + frit,
  // clear `Backlight`, and body shell.
  const chunks = []
  let byteOffset = 0
  const bufferViews = []
  const accessors = []

  const pushTyped = (arr, componentType, type) => {
    const pad = (4 - (byteOffset & 3)) & 3
    if (pad) {
      chunks.push(new Uint8Array(pad))
      byteOffset += pad
    }
    const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength)
    const bvIdx = bufferViews.length
    bufferViews.push({ buffer: 0, byteOffset, byteLength: u8.byteLength })
    chunks.push(u8)
    byteOffset += u8.byteLength
    const count = type === 'VEC3' ? arr.length / 3 : arr.length
    const accIdx = accessors.length
    accessors.push({ bufferView: bvIdx, componentType, count, type })
    return accIdx
  }

  const makeQuadPrim = (verts, normal, matIndex) => {
    const pos = new Float32Array(verts.flat())
    const nrm = new Float32Array([normal, normal, normal, normal].flat())
    const idx = new Uint16Array([0, 1, 2, 0, 2, 3])
    return {
      attributes: {
        POSITION: pushTyped(pos, 5126, 'VEC3'),
        NORMAL: pushTyped(nrm, 5126, 'VEC3'),
      },
      indices: pushTyped(idx, 5123, 'SCALAR'),
      material: matIndex,
    }
  }

  // Materials:
  // 0: Body paint (opaque)
  // 1: Solar glass (transmissive, opticalRole solar_glass = 1)
  // 2: Ceramic | screen border (opaque, opticalRole ceramic_frit = 7 via manifest rule)
  // 3: Opaque generic trim sharing pane node (tests B2 batch.glass guard even without role 7)
  const materials = [
    { name: 'VLR urethane', pbrMetallicRoughness: { baseColorFactor: [0.8, 0.2, 0.1, 1], roughnessFactor: 0.2, metallicFactor: 0.7 } },
    { name: 'Solar glass', pbrMetallicRoughness: { baseColorFactor: [0.1, 0.14, 0.16, 1], roughnessFactor: 0.05, metallicFactor: 0 }, extensions: { KHR_materials_transmission: { transmissionFactor: 0.92 } } },
    { name: 'Ceramic | screen border', pbrMetallicRoughness: { baseColorFactor: [0.02, 0.02, 0.02, 1], roughnessFactor: 0.45, metallicFactor: 0 } },
    { name: 'Trim | rubber seal', pbrMetallicRoughness: { baseColorFactor: [0.04, 0.04, 0.04, 1], roughnessFactor: 0.7, metallicFactor: 0 } },
  ]

  const wsVerts = [
    [1.10, 0.96, -0.75],
    [1.10, 0.96, 0.75],
    [0.27, 1.38, 0.62],
    [0.27, 1.38, -0.62],
  ]
  const fritVerts = [
    [1.12, 0.94, -0.77],
    [1.12, 0.94, 0.77],
    [0.25, 1.40, 0.64],
    [0.25, 1.40, -0.64],
  ]
  const sealVerts = [
    [1.13, 0.93, -0.78],
    [1.13, 0.93, 0.78],
    [0.24, 1.41, 0.65],
    [0.24, 1.41, -0.65],
  ]
  const blVerts = [
    [-1.45, 1.02, -0.64],
    [-1.45, 1.02, 0.64],
    [-0.78, 1.36, 0.54],
    [-0.78, 1.36, -0.54],
  ]
  const doorGlassVerts = [
    [0.55, 0.96, -0.82],
    [-0.35, 0.96, -0.82],
    [-0.30, 1.34, -0.66],
    [0.40, 1.34, -0.66],
  ]
  const bodyVerts = [
    [-2.0, 0.4, -0.9],
    [2.0, 0.4, -0.9],
    [2.0, 0.4, 0.9],
    [-2.0, 0.4, 0.9],
  ]

  const meshes = [
    { name: 'BodyMesh', primitives: [makeQuadPrim(bodyVerts, [0, 1, 0], 0)] },
    // Single Windshield mesh containing clear glass + opaque ceramic frit + opaque rubber seal (matches real Valor GLB!).
    {
      name: 'WindshieldMesh',
      primitives: [
        makeQuadPrim(wsVerts, [0.45, 0.89, 0], 1),
        makeQuadPrim(fritVerts, [0.45, 0.89, 0], 2),
        makeQuadPrim(sealVerts, [0.45, 0.89, 0], 3),
      ],
    },
    { name: 'BacklightMesh', primitives: [makeQuadPrim(blVerts, [-0.45, 0.89, 0], 1)] },
    {
      name: 'DoorFLGlassMesh',
      primitives: [
        makeQuadPrim(doorGlassVerts, [0, 0.25, -0.97], 1),
        makeQuadPrim(doorGlassVerts, [0, 0.25, -0.97], 2),
      ],
    },
  ]

  const nodes = [
    { name: 'Exterior', children: [1, 2, 3, 4] },
    { name: 'Body', mesh: 0 },
    { name: 'Glass_Windshield', mesh: 1, extras: { pane: 'Windshield' } },
    { name: 'Glass_Backlight', mesh: 2, extras: { pane: 'Backlight' } },
    { name: 'Door_FL', children: [5] },
    { name: 'Glass_Door_FL', mesh: 3, extras: { pane: 'Door_FL' } },
  ]

  const binPad = (4 - (byteOffset & 3)) & 3
  if (binPad) {
    chunks.push(new Uint8Array(binPad))
    byteOffset += binPad
  }
  const binBuf = new Uint8Array(byteOffset)
  let off = 0
  for (const c of chunks) { binBuf.set(c, off); off += c.byteLength }

  const gltf = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ name: 'GlassFixture', nodes: [0] }],
    buffers: [{ byteLength: binBuf.byteLength }],
    bufferViews,
    accessors,
    materials,
    meshes,
    nodes,
  }
  const jsonBytesRaw = new TextEncoder().encode(JSON.stringify(gltf))
  const jsonPad = (4 - (jsonBytesRaw.byteLength & 3)) & 3
  const jsonLen = jsonBytesRaw.byteLength + jsonPad
  const totalLen = 12 + 8 + jsonLen + 8 + binBuf.byteLength
  const glb = new ArrayBuffer(totalLen)
  const dv = new DataView(glb)
  const u8 = new Uint8Array(glb)
  dv.setUint32(0, 0x46546c67, true)
  dv.setUint32(4, 2, true)
  dv.setUint32(8, totalLen, true)
  dv.setUint32(12, jsonLen, true)
  dv.setUint32(16, 0x4e4f534a, true)
  u8.set(jsonBytesRaw, 20)
  for (let i = 0; i < jsonPad; i++) u8[20 + jsonBytesRaw.byteLength + i] = 0x20
  const binChunkStart = 20 + jsonLen
  dv.setUint32(binChunkStart, binBuf.byteLength, true)
  dv.setUint32(binChunkStart + 4, 0x004e4942, true)
  u8.set(binBuf, binChunkStart + 8)
  return glb
}

// ── CPU mathematical mirror of vehicleDamageGlassCrack ──────────────────────

function deformHash(p) {
  return fract(Math.sin(p[0] * 127.1 + p[1] * 311.7 + p[2] * 74.7) * 43758.5453)
}

function deformNoise(p) {
  const c = [Math.floor(p[0]), Math.floor(p[1]), Math.floor(p[2])]
  const f = [p[0] - c[0], p[1] - c[1], p[2] - c[2]]
  const e = f.map((v) => v * v * (3 - 2 * v))
  const h = (dx, dy, dz) => deformHash([c[0] + dx, c[1] + dy, c[2] + dz])
  return mix(
    mix(mix(h(0, 0, 0), h(1, 0, 0), e[0]), mix(h(0, 1, 0), h(1, 1, 0), e[0]), e[1]),
    mix(mix(h(0, 0, 1), h(1, 0, 1), e[0]), mix(h(0, 1, 1), h(1, 1, 1), e[0]), e[1]),
    e[2],
  )
}

function glassZoneFromVert(ids, rest, localN) {
  if (ids[0] === 1 || ids[3] === 5 || ids[3] === 7) return 2
  if (ids[0] === 2 || ids[3] === 6 || ids[3] === 8) return 3
  const ax = Math.abs(localN[0]), ay = Math.abs(localN[1]), az = Math.abs(localN[2])
  if (az > 0.58 && az > ax * 1.25) {
    const sideVal = Math.abs(rest[2]) < 1e-4 ? localN[2] : rest[2]
    return sideVal < 0 ? 2 : 3
  }
  if (ay > 0.96 && rest[0] > -24.0) return 0
  return rest[0] >= -4.0 ? 0 : 1
}

function glassHash2(cx, cy, zoneF) {
  return [
    deformHash([cx + 1.7, cy + 3.1, zoneF + 0.5]),
    deformHash([cx + 7.3, cy + 2.9, zoneF + 4.1]),
    deformHash([cx + 5.9, cy + 8.7, zoneF + 2.3]),
  ]
}

function evalGlassCrackModel({
  ids = [0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED],
  rest = [28, 42, 4],
  localN = [0.5, 0.866, 0.0],
  opticsY = 0.92,
  flagsY = 0.0,
  flagsW = 1.0,
  metal = 0.0,
  extra0Z = 0.0,
  glassCrack = [0, 0, 0, 0],
  fw = 0.04,
}) {
  const isWindowGlass =
    opticsY > 0.001 && flagsY < 0.5 && flagsW < 1.5 && metal < 0.9 && ids[3] !== 12 && ids[3] !== 13
  const fritClear = 1 - clamp(extra0Z, 0, 1)
  if (!(isWindowGlass && fritClear > 0.001)) {
    return { normalSlope: [0, 0], alphaBoost: 0, frost: 0, zone: -1 }
  }
  const nLen = Math.hypot(localN[0], localN[1], localN[2])
  const nUnit = nLen > 1e-4 ? [localN[0] / nLen, localN[1] / nLen, localN[2] / nLen] : [0, 1, 0]
  const zone = glassZoneFromVert(ids, rest, nUnit)
  const crack = clamp(glassCrack[zone] ?? 0, 0, 1)
  if (!(crack > 0.001)) {
    return { normalSlope: [0, 0], alphaBoost: 0, frost: 0, zone }
  }
  const zoneF = zone
  const rakeSign = zone === 0 ? -0.57 : 0.57
  const p2 = zone >= 2 ? [rest[0], rest[1]] : [rest[2], rest[1] * 0.82 + rest[0] * rakeSign]
  const cellSize = 22.0
  const qx = p2[0] / cellSize + (zoneF * 1.37 + 0.41)
  const qy = p2[1] / cellSize + (zoneF * 0.89 + 0.27)
  const bx = Math.floor(qx), by = Math.floor(qy)
  let bestD2 = 1e9, secondD2 = 1e9, bestDx = 0, bestDy = 0, hubSeed = 0.5
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = bx + ox, cy = by + oy
      const h = glassHash2(cx, cy, zoneF)
      const hx = cx + 0.5 + (h[0] - 0.5) * 0.56
      const hy = cy + 0.5 + (h[1] - 0.5) * 0.56
      const dx = qx - hx, dy = qy - hy
      const d2 = dx * dx + dy * dy
      if (d2 < bestD2) {
        secondD2 = bestD2
        bestD2 = d2
        bestDx = dx
        bestDy = dy
        hubSeed = h[2]
      } else if (d2 < secondD2) {
        secondD2 = d2
      }
    }
  }
  const bvx = bestDx * cellSize, bvy = bestDy * cellSize
  const radial = Math.sqrt(Math.max(bestD2, 0)) * cellSize
  const secondDist = Math.sqrt(Math.max(secondD2, bestD2)) * cellSize
  const edgeDist = Math.max(secondDist - radial, 0)
  const angle = Math.atan2(bvy, bvx + 1e-5)

  const fSafe = Math.max(fw, 0)
  const aaWidth = Math.max(0.07, fSafe * 1.15)
  const normalAA = 1 - smoothstep(0.14, 0.44, fSafe)
  const veinAA = 1 - smoothstep(0.16, 0.52, fSafe)

  const sev = clamp(crack * (1.28 - 0.28 * crack), 0, 1)
  const jag = (deformNoise([rest[0] * 0.28 + 2.3, rest[1] * 0.28 + 5.1, rest[2] * 0.28 + 1.7]) - 0.5) * 0.42

  const spokeFreq = 9 + Math.floor(hubSeed * 5)
  const spokePhase = angle * spokeFreq + jag + Math.sin(radial * 0.38 + hubSeed * 6.2831853) * 0.18
  const spokeSin = Math.sin(spokePhase)
  const spokeDist = Math.abs(spokeSin) * Math.max(radial, 1.2) / spokeFreq
  const primarySpoke = 1 - smoothstep(0.06, 0.19 + aaWidth, spokeDist)

  const secFreq = spokeFreq * 2
  const secPhase = angle * secFreq - jag * 1.35 + Math.cos(radial * 0.52 + hubSeed * 3.1415926) * 0.24
  const secDist = Math.abs(Math.sin(secPhase)) * Math.max(radial, 1.5) / secFreq
  const secSpoke = (1 - smoothstep(0.04, 0.13 + aaWidth, secDist)) * smoothstep(0.24, 0.68, sev)
  const spokes = Math.max(primarySpoke, secSpoke * 0.74)

  const sector = Math.floor((angle + 3.14159265) * (spokeFreq / 3.14159265))
  const ringShift = deformHash([sector, Math.floor(hubSeed * 19), zoneF + 1]) * 3.14159265
  const ringFreq = 0.72
  const ringWave = Math.sin(radial * ringFreq + ringShift + jag * 1.25)
  const ringDist = Math.abs(ringWave) / ringFreq
  const primaryRing = 1 - smoothstep(0.05, 0.16 + aaWidth, ringDist)
  const secRingWave = Math.sin(radial * (ringFreq * 2.0) + ringShift * 1.7 - jag * 0.9)
  const secRingDist = Math.abs(secRingWave) / (ringFreq * 2.0)
  const secRing = (1 - smoothstep(0.04, 0.12 + aaWidth, secRingDist)) * smoothstep(0.32, 0.78, sev)
  const rings = Math.max(primaryRing, secRing * 0.72) * smoothstep(1.1, 2.8, radial)

  const core = (1 - smoothstep(0.45, 2.2 + sev * 1.8, radial)) * smoothstep(0.06, 0.52, sev)
  const reach = mix(11.5, 28.0, smoothstep(0.04, 0.88, sev))
  const radialEnv = 1 - smoothstep(reach * 0.52, reach, radial)
  const spider = clamp(Math.max(Math.max(spokes, rings * 0.86), core), 0, 1) * radialEnv
  const webSeam = (1 - smoothstep(0.07, 0.26 + aaWidth, edgeDist)) * smoothstep(0.32, 0.82, sev)
  const vein = clamp(Math.max(spider, webSeam * 0.78), 0, 1)

  const invRad = 1 / Math.sqrt(Math.max(bvx * bvx + bvy * bvy, 1e-6))
  const rdx = bvx * invRad, rdy = bvy * invRad
  const tdx = -rdy, tdy = rdx
  const spokeSign = spokeSin >= 0 ? 1 : -1
  const ringSign = ringWave >= 0 ? 1 : -1
  const fsx = tdx * (spokeSign * spokes * 0.52) + rdx * (ringSign * rings * 0.34)
  const fsy = tdy * (spokeSign * spokes * 0.52) + rdy * (ringSign * rings * 0.34)
  const slopeScale = sev * radialEnv * normalAA * fritClear
  const normalSlope = [clamp(fsx * slopeScale, -0.55, 0.55), clamp(fsy * slopeScale, -0.55, 0.55)]

  const meanVein = sev * radialEnv * 0.24
  const veinFiltered = mix(meanVein, vein * sev, veinAA)
  const coreFiltered = mix(sev * radialEnv * 0.08, core * sev, veinAA)
  const frost = clamp((veinFiltered * 0.88 + coreFiltered * 0.52 + sev * sev * 0.14 * radialEnv) * fritClear, 0, 1)
  const alphaBoost = clamp((veinFiltered * 0.58 + coreFiltered * 0.40 + sev * 0.10 * radialEnv) * fritClear, 0, 0.85)
  return { normalSlope, alphaBoost, frost, zone }
}

// ── 1. WGSL composition, single-exit, Dawn anchor, hygiene & lint ────────────
{
  assert.ok(SCULPTED_CAR_COLOR_WGSL.includes(VEHICLE_DAMAGE_WGSL), 'COLOR WGSL embeds VEHICLE_DAMAGE_WGSL')
  assert.equal(SCULPTED_CAR_SHADOW_WGSL.includes('vehicleDamageGlassCrack'), false, 'SHADOW must never pull in glass crack hook')
  assert.equal(VEHICLE_DAMAGE_WGSL.includes('`'), false, 'WGSL must contain zero backticks')
  assert.equal(VEHICLE_DAMAGE_WGSL.includes('discard'), false, 'damage WGSL must contain zero discard statements')

  const fragTail = VEHICLE_DAMAGE_WGSL.slice(VEHICLE_DAMAGE_VERTEX_WGSL.length)
  assert.ok(fragTail.includes('var outMod = VehicleGlassCrackMod(vec2f(0.0), 0.0, 0.0);'), 'Dawn uniform-CF probe anchor present in vehicleDamageGlassCrack')

  for (const fn of ['vehicleGlassZoneFromVert', 'vehicleGlassHash2', 'vehicleDamageGlassCrack']) {
    const body = extractFnBody(VEHICLE_DAMAGE_WGSL, fn)
    const returns = body.match(/\breturn\b/g) ?? []
    assert.equal(returns.length, 1, `${fn} must remain single-exit (found ${returns.length} returns)`)
  }

  const zoneBody = extractFnBody(VEHICLE_DAMAGE_WGSL, 'vehicleGlassZoneFromVert')
  assert.equal(zoneBody.includes('localN.x >'), false, 'B1: must not branch on localN.x sign (two-sided glass inner shells flip normal)')
  assert.equal(zoneBody.includes('localN.x <'), false, 'B1: must not branch on localN.x sign')
  assert.ok(zoneBody.includes(`rest.x >= ${VEHICLE_GLASS_CRACK_SPEC.frontRearSplitRestX}.0`), 'B1: front/rear split uses sign-invariant rest.x')

  const glassBody = extractFnBody(VEHICLE_DAMAGE_WGSL, 'vehicleDamageGlassCrack')
  assert.ok(glassBody.includes(`if (crack > ${VEHICLE_GLASS_CRACK_SPEC.crackNoopEps})`), 'strict crack <= 0.001 no-op pinned')
  assert.ok(glassBody.includes(`m.flags.w < ${VEHICLE_GLASS_CRACK_SPEC.maxWindowOpticalRole}`), 'ceramic-frit (7.0), mirror (6.0) & lamp lens (2..5) exclusion pinned')
  assert.ok(glassBody.includes(`let normalAA = 1.0 - smoothstep(${VEHICLE_GLASS_CRACK_SPEC.normalAaStartFw}, ${VEHICLE_GLASS_CRACK_SPEC.normalAaEndFw}, fSafe);`), 'normal AA fade pinned')
  assert.ok(glassBody.includes(`let veinAA = 1.0 - smoothstep(${VEHICLE_GLASS_CRACK_SPEC.veinAaStartFw}, ${VEHICLE_GLASS_CRACK_SPEC.veinAaEndFw}, fSafe);`), 'vein AA fade pinned')
  assert.ok(glassBody.includes(`let cellSize = ${VEHICLE_GLASS_CRACK_SPEC.voronoiCellSizeFine}.0;`), 'Voronoi hub cell scale pinned')
  assert.equal(glassBody.includes('panelUV('), false, 'Minor 4: zone-aligned continuous 2D projection replaces panelUV 45-deg switch')

  // Verify settled Early-Z entry points remain zero-discard.
  const composed = composeSculptedCarShaders()
  for (const fn of ['fs_sculpted', 'fs_sculpted_vel', 'fs_sculpted_glass', 'fs_sculpted_glass_vel', 'fs_sculpted_aux']) {
    assert.equal(extractFnBody(composed.color, fn).includes('discard'), false, `${fn} must remain zero-discard`)
  }

  // Zero WGSL reserved keywords declared.
  const reserved = ['patch', 'half', 'far', 'filter', 'sample', 'cast', 'pass', 'from', 'meta']
  for (const word of reserved) {
    const declRe = new RegExp(`\\b(?:let|var)\\s+${word}\\b|\\b${word}\\s*:`)
    assert.equal(declRe.test(VEHICLE_DAMAGE_WGSL), false, `WGSL must not declare reserved identifier "${word}"`)
  }

  // Vehicle-agnostic hygiene & pipeline-registry-lint.
  const forbiddenVehicleTokens = ['valor', 'duelist', 'marconi', 'hoshi', 'toro', 'caliber', 'viper', 'camaro', 'mustang']
  for (const rel of ['engine/page/vehicle-damage-glass.ts', 'engine/page/sculpted-car-measure.ts', 'engine/page/vehicle-damage-wgsl.ts']) {
    const src = readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8')
    const lower = src.toLowerCase()
    for (const tok of forbiddenVehicleTokens) {
      assert.equal(lower.includes(tok), false, `${rel} must remain strictly vehicle-agnostic (found "${tok}")`)
    }
    const lintErrors = lintSource(rel, src)
    assert.equal(lintErrors.length, 0, `${rel} has 0 pipeline-registry-lint violations`)
  }
  ok('WGSL composition, single-exit, B1/Minor4 pins, Dawn anchor, vehicle-agnostic & pipeline-registry lint')
}

// ── 2. 6-pane -> 4-zone mapping (including two-sided inner shells & sunroofs) ─
{
  assert.equal(SCULPTED_GLASS_PANES.length, 6)
  const expected = new Map([
    ['Windshield', { paneId: SCULPTED_PANE_ID.WINDSHIELD, zone: SCULPTED_GLASS_ZONE.FRONT, ownerPanel: null }],
    ['Backlight', { paneId: SCULPTED_PANE_ID.BACKLIGHT, zone: SCULPTED_GLASS_ZONE.REAR, ownerPanel: null }],
    ['Door_FL', { paneId: SCULPTED_PANE_ID.DOOR_FL, zone: SCULPTED_GLASS_ZONE.LEFT, ownerPanel: SCULPTED_PANEL_INDEX.DOOR_L }],
    ['Door_FR', { paneId: SCULPTED_PANE_ID.DOOR_FR, zone: SCULPTED_GLASS_ZONE.RIGHT, ownerPanel: SCULPTED_PANEL_INDEX.DOOR_R }],
    ['Quarter_L', { paneId: SCULPTED_PANE_ID.QUARTER_L, zone: SCULPTED_GLASS_ZONE.LEFT, ownerPanel: null }],
    ['Quarter_R', { paneId: SCULPTED_PANE_ID.QUARTER_R, zone: SCULPTED_GLASS_ZONE.RIGHT, ownerPanel: null }],
  ])
  for (const p of SCULPTED_GLASS_PANES) {
    const exp = expected.get(p.name)
    assert.ok(exp, `unexpected pane ${p.name}`)
    assert.equal(p.paneId, exp.paneId)
    assert.equal(p.zone, exp.zone)
    assert.equal(p.ownerPanel, exp.ownerPanel)
  }

  // B1 regression detector: BOTH outward (+N) AND inward (-N) normals of two-sided glass shells map identically!
  const shellCases = [
    ['coupe windshield', [0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [32, 44, 0], [0.50, 0.86, 0.05], 0],
    ['van upright windshield', [0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [40, 56, 8], [0.96, 0.25, 0.12], 0],
    ['fastback raked backlight', [0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [-35, 42, 0], [-0.38, 0.92, 0.06], 1],
    ['SUV upright backlight', [0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [-50, 52, -4], [-0.98, 0.18, -0.05], 1],
    ['Door_FL', [SCULPTED_BONE.DOOR_FL, 0, 0, SCULPTED_PART_ID.DOOR_FL], [4, 40, -32], [0.05, 0.25, -0.96], 2],
    ['Door_FR', [SCULPTED_BONE.DOOR_FR, 0, 0, SCULPTED_PART_ID.DOOR_FR], [4, 40, 32], [0.05, 0.25, 0.96], 3],
    ['Quarter_L', [0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [-24, 42, -31], [-0.10, 0.28, -0.95], 2],
    ['Quarter_R', [0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [-24, 42, 31], [-0.10, 0.28, 0.95], 3],
    ['front glass roof / sunroof', [0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [2, 54, 0], [0.0, 1.0, 0.0], 0],
    ['rear glass roof / panoramic sunroof', [0, 0, 0, SCULPTED_PART_ID.GLASS_FIXED], [-14, 54, 0], [0.0, 0.99, 0.0], 0],
  ]
  for (const [label, ids, rest, outN, expZone] of shellCases) {
    assert.equal(glassZoneFromVert(ids, rest, outN), expZone, `${label} outer shell -> zone ${expZone}`)
    const inN = [-outN[0], -outN[1], -outN[2]]
    assert.equal(glassZoneFromVert(ids, rest, inN), expZone, `B1: ${label} inner shell (-N) -> zone ${expZone}`)
  }
  ok('6-pane -> 4-zone mapping across outer & inner two-sided shells, SUV/van & sunroof (B1, Minor 3)')
}

// ── 3. WGSL vehicleDamageGlassCrack no-op, exclusions, monotonicity & AA ─────
{
  for (const c of [0, 0.0005, 0.001, -0.2]) {
    const r = evalGlassCrackModel({ glassCrack: [c, c, c, c], fw: 0.03 })
    assert.deepEqual(r.normalSlope, [0, 0], `crack=${c} normalSlope == 0`)
    assert.equal(r.alphaBoost, 0, `crack=${c} alphaBoost == 0`)
    assert.equal(r.frost, 0, `crack=${c} frost == 0`)
  }

  // B1 + Minor 4: exact parity between outer (+N) & inner (-N) glass sheets AND across curved 45-deg windshield!
  const outerWs = evalGlassCrackModel({ rest: [28, 42, 4], localN: [0.50, 0.866, 0.0], glassCrack: [0.68, 0, 0, 0], fw: 0.04 })
  const innerWs = evalGlassCrackModel({ rest: [28, 42, 4], localN: [-0.50, -0.866, 0.0], glassCrack: [0.68, 0, 0, 0], fw: 0.04 })
  assert.deepEqual(innerWs, outerWs, 'B1: inner & outer windshield shells produce identical spiderweb cracks')
  const below45 = evalGlassCrackModel({ rest: [28, 42, 4], localN: [0.70, 0.714, 0.0], glassCrack: [0.68, 0, 0, 0], fw: 0.04 })
  const above45 = evalGlassCrackModel({ rest: [28, 42, 4], localN: [0.714, 0.70, 0.0], glassCrack: [0.68, 0, 0, 0], fw: 0.04 })
  assert.deepEqual(above45, below45, 'Minor 4: curved windshield crossing 45 deg has zero projection seam')

  const excluded = [
    { label: 'ceramic frit role 7', flagsW: 7.0 },
    { label: 'ceramic frit extra0.z', extra0Z: 1.0 },
    { label: 'electrochromic mirror role 6', flagsW: 6.0 },
    { label: 'metallic mirror', metal: 0.95 },
    { label: 'projector lens role 2', flagsW: 2.0 },
    { label: 'tail lens role 3', flagsW: 3.0 },
    { label: 'front lamp partId 12', ids: [0, 0, 0, SCULPTED_PART_ID.LAMPS_FRONT] },
    { label: 'rear lamp partId 13', ids: [0, 0, 0, SCULPTED_PART_ID.LAMPS_REAR] },
    { label: 'interior cabin crystal', flagsY: 1.0 },
    { label: 'opaque body paint', opticsY: 0.0 },
  ]
  for (const ex of excluded) {
    const r = evalGlassCrackModel({ ...ex, glassCrack: [1, 1, 1, 1], fw: 0.03 })
    assert.deepEqual(r.normalSlope, [0, 0], `${ex.label} normalSlope == 0`)
    assert.equal(r.alphaBoost, 0, `${ex.label} alphaBoost == 0`)
    assert.equal(r.frost, 0, `${ex.label} frost == 0`)
  }

  const patchStats = (crack, fw, shift = 0) => {
    let frostSum = 0, alphaSum = 0, slopeSum = 0, maxSlope = 0, maxFrost = 0
    const samples = []
    for (let j = 0; j < 12; j++) {
      for (let i = 0; i < 12; i++) {
        const rest = [24 + i * 1.4 + shift, 40 + j * 1.1 + shift, -12 + i * 2.1 + shift]
        const r = evalGlassCrackModel({ rest, glassCrack: [crack, 0, 0, 0], fw })
        const sl = Math.hypot(r.normalSlope[0], r.normalSlope[1])
        frostSum += r.frost
        alphaSum += r.alphaBoost
        slopeSum += sl
        if (sl > maxSlope) maxSlope = sl
        if (r.frost > maxFrost) maxFrost = r.frost
        samples.push(r)
      }
    }
    const n = 144
    return { meanFrost: frostSum / n, meanAlpha: alphaSum / n, meanSlope: slopeSum / n, maxSlope, maxFrost, samples }
  }

  const levels = [0.15, 0.40, 0.68, 0.85, 1.0].map((c) => patchStats(c, 0.04))
  for (let k = 1; k < levels.length; k++) {
    assert.ok(levels[k].meanFrost > levels[k - 1].meanFrost, `meanFrost increases monotonically step ${k}`)
    assert.ok(levels[k].meanAlpha > levels[k - 1].meanAlpha, `meanAlpha increases monotonically step ${k}`)
    assert.ok(levels[k].meanSlope > levels[k - 1].meanSlope, `meanSlope increases monotonically step ${k}`)
  }
  assert.ok(levels[2].maxSlope > 0.12 && levels[2].maxFrost > 0.35, 'close-up spiderweb produces crisp veins & refractive normal tilt')

  const far = patchStats(0.68, 0.68)
  assert.equal(far.maxSlope, 0, 'far distance (fw=0.68) fades refractive normalSlope to exact 0')
  assert.ok(far.meanFrost > 0.05 && far.meanAlpha > 0.03, 'far distance preserves smooth spatial-mean frost haze')

  const jitA = patchStats(0.65, 0.50, 0)
  const jitB = patchStats(0.65, 0.50, 0.25)
  const meanFrostDiff = jitA.samples.reduce((s, a, idx) => s + Math.abs(a.frost - jitB.samples[idx].frost), 0) / jitA.samples.length
  assert.ok(meanFrostDiff < 0.02, `half-pixel jitter stability at fw=0.50 (diff=${meanFrostDiff.toFixed(4)})`)
  ok('vehicleDamageGlassCrack no-op, exclusions, shell parity, zero 45-deg seam, monotonicity & AA')
}

// ── 4. evaluateVehicleGlassDamage: threshold shatter, seed=null, door inherit ─
{
  assert.equal(VEHICLE_GLASS_SHATTER_THRESHOLD, SCULPTED_GLASS_SHATTER_THRESHOLD)
  assert.equal(VEHICLE_GLASS_SHATTER_THRESHOLD, 0.72)

  // Minor 1: streamed-in already-broken / wrecked car with prevShatteredMask = null seeds cleanly with 0 transitions!
  const seededWreck = evaluateVehicleGlassDamage({ glassCrack: [1, 1, 1, 1], wrecked: true }, 0, null)
  assert.equal(seededWreck.newlyShattered.length, 0, 'Minor 1: prevShatteredMask=null seeds wreck with zero bursts')
  assert.equal(seededWreck.newlyShatteredMask, 0)
  assert.equal(seededWreck.shouldPlayShatterSfx, false)
  assert.equal(seededWreck.windshieldShattered, true)
  assert.ok(seededWreck.panes.every((p) => p.shattered && p.hidden))

  const intact = evaluateVehicleGlassDamage({ glassCrack: [0, 0, 0, 0] }, 0, 0)
  assert.equal(intact.shatteredPaneMask, 0)
  assert.equal(intact.newlyShattered.length, 0)
  assert.equal(intact.windshieldShattered, false)

  const cracked = evaluateVehicleGlassDamage({ glassCrack: [0.52, 0.30, 0.0, 0.68] }, 0, intact.shatteredPaneMask)
  assert.equal(cracked.shatteredPaneMask, 0)
  assert.equal(cracked.panes[0].status, 'cracked')
  assert.equal(cracked.panes[2].status, 'intact')

  const f1 = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.0, 0.68] }, 0, cracked.shatteredPaneMask)
  assert.equal(f1.windshieldShattered, true)
  assert.equal(f1.newlyShattered.length, 1)
  assert.equal(f1.newlyShattered[0].pane.name, 'Windshield')
  assert.equal(f1.shouldPlayShatterSfx, true)

  const f2 = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.0, 0.68] }, 0, f1.shatteredPaneMask)
  assert.equal(f2.newlyShattered.length, 0, 'zero duplicate shatter bursts on subsequent frames')
  assert.equal(f2.shouldPlayShatterSfx, false)

  const doorLBit = 1 << SCULPTED_PANEL_INDEX.DOOR_L
  const doorRBit = 1 << SCULPTED_PANEL_INDEX.DOOR_R
  const fDoorL = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.45, 0.68] }, doorLBit, f2.shatteredPaneMask)
  assert.equal(fDoorL.panes[2].status, 'detached', 'Door_FL inherits doorL detachment')
  assert.equal(fDoorL.panes[4].status, 'cracked', 'Quarter_L stays mounted on body when doorL detaches')
  assert.equal(fDoorL.newlyShattered.length, 0, 'door detachment alone spawns zero shatter bursts')

  const fLeftShatter = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.72, 0.68] }, doorLBit, fDoorL.shatteredPaneMask)
  assert.deepEqual(fLeftShatter.newlyShattered.map((p) => p.pane.name), ['Quarter_L'])

  const fRightShatter = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.72, 1.0] }, doorLBit, fLeftShatter.shatteredPaneMask)
  assert.deepEqual(fRightShatter.newlyShattered.map((p) => p.pane.name), ['Door_FR', 'Quarter_R'])

  const fDoorR = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0.30, 0.72, 1.0] }, doorLBit | doorRBit, fRightShatter.shatteredPaneMask)
  assert.equal(fDoorR.newlyShattered.length, 0)
  assert.equal(fDoorR.repairedPaneMask, 0)

  const repaired = evaluateVehicleGlassDamage({ glassCrack: [0, 0, 0, 0] }, 0, fDoorR.shatteredPaneMask)
  assert.equal(repaired.shatteredPaneMask, 0)
  assert.equal(repaired.windshieldShattered, false)
  const reShatter = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0, 0, 0] }, 0, repaired.shatteredPaneMask)
  assert.equal(reShatter.newlyShattered.length, 1)

  const customHeld = evaluateVehicleGlassDamage({ glassCrack: [0.85, 0, 0, 0] }, 0, 0, { shatterThreshold: 1.0 })
  assert.equal(customHeld.windshieldShattered, false)
  assert.equal(customHeld.hiddenMask.shatteredGlass, 0)
  ok('evaluateVehicleGlassDamage threshold shatter, null-seed, door inheritance, single-fire & repair')
}

// ── 5. emitGlassShatterShards (crumbs.ts reuse, counts, SFX caps, SF coords) ─
{
  const bursts = []
  const sfxCalls = []
  const mockCrumbs = {
    burst(at, radius, count, colour, edge, lasts, fast, shard) {
      bursts.push({ at: [...at], radius, count, colour: [...colour], edge, lasts, fast, shard })
    },
  }
  const mockAudio = {
    shatterGlass(at, intensity) {
      sfxCalls.push({ kind: 'shatterGlass', at: [...at], intensity })
    },
  }

  const sfPose = {
    at: [516000, 120, 664000],
    rot: [0, Math.SQRT1_2, 0, Math.SQRT1_2],
    manifest: VALOR_DUELIST_MANIFEST,
  }
  const fShatter = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0, 0, 0] }, 0, 0)
  const emitted = emitGlassShatterShards(mockCrumbs, fShatter.newlyShattered, sfPose, mockAudio)
  const wsSpec = VEHICLE_GLASS_SHARD_SPEC.byPaneId[SCULPTED_PANE_ID.WINDSHIELD]
  assert.equal(emitted.panesShattered, 1)
  assert.equal(emitted.shardsEmitted, wsSpec.shards + wsSpec.dice)
  assert.equal(emitted.sfxTriggered, 1)
  assert.equal(bursts.length, 2)
  assert.ok(bursts.every((b) => b.shard === true))
  const localWs = paneLocalCenterCells(SCULPTED_PANE_ID.WINDSHIELD, null, VALOR_DUELIST_MANIFEST)
  const worldWs = paneWorldCenterCells(SCULPTED_PANE_ID.WINDSHIELD, sfPose)
  assert.ok(Math.abs(worldWs[0] - sfPose.at[0]) < 1e-6)
  assert.ok(Math.abs(worldWs[2] - (sfPose.at[2] - localWs[0])) < 1e-5)

  // Minor 2: legacy carCrash fallback on a 6-pane wreck fires AT MOST 1 combined call (never 6 stacked crunches!).
  const crashFallbackCalls = []
  const allWreck = evaluateVehicleGlassDamage({ glassCrack: [1, 1, 1, 1], wrecked: true }, 0, 0)
  const wreckEmit = emitGlassShatterShards(mockCrumbs, allWreck.newlyShattered, sfPose, {
    carCrash(at, force, speed) { crashFallbackCalls.push({ at, force, speed }) },
  })
  assert.equal(wreckEmit.panesShattered, 6)
  assert.equal(crashFallbackCalls.length, 1, 'Minor 2: carCrash fallback fires at most once per multi-pane wreck')
  assert.equal(wreckEmit.sfxTriggered, 1)

  // Reduced-motion suppresses particles cleanly.
  const prevBurstCount = bursts.length
  const reduced = emitGlassShatterShards(mockCrumbs, fShatter.newlyShattered, { ...sfPose, reducedMotion: true }, mockAudio)
  assert.equal(reduced.shardsEmitted, 0)
  assert.equal(bursts.length, prevBurstCount)
  ok('emitGlassShatterShards crumbs.ts reuse, shard counts, single-capped SFX & f64 SF origins (Minor 2)')
}

// ── 6. B2 & M1 on a REAL decoded GLB fixture (ceramic frit + exact bounds) ──
{
  const decoded = await decodeSculptedGlb(buildGlassFixtureGlb(), {
    materials: VALOR_DUELIST_MANIFEST.materials,
    tierKind: 'hero',
    strictRig: false,
  })
  // B2: `Ceramic | screen border` decodes with opticalRole === 7 (`ceramic_frit`) and `m.flags.w === 7`.
  const fritMatIdx = decoded.materials.findIndex((m) => m.name === 'Ceramic | screen border')
  assert.ok(fritMatIdx >= 0)
  assert.equal(decoded.materials[fritMatIdx].opticalRole, SCULPTED_OPTICAL_ROLE_CODES.ceramic_frit)
  assert.equal(decoded.materials[fritMatIdx].opticalRole, VEHICLE_GLASS_FRIT_OPTICAL_ROLE)
  assert.equal(decoded.mats[fritMatIdx * 32 + 23], 7, 'm.flags.w packed as 7.0 in SculptedMaterial')
  assert.equal(isCeramicFritMaterial(decoded.materials[fritMatIdx].opticalRole), true)

  const opaqueBatch = decoded.batches.find((b) => !b.glass && !b.cabin)
  const glassBatch = decoded.batches.find((b) => b.glass)
  assert.ok(opaqueBatch && glassBatch, 'fixture decodes separate opaque & clear glass batches')

  // Opaque batch contains: Body (6 idx) + Windshield Ceramic frit (6 idx) + Windshield Rubber seal (6 idx, paneId=WINDSHIELD!) + Door_FL frit (6 idx) = 24 indices.
  const wsShatter = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0, 0, 0] }, 0, 0)
  // Clear glass batch skips shattered windshield cleanly (leaves Backlight 6 + Door_FL 6 = 12 indices).
  const glassSpans = filterSculptedGlassRanges(glassBatch.partRanges, wsShatter.hiddenMask, undefined, [], { batchGlass: true })
  assert.equal(glassSpans.reduce((s, sp) => s + sp.count, 0), 12, 'B2: shattered clear windshield skipped from glass batch')

  // Opaque batch retains ALL ceramic frit + rubber seal triangles around shattered windshield (matching sculpted-car-runtime.ts batch.glass guard)!
  const opaqueSpans = filterSculptedGlassRanges(opaqueBatch.partRanges, wsShatter.hiddenMask, undefined, [], { batchGlass: false })
  assert.equal(opaqueSpans.reduce((s, sp) => s + sp.count, 0), opaqueBatch.count, 'B2: opaque ceramic-frit & seal borders survive windshield shatter')
  // Direct runtime call check: `sculptedVisiblePartRanges(..., batch.glass || tierKind === 'coarse')` keeps all opaque frit!
  const runtimeOpaque = sculptedVisiblePartRanges(opaqueBatch.partRanges, wsShatter.hiddenMask.partMask, wsShatter.hiddenMask.shatteredGlass, false)
  assert.equal(runtimeOpaque.reduce((s, sp) => s + sp.count, 0), opaqueBatch.count, 'B2: runtime opaque pass retains ceramic frit on shatter')

  // Wrecked car: ALL clear glass panes hidden (0 indices), while fixed ceramic-frit border (`partId=BODY, paneId=NONE`) STILL survives!
  const wreckDmg = evaluateVehicleGlassDamage({ glassCrack: [1, 1, 1, 1], wrecked: true }, 0, null)
  const wreckGlass = sculptedVisiblePartRanges(glassBatch.partRanges, wreckDmg.hiddenMask.partMask, wreckDmg.hiddenMask.shatteredGlass, true)
  assert.equal(wreckGlass.length, 0, 'wrecked car hides all clear glass panes')
  const wreckOpaque = sculptedVisiblePartRanges(opaqueBatch.partRanges, wreckDmg.hiddenMask.partMask, wreckDmg.hiddenMask.shatteredGlass, false)
  assert.ok(wreckOpaque.reduce((s, sp) => s + sp.count, 0) >= 18, 'B2: ceramic-frit border survives even on wrecked fixed glass')

  // Detached doorL: removes BOTH Door_FL clear glass AND Door_FL frit border cleanly!
  const doorLDmg = evaluateVehicleGlassDamage({ glassCrack: [0, 0, 0, 0] }, 1 << SCULPTED_PANEL_INDEX.DOOR_L, 0)
  const doorLOpaque = sculptedVisiblePartRanges(opaqueBatch.partRanges, doorLDmg.hiddenMask.partMask, doorLDmg.hiddenMask.shatteredGlass, false)
  assert.equal(doorLOpaque.reduce((s, sp) => s + sp.count, 0), opaqueBatch.count - 6, 'detached doorL removes Door_FL ceramic frit with door')

  // M1: `extractSculptedPaneGeometry` recovers exact decoded GLB windshield aperture corners & pane centroids!
  const paneGeom = extractSculptedPaneGeometry(decoded)
  assert.ok(paneGeom.windshieldCornersMeters, 'M1: extracted windshield corner loop from decoded GLB')
  const [bl, br, tr, tl] = paneGeom.windshieldCornersMeters
  assert.ok(Math.abs(bl[0] - 1.10) < 1e-4 && Math.abs(bl[1] - 0.96) < 1e-4 && Math.abs(bl[2] - -0.75) < 1e-4, 'M1: exact BL corner from decoded GLB')
  assert.ok(Math.abs(br[0] - 1.10) < 1e-4 && Math.abs(br[1] - 0.96) < 1e-4 && Math.abs(br[2] - 0.75) < 1e-4, 'M1: exact BR corner from decoded GLB')
  assert.ok(Math.abs(tr[0] - 0.27) < 1e-4 && Math.abs(tr[1] - 1.38) < 1e-4 && Math.abs(tr[2] - 0.62) < 1e-4, 'M1: exact TR corner from decoded GLB')
  assert.ok(Math.abs(tl[0] - 0.27) < 1e-4 && Math.abs(tl[1] - 1.38) < 1e-4 && Math.abs(tl[2] - -0.62) < 1e-4, 'M1: exact TL corner from decoded GLB')
  const wsCenter = paneLocalCenterCells(SCULPTED_PANE_ID.WINDSHIELD, null, VALOR_DUELIST_MANIFEST, paneGeom)
  const cpm = 10 * ((VALOR_DUELIST_MANIFEST.lengthMm / 1000) / VALOR_DUELIST_MANIFEST.authoredLengthMeters)
  assert.ok(Math.abs(wsCenter[0] - ((1.10 + 0.27) * 0.5 * cpm)) < 1e-4, 'M1: shard origin uses exact decoded GLB windshield centroid')
  assert.ok(Math.abs(wsCenter[1] - ((0.96 + 1.38) * 0.5 * cpm)) < 1e-4, 'M1: shard origin uses exact decoded GLB windshield height')
  ok('B2 ceramic-frit retention & M1 decoded GLB pane geometry extraction')

  // A car's shell is 70,000 to 160,000 triangles, read in one task on the page as its model loads (#2269). The shell is
  // counted first and written in place: as many triangles as that, with no list grown for them.
  {
    const shell = 50_000, first = decoded.indices.length, long = new Uint32Array(first + shell * 3)
    long.set(decoded.indices)
    for (let i = first; i < long.length; i++) long[i] = decoded.indices[i % first]
    const door = { partId: SCULPTED_PART_ID.DOOR_FL, paneId: 0, first, count: shell * 3 + 2 }
    const big = { ...decoded, indices: long, batches: [...decoded.batches, { ...opaqueBatch, first, count: shell * 3, partRanges: [door] }] }
    const push = Array.prototype.push
    let pushes = 0, geom
    Array.prototype.push = function (...a) { pushes++; return push.apply(this, a) }
    try { geom = extractSculptedPaneGeometry(big) } finally { Array.prototype.push = push }
    const before = paneGeom.bodyTrianglePartIds.length
    assert.equal(geom.bodyTrianglePartIds.length, before + shell, 'every whole triangle of the shell is kept, and no part of one')
    assert.equal(geom.bodyTrianglesMeters.length, geom.bodyTrianglePartIds.length * 9)
    assert.deepEqual(geom.bodyTrianglesMeters.slice(0, before * 9), paneGeom.bodyTrianglesMeters)
    assert.ok(geom.bodyTrianglePartIds.subarray(before).every((id) => id === SCULPTED_PART_ID.DOOR_FL), 'each with its part')
    const f32 = new Float32Array(decoded.geo), wide = SCULPTED_VERTEX_STRIDE >> 2
    for (const t of [0, 1, shell - 1]) for (let k = 0; k < 9; k++) assert.equal(geom.bodyTrianglesMeters[(before + t) * 9 + k], f32[long[first + t * 3 + Math.floor(k / 3)] * wide + k % 3])
    assert.ok(pushes < 1000, `${pushes} pushes for ${shell} triangles`)
    ok(`a shell of ${shell} triangles is read in place (${pushes} pushes)`)
  }

  // ── 7. syncCockpitWindshieldDamage with real cockpit.ts & decoded geometry ─
  const makeMockHud = () => ({
    panel() {
      return { hidden: true, parentElement: { prepend() {} }, append() {} }
    },
  })
  const prevDoc = globalThis.document
  const prevW = globalThis.innerWidth
  const prevH = globalThis.innerHeight
  const prevDpr = globalThis.devicePixelRatio
  let clipCalls = 0
  let drawnDrops = 0
  const mockCtx = {
    setTransform() {}, clearRect() {}, save() {}, restore() {},
    beginPath() {}, moveTo() {}, lineTo() {}, quadraticCurveTo() {}, closePath() {},
    clip() { clipCalls++ },
    createLinearGradient() { return { addColorStop() {} } },
    createRadialGradient() { return { addColorStop() {} } },
    fillRect() {}, translate() {}, scale() {},
    arc() { drawnDrops++ }, ellipse() {}, fill() {}, stroke() {},
    fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: 'butt',
  }
  globalThis.document = {
    createElement() {
      return { className: '', width: 0, height: 0, setAttribute() {}, getContext() { return mockCtx } }
    },
  }
  globalThis.innerWidth = 1280
  globalThis.innerHeight = 720
  globalThis.devicePixelRatio = 1

  try {
    const syntheticFastback = {
      lengthMm: 4520,
      authoredLengthMeters: 4.52,
      cabin: { seatOffsetMeters: [-0.08, 0.36, -0.37], floorYMeters: 0.36, ceilHeightCells: 8.8, halfWidthCells: 3.15 },
      door: { lengthMeters: 1.32, topMeters: 0.92, outerMeters: [1.1, 0, 0], innerMeters: [0.7, 0.2, 0] },
    }
    for (const [label, manifest, geom] of [
      ['Decoded GLB Valor Duelist', VALOR_DUELIST_MANIFEST, paneGeom],
      ['Fallback Synthetic Fastback', syntheticFastback, null],
    ]) {
      if (!geom) {
        const fallbackCorners = deriveSculptedWindshieldCornersMeters(manifest)
        assert.equal(fallbackCorners.length, 4)
        assert.ok(fallbackCorners[0][0] > fallbackCorners[2][0] && fallbackCorners[2][1] > fallbackCorners[0][1])
      }

      const cp = cockpit(makeMockHud())
      const sfOrigin = [516000, 120, 664000]
      const driverEye = [sfOrigin[0] + 0.1, sfOrigin[1] + 10.4, sfOrigin[2] - 3.7]
      const forwardView = {
        eye: driverEye,
        forward: [1, 0, 0],
        right: [0, 0, 1],
        up: [0, 1, 0],
        tanHalf: Math.tan((35 * Math.PI) / 180),
      }
      const pose = { at: sfOrigin, rot: [0, 0, 0, 1], manifest, paneGeometry: geom }
      const rainInput = {
        dt: 0.016, longAcc: 0, latSpeed: 0, fwdSpeed: 40, vertVel: 0, steer: 0,
        rough: 0.2, rain: 0.85, day: 0.8, rpm: 0.4, drifting: false, reducedMotion: false,
        isDrive: true, topSpeed: 280,
      }

      const intactDmg = evaluateVehicleGlassDamage({ glassCrack: [0.35, 0, 0, 0] }, 0, 0)
      const s1 = syncCockpitWindshieldDamage(cp, { inside: true, damage: intactDmg, view: forwardView, aspect: 16 / 9, pose })
      assert.equal(s1.shattered, false)
      assert.equal(s1.maskVisible, true, `${label}: forward windshield mask visible`)
      if (geom) {
        // M1: With real decoded GLB bounds (top y=1.38 m, x=0.27 m) viewed from eye y=1.11 m, top edge runs to top of screen (v <= 0.05) and bottom cowl stays cleanly above dash!
        const minV = Math.min(...s1.polygon.map((p) => p[1]))
        const maxV = Math.max(...s1.polygon.map((p) => p[1]))
        assert.ok(minV < 0.05 && maxV < 0.65, `${label}: decoded windshield projection covers top glass (minV=${minV.toFixed(3)}, maxV=${maxV.toFixed(3)})`)
      }
      clipCalls = 0; drawnDrops = 0
      cp.frame(rainInput)
      assert.ok(cp.state.drops > 0 && clipCalls > 0 && drawnDrops > 0, `${label}: intact rainy windshield clips & draws drops`)

      const rearView = { ...forwardView, forward: [-1, 0, 0], right: [0, 0, -1] }
      const sRear = syncCockpitWindshieldDamage(cp, { inside: true, damage: intactDmg, view: rearView, aspect: 16 / 9, pose })
      assert.equal(sRear.maskVisible, false, `${label}: rear-look culls windshield mask`)

      const shatteredDmg = evaluateVehicleGlassDamage({ glassCrack: [1.0, 0, 0, 0] }, 0, 0)
      const sShatter = syncCockpitWindshieldDamage(cp, { inside: true, damage: shatteredDmg, view: forwardView, aspect: 16 / 9, pose })
      assert.equal(sShatter.shattered, true)
      assert.equal(cp.state.windshieldShattered, true)
      assert.equal(cp.state.drops, 0)
      cp.frame(rainInput)
      assert.equal(cp.state.drops, 0)
      assert.equal(cp.state.wiperSweeping, false)

      const repairedDmg = evaluateVehicleGlassDamage({ glassCrack: [0, 0, 0, 0] }, 0, shatteredDmg.shatteredPaneMask)
      const sRepair = syncCockpitWindshieldDamage(cp, { inside: true, damage: repairedDmg, view: forwardView, aspect: 16 / 9, pose })
      assert.equal(sRepair.shattered, false)
      assert.equal(sRepair.maskVisible, true)
      assert.equal(cp.state.windshieldShattered, false)
      cp.frame(rainInput)
      assert.ok(cp.state.drops > 0)

      const sExit = syncCockpitWindshieldDamage(cp, { inside: false })
      assert.equal(sExit.inside, false)
      assert.equal(cp.state.windshieldShattered, false)
      assert.equal(cp.state.windshieldMaskActive, false)
    }
  } finally {
    globalThis.document = prevDoc
    globalThis.innerWidth = prevW
    globalThis.innerHeight = prevH
    globalThis.devicePixelRatio = prevDpr
  }
  ok('syncCockpitWindshieldDamage decoded-GLB & fallback projection, rear-cull, shatter, repair & exit')
}

// ── 8. Real Dawn WebGPU fragment readback of UNMODIFIED vehicleDamageGlassCrack ─
if (RUN_GPU) {
  const { start } = await import('./kit.mjs')
  const { url, page: open, check, finish } = await start()
  try {
    const page = await open()
    const harnessUrl = `${url}/vehicle-damage-glass-gpu.html`
    await page.route(harnessUrl, (route) => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: '<!doctype html><title>Vehicle Damage Glass GPU Check</title>',
    }))
    await page.goto(harnessUrl)

    const report = await page.evaluate(async ({ vertexStride }) => {
      const [
        { openGpu, DEPTH },
        { SCULPTED_CAR_COLOR_WGSL, SCULPTED_CAR_SHADOW_WGSL },
        { SCULPTED_BINDINGS, SCULPTED_MATERIAL_WGSL, SCULPTED_POSE_WGSL, SCULPTED_CRASH_META_WGSL },
        { VEHICLE_DAMAGE_WGSL },
        { CRASH_SHADING_WGSL },
        { SCULPTED_POSE_LAYOUT, SCULPTED_POSE_WORDS, SCULPTED_MODEL_PARAMS_WORDS },
        { SCULPTED_CRASH_META_WORDS },
        { SCULPTED_MATERIAL_FLOATS },
        { LIT_WORDS },
        { TUBE_LIGHTS_BYTES },
        { defaultWorkbenchKnobs, packWorkbenchKnobs },
        { GLOBALS_BYTES },
        { LIGHTS_BYTES },
        { HUSK_ENV_WORDS },
      ] = await Promise.all([
        import('/probe/gpu.ts'),
        import('/page/sculpted-car-shader.ts'),
        import('/page/vehicle-pbr-compose.ts'),
        import('/page/vehicle-damage-wgsl.ts'),
        import('/page/crash-field.ts'),
        import('/page/sculpted-car-rig.ts'),
        import('/page/vehicle-damage-bridge.ts'),
        import('/page/sculpted-car-decode.ts'),
        import('/page/oracle-glb.ts'),
        import('/page/tube-lights.ts'),
        import('/page/workbench-knobs.ts'),
        import('/page/march.ts'),
        import('/page/lights.ts'),
        import('/page/husk-view.ts'),
      ])

      const { device } = await openGpu()
      const cleanup = []
      try {
        const fullColorMod = device.createShaderModule({ label: 'v32-full-color', code: SCULPTED_CAR_COLOR_WGSL })
        const fullShadowMod = device.createShaderModule({ label: 'v32-full-shadow', code: SCULPTED_CAR_SHADOW_WGSL })
        const [ciColor, ciShadow] = await Promise.all([
          fullColorMod.getCompilationInfo(),
          fullShadowMod.getCompilationInfo(),
        ])
        const compileErrors = [
          ...ciColor.messages.filter((m) => m.type === 'error').map((m) => `color:${m.lineNum}:${m.message}`),
          ...ciShadow.messages.filter((m) => m.type === 'error').map((m) => `shadow:${m.lineNum}:${m.message}`),
        ]
        if (compileErrors.length) return { compileErrors }

        // Fragment probe harness executing UNMODIFIED VEHICLE_DAMAGE_WGSL::vehicleDamageGlassCrack across 19 cases!
        const TILE = 8
        const CASES = 19
        const W = TILE * CASES
        const H = TILE
        const fragHarnessWgsl = /* wgsl */ `
          ${CRASH_SHADING_WGSL}
          ${SCULPTED_POSE_WGSL}
          ${SCULPTED_MATERIAL_WGSL}
          ${SCULPTED_CRASH_META_WGSL}
          struct SculptedV {
            @builtin(position) position: vec4f,
            @location(0) p: vec3f,
            @location(1) n: vec3f,
            @location(2) tangent: vec4f,
            @location(3) uv: vec2f,
            @location(4) color: vec4f,
            @location(5) @interpolate(flat) ids: vec4u,
            @location(6) cur: vec4f,
            @location(7) prev: vec4f,
            @location(8) rest: vec3f,
            @location(9) @interpolate(flat) car: u32,
            @location(10) strain: f32,
          }
          struct SculptedSurface {
            base: vec4f,
            n: vec3f,
            rough: f32,
            metal: f32,
            coat: f32,
            coatR: f32,
            spec: f32,
            f0: vec3f,
            pile: vec3f,
            emissive: vec3f,
            ao: f32,
            aniso: f32,
            wear: f32,
            variance: f32,
          }
          struct GlassCase {
            restBase: vec4f,
            localN: vec4f,
            glassCrack: vec4f,
            ids: vec4u,
            matFlags: vec4f,
            extra: vec4f,
          }
          @group(0) @binding(0) var<storage, read> sculptedPose: array<SculptedPose>;
          @group(0) @binding(1) var<storage, read> sculptedCrashMeta: array<SculptedCrashMeta>;
          @group(0) @binding(2) var crashGrid: texture_3d<f32>;
          @group(0) @binding(3) var prevCrashGrid: texture_3d<f32>;
          @group(0) @binding(4) var crashSampler: sampler;
          @group(0) @binding(5) var<storage, read> cases: array<GlassCase>;
          ${VEHICLE_DAMAGE_WGSL}
          struct VsOut {
            @builtin(position) pos: vec4f,
            @location(0) @interpolate(flat) ci: u32,
            @location(1) localUv: vec2f,
          }
          @vertex fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) ci: u32) -> VsOut {
            let quad = array<vec2f, 6>(
              vec2f(0.0, 0.0), vec2f(1.0, 0.0), vec2f(1.0, 1.0),
              vec2f(0.0, 0.0), vec2f(1.0, 1.0), vec2f(0.0, 1.0),
            );
            let uv = quad[vi];
            let x0 = (f32(ci) / ${CASES}.0) * 2.0 - 1.0;
            let x1 = (f32(ci + 1u) / ${CASES}.0) * 2.0 - 1.0;
            let x = mix(x0, x1, uv.x);
            let y = 1.0 - uv.y * 2.0;
            return VsOut(vec4f(x, y, 0.5, 1.0), ci, uv);
          }
          @fragment fn fs(v: VsOut) -> @location(0) vec4f {
            let c = cases[v.ci];
            let gx = floor(v.localUv.x * ${TILE}.0);
            let gy = floor(v.localUv.y * ${TILE}.0);
            let st = c.restBase.w;
            let rest = c.restBase.xyz + vec3f(gx * st + c.extra.y, gy * st + c.extra.y, (gx - gy) * st * 0.75 + c.extra.y);
            let sv = SculptedV(
              v.pos, vec3f(0.0), c.localN.xyz, vec4f(1.0, 0.0, 0.0, 1.0), v.localUv, vec4f(1.0),
              c.ids, vec4f(0.0, 0.0, 0.5, 1.0), vec4f(0.0, 0.0, 0.5, 1.0), rest, 0u, 0.0,
            );
            let m = SculptedMaterial(
              vec4f(0.08, 0.12, 0.14, 1.0),
              vec4f(0.06, c.matFlags.w, 0.0, 0.06),
              vec4f(0.0),
              vec4f(0.04, c.matFlags.x, 0.0, 0.0),
              vec4f(0.0),
              vec4f(0.0, c.matFlags.y, 0.0, c.matFlags.z),
              vec4f(0.0, 0.0, c.extra.x, 0.0),
              vec4f(0.0),
            );
            let modOut = vehicleDamageGlassCrack(sv, m, c.glassCrack, c.localN.w);
            return vec4f(modOut.normalSlope.x, modOut.normalSlope.y, modOut.alphaBoost, modOut.frost);
          }
        `

        device.pushErrorScope('validation')
        const probeMod = device.createShaderModule({ label: 'v32-glass-probe', code: fragHarnessWgsl })
        const ciProbe = await probeMod.getCompilationInfo()
        const probeErrs = ciProbe.messages.filter((m) => m.type === 'error').map((m) => `probe:${m.lineNum}:${m.message}`)
        if (probeErrs.length) return { compileErrors: probeErrs }

        const bglProbe = device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
          ],
        })
        const probePipe = await device.createRenderPipelineAsync({
          layout: device.createPipelineLayout({ bindGroupLayouts: [bglProbe] }),
          vertex: { module: probeMod, entryPoint: 'vs' },
          fragment: { module: probeMod, entryPoint: 'fs', targets: [{ format: 'rgba32float' }] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        })

        const poseData = new Float32Array(SCULPTED_POSE_WORDS * 2)
        for (let ci = 0; ci < 2; ci++) {
          const base = ci * SCULPTED_POSE_WORDS
          for (let b = 0; b < 28; b++) {
            const mo = base + b * 16
            const po = base + SCULPTED_POSE_LAYOUT.PREV_OFFSET + b * 16
            poseData[mo + 0] = 1; poseData[mo + 5] = 1; poseData[mo + 10] = 1; poseData[mo + 15] = 1
            poseData[po + 0] = 1; poseData[po + 5] = 1; poseData[po + 10] = 1; poseData[po + 15] = 1
          }
        }
        poseData.set([0.68, 0, 0, 0], SCULPTED_POSE_WORDS + SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET)

        const mkBuf = (data, usage) => {
          const b = device.createBuffer({ size: Math.max(256, data.byteLength), usage })
          device.queue.writeBuffer(b, 0, data)
          cleanup.push(() => b.destroy())
          return b
        }
        const poseBuf = mkBuf(poseData, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        const metaBuf = mkBuf(new Float32Array(SCULPTED_CRASH_META_WORDS * 2), GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        const fallback3d = device.createTexture({
          size: [1, 1, 1], dimension: '3d', format: 'rgba16float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        })
        cleanup.push(() => fallback3d.destroy())
        const linSamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' })
        const nearSamp = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest' })

        const CASE_WORDS = 24
        const caseRaw = new ArrayBuffer(CASES * CASE_WORDS * 4)
        const caseF32 = new Float32Array(caseRaw)
        const caseU32 = new Uint32Array(caseRaw)
        const writeCase = (ci, {
          restBase = [24, 40, -6], step = 1.6,
          localN = [0.50, 0.866, 0.0], fw = 0.04,
          glassCrack = [0, 0, 0, 0],
          ids = [0, 0, 0, 11],
          opticsY = 0.92, flagsY = 0.0, flagsW = 1.0, metal = 0.0,
          extra0Z = 0.0, shift = 0.0,
        }) => {
          const o = ci * CASE_WORDS
          caseF32.set([restBase[0], restBase[1], restBase[2], step], o + 0)
          caseF32.set([localN[0], localN[1], localN[2], fw], o + 4)
          caseF32.set(glassCrack, o + 8)
          caseU32.set(ids, o + 12)
          caseF32.set([opticsY, flagsY, flagsW, metal], o + 16)
          caseF32.set([extra0Z, shift, 0, 0], o + 20)
        }

        writeCase(0, { glassCrack: [0.0, 0, 0, 0] })
        writeCase(1, { glassCrack: [0.001, 0, 0, 0] })
        writeCase(2, { glassCrack: [0.22, 0, 0, 0] })
        writeCase(3, { glassCrack: [0.68, 0, 0, 0] })
        writeCase(4, { glassCrack: [1.0, 0, 0, 0] })
        writeCase(5, { glassCrack: [0.68, 0, 0, 0], fw: 0.70 })
        writeCase(6, { restBase: [-38, 40, -6], localN: [-0.42, 0.90, 0.08], glassCrack: [0.68, 0, 0, 0] })
        writeCase(7, { restBase: [-38, 40, -6], localN: [-0.42, 0.90, 0.08], glassCrack: [0, 0.68, 0, 0] })
        writeCase(8, { ids: [1, 0, 0, 5], restBase: [0, 38, -32], localN: [0.04, 0.25, -0.96], glassCrack: [0, 0, 0.68, 0] })
        writeCase(9, { restBase: [-24, 38, 32], localN: [-0.05, 0.25, 0.96], glassCrack: [0, 0, 0, 0.68] })
        writeCase(10, { restBase: [-24, 38, 32], localN: [-0.05, 0.25, 0.96], glassCrack: [0, 0, 0.68, 0] })
        writeCase(11, { flagsW: 7.0, glassCrack: [1, 1, 1, 1] })
        writeCase(12, { flagsW: 2.0, glassCrack: [1, 1, 1, 1] })
        writeCase(13, { flagsW: 6.0, glassCrack: [1, 1, 1, 1] })
        writeCase(14, { flagsY: 1.0, glassCrack: [1, 1, 1, 1] })
        writeCase(15, { glassCrack: [0.65, 0, 0, 0], fw: 0.50, shift: 0.0 })
        writeCase(16, { glassCrack: [0.65, 0, 0, 0], fw: 0.50, shift: 0.25 })
        // B1 GPU regression detectors: inward-normal inner sheets of windshield (case 17 == case 3!) & backlight (case 18 == case 7!)
        writeCase(17, { localN: [-0.50, -0.866, 0.0], glassCrack: [0.68, 0, 0, 0] })
        writeCase(18, { restBase: [-38, 40, -6], localN: [0.42, -0.90, -0.08], glassCrack: [0, 0.68, 0, 0] })

        const caseBuf = mkBuf(new Uint8Array(caseRaw), GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        const probeBg = device.createBindGroup({
          layout: bglProbe,
          entries: [
            { binding: 0, resource: { buffer: poseBuf } },
            { binding: 1, resource: { buffer: metaBuf } },
            { binding: 2, resource: fallback3d.createView({ dimension: '3d' }) },
            { binding: 3, resource: fallback3d.createView({ dimension: '3d' }) },
            { binding: 4, resource: linSamp },
            { binding: 5, resource: { buffer: caseBuf } },
          ],
        })

        const outTex = device.createTexture({
          size: [W, H], format: 'rgba32float',
          usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
        })
        const rowBytes = Math.ceil((W * 16) / 256) * 256
        const readBuf = device.createBuffer({
          size: rowBytes * H,
          usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
        })
        cleanup.push(() => outTex.destroy(), () => readBuf.destroy())

        // Composed full-pipeline `vs_sculpted` + `fs_sculpted_glass` render pass comparing intact (car 0) vs cracked (car 1).
        const COMP_SIZE = 16
        const bglColor0 = device.createBindGroupLayout({
          entries: [
            { binding: SCULPTED_BINDINGS.UNIFORM, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.ALBEDO_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.KNOBS, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.NORMAL_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.MATERIAL_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, texture: { viewDimension: '3d' } },
            { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.POSE_STORAGE, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.SHEEN_TEX, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: SCULPTED_BINDINGS.MODEL_PARAMS, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
            { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, visibility: GPUShaderStage.VERTEX, texture: { viewDimension: '3d' } },
          ],
        })
        const bglColor1 = device.createBindGroupLayout({
          entries: [
            { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: '2d-array', sampleType: 'unfilterable-float' } },
            { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { viewDimension: 'cube' } },
            { binding: 4, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
            { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: {} },
            { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: {} },
            { binding: 8, visibility: GPUShaderStage.FRAGMENT, sampler: {} },
          ],
        })
        const glassPipe = await device.createRenderPipelineAsync({
          layout: device.createPipelineLayout({ bindGroupLayouts: [bglColor0, bglColor1] }),
          vertex: {
            module: fullColorMod,
            entryPoint: 'vs_sculpted',
            constants: { SCULPTED_CRASH_DEFORM: 0 },
            buffers: [{
              arrayStride: vertexStride,
              attributes: [
                { shaderLocation: 0, offset: 0, format: 'float32x3' },
                { shaderLocation: 1, offset: 12, format: 'snorm16x4' },
                { shaderLocation: 2, offset: 20, format: 'snorm16x4' },
                { shaderLocation: 3, offset: 28, format: 'float32x2' },
                { shaderLocation: 4, offset: 36, format: 'unorm8x4' },
                { shaderLocation: 5, offset: 40, format: 'uint8x4' },
              ],
            }],
          },
          fragment: {
            module: fullColorMod,
            entryPoint: 'fs_sculpted_glass',
            constants: { SCULPTED_CRASH_DEFORM: 0 },
            targets: [{ format: 'rgba32float' }],
          },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
          depthStencil: { format: DEPTH, depthWriteEnabled: false, depthCompare: 'greater-equal' },
        })

        const litU = new Float32Array(LIT_WORDS)
        litU[0] = 2.0; litU[12] = -1.8
        litU[9] = 2.0
        litU[14] = 0.5; litU[15] = 1.0
        litU[68] = 0.9; litU[69] = 4.0; litU[70] = 0.0; litU[71] = 0.0
        litU[72] = 0.3; litU[73] = 0.9; litU[74] = 0.2; litU[75] = 1.0
        litU[76] = 1.2; litU[77] = 1.15; litU[78] = 1.05; litU[79] = 1.0
        litU[80] = 0.35; litU[81] = 0.40; litU[82] = 0.48; litU[83] = 1.0
        const litUBuf = mkBuf(litU, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const tubeBuf = mkBuf(new Float32Array(TUBE_LIGHTS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const knobsBuf = mkBuf(packWorkbenchKnobs(defaultWorkbenchKnobs()), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const mpData = new Float32Array(SCULPTED_MODEL_PARAMS_WORDS)
        mpData[0] = 40; mpData[1] = 1 / 40; mpData[2] = 25
        const mpBuf = mkBuf(mpData, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const matData = new Float32Array(SCULPTED_MATERIAL_FLOATS)
        matData.set([0.06, 0.09, 0.11, 1.0], 0)
        matData.set([0.06, 0.0, 0.0, 0.06], 4)
        matData.set([0.04, 0.92, 0.0, 0.0], 12)
        matData.set([0.0, 0.0, 0.0, 1.0], 20)
        const matBuf = mkBuf(matData, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST)
        const globalsBuf = mkBuf(new Float32Array(GLOBALS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const lightsBuf = mkBuf(new Float32Array(LIGHTS_BYTES / 4), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const shBuf = mkBuf(new Float32Array(36), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
        const envBuf = mkBuf(new Float32Array(HUSK_ENV_WORDS), GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)

        const vtxBytes = new ArrayBuffer(6 * vertexStride)
        const vF32 = new Float32Array(vtxBytes)
        const vI16 = new Int16Array(vtxBytes)
        const vU8 = new Uint8Array(vtxBytes)
        const qVerts = [
          [0.4, 1.05, -0.5], [1.4, 1.05, -0.5], [1.4, 1.05, 0.5],
          [0.4, 1.05, -0.5], [1.4, 1.05, 0.5], [0.4, 1.05, 0.5],
        ]
        for (let vi = 0; vi < 6; vi++) {
          const bOff = vi * vertexStride, fOff = bOff >> 2, sOff = bOff >> 1
          vF32[fOff] = qVerts[vi][0]; vF32[fOff + 1] = qVerts[vi][1]; vF32[fOff + 2] = qVerts[vi][2]
          vI16[sOff + 6] = Math.round(0.5 * 32767)
          vI16[sOff + 7] = Math.round(0.866 * 32767)
          vI16[sOff + 8] = 0
          vI16[sOff + 9] = 32767
          vI16[sOff + 10] = 0; vI16[sOff + 11] = 0; vI16[sOff + 12] = 32767
          vU8[bOff + 36] = 255; vU8[bOff + 37] = 255; vU8[bOff + 38] = 255; vU8[bOff + 39] = 255
          vU8[bOff + 40] = 0; vU8[bOff + 41] = 0; vU8[bOff + 42] = 0; vU8[bOff + 43] = 11
        }
        const vtxBuf = mkBuf(new Uint8Array(vtxBytes), GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST)

        const tex1x1 = device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        device.queue.writeTexture({ texture: tex1x1 }, new Uint8Array([255, 255, 255, 255]), { bytesPerRow: 4 }, [1, 1])
        const sunTex = device.createTexture({ size: [1, 1, 2], format: 'r32float', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        const cubeTex = device.createTexture({ size: [1, 1, 6], format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST })
        cleanup.push(() => tex1x1.destroy(), () => sunTex.destroy(), () => cubeTex.destroy())

        const cBg0 = device.createBindGroup({
          layout: bglColor0,
          entries: [
            { binding: SCULPTED_BINDINGS.UNIFORM, resource: { buffer: litUBuf } },
            { binding: SCULPTED_BINDINGS.ALBEDO_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.ALBEDO_SAMPLER, resource: linSamp },
            { binding: SCULPTED_BINDINGS.TUBE_LIGHTS, resource: { buffer: tubeBuf } },
            { binding: SCULPTED_BINDINGS.KNOBS, resource: { buffer: knobsBuf } },
            { binding: SCULPTED_BINDINGS.NORMAL_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.MATERIAL_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.CRASH_GRID_TEX, resource: fallback3d.createView({ dimension: '3d' }) },
            { binding: SCULPTED_BINDINGS.CRASH_SAMPLER, resource: linSamp },
            { binding: SCULPTED_BINDINGS.POSE_STORAGE, resource: { buffer: poseBuf } },
            { binding: SCULPTED_BINDINGS.MATERIAL_STORAGE, resource: { buffer: matBuf } },
            { binding: SCULPTED_BINDINGS.EMISSIVE_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.COAT_ROUGH_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.SHEEN_TEX, resource: tex1x1.createView() },
            { binding: SCULPTED_BINDINGS.PALETTE_SAMPLER, resource: nearSamp },
            { binding: SCULPTED_BINDINGS.MODEL_PARAMS, resource: { buffer: mpBuf } },
            { binding: SCULPTED_BINDINGS.CRASH_META_STORAGE, resource: { buffer: metaBuf } },
            { binding: SCULPTED_BINDINGS.PREV_CRASH_GRID_TEX, resource: fallback3d.createView({ dimension: '3d' }) },
          ],
        })
        const cBg1 = device.createBindGroup({
          layout: bglColor1,
          entries: [
            { binding: 0, resource: { buffer: globalsBuf } },
            { binding: 1, resource: sunTex.createView({ dimension: '2d-array' }) },
            { binding: 2, resource: { buffer: lightsBuf } },
            { binding: 3, resource: cubeTex.createView({ dimension: 'cube' }) },
            { binding: 4, resource: linSamp },
            { binding: 5, resource: { buffer: shBuf } },
            { binding: 6, resource: { buffer: envBuf } },
            { binding: 7, resource: tex1x1.createView() },
            { binding: 8, resource: linSamp },
          ],
        })
        const cIntact = device.createTexture({ size: [COMP_SIZE, COMP_SIZE], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const cCracked = device.createTexture({ size: [COMP_SIZE, COMP_SIZE], format: 'rgba32float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC })
        const cDepth = device.createTexture({ size: [COMP_SIZE, COMP_SIZE], format: DEPTH, usage: GPUTextureUsage.RENDER_ATTACHMENT })
        const cRowBytes = 256
        const cReadIntact = device.createBuffer({ size: cRowBytes * COMP_SIZE, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        const cReadCracked = device.createBuffer({ size: cRowBytes * COMP_SIZE, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ })
        cleanup.push(() => cIntact.destroy(), () => cCracked.destroy(), () => cDepth.destroy(), () => cReadIntact.destroy(), () => cReadCracked.destroy())

        const enc = device.createCommandEncoder()
        const rp = enc.beginRenderPass({
          colorAttachments: [{ view: outTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
        })
        rp.setPipeline(probePipe)
        rp.setBindGroup(0, probeBg)
        rp.draw(6, CASES)
        rp.end()
        enc.copyTextureToBuffer({ texture: outTex }, { buffer: readBuf, bytesPerRow: rowBytes }, [W, H])

        for (const [tex, buf, inst] of [
          [cIntact, cReadIntact, 0],
          [cCracked, cReadCracked, 1],
        ]) {
          const gp = enc.beginRenderPass({
            colorAttachments: [{ view: tex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
            depthStencilAttachment: { view: cDepth.createView(), depthLoadOp: 'clear', depthClearValue: 0.0, depthStoreOp: 'store' },
          })
          gp.setPipeline(glassPipe)
          gp.setBindGroup(0, cBg0)
          gp.setBindGroup(1, cBg1)
          gp.setVertexBuffer(0, vtxBuf)
          gp.draw(6, 1, 0, inst)
          gp.end()
          enc.copyTextureToBuffer({ texture: tex }, { buffer: buf, bytesPerRow: cRowBytes }, [COMP_SIZE, COMP_SIZE])
        }
        device.queue.submit([enc.finish()])

        const readF32 = async (buf) => {
          await buf.mapAsync(GPUMapMode.READ)
          const copy = new Float32Array(buf.getMappedRange().slice(0))
          buf.unmap()
          return copy
        }
        const [probeData, intactGlassRaw, crackedGlassRaw] = await Promise.all([
          readF32(readBuf),
          readF32(cReadIntact),
          readF32(cReadCracked),
        ])
        const err = await device.popErrorScope()

        const stride = rowBytes / 4
        const casesOut = Array.from({ length: CASES }, (_, ci) => {
          const px = []
          for (let y = 0; y < TILE; y++) {
            for (let x = 0; x < TILE; x++) {
              const off = y * stride + (ci * TILE + x) * 4
              px.push([probeData[off], probeData[off + 1], probeData[off + 2], probeData[off + 3]])
            }
          }
          return px
        })
        const cStride = cRowBytes / 4
        const readGlassStats = (arr) => {
          let r = 0, g = 0, b = 0, a = 0, finite = true, nonNeg = true
          for (let y = 0; y < COMP_SIZE; y++) {
            for (let x = 0; x < COMP_SIZE; x++) {
              const o = y * cStride + x * 4
              const pr = arr[o], pg = arr[o + 1], pb = arr[o + 2], pa = arr[o + 3]
              if (!Number.isFinite(pr) || !Number.isFinite(pg) || !Number.isFinite(pb) || !Number.isFinite(pa)) finite = false
              if (pr < 0 || pg < 0 || pb < 0 || pa < 0) nonNeg = false
              r += pr; g += pg; b += pb; a += pa
            }
          }
          const n = COMP_SIZE * COMP_SIZE
          return { meanRgb: [r / n, g / n, b / n], meanAlpha: a / n, finite, nonNeg }
        }
        return {
          compileErrors: [],
          validationError: err?.message ?? null,
          casesOut,
          composedIntact: readGlassStats(intactGlassRaw),
          composedCracked: readGlassStats(crackedGlassRaw),
        }
      } finally {
        for (const fn of cleanup.reverse()) {
          try { fn() } catch { /* ignore */ }
        }
        device.destroy()
      }
    }, { vertexStride: SCULPTED_VERTEX_STRIDE })

    check(report.compileErrors.length === 0, `Dawn GPU compile clean (${report.compileErrors.join(' | ') || '0 errors'})`)
    if (report.compileErrors.length > 0) {
      await finish('vehicle-damage-glass-gpu', 1, 'compile failed')
      process.exit(1)
    }
    check(!report.validationError, `Dawn validation clean (${report.validationError ?? '0 errors'})`)

    const c = report.casesOut
    const mean = (arr, fn) => arr.reduce((s, p, i) => s + fn(p, i), 0) / arr.length
    for (let i = 0; i < c.length; i++) {
      check(c[i].every((p) => p.every(Number.isFinite)), `GPU glass crack case ${i} all 64 pixels finite`)
    }
    for (const [ci, label] of [
      [0, 'intact'], [1, 'sub-eps (0.001)'], [6, 'backlight w/ front-only crack'],
      [10, 'Quarter_R w/ left-only crack'], [11, 'ceramic-frit (role 7)'],
      [12, 'headlamp projector (role 2)'], [13, 'mirror (role 6)'], [14, 'cabin crystal'],
    ]) {
      check(c[ci].every((p) => p[0] === 0 && p[1] === 0 && p[2] === 0 && p[3] === 0), `GPU ${label} exact zero across all 64 pixels`)
    }

    const mf2 = mean(c[2], (p) => p[3]), mf3 = mean(c[3], (p) => p[3]), mf4 = mean(c[4], (p) => p[3])
    const ma2 = mean(c[2], (p) => p[2]), ma3 = mean(c[3], (p) => p[2]), ma4 = mean(c[4], (p) => p[2])
    const ms2 = mean(c[2], (p) => Math.hypot(p[0], p[1]))
    const ms3 = mean(c[3], (p) => Math.hypot(p[0], p[1]))
    const ms4 = mean(c[4], (p) => Math.hypot(p[0], p[1]))
    check(mf2 > 0.01 && mf3 > mf2 && mf4 > mf3, `GPU milky frost increases monotonically (${mf2.toFixed(3)} -> ${mf3.toFixed(3)} -> ${mf4.toFixed(3)})`)
    check(ma2 > 0.008 && ma3 > ma2 && ma4 > ma3, `GPU alphaBoost increases monotonically (${ma2.toFixed(3)} -> ${ma3.toFixed(3)} -> ${ma4.toFixed(3)})`)
    check(ms2 > 0.005 && ms3 > ms2 && ms4 > ms3, `GPU refractive normalSlope increases monotonically (${ms2.toFixed(3)} -> ${ms3.toFixed(3)} -> ${ms4.toFixed(3)})`)

    const maxFarSlope = Math.max(...c[5].map((p) => Math.hypot(p[0], p[1])))
    check(maxFarSlope === 0 && mean(c[5], (p) => p[3]) > 0.04, `GPU far distance (fw=0.70) AA-fades normalSlope to 0 with smooth frost`)

    for (const [ci, label] of [[7, 'Backlight'], [8, 'Door_FL'], [9, 'Quarter_R']]) {
      check(mean(c[ci], (p) => p[3]) > 0.04 && mean(c[ci], (p) => Math.hypot(p[0], p[1])) > 0.01, `GPU ${label} pane cracks on its matching zone`)
    }

    // B1 GPU parity checks: inner-shell (-N) windshield & backlight match outer-shell (+N) pixel-for-pixel!
    const wsShellDiff = Math.max(...c[17].map((p, i) => Math.max(Math.abs(p[0] - c[3][i][0]), Math.abs(p[1] - c[3][i][1]), Math.abs(p[2] - c[3][i][2]), Math.abs(p[3] - c[3][i][3]))))
    const blShellDiff = Math.max(...c[18].map((p, i) => Math.max(Math.abs(p[0] - c[7][i][0]), Math.abs(p[1] - c[7][i][1]), Math.abs(p[2] - c[7][i][2]), Math.abs(p[3] - c[7][i][3]))))
    check(wsShellDiff < 1e-6, `GPU B1: inner-shell (-N) windshield matches outer-shell identically (maxDiff=${wsShellDiff.toFixed(6)})`)
    check(blShellDiff < 1e-6, `GPU B1: inner-shell (-N) backlight matches outer-shell identically (maxDiff=${blShellDiff.toFixed(6)})`)

    const gpuJitFrost = mean(c[15], (p, i) => Math.abs(p[3] - c[16][i][3]))
    const gpuJitAlpha = mean(c[15], (p, i) => Math.abs(p[2] - c[16][i][2]))
    const gpuJitSlope = Math.max(...c[15].map((p) => Math.hypot(p[0], p[1])))
    check(gpuJitFrost < 0.02 && gpuJitAlpha < 0.02 && gpuJitSlope === 0, `GPU half-pixel jitter stability at fw=0.50 (frost=${gpuJitFrost.toFixed(4)}, alpha=${gpuJitAlpha.toFixed(4)})`)

    const ci0 = report.composedIntact
    const ci1 = report.composedCracked
    check(ci0.finite && ci0.nonNeg && ci1.finite && ci1.nonNeg, 'GPU composed fs_sculpted_glass output finite & non-negative')
    check(ci1.meanAlpha > ci0.meanAlpha + 0.03, `GPU composed fs_sculpted_glass cracked windshield raises opacity (${ci0.meanAlpha.toFixed(3)} -> ${ci1.meanAlpha.toFixed(3)})`)
    check(ci1.meanRgb[0] + ci1.meanRgb[1] + ci1.meanRgb[2] > ci0.meanRgb[0] + ci0.meanRgb[1] + ci0.meanRgb[2], 'GPU composed fs_sculpted_glass cracked windshield adds white milky scatter')

    ok('Dawn WebGPU fragment & composed fs_sculpted_glass readbacks executed unmodified vehicleDamageGlassCrack')
    await finish('vehicle-damage-glass-gpu')
  } catch (err) {
    console.error('GPU harness error:', err)
    await finish('vehicle-damage-glass-gpu', 1, 'failed')
  }
}

console.log('vehicle-damage-glass ok')
