// Cinematic driving camera suite (#32): encapsulates all external vehicle cameras (close chase,
// far chase, hood, bumper, and dynamic cinema mode), instant 180-degree look-back (X),
// smooth exponential mode-switch interpolation, SF hill stunt air-cam, and multi-ray anti-clipping.
// The driver's seat is one of its views too (#74): C goes round them all, the seat among them. In the seat the
// eye is living.ts's own (cockpit.ts heaves it) and only `frameSeat` is asked of the camera.
import {
  occluderWorldTopY,
  pointInObb,
  rayObbHit,
  type DynamicOccluder,
} from '../../engine/page/camera-occluders.ts'
import { AHEAD, clearWay, eyeClear, wrap } from '../../engine/page/eye.ts'

import { DRIVE_CAM_MODES, type DriveCamMode } from '../../engine/page/living/types.ts'
export { DRIVE_CAM_MODES, type DriveCamMode }
export type { DynamicOccluder }

export const DRIVE_CAM_LABELS: Record<DriveCamMode, string> = {
  close: 'Close',
  far: 'Far',
  hood: 'Hood',
  bumper: 'Bumper',
  seat: 'Seat',
  cinema: 'Cinema',
}

/** The view C goes to after `mode`. */
/** Whether an eye glides to and from this view as one gets in and out: only one behind the car, as the way to any other goes through it. */
export const glidesFrom = (mode: DriveCamMode): boolean => mode === 'close' || mode === 'far'
export const nextDriveCam = (mode: DriveCamMode): DriveCamMode => DRIVE_CAM_MODES[(DRIVE_CAM_MODES.indexOf(mode) + 1) % DRIVE_CAM_MODES.length]

export interface DriveCamDeps {
  pose: { x: number; y: number; z: number; yaw: number; pitch: number; tilt?: [number, number, number, number] }
  /** Ground height at world metres (x, z), in metres. */
  ground(x: number, z: number): number
  /** Whether a world cell (x, y, z) blocks the camera. */
  stands(x: number, y: number, z: number): boolean
  /** Nearby dynamic occluders (vehicles, fallen street poles, broken chunks) in world cells (#2590). */
  occluders?(x: number, y: number, z: number, reach: number, out: DynamicOccluder[]): number
  /** Dynamic camera lens offsets: extra FOV (degrees), roll (radians), speed-energy (0..1), and signed drift/yaw lateral blur (-1..1). */
  lens?(fovAdd: number, rollAdd: number, energy: number, driftBlur?: number): void
  /** The Race Tuner's chase knobs, read live (living.ts `DriveTune`): `chaseSpring` multiplies how fast the chase eye follows the heading, `chaseFov` adds degrees to its field of view, `chaseDistance` multiplies distance behind, `chaseHeight` adds metres of height, `chasePitch` adds degrees of pitch. */
  tune?: {
    readonly chaseSpring: number
    readonly chaseFov: number
    readonly chaseDistance?: number
    readonly chaseHeight?: number
    readonly chasePitch?: number
    readonly chaseJolt?: number
  }
}

export interface DriveCamInput {
  dt: number
  /** How much of `dt` went by in the world (`dt` when omitted): less in slow motion, none while it stands still. */
  worldDt?: number
  /** Vehicle center of mass (cells), orientation quaternion, and unit horizontal forward vector. */
  at: readonly [number, number, number]
  rot: readonly [number, number, number, number]
  front: readonly [number, number, number]
  /** Vehicle body size (cells) and visual bounds [minX, minY, minZ, maxX, maxY, maxZ] in body-local cells. */
  size: readonly [number, number, number]
  visualBox: readonly [number, number, number, number, number, number]
  /** Forward axis in body-local cells (0:+x, 1:-x, 2:+z, 3:-z). */
  frontAxis: number
  /** Vehicle motor top speed (cells/s). */
  topSpeed: number
  /** Maps body-local cell coordinates to current world cell coordinates. */
  place(local: readonly [number, number, number]): [number, number, number] | null
  /** Smoothed world velocity (cells/s). */
  vel: readonly [number, number, number]
  fwdSpeed: number
  latSpeed: number
  horizSpeed: number
  longAcc: number
  steer: number
  drifting: boolean
  /** Number of wheels currently grounded (0 = no wheels on road). */
  feet: number
  /** Number of hull contacts reported in the last physics step (0 when genuinely airborne, #333). */
  touches?: number
  /** Mouse/touch look delta [right, up] radians. */
  turn: readonly [number, number]
  /** Whether Look-Back (KeyX) is currently held. */
  lookBack: boolean
  /** Whether prefers-reduced-motion: reduce is active. */
  reducedMotion: boolean
  /** How hard the rear tyres are smoking this frame (0..1; 0 when omitted), #333. */
  smoke?: number
}

export interface DriveCam {
  readonly mode: DriveCamMode
  readonly label: string
  readonly fovAdd: number
  /** The furthest the shake and a jolt can have moved this frame's eye (metres): 0 at rest, and for an eye that is not behind the car. */
  readonly shakeM: number
  /** How much of its way back the eye is at for what stands behind the car (0: at the car, 1: all of it). */
  readonly room: number
  /** Selects a camera mode (C goes to `nextDriveCam` of the one it is in). */
  setMode(mode: DriveCamMode): void
  /** Resets transient camera dynamics when mounting/unmounting. */
  reset(): void
  /** Synchronizes yaw/blend to a vehicle heading (on mount or leaving the seat). */
  sync(facing: number, orbitOffset?: number, snapBlend?: boolean): void
  /** Starts from an eye already near the car (metres, radians), and glides to its own place from there. After `sync`. */
  handOver(from: { readonly x: number; readonly y: number; readonly z: number; readonly yaw: number; readonly pitch: number }): void
  /** Injects an impact/landing camera shake impulse. */
  shake(amp: number): void
  /** The car's speed changed at once by `by` (world axes, cells a second), as in a crash or a landing: the eye has weight
   * and goes on as it went, and is then drawn back (#2017). Nothing with the tuner's `chaseJolt` at 0, or with reduced motion. */
  jolt(by: readonly [number, number, number]): void
  /** Forgets what is left of a crash: the car was put somewhere, and nothing threw it there. */
  settle(): void
  /** Updates `pose` and `lens` for one external driving frame (in 'seat', when the seat cannot be placed, it frames as 'close'). */
  frame(ctx: DriveCamInput): void
  /** Updates dynamic FOV and speed-energy while in the seat ('seat': C round to it, or V). */
  frameSeat(dt: number, fwdSpeed: number, topSpeed: number, reducedMotion: boolean): void
}

const M = 10
const FRONTS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]] as const
const RIGHTS = [[0, 0, 1], [0, 0, -1], [-1, 0, 0], [1, 0, 0]] as const
/** Exponential time constant for smooth mode switches (~0.25s to 95%). */
const MODE_TAU = 0.082
/** How long a mounted eye takes to glide from the hood to the bumper or back (seconds). */
const MOUNT_GLIDE = 0.35
/** The widest screen (width over height) the chase cameras are framed for; wider ones bring the chase in. */
const WIDE_ASPECT = 16 / 9
/** Horizontal inner near-plane clearance and outer shoulder half-widths (cells) for multi-ray anti-clipping. */
const INNER_SHOULDER = 3.2
const SHOULDER = 5.5
/** How far (radians) the chase eyes swing up their back arc, pitching down to keep the car framed, while the rear tyres
 * smoke hard (#333): the cloud a slide leaves lies on the road behind the car, where a chase eye rides. */
const SMOKE_RISE = 0.3
/** Going down a hill the chase eye climbs its arc with the slope but looks down by less than it (#2504): by this share
 * less, and at most so many radians. Looking down by all of it, a 10 degree street cut the skyline off 14 degrees up.
 * The eye itself is where it was, so the roof hides no more of the road ahead; the car stands lower in the picture. */
const SKYLINE = 0.7, SKYLINE_MOST = 0.12
/** How fast the rise comes and goes, as a critically damped spring's rate (1/s): in, about 95 % in 0.4 s (0.7 s with
 * reduced motion), from rest and back to rest; out, over about as long as a tyre puff lives (up to 2.25 s), so the eye
 * does not sink back into a cloud still standing. */
const SMOKE_IN = 12, SMOKE_IN_CALM = 7, SMOKE_OUT = 3
/** How fast the eye comes in for what will be in its way, and goes out again (1/s): in, 95 % within `AHEAD`; out, over about
 * a second and a half. Three lags in a row and not a spring's two, so that its push grows from nothing too: a spring's is
 * whole in its first frame, which took the eye half a metre from its place in one 50 ms frame of a hard turn (#1924). */
const ROOM_IN = 19, ROOM_OUT = 4.2
/** The same for what will be in its way in `FAR_AHEAD` seconds: it sets off that much sooner, at half the pace. Further ahead
 * it comes in for more that it then never meets: half a second left the fewest jerks over 900 random drives among walls. */
const ROOM_EARLY = 9.5, FAR_AHEAD = 1.6 * AHEAD
/** The furthest round (radians) the look ahead takes the eye to swing: past it a turn is seldom held. */
const SWING_MOST = 0.9
/** How far (cells) the eye looks back along its way for a place with nothing close beside it, and how fast it goes there (1/s). */
const BESIDE_MOST = 12, BESIDE_RATE = 8
/** The same where the car has come through something, and the whole way in is to go: no step of it over half a metre. */
const PASS_IN = 12
/** Where the way back is cut short, as it is under the awnings a car scrapes along (#2590), the eye steps out to the open side: to the
 * first of these places (cells) with a clear way back, how fast (1/s, critically damped), and how long the way straight behind has to
 * have been clear before it goes back (seconds): between one shop's awning and the next it stays out. From 5 km/h; and
 * where neither side is open it looks again after so many seconds. */
const STEP_OUT = [5, 9, 13, 17], STEP_RATE = 5, STEP_HOLD = 0.7, STEP_FROM = 14, STEP_AGAIN = 0.15
/** A side is open when it has so much more of the way back clear than there is straight behind the car: a wall across the street is no nearer on either. */
const STEP_GAIN = 0.12
/** How fast the eye goes back as the car speeds up, and in as it brakes (1/s, critically damped). */
const PULL_RATE = 8
/** How fast the portrait chase eye pulls back during wide slides to keep both rear corners in frame, and returns after (1/s, critically damped). */
const SLIDE_BACK_IN = 10, SLIDE_BACK_OUT = 6.5
/** How fast the eye glides over a change of the height it looks back to the car from (1/s, critically damped). */
const HEAD_GLIDE = 12
/** How far (cells) from where its glide would have it the eye is kept by something between the two, before it goes past that. */
const GLIDE_HOLD = 4
/** Past something by no more than this (cells) is no hop, and the eye goes: kept under a thing in its way for one frame, it dipped and came back. */
const GLIDE_HOP = 0.8
/** How much more of the way back another height has to have clear before it looks back from there. */
const HEAD_KEEP = 0.1
/** How the eye is drawn back to its place after a jolt (1/s, critically damped): the furthest at 0.09 s, all but back by 0.5 s. */
const JOLT_RATE = 11
/** The furthest a jolt takes the eye from its place (metres). */
const JOLT_MOST = 0.6
/** A mounted eye is the car's and does not leave its place: it nods and leans instead, by so much for a metre (radians). */
const JOLT_NOD = 0.07
/** And it stays so far out of the car's own outline (cells). */
const JOLT_OFF = 2
/** How long before the eye comes to something a jolt would have it in that is begun to be taken off (seconds), and how fast it is (metres a second): at 80 km/h a beam is there one frame after it was not. */
const JOLT_LOOK = 0.15, JOLT_EASE = 5
/** What is left of the shake, which is the same whichever side the car was hit on, where the jolt tells it. */
const JOLT_SHAKE = 0.4
/** Dynamic occluder sightline resolution (#2590): OBB padding, lens padding, lateral corridor half-width, and lower-frustum clearance below lens (cells). */
const DYN_PAD = 3.2, DYN_EYE_PAD = 3.5, DYN_CORRIDOR = 2.8, DYN_LOWER_FRUSTUM = 7.5
/** Maximum upward sightline lift (cells) to peer cleanly over a close blocker; otherwise pull in ahead of the blocker. */
const DYN_MAX_LIFT = 28, DYN_MIN_ROOM = 0.22
/** Critically damped spring rates (1/s) for dynamic occluder lift/pull-in and calm recovery, plus brief clear hold (s). */
const DYN_LIFT_IN = 16, DYN_LIFT_IN_CALM = 12, DYN_PULL_IN = 16, DYN_PULL_IN_CALM = 13, DYN_OUT = 4.5, DYN_HOLD = 0.22
/** Cinema shot kinds cycled dynamically. */
type CinemaKind = 'hero' | 'fender' | 'flyby' | 'heli'
const CINEMA_ORDER: readonly CinemaKind[] = ['hero', 'fender', 'flyby', 'heli']

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))
const smoothstep01 = (v: number, lo: number, hi: number) => { const t = clamp((v - lo) / (hi - lo), 0, 1); return t * t * (3 - 2 * t) }
export { wrap }
const turned = (q: readonly number[], v: readonly number[]): [number, number, number] => {
  const [x, y, z, w] = q, tx = 2 * (y * v[2] - z * v[1]), ty = 2 * (z * v[0] - x * v[2]), tz = 2 * (x * v[1] - y * v[0])
  return [v[0] + w * tx + (y * tz - z * ty), v[1] + w * ty + (z * tx - x * tz), v[2] + w * tz + (x * ty - y * tx)]
}

