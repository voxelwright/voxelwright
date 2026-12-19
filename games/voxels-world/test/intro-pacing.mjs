// Act 0's pace without a GPU (#1972): in a scripted first-time run no more than 10 s pass with nothing for the player
// to decide. The run is the real features/intro.ts over a stand-in street (test/intro-sim.mjs), so the timeline is
// what the chase does, not a list written beside it.
//
//   node test/intro-pacing.mjs
//
// It covers from the wheel ('handover') to the clean escape ('clear'). The unpursued drive to Mack's after that is
// longer than 10 s and is not judged: its answer, the run for the closing shutter, is a trial behind a switch.
// What it cannot say: whether a decision is a good one, or is seen in time in the picture.
import { attentive, playIntro } from './intro-sim.mjs'
import { backsOff, roadTo, wayRound } from './lib/backs-off.mjs'
import { carsBy, isTraffic } from './lib/cars-by.mjs'
import { downtime, waitsFor, whoseFault } from './lib/downtime.mjs'
import { timeBox } from './lib/time-box.mjs'
import { homeAgain } from './lib/home-again.mjs'
import { askedFor, longestWait, longestWaitOfTries } from './lib/longest-wait.mjs'
import { driveOnPaper, drawnStreet, stoodFar } from './lib/paper-street.mjs'
import { into, wayOut } from './lib/way-out.mjs'
import { longestUnmade } from './lib/road-ahead.mjs'
import { seatedAfter } from './lib/seated-after.mjs'
import { backingTurn, crossing, followsAt, leansOn, ourSide, patience, pedal, queueEnd, roadOn, standingTransit, staysBehind, stillRound, stopsAtLight } from './lib/street-manners.mjs'

const MOST_S = 10

// The same driver on the chase as it was at 930fb57e6, before the beats: recorded with
//   INTRO_ROOT=<that checkout> (test/intro-sim.mjs). One barricade, then 52 s to the cut-in.
const BEFORE = [[0.03, 'begun'], [0.03, 'handover'], [0.07, 'barricade'], [55.8, 'cutoff'], [57, 'call'], [57, 'downtown'], [57, 'left the route'], [58.07, 'boost'], [77.27, 'hide'], [89.4, 'lost'], [97.4, 'clear']].map(([t, kind]) => ({ t, kind }))

let passed = 0
const failures = []
const check = (ok, what) => { if (ok) { passed++; console.log(`  ok  ${what}`) } else { failures.push(what); console.log(`  FAIL ${what}`) } }
const say = (w) => `${w.wait.toFixed(1)} s with nothing to decide, ${w.from.toFixed(0)} to ${w.to.toFixed(0)} s`

const before = longestWait(BEFORE)
check(before.wait > MOST_S, `the chase before the beats fails (${say(before)})`)
// A minute of streets with the police on the car and nothing new is not a minute of deciding.
const wander = longestWait([[0, 'handover'], [4, 'hide'], [64, 'lost'], [72, 'clear']].map(([t, kind]) => ({ t, kind })))
check(wander.wait > MOST_S, `a minute of hiding in which nothing happens is a wait (${say(wander)})`)
for (const [name, opts] of [['a first-time player', {}], ['a quick one', { late: 0.6 }], ['a careful one, at 76 mph', { cruise: 34 }]]) {
  const run = await playIntro({ driver: attentive(opts), hidden: (c) => c.s > 46_500, until: (s) => s.events.some((e) => e.kind === 'clear' || e.kind === 'retry'), most: 160 })
  const w = longestWait(run.events), bridge = run.events.filter((e) => ['barricade', 'gate', 'flank', 'pincer'].includes(e.kind) && e.s < 3292)
  check(longestWaitOfTries(run.events).wait === w.wait, `${name}, with no retry, is one try`)
  check(run.events.some((e) => e.kind === 'clear') && w.wait <= MOST_S, `${name} never waits over ${MOST_S} s (${say(w)})`)
  check(new Set(bridge.map((e) => e.kind)).size >= 3, `${name} meets at least three kinds of thing on the bridge (${bridge.map((e) => `${e.kind} ${e.t.toFixed(0)} s`).join(', ')})`)
}

