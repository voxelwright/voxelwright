import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { bindUseButton, input } from '../../../engine/page/input.ts'
import { createAppHsm } from '../../../engine/runtime/app-hsm.ts'
import { read } from '../../../engine/page/told.ts'
import { localStrike, strikeEnabled } from '../../../games/voxels-world/places/sf/main/local-strike.ts'
import { MAT } from '../../../engine/page/ray-hit.ts'
import { poweredStrike, type Striker, type StrikeResult } from '../../combat/powered-strike.ts'
import { course, START } from './course.mjs'
import { rates, shots, strikeCourse } from './powered-strike.ts'

for (const fps of rates) for (const shot of shots) {
  test(`${shot} at ${fps} Hz`, () => {
    const { walls, events, travel, speed } = strikeCourse(shot, fps)
    assert.equal(events.length, walls.length)
    for (const [i, wall] of walls.entries()) {
      const event = events[i]
      if (shot === 'miss' || shot === 'cancel') {
        assert.equal(event.outcome, shot === 'miss' ? 'miss' : 'cancelled')
        assert.equal(wall.removed, 0)
      } else {
        assert.equal(event.outcome, 'hit')
        assert.equal(event.mode, shot === 'charge' || shot === 'tap' ? shot : 'sprint')
        assert.equal(event.cell[2], START[1] - wall.near - 1)
        assert.ok(event.distance > 0 && event.distance <= 8)
        assert.ok(Math.abs(event.travel + event.distance - wall.near) < 0.01)
        if (event.mode === 'sprint') assert.ok(event.t > 1.8 + i && event.speed >= 65)
        assert.ok(wall.removed > 0)
      }

      if (shot === 'charge' || shot === 'sprint' || (shot === 'chain' && i < 2)) {
        assert.ok(wall.removed >= 4 * 14 * 4, 'at least one body-sized opening')
        assert.equal(wall.deepest, wall.far - wall.near)
        assert.ok(wall.exit && wall.exit.t > event.t)
        assert.ok(wall.exit.speed >= (shot === 'charge' ? 30 : 65))
        if (shot !== 'charge') assert.ok(wall.minSpeed >= 55, 'no stop and restart')
        assert.equal(wall.airborne, 0)
        assert.ok(wall.deviation < 1, 'through the wall on foot, with no detour')
        assert.ok(travel > wall.far + 10)
      } else {
        assert.ok(wall.removed < 64, 'at most a small chip')
        assert.ok(wall.deepest < wall.far - wall.near, 'back face intact')
        assert.equal(wall.exit, null)
        assert.ok(travel >= wall.near - 3 && travel < wall.near)
        assert.ok(Math.abs(speed) < 1, 'stopped against the face')
      }
    }
  })
}

// Count the calls themselves. An identical duplicate blast can remove zero
// extra cells, so the offline wall measurements alone would miss a double hit.
function contactProbe() {
  const blasts: number[][] = []
  const step = poweredStrike({
    world_stops: (_x, _y, z) => Number(z === 0),
    world_kind: () => MAT.GLASS,
    bodies_blast(...args) { blasts.push(args); return 0 },
  })
  return { blasts, step }
}

// The face of voxel z=0 is at z=1. Running down -Z at 70 cells/s,
// the eight-cell ray first reaches it when the runner crosses z=9.
const schedules = [
  ...rates.map(rate => ({ name: `${rate} Hz`, steps: Array<number>(Math.ceil(0.16 * rate)).fill(1 / rate) })),
  { name: 'mixed steps across deadline', steps: [0.01, 0.06, 0.1] },
  { name: 'mixed steps ending at deadline', steps: [0.071, 0.089] },
]
for (const { name, steps } of schedules) {
  for (const [start, ms] of [[19.15, 145], [20.2, 160], [20.27, 161]] as const) {
    test(`wall enters reach at ${ms} ms (${name})`, () => {
      const { blasts, step } = contactProbe()
      const at = (t: number): Striker => ({ at: [0, 0, start - 70 * t], yaw: 0, speed: 70 })
      step(1 / 60, true, at(0))
      assert.equal(step(1 / 60, false, at(0)), null)
      const events: StrikeResult[] = []
      let t = 0
      for (const dt of steps) {
        t += dt
        const event = step(dt, false, at(t))
        if (event) events.push(event)
      }
      assert.equal(events.length, 1)
      const event = events[0]
      if (ms <= 160) {
        assert.equal(event.outcome, 'hit')
        assert.equal(event.mode, 'sprint')
        assert.ok(event.distance > 0 && event.distance <= 8)
        if (ms === 160) assert.ok(Math.abs(event.distance - 8) < 1e-9)
        assert.deepEqual(blasts, [[0, 11, 0, 5, -1, 0]])
      } else {
        assert.equal(event.outcome, 'miss')
        assert.equal(blasts.length, 0)
      }
      assert.equal(step(0.01, false, at(t + 0.01)), null, 'swing spent')
    })
  }
}

