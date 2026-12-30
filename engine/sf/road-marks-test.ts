// Verification tests for authentic SF road-surface markings (#1418):
//   - Strict MARK style bit-packing, payload preservation in underDecks, and non-splitting of glyphs/covers/bars/patches
//   - Controlled synthetic corridors (red vs non-red transit, future vs active, taxi vs bus-only, bidirectional vs
//     one-way transit, Class II bike lanes & crossings, measured kerb fitting, crosswalk exclusion, PCI-driven repairs,
//     driver stencil order, perpendicular driveway rejection)
//   - Actual SF street graph verification (Mission St 16th-18th & 17th St Hoff-Capp in square 550.7_4179.5)
//
//   node engine/sf/road-marks-test.ts
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { covering } from '../test/changed.mjs'
import { deriveRoadData } from './road-surface-fetch.ts'
import { grid, MARKS, type RoadProfiles } from '../page/marks.ts'
import { ROAD_WORDS, roadFieldUpdater } from '../page/road-surface.ts'
import { roadFinishInstaller } from '../page/wasm.ts'
import {
  COVER,
  STENCIL,
  STYLE,
  ceilingOf,
  marksBytes,
  marksIn,
  marksOf,
  marksSummary,
  paintPlan,
  packStyle,
  payloadOf,
  said,
  underDecks,
} from './marks.ts'
import {
  DEFAULT_ROAD_SURFACE_URL,
  NON_SPLIT_KINDS,
  REPAIR_MAX_HALF_WIDTH,
  computeLaneLayout,
  corridorMarksOf,
  loadRoadSurfaceData,
  normalizeStreetName,
  obbIntersects,
  paintedCrossings,
  validateCorridorMarks,
} from './road-surface.ts'
import type { Marks, MarksSummary } from './marks.ts'
import type { CityRoadData } from './road-surface-fetch.ts'
import type {
  BikeLane, CorridorMarks, Ends, GraphCrossing, GraphKerb, GraphRoad, HandBlock, LaneBlock, Line, Mark, Point, RoadSurfaceData, StreetGraph,
} from './road-surface.ts'

/** Blocks described by hand. The painter finds the junctions by itself and does not read `intersections`. */
interface HandData { blocks: Record<string, HandBlock>; intersections: unknown[] }

/** Build a controlled orthogonal 4-way synthetic intersection graph (NS main street + EW cross street, 4 crosswalks, kerbs). */
function syntheticIntersectionGraph({
  nsName = 'Mission Street',
  ewName = '17th Street',
  nsCnnN = '9001',
  nsCnnS = '9002',
  ewCnnW = '8001',
  ewCnnE = '8002',
  nsKerbW = 62,
  nsKerbE = 96,
  ewKerbN = 56,
  ewKerbS = 78,
  blockLen = 1000,
  crossOffset = 95,
  includeDriveway = false,
} = {}): StreetGraph & Required<Pick<StreetGraph, 'crossings' | 'kerbs'>> {
  // Center junction node 10 at (0, 0). Crosswalk nodes at ±crossOffset. Far nodes at ±(crossOffset + blockLen).
  const far = crossOffset + blockLen
  const roads: GraphRoad[] = [
    // NS north block (southbound + northbound)
    { id: '1/1/2', nodes: [1, 2], line: [[0, -far], [0, -crossOffset]], lanes: 2, lanesInferred: false, cnn: nsCnnN, name: nsName, highway: 'primary' },
    { id: '1/2/1', nodes: [2, 1], line: [[0, -crossOffset], [0, -far]], lanes: 1, lanesInferred: false, cnn: nsCnnN, name: nsName, highway: 'primary' },
    // NS north box edge
    { id: '1/2/10', nodes: [2, 10], line: [[0, -crossOffset], [0, 0]], lanes: 2, lanesInferred: false, cnn: nsCnnN, name: nsName, highway: 'primary' },
    { id: '1/10/2', nodes: [10, 2], line: [[0, 0], [0, -crossOffset]], lanes: 1, lanesInferred: false, cnn: nsCnnN, name: nsName, highway: 'primary' },
    // NS south box edge
    { id: '2/10/3', nodes: [10, 3], line: [[0, 0], [0, crossOffset]], lanes: 2, lanesInferred: false, cnn: nsCnnS, name: nsName, highway: 'primary' },
    { id: '2/3/10', nodes: [3, 10], line: [[0, crossOffset], [0, 0]], lanes: 1, lanesInferred: false, cnn: nsCnnS, name: nsName, highway: 'primary' },
    // NS south block
    { id: '2/3/4', nodes: [3, 4], line: [[0, crossOffset], [0, far]], lanes: 2, lanesInferred: false, cnn: nsCnnS, name: nsName, highway: 'primary' },
    { id: '2/4/3', nodes: [4, 3], line: [[0, far], [0, crossOffset]], lanes: 1, lanesInferred: false, cnn: nsCnnS, name: nsName, highway: 'primary' },
    // EW west block
    { id: '3/5/6', nodes: [5, 6], line: [[-far, 0], [-crossOffset, 0]], lanes: 1, lanesInferred: false, cnn: ewCnnW, name: ewName, highway: 'secondary' },
    { id: '3/6/5', nodes: [6, 5], line: [[-crossOffset, 0], [-far, 0]], lanes: 1, lanesInferred: false, cnn: ewCnnW, name: ewName, highway: 'secondary' },
    // EW west box edge
    { id: '3/6/10', nodes: [6, 10], line: [[-crossOffset, 0], [0, 0]], lanes: 1, lanesInferred: false, cnn: ewCnnW, name: ewName, highway: 'secondary' },
    { id: '3/10/6', nodes: [10, 6], line: [[0, 0], [-crossOffset, 0]], lanes: 1, lanesInferred: false, cnn: ewCnnW, name: ewName, highway: 'secondary' },
    // EW east box edge
    { id: '4/10/7', nodes: [10, 7], line: [[0, 0], [crossOffset, 0]], lanes: 1, lanesInferred: false, cnn: ewCnnE, name: ewName, highway: 'secondary' },
    { id: '4/7/10', nodes: [7, 10], line: [[crossOffset, 0], [0, 0]], lanes: 1, lanesInferred: false, cnn: ewCnnE, name: ewName, highway: 'secondary' },
    // EW east block
    { id: '4/7/8', nodes: [7, 8], line: [[crossOffset, 0], [far, 0]], lanes: 1, lanesInferred: false, cnn: ewCnnE, name: ewName, highway: 'secondary' },
    { id: '4/8/7', nodes: [8, 7], line: [[far, 0], [crossOffset, 0]], lanes: 1, lanesInferred: false, cnn: ewCnnE, name: ewName, highway: 'secondary' },
  ]
  if (includeDriveway) {
    roads.push(
      { id: '99/7/99', nodes: [7, 99], line: [[crossOffset + 250, 0], [crossOffset + 250, -90]], lanes: 1, lanesInferred: true, cnn: ewCnnE, name: '17TH ST', highway: 'service' },
    )
  }
  const crossings: GraphCrossing[] = [
    { id: 'cN/20/2', nodes: [20, 2], line: [[-nsKerbW, -crossOffset], [0, -crossOffset]], markings: 'zebra' },
    { id: 'cN/2/21', nodes: [2, 21], line: [[0, -crossOffset], [nsKerbE, -crossOffset]], markings: 'zebra' },
    { id: 'cS/22/3', nodes: [22, 3], line: [[-nsKerbW, crossOffset], [0, crossOffset]], markings: 'zebra' },
    { id: 'cS/3/23', nodes: [3, 23], line: [[0, crossOffset], [nsKerbE, crossOffset]], markings: 'zebra' },
    { id: 'cW/24/6', nodes: [24, 6], line: [[-crossOffset, -ewKerbN], [-crossOffset, 0]], markings: 'zebra' },
    { id: 'cW/6/25', nodes: [6, 25], line: [[-crossOffset, 0], [-crossOffset, ewKerbS]], markings: 'zebra' },
    { id: 'cE/26/7', nodes: [26, 7], line: [[crossOffset, -ewKerbN], [crossOffset, 0]], markings: 'zebra' },
    { id: 'cE/7/27', nodes: [7, 27], line: [[crossOffset, 0], [crossOffset, ewKerbS]], markings: 'zebra' },
  ]
  const kerbs: GraphKerb[] = [
    { id: 'kNW', line: [[-nsKerbW, -far], [-nsKerbW, -crossOffset]] },
    { id: 'kNE', line: [[nsKerbE, -far], [nsKerbE, -crossOffset]] },
    { id: 'kSW', line: [[-nsKerbW, crossOffset], [-nsKerbW, far]] },
    { id: 'kSE', line: [[nsKerbE, crossOffset], [nsKerbE, far]] },
    { id: 'kWN', line: [[-far, -ewKerbN], [-crossOffset, -ewKerbN]] },
    { id: 'kWS', line: [[-far, ewKerbS], [-crossOffset, ewKerbS]] },
    { id: 'kEN', line: [[crossOffset, -ewKerbN], [far, -ewKerbN]] },
    { id: 'kES', line: [[crossOffset, ewKerbS], [far, ewKerbS]] },
  ]
  return { version: 1, square: '550.7_4179.5', roads, crossings, kerbs, tracks: [] }
}

