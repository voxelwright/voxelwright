// The course auditor (scripts/audit-course.mjs, #704): proves that each detector fires. An auditor that reports zero flags
// looks the same as a broken one, so every detector runs here on input with one planted defect and on a clean control:
// it must flag the defect (and only it) and must not flag the control. No GPU, no browser, no release needed.
//
//   1. DEAD_END, DISCONNECTED, FLOATING_BUILDING, BREAKER_CLIP (a building and the carriageway), KERB_SEAM on planted input.
//   2. FRAME_BLACK, MARKINGS_MISSING, MARKINGS_LOW_CONTRAST and MARKINGS_UNREAD on a synthetic PNG with and without a stripe, through the PNG codec, the
//      projection (held to a hand-worked pixel) and the whole image pass with a stand-in game client (no Chrome).
//   3. Stations in drive order (every 50 m, gates, tunnel mouths, breakers), and the contact sheet marks flagged tiles.
//   4. Where the staged release or the pilot squares are here, the real Bay to Broadway routes through every gate in order.
//
//   node engine/test/audit-course.mjs
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BURIED_M, CLEARANCE_M, CLIP_DEPTH_M, EYE_M, FLOAT_M, KERB_TOL_M, MARK_CONTRAST_MIN, Poly, STATION_EVERY_M, breakerGeometry, captureStations, clearanceOf,
  courseNodes, detectBreakerClip, detectDeadEnds, detectDisconnected, detectFloatingBuildings, detectKerbSeams, fakeClient, imagePass,
  blackShare, judgeMarks, makeStations, marksNearRoute, measureMarks, netOf, paintExpected, project, readPack, renderStationSheet, stationCamera, stationOf, unproject,
} from '../../scripts/audit-course.mjs'
import { STYLE, marksOf, paintPlan } from '../sf/marks.mjs'
import { COLOURS, decodePng, encodePng } from '../sf/corridor-shots.mjs'

const failures = []
let passed = 0
const test = async (what, fn) => {
  try { await fn(); passed++; console.log(`  ok  ${what}`) } catch (err) {
    failures.push(what)
    console.log(`  FAIL ${what}\n       ${(err instanceof Error ? err.message : String(err)).split('\n').join('\n       ')}`)
  }
}
const ROOT = new URL('../../', import.meta.url).pathname

// A straight course along x at z = 0, 1 km long.
const course = new Poly([[0, 0], [1000, 0]])
/** A road segment as netOf makes one: a to b nodes, a centre line in metres. */
const seg = (id, a, b, line, extra = {}) => ({ id, a, b, line, highway: 'residential', name: extra.name ?? 'Test Street', tunnel: false, bridge: false, lanes: 2, ...extra })

// ── Geometric detectors on planted defects ──

await test('DEAD_END flags a planted dead end beside the course, and not a through road, a stub that runs off the data, or a mapped cul-de-sac', () => {
  // The course road runs 0..1000 with nodes at each 250 m. Planted: a side street from node 2 (x 500) going north 30 m, ending alone.
  const roads = [
    seg('c1', 1, 2, [[0, 0], [250, 0]]), seg('c2', 2, 3, [[250, 0], [500, 0]]), seg('c3', 3, 4, [[500, 0], [750, 0]]), seg('c4', 4, 5, [[750, 0], [1000, 0]]),
    seg('planted', 3, 90, [[500, 0], [500, -30]]),
    // Controls: a side street that loops back onto the road (through), one that ends at the data's edge, one that is a mapped cul-de-sac.
    seg('through-a', 2, 91, [[250, 0], [250, 20]]), seg('through-b', 91, 4, [[250, 20], [750, 20], [750, 0]]),
    seg('edge-stub', 4, 92, [[750, 0], [750, -35]]),
    seg('culdesac', 5, 93, [[1000, 0], [1000, 30]]),
  ]
  // The ends of the course road itself (nodes 1 and 5) are course ends, not defects: a course ends where it ends, so they are exempt in this fixture.
  const covers = ([x, z]) => !(x === 750 && z < -40) // the stub's 30 m continuation leaves the loaded squares
  const r = detectDeadEnds({ roads }, course, { covers, exempt: new Set([1, 5, 93]) })
  assert.deepEqual(r.flags.map((f) => f.detail.node), [90], `flagged ${JSON.stringify(r.flags.map((f) => f.detail.node))}`)
  assert.equal(r.flags[0].x, 500)
  assert.equal(r.flags[0].z, -30)
  assert.equal(r.offData, 1, 'the stub at the data edge was set aside as running off the data, and counted')
  assert.equal(r.exempted, 2, 'the course end and the cul-de-sac were set aside as exempt, and counted')
  // Out of reach of the course it is not asked about.
  assert.equal(detectDeadEnds({ roads: [seg('far', 7, 8, [[500, 200], [500, 260]])] }, course).flags.length, 0)
})

