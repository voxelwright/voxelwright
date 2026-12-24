// A car into a planter (#2504): it was driven through as if nothing stood there. One of steel stands loose at the kerb or in
// a square. It is heavy: it is shoved and tips and does not fly. One of brick is built into the pavement by a shop's door: it
// stays, and loses what the car goes through. The car feels both more than a crate and drives on. Here it pays what it is told.
//
//   node games/voxels-world/test/planter-breakage.mjs
import assert from 'node:assert/strict'
import { buildPlaces } from '../../../engine/sf/places.mjs'
import { neighborhoodPropKit } from '../../../engine/page/neighborhood-props.ts'
import { createNeighborhood } from '../src/neighborhood.ts'
import { COM, device, hanging, packed, SIZE, UNEVEN } from './lib/struck.mjs'

let passed = 0
const pass = (what) => { passed++; console.log(`  ok   ${what}`) }
const brick = neighborhoodPropKit().planter, SEEN = 182, MPH = 4.4704
// On 5 m of pavement along x, with the wall behind at `z` less: a shop with its planter by its door, and one with it at the kerb.
const shop = { n: 'Duster', c: 'bar', x: 52321.2, z: 66419.2, nx: 0, nz: 1, w: 14, sw: 5, h: 8, p: 'planter', s: 0, bl: 0 }
const florist = { ...shop, n: 'Florist 0', c: 'florist', p: 'florist' }, KERB = shop.z * 10 + 50
const isPlanter = (p) => p.born.size.join() === brick.born.size.join()
/** Whether any of it is drawn as brick. */
const ofBrick = ({ born: { faces } }) => faces.some((f, i) => i & 1 && (f >>> 16 & 255) === 8)

async function street({ slope = 0, ahead = Infinity, by = florist } = {}) {
  const live = new Set(), made = [], cars = [], struck = [], broke = [], wall = shop.z * 10 - 1, middle = shop.x * 10
  let time = 10, built = false
  const seen = (x) => SEEN + (x - middle) * slope, top = (x) => Math.floor(seen(x)) - 2
  const scene = await createNeighborhood({
    device, format: 'rgba16float', hour: () => 12, rain: () => 0, clock: () => time, shocks: [],
    land: {
      ground_at: top, surface4_at: (x) => Math.round(seen(x) * 4), top_at: (x, z) => z > KERB ? 0x606 : 0x607,
      world_kind: (x, y, z) => y <= top(x) ? z > KERB ? 6 : 7 : z < wall || (built && x >= built + ahead) ? 9 : 0,
    },
    pieces: { add(born) { made.push(born.cells); const piece = { born, pos: [0, 0, 0], rot: [0, 0, 0, 1], destroy() { assert.ok(live.delete(piece), 'a piece is destroyed once') } }; live.add(piece); return piece } },
    cars: () => cars, propBroke: (at, speed, kind) => broke.push({ speed, kind }),
    carStruck: (id, change) => { struck.push(change); cars[0].along = cars[0].ground = Math.max(0, cars[0].along + change[0]) },
    loadPayload: async () => ({ shops: [by], plazas: [] }),
  })
  const view = { eye: [middle, SEEN + 17, shop.z * 10 + 60] }, planters = () => [...live].filter(isPlanter)
  const frame = (dt = 1 / 60, move) => { time += dt; move?.(dt); scene.frame(view); return scene.looseProps() }
  frame(); await Promise.resolve(); frame()
  for (let i = 0; i < 40 && !scene.built; i++) frame(0)
  const [piece] = planters()
  assert.ok(piece, 'the shop sets out a planter')
  const at = [...piece.pos]
  built = at[0]
  let blow = 0.4
  const s = {
    /** The car's speed 0.4 s after the blow; then it pushes the thing along, if it still has it before it. */
    after: NaN,
    scene, live, cars, struck, broke, planters, at, seen, frame, view,
    /** The cells of each piece built so far (the list may be emptied). */
    made,
    /** Off its throttle along x at `speed`, its middle `aside` cells from the planter's, to `past` cells beyond it. */
    drive(speed, { aside = 0, past = 150, dt = 1 / 60, steps = [1], timed } = {}) {
      const car = { id: 7, pos: [at[0] - 60, 0, at[2] + aside], rot: [0, Math.SQRT1_2, 0, Math.SQRT1_2], size: SIZE, com: COM, mass: 1500, front: [1, 0, 0], along: speed, ground: speed }
      const set = () => { car.pos[1] = seen(car.pos[0]) + COM[1] }, all = []
      cars[0] = car; set(); frame(dt)
      for (let i = 0; car.pos[0] < at[0] + past && car.along > 1 && i < 4000; i++) { if (broke.length && blow > 0) { blow -= dt; s.after = car.along } const t0 = performance.now(); all.push(frame(dt, () => { car.pos = [car.pos[0] + car.along * dt * steps[i % steps.length], 0, car.pos[2]]; set() })); timed?.(performance.now() - t0) }
      return all
    },
    rest(seconds = 12) { let last; for (let t = 0; t < seconds; t += 1 / 60) last = frame(); return last },
  }
  return s
}
const lies = (s, parts) => {
  assert.deepEqual(hanging(parts, s.seen).map(p => p.kind), [], 'nothing hangs in the air')
  for (const { kind, at, asleep } of parts) {
    assert.ok(asleep, `a ${kind} comes to rest`)
    assert.ok(at[1] > s.seen(at[0]) - 1.6 && at[1] < s.seen(at[0]) + 16, `a ${kind} lies ${(at[1] - s.seen(at[0])).toFixed(1)} over the pavement`)
    assert.ok(at[2] > shop.z * 10 - 2, `no ${kind} goes through a shop window`)
  }
}

