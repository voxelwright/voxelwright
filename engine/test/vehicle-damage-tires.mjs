// Shootable & deflatable tires end-to-end verification (#2168):
//   1. Real `core.wasm`: bullet/shot tire-envelope annulus detection (`rayHitVehicleTire`, `handleVehicleBulletTireHit`,
//      `living_puncture_tire`, `living_puncture_tire_at`) punctures ONLY the struck tire corner (rejects inner alloy
//      rim/hub, chassis body, detached wheels, shredded rims, NaN; verifies both front-first Valet and rear-first
//      `car()` layouts; Layer-2 `createCombatTools` `probeVehicleTire` wiring is checked in `kits/test/sound-combat.mjs`).
//   2. Deterministic 120 Hz progressive deflation (`1.0 -> 0.0` over ~0.87 s, bit-identical across fresh `core.wasm`
//      instances, other 3 tires stay `1.0`).
//   3. Physical ride-height drop & chassis tilt toward the flat corner (`flHubY < frHubY`).
//   4. Real handling consequences: asymmetric steering pull toward FL under throttle & braking, elevated rolling drag,
//      and sharp lateral grip loss (`intact > flat > shredded`).
//   5. Sustained high-speed flat driving shreds the tire (`tire_shredded`), slow limping (< 30 km/h) preserves it,
//      shredded bare rim drops ride height further and emits `SCRAPE` wire telemetry while rolling.
//   6. GPU scalar packer (`packTireDamageScalars` -> `SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET`), `computeTireVisualState`
//      (contact-patch squash, sidewall bulge, hub drop, wobble, `hideTireMesh`), `applyShreddedTiresToPartMask`
//      (hides `*_Tire` while keeping `*_Forging` visible), and `computeRimSparkState` (sparks moving, 0 sparks stopped).
//   7. Audio patches (`WORLD.tireDeflate`, `WORLD.rimScrape`) + `combatSound` & `hearing` hooks on real `dsp.ts` Synth.
//   8. Durable damage snapshot round-trip (`packPhysicalDamage` / `unpackPhysicalDamage` / `damageOf`) & `living_repair`.
//
//   node engine/test/vehicle-damage-tires.mjs
import assert from 'node:assert/strict'
import { createLab, DT, KMH, LAUNCH, loadCar, openCore, PAD_Y, rotate, WIDE_PAD } from './lib/drive-lab.mjs'
import { car } from '../page/living/car-preset.ts'
import { read as readTold } from '../page/told.ts'
import { traceWorldRay } from '../page/ray-hit.ts'
import { SCULPTED_PART_ID } from '../page/sculpted-car-decode.ts'
import { SCULPTED_POSE_LAYOUT } from '../page/sculpted-car-rig.ts'
import {
  damageOf,
  freshDamageSnapshot,
  LIVING_DAMAGE_WORDS,
  packPhysicalDamage,
  unpackPhysicalDamage,
} from '../page/vehicle-damage.ts'
import {
  applyShreddedTiresToPartMask,
  computeRimSparkState,
  computeTireVisualState,
  handleVehicleBulletTireHit,
  packTireDamageScalars,
  rayHitVehicleTire,
  TIRE_RIM_RATIO,
  TIRE_SCALAR_FLAT,
  TIRE_SCALAR_SHREDDED,
  TIRE_VISUAL_FLAT_DROP_CELLS,
  TIRE_VISUAL_SHRED_EXTRA_DROP_CELLS,
  tireCornerIndex,
  tireFootMaskToCornerMask,
} from '../page/vehicle-damage-tires.ts'
import { BUS, CEILING, SET, Synth } from '../page/sound/dsp.ts'
import { compile, patch } from '../page/sound/patch.ts'
import { cueOf } from '../page/sound/ai.ts'
import { WORLD } from '../page/sound/kinds.ts'
import { combatSound } from '../page/sound/combat.ts'
import { hearing } from '../page/sound/world.ts'
import * as ears from './ears.mjs'

const wasmModule = openCore()
const SALOON = loadCar('saloon')
const REAR_FIRST_CAR = car([400, PAD_Y + 4, 4500])

function readPhys(core, id) {
  const n = core.living_damage_get(id)
  assert.equal(n, LIVING_DAMAGE_WORDS, `living_damage_get returned ${n} words, expected ${LIVING_DAMAGE_WORDS}`)
  const words = new Uint32Array(core.memory.buffer, core.living_damage_ptr(), n).slice()
  const phys = unpackPhysicalDamage(words)
  assert.ok(phys, 'unpackPhysicalDamage succeeded')
  return phys
}

function writePhys(core, id, phys) {
  const words = packPhysicalDamage(phys)
  const room = core.edits_room(words.length)
  new Uint32Array(core.memory.buffer, room, words.length).set(words)
  assert.equal(core.living_damage_set(id, words.length), 1, 'living_damage_set succeeded')
}

function findCornerFoot(motor, wantCorner) {
  for (let i = 0; i < Math.min(4, motor.feet.length); i++) {
    if (tireCornerIndex(i, motor.feet, motor.front) === wantCorner) return i
  }
  throw new Error(`could not find corner ${wantCorner} in motor feet`)
}

function hubWorldOf(state, spec, foot) {
  const off = rotate(state.rot, [foot.at[0] - spec.comX, foot.at[1] - spec.comY, foot.at[2] - spec.comZ])
  return [state.pos[0] + off[0], state.pos[1] + off[1], state.pos[2] + off[2]]
}

function spawnCar(lab, carDef, low) {
  const id = lab.spawn(carDef, low)
  lab.settle(id, 1.0)
  return id
}

