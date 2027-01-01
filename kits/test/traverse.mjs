// Going over, up and across things on foot (#2498), on the built core: what move the body picks for what stands ahead, where
// it takes it, and that it neither goes through anything nor is left hanging in the air. The moves here are drawn with a
// ruler (`RULED`), so that this holds whatever the recordings are; kits/test/traversal-clips.mjs holds the recordings themselves.
import assert from 'node:assert/strict'
import { createDecks } from '../../engine/page/decks.ts'
import { BODY } from '../../engine/page/person.ts'
import { Section, createTraverse, isEnd, movesFor, readAhead } from '../../engine/page/traverse.ts'
import { FLOOR, RULED, course, onCar, outline } from './motion/course.mjs'
import { breachApproach } from './motion/breach.ts'
import { checkBreachBystanders } from './motion/breach-bystanders.ts'
import { compareDebris } from './motion/breach-debris.ts'

const FAST = ['KeyW', 'ShiftLeft']
/** Runs a course by `keys(state)` for `seconds`, and tells what happened. The page's clock goes a frame a step, as for who plays: by the
 *  real one a run is over in a moment, and the grace for a jump past an edge (0.12 s, person.ts) never is (#3094). */
function run({ seconds = 4, fps = 60, keys, can = null, ...o }) {
  const c = course({ takes: RULED, fps, ...o }), rows = []
  if (can) c.me.can = can
  let last = { t: 0, at: [0, 0, 0], take: null }
  const real = performance.now
  let now = performance.now()
  performance.now = () => now
  try { for (let i = 0; i < seconds * fps; i++) { now += 1000 / fps; rows.push(last = c.step(keys(last, c))) } } finally { performance.now = real }
  const did = rows.map((r) => r.take).filter((t, i, all) => t && t !== all[i - 1]), busy = rows.filter((r) => r.take).length / fps
  return { heard: c.heard, rows, did, busy, end: rows.at(-1), high: Math.max(...rows.map((r) => r.at[1])) }
}
/** The furthest the body's place goes in one frame, and whether it ever stands inside a block. */
/** Whether their chest was ever in one of the blocks (its middle: from 1.1 to 1.5 m over their feet). */
const within = (rows, blocks) => rows.find((r) => blocks.some(([x0, y0, z0, x1, y1, z1]) => r.at[0] > x0 && r.at[0] < x1 && r.at[2] > z0 + 0.6 && r.at[2] < z1 - 0.6 && r.at[1] + 15 > y0 + 0.6 && r.at[1] + 11 < y1 - 0.6))
const smooth = (rows) => Math.max(...rows.slice(1).map((r, i) => Math.hypot(...r.at.map((v, a) => v - rows[i].at[a]))))
const say = (what, r) => console.log(`  ${what}: ${r.did.join(', ') || 'nothing'} (${r.busy.toFixed(1)} s); ends at ${r.end.at.map((v) => (v / 10).toFixed(1)).join(', ')} m, up to ${(r.high / 10).toFixed(1)} m, ${(smooth(r.rows) / 10).toFixed(2)} m a frame at the most`)

// The experiment can change only fragments emitted by the blast. It
// must leave a strong wall standing and an unobstructed sprint alone.
for (const material of ['glass', 'steel', 'brick']) for (const direction of [-1, 1]) {
  const { strike, runs } = compareDebris(material, 60, direction, 0.2, 'struck')
  assert.ok(strike.inside)
  assert.deepEqual(runs.map(r => r.mode), ['normal', 'dust-at-rest', 'remove-at-birth'])
  if (material === 'glass') {
    assert.equal(strike.bodies, 0)
    assert.ok(runs.every(r => r.clearedMs && r.crossing.speedMps >= 6))
    assert.ok(runs.every(r => r.firstLoss === null && r.slowest.speedMps >= 6 && r.stalledMs === 0))
    assert.ok(runs.every(r => r.returnMs > 0 && r.returnMs <= 2000 && r.returnDriftM < 0.1))
  } else if (material === 'steel') {
    assert.ok(runs.every(r => r.crossing === null && r.clearedMs === null))
    assert.ok(runs.every(r => r.returnMs === null && r.returnDriftM === null && r.recoveredMs === null && r.stalledMs > 2000), 'a blocked sprint cannot count as a return')
    assert.ok(runs.every(r => r.firstLoss.speedBeforeMps > 6 && r.firstLoss.depthM < 0 && r.firstLoss.groundedFeet > 0 &&
      r.firstLoss.contacts.some(h => h.other === 0 && h.material === 'steel' && h.pushMps > 5)),
    'identify the opposing world contact from either side')
  } else {
    assert.ok(strike.bodies > 0 && strike.cells >= strike.bodies)
    assert.ok(runs[2].clearedMs && runs[2].crossing.speedMps >= 6)
    assert.ok(runs[1].clearedMs, 'without settled bricks the runner gets through')
    assert.equal(runs[1].refilled, 0)
    assert.equal(runs[2].refilled, 0)
    assert.equal(runs[2].removedCells, strike.cells)
    assert.equal(runs[0].removedCells, 0)
    assert.equal(runs[1].removedCells, 0)
    assert.ok(runs[2].returnMs && runs[2].slowest.speedMps >= 6, 'a clear pad works in reverse too')
  }
}
const rounded = compareDebris('brick', 60, -1, 0.2, 'rounded')
assert.equal(rounded.strike.inside, false, 'rounding the front face puts this shot outside')
assert.ok(rounded.runs[2].clearedMs && rounded.runs[2].crossing.speedMps >= 6)

// Both bystanders should flinch and keep their footing on either face (#2965).
checkBreachBystanders()

// The same runner and wall with only the strike moved to one side (#2961).
// The two shots must both remove glass. Only the first opens the runner's path.
for (const fps of [30, 60, 120]) {
  const hit = breachApproach('glass', fps), miss = breachApproach('offset', fps)
  assert.deepEqual(hit.keyframes.slice(0, fps), miss.keyframes.slice(0, fps))
  assert.equal(hit.keyframes[fps - 1].t, hit.edits[0].t)
  assert.ok([...hit.keyframes, ...miss.keyframes].every(f => Math.abs(f.foot.at[1] - FLOOR) < 1), 'neither runner fell through the pad')
  assert.ok(hit.keyframes[fps - 1].foot.speed > 60, 'at least 6 m/s when the blast lands')
  assert.ok(hit.keyframes.at(-1).foot.at[2] < hit.wall.farZ - 20, 'at least 2 m beyond the wall')
  assert.ok(hit.keyframes.at(-1).foot.speed > 60, 'running on through')
  assert.ok(miss.keyframes.at(-1).foot.at[2] > miss.wall.nearZ, 'stopped on the approach side')
  assert.ok(miss.keyframes.at(-1).foot.speed < 5, 'pressing forward into intact glass')
  const impact = miss.firstImpact
  assert.ok(impact, 'the solver reports an opposing impact for the blocked sprint')
  assert.equal(hit.firstImpact, null, 'no opposing impact through the opening')
  assert.ok(hit.solverSteps.every(row => !row.hits.length && row.speed > 60), 'clear glass preserves solver speed')
  assert.equal(miss.solverSteps[impact.step - fps].hits[0].fragment, null, 'the standing wall has no fragment')
  assert.equal(impact.otherId, 0, 'standing world')
  assert.equal(impact.material, 'glass')
  assert.ok(impact.at[2] >= miss.wall.farZ && impact.at[2] < miss.wall.nearZ)
  assert.equal(impact.candidateCell?.material, 'glass')
  assert.notDeepEqual(impact.candidateCell.at, miss.edits[0].at)
  assert.deepEqual(impact.runner.size, BODY)
  assert.ok(impact.step > fps && impact.t === miss.keyframes[impact.step - 1].t)
  assert.ok(impact.speedBefore > 60 && Math.abs(impact.speedAfter) < 5 && impact.speedLost > 60)
  assert.ok(impact.pushZ > 0 && impact.took > 60, 'the contact itself opposes the sprint')

  // A direct blast one cell into the brick wall (#2965). Debris can slow
  // the runner, but holding forward alone should take them through the gap.
  const brick = breachApproach('brick', fps)
  assert.equal(brick.solverSteps.length, fps * 3 + 1, 'include the pre-blast sample and the full approach')
  assert.ok(brick.solverSteps.every((s, i) => s.step === fps + i && Number.isFinite(s.speed)))
  const debris = brick.solverSteps.flatMap(s => s.hits).filter(h => h.otherId)
  assert.equal(brick.solverSteps.find(s => s.hits.length)?.step, brick.firstImpact?.step)
  // Check the evidence when a brick gets in the way. A clean sprint is valid too.
  if (debris.length) {
    assert.ok(debris.some(h => h.fragment?.bornStep >= fps && h.fragment.cells > 0), 'trace loose bricks to their birth')
    assert.ok(debris.every(h => !h.fragment || h.fragment.forward === null || Number.isFinite(h.fragment.forward)))
  }
  assert.deepEqual(brick.keyframes.slice(0, fps), hit.keyframes.slice(0, fps))
  const through = brick.keyframes.findIndex(f => f.foot.at[2] < brick.wall.farZ - 20)
  assert.ok(through >= 0, `brick at ${fps} Hz: reach 2 m beyond the wall within 4 seconds`)
  const path = brick.keyframes.slice(0, through + 1).map(f => f.foot)
  const x = brick.edits[0].at[0]
  assert.ok(path.every(({ at }) => Math.abs(at[0] - x) <= 10 && at[1] >= FLOOR - 1 && at[1] < FLOOR + 10),
    'through the opening, within a metre of the shot and on the pad or its rubble')
  assert.ok(smooth(path) < 100 / fps, 'no jump in position through the wall')
  if (brick.firstImpact) {
    const { otherId, runner, took, pushZ } = brick.firstImpact
    assert.notEqual(otherId, runner.id)
    if (otherId !== 0) assert.equal(brick.firstImpact.candidateCell, null, 'a body hit cannot identify a standing cell')
    assert.ok(took > 0 && pushZ > 0)
  }
}

