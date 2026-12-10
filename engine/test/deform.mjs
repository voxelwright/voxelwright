// #37 / #584 / #1147: VehicleDeformation impact tracking, engine fire gating, reframe, and crash_field.rs invariants.
// Run: node engine/test/deform.mjs
import assert from 'node:assert/strict'
import {
  buildCrashField, clearVehicle, CRASH_IMPACT_FLOATS, crashPointCpu, ENGINE_FIRE, engineLevel,
  getVehicleDamage, NEAR_WRECK_WEAR, recordImpact, repairVehicle, showCrashGrid, VehicleDeformation,
} from '../page/crash-field.ts'

const near = (a, b, tolerance = 1e-5) => assert.ok(Math.abs(a - b) <= tolerance, `${a} != ${b} (+/- ${tolerance})`)
const vector = (a, b, tolerance) => a.forEach((v, i) => near(v, b[i], tolerance))
const body = { pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { com: [0, 0, 0], size: [80, 24, 40] }, front: 0 }
const cabin = { min: [20, 8, 8], max: [45, 32, 32] }
const hood = [68, 15, 20], normal = [0, 1, 0]
const tracker = new VehicleDeformation()

assert.equal(tracker.recordImpact(1, body, hood, normal, 17.99, 1e9, cabin), undefined)
const state = tracker.recordImpact(1, body, hood, normal, 65, 8000, cabin)
assert.equal(state.impactCount, 1)
vector([...state.impacts.slice(0, 3)], hood)
vector([...state.impacts.slice(3, 6)], [0, -1, 0])
assert.equal(tracker.recordImpact(1, body, [69, 15, 20], normal, 65, 8000, cabin), state)
assert.equal(state.impactCount, 2, 'repeated blows append to impacts without 6-slot merging')

// #704: Fire is a near-wreck state only: below it the engine steams, then smokes as wear grows, and repair puts it out.
{
  const race = new VehicleDeformation()
  let s
  for (let k = 0; k < 3; k++) s = race.recordImpact(9, body, [79, 12, 18 + 2 * k], [-1, 0, 0], 140, 16000, cabin)
  assert.ok(s.hoodDamage >= ENGINE_FIRE, `three hard nose hits saturate hoodDamage (${s.hoodDamage})`)
  const whole = engineLevel(s.hoodDamage, { wear: 0, wrecked: false }, s.health)
  const worn = engineLevel(s.hoodDamage, { wear: 0.4, wrecked: false }, s.health)
  assert.ok(whole >= 0.25 && whole < 0.52, `a whole chassis steams: ${whole}`)
  assert.ok(worn >= 0.52 && worn < ENGINE_FIRE, `a worn one smokes, not burns: ${worn}`)
  assert.ok(engineLevel(s.hoodDamage, { wear: NEAR_WRECK_WEAR, wrecked: false }, s.health) >= ENGINE_FIRE, 'near a wreck it burns')
  assert.ok(engineLevel(s.hoodDamage, { wear: 0.2, wrecked: true }, s.health) >= ENGINE_FIRE, 'a wrecked car (kept whole by a race) burns')
  for (const wear of [0, 0.25, 0.5, 0.7]) assert.ok(engineLevel(1, { wear, wrecked: false }, 0) < ENGINE_FIRE, `wear ${wear} never burns`)
  assert.ok(engineLevel(s.hoodDamage, undefined, s.health) >= ENGINE_FIRE, 'a parked car struck to nothing (no word from the core) still burns by its look')
  assert.ok(engineLevel(s.hoodDamage, undefined, 0.8) < ENGINE_FIRE, 'and does not while its look is mostly whole')
  race.repairVehicle(9)
  assert.equal(engineLevel(s.hoodDamage, { wear: 0.5, wrecked: false }, s.health), 0, 'a repair (a race reset) puts it out')
}

// Independent quaternion forward rotation, nonzero COM/translation, fine cell scale, non-unit quaternion normalization.
function rotate(q, p) {
  const norm = Math.hypot(...q), [x, y, z, w] = q.map(v => v / norm)
  return [
    (1 - 2*y*y - 2*z*z)*p[0] + (2*x*y - 2*z*w)*p[1] + (2*x*z + 2*y*w)*p[2],
    (2*x*y + 2*z*w)*p[0] + (1 - 2*x*x - 2*z*z)*p[1] + (2*y*z - 2*x*w)*p[2],
    (2*x*z - 2*y*w)*p[0] + (2*y*z + 2*x*w)*p[1] + (1 - 2*x*x - 2*y*y)*p[2],
  ]
}
for (const cell of [1, 0.25, 0.0625]) {
  const b = { ...body, pos: [53123, 48, -120], rot: [0.3, -0.7, 0.2, 0.6], cell, born: { ...body.born, com: [31, 9, 13] } }
  const hit = rotate(b.rot, hood.map((v, a) => (v - b.born.com[a]) * cell)).map((v, a) => v + b.pos[a])
  const s = tracker.recordImpact(10 + cell * 16, b, hit, rotate(b.rot, normal), 70, 12000, cabin)
  vector([...s.impacts.slice(0, 3)], hood, 1e-4)
  vector([...s.impacts.slice(3, 6)], [0, -1, 0], 1e-6)
}

