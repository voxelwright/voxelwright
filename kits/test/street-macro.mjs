// Street life streaming ahead of a fast eye (#651) and city routes handed to street traffic (#670).
// Proves:
//   1. Street-life squares are measured from the nearer of the eye and the stream centre ahead (bay.ts `streamCentre`):
//      a 150 mph car on a phone, tablet and desktop budget never evicts the square holding the centre ahead, never
//      evicts a square it then loads again, and holds each square before it drives into it. A parked eye loads and
//      evicts exactly as the old eye-only rule did.
//   2. The handoff's road is taken when it is held, starts where the car's road ends, is open and not cratered, even
//      when it is not in that road's own next-road list (an escape); anything else goes back to the local chooser.
//   3. On the pilot squares' real roads, `StreetMacro` follows a city route to its goal, takes an escape road, and
//      replans round a crater on the next road.
//   4. Rain, street craters and congested roads reach the router (and leave it again), congestion at most 4 times a
//      second, and the per-frame feed and handoff allocate nothing once warm (a 1 MB nursery sees no scavenge).
//   5. Wired into `street()`: a police car from `spawnEmergency` routed with `macro.route` turns where its route says;
//      a null or failing junction loader leaves routing off without a console error.
//
//   node kits/test/street-macro.mjs
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PerformanceObserver } from 'node:perf_hooks'
import { BUDGETS, streamCentre } from '../../engine/page/bay.ts'
import { JunctionRouter, loadJunctionGraph, readJunctionGraph } from '../../engine/page/junction-graph.ts'
import { createDetourCache } from '../../engine/page/traffic-ai.ts'
import {
  StreetMacro, acceptMacroRoad, farSquaresToEvict, lifeSquareBox, street, streamSquareDistance, streetSquaresToEvict,
  streetSquaresToLoad,
} from '../open-world/street/index.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}
const ROOT = new URL('../../', import.meta.url).pathname

// ── The pilot squares' junction graph and roads (as engine/test/junction-graph.mjs --pilot builds them) ──
const graphs = join(ROOT, 'engine/sf/pilot-graph')
const exporter = join(ROOT, 'engine/bay/junction_graph.py')
const tag = createHash('sha256').update(graphs).update(readFileSync(exporter)).digest('hex').slice(0, 16)
const cacheDir = join(tmpdir(), 'voxelwright-junctions')
mkdirSync(cacheDir, { recursive: true })
const vjg = join(cacheDir, `${tag}.vjg`)
if (!existsSync(vjg)) execFileSync('python3', [exporter, graphs, vjg], { encoding: 'utf8' })
const vjgBytes = new Uint8Array(readFileSync(vjg))
const lifeDir = join(ROOT, 'engine/sf/pilot-life')
const loadRoads = () => {
  const roads = new Map()
  for (const f of readdirSync(lifeDir)) {
    if (!/^\d.*\.json$/.test(f)) continue
    for (const r of JSON.parse(readFileSync(join(lifeDir, f), 'utf8')).roads ?? []) {
      const [way, a, b, lanes, flags, next] = r
      const pts = r.slice(7)
      let len = 0
      for (let i = 2; i < pts.length; i += 2) len += Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1])
      const nextKeys = []
      for (let i = 0; i < next.length; i += 2) nextKeys.push(`${next[i]}/${b}/${next[i + 1]}`)
      roads.set(`${way}/${a}/${b}`, { key: `${way}/${a}/${b}`, way, a, b, lanes, flags, next: nextKeys, cls: flags >> 4, wired: (flags & 8) !== 0, blocked: false, len, mx: pts[0], mz: pts[1], open: null })
    }
  }
  return roads
}

