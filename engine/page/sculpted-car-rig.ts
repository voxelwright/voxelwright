// Vehicle-agnostic 28-bone pose & rig evaluator for sculpted glTF 2.0 cars (#2162, #2163).
// Evaluates the frozen 28-bone skeletal hierarchy:
//   0:     Body root
//   1..2:  Door_FL, Door_FR
//   3..10: 4 corners x 2 (Wheel_* fixed caliper/knuckle, *_Roll detachable tire+rim)
//   11..15: 5 cabin active controls (Steering, Tach, Speed, Pedal.Accelerator, Pedal.Brake)
//   16..19: 4 hub-mounted spinning brake rotors (FL_Rotor..RR_Rotor, detachableWithWheel=false)
//   20..25: 6 breakaway/articulated body panels (FRONT_BUMPER, REAR_BUMPER, HOOD, TAILGATE, GRILLE_FRONT, AUX)
//   26..27: optional Door_RL, Door_RR
// Zero hardcoded float offsets live here: every pose slot reads from `SCULPTED_POSE_LAYOUT`.
import { seatsOf } from '../rules/car-seats.ts'
import { huskModelMatrix, type HuskCarPose } from './husk-car.ts'
import { HUSK_MIN_ROUGHNESS, type HuskPaintOverride } from './husk-materials.ts'
import { STREET_WHEEL_ID, writeVehicleSurface } from './vehicle-surface.ts'
import type { Wheels } from './wheels.ts'
import type { DriverDoor } from './car-entry.ts'
import {
  SCULPTED_BONE,
  SCULPTED_BONE_COUNT,
  SCULPTED_PANE_ID,
  SCULPTED_PART_ID,
  sculptedPaneZone,
  type SculptedPartRange,
  type SculptedRigBone,
  type SculptedTierKind,
} from './sculpted-car-decode.ts'
import { sculptedCarFit, type SculptedCarManifest, type Vec3 } from './sculpted-car-manifest.ts'
import { SCULPTED_PANEL_INDEX, SCULPTED_PANELS } from './vehicle-damage-map.ts'
import {
  composePivotTransformMatrix,
  computeLampDamageInto,
  createPanelArticulationScratch,
  evaluateVehiclePanelsInto,
  hasActivePanelDamage,
  PANEL_ARTICULATION_BOUNDS,
  resetPanelSpringState,
  writeDetachedPanelMatrix,
  type DeformDamageLike,
  type DetachedPanelBinding,
  type DetachedPanelLookup,
  type PanelHealth6,
  type PanelSpringState,
  type VehiclePanelKinematics,
} from './vehicle-damage-panels.ts'
import {
  applyWheelBuckleToRigBones,
  computeWheelDamageKinematicsInto,
  createWheelDamageKinematics,
  kmhToMps,
  WHEEL_BUCKLE_HEALTH_THRESHOLD,
} from './vehicle-damage-wheels.ts'
import { packTireDamageScalars, TIRE_SCALAR_SHREDDED } from './vehicle-damage-tires.ts'

export { SCULPTED_BONE, SCULPTED_BONE_COUNT }

const BONE_FLOATS = SCULPTED_BONE_COUNT * 16 // 28 * 16 = 448 floats (1792 bytes)
const SCALAR_START = BONE_FLOATS * 2 // 896 floats (3584 bytes)

/**
 * Frozen single-owner float32 layout matching WGSL `struct SculptedPose` (16-byte aligned).
 * Total record width: 944 floats (3776 bytes per car instance).
 */
export const SCULPTED_POSE_LAYOUT = Object.freeze({
  BONE_FLOATS,
  PREV_OFFSET: BONE_FLOATS,
  BULBS_OFFSET: SCALAR_START + 0,
  SURFACE_OFFSET: SCALAR_START + 4,
  ROTOR_OFFSET: SCALAR_START + 8,
  DASH_OFFSET: SCALAR_START + 12,
  PAINT_COLOR_OFFSET: SCALAR_START + 16,
  PAINT_FINISH_OFFSET: SCALAR_START + 20,
  GLASS_CRACK_OFFSET: SCALAR_START + 24,
  LAMP_DAMAGE_OFFSET: SCALAR_START + 28,
  TIRE_DAMAGE_OFFSET: SCALAR_START + 32,
  LOD_DITHER_OFFSET: SCALAR_START + 36,
  PLATE_OFFSET: SCALAR_START + 40,
  STROBE_OFFSET: SCALAR_START + 44,
  TOTAL_WORDS: SCALAR_START + 48,
})

/** Per-car pose storage record width in 32-bit floats (`SCULPTED_POSE_LAYOUT.TOTAL_WORDS = 944`). */
export const SCULPTED_POSE_WORDS = SCULPTED_POSE_LAYOUT.TOTAL_WORDS
/** Per-model uniform parameters width in 32-bit floats: 7 x vec4f = 28 (112 bytes). */
export const SCULPTED_MODEL_PARAMS_WORDS = 28

export interface SculptedDamageScalars {
  /** Per-zone glass crack severity `[front, rear, left, right]` in `[0, 1]`. */
  readonly glassCrack?: readonly [number, number, number, number]
  /** Explicit per-lamp damage/shatter override `[headL, headR, tailL, tailR]` in `[0, 1]`. When omitted, derived asymmetrically from `deform`, `panelHealth`, and `simTimeSec`. */
  readonly lampDamage?: readonly [number, number, number, number]
  /** Per-corner tire deflation/damage `[FL, FR, RL, RR]` (`0` intact, `(0..1)` deflating, `1` flat, `2` shredded). */
  readonly tireDamage?: readonly [number, number, number, number]
  /** Per-corner tire pressure `[FL, FR, RL, RR]` in `[0, 1]` (packed via `packTireDamageScalars` when `tireDamage` is omitted). */
  readonly tirePressure?: ArrayLike<number> | null
  /** Per-corner shredded tire bitmask (`0..0x0f`) or 4-element boolean array. */
  readonly tireShredded?: number | ArrayLike<boolean>
  /** Optional `motor.feet` coordinates for remapping foot-indexed tire arrays into canonical `[FL, FR, RL, RR]`. */
  readonly feet?: readonly { readonly at: Vec3 }[] | null
  /** Vehicle forward axis (`0: +X, 1: -X, 2: +Z, 3: -Z`) paired with `feet`. */
  readonly front?: 0 | 1 | 2 | 3
  /** Canonical 4-corner wheel health `[FL, FR, RL, RR]` in `[0, 1]` for buckling, wobble, collapse & sparks (#2187). */
  readonly wheelHealth?: ArrayLike<number> | null
  /** Canonical 4-bit detached wheel corner bitmask (`0: FL .. 3: RR`, #2187). */
  readonly detachedWheels?: number
  /** Current ground speed in m/s (defaults to `car.speedMps` or `driver`/`wheels` km/h). */
  readonly speedMps?: number
  /** Whether the vehicle's wheels are grounded (default `true`). */
  readonly grounded?: boolean
  /** Optional explicit paint override (supersedes `car.paint` when supplied, e.g. `HuskStreet.setCarPaint`). */
  readonly paintOverride?: HuskPaintOverride | null
  /** Authoritative 6-panel health `[frontBumper, rearBumper, hood, tailgate, doorL, doorR]` from `vehicle.rs`. */
  readonly panelHealth?: PanelHealth6 | ArrayLike<number> | null
  /** Authoritative 6-bit `vehicle.rs` detached panel bitmask (`bit p = 1` when panel `p` detached). */
  readonly detachedPanels?: number
  /** True when vehicle is wrecked (extinguishes all 4 lamps cleanly). */
  readonly wrecked?: boolean
  /** Optional explicit `DeformState` override (otherwise read from `car.hide[].deform`). */
  readonly deform?: Partial<DeformDamageLike> | null
  /** Vehicle kinematics & simulation clock for hinge spring bounce, airflow hood lift, and deterministic lamp flicker. */
  readonly kinematics?: VehiclePanelKinematics | null
  /** Optional monotonic simulation clock in seconds (shorthand when `kinematics` is omitted; omit to let shader `g.time` drive lamp flicker). */
  readonly simTimeSec?: number
  /** Optional monotonic integer frame counter (shorthand when `kinematics.frameNo` is omitted) guarding spring steps to once per frame. */
  readonly frameNo?: number
  /** Optional per-car spring oscillator state for frame-rate-independent hinge bounce & rattle. */
  readonly springState?: PanelSpringState | null
  /** Optional active detached-panel body lookup retargeting detached panel bones onto live physical bodies. */
  readonly detachedBindings?: DetachedPanelLookup | null
}

