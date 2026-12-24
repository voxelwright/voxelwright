// Verification suite for Wave 2 · W2.3 (#2184):
//   1. Vehicle-agnostic hygiene & single-owner constants (`engine/page/vehicle-damage-panels.ts`).
//   2. Intact fast-path: `panel_health === 1` (and `>= 0.75`) produces exact rest matrices with zero overhead.
//   3. Progressive hinge buckling, airflow hood lift, asymmetric bumper corner sag/twist, tailgate bump bounce,
//      bent-hinge door jam/rattle strictly outside the cabin survival envelope, rate-independent spring steps,
//      and NaN/Inf/degenerate-input immunity across multiple vehicle manifests.
//   4. Detached-panel physical rigid-body binding (`DetachedPanelTracker` + `writeDetachedPanelMatrix` +
//      `fillDetachedPanelPose`): suppresses duplicate coarse voxel debris (`piece.meshDrawn = true`), matches
//      parent car vertices at detachment instant, tracks live tumbling `(pos, rot)` transforms, preserves
//      zero-discard `partRanges` hiding on parent car, and retires/cleans up on despawn & repair.
//   5. Asymmetric headlight & taillight damage (`lampDamage: [headL, headR, tailL, tailR]`): deterministic
//      electrical flicker (`0.35..0.75`, zero `Math.random()`) and kill (`>= 0.75 -> 1.0`) isolated strictly
//      to the struck side while the undamaged side stays solidly lit (`0.0`), written into
//      `SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET` and reset cleanly on repair.
//   6. End-to-end real `core.wasm` wall-crash detachment & `living_repair` verification when `core.wasm` is built.
//
//   node engine/test/vehicle-damage-panels.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { VehicleDeformation } from '../page/crash-field.ts'
import { HERO_ALL_PARTS } from '../page/hero-limits.mjs'
import { transformPoint } from '../page/husk-car.ts'
import { car } from '../page/living.ts'
import {
  SCULPTED_BONE,
  SCULPTED_BONE_COUNT,
  SCULPTED_PART_ID,
} from '../page/sculpted-car-decode.ts'
import {
  sculptedCarFit,
  VALOR_DUELIST_MANIFEST,
} from '../page/sculpted-car-manifest.ts'
import {
  fillDetachedPanelPose,
  fillSculptedRig,
  SCULPTED_POSE_LAYOUT,
  SCULPTED_POSE_WORDS,
  sculptedVisiblePartRanges,
} from '../page/sculpted-car-rig.ts'
import { read as readTold } from '../page/told.ts'
import { unpackPhysicalDamage } from '../page/vehicle-damage.ts'
import {
  computeSculptedHiddenMask,
  glbMetersToCrashFineCell,
  parseDetachedPanelSkinClip,
  SCULPTED_PANEL_INDEX,
  SCULPTED_PANELS,
} from '../page/vehicle-damage-map.ts'
import {
  composePivotTransformMatrix,
  computeDetachedPanelMatrix,
  computeLampDamage,
  computeLampDamageInto,
  computeLampFlickerDamage,
  createDetachedPanelTracker,
  createPanelArticulationScratch,
  createPanelSpringState,
  evaluateVehiclePanelsInto,
  hasActivePanelDamage,
  LAMP_FLICKER_MIN,
  LAMP_KILL_THRESHOLD,
  PANEL_ARTICULATION_BOUNDS,
  PANEL_BUCKLE_MIN_HEALTH,
  PANEL_BUCKLE_START_HEALTH,
  panelBuckleProgress,
  PanelSpringTracker,
  SCULPTED_PANEL_BONE_SLOTS,
  stepDampedPanelSpring,
  writeDetachedPanelMatrix,
} from '../page/vehicle-damage-panels.ts'

const here = dirname(fileURLToPath(import.meta.url))
const ok = (msg) => console.log(`  ok   ${msg}`)

// Second distinct vehicle manifest (compact hatchback / sedan proportions) to prove vehicle-agnostic math.
const COMPACT_MANIFEST = Object.freeze({
  ...VALOR_DUELIST_MANIFEST,
  id: 'test_compact_coupe',
  displayName: 'Test Compact Coupe',
  lengthMm: 4320,
  authoredLengthMeters: 4.32,
  wheelbaseMeters: 2.64,
  door: {
    lengthMeters: 1.24,
    topMeters: 0.94,
    outerMeters: [1.1, 0.02, 0.05],
    innerMeters: [0.64, 0.20, 0.12],
    defaultOpenDegrees: 60,
  },
  cabin: {
    seatOffsetMeters: [-0.05, 0.40, -0.36],
    floorYMeters: 0.40,
    ceilHeightCells: 9.0,
    halfWidthCells: 3.1,
  },
  lamps: {
    headMeters: [2.04, 0.66, 0.62],
    tailMeters: [-2.08, 0.78, 0.56],
    exhaustTipsMeters: [[-2.05, 0.20, -0.45]],
  },
})

function makeTestRig(manifest = VALOR_DUELIST_MANIFEST) {
  const halfLen = manifest.authoredLengthMeters * 0.5
  const doorZ = Math.max(Math.abs(manifest.lamps.headMeters[2]) + 0.22, 0.86)
  const rig = Array.from({ length: SCULPTED_BONE_COUNT }, (_, i) => ({
    index: i,
    name: `Bone_${i}`,
    pivot: [0, 0, 0],
    axis: [0, 1, 0],
    openRadians: 0,
    present: i === 0,
  }))
  rig[SCULPTED_BONE.DOOR_FL] = {
    index: SCULPTED_BONE.DOOR_FL,
    name: 'Door_FL',
    pivot: [halfLen * 0.34, 0.62, -doorZ],
    axis: [0, 1, 0],
    openRadians: (62 * Math.PI) / 180,
    present: true,
  }
  rig[SCULPTED_BONE.DOOR_FR] = {
    index: SCULPTED_BONE.DOOR_FR,
    name: 'Door_FR',
    pivot: [halfLen * 0.34, 0.62, doorZ],
    axis: [0, 1, 0],
    openRadians: (62 * Math.PI) / 180,
    present: true,
  }
  rig[SCULPTED_BONE.PANEL_FRONT_BUMPER] = {
    index: SCULPTED_BONE.PANEL_FRONT_BUMPER,
    name: 'Panel_FRONT_BUMPER',
    pivot: [halfLen * 0.80, 0.38, 0],
    axis: [0, 1, 0],
    openRadians: 0,
    present: true,
  }
  rig[SCULPTED_BONE.PANEL_REAR_BUMPER] = {
    index: SCULPTED_BONE.PANEL_REAR_BUMPER,
    name: 'Panel_REAR_BUMPER',
    pivot: [-halfLen * 0.80, 0.40, 0],
    axis: [0, 1, 0],
    openRadians: 0,
    present: true,
  }
  rig[SCULPTED_BONE.PANEL_HOOD] = {
    index: SCULPTED_BONE.PANEL_HOOD,
    name: 'Panel_HOOD',
    pivot: [halfLen * 0.44, 0.86, 0],
    axis: [0, 0, 1],
    openRadians: 0,
    present: true,
  }
  rig[SCULPTED_BONE.PANEL_TAILGATE] = {
    index: SCULPTED_BONE.PANEL_TAILGATE,
    name: 'Panel_TAILGATE',
    pivot: [-halfLen * 0.52, 0.90, 0],
    axis: [0, 0, 1],
    openRadians: 0,
    present: true,
  }
  rig[SCULPTED_BONE.PANEL_GRILLE_FRONT] = {
    index: SCULPTED_BONE.PANEL_GRILLE_FRONT,
    name: 'Panel_GRILLE_FRONT',
    pivot: [halfLen * 0.84, 0.44, 0],
    axis: [0, 1, 0],
    openRadians: 0,
    present: true,
  }
  rig[SCULPTED_BONE.PANEL_AUX] = {
    index: SCULPTED_BONE.PANEL_AUX,
    name: 'Panel_AUX',
    pivot: [-halfLen * 0.52, 0.90, 0],
    axis: [0, 0, 1],
    openRadians: 0,
    present: true,
  }
  return rig
}

function makeTestCar(overrides = {}) {
  return {
    key: 42,
    pos: [120, 14, 240],
    rot: [0, 0, 0, 1],
    off: [24, 7, 10.5],
    size: [48, 14, 21],
    hide: [],
    lamps: [0, 0, 1, 1],
    ...overrides,
  }
}

function boneMat(pose, boneIdx) {
  return pose.subarray(boneIdx * 16, (boneIdx + 1) * 16)
}

// ── 1. Vehicle-agnostic hygiene, determinism & single-owner constants ────────
{
  const src = readFileSync(join(here, '../page/vehicle-damage-panels.ts'), 'utf8')
  const banned = [
    'Valor Duelist', 'valor_duelist', 'globalThis.valor', 'VD.I', 'VLR', '37.46512555',
    'vs_valor', 'fs_valor', 'marconi', 'Marconi', 'Math.random', 'Date.now', 'performance.now',
  ]
  for (const token of banned) {
    assert.equal(src.includes(token), false, `vehicle-damage-panels.ts must not contain "${token}"`)
  }
  assert.equal(PANEL_BUCKLE_START_HEALTH, 0.75)
  assert.equal(PANEL_BUCKLE_MIN_HEALTH, 0.05)
  assert.equal(LAMP_FLICKER_MIN, 0.35)
  assert.equal(LAMP_KILL_THRESHOLD, 0.75)
  assert.equal(SCULPTED_PANEL_BONE_SLOTS.length, 8)
  assert.equal(panelBuckleProgress(1.0), 0)
  assert.equal(panelBuckleProgress(0.75), 0)
  assert.ok(panelBuckleProgress(0.50) > 0 && panelBuckleProgress(0.50) < 1)
  assert.equal(panelBuckleProgress(0.05), 1)
  assert.equal(panelBuckleProgress(0.0), 1)
  assert.equal(panelBuckleProgress(NaN), 0)
  ok('vehicle-agnostic hygiene, deterministic clock-only math & single-owner thresholds')
}

