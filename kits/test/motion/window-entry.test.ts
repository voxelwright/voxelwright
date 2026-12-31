import assert from 'node:assert/strict'
import test from 'node:test'
import { BODY } from '../../../engine/page/person.ts'
import { MAT, POLISHED_BIT } from '../../../engine/page/ray-hit.ts'
import { HANGS, type Vec3 } from '../../../engine/page/traverse.ts'
import { windowEntry } from '../../characters/window-entry.ts'
import { course, FLOOR, START } from './course.mjs'

const [x, z] = START
const glass = MAT.GLASS | POLISHED_BIT | (242 << 8)
const north = [0, -1] as const
const hanging: Vec3 = [x, FLOOR + 40 - HANGS.under, z - 10 + HANGS.out]

// Like city.rs stamp_house: a two-cell wall, a recessed pane, wood floor and
// an eight-cell sill. Course boxes count forward along -Z, high end excluded.
function house() {
  const { core, put } = course()
  put([[-12, 0, 10, 12, 60, 12]], MAT.BRICK)
  put([[-10, 30, 12, 10, 32, 30]], MAT.WOOD)
  put([[-8, 40, 10, 8, 55, 12]], 0)
  const look = (feet = hanging) => windowEntry(core, feet, north)
  return { core, put, look }
}

test('inspect the same upper window before, during and after a break without editing it', () => {
  const { core, put, look } = house()
  put([[-8, 40, 11, 8, 55, 12]], glass)
  const intact = look()
  assert.equal(intact.state, 'glass')
  assert.equal(core.world_kind(...intact.hit), glass)
  assert.equal(intact.hit[2], z - 12)
  assert.deepEqual(look(), intact)
  put([[-2, 40, 11, 2, 54, 12]], 0)
  put([[1, 53, 11, 2, 54, 12]], glass)
  const partial = look()
  assert.equal(partial.state, 'partial')
  assert.deepEqual(partial.hit, [x + 1, FLOOR + 53, z - 12])
  put([[1, 53, 11, 2, 54, 12]], 0)
  assert.deepEqual(look(), {
    state: 'open', sill: [x, FLOOR + 40, z - 10], depth: 2, landing: [x, FLOOR + 32, z - 14],
  })
  assert.equal(core.world_kind(x + 2, FLOOR + 45, z - 12), glass, 'neighbouring pane untouched')
})

test('an exact fit for the collision box fails with a narrower opening or lower lintel', () => {
  const { put, look } = house()
  assert.deepEqual(BODY, [4, 14, 3])
  put([[-8, 40, 10, -2, 55, 12], [2, 40, 10, 8, 55, 12], [-2, 54, 10, 2, 55, 12]], MAT.WOOD)
  assert.equal(look().state, 'open')
  assert.equal(look([x + 0.1, hanging[1], hanging[2]]).state, 'narrow', 'fractional overlap with right jamb')
  put([[-2, 40, 10, -1, 54, 12]], MAT.WOOD)
  assert.equal(look().state, 'narrow')
  put([[-2, 40, 10, -1, 54, 12]], 0)
  put([[-2, 53, 10, 2, 54, 12]], MAT.WOOD)
  assert.equal(look().state, 'low')
})

const lip = [-2, 40, 11, 2, 41, 12]

test('a recessed lip raises the entire crossing, from the outside lift to the far corner of the descent', () => {
  const { put, look } = house()
  put([lip], MAT.WOOD)
  assert.deepEqual(look(), {
    state: 'open', sill: [x, FLOOR + 40, z - 10], crossingY: FLOOR + 41, depth: 2, landing: [x, FLOOR + 32, z - 14],
  })
  assert.equal(look([x, hanging[1] - 0.1, hanging[2]]).state, 'unreachable')
  assert.equal(look([x, hanging[1], hanging[2] + 1.1]).state, 'unreachable')
  for (const [f, state] of [[5, 'blocked'], [9, 'blocked'], [10, 'narrow'], [11, 'narrow'], [15, 'blocked-landing']] as const) {
    const corner = [1, 54, f, 2, 55, f + 1]
    put([corner], MAT.BRICK)
    assert.equal(look().state, state, `head corner at depth ${f}`)
    put([corner], 0)
  }
  put([[-2, 54, 10, 2, 55, 11]], MAT.WOOD)
  assert.equal(look().state, 'low', 'a projecting lintel leaves only thirteen rows')
  put([[-2, 54, 10, 2, 55, 11]], 0)
  put([[1, 54, 11, 2, 55, 12]], glass)
  assert.equal(look().state, 'partial')
})

test('only a supported, solid, full-width single step clears the recessed edge', () => {
  const { put, look } = house()
  put([lip], glass)
  assert.equal(look().state, 'partial')
  put([lip], MAT.WOOD)
  put([[1, 40, 11, 2, 41, 12]], 0)
  assert.equal(look().state, 'narrow')
  put([lip, [-2, 41, 11, 2, 42, 12]], MAT.WOOD)
  assert.equal(look().state, 'low')
  put([[-2, 41, 11, 2, 42, 12]], 0)
  put([[0, 40, 10, 1, 41, 11]], MAT.STEEL)
  assert.equal(look().state, 'blocked', 'a post on the front edge')
  put([[0, 40, 10, 1, 41, 11], [1, 39, 11, 2, 40, 12]], 0)
  assert.equal(look().state, 'blocked-landing', 'a missing support under the lip')
})

