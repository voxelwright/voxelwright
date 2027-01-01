// #2962. A heavy landing leaves the body on top of the cells, and the smooth pavement over them lies up to half a cell lower.
// Beside a kerb the ground is no plane either, and the shoes went up to 10 cm into it as the body stood up.
//
// The ground and the paths are numbers from landings in the live game, in world cells of 10 cm. Not in a landing, a shoe beside
// a kerb goes up and down no faster than its own step has it.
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
/** How far up or down a shoe can go in one frame of a walk or a turn beside a kerb (cm). Their own steps have up to 5.6, and a
 * shoe that is lifted out of the road and let go again has 8 to 11. */
const SNAP = 6
/** The same for a shoe that leaves a landing for another move, at 60 frames a second. A run has 6.3 of its own there. */
const LETS_GO = 7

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
let kerb = KERBS[0]!, under = UNDER, past = -1
/** `past`: how much higher the ground past the kerb is, or NaN where nobody knows. */
const pavement = (x: number, z: number): number => -under + ALONG_X * x + ALONG_Z * z + (x > kerb + SLANT * z ? past : 0)
/** As `footGroundAt` has it: a column of wall answers with the height it was asked at. */
const footGround = (x: number, z: number, y = 0): number => isWall(x, z) ? y : pavement(x, z)

function bodyAt(path: readonly Row[], t: number): [number, number, number] {
  const k = path.findIndex(row => row[0] >= t), b = path[k] ?? path[path.length - 1]!, a = path[Math.max(0, k - 1)]!
  if (k <= 0) return [b[1], b[2], b[3]]
  const u = (t - a[0]) / (b[0] - a[0])
  return [a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u, a[3] + (b[3] - a[3]) * u]
}

const player = known!, course = anyCourse as unknown as (of: { asset: typeof player, fps?: number, floor?: number, blocks?: number[][], beforePose?: (p: Person) => void }) => {
  step(keys: string[], stick?: [number, number]): { p: Person, inst: ReturnType<typeof createAnimInstance> }
}
const blocks = [[-20, -3, -20, 1, 0, 200], [1, -3, -20, 20, -1, 200]]
const set = parseMotionSet(file('sf/characters/player.mot'))
const failures: string[] = [], followed = new Set<string>()
const check = (ok: boolean, says: string): void => { console.log('  ' + says); if (!ok) failures.push(says) }

/** The body at a time after it leaves the recording, for as long as `ends` says it was in it. */
interface Told { at: [number, number, number], yaw?: number, aloft?: boolean, speed?: number }
type Way = (t: number, lands: boolean) => Told
interface Landed { next: string, at: number, deepest: number[], inClip: number[], last: number[], snap: number }
/** One heavy landing through the animator, a second before the body leaves the recording to 0.4 s after. */
function land(asset: typeof player, someone: Person, shoes: readonly number[][], ends: number, way: Way, fps: number): Landed {
  const inst = createAnimInstance(asset, crowdVariety(1, asset.name, true)), rig = limbRigFor(asset), legs = [rig.legL!, rig.legR!]
  const deepest = [Infinity, Infinity], inClip = [Infinity, Infinity], ankles = [NaN, NaN]
  let at = 0, next = '', snap = 0, last = [NaN, NaN]
  for (let i = Math.ceil(-0.95 * fps); i <= 0.4 * fps; i++) {
    const t = i / fps, lands = t <= 1e-9, told = way(t, lands), speed = told.speed ?? 0
    const pose = stepCharacterAnim(inst, {
      ...someone, at: told.at, yaw: told.yaw ?? YAW, time: t + 10, aloft: told.aloft ?? false, own: true, walking: speed > 0 ? 1 : 0, running: speed > 20 ? 1 : 0, footGround,
      climbing: lands ? { take: 'landHeavy', t: ends + t, left: null, right: null } : undefined,
      footMotion: lands || told.aloft ? undefined : { requested: speed, measured: speed, timeScale: 1, goal: [0, 0], quick: 150 },
    }, [0, 0, 0], t + 10)
    const m = inst.model, size = m[5]!
    for (const [k, leg] of legs.entries()) {
      const y = 10 * (m[13]! + size * inst.worldMats[leg[2] * 16 + 13]!)
      assert.ok(Number.isFinite(y), 'the pose is a pose')
      if (!lands) snap = Math.max(snap, Math.abs(y - ankles[k]!))
      ankles[k] = y
    }
    if (!lands) next ||= pose.activeClipName
    // Over the pavement under each part of the shoe. What is in the wall, or past a kerb that the shoe may hang over, is over nothing.
    const uneven = (x: number, z: number): number => {
      const wx = m[0]! * x + m[8]! * z + m[12]!, wz = m[2]! * x + m[10]! * z + m[14]!, g = isWall(wx, wz) ? NaN : pavement(wx, wz)
      return Number.isNaN(g) ? -Infinity : g / size
    }
    // (The shoes of the fall come down in the first 0.2 s.)
    if (lands && ends + t < 0.55) continue
    last = [0, 1].map(k => 10 * (lowest(asset, inst.currJoints, shoes[k]!, uneven).y * size + m[13]!))
    for (const k of [0, 1] as const) {
      const over = last[k]!, lows = lands ? inClip : deepest
      if (over < lows[k]!) { lows[k] = over; if (!lands && over === Math.min(...deepest)) at = t }
    }
  }
  return { next, at, deepest, inClip, last, snap }
}
const cm = (v: readonly number[]): string => v.map(q => q.toFixed(1)).join(' and ')

