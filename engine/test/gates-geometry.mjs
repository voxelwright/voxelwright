// The geometry output gates (#584, engine/sf/gates): checks on the baked car itself. Synthetic fault fixtures prove each
// fails the fault it owns and passes the clean car; where baked cars are on this machine (`VW_GATE_BAKES`, default
// ~/.cache/vw-gates/bakes/<car>/) it also runs every gate on each of them and prints the table. No GPU, no wasm.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deviationPieces, maskDeviation } from '../sf/gates/edge-roughness.mjs'
import { measureTips } from '../sf/gates/exhaust-round.mjs'
import { GATES as ALL_GATES } from '../sf/gates/index.mjs'
import { MAX_MEDIAN_DEG, measureLenses } from '../sf/gates/lens-crumple.mjs'
import { SYMMETRY_LIMITS, measureSymmetry } from '../sf/gates/symmetry.mjs'
import { HERO_PART_ID, HERO_SUBROLES } from '../page/hero-limits.mjs'

// The merged list holds every lane's gates; this lane's are the ones that read the bake.
const GATES = ALL_GATES.filter((g) => g.reads === 'bake')

/** A decoded mesh (`decodeHms`'s shape) from triangles `{ p: [[x,y,z]x3], layer, sub?, part?, n?: [[nx,ny,nz]x3] }`. */
function mesh(triangles) {
  const positions = [], normals = [], layer = [], sub = [], part = [], flags = [], indices = [], triLayer = [], triSub = [], triPart = []
  for (const t of triangles) {
    for (let k = 0; k < 3; k++) {
      indices.push(positions.length / 3)
      positions.push(...t.p[k]); normals.push(...(t.n?.[k] ?? [0, 1, 0]))
      layer.push(t.layer); sub.push(t.sub ?? 0); part.push(t.part ?? 0); flags.push(0)
    }
    triLayer.push(t.layer); triSub.push(t.sub ?? 0); triPart.push(t.part ?? 0)
  }
  return { positions: Float32Array.from(positions), normals: Float32Array.from(normals), uvs: new Float32Array(layer.length * 2), layer: Uint8Array.from(layer), flags: Uint8Array.from(flags), sub: Uint8Array.from(sub), part: Uint8Array.from(part), indices: Uint16Array.from(indices), triLayer: Uint8Array.from(triLayer), triSub: Uint8Array.from(triSub), triPart: Uint8Array.from(triPart), triangles: triLayer.length }
}
/** An axis-aligned quad as two triangles. */
const quad = (a, b, c, d, extra) => [{ p: [a, b, c], ...extra }, { p: [a, c, d], ...extra }]
/** A box car 190 long, 50 tall, 80 wide (x along, y up, z across), paint, with `lamps` rear lamp plates on the back. */
function boxCar({ lamps = [20, 60], panel = null } = {}) {
  const t = []
  const X = 190, Y = 50, Z = 80
  // Both side walls, the roof and the front/back as grids of quads so that mirror samples exist everywhere.
  for (let x = 0; x < X; x += 10) for (let y = 0; y < Y; y += 10) {
    t.push(...quad([x, y, 0], [x + 10, y, 0], [x + 10, y + 10, 0], [x, y + 10, 0], { layer: 0 }))
    t.push(...quad([x, y, Z], [x + 10, y, Z], [x + 10, y + 10, Z], [x, y + 10, Z], { layer: 0 }))
  }
  for (let x = 0; x < X; x += 10) for (let z = 0; z < Z; z += 10) t.push(...quad([x, Y, z], [x + 10, Y, z], [x + 10, Y, z + 10], [x, Y, z + 10], { layer: 0 }))
  for (const z of lamps) t.push(...quad([0, 20, z], [0, 30, z], [0, 30, z + 12], [0, 20, z + 12], { layer: 4, sub: HERO_SUBROLES.LAMP.RL }))
  if (panel) t.push(...quad([100, 10, panel.z], [110, 10, panel.z], [110, 20, panel.z], [100, 20, panel.z], { layer: 2 }))
  return mesh(t)
}

test('the mirror gate passes a mirrored car and fails one with a lamp on one side only (m4)', () => {
  const clean = measureSymmetry(boxCar({ lamps: [14, 54] }))
  assert.ok(clean.p95Cells <= SYMMETRY_LIMITS.maxP95Cells, `p95 ${clean.p95Cells}`)
  assert.ok(clean.silhouetteMismatch <= SYMMETRY_LIMITS.maxSilhouetteMismatch)
  assert.ok(clean.layers.lamp.imbalance <= SYMMETRY_LIMITS.maxLayerImbalance, `lamp ${clean.layers.lamp.imbalance}`)
  const lopsided = measureSymmetry(boxCar({ lamps: [14] }))
  assert.ok(lopsided.layers.lamp.imbalance > SYMMETRY_LIMITS.maxLayerImbalance, `one lamp: imbalance ${lopsided.layers.lamp.imbalance}`)
  const dent = measureSymmetry(boxCar({ lamps: [14, 54], panel: { z: 0 } }))
  assert.ok(dent.layers.trim.imbalance > SYMMETRY_LIMITS.maxLayerImbalance, `a trim panel on one side only: ${dent.layers.trim.imbalance}`)
})