await test('DEAD_END sets aside an end on another level than the course (a street over a tunnel the course is in) and an end a building closes, and still flags one into open ground (#704)', () => {
  const roads = [
    seg('c1', 1, 2, [[0, 0], [500, 0]], { tunnel: true }), seg('c2', 2, 3, [[500, 0], [1000, 0]]),
    // Over the bore (the course is in the tunnel up to 500 m): a surface street ending above it.
    seg('over', 10, 11, [[200, 30], [200, 5]]), seg('over-on', 10, 12, [[200, 30], [180, 60]]), seg('over-on2', 12, 13, [[180, 60], [100, 200]]),
    // On the surface stretch: an alley ending at a back wall, and one ending in open ground.
    seg('alley', 3, 20, [[1000, 0], [700, 0], [700, 25]]), seg('open', 2, 21, [[500, 0], [600, 0], [600, 25]]),
  ]
  const tunnelAt = (s) => s < 500
  const wall = [[[695, 26], [705, 26], [705, 36], [695, 36]]]
  const builtAt = ([x, z]) => x >= 695 && x <= 705 && z >= 26 && z <= 36 && wall.length > 0
  const exempt = new Set([1, 13])
  const before = detectDeadEnds({ roads }, course, { exempt })
  assert.deepEqual(before.flags.map((f) => f.detail.node).sort((a, b) => a - b), [11, 20, 21], 'without the level and the buildings, all three are flagged')
  const r = detectDeadEnds({ roads }, course, { exempt, tunnelAt, builtAt })
  assert.deepEqual(r.flags.map((f) => f.detail.node), [21], `flagged ${JSON.stringify(r.flags.map((f) => f.detail.node))}`)
  assert.equal(r.otherLevel, 1, 'the street over the bore was set aside, and counted')
  assert.equal(r.closed, 1, 'the alley at the back wall was set aside, and counted')
})

await test('DISCONNECTED flags a road piece beside the course that joins nothing, and not a joined piece or one out of reach', () => {
  const roads = [
    seg('c1', 1, 2, [[0, 0], [500, 0]]), seg('c2', 2, 3, [[500, 0], [1000, 0]]),
    seg('planted-a', 50, 51, [[300, 20], [340, 20]]), seg('planted-b', 51, 52, [[340, 20], [380, 22]]),
    seg('joined', 2, 60, [[500, 0], [500, 25]]),
    seg('far-island', 70, 71, [[300, 200], [340, 200]]),
  ]
  const nodes = courseNodes({ roads }, [{ at: [10, 0], tunnel: false, name: 'Test Street' }])
  assert.deepEqual([...nodes].sort(), [1, 2])
  const r = detectDisconnected({ roads }, course, nodes)
  assert.equal(r.flags.length, 1, 'one flag a piece, however many segments it has')
  assert.equal(r.flags[0].detail.segments, 2)
  assert.ok(Math.abs(r.flags[0].value - 20) < 0.5 && r.flags[0].x >= 300 && r.flags[0].x <= 380)
  assert.equal(r.flags[0].s > 280 && r.flags[0].s < 400, true)
  // One-way streets are not breaks: an island joined by a single directed edge is one piece.
  assert.equal(detectDisconnected({ roads: [...roads.slice(0, 2), seg('oneway', 3, 80, [[1000, 0], [1000, 30]])] }, course, new Set([1, 2, 3])).flags.length, 0)
  // A tunnel gate is held to a tunnel road, as courses.ts holds it.
  const withTunnel = [seg('surface', 1, 2, [[0, 0], [500, 0]], { name: 'Broadway' }), seg('bore', 5, 6, [[0, 2], [500, 2]], { name: 'Broadway', tunnel: true })]
  assert.deepEqual([...courseNodes({ roads: withTunnel }, [{ at: [250, 1], tunnel: true, name: 'Broadway' }])].sort(), [5, 6])
})

await test('FLOATING_BUILDING flags a base more than 0.5 m over the ground and not a settled one, and says how many it looked at', () => {
  const square = (x, z, w = 10) => [[[x, z], [x + w, z], [x + w, z + w], [x, z + w]]]
  const buildings = [
    { id: 'floats', base: 1.2, rings: square(100, 10) },
    { id: 'settled', base: 0.1, rings: square(200, 10) },
    { id: 'just-under', base: FLOAT_M - 0.01, rings: square(300, 10) },
    { id: 'far', base: 9, rings: square(100, 400) },
    { id: 'in-water', base: 5, rings: square(400, 10) },
  ]
  const ground = (x) => (x >= 400 ? null : 0)
  const r = detectFloatingBuildings(buildings, course, ground)
  assert.deepEqual(r.flags.map((f) => f.detail.id), ['floats'])
  assert.ok(Math.abs(r.flags[0].value - 1.2) < 1e-9)
  assert.equal(r.examined, 4, 'the far one is out of the corridor')
  assert.equal(r.sampled, 3, 'the one in water has no ground to measure against')
  // On a slope the lowest ground counts: a base 0.2 over the low corner but 1.5 over the high one does not float.
  const slope = detectFloatingBuildings([{ id: 'slope', base: 0.2, rings: square(100, 10) }], course, (x) => (x - 100) * 0.15)
  assert.equal(slope.flags.length, 0)
})

await test('FLOATING_BUILDING read from the cell world flags only a building with air under it: a base over the low ground the core fills down to is a plinth (#704)', () => {
  const square = (x, z, w = 10) => [[[x, z], [x + w, z], [x + w, z + w], [x, z + w]]]
  const buildings = [{ id: 'plinth', base: 1.5, rings: square(100, 10) }, { id: 'hovers', base: 1.5, rings: square(200, 10) }]
  // The core: under 'hovers' a metre of air in every column, under 'plinth' none.
  const airUnder = (x) => (x >= 200 ? 1 : 0)
  assert.deepEqual(detectFloatingBuildings(buildings, course, () => 0).flags.map((f) => f.detail.id), ['plinth', 'hovers'], 'by base alone both are flagged')
  const r = detectFloatingBuildings(buildings, course, () => 0, { airUnder })
  assert.deepEqual(r.flags.map((f) => f.detail.id), ['hovers'])
  assert.equal(r.flags[0].detail.airUnderM, 1)
  assert.equal(r.filledToGround, 1)
})