export interface SculptedVisibleSpan {
  first: number
  count: number
}

export interface SculptedDriverTelemetry {
  readonly carKey?: number
  readonly rpm: number
  readonly kmh: number
  readonly gear: number
  readonly throttle: number
}

export interface SculptedDoorOverrides {
  readonly left?: number
  readonly right?: number
  readonly rearLeft?: number
  readonly rearRight?: number
}

type Mat = Float32Array | Float64Array

const UP: Vec3 = [0, 1, 0]
const rootScratch = new Float64Array(16)

/** Maps a street/living car key to the `wheels.ts` state key. */
export const sculptedWheelKey = (id: number): number => (id < 0 ? STREET_WHEEL_ID - 1 - id : id)

/**
 * Writes a column-major 4x4 bone matrix pivoted around `center` (authored meters) by `angle`
 * about unit `axis`, optional vertical suspension `lift` (authored meters), and optional wheel
 * `roll` spin about the rotated local Z axis.
 */
export function pivotBoneMatrix(
  out: Mat,
  at: number,
  root: ArrayLike<number>,
  center: Vec3,
  axis: Vec3,
  angle: number,
  lift = 0,
  roll = 0,
): void {
  const axLen = Math.hypot(axis[0], axis[1], axis[2]) || 1
  const x = axis[0] / axLen
  const y = axis[1] / axLen
  const z = axis[2] / axLen
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  const t = 1 - c
  const cr = Math.cos(roll)
  const sr = Math.sin(roll)
  const [px, py, pz] = center

  for (let k = 0; k < 3; k++) {
    const a = root[k]
    const b = root[k + 4]
    const d = root[k + 8]
    const xx = a * (x * x * t + c) + b * (x * y * t + z * s) + d * (x * z * t - y * s)
    const yy = a * (x * y * t - z * s) + b * (y * y * t + c) + d * (y * z * t + x * s)
    const zz = a * (x * z * t + y * s) + b * (y * z * t - x * s) + d * (z * z * t + c)
    const ux = xx * cr - yy * sr
    const uy = xx * sr + yy * cr
    out[at + k] = ux
    out[at + k + 4] = uy
    out[at + k + 8] = zz
    out[at + k + 12] = root[12 + k] + (a - ux) * px + (b - uy) * py + (d - zz) * pz + b * lift
  }
  out[at + 3] = 0
  out[at + 7] = 0
  out[at + 11] = 0
  out[at + 15] = 1
}

/**
 * Computes the average wheel hub height (= tire radius, authored meters) from a decoded sculpted rig.
 * Returns `0` when no wheel bones are present so WGSL falls back to its default sedan radius (`0.35 m`).
 */
export function sculptedWheelHubHeightMeters(rig?: readonly SculptedRigBone[] | null): number {
  if (!rig) return 0
  const B = SCULPTED_BONE
  let sum = 0
  let count = 0
  // Prefer rolling wheel bones (4, 6, 8, 10), falling back to fixed wheel knuckles (3, 5, 7, 9).
  for (let i = 0; i < 4; i++) {
    const roll = rig[B.WHEEL_FL_ROLL + i * 2]
    const fixed = rig[B.WHEEL_FL + i * 2]
    const bone = roll?.present ? roll : fixed?.present ? fixed : null
    const y = bone?.pivot?.[1]
    if (y !== undefined && Number.isFinite(y) && y > 0.05 && y < 2.0) {
      sum += y
      count++
    }
  }
  return count > 0 ? sum / count : 0
}

/**
 * Packs per-model uniform parameters (`SculptedModelParams`, 7 x vec4f = 112 bytes) strictly from
 * `manifest` (and optional decoded `rig` wheel hub height), keeping zero vehicle-specific numbers inside the WGSL shader.
 */
export function writeSculptedModelParams<T extends Float32Array>(
  out: T,
  manifest: SculptedCarManifest,
  rig?: readonly SculptedRigBone[] | null,
): T {
  const { fineCellsPerMeter } = sculptedCarFit(manifest)
  const mmPerFineCell = 1000 / fineCellsPerMeter
  out.fill(0, 0, SCULPTED_MODEL_PARAMS_WORDS)
  // [0..3] scale: (fineCellsPerMeter, 1 / fineCellsPerMeter, mmPerFineCell, wheelHubHeightMeters)
  out[0] = fineCellsPerMeter
  out[1] = 1 / fineCellsPerMeter
  out[2] = mmPerFineCell
  out[3] = sculptedWheelHubHeightMeters(rig)

  const d = manifest.display
  if (d) {
    // [4..7] gearShift: (dx, dy, dz, enabled)
    if (d.gearShiftStepMeters) {
      out[4] = d.gearShiftStepMeters[0]
      out[5] = d.gearShiftStepMeters[1]
      out[6] = d.gearShiftStepMeters[2]
      out[7] = 1
    }
    // [8..11] glyphUv: (uCoord, inactiveV, activeV, enabled)
    if (d.glyphUv && d.glyphUv.atlasSize > 0) {
      const inv = 1 / d.glyphUv.atlasSize
      out[8] = d.glyphUv.uCell * inv
      out[9] = d.glyphUv.inactiveVCell * inv
      out[10] = d.glyphUv.activeVCell * inv
      out[11] = 1
    }
    // [12..15] displayOrigin: (ox, oy, oz, enabled)
    out[12] = d.planeOriginMeters[0]
    out[13] = d.planeOriginMeters[1]
    out[14] = d.planeOriginMeters[2]
    out[15] = 1
    // [16..19] displayPlane: (nx, ny, nz, planeOffsetMm)
    out[16] = d.planeNormal[0]
    out[17] = d.planeNormal[1]
    out[18] = d.planeNormal[2]
    out[19] = d.planeOffsetMm
    // [20..23] displayBounds: (halfWidthMm, centerYMm, halfHeightMm, planeHalfThicknessMm)
    out[20] = d.halfWidthMm
    out[21] = d.centerYMm
    out[22] = d.halfHeightMm
    out[23] = d.planeHalfThicknessMm
    // [24..27] displayColor: (r, g, b, 1)
    out[24] = d.emissiveRgb[0]
    out[25] = d.emissiveRgb[1]
    out[26] = d.emissiveRgb[2]
    out[27] = 1
  }
  return out
}

