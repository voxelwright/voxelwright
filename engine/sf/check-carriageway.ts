// Carriageway only where OSM has a drivable road, and those roads graded as a car can climb them (#364).
//
//   node sf/check-carriageway.ts [--dist dist-sf] [--box x0,z0,x1,z1] [--json report.json] [--strict-grades] [--strict-lanes] [--line x0,z0,x1,z1]
//
// It reads a built San Francisco folder (sf/build.ts: the pinned release under `sf/`, and the kerbs, marks, bridges
// and landmarks under `bay/`) through the core, as the page makes its cells, and checks two things over every lidar
// square (or the box, in cells):
//
// (a) No steep asphalt more than half a road's width from the centreline of an OSM drivable road (the release's
//     street graphs, bridges and tunnels included). Half a width is generous: 1.75 m for each lane of the whole road
//     and 3.5 m for kerbside parking, at least 7 m, and 6 m more for an OSM line drawn off the middle of its kerbs.
//     Samples go every 2 m. An off-road one is steep where the surface
//     rises more than `STEEP` over 2 m either way along x or z; a 40 m square with `CLUSTER` of them fails (the
//     issue's own scan). Flat off-road asphalt (a car park, a wide corner, The Embarcadero's edge) is counted and
//     shown, not failed. Stairs and paths that cross or meet a road are not asphalt, so they cannot trip it.
// (b) Along every drivable way on the ground (no bridge, no tunnel), sampled every metre where the top is asphalt:
//     the rise over 3 m stays under `GRADE`, and the bump stays under `BUMP`. A bump is the second difference of the
//     surface over 3 m steps scaled to a metre (cm): how far one 3 m stretch's grade differs from the next's. A metre
//     apart, the 1 m ground model's own corners give 5 to 12 cm on every hill, Filbert's clean 31% included; over
//     3 m Filbert gives 4.2 cm and the fake ramp at Greenwich Street about 30. Real OSM ways break these limits in
//     every release so far (472 ways in 28814519: steep alleys, a driveway tagged as a road, the ends of overpasses),
//     so (b) lists the worst and fails only with `--strict-grades`.
//
// (c) Known carriageways closed to cars stay asphalt (#580): Market Street at 3rd, `motor_vehicle=no` in OSM, was paved
//     over from kerb to kerb in b029a3e5 (pre-#417 2881451 had 19 m of asphalt across it). Each probe in `KEPT` is a
//     line across the street's middle; every metre of it must be asphalt. Skipped where the release has no tile there.
//
// (d) OSM's drivable roads on the ground are asphalt across their lanes, not pavement (#704): the start of Course 1 had
//     the east half of the northbound Embarcadero baked as a raised pavement slab, because the square's DataSF
//     centrelines had been fetched with `within_box`, which drops a line that runs on past the fetch box. Along every
//     ground segment, every 2 m (its ends left out by half the road's width, so junction corners do not count), samples
//     at the axis and `LANE_SHARE` of the lanes' half width either side must not be concrete (the pavement's material).
//     Only through streets (`THROUGH`) are read. A 40 m square with `CLUSTER` or more such samples is listed. Grass,
//     rails and paint are not counted: they are not this fault. Every release so far has some (174 squares over Course
//     1's six squares in 00de7c87: alleys whose lanes OSM guessed, tunnel approaches, kerbed islands), so (d) lists them
//     and fails only with `--strict-lanes`; the start's probe in (c) fails on its own.
//
// It reads the tiles through this checkout's core (`npm run core`), so a release and a core can be judged apart.
// Every failing place is printed with where it is, so the count is visible. Exit 1 if (a) or (c) fails.
// `--line` prints what the surface is every metre along a line and checks nothing.
import { rulesFile, type ReleasePointer } from './place-rules.ts'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { place } from '../page/bay.ts'
import type { CoreExports } from '../page/core-abi.d.ts'
import type { PlacedLandmark } from './marks.ts'
import type { Point } from './road-surface.ts'
import type { CityManifest, ClassGrid, CoreFile, LoadedTile, SurveyedGraph } from './shapes.ts'