// ── 1. Bullet/shot tire-envelope hit detection & firearm wiring ──────────────
{
  const lab = createLab(wasmModule, WIDE_PAD)
  const id = spawnCar(lab, SALOON, [600, PAD_Y + 4, 4500])
  const st = lab.get(id)
  const sp = lab.spec(id)
  const flIdx = findCornerFoot(SALOON.motor, 0)
  const frIdx = findCornerFoot(SALOON.motor, 1)
  const flFoot = SALOON.motor.feet[flIdx]
  const flHub = hubWorldOf(st, sp, flFoot)
  const rOuter = Math.max(1.8, Math.min(6.0, flFoot.reach * 0.6))

  const carInput = {
    pos: st.pos,
    rot: st.rot,
    com: [sp.comX, sp.comY, sp.comZ],
    front: SALOON.motor.front,
    feet: SALOON.motor.feet,
    steerRad: st.steerRad,
    detachedWheels: st.detachedWheels,
  }

  // Reject shots hitting the inner alloy rim/hub (`0.30 * rOuter < TIRE_RIM_RATIO * rOuter`) or body (`1.45 * rOuter`).
  const rimCenterHit = [flHub[0] + rOuter * 0.30, flHub[1], flHub[2]]
  const bodyHit = [flHub[0] + rOuter * 1.45, flHub[1] + rOuter * 1.45, flHub[2]]
  assert.equal(rayHitVehicleTire(carInput, rimCenterHit), null, 'shot into inner alloy hub does not puncture tire (TS)')
  assert.equal(lab.core.living_puncture_tire_at(id, ...rimCenterHit), -1, 'shot into inner alloy hub does not puncture tire (Wasm)')
  assert.equal(rayHitVehicleTire(carInput, bodyHit), null, 'shot into chassis body does not puncture tire (TS)')
  assert.equal(lab.core.living_puncture_tire_at(id, ...bodyHit), -1, 'shot into chassis body does not puncture tire (Wasm)')
  assert.equal(rayHitVehicleTire(carInput, [NaN, flHub[1], flHub[2]]), null, 'NaN hit point rejected cleanly')
  assert.equal(lab.core.living_puncture_tire_at(id, NaN, flHub[1], flHub[2]), -1, 'NaN hit point rejected cleanly in Wasm')

  // Shot hitting the FL rubber tire annulus (`0.80 * rOuter`, well outside rim and inside crown) punctures ONLY FL!
  const flRubberHit = [flHub[0] + rOuter * 0.80, flHub[1], flHub[2] - 0.5]
  const hitTs = rayHitVehicleTire(carInput, flRubberHit)
  assert.ok(hitTs, 'shot into FL rubber annulus hits tire')
  assert.equal(hitTs.footIndex, flIdx, `rayHitVehicleTire returns FL footIndex (${flIdx})`)
  assert.equal(hitTs.corner, 0, 'rayHitVehicleTire maps to canonical FL corner 0')
  assert.equal(hitTs.cornerName, 'FL')
  assert.ok(hitTs.radialNorm >= TIRE_RIM_RATIO && hitTs.radialNorm <= 1.05, `radialNorm=${hitTs.radialNorm.toFixed(3)} inside rubber annulus`)
  assert.ok(hitTs.puffDir[2] < -0.2, `FL sidewall puff points outward (-z), got ${JSON.stringify(hitTs.puffDir)}`)

  // Detached wheel & shredded rim must be rejected.
  assert.equal(
    rayHitVehicleTire({ ...carInput, detachedWheels: 1 << flIdx }, flRubberHit),
    null,
    'detached wheel cannot be punctured',
  )
  assert.equal(
    rayHitVehicleTire({ ...carInput, tireShredded: 1 << flIdx }, flRubberHit),
    null,
    'already shredded bare rim cannot be punctured again',
  )

  // Verify `living_puncture_tire_at` in real `core.wasm` hits ONLY FL, and repeat shots return -1 / 0 (no repeat hiss).
  const wasmHitIdx = lab.core.living_puncture_tire_at(id, ...flRubberHit)
  assert.equal(wasmHitIdx, flIdx, `core.living_puncture_tire_at returned FL footIndex ${flIdx}`)
  assert.equal(lab.core.living_puncture_tire_at(id, ...flRubberHit), -1, 'repeat living_puncture_tire_at on punctured FL returns -1')
  assert.equal(lab.core.living_puncture_tire(id, flIdx), 0, 'repeat living_puncture_tire on punctured FL returns 0')
  assert.equal(
    rayHitVehicleTire({ ...carInput, tirePunctured: 1 << flIdx }, flRubberHit),
    null,
    'already-punctured tire rejected by rayHitVehicleTire (no repeat hiss)',
  )
  const afterHit = readPhys(lab.core, id)
  assert.equal(afterHit.tire_punctured, 1 << flIdx, 'only FL tire bit is marked punctured')
  assert.equal(afterHit.tire_shredded, 0, 'freshly punctured tire is not yet shredded')

  // Live `traceWorldRay` -> `rayHitVehicleTire(car, hit.pos, origin, dir, hit.normal)` path across ALL 5 launch cars!
  // Proves bullets striking the outer OBB face continue along the 3D ray to hit exposed inset wheel rubber cleanly
  // (80/80 at yaws 0/20/40/60 deg), while rejecting inner alloy rim shots, front/rear bumper & bodywork shots
  // (including `saloon` rear `[0, 7.5, 4.5]`), top-down steep shots, upper body shots, and opposite-side shoot-throughs.
  let liveRubberShots = 0
  let liveRubberHits = 0
  let liveRimShots = 0
  let liveRimFalseHits = 0
  let liveBodyFalseHits = 0
  let liveFrontRearBumperFalseHits = 0
  let liveTopDownFalseHits = 0
  for (const modelId of LAUNCH) {
    const carDef = loadCar(modelId)
    const liveLab = createLab(wasmModule, WIDE_PAD)
    const cid = spawnCar(liveLab, carDef, [600, PAD_Y + 4, 4500])
    const cst = liveLab.get(cid)
    const csp = liveLab.spec(cid)
    const pieceStub = {
      pos: cst.pos,
      rot: cst.rot,
      cell: 1,
      born: { size: carDef.size, com: [csp.comX, csp.comY, csp.comZ], faces: new Uint32Array(0) },
    }
    const movingMap = new Map([[cid, pieceStub]])
    const liveInput = {
      pos: cst.pos,
      rot: cst.rot,
      com: [csp.comX, csp.comY, csp.comZ],
      front: carDef.motor.front,
      feet: carDef.motor.feet,
      steerRad: cst.steerRad,
      detachedWheels: cst.detachedWheels,
      cells: carDef.cells,
      size: carDef.size,
    }
    for (let wi = 0; wi < 4; wi++) {
      const f = carDef.motor.feet[wi]
      const hub = hubWorldOf(cst, csp, f)
      const rOut = Math.max(1.8, Math.min(6.0, f.reach * 0.6))
      const outZ = f.at[2] >= csp.comZ ? 1 : -1
      for (const yawDeg of [0, 20, 40, 60]) {
        const yaw = (yawDeg * Math.PI) / 180
        const fromDir = [Math.sin(yaw), 0, outZ * Math.cos(yaw)]
        // 1) Exposed lower rubber sidewall target (0.78 * rOut below hub center) across 0/20/40/60 deg yaw.
        const targetRubber = [hub[0], hub[1] - rOut * 0.78, hub[2]]
        const originRubber = [targetRubber[0] + fromDir[0] * 60, targetRubber[1], targetRubber[2] + fromDir[2] * 60]
        const dirRubber = [-fromDir[0], 0, -fromDir[2]]
        const rayHit = traceWorldRay(originRubber, dirRubber, 120, { worldKind: () => 0, moving: movingMap, isVehicleBody: () => true })
        assert.ok(rayHit && rayHit.bodyId === cid, `${modelId} wheel ${wi} yaw=${yawDeg}: traceWorldRay hit vehicle OBB`)
        liveRubberShots++
        const tire = rayHitVehicleTire(liveInput, rayHit.pos, originRubber, dirRubber, rayHit.normal)
        if (tire && tire.footIndex === wi) liveRubberHits++

        // 2) Visible outer alloy rim center target (must NOT puncture rubber at any yaw 0/20/40/60 deg).
        const halfW = Math.max(1.2, Math.min(2.6, rOut * 0.45))
        const rimFace = [hub[0], hub[1], hub[2] + outZ * halfW]
        const originRim = [rimFace[0] + fromDir[0] * 60, rimFace[1], rimFace[2] + fromDir[2] * 60]
        const rayRim = traceWorldRay(originRim, dirRubber, 120, { worldKind: () => 0, moving: movingMap, isVehicleBody: () => true })
        liveRimShots++
        if (rayRim && rayHitVehicleTire(liveInput, rayRim.pos, originRim, dirRubber, rayRim.normal)) liveRimFalseHits++
      }
      // 3) Upper body/door shot above wheel (must NOT puncture).
      const targetBody = [hub[0], hub[1] + rOut * 1.6, hub[2]]
      const originBody = [targetBody[0], targetBody[1], targetBody[2] + outZ * 60]
      const dirBody = [0, 0, -outZ]
      const rayBody = traceWorldRay(originBody, dirBody, 120, { worldKind: () => 0, moving: movingMap, isVehicleBody: () => true })
      if (rayBody && rayHitVehicleTire(liveInput, rayBody.pos, originBody, dirBody, rayBody.normal)) liveBodyFalseHits++

      // 4) Opposite-side shot aimed through the chassis at this wheel (must NOT shoot through car to puncture far wheel).
      const oppOrigin = [hub[0], hub[1] - rOut * 0.3, hub[2] - outZ * 60]
      const oppTarget = [hub[0], hub[1] - rOut * 0.78, hub[2]]
      const oppVec = [oppTarget[0] - oppOrigin[0], oppTarget[1] - oppOrigin[1], oppTarget[2] - oppOrigin[2]]
      const oppLen = Math.hypot(...oppVec)
      const oppDir = oppVec.map((v) => v / oppLen)
      const rayOpp = traceWorldRay(oppOrigin, oppDir, 120, { worldKind: () => 0, moving: movingMap, isVehicleBody: () => true })
      if (rayOpp) {
        const oppTire = rayHitVehicleTire(liveInput, rayOpp.pos, oppOrigin, oppDir, rayOpp.normal)
        assert.ok(!oppTire || oppTire.footIndex !== wi, `${modelId} wheel ${wi}: opposite-side shot must not penetrate chassis to hit far wheel`)
      }

      // 5) Steep top-down shots through roof/hood/fender over each wheel (must NEVER puncture through bodywork).
      for (const ox of [-2, 0, 2]) {
        const topTarget = [hub[0] + ox, hub[1], hub[2]]
        const topOrigin = [topTarget[0], topTarget[1] + 50, topTarget[2] + outZ * 5]
        const tv = [topTarget[0] - topOrigin[0], topTarget[1] - topOrigin[1], topTarget[2] - topOrigin[2]]
        const tl = Math.hypot(...tv)
        const td = tv.map((v) => v / tl)
        const rayTop = traceWorldRay(topOrigin, td, 120, { worldKind: () => 0, moving: movingMap, isVehicleBody: () => true })
        if (rayTop && rayHitVehicleTire(liveInput, rayTop.pos, topOrigin, td, rayTop.normal)) liveTopDownFalseHits++
      }
    }

    // 6) Standing-player front & rear bodywork shots from 6 m ahead / behind (y >= 3.0 = bumper/grille/trunk height):
    //    must NEVER penetrate bodywork to puncture tires (explicitly covers `saloon` rear `[0, 7.5, 4.5]`).
    const [sx, sy, sz] = carDef.size
    const eyeY = cst.pos[1] - csp.comY + 16
    for (let ly = 3.0; ly < sy; ly += 1.5) {
      for (let lz = 1.5; lz < sz - 1; lz += 1.5) {
        for (const fromFront of [false, true]) {
          const lx = fromFront ? sx : 0
          const org = [cst.pos[0] - csp.comX + (fromFront ? sx + 60 : -60), eyeY, cst.pos[2] - csp.comZ + lz]
          const tgt = [cst.pos[0] - csp.comX + lx, cst.pos[1] - csp.comY + ly, cst.pos[2] - csp.comZ + lz]
          const dv = [tgt[0] - org[0], tgt[1] - org[1], tgt[2] - org[2]]
          const dl = Math.hypot(...dv)
          const ud = dv.map((v) => v / dl)
          const rayEnd = traceWorldRay(org, ud, 140, { worldKind: () => 0, moving: movingMap, isVehicleBody: () => true })
          if (rayEnd && rayHitVehicleTire(liveInput, rayEnd.pos, org, ud, rayEnd.normal)) {
            liveFrontRearBumperFalseHits++
          }
        }
      }
    }
  }
  assert.equal(liveRubberHits, liveRubberShots, `live traceWorldRay -> rayHitVehicleTire hit ${liveRubberHits}/${liveRubberShots} exposed rubber shots across all 5 launch cars`)
  assert.equal(liveRimFalseHits, 0, `live rim shots produced 0/${liveRimShots} false punctures`)
  assert.equal(liveBodyFalseHits, 0, 'live upper-body shots produced 0 false punctures')
  assert.equal(liveFrontRearBumperFalseHits, 0, 'standing front/rear bumper & bodywork shots produced 0 punctures through bodywork')
  assert.equal(liveTopDownFalseHits, 0, 'steep top-down shots through roof/hood/fender produced 0 punctures')

  // Verify rear-first `[RL, RR, FL, FR]` layout (`car()`) maps FL/FR/RL/RR properly AND triggers hooks via `handleVehicleBulletTireHit`.
  const labRear = createLab(wasmModule, WIDE_PAD)
  const rearId = spawnCar(labRear, { id: 'car-preset', ...REAR_FIRST_CAR }, [600, PAD_Y + 4, 4500])
  const rearFlIdx = findCornerFoot(REAR_FIRST_CAR.motor, 0)
  assert.equal(rearFlIdx, 2, 'car-preset rear-first layout has FL at foot index 2')
  const rearSt = labRear.get(rearId)
  const rearSp = labRear.spec(rearId)
  const rearFlFoot = REAR_FIRST_CAR.motor.feet[rearFlIdx]
  const rearFlHub = hubWorldOf(rearSt, rearSp, rearFlFoot)
  const rearOuter = Math.max(1.8, Math.min(6.0, rearFlFoot.reach * 0.6))
  const rearFlRubberHit = [rearFlHub[0] + rearOuter * 0.80, rearFlHub[1], rearFlHub[2] - 0.5]

  const deflateAudioCalls = []
  const airPuffCalls = []
  const handled = handleVehicleBulletTireHit(
    {
      pos: rearSt.pos,
      rot: rearSt.rot,
      com: [rearSp.comX, rearSp.comY, rearSp.comZ],
      front: REAR_FIRST_CAR.motor.front,
      feet: REAR_FIRST_CAR.motor.feet,
    },
    rearId,
    rearFlRubberHit,
    {
      punctureTire: (bid, wIdx) => labRear.core.living_puncture_tire(bid, wIdx) === 1,
      playTireDeflate: (at, force) => deflateAudioCalls.push({ at, force }),
      emitAirPuff: (at, dir, corner) => airPuffCalls.push({ at, dir, corner }),
    },
  )
  assert.ok(handled && handled.footIndex === rearFlIdx && handled.corner === 0, 'handleVehicleBulletTireHit hit FL on rear-first car')
  const rearPhys = readPhys(labRear.core, rearId)
  assert.equal(rearPhys.tire_punctured, 1 << rearFlIdx, 'handleVehicleBulletTireHit punctured ONLY FL on rear-first car')
  assert.equal(deflateAudioCalls.length, 1, 'tire hit fired playTireDeflate air-escape hiss hook')
  assert.equal(airPuffCalls.length, 1, 'tire hit emitted sidewall air/dust puff hook')
  assert.equal(airPuffCalls[0].corner, 0)
  assert.notEqual(frIdx, flIdx)
  console.log('  ok   bullet tire-envelope annulus detection, rim/body rejection, rear-first mapping & hit hooks')
}

