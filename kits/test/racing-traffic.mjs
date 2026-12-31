// Race traffic stays a hazard, never a wall (#704, Gate 2 defect 5). In Gate 1's race the Broadway Tunnel held a wreck
// and a stopped van across the racing line for two and a half minutes (25 recoveries by the race pilot): the street's
// own cars drive the bore, a two-lane tube with no way round, and a crash there stands in sight for good. Here the real
// street (street.ts `street()`, on the pilot squares, mounted as test/racing-rivals.mjs mounts it, with the Broadway
// bore dug) runs with the eye in the bore:
//   1. with no race the bore carries the street's own cars (what the race met);
//   2. `raceTraffic` with a line through the bore holds the bore and the roads that lead only into it, and for a minute
//      none of the street's own cars is on them, though the street keeps making cars round it;
//   3. the race's density (the menu's Traffic) makes fewer cars: Low carries well under the street's own number;
//   4. a robotaxi frozen in a junction drives on, and none freezes while the race runs;
//   5. let go (null), the bore carries cars again;
//   6. (Gate 3: a bus, a van and a trolleybus at a stop sign on the line pinned the player on the pavement) a junction
//      on the line is marshalled while a racer is near: the street's own cars along the line no longer stop at its sign
//      and drive on through, cross traffic waits ('marshal'), and let go the sign stops cars again;
//   7. a wreck in the race's way (Gate 3: a robotaxi van across a crosswalk on the line) is shoved aside once it has come
//      to rest and cleared if it is still there (`raceWreckRule`, `raceLineNear`).
// Sections 2 to 4 fail on the code before this check (no `raceTraffic`: the bore keeps its cars, the menu's Traffic
// changed nothing). Section 6 fails on the code before Gate 3 (1801 car-frames at the sign in 90 s, none through) and
// section 7 has no rule to call there.
//
//   node ../kits/test/racing-traffic.mjs
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JunctionRouter, readJunctionGraph } from '../../engine/page/junction-graph.ts'
import * as streetModule from '../open-world/street/index.ts'
const { BROADWAY_BORE_WAY, lifeSquareBox, street, raceWreckRule, raceLineNear, raceLineIndex, RACE_WRECK_LINE, RACE_WRECK_REST, RACE_WRECK_CLEAR, RACE_GRIDLOCK_S } = streetModule

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const ROOT = new URL('../../', import.meta.url).pathname

// ── The pilot squares' junction graph (as test/street-macro.mjs builds it) ──
const graphs = join(ROOT, 'engine/sf/pilot-graph'), exporter = join(ROOT, 'engine/bay/junction_graph.py')
const tag = createHash('sha256').update(graphs).update(readFileSync(exporter)).digest('hex').slice(0, 16)
const cacheDir = join(tmpdir(), 'voxelwright-junctions')
mkdirSync(cacheDir, { recursive: true })
const vjg = join(cacheDir, `${tag}.vjg`)
if (!existsSync(vjg)) execFileSync('python3', [exporter, graphs, vjg], { encoding: 'utf8' })
const vjgBytes = new Uint8Array(readFileSync(vjg))
const lifeDir = join(ROOT, 'engine/sf/pilot-life')