const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0)

/**
 * Writes complementary IGN LOD cross-fade state `(cut, mode, phase, tier + skyCover)` into
 * `SCULPTED_POSE_LAYOUT.LOD_DITHER_OFFSET`. `skyCover` (`[0, 0.99]`, default `0` = open sky) is packed
 * in the fractional part of `.w` so `tier` (`0..4`) stays exact when `skyCover == 0` and WGSL reads
 * `fract(lodDither.w)` identically across all LOD tiers without expanding the frozen 940-float ABI.
 */
export function writeSculptedLodDither(
  out: Float32Array,
  offset: number,
  cut: number,
  mode: -3 | -2 | -1 | 0 | 1,
  phase: number,
  tier: number,
  skyCover = 0,
): void {
  const at = offset + SCULPTED_POSE_LAYOUT.LOD_DITHER_OFFSET
  const tInt = Number.isFinite(tier) ? Math.max(0, Math.floor(tier)) : 0
  const cover = Number.isFinite(skyCover) ? Math.max(0, Math.min(0.99, skyCover)) : 0
  out[at] = Number.isFinite(cut) ? Math.max(0, Math.min(1, cut)) : 0
  out[at + 1] = mode
  out[at + 2] = Number.isFinite(phase) ? phase : 0
  out[at + 3] = tInt + cover
}

/**
 * Writes live emergency strobe levels `(strobeRed, strobeBlue, 0, 0)` into `SCULPTED_POSE_LAYOUT.STROBE_OFFSET`.
 * Clamps each channel to `[0, 1]` and forces `[0, 0, 0, 0]` when wrecked, off, or omitted.
 */
export function writeSculptedStrobe(
  out: Float32Array,
  offset: number,
  strobe?: readonly [number, number] | null,
  wrecked = false,
): void {
  const sp = offset + SCULPTED_POSE_LAYOUT.STROBE_OFFSET
  if (wrecked || !strobe) {
    out[sp] = 0
    out[sp + 1] = 0
    out[sp + 2] = 0
    out[sp + 3] = 0
    return
  }
  out[sp] = clamp01(strobe[0])
  out[sp + 1] = clamp01(strobe[1])
  out[sp + 2] = 0
  out[sp + 3] = 0
}

/** Writes optional per-car repaint color & finish override into `PAINT_COLOR_OFFSET` / `PAINT_FINISH_OFFSET`. */
export function writeSculptedPaintOverride(
  out: Float32Array,
  offset: number,
  paint?: HuskPaintOverride | null,
): void {
  const cp = offset + SCULPTED_POSE_LAYOUT.PAINT_COLOR_OFFSET
  const fp = offset + SCULPTED_POSE_LAYOUT.PAINT_FINISH_OFFSET
  if (!paint) {
    out[cp] = 0; out[cp + 1] = 0; out[cp + 2] = 0; out[cp + 3] = 0
    out[fp] = 0; out[fp + 1] = 0; out[fp + 2] = 0; out[fp + 3] = 0
    return
  }
  const w = clamp01(paint.weight ?? 1)
  out[cp] = Math.max(0, Number.isFinite(paint.color[0]) ? paint.color[0] : 0)
  out[cp + 1] = Math.max(0, Number.isFinite(paint.color[1]) ? paint.color[1] : 0)
  out[cp + 2] = Math.max(0, Number.isFinite(paint.color[2]) ? paint.color[2] : 0)
  out[cp + 3] = w
  if (paint.finish && w > 0) {
    const flake = clamp01(paint.finish.flake ?? 0)
    out[fp] = Math.max(HUSK_MIN_ROUGHNESS, Math.min(0.98, paint.finish.roughness))
    out[fp + 1] = clamp01(paint.finish.metallic)
    out[fp + 2] = clamp01(paint.finish.clearcoat)
    out[fp + 3] = (paint.finish.pearl ? 3 : 1) + flake
  } else {
    out[fp] = 0; out[fp + 1] = 0; out[fp + 2] = 0; out[fp + 3] = 0
  }
}

/** Writes per-car glass crack, lamp damage, and tire deflation scalars into `SCULPTED_POSE_LAYOUT`. */
export function writeSculptedDamageScalars(
  out: Float32Array,
  offset: number,
  damage?: SculptedDamageScalars | null,
): void {
  const gp = offset + SCULPTED_POSE_LAYOUT.GLASS_CRACK_OFFSET
  const lp = offset + SCULPTED_POSE_LAYOUT.LAMP_DAMAGE_OFFSET
  const tp = offset + SCULPTED_POSE_LAYOUT.TIRE_DAMAGE_OFFSET
  const gc = damage?.glassCrack
  const ld = damage?.lampDamage
  const td = damage?.tireDamage
  for (let i = 0; i < 4; i++) {
    out[gp + i] = gc ? clamp01(gc[i]) : 0
    out[lp + i] = ld ? clamp01(ld[i]) : 0
    const rawTd = td ? td[i] : 0
    out[tp + i] = Number.isFinite(rawTd) ? Math.max(0, Math.min(TIRE_SCALAR_SHREDDED, rawTd)) : 0
  }
}

// Tally, colour and shadow passes each reuse an output array. Keep its spare spans when a
// smaller batch shortens the active list, without sharing mutable spans between callers.
const visibleSpanPools = new WeakMap<SculptedVisibleSpan[], SculptedVisibleSpan[]>()

/**
 * Coalesces visible `(partId, paneId)` index sub-ranges into minimal contiguous spans, skipping
 * detached panels (`partMask` bit cleared) and shattered windows (`shatteredGlass` zone bit set, or the
 * pane's own `shatteredPanes` bit for a bullet shatter) with zero fragment `discard` in Early-Z pipelines.
 */
export function sculptedVisiblePartRanges(
  ranges: readonly SculptedPartRange[],
  partMask: number,
  shatteredGlass: number,
  skipShatteredPanes = true,
  out: SculptedVisibleSpan[] = [],
  shatteredPanes = 0,
): SculptedVisibleSpan[] {
  let pool = visibleSpanPools.get(out)
  if (!pool) visibleSpanPools.set(out, pool = [])
  let used = 0
  const mask = partMask >>> 0
  const glassBits = shatteredGlass >>> 0
  const paneBits = shatteredPanes >>> 0
  const fixedGlassVisible = ((mask >>> SCULPTED_PART_ID.GLASS_FIXED) & 1) !== 0
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i]
    if (r.count <= 0) continue
    if (r.partId >= 0 && r.partId < 32 && ((mask >>> r.partId) & 1) === 0) continue
    // Hubs have no bit of their own: they go with the body, so a loose panel does not draw the brakes of four wheels (#2590).
    if (r.partId >= SCULPTED_PART_ID.HUB_FL && (mask & 1) === 0) continue
    if (skipShatteredPanes && r.paneId > 0) {
      // Match hero-mesh wreck glass rule: clearing GLASS_FIXED hides all panes (including door glass).
      if (!fixedGlassVisible) continue
      const zone = sculptedPaneZone(r.paneId)
      if (zone >= 0 && ((glassBits >>> zone) & 1) !== 0) continue
      if (r.paneId < 32 && ((paneBits >>> r.paneId) & 1) !== 0) continue
    }
    const prev = used > 0 ? out[used - 1] : null
    if (prev && prev.first + prev.count === r.first) {
      prev.count += r.count
    } else {
      const span = pool[used] ??= { first: 0, count: 0 }
      span.first = r.first
      span.count = r.count
      out[used++] = span
    }
  }
  out.length = used
  return out
}

