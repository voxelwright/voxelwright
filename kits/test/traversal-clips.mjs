// #2498. Holds the table of the ways over, onto and off things (kits/characters/traversal-clips.ts) to the takes in the
// shipped donor pack. Every number is measured again here from the packed clip on the Style C rig, with the engine's own
// sampling and nothing laid over it, and compared with the row. `--print` writes the measured rows out, for the table.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseCharacterPack } from '../../engine/page/character-format.ts'
import { sampleClipPose } from '../characters/character-anim.ts'
import { BORROWED_CLIPS } from '../characters/character-borrow.ts'
import { forwardKinematics } from '../characters/character-ik.ts'
import { TRAVERSAL_CLIPS } from '../characters/traversal-clips.ts'

const FPS = 60
const pack = parseCharacterPack(new Uint8Array(readFileSync(new URL('../../engine/sf/characters/style-c.chr', import.meta.url))).buffer)
const JOINTS = ['Hips', 'Spine2', 'Head', ...['Left', 'Right'].flatMap((s) => ['Arm', 'ForeArm', 'Hand', 'UpLeg', 'Leg', 'Foot', 'ToeBase'].map((j) => s + j))]
const NODE = Object.fromEntries(JOINTS.map((j) => [j, pack.nodes.findIndex((n) => n.name === `mixamorig${j}`)]))
const round = (v, k = 100) => Math.round(v * k) / k

/** Every joint 60 times a second, in metres: [left, up, forward], from over the point where the hips start. */
export function track(clip) {
  const n = pack.nodes.length, t = new Float32Array(n * 3), r = new Float32Array(n * 4), s = new Float32Array(n * 3), wm = new Float32Array(n * 16)
  const J = Object.fromEntries(JOINTS.map((j) => [j, []])), frames = Math.round(clip.duration * FPS)
  let ox = 0, oz = 0
  for (let f = 0; f <= frames; f++) {
    sampleClipPose(pack, clip, Math.min(f / FPS, clip.duration), t, r, s)
    forwardKinematics(pack, t, r, s, wm)
    const at = (j) => [0, 1, 2].map((k) => wm[NODE[j] * 16 + 12 + k] / 10)
    if (f === 0) [ox, , oz] = at('Hips')
    for (const j of JOINTS) { const p = at(j); J[j].push([-(p[0] - ox), p[1], -(p[2] - oz)]) }
  }
  return J
}

const flat = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2])
/** Speed over the ground: the hips' way over a sixth of a second at one end of the clip. */
const pace = (H, from, to) => flat(H[to], H[from]) / ((to - from) / FPS)

/** The first stretch of true values that lasts `least` frames, as [first, last]. */
function stretch(mask, least = 2, from = 0) {
  for (let i = from; i < mask.length; i++) {
    if (!mask[i]) continue
    let j = i
    while (j + 1 < mask.length && mask[j + 1]) j++
    if (j - i + 1 >= least) return [i, j]
    i = j
  }
  return null
}

/** The longest run of true frames: the leap itself, and not the short flight of a running stride before it. */
const longest = (mask) => {
  let best = null
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue
    let j = i
    while (j + 1 < mask.length && mask[j + 1]) j++
    if (!best || j - i > best[1] - best[0]) best = [i, j]
    i = j
  }
  return best
}

/** Reach of a planted wrist from the top's near edge, and height of a shoe's ball over what bears it, in metres. */
const HAND = { before: 0.22, past: 0.45, under: 0.16, over: 0.24 }, BALL = 0.09