// A run with retries is judged in every try: a dull minute and a half is not forgiven for the wreck at the end of it.
{
  const tries = (list, busy) => longestWaitOfTries(list.map(([t, kind, note]) => ({ t, kind, note })), busy)
  const quick = [[0, 'handover'], [4, 'flank'], [9, 'broke'], [14, 'boost'], [20, 'boost'], [24, 'wreck'], [26, 'retry'], [30, 'flank'], [36, 'broke'], [40, 'boost'], [44, 'clear']]
  const dull = tries([[0, 'handover'], [4, 'boost'], [94, 'wreck'], [95.5, 'retry'], [99, 'flank'], [104, 'broke'], [108, 'clear']])
  check(dull.wait === 90 && dull.from === 4 && dull.to === 94, `90 idle seconds before a retry are a wait (${say(dull)})`)
  const second = tries([[0, 'handover'], [3, 'wreck'], [5, 'retry'], [8, 'boost'], [60, 'boxed'], [62, 'retry'], [66, 'clear']])
  check(second.wait === 52 && second.from === 8, `so are those of a second try (${say(second)})`)
  check(tries(quick).wait <= 6 && tries([[0, 'handover'], [5, 'wreck'], [40, 'retry'], [44, 'clear']]).wait === 5, `a lively run passes, and the hold after a wreck is no part of a try (${say(tries(quick))})`)
  // Run 39, from the retry: the street to hide in is the player's to pick, as it is when the hiding first begins, and for no longer.
  const hiding = (to, lost) => tries([[0, 'handover'], [2, 'boxed'], [134.4, 'retry', to], [140.6, 'turn'], [lost, 'lost'], [lost + 5, 'clear']])
  check(hiding('hide', 151).wait < 5 && hiding('downtown', 151).wait > MOST_S && hiding('hide', 160).wait > MOST_S, `a retry that starts the hiding again counts as the first did, one further back does not, and ${(160 - 146.4).toFixed(0)} s after that choice is still a wait (${say(hiding('hide', 160))})`)
  check(tries([[0, 'handover'], [4, 'boost'], [94, 'wreck'], [95.5, 'retry'], [99, 'clear']], Array.from({ length: 30 }, (_, i) => [i * 3, i * 3])).wait <= 7, 'a car shoved about all that time was not idle')
  // Run 43 was caught while it hid, and that hiding was counted as no time at all. It is the player's to choose in, for as long as any other.
  const caught = (boxed) => tries([[0, 'handover'], [3, 'hide'], [boxed, 'boxed'], [boxed + 1.5, 'retry'], [boxed + 5, 'clear']])
  check(caught(20).wait === 5 && caught(40).wait === 25, `a hiding that ends in a capture counts for its first 12 s, and the rest of it is a wait (${say(caught(40))})`)
  // And a press the police gave up, which no event ends: it was on the screen for seven seconds. An order on the screen is nobody's wait, a place to go is.
  const look = (t, title) => ({ t: t * 1000, text: [title, ''] }), shown = askedFor([look(184.9, 'Cops closing in'), look(185.6, 'Cruiser on your right'), look(191.8, 'Cruiser on your right'), { t: 191_900, keys: [] }, look(191.9, 'Break line of sight'), look(195, 'Break line of sight')])
  check(shown.length === 1 && shown[0][0] === 184.9 && shown[0][1] === 191.8, `what the screen asks about a cruiser is a thing to decide while it stands there (${JSON.stringify(shown)})`)
  const given = [[0, 'handover'], [1, 'hide'], [13, 'turn'], [184.9 - 170, 'flank'], [195.1 - 170, 'lost'], [200 - 170, 'clear']]
  check(tries(given).wait > MOST_S && tries(given, shown.map(([a, b]) => [a - 170, b - 170])).wait < 5, 'so a press that was given up is no empty stretch, and without it on the screen it is one')
}

// What the played bail-out check makes of the frames after its retry. It once took no frames at all for a good view.
{
  const run = (f = () => ({}), n = 190) => Array.from({ length: n }, (_, i) => ({ t: 1000 + i * 16.7, car: 8, tumbling: false, on: false, away: 6, ...f(i) }))
  const judge = (frames) => seatedAfter(frames, { from: 1000, left: 7 }).wrong
  check(!judge(run()).length && !judge(run((i) => (i < 20 ? { away: 60 } : {}))).length, 'a driver seated in a new car with the view on it is well')
  check(judge([]).length && judge(run(undefined, 20)).length && judge(run(undefined, 100)).length, 'no frames, a few, or a window cut short are not')
  check(judge(run(() => ({ car: 7 }))).length && judge(run((i) => (i === 90 ? { tumbling: true } : {}))).length && judge(run((i) => (i > 150 ? { on: true } : {}))).length, 'nor the old car, a tumble left over, or being on foot')
  check(judge(run((i) => (i > 100 ? { away: undefined } : {}))).length && judge(run((i) => (i === 120 ? { away: 40 } : {}))).length, 'nor a view that is nowhere, or far from the car')
}