test('MARK style bit-packing, Int32Array round-trip, and marksSummary counts', () => {
  for (const kind of Object.values(STYLE)) {
    for (const payload of [0, 1, 7, 49, 100, 128, 255]) {
      for (const ceiling of [0, 1, 401, 65535]) {
        const s = packStyle(kind, { ceiling, payload })
        assert.equal(s & 15, kind)
        assert.equal(payloadOf(s), payload)
        assert.equal(ceilingOf(s), ceiling ? ceiling - 1 : null)
      }
    }
  }
  const segs: Mark[] = [
    [0, 0, 100, 0, packStyle(STYLE.transitRed)],
    [0, 0, 100, 0, packStyle(STYLE.bikeGreen)],
    [0, 0, 100, 0, packStyle(STYLE.bikeCrossing)],
    [0, 0, 40, 0, packStyle(STYLE.stopBar)],
    [0, 0, 24, 0, packStyle(STYLE.stencil, { payload: STENCIL.bus })],
    [0, 0, 18, 0, packStyle(STYLE.stencil, { payload: STENCIL.bicycle })],
    [0, 0, 100, 0, packStyle(STYLE.laneWear, { payload: 49 })],
    [0, 0, 30, 0, packStyle(STYLE.repair, { payload: 12 })],
    [0, 0, 7, 0, packStyle(STYLE.iron, { payload: COVER.manhole })],
    [0, 0, 10, 0, packStyle(STYLE.iron, { payload: COVER.drain })],
  ]
  const raw: Marks = { covers: [[0, 0, 1000, 1000]], segs }
  const bytes = marksBytes(raw)
  assert.deepEqual(marksSummary(bytes), marksSummary(raw))
  const sum = marksSummary(bytes)
  assert.equal(sum.segments, 10)
  assert.equal(sum.byKind.transitRed, 1)
  assert.equal(sum.byKind.stencil, 2)
  assert.equal(sum.stencils.bus, 1)
  assert.equal(sum.stencils.bicycle, 1)
  assert.equal(sum.covers.manhole, 1)
  assert.equal(sum.covers.drain, 1)
  assert.deepEqual(sum.pci, { count: 1, min: 49, max: 49 })
  assert.match(said(bytes), /"transitRed":1/)
})

test('underDecks preserves upper payload byte and never splits glyphs, covers, crossings, stopBars, or patches', () => {
  const deckTop = (x: number) => (x >= 100 && x <= 320 ? 250 : null)
  const segs: Mark[] = [
    // Continuous strip with payload (laneWear PCI=49): MAY split across deck boundary, MUST preserve payload 49!
    [0, 0, 450, 0, packStyle(STYLE.laneWear, { payload: 49 })],
    // Atomic kinds longer than DECK_STEP=90 straddling deck boundary: MUST NOT split, MUST preserve payload & set ceiling!
    [80, 0, 240, 0, packStyle(STYLE.bikeCrossing, { payload: 0 })],
    [80, 10, 240, 10, packStyle(STYLE.stopBar, { payload: 0 })],
    [80, 20, 240, 20, packStyle(STYLE.stencil, { payload: STENCIL.taxi })],
    [80, 30, 240, 30, packStyle(STYLE.repair, { payload: 18 })],
    [80, 40, 240, 40, packStyle(STYLE.iron, { payload: COVER.drain })],
    // High-bit payload test (200) to guarantee signed bit 31 is preserved!
    [120, 50, 160, 50, packStyle(STYLE.stencil, { payload: 200 })],
  ]
  const out = underDecks({ covers: [], segs }, deckTop).segs

  // laneWear split into 3 pieces (before, under, after), all keeping payload=49
  const asphalt = out.filter((s) => (s[4] & 15) === STYLE.laneWear)
  assert.equal(asphalt.length, 3)
  for (const s of asphalt) assert.equal(payloadOf(s[4]), 49)
  assert.equal(ceilingOf(asphalt[0][4]), null)
  assert.equal(ceilingOf(asphalt[1][4]), 250)
  assert.equal(ceilingOf(asphalt[2][4]), null)

  // Atomic kinds stay single unsplit segments with exact payload and ceiling=250
  for (const [kind, expectedPayload] of [
    [STYLE.bikeCrossing, 0],
    [STYLE.stopBar, 0],
    [STYLE.repair, 18],
    [STYLE.iron, COVER.drain],
  ]) {
    assert.ok(NON_SPLIT_KINDS.has(kind))
    const matches = out.filter((s) => (s[4] & 15) === kind)
    assert.equal(matches.length, 1, `kind ${kind} must never be split`)
    assert.equal(payloadOf(matches[0][4]), expectedPayload, `kind ${kind} payload preserved`)
    assert.equal(ceilingOf(matches[0][4]), 250, `kind ${kind} ceiling applied`)
  }
  const stencils = out.filter((s) => (s[4] & 15) === STYLE.stencil)
  assert.equal(stencils.length, 2)
  assert.equal(payloadOf(stencils[0][4]), STENCIL.taxi)
  assert.equal(ceilingOf(stencils[0][4]), 250)
  assert.equal(payloadOf(stencils[1][4]), 200)
  assert.equal(ceilingOf(stencils[1][4]), 250)
})

test('a deck cut cannot leave a rounded sliver of wear angled into the crossing', () => {
  const style = packStyle(STYLE.laneWear, { payload: 45 })
  const segs: Mark[] = [[0, 0, 90, 4, style], [0, 20, 93, 24, style]]
  const out = underDecks({ covers: [], segs }, (x: number) => x < 85 ? 100 : null).segs
  assert.equal(out.length, 2)
  assert.ok(out.every(s => ceilingOf(s[4]) === 100 && payloadOf(s[4]) === 45))
})

test('only bounded profile records reach the frame loop while the GPU gets every mark', () => {
  const paint: Mark = [0, 5, 20, 5, STYLE.whiteLine]
  const details: Mark[] = [
    [2, 1, 150, 1, packStyle(STYLE.laneWear, { payload: 31, ceiling: 245 })],
    [20, 10, 30, 10, packStyle(STYLE.repair, { payload: 14 })],
    [18, 10, 18, 17, packStyle(STYLE.iron, { payload: 1 })],
  ]
  for (const [segs, expected] of [
    [[paint, ...details, paint], details],
    [Array(4097).fill(paint), []],
    [Array(4097).fill(details[0]), []],
    [[], []],
  ] as [Mark[], Mark[]][]) {
    const packet = marksBytes({ covers: [[-20, -20, 300, 300]], segs })
    let finish!: RoadProfiles
    const bytes = Uint8Array.from(packet).buffer
    const gpu = grid(bytes, subset => { finish = subset })!
    assert.deepEqual(gpu, grid(bytes))
    assert.equal(gpu[7], segs.length)
    structuredClone(bytes, { transfer: [bytes] })
    assert.deepEqual(Buffer.from(finish(0, 0)), marksBytes({ covers: [], segs: expected }))
  }
})