// ── Allocation probe (section 4 runs it in a child with a 1 MB nursery) ──
if (process.argv.includes('--alloc-probe')) {
  const roads = loadRoads()
  const graph = { getRoad: (k) => roads.get(k), isOpen: (r) => r.open !== false }
  const congested = new Set()
  const router = new JunctionRouter(readJunctionGraph(vjgBytes))
  const macro = new StreetMacro(router, graph, congested, createDetourCache())
  const g = router.graph
  // A junction road with a routed car on it, a steady crater list and congested roads.
  let road = null, edge = -1
  for (const r of roads.values()) {
    const j = router.junctionOf(r.b)
    if (j < 0) continue
    for (const k of r.next) { const n = roads.get(k), f = n ? router.leavingEdge(j, n.way, n.b) : -1; if (f >= 0) { road = r; edge = f; break } }
    if (road) break
  }
  const car = macro.plan(undefined, 1, road, 0, 0, 'interceptor', 0) ?? { rival: { route: new Int32Array(8), length: 0, index: 0, replan: false, goal: -1, edge: -1, readyAt: 0, replans: 0, shortcutReplans: 0, line: 0, id: 1, seed: 1 }, archetype: 'interceptor', arrived: false }
  car.rival.goal = g.edgeTo[edge]; car.rival.route[0] = edge; car.rival.length = 1
  const craters = []
  for (let i = 0; i < 6; i++) { router.pointAt((i * 37) % g.edgeCount, 0.5); craters.push({ x: router.nearX, z: router.nearZ, r: 30 }) }
  let n = 0
  for (const k of roads.keys()) { if (n++ % 50 === 0) congested.add(k); if (congested.size >= 12) break }
  let ticks = 0, handoffs = 0
  const work = (rounds, count) => {
    for (let i = 0; i < rounds; i++) {
      macro.tick(i * 16, (i % 100) / 100, craters)
      car.rival.index = 0; car.rival.replan = false; car.arrived = false; car.rival.edge = -1
      if (macro.next(car, road, i * 16, 'car', '') && count) handoffs++
      if (count) ticks++
    }
  }
  work(4000, false)
  const gcs = []
  const observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) gcs.push(e.startTime) })
  observer.observe({ entryTypes: ['gc'] })
  await new Promise((r) => setTimeout(r, 20))
  const t0 = performance.now()
  work(20000, true)
  const t1 = performance.now()
  await new Promise((r) => setTimeout(r, 50))
  observer.disconnect()
  console.log(JSON.stringify({ ticks, handoffs, gcs: gcs.filter((t) => t >= t0 && t <= t1).length }))
  process.exit(0)
}

// ── 1. Streaming ahead of a fast eye ──
console.log('1. Street-life squares stream ahead of a 150 mph eye')
{
  // A 40 x 40 km grid of squares named as sf/life.py names them.
  const names = []
  for (let i = 0; i < 40; i++) for (let j = 0; j < 40; j++) names.push(`${(530.7 + i).toFixed(1)}_${(4165.5 + j).toFixed(1)}`)
  const contains = (name, x, z) => { const b = lifeSquareBox(name); return x >= b[0] && x <= b[2] && z >= b[1] && z <= b[3] }
  const MPH150 = 67 * 10 // cells a second
  // Drive the eye along a path, streaming as street.ts does every 150 ms (loads land 1 s after they are asked).
  const drive = (tier, path) => {
    const budget = BUDGETS[tier]
    const held = new Set(), asked = new Map(), evicted = new Map()
    let aheadEvicted = 0, wantedEvicted = 0, thrash = 0, unheldEntries = 0, maxHeld = 0, prevSquare = ''
    const start = lifeSquareBox(names[20 * 40 + 20])
    let x = (start[0] + start[2]) / 2, z = (start[1] + start[3]) / 2
    for (let t = 0; t < path.length; t++) {
      const [vx, vz] = path[t]
      x += vx * 0.15; z += vz * 0.15
      for (const [name, at] of asked) if (t >= at) { held.add(name); asked.delete(name) }
      const c = streamCentre(x, z, vx, vz, tier)
      for (const name of streetSquaresToEvict(held, x, z, c.x, c.z, budget)) {
        if (contains(name, c.x, c.z)) aheadEvicted++
        if (streamSquareDistance(lifeSquareBox(name), x, z, c.x, c.z) <= budget.streetRadius) wantedEvicted++
        held.delete(name); evicted.set(name, t)
      }
      const want = streetSquaresToLoad(names, (n) => held.has(n) || asked.has(n), x, z, c.x, c.z, budget)
      for (const { name } of want.slice(0, Math.max(0, 3 - asked.size))) {
        // Asked again within 3 s of being let go: load and evict fighting.
        if (evicted.has(name) && t - evicted.get(name) < 20) thrash++
        asked.set(name, t + 7)
      }
      maxHeld = Math.max(maxHeld, held.size)
      const here = names.find((n) => contains(n, x, z)) ?? ''
      if (here !== prevSquare && t > 30 && !held.has(here)) unheldEntries++
      prevSquare = here
    }
    return { aheadEvicted, wantedEvicted, thrash, unheldEntries, maxHeld }
  }
  const straight = (dx, dz, n = 600) => Array.from({ length: n }, () => [dx * MPH150, dz * MPH150])
  const s2 = Math.SQRT1_2
  const paths = {
    east: straight(1, 0),
    diagonal: straight(s2, s2),
    'back and forth': [...straight(1, 0, 150), ...straight(-1, 0, 150), ...straight(0, 1, 150), ...straight(0, -1, 150)],
    circling: Array.from({ length: 600 }, (_, t) => [Math.cos(t / 60) * MPH150, Math.sin(t / 60) * MPH150]),
  }
  for (const tier of ['phone', 'tablet', 'desktop']) {
    for (const [what, path] of Object.entries(paths)) {
      const r = drive(tier, path)
      const capped = Number.isFinite(BUDGETS[tier].maxStreetSquares)
      check(r.aheadEvicted === 0 && r.wantedEvicted === 0 && r.thrash === 0 && r.unheldEntries === 0,
        `${tier}, ${what} at 150 mph: square ahead evicted ${r.aheadEvicted}x, inside the load radius evicted ${r.wantedEvicted}x, asked again within 3 s of eviction ${r.thrash}x, entered before held ${r.unheldEntries}x (held at most ${r.maxHeld}${capped ? `, cap ${BUDGETS[tier].maxStreetSquares}` : ''})`)
    }
  }
  // Standing still the centre is the eye: the same squares load and the same are evicted as by the old rule.
  let seed = 0x51ee7
  const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296 }
  let same = 0, cases = 0
  for (const tier of ['phone', 'tablet', 'xr']) {
    const budget = BUDGETS[tier]
    for (let k = 0; k < 400; k++) {
      const b = lifeSquareBox(names[Math.floor(rnd() * names.length)])
      const x = b[0] + rnd() * 10000, z = b[1] + rnd() * 10000
      const held = names.filter(() => rnd() < 0.02).concat(names.filter((n) => streamSquareDistance(lifeSquareBox(n), x, z, x, z) < budget.streetRadius + 3000 && rnd() < 0.7))
      const old = farSquaresToEvict(held.map((name) => {
        const [x0, z0, x1, z1] = lifeSquareBox(name)
        return { name, d: Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(z0 - z, 0, z - z1)) }
      }), { cap: budget.maxStreetSquares, keepMargin: budget.streetRadius + 1500, minEvictDist: 3600 + 500 })
      const now = streetSquaresToEvict(held, x, z, x, z, budget)
      const oldLoad = names.filter((n) => !held.includes(n)).filter((n) => { const [x0, z0, x1, z1] = lifeSquareBox(n); return Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(z0 - z, 0, z - z1)) <= budget.streetRadius })
      const nowLoad = streetSquaresToLoad(names, (n) => held.includes(n), x, z, x, z, budget).map((s) => s.name)
      cases++
      if (JSON.stringify(old.sort()) === JSON.stringify(now.sort()) && JSON.stringify(oldLoad.sort()) === JSON.stringify(nowLoad.sort())) same++
    }
  }
  check(same === cases, `a parked eye loads and evicts as the eye-only rule did (${same}/${cases} random places on phone, tablet and xr budgets)`)
}