// ── 2. Deterministic progressive deflation (1.0 -> 0.0) & body tilt ──────────
{
  const runDeflation = () => {
    const lab = createLab(wasmModule, WIDE_PAD)
    const id = spawnCar(lab, SALOON, [600, PAD_Y + 4, 4500])
    const flIdx = findCornerFoot(SALOON.motor, 0)
    const frIdx = findCornerFoot(SALOON.motor, 1)
    const sp = lab.spec(id)
    const beforeHubFL = hubWorldOf(lab.get(id), sp, SALOON.motor.feet[flIdx])
    const beforeHubFR = hubWorldOf(lab.get(id), sp, SALOON.motor.feet[frIdx])
    assert.equal(lab.core.living_puncture_tire(id, flIdx), 1, 'living_puncture_tire succeeded')
    const samples = []
    for (let f = 1; f <= 90; f++) {
      lab.step(id, 0)
      if (f === 15 || f === 30 || f === 45 || f === 90) {
        const phys = readPhys(lab.core, id)
        const st = lab.get(id)
        samples.push({ f, pressure: [...phys.tire_pressure], pos: [...st.pos], rot: [...st.rot] })
      }
    }
    const endSt = lab.get(id)
    const afterHubFL = hubWorldOf(endSt, sp, SALOON.motor.feet[flIdx])
    const afterHubFR = hubWorldOf(endSt, sp, SALOON.motor.feet[frIdx])
    return { flIdx, frIdx, samples, beforeHubFL, beforeHubFR, afterHubFL, afterHubFR }
  }

  const runA = runDeflation()
  const runB = runDeflation()
  assert.deepEqual(runA.samples, runB.samples, 'progressive deflation is bit-for-bit deterministic across fresh core.wasm runs')

  const mid = runA.samples.find((s) => s.f === 30) // 0.50 s
  const end = runA.samples.find((s) => s.f === 90) // 1.50 s
  assert.ok(
    mid.pressure[runA.flIdx] > 0.15 && mid.pressure[runA.flIdx] < 0.70,
    `FL pressure bleeds progressively over 0.6-1.2 s (at 0.50 s: ${mid.pressure[runA.flIdx].toFixed(3)})`,
  )
  assert.equal(end.pressure[runA.flIdx], 0, 'FL tire reaches pressure 0.0 once fully deflated')
  for (let i = 0; i < 4; i++) {
    if (i !== runA.flIdx) assert.equal(end.pressure[i], 1, `untouched wheel ${i} stays at pressure 1.0`)
  }

  const flDrop = runA.beforeHubFL[1] - runA.afterHubFL[1]
  const tiltDiff = runA.afterHubFR[1] - runA.afterHubFL[1]
  assert.ok(
    flDrop >= 0.72 && flDrop <= 1.15,
    `flat FL corner ride height drops ~8-10 cm (drop=${flDrop.toFixed(3)} cells)`,
  )
  assert.ok(
    tiltDiff >= 0.45,
    `car visibly tilts toward flat FL corner (FR_y=${runA.afterHubFR[1].toFixed(3)} > FL_y=${runA.afterHubFL[1].toFixed(3)}, diff=${tiltDiff.toFixed(3)} cells)`,
  )
  console.log(`  ok   deterministic progressive deflation (0.50s p=${mid.pressure[runA.flIdx].toFixed(3)} -> 0.0) & corner drop/tilt (${flDrop.toFixed(2)} cells)`)
}