const here = new URL('..', import.meta.url).pathname
const arg = <T extends string | null>(name: string, fallback: T): string | T => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const dist = resolve(here, arg('dist', 'dist-sf'))
const box = arg('box', null)?.split(',').map(Number) ?? null
const STEP = 20 // cells between samples for (a)
const ASPHALT = 6
const CONCRETE = 7 // what the page lays a pavement sample in
// (d): how far either side of an OSM road's axis must be asphalt, as a share of its lanes' half width (1.75 m a lane,
// the lanes of both ways): far enough in to see a carriageway half paved over, short of where parking or a kerb begins.
const LANE_SHARE = 0.6
// (d) reads the streets a car is routed along. A service way (a car park's aisle, a driveway, a loading lane) is often
// paved in concrete for real, and an alley's mapped lane count is a guess.
const THROUGH = /^(motorway|trunk|primary|secondary|tertiary)(_link)?$|^(residential|unclassified)$/
const CLUSTER = 3 // steep off-road samples in one 40 m square: 12 m² of asphalt
const STEEP = 0.25
const GRADE = 0.35
const BUMP = 4 // cm
const ROAD = 0, PAVEMENT = 1
// (c): lines across known carriageways (cells x0, z0, x1, z1), all asphalt. Market Street at 3rd: the middle 8 m.
// The northbound Embarcadero at Course 1's start (#704): 13 m across its three lanes, paved over east of x 532180 in 00de7c87.
const KEPT = [
  { name: 'Market Street at 3rd (#580)', line: [524902, 676109, 524959, 676166] },
  { name: 'The Embarcadero northbound at the Course 1 start (#704)', line: [532130, 665300, 532260, 665300] },
  // Broadway 25 m out of the tunnel's west portal (#704): 12 m across the cut, paved in strips by the bores' DataSF lines.
  { name: 'Broadway out of the west portal, Course 1 at 2150 m (#704)', line: [512300, 666241, 512281, 666123] },
]

const pointer: ReleasePointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
const release = join(dist, 'sf', 'releases', pointer.release)
const manifest: CityManifest = JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8'))
const level0 = manifest.levels.find((l) => l.level === 0)!
const size = level0.size

// ── The roads: each centreline segment once (a two-way road is two directed edges), with all its lanes.
/** A centreline between two OSM nodes, `nodes` in the order of `a` and `b`. `lanes` are both ways'. */
interface Segment { way: string; nodes: number[]; a: Point; b: Point; lanes: number; seen: Set<string>; name: string; highway: string; ground: boolean }
/** With half its width, in cells, as (a) allows it. */
interface Road extends Segment { half: number }
/** A 40 m square of (a) or (d): how many bad samples, and where the first is. */
interface Cluster { n: number; x: number; z: number }
interface NamedWay { name: string; way: string; highway: string }
const segments = new Map<string, Segment>()
for (const name of Object.keys(manifest.graph)) {
  const graph: SurveyedGraph = JSON.parse(readFileSync(join(release, manifest.graph[name].path), 'utf8'))
  // Carriageways closed to cars (`closed`, #580: busways, car-free Market Street) are roads here too; older releases have none.
  for (const r of [...graph.roads, ...(graph.closed ?? [])]) {
    const way = r.id.split('/')[0], ends = r.nodes[0] < r.nodes[1] ? [0, 1] : [1, 0]
    const key = `${way}/${r.nodes[ends[0]]}/${r.nodes[ends[1]]}`
    const had = segments.get(key)
    if (had) { had.lanes += had.seen.has(r.id) ? 0 : r.lanes; had.seen.add(r.id); continue }
    const ground = [r.tunnel, r.bridge].every((v) => v == null || v === 'no')
    segments.set(key, { way, nodes: ends.map((e) => r.nodes[e]), a: r.line[ends[0]], b: r.line[ends[1]], lanes: r.lanes, seen: new Set([r.id]), name: r.name, highway: r.highway, ground })
  }
}
const roads = [...segments.values()] as Road[] // the loop below gives each its half
// Plus 6 m: OSM draws some roads a few metres off the middle of the kerbs (Van Ness Avenue's west carriageway).
for (const r of roads) r.half = Math.max(70, 17.5 * r.lanes + 35) + 60
const BUCKET = 400
const buckets = new Map<number, number[]>()
const bucketKey = (i: number, j: number) => i * 100003 + j
for (const [n, r] of roads.entries()) {
  const reach = r.half + 1
  for (let i = Math.floor((Math.min(r.a[0], r.b[0]) - reach) / BUCKET); i <= Math.floor((Math.max(r.a[0], r.b[0]) + reach) / BUCKET); i++)
    for (let j = Math.floor((Math.min(r.a[1], r.b[1]) - reach) / BUCKET); j <= Math.floor((Math.max(r.a[1], r.b[1]) + reach) / BUCKET); j++) {
      const k = bucketKey(i, j)
      if (!buckets.has(k)) buckets.set(k, [])
      buckets.get(k)!.push(n)
    }
}
const distance = (r: Pick<Segment, 'a' | 'b'>, x: number, z: number) => {
  const [ax, az] = r.a, dx = r.b[0] - ax, dz = r.b[1] - az, len = dx * dx + dz * dz
  const t = len ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / len)) : 0
  return Math.hypot(x - ax - t * dx, z - az - t * dz)
}
/** How far (x, z) lies beyond half the width of the road it is nearest to proportionally (cells; <= 0 is on a road). */
const beyond = (x: number, z: number) => {
  let least = Infinity
  for (const n of buckets.get(bucketKey(Math.floor(x / BUCKET), Math.floor(z / BUCKET))) ?? []) {
    least = Math.min(least, distance(roads[n], x, z) - roads[n].half)
    if (least <= 0) return least
  }
  return least
}