// ── 2. The escape rule ──
console.log('2. Which handed-off road local driving takes')
{
  const mk = (key, a, b, extra = {}) => ({ key, way: Number(key.split('/')[0]), a, b, lanes: 1, flags: 0, next: [], cls: 2, wired: false, blocked: false, len: 100, mx: 0, mz: 0, open: null, ...extra })
  const roads = new Map()
  const here = mk('1/10/20', 10, 20, { next: ['2/20/30'] })
  for (const r of [here, mk('2/20/30', 20, 30), mk('3/20/40', 20, 40), mk('4/50/60', 50, 60), mk('5/20/70', 20, 70, { open: false }), mk('6/20/80', 20, 80, { blocked: true }), mk('1/20/10', 20, 10)]) roads.set(r.key, r)
  const graph = { getRoad: (k) => roads.get(k), isOpen: (r) => r.open !== false }
  check(acceptMacroRoad(graph, here, '2/20/30')?.key === '2/20/30', 'a road in the next-road list is taken')
  check(acceptMacroRoad(graph, here, '3/20/40')?.key === '3/20/40', 'an escape road (not in the list, from the same junction) is taken')
  check(acceptMacroRoad(graph, here, '1/20/10')?.key === '1/20/10', 'turning round at an escape is taken')
  check(acceptMacroRoad(graph, here, '9/20/99') === null, 'a road not streamed here goes to the local chooser')
  check(acceptMacroRoad(graph, here, '4/50/60') === null, 'a road starting at another node goes to the local chooser')
  check(acceptMacroRoad(graph, here, '5/20/70') === null, 'a closed road (an unexcavated tunnel) goes to the local chooser')
  check(acceptMacroRoad(graph, here, '6/20/80') === null, 'a cratered road goes to the local chooser')
  check(acceptMacroRoad(graph, here, null) === null, 'no road goes to the local chooser')
}

// ── 3 & 4. StreetMacro on the pilot roads ──
const roads = loadRoads()
const graph = { getRoad: (k) => roads.get(k), isOpen: (r) => r.open !== false }
const congested = new Set()
const router = new JunctionRouter(readJunctionGraph(vjgBytes))
const g = router.graph
const macro = new StreetMacro(router, graph, congested, createDetourCache())
let seed = 0x5eed
const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296 }
const coreEdges = []
for (let e = 0; e < g.edgeCount; e++) if (router.inCore(e) && roads.has(router.entryKey(e))) coreEdges.push(e)