const glassCrackScratch: [number, number, number, number] = [0, 0, 0, 0]
const bulletGlassScratch: [number, number, number] = [0, 0, 0]
const cornerDamageScratch: [number, number, number, number] = [0, 0, 0, 0]
const lampDamageScratch: [number, number, number, number] = [0, 0, 0, 0]
const deformListScratch: Partial<DeformDamageLike>[] = []
const panelArtScratch = createPanelArticulationScratch()
const panelKinScratch: {
  speedCellsPerSec?: number
  speedKmh?: number
  linearAccel?: Vec3
  angularAccel?: Vec3
  roadPulse?: number
  dtSec?: number
  simTimeSec?: number
  frameNo?: number
} = {}
const evaluatePanelsParamsScratch: {
  panelHealth?: ArrayLike<number> | null
  detachedPanels?: number
  cornerDamage?: ArrayLike<number> | null
  kinematics?: VehiclePanelKinematics | null
  rig?: readonly SculptedRigBone[] | null
  manifest?: SculptedCarManifest
  carSize?: Vec3 | null
  carKey?: number
  springState?: PanelSpringState | null
  fallbackSpeedKmh?: number
} = {}
const lampInputScratch: {
  cornerDamage?: ArrayLike<number> | null
  deforms?: readonly Partial<DeformDamageLike>[] | null
  panelHealth?: ArrayLike<number> | null
  detachedPanels?: number
  manifest?: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters' | 'lamps'> | null
  simTimeSec?: number
  carSeed?: number
  wrecked?: boolean
} = {}
const damageScalarsScratch: {
  glassCrack?: readonly [number, number, number, number]
  lampDamage?: readonly [number, number, number, number]
  tireDamage?: readonly [number, number, number, number]
} = {}
const INTACT_TIRE_PRESSURE: readonly [number, number, number, number] = Object.freeze([1, 1, 1, 1])
const wheelKinScratch = createWheelDamageKinematics()
const wheelKinInputScratch: {
  cornerIdx: number
  wheelHealth: number
  detached: boolean
  detachedWheels: number
  rollRad: number
  speedMps: number
  grounded: boolean
  pivot: Vec3 | null
} = {
  cornerIdx: 0,
  wheelHealth: 1,
  detached: false,
  detachedWheels: 0,
  rollRad: 0,
  speedMps: 0,
  grounded: true,
  pivot: null,
}
const wheelBoneStateScratch: {
  suspMeters: number
  steer: number
  steerIncludesToe: boolean
  roll: number
  detached: boolean
} = {
  suspMeters: 0,
  steer: 0,
  steerIncludesToe: false,
  roll: 0,
  detached: false,
}

function mergeOneDeformIntoScratch(
  deform: (Partial<DeformDamageLike> & {
    readonly glassCrack?: ArrayLike<number>
    readonly bulletGlassHits?: readonly { readonly paneId?: number; readonly zone: number; readonly paneUv: readonly [number, number] }[]
  }) | null | undefined,
  mask: number,
): number {
  if (!deform) return mask
  deformListScratch.push(deform)
  const gc = deform.glassCrack
  if (gc) {
    for (let z = 0; z < 4; z++) {
      const v = clamp01(gc[z] ?? 0)
      if (v > glassCrackScratch[z]) {
        glassCrackScratch[z] = v
        mask |= 1
      }
    }
  }
  const bh = deform.bulletGlassHits
  if (bh && bh.length > 0) {
    // The web grows around the first windscreen hole: later rounds add count, never move the hub.
    let frontCount = 0
    let hubU = 0
    let hubV = 0
    for (let i = 0; i < bh.length; i++) {
      const onWindscreen = bh[i].paneId !== undefined ? bh[i].paneId === SCULPTED_PANE_ID.WINDSHIELD : bh[i].zone === 0
      if (onWindscreen) {
        if (frontCount === 0) {
          hubU = bh[i].paneUv[0]
          hubV = bh[i].paneUv[1]
        }
        frontCount++
      }
    }
    if (frontCount > bulletGlassScratch[2]) {
      bulletGlassScratch[0] = hubU
      bulletGlassScratch[1] = hubV
      bulletGlassScratch[2] = frontCount
      mask |= 8
    }
  }
  const cd = deform.cornerDamage
  if (cd) {
    for (let z = 0; z < 4; z++) {
      const v = clamp01(cd[z] ?? 0)
      if (v > cornerDamageScratch[z]) {
        cornerDamageScratch[z] = v
        mask |= 2
      }
    }
  }
  if ((deform.impactCount ?? 0) > 0) {
    mask |= 4
  }
  return mask
}

/** Populates `glassCrackScratch`, `cornerDamageScratch`, and `deformListScratch` in place (zero per-car allocations). */
function fillDeformScratchFromCar(car: HuskCarPose, explicitDeform?: Partial<DeformDamageLike> | null): number {
  let mask = 0
  glassCrackScratch[0] = 0
  glassCrackScratch[1] = 0
  glassCrackScratch[2] = 0
  glassCrackScratch[3] = 0
  bulletGlassScratch[0] = 0
  bulletGlassScratch[1] = 0
  bulletGlassScratch[2] = 0
  cornerDamageScratch[0] = 0
  cornerDamageScratch[1] = 0
  cornerDamageScratch[2] = 0
  cornerDamageScratch[3] = 0
  deformListScratch.length = 0

  if (explicitDeform) mask = mergeOneDeformIntoScratch(explicitDeform, mask)
  const hide = car.hide
  for (let i = 0; i < hide.length; i++) {
    const deform = hide[i]?.deform
    if (deform && deform !== explicitDeform) mask = mergeOneDeformIntoScratch(deform, mask)
  }
  return mask
}

/**
 * Evaluates all 28 bone matrices + lamp bulbs + wheel surface/rain + brake rotor heat + dash
 * indicators + paint/damage/LOD-dither scalars for one sculpted car instance into `out`
 * starting at float offset `offset`.
 */
