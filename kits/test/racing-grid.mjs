// Every race's grid stands on the carriageway (#704): the lead saw the right-hand rival on Bay to Broadway's grid half on
// the kerb. Reads a built SF realm (sf/build.mjs) and, for every course in sf/races/sf-courses.json, makes the grid the
// page makes (street.ts `roadUnder`, `laneGrid`, `roadBefore`, the street's own lane offsets and rail shift) from the
// release's own street-life roads, then judges each car's footprint by what the city has, not by the formula that
// placed it:
//   1. a grid of five (the player and four rivals) fits on the road behind the start;
//   2. every corner of every car (4.6 m by 1.9 m, 30 cm to spare) lies on the road side of the surveyed kerbs
//      (bay/kerbs.bin: road to the right of each kerb line), and none is within 30 cm of a kerb line;
//   3. no car stands on a kerbside parking slot (the release's `park` slots, each a parked car's footprint);
//   4. every car faces the course's way (within 45 degrees of the start's heading) and stands in a lane that runs that
//      way (right of a two-way road's line);
//   5. no two cars of the grid overlap;
//   6. the player's slot from the course alone (the page without street life) is on the carriageway too;
//   7. the control: #714's grid, made from Bay to Broadway's old start point alone, is judged the same way and fails,
//      so this check sees the fault the lead saw;
//   8. four rivals the street never carries, driven by the pack from their slots along the junction graph, finish.
//
//   node ../kits/test/racing-grid.mjs [--dist <a built realm>]   (default: engine/dist-sf)
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCourses } from '../../engine/page/racing/courses.ts'
import { gridSlots } from '../../engine/page/racing/race-core.ts'
import { RIVALS, gateNodes, slotEdge } from '../../engine/page/features/racing.ts'
import { RIVAL_ARCHETYPES, RivalPack } from '../../engine/page/racing/rivals.ts'
import { JunctionRouter, readJunctionGraph } from '../../engine/page/junction-graph.ts'
import { place } from '../../engine/page/bay.ts'
import { ASPHALT_TOP, BROADWAY_BORE_WAY, GRID_HALF_L, GRID_HALF_W, clearOfSlots, footprintOn, laneGrid, laneOffset, lifeLine, lifeSquareBox, onLine, railShiftFor, roadBefore, roadUnder } from '../open-world/street/index.ts'

const ENGINE = fileURLToPath(new URL('../../engine/', import.meta.url))
const arg = (name, fallback) => { const at = process.argv.indexOf(`--${name}`); return at > 0 ? process.argv[at + 1] : fallback }
const failures = []
const check = (ok, what) => { console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what) }

const HALF_L = GRID_HALF_L, HALF_W = GRID_HALF_W
/** A parked car's half length and width, cells (as street.ts sets one down on its slot). */
const PARK_HALF_L = 23, PARK_HALF_W = 9.5
/** Kerb lines nearer than this (cells) say which side of them a point is. */
const KERB_LOOK = 150

const dist = resolve(ENGINE, arg('dist', 'dist-sf'))
if (!existsSync(join(dist, 'sf', 'current.json'))) {
  console.error(`racing-grid: no built realm at ${dist}.\n  Build one: node sf/build.mjs (dist-sf), or node sf/build.mjs --fast --out <dir> and pass --dist <dir>.`)
  process.exit(1)
}
console.log(`racing-grid: ${dist}`)
const pointer = JSON.parse(readFileSync(join(dist, 'sf', 'current.json'), 'utf8'))
const release = join(dist, 'sf', dirname(pointer.manifest))
const manifest = JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8'))
const lifeFiles = manifest.life?.objects ?? {}

