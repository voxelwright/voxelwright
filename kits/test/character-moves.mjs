// The moves over a street as they are drawn (#2498): the player's own figure, its real recordings and the real motion set,
// run by the keys over blocks. Where the skin is, not where the body says it is: a slide was drawn a metre over the road
// for a day while every check of the body's way passed.
//   node kits/test/character-moves.mjs          (needs the built core)
import assert from 'node:assert/strict'
import { file, player } from './motion/cast.mjs'
import { START, FLOOR, course } from './motion/course.mjs'
import { sampleClipPose } from '../characters/character-anim.ts'
import { takesOf } from '../characters/character-takes.ts'
import { wearMotion } from '../characters/motion-match.ts'
import { parseMotionSet } from '../characters/motion-set.ts'

const asset = wearMotion(player, parseMotionSet(file('sf/characters/player.mot')), sampleClipPose)
// (One is measured each time it is asked, as in play.)
for (let i = 0; i < 24; i++) takesOf(asset)

const V = asset.staticVertices, SOME = Array.from({ length: Math.floor(asset.vertexCount / 6) }, (_, i) => i * 6)
/** Every sixth vertex of the drawn figure, in cells from the start: aside, up, ahead. */
function skin(r) {
  const J = r.inst.currJoints, m = r.inst.model
  return SOME.map((v) => {
    const x = V[v * 12], y = V[v * 12 + 1], z = V[v * 12 + 2]; let X = 0, Y = 0, Z = 0, S = 0
    for (let k = v * 4; k < v * 4 + 4; k++) {
      const j = asset.skinJoints[k] * 16, w = asset.skinWeights[k]; if (!w) continue
      S += w; X += w * (J[j] * x + J[j + 4] * y + J[j + 8] * z + J[j + 12]); Y += w * (J[j + 1] * x + J[j + 5] * y + J[j + 9] * z + J[j + 13]); Z += w * (J[j + 2] * x + J[j + 6] * y + J[j + 10] * z + J[j + 14])
    }
    X /= S; Y /= S; Z /= S
    return [m[0] * X + m[4] * Y + m[8] * Z + m[12], m[1] * X + m[5] * Y + m[9] * Z + m[13], -(m[2] * X + m[6] * Y + m[10] * Z + m[14])]
  })
}

const RUN = ['KeyW', 'ShiftLeft']
/** Runs `keys(last, t)` over `blocks` and gives, for each frame, the least height of the skin over what is under it and the hips' own. */
function run({ seconds, keys, blocks = [], floor = 700 }) {
  const c = course({ asset, blocks, floor }), rows = []
  let last = { at: [0, 0, 0], take: null }
  const under = ([x, y, z]) => Math.max(z <= floor ? 0 : -Infinity, ...blocks.filter((b) => x >= b[0] && x <= b[3] && z >= b[2] && z <= b[5] && b[4] <= y + 4).map((b) => b[4]))
  for (let i = 0; i < seconds * 60; i++) {
    last = c.step(keys(last, i / 60))
    const pts = skin(last), hips = last.joints.hips
    rows.push({ t: i / 60, take: last.take, clip: last.pose.activeClipName, at: last.at, y: hips[1], low: Math.min(...pts.map((p) => p[1] - under(p))), hips: hips[1] - FLOOR - under([hips[0] - START[0], hips[1] - FLOOR, START[1] - hips[2]]) })
  }
  return rows
}
const of = (rows, take) => rows.filter((r) => r.take === take)
const say = (name, rows) => rows.length ? `${name}: ${rows.length} frames, skin ${Math.min(...rows.map((r) => r.low)).toFixed(1)}..${Math.max(...rows.map((r) => r.low)).toFixed(1)}, hips ${Math.min(...rows.map((r) => r.hips)).toFixed(1)}..${Math.max(...rows.map((r) => r.hips)).toFixed(1)} cells over the ground` : `${name}: none`

let checks = 0
const ok = (what, holds, said) => { assert.ok(holds, `${what}: ${said}`); checks++; console.log(`ok   ${what} (${said})`) }

/** A move that keeps to the ground is on it, all through. */
function grounded(what, rows, low) {
  const said = say(what, rows)
  ok(`${what} is drawn`, rows.length > 20, said)
  // Skin over the ground: a running step lifts a cell. Its feet are felt up to three cells before they are down.
  ok(`${what} is on the ground`, Math.max(...rows.slice(3).map((r) => r.low)) < 1.6 && Math.min(...rows.map((r) => r.low)) > -0.5, said)
  ok(`${what} is low`, Math.min(...rows.map((r) => r.hips)) < low, said)
}

const slid = run({ seconds: 4, keys: (s, t) => t > 1.2 && t < 1.9 ? [...RUN, 'KeyC'] : RUN })
grounded('slide', of(slid, 'slide'), 4)
const held = run({ seconds: 4.5, keys: (s, t) => t > 1.2 && t < 3 ? [...RUN, 'KeyC'] : RUN })
grounded('slide held', of(held, 'slide'), 4)
const rolled = run({ seconds: 3.6, floor: 100, blocks: [[-60, -44, 100, 60, -40, 400]], keys: () => RUN })
grounded('roll', of(rolled, 'dropRoll'), 6)
const heavy = run({ seconds: 4, floor: 60, blocks: [[-60, -44, 60, 60, -40, 400]], keys: (s) => s.at[2] < 62 ? ['KeyW'] : [] })
grounded('heavy landing', of(heavy, 'landHeavy'), 6)

// Into and out of every one the body goes on without a jump: the hips as drawn, a frame apart. (A fall is 1.5 cells a frame, and the legs give under it.)
for (const [what, rows] of Object.entries({ slide: slid, 'slide held': held, roll: rolled, 'heavy landing': heavy })) {
  const from = rows.findIndex((r) => ['slide', 'dropRoll', 'landHeavy'].includes(r.take)) - 2, steps = rows.slice(from + 1).map((r, i) => Math.abs(r.y - rows[from + i].y)), most = Math.max(...steps)
  ok(`${what}: the hips never jump`, most < 2.6, `${most.toFixed(2)} cells in a frame at ${rows[from + 1 + steps.indexOf(most)].t.toFixed(2)} s`)
}
console.log(`character-moves: ${checks} checks passed`)