test('the paint shader visits local segments, including across signed bin edges', () => {
  const lines = [-256, -128, -64, 0, 64, 128, 256].map((z): Mark => [-350, z, 350, z, STYLE.whiteDash])
  const wear = [STYLE.laneWear, STYLE.repair].map((kind): Mark => [-350, 0, 350, 0, kind])
  const bytes = Uint8Array.from(marksBytes({ covers: [], segs: [...lines, ...wear] })).buffer
  let full!: RoadProfiles, small!: RoadProfiles
  const g = grid(bytes, read => { full = read })!
  const phone = grid(bytes, read => { small = read }, false)!
  assert.equal(phone[8], 0)
  assert.deepEqual(full(0, 0), small(0, 0))
  assert.equal(new Uint32Array(full(0, 0).buffer)[2], 2)
  const coarse = g[4] - (g[1] | 0) * g[2] - (g[0] | 0)
  assert.deepEqual(Array.from(g.subarray(g[5] + g[coarse], g[5] + g[coarse + 1])).slice(-2), [7, 8])
  const refs = (x: number, z: number) => {
    const col = (x >> 8) - (g[0] | 0), row = (z >> 8) - (g[1] | 0)
    const page = g[g[8] + row * g[2] + col]
    const k = page + ((z >> 5) & 7) * 8 + ((x >> 5) & 7)
    return Array.from(g.subarray(g[5] + g[k], g[5] + g[k + 1]))
  }
  for (const x of [-351, -256, -1, 0, 255, 350]) {
    for (const [i, [, z]] of lines.entries()) {
      for (const dz of [-20, 0, 20]) assert.ok(refs(x, z + dz).includes(i))
    }
  }
  // Only the paint that can reach it, then the wear and the repair, which the fast shade stops before (#2591).
  assert.deepEqual(refs(0, 0), [3, 7, 8])
  assert.deepEqual(refs(-1, -1), [3, 7, 8])
  assert.match(MARKS, new RegExp(`if \\(FAST_SHADE && small && \\(kind == ${STYLE.laneWear}u \\|\\| kind == ${STYLE.repair}u\\)\\) \\{ break; \\}`))
})

test('a city file keeps a complete, bounded window as the camera crosses bins and teleports', () => {
  // One long profile touches several bins. Dense streets elsewhere must
  // neither drop it nor be scanned on every frame.
  const here: Mark = [-500, -300, 800, 330, packStyle(STYLE.laneWear, { payload: 28, ceiling: 245 })]
  const edge: Mark = [535, 0, 545, 0, packStyle(STYLE.iron)]
  const far: Mark = [7000, 0, 7070, 0, packStyle(STYLE.repair, { payload: 12 })]
  const segs = [here, edge, far, ...Array(8192).fill([16000, 0, 16010, 0, STYLE.iron])]
  const raw = Uint8Array.from(marksBytes({ covers: [], segs })).buffer
  let local!: RoadProfiles
  const gpu = grid(raw, window => { local = window })!
  structuredClone([gpu, raw], { transfer: [gpu.buffer, raw] })
  const packet = (segs: Mark[]) => marksBytes({ covers: [], segs })
  const first = local(0, 0)
  assert.deepEqual(Buffer.from(first), packet([here, edge]))
  assert.equal(local(100, 0), first)
  assert.equal(local(180, 0), first, 'same profile set across a survey stride')
  assert.deepEqual(Buffer.from(local(7000, 0)), packet([far]))
  assert.deepEqual(Buffer.from(local(16000, 0)), packet([]))
  const empty = local(-2000, -2000)
  assert.deepEqual(Buffer.from(empty), packet([]))
  assert.equal(local(-3000, -3000), empty, 'empty space keeps its packet')
  assert.deepEqual(Buffer.from(local(0, 0)), packet([here, edge]))
})

test('municipal joins keep the latest dated condition, active route extent and directional bikeways', () => {
  const data = deriveRoadData([
    { cnn: '1', street_name: '03RD ST', pci_score: '91', pci_change_date: '2025-09-15' },
    { cnn: '1', street_name: '03RD ST', pci_score: '31', pci_change_date: '2023-01-01' },
    { cnn: '1', street_name: '03RD ST', pci_score: '100' },
  ], [
    { st_name: '3rd St', direction: 'Both', status: 'Future corridor' },
    { st_name: '3rd St', direction: 'Eastbound', status: 'Existing permanent transit lanes', redlane: 'red lane',
      shape: { type: 'LineString', coordinates: [[-122.42, 37.78], [-122.419, 37.78]] } },
  ], ['CLASS II', 'CLASS III'].map((facility, i) => ({
    attributes: { CNN: 1, STREETNAME: '03RD ST', FACILITY_T: facility, DIR: i ? 'E' : 'w ', SURFACE_TR: 'GREEN PAINT' },
  })))
  assert.deepEqual(data.pavement[1], ['3rd street', 91, '2025-09-15'])
  assert.deepEqual(data.bikes[1], [['3rd street', 'W', true]])
  assert.equal(data.transit.length, 1)
  const [a, b] = data.transit[0].line
  const out: Point = [b[0] + 640, b[1]]
  const road = (u: number, v: number, from: Point, to: Point, name = '3rd Street'): GraphRoad => ({
    id: '45/' + u + '/' + v, name, cnn: '1', nodes: [u, v], line: [from, to], lanes: 2, highway: 'primary',
  })
  const graph: StreetGraph = { square: '550.7_4179.5', roads: [road(1, 2, a, b), road(2, 1, b, a), road(2, 3, b, out), road(3, 2, out, b),
    road(1, 4, a, [a[0], a[1] + 150]), road(5, 6, a, b, '4th Street'), { ...road(7, 8, a, b), bridge: 'yes' }] }
  const { segs, handledRoadIds } = corridorMarksOf([graph], { surfaceData: data, paintPlanResult: paintPlan([graph]) })
  const of = (kind: number) => segs.filter(s => (s[4] & 15) === kind)
  assert.deepEqual([...handledRoadIds].sort(), ['45/1/2', '45/2/1', '45/2/3', '45/3/2'])
  assert.equal(of(STYLE.transitRed).length, 1)
  assert.ok(of(STYLE.transitRed)[0][2] <= b[0] + 2)
  assert.ok(of(STYLE.bikeGreen).length && of(STYLE.bikeGreen).every(([x, , end]) => x > end))
  assert.ok(of(STYLE.laneWear).every(s => payloadOf(s[4]) === 91))
  assert.equal(of(STYLE.repair).length, 0)
})

test('an asymmetric kerb fit emits one centreline for either numbering of the road nodes', () => {
  const roadSurface: RoadSurfaceData = { pavement: { 1: ['divisadero street', 70] }, bikes: {}, transit: [] }
  for (const [u, v] of [[1, 2], [2, 1]]) for (const side of [-1, 1]) {
    const road = { name: 'Divisadero Street', cnn: '1', lanes: 2, highway: 'primary' }
    const g: StreetGraph = { square: '550.7_4179.5', roads: [
      { ...road, id: '1/a', nodes: [u, v], line: [[0, 0], [550, 0]] },
      { ...road, id: '1/b', nodes: [v, u], line: [[550, 0], [0, 0]] },
    ], kerbs: [side * 40, -side * 85].map((z): GraphKerb => ({ line: [[0, z], [550, z]] })) }
    const counts: MarksSummary['byKind'] = marksSummary(marksOf([g], { roadSurface })).byKind
    assert.equal(counts.laneWear, 2)
    assert.equal(counts.whiteDash, 2)
    assert.equal(counts.yellowDouble, 1)
  }
})

