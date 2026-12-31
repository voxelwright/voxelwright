import assert from 'node:assert/strict'
import test from 'node:test'
import { createChargedJump } from '../../characters/charged-jump.ts'
import { BODY } from '../../../engine/page/person.ts'
import { read } from '../../../engine/page/told.ts'
import { course, FLOOR, START } from './course.mjs'
import { jumpCourse } from './charged-jump.ts'

// course.mjs has no types, so its empty default reads as never[].
const rail = [[-60, 0, 60, 60, 6, 63]] as never[]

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
      const launch = action.step(held, 1 / fps, () => {
        scene.step(['KeyW'])
        return scene.core.bodies_last_steps()
      })
      if (launch !== undefined) presses++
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

for (const fps of [144, 165, 240] as const) {
  test(`${fps} Hz • full height whether or not the solver steps on release`, () => {
    const runs = [-2, -1, 0, 1, 2].map(offset => jumpCourse('full', fps, false, offset))
    assert.ok(runs.some(r => r.releaseSteps === 0) && runs.some(r => r.releaseSteps > 0))
    for (const run of runs) {
      landed(run)
      assert.ok(run.apex > 59 && run.apex < 61, `${run.releaseSteps} steps on release, rose ${run.apex} cells`)
    }
  })
}

test('240 Hz • keep one launch through skipped steps and restore the custom motor each frame', () => {
  const { me, core, step } = course({ fps: 240 })
  me.can = { pace: 45, jump: 12, fall: 0.8 }
  const before = me.can, action = createChargedJump(me)
  let presses = 0
  function frame(held: boolean) {
    let height = 0
    const launch = action.step(held, 1 / 240, () => {
      step(['KeyW'])
      height = me.can.jump!
      return core.bodies_last_steps()
    })
    if (launch !== undefined) presses++
    assert.deepEqual(me.can, before)
    return height
  }
  // One extra approach frame puts the release between solver steps.
  for (let i = 241; i > 0; i--) frame(i <= 192)
  const target = frame(false)
  assert.ok(target > 59 && target <= 60)
  assert.equal(core.bodies_last_steps(), 0)
  action.cancel() // cannot retract a press already sent
  assert.equal(frame(false), target)
  assert.equal(core.bodies_last_steps(), 1)
  assert.equal(frame(false), 12)
  assert.equal(core.bodies_last_steps(), 0)
  frame(true)
  frame(false)
  assert.equal(presses, 1, 'a stationary frame during takeoff cannot rearm the jump')
})

