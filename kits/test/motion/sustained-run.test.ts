// #2969, test 2969-sustained-01. Switch-off runs are today's baseline and the
// controls are real runs with one thing changed. Switch-on runs need the core
// rule and are skipped, by name, until the built core has it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { MAT } from '../../../engine/page/ray-hit.ts'
import { poweredStrike, SUSTAINED_MASS, type Striker } from '../../combat/powered-strike.ts'
import { LIMITS, missingRule, orders, rates, sustainedRun, verdict, type Options, type Run } from './sustained-run.ts'

// --- the gesture alone ---

// A wall at z=0 whose near face is at z=1, and another behind it.
function probe() {
  const blasts: number[][] = [], walls = new Set([0, -2]), floor = { top: 0 }
  const step = poweredStrike({
    world_stops: (_x, y, z) => Number(walls.has(z) || y < floor.top),
    world_kind: () => MAT.PLASTER,
    bodies_blast(...args) { blasts.push(args); return 0 },
  })
  const at = (z: number, speed: number, smashed?: number): Striker => ({ at: [0, 0, z], yaw: 0, speed, smashed })
  const hold = (seconds: number, rate: number, runner: Striker) => {
    for (let i = 0; i < Math.round(seconds * rate); i++) assert.equal(step(1 / rate, true, runner), null)
  }
  return { blasts, walls, floor, step, at, hold }
}

for (const rate of rates) {
  test(`a full charge at a run sustains until release (${rate} Hz)`, () => {
    const { step, at, hold, blasts } = probe()
    const frames = (s: number) => Math.round(s * rate)
    step(1 / rate, true, at(50, 70)) // the down sample adds no time
    for (let i = 1; i < frames(0.5); i++) { step(1 / rate, true, at(50, 70)); assert.equal(step.sustained(), false, 'still charging') }
    step(1 / rate, true, at(50, 70))
    assert.ok(step.sustained())
    hold(0.3, rate, at(5, 12, 0))
    assert.ok(step.sustained(), 'a wall may take speed without ending it')
    hold(1 / rate, rate, at(4, 20, 1))
    hold(0.1, rate, at(4, 60, 0))
    // Whatever stands in front now, the power is spent.
    assert.deepEqual(step(1 / rate, false, at(3, 60)), { outcome: 'through' })
    assert.equal(step.sustained(), false)
    for (let i = 0; i < frames(0.3); i++) assert.equal(step(1 / rate, false, at(3, 70)), null)
    assert.deepEqual(blasts, [])
    // A fresh press starts clean.
    step(1 / rate, true, at(3, 0))
    assert.equal(step(1 / rate, false, at(3, 0))?.outcome, 'hit')
    assert.deepEqual(blasts, [[0, 11, 0, 1, -1, 0]])
  })
}

test('a break told only with the release step still spends the power', () => {
  const { step, at, hold, blasts } = probe()
  hold(0.7, 60, at(5, 70, 0))
  assert.equal(step(1 / 60, false, at(4, 60, 1))?.outcome, 'through')
  assert.deepEqual(blasts, [])
})

test('what someone else breaks, and a break before the run, leave the strike as it was', () => {
  const { step, at, hold, walls, blasts } = probe()
  hold(0.7, 60, at(5, 70, 0))
  walls.delete(0)
  const hit = step(1 / 60, false, at(5, 70, 0))
  assert.ok(hit?.outcome === 'hit' && hit.mode === 'charge')
  assert.deepEqual(blasts, [[0, 11, -2, 5, -1, 0]])
  hold(0.7, 60, at(5, 40, 1)) // a count while not sustained is not this run's
  assert.equal(step(1 / 60, false, at(5, 40))?.outcome, 'hit')
})

