// Macro junction-graph routing across San Francisco: rival racers and police intercepts.
// Proves, on the whole pinned SF release (155 squares) folded by `engine/bay/junction_graph.py`:
//   1. The graph is compact and connected, and every route obeys its turns.
//   2. A* with landmark bounds matches Dijkstra at weight 1 and stays within its weight above it.
//   3. Racer, interceptor and emergency routes take < 1 ms at p99 with rain, congestion and craters live, and a crater
//      dropped on a route reroutes it (crater + new route) in < 1 ms at p99, never over a blocked edge.
//   4. Alternate lines are distinct; a clogged corridor sends a racer down alleys or shortcuts; civilians never take
//      destructible shortcuts.
//   5. Police pincers put a front unit at a junction ahead of the player before it, and a flank on its escape.
//   6. A macro route hands off to traffic-ai's local driving on the release's real roads, and a crater on the next
//      road falls back to the local detour planner and a replan, reaching the goal.
//   7. Routing, craters, snapping, rival updates and police plans allocate nothing once warm: a child process with a
//      1 MB nursery runs them and sees no scavenge.
//
//   node engine/test/junction-graph.mjs            (needs the pinned release staged under ~/.village)
//   VW_SF_GRAPHS=<folder> node engine/test/junction-graph.mjs
//   node engine/test/junction-graph.mjs --pilot    (the six pilot squares in the repository; not a whole-city proof)
//   node engine/test/junction-graph.mjs --pilot-if-missing   (the whole city where staged, else the pilot: test/all.mjs)
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PerformanceObserver } from 'node:perf_hooks'
import { control, youngCounter } from './young-bytes.mjs'
import {
  J_ALLEY, J_SHORTCUT, J_TUNNEL, JunctionRouter, ROUTE_NONE, readJunctionGraph,
} from '../page/junction-graph.ts'
import {
  InterceptPlanner, ROLE_FLANK, ROLE_FRONT, RIVAL_REPLANNED, createLineScratch, createPoliceUnit, createRival,
  planRivalLines, updateRival,
} from '../page/race-ai.ts'
import { createDetourCache, driverProfile, macroEdgeOfRoad, macroHandoff } from '../page/traffic-ai.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}
const ROOT = new URL('../../', import.meta.url).pathname
const pin = JSON.parse(readFileSync(join(ROOT, 'engine/sf/pilot/current.json'), 'utf8')).release
const releaseDir = join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', pin)
const wholeCity = process.env.VW_SF_GRAPHS ?? join(releaseDir, 'graph')
// test/all.mjs passes --pilot-if-missing so checkouts without the staged release still run the pilot squares.
const fallback = process.argv.includes('--pilot-if-missing') && !existsSync(wholeCity)
const pilot = process.argv.includes('--pilot') || fallback
if (fallback && !process.argv.includes('--alloc-probe')) console.log(`junction-graph: no SF release at ${wholeCity}; running the six pilot squares (not a whole-city proof)`)
const graphs = pilot ? join(ROOT, 'engine/sf/pilot-graph') : wholeCity
if (!existsSync(graphs)) {
  console.error(`junction-graph: no street graphs at ${graphs}.
  Run 'node deploy/data.mjs fetch' to restore the pinned SF release, stage it (engine/sf/release.md), or point VW_SF_GRAPHS at a folder of <square>.json graphs.
  --pilot runs on the six pilot squares, which does not prove whole-city timing.`)
  process.exit(1)
}

// ── Export (cached by the graphs' folder and the exporter's source) ──
const exporter = join(ROOT, 'engine/bay/junction_graph.py')
const tag = createHash('sha256').update(graphs).update(readFileSync(exporter)).digest('hex').slice(0, 16)
const cacheDir = join(tmpdir(), 'voxelwright-junctions')
mkdirSync(cacheDir, { recursive: true })
const vjg = join(cacheDir, `${tag}.vjg`)
if (!existsSync(vjg)) {
  const t = performance.now()
  console.log(execFileSync('python3', [exporter, graphs, vjg], { encoding: 'utf8' }).trim())
  console.log(`  exported in ${((performance.now() - t) / 1000).toFixed(1)} s`)
}
const g = readJunctionGraph(new Uint8Array(readFileSync(vjg)))
let t0 = performance.now()
const router = new JunctionRouter(g)
const buildMs = performance.now() - t0

