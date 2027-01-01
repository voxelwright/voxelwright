// Physical vehicle entry state machine (#1279):
//   approach -> open -> [pull if occupied] -> enter -> [climb over to the wheel] -> driving -> [climb] -> exit -> close -> on foot
//
// The wheel is theirs when their hips are on the seat, not when the door is shut (#2590): from there `active` is false, the
// car drives, and `settling` is the rest of it, drawn in the moving car.
//
// It goes by any door the car has (#2447): `CarWay` says which seat, and from which side. The right-hand side is the left
// one as a mirror shows it: the same path, the same moments, the other hand and the other foot. Whoever takes the wheel
// from the right gets in there and climbs over (`car-climb.ts`).
//
// Pure TypeScript with zero WebGPU or DOM imports so `engine/test/car-entry.mjs` exercises every phase,
// fleet door-anchor alignment, OBB-aware approach path, occupant ejection, door swing, and interruption
// path directly in Node.
//
// Units: world cells (10 cm = 1 cell) and seconds on the simulation/frame clock (`dt`, never wall clock).
import { NAMED } from './moves.ts'
import type { Doing, FootPlants, PersonCarEntryAnim } from './people.ts'
import { CLIMB_SECONDS, climbHands, climbHips } from './car-climb.ts'

/** Half a standing body, and a little. */
const HALF_BODY_CELLS = 2.2

export type CarSeat = 'driver' | 'front' | 'rearLeft' | 'rearRight'
export type CarSide = 'left' | 'right'
export type CarDoorName = 'frontLeft' | 'frontRight' | 'rearLeft' | 'rearRight'
/** The angle's name for each door, on whatever is drawn as the car. */
export const DOOR_FIELDS = { frontLeft: 'doorFL', frontRight: 'doorFR', rearLeft: 'doorRL', rearRight: 'doorRR' } as const

/** Which seat somebody takes or leaves, and by which side. Only the wheel is reached from both. */
export interface CarWay {
  readonly seat?: CarSeat
  readonly side?: CarSide
  /** What is done in place of taking the wheel (`CarEntryTarget.completeMount`) once they sit: for a passenger. */
  readonly seated?: () => 'mounted' | 'waiting' | 'failed'
}

/** The side a seat is reached from, whatever was asked. */
export const sideOfSeat = (seat: CarSeat, asked: CarSide = 'left'): CarSide =>
  seat === 'driver' ? asked : seat === 'rearLeft' ? 'left' : 'right'
/** The seat behind the door they use: whoever takes the wheel from the right sits down beside it first. */
export const seatByDoor = (seat: CarSeat, side: CarSide): CarSeat => seat === 'driver' && side === 'right' ? 'front' : seat
const DOOR_OF_SEAT: Readonly<Record<CarSeat, CarDoorName>> = { driver: 'frontLeft', front: 'frontRight', rearLeft: 'rearLeft', rearRight: 'rearRight' }

export type CarEntryPhase = 'idle' | 'approach' | 'open' | 'pull' | 'enter' | 'climb' | 'exit' | 'close'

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
/** The same from the door's hinge, where the panel is (cells). */
const DOOR_STAND_FROM_HINGE_CELLS = 5.4
const SILL_FROM_HINGE_CELLS = 6.4
/** Lateral stand-off beside an open vehicle with no door (scooter/kart, cells). */
export const OPEN_VEHICLE_STANDOFF_CELLS = 4.5
/** Maximum driver-door swing angle (radians; ~70 deg). A low coupe's window frame leans in over the seat: at 62 deg it was
 * through a shoulder. */
export const DOOR_OPEN_MAX_RAD = 1.22
/** How far this door opens (radians): a long one less, or its pull is out of reach from the seat. */
export const doorOpenRad = (door: { readonly length: number; readonly openRadians?: number }): number =>
  Math.min(door.openRadians ?? DOOR_OPEN_MAX_RAD, DOOR_OPEN_MAX_RAD, Math.max(1.1, DOOR_OPEN_MAX_RAD - (door.length - 11.5) * 0.07))
/** Horizontal arrival tolerance to the driver-door anchor before starting `open` (cells). */
export const DOOR_APPROACH_ARRIVE_CELLS = 2.8
/** Approach run speed (cells/s; 4.5 m/s): a run on foot, so nobody has to slow down for the car. */
export const DOOR_APPROACH_RUN_SPEED = 45
/** How fast they get up to it (cells/s, a second), as the motor on foot does. */
const DOOR_APPROACH_QUICKENS = 250
/** Speed as they reach for the handle (cells/s; 2.4 m/s): the last step is taken with the hand on its way (`swing`). */
export const DOOR_APPROACH_WALK_SPEED = 24
/** Distance from the door where the player eases from running to that (cells). */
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
/** Phase durations (seconds) for the whole takes from `style-c.chr`: `car_open` (1.37 s as recorded) and `car_enter` (1.77 s)
 * play 1.5 times as fast, which still looks like a person (#2590). `car_pull` is shared with the driver who is pulled out. */
export const CAR_ENTRY_OPEN_DUR_S = 0.92
export const CAR_ENTRY_PULL_DUR_S = 1.79
export const CAR_ENTRY_ENTER_DUR_S = 1.18
/** Where in each take somebody who gets in begins: before it, the recorded person only stands, or shifts their weight. */
export const CAR_ENTRY_OPEN_FROM = 0.06
export const CAR_ENTRY_ENTER_FROM = 0.18
/** How far through `enter` the hips are down on the seat: the car is theirs, and the door is on its way shut. */
export const CAR_ENTRY_HANDOVER = 0.76
/** The same of the climb from the other seat. */
export const CLIMB_HANDOVER = 0.78
/** How much faster somebody who climbs over goes from when they are down on the first seat, and how much faster than
 * `CLIMB_SECONDS` the climb goes, on the way in and on the way out. */
const CLIMBER_SETTLES = 1.7, CLIMBER_PACE = 1.6, CLIMBS_OUT_PACE = 1.28
/** And whoever is in a hurry: a movement key, or the enter key again. */
const HURRY_PACE = 1.3, HURRIES_OUT_PACE = 2.5
/** Progress in `pull` when the seated driver joins the paired reach. */
export const CAR_ENTRY_PULL_EJECT_FRAC = 0.21
export const DRIVER_RISE_SECONDS = 1.06
export const DRIVER_STUMBLE_SECONDS = 0.72

/** One clock for both actors while the player has hold of the driver's arm.
 * If entry aborts the street resumes the driver's clock from this exact pose. */
export interface DriverPull {
  elapsed: number
  held: boolean
  grip?: PersonCarEntryAnim['grip']
  /** Only the street knows the driver and whether there's room for a full landing. */
  driverSeed?: number
}
/** Normalized clip progress in `open` over which the driver's door swings from 0 to `DOOR_OPEN_MAX_RAD`. */
export const CAR_ENTRY_OPEN_DOOR_START = 0.31
export const CAR_ENTRY_OPEN_DOOR_END = 0.74
/** Normalized clip progress in `enter` over which the driver's door swings shut from `DOOR_OPEN_MAX_RAD` to 0. */
export const CAR_ENTRY_CLOSE_DOOR_START = 0.57
export const CAR_ENTRY_CLOSE_DOOR_END = 0.86
/**
 * Model-space yaw turn baked into `car_enter` from standing-facing-door (`f=0`) to seated-facing-wheel (`f=1`, radians).
 * Cancel this turn while the entrance clip is playing. Fade the correction out with that clip.
 */
export const CAR_ENTRY_ENTER_CLIP_YAW_OFFSET = 0.93
// Leave a stationary car with the same captured sit and reach, scrubbed in reverse.
// Keep the quick dismount for a moving or overturned vehicle.
const EXIT_MAX_SPEED_CELLS_PER_S = 3
/** How far through the rise both feet are on the street and the body has cleared the sill: a held run starts here. */
export const EXIT_STEP_OUT_FRAC = 0.86
/** A body this far past a door's free edge (cells) is out of the way of it swinging shut. */
const DOOR_SWEEP_CLEAR_CELLS = 4
const EXIT_MAX_HEIGHT_CHANGE_CELLS = 4
const EXIT_RISE_SECONDS = 1.09
const EXIT_CLOSE_SECONDS = 1.26
/** How far (cells) the car may be moved from beside somebody who is getting out of it, and for how long (seconds) they are still
 * in the seat and may go with it. What is drawn of a car is a frame or two behind what is told of its speed: with frames of
 * 0.2 s and longer it came to where it stood only after they had begun, 4.5 cells on, and they were on their feet at once. */
const EXIT_MOVED_CELLS = 3, EXIT_SEATED_SECONDS = 0.2
/** Minimum vehicle up-vector Y component (~56 deg tilt); a flipped/rolled vehicle aborts entry cleanly. */
export const CAR_ENTRY_MAX_TILT_COS = 0.55
/** Grace window (seconds) ignoring pre-held movement keys after starting entry so walking up + tapping F never self-cancels. */
export const CAR_ENTRY_MOVE_GRACE_S = 0.22
/** Max time (seconds) waiting at the seated end of `enter` for an async street-car wake to land before aborting cleanly. */
export const CAR_ENTRY_WAKE_WAIT_S = 1.5
/** Angular closing speed (rad/s) for a door left ajar when an entry is aborted. */
const DOOR_ABORT_CLOSE_RATE = 3.2

