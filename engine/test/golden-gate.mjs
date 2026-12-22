// The Golden Gate driven end to end in the world's cells (#1120). Reads a built San Francisco realm through this
// checkout's core, as the page makes it (the landmarks placed from bay/heroes.json, the level-0 tiles under them),
// and judges what a car meets, not the formula that made it:
//   1. drive lines: every lane (three each way) from the Toll Plaza over the span to the Marin landing, through the
//      connector, round the turning bay's island and back onto the other carriageway: no gap, no riser of more than one
//      10 cm cell between samples 25 cm apart, no lump or hole against the roadway's own height, nothing standing in
//      the lane below 2.6 m, and its grade turning no more than 2% between one 16 m stretch and the next (the old south
//      approach broke from 1.2% to 8.4% at the anchorage and from 8.4% to 3% at the plaza);
//   2. the rails: on both sides of the deck, every 25 cm from the plaza's mouth barriers to the landing, solid a metre
//      over the roadway;
//   3. the Marin end is closed: from the northern deck a car may go anywhere its wheels take it (three cells up from
//      one 10 cm column to the next, any drop down)
//      and must stay on the deck or the turnaround: a flood fill over the world's columns finds no way off past its
//      barriers, round them, or down off its fill, and does find its way round the island;
//   4. the two mouths beside the deck at the Toll Plaza are closed: a barrier at least 75 cm over the ground under it
//      and in front of it every 10 cm from the deck's rail out to the closure's end;
//   5. the south approach's surroundings: under and beside the viaduct (15 to 30 m off 101's line) no asphalt and no
//      lidar block stands (the tile's doubled carriageway and the old viaduct footing), and the abutment at the plaza
//      is solid from the roadway down to the ground (nothing floats).
// The rule's geometry is asked of the core (`hero_gg`), never copied here.
//
//   node test/golden-gate.mjs [--dist <a built realm>] [--world <core.wasm to read the cells from>]
//   (default: engine/dist-sf; the cells from page/core.wasm. --world another build's core, e.g. main's, to see
//   what this check says of it: the geometry still comes from page/core.wasm.)
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { place } from '../page/bay.ts'

// Read the single-source Golden Gate probe table emitted by `engine/sf/landmark-baker` directly from `heroes.rs`
// (no JS formula mirror).
const ggTable = JSON.parse(readFileSync(join(dirname(dirname(fileURLToPath(import.meta.url))), 'sf', 'landmarks', 'golden-gate-table.json'), 'utf8'))
function sampleGgRow(u) {
  const f = (u - ggTable.u0) / ggTable.du
  const last = ggTable.samples.length - 1
  if (f <= 0) return ggTable.samples[0]
  if (f >= last) return ggTable.samples[last]
  const i = Math.floor(f), t = f - i
  const a = ggTable.samples[i], b = ggTable.samples[i + 1]
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t]
}
const SCALAR_KEYS = { 8: 'SOUTH', 9: 'NORTH', 10: 'PLANE', 11: 'BAY_D', 12: 'BAY_RO', 13: 'BAY_RI', 14: 'BAR_TOP', 15: 'MOUTH_OUT', 16: 'ABUT', 17: 'MOUTH_U', 18: 'TOWER', 19: 'BALCONY_LONG', 20: 'BALCONY_OUT' }
function ggProbe(which, u = 0, w = 0) {
  if (which in SCALAR_KEYS) return ggTable.scalars[SCALAR_KEYS[which]]
  const { NORTH, PLANE, BAY_D, BAY_RO, MOUTH_U } = ggTable.scalars
  const [dx, dy] = ggTable.gtDir
  const du = u - NORTH, dw = w - ggTable.gtP0w
  const a = du * dx + dw * dy, o = du * -dy + dw * dx
  if (which === 3) return a
  if (which === 4) return o
  if (which === 5) {
    if (u < NORTH - 1) return -Infinity
    const conn = a <= BAY_D ? PLANE - Math.abs(o) : -Infinity
    return Math.max(conn, BAY_RO - Math.hypot(a - BAY_D, o))
  }
  if (which === 6 || which === 7) {
    const long = Math.hypot(1, ggTable.mouthTurn)
    const along = ((u - MOUTH_U) + (w - ggTable.mouthW0) * ggTable.mouthTurn) / long
    const out = Math.abs(((w - ggTable.mouthW0) - (u - MOUTH_U) * ggTable.mouthTurn) / long) - PLANE - 0.2
    return which === 6 ? along : out
  }
  const [lw, slope, roadCenter, plazaSlopeW] = sampleGgRow(u)
  if (which === 2) return lw
  if (which === 1) return (w - lw) / Math.hypot(1, slope)
  if (which === 0) return roadCenter + plazaSlopeW * (w - lw)
  return NaN
}