// ── 2. Intact fast-path produces exact rest matrices (zero intact overhead) ──
{
  for (const manifest of [VALOR_DUELIST_MANIFEST, COMPACT_MANIFEST]) {
    const rig = makeTestRig(manifest)
    const testCar = makeTestCar()
    const basePose = new Float32Array(SCULPTED_POSE_WORDS)
    const intactPose = new Float32Array(SCULPTED_POSE_WORDS)
    const thresholdPose = new Float32Array(SCULPTED_POSE_WORDS)

    fillSculptedRig(basePose, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0)
    fillSculptedRig(intactPose, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', {
      panelHealth: [1, 1, 1, 1, 1, 1],
      detachedPanels: 0,
      kinematics: { speedKmh: 160, roadPulse: 0.9, linearAccel: [30, 50, -40], simTimeSec: 4.2, dtSec: 1 / 60 },
    })
    fillSculptedRig(thresholdPose, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', {
      panelHealth: [0.75, 0.80, 0.75, 0.95, 0.75, 1.0],
      detachedPanels: 0,
    })

    assert.equal(hasActivePanelDamage([1, 1, 1, 1, 1, 1], 0), false)
    assert.equal(hasActivePanelDamage([0.75, 0.75, 0.75, 0.75, 0.75, 0.75], 0), false)
    assert.equal(hasActivePanelDamage([0.74, 1, 1, 1, 1, 1], 0), true)
    assert.equal(hasActivePanelDamage([1, 1, 1, 1, 1, 1], 1 << 2), true)

    for (let i = 0; i < SCULPTED_POSE_WORDS; i++) {
      assert.equal(intactPose[i], basePose[i], `${manifest.id}: panel_health=1 matches intact pose bit-for-bit at word ${i}`)
    }
    for (let i = 0; i < SCULPTED_POSE_LAYOUT.BONE_FLOATS; i++) {
      assert.equal(thresholdPose[i], basePose[i], `${manifest.id}: panel_health>=0.75 matches intact bones bit-for-bit at word ${i}`)
    }
    for (let k = 0; k < 4; k++) {
      assert.ok(
        thresholdPose[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + k] < LAMP_FLICKER_MIN,
        `${manifest.id}: panel_health>=0.75 stays solidly lit below flicker threshold on corner ${k}`,
      )
    }
    for (let b = SCULPTED_BONE.PANEL_FRONT_BUMPER; b < SCULPTED_BONE_COUNT; b++) {
      const bm = boneMat(intactPose, b)
      const root = boneMat(intactPose, 0)
      for (let k = 0; k < 16; k++) assert.equal(bm[k], root[k], `${manifest.id}: intact panel bone ${b} equals body root`)
    }
  }
  ok('intact fast-path (panel_health === 1 and >= 0.75) returns exact rest matrices across manifests')
}