// ── The built surface, as the page's core makes it (sf/check-carriageway.mjs reads it the same way): what the grid
// stands on is chosen by it, as the page chooses (`footprintOn`, asphalt under every corner).
const levels = JSON.parse(readFileSync(join(release, 'manifest.json'), 'utf8')).levels
const level0 = levels.find((l) => l.level === 0)
const api = (await WebAssembly.instantiate(await WebAssembly.compile(readFileSync(join(ENGINE, 'page', 'core.wasm'))))).exports
const give = (bytes, call, what) => {
  const at = api.bay_room(bytes.length)
  new Uint8Array(api.memory.buffer, at, bytes.length).set(bytes)
  if (call() < 0) throw Error(`${what}: this core does not read it (npm run core)`)
}
api.bay_begin()
for (const [file, call] of [['landmarks.bin', api.world_landmark_load], ['tunnels.bin', api.world_tunnel_load], ['rules.bin', api.world_rules_load]]) {
  if (call && existsSync(join(dist, 'bay', file))) give(readFileSync(join(dist, 'bay', file)), call, file)
}
for (const h of existsSync(join(dist, 'bay', 'heroes.json')) ? JSON.parse(readFileSync(join(dist, 'bay', 'heroes.json'), 'utf8')) : []) {
  if (h.only === 'night') continue
  const at = place(h.at[0], h.at[1]), toward = place(h.toward[0], h.toward[1])
  api.bay_hero(h.sort, Math.round(at.x), Math.round(at.z), Math.round(h.foot * 10), Math.round(Math.atan2(toward.z - at.z, toward.x - at.x) * 1e6))
}
for (const [file, call] of [['marks-squares.bin', api.bay_marks], ['kerbs.bin', api.bay_kerbs], ['bridges.bin', api.bay_bridges]]) {
  if (existsSync(join(dist, 'bay', file))) give(readFileSync(join(dist, 'bay', file)), call, file)
}
const tilesIn = new Set()
const asphalt = (x, z) => {
  const key = `${Math.floor(x / level0.size)}_${Math.floor(z / level0.size)}`
  if (!tilesIn.has(key)) {
    tilesIn.add(key)
    if (level0.tiles[key]) give(readFileSync(join(release, level0.tiles[key].path)), api.bay_load, key)
  }
  return (api.top_at(Math.round(x), Math.round(z)) & 15) === ASPHALT_TOP
}

// ── The kerbs (sf/kerbs.mjs's format: quarter cells; the road lies right of each line) ──
const kerbSegs = [] // ax, az, bx, bz in cells
{
  const buf = readFileSync(join(dist, 'bay', 'kerbs.bin'))
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const polys = dv.getInt32(8, true)
  let at = 16
  for (let i = 0; i < polys; i++) {
    const head = dv.getUint32(at, true), closed = head >>> 31, m = head & 0x7fffffff
    let x = dv.getInt32(at + 4, true), z = dv.getInt32(at + 8, true)
    at += 12
    const pts = [[x / 4, z / 4]]
    for (let k = 1; k < m; k++) { x += dv.getInt16(at, true); z += dv.getInt16(at + 2, true); at += 4; pts.push([x / 4, z / 4]) }
    if (closed) pts.push(pts[0])
    for (let k = 0; k + 1 < pts.length; k++) kerbSegs.push([pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1]])
  }
}
/** The nearest kerb segment to (x, z) within KERB_LOOK: its distance, and whether the point is on its road side. */
const kerbAt = (x, z) => {
  let best = Infinity, road = true, seg = null
  for (const [ax, az, bx, bz] of kerbSegs) {
    if (Math.min(ax, bx) - KERB_LOOK > x || Math.max(ax, bx) + KERB_LOOK < x || Math.min(az, bz) - KERB_LOOK > z || Math.max(az, bz) + KERB_LOOK < z) continue
    const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz
    if (l2 < 1e-9) continue
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2))
    const d = Math.hypot(x - ax - dx * t, z - az - dz * t)
    if (d < best) { best = d; road = dx * (z - az) - dz * (x - ax) < 0; seg = [ax, az, bx, bz] }
  }
  return { d: best, road, seg }
}

// ── The streetcar lines the street shifts lanes from (street.ts, life/transit.json) ──
const tram = []
if (lifeFiles.transit) {
  const t = JSON.parse(readFileSync(join(release, lifeFiles.transit.path), 'utf8'))
  for (const route of t.routes) {
    if (route.kind === 'cable') continue
    for (const flat of route.lines) { if (flat.length >= 4 && lifeLine(flat, 0).len >= 3000) tram.push({ p: flat }) }
  }
}

