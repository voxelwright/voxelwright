// Vehicle-agnostic sculpted-car breakaway panels, progressive hinge buckling/rattle,
// physical detached-body bone retargeting, and asymmetric headlight/taillight failure (#2184).
// Zero Rust ABI changes, zero DOM/WebGPU dependencies, zero vehicle-specific constants,
// and zero per-frame steady-state allocations on hot paths.
import {
  CRASH_IMPACT_FLOATS,
  CRASH_IMPACT_LANES,
  impactSeverity,
  type DeformState,
} from './crash-field.ts'
import { SCULPTED_BONE, type SculptedRigBone } from './sculpted-car-decode.ts'
import { sculptedCarFit, type SculptedCarManifest, type Vec3 } from './sculpted-car-manifest.ts'
import type { SkinClip } from './told.ts'
import {
  parseDetachedPanelSkinClip,
  SCULPTED_PANEL_COUNT,
  SCULPTED_PANEL_INDEX,
  SCULPTED_PANELS,
  type SculptedPanelIndex,
  type SculptedPanelName,
} from './vehicle-damage-map.ts'

/** Authoritative `vehicle.rs` `panel_health` threshold below which unlatch, sag, fold, and rattle begin. */
export const PANEL_BUCKLE_START_HEALTH = 0.75
/** Authoritative `vehicle.rs` `panel_health` floor at which pre-detachment buckle/sag reaches full travel. */
export const PANEL_BUCKLE_MIN_HEALTH = 0.05
/** Moderate per-corner lamp severity onset for deterministic electrical flicker (`0.35..0.75`). */
export const LAMP_FLICKER_MIN = 0.35
/** Heavy per-corner lamp severity threshold at which the lamp dies cleanly (`lampDamage -> 1.0`). */
export const LAMP_KILL_THRESHOLD = 0.75
/** Fixed spring substep matching `engine/core` `STEP = 1/120 s` for frame-rate-independent hinge bounce. */
export const PANEL_SPRING_SUBSTEP_SEC = 1 / 120
/** Maximum clamped `dtSec` accepted per spring step (matching `engine/core` `world_dt` 0.1 s cap). */
export const PANEL_SPRING_MAX_DT_SEC = 0.1
/** Grace ticks before retiring an unbound detached-panel `SKIN_CLIP` whose `BORN` never arrived. */
export const DETACHED_PANEL_WAIT_TICKS = 4

/** Single-owner mechanical travel limits for progressive hinge buckling/sag/rattle (radians / meters). */
export const PANEL_ARTICULATION_BOUNDS = Object.freeze({
  hoodMaxLiftRad: 0.78,
  bumperMaxRollRad: 0.28,
  bumperMaxPitchRad: 0.10,
  bumperMaxDropMeters: 0.12,
  grilleFollowScale: 0.55,
  tailgateMaxLiftRad: 0.48,
  lidMaxLeanRad: 0.07,
  doorMaxAjarRad: 0.28,
  doorMaxSagPitchRad: 0.035,
  doorOutwardClearanceMeters: 0.008,
})

export type PanelHealth6 = readonly [number, number, number, number, number, number]
export type LampDamage4 = [number, number, number, number]

export interface VehiclePanelKinematics {
  /** Forward ground speed in 10 cm world cells/s (takes precedence over `speedKmh` when finite). */
  readonly speedCellsPerSec?: number
  /** Forward ground speed in km/h (converted via `kmh / 0.36` when `speedCellsPerSec` is omitted). */
  readonly speedKmh?: number
  /** Vehicle-local linear acceleration `[ax, ay, az]` in cells/s² (`+x` fwd, `+y` up, `+z` right). */
  readonly linearAccel?: Vec3
  /** Vehicle-local angular acceleration `[wx, wy, wz]` in rad/s² (`roll`, `yaw`, `pitch`). */
  readonly angularAccel?: Vec3
  /** Vertical road-bump pulse (`0..1` normalized `LIVE.roadPulse` or positive bump impulse). */
  readonly roadPulse?: number
  /** Step delta time in seconds for stateful spring integration (clamped to `[0, 0.1]`). */
  readonly dtSec?: number
  /** Monotonic simulation time in seconds (deterministic; never wall-clock or non-deterministic RNG). */
  readonly simTimeSec?: number
  /** Optional monotonic integer frame counter guarding spring integration to at most once per frame (idempotent across LOD cross-fade & shadow fills). */
  readonly frameNo?: number
}

/** Evaluated local hinge/mount articulation for one of the 6 authoritative `vehicle.rs` panels. */
export interface PanelArticulation {
  readonly panelIndex: SculptedPanelIndex
  /** True when the panel is intact (`health >= 0.75` and not detached) -> exact identity/rest pose. */
  intact: boolean
  /** True when authoritative `detachedPanels` bit `panelIndex` is set. */
  detached: boolean
  /** Normalized pre-detachment buckle progress in `[0, 1]` (`0` at `>= 0.75`, `1` at `<= 0.05`). */
  buckle: number
  /** Hinge/mount pivot in authored GLB meters (`+x` fwd, `+y` up, `+z` right). */
  readonly pivot: [number, number, number]
  /** Local Euler angles around `pivot`: `[rx (roll), ry (yaw), rz (pitch)]` in radians. */
  readonly rotRad: [number, number, number]
  /** Local translation offset at `pivot`: `[tx, ty, tz]` in authored GLB meters. */
  readonly offsetMeters: [number, number, number]
  /** For doors (`panelIdx = 4, 5`): outward ajar/rattle minimum angle in radians (`>= 0`, cabin-safe). */
  doorAjarRad: number
  /** For doors (`panelIdx = 4, 5`): bent-hinge maximum swing ceiling in radians (`0` = no jam cap). */
  doorMaxOpenRad: number
}

export type PanelArticulation6 = readonly [
  PanelArticulation,
  PanelArticulation,
  PanelArticulation,
  PanelArticulation,
  PanelArticulation,
  PanelArticulation,
]

/** Per-car spring-damped hinge oscillator state for the 6 authoritative panels (48 bytes typed arrays). */
export interface PanelSpringState {
  readonly angle: Float32Array
  readonly velocity: Float32Array
  /** Bitmask of panels `0..5` whose spring position has been seeded to their damaged equilibrium. */
  initializedMask: number
  /** Frame counter stamped on use for LRU eviction. */
  lastSeenFrame: number
  /** Last `frameNo` integrated (`-1` when unstepped); prevents double-stepping on LOD cross-fade / shadow fills. */
  lastSteppedFrame: number
  /** Bitmask of panels `0..5` already stepped during `lastSteppedFrame`. */
  lastSteppedMask: number
}

/** Minimal physical detached rigid-body handle compatible with `Piece` (zero GPU dependencies). */
export interface DetachedPhysicalBody {
  pos: [number, number, number]
  rot: [number, number, number, number]
  readonly born: {
    readonly com: readonly [number, number, number]
    readonly low?: readonly [number, number, number]
    readonly size?: readonly [number, number, number]
  }
  meshDrawn?: boolean
}

/** Active binding mapping `(carId, panelIndex)` -> `living/mod.rs:1271` physical detached rigid body. */
export interface DetachedPanelBinding {
  readonly carId: number
  readonly panelIndex: SculptedPanelIndex
  readonly panelName: SculptedPanelName
  /** 32-bit sculpted `partMask` isolating ONLY this panel's `partRanges` (e.g. `1 << HOOD`). */
  readonly partMask: number
  /** Primary frozen 28-bone index (`20..23` for body panels, `1..2` for doors). */
  readonly primaryBone: number
  /** All frozen 28-bone indices carried by this panel (`[20, 24]` for frontBumper+grille, `[23, 25]` for tailgate+aux). */
  readonly boneIndices: readonly number[]
  /** Authoritative physical detached rigid-body ID spawned by `living/mod.rs:1271`. */
  readonly bodyId: number
  /** Offset from parent car's original uncropped `orig_born` to detached body's `born` (`SKIN_CLIP.off`, 10 cm cells; refreshed on subsequent carves). */
  readonly clipOff: [number, number, number]
  /** Detached body's coarse voxel bounding size (`SKIN_CLIP.size`, 10 cm cells; refreshed on subsequent carves). */
  readonly clipSize: [number, number, number]
  /** Parent car's original coarse box size `[sx, sy, sz]` (10 cm cells), when known. */
  parentSize: [number, number, number] | null
  /** Live physical rigid-body `Piece` handle while active, or `null` while pending/retired. */
  piece: DetachedPhysicalBody | null
  /** True while bound to a live physical body and not retired. */
  active: boolean
  /** True while this binding owns `piece.meshDrawn = true` coarse-voxel suppression. */
  suppressesVoxel: boolean
  /** True after parent vehicle repair detaches this still-live debris body from `byCar` so it keeps rendering sculpted until despawn. */
  orphanedFromParent: boolean
  /** True once `piece` has been observed live at least once (matches `living/controller.ts` grace window). */
  seenOnce: boolean
  /** Consecutive sync ticks spent awaiting `BORN` before retiring an orphan `SKIN_CLIP`. */
  waitTicks: number
}

