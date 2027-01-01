import assert from 'node:assert/strict'
import test from 'node:test'
import { createChargedJump } from '../../characters/charged-jump.ts'
import { jumpSpeedOf, type Me } from '../../../engine/page/person.ts'
import { course, FLOOR } from './course.mjs'
import { jumpCourse, workerPad } from './charged-jump.ts'

// course.mjs has no types, so its empty default reads as never[].
const rail = [[-60, 0, 60, 60, 6, 63]] as never[]

/** One tap's jump, asked of the person itself. */
const ask = (me: Me, onLaunch: () => void) => me.requestGroundJump(7.4, onLaunch)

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

for (const interrupted of [false, true]) {
  test(`240 Hz • one launch through skipped steps, and the custom motor is the caller's all along${interrupted ? ', even on a failed step' : ''}`, () => {
    const { me, core, step } = course({ fps: 240 })
    me.can = { pace: 45, jump: 12, fall: 0.8 }
    const before = me.can, action = createChargedJump(me), launches: number[] = []
    let apex = 0
    function frame(held: boolean, keys = ['KeyW']) {
      const launched = action.step(held, 1 / 240, () => {
        step(keys)
        assert.equal(me.can, before)
        apex = Math.max(apex, me.feet!.at[1] - FLOOR)
        return core.bodies_last_steps()
      })
      if (launched !== undefined) launches.push(launched)
    }
    // One extra approach frame puts the release between solver steps.
    for (let i = 241; i > 0; i--) frame(i <= 192)
    if (interrupted) assert.throws(() => action.step(false, 1 / 240, () => { step(['KeyW']); throw new Error('interrupted') }), /interrupted/)
    else {
      frame(false)
      assert.ok(launches[0] > 59 && launches[0] <= 60)
    }
    assert.equal(core.bodies_last_steps(), 0)
    action.cancel() // cannot retract a jump already sent
    // A tap on a standing frame of the takeoff cannot add another.
    frame(false)
    frame(true)
    frame(false)
    assert.equal(launches.length, interrupted ? 0 : 1)
    for (let i = 0; i < 960; i++) frame(false)
    assert.ok(apex > 59 && apex < 61, `rose ${apex}`)
    apex = 0
    frame(false, ['KeyW', 'Space'])
    for (let i = 0; i < 480; i++) frame(false)
    assert.ok(apex > 11 && apex < 13, `ordinary Space then rose ${apex}`)
  })
}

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

test('a release that runs no frame is not kept for the next one', () => {
  const { me, pad, action, frame } = rig(60), from = me.feet!.at[1]
  for (let i = 0; i < 30; i++) frame(true)
  assert.equal(action.step(false, 1 / 60, () => {}), undefined)
  for (let i = 0; i < 30; i++) { pad.frame(); assert.ok(me.feet!.at[1] - from < 0.5) }
})

