// Regression test for Wave 3 · W3.4 (#2188):
//   1. Vehicle-agnostic hygiene & zero pipeline-registry violations on `vehicle-damage-understructure.ts`.
//   2. Manifest & real on-disk `understructure.glb` metadata parsing, 8-zone coverage, `deformWithCrashGrid: true`
//      enforcement (rejecting `false`), and vehicle-agnostic bounds fallback for cars without authored anchors.
//   3. Selective intact occlusion culling (`computeUnderstructureRevealMask`):
//      - Intact car -> `revealMask === 0` (0 sub-meshes, 0 spans, `'culled'` pipeline mode).
//      - Hood unlatch/fold, front bumper buckle/detach, hoodDamage, or front hull crush -> reveals `front`.
//      - Rear bumper/tailgate damage or rear crush -> reveals `rear`.
//      - Door L/R open, bent, or detached -> reveals `door_L` / `door_R`.
//      - Wheel FL/FR/RL/RR heavy buckle or detach -> reveals exact `wheel_*` corner.
//      - Repair restores `revealMask === 0` (0 draws).
//   4. Radiator & engine-bay world anchors (`computeUnderstructureEffectAnchors` / `*Into`):
//      - Exact yaw/pitch/roll quaternion & `scaleFit` transformation parity against `huskModelMatrix` + `sculptedCarFit`.
//      - Coherent live `crashGrid` displacement of front anchors with real `core.wasm`.
//      - Exact `engineLevel` steam (`>= 0.25`) -> smoke (`>= 0.52`) -> fire (`>= ENGINE_FIRE`) progression & intact chassis fire guard.
//   5. Occupant cabin survival envelope & real `core.wasm` intrusion proof (`computeOccupantSurvivalEnvelope`, `verifyCabinCoherence`):
//      - Explicitly excludes moving outer door trim (`Cabin.Door.L/R`, `Door_FL/FR`, `partId` 5..8, `bone` 1..2).
//      - Proves 0.0 mm interior displacement & 0.0 mm exterior intrusion across 100+ km/h frontal, pole, side T-bone,
//        and rollover impacts (desktop full-res + phone half-res) across multiple vehicles, plus negative unclamped failure test,
//        and optional real on-disk `v2-rebinned/near/car.glb` & `v2-understructure/understructure.glb` verification.
//
//   node engine/test/vehicle-damage-understructure.mjs

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lintSource } from '../../scripts/pipeline-registry-lint.mjs'
import { ENGINE_FIRE, engineLevel } from '../page/crash-field.ts'
import { FINE_LOOK_PER, HERO_ALL_PARTS } from '../page/hero-limits.mjs'
import { huskModelMatrix } from '../page/husk-car.ts'
import { SCULPTED_BONE, SCULPTED_PART_ID } from '../page/sculpted-car-decode.ts'
import { sculptedCarFit, VALOR_DUELIST_MANIFEST } from '../page/sculpted-car-manifest.ts'
import { SCULPTED_PANEL_INDEX } from '../page/vehicle-damage-map.ts'
import {
  buildSevereCabinCrashScenarios,
  classifyUnderstructureEngineStage,
  computeOccupantSurvivalEnvelope,
  computeUnderstructureEffectAnchors,
  computeUnderstructureEffectAnchorsInto,
  computeUnderstructureRevealMask,
  createUnderstructureEffectAnchorsScratch,
  evaluateCabinCoherenceOnGrid,
  filterUnderstructureRangesInto,
  isExcludedDoorTrimNode,
  parseUnderstructureGlbMetadata,
  parseUnderstructureManifest,
  parseUnderstructureRevealZone,
  resolveUnderstructurePipelineMode,
  selectUnderstructureSubmeshesInto,
  UNDERSTRUCTURE_EFFECT_THRESHOLDS,
  UNDERSTRUCTURE_REVEAL_BIT,
  UNDERSTRUCTURE_REVEAL_THRESHOLDS,
  UNDERSTRUCTURE_REVEAL_ZONE_NAMES,
  understructureRevealZoneBit,
  verifyCabinCoherence,
} from '../page/vehicle-damage-understructure.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '../..')
const ok = (msg) => console.log(`  ok   ${msg}`)

const approx = (a, b, eps = 1e-5, msg = '') => {
  assert.ok(
    Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps,
    `${msg ? `${msg}: ` : ''}expected ${a} ≈ ${b} (±${eps})`,
  )
}

function quatFromEulerYXZ(yaw, pitch, roll) {
  const cy = Math.cos(yaw * 0.5), sy = Math.sin(yaw * 0.5)
  const cx = Math.cos(pitch * 0.5), sx = Math.sin(pitch * 0.5)
  const cz = Math.cos(roll * 0.5), sz = Math.sin(roll * 0.5)
  return [
    cy * sx * cz + sy * cx * sz,
    sy * cx * cz - cy * sx * sz,
    cy * cx * sz - sy * sx * cz,
    cy * cx * cz + sy * sx * sz,
  ]
}

// Synthetic second sculpted vehicle manifest (compact electric sedan, Marconi 3 archetype, zero Valor constants)
const SYNTHETIC_COMPACT_MANIFEST = Object.freeze({
  id: 'marconi_3',
  displayName: 'Marconi 3',
  lengthMm: 4460,
  authoredLengthMeters: 4.52,
  wheelbaseMeters: 2.86,
  paintFallbackRgb: [0.12, 0.32, 0.72],
  cabinFrac: 0.44,
  door: {
    lengthMeters: 1.18,
    topMeters: 0.98,
    outerMeters: [1.05, 0.02, 0.05],
    innerMeters: [0.65, 0.24, 0.12],
    defaultOpenDegrees: 64,
  },
  cabin: {
    seatOffsetMeters: [-0.04, 0.40, -0.37],
    floorYMeters: 0.40,
    ceilHeightCells: 9.8,
    halfWidthCells: 3.15,
    steeringWheel: {
      centerMeters: [0.24, 0.90, -0.37],
      radiusMeters: 0.175,
      tiltSin: 0.34,
      tiltCos: 0.94,
      baseAngleRad: 0.16,
      maxTurnRad: 0.62,
      steerRatio: 7,
    },
  },
  display: {
    planeOriginMeters: [0.58, 0.91, -0.36],
  },
  lamps: {
    headMeters: [2.14, 0.68, 0.64],
    tailMeters: [-2.16, 0.80, 0.52],
    exhaustTipsMeters: [],
  },
  rig: {
    doorNodes: {
      fl: 'Door_FL',
      fr: 'Door_FR',
      cabinFl: 'Cabin.Door.L',
      cabinFr: 'Cabin.Door.R',
    },
  },
})

// ── 1. Vehicle-agnostic hygiene & pipeline-registry lint ───────────────────
{
  const srcPath = join(here, '../page/vehicle-damage-understructure.ts')
  const src = readFileSync(srcPath, 'utf8')
  assert.equal(/\b(valor_duelist|valor|duelist|marconi|hoshi|caliber|toro_furia)\b/i.test(src), false,
    'vehicle-damage-understructure.ts must stay strictly vehicle-agnostic (no vehicle IDs/names)')
  assert.equal(/2\.085|0\.56\b|0\.81\b/.test(src), false,
    'vehicle-damage-understructure.ts must not hardcode Valor anchor coordinates')
  assert.equal(/\b(window|document|navigator|GPUDevice|GPUTexture)\b/.test(src), false,
    'vehicle-damage-understructure.ts must stay zero DOM/WebGPU dependencies')
  assert.deepEqual(lintSource(src, srcPath), [], '0 pipeline-registry-lint violations')
  ok('vehicle-agnostic hygiene & zero DOM/WebGPU/pipeline-registry violations')
}

