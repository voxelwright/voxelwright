import assert from 'node:assert/strict'
import test from 'node:test'
import { FLOOR, RULED, START, course } from './course.mjs'
import { skinnedMiddle } from './skin.mjs'

// A shop window broken down to its sill: from the shop floor the sill is 5 cells up, 2 thick, with the sidewalk
// 2 or 3 over the shop floor behind it and a lintel over it (#2969). Heights are cells over the near floor.
const NEAR = 90, THICK = 2, WALL = 3
interface Sill { rise?: number; far?: number; over?: number; keys?: string[]; head?: boolean; takes?: unknown; own?: boolean; fps?: number }
interface Row { f: number; u: number; sill: number; lintel: number }
type Box = [number, number, number, number]

/** How deep the drawn skin is in each of the boxes `[f0, u0, f1, u1]`, by the shortest way out: every eighth vertex of it. */
function skinIn({ inst, anchor }: ReturnType<ReturnType<typeof course>['step']>, boxes: Box[]): number[] {
  const m = inst.outModel, deep = boxes.map(() => 0)
  for (let v = 0; v < inst.asset.vertexCount; v += 8) {
    const [x, y, z] = skinnedMiddle(inst.asset, inst.currJoints, [v])
    const f = START[1] - (anchor[2] + m[14] + m[2] * x + m[6] * y + m[10] * z), u = anchor[1] + m[13] + m[1] * x + m[5] * y + m[9] * z - FLOOR
    boxes.forEach(([f0, u0, f1, u1], i) => { deep[i] = Math.max(deep[i], Math.min(f - f0, f1 - f, u - u0, u1 - u)) })
  }
  return deep
}

/** Goes at the sill with those keys for four seconds. `f`: how far the feet are ahead of the start, `u`: over the near floor. */
function go({ rise = 5, far = 2, over = 16, keys = ['KeyW'], head = false, takes = true, own = false, fps = 60 }: Sill = {}) {
  const blocks = [[-60, 0, NEAR, 60, rise, NEAR + THICK]]
  if (far) blocks.push([-60, Math.min(far, 0) - 1, NEAR + THICK, 60, far, 300])
  if (over) blocks.push([-60, rise + over, NEAR, 60, 60, NEAR + WALL])
  // (Back out through it, they look into the shop and hold S.)
  const c = course({ blocks, floor: far < 0 ? NEAR + THICK : 700, takes, own, fps } as Parameters<typeof course>[0]), back = keys.includes('KeyS')
  c.step([])
  if (head) c.me.view = 'head'
  if (back) c.pose.yaw = Math.PI
  const rows: Row[] = [], did: string[] = []
  for (let i = 0; i < 4 * fps; i++) {
    const s = c.step(keys), at = c.me.feet?.at
    assert.ok(at, 'they are on their feet')
    if (s.take && s.take !== did.at(-1)) did.push(s.take)
    const f = START[1] - at[2], near = !s.hidden && takes === true && f > NEAR - 15 && f < NEAR + 18
    // (In the head view nobody is drawn, and moves drawn with a ruler pose nobody: there it is the feet and the chest alone.)
    const [sill, lintel] = near ? skinIn(s, [[NEAR, 0, NEAR + THICK, rise], [NEAR, rise + over, NEAR + WALL, 60]]) : [0, 0]
    rows.push({ f, u: at[1] - FLOOR, sill, lintel: over ? lintel : 0 })
  }
  return { rows, did, end: rows.at(-1)! }
}
/** Across it, on the far floor, with the chest between the sill and the lintel and the drawn body in neither. */
function across(what: string, { rows, did, end }: ReturnType<typeof go>, { rise = 5, far = 2, over = 16, takes = true }: Sill = {}, brush = 0.7) {
  // (A move drawn with a ruler is a rough one: its chest gets the slack kits/test/traverse.mjs gives it.)
  const slack = takes === true ? 0 : 0.6, beside = takes === true ? 0.4 : -0.6
  const said = `${what}: ${did.join(', ') || 'no move'}, ends ${end.f.toFixed(1)} ahead, ${end.u.toFixed(1)} up`
  assert.ok(end.f > NEAR + 20 && Math.abs(end.u - far) < 1.5, said)
  for (const { f, u } of rows) if (f > NEAR - beside && f < NEAR + WALL + beside) assert.ok(u + 11 >= rise - slack && u + 15 <= rise + over + slack, `${said}; chest in the wall at ${f.toFixed(1)}, ${u.toFixed(1)} up`)
  // (A trailing toe brushes the sill's top by half a cell, as it does over the same sill with a level floor behind it.)
  assert.ok(Math.max(...rows.map((r) => r.sill)) < brush, `${said}; ${Math.max(...rows.map((r) => r.sill)).toFixed(2)} into the sill`)
  assert.equal(Math.max(...rows.map((r) => r.lintel)), 0, `${said}; in the lintel`)
}

for (const far of [2, 3]) for (const [how, keys, head] of [['W', ['KeyW'], false], ['W in the head view', ['KeyW'], true], ['S in the head view', ['KeyS'], true]] as const)
  test(`out over a sill of 5 to a floor ${far} up, under a lintel, with ${how}`, () => {
    for (const own of [false, true]) for (const takes of [true, RULED]) {
      const r = go({ far, keys: [...keys], head, own, takes })
      across(`${how}, ${own ? 'shared' : 'alone'}, ${takes === true ? 'recorded' : 'ruled'}`, r, { far, takes })
      assert.deepEqual(r.did, ['vaultStep'])
    }
  })

test('the same at a sprint', () => {
  const r = go({ keys: ['KeyW', 'ShiftLeft'] })
  // (The hands are planted on it, fingers in: the same with a level floor behind it.)
  across('sprint', r, {}, 1)
  assert.equal(r.did.length, 1)
})

test('and back in: 3 up from the sidewalk and 5 down to the shop floor', () => {
  // (That is a step for the legs and no move. Walking feet go through a rise they take in their stride, so the skin is not held to the sill.)
  for (const [keys, head] of [[['KeyW'], false], [['KeyS'], true]] as const) across('in', go({ rise: 3, far: -2, keys: [...keys], head }), { rise: 3, far: -2 }, Infinity)
})

test('a sill that can be stood on is stepped up on, as before', () => {
  for (const over of [0, 18]) assert.deepEqual(go({ over }).did, ['mantleRun'], `${over || 'no'} lintel`)
})

test('a lintel too low to go under still stops them', () => {
  for (const over of [8, 10]) for (const keys of [['KeyW'], ['KeyW', 'ShiftLeft']]) {
    const r = go({ over, keys })
    assert.deepEqual(r.did, [], `${over} over the sill`)
    assert.ok(r.end.f < NEAR + THICK)
  }
})
