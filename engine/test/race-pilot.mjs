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

test('waits behind a stopped car for a few seconds, then backs off and tries again instead of waiting for good', () => {
  // (Gate 3, Columbus and Chestnut: the pilot stood 290 s behind a robotaxi that would not move.)
  const { at, step, status } = drive([car(5, 0, 0), car(12, -3), car(14, 3)], () => true)
  for (let i = 0; i < 100; i++) { step(); at[0] = 1000 }
  assert.equal(status().recoveries, 0, 'it waits at first')
  for (let i = 0; i < 300 && status().recoveries === 0; i++) { step(); at[0] = 1000 }
  assert.ok(status().recoveries >= 1, 'and after a while it backs off')
})
