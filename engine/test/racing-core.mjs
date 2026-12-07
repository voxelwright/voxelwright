// Races (page/racing/): the three San Francisco courses held to the city (inside its bounds, every gate on its own
// road, and against the staged street graph where there is one), the race's phases, countdown and launch window,
// ordered and open checkpoints, laps, standings, split deltas and best times in storage, R to restart, and the
// beacons' looks and triangles. No GPU and no browser.
//
//   node test/racing-core.mjs
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  COURSES_SCHEMA, CourseError, ROAD_MAX_M, SF_BOUNDS, SF_WORLD_BOX, courseById, courseLengthM, crossCheckRoads,
  distanceToSegmentM, lapGates, parseCourses, validateCourses,
} from '../page/racing/courses.ts'
import {
  COUNTDOWN_MS, LAUNCH, TELEPORT_M, bestKey, createRace, gridSlots, readBest, restartKey, sweepHit,
} from '../page/racing/race-core.ts'
import {
  BEACON, BEACON_AMBER, BEACON_CYAN, KIND_BURST, KIND_CHEVRON, KIND_COLUMN, MAX_QUADS, VERTEX_FLOATS, beaconLooks, bindFlares,
  buildBeaconMesh, createFlares,
} from '../page/racing/checkpoints.ts'
import { worldBounds } from '../sf/corridor-shots.mjs'
import { latLonToWorldM } from '../sf/places.mjs'

const failures = []
let passed = 0
const test = async (what, fn) => {
  try { await fn(); passed++; console.log(`  ok  ${what}`) } catch (err) {
    failures.push(what)
    console.log(`  FAIL ${what}\n       ${(err instanceof Error ? err.message : String(err)).split('\n').join('\n       ')}`)
  }
}

const ROOT = new URL('../../', import.meta.url).pathname
const COURSES_PATH = join(ROOT, 'engine/sf/races/sf-courses.json')
const raw = readFileSync(COURSES_PATH, 'utf8')
const fresh = () => JSON.parse(raw)
const doc = parseCourses(fresh())
const clone = (v) => JSON.parse(JSON.stringify(v))

// ── The courses ──

await test('the courses file is valid: three courses, a sprint, a 2-lap circuit and an open race, each inside SF and on its roads', () => {
  const { problems, rows } = validateCourses(fresh())
  assert.deepEqual(problems, [])
  assert.deepEqual(doc.courses.map((c) => [c.id, c.mode, c.laps]), [
    ['bay-to-broadway', 'sprint', 1], ['neon-alley-circuit', 'circuit', 2], ['hillcrest-free-for-all', 'open', 1],
  ])
  for (const r of rows) console.log(`       ${r.id.padEnd(24)} ${String(r.mode).padEnd(8)} ${String(r.gates).padStart(2)} gates  ≥ ${(r.lengthM / 1000).toFixed(1)} km  worst gate ${r.worstRoadM} m off its road`)
  for (const r of rows) assert.ok(r.worstRoadM <= ROAD_MAX_M && r.lengthM > 2000, r.id)
})

await test("SF's box in world metres is the corners of SF_BOUNDS by sf/places.mjs, so courses.ts holds no copy of the projection", () => {
  const box = worldBounds({ lat: [...SF_BOUNDS.lat], lon: [...SF_BOUNDS.lon] })
  assert.deepEqual(box, { x: [...SF_WORLD_BOX.x], z: [...SF_WORLD_BOX.z] })
})

await test('each course goes where it says: the sprint runs down Hyde Street, the circuit runs Grant, Montgomery and Market, the open race ends at the Golden Gate', () => {
  const sprint = courseById(doc, 'bay-to-broadway')
  assert.deepEqual(sprint.checkpoints.map((g) => g.road.name), ['The Embarcadero', 'Broadway', 'Broadway', 'Columbus Avenue', 'Hyde Street'])
  assert.equal(sprint.finish.road.name, 'Hyde Street')
  const bore = sprint.checkpoints.find((g) => g.id === 'tunnel-bore')
  assert.ok(bore.road.tunnel && bore.covered && bore.floorM > 39 && bore.floorM < 55, 'the tunnel gate is in the bore, at its floor')
  const circuit = courseById(doc, 'neon-alley-circuit')
  assert.ok(['Grant Avenue', 'Montgomery Street', 'Market Street'].every((n) => circuit.checkpoints.some((g) => g.road.name === n)))
  assert.ok(circuit.shortcuts.length >= 3 && circuit.shortcuts.every((s) => ['service', 'residential'].includes(s.road.highway)), 'alley shortcuts')
  const open = courseById(doc, 'hillcrest-free-for-all')
  assert.ok(open.checkpoints.some((g) => g.road.name === 'Lombard Street') && open.finish.id === 'golden-gate-approach')
  // The finish lies west of every open gate: the Golden Gate approach is the far end of the city.
  assert.ok(open.checkpoints.every((g) => g.at[0] > open.finish.at[0] + 1500))
})

// Bay to Broadway's two ends (#704, Gate 3): it starts on the northbound Embarcadero in front of the Ferry Building, and
// it finishes going down Hyde Street to the Bay, north of Chestnut, not up it to Lombard.
// The clock tower: the hero's centre, then FB_TOWER_W (17.5 m, core/src/heroes.rs) towards Market Street, which is the
// quay axis (`at` to `toward`, southeast) turned a quarter, as heroes.rs defines the building's frame.
const FERRY_TOWER = (() => {
  const h = JSON.parse(readFileSync(join(ROOT, 'engine/sf/heroes.json'), 'utf8')).find((x) => x.name === 'Ferry Building')
  const [cx, cz] = latLonToWorldM(h.at[0], h.at[1]), [tx, tz] = latLonToWorldM(h.toward[0], h.toward[1])
  const l = Math.hypot(tx - cx, tz - cz), ux = (tx - cx) / l, uz = (tz - cz) / l
  return [cx - uz * 17.5, cz + ux * 17.5]
})()
const START_FERRY_M = 60
/** Hyde Street, then the way down: the last gate is on Hyde at Chestnut and the finish lies 300 m or more north of it (z counts south). */
const finishesDownHyde = (c) => {
  const turn = c.checkpoints.at(-1)
  return c.finish.road.name === 'Hyde Street' && turn.id === 'chestnut-hyde' && turn.road.name === 'Hyde Street' && c.finish.at[1] < turn.at[1] - 300
}
const startsAtFerry = (c) => Math.hypot(c.start.at[0] - FERRY_TOWER[0], c.start.at[1] - FERRY_TOWER[1]) <= START_FERRY_M

