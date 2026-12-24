// A car along the pavement past a row of shops (#2504): it was driven through their crates, boxes and boards and nothing
// happened. Runs the neighborhood itself over a made street, so what is set out, struck and lies there is the game's own.
//
//   node games/voxels-world/test/goods-breakage.mjs
import assert from 'node:assert/strict'
import { neighborhoodPropKit } from '../../../engine/page/neighborhood-props.ts'
import { RUN, RUN_FLOATS } from '../../../engine/page/shop-joinery.ts'
import { createNeighborhood } from '../src/neighborhood.ts'
import { goodsKit, goodsParts } from '../src/street-goods.ts'
import { COM, device, hanging, packed, SIZE, UNEVEN } from './lib/struck.mjs'

let passed = 0
const pass = (what) => { passed++; console.log(`  ok   ${what}`) }
const board = neighborhoodPropKit().aframe

// The parts are what stood there: each stack's boxes and crates on one another, none missing, none in another.
for (const [kind, asset] of [...goodsKit().crates.map(a => ['crates', a]), ...goodsKit().boxes.map(a => ['boxes', a]), ['board', board]]) {
  const parts = goodsParts({ kind, asset }), hard = parts.filter(p => p.kind !== 'fruit'), [w, h, d] = asset.born.size.map(v => v * asset.cell)
  assert.deepEqual([...new Set(hard.map(p => p.kind))], [{ crates: 'crate', boxes: 'box', board: 'board' }[kind]])
  assert.equal(parts.length - hard.length, kind === 'crates' ? 8 : 0)
  for (const p of parts) {
    const ends = [0, 1, 2].map(a => [Math.min, Math.max].map(f => f(...p.points.map(q => p.at[a] + q[a]))))
    assert.ok(ends[0][0] > -w / 2 && ends[0][1] < w / 2 && ends[2][0] > -d / 2 && ends[2][1] < d / 2 && ends[1][0] > 0 && ends[1][1] < h + 0.5, `a ${p.kind} starts inside its ${kind}`)
    assert.ok(p.mass > 0.1 && p.mass < 25 && p.points.length < 130 && p.inverseInertia.every(v => v > 0 && Number.isFinite(v)), `${p.kind} is a body of ${p.mass.toFixed(1)} kg`)
  }
  const cells = hard.reduce((n, p) => n + p.born.cells, 0)
  if (kind !== 'crates') assert.equal(cells, asset.born.cells, `the parts hold every cell of the ${kind}, once`)
  // (The heap over the rim is the fruit.)
  else assert.ok(cells < asset.born.cells && cells > asset.born.cells * 0.8, `${cells} of ${asset.born.cells} cells`)
}
pass('a stack comes apart into its own crates or boxes, a board stays whole')

const X = 52000, WALL = 66000, WIDE = 40, WIDTH = 38, SHOPS = 24
/** A row of shops along x that look to +z over 4 m of pavement. What people see of it lies two cells over its top cell. */
async function street({ slope = 0, ahead = Infinity } = {}) {
  const live = new Set(), cars = [], struck = [], broke = [], memory = new WebAssembly.Memory({ initial: 4 })
  let time = 10, built = false, listed = 0
  const top = (x) => 500 + Math.floor((x - X) * slope), seen = (x) => 502 + (x - X) * slope
  const land = {
    memory, ground_at: top, surface4_at: (x, z) => Math.round(seen(x) * 4) - (z >= WALL + WIDE ? 4 : 0), top_at: (x, z) => z >= WALL + WIDE ? 6 : 7,
    world_kind: (x, y, z) => y <= top(x) ? z >= WALL + WIDE ? 6 : 7 : z < WALL || x >= X + (built ? ahead : Infinity) ? 9 : 0,
    bay_street_revision: () => 1, bay_street_face_count: () => listed, bay_street_blade_edited: () => 0,
    bay_street_faces_local(x, z) {
      const runs = new Float32Array(memory.buffer, 0, SHOPS * RUN_FLOATS).fill(0)
      // (Those near the eye, as the core does.)
      listed = 0
      for (let i = 0; i < SHOPS; i++) {
        const at = listed * RUN_FLOATS, mid = X + (i + 0.5) * WIDTH
        if (Math.abs(mid - x) > 1200) continue
        listed++
        for (const [k, v] of Object.entries({ x: mid - x, ground: top(mid), z: WALL - z, width: WIDTH, nz: 1, seed: 4000 + i * 11, canopy: 1, height: 35 })) runs[at + RUN[k]] = v
      }
      return 0
    },
  }
  const scene = await createNeighborhood({
    device, format: 'rgba16float', hour: () => 12, rain: () => 0, clock: () => time, shocks: [], land,
    pieces: { add(born) { const piece = { born, pos: [0, 0, 0], rot: [0, 0, 0, 1], destroy() { assert.ok(live.delete(piece), 'a piece is destroyed once') } }; live.add(piece); return piece } },
    cars: () => cars, carStruck: (id, change) => struck.push(change), propBroke: (at, speed, kind) => broke.push({ at, speed, kind }),
    loadPayload: async () => ({ shops: [], plazas: [] }),
  })
  const home = [X + SHOPS * WIDTH / 2, 517, WALL + 60], view = { eye: home }
  const s = {
    scene, live, cars, struck, broke, view, home, seen,
    stands: () => scene.goods().out.flatMap(g => g.pieces),
    frame(dt = 1 / 60, move) { time += dt; move?.(dt); scene.frame(view); return scene.looseProps() },
    /** Drives along x with its middle `off` cells from the wall. */
    drive(speed, { off, from = X - 40, to = X + SHOPS * WIDTH + 40, dt = 1 / 60, steps = [1] } = {}) {
      const car = { id: 7, pos: [from, 0, WALL + off], rot: [0, Math.SQRT1_2, 0, Math.SQRT1_2], size: SIZE, com: COM, mass: 1500, front: [1, 0, 0], along: speed, ground: speed }
      const set = () => { car.pos[1] = seen(car.pos[0]) + COM[1] }
      cars[0] = car
      set(); s.frame(dt)
      const all = []
      for (let i = 0; car.pos[0] < to; i++) all.push(s.frame(dt, () => { car.pos = [car.pos[0] + speed * dt * steps[i % steps.length], 0, car.pos[2]]; set() }))
      return all
    },
    rest(seconds = 12) { let last; for (let t = 0; t < seconds; t += 1 / 60) last = s.frame(); return last },
    async settle() { for (let i = 0; i < 400 && !scene.built; i++) { s.frame(0); await null } },
  }
  s.frame(); await Promise.resolve(); s.frame(); await s.settle()
  built = true
  assert.ok(s.stands().length > 12, `the row has set out ${s.stands().length} things`)
  return s
}
const KERB = 33, SHOPSIDE = 12
/** Whether the car's body passes over something of this place (cells). */
const inWay = (off) => ([, , z]) => Math.abs(z - WALL - off) < SIZE[0] / 2 - 1