let seed = 0x5eed
const rnd = () => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296 }
const pickInt = (n) => Math.floor(rnd() * n)
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(s.length * p))] }
const fmt = (ms) => `${(ms * 1000).toFixed(0)} µs`
const coreEdges = []
for (let e = 0; e < g.edgeCount; e++) if (router.inCore(e) && !(g.edgeFlags[e] & J_TUNNEL)) coreEdges.push(e)
const scratchEdges = new Int32Array(g.edgeCount)
const corePair = () => [g.edgeFrom[coreEdges[pickInt(coreEdges.length)]], g.edgeTo[coreEdges[pickInt(coreEdges.length)]]]
const validRoute = (route, n, from, to, afterEdge = -1, arch = 'racer') => {
  if (n <= 0) return false
  if (afterEdge >= 0) {
    let ok = false
    for (let k = g.turnStart[afterEdge]; k < g.turnStart[afterEdge + 1]; k++) if (g.turnTo[k] === route[0]) ok = true
    if (!ok) return false
  } else if (g.edgeFrom[route[0]] !== from) return false
  if (g.edgeTo[route[n - 1]] !== to) return false
  for (let i = 1; i < n; i++) {
    const e = route[i - 1]
    if (g.edgeFrom[route[i]] !== g.edgeTo[e]) return false
    let ok = false, onward = false
    for (let k = g.turnStart[e]; k < g.turnStart[e + 1]; k++) {
      if (g.turnTo[k] === route[i]) ok = true
      if (router.edgeCost(g.turnTo[k], arch) < Infinity) onward = true
    }
    // A turn off the list only where no listed way on can be driven (the router's escape, like traffic's anti-deadlock).
    if (!ok && onward) return false
  }
  return true
}

// ── Allocation probe (run by section 7 in a child with a 1 MB nursery) ──
if (process.argv.includes('--alloc-probe')) {
  const out = new Int32Array(4096)
  const pairs = new Int32Array(20000)
  for (let i = 0; i < pairs.length; i += 2) { const [a, b] = corePair(); pairs[i] = a; pairs[i + 1] = b }
  for (let e = 0; e < g.edgeCount; e += 7) router.setCongestion(e, (e % 10) / 12)
  router.rain = 0.5
  const planner = new InterceptPlanner(router, 8, 96, 40)
  const units = [0, 1, 2].map((i) => { const u = createPoliceUnit(i); u.edge = coreEdges[(i + 1) * 997 % coreEdges.length]; return u })
  const player = { edge: coreEdges[4242 % coreEdges.length], t: 0.3, speed: 18 }
  const rival = createRival(1, 1)
  const pack = [1, 2, 3, 4].map((i) => createRival(i, i * 7919))
  const lineScratch = createLineScratch(4, 1024)
  const counts = { routes: 0, snaps: 0, craters: 0, rivals: 0, plans: 0, lines: 0 }
  const q = router.query
  const work = (rounds, count) => {
    for (let i = 0; i < rounds; i++) {
      router.route(pairs[(2 * i) % 20000], pairs[(2 * i + 1) % 20000], i & 1 ? 'racer' : 'interceptor', out)
      router.pointAt(coreEdges[(i * 13) % coreEdges.length], 0.5)
      q[0] = router.nearX + 30; q[1] = router.nearZ - 20; q[2] = 400; q[3] = 1; q[4] = 0
      router.snap(0)
      if ((i & 7) === 0) {
        const slot = router.addCrater(router.nearX, router.nearZ, 40, 200, 10)
        router.removeCrater(slot)
        if (count) counts.craters++
      }
      if ((i & 15) === 0) {
        rival.goal = pairs[(2 * i + 1) % 20000]; rival.edge = coreEdges[i % coreEdges.length]; rival.replan = true
        updateRival(router, rival, rival.edge, i * 16)
        if (count) counts.rivals++
      }
      if ((i & 63) === 0) { planner.plan(player, units); if (count) counts.plans++ }
      if ((i & 63) === 32) { planRivalLines(router, pairs[(2 * i) % 20000], pairs[(2 * i + 1) % 20000], pack, lineScratch, 3); if (count) counts.lines++ }
      if (count) { counts.routes++; counts.snaps++ }
    }
  }
  work(4000, false)
  const gcs = []
  const observer = new PerformanceObserver((list) => { for (const e of list.getEntries()) gcs.push(e.startTime) })
  observer.observe({ entryTypes: ['gc'] })
  await new Promise((r) => setTimeout(r, 20))
  const counter = youngCounter()
  counter.mark()
  const t0 = performance.now()
  work(20000, true)
  const t1 = performance.now()
  // NaN when a collection fell in the window (then `gcs` says so too); the control proves the counter reads at all.
  const allocated = counter.bytes()
  const ctl = control()
  await new Promise((r) => setTimeout(r, 50))
  observer.disconnect()
  const during = gcs.filter((t) => t >= t0 && t <= t1).length
  const ops = counts.routes + counts.snaps + counts.craters + counts.rivals + counts.plans + counts.lines
  console.log(JSON.stringify({ ...counts, ops, gcs: during, allocated, control: ctl.bytes, controlLeast: ctl.least }))
  process.exit(0)
}