await test(`Bay to Broadway starts within ${START_FERRY_M} m of the Ferry Building's clock tower and finishes down Hyde Street north of Chestnut`, () => {
  const sprint = courseById(doc, 'bay-to-broadway')
  const away = Math.hypot(sprint.start.at[0] - FERRY_TOWER[0], sprint.start.at[1] - FERRY_TOWER[1])
  assert.ok(startsAtFerry(sprint), `the start is ${away.toFixed(1)} m from the Ferry Building's clock tower (${FERRY_TOWER.map((v) => v.toFixed(1))})`)
  assert.equal(sprint.start.road.name, 'The Embarcadero')
  assert.ok(finishesDownHyde(sprint), 'the last gate is on Hyde at Chestnut and the finish is well north of it, on Hyde')
  assert.ok(sprint.finish.at[1] > 65000 && sprint.finish.at[1] < 65600, 'the finish is at Beach Street, by Aquatic Park')
  // The control: the course as it was (rev 2: the start near Washington Street, the finish at Hyde and Lombard) fails both.
  const was = clone(sprint)
  was.start.at = [53213.5, 66524.4]; was.checkpoints.pop()
  was.finish = { id: 'russian-hill-crest', label: 'was', at: [51091.8, 65995], radiusM: 12, road: { name: 'Hyde Street', highway: 'tertiary', tunnel: false, segment: [[51091.8, 65995], [51093.1, 66002.3]] } }
  assert.ok(!startsAtFerry(was) && !finishesDownHyde(was), 'control: the old start and the old finish are refused')
})

await test('the check refuses a gate in cells, a gate with x and z swapped, a gate off its road, a sprint of two laps, a tunnel gate with no floor, two gates on top of each other', () => {
  const problemsOf = (edit) => { const d = fresh(); edit(d); return validateCourses(d).problems.join('\n') }
  assert.match(problemsOf((d) => { const g = d.courses[0].checkpoints[0]; g.at = [g.at[0] * 10, g.at[1] * 10] }), /outside San Francisco's box.*metres, not cells/)
  assert.match(problemsOf((d) => { const g = d.courses[0].checkpoints[0]; g.at = [g.at[1], g.at[0]] }), /outside San Francisco's box/)
  assert.match(problemsOf((d) => { const g = d.courses[2].checkpoints[1]; g.at = [g.at[0] + 80, g.at[1]] }), /lafayette-park is \d+\.\d m from Washington Street \(allowed 15 m\): off the road/)
  assert.match(problemsOf((d) => { d.courses[0].laps = 2 }), /a sprint runs once/)
  assert.match(problemsOf((d) => { const g = d.courses[0].checkpoints[2]; delete g.floorM; delete g.bandM }), /tunnel-bore: a gate in a tunnel needs floorM/)
  assert.match(problemsOf((d) => { const c = d.courses[1]; c.checkpoints[1].at = [c.checkpoints[0].at[0] + 5, c.checkpoints[0].at[1]] }), /one pass would take both/)
  assert.match(problemsOf((d) => { d.courses[1].id = d.courses[0].id }), /id is used twice/)
  assert.deepEqual(validateCourses({ schema: 'nope' }).problems, [`schema must be "${COURSES_SCHEMA}"`])
  assert.throws(() => parseCourses({ schema: 'nope' }), (err) => err instanceof CourseError && err.problems.length === 1)
})

// The live street graph: the whole pinned release where it is staged, otherwise the pilot squares in the repository.
const pin = JSON.parse(readFileSync(join(ROOT, 'engine/sf/pilot/current.json'), 'utf8')).release
const staged = join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', pin, 'graph')
const graphDir = process.env.VW_SF_GRAPHS ?? (existsSync(staged) ? staged : join(ROOT, 'engine/sf/pilot-graph'))
// A graph is a file a square kilometre, named by its south-west corner in UTM kilometres: 551.7_4183.5.json.
const squares = readdirSync(graphDir).filter((n) => /^\d+\.\d_\d+\.\d\.json$/.test(n))
const whole = squares.length >= 150
const squareKeys = new Set(squares.map((n) => n.slice(0, -5)))
/** Whether a point (world metres) lies in a square that was read. */
const covers = ([x, z]) => {
  const e = Math.floor((x + 500_000 - 700) / 1000) * 1000 + 700, n = Math.floor((4_250_000 - z - 500) / 1000) * 1000 + 500
  return squareKeys.has(`${(e / 1000).toFixed(1)}_${(n / 1000).toFixed(1)}`)
}
const readRoads = () => {
  const roads = []
  for (const f of squares) {
    for (const r of JSON.parse(readFileSync(join(graphDir, f), 'utf8')).roads) roads.push({ name: r.name, tunnel: r.tunnel !== 'no', line: r.line.map(([x, z]) => [x / 10, z / 10]) })
  }
  return roads
}

await test(`every gate, start and shortcut is on its road in the ${whole ? 'whole staged SF street graph' : 'pilot squares (no SF release staged: not a whole-city check)'}`, () => {
  assert.equal(doc.release, pin, 'the courses were read from the pinned release')
  const roads = readRoads()
  let checked = 0, unchecked = 0
  for (const c of doc.courses) {
    const r = crossCheckRoads(c, roads, { covers })
    assert.deepEqual(r.problems, [])
    checked += r.checked; unchecked += r.unchecked
  }
  console.log(`       ${checked} points checked against ${roads.length} roads in ${graphDir.replace(homedir(), '~')}${unchecked ? `; ${unchecked} outside it` : ''}`)
  if (whole) assert.equal(unchecked, 0)
  assert.ok(checked >= (whole ? 30 : 8))
  // And it does catch a gate moved off its road, or a tunnel gate set on the street over the bore.
  const moved = clone(doc.courses[0]); moved.finish.at = [moved.finish.at[0] + 80, moved.finish.at[1]] // along Beach Street, off Hyde
  assert.match(crossCheckRoads(moved, roads, { covers }).problems.join('\n'), /hyde-beach: \d+\.\d m from Hyde Street/)
  const surface = clone(doc.courses[0]); surface.checkpoints[2].road.tunnel = true
  const noBore = roads.filter((r) => !r.tunnel)
  assert.match(crossCheckRoads(surface, noBore, { covers }).problems.join('\n'), /tunnel-bore: no tunnel of Broadway/)
  assert.ok(covers([51073.4, 65886]) && covers([51540.9, 66564.3]), 'the Chestnut gate and the bore are in pilot squares too')
})

// ── A small course for the race's own rules: gates along x, 100 m apart ──

const road = (at) => ({ name: 'Test Street', highway: 'residential', tunnel: false, segment: [[at[0] - 5, at[1]], [at[0] + 5, at[1]]] })
const gate = (id, x, extra = {}) => ({ id, label: id, at: [50000 + x, 66000], radiusM: 10, road: road([50000 + x, 66000]), ...extra })
const line = (mode, laps = 1) => ({
  id: `line-${mode}`, rev: 1, name: 'Line', mode, laps, blurb: 'test',
  start: { at: [50000, 66000], headingDeg: 90, road: road([50000, 66000]) },
  checkpoints: [gate('a', 100), gate('b', 200), gate('c', 300)],
  finish: mode === 'circuit' ? gate('line', 0) : gate('end', 400),
  shortcuts: [],
})
const memory = () => { const m = new Map(); return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)) } } }
const record = (race) => {
  const log = []
  for (const t of ['countdown', 'launch', 'checkpoint', 'lap', 'finish', 'reset', 'phase']) race.on(t, (e) => log.push([t, e]))
  return log
}
/** Starts `race` at clock 0 and steps it to GO. */
const go = (race) => { race.start(); race.step(0); race.step(COUNTDOWN_MS) }
/** Drives `id` along x from `from` to `to` in `stepM` metre reports, `msPerStep` apart, starting at clock `t0`; returns the clock. */
const drive = (race, id, from, to, { stepM = 5, msPerStep = 100, t0, z = 66000, y } = {}) => {
  let t = t0
  const dir = Math.sign(to - from)
  for (let x = from; dir > 0 ? x <= to : x >= to; x += dir * stepM) { race.step(t); race.report(id, 50000 + x, z, y); t += msPerStep }
  return t
}