export function fillSculptedRig(
  out: Float32Array,
  offset: number,
  car: HuskCarPose,
  origin: Vec3,
  rig: readonly SculptedRigBone[],
  manifest: SculptedCarManifest,
  wheels: Wheels['state'] | undefined,
  rain: number,
  doorOverrides?: SculptedDoorOverrides | null,
  driver?: SculptedDriverTelemetry,
  tierKind: SculptedTierKind = 'hero',
  damage?: SculptedDamageScalars | null,
): void {
  const L = SCULPTED_POSE_LAYOUT
  const B = SCULPTED_BONE
  const { cellsPerMeter, fineCellsPerMeter } = sculptedCarFit(manifest)
  const st = wheels?.get(sculptedWheelKey(car.key))
  const w = st?.wheels
  const coarse = tierKind === 'coarse'

  huskModelMatrix(rootScratch, car, origin)
  // `huskModelMatrix` scales by `HUSK_UNIT = 0.25` (world cells per fine cell).
  // Multiplying by `fineCellsPerMeter` (`40 * fit`) yields world cells per authored meter (`10 * fit`).
  for (let i = 0; i < 12; i++) rootScratch[i] *= fineCellsPerMeter
  out.set(rootScratch, offset)

  const speedKmh = Math.abs(driver?.kmh ?? st?.surface.speedKmh ?? 0)
  const speedMps =
    damage?.speedMps !== undefined && Number.isFinite(damage.speedMps)
      ? Math.abs(damage.speedMps)
      : car.speedMps !== undefined && Number.isFinite(car.speedMps)
        ? Math.abs(car.speedMps)
        : kmhToMps(speedKmh)
  const grounded = damage?.grounded ?? car.grounded ?? true
  const panelHealth = damage?.panelHealth ?? car.panelHealth ?? null
  const detachedPanels = ((damage?.detachedPanels ?? 0) | (car.detachedPanels ?? 0)) & 0x3f
  const wrecked = Boolean(damage?.wrecked || car.wrecked)
  const panelsActive = hasActivePanelDamage(panelHealth, detachedPanels)
  const needDeform = !damage?.glassCrack || !damage?.lampDamage || panelsActive
  const deformBits = needDeform ? fillDeformScratchFromCar(car, damage?.deform ?? null) : 0

  const rawFl = doorOverrides?.left ?? car.doorFL ?? 0
  const rawFr = doorOverrides?.right ?? car.doorFR ?? 0
  const fl = Number.isFinite(rawFl) ? rawFl : 0
  const fr = Number.isFinite(rawFr) ? rawFr : 0
  if (!panelsActive) {
    if (damage?.springState) resetPanelSpringState(damage.springState)
    // Intact fast-path: exact rest poses on panel bones 20..25.
    if (rig[B.DOOR_FL]?.present) {
      pivotBoneMatrix(out, offset + 16 * B.DOOR_FL, rootScratch, rig[B.DOOR_FL].pivot, UP, -fl)
    } else {
      out.set(rootScratch, offset + 16 * B.DOOR_FL)
    }
    if (rig[B.DOOR_FR]?.present) {
      pivotBoneMatrix(out, offset + 16 * B.DOOR_FR, rootScratch, rig[B.DOOR_FR].pivot, UP, fr)
    } else {
      out.set(rootScratch, offset + 16 * B.DOOR_FR)
    }
    for (let i = B.PANEL_FRONT_BUMPER; i <= B.PANEL_AUX; i++) {
      out.set(rootScratch, offset + 16 * i)
    }
  } else {
    const kin = damage?.kinematics
    panelKinScratch.speedCellsPerSec = kin?.speedCellsPerSec
    panelKinScratch.speedKmh = kin?.speedKmh
    panelKinScratch.linearAccel = kin?.linearAccel
    panelKinScratch.angularAccel = kin?.angularAccel
    panelKinScratch.roadPulse = kin?.roadPulse
    panelKinScratch.dtSec = kin?.dtSec
    panelKinScratch.simTimeSec = kin?.simTimeSec ?? damage?.simTimeSec ?? 0
    panelKinScratch.frameNo = kin?.frameNo ?? damage?.frameNo
    evaluatePanelsParamsScratch.panelHealth = panelHealth
    evaluatePanelsParamsScratch.detachedPanels = detachedPanels
    evaluatePanelsParamsScratch.cornerDamage = (deformBits & 2) !== 0 ? cornerDamageScratch : null
    evaluatePanelsParamsScratch.kinematics = panelKinScratch
    evaluatePanelsParamsScratch.rig = rig
    evaluatePanelsParamsScratch.manifest = manifest
    evaluatePanelsParamsScratch.carSize = car.size
    evaluatePanelsParamsScratch.carKey = car.key
    evaluatePanelsParamsScratch.springState = damage?.springState ?? null
    evaluatePanelsParamsScratch.fallbackSpeedKmh = speedKmh
    evaluateVehiclePanelsInto(panelArtScratch, evaluatePanelsParamsScratch as Parameters<typeof evaluateVehiclePanelsInto>[1])

    const bindings = damage?.detachedBindings ?? null
    // Doors (`4 = doorL -> bone 1`, `5 = doorR -> bone 2`): retarget if detached, else bend/rattle safely outside cabin.
    for (let side = 0; side < 2; side++) {
      const panelIdx = side === 0 ? SCULPTED_PANEL_INDEX.DOOR_L : SCULPTED_PANEL_INDEX.DOOR_R
      const boneIdx = side === 0 ? B.DOOR_FL : B.DOOR_FR
      const baseOpen = side === 0 ? fl : fr
      const sign = side === 0 ? -1 : 1
      const art = panelArtScratch[panelIdx]
      if (art.detached) {
        const binding = bindings?.get(car.key, panelIdx) ?? null
        if (binding) {
          writeDetachedPanelMatrix(out, offset + 16 * boneIdx, binding, manifest, origin, car.size)
        } else {
          out.fill(0, offset + 16 * boneIdx, offset + 16 * (boneIdx + 1))
        }
      } else if (!rig[boneIdx]?.present) {
        out.set(rootScratch, offset + 16 * boneIdx)
      } else if (art.intact) {
        pivotBoneMatrix(out, offset + 16 * boneIdx, rootScratch, rig[boneIdx].pivot, UP, sign * baseOpen)
      } else {
        const safeBase = Number.isFinite(baseOpen) ? Math.max(0, baseOpen) : 0
        const effOpen = Math.max(art.doorAjarRad, Math.min(safeBase, art.doorMaxOpenRad))
        composePivotTransformMatrix(
          out,
          offset + 16 * boneIdx,
          rootScratch,
          art.pivot,
          0,
          sign * effOpen,
          art.rotRad[2],
          art.offsetMeters[0],
          art.offsetMeters[1],
          art.offsetMeters[2],
        )
      }
    }

    // Breakaway/articulated body panels (`0..3` -> bones `20..25`: bumpers, hood, tailgate, grille, aux).
    for (let p = 0; p < 4; p++) {
      const spec = SCULPTED_PANELS[p]
      const art = panelArtScratch[p]
      if (art.detached) {
        const binding = bindings?.get(car.key, spec.index) ?? null
        if (binding) {
          const primaryOff = offset + 16 * spec.primaryBone
          writeDetachedPanelMatrix(out, primaryOff, binding, manifest, origin, car.size)
          for (let bi = 0; bi < spec.boneIndices.length; bi++) {
            const bIdx = spec.boneIndices[bi]
            if (bIdx === spec.primaryBone) continue
            out.copyWithin(offset + 16 * bIdx, primaryOff, primaryOff + 16)
          }
        } else {
          for (let bi = 0; bi < spec.boneIndices.length; bi++) {
            const bIdx = spec.boneIndices[bi]
            out.fill(0, offset + 16 * bIdx, offset + 16 * (bIdx + 1))
          }
        }
      } else if (art.intact) {
        for (let bi = 0; bi < spec.boneIndices.length; bi++) {
          out.set(rootScratch, offset + 16 * spec.boneIndices[bi])
        }
      } else {
        const primaryOff = offset + 16 * spec.primaryBone
        composePivotTransformMatrix(
          out,
          primaryOff,
          rootScratch,
          art.pivot,
          art.rotRad[0],
          art.rotRad[1],
          art.rotRad[2],
          art.offsetMeters[0],
          art.offsetMeters[1],
          art.offsetMeters[2],
        )
        if (p === SCULPTED_PANEL_INDEX.FRONT_BUMPER) {
          const k = PANEL_ARTICULATION_BOUNDS.grilleFollowScale
          composePivotTransformMatrix(
            out,
            offset + 16 * B.PANEL_GRILLE_FRONT,
            rootScratch,
            art.pivot,
            art.rotRad[0] * k,
            art.rotRad[1] * k,
            art.rotRad[2] * k,
            art.offsetMeters[0] * k,
            art.offsetMeters[1] * k,
            art.offsetMeters[2] * k,
          )
        } else if (p === SCULPTED_PANEL_INDEX.TAILGATE) {
          out.copyWithin(offset + 16 * B.PANEL_AUX, primaryOff, primaryOff + 16)
        }
      }
    }
  }

  // Rear hinges are independent of the two breakaway front door panels.
  for (let i = B.DOOR_RL; i <= B.DOOR_RR; i++) {
    const left = i === B.DOOR_RL
    const angle = left ? doorOverrides?.rearLeft ?? car.doorRL : doorOverrides?.rearRight ?? car.doorRR
    if (rig[i]?.present && angle && Number.isFinite(angle)) {
      pivotBoneMatrix(out, offset + 16 * i, rootScratch, rig[i].pivot, UP, left ? -angle : angle)
    } else {
      out.set(rootScratch, offset + 16 * i)
    }
  }

  const wheelHealth = damage?.wheelHealth ?? car.wheelHealth ?? null
  const detachedWheelsMask = (((damage?.detachedWheels ?? 0) | (car.detachedWheels ?? 0)) & 0x0f) >>> 0
  // Pre-pack canonical [FL, FR, RL, RR] tireDamage scalars so the wheel loop below can ground flat/shredded hubs (#2168, #2189).
  let tireDamage = damage?.tireDamage
  const tpOffset = offset + L.TIRE_DAMAGE_OFFSET
  if (tireDamage) {
    for (let i = 0; i < 4; i++) {
      const rawTd = tireDamage[i]
      out[tpOffset + i] = Number.isFinite(rawTd) ? Math.max(0, Math.min(TIRE_SCALAR_SHREDDED, rawTd)) : 0
    }
  } else {
    const tp = damage?.tirePressure ?? car.tirePressure ?? null
    const ts = damage?.tireShredded ?? car.tireShredded ?? 0
    const hasShred = typeof ts === 'number' ? (ts & 0x0f) !== 0 : Boolean(ts[0] || ts[1] || ts[2] || ts[3])
    if (tp || hasShred) {
      packTireDamageScalars(
        out,
        offset,
        tp ?? INTACT_TIRE_PRESSURE,
        ts,
        damage?.feet ?? undefined,
        damage?.front ?? car.front ?? 0,
      )
    } else {
      out[tpOffset] = 0
      out[tpOffset + 1] = 0
      out[tpOffset + 2] = 0
      out[tpOffset + 3] = 0
    }
  }
  for (let i = 0; i < 4; i++) {
    const fixed = B.WHEEL_FL + i * 2
    const roll = fixed + 1
    const rotor = B.ROTOR_FL + i
    const corner = w?.[i]
    const fixedBone = rig[fixed]
    const susp = (corner?.susp ?? 0) / cellsPerMeter
    const limit = rig[fixed]?.steerLimitRad ?? Infinity
    const steerRaw = Math.max(-limit, Math.min(limit, corner?.steer ?? 0))
    const steer = -steerRaw
    const rollAngle = corner?.roll ?? 0
    const rotorBone = rig[rotor]
    const hasSeparateRotor = Boolean(rotorBone?.present)
    const cornerDetached = Boolean(corner?.detached) || ((detachedWheelsMask & (1 << i)) !== 0)
    const cornerHealth = wheelHealth && i < wheelHealth.length && Number.isFinite(wheelHealth[i]) ? wheelHealth[i] : 1
    const hasWheelBuckle = cornerDetached || cornerHealth < WHEEL_BUCKLE_HEALTH_THRESHOLD

    if (fixedBone?.present) {
      if (!hasWheelBuckle) {
        pivotBoneMatrix(out, offset + 16 * fixed, rootScratch, fixedBone.pivot, UP, steer, susp)
        pivotBoneMatrix(out, offset + 16 * roll, rootScratch, fixedBone.pivot, UP, steer, susp, rollAngle)
        // Hub-mounted rotors steer and articulate around the steering knuckle (`fixedBone.pivot`).
        pivotBoneMatrix(out, offset + 16 * rotor, rootScratch, fixedBone.pivot, UP, steer, susp, rollAngle)
      } else {
        wheelKinInputScratch.cornerIdx = i
        wheelKinInputScratch.wheelHealth = cornerHealth
        wheelKinInputScratch.detached = cornerDetached
        wheelKinInputScratch.detachedWheels = detachedWheelsMask
        wheelKinInputScratch.rollRad = rollAngle
        wheelKinInputScratch.speedMps = speedMps
        wheelKinInputScratch.grounded = grounded
        wheelKinInputScratch.pivot = fixedBone.pivot
        computeWheelDamageKinematicsInto(wheelKinScratch, wheelKinInputScratch)
        wheelBoneStateScratch.suspMeters = susp
        wheelBoneStateScratch.steer = steerRaw
        wheelBoneStateScratch.steerIncludesToe = Boolean(corner)
        wheelBoneStateScratch.roll = rollAngle
        wheelBoneStateScratch.detached = cornerDetached
        applyWheelBuckleToRigBones(out, offset, rootScratch, rig, i, wheelBoneStateScratch, wheelKinScratch)
        if (cornerDetached && !hasSeparateRotor) {
          // Legacy unsplit wheel asset: blank wheel hub, roll, and rotor slot cleanly.
          out.fill(0, offset + 16 * fixed, offset + 16 * (fixed + 1))
        }
      }
    } else {
      out.set(rootScratch, offset + 16 * fixed)
      out.set(rootScratch, offset + 16 * roll)
      out.set(rootScratch, offset + 16 * rotor)
    }
    out[offset + L.ROTOR_OFFSET + i] = coarse ? 0 : (corner?.heat ?? 0)
  }

  const rigSpec = manifest.rig
  const dialSweep = ((rigSpec?.dialSweepDeg ?? 263) * Math.PI) / 180
  const maxSpeedMph = Math.max(1, rigSpec?.maxSpeedMph ?? 200)
  const maxRpm = Math.max(1000, rigSpec?.maxRpm ?? 9000)
  const idleRpm = Math.max(0, Math.min(maxRpm - 1, rigSpec?.idleRpm ?? 800))
  const steerRatio = rigSpec?.steerRatio ?? 7
  const accelTravel = rigSpec?.accelTravelRad ?? 0.23
  const brakeTravel = rigSpec?.brakeTravelRad ?? 0.18

  const mph = speedKmh / 1.609344

  const steering = rig[B.CABIN_STEERING]
  if (steering?.present) {
    pivotBoneMatrix(out, offset + 16 * B.CABIN_STEERING, rootScratch, steering.pivot, steering.axis, -steerRatio * (st?.steer ?? 0))
  } else {
    out.set(rootScratch, offset + 16 * B.CABIN_STEERING)
  }
  if (coarse) {
    for (let i = B.CABIN_TACH; i <= B.CABIN_PEDAL_BRAKE; i++) {
      out.set(rootScratch, offset + 16 * i)
    }
    out[offset + L.BULBS_OFFSET + 3] = 0
    out[offset + L.DASH_OFFSET] = 0
  } else {
    const rpmFrac = driver
      ? Math.max(0, Math.min(1, (driver.rpm * maxRpm - idleRpm) / Math.max(1, maxRpm - idleRpm)))
      : Math.min(1, speedKmh * 0.0046)
    const speedFrac = Math.min(1, mph / maxSpeedMph)
    const throttle = Math.min(1, Math.max(0, driver?.throttle ?? 0))
    const brake = Math.min(1, Math.max(0, car.lamps?.[0] ?? 0))
    const cabinAngles = [
      -dialSweep * rpmFrac,
      -dialSweep * speedFrac,
      -accelTravel * throttle,
      -brakeTravel * brake,
    ]
    for (let i = 0; i < cabinAngles.length; i++) {
      const boneIdx = B.CABIN_TACH + i
      const b = rig[boneIdx]
      if (b?.present) {
        pivotBoneMatrix(out, offset + 16 * boneIdx, rootScratch, b.pivot, b.axis, cabinAngles[i])
      } else {
        out.set(rootScratch, offset + 16 * boneIdx)
      }
    }
    out[offset + L.BULBS_OFFSET + 3] = Math.min(999, Math.round(mph))
    out[offset + L.DASH_OFFSET] = driver ? (driver.gear > 0 ? 3 : driver.gear < 0 ? 1 : 2) : speedKmh > 1 ? 3 : 0
  }

  out[offset + L.BULBS_OFFSET] = car.lamps?.[2] ?? 0
  out[offset + L.BULBS_OFFSET + 1] = car.lamps?.[0] ?? 0
  out[offset + L.BULBS_OFFSET + 2] = car.lamps?.[1] ?? 0
  writeVehicleSurface(out, offset + L.SURFACE_OFFSET, st?.surface, rain)
  // Pack primary laminated windscreen bullet-hole hub `(paneU, paneV, hitCount)` into unused `dash.yzw`
  // (preserving `dash.x = gear` and the frozen 940-float `SculptedPose` ABI, #2266).
  out[offset + L.DASH_OFFSET + 1] = (deformBits & 8) !== 0 ? bulletGlassScratch[0] : 0
  out[offset + L.DASH_OFFSET + 2] = (deformBits & 8) !== 0 ? bulletGlassScratch[1] : 0
  out[offset + L.DASH_OFFSET + 3] = (deformBits & 8) !== 0 ? bulletGlassScratch[2] : 0
  writeSculptedPaintOverride(out, offset, damage?.paintOverride !== undefined ? damage.paintOverride : (car.paint ?? null))

  const glassCrack = damage?.glassCrack ?? ((deformBits & 1) !== 0 ? glassCrackScratch : undefined)
  let lampDamage = damage?.lampDamage
  if (!lampDamage) {
    const mayHaveLampDamage =
      wrecked ||
      (deformBits & 6) !== 0 ||
      (detachedPanels & 0x03) !== 0 ||
      Boolean(panelHealth && ((panelHealth[0] ?? 1) < 1 || (panelHealth[1] ?? 1) < 1))
    if (mayHaveLampDamage) {
      lampInputScratch.cornerDamage = (deformBits & 2) !== 0 ? cornerDamageScratch : null
      lampInputScratch.deforms = deformListScratch.length > 0 ? deformListScratch : null
      lampInputScratch.panelHealth = panelHealth
      lampInputScratch.detachedPanels = detachedPanels
      lampInputScratch.manifest = manifest
      // Steady: the lens's cracks and shards read it too, and they must not come and go. The light alone flickers, on the
      // shader's own clock (`vehiclePbrLampHealth`) (#2590).
      lampInputScratch.simTimeSec = undefined
      lampInputScratch.carSeed = car.key
      lampInputScratch.wrecked = wrecked
      if (computeLampDamageInto(lampDamageScratch, lampInputScratch)) {
        lampDamage = lampDamageScratch
      }
    }
  }
  // Preserve already-packed `out[tpOffset..tpOffset+3]` tireDamage scalars while writing glassCrack & lampDamage.
  const gp = offset + L.GLASS_CRACK_OFFSET
  const lp = offset + L.LAMP_DAMAGE_OFFSET
  for (let i = 0; i < 4; i++) {
    out[gp + i] = glassCrack ? clamp01(glassCrack[i]) : 0
    out[lp + i] = lampDamage ? clamp01(lampDamage[i]) : 0
  }
  writeSculptedLodDither(out, offset, 0, 0, 0, 0)
  // No plate until the caller asks the register for one (`vehicle-plates.ts`).
  out.fill(0, offset + L.PLATE_OFFSET, offset + L.PLATE_OFFSET + 4)
  writeSculptedStrobe(out, offset, car.loosePart ? null : car.strobe, wrecked)
}

