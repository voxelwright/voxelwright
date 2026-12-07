// Run the same isolated page function as frame-pace, observing the keys the driver actually holds.
import assert from 'node:assert/strict'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { installRacePilot } from '../../scripts/race-pilot.mjs'

const car = (ahead, side, speed = 0) => ({
  x: 1000 + ahead * 10, y: 10, z: side * 10, v: speed * 10, heading: 0, long: 42, wide: 18,
})

function drive(vehicles, asphalt = () => false) {
  const held = new Set()
  let tick, now = 0
  const racing = { racingLine: () => [0, 0, 20000, 0], race: {
    course: { laps: 1, checkpoints: [], finish: { at: [2000, 0] } }, standings: () => [],
  }, state: 'racing' }
  const at = [0, 10, 0]
  const engine = {
    features: { get: () => racing },
    alive: { riding: {}, where: () => ({ at, front: [1, 0, 0] }), telemetry: { kmh: 72 } },
    street: { snapshot: () => vehicles }, top: (x, z) => asphalt(x, z) ? 6 : 7,
    input: { hold: (key, down) => down ? held.add(key) : held.delete(key) },
  }
  const page = { engine, performance: { now: () => now }, setInterval: fn => { tick = fn }, clearInterval() {} }
  assert.equal(runInNewContext(`(${installRacePilot})()`, page), null)
  function step() {
    now += 50
    tick()
    assert.equal(page.__racePilot.status().error, null)
  }
  // Approach at 20 m/s for one second before reaching the test position.
  for (let i = 20; i >= 0; i--) { at[0] = 1000 - i * 10; step() }
  return { held, at, step, status: page.__racePilot.status }
}

test('brakes and drops boost for a slower car 20 m ahead with both sides occupied', () => {
  const { held } = drive([car(20, 0, 3), car(12, -3), car(14, 3)], () => true)
  assert.ok(held.has('KeyS'))
  assert.ok(!held.has('ShiftLeft') && !held.has('KeyW'))
})

test('passes on the open left side without braking', () => {
  const { held, step, at } = drive([car(20, 0, 3), car(12, 3)], () => true)
  let left = false
  for (let i = 0; i < 5; i++) {
    at[0] += 10; step()
    left ||= held.has('KeyA')
    assert.ok(!held.has('KeyS'))
  }
  assert.ok(left)
})

test('keeps driving behind a faster car', () => {
  const { held } = drive([car(20, 0, 25)])
  assert.ok(held.has('KeyW') && !held.has('KeyS'))
})

test('keeps driving past a car 3 m off the line', () => {
  const { held } = drive([car(20, 3)])
  assert.ok(held.has('KeyW') && !held.has('KeyS'))
})

test('brakes when the open side runs onto the curb partway through the pass', () => {
  const { held } = drive([car(20, 0, 3), car(12, 3)], (x, z) => x < 1150 || z > -38)
  assert.ok(held.has('KeyS'))
})

test('reverses four metres with centred wheels before swinging free', () => {
  const { at, held, step, status } = drive([])
  for (let i = 0; i < 80 && status().recoveries === 0; i++) step()
  assert.equal(status().recoveries, 1)
  for (let i = 0; i < 4; i++) {
    step()
    assert.ok(held.has('KeyS') && !held.has('KeyW'))
    assert.ok(!held.has('KeyA') && !held.has('KeyD'))
    at[0] -= 10
  }
  step()
  assert.ok(held.has('KeyS') && (held.has('KeyA') || held.has('KeyD')))
})

test('waits behind a stopped car a while, then backs off it as from a wall', () => {
  // A stopped truck 5.5 m ahead (its tail 1 m off the car's nose) that never moves, the car stopped behind it.
  const { step, status } = drive([car(5.5, 0, 0)])
  for (let i = 0; i < 60; i++) step()
  assert.equal(status().recoveries, 0, 'three seconds behind it is waiting')
  for (let i = 0; i < 160 && status().recoveries === 0; i++) step()
  assert.equal(status().recoveries, 1, 'it backs off once it has waited six seconds and been stuck two')
})