type Point = [number, number, number]
/** Rest-space driver panel in body cells, measured from its render mesh. */
export interface DriverDoor {
  readonly hinge: readonly [number, number, number]
  readonly length: number
  readonly openRadians?: number
  readonly top: number
  /** From the hinge toward the rear, inboard from the skin, down from the top. */
  readonly outer: readonly [number, number, number]
  readonly inner: readonly [number, number, number]
}

export interface CarEntryVehicleSpec {
  /** The driver's. */
  readonly door?: DriverDoor
  /** The others that swing. A car with two doors has no rear ones, and nobody gets in there. */
  readonly doors?: Partial<Readonly<Record<Exclude<CarDoorName, 'frontLeft'>, DriverDoor>>>
  /** The floor under each seat besides the driver's, in body cells, where the car says. */
  readonly places?: Partial<Readonly<Record<CarSeat, readonly [number, number, number]>>>
  /** Where the hands hold the steering wheel, straight ahead, in body cells. */
  readonly wheel?: { readonly left: readonly [number, number, number]; readonly right: readonly [number, number, number] }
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
  readonly door: DriverDoor
  readonly doorName: CarDoorName
  /** 1 on the left, -1 on the right, where left and right change places. */
  readonly mirror: 1 | -1
  /** From this side into the car, across it. */
  readonly inLocal: readonly [number, number, number]
  /** Stance between the sill and the fully swung panel. */
  readonly thresholdLocal: Point
  /** Floor anchor of the seat by this door in local vehicle cells (`[0..size]`). */
  readonly seatLocal: [number, number, number]
  /** Standing anchor just outside this door in local vehicle cells. */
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
  readonly cabinFloorOffset: number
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
  /** The vehicle itself, where it can be reached under more than one `id` (driven, and parked in the street): its door is one door. */
  readonly owner?: object
  readonly spec: CarEntryVehicleSpec
  readonly powertrain?: string
  /** Samples live vehicle state; returns `null` if vanished/destroyed. */
  sample(): CarEntryTargetPose | null
  /** True when an NPC driver is currently seated inside the driver's seat. */
  hasOccupant(): boolean
  /** Holds a stopped street vehicle in place once the player starts opening the door (or releases on abort). */
  setHold?(on: boolean): void
  /** Sets a door's open angle in radians (`0` = closed). */
  setDoorAngle?(rad: number, door: CarDoorName): void
  /** Physically ejects the seated NPC occupant out onto the street beside the driver's door. Returns true if ejected. */
  ejectOccupant?(worldAt: readonly [number, number, number], outDir: readonly [number, number, number], sample: CarEntryTargetPose, pull: DriverPull): boolean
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
  readonly cabinFloorOffset?: number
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
  /** The way asked for is straight on: they mean to drive off, and it never turns them back from the door. */
  readonly onward?: boolean
  /** The enter key again: they hurry, from the door on. */
  readonly hurryPressed?: boolean
  /** Optional terrain height sampler `(x, z, refY) -> feetY` in world cells. */
  readonly groundAt?: (x: number, z: number, refY: number) => number
  /** Where the player stands on foot, if they do: a door left open waits for them to clear its swing. */
  readonly walkerAt?: readonly [number, number, number] | null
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

const stride = (from: Point, to: Point, t: number): FootPlants['left'] => {
  const swing = 4 * t * (1 - t)
  return [
    from[0] + (to[0] - from[0]) * t,
    from[1] + (to[1] - from[1]) * t + 0.9 * swing,
    from[2] + (to[2] - from[2]) * t,
    swing,
  ]
}

// On clear pavement the driver tips forward before the player lets go.
// The recorded prone take has the hands down at 39%, body down at 20%,
// and its first upright stride at 68%. The catch is faster than the push up.
export const DRIVER_RECOVERY_SECONDS = 2.18
export function driverLanding(t: number): number {
  if (t < 0.43) return 0.68 * (1 - smoothstep(-0.21, 0.43, t))
  return 0.68 * smoothstep(0.50, DRIVER_RECOVERY_SECONDS, t)
}

/** Carry the momentum past release, braking as the palms take the weight. */
export function driverSlide(age: number): number {
  const t = clamp01(age / 0.36)
  return 4.8 * (1 - (1 - t) ** 2)
}

function stepOrigin(at: Point, way: Point, travel: number) {
  return (ahead: number, right: number): Point => [
    at[0] + way[0] * (ahead - travel) - way[2] * right, at[1],
    at[2] + way[2] * (ahead - travel) + way[0] * right,
  ]
}

/** A boot hits the street before the driver lets go. The trailing boot
 * comes through as the first one pushes off. End before the hands land. */
export function driverFooting(at: Point, way: Point, t: number): FootPlants | undefined {
  if (t <= -0.48 || t >= 0.045) return undefined
  const shoe = stepOrigin(at, way, driverSlide(t))
  return {
    weight: smoothstep(-0.48, -0.32, t) * (1 - smoothstep(-0.04, 0.045, t)),
    left: stride(shoe(-4.2, -1.45), shoe(-1.25, -1.6), smoothstep(-0.14, 0.04, t)),
    right: stride(shoe(-7.5, 1.6), shoe(-1.65, 1.7), smoothstep(-0.36, -0.14, t)),
  }
}

// Keep some speed at release. Both the grip and the departing hips follow
// this path so a long cabin doesn't stretch the hand away from the arm.
function pullTravel(u: number): number {
  return smoothstep(0.08, 1.20, u) / smoothstep(0.08, 1.20, 1)
}

// Root travel in cells after release, braking from 10 cells/s during the turn.
export function stumbleDistance(t: number): number {
  const age = Math.max(0, Math.min(DRIVER_STUMBLE_SECONDS, t))
  return 10 * age * (1 - 0.5 * age / DRIVER_STUMBLE_SECONDS)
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

/** How far along a last step is (0 to 1) that began at `speed` times its own length and ends standing. */
const comeToRest = (t: number, speed: number): number => t * t * (3 - 2 * t) + Math.min(3, speed) * t * (1 - t) ** 2

/** How much of the way forward to the seat is gone as they pass the opening. */
const SEAT_FORWARD_FIRST = 0.24

/** How far into the seat (`seatBlend`) somebody is when the door has shut on them, and how far out of it when it opens. */
const SEATED_AT_DOOR = smoothstep(0.35, 0.94, CAR_ENTRY_CLOSE_DOOR_END)
/** Whether the body of the car hides somebody on their way in or out: an enclosed one, once they are in the seat or climb between two. */
export const behindDoors = (enclosed: boolean, seatBlend: number): boolean => enclosed && seatBlend >= SEATED_AT_DOOR

/** Place a rider at the recorded point in the sit, shared by the player and departing drivers.
 * The outside foot stays planted until the inner leg lifts. Unwind the take's turn as Driving replaces it. */
export function seatTransfer(
  at: [number, number, number], outside: readonly number[], seat: readonly number[],
  rot: readonly number[], doorYaw: number, cabin: { localYaw: number; enclosed: boolean; mirror?: 1 | -1 }, frac: number, pulled = false,
) {
  const travel = smoothstep(0.29, 0.81, frac)
  // A displaced driver travels farther, carried by the pull even after clearing the sill.
  const across = pulled ? 1 - pullTravel(1 - frac) : travel
  // Behind the open door first, and then forward to the wheel: forward sooner, a shoulder goes through the window's frame,
  // which leans in over a low seat. Later, the hips go through the rear edge of the opening.
  const ix = Math.sin(doorYaw), iz = -Math.cos(doorYaw), dx = seat[0] - outside[0], dz = seat[2] - outside[2], inward = dx * ix + dz * iz
  const along = pulled ? across : SEAT_FORWARD_FIRST * smoothstep(0.35, 0.6, frac) + (1 - SEAT_FORWARD_FIRST) * smoothstep(0.38, 0.94, frac)
  at[0] = outside[0] + ix * inward * across + (dx - ix * inward) * along
  at[1] = outside[1] + (seat[1] - outside[1]) * travel
  at[2] = outside[2] + iz * inward * across + (dz - iz * inward) * along
  const seatBlend = cabin.enclosed ? smoothstep(0.35, 0.94, frac) : 0
  const turn = (cabin.mirror ?? 1) * CAR_ENTRY_ENTER_CLIP_YAW_OFFSET * (1 - drivingBlend(frac))
  const qStart = quatFromPersonYaw(doorYaw)
  const qEnd = mulQuat(rot, quatFromPersonYaw(cabin.localYaw + turn))
  return { seatBlend, frame: nlerpQuat(qStart, qEnd, smoothstep(0.28, 0.78, frac)) }
}

/** A point of the body as the other side has it, across the car's middle line. */
const across = (p: readonly number[], size: readonly number[], right: readonly number[]): Point => {
  const off = 2 * ((p[0] - size[0] / 2) * right[0] + (p[2] - size[2] / 2) * right[2])
  return [p[0] - off * right[0], p[1], p[2] - off * right[2]]
}

/** Only cars have a way in on the right. A bus or a tram is taken at its driver's: by its kind, or by its length (cells) where only that is known. */
const oneCabDoor = ({ kind, size }: CarEntryVehicleSpec): boolean =>
  kind !== undefined && kind !== 'car' && kind !== 'robotaxi' || Math.max(size[0], size[2]) > 75

/** The seats of a car somebody can get into by a door that opens, the driver's first. */
export function seatsWithDoors(spec: CarEntryVehicleSpec): CarSeat[] {
  if (oneCabDoor(spec) || !computeCarEntryAnchors(spec).hasDoor) return ['driver']
  return ['driver', 'front', ...(spec.doors?.rearLeft ? ['rearLeft' as const] : []), ...(spec.doors?.rearRight ? ['rearRight' as const] : [])]
}

/**
 * Computes consistent LHD driver-side door stand, occupant ejection, and seat anchors in local vehicle cells
 * across the entire fleet (hero HMS1 cars, traffic saloons/SUVs, police cruisers, PayMo robotaxis, buses, scooters).
 */
export function computeCarEntryAnchors(spec: CarEntryVehicleSpec, seat: CarSeat = 'driver', side: CarSide = sideOfSeat(seat)): CarEntryAnchors {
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

  const by = seatByDoor(seat, side), doorName = DOOR_OF_SEAT[by], mirror = side === 'right' ? -1 : 1
  // Into the car from the side they stand on. On the left that is the car's own right.
  const n: readonly [number, number, number] = [r[0] * mirror || 0, 0, r[2] * mirror || 0]
  if (by !== 'driver') {
    const own = spec.places?.[by]
    // With no word from the car, the seat beside is the driver's across the middle, and one behind stands to its door as
    // the driver's does to theirs, a little nearer: a rear door is short.
    if (own) seatLocal = [own[0], own[1], own[2]]
    else {
      if (mirror < 0) seatLocal = across(seatLocal, spec.size, r)
      const rear = by === 'front' ? undefined : spec.doors?.[doorName as 'rearLeft'], front = spec.door
      if (rear && front) for (const k of [0, 2] as const) seatLocal[k] += f[k] * 0.86 * ((rear.hinge[0] - front.hinge[0]) * f[0] + (rear.hinge[2] - front.hinge[2]) * f[2])
    }
  }

  const openKind = spec.kind === 'scooter' || spec.kind === 'kart' || spec.kind === 'moped' || spec.kind === 'raft' || spec.kind === 'broom'
  const enclosed = spec.cabin ? spec.cabin.enclosed : (!openKind && wide > 8)
  const hasDoor = enclosed
  const doorStandoff = hasDoor ? DOOR_STANDOFF_CELLS : OPEN_VEHICLE_STANDOFF_CELLS

  const rawAlong = (seatLocal[0] - sx * 0.5) * f[0] + (seatLocal[2] - sz * 0.5) * f[2]
  const along = Math.max(-halfLong * 0.42, Math.min(halfLong * 0.45, rawAlong))
  const sidePoint = (x: number, out: number): Point => [sx / 2 + f[0] * x - n[0] * (halfWide + out), 0,
    sz / 2 + f[2] * x - n[2] * (halfWide + out)]
  // Older bodies have no labelled panel. Keep the same motion on a nominal
  // door, without moving scooters or open vehicles away from their seat.
  const own = doorName === 'frontLeft' ? spec.door : spec.doors?.[doorName]
  const door: DriverDoor = own ?? (doorName === 'frontRight' && spec.door ? { ...spec.door, hinge: across(spec.door.hinge, spec.size, r) } : undefined) ?? { hinge: sidePoint(along + 6, 0), length: 11, top: Math.min(11, sy * 0.7),
    outer: [10.25, 0.3, 0.4], inner: [6, 2, 0.8] }
  const hingeAlong = (door.hinge[0] - sx / 2) * f[0] + (door.hinge[2] - sz / 2) * f[2]
  const doorAlong = hasDoor ? hingeAlong - door.length - 2.35 : along
  const latOut = halfWide + doorStandoff
  // Beside the door, and the door may stand well in from the car's widest point: from farther out, the swing carries them
  // off the shoe they stand on.
  const hingeOut = -((door.hinge[0] - sx / 2) * n[0] + (door.hinge[2] - sz / 2) * n[2])
  const standOut = hasDoor ? Math.min(latOut, hingeOut + DOOR_STAND_FROM_HINGE_CELLS) : latOut
  const thresholdLocal = sidePoint(hasDoor ? Math.min(along - 0.8, hingeAlong - (by === 'driver' || by === 'front' ? 9.65 : Math.min(9.65, door.length * 0.88))) : along, (hasDoor ? Math.min(latOut, hingeOut + SILL_FROM_HINGE_CELLS) : latOut) - halfWide)
  const doorStandLocal: [number, number, number] = [
    +(sx * 0.5 + f[0] * doorAlong - n[0] * standOut).toFixed(2),
    0,
    +(sz * 0.5 + f[2] * doorAlong - n[2] * standOut).toFixed(2),
  ]

  // Ejected driver steps outward and slightly rearward so they clear the open door and entering player.
  const ejectLat = latOut + 7.5
  const ejectAlong = Math.min(along - 2, hingeAlong - 12.2)
  const ejectLocal: [number, number, number] = [
    +(sx * 0.5 + f[0] * ejectAlong - n[0] * ejectLat).toFixed(2),
    0,
    +(sz * 0.5 + f[2] * ejectAlong - n[2] * ejectLat).toFixed(2),
  ]

  const cabinHeight = spec.cabin ? +Math.max(8, spec.cabin.ceilY - spec.cabin.floorY).toFixed(2) : Math.max(9.5, sy * 0.72)
  const cabinHalfW = spec.cabin ? spec.cabin.halfW : Math.max(2.4, Math.min(4.2, wide * 0.22))
  const cabinFloorOffset = spec.cabin ? +(spec.cabin.floorY - seatLocal[1]).toFixed(2) : 0

  return {
    seatLocal,
    door, doorName, mirror, inLocal: n, thresholdLocal,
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
    cabinFloorOffset,
  }
}

/**
 * Computes the next horizontal steering waypoint in world `(x, z)` so approaching from the passenger side,
 * front bumper, or rear bumper (or, with `mirror` -1, from the driver's side to a right-hand door) routes cleanly around the vehicle's OBB instead of clipping through its body.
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
  mirror: 1 | -1 = 1,
): { readonly x: number; readonly z: number; readonly isFinalDoor: boolean } {
  const rx = -fz * mirror
  const rz = fx * mirror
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

const sameDoor = (cd: { readonly target: CarEntryTarget; readonly door: CarDoorName }, car: CarEntryTarget, door: CarDoorName): boolean => cd.door === door && sameCar(cd.target, car)
const sameCar = (a: CarEntryTarget, b: CarEntryTarget): boolean => a.id === b.id || (a.owner !== undefined && a.owner === b.owner)

interface ClosingDoor {
  target: CarEntryTarget
  door: CarDoorName
  angle: number
  /** The player set off while this door was open: it stays so until they are out of its swing. */
  waits?: DriverDoor
  frontLocal: readonly [number, number, number]
  inLocal: readonly [number, number, number]
}

/** The hinge and free edge of a door swung open by `angle`, in world cells. */
function doorSpan(door: DriverDoor, front: readonly number[], into: readonly number[], angle: number, sample: CarEntryTargetPose): [Point, Point] {
  const along = -door.length * Math.cos(angle), across = -door.length * Math.sin(angle)
  return [sample.placeLocal(door.hinge), sample.placeLocal([
    door.hinge[0] + front[0] * along + into[0] * across, door.hinge[1],
    door.hinge[2] + front[2] * along + into[2] * across])]
}

/**
 * The way to set off so as to pass outside a door's free edge instead of through its panel. `dir` is a unit
 * direction on the ground, and comes back unchanged when the panel is not in the way.
 */
export function wayRoundDoor(
  hinge: readonly number[], tip: readonly number[], at: readonly number[], dir: readonly [number, number],
): readonly [number, number] {
  const px = tip[0] - hinge[0], pz = tip[2] - hinge[2], long = Math.hypot(px, pz)
  if (long < 1e-3) return dir
  const ux = px / long, uz = pz / long
  // The panel as a line from the hinge to a body's width past its edge.
  const reach = long + DOOR_SWEEP_CLEAR_CELLS
  const dx = at[0] - hinge[0], dz = at[2] - hinge[2]
  const side = dx * -uz + dz * ux, turn = dir[0] * -uz + dir[1] * ux
  if (side * turn >= -1e-6) return dir
  const far = -side / turn
  const meets = dx * ux + dz * uz + far * (dir[0] * ux + dir[1] * uz)
  if (far > long + 6 || meets < 0 || meets >= reach) return dir
  const wx = hinge[0] + ux * reach - at[0], wz = hinge[2] + uz * reach - at[2], w = Math.hypot(wx, wz)
  return w < 1e-3 ? dir : [wx / w, wz / w]
}

export interface CarEntryController {
  readonly active: boolean
  /** They have the car (`active` is over) and are still settling into the seat and pulling the door shut: how to draw them. `step` does it. */
  readonly settling: CarEntryPose | null
  /** A door that was let go of is still swinging shut, whether or not anything is `active`: `step` does it. */
  readonly closing: boolean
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
  /** How far over to the wheel somebody has climbed (0 in the seat beside it, 1 at it), or null. */
  readonly climbed: number | null
  /** The seat somebody is on their way into or out of, and by which side. */
  readonly way: { readonly seat: CarSeat; readonly side: CarSide }
  /**
   * The side to take the wheel from: the one they stand on, unless something is against that door. The left with a driver
   * in the seat, who is pulled out there, and on what has only a driver's door.
   */
  sideFor(target: CarEntryTarget, feet: readonly [number, number, number]): CarSide
  /** `startSpeed`: how fast they come (cells a second). */
  start(target: CarEntryTarget, startFeet: readonly [number, number, number], startYaw: number, way?: CarWay, startSpeed?: number): boolean
  /** Gets out of a seat. With no side given the driver goes by the one that is free, their own door first. */
  startExit(target: CarEntryTarget, groundAt: NonNullable<CarEntryStepInput['groundAt']>, way?: CarWay): boolean
  /**
   * Whether the driver could step out of this car but for its speed, which `startExit` refuses like any other bar: it
   * is upright, and there is room to land where it is or `ahead` cells along its nose, where it will have stopped.
   */
  exitRolls(target: CarEntryTarget, groundAt: NonNullable<CarEntryStepInput['groundAt']>, ahead?: number): boolean
  /** Where the body on foot belongs while the player gets out (cells): under the animated one, so either can take over. */
  readonly walkerAt: readonly [number, number, number] | null
  /** Turns a way on foot round a door the player left open (`wayRoundDoor`). */
  wayRound(at: readonly number[], dir: readonly [number, number]): readonly [number, number]
  step(input: CarEntryStepInput): CarEntryStepResult
  cancel(reason?: CarEntryAbortReason): boolean
  reset(): void
}

export interface CarEntryControllerOptions {
  /** Whether the world cell at `(x, y, z)` (cells) is solid to a body on foot. Without it nothing blocks the way. */
  readonly solidAt?: (x: number, y: number, z: number) => boolean
  /** Whether a car stands within `radius` of a place, or is about to. */
  readonly carAt?: (x: number, y: number, z: number, radius: number) => boolean
}

export function createCarEntryController(options: CarEntryControllerOptions = {}): CarEntryController {
  const { solidAt, carAt } = options
  let phase: CarEntryPhase = 'idle'
  let exitGround: CarEntryStepInput['groundAt']
  let phaseTime = 0
  let phaseDuration = 0
  let totalTime = 0
  let wakeWaitTime = 0
  let moveGraceCleared = false
  let hurried = false
  /** The car is theirs, and the rest is only drawn. */
  let handed = false
  let target: CarEntryTarget | null = null
  let anchors: CarEntryAnchors | null = null
  let doorAngle = 0
  let doorOpenedSent = false
  let occupantEjected = false
  let pull: DriverPull | undefined
  const releaseDriver = () => {
    if (!pull) return
    pull.held = false
    pull.grip = undefined
    pull = undefined
  }
  let lastAbortReason: CarEntryAbortReason | null = null
  let wakeRequested = false

  const curAt: [number, number, number] = [0, 0, 0]
  const safeExterior: [number, number, number] = [0, 0, 0]
  let hasSafeExterior = false
  const walker: Point = [0, 0, 0]
  let curYaw = 0
  let arrivalYaw = 0
  const arrival: Point = [0, 0, 0]
  /** How fast they go on their way to the door, and how fast they came up to it (cells a second). */
  let curSpeed = 0, arrivalSpeed = 0
  let curStride = 0
  let curWalking = 0
  let curRunning = 0
  let curPace = 0
  let poseOut: CarEntryPose | null = null
  let grip: PersonCarEntryAnim['grip']
  let steps: PersonCarEntryAnim['steps']
  let climb: PersonCarEntryAnim['climb']
  let seat: CarSeat = 'driver', side: CarSide = 'left', leavingCar = false, seated: CarWay['seated']
  let climbed: number | null = null
  /** They sit down beside the wheel and climb over, or the other way about. */
  const climbs = () => seat === 'driver' && side === 'right'
  /** The hand and the foot nearer the hinge on the left are the other ones on the right. */
  const near = () => side === 'left' ? 'left' as const : 'right' as const
  const far = () => side === 'left' ? 'right' as const : 'left' as const
  const feet = (at: FootPlants): FootPlants => side === 'left' ? at : { weight: at.weight, left: at.right, right: at.left }

  const closingDoors: ClosingDoor[] = []

  const stepClosingDoors = (dt: number, walker: CarEntryStepInput['walkerAt']): void => {
    if (!(dt > 0)) return
    for (let i = closingDoors.length - 1; i >= 0; i--) {
      const cd = closingDoors[i]
      const s = cd.target.sample()
      if (!s || !s.alive) {
        cd.target.setDoorAngle?.(0, cd.door)
        closingDoors.splice(i, 1)
        continue
      }
      if (cd.waits && walker) {
        const hinge = s.placeLocal(cd.waits.hinge)
        if (Math.hypot(walker[0] - hinge[0], walker[2] - hinge[2]) < cd.waits.length + DOOR_SWEEP_CLEAR_CELLS) continue
      }
      cd.waits = undefined
      cd.angle = Math.max(0, cd.angle - DOOR_ABORT_CLOSE_RATE * dt)
      cd.target.setDoorAngle?.(cd.angle, cd.door)
      if (cd.angle <= 1e-4) {
        cd.target.setDoorAngle?.(0, cd.door)
        closingDoors.splice(i, 1)
      }
    }
  }

  const queueDoorClose = (t: CarEntryTarget, angle: number, anc: CarEntryAnchors, waits: boolean): void => {
    const { frontLocal, inLocal, door, doorName } = anc
    if (angle <= 0.005) {
      t.setDoorAngle?.(0, doorName)
      return
    }
    // By vehicle id: a retry gets a new target wrapper for the same car.
    const existing = closingDoors.find((c) => sameDoor(c, t, doorName))
    const next = { target: t, door: doorName, angle, frontLocal, inLocal, waits: waits ? door : undefined }
    if (existing) Object.assign(existing, next)
    else closingDoors.push(next)
  }

  const clearState = (abortReason: CarEntryAbortReason | null, keepClosingDoor: boolean): void => {
    releaseDriver()
    const hadIt = handed
    const prevTarget = target
    const prevAngle = doorAngle
    if (prevTarget && anchors) {
      prevTarget.setHold?.(false)
      if (keepClosingDoor) queueDoorClose(prevTarget, prevAngle, anchors, phase === 'exit' || phase === 'close')
      else prevTarget.setDoorAngle?.(0, anchors.doorName)
    }
    phase = 'idle'
    phaseTime = 0
    phaseDuration = 0
    totalTime = 0
    wakeWaitTime = 0
    moveGraceCleared = false
    target = null
    anchors = null
    exitGround = undefined
    doorAngle = 0
    doorOpenedSent = false
    occupantEjected = false
    wakeRequested = false
    seated = undefined
    leavingCar = false
    handed = false
    climbed = null
    curWalking = 0
    curRunning = 0
    curPace = 0
    poseOut = null
    grip = undefined
    steps = undefined
    climb = undefined
    if (abortReason !== null && !hadIt) lastAbortReason = abortReason
  }

  const worldBasis = (pose: CarEntryTargetPose, anc: CarEntryAnchors) => {
    const fwd3 = rotateQuat(pose.rot, anc.frontLocal)
    const fwdLen = Math.hypot(fwd3[0], fwd3[2]) || 1
    const fx = fwd3[0] / fwdLen
    const fz = fwd3[2] / fwdLen
    // Into the car from the side they stand on: the car's own right, from the left.
    const rx = -fz * anc.mirror
    const rz = fx * anc.mirror
    const up = rotateQuat(pose.rot, [0, 1, 0])
    // Standing outside the door, facing INTO the vehicle:
    const doorFaceYaw = Math.atan2(rx, -rz)
    return { fx, fz, rx, rz, upY: up[1], rise: fwd3[1] / fwdLen, doorFaceYaw }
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

  /** `from`: how much of it is left out at the start (0 to 1). */
  const startPhase = (next: Exclude<CarEntryPhase, 'idle'>, duration: number, from = 0): void => {
    phase = next
    phaseTime = from * duration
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
      arrivalYaw = curYaw
      arrival[0] = curAt[0]; arrival[2] = curAt[2]
      startPhase('open', CAR_ENTRY_OPEN_DUR_S, CAR_ENTRY_OPEN_FROM)
    } else {
      requestWake(t)
      startPhase('enter', CAR_ENTRY_ENTER_DUR_S, CAR_ENTRY_ENTER_FROM)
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
        cabinFloorOffset: anc.cabinFloorOffset,
        seatBlend: 0,
      }
    }
    const clip = p === 'exit' ? 'enter' : p === 'close' ? 'open' : p
    const moveName = clip === 'open' ? 'car_open' : clip === 'pull' ? 'car_pull' : 'car_enter'
    const t = leavingCar ? Math.max(0, phaseDuration - phaseTime) : phaseTime
    // (Whoever climbs over has sat down: a body with no takes of its own sits through it.)
    const move: Doing = { move: NAMED[moveName], t: clip === 'climb' ? CAR_ENTRY_ENTER_DUR_S : t }
    return {
      at: [curAt[0], curAt[1], curAt[2]],
      yaw: yawOverride ?? curYaw,
      ...(frame ? { frame } : {}),
      walking: 0,
      running: 0,
      pace: 0,
      stride: curStride,
      carEntry: { phase: clip, seat, side, t, duration: phaseDuration, seatBlend, grip, steps, climb,
        brace: p === 'pull' && pull?.driverSeed !== undefined
          ? { seed: pull.driverSeed, weight: smoothstep(0.03, 0.25, pull.elapsed) * (1 - smoothstep(0.64, 0.87, pull.elapsed)) }
          : undefined },
      move,
      moveName,
      enclosed: anc.enclosed,
      cabinHeight: anc.cabinHeight,
      cabinHalfW: anc.cabinHalfW,
      cabinFloorOffset: anc.cabinFloorOffset,
      seatBlend,
    }
  }

