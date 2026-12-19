// A page-local walker has no body for the solver to hit. Sweep between actual mover answers
// (at 200 cells/s even 40 ms spans more than the whole 7-cell width of a walker).
import type { Person } from './people.ts'
import type { RagdollLiveController } from './ragdoll-live.ts'
import { RAGDOLL_MODE, type RagdollRenderPose, type Vec3 } from './ragdoll-bridge.ts'

const RADIUS = 3.5, HEIGHT = 17, MIN_SPEED = 40 // cells, cells, cells/s

/** Return one glancing recoil for the segment, even when it crossed a crowd. */
export function sweepRagdollPedestrians(
  before: RagdollRenderPose, after: RagdollRenderPose, people: Iterable<Person>,
  limp: ReadonlyMap<number, unknown>, knock: (p: Person, impulse: Vec3) => void,
): Vec3 | undefined {
  if (before.id !== after.id || before.toldAt === undefined || after.toldAt === undefined) return
  const dt = after.toldAt - before.toldAt
  if (dt <= 0) return
  const [x, y, z] = before.pelvisPos
  const dx = after.pelvisPos[0] - x, dy = after.pelvisPos[1] - y, dz = after.pelvisPos[2] - z
  const distance = Math.hypot(dx, dy, dz), speed = distance / dt
  if (speed <= MIN_SPEED + 1e-6) return // allow for subtraction of clock values
  const flat = dx * dx + dz * dz
  // Transfer 12 kg at up to 10 m/s. Just over 40 cells/s this clears the 450 kg cells/s
  // knockdown threshold. Only a quarter returns through the tumbling body's hips.
  const scale = 12 * Math.min(speed, 100) / distance
  let struck = false
  for (const p of people) {
    if (p.inCar || p.gettingUp || p.ragdollPose || p.down || limp.has(p.seed)) continue
    const ox = p.at[0] - x, oy = p.at[1] - y, oz = p.at[2] - z
    // Clip to the walker's height before finding the closest horizontal approach.
    let lo = 0, hi = 1
    if (dy === 0) {
      if (oy > 0 || oy < -HEIGHT) continue
    } else {
      const feet = oy / dy, head = (oy + HEIGHT) / dy
      lo = Math.max(0, Math.min(feet, head))
      hi = Math.min(1, Math.max(feet, head))
      if (lo > hi) continue
    }
    const t = flat ? Math.max(lo, Math.min(hi, (ox * dx + oz * dz) / flat)) : lo
    if ((ox - dx * t) ** 2 + (oz - dz * t) ** 2 > RADIUS ** 2) continue
    knock(p, [dx * scale, dy * scale, dz * scale])
    // A shield or the live body limit can refuse the knockdown.
    if (limp.has(p.seed)) struck = true
  }
  if (struck) return [-dx * scale / 4, -dy * scale / 4, -dz * scale / 4]
}

/** Retain only the last full pose per active body. A repeated render has no new path to sweep. */
export function createRagdollSweep(
  getRagdolls: () => RagdollLiveController, folkSeen: ReadonlyMap<number, Person>,
  limp: ReadonlyMap<number, unknown>, knockByVehicle: (p: Person, impulse: Vec3) => void,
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
    const recoil = sweepRagdollPedestrians(before, pose, folkSeen.values(), limp, knockByVehicle)
    if (recoil) live.nudge(seed, recoil)
  }

  return (player: number) => {
    for (const seed of previous.keys()) if (seed !== player && !limp.has(seed)) previous.delete(seed)
    sweepOne(player) // A bailout never enters the street's limp map.
    for (const seed of limp.keys()) sweepOne(seed)
  }
}