// A pistol carried low costs a little of a sprint (it held it to the run of a slower game, 4.3 m/s), and a raised one all of it.
for (const [weapon, least, most] of [[null, 6.9, 7.1], [{}, 6.6, 6.8], [{ strafe: true }, 4.2, 4.4]]) {
  const c = course({ takes: RULED })
  let r
  for (let i = 0; i < 180; i++) { c.me.weapon = weapon; c.me.weaponSpeed = weapon ? 43.2 : null; r = c.step(FAST) }
  const was = r.at[2]
  for (let i = 0; i < 60; i++) r = c.step(FAST)
  const pace = (r.at[2] - was) / 10
  console.log(`  a sprint ${weapon ? weapon.strafe ? 'behind a raised pistol' : 'with a pistol carried low' : 'with empty hands'}: ${pace.toFixed(1)} m/s`)
  assert.ok(pace >= least && pace <= most, `${pace} m/s is not ${least} to ${most}`)
}

for (const own of [false, true]) {
  console.log(own ? 'in a shared world, by the page' : 'alone, by the core')
  const go = (o) => run({ own, ...o })
  // (Before the core has answered there is no body to go anywhere: a page threw on every such frame.)
  assert.ok(Math.abs(go({ late: 5, seconds: 0.5, keys: () => [] }).end.at[1]) < 1, 'asked for and not yet there, a body is left alone')
  const space = (from, to) => (s) => [...FAST, ...(s.at[2] > from && s.at[2] < to ? ['Space'] : [])]
  {
    const r = go({ blocks: [[-60, 0, 120, 60, 10, 123]], keys: space(100, 115) })
    say('a wall 1 m high at a sprint', r)
    assert.ok(/^vault(Speed|Kong)$/.test(r.did[0]) && r.did.length === 1, 'one vault')
    assert.ok(r.end.at[2] > 160 && Math.abs(r.end.at[1]) < 1.5, 'and runs on past it, on the floor')
    assert.ok(r.rows.every((s) => s.at[2] < 120 || s.at[2] > 123 || s.at[1] > -9.5), 'over it and not through it')
    assert.ok(smooth(r.rows) < 2.4, 'and is not thrown along by it')
  }
  {
    // Space held along a row of things to get over was one leap after another, with no step between (#2590). Pressed again it goes at once.
    const row = [[-60, 0, 120, 60, 10, 123], [-60, 0, 150, 60, 10, 153]]
    const gap = (r) => { const took = r.rows.map((s) => !!s.take), off = took.findIndex((t, i) => !t && took[i - 1]); return took.slice(off).findIndex((t) => t) / 60 }
    const holds = go({ blocks: row, keys: (s) => [...FAST, ...(s.at[2] > 100 ? ['Space'] : [])] })
    say('two walls in a row, Space held', holds)
    let was = false
    const taps = go({ blocks: row, keys: (s) => { was = s.take ? false : !was; return [...FAST, ...(s.at[2] > 100 && s.at[2] < 150 && was ? ['Space'] : [])] } })
    say('two walls in a row, Space pressed for each', taps)
    assert.ok(gap(holds) < 0 || gap(holds) >= 0.45, `held on, the next move waits (${gap(holds).toFixed(2)} s)`)
    assert.equal(taps.did.length, 2, 'pressed again, both are gone over')
  }
  {
    const r = go({ blocks: [[-60, 0, 90, 60, 17, 160]], keys: (s) => ['KeyW', ...(s.at[2] > 72 && s.at[2] < 100 ? ['Space'] : [])] })
    say('a block 1.7 m high', r)
    assert.equal(r.did[0], 'mantleHigh')
    assert.ok(r.high > 16.5 && r.rows.some((s) => s.at[2] > 100 && Math.abs(s.at[1] - 17) < 1), 'and stands on it')
  }
  {
    const r = go({ blocks: [[-60, 0, 90, 60, 25, 200]], keys: (s) => ['KeyW', ...(s.at[2] > 72 && s.at[2] < 100 ? ['Space'] : [])] })
    say('a wall 2.5 m high', r)
    assert.equal(r.did[0], 'wallClimb')
    assert.ok(Math.abs(r.end.at[1] - 25) < 1.5, 'and stands on top of it')
  }
  {
    const r = go({ seconds: 14, blocks: [[-60, 0, 90, 60, 90, 200]], keys: (s) => (s.at[1] > 88 ? [] : ['KeyW', 'Space']) })
    say('a bare wall 9 m high, Space held', r)
    assert.ok(r.did.includes('wallUp') && r.did.includes('ledgeClimb'), 'hand over hand, and over its top')
    assert.ok(Math.abs(r.end.at[1] - 90) < 1.5, 'and stands on the roof')
  }
  {
    // Ledges a metre and a half apart that stand out by 2.
    const ledges = [30, 45, 60, 75].map((y) => [-60, y - 1, 88, 60, y, 90])
    const r = go({ seconds: 14, blocks: [[-60, 0, 90, 60, 90, 200], ...ledges], keys: (s) => (s.at[1] > 88 ? [] : ['KeyW', 'Space']) })
    say('the same with ledges', r)
    assert.ok(r.did.filter((d) => d === 'ledgeHop').length >= 3, 'from ledge to ledge')
    assert.ok(Math.abs(r.end.at[1] - 90) < 1.5, 'and stands on the roof')
  }
  for (const [what, blocks] of [
    ['under a bay that begins 2.9 m up and stands out by 0.8', [[-60, 0, 90, 60, 90, 200], [-60, 29, 82, 60, 90, 90]]],
    ['the same with a sill round the bay\'s foot', [[-60, 0, 90, 60, 90, 200], [-60, 31, 82, 60, 90, 90], [-60, 29, 80, 60, 31, 90]]],
  ]) for (const from of [0, 83]) {
    // (`from`: Space all the way there, or not before it already stands against the wall, under the bay.)
    const r = go({ seconds: 14, blocks, keys: (s) => (s.at[1] > 88 ? [] : ['KeyW', ...(s.at[2] > from || s.take || s.at[1] > 3 ? ['Space'] : [])]) })
    say(`a wall ${what}, Space ${from ? 'under it' : 'held'}`, r)
    assert.ok(Math.abs(r.end.at[1] - 90) < 1.5, 'caught by the bay\'s lower edge, from outside, and up onto the roof')
    assert.ok(r.rows.every((s) => s.at[1] < 13 || s.at[1] > 88 || s.at[2] < 82), 'never up through the bay')
    assert.ok(smooth(r.rows) < 2.4, 'and is not thrown there')
  }
  {
    // A shelf overhead, a balcony or an awning: from under it Space did nothing but jump. And a cornice, which is climbed past.
    const stuck = []
    for (const y of [22, 25, 28, 31]) for (const out of [2, 4, 6, 8]) for (const thick of [1, 2, 5]) {
      const r = go({ seconds: 10, blocks: [[-60, 0, 90, 60, 90, 200], [-60, y, 90 - out, 60, y + thick, 90]], keys: (s) => (s.at[1] > 88 ? [] : ['KeyW', 'Space']) })
      if (Math.abs(r.end.at[1] - 90) > 1.5 || smooth(r.rows) > 2.4 || r.rows.some((s) => s.at[2] > 90 - out && s.at[2] < 90 && s.at[1] > y - 11 && s.at[1] < y + thick - 11.5)) stuck.push(`${y} up, ${out} out, ${thick} thick`)
    }
    console.log(`  a wall with a shelf across it, of 48 kinds: ${48 - stuck.length} climbed`)
    assert.deepEqual(stuck, [], 'up over every one, and never through it')
  }
  {
    const r = go({ floor: 100, blocks: [[-60, -30, 145, 60, 0, 300]], keys: space(60, 104) })
    say('a gap of 4.5 m between two roofs at a sprint', r)
    assert.equal(r.did[0], 'leap')
    assert.ok(r.end.at[2] > 160 && Math.abs(r.end.at[1]) < 1.5, 'and is on the other')
  }
  // What stands in the way of a move once it is under way stops it: nobody goes through a wall, at any frame rate.
  for (const fps of [30, 120]) {
    const leap = go({ fps, floor: 100, blocks: [[-60, -30, 145, 60, 0, 300], [-60, -30, 120, 60, 60, 124]], keys: space(60, 104) })
    say(`a gap with a wall 6 m high in it, at ${fps} Hz`, leap)
    assert.ok(!leap.did.includes('leap') && !leap.rows.some((s) => s.at[2] > 120 && s.at[1] > -30), 'is not leapt through')
    const fence = go({ fps, blocks: [[-60, 0, 120, 60, 10, 123], [-60, 0, 130, 60, 40, 133]], keys: space(100, 115) })
    say(`a fence with a wall 0.7 m behind it, at ${fps} Hz`, fence)
    assert.ok(!fence.rows.some((s) => s.at[2] >= 130 && s.at[1] < 39), 'is not vaulted into the wall')
    assert.ok(smooth(fence.rows) < 2.4 * 60 / fps, 'and nobody is thrown back from it')
  }
  // Two fences, the second somewhat higher: over both or stopped, not into the second. With the moves as recorded too.
  for (const takes of [RULED, true]) for (const fps of own ? [60] : [30, 144]) for (const behind of [7, 10, 14, 18, 45]) {
    const blocks = [[-100, 0, 120, 100, 13, 123], [-100, 0, 120 + behind, 100, 14, 122 + behind]], r = go({ takes, fps, seconds: 3, blocks, keys: space(100, 115) })
    assert.ok(!within(r.rows, blocks), `two fences ${behind} cells apart at ${fps} Hz: ${r.did} went through one at ${within(r.rows, blocks)?.at.map((v) => v.toFixed(1))}`)
    if (behind > 40) assert.ok(/^vault/.test(r.did[0]), `one with room to come down before the next is vaulted (${r.did})`)
  }
  {
    // Shelves over one another with no room between them: they hang there or get past, and do not let go and catch it again without end.
    let worst = 0, all = 0
    for (const takes of own ? [RULED] : [RULED, true]) for (const fps of own ? [60] : [20, 144]) for (const [low, high] of [[82, 86], [82, 78], [84, 84], [86, 80], [86, 86]]) for (const gap of [6, 10, 14]) {
      const blocks = [[-100, 0, 90, 100, 90, 200], [-60, 23, low, 60, 25, 90], [-60, 25 + gap, high, 60, 27 + gap, high === 86 && low === 82 ? 88 : 90]], what = `shelves out to ${low} and ${high}, ${gap} apart, at ${fps} Hz`
      const r = go({ takes, fps, seconds: 8, blocks, keys: (s) => (s.at[1] > 88 ? [] : ['KeyW', 'Space']) }), lost = r.rows.filter((s, i) => i && !s.take && r.rows[i - 1].take).length
      worst = Math.max(worst, lost); all++
      assert.ok(!within(r.rows, blocks), `${what}: inside one at ${within(r.rows, blocks)?.at.map((v) => v.toFixed(1))}`)
      assert.ok(lost <= 4, `${what}: they let go ${lost} times`)
    }
    console.log(`  ${all} walls with two shelves: never in one, and let go of ${worst} times at the most`)
  }
  {
    // Where a rule makes everything fall faster a leap does too, and still comes down where it said.
    const heavy = go({ can: { fall: 3 }, floor: 100, blocks: [[-60, -30, 125, 60, 0, 300]], keys: space(60, 104) }), usual = go({ floor: 100, blocks: [[-60, -30, 125, 60, 0, 300]], keys: space(60, 104) })
    say('a gap of 2.5 m where all falls three times as fast', heavy); say('the same as it is', usual)
    const air = (r) => { const up = r.rows.filter((s) => s.take === 'leap'); return up.length / 60 }
    assert.ok(heavy.did[0] === 'leap' && usual.did[0] === 'leap', 'both leap it')
    assert.ok(air(heavy) < air(usual) * 0.75, `and it is over sooner (${air(heavy).toFixed(2)} s, and ${air(usual).toFixed(2)})`)
  }
  {
    const r = go({ floor: 100, blocks: [[-60, -45, 100, 60, -44, 300]], keys: () => FAST })
    say('a drop of 4.4 m at a run', r)
    assert.equal(r.did[0], 'dropRoll')
  }
  {
    // A slide: how far it goes on the level, down a street of a quarter (steps a cell high, as the city's are), and into a wall.
    const down = (from, to) => (s) => [...FAST, ...(s.t > from && s.t < to ? ['KeyC'] : [])], hill = Array.from({ length: 150 }, (_, i) => [-60, -2 - i, 100 + i * 4, 60, -1 - i, 104 + i * 4])
    const long = (r) => { const on = r.rows.filter((s) => s.take === 'slide'); return on.length ? Math.hypot(on.at(-1).at[2] - on[0].at[2], on.at(-1).at[1] - on[0].at[1]) : 0 }
    const flat = go({ keys: down(1.6, 6) }), steep = go({ seconds: 6, floor: 100, blocks: hill, keys: down(1.75, 6) }), tap = go({ keys: down(1.6, 1.7) }), wall = go({ blocks: [[-60, 0, 150, 60, 40, 170]], keys: down(1.6, 6) })
    say('a slide on the level', flat); say('a slide down a steep street', steep); say('a slide, C let go', tap); say('a slide at a wall', wall)
    assert.ok(flat.did[0] === 'slide' && long(flat) > 60 && long(flat) < 110, `on the level it goes some metres (${long(flat).toFixed(0)} cells)`)
    assert.ok(steep.did[0] === 'slide' && long(steep) > long(flat) * 1.7, `and down a hill far further (${long(steep).toFixed(0)})`)
    assert.ok(tap.did[0] === 'slide' && tap.busy < 2, 'let go, it comes up out of it')
    assert.ok(wall.end.at[2] < 150, 'and a wall stops it')
    assert.ok(!go({ seconds: 3, keys: (s) => ['KeyW', ...(s.t > 1.6 ? ['KeyC'] : [])] }).did.length, 'at a jog, C is a crouch')
  }
  {
    const r = go({ seconds: 3, keys: (s) => (s.t > 1 && s.t < 1.1 ? ['KeyW', 'Space'] : ['KeyW']) })
    say('Space with nothing ahead', r)
    assert.ok(!r.did.length && r.high > 6 && r.high < 11, 'is a jump')
  }
  {
    const r = go({ seconds: 8, blocks: [[-60, 0, 90, 60, 90, 200]], keys: (s) => (s.t < 4.5 ? ['KeyW', 'Space'] : ['KeyC']) })
    say('let go of half way up', r)
    assert.ok(r.high > 15 && r.end.at[1] < 1.5, 'falls to the floor')
  }
  {
    let down = false
    const r = go({ seconds: 14, blocks: [[-60, 0, 90, 60, 90, 200]], keys: (s) => { down ||= s.at[1] > 25 && !!s.take; return down ? s.at[1] < 0.5 && !s.take ? [] : ['KeyS'] : ['KeyW', 'Space'] } })
    say('up a bare wall and down it again', r)
    const top = r.rows.findIndex((s) => s.at[1] > 25), low = Math.min(...r.rows.slice(top).map((s) => s.at[1]))
    assert.ok(top > 0 && low > -0.5, `never under the ground (${low.toFixed(2)})`)
    assert.ok(Math.abs(r.end.at[1]) < 1.5 && !r.end.take, 'and they stand on it')
  }
  {
    // A ledge that goes while they hang from it: shot away, or dug out.
    let gone = 0
    const ledge = [-60, 28, 82, 60, 30, 90]
    const r = go({ seconds: 7, blocks: [[-60, 0, 90, 60, 90, 200], ledge], keys: (s, c) => {
      if (!gone && s.t > 1 && s.take === 'ledgeHang') { gone = s.t; c.put([ledge, [-60, 10, 90, 60, 90, 96]], 0) }
      return s.take === 'ledgeHang' || gone ? [] : ['KeyW', 'Space']
    } })
    say('a ledge taken away from under their hands', r)
    assert.ok(gone, 'they hung from it')
    assert.ok(!r.end.take && r.end.at[1] < 11.5, 'and fell when it went')
  }
  {
    // The same with a wall behind it that stays: that is no ledge, and bare hands tire of it.
    let gone = 0
    const ledge = [-60, 28, 88, 60, 30, 90]
    const r = go({ seconds: 18, blocks: [[-60, 0, 90, 60, 90, 200], ledge], keys: (s, c) => {
      if (!gone && s.t > 3 && s.take === 'ledgeHang') { gone = s.t; c.put([ledge], 0) }
      return s.take === 'ledgeHang' || gone ? [] : ['KeyW', 'Space']
    } })
    say('a ledge taken away from before a wall', r)
    assert.ok(gone && !r.end.take && Math.abs(r.end.at[1]) < 1.5, 'they hold on to the wall for as long as hands do, and are down')
  }
  {
    // Off a roof 5 m up in a slide: it falls, and lands once.
    const r = go({ seconds: 5, floor: 150, blocks: [[-60, -51, 150, 60, -50, 500]], keys: (s) => [...FAST, ...(s.t > 1.6 && s.at[2] < 170 ? ['KeyC'] : [])] })
    say('a slide off a roof 5 m up', r)
    const off = r.rows.find((s) => s.at[2] > 156), lands = r.heard.filter((e) => e.kind === 'land' && e.t > off.t)
    assert.ok(r.did[0] === 'slide' && off.take !== 'slide', 'the slide ends at the edge')
    assert.ok(Math.abs(r.end.at[1] + 50) < 1.5 && lands.length === 1, `it lands once below (${lands.length})`)
    assert.ok(r.rows.filter((s) => s.t > off.t && s.at[1] > -45).length > 0.4 * 60, 'and was in the air as long as such a fall is')
  }
  {
    // Cars, as the city drives and parks them: no cells of the world. One across the way, nose to the right, then one that goes.
    const rows = outline('hoshi_wrt'), [bonnet, roof] = [9, 14], parked = (aside) => () => [{ rows, at: [aside, 0, 130], heading: Math.PI / 2, vel: 0 }]
    const inside = (r, cars) => r.rows.filter((s) => { const [a, u, w] = onCar(s.at, cars(s.t)[0]), i = Math.floor(u + 4.5) * 4; return u + 4.5 < rows.length / 4 && a > rows[i] && a < rows[i + 1] && w > rows[i + 2] && w < rows[i + 3] }).length
    const over = go({ cars: parked(-16), keys: space(100, 125) })
    say('over the bonnet of a parked car at a sprint', over)
    assert.deepEqual(over.did, ['hoodSlide'])
    assert.ok(over.end.at[2] > 190 && Math.abs(over.end.at[1]) < 1.5 && !inside(over, parked(-16)), 'across it and on, and never through it')
    assert.ok(over.high > bonnet - 1.5 && smooth(over.rows) < 2.4, 'on its bonnet')
    const stopped = go({ cars: parked(-2), keys: () => FAST })
    say('into its side, Space not touched', stopped)
    assert.ok(!stopped.did.length && stopped.high < 1 && stopped.end.at[2] < 130 - 10.5, 'is stopped by it, and climbs nothing unasked')
    // (Stopped near its nose they go round that, #2590: `run-round`.)
    const round = go({ cars: parked(-16), keys: () => FAST })
    say('into its side by the nose, Space not touched', round)
    assert.ok(!round.did.length && round.high < 1 && round.end.at[2] > 150 && !inside(round, parked(-16)), 'goes round its nose, and climbs nothing unasked')
    for (const [how, held] of [['at a jog', ['KeyW']], ['at a sprint', FAST]]) {
      const up = go({ seconds: 5, cars: parked(5), keys: (s) => s.at[1] > 12 && !s.take ? [] : [...held, ...(s.at[2] > 104 ? ['Space'] : [])] })
      say(`up onto its roof ${how}`, up)
      assert.ok(up.did.length === 1 && up.did[0].startsWith('mantle') && Math.abs(up.end.at[1] - roof) < 1.6, 'in one move, and stands there')
    }
    // From behind onto one that drives away at 9 km/h, and round a bend with it.
    const [vel, turning, from] = [25, 0.4, 5], drives = (t) => { const u = Math.max(0, t - from), r = vel / turning, a = turning * u; return [{ rows, at: [r * (1 - Math.cos(a)), 0, 130 + vel * Math.min(t, from) + r * Math.sin(a)], heading: a, vel, turning: u ? turning : 0 }] }
    let boarded = false
    const rode = go({ seconds: 9.5, cars: drives, keys: (s) => { boarded ||= s.at[1] > 10 && !s.take; return boarded ? [] : [...FAST, ...(drives(s.t)[0].at[2] - s.at[2] < 45 ? ['Space'] : [])] } })
    say('onto one that drives off, and round a bend', rode)
    const on = rode.rows.filter((s) => s.t > 5).map((s) => onCar(s.at, drives(s.t)[0])), first = on[0]
    assert.ok(rode.did.length === 1 && rode.did[0].startsWith('mantle'), 'one climb')
    assert.ok(on.every((p) => Math.hypot(p[0] - first[0], p[2] - first[2]) < 1.5 && Math.abs(p[1] - roof) < 1.6), `and rides on its roof, where they stood on it (${on.at(-1).map((v) => v.toFixed(1))} from ${first.map((v) => v.toFixed(1))})`)
    assert.ok(Math.abs(rode.end.yaw - rode.rows[0].yaw - turning * 4.5) < 0.1, 'turned with it')
    assert.ok(smooth(rode.rows) < 2.4, 'and is not thrown there')
  }
}

