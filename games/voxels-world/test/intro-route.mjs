// The intro chase's road as data (#712), and the detectors that judge it (test/sf-intro-route.mjs). No GPU, no browser.
//
//   1. page/intro/chase-route.ts holds together: it runs from the Bay Bridge to the county line the way it is driven,
//      its spans and marks are in order, and every exit leaves the line where it says and reaches a street or says not.
//   2. Where the pinned release is staged here, the file is what sf/intro/route.ts gives from it (`--check`).
//   3. Every detector fires on a planted defect and stays quiet on a clean control: a detector that reports nothing
//      looks the same as one that is broken.
//   4. The decks the road rides (the core's own `bay_bridge_y` over sf/bridges.ts's bytes and the hero bridge) have no
//      lip along or across the lanes, and 101 South reaches its bridge over Paul Avenue on a deck.
//
//   node test/intro-route.mjs
//   INTRO_ROUTE_CORE=<core.wasm> INTRO_ROUTE_BRIDGES=<bridges.bin> node test/intro-route.mjs   # part 4 on another build
//
// (Part 4 fails on the core and bridges before #712: lips of 0.4 to 0.8 m at 3,914, 4,957 and 5,262 to 5,321 m, the
// lower roadway's height given for the upper one at 2,856 m, and no deck for a street car before Paul Avenue.)
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { CHASE_ROUTE } from '../places/sf/intro/chase-route.ts'
import { ACROSS_CELLS, AIR_M, BARRIER_CELLS, FELL_M, HALF_SPAN_M, HUMP_GRADE, IMPACT_DROP, KINK_GRADE, KINK_M, OFF_LINE_M, SAMPLE_M, STEP_CELLS, along, deckHumps, deckSteps, driveFaults, openSteps, routeOf, stretches, surveyFaults } from './sf-intro-route.mjs'
import { AGAINST_TRAFFIC, bridgesSurvey, fairedSpans, joinedSpans, shutSpans } from '../../../engine/sf/bridges.ts'
import { STYLE, ceilingOf, coreDecks, marksIn, underDecks } from '../../../engine/sf/marks.ts'

const here = new URL('../../../engine/', import.meta.url).pathname
const failures = []
let passed = 0
const test = (what, fn) => {
  try { fn(); passed++; console.log(`  ok  ${what}`) } catch (err) {
    failures.push(what)
    console.log(`  FAIL ${what}\n       ${(err instanceof Error ? err.message : String(err)).split('\n').join('\n       ')}`)
  }
}
const kinds = (flags) => [...new Set(flags.map((f) => f.kind))].sort()

// ── The route ──

const route = routeOf()
test('the route runs from the Bay Bridge westward and south to the county line, without a jump', () => {
  assert.equal(CHASE_ROUTE.points.length % 2, 0)
  assert.ok(Math.abs(route.metres - CHASE_ROUTE.metres) < 1, `the file says ${CHASE_ROUTE.metres} m, its points are ${route.metres.toFixed(1)} m`)
  assert.ok(route.metres > 12_000 && route.metres < 15_000, `${route.metres} m`)
  assert.ok(route.x[0] > route.x.at(-1) + 2000 && route.z.at(-1) > route.z[0] + 10_000, 'it starts east over the bay and ends far south')
  // (The bridge's suspension spans are one straight way of 3.1 km; nothing else is drawn that long.)
  const long = route.at.map((m, i) => (i ? m - route.at[i - 1] : 0)).filter((m) => m > 420)
  assert.ok(long.length <= 1 && long.every((m) => m < 3300), `segments of ${long.map((m) => m.toFixed(0)).join(', ')} m`)
})
test('the bridge is the upper deck (layer 2) and five lanes, and every span starts on the line in order', () => {
  assert.deepEqual([route.spans[0].lanes, route.spans[0].layer], [5, 2])
  for (let i = 1; i < route.spans.length; i++) assert.ok(route.spans[i].from > route.spans[i - 1].from)
  assert.ok(route.spans.every((s) => s.lanes >= 3 && s.lanes <= 5), 'three to five lanes all the way')
})
test('the marks are in drive order: the anchorage, the ramp to 101, 101 South', () => {
  const { anchorage, interchange, lick } = CHASE_ROUTE.marks
  assert.ok(0 < anchorage && anchorage < interchange && interchange < lick && lick < route.metres)
  assert.equal(along(route, anchorage + 1).layer, 2)
})
test('every exit leaves 101 South where it says, and all but the county line\'s reach a city street', () => {
  assert.ok(CHASE_ROUTE.exits.length >= 4)
  let last = CHASE_ROUTE.marks.lick
  for (const e of CHASE_ROUTE.exits) {
    assert.ok(e.at >= last, `${e.name} at ${e.at} m is out of order`)
    last = e.at
    const on = along(route, e.at), dx = e.points[0] / 10 - on.x, dz = e.points[1] / 10 - on.z
    assert.ok(Math.hypot(dx, dz) < 3, `${e.name} starts ${Math.hypot(dx, dz).toFixed(1)} m off the line`)
  }
  const dead = CHASE_ROUTE.exits.filter((e) => e.street === null)
  assert.ok(dead.length <= 1 && (!dead.length || dead[0] === CHASE_ROUTE.exits.at(-1)), 'only the last exit may end with the graph')
})
const release = join(homedir(), '.village', 'engine', 'bay', '450-city-paint', 'sf', 'releases', CHASE_ROUTE.release)
if (existsSync(join(release, 'graph'))) test('the file is what sf/intro/route.ts gives from the pinned release', () => {
  const pin = JSON.parse(readFileSync(join(here, 'sf', 'pilot', 'current.json'), 'utf8')).release
  assert.equal(CHASE_ROUTE.release, pin, 'the route was written from another release: run node sf/intro/route.ts')
  const ran = spawnSync(process.execPath, [join(here, 'sf', 'intro', 'route.ts'), '--check'], { encoding: 'utf8' })
  assert.equal(ran.status, 0, ran.stdout + ran.stderr)
})
else console.log(`  skip the file against the release: ${CHASE_ROUTE.release.slice(0, 12)} is not staged here`)

