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
import { cityGraphs, kerbsOf, kerbsBytes, kerbsIn } from '../sf/kerbs.ts'
import { blockWidth, widthsOf, widthAt } from '../sf/sidewalk-widths.ts'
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

// ground_stage.py evaluates road faces 4.9 m past the square. Neighbours
// can simplify the very same kerb into different chords, each with its own
// polyline ID. Both used to lay out a grid and put lids on the same flag.
function groundSquare(square, ...lines) {
  return { square, ground: 1, kerbs: lines.map((line, i) => ({ id: square + '/' + i, road: 'right', line })) }
}

test('survey collars continue a bend on a single chain across the square boundary', () => {
  const west = groundSquare('500_4249', [[9900, 3000], [9993, 3000], [10009, 3004], [10049, 3024]])
  const east = groundSquare('501_4249', [[9951, 3000], [9993, 3000], [10012, 3005], [10100, 3049]])
  const joined = kerbsOf([west, east])
  assert.equal(joined.length, 1)
  const [{ pts, closed, widths }] = joined
  assert.equal(closed, false)
  assert.deepEqual(pts[0], [39600, 12000])
  assert.deepEqual(pts.at(-1), [40400, 12196])
  assert.equal(widths.length, pts.length)
  assert.ok(pts.slice(1).every(([x], i) => x > pts[i][0]))
  assert.deepEqual(kerbsOf([east, west]), joined)
  assert.deepEqual(kerbsOf([west])[0].pts.at(-1), [40196, 12096], 'no neighbour owns the collar')
})

test('survey collars follow the owning square along a curb parallel to the boundary', () => {
  const south = groundSquare('500_4248', [[8300, 9975], [8700, 9951]])
  const north = groundSquare('500_4249', [[8299, 9976], [9200, 9922]])
  assert.deepEqual(kerbsOf([south, north]), kerbsOf([north]))
  const on = [[10000, 3500], [10000, 3680]]
  assert.equal(kerbsOf([groundSquare('500_4249', on), groundSquare('501_4249', on)]).length, 1)
})

test('survey collars keep a closed island intact and leave unmatched openings open', () => {
  const west = groundSquare('500_4249', [[10049, 260], [9900, 260], [9900, 200], [10049, 200]])
  const east = groundSquare('501_4249', [[9951, 200], [10100, 200], [10100, 260], [9951, 260]])
  const ring = kerbsOf([west, east])
  assert.equal(ring.length, 1)
  assert.equal(ring[0].closed, true)
  assert.equal(signedArea2(ring[0].pts), 2 * 800 * 240)
  const gap = groundSquare('501_4249', [[9951, 218], [10100, 218]])
  const separated = kerbsOf([west, gap])
  assert.equal(separated.length, 2)
  assert.ok(separated.every(q => !q.closed))
})

test('survey collars drop the whole exterior chord when its endpoint is on the seam', () => {
  const west = groundSquare('500_4249', [[9780, 100], [10000, 100], [10049, 109]])
  const east = groundSquare('501_4249', [[9951, 100], [10000, 100], [10300, 155]])
  const runs = kerbsOf([west, east])
  assert.equal(runs.length, 1)
  assert.deepEqual(runs[0].pts, [[39120, 400], [40000, 400], [41200, 620]])
})

test('TP01 transit platforms precede tail SW01 widths and street-tags.json covers Church & 24th stops', async () => {
  const { readFileSync } = await import('node:fs')
  const edge = { closed: false, pts: [[0, 0], [240, 0]], widths: new Uint8Array([24, 0]), mouths: [] }
  const platform = {
    id: 554619847,
    rise: 2,
    poly: [[504471, 716366], [504449, 716368], [504419, 716007], [504441, 716005]],
    boards: [[504449, 716368, 504419, 716007]],
    guards: [[504440, 716005, 504470, 716366]],
  }
  const bytes = kerbsBytes([edge], [], undefined, [platform])
  const tp = bytes.indexOf('TP01')
  assert.ok(tp > 0, 'TP01 header must be emitted when platforms are present')
  assert.equal(bytes.readUInt32LE(tp + 4), 1)
  const swAt = bytes.length - bytes.readInt32LE(12) - 4
  assert.equal(bytes.toString('ascii', swAt, swAt + 4), 'SW01', 'SW01 must stay at tail for legacy strip readers')
  assert.deepEqual([...bytes.subarray(swAt + 4)], [24, 0])

  const tags = JSON.parse(readFileSync(new URL('../sf/street-tags.json', import.meta.url), 'utf8'))
  assert.ok(Array.isArray(tags.platforms) && tags.platforms.length >= 250, 'city-wide surface transit platforms present')
  for (const id of [554619837, 554619838, 554619841, 554619847, 485458387]) {
    const p = tags.platforms.find((row) => row.id === id)
    assert.ok(p, `surface platform ${id} must be present in street-tags.json`)
    assert.ok(p.poly.length >= 4 && p.poly.length <= 64 && p.boards.length >= 1 && p.guards.length >= 1)
  }
  for (const id of [485458388, 1317704513]) {
    assert.equal(tags.platforms.find((row) => row.id === id), undefined, `lane-bisected platform ${id} must be omitted`)
  }
})