const placement = JSON.parse(readFileSync(join(ROOT, 'engine/sf/races/breakers.json'), 'utf8')).placements
const donut = placement.find((p) => p.kind === 'donut'), gantry = placement.find((p) => p.kind === 'gantry')
await test('BREAKER_CLIP flags a building planted in a breaker\'s box and a box moved onto the carriageway, and passes the real placements', () => {
  for (const p of placement) {
    const g = breakerGeometry(p)
    const r = detectBreakerClip(g, [])
    assert.deepEqual(r.flags, [], `${p.id} is clean against the carriageway it was validated on: ${JSON.stringify(r.flags)}`)
  }
  // A building planted over the donut's own box.
  const g = breakerGeometry(donut)
  const [cx, cz] = [g.bounds.reduce((s, p) => s + p[0], 0) / 4, g.bounds.reduce((s, p) => s + p[1], 0) / 4]
  const wall = (x, z, w) => ({ id: 'planted', rings: [[[x - w, z - w], [x + w, z - w], [x + w, z + w], [x - w, z + w]]] })
  const hit = detectBreakerClip(g, [wall(cx, cz, 6)])
  assert.equal(hit.flags.length, 1)
  assert.equal(hit.flags[0].detail.what, 'building')
  assert.ok(hit.flags[0].value > CLIP_DEPTH_M, `sinks ${hit.flags[0].value} m`)
  // A control building 8 m clear of the box.
  assert.deepEqual(detectBreakerClip(g, [wall(cx + 20, cz + 20, 6)]).flags, [])
  // A building the box only touches (a barricade spanning an alley meets its walls): no flag below one cell.
  const touch = breakerGeometry(placement.find((p) => p.kind === 'barricade'))
  const [bx0, bz0, bx1, bz1] = [Math.min(...touch.bounds.map((p) => p[0])), Math.min(...touch.bounds.map((p) => p[1])), Math.max(...touch.bounds.map((p) => p[0])), Math.max(...touch.bounds.map((p) => p[1]))]
  assert.deepEqual(detectBreakerClip(touch, [{ id: 'next-door', rings: [[[bx1 + 0.02, bz0 - 5], [bx1 + 9, bz0 - 5], [bx1 + 9, bz1 + 5], [bx1 + 0.02, bz1 + 5]]] }]).flags, [])
  void bx0
  // The donut moved 3 m toward the road stands on the carriageway.
  const moved = breakerGeometry({ ...donut, offsetM: donut.road.centreM + 2 })
  const road = detectBreakerClip(moved, [])
  assert.equal(road.flags.length, 1)
  assert.equal(road.flags[0].detail.what, 'carriageway')
  assert.ok(road.flags[0].value < CLEARANCE_M, `${road.flags[0].value} m off the road`)
  assert.ok(clearanceOf(breakerGeometry(donut).bounds, breakerGeometry(donut).road) >= CLEARANCE_M)
  // A gantry's legs are held to the same gap; its span over the road is not a clip.
  const ga = breakerGeometry(gantry)
  assert.equal(ga.offRoad.length > 0 && ga.solids.length === ga.offRoad.length, true)
  const tight = detectBreakerClip({ ...ga, road: { ...ga.road, lo: ga.road.lo - 2, hi: ga.road.hi + 2 } }, [])
  assert.ok(tight.flags.some((f) => f.detail.what === 'carriageway'), 'a carriageway 2 m wider each side puts the legs inside it')
})

await test('KERB_SEAM flags a planted gap and a planted step beyond the tolerance, and not a join within it or a far gap (a driveway)', () => {
  const k = (pts) => ({ closed: false, pts })
  const polys = [
    // gap: two collinear kerbs 0.4 m apart along x, at z = 5
    k([[100, 5], [120, 5]]), k([[120.4, 5], [140, 5]]),
    // step: collinear but 0.2 m across the line, ends meeting at x = 200
    k([[180, 5], [200, 5]]), k([[200, 5.2], [220, 5.2]]),
    // control: ends meeting within the data's own tolerance
    k([[300, 5], [320, 5]]), k([[320.03, 5.02], [340, 5]]),
    // control: a driveway's 3 m dropped kerb
    k([[400, 5], [420, 5]]), k([[423, 5], [440, 5]]),
    // control: two kerbs meeting at a corner (not running toward each other)
    k([[500, 5], [520, 5]]), k([[520, 5], [520, 25]]),
  ]
  const r = detectKerbSeams(polys, course)
  const at = r.flags.map((f) => Math.round(f.x / 10) * 10).sort((a, b) => a - b)
  assert.deepEqual(at, [120, 200], `flagged near ${at}`)
  const gap = r.flags.find((f) => f.x < 150), step = r.flags.find((f) => f.x > 150)
  assert.ok(Math.abs(gap.detail.gapM - 0.4) < 1e-6 && Math.abs(step.detail.stepM - 0.2) < 1e-6)
  assert.ok(gap.value > KERB_TOL_M && step.value > KERB_TOL_M)
  // The same pair drawn twice (overlapping squares) is one flag.
  assert.equal(detectKerbSeams([...polys.slice(0, 2), ...polys.slice(0, 2)], course).flags.length, 1)
  // Out of the corridor nothing is looked at.
  assert.equal(detectKerbSeams([k([[100, 300], [120, 300]]), k([[120.4, 300], [140, 300]])], course).flags.length, 0)
})

