// Vehicle-agnostic wheel buckling, suspension collapse, asphalt scrape sparks &
// detached rolling GLB wheel binding for sculpted glTF 2.0 cars (#2187).
// Strictly zero DOM/WebGPU dependencies and zero circular imports from `sculpted-car-rig.ts`
// or `sculpted-car-runtime.ts` so Node tests, workers, and browser renderers share one owner.
import {
  SCULPTED_BONE,
  SCULPTED_BONE_COUNT,
  type SculptedPartRange,
  type SculptedRigBone,
} from './sculpted-car-decode.ts'
import type { Vec3 } from './sculpted-car-manifest.ts'
import { SCULPTED_WHEELS } from './vehicle-damage-map.ts'

/** Number of canonical vehicle wheel corners (`0: FL, 1: FR, 2: RL, 3: RR`). */
export const WHEEL_CORNER_COUNT = 4

/** Wheel health threshold at or above which buckling, wobble, collapse, and sparks take an exact zero fast path. */
export const WHEEL_BUCKLE_HEALTH_THRESHOLD = 0.85

/** Nonlinear damage curve exponent applied past `WHEEL_BUCKLE_HEALTH_THRESHOLD`. */
export const WHEEL_DAMAGE_EXPONENT = 1.4

/** Maximum combined camber + wobble tilt (radians, ~14.9 deg) capped safely to avoid clipping through fenders. */
export const WHEEL_MAX_TOTAL_TILT_RAD = 0.26

/** Maximum steady inward-top camber buckle (radians, ~11.5 deg) for an attached wheel (`camber + wobble <= 0.26`). */
export const WHEEL_MAX_CAMBER_RAD = 0.20

/** Maximum eccentric spin wobble amplitude (radians, ~3.4 deg) on a bent attached rim (`camber + wobble <= 0.26`). */
export const WHEEL_MAX_WOBBLE_RAD = 0.06

/** Collapsed hub/knuckle camber tilt (radians, ~17.2 deg) after `*_Roll` detaches from the corner. */
export const WHEEL_DETACHED_HUB_CAMBER_RAD = 0.30

/** Maximum front wheel bent tie-rod toe-in (radians, ~9.2 deg). */
export const WHEEL_MAX_FRONT_TOE_RAD = 0.16

/** Maximum rear wheel bent trailing-arm toe-in (radians, ~5.7 deg). */
export const WHEEL_MAX_REAR_TOE_RAD = 0.10

/** Maximum suspension collapse sag (authored meters) while the wheel remains attached (for chassis droop / Wave 3.5 tire squash). */
export const WHEEL_MAX_COLLAPSE_M = 0.065

/** Vertical hub/knuckle collapse drop (authored meters) when the wheel detaches and the car rides on the bare hub. */
export const WHEEL_DETACHED_COLLAPSE_M = 0.11

/** Safety floor (authored meters above tyre-bottom plane `y = 0`) preventing collapsed hubs from plunging underground. */
export const WHEEL_MIN_HUB_HEIGHT_M = 0.12

/** Minimum vehicle ground speed (m/s, ~5.4 km/h) required to emit asphalt scrape sparks. */
export const WHEEL_SPARK_MIN_SPEED_MPS = 1.5

/** Ground speed (m/s, ~79.2 km/h) at which asphalt scrape spark intensity reaches saturation. */
export const WHEEL_SPARK_FULL_SPEED_MPS = 22.0

/** Wheel health threshold below which a severely collapsed/bent attached rim approaches asphalt and emits sparks. */
export const WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD = 0.50

/** Peak spark emission rate (sparks/s) for a severely collapsed attached rim scraping pavement at full speed. */
export const WHEEL_SPARK_ATTACHED_MAX_RATE = 48

/** Peak spark emission rate (sparks/s) for a bare detached hub/rotor grinding pavement at full speed. */
export const WHEEL_SPARK_DETACHED_MAX_RATE = 96

/** Default world-space proximity cap (10 cm cells = 2.4 m) for matching a newly spawned detached wheel rigid body. */
export const DETACHED_WHEEL_DEFAULT_MATCH_CELLS = 24

/** Default sync-call window after a corner's detached bit first appears before auto-retiring an unmatched corner. */
export const DETACHED_WHEEL_DEFAULT_MATCH_WINDOW = 4

/** Default pose float offset of the previous-frame 28-bone block (pinned against `SCULPTED_POSE_LAYOUT.PREV_OFFSET`). */
export const SCULPTED_WHEEL_POSE_PREV_OFFSET = SCULPTED_BONE_COUNT * 16

const DEFAULT_WHEEL_RADIUS_M = 0.35
const DETACHED_ROTOR_RADIUS_RATIO = 0.52
const DETACHED_SPARK_TRAIL_M = 0.06
const CORNER_WOBBLE_PHASE_STEP = Math.PI * 0.25
const ZERO_ORIGIN: Vec3 = Object.freeze([0, 0, 0])

// Physical bounding-box envelope (10 cm cells) for a detached wheel from `vehicle.rs` `wheel_local_box`:
// axle half-width = 1 (span 1..4 cells), wheel diameter half = clamp(reach*0.5, 2..5) (span 3..12 cells).
const WHEEL_BOX_MIN_THICK = 1
const WHEEL_BOX_MAX_THICK = 4
const WHEEL_BOX_MIN_DIAM = 3
const WHEEL_BOX_MAX_DIAM = 12
const WHEEL_BOX_MAX_PLANE_ASPECT = 2.0

export type WheelCornerIndex = 0 | 1 | 2 | 3

export type MatBuf = Float32Array | Float64Array

/** Converts engine core velocity in 10 cm world cells/s to m/s. */
export const cellsPerSecToMps = (cellsPerSec: number): number =>
  Number.isFinite(cellsPerSec) ? cellsPerSec * 0.1 : 0

/** Converts vehicle speed in km/h to m/s. */
export const kmhToMps = (kmh: number): number =>
  Number.isFinite(kmh) ? kmh / 3.6 : 0

export interface WheelDamageKinematicsInput {
  /** Canonical sculpted corner index (`0: FL, 1: FR, 2: RL, 3: RR`). */
  readonly cornerIdx: number
  /** Corner wheel health in `[0, 1]` (`>= 0.85` intact fast path; `0` failed/detached). */
  readonly wheelHealth: number
  /** Explicit detached flag for this corner (ORed with `detachedWheels` bitmask). */
  readonly detached?: boolean
  /** 4-bit canonical sculpted detached-wheel corner bitmask (`bit 0: FL .. bit 3: RR`). */
  readonly detachedWheels?: number
  /** Current wheel spin roll angle in radians. */
  readonly rollRad?: number
  /** Vehicle ground speed in m/s (`>= 0`; signed values use `Math.abs`). */
  readonly speedMps?: number
  /** Whether the corner is grounded on road/terrain (default `true`; `false` suppresses asphalt sparks). */
  readonly grounded?: boolean
  /** Optional corner knuckle pivot `[x, y, z]` in authored GLB meters (`fixedBone.pivot`). */
  readonly pivot?: Vec3 | null
  /** Optional wheel outer radius in authored meters (defaults to `pivot[1]` when `pivot` is supplied, else `0.35`). */
  readonly wheelRadiusM?: number
}

