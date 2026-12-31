// A car's hidden body throws no light (#2504).
// A car drawn as a mesh keeps its 10 cm body for collision, and that body has lamp cells. `emitPieceLights` turned them into
// lights although nobody sees them: a parked car with its lamps off lit the wet road under it white. Fails before, passes after.
//
//   node test/hidden-lamps.mjs   (no GPU)
import assert from 'node:assert/strict'
import { emitPieceLights } from '../page/pieces/lights.ts'

/** A body with one lamp of 2 x 2 cells on its back end, as the core packs its faces: place, then length, axis, side and kind. */
const LAMP = 15, WHITE = 7
const face = (x, y, z) => [x | (y << 10) | (z << 20), 2 | (0 << 8) | (1 << 10) | (((WHITE << 8) | LAMP) << 16)]
const born = { size: [46, 14, 19], com: [23, 5, 9.5], faces: new Uint32Array([...face(45, 6, 3), ...face(45, 7, 3)]) }
const body = (over) => ({ hasLamp: true, cell: 1, count: 2, born, pos: [100, 6, 0], rot: [0, 0, 0, 1], ...over })
/** The lights a night frame gets from these bodies. */
const lights = (...bodies) => {
  const got = []
  const add = (...a) => got.push(a)
  emitPieceLights(bodies, { dark: 1, quality: 'high', eyeX: 0, eyeY: 16, eyeZ: 0, fwdX: 1, fwdY: 0, fwdZ: 0, addPoint: add, addSpot: add })
  return got.length
}

let n = 0
const is = (got, want, what) => { assert.equal(got, want, what); console.log(`ok ${++n} ${what}`) }
is(lights(body()), 1, 'a lamp on a body one sees is a light')
is(lights(body({ meshDrawn: false })), 1, 'and still is once its mesh has gone and the cells are drawn again')
is(lights(body({ meshDrawn: true })), 0, 'the same lamp on a body hidden behind its mesh is none')
is(lights(body({ meshDrawn: true }), body()), 1, 'and it takes no other body with it')
is(lights(body({ unlit: true })), 0, 'a lamp that is off is none')
console.log(`hidden-lamps: ${n} checks passed`)