const ENGINE = dirname(dirname(fileURLToPath(import.meta.url)))
const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }
const t0 = Date.now()

const dist = resolve(ENGINE, arg('dist', 'dist-sf'))
if (!existsSync(join(dist, 'sf', 'current.json'))) {
  console.error(`golden-gate: no built realm at ${dist}.\n  Build one: node sf/build.mjs (dist-sf), or pass --dist <dir>.`)
  process.exit(1)
}
const pointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
const release = join(dist, 'sf', dirname(pointer.manifest))
const level0 = JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8')).levels.find((l) => l.level === 0)

const load = async (path) => (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(path)))).exports
const worldPath = resolve(ENGINE, arg('world', join(ENGINE, 'page', 'core.wasm')))
const api = await load(worldPath)
console.log(`golden-gate: ${dist}, cells from ${worldPath}`)
const gg = (which, u = 0, w = 0) => ggProbe(which, u, w)
const [SOUTH, NORTH, PLANE, BAY_D, BAY_RO, BAY_RI, BAR_TOP, MOUTH_OUT, ABUT, MOUTH_U, TOWER, BALCONY_LONG, BALCONY_OUT] = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20].map((k) => gg(k))

// ── The world, as the page makes it.
const give = (bytes, call, what) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (call() < 0) throw Error(`${what}: this core does not read it (npm run core)`)
}
api.bay_begin()
for (const [file, call] of [['landmarks.bin', api.world_landmark_load], ['tunnels.bin', api.world_tunnel_load], ['rules.bin', api.world_rules_load]]) {
  if (call && existsSync(join(dist, 'bay', file))) give(readFileSync(join(dist, 'bay', file)), call, file)
}
let frame = null
for (const h of JSON.parse(readFileSync(join(dist, 'bay', 'heroes.json'), 'utf8'))) {
  if (h.only === 'night') continue
  const at = place(h.at[0], h.at[1]), toward = place(h.toward[0], h.toward[1])
  const turn = Math.round(Math.atan2(toward.z - at.z, toward.x - at.x) * 1e6)
  api.bay_hero(h.sort, Math.round(at.x), Math.round(at.z), Math.round(h.foot * 10), turn)
  // The core turns by f32 cos/sin of its millionths; the difference to these is far under a cell over 1.5 km.
  if (h.sort === 2) frame = { x: Math.round(at.x), z: Math.round(at.z), foot: Math.round(h.foot * 10), c: Math.cos(turn * 1e-6), s: Math.sin(turn * 1e-6) }
}
if (!frame) { console.error('golden-gate: bay/heroes.json has no Golden Gate (sort 2)'); process.exit(1) }
for (const [file, call] of [['marks-squares.bin', api.bay_marks], ['kerbs.bin', api.bay_kerbs], ['bridges.bin', api.bay_bridges]]) {
  if (existsSync(join(dist, 'bay', file))) give(readFileSync(join(dist, 'bay', file)), call, file)
}
const held = new Set()
const hold = (x, z) => {
  const ti = Math.floor(x / level0.size), tj = Math.floor(z / level0.size)
  if (held.has(`${ti}_${tj}`)) return
  held.add(`${ti}_${tj}`)
  for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
    const key = `${ti + di}_${tj + dj}`
    if (held.has(`+${key}`)) continue
    held.add(`+${key}`)
    if (level0.tiles[key]) give(readFileSync(join(release, level0.tiles[key].path)), api.bay_load, key)
  }
}
/** The world column under (u, w) in the bridge's frame. */
const column = (u, w) => {
  const x = Math.floor(frame.x + (u * frame.c - w * frame.s) * 10), z = Math.floor(frame.z + (u * frame.s + w * frame.c) * 10)
  hold(x, z)
  return [x, z]
}
/** The middle of world column (x, z) in the bridge's frame: where the rule was asked what that column holds. */
const centre = (x, z) => {
  const dx = (x + 0.5 - frame.x) / 10, dz = (z + 0.5 - frame.z) / 10
  return [dx * frame.c + dz * frame.s, dz * frame.c - dx * frame.s]
}
const ASPHALT = 6, CONCRETE = 7, PLASTER = 9, LEAVES = 13, ROOFING = 14
/** A jersey barrier's kind, as the rule makes it (kind(CONCRETE, grey(4))). */
const JERSEY = CONCRETE | (5 << 8)
/** The surface a wheel meets at (u, w) between `hi` and `lo` metres (the top of the first solid cell from `hi` down, under
 * any leaves when `leafless`), or null. */