console.log('3. City routes followed on the pilot roads')
{
  // Drive road by road from a streamed road on one edge to the junction at the end of another.
  const run = (car, road, goal, onRoad) => {
    for (let steps = 0; steps < 4000; steps++) {
      if (router.junctionOf(road.b) === goal || car.arrived) return { ok: true }
      onRoad?.(road)
      let n = macro.next(car, road, steps * 1000, 'car', '')
      if (!n && router.junctionOf(road.b) < 0) n = roads.get(road.next.find((k) => { const r = roads.get(k); return r && !(r.way === road.way && r.b === road.a) }) ?? '')
      if (!n) {
        const edge = car.rival.index < car.rival.length ? car.rival.route[car.rival.index] : -1
        const j = router.junctionOf(road.b)
        // Off the pilot's roads: the route's next road, or every road on from here, is in a square not held.
        const frontier = (edge >= 0 && !roads.has(router.entryKey(edge))) || (road.next.length > 0 && road.next.every((k) => !roads.has(k)))
        return { ok: false, frontier, at: road.key, edge: j >= 0 ? router.arrivingEdge(j, road.way, road.a) : -1 }
      }
      road = n
    }
    return { ok: false, at: 'too many steps' }
  }
  let trials = 0, arrived = 0, frontier = 0
  for (let k = 0; k < 400 && trials < 40; k++) {
    const a = coreEdges[Math.floor(rnd() * coreEdges.length)], b = coreEdges[Math.floor(rnd() * coreEdges.length)]
    const start = roads.get(router.entryKey(a))
    router.pointAt(b, 0.9)
    const car = macro.plan(undefined, k, start, router.nearX, router.nearZ, 'commuter', 0)
    if (!car || car.rival.length < 4) continue
    trials++
    const res = run(car, start, car.rival.goal)
    if (res.ok) arrived++
    else if (res.frontier) frontier++
    else console.log(`    ${JSON.stringify(res)}`)
  }
  check(trials >= 25 && arrived + frontier === trials && arrived >= trials * 0.6, `routed cars reach their goal junction on streamed roads (${arrived}/${trials}; ${frontier} left the pilot's roads)`)

  // The street asks for the road after a junction as a car crosses into it, and may then refuse that step: the body in the way
  // is still there. Taken back, the plan is what it was, also where the question made it plan anew.
  let asked = 0, same = 0
  for (let k = 0; k < 400 && asked < 40; k++) {
    const a = coreEdges[Math.floor(rnd() * coreEdges.length)], b = coreEdges[Math.floor(rnd() * coreEdges.length)]
    let road = roads.get(router.entryKey(a))
    router.pointAt(b, 0.9)
    const car = macro.plan(undefined, k, road, router.nearX, router.nearZ, 'commuter', 0)
    if (!car || car.rival.length < 4) continue
    while (road && router.junctionOf(road.b) < 0) road = macro.next(car, road, 5000, 'car', '')
    if (!road) continue
    asked++
    if (asked % 2) macro.detoured(car)
    const state = () => JSON.stringify([car.arrived, { ...car.rival, route: [...car.rival.route] }])
    const before = state()
    macro.keep(car)
    const first = macro.next(car, road, 9000, 'car', '')?.key, moved = state() !== before
    macro.undo(car)
    if (moved && state() === before && macro.next(car, road, 9000, 'car', '')?.key === first) same++
  }
  check(asked >= 25 && same === asked, `a step the street refuses is taken back: the plan is as it was and gives the same road again (${same}/${asked})`)

  // An escape: the route's next road is not in the arriving road's own list (here: dropped from it).
  let escaped = 0, closedFallback = 0, blockedDetour = 0, tried = 0
  for (const r of roads.values()) {
    if (tried >= 20) break
    const j = router.junctionOf(r.b)
    if (j < 0 || r.next.length < 2) continue
    const here = router.arrivingEdge(j, r.way, r.a)
    const f = router.leavingEdge(j, roads.get(r.next[0])?.way ?? -1, roads.get(r.next[0])?.b ?? -1)
    if (here < 0 || f < 0) continue
    tried++
    const key = router.entryKey(f)
    const lacking = { ...r, next: r.next.filter((k) => k !== key) }
    const car = { rival: { id: 1, seed: 1, route: new Int32Array(16), length: 1, index: 0, replan: false, goal: g.edgeTo[f], line: -1, edge: here, readyAt: 0, replans: 0, shortcutReplans: 0 }, archetype: 'commuter', arrived: false }
    car.rival.route[0] = f
    const before = macro.stats.escapes
    if (macro.next(car, lacking, 0, 'car', '')?.key === key && macro.stats.escapes === before + 1) escaped++
    // The same road closed or cratered: not taken; the car is asked to replan.
    const target = roads.get(key)
    target.open = false
    Object.assign(car.rival, { length: 1, index: 0, replan: false, edge: here, readyAt: 1e9 })
    car.rival.route[0] = f
    if (macro.next(car, lacking, 0, 'car', '')?.key !== key && car.rival.replan) closedFallback++
    target.open = null
    target.blocked = true; congested.add(key)
    Object.assign(car.rival, { length: 1, index: 0, replan: false, edge: here, readyAt: 1e9 })
    car.rival.route[0] = f
    const n = macro.next(car, r, 0, 'car', '')
    if (n?.key !== key && car.rival.replan) blockedDetour++
    target.blocked = false; congested.delete(key)
  }
  check(tried >= 10 && escaped === tried, `a route's road missing from the street's next-road list is taken as an escape (${escaped}/${tried})`)
  check(closedFallback === tried && blockedDetour === tried, `a closed or cratered route road is not taken and the route is marked for a replan (${closedFallback}/${tried} closed, ${blockedDetour}/${tried} cratered)`)

  // A crater on the route's middle road: the car detours locally, replans and still arrives without entering it.
  let cratered = 0, avoided = 0, trulyCut = 0
  // Dijkstra with the same closures: a car stranded where it finds no way on either was cut off by the crater itself.
  const truth = new JunctionRouter(g, { landmarks: 0, prepare: [] })
  truth.weight = 0
  truth.escalateAfter = 0
  const truthOut = new Int32Array(4096)
  for (let k = 0; k < 600 && cratered < 15; k++) {
    const a = coreEdges[Math.floor(rnd() * coreEdges.length)], b = coreEdges[Math.floor(rnd() * coreEdges.length)]
    const start = roads.get(router.entryKey(a))
    router.pointAt(b, 0.9)
    const car = macro.plan(undefined, k, start, router.nearX, router.nearZ, 'commuter', 0)
    if (!car || car.rival.length < 6) continue
    const mid = car.rival.route[car.rival.length >> 1], craterKey = router.entryKey(mid)
    const hole = roads.get(craterKey)
    if (!hole) continue
    // As street.ts does: the road under the crater is blocked locally, and the crater reaches the router by `tick`.
    router.pointAt(mid, 0.02)
    const crater = { x: router.nearX, z: router.nearZ, r: 10 }
    hole.blocked = true; congested.add(craterKey)
    macro.tick(0, 0, [crater])
    let entered = false
    const res = run(car, start, car.rival.goal, (road) => { if (road.key === craterKey) entered = true })
    if (!res.frontier) {
      cratered++
      if (res.ok && !entered) avoided++
      else if (!res.ok && res.edge >= 0 && (truth.blocked.set(router.blocked), truth.route(-1, car.rival.goal, 'commuter', truthOut, res.edge) < 0)) { avoided++; trulyCut++ }
      else console.log(`    crater case: ${JSON.stringify({ ...res, entered })}`)
    }
    hole.blocked = false; congested.delete(craterKey)
    macro.tick(0, 0, [])
  }
  check(cratered >= 8 && avoided === cratered && avoided - trulyCut >= 8, `a crater on the next road is detoured round, replanned and the goal still reached (${avoided - trulyCut}/${cratered}; ${trulyCut} with no way round by Dijkstra either; ${macro.stats.replans} replans)`)
}