export type DetachedRetireReason = 'despawn' | 'repair' | 'replaced' | 'clear'

export interface DetachedPanelLookup {
  get(carId: number, panelIndex: SculptedPanelIndex): DetachedPanelBinding | null
}

export interface DetachedPanelTrackerOptions {
  /** Optional callback fired whenever a binding retires (despawn, repair, replacement, or clear). */
  readonly onRetire?: (binding: DetachedPanelBinding, reason: DetachedRetireReason) => void
  /** Suppress duplicate coarse voxel drawing (`piece.meshDrawn = true`) while covered (default `true`). */
  readonly suppressVoxel?: boolean
}

export type DeformDamageLike = Pick<
  DeformState,
  'cornerDamage' | 'impacts' | 'impactCount' | 'fineSize' | 'per' | 'front'
>

export interface LampDamageInput {
  /** Optional pre-merged per-corner damage `[FL, FR, RL, RR]` in `[0, 1]`. */
  readonly cornerDamage?: ArrayLike<number> | null
  /** Optional single `DeformState` (for `cornerDamage` + local impact proximity). */
  readonly deform?: Partial<DeformDamageLike> | null
  /** Optional list of `DeformState`s across `car.hide` pieces. */
  readonly deforms?: readonly (Partial<DeformDamageLike> | null | undefined)[] | null
  /** Authoritative 6-panel health `[frontBumper, rearBumper, hood, tailgate, doorL, doorR]`. */
  readonly panelHealth?: ArrayLike<number> | null
  /** Authoritative 6-bit `detached_panels` mask (`bit 0 = frontBumper`, `bit 1 = rearBumper`). */
  readonly detachedPanels?: number
  /** Sculpted vehicle manifest supplying exact vehicle-agnostic `lamps.{headMeters, tailMeters}`. */
  readonly manifest?: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters' | 'lamps'> | null
  /**
   * Optional monotonic simulation clock in seconds for deterministic CPU electrical flicker (`[0.35, 0.75)`).
   * When omitted or non-finite, writes steady severity (`1.0` at `>= 0.75`) so `vehicle-pbr-lights.ts`
   * flickers smoothly on shader `g.time` instead of freezing at `t = 0`.
   */
  readonly simTimeSec?: number
  /** Stable per-car deterministic seed (`car.key`). */
  readonly carSeed?: number
  /** True when vehicle is wrecked (kills all 4 lamps cleanly). */
  readonly wrecked?: boolean
}

export interface EvaluatePanelsParams {
  readonly panelHealth?: ArrayLike<number> | null
  readonly detachedPanels?: number
  readonly cornerDamage?: ArrayLike<number> | null
  readonly kinematics?: VehiclePanelKinematics | null
  readonly rig?: readonly SculptedRigBone[] | null
  readonly manifest: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters' | 'lamps' | 'door' | 'cabin'>
  readonly carSize?: Vec3 | null
  readonly carKey?: number
  readonly springState?: PanelSpringState | null
  /** Optional fallback forward speed in km/h (used when `kinematics` omits speed). */
  readonly fallbackSpeedKmh?: number
}

type Mat = Float32Array | Float64Array

const clamp = (v: number, lo: number, hi: number): number => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo)
const clamp01 = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0)
const clampHealth = (v: number): number => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 1)
const finite3 = (v: ArrayLike<number> | null | undefined): v is Vec3 =>
  Boolean(v && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]))
const finite4 = (v: ArrayLike<number> | null | undefined): v is readonly [number, number, number, number] =>
  Boolean(v && Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]) && Number.isFinite(v[3]))

const ZERO_ORIGIN: Vec3 = Object.freeze([0, 0, 0])

/**
 * Computes monotonic pre-detachment buckle progress in `[0, 1]` from authoritative `panel_health`:
 * - `health >= 0.75` (`PANEL_BUCKLE_START_HEALTH`): exact `0` (latch holds, zero articulation).
 * - `0.05 < health < 0.75`: smooth monotonic ramp `wear * (0.65 + 0.35 * wear)`.
 * - `health <= 0.05` (`PANEL_BUCKLE_MIN_HEALTH`): clamped `1`.
 */
export function panelBuckleProgress(health: number): number {
  const h = clampHealth(health)
  if (h >= PANEL_BUCKLE_START_HEALTH) return 0
  const span = PANEL_BUCKLE_START_HEALTH - PANEL_BUCKLE_MIN_HEALTH
  const wear = clamp01((PANEL_BUCKLE_START_HEALTH - h) / span)
  return wear * (0.65 + 0.35 * wear)
}

/** Returns true when `panelHealth` or `detachedPanels` requires non-rest panel bone evaluation. */
export function hasActivePanelDamage(
  panelHealth: ArrayLike<number> | null | undefined,
  detachedPanels = 0,
): boolean {
  if ((detachedPanels & 0x3f) !== 0) return true
  if (!panelHealth) return false
  const n = Math.min(SCULPTED_PANEL_COUNT, panelHealth.length)
  for (let i = 0; i < n; i++) {
    const h = panelHealth[i]
    if (Number.isFinite(h) && h < PANEL_BUCKLE_START_HEALTH) return true
  }
  return false
}

/** Creates a fresh per-car 6-panel spring oscillator state (`48` bytes typed arrays). */
export function createPanelSpringState(): PanelSpringState {
  return {
    angle: new Float32Array(SCULPTED_PANEL_COUNT),
    velocity: new Float32Array(SCULPTED_PANEL_COUNT),
    initializedMask: 0,
    lastSeenFrame: 0,
    lastSteppedFrame: -1,
    lastSteppedMask: 0,
  }
}

/** Resets one panel (or all 6 panels when `panelIndex` is omitted) back to clean rest state (e.g. on repair). */
export function resetPanelSpringState(state: PanelSpringState, panelIndex?: SculptedPanelIndex): void {
  if (panelIndex === undefined) {
    state.angle.fill(0)
    state.velocity.fill(0)
    state.initializedMask = 0
    state.lastSteppedFrame = -1
    state.lastSteppedMask = 0
    return
  }
  state.angle[panelIndex] = 0
  state.velocity[panelIndex] = 0
  state.initializedMask &= ~(1 << panelIndex)
  state.lastSteppedMask &= ~(1 << panelIndex)
}

/** Pooled per-car spring-state registry with repair reset and LRU eviction. */
export class PanelSpringTracker {
  readonly #states = new Map<number, PanelSpringState>()

  get size(): number {
    return this.#states.size
  }

  get(carKey: number): PanelSpringState | null {
    return this.#states.get(carKey) ?? null
  }

  getOrCreate(carKey: number, frameNo = 0): PanelSpringState {
    let st = this.#states.get(carKey)
    if (!st) {
      st = createPanelSpringState()
      this.#states.set(carKey, st)
    }
    st.lastSeenFrame = frameNo
    return st
  }

  resetCar(carKey: number): void {
    const st = this.#states.get(carKey)
    if (st) resetPanelSpringState(st)
  }

  deleteCar(carKey: number): boolean {
    return this.#states.delete(carKey)
  }

  prune(minFrame: number): number {
    let removed = 0
    for (const [key, st] of this.#states) {
      if (st.lastSeenFrame < minFrame) {
        this.#states.delete(key)
        removed++
      }
    }
    return removed
  }

  clear(): void {
    this.#states.clear()
  }
}

/**
 * Advances one 1-DOF damped panel hinge spring (`x'' + 2*zeta*omega*x' + omega^2*(x - target) = extAccel`)
 * using fixed `PANEL_SPRING_SUBSTEP_SEC = 1/120 s` semi-implicit Euler substeps so 30/60/120 fps
 * produce identical rate-independent bounce, strictly bounded to `[minVal, maxVal]`.
 * When a finite `frameNo` is passed, stepping is strictly idempotent within that frame so multiple fills
 * (e.g. LOD cross-fade tiers + shadow pass) advance the spring once and receive bit-identical angles.
 */