await test('phases: idle, countdown with 3, 2, 1 a second apart, racing at GO, finished when the player finishes; illegal moves say no', () => {
  const race = createRace(line('sprint'), { racers: [{ id: 'p', player: true }], storage: null })
  const log = record(race)
  assert.equal(race.phase, 'idle')
  assert.equal(race.restart(), false, 'nothing to restart')
  assert.equal(race.abort(), false)
  assert.equal(race.start(), true)
  race.step(0)
  assert.equal(race.phase, 'countdown')
  assert.ok(race.controlsLocked)
  assert.equal(race.start(), false, 'no start while counting down')
  race.step(999)
  assert.deepEqual(log.filter(([t]) => t === 'countdown').map(([, e]) => e.count), [3])
  race.step(1000); race.step(2000)
  assert.deepEqual(log.filter(([t]) => t === 'countdown').map(([, e]) => e.count), [3, 2, 1])
  assert.equal(race.clockMs, -1000)
  race.step(3000)
  assert.equal(race.phase, 'racing')
  assert.ok(!race.controlsLocked)
  assert.deepEqual(log.filter(([t]) => t === 'countdown').map(([, e]) => e.count), [3, 2, 1, 0])
  drive(race, 'p', 0, 420, { t0: 3000 })
  assert.equal(race.phase, 'finished')
  assert.deepEqual(log.filter(([t]) => t === 'phase').map(([, e]) => `${e.from}>${e.phase}`), ['idle>countdown', 'countdown>racing', 'racing>finished'])
  assert.equal(race.abort(), true)
  assert.equal(race.phase, 'aborted')
  assert.equal(race.restart(), true)
  assert.equal(race.phase, 'countdown')
  assert.deepEqual(log.filter(([t]) => t === 'reset').map(([, e]) => e.reason), ['restart'])
  race.reset()
  assert.equal(race.phase, 'idle')
  assert.equal(race.clockMs, 0)
})

await test('a long frame announces every count it stepped over, in order, and the race clock starts exactly at GO', () => {
  const race = createRace(line('sprint'), { racers: [{ id: 'p', player: true }], storage: null })
  const log = record(race)
  race.start(); race.step(10_000)
  race.step(13_400)
  assert.deepEqual(log.filter(([t]) => t === 'countdown').map(([, e]) => e.count), [3, 2, 1, 0])
  assert.equal(race.clockMs, 400, 'GO was at 13 000, not when the frame arrived')
})

await test('the countdown starts at the first step after start, not at a clock last stepped long ago or never', () => {
  const race = createRace(line('sprint'), { racers: [{ id: 'p', player: true }], storage: null })
  const log = record(race)
  race.start()
  assert.equal(race.phase, 'countdown')
  assert.equal(race.clockMs, -COUNTDOWN_MS)
  race.step(50_000) // a page clock, first stepped well after load
  assert.deepEqual(log.filter(([t]) => t === 'countdown').map(([, e]) => e.count), [3])
  assert.equal(race.clockMs, -COUNTDOWN_MS)
  race.step(53_000)
  assert.equal(race.phase, 'racing')
  race.step(60_000); race.restart(); race.step(90_000) // restarted after a long pause
  assert.equal(race.phase, 'countdown')
  assert.equal(race.clockMs, -COUNTDOWN_MS)
})

await test('ordered gates count only in order: driving past b before a takes nothing, and reports during the countdown take nothing', () => {
  const race = createRace(line('sprint'), { racers: [{ id: 'p', player: true }], storage: null })
  const log = record(race)
  race.start(); race.step(0)
  race.report('p', 50085, 66000); race.step(500); race.report('p', 50115, 66000) // through a, counting down
  race.step(COUNTDOWN_MS)
  assert.equal(log.filter(([t]) => t === 'checkpoint').length, 0)
  // Off the road round a's far side, then down through b.
  race.report('p', 50115, 66100); race.step(3100); race.report('p', 50200, 66100); race.step(3200); race.report('p', 50200, 66000); race.step(3300); race.report('p', 50210, 66000)
  assert.equal(log.filter(([t]) => t === 'checkpoint').length, 0)
  assert.equal(race.targets('p').next[0].id, 'a')
  race.step(3400); race.report('p', 50100, 66000)
  assert.deepEqual(log.filter(([t]) => t === 'checkpoint').map(([, e]) => e.gate.id), ['a'])
  assert.equal(race.targets('p').next[0].id, 'b')
})