export interface MutableWheelDamageKinematics {
  cornerIdx: WheelCornerIndex
  /** True whenever any buckling, wobble, collapse, detachment, or spark state is active. */
  active: boolean
  /** True when the corner's `*_Roll` wheel has detached from the hub. */
  detached: boolean
  /** Sanitized corner wheel health in `[0, 1]` (`0` when detached). */
  health: number
  /** Nonlinear damage severity in `[0, 1]` (`0` intact, `((0.85 - health)/0.85)^1.4` attached, `1` detached). */
  severity: number
  /** Steady inward-top camber collapse angle in radians (`>= 0`, `camberRad + wobbleAmpRad <= 0.26` attached). */
  camberRad: number
  /** Bent suspension toe-in angle in radians (`>= 0`). */
  toeRad: number
  /** Peak eccentric spin wobble angle in radians (`>= 0`; `0` when intact or detached). */
  wobbleAmpRad: number
  /** Instantaneous camber/pitch spin wobble component (`wobbleAmpRad * sin(roll + phase)`). */
  wobblePitch: number
  /** Instantaneous toe/yaw spin wobble component (`wobbleAmpRad * cos(roll + phase)`). */
  wobbleYaw: number
  /**
   * Full suspension collapse drop in authored meters (`>= 0`):
   * - Attached (`0 < health < 0.85`): chassis corner sag / Wave 3.5 tire-deflation allowance (`0..WHEEL_MAX_COLLAPSE_M`).
   * - Detached: exposed bare hub/knuckle drop (`WHEEL_DETACHED_COLLAPSE_M`, floored above `WHEEL_MIN_HUB_HEIGHT_M`).
   */
  collapseOffsetM: number
  /**
   * Ground-safe vertical bone drop applied inside `applyWheelBuckleToRigBones` (authored meters, `>= 0`):
   * - Attached: capped strictly by `R * (1 - cos(max(0, camber - wobbleAmp)))` so a tilted tyre never sinks below `y = 0`
   *   even without Wave 3.5 contact-patch squash.
   * - Detached: equals `collapseOffsetM` so the exposed caliper & brake rotor visibly slump toward the pavement.
   */
  hubDropM: number
  /** Deterministic asphalt scrape spark contact anchor `[x, y, z]` in authored GLB meters. */
  sparkAnchorLocal: [number, number, number]
  /** Normalized asphalt scrape intensity in `[0, 1]`. */
  sparkIntensity: number
  /** Asphalt scrape spark emission rate in sparks/s (`0` when stationary, airborne, or intact). */
  sparkRate: number
}

export type WheelDamageKinematics = Readonly<
  Omit<MutableWheelDamageKinematics, 'sparkAnchorLocal'> & {
    readonly sparkAnchorLocal: readonly [number, number, number]
  }
>

export interface WheelRigBoneState {
  /** Suspension vertical travel in authored meters (or in world 10 cm cells when `cellsPerMeter` is provided). */
  readonly susp?: number
  /** Explicit suspension vertical travel in authored meters (overrides `susp` / `cellsPerMeter` when set). */
  readonly suspMeters?: number
  /** World 10 cm cells per authored meter (`sculptedCarFit(manifest).cellsPerMeter`) when `susp` is in cells. */
  readonly cellsPerMeter?: number
  /**
   * Pure steering yaw in radians (positive = turn right). If passing `WheelDebug.steer` (which already
   * includes `wheels.ts` `wheelCrashBend` toe), set `steerIncludesToe: true` so bent toe is not double-counted.
   */
  readonly steer?: number
  /** Set `true` when `steer` already incorporates crash toe (e.g. `WheelDebug.steer`); skips adding `damageKinematics.toeRad`. */
  readonly steerIncludesToe?: boolean
  /** Wheel spin angle in radians (positive = forward roll, matching `WheelDebug.roll`). */
  readonly roll?: number
  /** Whether this corner's wheel is detached (ORed with `damageKinematics.detached`). */
  readonly detached?: boolean
}

export interface WheelSparkSample {
  cornerIdx: WheelCornerIndex
  detached: boolean
  anchorLocal: [number, number, number]
  anchorWorld: [number, number, number]
  intensity: number
  rate: number
}

/** Structural `Piece` contract for detached physical wheel bodies (zero DOM/WebGPU import). */
export interface DetachedWheelPiece {
  readonly born: {
    readonly id: number
    readonly size?: readonly [number, number, number]
  }
  readonly pos: readonly [number, number, number]
  readonly rot: readonly [number, number, number, number]
  meshDrawn?: boolean
}

/** Vehicle-agnostic metadata required to render a detached `*_Roll` GLB sub-mesh at world scale. */
export interface DetachedWheelBindMeta {
  readonly modelId: string
  /** Authored GLB pivot `[x, y, z]` (meters) of `fixedBone` for this corner. */
  readonly pivot: Vec3
  /** World 10 cm cells per authored GLB meter (`sculptedCarFit(manifest).cellsPerMeter`). */
  readonly cellsPerMeter: number
}

/** Contiguous index span matching `SculptedVisibleSpan` for drawing a detached `*_Roll` GLB sub-mesh. */
export interface DetachedWheelVisibleSpan {
  first: number
  count: number
}

/** Live world-space render instance for one detached rolling sculpted GLB wheel (`*_Roll`). */
export interface DetachedWheelRenderInstance {
  readonly carId: number
  readonly cornerIdx: WheelCornerIndex
  readonly bodyId: number
  readonly modelId: string
  /** Frozen 28-bone `*_Roll` index (`4, 6, 8, 10`) carrying tire + forged rim + lettering geometry. */
  readonly rollBone: number
  /** Semantic `SCULPTED_PART_ID` for this corner's tire (`24..27`). */
  readonly tirePartId: number
  /** Semantic `SCULPTED_PART_ID` for this corner's forged rim/wheel (`28..31`). */
  readonly wheelPartId: number
  /** 32-bit sculpted `partMask` with bits set for `TIRE_<C> | WHEEL_<C>` (use `detachedWheelVisiblePartRanges*` to exclude `HUB_*` >= 32). */
  readonly partMask: number
  /** Authored GLB corner pivot `[x, y, z]` in meters. */
  readonly pivot: readonly [number, number, number]
  /** World 10 cm cells per authored meter (`10 * fit`). */
  readonly cellsPerMeter: number
  /** Live column-major 4x4 matrix mapping `*_Roll` GLB meters into origin-relative world 10 cm cells. */
  readonly matrix: Float32Array
  /** Previous-frame column-major 4x4 matrix shifted into current `origin` for TAA motion vectors. */
  readonly prevMatrix: Float32Array
  /** True once `prevMatrix` holds a valid previous-frame pose. */
  hasPrev: boolean
  /** Bound physical rigid-body piece (updated automatically if recreated under the same `bodyId`, `meshDrawn === true` while active). */
  readonly piece: DetachedWheelPiece
}

export interface DetachedWheelTrackerOptions {
  /** Number of `syncCarDetachedWheels` calls an unbound detached corner searches before auto-retiring (default `4`). */
  readonly matchWindowSyncs?: number
}

function isValidCornerIdx(idx: number): idx is WheelCornerIndex {
  return idx === 0 || idx === 1 || idx === 2 || idx === 3
}

function clampHealth(v: number): number {
  if (!Number.isFinite(v)) return 1
  if (v <= 0) return 0
  if (v >= 1) return 1
  return v
}

function finiteOr(v: number | undefined, fallback: number): number {
  return v !== undefined && Number.isFinite(v) ? v : fallback
}

function clamp01(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0
  return v >= 1 ? 1 : v
}

function isFiniteVec3(v: Vec3 | null | undefined): v is Vec3 {
  return Boolean(v && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]))
}

/**
 * Checks whether a physical rigid body's coarse 10 cm `born.size` fits a detached wheel spawned by
 * `engine/core` (`living/vehicle.rs` `wheel_local_box`), rejecting whole cars, long bumpers, wide
 * hoods, and tiny rubble lumps.
 */
export function isWheelSizedPiece(piece: Pick<DetachedWheelPiece, 'born'> | null | undefined): boolean {
  const s = piece?.born?.size
  if (!s || s.length < 3) return false
  let a = s[0]
  let b = s[1]
  let c = s[2]
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) return false
  if (a <= 0 || b <= 0 || c <= 0) return false
  // 3-element sorting network (zero allocations): a <= b <= c
  if (a > b) { const t = a; a = b; b = t }
  if (b > c) { const t = b; b = c; c = t }
  if (a > b) { const t = a; a = b; b = t }
  if (a < WHEEL_BOX_MIN_THICK || a > WHEEL_BOX_MAX_THICK) return false
  if (b < WHEEL_BOX_MIN_DIAM || b > WHEEL_BOX_MAX_DIAM) return false
  if (c < WHEEL_BOX_MIN_DIAM || c > WHEEL_BOX_MAX_DIAM) return false
  return c <= b * WHEEL_BOX_MAX_PLANE_ASPECT
}

/**
 * Coalesces contiguous `batch.partRanges` index spans belonging strictly to one detached corner's
 * `*_Roll` sub-mesh (`TIRE_<C>` and `WHEEL_<C>` only), explicitly excluding non-detachable
 * `HUB_*` calipers/rotors (`partId >= 32`), body panels, and all other corners.
 * Reuses pooled `out[i]` slots without shrinking `out` and returns the active span count (true zero
 * steady-state allocations).
 */