export function stepDampedPanelSpring(
  state: PanelSpringState,
  panelIndex: SculptedPanelIndex,
  target: number,
  extAccel: number,
  omega: number,
  zeta: number,
  minVal: number,
  maxVal: number,
  dtSec: number,
  restitution = 0.28,
  frameNo?: number,
): number {
  const lo = Number.isFinite(minVal) ? minVal : 0
  const hi = Number.isFinite(maxVal) && maxVal >= lo ? maxVal : lo
  const eq = clamp(target, lo, hi)
  const bit = 1 << panelIndex
  const hasFrame = frameNo !== undefined && Number.isFinite(frameNo)
  if (hasFrame) {
    if (state.lastSteppedFrame === frameNo && (state.lastSteppedMask & bit) !== 0) {
      const cached = state.angle[panelIndex]
      return clamp(Number.isFinite(cached) ? cached : eq, lo, hi)
    }
    if (state.lastSteppedFrame !== frameNo) {
      state.lastSteppedFrame = frameNo
      state.lastSteppedMask = 0
    }
    state.lastSeenFrame = frameNo
  }
  let x = state.angle[panelIndex]
  let v = state.velocity[panelIndex]
  if ((state.initializedMask & bit) === 0 || !Number.isFinite(x) || !Number.isFinite(v)) {
    x = eq
    v = 0
    state.initializedMask |= bit
  }
  const dt = clamp(dtSec, 0, PANEL_SPRING_MAX_DT_SEC)
  if (dt <= 0) {
    x = clamp(x, lo, hi)
    state.angle[panelIndex] = x
    state.velocity[panelIndex] = v
    if (hasFrame) state.lastSteppedMask |= bit
    return state.angle[panelIndex]
  }
  const w = clamp(omega, 1, 40)
  const z = clamp(zeta, 0.08, 1.5)
  const force = clamp(extAccel, -160, 160)
  const rest = clamp(restitution, 0, 0.75)
  const w2 = w * w
  const damp = 2 * z * w
  const steps = Math.max(1, Math.ceil(dt / PANEL_SPRING_SUBSTEP_SEC))
  const h = dt / steps
  for (let s = 0; s < steps; s++) {
    const acc = -w2 * (x - eq) - damp * v + force
    v = clamp(v + acc * h, -25, 25)
    x += v * h
    if (x < lo) {
      x = lo
      if (v < 0) v = -v * rest
    } else if (x > hi) {
      x = hi
      if (v > 0) v = -v * rest
    }
  }
  state.angle[panelIndex] = x
  state.velocity[panelIndex] = v
  if (hasFrame) state.lastSteppedMask |= bit
  return state.angle[panelIndex]
}

/** Allocates a reusable 6-panel articulation scratch tuple for zero-allocation per-frame evaluation. */
export function createPanelArticulationScratch(): PanelArticulation6 {
  const make = (panelIndex: SculptedPanelIndex): PanelArticulation => ({
    panelIndex,
    intact: true,
    detached: false,
    buckle: 0,
    pivot: [0, 0, 0],
    rotRad: [0, 0, 0],
    offsetMeters: [0, 0, 0],
    doorAjarRad: 0,
    doorMaxOpenRad: 0,
  })
  return [make(0), make(1), make(2), make(3), make(4), make(5)]
}

function resetArticulation(art: PanelArticulation, detached: boolean): void {
  art.intact = !detached
  art.detached = detached
  art.buckle = 0
  art.pivot[0] = 0; art.pivot[1] = 0; art.pivot[2] = 0
  art.rotRad[0] = 0; art.rotRad[1] = 0; art.rotRad[2] = 0
  art.offsetMeters[0] = 0; art.offsetMeters[1] = 0; art.offsetMeters[2] = 0
  art.doorAjarRad = 0
  art.doorMaxOpenRad = 0
}

function hasNonZeroPivot(bone: SculptedRigBone | undefined): boolean {
  if (!bone?.present) return false
  const p = bone.pivot
  return finite3(p) && Math.hypot(p[0], p[1], p[2]) > 1e-4
}

/**
 * Evaluates progressive hinge buckling, unlatch, corner sag, airflow hood lift, and spring-damped
 * rattle for all 6 authoritative `vehicle.rs` panels into caller-owned `out` (zero allocations).
 */