  /** No other car stands where they would, nor where the door swings. */
  const carsApart = (sample: CarEntryTargetPose, { door, doorStandLocal, frontLocal: f, inLocal: n }: CarEntryAnchors): boolean => {
    if (!carAt) return true
    const open = doorOpenRad(door), back = -door.length * Math.cos(open), out = -door.length * Math.sin(open)
    const stand = sample.placeLocal(doorStandLocal)
    const tip = sample.placeLocal([door.hinge[0] + f[0] * back + n[0] * out, 0, door.hinge[2] + f[2] * back + n[2] * out])
    return !carAt(stand[0], stand[1], stand[2], HALF_BODY_CELLS) && !carAt(tip[0], tip[1], tip[2], 0.5)
  }

  /** Nothing against a door where they would stand: neither a wall nor another car. */
  const roomBeside = (sample: CarEntryTargetPose, anc: CarEntryAnchors, feetY: number): boolean => {
    if (!carsApart(sample, anc)) return false
    for (const local of [anc.doorStandLocal, anc.thresholdLocal]) {
      const [x, y, z] = sample.placeLocal(local)
      if (solidAt) for (const h of CLEAR_PROBE_HEIGHTS_CELLS) if (solidAt(x, Math.max(y, feetY) + h, z)) return false
    }
    return true
  }