// ── 2. Manifest parsing, `deformWithCrashGrid: true` guard & on-disk GLB ───
const valorManifestJson = JSON.parse(
  readFileSync(join(repoRoot, 'tools/sculpted-cars/valor_duelist/valor-understructure-manifest.json'), 'utf8'),
)
const valorUnderMeta = parseUnderstructureManifest(valorManifestJson)
{
  assert.equal(UNDERSTRUCTURE_REVEAL_ZONE_NAMES.length, 8)
  let unionBits = 0
  for (const z of UNDERSTRUCTURE_REVEAL_ZONE_NAMES) {
    assert.equal(parseUnderstructureRevealZone(z), z)
    unionBits |= understructureRevealZoneBit(z)
  }
  assert.equal(unionBits, UNDERSTRUCTURE_REVEAL_BIT.ALL)
  assert.equal(parseUnderstructureRevealZone('unknown_zone'), null)

  assert.equal(valorUnderMeta.submeshes.length, 11)
  assert.equal(valorUnderMeta.zoneMaskPresent, UNDERSTRUCTURE_REVEAL_BIT.ALL)
  assert.equal(valorUnderMeta.totalTriangles, 29400)
  assert.equal(valorUnderMeta.allDeformWithCrashGrid, true)
  for (const sm of valorUnderMeta.submeshes) {
    assert.equal(sm.deformWithCrashGrid, true, `${sm.name} carries deformWithCrashGrid: true`)
  }
  assert.deepEqual(valorUnderMeta.radiatorAnchor, [2.085, 0.56, 0])
  assert.deepEqual(valorUnderMeta.engineBaySteamAnchor, [1.6, 0.81, 0])

  // Reject any manifest node disabling crash-grid deformation (would poke through crumpled skin!)
  assert.throws(
    () => parseUnderstructureManifest({
      meshNodes: [{ name: 'BadSubmesh', revealZone: 'front', extras: { revealZone: 'front', deformWithCrashGrid: false } }],
    }),
    /deformWithCrashGrid: true/,
  )
  assert.throws(
    () => parseUnderstructureManifest({
      meshNodes: [{ name: 'BadZone', revealZone: 'roof_invalid', extras: { deformWithCrashGrid: true } }],
    }),
    /invalid revealZone/,
  )

  // Scene-less GLB with nested parent -> child nodes must parse cleanly without duplicate-node throw
  const sceneLessJson = JSON.stringify({
    asset: { version: '2.0' },
    nodes: [
      { name: 'Root', children: [1], extras: { deformWithCrashGrid: true, radiatorAnchor: [1.9, 0.5, 0] } },
      { name: 'Front_Sub', mesh: 0, extras: { revealZone: 'front', deformWithCrashGrid: true } },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, mode: 4 }] }],
    accessors: [{ count: 3 }, { count: 3 }],
  })
  const jsonPad = Math.ceil(Buffer.byteLength(sceneLessJson) / 4) * 4
  const glbBuf = Buffer.alloc(20 + jsonPad)
  glbBuf.writeUInt32LE(0x46546c67, 0)
  glbBuf.writeUInt32LE(2, 4)
  glbBuf.writeUInt32LE(20 + jsonPad, 8)
  glbBuf.writeUInt32LE(jsonPad, 12)
  glbBuf.writeUInt32LE(0x4e4f534a, 16)
  glbBuf.write(sceneLessJson, 20, 'utf8')
  for (let i = 20 + Buffer.byteLength(sceneLessJson); i < 20 + jsonPad; i++) glbBuf[i] = 0x20
  const sceneLessMeta = parseUnderstructureGlbMetadata(glbBuf)
  assert.equal(sceneLessMeta.submeshes.length, 1)
  assert.equal(sceneLessMeta.submeshes[0].revealZone, 'front')
  assert.deepEqual(sceneLessMeta.radiatorAnchor, [1.9, 0.5, 0])

  ok('manifest & scene-less GLB parsing cover all 8 reveal zones & enforce deformWithCrashGrid: true')
}

// Optional real on-disk `understructure.glb` validation
const ON_DISK_UNDERSTRUCTURE_GLB = join(homedir(), '.cache', 'vw-astra-blender-valor-runtime', 'v2-understructure', 'understructure.glb')
if (existsSync(ON_DISK_UNDERSTRUCTURE_GLB)) {
  const glbBytes = readFileSync(ON_DISK_UNDERSTRUCTURE_GLB)
  const glbMeta = parseUnderstructureGlbMetadata(glbBytes)
  assert.equal(glbMeta.submeshes.length, valorUnderMeta.submeshes.length, 'GLB submesh count matches manifest')
  assert.equal(glbMeta.zoneMaskPresent, UNDERSTRUCTURE_REVEAL_BIT.ALL, 'GLB covers all 8 reveal zones')
  assert.equal(glbMeta.totalTriangles, valorUnderMeta.totalTriangles, 'GLB triangle count matches manifest (29,400)')
  assert.equal(glbMeta.allDeformWithCrashGrid, true, 'every GLB submesh sets deformWithCrashGrid: true')
  assert.ok(glbMeta.radiatorAnchor && glbMeta.engineBaySteamAnchor, 'GLB exposes radiator & engine-bay anchors')
  for (let a = 0; a < 3; a++) {
    approx(glbMeta.radiatorAnchor[a], valorUnderMeta.radiatorAnchor[a], 1e-4, `GLB radiatorAnchor[${a}]`)
    approx(glbMeta.engineBaySteamAnchor[a], valorUnderMeta.engineBaySteamAnchor[a], 1e-4, `GLB engineBaySteamAnchor[${a}]`)
  }
  const manifestByName = new Map(valorUnderMeta.submeshes.map((s) => [s.name, s]))
  for (const sm of glbMeta.submeshes) {
    const ref = manifestByName.get(sm.name)
    assert.ok(ref, `GLB mesh node "${sm.name}" present in manifest`)
    assert.equal(sm.revealZone, ref.revealZone, `${sm.name} revealZone matches manifest`)
    assert.equal(sm.triangles, ref.triangles, `${sm.name} triangles match manifest`)
    assert.equal(sm.deformWithCrashGrid, true, `${sm.name} deformWithCrashGrid === true`)
  }
  ok(`on-disk understructure.glb validated (${glbMeta.submeshes.length} submeshes, ${glbMeta.totalTriangles} tris, 8/8 zones)`)
} else {
  ok('on-disk understructure.glb absent (skipped optional cache check)')
}

