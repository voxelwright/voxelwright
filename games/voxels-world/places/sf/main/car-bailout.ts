// Jumping out of a car that is going too fast to stop for it (#1405). The door is thrown open, the core launches the
// player from the car's own body at its own velocity (`Ragdoll::bailing`), and they tumble over the real ground until
// they are on their feet again. `car-entry-runtime.ts` draws them and holds the camera while it lasts.
import { computeCarEntryAnchors, rotateQuat, DOOR_OPEN_MAX_RAD, CAR_ENTRY_MAX_TILT_COS, type CarEntryTarget } from '../../../../../engine/page/car-entry.ts'
import type { Thing } from '../../../../../engine/page/living.ts'
import type { PlayerDamage } from '../../../../../engine/page/damage-events.ts'
import { playClock } from '../../../../../engine/page/play-clock.ts'
import type { RagdollLiveController, RagdollMoverCallbacks } from '../../../../../engine/page/ragdoll-live.ts'
import { RAGDOLL_MODE, type RagdollRenderPose } from '../../../../../engine/page/ragdoll-bridge.ts'
import type { Bail } from '../../../../../engine/page/worker-messages.ts'

type Vec = [number, number, number]

/** The player's key among the ragdolls, which are otherwise known by their person's seed (never negative). */
export const PLAYER_RAGDOLL = -1
/** The slowest a car goes (cells a second, about 4 km/h) for leaving it in motion to be a jump. */
export const BAIL_LEAST_SPEED = 12
/** How long the door takes to fly open, and when in that the player goes (seconds). */
const DOOR_SECONDS = 0.16, GO_AT = 0.1
/** How fast it shuts (radians a second): in the wind of the road behind them, and pulled to when something is in the way. */
const DOOR_SHUTS = 2.2, DOOR_PULLED = 8
/** How hard they push off (cells a second): away from the car, and up. */
const PUSH_OUT = 28, PUSH_UP = 14
/** How far off the flank their middle starts (cells): clear of the body with their arms over their head. */
const OFF_FLANK = 5
/** The way they face, turned outward from the car's front (radians). */
const FACE_OUT = 0.6
/** With no answer or no pose by then (seconds), the jump is off. */
const ANSWER_SECONDS = 1
/** Over this long the hardest change of speed is taken as one blow (seconds). */
const BLOW_SECONDS = 0.1
/** Slower than this (cells a second) a player who asks to move is let up at once. */
const UP_SPEED = 18
/** The longest anyone is left to tumble (seconds). */
const TUMBLE_MOST = 8

export interface CarBailoutDeps {
  readonly ragdolls: () => Pick<RagdollLiveController, 'adopt' | 'forget' | 'poseFor' | 'requestStandUp'> | null
  /** Asks the core to throw the player out: their ragdoll's id, or 0 where there is no room. Null where nobody can be (a shared world). */
  readonly throwOut: ((bail: Bail) => Promise<number>) | null
  readonly limbs: () => RagdollMoverCallbacks | null
  /** A car's middle of mass (cells). */
  readonly middleOf: (thing: Thing) => readonly number[] | null
  readonly hurt: (hit: PlayerDamage, at: { x: number; z: number }) => void
}

export interface CarBailout {
  /** Whether the player is on the way out of `thing` this way, from the key to the moment they leave the seat. */
  leaving(thing: Thing): boolean
  /** Begins, if this car can be jumped out of. */
  start(thing: Thing, target: CarEntryTarget): boolean
  /** Moves on towards leaving: `wait` in the seat, `go` (the body is out there), or `no` room on either side. */
  step(): 'wait' | 'go' | 'no'
  /** They have left the seat: from here `pose` is theirs. */
  out(): void
  readonly tumbling: boolean
  /** The body now, or null once they are up (`stoodAt` says where). */
  pose(wantsUp: boolean): RagdollRenderPose | null
  readonly stoodAt: RagdollRenderPose | null
  /** The seat's door, as it swings behind them. */
  frame(dt: number): void
  stop(): void
}