// ── The survey's detectors, each on one planted defect ──

const NONE = -99999, W = HALF_SPAN_M * 2 + 1, MID = HALF_SPAN_M
/** A clean raised deck: four lanes level at 500, a barrier 8 cells tall each side at 9 m, nothing beyond. */
const section = (s, change = () => {}) => {
  const surf = Array.from({ length: W }, (_, k) => (Math.abs(k - MID) <= 8 ? 500 : Math.abs(k - MID) === 9 ? 508 : NONE)), obst = new Array(W).fill(0)
  const c = { s, lanes: 4, layer: 1, surf, obst, rail: [8, 8] }
  change(c)
  return c
}
const road = (change) => Array.from({ length: 20 }, (_, i) => section(i * SAMPLE_M, (c) => change?.(c, i)))
test('a clean road has no faults', () => assert.deepEqual(surveyFaults(road()), []))
test('HOLE: a lane with nothing under it', () => {
  const flags = surveyFaults(road((c, i) => { if (i === 7) c.surf[MID + 3] = NONE }))
  assert.deepEqual(kinds(flags), ['HOLE', 'NARROW'])
  assert.deepEqual(flags.filter((f) => f.kind === 'HOLE').map((f) => [f.s, f.lat]), [[14, 3]])
})
test('HOLE: nothing under the line itself', () => assert.deepEqual(surveyFaults(road((c, i) => { if (i === 7) c.surf.fill(NONE) })).map((f) => [f.kind, f.s]), [['HOLE', 14]]))
test('STEP: a lip across the road, and a grade under it is not one', () => {
  const lip = surveyFaults(road((c, i) => { if (i >= 10) for (let k = 0; k < W; k++) if (c.surf[k] !== NONE) c.surf[k] += STEP_CELLS }))
  assert.deepEqual(kinds(lip), ['STEP'])
  assert.ok(lip.every((f) => f.s === 20 && f.value === STEP_CELLS / 10))
  assert.deepEqual(surveyFaults(road((c, i) => { for (let k = 0; k < W; k++) if (c.surf[k] !== NONE) c.surf[k] += i * (STEP_CELLS - 1) })), [], 'a steady climb is a hill')
})
test('OBSTRUCTION: something standing in a lane', () => {
  const flags = surveyFaults(road((c, i) => { if (i === 5) c.obst[MID - 2] = 6 }))
  assert.deepEqual(flags.filter((f) => f.kind === 'OBSTRUCTION').map((f) => [f.s, f.lat, f.value]), [[10, -2, 0.6]])
})
test('NARROW: less road than its lanes, and a road with a crossfall is not narrow', () => {
  const flags = surveyFaults(road((c, i) => { if (i === 5) for (const k of [MID - 4, MID + 4]) c.surf[k] = 500 + BARRIER_CELLS + 3 }))
  assert.ok(flags.some((f) => f.kind === 'NARROW' && f.s === 10 && f.value === 7), JSON.stringify(flags))
  // 101 on the ground banks 5 to 10% across: 1 cell a metre, 8 cells from the line to the edge.
  assert.deepEqual(surveyFaults(road((c) => { for (let k = 0; k < W; k++) if (c.surf[k] !== NONE) c.surf[k] += (k - MID) * (ACROSS_CELLS - 1) })), [])
})
test('NO_BARRIER: a raised deck with a low side, and the same side on the ground is not one', () => {
  const open = (c, i) => { if (i === 5) c.rail = [8, BARRIER_CELLS - 1] }
  assert.deepEqual(surveyFaults(road(open)).map((f) => [f.kind, f.s, f.value]), [['NO_BARRIER', 10, (BARRIER_CELLS - 1) / 10]])
  assert.deepEqual(surveyFaults(road((c, i) => { c.layer = 0; open(c, i) })), [])
  assert.deepEqual(surveyFaults(road((c) => { delete c.rail })), [], 'a section that did not read its sides says nothing of them')
})

// ── The decks under the road, from the core itself ──

