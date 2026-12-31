import assert from 'node:assert/strict'
import test from 'node:test'
import { createChargedJump } from '../../characters/charged-jump.ts'
import type { Me } from '../../../engine/page/person.ts'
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
      frame() // the button is up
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

const interruptions: [string, (me: Me) => void][] = [
  ['knockdown', me => { me.down(1); me.down(0) }],
  ['tumble', me => { me.tumble = { at: me.feet!.at, yaw: 0 } as unknown as Me['tumble']; me.tumble = null }],
  ['car entry', me => { me.carEntryPose = { at: me.feet!.at, yaw: 0 } as unknown as Me['carEntryPose']; me.carEntryPose = null }],
  ['jetpack', me => { assert.ok(me.ignite()); me.cut() }],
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
      assert.equal(fired, again ? 1 : 0)
    }
  })
}

test('60 Hz • Space during takeoff is spent, not kept for later', () => {
  const { put, frame, release, rise } = rig(60), roof = [[-60, 18, -60, 60, 20, 200]]
  put(roof, 8)
  release()
  frame(false, ['Space'])
  put(roof, 0)
  assert.ok(rise(60) < 1.5)
})

test('60 Hz • upstairs under a ceiling a stopped launch holds nothing back for longer than a quarter second', () => {
  const blocks: number[][] = []
  for (let s = 0; s < 40; s++) blocks.push([-40, 0, 15 + s * 4, 40, s + 1, 19 + s * 4], [-40, s + 18, 15 + s * 4, 40, s + 22, 19 + s * 4])
  const { me, frame, launches } = rig(60, { blocks }), walk = ['KeyW']
  for (let i = 0; i < 60; i++) frame(i >= 45, walk)
  frame(false, walk)
  assert.equal(launches(), 1)
  for (let i = 0; i < 20; i++) {
    const y = me.feet!.at[1]
    frame(false, walk)
    assert.ok(!me.aloft && me.feet!.at[1] > y, 'neither leaves the stairs nor stops rising')
  }
  frame(true, walk)
  frame(false, walk)
  assert.equal(launches(), 2)
})

test('a request is refused without a place, out, dead, tilted, getting up and in shared play', () => {
  let dead = false, fired = 0
  const { me, pad } = rig(60, { dead: () => dead })
  const request = () => { ask(me, () => { fired++ }); pad.frame() }
  me.out = true
  request()
  me.out = false
  dead = true
  request()
  dead = false
  me.down(10)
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
  pad.physics(told => ({ ...told, moves: [] }))
  assert.ok(me.id && !me.feet)
  request()
  assert.equal(fired, 0)
  for (let i = 0; i < 30; i++) pad.frame()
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

test('60 Hz • a quarter second up in a stall the takeoff is over, and Space opens a canopy as after any jump', () => {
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