for (const [off, side] of [[KERB, 'along the kerb'], [SHOPSIDE, 'along the shops']]) for (const kmh of [15, 50, 110]) for (const dt of [1 / 144, 1 / 60, 1 / 30]) {
  const s = await street(), speed = kmh / 0.36, before = s.stands(), met = before.filter(inWay(off)), far = before.filter(([, , z]) => Math.abs(z - WALL - off) > SIZE[0] / 2 + 5)
  assert.ok(met.length >= 5, `${side} stand ${met.length} things`)
  const seen = s.drive(speed, { off, dt }), after = s.stands(), left = (p) => after.some(q => q[0] === p[0] && q[2] === p[2])
  assert.deepEqual(met.filter(left), [], `${side} at ${kmh} km/h and ${Math.round(1 / dt)} fps: goods still stand after the car drove through them`)
  assert.ok(far.every(left), 'what it did not touch stands')
  s.cars.length = 0
  const parts = s.rest()
  assert.deepEqual(hanging(parts, s.seen).map(p => p.kind), [], 'nothing hangs in the air')
  for (const { kind, at, asleep } of parts) {
    assert.ok(asleep, `a ${kind} comes to rest`)
    assert.ok(at[1] > s.seen(at[0]) - 1.6 && at[1] < s.seen(at[0]) + 16, `a ${kind} lies ${(at[1] - s.seen(at[0])).toFixed(1)} over the pavement`)
    assert.ok(at[2] > WALL - 1, `no ${kind} goes through a shop window`)
  }
  const fastest = seen.flat().reduce((n, p) => Math.max(n, p.speed), 0), lost = s.struck.reduce((n, c) => n + Math.hypot(...c), 0) / s.broke.length
  assert.ok(fastest > speed * 0.5 && fastest < speed * 2.2 + 60, `thrown at ${fastest.toFixed(0)} by a car at ${speed.toFixed(0)}`)
  assert.ok(s.struck.every(c => Math.hypot(...c) < 5) && lost < speed * 0.05 + 1.5, `each costs the car a little (${lost.toFixed(1)} of ${speed.toFixed(0)})`)
  if (dt === 1 / 60) console.log(`       ${side}, ${kmh} km/h: ${s.broke.length} things struck, thrown at up to ${(fastest / 10).toFixed(1)} m/s, ${(lost * 0.36).toFixed(2)} km/h each; ${parts.length} parts lie there, ${(packed(parts) * 100).toFixed(0)}% inside another at worst`)
}
pass('driven through at 15, 50 and 110 km/h and at 30, 60 and 144 fps, along the kerb and along the shops: apart, thrown, at rest on the pavement')

