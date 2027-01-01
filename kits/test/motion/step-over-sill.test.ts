import assert from 'node:assert/strict'
import test from 'node:test'
import { FLOOR, RULED, START, course } from './course.mjs'
import { farFloor, goOver } from './far-floors.ts'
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

/** Goes at whatever stands there for four seconds, Space held only near it, `yaw` off from square, and every key let go as a move begins
 * if it is to. `downs`: where each move over it left the body, and on what. */
function at(blocks: number[][], floor: number, keys: string[], { yaw = 0, head = false, lets = false } = {}) {
  const c = course({ blocks, floor } as Parameters<typeof course>[0]), did: string[] = [], downs: { f: number; u: number }[] = []
  let was: string | null = null, f = 0, low = 0
  c.step([])
  if (head) c.me.view = 'head'
  c.pose.yaw = yaw
  for (let i = 0; i < 240; i++) {
    const s = c.step(lets && did.length ? [] : f > NEAR - 20 && f < NEAR + 6 ? keys : keys.filter((k) => k !== 'Space'))
    f = s.at[2]; low = Math.min(low, s.at[1])
    if (s.take && s.take !== did.at(-1)) did.push(s.take)
    if (was && !s.take) downs.push({ f, u: s.at[1] })
    was = s.take
  }
  return { did, downs, f, low }
}
const PACES = [['KeyW'], ['KeyW', 'ShiftLeft']]
const wall = (y: number, to = NEAR + WALL) => [-60, y, NEAR, 60, 70, to]

// Nobody is taken over an edge with no floor behind it that they did not ask to go over: these stopped them, and still do.
for (const [what, blocks, floor] of [
  ...[5, 6, 7].flatMap((rise) => [
    ['under a canopy of 14', [wall(rise + 14, NEAR + 10)]], ['under a canopy of 16', [wall(rise + 16, NEAR + 10)]],
    ['between door jambs', [[-60, rise + 12, NEAR - 1, -1, rise + 20, NEAR + 5], [2, rise + 12, NEAR - 1, 60, rise + 20, NEAR + 5]]],
  ].map(([where, over]) => [`a storey behind a ledge of ${rise} whose outer edge is 2 lower, ${where}`, [[-60, 0, NEAR, 60, rise, NEAR + 8], [-60, 0, NEAR + 8, 60, rise - 2, NEAR + 10], [-60, -36, NEAR + 10, 60, -35, 300], ...over as number[][]], NEAR + 10])),
  ...[-15, -25, -40].map((pit) => [`a pit at ${pit} behind a lip`, [[-60, 0, NEAR, 60, 5, NEAR + 8], [-60, 0, NEAR + 8, 60, 3, NEAR + 10], [-60, pit - 1, NEAR + 10, 60, pit, 300], wall(19, NEAR + 10)], NEAR + 10]),
  ['a steep drop behind a parapet', [[-60, 0, NEAR, 60, 5, NEAR + 2], ...Array.from({ length: 12 }, (_, i) => [-60, -40, NEAR + 2 + i, 60, 2 - i * 3, NEAR + 3 + i]), wall(20)], NEAR + 2],
  ['a ramp of 1 in 2', [...Array.from({ length: 12 }, (_, i) => [-60, -10, NEAR + i * 2, 60, 6 - i, NEAR + 2 + i * 2]), wall(21, NEAR + 4)], NEAR],
  // (A floor at 12 in, and a dip before something as high as the edge itself: one block of 12, too deep to go over.)
  ['a block 12 deep with a dip in it', [[-60, 0, NEAR, 60, 5, NEAR + 9], [-60, 0, NEAR + 9, 60, 3, NEAR + 10], [-60, 0, NEAR + 10, 60, 5, NEAR + 12], wall(21, NEAR + 9)], 700],
] as [string, number[][], number][]) test(`not over ${what}`, () => {
  // (A ledge of 7 at a sprint is a hip slide by the first look at it, and off the edge, sill or no sill.)
  for (const keys of what.includes('ledge of 7') ? [PACES[0]] : PACES) {
    const r = at(blocks, floor, keys)
    assert.deepEqual(r.did, [], keys.join('+'))
    assert.ok(r.f < NEAR + 2 && r.low > -2, `${keys.join('+')}: at ${r.f.toFixed(1)}, as low as ${r.low.toFixed(1)}`)
  }
})