const DEAD_LAMPS: readonly [number, number, number, number] = Object.freeze([1, 1, 1, 1])

/**
 * Populates a full 940-float `SculptedPose` record for a detached sculpted panel sub-mesh retargeted
 * onto its `living/mod.rs:1271` physical rigid body so callers can render it with the parent vehicle's
 * high-detail GLB geometry, `paint` override, and `binding.partMask` via `sculptedVisiblePartRanges`.
 * Detached panels lose electrical power (`bulbs = 0`, `lampDamage = [1, 1, 1, 1]`).
 * Returns `false` (zeroing bones) if the binding is inactive or retired.
 */
export function fillDetachedPanelPose(
  out: Float32Array,
  offset: number,
  binding: DetachedPanelBinding,
  parentCar: Pick<HuskCarPose, 'size' | 'paint'>,
  origin: Vec3,
  manifest: SculptedCarManifest,
  rain = 0,
  glassCrack?: readonly [number, number, number, number] | null,
): boolean {
  const L = SCULPTED_POSE_LAYOUT
  if (!writeDetachedPanelMatrix(out, offset, binding, manifest, origin, parentCar.size)) {
    out.fill(0, offset, offset + L.TOTAL_WORDS)
    return false
  }
  for (let b = 1; b < SCULPTED_BONE_COUNT; b++) {
    out.copyWithin(offset + 16 * b, offset, offset + 16)
  }
  // Seed previous-frame bone matrices to current pose until history tracks the detached body ID.
  out.copyWithin(offset + L.PREV_OFFSET, offset, offset + L.BONE_FLOATS)
  out[offset + L.BULBS_OFFSET] = 0
  out[offset + L.BULBS_OFFSET + 1] = 0
  out[offset + L.BULBS_OFFSET + 2] = 0
  out[offset + L.BULBS_OFFSET + 3] = 0
  writeVehicleSurface(out, offset + L.SURFACE_OFFSET, undefined, rain)
  out[offset + L.ROTOR_OFFSET] = 0
  out[offset + L.ROTOR_OFFSET + 1] = 0
  out[offset + L.ROTOR_OFFSET + 2] = 0
  out[offset + L.ROTOR_OFFSET + 3] = 0
  out[offset + L.DASH_OFFSET] = 0
  out[offset + L.DASH_OFFSET + 1] = 0
  out[offset + L.DASH_OFFSET + 2] = 0
  out[offset + L.DASH_OFFSET + 3] = 0
  writeSculptedPaintOverride(out, offset, parentCar.paint ?? null)
  damageScalarsScratch.glassCrack = glassCrack ?? undefined
  damageScalarsScratch.lampDamage = DEAD_LAMPS
  damageScalarsScratch.tireDamage = undefined
  writeSculptedDamageScalars(out, offset, damageScalarsScratch)
  writeSculptedLodDither(out, offset, 0, 0, 0, 0)
  out.fill(0, offset + L.PLATE_OFFSET, offset + L.PLATE_OFFSET + 4)
  writeSculptedStrobe(out, offset, null, true)
  return true
}