export function detachedWheelVisiblePartRangesInto(
  ranges: readonly Pick<SculptedPartRange, 'partId' | 'first' | 'count'>[],
  cornerIdx: number,
  out: DetachedWheelVisibleSpan[],
): number {
  if (!isValidCornerIdx(cornerIdx)) return 0
  const spec = SCULPTED_WHEELS[cornerIdx]
  const tireId = spec.tirePartId
  const wheelId = spec.wheelPartId
  let count = 0
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]
    if (r.count <= 0) continue
    if (r.partId !== tireId && r.partId !== wheelId) continue
    if (count > 0) {
      const prev = out[count - 1]
      if (prev.first + prev.count === r.first) {
        prev.count += r.count
        continue
      }
    }
    let slot = out[count]
    if (!slot) {
      slot = { first: r.first, count: r.count }
      out[count] = slot
    } else {
      slot.first = r.first
      slot.count = r.count
    }
    count++
  }
  return count
}

/**
 * Convenience wrapper around `detachedWheelVisiblePartRangesInto` returning an exact-length span array.
 * For strict zero-allocation hot loops across frames, prefer `detachedWheelVisiblePartRangesInto`.
 */
export function detachedWheelVisiblePartRanges(
  ranges: readonly Pick<SculptedPartRange, 'partId' | 'first' | 'count'>[],
  cornerIdx: number,
  out: DetachedWheelVisibleSpan[] = [],
): DetachedWheelVisibleSpan[] {
  const n = detachedWheelVisiblePartRangesInto(ranges, cornerIdx, out)
  out.length = n
  return out
}

/** Allocates a reusable `MutableWheelDamageKinematics` scratch record for zero-allocation hot paths. */
export function createWheelDamageKinematics(cornerIdx: WheelCornerIndex = 0): MutableWheelDamageKinematics {
  return {
    cornerIdx,
    active: false,
    detached: false,
    health: 1,
    severity: 0,
    camberRad: 0,
    toeRad: 0,
    wobbleAmpRad: 0,
    wobblePitch: 0,
    wobbleYaw: 0,
    collapseOffsetM: 0,
    hubDropM: 0,
    sparkAnchorLocal: [0, 0, 0],
    sparkIntensity: 0,
    sparkRate: 0,
  }
}

/**
 * Remaps authoritative `vehicle.rs` `wheel_health[0..3]` (indexed by `motor.feet`, which may be
 * front-first or rear-first) into canonical sculpted corner order `[FL, FR, RL, RR]`, zero allocations.
 * Matches `detachedWheelCornersFromFeet` in `vehicle-damage-map.ts`.
 */
export function wheelHealthByCornerFromFeet(
  out: [number, number, number, number],
  wheelHealthFeet: ArrayLike<number> | null | undefined,
  feet: readonly { readonly at: readonly [number, number, number] }[] | undefined,
  front = 0,
): [number, number, number, number] {
  out[0] = 1
  out[1] = 1
  out[2] = 1
  out[3] = 1
  if (!wheelHealthFeet || wheelHealthFeet.length === 0) return out
  if (!feet || feet.length < 4) {
    for (let i = 0; i < 4; i++) {
      out[i] = i < wheelHealthFeet.length ? clampHealth(wheelHealthFeet[i]) : 1
    }
    return out
  }
  const f = front & 3
  let minAlong = Infinity
  let maxAlong = -Infinity
  let minRight = Infinity
  let maxRight = -Infinity
  for (let i = 0; i < 4; i++) {
    const p = feet[i].at
    const along = f === 0 ? p[0] : f === 1 ? -p[0] : f === 2 ? p[2] : -p[2]
    const right = f === 0 ? p[2] : f === 1 ? -p[2] : f === 2 ? -p[0] : p[0]
    if (along < minAlong) minAlong = along
    if (along > maxAlong) maxAlong = along
    if (right < minRight) minRight = right
    if (right > maxRight) maxRight = right
  }
  const midAlong = (minAlong + maxAlong) * 0.5
  const midRight = (minRight + maxRight) * 0.5
  for (let i = 0; i < 4; i++) {
    const p = feet[i].at
    const along = f === 0 ? p[0] : f === 1 ? -p[0] : f === 2 ? p[2] : -p[2]
    const right = f === 0 ? p[2] : f === 1 ? -p[2] : f === 2 ? -p[0] : p[0]
    const corner = (along >= midAlong ? 0 : 2) + (right >= midRight ? 1 : 0)
    out[corner] = i < wheelHealthFeet.length ? clampHealth(wheelHealthFeet[i]) : 1
  }
  return out
}

/**
 * Evaluates progressive wheel buckling, eccentric spin wobble, suspension collapse drop, and
 * deterministic asphalt scrape spark anchor/rate into caller-owned `out` with zero allocations.
 *
 * - `wheelHealth >= 0.85` (and not detached): exact zero-deformation fast path.
 * - `0 < wheelHealth < 0.85`: progressive `((0.85 - health) / 0.85)^1.4` camber, toe, eccentric
 *   wobble (`camber + wobbleAmp <= WHEEL_MAX_TOTAL_TILT_RAD = 0.26 rad`), suspension collapse sag
 *   (`collapseOffsetM`) paired with ground-safe bone drop (`hubDropM`), and rim-scrape sparks below
 *   `0.50` health at moving speed.
 * - `detached` (or `wheelHealth <= 0`): bare collapsed hub/knuckle camber + toe + drop, zero wheel
 *   wobble (the `*_Roll` tire+rim is detached), and strong hub/rotor asphalt scrape sparks at speed.
 */
