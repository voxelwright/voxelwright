// A race's rivals live from the grid to the finish (#704). The lead saw four rivals become two within a minute while the
// player stayed by the grid: the street lets its traffic go once it is 325 m from the eye (`TRAFFIC_RETIRE`), and the
// rivals were nothing but street cars. Here the real street (street.ts `street()`, on the pilot squares and their
// junction graph, as test/street-macro.mjs mounts it) runs a race made on those roads with the real feature
// (features/racing.ts), the eye parked on the grid the whole time:
//   1. the grid: the player and four rivals on the street's grid, every rival a street car in its own colour, none in
//      the player's (the coupe's own red);
//   2. the hold: from the countdown to GO none of the street's own cars is on the roads held for the grid, and they
//      are let go at GO;
//   3. the race: for two minutes with the eye on the grid every rival stays in the race, keeps taking gates and
//      finishes, though the street lets each go as it leaves the eye's reach;
//   4. a restart puts every rival back on the grid as a street car.
// Section 3 is the check that fails on #714's head (rivals stop at the first gate past the street's reach).
//
//   node ../kits/test/racing-rivals.mjs
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { racingFeature, CELLS_PER_M, RIVALS } from '../../engine/page/features/racing.ts'
import { emptyFrame } from '../../engine/page/feature-registry.ts'
import { JunctionRouter, readJunctionGraph } from '../../engine/page/junction-graph.ts'
import { parseCourses } from '../../engine/page/racing/courses.ts'
import { buildRaceConfig, menuCourses } from '../../engine/page/racing/race-menu.ts'
import { lifeSquareBox, street } from '../open-world/street/index.ts'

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
  land: { ground_at: () => 40, feet_at: () => 41, world_kind: (_x, y) => (y < 41 ? 6 : 0), top_at: () => 6 },
  hour: () => 12, rain: () => 0, clock: () => clock, shocks: [], bodies: () => [], feet: () => null,
  pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
  alive: { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
  hud: { cue: () => ({ remove() {} }), notice() {} },
  input: { held: () => false, always: () => () => {}, push: () => () => {} },
  junctions,
})
const box = lifeSquareBox('551.7_4183.5')
const view = { eye: [(box[0] + box[2]) / 2, 80, (box[1] + box[3]) / 2], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.9 }
const step = (dt = 0.05) => { clock += dt; st.frame(dt, view) }
// Until every pilot square is in and its roads are all held (the same roads every run, so the same course).
for (let i = 0, was = -1, same = 0; i < 400 && (st.squares < 6 || !st.ready || same < 20); i++) {
  step(); await new Promise((r) => setTimeout(r, 10))
  const n = st.roads(view.eye[0], view.eye[2], 30000).length
  same = n === was ? same + 1 : 0; was = n
}
await st.macro.load()
const router = st.macro.router
check(!!router, `the street holds the pilot squares (${st.squares}) and its junction graph`)

