// The release build carries the city's junction graph, and it reaches every race (#704, guide/macro-routing.md).
// Reads what the page reads, from a built SF realm (sf/build.mjs):
//   1. the realm record in sf/index.html names the graph (`street.junctions`), and bay/<that file> is there;
//   2. it is a VJG1 graph folded from as many squares as the build's release lists street graphs for;
//   3. every course in sf/races/sf-courses.json can have rivals: its start and every gate lie within GATE_SNAP of an
//      edge, as features/racing.ts `spawnRivals` asks, and a racer has a route from the start through every gate;
//   4. what it costs, without a GPU: bytes on the wire (raw, and Brotli as the build writes it), the time to read it,
//      and the memory the graph and the router's landmark tables hold, measured in a child that counts
//      (young-bytes.mjs) beside that reader's positive control.
//
//   node test/junction-release.mjs [--dist <a built realm>]   (default: engine/dist-sf)
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants } from 'node:zlib'
import { JunctionRouter, readJunctionGraph } from '../page/junction-graph.ts'
import { lapGates, parseCourses } from '../page/racing/courses.ts'
import { CELLS_PER_M, GATE_SNAP } from '../page/features/racing.ts'
import { junctionSquares } from '../sf/junctions.mjs'
import { COUNTING_FLAGS, control, youngUsed } from './young-bytes.mjs'

const ENGINE = dirname(dirname(fileURLToPath(import.meta.url)))
const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const MiB = 1 << 20

// ── The counting child: read and build in a nursery one window cannot fill, then the control ──
if (process.argv.includes('--measure')) {
  const bytes = new Uint8Array(readFileSync(arg('measure')))
  globalThis.gc()
  const before = process.memoryUsage(), youngBefore = youngUsed()
  const graph = readJunctionGraph(bytes)
  const router = new JunctionRouter(graph)
  const young = youngUsed() - youngBefore
  globalThis.gc()
  const after = process.memoryUsage()
  // The bytes the graph and the router hold in typed arrays, counted from the objects themselves (tables nest in arrays).
  const seen = new Set()
  let held = 0
  const walk = (v, depth) => {
    if (ArrayBuffer.isView(v)) { if (!seen.has(v.buffer)) { seen.add(v.buffer); held += v.buffer.byteLength } return }
    if (depth > 0 && v && typeof v === 'object') for (const w of Object.values(v)) walk(w, depth - 1)
  }
  walk({ graph, router }, 4)
  const c = control()
  process.stdout.write(JSON.stringify({ young, arrayBuffers: after.arrayBuffers - before.arrayBuffers, heap: after.heapUsed - before.heapUsed, rss: after.rss - before.rss, held, control: c, landmarks: router.landmarkCount, keep: graph.nodeCount > 0 }))
  process.exit(0)
}

const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const done = () => {
  if (failures.length) { console.error(`\njunction-release: ${failures.length} failed`); process.exit(1) }
  console.log('\njunction-release: ok')
}

const dist = resolve(ENGINE, arg('dist', 'dist-sf'))
const page = join(dist, 'sf', 'index.html')
if (!existsSync(page)) {
  console.error(`junction-release: no built realm at ${dist} (sf/index.html).\n  Build one: node sf/build.mjs (dist-sf), or node sf/build.mjs --fast --out <dir> and pass --dist <dir>.`)
  process.exit(1)
}
console.log(`junction-release: ${dist}`)

// 1. The realm names it and the build wrote it.
const record = /<script type="application\/json" id="realm">(.*?)<\/script>/s.exec(readFileSync(page, 'utf8'))
const realm = record ? JSON.parse(record[1]) : null
const name = realm?.street?.junctions
check(!!name, `the realm record names a junction graph (street.junctions: ${JSON.stringify(name ?? null)})`)
const file = name ? join(dist, 'bay', name) : null
const there = !!file && existsSync(file)
check(there, `the build wrote it (${file ?? 'bay/?'})${there ? '' : ': rebuild with node sf/build.mjs, which folds it from the release'}`)
if (!there) done()

// 2. Folded from the whole release.
const bytes = readFileSync(file)
const pointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
const manifest = JSON.parse(readFileSync(join(dist, 'sf', pointer.manifest), 'utf8'))
const listed = Object.keys(manifest.graph ?? {}).length
let squares = -1
try { squares = junctionSquares(bytes) } catch (e) { check(false, `${file} is a junction graph (${e.message})`) }
check(squares === listed && listed > 0, `it is folded from every square of release ${pointer.release.slice(0, 12)} (${squares} of ${listed})`)