export function evaluateVehiclePanelsInto(
  out: PanelArticulation6,
  params: EvaluatePanelsParams,
): PanelArticulation6 {
  const { manifest, panelHealth, rig, springState } = params
  const detachedBits = (params.detachedPanels ?? 0) & 0x3f
  const kin = params.kinematics
  const cd = params.cornerDamage
  const carKey = Number.isFinite(params.carKey) ? (params.carKey as number) : 0

  const { cellsPerMeter } = sculptedCarFit(manifest)
  const halfLen = Math.max(0.5, manifest.authoredLengthMeters * 0.5)
  const halfW =
    params.carSize && finite3(params.carSize) && params.carSize[2] > 0
      ? params.carSize[2] / (2 * cellsPerMeter)
      : Math.max(Math.abs(manifest.lamps.headMeters[2]), Math.abs(manifest.lamps.tailMeters[2]), 0.5) / 0.72
  const heightM =
    params.carSize && finite3(params.carSize) && params.carSize[1] > 0
      ? params.carSize[1] / cellsPerMeter
      : Math.max(manifest.door.topMeters * 1.35, 1.35)

  // Resolve kinematics in consistent physical units (m/s, cells/s², rad/s², seconds).
  const speedCells =
    kin?.speedCellsPerSec !== undefined && Number.isFinite(kin.speedCellsPerSec)
      ? Math.abs(kin.speedCellsPerSec)
      : kin?.speedKmh !== undefined && Number.isFinite(kin.speedKmh)
        ? Math.abs(kin.speedKmh) / 0.36
        : params.fallbackSpeedKmh !== undefined && Number.isFinite(params.fallbackSpeedKmh)
          ? Math.abs(params.fallbackSpeedKmh) / 0.36
          : 0
  const speedMps = Math.min(85, speedCells * 0.1)
  const aeroNorm = Math.min(1, (speedMps / 35) * (speedMps / 35))
  const ax = kin?.linearAccel && Number.isFinite(kin.linearAccel[0]) ? clamp(kin.linearAccel[0], -400, 400) : 0
  const ay = kin?.linearAccel && Number.isFinite(kin.linearAccel[1]) ? clamp(kin.linearAccel[1], -400, 400) : 0
  const az = kin?.linearAccel && Number.isFinite(kin.linearAccel[2]) ? clamp(kin.linearAccel[2], -400, 400) : 0
  const wx = kin?.angularAccel && Number.isFinite(kin.angularAccel[0]) ? clamp(kin.angularAccel[0], -40, 40) : 0
  const wy = kin?.angularAccel && Number.isFinite(kin.angularAccel[1]) ? clamp(kin.angularAccel[1], -40, 40) : 0
  const wz = kin?.angularAccel && Number.isFinite(kin.angularAccel[2]) ? clamp(kin.angularAccel[2], -40, 40) : 0
  const roadPulse = clamp(kin?.roadPulse ?? 0, 0, 2)
  const dtSec = clamp(kin?.dtSec ?? 0, 0, PANEL_SPRING_MAX_DT_SEC)
  const simTimeSec = Number.isFinite(kin?.simTimeSec) ? (kin!.simTimeSec as number) : 0
  const frameNo = kin?.frameNo !== undefined && Number.isFinite(kin.frameNo) ? kin.frameNo : undefined
  const seedPhase = ((carKey * 2654435761) >>> 0) * (1 / 4294967296) * Math.PI * 2
  const B = PANEL_ARTICULATION_BOUNDS
  // A sprung lid never sits square: it leans to the side struck hardest, or to one the car keeps (#2590).
  const lidLean = (left: number, right: number): -1 | 1 =>
    left > right + 0.02 ? -1 : right > left + 0.02 ? 1 : (Math.abs(Math.trunc(carKey)) & 1) === 0 ? 1 : -1

  for (let p = 0; p < SCULPTED_PANEL_COUNT; p++) {
    const panelIdx = p as SculptedPanelIndex
    const art = out[panelIdx]
    const detached = (detachedBits & (1 << panelIdx)) !== 0
    if (detached) {
      resetArticulation(art, true)
      if (springState) resetPanelSpringState(springState, panelIdx)
      continue
    }
    const rawHealth = panelHealth && panelIdx < panelHealth.length ? panelHealth[panelIdx] : 1
    const buckle = panelBuckleProgress(rawHealth)
    if (buckle <= 0) {
      resetArticulation(art, false)
      if (springState) resetPanelSpringState(springState, panelIdx)
      continue
    }

    art.intact = false
    art.detached = false
    art.buckle = buckle
    art.rotRad[0] = 0; art.rotRad[1] = 0; art.rotRad[2] = 0
    art.offsetMeters[0] = 0; art.offsetMeters[1] = 0; art.offsetMeters[2] = 0
    art.doorAjarRad = 0
    art.doorMaxOpenRad = 0

    if (panelIdx === SCULPTED_PANEL_INDEX.FRONT_BUMPER || panelIdx === SCULPTED_PANEL_INDEX.REAR_BUMPER) {
      const isFront = panelIdx === SCULPTED_PANEL_INDEX.FRONT_BUMPER
      const leftCorner = cd ? clamp01(cd[isFront ? 0 : 2] ?? 0) : 0
      const rightCorner = cd ? clamp01(cd[isFront ? 1 : 3] ?? 0) : 0
      // Determine which mount failed so the damaged corner droops lower while the intact side anchors.
      let failSide: -1 | 1
      if (leftCorner > rightCorner + 0.02) failSide = -1
      else if (rightCorner > leftCorner + 0.02) failSide = 1
      else failSide = (((Math.abs(Math.trunc(carKey)) + panelIdx) & 1) === 0 ? -1 : 1)

      const bone = rig?.[isFront ? SCULPTED_BONE.PANEL_FRONT_BUMPER : SCULPTED_BONE.PANEL_REAR_BUMPER]
      // Always anchor laterally at the surviving mount so the intact corner stays pinned rather than rising.
      const mountZ = -failSide * halfW * 0.65
      if (hasNonZeroPivot(bone)) {
        art.pivot[0] = bone!.pivot[0]
        art.pivot[1] = bone!.pivot[1]
        art.pivot[2] = mountZ
      } else {
        art.pivot[0] = (isFront ? 1 : -1) * halfLen * 0.80
        art.pivot[1] = heightM * (isFront ? 0.30 : 0.32)
        art.pivot[2] = mountZ
      }

      const targetDroop = buckle * (0.045 + 0.145 * buckle)
      const bumpExcite = roadPulse * 14 * buckle + (-ay * 0.04 + az * 0.025 * failSide + wx * 0.35 * failSide) * buckle
      // Fixed angular frequency (amplitude modulated by speed) avoids phase jumps during acceleration.
      const flutter =
        speedMps > 1
          ? Math.sin(simTimeSec * (15.5 + panelIdx * 2.7) + seedPhase) * 0.018 * buckle * Math.min(1, speedMps / 22)
          : 0
      const droopMag =
        springState && dtSec > 0
          ? stepDampedPanelSpring(
              springState,
              panelIdx,
              targetDroop + flutter,
              bumpExcite,
              15.5,
              0.34,
              0,
              B.bumperMaxRollRad,
              dtSec,
              0.2,
              frameNo,
            )
          : clamp(targetDroop + flutter + bumpExcite / (15.5 * 15.5), 0, B.bumperMaxRollRad)

      // Roll around +X about surviving mount: R_x(failSide * droopMag) lowers the failed corner strictly downward.
      art.rotRad[0] = failSide * droopMag
      // Slight downward lip pitch (front bumper dx > 0 -> negative rz drops tip; rear bumper dx < 0 -> positive rz drops tip).
      art.rotRad[2] = clamp((isFront ? -1 : 1) * buckle * 0.055 * (0.7 + 0.3 * (droopMag / B.bumperMaxRollRad)), -B.bumperMaxPitchRad, B.bumperMaxPitchRad)
      art.offsetMeters[1] = -clamp(buckle * 0.065 + droopMag * 0.12, 0, B.bumperMaxDropMeters)
    } else if (panelIdx === SCULPTED_PANEL_INDEX.HOOD) {
      const bone = rig?.[SCULPTED_BONE.PANEL_HOOD]
      if (hasNonZeroPivot(bone)) {
        art.pivot[0] = bone!.pivot[0]
        art.pivot[1] = bone!.pivot[1]
        art.pivot[2] = bone!.pivot[2]
      } else {
        art.pivot[0] = halfLen * 0.44
        art.pivot[1] = heightM * 0.62
        art.pivot[2] = 0
      }

      const staticUnlatch = 0.035 + 0.22 * buckle
      const aeroLift = buckle * aeroNorm * 0.42
      const buffet =
        speedMps > 2
          ? Math.sin(simTimeSec * 11.3 + seedPhase + 1.1) * 0.032 * buckle * (0.35 + 0.65 * aeroNorm)
          : 0
      const targetLift = clamp(staticUnlatch + aeroLift + buffet, 0, B.hoodMaxLiftRad)
      // Vertical road bumps, braking deceleration (-ax), and pitch acceleration (+wz) bounce the unlatched hood.
      const extAccel = (roadPulse * 24 + (-ay * 0.06 - ax * 0.035 + wz * 0.65)) * buckle
      const liftRad =
        springState && dtSec > 0
          ? stepDampedPanelSpring(
              springState,
              panelIdx,
              targetLift,
              extAccel,
              14.0,
              0.28,
              0,
              B.hoodMaxLiftRad,
              dtSec,
              0.30,
              frameNo,
            )
          : clamp(targetLift + extAccel / (14.0 * 14.0), 0, B.hoodMaxLiftRad)

      // Positive rotation around +Z at rear cowl hinge lifts front edge (dx > 0) upward (+Y).
      art.rotRad[2] = liftRad
      art.rotRad[0] = lidLean(cd ? clamp01(cd[0] ?? 0) : 0, cd ? clamp01(cd[1] ?? 0) : 0) * B.lidMaxLeanRad * buckle
    } else if (panelIdx === SCULPTED_PANEL_INDEX.TAILGATE) {
      const bone = rig?.[SCULPTED_BONE.PANEL_TAILGATE]
      if (hasNonZeroPivot(bone)) {
        art.pivot[0] = bone!.pivot[0]
        art.pivot[1] = bone!.pivot[1]
        art.pivot[2] = bone!.pivot[2]
      } else {
        art.pivot[0] = -halfLen * 0.52
        art.pivot[1] = heightM * 0.66
        art.pivot[2] = 0
      }

      const staticAjar = 0.03 + 0.21 * buckle
      const bumpRipple =
        (roadPulse > 0.01 || speedMps > 2)
          ? Math.sin(simTimeSec * 13.1 + seedPhase + 2.3) * 0.024 * buckle * Math.min(1, roadPulse + speedMps / 30)
          : 0
      const targetLift = clamp(staticAjar + bumpRipple, 0, B.tailgateMaxLiftRad)
      // Vertical bumps and hard forward acceleration (+ax) pop the rear decklid/tailgate up.
      const extAccel = (roadPulse * 28 + (-ay * 0.065 + ax * 0.04 - wz * 0.55)) * buckle
      const liftRad =
        springState && dtSec > 0
          ? stepDampedPanelSpring(
              springState,
              panelIdx,
              targetLift,
              extAccel,
              16.0,
              0.24,
              0,
              B.tailgateMaxLiftRad,
              dtSec,
              0.34,
              frameNo,
            )
          : clamp(targetLift + extAccel / (16.0 * 16.0), 0, B.tailgateMaxLiftRad)

      // Tailgate extends behind its hinge (dx < 0): negative rotation around +Z lifts rear lip upward (+Y).
      art.rotRad[2] = -liftRad
      art.rotRad[0] = lidLean(cd ? clamp01(cd[2] ?? 0) : 0, cd ? clamp01(cd[3] ?? 0) : 0) * B.lidMaxLeanRad * buckle
    } else {
      // Doors: `4 = doorL (DOOR_FL)`, `5 = doorR (DOOR_FR)`.
      const isLeft = panelIdx === SCULPTED_PANEL_INDEX.DOOR_L
      const sideSign = isLeft ? -1 : 1
      const bone = rig?.[isLeft ? SCULPTED_BONE.DOOR_FL : SCULPTED_BONE.DOOR_FR]
      if (hasNonZeroPivot(bone)) {
        art.pivot[0] = bone!.pivot[0]
        art.pivot[1] = bone!.pivot[1]
        art.pivot[2] = bone!.pivot[2]
      } else {
        art.pivot[0] = halfLen * 0.34
        art.pivot[1] = heightM * 0.45
        art.pivot[2] = sideSign * halfW * 0.82
      }

      const minAjar = 0.012 * buckle
      const baseAjar = 0.025 + 0.13 * buckle
      const rattleWave =
        (speedMps > 1 || roadPulse > 0.01)
          ? Math.sin(simTimeSec * (19.3 + (isLeft ? 0 : 3.9)) + seedPhase + panelIdx) *
            0.026 *
            buckle *
            Math.min(1, roadPulse + speedMps / 25)
          : 0
      const targetAjar = clamp(baseAjar + rattleWave, minAjar, B.doorMaxAjarRad)
      // Lateral cornering acceleration & yaw throw the bent door outward; spring clamps strictly >= minAjar (never into cabin).
      const extAccel = (roadPulse * 16 + az * 0.035 * sideSign + wy * 0.75 * sideSign) * buckle
      const ajarRad =
        springState && dtSec > 0
          ? stepDampedPanelSpring(
              springState,
              panelIdx,
              targetAjar,
              extAccel,
              18.5,
              0.32,
              minAjar,
              B.doorMaxAjarRad,
              dtSec,
              0.25,
              frameNo,
            )
          : clamp(targetAjar + extAccel / (18.5 * 18.5), minAjar, B.doorMaxAjarRad)

      const defaultOpenRad =
        bone && bone.openRadians > 0
          ? bone.openRadians
          : (Math.abs(manifest.door.defaultOpenDegrees ?? 62) * Math.PI) / 180
      const jammedMax = Math.max(ajarRad, defaultOpenRad - buckle * 0.55 * Math.max(0, defaultOpenRad - 0.34))

      art.doorAjarRad = ajarRad
      art.doorMaxOpenRad = jammedMax
      // Outward swing around +Y (`-ajarRad` for left door, `+ajarRad` for right door) + tiny cabin-safe hinge sag around +Z.
      art.rotRad[1] = sideSign * ajarRad
      art.rotRad[2] = buckle * B.doorMaxSagPitchRad
      art.offsetMeters[2] = sideSign * buckle * B.doorOutwardClearanceMeters
    }
  }
  return out
}