test('onto a far floor with an end to it only where they come down on it', () => {
  let over = 0
  for (const width of [8, 10, 12, 14, 16, 20, 24, 28, 34, 40, 50]) for (const lintel of [14, 16]) for (const keys of PACES) {
    const r = at([[-60, 0, NEAR, 60, 5, NEAR + THICK], [-60, 0, NEAR + THICK, 60, 2, NEAR + THICK + width], wall(5 + lintel)], NEAR + THICK, keys), what = `${width} wide, lintel ${lintel}, ${keys.join('+')}: ${r.did}`
    if (!r.did.length) { assert.ok(r.f < NEAR + 2, what); continue }
    over++
    const down = r.downs[0]
    assert.ok(down.f < NEAR + THICK + width && Math.abs(down.u - 2) < 1, `${what}, down at ${down.f.toFixed(1)}, ${down.u.toFixed(1)} up`)
  }
  assert.ok(over >= 10, `wide enough, they do go over (${over})`)
})

test('room over the sill is counted with what a raised far floor lifts them by', () => {
  for (const over of [11, 12]) for (const keys of PACES) {
    const blocks = [[-60, 0, NEAR, 60, 5, NEAR + THICK], [-60, 0, NEAR + THICK, 60, 2, 400], wall(5 + over)]
    assert.deepEqual(at(blocks, 700, keys).did, [], `${over}, ${keys.join('+')}`)
    const space = at(blocks, 700, [...keys, 'Space'])
    assert.equal(space.did[0], 'ledgeHang', `${over}, ${keys.join('+')} and Space: up by the lintel, as from any wall, and no vault begun (${space.did})`)
  }
})

test('a sill with trim on it that comes down to the far floor in steps', () => {
  // (As the page has the shop's: 6 up, a step at 4, and the sidewalk at 2.)
  for (const keys of PACES) {
    const r = at([[-60, 0, NEAR, 60, 6, NEAR + THICK], [-60, 0, NEAR + THICK, 60, 4, NEAR + WALL], [-60, 0, NEAR + WALL, 60, 2, 400], wall(20)], 700, keys)
    assert.equal(r.did.length, 1)
    assert.ok(r.f > NEAR + 20 && Math.abs(r.downs[0].u - 2) < 1, `${r.did}, ends at ${r.f.toFixed(1)}`)
  }
})

// Behind the sill, from its far side: what the body comes down on is floor under all of it, wherever that is. (A kong
// has its feet 4 under the floor for a moment; off an end it is 35 down.)
const SILL = [-400, 0, NEAR, 400, 5, NEAR + THICK], PIT = [-400, -36, NEAR + THICK, 400, -35, 400], BACK = NEAR + THICK
const behind = (...far: number[][]) => [SILL, [-400, 21, NEAR, 400, 70, NEAR + WALL], PIT, ...far]

test('at a slant onto a far floor that ends at an angle: never off it', () => {
  // (Keys let go as the move begins: whatever happens after that is the move's doing.)
  let over = 0
  for (const yaw of [0, 0.25, -0.25, 0.55, -0.55]) for (const slope of [-1.5, -0.7, 0.7, 1.5]) for (const long of [12, 20, 36]) for (const keys of PACES) {
    // (A floor that ends within a wall's thickness the way they go is read as one with the sill, as it was before sills were.)
    const ends = 1 - slope * Math.tan(yaw)
    if (ends > 0 && long / ends < 11) continue
    const hit = Math.round(NEAR * Math.tan(yaw)), far: number[][] = []
    for (let x = hit - 45; x < hit + 45; x++) { const n = Math.min(60, Math.round(long + (x + 0.5 - hit) * slope)); if (n > 0) far.push([x, 0, BACK, x + 1, 2, BACK + n]) }
    const r = at(behind(...far), BACK, keys, { yaw, head: long === 12, lets: true })
    assert.ok(r.low > -8, `${yaw} off square, ${long} long, its end ${slope} in 1, ${keys.join('+')}: ${r.did}, as low as ${r.low.toFixed(1)}`)
    if (r.did.length) over++
  }
  assert.ok(over >= 15, `where there is floor enough they do go over (${over})`)
})

