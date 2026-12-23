// A car through a café table (#2504): it was driven through and nothing happened. Runs the neighborhood itself with a
// car that is only a pose, as the page hands them over, and looks at what stands, what lies and what still blocks the way.
//
//   node games/voxels-world/test/patio-breakage.mjs
import assert from 'node:assert/strict'
import { neighborhoodPropKit } from '../../../engine/page/neighborhood-props.ts'
import { createNeighborhood } from '../src/neighborhood.ts'
import { patioParts } from '../src/patio-breakage.ts'

const kit = neighborhoodPropKit()
const device = (() => {
  globalThis.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2 }
  globalThis.GPUTextureUsage = { TEXTURE_BINDING: 4, COPY_DST: 2, RENDER_ATTACHMENT: 16 }
  globalThis.GPUBufferUsage = { UNIFORM: 64, VERTEX: 32, COPY_DST: 8 }
  return {
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}), createRenderPipelineAsync: async () => ({}),
    createSampler: () => ({}), createTexture: () => ({ createView: () => ({}) }), createBuffer: () => ({}),
    createCommandEncoder: () => ({ beginRenderPass: () => ({ end() {} }), finish: () => ({}) }), queue: { submit() {} },
  }
})()
let passed = 0
const pass = (what) => { passed++; console.log(`  ok   ${what}`) }

// The parts together are the set as it is drawn: nothing missing, nothing twice, each where it stood.
for (const patio of kit.cafePatios) {
  const parts = patioParts(patio)
  assert.deepEqual(parts.map(p => p.kind).sort(), ['chair', 'chair', 'cup', 'cup', 'parasol', 'table'])
  assert.equal(parts.reduce((n, p) => n + p.born.cells, 0), patio.born.cells, 'the parts hold every cell of the set, once')
  const low = Math.min(...parts.flatMap(p => p.points.map(q => p.at[1] + q[1]))), high = Math.max(...parts.flatMap(p => p.points.map(q => p.at[1] + q[1])))
  assert.ok(low < 0.5 && high > 24, `the parts stand from the ground to the canopy (${low} to ${high})`)
  for (const p of parts) assert.ok(p.points.length < 120 && p.inverseInertia.every(v => v > 0 && Number.isFinite(v)), `${p.kind} is a body`)
}
pass('a set comes apart into a table, two chairs, a parasol and two cups, cell for cell')

const SIZE = [19, 14, 46], COM = [9.5, 5, 23], GROUND = 180
/** A café on a wall that faces +z, its street running along x. `slope`: how much the ground rises a cell along x. */
const cafe = { n: 'Bistro', c: 'coffee', x: 52321.2, z: 66419.2, nx: 0, nz: 1, w: 10, sw: 6, h: 8, p: 'patio', s: 0, bl: 0 }
async function street({ slope = 0, wall = false, mass = 1500 } = {}) {
  const live = new Set(), cars = [], struck = [], broke = []
  let time = 10
  const groundAt = (x) => GROUND + Math.round((x - cafe.x * 10) * slope)
  const shocks = []
  const scene = await createNeighborhood({
    device, format: 'rgba16float', hour: () => 12, rain: () => 0, clock: () => time, shocks,
    pieces: { add(born) { const piece = { born, pos: [0, 0, 0], rot: [0, 0, 0, 1], destroy() { assert.ok(live.delete(piece), 'a piece is destroyed once') } }; live.add(piece); return piece } },
    land: { ground_at: groundAt, top_at: () => 7, world_kind: (x, y, z) => wall && z < cafe.z * 10 && y >= GROUND ? 8 : 0 },
    cars: () => cars, carStruck: (id, change) => struck.push(change), patioBroke: (at, speed) => broke.push(speed),
    loadPayload: async () => ({ shops: [cafe], plazas: [] }),
  })
  const view = { eye: [cafe.x * 10, GROUND + 17, cafe.z * 10 + 60] }
  scene.frame(view)
  await Promise.resolve()
  for (let i = 0; i < 20 && !scene.built; i++) { time += 1 / 60; scene.frame(view) }
  const tables = () => [...live].filter(p => kit.cafePatios.some(a => a.born === p.born))
  const [table] = tables()
  assert.ok(table, 'the café sets out a table')
  const s = {
    scene, live, cars, struck, broke, tables, shocks, view, at: [...table.pos], groundAt,
    frame(dt = 1 / 60, move) { time += dt; move?.(dt); scene.frame(view); return scene.looseProps() },
    /** Drives along x at `speed`, `aside` cells off the table's middle, from 60 cells before it to `past` cells beyond. */
    drive(speed, { aside = 0, past = 120, dt = 1 / 60 } = {}) {
      const rot = [0, Math.SQRT1_2, 0, Math.SQRT1_2], car = { id: 7, pos: [s.at[0] - 60, 0, s.at[2] + aside], rot, size: SIZE, com: COM, mass }
      const set = () => { car.pos[1] = groundAt(car.pos[0]) + COM[1] }
      cars[0] = car
      set()
      s.frame(dt)
      const seen = []
      while (car.pos[0] < s.at[0] + past) seen.push(s.frame(dt, () => { car.pos = [car.pos[0] + speed * dt, 0, car.pos[2]]; set() }))
      return seen
    },
    rest(seconds = 14) { let last; for (let t = 0; t < seconds; t += 1 / 60) last = s.frame(); return last },
  }
  return s
}
const scratch = [0, 0, 0]
const blocked = (s, x, z) => s.scene.pushOutFoot(x, s.at[1] + 1, z, 3, scratch) !== null