test('cancel waits for the button only when it is down', () => {
  for (const down of [false, true]) {
    const { frame, action, launches } = rig(60)
    if (down) frame(true)
    action.cancel()
    for (let i = 0; i < 30; i++) frame(true)
    frame()
    assert.equal(launches(), down ? 0 : 1)
  }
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

// From here the physics is the page's worker: bodies come and go, and answers can be late.
function rig(fps: number, options: Omit<Parameters<typeof workerPad>[0], 'fps'> = {}) {
  const pad = workerPad({ fps, ...options }), { me } = pad, action = createChargedJump(me)
  let launches = 0, apex = 0
  function stand() {
    for (let i = 0; i < 10 && !me.feet; i++) pad.frame()
    for (let i = 0; i < fps / 4; i++) pad.frame()
    assert.ok(me.feet && !me.aloft)
  }
  /** Returns the solver steps of the frame. */
  function frame(held = false, keys: string[] = []) {
    let steps = 0
    if (action.step(held, 1 / fps, () => steps = pad.frame(keys)) !== undefined) launches++
    if (me.feet) apex = Math.max(apex, me.feet.at[1])
    return steps
  }
  function release(extra = 0, keys: string[] = []) {
    for (let i = 0; i < Math.ceil(fps * 0.8) + extra; i++) frame(true, keys)
    const was = launches, steps = frame(false, keys)
    assert.equal(launches, was + 1)
    return steps
  }
  /** How far the feet rise in the next frames, the first with `keys`. */
  function rise(count: number, keys: string[] = []) {
    const from = apex = me.feet!.at[1]
    frame(false, keys)
    for (let i = 1; i < count; i++) frame()
    return apex - from
  }
  stand()
  return { ...pad, pad, action, stand, frame, release, rise, launches: () => launches }
}

for (const [fps, extra] of [[60, 0], [240, 0], [240, 1]] as const) {
  test(`${fps} Hz + ${extra} • a new body has neither the height nor the takeoff of the last one`, () => {
    for (const next of ['Space', 'charge']) {
      const { me, action, stand, frame, release, rise, launches } = rig(fps)
      release(extra)
      action.cancel()
      me.walk(false)
      me.walk(true)
      stand()
      if (next === 'charge') for (let i = 0; i < fps * 0.8; i++) frame(true)
      const rose = rise(fps * 2, next === 'Space' ? ['Space'] : [])
      assert.equal(launches(), next === 'Space' ? 1 : 2)
      assert.ok(next === 'Space' ? rose > 7 && rose < 8 : rose > 59 && rose < 61, `${next} rose ${rose}`)
    }
  })
}

test('240 Hz • a request goes with its body even when no frame runs before the next one', () => {
  for (const when of ['before', 'between']) {
    const { me, pad } = rig(240)
    let fired = 0
    const request = () => ask(me, () => { fired++ })
    if (pad.frame() === 0) pad.frame()
    request()
    assert.equal(pad.frame(), 0, 'no solver step on release')
    assert.equal(fired, 1)
    if (when === 'before') request()
    me.walk(false)
    if (when === 'between') request()
    me.walk(true)
    pad.physics()
    assert.ok(me.feet)
    pad.frame()
    assert.equal(fired, 1, when)
  }
})

test('240 Hz • a new body on its feet before any frame has neither the request nor the takeoff of the last one', () => {
  for (const left of ['request', 'request between', 'takeoff'] as const) {
    const { me, pad } = rig(240)
    let fired = 0
    const request = () => ask(me, () => { fired++ })
    if (left === 'takeoff') {
      if (pad.frame() === 0) pad.frame()
      request()
      assert.equal(pad.frame(), 0, 'no solver step on release')
      assert.equal(fired, 1)
      fired = 0
    } else if (left === 'request') request()
    me.walk(false)
    if (left === 'request between') request()
    me.walk(true)
    if (left === 'takeoff') pad.press('Space')
    for (let i = 0; i < 12; i++) pad.physics(undefined, 12)
    assert.ok(me.feet && !me.aloft)
    const from = me.feet.at[1]
    let apex = 0
    for (let i = 0; i < 240; i++) { pad.frame(); apex = Math.max(apex, me.feet!.at[1] - from) }
    assert.equal(fired, 0, left)
    assert.ok(left === 'takeoff' ? apex > 7 && apex < 8 : apex < 0.5, `${left} rose ${apex}`)
  }
})

const interruptions: [string, (me: Me) => void][] = [
  ['knockdown', me => { me.down(1); me.down(0) }],
  ['tumble', me => { me.tumble = { at: me.feet!.at, yaw: 0 } as unknown as Me['tumble']; me.tumble = null }],
  ['car entry', me => { me.carEntryPose = { at: me.feet!.at, yaw: 0 } as unknown as Me['carEntryPose']; me.carEntryPose = null }],
  ['jetpack', me => { assert.ok(me.ignite()); me.cut() }],
  ['loss of consciousness', me => { me.out = true; me.out = false }],
]
for (const [name, interrupt] of interruptions) {
  test(`240 Hz • a ${name} before the solver steps ends the takeoff and its height`, () => {
    for (const again of [false, true]) {
      const { me, release, rise } = rig(240)
      if (release()) { for (let i = 0; i < 1200; i++) rise(1); assert.equal(release(1), 0, 'no solver step on release') }
      interrupt(me)
      let fired = 0
      if (again) ask(me, () => { fired++ })
      // The core already has the jump, as after ordinary Space: it makes an ordinary one.
      const rose = rise(480)
      assert.ok(rose < 8, `rose ${rose}`)
      assert.equal(fired, 0)
    }
  })
}

test('240 Hz • death before the solver steps ends the takeoff and its height', () => {
  let dead = false
  const { release, rise } = rig(240, { dead: () => dead })
  if (release()) { for (let i = 0; i < 1200; i++) rise(1); assert.equal(release(1), 0, 'no solver step on release') }
  dead = true
  const rose = rise(480)
  assert.ok(rose < 8, `rose ${rose}`)
})

test('240 Hz • put elsewhere before the solver steps the body stands there, and Space jumps', () => {
  const { me, put, frame, release, rise } = rig(240)
  if (release()) { for (let i = 0; i < 1200; i++) frame(); assert.equal(release(1), 0, 'no solver step on release') }
  const [x, y, z] = me.feet!.at
  put([[-40, 0, -20, 40, 2, 200]], 8)
  me.standAt([x, y + 2, z])
  frame()
  frame()
  const rose = rise(480, ['Space'])
  assert.ok(rose > 7 && rose < 8, `rose ${rose}`)
})

test('240 Hz • knocked down before the solver steps, a stall throws the body no higher than after Space', () => {
  const rises = ['Space', 'charge'].map(jump => {
    const { me, pad, frame, release, rise } = rig(240)
    const jumps = () => jump === 'charge' ? release() : frame(false, ['Space'])
    if (jump === 'Space') for (let i = 0; i < 192; i++) frame()
    if (jumps()) { for (let i = 0; i < 1200; i++) frame(); if (jump === 'Space') for (let i = 0; i < 193; i++) frame(); assert.equal(jump === 'charge' ? release(1) : frame(false, ['Space']), 0, 'no solver step on release') }
    me.down(1)
    pad.late = 600
    return rise(120)
  })
  assert.ok(rises[1] > 1 && Math.abs(rises[1] - rises[0]) < 0.5, `rose ${rises}`)
})

test('60 Hz • knocked down once the solver has made the jump, a stall lets the body rise on', () => {
  const { me, pad, release, rise } = rig(60), from = me.feet!.at[1]
  assert.ok(release() > 0)
  me.down(1)
  pad.late = 600
  rise(60)
  assert.ok(me.feet!.at[1] - from > 40, `at ${me.feet!.at[1] - from}`)
})

test('60 Hz • Space during takeoff is spent, not kept for later', () => {
  const { put, frame, release, rise } = rig(60), roof = [[-60, 18, -60, 60, 20, 200]]
  put(roof, 8)
  release()
  frame(false, ['Space'])
  put(roof, 0)
  assert.ok(rise(60) < 1.5)
})

test('60 Hz • a launch, a ceiling and the floor again in one answer leave nothing behind', () => {
  for (const next of ['Space', 'request']) {
    const { me, pad, put } = rig(60), roof = [[-60, 18, -60, 60, 20, 200]]
    put(roof, 8)
    let fired = 0
    me.requestGroundJump(60, () => { fired++ })
    me.frame(1 / 60)
    pad.physics(undefined, 12)
    assert.ok(fired === 1 && !me.aloft)
    put(roof, 0)
    const from = me.feet!.at[1]
    if (next === 'request') ask(me, () => { fired++ })
    let apex = 0
    for (let i = 0; i < 60; i++) { pad.frame(i || next === 'request' ? [] : ['Space']); apex = Math.max(apex, me.feet!.at[1] - from) }
    assert.equal(fired, next === 'request' ? 2 : 1)
    assert.ok(apex > 6.5 && apex < 8, `${next} rose ${apex}`)
  }
})

test('60 Hz • off the floor Space is its own again at once', () => {
  const { me, pad, put } = rig(60)
  ask(me, () => {})
  for (let i = 0; i < 6; i++) pad.frame()
  put([[-120, -1, -100, 120, 0, 700]], 0)
  assert.ok(me.canOpenCanopy, 'off the floor')
  pad.frame(['Space'])
  assert.ok(me.canopy)
})

test('60 Hz • a low jump run up stairs holds nothing back for longer than a quarter second', () => {
  const blocks: number[][] = []
  for (let s = 0; s < 40; s++) blocks.push([-40, 0, 15 + s * 4, 40, s + 1, 19 + s * 4])
  const { me, pad } = rig(60, { blocks }), walk = ['KeyW']
  let fired = 0
  const request = () => me.requestGroundJump(0.3, () => { fired++ })
  for (let i = 0; i < 60; i++) pad.frame(walk)
  request()
  pad.frame(walk)
  const rises: number[] = []
  for (let i = 0; i < 20; i++) {
    const y = me.feet!.at[1]
    pad.frame(walk)
    rises.push((me.feet!.at[1] - y) * 60)
  }
  assert.ok(!me.aloft && Math.min(...rises) > jumpSpeedOf({ jump: 0.3 }) / 2, `neither leaves the stairs nor stops rising: ${rises}`)
  request()
  pad.frame(walk)
  assert.equal(fired, 2)
})

test('a request is refused in the air, without a place, out, dead, tilted, down or getting up and in shared play', () => {
  let dead = false, fired = 0
  const { me, pad } = rig(60, { dead: () => dead })
  const request = () => { ask(me, () => { fired++ }); pad.frame() }
  pad.frame(['Space'])
  for (let i = 0; i < 12; i++) pad.frame()
  assert.ok(me.aloft)
  request()
  for (let i = 0; i < 60; i++) pad.frame()
  assert.ok(!me.aloft)
  me.out = true
  request()
  me.out = false
  dead = true
  request()
  dead = false
  me.down(10)
  request()
  for (let i = 0; i < 30; i++) pad.frame()
  me.down(0)
  request()
  assert.ok(me.isDown, 'still getting up')
  for (let i = 0; i < 60; i++) pad.frame()
  // (Only one who is awake is told of.)
  pad.frame(['KeyW'], told => { assert.ok(told.live.length); for (const body of told.live) body.frame = [0, 0, 0.6, 0.8]; return told })
  request()
  me.walk(false)
  me.walk(true)
  // (Nothing told of it at all, it is not known to be off its feet either.)
  pad.physics(told => ({ ...told, moves: [], live: [] }))
  assert.ok(me.id && !me.feet)
  request()
  assert.equal(fired, 0)
  for (let i = 0; i < 30; i++) pad.frame()
  for (const height of [Infinity, NaN, 0, -5]) {
    me.requestGroundJump(height, () => { fired++ })
    pad.frame()
    assert.equal(fired, 0, `${height} cells`)
  }
  request()
  assert.equal(fired, 1, 'the same person standing')

  const shared = rig(60, { own: true })
  ask(shared.me, () => { fired++ })
  assert.ok(shared.rise(60) < 0.5)
  assert.equal(fired, 1)
})

test('a launch from a seat gets up first, as ordinary Space does', () => {
  for (const jump of ['Space', 'request']) {
    const { me, rise } = rig(60)
    assert.ok(me.sit(me.feet!.at, 0))
    if (jump === 'request') ask(me, () => {})
    const first = rise(1, jump === 'Space' ? ['Space'] : [])
    assert.equal(me.emoting, null, jump)
    const rose = first + rise(60)
    assert.ok(rose > 7 && rose < 8, `${jump} rose ${rose}`)
  }
})

test('60 Hz • while the page walks the body through a stall, landing ends the takeoff', () => {
  const { me, pad, put } = rig(60)
  put([[-60, 18, -60, 60, 20, 200]], 8)
  pad.late = 600
  for (let i = 0; i < 12; i++) pad.frame()
  let fired = 0
  ask(me, () => { fired++ })
  pad.frame()
  assert.ok(me.aloft)
  let frames = 1
  while (me.aloft) { pad.frame(); frames++ }
  assert.ok(frames < 12, `down after ${frames} frames`)
  ask(me, () => { fired++ })
  pad.frame()
  assert.equal(fired, 2)
})

test('60 Hz • whoever has the body when it jumps, Space just before landing is kept as after an ordinary jump', () => {
  // The roof leaves at once, so the same press then gives a whole second jump.
  const roof = [[-60, 18, -60, 60, 20, 200]]
  const run = (jump: 'Space' | 'request', phase: number) => {
    const { me, pad, put } = rig(60), from = me.feet!.at[1], heights: number[] = []
    put(roof, 8)
    pad.late = 10
    for (let i = 0; i < 30 + phase; i++) pad.frame(['KeyW'])
    pad.late = 600
    if (jump === 'request') ask(me, () => {})
    for (let i = 0; i < 60; i++) {
      if (i === 5) put(roof, 0)
      pad.frame(i === 8 || (i === 0 && jump === 'Space') ? ['KeyW', 'Space'] : ['KeyW'])
      heights.push(me.feet!.at[1] - from)
    }
    return heights
  }
  for (let phase = 0; phase < 11; phase++) {
    const space = run('Space', phase)
    assert.ok(Math.max(...space.slice(0, 9)) < 2 && Math.max(...space) > 6.5, `phase ${phase}: ${space}`)
    assert.deepEqual(run('request', phase), space, `phase ${phase}`)
  }
})

test('60 Hz • up in a stall the takeoff is over, and Space opens a canopy as after any jump', () => {
  const { me, pad, frame, release } = rig(60)
  pad.late = 600
  release()
  for (let i = 0; i < 30; i++) frame()
  assert.ok(me.aloft && !me.canopy)
  frame(false, ['Space'])
  assert.ok(me.canopy)
})

// Where in the wait for an answer the release falls decides who has the body then.
for (const [fps, late, phases] of [[60, 2, [0]], [240, 4, [0]], [144, 12, [0, 3, 6, 9]], [240, 24, [0, 6, 12, 18]], [240, 36, [0]]] as const) {
  test(`${fps} Hz • answers ${late} frames late: one launch, and Space on the way up never adds to it`, () => {
    // (Later than this it is high enough for Space to open a canopy, as after any jump.)
    for (const phase of phases) for (const ms of [0, 8, 35, 70, 100, 140, 210, 280]) {
      const { pad, frame, rise, release, launches } = rig(fps), from = pad.me.feet!.at[1], after = Math.round(ms * fps / 1000)
      pad.late = late
      for (let i = 0; i < fps / 4; i++) frame(false, ['KeyW'])
      release(phase, ['KeyW'])
      let apex = 0
      for (let i = 1; i < after; i++) { frame(false, ['KeyW']); apex = Math.max(apex, pad.me.feet!.at[1] - from) }
      const was = pad.me.feet!.at[1] - from
      apex = Math.max(apex, was + rise(fps * 2, after ? ['KeyW', 'Space'] : ['KeyW']))
      // (Taken over by the page and put back, any jump loses a few cells.)
      assert.ok(apex > (late / fps > 0.05 ? 50 : 59) && apex < 61, `phase ${phase}, Space ${ms} ms on: rose ${apex}`)
      assert.equal(launches(), 1)
    }
  })
}

test('240 Hz • released while late answers turn quick again: one launch, and Space on the way up never adds to it', () => {
  for (const height of [7.4, 60]) for (const late of [0, 2, 4]) for (let phase = 0; phase < 30; phase++) for (const [after, answered] of [[1, false], [3, false], [6, false], [3, true], [6, true], [12, true]] as const) {
    const { me, pad } = rig(240), from = me.feet!.at[1]
    pad.late = 28
    for (let i = 0; i < 60 + phase; i++) pad.frame(['KeyW'])
    pad.late = late
    if (answered) pad.answer() // and no step is out on release
    let fired = 0, apex = 0
    me.requestGroundJump(height, () => { fired++ })
    for (let i = 0; i < (height > 8 ? 240 : 120); i++) { pad.frame(i === after ? ['KeyW', 'Space'] : ['KeyW']); apex = Math.max(apex, me.feet!.at[1] - from) }
    assert.ok(fired === 1 && apex > height * 0.8 && apex < height + 1, `${height} cells, ${late} late, phase ${phase}, Space ${after} on: rose ${apex}`)
  }
})

// What is left of a launch once it is over can only be seen in the next jump (or when the page has to take the body over).
test('60 Hz • a launch stopped by a roof adds nothing to Space when the third answer is late', () => {
  for (const poses of [false, true]) for (const late of [0, 8]) {
    const { me, pad, action, frame } = rig(60, { poses }), roof = [[-60, 18, -60, 60, 20, 200]]
    for (let i = 0; i < 60; i++) frame(i >= 10, ['KeyW'])
    pad.put(roof, 8)
    assert.equal(action.step(false, 8 / 120, () => me.frame(8 / 120)), 60)
    assert.equal(pad.physics(undefined, 8), 8)
    assert.ok(!me.aloft)
    pad.put(roof, 0)
    const from = me.feet!.at[1]
    let apex = 0
    for (let i = 0; i < 130; i++) { pad.late = i === 2 ? late : 0; pad.frame(i ? ['KeyW'] : ['KeyW', 'Space']); apex = Math.max(apex, me.feet!.at[1] - from) }
    assert.ok(apex > (late ? 0 : 6.5) && apex < 8, `poses ${poses}, ${late} late: rose ${apex}`)
  }
})

test('240 Hz • up at once after an interruption, Space does not add to the launch the solver has made', () => {
  for (const [name, interrupt] of [...interruptions, ['nothing', () => {}]] as typeof interruptions) for (const after of [0, 1, 2, 3]) {
    const { me, pad, frame, rise } = rig(240), from = me.feet!.at[1]
    if (pad.frame() === 1) pad.frame()
    me.requestGroundJump(60)
    assert.equal(pad.frame(), 1, 'one solver step on release')
    for (let i = 0; i < after; i++) frame()
    interrupt(me)
    const apex = me.feet!.at[1] - from + rise(320, ['Space'])
    // (Under a jetpack for that moment it is put out again with the speed it had.)
    assert.ok(apex < 61, `${name}, Space ${after} on: rose ${apex}`)
  }
})

test('60 Hz • put elsewhere before a late answer to its launch, a body does not rise', () => {
  for (const late of [8, 12]) for (const after of [0, 1, 2, 3]) {
    const { me, pad, frame, rise } = rig(60), [x, y, z] = me.feet!.at
    pad.late = late
    me.requestGroundJump(60)
    for (let i = 0; i <= after; i++) frame()
    me.standAt([x + 4, y, z])
    let apex = rise(late + 3)
    pad.late = 0
    apex = Math.max(apex, rise(60))
    assert.ok(apex < 0.5, `${late} late, moved ${after} on: rose ${apex}`)
  }
})

/** Stands a body, launches it (not with `jump` 0), lets `before` frames pass and puts it on the floor four cells away with an
 * answer still out, then hears that answer `heardFirst` or not before `next`. Returns how high it rises after that. */
function placedRise({ fps, before, late, heardFirst, launch = true, next, stall = 0 }: { fps: number; before: number; late: number; heardFirst: boolean; launch?: boolean; next?: 'Space' | 'push'; stall?: number }) {
  const pad = workerPad({ fps, poses: true }), { me } = pad
  for (let i = 0; i < fps; i++) pad.frame()
  const [x, y, z] = me.feet!.at
  if (launch) me.requestGroundJump(60)
  for (let i = 0; i < before; i++) { pad.late = i === before - late ? 1000 : 0; pad.frame() }
  if (heardFirst) pad.answer()
  me.standAt([x + 4, y, z])
  if (next === 'push') me.push([0, 30, 0])
  if (!heardFirst) pad.answer()
  let apex = 0
  for (let i = 0; i < fps * 2; i++) {
    pad.late = i === 0 ? stall : 0
    pad.frame(i === 0 && next === 'Space' ? ['Space'] : [])
    apex = Math.max(apex, me.feet!.at[1] - y)
  }
  if (launch) assert.ok(Math.abs(me.feet!.at[0] - x - 4) < 0.5, `it stands where it was put, not ${me.feet!.at[0] - x} from there`)
  return apex
}

test('a body put elsewhere on its way up has none of its speed there, whenever the last answer comes', () => {
  // The answer is one frame old and the next is late, or the page has walked the body on for some frames itself.
  for (const [fps, before, late, stall] of [[240, 13, 1, 34], [240, 13, 1, 0], [60, 3, 3, 12], [60, 8, 8, 0], [60, 8, 8, 12], [30, 5, 5, 0], [144, 24, 20, 0]] as const) for (const heardFirst of [false, true]) {
    const apex = placedRise({ fps, before, late, heardFirst, stall })
    assert.ok(apex < 0.5, `${fps} Hz, put there after ${before} frames, the answer ${late} old and ${heardFirst ? 'before' : 'after'} it: rose ${apex}`)
  }
})

test('240 Hz • a runner pushed aside and put elsewhere on the way up stays where it was put', () => {
  // The push is in the step before the one that is out, in that one, or after it. Its answer comes before, after or long after.
  for (const poses of [false, true]) for (const push of [11, 12, 13]) for (const heard of ['before', 'after', 'late']) for (const stall of [0, 48]) {
    const pad = workerPad({ fps: 240, poses }), { me } = pad
    for (let i = 0; i < 240; i++) pad.frame(['KeyW'])
    me.requestGroundJump(60)
    for (let i = 0; i < 14; i++) {
      if (i === push) me.push([12, 0, 0])
      pad.late = i >= 12 ? 44 : 0
      pad.frame(['KeyW'])
    }
    if (heard === 'before') pad.answer()
    const [x, , z] = me.feet!.at
    me.standAt([x + 4, FLOOR, z])
    if (heard === 'after') pad.answer()
    for (let i = 0; i < 300; i++) { pad.late = i ? 0 : stall; pad.frame() }
    const at = me.feet!.at, off = Math.hypot(at[0] - x - 4, at[2] - z)
    assert.ok(off < 0.3 && Math.abs(at[1] - FLOOR) < 0.5, `poses ${poses}, push ${push}, answer ${heard}, next ${stall} late: ${off} away, ${at[1] - FLOOR} up`)
  }
})

for (const fps of [30, 60, 144, 240]) test(`${fps} Hz • put elsewhere as its launch is accepted, a body does not jump there`, () => {
  for (const poses of [false, true]) {
    const pad = workerPad({ fps, poses }), { me } = pad
    for (let i = 0; i < fps; i++) pad.frame()
    const [x, y, z] = me.feet!.at
    let launches = 0, apex = 0
    me.requestGroundJump(60, () => { launches++; me.standAt([x + 4, y, z]) })
    for (let i = 0; i < fps * 2; i++) { pad.frame(); apex = Math.max(apex, me.feet!.at[1] - y) }
    assert.equal(launches, 1)
    assert.ok(apex < 0.5 && Math.abs(me.feet!.at[0] - x - 4) < 0.5, `poses ${poses}: rose ${apex}, ${me.feet!.at[0] - x} along`)
  }
})

test('60 Hz • put on the floor as the page walks it up, with its late answer still to come, a body stays there', () => {
  for (const when of [3, 8]) {
    const { me, pad, action, frame } = rig(60, { poses: true })
    for (let i = 0; i < 60; i++) frame(i >= 6)
    const [x, y, z] = me.feet!.at
    let apex = 0
    for (let i = 0; i < 180; i++) {
      pad.late = i ? 0 : 12
      if (i === when) me.standAt([x + 4, y, z])
      if (i) frame(); else assert.equal(action.step(false, 1 / 60, () => pad.frame()), 60)
      if (i >= 14) apex = Math.max(apex, me.feet!.at[1] - y)
    }
    assert.ok(apex < 0.5, `put there after ${when} frames: rose ${apex}`)
  }
})

test('60 Hz • in the pose of a car entry, put elsewhere before or after its late answer, a body has no speed after it', () => {
  for (const when of [3, 8]) for (const heardFirst of [false, true]) {
    const pad = workerPad({ fps: 60, poses: true }), { me } = pad
    for (let i = 0; i < 60; i++) pad.frame()
    const [x, y, z] = me.feet!.at, to: [number, number, number] = [x + 4, y, z]
    pad.late = 12
    me.requestGroundJump(60)
    for (let i = 0; i < when; i++) pad.frame()
    me.carEntryPose = { at: to, yaw: 0 } as unknown as Me['carEntryPose']
    if (heardFirst) pad.answer()
    me.standAt(to)
    if (!heardFirst) pad.answer()
    pad.late = 0
    pad.physics(undefined, 2)
    me.carEntryPose = null
    let apex = 0
    for (let i = 0; i < 120; i++) { pad.frame(); apex = Math.max(apex, me.feet!.at[1] - y) }
    assert.ok(apex < 0.5, `after ${when} frames, answer ${heardFirst ? 'before' : 'after'}: rose ${apex}`)
  }
})

test('straight after it is put elsewhere a body jumps as high as ever, and a push is not lost', () => {
  for (const [fps, before, late] of [[240, 13, 1], [60, 3, 3], [60, 8, 8]] as const) for (const heardFirst of [false, true]) {
    const at = `${fps} Hz, after ${before} frames, answer ${heardFirst ? 'before' : 'after'}`
    for (const launch of [false, true]) {
      const jump = placedRise({ fps, before, late, heardFirst, launch, next: 'Space' })
      assert.ok(jump > 6.5 && jump < 8, `${at}, ${launch ? 'launched' : 'standing'} before: jumped ${jump}`)
    }
    for (const stall of [0, fps / 5]) {
      const pushed = placedRise({ fps, before, late, heardFirst, next: 'push', stall }), still = placedRise({ fps, before, late, heardFirst, launch: false, next: 'push', stall })
      assert.ok(still > 2 && Math.abs(pushed - still) < 1, `${at}, ${stall} late: pushed ${pushed}, from a stand ${still}`)
    }
  }
})

/** The page makes the jump itself during a stall, and the core has the body back for one step: on the floor still, by its word. */
function givenBack(press: boolean) {
  const pad = workerPad({ fps: 240, poses: true }), { me } = pad
  for (let i = 0; i < 120; i++) pad.frame(['KeyW'])
  const floor = me.feet!.at[1]
  pad.late = 1000
  for (let i = 0; i < 29; i++) pad.frame(['KeyW'])
  me.requestGroundJump(60)
  pad.frame(['KeyW'])
  assert.ok(me.aloft)
  pad.answer()
  if (press) pad.press('Space')
  pad.late = 0
  assert.equal(pad.physics(undefined, 1), 1)
  assert.ok(!me.aloft)
  return { me, rise: (late: number) => {
    let apex = 0
    for (let i = 0; i < 312; i++) { pad.late = i ? 0 : late; pad.frame(['KeyW']); apex = Math.max(apex, me.feet!.at[1] - floor) }
    return apex
  } }
}

test('240 Hz • Space pressed as the core gets a launched body back does not add to the launch', () => {
  const apex = givenBack(true).rise(0)
  assert.ok(apex > 55 && apex < 61, `rose ${apex}`)
})

test('240 Hz • an interruption leaves a launch the page has made itself alone', () => {
  const { me, rise } = givenBack(false)
  me.out = true; me.out = false
  const apex = rise(34)
  assert.ok(apex > 55 && apex < 61, `rose ${apex}`)
})

test('240 Hz • put elsewhere in a stall, a body is not drawn on along its old way up', () => {
  const { me, pad } = rig(240, { poses: true })
  for (let i = 0; i < 180; i++) pad.frame()
  const [x, y, z] = me.feet!.at
  me.requestGroundJump(60)
  for (let i = 0; i < 13; i++) { pad.late = i === 12 ? 44 : 0; pad.frame() }
  const from = me.feet!.at[1]
  me.standAt([x + 4, y, z])
  let extra = 0
  pad.late = 0
  for (let i = 13; i < 56; i++) { pad.frame(); extra = Math.max(extra, me.feet!.at[1] - from) }
  assert.ok(extra < 0.5, `rose ${extra} more`)
})

test('whatever ended a launch, the next ordinary jump is no higher than an ordinary one', () => {
  const ends: [string, (me: Me) => void][] = [...interruptions, ['nothing else', () => {}], ['place', me => { const [x, y, z] = me.feet!.at; me.standAt([x + 4, y, z]) }], ['new body', me => { me.walk(false); me.walk(true) }]]
  const told: string[] = []
  let cases = 0
  for (const fps of [30, 60, 240]) for (const poses of [false, true]) for (const roof of [0, 18, 24]) for (const [name, end] of ends) for (const count of [0, 1, 8]) {
    // Answers prompt, or one of the first four after Space late, or all of them.
    for (const [which, seconds] of [[-1, 0], [0, 0.13], [1, 0.13], [2, 0.13], [3, 0.2], [Infinity, 0.06]] as const) {
      // One case in thirteen, which still meets every value of each: all of them take most of a minute.
      if (cases++ % 13) continue
      const rise = (launched: boolean) => {
        const pad = workerPad({ fps, poses }), { me } = pad, walk = ['KeyW'], over = [[-60, roof, -60, 60, roof + 2, 200]]
        for (let i = 0; i < fps / 3; i++) pad.frame(walk)
        if (roof) pad.put(over, 8)
        if (launched) me.requestGroundJump(60)
        me.frame(1 / fps)
        pad.physics(undefined, count)
        end(me)
        let waited = 0
        do { pad.frame(walk); waited++ } while (waited < fps * 3 && (!me.feet || me.aloft || me.isDown || waited < fps * (roof ? 0.1 : 1.3)))
        if (roof) pad.put(over, 0)
        const from = me.feet!.at[1]
        let apex = 0
        for (let i = 0; i < fps; i++) {
          pad.late = i === which || which === Infinity ? Math.round(seconds * fps) : 0
          pad.frame(i ? walk : ['KeyW', 'Space'])
          if (me.feet) apex = Math.max(apex, me.feet.at[1] - from)
        }
        return apex
      }
      // The same in every other way, with no launch before it. Where a step falls in the frame is worth about a cell.
      const after = rise(true), ordinary = rise(false)
      if (after > ordinary + 1.5 || (which < 0 && after < 6)) told.push(`${fps} Hz, poses ${poses}, roof ${roof}, ${name}, ${count} steps, answer ${which} late: rose ${after.toFixed(2)}, an ordinary one ${ordinary.toFixed(2)}`)
    }
  }
  assert.deepEqual(told.slice(0, 20), [], `${told.length} of ${Math.ceil(cases / 13)}`)
})