// ── The core, holding what every core of the page holds before it makes a sector, and the tiles as asked for.
const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(join(here, 'page', 'core.wasm'))))).exports as unknown as CoreExports /* what core.wasm exports, from the generated core-abi.d.ts */
if (!api.surface4_at) throw Error('page/core.wasm has no surface4_at: npm run core')
const give = (bytes: Uint8Array, call: () => number, what: string) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (call() < 0) throw Error(`${what} this core does not read`)
}
api.bay_begin()
const bay = join(dist, 'bay')
for (const [file, call] of [['landmarks.bin', api.world_landmark_load], ['tunnels.bin', api.world_tunnel_load], [rulesFile(pointer), api.world_rules_load]] satisfies CoreFile[]) {
  if (call && existsSync(join(bay, file))) give(readFileSync(join(bay, file)), call, file)
}
for (const h of existsSync(join(bay, 'heroes.json')) ? JSON.parse(readFileSync(join(bay, 'heroes.json'), 'utf8')) as PlacedLandmark[] /* build.ts writes it */ : []) {
  if (h.only === 'night') continue
  const at = place(h.at[0], h.at[1]), toward = place(h.toward[0], h.toward[1])
  api.bay_hero(h.sort, Math.round(at.x), Math.round(at.z), Math.round(h.foot * 10), Math.round(Math.atan2(toward.z - at.z, toward.x - at.x) * 1e6))
}
for (const [file, call] of [['marks-squares.bin', api.bay_marks], ['kerbs.bin', api.bay_kerbs], ['bridges.bin', api.bay_bridges]] satisfies CoreFile[]) {
  if (existsSync(join(bay, file))) give(readFileSync(join(bay, file)), call, file)
  else console.log(`no ${file} in ${bay}: the check sees the tiles without it`)
}
const held = new Map<string, ClassGrid & { ground: LoadedTile }>() // tile key -> { ground: [gx0, gz0, gstep], cls, tw, tx0, tz0, tstep }, oldest first
/** The tile a column is in, held (at most 120 at once), with its class grid; null where the release has none. */
const tile = (x: number, z: number) => {
  const key = `${Math.floor(x / size)}_${Math.floor(z / size)}`
  let t = held.get(key)
  if (t) { held.delete(key); held.set(key, t); return t }
  if (!level0.tiles[key]) return null
  if (held.size >= 120) {
    const [oldest, o] = held.entries().next().value!
    api.bay_drop(...o.ground)
    held.delete(oldest)
  }
  const bytes = readFileSync(join(release, level0.tiles[key].path))
  const h = new Int32Array(bytes.buffer, bytes.byteOffset, 16)
  give(bytes, api.bay_load, key)
  const [gw, tw] = [h[5], h[9]]
  t = { ground: [h[6], h[7], h[4]], tw, tx0: h[10], tz0: h[11], tstep: h[8], cls: new Uint8Array(bytes.buffer, bytes.byteOffset + 64 + gw * gw * 2 + tw * tw * 2, tw * tw) }
  held.set(key, t)
  return t
}
const asphalt = (x: number, z: number) => tile(x, z) && (api.top_at(x, z) & 15) === ASPHALT

const probe = arg('line', null)?.split(',').map(Number)
if (probe) {
  const [ax, az, bx, bz] = probe, len = Math.hypot(bx - ax, bz - az)
  for (let s = 0; s * 10 <= len; s++) {
    const x = Math.round(ax + ((bx - ax) * s * 10) / len), z = Math.round(az + ((bz - az) * s * 10) / len)
    if (!tile(x, z)) continue
    const kind = api.top_at(x, z)
    console.log(`${s} m [${x}, ${z}] feet ${api.feet_at(x, z)} surface ${(api.surface4_at(x, z) / 4).toFixed(2)} material ${kind & 15} colour ${kind >> 8}`)
  }
  process.exit(0)
}
const t0 = Date.now()

