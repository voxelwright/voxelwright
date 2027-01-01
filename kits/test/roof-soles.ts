// #3138. Shoes stay on a roof or a raised platform after an ordinary jump or drop. Each landing is run far above the
// map's ground, with the page's `footGroundAt` on the real core, and the drawn, skinned soles are measured.
import assert from 'node:assert/strict'
import { footGroundAt, type FootGroundCore } from '../../engine/page/foot-ground.ts'
import { LANDINGS, deepest, landing, walk, type Box, type Walk } from './motion/soles.ts'

/** How far a sole may go in (cm), and how much further than in the same landing on a street. */
const MOST = 1.5, OVER_STREET = 0.1
const failures: string[] = []
const check = (ok: boolean, line: string) => { console.log(ok ? '  ok  ' : '  FAIL', line); if (!ok) failures.push(line) }

for (const who of ['player-one', 'style-c']) for (const fps of [30, 60, 120]) for (const [name, run] of Object.entries(LANDINGS)) {
  const roof = deepest(landing(walk({ ...run, who, fps }), fps))
  const street = deepest(landing(walk({ ...run, who, fps, map: run.top }), fps))
  check(roof >= -MOST && roof >= street - OVER_STREET, `${who}, ${fps} Hz, ${name}: ${roof.toFixed(1)} cm, on a street ${street.toFixed(1)} cm`)
}

// Beside other things on the roof. The body's right shoe is over the cells from x = 1.
const roof: Box = [-60, -1, -90, 1, 0, 600]
const stand: Walk = { seconds: 2, top: () => 0, keys: () => [] }, jump = LANDINGS['standing jump']
const near: [string, Walk, number?][] = [
  ['stand at the roof edge, nothing under one shoe', { ...stand, floor: -60, blocks: [roof], top: x => x < 1 ? 0 : -1000 }],
  ['stand at the roof edge, a ledge 20 cm lower', { ...stand, floor: -60, blocks: [roof, [1, -3, -90, 60, -2, 600]], top: x => x < 1 ? 0 : -2 }],
  // (As the blend out of the landing carries the shoe over the edge, it cuts the corner for four frames.)
  ['jump at the roof edge, nothing under one shoe', { ...jump, floor: -60, blocks: [roof], top: x => x < 1 ? 0 : -1000 }, 5],
  ['jump by a thin awning 20 cm over the roof', { ...jump, blocks: [[1, 2, -90, 60, 3, 600]] }],
  ['jump by a thin awning 40 cm over the roof', { ...jump, blocks: [[1, 4, -90, 60, 5, 600]] }],
  ['jump by a wall', { ...jump, blocks: [[6, 0, -90, 60, 30, 600]] }],
  ['jump with a kerb under one shoe', { ...jump, blocks: [[1, 0, -90, 60, 1, 600]], top: x => x < 1 ? 0 : 1 }],
  ['jump on a platform 30 cm over the street', { ...jump, blocks: [[-60, 0, -90, 60, 3, 600]], top: () => 3, map: () => 0 }],
]
for (const who of ['player-one', 'style-c']) for (const [name, run, most = MOST] of near) {
  const frames = walk({ ...run, who }), low = deepest(run.keys === stand.keys ? frames.slice(30) : landing(frames, 60))
  check(low >= -most, `${who}, ${name}: ${low.toFixed(1)} cm`)
}

// The sampler by itself: one column, the map's feet at 10, `solid` the world as it is.
let calls = 0
const column = (solid: (y: number) => boolean) => ({
  ground_at: () => 9, feet_at: () => 10,
  world_under(_x: number, y: number, _z: number, depth: number) {
    calls++
    for (let at = y; at > y - depth; at--) if (solid(at)) return at + 1
    return -2147483648
  },
}) as unknown as FootGroundCore
const slab = (from: number, to: number) => (y: number) => y >= from && y < to
const roofs: [string, (y: number) => boolean, number, number, number][] = [
  // What, the cells, the body's height, the shoe's ground, the most questions to the core (the spot is mid-cell, so a
  // shoe's half width reaches into the cells round it only where the body is off its ground).
  ['on the roof', slab(90, 100), 100, 100, 1],
  ['come down with the legs still long', slab(90, 100), 102.4, 100, 5],
  ['sprung down by a jump', slab(90, 100), 98.8, 100, 10],
  ['sprung down by a drop of 1.8 m', slab(90, 100), 96.7, 100, 20],
  ['sprung down into a thin slab', slab(99, 100), 98.8, 100, 10],
  ['over the edge, nothing there', () => false, 100, 100, 5],
  ['over a ledge 30 cm lower', slab(90, 97), 100, 97, 5],
  ['over a ledge too far down', slab(90, 95), 100, 100, 5],
  ['under an awning 20 cm up', y => y < 100 || y === 102, 100, 100, 1],
  ['the same, sprung down', y => y < 100 || y === 102, 98.8, 100, 10],
  ['in a wall', slab(90, 200), 100, 100, 20],
  ['on the street, asked nothing', y => y < 10, 10, 10, 0],
  ['bobbing on the street by a low wall', y => y < 13, 10.2, 11, 1],
]
for (const [what, solid, body, want, most] of roofs) {
  calls = 0
  const got = footGroundAt(column(solid), 0.5, 0.5, body)
  check(got === want && calls <= most, `${what}: body at ${body}, shoe at ${got}, ${calls} asked`)
}
assert.deepEqual(failures, [])