export function computeWheelDamageKinematicsInto(
  out: MutableWheelDamageKinematics,
  input: WheelDamageKinematicsInput,
): WheelDamageKinematics {
  const corner: WheelCornerIndex = isValidCornerIdx(input.cornerIdx) ? input.cornerIdx : 0
  const detachedMask = (input.detachedWheels ?? 0) & 0x0f
  const rawHealth = clampHealth(input.wheelHealth)
  const detached = Boolean(input.detached) || ((detachedMask & (1 << corner)) !== 0) || rawHealth <= 0

  out.cornerIdx = corner

  // Exact zero-deformation fast path for intact wheels.
  if (!detached && rawHealth >= WHEEL_BUCKLE_HEALTH_THRESHOLD) {
    out.active = false
    out.detached = false
    out.health = rawHealth
    out.severity = 0
    out.camberRad = 0
    out.toeRad = 0
    out.wobbleAmpRad = 0
    out.wobblePitch = 0
    out.wobbleYaw = 0
    out.collapseOffsetM = 0
    out.hubDropM = 0
    out.sparkAnchorLocal[0] = 0
    out.sparkAnchorLocal[1] = 0
    out.sparkAnchorLocal[2] = 0
    out.sparkIntensity = 0
    out.sparkRate = 0
    return out
  }

  const isFront = corner < 2
  const sideSign = (corner & 1) === 1 ? 1 : -1
  const maxToe = isFront ? WHEEL_MAX_FRONT_TOE_RAD : WHEEL_MAX_REAR_TOE_RAD
  const roll = finiteOr(input.rollRad, 0)
  const absSpeed = Math.abs(finiteOr(input.speedMps, 0))
  const grounded = input.grounded !== false
  const pivot = isFiniteVec3(input.pivot) ? input.pivot : null
  const pivotY = pivot ? Math.max(0, pivot[1]) : DEFAULT_WHEEL_RADIUS_M
  const wheelRadius =
    input.wheelRadiusM !== undefined && Number.isFinite(input.wheelRadiusM) && input.wheelRadiusM > 0
      ? input.wheelRadiusM
      : Math.max(0.18, pivotY)
  const maxSafeDrop = Math.max(0, pivotY - WHEEL_MIN_HUB_HEIGHT_M)

  out.active = true
  out.detached = detached
  out.health = detached ? 0 : rawHealth

  let severity: number
  let camberRad: number
  let toeRad: number
  let wobbleAmpRad: number
  let wobblePitch: number
  let wobbleYaw: number
  let collapseOffsetM: number
  let hubDropM: number

  if (detached) {
    severity = 1
    camberRad = WHEEL_DETACHED_HUB_CAMBER_RAD
    toeRad = maxToe
    wobbleAmpRad = 0
    wobblePitch = 0
    wobbleYaw = 0
    collapseOffsetM = Math.min(WHEEL_DETACHED_COLLAPSE_M, maxSafeDrop)
    hubDropM = collapseOffsetM
  } else {
    const normalizedDamage = clamp01((WHEEL_BUCKLE_HEALTH_THRESHOLD - rawHealth) / WHEEL_BUCKLE_HEALTH_THRESHOLD)
    severity = Math.pow(normalizedDamage, WHEEL_DAMAGE_EXPONENT)
    camberRad = Math.min(WHEEL_MAX_CAMBER_RAD, WHEEL_MAX_CAMBER_RAD * severity)
    toeRad = Math.min(maxToe, maxToe * severity)
    wobbleAmpRad = Math.min(WHEEL_MAX_WOBBLE_RAD, WHEEL_MAX_WOBBLE_RAD * severity)
    const phase = roll + corner * CORNER_WOBBLE_PHASE_STEP
    wobblePitch = wobbleAmpRad * Math.sin(phase)
    wobbleYaw = wobbleAmpRad * Math.cos(phase)
    collapseOffsetM = Math.min(WHEEL_MAX_COLLAPSE_M, maxSafeDrop) * severity
    // Keep attached tilted tyre centerline flush on or above the road plane `y = 0` across every roll angle
    // (the remaining `collapseOffsetM - hubDropM` is available for chassis sag / Wave 3.5 shader tire squash).
    const minEffectiveTilt = Math.max(0, camberRad - wobbleAmpRad)
    const groundClearanceDrop = wheelRadius * (1 - Math.cos(minEffectiveTilt))
    hubDropM = Math.min(collapseOffsetM, groundClearanceDrop)
  }

  out.severity = severity
  out.camberRad = camberRad
  out.toeRad = toeRad
  out.wobbleAmpRad = wobbleAmpRad
  out.wobblePitch = wobblePitch
  out.wobbleYaw = wobbleYaw
  out.collapseOffsetM = collapseOffsetM
  out.hubDropM = hubDropM

  // Deterministic asphalt scrape spark anchor & emission intensity/rate.
  let sparkIntensity = 0
  let sparkRate = 0
  if (grounded && absSpeed > WHEEL_SPARK_MIN_SPEED_MPS) {
    const speedFactor = clamp01(
      (absSpeed - WHEEL_SPARK_MIN_SPEED_MPS) / (WHEEL_SPARK_FULL_SPEED_MPS - WHEEL_SPARK_MIN_SPEED_MPS),
    )
    if (detached) {
      // Exposed hub/brake rotor sliding directly on asphalt.
      sparkIntensity = clamp01(0.35 + 0.65 * speedFactor) * Math.min(1, speedFactor * 4)
      sparkRate = sparkIntensity * WHEEL_SPARK_DETACHED_MAX_RATE
    } else if (rawHealth < WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD) {
      // Severely collapsed/bent wheel: shredded sidewall drops rim lip toward asphalt, pulsing with rim wobble.
      const rimFactor = clamp01(
        (WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD - rawHealth) / WHEEL_SPARK_ATTACHED_HEALTH_THRESHOLD,
      )
      const phase = roll + corner * CORNER_WOBBLE_PHASE_STEP
      const wobblePulse = 0.70 + 0.30 * Math.abs(Math.sin(phase))
      sparkIntensity = clamp01(Math.pow(rimFactor, 1.2) * speedFactor * wobblePulse)
      sparkRate = sparkIntensity * WHEEL_SPARK_ATTACHED_MAX_RATE
    }
  }

  out.sparkIntensity = sparkIntensity
  out.sparkRate = sparkRate

  if (sparkRate > 0) {
    const px = pivot ? pivot[0] : 0
    const py = pivot ? pivot[1] : wheelRadius
    const pz = pivot ? pivot[2] : 0
    if (detached) {
      const rotorR = wheelRadius * DETACHED_ROTOR_RADIUS_RATIO
      out.sparkAnchorLocal[0] = px - DETACHED_SPARK_TRAIL_M
      out.sparkAnchorLocal[1] = Math.max(0.01, py - hubDropM - rotorR * Math.cos(camberRad))
      out.sparkAnchorLocal[2] = pz + sideSign * Math.sin(camberRad) * rotorR
    } else {
      out.sparkAnchorLocal[0] = px
      out.sparkAnchorLocal[1] = Math.max(0.01, py - hubDropM - wheelRadius * Math.cos(camberRad))
      out.sparkAnchorLocal[2] = pz + sideSign * Math.sin(camberRad) * wheelRadius
    }
  } else {
    out.sparkAnchorLocal[0] = 0
    out.sparkAnchorLocal[1] = 0
    out.sparkAnchorLocal[2] = 0
  }

  return out
}

/** Allocates and returns wheel damage kinematics for one corner. For hot per-frame loops, prefer `computeWheelDamageKinematicsInto`. */
export function computeWheelDamageKinematics(input: WheelDamageKinematicsInput): WheelDamageKinematics {
  return computeWheelDamageKinematicsInto(createWheelDamageKinematics(), input)
}

const allKinematicsInputScratch: {
  cornerIdx: WheelCornerIndex
  wheelHealth: number
  detachedWheels: number
  rollRad: number
  speedMps: number
  grounded: boolean
  pivot: Vec3 | null
} = {
  cornerIdx: 0,
  wheelHealth: 1,
  detachedWheels: 0,
  rollRad: 0,
  speedMps: 0,
  grounded: true,
  pivot: null,
}

/**
 * Evaluates all 4 corners (`FL, FR, RL, RR`) in place into caller-owned `out4` with zero allocations.
 * Returns the 4-bit active damage mask (`bit c = 1` when corner `c` has buckling, collapse, or detachment).
 */
export function computeAllWheelDamageKinematicsInto(
  out4: readonly [
    MutableWheelDamageKinematics,
    MutableWheelDamageKinematics,
    MutableWheelDamageKinematics,
    MutableWheelDamageKinematics,
  ],
  wheelHealth4: ArrayLike<number> | null | undefined,
  detachedWheelsMask: number,
  rolls4: ArrayLike<number> | null | undefined,
  speedMps: number,
  rig?: readonly SculptedRigBone[] | null,
  grounded = true,
): number {
  let activeMask = 0
  const mask = detachedWheelsMask & 0x0f
  for (let c = 0; c < WHEEL_CORNER_COUNT; c++) {
    const corner = c as WheelCornerIndex
    const fixedIdx = SCULPTED_BONE.WHEEL_FL + corner * 2
    const fixedBone = rig?.[fixedIdx]
    allKinematicsInputScratch.cornerIdx = corner
    allKinematicsInputScratch.wheelHealth = wheelHealth4 && c < wheelHealth4.length ? wheelHealth4[c] : 1
    allKinematicsInputScratch.detachedWheels = mask
    allKinematicsInputScratch.rollRad = rolls4 && c < rolls4.length ? rolls4[c] : 0
    allKinematicsInputScratch.speedMps = speedMps
    allKinematicsInputScratch.grounded = grounded
    allKinematicsInputScratch.pivot = fixedBone?.present ? fixedBone.pivot : null
    computeWheelDamageKinematicsInto(out4[c], allKinematicsInputScratch)
    if (out4[c].active) activeMask |= 1 << c
  }
  return activeMask
}

/**
 * Writes `root * T(pivot + [0, lift, 0]) * Ry(yaw) * Rx(camber) * Rz(-roll) * T(-pivot)` directly
 * into `out[at..at+16)`. Matches `sculpted-car-rig.ts` `pivotBoneMatrix` identically when `camber === 0`.
 */
function writeWheelBoneMatrix(
  out: MatBuf,
  at: number,
  root: ArrayLike<number>,
  pivot: Vec3,
  yaw: number,
  camber: number,
  lift: number,
  roll: number,
): void {
  const cy = Math.cos(yaw)
  const sy = Math.sin(yaw)
  const cx = Math.cos(camber)
  const sx = Math.sin(camber)
  const cr = Math.cos(roll)
  const sr = Math.sin(roll)
  const px = pivot[0]
  const py = pivot[1]
  const pz = pivot[2]

  for (let k = 0; k < 3; k++) {
    const a = root[k]
    const b = root[k + 4]
    const d = root[k + 8]
    // Ry(yaw)
    const yx = a * cy - d * sy
    const yy = b
    const yz = a * sy + d * cy
    // * Rx(camber)
    const rx = yx
    const ry = yy * cx + yz * sx
    const rz = -yy * sx + yz * cx
    // * Rz(-roll) (forward spin around local -Z)
    const ux = rx * cr - ry * sr
    const uy = rx * sr + ry * cr
    out[at + k] = ux
    out[at + k + 4] = uy
    out[at + k + 8] = rz
    out[at + k + 12] = root[12 + k] + (a - ux) * px + (b - uy) * py + (d - rz) * pz + b * lift
  }
  out[at + 3] = 0
  out[at + 7] = 0
  out[at + 11] = 0
  out[at + 15] = 1
}