// ── 3. Handling: throttle pull, brake pull, rolling drag, lateral grip & shredding ──
{
  const flIdx = findCornerFoot(SALOON.motor, 0)

  // 3a. Straight throttle: intact vs flat FL
  const labIntact = createLab(wasmModule, WIDE_PAD)
  const idIntact = spawnCar(labIntact, SALOON, [600, PAD_Y + 4, 4500])
  const z0Intact = labIntact.get(idIntact).pos[2]
  const x0Intact = labIntact.get(idIntact).pos[0]

  const labFlat = createLab(wasmModule, WIDE_PAD)
  const idFlat = spawnCar(labFlat, SALOON, [600, PAD_Y + 4, 4500])
  assert.equal(labFlat.core.living_puncture_tire(idFlat, flIdx), 1)
  labFlat.settle(idFlat, 1.3)
  assert.equal(readPhys(labFlat.core, idFlat).tire_pressure[flIdx], 0, 'FL is flat before drive test')
  const z0Flat = labFlat.get(idFlat).pos[2]
  const x0Flat = labFlat.get(idFlat).pos[0]

  for (let f = 0; f < 150; f++) {
    labIntact.step(idIntact, 1, 0)
    labFlat.step(idFlat, 1, 0)
  }
  const intactZ = labIntact.get(idIntact).pos[2] - z0Intact
  const flatZ = labFlat.get(idFlat).pos[2] - z0Flat
  const intactDist = labIntact.get(idIntact).pos[0] - x0Intact
  const flatDist = labFlat.get(idFlat).pos[0] - x0Flat
  assert.ok(Math.abs(intactZ) < 2.0, `intact car tracks straight under throttle (dz=${intactZ.toFixed(2)})`)
  assert.ok(flatZ < -8.0, `flat FL car pulls asymmetrically left (-z) under throttle (dz=${flatZ.toFixed(2)})`)
  assert.ok(flatDist < intactDist - 12.0, `flat FL rolling resistance slows acceleration (${flatDist.toFixed(1)} < ${intactDist.toFixed(1)})`)

  // 3b. Hard braking pull: accelerate identically to ~65 km/h, then compare straight braking intact vs flat FL.
  const runBrake = (punctureFl) => {
    const lab = createLab(wasmModule, WIDE_PAD)
    const id = spawnCar(lab, SALOON, [600, PAD_Y + 4, 4500])
    for (let f = 0; f < 110; f++) lab.step(id, 1, 0)
    if (punctureFl) {
      const phys = readPhys(lab.core, id)
      phys.tire_pressure[flIdx] = 0
      phys.tire_punctured |= 1 << flIdx
      writePhys(lab.core, id, phys)
    }
    const zStart = lab.get(id).pos[2]
    for (let f = 0; f < 75; f++) lab.step(id, -1, 0)
    return lab.get(id).pos[2] - zStart
  }
  const brakeIntactZ = runBrake(false)
  const brakeFlatZ = runBrake(true)
  assert.ok(Math.abs(brakeIntactZ) < 1.5, `intact car brakes straight (dz=${brakeIntactZ.toFixed(2)})`)
  assert.ok(brakeFlatZ < -2.5, `flat FL pulls asymmetrically left (-z) under hard braking (dz=${brakeFlatZ.toFixed(2)})`)

  // 3c. Lateral cornering grip & opposite-lock control at 50 km/h and 80 km/h:
  //     (i) Single-corner FL flat/shredded across all 5 launch cars: opposite lock (+0.9 right) NEVER reverses
  //         steering (positive yawDeg > 8°/s at both 50 and 80 km/h) while clearly degrading cornering vs intact.
  //     (ii) Symmetric front-axle cornering grip cleanly isolates bare-rim traction loss: intact > flat > shredded!
  const runCornerAtSpeed = (carDef, targetKmh, mode, bothFront = false) => {
    const cFlIdx = findCornerFoot(carDef.motor, 0)
    const cFrIdx = findCornerFoot(carDef.motor, 1)
    const lab = createLab(wasmModule, WIDE_PAD)
    const id = spawnCar(lab, carDef, [600, PAD_Y + 4, 4500])
    for (let f = 0; f < 220; f++) {
      const st = lab.step(id, 1.0, 0)
      if (st.speed * KMH >= targetKmh) break
    }
    if (mode !== 'intact') {
      const phys = readPhys(lab.core, id)
      const targets = bothFront ? [cFlIdx, cFrIdx] : [cFlIdx]
      for (const ti of targets) {
        phys.tire_pressure[ti] = 0
        phys.tire_punctured |= 1 << ti
        if (mode === 'shredded') phys.tire_shredded |= 1 << ti
      }
      writePhys(lab.core, id, phys)
    }
    let sumLatAccel = 0
    let sumYaw = 0
    let count = 0
    for (let f = 0; f < 75; f++) {
      const st = lab.step(id, 0.55, 0.9)
      if (f >= 20) {
        sumLatAccel += st.speed * st.yawRate
        sumYaw += st.yawRate
        count++
      }
    }
    return { lat: sumLatAccel / Math.max(1, count), yawDeg: (sumYaw / Math.max(1, count)) * (180 / Math.PI) }
  }
  for (const modelId of LAUNCH) {
    const carDef = loadCar(modelId)
    for (const targetKmh of [50, 80]) {
      const cInt = runCornerAtSpeed(carDef, targetKmh, 'intact', false)
      const cFlat = runCornerAtSpeed(carDef, targetKmh, 'flat', false)
      const cShred = runCornerAtSpeed(carDef, targetKmh, 'shredded', false)
      assert.ok(
        cFlat.yawDeg > 8 && cShred.yawDeg > 8,
        `${modelId} ${targetKmh} km/h opposite lock stays positive (flat=${cFlat.yawDeg.toFixed(1)}°/s, shredded=${cShred.yawDeg.toFixed(1)}°/s)`,
      )
      assert.ok(
        cFlat.lat < cInt.lat * 0.75 && cShred.lat < cInt.lat * 0.78,
        `${modelId} ${targetKmh} km/h flat/shred FL reduces cornering vs intact (${cInt.lat.toFixed(1)} -> ${cFlat.lat.toFixed(1)} / ${cShred.lat.toFixed(1)})`,
      )
    }
  }
  const axleIntact = runCornerAtSpeed(SALOON, 60, 'intact', true)
  const axleFlat = runCornerAtSpeed(SALOON, 60, 'flat', true)
  const axleShred = runCornerAtSpeed(SALOON, 60, 'shredded', true)
  assert.ok(
    axleIntact.lat > axleFlat.lat + 25 && axleFlat.lat > axleShred.lat + 10 && axleShred.lat > 0,
    `front-axle bare-rim traction degrades intact (${axleIntact.lat.toFixed(1)}) > flat (${axleFlat.lat.toFixed(1)}) > shredded (${axleShred.lat.toFixed(1)})`,
  )
  const latIntact = axleIntact.lat
  const latFlat = axleFlat.lat
  const latShred = axleShred.lat

  // 3d. Tire shredding: slow limping (< 30 km/h) does NOT shred; sustained fast flat driving shreds ONLY FL & emits SCRAPE.
  const labSlow = createLab(wasmModule, WIDE_PAD)
  const idSlow = spawnCar(labSlow, SALOON, [600, PAD_Y + 4, 4500])
  assert.equal(labSlow.core.living_puncture_tire(idSlow, flIdx), 1)
  labSlow.settle(idSlow, 1.3)
  for (let f = 0; f < 300; f++) {
    const st = labSlow.get(idSlow)
    const go = st.speed * KMH < 20 ? 0.32 : 0.05
    labSlow.step(idSlow, go, 0.2)
  }
  assert.equal(readPhys(labSlow.core, idSlow).tire_shredded, 0, 'slow limping (< 30 km/h) on flat tire does not shred rubber')

  const labFast = createLab(wasmModule, WIDE_PAD)
  const idFast = spawnCar(labFast, SALOON, [2000, PAD_Y + 4, 4500])
  assert.equal(labFast.core.living_puncture_tire(idFast, flIdx), 1)
  labFast.settle(idFast, 1.3)
  const spFast = labFast.spec(idFast)
  const flatHubY = hubWorldOf(labFast.get(idFast), spFast, SALOON.motor.feet[flIdx])[1]

  let shreddedAtFrame = -1
  let sawScrapeTelemetry = false
  for (let f = 1; f <= 480; f++) {
    // Countersteer slightly right to keep the car tracking across the wide pad while driving hard on flat FL.
    labFast.drive(idFast, 1.0, 0.25)
    const count = labFast.core.bodies_advance(DT)
    const words = new Uint32Array(labFast.core.memory.buffer, labFast.core.bodies_words(), count).slice()
    const told = readTold(words)
    if (shreddedAtFrame < 0 && f % 10 === 0) {
      if ((readPhys(labFast.core, idFast).tire_shredded & (1 << flIdx)) !== 0) shreddedAtFrame = f
    }
    if (shreddedAtFrame >= 0 && told.scrapes.some((s) => s.id === idFast && s.drag > 0)) {
      sawScrapeTelemetry = true
    }
  }
  const fastPhys = readPhys(labFast.core, idFast)
  assert.equal(fastPhys.tire_shredded, 1 << flIdx, `sustained high-speed flat driving shredded ONLY FL (frame=${shreddedAtFrame})`)
  assert.ok(shreddedAtFrame >= 240 && shreddedAtFrame <= 460, `shredding occurred after ~4-6 s at speed (frame=${shreddedAtFrame})`)
  assert.ok(sawScrapeTelemetry, 'shredded bare rim rolling at speed emitted SCRAPE wire telemetry')

  // Brake the shredded car cleanly to a standstill and verify bare-rim extra ~2 cm drop vs flat.
  for (let f = 0; f < 240; f++) {
    const st = labFast.step(idFast, -1, 0)
    if (st.speed < 2) break
  }
  labFast.settle(idFast, 1.2)
  assert.ok(Math.abs(labFast.get(idFast).speed) < 2, `shredded car stopped cleanly (speed=${labFast.get(idFast).speed.toFixed(2)})`)
  const shredHubY = hubWorldOf(labFast.get(idFast), spFast, SALOON.motor.feet[flIdx])[1]
  assert.ok(
    shredHubY < flatHubY - 0.10,
    `shredded bare rim sits lower than flat tire (shredY=${shredHubY.toFixed(3)} < flatY=${flatHubY.toFixed(3)}, diff=${(flatHubY - shredHubY).toFixed(3)})`,
  )
  assert.equal(labFast.core.living_puncture_tire(idFast, flIdx), 0, 'shredded bare rim rejects repeat puncture')
  console.log(`  ok   handling (throttle dz=${flatZ.toFixed(1)}, brake dz=${brakeFlatZ.toFixed(1)}, lat ${latIntact.toFixed(1)}>${latFlat.toFixed(1)}>${latShred.toFixed(1)} cells/s²) & shredding (frame=${shreddedAtFrame}, SCRAPE emitted)`)
}