await test('a net read from street-graph records (netOf) feeds the road detectors as the real files do', () => {
  const net = netOf([{ roads: [{ id: '1/2/3', nodes: [2, 3], line: [[0, 0], [2500, 0]], highway: 'primary', name: 'A', tunnel: 'no', bridge: 'no', lanes: 2 }, { id: '1/2/3', nodes: [2, 3], line: [[0, 0], [2500, 0]], highway: 'primary', name: 'A', tunnel: 'yes', bridge: 'no', lanes: 2 }] }])
  assert.equal(net.roads.length, 1, 'a road in two squares is one road')
  assert.deepEqual(net.roads[0].line, [[0, 0], [250, 0]], 'cells to metres')
})

// ── Image detectors ──

const camera = [0, 1.3, 0, 0, -3, 70] // at the origin, 1.3 m up, looking north (-z), 3 degrees down
const [W, H] = [640, 360]
const stripe = [[[0, -2], [0, -60]]] // a mark down the middle of the road, 2 to 60 m ahead
/** A frame: asphalt of `asphalt` grey, the mark painted 3 px wide in the `paint` colour where the camera projects it (or not at all). */
const YELLOW = [235, 225, 40], FADED = [95, 90, 40]
const frame = ({ paint = YELLOW, asphalt = 70, lines = stripe } = {}) => {
  const img = { width: W, height: H, rgb: Buffer.alloc(W * H * 3, asphalt) }
  if (paint !== null) for (const [a, b] of lines) for (let s = 0; s <= 1; s += 0.0005) {
    const p = project(camera, W, H, [a[0] + (b[0] - a[0]) * s, 0, a[1] + (b[1] - a[1]) * s])
    if (p) for (let dx = -1; dx <= 1; dx++) { const x = Math.round(p[0]) + dx, y = Math.round(p[1]); if (x >= 0 && x < W && y >= 0 && y < H) { const o = (y * W + x) * 3; img.rgb[o] = paint[0]; img.rgb[o + 1] = paint[1]; img.rgb[o + 2] = paint[2] } }
  }
  return img
}

await test('the projection puts a point 10 m ahead and 1.3 m down where the lens says, and unproject undoes it', () => {
  const level = [0, 1.3, 0, 0, 0, 70]
  const fpx = H / 2 / Math.tan((70 * Math.PI) / 360)
  const p = project(level, W, H, [0, 0, -10])
  assert.ok(Math.abs(p[0] - W / 2) < 1e-9 && Math.abs(p[1] - (H / 2 + (fpx * 1.3) / 10)) < 1e-9, `got ${p}`)
  // Facing east (yaw 90), a point to the east is ahead and a point to the south is on the right.
  const east = [0, 1.3, 0, 90, 0, 70]
  assert.ok(project(east, W, H, [10, 1.3, -10])[0] < W / 2 && project(east, W, H, [10, 1.3, 10])[0] > W / 2, 'north is on the left facing east, south on the right')
  assert.equal(project(level, W, H, [0, 0, 10]), null, 'behind the camera')
  const back = unproject(camera, W, H, ...project(camera, W, H, [3, 0, -20]).slice(0, 2), 0)
  assert.ok(Math.hypot(back[0] - 3, back[2] + 20) < 1e-6)
})

await test('MARKINGS: a frame with the stripe is judged fine, one without is MARKINGS_MISSING, a faint one is MARKINGS_LOW_CONTRAST, through a PNG round trip', () => {
  const via = (img) => decodePng(encodePng(img))
  const good = measureMarks(via(frame()), camera, stripe, 0)
  assert.ok(good.samples >= 40 && good.coverage > 0.9 && good.contrast > MARK_CONTRAST_MIN && good.groundOffsetM === 0, JSON.stringify(good))
  assert.equal(judgeMarks(good), null, 'a painted road is clean')
  const none = measureMarks(via(frame({ paint: null })), camera, stripe, 0)
  assert.ok(none.coverage < 0.05, JSON.stringify(none))
  assert.equal(judgeMarks(none).type, 'MARKINGS_MISSING')
  const faint = measureMarks(via(frame({ paint: FADED })), camera, stripe, 0)
  assert.ok(faint.coverage > 0.9 && faint.contrast < MARK_CONTRAST_MIN && faint.contrast > 1.1, JSON.stringify(faint))
  assert.equal(judgeMarks(faint).type, 'MARKINGS_LOW_CONTRAST')
  // The marks are where the road geometry says, not wherever paint is: a stripe painted 2 m to one side does not count for the mark.
  const wrong = measureMarks(via(frame({ lines: [[[3.5, -2], [3.5, -60]]] })), camera, stripe, 0)
  assert.equal(judgeMarks(wrong).type, 'MARKINGS_MISSING', JSON.stringify(wrong))
  // A road whose surface lies 0.5 m off the tiles' ground is still registered: the height search finds the paint.
  const off = [[[2, -2], [2, -60]]]
  const lifted = measureMarks(via(frame({ lines: off })), camera, off, -0.5)
  assert.ok(measureMarks(via(frame({ lines: off })), camera, off, 0).groundOffsetM === 0)
  assert.ok(lifted.coverage > 0.9 && lifted.groundOffsetM >= 0.1 && lifted.groundOffsetM <= 0.5, JSON.stringify(lifted))
  // Too few samples to judge (a mark out of view) is not a flag.
  assert.equal(judgeMarks(measureMarks(via(frame()), camera, [[[0, 100], [0, 110]]], 0)), null)
})