function copyMat16(out: MatBuf, at: number, src: ArrayLike<number>): void {
  for (let i = 0; i < 16; i++) out[at + i] = src[i]
}

/**
 * Writes the 3 corner bones for `cornerIdx` (`0: FL, 1: FR, 2: RL, 3: RR`) into `SCULPTED_POSE_LAYOUT`
 * starting at `baseOffset` with zero allocations:
 * - `fixedBone = 3 + 2 * cornerIdx` (`Wheel_*` caliper/knuckle — tilted/collapsed and kept mounted even when detached!)
 * - `rollBone = fixedBone + 1` (`*_Roll` tire+rim — buckled & wobbling while attached; zeroed cleanly when detached!)
 * - `rotorBone = 16 + cornerIdx` (`*_Rotor` hub-mounted brake rotor — stays visibly mounted & spinning on the
 *   collapsed hub/knuckle when `*_Roll` detaches on W0.2a split assets!).
 */
export function applyWheelBuckleToRigBones(
  out: MatBuf,
  baseOffset: number,
  root: ArrayLike<number>,
  rig: readonly SculptedRigBone[],
  cornerIdx: number,
  wheelState: WheelRigBoneState | null | undefined,
  damageKinematics: WheelDamageKinematics | null | undefined,
): boolean {
  if (!isValidCornerIdx(cornerIdx)) return false
  if (!Number.isInteger(baseOffset) || baseOffset < 0) return false
  const fixedIdx = SCULPTED_BONE.WHEEL_FL + cornerIdx * 2
  const rollIdx = fixedIdx + 1
  const rotorIdx = SCULPTED_BONE.ROTOR_FL + cornerIdx
  if (out.length < baseOffset + (rotorIdx + 1) * 16 || root.length < 16) return false

  const fixedBone = rig[fixedIdx]
  const rotorBone = rig[rotorIdx]
  const hasSeparateRotor = Boolean(rotorBone?.present)

  if (!fixedBone?.present) {
    copyMat16(out, baseOffset + 16 * fixedIdx, root)
    copyMat16(out, baseOffset + 16 * rollIdx, root)
    copyMat16(out, baseOffset + 16 * rotorIdx, root)
    return true
  }

  let suspMeters = 0
  if (wheelState) {
    if (wheelState.suspMeters !== undefined) {
      suspMeters = finiteOr(wheelState.suspMeters, 0)
    } else if (wheelState.cellsPerMeter !== undefined && Number.isFinite(wheelState.cellsPerMeter) && wheelState.cellsPerMeter > 0) {
      suspMeters = finiteOr(wheelState.susp, 0) / wheelState.cellsPerMeter
    } else {
      suspMeters = finiteOr(wheelState.susp, 0)
    }
  }
  const steer = finiteOr(wheelState?.steer, 0)
  const roll = finiteOr(wheelState?.roll, 0)
  const detached = Boolean(wheelState?.detached) || Boolean(damageKinematics?.detached)
  const sideSign = (cornerIdx & 1) === 1 ? 1 : -1
  const maxToe = cornerIdx < 2 ? WHEEL_MAX_FRONT_TOE_RAD : WHEEL_MAX_REAR_TOE_RAD
  const maxSafeDrop = Math.max(0, Math.max(0, fixedBone.pivot[1]) - WHEEL_MIN_HUB_HEIGHT_M)

  const kinDetached = Boolean(damageKinematics?.detached)
  const useDetachedFallback = detached && !kinDetached
  const active = Boolean(damageKinematics?.active) || detached

  const camberRad = useDetachedFallback
    ? WHEEL_DETACHED_HUB_CAMBER_RAD
    : active
      ? finiteOr(damageKinematics?.camberRad, 0)
      : 0
  const rawToeRad = useDetachedFallback
    ? maxToe
    : active
      ? finiteOr(damageKinematics?.toeRad, 0)
      : 0
  const toeRad = wheelState?.steerIncludesToe ? 0 : rawToeRad
  const hubDropM = useDetachedFallback
    ? Math.min(WHEEL_DETACHED_COLLAPSE_M, maxSafeDrop)
    : active
      ? finiteOr(damageKinematics?.hubDropM, 0)
      : 0
  const wobblePitch = active && !detached ? finiteOr(damageKinematics?.wobblePitch, 0) : 0
  const wobbleYaw = active && !detached ? finiteOr(damageKinematics?.wobbleYaw, 0) : 0

  const lift = suspMeters - hubDropM
  const yawFixed = -steer + sideSign * toeRad
  const camberFixed = -sideSign * camberRad

  // 1. Fixed knuckle / brake caliper stays visibly mounted & tilted/collapsed even when detached.
  writeWheelBoneMatrix(out, baseOffset + 16 * fixedIdx, root, fixedBone.pivot, yawFixed, camberFixed, lift, 0)

  // 2. Detachable tire + rim (`*_Roll`) buckles & wobbles while attached, or zeroes out cleanly on detach.
  if (detached) {
    out.fill(0, baseOffset + 16 * rollIdx, baseOffset + 16 * (rollIdx + 1))
  } else {
    writeWheelBoneMatrix(
      out,
      baseOffset + 16 * rollIdx,
      root,
      fixedBone.pivot,
      yawFixed + wobbleYaw,
      camberFixed + wobblePitch,
      lift,
      roll,
    )
  }

  // 3. Hub-mounted brake rotor (`*_Rotor`, bones 16..19) stays visibly mounted on the collapsed knuckle when detached.
  if (detached && !hasSeparateRotor) {
    out.fill(0, baseOffset + 16 * rotorIdx, baseOffset + 16 * (rotorIdx + 1))
  } else {
    writeWheelBoneMatrix(out, baseOffset + 16 * rotorIdx, root, fixedBone.pivot, yawFixed, camberFixed, lift, roll)
  }

  return true
}

/** Transforms a local authored-meter spark anchor through `root` into origin-relative world 10 cm cells (zero allocations). */
export function wheelSparkAnchorWorld(
  out: [number, number, number],
  root: ArrayLike<number>,
  anchorLocal: Vec3,
): [number, number, number] {
  const x = anchorLocal[0]
  const y = anchorLocal[1]
  const z = anchorLocal[2]
  out[0] = root[0] * x + root[4] * y + root[8] * z + root[12]
  out[1] = root[1] * x + root[5] * y + root[9] * z + root[13]
  out[2] = root[2] * x + root[6] * y + root[10] * z + root[14]
  return out
}

const sparkEvalScratch = createWheelDamageKinematics()

/**
 * Evaluates all 4 corners of a vehicle and populates `out[0..count-1]` with active asphalt scrape
 * spark samples (both severely collapsed attached rims and exposed detached hubs sliding on pavement).
 * Leaves `out.length` unshrunk so pooled `WheelSparkSample` slots are never discarded and reallocated
 * across frames (true zero steady-state allocations). Returns the active spark count (`0..4`).
 */
export function collectVehicleWheelSparks(
  out: WheelSparkSample[],
  root: ArrayLike<number>,
  rig: readonly SculptedRigBone[] | null | undefined,
  wheelHealth4: ArrayLike<number> | null | undefined,
  detachedWheelsMask: number,
  rolls4: ArrayLike<number> | null | undefined,
  speedMps: number,
  grounded = true,
): number {
  let count = 0
  const mask = detachedWheelsMask & 0x0f
  for (let c = 0; c < WHEEL_CORNER_COUNT; c++) {
    const corner = c as WheelCornerIndex
    const fixedBone = rig?.[SCULPTED_BONE.WHEEL_FL + corner * 2]
    allKinematicsInputScratch.cornerIdx = corner
    allKinematicsInputScratch.wheelHealth = wheelHealth4 && c < wheelHealth4.length ? wheelHealth4[c] : 1
    allKinematicsInputScratch.detachedWheels = mask
    allKinematicsInputScratch.rollRad = rolls4 && c < rolls4.length ? rolls4[c] : 0
    allKinematicsInputScratch.speedMps = speedMps
    allKinematicsInputScratch.grounded = grounded
    allKinematicsInputScratch.pivot = fixedBone?.present ? fixedBone.pivot : null

    const kin = computeWheelDamageKinematicsInto(sparkEvalScratch, allKinematicsInputScratch)
    if (kin.sparkRate <= 0) continue

    let slot = out[count]
    if (!slot) {
      slot = {
        cornerIdx: corner,
        detached: kin.detached,
        anchorLocal: [0, 0, 0],
        anchorWorld: [0, 0, 0],
        intensity: 0,
        rate: 0,
      }
      out[count] = slot
    }
    slot.cornerIdx = corner
    slot.detached = kin.detached
    slot.anchorLocal[0] = kin.sparkAnchorLocal[0]
    slot.anchorLocal[1] = kin.sparkAnchorLocal[1]
    slot.anchorLocal[2] = kin.sparkAnchorLocal[2]
    wheelSparkAnchorWorld(slot.anchorWorld, root, slot.anchorLocal)
    slot.intensity = kin.sparkIntensity
    slot.rate = kin.sparkRate
    count++
  }
  return count
}

