// Physical vehicle entry state machine (#1279):
//   approach -> open -> [pull if occupied] -> enter -> driving -> exit -> close -> on foot
//
// Pure TypeScript with zero WebGPU or DOM imports so `engine/test/car-entry.mjs` exercises every phase,
// fleet door-anchor alignment, OBB-aware approach path, occupant ejection, door swing, and interruption
// path directly in Node.
//
// Units: world cells (10 cm = 1 cell) and seconds on the simulation/frame clock (`dt`, never wall clock).
import { NAMED } from './moves.ts'
import type { Doing, PersonCarEntryAnim } from './people.ts'

export type CarEntryPhase = 'idle' | 'approach' | 'open' | 'pull' | 'enter' | 'exit' | 'close'

export type CarEntryAbortReason =
  | 'cancel'
  | 'move_override'
  | 'too_fast'
  | 'too_far'
  | 'timeout'
  | 'target_gone'
  | 'flipped'
  | 'player_down'
  | 'wake_failed'
  | 'eject_failed'
  | 'blocked'
  | 'reset'

/** Heights above the feet (cells) probed for a wall: chest and head, over any kerb or step. */
const CLEAR_PROBE_HEIGHTS_CELLS = [8, 13] as const
/** Spacing of the probes along a move (cells): under one, so a one-cell wall is never stepped over. */
const CLEAR_PROBE_STEP_CELLS = 0.5

/** Local forward unit axes matching `living.ts` / `street.ts` `FRONTS`: 0:+X, 1:-X, 2:+Z, 3:-Z. */
const FRONTS: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 0, 1],
  [0, 0, -1],
]

/** Lateral stand-off outside the driver's door flank (cells; 4.4 cells = 0.44 m) so hands reach the handle without clipping. */
export const DOOR_STANDOFF_CELLS = 4.4
/** Lateral stand-off beside an open vehicle with no door (scooter/kart, cells). */
export const OPEN_VEHICLE_STANDOFF_CELLS = 4.5
/** Maximum driver-door swing angle (radians; ~62 deg). */
export const DOOR_OPEN_MAX_RAD = 1.08
/** Horizontal arrival tolerance to the driver-door anchor before starting `open` (cells). */
export const DOOR_APPROACH_ARRIVE_CELLS = 2.8
/** Approach run speed (cells/s; 3.6 m/s), easing down to walk speed near the door. */
export const DOOR_APPROACH_RUN_SPEED = 36
/** Approach walk speed during final deceleration into the doorway (cells/s; 1.6 m/s). */
export const DOOR_APPROACH_WALK_SPEED = 16
/** Distance from the door where the player eases from running to walking (cells). */
export const DOOR_APPROACH_SLOW_DIST = 11
/** Exponential yaw turn rate during approach/alignment (1/s). */
export const DOOR_APPROACH_TURN_RATE = 12
/** Max target car horizontal speed during `approach` before aborting cleanly (cells/s; ~16 km/h). */
export const CAR_ENTRY_MAX_TARGET_SPEED = 45
/** Max target car horizontal speed during `open`/`pull`/`enter` before aborting (cells/s; e.g. blasted/rammed away). */
export const CAR_ENTRY_MAX_COMMITTED_SPEED = 55
/** Max distance from player to driver's door during `approach` before aborting (cells; 9.5 m). */
export const CAR_ENTRY_MAX_APPROACH_DIST = 95
/** Hard timeout for `approach` so an obstructed vehicle can never soft-lock (seconds). */
export const CAR_ENTRY_APPROACH_TIMEOUT_S = 4.5
/** Phase durations (seconds), matching the packed clips in `style-c.chr` (`car_open`, `car_pull`, `car_enter`). */
export const CAR_ENTRY_OPEN_DUR_S = 1.37
export const CAR_ENTRY_PULL_DUR_S = 1.67
export const CAR_ENTRY_ENTER_DUR_S = 1.77
/** Normalized clip progress in `pull` when the seated occupant is yanked out onto the street. */
export const CAR_ENTRY_PULL_EJECT_FRAC = 0.42
/** Normalized clip progress in `open` over which the driver's door swings from 0 to `DOOR_OPEN_MAX_RAD`. */
// The wrist reaches the panel on frame 15 of 41 and pulls back through frame 27.
export const CAR_ENTRY_OPEN_DOOR_START = 15 / 41
export const CAR_ENTRY_OPEN_DOOR_END = 27 / 41
/** Normalized clip progress in `enter` over which the driver's door swings shut from `DOOR_OPEN_MAX_RAD` to 0. */
export const CAR_ENTRY_CLOSE_DOOR_START = 0.68
export const CAR_ENTRY_CLOSE_DOOR_END = 0.98
/**
 * Model-space yaw turn baked into `car_enter` from standing-facing-door (`f=0`) to seated-facing-wheel (`f=1`, radians).
 * Cancel this turn while the entrance clip is playing. Fade the correction out with that clip.
 */
export const CAR_ENTRY_ENTER_CLIP_YAW_OFFSET = 0.93
// Leave a stationary car with the same captured sit and reach, scrubbed in reverse.
// Keep the quick dismount for a moving or overturned vehicle.
const EXIT_MAX_SPEED = 3
const EXIT_RISE_SECONDS = 1.28
const EXIT_CLOSE_SECONDS = 0.85
/** Minimum vehicle up-vector Y component (~56 deg tilt); a flipped/rolled vehicle aborts entry cleanly. */
export const CAR_ENTRY_MAX_TILT_COS = 0.55
/** Grace window (seconds) ignoring pre-held movement keys after starting entry so walking up + tapping F never self-cancels. */
export const CAR_ENTRY_MOVE_GRACE_S = 0.22
/** Max time (seconds) waiting at the seated end of `enter` for an async street-car wake to land before aborting cleanly. */
export const CAR_ENTRY_WAKE_WAIT_S = 1.5
/** Angular closing speed (rad/s) for a door left ajar when an entry is aborted. */
const DOOR_ABORT_CLOSE_RATE = 3.2

