// The second set of geometry output gates (#584, engine/sf/gates): door-handles (B4), parts (m9, m10) and tyres
// (m13, M6). Synthetic fault fixtures prove each fails the fault it owns and passes the clean car; where baked cars
// are on this machine (`VW_GATE_BAKES`, default ~/.cache/vw-gates/bakes/<car>/, and `VW_GATE_BAKES_OLD`, default
// ~/.cache/vw-gates/bakes-old/) it runs them on each and prints the table. No GPU; door-handles needs core.wasm.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defineHeroVehicles, HERO_VEHICLES } from '../sf/hero-vehicles.mjs'
import { gate as doorHandles, measureHandles } from '../sf/gates/door-handles.mjs'
import { gate as parts, measureParts } from '../sf/gates/parts.mjs'
import { TYRE_LIMITS, gate as tyres, limitsFor, measureWheelMesh, tyreFaults } from '../sf/gates/tyres.mjs'
import { buildWheelMesh } from '../page/wheels.ts'
import { getFineCore } from '../page/fine-core.ts'
import { HERO_PART_ID } from '../page/hero-limits.mjs'

/** A decoded mesh (`decodeHms`'s shape) from triangles `{ p: [[x,y,z]x3], layer, part?, n?: [[nx,ny,nz]x3] }`. */
function mesh(triangles) {
  const positions = [], normals = [], layer = [], part = [], indices = [], triLayer = [], triPart = []
  for (const t of triangles) {
    for (let k = 0; k < 3; k++) {
      indices.push(positions.length / 3)
      positions.push(...t.p[k]); normals.push(...(t.n?.[k] ?? [0, 1, 0]))
      layer.push(t.layer); part.push(t.part ?? 0)
    }
    triLayer.push(t.layer); triPart.push(t.part ?? 0)
  }
  const n = layer.length
  return { positions: Float32Array.from(positions), normals: Float32Array.from(normals), uvs: new Float32Array(n * 2), layer: Uint8Array.from(layer), flags: new Uint8Array(n), sub: new Uint8Array(n), part: Uint8Array.from(part), indices: Uint32Array.from(indices), triLayer: Uint8Array.from(triLayer), triSub: new Uint8Array(triLayer.length), triPart: Uint8Array.from(triPart), triangles: triLayer.length }
}
const quad = (a, b, c, d, extra) => [{ p: [a, b, c], ...extra }, { p: [a, c, d], ...extra }]

/**
 * A slab car 190 long, 60 tall, 80 wide: both side walls as 0.5-cell grids whose surface carries a smooth dent (depth 1.2,
 * 10 x 3.5 cells) at each `(x, y)` of `dents` on `sides`, with the shading normals the dents' slope gives; a roof and
 * the ends flat. The doors are parts 6 (right) and 5 (left), x 70-130; with `four`, a front door x 90-130 (parts 6 and 5) and a
 * rear door x 50-90 (parts 8 and 7).
 */
function slabCar({ dents = [[80, 32]], sides = ['right', 'left'], four = false } = {}) {
  const X = 190, Y = 60, Z = 80, step = 0.5, t = []
  const dentAt = (x, y, list) => list.reduce((s, [cx, cy]) => s + 1.2 * Math.exp(-(((x - cx) / 4) ** 2) - (((y - cy) / 1.4) ** 2)), 0)
  for (const side of ['right', 'left']) {
    const sgn = side === 'right' ? 1 : -1, list = sides.includes(side) ? dents : []
    const at = (x, y) => [x, y, Z / 2 + sgn * (Z / 2 - dentAt(x, y, list))]
    const normal = (x, y) => {
      const e = 0.05, gx = (dentAt(x + e, y, list) - dentAt(x - e, y, list)) / (2 * e), gy = (dentAt(x, y + e, list) - dentAt(x, y - e, list)) / (2 * e)
      const n = [gx * sgn * -1, gy * sgn * -1, sgn].map((v, i) => (i < 2 ? v : v))
      const l = Math.hypot(...n)
      return n.map((v) => v / l)
    }
    for (let x = 0; x < X; x += step) for (let y = 5; y < Y; y += step) {
      const pts = [[x, y], [x + step, y], [x + step, y + step], [x, y + step]]
      const door = four ? (x >= 90 && x <= 130 ? 0 : x >= 50 && x < 90 ? 2 : -1) : (x >= 70 && x <= 130 ? 0 : -1)
      const part = door >= 0 && y < 45 ? (side === 'right' ? 6 : 5) + door : 0
      t.push(...quad(...pts.map(([a, b]) => at(a, b)), { layer: 0, part, n: pts.map(([a, b]) => normal(a, b)) }).map((tri) => ({ ...tri, n: tri.p.map(([a, b]) => normal(a, b)) })))
    }
  }
  for (let x = 0; x < X; x += 10) for (let z = 0; z < Z; z += 10) t.push(...quad([x, Y, z], [x + 10, Y, z], [x + 10, Y, z + 10], [x, Y, z + 10], { layer: 0 }))
  return mesh(t)
}