  const sideFor: CarEntryController['sideFor'] = (next, at) => {
    const sample = next.sample(), left = computeCarEntryAnchors(next.spec)
    if (!sample || !left.hasDoor || oneCabDoor(next.spec) || next.hasOccupant()) return 'left'
    const { fx, fz, rx, rz } = worldBasis(sample, left)
    const dx = at[0] - sample.center[0], dz = at[2] - sample.center[2], out = dx * rx + dz * rz, along = dx * fx + dz * fz
    // Ahead of the car or behind it the wheel's own door is the nearer way to the wheel, until they are well over to the right.
    const by: CarSide = out > (Math.abs(along) > left.halfLong ? left.halfWide * 0.5 : 0) ? 'right' : 'left'
    const other: CarSide = by === 'left' ? 'right' : 'left'
    const free = (on: CarSide) => roomBeside(sample, on === 'left' ? left : computeCarEntryAnchors(next.spec, 'driver', on), at[1])
    return !free(by) && free(other) ? other : by
  }

  /** Whoever has sat down is done: another way in or out begins from there, and the door shuts by itself. */
  const idle = (): boolean => {
    if (handed) clearState(null, true)
    return phase === 'idle'
  }

  const start: CarEntryController['start'] = (nextTarget, startFeet, startYaw, way = {}, startSpeed = 0) => {
    // Re-pressing Enter while already entering is a strict no-op: never duplicate or reset mid-sequence.
    if (!idle()) return false
    const sample = nextTarget.sample()
    if (!sample || !sample.alive) return false
    const wants = way.seat ?? 'driver'
    if (wants !== 'driver' && !seatsWithDoors(nextTarget.spec).includes(wants)) return false
    // (A driver is pulled out by their own door.)
    const by = sideOfSeat(wants, wants === 'driver' && (nextTarget.hasOccupant() || oneCabDoor(nextTarget.spec)) ? 'left' : way.side)
    const anc = computeCarEntryAnchors(nextTarget.spec, wants, by)
    const basis = worldBasis(sample, anc)
    if (basis.upY < CAR_ENTRY_MAX_TILT_COS) return false
    if (sample.speed > CAR_ENTRY_MAX_TARGET_SPEED) return false

    const doorWorld = sample.placeLocal(anc.doorStandLocal)
    const dist = Math.hypot(doorWorld[0] - startFeet[0], doorWorld[2] - startFeet[2])
    if (dist > CAR_ENTRY_MAX_APPROACH_DIST) return false
    // Within arm's reach the entry commits at once, so a wall between is refused here.
    if (dist <= DOOR_APPROACH_ARRIVE_CELLS && !wayClear(startFeet, doorWorld[0], doorWorld[2])) return false

    // Remove target from any lingering closingDoors entry if re-entering the same car.
    const ci = closingDoors.findIndex((c) => sameDoor(c, nextTarget, anc.doorName))
    if (ci >= 0) {
      doorAngle = closingDoors[ci].angle
      closingDoors.splice(ci, 1)
    } else {
      doorAngle = 0
    }

    target = nextTarget
    anchors = anc
    seat = wants
    side = by
    seated = way.seated
    lastAbortReason = null
    totalTime = 0
    moveGraceCleared = false
    hurried = false
    doorOpenedSent = false
    occupantEjected = false
    wakeRequested = false
    curAt[0] = startFeet[0]
    curAt[1] = startFeet[1]
    curAt[2] = startFeet[2]
    setSafeExterior(startFeet[0], startFeet[1], startFeet[2])
    curYaw = wrapAngle(startYaw)
    arrivalSpeed = curSpeed = Number.isFinite(startSpeed) ? Math.max(0, Math.min(DOOR_APPROACH_RUN_SPEED, startSpeed)) : 0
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

  const exitHeight = (ground: NonNullable<CarEntryStepInput['groundAt']>, point: readonly number[]): number => {
    const y = ground(point[0], point[2], point[1])
    return Math.abs(y - point[1]) <= EXIT_MAX_HEIGHT_CHANGE_CELLS ? y : NaN
  }

  /** Where the feet land, `ahead` cells further along the car's nose and the grade it is on, or null: the whole landing and the path from the sill must be clear. */
  const landing = (anc: CarEntryAnchors, sample: CarEntryTargetPose, groundAt: NonNullable<CarEntryStepInput['groundAt']>, ahead = 0): Point | null => {
    const basis = worldBasis(sample, anc)
    const there = (local: readonly [number, number, number]): Point => { const p = sample.placeLocal(local); return [p[0] + basis.fx * ahead, p[1] + basis.rise * ahead, p[2] + basis.fz * ahead] }
    const stand = there(anc.doorStandLocal), sill = there(anc.thresholdLocal)
    const [x, , z] = stand, y = exitHeight(groundAt, stand)
    if (!Number.isFinite(y) || !Number.isFinite(exitHeight(groundAt, sill))) return null
    if (solidAt) {
      const span = (sill[0] - x) * basis.fx + (sill[2] - z) * basis.fz
      for (let across = -2; across <= anc.doorStandoff; across += 0.5) {
        for (let along = Math.min(0, span) - 2; along <= Math.max(0, span) + 2; along++) {
          const px = x + basis.rx * across + basis.fx * along
          const pz = z + basis.rz * across + basis.fz * along
          for (let h = 2; h <= 17; h++) if (solidAt(px, y + h, pz)) return null
        }
      }
    }
    return [x, y, z]
  }

  /** The ways out of a seat, the likeliest first: the driver's own door, then over the other seat and out on the right. */
  const waysOut = (spec: CarEntryVehicleSpec, from: CarSeat, by?: CarSide): CarSide[] =>
    from !== 'driver' ? [sideOfSeat(from)] : by ? [by] : oneCabDoor(spec) ? ['left'] : ['left', 'right']

  const exitRolls: CarEntryController['exitRolls'] = (next, groundAt, ahead = 0) => {
    if (phase !== 'idle') return false
    const anc = computeCarEntryAnchors(next.spec), sample = next.sample()
    if (!anc.hasDoor || !sample?.alive || sample.speed <= EXIT_MAX_SPEED_CELLS_PER_S || worldBasis(sample, anc).upY < CAR_ENTRY_MAX_TILT_COS) return false
    return waysOut(next.spec, 'driver').some((by) => {
      const at = by === 'left' ? anc : computeCarEntryAnchors(next.spec, 'driver', by)
      return landing(at, sample, groundAt) !== null || (ahead !== 0 && landing(at, sample, groundAt, ahead) !== null)
    })
  }

  const wayRound: CarEntryController['wayRound'] = (at, dir) => {
    for (const cd of closingDoors) {
      const sample = cd.waits && cd.target.sample()
      if (!cd.waits || !sample) continue
      const [hinge, tip] = doorSpan(cd.waits, cd.frontLocal, cd.inLocal, cd.angle, sample)
      return wayRoundDoor(hinge, tip, at, dir)
    }
    return dir
  }

  const startExit: CarEntryController['startExit'] = (next, groundAt, way = {}) => {
    if (!idle()) return false
    const from = way.seat ?? 'driver', ways = waysOut(next.spec, from, way.side)
    if (from !== 'driver' && !seatsWithDoors(next.spec).includes(from)) return false
    let anc = computeCarEntryAnchors(next.spec, from, ways[0])
    const sample = next.sample()
    if (!anc.hasDoor || !sample?.alive || sample.speed > EXIT_MAX_SPEED_CELLS_PER_S) return false
    const basis = worldBasis(sample, anc)
    if (basis.upY < CAR_ENTRY_MAX_TILT_COS) return false
    // A blocked side keeps the normal dismount's search for a clear alternative.
    // The first side with neither a wall nor a car against it, or else the first with no wall.
    let land: Point | null = null, by = ways[0]
    for (const amongCars of carAt ? [true, false] : [false]) for (const on of ways) {
      if (land) break
      const at = computeCarEntryAnchors(next.spec, from, on)
      land = amongCars && !carsApart(sample, at) ? null : landing(at, sample, groundAt)
      if (land) { anc = at; by = on }
    }
    if (!land) return false
    seat = from
    side = by
    leavingCar = true
    hurried = moveGraceCleared = false
    const closing = closingDoors.findIndex(c => sameDoor(c, next, anc.doorName))
    if (closing >= 0) closingDoors.splice(closing, 1)
    setSafeExterior(land[0], land[1], land[2])
    target = next
    anchors = anc
    lastAbortReason = null
    exitGround = groundAt
    if (climbs()) startPhase('climb', CLIMB_SECONDS)
    else startPhase('exit', EXIT_RISE_SECONDS)
    return step({ dt: 0, groundAt }).active
  }

  const step: CarEntryController['step'] = (input) => {
    const before = handed, told = advance(input)
    // (Once it is theirs, nothing that becomes of the car or the body breaks off a way in.)
    if (before) return { ...told, active: false, phase: 'idle', completed: false, aborted: null }
    return handed ? { ...told, active: false, phase: 'idle', completed: true } : told
  }

  const advance: CarEntryController['step'] = (input) => {
    const dt = Number.isFinite(input.dt) && input.dt > 0 ? Math.min(0.1, input.dt) : 0
    stepClosingDoors(dt, input.walkerAt)

    if (phase === 'idle' || !target || !anchors) {
      return { active: false, phase: 'idle', completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
    }

    grip = undefined
    steps = undefined
    climb = undefined
    climbed = null
    const activeTarget = target
    const anc = anchors
    const abort = (reason: CarEntryAbortReason, keepClosingDoor: boolean): CarEntryStepResult => {
      clearState(reason, keepClosingDoor)
      return { active: false, phase: 'idle', completed: false, aborted: reason, doorOpenedNow: false, occupantEjectedNow: false }
    }

    /** The door is shut and they sit: nothing is left to draw. */
    const over = (): CarEntryStepResult => {
      const first = !settledBefore
      clearState(null, false)
      return { active: false, phase: 'idle', completed: first, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
    }
    const settledBefore = handed

    // Universal interruption checks (every phase, including pull & enter: zero soft-locks!).
    if (input.playerDown) return abort('player_down', true)
    const sample = activeTarget.sample()
    if (!sample || !sample.alive) return abort('target_gone', false)

    const basis = worldBasis(sample, anc)
    if (basis.upY < CAR_ENTRY_MAX_TILT_COS) return abort('flipped', true)

    const leaving = leavingCar
    const maxSpeed = leaving ? EXIT_MAX_SPEED_CELLS_PER_S : phase === 'approach' ? CAR_ENTRY_MAX_TARGET_SPEED : CAR_ENTRY_MAX_COMMITTED_SPEED
    if (sample.speed > maxSpeed && !handed) return abort('too_fast', true)

    // Player cancellation & movement override during `approach` or `open`.
    const moveMag = input.moveMagnitude ?? 0
    if (moveMag < 0.15) moveGraceCleared = true
    if (phase === 'approach' || phase === 'open') {
      if (input.cancelPressed) return abort('cancel', true)
      if (!input.onward && (input.freshMovePress || ((moveGraceCleared || totalTime >= CAR_ENTRY_MOVE_GRACE_S) && moveMag > 0.25))) {
        return abort('move_override', true)
      }
    }

    const doorWorld = sample.placeLocal(anc.doorStandLocal)
    if (leaving && Math.hypot(doorWorld[0] - safeExterior[0], doorWorld[2] - safeExterior[2]) > EXIT_MOVED_CELLS) {
      const land = totalTime < EXIT_SEATED_SECONDS && exitGround ? landing(anc, sample, input.groundAt ?? exitGround) : null
      if (!land) return abort('too_far', true)
      setSafeExterior(land[0], land[1], land[2])
    }
    const groundY = (x: number, z: number, refY: number): number => {
      if (!input.groundAt) return refY
      const g = input.groundAt(x, z, refY)
      return Number.isFinite(g) && Math.abs(g - refY) <= 25 ? g : refY
    }
    const doorY = leaving ? safeExterior[1] : groundY(doorWorld[0], doorWorld[2], doorWorld[1])

    let doorOpenedNow = false
    let occupantEjectedNow = false

    totalTime += dt
    // Past turning back, somebody who pushes on goes faster and skips nothing. (Two people share the clock of a pull.)
    const pushes = input.freshMovePress || (moveGraceCleared && moveMag > 0.25)
    if (input.hurryPressed && phase !== 'approach' || pushes && (phase === 'enter' || phase === 'climb')) hurried = true
    const pace = leaving ? hurried ? HURRIES_OUT_PACE : climbs() ? CLIMBS_OUT_PACE : 1
      : (hurried && !handed ? HURRY_PACE : 1) * (phase === 'climb' ? CLIMBER_PACE : phase === 'enter' && climbs() && phaseTime > CAR_ENTRY_HANDOVER * phaseDuration ? CLIMBER_SETTLES : 1)
    phaseTime += dt * (phase === 'approach' || phase === 'pull' ? 1 : pace)

    if (phase === 'approach') {
      const distToDoor = Math.hypot(doorWorld[0] - curAt[0], doorWorld[2] - curAt[2])
      if (distToDoor > CAR_ENTRY_MAX_APPROACH_DIST) return abort('too_far', false)
      if (phaseTime > CAR_ENTRY_APPROACH_TIMEOUT_S) return abort('timeout', false)

      if (distToDoor <= DOOR_APPROACH_ARRIVE_CELLS) {
        if (!wayClear(curAt, doorWorld[0], doorWorld[2])) return abort('blocked', true)
        // Finish the last fraction of the step as the player reaches for the door.
        curWalking = 0
        curRunning = 0
        arrivalSpeed = curPace
        curPace = 0
        beginCommittedEntry(activeTarget, anc)
        poseOut = buildPose(phase as Exclude<CarEntryPhase, 'idle'>, anc, undefined, 0)
        return { active: true, phase, completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
      }

      const wp = planApproachWaypoint(
        curAt[0], curAt[2],
        sample.center[0], sample.center[2],
        basis.fx, basis.fz,
        anc.halfLong, anc.halfWide, anc.doorAlong, anc.doorStandoff, anc.mirror,
      )
      // The final leg aims at the rotated door point that the arrival test uses (they differ on a pitched car).
      const toX = (wp.isFinalDoor ? doorWorld[0] : wp.x) - curAt[0]
      const toZ = (wp.isFinalDoor ? doorWorld[2] : wp.z) - curAt[2]
      const wpDist = Math.hypot(toX, toZ)
      const slowT = smoothstep(DOOR_APPROACH_ARRIVE_CELLS, DOOR_APPROACH_SLOW_DIST, distToDoor)
      curSpeed = Math.min(curSpeed + DOOR_APPROACH_QUICKENS * dt, DOOR_APPROACH_RUN_SPEED)
      const targetSpeed = Math.min(curSpeed, DOOR_APPROACH_WALK_SPEED + (DOOR_APPROACH_RUN_SPEED - DOOR_APPROACH_WALK_SPEED) * slowT)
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
        // Finish the last fraction of the step as the player reaches for the door.
        curWalking = 0
        curRunning = 0
        arrivalSpeed = curPace
        curPace = 0
        beginCommittedEntry(activeTarget, anc)
      }
      poseOut = buildPose(phase as Exclude<CarEntryPhase, 'idle'>, anc, undefined, 0)
      return { active: true, phase, completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
    }

    // Swing in the same plane and direction as DOOR_FL in the vertex shader.
    // In the car's frame x is forward, z is inward. The outside hand takes
    // the upper rear lip, the seated hand pushes on the inside panel.
    const panelPoint = (distance: number, inset: number, drop: number): Point => {
      const { hinge, top } = anc.door
      const c = Math.cos(doorAngle), s = Math.sin(doorAngle)
      const along = -distance * c - inset * s
      const across = -distance * s + inset * c
      const f = anc.frontLocal, r = anc.inLocal
      return sample.placeLocal([hinge[0] + f[0] * along + r[0] * across, top - drop, hinge[2] + f[2] * along + r[2] * across])
    }
    // After letting go, catch the fixed rear edge of the opening. Keep
    // that support across the change of clip until the inside hand reaches.
    const catchJamb = (weight: number): void => {
      const { hinge, length, top, outer } = anc.door
      const f = anc.frontLocal, r = anc.inLocal
      const at = sample.placeLocal([hinge[0] - f[0]*length + r[0]*outer[1], top - outer[2],
        hinge[2] - f[2]*length + r[2]*outer[1]])
      grip = { hand: 'right', at, weight }
    }
    const threshold = sample.placeLocal(anc.thresholdLocal)
    // Step 12 cm closer to brace on the jamb, up to 23 cm for low cars.
    // Carry that support through the handoff to the seated clip.
    if (occupantEjected && !leaving) {
      const { top, outer } = anc.door
      const inward = Math.min(2.3, 1.2 + 0.6 * Math.max(0, 9.4 - (top - outer[2])))
        * (phase === 'pull' ? smoothstep(0.79, 1, phaseTime / phaseDuration) : 1)
      threshold[0] += basis.rx * inward
      threshold[2] += basis.rz * inward
    }
    if (leaving) {
      const ground = input.groundAt ?? exitGround!
      threshold[1] = exitHeight(ground, threshold)
      if (!Number.isFinite(threshold[1]) || !Number.isFinite(exitHeight(ground, doorWorld))
          || !Number.isFinite(exitHeight(ground, safeExterior))) return abort('blocked', true)
      // The walker already exists. After the panel shuts, finish the step
      // at the original landing even if the vehicle crept a few centimetres.
      if (phase === 'close') {
        const settle = 1 - smoothstep(0.1, CAR_ENTRY_OPEN_DOOR_START, 1 - phaseTime / phaseDuration)
        doorWorld[0] += (safeExterior[0] - doorWorld[0]) * settle
        doorWorld[2] += (safeExterior[2] - doorWorld[2]) * settle
      }
    } else threshold[1] = groundY(threshold[0], threshold[2], doorY)
    // Alternate supports. While one shoe is planted the other clears
    // the pavement. The same contacts work in reverse on the way out.
    const foot = (origin: Point, forward: number, inward: number): Point => {
      const x = origin[0] + basis.fx * forward + basis.rx * inward
      const z = origin[2] + basis.fz * forward + basis.rz * inward
      return [x, groundY(x, z, doorY), z]
    }
    const swing = (fraction: number): boolean => {
      const u = doorAngle / doorOpenRad(anc.door), begins = leaving ? 0 : CAR_ENTRY_OPEN_FROM
      const weight = smoothstep(begins, CAR_ENTRY_OPEN_DOOR_START, fraction) * (1 - smoothstep(CAR_ENTRY_OPEN_DOOR_END, 0.96, fraction))
      const clear = smoothstep(0.69, 1, fraction)
      // Clear the inside edge of the glass as it swings behind the
      // paint. Keep the pivot behind the opening until the hand lets go.
      const tip = panelPoint(anc.door.length, 0, 0)
      const back = 2.75 + (1.2 + anc.door.outer[1]) * smoothstep(0, 0.68, u)
      const reach = (4.75 - anc.door.outer[1]) * (1 - u) - 0.85 * u
      const x = tip[0] - basis.fx * back - basis.rx * reach
      const z = tip[2] - basis.fz * back - basis.rz * reach
      // The last of the way to the door is one with the reach for it: at the speed they came with, and down to none.
      const reaches = CAR_ENTRY_OPEN_DOOR_START - begins
      const step = smoothstep(begins, CAR_ENTRY_OPEN_DOOR_START, fraction)
      const from = leaving ? doorWorld : arrival, left = Math.hypot(x - from[0], z - from[2])
      const comes = leaving ? step : comeToRest(clamp01((fraction - begins) / reaches), arrivalSpeed * reaches * phaseDuration / Math.max(0.5, left))
      const toX = from[0] + (x - from[0]) * comes
      const toZ = from[2] + (z - from[2]) * comes
      const arc = 8 * clear * (1 - clear)
      const dstX = toX + (threshold[0] - toX) * clear - basis.fx * arc
      const dstZ = toZ + (threshold[2] - toZ) * clear - basis.fz * arc
      if (!wayClear(curAt, dstX, dstZ)) return false
      curAt[0] = dstX
      curAt[2] = dstZ
      curAt[1] = groundY(curAt[0], curAt[2], doorY)
      // Face the panel with the left shoulder leading slightly. Follow
      // the swinging handle, then square up to the seat on release.
      const yaw = basis.doorFaceYaw - anc.mirror * (0.23 + 0.75 * doorAngle) * (1 - smoothstep(0.73, 1, fraction))
      curYaw = lerpAngle(leaving ? basis.doorFaceYaw : arrivalYaw, yaw, step)
      if (weight > 0) grip = { hand: near(), at: panelPoint(...anc.door.outer), weight }
      // Brace back on the right shoe. Clear the leading knee before the
      // free edge arrives, then step through on the left.
      const plant = smoothstep(begins, begins + (leaving ? 0.13 : 0.17), fraction) * (1 - smoothstep(0.90, 1, fraction))
      const pivot = foot(threshold, -3.15, -Math.min(5.5, anc.door.length * 0.44))
      const brace = foot(doorWorld, -1.55, -1.2)
      steps = feet({
        weight: plant,
        left: fraction < 0.68
          ? stride(foot(doorWorld, 1.75, -0.57), pivot, smoothstep(0.27, 0.48, fraction))
          : stride(pivot, foot(threshold, 1.5, -0.7), smoothstep(0.74, 0.97, fraction)),
        right: fraction < 0.33
          ? stride(foot(doorWorld, -1.45, -0.15), brace, smoothstep(begins, 0.26, fraction))
          : stride(brace, foot(threshold, -1.35, 0.1), smoothstep(0.49, 0.74, fraction)),
      })
      return true
    }

    if (phase === 'close') {
      const remaining = 1 - clamp01(phaseTime / phaseDuration)
      doorAngle = doorOpenRad(anc.door) * smoothstep(CAR_ENTRY_OPEN_DOOR_START, CAR_ENTRY_OPEN_DOOR_END, remaining)
      activeTarget.setDoorAngle?.(doorAngle, anc.doorName)
      if (!swing(remaining)) return abort('blocked', true)
      // Whoever is already on the pavement may go when they like. The door shuts by itself behind them.
      if (phaseTime >= phaseDuration || moveMag > 0.25 || input.cancelPressed) {
        clearState(null, phaseTime < phaseDuration)
        return { active: false, phase: 'idle', completed: true, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
      }
      for (let i = 0; i < 3; i++) walker[i] = curAt[i]
      poseOut = buildPose('close', anc, undefined, 0)
      return { active: true, phase, completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
    }

    if (phase === 'open') {
      const frac = clamp01(phaseTime / Math.max(0.05, phaseDuration))
      const openFactor = smoothstep(CAR_ENTRY_OPEN_DOOR_START, CAR_ENTRY_OPEN_DOOR_END, frac)
      doorAngle = Math.max(doorAngle, doorOpenRad(anc.door) * openFactor)
      activeTarget.setDoorAngle?.(doorAngle, anc.doorName)
      if (!swing(frac)) return abort('blocked', true)
      setSafeExterior(...curAt)
      if (!doorOpenedSent && frac >= CAR_ENTRY_OPEN_DOOR_START) {
        doorOpenedSent = true
        doorOpenedNow = true
      }

      if (phaseTime >= phaseDuration) {
        doorAngle = doorOpenRad(anc.door)
        activeTarget.setDoorAngle?.(doorAngle, anc.doorName)
        if (seat === 'driver') requestWake(activeTarget)
        if (seat === 'driver' && activeTarget.hasOccupant()) {
          startPhase('pull', CAR_ENTRY_PULL_DUR_S)
        } else {
          startPhase('enter', CAR_ENTRY_ENTER_DUR_S, CAR_ENTRY_ENTER_FROM)
        }
      }
      poseOut = buildPose(phase as Exclude<CarEntryPhase, 'idle'>, anc, undefined, 0)
      return { active: true, phase, completed: false, aborted: null, doorOpenedNow, occupantEjectedNow: false }
    }

    if (phase === 'pull') {
      doorAngle = doorOpenRad(anc.door)
      activeTarget.setDoorAngle?.(doorAngle, anc.doorName)

      const frac = clamp01(phaseTime / Math.max(0.05, phaseDuration))
      const ejectWorld = sample.placeLocal(anc.ejectLocal)
      ejectWorld[1] = groundY(ejectWorld[0], ejectWorld[2], doorY)
      const seat = sample.placeLocal(anc.seatLocal)
      const elapsed = phaseTime - CAR_ENTRY_PULL_EJECT_FRAC * CAR_ENTRY_PULL_DUR_S
      // Reach into the cabin, step rearward to leave a lane for the
      // driver, then pivot and extend the arm to send them past the sill.
      const u = clamp01(elapsed / DRIVER_RISE_SECONDS)
      const draw = pullTravel(u)
      const brace = smoothstep(0, 0.23, frac)
      const sweep = smoothstep(0.10, 0.79, u)
      const shove = smoothstep(0.53, 0.90, u)
      const reset = smoothstep(0.79, 1, frac)
      const px = seat[0] + (ejectWorld[0] - seat[0]) * draw
      const pz = seat[2] + (ejectWorld[2] - seat[2]) * draw
      const rear = 4.35 + 3.25 * sweep - 1.45 * shove
      const back = -2.2 * brace + 1.65 * sweep + 0.5 * shove
      const along = (px - threshold[0]) * basis.fx + (pz - threshold[2]) * basis.fz - rear
      const step = brace * (1 - reset)
      const x = threshold[0] + (basis.fx * along - basis.rx * back) * step
      const z = threshold[2] + (basis.fz * along - basis.rz * back) * step
      if (!wayClear(curAt, x, z)) return abort('blocked', true)
      if (!occupantEjected && elapsed >= 0) {
        pull = { elapsed, held: true }
        const outDir: [number, number, number] = [-basis.rx, 0, -basis.rz]
        const didEject = activeTarget.ejectOccupant?.(ejectWorld, outDir, sample, pull) ?? false
        // Never climb in on top of a driver who is still in the seat.
        if (!didEject && activeTarget.hasOccupant()) return abort('eject_failed', true)
        occupantEjected = didEject
        occupantEjectedNow = didEject
      }
      curAt[0] = x; curAt[1] = groundY(x, z, doorY); curAt[2] = z
      curYaw = basis.doorFaceYaw - (0.10 + 1.01 * sweep + 0.88 * shove) * step
      setSafeExterior(...curAt)
      const weight = smoothstep(0.09, 0.31, frac) * (1 - smoothstep(0.78, 0.98, u))
      const handBack = 1.6 + 1.75 * sweep - 1.1 * shove
      const handOut = 4.55 - 3.55 * sweep - 1.35 * shove
      const hand: Point = [px - basis.fx * handBack - basis.rx * handOut,
        doorY + 10.7 + 1.0 * sweep - 2.5 * shove, pz - basis.fz * handBack - basis.rz * handOut]
      if (weight > 0) grip = { hand: 'right', at: hand, weight }
      else if (frac > 0.83) catchJamb(smoothstep(0.83, 0.99, frac))
      // Brace on the foot beside the sill, draw back onto the other,
      // then step forward again as the driver clears the player's path.
      const outside = foot(ejectWorld, -6.8, 7.3)
      const sill = foot(threshold, (seat[0] - threshold[0]) * basis.fx + (seat[2] - threshold[2]) * basis.fz - 5.5, 3)
      steps = {
        weight: smoothstep(0, 0.15, frac) * (1 - smoothstep(0.91, 1, frac)),
        left: frac < 0.65
          ? stride(foot(threshold, -1.5, -0.5), outside, smoothstep(0.28, 0.52, frac))
          : stride(outside, foot(threshold, 1.45, -1.0), smoothstep(0.76, 0.99, frac)),
        right: frac < 0.74
          ? stride(sill, foot(ejectWorld, -4.2, 7.2), smoothstep(0.45, 0.65, frac))
          : stride(foot(ejectWorld, -4.2, 7.2), foot(threshold, -1.5, 0.5), smoothstep(0.82, 1, frac)),
      }
      if (pull) {
        pull.elapsed = elapsed
        pull.grip = { hand: 'left', at: hand, weight: smoothstep(0, 0.18, u) * (1 - smoothstep(0.78, 0.98, u)) }
        if (u >= 1) releaseDriver()
      }
      if (phaseTime >= phaseDuration) {
        startPhase('enter', CAR_ENTRY_ENTER_DUR_S)
      }
      poseOut = buildPose(phase as Exclude<CarEntryPhase, 'idle'>, anc, undefined, 0)
      return { active: true, phase, completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow }
    }

    /** The wheel, or the seat, once their hips are on it. What is left of the way is `settling`. False: the car cannot be had. */
    const takeSeat = (done: boolean): boolean => {
      if (handed) return true
      const result = (seated ?? activeTarget.completeMount)()
      if (result === 'mounted') {
        handed = true
        // (Whoever takes the wheel is given a car with its doors shut. This one is still in a hand.)
        activeTarget.setDoorAngle?.(doorAngle, anc.doorName)
        return true
      }
      // `waiting`: they go on sitting down while the car wakes, and hold still at the end of it for a moment if they must.
      if (done) wakeWaitTime += dt
      return result !== 'failed' && wakeWaitTime <= CAR_ENTRY_WAKE_WAIT_S
    }

    /** Sat between the two front seats, `u` of the way from the right one to the wheel. */
    const climbing = (u: number): CarEntryPose => {
      climbed = u
      const from = sample.placeLocal(anc.seatLocal), to = sample.placeLocal(computeCarEntryAnchors(activeTarget.spec).seatLocal), w = climbHips(u)
      for (let k = 0; k < 3; k++) curAt[k] = from[k] + (to[k] - from[k]) * w
      const wheel = activeTarget.spec.wheel
      climb = {
        u, over: Math.hypot(to[0] - from[0], to[1] - from[1], to[2] - from[2]), room: activeTarget.spec.cabin ? activeTarget.spec.cabin.ceilY - anc.seatLocal[1] : anc.cabinHeight,
        ...climbHands(u, wheel && { left: sample.placeLocal(wheel.left), right: sample.placeLocal(wheel.right) },
          // The edge of the seat they leave, towards the wheel.
          sample.placeLocal([0, 1, 2].map(k => anc.seatLocal[k] + (k === 1 ? 0.34 * anc.cabinHeight : 0) + 1.6 * anc.inLocal[k] + 0.8 * anc.frontLocal[k]) as Point),
          rotateQuat(sample.rot, [0, 1, 0])),
      }
      return buildPose('climb', anc, mulQuat(sample.rot, quatFromPersonYaw(anc.localYaw)), 1, 0)
    }
    if (phase === 'climb') {
      const progress = clamp01(phaseTime / phaseDuration)
      if (leaving) {
        for (let i = 0; i < 3; i++) walker[i] = safeExterior[i]
        poseOut = climbing(1 - progress)
        if (progress >= 1) startPhase('exit', EXIT_RISE_SECONDS)
        return { active: true, phase, completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
      }
      if (progress >= CLIMB_HANDOVER && !takeSeat(progress >= 1)) return abort('wake_failed', false)
      if (progress >= 1) {
        if (handed) return over()
        phaseTime = phaseDuration
      }
      poseOut = climbing(progress)
      return { active: true, phase, completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
    }

    // One path in both directions. Keep the outside foot on the street until
    // the inside leg is lifted, then transfer weight as the pelvis lowers.
    const progress = clamp01(phaseTime / phaseDuration)
    const frac = leaving ? 1 - progress : progress
    const seatWorld = sample.placeLocal(anc.seatLocal)
    if (!leaving && wayClear(safeExterior, threshold[0], threshold[2])) setSafeExterior(...threshold)
    if (leaving) for (let i = 0; i < 3; i++) walker[i] = threshold[i]
    const { seatBlend, frame } = seatTransfer(curAt, threshold, seatWorld, sample.rot, basis.doorFaceYaw, anc, frac)

    if (anc.hasDoor) {
      const closeFactor = smoothstep(CAR_ENTRY_CLOSE_DOOR_START, CAR_ENTRY_CLOSE_DOOR_END, frac)
      doorAngle = doorOpenRad(anc.door) * (1 - closeFactor)
      const weight = smoothstep(0.26, 0.5, frac) * (1 - smoothstep(CAR_ENTRY_CLOSE_DOOR_END, 0.96, frac))
      if (weight > 0) {
        // The elbow keeps in from the panel and under the window, whose frame leans in over the seat.
        const [d, inset, drop] = anc.door.inner, at = panelPoint(d, inset, drop), inward = panelPoint(d, inset + 1, drop + 1)
        grip = { hand: near(), at, weight, elbow: [inward[0] - at[0], inward[1] - at[1], inward[2] - at[2]] }
      }
      else if (occupantEjected && !leaving && frac < 0.26) catchJamb(1 - smoothstep(0.10, 0.26, frac))
      activeTarget.setDoorAngle?.(doorAngle, anc.doorName)
    }

    if (phase === 'exit') {
      if (!doorOpenedSent && doorAngle > 0.01) {
        doorOpenedSent = true
        doorOpenedNow = true
      }
      if (progress >= EXIT_STEP_OUT_FRAC && (moveMag > 0.25 || input.cancelPressed)) {
        clearState(null, true)
        return { active: false, phase: 'idle', completed: true, aborted: null, doorOpenedNow, occupantEjectedNow: false }
      }
      curYaw = basis.doorFaceYaw
      if (progress >= 1) {
        startPhase('close', EXIT_CLOSE_SECONDS)
        poseOut = buildPose('close', anc, undefined, 0)
      } else if (progress >= EXIT_STEP_OUT_FRAC) poseOut = buildPose('exit', anc, undefined, seatBlend)
      else poseOut = buildPose('exit', anc, frame, seatBlend, 0)
      return { active: true, phase, completed: false, aborted: null, doorOpenedNow, occupantEjectedNow: false }
    }

    if (progress >= CAR_ENTRY_HANDOVER && !climbs() && !takeSeat(progress >= 1)) return abort('wake_failed', false)
    if (progress >= 1) {
      doorAngle = 0
      activeTarget.setDoorAngle?.(0, anc.doorName)
      if (climbs()) {
        startPhase('climb', CLIMB_SECONDS)
        poseOut = climbing(0)
        return { active: true, phase, completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
      }
      if (handed) return over()
      phaseTime = phaseDuration
    }

    poseOut = buildPose('enter', anc, frame, seatBlend, 0)
    return { active: true, phase: 'enter', completed: false, aborted: null, doorOpenedNow: false, occupantEjectedNow: false }
  }

  const cancel: CarEntryController['cancel'] = (reason = 'cancel') => {
    if (idle()) return false
    clearState(reason, true)
    return true
  }

  const reset: CarEntryController['reset'] = () => {
    for (const cd of closingDoors) cd.target.setDoorAngle?.(0, cd.door)
    closingDoors.length = 0
    if (phase !== 'idle') clearState('reset', false)
    else lastAbortReason = null
    hasSafeExterior = false
  }

  return {
    get active() { return phase !== 'idle' && !handed },
    get settling() { return handed ? poseOut : null },
    get closing() { return handed || closingDoors.length > 0 },
    get phase() { return handed ? 'idle' : phase },
    get phaseTime() { return phaseTime },
    get phaseDuration() { return phaseDuration },
    get doorAngle() { return doorAngle },
    get targetId() { return target ? target.id : null },
    get lastAbortReason() { return lastAbortReason },
    get occupantEjected() { return occupantEjected },
    get pose() { return handed ? null : poseOut },
    get safeExteriorAt() { return hasSafeExterior ? ([safeExterior[0], safeExterior[1], safeExterior[2]] as const) : null },
    get target() { return target },
    get anchors() { return anchors },
    get climbed() { return climbed },
    get way() { return { seat, side } },
    sideFor,
    start,
    startExit,
    exitRolls,
    wayRound,
    get walkerAt() { return leavingCar ? walker : null },
    step,
    cancel,
    reset,
  }
}