test('clip the last movement to the deadline even when the runner stops', () => {
  const { blasts, step } = contactProbe()
  const runner: Striker = { at: [0, 0, 11], yaw: 0, speed: 70 }
  step(0.1, true, runner)
  step(0.1, false, runner)
  assert.equal(step(0.1, false, runner), null)
  runner.at = [3, 2, 6]
  runner.speed = 0
  // Only 60% of this step belongs to the swing. Feet at [1.8, 1.2, 8].
  const event = step(0.1, false, runner)
  assert.ok(event?.outcome === 'hit')
  assert.equal(event.distance, 7)
  assert.deepEqual(blasts, [[1, 12, 0, 1, -1, 0]])
})

test('the closing step respects blocked movement, turns and cancellation', () => {
  for (const action of ['blocked', 'turned', 'cancelled', 'airborne']) {
    const { blasts, step } = contactProbe()
    const runner: Striker = { at: [0, 0, 10], yaw: 0, speed: 70 }
    step(0.1, true, runner)
    step(0.1, false, runner)
    assert.equal(step(0.1, false, runner), null)
    if (action !== 'blocked') runner.at = [0, 0, 7]
    if (action === 'turned') runner.yaw = Math.PI
    const event = step(0.1, false, action === 'airborne' ? null : runner, action === 'cancelled')
    assert.equal(event?.outcome, action === 'blocked' || action === 'turned' ? 'miss' : 'cancelled')
    assert.equal(step(0.01, false, { at: [0, 0, 7], yaw: 0, speed: 70 }), null)
    assert.equal(blasts.length, 0)
  }
})

test('sample position and direction during the swing, spend once across rate changes', () => {
  const { blasts, step } = contactProbe()
  const runner: Striker = { at: [0, 0, 9.1], yaw: 0, speed: 70 }
  step(1 / 30, true, runner)
  assert.equal(step(1 / 60, false, runner), null, 'just out of reach')
  runner.at = [2, 0, 8]
  runner.yaw = Math.PI
  assert.equal(step(1 / 120, false, runner), null, 'turned away')
  runner.yaw = 0
  assert.equal(step(1 / 30, false, runner)?.outcome, 'hit')
  for (const rate of rates) assert.equal(step(1 / rate, false, runner), null)
  assert.deepEqual(blasts, [[2, 11, 0, 5, -1, 0]])
})

test('losing footing cancels until a fresh press, glancing run only chips', () => {
  const { blasts, step } = contactProbe()
  const runner: Striker = { at: [0, 0, 3], yaw: Math.PI / 3, speed: 70 }
  step(0.1, true, runner)
  assert.equal(step(0.1, true, null)?.outcome, 'cancelled')
  step(0.1, true, runner)
  assert.equal(step(0.1, false, runner), null)
  assert.equal(blasts.length, 0)
  step(0.1, true, runner)
  assert.equal(step(0.1, false, runner)?.outcome, 'hit')
  assert.deepEqual(blasts, [[3, 11, 0, 1, -1, 0]])
})

test('only an explicit local solo SF opt-in offers the extra tool', () => {
  const on = new URLSearchParams('poweredStrike=1')
  assert.ok(strikeEnabled(on, 'sf', false, false))
  for (const flag of ['', 'poweredStrike=0', 'poweredStrike=true']) {
    assert.equal(strikeEnabled(new URLSearchParams(flag), 'sf', false, false), false)
  }
  assert.equal(strikeEnabled(on, undefined, false, false), false)
  assert.equal(strikeEnabled(on, 'sf', true, false), false)
  assert.equal(strikeEnabled(on, 'sf', false, true), false)
})

// Real press/release ownership, including the synthetic release when the
// tool wheel covers a mode. Only the DOM targets are stand-ins.
function controlsFor(t: TestContext) {
  const events = new EventTarget()
  const saved = { document: globalThis.document, addEventListener: globalThis.addEventListener }
  t.after(() => { Object.assign(globalThis, saved) })
  Object.assign(globalThis, {
    document: Object.assign(new EventTarget(), { documentElement: { dataset: {} } }),
    addEventListener: events.addEventListener.bind(events),
  })
  const controls = input(new EventTarget() as HTMLCanvasElement, { storage: null, hsm: createAppHsm({ host: null, attach: false }) })
  return { controls, events }
}