const HAS_CORE = (() => { try { return typeof getFineCore()?.gate_raster === 'function' } catch { return false } })()

test('the door-handle gate passes one bump per door and fails a second on one side (B4)', { skip: !HAS_CORE && 'no core.wasm (npm run core)' }, async () => {
  const one = await measureHandles(slabCar(), {})
  assert.deepEqual(one.faults, [], `one dent per side: ${JSON.stringify(one.handles)}`)
  assert.equal(one.handles.right.length, 1)
  assert.equal(one.handles.left.length, 1)
  const two = await measureHandles(slabCar({ dents: [[80, 32], [112, 31]] }), {})
  assert.equal(two.handles.right.length, 2, `two dents on the right door: ${JSON.stringify(two.handles)}`)
  assert.ok(two.faults.some((f) => /on the right side for 1 door/.test(f)), two.faults.join('; '))
  assert.equal(two.handles.left.length, 2, 'and on the left door')
  // A four-door car: a bump on each door passes; two on the front door fail although its side has two doors.
  const each = await measureHandles(slabCar({ dents: [[95, 32], [60, 32]], four: true }), {})
  assert.deepEqual(each.faults, [], `one per door: ${JSON.stringify(each.handles)}`)
  const front = await measureHandles(slabCar({ dents: [[95, 32], [120, 31]], four: true }), {})
  assert.ok(front.faults.some((f) => /on one door of the right side/.test(f)), `two on the front door: ${front.faults.join('; ')}`)
  const oneSided = await measureHandles(slabCar({ dents: [[80, 32]], sides: ['right'] }), {})
  assert.deepEqual(oneSided.faults, [], 'a missing handle on one side is not B4')
})

/** A slab car with `lamp` plates of `size` x 6 cells at x 28 on `sides`. */
function markerCar(size, sides) {
  const t = []
  for (const side of ['right', 'left']) {
    const z = side === 'right' ? 80 : 0
    for (let x = 0; x < 190; x += 10) for (let y = 0; y < 60; y += 10) t.push(...quad([x, y, z], [x + 10, y, z], [x + 10, y + 10, z], [x, y + 10, z], { layer: 0 }))
    if (sides.includes(side)) t.push(...quad([27, 15, z], [27 + size, 15, z], [27 + size, 21, z], [27, 21, z], { layer: 4 }))
  }
  return mesh(t)
}
const MARKER = { name: 'rear side marker', layer: 'lamp', minArea: 2.6, zone: { x: [0.06, 0.22], y: [0.1, 0.45], z: [0.9, 1] } }

