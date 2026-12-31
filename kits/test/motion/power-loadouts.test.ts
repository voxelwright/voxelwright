import assert from 'node:assert/strict'
import test from 'node:test'
import { read } from '../../../engine/page/told.ts'
import { MATERIALS } from '../../../engine/rules/blows.ts'
import { createChargedJump } from '../../characters/charged-jump.ts'
import { createPowerLoadouts } from '../../characters/power-loadouts.ts'
import { poweredStrike, type StrikeResult } from '../../combat/powered-strike.ts'
import { course, FLOOR, START } from './course.mjs'

const positions = [
  { name: 'Roof', bindings: { KeyF: 'jump' } },
  null,
  { name: 'Door', bindings: { KeyF: 'strike' } },
  { name: 'Both', bindings: { KeyF: 'strike', KeyG: 'jump' } },
] as const
const controls = () => createPowerLoadouts(positions, 0, () => {})
type Controls = ReturnType<typeof controls>

function choose(c: Controls, slot: number) {
  c.open()
  c.select(slot)
  c.confirm()
}

function tap(c: Controls, ms: number) {
  c.swap(true, ms)
  c.swap(false, ms + 1)
}

test('one mixed loadout works alone, with no fallback to an empty position', () => {
  const c = createPowerLoadouts([positions[3]], 0, () => {})
  tap(c, 0)
  c.key('KeyF', true)
  c.key('KeyG', true)
  assert.ok(c.held('jump') && c.held('strike'))
  assert.throws(() => createPowerLoadouts(positions, 1, () => {}), RangeError)
})

test('no previous is inert, rapid taps commit on release and keep positions', () => {
  const c = controls()
  tap(c, 0)
  assert.equal(c.active, 0)
  assert.equal(c.previous, null)
  choose(c, 2)
  c.swap(true, 10)
  assert.equal(c.active, 2)
  c.swap(false, 11)
  assert.equal(c.active, 0)
  tap(c, 12)
  assert.equal(c.active, 2)
  tap(c, 14)
  assert.equal(c.active, 0)
  assert.deepEqual(c.slots, positions)
})

test('hold previews a third choice, release equips it and tap returns to the last used', () => {
  const c = controls()
  choose(c, 2)
  c.swap(true, 0)
  c.swap(true, 179)
  assert.equal(c.selector, null)
  c.swap(true, 180)
  assert.equal(c.selector, 'hold')
  c.select(0)
  c.select(3)
  assert.equal(c.selected, 3)
  assert.equal(c.active, 2)
  c.swap(false, 200)
  assert.equal(c.selector, null)
  assert.equal(c.active, 3)
  assert.equal(c.previous, 2)
  tap(c, 201)
  assert.equal(c.active, 2)
  assert.equal(c.previous, 3)
})

test('cancel, empty, current and a hold between frames leave history alone', () => {
  const c = controls()
  function unchanged() {
    assert.equal(c.active, 2)
    assert.equal(c.previous, 0)
    assert.equal(c.selector, null)
    assert.equal(c.selected, null)
  }
  choose(c, 2)
  c.open()
  c.select(3)
  c.cancel()
  c.confirm()
  unchanged()
  choose(c, 2)
  unchanged()
  c.swap(true, 0)
  c.cancel()
  c.swap(false, 40)
  unchanged()
  c.swap(true, 50)
  c.swap(false, 300)
  unchanged()
  c.swap(true, 310)
  c.swap(true, 500)
  c.select(3)
  c.select(1)
  c.swap(false, 510)
  unchanged()
  c.swap(true, 520)
  c.swap(true, 720)
  c.select(3)
  c.cancel()
  c.swap(true, 730)
  c.swap(false, 740)
  unchanged()
  tap(c, 750)
  assert.equal(c.active, 0)
})

test('presses keep their owners through repeats, unbound slots and overlapping holds', () => {
  const c = controls()
  assert.equal(c.key('KeyF', true), 'jump')
  assert.equal(c.key('KeyG', true), null)
  choose(c, 3)
  assert.equal(c.key('KeyG', true), null)
  assert.equal(c.key('KeyG', false), null)
  assert.equal(c.key('KeyG', true), 'jump')
  assert.equal(c.key('KeyF', true), 'jump')
  assert.equal(c.key('KeyF', false), 'jump')
  assert.equal(c.key('KeyF', false), null)
  assert.ok(c.held('jump'))
  assert.equal(c.key('KeyF', true), 'strike')
  assert.ok(c.held('jump') && c.held('strike'))
  tap(c, 0)
  assert.equal(c.key('KeyG', false), 'jump')
  assert.equal(c.key('KeyF', false), 'strike')
  assert.ok(!c.held('jump') && !c.held('strike'))
})