// ── 3. Selective Intact Occlusion Culling & Reveal Mask ────────────────────
{
  const selected = []
  const ranges = valorUnderMeta.submeshes.map((s, i) => ({
    revealBit: s.revealBit,
    deformWithCrashGrid: s.deformWithCrashGrid,
    first: i * 300,
    count: 300,
  }))
  const visibleSpans = []

  // Intact fast path -> exact 0 (0 draw calls!)
  assert.equal(computeUnderstructureRevealMask(null), 0)
  assert.equal(computeUnderstructureRevealMask(undefined), 0)
  const intactState = {
    panel_health: [1, 1, 1, 1, 1, 1],
    detached_panels: 0,
    detached_wheels: 0,
    wheel_health: [1, 1, 1, 1],
    doorFL: 0,
    doorFR: 0,
    hoodDamage: 0,
    hull_crush: [0, 0, 0, 0, 0, 0],
    partMask: HERO_ALL_PARTS,
  }
  const intactMask = computeUnderstructureRevealMask(intactState)
  assert.equal(intactMask, UNDERSTRUCTURE_REVEAL_BIT.NONE)
  assert.equal(selectUnderstructureSubmeshesInto(valorUnderMeta.submeshes, intactMask, selected).length, 0)
  assert.equal(filterUnderstructureRangesInto(ranges, intactMask, visibleSpans), 0)
  assert.equal(visibleSpans.length, 0)
  assert.equal(resolveUnderstructurePipelineMode(intactMask, false), 'culled')
  assert.equal(resolveUnderstructurePipelineMode(intactMask, true), 'culled')

  // Boundary values still intact: panel_health === 0.75, wheel_health === 0.36, door === 0.004, hoodDamage === 0.17
  assert.equal(computeUnderstructureRevealMask({
    panel_health: [0.75, 0.75, 0.75, 0.75, 0.75, 0.75],
    wheel_health: [0.36, 0.36, 0.36, 0.36],
    doorFL: 0.004,
    doorFR: 0.004,
    hoodDamage: 0.17,
    frontCrushCells: 0.79,
    rearCrushCells: 0.79,
  }), 0)

  // Non-finite inputs must stay safe and never falsely reveal
  assert.equal(computeUnderstructureRevealMask({
    panel_health: [NaN, Infinity, -Infinity, NaN, NaN, NaN],
    wheel_health: [NaN, NaN, NaN, NaN],
    doorFL: NaN,
    doorFR: -1,
    hoodDamage: NaN,
    frontCrushCells: NaN,
  }), 0)

  // Hood unlatch/fold -> instant front reveal ONLY (4 front sub-meshes)
  const hoodBuckleMask = computeUnderstructureRevealMask({
    ...intactState,
    panel_health: [1, 1, UNDERSTRUCTURE_REVEAL_THRESHOLDS.panelHealthBelow - 0.01, 1, 1, 1],
  })
  assert.equal(hoodBuckleMask, UNDERSTRUCTURE_REVEAL_BIT.FRONT)
  selectUnderstructureSubmeshesInto(valorUnderMeta.submeshes, hoodBuckleMask, selected)
  assert.equal(selected.length, 4, 'hood fold reveals all 4 front under-structure submeshes')
  assert.ok(selected.every((s) => s.revealZone === 'front' && s.deformWithCrashGrid === true))
  assert.equal(resolveUnderstructurePipelineMode(hoodBuckleMask, true), 'crash_deformed')
  assert.equal(resolveUnderstructurePipelineMode(hoodBuckleMask, false), 'undeformed')

  // Front bumper detach -> front
  assert.equal(
    computeUnderstructureRevealMask({ ...intactState, detached_panels: 1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER }),
    UNDERSTRUCTURE_REVEAL_BIT.FRONT,
  )
  // Front crumple (`hoodDamage >= 0.18` or `hull_crush[+X] >= 0.8`) -> front
  assert.equal(
    computeUnderstructureRevealMask({ ...intactState, hoodDamage: UNDERSTRUCTURE_REVEAL_THRESHOLDS.hoodDamageAt }),
    UNDERSTRUCTURE_REVEAL_BIT.FRONT,
  )
  assert.equal(
    computeUnderstructureRevealMask({ ...intactState, hull_crush: [0, 0, 0, 0.85, 0, 0] }),
    UNDERSTRUCTURE_REVEAL_BIT.FRONT,
  )

  // Rear bumper / tailgate damage / rear crush -> rear ONLY
  assert.equal(
    computeUnderstructureRevealMask({ ...intactState, panel_health: [1, 0.70, 1, 1, 1, 1] }),
    UNDERSTRUCTURE_REVEAL_BIT.REAR,
  )
  assert.equal(
    computeUnderstructureRevealMask({ ...intactState, detached_panels: 1 << SCULPTED_PANEL_INDEX.TAILGATE }),
    UNDERSTRUCTURE_REVEAL_BIT.REAR,
  )
  assert.equal(
    computeUnderstructureRevealMask({ ...intactState, hull_crush: [0.9, 0, 0, 0, 0, 0] }),
    UNDERSTRUCTURE_REVEAL_BIT.REAR,
  )

  // Doors open, bent, or detached -> door_L / door_R ONLY
  assert.equal(
    computeUnderstructureRevealMask({ ...intactState, doorFL: 0.45 }),
    UNDERSTRUCTURE_REVEAL_BIT.DOOR_L,
  )
  assert.equal(
    computeUnderstructureRevealMask({ ...intactState, doorFR: 0.15 }),
    UNDERSTRUCTURE_REVEAL_BIT.DOOR_R,
  )
  assert.equal(
    computeUnderstructureRevealMask({ ...intactState, panel_health: [1, 1, 1, 1, 0.5, 1] }),
    UNDERSTRUCTURE_REVEAL_BIT.DOOR_L,
  )
  assert.equal(
    computeUnderstructureRevealMask({ ...intactState, detached_panels: 1 << SCULPTED_PANEL_INDEX.DOOR_R }),
    UNDERSTRUCTURE_REVEAL_BIT.DOOR_R,
  )

  // Individual wheels buckled heavily or detached -> exact matching wheel_* corner (canonical corner order)
  const expectedWheelBits = [
    UNDERSTRUCTURE_REVEAL_BIT.WHEEL_FL,
    UNDERSTRUCTURE_REVEAL_BIT.WHEEL_FR,
    UNDERSTRUCTURE_REVEAL_BIT.WHEEL_RL,
    UNDERSTRUCTURE_REVEAL_BIT.WHEEL_RR,
  ]
  for (let c = 0; c < 4; c++) {
    const wh = [1, 1, 1, 1]
    wh[c] = UNDERSTRUCTURE_REVEAL_THRESHOLDS.wheelHealthAtOrBelow
    assert.equal(
      computeUnderstructureRevealMask({ ...intactState, wheelHealth: wh }),
      expectedWheelBits[c],
      `canonical wheelHealth[${c}] <= threshold reveals corner ${c}`,
    )
    assert.equal(
      computeUnderstructureRevealMask({ ...intactState, detachedWheels: 1 << c }),
      expectedWheelBits[c],
      `canonical detachedWheels bit ${c} reveals corner ${c}`,
    )
  }

  // Rear-first `motor.feet` remapping (matches fleet.mjs / car-preset.ts / buildSculptedStageCore)
  const rearFirstFeet = [
    { at: [8, 0, 2] },  // foot 0 = RL (-X, -Z)
    { at: [8, 0, 18] }, // foot 1 = RR (-X, +Z)
    { at: [38, 0, 2] }, // foot 2 = FL (+X, -Z)
    { at: [38, 0, 18] }, // foot 3 = FR (+X, +Z)
  ]
  const rearFirstExpected = [
    UNDERSTRUCTURE_REVEAL_BIT.WHEEL_RL,
    UNDERSTRUCTURE_REVEAL_BIT.WHEEL_RR,
    UNDERSTRUCTURE_REVEAL_BIT.WHEEL_FL,
    UNDERSTRUCTURE_REVEAL_BIT.WHEEL_FR,
  ]
  for (let f = 0; f < 4; f++) {
    const whFeet = [1, 1, 1, 1]
    whFeet[f] = 0.2
    assert.equal(
      computeUnderstructureRevealMask({ ...intactState, wheel_health: whFeet, feet: rearFirstFeet, front: 0 }),
      rearFirstExpected[f],
      `rear-first motor.feet wheel_health[${f}] remaps to exact physical corner`,
    )
    assert.equal(
      computeUnderstructureRevealMask({ ...intactState, detached_wheels: 1 << f, feet: rearFirstFeet, front: 0 }),
      rearFirstExpected[f],
      `rear-first motor.feet detached_wheels bit ${f} remaps to exact physical corner`,
    )
  }

  // Coalescing contiguous draw spans on multi-zone reveal
  const multiMask = UNDERSTRUCTURE_REVEAL_BIT.FRONT | UNDERSTRUCTURE_REVEAL_BIT.DOOR_L | UNDERSTRUCTURE_REVEAL_BIT.WHEEL_FR
  const spanCount = filterUnderstructureRangesInto(ranges, multiMask, visibleSpans)
  assert.ok(spanCount > 0 && spanCount < 6, 'contiguous revealed ranges coalesce cleanly')
  const totalRevealedIndices = visibleSpans.reduce((acc, sp) => acc + sp.count, 0)
  assert.equal(totalRevealedIndices, (4 + 1 + 1) * 300, 'exact revealed index count')

  // Repair resets revealMask back to 0 (0 draws)
  const repairedMask = computeUnderstructureRevealMask(intactState)
  assert.equal(repairedMask, 0)
  assert.equal(filterUnderstructureRangesInto(ranges, repairedMask, visibleSpans), 0)
  ok('selective intact occlusion culling, per-zone reveals, range coalescing & repair reset')
}

