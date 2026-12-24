// Shops put up while someone drives past (#2590): their signs, joinery and goods were made whole, 5 to 13 ms of one frame
// every eight metres. Runs the neighborhood itself over a made street by a clock that counts what is asked of the ground
// (3 µs a question, as in the city), so that what a frame takes is the same on any machine.
//
//   node games/voxels-world/test/street-slices.mjs
import assert from 'node:assert/strict'
import { RUN, RUN_FLOATS } from '../../../engine/page/shop-joinery.ts'
import { createNeighborhood } from '../src/neighborhood.ts'
import { device } from './lib/struck.mjs'

let passed = 0
const pass = (what) => { passed++; console.log(`  ok   ${what}`) }
let clock = 1000
const real = performance.now
performance.now = () => clock
const ASKED = 0.003, SLICE = 1, X = 52000, WALL = 66000, WIDE = 40, WIDTH = 38, FRONTS = 60, TOP = 500

/** A row of fronts along x that look to +z over 4 m of pavement, every third of them a shop of the directory. */
async function street({ sliceMs } = {}) {
  const live = new Set(), memory = new WebAssembly.Memory({ initial: 4 })
  let listed = 0, uploads = 0
  const asks = (answer) => (...at) => { clock += ASKED; return answer(...at) }
  const land = {
    memory, ground_at: asks(() => TOP), surface4_at: asks((x, z) => (TOP + 2) * 4 - (z >= WALL + WIDE ? 4 : 0)), top_at: asks((x, z) => z >= WALL + WIDE ? 6 : 7),
    world_kind: asks((x, y, z) => y <= TOP ? z >= WALL + WIDE ? 6 : 7 : z < WALL && y < TOP + 90 ? 9 : 0),
    bay_street_revision: () => 1, bay_street_face_count: () => listed, bay_street_blade_edited: () => 0,
    bay_street_faces_local(x, z) {
      const runs = new Float32Array(memory.buffer, 0, FRONTS * RUN_FLOATS).fill(0)
      listed = 0
      for (let i = 0; i < FRONTS; i++) {
        const at = listed * RUN_FLOATS, mid = X + (i + 0.5) * WIDTH
        if (Math.abs(mid - x) > 900) continue
        listed++
        for (const [k, v] of Object.entries({ x: mid - x, ground: TOP, z: WALL - z, width: WIDTH, nz: 1, seed: 4000 + i * 11, canopy: 1, height: 35 })) runs[at + RUN[k]] = v
      }
      return 0
    },
  }
  const shops = Array.from({ length: FRONTS / 3 }, (_, i) => ({ n: `Shop ${i}`, c: ['coffee', 'grocery', 'books', 'florist'][i % 4], x: (X + (i * 3 + 0.5) * WIDTH) / 10, z: WALL / 10, nx: 0, nz: 1, w: 3.8, sw: 4, h: 8, p: ['patio', 'grocery', 'books', 'florist'][i % 4], s: 0, bl: i % 3 }))
  const gpu = { ...device, queue: { ...device.queue, writeBuffer: () => { uploads++ } } }
  const scene = await createNeighborhood({
    device: gpu, format: 'rgba16float', hour: () => 12, rain: () => 0, clock: () => clock / 1000, shocks: [], land, sliceMs,
    pieces: { add(born) { const piece = { born, pos: [0, 0, 0], rot: [0, 0, 0, 1], destroy() { assert.ok(live.delete(piece), 'a piece is destroyed once') } }; live.add(piece); return piece } },
    loadPayload: async () => ({ shops, plazas: [] }),
  })
  const took = []
  const frame = (x) => {
    const from = clock
    scene.frame({ eye: [x, TOP + 17, WALL + 60] })
    took.push(clock - from)
    clock = Math.max(clock, from) + 12 // The rest of a frame, about.
  }
  frame(X); await Promise.resolve(); await Promise.resolve()
  return { scene, live, took, frame, settle(x) { let n = 0; do frame(x); while (!scene.built && ++n < 3000); for (let i = 0; i < 60; i++) frame(x); return n } }
}
const stands = (s) => [...s.live].map(p => p.pos.map(v => Math.round(v * 10)).join()).sort()
const most = (v) => Math.max(...v)

const whole = await street(), sliced = await street({ sliceMs: SLICE }), home = X + 10 * WIDTH
whole.settle(home); sliced.settle(home)
assert.ok(whole.live.size > 30, `the street has things standing (${whole.live.size})`)
assert.ok(most(whole.took) > 6, `control: whole, a frame of it takes ${most(whole.took).toFixed(1)} ms`)
assert.deepEqual(stands(sliced), stands(whole))
assert.deepEqual(sliced.scene.visibleSigns(), whole.scene.visibleSigns())
pass(`built a slice a frame the same ${whole.live.size} things stand and the same ${whole.scene.visibleSigns().length} signs hang as built whole`)

// At 25 m/s, a frame each 12 ms: no frame goes far over its slice, and the street keeps up with the car.
const from = sliced.took.length
for (let x = home; x < home + 40 * WIDTH; x += 3) sliced.frame(x)
const drive = sliced.took.slice(from)
// (A slice ends at the end of the step it is in: the longest is a tall sign's wall, just under a millisecond.)
assert.ok(most(drive) < SLICE + 1, `the longest frame of the drive gives the shops ${most(drive).toFixed(2)} ms`)
pass(`driven past, no frame gives them more than ${most(drive).toFixed(2)} ms (whole: ${most(whole.took).toFixed(1)})`)
const end = home + 40 * WIDTH, near = sliced.scene.near(end / 10, WALL / 10, 25).shops.length
assert.ok(near > 0 && sliced.scene.visibleSigns().length > 0 && sliced.scene.inspect().shops.length >= near, `the ${near} shops beside the car stand (${sliced.scene.inspect().shops.length})`)
whole.settle(end); sliced.settle(end)
assert.deepEqual(sliced.scene.visibleSigns().map(s => s.id).sort(), whole.scene.visibleSigns().map(s => s.id).sort())
pass('and where the car stops the street is whole')

// Cleared in the middle of a shop, whatever it had put up is gone with the rest: at each of the first steps.
for (let steps = 1; steps < 400; steps += 7) {
  const s = await street({ sliceMs: 0 })
  for (let i = 0; i < steps; i++) s.frame(home)
  s.scene.reset()
  assert.equal(s.live.size, 0, `cleared after ${steps} steps, ${s.live.size} things are left`)
}
pass('cleared half way, nothing is left standing')
performance.now = real
console.log(`street-slices: ${passed} ok`)