// ── (a) Asphalt where no road is.
const squares = Object.keys(manifest.graph).map((s) => { const [e, n] = s.split('_').map(Number); return [Math.round((e - 500) * 10000), Math.round((4250 - n - 1) * 10000)] })
const keys = new Set<string>()
for (const [x0, z0] of box ? [[box[0], box[1]]] : squares) {
  const [x1, z1] = box ? [box[2], box[3]] : [x0 + 10000, z0 + 10000]
  for (let i = Math.floor(x0 / size); i * size < x1; i++) for (let j = Math.floor(z0 / size); j * size < z1; j++) if (level0.tiles[`${i}_${j}`]) keys.add(`${i}_${j}`)
}
const clusters = new Map<string, Cluster & { far: number; rise: number }>() // 40 m square -> { n, x, z, far }
let samples = 0, offRoad = 0, steep = 0
const excess = new Map<number, number>()
for (const key of [...keys].sort()) {
  const [i, j] = key.split('_').map(Number)
  const [x0, z0] = [box ? Math.max(i * size, box[0]) : i * size, box ? Math.max(j * size, box[1]) : j * size]
  const [x1, z1] = [box ? Math.min((i + 1) * size, box[2]) : (i + 1) * size, box ? Math.min((j + 1) * size, box[3]) : (j + 1) * size]
  const t = tile(i * size, j * size)! // `keys` holds listed tiles only
  for (let z = z0 - (z0 % STEP) + STEP / 2; z < z1; z += STEP) {
    for (let x = x0 - (x0 % STEP) + STEP / 2; x < x1; x += STEP) {
      // Only a road or a pavement sample can be asphalt (a surveyed kerb settles which, bay.rs `surface_with_kerbs`).
      const c = t.cls[Math.floor((z - t.tz0) / t.tstep) * t.tw + Math.floor((x - t.tx0) / t.tstep)] & 7
      if ((c !== ROAD && c !== PAVEMENT) || (api.top_at(x, z) & 15) !== ASPHALT) continue
      samples++
      const out = beyond(x, z)
      if (out <= 0) continue
      offRoad++
      const bin = Math.min(30, Math.ceil(out / 10))
      excess.set(bin, (excess.get(bin) ?? 0) + 1)
      // Past the tile's edge the next tile answers, once it is loaded. Unloaded ground reads as a 23 m drop (#2418).
      if (![[20, 0], [-20, 0], [0, 20], [0, -20]].every(([dx, dz]) => tile(x + dx, z + dz))) continue
      const rise = Math.max(Math.abs(api.surface4_at(x + 20, z) - api.surface4_at(x - 20, z)), Math.abs(api.surface4_at(x, z + 20) - api.surface4_at(x, z - 20))) / 4 / 40
      if (rise <= STEEP) continue
      steep++
      const k = `${Math.floor(x / 400)}_${Math.floor(z / 400)}`
      const cell = clusters.get(k) ?? { n: 0, x, z, far: 0, rise: 0 }
      cell.n++
      cell.far = Math.max(cell.far, out)
      cell.rise = Math.max(cell.rise, rise)
      clusters.set(k, cell)
    }
  }
}
const failingA = [...clusters.values()].filter((c) => c.n >= CLUSTER).sort((a, b) => b.n - a.n)
console.log(`(a) ${keys.size} tiles, ${samples} asphalt samples every ${STEP / 10} m; ${offRoad} more than half a road's width from an OSM drivable road, ${steep} of them steeper than ${STEEP * 100}%`)
if (process.argv.includes('--excess')) console.log(`(a) metres beyond half the width: ${[...excess].sort((p, q) => p[0] - q[0]).map(([m, n]) => `${m}:${n}`).join(' ')}`)
console.log(`(a) ${failingA.length} squares of 40 m with ${CLUSTER} or more steep off-road samples (${failingA.reduce((s, c) => s + c.n, 0) * (STEP / 10) ** 2} m² of asphalt):`)
for (const c of failingA) console.log(`    ${c.n} at [${c.x}, ${c.z}] (cells x, z), up to ${(c.far / 10).toFixed(0)} m beyond half a road's width, up to ${(c.rise * 100).toFixed(0)}%`)

