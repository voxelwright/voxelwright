// Surveyed kerb extraction & rail-mark shading invariants (#899):
//   1. Closed pedestrian islands > 400 m² with no road inside keep positive (CW) winding (interior = PAVEMENT).
//   2. Closed kerb loops that enclose roads (e.g. Ferry Plaza 5698 spanning NB & SB Embarcadero) split at
//      road crossings and polarity flips so every curb face keeps LEFT = PAVEMENT, RIGHT = ROAD.
//   3. MARKS WGSL supports `railsOnly` so streetcar/cable-car rails draw on concrete medians without leaking road paint.
//
//   node --test engine/test/kerbs.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cityGraphs, kerbsOf, kerbsBytes, kerbsIn } from '../sf/kerbs.mjs'
import { blockWidth, widthsOf, widthAt } from '../sf/sidewalk-widths.mjs'
import { MARKS } from '../page/marks.ts'
import { litPrimaryWgsl } from '../page/march-shade/lit-primary.ts'

const signedArea2 = (pts) => {
  let a = 0
  for (let i = 0; i < pts.length; i++) {
    const j = (i + 1) % pts.length
    a += pts[i][0] * pts[j][1] - pts[j][0] * pts[i][1]
  }
  return a
}

test('large closed kerb island with no road inside keeps CW PAVEMENT-inside orientation', () => {
  // 50 m x 50 m island (> 400 m²) written CCW in (x east, z south), with a road only outside on the west.
  const loop = [[1000, 1000], [1000, 1500], [1500, 1500], [1500, 1000], [1000, 1000]]
  const polys = kerbsOf([{
    roads: [{ id: '1/1/2', line: [[950, 800], [950, 1700]] }],
    pavements: [],
    kerbs: [{ id: 1, line: loop }],
  }])
  assert.equal(polys.length, 1)
  assert.equal(polys[0].closed, true)
  assert.ok(signedArea2(polys[0].pts) > 0, 'closed island with no road inside must have area2 > 0')
})

test('closed kerb loop enclosing a road splits into consistently oriented curb runs', () => {
  // Simplified Ferry-Plaza-like loop enclosing a plaza on the west and NB road on the east:
  //   west side x=1000 borders SB road at x=940 (ROAD west, PAVEMENT east)
  //   east side x=1600 borders NB road at x=1560 (ROAD west, PAVEMENT east)
  const loop = [[1000, 1000], [1600, 1000], [1600, 2000], [1000, 2000], [1000, 1000]]
  const polys = kerbsOf([{
    roads: [
      { id: 'sb/1/2', line: [[940, 800], [940, 2200]] },
      { id: 'nb/3/4', line: [[1560, 2200], [1560, 800]] },
    ],
    pavements: [],
    kerbs: [{ id: 5698, line: loop }],
  }])
  assert.ok(polys.length >= 2, `expected split open runs, got ${polys.length}`)
  for (const p of polys) {
    assert.equal(p.closed, false)
    const pts = p.pts.map(([x, z]) => [x / 4, z / 4])
    // Both vertical curb runs (x=1000 and x=1600) have ROAD on west (-x) and PAVEMENT on east (+x),
    // so LEFT normal (-dz, dx) must point +x -> dz < 0 (running south -> north).
    const xs = pts.map(([x]) => x)
    if (Math.max(...xs) - Math.min(...xs) < 10) {
      assert.ok(pts[pts.length - 1][1] < pts[0][1], `expected S->N orientation for run at x=${xs[0]}, got ${JSON.stringify(pts[0])} -> ${JSON.stringify(pts[pts.length - 1])}`)
    }
  }
})

test('MARKS WGSL supports railsOnly mode for concrete transitway rails', () => {
  assert.match(MARKS, /fn marked\((?:\s*\w+:\s*vec3f,){3}\s*\w+:\s*f32,\s*railsOnly:\s*bool\s*\)/)
  assert.match(MARKS, /railsOnly && kind != 6u && kind != 7u/)
})

