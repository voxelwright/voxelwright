// Getting up off the ground with the recorded motion (#1405): which take answers how someone lies, and where the body
// must stand for that take to begin where they lie. A solver's ragdoll has no way to put a hand or a foot under itself,
// so raised by hand it floats; the take is fitted to it instead.
import { BONE, type RagdollRenderPose } from '../../engine/page/ragdoll-bridge.ts'
import type { CanonicalClipKey } from '../../engine/page/character-format.ts'

type Vec = readonly [number, number, number]
export type LyingOn = 'prone' | 'supine'

export interface RiseTake {
  readonly clip: CanonicalClipKey
  /** The part of the take that is played (its own seconds), and how long that takes here. */
  readonly from: number
  readonly to: number
  readonly seconds: number
  /** Where the hips lie as it begins and which way the head is from them (radians from +x towards +z), in cells with the
   * body standing at the origin and facing -z as it ends. `character-rise.mjs` holds them to the clip. */
  readonly hips: readonly [number, number]
  readonly head: number
  /** When the hands and then the body leave the floor (fractions of the whole take): until then they are held to it. */
  readonly handsLift: number
  readonly lifts: number
  /** Until when the shoes lie on the floor too (a fraction of the whole take), though the take has them over it. */
  readonly feetLie?: number
}

export const RISES: Readonly<Record<LyingOn, RiseTake>> = {
  prone: { clip: 'getUpProne', from: 0.4, to: 1.84, seconds: 1.25, hips: [-0.70, -3.77], head: -2.042, handsLift: 0.3, lifts: 0.43 },
  supine: { clip: 'getUpSupine', from: 0, to: 1.7, seconds: 1.7, hips: [5.33, 3.66], head: 0.729, handsLift: 0.5, lifts: 0.5, feetLie: 0.46 },
}

/** How far in they are on their feet, and one who asks to move may (of the whole rise). */
export const RISE_WALKS = 0.94
/** How far off someone with no room to stand up where they lie looks for it (cells). */
const CRAWLS = [8, 14, 20, 28]
/** The fastest they go as they do (cells a second): an easy walk. */
const CRAWL_SPEED = 12
/** The steepest ground a body is laid along (radians). */
const LIE_MOST = 0.45

export interface RisePlace {
  readonly on: LyingOn
  /** Where they will stand, and the way they will face. */
  readonly at: readonly [number, number, number]
  /** Where they would stand to begin with their hips where they lie. It is `at` unless something is in the way there. */
  readonly from: readonly [number, number, number]
  readonly yaw: number
  /** The lie of the ground under them, as a turn of the world's axes. */
  readonly frame: readonly [number, number, number, number]
}

/** Horizontal footprint (cells, ~30 cm character radius) checked at standing heights so knees, shins and hands clear walls and sills. */
const STAND_RADIUS = 3
const STAND_DIAG = STAND_RADIUS * Math.SQRT1_2
const STAND_RING: readonly (readonly [number, number])[] = [
  [0, 0],
  [STAND_RADIUS, 0],
  [STAND_DIAG, STAND_DIAG],
  [0, STAND_RADIUS],
  [-STAND_DIAG, STAND_DIAG],
  [-STAND_RADIUS, 0],
  [-STAND_DIAG, -STAND_DIAG],
  [0, -STAND_RADIUS],
  [STAND_DIAG, -STAND_DIAG],
]
const STAND_HEIGHTS = [3, 7, 11, 14] as const

/** Room in the world for someone's legs and chest at a place to stand, or (`lying`) only to crawl through. */
export function roomToStand(kind: (x: number, y: number, z: number) => number, [x, y, z]: Vec, lying = false): boolean {
  if (lying) return kind(Math.floor(x), Math.floor(y + 2), Math.floor(z)) === 0
  return STAND_HEIGHTS.every((up) => {
    const iy = Math.floor(y + up)
    return STAND_RING.every(([dx, dz]) => kind(Math.floor(x + dx), iy, Math.floor(z + dz)) === 0)
  })
}