// ── The street, as street-macro.mjs mounts it, with a coupe in five colours and its own red ──
const runs = (n) => { const bytes = []; let v = n; do { let b = v & 127; v >>>= 7; if (v) b |= 128; bytes.push(b) } while (v); bytes.push(0); return Buffer.from(bytes).toString('base64') }
const COUPE_COLOURS = ['white', 'black', 'silver', 'blue', 'green']
const model = (kind, name) => {
  const r = runs(44 * 15 * 18)
  return { name, kind, size: [44, 15, 18], body: { palette: [0, 12], runs: r }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size: [44, 15, 18], per: 1, low: [0, 0, 0], palette: [0, 12], runs: r }], variants: (kind === 'coupe' ? COUPE_COLOURS : ['navy']).map((n) => ({ name: n, body: [0, 12], looks: [[0, 12]] })), sculpted: { base: 'x' } }
}
const lifeIndex = JSON.parse(readFileSync(join(lifeDir, 'index.json'), 'utf8'))
delete lifeIndex.transit
const serve = async (url) => {
  const s = String(url)
  if (s.endsWith('life/index.json')) return new Response(JSON.stringify(lifeIndex), { status: 200 })
  const m = s.match(/life\/(\d[\d._]*\.json)$/)
  if (m) { const sq = JSON.parse(readFileSync(join(lifeDir, m[1]), 'utf8')); sq.walk = []; sq.park = []; sq.heads = []; return new Response(JSON.stringify(sq), { status: 200 }) }
  if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'coupe', kind: 'car' }, { id: 'saloon', kind: 'car' }, { id: 'suv', kind: 'car' }, { id: 'paymo', kind: 'robotaxi' }] }), { status: 200 })
  if (s.endsWith('cars/coupe.json')) return new Response(JSON.stringify({ ...model('car', 'sports coupe'), variants: COUPE_COLOURS.map((n) => ({ name: n, body: [0, 12], looks: [[0, 12]] })) }), { status: 200 })
  if (s.endsWith('cars/saloon.json') || s.endsWith('cars/suv.json')) return new Response(JSON.stringify(model('car', 'grey car')), { status: 200 })
  // A robotaxi drives only from a sculpted package of its own (#2239): without one the street has none to freeze.
  if (s.endsWith('cars/paymo.json')) return new Response(JSON.stringify(model('car', 'taxi van')), { status: 200 })
  return new Response('{}', { status: 404 })
}
globalThis.fetch = serve
globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
globalThis.matchMedia = () => ({ matches: false })
const html = new Set()
globalThis.document = {
  documentElement: { classList: { toggle: (c, on) => { if (on) html.add(c); else html.delete(c); return on }, contains: (c) => html.has(c) }, dataset: {} },
  getElementById: () => null, createElement: () => ({ id: '', textContent: '' }), head: { append() {} },
}
let clock = 1000
const graph = readJunctionGraph(vjgBytes)
// (Called with the street's options on this branch, with none on #714's, which built the router itself from a graph.)
const junctions = async (opts) => (opts ? new JunctionRouter(graph, opts) : graph)
const st = street({
  life: new URL('http://local/life/'), cars: new URL('http://local/cars/'),
  land: { ground_at: () => 40, feet_at: () => 41, world_kind: (_x, y) => (y < 41 ? 6 : 0), top_at: () => 6, bay_tunnel_y: () => 41 },
  hour: () => 12, rain: () => 0, clock: () => clock, shocks: [], bodies: () => [], feet: () => null,
  pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
  alive: { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
  hud: { cue: () => ({ remove() {} }), notice() {} },
  input: { held: () => false, always: () => () => {}, push: () => () => {} },
  junctions,
})
const box = lifeSquareBox('550.7_4182.5')
const view = { eye: [(box[0] + box[2]) / 2, 80, (box[1] + box[3]) / 2], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.9 }
const step = (dt = 0.05) => { clock += dt; st.frame(dt, view) }
// Until every pilot square is in and its roads are all held (the same roads every run, so the same course).
for (let i = 0, was = -1, same = 0; i < 400 && (st.squares < 6 || !st.ready || same < 20); i++) {
  step(); await new Promise((r) => setTimeout(r, 10))
  const n = st.roads(view.eye[0], view.eye[2], 30000).length
  same = n === was ? same + 1 : 0; was = n
}
await st.macro.load()
const bore = st.roads(view.eye[0], view.eye[2], 30000).filter((r) => r.name === BROADWAY_BORE_WAY && r.open !== false)
check(bore.length > 0, `the pilot squares hold the Broadway bore, open (${bore.length} roads of way ${BROADWAY_BORE_WAY})`)
if (!bore.length) done()
// The eye in the bore, looking along it; the racing line runs the bore's length (every road of it, point by point).
const line = []
for (const r of bore) for (let i = 0; i + 1 < r.line.length; i += 2) line.push(r.line[i], r.line[i + 1])
const mid = bore[0].line, mx = mid[0], mz = mid[1], tx = mid[mid.length - 2] - mx, tz = mid[mid.length - 1] - mz, tl = Math.hypot(tx, tz) || 1
const lookAlong = () => { view.eye = [mx, 60, mz]; view.forward = [tx / tl, 0, tz / tl] }
const lookAway = () => { view.eye = [mx, 60, mz]; view.forward = [-tx / tl, 0, -tz / tl] }
const boreKeys = new Set(bore.map((r) => r.key))
const civil = (keys) => st.snapshot(view.eye[0], view.eye[2], 30000).filter((c) => c.kind === 'traffic' && !c.racer && keys.has(c.road)).length
const run = (seconds, each) => { for (let t = 0; t < seconds; t += 0.05) { step(0.05); each?.() } }
// At least `seconds`, then on until `done()` or `cap` seconds: for what a section looks for in the cars the street happens to
// send to one short road, which is an event to wait for and not a minute to guess (the street's cars are its own luck, #958).
const runUntil = (seconds, cap, done, each) => { for (let t = 0; t < cap && (t < seconds || !done()); t += 0.05) { step(0.05); each?.() } }
const EVENT_CAP_S = 300

console.log('1. no race: the bore carries the street\'s own cars')
lookAlong()
let most = 0
run(90, () => { most = Math.max(most, civil(boreKeys)) })
check(most > 0, `the street's own cars drive the bore (most at once: ${most})`)

console.log('2. a race through the bore holds it')
check(typeof st.raceTraffic === 'function', 'the street takes a race (raceTraffic)')
if (typeof st.raceTraffic !== 'function') done()
lookAway()
const held = new Set(st.raceTraffic({ line, density: 1 }))
check([...boreKeys].every((k) => held.has(k)), `every road of the bore is held (${[...boreKeys].filter((k) => held.has(k)).length} of ${boreKeys.size}; ${held.size} held in all)`)
const feeders = st.roads(view.eye[0], view.eye[2], 30000).filter((r) => !boreKeys.has(r.key) && r.next.length > 0 && r.next.every((k) => boreKeys.has(k)))
check(feeders.every((r) => held.has(r.key)), `the roads that lead only into it are held (${feeders.length})`)
// A car in sight when the hold is made is not taken off the road: it drives out ("one in sight drives out", street.ts
// `raceTraffic`; the one that was there left in 1 to 21 s, in 20 runs, and which cars are in sight when the race
// starts is the street's luck). So the cars on the held roads in the first frame are let leave, by DRIVE_OUT_S; every
// other car is never on one. (A bound of "none, all minute" failed 6 runs in 10 on b1f057b8 for that car alone.)
const DRIVE_OUT_S = 40
const onHeldNow = () => st.snapshot(view.eye[0], view.eye[2], 30000).filter((c) => c.kind === 'traffic' && !c.racer && held.has(c.road))
const inSight = new Set()
let onHeld = 0, stayed = 0, made = 0, since = 0
run(60, () => {
  since += 0.05
  const here = onHeldNow()
  if (since < 0.1) for (const c of here) inSight.add(c.id)
  onHeld = Math.max(onHeld, here.filter((c) => !inSight.has(c.id)).length)
  if (since > DRIVE_OUT_S) stayed = Math.max(stayed, here.length)
  made = Math.max(made, st.snapshot(view.eye[0], view.eye[2], 30000).filter((c) => c.kind === 'traffic').length)
})
check(onHeld === 0 && stayed === 0, `none of the street's own cars comes onto a held road for a minute, and the ${inSight.size} that stood on one in sight has driven out by ${DRIVE_OUT_S} s (most new at once: ${onHeld}, still there after ${DRIVE_OUT_S} s: ${stayed})`)
check(made > 10, `the street keeps its cars round the bore (${made})`)

console.log('3. the race\'s traffic density')
// Counted where the eye has just come to, as a race's player always has: the cars there are the ones the street made.
const count = () => st.snapshot(view.eye[0], view.eye[2], 30000).filter((c) => c.kind === 'traffic' && !c.racer).length
const goTo = (name) => { const b = lifeSquareBox(name); view.eye = [(b[0] + b[2]) / 2, 60, (b[1] + b[3]) / 2]; view.forward = [1, 0, 0] }
const visit = () => { goTo('552.7_4183.5'); run(30); goTo('551.7_4183.5'); let most = 0; run(60, () => { most = Math.max(most, count()) }); return most }
st.raceTraffic(null)
const full = visit()
st.raceTraffic({ line, density: 0.33 })
const low = visit()
check(full > 0 && low <= Math.ceil(full * 0.5), `Low (0.33) carries well under the street's own number (${low} against ${full})`)

console.log('4. no robotaxi stands frozen in a race')
// (The race is on, Low, from section 3; the eye where it last came to.)
const frozen = st.robotaxis.triggerStuck('intersection')
check(!!frozen, `a robotaxi is frozen in a junction as the race runs (${frozen ? frozen.serviceName : 'none could be'})`)
let still = 0, later = 0
run(2, () => { still = st.robotaxis.stuck.length })
run(120, () => { later = Math.max(later, st.robotaxis.stuck.length) })
check(still === 0 && later === 0, `it drives on within two seconds, and none freezes in two minutes of racing (frozen after 2 s: ${still}, most later: ${later})`)

console.log('5. let go')
st.raceTraffic(null)
// The eye 150 m off the bore's side, looking away: where the street makes cars.
view.eye = [mx - (tz / tl) * 1500, 60, mz + (tx / tl) * 1500]; view.forward = [tz / tl, 0, -tx / tl]
let back = 0
run(120, () => { back = Math.max(back, civil(boreKeys)) })
check(back > 0, `with no race the bore carries cars again (most at once: ${back})`)

console.log('6. a junction on the line is marshalled while a racer is near')
// With no race, the stop-sign road where the street's own cars waited at the sign most (Gate 2's wall: a bus at a sign
// on the line, a van at the same sign, a trolleybus queued behind). Then the line along it, the eye 30 m before the sign.
const allRoads = st.roads(view.eye[0], view.eye[2], 30000)
const byKey = new Map(allRoads.map((r) => [r.key, r]))
const degree = new Map()
for (const r of allRoads) for (const n of [r.a, r.b]) degree.set(n, (degree.get(n) ?? 0) + 1)
const signRoads = allRoads.filter((r) => r.ctl === 1 && (degree.get(r.b) ?? 0) >= 5 && r.line.length >= 4)
const civilAt = () => st.snapshot(view.eye[0], view.eye[2], 30000).filter((c) => c.kind === 'traffic' && !c.racer)
const endOf = (r) => { const L = r.line, ex = L[L.length - 2], ez = L[L.length - 1], dx = ex - L[L.length - 4], dz = ez - L[L.length - 3], dl = Math.hypot(dx, dz) || 1; return { ex, ez, fx: dx / dl, fz: dz / dl } }
const waits = new Map(), stoppers = new Map()
let signRoad = null
for (const r of signRoads.slice(0, 60)) {
  const { ex, ez, fx, fz } = endOf(r)
  view.eye = [ex - fx * 300, 60, ez - fz * 300]; view.forward = [fx, 0, fz]
  run(20, () => { for (const c of civilAt()) if (c.wait === 'stop sign' && byKey.get(c.road)?.ctl === 1) { waits.set(c.road, (waits.get(c.road) ?? 0) + 1); (stoppers.get(c.road) ?? stoppers.set(c.road, new Set()).get(c.road)).add(c.id) } })
  if ((stoppers.get(r.key)?.size ?? 0) >= 4) break
}
// The road where most different cars stopped, not the first where one did, and not the one with most car-frames: a car
// that stands there for good, in the street's own gridlock (section 8), scores the most of those and lets none through
// in a race either (one car in 20 runs of 25 at 49459f9d). The claims below need cars that come and go.
const flow = (r) => stoppers.get(r.key)?.size ?? 0
for (const r of signRoads.slice(0, 60)) if ((waits.get(r.key) ?? 0) >= 20 && flow(r) > (signRoad ? flow(signRoad) : 0)) signRoad = r
check(!!signRoad, `with no race the street's own cars stop at a sign (${signRoad ? `${waits.get(signRoad.key)} car-frames at ${signRoad.key}` : `none found on ${signRoads.length} sign roads`})`)
if (signRoad) {
  // The line: that road, then on through its junction along the straightest road out of it.
  const { ex, ez, fx, fz } = endOf(signRoad)
  const outs = allRoads.filter((r) => r.a === signRoad.b && r.b !== signRoad.a)
  const on = outs.map((r) => ({ r, dot: ((r.line[2] - r.line[0]) * fx + (r.line[3] - r.line[1]) * fz) / (Math.hypot(r.line[2] - r.line[0], r.line[3] - r.line[1]) || 1) })).sort((a, b) => b.dot - a.dot)[0]?.r ?? null
  const raceLine = [...signRoad.line, ...(on ? on.line.slice(2) : [])]
  const lineKeys = new Set([signRoad.key, ...(on ? [on.key] : [])])
  const crossKeys = new Set(allRoads.filter((r) => r.b === signRoad.b && !lineKeys.has(r.key) && !(on && r.a === on.b)).map((r) => r.key))
  view.eye = [ex - fx * 300, 60, ez - fz * 300]; view.forward = [fx, 0, fz]
  st.raceTraffic({ line: raceLine, density: 1 })
  let signWaits = 0, marshalWaits = 0
  const crossSeen = new Map()
  const passed = new Set()
  // The marshal's two claims are about a car that comes: none stops at the sign, and one drives on through. The 90 s are
  // the least watched; the street sends its cars as it will (none came to this road in 90 s in 4 runs of 25 at 49459f9d),
  // so the watch goes on, with the first claim held the whole time, until a car has driven on, at most EVENT_CAP_S.
  runUntil(90, EVENT_CAP_S, () => passed.size > 0, () => {
    for (const c of civilAt()) {
      if (c.road === signRoad.key && (c.wait === 'stop sign' || c.wait === 'its turn' || c.wait === 'lights')) signWaits++
      if (crossKeys.has(c.road) && c.wait === 'marshal') marshalWaits++
      if (crossKeys.has(c.road)) crossSeen.set(c.wait, (crossSeen.get(c.wait) ?? 0) + 1)
      if (on && c.road === on.key) passed.add(c.id)
    }
  })
  check(signWaits === 0, `on the line none of the street's own cars stops at the sign or waits its turn (${signWaits} car-frames in 90 s; ${waits.get(signRoad.key)} in 20 s with no race)`)
  check(passed.size > 0, `the street's own cars drive on through the junction along the line (${passed.size})`)
  console.log(`     cross traffic held by the marshal: ${marshalWaits} car-frames on ${crossKeys.size} roads`, 'waits seen there:', JSON.stringify([...crossSeen]))
  // The racer 1.5 km off: the junction is the sign's again.
  view.eye = [ex + 15000, 60, ez]
  let signAgain = 0
  run(5)
  view.eye = [ex - fx * 300, 60, ez - fz * 300]
  st.raceTraffic(null)
  // (A car at a sign waits as 'stop sign', or 'its turn' when another is at the junction first, as the claim above counts them.)
  runUntil(30, EVENT_CAP_S, () => signAgain > 0, () => { for (const c of civilAt()) if (c.road === signRoad.key && (c.wait === 'stop sign' || c.wait === 'its turn')) signAgain++ })
  check(signAgain > 0, `with the race let go the sign stops cars again (${signAgain} car-frames)`)
}

console.log('7. a wreck in the race\'s way')
check(typeof raceWreckRule === 'function' && typeof raceLineNear === 'function', 'the street has a rule for a race\'s wrecks (raceWreckRule, raceLineNear)')
if (typeof raceWreckRule === 'function') {
  check(raceWreckRule(5, null, false) === 'keep', 'one out of the race\'s way is kept')
  check(raceWreckRule(RACE_WRECK_REST - 0.1, null, true) === 'keep' && raceWreckRule(RACE_WRECK_REST, null, true) === 'aside', `one in the way is shoved aside once it has stood ${RACE_WRECK_REST} s`)
  check(raceWreckRule(9, RACE_WRECK_CLEAR - 0.1, true) === 'keep' && raceWreckRule(9, RACE_WRECK_CLEAR, true) === 'clear', `and cleared ${RACE_WRECK_CLEAR} s later if it is still in the way`)
  // The line runs east along z = 0; a point 3 m south of it (+z) stands right of it, 3 m north left; 10 m off it is out of the way.
  const L = raceLineIndex([0, 0, 1000, 0, 2000, 0]), out = { d: 0, side: 0, tx: 0, tz: 0 }
  check(raceLineNear(L, 500, 30, RACE_WRECK_LINE, out) && Math.abs(out.side - 30) < 1e-9 && out.tx === 1, `a wreck 3 m to the right is in the way, on the right (side ${out.side})`)
  check(raceLineNear(L, 1500, -30, RACE_WRECK_LINE, out) && Math.abs(out.side + 30) < 1e-9, `one 3 m to the left is in the way, on the left (side ${out.side})`)
  check(!raceLineNear(L, 500, 100, RACE_WRECK_LINE, out), 'one 10 m off is not')
}

console.log('8. a ring of queued cars at a junction on the line goes (Gate 3)')
// Bay to Broadway runs Columbus Avenue into Chestnut Street at a five-way with lights (the racing line's vertices there,
// metres, from the staged release). A racer who stops 12 m before it keeps the junction in sight, and a queued car is
// never "stuck", so the cars waiting on each other through the junction box stood for 290 s in the Ally's race (the
// pilot was held behind them). With no race the same junction locks the same way in the street alone (about twenty
// cars, 300 s), which is not the race's to mend; with one, a car queued behind queued cars goes after RACE_GRIDLOCK_S.
{
  const J = [515146, 658211]
  const columbus = [[51613.7, 65905.4], [51511, 65818.4], [51508.6, 65819.3], [51364.1, 65842.6], [51219.3, 65866.9]].flatMap(([x, z]) => [x * 10, z * 10])
  view.eye = [515202, 60, 658262]; view.forward = [-0.763, 0, -0.646]
  st.raceTraffic({ line: columbus, density: 1 })
  const queued = new Map()
  let longest = 0, peak = 0
  run(240, () => {
    const here = st.snapshot(J[0], J[1], 400).filter((c) => c.kind !== 'parked' && !c.racer && Math.hypot(c.x - J[0], c.z - J[1]) < 300)
    const live = new Set()
    for (const c of here) {
      if (c.wait !== 'queue') { queued.delete(c.id); continue }
      live.add(c.id)
      const t = (queued.get(c.id) ?? 0) + 0.05
      queued.set(c.id, t)
      longest = Math.max(longest, t)
    }
    for (const id of queued.keys()) if (!live.has(id)) queued.delete(id)
    peak = Math.max(peak, live.size)
  })
  check(longest <= RACE_GRIDLOCK_S + 10, `no car stands queued behind queued cars at the junction for more than ${RACE_GRIDLOCK_S + 10} s with a racer 12 m off (longest ${longest.toFixed(0)} s, most at once ${peak})`)
  st.raceTraffic(null)
}

done()

function done() {
  console.log(failures.length ? `\nracing-traffic: ${failures.length} failed` : '\nracing-traffic: all passed')
  process.exit(failures.length ? 1 : 0)
}