test('Min shades supported grass, pavement and road steps as ground on hills', () => {
  const shader = litPrimaryWgsl({ options: { surveyedWalls: true } }, false, false)
  // A road-only fast path hides the divider on a slope or leaves bright stripes on both verges.
  const riser = shader.match(/if \(([^{}]*ground && faced && shadows[^{}]*)\) \{\s*let c = hit.cell/)
  assert.ok(riser, 'missing ground riser correction')
  assert.doesNotMatch(riser[1], /FAST_SHADE|stuff\s*==/, 'the ground correction must cover all ground materials on Min')
  assert.match(shader, /let ledge = hit\.level > 2u && !\(solidNear/, 'Min must still reject shallow ledges on distant walls')
})

test('actual sidewalk width is sided and ignores planning targets, gaps and corrupt feet', () => {
  const features = [12, 0, -3, 1112, 15, 10].map((feet, i) => ({
    properties: { cnn: String(i + 1), street: 'TEST', st_type: 'ST', sidewalk_f: String(feet),
      side: ['S', 'Both', 'N', 'E', 'Both', null][i], width_min: '8', width_reco: '18' },
  }))
  const blocks = widthsOf(features)
  assert.deepEqual(Object.keys(blocks), ['1', '5'])
  const lower = [[0, 200], [400, 200]], upper = [[400, -200], [0, -200]]
  const street = [0, 0, 100, 0, blocks[1]]
  assert.equal(widthAt(...lower, [street]), 37)
  assert.equal(widthAt(...upper, [street]), 0)
  assert.equal(widthAt(...upper, [[100, 0, 0, 0, blocks[5]]]), 46)
  assert.equal(widthAt(...lower, [[50, 0, 50, 300, blocks[5]]]), 0)
  assert.equal(widthAt(...lower, [[0, 90, 100, 90, blocks[5]]]), 0)
  assert.equal(widthAt(...lower, [street, [0, 25, 100, 25, undefined]]), 0)
  const divided = [[0, 0, 100, 0, blocks[5]], [100, 130, 0, 130, blocks[5]]]
  assert.equal(widthAt(...lower, divided), 0, 'median between carriageways')
  assert.equal(widthAt(...upper, divided), 46, 'outer sidewalk')
})

test('the city lists 15 feet for both park frontages and leaves legacy kerb vertices intact', () => {
  for (const [name, cnn] of [['Hyde Street', '7144000'], ['Lombard Street', '8450000']]) {
    assert.deepEqual(blockWidth({ name, cnn })?.slice(1), [15, 0])
    assert.equal(blockWidth({ name: 'Another Street', cnn }), undefined)
    const graph = { roads: [{ name, cnn, id: 1, line: [[0, 0], [1000, 0]] }],
      kerbs: [{ id: 5, line: [[0, 50], [1000, 50]] }] }
    const polys = kerbsOf([graph])
    const packed = kerbsBytes(polys)
    const old = kerbsBytes(polys.map(({ pts, closed }) => ({ pts, closed })))
    assert.deepEqual(packed.subarray(0, old.length), old)
    assert.deepEqual(packed.subarray(old.length), Buffer.from([83, 87, 48, 49, 46, 0]))
  }
})

test('a clipped open kerb crossing a local street keeps its full length and winding (#1824)', () => {
  const roads = [
    { id: 'local', highway: 'residential', line: [[0, 0], [0, 1000]] },
    { id: 'cross', highway: 'residential', line: [[-200, 500], [200, 500]] },
    { id: 'freeway', highway: 'motorway', bridge: 'no', tunnel: 'no', layer: '0', line: [[900, 0], [900, 1000]] },
  ]
  const [run, ...rest] = kerbsOf([{ roads, kerbs: [{ id: 1, line: [[50, 100], [50, 900]] }] }])
  assert.equal(rest.length, 0)
  assert.deepEqual(run.pts, [[200, 3600], [200, 400]])
})

test('elevated motorway bridge does not clip ground local street curbs underneath it (#1824)', () => {
  const polys = kerbsOf([{
    roads: [
      { id: 'br/1/2', highway: 'motorway', lanes: 4, bridge: 'yes', tunnel: 'no', layer: '1', line: [[1000, 500], [2000, 500]] },
      { id: 'st/1/2', highway: 'residential', lanes: 2, bridge: 'no', tunnel: 'no', layer: '0', line: [[1450, 0], [1450, 1000]] },
    ],
    pavements: [],
    kerbs: [{ id: 201, line: [[1500, 100], [1500, 900]] }],
  }])
  assert.equal(polys.length, 1, 'ground curb under an elevated viaduct must remain unbroken')
  const zs = polys[0].pts.map(([, qz]) => qz / 4)
  assert.ok(Math.min(...zs) <= 105 && Math.max(...zs) >= 895)
})

test('the full tagged release supplies kerbs even beside an older city cache', t => {
  const root = mkdtempSync(join(tmpdir(), 'kerb-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'graph')
  mkdirSync(dir)
  const { lidar } = JSON.parse(readFileSync(new URL('../bay/sf-squares.json', import.meta.url)))
  const save = (square, version) => writeFileSync(join(dir, square + '.json'), JSON.stringify({ transportVersion: version }))
  assert.equal(cityGraphs(root, 'legacy'), 'legacy')
  for (const square of lidar.slice(1)) save(square, 1)
  assert.throws(() => cityGraphs(root, 'legacy'), /incomplete city transport survey/)
  save(lidar[0], 1)
  assert.equal(cityGraphs(root, 'legacy'), dir)
  save(lidar.at(-1), undefined)
  assert.throws(() => kerbsIn(dir), /mixed street graph versions/)
})

test('a release whose ground was cut again supplies its own kerbs (#2418)', t => {
  // The build took the old kerbs from the cache without a word, and every new sidewalk had the old ragged edge.
  const root = mkdtempSync(join(tmpdir(), 'kerb-ground-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'graph')
  mkdirSync(dir)
  const { lidar } = JSON.parse(readFileSync(new URL('../bay/sf-squares.json', import.meta.url)))
  for (const square of lidar) writeFileSync(join(dir, square + '.json'), JSON.stringify({ ground: 1 }))
  assert.equal(cityGraphs(root, 'legacy'), dir)
})

test('a kerb that names its road side is not voted on (#2418)', () => {
  // On the Embarcadero the nearest centreline is behind the kerb, and the vote swapped the lanes with the promenade.
  const line = [[0, 0], [0, 1000]]
  const roads = [{ id: 'a/1/2', lanes: 2, line: [[-100, 0], [-100, 1000]] }]
  const [voted] = kerbsOf([{ roads, kerbs: [{ id: 1, line: [...line].reverse() }] }])
  const [known] = kerbsOf([{ roads, kerbs: [{ id: 1, line: [...line].reverse(), road: 'right' }] }])
  const [other] = kerbsOf([{ roads, kerbs: [{ id: 1, line, road: 'right' }] }])
  assert.deepEqual(known.pts, [[0, 4000], [0, 0]])
  assert.deepEqual(other.pts, [[0, 0], [0, 4000]])
  assert.ok([known.pts[0][1], other.pts[0][1]].includes(voted.pts[0][1]))
})

test('cutting a surveyed island keeps its original winding and only the retained faces', () => {
  // The long south face runs west. Its own vote without the loop would keep
  // the survey's reversed winding, placing the road inside the island.
  const survey = [[0, 0], [0, 200], [800, 200], [800, 0], [0, 0]]
  const kerbs = [
    { id: 9, survey, parts: 2, line: [[0, 200], [300, 200]] },
    { id: 9, line: [[500, 200], [800, 200]] },
  ]
  const runs = kerbsOf([{ roads: [], kerbs }])
  assert.deepEqual(runs.map(r => r.pts), [[[3200, 800], [2000, 800]], [[1200, 800], [0, 800]]])
  assert.throws(() => kerbsOf([{ kerbs: [kerbs[0]] }]), /invalid surveyed kerb part count/)
})

test('a blind recess keeps a continuous footway and a vehicle mouth, a through street stays open', () => {
  const kerb = { id: 1, line: [[0, 0], [120, 0], [120, 18], [154, 18], [154, 0], [320, 0]], road: 'right' }
  const [drive] = kerbsOf([{ roads: [], kerbs: [kerb] }])
  assert.deepEqual(drive.pts, [[0, 0], [480, 0], [616, 0], [1280, 0]])
  assert.deepEqual(drive.mouths, [[480, 0, 616, 0]])
  const [street] = kerbsOf([{ roads: [{ id: 'a/1/2', line: [[137, -40], [137, 90]] }], kerbs: [kerb] }])
  assert.equal(street.pts.length, kerb.line.length)
  assert.deepEqual(street.mouths, [])
})

test('crossings in cells and driveways in quarter cells precede optional sidewalk widths', () => {
  const edge = { pts: [[0, 0], [240, 0]], widths: [24, 0], mouths: [[40, 0, 156, 0]] }
  const bytes = kerbsBytes([edge], [{ a: [10, -80], b: [10, 2] }])
  const section = bytes.indexOf('CW01')
  assert.equal(section, 32)
  assert.deepEqual(Array.from({ length: 10 }, (_, i) => bytes.readInt32LE(section + 4 + 4 * i)),
    [1, 1, 10, -80, 10, 2, 40, 0, 156, 0])
  assert.equal(bytes.toString('ascii', section + 44, section + 48), 'SW01')
  assert.deepEqual([...bytes.subarray(section + 48)], [24, 0])
})