// ── 4. GPU scalar packing, visual state, partMask & bare-rim sparks ──────────
{
  // Rear-first `[RL, RR, FL, FR]` -> canonical `[FL, FR, RL, RR]` at `SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET`.
  const poseBuf = new Float32Array(SCULPTED_POSE_LAYOUT.TOTAL_WORDS * 2)
  const base = SCULPTED_POSE_LAYOUT.TOTAL_WORDS
  const rearPressures = [1.0, 0.4, 0.0, 0.0] // RL=intact, RR=0.4 (0.6 deflated), FL=flat, FR=shredded
  const rearShredded = 1 << 3 // foot 3 = FR in rear-first layout
  const packed = packTireDamageScalars(poseBuf, base, rearPressures, rearShredded, REAR_FIRST_CAR.motor.feet, REAR_FIRST_CAR.motor.front)
  const off = base + SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET
  assert.deepEqual(
    [poseBuf[off], poseBuf[off + 1], poseBuf[off + 2], poseBuf[off + 3]].map((v) => +v.toFixed(3)),
    [TIRE_SCALAR_FLAT, TIRE_SCALAR_SHREDDED, 0, 0.6],
    'packTireDamageScalars maps rear-first [RL,RR,FL,FR] into canonical [FL,FR,RL,RR] at TIRE_DAMAGE_OFFSET',
  )
  assert.deepEqual(packed.map((v) => +v.toFixed(3)), [1, 2, 0, 0.6])
  assert.equal(
    tireFootMaskToCornerMask(1 << 2, REAR_FIRST_CAR.motor.feet, REAR_FIRST_CAR.motor.front),
    1 << 0,
    'tireFootMaskToCornerMask maps rear-first FL bit (1<<2) to canonical FL bit (1<<0)',
  )

  // Visual state progression: intact -> deflating -> flat -> shredded.
  const visIntact = computeTireVisualState(1.0, false, 1.2)
  const visHalf = computeTireVisualState(0.5, false, Math.PI / 2)
  const visFlat = computeTireVisualState(0.0, false, Math.PI / 2)
  const visShred = computeTireVisualState(0.0, true, Math.PI / 2)
  assert.equal(visIntact.damageScalar, 0)
  assert.equal(visIntact.contactSquash, 0)
  assert.equal(visIntact.sidewallBulge, 0)
  assert.equal(visIntact.hubDropCells, 0)
  assert.equal(visIntact.wobbleOffset, 0)
  assert.equal(visIntact.hideTireMesh, false)

  assert.ok(visHalf.damageScalar > 0.49 && visHalf.damageScalar < 0.51 && !visHalf.hideTireMesh)
  assert.ok(visHalf.contactSquash > 0 && visHalf.contactSquash < visFlat.contactSquash)
  assert.ok(visHalf.sidewallBulge > 0 && visHalf.sidewallBulge < visFlat.sidewallBulge)

  assert.equal(visFlat.damageScalar, TIRE_SCALAR_FLAT)
  assert.equal(visFlat.hideTireMesh, false)
  assert.ok(visFlat.contactSquash > 0.30 && visFlat.sidewallBulge > 0.24)
  assert.ok(Math.abs(visFlat.hubDropCells - TIRE_VISUAL_FLAT_DROP_CELLS) < 1e-6)
  assert.ok(visFlat.wobbleOffset > 0.05, 'flat tire produces roll-coupled wobble')

  assert.equal(visShred.damageScalar, TIRE_SCALAR_SHREDDED)
  assert.equal(visShred.hideTireMesh, true, 'shredded tire sets hideTireMesh=true so *_Tire hides while *_Forging stays visible')
  assert.equal(visShred.contactSquash, 0)
  assert.equal(visShred.sidewallBulge, 0)
  assert.ok(Math.abs(visShred.hubDropCells - (TIRE_VISUAL_FLAT_DROP_CELLS + TIRE_VISUAL_SHRED_EXTRA_DROP_CELLS)) < 1e-6)

  // PartMask hides ONLY `TIRE_FL` while preserving `WHEEL_FL` (`*_Forging`) and all other tires/rims.
  const allParts = 0xffffffff >>> 0
  const masked = applyShreddedTiresToPartMask(allParts, 1 << 0)
  assert.equal(masked & (1 << SCULPTED_PART_ID.TIRE_FL), 0, 'shredded FL clears SCULPTED_PART_ID.TIRE_FL')
  assert.notEqual(masked & (1 << SCULPTED_PART_ID.WHEEL_FL), 0, 'shredded FL keeps bare forged rim SCULPTED_PART_ID.WHEEL_FL visible')
  assert.notEqual(masked & (1 << SCULPTED_PART_ID.TIRE_FR), 0, 'untouched TIRE_FR stays visible')
  assert.notEqual(masked & (1 << SCULPTED_PART_ID.TIRE_RL), 0, 'untouched TIRE_RL stays visible')
  assert.notEqual(masked & (1 << SCULPTED_PART_ID.TIRE_RR), 0, 'untouched TIRE_RR stays visible')

  // Bare-rim spark & metallic scrape evaluator: active while moving, strictly 0 sparks when stopped!
  const sparkCar = {
    pos: [100, 2405, 200],
    rot: [0, 0, 0, 1],
    com: [21, 5, 9],
    front: REAR_FIRST_CAR.motor.front,
    feet: REAR_FIRST_CAR.motor.feet,
  }
  const flBitRear = 1 << 2
  const sparksMoving = computeRimSparkState(sparkCar, flBitRear, 48)
  assert.equal(sparksMoving.active, true, 'bare-rim sparks active while moving at 48 km/h')
  assert.ok(sparksMoving.scrapeIntensity > 0.4, `scrapeIntensity=${sparksMoving.scrapeIntensity.toFixed(2)}`)
  assert.ok(sparksMoving.scrapePitch > 0.9, `scrapePitch=${sparksMoving.scrapePitch.toFixed(2)}`)
  assert.equal(sparksMoving.corners.length, 1)
  assert.equal(sparksMoving.corners[0].cornerName, 'FL')
  assert.ok(sparksMoving.corners[0].sparkCount >= 3, 'emits spark shower while moving')
  assert.ok(sparksMoving.corners[0].sparkDir[0] < -0.5 && sparksMoving.corners[0].sparkDir[1] > 0.1, 'sparks trail backward & upward')

  const sparksStopped = computeRimSparkState(sparkCar, flBitRear, 0)
  assert.equal(sparksStopped.active, false, 'bare-rim sparks inactive when stopped (0 km/h)')
  assert.equal(sparksStopped.scrapeIntensity, 0)
  assert.equal(sparksStopped.corners.length, 0, '0 sparks emitted when stopped')

  const sparksSlow = computeRimSparkState(sparkCar, flBitRear, 4)
  assert.equal(sparksSlow.active, false, '0 sparks emitted below rim-spark threshold')
  assert.equal(sparksSlow.corners.length, 0)

  const sparksIntact = computeRimSparkState(sparkCar, 0, 90)
  assert.equal(sparksIntact.active, false, '0 sparks when no tire is shredded')
  console.log('  ok   GPU scalar packing, TireVisualState, TIRE_* vs WHEEL_* partMask, and bare-rim spark state')
}