test('not onto a beam narrower than the body', () => {
  for (const [from, to] of [[0, 1], [-1, 0], [-1, 1], [-2, 1], [0, 2]]) for (const keys of PACES) for (const lets of [true, false]) {
    const r = at(behind([from, 0, BACK, to, 2, BACK + 100]), BACK, keys, { lets })
    assert.deepEqual(r.did, [], `${from} to ${to}, ${keys.join('+')}`)
    assert.ok(r.low > -8)
  }
  for (const keys of PACES) assert.equal(at(behind([-4, 0, BACK, 4, 2, BACK + 100]), BACK, keys, { lets: true }).did.length, 1, 'onto one of 8 they go')
})

test('onto a step up where they come down: on top of it, not in it', () => {
  for (const step of [2, 4, 6, 8]) for (const keys of PACES) for (const lets of [true, false]) {
    const r = at(behind([-90, 0, BACK, 90, 2, BACK + step], [-90, 0, BACK + step, 90, 4, 400]), BACK, keys, { lets }), what = `${step} behind it, ${keys.join('+')}: ${r.did}`
    assert.equal(r.did.length, 1, what)
    const { f, u } = r.downs[0]
    assert.ok(u > (f > BACK + step - 1 ? 4 : 2) - 0.5, `${what}, down at ${f.toFixed(1)}, ${u.toFixed(1)} up`)
  }
})

test('out onto a street of 1 in 3, up or down it, and by a kerb', () => {
  const street = (way: number) => Array.from({ length: 50 }, (_, i) => [-90, -40, BACK + i * 3, 90, 2 + way * i, BACK + i * 3 + 3])
  const kerb = (after: number) => [[-90, -5, BACK, 90, 2, BACK + after], [-90, -5, BACK + after, 90, 0, 400]]
  for (const [what, far] of [['down', street(-1)], ['up', street(1)], ...[2, 4, 6, 8, 12].map((n) => [`a kerb ${n} out`, kerb(n)])] as [string, number[][]][]) for (const keys of PACES) for (const head of [false, true]) {
    const r = at(behind(...far), BACK, keys, { head })
    assert.equal(r.did.length, 1, `${what}, ${keys.join('+')}: ${r.did}`)
    assert.ok(r.f > NEAR + 20, `${what}, ${keys.join('+')}: ends at ${r.f.toFixed(1)}`)
  }
})

test('at a sprint only onto as much floor as they run on over', () => {
  // (Let go as they come down, a sprinter goes on for 12 more: also one slowed by the wall, who leaves it at the recording's pace.)
  for (const long of [10, 13, 17, 20]) for (const yaw of [0, Math.PI / 6]) for (const fps of [30, 60]) for (const head of [false, true]) {
    const c = course({ blocks: behind([-400, 0, BACK, 400, 2, BACK + long]), floor: BACK, fps } as Parameters<typeof course>[0])
    c.step([])
    if (head) c.me.view = 'head'
    c.pose.yaw = yaw
    let was: string | null = null, down = false
    for (let i = 0; i < 4 * fps; i++) {
      const s = c.step(down ? [] : PACES[1])
      down ||= !!was && !s.take
      was = s.take
      assert.ok(s.at[1] > -8, `${long} long, at ${fps} fps, ${yaw.toFixed(1)} off square: off its end`)
    }
  }
})

test('not onto a floor with a slot in it that a foot would go down', () => {
  // (Come down astride a slot as narrow as a cell, they sink into it, slide on with no key held and go off the end of the floor. The core does
  // so to who runs along one as well: here they are only not sent onto it.)
  for (const wide of [1, 2]) for (let x = -2; x + wide <= 2; x++) for (const keys of PACES) for (const head of [false, true]) {
    const r = at(behind([-60, 0, BACK, x, 2, BACK + 148], [x + wide, 0, BACK, 60, 2, BACK + 148]), BACK, keys, { head, lets: true })
    assert.deepEqual(r.did, [], `${wide} wide at ${x}, ${keys.join('+')}${head ? ', head view' : ''}: ends ${r.f.toFixed(0)} ahead, as low as ${r.low.toFixed(0)}`)
  }
})