await test('a fast car is swept through a gate it jumps over in one frame, at the time it entered it; a teleport takes nothing', () => {
  assert.ok(sweepHit(0, 0, 80, 0, [40, 3], 10) > 0.3 && sweepHit(0, 0, 80, 0, [40, 30], 10) === -1)
  const race = createRace(line('sprint'), { racers: [{ id: 'p', player: true }], storage: null })
  const log = record(race)
  go(race)
  race.report('p', 50050, 66000); race.step(4000); race.report('p', 50140, 66000) // 90 m in one second, through a (90 to 110)
  const e = log.find(([t]) => t === 'checkpoint')[1]
  assert.equal(e.gate.id, 'a')
  assert.equal(e.splitMs, 3000 + Math.round((40 / 90) * 1000) - 3000, 'entered at x = 90, 40 of the 90 metres along')
  race.step(4100); race.report('p', 50140 + TELEPORT_M + 70, 66000) // a respawn past b, c and the finish
  assert.equal(log.filter(([t]) => t === 'checkpoint').length, 1)
  assert.equal(race.targets('p').next[0].id, 'b')
})

await test('a gate with a floor counts only at that height: the street over the Broadway Tunnel does not take the bore', () => {
  const course = line('sprint')
  course.checkpoints[0] = { ...course.checkpoints[0], floorM: 46, bandM: 8, covered: true, road: { ...course.checkpoints[0].road, tunnel: true } }
  const race = createRace(course, { racers: [{ id: 'over' }, { id: 'under' }, { id: 'blind' }], storage: null })
  go(race)
  drive(race, 'over', 80, 120, { t0: 3000, y: 85 })
  drive(race, 'under', 80, 120, { t0: 3000, y: 47 })
  drive(race, 'blind', 80, 120, { t0: 3000 })
  assert.equal(race.targets('over').next[0].id, 'a')
  assert.equal(race.targets('under').next[0].id, 'b')
  assert.equal(race.targets('blind').next[0].id, 'a', 'a racer reporting no height cannot take a gate with a floor')
})

await test('a circuit: the line at the start is not a lap; each lap is timed; the race ends on the last crossing', () => {
  const race = createRace(line('circuit', 2), { racers: [{ id: 'p', player: true }], storage: memory() })
  const log = record(race)
  race.start(); race.step(0); race.report('p', 49990, 66000); race.step(COUNTDOWN_MS)
  let t = drive(race, 'p', -10, 310, { t0: 3000 }) // over the line, through a, b, c
  assert.equal(log.filter(([k]) => k === 'checkpoint').length, 3, 'the line crossed at the start counted for nothing')
  t = drive(race, 'p', 310, -15, { t0: t }) // back to the line: lap 1
  const laps = () => log.filter(([k]) => k === 'lap').map(([, e]) => e)
  assert.equal(laps().length, 1)
  assert.equal(laps()[0].bestLapMs, null)
  assert.equal(race.phase, 'racing')
  assert.equal(race.standings()[0].lap, 2)
  assert.equal(race.targets('p').finishNext, false)
  t = drive(race, 'p', -15, 310, { t0: t, msPerStep: 90 })
  assert.equal(race.targets('p').finishNext, true, 'on the last lap the line is the finish')
  drive(race, 'p', 310, -15, { t0: t, msPerStep: 90 })
  assert.equal(laps().length, 2)
  assert.ok(laps()[1].deltaMs < 0 && laps()[1].bestLapMs === laps()[0].lapMs, 'the second, quicker lap is measured against the first')
  assert.equal(race.phase, 'finished')
  const fin = log.find(([k]) => k === 'finish')[1]
  assert.equal(fin.totalMs, laps()[0].lapMs + laps()[1].lapMs)
})

await test('an open race takes its checkpoints in any order, and the finish only after all of them', () => {
  const course = line('open')
  const race = createRace(course, { racers: [{ id: 'p', player: true }], storage: null })
  const log = record(race)
  go(race)
  let t = drive(race, 'p', 0, 210, { t0: 3000, z: 66030 }) // alongside, missing them
  t = drive(race, 'p', 300, 420, { t0: t }) // c, then through the finish before a and b
  assert.deepEqual(log.filter(([k]) => k === 'checkpoint').map(([, e]) => e.gate.id), ['c'])
  assert.equal(race.phase, 'racing')
  assert.deepEqual(race.targets('p').next.map((g) => g.id), ['a', 'b'])
  t = drive(race, 'p', 205, 95, { t0: t }) // b, then a, backwards
  assert.deepEqual(race.targets('p').next.map((g) => g.id), ['end'])
  assert.equal(race.targets('p').finishNext, true)
  drive(race, 'p', 380, 420, { t0: t + 5000 })
  assert.deepEqual(log.filter(([k]) => k === 'checkpoint').map(([, e]) => e.gate.id), ['c', 'b', 'a', 'end'])
  assert.equal(race.phase, 'finished')
})

await test('the launch window: down 200 ms before GO is perfect, 50 ms after perfect, 250 ms after good, 500 ms after nothing, held from the 2 is early', () => {
  const cases = [['before', -200, 'perfect', 1], ['after', 50, 'perfect', 1], ['late', 250, 'good', 0.5], ['slow', 500, 'none', 0], ['held', -1500, 'early', 0], ['never', null, 'none', 0]]
  const race = createRace(line('sprint'), { racers: cases.map(([id]) => ({ id })), storage: null })
  const launches = []
  race.on('launch', (e) => launches.push(e))
  race.start(); race.step(0)
  for (const t of [...new Set(cases.map((c) => c[1]).filter((v) => v !== null))].sort((a, b) => a - b)) {
    race.step(COUNTDOWN_MS + t)
    for (const [id, at] of cases) if (at === t) race.throttle(id, true)
  }
  race.step(COUNTDOWN_MS + LAUNCH.goodLateMs + 600)
  for (const [id, , grade, boost] of cases) {
    const l = race.launchOf(id)
    assert.ok(l, `${id} has a launch`)
    assert.deepEqual([l.grade, l.boost], [grade, boost], id)
    assert.equal(l.boostMs, boost ? LAUNCH.boostMs : 0)
  }
  assert.equal(launches.length, cases.length, 'one launch event each')
  assert.equal(race.launchOf('before').offsetMs, -200)
})