// A car leans with its street, and most of this city's do. Its roof is then not where a level car's is over its flank, by a
// cell or so, and there was no way up onto it in two places of five: Space at its side did nothing at all.
{
  let looks = 0, none = 0
  for (const id of ['jager_t_pose', 'hoshi_wrt', 'rove']) for (const lean of [-0.12, -0.04, 0, 0.08]) for (const nose of [-0.08, 0, 0.08]) for (const side of [-14, -2, 10]) for (const sink of [0, 0.35, 0.7]) {
    const rows = outline(id), long = Math.hypot(1, lean / 2, nose / 2), decks = createDecks()
    const car = { of: rows, at: [0, 270.6 - sink, 0], rot: [lean / 2 / long, 0, nose / 2 / long, 1 / long], vel: [0, 0, 0], turning: 0, rows, lives: true }
    decks.look((_x, _z, _reach, out) => { out[0] = car; return 1 }, car.at, 60, 0)
    const street = decks.over((x, y0, z, dx, dz, steps, lanes, gap) => {
      const out = new Uint32Array(steps * lanes * 3)
      for (let lane = 0; lane < lanes; lane++) for (let i = 0; i < steps; i++) {
        const top = Math.min(96, Math.round(271 - lean * (z + dz * i * gap) + nose * x - y0))
        for (let b = 0; b < top; b++) out[(lane * steps + i) * 3 + (b >> 5)] |= 1 << (b & 31)
      }
      return out
    })
    for (const back of [14, 14.5, 15.3, 16]) {
      const seen = new Section()
      seen.look(street, [side, 270.8 + lean * back + nose * side, -back], 0, 1)
      looks++
      if (!readAhead(seen).edges.some((edge) => movesFor(edge, 60).length)) none++
    }
  }
  console.log(`  cars parked on streets that lean: a way up or over in ${looks - none} of ${looks} places`)
  assert.equal(none, 0, 'there is one everywhere along them')
}