test('not off a lip behind a dip, which is no wall to who runs over the dip', () => {
  // (Ten cells on, a dip of 2 or 4 with a lip 3 or 1 over the floor behind it, 2 deep, and then nothing. From the bottom of the dip the lip is too
  // high for the legs, and ended the look before the pit. A sprinter who lets go as they land goes over both.)
  const dips: [string, (from: number) => number[][]][] = [
    ['a dip of 1 cell, a lip at 5', (from) => [[-90, -2, from, 90, 0, from + 1], [-90, 0, from + 1, 90, 5, from + 3]]],
    ['a dip of 2 cells, a lip at 3', (from) => [[-90, -3, from, 90, 0, from + 1], [-90, -3, from + 1, 90, -2, from + 2], [-90, -3, from + 2, 90, 3, from + 4]]],
  ]
  for (const [what, dip] of dips) for (const long of [10, 12, 14]) for (const keys of PACES) for (const head of [false, true]) {
    const r = at(behind([-90, 0, BACK, 90, 2, BACK + long], ...dip(BACK + long)), BACK, keys, { head, lets: false })
    assert.deepEqual(r.did, [], `${what}, ${long} on, ${keys.join('+')}${head ? ', head view' : ''}: as low as ${r.low.toFixed(0)}`)
  }
  // (And floors out of a seed that a dip or its lip decides, or that nobody went out onto before. 110402 fell.)
  for (const seed of [110023, 110035, 110055, 110088, 110121, 110163, 110164, 110167, 110185, 110201, 110209, 110223, 110241, 110247, 110253, 110255, 110271, 110273, 110293, 110312, 110322, 110338, 110343, 110363, 110374, 110375, 110402]) {
    const r = goOver(farFloor(seed, 0, 'dips'))
    assert.ok(!r.fell, `seed ${seed}: ${r.take}, as low as ${r.low.toFixed(1)}`)
  }
})

test('not under a roof over where a street down ends, which is no wall to who is far below it, nor a floor', () => {
  // (As high over the landing as the legs reach, and by the end of the street 10 over the feet and more. Taken for a wall, or for the floor, it
  // ended the look before the pit.)
  const street = (long: number) => Array.from({ length: Math.ceil(long / 3) }, (_, i) => [-90, -40, BACK + i * 3, 90, 2 - i, BACK + Math.min(long, (i + 1) * 3)])
  for (const [low, high] of [[5, 6], [4, 5], [6, 10]]) for (const long of [32, 36, 40]) for (const keys of PACES) for (const head of [false, true]) {
    const how = `${low} to ${high} up, ${long} on, ${keys.join('+')}${head ? ', head view' : ''}`, roof = [-90, low, BACK + long, 90, high, BACK + long + 30]
    const r = at(behind(...street(long), roof), BACK, keys, { head, lets: true })
    assert.deepEqual(r.did, [], `${how}: as low as ${r.low.toFixed(0)}`)
    assert.equal(at(behind(...street(150), roof), BACK, keys, { head, lets: true }).did.length, 1, `${how}: where the street goes on under it, they go`)
  }
  // (Floors out of a seed that they went out onto for a roof over the end of them, and for nothing else.)
  for (const seed of [130134, 130143, 130153, 130162, 130258, 130292, 130303, 130306, 130307, 130352, 130370, 130390, 130485, 130501, 130503, 130532, 130538, 130580, 130590, 130612, 130639, 130688, 130693]) assert.equal(goOver(farFloor(seed, 12, 'roofs')).take, null, `seed ${seed}`)
})

test('a flat floor that ends is long enough from 29 cells on, and not before', () => {
  // (This holds the allowance for the run-on where it is, `FOOTING.runs`: 260 for 220 takes 25. None was found to fall with that: the 4 cells between are
  // to spare for a page or a physics worker that is late. With 300 they fall, at 20 frames a second.)
  for (const keys of PACES) for (const head of [false, true]) for (const [long, goes] of [[25, 0], [28, 0], [29, 1], [32, 1]]) {
    assert.equal(at(behind([-90, 0, BACK, 90, 2, BACK + long]), BACK, keys, { head, lets: true }).did.length, goes, `${long} long, ${keys.join('+')}${head ? ', head view' : ''}`)
  }
})

