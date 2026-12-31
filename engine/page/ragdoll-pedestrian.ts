// A page-local walker has no body for the solver to hit. Sweep between actual mover answers
// (at 200 cells/s even 40 ms spans more than the whole 7-cell width of a walker).
import type { Person } from './people.ts'
import { RAGDOLL_KG, type RagdollLiveController } from './ragdoll-live.ts'
import { BONE, BONE_COUNT, RAGDOLL_MODE, type RagdollRenderPose, type Vec3 } from './ragdoll-bridge.ts'

/** Half the width of somebody standing (cells), how tall they are, and how far under their soles the road beside their kerb may be. */
const HALF_BODY = 2.2, HEIGHT = 17, KERB = 1.5
/** How thick the thrown body is there: at the hips and the chest, and along its limbs (cells). */
const TRUNK = 1.3, LIMB = 0.7
/** How far a limb reaches from the hips, at most (cells). */
const REACH = 14
/** Faster than this (cells a second) it takes their feet from under them; down to the slower it only makes them stumble. */
const MIN_SPEED = 40, STUMBLE_SPEED = 12
/** What of it is stopped by them: as many kilograms as this at its own speed, up to 15 m/s. A limb weighs less than a trunk.
 * A limb at `MIN_SPEED` is just over the 450 kg cells/s that knock somebody down (`RAGDOLL_KNOCKDOWN_IMPULSE`). */
const TRUNK_GIVES = 24, LIMB_GIVES = 12, MOST_SPEED = 150
/** A crowd takes no more than this share of its motion at once. */
const CROWD_TAKES = 0.6

type Knock = (p: Person, impulse: Vec3) => void

/**
 * Whom a thrown body met between two of the core's answers, by any part of it (#2590). Only the hips were looked at, and two
 * in three of those it rolled over with its legs, arms or head stood there as if nothing had been. Returns what they took
 * from it: as much as they were given.
 */
export function sweepRagdollPedestrians(
  before: RagdollRenderPose, after: RagdollRenderPose, people: Iterable<Person>,
  limp: ReadonlyMap<number, unknown>, knock: Knock, stumble?: Knock,
): Vec3 | undefined {
  if (before.id !== after.id || before.toldAt === undefined || after.toldAt === undefined) return
  const dt = after.toldAt - before.toldAt
  if (dt <= 0) return
  const [x, y, z] = before.pelvisPos
  const dx = after.pelvisPos[0] - x, dy = after.pelvisPos[1] - y, dz = after.pelvisPos[2] - z
  const distance = Math.hypot(dx, dy, dz), speed = distance / dt
  const fells = speed > MIN_SPEED + 1e-6 // allow for subtraction of clock values
  const strike = fells ? knock : speed > STUMBLE_SPEED ? stumble : undefined
  if (!strike) return
  const flat = dx * dx + dz * dz
  let taken = 0
  for (const p of people) {
    if (p.inCar || p.gettingUp || p.ragdollPose || p.down || limp.has(p.seed)) continue
    const ox = p.at[0] - x, oz = p.at[2] - z
    const near = flat ? Math.max(0, Math.min(1, (ox * dx + oz * dz) / flat)) : 0
    if (Math.hypot(ox - dx * near, oz - dz * near) > REACH + HALF_BODY + LIMB) continue
    const gives = meets(before, after, p.at)
    if (!gives) continue
    // (One that only makes them stumble must stay under what knocks somebody down.)
    const push = (fells ? gives : LIMB_GIVES - 1) * Math.min(speed, MOST_SPEED) / distance
    strike(p, [dx * push, dy * push, dz * push])
    // A shield or the live body limit can refuse the knockdown.
    if (limp.has(p.seed)) taken += push
  }
  if (!taken) return
  const share = -Math.min(taken, CROWD_TAKES * RAGDOLL_KG / dt)
  return [dx * share, dy * share, dz * share]
}

/** How many kilograms of it stop at somebody standing at `at`: the heaviest part that met them on its way, or none. */
function meets(before: RagdollRenderPose, after: RagdollRenderPose, at: Readonly<Vec3>): number {
  let most = 0
  for (let bone = 0; bone < BONE_COUNT; bone++) {
    const trunk = bone === BONE.Pelvis || bone === BONE.Chest, gives = trunk ? TRUNK_GIVES : LIMB_GIVES
    if (gives <= most || !before.limbs[bone]?.visible || !after.limbs[bone]?.visible) continue
    const from = before.limbs[bone].com, to = after.limbs[bone].com
    const dx = to[0] - from[0], dy = to[1] - from[1], dz = to[2] - from[2], flat = dx * dx + dz * dz
    const ox = at[0] - from[0], oz = at[2] - from[2]
    // Clip to the walker's height before finding the closest horizontal approach.
    const foot = at[1] - KERB - from[1], head = at[1] + HEIGHT - from[1]
    let lo = 0, hi = 1
    if (dy === 0) {
      if (foot > 0 || head < 0) continue
    } else {
      lo = Math.max(0, Math.min(foot / dy, head / dy))
      hi = Math.min(1, Math.max(foot / dy, head / dy))
      if (lo > hi) continue
    }
    const t = flat ? Math.max(lo, Math.min(hi, (ox * dx + oz * dz) / flat)) : lo
    if (Math.hypot(ox - dx * t, oz - dz * t) <= HALF_BODY + (trunk ? TRUNK : LIMB)) most = gives
  }
  return most
}

/** Retain only the last full pose per active body. A repeated render has no new path to sweep. */
export function createRagdollSweep(
  getRagdolls: () => RagdollLiveController, folkSeen: ReadonlyMap<number, Person>,
  limp: ReadonlyMap<number, unknown>, knock: Knock, stumble?: Knock,
) {
  const previous = new Map<number, RagdollRenderPose>()
  const sweepOne = (seed: number) => {
    const live = getRagdolls(), pose = live.poseFor(seed)
    if (!pose || pose.mode !== RAGDOLL_MODE.FullRagdoll) {
      previous.delete(seed)
      return
    }
    const before = previous.get(seed)
    if (before === pose) return
    previous.set(seed, pose)
    if (!before) return
    const recoil = sweepRagdollPedestrians(before, pose, folkSeen.values(), limp, knock, stumble)
    if (recoil) live.slow(seed, recoil)
  }

  return (player: number) => {
    for (const seed of previous.keys()) if (seed !== player && !limp.has(seed)) previous.delete(seed)
    sweepOne(player) // A bailout never enters the street's limp map.
    for (const seed of limp.keys()) sweepOne(seed)
  }
}