// The played check's own driver (test/lib/key-driver.mjs): it waits in a queue and backs out of what it is against. In a
// played run it reversed twelve times in a minute in front of a red light, once because it was queueing as it should.
{
  const stand = (o, seconds) => {
    const me = { slow: 0, waited: 0, backTill: 0, backs: 0, backAt: null }, backs = []
    for (let t = 0; t < seconds * 1000; t += 20) {
      const ms = backsOff(me, { t: 60_000 + t, dt: 0.02, v: 0, want: 170, patience: 15, behind: 250, x: 0, z: 0, ...o })
      if (ms > 0) me.backTill = 60_000 + t + ms
      if (ms) backs.push({ t: t / 1000, ms })
    }
    return backs
  }
  check(!stand({ want: 0 }, 14).length, 'behind a stopped queue the driver waits')
  check(stand({ want: 0 }, 20).length === 1, 'a queue that never moves is backed out of after 15 s')
  check(stand({ want: 0, patience: 1.4 }, 3).length === 1, 'with the police behind it does not wait')
  const held = stand({}, 12)
  check(held[0]?.t < 1.6 && held[1].ms > held[0].ms, 'on the gas and held it backs off at once, further the second time')
  check(stand({ behind: 5 }, 12).every((b) => b.ms === -1) && stand({ behind: 5, want: 0, patience: 1.4 }, 3).length > 0 && !stand({ behind: 5, want: 0 }, 14).length, 'it does not back into the car behind: hemmed in it leans on the one ahead, and in a queue it waits')
  check(stand({ behind: 20 }, 3)[0].ms < 800, 'and goes no further back than there is road')
  const road = (c, o = {}) => roadTo({ right: 0, v: 0, ...c }, { gap: 15, v: 0, right: 0, o: 0, room: 26, ...o })
  check(road({}) === 15 && road({}, { o: 40 }) === 15, 'a car standing close ahead is in the way, on every line')
  check(road({}, { gap: 35, o: 40 }) === Infinity, 'a car length back there is a way round it')
  check(road({}, { gap: 300, v: 170, o: 40 }) === Infinity && road({}, { gap: 300, v: 170 }) === 300, 'at speed it is passed by changing lane')
  check(road({ v: 170 }, { gap: 60, v: 170 }) === Infinity, 'one ahead at the same speed is not in the way')
  // The alley off Stevenson: a car struck and left in the middle of it, the buildings 48 cells either side.
  const left = { s: 54, long: 23, right: -1, wide: 11 }, lines = Array.from({ length: 17 }, (_, i) => i * 8 - 64)
  const past = (o = {}) => wayRound(left, { cars: [left], lines, right: 14, room: 16, open: (l) => Math.abs(l) < 40, ...o })
  check(past() === 32 && past({ right: -9 }) === -32, 'a car left in the road is gone round on the nearer side')
  check(past({ cars: [left, { s: 60, long: 23, right: 34, wide: 11 }] }) === -32 && past({ open: () => false }) === null, 'not through another car, nor a wall')
  // Ours, one driven past, one struck and left, and one of the crates a crash throws about.
  const own = { id: 1, alive: true, size: [46, 12, 23], at: [0, 10, 0] }, driven = { id: 2, alive: true, size: [46, 14, 23], at: [90, 10, 0] }, struck = { id: 3, alive: true, size: [46, 14, 23], at: [30, 10, 0] }, crate = { id: 4, alive: true, size: [12, 12, 12], at: [20, 10, 0] }
  const street = { carOfThing: (id) => ({ 1: { id: 11 }, 2: { id: 12 }, 3: { id: 13 } })[id] ?? null, snapshot: () => [{ id: 11, modelId: 'toro_furia_60', x: 0, z: 0 }, { id: 12, modelId: 'toro_furia_60', x: 90, z: 0 }] }
  const seen = carsBy({ street, alive: { things: [own, driven, struck, crate], where: (o) => ({ at: o.at, front: [1, 0, 0] }) } }, own, 0, 0, 300)
  check(seen.map((c) => c.id).join() === '12,13' && seen[1].x === 30 && seen[1].long === 46, 'it sees the car it struck and one of its own model, and not itself')
  // Left standing there, it would be traffic for as long as it stands, in a street with none.
  check(!isTraffic(seen[1]) && isTraffic(seen[0]) && !isTraffic({ ...seen[0], police: true }), 'of which only the one that drives is traffic')
  const light = (shown, left, v = 170) => stopsAtLight({ shown, left, v })
  check(light('red', 300) === 300 && light('red', 100) === 100 && light('red', -5, 0) === 0, 'a red light is stopped for at its line')
  check(light('green', 100) === Infinity && light('red', -40, 60) === Infinity, 'a green one is not, nor one whose line is behind')
  check(light('amber', 300) === 300 && light('amber', 100) === Infinity, 'an amber is, with the road to stop in')
  const full = (standing) => stopsAtLight({ shown: 'green', left: 40, v: 100, across: 70, standing })
  check(full(120) === 40 && full(30) === Infinity && full(200) === Infinity, 'nor is a junction driven into that has no room left beyond it')
  const two = { flags: 0, lanes: 1, line: [0, 0, 500, 0] }, one = { flags: 1, lanes: 2, line: [0, 0, 500, 0] }, across = { flags: 1, lanes: 2, line: [100, -200, 100, 200] }, whole = { wish: 0, left: -Infinity }
  check(ourSide([across, two], 100, 10, 1, 0).left === 8 && ourSide([{ ...across, flags: 0 }, one], 100, 10, 1, 0).left === -Infinity && JSON.stringify(ourSide([], 0, 0, 1, 0)) === JSON.stringify(whole), 'a two-way street is known by its own road, not by the one that crosses it')
  // Run 38: South Van Ness, three lanes each way as two one-way roads, where it stood for the red light 60 cells left of its line.
  const down = { flags: 65, lanes: 3, line: [511915, 692055, 512003, 692304] }, up = [{ flags: 73, lanes: 3, line: [512112, 692274, 512085, 692158] }, { flags: 73, lanes: 3, line: [512085, 692158, 512039, 691935] }]
  const len = Math.hypot(88, 249), dx = 88 / len, dz = 249 / len, at = (s) => ourSide([down, ...up, across], 511915 + dx * s, 692055 + dz * s, dx, dz)
  check([40, 110, 160, 240].every((s) => at(s).left === -38.5 && at(s).wish === 0) && ourSide([down], 511950, 692154, dx, dz).left === -Infinity, 'run 38: on a divided street its own lanes are its side, and on a one-way street by itself the whole width is')
  // Out of the alley onto Mission (run 21): a pickup going across, 8 m ahead as they met, at 6 m/s.
  const looks = (o, v = 60) => crossing({ cars: [{ x: 90, z: -60, heading: Math.PI / 2, v: 60, long: 57, wide: 26, ...o }], at: (d) => ({ x: d, z: 0 }), hx: 1, hz: 0, v })
  check(looks({}) > 30 && looks({}) < 90, `a car that crosses ahead is seen in time to stop for it (${looks({}).toFixed(0)} cells of road)`)
  check(looks({ z: 60 }) === Infinity && looks({ v: 0 }) === Infinity && looks({ heading: 0, z: 0 }) === Infinity && looks({ z: -400 }) === Infinity, 'one that has gone by, stands, goes our way or is far off is not waited for')
  // Run 27, at the last light before the shop: the crossing's lanes reach 9 m up our street, and it stood 3.8 m before its middle.
  const last = (line) => stopsAtLight({ shown: 'red', left: 62 + 100 - line, v: 100, across: 2 * line })
  check(last(94) === 68 && stopsAtLight({ shown: 'red', left: 62 - 24 - 94, v: 0, across: 188 }) === Infinity, 'it stops where the lanes that cross begin, however wide they are, and one that is in among them drives out')
  check(looks({}, 0) < 90, 'and standing at the mouth of the alley it still waits for it')
  // Mission, two ways (run 26): it stood still for a bus in the other lane as if that crossed, and then beside it for a minute,
  // because it wanted more room next to the bus than there was. Tried in streets full of cars drawn at random, not in that one.
  const oncoming = [8, 12, 20, 33].flatMap((clear) => [30, 60, 120, 200].flatMap((x) => [26, 57, 122].map((long) => crossing({ cars: [{ x, z: -(13 + 11 + clear), heading: Math.PI, v: 60, long, wide: 26 }], at: (d) => ({ x: d, z: 0 }), hx: 1, hz: 0, v: 170 }))))
  check(oncoming.every((d) => d === Infinity) && crossing({ cars: [{ x: 120, z: -6, heading: Math.PI, v: 60, long: 57, wide: 26 }], at: (d) => ({ x: d, z: 0 }), hx: 1, hz: 0, v: 170 }) < 120, 'one that comes the other way in its own lane is not waited for, and one that comes at us is')
  {
    let seed = 7, open = 0, shut = 0
    const rnd = (a, b) => a + (b - a) * ((seed = (seed * 48271) % 2147483647) / 2147483647), bad = []
    for (let n = 0; n < 20_000; n++) {
      const right = rnd(8, 26), v = [0, 60, 170][n % 3], cars = []
      for (let i = rnd(1, 6) | 0; i > 0; i--) {
        const bus = rnd(0, 1) < 0.3, c = { s: rnd(-150, 300), right: rnd(-70, 70), long: bus ? 61 : 24, wide: bus ? 13 : 12, v: [0, 0, 60, -60][rnd(0, 4) | 0], wait: ['', 'queue', 'lights', 'vehicle'][rnd(0, 4) | 0], model: bus ? 'bus' : 'saloon', parked: false }
        // Nothing stands inside us.
        if (Math.abs(c.s) < c.long + 24 && Math.abs(c.right - right) < c.wide + 11) continue
        cars.push(c)
      }
      const { free } = roadOn(right, { cars, right, v, reach: 374, keeps: true, rules: { roadTo, staysBehind, standingTransit } }), off = (c) => Math.abs(c.right - right) - c.wide - 11, ahead = (c) => c.s - c.long - 24
      // Nobody ahead within a metre of our own line: it is driven. Somebody who stands in it: never past them.
      if (cars.every((c) => ahead(c) < 0 || off(c) > 10)) { open++; if (free !== 374) bad.push({ right, v, cars, free }) }
      const wall = Math.min(...cars.filter((c) => c.v === 0 && ahead(c) >= 0 && off(c) < 0).map(ahead))
      if (v === 170 && wall < 374) { shut++; if (free > wall + 1e-9) bad.push({ right, v, cars, free, wall }) }
    }
    check(!bad.length && open > 3000 && shut > 1000, `in 20,000 streets drawn at random it drives where its lane is clear (${open}) and never through a car that stands in it (${shut})${bad.length ? `: ${bad.length} wrong, as ${JSON.stringify(bad[0])}` : ''}`)
  }
  check(backingTurn(110, 0) === -1 && backingTurn(-110, 10) === 1 && backingTurn(5, 110) === 0, 'backing out of a turn too wide, the nose comes round to the road and not away from it')
}