test('a sustained run that broke nothing releases as before, told a count or not', () => {
  for (const smashed of [0, undefined]) {
    const { step, at, hold, blasts } = probe()
    hold(0.7, 60, at(5, 70, smashed))
    assert.ok(step.sustained())
    const hit = step(1 / 60, false, at(5, 0, smashed))
    assert.ok(hit?.outcome === 'hit' && hit.mode === 'charge')
    assert.deepEqual(blasts, [[0, 11, 0, 5, -1, 0]])
    // Nothing in reach: the swing stays open, then misses.
    hold(0.7, 60, at(50, 70, smashed))
    assert.equal(step(0.1, false, at(50, 70)), null)
    assert.equal(step.sustained(), false, 'off while the swing is open')
    assert.equal(step(0.1, false, at(50, 70)), null)
    assert.equal(step(0.1, false, at(50, 70))?.outcome, 'miss')
    assert.equal(blasts.length, 1)
  }
})

test('only a run starts it, and every cancel ends it', () => {
  const { step, at, hold, blasts } = probe()
  hold(2, 60, at(50, 54.9))
  assert.equal(step.sustained(), false, 'standing charge, walk or jog')
  hold(0.1, 60, at(50, 55))
  assert.ok(step.sustained(), 'charge first, then run')
  for (const stop of ['air', 'cancel', 'bad dt']) {
    step(0.01, false, null, true)
    hold(0.7, 60, at(50, 70))
    assert.ok(step.sustained(), stop)
    assert.equal(step(stop === 'bad dt' ? NaN : 1 / 60, true, stop === 'air' ? null : at(50, 70), stop === 'cancel')?.outcome, 'cancelled')
    assert.equal(step.sustained(), false, stop)
    hold(0.7, 60, at(50, 70))
    assert.equal(step.sustained(), false, 'needs a fresh press')
  }
  assert.deepEqual(blasts, [])
})

// Footing lost for nothing known. `dts` may be uneven, as when the mover answers for several steps at once.
const falls = (z: number, y = 0): Striker => ({ at: [0, y, z], yaw: 0, speed: 70, smashed: 0, aloft: true })
const gaps: [string, number[], boolean][] = [
  ...rates.flatMap((rate): [string, number[], boolean][] => [
    [`0.1 s at ${rate} Hz`, Array(Math.round(0.1 * rate)).fill(1 / rate), true],
    [`0.2 s at ${rate} Hz`, Array(Math.round(0.2 * rate)).fill(1 / rate), false],
  ]),
  ['0.15 s exactly', Array(18).fill(1 / 120), true],
  ['one step over', Array(19).fill(1 / 120), false],
  ['0.1 s in one answer', [0.1], true],
  ['0.15 s in uneven answers', [0.1, 0.05], true],
  ['0.2 s in two answers', [0.1, 0.1], false],
]
for (const [name, dts, kept] of gaps) test(`without footing for ${name}: ${kept ? 'the run goes on' : 'it is over'}`, () => {
  const { step, at, hold, blasts } = probe()
  hold(0.7, 60, at(50, 70, 0))
  const said = dts.map(dt => { const r = step(dt, true, falls(50)); assert.equal(step.sustained(), false, 'no strength in the air'); return r })
  assert.deepEqual(said.filter(Boolean), kept ? [] : [{ outcome: 'cancelled' }])
  assert.equal(step(1 / 60, true, at(50, 70)), null)
  assert.equal(step.sustained(), kept, 'the first answer with footing')
  assert.deepEqual(blasts, [])
})

// A slow page hears of a tenth of a second at a time, and only how it ended. The core says how long the feet were off.
const told: [string, [seconds: number, aloft: boolean][], boolean][] = [
  ['0.11 s over two answers of 0.1 s', [[0.02, true], [0.11, true], [0.11, false]], true],
  ['0.11 s within one', [[0.11, false]], true],
  ['0.14 s, landing in the third', [[0.03, true], [0.13, true], [0.14, false]], true],
  ['0.16 s and still falling', [[0.06, true], [0.16, true]], false],
  ['0.17 s, landed between two answers', [[0.1, true], [0.17, false]], false],
]
for (const [name, answers, kept] of told) test(`the core counts ${name}: ${kept ? 'the run goes on' : 'it is over'}`, () => {
  const { step, at, hold, blasts } = probe()
  hold(0.7, 60, at(50, 70, 0))
  const said = answers.map(([footless, aloft]) => step(0.1, true, { ...at(50, 70, 0), aloft, footless }))
  assert.deepEqual(said.filter(Boolean), kept ? [] : [{ outcome: 'cancelled' }])
  assert.equal(step(1 / 60, true, { ...at(50, 70, 0), footless: 0 }), null)
  assert.equal(step.sustained(), kept)
  assert.deepEqual(blasts, [])
})