// 3. Every course can have rivals.
const graph = readJunctionGraph(new Uint8Array(bytes))
const router = new JunctionRouter(graph)
const courses = parseCourses(JSON.parse(readFileSync(join(ENGINE, 'sf', 'races', 'sf-courses.json'), 'utf8')))
const route = new Int32Array(graph.edgeCount + 1)
for (const c of courses.courses) {
  const at = (p) => router.nearest(p[0] * CELLS_PER_M, p[1] * CELLS_PER_M, GATE_SNAP)
  const start = at(c.start.at)
  const gates = lapGates(c).map((g) => ({ id: g.id, edge: at(g.at) }))
  const off = gates.filter((g) => g.edge < 0).map((g) => g.id)
  check(start >= 0 && off.length === 0, `${c.name}: the start and all ${gates.length} gates are within ${GATE_SNAP / CELLS_PER_M} m of a road on the graph${off.length ? ` (off: ${off.join(', ')})` : ''}${start < 0 ? ' (the start is off)' : ''}`)
  if (start < 0 || off.length) continue
  // As rivals.ts `start` drives it: from the start's junction to each gate's, in order (a circuit's later laps repeat).
  let from = graph.edgeFrom[start], metres = 0
  const stuck = []
  for (const g of gates) {
    const to = graph.edgeTo[g.edge], n = router.route(from, to, 'racer', route)
    if (n < 0) stuck.push(`${g.id} (${n})`)
    else for (let i = 0; i < n; i++) metres += graph.edgeLen[route[i]] / CELLS_PER_M
    from = to
  }
  check(stuck.length === 0, `${c.name}: a racer has a route from the start through every gate${stuck.length ? ` (none to ${stuck.join(', ')})` : ` (${(metres / 1000).toFixed(1)} km a lap)`}`)
}

// 4. What it costs (reported; the budget is test/phone-memory.mjs `BUDGET.js`).
const br = brotliCompressSync(bytes, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 24, [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length } })
const reads = []
for (let i = 0; i < 7; i++) { const t = performance.now(); readJunctionGraph(new Uint8Array(bytes)); reads.push(performance.now() - t) }
const builds = []
for (let i = 0; i < 3; i++) { const t = performance.now(); new JunctionRouter(graph); builds.push(performance.now() - t) }
const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1]
console.log(`  cost: ${bytes.length} bytes (${(bytes.length / MiB).toFixed(2)} MiB), ${br.length} as Brotli q11 (${(br.length / MiB).toFixed(2)} MiB); read ${median(reads).toFixed(1)} ms, router ${median(builds).toFixed(0)} ms (medians in Node)`)
// Twice: with Node's own nursery for what stays resident, and with the counting one for what passes through it.
const measure = (flags) => {
  const child = spawnSync(process.execPath, [...flags, '--expose-gc', fileURLToPath(import.meta.url), '--measure', file], { encoding: 'utf8' })
  try { return JSON.parse(child.stdout) } catch { return { error: child.stderr.trim().split('\n').pop() } }
}
const plain = measure([]), counted = measure(COUNTING_FLAGS)
check(!plain.error && !counted.error, `the children measured the graph${plain.error || counted.error ? ` (${plain.error ?? counted.error})` : ''}`)
if (!plain.error && !counted.error) {
  check(counted.control.bytes >= counted.control.least, `the young-generation reader sees a known allocation (control: ${counted.control.bytes} bytes counted, at least ${counted.control.least})`)
  const resident = plain.arrayBuffers + plain.heap
  console.log(`  resident once the router has built its ${plain.landmarks} landmark tables: ${(resident / MiB).toFixed(1)} MiB (+${(plain.arrayBuffers / MiB).toFixed(1)} MiB array buffers, of them ${(plain.held / MiB).toFixed(1)} MiB the graph's and router's typed arrays, +${(plain.heap / MiB).toFixed(1)} MiB JS heap; RSS +${(plain.rss / MiB).toFixed(1)} MiB); ${(counted.young / MiB).toFixed(1)} MiB passes through the young generation while it builds`)
}
done()