{
  // The same blow, whichever of its uneven frames it falls in.
  const top = async (steps) => { const s = await street(); return s.drive(160, { off: SHOPSIDE, to: X + 200, steps }).flat().reduce((n, p) => Math.max(n, p.speed), 0) }
  const steady = await top([1]), uneven = []
  for (let late = 0; late < UNEVEN.length; late += 2) uneven.push(await top([...UNEVEN.slice(late), ...UNEVEN.slice(0, late)]))
  console.log(`       uneven frames: thrown at up to ${uneven.map(v => (v / 10).toFixed(0)).join(', ')} m/s by a car at 16, ${(steady / 10).toFixed(0)} when drawn evenly`)
  for (const v of uneven) assert.ok(v < steady * 1.25 && v > steady * 0.7, `thrown at ${v.toFixed(0)}, and at ${steady.toFixed(0)} when drawn evenly`)
  pass('frames that do not agree with the solver throw nothing harder')
}
{
  // Pushed into a wall, and set back from it as the solver does.
  const moving = [], shares = []
  let floats = 0, late = 0
  for (const speed of [60, 160, 300]) for (const ahead of [90, 200, 330]) for (const off of [SHOPSIDE, KERB]) for (const back of [0, 12.5]) {
    const s = await street({ ahead })
    s.drive(speed, { off, to: X + ahead - 24 })
    const c = s.cars[0]
    s.frame(1 / 60, () => { c.pos = [c.pos[0] - back, c.pos[1], c.pos[2]]; c.along = c.ground = 0 })
    let moved = 0
    for (let t = 0; t < 12; t += 1 / 60) for (const p of s.frame()) { if (p.kind !== 'fruit' && p.speed > 25) moved = t; if (!p.asleep) late = Math.max(late, t) }
    const parts = s.scene.looseProps()
    floats += hanging(parts, s.seen, c).length
    moving.push(moved); shares.push(packed(parts))
  }
  moving.sort((a, b) => a - b); shares.sort((a, b) => a - b)
  const half = moving[moving.length >> 1]
  console.log(`       ${moving.length} crashes: faster than 2.5 m/s for ${half.toFixed(1)} s as a rule, ${moving.at(-1).toFixed(1)} s at most, all at rest by ${late.toFixed(1)} s; ${(shares.at(-1) * 100).toFixed(0)}% of a part inside another at worst`)
  assert.equal(floats, 0, 'nothing hangs in the air')
  assert.ok(half < 1.2 && moving.at(-1) < 6 && late < 8, 'what a stopped car holds is not juggled, and comes to rest')
  assert.ok(shares[shares.length >> 1] < 0.02 && shares.at(-1) < 0.15, `what lies in a heap lies beside or on the rest, not in it (${(shares.at(-1) * 100).toFixed(0)}%)`)
  pass('a car that crashes with goods before it juggles nothing and packs nothing together')
}
{
  // Uphill and down on Clay St's 16%.
  for (const slope of [0.16, -0.16]) {
    const s = await street({ slope })
    s.drive(140, { off: SHOPSIDE })
    s.cars.length = 0
    const parts = s.rest()
    assert.ok(parts.length > 5)
    for (const p of parts) assert.ok(p.asleep && p.at[1] > s.seen(p.at[0]) - 1.8 && p.at[1] < s.seen(p.at[0]) + 16, `a ${p.kind} lies on the hill, ${(p.at[1] - s.seen(p.at[0])).toFixed(1)} over it`)
  }
  pass('on a street as steep as Clay St')
}
{
  const s = await street(), before = s.stands().length
  s.drive(140, { off: SHOPSIDE })
  s.cars.length = 0
  const lying = s.rest(), left = s.stands().length, crate = lying.find(p => p.kind === 'crate' || p.kind === 'box'), out = [0, 0, 0]
  assert.ok(left < before && s.broke.length >= before - left)
  assert.ok(s.scene.pushOutFoot(crate.at[0], s.seen(crate.at[0]) + 1, crate.at[2], 3, out) !== null, 'a crate that lies there is walked round')
  // The street is listed anew when the player walks on a little: what was knocked over is not set out again.
  s.view.eye = [s.home[0] + 700, s.home[1], s.home[2]]; for (let i = 0; i < 20; i++) s.frame(); await s.settle()
  s.view.eye = s.home; for (let i = 0; i < 20; i++) s.frame(); await s.settle()
  assert.equal(s.stands().length, left, 'broken goods stay broken while anybody is near')
  assert.equal(s.scene.looseProps().length, lying.length)
  s.view.eye = [s.home[0] + 3000, s.home[1], s.home[2]]; for (let i = 0; i < 40; i++) s.frame(0.1); await s.settle()
  assert.equal(s.scene.looseProps().length, 0, 'gone far off, the parts are taken away')
  s.view.eye = s.home; for (let i = 0; i < 40; i++) s.frame(0.1); await s.settle()
  assert.equal(s.stands().length, before, 'and the shops have set out their goods again')
  s.drive(140, { off: SHOPSIDE })
  s.scene.reset()
  assert.equal(s.live.size, 0, 'a reset leaves nothing drawn')
  pass('broken stays broken while anybody is near, and a reset or a long way off puts it right')
}
{
  const s = await street()
  s.drive(300, { off: SHOPSIDE, to: X + 400 })
  const awake = s.scene.looseProps().filter(p => !p.asleep).length, t0 = performance.now()
  for (let i = 0; i < 20; i++) s.frame()
  const ms = (performance.now() - t0) / 20
  console.log(`       ${awake} parts awake: ${ms.toFixed(2)} ms a frame`)
  assert.ok(ms < 4, `${ms.toFixed(2)} ms a frame`)
}
console.log(`PASS goods breakage: ${passed} of 6`)
assert.equal(passed, 6)