// Jog to a glass wall beyond the landing. Step both actions every frame,
// even when one has no binding in the active loadout.
const wall = 190
function pad(fps: number) {
  const { me, core, put, step, heard } = course({ fps })
  const dt = 1 / fps, jump = createChargedJump(me), strike = poweredStrike(core)
  put([[-20, -130, -10, 20, 0, wall + 20]], MATERIALS.indexOf('rock'))
  put([[-24, 0, wall, 24, 32, wall + 4]], MATERIALS.indexOf('glass'))
  const launches: number[] = [], strikes: StrikeResult[] = []
  const c = createPowerLoadouts(positions, 0, () => {
    jump.cancel()
    const result = strike(dt, false, null, true)
    if (result) strikes.push(result)
  })
  let apex = 0
  function frames(count: number) {
    for (let i = 0; i < count; i++) {
      jump.step(c.held('jump'), dt, press => {
        if (press) launches.push(me.can.jump!)
        step(press ? ['KeyW', 'Space'] : ['KeyW'])
        return core.bodies_last_steps()
      })
      const told = read(new Uint32Array(core.memory.buffer, core.bodies_words(), core.bodies_said()))
      const live = told.live.find(body => body.id === me.id)
      assert.ok(live && me.feet)
      apex = Math.max(apex, me.feet.at[1] - FLOOR)
      const result = strike(dt, c.held('strike'), live.feet ? { ...me.feet, speed: live.speed } : null)
      if (result) strikes.push(result)
    }
  }
  frames(fps)
  return { c, frames, launches, strikes, core, me, heard, apex: () => apex }
}

for (const fps of [30, 60, 120]) test(`${fps} Hz • one charged launch across a swap, then a deliberate wall strike`, () => {
  const { c, frames, launches, strikes, core, me, heard, apex } = pad(fps)
  choose(c, 2)
  tap(c, 0)
  c.key('KeyF', true)
  frames(fps / 2)
  tap(c, 500)
  assert.equal(c.active, 2)
  c.key('KeyF', true) // repeat under the new binding
  frames(fps / 2)
  assert.equal(launches.length, 0)
  assert.ok(c.held('jump') && !c.held('strike'))
  c.key('KeyF', false)
  frames(1)
  assert.deepEqual(launches, [60])
  frames(fps / 2)
  assert.ok(me.aloft)
  tap(c, 1500)
  assert.equal(c.active, 0)
  tap(c, 1510)
  frames(3 * fps)
  assert.equal(c.active, 2)
  assert.ok(!me.aloft && Math.abs(me.feet!.at[1] - FLOOR) < 0.2)
  assert.ok(apex() > 59 && apex() < 61)
  assert.equal(heard.filter(event => event.kind === 'land').length, 1)
  assert.equal(strikes.length, 0)
  assert.ok(core.world_stops(START[0], FLOOR + 11, START[1] - wall - 1))
  c.key('KeyF', true)
  frames(2)
  assert.equal(strikes.length, 0)
  c.key('KeyF', false)
  frames(fps / 2)
  assert.deepEqual(launches, [60])
  assert.equal(strikes.length, 1)
  const hit = strikes[0]
  assert.ok(hit.outcome === 'hit' && hit.mode === 'tap')
  assert.equal(hit.cell[2], START[1] - wall - 1)
  assert.equal(core.world_stops(...hit.cell), 0)
})

test('blur cancels both moves and the selector, controls down on resume need fresh presses', () => {
  const { c, frames, launches, strikes } = pad(60)
  choose(c, 3)
  c.key('KeyF', true)
  c.key('KeyG', true)
  c.swap(true, 0)
  frames(30)
  c.swap(true, 500)
  c.select(2)
  c.blur()
  assert.equal(c.selector, null)
  assert.ok(!c.held('strike') && !c.held('jump'))
  c.open()
  c.key('KeyF', true)
  c.swap(false, 510)
  c.resume(['KeyF', 'KeyG'], true)
  c.swap(true, 600)
  c.key('KeyF', true)
  c.key('KeyG', true)
  frames(30)
  c.swap(false, 1100)
  c.key('KeyF', false)
  c.key('KeyG', false)
  frames(30)
  assert.equal(c.active, 3)
  assert.equal(c.previous, 0)
  assert.equal(launches.length, 0)
  assert.deepEqual(strikes, [{ outcome: 'cancelled' }])
  tap(c, 1700)
  assert.equal(c.active, 0)
  c.key('KeyF', true)
  frames(2)
  c.key('KeyF', false)
  frames(1)
  assert.deepEqual(launches, [7.4])
})