for (const kmh of [15, 50, 110]) for (const dt of [1 / 144, 1 / 60, 1 / 30]) {
  const s = await street(), speed = kmh / 0.36, whole = s.live.size, table = s.tables()[0]
  assert.ok(blocked(s, s.at[0], s.at[2]))
  assert.equal(s.scene.spots(cafe.x, cafe.z, 15).filter(p => p.kind === 'patio').length, 2 * s.tables().length)
  const tables = s.tables().length, seen = s.drive(speed, { dt })
  assert.ok(!s.live.has(table), `${kmh} km/h at ${Math.round(1 / dt)} fps: the whole set is still drawn after the car drove through it`)
  assert.ok(s.broke[0] > speed * 0.9 && s.broke[0] < speed * 1.1)
  s.rest(3)
  s.cars.length = 0 // It drives off, and what lay on it falls.
  const parts = s.rest()
  assert.equal(s.live.size, whole - (tables - s.tables().length) + parts.length, 'only the parts are drawn in its place')
  for (const { kind, at, rot, asleep } of parts) {
    const moved = Math.hypot(at[0] - s.at[0], at[2] - s.at[2])
    assert.ok(asleep, `${kind} comes to rest`)
    assert.ok(at[1] > GROUND - 0.5 && at[1] < GROUND + 13, `${kind} lies on the ground, at ${(at[1] - GROUND).toFixed(1)}`)
    assert.ok(Math.abs(Math.hypot(...rot) - 1) < 1e-6)
    assert.ok(moved < 160 + speed * 2, `${kind} is thrown ${moved.toFixed(0)} cells at ${kmh} km/h`)
  }
  const struckHead = parts.filter(p => p.kind === 'parasol' || p.kind === 'table')
  assert.ok(struckHead.every(p => Math.hypot(p.at[0] - s.at[0], p.at[2] - s.at[2]) > 8 || 1 - 2 * (p.rot[0] ** 2 + p.rot[2] ** 2) < 0.7), 'what the car met is thrown or lies on its side')
  const fastest = Math.max(...seen.flat().map(p => p.speed))
  assert.ok(fastest > speed * 0.5 && fastest < speed * 2.2 + 60, `thrown at ${fastest.toFixed(0)} by a car at ${speed.toFixed(0)}`)
  assert.ok(!blocked(s, s.at[0], s.at[2]) || parts.some(p => Math.hypot(p.at[0] - s.at[0], p.at[2] - s.at[2]) < 12), 'nothing unseen blocks the way where it stood')
  const spots = s.scene.spots(cafe.x, cafe.z, 15).filter(p => p.kind === 'patio')
  assert.equal(spots.length, 2 * s.tables().length, 'no seat is offered where no chair stands')
  const lost = s.struck.reduce((n, c) => n + Math.hypot(...c), 0)
  assert.ok(s.struck.every(c => Math.hypot(...c) < 5), 'no blow reads as a crash to the core')
  assert.ok(s.struck.every(c => c[0] < 0.5) && lost < speed * 0.12 + 2, `the car is slowed a little (${lost.toFixed(1)} of ${speed.toFixed(0)})`)
  if (dt === 1 / 60) console.log(`       ${kmh} km/h: thrown at up to ${(fastest / 10).toFixed(1)} m/s, car loses ${(lost * 0.36).toFixed(1)} km/h; at rest ${parts.map(p => `${p.kind} ${(Math.hypot(p.at[0] - s.at[0], p.at[2] - s.at[2]) / 10).toFixed(1)} m`).join(', ')}`)
}
pass('driven through at 15, 50 and 110 km/h and at 30, 60 and 144 fps: apart, thrown, at rest on the ground, way and seats clear')

