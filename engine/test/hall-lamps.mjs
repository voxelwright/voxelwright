#!/usr/bin/env node
// The page's half of the lights built into the halls and stairs of a building with rooms (#2580, page/hall-lamps.ts).
//
//   node engine/test/hall-lamps.mjs
//
// Which there are, and that one can be broken, is tested in core/src/bay/tests/occupied.rs.
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHallLamps } from '../page/hall-lamps.ts'

const PTR = 64
/** A core that tells `rows`, and counts how often it is asked. */
const fake = (rows) => {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const core = {
    memory, rows, asked: 0,
    bay_hall_lamps: () => {
      core.asked++
      new Float32Array(memory.buffer, PTR, core.rows.length * 7).set(core.rows.flat())
      return core.rows.length
    },
    bay_hall_lamps_ptr: () => PTR,
  }
  return core
}
const row = (x, whole = 1) => [x, 15.5, 0, 0, -1, 45, whole]
const frame = (lamps, core, now, { dark = 0, eye = [0, 17, -20] } = {}) => {
  const spots = []
  lamps.lights(core, { dark, eyeX: eye[0], eyeY: eye[1], eyeZ: eye[2], addSpot: (...a) => spots.push(a) }, now)
  return spots
}
/** Frames 16 ms apart, the last one's lights. */
const settle = (lamps, core, from, options) => {
  let spots = []
  for (let t = from; t <= from + 400; t += 16) spots = frame(lamps, core, t, options)
  return spots
}

test('a light shines by day, out of its wall only, and is stopped by others', () => {
  const [spot, ...more] = settle(createHallLamps(), fake([row(0)]), 1000)
  assert.equal(more.length, 0)
  const [x, y, z, dx, dy, dz, r, g, b, range, half, cosOuter, cosInner, , shadow] = spot
  assert.deepEqual([x, y, z, dx, dy, dz], [0, 15.5, 0, 0, 0, -1])
  assert.equal(range, 45)
  assert.ok(half < range && r > 1 && g > 1 && b > 1)
  assert.ok(cosOuter >= 0 && cosInner > cosOuter, 'nothing behind the wall it is in')
  assert.equal(shadow, 1)
})

test('one that is broken goes out over a moment, a cracked one is dimmer', () => {
  const lamps = createHallLamps(), core = fake([row(0), row(10)])
  const whole = settle(lamps, core, 1000)
  assert.equal(whole.length, 2)
  core.rows = [row(0, 0.5)]
  const during = frame(lamps, core, 1500)
  assert.equal(during.length, 2)
  assert.ok(during[1][6] < whole[1][6] && during[1][6] > 0)
  const after = settle(lamps, core, 1516)
  assert.equal(after.length, 1)
  assert.ok(Math.abs(after[0][6] / whole[0][6] - 0.5) < 1e-6)
})

test('the core is asked ten times a second, and at once after a jump', () => {
  const lamps = createHallLamps(), core = fake([row(0)])
  for (let t = 1000; t < 2000; t += 8) frame(lamps, core, t)
  assert.ok(core.asked <= 11, `asked ${core.asked} times`)
  const asked = core.asked
  core.rows = [row(500)]
  const spots = frame(lamps, core, 2000, { eye: [500, 17, -20] })
  assert.equal(core.asked, asked + 1)
  assert.deepEqual(spots.map((s) => s[0]), [500], 'the lights of the place left behind stayed on')
})

test('never more than eight, also while others go out', () => {
  const lamps = createHallLamps(), core = fake(Array.from({ length: 8 }, (_, i) => row(i)))
  settle(lamps, core, 1000)
  core.rows = Array.from({ length: 8 }, (_, i) => row(i + 20))
  for (let t = 1500; t < 2000; t += 16) assert.ok(frame(lamps, core, t).length <= 8)
})

test('an older core has none, and none is lit from afar', () => {
  assert.deepEqual(frame(createHallLamps(), {}, 1000), [])
  assert.deepEqual(settle(createHallLamps(), fake([row(0)]), 1000, { eye: [0, 17, -131] }), [])
})