/**
 * Writes a column-major 4x4 bone matrix applying local Euler `R_y(ry) * R_x(rx) * R_z(rz)` and
 * translation `(tx, ty, tz)` around `pivot` (authored GLB meters) on top of `root`.
 * Exact identity fast-path when all angles and offsets are zero.
 */
export function composePivotTransformMatrix(
  out: Mat,
  at: number,
  root: ArrayLike<number>,
  pivot: Vec3,
  rx: number,
  ry: number,
  rz: number,
  tx = 0,
  ty = 0,
  tz = 0,
): void {
  const sRx = Number.isFinite(rx) ? rx : 0
  const sRy = Number.isFinite(ry) ? ry : 0
  const sRz = Number.isFinite(rz) ? rz : 0
  const sTx = Number.isFinite(tx) ? tx : 0
  const sTy = Number.isFinite(ty) ? ty : 0
  const sTz = Number.isFinite(tz) ? tz : 0
  if (sRx === 0 && sRy === 0 && sRz === 0 && sTx === 0 && sTy === 0 && sTz === 0) {
    for (let k = 0; k < 16; k++) out[at + k] = root[k]
    return
  }

  const px = Number.isFinite(pivot[0]) ? pivot[0] : 0
  const py = Number.isFinite(pivot[1]) ? pivot[1] : 0
  const pz = Number.isFinite(pivot[2]) ? pivot[2] : 0

  const cx = Math.cos(sRx), sx = Math.sin(sRx)
  const cy = Math.cos(sRy), sy = Math.sin(sRy)
  const cz = Math.cos(sRz), sz = Math.sin(sRz)

  // R = R_y(ry) * R_x(rx) * R_z(rz)
  const r00 = cy * cz + sy * sx * sz
  const r10 = cx * sz
  const r20 = -sy * cz + cy * sx * sz

  const r01 = -cy * sz + sy * sx * cz
  const r11 = cx * cz
  const r21 = sy * sz + cy * sx * cz

  const r02 = sy * cx
  const r12 = -sx
  const r22 = cy * cx

  for (let k = 0; k < 3; k++) {
    const a = root[k]
    const b = root[k + 4]
    const d = root[k + 8]
    const ux = a * r00 + b * r10 + d * r20
    const uy = a * r01 + b * r11 + d * r21
    const uz = a * r02 + b * r12 + d * r22
    out[at + k] = ux
    out[at + k + 4] = uy
    out[at + k + 8] = uz
    out[at + k + 12] =
      root[12 + k] +
      (a - ux) * px +
      (b - uy) * py +
      (d - uz) * pz +
      a * sTx +
      b * sTy +
      d * sTz
  }
  out[at + 3] = 0
  out[at + 7] = 0
  out[at + 11] = 0
  out[at + 15] = 1
}

// ── Detached Panel Physical Rigid-Body Retargeting ──────────────────────────

/**
 * Computes the exact camera-relative world-space column-major 4x4 transform matrix for a detached
 * sculpted panel sub-mesh retargeted onto its existing `living/mod.rs:1271` physical rigid body.
 * Matches `huskModelMatrix` + `living/controller.ts` `chunkSkins` algebra to bit precision so
 * detached panels inherit exact tumbling `(pos, rot)` around the physical body's COM with zero pop.
 * Returns `false` (and zeroes `out[at..at+16]`) when the binding is inactive or coordinates are invalid.
 */
export function writeDetachedPanelMatrix(
  out: Mat,
  at: number,
  binding: Pick<DetachedPanelBinding, 'active' | 'clipOff' | 'parentSize' | 'piece'>,
  manifest: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters'>,
  origin: Vec3 = ZERO_ORIGIN,
  fallbackParentSize?: Vec3 | null,
): boolean {
  const piece = binding.piece
  const parentSize = binding.parentSize ?? fallbackParentSize ?? null
  if (
    !binding.active ||
    !piece ||
    !parentSize ||
    !finite3(piece.pos) ||
    !finite4(piece.rot) ||
    !finite3(piece.born?.com) ||
    !finite3(binding.clipOff) ||
    !finite3(parentSize) ||
    !finite3(origin)
  ) {
    out.fill(0, at, at + 16)
    return false
  }

  const { cellsPerMeter } = sculptedCarFit(manifest)
  const [qx, qy, qz, qw] = piece.rot
  const qLen = Math.hypot(qx, qy, qz, qw)
  const invLen = qLen > 1e-8 ? 1 / qLen : 0
  const x = invLen ? qx * invLen : 0
  const y = invLen ? qy * invLen : 0
  const z = invLen ? qz * invLen : 0
  const w = invLen ? qw * invLen : 1

  const xx = x * x, yy = y * y, zz = z * z
  const xy = x * y, xz = x * z, yz = y * z
  const wx = w * x, wy = w * y, wz = w * z

  const r00 = 1 - 2 * (yy + zz), r10 = 2 * (xy + wz), r20 = 2 * (xz - wy)
  const r01 = 2 * (xy - wz), r11 = 1 - 2 * (xx + zz), r21 = 2 * (yz + wx)
  const r02 = 2 * (xz + wy), r12 = 2 * (yz - wx), r22 = 1 - 2 * (xx + yy)

  const offX = binding.clipOff[0] + piece.born.com[0]
  const offY = binding.clipOff[1] + piece.born.com[1]
  const offZ = binding.clipOff[2] + piece.born.com[2]
  const tx = parentSize[0] * 0.5 - offX
  const ty = -offY
  const tz = parentSize[2] * 0.5 - offZ

  out[at + 0] = r00 * cellsPerMeter
  out[at + 1] = r10 * cellsPerMeter
  out[at + 2] = r20 * cellsPerMeter
  out[at + 3] = 0
  out[at + 4] = r01 * cellsPerMeter
  out[at + 5] = r11 * cellsPerMeter
  out[at + 6] = r21 * cellsPerMeter
  out[at + 7] = 0
  out[at + 8] = r02 * cellsPerMeter
  out[at + 9] = r12 * cellsPerMeter
  out[at + 10] = r22 * cellsPerMeter
  out[at + 11] = 0
  out[at + 12] = piece.pos[0] - origin[0] + r00 * tx + r01 * ty + r02 * tz
  out[at + 13] = piece.pos[1] - origin[1] + r10 * tx + r11 * ty + r12 * tz
  out[at + 14] = piece.pos[2] - origin[2] + r20 * tx + r21 * ty + r22 * tz
  out[at + 15] = 1
  return true
}

/** Allocates and computes one detached panel's 4x4 transform matrix, or returns `null` if inactive/invalid. */
export function computeDetachedPanelMatrix(
  binding: Pick<DetachedPanelBinding, 'active' | 'clipOff' | 'parentSize' | 'piece'>,
  manifest: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters'>,
  origin: Vec3 = ZERO_ORIGIN,
  fallbackParentSize?: Vec3 | null,
): Float32Array | null {
  const out = new Float32Array(16)
  return writeDetachedPanelMatrix(out, 0, binding, manifest, origin, fallbackParentSize) ? out : null
}

/**
 * Tracks `(carId, panelIndex)` -> `living/mod.rs:1271` physical detached rigid bodies (`SKIN_CLIP cutKind=5` + `BORN`),
 * suppresses duplicate coarse voxel draws (`piece.meshDrawn = true`) while covered by sculpted sub-meshes,
 * and retires/releases cleanly on body despawn (`GONE`/`BROKE`) or vehicle repair.
 */
export class DetachedPanelTracker implements DetachedPanelLookup {
  readonly #byCar = new Map<number, Map<SculptedPanelIndex, DetachedPanelBinding>>()
  readonly #byBodyId = new Map<number, DetachedPanelBinding>()
  readonly #retiredScratch: DetachedPanelBinding[] = []
  readonly #onRetire?: (binding: DetachedPanelBinding, reason: DetachedRetireReason) => void
  readonly #suppressVoxel: boolean

  constructor(opts: DetachedPanelTrackerOptions = {}) {
    this.#onRetire = opts.onRetire
    this.#suppressVoxel = opts.suppressVoxel ?? true
  }

  get size(): number {
    return this.#byBodyId.size
  }