test('deckSteps: a lip along, a lip across, a bare raised road, and a graded deck is none of them', () => {
  const flat = { x: [0, 0], z: [0, 400], at: [0, 400], spans: [{ from: 0, lanes: 4, layer: 1 }], metres: 400 }
  const graded = (x, z) => 500 + Math.round(z / 10 * 0.8 + x / 10 * 0.5)
  assert.deepEqual(deckSteps(flat, graded), { lips: [], bare: [] }, 'an 8% grade with a 5% crossfall')
  const along = deckSteps(flat, (x, z) => graded(x, z) + (z >= 2000 ? STEP_CELLS + 1 : 0))
  assert.ok(along.lips.length > 0 && along.lips.every((f) => f.s === 200 && !f.across), JSON.stringify(along.lips.slice(0, 3)))
  // (A ramp's deck laid over the lanes on one side of the line, half a metre up, from 100 m to 120 m.)
  const across = deckSteps(flat, (x, z) => graded(x, z) + (z >= 1000 && z < 1200 && x >= 20 ? 5 : 0))
  assert.ok(across.lips.some((f) => f.across && f.s === 110 && Math.abs(f.value) >= 0.5) && across.lips.some((f) => !f.across && f.s === 100), JSON.stringify(across.lips.slice(0, 4)))
  assert.deepEqual(deckSteps(flat, (x, z) => (z >= 3000 && z < 3050 ? null : 500)).bare, [300, 301, 302, 303, 304])
})
test('deckHumps: a dip and a hump no step shows, and a grade or a gentle crest is neither', () => {
  const flat = { x: [0, 0], z: [0, 600], at: [0, 600], spans: [{ from: 0, lanes: 4, layer: 1 }], metres: 600 }
  assert.deepEqual(deckHumps(flat, (x, z) => 800 - Math.round(z / 10 * 0.6)), [], 'a 6% grade')
  // (A crest that turns from level to 6% down over 120 m: 0.05% a metre.)
  assert.deepEqual(deckHumps(flat, (x, z) => 800 - Math.round(Math.max(0, Math.min(120, z / 10 - 200)) ** 2 * 0.0025 + Math.max(0, z / 10 - 320) * 0.6)), [], 'a vertical curve')
  // (The upper deck's approach as it was surveyed: down 3%, then up 1.4 m in 20 m and on down from there.)
  const waved = (x, z) => { const m = z / 10; return 800 - Math.round(m * 0.3) + Math.round(m < 300 ? 0 : m < 320 ? (m - 300) * 0.7 : m < 350 ? 14 - (m - 320) * 0.4 : 2) }
  assert.deepEqual(deckSteps(flat, waved).lips, [], 'no step in it')
  const runs = stretches(deckHumps(flat, waved).map((f) => ({ kind: f.value < 0 ? 'CREST' : 'DIP', ...f })))
  assert.deepEqual(runs.map((f) => f.kind), ['DIP', 'CREST'], JSON.stringify(runs))
  assert.ok(runs[0].from >= 290 && runs[0].to <= 312 && runs[1].from >= 308 && runs[1].to <= 335 && Math.abs(runs[1].value) >= HUMP_GRADE, JSON.stringify(runs))
})
test('underDecks: a mark under a deck carries its height, cut where the deck begins and ends on whole dashes', () => {
  // (A dashed line 100 m along x, a deck at 40 m over it from 40 to 61 m; a crossing under its west end; one in the open.)
  const deckTop = (x, z) => (x >= 400 && x <= 610 && Math.abs(z) <= 100 ? 400 : null)
  const { segs } = underDecks({ covers: [], segs: [[0, 0, 1000, 0, STYLE.whiteDash], [380, -60, 380, 60, STYLE.crossBars], [800, -60, 800, 60, STYLE.crossBars]] }, deckTop)
  const said = segs.map((s) => `${s[4] & 15} ${s[0]}-${s[2]} ${ceilingOf(s[4])}`)
  assert.deepEqual(said, ['2 0-360 null', '2 360-630 400', '2 630-1000 null', '4 380-380 null', '4 800-800 null'])
  assert.equal(ceilingOf(STYLE.whiteDash | (1 << 4)), null, 'a colour is not a ceiling')
})
test('deckHumps over KINK_M: two grades meeting at a joint, which the 16 m reading passes', () => {
  const flat = { x: [0, 0], z: [0, 600], at: [0, 600], spans: [{ from: 0, lanes: 4, layer: 1 }], metres: 600 }
  // (Level to 300 m, then down 4%: the Bay Bridge's west span met its tower so.)
  const joint = (x, z) => 800 - Math.round(Math.max(0, z / 10 - 300) * 0.4)
  assert.deepEqual(deckHumps(flat, joint), [], 'under HUMP_GRADE over HUMP_M')
  const runs = stretches(deckHumps(flat, joint, 0, flat.metres, { m: KINK_M, grade: KINK_GRADE }).map((f) => ({ kind: f.value < 0 ? 'CREST' : 'DIP', ...f })))
  assert.deepEqual(runs.map((f) => f.kind), ['CREST'], JSON.stringify(runs))
  assert.ok(runs[0].from >= 296 && runs[0].to <= 304, JSON.stringify(runs))
  // (The same two grades joined by a curve 100 m long: 0.04% a metre.)
  const curved = (x, z) => { const m = z / 10 - 250; return 800 - Math.round(m <= 0 ? 0 : m < 100 ? m * m * 0.002 : (m - 50) * 0.4) }
  assert.deepEqual(deckHumps(flat, curved, 0, flat.metres, { m: KINK_M, grade: KINK_GRADE }), [], 'a vertical curve')
})
test('fairedSpans: a waved run comes out even between its two ends, with the joint a ramp shares and the pier under it', () => {
  // Two ways of 100 m each along z, the second stored against the drive; down 4% with a 1.2 m shelf at their joint.
  const y = (m) => 2000 - Math.round(m * 1.6) + (m >= 80 && m <= 120 ? 48 : 0)
  const v = (m) => [0, m * 10, y(m), 100, 100, 0]
  const survey = { spans: [
    { wid: '1', v: [0, 20, 40, 60, 80, 100].map(v) }, { wid: '2', v: [200, 180, 160, 140, 120, 100].map(v) },
    { wid: 'ramp', v: [[0, 1000, y(100), 40, 40, 0], [300, 1300, y(100) - 40, 40, 40, 0]] },
  ], piers: [[30, 1000, y(100) / 4 - 12, 0, 10, 0, 100, 40, 40], [30, 1000, y(100) / 4 - 80, 0, 10, 0, 100, 40, 40]] }
  const fix = { wids: ['1', '2'], from: [0, 0, y(0)], to: [0, 2000, y(200)], window: 100 }
  const out = fairedSpans(survey, [fix]), joint = out.spans[0].v.at(-1)[2]
  assert.deepEqual([out.spans[0].v[0][2], out.spans[1].v[0][2]], [y(0), y(200)], 'both ends as surveyed')
  assert.equal(out.spans[1].v.at(-1)[2], joint, 'the two ways still meet')
  assert.equal(out.spans[2].v[0][2], joint, 'the ramp begins on the deck it leaves')
  assert.equal(out.spans[2].v[1][2], y(100) - 40, 'and its own vertices stay')
  const line = [...out.spans[0].v, ...[...out.spans[1].v].reverse().slice(1)].map((p) => p[2])
  for (let i = 1; i < line.length; i++) assert.ok(line[i] < line[i - 1] && line[i - 1] - line[i] <= 56, `${line[i - 1]} to ${line[i]} at ${i * 20} m: not an even fall`)
  assert.ok(joint <= y(100) - 16, `the shelf's top came down a metre: ${y(100)} to ${joint}`)
  assert.equal(out.piers[0][2], survey.piers[0][2] + Math.round((joint - y(100)) / 4), 'the pier under the deck moved with it')
  assert.equal(out.piers[1][2], survey.piers[1][2], 'a pier of the road below did not')
  assert.equal(survey.spans[0].v.at(-1)[2], y(100), 'the survey itself is left alone')
  assert.throws(() => fairedSpans(survey, [{ ...fix, from: [0, 0, y(0) + 1] }]), /redo the profile fix/)
  assert.throws(() => fairedSpans(survey, [{ ...fix, wids: ['1', 'ramp'] }]), /redo the profile fix/)
})
test('joinedSpans: a ramp takes the height of the road beside it over the stretch named, and eases back past it', () => {
  // A road down z climbing 2%, and a ramp of two ways that comes in 10 m to its right, 0.5 m high, to end on it.
  const road = (m) => 800 + Math.round(m * 0.8)
  const survey = { spans: [
    { wid: 'road', v: [0, 50, 100, 150, 200].map((m) => [0, m * 10, road(m), 70, 70, 1]) },
    { wid: 'r1', v: [[100, 0, road(0) - 40, 40, 40, 2], [100, 300, road(30) + 12, 40, 40, 2], [100, 600, road(60) + 20, 40, 40, 2]] },
    { wid: 'r2', v: [[100, 600, road(60) + 20, 40, 40, 2], [80, 1000, road(100) + 20, 40, 40, 2], [0, 2000, road(200), 40, 40, 2]] },
  ], piers: [] }
  const fix = { wids: ['r1', 'r2'], onto: 'road', from: [100, 600, road(60) + 20] }
  const out = joinedSpans(survey, [fix]), r1 = out.spans[1].v, r2 = out.spans[2].v
  assert.deepEqual([r1[2][2], r2[0][2], r2[1][2], r2[2][2]], [road(60), road(60), road(100), road(200)], 'level with the road from the vertex named, in both ways that share it')
  assert.equal(r1[1][2], road(30) + 12 - 5, 'the vertex 30 m before comes a quarter of the way down')
  assert.equal(r1[0][2], road(0) - 40, 'and 60 m before, the ramp is as surveyed')
  assert.equal(survey.spans[2].v[1][2], road(100) + 20, 'the survey itself is left alone')
  // (A ramp that leaves: level with the road as far as `to`, then back up to its own height.)
  const leaves = joinedSpans(survey, [{ wids: ['r1'], onto: 'road', to: [100, 300, road(30) + 12] }]).spans[1].v
  assert.deepEqual(leaves.map((p) => p[2]), [road(0), road(30), road(60) + 20 - 3])
  assert.throws(() => joinedSpans(survey, [{ ...fix, from: [100, 600, 1] }]), /redo the join fix/)
  assert.throws(() => joinedSpans({ spans: [survey.spans[0], { wid: 'r1', v: [[900, 0, 800, 40, 40, 0], [900, 300, 800, 40, 40, 0]] }] }, [{ wids: ['r1'], onto: 'road' }]), /90 m from way road/)
  assert.throws(() => joinedSpans(survey, [{ ...fix, onto: 'gone' }]), /no span for way gone/)
})
test('shutSpans: a side the survey opened is shut at the vertices named, and only that side', () => {
  const survey = { spans: [{ wid: 'a', v: [[0, 0, 800, 70, 70, 3], [0, 500, 800, 70, 70, 3], [0, 1000, 800, 70, 70, 1]] }, { wid: 'b', v: [[0, 0, 800, 70, 70, 3], [200, 500, 800, 70, 70, 3]] }] }
  const out = shutSpans(survey, [{ wid: 'a', side: 2, at: [[0, 0], [0, 500]] }])
  assert.deepEqual(out.spans[0].v.map((p) => p[5]), [1, 1, 1])
  assert.deepEqual(out.spans[1].v.map((p) => p[5]), [3, 3], 'another way that shares the vertex keeps its own say')
  assert.deepEqual(survey.spans[0].v.map((p) => p[5]), [3, 3, 1], 'the survey itself is left alone')
  assert.throws(() => shutSpans(survey, [{ wid: 'a', side: 2, at: [[0, 1000]] }]), /no vertex at 0,1000 open on side 2/)
  assert.throws(() => shutSpans(survey, [{ wid: 'gone', side: 1, at: [[0, 0]] }]), /no span for way gone/)
})
test('openSteps: an open side with a deck a step away beside it, and a level merge or a shut side is none', () => {
  // A span down z, 7 m to each side, 20 m up; beside it on the right (x under -70) a deck, on the left nothing.
  const span = (flags) => [{ wid: 'a', layer: 1, v: [[0, 0, 800, 70, 70, flags], [0, 400, 800, 70, 70, flags]] }]
  const beside = (by) => (x, z, layer) => (layer === 1 && x < -70 ? 200 + by : x > 70 ? null : 200)
  assert.deepEqual(openSteps(span(1), beside(0)), [], 'a merge at one height')
  assert.deepEqual(openSteps(span(1), beside(2)), [], 'a 0.2 m difference')
  assert.deepEqual(openSteps(span(0), beside(-8)), [], 'a barrier stands there')
  assert.deepEqual(openSteps(span(2), beside(-8)), [], 'open on the other side, over nothing')
  assert.deepEqual(openSteps(span(1), beside(60)), [], 'another road passing 6 m over')
  const found = openSteps(span(1), beside(-8))
  assert.ok(found.length >= 20 && found.every((f) => f.side === 1 && f.value === -0.8 && f.x === -76), JSON.stringify(found.slice(0, 2)))
})
const wasm = process.env.INTRO_ROUTE_CORE ?? join(here, 'page', 'core.wasm')
if (existsSync(wasm)) {
  const { place } = await import('../../../engine/page/bay.ts'), { bridgesBin } = await import('../../../engine/sf/bridges.ts'), { loadLandmarksInto } = await import('../../../engine/sf/landmarks.ts')
  const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(wasm)))).exports
  // Not openCity (#3229): the decks come from this checkout's sources or INTRO_ROUTE_BRIDGES, so they are judged with no build, and tiles are dropped along 13 km.
  api.bay_begin()
  loadLandmarksInto(api)
  for (const h of JSON.parse(readFileSync(join(here, 'sf', 'heroes.json'), 'utf8'))) {
    if (h.only === 'night') continue
    const at = place(h.at[0], h.at[1]), toward = place(h.toward[0], h.toward[1])
    api.bay_hero(h.sort, Math.round(at.x), Math.round(at.z), Math.round(h.foot * 10), Math.round(Math.atan2(toward.z - at.z, toward.x - at.x) * 1e6))
  }
  const bytes = process.env.INTRO_ROUTE_BRIDGES ? readFileSync(process.env.INTRO_ROUTE_BRIDGES) : bridgesBin(), room = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, room, bytes.length).set(bytes)
  assert.ok(api.bay_bridges() > 0, 'the core reads sf/bridges.ts\'s bytes')
  // A grounded ramp-in tail gives way to the ground road it lands on (core bridges.rs `yield_to_ground`, #2265), so
  // the decks are read over the pinned release's L0 tiles where it is staged: without the ground the yield never runs
  // and a step it makes goes unseen. Tiles load as the route reaches them, at most HELD at a time.
  const l0 = process.env.INTRO_ROUTE_TILES ?? join(release, 'tiles', '0'), TILE = 2500, HELD = 16, held = new Map()
  const ground = (x, z) => {
    const key = `${Math.floor(x / TILE)}_${Math.floor(z / TILE)}`, path = join(l0, `${key}.bay`)
    if (held.has(key) || !existsSync(path)) return
    if (held.size >= HELD) { const [k, a] = held.entries().next().value; api.bay_drop(...a); held.delete(k) }
    const tile = readFileSync(path), h = new Int32Array(tile.buffer, tile.byteOffset, 16), at = api.bay_room(tile.length)
    new Uint8Array(api.memory.buffer, at, tile.length).set(tile)
    assert.ok(api.bay_load() > 0, `the core reads ${path}`)
    held.set(key, [h[6], h[7], h[4]])
  }
  const deckAt = (x, z, layer) => { ground(x, z); const y = api.bay_bridge_y(x, z, layer); return y > -1_000_000 ? y : null }
  test('the decks the road rides have no lip, from the bridge to the county line', () => {
    const { lips, bare } = deckSteps(route, deckAt), runs = stretches(lips.map((f) => ({ kind: f.across ? 'ACROSS' : 'ALONG', ...f })))
    assert.deepEqual(runs.map((f) => `${f.kind} ${f.from}${f.to > f.from ? `-${f.to}` : ''} m, ${f.value} m at ${f.lat} m`), [])
    // (The first raised way runs on the hero bridge, which answers for itself; a raised road with no deck drops to the ground.)
    assert.ok(bare.length <= 12, `${bare.length} m of raised road have no deck under the line: ${bare.slice(0, 20).join(', ')}`)
  })
  test('the decks the road rides have no hump or dip a car at chase speed leaves the road over', () => {
    // Before the fix (sf/bridges.ts PROFILE_FIXES): crests of 9% at 2,989 m and 3,086 m, a 14% dip at 3,166 m and
    // an 11% crest at 3,187 m on the upper deck's approach, and a 9% crest at 3,910 m on I-80.
    const runs = stretches(deckHumps(route, deckAt).map((f) => ({ kind: f.value < 0 ? 'CREST' : 'DIP', ...f })))
    assert.deepEqual(runs.map((f) => `${f.kind} ${f.from}-${f.to} m, ${f.value}% in the lane ${f.lat} m right of the line`), [])
  })
  test('the decks the road rides have no kink a car at chase speed goes light or bottoms out over, but those listed', () => {
    // Read over KINK_M at KINK_GRADE. Before the fixes (sf/bridges.ts PROFILE_FIXES, core heroes.rs bb_road) eleven
    // stood here, in every lane: on the Bay Bridge a crest of 4% at the Rincon tower (2,499 to 2,503 m) and a dip of
    // 3.8% at its west joint (2,855 m); a dip of 3% on the upper deck's approach (3,253 m); on I-80 dips of 3.5%,
    // 3.5% and 3.2% and a crest of 3.8% (4,119 to 4,209 m) and a crest of 3% (4,866 m); on 101 a crest of 3.7% and
    // a dip of 3% (9,444 to 9,469 m) and a crest of 3.3% before Paul Avenue (11,052 m).
    // Any left is listed by kind and the nearest 50 m, so a fix takes its line out and a new one fails here.
    // Two crests read only with the pinned L0 tiles loaded (the ramp-in yield runs): on main's bridges.bin as well
    // (#2315). Without the tiles, as in CI where they are not staged, the list is empty and they are not read.
    const KINKS_LEFT = existsSync(l0) ? ['CREST near 11050 m', 'CREST near 12550 m'] : []
    const runs = stretches(deckHumps(route, deckAt, 0, route.metres, { m: KINK_M, grade: KINK_GRADE }).map((f) => ({ kind: f.value < 0 ? 'CREST' : 'DIP', ...f })))
    const found = runs.map((f) => `${f.kind} near ${Math.round(f.from / 50) * 50} m`)
    assert.deepEqual(found.filter((k) => !KINKS_LEFT.includes(k)), [], `a kink not listed: ${runs.map((f) => `${f.kind} ${f.from}-${f.to} m, ${f.value}% at ${f.lat} m`).join('; ')}`)
    assert.deepEqual(KINKS_LEFT.filter((k) => !found.includes(k)), [], 'listed as a kink and smooth now: take it off the list')
  })
  test('no deck beside the road is open onto a step, but those listed as not fixed yet', () => {
    // Every side the survey leaves open, of every span within 12 m of the line, against the deck beside it (openSteps).
    // Before the fixes (sf/bridges.ts JOIN_FIXES, SHUT_FIXES) fourteen more sides of twelve ways stood here: the left
    // off-ramp 0.2 to 0.7 m under the lanes it shares (3,914 to 4,074 m), an on-ramp 1.4 m under the road it was open
    // to (4,264 to 4,350 m), the off-ramp at 4,945 m 0.5 to 0.8 m over it (4,955 to 5,015 m), the next on-ramp 1.9 m
    // under and then 0.75 m over it (5,176 to 5,330 m), the median open onto the eastbound road 0.5 to 1.0 m below
    // (5,309 to 5,430 m), and the ramp to 101 with its branch 0.4 m under it (5,544 to 5,596 m) and 101 South 0.6 m
    // under its open right side (5,875 to 5,905 m).
    // The survey's deck height rule (#2265) levelled two more: 7,956 to 7,982 m (0.4 m) and 11,550 to 11,610 m (0.7 m).
    // What is left is listed by way and side, so a fix takes its line out and a new one fails here.
    const STILL_OPEN = [
      '661905445 side 2', // 3,238 to 3,256 m, 7 m left: an off-ramp 1.0 m under the deck beside it
      '619027325 side 2', '31129372 side 1', // 3,322 to 3,444 m: the eastbound on-ramps of the level below, 0.3 to 0.7 m apart
      '123741465 side 2', '617730081 side 2', // 5,312 to 5,430 m: the eastbound road's own side of the median (I-80 West's is shut)
      '27167756 side 2', // 5,590 m: the ramp's right-hand branch, past where it leaves
      '765856920 side 2', '26944068 side 2', '1464489028 side 2', '256787734 side 2', // 5,866 to 5,930 m: 101 South's own side (the ramp's is shut)
      '28326948 side 2', // 9,144 to 9,200 m: the other carriageway's deck laid 10 m into this one, up to 0.9 m off
      '48037053 side 2', '48037054 side 2', '397577935 side 2', // 9,338 to 9,622 m, 8 m left, up to 1.2 m
      '596914982 side 2', '681479541 side 2', // 10,000 m: Silver Avenue's bridge
      '48582245 side 2', // 10,542 m, 0.4 m
      '48191416 side 1', '48191416 side 2', // 11,036 to 11,084 m: the off-ramp at Paul Avenue, 0.5 m
    ]
    const line = Array.from({ length: Math.floor(route.metres / 2) + 1 }, (_, i) => along(route, i * 2))
    const by = new Map()
    for (const f of openSteps(bridgesSurvey().spans, deckAt)) {
      if (!line.some((p) => Math.hypot(f.x / 10 - p.x, f.z / 10 - p.z) <= 12)) continue
      const k = `${f.wid} side ${f.side}`, was = by.get(k)
      by.set(k, !was || Math.abs(f.value) > Math.abs(was) ? f.value : was)
    }
    const said = (keys) => keys.sort().map((k) => (by.has(k) ? `${k}: ${by.get(k)} m` : `${k}: level now`))
    assert.deepEqual(said([...by.keys()]), said(STILL_OPEN).filter((k) => !k.endsWith('level now')), 'a side open onto a step that is not listed')
    assert.deepEqual(STILL_OPEN.filter((k) => !by.has(k)), [], 'listed as open and level now: take it off the list')
  })
  // The street graphs are the city run's, on this machine only (sf/build.ts --graphs).
  const graphs = process.env.VILLAGE_BAY_GRAPHS ?? join(homedir(), '.village', 'engine', 'bay', 'sf-450-city', 'packs', 'graph')
  if (existsSync(graphs)) {
    test('the spans flagged as stored against their traffic are those the street graph drives the other way', () => {
      // Every one-way span (no twoWay flag) against the graph's roads of its way, each driven from its first node to
      // its last: a road whose direction meets the span's nearest piece at more than 90 degrees runs against it.
      const byWay = new Map()
      for (const f of readdirSync(graphs).filter((f) => f.endsWith('.json'))) for (const r of JSON.parse(readFileSync(join(graphs, f), 'utf8')).roads) {
        const w = r.id.split('/')[0]
        if (!byWay.has(w)) byWay.set(w, new Map())
        byWay.get(w).set(r.id, r)
      }
      const against = [], mixed = []
      for (const sp of bridgesSurvey().spans) {
        if (sp.flags & (1 << 12)) continue
        let along = 0, back = 0
        for (const r of byWay.get(String(sp.wid))?.values() ?? []) {
          const [a, b] = r.line, mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2
          let best = null
          for (let i = 1; i < sp.v.length; i++) {
            const p = sp.v[i - 1], q = sp.v[i], dx = q[0] - p[0], dz = q[1] - p[1], t = Math.max(0, Math.min(1, ((mx - p[0]) * dx + (mz - p[1]) * dz) / (dx * dx + dz * dz || 1)))
            const d = Math.hypot(mx - p[0] - dx * t, mz - p[1] - dz * t)
            if (!best || d < best.d) best = { d, dx, dz }
          }
          if ((b[0] - a[0]) * best.dx + (b[1] - a[1]) * best.dz > 0) along++
          else back++
        }
        if (along && back) mixed.push(String(sp.wid))
        else if (back && !against.includes(String(sp.wid))) against.push(String(sp.wid))
      }
      assert.deepEqual(mixed, [], 'a span the graph drives both ways')
      assert.deepEqual(against.sort(), [...AGAINST_TRAFFIC].sort())
    })
  } else console.log('  skip the spans against their traffic: no street graphs here (VILLAGE_BAY_GRAPHS)')
  // (The street graphs, as above; INTRO_ROUTE_MARKS reads a built realm's bay/marks.bin instead of making them here.)
  if (process.env.INTRO_ROUTE_MARKS || existsSync(graphs)) {
    const deckTop = await coreDecks({ wasm: readFileSync(wasm), bridges: bytes, heroes: JSON.parse(readFileSync(join(here, 'sf', 'heroes.json'), 'utf8')) })
    let segs
    if (process.env.INTRO_ROUTE_MARKS) {
      const w = new Int32Array(new Uint8Array(readFileSync(process.env.INTRO_ROUTE_MARKS)).buffer), nc = w[1], ns = w[2]
      segs = Array.from({ length: ns }, (_, i) => Array.from(w.subarray(3 + nc * 4 + i * 5, 3 + nc * 4 + i * 5 + 5)))
    } else segs = underDecks(marksIn(graphs), deckTop).segs
    test('no street\'s mark is drawn on a deck over it, anywhere in the city', () => {
      // Every 2 m of every mark: where a deck stands over it, the mark's ceiling is that deck's top or under it (0.2 m
      // over at most, where a sloped deck meets the sample between whole cells). Before the fix (sf/marks.ts
      // underDecks) no mark had one, and the streets under the Bay Bridge's approach painted its deck across the lanes.
      const bad = []
      for (const s of segs) {
        const l = Math.hypot(s[2] - s[0], s[3] - s[1]), c = ceilingOf(s[4])
        for (let d = 0; d <= l; d += 20) {
          const x = Math.round(s[0] + ((s[2] - s[0]) * d) / (l || 1)), z = Math.round(s[1] + ((s[3] - s[1]) * d) / (l || 1)), y = deckTop(x, z)
          if (y !== null && (c === null || c > y + 2)) bad.push(`${x},${z}: deck ${y}, ceiling ${c}`)
        }
      }
      assert.deepEqual(bad.slice(0, 8), [], `${bad.length} points of marks under a deck with no ceiling at it`)
    })
  } else console.log('  skip the marks under the decks: no street graphs here (VILLAGE_BAY_GRAPHS)')
  test('101 South reaches its bridge over Paul Avenue on a deck, for a road of either layer', () => {
    // Before the fix (sf/bridges.ts SPAN_FIXES) a layer-0 road had no deck from 11,006 m to the surveyed span at 11,030 m.
    for (let s = 11_008; s <= 11_028; s += 2) { const p = along(route, s); assert.notEqual(deckAt(Math.round(p.x * 10), Math.round(p.z * 10), 0), null, `no deck for a street car at ${s} m`) }
    const a = along(route, 11_007), b = along(route, 11_034)
    const rise = deckAt(Math.round(b.x * 10), Math.round(b.z * 10), 1) - deckAt(Math.round(a.x * 10), Math.round(a.z * 10), 0)
    assert.ok(rise >= 8 && rise <= 14, `the approach climbs ${rise} cells in 27 m`)
  })
} else console.log('  skip the decks under the road: page/core.wasm is not built (npm run core)')

