// Jumping out of a car that is going too fast to stop for it (#1405). The door is thrown open, the core launches the
// player from the car's own body at its own velocity (`Ragdoll::bailing`), and they tumble over the real ground. Once
// they are slow the ragdoll is let go and the recorded rise takes over from where they lie (`character-rise.ts`).
// `car-entry-runtime.ts` draws them and holds the camera while it lasts.
import { computeCarEntryAnchors, rotateQuat, doorOpenRad, sideOfSeat, CAR_ENTRY_MAX_TILT_COS, type CarEntryTarget, type CarSeat } from '../../../../../engine/page/car-entry.ts'
import type { Thing } from '../../../../../engine/page/living.ts'
import type { PlayerDamage } from '../../../../../engine/page/damage-events.ts'
import type { RagdollLiveController, RagdollMoverCallbacks } from '../../../../../engine/page/ragdoll-live.ts'
import type { Tumble } from '../../../../../engine/page/person.ts'
import { RAGDOLL_MODE, type RagdollRenderPose } from '../../../../../engine/page/ragdoll-bridge.ts'
import type { Bail } from '../../../../../engine/page/worker-messages.ts'
import { getActiveSimClock } from '../../../../../engine/runtime/sim-clock.ts'
import { placeRise, riseAt, riseFrame, riseSeconds, RISES, RISE_WALKS, type RisePlace } from '../../../../../kits/characters/character-rise.ts'
import { SEA } from '../../../../../engine/page/swim.ts'
import { ROOM } from './folk-rise.ts'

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
/** How much higher than the car's underside the ground beside it may be to land on (cells). */
const BESIDE_RISES = 7
/** The way they face, turned outward from the car's front (radians). */
const FACE_OUT = 0.6
/** With no answer or no pose by then (seconds), the jump is off. */
const ANSWER_SECONDS = 1
/** Over this long the hardest change of speed is taken as one blow (seconds). */
const BLOW_SECONDS = 0.1
/** Slower than this (cells a second), with their hips this near the ground (cells), a player who asks to move is let up at once. */
const UP_SPEED = 18, LIES_LOW = 6
/** The longest anyone is left to tumble (seconds), whatever became of the ragdoll: one that lost a limb, or that the core let go, never says it is done. */
const TUMBLE_MOST = 8
/** How far ahead a car that rolls is looked at for a place to get up in (seconds): until they can walk off from there. */
const LOOKS_AHEAD = Math.max(RISES.prone.seconds, RISES.supine.seconds) * RISE_WALKS
/** The longest they lie (seconds) because there is a car wherever they could stand: one may have broken down there. */
const WAITS_MOST = 12
/** A street car this near to where they would come out of the door (cells) stands against it. */
const AGAINST_DOOR = 1.5

/** A body afloat has its feet this far under the sea (`AFLOAT` in the core's walker.rs), and one beside a sunk car its middle level with the car's (cells). */
const FEET_AFLOAT = 14, FEET_UNDER_MIDDLE = 7

/**
 * Where the feet of someone who leaves a car in the sea go (#2372): into the water by their own door, by the other one, past
 * the tail or the nose, or over whatever is uppermost. It asks for no ground and no level car, only for no wall there, and it
 * measures from the car as it lies, so that on its side or its nose they still come out clear of it. Null where all is walled.
 */