// ── 1. Graph ──
console.log(`1. Junction graph (${pilot ? 'PILOT squares only' : 'whole SF release'}: ${graphs})`)
{
  const bytes = readFileSync(vjg).length
  console.log(`  ${g.squares} squares: ${g.segments} road segments -> ${g.nodeCount} junctions, ${g.edgeCount} edges, ${g.turnCount} turns; ${(bytes / 1048576).toFixed(2)} MB; router ready in ${buildMs.toFixed(0)} ms`)
  if (!pilot) check(g.squares === 155, `whole city: ${g.squares} squares (155 expected)`)
  check(g.edgeCount * 3 < g.segments, `compact: ${g.edgeCount} edges from ${g.segments} segments (${(g.segments / g.edgeCount).toFixed(1)}x)`)
  const share = coreEdges.length / g.edgeCount
  check(share > (pilot ? 0.85 : 0.93), `connected: ${(share * 100).toFixed(1)}% of edges on the core, turn restrictions and closed tunnels obeyed`)
}

// ── 2. Optimality ──
console.log('2. A* with landmarks against Dijkstra')
{
  const dijkstra = new JunctionRouter(g, { landmarks: 0, prepare: [] })
  dijkstra.weight = 0
  const out = new Int32Array(4096), ref = new Int32Array(4096)
  let exact = 0, bounded = 0, valid = 0, worst = 1, n = 0
  const escalateAfter = router.escalateAfter
  router.escalateAfter = 0
  for (let i = 0; i < 300; i++) {
    const [a, b] = corePair()
    const arch = ['racer', 'interceptor', 'commuter'][i % 3]
    const nd = dijkstra.route(a, b, arch, ref)
    const best = dijkstra.cost
    router.weight = 1
    const n1 = router.route(a, b, arch, out)
    if ((n1 < 0) === (nd < 0) && (nd < 0 || Math.abs(router.cost - best) <= 1e-6 * Math.max(1, best))) exact++
    router.weight = 1.15
    const n2 = router.route(a, b, arch, out)
    if (n2 >= 0 && nd >= 0) { worst = Math.max(worst, router.cost / Math.max(1e-9, best)); if (router.cost <= best * 1.15 + 1e-6) bounded++ } else if ((n2 < 0) === (nd < 0)) bounded++
    if (n2 < 0 || validRoute(out, n2, a, b, -1, arch)) valid++
    n++
  }
  router.escalateAfter = escalateAfter
  check(exact === n, `weight 1 finds Dijkstra's cost on ${exact}/${n} pairs (racer, interceptor, commuter)`)
  check(bounded === n, `weight 1.15 stays within 1.15x of it on ${bounded}/${n} (worst ${worst.toFixed(3)}x)`)
  check(valid === n, `every route starts and ends where asked and only takes allowed turns (${valid}/${n})`)
}