/** A tip ring of `n` facets: lip faces facing -x on the rear bumper, as `buildHeroExhaustTips` writes them. */
function tip(n, { r = 3, y = 11, z = 24, squash = 1 } = {}) {
  const t = []
  for (let i = 0; i < n; i++) {
    const a = (i / n) * 2 * Math.PI, b = ((i + 1) / n) * 2 * Math.PI
    const at = (ang, rad) => [2, y + Math.sin(ang) * rad * squash, z + Math.cos(ang) * rad]
    t.push(...quad(at(a, r), at(b, r), at(b, r * 0.7), at(a, r * 0.7), { layer: 3, part: HERO_PART_ID.REAR_BUMPER, n: [[-1, 0, 0], [-1, 0, 0], [-1, 0, 0]] }))
  }
  return mesh(t)
}

test('the exhaust gate fails a 16-facet or oval tip and passes a 32-facet round one (A-exh)', () => {
  const [coarse] = measureTips(tip(16))
  assert.ok(coarse.sag > 0.015 && coarse.sag < 0.025, `16 facets sag ${coarse.sag} (1 - cos(pi/16) = .019)`)
  const [fine] = measureTips(tip(32))
  assert.ok(fine.sag < 0.01, `32 facets sag ${fine.sag}`)
  const [oval] = measureTips(tip(32, { squash: 0.9 }))
  assert.ok(oval.ovalness > 0.05, `an oval tip reads ${oval.ovalness}`)
  assert.equal(measureTips(boxCar()).length, 0, 'a car with no tips measures none')
})

/**
 * An indexed rear-lens mesh (`decodeHms`'s shape) from sheets of grid vertices shared by their triangles, as the bake's
 * lens is: `sheets` is a list of `{ z, flip, normal(x, y) }`, each a 40 x 24 cell lens in 2-cell facets at depth `z`
 * (`flip` winds it the other way), vertices shared inside a sheet and never between sheets.
 */
function lensMesh(sheets) {
  const positions = [], normals = [], indices = [], layer = [], sub = []
  for (const { z, flip = false, normal } of sheets) {
    const base = positions.length / 3, nx = 21, ny = 13
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      positions.push(i * 2, j * 2, z); normals.push(...normal(i * 2, j * 2)); layer.push(4); sub.push(HERO_SUBROLES.LAMP.RL)
    }
    for (let j = 0; j + 1 < ny; j++) for (let i = 0; i + 1 < nx; i++) {
      const a = base + j * nx + i, b = a + 1, c = a + nx + 1, d = a + nx
      indices.push(...(flip ? [a, c, b, a, d, c] : [a, b, c, a, c, d]))
    }
  }
  const n = layer.length
  return { positions: Float32Array.from(positions), normals: Float32Array.from(normals), uvs: new Float32Array(n * 2), layer: Uint8Array.from(layer), flags: new Uint8Array(n), sub: Uint8Array.from(sub), part: new Uint8Array(n), indices: Uint32Array.from(indices), triLayer: new Uint8Array(indices.length / 3).fill(4), triSub: new Uint8Array(indices.length / 3).fill(HERO_SUBROLES.LAMP.RL), triPart: new Uint8Array(indices.length / 3), triangles: indices.length / 3 }
}

test('the lens gate fails crumpled rear lens normals and passes a smooth dome (M4)', () => {
  // A lens 40 x 24 on a dome of radius 60, 2 cell facets; smooth normals follow the dome, crumpled ones scatter by up to 25 degrees.
  let seed = 7
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5
  const dome = (x, y) => [(x - 20) / 60, (y - 12) / 60, Math.sqrt(1 - ((x - 20) / 60) ** 2 - ((y - 12) / 60) ** 2)]
  const crumple = (x, y) => {
    let n = dome(x, y)
    const a = rnd() * 2 * 25 * Math.PI / 180, b = rnd() * 2 * 25 * Math.PI / 180
    n = [n[0] + Math.sin(a), n[1] + Math.sin(b), n[2]]
    const m = Math.hypot(...n)
    return n.map((v) => v / m)
  }
  const smooth = measureLenses(lensMesh([{ z: 0, normal: dome }])), crumpled = measureLenses(lensMesh([{ z: 0, normal: crumple }]))
  assert.ok(smooth.medianDeg < MAX_MEDIAN_DEG / 2, `smooth dome ${smooth.medianDeg}`)
  assert.ok(crumpled.medianDeg > MAX_MEDIAN_DEG, `crumpled ${crumpled.medianDeg}`)
})

