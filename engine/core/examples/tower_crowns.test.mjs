import assert from 'node:assert/strict'
import test from 'node:test'
import { refuse, score, shape } from './tower_crowns.mjs'

const OFF = -1e6
const grid = (w, h, f) => ({ w, h, g: Array.from({ length: w * h }, (_, i) => f(i % w, Math.floor(i / w))) })

test('a slope drawn as a plane is clean, and one drawn in steps or in the wrong place is not', () => {
  const slope = grid(12, 12, x => 500 + 3 * x), all = shape(slope, slope)
  assert.equal(all.clean, all.straight)
  assert.equal(all.straight, 2 * 10 * 12)
  // Every column still reads as level, and so do the four treads of each row.
  assert.equal(shape(slope, grid(12, 12, x => 500 + 9 * Math.floor(x / 3))).clean, 10 * 12 + 4 * 12)
  assert.equal(shape(slope, grid(12, 12, x => 520 + 3 * x)).clean, 0)
})

test('samples never pair up across a row end or a gap', () => {
  assert.equal(shape(grid(2, 2, () => 500), grid(2, 2, () => 500)).straight, 0)
  const gap = grid(5, 1, x => x === 2 ? OFF : 500)
  assert.equal(shape(gap, gap).straight, 0)
})

test('a tall step that is smoothed over is lost', () => {
  const step = grid(10, 10, x => x < 5 ? 500 : 900)
  const { steps, kept } = shape(step, step)
  assert.ok(steps > 0 && kept === steps)
  assert.equal(shape(step, grid(10, 10, () => 700)).kept, 0)
  assert.equal(shape(step, grid(10, 10, x => x < 5 ? 900 : 500)).kept, 0)
})

test('a slope drawn level is flattened even where every sample stays within a metre', () => {
  const slope = grid(12, 12, x => 500 + 1.5 * x), all = shape(slope, slope)
  assert.ok(all.pitched > 0 && all.leant === all.pitched)
  assert.deepEqual([shape(slope, grid(12, 12, () => 508))].map(s => [s.pitched, s.leant]), [[all.pitched, 0]])
})

const row = () => {
  const raw = { abs: 1800, far: 5, clean: 300, kept: 40, leant: 98 }
  const fit = { abs: 2000, close: 360, far: 5, moved: 0, straight: 600, clean: 540, steps: 50, kept: 45, pitched: 100, leant: 95, above40: 200, common40: 198 }
  return { samples: 400, above40: 200, raw, current: raw, stable: 3, loose: 0, wild: 0, rims: 0, gone: 2, fit, check: [40, 90, 110, 36, 35, 0] }
}

test('each limit refuses on its own', () => {
  assert.equal(refuse(row()), null)
  for (const [change, why] of [[{ stable: 1 }, /hidden/], [{ check: [40, 90, 110, 36, 20, 5] }, /hidden/], [{ loose: 21 }, /unsupported/],
    [{ wild: 5 }, /leaves/], [{ gone: 9 }, /flat part/], [{ current: { ...row().raw, clean: 520 } }, /no gain/]]) assert.match(refuse({ ...row(), ...change }), why)
  for (const [change, why] of [[{ close: 300 }, /78%/], [{ far: 13 }, /height error/], [{ abs: 4900 }, /height error/], [{ abs: 4700 }, /budget/],
    [{ moved: 1 }, /deck/], [{ kept: 35 }, /step/], [{ leant: 90 }, /slope/], [{ common40: 150 }, /40 m/]]) assert.match(refuse({ ...row(), fit: { ...row().fit, ...change } }), why)
})

test('a much closer fit may be as clean as the roof it replaces, a slightly closer one may not', () => {
  const current = { abs: 4000, far: 20, clean: 535, kept: 40, leant: 98 }
  assert.equal(refuse({ ...row(), raw: current, current }), null)
  assert.match(refuse({ ...row(), raw: current, current: { ...current, abs: 2200 } }), /no gain/)
})

test('a refused plan keeps its reason and the measures of the roof as it is', () => {
  const survey = Array(36).fill(500)
  const { reason, current, fit } = score({ survey, reason: 'too many surfaces' }, { w: 6, h: 6, raw: survey, current: survey }, 0)
  assert.equal(reason, 'too many surfaces')
  assert.equal(current.abs, 0)
  assert.equal(fit, undefined)
})