// ── 3. Timing with live weights ──
console.log('3. Timing across the city with rain, congestion and craters live')
const craterSlots = []
{
  router.rain = 0.6
  // Traffic is simulated around the camera, so congestion is local: four 800 m hot spots, half their edges slowed.
  for (let h = 0; h < 4; h++) {
    router.pointAt(coreEdges[pickInt(coreEdges.length)], 0.5)
    const count = router.collectNear(router.nearX, router.nearZ, 8000, 0, scratchEdges)
    for (let i = 0; i < count; i++) if (rnd() < 0.5) router.setCongestion(scratchEdges[i], rnd())
  }
  for (let i = 0; i < 24; i++) {
    const e = coreEdges[pickInt(coreEdges.length)]
    router.pointAt(e, rnd())
    craterSlots.push(router.addCrater(router.nearX, router.nearZ, 40, 250, 15))
  }
  const out = new Int32Array(4096), ref = new Int32Array(4096)
  const truth = new JunctionRouter(g, { landmarks: 0, prepare: [] })
  truth.weight = 0
  truth.escalateAfter = 0
  for (const arch of ['racer', 'interceptor', 'emergency']) {
    const times = [], exps = []
    let found = 0, escalated = 0, ratio = 0, worst = 1, compared = 0
    for (let i = 0; i < 2300; i++) {
      const [a, b] = corePair()
      const t = performance.now()
      const n = router.route(a, b, arch, out)
      const dt = performance.now() - t
      if (i < 300) continue
      times.push(dt); exps.push(router.expansions)
      if (n > 0) found++
      if (router.escalated) escalated++
      if (n > 0 && i % 10 === 0) {
        truth.rain = router.rain; truth.congestion.set(router.congestion); truth.rubble.set(router.rubble); truth.blocked.set(router.blocked)
        if (truth.route(a, b, arch, ref) > 0) { const q = router.cost / truth.cost; ratio += q; worst = Math.max(worst, q); compared++ }
      }
    }
    check(pct(times, 0.99) < 1, `${arch}: p50 ${fmt(pct(times, 0.5))}, p99 ${fmt(pct(times, 0.99))}, max ${fmt(Math.max(...times))}; expansions p99 ${pct(exps, 0.99)}; ${found}/2000 routed, ${escalated} escalated`)
    check(worst <= 1.15 * router.escalation + 1e-9, `  ${arch} route time against Dijkstra on the same live weights: mean ${(ratio / compared).toFixed(3)}x, worst ${worst.toFixed(3)}x (bound ${(1.15 * router.escalation).toFixed(2)}x)`)
  }
  {
    // Civilians share the speed-only landmark floor unless prepared; reported, not gated.
    const times = []
    for (let i = 0; i < 1000; i++) { const [a, b] = corePair(); const t = performance.now(); router.route(a, b, 'commuter', out); if (i >= 100) times.push(performance.now() - t) }
    console.log(`  info commuter (unprepared): p50 ${fmt(pct(times, 0.5))}, p99 ${fmt(pct(times, 0.99))}`)
  }

  // Crater on a route -> reroute.
  const before = new Int32Array(4096), after = new Int32Array(4096)
  const times = []
  let rerouted = 0, avoided = 0, restored = 0, trials = 0, none = 0
  const dijkstra = new JunctionRouter(g, { landmarks: 0, prepare: [] })
  dijkstra.weight = 0
  while (trials < 600) {
    const [a, b] = corePair()
    const n0 = router.route(a, b, 'racer', before)
    if (n0 < 8 || router.blocked[before[n0 >> 1]] > 0) continue
    const cost0 = router.cost
    trials++
    const mid = before[n0 >> 1]
    router.pointAt(mid, 0.5)
    const t = performance.now()
    const slot = router.addCrater(router.nearX, router.nearZ, 50, 300, 20)
    const n1 = router.route(a, b, 'racer', after)
    const dt = performance.now() - t
    if (trials > 100) times.push(dt)
    if (n1 > 0) {
      rerouted++
      let clean = true
      for (let i = 0; i < n1; i++) if (router.blocked[after[i]] > 0) clean = false
      if (clean && validRoute(after, n1, a, b)) avoided++
    } else if (n1 === ROUTE_NONE) {
      // Only acceptable when the crater really cut the goal off.
      dijkstra.blocked.set(router.blocked); dijkstra.rain = router.rain; dijkstra.congestion.set(router.congestion); dijkstra.rubble.set(router.rubble)
      if (dijkstra.route(a, b, 'racer', after) === ROUTE_NONE) { none++; avoided++ }
    }
    router.removeCrater(slot)
    router.route(a, b, 'racer', after)
    if (Math.abs(router.cost - cost0) < 1e-6 * Math.max(1, cost0)) restored++
  }
  check(pct(times, 0.99) < 1, `crater on a route + reroute: p50 ${fmt(pct(times, 0.5))}, p99 ${fmt(pct(times, 0.99))}, max ${fmt(Math.max(...times))} over ${times.length}`)
  check(avoided === trials, `rerouted round every crater (${rerouted} rerouted, ${none} truly cut off, ${avoided}/${trials} correct)`)
  check(restored === trials, `removing a crater restores the original route cost (${restored}/${trials})`)
}