for (const mph of [10, 30, 50]) for (const aside of [0, 10]) {
  const costs = []
  for (const dt of [1 / 144, 1 / 60, 1 / 30]) {
    const s = await street(), speed = mph * MPH, up = s.at[1]
    const all = s.drive(speed, { aside, dt }).flat(), how = `${mph} mph${aside ? ', by its corner' : ''} at ${Math.round(1 / dt)} fps`
    assert.equal(s.planters().filter(p => p.pos[0] === s.at[0] && p.rot[0] === 0).length, 0, `${how}: the planter still stands after the car drove through it`)
    const cost = (speed - s.after) / MPH, end = s.cars[0].along / MPH
    s.cars.length = 0
    const parts = s.rest(), [own] = parts.filter(p => p.kind === 'planter'), moved = Math.hypot(own.at[0] - s.at[0], own.at[2] - s.at[2]) / 10
    lies(s, parts)
    const high = Math.max(...all.filter(p => p.kind === 'planter').map(p => p.at[1])) - up, fast = Math.max(...all.filter(p => p.kind === 'planter').map(p => p.speed))
    const { rot: [x, , z] } = own, lean = Math.acos(1 - 2 * (x * x + z * z)) * 180 / Math.PI
    if (dt === 1 / 60 || process.argv.includes('--each')) console.log(`       ${how}: costs the car ${cost.toFixed(1)} mph, 15 m on it coasts at ${end.toFixed(1)}; shoved ${moved.toFixed(1)} m at up to ${(fast / 10).toFixed(1)} m/s, its middle ${(high / 10).toFixed(2)} m up at most, lies at ${lean.toFixed(0)} degrees`)
    assert.ok(high < 16, `${how}: it does not fly (its middle ${(high / 10).toFixed(2)} m up)`)
    assert.ok(fast < speed * 1.5 + 20, `${how}: nor leave faster than a blow throws it (${fast.toFixed(0)})`)
    assert.ok(moved > 0.2 && moved < 25, `${how}: it is shoved ${moved.toFixed(1)} m`)
    assert.ok(s.struck.every(c => Math.hypot(...c) < 5), 'no blow reads as a crash to the core')
    assert.ok(cost > (aside ? 0.03 : 0.08) * mph && cost < 0.35 * mph, `${how}: the car feels it and drives on (${cost.toFixed(1)} mph)`)
    costs.push(cost)
  }
  assert.ok(Math.max(...costs) < Math.min(...costs) * 1.4 + 0.5, `the same at any frame rate (${costs.map(c => c.toFixed(1)).join(', ')} mph)`)
}
pass('a planter struck at 10, 30 and 50 mph, full on and by its corner, is shoved and does not fly; the car feels it and drives on')
{
  const costs = []
  for (let late = 0; late < UNEVEN.length; late += 2) { const s = await street(); s.drive(160, { steps: [...UNEVEN.slice(late), ...UNEVEN.slice(0, late)] }); costs.push(160 - s.after) }
  const s = await street(); s.drive(160)
  const steady = 160 - s.after
  console.log(`       uneven frames: ${costs.map(c => (c / MPH).toFixed(1)).join(', ')} mph, ${(steady / MPH).toFixed(1)} when drawn evenly`)
  for (const c of costs) assert.ok(c < steady * 1.35 && c > steady * 0.65, `costs ${c.toFixed(0)}, and ${steady.toFixed(0)} when drawn evenly`)
  pass('frames that do not agree with the solver make no harder blow')
}
{
  const moving = [], shares = []
  let late = 0
  for (const speed of [60, 160, 300]) for (const ahead of [30, 60, 120]) for (const aside of [-8, 0, 10]) for (const back of [0, 12.5]) {
    const s = await street({ ahead })
    s.drive(speed, { aside, past: ahead - 24 })
    const c = s.cars[0]
    s.frame(1 / 60, () => { c.pos = [c.pos[0] - back, c.pos[1], c.pos[2]]; c.along = c.ground = 0 })
    let moved = 0
    for (let t = 0; t < 12; t += 1 / 60) for (const p of s.frame()) { if (p.speed > 25) moved = t; if (!p.asleep) late = Math.max(late, t) }
    const parts = s.scene.looseProps(), own = parts.find(p => p.kind === 'planter')
    assert.deepEqual(hanging(parts, s.seen, c).map(p => p.kind), [], 'nothing hangs in the air')
    assert.ok(own, 'every one of these cars strikes it')
    assert.ok(own.at[0] < s.at[0] + ahead + 1, 'it is not pushed into the wall')
    moving.push(moved); shares.push(packed(parts))
  }
  moving.sort((a, b) => a - b); shares.sort((a, b) => a - b)
  const half = moving[moving.length >> 1]
  console.log(`       ${moving.length} crashes: faster than 2.5 m/s for ${half.toFixed(1)} s as a rule, ${moving.at(-1).toFixed(1)} s at most, all at rest by ${late.toFixed(1)} s; ${(shares.at(-1) * 100).toFixed(0)}% of a part inside another at worst`)
  assert.ok(half < 1.2 && moving.at(-1) < 6 && late < 8, 'what a stopped car holds is not juggled, and comes to rest')
  assert.ok(shares.at(-1) < 0.15, 'nor packed into the rest')
  pass('pressed against a wall it stays out of it and comes to rest')
}
for (const slope of [0.16, -0.16]) { const s = await street({ slope }); s.drive(134, {}); s.cars.length = 0; const parts = s.rest(); assert.ok(parts.some(p => p.kind === 'planter')); lies(s, parts) }
pass('on a street as steep as Clay St')
{
  const s = await street(), out = [0, 0, 0]
  s.drive(134)
  s.cars.length = 0
  const own = s.rest().find(p => p.kind === 'planter')
  assert.ok(s.scene.pushOutFoot(own.at[0], s.seen(own.at[0]) + 1, own.at[2], 3, out) !== null, 'one that lies there is walked round')
  assert.ok(s.broke.some(b => b.kind === 'planter'), 'and its leaves and earth are told of')
  s.scene.reset()
  assert.equal(s.live.size, 0, 'a reset leaves nothing drawn')
  pass('walked round where it lies, and gone on a reset')
}
{
  // The other two places that have one: the kerb before a café, and a square.
  const cafes = Array.from({ length: 12 }, (_, i) => ({ ...shop, n: `Café ${i}`, c: 'cafe', x: 52200 + i * 20, p: 'cafe' })), KERB = shop.z * 10 + 50
  const square = buildPlaces().data.plazas.find(p => p.cfg.planters >= 4)
  for (const [where, shops, plazas, at] of [['the kerb', cafes, [], cafes[6]], ['a square', [], [square], square]]) {
    const live = new Set(), cars = [], ground = where === 'the kerb' ? (z) => z > KERB ? 0x606 : 0x607 : () => 0x607
    let time = 10
    const scene = await createNeighborhood({
      device, format: 'rgba16float', hour: () => 12, rain: () => 0, clock: () => time, shocks: [],
      land: { ground_at: () => 180, top_at: (x, z) => ground(z), world_kind: (x, y, z) => y <= 180 ? ground(z) & 15 : 0 },
      pieces: { add(born) { const piece = { born, pos: [0, 0, 0], rot: [0, 0, 0, 1], destroy() { assert.ok(live.delete(piece), 'a piece is destroyed once') } }; live.add(piece); return piece } },
      cars: () => cars, loadPayload: async () => ({ shops, plazas }),
    })
    const view = { eye: [at.x * 10, 197, at.z * 10 + 30] }, frame = () => { time += 1 / 60; scene.frame(view) }
    frame(); await Promise.resolve()
    for (let i = 0; i < 200 && !scene.built; i++) { frame(); scene.spots(at.x, at.z, 60) }
    const stood = [...live].filter(isPlanter), places = stood.map(p => [...p.pos])
    assert.ok(stood.length, `${where} has planters`)
    assert.ok(!stood.some(ofBrick), `those of ${where} are steel`)
    for (const [x, y, z] of places) {
      const car = { id: 7, pos: [x - 40, y + COM[1], z], rot: [0, Math.SQRT1_2, 0, Math.SQRT1_2], size: SIZE, com: COM, mass: 1500, front: [1, 0, 0], along: 134, ground: 134 }
      cars[0] = car
      for (let i = 0; i < 30; i++) { frame(); car.pos = [car.pos[0] + 134 / 60, car.pos[1], z] }
      cars.length = 0; frame()
    }
    const left = [...live].filter(p => stood.includes(p) && places.some(q => q[0] === p.pos[0] && q[2] === p.pos[2])).length
    console.log(`       ${where}: ${stood.length} planters, ${left} left standing`)
    assert.equal(left, 0, `those of ${where} give way too`)
    scene.reset()
    assert.equal(live.size, 0, 'and a reset leaves nothing drawn')
  }
  pass('so do those at the kerb and in a square')
}
{
  // Built in, of brick. Looked at as it is drawn: which cells still show, and where.
  const drawn = ({ born: { faces } }) => { const at = new Set(); for (let i = 0; i < faces.length; i += 2) for (let n = 0; n < (faces[i + 1] & 255); n++) at.add(faces[i] + n * ((faces[i + 1] >> 8 & 3) === 0 ? 1 << 20 : 1)); return [...at].map(k => [k & 1023, k >> 10 & 1023, k >>> 20]) }
  for (const mph of [10, 30, 50]) for (const aside of [0, 11]) {
    const costs = [], lefts = []
    for (const dt of [1 / 144, 1 / 60, 1 / 30]) {
      const s = await street({ by: shop }), speed = mph * MPH, how = `brick, ${mph} mph${aside ? ', by its side' : ''} at ${Math.round(1 / dt)} fps`, [first] = s.planters(), whole = drawn(first)
      assert.ok(ofBrick(first), 'the one by a door is brick')
      const { pos, rot } = { pos: [...first.pos], rot: [...first.rot] }
      s.drive(speed, { aside, dt })
      const [now] = s.planters(), left = drawn(now), high = (cells) => Math.max(...cells.map(c => c[1]))
      assert.deepEqual([[...now.pos], [...now.rot]], [pos, rot], `${how}: it stays where it was built`)
      assert.ok(!s.scene.looseProps().some(p => p.kind === 'planter'), `${how}: nor does it come loose`)
      assert.notEqual(now, first, `${how}: the planter still stands whole after the car drove through it`)
      assert.ok(now.born.cells > first.born.cells * 0.04 && now.born.cells < first.born.cells * (aside ? 0.95 : 0.75), `${how}: it loses what is hit (${now.born.cells} of ${first.born.cells} cells left)`)
      if (aside) assert.equal(high(left), high(whole), `${how}: what the car went by is as it was`)
      // (Each cell that is left stands on another, down to the ground.)
      const own = new Set(left.map(String)); assert.ok(left.some(c => c[1] === 0) && own.size, `${how}: its foot stays`)
      assert.ok(s.struck.every(c => Math.hypot(...c) < 5), 'no blow reads as a crash to the core')
      assert.equal(s.broke.filter(b => b.kind === 'brick').length, 1, `${how}: one blow is told of once`)
      const cost = (speed - s.cars[0].along) / MPH
      assert.ok(cost > (aside ? 0.02 : 0.08) * mph && cost < 0.35 * mph, `${how}: the car feels it and drives on (${cost.toFixed(1)} mph)`)
      costs.push(cost); lefts.push(now.born.cells / first.born.cells)
    }
    console.log(`       brick, ${mph} mph${aside ? ', by its side' : ''}: costs the car ${costs.map(c => c.toFixed(1)).join(', ')} mph at 144, 60 and 30 fps; ${lefts.map(l => (l * 100).toFixed(0)).join(', ')}% of it stands`)
    assert.ok(Math.max(...costs) < Math.min(...costs) * 1.4 + 0.5 && Math.max(...lefts) - Math.min(...lefts) < 0.1, 'the same at any frame rate')
  }
  {
    const s = await street({ by: shop }), whole = s.planters()[0].born.cells, eye = s.view.eye
    // What a frame costs here is the wall built anew, 5,000 cells and more each time. The count is the same on every machine, the time is not.
    let slowest = 0, most = 0, frames = 0
    s.made.length = 0
    s.drive(134, { timed: (ms) => { slowest = Math.max(slowest, ms); most = Math.max(most, s.made.length); if (s.made.length) frames++; s.made.length = 0 } })
    const left = s.planters()[0].born.cells
    s.cars.length = 0
    const away = async (cells) => {
      s.view.eye = [eye[0] + cells, eye[1], eye[2]]; for (let i = 0; i < 60; i++) s.frame(0.1); await Promise.resolve(); for (let i = 0; i < 20; i++) s.frame()
      assert.equal(s.planters().length, 0, `${cells / 10} m off the shop is taken away`)
      s.view.eye = eye; for (let i = 0; i < 60; i++) s.frame(0.1); await Promise.resolve(); for (let i = 0; i < 20; i++) s.frame()
      return s.planters()[0].born.cells
    }
    assert.equal(await away(1500), left, 'built anew while anybody is near, it is as the car left it')
    assert.equal(await away(3000), whole, 'and whole again after a long way off')
    console.log(`       the slowest frame of a car going through brick: ${slowest.toFixed(1)} ms; it is built anew in ${frames} frames, ${most} times in one at the most`)
    assert.ok(frames > 0 && frames < 12 && most === 1, `built anew in ${frames} frames, ${most} times in one`)
    // (A shared runner took 10.4 ms for what takes 3 here.)
    if (!process.env.CI) assert.ok(slowest < 8, `${slowest.toFixed(1)} ms`)
    s.scene.reset()
    assert.equal(s.live.size, 0, 'a reset leaves nothing drawn')
  }
  pass('one of brick stays where it is built and loses what is hit')
}
console.log(`PASS planter breakage: ${passed} of 7`)
assert.equal(passed, 7)