// A drive that is late but gets there, one that stands, and one that never comes (#1972, run 27: 423 s, at the last light).
{
  const drive = (place, box = {}) => {
    const b = timeBox({ most: 420, past: 240, ...box }, 5000), said = []
    for (let t = 0; t < 900; t += 0.25) { const how = b.look(5000 + t * 1000, place(t)); if (how !== 'on') said.push(`${how}@${t.toFixed(0)}`); if (how === 'over' || how === 'stuck') break }
    return said.join()
  }
  const rolls = (t) => [t * 72, 0], waits = (t) => [Math.floor(t / 55) * 400, 0]
  check(drive(rolls) === 'late@420,over@660' && drive(waits) === 'late@420,over@660', `a drive that still gets on is told late once, and goes on for its 240 s (${drive(waits)})`)
  check(drive((t) => [Math.min(t, 430) * 72, 0]).startsWith('late@420,stuck@4') && drive((t) => [Math.min(t, 100) * 72, 0]).startsWith('stuck@1'), 'one that stands for a minute is stuck, late or not')
  check(drive(rolls, { past: 0 }) === 'over@420' && drive(() => null) === 'stuck@60', 'a stretch with no time to spare ends at its limit, and one with no car to see does not go on for ever')
  // [seconds, place, whether at a red light it obeyed], as recorded. Run 38 got going again after its light and then came up behind
  // a bus, which by the same street stepped on from there drives away. Run 34 stood behind a bus that never did.
  const stood = (parts, box) => { const b = timeBox({ most: 420, past: 240, ...box }, 0); let t = 0; for (const [s, at, red] of parts) for (const end = t + s; t < end; t += 0.25) if (b.look(t * 1000, at, red) === 'stuck') return Math.round(t); return null }
  const light38 = [[0.7, [511958, 692018]], [8.6, [511940, 692041]], [1.4, [511985, 692086]], [32.4, [512009, 692145], true], [4.1, [512008, 692141]], [1.3, [512013, 692207]], [15.9, [512026, 692267]]], lock34 = [[2.1, [512006, 691980]], [0.4, [511974, 692008], true], [40.5, [511977, 692006]], [3.3, [511973, 692019], true], [64.5, [511966, 692027]]]
  check(stood(light38) === null && stood(light38.map(([s, at]) => [s, at])) !== null, 'run 38: a red light it obeys is not being stuck')
  check(stood(lock34) !== null && stood([[200, [0, 0], true]]) === 94, `run 34: a lock is, though a light ahead is red, and so is a queue that outlasts its red (${stood(lock34)} s)`)
}