test('the parts gate fails a reflector baked as a dot or on one side and passes the tall one (m9)', () => {
  const area = (m, side) => measureParts(m, null, [MARKER]).find((r) => r.side === side).area
  assert.equal(area(markerCar(1.4, ['right', 'left']), 'right'), 8.4, 'a 1.4 x 6 reflector on the right')
  for (const r of measureParts(markerCar(1.4, ['right', 'left']), null, [MARKER])) assert.ok(r.area >= MARKER.minArea, `${r.side} ${r.area}`)
  const dot = measureParts(markerCar(0.3, ['right', 'left']), null, [MARKER])
  assert.ok(dot.every((r) => r.area < MARKER.minArea), `a 0.3 x 6 sliver: ${JSON.stringify(dot.map((r) => r.area))}`)
  const oneSide = measureParts(markerCar(1.4, ['right']), null, [MARKER])
  assert.ok(oneSide.find((r) => r.side === 'left').area === 0 && oneSide.find((r) => r.side === 'right').area >= MARKER.minArea)
  const named = measureParts(markerCar(1.4, ['left']), null, [{ ...MARKER, side: 'left' }])
  assert.deepEqual(named.map((r) => r.side), ['left'], 'a part that names a side is measured on it only')
})

test('the parts gate reads a rocker strip through the surface mask (m10)', () => {
  const car = markerCar(1.4, ['right', 'left']), SILL = { name: 'sill', layer: 'trim', minArea: 34, zone: { x: [0.32, 0.62], y: [0, 0.17] } }
  const mask = (r) => ({ side: 4, data: Uint8Array.from({ length: 4 * 4 * 4 }, (_, i) => (i % 4 === 0 ? r : 255)) })
  const strip = measureParts(car, mask(255), [SILL])
  assert.ok(strip.every((r) => r.area >= SILL.minArea), `a black rocker: ${JSON.stringify(strip.map((r) => r.area))}`)
  const none = measureParts(car, mask(0), [SILL])
  assert.ok(none.every((r) => r.area === 0), `no black strip: ${JSON.stringify(none.map((r) => r.area))}`)
  assert.ok(measureParts(car, null, [SILL]).every((r) => r.area === null), 'without a mask a trim part is not measured')
})

test('the registry validates a car\'s parts', () => {
  const patrol = HERO_VEHICLES.patrol
  const bad = (parts, why) => assert.throws(() => defineHeroVehicles({ patrol: { ...patrol, parts } }), why)
  bad([{ name: 'x', layer: 'tyre', minArea: 1 }], /layer "tyre"/)
  bad([{ name: 'x', layer: 'lamp', minArea: 0 }], /minArea/)
  bad([{ name: 'x', layer: 'lamp', minArea: 1, side: 'front' }], /side "front"/)
  bad([{ name: 'x', layer: 'lamp', minArea: 1, zone: { x: [0.5, 0.2] } }], /zone "x"/)
  bad([{ name: 'x', layer: 'lamp', minArea: 1 }, { name: 'x', layer: 'trim', minArea: 1 }], /twice/)
  bad([], /non-empty/)
  assert.ok(HERO_VEHICLES.patrol.parts.length >= 1 && HERO_VEHICLES.suv.parts.length >= 1)
})