test('each stretch has its own time, and only the way down counts as a step', () => {
  const { step, at, hold, floor } = probe()
  hold(0.7, 60, at(50, 70, 0))
  for (let stair = 1; stair <= 5; stair++) {
    for (let i = 0; i < 6; i++) assert.equal(step(1 / 60, true, falls(50, -3 * (stair - 1))), null)
    floor.top = -3 * stair
    assert.equal(step(1 / 60, true, { ...at(50, 70, 0), at: [0, floor.top, 50] }), null)
    assert.ok(step.sustained(), `stair ${stair}`)
  }
  // A bounce leaves the floor upwards, whatever threw it.
  assert.equal(step(1 / 60, true, falls(50, floor.top + 0.5)), null)
  assert.equal(step(1 / 60, true, falls(50, floor.top + 1.5))?.outcome, 'cancelled')
})

test('off a roof, or for a known reason, it ends with the first answer', () => {
  for (const why of ['roof', 'known'] as const) {
    const { step, at, hold, floor } = probe()
    hold(0.7, 60, at(50, 70, 0))
    if (why === 'roof') floor.top = -5
    assert.equal(step(1 / 120, true, why === 'roof' ? falls(50) : null)?.outcome, 'cancelled', why)
  }
})

test('before the run is sustained any loss of footing cancels at once', () => {
  for (const [held, speed] of [[0.1, 0], [0.1, 70], [0.7, 0], [0.7, 54]]) {
    const { step, at, hold } = probe()
    hold(held, 60, at(50, speed))
    assert.equal(step(1 / 120, true, falls(50))?.outcome, 'cancelled', `${held} s at ${speed}`)
  }
})

test('letting go without footing strikes nothing, then or on landing', () => {
  for (const broke of [0, 1]) for (const told of ['in the air', 'on landing', 'leaving the floor'] as const) {
    const { step, at, hold, blasts } = probe()
    hold(0.7, 60, at(5, 70, 0))
    hold(1 / 60, 60, at(5, 70, broke))
    if (told !== 'leaving the floor') assert.equal(step(1 / 60, true, falls(5)), null)
    // (A wall stands in reach all along.)
    const end = step(1 / 60, false, told === 'on landing' ? at(5, 70, 0) : falls(5))
    assert.equal(end?.outcome, broke ? 'through' : 'cancelled', told)
    for (let i = 0; i < 20; i++) assert.equal(step(1 / 60, false, at(5, 70, 0)), null)
    assert.deepEqual(blasts, [])
  }
})

// --- today's baseline ---

const has = (run: Run, ...reasons: string[]) => {
  const why = verdict(run)
  for (const r of reasons) assert.ok(why.includes(r), `expected ${r} in ${why}`)
}

for (const fps of rates) {
  for (const order of ['plaster-glass', 'glass-plaster', 'wood-plaster'] as const) {
    test(`switch off, ${order} at ${fps} Hz: the first intact wall stops the run`, () => {
      const run = sustainedRun({ order, fps }), stop = run.atRelease
      assert.ok(stop)
      assert.ok(Math.abs(stop.shortOf) < 0.5 && Math.abs(stop.speed) < 0.01, 'standing at the face')
      assert.ok(stop.minSpeed < 1)
      assert.deepEqual(stop.cellsLost, [0, 0])
      has(run, 'switch-off', 'not-crossed', 'stopped')
    })
  }
  test(`one early release on plaster at ${fps} Hz is no passage`, () => {
    const run = sustainedRun({ order: 'plaster-glass', fps, press: 'early' }), [plaster, glass] = run.walls
    assert.equal(run.events[0].outcome, 'hit')
    assert.equal(plaster.removed.deepest, 2)
    assert.notEqual(plaster.crossing, 'cleared', 'the hole is too small for the body')
    assert.equal(glass.exit, null)
    has(run, 'not-crossed', 'stopped', 'strike-blast')
  })
}