// What the drive to Mack's made the car wait for, apart from what the driver chose (#1972): run 23 stood for 135 s of 423.
{
  const bus = { model: 'trolley', v: 0, wait: 'bus stop', s: 86 }, car = { model: 'paymo', v: 0, wait: 'queue', s: 60 }
  check(standingTransit(bus) && !standingTransit(car) && !standingTransit({ ...bus, v: 60 }) && !standingTransit({ wall: true, s: 30 }), 'a trolley at its stop is known from a car in a queue and a trolley on its way')
  // Fifth and Mission: it pushed the car before it across the junction bumper to bumper, backed off, braked while it still
  // rolled back, which is the reverse, and stood across the road before a bus that waited for it.
  const queue = (gap, v, lead, s) => { for (let t = 0; t < s; t += 0.05) { const want = followsAt(gap, lead); v = Math.max(0, v + (want > v ? 3 : -6)); gap += (lead - v) * 0.05 } return gap }
  check(queue(2, 50, 50, 4) > 15 && queue(13, 0, 30, 6) > 15 && followsAt(0, 50) === 0 && followsAt(145, 0) === 120, `too close behind a car it lets the road between them open again (${queue(2, 50, 50, 4).toFixed(0)} cells after 4 s)`)
  const ahead = { right: 17, v: 20, wait: '', model: 'pious' }, close = { gap: 12, right: 26, room: 27 }
  check(staysBehind(ahead, close) && staysBehind({ ...ahead, v: 0, wait: 'lights' }, close) && !staysBehind({ ...ahead, wait: 'struck' }, close) && !staysBehind({ ...ahead, parked: true }, close) && !staysBehind(ahead, { ...close, gap: 90 }) && !staysBehind({ ...ahead, right: -20 }, close), 'it stays behind the car that pulls away before it, and not behind one that is left there')
  check(pedal({ v: 45, want: 0, rollsBack: true }) === 'w' && pedal({ v: 45, want: 0, rollsBack: false }) === 's' && pedal({ v: 5, want: 0, rollsBack: true }) === undefined && pedal({ v: 100, want: 170 }) === 'w' && pedal({ v: 190, want: 170 }) === undefined, 'a car that still rolls back is stopped with the gas, not with the reverse')
  // The two stops the runs recorded. Run 25: on the bumper of a car that drives at 5.8 m/s, and then at the nose of a bus that
  // waits for us. Run 26: a bus has come by in the other lane and stands in its queue beside us.
  const rules = { roadTo, staysBehind, standingTransit }, pushed = { s: 43, right: 17, v: 57.7, long: 24, wide: 11, wait: '', model: 'pious' }
  const behind = roadOn(26, { cars: [pushed], right: 26, v: 55, reach: 220, keeps: true, rules })
  check(behind.by === pushed && followsAt(behind.free, pushed.v) < 20, `run 25: against the car ahead it lets go of the gas (${followsAt(behind.free, pushed.v).toFixed(0)} cells a second behind ${pushed.v})`)
  check(patience({ s: 64, right: -16, v: 0, long: 61, wide: 13.1, wait: 'vehicle', waitReason: 'obstruction-no-bypass', parked: false, model: 'bus' }, standingTransit) === 15 && patience(bus, standingTransit) === Infinity && patience({ ...car, wait: 'struck' }, standingTransit) < 2 && patience(null, standingTransit) === 15, 'run 25: a bus that waits for us is backed away from, one at its stop is not')
  // It went round the car it had struck at 26,022 on its route, and held that line to the light at 26,071.
  const went = (s) => stillRound(2159, [{ id: 2159, s: 26_022 - s, long: 24 }, { id: 2325, s: 60, long: 28 }])
  check(went(25_972) && went(26_030) && !went(26_071) && !stillRound(2159, []), 'run 38: past the car it goes round, it is on its way back to its own side')
  check(stillRound(7, [{ id: 7, s: -60, long: 24, v: 60 }]) && !stillRound(7, [{ id: 7, s: -60, long: 24, v: 0 }]), 'and one that has set off again is let fall back further before it cuts in')
  check(patience({ ...bus, wait: 'queue', along: -0.63 }, standingTransit) === 15 && patience({ ...bus, wait: 'queue', along: 0.98 }, standingTransit) === Infinity, 'run 38: nor is one that faces us, across the crossing, at a stop to wait behind')
  const wedged = { ...bus, wait: 'car' }, queued = { ...car, wait: 'queue' }
  check([wedged, queued].every((by) => patience(by, standingTransit, 40) >= 15 && patience(by, standingTransit, 46) < 2) && patience(null, standingTransit, 46) === 15, 'run 34: a bus wedged beside a car, a light ahead, is given up on once nothing has moved for longer than a red lasts, and not before')
  // Run 39: at the mouth of an alley, a wreck on each side, before a car in a street that had locked.
  const lean = (by, stood) => leansOn(by, patience(by, standingTransit, stood))
  check(lean(queued, 46) && !lean(queued, 40) && !lean(bus, 40) && lean({ ...car, wait: 'struck' }, 2) && lean({ wall: true, s: 20 }, 2) && !lean(null, 60) && leansOn(null, 0), 'run 39: hemmed in, it leans on a car that has not moved for longer than a red lasts, and on none before')
  const stood = { s: -35, right: -16, v: 0, long: 61.05, wide: 13.23, wait: 'queue', parked: false, model: 'bus' }
  check(roadOn(16, { cars: [stood], right: 16, v: 0, reach: 220, keeps: true, rules }).free === 220 && roadOn(-16, { cars: [stood], right: 16, v: 0, reach: 220, keeps: true, rules }).free === 0, 'run 26: past the bus beside us the street is open, and its own lane is not')
  let t = 0
  const looks = [], add = (seconds, o) => { for (let i = 0; i < seconds * 10; i++) looks.push({ t: (t += 100), v: 0, free: 900, at: [0, 0], ...o }) }
  add(10, { v: 17 }); add(20, { light: 12 }); add(5, { light: 60, by: car, free: 10 }); add(8, { by: bus, free: 1, light: 300 }); add(5, { v: 4 })
  add(6, { by: car, free: 10 }); add(3, { by: car, free: 10, backing: true }); add(2, { by: { wall: true, s: 20, v: 0 }, free: 10 }); add(4, { meets: 40 }); add(1, { v: 17 })
  const d = downtime(looks), near = (a, b) => Math.abs(a - b) < 0.3
  // Run 24: behind a car that other cars had locked in the crossing, through two reds and a green.
  check(downtime([{ t: 0, v: 0, at: [0, 0] }, { t: 4000, v: 0, at: [0, 0] }]).total === 4, 'a gap between two looks is on the clock in full')
  const locked = downtime(Array.from({ length: 600 }, (_, i) => ({ t: i * 100, v: 0, at: [0, 0], free: 2, by: { ...car, wait: 'car' }, ...(i % 300 < 200 ? { light: 70 } : {}) })))
  check(near(locked.traffic, 60) && locked.red === 0 && locked.longest.why === 'traffic', `a car locked in the crossing is traffic, and not its red light (${JSON.stringify(locked)})`)
  check(near(d.red, 25) && near(d.transit, 8) && near(d.traffic, 6) && near(d.own, 9) && near(d.slow, 5) && near(d.total, 64), `lights, stops, traffic and the driver's own waits are told apart (${JSON.stringify(d)})`)
  check(near(d.longest.s, 33) && d.longest.why === 'red', `and the longest single stop is named (${d.longest.s.toFixed(0)} s, ${d.longest.why})`)
}