/** Builds a `DriverDoor` description in body-center cells from a rig door bone and manifest dimensions. */
export function sculptedDriverDoor(
  bone: SculptedRigBone,
  manifest: SculptedCarManifest,
): DriverDoor {
  const { cellsPerMeter } = sculptedCarFit(manifest)
  const d = manifest.door
  return {
    hinge: [bone.pivot[0] * cellsPerMeter, bone.pivot[1] * cellsPerMeter, bone.pivot[2] * cellsPerMeter],
    openRadians: bone.openRadians > 0 ? bone.openRadians : ((d.defaultOpenDegrees ?? 62) * Math.PI) / 180,
    length: d.lengthMeters * cellsPerMeter,
    top: d.topMeters * cellsPerMeter,
    outer: [d.outerMeters[0] * cellsPerMeter, d.outerMeters[1] * cellsPerMeter, d.outerMeters[2] * cellsPerMeter],
    inner: [d.innerMeters[0] * cellsPerMeter, d.innerMeters[1] * cellsPerMeter, d.innerMeters[2] * cellsPerMeter],
  }
}

/**
 * A rear door, which no car describes: its length is measured off the panel's own vertices (`back`, where they end, in
 * metres: `rearDoorEdges`), and the grip is where the front door has its own, at the panel's free edge. The rail is one
 * height along the side of the car.
 */