test('the drop limit starts at the raised crossing, even at maximum hand reach', () => {
  const { put, look } = house()
  put([[-10, 30, 12, 10, 32, 30]], 0)
  put([lip, [-10, 26, 12, 10, 28, 30]], MAT.WOOD)
  assert.equal(look().state, 'open')
  put([[1, 28, 15, 2, 29, 16]], MAT.WOOD)
  assert.equal(look().state, 'blocked-landing', 'one corner above the rest of the floor')
  put([[1, 28, 15, 2, 29, 16]], 0)
  put([[-10, 27, 12, 10, 28, 30]], 0)
  assert.equal(look().state, 'unsupported')
  put([lip], 0)
  assert.equal(look().state, 'open', 'the same floor is reachable from the bare sill')
})

test('a steel post still stops entry when the glass in front of it goes', () => {
  const { put, look } = house()
  put([[-2, 40, 10, 2, 55, 11]], glass)
  put([[0, 40, 11, 1, 55, 12]], MAT.STEEL | POLISHED_BIT)
  assert.equal(look().state, 'blocked')
  put([[-2, 40, 10, 2, 55, 11]], 0)
  assert.equal(look().state, 'blocked')
  put([[0, 40, 11, 1, 55, 12]], 0)
  assert.equal(look().state, 'open')
})

test('the street below, a missing corner and leaves cannot support a landing', () => {
  const { put, look } = house()
  put([[1, 30, 15, 2, 32, 16]], 0)
  assert.equal(look().state, 'unsupported')
  put([[1, 31, 15, 2, 32, 16]], MAT.LEAVES)
  assert.equal(look().state, 'unsupported')
  put([[-10, 30, 12, 10, 32, 30]], 0)
  assert.equal(look().state, 'unsupported')
})

test('check the full descent, including its back corners and the head at sill height', () => {
  const { put, look } = house()
  for (const box of [[-2, 34, 12, -1, 35, 13], [1, 53, 15, 2, 54, 16]]) {
    put([box], MAT.CONCRETE)
    assert.equal(look().state, 'blocked-landing')
    put([box], 0)
  }
  put([[-8, 32, 15, 8, 57, 16]], MAT.BRICK)
  assert.equal(look().state, 'blocked-landing', 'room is one cell too shallow')
})

test('do not reach through a canopy, away from the face, from the street or on a diagonal', () => {
  const { core, put, look } = house()
  assert.equal(look([x, FLOOR, hanging[2]]).state, 'unreachable')
  assert.equal(look([x, hanging[1], z]).state, 'unreachable')
  assert.equal(windowEntry(core, hanging, [0, 1]).state, 'unreachable')
  assert.equal(windowEntry(core, hanging, [0.6, -0.8]).state, 'unreachable')
  put([[-2, 38, 5, -1, 39, 6]], MAT.STEEL)
  assert.equal(look().state, 'blocked')
  put([[-2, 38, 5, -1, 39, 6]], 0)
  put([[-2, 55, 5, -1, 56, 6]], MAT.STEEL)
  assert.equal(look([x, FLOOR + 39, hanging[2]]).state, 'blocked', 'head still outside above the sill')
})

test('looking along +Z at the limit of hand reach and floor drop', () => {
  const { core, put } = course()
  put([[-8, 0, 10, 8, 60, 13]], MAT.BRICK)
  put([[-4, 45, 10, 4, 59, 13]], 0)
  put([[-8, 31, 6, 8, 32, 10]], MAT.WOOD)
  const look = (below = 0) => windowEntry(core, [x, FLOOR + 45 - HANGS.under - below, z - 13 - HANGS.out], [0, 1])
  assert.deepEqual(look(), {
    state: 'open', sill: [x, FLOOR + 45, z - 13], depth: 3, landing: [x, FLOOR + 32, z - 8],
  })
  assert.equal(look(0.1).state, 'unreachable')
  put([[-8, 31, 6, 8, 32, 10]], 0)
  put([[-8, 30, 6, 8, 31, 10]], MAT.WOOD)
  assert.equal(look().state, 'unsupported')
})

for (const side of [-1, 1]) test(`third storey, looking along ${side}X, flush pane and shallow sill`, () => {
  const { core, put } = course()
  const face = side * 10, wall = Math.min(face, face + side)
  put([[wall, 0, 10, wall + 1, 90, 30]], MAT.CONCRETE)
  put([[wall, 64, 16, wall + 1, 82, 24]], MAT.GLASS)
  put([[Math.min(face + side, face + side * 8), 60, 10, Math.max(face + side, face + side * 8), 62, 30]], MAT.WOOD)
  const feet: Vec3 = [x + face - side * HANGS.out, FLOOR + 45, z - 20]
  const look = () => windowEntry(core, feet, [side, 0])
  assert.equal(look().state, 'glass')
  put([[wall, 64, 16, wall + 1, 82, 24]], 0)
  assert.deepEqual(look(), {
    state: 'open', sill: [x + face, FLOOR + 64, z - 20], depth: 1, landing: [x + face + side * 3, FLOOR + 62, z - 20],
  })
  put([[wall + side * 2, 79, 19, wall + side * 2 + 1, 80, 20]], MAT.PLASTER)
  assert.equal(look().state, 'blocked-landing', '17 cells is too low to stand')
})