// The road ahead on the Bay Bridge, as two films of it recorded: how far it was made in cells of 0.1 to 1.6 m (#1972).
{
  const bridge = (stream, v = 40) => Array.from({ length: 100 }, (_, i) => ({ t: 47_000 + i * 200, m: 2080 + i * 8, v, stream }))
  const late = longestUnmade(bridge([0, 0, 0, 64, 538, 9520, 112])), whole = longestUnmade(bridge([62, 112, 122, 422, 819, 3616, 72]))
  check(late.wait > 19 && late.m === 2872, `twenty seconds over a bridge not made yet are seen (${late.wait.toFixed(1)} s, up to ${late.m} m)`)
  check(whole.wait === 0, 'and a road that is there is not one of them')
  check(longestUnmade(bridge([0, 0, 0, 64, 538, 9520, 112], 5)).wait === 0, 'nor a car that stands while the street round it is made')
}

// Run 41: the driver itself, with its looks and its keys, on a street on paper. It pulled out past the last car of a queue on Mission, found no
// place to come back in beside the bus before that, and stood in the oncoming lane until it was nose to nose with those who came.
{
  const kerbs = [61, -86].flatMap((z, k) => Array.from({ length: 12 }, (_, i) => ({ id: 2000 + 100 * k + i, kind: 'parked', x: i * 66 - 100, z, long: 47, wide: 22 })))
  const tail = { id: 819, x: 71, z: 17, long: 49, wide: 20, model: 'patrol', wait: 'queue' }, bus = { id: 741, x: 183, z: 17, long: 122, wide: 26, model: 'bus', wait: 'queue' }, taxi = { id: 900, x: 309, z: 17, long: 48, wide: 23, model: 'paymo', wait: 'its turn' }
  const told = ({ trace }) => { const far = stoodFar(trace), end = trace.at(-1); return { far: far.s, through: end.x >= 3000, hit: [...new Set(trace.map((l) => l.hit).filter(Boolean))], t: end.t } }
  const queue = told(await driveOnPaper({ cars: () => [tail, bus, taxi, ...kerbs], lights: (t) => [{ x: 840, line: 0, shown: t < 18 || (t > 44 && t < 78) ? 'red' : 'green' }] }))
  check(queue.through && queue.far < 5 && !queue.hit.length, `run 41: past a queue that has stood for longer than a red lasts it goes in one go, and is never left standing in the oncoming lane (${queue.far.toFixed(1)} s there)`)
  const stream = (t) => Array.from({ length: 14 }, (_, i) => ({ id: 500 + i, x: -900 + ((i * 480 + 60 * t) % 6720), z: 17, v: 60 }))
  const facing = told(await driveOnPaper({ at: { x: 0, z: -20 }, cars: (t) => [{ id: 1048, x: 55, z: -17, heading: Math.PI, wait: 'vehicle' }, { id: 1071, x: 120, z: -17, heading: Math.PI, wait: 'queue' }, ...stream(t), ...kerbs] }))
  check(facing.through && facing.far < 8, `run 41: and nose to nose there, with its own lane going by, it backs off and gets in again (${facing.far.toFixed(1)} s)`)
  const at = (c) => ({ ...c, s: c.x, right: c.z, long: c.long / 2, wide: c.wide / 2, v: 0 }), three = [tail, bus, taxi].map(at)
  check(queueEnd(three[0], { cars: three, view: 700, line: 816 })?.id === 900 && queueEnd(three[0], { cars: three, view: 700, line: 380 }) === null && queueEnd(three[0], { cars: three, view: 220, line: Infinity }) === null, 'a queue is gone round to its end, and not if that is at a red line or out of sight')
  // Streets drawn at random, where whoever it strikes stays there for good. That it gets through is what a played run needs of it. The other two bounds
  // are only what it did when this was written, with room over it: they tell a driver that got worse, and not one that is good enough.
  let stood = 0, lost = 0, hard = 0
  for (let n = 1; n <= 60; n++) {
    const street = drawnStreet(n * 7919), { trace } = await driveOnPaper(street)
    stood += stoodFar(trace).s > 10; lost += trace.at(-1).x < street.to
    hard += trace.filter((l) => l.blow > 30).length
  }
  check(lost === 0 && stood <= 6 && hard <= 20, `in 60 streets drawn at random it gets through all (${lost} not), seldom stands in the oncoming lane (${stood}) and seldom hits anybody hard (${hard})`)
  const far = { t: 0, v: 0, far: true, free: 0, light: 672, by: { ...bus, s: 43, v: 0 } }
  check(waitsFor(far) === 'own' && waitsFor({ ...far, far: undefined }) === 'red' && /DRIVER/.test(whoseFault(far)) && !/DRIVER/.test(whoseFault({ ...far, far: undefined })), 'run 41: what it stands for there is its own doing, and a run that ends there says so')
}