export interface CarEntryVehicleSpec {
  readonly size: readonly [number, number, number]
  readonly front: number
  readonly seats?: readonly (readonly [number, number, number])[]
  readonly cabin?: {
    readonly seat: readonly [number, number, number]
    readonly enclosed: boolean
    readonly floorY: number
    readonly ceilY: number
    readonly halfW: number
  }
  /** Optional model kind (`'car'`, `'bus'`, `'trolley'`, `'robotaxi'`, `'scooter'`, etc.). */
  readonly kind?: string
}

export interface CarEntryAnchors {
  /** Driver seat floor anchor in local vehicle cells (`[0..size]`). */
  readonly seatLocal: [number, number, number]
  /** Standing anchor just outside the driver's door in local vehicle cells. */
  readonly doorStandLocal: [number, number, number]
  /** Exterior street landing anchor for an ejected NPC driver in local vehicle cells. */
  readonly ejectLocal: [number, number, number]
  readonly halfLong: number
  readonly halfWide: number
  readonly doorAlong: number
  readonly doorStandoff: number
  readonly frontLocal: readonly [number, number, number]
  readonly rightLocal: readonly [number, number, number]
  /** Local character yaw when seated facing vehicle forward (`Math.atan2(f[0], -f[2])`). */
  readonly localYaw: number
  readonly enclosed: boolean
  readonly hasDoor: boolean
  readonly cabinHeight: number
  readonly cabinHalfW: number
}

export interface CarEntryTargetPose {
  readonly alive: boolean
  /** Vehicle box center in world cells. */
  readonly center: readonly [number, number, number]
  /** Vehicle orientation quaternion `[x, y, z, w]`. */
  readonly rot: readonly [number, number, number, number]
  /** Vehicle horizontal speed in cells/s. */
  readonly speed: number
  /** Transforms a point in vehicle local `[0..size]` cells into world cells. */
  placeLocal(local: readonly [number, number, number]): [number, number, number]
}

export interface CarEntryTarget {
  readonly id: string | number
  readonly spec: CarEntryVehicleSpec
  readonly powertrain?: string
  /** Samples live vehicle state; returns `null` if vanished/destroyed. */
  sample(): CarEntryTargetPose | null
  /** True when an NPC driver is currently seated inside the driver's seat. */
  hasOccupant(): boolean
  /** Holds a stopped street vehicle in place once the player starts opening the door (or releases on abort). */
  setHold?(on: boolean): void
  /** Sets the driver's door open angle in radians (`0` = closed). */
  setDoorAngle?(rad: number): void
  /** Physically ejects the seated NPC occupant out onto the street beside the driver's door. Returns true if ejected. */
  ejectOccupant?(worldAt: readonly [number, number, number], outDir: readonly [number, number, number], sample: CarEntryTargetPose): boolean
  /** Begins waking a sleeping street vehicle in the background so it is ready by the end of `enter`. */
  ensureAwake?(): void
  /** Finalizes seating the player into driving control. */
  completeMount(): 'mounted' | 'waiting' | 'failed'
}

export interface CarEntryPose {
  readonly at: [number, number, number]
  readonly yaw: number
  readonly frame?: [number, number, number, number]
  readonly walking: number
  readonly running: number
  readonly pace: number
  readonly stride: number
  readonly carEntry?: PersonCarEntryAnim
  readonly move?: Doing
  readonly moveName?: string
  readonly enclosed: boolean
  readonly cabinHeight?: number
  readonly cabinHalfW?: number
  readonly seatBlend: number
}

export interface CarEntryStepInput {
  /** Frame delta in seconds (simulation/frame clock; paused frames pass 0). */
  readonly dt: number
  /** True when the player is knocked down, ragdolled, or fatally damaged (`health <= 0`). */
  readonly playerDown?: boolean
  /** True when the player pressed an explicit cancel key (`Escape`, `jump`). */
  readonly cancelPressed?: boolean
  /** Magnitude (0..1) of directional movement input (WASD / left stick). */
  readonly moveMagnitude?: number
  /** True when a directional movement key was pressed fresh after entry started. */
  readonly freshMovePress?: boolean
  /** Optional terrain height sampler `(x, z, refY) -> feetY` in world cells. */
  readonly groundAt?: (x: number, z: number, refY: number) => number
}

export interface CarEntryStepResult {
  readonly active: boolean
  readonly phase: CarEntryPhase
  readonly completed: boolean
  readonly aborted: CarEntryAbortReason | null
  readonly doorOpenedNow: boolean
  readonly occupantEjectedNow: boolean
}

const clamp01 = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 1 : v)
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / Math.max(1e-6, e1 - e0))
  return t * t * (3 - 2 * t)
}
/** The captured pelvis reaches the cushion near frame 39 of 53. */
export const drivingBlend = (fraction: number): number => smoothstep(0.73, 0.98, fraction)

const wrapAngle = (a: number): number => {
  let r = a
  while (r > Math.PI) r -= Math.PI * 2
  while (r < -Math.PI) r += Math.PI * 2
  return r
}
const lerpAngle = (a: number, b: number, t: number): number => wrapAngle(a + wrapAngle(b - a) * clamp01(t))

/** Rotates vector `v` by unit quaternion `q = [x, y, z, w]`. */
export function rotateQuat(q: readonly number[], v: readonly number[]): [number, number, number] {
  const [x, y, z, w] = q
  const tx = 2 * (y * v[2] - z * v[1])
  const ty = 2 * (z * v[0] - x * v[2])
  const tz = 2 * (x * v[1] - y * v[0])
  return [
    v[0] + w * tx + (y * tz - z * ty),
    v[1] + w * ty + (z * tx - x * tz),
    v[2] + w * tz + (x * ty - y * tx),
  ]
}

