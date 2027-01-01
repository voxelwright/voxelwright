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
/** Off the pad's end onto a slab so much lower, so thick (cells), and `over` the map's own ground if that is near. */
const onto = (drop: number, thick: number, over?: number): Walk => ({
  ...LANDINGS['drop of 1.2 m'], blocks: [[-60, -drop - thick, 60, 60, -drop, 600]], top: (_x, z) => z < 60 ? 0 : -drop,
  ...over === undefined ? {} : { map: (_x: number, z: number) => z < 60 ? 0 : -drop - over },
})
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
  ['jump on a platform 10 cm over the street', { ...jump, blocks: [[-60, 0, -90, 60, 1, 600]], top: () => 1, map: () => 0 }],
  ['drop of 1.2 m onto a platform 10 cm over the street', onto(12, 5, 1)],
  ['drop of 1.2 m onto a platform 20 cm over the street', onto(12, 6, 2)],
]
for (const who of ['player-one', 'style-c']) for (const [name, run, most = MOST] of near) {
  const frames = walk({ ...run, who }), low = deepest(run.keys === stand.keys ? frames.slice(30) : landing(frames, 60))
  check(low >= -most, `${who}, ${name}: ${low.toFixed(1)} cm`)
}
// (A drop of 1.8 m goes in further than `MOST` on a street too.)
for (const who of ['player-one', 'style-c']) for (const thick of [1, 2]) {
  const slab = deepest(landing(walk({ ...onto(18, thick), who }), 60)), street = deepest(landing(walk({ ...onto(18, 60, 0), who }), 60))
  check(slab >= street - OVER_STREET, `${who}, drop of 1.8 m onto a slab ${thick * 10} cm thick: ${slab.toFixed(1)} cm, on a street ${street.toFixed(1)} cm`)
}

// The sampler by itself: the map's feet at 10, `solid` the world as it is. So at the roofs `feet_at` gives the street, as
// it does in the city under every house that is built whole (`footing` in core/src/bay/query.rs).
let calls = 0
const column = (solid: (y: number, x: number) => boolean) => ({
  ground_at: () => 9, feet_at: () => 10,
  world_under(x: number, y: number, _z: number, depth: number) {
    calls++
    for (let at = y; at > y - depth; at--) if (solid(at, x)) return at + 1
    return -2147483648
  },
}) as unknown as FootGroundCore
const slab = (from: number, to: number) => (y: number) => y >= from && y < to
const roofs: [string, (y: number) => boolean, number, number, number][] = [
  // What, the cells, the body's height, the shoe's ground, the most questions to the core (the spot is mid-cell, so a
  // shoe's half width reaches into the cells round it only where the body is off its ground).
  ['on the roof', slab(90, 100), 100, 100, 1],
  ['come down with the legs still long', slab(90, 100), 102.4, 100, 5],
  ['sprung down by a jump', slab(90, 100), 98.8, 100, 18],
  ['sprung down by a drop of 1.8 m', slab(90, 100), 96.7, 100, 36],
  ['sprung down into a thin slab', slab(99, 100), 98.8, 100, 18],
  ['over the edge, nothing there', () => false, 100, 100, 10],
  ['over a ledge 30 cm lower', slab(90, 97), 100, 97, 5],
  ['over a ledge too far down', slab(90, 95), 100, 100, 10],
  ['under an awning 20 cm up', y => y < 100 || y === 102, 100, 100, 1],
  ['the same, sprung down', y => y < 100 || y === 102, 98.8, 100, 18],
  ['in a wall', slab(90, 200), 100, 100, 36],
  ['on the street, asked nothing', y => y < 10, 10, 10, 0],
]
for (const [what, solid, body, want, most] of roofs) {
  calls = 0
  const got = footGroundAt(column(solid), 0.5, 0.5, body)
  check(got === want && calls <= most, `${what}: body at ${body}, shoe at ${got}, ${calls} asked`)
}
// The same ground at every height a body may have there: at rest it bobs by a few mm, and a landing springs it down.
const REST = [99.94, 99.99, 100, 100.003, 100.06], SPRUNG = [99.5, 98.8, 98.05, 97.5, 96.73, 96.1]
const parapet = (high: number) => (y: number, x: number) => y < (x < 1 ? 100 : 100 + high)
const steady: [string, (y: number, x: number) => boolean, number, number[], number][] = [
  // What, the cells, the spot, the heights, the shoe's ground.
  ...[1, 2, 3, 4, 9].map((high): typeof steady[number] => [`beside a parapet ${high * 10} cm high`, parapet(high), 0.7, REST, 100]),
  ...[1, 2].map((high): typeof steady[number] => [`on a ledge ${high * 10} cm high`, parapet(high), 1.2, REST, 100 + high]),
  ...[3, 4, 9].map((high): typeof steady[number] => [`in a parapet ${high * 10} cm high`, parapet(high), 1.2, REST, 100]),
  ['over ground 30 cm lower', slab(60, 97), 0.5, REST, 97],
  ...[1, 2, 4].map((thick): typeof steady[number] => [`sprung down into a slab ${thick * 10} cm thick`, slab(100 - thick, 100), 0.5, SPRUNG, 100]),
  ...[1, 2, 3, 4].map((high): typeof steady[number] => [`sprung down into a platform ${high * 10} cm over the street`, y => y < 10 + high, 0.5, SPRUNG.map(y => y - 90 + high), 10 + high]),
]
for (const [what, solid, x, bodies, want] of steady) {
  calls = 0
  const got = bodies.map(body => footGroundAt(column(solid), x, 0.5, body))
  check(got.every(y => y === want), `${what}: shoe at ${[...new Set(got)].join(', ')}, should be ${want}`)
}
// A kerb or a stair beside a body on the street is where the map has it, and a low wall the map does not know is met
// from half a cell up, as before #3138.
for (const high of [1, 2, 3]) {
  const wall = (y: number, x: number) => y < (x < 1 ? 10 : 10 + high)
  const unknown = [9.7, 10, 10.02].map(body => footGroundAt(column(wall), 1.2, 0.5, body))
  const known = [9.7, 10, 10.02, 10.6].map(body => footGroundAt({ ...column(wall), ground_at: () => 9 + high, feet_at: () => 10 + high }, 1.2, 0.5, body))
  check(unknown.join() === '10,10,11' && known.every(y => y === 10 + high), `street, ${high * 10} cm up beside the body: ${unknown} where the map has the street, ${known} where it has the step`)
}

// A body height that is no number must not start a search without an end. The ground here is solid at every height and
// takes its numbers as Wasm does (NaN is 0).
const solid = { ground_at: () => 9, feet_at: () => 10, world_under(_x: number, y: number) {
  if (++calls > 500) throw new Error('no end to it')
  return (y | 0) + 1
} } as unknown as FootGroundCore
for (const body of [NaN, Infinity, -Infinity]) {
  calls = 0
  let got: unknown
  try { got = footGroundAt(solid, 0.5, 0.5, body) } catch (e) { got = (e as Error).message }
  check(Object.is(got, body), `a body at ${body}: shoe at ${got}, ${calls} asked`)
}
assert.deepEqual(failures, [])
