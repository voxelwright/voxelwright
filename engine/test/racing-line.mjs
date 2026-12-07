// The racing line keeps to the race's own side of a two-way road (#704, Gate 3). Gate 2's line was the junction graph's
// drawn lines, and a two-way road's drawn line is its centre line: the double yellow. The pilot drove it, and near the
// Broadway Tunnel's east portal (about 1530 m) it ran left of the yellow, into the oncoming lanes; the route arrow aims
// along the same line, and a reset stands on it. Here the whole of Bay to Broadway's line (features/racing.ts
// `racingLine`) is walked every 5 m on the pilot squares' junction graph, and on the staged release's when it is here:
//   1. every sample on a two-way road that is not a shortcut, an alley, a plaza or a passage stands at least
//      KEEP_RIGHT_MIN_M right of that road's centre line, the way the race drives it, and no sample stands left of it;
//   2. a sample on a one-way road or a shortcut stays within half a lane of the drawn line (nothing was moved there);
//   3. `keepRightCells` gives half a way's lanes on a two-way road and nothing on the others.
// Junctions (within JUNCTION_M of a node) are set aside: a corner joins two edges' offsets. Section 1 fails on the line
// before this check (every two-way sample stood on the centre line, 0 m).
//
//   node test/racing-line.mjs
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { J_ALLEY, J_ONEWAY, J_PASSAGE, J_PLAZA, J_SHORTCUT, JunctionRouter, readJunctionGraph } from '../page/junction-graph.ts'
import { CELLS_PER_M, RIVALS, gateNodes, keepRightCells, racingLine, slotEdge } from '../page/features/racing.ts'
import { RIVAL_ARCHETYPES, RivalPack } from '../page/racing/rivals.ts'
import { parseCourses } from '../page/racing/courses.ts'
import { LANE_WIDTH_CELLS } from '../page/traffic-ai.ts'

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const ROOT = new URL('../../', import.meta.url).pathname

/** The least a two-way sample stands right of the centre line (m): a 1-lane way's racing line is 1.65 m right of it. */
const KEEP_RIGHT_MIN_M = 1.0
/** Samples this close to a junction (m) are set aside: a corner joins two edges' offsets. */
const JUNCTION_M = 15
/** A road counts as the one under a sample within this (m), running within 25 degrees of the line. */
const UNDER_M = 6
const LINE_FREE = J_SHORTCUT | J_ALLEY | J_PLAZA | J_PASSAGE

const graphOf = (dir) => {
  const exporter = join(ROOT, 'engine/bay/junction_graph.py')
  const tag = createHash('sha256').update(dir).update(readFileSync(exporter)).digest('hex').slice(0, 16)
  const cacheDir = join(tmpdir(), 'voxelwright-junctions')
  mkdirSync(cacheDir, { recursive: true })
  const vjg = join(cacheDir, `${tag}.vjg`)
  if (!existsSync(vjg)) execFileSync('python3', [exporter, dir, vjg], { encoding: 'utf8' })
  return readJunctionGraph(new Uint8Array(readFileSync(vjg)))
}

const doc = parseCourses(JSON.parse(readFileSync(join(ROOT, 'engine/sf/races/sf-courses.json'), 'utf8')))
const course = doc.courses.find((c) => c.id === 'bay-to-broadway')
const graphs = [['pilot squares', join(ROOT, 'engine/sf/pilot-graph')]]
const release = process.env.VW_SF_RELEASE ?? join(homedir(), '.village/engine/bay/450-city-paint/sf/releases', doc.release)
if (existsSync(join(release, 'graph'))) graphs.push(['staged release', join(release, 'graph')])
else console.log(`  (no staged release at ${release}: the pilot squares only)`)

console.log('3. keepRightCells')
check(keepRightCells(0, 1) === LANE_WIDTH_CELLS / 2 && keepRightCells(0, 2) === LANE_WIDTH_CELLS, 'a two-way road: half its way\'s lanes (1 lane 1.65 m, 2 lanes 3.3 m)')
check([J_ONEWAY, J_SHORTCUT, J_ALLEY, J_PLAZA, J_PASSAGE].every((f) => keepRightCells(f, 2) === 0), 'a one-way road, a shortcut, an alley, a plaza, a passage: the drawn line')