  #copyParentSize(binding: DetachedPanelBinding, ps: Vec3): void {
    if (binding.parentSize) {
      binding.parentSize[0] = ps[0]
      binding.parentSize[1] = ps[1]
      binding.parentSize[2] = ps[2]
    } else {
      binding.parentSize = [ps[0], ps[1], ps[2]]
    }
  }

  #detachFromCarMap(binding: DetachedPanelBinding): void {
    const carMap = this.#byCar.get(binding.carId)
    if (carMap && carMap.get(binding.panelIndex) === binding) {
      carMap.delete(binding.panelIndex)
      if (carMap.size === 0) this.#byCar.delete(binding.carId)
    }
  }

  #releaseBinding(binding: DetachedPanelBinding, reason: DetachedRetireReason): void {
    if (binding.suppressesVoxel && binding.piece) {
      binding.piece.meshDrawn = false
    }
    binding.suppressesVoxel = false
    binding.active = false
    binding.piece = null
    this.#byBodyId.delete(binding.bodyId)
    this.#detachFromCarMap(binding)
    this.#onRetire?.(binding, reason)
  }

  /**
   * Registers a detached physical panel body directly for `(carId, panelIndex)`.
   * Replaces any prior binding on that slot cleanly and suppresses duplicate voxel drawing once `piece` attaches.
   */
  bindDetachedBody(args: {
    readonly carId: number
    readonly panelIndex: SculptedPanelIndex
    readonly bodyId: number
    readonly clipOff: Vec3
    readonly clipSize?: Vec3
    readonly parentSize?: Vec3 | null
    readonly piece?: DetachedPhysicalBody | null
  }): DetachedPanelBinding | null {
    if (
      !Number.isSafeInteger(args.carId) ||
      !Number.isSafeInteger(args.bodyId) ||
      args.bodyId === args.carId ||
      !finite3(args.clipOff)
    ) {
      return null
    }
    const spec = SCULPTED_PANELS[args.panelIndex]
    if (!spec) return null

    const existingBody = this.#byBodyId.get(args.bodyId)
    if (existingBody) {
      if (existingBody.carId === args.carId && existingBody.panelIndex === args.panelIndex && !existingBody.orphanedFromParent) {
        existingBody.clipOff[0] = args.clipOff[0]
        existingBody.clipOff[1] = args.clipOff[1]
        existingBody.clipOff[2] = args.clipOff[2]
        if (args.clipSize && finite3(args.clipSize)) {
          existingBody.clipSize[0] = args.clipSize[0]
          existingBody.clipSize[1] = args.clipSize[1]
          existingBody.clipSize[2] = args.clipSize[2]
        }
        if (args.parentSize && finite3(args.parentSize)) {
          this.#copyParentSize(existingBody, args.parentSize)
        }
        if (args.piece) this.attachPiece(args.bodyId, args.piece, args.parentSize ?? undefined)
        return existingBody
      }
      this.#releaseBinding(existingBody, 'replaced')
    }

    let carMap = this.#byCar.get(args.carId)
    if (!carMap) {
      carMap = new Map()
      this.#byCar.set(args.carId, carMap)
    }
    const prevSlot = carMap.get(args.panelIndex)
    if (prevSlot) this.#releaseBinding(prevSlot, 'replaced')

    const clipSize: [number, number, number] =
      args.clipSize && finite3(args.clipSize)
        ? [args.clipSize[0], args.clipSize[1], args.clipSize[2]]
        : [1, 1, 1]
    const parentSize: [number, number, number] | null =
      args.parentSize && finite3(args.parentSize)
        ? [args.parentSize[0], args.parentSize[1], args.parentSize[2]]
        : null

    const binding: DetachedPanelBinding = {
      carId: args.carId,
      panelIndex: spec.index,
      panelName: spec.name,
      partMask: spec.partMask,
      primaryBone: spec.primaryBone,
      boneIndices: spec.boneIndices,
      bodyId: args.bodyId,
      clipOff: [args.clipOff[0], args.clipOff[1], args.clipOff[2]],
      clipSize,
      parentSize,
      piece: null,
      active: false,
      suppressesVoxel: false,
      orphanedFromParent: false,
      seenOnce: false,
      waitTicks: 0,
    }
    carMap.set(spec.index, binding)
    this.#byBodyId.set(args.bodyId, binding)

    if (args.piece) {
      this.attachPiece(args.bodyId, args.piece, parentSize ?? undefined)
    }
    return binding
  }

  /**
   * Ingests a solver `SKIN_CLIP` record:
   * - If `clip.childId` is already bound, refreshes `clipOff` and `clipSize` in place for ANY `cutKind`
   *   (e.g. `1..3` sphere/plane/capsule carves that re-emit `BORN` + `SKIN_CLIP` with a shifted `com`/`off`,
   *   matching `kits/vehicles/living/heard.ts`), eliminating mesh jump after shooting/cutting a detached panel.
   * - Otherwise, parses `cutKind = 5` (child breakaway panel emitted by `living/mod.rs:1271`) and binds
   *   `(parentId, panelIdx) -> childId`. Brand-new splinter fragments split off by a carve (`cutKind <= 3`
   *   with a new `childId`) have no sculpted sub-mesh range and remain unbound voxel debris until structural
   *   cleave clipping lands in a later wave.
   */
  ingestSkinClip(
    clip: Pick<SkinClip, 'childId' | 'parentId' | 'cutKind' | 'params' | 'off' | 'size'>,
    opts?: { readonly piece?: DetachedPhysicalBody | null; readonly parentSize?: Vec3 | null },
  ): DetachedPanelBinding | null {
    const existing = this.#byBodyId.get(clip.childId)
    if (existing) {
      if (finite3(clip.off)) {
        existing.clipOff[0] = clip.off[0]
        existing.clipOff[1] = clip.off[1]
        existing.clipOff[2] = clip.off[2]
      }
      if (finite3(clip.size)) {
        existing.clipSize[0] = clip.size[0]
        existing.clipSize[1] = clip.size[1]
        existing.clipSize[2] = clip.size[2]
      }
      if (opts?.parentSize && finite3(opts.parentSize)) {
        this.#copyParentSize(existing, opts.parentSize)
      }
      if (opts?.piece) {
        this.attachPiece(clip.childId, opts.piece, opts.parentSize ?? undefined)
      }
      return existing
    }
    const parsed = parseDetachedPanelSkinClip(clip)
    if (!parsed || parsed.role !== 'child') return null
    return this.bindDetachedBody({
      carId: parsed.parentId,
      panelIndex: parsed.panel.index,
      bodyId: parsed.bodyId,
      clipOff: clip.off,
      clipSize: clip.size,
      parentSize: opts?.parentSize ?? null,
      piece: opts?.piece ?? null,
    })
  }

  /** Attaches a live `Piece` handle to a registered detached body ID and suppresses duplicate voxel draws. */
  attachPiece(
    bodyId: number,
    piece: DetachedPhysicalBody,
    parentSize?: Vec3 | null,
  ): DetachedPanelBinding | null {
    const binding = this.#byBodyId.get(bodyId)
    if (!binding) return null
    if (binding.piece && binding.piece !== piece && binding.suppressesVoxel) {
      binding.piece.meshDrawn = false
    }
    binding.piece = piece
    binding.active = true
    binding.seenOnce = true
    binding.waitTicks = 0
    if (parentSize && finite3(parentSize)) {
      this.#copyParentSize(binding, parentSize)
    }
    if (this.#suppressVoxel) {
      piece.meshDrawn = true
      binding.suppressesVoxel = true
    }
    return binding
  }

  /**
   * Per-frame reconciliation against live solver pieces: binds newly arrived `BORN` pieces,
   * maintains `piece.meshDrawn = true` suppression, and retires despawned/orphan bodies cleanly.
   * Returns the count of currently active detached bindings.
   */
  sync(
    resolvePiece: (bodyId: number) => DetachedPhysicalBody | null | undefined,
    parentSizeOf?: (carId: number) => Vec3 | null | undefined,
  ): number {
    let activeCount = 0
    this.#retiredScratch.length = 0
    for (const binding of this.#byBodyId.values()) {
      const livePiece = resolvePiece(binding.bodyId)
      if (livePiece) {
        if (binding.piece && binding.piece !== livePiece && binding.suppressesVoxel) {
          binding.piece.meshDrawn = false
        }
        binding.piece = livePiece
        binding.active = true
        binding.seenOnce = true
        binding.waitTicks = 0
        if (this.#suppressVoxel) {
          livePiece.meshDrawn = true
          binding.suppressesVoxel = true
        }
        if (parentSizeOf) {
          const ps = parentSizeOf(binding.carId)
          if (ps && finite3(ps)) {
            this.#copyParentSize(binding, ps)
          }
        }
        activeCount++
      } else if (binding.seenOnce || ++binding.waitTicks > DETACHED_PANEL_WAIT_TICKS) {
        this.#retiredScratch.push(binding)
      }
    }
    for (let i = 0; i < this.#retiredScratch.length; i++) {
      const b = this.#retiredScratch[i]
      if (this.#byBodyId.get(b.bodyId) === b) this.#releaseBinding(b, 'despawn')
    }
    this.#retiredScratch.length = 0
    return activeCount
  }

  /** Retires a detached physical body by its solver ID (e.g. on `told.gone` or `told.broke`). */
  retireBody(bodyId: number, reason: DetachedRetireReason = 'despawn'): boolean {
    const binding = this.#byBodyId.get(bodyId)
    if (!binding) return false
    this.#releaseBinding(binding, reason)
    return true
  }

  /**
   * Retires one detached panel slot on a vehicle.
   * On `reason === 'repair'` (unless `opts.releaseLiveBodies` is true), still-live physical debris
   * bodies are detached from the parent slot (`orphanedFromParent = true`) and kept tracked in
   * `#byBodyId` with `piece.meshDrawn = true` so `core.living_repair` does not pop street debris
   * back into coarse voxels before the physics body despawns.
   */
  retirePanel(
    carId: number,
    panelIndex: SculptedPanelIndex,
    reason: DetachedRetireReason = 'repair',
    opts?: { readonly releaseLiveBodies?: boolean },
  ): boolean {
    const binding = this.#byCar.get(carId)?.get(panelIndex)
    if (!binding) return false
    if (reason === 'repair' && !opts?.releaseLiveBodies && binding.active && binding.piece) {
      binding.orphanedFromParent = true
      this.#detachFromCarMap(binding)
      return true
    }
    this.#releaseBinding(binding, reason)
    return true
  }

  /**
   * Retires all detached panel slots belonging to `carId` (e.g. on `core.living_repair` or car despawn).
   * On `reason === 'repair'` (unless `opts.releaseLiveBodies` is true), still-live detached bodies remain
   * tracked in `#byBodyId` (`orphanedFromParent = true`, `piece.meshDrawn = true`) so they keep drawing
   * sculpted on the street with zero voxel pop-back until `sync()` or `retireBody()` observes despawn,
   * while `get(carId, panel)` / `activeForCar(carId)` immediately clear for the repaired parent car.
   */
  retireCar(
    carId: number,
    reason: DetachedRetireReason = 'repair',
    opts?: { readonly releaseLiveBodies?: boolean },
  ): number {
    const carMap = this.#byCar.get(carId)
    if (!carMap || carMap.size === 0) return 0
    let count = 0
    const orphanLive = reason === 'repair' && !opts?.releaseLiveBodies
    for (const binding of Array.from(carMap.values())) {
      if (orphanLive && binding.active && binding.piece) {
        binding.orphanedFromParent = true
        this.#detachFromCarMap(binding)
      } else {
        this.#releaseBinding(binding, reason)
      }
      count++
    }
    return count
  }

  /** Returns the active binding for `(carId, panelIndex)`, or `null` if none or not yet active. */
  get(carId: number, panelIndex: SculptedPanelIndex): DetachedPanelBinding | null {
    const b = this.#byCar.get(carId)?.get(panelIndex)
    return b && b.active && b.piece ? b : null
  }

  /** Returns the binding (pending or active) for `(carId, panelIndex)`, or `null`. */
  getPendingOrActive(carId: number, panelIndex: SculptedPanelIndex): DetachedPanelBinding | null {
    return this.#byCar.get(carId)?.get(panelIndex) ?? null
  }

  /** Returns the binding for a detached physical `bodyId`, or `null`. */
  getByBodyId(bodyId: number): DetachedPanelBinding | null {
    return this.#byBodyId.get(bodyId) ?? null
  }

  /** Populates `out` with all active detached panel bindings belonging to `carId`. */
  activeForCar(carId: number, out: DetachedPanelBinding[] = []): DetachedPanelBinding[] {
    out.length = 0
    const carMap = this.#byCar.get(carId)
    if (!carMap) return out
    for (const b of carMap.values()) {
      if (b.active && b.piece) out.push(b)
    }
    return out
  }

  /** Populates `out` with all currently active detached panel bindings across every vehicle. */
  allActive(out: DetachedPanelBinding[] = []): DetachedPanelBinding[] {
    out.length = 0
    for (const b of this.#byBodyId.values()) {
      if (b.active && b.piece) out.push(b)
    }
    return out
  }

  /** Releases all bindings and restores coarse voxel suppression cleanly (e.g. on unload/reset). */
  clear(): void {
    for (const binding of Array.from(this.#byBodyId.values())) {
      this.#releaseBinding(binding, 'clear')
    }
  }
}

export function createDetachedPanelTracker(opts?: DetachedPanelTrackerOptions): DetachedPanelTracker {
  return new DetachedPanelTracker(opts)
}

// ── Asymmetric Headlight & Taillight Damage (`[headL, headR, tailL, tailR]`) ─

const lampCornerScratch: [number, number, number, number] = [0, 0, 0, 0]
const lampImpactScratch: [number, number, number, number] = [0, 0, 0, 0]
const lampRawScratch: [number, number, number, number] = [0, 0, 0, 0]
const lampCenterScratch: [number, number, number, number, number, number, number, number, number, number, number, number] = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
]