// ── 5. Audio patches (`WORLD.tireDeflate`, `WORLD.rimScrape`) & sound hooks ──
{
  for (const name of ['tireDeflate', 'rimScrape']) {
    const p = WORLD[name]
    assert.ok(p, `WORLD.${name} exists`)
    const checked = patch(JSON.parse(JSON.stringify(p)))
    assert.ok(!('refused' in checked), `WORLD.${name} passes strict patch() validation`)
    assert.ok(cueOf(p), `WORLD.${name} has a registered cueOf() ID`)

    const sr = 48000
    const s = new Synth(sr)
    s.define(1, compile(p))
    s.set(SET.roomGain, 0)
    const holdDur = p.how === 'rubbed' ? 0.35 : 0
    s.notes([0, 1, 0, 1, 0.88, holdDur, 0.72, 0.72, 0, 0, BUS.world, 0])
    const l = new Float32Array(sr)
    const r = new Float32Array(sr)
    s.render(l, r)
    let peak = 0
    for (let i = 0; i < l.length; i++) {
      assert.ok(Number.isFinite(l[i]) && Number.isFinite(r[i]), `WORLD.${name} renders finite samples`)
      peak = Math.max(peak, Math.abs(l[i]), Math.abs(r[i]))
    }
    const level = ears.rms(l, 0, Math.round(0.45 * sr))
    assert.ok(level > 0.004 && peak <= CEILING + 1e-6 && s.stats.reset === 0, `WORLD.${name} peak=${peak.toFixed(3)} rms=${level.toFixed(4)}`)
  }

  const played = []
  let nowSec = 10
  const fakeVoice = {
    context: { get currentTime() { return nowSec } },
    play(p, how) { played.push({ p, how }); return true },
    hold: () => 0,
    release() {},
    glide() {},
    place: () => 0,
    set() {},
    hear: () => ({ gain: 1, pan: 0, lp: 20000, late: 0, far: 2 }),
    listen() {},
    flush() {},
    forget() {},
    hush() {},
    running: true,
    told: null,
    spent: 0,
    out: null,
  }
  const cSnd = combatSound(fakeVoice, { jitter: false })
  assert.equal(cSnd.tireDeflate({ at: [10, 20, 30], force: 0.9 }), true)
  assert.equal(cSnd.rimScrape({ at: [10, 20, 30], intensity: 0.8, pitch: 1.1 }), true)
  assert.equal(cSnd.rimScrape({ at: [10, 20, 30], intensity: 0 }), false, 'zero-intensity rimScrape does not play')

  const sceneStub = { ground: () => 0, paving: () => 6, rain: () => 0, under: () => false, flames: () => new Float32Array(0), bodies: () => 0, hour: () => 12, making: () => false, kind: () => 0 }
  const hWorld = hearing(fakeVoice, sceneStub, { music: false })
  const countBefore = played.length
  hWorld.tireDeflate([10, 20, 30], 0.85)
  hWorld.rimScrape(42, [10, 20, 30], 0.75, 1.15)
  hWorld.rimScrape(42, [10, 20, 30], 0.75, 1.15) // throttled by cooldown
  nowSec += 0.4
  hWorld.rimScrape(42, [10, 20, 30], 0.75, 1.15) // allowed after cooldown
  const worldPlays = played.slice(countBefore)
  assert.equal(worldPlays.filter((x) => x.p === WORLD.tireDeflate).length, 1, 'hearing.tireDeflate played WORLD.tireDeflate')
  assert.equal(worldPlays.filter((x) => x.p === WORLD.rimScrape).length, 2, 'hearing.rimScrape throttles with cooldown')
  console.log('  ok   WORLD.tireDeflate & WORLD.rimScrape DSP synthesis, combatSound & hearing hooks')
}