/** Unit quaternion matching `writeCharacterModelMatrix`'s `Person.yaw` convention (`c0=(cos,0,sin), c2=(-sin,0,cos)`). */
export function quatFromPersonYaw(yaw: number): [number, number, number, number] {
  const half = yaw * 0.5
  return [0, -Math.sin(half), 0, Math.cos(half)]
}

/** Multiplies unit quaternions `a * b` (`[x, y, z, w]`). */
export function mulQuat(a: readonly number[], b: readonly number[]): [number, number, number, number] {
  const [ax, ay, az, aw] = a, [bx, by, bz, bw] = b
  const rx = aw * bx + ax * bw + ay * bz - az * by
  const ry = aw * by - ax * bz + ay * bw + az * bx
  const rz = aw * bz + ax * by - ay * bx + az * bw
  const rw = aw * bw - ax * bx - ay * by - az * bz
  const l = Math.hypot(rx, ry, rz, rw) || 1
  return [rx / l, ry / l, rz / l, rw / l]
}

/** Shortest-arc normalized linear interpolation between two unit quaternions `[x, y, z, w]`. */
function nlerpQuat(a: readonly number[], b: readonly number[], t: number): [number, number, number, number] {
  const u = clamp01(t)
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3]
  const s = dot < 0 ? -1 : 1
  const x = a[0] + (b[0] * s - a[0]) * u
  const y = a[1] + (b[1] * s - a[1]) * u
  const z = a[2] + (b[2] * s - a[2]) * u
  const w = a[3] + (b[3] * s - a[3]) * u
  const l = Math.hypot(x, y, z, w) || 1
  return [x / l, y / l, z / l, w / l]
}

/** Place a rider at the recorded point in the sit, shared by the player and departing drivers.
 * The outside foot stays planted until the inner leg lifts. Unwind the take's turn as Driving replaces it. */
export function seatTransfer(
  at: [number, number, number], outside: readonly number[], seat: readonly number[],
  rot: readonly number[], doorYaw: number, cabin: { localYaw: number; enclosed: boolean }, frac: number, pulled = false,
) {
  const travel = smoothstep(0.29, 0.81, frac)
  // A displaced driver travels farther, carried by the pull even after clearing the sill.
  const across = pulled ? smoothstep(0.04, 0.92, frac) : travel
  at[0] = outside[0] + (seat[0] - outside[0]) * across
  at[1] = outside[1] + (seat[1] - outside[1]) * travel
  at[2] = outside[2] + (seat[2] - outside[2]) * across
  const seatBlend = cabin.enclosed ? smoothstep(0.35, 0.94, frac) : 0
  const turn = CAR_ENTRY_ENTER_CLIP_YAW_OFFSET * (1 - drivingBlend(frac))
  const qStart = quatFromPersonYaw(doorYaw)
  const qEnd = mulQuat(rot, quatFromPersonYaw(cabin.localYaw + turn))
  return { seatBlend, frame: nlerpQuat(qStart, qEnd, smoothstep(0.28, 0.78, frac)) }
}

/**
 * Computes consistent LHD driver-side door stand, occupant ejection, and seat anchors in local vehicle cells
 * across the entire fleet (hero HMS1 cars, traffic saloons/SUVs, police cruisers, PayMo robotaxis, buses, scooters).
 */
export function computeCarEntryAnchors(spec: CarEntryVehicleSpec): CarEntryAnchors {
  const frontIdx = ((spec.front | 0) & 3)
  const f = FRONTS[frontIdx] ?? FRONTS[0]
  const r: readonly [number, number, number] = [-f[2], 0, f[0]]
  const [sx, sy, sz] = spec.size
  const long = frontIdx < 2 ? sx : sz
  const wide = frontIdx < 2 ? sz : sx
  const halfLong = long * 0.5
  const halfWide = wide * 0.5

  let seatLocal: [number, number, number]
  if (spec.cabin?.seat) {
    seatLocal = [spec.cabin.seat[0], spec.cabin.seat[1], spec.cabin.seat[2]]
  } else if (spec.seats?.length) {
    seatLocal = [spec.seats[0][0], spec.seats[0][1], spec.seats[0][2]]
  } else if (spec.kind === 'bus' || spec.kind === 'trolley') {
    const along = Math.max(0, halfLong - 10.5)
    const leftOff = Math.min(wide * 0.25, 6.5)
    seatLocal = [sx * 0.5 + f[0] * along - r[0] * leftOff, 4.65, sz * 0.5 + f[2] * along - r[2] * leftOff]
  } else {
    const along = long * 0.04
    const leftOff = Math.min(wide * 0.2, 3.8)
    seatLocal = [sx * 0.5 + f[0] * along - r[0] * leftOff, Math.max(1.5, sy * 0.2), sz * 0.5 + f[2] * along - r[2] * leftOff]
  }

  const openKind = spec.kind === 'scooter' || spec.kind === 'kart' || spec.kind === 'moped' || spec.kind === 'raft' || spec.kind === 'broom'
  const enclosed = spec.cabin ? spec.cabin.enclosed : (!openKind && wide > 8)
  const hasDoor = enclosed
  const doorStandoff = hasDoor ? DOOR_STANDOFF_CELLS : OPEN_VEHICLE_STANDOFF_CELLS

  const rawAlong = (seatLocal[0] - sx * 0.5) * f[0] + (seatLocal[2] - sz * 0.5) * f[2]
  const doorAlong = Math.max(-halfLong * 0.42, Math.min(halfLong * 0.45, rawAlong))
  const latOut = halfWide + doorStandoff
  const doorStandLocal: [number, number, number] = [
    +(sx * 0.5 + f[0] * doorAlong - r[0] * latOut).toFixed(2),
    0,
    +(sz * 0.5 + f[2] * doorAlong - r[2] * latOut).toFixed(2),
  ]

  // Ejected driver steps outward and slightly rearward so they clear the open door and entering player.
  const ejectLat = latOut + 7.5
  const ejectAlong = Math.max(-halfLong * 0.48, doorAlong - 4.5)
  const ejectLocal: [number, number, number] = [
    +(sx * 0.5 + f[0] * ejectAlong - r[0] * ejectLat).toFixed(2),
    0,
    +(sz * 0.5 + f[2] * ejectAlong - r[2] * ejectLat).toFixed(2),
  ]

  const cabinHeight = spec.cabin ? +Math.max(8, spec.cabin.ceilY - spec.cabin.floorY).toFixed(2) : Math.max(9.5, sy * 0.72)
  const cabinHalfW = spec.cabin ? spec.cabin.halfW : Math.max(2.4, Math.min(4.2, wide * 0.22))

  return {
    seatLocal,
    doorStandLocal,
    ejectLocal,
    halfLong,
    halfWide,
    doorAlong,
    doorStandoff,
    frontLocal: f,
    rightLocal: r,
    localYaw: Math.atan2(f[0], -f[2]),
    enclosed,
    hasDoor,
    cabinHeight,
    cabinHalfW,
  }
}