await test('a throttle let go before GO and pressed again after is judged on the second press', () => {
  const race = createRace(line('sprint'), { racers: [{ id: 'p' }], storage: null })
  race.start(); race.step(0)
  race.throttle('p', true); race.step(2000); race.throttle('p', false)
  race.step(3080); race.throttle('p', true)
  assert.equal(race.launchOf('p').grade, 'perfect')
})

await test('standings: finished racers first by time, then by gates taken, then by distance to the next gate', () => {
  const race = createRace(line('sprint'), { racers: [{ id: 'slow' }, { id: 'p', player: true }, { id: 'near' }, { id: 'far' }, { id: 'quick' }], storage: null })
  go(race)
  drive(race, 'quick', 0, 420, { t0: 3000, stepM: 20 })
  drive(race, 'p', 0, 420, { t0: 3000, stepM: 10 })
  drive(race, 'near', 0, 180, { t0: 3000 })
  drive(race, 'far', 0, 130, { t0: 3000 })
  drive(race, 'slow', 0, 50, { t0: 3000 })
  const s = race.standings()
  assert.deepEqual(s.map((r) => r.racerId), ['quick', 'p', 'near', 'far', 'slow'])
  assert.deepEqual(s.map((r) => r.place), [1, 2, 3, 4, 5])
  assert.ok(s[0].finished && s[1].finished && s[0].finishMs < s[1].finishMs)
  assert.equal(s[2].taken, 1)
  assert.ok(Math.abs(s[2].distanceM - 20) < 1e-6 && Math.abs(s[3].distanceM - 70) < 1e-6)
  assert.equal(s[4].taken, 0)
  assert.equal(race.phase, 'finished', 'the player finished; the others may still')
})

await test('best times: the first run sets them; a slower run gets splits and deltas against them and keeps the record; storage survives a new race', () => {
  const storage = memory()
  const course = line('sprint')
  const run = (msPerStep) => {
    const race = createRace(course, { racers: [{ id: 'p', player: true }, { id: 'ai' }], storage })
    const log = record(race)
    go(race)
    drive(race, 'ai', 0, 420, { t0: 3000, msPerStep: msPerStep / 2 })
    drive(race, 'p', 0, 420, { t0: 3000, msPerStep })
    return { race, log }
  }
  const first = run(100)
  const f1 = first.log.find(([k, e]) => k === 'finish' && e.racerId === 'p')[1]
  assert.deepEqual([f1.newBest, f1.saved, f1.previousBestMs, f1.place], [true, true, null, 2])
  assert.ok(first.log.filter(([k, e]) => k === 'checkpoint' && e.racerId === 'p').every(([, e]) => e.deltaMs === null))
  assert.ok(first.log.filter(([k, e]) => k === 'checkpoint' && e.racerId === 'ai').every(([, e]) => e.deltaMs === null), 'rivals get no deltas')
  const stored = readBest(storage, course)
  assert.equal(stored.totalMs, f1.totalMs)
  assert.equal(stored.splits.length, 4)
  assert.deepEqual([...storage.m.keys()], [bestKey(course)])
  const second = run(120)
  const cps = second.log.filter(([k, e]) => k === 'checkpoint' && e.racerId === 'p').map(([, e]) => e)
  assert.ok(cps.every((e, i) => e.bestSplitMs === stored.splits[i] && e.deltaMs === e.splitMs - e.bestSplitMs && e.deltaMs > 0))
  assert.ok(cps.every((e, i) => e.sectorMs === e.splitMs - (i ? cps[i - 1].splitMs : 0)))
  const f2 = second.log.find(([k, e]) => k === 'finish' && e.racerId === 'p')[1]
  assert.deepEqual([f2.newBest, f2.saved, f2.previousBestMs], [false, false, f1.totalMs])
  assert.equal(readBest(storage, course).totalMs, f1.totalMs)
  assert.equal(readBest(storage, { ...course, rev: 2 }), null, 'a moved course starts a new record')
})

await test('a corrupt record is ignored, and storage that refuses a write still lets the race finish (saved: false)', () => {
  const course = line('sprint')
  const broken = memory()
  broken.setItem(bestKey(course), '{"totalMs": "fast", "splits": 3}')
  assert.equal(readBest(broken, course), null)
  broken.setItem(bestKey(course), 'not json')
  assert.equal(readBest(broken, course), null)
  const full = { getItem: () => null, setItem: () => { throw new Error('QuotaExceededError') } }
  const race = createRace(course, { racers: [{ id: 'p', player: true }], storage: full })
  const log = record(race)
  go(race)
  drive(race, 'p', 0, 420, { t0: 3000 })
  const fin = log.find(([k]) => k === 'finish')[1]
  assert.deepEqual([fin.newBest, fin.saved], [true, false])
  assert.equal(race.phase, 'finished')
  const throwing = { getItem: () => { throw new Error('SecurityError') }, setItem: () => {} }
  assert.equal(readBest(throwing, course), null)
})

await test('restart is instant and clean: progress, launch and gates cleared, the next report after it is a grid jump, not a drive', () => {
  const race = createRace(line('sprint'), { racers: [{ id: 'p', player: true }], storage: null })
  const log = record(race)
  go(race)
  drive(race, 'p', 0, 250, { t0: 3000 })
  assert.equal(race.standings()[0].taken, 2)
  assert.equal(race.restart(), true)
  race.step(9000)
  assert.equal(race.phase, 'countdown')
  assert.equal(race.standings()[0].taken, 0)
  assert.equal(race.launchOf('p'), null)
  race.step(12000)
  assert.equal(race.phase, 'racing')
  race.report('p', 50000, 66000) // back on the grid
  race.step(12100); race.report('p', 50060, 66000)
  assert.equal(race.targets('p').next[0].id, 'a')
  assert.deepEqual(log.filter(([k]) => k === 'countdown').map(([, e]) => e.count), [3, 2, 1, 0, 3, 2, 1, 0])
})