// The core takes no cars at all when it is told of one too many: in a jam the nearest are told, and one that is too tall for it never.
{
  const rows = outline('rove'), decks = createDecks(), car = (x, r = rows) => ({ of: {}, at: [x, 0, 0], rot: [0, 0, 0, 1], vel: [0, 0, 0], turning: 0, rows: r, lives: true })
  const jam = [...Array.from({ length: 40 }, (_, i) => car((40 - i) * 50)), car(10, Array.from({ length: 97 * 4 }, (_, i) => i % 2 ? 5 : -5))]
  decks.look((_x, _z, _reach, out) => { jam.forEach((d, i) => { out[i] = d }); return jam.length }, [0, 0, 0], 60, 0)
  const words = decks.words(), c = course({ takes: RULED }), at = []
  for (let i = 0; i < words.length; i += 12 + words[i + 11] * 4) at.push(words[i])
  assert.deepEqual(at, Array.from({ length: 32 }, (_, i) => (i + 1) * 50), 'the 32 nearest')
  new Float32Array(c.core.memory.buffer, c.core.edits_room(words.length), words.length).set(words)
  assert.equal(c.core.bodies_drawn_cars(words.length), 32, 'and the core has them all')
  console.log('  in a jam of 41 cars the 32 nearest are there')
}

// The eye behind somebody who has just come off a car sees them over it (their chest, not a head over its roof).
{
  const rows = outline('rove'), car = { rows, at: [-3, 0, 130], heading: Math.PI / 2, vel: 0 }, c = course({ takes: RULED, cars: () => [car] })
  let last = { at: [0, 0, 0] }, hidden = 0, longest = 0, high = 0, was = NaN, leap = 0
  for (let i = 0; i < 300; i++) {
    last = c.step(last.at[2] < 132 ? [...FAST, ...(last.at[2] > 104 && last.at[2] < 130 ? ['Space'] : [])] : [])
    const { p, at } = last, eye = [c.pose.x * 10 - p.at[0] + at[0], c.pose.y * 10 - p.at[1] + at[1], at[2] + p.at[2] - c.pose.z * 10], chest = [at[0], at[1] + 10.5, at[2]]
    const inTheWay = at[2] > 140 && !last.take && Array.from({ length: 60 }, (_, k) => k / 60).some((t) => {
      const [a, u, w] = onCar(chest.map((v, n) => v + (eye[n] - v) * t), car), n = Math.floor(u) * 4
      return n >= 0 && n < rows.length && a > rows[n] && a < rows[n + 1] && w > rows[n + 2] && w < rows[n + 3]
    })
    hidden = inTheWay ? hidden + 1 : 0; longest = Math.max(longest, hidden)
    high = Math.max(high, eye[1] - at[1])
    if (at[2] > 140) { leap = Math.max(leap, Math.abs(eye[1] - was) || 0); was = eye[1] }
  }
  console.log(`  off the far side of a car: hidden behind it for ${(longest / 60).toFixed(2)} s at the most, the eye ${(high / 10).toFixed(1)} m over their feet at its highest, ${(leap / 10).toFixed(2)} m a frame at the most`)
  assert.ok(last.at[2] > 141 && Math.abs(last.at[1]) < 1.5, 'they stand past it, on the road')
  assert.ok(longest <= 15, 'the eye has risen over it in a quarter of a second')
  assert.ok(leap < 1.6, 'and is not thrown there')
}