test('SF tap between replies and charge after the real walker sleeps', t => {
  const { controls, events } = controlsFor(t)
  const { me, core, put, step } = course({ fps: 60 })
  put([[-15, 0, 6, 15, 32, 10]], MAT.GLASS)
  const edits: unknown[] = []
  const tool = localStrike(controls, me, core, (...args) => edits.push(args), () => false)
  const walk = () => {
    step([])
    const { live } = read(new Uint32Array(core.memory.buffer, core.bodies_words(), core.bodies_said()))
    tool.step(core.bodies_count() ? core.bodies_last_steps() / 120 : core.bodies_last_dt(), live)
  }
  for (let i = 0; i < 150; i++) walk()
  assert.equal(core.bodies_count(), 0)
  assert.ok(typeof controls.press === 'function')
  assert.equal(controls.press(true), false)
  tool.pick(true)
  controls.press(false)
  controls.use()
  walk()
  assert.deepEqual(edits, [], 'equipping while held must not start a strike')
  assert.ok(controls.live('fighting'), 'gamepad routes held triggers to this mode')
  assert.ok(controls.press(true))
  controls.press(false)
  assert.ok(tool.wantsStep(), 'an idle mover needs a tick')
  walk()
  assert.equal(tool.wantsStep(), false)
  controls.press(true)
  for (let i = 0; i < 36; i++) walk()
  assert.equal(edits.length, 1, 'still held')
  controls.press(false)
  walk()
  walk()
  assert.ok(me.feet)
  const [x, y] = me.feet.at
  const cell = [Math.floor(x), Math.floor(y + 11), START[1] - 7]
  assert.deepEqual(edits, [[cell, 1, false], [cell, 5, false]])
  assert.equal(core.world_kind(...cell), MAT.GLASS, 'only the bridge may edit')
  // The use button translates both a release and a cancelled touch into
  // press(false). The interrupted gesture must never reach the wall.
  const button = new EventTarget()
  bindUseButton(button as Element, controls)
  button.dispatchEvent(new Event('pointerdown'))
  walk()
  events.dispatchEvent(new Event('pointercancel')) // window capture
  button.dispatchEvent(new Event('pointercancel'))
  walk()
  assert.equal(edits.length, 2)
  button.dispatchEvent(new Event('pointerdown'))
  button.dispatchEvent(new Event('pointerup'))
  walk()
  assert.equal(edits.length, 3)
})

test('SF uses the matching live speed and current feet, cancellation survives re-equipping', async t => {
  const { controls, events } = controlsFor(t)
  const { me } = course({ fps: 60 })
  const feet = { at: [0, 0, 11], yaw: 0, speed: 0 }
  const player = Object.create(me, { feet: { value: feet }, aloft: { value: false } })
  const edits: unknown[] = []
  let blocked = false
  const tool = localStrike(controls, player, {
    world_stops: (_x, _y, z) => Number(z === 0), world_kind: () => MAT.GLASS,
  }, (...args) => edits.push(args), () => blocked)
  const live = { id: me.id, speed: 70, feet: 1, aloft: false }
  const reply = (dt = 1 / 60) => tool.step(dt, [{ ...live, id: me.id + 1, speed: 0 }, live])
  controls.hold('KeyW', true)
  controls.hold('ShiftLeft', true)
  tool.pick(true)
  assert.ok(typeof controls.press === 'function')
  controls.press(true)
  controls.press(false)
  reply(0)
  reply()
  assert.equal(edits.length, 0)
  feet.at = [2, 1, 7]
  reply()
  assert.deepEqual(edits, [[[2, 12, 0], 5, false]])
  for (const stop of ['switch', 'air', 'blocked', 'reset', 'blur', 'gamepaddisconnected', 'wheel']) {
    controls.press(true)
    reply()
    if (stop === 'switch') { tool.pick(false); tool.pick(true); assert.ok(controls.held('KeyW') && controls.held('ShiftLeft')) }
    if (stop === 'air') { live.feet = 0; reply(); live.feet = 1 }
    if (stop === 'blocked') { blocked = true; reply(); blocked = false }
    if (stop === 'reset') tool.reset()
    if (stop === 'blur' || stop === 'gamepaddisconnected') events.dispatchEvent(new Event(stop))
    if (stop === 'wheel') { const close = controls.push({ name: 'choosing', solid: true }); await Promise.resolve(); close() }
    reply()
    controls.press(false)
    reply()
    assert.equal(edits.length, 1, stop)
  }
  feet.at = [2, 1, 14]
  controls.press(true)
  controls.press(false)
  reply()
  assert.ok(tool.wantsStep(), 'swing still open')
  tool.pick(false)
  tool.pick(true)
  feet.at = [2, 1, 7]
  reply()
  assert.equal(edits.length, 1, 'a cancelled swing cannot hit on return')
  feet.speed = 70
  live.speed = 0
  controls.press(true)
  controls.press(false)
  reply()
  assert.deepEqual(edits, [[[2, 12, 0], 5, false], [[2, 12, 0], 1, false]])
})