// ── (b) Each drivable way on the ground, as one line through its segments, every metre.
const ways = new Map<string, Road[]>()
for (const r of roads) if (r.ground) (ways.get(r.way) ?? ways.set(r.way, []).get(r.way)!).push(r)
/** A way's segments as lines of points: from an end (a node on one segment), along each segment once. */
const chains = (list: readonly Segment[]) => {
  const at = new Map<number, Segment[]>()
  for (const r of list) for (const n of r.nodes) (at.get(n) ?? at.set(n, []).get(n)!).push(r)
  const used = new Set<Segment>(), out: Point[][] = []
  const starts = [...at.keys()].sort((p, q) => at.get(p)!.length - at.get(q)!.length)
  for (const start of starts) {
    let node = start, line: Point[] | null = null
    for (;;) {
      const next = at.get(node)!.find((r) => !used.has(r))
      if (!next) break
      used.add(next)
      const forward = next.nodes[0] === node
      line ??= [forward ? next.a : next.b]
      line.push(forward ? next.b : next.a)
      node = forward ? next.nodes[1] : next.nodes[0]
    }
    if (line) out.push(line)
  }
  return out
}
const lines: (NamedWay & { line: Point[]; key: string })[] = []
for (const [way, list] of ways) for (const line of chains(list)) {
  const mid = line[line.length >> 1]
  if (box && (mid[0] < box[0] || mid[0] >= box[2] || mid[1] < box[1] || mid[1] >= box[3])) continue
  if (!box && !keys.has(`${Math.floor(mid[0] / size)}_${Math.floor(mid[1] / size)}`)) continue
  lines.push({ way, line, name: list[0].name, highway: list[0].highway, key: `${Math.floor(mid[0] / size)}_${Math.floor(mid[1] / size)}` })
}
lines.sort((p, q) => (p.key < q.key ? -1 : 1))
const failingB: (NamedWay & { grade: number; bump: number; at: number[] })[] = []
type Worst = Partial<NamedWay> & { at?: number[] }
let metres = 0, skipped = 0, worstGrade: Worst & { grade: number } = { grade: 0 }, worstBump: Worst & { bump: number } = { bump: 0 }
for (const w of lines) {
  // Every metre along the line, through its corners.
  const ys: (number | null)[] = [], spots: number[][] = []
  let carry = 0
  for (let k = 0; k + 1 < w.line.length; k++) {
    const [a, b] = [w.line[k], w.line[k + 1]], len = Math.hypot(b[0] - a[0], b[1] - a[1])
    for (let s = carry; s <= len; s += 10) {
      const x = Math.round(a[0] + ((b[0] - a[0]) * s) / len), z = Math.round(a[1] + ((b[1] - a[1]) * s) / len)
      spots.push([x, z])
      ys.push(asphalt(x, z) ? api.surface4_at(x, z) : null)
    }
    carry = (((carry - len) % 10) + 10) % 10
  }
  metres += ys.length
  skipped += ys.filter((y) => y === null).length
  let grade = 0, bump = 0, gradeAt = 0, bumpAt = 0
  for (let s = 0; s + 3 < ys.length; s++) {
    if (ys[s] === null || ys[s + 3] === null) continue
    const g = Math.abs(ys[s + 3]! - ys[s]!) / 4 / 30
    if (g > grade) { grade = g; gradeAt = s }
    if (s + 6 >= ys.length || ys[s + 6] === null) continue
    const b = (Math.abs(ys[s]! - 2 * ys[s + 3]! + ys[s + 6]!) * 2.5) / 9
    if (b > bump) { bump = b; bumpAt = s + 3 }
  }
  const named = { name: w.name || '(no name)', way: w.way, highway: w.highway }
  if (grade > worstGrade.grade) worstGrade = { ...named, grade, at: spots[gradeAt] }
  if (bump > worstBump.bump) worstBump = { ...named, bump, at: spots[bumpAt] }
  if (grade >= GRADE || bump > BUMP) failingB.push({ ...named, grade, bump, at: spots[grade >= GRADE ? gradeAt : bumpAt] })
}
console.log(`(b) ${lines.length} ways on the ground, ${metres} m sampled, ${skipped} m of them not asphalt (skipped); steepest ${(worstGrade.grade * 100).toFixed(0)}% (${worstGrade.name}, way ${worstGrade.way}, at [${worstGrade.at}]), largest bump ${worstBump.bump.toFixed(1)} cm (${worstBump.name}, way ${worstBump.way}, at [${worstBump.at}])`)
const strict = process.argv.includes('--strict-grades')
const shown = strict ? failingB.length : 20
console.log(`(b) ${failingB.length} ways steeper than ${GRADE * 100}% over 3 m or with a bump over ${BUMP} cm${failingB.length > shown ? `, the ${shown} steepest` : ''}:`)
for (const f of failingB.sort((p, q) => q.grade - p.grade).slice(0, shown)) console.log(`    ${f.name} (${f.highway}, way ${f.way}) ${(f.grade * 100).toFixed(0)}%, bump ${f.bump.toFixed(1)} cm, at [${f.at}]`)
// ── (c) Known carriageways closed to cars, asphalt across their middle.
const failingC: { paved: number; seen: number; name: string; line: number[] }[] = []
for (const k of KEPT) {
  const [ax, az, bx, bz] = k.line, len = Math.hypot(bx - ax, bz - az)
  if (box && (ax < box[0] || ax >= box[2] || az < box[1] || az >= box[3])) continue
  let seen = 0, paved = 0
  for (let s = 0; s * 10 <= len; s++) {
    const x = Math.round(ax + ((bx - ax) * s * 10) / len), z = Math.round(az + ((bz - az) * s * 10) / len)
    if (!tile(x, z)) continue
    seen++
    if (!asphalt(x, z)) paved++
  }
  console.log(`(c) ${k.name}: ${seen ? `${seen - paved} of ${seen} m asphalt` : 'no tile, skipped'}`)
  if (paved) failingC.push({ ...k, paved, seen })
}
// ── (d) Pavement across an OSM road's lanes.
const paved = new Map<string, Cluster & { name: string; way: string }>() // 40 m square -> { n, x, z, name, way }
let laneSamples = 0, lanePaved = 0
for (const r of roads) {
  if (!r.ground || !THROUGH.test(r.highway ?? '')) continue
  const [ax, az] = r.a, dx = r.b[0] - ax, dz = r.b[1] - az, len = Math.hypot(dx, dz)
  const end = Math.max(70, 17.5 * r.lanes + 35), side = LANE_SHARE * 17.5 * r.lanes
  if (len <= 2 * end) continue
  const [ux, uz] = [dx / len, dz / len]
  for (let s = end; s <= len - end; s += STEP) {
    for (const o of [-side, 0, side]) {
      const x = Math.round(ax + ux * s - uz * o), z = Math.round(az + uz * s + ux * o)
      if (box && (x < box[0] || x >= box[2] || z < box[1] || z >= box[3])) continue
      if (!box && !keys.has(`${Math.floor(x / size)}_${Math.floor(z / size)}`)) continue
      if (!tile(x, z)) continue
      laneSamples++
      if ((api.top_at(x, z) & 15) !== CONCRETE) continue
      lanePaved++
      const k = `${Math.floor(x / 400)}_${Math.floor(z / 400)}`
      const cell = paved.get(k) ?? { n: 0, x, z, name: r.name || '(no name)', way: r.way }
      cell.n++
      paved.set(k, cell)
    }
  }
}
const failingD = [...paved.values()].filter((c) => c.n >= CLUSTER).sort((a, b) => b.n - a.n)
console.log(`(d) ${laneSamples} samples across the lanes of OSM roads on the ground, ${lanePaved} of them pavement; ${failingD.length} squares of 40 m with ${CLUSTER} or more:`)
for (const c of failingD.slice(0, 40)) console.log(`    ${c.n} at [${c.x}, ${c.z}] (cells x, z), ${c.name} (way ${c.way})`)
if (failingD.length > 40) console.log(`    and ${failingD.length - 40} more`)

const report = arg('json', null)
if (report) writeFileSync(report, JSON.stringify({ release: pointer.release, a: failingA, b: failingB, c: failingC, d: failingD }, null, 1))
const strictLanes = process.argv.includes('--strict-lanes')
const failed = failingA.length + failingC.length + (strictLanes ? failingD.length : 0) + (strict ? failingB.length : 0)
console.log(`${failed ? 'FAIL' : 'pass'}: release ${pointer.release.slice(0, 12)}, ${failingA.length} squares of steep off-road asphalt, ${failingC.length} known carriageways not asphalt, ${failingD.length} squares of road lanes paved over${strictLanes ? '' : ' (listed, not failed)'}, ${failingB.length} ways too steep or bumpy${strict ? '' : ' (listed, not failed)'} (${((Date.now() - t0) / 1000).toFixed(0)} s)`)
process.exit(failed ? 1 : 0)