// --- what the verdict must refuse ---

// Two separate taps through two panes is the nearest thing to a pass the core
// can do today. It fails for these reasons and no others, so each change below
// shows its own reason.
const taps: Options = { materials: ['glass', 'glass'], press: 'taps' }
const TAPS = ['not-by-runner', 'presses', 'strike-blast', 'switch-off', 'walls']

for (const fps of rates) test(`two presses at ${fps} Hz fail only for how they were done`, () => {
  assert.deepEqual(verdict(sustainedRun({ ...taps, fps })), TAPS)
})

const controls: [string, Options, string[]][] = [
  ['a hole that was there before', { ...taps, holes: 'body' }, ['not-intact', 'not-crossed']],
  ['no wall at all', { ...taps, holes: 'all' }, ['not-intact', 'not-crossed']],
  ['stop and restart between the walls', { ...taps, pause: true }, ['keys', 'stopped']],
  ['a launched runner', { ...taps, kick: [0, 60, 0] }, ['launched']],
  ['a runner thrown sideways', { ...taps, kick: [40, 0, 0] }, ['sideways']],
  ['a missing column', { ...taps, column: 'missing' }, ['column']],
  ['a broken column', { ...taps, column: 'broken' }, ['column']],
  ['a wall blasted open while the runner stands', { blast: true }, ['not-crossed', 'stopped', 'keys']],
  ['steering round the walls', { detour: true }, ['not-crossed', 'sideways']],
  ['vaulting the walls', { low: true }, ['traversal', 'not-crossed']],
]
for (const [name, options, reasons] of controls) test(`refused: ${name}`, () => {
  const run = sustainedRun(options)
  if (options.blast) assert.ok(run.walls[0].removed.own > 0, 'the wall did break')
  if (options.detour) assert.ok(run.walls.every(w => w.exit), 'the runner did get past')
  if (options.low) assert.ok(run.log.some(f => f.take?.startsWith('vault')))
  has(run, ...reasons)
})

test('refused: missing frames', () => {
  const run = sustainedRun(taps)
  for (const log of [run.log.toSpliced(100, 1), run.log.slice(0, -1), run.log.slice(1)]) {
    assert.deepEqual(verdict({ ...run, log }), [...TAPS, 'missing-frames'].sort())
  }
})

test('cancel and miss on a run leave everything standing', () => {
  for (const [press, outcome] of [['cancel', 'cancelled'], ['between', 'miss']] as const) {
    const run = sustainedRun({ holes: 'all', press })
    assert.deepEqual(run.events.map(e => e.outcome), [outcome])
    assert.equal(run.column?.removed, 0)
  }
})

// --- measures that need no rule: open ground and ready-made holes ---

test('the way back is a walk through both holes to the start', () => {
  const { back } = sustainedRun({ holes: 'body', after: 'back' })
  assert.ok(back && back.height < 0.1, 'level')
  walkedBack(back)
})
function walkedBack(back: Run['back']) {
  assert.ok(back)
  assert.ok(back.home)
  assert.deepEqual(back.holes, ['doorway', 'doorway'])
  assert.deepEqual(back.takes, [])
  assert.ok(back.topSpeed < 20, 'a walk')
  assert.ok(back.sideways < LIMITS.sideways && back.height <= LIMITS.rubble, `${back.height} cells up`)
  assert.equal(back.mass, 0)
}

// --- the sustained run itself ---