const top = (u, w, hi, lo, leafless = false) => {
  const [x, z] = column(u, w)
  for (let y = Math.ceil(hi * 10) + frame.foot; y >= Math.floor(lo * 10) + frame.foot; y--) {
    if (api.world_solid(x, y, z) && !(leafless && (api.world_kind(x, y, z) & 15) === LEAVES)) return { h: (y - frame.foot + 1) * 0.1, kind: api.world_kind(x, y, z) & 15, x, y, z }
  }
  return null
}
const clearAbove = (t, from, to) => {
  for (let y = t.y + Math.round(from * 10); y <= t.y + Math.round(to * 10); y++) if (api.world_solid(t.x, y, t.z)) return false
  return true
}

// ── 1. Drive lines. 101's line by u (its centre w and the way it runs), and the point `o` square off it, as the rule
// measures it (where the line bends, a step along the square from u alone lands short of `o`).
const onLine = (u, o) => {
  const turn = (gg(2, u + 0.5) - gg(2, u - 0.5)), long = Math.hypot(1, turn)
  let p = [u - o * turn / long, gg(2, u) + o / long]
  for (let k = 0; k < 3; k++) { const e = o - gg(1, ...p); p = [p[0] - e * turn / long, p[1] + e / long] }
  return p
}
const P0 = [NORTH, gg(2, NORTH)]
const DIR = (() => { const d = [1, gg(2, NORTH + 10) - gg(2, NORTH + 9)], l = Math.hypot(...d); return [d[0] / l, d[1] / l] })()
const ACROSS = [-DIR[1], DIR[0]]
const bay = (a, o) => [P0[0] + DIR[0] * a + ACROSS[0] * o, P0[1] + DIR[1] * a + ACROSS[1] * o]
const LANES = [1.9, 5.1, 8.4]
/** A lane `o` out from the plaza to the landing, the connector to `a` = BAY_D - turn, round the island and back on -o. */
function driveLine(o) {
  const pts = []
  for (let u = SOUTH - 10; u < NORTH - 1; u += 0.25) pts.push(onLine(u, o))
  const a0 = gg(3, ...pts[pts.length - 1]), turn = 14
  for (let a = a0 + 0.25; a <= BAY_D - turn; a += 0.25) pts.push(bay(a, o))
  // Round the far side of the island: from (-turn, o) down through (r, 0) to (-turn, -o).
  const r = Math.hypot(turn, o), from = Math.atan2(o, -turn), to = Math.atan2(-o, -turn)
  for (let t = from; t >= to; t -= 0.25 / r) { const p = bay(BAY_D + r * Math.cos(t), r * Math.sin(t)); p.arc = true; pts.push(p) }
  for (let a = BAY_D - turn; a > a0; a -= 0.25) pts.push(bay(a, -o))
  for (let u = NORTH - 1; u >= SOUTH - 10; u -= 0.25) pts.push(onLine(u, -o))
  return pts
}
const kinkWindow = 16
let worstStep = 0, worstKink = 0, gaps = 0, lumps = 0, snags = 0, offRoad = 0
const said = [], noted = new Map()
/** Says where a fault is, the first four of each sort (GG_NOTES=<n> for more). */
const shown = Number(process.env.GG_NOTES ?? 4)
const note = (sort, what) => { const n = noted.get(sort) ?? 0; noted.set(sort, n + 1); if (n < shown) said.push(`${sort}: ${what}`) }
for (const o of LANES) {
  const pts = driveLine(o), hs = []
  let prev = null
  for (const [u, w] of pts) {
    const want = gg(0, u, w)
    const t = top(u, w, want + 3, want - 3)
    if (!t) { gaps++; note('gap', `at u ${u.toFixed(1)} w ${w.toFixed(1)}`); prev = null; hs.push(NaN); continue }
    hs.push(t.h)
    // At the plaza the ground carries the road where it stands as high as the deck: the deck must not stand over it.
    // South of the landing the wheel is on the plaza's own lanes: what it meets there is the risers' and the grade's to
    // say. Just past it, where the plaza's ground still carries the lanes, that ground may stand a cell over the deck.
    if (u >= SOUTH && (t.h > want + (u < SOUTH + 15 ? 0.25 : 0.15) || t.h < want - 0.15)) { lumps++; note('lump', `surface ${t.h.toFixed(2)} m against the roadway's ${want.toFixed(2)} at u ${u.toFixed(1)} w ${w.toFixed(1)}`) }
    if (![ASPHALT, PLASTER, CONCRETE].includes(t.kind)) { offRoad++; note('kind', `kind ${t.kind} under the wheel at u ${u.toFixed(1)} w ${w.toFixed(1)}`) }
    if (!clearAbove(t, 0.2, 2.6)) { snags++; note('snag', `something in the lane over u ${u.toFixed(1)} w ${w.toFixed(1)}`) }
    if (prev) worstStep = Math.max(worstStep, Math.abs(t.h - prev.h))
    if (prev && Math.abs(t.h - prev.h) > 0.1001) note('riser', `a ${Math.abs(t.h - prev.h).toFixed(2)} m riser at u ${u.toFixed(1)} w ${w.toFixed(1)}`)
    prev = t
  }
  // Grade, fitted (least squares) to the cells' tops over each 16 m of the way, against the distance driven: two tops
  // a cell apart read a 16 m grade only to 0.6%, the fit to a few hundredths. Not round the island: there the lane
  // turns across the bay's grade, which changes its own grade with no bump in the deck (the risers and lumps above
  // watch that deck).
  const along = [0]
  for (let k = 1; k < pts.length; k++) along.push(along[k - 1] + Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]))
  const fit = (from, to) => {
    let n = 0, sx = 0, sy = 0, sxx = 0, sxy = 0
    for (let k = from; k <= to; k++) {
      if (pts[k].arc || !Number.isFinite(hs[k])) return NaN
      const x = along[k] - along[from]
      n++; sx += x; sy += hs[k]; sxx += x * x; sxy += x * hs[k]
    }
    return (n * sxy - sx * sy) / (n * sxx - sx * sx)
  }
  const per = 4, grade = []
  for (let i = 0; i + kinkWindow * per < hs.length; i += per) grade.push(fit(i, i + kinkWindow * per))
  for (let i = 0; i + kinkWindow < grade.length; i++) {
    const turnBy = Math.abs(grade[i + kinkWindow] - grade[i])
    if (Number.isFinite(turnBy) && turnBy > worstKink) worstKink = turnBy
    if (turnBy > 0.02) { const [u, w] = pts[(i + kinkWindow) * per]; note('kink', `the grade turns ${(turnBy * 100).toFixed(1)}% at u ${u.toFixed(0)} w ${w.toFixed(0)}`) }
  }
}
check(gaps === 0, `drive lines: no gap under a wheel (${gaps})`)
check(worstStep <= 0.1001, `drive lines: no riser over one cell between samples 25 cm apart (worst ${worstStep.toFixed(2)} m)`)
check(lumps === 0, `drive lines: the surface is the roadway's own height (${lumps} lumps or holes)`)
check(offRoad === 0, `drive lines: asphalt, paint or concrete under every wheel (${offRoad} elsewhere)`)
check(snags === 0, `drive lines: nothing stands in a lane below 2.6 m (${snags})`)
check(worstKink <= 0.02, `drive lines: the grade turns no more than 2% from one 16 m stretch to the next (worst ${(worstKink * 100).toFixed(1)}%)`)