test('side labels retain the right block and a transit type alias still needs a parallel route', () => {
  const data = deriveRoadData([
    { cnn: '1', street_name: '19TH AV E/S', pci_score: '45', pci_change_date: '2025-05-01' },
    { cnn: '2', street_name: 'O FARRELL ST', pci_score: '53', pci_change_date: '2025-05-01' },
  ], [], [])
  assert.equal(data.pavement[1][0], '19th avenue')
  assert.equal(normalizeStreetName("O'Farrell Street"), data.pavement[2][0])
  data.transit.push({ name: 'judah avenue', dir: 'E', red: true, taxi: false, line: [[0, 0], [500, 0]] })
  const roads = [0, 2000].map((z, i): GraphRoad => ({ id: '4/' + i, name: 'Judah Street', nodes: [2 * i, 2 * i + 1],
    cnn: String(3 + i), lanes: 1, line: [[0, z], [500, z]], highway: 'primary' }))
  const { segs } = marksOf([{ square: '550.7_4179.5', roads }], { roadSurface: data })
  assert.equal(segs.filter(s => (s[4] & 15) === STYLE.transitRed).length, 1)
})

test('one-way diagonal lanes use both kerbs and buffered cycle lanes leave room for parked cars', () => {
  const block = { lanes: { E: 3 } }
  const layout = computeLaneLayout(block, 'E', 60, 80, false)
  assert.deepEqual(layout.laneCenters, [-43, -10, 23])
  assert.deepEqual(layout.dividers, [-26.5, 6.5])
  // South Van Ness at 13th. The far kerb is across both carriageways.
  const open = computeLaneLayout(block, 'E', 30, 146, false)
  assert.ok(open.outerTravelEdge <= 28 && open.dividers[0] >= -50)
  // A genuinely off-centre road without room for two extra parking
  // lanes still centres the paint on its surveyed kerbs.
  assert.equal(computeLaneLayout(block, 'E', 40, 96, false).laneCenters[1], -28)
  assert.equal(computeLaneLayout({ lanes: { E: 1 } }, 'E', 30, 146, false).laneCenters[0], -16.5)
  const g = { square: '550.7_4179.5', roads: [
    { id: '1/1/2', nodes: [1, 2], line: [[0, 0], [600, 600]], name: 'South Street', cnn: '1', lanes: 3 },
  ] } as StreetGraph // left without a `highway`, which every road of a real graph has
  const data: RoadSurfaceData = { pavement: { 1: ['south street', 35] }, transit: [], bikes: {} }
  const made = marksOf([g], { roadSurface: data })
  const counts = marksSummary(made).byKind
  assert.equal(counts.yellowDouble ?? 0, 0)
  assert.equal(counts.whiteDash, 2)
  assert.equal(counts.laneWear, 3)
  const bike = computeLaneLayout({ bike: { dirs: ['N'] } }, 'N', 113)
  assert.ok(bike.buffer >= 10 && 113 - bike.outerTravelEdge >= 22 && 113 - bike.outerTravelEdge <= 30)
  assert.equal(bike.dividers.length, 0)
})

test('road relief retries an allocation refusal on a stationary camera and reloads once per replacement', () => {
  let bytes = new Uint8Array(12).fill(7)
  const install = roadFinishInstaller(() => bytes)
  let attempts = 0, loads = 0
  const core = {
    memory: new WebAssembly.Memory({ initial: 1 }),
    bay_marks_room() { return ++attempts === 1 ? 0 : 16 },
    bay_road_finish() {
      assert.deepEqual(new Uint8Array(core.memory.buffer, 16, bytes.length), bytes)
      return ++loads
    },
  }
  install(core, 0)
  install(core, 16)
  assert.deepEqual([attempts, loads], [1, 0])
  install(core, 1000)
  install(core, 15000)
  assert.deepEqual([attempts, loads], [2, 1])
  core.memory = new WebAssembly.Memory({ initial: 1 })
  install(core, 15001)
  bytes = new Uint8Array(12).fill(9)
  install(core, 15002)
  assert.deepEqual([attempts, loads], [4, 3])
})

test('a decoder refusal retries after staging, malformed road data stops', () => {
  let bytes = new Uint8Array(12)
  const install = roadFinishInstaller(() => bytes)
  let decodes = 0
  const core = {
    memory: new WebAssembly.Memory({ initial: 1 }),
    bay_marks_room: () => 16,
    bay_road_finish: () => [-2, 1, -1][decodes++],
  }
  for (const t of [0, 16, 499]) install(core, t)
  assert.equal(decodes, 1)
  for (const t of [500, 16000]) install(core, t)
  assert.equal(decodes, 2)
  bytes = new Uint8Array(12)
  for (const t of [16001, 36000]) install(core, t)
  assert.equal(decodes, 3)
})

test('a stationary survey serves the base on memory pressure and retries only incomplete detail', () => {
  const update = roadFieldUpdater()
  const memory = new WebAssembly.Memory({ initial: 3 })
  const knots = new Float32Array(memory.buffer, 16, ROAD_WORDS + 1)
  let epoch = 3, reads = 0
  const core: Parameters<typeof update>[0] = {
    memory, bay_road_epoch: () => epoch,
    bay_road_field_words: () => knots.length,
    bay_road_field(x, z) {
      assert.deepEqual([x, z], [124, 215])
      knots[0] = 87
      knots[ROAD_WORDS] = ++reads <= 2 ? -1 : 0
      return 16
    },
  }
  const writes: [height: number, flag: number][] = []
  const march: Parameters<typeof update>[1] = { roadField: (v) => writes.push([v[0], v[ROAD_WORDS]]) }
  const tick = (t: number) => update(core, march, 124.9, 215.1, t, true)
  for (const t of [0, 16, 499]) tick(t)
  assert.deepEqual(writes, [[87, -1]])
  for (const t of [500, 999, 1499]) tick(t)
  assert.equal(reads, 2)
  for (const t of [1500, 16000]) tick(t)
  assert.deepEqual(writes, [[87, -1], [87, -1], [87, 0]])
  epoch++
  tick(16001)
  assert.equal(reads, 4)
  delete core.bay_road_field
  tick(16002)
  tick(16003)
  assert.equal(writes.length, 5)
  assert.deepEqual(writes.at(-1), [-32768, undefined])
})

test('changed-file checks cover the road data, fetcher, generator and suite', () => {
  for (const file of ['road-surface.ts', 'road-surface-fetch.ts', 'road-surface-data.json', 'road-marks-test.ts']) {
    const { names } = covering(['engine/sf/' + file])
    assert.ok(names.has('road-marks') && names.has('street'), file)
  }
})

