import assert from 'node:assert/strict'
import test from 'node:test'
import { createChargedJump } from '../../characters/charged-jump.ts'
import { course, FLOOR } from './course.mjs'
import { jumpCourse } from './charged-jump.ts'

function recovered(run: ReturnType<typeof jumpCourse>) {
  assert.ok(run.approach > 25, 'moving before release')
  assert.ok(run.grounded && Math.abs(run.endY) < 0.2, 'settled back on the pad')
  assert.ok(run.recoveredDistance > 15, 'moving freely in the last half-second')
}

function landed(run: ReturnType<typeof jumpCourse>) {
  assert.equal(run.presses, 1)
  assert.equal(run.landings, 1)
  assert.ok(run.landing && run.landing.ms > run.apexMs && run.landing.forward > 10)
  assert.ok(run.landing.speed > 20)
  recovered(run)
}

for (const fps of [30, 60, 120] as const) {
  test(`${fps} Hz • tap matches Space, then short and full holds rise higher`, () => {
    const normal = jumpCourse('normal', fps)
    const tap = jumpCourse('tap', fps), short = jumpCourse('short', fps), full = jumpCourse('full', fps)
    assert.deepEqual(tap, { ...normal, shot: 'tap' })
    for (const run of [tap, short, full]) {
      landed(run)
      assert.equal(run.contact, null)
    }
    assert.ok(tap.launch > 35 && tap.launch < 40)
    assert.ok(short.launch > 70 && short.launch < 80)
    assert.ok(full.launch > 100 && full.launch < 110)
    assert.ok(tap.apex > 7 && tap.apex < 8)
    assert.ok(short.apex > 28 && short.apex < 30)
    assert.ok(full.apex > 59 && full.apex < 61)
    assert.ok(tap.landing!.speed < short.landing!.speed && short.landing!.speed < full.landing!.speed)
  })

  test(`${fps} Hz • solid ceiling stops each jump, runner lands and keeps going`, () => {
    for (const shot of ['tap', 'short', 'full'] as const) {
      const run = jumpCourse(shot, fps, true)
      landed(run)
      assert.ok(run.contact && run.contact.ms < run.landing!.ms)
      assert.equal(run.contact.material, 'steel')
      assert.ok(Math.abs(run.contact.y - 23) < 0.5)
      assert.ok(run.contact.speed > (shot === 'full' ? 95 : 10))
      assert.ok(run.apex > 5 && run.apex < 6.5)
      assert.ok(run.maxTop < 23.5, 'less than half a cell of transient contact overlap')
    }
  })

  test(`${fps} Hz • cancelling after launch cannot turn a second tap into another impulse`, () => {
    const scene = course({ fps })
    const action = createChargedJump(scene.me)
    let presses = 0, apex = 0
    function step(held: boolean) {
      action.step(held, 1 / fps, jump => {
        if (jump) presses++
        scene.step(jump ? ['KeyW', 'Space'] : ['KeyW'])
      })
    }
    for (let i = 0; i < fps; i++) step(false)
    const start = scene.me.feet!.at[1]
    step(true)
    step(false)
    action.cancel()
    step(false)
    step(true)
    step(false)
    for (let i = 0; i < fps; i++) {
      step(false)
      apex = Math.max(apex, scene.me.feet!.at[1] - start)
    }
    assert.ok(apex > 7 && apex < 8, `tap rose ${apex} cells with ${presses} requests`)
    assert.equal(presses, 1)
  })

  test(`${fps} Hz • cancel consumes the held button through release`, () => {
    const run = jumpCourse('cancel', fps)
    assert.equal(run.presses, 0)
    assert.ok(run.apex < 0.1)
    assert.equal(run.landings, 0)
    recovered(run)
  })
}

test('an extra tap during takeoff and a hold from midair through landing cannot stack or queue jumps', () => {
  const scene = course({ fps: 120 })
  const action = createChargedJump(scene.me)
  const requests: number[] = []
  function step(held: boolean) {
    action.step(held, 1 / 120, jump => {
      if (jump) requests.push(scene.me.can.jump!)
      scene.step(jump ? ['KeyW', 'Space'] : ['KeyW'])
    })
  }
  for (let i = 0; i < 240; i++) step(true)
  step(false)
  assert.deepEqual(requests, [60], 'overcharging caps at six metres')
  step(true)
  step(false)
  assert.equal(requests.length, 1, 'suspension still reports ground during takeoff')
  for (let i = 0; i < 12; i++) step(false)
  assert.ok(scene.me.aloft)
  for (let i = 0; i < 480; i++) step(true)
  assert.ok(!scene.me.aloft && Math.abs(scene.me.feet!.at[1] - FLOOR) < 0.2)
  step(false)
  assert.equal(requests.length, 1)
  step(true)
  step(false)
  assert.deepEqual(requests, [60, 7.4], 'fresh tap after landing')
})

test('knockdown and loss of footing discard held charge even when control returns before release', () => {
  const scene = course({ fps: 60 })
  const { me } = scene, action = createChargedJump(me)
  const step = (held: boolean) => action.step(held, 1 / 60, jump => {
    assert.equal(jump, false)
    scene.step(['KeyW'])
  })
  for (let i = 0; i < 30; i++) step(true)
  me.down(10)
  step(true)
  me.down(0)
  for (let i = 0; i < 60; i++) step(true)
  step(false)
  for (let i = 0; i < 30; i++) step(true)
  me.push([0, 40, 0])
  for (let i = 0; i < 12; i++) step(true)
  assert.ok(me.aloft)
  for (let i = 0; i < 120; i++) step(true)
  assert.ok(!me.aloft && !me.isDown)
  step(false)
})

test('release restores custom motor settings and consumes the press even on a failed step', () => {
  const { me, step } = course({ fps: 60 })
  me.can = { pace: 45, jump: 12, fall: 0.8 }
  const before = me.can, action = createChargedJump(me)
  for (let i = 0; i < 30; i++) action.step(true, 1 / 60, () => step())
  assert.throws(() => action.step(false, 1 / 60, jump => {
    assert.ok(jump && me.can.jump! > 12)
    assert.deepEqual(me.can, { ...before, jump: me.can.jump })
    throw new Error('interrupted')
  }), /interrupted/)
  assert.deepEqual(me.can, before)
  action.step(false, 1 / 60, jump => assert.equal(jump, false))
})