/** The release's roads and parking slots within `reach` cells of (x, z), as street.ts reads a square. */
const roadsNear = (x, z, reach) => {
  const roads = [], park = []
  for (const [name, f] of Object.entries(lifeFiles)) {
    if (!/^\d/.test(name)) continue
    const [x0, z0, x1, z1] = lifeSquareBox(name)
    if (x < x0 - reach || x > x1 + reach || z < z0 - reach || z > z1 + reach) continue
    const sq = JSON.parse(readFileSync(join(release, f.path), 'utf8'))
    const tags = sq.roadTags ?? {}
    for (const r of sq.roads ?? []) {
      const [way, a, b, lanes, flags] = r
      const tag = tags[String(way)]
      const tunnel = !!(tag?.tunnel && tag.tunnel !== 'no' && tag.tunnel !== 'None') && way !== BROADWAY_BORE_WAY
      if (tunnel || (Number(tag?.layer ?? 0) || 0) < 0) continue
      const { p, cum, len } = lifeLine(r, 7)
      if (len < 1) continue
      const road = { key: `${way}/${a}/${b}`, way, a, b, lanes: Math.max(1, Math.min(4, lanes)), flags, p, cum, len }
      road.shift = railShiftFor(road, tram)
      roads.push(road)
    }
    for (let i = 0; i + 3 < (sq.park ?? []).length; i += 4) park.push({ x: sq.park[i], z: sq.park[i + 1], yaw: sq.park[i + 2] / 100 })
  }
  return { roads, park }
}

const corners = (x, z, heading, hl, hw) => {
  const fx = Math.cos(heading), fz = Math.sin(heading), rx = -fz, rz = fx
  return [[1, 1], [1, -1], [-1, 1], [-1, -1], [0, 1], [0, -1]].map(([a, b]) => [x + fx * hl * a + rx * hw * b, z + fz * hl * a + rz * hw * b])
}
/** Whether two boxes (centre, heading, half length and width) overlap: separating axes. */
const overlap = (A, B) => {
  const axes = [A.h, A.h + Math.PI / 2, B.h, B.h + Math.PI / 2]
  for (const t of axes) {
    const ax = Math.cos(t), az = Math.sin(t)
    const span = (o) => Math.abs(Math.cos(o.h) * ax + Math.sin(o.h) * az) * o.l + Math.abs(-Math.sin(o.h) * ax + Math.cos(o.h) * az) * o.w
    if (Math.abs((A.x - B.x) * ax + (A.z - B.z) * az) > span(A) + span(B)) return false
  }
  return true
}

// The junction graph rivals drive off the street, routed as the street routes them (the Broadway bore open).
const graph = readJunctionGraph(new Uint8Array(readFileSync(join(dist, 'bay', 'junctions.bin'))))
const router = new JunctionRouter(graph, { openWays: [BROADWAY_BORE_WAY] })