test('controlled corridor: red vs non-red transit, future corridors, taxi vs bus-only, bike crossings, kerbs & PCI', () => {
  const g = syntheticIntersectionGraph({ includeDriveway: true })

  // 1. Red active SB transit (with taxi) + NB general + Class II EW bikeway + PCI contrast (28 vs 85).
  const surfaceActive: HandData = {
    blocks: {
      '9001': { cnn: '9001', streetName: 'Mission Street', from: 'A', to: 'B', axis: 'NS', pci: 28, lanes: { S: 2, N: 1 }, transit: { dirs: ['S'], red: true, taxi: true, active: true }, bike: null },
      '9002': { cnn: '9002', streetName: 'Mission Street', from: 'B', to: 'C', axis: 'NS', pci: 55, lanes: { S: 2, N: 1 }, transit: { dirs: ['S'], red: true, taxi: false, active: true }, bike: null },
      '8001': { cnn: '8001', streetName: '17th Street', from: 'W', to: 'B', axis: 'EW', pci: 85, lanes: { E: 1, W: 1 }, transit: null, bike: { facility: 'CLASS II', dirs: ['E', 'W'] } },
      '8002': { cnn: '8002', streetName: '17th Street', from: 'B', to: 'E', axis: 'EW', pci: 76, lanes: { E: 1, W: 1 }, transit: null, bike: { facility: 'CLASS II', dirs: ['E', 'W'] } },
    },
    intersections: [
      { name: 'Mission & 17th', node: 10, bikeStreet: '17th Street', crossStreet: 'Mission Street', bikeCnns: ['8001', '8002'], bikeDirs: ['E', 'W'] },
    ],
  }
  const r1 = corridorMarksOf([g], { surfaceData: surfaceActive })
  assert.deepEqual(validateCorridorMarks(r1.segs, [g]), [])
  assert.deepEqual(r1.report.warnings, [])
  const s1 = marksSummary({ covers: [[0, 0, 0, 0]], segs: r1.segs })

  // Red transit present ONLY southbound (all transitRed segments have z1 > z0)
  const redSegs = r1.segs.filter((s) => (s[4] & 15) === STYLE.transitRed)
  assert.ok(redSegs.length >= 2)
  for (const [x0, z0, x1, z1] of redSegs) assert.ok(z1 > z0, 'red transit only on southbound')

  // Verify BUS -> TAXI -> ONLY near-to-far order on 9001 (north block, z < 0)
  const northStencils = r1.segs.filter((s) => (s[4] & 15) === STYLE.stencil && s[1] < -100 && s[3] < -100)
  const busZ = northStencils.filter((s) => payloadOf(s[4]) === STENCIL.bus).map((s) => s[1])
  const taxiZ = northStencils.filter((s) => payloadOf(s[4]) === STENCIL.taxi).map((s) => s[1])
  const onlyZ = northStencils.filter((s) => payloadOf(s[4]) === STENCIL.only).map((s) => s[1])
  assert.equal(busZ.length, taxiZ.length)
  assert.equal(busZ.length, onlyZ.length)
  assert.ok(busZ.length >= 1)
  for (let i = 0; i < busZ.length; i++) {
    assert.ok(busZ[i] < taxiZ[i] && taxiZ[i] < onlyZ[i], `BUS (${busZ[i]}) < TAXI (${taxiZ[i]}) < ONLY (${onlyZ[i]}) along SB travel`)
  }
  // On 9002 (taxi: false, z > 100), BUS & ONLY appear with ZERO TAXI!
  const southStencils = r1.segs.filter((s) => (s[4] & 15) === STYLE.stencil && s[1] > 100 && s[3] > 100)
  assert.ok(southStencils.some((s) => payloadOf(s[4]) === STENCIL.bus))
  assert.ok(southStencils.some((s) => payloadOf(s[4]) === STENCIL.only))
  assert.equal(southStencils.filter((s) => payloadOf(s[4]) === STENCIL.taxi).length, 0)

  // Both bike crossings across intersection + bike stencils + perpendicular driveway rejected!
  assert.equal(s1.byKind.bikeCrossing, 2)
  assert.ok(s1.stencils.bicycle >= 4)
  assert.ok(!r1.handledRoadIds.has('99/7/99'), 'perpendicular ALL-CAPS driveway must be rejected')

  // PCI-directed repairs: low-PCI block (9001, PCI 28) has more patches than high-PCI block (8001, PCI 85 -> 0 patches)
  const northPatches = r1.segs.filter((s) => (s[4] & 15) === STYLE.repair && s[1] < -100)
  const westPatches = r1.segs.filter((s) => (s[4] & 15) === STYLE.repair && s[0] < -100)
  assert.ok(northPatches.length > westPatches.length, `PCI 28 (${northPatches.length}) > PCI 85 (${westPatches.length})`)
  assert.equal(westPatches.length, 0)
  for (const p of r1.segs.filter((s) => (s[4] & 15) === STYLE.repair)) {
    const hw = payloadOf(p[4])
    assert.ok(hw >= 1 && hw <= REPAIR_MAX_HALF_WIDTH)
  }

  // 2. Non-red transit route (red: false, active: true) MUST skip kind 8 red strip while keeping stencils!
  const surfaceNonRed: HandData = {
    blocks: {
      '9001': { cnn: '9001', streetName: 'Mission Street', from: 'A', to: 'B', axis: 'NS', pci: 70, lanes: { S: 2, N: 1 }, transit: { dirs: ['S'], red: false, taxi: true, active: true }, bike: null },
    },
    intersections: [],
  }
  const rNonRed = corridorMarksOf([g], { surfaceData: surfaceNonRed })
  assert.deepEqual(validateCorridorMarks(rNonRed.segs, [g]), [])
  assert.equal(rNonRed.segs.filter((s) => (s[4] & 15) === STYLE.transitRed).length, 0, 'skip red on nonred routes')
  assert.ok(rNonRed.segs.some((s) => (s[4] & 15) === STYLE.stencil && payloadOf(s[4]) === STENCIL.bus), 'nonred transit still emits BUS stencil')

  // 3. Future corridor (active: false) MUST skip both red strip and transit stencils!
  const surfaceFuture: HandData = {
    blocks: {
      '9001': { cnn: '9001', streetName: 'Mission Street', from: 'A', to: 'B', axis: 'NS', pci: 70, lanes: { S: 2, N: 1 }, transit: { dirs: ['S'], red: true, taxi: true, active: false }, bike: null },
    },
    intersections: [],
  }
  const rFuture = corridorMarksOf([g], { surfaceData: surfaceFuture })
  assert.equal(rFuture.segs.filter((s) => (s[4] & 15) === STYLE.transitRed).length, 0)
  assert.equal(rFuture.segs.filter((s) => (s[4] & 15) === STYLE.stencil && payloadOf(s[4]) === STENCIL.bus).length, 0)

  // 4. Measured kerb width fitting: narrow kerb pulls red transit strip inward so outer edge stays inside kerb!
  const cramped = corridorMarksOf([syntheticIntersectionGraph({ nsKerbW: 48 })], { surfaceData: surfaceActive })
  assert.equal(cramped.report.blocks['9001'].dirs.S!.fitsKerb, false)
  assert.ok(!cramped.segs.some((s) => ([STYLE.transitRed, STYLE.whiteDash] as number[]).includes(s[4] & 15)))
  const yellow = (r: CorridorMarks) => r.segs.filter(([x, , endX, , style]) => x === 0 && endX === 0 && (style & 15) === STYLE.yellowDouble)
  assert.ok(yellow(r1).length >= 2)
  assert.deepEqual(yellow(cramped), yellow(r1), 'a rejected lane must keep the mapped centreline')
  const tapered = syntheticIntersectionGraph()
  for (const p of tapered.kerbs.find((k) => k.id === 'kES')!.line) p[1] = 44
  const crossing = corridorMarksOf([tapered], { surfaceData: surfaceActive }).report.intersections[0].bikeCrossings
  const east = crossing.find((c) => c.dir === 'E')!
  assert.deepEqual([east.offsetCells, east.outOffsetCells, east.a[1], east.b[1]], [41.5, 33.5, 42, 34])
  // The tapered route used to round down to 134.24 cells, clipping dash five.
  const length = Math.hypot(east.b[0] - east.a[0], east.b[1] - east.a[1])
  assert.ok(length >= 135 && length < 136.5)
  const west = crossing.find((c) => c.dir === 'W')!
  assert.equal(west.a[1], west.b[1])
  const narrow = computeLaneLayout(surfaceActive.blocks['9001'], 'S', 58)
  assert.ok(narrow.fitsKerb && narrow.outerTravelEdge <= 56)
  const wide = computeLaneLayout(surfaceActive.blocks['9001'], 'S', 90)
  assert.ok(wide.fitsKerb && wide.transitCenter === 49 && wide.dashOff === 33)
})

test('a junction split by intermediate nodes keeps its centre clear and connects the bike lanes', () => {
  const g = syntheticIntersectionGraph()
  // A change in road classification inside the box, as at 21st and Valencia.
  g.roads = g.roads.flatMap((r): GraphRoad[] => {
    if (!r.nodes.includes(7) || !r.nodes.includes(10)) return [r]
    const [u, v] = r.nodes, [a, b] = r.line
    return [
      { ...r, id: '5/' + u + '/11', nodes: [u, 11], line: [a, [46, 0]], highway: 'residential' },
      { ...r, id: '6/11/' + v, nodes: [11, v], line: [[46, 0], b] },
    ]
  })
  const rows: [string, 'E' | 'W', boolean][] = [['17th street', 'E', true], ['17th street', 'W', true]]
  const roadSurface: RoadSurfaceData = { pavement: { 9001: ['mission street', 62], 9002: ['mission street', 62], 8001: ['17th street', 55], 8002: ['17th street', 55] },
    bikes: { 8001: rows, 8002: rows }, transit: [] }
  const { segs } = marksOf([g], { roadSurface })
  const inside = segs.filter(([x, z, ex, ez]) => Math.abs(x) < 80 && Math.abs(ex) < 80 && Math.abs(z) < 80 && Math.abs(ez) < 80)
  assert.equal(inside.filter(s => (s[4] & 15) === STYLE.bikeCrossing).length, 2)
  assert.ok(inside.every(s => ([STYLE.bikeCrossing, STYLE.iron] as number[]).includes(s[4] & 15)), 'only bike crossings and a cover inside')
})