// Malformed inputs are rejected without mutating state.
const snapshot = JSON.stringify(state)
for (const args of [
  [body, hood, normal, NaN, 1, cabin], [body, hood, normal, 80, -1, cabin],
  [{ ...body, cell: 0 }, hood, normal, 80, 1, cabin], [body, [NaN, 0, 0], normal, 80, 1, cabin],
  [body, hood, [0, 0, 0], 80, 1, cabin], [{ ...body, rot: [0, 0, 0, 0] }, hood, normal, 80, 1, cabin],
  [body, hood, normal, 80, 1, { min: [2, 0, 0], max: [1, 1, 1] }],
]) { assert.equal(tracker.recordImpact(1, ...args), state); assert.equal(JSON.stringify(state), snapshot) }

// Reframing moves impact coordinates, cabin, fineSize, and per cleanly into a cropped grid.
const cropTracker = new VehicleDeformation(), cropId = 1
const old = cropTracker.recordImpact(cropId, { ...body, cell: 0.25, born: { com: [0, 0, 0], size: [160, 48, 80] } }, [38, 6, 10], [1, 0, 0], 100, 8000, { min: [40, 16, 16], max: [90, 64, 64] })
const beforePt = [...old.impacts.slice(0, 3)]
cropTracker.reframeVehicle(cropId, 0.25, [-2, -1, -3])
cropTracker.reframeVehicle(cropId, 1, [-1, 0, -2])
const crop = v => v.map((value, a) => value * 0.25 + [-2, -1, -3][a] + [-1, 0, -2][a])
vector([...cropTracker.get(cropId).impacts.slice(0, 3)], crop(beforePt), 1e-4)

// Severity curves, progressive saturation, all four front axes and window zones.
const health = [], hoods = [], glass = []
for (const speed of [25, 40, 65, 100, 150]) {
  const s = tracker.recordImpact(200 + speed, body, hood, normal, speed, 8000, cabin)
  health.push(1 - s.health); hoods.push(s.hoodDamage); glass.push(Math.max(...s.glassCrack))
}
for (const list of [health, hoods, glass]) for (let i = 1; i < list.length; i++) assert.ok(list[i] >= list[i-1])
assert.ok(glass[0] === 0 && glass[4] > 0)
for (let front = 0; front < 4; front++) {
  const axis = front < 2 ? 0 : 2, sign = front % 2 === 0 ? 1 : -1
  const p = [40, 20, 20]; p[axis] = sign > 0 ? body.born.size[axis] : 0
  const s = tracker.recordImpact(400 + front, { ...body, front }, p, normal, 150, 8000, cabin)
  assert.ok(s.hoodDamage > 0 && s.glassCrack[0] > 0)
  const rear = [...p]; rear[axis] = sign > 0 ? 0 : body.born.size[axis]
  const r = tracker.recordImpact(410 + front, { ...body, front }, rear, normal, 150, 8000, cabin)
  assert.equal(r.hoodDamage, 0); assert.ok(r.glassCrack[1] > 0)
}
for (const [id, z, zone] of [[420, 0, 2], [421, 40, 3]]) {
  const s = tracker.recordImpact(id, body, [40, 20, z], normal, 150, 8000, cabin)
  assert.ok(s.glassCrack[zone] > 0)
}
for (let i = 0; i < 200; i++) tracker.recordImpact(1, body, hood, normal, 150, 1e6, cabin)
assert.equal(state.health, 0); assert.equal(state.hoodDamage, 1); assert.equal(state.scuff, 1)
assert.equal(state.glassCrack[0], 1)
assert.equal(state.impactCount, 202, 'impact list grows cleanly past 6/8/16/128 blows')
assert.ok(state.impacts.length >= state.impactCount * CRASH_IMPACT_FLOATS)

// Crash field builds from disjoint corner impacts and preserves survival box clearance.
const cornerBody = { ...body, cell: 0.25, born: { com: [0, 0, 0], size: [160, 48, 80] } }
const cornerCabin = { min: [44, 16, 16], max: [104, 48, 64] }
for (const hit of [[1, 4, 1], [39, 4, 1], [1, 4, 19], [39, 4, 19]]) tracker.recordImpact(640, cornerBody, hit, [hit[0] < 20 ? -1 : 1, 0, 0], 150, 1e6, cornerCabin)
const disconnected = tracker.get(640)
assert.equal(disconnected.impactCount, 4)
const builtCorners = buildCrashField(disconnected, false)
assert.ok(builtCorners, 'crash_field.rs builds grid for 4 corner impacts')
showCrashGrid(disconnected, builtCorners)
const flBent = crashPointCpu(disconnected, [156, 16, 4], [1, 0, 0]).pos
assert.ok(flBent[0] < 155, `front-left corner crushed inward (${flBent[0].toFixed(2)})`)
const cabCenter = [74, 30, 40]
assert.deepEqual(crashPointCpu(disconnected, cabCenter, [0, 1, 0]).pos, cabCenter, 'cabin interior stays completely still')

// Repair and clear reset state in place.
recordImpact(999, body, hood, normal, 80, 8000, cabin)
const repaired = getVehicleDamage(999)
repairVehicle(999)
assert.equal(getVehicleDamage(999), repaired)
assert.equal(repaired.health, 1)
assert.equal(repaired.impactCount, 0)
clearVehicle(999)
assert.equal(getVehicleDamage(999), undefined)

console.log('deform (crash-field.ts): transforms, impact growth, survival box, damage curves, engineLevel, repair, malformed input, reframe and crash_field.rs PASS')