// ── Load real `core.wasm` ──────────────────────────────────────────────────
const wasmPath = join(here, '../page/core.wasm')
if (!existsSync(wasmPath)) {
  throw new Error(`Missing ${wasmPath}. Run "npm --prefix engine run core" first.`)
}
const core = (await WebAssembly.instantiate(await readFile(wasmPath), {})).instance.exports

// ── 4. Radiator & Engine-Bay Anchors + `engineLevel` Progression ───────────
{
  const valorFit = sculptedCarFit(VALOR_DUELIST_MANIFEST)
  const pose = {
    pos: [1240.5, 18.25, -432.75],
    rot: quatFromEulerYXZ(0.73, -0.19, 0.31),
    off: [23.1, 4.2, 9.8],
    size: [47, 14, 20],
  }
  const origin = [1000, 10, -400]

  // Verify exact bit-level parity against `huskModelMatrix` + `sculptedCarFit`
  const modelMat = new Float64Array(16)
  huskModelMatrix(modelMat, pose, origin)
  for (let i = 0; i < 12; i++) modelMat[i] *= valorFit.fineCellsPerMeter
  const matTransform = (m) => [
    modelMat[0] * m[0] + modelMat[4] * m[1] + modelMat[8] * m[2] + modelMat[12],
    modelMat[1] * m[0] + modelMat[5] * m[1] + modelMat[9] * m[2] + modelMat[13],
    modelMat[2] * m[0] + modelMat[6] * m[1] + modelMat[10] * m[2] + modelMat[14],
  ]

  const expectedRad = matTransform(valorUnderMeta.radiatorAnchor)
  const expectedEng = matTransform(valorUnderMeta.engineBaySteamAnchor)

  const scratch = createUnderstructureEffectAnchorsScratch()
  const steamRes = computeUnderstructureEffectAnchorsInto(
    {
      pose,
      scaleFit: VALOR_DUELIST_MANIFEST,
      anchors: valorUnderMeta,
      origin,
      hoodDamage: 0.40,
      chassis: { wear: 0.0, wrecked: false },
      health: 0.85,
    },
    scratch,
  )
  assert.equal(steamRes, scratch, '*Into returns caller scratch object (zero allocation)')
  assert.equal(steamRes.radiatorSource, 'authored')
  assert.equal(steamRes.engineBaySource, 'authored')
  for (let a = 0; a < 3; a++) {
    approx(steamRes.radiatorWorld[a], expectedRad[a], 1e-6, `radiatorWorld[${a}] across yaw/pitch/roll`)
    approx(steamRes.engineBayWorld[a], expectedEng[a], 1e-6, `engineBayWorld[${a}] across yaw/pitch/roll`)
    approx(steamRes.primaryEmitWorld[a], expectedRad[a], 1e-6, `steam emits at radiatorWorld[${a}]`)
  }
  assert.equal(steamRes.stage, 'steam')
  assert.equal(steamRes.active, true)
  approx(steamRes.level, engineLevel(0.40, { wear: 0.0, wrecked: false }, 0.85), 1e-9)
  approx(Math.hypot(steamRes.outDir[0], steamRes.outDir[2]), 1, 1e-6, 'horizontal outDir is unit length')
  assert.equal(steamRes.outDir[1], 0)

  // Intact hood -> none
  const noneRes = computeUnderstructureEffectAnchors({
    pose,
    scaleFit: VALOR_DUELIST_MANIFEST,
    anchors: valorUnderMeta,
    hoodDamage: 0,
    chassis: { wear: 0, wrecked: false },
    health: 1,
  })
  assert.equal(noneRes.stage, 'none')
  assert.equal(noneRes.active, false)
  assert.equal(noneRes.level, 0)

  // Intact chassis with heavy hoodDamage still caps at steam (`#704` rule in crash-field.ts)
  const cappedSteam = computeUnderstructureEffectAnchors({
    pose,
    scaleFit: VALOR_DUELIST_MANIFEST,
    anchors: valorUnderMeta,
    hoodDamage: 1.0,
    chassis: { wear: 0, wrecked: false },
    health: 1.0,
  })
  assert.equal(cappedSteam.stage, 'steam')
  assert.ok(cappedSteam.level < UNDERSTRUCTURE_EFFECT_THRESHOLDS.smokeMin)

  // Moderate wear + hoodDamage -> smoke at engine bay
  const smokeRes = computeUnderstructureEffectAnchors({
    pose,
    scaleFit: VALOR_DUELIST_MANIFEST,
    anchors: valorUnderMeta,
    origin,
    hoodDamage: 0.68,
    chassis: { wear: 0.45, wrecked: false },
    health: 0.45,
  })
  assert.equal(smokeRes.stage, 'smoke')
  assert.ok(smokeRes.level >= UNDERSTRUCTURE_EFFECT_THRESHOLDS.smokeMin && smokeRes.level < ENGINE_FIRE)
  for (let a = 0; a < 3; a++) {
    approx(smokeRes.primaryEmitWorld[a], expectedEng[a], 1e-6, `smoke emits at engineBayWorld[${a}]`)
  }

  // Near-wreck / wrecked chassis + heavy hoodDamage -> fire at engine bay
  const fireRes = computeUnderstructureEffectAnchors({
    pose,
    scaleFit: VALOR_DUELIST_MANIFEST,
    anchors: valorUnderMeta,
    origin,
    hoodDamage: 0.90,
    chassis: { wear: 0.80, wrecked: false },
    health: 0.15,
  })
  assert.equal(fireRes.stage, 'fire')
  assert.ok(fireRes.level >= ENGINE_FIRE)
  assert.equal(classifyUnderstructureEngineStage(ENGINE_FIRE), 'fire')
  for (let a = 0; a < 3; a++) {
    approx(fireRes.primaryEmitWorld[a], expectedEng[a], 1e-6, `fire emits at engineBayWorld[${a}]`)
  }

  // Vehicle-agnostic bounding-box fallback (no authored anchors, synthetic Marconi 3 archetype)
  const fallbackRes = computeUnderstructureEffectAnchors({
    pose: { pos: [0, 0, 0], rot: [0, 0, 0, 1], size: [45, 14, 19] },
    scaleFit: SYNTHETIC_COMPACT_MANIFEST,
    manifest: SYNTHETIC_COMPACT_MANIFEST,
    boundsMeters: { min: [-2.26, 0, -0.92], max: [2.26, 1.42, 0.92] },
    hoodDamage: 0.35,
    chassis: { wear: 0.1, wrecked: false },
    health: 0.8,
  })
  assert.equal(fallbackRes.radiatorSource, 'fallback')
  assert.equal(fallbackRes.engineBaySource, 'fallback')
  assert.ok(fallbackRes.radiatorMeters[0] > fallbackRes.engineBayMeters[0], 'fallback radiator sits ahead of engine bay')
  assert.ok(fallbackRes.radiatorMeters[0] > 1.5 && fallbackRes.radiatorMeters[0] < 2.26, 'fallback radiator sits inside nose')
  assert.ok(fallbackRes.engineBayMeters[1] > fallbackRes.radiatorMeters[1], 'fallback engine bay sits above radiator core')
  assert.equal(fallbackRes.stage, 'steam')
  assert.equal(fallbackRes.crashApplied, false)
  assert.equal(fallbackRes.boxOffsetApplied, false)

  // Missing size with pose.off or crashGrid must throw loudly instead of silently producing shifted anchors
  assert.throws(
    () => computeUnderstructureEffectAnchors({
      pose: { pos: [0, 0, 0], rot: [0, 0, 0, 1], off: [10, 4, 5] },
      scaleFit: VALOR_DUELIST_MANIFEST,
      anchors: valorUnderMeta,
      hoodDamage: 0.5,
      health: 0.5,
    }),
    /pose\.off requires a valid finite pose\.size/,
  )
  assert.throws(
    () => computeUnderstructureEffectAnchors({
      pose: { pos: [0, 0, 0], rot: [0, 0, 0, 1] },
      scaleFit: VALOR_DUELIST_MANIFEST,
      anchors: valorUnderMeta,
      hoodDamage: 0.5,
      health: 0.5,
      crashGrid: { revision: 1, dims: [2, 2, 2], texel: 4, grid: new Uint16Array(32), rig: null },
    }),
    /crashGrid requires positive coarseSize or pose\.size/,
  )
  ok('radiator & engine-bay world anchors match huskModelMatrix across yaw/pitch/roll + engineLevel progression + bounds fallback')
}