const smoothRamp = (v: number, edge0: number, edge1: number): number => {
  if (v <= edge0) return 0
  if (v >= edge1) return 1
  const t = (v - edge0) / (edge1 - edge0)
  return t * t * (3 - 2 * t)
}

function writeLampCenterFine(
  slot: number,
  front: number,
  cx: number,
  cz: number,
  finePerMeter: number,
  mx: number,
  my: number,
  mz: number,
): void {
  const dx = mx * finePerMeter
  const dy = my * finePerMeter
  const dz = mz * finePerMeter
  const o = slot * 3
  if (front === 0) {
    lampCenterScratch[o] = cx + dx; lampCenterScratch[o + 1] = dy; lampCenterScratch[o + 2] = cz + dz
  } else if (front === 1) {
    lampCenterScratch[o] = cx - dx; lampCenterScratch[o + 1] = dy; lampCenterScratch[o + 2] = cz - dz
  } else if (front === 2) {
    lampCenterScratch[o] = cx - dz; lampCenterScratch[o + 1] = dy; lampCenterScratch[o + 2] = cz + dx
  } else {
    lampCenterScratch[o] = cx + dz; lampCenterScratch[o + 1] = dy; lampCenterScratch[o + 2] = cz - dx
  }
}

function mergeCornerDamageInto(dst: [number, number, number, number], cd: ArrayLike<number> | null | undefined): boolean {
  if (!cd) return false
  for (let k = 0; k < 4; k++) {
    const v = clamp01(cd[k] ?? 0)
    if (v > dst[k]) dst[k] = v
  }
  return true
}

/**
 * Evaluates deterministic per-lamp failure state from raw severity in `[0, 1]`:
 * - `0`: intact, solidly lit (`0`).
 * - `(0, 0.35)`: mild scuff/cracking, solidly lit (passes raw severity with zero CPU flicker).
 * - `[0.35, 0.75)`: deterministic multi-harmonic electrical flicker driven strictly by `simTimeSec`
 *   (zero non-deterministic RNG), oscillating between dimmed contact and brownout dropouts.
 * - `>= 0.75`: dead lamp (`1.0`).
 */
export function computeLampFlickerDamage(
  rawSeverity: number,
  simTimeSec: number,
  cornerIndex: 0 | 1 | 2 | 3,
  carSeed = 0,
): number {
  const raw = clamp01(rawSeverity)
  if (raw <= 0) return 0
  if (raw >= LAMP_KILL_THRESHOLD) return 1
  if (raw < LAMP_FLICKER_MIN) return raw

  const t = (raw - LAMP_FLICKER_MIN) / (LAMP_KILL_THRESHOLD - LAMP_FLICKER_MIN)
  const time = Number.isFinite(simTimeSec) ? simTimeSec : 0
  const seed = Number.isFinite(carSeed) ? carSeed : 0
  const phase = seed * 1.7320508 + cornerIndex * 2.3999632
  const w1 = Math.sin(time * (13.7 + cornerIndex * 3.1) + phase)
  const w2 = Math.sin(time * (37.3 + cornerIndex * 5.7) + phase * 1.9)
  const w3 = Math.sin(time * (71.1 + cornerIndex * 2.3) + phase * 0.7)
  const wave = 0.5 + 0.30 * w1 + 0.14 * w2 + 0.06 * w3
  const cutoff = 0.22 + 0.52 * t
  if (wave < cutoff) {
    // Electrical brownout / intermittent open-circuit drop toward dark.
    const dropDepth = clamp01((cutoff - wave) / Math.max(0.08, cutoff))
    return clamp(0.76 + 0.22 * t * (0.45 + 0.55 * dropDepth), LAMP_FLICKER_MIN, 0.99)
  }
  // Brief re-contact glow: still visibly damaged (> 0) and clearly dimmer than intact (0).
  return clamp(raw * 0.55 + 0.06 * (1 - wave), 0.18, 0.48)
}