console.log('4. Live costs reach the router')
{
  const e = coreEdges[17]
  router.pointAt(e, 0.5)
  const crater = { x: router.nearX, z: router.nearZ, r: 20 }
  macro.tick(10_000, 0.6, [crater])
  check(router.rain === 0.6, `rain reaches the router (${router.rain})`)
  check(router.blocked[e] > 0 && macro.stats.craters === 1, `a street crater closes its edge (${router.blocked[e]} closures, ${macro.stats.craters} crater)`)
  const other = { x: crater.x + 5, z: crater.z, r: 20 }
  macro.tick(10_016, 0.6, [crater, other])
  macro.tick(10_032, 0.6, [other])
  check(router.blocked[e] > 0 && macro.stats.craters === 1, 'a crater that goes (evicted with its square) leaves the others')
  macro.tick(10_048, 0, [])
  let open = true
  for (let k = 0; k < g.edgeCount; k++) if (router.blocked[k] || router.rubble[k] > 1e-3) { open = false; break }
  check(open && macro.stats.craters === 0, 'with the crater list cleared (a reset) every edge is open and free of rubble again')

  // A road inside an edge (not its first) congested: its edge is congested; cleared, it is free again.
  let inner = null, edge = -1
  for (const ce of coreEdges) {
    const first = roads.get(router.entryKey(ce))
    if (!first || router.junctionOf(first.b) >= 0) continue
    const on = first.next.map((k) => roads.get(k)).find((r) => r && !(r.way === first.way && r.b === first.a))
    if (on) { inner = on; edge = ce; break }
  }
  congested.add(inner.key)
  macro.tick(20_000, 0, [])
  const c1 = router.congestion[edge]
  congested.delete(inner.key)
  macro.tick(20_100, 0, [])
  const c2 = router.congestion[edge]
  macro.tick(20_300, 0, [])
  const c3 = router.congestion[edge]
  check(c1 >= 0.5 && c1 <= 1 && macro.stats.congestedEdges === 0, `a congested road congests its edge (${c1.toFixed(2)}) and clears with it`)
  check(c2 === c1 && c3 === 0, `congestion is folded in at most every 250 ms (${c2.toFixed(2)} at +100 ms, ${c3} at +300 ms)`)

  const args = ['--max-semi-space-size=1', new URL(import.meta.url).pathname, '--alloc-probe']
  const child = spawnSync(process.execPath, args, { encoding: 'utf8', env: process.env, timeout: 300000 })
  let probe = null
  try { probe = JSON.parse(child.stdout.trim().split('\n').at(-1) ?? '') } catch { console.error(child.stdout, child.stderr) }
  check(!!probe && probe.gcs === 0 && probe.handoffs > 0, probe ? `${probe.ticks} frames of live costs and ${probe.handoffs} handoffs: ${probe.gcs} collections of a 1 MB nursery` : 'allocation probe ran')
}