await test('R restarts a race under way, but not a held key repeating, not a key typed into a field, and not when idle', () => {
  const race = createRace(line('sprint'), { racers: [{ id: 'p', player: true }], storage: null })
  const onKey = restartKey(race)
  assert.equal(onKey({ code: 'KeyR' }), false, 'idle: nothing to restart')
  go(race)
  assert.equal(onKey({ code: 'KeyT' }), false)
  assert.equal(onKey({ code: 'KeyR', repeat: true }), false)
  assert.equal(onKey({ code: 'KeyR', target: { tagName: 'INPUT' } }), false)
  assert.equal(onKey({ code: 'KeyR', target: { tagName: 'DIV', isContentEditable: true } }), false)
  assert.equal(race.phase, 'racing')
  assert.equal(onKey({ code: 'KeyR', target: { tagName: 'CANVAS' } }), true)
  assert.equal(race.phase, 'countdown')
})

await test('listeners: the option names (onCountdown, onCheckpoint, ...) and on() both hear; a throwing one does not stop the rest; on() unsubscribes', () => {
  const heard = []
  const quiet = console.error
  console.error = () => {}
  try {
    const race = createRace(line('sprint'), {
      racers: [{ id: 'p', player: true }], storage: null,
      listeners: { onCountdown: (e) => heard.push(`count ${e.count}`), onCheckpoint: () => { throw new Error('hud broke') }, onFinish: (e) => heard.push(`finish ${e.place}`) },
    })
    let taken = 0
    const off = race.on('checkpoint', () => taken++)
    go(race)
    drive(race, 'p', 0, 150, { t0: 3000 })
    off()
    drive(race, 'p', 150, 420, { t0: 6000 })
    assert.equal(taken, 1)
    assert.deepEqual(heard, ['count 3', 'count 2', 'count 1', 'count 0', 'finish 1'])
  } finally { console.error = quiet }
})

await test('createRace refuses no racers, a racer listed twice, two players and an unknown racer', () => {
  assert.throws(() => createRace(line('sprint'), { racers: [], storage: null }), /at least one racer/)
  assert.throws(() => createRace(line('sprint'), { racers: [{ id: 'a' }, { id: 'a' }], storage: null }), /listed twice/)
  assert.throws(() => createRace(line('sprint'), { racers: [{ id: 'a', player: true }, { id: 'b', player: true }], storage: null }), /at most one player/)
  const race = createRace(line('sprint'), { racers: [{ id: 'a' }], storage: null })
  assert.throws(() => race.report('ghost', 0, 0), /no racer ghost/)
})

await test('the grid lines cars up behind the start, along its heading, in two columns', () => {
  const course = line('sprint') // heading 90: east, +x
  const slots = gridSlots(course, 4)
  assert.ok(slots.every(([x]) => x <= 50000 + 1e-9), 'behind (west of) the start')
  assert.ok(Math.abs(slots[0][1] - slots[1][1]) === 7, 'side by side, 7 m apart')
  assert.ok(slots[2][0] < slots[0][0], 'the second row further back')
})

await test('each real course can be driven start to finish on straight lines between its gates, the open one in its own order', () => {
  for (const c of doc.courses) {
    const race = createRace(c, { racers: [{ id: 'p', player: true }], storage: null })
    let finished = null
    race.on('finish', (e) => { finished = e })
    race.start(); race.step(0)
    const start = c.start.at
    race.report('p', start[0], start[1], 20)
    race.step(COUNTDOWN_MS)
    const route = []
    for (let lap = 0; lap < c.laps; lap++) route.push(...(c.mode === 'open' ? [...c.checkpoints].reverse().concat(c.finish) : lapGates(c)))
    let at = start, t = COUNTDOWN_MS
    for (const g of route) {
      const n = Math.ceil(Math.hypot(g.at[0] - at[0], g.at[1] - at[1]) / 4)
      for (let i = 1; i <= n; i++) {
        t += 100
        race.step(t)
        // Straight lines run over hills and under them: the height given is the bore's for a gate with a floor.
        race.report('p', at[0] + ((g.at[0] - at[0]) * i) / n, at[1] + ((g.at[1] - at[1]) * i) / n, g.floorM ?? 20)
      }
      at = g.at
    }
    assert.ok(finished, `${c.id} finished`)
    assert.equal(race.standings()[0].taken, c.mode === 'open' ? c.checkpoints.length + 1 : (c.checkpoints.length + 1) * c.laps)
    assert.ok(courseLengthM(c) > 2000)
  }
})

// ── Beacons ──

const sprint = courseById(doc, 'bay-to-broadway')
const flat = () => 10 // metres

await test('beacons: the next gate cyan and full, the one after faint, a chevron from the next gate pointing at the one after; the finish amber', () => {
  const race = createRace(sprint, { racers: [{ id: 'p', player: true }], storage: null })
  const looks = beaconLooks(race.targets('p'), sprint.finish)
  assert.deepEqual(looks.map((l) => [l.gate.id, l.role, l.strength]), [['embarcadero-broadway', 'next', 1], ['tunnel-east-portal', 'after', BEACON.afterStrength]])
  assert.deepEqual(looks[0].colour, BEACON_CYAN)
  const [a, b] = [sprint.checkpoints[0].at, sprint.checkpoints[1].at]
  const want = [b[0] - a[0], b[1] - a[1]].map((v) => v / Math.hypot(b[0] - a[0], b[1] - a[1]))
  assert.ok(Math.abs(looks[0].chevron[0] - want[0]) < 1e-9 && Math.abs(looks[0].chevron[1] - want[1]) < 1e-9)
  assert.ok(looks[0].heightM >= 40 && looks[0].heightM <= 60, 'the column rises 40 to 60 m')
  const last = beaconLooks({ next: [sprint.finish], after: null, finishNext: true }, sprint.finish)
  assert.deepEqual(last.map((l) => [l.role, l.colour]), [['next', BEACON_AMBER]])
  assert.equal(last[0].chevron, null)
  const bore = beaconLooks({ next: [sprint.checkpoints[2]], after: sprint.checkpoints[3], finishNext: false }, sprint.finish)
  assert.ok(bore[0].heightM < 6, 'a gate in the tunnel gets a short beacon, not a column through Russian Hill')
})