// Run 43: out of an alley to the right, where a robotaxi stood just past the corner and drove off as the driver came. It went for the pocket between
// that and a parked car, struck it, and shuffled for a minute between it and a second one it had struck. The taxi stands at several places here and sets
// off at several times, with and without another wreck across from it. The driver before this never got through 9 of 84 such corners.
{
  const kerbs = [61, -86].flatMap((z, k) => Array.from({ length: 24 }, (_, i) => ({ id: 2000 + 100 * k + i, kind: 'parked', x: 120 + i * 66, z, long: 47, wide: 22 })))
  let corners = 0, most = 0
  const shut = []
  for (const from of [50, 90, 180]) for (const off of [0, 6, 12]) for (const wreck of [false, true]) {
    let x = from, v = 0, was = 0
    const cars = (t, me) => {
      const ahead = me.x - x, room = ahead > 0 && Math.abs(me.z - 17) < 24 ? ahead - 66 : Infinity
      if (!me.struck.has(1041) && t > was) { v = t < off ? 0 : Math.min(100, Math.sqrt(Math.max(0, 100 * room)), v + 25 * (t - was)); x += v * (t - was) }
      was = t
      return [{ id: 1041, x, z: 17, v, wide: 23, model: 'paymo', wait: t < off ? 'robotaxi-stuck' : '' }, ...(wreck ? [{ id: 1291, x: from + 60, z: -22, heading: 2.9, wait: 'struck' }] : []), ...kerbs]
    }
    const { trace } = await driveOnPaper({ alley: 800, at: { x: 16, z: 620, yaw: -Math.PI / 2, v: 110 }, cars, seconds: 90, to: 1500 }), end = trace.at(-1)
    corners++; most = Math.max(most, end.t)
    if (end.x < 1500) shut.push(`${from}/${off}${wreck ? '/wreck' : ''}`)
  }
  check(!shut.length, `run 43: round the corner into a standing taxi, it finds its way on at all ${corners} (the slowest in ${most.toFixed(0)} s; not at ${shut.join(' ') || 'none'})`)

  // The way out itself: nose against a wreck square across the lane, a wall behind. Out by going back and forth, and never into anything.
  const boxes = [{ x: 40, z: 0, yaw: Math.PI / 2, long: 24, wide: 11 }], wall = (x) => x < -60, there = (x, z, yaw) => x > 140 && Math.abs(z) < 12 && Math.cos(yaw) > 0.92, left = (x) => Math.max(0, 140 - x)
  const way = wayOut({ x: 4, z: 0, yaw: 0, boxes, wall, there, left, into }), body = (p) => ({ ...p, long: 24, wide: 11 })
  check(way && way.some((p) => p.gear < 0) && way.every((p) => into(body(p), boxes[0]) <= into(body(way[0]), boxes[0]) && !wall(p.x - 24 * Math.cos(p.yaw))), `a way out is found by backing up first, clear of what stands there (${way?.length} poses)`)
  check(wayOut({ x: 4, z: 0, yaw: 0, boxes, wall: (x, z) => Math.abs(z) > 20 || x < -60, there, left, into }) === null, 'and where there is none it says so')
  const first = wayOut({ x: 4, z: 0, yaw: 0, boxes, wall, there, left, into, not: [{ gear: way[0].gear, bend: way[0].bend }] })
  check(first && (first[0].gear !== way[0].gear || first[0].bend !== way[0].bend), 'a first move that did not go is not tried again')
  check(waitsFor({ v: 0, way: '1/9', free: 0, light: 600, by: { id: 1, v: 0, wait: 'lights' } }) === 'own', 'the time it takes is the driver\'s own, and no red light')
}