// ── A sprint on the pilot's roads: from a road near the middle, gates at junctions about 350 m apart along a racer's
// route of 1.5 to 2.5 km. ──
const g = router.graph
const route = new Int32Array(4096)
let course = null
const stats = { grid: 0, goal: 0, gates: 0 }
for (let tries = 0, seed = 0x5eed; tries < 40000 && !course; tries++) {
  seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
  const e = seed % g.edgeCount
  if (!router.inCore(e) || g.edgeLen[e] < 600) continue
  router.pointAt(e, 0.75)
  const sx = router.nearX, sz = router.nearZ
  if (Math.hypot(sx - view.eye[0], sz - view.eye[2]) > 2000) continue
  const dx = g.endDirX[e], dz = g.endDirZ[e]
  const there = st.racerGrid?.([sx, sz], Math.atan2(dz, dx), 1 + RIVALS)
  if (st.racerGrid && (!there || there.slots.length < 1 + RIVALS || there.against)) { stats.grid++; continue }
  // A goal 1.5 to 2.5 km of racing on.
  let goal = -1, n = -1
  for (let k = 0; k < 40 && goal < 0; k++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    const to = seed % g.nodeCount
    const m = router.route(-1, to, 'racer', route, e)
    if (m < 4) continue
    let len = 0
    for (let i = 0; i < m; i++) len += g.edgeLen[route[i]] / 10
    if (len > 1500 && len < 2500) { goal = to; n = m }
  }
  if (goal < 0) { stats.goal++; continue }
  const gates = []
  let since = 0, last = [sx / 10, sz / 10]
  for (let i = 0; i < n; i++) {
    since += g.edgeLen[route[i]] / 10
    // Halfway along the edge, as a course's gates stand on a road rather than in a junction.
    router.pointAt(route[i], 0.5)
    const at = [router.nearX / 10, router.nearZ / 10]
    if ((since >= 350 || i === n - 1) && Math.hypot(at[0] - last[0], at[1] - last[1]) > 80) { gates.push(at); since = 0; last = at }
  }
  if (gates.length < 3) { stats.gates++; continue }
  const road = (p) => ({ name: 'Pilot road', highway: 'residential', tunnel: false, segment: [[p[0] - 3, p[1]], [p[0] + 3, p[1]]] })
  const gate = (p, i) => ({ id: `gate-${i}`, label: `Gate ${i}`, at: p, radiusM: 14, road: road(p) })
  course = {
    id: 'pilot-sprint', rev: 1, name: 'Pilot Sprint', mode: 'sprint', laps: 1, blurb: 'Across the pilot squares.',
    start: { at: [sx / 10, sz / 10], headingDeg: (Math.atan2(dx, -dz) * 180) / Math.PI, road: road([sx / 10, sz / 10]) },
    checkpoints: gates.slice(0, -1).map(gate), finish: gate(gates.at(-1), gates.length - 1), shortcuts: [],
  }
}
check(!!course, `a sprint on the pilot's roads (${course ? `${course.checkpoints.length + 1} gates` : `none found: ${JSON.stringify(stats)}`})`)
if (!course) done()
const raw = { schema: 'voxelwright.sf-courses/1', frame: '10n4250', release: '0'.repeat(64), courses: [course] }
const doc = parseCourses(raw)

// ── The page, as the feature sees it: the player's car on the grid, never moving; the eye on it ──
const page = { car: null }
const init = {
  courses: async () => raw, mount: {}, ground: () => 4,
  car: () => page.car,
  grid: async (xM, zM, heading) => {
    page.car = { x: xM * CELLS_PER_M, y: 41, z: zM * CELLS_PER_M, yaw: heading, kmh: 0, rpm: 0, drifting: false }
    view.eye = [page.car.x, 60, page.car.z]
    view.forward = [Math.sin(heading), 0, -Math.cos(heading)]
    for (let i = 0; i < 10; i++) step(0.05)
    return true
  },
  drive: { hold: false, boost: null, keep: false }, wrecked: () => false, reset: async () => true, mend: () => {}, throttle: () => false, nitroKey: () => false,
  look: () => () => {}, modal: () => {}, shared: () => false, street: () => st, notice: () => {}, storage: null,
  ui: { menu: () => ({ isOpen: false, open() {}, close() {}, handleKey: () => false, destroy() {} }), hud: () => ({ update() {}, finish() {}, handleKey: () => false, destroy() {} }) },
}
const frame = emptyFrame()
const tick = (dt) => { step(dt); frame.dt = dt; frame.worldRate = 1; racingFeature.onTick(dt, frame) }
racingFeature.init(init, { frame, perf: null })
const config = buildRaceConfig({ course: 'pilot-sprint', police: 'off' }, menuCourses(doc))
const started = racingFeature.start(config)
for (let i = 0; i < 400 && racingFeature.state !== 'countdown' && racingFeature.state !== 'idle'; i++) { step(0.05); await new Promise((r) => setTimeout(r, 5)) }
check(await started && racingFeature.state === 'countdown', 'the race is on the grid, counting down')

const rivalIds = () => racingFeature.race.standings().filter((s) => s.racerId.startsWith('rival-')).map((s) => s.racerId)

console.log('1. the grid')
{
  const onGrid = st.snapshot(view.eye[0], view.eye[2], 1000).filter((c) => c.racer)
  const colours = onGrid.map((c) => c.name)
  check(racingFeature.rivals === RIVALS && rivalIds().length === RIVALS, `four rivals in the race (${racingFeature.rivals})`)
  check(onGrid.length === RIVALS && new Set(colours).size === RIVALS && colours.every((n) => n !== 'sports coupe'), `each a street car on the grid in its own colour, none the coupe's own (the player's) red: ${colours.join(', ')}`)
}