/**
 * Computes the next horizontal steering waypoint in world `(x, z)` so approaching from the passenger side,
 * front bumper, or rear bumper routes cleanly around the vehicle's OBB instead of clipping through its body.
 */
export function planApproachWaypoint(
  px: number,
  pz: number,
  cx: number,
  cz: number,
  fx: number,
  fz: number,
  halfLong: number,
  halfWide: number,
  doorAlong: number,
  doorStandoff: number,
): { readonly x: number; readonly z: number; readonly isFinalDoor: boolean } {
  const rx = -fz
  const rz = fx
  const dx = px - cx
  const dz = pz - cz
  const pAlong = dx * fx + dz * fz
  const pLat = dx * rx + dz * rz
  const doorLat = -(halfWide + doorStandoff)
  const toWorld = (along: number, lat: number, isFinalDoor: boolean) => ({
    x: cx + fx * along + rx * lat,
    z: cz + fz * along + rz * lat,
    isFinalDoor,
  })

  // Already cleanly on the driver's side of the vehicle: head straight to the door anchor.
  // (Close beside that flank too: rounding the car from there would walk through the body.)
  if (pLat <= -halfWide - 1.2 || (pLat <= -halfWide && Math.abs(pAlong) < halfLong)) {
    return toWorld(doorAlong, doorLat, true)
  }

  const clearAlong = halfLong + 5.2
  // In front of the nose or behind the tail: cut straight to the nearer driver-side corner outside the bumper.
  if (Math.abs(pAlong) >= halfLong + 1.5) {
    const endSign = pAlong >= 0 ? 1 : -1
    return toWorld(endSign * clearAlong, doorLat, false)
  }

  // On the passenger side or beside the opposite flank: choose the shorter end (front or rear bumper) to round.
  const frontCost = Math.abs(clearAlong - pAlong) + Math.abs(clearAlong - doorAlong)
  const rearCost = Math.abs(-clearAlong - pAlong) + Math.abs(-clearAlong - doorAlong)
  const endSign = frontCost <= rearCost ? 1 : -1
  const passLat = Math.max(pLat, halfWide + 5.0)
  return toWorld(endSign * clearAlong, passLat, false)
}

interface ClosingDoor {
  target: CarEntryTarget
  angle: number
}

export interface CarEntryController {
  readonly active: boolean
  readonly phase: CarEntryPhase
  readonly phaseTime: number
  readonly phaseDuration: number
  readonly doorAngle: number
  readonly targetId: string | number | null
  readonly lastAbortReason: CarEntryAbortReason | null
  readonly occupantEjected: boolean
  readonly pose: CarEntryPose | null
  readonly safeExteriorAt: readonly [number, number, number] | null
  readonly target: CarEntryTarget | null
  readonly anchors: CarEntryAnchors | null
  start(target: CarEntryTarget, startFeet: readonly [number, number, number], startYaw: number): boolean
  startExit(target: CarEntryTarget, groundAt: NonNullable<CarEntryStepInput['groundAt']>): boolean
  step(input: CarEntryStepInput): CarEntryStepResult
  cancel(reason?: CarEntryAbortReason): boolean
  reset(): void
}

export interface CarEntryControllerOptions {
  /** Whether the world cell at `(x, y, z)` (cells) is solid to a body on foot. Without it nothing blocks the way. */
  readonly solidAt?: (x: number, y: number, z: number) => boolean
}