// ── 2. The deck's rails, both sides, from the Toll Plaza mouths' line, where they join its barriers, to the landing.
// South of it the plaza's own ground meets the deck's edge (one side has no rail there; its ground is level or higher).
// At a tower the rail goes out round the leg: there it is looked for past the leg, so that the leg is not taken for it.
let railGaps = 0
for (let u = MOUTH_U; u < NORTH - 1; u += 0.25) {
  const round = Math.abs(Math.abs(u) - TOWER) < BALCONY_LONG
  for (const side of [-1, 1]) {
    const road = gg(0, ...onLine(u, side * 13.5))
    let high = -Infinity
    for (let o = round ? 17.4 : 13.0; o <= (round ? BALCONY_OUT + 0.21 : 13.91); o += 0.1) { const t = top(...onLine(u, side * o), road + 3, road - 1); if (t) high = Math.max(high, t.h) }
    if (high < road + 1.0) { railGaps++; note('rail', `no rail a metre over the deck at u ${u.toFixed(1)} side ${side}`) }
  }
}
check(railGaps === 0, `rails: a metre high on both sides every 25 cm of the deck (${railGaps} gaps)`)

// ── 3. The Marin end: flood the world's columns from the deck and see where a car can get. A wheel goes from one
// column to the next when the next's top is no more than three cells over this one's, and down any drop; a column it reaches off the deck (to its rails' outer faces) and the turnaround (to its barriers') is a way
// off, and the flood goes no further from it.
{
  const { c, s } = frame, at = (u, w) => [frame.x + (u * c - w * s) * 10, frame.z + (u * s + w * c) * 10]
  const corners = [[1300, -190], [1300, 20], [NORTH + BAY_D + BAY_RO + 20, -190], [NORTH + BAY_D + BAY_RO + 20, 20]].map(([u, w]) => at(u, w))
  const x0 = Math.floor(Math.min(...corners.map((p) => p[0]))), z0 = Math.floor(Math.min(...corners.map((p) => p[1])))
  const nx = Math.ceil(Math.max(...corners.map((p) => p[0]))) - x0 + 1, nz = Math.ceil(Math.max(...corners.map((p) => p[1]))) - z0 + 1
  const UNSEEN = -(2 ** 30), tops = new Int32Array(nx * nz).fill(UNSEEN), seen = new Uint8Array(nx * nz)
  /** The top cell of world column (x, z) near the roadway's height (a car that left it is out whatever it found). */
  const topOf = (k) => {
    if (tops[k] !== UNSEEN) return tops[k]
    const x = x0 + Math.floor(k / nz), z = z0 + (k % nz), [u, w] = centre(x, z), road = gg(0, u, w)
    hold(x, z)
    let y = Math.ceil((road + 4) * 10) + frame.foot
    const low = Math.floor((road - 25) * 10) + frame.foot
    while (y >= low && !api.world_solid(x, y, z)) y--
    return (tops[k] = y)
  }
  const allowed = (x, z) => {
    const [u, w] = centre(x, z)
    return (u < NORTH && Math.abs(gg(1, u, w)) <= PLANE + 0.15) || gg(5, u, w) >= 0
  }
  // Cells a wheel climbs from one column to the next. A car's wheel takes a step of a cell and a half at once (core
  // bodies/living.rs); its body, 30 cm and more over the road, stops at a face higher than its wheels go. Three cells is
  // more than a wheel takes; the barriers hold to four (#1120). GG_CLIMB=<cells> to try another.
  const CLIMB = Number(process.env.GG_CLIMB ?? 3)
  const todo = []
  for (const o of [-5, 5]) {
    const [x, z] = column(...onLine(1302, o)), k = (x - x0) * nz + (z - z0)
    if (!allowed(x, z)) throw Error(`the flood's seed at (${x}, ${z}) is off the deck`)
    seen[k] = 1
    todo.push(k)
  }
  let reached = 0, escapes = 0, edge = 0
  while (todo.length) {
    const k = todo.pop(), x = x0 + Math.floor(k / nz), z = z0 + (k % nz), here = topOf(k)
    reached++
    if (!allowed(x, z)) { escapes++; continue }
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const a = x - x0 + dx, b = z - z0 + dz
      // (The deck runs on south out of the box: that edge is the bridge.)
      if (a < 0 || b < 0 || a >= nx || b >= nz) { if (centre(x, z)[0] > 1310) edge++; continue }
      const n = a * nz + b
      if (seen[n] || topOf(n) > here + CLIMB) continue
      seen[n] = 1
      todo.push(n)
      if (!allowed(x + dx, z + dz)) {
        const [u, w] = centre(x + dx, z + dz)
        note('escape', `a car gets off at u ${u.toFixed(1)} w ${w.toFixed(1)} (from ${((here - frame.foot + 1) * 0.1).toFixed(1)} m to ${((topOf(n) - frame.foot + 1) * 0.1).toFixed(1)} m)`)
      }
    }
  }
  // And it does get round: past the island to the bay's far side.
  const [fx, fz] = column(...bay(BAY_D + BAY_RO - 4, 0)), far = seen[(fx - x0) * nz + (fz - z0)] === 1
  check(far && reached > 200_000, `Marin end: a car drives from the deck round the turnaround's island (${reached} columns reached, far side ${far ? 'reached' : 'not reached'})`)
  check(escapes === 0 && edge === 0, `Marin end: no way off the deck or the turnaround past, round or down off its barriers (${escapes} columns off it, ${edge} at the edge)`)
}