const skip = missingRule() ?? false
for (const fps of rates) {
  for (const order of Object.keys(orders) as (keyof typeof orders)[]) {
    test(`one hold through ${order}, stopped by steel, at ${fps} Hz`, { skip }, () => {
      const run = sustainedRun({ order, fps, on: true }), off = sustainedRun({ order, fps })
      assert.deepEqual(verdict(run), [], JSON.stringify(run.walls))
      assert.ok(run.log.some(f => f.mass === SUSTAINED_MASS))
      const inputs = (r: Run) => r.log.map(f => [f.t, f.keys, f.pressed])
      assert.deepEqual(inputs(run), inputs(off), 'only the switch differs')
      assert.deepEqual(run.events.map(e => e.outcome), ['through'], 'letting go at the column fires nothing')
    })
  }
  test(`steering answers after the second wall as on open ground, at ${fps} Hz`, { skip }, () => {
    const through = sustainedRun({ fps, on: true, after: 'steer' }).steer
    const open = sustainedRun({ fps, holes: 'all', after: 'steer' }).steer
    assert.ok(through?.delay && through.arrives && open?.delay && open.arrives, 'the heading turned')
    assert.ok(through.delay <= open.delay + 1 / fps + 1e-9)
    assert.ok(through.arrives <= Math.min(0.5, open.arrives + 2 / fps))
  })
  for (const order of Object.keys(orders) as (keyof typeof orders)[]) {
    test(`walk back through the holes the run made in ${order}, at ${fps} Hz`, { skip }, () => {
      walkedBack(sustainedRun({ order, fps, on: true, after: 'back' }).back)
    })
  }
  test(`through walls lower than the fist, letting go still fires nothing, at ${fps} Hz`, { skip }, () => {
    const run = sustainedRun({ fps, on: true, tall: 9 })
    assert.ok(run.walls.every(w => w.broken))
    assert.deepEqual(run.events.map(e => e.outcome), ['through'])
    assert.equal(run.column?.removed, 0)
  })
  test(`refused: doorways somebody else opened ahead of the runner, at ${fps} Hz`, { skip }, () => {
    for (const on of [true, false]) {
      const run = sustainedRun({ fps, on, opened: true })
      // They broke nothing, so their strike was not spent and lands on the column.
      assert.deepEqual(run.events.map(e => e.outcome), ['hit'])
      assert.deepEqual(verdict(run), on ? ['column', 'not-by-runner'] : ['column', 'not-by-runner', 'switch-off'])
    }
  })
  test(`refused: the same doorways behind a pane of glass the runner does break, at ${fps} Hz`, { skip }, () => {
    for (const order of ['plaster-glass', 'glass-plaster'] as const) {
      const run = sustainedRun({ order, fps, on: true, opened: true, pane: true })
      // They did go through something, twice, so the strike is spent and the column stands. Only the walls were not theirs.
      assert.deepEqual(run.events.map(e => e.outcome), ['through'])
      assert.deepEqual(verdict(run), ['not-by-runner'])
      assert.deepEqual(run.walls.map(w => w.broken), [0, 0])
    }
  })
  for (const press of ['between', 'cancel'] as const) {
    test(`${press === 'between' ? 'letting go' : 'cancel'} between the walls: the second stops the run, at ${fps} Hz`, { skip }, () => {
      const run = sustainedRun({ fps, on: true, press }), [first, second] = run.walls
      assert.equal(first.crossing, 'cleared')
      assert.equal(second.exit, null)
      assert.equal(second.removed.own + second.removed.elsewhere, 0)
      assert.deepEqual(run.events.map(e => e.outcome), [press === 'between' ? 'through' : 'cancelled'])
    })
  }
}