/** Landings with the heading turned 35 degrees from the wall, as the recording goes along it: how far under the cells the
 * pavement is there, and how far off the kerb. In three of the four the left shoe comes down half over the edge. */
const TURNED = 35 * Math.PI / 180, TURNED_FROM = 0.337, TURNED_ENDS = 1.297
const TURNED_AT = [[0.375, 1.5], [0.35, 2.4], [0.32, 2.6], [0.35, 1.7]] as const
/** The pavement over the top of the cells instead of under it. */
const OVER = [0.2, 0.33, 0.45]
const played = LANDINGS[0]!, settles = (t: number): number => bodyAt(played.path, t)[1] * under / UNDER
let count = 0
for (const figure of [player, roster.find(a => a.name === 'style-c')!]) {
  const asset = wearMotion(figure, set, sampleClipPose)
  for (let i = 0; i < 30 && !takesOf(asset).landHeavy; i++);
  const heavy = takesOf(asset).landHeavy
  assert.ok(heavy, `${figure.name} has the recording`)
  const shoes = shoeVertices(asset, limbRigFor(asset)), someone = course({ asset }).step([]).p
  for (const fps of [30, 60, 120]) {
    const ran = (name: string, ends: number, way: Way, wants: (r: Landed) => boolean = r => Math.min(...r.deepest, ...r.inClip) >= -DEEPEST): Landed => {
      const r = land(asset, someone, shoes, ends, way, fps)
      count++
      check(wants(r), `${figure.name}, ${name}, ${fps} Hz: into ${r.next}, lowest soles ${cm(r.deepest)} cm, ${Math.round(r.at * 1000)} ms after, ${cm(r.inClip)} before, ${cm(r.last)} at the end, ${r.snap.toFixed(1)} in a frame`)
      return r
    }
    under = UNDER; past = -1
    for (kerb of KERBS) for (const landing of LANDINGS) {
      const { next } = ran(`${landing.name}, kerb at ${kerb}`, landing.ends, t => ({ at: bodyAt(landing.path, t) }))
      followed.add(next)
      assert.ok(next.startsWith('motion:' + landing.follows), next)
    }
    // The same way as the recording goes, along a heading of its own.
    const gone = (t: number): number => { const u = Math.min(t, heavy.seconds) * heavy.hz, i = Math.min(heavy.way.length / 3 - 2, Math.floor(u)), a = heavy.way[i * 3]!; return a + (heavy.way[i * 3 + 3]! - a) * (u - i) }
    const turned = (name: string): Landed => ran(name, TURNED_ENDS, t => {
      const yaw = YAW - TURNED, go = gone(Math.max(TURNED_FROM, TURNED_ENDS + Math.min(0, t))) - gone(TURNED_FROM)
      return { at: [Math.sin(yaw) * go, t > 0 ? settles(t) : 0, -Math.cos(yaw) * go], yaw }
    })
    for (const [low, off] of TURNED_AT) { under = low; kerb = off; turned(`turned 35 degrees, kerb at ${off}`) }
    under = TURNED_AT[0][0]; kerb = TURNED_AT[0][1]
    past = -60; turned('turned, at the edge of a roof')
    past = NaN; turned('turned, with nothing known past the edge')
    past = -1
    kerb = KERBS[0]!
    for (const over of OVER) { under = -over; ran(`pavement ${(over * 10).toFixed(1)} cm over the cells`, played.ends, t => ({ at: [0, t > 0 ? settles(t) : 0, 0] })) }
    under = UNDER; past = NaN; kerb = -99
    ran('nothing known of the ground', played.ends, t => ({ at: bodyAt(played.path, t) }), () => true)
    past = -1; kerb = KERBS[1]!
    // Off the kerb before the shoes have come to rest, and out of the landing into something else. A shoe lets go without a snap.
    const even = (r: Landed): boolean => r.snap <= LETS_GO
    ran('slides off the kerb', 0.9, t => ({ at: [Math.max(0, Math.min(6, t * 20)), t > 0.1 ? Math.max(-1.45, -(t - 0.1) * 12) : 0, 0] }), r => even(r) && Math.max(...r.last) < 4)
    ran('runs off', 0.9, t => { const go = 40 * Math.max(0, t) ** 2 / (t + 0.1 || 1); return { at: [Math.sin(YAW) * go, t > 0 ? settles(t) : 0, -Math.cos(YAW) * go], speed: t > 0 ? 40 * Math.min(1, t / 0.1) : 0 } }, even)
    ran('jumps', 0.9, t => ({ at: [0, t > 0 ? 45 * t - 49 * t * t : 0, 0], aloft: t > 0 }), r => Math.min(...r.last) > 20)
    ran('turns round', 0.9, t => ({ at: [0, t > 0 ? settles(t) : 0, 0], yaw: YAW + Math.PI * Math.max(0, Math.min(1, t / 0.35)) }), even)
  }
}