export function waterBeside(target: CarEntryTarget, seat: CarSeat, ground: CarBailoutDeps['ground'], clear: (at: Vec) => boolean): Vec | null {
  const sample = target.sample()
  if (!sample?.alive) return null
  const { size } = target.spec, anc = computeCarEntryAnchors(target.spec, seat, sideOfSeat(seat)), mid = sample.center
  const axes = ([[1, 0, 0], [0, 1, 0], [0, 0, 1]] as Vec[]).map((axis) => rotateQuat(sample.rot, axis))
  /** From the car's middle to its furthest corner along a way. */
  const reach = (way: Vec) => axes.reduce((far, axis, k) => far + Math.abs(axis[0] * way[0] + axis[1] * way[1] + axis[2] * way[2]) * size[k] / 2, 0)
  const front = rotateQuat(sample.rot, anc.frontLocal), right = rotateQuat(sample.rot, anc.rightLocal)
  // One of the two may point straight up or down, never both.
  const [rx, rz] = Math.hypot(right[0], right[2]) > 0.3 ? [right[0], right[2]] : [-front[2], front[0]], flat = Math.hypot(rx, rz)
  const out: Vec = [rx / flat * -anc.mirror, 0, rz / flat * -anc.mirror]
  const ahead: Vec = [out[2] * -anc.mirror, 0, out[0] * anc.mirror]
  const sill = sample.placeLocal(anc.seatLocal), along = (sill[0] - mid[0]) * ahead[0] + (sill[2] - mid[2]) * ahead[2]
  const back = (way: Vec): Vec => [-way[0], 0, -way[2]]
  for (const [way, by] of [[out, along], [back(out), along], [back(ahead), 0], [ahead, 0]] as const) {
    const off = reach(way) + OFF_FLANK, x = mid[0] + way[0] * off + ahead[0] * by, z = mid[2] + way[2] * off + ahead[2] * by
    const low = Math.min(SEA - FEET_AFLOAT, mid[1] - FEET_UNDER_MIDDLE), floor = ground(x, low + FEET_AFLOAT, z)
    const at: Vec = [x, Math.max(low, floor), z]
    if (floor <= low + FEET_AFLOAT && clear(at)) return at
  }
  const over: Vec = [mid[0], mid[1] + reach([0, 1, 0]) + 1, mid[2]]
  return clear(over) ? over : null
}

export interface CarBailoutDeps {
  readonly ragdolls: () => Pick<RagdollLiveController, 'adopt' | 'expect' | 'forget' | 'poseFor'> | null
  /** Asks the core to throw the player out: their ragdoll's id, or 0 where there is no room. Null where nobody can be (a shared world). */
  readonly throwOut: ((bail: Bail) => Promise<number>) | null
  readonly limbs: () => RagdollMoverCallbacks | null
  /** A car's middle of mass (cells). */
  readonly middleOf: (thing: Thing) => readonly number[] | null
  /** The top of what is under a place, and whether someone has room to stand there (cells). */
  readonly ground: (x: number, y: number, z: number) => number
  readonly clear?: (at: readonly [number, number, number], lying?: boolean) => boolean
  /** Whether a car stands there or will have rolled there within so many seconds (`Street.carAt`). */
  readonly carAt?: (x: number, y: number, z: number, radius: number, seconds: number) => boolean
  readonly hurt: (hit: PlayerDamage, at: { x: number; z: number }) => void
}

export interface CarBailout {
  /** Whether the player is on the way out of `thing` this way, from the key to the moment they leave the seat. */
  leaving(thing: Thing): boolean
  /** The car they were in was struck. `hit` hurts whoever sits in it: them, unless the core has thrown them out or is about to. */
  crashed(hit: () => void): void
  /** Begins, if this car can be jumped out of. */
  start(thing: Thing, target: CarEntryTarget): boolean
  /** Moves on towards leaving: `wait` in the seat, `go` (the body is out there), or `no` room on either side. */
  step(): 'wait' | 'go' | 'no'
  /** They have left the seat: from here `pose` is theirs. */
  out(): void
  readonly tumbling: boolean
  /** The body now, then their getting up, or null once they can walk. */
  pose(wantsUp: boolean): Tumble | null
  /** The seat's door, as it swings behind them. */
  frame(dt: number): void
  stop(): void
}