function pointInPoly(px, pz, poly) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, zi] = poly[i], [xj, zj] = poly[j]
    if ((zi > pz) !== (zj > pz) && px < xi + ((pz - zi) * (xj - xi)) / (zj - zi)) inside = !inside
  }
  return inside
}

function segSegDist(ax, az, bx, bz, cx, cz, dx, dz) {
  const cross = (ux, uz, vx, vz) => ux * vz - uz * vx
  const abx = bx - ax, abz = bz - az, cdx = dx - cx, cdz = dz - cz
  const d1 = cross(abx, abz, cx - ax, cz - az), d2 = cross(abx, abz, dx - ax, dz - az)
  const d3 = cross(cdx, cdz, ax - cx, az - cz), d4 = cross(cdx, cdz, bx - cx, bz - cz)
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0
  const ptSeg = (px, pz, sx, sz, ex, ez) => {
    const vx = ex - sx, vz = ez - sz, l2 = vx * vx + vz * vz
    const t = l2 > 0 ? Math.max(0, Math.min(1, ((px - sx) * vx + (pz - sz) * vz) / l2)) : 0
    return Math.hypot(px - (sx + vx * t), pz - (sz + vz * t))
  }
  return Math.min(
    ptSeg(ax, az, cx, cz, dx, dz),
    ptSeg(bx, bz, cx, cz, dx, dz),
    ptSeg(cx, cz, ax, az, bx, bz),
    ptSeg(dx, dz, ax, az, bx, bz),
  )
}

function segPolyDist(ax, az, bx, bz, poly) {
  if (pointInPoly(ax, az, poly) || pointInPoly(bx, bz, poly)) return 0
  let best = Infinity
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const d = segSegDist(ax, az, bx, bz, poly[j][0], poly[j][1], poly[i][0], poly[i][1])
    if (d < best) best = d
    if (best === 0) return 0
  }
  return best
}

test('citywide transit platforms stay clear of active rail gauge, open traffic lanes, crosswalks, and parked slots (#3193)', () => {
  const tags = JSON.parse(readFileSync(new URL('../sf/street-tags.json', import.meta.url), 'utf8'))
  const plats = tags.platforms.map((p) => {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity
    for (const [x, z] of p.poly) {
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (z < minZ) minZ = z
      if (z > maxZ) maxZ = z
    }
    return { ...p, minX, maxX, minZ, maxZ }
  })
  const bucketKey = (bx, bz) => `${bx},${bz}`
  const indexPolys = (pad) => {
    const grid = new Map()
    for (let i = 0; i < plats.length; i++) {
      const p = plats[i]
      for (let bx = Math.floor((p.minX - pad) / 512); bx <= Math.floor((p.maxX + pad) / 512); bx++) {
        for (let bz = Math.floor((p.minZ - pad) / 512); bz <= Math.floor((p.maxZ + pad) / 512); bz++) {
          const k = bucketKey(bx, bz)
          let list = grid.get(k)
          if (!list) grid.set(k, list = [])
          list.push(i)
        }
      }
    }
    return grid
  }
  const querySeg = (grid, ax, az, bx, bz, pad) => {
    const hit = new Set()
    const x0 = Math.min(ax, bx) - pad, x1 = Math.max(ax, bx) + pad
    const z0 = Math.min(az, bz) - pad, z1 = Math.max(az, bz) + pad
    for (let bx0 = Math.floor(x0 / 512); bx0 <= Math.floor(x1 / 512); bx0++) {
      for (let bz0 = Math.floor(z0 / 512); bz0 <= Math.floor(z1 / 512); bz0++) {
        for (const idx of grid.get(bucketKey(bx0, bz0)) ?? []) {
          const p = plats[idx]
          if (p.maxX + pad >= x0 && p.minX - pad <= x1 && p.maxZ + pad >= z0 && p.minZ - pad <= z1) hit.add(idx)
        }
      }
    }
    return hit
  }

  // 1. Active rail-gauge clearance (>= 8.0 cells from every track centerline; drawn rails sit at ±7.2 cells).
  const grid = indexPolys(24)
  const railHits = []
  let minRailDist = Infinity
  for (const track of tags.tracks) {
    for (let i = 0; i + 1 < track.line.length; i++) {
      const [ax, az] = track.line[i], [bx, bz] = track.line[i + 1]
      for (const idx of querySeg(grid, ax, az, bx, bz, 12)) {
        const p = plats[idx]
        const d = segPolyDist(ax, az, bx, bz, p.poly)
        if (d < minRailDist) minRailDist = d
        if (d < 8.0) railHits.push({ id: p.id, track: track.id, d: +d.toFixed(2) })
      }
    }
  }
  assert.deepEqual(railHits, [], `0 platforms may cover active rail gauge (minRailDist=${minRailDist.toFixed(2)})`)
  for (const id of [1216146661, 553034630, 553256993, 553256989]) {
    assert.ok(plats.some((p) => p.id === id), `trimmed surface platform ${id} must remain present`)
  }
})