// The eave of a pitched roof (#3094): every cell up its slope is an edge too, and the hands were put on one behind the lip, with the
// body under the eave. They grabbed and fell, or went up the whole slope hand over hand. In a street, by the page's own mover.
{
  /** A house whose eave begins `lip` ahead: its wall `out` behind that, and a roof `thick` thick whose lip is `top` up and which rises `rise` a cell. */
  const house = ({ lip, top, out = 3, rise = 0.9, foot = 0, thick = 3, deep = 30 }) => [
    [-60, foot, lip + out, 60, top - 2, lip + deep],
    ...Array.from({ length: deep }, (_, i) => [-60, top - thick + Math.floor(i * rise), lip + i, 60, top + Math.floor(i * rise), lip + i + 1]),
  ]
  // (A row's figure is one thing, told anew each frame: what it says is kept as it is said.)
  const note = (s) => { s.off = s.p?.aloft ?? true; s.hands = [s.p?.climbing?.left, s.p?.climbing?.right].filter((h) => h?.weight > 0.5).map((h) => [...h.at]); return s }
  /** Whether the chest was ever in a cell of the blocks, however thin they are (its middle: from 1.1 to 1.5 m over the feet). */
  const inCells = (rows, blocks) => rows.find((r) => blocks.some(([x0, y0, z0, x1, y1, z1]) => r.at[0] > x0 && r.at[0] < x1 && r.at[2] > z0 + 0.05 && r.at[2] < z1 - 0.05 && r.at[1] + 14.5 > y0 && r.at[1] + 11.5 < y1))
  /** The half second after a pull up, with no key held from its end: whether it was in the air, and how far it went up, down and back.
   *  (Of the ruler's clip the first two frames: it is still going as it ends, and the body walks on.) */
  const after = (r, frames = 30) => {
    const last = r.rows.findLastIndex((s) => s.take === 'ledgeClimb'), rows = last < 0 ? [] : r.rows.slice(last + 1, last + 1 + frames), from = rows[0]?.at
    return from ? { air: rows.filter((s) => s.off !== false).length, up: Math.max(...rows.map((s) => s.at[1] - from[1])), down: Math.max(...rows.map((s) => from[1] - s.at[1])), back: Math.max(...rows.map((s) => from[2] - s.at[2])), at: from, n: rows.length } : null
  }
  /** How deep a walker's own box is in a block, by the shortest way out, or under 0: `BODY`, 2 cells ahead and behind and 1.5 to each side of
   *  its middle, turned the way it faces, and from 3.1 cells over its feet (what its leg holds it clear of). */
  const deepIn = ({ at: [x, y, z], yaw }, [x0, y0, z0, x1, y1, z1]) => {
    const sin = Math.sin(yaw), cos = Math.cos(yaw), ahead = BODY[0] / 2, side = BODY[2] / 2, off = [(x0 + x1) / 2 - x, (z0 + z1) / 2 - z]
    return Math.min(y + 3.1 + BODY[1] - y0, y1 - y - 3.1, ...[[1, 0], [0, 1], [sin, cos], [cos, -sin]].map(([a, b]) =>
      ahead * Math.abs(a * sin + b * cos) + side * Math.abs(a * cos - b * sin) + (x1 - x0) / 2 * Math.abs(a) + (z1 - z0) / 2 * Math.abs(b) - Math.abs(off[0] * a + off[1] * b)))
  }
  /** Whether that box is in any of them by more than a fifth of a cell, which the next step pushes it out of: for how many of the frames after
   *  a pull up, and the first of them. */
  const stuckIn = (r, blocks, frames = 30) => {
    const last = r.rows.findLastIndex((s) => s.take === 'ledgeClimb'), rows = last < 0 ? [] : r.rows.slice(last + 1, last + 1 + frames)
    const hit = rows.filter((s) => blocks.some((block) => deepIn(s, block) > 0.2))
    return hit.length ? `in something for ${hit.length} of ${rows.length} frames after, first at ${hit[0].at.map((v) => v.toFixed(1))}` : ''
  }
  const tell = (a) => (a ? `let go at ${a.at[1].toFixed(1)}, then ${a.air} frames in the air, up ${a.up.toFixed(1)}, down ${a.down.toFixed(1)}, back ${a.back.toFixed(1)}` : 'no pull up')
  const stands = (a) => !a || (a.n >= 2 && a.air === 0 && a.up <= 1 && a.down <= 1 && a.back <= 1)
  /** W and Space after `idle` frames, until the pull up is over; then nothing. */
  const fromUnder = (blocks, { seconds = 12, idle = 20, takes = true } = {}) => {
    let was = null, done = false
    return run({ seconds, blocks, takes, keys: (s) => { note(s); done ||= was === 'ledgeClimb' && !s.take; was = s.take; return done || s.t * 60 < idle ? [] : ['KeyW', 'Space'] } })
  }

  /** How far from the lip the hands that hang from the eave are, at the most (-1: they never did). */
  const offLip = (r, lip, top) => Math.max(-1, ...r.rows.filter((s) => s.take === 'ledgeHang').flatMap((s) => (s.hands ?? []).map((at) => Math.max(Math.abs(s.anchor[2] - at[2] - lip - 1), Math.abs(at[1] - s.anchor[1] - top)))))
  const onRoof = (r, lip, top) => r.rows.some((s) => !s.take && s.off === false && s.at[1] > top - 1 && s.at[2] > lip)

  // Off one roof at a run, down under the eave of the next, and Space for a tenth of a second about when the feet touch: on a floor
  // that is flat there, or that falls to the wall as the lower roof in the street does.
  const LOW = -28, lip = 150, wrong = []
  let hung = 0, tried = 0
  for (const { down, thick, high, rise } of [{ down: 0, thick: 2, high: 21, rise: 0.7 }, { down: 0, thick: 1, high: 24, rise: 0.9 }, { down: 0.35, thick: 2, high: 24, rise: 0.7 }, { down: 0.35, thick: 1, high: 24, rise: 0.9 }]) {
    const at = (z) => LOW - Math.floor(Math.max(0, z - 120) * down), foot = at(lip), top = foot + high
    const blocks = [[-60, LOW - 3, 100, 60, LOW, 120], ...Array.from({ length: 34 }, (_, i) => [-60, at(120 + i) - 3, 120 + i, 60, at(120 + i), 121 + i]), ...house({ lip, top, foot: foot - 5, rise, thick })]
    const fall = (press, seconds = 5) => run({ seconds, floor: 100, blocks, keys: (s) => { const i = Math.round(note(s).t * 60); return s.at[1] > top - 1 && s.at[2] > lip ? [] : [...FAST, ...(i >= press && i < press + 6 ? ['Space'] : [])] } })
    const none = fall(1e9), contact = none.rows.findIndex((s) => s.at[2] > 102 && s.off === false && s.at[1] < LOW + 4)
    assert.ok(contact > 0 && !none.did.some((d) => /^(ledge|wall|mantle)/.test(d)) && none.end.at[1] < LOW + 1, `Space not touched, it falls and stays down: ${none.did}`)
    for (let press = -4; press <= 12; press += 2) {
      const r = fall(contact + press), off = offLip(r, lip, top)
      tried++
      if (off >= 0) hung++
      const why = [!onRoof(r, lip, top) && 'is not up', r.did.includes('wallUp') && 'crawls', off > 2 && `holds ${off.toFixed(1)} cells off the lip`, inCells(r.rows, blocks) && 'goes through it', smooth(r.rows) > 2.4 && 'is thrown'].filter(Boolean)
      if (why.length) wrong.push(`${high} up, ${thick} thick, floor falls ${down}, ${Math.round(press / 60 * 1000)} ms: ${why.join(', ')} (${r.did})`)
    }
  }
  console.log(`  Space about when the feet touch under an eave, ${tried} times: ${tried - wrong.length} up on the roof, ${hung} by way of its lip`)
  assert.deepEqual(wrong, [], 'what is taken hold of is held, by its lip, and they get up')
  assert.ok(hung >= 5, `and they do hang from it (${hung})`)

  // From its feet under an eave, which stands out by less than a bay does: run up to it, and stood at the wall under it. Three of these a
  // body on its feet does not catch: a flat one 3 cells out, stood under. (Catching those from the ground took a block overhead for an eave.)
  const stuck = []
  for (const out of [1, 2, 3]) for (const rise of [0, 0.5, 0.9, 1.3]) for (const top of [24, 27, 30]) for (const wall of [90, 2]) {
    const lip = wall - out, blocks = house({ lip, top, out, rise }), r = run({ seconds: 6, blocks, keys: (s) => (note(s).at[1] > top - 1 && !s.take ? [] : ['KeyW', 'Space']) })
    if (out === 3 && rise === 0 && wall === 2) { if (r.did.length || r.high > 10) stuck.push(`${top} up, flat, stood under: ${r.did} to ${r.end.at.map((v) => v.toFixed(0))}`); continue }
    if (!onRoof(r, lip, top) || r.end.at[1] < top - 1 || inCells(r.rows, blocks) || smooth(r.rows) > 2.4 || r.did.includes('wallUp')) stuck.push(`${top} up, ${out} out, rising ${rise}, ${wall} off: ${r.did} to ${r.end.at.map((v) => v.toFixed(0))}`)
  }
  console.log(`  under an eave, of 72 kinds: as they should on ${72 - stuck.length}, which is up on all but 3`)
  assert.deepEqual(stuck, [], 'up over every one but those, and never through it')

  // Stairs are no roof: each step is a wall down to the floor, and hung from a low one the legs are in it. (Those of 0.2 m fall away no
  // steeper than a roof: there only the floor under the feet says so.)
  for (const steps of [[14, 17, 20, 23, 26], [18, 20, 22, 24, 26]]) {
    const blocks = [[-60, -29, 100, 60, -28, 400], ...steps.map((h, i) => [-60, -28, 152 + i, 60, h - 28, i === steps.length - 1 ? 400 : 153 + i])]
    const r = run({ seconds: 5, floor: 100, blocks, takes: true, keys: (s) => (note(s).at[1] > -3 && s.at[2] > 152 && !s.take ? [] : [...FAST, ...(s.at[2] >= 147.6 ? ['Space'] : [])]) }), low = Math.min(...r.rows.map((s) => s.at[1]))
    say(`off a roof at steps ${steps} high`, r)
    assert.ok(low > -28.6, `its feet stay over the floor: ${(-28 - low).toFixed(1)} cells under it`)
    assert.ok(r.end.at[1] > -4 && !inCells(r.rows, blocks), `and it gets up: ${r.did} to ${r.end.at.map((v) => v.toFixed(1))}`)
  }

  // A roof edge behind the player is not theirs to take: forward and Space is a jump forward. (This and the next hold what is caught from
  // the ground to what it was before there were lips: `overhead`.)
  for (const behind of [14, 8, 5, 3, 2]) for (const rise of [1, 0.5]) {
    const r = run({ seconds: 1.5, blocks: Array.from({ length: 30 }, (_, i) => [-60, 21 + Math.floor(i * rise), i - behind, 60, 24 + Math.floor(i * rise), i - behind + 1]), takes: true, keys: (s) => (note(s).t * 60 < 20 ? [] : ['KeyW', 'Space']) })
    assert.ok(!(rise === 1 && r.did.some((d) => /^(ledge|wall)/.test(d))) && Math.min(...r.rows.map((s) => s.at[2])) > -1, `a canopy that begins ${behind} cells behind, rising ${rise}: ${r.did} to ${r.end.at.map((v) => v.toFixed(1))}`)
  }

  // Nor with a wall before them that the edge is not the eave of: what is over them they may hold, but nobody is lifted back up over its lip.
  for (const behind of [8, 5]) for (const wall of [3, 5]) {
    const r = run({ seconds: 1.5, blocks: [...Array.from({ length: behind + wall }, (_, i) => [-60, 21 + Math.floor(i / 2), i - behind, 60, 24 + Math.floor(i / 2), i - behind + 1]), [-60, 0, wall, 60, 70, 40]], takes: true, keys: (s) => (note(s).t * 60 < 20 ? [] : ['KeyW', 'Space']) })
    assert.ok(!r.did.includes('ledgeClimb'), `a canopy that begins ${behind} cells behind, with a wall ${wall} ahead: ${r.did} to ${r.end.at.map((v) => v.toFixed(1))}`)
  }

  // Along a house whose side slants away, they pull themselves up over the wall they have come to: the move sets off from before that one.
  // Set off from before the first, it threw them 28 cm aside in one frame.
  for (const side of ['KeyA', 'KeyD']) {
    const blocks = [[-60, 0, 30, 60, 50, 90], ...Array.from({ length: 26 }, (_, i) => { const wide = 6 + Math.round(i / 1.5); return side === 'KeyD' ? [-60, 0, 4 + i, wide, 50, 5 + i] : [-wide, 0, 4 + i, 60, 50, 5 + i] })]
    let frame = 0
    const r = run({ seconds: 6, blocks, takes: true, keys: () => { const i = frame++; return i < 20 || i > 300 ? [] : i >= 60 && i < 130 ? [side] : ['KeyW', 'Space'] } })
    const up = r.rows.findIndex((v) => v.take === 'ledgeClimb'), before = r.rows[up - 1], thrown = up > 0 ? Math.hypot(r.rows[up].at[0] - before.at[0], r.rows[up].at[2] - before.at[2]) : NaN
    assert.ok(thrown < 1 && Math.abs(r.end.at[1] - 50) < 1, `up a side that slants away, by ${side}: ${thrown.toFixed(2)} cells aside as the pull up begins: ${r.did} to ${r.end.at.map((v) => v.toFixed(1))}`)
  }
  // And round onto a house that stands beside a roof, where that is the way up.
  {
    const blocks = [...Array.from({ length: 30 }, (_, i) => [-60, i >= 4 ? 0 : 21 + i, 2 + i, 60, 24 + i, 3 + i]), [3, 0, 2, 60, 65, 40]]
    let frame = 0
    const r = run({ seconds: 6, blocks, takes: true, keys: (_, c) => { c.pose.yaw = 0.4; const i = frame++; return i < 20 || i > 193 ? [] : ['KeyW', 'Space'] } })
    assert.ok(r.did.includes('ledgeClimb') && Math.abs(r.end.at[1] - 65) < 1, `from a roof's edge round onto the house beside it, and up: ${r.did} to ${r.end.at.map((v) => v.toFixed(1))}`)
  }
  // (From here to the chimney: which hold is next is chosen as it was before there were lips, by a flat top first and the highest after that.)
  // A wall in steps of 21, 27 and 46 with a beam before it from 31 to 37: the next hold is the beam's own top, and from there the wall's.
  // The step at 27 is under the beam, where nobody can stand: taken for one that can be stood on, they hopped up into the beam's wall and fell.
  {
    let frame = 0
    const r = run({ seconds: 6, takes: true, blocks: [[-60, 0, 13, 60, 21, 88], [-60, 0, 16, 60, 27, 88], [-60, 31, 19, 60, 37, 23], [-60, 0, 22, 60, 46, 88]],
      keys: () => { const i = frame++; return i < 20 || i > 150 ? [] : ['KeyW', 'Space'] } })
    assert.ok(Math.abs(r.end.at[1] - 46) < 1 && !r.end.take, `past a step under a beam, by the beam's top, up onto the wall: ${r.did} to ${r.end.at.map((v) => v.toFixed(1))}`)
  }
  // A chimney before a pitched roof: the next hold is its top, and not the roof behind it, where the hop there ends in the chimney.
  {
    let frame = 0
    const roof = Array.from({ length: 40 }, (_, i) => [-60, 21 + i, 4 + i, 60, 22 + i, 5 + i])
    const r = run({ seconds: 8, takes: true, blocks: [[-60, 0, 9, 60, 21, 44], ...roof, [-1, 20, 5, 1, 34, 6]], keys: () => { const i = frame++; return i < 20 || i > 150 ? [] : ['KeyW', 'Space'] } })
    assert.ok(Math.abs(r.end.at[1] - 30) < 1 && !r.end.take, `by the top of a chimney onto the roof behind it: ${r.did} to ${r.end.at.map((v) => v.toFixed(1))}`)
  }
  // And what is caught from the ground: a block over their head before steps is no eave of theirs. They go up the steps.
  {
    let frame = 0
    const r = run({ seconds: 8, takes: true, blocks: [...[18, 21, 24, 27, 30].map((h, i) => [-60, 0, 2 + i, 60, h, i === 4 ? 42 : 3 + i]), [-1, 20, -1, 3, 26, 2]], keys: () => { const i = frame++; return i < 20 || i > 150 ? [] : ['KeyW', 'Space'] } })
    assert.ok(Math.abs(r.end.at[1] - 30) < 1 && !r.end.take, `under a block, up the steps behind it: ${r.did} to ${r.end.at.map((v) => v.toFixed(1))}`)
  }

  // Where a top is flat all this changes nothing, and what only looks like a roof is none. Each of these once ended lower, or in a fall.
  {
    const canopy = Array.from({ length: 6 }, (_, i) => [-60, 21 + i, i - 2, 60, 24 + i, i - 1]), eave = Array.from({ length: 25 }, (_, i) => [-60, -6 + i, 153 + i, 60, -3 + i, 154 + i])
    const between = (from, to) => (i) => (i >= from && i <= to ? ['KeyW', 'Space'] : [])
    const ends = ({ yaw = 0, frames, keys, ...o }) => { let i = 0; return run({ ...o, takes: true, seconds: frames / 60, keys: (s, c) => { note(s); c.pose.yaw = yaw; return keys(i++) } }) }
    const near = (r, up) => !r.end.take && Math.abs(r.end.at[1] - up) < 0.1, told = (r) => `${r.did} to ${r.end.at.map((v) => v.toFixed(2))}`
    // Steps of two are no roof, though from one to the next they fall away no steeper than one.
    const steps = ends({ floor: 100, frames: 480, keys: (i) => (i > 235 ? [] : [...FAST, ...(i >= 144 ? ['Space'] : [])]),
      blocks: [[-60, -30, 100, 60, -29, 400], ...[-4, -2, 0, 2].map((up, i) => [-60, -29, 152 + i, 60, up, 153 + i]), [-60, -29, 156, 60, 18, 400]] })
    assert.ok(near(steps, 18), `up steps of two onto the wall behind them: ${told(steps)}`)
    // A flat ledge with a beam over it is not one to stop on: it is no roof that rises.
    const ledge = ends({ frames: 720, keys: between(20, 150), blocks: [[-60, 0, 3, 60, 19, 88], [-2, 28, 8, 1, 40, 88]] })
    assert.ok(near(ledge, 40), `past a flat ledge under a beam, up onto the beam: ${told(ledge)}`)
    // Nor do they go aside for a lower top with more room: the choice between two flat tops is the one there was.
    const aside = ends({ yaw: 0.38, frames: 720, keys: between(20, 150), blocks: [[-60, 0, 6, 60, 19, 88], [-60, 28, 12, 60, 33, 16], [-60, 0, 7, 60, 24, 88], [2, 23, 7, 8, 36, 12]] })
    assert.ok(near(aside, 36), `up onto the higher of two flat tops: ${told(aside)}`)
    // A canopy that ends before the wall is not that wall's eave: from the ground it is left, as it was.
    const loose = ends({ frames: 240, keys: between(20, 60), blocks: [...canopy, [-60, 0, 7, 60, 50, 40]] }), back = Math.min(...loose.rows.map((s) => s.at[2]))
    assert.ok(near(loose, 0) && back > -3.5, `under a canopy that is not joined to the wall, not back to its lip: ${told(loose)}, back to ${back.toFixed(1)}`)
    // And no lip is hung from where the body would be in something beside it.
    const block = [1, -29, 149, 4, -10, 150], beside = ends({ floor: 100, frames: 240, keys: (i) => (i > 144 ? [] : [...FAST, ...(i === 144 ? ['Space'] : [])]), blocks: [[-60, -30, 100, 60, -29, 400], ...eave, block] })
    assert.ok(beside.end.take === 'ledgeHang' && deepIn(beside.end, block) <= 0, `beside a block they hang clear of it: ${told(beside)}`)
  }

  // Where a pull up ends the walker can stand, by the clip that is shipped as by the ruler. `tops`: the top of each cell from the lip in.
  {
    const roof = (tops, more = []) => [...tops.map((h, i) => [-60, h - 3, 2 + i, 60, h, 3 + i]), ...more], line = (rise, n = 30, shift = 0) => Array.from({ length: n }, (_, i) => 24 + Math.floor(i * rise + shift) - Math.floor(shift))
    const ridge = (rise, n) => Array.from({ length: 24 }, (_, i) => 24 + Math.floor(Math.min(i, 2 * n - i) * rise))
    const bad = []
    let climbed = 0
    for (const takes of [true, RULED]) for (const [name, blocks, up] of [
      ...[0, 0.5, 0.9, 1, 1.4, 1.5].map((rise) => [`rising ${rise}`, roof(line(rise)), true]),
      ...[0.25, 0.5, 0.75].map((shift) => [`rising 1.4, begun ${shift} up`, roof(line(1.4, 30, shift)), null]),
      ...[4, 5, 6, 8].map((n) => [`rising 1 to a ridge ${n} cells in`, roof(ridge(1, n)), null]), ['rising 1.4 to a ridge 5 cells in', roof(ridge(1.4, 5)), null],
      ['under a ceiling from 38 at the third cell', roof(line(1), [[-60, 38, 5, 60, 80, 40]]), false],
      ['with a chimney at the fourth cell', roof(line(1), [[-60, 27, 6, 60, 55, 12]]), false],
      ['of six cells, the last ones steep, then open air', roof([24, 24, 24, 26, 29, 31]), null],
      ['rising 1 under a beam from 38 at the fourth cell', roof(line(1), [[-60, 38, 5, 60, 80, 6]]), null],
      ['rising 1 with a flue at its right', roof(line(1), [[1, 24, 5, 5, 55, 6]]), null],
      ['rising 1 with a flue at its left', roof(line(1), [[-5, 24, 5, -1, 55, 6]]), null],
      ['rising 1 with a low box at its right', roof(line(1), [[1, 24, 4, 5, 32, 5]]), 'room'],
      ['rising 1 with a low box at its left', roof(line(1), [[-5, 24, 4, -1, 32, 5]]), 'room'],
      ['rising 1 with a flue well to its right', roof(line(1), [[4, 24, 4, 8, 55, 8]]), true],
      ['rising 1.7', roof(line(1.7)), false], ['of a flat gutter, then rising 2.3', roof([24, 24, ...Array.from({ length: 28 }, (_, i) => 24 + Math.floor((i + 1) * 2.3))]), false],
    ]) {
      // (Off the top of the chimney itself, narrower than the ruler's clip is long, that one ends over its far edge.)
      if (takes !== true && name.startsWith('with a chimney')) continue
      const r = fromUnder(blocks, { takes }), a = after(r, takes === true ? 30 : 2), what = `${takes === true ? 'shipped' : 'ruled'} clip, a roof ${name}`
      if (a) climbed++
      console.log(`  ${what}: ${tell(a)}`)
      const stuck = stuckIn(r, blocks, takes === true ? 30 : 2) || (r.end.take === 'ledgeClimb' ? 'still climbing as it ends' : '')
      // (`room`: only that it ends in nothing. By the box they go up onto it from higher up, and step down off it by 2 cells, as before.)
      if (stuck || (up !== 'room' && !stands(a)) || (up === true && !a) || (up === false && a && a.at[1] < 50) || inCells(r.rows, blocks)) bad.push(`${what}: ${tell(a)}${inCells(r.rows, blocks) ? ', through it' : ''}${stuck && ', ' + stuck} (${r.did})`)
    }
    assert.ok(climbed >= 12, `it does climb (${climbed})`)
    assert.deepEqual(bad, [], 'it ends standing, and where it cannot it is not begun')
  }
}

