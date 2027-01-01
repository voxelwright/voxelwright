// Coming round to a wall in the air, before a heavy landing beside it (#2962), on the page's own mover and the built core: how far
// round the body is as its feet come down, when it turned, and that nothing but how it is held is any different.
import assert from 'node:assert/strict'
import type { TakeName, Takes } from '../../../engine/page/traverse.ts'
import { CHR_STATIC_FLOATS } from '../../../engine/page/character-format.ts'
import { course, RULED } from './course.mjs'
import { player as cast } from './cast.mjs'
import { limbRigFor } from '../../characters/character-ik.ts'

type Box = [number, number, number, number, number, number]
/** `faces`: which way the body itself does, whatever is drawn. */
interface Row { t: number; at: number[]; deg: number; faces: number; take: TakeName | null }
const player = cast!, MOVES = RULED as unknown as Takes, runs = course as unknown as (o: object) => ReturnType<typeof course>
const EDGE = 60, W = ['KeyW'], DEG = 180 / Math.PI
/** Walks off an edge `deep` cells over the street, onto `walls`. `keys`: what is held, `left` seconds before the feet are down. */
interface Fall { deep?: number; walls?: Box[]; fps?: number; keys?: (left: number) => string[]; slow?: number; takes?: Takes | true; each?: (c: ReturnType<typeof course>, r: ReturnType<ReturnType<typeof course>['step']>, left: number) => void; set?: (me: ReturnType<typeof course>['me']) => void; down?: number }

/** One fall. `down`: when its feet come down, if that is known from the same fall before. */
function fall({ deep = 90, walls = [], fps = 60, keys = () => [], slow, takes = MOVES, each, set, down = Infinity }: Fall) {
  const c = runs({ fps, floor: EDGE, takes, blocks: [[-110, -deep - 2, -60, 110, -deep, 190], ...walls] }), rows: Row[] = []
  let met = -1, over = Infinity, t = 0, was = 0
  for (let i = 0; i < 6 * fps && t < 5 && (met < 0 || t < rows[met].t + 1.2); i++) {
    const left = down - t, long = slow !== undefined && left <= slow && was > slow
    was = left
    const r = c.step(over === Infinity ? W : keys(left), [0, 0], long ? 0.1 : 1 / fps)
    if (!i) set?.(c.me)
    t += long ? 0.1 : 1 / fps
    if (over === Infinity && r.at[2] >= EDGE + 1) over = t
    const deg = (r.p as { yaw: number } | null)!.yaw * DEG
    rows.push({ t, at: [...r.at], deg: deg - Math.round(deg / 360) * 360, faces: c.me.feet!.yaw, take: r.take })
    if (met < 0 && over < Infinity && (r.take || (r.at[1] < 2 - deep && i && rows[i - 1].at[1] - r.at[1] < 0.3))) met = i
    each?.(c, r, left)
  }
  assert.ok(met > 0, 'it comes down')
  return { rows, met, down: rows[met].t, at: rows[met].at, take: rows[met].take, deg: rows[met].deg }
}
type Fallen = ReturnType<typeof fall>

/** A wall of steps that crosses the body's way `ahead` of `at`, `deg` from it, on its right or its left. */
function slanted(at: number[], deep: number, deg: number, side: 1 | -1, ahead = 5): Box[] {
  const out: Box[] = []
  for (let z = Math.ceil(at[2]) - 26; z < at[2] + 30; z++) {
    const x = Math.round((at[2] + ahead - z) * Math.tan(deg / DEG))
    if (x > 60 || x < -60) continue
    out.push(side > 0 ? [Math.round(at[0]) + x, -deep, z, 100, 40 - deep, z + 1] : [-100, -deep, z, Math.round(at[0]) - x, 40 - deep, z + 1])
  }
  return out
}
/** When it began to turn and when it was done, before its feet were down, and how fast it turned at most (degrees a second). */
function turning({ rows, met }: Fallen) {
  const turns = rows.map((r, i) => i && i <= met ? (r.deg - rows[i - 1].deg) / (r.t - rows[i - 1].t) : 0), moves = turns.flatMap((v, i) => Math.abs(v) > 1 ? [i] : [])
  return { from: moves.length ? rows[met].t - rows[moves[0] - 1].t : 0, to: moves.length ? rows[met].t - rows[moves.at(-1)!].t : 0, fast: Math.max(...turns.map(Math.abs)) }
}
const near = (v: number, to: number, by: number, what: string) => assert.ok(Math.abs(v - to) <= by, `${what}: ${v.toFixed(2)}, not ${to} (give or take ${by})`)
/** Its way down is that of a body with no such landing to get ready for. */
const sameWay = (a: Fallen, o: Fall, what: string) => {
  const b = fall({ ...o, takes: { ...MOVES, landHeavy: undefined } })
  assert.deepEqual(a.rows.slice(0, a.met).map((r) => r.at), b.rows.slice(0, a.met).map((r) => r.at), `${what}: falls the same way`)
}
/** The fastest it may turn: half of the most it turns, in half of the time, from rest and to rest (degrees a second). */
const FAST = 50 * 2 / 0.4 + 3