test('ordinary paint stays out of a divided junction even with missing or cross-street block IDs', () => {
  const g = syntheticIntersectionGraph()
  // The street crosses two carriageways. The link across the median
  // and the east approach inherited the other street's block number.
  for (const r of g.roads) if (r.nodes.includes(7) && r.nodes.includes(10)) {
    r.nodes = r.nodes.map(n => n === 10 ? 11 : n) as GraphRoad['nodes']
    r.line = r.line.map(([x, z]) => [x || 36, z]) as Line
    r.cnn = '9001'
    r.lanes = 2
  }
  const link = { cnn: null, name: '17th Street', highway: 'secondary', lanes: 2 }
  g.roads.push({ ...link, id: '8/a', nodes: [10, 11], line: [[0, 0], [36, 0]] },
    { ...link, id: '8/b', nodes: [11, 10], line: [[36, 0], [0, 0]] },
    { ...link, id: '9/a', name: 'Mission Street', nodes: [11, 12], line: [[36, 0], [36, 95]], lanes: 1 })
  const roadSurface: RoadSurfaceData = { pavement: { 9001: ['mission street', 70] }, bikes: {}, transit: [] }
  const { segs } = marksOf([g], { roadSurface })
  const lines = segs.filter(s => ([STYLE.yellowDouble, STYLE.whiteDash] as number[]).includes(s[4] & 15))
  assert.ok(lines.some(([a, b, c]) => Math.max(a, c) > 95 && b === 0), 'keep the actual cross street')
  assert.ok(lines.every(([x, z, ex, ez]) => Math.min(Math.hypot(x, z), Math.hypot(ex, ez)) >= 110),
    'no dashes or yellow line crossing the median, junction interior or zebra')
})

test('diagonal branches and turn pockets between crossings belong to one junction', () => {
  const g = syntheticIntersectionGraph()
  // The two halves of a diagonal fall on opposite sides of the compass
  // boundary. A one-way fork joins inside the box, as at 6th and Howard.
  g.roads = g.roads.flatMap((r): GraphRoad[] => {
    if (!r.nodes.includes(7) || !r.nodes.includes(10)) return [r]
    const [u, v] = r.nodes, [a, b] = r.line
    return [
      { ...r, id: '7/' + u + '/11', nodes: [u, 11], line: [a, [47, 3]], lanes: 2 },
      { ...r, id: '7/11/' + v, nodes: [11, v], line: [[47, 3], b], lanes: 2 },
    ]
  })
  g.roads.push({ ...g.roads[0], id: '8/2/11', nodes: [2, 11], line: [[0, -95], [47, 3]], name: '17TH ST' })
  const rotate = ([x, z]: Point) => [(x - z) * Math.SQRT1_2, (x + z) * Math.SQRT1_2].map(Math.round) as Point
  for (const r of [...g.roads, ...g.crossings, ...g.kerbs]) r.line = r.line.map(rotate) as Line
  for (const pavement of [{}, { 8002: ['17th street', 55] }] as CityRoadData['pavement'][]) {
    const { segs } = marksOf([g], { roadSurface: { pavement, bikes: {}, transit: [] } })
    const lines = segs.filter(s => ([STYLE.yellowDouble, STYLE.whiteDash, STYLE.laneWear] as number[]).includes(s[4] & 15))
    assert.ok(lines.some(([x, z, ex, ez]) => Math.hypot(x - ex, z - ez) > 800))
    assert.ok(lines.every(([x, z, ex, ez]) => Math.min(Math.hypot(x, z), Math.hypot(ex, ez)) > 95))
  }
})

test('an unmarked arm clears the transverse lanes across short splits and keeps the block beyond', () => {
  const g = syntheticIntersectionGraph()
  g.crossings = g.crossings.filter(c => !c.nodes.includes(7))
  for (const r of g.roads) if (r.nodes.includes(7)) {
    r.line = r.line.map(([x, z]) => [x === 95 ? 15 : x, z]) as Line
    r.lanes = 2
  }
  for (const pavement of [{}, { 8002: ['17th street', 55] }] as CityRoadData['pavement'][]) {
    const { segs } = marksOf([g], { roadSurface: { pavement, bikes: {}, transit: [] } })
    const east = segs.filter(([x, , ex, , style]) => Math.max(x, ex) > 0 &&
      ([STYLE.whiteDash, STYLE.yellowDouble, STYLE.laneWear] as number[]).includes(style & 15) && x !== ex)
    assert.ok(east.some(([x, , ex, , style]) => (style & 15) === STYLE.yellowDouble && Math.abs(ex - x) > 950))
    assert.ok(east.every(([x, , ex]) => Math.min(x, ex) >= 33))
  }
})

test('an unmarked arm stops at the fitted side of a one-way street', () => {
  for (const [west, east, lanes, setback] of [
    [103, 50, 3, 79], [76, 76, 3, 52.5], [50, 103, 3, 26],
    [36, 70, 1, 19.5], // keep the mapped path clear at an open median, as on Point Lobos
  ]) {
    const g = syntheticIntersectionGraph({ nsKerbW: west, nsKerbE: east, crossOffset: 125 })
    g.crossings = g.crossings.filter(c => !c.nodes.includes(6))
    g.roads = g.roads.filter(r => r.name !== 'Mission Street' || r.line[0][1] < r.line[1][1])
    for (const r of g.roads) if (r.name === 'Mission Street') r.lanes = lanes
    const roadSurface: RoadSurfaceData = { pavement: { 9001: ['mission street', 70], 9002: ['mission street', 70] }, bikes: {}, transit: [] }
    const { segs } = marksOf([g], { roadSurface })
    const lines = segs.filter(([x, z, a, b, style]) => (style & 15) === STYLE.yellowDouble && z === 0 && b === 0 && x < 0 && a < 0)
    const end = Math.max(...lines.flatMap(([x, , a]) => [x, a]))
    assert.ok(Math.abs(end + setback) <= 0.5, `west kerb ${west}, expected setback ${setback}, got ${-end}`)
  }
})

test('a same-name fork uses the continuing carriageway in either survey order', () => {
  const g = syntheticIntersectionGraph({ nsKerbW: 103, nsKerbE: 50, crossOffset: 125 })
  g.crossings = g.crossings.filter(c => !c.nodes.includes(6))
  g.roads = g.roads.filter(r => r.name !== 'Mission Street' || (r.cnn === '9001' && r.line[0][1] < r.line[1][1]))
  const through = g.roads.find(r => r.id === '1/1/2')!
  for (const r of g.roads) if (r.name === 'Mission Street') r.lanes = 3
  const turn: GraphRoad = { ...through, id: '9/99/2', nodes: [99, 2], line: [[500, -125], [0, -125]], cnn: '9003', lanes: 1 }
  const surfaceData: RoadSurfaceData = { pavement: { 9001: ['mission street', 70], 9003: ['mission street', 70] }, bikes: {}, transit: [] }
  const setback = (roads: GraphRoad[]) => {
    const graphs = [{ ...g, roads }]
    const result = corridorMarksOf(graphs, { surfaceData, paintPlanResult: paintPlan(graphs) })
    return -result.trimmed!.get('3/6/10')![1][0]
  }
  assert.equal(setback([...g.roads, turn]), 79)
  assert.equal(setback([turn, ...g.roads]), 79)
  const reverse = (r: GraphRoad): GraphRoad => r.name === 'Mission Street' ? { ...r, nodes: [...r.nodes].reverse() as GraphRoad['nodes'], line: [...r.line].reverse() as Line } : r
  assert.equal(setback([turn, ...g.roads].map(reverse)), 79)
  // The way ID can change at a crossing. Equally aligned candidates
  // need clearance for the wider branch whichever one is listed first.
  through.id = '8/1/2'
  const narrow: GraphRoad = { ...turn, line: [[0, -625], [0, -125]] }
  assert.equal(setback([narrow, ...g.roads]), 79)
  assert.equal(setback([...g.roads, narrow]), 79)
  // Without a continuation, retain the nominal three-lane setback.
  assert.equal(setback([turn, ...g.roads.filter(r => r !== through)]), 52.5)
})