// ── 4. Lines, clogs and shortcuts ──
console.log('4. Alternate lines, clogged corridors and shortcuts')
{
  for (const s of craterSlots) router.removeCrater(s)
  router.congestion.fill(0)
  router.rain = 0
  const scratch = createLineScratch(4, 1024)
  let distinct = 0, valid = 0, trials = 0
  const times = []
  while (trials < 200) {
    const [a, b] = corePair()
    const t = performance.now()
    const k = router.alternates(a, b, 'racer', 3, scratch.out, scratch.starts)
    const dt = performance.now() - t
    if (k < 1) continue
    trials++
    times.push(dt)
    let ok = true
    for (let i = 0; i < k; i++) ok &&= validRoute(scratch.out.subarray(scratch.starts[i]), scratch.starts[i + 1] - scratch.starts[i], a, b)
    if (ok) valid++
    if (k >= 2) {
      const first = new Set(scratch.out.subarray(scratch.starts[0], scratch.starts[1]))
      let shared = 0, total = 0
      for (let i = scratch.starts[1]; i < scratch.starts[2]; i++) { total += g.edgeLen[scratch.out[i]]; if (first.has(scratch.out[i])) shared += g.edgeLen[scratch.out[i]] }
      if (shared <= total * 0.8) distinct++
    }
  }
  check(valid === trials, `three racing lines per pair are valid routes (${valid}/${trials}); p99 ${fmt(pct(times, 0.99))} for all three`)
  check(distinct > trials * 0.8, `second line shares at most 80% of its length with the first in ${distinct}/${trials}`)

  // Rivals spread over lines.
  const rivals = Array.from({ length: 6 }, (_, i) => createRival(i, 0x9e3779b1 * (i + 1)))
  const [a, b] = corePair()
  const lines = planRivalLines(router, a, b, rivals, scratch, 3)
  check(lines >= 2 && new Set(rivals.map((r) => r.line)).size >= 2, `six rivals spread over ${new Set(rivals.map((r) => r.line)).size} of ${lines} lines`)

  // Clog the corridor ahead of a racer: it replans, off the clogged roads, often by alley or shortcut.
  const rival = createRival(99, 7)
  const civ = new Int32Array(4096)
  let replanned = 0, offClog = 0, clogTrials = 0, racerSide = 0, civSide = 0, racerLen = 0, civLen = 0, now = 0
  const clogged = []
  while (clogTrials < 200) {
    const [s, goal] = corePair()
    const n = router.route(s, goal, 'racer', rival.route)
    if (n < 10) continue
    clogTrials++
    rival.length = n; rival.index = 1; rival.goal = goal; rival.edge = rival.route[0]; rival.readyAt = 0; rival.replan = false
    clogged.length = 0
    for (let i = 1; i < Math.min(n, 8); i++) { const e = rival.route[i]; if (!(g.edgeFlags[e] & (J_ALLEY | J_SHORTCUT))) clogged.push(e) }
    if (!clogged.length || clogged[0] !== rival.route[1]) { clogTrials--; continue }
    for (const e of clogged) router.setCongestion(e, 1)
    const nc = router.route(-1, goal, 'commuter', civ, rival.edge)
    if (updateRival(router, rival, rival.edge, now += 16) === RIVAL_REPLANNED) {
      replanned++
      let hits = 0
      for (let i = 0; i < Math.min(rival.length, 4); i++) if (router.congestion[rival.route[i]] >= 1) hits++
      if (hits < Math.min(4, clogged.length)) offClog++
      // Length on alleys and shortcuts over the first kilometre of each new line: the racer's, and a commuter's.
      const side = (route, len) => { let side = 0, total = 0; for (let i = 0; i < len && total < 10000; i++) { total += g.edgeLen[route[i]]; if (g.edgeFlags[route[i]] & (J_ALLEY | J_SHORTCUT)) side += g.edgeLen[route[i]] } return [side, total] }
      const [rs, rt] = side(rival.route, rival.length), [cs, ct] = side(civ, Math.max(0, nc))
      racerSide += rs; racerLen += rt; civSide += cs; civLen += ct
    }
    for (const e of clogged) router.setCongestion(e, 0)
  }
  check(replanned === clogTrials, `a clogged corridor ahead makes the racer replan (${replanned}/${clogTrials})`)
  check(offClog > clogTrials * 0.9, `its new line leaves the clogged roads (${offClog}/${clogTrials})`)
  const rShare = racerSide / Math.max(1, racerLen), cShare = civSide / Math.max(1, civLen)
  check(rShare > cShare * 1.5, `round a clog the racer drives ${(rShare * 100).toFixed(1)}% of its first kilometre on alleys and shortcuts, a commuter ${(cShare * 100).toFixed(1)}%`)

  const out = new Int32Array(4096)
  let civilianShortcuts = 0, racerShortcuts = 0
  for (let i = 0; i < 1500; i++) {
    const [s, goal] = corePair()
    const n1 = router.route(s, goal, 'commuter', out)
    for (let j = 0; j < n1; j++) if (g.edgeFlags[out[j]] & J_SHORTCUT) civilianShortcuts++
    const n2 = router.route(s, goal, 'racer', out)
    for (let j = 0; j < n2; j++) if (g.edgeFlags[out[j]] & J_SHORTCUT) { racerShortcuts++; break }
  }
  check(civilianShortcuts === 0, `commuters never route over destructible shortcuts (${civilianShortcuts} edges)`)
  check(racerShortcuts > 0, `racers do where it pays: ${racerShortcuts}/1500 routes cut through a plaza or car-free street`)
  const p = driverProfile(5, 'car', undefined, 'racer'), q = driverProfile(5, 'car')
  check(p.archetype === 'racer' && driverProfile(5, 'car', 'police', 'interceptor').archetype === 'interceptor' && q.archetype !== 'racer',
    `racer and interceptor driver profiles are opt-in roles (seed 5 stays ${q.archetype})`)
}