test('the lens gate does not count a lens moulded in stacked layers as crumple (M4, the patrol\'s twin rings)', () => {
  // Two perfectly smooth sheets a cell apart, one facing +z and one tilted 70 degrees, as an outer lens over an inner slat
  // sheet. Neighbours taken by distance (the first gate) read the other sheet's normals as scatter (about 35 degrees at
  // the median) and failed the patrol's faired lens at 17 whatever the fairing did; reached over triangles each sheet is
  // its own neighbourhood and reads 0.
  const tilt = (deg) => [Math.sin(deg * Math.PI / 180), 0, Math.cos(deg * Math.PI / 180)]
  const stacked = lensMesh([{ z: 0, normal: () => tilt(0) }, { z: 1, normal: () => tilt(70) }])
  const m = measureLenses(stacked)
  assert.ok(m.medianDeg < 0.5, `two smooth sheets read ${m.medianDeg}`)
  // What the old distance gate read on the same mesh: every vertex of the sub-role within 3 cells.
  const old = []
  const P = stacked.positions, N = stacked.normals
  for (let v = 0; v < stacked.layer.length; v += 7) {
    let sx = 0, sy = 0, sz = 0
    for (let u = 0; u < stacked.layer.length; u++) if (Math.hypot(P[u * 3] - P[v * 3], P[u * 3 + 1] - P[v * 3 + 1], P[u * 3 + 2] - P[v * 3 + 2]) <= 3) { sx += N[u * 3]; sy += N[u * 3 + 1]; sz += N[u * 3 + 2] }
    old.push((Math.acos(Math.min(1, (sx * N[v * 3] + sy * N[v * 3 + 1] + sz * N[v * 3 + 2]) / (Math.hypot(sx, sy, sz) || 1))) * 180) / Math.PI)
  }
  old.sort((a, b) => a - b)
  assert.ok(old[old.length >> 1] > MAX_MEDIAN_DEG, `the distance gate read ${old[old.length >> 1].toFixed(1)} on smooth sheets`)
})

test('the edge-roughness measure sees the teeth of a sawtooth border and not a clean strip or a taper (M3)', () => {
  const W = 480, H = 96, px = 8
  const strip = (edge) => {
    const mask = new Uint8Array(W * H), known = new Uint8Array(W * H).fill(1)
    for (let x = 0; x < W; x++) for (let y = 0; y < H; y++) if (y < edge(x)) mask[y * W + x] = 1
    return { mask, known }
  }
  const teeth = (edge) => { const { mask, known } = strip(edge); return deviationPieces(maskDeviation(mask, known, W, H, 6).dev, W, H, px, { minCells: 0.12 }).length }
  assert.equal(teeth(() => 40), 0, 'a straight strip has no teeth')
  assert.equal(teeth((x) => 40 + x / 60), 0, 'a sloped strip has none')
  assert.equal(teeth((x) => 40 - (x > 400 ? (x - 400) / 2 : 0)), 1, 'a tapering end is one piece, not a row of teeth')
  // Triangular teeth 2.5 cells high every 5 cells along 30 cells, as the Polygon's rocker peaks.
  const saw = teeth((x) => 30 + (x > 100 && x < 340 ? 20 * (1 - Math.abs(((x % 40) / 20) - 1)) : 0))
  assert.ok(saw >= 3, `a sawtooth strip reads ${saw} teeth`)
})

test('every gate module has the shared shape', () => {
  const ids = new Set()
  for (const g of GATES) {
    assert.match(g.id, /^[a-z-]+$/)
    assert.ok(!ids.has(g.id), `duplicate gate ${g.id}`); ids.add(g.id)
    assert.ok(Array.isArray(g.defects) && g.defects.length, `${g.id} names its defects`)
    assert.ok(['bake', 'capture', 'oracle'].includes(g.reads))
    assert.equal(typeof g.run, 'function')
  }
})

test('a bake that is not there is unmeasured, never a pass', async () => {
  for (const g of GATES) {
    const r = await g.run({ id: 'no-such-car', bakeDir: join(homedir(), '.cache', 'vw-gates', 'none') })
    assert.equal(r.status, 'unmeasured', g.id)
  }
})

// The baked cars on this machine: print each gate's result per car. The Steiner's rocker sawtooth is the open M3; its
// bake must fail the mask gate. Skipped where no bakes exist.
const BAKES = process.env.VW_GATE_BAKES ?? join(homedir(), '.cache', 'vw-gates', 'bakes')
test('the gates on the baked cars', { skip: !existsSync(join(BAKES, 'steiner')) }, async () => {
  const rows = []
  for (const car of ['patrol', 'suv', 'steiner', 'pious', 'rove', 'furia', 'adler', 'polygon']) {
    if (!existsSync(join(BAKES, car))) continue
    const row = { car }
    for (const g of GATES) row[g.id] = (await g.run({ id: car, bakeDir: join(BAKES, car) })).status
    rows.push(row)
  }
  console.table(rows)
  assert.equal(rows.find((r) => r.car === 'steiner')['mask-edge'], 'fail', "the Steiner's rocker sawtooth is open")
})