/**
 * Writes a column-major 4x4 world matrix mapping a detached corner's `*_Roll` GLB sub-mesh
 * (authored meters centered around `pivot`) directly onto the physical detached rigid body
 * `(pos, rot)` in origin-relative world 10 cm cells:
 *   `M = T(pos - origin) * R(rot) * S(cellsPerMeter) * T(-pivot)`
 * Zero allocations; normalizes `rot` safely (falling back to identity if degenerate/non-finite).
 */
export function writeDetachedWheelMatrix(
  out: MatBuf,
  at: number,
  pos: Vec3,
  rot: readonly [number, number, number, number],
  pivot: Vec3,
  cellsPerMeter: number,
  origin: Vec3 = ZERO_ORIGIN,
): boolean {
  if (!Number.isInteger(at) || at < 0 || out.length < at + 16) return false
  if (!isFiniteVec3(pos) || !isFiniteVec3(pivot) || !isFiniteVec3(origin)) return false
  const s = Number.isFinite(cellsPerMeter) && cellsPerMeter > 0 ? cellsPerMeter : 10

  let x = rot[0]
  let y = rot[1]
  let z = rot[2]
  let w = rot[3]
  const qLen = Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) && Number.isFinite(w)
    ? Math.hypot(x, y, z, w)
    : 0
  if (qLen > 1e-6) {
    const inv = 1 / qLen
    x *= inv
    y *= inv
    z *= inv
    w *= inv
  } else {
    x = 0
    y = 0
    z = 0
    w = 1
  }

  const xx = x * x
  const yy = y * y
  const zz = z * z
  const xy = x * y
  const xz = x * z
  const yz = y * z
  const wx = w * x
  const wy = w * y
  const wz = w * z

  const m0 = (1 - 2 * (yy + zz)) * s
  const m1 = (2 * (xy + wz)) * s
  const m2 = (2 * (xz - wy)) * s
  const m4 = (2 * (xy - wz)) * s
  const m5 = (1 - 2 * (xx + zz)) * s
  const m6 = (2 * (yz + wx)) * s
  const m8 = (2 * (xz + wy)) * s
  const m9 = (2 * (yz - wx)) * s
  const m10 = (1 - 2 * (xx + yy)) * s

  const px = pivot[0]
  const py = pivot[1]
  const pz = pivot[2]

  out[at + 0] = m0
  out[at + 1] = m1
  out[at + 2] = m2
  out[at + 3] = 0
  out[at + 4] = m4
  out[at + 5] = m5
  out[at + 6] = m6
  out[at + 7] = 0
  out[at + 8] = m8
  out[at + 9] = m9
  out[at + 10] = m10
  out[at + 11] = 0
  out[at + 12] = (pos[0] - origin[0]) - (m0 * px + m4 * py + m8 * pz)
  out[at + 13] = (pos[1] - origin[1]) - (m1 * px + m5 * py + m9 * pz)
  out[at + 14] = (pos[2] - origin[2]) - (m2 * px + m6 * py + m10 * pz)
  out[at + 15] = 1
  return true
}

interface InternalDetachedWheelEntry extends Omit<DetachedWheelRenderInstance, 'piece'> {
  readonly key: number
  piece: DetachedWheelPiece
  prevMeshDrawn: boolean
  orphaned: boolean
  readonly prevOrigin: [number, number, number]
}

/** Injective numeric key for `(carId, cornerIdx)` across positive & negative integer car IDs (zero string allocations). */
const cornerKey = (carId: number, cornerIdx: WheelCornerIndex): number => carId * 4 + cornerIdx

const expectedPosScratch: [number, number, number] = [0, 0, 0]
const syncBindMetaScratch: {
  modelId: string
  pivot: Vec3
  cellsPerMeter: number
} = {
  modelId: '',
  pivot: ZERO_ORIGIN,
  cellsPerMeter: 10,
}

/**
 * Tracks detached rolling sculpted GLB wheels (`*_Roll` forged rim + tire + lettering) bound to the
 * physical rigid-body `Piece`s spawned by `engine/core` (`living/mod.rs` `spawn_detached_part`).
 *
 * Responsibilities:
 * - Filters automatic candidates by `isWheelSizedPiece` (`born.size`), unbound status, `!meshDrawn`,
 *   bounded match window (`matchWindowSyncs`), and post-repair exclusion (`previouslyReleasedBodyIds`)
 *   so bumpers, cars, rubble, or previously repaired wheels are never hijacked.
 * - Suppresses duplicate coarse 10 cm voxel rendering (`piece.meshDrawn = true`) while bound and
 *   automatically swaps to re-created `Piece` objects sharing the same `born.id` (e.g. cut/char rebuilds).
 * - Maintains zero-allocation live `matrix` & anchor-hop-safe `prevMatrix` world transforms for each
 *   rolling/bouncing detached wheel.
 * - Cleanly retires entries and restores `piece.meshDrawn` on rigid-body despawn (`pruneDespawned` /
 *   `unbindBody`) or vehicle repair (`repairVehicle`).
 */
export class DetachedWheelTracker {
  private readonly byCorner = new Map<number, InternalDetachedWheelEntry>()
  private readonly byBodyId = new Map<number, InternalDetachedWheelEntry>()
  private readonly retiredCorners = new Set<number>()
  private readonly matchAttempts = new Map<number, number>()
  private readonly previouslyReleasedBodyIds = new Set<number>()
  private readonly matchWindowSyncs: number

  constructor(options?: DetachedWheelTrackerOptions) {
    const win = options?.matchWindowSyncs
    this.matchWindowSyncs = win !== undefined && Number.isInteger(win) && win >= 1
      ? win
      : DETACHED_WHEEL_DEFAULT_MATCH_WINDOW
  }

  /** Number of currently active detached rolling GLB wheel bindings (including orphaned live street wheels). */
  get count(): number {
    return this.byBodyId.size
  }

  /**
   * Explicitly binds `(carId, cornerIdx)` to a physical detached wheel `piece`, suppressing its
   * duplicate coarse voxel mesh (`piece.meshDrawn = true`) and initializing its world matrix.
   * Returns `null` if inputs are invalid or `piece.born.id` is already bound to another corner.
   */
  bind(
    carId: number,
    cornerIdx: number,
    piece: DetachedWheelPiece,
    meta: DetachedWheelBindMeta,
    origin: Vec3 = ZERO_ORIGIN,
  ): DetachedWheelRenderInstance | null {
    if (!Number.isFinite(carId) || !isValidCornerIdx(cornerIdx)) return null
    if (!piece || !piece.born || !Number.isFinite(piece.born.id)) return null
    if (!meta || !meta.modelId || !isFiniteVec3(meta.pivot)) return null
    if (!Number.isFinite(meta.cellsPerMeter) || !(meta.cellsPerMeter > 0)) return null
    if (!isFiniteVec3(piece.pos) || !isFiniteVec3(origin)) return null

    const key = cornerKey(carId, cornerIdx)
    const bodyId = piece.born.id
    const existingByBody = this.byBodyId.get(bodyId)
    if (existingByBody && existingByBody.key !== key) {
      return null
    }

    const existingByCorner = this.byCorner.get(key)
    if (existingByCorner) {
      if (existingByCorner.bodyId === bodyId) {
        if (existingByCorner.piece !== piece) {
          this.swapEntryPiece(existingByCorner, piece)
        }
        return existingByCorner
      }
      this.releaseEntry(existingByCorner, false, false)
    }

    this.retiredCorners.delete(key)
    this.matchAttempts.delete(key)
    this.previouslyReleasedBodyIds.delete(bodyId)

    const prevMeshDrawn = Boolean(piece.meshDrawn)
    piece.meshDrawn = true

    const spec = SCULPTED_WHEELS[cornerIdx]
    const matrix = new Float32Array(16)
    const prevMatrix = new Float32Array(16)
    const pivot: [number, number, number] = [meta.pivot[0], meta.pivot[1], meta.pivot[2]]

    writeDetachedWheelMatrix(matrix, 0, piece.pos, piece.rot, pivot, meta.cellsPerMeter, origin)
    prevMatrix.set(matrix)

    const entry: InternalDetachedWheelEntry = {
      key,
      carId,
      cornerIdx,
      bodyId,
      modelId: meta.modelId,
      rollBone: spec.rollBone,
      tirePartId: spec.tirePartId,
      wheelPartId: spec.wheelPartId,
      partMask: spec.partMask,
      pivot,
      cellsPerMeter: meta.cellsPerMeter,
      matrix,
      prevMatrix,
      hasPrev: false,
      piece,
      prevMeshDrawn,
      orphaned: false,
      prevOrigin: [origin[0], origin[1], origin[2]],
    }
    this.byCorner.set(key, entry)
    this.byBodyId.set(bodyId, entry)
    return entry
  }