console.log('2. the hold')
if (!st.holdGrid) {
  check(false, 'the street holds no grid (holdGrid): its traffic drives across it')
  for (let i = 0; i < 200 && racingFeature.state === 'countdown'; i++) tick(1 / 20)
} else {
  const held = new Set()
  // The held roads are the street's answer to the race's hold: ask the street again by the grid it made.
  const grid = st.racerGrid([course.start.at[0] * 10, course.start.at[1] * 10], Math.atan2(-Math.cos((course.start.headingDeg * Math.PI) / 180), Math.sin((course.start.headingDeg * Math.PI) / 180)), 1 + RIVALS)
  const keys = st.holdGrid({ slots: grid.slots, against: grid.against, ahead: 1000 })
  for (const k of keys) held.add(k)
  let on = 0, frames = 0, strayed = 0
  const slots = racingFeature.grid.slots.slice(1)
  while (racingFeature.state === 'countdown' && frames < 200) {
    tick(1 / 20); frames++
    for (const c of st.snapshot(view.eye[0], view.eye[2], 3000)) {
      if (held.has(c.road) && !c.racer && !c.emergency) on++
      // (Every rival's car stays on its slot until GO: within 1 m of one.)
      if (c.racer && !slots.some((g) => Math.hypot(g.x - c.x, g.z - c.z) <= 10)) strayed++
    }
  }
  check(strayed === 0, `every rival stays on its grid slot through the countdown (${strayed} car-frames off one)`)
  check(keys.length >= 2 && on === 0, `from the countdown to GO none of the street's cars is on the ${keys.length} roads held for the grid (${on} car-frames)`)
  check(racingFeature.state === 'racing', 'GO')
  tick(1 / 20)
  check(st.holdGrid(null).length === 0, 'GO lets the street\'s traffic back')
}

console.log('3. two minutes with the eye on the grid')
{
  let least = RIVALS, onStreetLeast = RIVALS, frames = 0
  const best = new Map()
  for (; frames < 20 * 150 && racingFeature.state === 'racing'; frames++) {
    tick(1 / 20)
    least = Math.min(least, racingFeature.rivals)
    onStreetLeast = Math.min(onStreetLeast, racingFeature.rivalsOnStreet ?? racingFeature.rivals)
    for (const s of racingFeature.race.standings()) best.set(s.racerId, Math.max(best.get(s.racerId) ?? 0, s.taken))
    if (rivalIds().every((id) => racingFeature.race.standings().find((s) => s.racerId === id)?.finished)) break
  }
  const gates = course.checkpoints.length + 1
  const taken = rivalIds().map((id) => best.get(id) ?? 0)
  const finished = racingFeature.race.standings().filter((s) => s.racerId.startsWith('rival-') && s.finished).length
  check(least === RIVALS, `all four rivals stay in the race the whole time (fewest ${least}; ${onStreetLeast} the fewest on the street at once)`)
  check(taken.every((n) => n === gates) && finished === RIVALS, `every rival takes all ${gates} gates and finishes (${taken.join(', ')}; ${finished} finished in ${(frames / 20).toFixed(0)} s)`)
}

console.log('4. a restart')
{
  // (While racing R puts the player's car back on the course, #704; a restart is the finish card's R or the countdown's.)
  if (racingFeature.state === 'racing') racingFeature.race.restart()
  else racingFeature.key({ code: 'KeyR' })
  for (let i = 0; i < 60; i++) { tick(1 / 20); await new Promise((r) => setTimeout(r, 1)) }
  const onGrid = st.snapshot(view.eye[0], view.eye[2], 1000).filter((c) => c.racer)
  check(racingFeature.state === 'countdown' && racingFeature.rivals === RIVALS && onGrid.length === RIVALS, `a restart: the countdown again, every rival back on the grid as a street car (${onGrid.length})`)
  racingFeature.end()
  check((st.holdGrid?.(null).length ?? 0) === 0 && racingFeature.rivals === 0, 'end: no rivals, nothing held')
}
done()

function done() {
  if (failures.length) { console.error(`\nracing-rivals: ${failures.length} failed`); process.exit(1) }
  console.log('\nracing-rivals: ok')
  process.exit(0)
}