// Seen live (2969-sustained-02): a 3-cell step down behind the first wall takes the
// footing for some 0.1 s. The verdict still calls that a launch and sees the strength
// withheld there. Nothing else may be wrong with the run.
const DOWN = ['launched', 'switch-off']
const gap = (run: Run) => run.log.filter(f => f.t > 1 && !f.grounded)
for (const fps of rates) {
  test(`one hold over a 3-cell step down behind the first wall, at ${fps} Hz`, { skip }, () => {
    const run = sustainedRun({ fps, on: true, floor: { by: -3, from: 'first' } }), air = gap(run)
    assert.deepEqual(verdict(run), DOWN)
    assert.deepEqual(run.events.map(e => e.outcome), ['through'])
    assert.ok(air.length / fps >= 0.1 && air.length / fps <= 0.15)
    // A frame's mass was set after the frame before it: none from the second frame in the air to the first back on the floor.
    for (const f of air) assert.equal(run.log[f.frame].mass, 0, 'no strength without footing')
    assert.equal(run.log[air.at(-1)!.frame + 1].mass, SUSTAINED_MASS, 'back with the first step on the floor')
  })
  test(`a 4-cell step down ends it, at ${fps} Hz`, { skip }, () => {
    const run = sustainedRun({ fps, on: true, floor: { by: -4, from: 'first' } }), [first, second] = run.walls
    assert.equal(first.crossing, 'cleared')
    assert.deepEqual(run.events.map(e => e.outcome), ['cancelled'])
    assert.equal(second.broken + second.removed.own + second.removed.elsewhere, 0)
  })
  test(`footing back 2 cells before the second wall is in time, at ${fps} Hz`, { skip }, () => {
    const run = sustainedRun({ fps, on: true, floor: { by: -3, from: 13 } }), [, second] = run.walls
    const landed = run.log[gap(run).at(-1)!.frame]
    const front = second.near - landed.travel - 1.5 // the body is 3 deep
    assert.ok(front > 0 && front <= 4, `${front} cells before the face`)
    assert.deepEqual(verdict(run), DOWN)
  })
  test(`still in the air at the second wall: it stands, at ${fps} Hz`, { skip }, () => {
    const run = sustainedRun({ fps, on: true, floor: { by: -3, from: 8 } })
    assert.equal(run.walls[1].exit, null)
    assert.equal(run.walls[1].broken, 0)
  })
  // The floor falls away 3 cells before the face, so they come to it just as the feet leave the edge. No strength without
  // footing, at any rate: at 30 Hz they once had it for the rest of the step that began on the floor.
  test(`a drop 3 cells before the second wall: it stands, at ${fps} Hz`, { skip }, () => {
    const run = sustainedRun({ fps, on: true, floor: { by: -3, from: 3 } }), [first, second] = run.walls
    assert.ok(first.broken, 'the hold was good until there')
    assert.equal(second.exit, null)
    assert.equal(second.broken + second.removed.own + second.removed.elsewhere, 0)
    assert.ok(gap(run).length, 'they did leave the floor')
  })
  for (const [name, options] of Object.entries({
    'between the walls': { jump: 145 }, 'off the step': { jump: 124, floor: { by: -3, from: 'first' } },
  } satisfies Record<string, Options>)) {
    test(`a jump ${name} ends it at once, at ${fps} Hz`, { skip }, () => {
      const run = sustainedRun({ fps, on: true, ...options }), [first, second] = run.walls
      const space = run.log.find(f => f.keys.includes('Space'))
      assert.equal(first.crossing, 'cleared')
      assert.equal(second.broken, 0)
      assert.deepEqual(run.events.map(e => e.outcome), ['cancelled'])
      // (With a wall ahead the page keeps Space for the climb, and leaves the floor when that is due.)
      const left = run.log.find(f => space && f.t > space.t && (!f.grounded || f.take))
      assert.ok(space && left && run.events[0].t <= left.t + 1e-9, `${run.events[0].t} after ${left?.t}`)
    })
  }
  // As a street lies above a yard, or a sidewalk above a shop floor.
  for (const by of [2, 3]) for (const from of ['first', 'second'] as const) {
    test(`a ${by}-cell step up right behind the ${from} wall, at ${fps} Hz`, { skip }, () => {
      const run = sustainedRun({ fps, on: true, floor: { by, from } })
      // (Higher than the floor it started from is what the verdict calls a launch. Behind the second wall it is past looking.)
      assert.deepEqual(verdict(run), from === 'first' ? ['launched'] : [])
      assert.deepEqual(run.events.map(e => e.outcome), ['through'])
      assert.equal(gap(run).length, 0, 'the legs take it, feet on the floor')
      assert.ok(Math.abs(run.log.at(-1)!.rise - by) < 0.5)
    })
  }
}

test('steering on open ground is the measure to match', () => {
  for (const fps of rates) {
    const { steer } = sustainedRun({ fps, holes: 'all', after: 'steer' })
    assert.ok(steer?.delay && steer.delay <= 0.1 && steer.arrives && steer.arrives <= 0.5, JSON.stringify(steer))
  }
})