function accumulateImpactLampProximity(
  impactOut: [number, number, number, number],
  deform: Partial<DeformDamageLike>,
  manifest: Pick<SculptedCarManifest, 'lengthMm' | 'authoredLengthMeters' | 'lamps'> | null | undefined,
): void {
  const count = deform.impactCount ?? 0
  const impacts = deform.impacts
  const fineSize = deform.fineSize
  const per = deform.per ?? 0
  if (!(count > 0) || !impacts || !fineSize || !(per > 0) || !manifest) return
  if (!(fineSize[0] > 0 && fineSize[1] > 0 && fineSize[2] > 0)) return

  const { cellsPerMeter } = sculptedCarFit(manifest)
  const finePerMeter = cellsPerMeter * per
  if (!(finePerMeter > 0) || !Number.isFinite(finePerMeter)) return
  const invFinePerMeter = 1 / finePerMeter

  const head = manifest.lamps.headMeters
  const tail = manifest.lamps.tailMeters
  const headHalfZ = Math.abs(head[2])
  const tailHalfZ = Math.abs(tail[2])
  // Vehicle-agnostic radius strictly narrower than left-to-right lamp spacing so single-corner hits never cross-bleed.
  const headRadiusM = Math.min(0.85, Math.max(0.42, headHalfZ * 1.15))
  const tailRadiusM = Math.min(0.85, Math.max(0.42, tailHalfZ * 1.15))
  const front = (deform.front ?? 0) & 3
  const cx = fineSize[0] * 0.5
  const cz = fineSize[2] * 0.5

  writeLampCenterFine(0, front, cx, cz, finePerMeter, head[0], head[1], -headHalfZ)
  writeLampCenterFine(1, front, cx, cz, finePerMeter, head[0], head[1], headHalfZ)
  writeLampCenterFine(2, front, cx, cz, finePerMeter, tail[0], tail[1], -tailHalfZ)
  writeLampCenterFine(3, front, cx, cz, finePerMeter, tail[0], tail[1], tailHalfZ)

  const L = CRASH_IMPACT_LANES
  const maxImpacts = Math.min(count, Math.floor(impacts.length / CRASH_IMPACT_FLOATS))
  for (let i = 0; i < maxImpacts; i++) {
    const o = i * CRASH_IMPACT_FLOATS
    const px = impacts[o + L.point]
    const py = impacts[o + L.point + 1]
    const pz = impacts[o + L.point + 2]
    const speed = impacts[o + L.closingSpeed]
    const push = impacts[o + L.impulse]
    if (!Number.isFinite(px + py + pz + speed + push) || speed < 18) continue
    const sev = impactSeverity(speed, push)
    if (sev <= 0) continue
    const hitMag = sev * (0.45 + 0.55 * sev)
    for (let k = 0; k < 4; k++) {
      const lo = k * 3
      const distM =
        Math.hypot(px - lampCenterScratch[lo], py - lampCenterScratch[lo + 1], pz - lampCenterScratch[lo + 2]) *
        invFinePerMeter
      const rad = k < 2 ? headRadiusM : tailRadiusM
      if (distM >= rad) continue
      const prox = clamp01((rad - distM) / Math.max(0.15, rad - 0.22))
      impactOut[k] = clamp01(impactOut[k] + hitMag * prox)
    }
  }
}

/**
 * Computes asymmetric per-corner lamp damage `[headL, headR, tailL, tailR]` in `[0, 1]` directly into `out`
 * (zero allocations) from `DeformState.cornerDamage`, local impact proximity against `manifest.lamps`,
 * and front/rear bumper `panel_health`.
 * - Strictly monotonic: increasing any corner damage, impact proximity, or bumper wear never lowers any lamp's severity.
 * - Combines `cornerDamage` and local impact proximity via `Math.max` so one hit is never double-counted.
 * - When `simTimeSec` is supplied (finite), applies deterministic electrical flicker in `[0.35, 0.75)` and kills at `>= 0.75`.
 * - When `simTimeSec` is omitted/non-finite (e.g. unwired runtime default), writes steady severity (`1.0` at `>= 0.75`)
 *   so `vehicle-pbr-lights.ts` flickers smoothly on shader `g.time` instead of freezing at `t = 0`.
 * Returns `true` when any corner has non-zero lamp damage.
 */
export function computeLampDamageInto(out: LampDamage4, input: LampDamageInput): boolean {
  if (input.wrecked) {
    out[0] = 1; out[1] = 1; out[2] = 1; out[3] = 1
    return true
  }

  lampCornerScratch[0] = 0; lampCornerScratch[1] = 0; lampCornerScratch[2] = 0; lampCornerScratch[3] = 0
  lampImpactScratch[0] = 0; lampImpactScratch[1] = 0; lampImpactScratch[2] = 0; lampImpactScratch[3] = 0

  // 1. Seed from `cornerDamage` (`[FL, FR, RL, RR]`) across explicit array and/or `DeformState`(s).
  let hasSpatial = mergeCornerDamageInto(lampCornerScratch, input.cornerDamage)
  if (input.deform) {
    if (mergeCornerDamageInto(lampCornerScratch, input.deform.cornerDamage)) hasSpatial = true
    if (input.deform.impacts) hasSpatial = true
  }
  if (input.deforms) {
    for (let i = 0; i < input.deforms.length; i++) {
      const d = input.deforms[i]
      if (!d) continue
      if (mergeCornerDamageInto(lampCornerScratch, d.cornerDamage)) hasSpatial = true
      if (d.impacts) hasSpatial = true
    }
  }

  // 2. Local impact proximity against exact manifest lamp centers (kept separate from cornerDamage so one hit is never double-counted).
  if (input.deform) {
    accumulateImpactLampProximity(lampImpactScratch, input.deform, input.manifest)
  }
  if (input.deforms) {
    for (let i = 0; i < input.deforms.length; i++) {
      const d = input.deforms[i]
      if (d && d !== input.deform) accumulateImpactLampProximity(lampImpactScratch, d, input.manifest)
    }
  }

  for (let k = 0; k < 4; k++) {
    lampRawScratch[k] = Math.max(lampCornerScratch[k], lampImpactScratch[k])
  }

  // 3. Strictly monotonic bumper `panel_health[0..1]` coupling without cross-side relighting.
  // When spatial evidence (`cornerDamage`/`impacts`) is present, each side couples independently via a
  // monotone smooth gate (`0` at intact opposite side -> `1` at `>= 0.25`), so adding damage on FL never
  // lowers FR (and an undamaged opposite corner stays exact `0`). When no spatial source exists at all
  // (standalone `panelHealth`/`detachedPanels`), bumper wear applies symmetrically to both corners.
  const ph = input.panelHealth
  const detached = (input.detachedPanels ?? 0) & 0x3f
  for (let end = 0; end < 2; end++) {
    const bumperDetached = (detached & (1 << end)) !== 0
    const bumperHealth = bumperDetached ? 0 : ph && end < ph.length ? clampHealth(ph[end]) : 1
    const bumperWear = 1 - bumperHealth
    if (bumperWear <= 0) continue

    const iL = end * 2
    const iR = iL + 1
    const bumperSev = bumperWear * 0.80
    if (!hasSpatial) {
      lampRawScratch[iL] = clamp01(Math.max(lampRawScratch[iL], bumperSev))
      lampRawScratch[iR] = clamp01(Math.max(lampRawScratch[iR], bumperSev))
    } else {
      const baseL = lampRawScratch[iL]
      const baseR = lampRawScratch[iR]
      const gateL = smoothRamp(baseL, 0, 0.25)
      const gateR = smoothRamp(baseR, 0, 0.25)
      lampRawScratch[iL] = clamp01(Math.max(baseL, bumperSev * gateL) + 0.12 * baseL * bumperWear)
      lampRawScratch[iR] = clamp01(Math.max(baseR, bumperSev * gateR) + 0.12 * baseR * bumperWear)
    }
  }

  const hasClock = input.simTimeSec !== undefined && Number.isFinite(input.simTimeSec)
  const simTimeSec = hasClock ? (input.simTimeSec as number) : 0
  const carSeed = Number.isFinite(input.carSeed) ? (input.carSeed as number) : 0
  let any = false
  for (let k = 0; k < 4; k++) {
    const raw = lampRawScratch[k]
    const val = hasClock
      ? computeLampFlickerDamage(raw, simTimeSec, k as 0 | 1 | 2 | 3, carSeed)
      : raw >= LAMP_KILL_THRESHOLD
        ? 1
        : clamp01(raw)
    out[k] = val
    if (val > 0) any = true
  }
  return any
}

/** Allocates and computes asymmetric per-corner lamp damage `[headL, headR, tailL, tailR]` in `[0, 1]`. */
export function computeLampDamage(input: LampDamageInput): LampDamage4 {
  const out: LampDamage4 = [0, 0, 0, 0]
  computeLampDamageInto(out, input)
  return out
}

/**
 * Convenience count exported alongside `SCULPTED_BONE_COUNT` for callers allocating detached sub-mesh buffers.
 */
export const SCULPTED_PANEL_BONE_SLOTS = Object.freeze([
  SCULPTED_BONE.PANEL_FRONT_BUMPER,
  SCULPTED_BONE.PANEL_REAR_BUMPER,
  SCULPTED_BONE.PANEL_HOOD,
  SCULPTED_BONE.PANEL_TAILGATE,
  SCULPTED_BONE.PANEL_GRILLE_FRONT,
  SCULPTED_BONE.PANEL_AUX,
  SCULPTED_BONE.DOOR_FL,
  SCULPTED_BONE.DOOR_FR,
] as const)