// ── 5. Police pincers ──
console.log('5. Police pincer ahead of the player')
const planner = new InterceptPlanner(router, 8, 96, 40)
const units = Array.from({ length: 3 }, (_, i) => createPoliceUnit(i))
const near = new Int32Array(4096)
// Units respond from around the player's way ahead: within 500 m of where it will be in 15-30 s, and at least 300 m
// from it now. (Units scattered at random mostly start behind a fleeing car; the Dijkstra check below covers those.)
const placeChase = (ahead = true) => {
  for (;;) {
    const e = coreEdges[pickInt(coreEdges.length)]
    if (g.edgeCls[e] < 3 || g.edgeLen[e] < 1000) continue
    const player = { edge: e, t: 0.3, speed: 18 }
    router.pointAt(e, 0.3)
    const px = router.nearX, pz = router.nearZ
    let cx = px, cz = pz
    if (ahead) {
      const count = planner.predict(player)
      let k = 0
      while (k < count - 1 && planner.predEta[k] < 15 + 15 * rnd()) k++
      cx = g.nodeX[planner.predNode[k]]; cz = g.nodeZ[planner.predNode[k]]
    }
    const count = router.collectNear(cx, cz, ahead ? 5000 : 15000, 0, near)
    let placed = 0
    for (let tries = 0; tries < 200 && placed < units.length; tries++) {
      const f = near[pickInt(count)]
      const d = Math.hypot(g.nodeX[g.edgeTo[f]] - px, g.nodeZ[g.edgeTo[f]] - pz)
      if (d < 3000 || !router.inCore(f, true)) continue
      units[placed++].edge = f
    }
    if (placed === units.length) return player
  }
}
{
  let fronts = 0, flanks = 0, frontOk = 0, flankOk = 0, routesOk = 0, assigned = 0, agree = 0
  const times = []
  const dijkstra = new JunctionRouter(g, { landmarks: 0, prepare: [] })
  dijkstra.weight = 0
  const buf = new Int32Array(4096)
  for (let i = 0; i < 400; i++) {
    const player = placeChase()
    const t = performance.now()
    planner.plan(player, units)
    const dt = performance.now() - t
    if (i >= 50) times.push(dt)
    const front = units.find((u) => u.role === ROLE_FRONT), flank = units.find((u) => u.role === ROLE_FLANK)
    // Independently: could any unit beat the player to a junction on the predicted line?
    let feasible = false
    for (const u of units) {
      for (let k = 0; k < planner.predCount && !feasible; k++) {
        const n = dijkstra.route(-1, planner.predNode[k], 'interceptor', buf, u.edge)
        const secs = g.edgeTo[u.edge] === planner.predNode[k] ? 0 : n >= 0 ? dijkstra.cost : Infinity
        if (secs <= planner.horizon && secs + planner.lead <= planner.predEta[k]) feasible = true
      }
    }
    if (feasible === !!front) agree++
    if (front) { fronts++; if (front.eta + planner.lead <= front.playerEta + 1e-9) frontOk++ }
    if (flank) { flanks++; if (!front || flank.target !== front.target) flankOk++ }
    for (const u of units) {
      if (!u.role) continue
      assigned++
      if (u.length === 0 ? g.edgeTo[u.edge] === u.target : validRoute(u.route, u.length, -1, u.target, u.edge, 'interceptor')) routesOk++
    }
  }
  check(agree === 400, `a front is sent exactly when some unit can beat the player to its line, by Dijkstra (${agree}/400)`)
  check(fronts > 400 * 0.6, `a front unit beats the player to a junction on its line in ${fronts}/400 chases`)
  check(frontOk === fronts, `front units arrive at least ${planner.lead} s before the player (${frontOk}/${fronts})`)
  check(flanks > 400 * 0.3 && flankOk === flanks, `a flank covers a different junction, the player's escape, in ${flanks}/400 (${flankOk} distinct)`)
  check(routesOk === assigned, `every assigned unit has a valid route to its target (${routesOk}/${assigned})`)
  check(pct(times, 0.99) / units.length < 1, `pincer plan for 3 units: p50 ${fmt(pct(times, 0.5))}, p99 ${fmt(pct(times, 0.99))} (${fmt(pct(times, 0.99) / units.length)} per unit)`)
}