export function createCarBailout(deps: CarBailoutDeps): CarBailout {
  let thing: Thing | null = null, target: CarEntryTarget | null = null
  let began = 0, stepped = 0, side: 1 | -1 = -1, asked = false, refused = false, id = 0, out = false, left = 0, run = 0
  let last: RagdollRenderPose | null = null, rise: RisePlace | null = null, rose = 0, stands = false
  /** Slow and on the ground when they were last told of: at rest the core says no more about them. */
  let slow = false
  /** What the car was struck with while the core was asked to throw them out: theirs only if it does not. */
  let crash: (() => void) | null = null
  /** The car whose doors these are, how far the left and the right one stand open, and when the one they leave by began to. */
  let door: Thing | null = null, opening = false, shutting = false, opened = 0, wide = 0
  const doors = { [-1]: 0, [1]: 0 }
  const trail: { t: number; at: Vec }[] = []
  let hardest = 0, lastBlow = 0
  // (The world's own time: slowed or held, they fall and get up with it, and a slowed fall is no blow.)
  const now = () => getActiveSimClock().nowMs() / 1000

  const swing = (on: 1 | -1, angle: number) => {
    if (!door || doors[on] === 0 && angle === 0) return
    doors[on] = angle
    if (on < 0) door.doorFL = angle
    else door.doorFR = angle
  }
  /** Swings a door to, `by` further; whether it is shut. */
  const pull = (on: 1 | -1, by: number) => { swing(on, Math.max(0, doors[on] - by)); return doors[on] === 0 }
  const slam = () => { swing(-1, 0); swing(1, 0); door = null; opening = shutting = false }
  /** Swings the one they leave by on towards wide open; whether it is. */
  const push = () => {
    const u = Math.min(1, (now() - opened) / DOOR_SECONDS)
    swing(side, Math.max(doors[side], wide * u))
    return u === 1
  }
  const shut = () => { shutting = door !== null }

  /** Room to stand, in the world and among the street's cars. One that had stopped over them had them get up through its bonnet. */
  const clear = (at: Readonly<Vec>, lying = false) =>
    (deps.clear?.(at, lying) ?? true) && (lying || !deps.carAt?.(at[0], at[1], at[2], ROOM, LOOKS_AHEAD))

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
    // On a rolled street the upper body leans outward past `y = 0.5`: clear its horizontal overhang (#1405).
    const upVec = rotateQuat(sample.rot, [0, 1, 0])
    const leanOut = Math.max(0, upVec[0] * rx + upVec[2] * rz)
    const reach = anc.halfWide + OFF_FLANK + Math.max(0, size[1] - 0.5) * leanOut, px = at[0] + rx * reach, pz = at[2] + rz * reach
    // On ground that rises beside the car they stand on it, there and where the car has them a moment later: as low as the
    // car's own underside they were in the hill, and the core found no room on that side.
    const up = [0, 10].reduce((y, on) => {
      const g = deps.ground(px + front[0] * on, at[1] + BESIDE_RISES, pz + front[2] * on) + 0.5
      return g - at[1] < BESIDE_RISES ? Math.max(y, g) : y
    }, at[1])
    const face = Math.atan2(front[0], -front[2]) + side * FACE_OUT
    return {
      car: thing.id, yaw: face,
      off: [at[0] + rx * reach - com[0], up - com[1], at[2] + rz * reach - com[2]],
      push: [rx * PUSH_OUT, PUSH_UP, rz * PUSH_OUT],
    }
  }

  const ask = () => {
    const bail = launch()
    asked = true
    if (!bail || !deps.throwOut) { refused = true; return }
    const mine = run, com = deps.middleOf(thing!)!, at: Vec = [com[0] + bail.off[0], com[1] + bail.off[1], com[2] + bail.off[2]]
    // (The core knows what stands against the door of the world and of the cars it steps. Of the street's others it is
    // only told, and for somebody it has already made.)
    const against = deps.carAt?.(at[0], at[1], at[2], AGAINST_DOOR, 0)
    if (!against) deps.ragdolls()?.expect(at)
    void (against ? Promise.resolve(0) : deps.throwOut(bail)).then((got) => {
      const limbs = deps.limbs(), dolls = deps.ragdolls()
      // (Too late, the driver has begun to brake instead.)
      if (mine !== run || !thing || refused) { if (got) limbs?.ragdollRemove?.(got); return }
      const hit = crash
      crash = null
      if (!got) { hit?.(); dolls?.expect(null) }
      if (got && limbs && dolls) {
        id = got
        dolls.adopt(PLAYER_RAGDOLL, got, { ...limbs, onSettled: undefined })
      } else if (side < 0) {
        // Something stands against the driver's door: the other one, which has yet to open.
        side = 1; asked = false; opened = now()
      } else refused = true
    }, () => { if (mine === run) refuse() })
  }

  /** They stay in the seat, and what it was hit by meanwhile was theirs. */
  const refuse = () => { refused = true; deps.ragdolls()?.expect(null); const hit = crash; crash = null; hit?.() }

  /** The ragdoll is done with. Left in the world it lay there unseen for half a minute, for a car to hit. */
  const letGo = () => {
    if (!id) return
    deps.ragdolls()?.forget(PLAYER_RAGDOLL)
    deps.limbs()?.ragdollRemove?.(id)
    id = 0
  }

  const stop = () => {
    run++
    if (asked && !out) deps.ragdolls()?.expect(null)
    letGo()
    // (Still in the seat, nothing runs the door after this.)
    if (out) shut()
    else if (thing) slam()
    thing = null; target = null; asked = refused = out = false; last = rise = null; crash = null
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
    crashed(hit) {
      if (rise || !(out || asked) || refused) hit()
      else if (!out && !id) { const before = crash; crash = () => { before?.(); hit() } }
    },
    start(t, next) {
      const sample = next.sample(), anc = computeCarEntryAnchors(next.spec)
      if (!deps.throwOut || !deps.ragdolls() || !deps.limbs() || thing || !anc.hasDoor || !sample?.alive) return false
      if (sample.speed < BAIL_LEAST_SPEED || rotateQuat(sample.rot, [0, 1, 0])[1] < CAR_ENTRY_MAX_TILT_COS) return false
      run++
      if (door && door !== t) slam()
      door = t; shutting = false
      thing = t; target = next; wide = doorOpenRad(anc.door); began = stepped = opened = now(); side = -1; slow = false; hardest = 0; lastBlow = 0
      return true
    },
    step() {
      if (!thing) return 'no'
      const t = now() - began, dt = now() - stepped
      stepped = now()
      if (refused) { pull(-1, dt * DOOR_PULLED); pull(1, dt * DOOR_PULLED); return 'no' }
      push()
      if (side > 0) pull(-1, dt * DOOR_PULLED)
      if (!asked && now() - opened >= GO_AT) ask()
      if (refused || t > ANSWER_SECONDS) { refuse(); return 'no' }
      return id && deps.ragdolls()?.poseFor(PLAYER_RAGDOLL) ? 'go' : 'wait'
    },
    // (The core may answer before the door is wide open: it goes on opening behind them, and is shut only then.)
    out() { out = true; left = now(); opening = true; shut() },
    get tumbling() { return out },
    pose(wantsUp) {
      const t = now()
      if (rise) {
        // (Where they end is told before they are let go, or they would walk off from a frame short of it.)
        if (stands) return null
        const seconds = riseSeconds(rise), up = wantsUp ? RISE_WALKS : 1, u = Math.min(up, (t - rose) / seconds)
        stands = u >= up
        return { on: rise.on, at: riseAt(rise, u), yaw: rise.yaw, frame: riseFrame(rise.frame, u), lie: rise.frame, t: Math.min(t - rose, seconds), duration: seconds }
      }
      const pose = deps.ragdolls()?.poseFor(PLAYER_RAGDOLL) ?? null
      // (From the seat this is asked once, to know where the body is: their time out there has not begun.)
      if (!out) return last = pose
      const lies = pose?.mode === RAGDOLL_MODE.FullRagdoll
      if (pose && lies && pose !== last) {
        felt(pose, pose.toldAt ?? t)
        const was = trail[trail.length - 2], is = trail[trail.length - 1], [x, y, z] = pose.pelvisPos
        slow = Boolean(was) && Math.hypot(...is.at.map((v, k) => v - was.at[k])) < UP_SPEED * (is.t - was.t) && y - deps.ground(x, y + 4, z) < LIES_LOW
        last = pose
      }
      if (!last) return null
      if (lies && !(wantsUp && slow && t - left > 0.5) && t - left <= TUMBLE_MOST) return last
      const place = placeRise(last, deps.ground, clear)
      // There is a car wherever they could stand, or one will be there before they can walk off: they stay down and look again.
      if (t - left <= WAITS_MOST && deps.carAt?.(place.at[0], place.at[1], place.at[2], ROOM, riseSeconds(place) * RISE_WALKS)) return last
      // Up from here: the ragdoll's last pose, told once more from where the rise stands, so that nothing moves as one takes over from the other.
      rise = place; rose = t; stands = false
      letGo()
      return last = { ...last, feetPos: [...rise.from], yaw: rise.yaw, frame: rise.frame } as RagdollRenderPose
    },
    frame(dt) {
      if (!shutting || !door) return
      if (opening) { opening = !push(); pull(side < 0 ? 1 : -1, dt * DOOR_SHUTS); return }
      const left = pull(-1, dt * DOOR_SHUTS), right = pull(1, dt * DOOR_SHUTS)
      if (left && right) { door = null; shutting = false }
    },
    stop,
  }
}