// The corridor (#704, the Broadway Tunnel at 2,044 m): the line is the street graph's, and in the bore it is a chord
// that starts in the rock beyond one wall and crosses to the walkway's kerb on the other, where the race's pilot
// clipped it. A kinematic car at 60 km/h steered by the keys the pilot holds (D turns right, A left, at 0.9 radians a
// second) in a world of cells: a road at y 8, and, from the bore's axis (z = 0.17 x, 9.6 degrees off the grid), its
// wall 4 m left and its walkway's kerb (0.5 m) 2.5 m right. The line starts 1 m inside the wall, crosses the bore in
// 120 m and then holds 2 m right of the axis: the car's right side 0.5 m over the kerb.
const AXIS = 0.17, LEFT_WALL = -40, KERB = 25, HALF_WIDE = 10
function corridor(walls) {
  const held = new Set()
  let tick, now = 0
  const racing = { racingLine: () => walls ? [0, -50, 1200, 1200 * AXIS + 20, 40000, 40000 * AXIS + 20] : [0, 0, 40000, 0], wrecked: false, race: {
    course: { laps: 1, checkpoints: [], finish: { at: [4000, 0] } }, standings: () => [],
  }, state: 'racing' }
  const at = [0, 10, 0], car = { id: 7 }
  let heading = walls ? Math.atan(AXIS) : 0
  // The bore's wall stands 4.8 m to its flat ceiling's height and rock over it; the walkway is 0.5 m, 1.5 m wide, and
  // the bore's other wall beyond it.
  const kind = (x, y, z) => {
    if (y <= 8) return 1
    if (!walls) return 0
    const w = z - AXIS * x
    if (w < LEFT_WALL || w > KERB + 15) return y <= 120 ? 1 : 0
    return w > KERB && y <= 13 ? 1 : 0
  }
  const engine = {
    features: { get: () => racing }, kind,
    alive: { riding: car, where: () => ({ at, front: [Math.cos(heading), 0, Math.sin(heading)] }), telemetry: { kmh: 60 }, struck: [] },
    street: { snapshot: () => [] }, top: () => 6,
    input: { hold: (key, down) => down ? held.add(key) : held.delete(key) },
  }
  const page = { engine, performance: { now: () => now }, setInterval: (fn) => { tick = fn }, clearInterval() {}, WeakSet }
  assert.equal(runInNewContext(`(${installRacePilot})()`, page), null)
  // From x 20 m to 240 m: the least room either side had once the car was 20 m in (m), and where.
  let least = Infinity, where = 0
  for (let i = 0; i < 400 && at[0] < 2400; i++) {
    now += 50
    tick()
    assert.equal(page.__racePilot.status().error, null)
    heading += (held.has('KeyD') ? 0.9 : 0) * 0.05 - (held.has('KeyA') ? 0.9 : 0) * 0.05
    at[0] += Math.cos(heading) * 167 * 0.05; at[2] += Math.sin(heading) * 167 * 0.05
    const w = at[2] - AXIS * at[0], room = Math.min(w - HALF_WIDE - LEFT_WALL, KERB - HALF_WIDE - w) * Math.cos(Math.atan(AXIS)) / 10
    if (at[0] > 200 && room < least) { least = room; where = at[0] / 10 }
  }
  return { least, where, at, status: page.__racePilot.status }
}

test('through a bore its line crosses and hugs the kerb of, the pilot keeps 1 m or more from the wall and the walkway', () => {
  const { least, where, status } = corridor(true)
  console.log(`  least room ${least.toFixed(2)} m at x ${where.toFixed(0)} m`)
  assert.ok(least >= 1.0, `the least room either side was ${least.toFixed(2)} m, at x ${where.toFixed(0)} m`)
  assert.ok(status().shiftedPct > 50 && status().maxShiftM > 1, `it moved its aim off the line: ${status().shiftedPct}% of the time, at most ${status().maxShiftM} m`)
})

test('on an open street the pilot drives its line as before', () => {
  const { at, status } = corridor(false)
  assert.ok(Math.abs(at[2]) < 10, `1 m of its line after 240 m: ${(at[2] / 10).toFixed(2)} m off`)
  assert.equal(status().shiftedPct, 0)
})