// ── 3. Progressive hood fold, bumper corner sag, tailgate bounce & cabin-safe door jam/rattle ──
{
  for (const manifest of [VALOR_DUELIST_MANIFEST, COMPACT_MANIFEST]) {
    const rig = makeTestRig(manifest)
    const testCar = makeTestCar()
    const halfLen = manifest.authoredLengthMeters * 0.5
    const restPose = new Float32Array(SCULPTED_POSE_WORDS)
    fillSculptedRig(restPose, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0)
    const restRoot = boneMat(restPose, 0)

    // 3a. Hood progressive upward lift + rear cowl hinge pinned + higher lift at speed from airflow.
    const hoodHinge = rig[SCULPTED_BONE.PANEL_HOOD].pivot
    const hoodFrontTip = [halfLen * 0.90, hoodHinge[1] - 0.08, 0]
    const restTip = transformPoint(restRoot, hoodFrontTip)
    const restHingeW = transformPoint(restRoot, hoodHinge)
    let prevTipY = restTip[1]
    for (const h of [0.70, 0.55, 0.35, 0.15, 0.05]) {
      const p = new Float32Array(SCULPTED_POSE_WORDS)
      fillSculptedRig(p, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', {
        panelHealth: [1, 1, h, 1, 1, 1],
        kinematics: { speedKmh: 0, simTimeSec: 0 },
      })
      const m = boneMat(p, SCULPTED_BONE.PANEL_HOOD)
      assert.equal(m.every(Number.isFinite), true)
      const tipW = transformPoint(m, hoodFrontTip)
      const hingeW = transformPoint(m, hoodHinge)
      assert.ok(tipW[1] > prevTipY, `${manifest.id}: hood front tip rises monotonically at health=${h}`)
      assert.ok(
        Math.hypot(hingeW[0] - restHingeW[0], hingeW[1] - restHingeW[1], hingeW[2] - restHingeW[2]) < 1e-4,
        `${manifest.id}: hood rear cowl hinge remains pinned`,
      )
      prevTipY = tipW[1]
    }
    const hoodSlowPose = new Float32Array(SCULPTED_POSE_WORDS)
    const hoodFastPose = new Float32Array(SCULPTED_POSE_WORDS)
    fillSculptedRig(hoodSlowPose, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', {
      panelHealth: [1, 1, 0.25, 1, 1, 1],
      kinematics: { speedKmh: 0, simTimeSec: 0 },
    })
    fillSculptedRig(hoodFastPose, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', {
      panelHealth: [1, 1, 0.25, 1, 1, 1],
      kinematics: { speedKmh: 140, simTimeSec: 0 },
    })
    const tipSlow = transformPoint(boneMat(hoodSlowPose, SCULPTED_BONE.PANEL_HOOD), hoodFrontTip)
    const tipFast = transformPoint(boneMat(hoodFastPose, SCULPTED_BONE.PANEL_HOOD), hoodFrontTip)
    assert.ok(tipFast[1] > tipSlow[1] + 0.5, `${manifest.id}: hood lifts strictly higher at 140 km/h airflow (${tipFast[1].toFixed(2)} > ${tipSlow[1].toFixed(2)})`)

    // 3b. Front & rear bumper asymmetric corner sag/twist droop (damaged mount drops strictly lower).
    const frontL = [halfLen * 0.96, 0.34, -0.75]
    const frontR = [halfLen * 0.96, 0.34, 0.75]
    const fbLeftPose = new Float32Array(SCULPTED_POSE_WORDS)
    const fbRightPose = new Float32Array(SCULPTED_POSE_WORDS)
    fillSculptedRig(fbLeftPose, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', {
      panelHealth: [0.20, 1, 1, 1, 1, 1],
      deform: { cornerDamage: new Float32Array([0.75, 0, 0, 0]) },
    })
    fillSculptedRig(fbRightPose, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', {
      panelHealth: [0.20, 1, 1, 1, 1, 1],
      deform: { cornerDamage: new Float32Array([0, 0.75, 0, 0]) },
    })
    const flW = transformPoint(boneMat(fbLeftPose, SCULPTED_BONE.PANEL_FRONT_BUMPER), frontL)
    const frW = transformPoint(boneMat(fbLeftPose, SCULPTED_BONE.PANEL_FRONT_BUMPER), frontR)
    assert.ok(flW[1] < frW[1] - 0.5, `${manifest.id}: left-damaged front bumper droops strictly lower on left (${flW[1].toFixed(2)} < ${frW[1].toFixed(2)})`)
    const flW2 = transformPoint(boneMat(fbRightPose, SCULPTED_BONE.PANEL_FRONT_BUMPER), frontL)
    const frW2 = transformPoint(boneMat(fbRightPose, SCULPTED_BONE.PANEL_FRONT_BUMPER), frontR)
    assert.ok(frW2[1] < flW2[1] - 0.5, `${manifest.id}: right-damaged front bumper droops strictly lower on right (${frW2[1].toFixed(2)} < ${flW2[1].toFixed(2)})`)
    // Grille follows front bumper cohesively at grilleFollowScale (< full bumper droop, != rest).
    const grilleW = transformPoint(boneMat(fbLeftPose, SCULPTED_BONE.PANEL_GRILLE_FRONT), frontL)
    const restFrontL = transformPoint(restRoot, frontL)
    assert.ok(grilleW[1] < restFrontL[1] && grilleW[1] > flW[1], `${manifest.id}: Grille_FRONT follows frontBumper sag proportionally`)

    const rearL = [-halfLen * 0.96, 0.36, -0.75]
    const rearR = [-halfLen * 0.96, 0.36, 0.75]
    const rbRightPose = new Float32Array(SCULPTED_POSE_WORDS)
    fillSculptedRig(rbRightPose, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', {
      panelHealth: [1, 0.18, 1, 1, 1, 1],
      deform: { cornerDamage: new Float32Array([0, 0, 0, 0.8]) },
    })
    const rlW = transformPoint(boneMat(rbRightPose, SCULPTED_BONE.PANEL_REAR_BUMPER), rearL)
    const rrW = transformPoint(boneMat(rbRightPose, SCULPTED_BONE.PANEL_REAR_BUMPER), rearR)
    assert.ok(rrW[1] < rlW[1] - 0.5, `${manifest.id}: right-damaged rear bumper droops strictly lower on right`)

    // 3c. Tailgate pops ajar upward & bounces over bumps (PANEL_AUX follows tailgate).
    const tailTip = [-halfLen * 0.92, 0.86, 0]
    const restTailTip = transformPoint(restRoot, tailTip)
    const tgCalm = new Float32Array(SCULPTED_POSE_WORDS)
    const tgBump = new Float32Array(SCULPTED_POSE_WORDS)
    fillSculptedRig(tgCalm, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', {
      panelHealth: [1, 1, 1, 0.30, 1, 1],
      kinematics: { roadPulse: 0, simTimeSec: 0 },
    })
    fillSculptedRig(tgBump, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', {
      panelHealth: [1, 1, 1, 0.30, 1, 1],
      kinematics: { roadPulse: 1.0, linearAccel: [40, -60, 0], simTimeSec: 0 },
    })
    const tgCalmW = transformPoint(boneMat(tgCalm, SCULPTED_BONE.PANEL_TAILGATE), tailTip)
    const tgBumpW = transformPoint(boneMat(tgBump, SCULPTED_BONE.PANEL_TAILGATE), tailTip)
    assert.ok(tgCalmW[1] > restTailTip[1] + 0.3, `${manifest.id}: damaged tailgate pops ajar upward`)
    assert.ok(tgBumpW[1] > tgCalmW[1], `${manifest.id}: tailgate bounces higher over road bump`)
    const tgMat = boneMat(tgBump, SCULPTED_BONE.PANEL_TAILGATE)
    const auxMat = boneMat(tgBump, SCULPTED_BONE.PANEL_AUX)
    for (let k = 0; k < 16; k++) assert.equal(auxMat[k], tgMat[k], `${manifest.id}: PANEL_AUX follows tailgate`)

    // 3d. Doors: bent hinge jam, outward ajar rattle, and strict cabin survival envelope clearance!
    const doorFlHinge = rig[SCULPTED_BONE.DOOR_FL].pivot
    const doorFrHinge = rig[SCULPTED_BONE.DOOR_FR].pivot
    const doorSamplesL = [
      [doorFlHinge[0], doorFlHinge[1] - 0.35, doorFlHinge[2]],
      [doorFlHinge[0], doorFlHinge[1] + 0.35, doorFlHinge[2]],
      [doorFlHinge[0] - manifest.door.lengthMeters * 0.5, doorFlHinge[1], doorFlHinge[2]],
      [doorFlHinge[0] - manifest.door.lengthMeters, doorFlHinge[1] - 0.30, doorFlHinge[2]],
      [doorFlHinge[0] - manifest.door.lengthMeters, doorFlHinge[1] + 0.32, doorFlHinge[2]],
    ]
    const doorSamplesR = doorSamplesL.map(([x, y, z]) => [x, y, -z])
    const restRearL = transformPoint(restRoot, doorSamplesL[3])
    const restRearR = transformPoint(restRoot, doorSamplesR[3])

    for (const h of [0.70, 0.40, 0.05]) {
      for (const accelZ of [-80, 0, 80]) {
        const dp = new Float32Array(SCULPTED_POSE_WORDS)
        fillSculptedRig(dp, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, null, undefined, 'hero', {
          panelHealth: [1, 1, 1, 1, h, h],
          kinematics: { speedKmh: 90, roadPulse: 0.8, linearAccel: [0, 30, accelZ], angularAccel: [0, 8, 0], simTimeSec: 1.3 },
        })
        const mL = boneMat(dp, SCULPTED_BONE.DOOR_FL)
        const mR = boneMat(dp, SCULPTED_BONE.DOOR_FR)
        for (const pt of doorSamplesL) {
          const restW = transformPoint(restRoot, pt)
          const curW = transformPoint(mL, pt)
          assert.ok(curW[2] <= restW[2] + 1e-3, `${manifest.id}: DOOR_FL point never clips inward into cabin (h=${h}, az=${accelZ})`)
        }
        for (const pt of doorSamplesR) {
          const restW = transformPoint(restRoot, pt)
          const curW = transformPoint(mR, pt)
          assert.ok(curW[2] >= restW[2] - 1e-3, `${manifest.id}: DOOR_FR point never clips inward into cabin (h=${h}, az=${accelZ})`)
        }
        // Closed damaged door sits measurably ajar outward at its rear latch edge.
        assert.ok(transformPoint(mL, doorSamplesL[3])[2] < restRearL[2] - 0.05, `${manifest.id}: damaged DOOR_FL sits ajar outward`)
        assert.ok(transformPoint(mR, doorSamplesR[3])[2] > restRearR[2] + 0.05, `${manifest.id}: damaged DOOR_FR sits ajar outward`)
      }
    }

    // Bent hinge jams max open swing angle below intact full swing.
    const openIntact = new Float32Array(SCULPTED_POSE_WORDS)
    const openJammed = new Float32Array(SCULPTED_POSE_WORDS)
    fillSculptedRig(openIntact, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, { left: 1.05 })
    fillSculptedRig(openJammed, 0, testCar, [0, 0, 0], rig, manifest, undefined, 0, { left: 1.05 }, undefined, 'hero', {
      panelHealth: [1, 1, 1, 1, 0.10, 1],
    })
    const intactLatchZ = transformPoint(boneMat(openIntact, SCULPTED_BONE.DOOR_FL), doorSamplesL[3])[2]
    const jammedLatchZ = transformPoint(boneMat(openJammed, SCULPTED_BONE.DOOR_FL), doorSamplesL[3])[2]
    assert.ok(jammedLatchZ > intactLatchZ + 0.5, `${manifest.id}: bent hinge jams open DOOR_FL short of full swing`)

    // 3e. Minor 2 regression: a 2 mm off-center bumper bone pivot must NOT replace mountZ or lift the anchored surviving corner.
    const offCenterRig = makeTestRig(manifest)
    offCenterRig[SCULPTED_BONE.PANEL_FRONT_BUMPER] = {
      ...offCenterRig[SCULPTED_BONE.PANEL_FRONT_BUMPER],
      pivot: [halfLen * 0.80, 0.42, 0.002],
    }
    const offCenterPose = new Float32Array(SCULPTED_POSE_WORDS)
    fillSculptedRig(offCenterPose, 0, testCar, [0, 0, 0], offCenterRig, manifest, undefined, 0, null, undefined, 'hero', {
      panelHealth: [0.12, 1, 1, 1, 1, 1],
      deform: { cornerDamage: [0.85, 0, 0, 0] },
    })
    const survivingRightRestY = transformPoint(restRoot, [halfLen * 0.90, 0.35, 0.72])[1]
    const survivingRightDroopY = transformPoint(boneMat(offCenterPose, SCULPTED_BONE.PANEL_FRONT_BUMPER), [halfLen * 0.90, 0.35, 0.72])[1]
    const failedLeftRestY = transformPoint(restRoot, [halfLen * 0.90, 0.35, -0.72])[1]
    const failedLeftDroopY = transformPoint(boneMat(offCenterPose, SCULPTED_BONE.PANEL_FRONT_BUMPER), [halfLen * 0.90, 0.35, -0.72])[1]
    assert.ok(survivingRightDroopY <= survivingRightRestY + 1e-3, `${manifest.id}: surviving bumper corner does not rise above rest even with 2mm off-center bone pivot`)
    assert.ok(failedLeftDroopY < survivingRightDroopY - 1.0, `${manifest.id}: failed bumper corner still hangs far lower than surviving corner`)

    // 3f. Minor 5 regression: decoder origin-fallback rig (`pivot: [0, 0, 0]`) still articulates all panels cleanly.
    const originPivotRig = rig.map((b) => ({ ...b, pivot: [0, 0, 0] }))
    const originArt = createPanelArticulationScratch()
    evaluateVehiclePanelsInto(originArt, {
      panelHealth: [0.25, 0.25, 0.25, 0.25, 0.25, 0.25],
      manifest,
      rig: originPivotRig,
      carSize: testCar.size,
      carKey: 7,
      kinematics: { speedKmh: 90, roadPulse: 0.4, simTimeSec: 1.5 },
    })
    assert.ok(originArt[SCULPTED_PANEL_INDEX.HOOD].pivot[0] > 0.5 && originArt[SCULPTED_PANEL_INDEX.HOOD].rotRad[2] > 0.15)
    assert.ok(originArt[SCULPTED_PANEL_INDEX.TAILGATE].pivot[0] < -0.5 && originArt[SCULPTED_PANEL_INDEX.TAILGATE].rotRad[2] < -0.1)
    assert.ok(originArt[SCULPTED_PANEL_INDEX.DOOR_L].pivot[2] < -0.5 && originArt[SCULPTED_PANEL_INDEX.DOOR_R].pivot[2] > 0.5)
  }
  ok('progressive hood lift, airflow scaling, bumper corner sag, tailgate bounce & cabin-safe door jam verified on 2 manifests')
}