export function createCarBailout(deps: CarBailoutDeps): CarBailout {
  let thing: Thing | null = null, target: CarEntryTarget | null = null
  let began = 0, stepped = 0, side: 1 | -1 = -1, asked = false, refused = false, id = 0, out = false, left = 0, run = 0
  let last: RagdollRenderPose | null = null, stood: RagdollRenderPose | null = null
  let door: Thing | null = null, doorSide: 1 | -1 = -1, doorAngle = 0, shutting = false
  const trail: { t: number; at: Vec }[] = []
  let hardest = 0, lastBlow = 0
  const now = () => playClock.now() / 1000

  const swing = (angle: number) => {
    doorAngle = angle
    if (!door) return
    if (doorSide < 0) door.doorFL = angle
    else door.doorFR = angle
  }
  const shut = () => { shutting = door !== null }

  /** Where they leave by, on `side`, from the car's middle of mass, and how they push off: the world's axes. */
  const launch = (): Bail | null => {
    const sample = target?.sample()
    const com = thing && deps.middleOf(thing)
    if (!thing || !target || !sample?.alive || !com) return null
    const anc = computeCarEntryAnchors(target.spec)
    const front = rotateQuat(sample.rot, anc.frontLocal), right = rotateQuat(sample.rot, anc.rightLocal)
    const flat = Math.hypot(right[0], right[2]) || 1, rx = right[0] / flat * side, rz = right[2] / flat * side
    // Beside the driver's seat and low: the soles on the road the car's box stands on.
    const size = target.spec.size, centre: Vec = [size[0] / 2, size[1] / 2, size[2] / 2]
    const along = [0, 1, 2].reduce((n, k) => n + (anc.seatLocal[k] - centre[k]) * anc.frontLocal[k], 0)
    const at = sample.placeLocal([
      centre[0] + anc.frontLocal[0] * along, 0.5, centre[2] + anc.frontLocal[2] * along])
    const reach = anc.halfWide + OFF_FLANK
    const face = Math.atan2(front[0], -front[2]) + side * FACE_OUT
    return {
      car: thing.id, yaw: face,
      off: [at[0] + rx * reach - com[0], at[1] - com[1], at[2] + rz * reach - com[2]],
      push: [rx * PUSH_OUT, PUSH_UP, rz * PUSH_OUT],
    }
  }

  const ask = () => {
    const bail = launch()
    asked = true
    if (!bail || !deps.throwOut) { refused = true; return }
    const mine = run
    void deps.throwOut(bail).then((got) => {
      if (mine !== run || !thing) return
      const limbs = deps.limbs(), dolls = deps.ragdolls()
      if (got && limbs && dolls) {
        id = got
        dolls.adopt(PLAYER_RAGDOLL, got, { ...limbs, onSettled: (_who, pose) => { if (mine === run) stood = pose } })
      } else if (side < 0) {
        // Something stands against the driver's door: the other one.
        side = 1; asked = false
        shut()
      } else refused = true
    }, () => { if (mine === run) refused = true })
  }

  const stop = () => {
    run++
    if (id) deps.ragdolls()?.forget(PLAYER_RAGDOLL)
    // (Still in the seat, nothing runs the door after this.)
    if (out) shut()
    else if (thing) { swing(0); door = null; shutting = false }
    thing = null; target = null; asked = refused = out = false; id = 0; last = stood = null
    trail.length = 0
  }

  /** What the ground, a wall or a car did to them: the hardest change of speed yet, told once as it rises. */
  const felt = (pose: RagdollRenderPose, t: number) => {
    trail.push({ t, at: [...pose.pelvisPos] })
    while (trail.length > 2 && t - trail[0].t > 2 * BLOW_SECONDS) trail.shift()
    const mid = trail.find((p) => t - p.t <= BLOW_SECONDS)!, first = trail[0]
    if (t - mid.t < BLOW_SECONDS * 0.5 || mid.t - first.t < BLOW_SECONDS * 0.5) return
    const speedAt = (a: typeof first, b: typeof first) => a.at.map((v, k) => (b.at[k] - v) / (b.t - a.t))
    const before = speedAt(first, mid), after = speedAt(mid, trail[trail.length - 1])
    const blow = Math.hypot(...after.map((v, k) => v - before[k]))
    if (blow < hardest + 15 || blow < 40) return
    deps.hurt({ kind: 'bailout', speed: blow, had: hardest }, { x: pose.pelvisPos[0], z: pose.pelvisPos[2] })
    if (t - lastBlow > 0.12) deps.limbs()?.combatAudio?.bluntHit({ at: pose.pelvisPos, material: 'flesh' })
    hardest = blow; lastBlow = t
  }

  return {
    leaving: (t) => thing === t && !out,
    start(t, next) {
      const sample = next.sample(), anc = computeCarEntryAnchors(next.spec)
      if (!deps.throwOut || !deps.ragdolls() || !deps.limbs() || thing || !anc.hasDoor || !sample?.alive) return false
      if (sample.speed < BAIL_LEAST_SPEED || rotateQuat(sample.rot, [0, 1, 0])[1] < CAR_ENTRY_MAX_TILT_COS) return false
      run++
      thing = t; target = next; began = stepped = now(); side = -1; hardest = 0; lastBlow = 0
      return true
    },
    step() {
      if (!thing) return 'no'
      const t = now() - began, dt = now() - stepped
      stepped = now()
      if (refused) { if (door) swing(Math.max(0, doorAngle - dt * DOOR_PULLED)); return 'no' }
      if (door !== thing || doorSide !== side || shutting) { if (door !== thing || doorSide !== side) swing(0); door = thing; doorSide = side; shutting = false }
      swing(Math.max(doorAngle, DOOR_OPEN_MAX_RAD * Math.min(1, t / DOOR_SECONDS)))
      if (!asked && t >= GO_AT) ask()
      if (refused || t > ANSWER_SECONDS) { refused = true; return 'no' }
      return id && deps.ragdolls()?.poseFor(PLAYER_RAGDOLL) ? 'go' : 'wait'
    },
    out() { out = true; left = now(); shut() },
    get tumbling() { return out },
    pose(wantsUp) {
      const t = now(), pose = stood ? null : deps.ragdolls()?.poseFor(PLAYER_RAGDOLL) ?? null
      if (!pose) { stood ??= last; return null }
      // (From the seat this is asked once, to know where the body is: their time out there has not begun.)
      if (out && pose !== last) {
        felt(pose, t)
        const was = trail[trail.length - 2], is = trail[trail.length - 1]
        const speed = was ? Math.hypot(...is.at.map((v, k) => v - was.at[k])) / Math.max(1e-3, is.t - was.t) : Infinity
        if (pose.mode === RAGDOLL_MODE.FullRagdoll && ((wantsUp && speed < UP_SPEED && t - left > 0.5) || t - left > TUMBLE_MOST)) void deps.ragdolls()?.requestStandUp(PLAYER_RAGDOLL)
      }
      last = pose
      return pose
    },
    get stoodAt() { return stood },
    frame(dt) {
      if (!shutting || !door) return
      swing(Math.max(0, doorAngle - dt * DOOR_SHUTS))
      if (doorAngle === 0) { door = null; shutting = false }
    },
    stop,
  }
}