/** Where the body stands for the rise that begins from this pose. `clear`: whether someone has room to stand there, or (`lying`) to crawl. */
export function placeRise(
  pose: Pick<RagdollRenderPose, 'pelvisPos' | 'yaw' | 'limbs'>,
  ground: (x: number, y: number, z: number) => number,
  clear: (at: Vec, lying?: boolean) => boolean = () => true,
): RisePlace {
  const [px, py, pz] = pose.pelvisPos, chest = pose.limbs[BONE.Chest], head = pose.limbs[BONE.Head]
  // A limb's frame is its right, up and back axes: lying with the back uppermost is lying prone.
  const on: LyingOn = (chest?.frame[7] ?? 1) >= 0 ? 'prone' : 'supine', take = RISES[on]
  const hx = head ? head.com[0] - px : 0, hz = head ? head.com[2] - pz : 0, long = Math.hypot(hx, hz)
  const yaw = long > 2 ? Math.atan2(hz, hx) - take.head : pose.yaw
  const c = Math.cos(yaw), s = Math.sin(yaw)
  const tx = -(c * take.hips[0] - s * take.hips[1]), tz = -(s * take.hips[0] + c * take.hips[1])
  let at: [number, number, number] = [px, ground(px, py + 4, pz), pz]
  const under = at[1]
  // Nearer to where the hips lie if something stands where the feet would come down. Under something too low to stand up
  // in, the nearest place out from under it that can be crawled to, on the side their feet are.
  const spots: [number, number][] = [1, 0.6, 0.3, 0].map((part) => [tx * part, tz * part])
  const feet = Math.atan2(tz, tx)
  for (const far of CRAWLS) for (const k of [0, 1, -1, 2, -2, 3, -3, 4]) spots.push([Math.cos(feet + k * Math.PI / 4) * far, Math.sin(feet + k * Math.PI / 4) * far])
  for (const [dx, dz] of spots) {
    const x = px + dx, z = pz + dz, to: [number, number, number] = [x, ground(x, py + 4, z), z]
    if (Math.abs(to[1] - at[1]) >= 6 || !clear(to)) continue
    const steps = Math.ceil(Math.hypot(dx, dz) / 2), from = at
    if (!Array.from({ length: steps }, (_, i) => (i + 1) / steps).every((u) => clear([px + dx * u, from[1] + (to[1] - from[1]) * u, pz + dz * u], true))) continue
    at = to
    break
  }
  // The ground from under the head to under the feet, and across.
  const ux = long > 2 ? hx / long : 1, uz = long > 2 ? hz / long : 0
  const rise = (dx: number, dz: number, far: number) => (ground(px + dx * far, py + 4, pz + dz * far) - ground(px - dx * far, py + 4, pz - dz * far)) / (2 * far)
  const along = rise(ux, uz, 6), across = rise(-uz, ux, 2)
  const gx = along * ux - across * uz, gz = along * uz + across * ux, steep = Math.hypot(gx, gz)
  const lean = Math.min(LIE_MOST, Math.atan(steep)), k = steep > 1e-4 ? Math.sin(lean / 2) / steep : 0
  const from: Vec = at[0] === px + tx && at[2] === pz + tz ? at : [px + tx, under, pz + tz]
  return { on, at, from, yaw, frame: [-gz * k, 0, gx * k, Math.cos(lean / 2)] }
}

/** Where the body stands so far into the rise (of the whole): off to where there is room as they push themselves up, and
 * there by the time they may walk. Set down there at once, they shot over the road as the ragdoll let go. */
export function riseAt({ from, at }: RisePlace, u: number): [number, number, number] {
  const x = Math.max(0, Math.min(1, u / RISE_WALKS)), k = x * x * (3 - 2 * x)
  return [from[0] + (at[0] - from[0]) * k, from[1] + (at[1] - from[1]) * k, from[2] + (at[2] - from[2]) * k]
}

/** How long the rise takes: longer if they have far to crawl, so that they never go faster than someone can (seconds). */
export const riseSeconds = ({ on, from, at }: RisePlace): number =>
  Math.max(RISES[on].seconds, (1.5 * Math.hypot(at[0] - from[0], at[2] - from[2])) / (CRAWL_SPEED * RISE_WALKS))

/** The ground under somebody who gets up may sink by this much before it holds them no longer (cells): a step down. */
const SINKS = 1.5
/** Their hips may lie this much higher than their feet will stand (cells), on a hillside. */
const UPHILL = 8
/** In so many places on their way up it is known what they began on. */
const LOOKS = 16
/** Round the one place that bears them, for a hole too small to fall into (cells). */
const ROUND: readonly (readonly [number, number])[] = [[1.5, 0], [-1.5, 0], [0, 1.5], [0, -1.5]]

/** Whether the ground still bears them so far into the rise (of the whole), asked from the moment it begins: under their hips
 * until the body leaves the floor, and from then on under their feet. The take goes on by its clock whatever is under it, and
 * with the floor gone they got up on nothing. */
export function riseBorne(place: RisePlace, ground: (x: number, y: number, z: number) => number): (u: number) => boolean {
  const { hips, lifts } = RISES[place.on], c = Math.cos(place.yaw), s = Math.sin(place.yaw)
  const bears = (k: number): Vec => {
    const [x, y, z] = riseAt(place, k / LOOKS)
    return k / LOOKS < lifts ? [x + c * hips[0] - s * hips[1], y, z + s * hips[0] + c * hips[1]] : [x, y, z]
  }
  // (Looked down for from the first air over it: uphill that is higher than they lie, and a low ceiling may be just over them.)
  const began = Array.from({ length: LOOKS + 1 }, (_, k) => {
    const [x, y, z] = bears(k)
    let from = y + 0.5, top = ground(x, from, z)
    while (top > from && from < y + UPHILL) { from++; top = ground(x, from, z) }
    // (And no higher than it is: downhill of their feet a kerb beside them would be under where it was asked from.)
    return { from: Math.min(from, top + 0.5), top }
  })
  return (u) => {
    const k = Math.round(Math.max(0, Math.min(1, u)) * LOOKS), [x, , z] = bears(k), { from, top } = began[k]!
    // (A wall or a kerb beside them is told as ground just over where it was asked from, and nobody lies on that.)
    return ground(x, from, z) >= top - SINKS || ROUND.some(([dx, dz]) => {
      const beside = ground(x + dx, from, z + dz)
      return beside <= from && Math.abs(beside - top) <= SINKS
    })
  }
}

/** The lie of the ground, stood up out of as the feet come under the body. */
export function riseFrame(lie: RisePlace['frame'], u: number): [number, number, number, number] {
  const x = Math.max(0, Math.min(1, (u - 0.3) / 0.45)), k = 1 - x * x * (3 - 2 * x)
  const half = Math.acos(Math.min(1, lie[3])) * k, l = Math.hypot(lie[0], lie[2]) || 1
  return [lie[0] / l * Math.sin(half), 0, lie[2] / l * Math.sin(half), Math.cos(half)]
}