// ── Stations, the capture and the sheet ──

await test('only the marks on the route\'s own carriageway are judged, not a cross street\'s', () => {
  const line = new Poly([[0, 0], [0, -100]])
  const own = [[0, -5], [0, -30]], cross = [[-30, -20], [30, -20]]
  assert.deepEqual(marksNearRoute([own, cross], line), [own])
})

await test('stations: one every 50 m in drive order, with the gates, tunnel mouths and a breaker on the course, numbered from 1', () => {
  const poly = new Poly([[0, 0], [500, 0]])
  const route = { poly, stands: [{ id: 'start', s: 0 }, { id: 'a', s: 205 }, { id: 'finish', s: 500 }], portals: [{ s: 300, kind: 'portal-in' }, { s: 380, kind: 'portal-out' }], tunnelAt: (s) => s > 300 && s <= 380 }
  const st = makeStations(route, [{ id: 'near', at: [120, 6] }, { id: 'away', at: [120, 80] }])
  assert.deepEqual(st.map((s) => s.n), st.map((_, i) => i + 1))
  assert.ok(st.every((s, i) => i === 0 || s.dM >= st[i - 1].dM), 'drive order')
  assert.deepEqual(st.filter((s) => s.kind !== 'tick').map((s) => [s.kind, s.ref, Math.round(s.dM)]), [['start', 'start', 0], ['breaker', 'near', 120], ['gate', 'a', 205], ['portal-in', 'portal-in', 300], ['portal-out', 'portal-out', 380], ['gate', 'finish', 500]])
  const ticks = st.filter((s) => s.kind === 'tick').map((s) => s.dM)
  assert.ok(ticks.every((d) => d % STATION_EVERY_M === 0), `ticks at ${ticks}`)
  for (const t of [50, 100, 150, 250, 350, 400, 450]) assert.ok(st.some((s) => Math.abs(s.dM - t) < 10), `a station near ${t} m`)
  assert.equal(st.find((s) => s.kind === 'breaker').offM, 6)
  assert.deepEqual(st.map((s) => s.tunnel).filter(Boolean).length > 0, true)
  assert.equal(st.every((s) => s.headingDeg === 90), true, 'east along +x is yaw 90')
  assert.equal(stationOf(st, 121, 0).station, st.find((s) => s.kind === 'breaker').n)
})

