// What a walker's way past the furniture on the pavement costs (#2590): it went through everything set out in the city for every
// question, a third of what the walkers took. It counts what is looked at, not milliseconds, so it says the same on every machine.
//
//   node games/voxels-world/test/pavement-push.mjs
import assert from 'node:assert/strict'
import { ColliderGrid } from '../src/collider-grid.ts'
import { createNeighborhood } from '../src/neighborhood.ts'
import { device } from './lib/struck.mjs'

let passed = 0
const pass = (what) => { passed++; console.log(`  ok   ${what}`) }
let seed = 7
const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff }

// The grid gives what a Map of them all would, in the Map's order, whatever was taken away or set again in between.
{
  const grid = new ColliderGrid(), all = new Map(), pieces = [], out = []
  for (let k = 0; k < 900; k++) {
    const piece = { pos: [Math.floor(random() * 1200) - 600, 0, Math.floor(random() * 1200) - 600] }
    const shape = { cos: 1, sin: 0, solids: [{ halfWidth: 1 + random() * 12, halfDepth: 1 + random() * 12, height: 10, across: random() < 0.3 ? random() * 20 - 10 : undefined }] }
    pieces.push(piece); grid.set(piece, shape); all.set(piece, shape)
    const other = pieces[Math.floor(random() * pieces.length)]
    if (random() < 0.3) assert.equal(grid.delete(other), all.delete(other))
    else if (random() < 0.3 && all.has(other)) { grid.set(other, shape); all.set(other, shape) }
  }
  assert.equal(grid.size, all.size)
  for (let q = 0; q < 2000; q++) {
    const x = random() * 1300 - 650, z = random() * 1300 - 650, radius = 2 + random() * 6, n = grid.near(x, z, radius, -1, out), got = out.slice(0, n).map((c) => c.piece)
    const order = [...all.keys()], places = got.map((p) => order.indexOf(p))
    assert.deepEqual(places, [...new Set(places)].sort((a, b) => a - b), 'each once, in the order they were set down')
    const touching = order.filter((p) => all.get(p).solids.some((s) => Math.hypot(p.pos[0] - x, p.pos[2] - z) < Math.abs(s.across ?? 0) + Math.min(s.halfWidth, s.halfDepth) + radius))
    for (const p of touching) assert.ok(got.includes(p), 'nothing that touches is left out')
    if (n > 1) assert.deepEqual(out.slice(1, n).map((c) => c.piece), out.slice(0, grid.near(x, z, radius, out[0].turn, out)).map((c) => c.piece), 'and the rest of them after the first')
  }
  pass('the furniture near a place is found whole and in the order it was set down')
}

// One café, and the same café in a city with many more: a walker beside it looks at as many things and is pushed the same.
const GROUND = 180, cafe = { n: 'Bistro', c: 'coffee', x: 52321.2, z: 66419.2, nx: 0, nz: 1, w: 10, sw: 6, h: 8, p: 'patio', s: 0, bl: 0 }
async function city(shops) {
  const live = new Set()
  let time = 10
  performance.now = () => time * 1000 // (The shops are set out a few at a time by the page's clock.)
  const scene = await createNeighborhood({
    device, format: 'rgba16float', hour: () => 12, rain: () => 0, clock: () => time, shocks: [], cars: () => [],
    pieces: { add(born) { const piece = { born, pos: [0, 0, 0], rot: [0, 0, 0, 1], destroy() { live.delete(piece) } }; live.add(piece); return piece } },
    land: { ground_at: () => GROUND - 1, top_at: () => 7, world_kind: () => 0 },
    loadPayload: async () => ({ shops, plazas: [] }),
  })
  const view = { eye: [cafe.x * 10, GROUND + 17, cafe.z * 10 + 60] }
  scene.frame(view)
  await Promise.resolve()
  for (let i = 0; i < 2000 && (i < 60 || !scene.built); i++) { time += 1 / 60; scene.frame(view) }
  assert.ok(scene.built)
  const was = scene.pushOutLooked, pushes = []
  let asked = 0
  for (let dx = -60; dx <= 60; dx += 4) for (let dz = 0; dz <= 40; dz += 4) {
    const out = [0, 0, 0]
    pushes.push(scene.pushOutFoot(cafe.x * 10 + dx, GROUND, cafe.z * 10 + dz, 3, out) ? [...out] : null)
    asked++
  }
  return { things: live.size, looked: (scene.pushOutLooked - was) / asked, pushes }
}
const more = []
for (let k = 1; k <= 12; k++) for (const side of [-1, 1]) for (const row of [0, 60]) more.push({ ...cafe, n: `Bistro ${k * side} ${row}`, x: cafe.x + side * k * 14, z: cafe.z + row })
const one = await city([cafe]), many = await city([cafe, ...more])
assert.ok(one.pushes.some(Boolean), 'the café has something to be pushed off')
assert.ok(many.things > one.things * 8, `the city has far more in it (${one.things} and ${many.things})`)
assert.ok(one.looked > 0 && many.looked <= one.looked + 1, `a question looks at ${one.looked.toFixed(2)} things by one café and at ${many.looked.toFixed(2)} in a city of ${more.length + 1}`)
assert.deepEqual(many.pushes, one.pushes, 'and gives the same push')
pass(`a walker looks at ${many.looked.toFixed(2)} things a question among ${many.things}, at ${one.looked.toFixed(2)} among ${one.things}`)

console.log(`${passed} passed`)
