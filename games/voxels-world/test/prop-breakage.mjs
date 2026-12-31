// A car through a café table (#2504): it was driven through and nothing happened. Runs the neighborhood itself with a
// car that is only a pose, as the page hands them over, and looks at what stands, what lies and what still blocks the way.
//
//   node games/voxels-world/test/prop-breakage.mjs
import assert from 'node:assert/strict'
import { neighborhoodPropKit } from '../../../engine/page/neighborhood-props.ts'
import { createNeighborhood } from '../src/neighborhood.ts'
import { patioParts, patioStands } from '../src/prop-breakage.ts'
import { lettered } from '../src/street-goods.ts'
import { COM, device, hanging, packed, SIZE, UNEVEN } from './lib/struck.mjs'

const kit = neighborhoodPropKit()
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

const GROUND = 180
/** A café on a wall that faces +z, its street running along x. `slope`: how much the ground rises a cell along x.
 *  (`groundAt` is the ground people see, a cell over the top solid one.) */
const cafe = { n: 'Bistro', c: 'coffee', x: 52321.2, z: 66419.2, nx: 0, nz: 1, w: 10, sw: 6, h: 8, p: 'patio', s: 0, bl: 0 }
async function street({ slope = 0, wall = false, ahead = Infinity, mass = 1500, shop = cafe } = {}) {
  const live = new Set(), cars = [], struck = [], broke = [], s = { at: [NaN] }
  let time = 10
  const groundAt = (x) => GROUND + Math.round((x - cafe.x * 10) * slope)
  const shocks = []
  const scene = await createNeighborhood({
    device, format: 'rgba16float', hour: () => 12, rain: () => 0, clock: () => time, shocks,
    pieces: { add(born) { const piece = { born, pos: [0, 0, 0], rot: [0, 0, 0, 1], destroy() { assert.ok(live.delete(piece), 'a piece is destroyed once') } }; live.add(piece); return piece } },
    land: { ground_at: (x) => groundAt(x) - 1, top_at: () => 7, world_kind: (x, y, z) => y >= GROUND && ((wall && z < cafe.z * 10) || x >= s.at[0] + ahead) ? 8 : 0 },
    cars: () => cars, carStruck: (id, change) => struck.push(change), propBroke: (at, speed) => broke.push(speed),
    loadPayload: async () => ({ shops: [shop], plazas: [] }),
  })
  const view = { eye: [cafe.x * 10, GROUND + 17, cafe.z * 10 + 60] }
  scene.frame(view)
  await Promise.resolve()
  for (let i = 0; i < 20 && !scene.built; i++) { time += 1 / 60; scene.frame(view) }
  const tables = () => [...live].filter(p => kit.cafePatios.some(a => patioStands(a).middle.born === p.born))
  const boards = () => [...live].filter(p => p.born === kit.aframe.born || p.born === lettered(kit.aframe).born)
  const [table] = shop === cafe ? tables() : [...live].filter(p => p.born === kit.groceryCrates.born)
  assert.ok(table, 'the café sets out a table')
  Object.assign(s, {
    scene, live, cars, struck, broke, tables, boards, shocks, view, at: [...table.pos], groundAt,
    frame(dt = 1 / 60, move) { time += dt; move?.(dt); scene.frame(view); return scene.looseProps() },
    /** Drives along x at `speed`, `aside` cells off the table's middle, from 60 cells before it to `past` cells beyond. */
    drive(speed, { aside = 0, past = 120, dt = 1 / 60 } = {}) {
      const rot = [0, Math.SQRT1_2, 0, Math.SQRT1_2], car = { id: 7, pos: [s.at[0] - 60, 0, s.at[2] + aside], rot, size: SIZE, com: COM, mass, front: [1, 0, 0], along: speed, ground: speed }
      const set = () => { car.pos[1] = groundAt(car.pos[0]) + COM[1] }
      cars[0] = car
      set()
      s.frame(dt)
      const seen = []
      while (car.pos[0] < s.at[0] + past) seen.push(s.frame(dt, () => { car.pos = [car.pos[0] + speed * dt, 0, car.pos[2]]; set() }))
      return seen
    },
    rest(seconds = 14) { let last; for (let t = 0; t < seconds; t += 1 / 60) last = s.frame(); return last },
  })
  return s
}
const scratch = [0, 0, 0]
const blocked = (s, x, z) => s.scene.pushOutFoot(x, s.at[1] + 1, z, 3, scratch) !== null