// What the hands take hold of from the air, and what they leave. Here there is no core: `solid(ahead, up)` says what stands there, `up` over the feet.
{
  const AIR = 300
  const catches = (solid, { off = true, x0 = 0, moves = RULED, space = () => true, crouch = () => false, wish = [0, -1], wants = () => wish, seconds = 3 } = {}) => {
    const columns = (x, y0, z, dx, dz, steps, lanes, gap) => {
      const out = new Uint32Array(steps * lanes * 3)
      for (let lane = 0; lane < lanes; lane++) for (let i = 0; i < steps; i++) {
        const by = (lane - (lanes - 1) / 2) * gap, ahead = Math.floor(-(z + dz * i + dx * by)), aside = Math.floor(x + dx * i - dz * by)
        for (let n = 0; n < 96; n++) if (solid(ahead, y0 + n - AIR, aside)) out[(lane * steps + i) * 3 + (n >> 5)] |= 1 << (n & 31)
      }
      return out
    }
    const t = createTraverse({ columns, takes: () => moves, jump: () => 38 }), takes = [], hands = []
    let at = [x0, AIR, 0], speed = [0, -20, off ? -10 : 0], yaw = 0, end = null
    for (let i = 0; i < seconds * 60 && !end; i++) {
      const said = t.step(1 / 60, { feet: at, speed, yaw, wish: wants(i), jump: space(i), pressed: space(i) && !space(i - 1), crouch: crouch(i), off, top: 70 })
      // (Till it takes hold of something it stays where it is: what is asked is what is in reach from there.)
      if (!said) continue
      if (said.feet) at = [...said.feet]
      if (isEnd(said)) { end = said; break }
      if (takes.at(-1) !== said.take) takes.push(said.take)
      if (said.take === 'ledgeHang' && said.left?.weight > 0.5) hands.push([-said.left.at[2], said.left.at[1] - AIR])
      yaw = said.yaw; speed = said.speed
    }
    return { takes, hands, up: at[1] - AIR, ahead: -at[2], grounded: end?.grounded ?? null }
  }
  /** A roof `thick` thick from its lip on, over a wall `out` behind that. */
  const eave = (top, { lip = 5, out = 4, rise = 0.9, thick = 3, over = Infinity } = {}) => (ahead, up) => {
    const i = ahead - lip, level = top + Math.floor(i * rise)
    return (i >= out && up < top - thick) || (i >= 0 && up < level && up >= level - thick) || (i >= 0 && up >= level + over)
  }
  const shelf = (top) => (ahead, up) => ahead >= 9 || (ahead >= 5 && up < top && up >= top - 2)
  for (const rise of [0, 0.5, 0.9, 1.4]) {
    const c = catches(eave(21, { rise }))
    assert.ok(c.takes[0] === 'ledgeHang' && c.hands.length && c.hands.every(([ahead, up]) => Math.abs(ahead - 6) <= 1.5 && Math.abs(up - 21) < 0.5), `a roof that rises ${rise} a cell is held by its lip: ${JSON.stringify(c)}`)
    assert.ok(c.takes.includes('ledgeClimb') && !c.takes.includes('wallUp') && c.grounded && c.up >= 21, `and they get up on it, and stand: ${JSON.stringify({ ...c, hands: 0 })}`)
  }
  // Steps of 3 cells with nothing but air under them: steeper than a roof, they are held where they were found, not at the lowest.
  const flight = (ahead, up) => ahead >= 5 && up < 12 + 3 * Math.min(4, ahead - 5)
  const onFlight = catches(flight)
  assert.ok(onFlight.hands[0]?.[1] === 21 && onFlight.grounded && onFlight.up >= 21, `steps steeper than a roof are held where they were found: ${JSON.stringify(onFlight)}`)
  // A flat ledge is told by the middle of its top, two, three and five cells in, and by no more: with a beam over it just between those, or
  // a higher top behind it that has one, they pull themselves up onto the ledge at 28. (As before there were lips.)
  const byBeam = catches((ahead, up) => (ahead >= 5 && up < 21) || (ahead >= 7 && up < 28) || (ahead === 11 && up >= 34 && up < 37) || (ahead >= 13 && up < 43), { seconds: 8 })
  const byShelf = catches((ahead, up) => (ahead >= 5 && up < 21) || (ahead >= 7 && up < 28) || (ahead >= 14 && up < 35) || (ahead === 18 && up >= 41 && up < 44), { seconds: 8 })
  for (const r of [byBeam, byShelf]) assert.ok(r.grounded && r.up === 28, `onto the flat ledge: ${JSON.stringify({ ...r, hands: [...new Set(r.hands.map(([, up]) => up))] })}`)
  // The body is longer ahead than it is wide, and turns to the wall. Hung from the lip its front is 3.2 cells ahead and stood up on the roof
  // 12.4, and its sides are 1.5 off its middle. A thing it would reach into by less than half a cell there keeps it from the lip, or from
  // the roof; one half a cell off its side keeps it from neither. (A box that does not turn told all four the other way.)
  {
    const roof = eave(21), onto = (c) => c.takes.join() === 'ledgeHang,ledgeClimb' && c.hands[0][1] === 21 && c.grounded && Math.abs(c.up - 25) < 0.5
    const further = { ...RULED, ledgeClimb: { ...RULED.ledgeClimb, way: RULED.ledgeClimb.way.map((v, i) => (i % 3 ? v : v + 0.4)) } }
    const told = (c) => JSON.stringify({ ...c, hands: c.hands[0] })
    assert.ok(onto(catches(roof)) && onto(catches(roof, { x0: 0.5 })) && onto(catches(roof, { moves: further })), 'with nothing by it they hang from the lip, and get up')
    const wall = catches((ahead, up) => roof(ahead, up) || (ahead === 3 && up >= 5 && up < 9)), beam = catches((ahead, up) => roof(ahead, up) || (ahead === 12 && up >= 35 && up < 38), { moves: further })
    assert.ok(wall.hands.every(([, up]) => up !== 21), `nobody hangs from the lip with their front in a thing ahead: ${told(wall)}`)
    assert.ok(!onto(beam) && !(beam.grounded && beam.up < 35 && beam.ahead > 9.7), `nor is pulled up with it in a beam: ${told(beam)}`)
    const post = catches((ahead, up, aside) => roof(ahead, up) || (ahead === 1 && aside === 2 && up >= 5 && up < 12), { x0: 0.5 }), flue = catches((ahead, up, aside) => roof(ahead, up) || (ahead === 10 && aside === 2 && up >= 35 && up < 38), { x0: 0.5 })
    assert.ok(onto(post), `beside a post their side is clear of they hang from the lip: ${told(post)}`)
    assert.ok(onto(flue), `and beside a flue it is clear of they are pulled up: ${told(flue)}`)
  }
  const steep = catches(eave(21, { rise: 2.6 }))
  assert.ok(steep.takes[0] === 'ledgeHang' && !steep.takes.includes('ledgeClimb') && steep.grounded !== true, `nobody is lifted onto a roof too steep to stand on: ${JSON.stringify({ ...steep, hands: 0 })}`)
  const low = catches(eave(21, { over: 12 }))
  assert.ok(!low.takes.includes('ledgeClimb') && low.grounded !== true, `nor where there is no room over it: ${JSON.stringify({ ...low, hands: 0 })}`)
  assert.deepEqual(catches(eave(21), { space: () => false }).takes, [], 'nothing is caught without Space')
  for (const top of [25, 27, 32]) assert.deepEqual(catches(eave(top, { rise: 0 })).takes, [], `nor a lip ${top} cells over the feet`)
  assert.deepEqual(catches(eave(21, { lip: 12 })).takes, [], 'nor one too far off')
  assert.deepEqual(catches(eave(21), { wish: [0, 1] }).takes, [], 'nor one behind their back')
  const dropped = catches(eave(21), { space: (i) => i < 14, wants: (i) => (i < 14 ? [0, -1] : null), crouch: (i) => i > 30 })
  assert.ok(dropped.takes[0] === 'ledgeHang' && dropped.grounded === false && dropped.up < 3, 'let go of on purpose, it is let go')
  const balcony = catches(shelf(21), { seconds: 0.5 })
  assert.ok(balcony.takes[0] === 'ledgeHang' && balcony.hands.every(([ahead, up]) => Math.abs(ahead - 6) <= 1.5 && Math.abs(up - 21) < 0.5), 'a flat shelf is held where it was')
  console.log('  from the air: a pitched roof by its lip, and up; not a steep one, nor one with no room, nor one out of reach')
}