/** A row's numbers, from the clip and where the row puts the obstacle. */
export function measure(row, clip) {
  const J = track(clip), H = J.Hips, n = H.length, k = Math.round(FPS / 6), at = (f) => (f === null || f === undefined ? null : round(f / FPS))
  const out = { seconds: round(clip.duration, 1000), entrySpeed: round(pace(H, 0, k), 10), exitSpeed: round(pace(H, n - 1 - k, n - 1), 10), hipsUp: round(H[0][1]), handPlant: null, handRelease: null, footOn: null, foot: null, landing: null, landingFoot: null }
  const top = row.height, edge = row.forward
  if (row.hand) {
    const near = (side, y) => J[`${side}Hand`].map((p) => p[2] > edge - HAND.before && p[2] < edge + Math.min(row.depth, HAND.past) + 0.1 && p[1] > y - HAND.under && p[1] < y + HAND.over)
    const bears = (y) => { const l = near('Left', y), r = near('Right', y); return stretch(row.hand === 'both' ? l.map((v, i) => v && r[i]) : row.hand === 'left' ? l : r) }
    const off = bears(top), on = top > 0 && row.rise ? bears(top + row.rise) : off
    out.handPlant = at(on?.[0]); out.handRelease = at(off?.[1])
  }
  if (row.low !== undefined) { const low = stretch(H.map((p) => p[1] < 0.5)); out.low = low && [at(low[0]), at(low[1])] }
  /** First frame a shoe's ball rests on ground `y` high wherever `there` holds, and which shoe. */
  const first = (y, there, from = 0) => {
    let best = null
    for (const side of ['Left', 'Right']) {
      const hit = stretch(J[`${side}ToeBase`].map((p, i) => i >= from && there(p, i) && p[1] < y + BALL && p[1] > y - 0.12), 2)
      if (hit && (!best || hit[0] < best[0])) best = [hit[0], side.toLowerCase()]
    }
    return best
  }
  if (top > 0 && row.foot) { const on = first(top, (p) => p[2] > edge - 0.05 && p[2] < edge + row.depth + 0.05); if (on) { out.footOn = at(on[0]); out.foot = on[1] } }
  if (row.landing !== null) {
    // Past the obstacle if there is one, and after both shoes have been off the ground if not.
    const up = J.LeftToeBase.map((p, i) => Math.min(p[1], J.RightToeBase[i][1]) > BALL + 0.03), air = longest(up)
    const down = row.height > 0 && row.depth < 2 ? first(0, (p) => p[2] > edge + row.depth) : first(0, () => true, up[0] ? 0 : air?.[0] ?? 0)
    if (row.takeOff !== undefined && air) out.takeOff = at(air[0] - 1)
    if (down) { out.landing = at(down[0]); out.landingFoot = down[1] }
  }
  return out
}

/** How deep the bones go into the obstacle at the worst moment, in metres, with the hands left out: the game pins those. */
export function depthIn(row, clip) {
  if (!row.height) return 0
  const J = track(clip), a = row.forward, b = row.forward + row.depth
  let worst = 0
  for (const [from, to] of ['Left', 'Right'].flatMap((s) => [[`${s}UpLeg`, `${s}Leg`], [`${s}Leg`, `${s}Foot`], [`${s}Foot`, `${s}ToeBase`]]).concat([['Hips', 'Spine2']])) {
    J[from].forEach((p, i) => { for (let w = 0; w <= 1; w += 0.25) { const q = p.map((v, x) => v + (J[to][i][x] - v) * w); worst = Math.max(worst, Math.min(row.height - q[1], q[2] - a, b - q[2])) } })
  }
  return worst
}

if (process.argv.includes('--print')) {
  for (const [key, row] of Object.entries(TRAVERSAL_CLIPS)) {
    const clip = pack.clips.find((c) => c.name === row.name)
    console.log(key, clip ? JSON.stringify({ ...measure(row, clip), in: round(depthIn(row, clip)) }) : 'not in the pack')
  }
  process.exit(0)
}

/** How far a row may be from its clip: a frame and a half of the 30 a second the takes were made at, 2 cm, 0.1 m/s. */
const NEAR = { seconds: 0.002, entrySpeed: 0.11, exitSpeed: 0.11, hipsUp: 0.02, handPlant: 0.05, handRelease: 0.05, footOn: 0.05, landing: 0.05 }
/** The bones run down the middle of a limb, so a leg this deep in the obstacle already shows. The game's own foot pins take it out. */
const DEEPEST = 0.15
/** A loop's last frame is its first again, up to the way it has travelled, m. */
const SEAM = 0.03

/** How far to the side of straight on a take may end, m, and a hundredth of the way it goes. */
const SIDE = 0.06

/** What is wrong with a row, as sentences: none when it says what its clip does. */
export function faults(row, clip) {
  const is = measure(row, clip), wrong = []
  for (const [field, near] of Object.entries(NEAR)) {
    if ((row[field] === null) !== (is[field] === null) || (row[field] !== null && Math.abs(row[field] - is[field]) > near)) wrong.push(`${field} is ${row[field]} in the table and ${is[field]} in the clip`)
  }
  if (row.low && !(is.low && row.low.every((t, i) => Math.abs(t - is.low[i]) <= 0.05))) wrong.push(`low is ${row.low} in the table and ${is.low} in the clip`)
  if (row.takeOff !== undefined && !(Math.abs(row.takeOff - is.takeOff) <= 0.05)) wrong.push(`takeOff is ${row.takeOff} in the table and ${is.takeOff} in the clip`)
  for (const field of ['foot', 'landingFoot']) if (row[field] !== is[field]) wrong.push(`${field} is ${row[field]} in the table and ${is[field]} in the clip`)
  if (row.rise) { const H = track(clip).Hips, up = H.at(-1)[1] - H[0][1]; if (Math.abs(up - row.rise) > 0.03) wrong.push(`rise is ${row.rise} in the table and ${up.toFixed(2)} in the clip`) }
  if (row.name.includes('Shimmy')) { const H = track(clip).Hips; if (Math.abs(H.at(-1)[2]) > 0.02) wrong.push('it leaves the wall as it goes along') }
  else { const H = track(clip).Hips, side = H.at(-1)[0]; if (Math.abs(side) > SIDE + 0.01 * Math.abs(H.at(-1)[2])) wrong.push(`it ends ${(side * 100).toFixed(0)} cm to the left of where it was heading`) }
  const deep = depthIn(row, clip)
  if (deep > DEEPEST) wrong.push(`a leg or the trunk goes ${(deep * 100).toFixed(0)} cm into the obstacle`)
  if (row.loop) {
    const J = track(clip), way = J.Hips.at(-1).map((v, k) => v - J.Hips[0][k])
    const jump = Math.max(...JOINTS.map((j) => Math.hypot(...J[j].at(-1).map((v, k) => v - J[j][0][k] - way[k]))))
    if (jump > SEAM) wrong.push(`it jumps ${(jump * 100).toFixed(1)} cm as it comes round`)
  }
  return wrong
}