// ── 6. Handoff to local driving on real roads ──
console.log('6. Macro route -> traffic-ai local driving on the release roads')
{
  const lifeDir = pilot ? join(ROOT, 'engine/sf/pilot-life') : join(releaseDir, 'life')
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
      roads.set(`${way}/${a}/${b}`, { key: `${way}/${a}/${b}`, way, a, b, lanes, flags, next: nextKeys, cls: flags >> 4, wired: (flags & 8) !== 0, blocked: false, len, mx: pts[0], mz: pts[1] })
    }
  }
  const detourGraph = { getRoad: (k) => roads.get(k) }
  const congested = new Set()
  const cache = createDetourCache()
  const drive = (cursor, startRoad, goal, craterKey) => {
    // Drive road by road: the handoff picks at junctions, the one way on is taken between them.
    let road = startRoad, steps = 0, detours = 0, enteredCrater = false, replans = 0
    while (steps++ < 4000) {
      if (router.junctionOf(road.b) === goal) return { ok: true, detours, enteredCrater, replans }
      let key = macroHandoff(detourGraph, road, cursor, router, congested, { kind: 'car', cache })
      if (cursor.replan) {
        cursor.replan = false
        if (key && key !== router.entryKey(cursor.route[cursor.index] ?? -1)) detours++
        const nextRoad = key ? roads.get(key) : null
        const from = nextRoad ? macroEdgeOfRoad(detourGraph, nextRoad, router) : macroEdgeOfRoad(detourGraph, road, router)
        if (from >= 0) {
          const n = router.route(-1, goal, 'commuter', cursor.route, from)
          if (n >= 0) { cursor.length = n; cursor.index = 0; replans++ }
        }
      }
      // The detour planner found nothing at this junction: the fresh route starts here, so ask the handoff again.
      if (!key && router.junctionOf(road.b) >= 0) key = macroHandoff(detourGraph, road, cursor, router, congested, { kind: 'car', cache })
      if (!key) {
        if (router.junctionOf(road.b) >= 0) {
          // The route leaves by a road not streamed here (the pilot's edge): local driving cannot be judged past it.
          const edge = cursor.index < cursor.length ? cursor.route[cursor.index] : -1
          const frontier = edge >= 0 && !roads.has(router.entryKey(edge))
          return { ok: false, why: `no way on at junction ${road.b} from ${road.key}`, at: macroEdgeOfRoad(detourGraph, road, router), frontier, detours, replans }
        }
        key = road.next.find((k) => { const n = roads.get(k); return n && !(n.way === road.way && n.b === road.a) })
        if (!key) return { ok: false, why: `dead end at ${road.key}`, detours, replans }
      }
      if (key === craterKey) enteredCrater = true
      road = roads.get(key)
      if (!road) return { ok: false, why: `unstreamed ${key}`, detours, replans }
    }
    return { ok: false, why: 'too many steps', detours, replans }
  }
  let followed = 0, cratered = 0, avoided = 0, trials = 0, skipped = 0, trulyCut = 0, frontier = 0
  const truth = new JunctionRouter(g, { landmarks: 0, prepare: [] })
  truth.weight = 0
  truth.escalateAfter = 0
  const truthOut = new Int32Array(4096)
  const cursor = { route: new Int32Array(2048), length: 0, index: 0, replan: false }
  router.prepare('commuter')
  while (trials < 40 && skipped < 2000) {
    const [a, b] = corePair()
    const n = router.route(a, b, 'commuter', cursor.route)
    const startRoad = n >= 6 ? roads.get(router.entryKey(cursor.route[0])) : undefined
    if (!startRoad) { skipped++; continue }
    trials++
    cursor.length = n; cursor.index = 1; cursor.replan = false
    const plain = drive(cursor, startRoad, b, '')
    if (plain.ok && plain.replans === 0) followed++
    // Crater the road that starts the route's middle edge: the handoff detours locally and the route is replanned.
    router.route(a, b, 'commuter', cursor.route)
    cursor.length = n; cursor.index = 1; cursor.replan = false
    const mid = cursor.route[n >> 1], craterKey = router.entryKey(mid)
    if (!roads.has(craterKey)) continue
    cratered++
    // The game marks the road under a crater blocked for local driving (street.ts) and closes it for routing.
    roads.get(craterKey).blocked = true
    congested.add(craterKey)
    router.block(mid, true)
    const res = drive(cursor, startRoad, b, craterKey)
    if (res.ok && !res.enteredCrater && res.replans > 0) avoided++
    else if (res.frontier) { frontier++; cratered-- }
    else if (!res.ok && res.at >= 0) {
      // Stranded: only acceptable if Dijkstra, with the same crater, finds no way on from there either.
      truth.blocked.set(router.blocked); truth.congestion.fill(0); truth.rubble.fill(0); truth.rain = 0
      if (truth.route(-1, b, 'commuter', truthOut, res.at) < 0) { trulyCut++; avoided++ } else console.log(`    stranded: ${JSON.stringify(res)}`)
    } else console.log(`    crater case: ${JSON.stringify(res)}`)
    router.block(mid, false)
    roads.get(craterKey).blocked = false
    congested.delete(craterKey)
    cache.map.clear()
  }
  check(trials >= 30, `${trials} routes start on streamed roads (${roads.size} roads from ${lifeDir.split('/').slice(-2).join('/')})`)
  check(followed === trials, `local driving follows the macro route to its goal with no replans (${followed}/${trials})`)
  check(cratered >= 20 && avoided === cratered && avoided - trulyCut >= 20, `a crater on the next road detours locally, replans and still arrives (${avoided - trulyCut}/${cratered}; ${trulyCut} with no way round by Dijkstra either${frontier ? `; ${frontier} left the streamed roads` : ''})`)
}