/** Converts normalized car coordinates (fwdFrac: -0.5 rear..+0.5 front, upFrac: 0..1 visual height, rightFrac: -0.5..+0.5) to body-local cells. */
function localPoint(box: readonly [number, number, number, number, number, number], frontAxis: number, fwdFrac: number, upFrac: number, rightFrac: number): [number, number, number] {
  const [x0, y0, z0, x1, y1, z1] = box
  const midX = (x0 + x1) * 0.5, midZ = (z0 + z1) * 0.5
  const sx = x1 - x0, sy = y1 - y0, sz = z1 - z0
  const len = frontAxis < 2 ? sx : sz
  const wide = frontAxis < 2 ? sz : sx
  const ly = y0 + upFrac * sy
  if (frontAxis === 0) return [midX + fwdFrac * len, ly, midZ + rightFrac * wide]
  if (frontAxis === 1) return [midX - fwdFrac * len, ly, midZ - rightFrac * wide]
  if (frontAxis === 2) return [midX - rightFrac * wide, ly, midZ + fwdFrac * len]
  return [midX + rightFrac * wide, ly, midZ - fwdFrac * len]
}

export function createDriveCam(deps: DriveCamDeps): DriveCam {
  let mode: DriveCamMode = 'close'
  let chaseYaw = 0, orbitYaw = 0, orbitPitch = 0, lookIdle = 99
  // How far into a drift the view is (0..1), and how far it looks into the slide (radians): both eased.
  let drift = 0, slideYaw = 0
  let camFov = 0, camRoll = 0, camPull = 0, camPullVel = 0, slideBack = 0, slideBackVel = 0, camHill = 0, camEnergy = 0, camSideOff = 0, camDriftBlur = 0, camSmoke = 0, camSmokeVel = 0
  let prevFinalYaw: number | null = null
  let shakeAmp = 0, shakeT = 0, roadBuzzT = 0
  // A jolt's spring (metres, world axes) and its speed, how far it would have the eye from its place (never as much as `JOLT_MOST`),
  // and how far off its place `deps.pose` is for it. It goes on top of the finished eye: nothing else here knows of it.
  const joltAt: [number, number, number] = [0, 0, 0], joltVel: [number, number, number] = [0, 0, 0], joltOff: [number, number, number] = [0, 0, 0], thrown: [number, number, number] = [0, 0, 0]
  const unjolt = () => { joltAt.fill(0); joltVel.fill(0); joltOff.fill(0) }
  // How much of it this view has: all behind the car, none in a cinema shot, and eased between as the glides between them are. And where the eye belonged in the last frame (cells).
  let joltShare: number | null = null, stood: [number, number, number] | null = null
  // What of the shake is in the place that a glide between two views started from (metres), and in this frame's.
  let cineFromShake = 0, exitFromShake = 0, shaken = 0
  // Multi-ray anti-clipping state.
  let room = 1, roomVel = 0, roomPush = 0, shakeM = 0
  // Dynamic occluder resolution state (vehicles, fallen lamp posts, large chunks behind player car, #2590).
  const dynOccs: DynamicOccluder[] = []
  let dynOccCount = 0
  let dynLift = 0, dynLiftVel = 0, dynRoom = 1, dynRoomVel = 0, dynHold = 0, dynHoldLift = 0, dynHoldRoom = 1
  const dynRayFrom: [number, number, number] = [0, 0, 0]
  const dynRayTo: [number, number, number] = [0, 0, 0]
  const dynCarTarget: [number, number, number] = [0, 0, 0]
  const dynSight = { blocked: false, clear: 1, topY: -Infinity }
  const dynCandSight = { blocked: false, clear: 1, topY: -Infinity }
  const dynCandPos: [number, number, number] = [0, 0, 0]
  const dynLiftOff: [number, number, number] = [0, 0, 0]
  const resetDynOcc = () => {
    dynOccCount = 0
    dynLift = 0; dynLiftVel = 0
    dynRoom = 1; dynRoomVel = 0
    dynHold = 0; dynHoldLift = 0; dynHoldRoom = 1
  }
  const evalDynSight = (
    bodyTarget: readonly [number, number, number],
    headTarget: readonly [number, number, number],
    to: readonly [number, number, number],
    out: { blocked: boolean; clear: number; topY: number },
  ): void => {
    out.blocked = false
    out.clear = 1
    out.topY = -Infinity
    if (dynOccCount <= 0) return
    const dx = to[0] - bodyTarget[0], dz = to[2] - bodyTarget[2]
    const horiz = Math.hypot(dx, dz)
    const rx = horiz > 1 ? (-dz / horiz) * DYN_CORRIDOR : 0
    const rz = horiz > 1 ? (dx / horiz) * DYN_CORRIDOR : 0
    for (let i = 0; i < dynOccCount; i++) {
      const occ = dynOccs[i]
      // Check visibility of both the car body (rear bumper/trunk) and roofline, plus lateral corridor and lower lens frustum
      // so a low sedan roof directly beneath the lens cannot fill the bottom third of the frame (#2590).
      let hit = rayObbHit(bodyTarget, to, occ, DYN_PAD)
      const headHit = rayObbHit(headTarget, to, occ, DYN_PAD)
      if (headHit >= 0 && (hit < 0 || headHit < hit)) hit = headHit
      if (horiz > 1) {
        dynRayFrom[0] = bodyTarget[0] - rx; dynRayFrom[1] = bodyTarget[1]; dynRayFrom[2] = bodyTarget[2] - rz
        dynRayTo[0] = to[0] - rx; dynRayTo[1] = to[1]; dynRayTo[2] = to[2] - rz
        const hitL = rayObbHit(dynRayFrom, dynRayTo, occ, DYN_PAD)
        if (hitL >= 0 && (hit < 0 || hitL < hit)) hit = hitL
        dynRayFrom[0] = bodyTarget[0] + rx; dynRayFrom[2] = bodyTarget[2] + rz
        dynRayTo[0] = to[0] + rx; dynRayTo[2] = to[2] + rz
        const hitR = rayObbHit(dynRayFrom, dynRayTo, occ, DYN_PAD)
        if (hitR >= 0 && (hit < 0 || hitR < hit)) hit = hitR
      }
      // Lower-frustum ray (from rear trunk to DYN_LOWER_FRUSTUM cells below lens).
      dynRayFrom[0] = bodyTarget[0]; dynRayFrom[1] = bodyTarget[1] - 1.5; dynRayFrom[2] = bodyTarget[2]
      dynRayTo[0] = to[0]; dynRayTo[1] = to[1] - DYN_LOWER_FRUSTUM; dynRayTo[2] = to[2]
      const hitLow = rayObbHit(dynRayFrom, dynRayTo, occ, DYN_PAD)
      if (hitLow >= 0 && (hit < 0 || hitLow < hit)) hit = hitLow
      if (pointInObb(to, occ, DYN_EYE_PAD) || pointInObb(dynRayTo, occ, DYN_EYE_PAD)) {
        const eyeHit = rayObbHit(bodyTarget, to, occ, DYN_EYE_PAD)
        const lowEyeHit = rayObbHit(dynRayFrom, dynRayTo, occ, DYN_EYE_PAD)
        const bestEye = eyeHit >= 0 && lowEyeHit >= 0 ? Math.min(eyeHit, lowEyeHit) : eyeHit >= 0 ? eyeHit : lowEyeHit >= 0 ? lowEyeHit : 0
        if (hit < 0 || bestEye < hit) hit = bestEye
      }
      if (hit >= 0) {
        out.blocked = true
        if (hit < out.clear) out.clear = hit
        const ty = occluderWorldTopY(occ)
        if (ty > out.topY) out.topY = ty
      }
    }
  }
  // How far (cells) the eye is kept nearer than its room, for what stands close beside its way, and how fast that goes.
  let beside = 0, besideVel = 0
  // How far to its right (cells) the eye has stepped out from straight behind the car, where it is going to, how fast it goes, and how long the way straight behind has been clear (seconds).
  let out = 0, outTo = 0, outVel = 0, outClear = 0, outWait = 0
  // The way the view was last turning to, and how fast the eye goes round the car (radians a second, eased).
  let aimWas: number | null = null, swing = 0
  // What the eye looks back to the car from: 1 a little over the roof, 0 the car's middle. After a change of it, how far
  // above the new one the old one was (cells), easing to nothing, and how fast it goes.
  let headAt = 1, headLeft = 0, headVel = 0
  /** How far over the car's middle (cells) the eye was in the last frame, if it had one in this view, and how fast that went. */
  let eyeUp: number | null = null, eyeUpVel = 0
  /** Whether that point stands in something, so that nothing can be told from there. */
  let hemmed = false
  /** Coming in after that, for what stands between now: over some frames, the eye being in the clear where it is. */
  let comingIn = false
  /** Whether the eye has had a frame in this view. In its first it is at its place at once: there is nothing to come in from. */
  let placed = false
  // Smooth mode-switch blended parameters (metres & radians).
  let blendReady = false
  let curFwdOff = -6.45, curUpOff = 1.70, curPitch = -0.105, curDownPitch = 0, curFovBias = 0, curMountMix = 0, curSkyline = 0
  // Where on the car a mounted eye (hood, bumper) sits, as `localPoint` fractions (forward, up), and its glide from
  // one to the other (#333): out past the nose and then down to the bumper, up and then back to the hood, never
  // through the bonnet as a straight line from one to the other went.
  let mountFrom: [number, number] = [0.22, 0.74], mountTo: [number, number] = [0.22, 0.74], mountGlide = 1, mountedBack = false
  const mountAt = (): [number, number] => {
    const lead = smoothstep01(mountGlide, 0, 0.6), follow = smoothstep01(mountGlide, 0.5, 1), down = mountTo[1] < mountFrom[1]
    const f = down ? lead : follow, u = down ? follow : lead
    return [mountFrom[0] + (mountTo[0] - mountFrom[0]) * f, mountFrom[1] + (mountTo[1] - mountFrom[1]) * u]
  }
  // Instant look-back (X) state: 1 while held, decays smoothly to 0 on release.
  let lookBackBlend = 0
  // SF hill stunt air-cam state.
  let airTime = 0, airBlend = 0
  // Dynamic GTA Cinematic Mode state.
  let cineKind: CinemaKind = 'hero'
  let cineIdx = 0
  let cineSide = 1
  let cineAge = 0
  let cineDur = 4.5
  let cineOccluded = 0
  let cineFlyAnchor: [number, number, number] | null = null
  let cineTransition = 0
  let cineFromPos: [number, number, number] | null = null
  let cineFromYaw = 0, cineFromPitch = -0.14
  let exitTransition = 0
  let exitFromPos: [number, number, number] | null = null
  let exitFromYaw = 0, exitFromPitch = -0.14
  let wasCineLookBack = false

  const probeOff: [number, number, number] = [0, 0, 0]
  const probeHead: [number, number, number] = [0, 0, 0]
  /** The ways back that were looked along in this frame: aside x and z, from how high, and how much of each is free. */
  const askedWay = new Float64Array(12 * 4)
  let askedWays = 0
  /** Whether the eye could be here: in nothing, and with nothing a cell from it (something a cell thick is missed two off) nor two (`clearWay`'s own rule). */
  const spotClear = (x: number, y: number, z: number): boolean => {
    const s = deps.stands
    return eyeClear(s, x, y, z) && !( s(x + 2, y, z) || s(x - 2, y, z) || s(x, y + 2, z) || s(x, y - 2, z) || s(x, y, z + 2) || s(x, y, z - 2))
  }
  /** How much of the way back will be clear `seconds` on, the car going as it goes and the eye swinging as it swings. `reach`: from the car's middle to its edge that way. */
  const clearIn = (seconds: number, head: readonly [number, number, number], body: readonly [number, number, number], off: readonly [number, number, number], vel: readonly [number, number, number], reach: number): number => {
    // Use the same filtered velocity as chase yaw. Differencing two predicted
    // head positions here can send the look-ahead ray backwards on a correction.
    const turn = clamp(swing * seconds, -SWING_MOST, SWING_MOST), half = turn / 2
    // Round the bend it is in, not off at a tangent: sent straight on while the eye swung, a car was seen past walls it never came near.
    const bend = seconds * (Math.abs(half) > 1e-3 ? Math.sin(half) / half : 1), hc = Math.cos(half) * bend, hs = Math.sin(half) * bend
    const gx = vel[0] * hc - vel[2] * hs, gy = vel[1] * seconds, gz = vel[0] * hs + vel[2] * hc
    const far = Math.hypot(gx, gz)
    // (The look ahead holds to 300 cells in `AHEAD`, 327 km/h.)
    if (far >= 300 * seconds / AHEAD || (far <= 0.5 && Math.abs(turn) < 0.01)) return 1
    let go = 0
    if (far > 0.5) {
      // Only as far as the car can go, which is until its edge meets what stands there. Past a wall, the look back from
      // there finds the wall and calls the whole way blocked: the eye fell 1.94 m a frame into a car about to hit a house at 137 km/h (#1924).
      const more = 1 + reach / far
      probeOff[0] = gx * more; probeOff[1] = gy * more; probeOff[2] = gz * more
      go = clamp(clearWay(deps.stands, body, probeOff) * more - reach / far, 0, 1)
    }
    const c = Math.cos(turn), s = Math.sin(turn)
    const ox = off[0] * c - off[2] * s, oz = off[0] * s + off[2] * c
    // The eye's shoulder on the side it swings to: that one meets the edge of a wall first. (The wide one, as how far it swings is a guess.)
    const shoulder = Math.abs(turn) < 0.01 ? 0 : Math.sign(turn) * SHOULDER / (Math.hypot(ox, oz) || 1)
    let most = 0, asNow = 0
    // From the height it looks back from now or, as the eye will then, from a lower one where that has no clear way.
    for (let low = 0; low <= 2 && most < 0.98; low++) {
      const y = head[1] + (body[1] - head[1]) * low / 2
      probeHead[0] = head[0] + gx * go; probeHead[1] = y + gy * go; probeHead[2] = head[2] + gz * go
      // (A head inside something, under a low lintel or a rising road, has no view back to judge.)
      if (deps.stands(probeHead[0], probeHead[1], probeHead[2])) { if (low === 0) return 1; continue }
      probeOff[0] = ox; probeOff[1] = off[1] + head[1] - y; probeOff[2] = oz
      let free = clearWay(deps.stands, probeHead, probeOff)
      // What its upper and side rays will meet brings it in there and then, so they look ahead too.
      probeOff[1] += 2.5
      free = Math.min(free, clearWay(deps.stands, probeHead, probeOff))
      if (shoulder) {
        probeOff[0] = ox - oz * shoulder; probeOff[1] -= 2.5; probeOff[2] = oz + ox * shoulder
        free = Math.min(free, clearWay(deps.stands, probeHead, probeOff))
      }
      most = Math.max(most, free)
      if (low === 0) asNow = free
    }
    // (It keeps the height it has until another is plainly better: taken to be at the best one, it met an awning with less room than it had come in to.)
    if (asNow > most - HEAD_KEEP) return asNow
    // (Nor has one with something right against it all the way down: the car will be beside it, the eye need not be in the car.)
    return most || 1
  }
  /** How much of the way back the rays a little over its middle one and close on either side of it have: with that one, what brings the eye in at once. */
  const besideFree = (head: readonly [number, number, number], off: readonly [number, number, number]): number => {
    const ox = off[0], oy = off[1], oz = off[2], horiz = Math.hypot(ox, oz)
    probeOff[0] = ox; probeOff[1] = oy + 2.5; probeOff[2] = oz
    const freeTop = clearWay(deps.stands, head, probeOff)
    if (horiz <= 2) return freeTop
    const irx = -oz / horiz * INNER_SHOULDER, irz = ox / horiz * INNER_SHOULDER
    probeOff[0] = ox - irx; probeOff[1] = oy; probeOff[2] = oz - irz
    const innerL = clearWay(deps.stands, head, probeOff)
    probeOff[0] = ox + irx; probeOff[2] = oz + irz
    return Math.min(freeTop, innerL, clearWay(deps.stands, head, probeOff))
  }
  /** Multi-ray probe: center, top, immediate inner shoulders, and eased outer shoulders from `head` to `head + off`. `body`: the car's middle, which goes before it. */
  const clearMulti = (head: readonly [number, number, number], body: readonly [number, number, number], off: readonly [number, number, number], dt: number, vel: readonly [number, number, number], reach: number): number => {
    const ox = off[0], oy = off[1], oz = off[2]
    const horiz = Math.hypot(ox, oz)
    const freeC = clearWay(deps.stands, head, off)
    // The car has gone where the page says something stands (what it broke through is not heard of yet): there is no way
    // back to judge, so the eye keeps the room it has wherever it is itself in the clear. Taken as no room at all, it fell 6.9 m into a car driving along at 36 km/h (#1924).
    hemmed = freeC === 0 && horiz > 2
    if (hemmed) {
      beside = 0; besideVel = 0
      const cell = 1 / Math.hypot(ox, oy, oz)
      while (room > 0 && !spotClear(head[0] + ox * room, head[1] + oy * room, head[2] + oz * room)) room = Math.max(0, room - cell)
      roomVel = 0; roomPush = 0
      comingIn = true
      return room
    }
    const hardFree = Math.min(freeC, besideFree(head, off))
    let outerFree = 1
    if (horiz > 2) {
      const orx = -oz / horiz * SHOULDER, orz = ox / horiz * SHOULDER
      probeOff[0] = ox - orx; probeOff[1] = oy; probeOff[2] = oz - orz
      const outerL = clearWay(deps.stands, head, probeOff)
      probeOff[0] = ox + orx; probeOff[2] = oz + orz
      const outerR = clearWay(deps.stands, head, probeOff)
      outerFree = Math.min(outerL, outerR)
    }
    // The center, overhead and inner frustum rays bring the eye in at once (zero clip frames); the outer shoulders,
    // like what will be in the way a third of a second on, bring it in over that time (#333: they were eased and then
    // clamped to in the same frame, a 0.86 m snap).
    // (Halfway there as well: the corner it only grazes in passing is behind it by the end.)
    const to = Math.min(hardFree, outerFree, clearIn(AHEAD / 2, head, body, off, vel, reach), clearIn(AHEAD, head, body, off, vel, reach))
    const early = clearIn(FAR_AHEAD, head, body, off, vel, reach)
    const was = room, wasVel = roomVel, wasPush = roomPush
    // The exact step of three equal lags: how far it is, how fast it goes and its push all go on from where they were.
    const ease = (goal: number, w: number) => {
      const a = was - goal, b = wasVel + w * a, c = (wasPush + 2 * w * b - w * w * a) / 2, decay = Math.exp(-w * dt)
      const gap = a + (b + c * dt) * dt, slope = b + 2 * c * dt
      room = goal + gap * decay
      roomVel = (slope - w * gap) * decay
      roomPush = (2 * c - 2 * w * slope + w * w * gap) * decay
    }
    if (to < was) ease(to, comingIn ? PASS_IN : ROOM_IN)
    else {
      ease(Math.min(to, early), early < was ? ROOM_EARLY : ROOM_OUT)
      if (early >= was && wasVel < 0) {
        // Coming in, and what it came in for has gone: it stops first. On the slow way out it went on in with
        // the speed it had, all the way into the car, for something that stood there for a tenth of a second.
        const out = room, outVel = roomVel, outPush = roomPush
        ease(was, ROOM_EARLY)
        if (out >= room) { room = out; roomVel = outVel; roomPush = outPush }
      }
    }
    if (to < was && early < was) {
      // Whichever of the two brings it in more.
      const near = room, nearVel = roomVel, nearPush = roomPush
      ease(early, ROOM_EARLY)
      if (near <= room) { room = near; roomVel = nearVel; roomPush = nearPush }
    }
    // A passing obstruction can leave the slower outward spring enough inward velocity to run
    // through zero. Finish the approach exponentially before the roof. Hard obstructions still win below.
    const nearest = was * Math.exp(-ROOM_IN * dt)
    if (room < nearest) {
      room = nearest
      roomVel = -ROOM_IN * room
      roomPush = 0
    }
    if (room <= hardFree + 0.02) comingIn = false
    if (comingIn) {
      const cell = 1 / Math.hypot(ox, oy, oz)
      while (room > hardFree && !spotClear(head[0] + ox * room, head[1] + oy * room, head[2] + oz * room)) room -= cell
    }
    // What stands in the middle of the way brings it in at once. What only its upper or side rays graze (an awning's edge over
    // the eye, a post beside it) does so as far as the eye would be in it or close to it; from there it goes on in as it was going.
    if (!comingIn) {
      const was = room, cell = 1 / Math.hypot(ox, oy, oz)
      room = Math.min(room, freeC)
      while (room > hardFree && !(placed && spotClear(head[0] + ox * room, head[1] + oy * room, head[2] + oz * room))) room = Math.max(hardFree, room - cell)
      if (room < was) { roomVel = Math.min(roomVel, 0); roomPush = 0 }
    }
    if (room < 0 || room > 1) { room = clamp(room, 0, 1); roomVel = 0; roomPush = 0 }
    placed = true
    return room
  }

  /** Evaluates a candidate cinema camera world position (cells) and returns clearance score (0..1). */
  const scorePos = (carHead: readonly [number, number, number], pos: readonly [number, number, number]): number => {
    if (deps.stands(pos[0], pos[1], pos[2])) return 0
    const off = [pos[0] - carHead[0], pos[1] - carHead[1], pos[2] - carHead[2]] as const
    const c = clearWay(deps.stands, carHead, off)
    if (c < 0.78) return c * 0.4
    // Also check a slight vertical clearance around the lens.
    if (deps.stands(pos[0], pos[1] + 2, pos[2]) || deps.stands(pos[0], pos[1] - 2, pos[2])) return c * 0.5
    if (dynOccCount > 0) {
      evalDynSight(carHead, carHead, pos, dynCandSight)
      if (dynCandSight.blocked) return Math.min(c, dynCandSight.clear) * 0.35
    }
    return c
  }

  /** Picks a fresh, unobstructed cinema shot (never repeating the same kind back-to-back). */
  const pickCinemaShot = (ctx: DriveCamInput, forceNext = true) => {
    const carHead: [number, number, number] = [ctx.at[0], ctx.at[1] + ctx.size[1] * 0.5 + 4, ctx.at[2]]
    const moving = ctx.horizSpeed > 18
    const len = ctx.frontAxis < 2 ? ctx.visualBox[3] - ctx.visualBox[0] : ctx.visualBox[5] - ctx.visualBox[2]
    const wide = ctx.frontAxis < 2 ? ctx.visualBox[5] - ctx.visualBox[2] : ctx.visualBox[3] - ctx.visualBox[0]
    const startIdx = forceNext ? (cineIdx + 1) % CINEMA_ORDER.length : cineIdx
    cineSide = -cineSide
    cineAge = 0
    cineOccluded = 0
    cineDur = ctx.reducedMotion ? 6.5 : 4.5
    cineFlyAnchor = null

    for (let step = 0; step < CINEMA_ORDER.length; step++) {
      const idx = (startIdx + step) % CINEMA_ORDER.length
      const kind = CINEMA_ORDER[idx]
      if (kind === 'flyby' && !moving) continue
      for (const side of [cineSide, -cineSide]) {
        const probe = computeCinemaPos(kind, side, 0, ctx, len, wide, null)
        if (probe && scorePos(carHead, probe.pos) >= 0.82) {
          cineIdx = idx
          cineKind = kind
          cineSide = side
          if (kind === 'flyby') cineFlyAnchor = probe.pos
          return
        }
      }
    }
    // Fallback: helicopter high chase (almost always clear in open SF sky).
    cineKind = 'heli'
    cineIdx = CINEMA_ORDER.indexOf('heli')
  }

  /** Computes world camera position (cells) + aim target (cells) + roll/fovBias for a cinema shot at progress t (0..1). */
  const computeCinemaPos = (
    kind: CinemaKind,
    side: number,
    t: number,
    ctx: DriveCamInput,
    len: number,
    wide: number,
    flyAnchor: [number, number, number] | null,
  ): { pos: [number, number, number]; target: [number, number, number]; fovBias: number; roll: number } | null => {
    const sweep = ctx.reducedMotion ? 0.5 : t
    const fx = ctx.front[0], fz = ctx.front[2]
    const rx = -fz, rz = fx
    const tall = ctx.visualBox[4] - ctx.visualBox[1]
    // Underground (e.g. Broadway Tunnel beneath Russian Hill): surface `deps.ground` sits tens of metres above the car;
    // ignore the surface floor clamp so tunnel ceiling/wall collision (`clearMulti`) keeps the lens inside the bore (#352).
    const floorMin = (x: number, z: number, pad: number) => {
      const g = deps.ground(x / M, z / M) * M
      return g > ctx.at[1] + 25 ? -1e9 : g + pad
    }
    const target: [number, number, number] = [ctx.at[0] + fx * len * 0.08, ctx.at[1] + tall * 0.28, ctx.at[2] + fz * len * 0.08]

    if (kind === 'fender') {
      // Low 3/4 front-fender tracking: hugs beside front wheel looking back-inward across the car's flank & skyline.
      const fwdDist = len * (0.68 - sweep * 0.24) + 12
      const sideDist = (wide * 0.85 + 13) * side
      const x = ctx.at[0] + fx * fwdDist + rx * sideDist
      const z = ctx.at[2] + fz * fwdDist + rz * sideDist
      const y = Math.max(ctx.at[1] - tall * 0.06 + 4.5, floorMin(x, z, 4.5))
      return { pos: [x, y, z], target: [ctx.at[0] - fx * len * 0.08, ctx.at[1] + tall * 0.24, ctx.at[2] - fz * len * 0.08], fovBias: 2, roll: -0.024 * side }
    }

    if (kind === 'flyby') {
      // Roadside flyby: anchored ahead along travel vector, panning smoothly as the car streaks past.
      if (flyAnchor) {
        return { pos: flyAnchor, target, fovBias: -4, roll: 0 }
      }
      const vh = Math.hypot(ctx.vel[0], ctx.vel[2])
      const vx = vh > 10 ? ctx.vel[0] / vh : fx
      const vz = vh > 10 ? ctx.vel[2] / vh : fz
      const vrx = -vz, vrz = vx
      const lead = clamp(vh * 2.4, 140, 420)
      const curb = (wide * 0.7 + 34) * side
      const x = ctx.at[0] + vx * lead + vrx * curb
      const z = ctx.at[2] + vz * lead + vrz * curb
      const y = Math.max(ctx.at[1] + 8, floorMin(x, z, 14))
      return { pos: [x, y, z], target, fovBias: -4, roll: 0 }
    }

    if (kind === 'heli') {
      // Sweeping helicopter chase: elevated aerial orbit framing car + SF hills/skyline (stayed low if underground).
      const underground = deps.ground(ctx.at[0] / M, ctx.at[2] / M) * M > ctx.at[1] + 25
      if (!underground) {
        const angle = side * (0.42 + (sweep - 0.5) * 0.58)
        const dist = 165 + len * 1.15
        const backX = -fx * Math.cos(angle) + rx * Math.sin(angle)
        const backZ = -fz * Math.cos(angle) + rz * Math.sin(angle)
        const x = ctx.at[0] + backX * dist
        const z = ctx.at[2] + backZ * dist
        const y = Math.max(ctx.at[1] + 95 + Math.sin(sweep * Math.PI) * 20, floorMin(x, z, 65))
        return { pos: [x, y, z], target: [ctx.at[0] + fx * len * 0.35, ctx.at[1] + tall * 0.2, ctx.at[2] + fz * len * 0.35], fovBias: -6, roll: 0.015 * side }
      }
    }

    // 'hero': Low, tight rear-quarter sweeping chase framing exhaust, flank, and SF skyline ahead.
    const angle = side * (0.58 - sweep * 0.34)
    const dist = len * 1.12 + 16
    const backX = -fx * Math.cos(angle) + rx * Math.sin(angle)
    const backZ = -fz * Math.cos(angle) + rz * Math.sin(angle)
    const x = ctx.at[0] + backX * dist
    const z = ctx.at[2] + backZ * dist
    const y = Math.max(ctx.at[1] + tall * 0.36 + 3.2, floorMin(x, z, 4.8))
    return { pos: [x, y, z], target: [ctx.at[0] + fx * len * 0.22, ctx.at[1] + tall * 0.32, ctx.at[2] + fz * len * 0.22], fovBias: 0, roll: 0.022 * side }
  }

  /** Puts the eye, which belongs at `x`, `y`, `z` (cells), where a jolt has it: as far that way as is clear, so not in what stands by it, the ground or
   *  the car. What that takes off it stays off. It is begun before the eye is there (`JOLT_LOOK`), going on as it went in this frame. */
  const putEye = (x: number, y: number, z: number, ctx: DriveCamInput) => {
    const { at, rot, visualBox } = ctx, off = Math.hypot(...joltOff), far = off * (joltShare ?? 0) * (1 - curMountMix) * M
    // (As the eye went: the car's `vel` is smoothed, and goes on for a while when it has stopped dead.)
    const goes = stood && ctx.dt > 0 ? [(x - stood[0]) / ctx.dt, (y - stood[1]) / ctx.dt, (z - stood[2]) / ctx.dt] as const : [0, 0, 0] as const
    stood = [x, y, z]
    thrown.fill(0)
    if (far > 1e-4) {
      const way = [joltOff[0] / off * far, joltOff[1] / off * far, joltOff[2] / off * far] as const, body = ctx.place([(visualBox[0] + visualBox[3]) / 2, (visualBox[1] + visualBox[4]) / 2, (visualBox[2] + visualBox[5]) / 2]) ?? at
      /** How far it is clear (cells) with the eye's place and the car this many seconds on. */
      const clearFrom = (t: number): number => {
        const from = [x + goes[0] * t, y + goes[1] * t, z + goes[2] * t] as const
        const fits = (k: number): boolean => {
          const px = from[0] + way[0] * k, py = from[1] + way[1] * k, pz = from[2] + way[2] * k, surf = deps.ground(px / M, pz / M) * M
          if (surf <= at[1] + goes[1] * t + 25 && py < Math.min(from[1], surf + 4.5)) return false
          const own = turned([-rot[0], -rot[1], -rot[2], rot[3]], [px - goes[0] * t - body[0], py - goes[1] * t - body[1], pz - goes[2] * t - body[2]])
          return own.some((v, a) => Math.abs(v) > (visualBox[a + 3] - visualBox[a]) / 2 + JOLT_OFF) && eyeClear(deps.stands, px, py, pz)
        }
        let free = clearWay(deps.stands, from, way)
        if (!fits(free)) {
          let clear = 0
          for (let i = 0; i < 8; i++) { const mid = (clear + free) / 2; if (fits(mid)) clear = mid; else free = mid }
          free = clear
        }
        return free * far
      }
      // (Three cells apart: nothing is so thin that it is missed between two, each looking two to its sides.)
      const looks = clamp(Math.ceil(Math.hypot(...goes) * JOLT_LOOK / 3), 1, 30)
      let most = far
      for (let i = 0; i <= looks; i++) {
        const t = JOLT_LOOK * i / looks, spare = JOLT_EASE * M * t
        if (spare >= most) break
        most = Math.min(most, spare + clearFrom(t))
      }
      for (let a = 0; a < 3; a++) thrown[a] = way[a] * most / far / M
      if (most < far) {
        const k = JOLT_MOST * Math.atanh(off * most / far / JOLT_MOST) / Math.hypot(...joltAt)
        for (let a = 0; a < 3; a++) { joltAt[a] *= k; joltVel[a] *= k; joltOff[a] *= most / far }
      }
    }
    shakeM = shaken + Math.hypot(...thrown)
    deps.pose.x = x / M + thrown[0]
    deps.pose.y = y / M + thrown[1]
    deps.pose.z = z / M + thrown[2]
  }
  /** Where the eye of the last frame belonged (cells): a glide to another view starts there, and the jolt goes on top of that. */
  const eyeWas = (): [number, number, number] => [(deps.pose.x - thrown[0]) * M, (deps.pose.y - thrown[1]) * M, (deps.pose.z - thrown[2]) * M]

  const startCinema = (fromPose: boolean) => {
    cineAge = 0
    cineOccluded = 0
    cineFlyAnchor = null
    if (fromPose) {
      cineFromPos = eyeWas()
      cineFromYaw = deps.pose.yaw
      cineFromPitch = deps.pose.pitch
      cineFromShake = shaken
      cineTransition = 1
    } else {
      cineFromPos = null
      cineTransition = 0
    }
  }

  const leaveCinema = () => {
    exitFromPos = eyeWas()
    exitFromYaw = deps.pose.yaw
    exitFromPitch = deps.pose.pitch
    exitFromShake = shaken
    exitTransition = 1
    blendReady = false
  }

  return {
    get mode() { return mode },
    get label() { return DRIVE_CAM_LABELS[mode] },
    get fovAdd() { return camFov },
    get shakeM() { return shakeM },
    get room() { return room * dynRoom },
    setMode(next) {
      if (next === mode) return
      const prev = mode
      mode = next
      if (next === 'cinema') { exitTransition = 0; startCinema(true) }
      else if (prev === 'cinema') leaveCinema()
    },
    reset() {
      camFov = 0; camRoll = 0; camPull = 0; camPullVel = 0; slideBack = 0; slideBackVel = 0; camHill = 0; camEnergy = 0; camSideOff = 0; camDriftBlur = 0; camSmoke = 0; camSmokeVel = 0
      prevFinalYaw = null
      shakeAmp = 0; shakeT = 0; roadBuzzT = 0; shakeM = 0; shaken = 0; unjolt(); thrown.fill(0); joltShare = null; stood = null
      room = 1; roomVel = 0; roomPush = 0; beside = 0; besideVel = 0; out = 0; outTo = 0; outVel = 0; outClear = 0; aimWas = null; swing = 0; headAt = 1; headLeft = 0; headVel = 0; eyeUp = null; hemmed = false; comingIn = false; placed = false
      resetDynOcc()
      lookBackBlend = 0
      airTime = 0; airBlend = 0
      cineAge = 0; cineOccluded = 0; cineFlyAnchor = null; cineTransition = 0; cineFromPos = null
      exitTransition = 0; exitFromPos = null; wasCineLookBack = false
      curDownPitch = 0; drift = 0; slideYaw = 0
      blendReady = false
    },
    sync(facing, orbitOffset = 0, snapBlend = true) {
      chaseYaw = facing
      orbitYaw = orbitOffset
      orbitPitch = 0
      lookIdle = orbitOffset ? 0 : 99
      room = 1; roomVel = 0; roomPush = 0; beside = 0; besideVel = 0; out = 0; outTo = 0; outVel = 0; outClear = 0; aimWas = null; swing = 0; headAt = 1; headLeft = 0; headVel = 0; eyeUp = null; hemmed = false; comingIn = false; placed = false
      resetDynOcc()
      camSideOff = 0; drift = 0; slideYaw = 0; slideBack = 0; slideBackVel = 0; unjolt(); joltShare = null; stood = null
      camDriftBlur = 0
      prevFinalYaw = null
      lookBackBlend = 0
      exitTransition = 0; exitFromPos = null; wasCineLookBack = false
      if (snapBlend) blendReady = false
      if (mode === 'cinema') startCinema(false)
    },
    handOver(from) {
      // Only to an eye behind the car. A mounted one and a cinema shot are cut to: a glide to the bonnet went through the
      // car, and a shot left the glide's old place waiting for the next look back, 50 m off (#1924 review).
      if (!glidesFrom(mode)) return
      exitFromPos = [from.x * M, from.y * M, from.z * M]
      exitFromYaw = from.yaw
      exitFromPitch = from.pitch
      exitFromShake = 0
      exitTransition = 1
    },
    shake(amp) {
      shakeAmp = Math.max(shakeAmp, amp * ((deps.tune?.chaseJolt ?? 1) > 0 ? JOLT_SHAKE : 1))
    },
    jolt(by) {
      const much = deps.tune?.chaseJolt ?? 1
      if (!(much > 0) || !by.every(Number.isFinite)) return
      for (let a = 0; a < 3; a++) joltVel[a] -= by[a] / M * much
    },
    settle() {
      unjolt()
      if ((deps.tune?.chaseJolt ?? 1) > 0) shakeAmp = 0
    },
    frameSeat(dt, fwdSpeed, topSpeed, reducedMotion) {
      const motion = reducedMotion ? 0 : 1
      const top = Math.max(120, topSpeed), speedFrac = Math.min(1.2, Math.abs(fwdSpeed) / Math.max(160, top))
      const targetFov = motion * Math.min(10, speedFrac * speedFrac * 8 + speedFrac * 2)
      shakeM = 0; shaken = 0; unjolt(); thrown.fill(0); joltShare = null; stood = null; slideBack = 0; slideBackVel = 0; room = 1; roomVel = 0; roomPush = 0; beside = 0; besideVel = 0; out = 0; outTo = 0; outVel = 0; outClear = 0; aimWas = null; swing = 0; headAt = 1; headLeft = 0; headVel = 0; eyeUp = null; hemmed = false; comingIn = false; placed = false
      resetDynOcc()
      camFov += (targetFov - camFov) * Math.min(1, dt * 6)
      camEnergy += (motion * Math.max(0, Math.min(0.75, (Math.abs(fwdSpeed) * 0.36 - 42) / 120)) - camEnergy) * Math.min(1, dt * 5)
      camDriftBlur *= Math.exp(-dt * 8)
      deps.lens?.(camFov, 0, camEnergy, 0)
    },
    frame(ctx) {
      const { dt, at, rot, front, size, visualBox, frontAxis, topSpeed, vel, fwdSpeed, latSpeed, horizSpeed, longAcc, steer, drifting, feet, touches = 0, turn, lookBack, reducedMotion, smoke = 0 } = ctx
      const motion = reducedMotion ? 0 : 1
      const carYaw = Math.atan2(front[0], -front[2])
      const len = Math.max(...size)
      const visLen = frontAxis < 2 ? visualBox[3] - visualBox[0] : visualBox[5] - visualBox[2]
      const visTall = visualBox[4] - visualBox[1]
      const tallScreen = innerHeight > innerWidth

      // 3D car pitch & roll from orientation quaternion.
      const front3d = turned(rot, FRONTS[frontAxis])
      const right3d = turned(rot, RIGHTS[frontAxis])
      const carPitch = Math.asin(clamp(front3d[1], -0.85, 0.85))
      const carRoll = Math.asin(clamp(right3d[1], -0.45, 0.45))

      // Free-look orbit input with gentle auto-recenter while moving.
      if (Math.abs(turn[0]) > 0.0005 || Math.abs(turn[1]) > 0.0005) {
        orbitYaw = wrap(orbitYaw + turn[0])
        orbitPitch = clamp(orbitPitch + turn[1], -0.55, 0.65)
        lookIdle = 0
      } else {
        lookIdle += dt
        if (lookIdle > 1.5 && horizSpeed > 14) {
          const recenter = Math.exp(-dt * 3.4)
          orbitYaw *= recenter
          orbitPitch *= recenter
        }
      }

      // Instant Look-Back (KeyX held): snaps 180 deg immediately, returns smoothly on release.
      if (lookBack) {
        lookBackBlend = 1
      } else if (lookBackBlend > 0) {
        // A mounted eye cuts back as it cut round (#333): it looks out of the rear and then the front of the car, and a
        // sweep between them turned it to the boot and then moved it the car's length.
        lookBackBlend = reducedMotion || curMountMix > 0.5 ? 0 : lookBackBlend * Math.exp(-dt * 12)
        if (lookBackBlend < 0.002) lookBackBlend = 0
      }

      // Clear a kerb without moving the eye. On a short ramp, pull back
      // before the car crests, with the existing slower ease on landing.
      const inAir = feet === 0 && touches === 0
      const airborne = inAir && horizSpeed > 35
      if (airborne) airTime += dt
      else airTime = 0
      const wantAir = !reducedMotion && airTime > 0.12 ? smoothstep01(airTime, 0.12, 0.32) * Math.min(1, horizSpeed / 90) : 0
      const airRate = wantAir > airBlend ? 10 : 3.8
      airBlend += (wantAir - airBlend) * (reducedMotion ? 1 : 1 - Math.exp(-dt * airRate))
      if (airBlend < 0.001) airBlend = 0

      // Velocity-blended spring-damped chase yaw: swings smoothly toward the outside rear-quarter during drifts.
      const top = Math.max(120, topSpeed)
      const speedFrac = Math.min(1.25, Math.abs(fwdSpeed) / Math.max(160, top))
      // A drift begins and ends in one frame, and so does having the speed to look into a slide: the swing eases into each.
      // Taken at once, the swing went from 60 to 140 degrees a second in a frame, a third of a metre at the eye (#1924).
      drift += ((drifting ? 1 : 0) - drift) * (1 - Math.exp(-dt * 5))
      let wantSlide = 0
      if (fwdSpeed > 10 && mode !== 'hood' && mode !== 'bumper') {
        const velYaw = Math.atan2(vel[0], -vel[2])
        // Fade sooner in a fast sideways slide. With only the fixed walking-speed band a spinning car
        // crossed it in a few answers and the eye whipped round as the nose passed perpendicular.
        wantSlide = wrap(velYaw - carYaw) * (0.38 + 0.34 * drift) * smoothstep01(fwdSpeed, 10, Math.max(50, horizSpeed * 0.4))
      }
      slideYaw += (wantSlide - slideYaw) * (1 - Math.exp(-dt * 12))
      const targetYaw = wrap(carYaw + slideYaw)
      const yawStiff = mode === 'hood' || mode === 'bumper' ? 18 : (5.2 + speedFrac * 3.8 + (2.4 - 5.2 - speedFrac * 3.8) * drift) * (deps.tune?.chaseSpring ?? 1)
      // (Its exact step: a dropped frame turned the view further than two of half its length, 0.2 m at the eye in a hard turn.)
      // (And its exact step after a car that turned all through the frame, not at its start: taken so, the view lagged a car
      // in a hard turn by less in a long frame than in a short one, and the eye jerked 0.4 m in the open at each, #1924.)
      const yawWas = chaseYaw, yawLeft = Math.exp(-dt * yawStiff), aimed = aimWas === null ? 0 : wrap(targetYaw - aimWas)
      const behindBy = wrap(targetYaw - aimed - chaseYaw) * yawLeft + (dt > 0 ? aimed * (1 - yawLeft) / (dt * yawStiff) : aimed)
      chaseYaw = wrap(targetYaw - behindBy)
      aimWas = targetYaw
      if (dt > 0) swing += (clamp(wrap(chaseYaw - yawWas) / dt, -6, 6) - swing) * (1 - Math.exp(-dt * 12))

      // Impact / landing shake + subtle bumper road micro-vibration.
      let shakeYaw = 0, shakePitch = 0, shakeRoll = 0
      const shakeNow = motion > 0 ? shakeAmp * 0.65 : 0
      shaken = 0
      if (shakeAmp > 0.0005 && motion > 0) {
        shakeT += dt * 46
        shakeYaw = Math.sin(shakeT * 1.13) * shakeAmp * 0.65
        shakePitch = Math.cos(shakeT * 1.47) * shakeAmp * 0.75
        shakeRoll = Math.sin(shakeT * 1.83) * shakeAmp * 0.55
        shakeAmp *= Math.exp(-dt * 8.5)
      } else {
        shakeAmp = 0
      }
      if (!motion || !((deps.tune?.chaseJolt ?? 1) > 0)) unjolt()
      else if (joltAt.some((v) => v !== 0) || joltVel.some((v) => v !== 0)) {
        // (In the world's time, as the car it is thrown from goes.)
        const dt = ctx.worldDt ?? ctx.dt, left = Math.exp(-JOLT_RATE * dt)
        for (let a = 0; a < 3; a++) {
          const push = joltVel[a] + JOLT_RATE * joltAt[a]
          joltAt[a] = (joltAt[a] + push * dt) * left
          joltVel[a] = (joltVel[a] - JOLT_RATE * push * dt) * left
        }
        // The further, the less more of it does: a row of cars hit one after another is not a longer and longer way.
        const far = Math.hypot(...joltAt), k = far > 0 ? JOLT_MOST * Math.tanh(far / JOLT_MOST) / far : 0
        for (let a = 0; a < 3; a++) joltOff[a] = joltAt[a] * k
        if (far < 1e-4 && Math.hypot(...joltVel) < 1e-3) unjolt()
      }
      const filmed = mode === 'cinema' && lookBackBlend < 0.01
      joltShare = joltShare === null ? (filmed ? 0 : 1) : joltShare + ((filmed ? 0 : 1) - joltShare) * (1 - Math.exp(-dt / MODE_TAU))
      if (mode === 'bumper' && feet >= 2 && horizSpeed > 30 && motion > 0) {
        roadBuzzT += dt * (28 + speedFrac * 36)
        const buzz = Math.min(0.0028, speedFrac * 0.0024)
        shakePitch += Math.sin(roadBuzzT * 1.37) * buzz
        shakeRoll += Math.cos(roadBuzzT * 1.91) * buzz * 0.8
      }

      // Dynamic elastic pull-back under hard accel/boost, subtle lean-in on braking, hill/descent pitch tracking, and drift shoulder swing.
      const speedPull = Math.max(0, speedFrac - 0.35) * 0.52
      const targetPull = motion * clamp(longAcc * 0.0046 + speedPull + (drifting ? 0.36 : 0), -0.38, 0.92)
      // (From rest, as its other springs: braking came on as 2.3 m a second of the eye's speed in one frame of 83 ms (#1924).)
      const pullGap = camPull - targetPull, pullPush = camPullVel + PULL_RATE * pullGap, pullDecay = Math.exp(-PULL_RATE * dt)
      camPull = targetPull + (pullGap + pullPush * dt) * pullDecay
      camPullVel = (camPullVel - PULL_RATE * pullPush * dt) * pullDecay

      // Track downhill slope, downward travel velocity, and terrain drop ahead along the camera's view direction
      // so the chase camera elevates and pitches down to keep the road ahead visible over the car's roofline.
      // A mounted eye (hood, bumper) is the car's: it turns as the car turns, eased only while the mode changes (#333).
      const carYawMix = Math.max(lookBackBlend, curMountMix)
      const baseYaw = wrap(chaseYaw + wrap(carYaw - chaseYaw) * carYawMix)
      const lookBackYaw = Math.PI * lookBackBlend
      const viewYaw = wrap(baseYaw + lookBackYaw)
      const lookDirX = Math.sin(viewYaw), lookDirZ = -Math.cos(viewYaw)
      const viewCarPitch = carPitch * (1 - 2 * lookBackBlend)
      let velPitch = 0
      const movingWithView = inAir || (lookBackBlend > 0.5 ? fwdSpeed < 5 : fwdSpeed > -5)
      if (movingWithView && vel[1] < -4) {
        const downGate = smoothstep01(-vel[1], 4, 18)
        // (Only of a car that goes somewhere: one wedged, sinking as it crushed, was taken to be going down a 30 degree hill,
        // and the eye swung up its arc 0.3 m a frame, #1924.)
        velPitch = Math.atan2(vel[1], Math.max(horizSpeed, 35)) * downGate * smoothstep01(horizSpeed, 10, 35)
      }
      let roadDown = 0
      const carX = at[0] / M, carZ = at[2] / M
      const carGroundY = deps.ground(carX, carZ)
      const carBottomY = (at[1] - size[1] * 0.5) / M
      const aboveGround = carBottomY - carGroundY
      const nearTerrain = !inAir ? Math.abs(aboveGround) < 2.5 : (aboveGround > -1 && aboveGround < 14)
      if (nearTerrain) {
        const d1 = 10
        const speedMps = Math.max(0, (lookBackBlend > 0.5 ? -fwdSpeed : fwdSpeed) / M)
        const d2 = clamp(16 + speedMps * 0.45, 16, 30)
        const g1 = deps.ground(carX + lookDirX * d1, carZ + lookDirZ * d1)
        const g2 = deps.ground(carX + lookDirX * d2, carZ + lookDirZ * d2)
        const airRefMix = inAir ? smoothstep01(-vel[1], -10, 15) : 0
        const refY = carGroundY + Math.max(0, aboveGround) * airRefMix
        const s1 = Math.atan2(g1 - refY, d1)
        const s2 = Math.atan2(g2 - refY, d2)
        // Only anticipate a further drop once the immediate road ahead is no longer climbing steeply uphill.
        const farWeight = 1 - smoothstep01(s1, 0.02, 0.14)
        roadDown = Math.min(0, s1, s2 * farWeight)
      }
      const downTarget = Math.min(0, viewCarPitch, velPitch, roadDown)
      const targetHill = downTarget < 0
        ? Math.max(-0.62, downTarget)
        : clamp(Math.max(0, viewCarPitch) * 0.65, 0, 0.18)
      const hillRate = targetHill < camHill ? 7.5 : 4.5
      if (!blendReady) camHill = targetHill
      else camHill += (targetHill - camHill) * (1 - Math.exp(-dt * hillRate))
      // Over the tyre smoke (#333): a slide or a J-turn lays its cloud on the road behind the car, and the chase eye rides
      // in it (in a J-turn the car drives back through it). The eye swings up its back arc as the downhill eye does,
      // pitched down so the car keeps its place in the frame, and over the cloud the car is seen through its thin top.
      // It eases in over about 0.4 s and out over about a puff's life; it is the car being seen, not a motion effect,
      // so reduced motion keeps it (eased in more slowly).
      const wantSmoke = clamp(Number.isFinite(smoke) ? smoke : 0, 0, 1)
      if (wantSmoke > 0 || camSmoke > 0) {
        // The exact step of a critically damped spring, so the eye sets off and arrives without a jerk at any frame rate.
        const w = wantSmoke >= camSmoke ? (reducedMotion ? SMOKE_IN_CALM : SMOKE_IN) : SMOKE_OUT
        const off = camSmoke - wantSmoke, push = camSmokeVel + w * off, decay = Math.exp(-w * dt)
        camSmoke = clamp(wantSmoke + (off + push * dt) * decay, 0, 1)
        camSmokeVel = (camSmokeVel - w * push * dt) * decay
        if (wantSmoke === 0 && camSmoke < 0.001) { camSmoke = 0; camSmokeVel = 0 }
      }
      // Lateral rear-quarter offset during hard drifts & cornering so the car's flank & turn ahead frame dramatically.
      const driftSlide = clamp(-latSpeed / 75, -1, 1)
      const wantSide = motion * (mode === 'far' ? 0.85 : 0.68) * (clamp(driftSlide * 1.15 - steer * 0.25, -1, 1) * drift + clamp(driftSlide * 0.35, -0.35, 0.35) * (1 - drift)) * (1 - lookBackBlend)
      camSideOff += (wantSide - camSideOff) * (1 - Math.exp(-dt * (5.5 - 1.3 * drift)))

      // ── Mode 5: Dynamic GTA Cinematic Mode (unless Look-Back X is held) ──
      if (filmed) {
        if (wasCineLookBack) { wasCineLookBack = false; startCinema(true) }
        const carHead: [number, number, number] = [at[0], at[1] + size[1] * 0.5 + 4, at[2]]
        dynOccCount = deps.occluders ? deps.occluders(carHead[0], carHead[1], carHead[2], 240, dynOccs) : 0
        if (cineAge === 0 && !cineFlyAnchor) pickCinemaShot(ctx, false)
        cineAge += dt
        const progress = clamp(cineAge / cineDur, 0, 1)
        const shot = computeCinemaPos(cineKind, cineSide, progress, ctx, visLen, frontAxis < 2 ? visualBox[5] - visualBox[2] : visualBox[3] - visualBox[0], cineFlyAnchor)
        let needCut = cineAge >= cineDur
        if (shot) {
          if (cineKind === 'flyby' && cineFlyAnchor) {
            // Cut cleanly once the car has streaked past the roadside camera.
            const toCarX = at[0] - cineFlyAnchor[0], toCarZ = at[2] - cineFlyAnchor[2]
            const past = toCarX * front[0] + toCarZ * front[2]
            if (past > 220) needCut = true
          }
          const clear = scorePos(carHead, shot.pos)
          if (clear < 0.72) {
            cineOccluded += dt
            if (cineOccluded > 0.28 || clear < 0.15) needCut = true
          } else {
            cineOccluded = 0
          }
        } else {
          needCut = true
        }
        if (needCut) {
          pickCinemaShot(ctx, true)
          cineTransition = 0
          cineFromPos = null
          joltShare = 0
        }
        const active = computeCinemaPos(cineKind, cineSide, clamp(cineAge / cineDur, 0, 1), ctx, visLen, frontAxis < 2 ? visualBox[5] - visualBox[2] : visualBox[3] - visualBox[0], cineFlyAnchor)!
        let pos = active.pos
        // Guarantee the chosen camera is never inside geometry.
        const offFromCar = [pos[0] - carHead[0], pos[1] - carHead[1], pos[2] - carHead[2]] as const
        const cClear = clearWay(deps.stands, carHead, offFromCar)
        if (cClear < 0.98) {
          pos = [carHead[0] + offFromCar[0] * cClear, carHead[1] + offFromCar[1] * cClear, carHead[2] + offFromCar[2] * cClear]
        }
        const dx = active.target[0] - pos[0], dy = active.target[1] - pos[1], dz = active.target[2] - pos[2]
        const distXZ = Math.hypot(dx, dz) || 1
        let yaw = Math.atan2(dx, -dz)
        let pitch = clamp(Math.atan2(dy, distXZ), -1.1, 0.75)

        // Smooth ~0.25s entry blend when first cycling into cinema mode.
        if (cineTransition > 0.005 && cineFromPos && !reducedMotion) {
          cineTransition *= Math.exp(-dt / MODE_TAU)
          const w = cineTransition
          shaken = cineFromShake * w
          pos = [pos[0] + (cineFromPos[0] - pos[0]) * w, pos[1] + (cineFromPos[1] - pos[1]) * w, pos[2] + (cineFromPos[2] - pos[2]) * w]
          yaw = wrap(yaw + wrap(cineFromYaw - yaw) * w)
          pitch = pitch + (cineFromPitch - pitch) * w
          // The way from where it was to the shot can pass through a wall the shot itself is clear of (#333).
          const blendOff = [pos[0] - carHead[0], pos[1] - carHead[1], pos[2] - carHead[2]] as const
          const blendClear = clearWay(deps.stands, carHead, blendOff)
          if (blendClear < 0.98) pos = [carHead[0] + blendOff[0] * blendClear, carHead[1] + blendOff[1] * blendClear, carHead[2] + blendOff[2] * blendClear]
        } else {
          cineTransition = 0
        }

        const targetFov = active.fovBias + motion * Math.min(8, speedFrac * speedFrac * 6)
        camFov += (targetFov - camFov) * Math.min(1, dt * 6)
        const targetRoll = motion * active.roll
        camRoll += (targetRoll - camRoll) * Math.min(1, dt * 6)
        const targetEnergy = motion * clamp((Math.abs(fwdSpeed) * 0.36 - 48) / 120, 0, 0.8)
        camEnergy += (targetEnergy - camEnergy) * Math.min(1, dt * 5)
        const cineDrift = motion * (drifting ? clamp(-latSpeed / 70, -0.85, 0.85) : 0)
        camDriftBlur += (cineDrift - camDriftBlur) * Math.min(1, dt * 5)

        deps.pose.tilt = undefined
        putEye(pos[0], pos[1], pos[2], ctx)
        deps.pose.yaw = wrap(yaw + shakeYaw * 0.5)
        deps.pose.pitch = clamp(pitch + shakePitch * 0.5, -1.2, 0.85)
        deps.lens?.(camFov, camRoll + shakeRoll * 0.5, camEnergy, camDriftBlur)
        eyeUp = null
        return
      }

      // ── Modes 1–4: Close, Far, Hood, Bumper (plus Look-Back override for Cinema) ──
      // Measure vehicle bounds in metres so every car from low GT coupe to tall SUV sits heroically
      // right above the roofline without pitch-compounded drone elevation.
      const halfLenM = Math.max(visLen, len) * 0.5 / M
      const visTallM = Math.max(visTall, size[1]) / M
      const roofAboveComM = Math.max(size[1] * 0.5, visualBox[4] - size[1] * 0.5) / M
      // Air-cam framing adjustments for chase cameras: widen back, tilt slightly lower/wider over SF skyline
      // while rising, and fade out the skyward tilt/drop while moving downward so the landing road stays clear.
      const airScale = (mode === 'close' || mode === 'far' || mode === 'cinema') ? airBlend * (1 - lookBackBlend) : 0
      const airSky = airScale * smoothstep01(vel[1], -25, 20) * (1 - smoothstep01(-camHill, 0.04, 0.16))
      const airBack = airScale * 2.4
      const airDrop = airSky * 0.45 * (motion ? 1 : 0.4)
      const airPitch = airSky * 0.09
      const airFov = airScale * 5.5

      // The lens in portrait is already 80° vertical (vs 58° wide), so a *wide* portrait phone/foldable would dwarf
      // the car if pushed further back: bring portrait chase closer as portrait aspect widens, and on extreme
      // landscape phones bring it in so the car keeps a 16:9 desktop's share of width (#930).
      // During wide slides in portrait, pull back just enough to keep both projected rear corners inside the narrow frame (#2017).
      const landscapePhone = !tallScreen && innerHeight <= 520
      const portraitAspect = tallScreen ? innerWidth / Math.max(1, innerHeight) : 1
      const baseScreenBack = tallScreen ? clamp(0.42 / portraitAspect, 0.72, 0.94) : landscapePhone ? clamp(WIDE_ASPECT * innerHeight / innerWidth, 0.8, 1) : 1
      const chaseDistScale = deps.tune?.chaseDistance ?? 1
      const chaseHeightAdd = deps.tune?.chaseHeight ?? 0
      const chasePitchAdd = (deps.tune?.chasePitch ?? 0) * (Math.PI / 180)
      let wantSlideBack = 0
      if (tallScreen && mode !== 'hood' && mode !== 'bumper') {
        const slipAngle = fwdSpeed > 10 && horizSpeed > 18 ? Math.abs(wrap(Math.atan2(vel[0], -vel[2]) - carYaw)) : 0
        const dYaw = wrap(baseYaw - carYaw)
        const slideAngle = Math.max(slipAngle, horizSpeed > 18 ? Math.abs(dYaw) : 0)
        const slideGate = smoothstep01(slideAngle, 0.05, 0.14) * (1 - lookBackBlend) * (1 - curMountMix)
        if (slideGate > 0) {
          const visWide = frontAxis < 2 ? visualBox[5] - visualBox[2] : visualBox[3] - visualBox[0]
          const wide = frontAxis < 2 ? size[2] : size[0]
          const halfWideM = Math.max(visWide, wide) * 0.5 / M
          const unitBack = (mode === 'far' ? halfLenM + 4.35 + visTallM * 0.72 : halfLenM + 3.63 + visTallM * 0.55) * chaseDistScale
          const effTanH = 0.68 * portraitAspect
          const cpYaw = Math.max(0.5, Math.cos(curPitch))
          const sinD = Math.sin(dYaw), cosD = Math.cos(dYaw)
          let needBackM = 0
          for (const s of [-1, 1] as const) {
            const dFwd = -halfLenM * cosD + s * halfWideM * sinD
            const rx = -camSideOff + halfLenM * sinD + s * halfWideM * cosD
            const b = (Math.abs(rx) / effTanH - dFwd) / cpYaw
            if (b > needBackM) needBackM = b
          }
          const extraBack = Math.max(0, (needBackM - camPull - airBack) / Math.max(0.5, unitBack) - baseScreenBack)
          wantSlideBack = clamp(extraBack, 0, 0.9) * slideGate
        }
      }
      if (wantSlideBack > 0 || slideBack > 0) {
        const w = wantSlideBack > slideBack ? (reducedMotion ? 6 : SLIDE_BACK_IN) : (reducedMotion ? 4 : SLIDE_BACK_OUT)
        const gap = slideBack - wantSlideBack, push = slideBackVel + w * gap, decay = Math.exp(-w * dt)
        slideBack = Math.max(0, wantSlideBack + (gap + push * dt) * decay)
        slideBackVel = (slideBackVel - w * push * dt) * decay
        if (wantSlideBack === 0 && slideBack < 0.001 && Math.abs(slideBackVel) < 0.005) { slideBack = 0; slideBackVel = 0 }
      }
      const screenBack = baseScreenBack + slideBack
      const closeBack = (halfLenM + 3.63 + visTallM * 0.55) * screenBack * chaseDistScale
      const farBack = (halfLenM + 4.35 + visTallM * 0.72) * screenBack * chaseDistScale
      const closeHigh = roofAboveComM + (tallScreen ? 0.98 : 0.90) + chaseHeightAdd
      const farHigh = roofAboveComM + (tallScreen ? 1.14 : 1.08) + chaseHeightAdd

      // Target mode parameters in car-relative metres: fwdOff < 0 behind car, fwdOff > 0 forward of car center.
      let targetFwdOff: number, targetUpOff: number, targetBasePitch: number, targetFovBias: number, targetMountMix: number
      // Over smoke on a downhill the eye is already up its arc: only what the hill leaves is added, not both.
      const smokeRise = mode === 'close' || mode === 'far' || mode === 'seat' ? Math.max(0, SMOKE_RISE * camSmoke - Math.max(0, -camHill)) : 0
      const targetDownPitch = mode === 'hood' || mode === 'bumper' ? 0 : Math.max(0, -camHill) + smokeRise
      // (An upright phone sees 40 degrees up as it is, and its thumbs lie over the bottom of the picture.)
      // (And in the air it looks for where the car comes down.)
      const targetSkyline = tallScreen || (mode !== 'close' && mode !== 'far') ? 0 : Math.min(SKYLINE_MOST, SKYLINE * Math.max(0, -camHill)) * (1 - lookBackBlend) * (1 - airBlend)
      if (mode === 'far') {
        targetFwdOff = -(farBack + camPull + airBack)
        targetUpOff = farHigh - airDrop
        targetBasePitch = (tallScreen ? -0.145 : -0.115) + camHill + airPitch - smokeRise + chasePitchAdd
        targetFovBias = 4.0 + airFov
        targetMountMix = 0
      } else if (mode === 'hood') {
        targetFwdOff = (visLen * 0.22) / M
        targetUpOff = (visTall * 0.74 - size[1] * 0.5) / M
        targetBasePitch = (lookBackBlend > 0.5 ? -carPitch : carPitch) - 0.045
        targetFovBias = 5.5
        targetMountMix = 1
      } else if (mode === 'bumper') {
        targetFwdOff = (visLen * 0.55) / M
        targetUpOff = (visTall * 0.30 - size[1] * 0.5) / M
        targetBasePitch = (lookBackBlend > 0.5 ? -carPitch : carPitch) - 0.012
        targetFovBias = 10.5
        targetMountMix = 1
      } else {
        // 'close' (and cinema look-back fallback, and a seat that cannot be placed)
        targetFwdOff = -(closeBack + camPull + airBack)
        targetUpOff = closeHigh - airDrop
        targetBasePitch = (tallScreen ? -0.130 : -0.105) + camHill + airPitch - smokeRise + chasePitchAdd
        targetFovBias = airFov
        targetMountMix = 0
      }

      // Exponentially blend mode distance, height, pitch, and FOV over ~0.25s (instant under reduced-motion or initial sync).
      const blendK = !blendReady || reducedMotion ? 1 : 1 - Math.exp(-dt / MODE_TAU)
      blendReady = true
      curFwdOff += (targetFwdOff - curFwdOff) * blendK
      curUpOff += (targetUpOff - curUpOff) * blendK
      curPitch += (targetBasePitch - curPitch) * blendK
      curDownPitch += (targetDownPitch - curDownPitch) * blendK
      curSkyline += (targetSkyline - curSkyline) * blendK
      curFovBias += (targetFovBias - curFovBias) * blendK
      curMountMix += (targetMountMix - curMountMix) * blendK
      if (Math.abs(targetMountMix - curMountMix) < 1e-3) curMountMix = targetMountMix

      // Dynamic speed FOV, corner roll, radial speed-energy, and rotational/lateral drift blur.
      const speedFovBoost = mode === 'bumper' ? 1.25 : mode === 'hood' ? 1.12 : 1
      const dynFov = motion * (Math.min(15, speedFrac * speedFrac * 12.5 + speedFrac * 2.8) * speedFovBoost + clamp(longAcc * 0.016, -2.2, 2.5))
      // The tuner's chase FOV is the chase eyes' own (close and far), never the hood's or the bumper's.
      const chaseFov = mode === 'close' || mode === 'far' ? deps.tune?.chaseFov ?? 0 : 0
      const targetFov = curFovBias + dynFov + chaseFov
      camFov += (targetFov - camFov) * Math.min(1, dt * 6.5)

      const chassisRoll = (mode === 'hood' || mode === 'bumper') ? (lookBackBlend > 0.5 ? -carRoll : carRoll) * (mode === 'bumper' ? 0.85 : 0.72) : 0
      const cornerRoll = motion * clamp(-latSpeed * 0.0006 - steer * speedFrac * 0.014, -0.032, 0.032) * (1 - lookBackBlend)
      const targetRoll = motion * (chassisRoll + cornerRoll)
      camRoll += (targetRoll - camRoll) * Math.min(1, dt * 7)

      const energyThresh = mode === 'bumper' ? 32 : mode === 'hood' ? 36 : 38
      const energyBoost = mode === 'bumper' ? 1.3 : mode === 'hood' ? 1.15 : 1.05
      const targetEnergy = motion * clamp(((Math.abs(fwdSpeed) * 0.36 - energyThresh) / 110) * energyBoost, 0, 1)
      camEnergy += (targetEnergy - camEnergy) * Math.min(1, dt * 5.5)

      if (mode === 'cinema') {
        wasCineLookBack = true
        curMountMix = 0
      }

      // Compute final yaw & pitch, applying instant 180-deg Look-Back (X) and smooth return.
      const orbitClamped = curMountMix > 0.5 ? clamp(orbitYaw, -1.15, 1.15) : orbitYaw
      const orbitPitchClamped = curMountMix > 0.5 ? clamp(orbitPitch, -0.22, 0.35) : orbitPitch
      let finalYaw = wrap(baseYaw + orbitClamped * (1 - lookBackBlend) + lookBackYaw + shakeYaw)
      // (Thrown forward, a mounted eye looks down and, to its right, leans right.)
      const nod = curMountMix * JOLT_NOD, nodPitch = -(joltOff[0] * Math.sin(finalYaw) - joltOff[2] * Math.cos(finalYaw)) * nod + joltOff[1] * nod
      const nodRoll = -(joltOff[0] * Math.cos(finalYaw) + joltOff[2] * Math.sin(finalYaw)) * nod
      let finalPitch = clamp(curPitch + curSkyline + orbitPitchClamped * (1 - lookBackBlend) + shakePitch + nodPitch, -1.2, 0.85)

      // Signed lateral/rotational drift motion blur from camera yaw swing + slide angle (gated by km/h speed; zero under reduced-motion).
      const yawRate = prevFinalYaw !== null && dt > 1e-4 ? wrap(finalYaw - prevFinalYaw) / dt : 0
      prevFinalYaw = finalYaw
      const kmh = horizSpeed * 0.36
      const driftSpeedGate = smoothstep01(kmh, 30, 58)
      const slipDrive = (drifting ? clamp(-latSpeed / 58, -1, 1) : clamp(-latSpeed / 120, -0.35, 0.35) * smoothstep01(kmh, 35, 70)) * driftSpeedGate
      const yawDrive = clamp(yawRate * 0.55, -1, 1) * smoothstep01(kmh, 35, 75)
      const targetDriftBlur = motion * (1 - lookBackBlend) * (1 - curMountMix * 0.5) * clamp(slipDrive * 0.72 + yawDrive * 0.58, -1, 1)
      camDriftBlur += (targetDriftBlur - camDriftBlur) * Math.min(1, dt * (Math.abs(targetDriftBlur) > Math.abs(camDriftBlur) ? 7.5 : 5.0))
      if (Math.abs(camDriftBlur) < 0.002) camDriftBlur = 0

      deps.pose.tilt = undefined
      deps.pose.yaw = finalYaw
      deps.pose.pitch = finalPitch
      deps.lens?.(camFov, camRoll + shakeRoll + nodRoll, camEnergy, camDriftBlur)

      // Compute chase camera position (when behind the car): direct eye height above car center on flat/uphill
      // roads (no base-pitch compounding), pivoting up along the back arc for user orbitPitch and downhill slopes.
      // (Without the nod, which is a mounted eye's: on the way to the bonnet it moved the one behind the car as well.)
      // (Nor the skyline's lift, which turns the eye and does not move it.)
      const eyePitch = finalPitch - nodPitch - curSkyline
      const cp = Math.cos(eyePitch)
      const look = [Math.sin(finalYaw) * cp, Math.sin(eyePitch), -Math.cos(finalYaw) * cp] as const
      const sideX = Math.cos(finalYaw), sideZ = Math.sin(finalYaw)
      const backM = Math.max(0.1, -curFwdOff)
      // Smooth roof-clearance arc while transitioning between chase and hood/bumper so the lens glides over the roof.
      const roofClear = Math.abs(curFwdOff) < halfLenM * 1.15 && curMountMix > 0.02 && curMountMix < 0.98
        ? Math.sin(clamp((curFwdOff + halfLenM * 1.15) / (halfLenM * 2.3), 0, 1) * Math.PI) * ((visTall * 0.72) / M)
        : 0
      const pivotPitch = clamp(orbitPitchClamped * (1 - lookBackBlend) - curDownPitch, -0.95, 0.65)
      const pivotVertM = -Math.sin(pivotPitch) * backM
      const chaseSideM = camSideOff * (1 - curMountMix)
      // (Set below: what the eye looks past the car from.)
      const headPos: [number, number, number] = [at[0], at[1] + size[1] / 2 + 5, at[2]]
      const behindX = at[0] - look[0] * backM * M + sideX * chaseSideM * M, behindZ = at[2] - look[2] * backM * M + sideZ * chaseSideM * M
      let eyeWantX = behindX + sideX * out, eyeWantZ = behindZ + sideZ * out
      const chaseSurf = deps.ground(eyeWantX / M, eyeWantZ / M) * M
      const chaseFloor = chaseSurf > at[1] + 25 ? -1e9 : chaseSurf + 4.5
      const chaseWantY = Math.max(
        at[1] + (curUpOff + roofClear + pivotVertM) * M,
        chaseFloor,
      )
      // From a little over its roof; where that has no clear way back, from whichever of there, the roof and the car's middle
      // has the most. Nosed in under an awning, or up against an overhanging wall, the point over the roof was inside it
      // with no way back at all, and the eye fell 6.8 m into the car in a frame. It stays with the one it has until another
      // is plainly better, and the eye glides over a change (below): with little room, a step of it was a step of the eye (#1924).
      // All the rays that bring the eye in at once are asked, not the upper one alone: past the top of a thin awning that one
      // was clear from over the roof, the eye went over to there, and the others met the awning: 0.8 m in a frame at 34 km/h (#1924).
      const over = headPos[1] - at[1]
      // (Asked again for the same way in the same frame it is the same answer: straight back from the roof was looked along two
      // and three times over, in every frame in which the eye does not go aside.)
      askedWays = 0
      const freeFrom = (high: number): number => {
        for (let i = 0; i < askedWays; i++) if (askedWay[i * 4] === eyeWantX && askedWay[i * 4 + 1] === eyeWantZ && askedWay[i * 4 + 2] === high) return askedWay[i * 4 + 3]
        probeHead[0] = at[0]; probeHead[1] = at[1] + over * high; probeHead[2] = at[2]
        const way = [eyeWantX - at[0], chaseWantY - probeHead[1], eyeWantZ - at[2]] as const
        const free = Math.min(clearWay(deps.stands, probeHead, way), besideFree(probeHead, way))
        if (askedWays * 4 < askedWay.length) { const k = askedWays++ * 4; askedWay[k] = eyeWantX; askedWay[k + 1] = eyeWantZ; askedWay[k + 2] = high; askedWay[k + 3] = free }
        return free
      }
      // Along a row of shops the way straight behind the car is under their awnings: the eye came in and down, and the underside of
      // one filled half the picture. There is room on the street's side, so it goes out there, and the car stands nearer the shops in the picture.
      if (curMountMix < 0.5 && !reducedMotion) {
        const freeAt = (aside: number): number => {
          eyeWantX = behindX + sideX * aside; eyeWantZ = behindZ + sideZ * aside
          let free = 0
          for (const high of [1, 0.5, 0]) if (free < 0.98) free = Math.max(free, freeFrom(high))
          return free
        }
        const straight = freeAt(0)
        outClear = straight >= 0.98 ? outClear + dt : 0
        if (outClear > STEP_HOLD) outTo = 0
        // (Only as it drives along. A car that tumbles, or backs up against something, has other things close about its eye in every frame.)
        else if (!outClear && (outWait -= dt) <= 0 && fwdSpeed > STEP_FROM && feet > 1 && (!outTo || freeAt(outTo) < Math.min(0.98, straight))) {
          let had = Math.min(0.97, straight + STEP_GAIN), to = 0
          // The side it is on already goes first, so that with both as good it does not cross over. And it goes nowhere past what
          // would bring it in on the way: backing up by a post, the eye went from 0.87 of its way back to 0.43.
          for (const side of out < 0 ? [-1, 1] : [1, -1]) for (const way of STEP_OUT) {
            if (had >= 0.98) break
            const free = freeAt(way * side)
            if (free < straight - 0.03) break
            if (free > had) { had = free; to = way * side }
          }
          outTo = to
          if (!to) outWait = STEP_AGAIN
        }
        const gap = out - outTo, push = outVel + STEP_RATE * gap, decay = Math.exp(-STEP_RATE * dt)
        out = outTo + (gap + push * dt) * decay
        outVel = (outVel - STEP_RATE * push * dt) * decay
        if (!outTo && Math.abs(out) < 0.01) { out = 0; outVel = 0 }
        eyeWantX = behindX + sideX * out; eyeWantZ = behindZ + sideZ * out
      }
      let most = freeFrom(1), best = 1
      if (most < 0.98) {
        for (const high of [0.5, 0]) { const free = freeFrom(high); if (free > most + 0.02) { most = free; best = high } }
        if (best !== headAt && freeFrom(headAt) > most - HEAD_KEEP) best = headAt
      }
      // Nor does it change over through something: from under an awning to over it, the eye would be there in one frame. It waits
      // until that has gone by, unless the way it has is cut so short that the eye would move further by staying.
      if (best !== headAt && room < 1) {
        const x = at[0] + (eyeWantX - at[0]) * room, z = at[2] + (eyeWantZ - at[2]) * room
        const from = at[1] + over * headAt + (chaseWantY - at[1] - over * headAt) * room, to = from + over * (best - headAt) * (1 - room)
        const back = Math.hypot(eyeWantX - at[0], chaseWantY - at[1], eyeWantZ - at[2])
        if ((room - freeFrom(headAt)) * back < Math.abs(to - from)) {
          // (A cell at a time, and counted: with the eye all but at its full distance the two are one number, and a step towards it is none.)
          const far = Math.abs(to - from), way = to < from ? -1 : 1
          for (let d = 0; d < far + 1; d++) if (!spotClear(x, from + way * d, z)) { best = headAt; break }
        }
      }
      // Nor on its way out to the side: from higher up, the edge of the awning it is passing cut the way back to 2.7 m.
      if (Math.abs(out - outTo) > 1 && freeFrom(headAt) > room - 0.02) best = headAt
      headLeft += over * (headAt - best)
      headAt = best
      const headPush = headVel + HEAD_GLIDE * headLeft, headDecay = Math.exp(-HEAD_GLIDE * dt)
      headLeft = Math.abs(headLeft) < 0.01 ? 0 : (headLeft + headPush * dt) * headDecay
      headVel = headLeft ? (headVel - HEAD_GLIDE * headPush * dt) * headDecay : 0
      headPos[1] = at[1] + over * headAt
      const chaseOff: [number, number, number] = [eyeWantX - headPos[0], chaseWantY - headPos[1], eyeWantZ - headPos[2]]
      // How far the car's edge is from its middle, the way it goes.
      const goes = Math.hypot(vel[0], vel[2]) || 1, nosed = Math.abs(vel[0] * front[0] + vel[2] * front[2]) / goes
      const reach = (size[frontAxis < 2 ? 0 : 2] * nosed + size[frontAxis < 2 ? 2 : 0] * Math.sqrt(Math.max(0, 1 - nosed * nosed))) / 2
      const chaseFar = Math.hypot(chaseOff[0], chaseOff[1], chaseOff[2]) || 1
      const chaseRoom = curMountMix < 0.99 ? clearMulti(headPos, at, chaseOff, dt, vel, reach) : 1
      const along = (way: number): [number, number, number] => [headPos[0] + chaseOff[0] * way, headPos[1] + chaseOff[1] * way, headPos[2] + chaseOff[2] * way]
      if (curMountMix < 0.99 && !hemmed && !comingIn) {
        // The way back is clear as far as its room goes, but something can stand close beside the eye there (a kerb, a post, the
        // edge of a wall it is easing out past). Then it keeps a little nearer, and goes there over some frames: taken off in
        // whole cells each frame, the eye of a parked car hopped 0.1 and 0.2 m to and fro as its room grew by a hair (#1924).
        let want = 0
        if (!spotClear(...along(chaseRoom))) {
          const most = Math.min(BESIDE_MOST, chaseRoom * chaseFar), clearAt = (d: number) => spotClear(...along(chaseRoom - d / chaseFar))
          let d = 1
          while (d <= most && !clearAt(d)) d++
          if (d <= most) {
            let blocked = d - 1
            for (let k = 0; k < 5; k++) { const mid = (blocked + d) / 2; if (clearAt(mid)) d = mid; else blocked = mid }
            want = d
          }
        }
        const gap = beside - want, push = besideVel + BESIDE_RATE * gap, decay = Math.exp(-BESIDE_RATE * dt)
        beside = clamp(want + (gap + push * dt) * decay, 0, chaseRoom * chaseFar)
        besideVel = beside ? (besideVel - BESIDE_RATE * push * dt) * decay : 0
        if (!want && beside < 0.01) { beside = 0; besideVel = 0 }
      }
      // It never stands in anything, nor with its picture's near edge in it, whatever its springs say: the way back is looked
      // along at points 0.85 of a cell apart, and passes by the corner of a post a cell wide.
      if (curMountMix < 0.99 && !hemmed && !comingIn) {
        const way = () => Math.max(0, chaseRoom - beside / chaseFar), from = beside
        while (way() > 0 && !eyeClear(deps.stands, ...along(way()))) beside += 0.25
        if (beside !== from) besideVel = 0
      }
      const chasePos = along(Math.max(0, chaseRoom - beside / chaseFar))

      // Resolve dynamic occluders behind the car (stopped traffic, buses, fallen lamp posts, #2590):
      // smoothly elevate over low/mid blockers when overhead static space is clear, or pull in ahead
      // of tall blockers / under low ceilings without snapping.
      if (deps.occluders && curMountMix < 0.99) {
        dynCarTarget[0] = at[0]
        dynCarTarget[1] = at[1] + size[1] * 0.12
        dynCarTarget[2] = at[2]
        dynOccCount = deps.occluders(
          (headPos[0] + chasePos[0]) * 0.5,
          (headPos[1] + chasePos[1]) * 0.5,
          (headPos[2] + chasePos[2]) * 0.5,
          Math.max(120, chaseFar * 0.65 + 75),
          dynOccs,
        )
        evalDynSight(dynCarTarget, headPos, chasePos, dynSight)
        let wantLift = 0, wantRoom = 1
        if (dynSight.blocked) {
          let foundLift = 0
          dynCandPos[0] = chasePos[0]
          dynCandPos[2] = chasePos[2]
          for (let lift = 4; lift <= DYN_MAX_LIFT; lift += 4) {
            dynCandPos[1] = chasePos[1] + lift
            evalDynSight(dynCarTarget, headPos, dynCandPos, dynCandSight)
            if (dynCandSight.blocked) continue
            dynLiftOff[0] = dynCandPos[0] - headPos[0]
            dynLiftOff[1] = dynCandPos[1] - headPos[1]
            dynLiftOff[2] = dynCandPos[2] - headPos[2]
            if (clearWay(deps.stands, headPos, dynLiftOff) >= 0.96 && spotClear(dynCandPos[0], dynCandPos[1], dynCandPos[2])) {
              foundLift = lift
              break
            }
          }
          if (foundLift > 0) {
            wantLift = foundLift
            wantRoom = 1
          } else {
            wantRoom = clamp(dynSight.clear, DYN_MIN_ROOM, 1)
            wantLift = 0
            // If a close blocker still overlaps even at DYN_MIN_ROOM, try lifting at the pulled-in position too.
            dynCandPos[0] = headPos[0] + (chasePos[0] - headPos[0]) * wantRoom
            dynCandPos[1] = headPos[1] + (chasePos[1] - headPos[1]) * wantRoom
            dynCandPos[2] = headPos[2] + (chasePos[2] - headPos[2]) * wantRoom
            evalDynSight(dynCarTarget, headPos, dynCandPos, dynCandSight)
            if (dynCandSight.blocked) {
              for (let lift = 4; lift <= DYN_MAX_LIFT; lift += 4) {
                dynCandPos[1] = headPos[1] + (chasePos[1] - headPos[1]) * wantRoom + lift
                evalDynSight(dynCarTarget, headPos, dynCandPos, dynCandSight)
                if (dynCandSight.blocked) continue
                dynLiftOff[0] = dynCandPos[0] - headPos[0]
                dynLiftOff[1] = dynCandPos[1] - headPos[1]
                dynLiftOff[2] = dynCandPos[2] - headPos[2]
                if (clearWay(deps.stands, headPos, dynLiftOff) >= 0.96 && spotClear(dynCandPos[0], dynCandPos[1], dynCandPos[2])) {
                  wantLift = lift
                  break
                }
              }
            }
          }
          dynHold = DYN_HOLD
          dynHoldLift = wantLift
          dynHoldRoom = wantRoom
        } else if (dynHold > 0) {
          dynHold = Math.max(0, dynHold - dt)
          wantLift = dynHoldLift
          wantRoom = dynHoldRoom
        }
        if (wantLift !== dynLift || dynLiftVel !== 0) {
          const w = wantLift > dynLift ? (reducedMotion ? DYN_LIFT_IN_CALM : DYN_LIFT_IN) : DYN_OUT
          const gap = dynLift - wantLift, push = dynLiftVel + w * gap, decay = Math.exp(-w * dt)
          dynLift = Math.max(0, wantLift + (gap + push * dt) * decay)
          dynLiftVel = (dynLiftVel - w * push * dt) * decay
          if (wantLift === 0 && dynLift < 0.01 && Math.abs(dynLiftVel) < 0.05) { dynLift = 0; dynLiftVel = 0 }
        }
        if (wantRoom !== dynRoom || dynRoomVel !== 0) {
          const w = wantRoom < dynRoom ? (reducedMotion ? DYN_PULL_IN_CALM : DYN_PULL_IN) : DYN_OUT
          const gap = dynRoom - wantRoom, push = dynRoomVel + w * gap, decay = Math.exp(-w * dt)
          dynRoom = clamp(wantRoom + (gap + push * dt) * decay, DYN_MIN_ROOM, 1)
          dynRoomVel = (dynRoomVel - w * push * dt) * decay
          if (wantRoom === 1 && 1 - dynRoom < 0.001 && Math.abs(dynRoomVel) < 0.01) { dynRoom = 1; dynRoomVel = 0 }
        }
        const dynWeight = 1 - curMountMix
        const effDynRoom = 1 - (1 - dynRoom) * dynWeight
        let appliedLift = dynLift * dynWeight
        if (effDynRoom < 0.9999 || appliedLift > 0.01) {
          const bx = headPos[0] + (chasePos[0] - headPos[0]) * effDynRoom
          const by = headPos[1] + (chasePos[1] - headPos[1]) * effDynRoom
          const bz = headPos[2] + (chasePos[2] - headPos[2]) * effDynRoom
          if (appliedLift > 0.01) {
            dynLiftOff[0] = bx - headPos[0]; dynLiftOff[1] = by + appliedLift - headPos[1]; dynLiftOff[2] = bz - headPos[2]
            if (clearWay(deps.stands, headPos, dynLiftOff) < 0.96 || !spotClear(bx, by + appliedLift, bz)) {
              let lo = 0, hi = appliedLift
              for (let k = 0; k < 6; k++) {
                const mid = (lo + hi) * 0.5
                dynLiftOff[1] = by + mid - headPos[1]
                if (clearWay(deps.stands, headPos, dynLiftOff) >= 0.96 && spotClear(bx, by + mid, bz)) lo = mid
                else hi = mid
              }
              appliedLift = lo
              if (dynLift > lo) { dynLift = lo; dynLiftVel = Math.min(0, dynLiftVel) }
            }
          }
          chasePos[0] = bx
          chasePos[1] = by + appliedLift
          chasePos[2] = bz
          if (appliedLift > 0.01) {
            const horizD = Math.max(8, Math.hypot(bx - headPos[0], bz - headPos[2]))
            const pitchShift = Math.atan2(headPos[1] - (by + appliedLift), horizD) - Math.atan2(headPos[1] - by, horizD)
            finalPitch = clamp(finalPitch + pitchShift, -1.2, 0.85)
            deps.pose.pitch = finalPitch
          }
        }
      } else if (dynLift !== 0 || dynRoom !== 1) {
        resetDynOcc()
      }

      // (The shake turns the view, and the eye behind the car turns round it.)
      shaken = shakeNow * backM * chaseRoom * dynRoom * (1 - curMountMix)

      // Compute exact car-mounted 3D position for hood / bumper (and their clean rear-facing look-back anchors).
      let finalPos = chasePos
      /** Where the eye was going, and how much of the way back to `exitFromPos` is in what is drawn. */
      let blendTo: [number, number, number] | null = null
      if (curMountMix > 0.005) {
        const isHood = mode === 'hood', back = lookBackBlend > 0.5
        const fwdF = back ? (isHood ? -0.34 : -0.55) : (isHood ? 0.22 : 0.55)
        const upF = back ? (isHood ? 0.88 : 0.40) : (isHood ? 0.74 : 0.30)
        // Hood to bumper glides down the nose with the mode blend; looking back or coming from a chase it is set at once.
        if (back !== mountedBack || curMountMix < 0.995) { mountFrom = [fwdF, upF]; mountTo = [fwdF, upF]; mountGlide = 1; mountedBack = back }
        else if (fwdF !== mountTo[0] || upF !== mountTo[1]) { mountFrom = mountAt(); mountTo = [fwdF, upF]; mountGlide = 0 }
        mountGlide = reducedMotion ? 1 : Math.min(1, mountGlide + dt / MOUNT_GLIDE)
        const [mountFwd, mountUp] = mountAt()
        const local = localPoint(visualBox, frontAxis, mountFwd, mountUp, 0)
        const mounted = ctx.place(local)
        if (mounted) {
          const mountSurf = deps.ground(mounted[0] / M, mounted[2] / M) * M
          const minGround = mountSurf > at[1] + 25 ? -1e9 : mountSurf + 3.2
          const mx = mounted[0], my = Math.max(mounted[1], minGround), mz = mounted[2]
          if (curMountMix >= 0.995) {
            finalPos = [mx, my, mz]
          } else {
            // Smooth arc over the roofline during the ~0.25s mode transition.
            const t = curMountMix
            const arcY = Math.sin(t * Math.PI) * (visTall * 0.48)
            finalPos = [
              chasePos[0] + (mx - chasePos[0]) * t,
              chasePos[1] + (my - chasePos[1]) * t + arcY,
              chasePos[2] + (mz - chasePos[2]) * t,
            ]
          }
        }
      }

      // Smooth ~0.25s exit blend when cycling out of cinema into close chase.
      if (exitTransition > 0.005 && exitFromPos && !reducedMotion) {
        exitTransition *= Math.exp(-dt / MODE_TAU)
        const w = exitTransition
        shaken = shaken * (1 - w) + exitFromShake * w
        blendTo = finalPos
        finalPos = [
          finalPos[0] + (exitFromPos[0] - finalPos[0]) * w,
          finalPos[1] + (exitFromPos[1] - finalPos[1]) * w,
          finalPos[2] + (exitFromPos[2] - finalPos[2]) * w,
        ]
        finalYaw = wrap(finalYaw + wrap(exitFromYaw - finalYaw) * w)
        finalPitch = finalPitch + (exitFromPitch - finalPitch) * w
        deps.pose.yaw = finalYaw
        deps.pose.pitch = finalPitch
      } else {
        exitTransition = 0
      }

      const unclipped = finalPos
      if (curMountMix < 0.99 && (hemmed || comingIn)) {
        // (The way back says nothing here. The chase eye's own place is in the clear; a blend towards it may not be.)
        for (let k = 7; k >= 0 && !spotClear(finalPos[0], finalPos[1], finalPos[2]); k--) {
          finalPos = [chasePos[0] + (unclipped[0] - chasePos[0]) * k / 8, chasePos[1] + (unclipped[1] - chasePos[1]) * k / 8, chasePos[2] + (unclipped[2] - chasePos[2]) * k / 8]
        }
      } else if (curMountMix < 0.99 && finalPos !== chasePos) {
        // (A blend's way there can pass through a wall. The chase eye's own place is clear of them already.)
        const segX = finalPos[0] - headPos[0], segY = finalPos[1] - headPos[1], segZ = finalPos[2] - headPos[2]
        const blendClear = clearWay(deps.stands, headPos, [segX, segY, segZ])
        if (blendClear < 1) {
          finalPos = [
            headPos[0] + segX * blendClear,
            headPos[1] + segY * blendClear,
            headPos[2] + segZ * blendClear,
          ]
        }
        // (That way is looked along as a line. The picture's near edge is kept out as well: nearer to the chase eye's own place, which is.)
        if (!eyeClear(deps.stands, ...finalPos)) {
          const cut = finalPos
          let k = 15
          do finalPos = [chasePos[0] + (cut[0] - chasePos[0]) * k / 16, chasePos[1] + (cut[1] - chasePos[1]) * k / 16, chasePos[2] + (cut[2] - chasePos[2]) * k / 16]
          while (--k >= 0 && !eyeClear(deps.stands, ...finalPos))
        }
      }

      // What a wall takes off the glide in stays off: kept, it sprang back out as the wall went by.
      if (blendTo && exitFromPos && finalPos !== unclipped) {
        if (exitTransition < 0.05) exitTransition = 0
        else for (let a = 0; a < 3; a++) exitFromPos[a] = blendTo[a] + (finalPos[a] - blendTo[a]) / exitTransition
      }

      // The glide over a change of what it looks back from, as far as it stays in the clear: from the height the eye had, up to what
      // stands in the way and no further, and what that takes off it stays off. Halved until nothing stood two cells from the eye, and
      // whole again a frame later, it dropped the eye 0.3 m and put it back as a car backed up over something at 4 km/h (#1924).
      const glides = (1 - chaseRoom) * (1 - curMountMix), want = headLeft * glides
      let glide = want
      if (want) {
        const clear = (g: number) => eyeClear(deps.stands, finalPos[0], finalPos[1] + g, finalPos[2])
        /** From a glide that is clear towards `to`, as far as it goes: a quarter of a cell at a time, and then to a hair. */
        const towards = (from: number, to: number): number => {
          const way = Math.sign(to - from) * 0.25
          let g = from
          while (Math.abs(to - g) > 0.25 && clear(g + way)) g += way
          if (Math.abs(to - g) <= 0.25 && clear(to)) return to
          let blocked = Math.abs(to - g) <= 0.25 ? to : g + way
          for (let k = 0; k < 4; k++) { const mid = (blocked + g) / 2; if (clear(mid)) g = mid; else blocked = mid }
          return g
        }
        if (!clear(want)) {
          const way = Math.sign(want) * 0.25
          let g = want
          while (g * way > 0 && !clear(g)) g -= way
          glide = g * way > 0 ? towards(g, want) : 0
        }
        if (eyeUp !== null) {
          // That can be past something the eye was on this side of: over a thin lintel it was under, 0.3 m in a frame. Where that is a hop,
          // whichever is nearer to where the eye was going, there or on its own side of it.
          const had = eyeUp + at[1] - finalPos[1], goes = had + eyeUpVel * dt, side = want < had ? -1 : 1
          let held: number | null = null
          for (let d = 0; d <= 2 && held === null; d += 0.25) for (const way of d ? [side, -side] : [side]) if (held === null && clear(had + way * d)) held = d ? towards(had + way * d, had) : had
          if (held !== null && Math.abs(glide - goes) > GLIDE_HOP && Math.abs(held - want) <= 2 * GLIDE_HOLD) {
            held = towards(held, want)
            if (Math.abs(held - want) <= GLIDE_HOLD && Math.abs(held - goes) < Math.abs(glide - goes)) glide = held
          }
        }
        // When the glide is descending onto a ledge, bleed off its speed in the last two cells.
        // Otherwise it stops dead against the lip, a visible hitch on a long frame (#1924).
        if (glide === want && want > 0 && eyeUp !== null && !clear(want - 2)) {
          const had = eyeUp + at[1] - finalPos[1]
          const edge = towards(want, want - 2)
          if (had > want && clear(had)) glide = towards(want, want + (had - want) * (1 - (want - edge) / 2))
        }
        if (glide !== want) {
          headLeft = glide / glides
          // (No faster than it settles from there without passing it.)
          headVel = clamp(headVel, -HEAD_GLIDE * Math.abs(headLeft), HEAD_GLIDE * Math.abs(headLeft))
        }
      }
      const up = finalPos[1] + glide - at[1]
      eyeUpVel = eyeUp !== null && dt > 0 ? (up - eyeUp) / dt : 0
      eyeUp = up
      putEye(finalPos[0], finalPos[1] + glide, finalPos[2], ctx)
    },
  }
}