test('a zebra remains continuous across short rail splits and clears its perpendicular neighbour', () => {
  const crossing = (id: number, a: Point, b: Point): GraphCrossing => ({ id: String(id), nodes: [id, id + 1], line: [a, b], markings: 'ladder' })
  const g: StreetGraph = { square: '550.7_4179.5', roads: [], crossings: [
    crossing(1, [-100, 0], [-9, 0]), crossing(2, [-9, 0], [9, 0]), crossing(3, [9, 0], [100, 0]),
    crossing(4, [100, 7], [100, 120]), crossing(5, [200, 0], [205, 0]),
  ] }
  const { segs } = marksOf([g, g])
  assert.equal(segs.length, 2)
  const [across, down] = segs
  assert.ok(across[0] < -90 && across[2] > 75 && down[3] > 110)
  assert.ok(!obbIntersects(...across.slice(0, 4) as Ends, 15, ...down.slice(0, 4) as Ends, 15))
})

test('a shorter zebra yields to a full rainbow crossing', () => {
  const g: StreetGraph = { square: '550.7_4179.5', roads: [], crossings: [
    { id: 'white', nodes: [1, 2], line: [[0, 0], [100, 0]], markings: 'zebra' },
    { id: 'pride', nodes: [2, 3], line: [[100, 0], [100, 120]], markings: 'zebra' },
  ] }
  const { segs: [white, rainbow] } = marksOf([g], { colours: { ways: { pride: 'rainbow' }, nodes: {} } })
  assert.deepEqual(rainbow.slice(0, 4), [100, 0, 100, 120])
  assert.ok(!obbIntersects(...white.slice(0, 4) as Ends, 15, ...rainbow.slice(0, 4) as Ends, 15))
})

test('a diagonal zebra retains its complete last bar on the cell grid', () => {
  const g: StreetGraph = { square: '550.7_4179.5', roads: [], crossings: [
    { id: 'short', nodes: [1, 2], line: [[0, 0], [23, 23]], markings: 'zebra' },
  ] }
  const { segs: [[x, z, a, b]] } = marksOf([g])
  const length = Math.hypot(a - x, b - z)
  assert.ok(length >= 22 && length < 23.5, `rounded length ${length}`)
})

test('a pair of zebras from an inset island node starts at the two actual curbs', () => {
  const g: Pick<StreetGraph, 'crossings' | 'kerbs'> = {
    crossings: [
      { id: 'one', nodes: [1, 2], line: [[0, 0], [202, 0]], markings: 'zebra' },
      { id: 'two', nodes: [1, 3], line: [[0, 0], [0, 214]], markings: 'zebra' },
    ],
    kerbs: [{ line: [[58, -80], [58, 70], [-80, 70]] }],
  }
  const [first, second] = paintedCrossings([g])
  assert.ok(Math.hypot(first.a[0] - 58, first.a[1]) <= 5)
  assert.ok(Math.hypot(second.a[0], second.a[1] - 70) <= 5)
  assert.ok(!obbIntersects(...first.a, ...first.b, 15, ...second.a, ...second.b, 15))
})

test('a separately mapped transit lane retains its axis along an open median', () => {
  const block: LaneBlock = { lanes: { E: 1 }, transit: { dirs: ['E'], active: true } }
  const lane = computeLaneLayout(block, 'E', 28, 152, false)
  assert.ok(lane.fitsKerb)
  assert.equal(lane.transitCenter, 0)
  assert.equal(lane.outerTravelEdge, 16)
})

test('rounding a skew zebra between two neighbours preserves corner clearance', () => {
  const g: StreetGraph = { square: '550.7_4179.5', roads: [], crossings: [
    { id: 'middle', nodes: [1, 2], line: [[-26, -160], [1, 6]], markings: 'zebra' },
    { id: 'south', nodes: [3, 4], line: [[173, -13], [13, 12]], markings: 'zebra' },
    { id: 'north', nodes: [5, 6], line: [[-38, -158], [-23, -137]], markings: 'zebra' },
  ] }
  const { segs: [middle, south, north] } = marksOf([g])
  for (const neighbour of [south, north])
    assert.ok(!obbIntersects(...middle.slice(0, 4) as Ends, 15, ...neighbour.slice(0, 4) as Ends, 15))
  assert.ok(Math.hypot(middle[2] - middle[0], middle[3] - middle[1]) >= 130)
})

test('overlapping short refuges each retain two bars even when neither can be trimmed', () => {
  const g: StreetGraph = { square: '550.7_4179.5', roads: [], crossings: [
    { id: 'x', nodes: [1, 2], line: [[-10, 0], [10, 0]], markings: 'zebra' },
    { id: 'z', nodes: [3, 4], line: [[0, -10], [0, 10]], markings: 'zebra' },
  ] }
  const { segs } = marksOf([g])
  assert.equal(segs.length, 2)
  for (const [x, z, a, b] of segs) assert.equal(Math.hypot(a - x, b - z), 22)
})

test('a middle stop bar connects both outer lanes regardless of survey order', () => {
  const block: HandBlock = { cnn: '1', streetName: 'Main Street', axis: 'EW', lanes: { E: 1 }, pci: 75 }
  const crossings = [0, 40, 80].map((z): GraphCrossing => ({
    id: 'c' + z, nodes: [z, z + 40], line: [[0, z], [0, z + 40]], markings: 'zebra',
  }))
  for (const order of [[0, 80, 40], [80, 40, 0]]) {
    const roads = order.map((z): GraphRoad => ({ id: 'r' + z, name: block.streetName, cnn: '1', highway: 'primary',
      nodes: [z + 1, z], line: [[-500, z], [0, z]], lanes: 1 }))
    const bars = (kerbs: GraphKerb[]) => corridorMarksOf([{ roads, crossings, kerbs }], { surfaceData: { blocks: { 1: block } } })
      .segs.filter(s => (s[4] & 15) === STYLE.stopBar)
    assert.equal(bars([]).length, 1)
    assert.equal(bars([{ id: 'divider', line: [[-70, 37], [0, 37]] }]).length, 2)
  }
})

test('bike dashes fit beside an offset zebra without drifting out of the approach lane', () => {
  const g = syntheticIntersectionGraph()
  const bike: BikeLane = { dirs: ['E'], green: true }
  const blocks = Object.fromEntries(['8001', '8002'].map((cnn): [string, HandBlock] => [cnn,
    { cnn, streetName: '17th Street', axis: 'EW', lanes: { E: 1, W: 1 }, pci: 75, bike }]))
  const crossing = () => corridorMarksOf([g], { surfaceData: { blocks } }).segs
    .filter(s => (s[4] & 15) === STYLE.bikeCrossing)
  const [[, z]] = crossing()
  const zebra: GraphCrossing = { id: 'median', nodes: [40, 41], line: [[-55, z + 22], [55, z + 22]], markings: 'zebra' }
  g.crossings.push(zebra)
  const fitted = crossing()
  assert.equal(fitted.length, 1)
  assert.ok(fitted[0][1] < z && fitted[0][1] >= z - 4)
  assert.deepEqual(validateCorridorMarks(fitted, [g]), [])
  zebra.line = [[-55, z + 10], [55, z + 10]]
  assert.deepEqual(crossing(), [], 'do not move into the traffic lane to force a crossing')
})

test('a lone crossing on a side street preserves the through lanes', () => {
  const g = syntheticIntersectionGraph()
  g.crossings = g.crossings.filter(c => c.nodes.includes(2))
  const roadSurface: RoadSurfaceData = { pavement: {}, bikes: {}, transit: [] }
  const { segs } = marksOf([g], { roadSurface })
  const through = segs.filter(s => (s[4] & 15) === STYLE.yellowDouble && s[1] === 0 && s[3] === 0)
  assert.ok(through.some(([x, , end]) => Math.max(x, end) === 0))
  assert.ok(through.some(([x, , end]) => Math.min(x, end) === 0))
})