// The reload after the intro: run 40 gave up at 150 s with the cover up and could not say what it was waiting for (#1972).
{
  const held = { document: globalThis.document, engine: globalThis.engine }, page = { reload: async () => {}, evaluate: async (read) => read() }
  const cover = (text) => { globalThis.document = { querySelector: () => text && { innerText: text } } }
  cover('Warming graphics\n25/28'); globalThis.engine = undefined
  const why = await homeAgain(page, 120, 10).then(() => 'came back', (e) => e.message)
  check(/cover is still up, not landed, no starter beside the player, the arrival still holds/.test(why) && /"Warming graphics \/ 25\/28"/.test(why), `a reload that runs out of time says what it lacked (${why})`)
  cover(''); globalThis.engine = { homecoming: { landed: true }, carSummon: { car: {} }, remembering: { held: ['arrival'] } }
  check(/in 0\.12 s: the arrival still holds the controls \(/.test(await homeAgain(page, 120, 10).then(() => '', (e) => e.message)), 'and names only what is outstanding')
  const silent = await homeAgain({ ...page, evaluate: () => new Promise(() => {}) }, 120, 10).then(() => '', (e) => e.message)
  check(/nothing answered yet/.test(silent), 'a page that never answers still ends in time')
  cover('Landing'); setTimeout(() => { cover(''); engine.remembering.held = [] }, 60)
  const back = await homeAgain(page, 2000, 10)
  check(back.s < 1 && back.stages.map((l) => l.stage).join() === 'Landing', `and one that does come back gives its time and stages (${JSON.stringify(back)})`)
  Object.assign(globalThis, held)
}

console.log(failures.length ? `intro-pacing: ${failures.length} failed, ${passed} passed` : `intro-pacing: ${passed} passed`)
process.exit(failures.length ? 1 : 0)