// ── 5. Wired into street() ──
console.log('5. City routing in street()')
{
  // One run of one colour (varint count, palette index), as kits/test/traffic-dead-end.mjs mocks a kept car.
  const runs = (n) => { const bytes = []; let v = n; do { let b = v & 127; v >>>= 7; if (v) b |= 128; bytes.push(b) } while (v); bytes.push(0); return Buffer.from(bytes).toString('base64') }
  const model = (kind) => {
    const r = runs(44 * 15 * 18)
    return { name: `grey ${kind}`, kind, size: [44, 15, 18], body: { palette: [0, 12], runs: r }, motor: { front: 0, power: 100, top: 180, grip: 1, steer: 0.5, feet: [] }, looks: [{ size: [44, 15, 18], per: 1, low: [0, 0, 0], palette: [0, 12], runs: r }], variants: [{ name: 'navy', body: [0, 12], looks: [[0, 12]] }], sculpted: { base: 'x' } }
  }
  const lifeIndex = JSON.parse(readFileSync(join(lifeDir, 'index.json'), 'utf8'))
  delete lifeIndex.transit
  const serve = async (url) => {
    const s = String(url)
    if (s.endsWith('life/index.json')) return new Response(JSON.stringify(lifeIndex), { status: 200 })
    const m = s.match(/life\/(\d[\d._]*\.json)$/)
    if (m) { const sq = JSON.parse(readFileSync(join(lifeDir, m[1]), 'utf8')); sq.walk = []; sq.park = []; sq.heads = []; return new Response(JSON.stringify(sq), { status: 200 }) }
    if (s.endsWith('cars/index.json')) return new Response(JSON.stringify({ cars: [{ id: 'suv', kind: 'car' }, { id: 'saloon', kind: 'car' }] }), { status: 200 })
    if (s.endsWith('cars/suv.json') || s.endsWith('cars/saloon.json')) return new Response(JSON.stringify(model('car')), { status: 200 })
    return new Response('{}', { status: 404 })
  }
  const mount = async (junctions, fn) => {
    const saved = { fetch: globalThis.fetch, Worker: globalThis.Worker, matchMedia: globalThis.matchMedia, document: globalThis.document, error: console.error }
    const errors = []
    globalThis.fetch = serve
    globalThis.Worker = class { postMessage() {} terminate() {} addEventListener() {} removeEventListener() {} }
    globalThis.matchMedia = () => ({ matches: false })
    globalThis.document = { documentElement: { classList: { contains: () => false }, dataset: {} } }
    console.error = (...a) => errors.push(a.join(' '))
    let clock = 1000
    try {
      const st = street({
        life: new URL('http://local/life/'), cars: new URL('http://local/cars/'),
        land: { ground_at: () => 40, feet_at: () => 41, world_kind: (_x, y) => (y < 41 ? 6 : 0), top_at: () => 6 },
        hour: () => 3, rain: () => 0.3, clock: () => clock, shocks: [], bodies: () => [], feet: () => null,
        pieces: { add: () => ({ pos: [0, 0, 0], rot: [0, 0, 0, 1], cell: 1, born: { low: [0, 0, 0], com: [0, 0, 0], size: [1, 1, 1], faces: new Uint32Array(0), cells: 0 }, destroy() {} }), refit() {} },
        alive: { things: [], riding: null, where: () => null, spawn: async () => ({ alive: false }), place() {}, kick() {}, vanish() {}, hit() {}, mount() {} },
        hud: { cue: () => ({ remove() {} }), notice() {} },
        input: { held: () => false, always: () => () => {}, push: () => () => {} },
        junctions,
      })
      const view = { eye: [0, 80, 0], forward: [1, 0, 0], right: [0, 0, 1], up: [0, 1, 0], tanHalf: 0.9 }
      const step = (dt = 0.05) => { clock += dt; st.frame(dt, view) }
      await fn({ st, view, step })
    } finally {
      Object.assign(globalThis, { fetch: saved.fetch, Worker: saved.Worker, matchMedia: saved.matchMedia, document: saved.document })
      console.error = saved.error
    }
    return errors
  }
  const settle = async (st, view, step) => {
    for (let i = 0; i < 80 && (st.squares < 6 || !st.ready); i++) { step(); await new Promise((r) => setTimeout(r, 15)) }
  }

  let asked = 0
  let given = null
  const errors = await mount(async (opts) => { asked++; given = opts; return new JunctionRouter(readJunctionGraph(vjgBytes), opts) }, async ({ st, view, step }) => {
    // The pilot's middle: Russian Hill to North Beach.
    const b = lifeSquareBox('551.7_4183.5')
    view.eye = [(b[0] + b[2]) / 2, 80, (b[1] + b[3]) / 2]
    await settle(st, view, step)
    check(asked === 0 && !st.macro.ready && st.macro.stats().state === 'idle', `street life wakes without asking for the junction graph: free roam never fetches it (${asked} asked, ${st.macro.stats().state})`)
    const both = await Promise.all([st.macro.load(), st.macro.load()])
    const again = await st.macro.load()
    check(both.every((s) => s === 'ready') && again === 'ready' && asked === 1, `macro.load reads it once, however often it is asked (${asked} asked)`)
    check(Array.isArray(given?.openWays), `the street asks for its router with its dug tunnels' ways (${JSON.stringify(given)})`)
    check(st.macro.ready && st.macro.stats().state === 'ready', `the junction graph is ready once loaded (${st.macro.stats().state}, ${st.squares} squares)`)
    // A police car on a core edge, routed to a junction 400 to 900 m of driving off (as this test's own router plans it).
    let routed = null, metres = 0
    let pick = 0x9011ce
    const next = () => { pick = (Math.imul(pick, 1103515245) + 12345) >>> 0; return pick / 4294967296 }
    for (let k = 0; k < 400 && !routed; k++) {
      const a = coreEdges[Math.floor(next() * coreEdges.length)], to = coreEdges[Math.floor(next() * coreEdges.length)]
      const first = roads.get(router.entryKey(a))
      if (!first || first.len < 80) continue
      router.pointAt(to, 0.9)
      const goal = [router.nearX, router.nearZ]
      const plan = macro.plan(undefined, -1, first, goal[0], goal[1], 'interceptor', 0)
      if (!plan) continue
      let len = 0
      for (let i = 0; i < plan.rival.length; i++) len += g.edgeLen[plan.rival.route[i]]
      if (len < 4000 || len > 9000) continue
      const spawned = st.spawnEmergency({ kind: 'police', roadKey: first.key, s: 10 })
      if (!spawned) continue
      if (st.macro.route(spawned.id, goal[0], goal[1], 'interceptor')) { routed = { id: spawned.id, goal }; metres = len / 10 }
    }
    check(!!routed && st.macro.stats().routed === 1, `a police car from spawnEmergency takes a city route (${JSON.stringify(st.macro.stats())})`)
    if (!routed) return
    let best = Infinity, last = null
    for (let i = 0; i < 2400; i++) {
      const me = st.cars(view.eye[0], view.eye[2], 40000).find((c) => c.id === routed.id)
      if (!me) break
      last = me
      view.eye = [me.x, 80, me.z]
      best = Math.min(best, Math.hypot(me.x - routed.goal[0], me.z - routed.goal[1]))
      if (st.macro.stats().arrivals > 0) break
      step(0.05)
    }
    const s = st.macro.stats()
    check(s.handoffs >= 2 && s.stranded === 0, `it turns where the route says at junctions (${s.handoffs} handoffs, ${s.escapes} escapes, ${s.fallbacks} to the local chooser, ${s.replans} replans)`)
    check(s.arrivals === 1, `it reaches its goal junction ${metres.toFixed(0)} m of route away within 2 minutes (${s.arrivals} arrivals; came within ${(best / 10).toFixed(0)} m${last ? `, last ${last.wait ? `waiting for ${last.wait}` : 'on its way'}` : ''})`)
    st.macro.clear(routed.id)
    check(st.macro.stats().routed === 0, 'clear hands the car back to local driving')

    // Regression (#1675): a macro-routed police car spawned > 150 m away from the initial eye
    // must survive the >1500-cell camera jump to it and complete its junction handoffs & arrival.
    const jumpOrigin = [(b[0] + b[2]) / 2, 80, (b[1] + b[3]) / 2]
    view.eye = [...jumpOrigin]
    step(0.05)
    // Finish any remaining time-sliced square ingestion so the pinned starting road is loaded.
    let jumpSpawn = null
    for (let i = 0; i < 40 && !jumpSpawn; i++) {
      jumpSpawn = st.spawnEmergency({ kind: 'police', roadKey: '8916563/65299293/65299294', s: 10 })
      if (!jumpSpawn) step(0.05)
    }
    const jumpGoal = [525304, 670077]
    const jumpDist = jumpSpawn ? Math.hypot(jumpSpawn.x - jumpOrigin[0], jumpSpawn.z - jumpOrigin[2]) : 0
    const jumpRouted = !!jumpSpawn && st.macro.route(jumpSpawn.id, jumpGoal[0], jumpGoal[1], 'interceptor')
    check(jumpRouted && jumpDist > 1500, `pinned 804 m route spawns >150 m from eye and routes (${(jumpDist / 10).toFixed(0)} m away)`)
    if (jumpRouted && jumpSpawn) {
      const baseHandoffs = st.macro.stats().handoffs
      const baseArrivals = st.macro.stats().arrivals
      const baseStranded = st.macro.stats().stranded
      let jumpBest = Infinity, jumpLast = null
      for (let i = 0; i < 3600; i++) {
        const me = st.cars(view.eye[0], view.eye[2], 40000).find((c) => c.id === jumpSpawn.id)
        if (!me) break
        jumpLast = me
        view.eye = [me.x, 80, me.z]
        jumpBest = Math.min(jumpBest, Math.hypot(me.x - jumpGoal[0], me.z - jumpGoal[1]))
        if (st.macro.stats().arrivals > baseArrivals) break
        step(0.05)
      }
      const js = st.macro.stats()
      const deltaHandoffs = js.handoffs - baseHandoffs
      const deltaArrivals = js.arrivals - baseArrivals
      const deltaStranded = js.stranded - baseStranded
      check(
        deltaHandoffs >= 2 && deltaArrivals === 1 && deltaStranded === 0,
        `pinned 804 m route survives >150 m camera jump with handoffs and arrival (${deltaHandoffs} handoffs, ${deltaArrivals} arrivals, closest ${(jumpBest / 10).toFixed(0)} m${jumpLast ? '' : ', vanished'})`,
      )
      st.macro.clear(jumpSpawn.id)
    }
  })
  check(errors.length === 0, `no console errors with routing on (${errors.length}${errors.length ? `: ${errors[0].slice(0, 120)}` : ''})`)

  for (const [what, loader, want] of [['no graph given', undefined, 'off'], ['a failing loader', async () => { throw new Error('404') }, 'failed'], ['an unreadable graph', async (opts) => new JunctionRouter(readJunctionGraph(new Uint8Array(64)), opts), 'failed']]) {
    const quiet = await mount(loader, async ({ st, view, step }) => {
      await settle(st, view, step)
      const said = await st.macro.load()
      check(said === want && !st.macro.ready && st.macro.stats().state === want && st.macro.route(1, 0, 0) === false, `${what}: load says ${said} and routing is left ${want}`)
    })
    check(quiet.length === 0, `${what}: no console errors`)
  }
  // The page's loader (junction-graph.ts `loadJunctionGraph`): one fetch per file, a failure said and not kept.
  {
    const saved = globalThis.fetch
    const hits = new Map()
    globalThis.fetch = async (url, init) => {
      const u = String(url)
      hits.set(u, (hits.get(u) ?? 0) + 1)
      if (u.endsWith('/hang.bin')) return new Promise((_, no) => init.signal.addEventListener('abort', () => no(init.signal.reason)))
      if (u.endsWith('/missing.bin') && hits.get(u) === 1) return new Response('', { status: 404 })
      return new Response(vjgBytes, { status: 200 })
    }
    try {
      const [a, b] = await Promise.all([loadJunctionGraph('http://local/bay/junctions.bin'), loadJunctionGraph(new URL('http://local/bay/junctions.bin'))])
      check(a === b && a.edgeCount === g.edgeCount && hits.get('http://local/bay/junctions.bin') === 1, 'loadJunctionGraph fetches a file once and every caller has the same graph')
      const missing = await loadJunctionGraph('http://local/bay/missing.bin').then(() => 'read', (e) => e.message)
      const later = await loadJunctionGraph('http://local/bay/missing.bin').then((x) => x.edgeCount, (e) => e.message)
      check(/404/.test(missing) && later === g.edgeCount && hits.get('http://local/bay/missing.bin') === 2, `a 404 is a failure that says so (${missing}), and is not kept: the next ask fetches again`)
      const awake = setTimeout(() => {}, 1000) // AbortSignal.timeout's timer does not hold Node's loop open
      const hung = await loadJunctionGraph('http://local/bay/hang.bin', 30).then(() => 'read', (e) => e.name)
      clearTimeout(awake)
      check(hung === 'TimeoutError', `a fetch that hangs gives up after its wait (${hung})`)
    } finally { globalThis.fetch = saved }
  }
  // A failure is not kept: the next race asks again.
  let tries = 0
  await mount(async (opts) => { if (++tries === 1) throw new Error('offline'); return new JunctionRouter(readJunctionGraph(vjgBytes), opts) }, async ({ st }) => {
    const first = await st.macro.load(), second = await st.macro.load()
    check(first === 'failed' && second === 'ready' && tries === 2 && st.macro.ready, `a load that failed is tried again on the next ask (${first}, then ${second})`)
  })
}

if (failures.length) {
  console.error(`\nstreet-macro: ${failures.length} failed`)
  process.exit(1)
}
console.log('\nstreet-macro: ok')