await test('beacons in an open race: every gate left glows, the nearest brightest, with no chevron until one is left', () => {
  const open = courseById(doc, 'hillcrest-free-for-all')
  const race = createRace(open, { racers: [{ id: 'p', player: true }], storage: null })
  const looks = beaconLooks(race.targets('p'), open.finish, open.start.at)
  assert.equal(looks.length, open.checkpoints.length)
  const full = looks.filter((l) => l.strength === 1)
  assert.equal(full.length, 1)
  assert.equal(full[0].gate.id, 'lombard-crest', 'nearest to the start at Van Ness')
  assert.ok(looks.every((l) => l.chevron === null))
  const one = beaconLooks({ next: [open.checkpoints[0]], after: open.finish, finishNext: false }, open.finish)
  assert.deepEqual(one.map((l) => [l.role, l.colour === BEACON_AMBER]), [['next', false], ['after', true]])
  assert.ok(one[0].chevron)
})

/** The vertices of `kind` from a mesh, as { x, y, z, u, v } in cells from the eye. */
const verts = (out, n, kind) => {
  const vs = []
  for (let i = 0; i < n; i++) { const o = i * VERTEX_FLOATS; if (out[o + 9] === kind) vs.push({ x: out[o], y: out[o + 1], z: out[o + 2], u: out[o + 3], v: out[o + 4], a: out[o + 8] }) }
  return vs
}

await test('the column stands on the street and rises heightM above it, in cells from the eye; the tunnel beacon stands on the bore floor; unknown ground draws nothing', () => {
  const out = new Float32Array(MAX_QUADS * 6 * VERTEX_FLOATS)
  const g = sprint.checkpoints[0]
  const eye = [(g.at[0] - 600) * 10, 30 * 10, g.at[1] * 10] // 600 m west, 30 m up
  const view = { eye, pixelAngle: 0.001 }
  const looks = beaconLooks({ next: [g], after: null, finishNext: false }, sprint.finish)
  const n = buildBeaconMesh(out, looks, [], view, flat)
  assert.equal(n % 6, 0)
  const col = verts(out, n, KIND_COLUMN)
  const ys = col.map((v) => v.y)
  assert.equal(Math.min(...ys), 10 * 10 - eye[1])
  assert.ok(Math.abs(Math.max(...ys) - ((10 + BEACON.heightM) * 10 - eye[1])) < 1e-3)
  assert.ok(col.every((v) => Math.abs(v.x + eye[0] - g.at[0] * 10) < BEACON.glowWidthM * 10), 'centred on the gate')
  // Facing the eye: the column's width runs across the line of sight (here along z).
  assert.ok(Math.max(...col.map((v) => v.z)) - Math.min(...col.map((v) => v.z)) > 80)
  const bore = sprint.checkpoints[2]
  const nb = buildBeaconMesh(out, beaconLooks({ next: [bore], after: null, finishNext: false }, sprint.finish), [], { eye: [bore.at[0] * 10 + 300, bore.floorM * 10 + 15, bore.at[1] * 10], pixelAngle: 0.001 }, () => 85)
  const bys = verts(out, nb, KIND_COLUMN).map((v) => v.y + bore.floorM * 10 + 15)
  assert.ok(Math.abs(Math.min(...bys) - bore.floorM * 10) < 1e-3 && Math.max(...bys) - Math.min(...bys) < 60, 'on the floor of the bore, not the hill over it')
  assert.equal(buildBeaconMesh(out, looks, [], view, () => null), 0)
})

await test('far away the column widens so its core keeps its pixels; close up it fades so a car does not drive into a wall of light', () => {
  const out = new Float32Array(MAX_QUADS * 6 * VERTEX_FLOATS)
  const g = sprint.checkpoints[0]
  const looks = beaconLooks({ next: [g], after: null, finishNext: false }, sprint.finish)
  const widthAt = (m) => {
    const n = buildBeaconMesh(out, looks, [], { eye: [(g.at[0] - m) * 10, 120, g.at[1] * 10], pixelAngle: 0.001 }, flat)
    const zs = verts(out, n, KIND_COLUMN).map((v) => v.z)
    return (Math.max(...zs) - Math.min(...zs)) / 10
  }
  assert.equal(widthAt(200), BEACON.glowWidthM)
  const far = widthAt(4000)
  assert.ok(Math.abs(far - 4000 * 0.001 * BEACON.minCorePixels * 7) < 0.01, `at 4 km it is ${far} m wide`)
  const n = buildBeaconMesh(out, looks, [], { eye: [g.at[0] * 10 + 20, 120, g.at[1] * 10], pixelAngle: 0.001 }, flat)
  assert.equal(verts(out, n, KIND_COLUMN).length, 0, 'at 2 m the light is faded out')
})

await test('the chevron points along its arrow: its v axis runs from the next gate toward the one after', () => {
  const out = new Float32Array(MAX_QUADS * 6 * VERTEX_FLOATS)
  const [a, b] = sprint.checkpoints
  const looks = beaconLooks({ next: [a], after: b, finishNext: false }, sprint.finish)
  const n = buildBeaconMesh(out, looks.slice(0, 1), [], { eye: [(a.at[0] + 150) * 10, 200, (a.at[1] + 150) * 10], pixelAngle: 0.001 }, flat)
  const ch = verts(out, n, KIND_CHEVRON)
  assert.equal(ch.length, 6)
  const lo = ch.find((v) => v.u === -1 && v.v === -1), hi = ch.find((v) => v.u === -1 && v.v === 1)
  const dx = hi.x - lo.x, dz = hi.z - lo.z, len = Math.hypot(dx, dz)
  assert.ok(Math.abs(dx / len - looks[0].chevron[0]) < 1e-3 && Math.abs(dz / len - looks[0].chevron[1]) < 1e-3)
  assert.ok(Math.abs(hi.y - lo.y) < 1e-3, 'level: it lies along the street')
})

