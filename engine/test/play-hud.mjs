// Exercise the HUD's clock and screen-space geometry without a browser or a live realm.
import assert from 'node:assert/strict'
import test from 'node:test'
import { formatQuickHour } from '../page/play-hud/quick-menu.ts'
import { bodyProjection, meets } from '../page/play-hud/layout.ts'

test('quick menu rounds to the closest minute and wraps across midnight', () => {
  for (const hour of [null, undefined, NaN, Infinity, -Infinity]) assert.equal(formatQuickHour(hour), '--:--')
  assert.equal(formatQuickHour(-0.25), '23:45')
  assert.equal(formatQuickHour(23.999), '00:00')
  assert.equal(formatQuickHour(33.08), '09:05')
})

test('a touching edge leaves the body clear, a fractional overlap does not', () => {
  const body = { left: 1, top: 2, right: 10, bottom: 20 }
  const key = { left: 10, top: 5, right: 16, bottom: 11 }
  assert.equal(meets(body, key), false)
  assert.equal(meets(key, body), false)
  assert.equal(meets(body, { ...key, left: 9.9 }), true)
})

test('body projection follows the current view, canopy and vehicle', () => {
  const me = { feet: { at: [10, 10, 1], yaw: 0 }, view: 'behind' }
  let vehicle = null
  const { body, parts } = bodyProjection({
    me, fine: 2, project: ([x, y, z]) => z < -10 ? null : [x, y], vehicle: () => vehicle,
  })
  assert.deepEqual(body(), { left: 14, top: 18, right: 26, bottom: 60 })
  me.aloft = true
  assert.deepEqual(body(), { left: 8, top: 14, right: 32, bottom: 60 })
  me.canopy = true
  assert.equal(parts().length, 6)
  me.scoped = true
  assert.equal(body(), null)
  me.scoped = false
  me.view = 'head'
  assert.deepEqual(parts(), [])
  vehicle = [[30, 8, 0], [15, 16, 0]]
  assert.deepEqual(body(), { left: 15, top: 8, right: 30, bottom: 16 })
  vehicle.push([15, 16, -11])
  assert.equal(body(), null)
})