// Beside a kerb and not in a landing: the ground under a shoe is now the one level and now the other.
/** The pavement over the floor the body starts on, `x` to its right and `a` ahead (cells). The cells are its rounding. */
type Tops = (x: number, a: number) => number
function beside(name: string, asset: typeof player, fps: number, tops: Tops, keys: (t: number) => [string[], [number, number]], seconds: number, most = SNAP): void {
  const strips: number[][] = []
  for (let a = -20; a < 60; a++) for (let x = -24, from = -24, h = NaN; x <= 24; x++) {
    const top = x === 24 ? NaN : Math.round(tops(x + 0.5, a + 0.5) - 1e-6)
    if (top === h) continue
    if (x > from) strips.push([from, -60, a, x, h, a + 1])
    from = x; h = top
  }
  const ground = (x: number, z: number): number => FLOOR + tops(x - START[0]!, START[1]! - z)
  const walker = course({ asset, fps, floor: -99, blocks: strips, beforePose: p => { p.footGround = ground } }), ankles = [NaN, NaN], { legL, legR } = limbRigFor(asset)
  let snap = 0, when = 0
  for (let i = 0; i < seconds * fps; i++) {
    const { inst } = walker.step(...keys(i / fps)), m = inst.model
    for (const [k, leg] of [legL!, legR!].entries()) {
      const y = 10 * (m[13]! + m[5]! * inst.worldMats[leg[2] * 16 + 13]!)
      if (Math.abs(y - ankles[k]!) > snap) { snap = Math.abs(y - ankles[k]!); when = i }
      ankles[k] = y
    }
  }
  check(snap < most, `${asset.name}, ${name}, ${fps} Hz: a shoe goes ${snap.toFixed(1)} cm up or down in a frame at most, in frame ${when}`)
}
const strolls = (): [string[], [number, number]] => [[], [0, -0.35]]
const turns = (t: number): [string[], [number, number]] => [[t < 1 ? 'KeyW' : 'KeyS'], [0, 0]]
for (const figure of [player, roster.find(a => a.name === 'style-c')!]) {
  const asset = wearMotion(figure, set, sampleClipPose)
  beside('a walk along the edge of a kerb', asset, 60, x => -UNDER - (x >= 1 ? 1 : 0), strolls, 5)
  // (The other figure's stride has 5.)
  if (figure === player) beside('a walk over a kerb at 15 degrees', asset, 60, (x, a) => -UNDER - (x > 0.25 - (6 - a) * Math.tan(Math.PI / 12) ? 1 : 0), strolls, 4, 4.5)
  beside('a turn round beside a kerb', asset, 120, x => -UNDER - (x > 1 ? 1 : 0), turns, 2.5)
}
assert.ok(followed.has('motion:idle-breath') && followed.has('motion:stop-walk-b'), [...followed].join())
assert.deepEqual(failures, [], `no sole goes more than ${DEEPEST} cm into the pavement in a landing, and no shoe snaps beside a kerb`)
console.log(`landing-soles: ${count} landings keep both shoes on the pavement, and no shoe snaps beside a kerb`)