{
  const s = await street(), whole = s.live.size
  s.drive(140, { aside: 60 })
  assert.equal(s.live.size, whole)
  assert.equal(s.struck.length, 0)
  s.cars[0] = { ...s.cars[0], pos: [s.at[0], GROUND + 5, s.at[2]] }
  for (let i = 0; i < 30; i++) s.frame()
  assert.equal(s.live.size, whole, 'a car put down there, or standing there, drives into nothing')
  pass('a car that passes, is put down or stands leaves the table whole')
}
{
  // Beside the table and chairs, with the canopy over its roof.
  const s = await street(), whole = s.live.size
  s.drive(140, { aside: 13.5 })
  assert.equal(s.live.size, whole)
  pass('a car that fits under the edge of the parasol touches nothing')
}
{
  const s = await street(), sitters = () => s.scene.folk(s.view, 1).filter(p => Math.hypot(p.at[0] - s.at[0], p.at[2] - s.at[2]) < 12)
  const seated = sitters()
  assert.ok(seated.length > 0 && seated.every(p => p.move), 'somebody sits there')
  s.drive(140)
  assert.ok(sitters().every(p => !p.move), 'nobody sits on a chair that has gone')
  assert.ok(sitters().some(p => p.flinch > 0), 'and they are startled')
  pass('whoever sat there is on their feet')
}
{
  const s = await street()
  s.drive(140)
  s.rest()
  const lying = s.scene.looseProps(), standing = s.tables().length
  const chair = lying.find(p => p.kind === 'chair' || p.kind === 'table')
  assert.ok(blocked(s, chair.at[0], chair.at[2]), 'a chair that lies there is walked round')
  s.shocks.push({ at: [0, 0, 0], t: -100, radius: 1 })
  s.scene.entranceFitted({ doorX: s.at[0] / 10, doorZ: cafe.z, nx: 0, nz: 1, widthM: 4, doorLocalX: 2, recessM: 0 })
  for (let i = 0; i < 40; i++) s.frame()
  assert.equal(s.tables().length, standing, 'a shop built again does not set the broken table out again')
  assert.deepEqual(s.scene.looseProps().map(p => p.at), lying.map(p => p.at), 'and its parts stay where they lie')
  const home = s.view.eye
  s.view.eye = [home[0] + 1800, home[1], home[2]]
  for (let i = 0; i < 40; i++) s.frame(0.1)
  assert.equal(s.scene.looseProps().length, 0, 'gone far off, the parts are taken away')
  assert.ok(!blocked(s, chair.at[0], chair.at[2]), 'and block nobody')
  s.view.eye = home
  s.cars.length = 0
  for (let i = 0; i < 40; i++) s.frame(0.1)
  await new Promise(done => setTimeout(done, 460)) // The shops are looked at again twice a second, by the wall's clock.
  for (let i = 0; i < 40; i++) s.frame(0.1)
  assert.equal(s.tables().length, 2, 'and the café has set out its table again')
  s.drive(140)
  s.scene.reset()
  assert.equal(s.live.size, 0, 'a reset leaves nothing drawn')
  assert.ok(!blocked(s, s.at[0], s.at[2]) && !s.scene.looseProps().length, 'nor in the way')
  pass('broken stays broken while anybody is near, and a reset or a long way off puts it right')
}
{
  const s = await street({ slope: 0.2 })
  s.drive(140)
  for (const p of s.rest()) assert.ok(p.at[1] > s.groundAt(p.at[0]) - 0.6 && p.at[1] < s.groundAt(p.at[0]) + 14, `${p.kind} lies on the slope`)
  const w = await street({ wall: true })
  w.drive(140, { aside: 6 })
  for (const p of w.rest()) assert.ok(p.at[2] > cafe.z * 10 - 1, `${p.kind} is not thrown through the café's wall`)
  pass('on a steep street and beside a wall')
}
{
  // A second pass over what lies there moves it again.
  const s = await street()
  s.drive(140)
  const was = s.rest().find(p => p.kind === 'table')
  s.at[2] = was.at[2]; s.at[0] = was.at[0]
  s.cars.length = 0
  s.drive(100, { past: 60 })
  const now = s.scene.looseProps().find(p => p.kind === 'table')
  assert.ok(Math.hypot(now.at[0] - was.at[0], now.at[2] - was.at[2]) > 5, 'a table that lies there is pushed on by the next car')
  pass('what lies there is struck again')
}
{
  const s = await street()
  s.drive(140)
  const t0 = performance.now()
  let n = 0
  for (const p of s.scene.looseProps()) n += +!p.asleep
  for (let i = 0; i < 30; i++) s.frame()
  const ms = (performance.now() - t0) / 30
  console.log(`       ${n} parts awake: ${ms.toFixed(2)} ms a frame`)
  assert.ok(ms < 4, `${ms.toFixed(2)} ms a frame`)
}
console.log(`PASS patio breakage: ${passed} of 8`)
assert.equal(passed, 8)
