// Does an arm still go with a striding body (#2962)? With a pistol carried low the gun hand can hang still beside the hip
// while the legs run. Everything here is read from ten joints, so a raw recording, a fitted take and a drawn pose are
// measured alike, and only relative to the body: a turn or a slope is not a swing.
import { limbRigFor } from '../../characters/character-ik.ts'
import type { CharacterAsset } from '../../../engine/page/character-format.ts'

type Point = readonly number[]
/** Left, then right (cm, Y up). Any one frame of reference will do for all of them. */
export interface CarryJoints { hips: readonly Point[]; shoulders: readonly Point[]; elbows: readonly Point[]; wrists: readonly Point[]; ankles: readonly Point[] }
/** `speed`: over the ground (m/s). `aims`: the weapon is up on purpose, in the sights or firing, and its arms are meant to be still. */
export interface CarrySample { time: number; speed: number; aims?: boolean; joints: CarryJoints }

/** The ten joints of a pose, from the model matrices of every node (cells). */
export function carryJoints(asset: CharacterAsset, wm: ArrayLike<number>): CarryJoints {
  const { legL, legR, armL, armR } = limbRigFor(asset)
  if (!legL || !legR || !armL || !armR) throw new Error(`${asset.name} has no arms or legs to measure`)
  const at = (node: number): Point => [0, 1, 2].map((k) => 10 * wm[node * 16 + 12 + k])
  const both = (l: number, r: number) => [at(l), at(r)]
  return { hips: both(legL[0], legR[0]), shoulders: both(armL[0], armR[0]), elbows: both(armL[1], armR[1]), wrists: both(armL[2], armR[2]), ankles: both(legL[2], legR[2]) }
}

/** What is looked at together (seconds): a whole stride of a jog. In less, an arm at the end of its swing is as good as still. */
export const WINDOW = 0.8
/** From here on it runs (m/s). A slow walker's arms may hang. */
export const RUNS = 2
/**
 * The least an arm does in any window of the running recordings, rounded down: the 77-joint takes that
 * engine/sf/motion/sources.json names, as they came, with empty hands (there is none of a run with a weapon carried low).
 * An arm's path is its elbow's and its wrist's about the shoulder, over the longer path of an ankle about its hip:
 * 0.173, the inner arm of a tight turn at a jog. Eight captures of real people running, looked at afterwards, keep over 0.33.
 *
 * The turn of the shoulders is told and not judged. A limit from the same takes (18 degrees) failed three of those eight.
 */
export const LEAST_ARM = 0.17
const DEGREES = 180 / Math.PI

export interface CarryReading {
  /** Where the window ends. */
  frame: number
  time: number
  aims: boolean
  /** The slowest it goes over the ground in the window (m/s). */
  speed: number
  /** How far each ankle moves about its hip, and each elbow and wrist about its shoulder, in the window (cm). Left, then right. */
  legs: [number, number]
  elbows: [number, number]
  wrists: [number, number]
  /** How far the shoulders turn against the hips (degrees). */
  twist: number
}

/** Every window of a run of poses. */
export function carryReadings(samples: readonly CarrySample[]): CarryReading[] {
  const rows = samples.map(({ joints: j }) => {
    const yaw = ([l, r]: readonly Point[]) => Math.atan2(r[2] - l[2], r[0] - l[0])
    const hips = yaw(j.hips), by = yaw(j.shoulders) - hips, twist = Math.atan2(Math.sin(by), Math.cos(by))
    // Half way between the two, as they swing about it.
    const c = Math.cos(hips + twist / 2), s = Math.sin(hips + twist / 2)
    const from = (to: Point, o: Point) => { const x = to[0] - o[0], z = to[2] - o[2]; return [x * c + z * s, to[1] - o[1], z * c - x * s] }
    return [twist * DEGREES, ...[0, 1].flatMap((k) => [from(j.ankles[k], j.hips[k]), from(j.elbows[k], j.shoulders[k]), from(j.wrists[k], j.shoulders[k])]).flat()]
  })
  const out: CarryReading[] = []
  for (let end = 0, start = 0; end < rows.length; end++) {
    const over = samples[end].time - WINDOW + 1e-6
    if (samples[0].time > over) continue
    while (start + 1 < end && samples[start + 1].time <= over) start++
    const range = (k: number) => { let a = Infinity, b = -Infinity; for (let i = start; i <= end; i++) { a = Math.min(a, rows[i][k]); b = Math.max(b, rows[i][k]) } return b - a }
    const moved = (k: number) => Math.hypot(range(k), range(k + 1), range(k + 2))
    let aims = false, speed = Infinity
    for (let i = start; i <= end; i++) { aims ||= !!samples[i].aims; speed = Math.min(speed, samples[i].speed) }
    out.push({ frame: end, time: samples[end].time, aims, speed, legs: [moved(1), moved(10)], elbows: [moved(4), moved(13)], wrists: [moved(7), moved(16)], twist: range(0) })
  }
  return out
}

export interface CarryFinding {
  stage: 'graph'; symptom: 'still arm'; joint: 'leftArm' | 'rightArm'
  /** The first window under the limit, and the lowest of all. */
  frame: number; time: number; value: number; least: number; limit: number; unit: 'of the leg'
  /** For how long windows were under it (seconds). */
  seconds: number
}

/** How much of the legs' swing an arm has. */
export const armShare = (r: CarryReading, side: 0 | 1): number => (r.elbows[side] + r.wrists[side]) / Math.max(...r.legs)

/** Where a running body carries an arm stiller than any recorded runner. An aim is left out. */
export function diagnoseCarry(samples: readonly CarrySample[]): CarryFinding[] {
  const found = new Map<string, CarryFinding>(), readings = carryReadings(samples)
  for (const [i, r] of readings.entries()) {
    if (r.aims || r.speed < RUNS) continue
    for (const side of [0, 1] as const) {
      const value = armShare(r, side), joint = side ? 'rightArm' : 'leftArm', before = found.get(joint)
      if (!Number.isFinite(value)) throw new Error('Invalid measurement at frame ' + r.frame)
      if (value >= LEAST_ARM) continue
      const seconds = i ? r.time - readings[i - 1].time : 0
      if (before) { before.least = Math.min(before.least, value); before.seconds += seconds }
      else found.set(joint, { stage: 'graph', symptom: 'still arm', joint, frame: r.frame, time: r.time, value, least: value, limit: LEAST_ARM, unit: 'of the leg', seconds })
    }
  }
  return [...found.values()].sort((a, b) => a.frame - b.frame)
}