test('the tyre gate fails a tall sidewall, grey shiny rubber, and a tyre lighter than its rim (m13, M6)', () => {
  // The old shared bead seat (.72), pinned here: the patrol's own wheels now set .78 (#798), which passes.
  const good = measureWheelMesh(buildWheelMesh({ ...HERO_VEHICLES.patrol.wheels, size: 0.72 }), HERO_VEHICLES.patrol.wheels)
  // Every car's bead seat .72 draws .338: 41% taller than the Interceptor's reference (.24, m13) and inside the Richter's (.333).
  assert.equal(good.sidewall, 0.338)
  assert.match(tyreFaults(good, limitsFor('patrol')).join(' '), /sidewall is 0\.338 of the rim radius \(limit 0\.276\)/)
  assert.deepEqual(tyreFaults(good, limitsFor('suv')), [])
  assert.deepEqual(tyreFaults(good, TYRE_LIMITS), [], 'a car with no measured reference may stand at the tallest one')
  // A bead seat of .78, the patrol's own, draws the reference's .24.
  assert.equal(HERO_VEHICLES.patrol.wheels.size, 0.78)
  const fixed = measureWheelMesh(buildWheelMesh(HERO_VEHICLES.patrol.wheels), HERO_VEHICLES.patrol.wheels)
  assert.deepEqual(tyreFaults(fixed, limitsFor('patrol')), [], JSON.stringify(fixed))
  // The wheel mesh's default bead seat (.64) is the old tall tyre.
  const tall = measureWheelMesh(buildWheelMesh({ size: 0.64 }), {})
  assert.ok(tall.sidewall > TYRE_LIMITS.maxSidewall, `size .64 reads ${tall.sidewall}`)
  assert.match(tyreFaults(tall).join(' '), /sidewall/)
  // The retired rubber: albedo .030 and roughness .62 drew mid-grey (hero-modules' test and the skill's tyre note).
  const old = buildWheelMesh(HERO_VEHICLES.patrol.wheels)
  for (let o = 0; o < old.length; o += 15) if (old[o + 13] === 1 || old[o + 13] === 2) { old[o + 6] = old[o + 7] = old[o + 8] = 0.03; old[o + 12] = 0.62 }
  const grey = measureWheelMesh(old, HERO_VEHICLES.patrol.wheels)
  const faults = tyreFaults(grey).join(' ')
  assert.match(faults, /mid-grey/); assert.match(faults, /sheen/)
  // A tyre brighter than its (dark, rough) rim reads lighter than the rim: paint the patrol's rim lip darker still.
  const dark = buildWheelMesh(HERO_VEHICLES.patrol.wheels)
  for (let o = 0; o < dark.length; o += 15) if (dark[o + 13] === 3) { dark[o + 6] = dark[o + 7] = dark[o + 8] = 0; dark[o + 11] = 0 }
  for (let o = 0; o < dark.length; o += 15) if (dark[o + 13] === 1 || dark[o + 13] === 2) { dark[o + 6] = dark[o + 7] = dark[o + 8] = 0.05 }
  assert.match(tyreFaults(measureWheelMesh(dark, HERO_VEHICLES.patrol.wheels)).join(' '), /lighter than the rim/)
})

test('a bake that is not there is unmeasured, never a pass', async () => {
  for (const g of [doorHandles, parts, tyres]) {
    const r = await g.run({ id: 'no-such-car', bakeDir: join(homedir(), '.cache', 'vw-gates', 'none') })
    assert.equal(r.status, 'unmeasured', g.id)
  }
})

const BAKES = process.env.VW_GATE_BAKES ?? join(homedir(), '.cache', 'vw-gates', 'bakes')
const OLD = process.env.VW_GATE_BAKES_OLD ?? join(homedir(), '.cache', 'vw-gates', 'bakes-old')
const CARS = ['patrol', 'suv', 'steiner', 'pious', 'rove', 'furia', 'adler', 'polygon']

test('the gates on the baked cars', { skip: !existsSync(join(BAKES, 'steiner')) && 'no baked cars' }, async () => {
  const rows = []
  for (const [label, dir] of [['new', BAKES], ['old', OLD]]) for (const car of CARS) {
    if (!existsSync(join(dir, car))) continue
    const row = { bake: label, car }
    for (const g of [doorHandles, parts, tyres]) row[g.id] = (await g.run({ id: car, bakeDir: join(dir, car) })).status
    rows.push(row)
  }
  console.table(rows)
  const at = (label, car) => rows.find((r) => r.bake === label && r.car === car)
  assert.equal(at('new', 'patrol').tyres, 'fail', "the patrol's sidewall is taller than its reference (m13)")
  assert.ok(rows.filter((r) => r.bake === 'new' && r.car !== 'patrol').every((r) => r.tyres === 'pass'), 'the other cars read inside their limit')
  assert.equal(at('new', 'patrol').parts, 'fail', "the patrol's baked rocker has no black skirt and its rear flank marker is a dot (m9, m10)")
  if (HAS_CORE && at('old', 'patrol')) assert.equal(at('old', 'patrol')['door-handles'], 'fail', "the old patrol bake's second door handle (B4)")
  if (HAS_CORE && at('new', 'patrol')) assert.equal(at('new', 'patrol')['door-handles'], 'pass', 'its second handle was erased')
  if (HAS_CORE && at('old', 'steiner')) assert.equal(at('old', 'steiner')['door-handles'], 'fail', "the old steiner bake's second handle (B4)")
})
