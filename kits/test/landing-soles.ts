// #2962. A heavy landing leaves the body on top of the cells, and the smooth pavement over them lies up to half a cell lower.
// Beside a kerb the ground is no plane either, and the shoes went up to 10 cm into it as the body stood up.
//
// The ground and the paths are numbers from two landings in the live game, in world cells of 10 cm.
import assert from 'node:assert/strict'
import type { Person } from '../../engine/page/people.ts'
import { createAnimInstance, crowdVariety, sampleClipPose, stepCharacterAnim } from '../characters/character-anim.ts'
import { limbRigFor } from '../characters/character-ik.ts'
import { takesOf } from '../characters/character-takes.ts'
import { wearMotion } from '../characters/motion-match.ts'
import { parseMotionSet } from '../characters/motion-set.ts'
import { file, player as known, roster } from './motion/cast.mjs'
import { course as anyCourse, FLOOR, START } from './motion/course.mjs'
import { lowest, shoeVertices } from './motion/skin.mjs'

/** The pavement about the landing (x, z from it): how far under the cell top it is there, and how it climbs. */
const UNDER = 0.332, ALONG_X = -0.0409, ALONG_Z = 0.0217
/** The road past the kerb is a cell lower, and the wall stands on the other side. Both run slantwise. From the nearer kerb a
 * heel hangs over the edge. */
const KERBS = [2.25, 1.7], WALL = -3.75, SLANT = 0.44
const YAW = -2.8254
/** How far a sole can be in the pavement (cm). Under one nobody sees it, and without the fix it was 4 to 10. */
const DEEPEST = 1
/** How far up or down a shoe can go in one frame of a walk along a kerb, at 60 a second (cm). Its own stride has 4.4, and a
 * shoe that is lifted out of the road and let go again has 10. */
const SNAP = 6

type Row = readonly [t: number, x: number, y: number, z: number]
interface Landing { name: string, ends: number, follows: string, path: readonly Row[] }
/** `ends`: where in the recording the body leaves it. The path is the body's, in seconds from then. */
const LANDINGS: readonly Landing[] = [
  { name: 'played out', ends: 1.287, follows: 'idle', path: [
    [0.033, 0, 0, 0], [0.05, -0.019, -0.02, 0.012], [0.067, -0.018, -0.036, 0.011], [0.083, -0.018, -0.049, 0.011], [0.1, -0.018, -0.059, 0.011],
    [0.15, -0.017, -0.099, 0.011], [0.2, -0.017, -0.145, 0.011], [0.25, -0.017, -0.192, 0.01], [0.3, -0.016, -0.235, 0.01], [0.4, -0.016, -0.302, 0.01]] },
  { name: 'played out, sliding', ends: 1.295, follows: 'idle', path: [
    [-0.1, -0.086, 0, 0.261], [-0.083, -0.086, 0, 0.261], [-0.033, -0.068, 0, 0.209], [0, 0, 0, 0], [0.017, 0, 0, 0], [0.033, 0.013, 0, -0.038],
    [0.05, 0.002, -0.02, -0.061], [0.067, 0.008, -0.036, -0.079], [0.1, 0.006, -0.06, -0.07], [0.15, 0.004, -0.101, -0.061], [0.2, 0.002, -0.15, -0.055],
    [0.25, 0.001, -0.199, -0.052], [0.3, 0.001, -0.244, -0.05], [0.4, 0, -0.315, -0.048]] },
  { name: 'cut short by the wall', ends: 1.12, follows: 'stop-walk', path: [
    [-0.1, 0.149, 0, -0.456], [-0.067, 0.121, 0, -0.37], [-0.033, 0.07, 0, -0.215], [-0.017, 0.036, 0, -0.111], [0, 0, 0, 0], [0.017, 0, 0, 0],
    [0.033, -0.013, 0, 0.039], [0.05, -0.057, -0.02, 0.059], [0.067, -0.065, -0.036, 0.086], [0.1, -0.061, -0.06, 0.076], [0.15, -0.056, -0.1, 0.067],
    [0.2, -0.054, -0.147, 0.062], [0.25, -0.052, -0.193, 0.058], [0.3, -0.051, -0.236, 0.056], [0.4, -0.051, -0.303, 0.054]] },
]

const isWall = (x: number, z: number): boolean => x < WALL + SLANT * z
let kerb = KERBS[0]!
const pavement = (x: number, z: number): number => -UNDER + ALONG_X * x + ALONG_Z * z - (x > kerb + SLANT * z ? 1 : 0)
/** As `footGroundAt` has it: a column of wall answers with the height it was asked at. */
const footGround = (x: number, z: number, y = 0): number => isWall(x, z) ? y : pavement(x, z)