await test('a taken gate bursts and is gone after burstMs; at most a few at once; the mesh never passes its budget', () => {
  const flares = createFlares(3)
  const gs = lapGates(courseById(doc, 'neon-alley-circuit'))
  flares.burst(gs[0], 1000)
  assert.equal(flares.active(1000)[0].t, 0)
  assert.equal(flares.active(1000 + BEACON.burstMs / 2)[0].t, 0.5)
  assert.equal(flares.active(1000 + BEACON.burstMs).length, 0)
  for (let i = 0; i < 5; i++) flares.burst(gs[i], 2000 + i)
  assert.deepEqual(flares.active(2010).map((f) => f.gate.id), gs.slice(2, 5).map((g) => g.id))
  const out = new Float32Array(MAX_QUADS * 6 * VERTEX_FLOATS)
  const looks = gs.map((g, i) => ({ gate: g, role: 'next', colour: BEACON_CYAN, strength: 1, heightM: 52, chevron: i % 2 ? [1, 0] : null }))
  const many = createFlares(6)
  for (let i = 0; i < 6; i++) many.burst(gs[i], 0)
  const n = buildBeaconMesh(out, [...looks, ...looks.slice(0, 1)], many.active(10), { eye: [520000, 300, 668000], pixelAngle: 0.001 }, flat)
  assert.ok(n > 0 && n <= MAX_QUADS * 6)
})

const smoothstepTest = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t) }

await test('a taken gate bursts without blowing the picture out: the racer inside it sees a ring on the road, no wall of light (#704)', () => {
  // At the Broadway Tunnel's east portal by night the burst column (added light at 2, no fade near the eye) and its
  // ring (1.5) filled the screen white through the bloom. The racer who takes a gate is within its radius.
  const out = new Float32Array(MAX_QUADS * 6 * VERTEX_FLOATS)
  const g = sprint.checkpoints[0]
  const flares = createFlares()
  flares.burst(g, 0)
  for (const [back, ms] of [[0, 0], [6, 0], [12, 50], [g.radiusM, 100], [30, 0]]) {
    const eye = [(g.at[0] - back) * 10, (10 + 2) * 10, g.at[1] * 10]
    const n = buildBeaconMesh(out, [], flares.active(ms), { eye, pixelAngle: 0.001 }, flat)
    const ring = verts(out, n, KIND_BURST), col = verts(out, n, KIND_COLUMN)
    assert.ok(ring.length > 0, 'the ring is there to see')
    assert.ok(ring.every((v) => v.a <= 0.5), `the ring stays well under the bloom's threshold, a racer inside it still reading the road, ${back} m off: ${Math.max(...ring.map((v) => v.a))}`)
    const fade = smoothstepTest(BEACON.fadeNearM[0], BEACON.fadeNearM[1], Math.hypot(back, 2))
    assert.ok(col.every((v) => v.a <= fade + 1e-6), `the column fades near the eye ${back} m off: ${Math.max(0, ...col.map((v) => v.a))} against ${fade}`)
  }
  const n = buildBeaconMesh(out, [], flares.active(600), { eye: [(g.at[0] - 6) * 10, 120, g.at[1] * 10], pixelAngle: 0.001 }, flat)
  assert.ok(verts(out, n, KIND_BURST).every((v) => v.a < 0.02), 'and it is all but gone within 0.6 s')
})

await test("the player's taken gates burst on the page's clock (the finish amber), a rival's do not, and a restart puts them out", () => {
  const race = createRace(line('sprint'), { racers: [{ id: 'p', player: true }, { id: 'ai' }], storage: null })
  const flares = createFlares()
  let pageMs = 0
  const off = bindFlares(race, flares, 'p', () => pageMs)
  go(race)
  pageMs = 100_000
  drive(race, 'ai', 0, 150, { t0: 3000 })
  assert.equal(flares.active(pageMs).length, 0)
  drive(race, 'p', 0, 150, { t0: 3000 })
  assert.deepEqual(flares.active(pageMs).map((f) => f.gate.id), ['a'])
  drive(race, 'p', 150, 420, { t0: 5000 })
  const fin = flares.active(pageMs).find((f) => f.gate.id === 'end')
  assert.deepEqual(fin.colour, BEACON_AMBER)
  assert.equal(flares.active(pageMs + BEACON.burstMs).length, 0, 'the finish burst fades though the race clock has stopped')
  drive(race, 'p', 0, 150, { t0: 9000 }) // nothing: finished
  race.restart(); race.step(20_000); race.step(23_000)
  drive(race, 'p', 0, 150, { t0: 23_000 })
  assert.equal(flares.active(pageMs).length, 1)
  race.restart()
  assert.equal(flares.active(pageMs).length, 0)
  off()
})

await test('distanceToSegmentM measures to the segment, not the line through it', () => {
  assert.equal(distanceToSegmentM([5, 3], [0, 0], [10, 0]), 3)
  assert.equal(distanceToSegmentM([13, 4], [0, 0], [10, 0]), 5)
  assert.equal(distanceToSegmentM([2, 2], [1, 1], [1, 1]), Math.SQRT2)
})

// ── The frame-pace probe's mark (page/pace-probe.ts) ──
await test('the player taking a gate raises CHECKPOINT_BURST in the frame it is taken; a rival taking one does not', async () => {
  const { paceProbe, paceDump, CHECKPOINT_BURST } = await import('../page/pace-probe.ts')
  paceProbe.start({ on: true })
  const frame = (t, fn) => { paceProbe.frameStart(t); fn(); paceProbe.frameEnd({}, { steps: 1, eye: [0, 0, 0] }); return paceDump(1).events[0] }
  const race = createRace(line('sprint'), { racers: [{ id: 'p', player: true }, { id: 'r' }], storage: null })
  const log = record(race)
  go(race)
  let t = COUNTDOWN_MS
  assert.equal(frame(1, () => { t = drive(race, 'r', 0, 420, { t0: t }) }), 0, 'a rival\'s gates raise nothing')
  assert.ok(log.some(([k, e]) => k === 'checkpoint' && e.racerId === 'r'), 'the rival took its gates')
  assert.equal(frame(2, () => { t = drive(race, 'p', 0, 140, { t0: t }) }) & CHECKPOINT_BURST, CHECKPOINT_BURST)
  assert.equal(frame(3, () => {}), 0, 'the next frame starts with no events')
})

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length) process.exit(1)