// ── 4. The Toll Plaza mouths: a continuous barrier out from each rail.
{
  const u0 = MOUTH_U
  const w0 = gg(2, u0), turn = gg(2, u0 + 0.5) - gg(2, u0 - 0.5), long = Math.hypot(1, turn)
  const along = [1 / long, turn / long], out = [-turn / long, 1 / long]
  let gaps = 0, worst = Infinity
  for (const side of [-1, 1]) {
    for (let d = 0.05; d < MOUTH_OUT; d += 0.1) {
      const o = side * (PLANE + 0.2 + d)
      const at = (a) => [u0 + along[0] * a + out[0] * o, w0 + along[1] * a + out[1] * o]
      // (The ground at the barrier's traffic face, 35 cm in front of its line; the trees over the closure are no barrier.)
      const front = top(...at(-0.45), 90, 30, true), bar = top(...at(0), 90, 30, true)
      if (!front || !bar) { gaps++; note('mouth', `nothing found ${d.toFixed(1)} m out on side ${side}`); continue }
      // Confirm the probe stands where the rule puts the mouth's line.
      if (Math.abs(gg(6, ...at(0))) > 0.06) throw Error('the mouth line here and the rule disagree')
      // Over the higher of the ground the barrier stands on (under its jersey and its fence) and the ground a car comes
      // at it over.
      let foot = bar.y
      for (let k = api.world_kind(bar.x, foot, bar.z); k === JERSEY || (k & 15) === PLASTER; k = api.world_kind(bar.x, foot, bar.z)) foot--
      const stands = bar.h - Math.max(front.h, (foot - frame.foot + 1) * 0.1)
      worst = Math.min(worst, stands)
      if (stands < 0.75) { gaps++; note('mouth', `the mouth barrier stands ${stands.toFixed(2)} m at ${d.toFixed(1)} m out on side ${side}`) }
    }
  }
  check(gaps === 0, `Toll Plaza mouths: a barrier 75 cm over the ground every 10 cm out to ${MOUTH_OUT} m on both sides (${gaps} gaps, lowest ${worst.toFixed(2)} m)`)
}