// ── 7. Allocation ──
console.log('7. No allocation once warm')
{
  // A child with a 1 MB nursery runs the hot paths; any steady allocation shows up as scavenges.
  const args = ['--max-semi-space-size=1', new URL(import.meta.url).pathname, '--alloc-probe', ...(pilot ? ['--pilot'] : [])]
  const child = spawnSync(process.execPath, args, { encoding: 'utf8', env: process.env, timeout: 300000 })
  const line = child.stdout.trim().split('\n').at(-1) ?? ''
  let probe = null
  try { probe = JSON.parse(line) } catch { console.error(child.stdout, child.stderr) }
  // The gate is the collections; the bytes are printed as they are (#704: the counter this read before, gone in Node
  // 25, printed 0.0; read again it shows the hot paths still allocate a little once warm, without filling the nursery).
  check(!!probe && probe.gcs === 0, probe
    ? `${probe.routes} routes, ${probe.snaps} snaps, ${probe.craters} craters, ${probe.rivals} rival updates, ${probe.lines} three-line rival plans and ${probe.plans} pincer plans: ${probe.gcs} collections of a 1 MB nursery (${probe.allocated} young bytes, ${(probe.allocated / probe.ops).toFixed(1)} a op)`
    : 'allocation probe ran')
  check(!!probe && probe.control >= probe.controlLeast, probe ? `the same child's counter sees a known allocation (${probe.control} bytes counted for at least ${probe.controlLeast})` : 'control ran')
}

if (failures.length) {
  console.error(`\njunction-graph: ${failures.length} failed`)
  process.exit(1)
}
console.log('\njunction-graph: ok')