// ── 6. Durable damage snapshot round-trip & living_repair ────────────────────
{
  const labA = createLab(wasmModule, WIDE_PAD)
  const idA = spawnCar(labA, SALOON, [600, PAD_Y + 4, 4500])
  const want = {
    wear: 0.28,
    wrecked: false,
    carved: false,
    hurt: false,
    detached_wheels: 0,
    carved_wheels: 0,
    detached_panels: 0,
    wheel_health: [0.85, 1.0, 0.9, 1.0],
    panel_health: [1, 1, 1, 1, 1, 1],
    hull_crush: [0.2, 0, 0, 0.5, 0, 0],
    tire_pressure: [0.0, 0.42, 1.0, 0.0],
    tire_punctured: 0b1011,
    tire_shredded: 0b1000,
  }
  writePhys(labA.core, idA, want)
  const physA = readPhys(labA.core, idA)

  const snap = damageOf({
    ...freshDamageSnapshot(7),
    wear: physA.wear,
    wheel_health: physA.wheel_health,
    panel_health: physA.panel_health,
    hull_crush: physA.hull_crush,
    tire_pressure: physA.tire_pressure,
    tire_punctured: physA.tire_punctured,
    tire_shredded: physA.tire_shredded,
  })
  assert.ok(snap, 'damageOf accepted valid tire damage snapshot')
  assert.deepEqual(snap.tire_pressure.map((v) => +v.toFixed(3)), [0, 0.42, 1, 0])
  assert.equal(snap.tire_punctured, 0b1011)
  assert.equal(snap.tire_shredded, 0b1000)

  // Validation rejects malformed tire fields and normalizes/clamps finite ranges & shredded invariants.
  assert.equal(damageOf({ ...snap, tire_pressure: [NaN, 1, 1, 1] }), null, 'NaN tire_pressure rejected')
  assert.equal(damageOf({ ...snap, tire_pressure: [1, 1, 1] }), null, 'short tire_pressure rejected')
  assert.equal(damageOf({ ...snap, tire_punctured: 256 }), null, 'out-of-range tire_punctured (>255) rejected')
  assert.equal(damageOf({ ...snap, tire_shredded: -1 }), null, 'negative tire_shredded rejected')
  const clampedSnap = damageOf({ ...snap, tire_pressure: [1.5, -0.2, 0.5, 0.9], tire_punctured: 0, tire_shredded: 0b1000 })
  assert.ok(clampedSnap, 'finite tire_pressure normalized cleanly')
  assert.deepEqual(clampedSnap.tire_pressure, [1, 0, 0.5, 0], 'tire_pressure clamps to [0,1] and forces shredded wheel to 0')
  assert.equal(clampedSnap.tire_punctured, 0b1000, 'shredded wheel forces punctured bit set')

  // Restore into a brand-new `core.wasm` instance and verify exact round-trip.
  const labB = createLab(wasmModule, WIDE_PAD)
  const idB = spawnCar(labB, SALOON, [600, PAD_Y + 4, 4500])
  writePhys(labB.core, idB, snap)
  const physB = readPhys(labB.core, idB)
  assert.deepEqual(physB.tire_pressure.map((v) => +v.toFixed(3)), [0, 0.42, 1, 0], 'restored tire_pressure exact match')
  assert.equal(physB.tire_punctured, 0b1011, 'restored tire_punctured exact match')
  assert.equal(physB.tire_shredded, 0b1000, 'restored tire_shredded exact match')

  // `living_repair` restores all 4 tires to `1.0` / intact!
  assert.equal(labB.core.living_repair(idB), 1, 'living_repair succeeded')
  const repaired = readPhys(labB.core, idB)
  assert.deepEqual(repaired.tire_pressure, [1, 1, 1, 1], 'living_repair restores all 4 tire pressures to 1.0')
  assert.equal(repaired.tire_punctured, 0, 'living_repair clears tire_punctured')
  assert.equal(repaired.tire_shredded, 0, 'living_repair clears tire_shredded')
  console.log('  ok   durable damage snapshot round-trip (pack/unpack/damageOf) & living_repair tire reset')
}

console.log('vehicle-damage-tires: ok')