test('nor off a street down that ends, in the air for longer than level floor would carry them', () => {
  // (Without what it adds for that, a sprint goes off the ends of these at 20 and at 60 frames a second.)
  for (const [flat, long] of [[0, 30], [0, 36], [0, 40], [8, 38], [8, 42]]) for (const fps of [20, 60]) {
    const street = Array.from({ length: Math.ceil((long - flat) / 3) }, (_, i) => [-90, -35, BACK + flat + i * 3, 90, (flat ? 1 : 2) - i, BACK + Math.min(long, flat + (i + 1) * 3)])
    const c = course({ blocks: behind(...(flat ? [[-90, -35, BACK, 90, 2, BACK + flat]] : []), ...street), floor: BACK, fps } as Parameters<typeof course>[0])
    c.step([])
    c.me.view = 'head'
    let was: string | null = null, down = false
    for (let i = 0; i < 4 * fps; i++) {
      const s = c.step(down ? [] : PACES[1])
      down ||= !!was && !s.take
      was = s.take
      assert.ok(s.at[1] > -17, `${flat} flat, ${long} long, at ${fps} fps: off its end`)
    }
  }
})

test('nor sunk into one beside a parked car, where three lanes are looked at and not five', () => {
  // (The middle one is under the body. A slot to the side of that is not seen, and holds nobody.)
  let over = 0
  for (const wide of [1, 2]) for (let x = -3; x <= 2; x++) for (const keys of PACES) for (const head of [false, true]) {
    const c = course({ blocks: behind([-60, 0, BACK, x, 2, BACK + 148], [x + wide, 0, BACK, 60, 2, BACK + 148]), floor: BACK, cars: () => [{ rows: FLATBED, at: [60, 0, 60], heading: 0, vel: 0 }] } as unknown as Parameters<typeof course>[0])
    c.step([])
    if (head) c.me.view = 'head'
    let low = 9, went = false, down = false
    for (let i = 0; i < 300; i++) { const s = c.step(went ? [] : keys); went ||= !!s.take; if (went && !s.take) { down = true; low = Math.min(low, s.at[1]) } }
    if (down) over++
    assert.ok(low > 1, `${wide} wide at ${x}, ${keys.join('+')}${head ? ', head view' : ''}: as low as ${low.toFixed(1)}`)
  }
  assert.ok(over > 0, 'some are gone over')
})

test('nor over any floor with slots in it, made of any pieces', () => {
  // (At 90457 a look at three lanes missed the one they came down astride.)
  for (const seed of [90457, ...Array.from({ length: 24 }, (_, i) => 90000 + i)]) {
    const r = goOver(farFloor(seed, 32, 'slots'))
    assert.ok(!r.fell || r.take === null, `seed ${seed}: ${r.take}, down at ${r.down?.map((v) => v.toFixed(1))}, as low as ${r.low.toFixed(1)}`)
  }
})

test('any floor behind it, made of any pieces, is gone out onto or not, and never fallen off', () => {
  // (Seeds at which nobody goes over anything by the first look at it. 309 to 960 of them fell: a drop too high to be walked down, which is
  // flown off, and a cliff behind a slope down and a step up.)
  const seeds = [
  0, 2, 6, 8, 9, 11, 12, 13, 14, 15, 16, 24, 26, 29, 30, 31, 33, 34, 37, 38, 40, 41, 42, 43, 44, 45, 47, 49, 50, 51, 52, 53, 54, 56, 57, 58, 59, 60,
  61, 62, 65, 68, 72, 73, 74, 76, 77, 81, 84, 86, 88, 89, 92, 93, 98, 99, 103, 104, 105, 106, 109, 111, 112, 113, 115, 116, 117, 118, 121, 123, 124,
  125, 126, 127, 128, 130, 131, 136, 137, 139, 143, 147, 150, 152, 153, 156, 161, 162, 165, 168, 170, 171, 175, 176, 178, 180, 181, 183, 184, 185,
  186, 189, 190, 192, 193, 205, 210, 241, 247, 255, 257, 259, 260, 273, 278, 303, 304, 307, 309, 322, 332, 355, 372, 394, 401, 406, 410, 413, 418,
  422, 425, 436, 445, 450, 456, 464, 465, 478, 485, 501, 510, 524, 529, 548, 554, 561, 568, 575, 595, 612, 616, 628, 630, 659, 960,
  ]
  let over = 0
  for (const seed of seeds) {
    const r = goOver(farFloor(seed, 12))
    assert.ok(!r.fell, `seed ${seed}: ${r.take}, down at ${r.down?.map((v) => v.toFixed(1))}, as low as ${r.low.toFixed(1)}`)
    if (r.over) over++
  }
  assert.ok(over >= 40, `floors that are long enough are gone out onto (${over})`)
})