test('two nearby T junctions with distinct side streets retain the through block', () => {
  const roads: GraphRoad[] = [], crossings: GraphCrossing[] = []
  const connect = (u: number, v: number, a: Point, b: Point, name: string) => {
    const road = { name, highway: 'secondary', lanes: 1 }
    roads.push({ ...road, id: u + '/' + v, nodes: [u, v], line: [a, b] },
      { ...road, id: v + '/' + u, nodes: [v, u], line: [b, a] })
  }
  connect(1, 2, [-500, 0], [0, 0], 'Main Street')
  connect(2, 3, [0, 0], [120, 0], 'Main Street')
  connect(3, 4, [120, 0], [620, 0], 'Main Street')
  for (const [node, x, name] of [[2, 0, 'First Street'], [3, 120, 'Second Street']] as const) {
    connect(node, node + 10, [x, 0], [x, 95], name)
    crossings.push({ id: name, nodes: [node + 10, node + 20], line: [[x - 40, 95], [x + 40, 95]], markings: 'zebra' })
  }
  const { segs } = marksOf([{ square: '550.7_4179.5', roads, crossings }], { roadSurface: { pavement: {}, bikes: {}, transit: [] } })
  assert.ok(segs.some(([x, z, a, b, style]) => (style & 15) === STYLE.yellowDouble &&
    z === 0 && b === 0 && Math.min(x, a) === 0 && Math.max(x, a) === 120))
})

test('a skew crossing trims the edge of the lane instead of removing the entire run', () => {
  const g = syntheticIntersectionGraph()
  for (const crossing of g.crossings.slice(0, 2))
    for (const p of crossing.line) p[1] += 0.4 * p[0]
  const data: RoadSurfaceData = { blocks: { 9001: { cnn: '9001', streetName: 'Mission Street', axis: 'NS', lanes: { S: 2, N: 1 },
    pci: 60, transit: { dirs: ['S'], active: true, red: true } } } }
  const { segs } = corridorMarksOf([g], { surfaceData: data })
  assert.deepEqual(validateCorridorMarks(segs, [g]), [])
  assert.ok(segs.some(([x, z, ex, ez, style]) => (style & 15) === STYLE.transitRed && ez - z > 900))
  assert.ok(segs.some(([x, z, ex, ez, style]) => (style & 15) === STYLE.laneWear && x < -30 && ez - z > 900))
})

test('exact 2D SAT crosswalk test distinguishes perpendicular clear ends from real overlaps', () => {
  // Perpendicular segment ending 18 cells before a crosswalk of half-width 15 -> CLEAR!
  assert.equal(obbIntersects(18, 0, 120, 0, 8.5, 0, -80, 0, 80, 15), false)
  // Perpendicular segment ending 14 cells from crosswalk -> OVERLAPS!
  assert.equal(obbIntersects(14, 0, 120, 0, 8.5, 0, -80, 0, 80, 15), true)
  // Parallel segment at y=25 with halfW=8.5 vs crosswalk at y=0 with halfW=15 -> 25 > 23.5 -> CLEAR!
  assert.equal(obbIntersects(-50, 25, 50, 25, 8.5, -50, 0, 50, 0, 15), false)
  // Parallel segment at y=20 with halfW=8.5 -> 20 < 23.5 -> OVERLAPS!
  assert.equal(obbIntersects(-50, 20, 50, 20, 8.5, -50, 0, 50, 0, 15), true)
})

const SF_GRAPH_DIR = join(homedir(), '.village', 'engine', 'bay', 'sf-450-city', 'packs', 'graph')
const MISSION_SQ = join(SF_GRAPH_DIR, '550.7_4179.5.json')

test('actual SF street graph: Mission St (16th-18th) & 17th St (Hoff-Capp) verified corridor & marksIn default', (t) => {
  if (!existsSync(MISSION_SQ)) {
    t.skip(`SF city graph not present at ${MISSION_SQ}`)
    return
  }
  const graph: StreetGraph = JSON.parse(readFileSync(MISSION_SQ, 'utf8'))
  const surfaceData = loadRoadSurfaceData(DEFAULT_ROAD_SURFACE_URL)
  // Isolate the original six blocks for the same detailed assertions. The
  // surrounding square now has other routes and crossings of its own.
  const pilot = new Set<string | null | undefined>(['796000', '797000', '9116000', '9117000', '9118000', '9119000'])
  const fixture = { ...graph, roads: graph.roads.map((r) => pilot.has(r.cnn) ? r : { ...r, cnn: null }) }
  const cor = corridorMarksOf([fixture], { surfaceData, paintPlanResult: paintPlan([fixture]) })

  assert.deepEqual(validateCorridorMarks(cor.segs, [graph]), [], 'zero geometry or crosswalk violations')
  assert.deepEqual(cor.report.warnings, [], 'zero corridor layout warnings')

  // Verify all 6 blocks present and kerb-fitted
  assert.deepEqual(Object.keys(cor.report.blocks).sort(), ['796000', '797000', '9116000', '9117000', '9118000', '9119000'])
  for (const br of Object.values(cor.report.blocks)) {
    for (const dirInfo of Object.values(br.dirs)) {
      assert.equal(dirInfo.fitsKerb, true, `${br.cnn} must fit measured kerbs`)
      assert.ok(dirInfo.kerbWidth !== null && dirInfo.kerbWidth >= 120 && dirInfo.kerbWidth <= 170)
    }
  }

  // Mission St: Southbound has red transit, Northbound does NOT
  for (const cnn of ['9116000', '9117000', '9118000', '9119000']) {
    assert.equal(cor.report.blocks[cnn].dirs.S!.hasRedTransit, true)
    assert.equal(cor.report.blocks[cnn].dirs.N!.hasRedTransit, false)
  }

  // Mission & 17th intersection: both Eastbound and Westbound dashed green bike crossings
  assert.equal(cor.report.intersections.length, 1)
  const ix = cor.report.intersections[0]
  assert.equal(ix.name, 'Mission Street & 17th Street')
  assert.deepEqual(ix.center, [511273, 702729])
  assert.deepEqual(ix.bikeCrossings.map((c) => c.dir).sort(), ['E', 'W'])

  const corSum = marksSummary({ covers: [[0, 0, 0, 0]], segs: cor.segs })
  assert.ok(corSum.byKind.transitRed >= 8)
  assert.ok(corSum.byKind.bikeGreen >= 8)
  assert.equal(corSum.byKind.bikeCrossing, 2)
  assert.equal(corSum.byKind.stopBar, 7)
  assert.ok(corSum.stencils.bus >= 6 && corSum.stencils.taxi >= 6 && corSum.stencils.only >= 6)
  assert.ok(corSum.stencils.bicycle >= 6)
  assert.ok(corSum.stencils.straight >= 6 && corSum.stencils.right >= 2)
  assert.ok(corSum.covers.manhole >= 6 && corSum.covers.drain >= 6)
  assert.ok(corSum.byKind.repair >= 5)
  assert.deepEqual(corSum.pci, { count: corSum.byKind.laneWear, min: 31, max: 84 })

  // Test default marksIn() signature used by sf/build.ts & serve.mjs on a temp directory with 550.7_4179.5.json
  const tmp = mkdtempSync(join(tmpdir(), 'vw-marks-1418-'))
  try {
    copyFileSync(MISSION_SQ, join(tmp, '550.7_4179.5.json'))
    const made = marksIn(tmp)
    const bytes = marksBytes(made)
    const sum = marksSummary(bytes)
    assert.equal(sum.squares, 1)
    assert.ok(sum.byKind.transitRed > corSum.byKind.transitRed)
    assert.ok(sum.byKind.bikeCrossing > 2)
    assert.ok(sum.byKind.stencil > corSum.byKind.stencil)
    assert.ok(sum.byKind.iron > corSum.byKind.iron)
    assert.deepEqual(sum, marksSummary(made))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