for (const [name, dir] of graphs) {
  console.log(`1-2. Bay to Broadway's line on the ${name}`)
  const g = graphOf(dir), router = new JunctionRouter(g)
  const line = racingLine(router, course)
  // The pilot squares are six of the city's; Bay to Broadway's two ends (the Ferry Building, Hyde at Beach) lie outside
  // them, so a course that cannot route there is not a fault of the course. The staged release holds the whole city.
  const squares = new Set(readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)))
  const inSquares = ([x, z]) => squares.has(`${((Math.floor((x + 500_000 - 700) / 1000) * 1000 + 700) / 1000).toFixed(1)}_${((Math.floor((4_250_000 - z - 500) / 1000) * 1000 + 500) / 1000).toFixed(1)}`)
  const outside = [course.start, ...course.checkpoints, course.finish].filter((p) => !inSquares(p.at))
  if (!line && outside.length) { console.log(`     (${outside.length} of the course's points lie outside the ${name}: not routed there)`); continue }
  check(!!line, `the course routes on the ${name}`)
  if (!line) continue
  // Every edge segment, bucketed by 50 m.
  const B = 500, buckets = new Map()
  const key = (bx, bz) => bx * 100003 + bz
  for (let e = 0; e < g.edgeCount; e++) for (let k = g.pointStart[e]; k + 1 < g.pointStart[e + 1]; k++) {
    const x0 = Math.min(g.pointX[k], g.pointX[k + 1]), x1 = Math.max(g.pointX[k], g.pointX[k + 1]), z0 = Math.min(g.pointZ[k], g.pointZ[k + 1]), z1 = Math.max(g.pointZ[k], g.pointZ[k + 1])
    for (let bx = Math.floor(x0 / B); bx <= Math.floor(x1 / B); bx++) for (let bz = Math.floor(z0 / B); bz <= Math.floor(z1 / B); bz++) {
      const list = buckets.get(key(bx, bz)); if (list) list.push(e, k); else buckets.set(key(bx, bz), [e, k])
    }
  }
  const nodes = new Map()
  for (let i = 0; i < g.nodeCount; i++) { const k = key(Math.floor(g.nodeX[i] / B), Math.floor(g.nodeZ[i] / B)); const l = nodes.get(k); if (l) l.push(i); else nodes.set(k, [i]) }
  const nearJunction = (x, z) => {
    for (let bx = Math.floor(x / B) - 1; bx <= Math.floor(x / B) + 1; bx++) for (let bz = Math.floor(z / B) - 1; bz <= Math.floor(z / B) + 1; bz++)
      for (const i of nodes.get(key(bx, bz)) ?? []) if (Math.hypot(g.nodeX[i] - x, g.nodeZ[i] - z) < JUNCTION_M * CELLS_PER_M) return true
    return false
  }
  /** The road under (x, z) running along (tx, tz) either way: its edge, the side (m, + right of the line's way) the point stands of it. */
  const under = (x, z, tx, tz) => {
    let best = UNDER_M * CELLS_PER_M, out = null
    for (let bx = Math.floor(x / B) - 1; bx <= Math.floor(x / B) + 1; bx++) for (let bz = Math.floor(z / B) - 1; bz <= Math.floor(z / B) + 1; bz++) {
      const list = buckets.get(key(bx, bz)) ?? []
      for (let i = 0; i < list.length; i += 2) {
        const e = list[i], k = list[i + 1], ax = g.pointX[k], az = g.pointZ[k], dx = g.pointX[k + 1] - ax, dz = g.pointZ[k + 1] - az, l = Math.hypot(dx, dz)
        if (l < 1 || Math.abs((dx * tx + dz * tz) / l) < 0.9) continue
        const u = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (l * l))), d = Math.hypot(ax + u * dx - x, az + u * dz - z)
        if (d >= best) continue
        best = d
        // Right of the line's way: the side of the drawn line, with the line's direction.
        const way = Math.sign(dx * tx + dz * tz), side = (((x - ax) * dz - (z - az) * dx) / l) * -way
        out = { e, side: side / CELLS_PER_M }
      }
    }
    return out
  }
  const n = line.length / 2
  let twoWay = 0, oneWay = 0, junctions = 0, offRoad = 0, worst = Infinity, worstAt = null, leftOf = 0, movedOneWay = 0
  let along = 0, next = 0
  for (let i = 0; i + 1 < n; i++) {
    const ax = line[2 * i], az = line[2 * i + 1], dx = line[2 * i + 2] - ax, dz = line[2 * i + 3] - az, l = Math.hypot(dx, dz)
    if (l < 1) continue
    for (; next <= along + l; next += 5 * CELLS_PER_M) {
      const u = (next - along) / l, x = ax + dx * u, z = az + dz * u
      if (nearJunction(x, z)) { junctions++; continue }
      const r = under(x, z, dx / l, dz / l)
      if (!r) { offRoad++; continue }
      if (g.edgeFlags[r.e] & (J_ONEWAY | LINE_FREE)) { oneWay++; if (Math.abs(r.side) > LANE_WIDTH_CELLS / 2 / CELLS_PER_M) movedOneWay++; continue }
      twoWay++
      if (r.side < worst) { worst = r.side; worstAt = [Math.round(x / CELLS_PER_M), Math.round(z / CELLS_PER_M), Math.round(next / CELLS_PER_M)] }
      if (r.side < 0) leftOf++
    }
    along += l
  }
  console.log(`     ${Math.round(along / CELLS_PER_M)} m: ${twoWay} samples on two-way roads, ${oneWay} on one-way roads or shortcuts, ${junctions} at junctions, ${offRoad} with no road under them`)
  check(twoWay > 50, `the walk found the two-way roads (${twoWay} samples)`)
  check(worst >= KEEP_RIGHT_MIN_M, `every two-way sample stands ${KEEP_RIGHT_MIN_M} m or more right of the centre line (least ${worst.toFixed(2)} m${worstAt ? ` at x ${worstAt[0]} z ${worstAt[1]}, ${worstAt[2]} m along` : ''})`)
  check(leftOf === 0, `no sample stands left of a two-way road's centre line (${leftOf})`)
  check(movedOneWay === 0, `a one-way road's or a shortcut's samples stay on the drawn line (${movedOneWay} moved)`)

  // 4. The rivals read the same course: `gateNodes` sends each pack car through every gate, so the pack runs the way
  // the line does. Four rivals driven by the pack from the start (no street cars carry them here) take the Chestnut
  // gate and then stay on Hyde Street down to the finish. (The police, `PursuitDirector`, read no course: they take the
  // router and the player's place, and chase wherever the player drives.)
  const cell = (m) => m * CELLS_PER_M
  const heading = Math.atan2(-Math.cos((course.start.headingDeg * Math.PI) / 180), Math.sin((course.start.headingDeg * Math.PI) / 180))
  const startEdge = router.nearest(cell(course.start.at[0]), cell(course.start.at[1]), 600, 0, Math.cos(heading), Math.sin(heading))
  const gateJunctions = startEdge >= 0 ? gateNodes(router, course, g.edgeFrom[startEdge]) : null
  check(!!gateJunctions && gateJunctions.length === course.checkpoints.length + 1, `the rivals' junctions: one for every gate and the finish (${gateJunctions?.length ?? 0} of ${course.checkpoints.length + 1})`)
  if (gateJunctions) {
    const turn = course.checkpoints.at(-1), end = course.finish
    const pack = new RivalPack(router, Array.from({ length: RIVALS }, (_, i) => ({ archetype: RIVAL_ARCHETYPES[i % RIVAL_ARCHETYPES.length], seed: 101 + i * 17 })))
    check(pack.start(gateJunctions, g.edgeFrom[startEdge], -1, 0), 'the pack plans its first leg')
    for (let i = 0; i < RIVALS; i++) { pack.street[i] = 0; slotEdge(pack, i, { x: cell(course.start.at[0]), z: cell(course.start.at[1]), heading }) }
    pack.held = false
    const toTurn = Array(RIVALS).fill(Infinity), straySince = Array(RIVALS).fill(0)
    /** Metres from (x, z) to the segment from the Chestnut gate to the finish: Hyde Street runs straight between them. */
    const hyde = (x, z) => {
      const ax = turn.at[0], az = turn.at[1], dx = end.at[0] - ax, dz = end.at[1] - az, u = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / (dx * dx + dz * dz)))
      return Math.hypot(ax + u * dx - x, az + u * dz - z)
    }
    let ms = 0
    while (ms < 20 * 60_000 && !Array.from({ length: RIVALS }, (_, i) => pack.finished(i)).every(Boolean)) {
      ms += 50; pack.step(ms)
      for (let i = 0; i < RIVALS; i++) {
        const x = pack.x[i] / CELLS_PER_M, z = pack.z[i] / CELLS_PER_M
        if (!pack.finished(i)) { toTurn[i] = Math.min(toTurn[i], Math.hypot(x - turn.at[0], z - turn.at[1])); if (toTurn[i] <= turn.radiusM && hyde(x, z) > 25) straySince[i]++ }
      }
    }
    const done = Array.from({ length: RIVALS }, (_, i) => pack.finished(i)).filter(Boolean).length
    check(done === RIVALS, `all ${RIVALS} rivals finish (${(ms / 60000).toFixed(1)} min)`)
    check(toTurn.every((d) => d <= turn.radiusM), `every rival takes the Chestnut gate (closest ${toTurn.map((d) => d.toFixed(1)).join(', ')} m)`)
    check(straySince.every((n) => n === 0), `after that gate no rival leaves Hyde Street (${straySince.reduce((a, b) => a + b, 0)} samples more than 25 m off it)`)
  }
}

console.log(failures.length ? `\nracing-line: ${failures.length} failed` : '\nracing-line: all passed')
process.exit(failures.length ? 1 : 0)