test('nor off a flat floor, or one that rises a little, in a page of 20 frames a second', () => {
  // (There they come to a stand up to 3 cells further on.)
  for (const [seed, long] of [[4176, 12], [19844, 0]]) assert.ok(!goOver(farFloor(seed, long)).fell, `seed ${seed}`)
})

test('a known limit: carried sideways along a steep slope met at an angle, and off the side of it', () => {
  // (Seed 7471, 1 of 21,000 floors. They land on a floor 3 up, run on into a slope of 2 up a cell that is turned by more than 45 degrees,
  // slide 10 cells aside along it and go down whatever is there, here a pit 19 lower. Only what is ahead of them is looked at, 2 to each side.
  // Mended, this fails: then it is a floor like any other, and belongs with the seeds above.)
  const r = goOver(farFloor(7471, 12))
  assert.equal(r.take, 'vaultStep')
  assert.ok(Math.abs(r.down![1] - 3) < 0.5 && r.fell, `down at ${r.down![1]}, as low as ${r.low.toFixed(1)}`)
})

test('not off the end of a floor behind a step up, nor down stairs steeper than a street', () => {
  const ends: [string, number[][]][] = [9, 11, 13, 17, 19, 21].map((n) => [`a step up of 3 after ${n}, 2 deep`, [[-90, 0, BACK, 90, 3, BACK + n], [-90, 0, BACK + n, 90, 6, BACK + n + 2]]])
  ends.push(...[12, 15].map((n): [string, number[][]] => [`1 in 3 up for ${n}`, Array.from({ length: n }, (_, i) => [-90, -2, BACK + i, 90, 3 + Math.floor(i / 3), BACK + 1 + i])]))
  for (const each of [2, 3, 4]) for (const n of [9, 11, 17, 19]) ends.push([`${each} down a cell after ${n}`, [[-90, 0, BACK, 90, 2, BACK + n], ...Array.from({ length: Math.floor(36 / each) }, (_, i) => [-90, -36, BACK + n + i, 90, 2 - (i + 1) * each, BACK + n + i + 1])]])
  for (const [what, far] of ends) for (const keys of PACES) for (const lets of [0, 1]) {
    const r = goOver({ seed: 0, blocks: behind(...far), near: NEAR, yaw: 0, fps: 60, head: false, run: keys.length > 1, stick: 0, lets })
    assert.ok(!r.fell, `${what}, ${keys.join('+')}: ${r.take}, as low as ${r.low.toFixed(1)}`)
  }
})

test('not where there is no room to stand where they come down', () => {
  // (Over the one side of them alone: nothing is in the way of going over, but for that.)
  const floor = [-90, 0, BACK, 90, 2, 400]
  for (const keys of PACES) {
    assert.deepEqual(at(behind(floor, [2, 14, BACK + 6, 60, 30, 400]), 700, keys).did, [], keys.join('+'))
    assert.equal(at(behind(floor, [5, 14, BACK + 6, 60, 30, 400]), 700, keys).did.length, 1, 'beside it there is')
  }
})

/** As much of a car as the feet know: 10 high, 88 long, 24 wide. */
const FLATBED = Float32Array.from(Array.from({ length: 10 }, () => [-44, 44, -12, 12]).flat())
test('a car behind the sill is no floor: it may go', () => {
  // (A flat one as long as the whole way they run on, its top as high as a sidewalk, over a drop.)
  for (const keys of PACES) for (const car of [true, false]) {
    const c = course({ blocks: behind(...(car ? [] : [[-90, 0, BACK, 90, 2, BACK + 300]])), floor: BACK, cars: () => [{ rows: FLATBED, at: [0, -8, car ? BACK + 44 : 900], heading: 0, vel: 0 }] } as unknown as Parameters<typeof course>[0]), did: string[] = []
    for (let i = 0; i < 240; i++) { const s = c.step(keys); if (s.take && s.take !== did.at(-1)) did.push(s.take) }
    assert.equal(did.length, car ? 0 : 1, `${keys.join('+')}, ${car ? 'a car' : 'floor'}: ${did}`)
  }
})