export function sculptedRearDoor(
  bone: SculptedRigBone,
  back: number,
  manifest: SculptedCarManifest,
): DriverDoor | undefined {
  const front = sculptedDriverDoor(bone, manifest)
  const length = (bone.pivot[0] - back) * sculptedCarFit(manifest).cellsPerMeter
  if (!(length > 4 && length < 20)) return undefined
  const k = length / front.length
  return { ...front, length, outer: [length - (front.length - front.outer[0]), front.outer[1], front.outer[2]], inner: [front.inner[0] * k, front.inner[1], front.inner[2]] }
}

/**
 * The floor under the other seats, in local vehicle cells, where the car's cabin gives them: as far from the driver's as
 * the hips are. Each by the name the world gives it for where it is (`seatsOf`): a cabin lists its seats in any order.
 */
export function sculptedSeatPlaces(size: Vec3, manifest: SculptedCarManifest): { front?: Vec3; rearLeft?: Vec3; rearRight?: Vec3 } {
  const { cellsPerMeter } = sculptedCarFit(manifest)
  const { seatOffsetMeters: floor, seatsMeters: hips = [] } = manifest.cabin
  const seats = hips.map((at): Vec3 => {
    const metres = (k: 0 | 1 | 2) => (floor[k] + at[k] - hips[0][k]) * cellsPerMeter
    return [size[0] / 2 + metres(0), metres(1), size[2] / 2 + metres(2)]
  })
  const places: { front?: Vec3; rearLeft?: Vec3; rearRight?: Vec3 } = {}
  // (`n` past the list: a seat worked out from the size, which this cabin does not have.)
  if (seats.length) for (const { seat, n } of seatsOf({ scheme: 'drive', size, seats, motor: { front: 0 } })) {
    if (n < seats.length && (seat === 'front' || seat === 'rearLeft' || seat === 'rearRight')) places[seat] = seats[n]
  }
  return places
}

/** Computes driver cabin seat bounds in local vehicle cells from `manifest.cabin`. */
export function sculptedDriverCabin<T extends { readonly seat: Vec3; readonly floorY: number; readonly ceilY: number; readonly halfW: number }>(
  size: Vec3,
  baseCabin: T,
  manifest: SculptedCarManifest,
): T {
  const { cellsPerMeter } = sculptedCarFit(manifest)
  const c = manifest.cabin
  const floorY = c.floorYMeters * cellsPerMeter
  return {
    ...baseCabin,
    seat: [
      size[0] * 0.5 + c.seatOffsetMeters[0] * cellsPerMeter,
      c.seatOffsetMeters[1] * cellsPerMeter,
      size[2] * 0.5 + c.seatOffsetMeters[2] * cellsPerMeter,
    ],
    floorY,
    ceilY: floorY + c.ceilHeightCells,
    halfW: c.halfWidthCells,
  }
}

/** Computes left and right steering-wheel grip targets in local vehicle cells from `manifest.cabin.steeringWheel`. */
export function sculptedSteeringGripLocal(
  size: Vec3,
  steerRad: number,
  manifest: SculptedCarManifest,
): { readonly left: Vec3; readonly right: Vec3 } | null {
  const sw = manifest.cabin.steeringWheel
  if (!sw) return null
  const { cellsPerMeter } = sculptedCarFit(manifest)
  const turn = Math.max(-sw.maxTurnRad, Math.min(sw.maxTurnRad, sw.steerRatio * steerRad))
  const axial = sw.gripOffsetMeters ?? 0
  const grip = (side: -1 | 1): Vec3 => {
    // Positive rotation about the forward column takes the top of the rim toward +Z.
    const a = sw.baseAngleRad - side * turn
    const h = sw.radiusMeters * Math.sin(a)
    const z = side * sw.radiusMeters * Math.cos(a)
    return [
      size[0] * 0.5 + (sw.centerMeters[0] + sw.tiltCos * axial + sw.tiltSin * h) * cellsPerMeter,
      (sw.centerMeters[1] - sw.tiltSin * axial + sw.tiltCos * h) * cellsPerMeter,
      size[2] * 0.5 + (sw.centerMeters[2] + z) * cellsPerMeter,
    ]
  }
  return { left: grip(-1), right: grip(1) }
}