// Out of the sea (#2372) a height is counted from the waterline, and not from a swimmer's feet, which are 1.4 m under it. Here there
// is no core: a sea at `WATER`, and `solid(ahead, up)` for what stands in it, `up` over the water.
{
  const WATER = 200, FEET = WATER - 14
  /** Swims at what stands there for four seconds with Space held, and says what came of it. */
  const climbs = (solid, { water = WATER, off = true, feet = FEET, wish = [0, -1], keys = {} } = {}) => {
    const columns = (x, y0, z, dx, dz, steps, lanes, gap) => {
      const out = new Uint32Array(steps * lanes * 3)
      for (let lane = 0; lane < lanes; lane++) for (let i = 0; i < steps; i++) {
        const ahead = Math.floor(-(z + dz * i + dx * (lane - (lanes - 1) / 2) * gap))
        for (let n = 0; n < 96; n++) if (solid(ahead, y0 + n - WATER)) out[(lane * steps + i) * 3 + (n >> 5)] |= 1 << (n & 31)
      }
      return out
    }
    const t = createTraverse({ columns, takes: () => RULED, jump: () => 38 }), takes = new Set()
    let at = [0, feet, 0], speed = [0, 0, 0], yaw = 0, jerk = 0
    for (let i = 0; i < 240; i++) {
      const said = t.step(1 / 60, { feet: at, speed, yaw, wish, jump: true, pressed: false, crouch: false, off, top: 70, ...(water === null ? {} : { water }), ...keys })
      if (!said) return { up: at[1] - WATER, takes: [...takes], waits: t.waits, jerk }
      if (said.feet) { jerk = Math.max(jerk, Math.hypot(...said.feet.map((v, a) => v - at[a]))); at = [...said.feet] }
      if (isEnd(said)) return { up: at[1] - WATER, takes: [...takes], grounded: said.grounded, jerk }
      takes.add(said.take); yaw = said.yaw; speed = said.speed
    }
    return { up: at[1] - WATER, takes: [...takes], jerk }
  }
  const quay = (top, from = 3) => (ahead, up) => ahead >= from && up < top
  for (const top of [-4, 0, 2, 10, 20, 28, 32]) {
    const c = climbs(quay(top))
    assert.ok(c.grounded && Math.abs(c.up - top) < 0.01, `up onto a quay ${top} cells over the sea: ${JSON.stringify(c)}`)
    assert.ok(c.jerk < 2.5, `and carried there, not thrown: ${c.jerk.toFixed(1)} cells in a frame at the most`)
  }
  for (const top of [33, 40, 60]) assert.deepEqual(climbs(quay(top)).takes, [], `no way up a wall of ${top} cells`)
  assert.deepEqual(climbs(quay(28), { water: null, off: false }).takes.filter((t) => t === 'wallClimb'), [], 'from its feet the same quay is 42 cells, and out of reach')
  assert.equal(climbs((ahead, up) => ahead >= 3 && up >= 22 && up < 28).grounded, true, 'a pier on piles, with only its deck to take hold of')
  assert.deepEqual(climbs((ahead, up) => ahead >= -9 && up >= 22 && up < 28).takes, [], 'not up through the deck from under it')
  assert.deepEqual(climbs((ahead, up) => ahead >= 3 && (up < 28 || up >= 40)).takes, [], 'nor to where there is no room to stand')
  assert.deepEqual(climbs(quay(28), { feet: WATER - 24 }).takes, [], 'nor with the head under water')
  assert.deepEqual(climbs(quay(28), { wish: [0, 1] }).takes, [], 'nor behind their back')
  assert.deepEqual(climbs(quay(28), { keys: { jump: false } }).takes, [], 'nor without Space')
  const far = climbs(quay(28, 12))
  assert.ok(far.takes.length === 0 && far.waits, 'a little further off the press waits for it')
  console.log('  out of the sea: up a quay of 28 cells, not a wall of 40')
}