const courses = parseCourses(JSON.parse(readFileSync(join(ENGINE, 'sf', 'races', 'sf-courses.json'), 'utf8')))
for (const c of courses.courses) {
  console.log(`\n${c.name}`)
  const x = c.start.at[0] * 10, z = c.start.at[1] * 10, h = (c.start.headingDeg * Math.PI) / 180
  const hx = Math.sin(h), hz = -Math.cos(h)
  const { roads, park } = roadsNear(x, z, 1500)
  const offset = (r, lane) => laneOffset(r.lanes, r.flags, lane, r.shift)
  const under = roadUnder(roads, x, z, hx, hz, offset)
  check(!!under, `the start stands on a road running the course's way${under ? ` (${under.road.key}, ${under.road.lanes} lane${under.road.lanes > 1 ? 's' : ''} this way)` : ''}`)
  if (!under) continue
  if (under.against) console.log(`  note: ${under.road.key} is one-way against the course: the grid stands on it facing the course's way, and rivals join the street once they reach a road running their way`)
  const slots = laneGrid(under.road, under.s, 5, offset, (r) => roadBefore(r, roads, under.against), under.against, (gx, gz, gh) => footprintOn(gx, gz, gh, asphalt) && clearOfSlots(gx, gz, gh, park))
  check(slots.length === 5, `a grid of five fits behind the start (${slots.length})`)
  const byKey = new Map(roads.map((r) => [r.key, r]))
  const boxes = []
  slots.forEach((g, i) => {
    const who = i ? `rival ${i}` : 'the player'
    const kerb = corners(g.x, g.z, g.heading, HALF_L, HALF_W).map(([px, pz]) => kerbAt(px, pz))
    const off = kerb.filter((k) => !k.road).length, near = Math.min(...kerb.map((k) => k.d))
    check(off === 0 && near >= 3, `${who}: on the road side of every kerb, ${(near / 10).toFixed(2)} m from the nearest (${g.road} lane ${g.lane})`)
    const me = { x: g.x, z: g.z, h: g.heading, l: HALF_L, w: HALF_W }
    const parked = park.filter((p) => Math.hypot(p.x - g.x, p.z - g.z) < 80 && overlap(me, { x: p.x, z: p.z, h: p.yaw, l: PARK_HALF_L, w: PARK_HALF_W }))
    check(parked.length === 0, `${who}: clear of the kerbside parking slots${parked.length ? ` (on ${parked.length}, at ${parked.map((p) => `${Math.round(p.x)},${Math.round(p.z)}`).join(' ')})` : ''}`)
    const r = byKey.get(g.road), at = r ? onLine(r, g.x, g.z) : null
    const facing = Math.cos(g.heading) * hx + Math.sin(g.heading) * hz
    const ownSide = !!r && ((r.flags & 1) !== 0 || at.right > 0) && (under.against ? -1 : 1) * (Math.cos(g.heading) * at.tx + Math.sin(g.heading) * at.tz) > 0.7
    check(facing > Math.SQRT1_2 && ownSide, `${who}: faces the course's way (${facing.toFixed(2)}) in a lane ${under.against ? 'of the one-way road it races against' : 'that runs that way'}`)
    boxes.push(me)
  })
  let clash = 0
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) if (overlap({ ...boxes[i], l: 23, w: 9.5 }, { ...boxes[j], l: 23, w: 9.5 })) clash++
  check(clash === 0, `no two cars of the grid overlap (${clash})`)
  // Without street life (a check that turns it off, or a street that never held the start's squares) the player goes
  // on the course's own first slot (race-core `gridSlots`): it too must be square on the carriageway.
  const [fx, fz] = gridSlots(c, 1)[0].map((v) => v * 10)
  const fallOff = corners(fx, fz, Math.atan2(hz, hx), HALF_L, HALF_W).map(([px, pz]) => kerbAt(px, pz))
  check(fallOff.every((k) => k.road) && Math.min(...fallOff.map((k) => k.d)) >= 3, `the player's slot from the course alone (no street) is on the road side of every kerb, ${(Math.min(...fallOff.map((k) => k.d)) / 10).toFixed(2)} m from the nearest`)
  // The control: #714's grid (race-core `gridSlots` from Bay to Broadway's start as it was, rev 1), judged by the same
  // kerbs, is off the carriageway: the lead's frame, a rival half on the kerb and the player across the median.
  if (c.id === 'bay-to-broadway') {
    const was = { ...c, start: { ...c.start, at: [53198.4, 66538.7], headingDeg: -35.1 } }, wh = (-35.1 * Math.PI) / 180
    const old = gridSlots(was, 5).map(([gx, gz]) => [gx * 10, gz * 10])
    const offOld = old.filter(([gx, gz]) => corners(gx, gz, Math.atan2(-Math.cos(wh), Math.sin(wh)), HALF_L, HALF_W).some(([px, pz]) => !kerbAt(px, pz).road)).length
    check(offOld > 0, `control: #714's grid from the old start point alone puts ${offOld} of 5 cars across a kerb here, and this check sees it`)
  }
  // Every rival the street never carries (the pack drives it from its slot along the junction graph) finishes.
  const pack = new RivalPack(router, Array.from({ length: RIVALS }, (_, i) => ({ archetype: RIVAL_ARCHETYPES[i % RIVAL_ARCHETYPES.length], seed: 101 + i * 17 })))
  const startEdge = router.nearest(x, z, 600)
  const nodes = gateNodes(router, c, graph.edgeFrom[startEdge])
  pack.start(nodes, graph.edgeFrom[startEdge], -1, 0)
  for (let i = 0; i < RIVALS; i++) { pack.street[i] = 0; slotEdge(pack, i, slots[i + 1]) }
  const placed = Array.from({ length: RIVALS }, (_, i) => pack.edge[i] >= 0)
  pack.held = false
  let ms = 0
  while (ms < 20 * 60_000 && !Array.from({ length: RIVALS }, (_, i) => pack.finished(i)).every(Boolean)) { ms += 50; pack.step(ms) }
  const done = Array.from({ length: RIVALS }, (_, i) => pack.finished(i)).filter(Boolean).length
  check(placed.every(Boolean) && done === RIVALS, `every rival off the street starts on the graph from its slot (${placed.filter(Boolean).length} of ${RIVALS}) and finishes all ${c.laps} lap${c.laps > 1 ? 's' : ''} (${done} of ${RIVALS}, in ${(ms / 60000).toFixed(1)} min)`)
}

if (failures.length) { console.error(`\nracing-grid: ${failures.length} failed`); process.exit(1) }
console.log('\nracing-grid: ok')