  /**
   * Matches the closest unbound, wheel-sized physical `DetachedWheelPiece` within `maxDistCells` of
   * `expectedWorldPos` and binds it to `(carId, cornerIdx)`. Skips non-wheel bodies (`!isWheelSizedPiece`),
   * bodies already owned by a mesh renderer (`meshDrawn === true`), and old bodies released by a prior
   * `repairVehicle`. Returns `null` if the corner is already bound/retired or no eligible wheel matches.
   */
  matchAndBind(
    carId: number,
    cornerIdx: number,
    expectedWorldPos: Vec3,
    candidates: readonly DetachedWheelPiece[],
    meta: DetachedWheelBindMeta,
    excludeBodyIds?: ReadonlySet<number> | null,
    maxDistCells = DETACHED_WHEEL_DEFAULT_MATCH_CELLS,
    origin: Vec3 = ZERO_ORIGIN,
  ): DetachedWheelRenderInstance | null {
    if (!Number.isFinite(carId) || !isValidCornerIdx(cornerIdx)) return null
    if (!isFiniteVec3(expectedWorldPos) || !Number.isFinite(maxDistCells) || !(maxDistCells > 0)) return null
    const key = cornerKey(carId, cornerIdx)
    if (this.byCorner.has(key) || this.retiredCorners.has(key)) return null

    const maxD2 = maxDistCells * maxDistCells
    let best: DetachedWheelPiece | null = null
    let bestD2 = maxD2
    for (let i = 0; i < candidates.length; i++) {
      const cand = candidates[i]
      if (!cand || !cand.born || !Number.isFinite(cand.born.id)) continue
      const cid = cand.born.id
      if (
        cid === carId
        || cand.meshDrawn === true
        || this.byBodyId.has(cid)
        || this.previouslyReleasedBodyIds.has(cid)
        || excludeBodyIds?.has(cid)
      ) {
        continue
      }
      if (!isWheelSizedPiece(cand)) continue
      if (!isFiniteVec3(cand.pos)) continue
      const dx = cand.pos[0] - expectedWorldPos[0]
      const dy = cand.pos[1] - expectedWorldPos[1]
      const dz = cand.pos[2] - expectedWorldPos[2]
      const d2 = dx * dx + dy * dy + dz * dz
      if (d2 <= bestD2) {
        bestD2 = d2
        best = cand
      }
    }
    if (!best) return null
    return this.bind(carId, cornerIdx, best, meta, origin)
  }

  /**
   * Synchronizes all 4 corners of `carId` against its canonical `detachedWheelsMask` (`0..15`):
   * - Fast-paths intact cars (`mask === 0`) when the tracker holds no state for `carId` (zero allocations).
   * - Reconciles already-bound corners if `physics-bridge.ts` replaced a `Piece` object under the same `born.id`.
   * - For each set bit whose corner is unbound & not retired, projects `rig[fixedBone].pivot` through `root` + `origin`
   *   and matches the nearest wheel-sized rigid body, auto-retiring the corner once `matchWindowSyncs` elapses so carved
   *   or restored detached bits never hijack unrelated rubble later.
   * - For each cleared bit that still has an active binding/tombstone, retires & restores it cleanly.
   * Returns the number of newly bound detached wheels on this call.
   */
  syncCarDetachedWheels(
    carId: number,
    detachedWheelsMask: number,
    root: ArrayLike<number>,
    rig: readonly SculptedRigBone[],
    candidates: readonly DetachedWheelPiece[],
    modelId: string,
    cellsPerMeter: number,
    origin: Vec3 = ZERO_ORIGIN,
    excludeBodyIds?: ReadonlySet<number> | null,
    maxDistCells = DETACHED_WHEEL_DEFAULT_MATCH_CELLS,
  ): number {
    if (!Number.isFinite(carId) || root.length < 16 || !isFiniteVec3(origin)) return 0
    const mask = detachedWheelsMask & 0x0f
    if (mask === 0 && this.byCorner.size === 0 && this.retiredCorners.size === 0 && this.matchAttempts.size === 0) {
      return 0
    }

    let newlyBound = 0
    for (let c = 0; c < WHEEL_CORNER_COUNT; c++) {
      const corner = c as WheelCornerIndex
      const key = cornerKey(carId, corner)
      const isDetached = (mask & (1 << corner)) !== 0
      if (!isDetached) {
        const existing = this.byCorner.get(key)
        if (existing) this.releaseEntry(existing, false, true)
        this.retiredCorners.delete(key)
        this.matchAttempts.delete(key)
        continue
      }

      const existing = this.byCorner.get(key)
      if (existing) {
        // Reconcile recreated Piece objects carrying the same `born.id` (e.g. cut/char replacement in `physics-bridge.ts`).
        for (let i = 0; i < candidates.length; i++) {
          const cand = candidates[i]
          if (cand && cand.born && cand.born.id === existing.bodyId) {
            if (cand !== existing.piece) this.swapEntryPiece(existing, cand)
            break
          }
        }
        continue
      }
      if (this.retiredCorners.has(key)) continue

      const fixedBone = rig[SCULPTED_BONE.WHEEL_FL + corner * 2]
      if (!fixedBone?.present) continue
      const p = fixedBone.pivot
      expectedPosScratch[0] = root[0] * p[0] + root[4] * p[1] + root[8] * p[2] + root[12] + origin[0]
      expectedPosScratch[1] = root[1] * p[0] + root[5] * p[1] + root[9] * p[2] + root[13] + origin[1]
      expectedPosScratch[2] = root[2] * p[0] + root[6] * p[1] + root[10] * p[2] + root[14] + origin[2]
      syncBindMetaScratch.modelId = modelId
      syncBindMetaScratch.pivot = p
      syncBindMetaScratch.cellsPerMeter = cellsPerMeter

      const bound = this.matchAndBind(
        carId,
        corner,
        expectedPosScratch,
        candidates,
        syncBindMetaScratch,
        excludeBodyIds,
        maxDistCells,
        origin,
      )
      if (bound) {
        newlyBound++
      } else {
        const attempts = (this.matchAttempts.get(key) ?? 0) + 1
        if (attempts >= this.matchWindowSyncs) {
          this.matchAttempts.delete(key)
          this.retiredCorners.add(key)
        } else {
          this.matchAttempts.set(key, attempts)
        }
      }
    }
    return newlyBound
  }

  /**
   * Reconciles active bindings against current live `Piece` references by `bodyId` (zero allocations).
   * If a bound rigid body's `Piece` object was replaced under the same `born.id` (e.g. cut/char rebuild),
   * swaps the tracked reference, sets `meshDrawn = true` on the replacement, and preserves `prevMatrix`.
   * Returns the number of swapped piece references.
   */
  reconcilePieces(
    livePieceById: ReadonlyMap<number, DetachedWheelPiece> | ((bodyId: number) => DetachedWheelPiece | undefined),
  ): number {
    const lookup = typeof livePieceById === 'function'
      ? livePieceById
      : (id: number) => livePieceById.get(id)
    let swapped = 0
    for (const entry of this.byBodyId.values()) {
      const current = lookup(entry.bodyId)
      if (current && current !== entry.piece) {
        this.swapEntryPiece(entry, current)
        swapped++
      }
    }
    return swapped
  }