export function createCarEntryController(options: CarEntryControllerOptions = {}): CarEntryController {
  const { solidAt } = options
  let phase: CarEntryPhase = 'idle'
  let phaseTime = 0
  let phaseDuration = 0
  let totalTime = 0
  let wakeWaitTime = 0
  let moveGraceCleared = false
  let target: CarEntryTarget | null = null
  let anchors: CarEntryAnchors | null = null
  let doorAngle = 0
  let doorOpenedSent = false
  let occupantEjected = false
  let lastAbortReason: CarEntryAbortReason | null = null
  let wakeRequested = false

  const curAt: [number, number, number] = [0, 0, 0]
  const safeExterior: [number, number, number] = [0, 0, 0]
  let hasSafeExterior = false
  let curYaw = 0
  let curStride = 0
  let curWalking = 0
  let curRunning = 0
  let curPace = 0
  let poseOut: CarEntryPose | null = null

  const closingDoors: ClosingDoor[] = []

  const stepClosingDoors = (dt: number): void => {
    if (!(dt > 0)) return
    for (let i = closingDoors.length - 1; i >= 0; i--) {
      const cd = closingDoors[i]
      const s = cd.target.sample()
      if (!s || !s.alive) {
        cd.target.setDoorAngle?.(0)
        closingDoors.splice(i, 1)
        continue
      }
      cd.angle = Math.max(0, cd.angle - DOOR_ABORT_CLOSE_RATE * dt)
      cd.target.setDoorAngle?.(cd.angle)
      if (cd.angle <= 1e-4) {
        cd.target.setDoorAngle?.(0)
        closingDoors.splice(i, 1)
      }
    }
  }

  const queueDoorClose = (t: CarEntryTarget, angle: number): void => {
    if (angle <= 0.005) {
      t.setDoorAngle?.(0)
      return
    }
    // By vehicle id: a retry gets a new target wrapper for the same car.
    const existing = closingDoors.find((c) => c.target.id === t.id)
    if (existing) { existing.target = t; existing.angle = angle }
    else closingDoors.push({ target: t, angle })
  }

  const clearState = (abortReason: CarEntryAbortReason | null, keepClosingDoor: boolean): void => {
    const prevTarget = target
    const prevAngle = doorAngle
    if (prevTarget) {
      prevTarget.setHold?.(false)
      if (keepClosingDoor) queueDoorClose(prevTarget, prevAngle)
      else prevTarget.setDoorAngle?.(0)
    }
    phase = 'idle'
    phaseTime = 0
    phaseDuration = 0
    totalTime = 0
    wakeWaitTime = 0
    moveGraceCleared = false
    target = null
    anchors = null
    doorAngle = 0
    doorOpenedSent = false
    occupantEjected = false
    wakeRequested = false
    curWalking = 0
    curRunning = 0
    curPace = 0
    poseOut = null
    if (abortReason !== null) lastAbortReason = abortReason
  }

  const worldBasis = (pose: CarEntryTargetPose, anc: CarEntryAnchors) => {
    const fwd3 = rotateQuat(pose.rot, anc.frontLocal)
    const fwdLen = Math.hypot(fwd3[0], fwd3[2]) || 1
    const fx = fwd3[0] / fwdLen
    const fz = fwd3[2] / fwdLen
    const rx = -fz
    const rz = fx
    const up = rotateQuat(pose.rot, [0, 1, 0])
    // Standing outside the driver's left door (-r), facing INTO the vehicle (+r):
    const doorFaceYaw = Math.atan2(rx, -rz)
    return { fx, fz, rx, rz, upY: up[1], doorFaceYaw }
  }

  const setSafeExterior = (x: number, y: number, z: number): void => {
    safeExterior[0] = x
    safeExterior[1] = y
    safeExterior[2] = z
    hasSafeExterior = true
  }

  /** Whether the body can go straight from `from` to `(x, z)` at `from`'s height without passing into a wall. */
  const wayClear = (from: readonly [number, number, number], x: number, z: number): boolean => {
    if (!solidAt) return true
    const dx = x - from[0], dz = z - from[2]
    const n = Math.ceil(Math.hypot(dx, dz) / CLEAR_PROBE_STEP_CELLS)
    for (let i = 1; i <= n; i++) {
      const px = from[0] + (dx * i) / n, pz = from[2] + (dz * i) / n
      for (const h of CLEAR_PROBE_HEIGHTS_CELLS) if (solidAt(px, from[1] + h, pz)) return false
    }
    return true
  }

  /** Eases the body after the door of a car that creeps or rocks, but never into a wall. */
  const followDoor = (dt: number, x: number, y: number, z: number): void => {
    const k = 1 - Math.exp(-dt * 16)
    const nextX = curAt[0] + (x - curAt[0]) * k
    const nextZ = curAt[2] + (z - curAt[2]) * k
    if (!wayClear(curAt, nextX, nextZ)) return
    curAt[0] = nextX
    curAt[1] = y
    curAt[2] = nextZ
    setSafeExterior(nextX, y, nextZ)
  }

  const startPhase = (next: Exclude<CarEntryPhase, 'idle'>, duration: number): void => {
    phase = next
    phaseTime = 0
    phaseDuration = duration
    wakeWaitTime = 0
  }

  /** Waking takes a car out of traffic for good, so it waits until the player can no longer cancel. */
  const requestWake = (t: CarEntryTarget): void => {
    if (wakeRequested) return
    wakeRequested = true
    t.ensureAwake?.()
  }

  const beginCommittedEntry = (t: CarEntryTarget, anc: CarEntryAnchors): void => {
    t.setHold?.(true)
    if (anc.hasDoor) {
      startPhase('open', CAR_ENTRY_OPEN_DUR_S)
    } else {
      requestWake(t)
      startPhase('enter', CAR_ENTRY_ENTER_DUR_S)
    }
  }

  const buildPose = (
    p: Exclude<CarEntryPhase, 'idle'>,
    anc: CarEntryAnchors,
    frame: [number, number, number, number] | undefined,
    seatBlend: number,
    yawOverride?: number,
  ): CarEntryPose => {
    if (p === 'approach') {
      return {
        at: [curAt[0], curAt[1], curAt[2]],
        yaw: yawOverride ?? curYaw,
        walking: curWalking,
        running: curRunning,
        pace: curPace,
        stride: curStride,
        enclosed: anc.enclosed,
        cabinHeight: anc.cabinHeight,
        cabinHalfW: anc.cabinHalfW,
        seatBlend: 0,
      }
    }
    const clip = p === 'exit' ? 'enter' : p === 'close' ? 'open' : p
    const moveName = clip === 'open' ? 'car_open' : clip === 'pull' ? 'car_pull' : 'car_enter'
    const t = p === 'exit' || p === 'close' ? Math.max(0, phaseDuration - phaseTime) : phaseTime
    const move: Doing = { move: NAMED[moveName], t }
    return {
      at: [curAt[0], curAt[1], curAt[2]],
      yaw: yawOverride ?? curYaw,
      ...(frame ? { frame } : {}),
      walking: 0,
      running: 0,
      pace: 0,
      stride: curStride,
      carEntry: { phase: clip, t, duration: phaseDuration, seatBlend },
      move,
      moveName,
      enclosed: anc.enclosed,
      cabinHeight: anc.cabinHeight,
      cabinHalfW: anc.cabinHalfW,
      seatBlend,
    }
  }

  const start: CarEntryController['start'] = (nextTarget, startFeet, startYaw) => {
    // Re-pressing Enter while already entering is a strict no-op: never duplicate or reset mid-sequence.
    if (phase !== 'idle') return false
    const sample = nextTarget.sample()
    if (!sample || !sample.alive) return false
    const anc = computeCarEntryAnchors(nextTarget.spec)
    const basis = worldBasis(sample, anc)
    if (basis.upY < CAR_ENTRY_MAX_TILT_COS) return false
    if (sample.speed > CAR_ENTRY_MAX_TARGET_SPEED) return false

    const doorWorld = sample.placeLocal(anc.doorStandLocal)
    const dist = Math.hypot(doorWorld[0] - startFeet[0], doorWorld[2] - startFeet[2])
    if (dist > CAR_ENTRY_MAX_APPROACH_DIST) return false
    // Within arm's reach the entry commits at once, so a wall between is refused here.
    if (dist <= DOOR_APPROACH_ARRIVE_CELLS && !wayClear(startFeet, doorWorld[0], doorWorld[2])) return false

    // Remove target from any lingering closingDoors entry if re-entering the same car.
    const ci = closingDoors.findIndex((c) => c.target.id === nextTarget.id)
    if (ci >= 0) {
      doorAngle = closingDoors[ci].angle
      closingDoors.splice(ci, 1)
    } else {
      doorAngle = 0
    }

    target = nextTarget
    anchors = anc
    lastAbortReason = null
    totalTime = 0
    moveGraceCleared = false
    doorOpenedSent = false
    occupantEjected = false
    wakeRequested = false
    curAt[0] = startFeet[0]
    curAt[1] = startFeet[1]
    curAt[2] = startFeet[2]
    setSafeExterior(startFeet[0], startFeet[1], startFeet[2])
    curYaw = wrapAngle(startYaw)
    curStride = 0
    curWalking = 0
    curRunning = 0
    curPace = 0

    if (dist <= DOOR_APPROACH_ARRIVE_CELLS) {
      beginCommittedEntry(nextTarget, anc)
      poseOut = buildPose(phase as Exclude<CarEntryPhase, 'idle'>, anc, undefined, 0)
    } else {
      startPhase('approach', CAR_ENTRY_APPROACH_TIMEOUT_S)
      poseOut = buildPose('approach', anc, undefined, 0)
    }
    return true
  }

  const startExit: CarEntryController['startExit'] = (next, groundAt) => {
    if (phase !== 'idle') return false
    const anc = computeCarEntryAnchors(next.spec)
    const sample = next.sample()
    if (!anc.hasDoor || !sample?.alive || sample.speed > EXIT_MAX_SPEED) return false
    const basis = worldBasis(sample, anc)
    if (basis.upY < CAR_ENTRY_MAX_TILT_COS) return false
    const [x, refY, z] = sample.placeLocal(anc.doorStandLocal)
    const y = groundAt(x, z, refY)
    if (!Number.isFinite(y) || Math.abs(y - refY) > 4) return false
    // Check the whole landing and the path from the sill. A blocked side keeps
    // the normal dismount's search for a clear alternative.
    if (solidAt) {
      for (let across = -2; across <= anc.doorStandoff; across += 0.5) {
        for (const along of [-2, 0, 2]) {
          const px = x + basis.rx * across + basis.fx * along
          const pz = z + basis.rz * across + basis.fz * along
          for (let h = 2; h <= 17; h++) if (solidAt(px, y + h, pz)) return false
        }
      }
    }
    const closing = closingDoors.findIndex(c => c.target.id === next.id)
    if (closing >= 0) closingDoors.splice(closing, 1)
    setSafeExterior(x, y, z)
    target = next
    anchors = anc
    lastAbortReason = null
    startPhase('exit', EXIT_RISE_SECONDS)
    return step({ dt: 0, groundAt }).active
  }

  const step: CarEntryController['step'] = (input) => {
    const dt = Number.isFinite(input.dt) && input.dt > 0 ? Math.min(0.1, input.dt) : 0
    stepClosingDoors(dt)

    if (phase === 'idle' || !target || !anchors) {
      return { active: false, phase: 'idle', completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
    }

    const activeTarget = target
    const anc = anchors
    const abort = (reason: CarEntryAbortReason, keepClosingDoor: boolean): CarEntryStepResult => {
      clearState(reason, keepClosingDoor)
      return { active: false, phase: 'idle', completed: false, aborted: reason, doorOpenedNow: false, occupantEjectedNow: false }
    }

    // Universal interruption checks (every phase, including pull & enter: zero soft-locks!).
    if (input.playerDown) return abort('player_down', true)
    const sample = activeTarget.sample()
    if (!sample || !sample.alive) return abort('target_gone', false)

    const basis = worldBasis(sample, anc)
    if (basis.upY < CAR_ENTRY_MAX_TILT_COS) return abort('flipped', true)

    const leaving = phase === 'exit' || phase === 'close'
    const maxSpeed = leaving ? EXIT_MAX_SPEED : phase === 'approach' ? CAR_ENTRY_MAX_TARGET_SPEED : CAR_ENTRY_MAX_COMMITTED_SPEED
    if (sample.speed > maxSpeed) return abort('too_fast', true)

    // Player cancellation & movement override during `approach` or `open`.
    const moveMag = input.moveMagnitude ?? 0
    if (moveMag < 0.15) moveGraceCleared = true
    if (phase === 'approach' || phase === 'open') {
      if (input.cancelPressed) return abort('cancel', true)
      if (input.freshMovePress || ((moveGraceCleared || totalTime >= CAR_ENTRY_MOVE_GRACE_S) && moveMag > 0.25)) {
        return abort('move_override', true)
      }
    }

    const doorWorld = sample.placeLocal(anc.doorStandLocal)
    if (leaving && Math.hypot(doorWorld[0] - safeExterior[0], doorWorld[2] - safeExterior[2]) > 3) return abort('too_far', true)
    const groundY = (x: number, z: number, refY: number): number => {
      if (!input.groundAt) return refY
      const g = input.groundAt(x, z, refY)
      return Number.isFinite(g) && Math.abs(g - refY) <= 25 ? g : refY
    }
    const doorY = leaving ? safeExterior[1] : groundY(doorWorld[0], doorWorld[2], doorWorld[1])

    let doorOpenedNow = false
    let occupantEjectedNow = false

    totalTime += dt
    phaseTime += dt

    if (phase === 'approach') {
      const distToDoor = Math.hypot(doorWorld[0] - curAt[0], doorWorld[2] - curAt[2])
      if (distToDoor > CAR_ENTRY_MAX_APPROACH_DIST) return abort('too_far', false)
      if (phaseTime > CAR_ENTRY_APPROACH_TIMEOUT_S) return abort('timeout', false)

      if (distToDoor <= DOOR_APPROACH_ARRIVE_CELLS) {
        if (!wayClear(curAt, doorWorld[0], doorWorld[2])) return abort('blocked', true)
        // Let followDoor finish the last fraction of the step without a jump.
        curWalking = 0
        curRunning = 0
        curPace = 0
        beginCommittedEntry(activeTarget, anc)
        poseOut = buildPose(phase as Exclude<CarEntryPhase, 'idle'>, anc, undefined, 0)
        return { active: true, phase, completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
      }

      const wp = planApproachWaypoint(
        curAt[0], curAt[2],
        sample.center[0], sample.center[2],
        basis.fx, basis.fz,
        anc.halfLong, anc.halfWide, anc.doorAlong, anc.doorStandoff,
      )
      // The final leg aims at the rotated door point that the arrival test uses (they differ on a pitched car).
      const toX = (wp.isFinalDoor ? doorWorld[0] : wp.x) - curAt[0]
      const toZ = (wp.isFinalDoor ? doorWorld[2] : wp.z) - curAt[2]
      const wpDist = Math.hypot(toX, toZ)
      const slowT = smoothstep(DOOR_APPROACH_ARRIVE_CELLS, DOOR_APPROACH_SLOW_DIST, distToDoor)
      const targetSpeed = DOOR_APPROACH_WALK_SPEED + (DOOR_APPROACH_RUN_SPEED - DOOR_APPROACH_WALK_SPEED) * slowT
      const stepDist = Math.min(wpDist, targetSpeed * dt)
      if (wpDist > 1e-4 && stepDist > 0) {
        const nextX = curAt[0] + (toX / wpDist) * stepDist
        const nextZ = curAt[2] + (toZ / wpDist) * stepDist
        // Stop at the last clear spot: it is where the player stands after the abort.
        if (!wayClear(curAt, nextX, nextZ)) return abort('blocked', true)
        curAt[0] = nextX
        curAt[2] = nextZ
        curAt[1] = groundY(curAt[0], curAt[2], curAt[1])
        setSafeExterior(curAt[0], curAt[1], curAt[2])
        const actualSpeed = dt > 1e-5 ? stepDist / dt : targetSpeed
        curPace = actualSpeed
        curWalking = 1
        curRunning = clamp01((actualSpeed - 16) / 14)
        curStride += stepDist / (actualSpeed > 22 ? 22 : 14)

        const moveYaw = Math.atan2(toX, -toZ)
        const desiredYaw = wp.isFinalDoor && distToDoor < 5.5
          ? lerpAngle(moveYaw, basis.doorFaceYaw, 1 - distToDoor / 5.5)
          : moveYaw
        const turnK = 1 - Math.exp(-dt * DOOR_APPROACH_TURN_RATE)
        curYaw = lerpAngle(curYaw, desiredYaw, turnK)
      }

      const afterDist = Math.hypot(doorWorld[0] - curAt[0], doorWorld[2] - curAt[2])
      if (afterDist <= DOOR_APPROACH_ARRIVE_CELLS) {
        if (!wayClear(curAt, doorWorld[0], doorWorld[2])) return abort('blocked', true)
        // Let followDoor finish the last fraction of the step without a jump.
        curWalking = 0
        curRunning = 0
        curPace = 0
        beginCommittedEntry(activeTarget, anc)
      }
      poseOut = buildPose(phase as Exclude<CarEntryPhase, 'idle'>, anc, undefined, 0)
      return { active: true, phase, completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
    }

    if (phase === 'close') {
      const remaining = 1 - clamp01(phaseTime / phaseDuration)
      doorAngle = DOOR_OPEN_MAX_RAD * smoothstep(CAR_ENTRY_OPEN_DOOR_START, CAR_ENTRY_OPEN_DOOR_END, remaining)
      activeTarget.setDoorAngle?.(doorAngle)
      if (phaseTime >= phaseDuration || (doorAngle === 0 && moveMag > 0.25)) {
        clearState(null, false)
        return { active: false, phase: 'idle', completed: true, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
      }
      poseOut = buildPose('close', anc, undefined, 0)
      return { active: true, phase, completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
    }

    if (phase === 'open') {
      followDoor(dt, doorWorld[0], doorY, doorWorld[2])
      curYaw = lerpAngle(curYaw, basis.doorFaceYaw, 1 - Math.exp(-dt * 14))

      const frac = clamp01(phaseTime / Math.max(0.05, phaseDuration))
      const openFactor = smoothstep(CAR_ENTRY_OPEN_DOOR_START, CAR_ENTRY_OPEN_DOOR_END, frac)
      doorAngle = Math.max(doorAngle, DOOR_OPEN_MAX_RAD * openFactor)
      activeTarget.setDoorAngle?.(doorAngle)
      if (!doorOpenedSent && frac >= CAR_ENTRY_OPEN_DOOR_START) {
        doorOpenedSent = true
        doorOpenedNow = true
      }

      if (phaseTime >= phaseDuration) {
        doorAngle = DOOR_OPEN_MAX_RAD
        activeTarget.setDoorAngle?.(doorAngle)
        requestWake(activeTarget)
        if (activeTarget.hasOccupant()) {
          startPhase('pull', CAR_ENTRY_PULL_DUR_S)
        } else {
          startPhase('enter', CAR_ENTRY_ENTER_DUR_S)
        }
      }
      poseOut = buildPose(phase as Exclude<CarEntryPhase, 'idle'>, anc, undefined, 0)
      return { active: true, phase, completed: false, aborted: null, doorOpenedNow, occupantEjectedNow: false }
    }

    if (phase === 'pull') {
      followDoor(dt, doorWorld[0], doorY, doorWorld[2])
      curYaw = lerpAngle(curYaw, basis.doorFaceYaw, 1 - Math.exp(-dt * 14))
      doorAngle = DOOR_OPEN_MAX_RAD
      activeTarget.setDoorAngle?.(doorAngle)

      const frac = clamp01(phaseTime / Math.max(0.05, phaseDuration))
      if (!occupantEjected && frac >= CAR_ENTRY_PULL_EJECT_FRAC) {
        const ejectWorld = sample.placeLocal(anc.ejectLocal)
        const ejectY = groundY(ejectWorld[0], ejectWorld[2], doorY)
        const outDir: [number, number, number] = [-basis.rx, 0, -basis.rz]
        const didEject = activeTarget.ejectOccupant?.([ejectWorld[0], ejectY, ejectWorld[2]], outDir, sample) ?? false
        // Never climb in on top of a driver who is still in the seat.
        if (!didEject && activeTarget.hasOccupant()) return abort('eject_failed', true)
        occupantEjected = didEject
        occupantEjectedNow = didEject
      }

      if (phaseTime >= phaseDuration) {
        startPhase('enter', CAR_ENTRY_ENTER_DUR_S)
      }
      poseOut = buildPose(phase as Exclude<CarEntryPhase, 'idle'>, anc, undefined, 0)
      return { active: true, phase, completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow }
    }

    // One path in both directions. Keep the outside foot on the street until
    // the inside leg is lifted, then transfer weight as the pelvis lowers.
    const progress = clamp01(phaseTime / phaseDuration)
    const frac = leaving ? 1 - progress : progress
    const seatWorld = sample.placeLocal(anc.seatLocal)
    if (!leaving && wayClear(safeExterior, doorWorld[0], doorWorld[2])) setSafeExterior(doorWorld[0], doorY, doorWorld[2])
    doorWorld[1] = doorY
    const { seatBlend, frame } = seatTransfer(curAt, leaving ? safeExterior : doorWorld, seatWorld, sample.rot, basis.doorFaceYaw, anc, frac)

    if (anc.hasDoor) {
      const closeFactor = smoothstep(CAR_ENTRY_CLOSE_DOOR_START, CAR_ENTRY_CLOSE_DOOR_END, frac)
      doorAngle = DOOR_OPEN_MAX_RAD * (1 - closeFactor)
      activeTarget.setDoorAngle?.(doorAngle)
    }

    if (phase === 'exit') {
      if (!doorOpenedSent && doorAngle > 0.01) {
        doorOpenedSent = true
        doorOpenedNow = true
      }
      if (progress >= 1) {
        curYaw = basis.doorFaceYaw
        startPhase('close', EXIT_CLOSE_SECONDS)
        poseOut = buildPose('close', anc, undefined, 0)
      } else poseOut = buildPose('exit', anc, frame, seatBlend, 0)
      return { active: true, phase, completed: false, aborted: null, doorOpenedNow, occupantEjectedNow: false }
    }

    if (phaseTime >= phaseDuration) {
      doorAngle = 0
      activeTarget.setDoorAngle?.(0)
      const result = activeTarget.completeMount()
      if (result === 'mounted') {
        clearState(null, false)
        return { active: false, phase: 'idle', completed: true, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
      }
      if (result === 'failed') {
        return abort('wake_failed', false)
      }
      // `waiting`: hold smoothly at the seated final frame briefly until the waking car lands.
      wakeWaitTime += dt
      if (wakeWaitTime > CAR_ENTRY_WAKE_WAIT_S) {
        return abort('wake_failed', false)
      }
      phaseTime = phaseDuration
    }

    poseOut = buildPose('enter', anc, frame, seatBlend, 0)
    return { active: true, phase: 'enter', completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
  }

  const cancel: CarEntryController['cancel'] = (reason = 'cancel') => {
    if (phase === 'idle') return false
    clearState(reason, true)
    return true
  }

  const reset: CarEntryController['reset'] = () => {
    for (const cd of closingDoors) cd.target.setDoorAngle?.(0)
    closingDoors.length = 0
    if (phase !== 'idle') clearState('reset', false)
    else lastAbortReason = null
    hasSafeExterior = false
  }

  return {
    get active() { return phase !== 'idle' },
    get phase() { return phase },
    get phaseTime() { return phaseTime },
    get phaseDuration() { return phaseDuration },
    get doorAngle() { return doorAngle },
    get targetId() { return target ? target.id : null },
    get lastAbortReason() { return lastAbortReason },
    get occupantEjected() { return occupantEjected },
    get pose() { return poseOut },
    get safeExteriorAt() { return hasSafeExterior ? ([safeExterior[0], safeExterior[1], safeExterior[2]] as const) : null },
    get target() { return target },
    get anchors() { return anchors },
    start,
    startExit,
    step,
    cancel,
    reset,
  }
}
