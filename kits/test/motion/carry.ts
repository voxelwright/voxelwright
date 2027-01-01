// Does an arm still go with a striding body (#2962)? With a pistol carried low the gun hand can hang still beside the hip
// while the legs run. Everything here is read from ten joints, so a raw recording, a fitted take and a drawn pose are
// measured alike, and only relative to the body: a turn or a slope is not a swing.
import { limbRigFor } from '../../characters/character-ik.ts'
import type { CharacterAsset } from '../../../engine/page/character-format.ts'

type Point = readonly number[]
/** Left, then right (cm, Y up). Any one frame of reference will do for all of them. */
export interface CarryJoints { hips: readonly Point[]; shoulders: readonly Point[]; elbows: readonly Point[]; wrists: readonly Point[]; ankles: readonly Point[] }
/** `speed`: over the ground (m/s). `heading`: which way the body faces in the world (radians), where that is not in the joints. `aims`: the weapon is up on purpose, in the sights or firing, and its arms are meant to be still. */
export interface CarrySample { time: number; speed: number; heading?: number; aims?: boolean; joints: CarryJoints }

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
/**
 * The least of it that is the wrist's own: with the elbow's in the same sum, a hand held beside the hip passed while its elbow
 * moved. 0.103 in `arc-jog-tight-b-left`, the inner arm of a tight turn again.
 */
export const LEAST_WRIST = 0.1
/**
 * The least of that path that is fore and aft, or the arm only flaps. Low, as the inner arm of a tight turn is carried out
 * and hardly goes: 0.088 in `arc-jog-tight`, 0.106 in `arc-jog-tight-b`, 0.159 in `arc-jog-wide`, then 0.22 and more.
 */
export const LEAST_SWING = 0.08
/**
 * How far an arm may go with the leg of its own side: their correlation fore and aft over a window, -1 for an arm that runs
 * against it. Recorded runners stay under -0.15, but for a quarter turn at a sprint (`turn-sprint-90-c`: 0.02).
 * It is asked of one that runs on: who turns further than `TURNS` in a window changes feet, and the arms catch up with that.
 */
export const MOST_WITH = 0.1, TURNS = 60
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
  /** How much of an arm's path, elbow and wrist, is fore and aft (cm), and how that goes with the ankle of its own side (-1 to 1). */
  swings: [number, number]
  withLeg: [number, number]
  /** How far the body turns on its way in the window (degrees). */
  turns: number
}

/** Every window of a run of poses. */
export function carryReadings(samples: readonly CarrySample[]): CarryReading[] {
  const seen = samples.map(({ joints: j }) => {
    const yaw = ([l, r]: readonly Point[]) => Math.atan2(r[2] - l[2], r[0] - l[0])
    const hips = yaw(j.hips), by = yaw(j.shoulders) - hips, twist = Math.atan2(Math.sin(by), Math.cos(by))
    // Half way between the two, as they swing about it.
    const c = Math.cos(hips + twist / 2), s = Math.sin(hips + twist / 2)
    const from = (to: Point, o: Point) => { const x = to[0] - o[0], z = to[2] - o[2]; return [x * c + z * s, to[1] - o[1], z * c - x * s] }
    return [twist * DEGREES, ...[0, 1].flatMap((k) => [from(j.ankles[k], j.hips[k]), from(j.elbows[k], j.shoulders[k]), from(j.wrists[k], j.shoulders[k])]).flat()]
  })
  // (The middle of three frames, or one that is out holds its range open for a whole window.)
  const mid = (a: number, b: number, c: number) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), c))
  const rows = seen.length < 3 ? seen : seen.map((_, i) => { const k = Math.max(1, Math.min(seen.length - 2, i)); return seen[k].map((v, c) => mid(seen[k - 1][c], v, seen[k + 1][c])) })
  const out: CarryReading[] = []
  for (let end = 0, start = 0; end < rows.length; end++) {
    const over = samples[end].time - WINDOW + 1e-6
    if (samples[0].time > over) continue
    while (start + 1 < end && samples[start + 1].time <= over) start++
    const range = (k: number) => { let a = Infinity, b = -Infinity; for (let i = start; i <= end; i++) { a = Math.min(a, rows[i][k]); b = Math.max(b, rows[i][k]) } return b - a }
    const moved = (k: number) => Math.hypot(range(k), range(k + 1), range(k + 2))
    const swung = (k: number) => range(k + 5) + range(k + 8)
    /** How the elbow and the wrist together go with the ankle, fore and aft. */
    const withLeg = (k: number) => {
      let n = 0, a = 0, l = 0, aa = 0, ll = 0, al = 0
      for (let i = start; i <= end; i++) { const arm = rows[i][k + 5] + rows[i][k + 8], leg = rows[i][k + 2]; n++; a += arm; l += leg; aa += arm * arm; ll += leg * leg; al += arm * leg }
      const both = (aa - a * a / n) * (ll - l * l / n)
      return both > 1e-9 ? (al - a * l / n) / Math.sqrt(both) : 0
    }
    let aims = false, speed = Infinity, heading = 0, least = 0, most = 0
    for (let i = start; i <= end; i++) { aims ||= !!samples[i].aims; speed = Math.min(speed, samples[i].speed); if (i > start) { const by = (samples[i].heading ?? 0) - (samples[i - 1].heading ?? 0); heading += Math.atan2(Math.sin(by), Math.cos(by)); least = Math.min(least, heading); most = Math.max(most, heading) } }
    out.push({ frame: end, time: samples[end].time, aims, speed, legs: [moved(1), moved(10)], elbows: [moved(4), moved(13)], wrists: [moved(7), moved(16)], twist: range(0), swings: [swung(1), swung(10)], withLeg: [withLeg(1), withLeg(10)], turns: (most - least) * DEGREES })
  }
  return out
}