test('an extra tap during takeoff and a hold from midair through landing cannot stack or queue jumps', () => {
  const scene = course({ fps: 120 })
  const action = createChargedJump(scene.me)
  const requests: number[] = []
  function step(held: boolean) {
    const launch = action.step(held, 1 / 120, () => {
      scene.step(['KeyW'])
      return scene.core.bodies_last_steps()
    })
    if (launch !== undefined) requests.push(launch)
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
  const step = (held: boolean) => assert.equal(action.step(held, 1 / 60, () => {
    scene.step(['KeyW'])
    return scene.core.bodies_last_steps()
  }), undefined)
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
  const { me, step, core } = course({ fps: 60 })
  me.can = { pace: 45, jump: 12, fall: 0.8 }
  const before = me.can, action = createChargedJump(me)
  function advance() {
    assert.deepEqual(me.can, before)
    step()
    return core.bodies_last_steps()
  }
  for (let i = 0; i < 30; i++) action.step(true, 1 / 60, advance)
  assert.throws(() => action.step(false, 1 / 60, () => {
    step()
    assert.ok(me.can.jump! > 12)
    assert.deepEqual(me.can, { ...before, jump: me.can.jump })
    throw new Error('interrupted')
  }), /interrupted/)
  assert.deepEqual(me.can, before)
  assert.equal(action.step(false, 1 / 60, advance), undefined)
})

// Zero-based input frames. The runner reaches automatic vault range at 90,
// but an ordinary Space press can already wait for the rail at 62.
function railRun(mode: 'ordinary' | 'charge' | 'forward', release: number, turn = Infinity) {
  const { me, step, heard, core } = course({ fps: 60, blocks: rail })
  const action = createChargedJump(me)
  const heights: number[] = [], vaults: number[] = [], lands: number[] = []
  for (let i = 0; i < 350; i++) {
    const held = i >= 12 && i < release, before = heard.length, take = me.climbing
    const advance = (jump = false) => {
      const keys = [i < turn ? 'KeyW' : 'KeyD']
      if (jump) keys.push('Space')
      step(keys)
      return core.bodies_last_steps()
    }
    if (mode === 'charge') action.step(held, 1 / 60, advance)
    else advance(mode === 'ordinary' && held)
    assert.equal(core.bodies_last_steps(), 2)
    heights.push(me.feet!.at[1] - FLOOR)
    if (me.climbing === 'vaultStep' && !take) vaults.push(i)
    if (heard.slice(before).some(event => event.kind === 'land')) lands.push(i)
  }
  return { heights, vaults, lands }
}

for (const turn of [Infinity, 63]) {
  test(`60 Hz • release at 62 before the rail, ${turn === 63 ? 'turn right at 63' : 'continue forward'}`, () => {
    const { heights, vaults, lands } = railRun('charge', 62, turn)
    const firstRise = heights.findIndex((y, i) => y - heights[i - 1] > 0.4)
    assert.equal(firstRise, 62, JSON.stringify({ firstRise, vaults, lands }))
    assert.ok(heights[62] - heights[61] > 1.6, 'full impulse on the first of two solver steps')
    const rise = Math.max(...heights) - heights[61]
    assert.ok(rise > 59 && rise < 61)
    assert.deepEqual(vaults, [])
    assert.equal(lands.length, 1)
  })
}

test('60 Hz • ordinary Space jumps on press and holding it still requests traversal', () => {
  const { heights, vaults, lands } = railRun('ordinary', 105)
  assert.ok(heights[12] - heights[11] > 0.5)
  assert.deepEqual(vaults, [75])
  assert.deepEqual(lands, [55, 138])
})

test('60 Hz • automatic vault takes the release frame or cancels a hold through button-up', () => {
  const forward = railRun('forward', 0)
  assert.deepEqual(forward.vaults, [90])
  assert.deepEqual(forward.lands, [134])
  for (const release of [90, 105, 150]) assert.deepEqual(railRun('charge', release), forward)
})

// Suspension still reaches the floor for a few solver steps after launch.
// The rail or a second button must not treat that body as standing.
for (const fps of [30, 60, 120, 240] as const) {
  test(`${fps} Hz • release on each of the last frames before the automatic vault keeps the whole launch`, () => {
    const control = course({ fps, blocks: rail })
    let vault = 0
    while (control.me.climbing !== 'vaultStep') { control.step(['KeyW']); vault++ }
    vault-- // zero-based frame that starts it
    for (let release = vault - 4; release <= vault; release++) {
      const { me, step, heard, core } = course({ fps, blocks: rail }), action = createChargedJump(me)
      let launches = 0, before = 0, apex = 0, falls = 0, vaults = 0
      for (let i = 0; i < fps * 5; i++) {
        const y = me.feet!.at[1]
        if (i === release) before = y
        const launched = action.step(i >= release - fps && i < release, 1 / fps, () => {
          step(['KeyW'])
          return core.bodies_last_steps()
        })
        if (launched !== undefined) { launches++; assert.equal(i, release) }
        const now = me.feet!.at[1]
        if (i >= release && i < release + fps / 4 && now < y - 0.01) falls++
        apex = Math.max(apex, now)
        if (me.climbing === 'vaultStep') vaults++
      }
      const told = JSON.stringify({ release, vault, launches, rise: apex - before, falls, vaults })
      if (release === vault) assert.ok(!launches && vaults && apex - before < 4, told)
      else {
        assert.ok(launches === 1 && !vaults && !falls, told)
        assert.ok(apex - before > 59 && apex - before < 61, told)
        assert.equal(heard.filter(e => e.kind === 'land').length, 1, told)
      }
      assert.ok(!me.aloft && !me.climbing && Math.abs(me.feet!.at[1] - FLOOR) < 0.2, told)
    }
  })
}

for (const fps of [60, 120, 240] as const) {
  test(`${fps} Hz • ordinary Space around a charged release gives one jump, never a sum`, () => {
    // Space on the release frame is the ordinary jump. Later it is too late
    // to add a second impulse, even on frames without a solver step.
    for (const offset of [0, 1, 2, 3, 4]) {
      const { me, step, heard, core } = course({ fps }), action = createChargedJump(me)
      let launches = 0, apex = 0
      for (let i = 0; i < fps * 5; i++) {
        const launched = action.step(i >= fps / 10 && i < fps, 1 / fps, () => {
          step(i === fps + offset ? ['KeyW', 'Space'] : ['KeyW'])
          return core.bodies_last_steps()
        })
        if (launched !== undefined) launches++
        apex = Math.max(apex, me.feet!.at[1] - FLOOR)
      }
      const told = JSON.stringify({ offset, launches, apex })
      assert.equal(launches, offset ? 1 : 0, told)
      assert.ok(offset ? apex > 59 && apex < 61 : apex > 7 && apex < 8, told)
      assert.equal(heard.filter(e => e.kind === 'land').length, 1, told)
    }
  })
}

test('60 Hz • ordinary Space during a hold jumps at once and discards the charge', () => {
  const { me, step, core } = course({ fps: 60 }), action = createChargedJump(me)
  const heights: number[] = []
  for (let i = 0; i < 200; i++) {
    assert.equal(action.step(i < 62, 1 / 60, () => {
      step(i >= 30 && i < 34 ? ['KeyW', 'Space'] : ['KeyW'])
      return core.bodies_last_steps()
    }), undefined)
    heights.push(me.feet!.at[1] - FLOOR)
  }
  assert.ok(heights[30] - heights[29] > 0.5)
  assert.ok(Math.max(...heights) > 7 && Math.max(...heights) < 8)
})

test('a knockdown on the release frame discards the launch', () => {
  const { me, step, core } = course({ fps: 60 }), action = createChargedJump(me)
  for (let i = 0; i < 60; i++) action.step(true, 1 / 60, () => { step(); return core.bodies_last_steps() })
  const y = me.feet!.at[1]
  assert.equal(action.step(false, 1 / 60, () => { me.down(1); step(); return core.bodies_last_steps() }), undefined)
  for (let i = 0; i < 240; i++) { step(); assert.ok(me.feet!.at[1] - y < 0.5) }
})

test('a request made as the person leaves the body does not wait for control to return', () => {
  const { me, core } = course({ fps: 60 })
  let launches = 0
  const request = () => me.requestGroundJump(() => { launches++ })
  me.walk(false)
  request()
  assert.equal(me.frame(1 / 60), false)
  me.walk(true)
  // The same body again, standing on the pad.
  const told = () => read(new Uint32Array(core.memory.buffer, core.bodies_words(), core.bodies_advance(1 / 60)))
  core.living_figure(START[0] - 2, FLOOR + 3, START[1] - 1, ...BODY)
  const figure = core.living_last()
  me.heard({ figure, spawned: figure, bodies: 1 } as Parameters<typeof me.heard>[0], told())
  me.frame(1 / 60)
  assert.equal(launches, 0, 'a request cannot wait for control to return')
  request()
  me.frame(1 / 60)
  assert.equal(launches, 1)
})

test('60 Hz • a launch stopped against a low ceiling leaves the next ordinary Space alone', () => {
  const { me, step, put, core } = course({ fps: 60 }), action = createChargedJump(me)
  const roof = [[-60, 18, -60, 60, 20, 200]]
  const heights: number[] = []
  for (let i = 0; i < 160; i++) {
    if (i === 50) put(roof, 8)
    if (i === 70) put(roof, 0)
    const launched = action.step(i >= 10 && i < 60, 1 / 60, () => {
      step(i === 70 ? ['KeyW', 'Space'] : ['KeyW'])
      return core.bodies_last_steps()
    })
    assert.equal(launched !== undefined, i === 60)
    heights.push(me.feet!.at[1] - FLOOR)
  }
  assert.ok(Math.max(...heights.slice(0, 70)) < 2, 'the ceiling stops the launch')
  assert.ok(heights[70] - heights[69] > 0.5, 'the ordinary press jumps on its own frame')
  assert.ok(Math.max(...heights) > 7 && Math.max(...heights) < 8)
})