for (const kmh of [15, 50, 110]) for (const dt of [1 / 144, 1 / 60, 1 / 30]) {
  const s = await street(), speed = kmh / 0.36, whole = s.live.size, table = s.tables()[0]
  assert.ok(blocked(s, s.at[0], s.at[2]))
  assert.equal(s.scene.spots(cafe.x, cafe.z, 15).filter(p => p.kind === 'patio').length, 2 * s.tables().length)
  // (A table with what is on it, and two chairs. The café's board may stand in the way too.)
  const tables = s.tables().length, boards = s.boards().length, seen = s.drive(speed, { dt })
  assert.ok(!s.live.has(table), `${kmh} km/h at ${Math.round(1 / dt)} fps: the whole set is still drawn after the car drove through it`)
  assert.ok(s.broke[0] > speed * 0.9 && s.broke[0] < speed * 1.1)
  s.rest(3)
  s.cars.length = 0 // It drives off, and what lay on it falls.
  const parts = s.rest()
  assert.equal(s.live.size, whole - 3 * (tables - s.tables().length) - (boards - s.boards().length) + parts.length, 'only the parts are drawn in its place')
  assert.deepEqual(hanging(parts, () => GROUND), [], 'nothing hangs in the air')
  for (const { kind, at, rot, asleep } of parts) {
    const moved = Math.hypot(at[0] - s.at[0], at[2] - s.at[2])
    assert.ok(asleep, `${kind} comes to rest`)
    assert.ok(at[1] > GROUND - 0.5 && at[1] < GROUND + 24, `${kind} lies on the ground, at ${(at[1] - GROUND).toFixed(1)}`)
    assert.ok(Math.abs(Math.hypot(...rot) - 1) < 1e-6)
    // (The car carries what lies on it 120 cells on; past that no further than a throw at 45 degrees, and a slide.)
    assert.ok(moved < 200 + (speed * 1.15) ** 2 / 98.1, `${kind} is thrown ${moved.toFixed(0)} cells at ${kmh} km/h`)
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
  s.cars[0] = { ...s.cars[0], pos: [s.at[0], GROUND + 5, s.at[2]], along: 0, ground: 0 }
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
  // In the city a car pushed three sets along the pavement, and they came to rest in one heap, each inside the others.
  const shares = []
  for (const wall of [false, true]) for (const past of [60, 150]) for (const stops of [false, true]) for (const speed of [60, 160, 300]) for (const aside of [-6, 2, 9]) {
    const s = await street({ wall })
    s.drive(speed, { aside, past })
    if (stops) s.cars[0].along = s.cars[0].ground = 0
    else s.cars.length = 0
    shares.push(packed(s.rest()))
  }
  shares.sort((a, b) => a - b)
  const half = shares[shares.length >> 1], worst = shares.at(-1)
  console.log(`       ${shares.length} heaps: ${(half * 100).toFixed(0)}% of a part inside another as a rule, ${(worst * 100).toFixed(0)}% at worst`)
  assert.ok(half < 0.02 && worst < 0.15, `what lies in a heap lies beside or on the rest, not in it (${(half * 100).toFixed(0)}% as a rule, ${(worst * 100).toFixed(0)}% at worst)`)
  pass('what a car pushes together does not end up inside one another')
}
/** How far behind the table a part may end after a crash (cells). */
const BEHIND = -60
{
  // The same blow, whichever of its uneven frames it falls in.
  const fastest = []
  for (let late = 0; late < UNEVEN.length; late++) {
    const s = await street(), speed = 160
    let n = late
    const step = UNEVEN.map(k => k * speed)
    s.drive(speed, { past: -59 })
    let top = 0
    while (s.cars[0].pos[0] < s.at[0] + 60) for (const p of s.frame(1 / 60, dt => { const c = s.cars[0]; c.pos = [c.pos[0] + step[n++ % step.length] * dt, c.pos[1], c.pos[2]] })) top = Math.max(top, p.speed)
    fastest.push(top)
  }
  console.log(`       uneven frames: thrown at up to ${fastest.map(v => (v / 10).toFixed(0)).join(', ')} m/s by a car at 16`)
  const even = await street()
  const steady = Math.max(...even.drive(160, { past: 60 }).flat().map(p => p.speed))
  for (const top of fastest) assert.ok(Math.abs(top - steady) < steady * 0.2, `thrown at ${top.toFixed(0)}, and at ${steady.toFixed(0)} when drawn evenly`)
  pass('frames that do not agree with the solver throw nothing harder')
}
{
  // Into a shop front just past the table, as in the city: the solver may set the car back 1.25 m in a frame, and it stands.
  const moving = []
  let furthest = Infinity, asleep = 0, floats = 0
  for (const speed of [60, 160, 300]) for (const past of [10, 25, 40]) for (const aside of [-6, 2, 9]) for (const [back, dt] of [[0, 1 / 60], [12.5, 1 / 15], [12.5, 1 / 60]]) {
    const s = await street({ wall: true, ahead: past + 24 })
    s.drive(speed, { past, aside })
    const c = s.cars[0], ahead = Math.min(...s.scene.looseProps().map(p => p.at[0] - s.at[0]))
    s.frame(dt, () => { c.pos = [c.pos[0] - back, c.pos[1], c.pos[2]]; c.along = c.ground = 0 })
    let moved = 0, awake = 0, top = 0
    for (let t = 0; t < 12; t += 1 / 60) for (const p of s.frame()) {
      if (!p.asleep) awake = t
      if (p.kind !== 'cup' && p.speed > 25) moved = t
      if (t > 1.5) top = Math.max(top, p.at[1] - GROUND)
    }
    floats += hanging(s.scene.looseProps(), () => GROUND, c).length
    const behind = Math.min(...s.scene.looseProps().map(p => p.at[0] - s.at[0]))
    if (process.argv.includes('--each')) console.log(`       ${speed} ${past} ${aside} back ${back} in ${dt.toFixed(3)}: fast until ${moved.toFixed(1)}, awake ${awake.toFixed(1)}, top ${top.toFixed(0)}, behind ${ahead.toFixed(0)} -> ${behind.toFixed(0)}`)
    moving.push(moved); furthest = Math.min(furthest, behind); asleep = Math.max(asleep, awake)
  }
  moving.sort((a, b) => a - b)
  const half = moving[moving.length >> 1], late = moving.filter(t => t > 2.5).length, longest = moving.at(-1)
  console.log(`       ${moving.length} crashes, set back or not: faster than 2.5 m/s for ${half.toFixed(1)} s as a rule, over 2.5 s in ${late}, ${longest.toFixed(1)} s at most, all at rest by ${asleep.toFixed(1)} s, furthest behind ${(-furthest / 10).toFixed(1)} m`)
  assert.equal(floats, 0, 'nothing hangs in the air')
  assert.ok(furthest > BEHIND, `nothing is thrown back the way the car came (${furthest.toFixed(0)} cells)`)
  // (A heap may still topple off the car late, once.)
  assert.ok(half < 1.2 && late <= moving.length * 0.08 && longest < 6, `what a stopped car holds is not juggled (${half.toFixed(1)} s, ${late} late, ${longest.toFixed(1)} s)`)
  assert.ok(asleep < 8, `and comes to rest (${asleep.toFixed(1)} s)`)
  pass('a car that crashes just past the table throws nothing back and juggles nothing')
}
{
  // In the city a car threw a grocer's stand over two people, who then stood in it up to the waist (#2504).
  const grocer = { ...cafe, n: 'Grocer', c: 'supermarket', p: 'grocery' }
  let struck = 0, stuck = 0, slow = 0, fastest = 0, back = 0
  for (const wall of [false, true]) for (const speed of [30, 45, 60, 90]) for (const aside of [-9, -3, 3, 9]) {
    const s = await street({ wall, shop: grocer })
    let clock = 10
    const patrons = () => s.scene.folk(s.view, clock).map(p => ({ ...p, at: [...p.at] }))
    const home = patrons()
    assert.ok(home.length, 'somebody looks at the stand')
    // (Away from the wall, onto whoever looks at it from the street side; there the car stops.)
    const car = { id: 7, pos: [s.at[0] + aside, GROUND + COM[1], s.at[2] - 45], rot: [0, 0, 0, 1], size: SIZE, com: COM, mass: 1500, front: [0, 0, 1], along: speed, ground: speed }
    s.cars[0] = car
    s.frame()
    while (!s.broke.length && car.pos[2] < s.at[2]) s.frame(1 / 60, dt => { car.pos = [car.pos[0], car.pos[1], car.pos[2] + speed * dt] })
    s.cars.length = 0
    let was = patrons(), lain = 0, hit = false
    for (let t = 0; t < 12; t += 1 / 60) {
      clock += 1 / 60
      const lies = s.frame().every(p => p.asleep), now = patrons()
      lain = lies ? lain + 1 / 60 : 0
      now.forEach((p, i) => {
        const inside = s.scene.pushOutFoot(p.at[0], p.at[1] + 1, p.at[2], 2, scratch) !== null
        if (lies && inside) { hit = true; if (lain > 2.5) stuck++ }
        fastest = Math.max(fastest, Math.hypot(p.at[0] - was[i].at[0], p.at[2] - was[i].at[2]) * 60)
        if (Math.hypot(p.at[0] - was[i].at[0], p.at[2] - was[i].at[2]) > 0.05 && !p.walking) slow++
        assert.ok(!wall || p.at[2] > cafe.z * 10, 'nobody steps into the wall')
      })
      was = now
    }
    if (!hit) continue
    struck++
    // Whoever looks goes away, the stand is put out again, and they are in their place.
    const eye = s.view.eye
    s.view.eye = [eye[0] + 1700, eye[1], eye[2]]; s.frame()
    s.view.eye = eye
    for (let t = 0; t < 6; t += 1 / 60) { clock += 1 / 60; s.frame(); was = patrons() }
    if (was.every((p, i) => Math.hypot(p.at[0] - home[i].at[0], p.at[2] - home[i].at[2]) < 0.5)) back++
  }
  console.log(`       a stand came to lie on somebody in ${struck} of 32 blows; they step out at ${(fastest / 10).toFixed(1)} m/s`)
  assert.ok(struck >= 3, 'the stand is thrown on people at all')
  assert.equal(stuck, 0, 'and nobody still stands in it 2.5 s after it has come to lie')
  assert.ok(fastest < 20, `nobody is moved faster than they walk (${fastest.toFixed(0)} cells/s)`)
  assert.equal(slow, 0, 'whoever moves walks')
  assert.equal(back, struck, 'they are back in their place when the stand is')
  pass('whoever a stand falls on steps out of it')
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
console.log(`PASS prop breakage: ${passed} of 12`)
assert.equal(passed, 12)