export interface CarryFinding {
  stage: 'graph'; symptom: 'still arm' | 'still hand' | 'sideways arm' | 'arm with its own leg'; joint: 'leftArm' | 'rightArm'
  /** The first window past the limit, and the worst of all. */
  frame: number; time: number; value: number; worst: number; limit: number; unit: 'of the leg' | 'correlation'
  /** For how long windows were past it (seconds). */
  seconds: number
}

/** How much of the legs' swing an arm has, and how much of that is fore and aft. */
export const armShare = (r: CarryReading, side: 0 | 1): number => (r.elbows[side] + r.wrists[side]) / Math.max(...r.legs)
export const wristShare = (r: CarryReading, side: 0 | 1): number => r.wrists[side] / Math.max(...r.legs)
export const swingShare = (r: CarryReading, side: 0 | 1): number => r.swings[side] / Math.max(...r.legs)

/** Where a running body carries an arm as no recorded runner does: still, with a still hand, only sideways, or along with the leg of its side. An aim is left out. */
export function diagnoseCarry(samples: readonly CarrySample[]): CarryFinding[] {
  const found = new Map<string, CarryFinding>(), readings = carryReadings(samples)
  for (const [i, r] of readings.entries()) {
    if (r.aims || r.speed < RUNS) continue
    for (const side of [0, 1] as const) {
      const share = armShare(r, side), hand = wristShare(r, side), swing = swingShare(r, side), along = r.withLeg[side], joint = side ? 'rightArm' : 'leftArm'
      if (![share, hand, swing, along, r.turns].every(Number.isFinite)) throw new Error('Invalid measurement at frame ' + r.frame)
      // (One fault for a window: an arm that hangs still has no way it goes.)
      const fault = share < LEAST_ARM ? { symptom: 'still arm', value: share, limit: LEAST_ARM, unit: 'of the leg' } as const
        : hand < LEAST_WRIST ? { symptom: 'still hand', value: hand, limit: LEAST_WRIST, unit: 'of the leg' } as const
        : swing < LEAST_SWING ? { symptom: 'sideways arm', value: swing, limit: LEAST_SWING, unit: 'of the leg' } as const
        : along > MOST_WITH && r.turns <= TURNS ? { symptom: 'arm with its own leg', value: along, limit: MOST_WITH, unit: 'correlation' } as const : null
      if (!fault) continue
      const seconds = i ? r.time - readings[i - 1].time : 0, key = joint + fault.symptom, before = found.get(key)
      if (before) { before.worst = fault.unit === 'correlation' ? Math.max(before.worst, fault.value) : Math.min(before.worst, fault.value); before.seconds += seconds }
      else found.set(key, { stage: 'graph', joint, frame: r.frame, time: r.time, worst: fault.value, seconds, ...fault })
    }
  }
  return [...found.values()].sort((a, b) => a.frame - b.frame)
}