  /**
   * Advances every active detached wheel's `prevMatrix` & live `matrix` in place from its physical
   * rigid body's `(pos, rot)` relative to `origin` (zero allocations; anchor-hop safe for TAA).
   * Optional `livePieceById` reconciles recreated `Piece` objects sharing the same `born.id` before sampling.
   * Returns the number of active instances updated.
   */
  update(
    origin: Vec3 = ZERO_ORIGIN,
    livePieceById?: ReadonlyMap<number, DetachedWheelPiece> | ((bodyId: number) => DetachedWheelPiece | undefined),
  ): number {
    if (livePieceById && this.byBodyId.size > 0) {
      this.reconcilePieces(livePieceById)
    }
    const ox = isFiniteVec3(origin) ? origin[0] : 0
    const oy = isFiniteVec3(origin) ? origin[1] : 0
    const oz = isFiniteVec3(origin) ? origin[2] : 0
    let updated = 0
    for (const entry of this.byBodyId.values()) {
      const dxOrigin = entry.prevOrigin[0] - ox
      const dyOrigin = entry.prevOrigin[1] - oy
      const dzOrigin = entry.prevOrigin[2] - oz
      entry.prevMatrix.set(entry.matrix)
      entry.prevMatrix[12] += dxOrigin
      entry.prevMatrix[13] += dyOrigin
      entry.prevMatrix[14] += dzOrigin
      entry.hasPrev = true
      entry.prevOrigin[0] = ox
      entry.prevOrigin[1] = oy
      entry.prevOrigin[2] = oz

      writeDetachedWheelMatrix(
        entry.matrix,
        0,
        entry.piece.pos,
        entry.piece.rot,
        entry.pivot,
        entry.cellsPerMeter,
        entry.prevOrigin,
      )
      updated++
    }
    return updated
  }

  /**
   * Writes one detached wheel instance's live `matrix` and previous-frame `prevMatrix` into its
   * `rollBone` slot inside a `SculptedPose` buffer (`SCULPTED_POSE_LAYOUT`) with zero allocations.
   */
  writePoseRecord(
    instance: Pick<DetachedWheelRenderInstance, 'rollBone' | 'matrix' | 'prevMatrix'>,
    out: MatBuf,
    baseOffset: number,
    prevOffset = SCULPTED_WHEEL_POSE_PREV_OFFSET,
  ): boolean {
    if (!Number.isInteger(baseOffset) || baseOffset < 0) return false
    if (!Number.isInteger(prevOffset) || prevOffset < 0) return false
    if (!Number.isInteger(instance.rollBone) || instance.rollBone < 0 || instance.rollBone >= SCULPTED_BONE_COUNT) {
      return false
    }
    const boneOff = instance.rollBone * 16
    const curAt = baseOffset + boneOff
    const prevAt = baseOffset + prevOffset + boneOff
    if (out.length < Math.max(curAt, prevAt) + 16) return false
    out.set(instance.matrix, curAt)
    out.set(instance.prevMatrix, prevAt)
    return true
  }

  /** Unbinds one detached wheel by rigid-body `bodyId` (e.g. on body despawn), restoring `piece.meshDrawn`. */
  unbindBody(bodyId: number, markCornerRetired = true): boolean {
    const entry = this.byBodyId.get(bodyId)
    if (!entry) return false
    this.releaseEntry(entry, markCornerRetired, false)
    return true
  }

  /**
   * Retires every detached wheel whose rigid body is no longer present in `liveBodyIds`,
   * restoring `piece.meshDrawn`, pruning despawned post-repair exclusion IDs, and tombstoning the
   * corner until `repairVehicle(carId)` runs. Returns the number of despawned wheel bindings retired.
   */
  pruneDespawned(liveBodyIds: ReadonlySet<number> | ((bodyId: number) => boolean)): number {
    const isLive = typeof liveBodyIds === 'function' ? liveBodyIds : (id: number) => liveBodyIds.has(id)
    let retired = 0
    for (const entry of this.byBodyId.values()) {
      if (!isLive(entry.bodyId)) {
        this.releaseEntry(entry, !entry.orphaned, false)
        retired++
      }
    }
    for (const oldId of this.previouslyReleasedBodyIds) {
      if (!isLive(oldId)) this.previouslyReleasedBodyIds.delete(oldId)
    }
    return retired
  }

  /**
   * Retires or orphans all active detached wheel bindings, pending match counters, and retired-corner
   * tombstones for `carId` on car repair (`repairVehicle`), recording their `bodyId`s so old street
   * wheels cannot be falsely re-bound in a future crash.
   * When `opts.orphanLive` is true, still-live street wheel pieces keep `piece.meshDrawn = true` and
   * stay rendered as sculpted `*_Roll` GLB wheels (zero voxel pop-back!) until `pruneDespawned` retires
   * them upon rigid-body despawn. Returns the number of parent corner bindings detached from `carId`.
   */
  repairVehicle(carId: number, opts?: { readonly orphanLive?: boolean }): number {
    if (!Number.isFinite(carId)) return 0
    const orphanLive = opts?.orphanLive === true
    let retired = 0
    for (let c = 0; c < WHEEL_CORNER_COUNT; c++) {
      const key = cornerKey(carId, c as WheelCornerIndex)
      const entry = this.byCorner.get(key)
      if (entry) {
        if (orphanLive) {
          this.byCorner.delete(key)
          entry.orphaned = true
          this.previouslyReleasedBodyIds.add(entry.bodyId)
        } else {
          this.releaseEntry(entry, false, true)
        }
        retired++
      }
      this.retiredCorners.delete(key)
      this.matchAttempts.delete(key)
    }
    return retired
  }

  get(carId: number, cornerIdx: WheelCornerIndex): DetachedWheelRenderInstance | undefined {
    return this.byCorner.get(cornerKey(carId, cornerIdx))
  }

  getByBodyId(bodyId: number): DetachedWheelRenderInstance | undefined {
    return this.byBodyId.get(bodyId)
  }

  isBodyBound(bodyId: number): boolean {
    return this.byBodyId.has(bodyId)
  }

  isCornerRetired(carId: number, cornerIdx: WheelCornerIndex): boolean {
    return this.retiredCorners.has(cornerKey(carId, cornerIdx))
  }

  /** Collects active detached wheel instances for `modelId` into `out` (zero-alloc when `out` is reused). */
  instancesForModel(
    modelId: string,
    out: DetachedWheelRenderInstance[] = [],
  ): DetachedWheelRenderInstance[] {
    out.length = 0
    for (const entry of this.byBodyId.values()) {
      if (entry.modelId === modelId) out.push(entry)
    }
    return out
  }

  /** Collects all active detached wheel instances across all models into `out` (zero-alloc when `out` is reused). */
  allInstances(out: DetachedWheelRenderInstance[] = []): DetachedWheelRenderInstance[] {
    out.length = 0
    for (const entry of this.byBodyId.values()) out.push(entry)
    return out
  }

  /** Restores `piece.meshDrawn` on every bound piece and clears all active, pending, retired, and released state. */
  clear(): void {
    for (const entry of this.byBodyId.values()) {
      entry.piece.meshDrawn = entry.prevMeshDrawn
    }
    this.byCorner.clear()
    this.byBodyId.clear()
    this.retiredCorners.clear()
    this.matchAttempts.clear()
    this.previouslyReleasedBodyIds.clear()
  }

  private swapEntryPiece(entry: InternalDetachedWheelEntry, nextPiece: DetachedWheelPiece): void {
    entry.piece.meshDrawn = entry.prevMeshDrawn
    entry.piece = nextPiece
    entry.prevMeshDrawn = Boolean(nextPiece.meshDrawn)
    nextPiece.meshDrawn = true
  }

  private releaseEntry(
    entry: InternalDetachedWheelEntry,
    markRetired: boolean,
    rememberReleasedBody: boolean,
  ): void {
    entry.piece.meshDrawn = entry.prevMeshDrawn
    if (!entry.orphaned) this.byCorner.delete(entry.key)
    this.byBodyId.delete(entry.bodyId)
    this.matchAttempts.delete(entry.key)
    if (markRetired && !entry.orphaned) this.retiredCorners.add(entry.key)
    if (rememberReleasedBody) this.previouslyReleasedBodyIds.add(entry.bodyId)
  }
}