// ── The drive's detectors ──

/** A clean drive: 45 m/s down the middle of four lanes on a level road, a row every 50 ms. */
const drive = (change = () => {}) => Array.from({ length: 200 }, (_, i) => { const r = { t: i * 0.05, s: i * 2.25, lat: 0.2, v: 45, y: 50.4, half: 7.2, road: 50 }; change(r, i); return r })
test('a clean drive has no faults', () => assert.deepEqual(driveFaults(drive()), []))
test('OFF_LINE: the car outside its lanes', () => assert.deepEqual(kinds(driveFaults(drive((r, i) => { if (i === 50) r.lat = 7.2 + OFF_LINE_M + 0.1 }))), ['OFF_LINE']))
test('IMPACT: speed lost at once, and braking is not one', () => {
  assert.deepEqual(kinds(driveFaults(drive((r, i) => { if (i >= 50) r.v = 45 - IMPACT_DROP - 1 }))), ['IMPACT'])
  assert.deepEqual(driveFaults(drive((r, i) => { if (i >= 50) r.v = Math.max(25, 45 - (i - 50) * 0.45) })), [], '9 m/s² is brakes')
})
test('AIRBORNE: off the grade it was riding, and a hill is not', () => {
  assert.deepEqual(kinds(driveFaults(drive((r, i) => { if (i === 50) r.y += AIR_M + 0.1 }))), ['AIRBORNE'])
  assert.deepEqual(driveFaults(drive((r, i) => { r.y += i * 0.15; r.road += i * 0.15 })), [], 'a 6.7% climb')
  // Two rows logged 0.1 m apart and a centimetre out, then the next one 7.7 m on: the drive at 11,057 m. The grade read
  // off those two alone put the car 0.98 m off it.
  const close = drive(), at = close[50]
  close.splice(51, 3, { ...at, t: at.t + 0.002, s: at.s + 0.1, y: at.y - 0.01 })
  assert.deepEqual(driveFaults(close), [], 'rows too close to read a grade from')
})
test('FELL: the car under the road', () => assert.ok(kinds(driveFaults(drive((r, i) => { if (i >= 50) r.y = r.road - FELL_M - 1 }))).includes('FELL')))
test('STALL: stopped after being at speed, once', () => {
  const flags = driveFaults(drive((r, i) => { if (i >= 50) { r.v = 0; r.s = 50 * 2.25 } }))
  assert.deepEqual(flags.filter((f) => f.kind === 'STALL').length, 1)
})
test('a set-down is a fault, with what was near', () => {
  const flags = driveFaults(drive(), [{ kind: 'RESPAWN', s: 300, why: 'it stopped', near: 4 }, { kind: 'STOPPED', s: 300 }])
  assert.deepEqual(flags.map((f) => [f.kind, f.s]), [['RESPAWN', 300]])
  assert.match(flags[0].note, /street car 4 m/)
})
test('faults close together are one stretch, by kind', () => {
  const got = stretches([{ kind: 'STEP', s: 10, lat: 0, value: 0.3 }, { kind: 'STEP', s: 12, lat: 1, value: -0.9 }, { kind: 'STEP', s: 400, lat: 0, value: 0.4 }, { kind: 'HOLE', s: 11, lat: 0, value: 0 }])
  assert.deepEqual(got.map((f) => [f.kind, f.from, f.to, f.n, f.value]), [['STEP', 10, 12, 2, -0.9], ['HOLE', 11, 11, 1, 0], ['STEP', 400, 400, 1, 0.4]])
})

console.log(failures.length ? `intro-route: ${failures.length} failed, ${passed} passed` : `intro-route: ${passed} passed`)
process.exit(failures.length ? 1 : 0)