export function checkRoundToWall() {
  const deep = 90
  for (const fps of [30, 60, 120]) {
    const open = fall({ fps })
    assert.equal(open.take, 'landHeavy')
    assert.ok(open.rows.every((r) => r.deg === 0), 'in the open it does not turn')
    for (const side of [1, -1] as const) {
      const walls = slanted(open.at, deep, 35, side), r = fall({ fps, walls }), when = turning(r), what = `a wall on the ${side > 0 ? 'right' : 'left'} at ${fps} Hz`
      assert.equal(r.take, 'landHeavy')
      near(r.deg, -35 * side, 4, `${what}: along it`)
      near(when.from, 0.5, 0.05 + 1 / fps, `${what}: begins`)
      assert.ok(when.to >= 0.1 - 1.5 / fps && when.to < 0.25, `${what}: done ${when.to.toFixed(3)} s before`)
      assert.ok(when.fast < FAST, `${what}: ${when.fast.toFixed(0)} degrees a second`)
      assert.ok(r.rows.slice(r.met).every((row) => !row.take || Math.abs(row.deg - r.deg) < 1e-6), `${what}: never turns once it is down`)
      sameWay(r, { fps, walls }, what)
    }
  }
  const open = fall({}), walls = slanted(open.at, deep, 35, 1), down = open.down, free = fall({ walls })
  // Met square, it comes round as far as it ever does.
  const square = fall({ walls: [[-60, -deep, Math.round(open.at[2]) + 5, 60, 40 - deep, Math.round(open.at[2]) + 20]] })
  near(Math.abs(square.deg), 50, 0.5, 'a wall met square')
  assert.ok(square.rows.slice(0, square.met + 1).every((r) => Math.abs(r.deg) < 50.01), 'and never further')
  // In a corner each wall has the other where it would turn to: it does not.
  const corner = fall({ walls: [...walls, ...slanted(open.at, deep, 35, -1)] })
  assert.deepEqual([corner.take, corner.deg], ['landHeavy', 0], 'in a corner it stays as it is')
  assert.ok(Math.abs(free.deg) > 30, 'and with one wall of it gone it turns')
  // A fall that only just comes down hard.
  const low = fall({ deep: 27 }), short = fall({ deep: 27, walls: slanted(low.at, 27, 35, 1) })
  assert.equal(short.take, 'landHeavy')
  near(short.deg, -35, 4, 'a short fall')
  // And one that only just does not: there is no such landing to turn for.
  for (const deep of [24, 26]) {
    const soft = fall({ deep, walls: slanted(low.at, deep, 35, 1) })
    assert.deepEqual([soft.take, soft.deg], [null, 0], `a fall of ${deep} cells`)
  }
  // Asked for a way again a quarter of a second from the ground it rolls, straight on, and eases back from where it had got to.
  const pressed = fall({ walls, down, keys: (left) => left < 0.25 ? W : [] }), turned = pressed.rows.slice(0, pressed.met).reduce((a, r) => Math.min(a, r.deg), 0)
  assert.equal(pressed.take, 'dropRoll')
  assert.ok(turned < -10, `a key pressed: it had begun to turn (${turned.toFixed(1)})`)
  // (The wall ends the roll, and a sixth of a second later its legs take it round the wall: that turn is their own.)
  const rolls = pressed.rows.slice(0, pressed.met + 9)
  assert.ok(Math.max(...rolls.slice(1).map((r, i) => Math.abs(r.deg - rolls[i].deg) * 60)) < FAST, 'a key pressed: and is not snapped back')
  assert.ok(Math.abs(rolls.at(-1)!.deg) < Math.abs(pressed.deg) / 2)
  near(rolls.at(-1)!.at[0], pressed.at[0], 1e-6, 'a key pressed: goes straight on')
  // Let go of a third of a second from the ground, there is time for less.
  const released = fall({ walls, down, keys: (left) => left > 0.33 ? W : [] })
  assert.equal(released.take, 'landHeavy')
  assert.ok(released.deg < -8 && released.deg > -32, `a key let go of: ${released.deg.toFixed(1)}`)
  assert.ok(turning(released).fast < FAST && turning(released).to > 0.08)
  // One long frame on the way down.
  const slow = fall({ walls, down, slow: 0.35 })
  near(slow.deg, free.deg, 2, 'a frame of a tenth of a second')
  assert.ok(turning(slow).fast < FAST)
  // Aiming, or in the head, it faces where the player does. Not aiming, it turns.
  for (const [what, set] of [['aiming', (me) => { me.weapon = { strafe: true } }], ['down the sights', (me) => { me.scoped = true }]] as [string, NonNullable<Fall['set']>][]) {
    assert.ok(fall({ walls, set }).rows.every((r) => r.deg === 0 && Math.abs(r.faces) < 1e-9), what)
  }
  assert.ok(Math.abs(fall({ walls, set: (me) => { me.weapon = { strafe: false } } }).deg) > 30)
  drawnClear()
  console.log('  a heavy landing beside a wall: comes round to it in the air')
}