// ── 4. Rate-independent damped spring physics & pathological NaN/Inf immunity ─
{
  const s30 = createPanelSpringState()
  const s120 = createPanelSpringState()
  // Apply an identical bump impulse over 0.5 s at 30 fps vs 120 fps -> bit-identical trajectory!
  let a30 = 0
  let a120 = 0
  for (let i = 0; i < 15; i++) {
    const ext = i < 3 ? 28 : 0
    a30 = stepDampedPanelSpring(s30, SCULPTED_PANEL_INDEX.HOOD, 0.25, ext, 14, 0.28, 0, PANEL_ARTICULATION_BOUNDS.hoodMaxLiftRad, 1 / 30)
  }
  for (let i = 0; i < 60; i++) {
    const ext = i < 12 ? 28 : 0
    a120 = stepDampedPanelSpring(s120, SCULPTED_PANEL_INDEX.HOOD, 0.25, ext, 14, 0.28, 0, PANEL_ARTICULATION_BOUNDS.hoodMaxLiftRad, 1 / 120)
  }
  assert.ok(Math.abs(a30 - a120) < 1e-5, `rate-independent spring bounce: 30fps=${a30} vs 120fps=${a120}`)

  // Bump peak rises above equilibrium then damps smoothly back within 2 s.
  const bounceSt = createPanelSpringState()
  const eq = 0.22
  stepDampedPanelSpring(bounceSt, SCULPTED_PANEL_INDEX.HOOD, eq, 0, 14, 0.28, 0, 0.78, 1 / 60)
  let peak = eq
  for (let i = 0; i < 12; i++) {
    const v = stepDampedPanelSpring(bounceSt, SCULPTED_PANEL_INDEX.HOOD, eq, i < 4 ? 42 : 0, 14, 0.28, 0, 0.78, 1 / 60)
    if (v > peak) peak = v
  }
  assert.ok(peak > eq + 0.08 && peak <= 0.78, `hood spring bounces above equilibrium (${peak.toFixed(3)} > ${eq})`)
  let settled = peak
  for (let i = 0; i < 120; i++) {
    settled = stepDampedPanelSpring(bounceSt, SCULPTED_PANEL_INDEX.HOOD, eq, 0, 14, 0.28, 0, 0.78, 1 / 60)
  }
  assert.ok(Math.abs(settled - eq) < 0.01, `hood spring damps smoothly to equilibrium (${settled.toFixed(4)} ~= ${eq})`)

  // M4 regression: multiple fillSculptedRig calls in the same frameNo (LOD cross-fade + shadow) step spring ONCE & stay bit-identical.
  const rigM4 = makeTestRig(VALOR_DUELIST_MANIFEST)
  const carM4 = makeTestCar({ key: 77 })
  const stOnce = createPanelSpringState()
  const stTriple = createPanelSpringState()
  const poseOnce = new Float32Array(SCULPTED_POSE_WORDS)
  const posePass1 = new Float32Array(SCULPTED_POSE_WORDS)
  const posePass2 = new Float32Array(SCULPTED_POSE_WORDS)
  const posePass3 = new Float32Array(SCULPTED_POSE_WORDS)
  for (let frameNo = 1; frameNo <= 20; frameNo++) {
    const kin = {
      speedKmh: 95,
      roadPulse: frameNo <= 4 ? 0.9 : 0,
      dtSec: 1 / 60,
      simTimeSec: frameNo / 60,
      frameNo,
    }
    fillSculptedRig(poseOnce, 0, carM4, [0, 0, 0], rigM4, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined, 'hero', {
      panelHealth: [0.3, 0.3, 0.25, 0.35, 0.3, 0.3],
      kinematics: kin,
      springState: stOnce,
    })
    fillSculptedRig(posePass1, 0, carM4, [0, 0, 0], rigM4, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined, 'hero', {
      panelHealth: [0.3, 0.3, 0.25, 0.35, 0.3, 0.3],
      kinematics: kin,
      springState: stTriple,
    })
    fillSculptedRig(posePass2, 0, carM4, [0, 0, 0], rigM4, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined, 'traffic', {
      panelHealth: [0.3, 0.3, 0.25, 0.35, 0.3, 0.3],
      kinematics: kin,
      springState: stTriple,
    })
    fillSculptedRig(posePass3, 0, carM4, [0, 0, 0], rigM4, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined, 'coarse', {
      panelHealth: [0.3, 0.3, 0.25, 0.35, 0.3, 0.3],
      kinematics: kin,
      springState: stTriple,
    })
  }
  for (let p = 0; p < 6; p++) {
    assert.equal(stTriple.angle[p], stOnce.angle[p], `M4: 3 fills/frame matches 1 fill/frame spring angle on panel ${p}`)
  }
  for (let b = SCULPTED_BONE.PANEL_FRONT_BUMPER; b <= SCULPTED_BONE.PANEL_AUX; b++) {
    const mOnce = boneMat(poseOnce, b)
    const m1 = boneMat(posePass1, b)
    const m2 = boneMat(posePass2, b)
    const m3 = boneMat(posePass3, b)
    for (let k = 0; k < 16; k++) {
      assert.equal(m1[k], mOnce[k], `M4: pass1 bone ${b}[${k}] matches single-fill trajectory`)
      assert.equal(m2[k], mOnce[k], `M4: cross-fade tier2 bone ${b}[${k}] bit-identical to tier1`)
      assert.equal(m3[k], mOnce[k], `M4: shadow/coarse pass3 bone ${b}[${k}] bit-identical to tier1`)
    }
  }

  // Minor 1 regression: fixed-frequency buffet/rattle has zero phase scramble during acceleration at t = 60 s.
  const accelScratch = createPanelArticulationScratch()
  let prevHood = 0
  let prevSign = 0
  let reversals = 0
  for (let i = 0; i < 120; i++) {
    evaluateVehiclePanelsInto(accelScratch, {
      panelHealth: [1, 1, 0.25, 1, 1, 1],
      manifest: VALOR_DUELIST_MANIFEST,
      rig: rigM4,
      carSize: carM4.size,
      carKey: 7,
      kinematics: { speedKmh: 40 + i * 0.85, simTimeSec: 60 + i / 60 },
    })
    const cur = accelScratch[SCULPTED_PANEL_INDEX.HOOD].rotRad[2]
    if (i > 0) {
      const sign = Math.sign(cur - prevHood)
      if (sign !== 0 && prevSign !== 0 && sign !== prevSign) reversals++
      if (sign !== 0) prevSign = sign
    }
    prevHood = cur
  }
  // At 11.3 rad/s over 2.0 s (~3.6 cycles), genuine smooth oscillation has <= 8 half-cycle turning points (never ~80 phase-jump scrambles).
  assert.ok(reversals <= 10, `Minor 1: hood acceleration at t=60s stays smooth with <= 10 reversals (got ${reversals})`)

  // Spring tracker lifecycle (create, reset, prune, delete).
  const springTracker = new PanelSpringTracker()
  const stCar = springTracker.getOrCreate(99, 10)
  stCar.angle[2] = 0.4
  stCar.initializedMask = 1 << 2
  springTracker.resetCar(99)
  assert.equal(stCar.angle[2], 0)
  assert.equal(stCar.initializedMask, 0)
  assert.equal(springTracker.prune(11), 1)
  assert.equal(springTracker.size, 0)

  // Pathological NaN / Inf / out-of-range inputs produce 100% finite outputs, zero NaNs, zero throws.
  const rig = makeTestRig(VALOR_DUELIST_MANIFEST)
  const badPose = new Float32Array(SCULPTED_POSE_WORDS)
  fillSculptedRig(
    badPose,
    0,
    makeTestCar({ doorFL: NaN, doorFR: Infinity }),
    [0, 0, 0],
    rig,
    VALOR_DUELIST_MANIFEST,
    undefined,
    NaN,
    null,
    undefined,
    'hero',
    {
      panelHealth: [NaN, -5, Infinity, 0.2, -Infinity, 0.3],
      kinematics: {
        speedCellsPerSec: Infinity,
        linearAccel: [NaN, Infinity, -Infinity],
        angularAccel: [NaN, NaN, NaN],
        roadPulse: NaN,
        dtSec: Infinity,
        simTimeSec: NaN,
      },
      springState: bounceSt,
    },
  )
  assert.equal(badPose.every(Number.isFinite), true, 'all 940 pose floats stay finite under NaN/Inf inputs')

  // composePivotTransformMatrix zero-angle identity fast-path.
  const idOut = new Float32Array(16)
  const sampleRoot = boneMat(badPose, 0)
  composePivotTransformMatrix(idOut, 0, sampleRoot, [1, 2, 3], 0, 0, 0, 0, 0, 0)
  for (let k = 0; k < 16; k++) assert.equal(idOut[k], sampleRoot[k])

  // evaluateVehiclePanelsInto stays strictly within PANEL_ARTICULATION_BOUNDS across all 6 panels.
  const artScratch = createPanelArticulationScratch()
  evaluateVehiclePanelsInto(artScratch, {
    panelHealth: [0.01, 0.01, 0.01, 0.01, 0.01, 0.01],
    kinematics: { speedKmh: 380, roadPulse: 2, linearAccel: [300, -300, 300], angularAccel: [30, 30, 30], simTimeSec: 1.7 },
    rig,
    manifest: VALOR_DUELIST_MANIFEST,
    carSize: [48, 14, 21],
    carKey: 7,
  })
  assert.ok(Math.abs(artScratch[0].rotRad[0]) <= PANEL_ARTICULATION_BOUNDS.bumperMaxRollRad + 1e-6)
  assert.ok(Math.abs(artScratch[1].rotRad[0]) <= PANEL_ARTICULATION_BOUNDS.bumperMaxRollRad + 1e-6)
  assert.ok(artScratch[2].rotRad[2] >= 0 && artScratch[2].rotRad[2] <= PANEL_ARTICULATION_BOUNDS.hoodMaxLiftRad + 1e-6)
  assert.ok(-artScratch[3].rotRad[2] >= 0 && -artScratch[3].rotRad[2] <= PANEL_ARTICULATION_BOUNDS.tailgateMaxLiftRad + 1e-6)
  assert.ok(artScratch[4].doorAjarRad >= 0 && artScratch[4].doorAjarRad <= PANEL_ARTICULATION_BOUNDS.doorMaxAjarRad + 1e-6)
  assert.ok(artScratch[5].doorAjarRad >= 0 && artScratch[5].doorAjarRad <= PANEL_ARTICULATION_BOUNDS.doorMaxAjarRad + 1e-6)
  ok('rate-independent 120Hz spring bounce, strict mechanical bounds & NaN/Inf immunity verified')
}