// ── 5. Occupant Cabin Survival Envelope & Real `core.wasm` Intrusion Proof ─
{
  const valorCoarseSize = [47, 14, 20]
  const compactCoarseSize = [45, 15, 19]

  // Door trim exclusion predicate checks
  assert.equal(isExcludedDoorTrimNode({ name: 'Cabin.Door.L', partId: SCULPTED_PART_ID.DOOR_FL }), true)
  assert.equal(isExcludedDoorTrimNode({ name: 'Cabin.Door.R', partId: SCULPTED_PART_ID.DOOR_FR }), true)
  assert.equal(isExcludedDoorTrimNode({ name: 'Cabin.Release.L', partId: SCULPTED_PART_ID.DOOR_FL }), true)
  assert.equal(isExcludedDoorTrimNode({ name: 'Door_FL', bone: SCULPTED_BONE.DOOR_FL }), true)
  assert.equal(isExcludedDoorTrimNode({ name: 'CustomInnerDoor', bone: SCULPTED_BONE.DOOR_FR }), true)
  assert.equal(isExcludedDoorTrimNode({ name: 'Cabin.Seat.L', partId: SCULPTED_PART_ID.COCKPIT }), false)
  assert.equal(isExcludedDoorTrimNode({ name: 'Cabin.Steering', bone: SCULPTED_BONE.CABIN_STEERING }), false)

  // Prove wide outer door trim nodes NEVER widen the rigid survival envelope
  const coreNodesOnly = [
    { name: 'Cabin.Seat.L', minMeters: [-0.416, 0.285, -0.661], maxMeters: [0.363, 1.220, -0.159], partId: SCULPTED_PART_ID.COCKPIT },
    { name: 'Cabin.Seat.R', minMeters: [-0.416, 0.285, 0.159], maxMeters: [0.363, 1.220, 0.661], partId: SCULPTED_PART_ID.COCKPIT },
    { name: 'Cabin.Steering', minMeters: [0.205, 0.717, -0.593], maxMeters: [0.373, 1.065, -0.202], bone: SCULPTED_BONE.CABIN_STEERING },
    { name: 'Cabin.Pedal.Brake', minMeters: [0.669, 0.305, -0.461], maxMeters: [0.781, 0.612, -0.330], bone: SCULPTED_BONE.CABIN_PEDAL_BRAKE },
    { name: 'Cabin.Display.Driver', minMeters: [0.604, 0.841, -0.443], maxMeters: [0.626, 0.948, -0.352], partId: SCULPTED_PART_ID.COCKPIT },
  ]
  const withWideDoorTrim = [
    ...coreNodesOnly,
    { name: 'Cabin.Door.L', minMeters: [-0.459, 0.282, -0.854], maxMeters: [0.769, 0.968, -0.724], partId: SCULPTED_PART_ID.DOOR_FL },
    { name: 'Cabin.Door.R', minMeters: [-0.459, 0.282, 0.724], maxMeters: [0.769, 0.968, 0.854], partId: SCULPTED_PART_ID.DOOR_FR },
    { name: 'Door_FL', minMeters: [-0.50, 0.20, -0.96], maxMeters: [0.85, 1.00, -0.82], bone: SCULPTED_BONE.DOOR_FL },
  ]

  const envWithoutDoors = computeOccupantSurvivalEnvelope({
    manifest: VALOR_DUELIST_MANIFEST,
    coarseSize: valorCoarseSize,
    cabinNodes: coreNodesOnly,
  })
  const envWithDoors = computeOccupantSurvivalEnvelope({
    manifest: VALOR_DUELIST_MANIFEST,
    coarseSize: valorCoarseSize,
    cabinNodes: withWideDoorTrim,
  })
  assert.deepEqual(envWithDoors.excludedDoorTrimNodes, ['Cabin.Door.L', 'Cabin.Door.R', 'Door_FL'])
  assert.equal(envWithDoors.includedCoreNodes.length, coreNodesOnly.length)
  assert.deepEqual(envWithDoors.clippedCoreNodes, [])
  assert.deepEqual(envWithDoors.unmatchedCabinNodes, [])
  assert.ok(envWithDoors.boxMeters.max[2] < 0.724, 'survival box stays strictly inboard of Cabin.Door.R inner face')
  assert.ok(envWithDoors.boxMeters.min[2] > -0.724, 'survival box stays strictly inboard of Cabin.Door.L inner face')
  assert.ok(envWithDoors.boxMeters.max[2] <= envWithoutDoors.boxMeters.max[2] + 1e-6, 'door trim never expands survival box')
  assert.ok(envWithDoors.boxMeters.min[2] >= envWithoutDoors.boxMeters.min[2] - 1e-6, 'door trim never expands survival box')

  // Common alternate naming conventions (Seat_L, Cabin_Seat_L, Cabin.DriverSeat, Dashboard, Cabin.Pedals, Cabin.Seats)
  const altNameEnv = computeOccupantSurvivalEnvelope({
    manifest: SYNTHETIC_COMPACT_MANIFEST,
    coarseSize: compactCoarseSize,
    cabinNodes: [
      { name: 'Seat_L', minMeters: [-0.4, 0.3, -0.6], maxMeters: [0.3, 1.1, -0.15] },
      { name: 'Cabin_Seat_R', minMeters: [-0.4, 0.3, 0.15], maxMeters: [0.3, 1.1, 0.6] },
      { name: 'Cabin.DriverSeat', minMeters: [-0.35, 0.3, -0.58], maxMeters: [0.28, 1.12, -0.18] },
      { name: 'Dashboard', minMeters: [0.45, 0.7, -0.6], maxMeters: [0.75, 1.0, 0.6] },
      { name: 'Cabin.Pedals', minMeters: [0.65, 0.25, -0.5], maxMeters: [0.82, 0.55, -0.2] },
      { name: 'Cabin.Seats', minMeters: [-0.42, 0.3, -0.6], maxMeters: [0.32, 1.15, 0.6] },
      { name: 'Cabin.Fixed', minMeters: [-1.4, 0.2, -0.72], maxMeters: [1.0, 1.35, 0.72] },
    ],
  })
  assert.equal(altNameEnv.includedCoreNodes.length, 6, 'all 6 alternate occupant node names recognized')
  assert.deepEqual(altNameEnv.unmatchedCabinNodes, ['Cabin.Fixed'], 'non-core outer cabin shell reported transparently')

  // Cropped-grid (`low` non-zero) upper clamp check
  const croppedEnv = computeOccupantSurvivalEnvelope({
    manifest: VALOR_DUELIST_MANIFEST,
    coarseSize: valorCoarseSize,
    low: [2, 1, 1],
    per: FINE_LOOK_PER,
  })
  assert.ok(croppedEnv.cabinBox.max[0] <= (valorCoarseSize[0] - 2) * FINE_LOOK_PER)
  assert.ok(croppedEnv.cabinBox.max[1] <= (valorCoarseSize[1] - 1) * FINE_LOOK_PER)
  assert.ok(croppedEnv.cabinBox.max[2] <= (valorCoarseSize[2] - 1) * FINE_LOOK_PER)

  // Cab-forward 4.0 m vehicle with forward brake pedal at x = 1.55..1.70 m (proves zero silent clipping & 0.0 mm pedal movement)
  const CAB_FORWARD_MANIFEST = Object.freeze({
    ...SYNTHETIC_COMPACT_MANIFEST,
    id: 'cab_forward_test',
    lengthMm: 4000,
    authoredLengthMeters: 4.0,
    cabin: {
      ...SYNTHETIC_COMPACT_MANIFEST.cabin,
      seatOffsetMeters: [0.65, 0.45, -0.36],
      floorYMeters: 0.45,
      steeringWheel: { ...SYNTHETIC_COMPACT_MANIFEST.cabin.steeringWheel, centerMeters: [1.10, 0.95, -0.36] },
    },
    display: { planeOriginMeters: [1.45, 0.95, -0.36] },
  })
  const cabFwdCoarse = [40, 16, 18]
  const cabFwdEnv = computeOccupantSurvivalEnvelope({
    manifest: CAB_FORWARD_MANIFEST,
    coarseSize: cabFwdCoarse,
    cabinNodes: [
      { name: 'Cabin.Pedal.Brake', minMeters: [1.55, 0.35, -0.42], maxMeters: [1.70, 0.62, -0.28] },
    ],
  })
  assert.deepEqual(cabFwdEnv.clippedCoreNodes, [], 'cab-forward brake pedal fits unclipped inside survival box')
  assert.ok(cabFwdEnv.boxMeters.max[0] >= 1.70 - 1e-6, 'survival box covers cab-forward pedal at x = 1.70 m')
  const cabFwdPedalFine = [
    (cabFwdCoarse[0] * 0.5 + 1.625 * 10) * FINE_LOOK_PER,
    0.48 * 10 * FINE_LOOK_PER,
    (cabFwdCoarse[2] * 0.5 - 0.35 * 10) * FINE_LOOK_PER,
  ]
  const cabFwdFrontal = buildSevereCabinCrashScenarios(cabFwdCoarse, FINE_LOOK_PER)[0]
  const cabFwdReport = verifyCabinCoherence(
    core,
    cabFwdEnv.cabinBox,
    cabFwdFrontal.impacts,
    [{ name: 'cab_forward_brake_pedal', fine: cabFwdPedalFine, role: 'interior' }],
    { coarseSize: cabFwdCoarse, per: FINE_LOOK_PER, scaleFit: CAB_FORWARD_MANIFEST },
  )
  assert.equal(cabFwdReport.ok, true, 'cab-forward real pedal survives 120 km/h frontal crash with 0.0 mm displacement')
  assert.equal(cabFwdReport.maxInteriorDisplacementMm, 0)
  assert.equal(cabFwdReport.maxGridExteriorIntrusionMm, 0)

  // Deliberate out-of-body core node MUST be surfaced in `clippedCoreNodes` (never silently swallowed)
  const clippedEnv = computeOccupantSurvivalEnvelope({
    manifest: CAB_FORWARD_MANIFEST,
    coarseSize: cabFwdCoarse,
    cabinNodes: [{ name: 'Cabin.Pedal.TooFarForward', minMeters: [1.95, 0.35, -0.3], maxMeters: [2.10, 0.55, -0.2] }],
  })
  assert.deepEqual(clippedEnv.clippedCoreNodes, ['Cabin.Pedal.TooFarForward'])

  // Verify every canonical reference point lies inside survivalBox
  assert.ok(envWithDoors.referencePoints.length >= 6)
  for (const rp of envWithDoors.referencePoints) {
    for (let a = 0; a < 3; a++) {
      assert.ok(
        rp.fine[a] >= envWithDoors.cabinBox.min[a] && rp.fine[a] <= envWithDoors.cabinBox.max[a],
        `reference point "${rp.name}" axis ${a} lies inside survivalBox`,
      )
    }
  }

  // Real `core.wasm` 100+ km/h frontal, pole, side T-bone & rollover proof across BOTH vehicles and fullRes/halfRes!
  const vehicles = [
    { label: 'valor_duelist', manifest: VALOR_DUELIST_MANIFEST, coarseSize: valorCoarseSize, env: envWithDoors },
    {
      label: 'marconi_3',
      manifest: SYNTHETIC_COMPACT_MANIFEST,
      coarseSize: compactCoarseSize,
      env: computeOccupantSurvivalEnvelope({
        manifest: SYNTHETIC_COMPACT_MANIFEST,
        coarseSize: compactCoarseSize,
      }),
    },
  ]

  let frontalGridForAnchorTest = null
  for (const v of vehicles) {
    const scenarios = buildSevereCabinCrashScenarios(v.coarseSize, FINE_LOOK_PER)
    assert.equal(scenarios.length, 4)
    for (const halfRes of [false, true]) {
      for (const sc of scenarios) {
        assert.ok(sc.speedKmh >= 100, `${sc.kind} scenario is 100+ km/h (${sc.speedKmh} km/h)`)
        const samplePoints = [
          ...v.env.referencePoints.map((rp) => ({ name: rp.name, fine: rp.fine, role: 'interior' })),
          ...sc.exteriorProbes,
        ]
        const report = verifyCabinCoherence(core, v.env.cabinBox, sc.impacts, samplePoints, {
          coarseSize: v.coarseSize,
          per: FINE_LOOK_PER,
          halfRes,
          scaleFit: v.manifest,
        })
        assert.equal(report.ok, true, `${v.label} ${sc.kind} (halfRes=${halfRes}) must pass cabin coherence`)
        assert.equal(report.maxInteriorDisplacementMm, 0, `${v.label} ${sc.kind} (halfRes=${halfRes}) 0.0 mm interior displacement`)
        assert.equal(report.maxIntrusionMm, 0, `${v.label} ${sc.kind} (halfRes=${halfRes}) 0.0 mm cabin intrusion`)
        assert.equal(report.maxGridExteriorIntrusionMm, 0, `${v.label} ${sc.kind} (halfRes=${halfRes}) 0.0 mm whole-grid exterior intrusion`)
        assert.equal(report.failedPoints.length, 0)
        assert.ok(
          report.maxGridDisplacementMm > 40,
          `${v.label} ${sc.kind} (halfRes=${halfRes}) produced real crumple (${report.maxGridDisplacementMm.toFixed(1)} mm)`,
        )
        if (v.label === 'valor_duelist' && sc.kind === 'frontal' && !halfRes) {
          frontalGridForAnchorTest = report.grid
        }
      }
    }
  }

  // Verify live crashGrid shifts radiator anchor coherently inward under 120 km/h frontal crush
  assert.ok(frontalGridForAnchorTest, 'captured frontal crash grid')
  const restAnchor = computeUnderstructureEffectAnchors({
    pose: { pos: [0, 0, 0], rot: [0, 0, 0, 1], size: valorCoarseSize },
    scaleFit: VALOR_DUELIST_MANIFEST,
    anchors: valorUnderMeta,
    hoodDamage: 0.85,
    chassis: { wear: 0.85, wrecked: false },
    health: 0.1,
  })
  const crushedAnchor = computeUnderstructureEffectAnchors({
    pose: { pos: [0, 0, 0], rot: [0, 0, 0, 1], size: valorCoarseSize },
    scaleFit: VALOR_DUELIST_MANIFEST,
    anchors: valorUnderMeta,
    hoodDamage: 0.85,
    chassis: { wear: 0.85, wrecked: false },
    health: 0.1,
    crashGrid: frontalGridForAnchorTest,
  })
  assert.equal(crushedAnchor.crashApplied, true, 'crashApplied flag is true when crashGrid was sampled')
  assert.ok(
    crushedAnchor.radiatorMeters[0] < restAnchor.radiatorMeters[0] - 0.05,
    `frontal crashGrid shifts radiator anchor inward (${crushedAnchor.radiatorMeters[0].toFixed(3)} m < ${restAnchor.radiatorMeters[0].toFixed(3)} m)`,
  )

  // Negative checks (both interior & exterior): unclamped zero-volume survival box MUST fail against real cabin envelope
  const frontalScenario = buildSevereCabinCrashScenarios(valorCoarseSize, FINE_LOOK_PER)[0]
  const sideScenario = buildSevereCabinCrashScenarios(valorCoarseSize, FINE_LOOK_PER)[2]
  const zeroBox = { min: [0, 0, 0], max: [0, 0, 0] }
  const exposedPoint = { name: 'unprotected_front_point', fine: [valorCoarseSize[0] * FINE_LOOK_PER * 0.92, 24, 40], role: 'interior' }
  const negInterior = verifyCabinCoherence(core, zeroBox, frontalScenario.impacts, [exposedPoint], {
    coarseSize: valorCoarseSize,
    per: FINE_LOOK_PER,
    scaleFit: VALOR_DUELIST_MANIFEST,
  })
  assert.equal(negInterior.ok, false, 'verifier catches unprotected interior point displacement')
  assert.ok(negInterior.maxInteriorDisplacementMm > 50, 'unprotected point reports real displacement in mm')
  assert.equal(negInterior.failedPoints.length, 1)

  // Negative exterior check: unclamped 108 km/h side T-bone pushes exterior door skin INTO real survivalBox
  const unclampedSide = verifyCabinCoherence(core, zeroBox, sideScenario.impacts, [sideScenario.exteriorProbes[0]], {
    coarseSize: valorCoarseSize,
    per: FINE_LOOK_PER,
    scaleFit: VALOR_DUELIST_MANIFEST,
  })
  const mmPerFineValor = 1000 / sculptedCarFit(VALOR_DUELIST_MANIFEST).fineCellsPerMeter
  const negExterior = evaluateCabinCoherenceOnGrid(
    unclampedSide.grid,
    envWithDoors.cabinBox,
    [
      {
        name: 'outer_door_skin_unclamped',
        fine: [
          (envWithDoors.cabinBox.min[0] + envWithDoors.cabinBox.max[0]) * 0.5,
          (envWithDoors.cabinBox.min[1] + envWithDoors.cabinBox.max[1]) * 0.5,
          envWithDoors.cabinBox.min[2] - 2.0,
        ],
        role: 'exterior',
      },
    ],
    mmPerFineValor,
  )
  assert.equal(negExterior.ok, false, 'unclamped side T-bone exterior penetration into real cabin MUST fail')
  assert.ok(negExterior.maxIntrusionMm > 20, `unclamped exterior probe penetrates real cabin (${negExterior.maxIntrusionMm.toFixed(1)} mm)`)
  assert.ok(negExterior.maxGridExteriorIntrusionMm > 20, 'whole-grid sweep catches unclamped exterior texel intrusion')

  ok('occupant survival envelope excludes door trim, handles cab-forward & cropped grids, and proves 0.0 mm cabin intrusion (interior + whole-grid exterior + negative proofs)')
}