/** As the player's own figure is drawn, its head and its trunk are in no wall from before it is down until it is up again. */
function drawnClear() {
  const open = fall({ takes: true }), walls = slanted(open.at, 90, 35, 1), V = player.staticVertices
  const limbs = new Set<number>(), { nodes } = player, rig = limbRigFor(player)!, limb = [rig.armL, rig.armR, rig.legL, rig.legR].map((l) => l![0])
  nodes.forEach((_, n) => { for (let q = n; q >= 0; q = nodes[q].parent) if (limb.includes(q)) limbs.add(n) })
  const body: number[] = []
  for (let v = 0; v < player.vertexCount; v += 5) { let most = v * 4; for (let k = most; k < v * 4 + 4; k++) if (player.skinWeights[k] > player.skinWeights[most]) most = k; if (!limbs.has(player.jointNodes[player.skinJoints[most]])) body.push(v) }
  let deepest = 0, up = -0.3
  fall({ takes: true, walls, down: open.down, each(c, r, left) {
    if (c.me.climbing) up = left - 0.3
    if (left > 0.3 || left < up) return
    const J = r.inst.currJoints, m = r.inst.model
    for (const v of body) {
      const o = v * CHR_STATIC_FLOATS, q = [0, 0, 0]
      let all = 0
      for (let k = v * 4; k < v * 4 + 4; k++) { const j = player.skinJoints[k] * 16, w = player.skinWeights[k]; if (!w) continue; all += w; for (let a = 0; a < 3; a++) q[a] += w * (J[j + a] * V[o] + J[j + 4 + a] * V[o + 1] + J[j + 8 + a] * V[o + 2] + J[j + 12 + a]) }
      const at = (a: number) => m[12 + a] + (m[a] * q[0] + m[4 + a] * q[1] + m[8 + a] * q[2]) / all
      const x = at(0), y = at(1), z = -at(2)
      for (const [x0, y0, z0, x1, y1] of walls) if (z > z0 && z < z0 + 1 && y > y0 && y < y1 && x > x0 && x < x1) deepest = Math.max(deepest, Math.min(x - x0, x1 - x))
    }
  } })
  assert.ok(deepest < 0.3, `its head and trunk are ${(deepest * 10).toFixed(1)} cm in the wall`)
}
