// Which roads a car is set down on (#958): street.ts putOnRoad, with no road named, sorted every loaded road (about
// 18,000) by `Math.hypot` from the place and kept 48; on a ROG Ally that sort took 7.6 ms of a 75 ms frame when the
// police called up a cruiser. `nearestRoads` must choose the same roads in the same order (nearest first, ties in the
// order the roads were loaded, as the stable sort over the street's Map left them), for many random cities and places,
// including places far outside the city and cities with fewer roads than asked; and it must count, not time, its work:
// in a city of 40,000 roads it may look at only the roads near the place, and its comparisons must stay within log2 48 (6)
// for each road it looks at (a heap of 48), where the old sort made more than 10 for each road in the city.
//
//   node engine/test/nearest-roads.mjs
import { nearestRoads } from '../page/nearest-roads.ts'

const failures = []
const check = (ok, what) => {
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failures.push(what)
}

let seed = 958
const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32 }
const GRID = 1000, K = 48

/** A city of `n` roads over `span` cells, loaded as the street loads them: some squares dropped and loaded again (last
 *  in the order), some keys loaded twice (keeping their place, the old road left filed in the grid). */
function city(n, span) {
  const roads = new Map(), grid = new Map()
  let seq = 0
  const file = (r) => {
    for (let gx = Math.floor(r.x0 / GRID); gx <= Math.floor(r.x1 / GRID); gx++) for (let gz = Math.floor(r.z0 / GRID); gz <= Math.floor(r.z1 / GRID); gz++) {
      const k = `${gx},${gz}`
      let l = grid.get(k); if (!l) grid.set(k, l = []); l.push(r)
    }
  }
  let last = null
  const make = (key) => {
    // A line of two to four points; its middle is the point half way along it (on it, so inside its box). Some lie
    // along the one before (a road both ways), so ties in distance happen.
    let pts = [[rand() * span, rand() * span]]
    const parts = 1 + Math.floor(rand() * 3)
    for (let i = 0; i < parts; i++) { const [x, z] = pts.at(-1); pts.push([x + (rand() - 0.5) * 1600, z + (rand() - 0.5) * 1600]) }
    if (last && rand() < 0.1) pts = last
    last = pts
    const lens = pts.slice(1).map((p, i) => Math.hypot(p[0] - pts[i][0], p[1] - pts[i][1])), len = lens.reduce((a, b) => a + b, 0)
    let left = len / 2, mx = pts[0][0], mz = pts[0][1]
    for (let i = 0; i < lens.length; i++) {
      if (left <= lens[i]) { const t = lens[i] ? left / lens[i] : 0; mx = pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t; mz = pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t; break }
      left -= lens[i]
    }
    const xs = pts.map((p) => p[0]), zs = pts.map((p) => p[1])
    const r = { key, mx, mz, seq: roads.get(key)?.seq ?? seq++, x0: Math.min(...xs), x1: Math.max(...xs), z0: Math.min(...zs), z1: Math.max(...zs), ok: rand() < 0.8 }
    roads.set(key, r)
    file(r)
  }
  for (let i = 0; i < n; i++) make(`r${i}`)
  for (let i = 0; i < n / 20; i++) { const key = `r${Math.floor(rand() * n)}`; if (roads.delete(key)) make(key) }
  for (let i = 0; i < n / 50; i++) make(`r${Math.floor(rand() * n)}`)
  return { roads, grid }
}

/** What putOnRoad did before: every open road, sorted (stably) by distance, the first K kept. */
function oldWay(roads, x, z, count) {
  const c = [...roads.values()].filter((r) => r.ok)
  c.sort((a, b) => { count.compared++; return Math.hypot(a.mx - x, a.mz - z) - Math.hypot(b.mx - x, b.mz - z) })
  return c.slice(0, K)
}

const newWay = ({ roads, grid }, x, z, count) => nearestRoads({
  k: K, x, z, grid: GRID, maxRing: 24, count,
  bucket: (gx, gz) => grid.get(`${gx},${gz}`), all: () => roads.values(),
  ok: (r) => r.ok && roads.get(r.key) === r,
}, [])

let same = 0, asks = 0, ties = 0
for (let c = 0; c < 12; c++) {
  const n = [30, 500, 3000, 12000][c % 4], span = [5000, 20000, 60000, 120000][c % 4]
  const town = city(n, span)
  for (let a = 0; a < 40; a++) {
    // Places in the city, at its edge, and far outside it.
    const far = a % 10 === 9 ? 3 : 1
    const x = (rand() * 1.4 - 0.2) * span * far, z = (rand() * 1.4 - 0.2) * span * far
    const wantRoads = oldWay(town.roads, x, z, { compared: 0 }), want = wantRoads.map((r) => r.key).join()
    for (let i = 1; i < wantRoads.length; i++) if (Math.hypot(wantRoads[i].mx - x, wantRoads[i].mz - z) === Math.hypot(wantRoads[i - 1].mx - x, wantRoads[i - 1].mz - z)) ties++
    const got = newWay(town, x, z, undefined).map((r) => r.key).join()
    asks++
    if (got === want) same++
    else if (asks - same <= 3) console.log(`    city ${c} (${n} roads) at ${x.toFixed(0)}, ${z.toFixed(0)}:\n      old ${want.slice(0, 200)}\n      new ${got.slice(0, 200)}`)
  }
}
check(ties > 50, `ties in distance among the chosen (${ties}), so their order is tested`)
check(same === asks, `the same roads in the same order as the old sort in ${same} of ${asks} asks (12 random cities of 30 to 12,000 roads, places inside, at the edge and far outside)`)

// The work, counted: a dense city of 40,000 roads (about 18,000 are loaded round a player in San Francisco).
const big = city(40000, 120000)
let worstLooked = 0, worstPerLooked = 0, oldPerRoad = Infinity
for (let a = 0; a < 20; a++) {
  const x = 10000 + rand() * 100000, z = 10000 + rand() * 100000
  const count = { compared: 0, looked: 0 }, old = { compared: 0 }
  const got = newWay(big, x, z, count), want = oldWay(big.roads, x, z, old)
  if (got.map((r) => r.key).join() !== want.map((r) => r.key).join()) check(false, `big city at ${x.toFixed(0)}, ${z.toFixed(0)}: same roads`)
  worstLooked = Math.max(worstLooked, count.looked)
  worstPerLooked = Math.max(worstPerLooked, count.compared / count.looked)
  oldPerRoad = Math.min(oldPerRoad, old.compared / big.roads.size)
}
const heapBound = Math.ceil(Math.log2(K))
check(worstLooked < big.roads.size / 20, `looks at the roads near the place only: at most ${worstLooked} of ${big.roads.size}`)
check(worstPerLooked <= heapBound, `at most ${worstPerLooked.toFixed(1)} comparisons for each road looked at (bound log2 ${K} = ${heapBound}; it does not grow with the city)`)
check(oldPerRoad > heapBound, `the old sort made at least ${oldPerRoad.toFixed(1)} comparisons for every road in the city (so the bound tells the two apart)`)

console.log(failures.length ? `FAIL nearest-roads: ${failures.length}` : 'ok nearest-roads')
process.exit(failures.length ? 1 : 0)