// ── 5. Detached panel physical body binding, voxel suppression, live (pos,rot) & cleanup ──
{
  const retiredLog = []
  const tracker = createDetachedPanelTracker({
    onRetire: (binding, reason) => retiredLog.push({ carId: binding.carId, panelIndex: binding.panelIndex, bodyId: binding.bodyId, reason }),
  })
  const parentCar = makeTestCar({
    key: 101,
    pos: [100, 10, 200],
    rot: [0, 0, 0, 1],
    off: [24, 7, 10.5],
    size: [48, 14, 21],
    paint: { color: [0.1, 0.45, 0.92], weight: 1, finish: { roughness: 0.18, metallic: 0.75, clearcoat: 1.0, flake: 0.5 } },
  })
  const rig = makeTestRig(VALOR_DUELIST_MANIFEST)

  // Parent-role SKIN_CLIP (remove_from_parent = 1) must NOT create a detached debris binding.
  const parentClip = {
    childId: 101,
    parentId: 101,
    off: [0, 0, 0],
    size: [48, 14, 21],
    cutKind: 5,
    params: [SCULPTED_PANEL_INDEX.FRONT_BUMPER, 1, 0, 0, 0, 0, 0, 0],
    mask: new Uint32Array(0),
  }
  assert.equal(tracker.ingestSkinClip(parentClip), null, 'parent self-clip is ignored by detached debris tracker')

  // Child-role SKIN_CLIP (living/mod.rs:1271) binds (carId=101, panelIdx=0) -> bodyId=501.
  const childClip = {
    childId: 501,
    parentId: 101,
    off: [42, 1, 1],
    size: [6, 6, 19],
    cutKind: 5,
    params: [SCULPTED_PANEL_INDEX.FRONT_BUMPER, 0, 0, 0, 0, 0, 0, 0],
    mask: new Uint32Array(0),
  }
  const bumperPiece = {
    // At exact detachment instant: clip.off + born.com = [45, 4, 10.5]; relative to parent off [24, 7, 10.5] => [+21, -3, 0].
    pos: [121, 7, 200],
    rot: [0, 0, 0, 1],
    born: { com: [3, 3, 9.5], low: [42, 1, 1], size: [6, 6, 19] },
    meshDrawn: false,
  }
  const livePieces = new Map([[501, bumperPiece]])
  const binding = tracker.ingestSkinClip(childClip, { parentSize: parentCar.size })
  assert.ok(binding)
  assert.equal(binding.active, false, 'pending binding stays inactive until BORN piece resolves')
  assert.equal(bumperPiece.meshDrawn, false)

  // Sync binds live Piece and suppresses duplicate coarse voxel rendering (`meshDrawn = true`).
  assert.equal(tracker.sync((id) => livePieces.get(id)), 1)
  assert.equal(binding.active, true)
  assert.equal(binding.suppressesVoxel, true)
  assert.equal(bumperPiece.meshDrawn, true, 'sculpted detached panel suppresses duplicate voxel debris (meshDrawn=true)')
  assert.equal(binding.partMask, SCULPTED_PANELS[SCULPTED_PANEL_INDEX.FRONT_BUMPER].partMask)
  assert.deepEqual(binding.boneIndices, [SCULPTED_BONE.PANEL_FRONT_BUMPER, SCULPTED_BONE.PANEL_GRILLE_FRONT])

  // Zero-pop exact continuity check at detachment instant: detached matrix matches intact parent car bone[0]!
  const intactPose = new Float32Array(SCULPTED_POSE_WORDS)
  fillSculptedRig(intactPose, 0, parentCar, [10, 0, 20], rig, VALOR_DUELIST_MANIFEST, undefined, 0)
  const detachedPose = new Float32Array(SCULPTED_POSE_WORDS)
  fillSculptedRig(detachedPose, 0, parentCar, [10, 0, 20], rig, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined, 'hero', {
    panelHealth: [0, 1, 1, 1, 1, 1],
    detachedPanels: 1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER,
    detachedBindings: tracker,
  })
  const sampleBumperPt = [2.35, 0.42, 0.55]
  const onCar = transformPoint(boneMat(intactPose, 0), sampleBumperPt)
  const onDetached = transformPoint(boneMat(detachedPose, SCULPTED_BONE.PANEL_FRONT_BUMPER), sampleBumperPt)
  const onGrille = transformPoint(boneMat(detachedPose, SCULPTED_BONE.PANEL_GRILLE_FRONT), sampleBumperPt)
  assert.ok(Math.hypot(onDetached[0] - onCar[0], onDetached[1] - onCar[1], onDetached[2] - onCar[2]) < 1e-4, 'detached bumper matches intact car pose with zero pop at t=0')
  assert.ok(Math.hypot(onGrille[0] - onCar[0], onGrille[1] - onCar[1], onGrille[2] - onCar[2]) < 1e-4, 'detached Grille_FRONT matches frontBumper body')

  // Simulate physical tumbling on asphalt: move + 90-degree Y rotation on physical Piece.
  const q90 = [0, Math.SQRT1_2, 0, Math.SQRT1_2]
  bumperPiece.pos = [138, 4.5, 214]
  bumperPiece.rot = q90
  const tumbledPose = new Float32Array(SCULPTED_POSE_WORDS)
  fillSculptedRig(tumbledPose, 0, parentCar, [10, 0, 20], rig, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined, 'hero', {
    panelHealth: [0, 1, 1, 1, 1, 1],
    detachedPanels: 1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER,
    detachedBindings: tracker,
  })
  const subMeshPose = new Float32Array(SCULPTED_POSE_WORDS)
  assert.equal(fillDetachedPanelPose(subMeshPose, 0, binding, parentCar, [10, 0, 20], VALOR_DUELIST_MANIFEST), true)
  const directMat = computeDetachedPanelMatrix(binding, VALOR_DUELIST_MANIFEST, [10, 0, 20], parentCar.size)
  assert.ok(directMat)
  for (let k = 0; k < 16; k++) {
    assert.ok(Math.abs(tumbledPose[SCULPTED_BONE.PANEL_FRONT_BUMPER * 16 + k] - directMat[k]) < 1e-5)
    assert.ok(Math.abs(tumbledPose[SCULPTED_BONE.PANEL_GRILLE_FRONT * 16 + k] - directMat[k]) < 1e-5)
    assert.ok(Math.abs(subMeshPose[k] - directMat[k]) < 1e-5)
  }
  // Detached sub-mesh preserves parent custom paint and kills electrical lamps cleanly.
  assert.ok(Math.abs(subMeshPose[SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET + 2] - 0.92) < 1e-5, 'detached sub-mesh inherits parent paint override')
  assert.equal(subMeshPose[SCULPTED_POSE_LAYOUT.BULBS_OFFSET + 0], 0, 'detached sub-mesh kills headlight bulbs')
  for (let l = 0; l < 4; l++) {
    assert.equal(subMeshPose[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + l], 1, `detached sub-mesh lampDamage[${l}] === 1`)
  }
  // Confirm detached bumper point moved with physical body COM (~+17 X, -2.5 Y, +14 Z) and rotated cleanly.
  const tumbledPt = transformPoint(directMat, sampleBumperPt)
  assert.ok(Math.abs(tumbledPt[0] - (138 - 10)) < 6 && Math.abs(tumbledPt[2] - (214 - 20)) < 6, 'tumbled bumper stays centered around physical body COM')

  // Parent car hides detached front bumper via `computeSculptedHiddenMask` + `sculptedVisiblePartRanges` (zero discard),
  // while detached sub-mesh draw isolates ONLY `binding.partMask` ranges!
  const parentHidden = computeSculptedHiddenMask({ detachedPanels: 1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER })
  const synthRanges = [
    { partId: SCULPTED_PART_ID.BODY, paneId: 0, first: 0, count: 300 },
    { partId: SCULPTED_PART_ID.FRONT_BUMPER, paneId: 0, first: 300, count: 60 },
    { partId: SCULPTED_PART_ID.HOOD, paneId: 0, first: 360, count: 90 },
  ]
  const parentSpans = sculptedVisiblePartRanges(synthRanges, parentHidden.partMask, parentHidden.shatteredGlass)
  const detachedSpans = sculptedVisiblePartRanges(synthRanges, binding.partMask, 0)
  assert.equal(parentSpans.reduce((s, r) => s + r.count, 0), 390, 'parent skips detached FRONT_BUMPER (60 indices) via partRanges')
  assert.deepEqual(detachedSpans, [{ first: 300, count: 60 }], 'detached sub-mesh draws ONLY FRONT_BUMPER range')

  // Despawn cleanup: physical body disappears -> sync retires binding, releases meshDrawn, and bone slots zero out!
  livePieces.delete(501)
  assert.equal(tracker.sync((id) => livePieces.get(id)), 0)
  assert.equal(tracker.get(101, SCULPTED_PANEL_INDEX.FRONT_BUMPER), null)
  assert.equal(bumperPiece.meshDrawn, false, 'despawn releases voxel suppression cleanly')
  assert.equal(retiredLog[retiredLog.length - 1]?.reason, 'despawn')
  const afterDespawnPose = new Float32Array(SCULPTED_POSE_WORDS)
  fillSculptedRig(afterDespawnPose, 0, parentCar, [10, 0, 20], rig, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined, 'hero', {
    panelHealth: [0, 1, 1, 1, 1, 1],
    detachedPanels: 1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER,
    detachedBindings: tracker,
  })
  assert.equal(boneMat(afterDespawnPose, SCULPTED_BONE.PANEL_FRONT_BUMPER).every((v) => v === 0), true, 'retired detached bumper bone zeroes cleanly')
  assert.equal(boneMat(afterDespawnPose, SCULPTED_BONE.PANEL_GRILLE_FRONT).every((v) => v === 0), true, 'retired detached grille bone zeroes cleanly')
  assert.equal(fillDetachedPanelPose(subMeshPose, 0, binding, parentCar, [10, 0, 20], VALOR_DUELIST_MANIFEST), false)

  // Repair cleanup (M3): detach hood & doorL, bind live physical pieces, then retireCar('repair'):
  // - Parent car slots (`get`, `activeForCar`) clear immediately so repaired car can re-detach cleanly!
  // - Still-live physical pieces stay orphaned in tracker with `meshDrawn === true` (ZERO voxel pop-back!)
  //   until solver despawns them (`sync` / `retireBody`), whereas `releaseLiveBodies: true` or `clear()` releases immediately.
  const hoodPiece = { pos: [110, 11, 200], rot: [0, 0, 0, 1], born: { com: [4, 1, 7] }, meshDrawn: false }
  const doorPiece = { pos: [102, 10, 191], rot: [0, 0, 0, 1], born: { com: [5, 3, 1] }, meshDrawn: false }
  tracker.bindDetachedBody({ carId: 101, panelIndex: SCULPTED_PANEL_INDEX.HOOD, bodyId: 502, clipOff: [34, 6, 2], parentSize: parentCar.size, piece: hoodPiece })
  tracker.bindDetachedBody({ carId: 101, panelIndex: SCULPTED_PANEL_INDEX.DOOR_L, bodyId: 503, clipOff: [14, 2, 0], parentSize: parentCar.size, piece: doorPiece })
  assert.equal(tracker.size, 2)
  assert.equal(hoodPiece.meshDrawn, true)
  assert.equal(doorPiece.meshDrawn, true)
  assert.equal(tracker.retireCar(101, 'repair'), 2)
  assert.equal(tracker.get(101, SCULPTED_PANEL_INDEX.HOOD), null, 'repair clears parent hood slot immediately')
  assert.equal(tracker.activeForCar(101).length, 0, 'repair clears activeForCar immediately')
  assert.equal(hoodPiece.meshDrawn, true, 'M3: repair keeps live detached hood meshDrawn=true (zero voxel pop-back)')
  assert.equal(doorPiece.meshDrawn, true, 'M3: repair keeps live detached door meshDrawn=true (zero voxel pop-back)')
  assert.equal(tracker.allActive().length, 2, 'M3: orphaned live debris stays renderable via allActive() until despawn')
  // Repaired car can crash again and detach a brand-new hood body (504) without colliding with orphaned body 502!
  const hoodPiece2 = { pos: [112, 11, 200], rot: [0, 0, 0, 1], born: { com: [4, 1, 7] }, meshDrawn: false }
  const reDetached = tracker.bindDetachedBody({ carId: 101, panelIndex: SCULPTED_PANEL_INDEX.HOOD, bodyId: 504, clipOff: [34, 6, 2], parentSize: parentCar.size, piece: hoodPiece2 })
  assert.ok(reDetached && tracker.get(101, SCULPTED_PANEL_INDEX.HOOD)?.bodyId === 504)
  assert.equal(tracker.getByBodyId(502)?.orphanedFromParent, true)
  // Once orphaned bodies actually despawn in solver, sync retires them with zero leaks.
  assert.equal(tracker.sync((id) => (id === 504 ? hoodPiece2 : null)), 1)
  assert.equal(tracker.getByBodyId(502), null)
  assert.equal(tracker.getByBodyId(503), null)
  assert.equal(tracker.size, 1)
  // Explicit teardown (`clear()`) releases all remaining bindings and restores meshDrawn=false.
  tracker.clear()
  assert.equal(tracker.size, 0)
  assert.equal(hoodPiece2.meshDrawn, false)
  // M2 unit check: subsequent carve SKIN_CLIP (`cutKind = 1`) on an already-bound detached body refreshes clipOff/clipSize in place.
  const carvePiece = { pos: [120, 7, 200], rot: [0, 0, 0, 1], born: { com: [3, 3, 9.5] }, meshDrawn: false }
  const bCarve = tracker.bindDetachedBody({ carId: 101, panelIndex: SCULPTED_PANEL_INDEX.FRONT_BUMPER, bodyId: 601, clipOff: [42, 1, 1], clipSize: [6, 6, 19], parentSize: parentCar.size, piece: carvePiece })
  assert.ok(bCarve)
  const refreshed = tracker.ingestSkinClip({ childId: 601, parentId: 101, cutKind: 1, off: [42, 1, 5], size: [6, 6, 15], params: [0, 0, 0, 0, 0, 0, 0, 0] })
  assert.equal(refreshed, bCarve)
  assert.deepEqual(bCarve.clipOff, [42, 1, 5], 'M2: cutKind=1 carve updates clipOff in place')
  assert.deepEqual(bCarve.clipSize, [6, 6, 15], 'M2: cutKind=1 carve updates clipSize in place')
  tracker.clear()
  // Invalid/NaN physical pose safely zeroes matrix and returns false.
  const badMat = new Float32Array(16).fill(9)
  assert.equal(
    writeDetachedPanelMatrix(badMat, 0, { active: true, clipOff: [0, 0, 0], parentSize: [48, 14, 21], piece: { pos: [NaN, 0, 0], rot: [0, 0, 0, 1], born: { com: [0, 0, 0] } } }, VALOR_DUELIST_MANIFEST),
    false,
  )
  assert.equal(badMat.every((v) => v === 0), true)
  ok('detached physical body binding, voxel suppression, zero-pop (pos,rot) retargeting, carve refresh, despawn & repair orphaning verified')
}