let checks = 0
const ok = (what) => { checks++; console.log(`ok ${what}`) }
const index = (key) => pack.clipAliases[key]
for (const [key, row] of Object.entries(TRAVERSAL_CLIPS)) {
  const clip = pack.clips[index(key)]
  assert.equal(clip?.name, row.name, `${key}: the pack plays "${clip?.name}" for it, not "${row.name}"`)
  assert.deepEqual(faults(row, clip), [], `${row.name}: the table and the clip part`)
  assert.ok(BORROWED_CLIPS.includes(key), `${key}: a body whose own pack has no such take cannot borrow it`)
  ok(`${row.name}: ${row.seconds} s, ${row.entrySpeed} -> ${row.exitSpeed} m/s${row.height ? `, top ${row.height} m` : ''}${row.handPlant === null ? '' : `, ${row.hand} hand${row.hand === 'both' ? 's' : ''} ${row.height && row.rise ? `off ${row.handRelease}, on ${row.handPlant}` : `${row.handPlant}-${row.handRelease}`} s`}${row.footOn === null ? '' : `, ${row.foot} foot on at ${row.footOn} s`}${row.low ? `, low ${row.low.join('-')} s` : ''}${row.takeOff === undefined ? '' : `, leaves the ground at ${row.takeOff} s`}${row.landing === null ? '' : `, ${row.landingFoot} foot lands at ${row.landing} s`}`)
}
assert.equal(pack.clips[pack.clipAliases.vaultLow].name, 'Vault Low Cover')
ok('the vault over low cover is still the old take')

// From the hang a body climbs, hops or stays, and a hop ends in a hang on the ledge it caught: one pose, so the clips join.
{
  const hang = track(pack.clips[index('ledgeHang')]), edge = TRAVERSAL_CLIPS.ledgeHang.forward
  const off = (key, end, rise) => {
    const J = track(pack.clips[index(key)]), way = TRAVERSAL_CLIPS[key].forward - edge, i = end ? J.Hips.length - 1 : 0
    return Math.max(...JOINTS.map((j) => Math.hypot(J[j][i][0] - hang[j][0][0], J[j][i][1] - rise - hang[j][0][1], J[j][i][2] - way - hang[j][0][2])))
  }
  const worst = Math.max(off('ledgeClimb', false, 0), off('ledgeHop', false, 0), off('ledgeHop', true, TRAVERSAL_CLIPS.ledgeHop.rise))
  assert.ok(worst < 0.04, `a joint is ${(worst * 100).toFixed(1)} cm away from the hang where another ledge clip meets it`)
  ok(`the climb and the hop start in the hang, and the hop ends in it, within ${(worst * 100).toFixed(1)} cm`)
}

{
  const [l, r] = ['shimmyL', 'shimmyR'].map((key) => track(pack.clips[index(key)]).Hips.at(-1)[0])
  assert.ok(l > 0.4 && l < 0.6 && r < -0.4 && r > -0.6, `the shimmies go ${l.toFixed(2)} m left and ${(-r).toFixed(2)} m right, not about half a metre each`)
  ok(`the shimmies go ${l.toFixed(2)} m left and ${(-r).toFixed(2)} m right a round`)
}

// The check itself: a row that is a little out, or an obstacle a little nearer, is refused.
{
  const row = TRAVERSAL_CLIPS.wallClimb, clip = pack.clips[index('wallClimb')]
  assert.match(faults({ ...row, handPlant: row.handPlant + 0.1 }, clip).join(), /handPlant/)
  assert.match(faults({ ...row, foot: 'right' }, clip).join(), /foot is right/)
  assert.match(faults({ ...row, forward: row.forward - 0.3 }, clip).join(), /into the obstacle/)
  assert.match(faults({ ...row, loop: true }, clip).join(), /comes round/)
  ok('a wrong time, a wrong foot, a wall in the way of the legs and a loop that does not close are each refused')
}
console.log(`${checks} checks pass`)
