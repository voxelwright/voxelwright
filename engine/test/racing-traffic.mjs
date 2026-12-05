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
//   5. let go (null), the bore carries cars again.
// Sections 2 to 4 fail on the code before this check (no `raceTraffic`: the bore keeps its cars, the menu's Traffic
// changed nothing).
//
//   node test/racing-traffic.mjs
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JunctionRouter, readJunctionGraph } from '../page/junction-graph.ts'
import { BROADWAY_BORE_WAY, lifeSquareBox, street } from '../page/street.ts'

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
  return { name, kind, size: [44, 15, 18], body: { palette: [0, 12], runs: r }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size: [44, 15, 18], per: 1, low: [0, 0, 0], palette: [0, 12], runs: r }], variants: (kind === 'coupe' ? COUPE_COLOURS : ['navy']).map((n) => ({ name: n, body: [0, 12], looks: [[0, 12]] })) }
}
const lifeIndex = JSON.parse(readFileSync(join(lifeDir, 'index.json'), 'utf8'))
delete lifeIndex.transit
const serve = async (url) => {
  const s = String(url)
  if (s.endsWith('life/index.json')) return new Response(JSON.stringify(lifeIndex), { status: 200 })
  const m = s.match(/life\/(\d[\d._]*\.json)$/)
  if (m) { const sq = JSON.parse(readFileSync(join(lifeDir, m[1]), 'utf8')); sq.walk = []; sq.park = []; sq.heads = []; return new Response(JSON.stringify(sq), { status: 200 }) }
  if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'coupe', kind: 'car' }, { id: 'saloon', kind: 'car' }, { id: 'suv', kind: 'car' }] }), { status: 200 })
  if (s.endsWith('cars/coupe.json')) return new Response(JSON.stringify({ ...model('car', 'sports coupe'), variants: COUPE_COLOURS.map((n) => ({ name: n, body: [0, 12], looks: [[0, 12]] })) }), { status: 200 })
  if (s.endsWith('cars/saloon.json') || s.endsWith('cars/suv.json')) return new Response(JSON.stringify(model('car', 'grey car')), { status: 200 })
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
let onHeld = 0, made = 0
run(60, () => { onHeld = Math.max(onHeld, civil(held)); made = Math.max(made, st.snapshot(view.eye[0], view.eye[2], 30000).filter((c) => c.kind === 'traffic').length) })
check(onHeld === 0, `none of the street's own cars on a held road for a minute (most at once: ${onHeld})`)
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

done()

function done() {
  console.log(failures.length ? `\nracing-traffic: ${failures.length} failed` : '\nracing-traffic: all passed')
  process.exit(failures.length ? 1 : 0)
}