// ── 6. Asymmetric headlight & taillight shatter, deterministic flicker & kill ──
{
  // 6a. Moderate front-left damage (0.50) -> headL flickers deterministically; headR, tailL, tailR stay exact 0!
  const samplesL = []
  for (let i = 0; i < 80; i++) {
    const t = i * 0.04
    const a = computeLampDamage({
      cornerDamage: [0.52, 0, 0, 0],
      panelHealth: [0.55, 1, 1, 1, 1, 1],
      manifest: VALOR_DUELIST_MANIFEST,
      simTimeSec: t,
      carSeed: 19,
    })
    const b = computeLampDamage({
      cornerDamage: [0.52, 0, 0, 0],
      panelHealth: [0.55, 1, 1, 1, 1, 1],
      manifest: VALOR_DUELIST_MANIFEST,
      simTimeSec: t,
      carSeed: 19,
    })
    assert.deepEqual(a, b, 'electrical flicker is bit-deterministic for identical simTimeSec')
    assert.ok(a[0] > 0 && a[0] < 1, `headL flickers strictly in (0, 1) at t=${t.toFixed(2)} (got ${a[0]})`)
    assert.equal(a[1], 0, `headR stays solidly lit (0) at t=${t.toFixed(2)}`)
    assert.equal(a[2], 0, `tailL stays solidly lit (0) at t=${t.toFixed(2)}`)
    assert.equal(a[3], 0, `tailR stays solidly lit (0) at t=${t.toFixed(2)}`)
    samplesL.push(a[0])
  }
  const minFlicker = Math.min(...samplesL)
  const maxFlicker = Math.max(...samplesL)
  assert.ok(minFlicker < 0.45 && maxFlicker > 0.76, `flicker spans lit contact (${minFlicker.toFixed(2)}) and brownout dropout (${maxFlicker.toFixed(2)})`)

  // 6b. Heavy front-left strike (>= 0.75) kills ONLY headL -> 1.0 while headR stays solidly lit (0.0)!
  const deadLeft = computeLampDamage({
    cornerDamage: [0.82, 0, 0, 0],
    panelHealth: [0.0, 1, 1, 1, 1, 1],
    detachedPanels: 1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER,
    manifest: VALOR_DUELIST_MANIFEST,
    simTimeSec: 3.5,
    carSeed: 19,
  })
  assert.deepEqual(deadLeft, [1, 0, 0, 0], 'heavy FL impact + detached front bumper kills ONLY headL while headR stays lit')

  // 6c. Local impact proximity right on tailR (with zero cornerDamage!) kills ONLY tailR while tailL stays lit!
  const tailRFine = glbMetersToCrashFineCell(
    [COMPACT_MANIFEST.lamps.tailMeters[0], COMPACT_MANIFEST.lamps.tailMeters[1], Math.abs(COMPACT_MANIFEST.lamps.tailMeters[2])],
    COMPACT_MANIFEST,
    [43, 14, 19],
    4,
  )
  const proxDeform = {
    front: 0,
    fineSize: new Float64Array([43 * 4, 14 * 4, 19 * 4]),
    per: 4,
    cornerDamage: new Float32Array([0, 0, 0, 0]),
    impactCount: 1,
    impacts: new Float32Array([tailRFine[0], tailRFine[1], tailRFine[2], 1, 0, 0, 125, 25000]),
  }
  const tailOut = [0, 0, 0, 0]
  assert.equal(computeLampDamageInto(tailOut, { deform: proxDeform, manifest: COMPACT_MANIFEST, simTimeSec: 1.0, carSeed: 5 }), true)
  assert.equal(tailOut[0], 0, 'headL unaffected by tailR impact')
  assert.equal(tailOut[1], 0, 'headR unaffected by tailR impact')
  assert.equal(tailOut[2], 0, 'tailL stays lit during direct tailR hit (zero cross-bleed)')
  assert.equal(tailOut[3], 1, 'tailR killed (1.0) by direct local impact proximity')

  // 6d. Standalone bumper panel_health (no side-specific deform) dims/kills that end symmetrically.
  const frontBumperGone = computeLampDamage({ panelHealth: [0, 1, 1, 1, 1, 1], simTimeSec: 0.5 })
  assert.deepEqual(frontBumperGone, [1, 1, 0, 0], 'standalone front bumper loss kills front lamps only')
  assert.equal(computeLampFlickerDamage(0.20, 1.0, 0, 1), 0.20, 'mild < 0.35 damage stays steady without flicker')
  assert.equal(computeLampFlickerDamage(0.75, 1.0, 0, 1), 1.0, 'threshold >= 0.75 kills lamp to 1.0')

  // 6d2. B1 regression: calling fillSculptedRig the exact way sculpted-car-runtime.ts does (NO `damage` argument,
  // no `simTimeSec`) writes steady severity (never frozen dark or frozen dimmed at t=0!) so shader `g.time` flickers live.
  const runtimeRig = makeTestRig(VALOR_DUELIST_MANIFEST)
  for (let seed = 1; seed <= 200; seed++) {
    const rtCar = makeTestCar({
      key: seed,
      hide: [{ deform: { cornerDamage: new Float32Array([0.5, 0, 0, 0]), impactCount: 0 } }],
    })
    const rtPose = new Float32Array(SCULPTED_POSE_WORDS)
    fillSculptedRig(rtPose, 0, rtCar, [0, 0, 0], runtimeRig, VALOR_DUELIST_MANIFEST, undefined, 0)
    const LO = SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET
    assert.ok(Math.abs(rtPose[LO + 0] - 0.5) < 1e-6, `B1: runtime default fill (seed=${seed}) keeps steady 0.5 without frozen t=0 flicker (got ${rtPose[LO + 0]})`)
    assert.equal(rtPose[LO + 1], 0, `B1: undamaged headR stays 0 (seed=${seed})`)
  }
  // #2590: a parked car's broken lens must not mend and break again. The pose carries one steady severity whatever the time
  // (the lens's cracks and shards are drawn from it); only the light flickers, on the shader's own clock.
  {
    const parked = makeTestCar({ key: 1, hide: [{ deform: { cornerDamage: new Float32Array([0.45, 0, 0, 0]), impactCount: 0 } }] })
    for (const simTimeSec of [0, 0.3, 1.7, 40.2]) {
      const pose = new Float32Array(SCULPTED_POSE_WORDS)
      fillSculptedRig(pose, 0, parked, [0, 0, 0], runtimeRig, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined, 'hero', { simTimeSec, kinematics: { simTimeSec, dtSec: 1 / 60 } })
      const got = pose[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET]
      assert.ok(Math.abs(got - 0.45) < 1e-6, `the lens is broken by the same 0.45 at ${simTimeSec} s (got ${got.toFixed(4)})`)
    }
  }
  const rtHeavyCar = makeTestCar({
    key: 9,
    hide: [{ deform: { cornerDamage: new Float32Array([0.78, 0, 0, 0]), impactCount: 0 } }],
  })
  const rtHeavyPose = new Float32Array(SCULPTED_POSE_WORDS)
  fillSculptedRig(rtHeavyPose, 0, rtHeavyCar, [0, 0, 0], runtimeRig, VALOR_DUELIST_MANIFEST, undefined, 0)
  assert.equal(rtHeavyPose[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 0], 1, 'B1: runtime default fill kills lamp >= 0.75 cleanly to 1.0')
  assert.equal(rtHeavyPose[SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET + 1], 0)

  // 6d3. M1 regression: extra damage NEVER lowers any lamp's severity (zero relighting!), including detached bumper + 0.01 scuff.
  const noScuffSpatial = computeLampDamage({ cornerDamage: [0, 0, 0, 0], detachedPanels: 1 << 0 })
  const tinyScuffSpatial = computeLampDamage({ cornerDamage: [0.01, 0, 0, 0], detachedPanels: 1 << 0 })
  for (let k = 0; k < 4; k++) {
    assert.ok(tinyScuffSpatial[k] >= noScuffSpatial[k], `M1: adding 0.01 FL scuff never lowers lamp ${k} (${tinyScuffSpatial[k]} < ${noScuffSpatial[k]})`)
  }
  assert.equal(tinyScuffSpatial[1], 0, 'M1: undamaged headR stays 0')
  // Deterministic 500-case monotonicity fuzz across (baseL, baseR, bumperHealth) + positive damage increments.
  let rng = 0x51a7c3d1
  const nextRand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0
    return rng / 4294967296
  }
  for (let trial = 0; trial < 500; trial++) {
    const c0 = [nextRand(), nextRand(), nextRand(), nextRand()]
    const c1 = [
      Math.min(1, c0[0] + nextRand() * 0.4),
      Math.min(1, c0[1] + nextRand() * 0.4),
      Math.min(1, c0[2] + nextRand() * 0.4),
      Math.min(1, c0[3] + nextRand() * 0.4),
    ]
    const ph0 = [nextRand(), nextRand(), 1, 1, 1, 1]
    const ph1 = [Math.max(0, ph0[0] - nextRand() * 0.5), Math.max(0, ph0[1] - nextRand() * 0.5), 1, 1, 1, 1]
    const before = computeLampDamage({ cornerDamage: c0, panelHealth: ph0 })
    const after = computeLampDamage({ cornerDamage: c1, panelHealth: ph1 })
    for (let k = 0; k < 4; k++) {
      assert.ok(after[k] + 1e-7 >= before[k], `M1 monotonicity trial ${trial} corner ${k}: ${after[k]} < ${before[k]}`)
    }
  }

  // 6d4. Minor 3 regression: moderate 80 cells/s (~29 km/h) corner hit is NOT double-counted into instant kill.
  const flHeadFine = glbMetersToCrashFineCell(
    [VALOR_DUELIST_MANIFEST.lamps.headMeters[0], VALOR_DUELIST_MANIFEST.lamps.headMeters[1], -Math.abs(VALOR_DUELIST_MANIFEST.lamps.headMeters[2])],
    VALOR_DUELIST_MANIFEST,
    [48, 14, 21],
    4,
  )
  const midHitDeform = {
    front: 0,
    fineSize: new Float64Array([48 * 4, 14 * 4, 21 * 4]),
    per: 4,
    cornerDamage: new Float32Array([0.38, 0, 0, 0]),
    impactCount: 1,
    impacts: new Float32Array([flHeadFine[0], flHeadFine[1], flHeadFine[2], 1, 0, 0, 80, 9000]),
  }
  const midHitOut = computeLampDamage({ deform: midHitDeform, manifest: VALOR_DUELIST_MANIFEST })
  assert.ok(midHitOut[0] >= LAMP_FLICKER_MIN && midHitOut[0] < LAMP_KILL_THRESHOLD, `Minor 3: 80 cells/s (~29 km/h) corner hit stays in flicker band (got ${midHitOut[0].toFixed(3)})`)
  assert.equal(midHitOut[1], 0, 'Minor 3: undamaged headR stays 0')

  // 6e. fillSculptedRig writes asymmetric lampDamage into SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET and resets cleanly on repair!
  const rig = makeTestRig(VALOR_DUELIST_MANIFEST)
  const dents = new VehicleDeformation()
  const flFine = glbMetersToCrashFineCell(
    [VALOR_DUELIST_MANIFEST.lamps.headMeters[0], VALOR_DUELIST_MANIFEST.lamps.headMeters[1], -Math.abs(VALOR_DUELIST_MANIFEST.lamps.headMeters[2])],
    VALOR_DUELIST_MANIFEST,
    [48, 14, 21],
    4,
  )
  const carPiece = {
    pos: [100, 10, 200],
    rot: [0, 0, 0, 1],
    cell: 1,
    born: { com: [24, 7, 10.5], low: [0, 0, 0], size: [48, 14, 21] },
    deform: undefined,
  }
  const deformState = dents.recordImpact(
    42,
    { pos: [76, 3, 189.5], rot: [0, 0, 0, 1], cell: 0.25, born: { com: [0, 0, 0], size: [48 * 4, 14 * 4, 21 * 4] }, front: 0 },
    [76 + flFine[0] * 0.25, 3 + flFine[1] * 0.25, 189.5 + flFine[2] * 0.25],
    [1, 0, 0],
    120,
    24000,
  )
  carPiece.deform = deformState
  const dmgCar = makeTestCar({ hide: [carPiece] })
  const poseDamaged = new Float32Array(SCULPTED_POSE_WORDS)
  fillSculptedRig(poseDamaged, 0, dmgCar, [0, 0, 0], rig, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined, 'hero', {
    panelHealth: [0.35, 1, 1, 1, 1, 1],
    simTimeSec: 1.25,
  })
  const L = SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET
  assert.equal(poseDamaged[L + 0], 1, 'fillSculptedRig writes dead headL=1 into LAMP_DAMAGE_OFFSET[0]')
  assert.equal(poseDamaged[L + 1], 0, 'fillSculptedRig keeps undamaged headR=0 in LAMP_DAMAGE_OFFSET[1]')
  assert.equal(poseDamaged[L + 2], 0, 'fillSculptedRig keeps undamaged tailL=0 in LAMP_DAMAGE_OFFSET[2]')
  assert.equal(poseDamaged[L + 3], 0, 'fillSculptedRig keeps undamaged tailR=0 in LAMP_DAMAGE_OFFSET[3]')

  // Repair resets lampDamage cleanly back to [0, 0, 0, 0].
  dents.repairVehicle(42)
  const poseRepaired = new Float32Array(SCULPTED_POSE_WORDS)
  fillSculptedRig(poseRepaired, 0, dmgCar, [0, 0, 0], rig, VALOR_DUELIST_MANIFEST, undefined, 0, null, undefined, 'hero', {
    panelHealth: [1, 1, 1, 1, 1, 1],
    detachedPanels: 0,
    simTimeSec: 2.0,
  })
  assert.deepEqual(Array.from(poseRepaired.subarray(L, L + 4)), [0, 0, 0, 0], 'repair resets LAMP_DAMAGE_OFFSET cleanly to [0,0,0,0]')
  ok('asymmetric lampDamage flicker/kill, local impact proximity & fillSculptedRig LAMP_DAMAGE_OFFSET + repair reset verified')
}