function bodyAt(path: readonly Row[], t: number): [number, number, number] {
  const k = path.findIndex(row => row[0] >= t), b = path[k] ?? path[path.length - 1]!, a = path[Math.max(0, k - 1)]!
  if (k <= 0) return [b[1], b[2], b[3]]
  const u = (t - a[0]) / (b[0] - a[0])
  return [a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u, a[3] + (b[3] - a[3]) * u]
}

const player = known!, course = anyCourse as unknown as (of: { asset: typeof player, floor?: number, blocks?: number[][], beforePose?: (p: Person) => void }) => {
  step(keys: string[], stick?: [number, number]): { p: Person, inst: ReturnType<typeof createAnimInstance> }
}
const blocks = [[-20, -3, -20, 1, 0, 200], [1, -3, -20, 20, -1, 200]]
const set = parseMotionSet(file('sf/characters/player.mot'))
const failures: string[] = [], followed = new Set<string>()
let count = 0
for (const figure of [player, roster.find(a => a.name === 'style-c')!]) {
  const asset = wearMotion(figure, set, sampleClipPose)
  for (let i = 0; i < 30 && !takesOf(asset).landHeavy; i++);
  assert.ok(takesOf(asset).landHeavy, `${figure.name} has the recording`)
  const shoes = shoeVertices(asset, limbRigFor(asset)), someone = course({ asset }).step([]).p
  for (kerb of KERBS) for (const landing of LANDINGS) for (const fps of [30, 60, 120]) {
    const inst = createAnimInstance(asset, crowdVariety(1, asset.name, true)), deepest = [Infinity, Infinity]
    let at = 0, next = ''
    for (let i = Math.ceil(-0.95 * fps); i <= 0.4 * fps; i++) {
      const t = i / fps, lands = t <= 1e-9
      const pose = stepCharacterAnim(inst, {
        ...someone, at: bodyAt(landing.path, t), yaw: YAW, time: t + 10, aloft: false, walking: 0, running: 0, footGround,
        climbing: lands ? { take: 'landHeavy', t: landing.ends + t, left: null, right: null } : undefined,
        footMotion: lands ? undefined : { requested: 0, measured: 0, timeScale: 1, goal: [0, 0], quick: 150 },
      }, [0, 0, 0], t + 10)
      if (lands) continue
      next ||= pose.activeClipName
      const m = inst.model, size = m[5]!
      // Over the pavement under each part of the shoe. What is in the wall is over nothing.
      const uneven = (x: number, z: number): number => {
        const wx = m[0]! * x + m[8]! * z + m[12]!, wz = m[2]! * x + m[10]! * z + m[14]!
        return isWall(wx, wz) ? -Infinity : pavement(wx, wz) / size
      }
      for (const k of [0, 1] as const) {
        const over = 10 * (lowest(asset, inst.currJoints, shoes[k]!, uneven).y * size + m[13]!)
        if (over < deepest[k]!) { deepest[k] = over; if (over === Math.min(...deepest)) at = t }
      }
    }
    count++
    followed.add(next)
    const says = `${figure.name}, ${landing.name}, kerb at ${kerb}, ${fps} Hz: into ${next}, lowest soles ${deepest.map(v => v.toFixed(1)).join(' and ')} cm, ${Math.round(at * 1000)} ms after`
    console.log('  ' + says)
    assert.ok(next.startsWith('motion:' + landing.follows), says)
    if (Math.min(...deepest) < -DEEPEST) failures.push(says)
  }
}

// A walk with the right shoe half over the edge of a kerb, where the ground at its ankle is now the one level and now the other.
const worn = wearMotion(player, set, sampleClipPose), walker = course({ asset: worn, floor: -99, blocks, beforePose: p => {
  p.footGround = x => FLOOR - UNDER - (x >= START[0]! + 1 ? 1 : 0)
} })
let snap = 0
const ankles = [NaN, NaN], { legL, legR } = limbRigFor(worn)
for (let i = 0; i < 7 * 60; i++) {
  const { inst } = walker.step([], [0, -0.35]), m = inst.model
  for (const [k, leg] of [legL!, legR!].entries()) {
    const n = leg[2] * 16 + 12, y = 10 * (m[13]! + m[5]! * inst.worldMats[n + 1]!)
    if (i) snap = Math.max(snap, Math.abs(y - ankles[k]!))
    ankles[k] = y
  }
}
console.log(`  ${player.name}, a walk along the edge of a kerb: a shoe goes ${snap.toFixed(1)} cm up or down in a frame at most`)
assert.ok(followed.has('motion:idle-breath') && followed.has('motion:stop-walk-b'), [...followed].join())
assert.deepEqual(failures, [], `no sole goes more than ${DEEPEST} cm into the pavement after a heavy landing`)
assert.ok(snap < SNAP, `no shoe snaps up or down beside a kerb: ${snap.toFixed(1)} cm in a frame`)
console.log(`landing-soles: ${count} landings beside a kerb stay on the pavement`)