// ── 5. The south approach's surroundings and its abutment.
{
  let doubled = 0, blocks = 0
  for (let u = SOUTH + 12; u <= -1150; u += 1) {
    const road = gg(0, ...onLine(u, 0))
    for (const side of [-1, 1]) for (let o = 15; o <= 30; o += 0.5) {
      const at = onLine(u, side * o)
      if (at[0] > -1152) continue
      const t = top(...at, road + 2, road - 60)
      if (!t || t.h > road - 2.5) continue
      if (t.kind === ASPHALT) { doubled++; note('doubled', `asphalt under the viaduct at u ${u} o ${side * o}`) }
      if (t.kind === ROOFING && t.h > road - 8) { blocks++; note('block', `a block beside the viaduct at u ${u} o ${side * o}, ${t.h.toFixed(1)} m`) }
    }
  }
  check(doubled === 0, `south approach: no doubled carriageway under the viaduct, 15 to 30 m off its line (${doubled} asphalt samples)`)
  check(blocks === 0, `south approach: no lidar block beside the viaduct (${blocks} samples)`)
  let floating = 0
  for (let u = SOUTH + 1; u < SOUTH + ABUT - 1; u += 0.5) {
    for (const o of [-12, -6, 0, 6, 12]) {
      const at = onLine(u, o), road = gg(0, ...at)
      if (at[0] >= SOUTH + ABUT - 1) continue
      const [x, z] = column(...at)
      let y = Math.round(road * 10) + frame.foot - 4, air = false
      const low = Math.round((road - 30) * 10) + frame.foot
      for (; y > low; y--) {
        const solid = api.world_solid(x, y, z)
        if (!solid) air = true
        else if (air) { floating++; note('floating', `air under the abutment at u ${u} o ${o}, ${((y - frame.foot) * 0.1).toFixed(1)} m`); break }
      }
      // Air all the way to the bottom of the scan is no support either.
      if (air && y <= low) { floating++; note('floating', `no ground within 30 m under the abutment at u ${u} o ${o}`) }
    }
  }
  check(floating === 0, `south abutment: solid from the roadway to the ground (${floating} columns with air under it)`)
}

for (const s of said) console.log(`    ${s}`)
console.log(`golden-gate: ${failures.length ? `${failures.length} failed` : 'all passed'} in ${((Date.now() - t0) / 1000).toFixed(1)} s`)
process.exit(failures.length ? 1 : 0)