// ── 7. End-to-end real `core.wasm` wall-crash detachment, zero-pop, sphere carve & repair check ──
const wasmPath = join(here, '../page/core.wasm')
assert.equal(existsSync(wasmPath), true, 'Missing engine/page/core.wasm. Run "npm --prefix engine run core" first.')
{
  const wasmBytes = await readFile(wasmPath)
  const core = (await WebAssembly.instantiate(wasmBytes, {})).instance.exports
  core.fine_cells(1)
  core.bodies_set_env?.(1, 0, 0)

  const groundY = core.ground_at(820, 4080)
  const wallX = 870
  const rows = []
  for (let z = 4060; z <= 4110; z++) rows.push(740, 890, groundY, z, 2)
  for (let y = groundY + 1; y <= groundY + 26; y++) for (let z = 4060; z <= 4110; z++) rows.push(wallX, wallX + 8, y, z, 2)
  const editWords = [1, rows.length / 5, ...rows]
  new Int32Array(core.memory.buffer, core.edits_room(editWords.length), editWords.length).set(editWords)
  core.world_edit(-1)

  const spec = car([800, groundY + 2, 4082])
  new Int32Array(core.memory.buffer, core.edits_room(spec.cells.length), spec.cells.length).set(spec.cells)
  const initN = core.living_spawn(...spec.size, ...spec.low, 0)
  const carId = core.living_last()
  const motorWords = Float32Array.from([
    spec.motor.front, spec.motor.grip, spec.motor.power, spec.motor.top, spec.motor.steer,
    spec.motor.hover, spec.motor.lift, spec.motor.upright, spec.motor.turns, spec.motor.jump, spec.motor.tough,
    ...spec.motor.feet.flatMap((f) => [...f.at, f.reach, f.steers ? 1 : 0, f.drives ? 1 : 0]),
  ])
  new Float32Array(core.memory.buffer, core.edits_room(motorWords.length), motorWords.length).set(motorWords)
  assert.equal(core.living_motor(carId, motorWords.length), 1)

  const tracker = createDetachedPanelTracker()
  const pieces = new Map()
  const ingest = (words) => {
    const told = readTold(words)
    for (const b of told.born) {
      const prev = pieces.get(b.id)
      pieces.set(b.id, {
        pos: prev ? [...prev.pos] : [b.low[0] + b.com[0], b.low[1] + b.com[1], b.low[2] + b.com[2]],
        rot: prev ? [...prev.rot] : [0, 0, 0, 1],
        born: { com: [...b.com], low: [...b.low], size: [...b.size] },
        meshDrawn: prev?.meshDrawn ?? false,
      })
    }
    for (const m of told.moves) {
      const p = pieces.get(m.id)
      if (p) { p.pos = [...m.pos]; p.rot = [...m.rot] }
    }
    for (const g of told.gone) {
      pieces.delete(g.id)
      tracker.retireBody(g.id, 'despawn')
    }
    for (const id of told.broke) {
      pieces.delete(id)
      tracker.retireBody(id, 'despawn')
    }
    for (const sc of told.skinClips) {
      // Feed ALL SKIN_CLIPs (cutKind 5 initial detach + cutKind 1..3 subsequent carves) straight into tracker!
      tracker.ingestSkinClip(sc, { parentSize: spec.size, piece: pieces.get(sc.childId) ?? null })
    }
    tracker.sync((id) => pieces.get(id), () => spec.size)
  }

  ingest(new Uint32Array(core.memory.buffer, core.bodies_words(), initN).slice())
  const carOrigBornLow = [...pieces.get(carId).born.low]
  for (let i = 0; i < 15; i++) {
    const n = core.bodies_advance(1 / 60)
    if (n > 0) ingest(new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice())
  }
  assert.equal(core.living_kick(carId, 112, 0, 0), 1)
  const rigCore = makeTestRig(VALOR_DUELIST_MANIFEST)
  let firstDetachedMat = null
  let movedDetached = false
  let checkedRealZeroPop = false
  for (let i = 0; i < 85; i++) {
    const n = core.bodies_advance(1 / 60)
    if (n > 0) ingest(new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice())
    const b = tracker.get(carId, SCULPTED_PANEL_INDEX.FRONT_BUMPER)
    if (b) {
      assert.equal(b.piece.meshDrawn, true, 'real core.wasm detached bumper suppresses voxel piece')
      const m = computeDetachedPanelMatrix(b, VALOR_DUELIST_MANIFEST, [0, 0, 0], spec.size)
      assert.ok(m && m.every(Number.isFinite))
      if (!firstDetachedMat) {
        firstDetachedMat = m
        // Minor 5: compare real core.wasm detached bumper matrix on its detach tick against parent car bone[0]!
        const carPieceLive = pieces.get(carId)
        assert.ok(carPieceLive)
        const parentPose = new Float32Array(SCULPTED_POSE_WORDS)
        const carOff = [
          carPieceLive.born.low[0] - carOrigBornLow[0] + carPieceLive.born.com[0],
          carPieceLive.born.low[1] - carOrigBornLow[1] + carPieceLive.born.com[1],
          carPieceLive.born.low[2] - carOrigBornLow[2] + carPieceLive.born.com[2],
        ]
        fillSculptedRig(
          parentPose,
          0,
          { key: carId, pos: carPieceLive.pos, rot: carPieceLive.rot, off: carOff, size: spec.size, hide: [], lamps: [0, 0, 1, 1] },
          [0, 0, 0],
          rigCore,
          VALOR_DUELIST_MANIFEST,
          undefined,
          0,
        )
        const bumperPt = [VALOR_DUELIST_MANIFEST.authoredLengthMeters * 0.45, 0.35, 0]
        const onParent = transformPoint(boneMat(parentPose, 0), bumperPt)
        const onDetached = transformPoint(m, bumperPt)
        const popDist = Math.hypot(onDetached[0] - onParent[0], onDetached[1] - onParent[1], onDetached[2] - onParent[2])
        // On the exact detach tick, detached bumper gets a single-step impulse (<= 2 cells / 20 cm), never a full box-size offset jump!
        assert.ok(popDist < 3.0, `Minor 5: real core.wasm detached bumper aligns with parent car pose at detach (delta=${popDist.toFixed(3)} cells)`)
        checkedRealZeroPop = true
      } else if (
        Math.hypot(m[12] - firstDetachedMat[12], m[13] - firstDetachedMat[13], m[14] - firstDetachedMat[14]) > 0.25
      ) {
        movedDetached = true
      }
    }
  }
  const phys = unpackPhysicalDamage(new Uint32Array(core.memory.buffer, core.living_damage_ptr(), core.living_damage_get(carId)))
  assert.ok(phys && (phys.detached_panels & (1 << SCULPTED_PANEL_INDEX.FRONT_BUMPER)) !== 0, 'real core.wasm detached front bumper')
  assert.ok(firstDetachedMat && movedDetached && checkedRealZeroPop, 'real core.wasm detached physical bumper aligned at detach and tumbled across steps')

  // M2 real-core regression: sphere-carve one end of the live detached bumper -> SKIN_CLIP updates clipOff with zero mesh jump!
  const bLive = tracker.get(carId, SCULPTED_PANEL_INDEX.FRONT_BUMPER)
  assert.ok(bLive && bLive.piece)
  const matBeforeCarve = computeDetachedPanelMatrix(bLive, VALOR_DUELIST_MANIFEST, [0, 0, 0], spec.size)
  const samplePtCarve = [VALOR_DUELIST_MANIFEST.authoredLengthMeters * 0.45, 0.35, 0]
  const ptBeforeCarve = transformPoint(matBeforeCarve, samplePtCarve)
  const prevClipOff = [...bLive.clipOff]
  // Carve one lateral corner of the detached bumper so its bounding box shrinks and `off` shifts in real core.wasm.
  const [qx, qy, qz, qw] = bLive.piece.rot
  const localEdge = [0, 0, -bLive.piece.born.com[2] + 1.5]
  const txq = 2 * (qy * localEdge[2] - qz * localEdge[1])
  const tyq = 2 * (qz * localEdge[0] - qx * localEdge[2])
  const tzq = 2 * (qx * localEdge[1] - qy * localEdge[0])
  const carveWorld = [
    bLive.piece.pos[0] + localEdge[0] + qw * txq + (qy * tzq - qz * tyq),
    bLive.piece.pos[1] + localEdge[1] + qw * tyq + (qz * txq - qx * tzq),
    bLive.piece.pos[2] + localEdge[2] + qw * tzq + (qx * tyq - qy * txq),
  ]
  const carveN = core.bodies_carve_sphere(bLive.bodyId, carveWorld[0], carveWorld[1], carveWorld[2], 4.5)
  assert.ok(carveN > 0, 'M2: real core.wasm bodies_carve_sphere emitted records for detached bumper')
  ingest(new Uint32Array(core.memory.buffer, core.bodies_words(), carveN).slice())
  const bAfterCarve = tracker.getByBodyId(bLive.bodyId)
  assert.ok(bAfterCarve && bAfterCarve.active && bAfterCarve.piece)
  const offChanged =
    bAfterCarve.clipOff[0] !== prevClipOff[0] ||
    bAfterCarve.clipOff[1] !== prevClipOff[1] ||
    bAfterCarve.clipOff[2] !== prevClipOff[2]
  assert.equal(offChanged, true, `M2: sphere carve shifted real clipOff (${prevClipOff.join(',')} -> ${bAfterCarve.clipOff.join(',')})`)
  const matAfterCarve = computeDetachedPanelMatrix(bAfterCarve, VALOR_DUELIST_MANIFEST, [0, 0, 0], spec.size)
  const ptAfterCarve = transformPoint(matAfterCarve, samplePtCarve)
  const carveJump = Math.hypot(ptAfterCarve[0] - ptBeforeCarve[0], ptAfterCarve[1] - ptBeforeCarve[1], ptAfterCarve[2] - ptBeforeCarve[2])
  assert.ok(carveJump < 1e-3, `M2: real core.wasm sphere carve causes zero mesh jump (got ${carveJump.toFixed(6)} cells)`)

  // M3 real-core regression: core.living_repair restores parent car without despawning detached debris;
  // retireCar(carId, 'repair') detaches parent slot while keeping still-live street bumper meshDrawn === true (zero voxel pop-back!).
  const debrisBodyId = bAfterCarve.bodyId
  assert.equal(core.living_repair(carId), 1)
  assert.ok(tracker.retireCar(carId, 'repair') >= 1)
  assert.equal(tracker.get(carId, SCULPTED_PANEL_INDEX.FRONT_BUMPER), null, 'M3: parent slot cleared on living_repair')
  for (let i = 0; i < 30; i++) {
    const n = core.bodies_advance(1 / 60)
    if (n > 0) ingest(new Uint32Array(core.memory.buffer, core.bodies_words(), n).slice())
  }
  const debrisAfterRepair = pieces.get(debrisBodyId)
  assert.ok(debrisAfterRepair, 'M3: real core.wasm detached bumper remains alive 30 steps after living_repair')
  assert.equal(debrisAfterRepair.meshDrawn, true, 'M3: live detached bumper stays meshDrawn===true after living_repair (zero voxel pop-back)')
  assert.equal(tracker.getByBodyId(debrisBodyId)?.orphanedFromParent, true, 'M3: live debris tracked as orphaned until despawn')
  // Once solver actually despawns the debris body, tracker cleans up completely.
  pieces.delete(debrisBodyId)
  tracker.sync((id) => pieces.get(id), () => spec.size)
  assert.equal(tracker.getByBodyId(debrisBodyId), null, 'M3: orphaned debris cleans up cleanly upon solver despawn')
  ok('real core.wasm wall-crash detachment, zero-pop alignment, sphere-carve clipOff refresh & living_repair voxel-safe orphaning verified')
}

console.log('vehicle-damage-panels ok')