// ── 6. Optional on-disk `car.glb` real cabin node extraction proof (full parent-child TRS composition) ─
const ON_DISK_NEAR_CAR_GLB = join(homedir(), '.cache', 'vw-astra-blender-valor-runtime', 'v2-rebinned', 'near', 'car.glb')
if (existsSync(ON_DISK_NEAR_CAR_GLB)) {
  const buf = readFileSync(ON_DISK_NEAR_CAR_GLB)
  const jsonLen = buf.readUInt32LE(12)
  const doc = JSON.parse(buf.subarray(20, 20 + jsonLen).toString('utf8'))

  const trsMat4 = (t, r, s) => {
    const tx = t?.[0] ?? 0, ty = t?.[1] ?? 0, tz = t?.[2] ?? 0
    const sx = s?.[0] ?? 1, sy = s?.[1] ?? 1, sz = s?.[2] ?? 1
    const qx = r?.[0] ?? 0, qy = r?.[1] ?? 0, qz = r?.[2] ?? 0, qw = r?.[3] ?? 1
    const qLen = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw) || 1
    const x = qx / qLen, y = qy / qLen, z = qz / qLen, w = qw / qLen
    const xx = x * x, yy = y * y, zz = z * z, xy = x * y, xz = x * z, yz = y * z, wx = w * x, wy = w * y, wz = w * z
    return [
      (1 - 2 * (yy + zz)) * sx, (2 * (xy + wz)) * sx, (2 * (xz - wy)) * sx, 0,
      (2 * (xy - wz)) * sy, (1 - 2 * (xx + zz)) * sy, (2 * (yz + wx)) * sy, 0,
      (2 * (xz + wy)) * sz, (2 * (yz - wx)) * sz, (1 - 2 * (xx + yy)) * sz, 0,
      tx, ty, tz, 1,
    ]
  }
  const mulMat4 = (a, b) => {
    const out = new Array(16)
    for (let col = 0; col < 4; col++) {
      const b0 = b[col * 4], b1 = b[col * 4 + 1], b2 = b[col * 4 + 2], b3 = b[col * 4 + 3]
      out[col * 4] = a[0] * b0 + a[4] * b1 + a[8] * b2 + a[12] * b3
      out[col * 4 + 1] = a[1] * b0 + a[5] * b1 + a[9] * b2 + a[13] * b3
      out[col * 4 + 2] = a[2] * b0 + a[6] * b1 + a[10] * b2 + a[14] * b3
      out[col * 4 + 3] = a[3] * b0 + a[7] * b1 + a[11] * b2 + a[15] * b3
    }
    return out
  }
  const transformAabb = (mat, min, max) => {
    const outMin = [Infinity, Infinity, Infinity]
    const outMax = [-Infinity, -Infinity, -Infinity]
    for (let c = 0; c < 8; c++) {
      const x = c & 1 ? max[0] : min[0]
      const y = c & 2 ? max[1] : min[1]
      const z = c & 4 ? max[2] : min[2]
      const wx = mat[0] * x + mat[4] * y + mat[8] * z + mat[12]
      const wy = mat[1] * x + mat[5] * y + mat[9] * z + mat[13]
      const wz = mat[2] * x + mat[6] * y + mat[10] * z + mat[14]
      if (wx < outMin[0]) outMin[0] = wx; if (wx > outMax[0]) outMax[0] = wx
      if (wy < outMin[1]) outMin[1] = wy; if (wy > outMax[1]) outMax[1] = wy
      if (wz < outMin[2]) outMin[2] = wz; if (wz > outMax[2]) outMax[2] = wz
    }
    return [outMin, outMax]
  }

  const extractedCabinNodes = []
  const sceneIdx = doc.scene ?? 0
  const rootIds = doc.scenes?.[sceneIdx]?.nodes ?? []
  const ID_MAT = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  const walkCar = (idx, parentMat) => {
    const n = doc.nodes[idx]
    if (!n) return
    const localMat = Array.isArray(n.matrix) && n.matrix.length === 16 ? n.matrix : trsMat4(n.translation, n.rotation, n.scale)
    const worldMat = mulMat4(parentMat, localMat)
    if (n.name && n.mesh !== undefined && /^Cabin\./.test(n.name)) {
      const mesh = doc.meshes[n.mesh]
      let min = [Infinity, Infinity, Infinity]
      let max = [-Infinity, -Infinity, -Infinity]
      for (const p of mesh.primitives ?? []) {
        const acc = doc.accessors[p.attributes?.POSITION]
        if (acc?.min && acc?.max) {
          const [wMin, wMax] = transformAabb(worldMat, acc.min, acc.max)
          for (let a = 0; a < 3; a++) {
            if (wMin[a] < min[a]) min[a] = wMin[a]
            if (wMax[a] > max[a]) max[a] = wMax[a]
          }
        }
      }
      if (Number.isFinite(min[0])) {
        extractedCabinNodes.push({
          name: n.name,
          minMeters: min,
          maxMeters: max,
          partId: typeof n.extras?.partId === 'number' ? n.extras.partId : undefined,
        })
      }
    }
    for (const childId of n.children ?? []) walkCar(childId, worldMat)
  }
  for (const rId of rootIds) walkCar(rId, ID_MAT)

  const realEnv = computeOccupantSurvivalEnvelope({
    manifest: VALOR_DUELIST_MANIFEST,
    coarseSize: [47, 14, 20],
    cabinNodes: extractedCabinNodes,
  })
  assert.ok(realEnv.boxMeters.min[1] >= 0.18, `composed cabin floor stays above chassis (${realEnv.boxMeters.min[1].toFixed(3)} m)`)
  assert.deepEqual(realEnv.clippedCoreNodes, [], 'all composed real car.glb core nodes fit unclipped')
  assert.ok(realEnv.excludedDoorTrimNodes.includes('Cabin.Door.L'), 'real car.glb excludes Cabin.Door.L')
  assert.ok(realEnv.excludedDoorTrimNodes.includes('Cabin.Door.R'), 'real car.glb excludes Cabin.Door.R')
  assert.ok(realEnv.includedCoreNodes.includes('Cabin.Seat.L'), 'real car.glb includes Cabin.Seat.L')
  assert.ok(realEnv.includedCoreNodes.includes('Cabin.Steering'), 'real car.glb includes Cabin.Steering')
  for (const sc of buildSevereCabinCrashScenarios([47, 14, 20], FINE_LOOK_PER)) {
    const rep = verifyCabinCoherence(
      core,
      realEnv.cabinBox,
      sc.impacts,
      [...realEnv.referencePoints.map((rp) => ({ name: rp.name, fine: rp.fine, role: 'interior' })), ...sc.exteriorProbes],
      { coarseSize: [47, 14, 20], per: FINE_LOOK_PER, scaleFit: VALOR_DUELIST_MANIFEST },
    )
    assert.equal(rep.ok, true, `real car.glb ${sc.kind} passes 0.0 mm cabin intrusion`)
    assert.equal(rep.maxInteriorDisplacementMm, 0)
    assert.equal(rep.maxIntrusionMm, 0)
    assert.equal(rep.maxGridExteriorIntrusionMm, 0)
  }
  ok(`on-disk car.glb real cabin core verified (${realEnv.includedCoreNodes.length} core nodes, ${realEnv.excludedDoorTrimNodes.length} door-trim nodes excluded, floor=${realEnv.boxMeters.min[1].toFixed(3)} m, 0.0 mm intrusion)`)
} else {
  ok('on-disk car.glb absent (skipped optional cache check)')
}

console.log('vehicle-damage-understructure: all checks passed')