await test('the image pass keeps a frame a station through a stand-in client, measures the marks, and a station that fails is noted, not fatal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-course-'))
  try {
    const poly = new Poly([[0, 0], [0, -200]])
    const route = { poly, stands: [{ id: 'start', s: 0 }, { id: 'finish', s: 200 }], portals: [], tunnelAt: () => false }
    const stations = makeStations(route, []).slice(0, 3)
    const cameras = new Map(stations.map((s) => [s.n, [s.x, 1.3, s.z, s.headingDeg, -3, 70]]))
    const marks = [[[0, -2], [0, -210]]]
    for (const painted of [true, false]) {
      const out = join(dir, painted ? 'painted' : 'bare')
      await captureStations({ stations, cameras, size: [W, H], out, client: fakeClient({ marks, paint: painted, size: [W, H], dir }), settleMs: 0 })
      const r = imagePass({ stations, frameDir: out, marks, groundOf: () => 0 })
      assert.equal(r.results.MARKINGS_MISSING.examined, 3)
      assert.deepEqual(r.flags.map((f) => f.type), painted ? [] : ['MARKINGS_MISSING', 'MARKINGS_MISSING', 'MARKINGS_MISSING'], JSON.stringify(r.frames))
      assert.ok(r.results.MARKINGS_MISSING.extra.groundPick.worstM < 0.05, 'the stand-in\'s ground is where the projection puts it')
    }
    // A frame that is black (the camera inside rock, or nothing drawn) is flagged on its own; a lit one is not.
    const dark = fakeClient({ marks, size: [W, H], dir })
    const darkSnap = dark.call
    dark.call = async (name, args) => { const r = await darkSnap(name, args); if (name === 'game_snapshot') writeFileSync(r.screenshotPath, encodePng({ width: W, height: H, rgb: Buffer.alloc(W * H * 3, 3) })); return r }
    await captureStations({ stations, cameras, size: [W, H], out: join(dir, 'dark'), client: dark, settleMs: 0 })
    const rd = imagePass({ stations, frameDir: join(dir, 'dark'), marks, groundOf: () => 0 })
    assert.deepEqual(rd.flags.filter((f) => f.type === 'FRAME_BLACK').map((f) => f.station), stations.map((s) => s.n))
    assert.ok(blackShare(frame()) < 0.01 && blackShare({ width: 4, height: 4, rgb: Buffer.alloc(48, 0) }) === 1)
    assert.deepEqual(imagePass({ stations, frameDir: join(dir, 'painted'), marks, groundOf: () => 0 }).flags.filter((f) => f.type === 'FRAME_BLACK'), [])
    // A client that fails on one station: that station is a note, the others are kept.
    let n = 0
    const flaky = fakeClient({ marks, size: [W, H], dir })
    const call = flaky.call
    flaky.call = async (name, args) => { if (name === 'game_snapshot' && ++n === 2) throw new Error('boom'); return call(name, args) }
    const frames = await captureStations({ stations, cameras, size: [W, H], out: join(dir, 'flaky'), client: flaky, settleMs: 0 })
    assert.equal(frames.get(stations[1].n).failed, 'boom')
    assert.ok(existsSync(join(dir, 'flaky', `${stations[0].n}.png`)) && existsSync(join(dir, 'flaky', `${stations[2].n}.png`)) && !existsSync(join(dir, 'flaky', `${stations[1].n}.png`)))
    const r = imagePass({ stations, frameDir: join(dir, 'flaky'), marks, groundOf: () => 0 })
    assert.equal(r.results.MARKINGS_MISSING.extra.framesMissing, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// A street graph of plain data: a two-way road is two directed roads; lines in cells (10 cm).
const street = (way, a, b, { name = 'Test Street', highway = 'tertiary', oneway = false, lanes = 1, inferred = true } = {}) => {
  const fwd = { id: `${way}/${a.n}/${b.n}`, nodes: [a.n, b.n], line: [a.at, b.at], lanes, lanesInferred: inferred, highway, name, tunnel: 'no', bridge: 'no' }
  return oneway ? [fwd] : [fwd, { ...fwd, id: `${way}/${b.n}/${a.n}`, nodes: [b.n, a.n], line: [b.at, a.at] }]
}
const TAGS = { tracks: [], grid: [], marked: [], apart: [] }

await test('the paint rule: a centre line on a two-way street of the grid or one whose lanes OSM counts, not on one nobody counted, nor on one carriageway of a divided street', () => {
  const P = (n, x, z) => ({ n, at: [x, z] })
  const graphs = [{ square: '551.0_4183.0', roads: [
    ...street(1, P(1, 0, 0), P(2, 0, -2000)),
    ...street(2, P(3, 500, 0), P(4, 500, -2000), { highway: 'residential' }),
    ...street(3, P(5, 1000, 0), P(6, 1000, -2000), { highway: 'residential' }),
    // A two-way way with a one-way of its name 11 m beside it: one carriageway of a divided street (the Broadway Tunnel's east approach).
    ...street(4, P(7, 1500, 0), P(8, 1500, -2000), { name: 'Broadway', highway: 'primary' }),
    ...street(5, P(9, 1610, -2000), P(10, 1610, 0), { name: 'Broadway', highway: 'primary', oneway: true, lanes: 3, inferred: false }),
  ] }]
  const tags = { ...TAGS, marked: [3] }
  const { paint } = paintPlan(graphs, { tags })
  assert.deepEqual([1, 2, 3, 4, 5].map((w) => paint.get([...paint.keys()].find((k) => k.startsWith(`${w}/`))).why), [null, 'unmarked', null, 'divided', 'one-way'])
  const yellow = marksOf(graphs, { tags }).segs.filter((g) => (g[4] & 15) === STYLE.yellowDouble).map((g) => g[0])
  assert.deepEqual(yellow.sort((a, b) => a - b), [0, 1000], 'yellow down the grid street and the counted residential one only')
})

await test('a portal-in station looks down the bore, so no street paint is expected of it, while the station before it on the same street still is (#704: station 34)', () => {
  const P = (n, x, z) => ({ n, at: [x, z] })
  const graphs = [{ square: '551.0_4183.0', roads: [...street(1, P(1, 0, 0), P(2, 0, -2000))] }]
  const expect = paintExpected(graphs, TAGS, new Poly([[0, 0], [0, -200]]))
  const at = { x: 0, z: -100, headingDeg: 0, tunnel: false }
  assert.equal(expect({ ...at, kind: 'tick' }).paint, 'yellow')
  assert.deepEqual([expect({ ...at, kind: 'portal-in' }).paint, expect({ ...at, kind: 'portal-in' }).why], [null, 'bore'])
})

await test('an auditor fed only the marks the page draws has no reading where the page drew none; held to the street graph it flags each station MISSING, and says why where no paint belongs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-course-'))
  try {
    const P = (n, x, z) => ({ n, at: [x, z] })
    // The course runs north up a two-way street of the grid (x 0) into a residential street nobody counted the lanes of (x 0, further north), then a one-way of two lanes.
    const graphs = [{ square: '551.0_4183.0', roads: [
      ...street(1, P(1, 0, 0), P(2, 0, -1500)),
      ...street(2, P(2, 0, -1500), P(3, 0, -3000), { highway: 'residential' }),
      ...street(3, P(3, 0, -3000), P(4, 0, -4500), { oneway: true, lanes: 2, inferred: false }),
    ] }]
    const poly = new Poly([[0, 0], [0, -450]])
    const route = { poly, stands: [{ id: 'start', s: 0 }, { id: 'finish', s: 450 }], portals: [], tunnelAt: () => false }
    const stations = makeStations(route, []).filter((s) => [0, 50, 100, 200, 250, 350, 400].includes(Math.round(s.dM)))
    const cameras = new Map(stations.map((s) => [s.n, [s.x, 1.3, s.z, s.headingDeg, -3, 70]]))
    // The page drew no paint at all (its marks lost the street): the stand-in paints nothing.
    await captureStations({ stations, cameras, size: [W, H], out: join(dir, 'bare'), client: fakeClient({ marks: [], size: [W, H], dir }), settleMs: 0 })
    // The auditor before #704 measured the page's own lines, and here the page has none: no station had a reading and nothing was flagged.
    const pageMarks = []
    const old = stations.map((s) => judgeMarks(measureMarks(decodePng(readFileSync(join(dir, 'bare', `${s.n}.png`))), cameras.get(s.n), pageMarks, 0)))
    assert.deepEqual(old, stations.map(() => null), 'the old reading flags nothing')
    const expect = paintExpected(graphs, TAGS, poly)
    const r = imagePass({ stations, frameDir: join(dir, 'bare'), expect, groundOf: () => 0 })
    const byStation = Object.fromEntries(stations.map((s) => [Math.round(s.dM), r.flags.filter((f) => f.station === s.n).map((f) => f.type)]))
    assert.deepEqual(byStation[0], ['MARKINGS_MISSING']); assert.deepEqual(byStation[50], ['MARKINGS_MISSING']); assert.deepEqual(byStation[100], ['MARKINGS_MISSING'])
    assert.deepEqual(byStation[200], []); assert.deepEqual(byStation[250], [])
    assert.deepEqual(byStation[350], ['MARKINGS_MISSING'], 'the one-way street\'s lane dashes are missing too')
    const cov = r.results.MARKINGS_UNREAD.extra.coverage
    assert.deepEqual(cov.why.unmarked, stations.filter((s) => [200, 250].includes(Math.round(s.dM))).map((s) => s.n), 'the residential street is set aside: no paint belongs there')
    assert.equal(cov.judged + cov.unread + cov.noPaintExpected + cov.framesMissing, stations.length, cov.note)
    // Painted, the same stations are clean.
    const lines = [[[0, -2], [0, -150]]]
    const painted = fakeClient({ marks: lines, size: [W, H], dir })
    await captureStations({ stations: stations.filter((s) => s.dM < 160), cameras, size: [W, H], out: join(dir, 'painted'), client: painted, settleMs: 0 })
    assert.deepEqual(imagePass({ stations: stations.filter((s) => s.dM < 160), frameDir: join(dir, 'painted'), expect, groundOf: () => 0 }).flags.map((f) => f.type), [], 'painted is clean')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await test('the contact sheet numbers every station and outlines the ones with a flag', () => {
  const img = (v) => ({ width: 64, height: 36, rgb: Buffer.alloc(64 * 36 * 3, v) })
  const entries = [1, 2, 3, 4, 5].map((n) => ({ n, dM: n * 50, kind: n === 3 ? 'gate' : 'tick', ref: n === 3 ? 'tunnel-bore' : null, image: img(120), flags: n === 2 ? ['DEAD_END'] : [] }))
  const sheet = renderStationSheet(entries, 'TEST')
  const count = (c) => { let k = 0; for (let i = 0; i < sheet.rgb.length; i += 3) if (sheet.rgb[i] === c[0] && sheet.rgb[i + 1] === c[1] && sheet.rgb[i + 2] === c[2]) k++; return k }
  assert.ok(count(COLOURS.changed) > 700, 'the flagged tile is outlined in the flag colour')
  const clean = renderStationSheet(entries.map((e) => ({ ...e, flags: [] })), 'TEST')
  const cleanCount = (() => { let k = 0; for (let i = 0; i < clean.rgb.length; i += 3) if (clean.rgb[i] === COLOURS.changed[0] && clean.rgb[i + 1] === COLOURS.changed[1] && clean.rgb[i + 2] === COLOURS.changed[2]) k++; return k })()
  assert.equal(cleanCount, 0, 'no flag, no outline')
  assert.ok(decodePng(encodePng(sheet)).width === sheet.width)
})

await test('a BAY1 pack is read for its ground and its buildings as the core reads it', () => {
  // A 3 x 3 ground grid at 10-cell steps, no top grid, one building of 4 corners (ring end flagged 4) with base 25.
  const gw = 3, head = new Int32Array(16)
  head[0] = 0x3159_4142; head[4] = 10; head[5] = gw; head[6] = 1000; head[7] = 2000; head[8] = 0; head[9] = 0; head[12] = 1; head[13] = 4; head[14] = 0; head[15] = 0
  const ground = Int16Array.from([0, 10, 20, 0, 10, 20, 0, 10, 20])
  const rows = Int32Array.from([0, 4, 0, 0, 0, 25])
  const verts = Int32Array.from([1000, 2000, 1, 1010, 2000, 1, 1010, 2010, 1, 1000, 2010, 5])
  const buf = Buffer.concat([Buffer.from(head.buffer), Buffer.from(ground.buffer), Buffer.from(rows.buffer), Buffer.from(verts.buffer)])
  const p = readPack(buf)
  assert.deepEqual([p.gstep, p.gw, p.gx0, p.gz0], [10, 3, 1000, 2000])
  assert.deepEqual(Array.from(p.ground), Array.from(ground))
  assert.equal(p.buildings.length, 1)
  assert.equal(p.buildings[0].base, 25)
  assert.deepEqual(p.buildings[0].rings, [[[1000, 2000], [1010, 2000], [1010, 2010], [1000, 2010]]])
  assert.throws(() => readPack(Buffer.alloc(80)), /not a BAY1 pack/)
})

// ── The real course, where the data is ──

import * as data from '../../scripts/audit-course.mjs'
await test('a bore station\'s camera stands on the engine\'s bore floor, and an eye in the ground is flagged whatever the frame looks like (#704)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-course-'))
  try {
    // A 400 m bore climbing 15 m, as the Broadway Tunnel does from its east portal to its west one.
    const poly = new Poly([[0, 0], [0, -600]])
    const route = { poly, stands: [{ id: 'start', s: 0 }, { id: 'finish', s: 600 }], portals: [{ s: 100, kind: 'portal-in' }, { s: 500, kind: 'portal-out' }], tunnelAt: (s) => s > 100 && s <= 500 }
    const boreFloor = (x, z) => (-z > 100 && -z <= 500 ? 40 + ((-z - 100) / 400) * 15 : null)
    const stations = makeStations(route, []).filter((s) => s.tunnel)
    assert.ok(stations.length >= 6)
    // The old camera: one floor height (a gate's floorM, here the bore's middle) for the whole bore.
    const oneFloor = new Map(stations.map((s) => [s.n, stationCamera(s, 47.5)]))
    const shot = async (out, opts) => { await captureStations({ stations, cameras: oneFloor, size: [W, H], out: join(dir, out), client: fakeClient({ size: [W, H], dir, boreFloor, ...opts }), settleMs: 0 }); return imagePass({ stations, frameDir: join(dir, out), marks: [], groundOf: () => 0 }) }
    const fixed = await shot('fixed', {})
    for (const s of stations) {
      const f = fixed.frames[s.n]
      assert.equal(f.floorFrom, 'engine.tunnelY', `station ${s.n}`)
      assert.ok(Math.abs(f.camera[1] - (boreFloor(s.x, s.z) + EYE_M)) < 0.06, `station ${s.n}: eye ${f.camera[1]} over a floor of ${boreFloor(s.x, s.z)}`)
    }
    assert.deepEqual(fixed.flags.filter((f) => f.type === 'CAMERA_BURIED'), [])
    assert.equal(fixed.results.CAMERA_BURIED.examined, stations.length)
    // An engine that cannot say where the bore is keeps the one height: the stations past where the floor climbs over the eye are flagged.
    const old = await shot('old', { tunnelY: false })
    const want = stations.filter((s) => oneFloor.get(s.n)[1] - boreFloor(s.x, s.z) < BURIED_M).map((s) => s.n)
    assert.ok(want.length >= 2)
    assert.deepEqual(old.flags.filter((f) => f.type === 'CAMERA_BURIED').map((f) => f.station), want)
    assert.ok(old.frames[want[0]].notes.some((n) => n.includes('outside the bore')))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

await test('Bay to Broadway routes through every gate in order and the tunnel bore is a tunnel, on the staged release or the pilot squares', async () => {
  const found = data.findData()
  const dir = mkdtempSync(join(tmpdir(), 'audit-course-real-'))
  try {
    let report
    try { report = await data.audit({ courseId: 'bay-to-broadway', images: false, out: dir }) } catch (err) {
      console.log(`       skipped: ${err instanceof Error ? err.message : String(err)} (${found.whole ? 'staged release' : 'pilot squares only'})`)
      return
    }
    const gateOrder = report.gates.map((g) => g.dM)
    assert.deepEqual([...gateOrder].sort((a, b) => a - b), gateOrder, 'gates in drive order')
    assert.ok(report.gates.slice(1).every((g) => g.offRouteM <= 16), `every gate (the start is a pose, not a gate) on the route: ${JSON.stringify(report.gates)}`)
    assert.ok(report.stations.some((s) => s.kind === 'portal-in') && report.stations.some((s) => s.kind === 'portal-out'), 'the Broadway Tunnel has a mouth each end')
    assert.ok(report.stations.find((s) => s.ref === 'tunnel-bore').tunnel, 'the bore gate is in the tunnel')
    assert.ok(report.stations.every((s, i) => s.n === i + 1 && (i === 0 || s.dM >= report.stations[i - 1].dM)))
    assert.ok(report.lengthM > 3000, `length ${report.lengthM}`)
    for (const t of ['DEAD_END', 'DISCONNECTED', 'KERB_SEAM']) assert.ok(report.detectors[t].ran, `${t} ran`)
    assert.equal(report.summary.length, 10, 'a line a flag type')
    console.log(`       ${report.stations.length} stations over ${report.lengthM} m (${found.whole ? 'staged release' : 'pilot squares'}): ${report.summary.slice(0, 5).join(' | ')}`)
    if (!found.whole) assert.equal(report.detectors.FLOATING_BUILDING.ran, false, 'without tiles the building detector says it was skipped, not that it found nothing')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

console.log(failures.length ? `\naudit-course: ${failures.length} failed of ${passed + failures.length}` : `\naudit-course: ${passed} checks passed`)
process.exitCode = failures.length ? 1 : 0
