// The intro chase's road as data (#712), and the detectors that judge it (test/sf-intro-route.mjs). No GPU, no browser.
//
//   1. page/intro/chase-route.ts holds together: it runs from the Bay Bridge to the county line the way it is driven,
//      its spans and marks are in order, and every exit leaves the line where it says and reaches a street or says not.
//   2. Where the pinned release is staged here, the file is what sf/intro/route.mjs gives from it (`--check`).
//   3. Every detector fires on a planted defect and stays quiet on a clean control: a detector that reports nothing
//      looks the same as one that is broken.
//
//   node test/intro-route.mjs
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { CHASE_ROUTE } from '../page/intro/chase-route.ts'
import { ACROSS_CELLS, AIR_M, BARRIER_CELLS, FELL_M, HALF_SPAN_M, IMPACT_DROP, OFF_LINE_M, SAMPLE_M, STEP_CELLS, along, driveFaults, routeOf, stretches, surveyFaults } from './sf-intro-route.mjs'

const here = new URL('..', import.meta.url).pathname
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
if (existsSync(join(release, 'graph'))) test('the file is what sf/intro/route.mjs gives from the pinned release', () => {
  const pin = JSON.parse(readFileSync(join(here, 'sf', 'pilot', 'current.json'), 'utf8')).release
  assert.equal(CHASE_ROUTE.release, pin, 'the route was written from another release: run node sf/intro/route.mjs')
  const ran = spawnSync(process.execPath, [join(here, 'sf', 'intro', 'route.mjs'), '--check'], { encoding: 'utf8' })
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
